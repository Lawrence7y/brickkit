import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  scorePair, JOINT_W, jointScore,
  extractPhotoMask,
} from '../src/core/diff.js';
import { pairWith } from '../src/core/diff/attribution.js';
import { scorePreparedMasksCpu, preFilterPosesCpu } from '../src/core/cpu-raster.js';
import { VoxelGrid, carveVisualHull } from '../src/core/visual-hull.js';
import { compilePrescriptionsToActions } from '../src/core/photo-revise.js';
import { mergeCatalogParts, partConnectors } from '../src/core/core.js';
import { applyOverrides, contentHashOf, buildIndex } from '../src/core/assets-v1/index.js';
import { writeAssetStore, verifyStore } from '../src/core/assets-v1/store.js';
import { normalizeCollisionOverride } from '../src/core/assets-v1/units.js';
import { gridToLdu, lduToGrid } from '../src/core/assets-v1/ids.js';
import { detectChromiumSync } from '../bench/run-photo-benchmark.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

function makeTempDir(prefix = 'bk-fix-dac-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 60000,
  });
}

function blank(w, h) {
  return { data: new Uint8Array(w * h * 4), w, h };
}

function fillRect(img, x0, y0, rw, rh, [r, g, b, a = 255]) {
  for (let y = y0; y < y0 + rh; y += 1) {
    for (let x = x0; x < x0 + rw; x += 1) {
      if (x < 0 || x >= img.w || y < 0 || y >= img.h) continue;
      const o = (y * img.w + x) * 4;
      img.data[o] = r; img.data[o + 1] = g; img.data[o + 2] = b; img.data[o + 3] = a;
    }
  }
  return img;
}

async function toPng(img) {
  const { default: sharp } = await import('sharp');
  return sharp(Buffer.from(img.data.buffer, img.byteOffset, img.data.length), {
    raw: { width: img.w, height: img.h, channels: 4 },
  }).png().toBuffer();
}

function makeMiniModel() {
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'mini-test', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    ],
  };
}

// ------------------------------------------------------------------ A05: IoU > 0.98 连续性

test('A05 (diff + cpu-raster): 跨越 IoU=0.98 无跳变、总分单调连续，colorGrid 需显式传参', async () => {
  const W = 512, SIDE = 256, X0 = 128, Y0 = 128;
  const paintPhoto = () => {
    const img = blank(W, W);
    fillRect(img, 0, 0, W, W, [232, 232, 232, 255]);
    fillRect(img, X0, Y0, SIDE / 2, SIDE, [200, 30, 30, 255]);
    fillRect(img, X0 + SIDE / 2, Y0, SIDE / 2, SIDE, [30, 60, 200, 255]);
    return img;
  };
  const paintRender = (holeSize) => {
    const img = blank(W, W);
    fillRect(img, X0, Y0, SIDE / 2, SIDE, [200, 30, 30, 255]);
    fillRect(img, X0 + SIDE / 2, Y0, SIDE / 2, SIDE, [30, 60, 200, 255]);
    if (holeSize > 0) {
      const hx = X0 + Math.floor((SIDE - holeSize) / 2);
      const hy = Y0 + Math.floor((SIDE - holeSize) / 2);
      fillRect(img, hx, hy, holeSize, holeSize, [0, 0, 0, 0]);
    }
    return img;
  };

  const photoPng = await toPng(paintPhoto());
  // 中央挖空 0 / 12 / 24 / 48 像素方孔，使 IoU 跨越 0.98 边界：1.000 -> ~0.994 -> ~0.976 -> ~0.965
  const holes = [0, 12, 24, 48];
  const results = [];
  for (const h of holes) {
    const r = await scorePair(photoPng, await toPng(paintRender(h)));
    results.push(r);
  }
  assert.ok(results[1].silhouetteIoU > 0.982, `hole=12 IoU 应 > 0.98，实际 ${results[1].silhouetteIoU}`);
  assert.ok(results[2].silhouetteIoU < 0.980, `hole=24 IoU 应 < 0.98，实际 ${results[2].silhouetteIoU}`);

  for (let i = 1; i < results.length; i += 1) {
    assert.ok(
      results[i].structureSim <= results[i - 1].structureSim + 1e-9,
      `structureSim 不得随孔洞扩大而上升跳变: ${results[i - 1].structureSim} -> ${results[i].structureSim}`,
    );
    assert.ok(
      results[i].jointScore <= results[i - 1].jointScore + 1e-9,
      `jointScore 不得随孔洞扩大而上升跳变: ${results[i - 1].jointScore} -> ${results[i].jointScore}`,
    );
  }

  // 在 IoU > 0.98 区间，默认模式仍包含 75% positionSim + 25% colorGridSim，而不会切到纯 colorGrid
  const hole12ColorMode = await scorePair(photoPng, await toPng(paintRender(12)), { structureMode: 'colorGrid' });
  const expectedCont = 0.75 * results[1].positionSim + 0.25 * hole12ColorMode.structureSim;
  assert.ok(
    Math.abs(results[1].structureSim - expectedCont) < 1e-6,
    `IoU>0.98 默认应保持连续公式 ${expectedCont}，实际 ${results[1].structureSim}`,
  );

  // 同轮廓不同颜色时，在 IoU=1.0 处颜色改变的总分差上限为 color(0.05) + structure*0.25(0.055) = 0.105
  const solidRedPhoto = await toPng(fillRect(fillRect(blank(W, W), 0, 0, W, W, [232, 232, 232, 255]), X0, Y0, SIDE, SIDE, [200, 30, 30, 255]));
  const solidRedRender = await toPng(fillRect(blank(W, W), X0, Y0, SIDE, SIDE, [200, 30, 30, 255]));
  const solidBlueRender = await toPng(fillRect(blank(W, W), X0, Y0, SIDE, SIDE, [30, 60, 200, 255]));
  const sameColor = await scorePair(solidRedPhoto, solidRedRender);
  const diffColor = await scorePair(solidRedPhoto, solidBlueRender);
  const scoreDrop = sameColor.jointScore - diffColor.jointScore;
  const maxAllowedColorDrop = JOINT_W.color + JOINT_W.structure * 0.25 + 1e-4;
  assert.ok(scoreDrop <= maxAllowedColorDrop, `颜色变化影响=${scoreDrop} 超出连续口径上限 ${maxAllowedColorDrop}`);

  // cpu-raster 的 scorePreparedMasksCpu 同样遵守连续公式与显式 structureMode='colorGrid'
  const maskA = await extractPhotoMask(photoPng);
  const imgHole12 = paintRender(12);
  const mask12 = new Uint8Array(W * W);
  for (let i = 0; i < W * W; i += 1) mask12[i] = imgHole12.data[i * 4 + 3] > 0 ? 1 : 0;
  const bPrep = { mask: mask12, rgba: imgHole12.data, w: W, h: W };
  const cpuCont = scorePreparedMasksCpu(maskA, bPrep);
  const cpuCg = scorePreparedMasksCpu(maskA, bPrep, { structureMode: 'colorGrid' });
  assert.ok(cpuCont.silhouetteIoU > 0.98);
  assert.ok(
    Math.abs(cpuCont.structureSim - (0.75 * cpuCont.positionSim + 0.25 * cpuCg.structureSim)) < 0.002,
    `cpu-raster 在 IoU>0.98 仍应按 0.75*pos + 0.25*cg 连续计算 (${cpuCont.structureSim} vs pos=${cpuCont.positionSim}, cg=${cpuCg.structureSim})`,
  );
  // 顺带覆盖 pairWith 导出与一致性
  const viaPairWith = await pairWith(maskA, await toPng(paintRender(12)));
  assert.ok(Math.abs(viaPairWith.structureSim - results[1].structureSim) < 1e-6);
});

// ------------------------------------------------------------------ A07: azStep / elStep 合法性校验

test('A07 (cpu-raster): preFilterPosesCpu 拒绝非正/非有限 azStep、elStep、maxCandidates 及超额候选数', () => {
  for (const bad of [0, -15, NaN, Infinity, -Infinity, '15']) {
    assert.throws(
      () => preFilterPosesCpu({ mask: null }, {}, {}, { azStep: bad }),
      /azStep/,
      `azStep=${String(bad)} 必须直接报错`,
    );
  }
  const mask16 = new Uint8Array(16 * 16).fill(1);
  const dummyCat = { parts: {}, colors: {} };
  const dummyModel = { parts: [] };
  assert.throws(
    () => preFilterPosesCpu({ mask: mask16, w: 16, h: 16 }, dummyModel, dummyCat, { azStep: 1e-6 }),
    /候选姿态数过多/,
  );
  assert.throws(
    () => preFilterPosesCpu({ mask: mask16, w: 16, h: 16 }, dummyModel, dummyCat, { azStep: 15, elStep: 0 }),
    /elStep/,
  );
  assert.throws(
    () => preFilterPosesCpu({ mask: mask16, w: 16, h: 16 }, dummyModel, dummyCat, { azStep: 15, maxCandidates: 0 }),
    /maxCandidates/,
  );
  const ok = preFilterPosesCpu({ mask: mask16, w: 16, h: 16 }, dummyModel, dummyCat, {
    azStep: 90, elevations: [0], rolls: [0],
  });
  assert.equal(ok.candidates.length, 4);
});

// ------------------------------------------------------------------ A06: assets-v1 verifyStore 内容篡改校验

test('A06 (assets-v1/store): verifyStore 必重算 canonical contentHash 拦截负载篡改', () => {
  const dir = makeTempDir('bk-fix-a06-');
  try {
    const miniRoot = path.join(dir, 'mini-root');
    const storeDir = path.join(dir, 'store');
    fs.mkdirSync(path.join(miniRoot, 'catalog'), { recursive: true });
    const parts = readJSON('catalog/parts.json').parts;
    fs.writeFileSync(path.join(miniRoot, 'catalog/parts.json'), JSON.stringify({
      parts: { '3001': parts['3001'], '3004': parts['3004'] },
    }));
    fs.writeFileSync(path.join(miniRoot, 'catalog/parts-ldraw.json'), JSON.stringify({ parts: {} }));
    fs.writeFileSync(path.join(miniRoot, 'catalog/colors.json'), JSON.stringify(readJSON('catalog/colors.json')));
    fs.writeFileSync(path.join(miniRoot, 'catalog/interfaces.json'), JSON.stringify(readJSON('catalog/interfaces.json')));

    writeAssetStore(miniRoot, storeDir, { force: true });
    const healthy = verifyStore(storeDir);
    assert.equal(healthy.ok, true, `健康 store 应通过: ${JSON.stringify(healthy.problems)}`);

    // 篡改负载（把盒高从 24 改成 99），并把 def.contentHash 与 index.parts[].contentHash 同时改成假串
    const defPath = path.join(storeDir, 'definitions/3001.json');
    const indexPath = path.join(storeDir, 'index.json');
    const def = JSON.parse(fs.readFileSync(defPath, 'utf8'));
    const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    def.collision.boxes[0][3] = 99;
    const forgedHash = 'f'.repeat(64);
    def.contentHash = forgedHash;
    const row = idx.parts.find((p) => p.partId === '3001');
    row.contentHash = forgedHash;
    fs.writeFileSync(defPath, JSON.stringify(def, null, 2));
    fs.writeFileSync(indexPath, JSON.stringify(idx, null, 2));

    const tampered = verifyStore(storeDir);
    assert.equal(tampered.ok, false, '双处同改假哈希仍必须被内容哈希重算拦截');
    assert.equal(tampered.problems[0].issue, 'content-hash-mismatch');
    assert.equal(tampered.problems[0].reason, 'definition-payload-tampered');

    // 验证 applyOverrides 删旧哈希后重算结果与 verifyStore 同口径
    const built = buildIndex(miniRoot);
    const baseDef = built.definitions.get('3001');
    const ov = applyOverrides(baseDef, [{
      partId: '3001',
      baseRevision: baseDef.revision,
      spec: 'brickkit-override-v2',
      author: 'test',
      recordedAt: '2026-11-15',
      reason: 'regression',
      fields: { collision: { units: 'ldu', boxes: [[0, 80, 0, 24, 0, 40]] } },
    }]);
    assert.equal(ov.rejected.length, 0);
    const payload = { ...ov.definition };
    delete payload.contentHash;
    assert.equal(ov.definition.contentHash, contentHashOf(payload));

    // 损坏 JSON 不抛未捕获 SyntaxError，而是结构化报 invalid-definition-json
    fs.writeFileSync(defPath, '{broken json');
    const broken = verifyStore(storeDir);
    assert.equal(broken.ok, false);
    assert.equal(broken.problems[0].issue, 'invalid-definition-json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ A15: inverted / degenerate boxes

test('A15 (assets-v1/units): 拒绝 min >= max 的倒置/零厚度包围盒，定位到 boxes[i] 与轴名', () => {
  const ok = normalizeCollisionOverride({ units: 'ldu', boxes: [[0, 20, 0, 24, 0, 20]] }, [1, 1], 'brickkit-override-v2');
  assert.equal(ok.ok, true);

  const badX = normalizeCollisionOverride({ units: 'ldu', boxes: [[20, 10, 0, 24, 0, 20]] }, [1, 1], 'brickkit-override-v2');
  assert.equal(badX.ok, false);
  assert.match(badX.error, /boxes\[0\].*x 轴/);

  const zeroY = normalizeCollisionOverride({
    units: 'grid-plate-corner',
    boxes: [[0, 1, 0, 1, 0, 1], [0, 1, 2, 2, 0, 1]],
  }, [1, 1], 'brickkit-override-v2');
  assert.equal(zeroY.ok, false);
  assert.match(zeroY.error, /boxes\[1\].*y 轴/);

  const badZ = normalizeCollisionOverride({ units: 'ldu', boxes: [[0, 20, 0, 24, 5, 5]] }, [1, 1], 'brickkit-override-v2');
  assert.equal(badZ.ok, false);
  assert.match(badZ.error, /boxes\[0\].*z 轴/);
});

// ------------------------------------------------------------------ A19: ids 有限数校验与 -0 归一

test('A19 (assets-v1/ids): 拒绝 NaN/Infinity/非数字/非三元组，且 -0 规范为 +0', () => {
  for (const bad of [[NaN, 0, 0], [0, Infinity, 0], [0, 0, -Infinity], [0, undefined, 0], ['1', 0, 0], [0, 0], null]) {
    assert.throws(() => gridToLdu(bad), TypeError);
    assert.throws(() => lduToGrid(bad), TypeError);
  }
  const g = gridToLdu([-0, -0, 0]);
  const l = lduToGrid([-0, 0, -0]);
  for (const n of [...g, ...l]) {
    assert.equal(Object.is(n, 0), true, '负零必须规范化为 +0');
    assert.equal(Object.is(n, -0), false);
  }
});

// ------------------------------------------------------------------ A16: visual-hull 消费规范化 grid.dims

test('A16 (visual-hull): VoxelGrid 与 carveVisualHull 统一消费规范化 grid.dims', () => {
  const emptyGrid = new VoxelGrid();
  assert.equal(emptyGrid.xStuds, emptyGrid.dims.xStuds);

  const w = 32, h = 32;
  const fullMask = new Uint8Array(w * h).fill(1);
  const viewMasks = [
    { az: 0, el: 0, mask: fullMask, w, h },
    { az: 90, el: 0, mask: fullMask, w, h },
  ];
  const canonical = carveVisualHull(viewMasks, { xStuds: 4, yPlates: 6, zStuds: 4 });
  const aliased = carveVisualHull(viewMasks, { w: 4, h: 6, d: 4 });

  assert.deepEqual(aliased.dims, canonical.dims);
  assert.equal(aliased.xStuds, 4);
  assert.equal(aliased.yPlates, 6);
  assert.equal(aliased.zStuds, 4);

  const countFilled = (g) => {
    let n = 0;
    for (let i = 0; i < g.data.length; i += 1) if (g.data[i]) n += 1;
    return n;
  };
  const cCount = countFilled(canonical);
  const aCount = countFilled(aliased);
  assert.ok(cCount > 0, '体素雕刻结果必须非空');
  assert.equal(aCount, cCount);
});

// ------------------------------------------------------------------ A18: photo-revise R4 不重建 N^2 邻接

test('A18 (photo-revise): R4 孔洞拆除单次构图且正确区分可拆盖板与孤儿阻挡件', () => {
  const parts = readJSON('catalog/parts.json').parts;
  const cat = { parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, parts) };

  const modelParts = [];
  // 在底座铺设 80 件不相关周边砖（构造 > 80 零件模型以检验线性度与正确性）
  for (let i = 0; i < 80; i += 1) {
    const gx = (i % 10) * 4;
    const gz = Math.floor(i / 10) * 4;
    modelParts.push({ id: `pad_${i}`, part: '3001', color: 15, at: [gx, 0, gz], rot: 0, step: 1 });
  }
  // 中心 [cx=16..22, cz=16] 落在 pad_44/pad_45 上方，放两块底座砖 + 两块表面 1x2 盖板（一块自由可拆、一块下方吊着孤立件 under_orphan）
  modelParts.push({ id: 'base_free', part: '3001', color: 15, at: [16, 3, 16], rot: 0, step: 2 });
  modelParts.push({ id: 'base_load', part: '3005', color: 15, at: [20, 3, 16], rot: 0, step: 2 });
  modelParts.push({ id: 'cover_free', part: '3023', color: 4, at: [16, 6, 16], rot: 0, step: 3 });
  modelParts.push({ id: 'cover_load', part: '3023', color: 4, at: [20, 6, 16], rot: 0, step: 3 });
  modelParts.push({ id: 'under_orphan', part: '4073', color: 14, at: [21, 5, 16], rot: 0, step: 4 });

  const model = { format: 'brickbuild', version: '0.2', meta: { name: 'r4-scale', front: '+z' }, parts: modelParts };
  const diag = {
    layerProfile: { profile: [] },
    orthoHole: {
      side: 'top',
      center: { present: true, wFrac: 0.35, hFrac: 0.35, areaRatio: 0.25, source: 'test' },
    },
  };

  const t0 = performance.now();
  const res = compilePrescriptionsToActions(model, diag, cat);
  const elapsedMs = performance.now() - t0;

  assert.equal(res.ok, true);
  assert.ok(elapsedMs < 2000, `R4 >80 零件模型编译耗时过高: ${elapsedMs.toFixed(1)}ms`);
  assert.ok(res.actions.some((a) => a.op === 'detach' && a.target.partInstanceId === 'cover_free'), 'cover_free 应被生成拆除动作');
  assert.ok(!res.actions.some((a) => a.target.partInstanceId === 'cover_load'), 'cover_load 使 under_orphan 悬空，不得拆除');
  const blocked = res.skipped.find((s) => s.reason === 'hole-covered');
  assert.ok(blocked && blocked.detail.includes('cover_load') && blocked.detail.includes('under_orphan'), `应精确指出 cover_load 使 under_orphan 悬空: ${JSON.stringify(res.skipped)}`);
});

// ------------------------------------------------------------------ A08: check-observations --diff-report 校验

test('A08 (cli/brickkit.mjs): check-observations 区分省略 --diff-report 与显式传入不存在路径', () => {
  const dir = makeTempDir('bk-fix-a08-');
  try {
    const modelPath = path.join(dir, 'm.brick.json');
    const obsPath = path.join(dir, 'm.observations.json');
    fs.writeFileSync(modelPath, JSON.stringify(makeMiniModel(), null, 2));
    fs.writeFileSync(obsPath, JSON.stringify({
      format: 'brickbuild-observations',
      version: '0.1',
      model: 'mini-test',
      inventory: [
        { feature: 'body', part: ['3001'], color: 4, count: [1, 1], status: 'confirmed' },
      ],
    }, null, 2));

    const omitted = runCli(['check-observations', obsPath, '--model', modelPath]);
    assert.equal(omitted.status, 0, omitted.stderr || omitted.stdout);
    const okJson = JSON.parse(omitted.stdout);
    assert.equal(okJson.ok, true);

    const missingPath = path.join(dir, 'does-not-exist.report.json');
    const missing = runCli(['check-observations', obsPath, '--model', modelPath, '--diff-report', missingPath]);
    assert.equal(missing.status, 2);
    const errJson = JSON.parse(missing.stdout || missing.stderr);
    assert.equal(errJson.ok, false);
    assert.match(errJson.error, /找不到 --diff-report 文件/);

    const bare = runCli(['check-observations', obsPath, '--model', modelPath, '--diff-report']);
    assert.equal(bare.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ A12: CLI 参数顺序无关性与布尔/值旗标区分

test('A12 (cli/brickkit.mjs): 布尔与值旗标严格区分（validate --pretty MODEL / catalog --all 3001 / -h）', () => {
  const val = runCli(['validate', '--pretty', 'examples/cottage.brick.json']);
  assert.equal(val.status, 0, val.stderr || val.stdout);
  assert.ok(val.stdout.includes('\n  '), '--pretty 应输出多行缩进 JSON');
  assert.equal(JSON.parse(val.stdout).ok, true);

  const catSearch = runCli(['catalog', '--all', '3001']);
  assert.equal(catSearch.status, 0, catSearch.stderr || catSearch.stdout);
  const parsed = JSON.parse(catSearch.stdout);
  assert.equal(parsed.count, 4, `catalog --all 3001 不得吞掉 3001 参数（实际返回 ${parsed.count}）`);
  assert.ok(parsed.parts.every((p) => String(p.part || p.partId).startsWith('3001')));

  const help = runCli(['scaffold', '-h']);
  assert.equal(help.status, 0);
  const helpJson = JSON.parse(help.stdout);
  assert.equal(helpJson.ok, true);
  assert.equal(helpJson.command, 'scaffold');
});

// ------------------------------------------------------------------ A13: export-ldraw & viewer 自动建目录

test('A13 (cli/brickkit.mjs): export-ldraw 与 viewer 自动递归创建嵌套父目录', () => {
  const dir = makeTempDir('bk-fix-a13-');
  try {
    const modelPath = path.join(dir, 'm.brick.json');
    fs.writeFileSync(modelPath, JSON.stringify(makeMiniModel(), null, 2));

    const ldrOut = path.join(dir, 'nested/ldraw/sub/out.ldr');
    const rLdr = runCli(['export-ldraw', modelPath, '-o', ldrOut]);
    assert.equal(rLdr.status, 0, rLdr.stderr || rLdr.stdout);
    assert.ok(fs.existsSync(ldrOut) && fs.statSync(ldrOut).size > 20);

    const htmlOut = path.join(dir, 'nested/viewer/sub/out.viewer.html');
    const rHtml = runCli(['viewer', modelPath, '--geom', 'param', '-o', htmlOut]);
    assert.equal(rHtml.status, 0, rHtml.stderr || rHtml.stdout);
    assert.ok(fs.existsSync(htmlOut) && fs.statSync(htmlOut).size > 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ A14: 含 # 与空格的路径（CLI + tools/photo-probe.mjs）

test('A14 (cli + photo-probe): 含 # 与空格的路径正确转换并完成 CLI/探针执行', async () => {
  const dir = makeTempDir('bk-fix-a14 #dir ');
  try {
    const modelPath = path.join(dir, 'model #1.brick.json');
    const htmlOut = path.join(dir, 'out #sub dir', 'view #1.viewer.html');
    fs.writeFileSync(modelPath, JSON.stringify(makeMiniModel(), null, 2));

    const vRes = runCli(['viewer', modelPath, '--geom', 'param', '-o', htmlOut]);
    assert.equal(vRes.status, 0, vRes.stderr || vRes.stdout);
    assert.ok(fs.existsSync(htmlOut));

    // photo-probe.mjs 在含 # 与空格的图像路径下仍正常读色
    const pngPath = path.join(dir, 'sample #photo 1.png');
    const redImg = fillRect(blank(32, 32), 0, 0, 32, 32, [200, 30, 30, 255]);
    fs.writeFileSync(pngPath, await toPng(redImg));
    const probe = spawnSync(
      process.execPath,
      [path.join(ROOT, 'tools/photo-probe.mjs'), 'color', pngPath, '--rect', '4,4,16,16', '--top', '2'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(probe.status, 0, probe.stderr || probe.stdout);
    const probeJson = JSON.parse(probe.stdout);
    assert.equal(probeJson.image?.w, 32);
    assert.ok(Array.isArray(probeJson.nearest) && probeJson.nearest.length >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ A11: render 就绪超时不静默截图并释放浏览器/临时目录

test('A11 (cli/brickkit.mjs): render/catalog-audit 不再吞 waitForFunction 异常并在 finally 释放资源', () => {
  const cliSrc = fs.readFileSync(path.join(ROOT, 'cli/brickkit.mjs'), 'utf8');
  assert.equal(/waitForFunction\([^)]*\)\.catch\(\s*\(\)\s*=>\s*\{\s*\}\s*\)/.test(cliSrc), false, '不允许空 catch 吞掉 waitForFunction 超时');
  assert.match(cliSrc, /render 等待画面就绪超时\/失败/);
  assert.match(cliSrc, /catalog-audit 等待画面就绪超时\/失败/);

  const chrome = detectChromiumSync();
  if (!chrome.available) return;

  const dir = makeTempDir('bk-fix-a11-');
  try {
    const modelPath = path.join(dir, 'mini.brick.json');
    const okPng = path.join(dir, 'ok #1.png');
    const timeoutPng = path.join(dir, 'timeout.png');
    fs.writeFileSync(modelPath, JSON.stringify(makeMiniModel(), null, 2));

    // 1) 极短超时触发 fail-closed（不生成半成品图）
    const failRes = runCli(
      ['render', modelPath, '-o', timeoutPng, '--geom', 'param', '--w', '128', '--h', '128'],
      { ...process.env, BRICKKIT_RENDER_TIMEOUT_MS: '1' },
    );
    assert.equal(failRes.status, 2, `1ms 渲染超时应退出 2，实际 ${failRes.status}: ${failRes.stdout}`);
    const errObj = JSON.parse(failRes.stdout || failRes.stderr);
    assert.equal(errObj.ok, false);
    assert.match(errObj.error, /超时|失败/);
    assert.equal(fs.existsSync(timeoutPng), false, '超时失败不得落盘半成品截图');

    // 2) 正常 render 验证可成功渲染
    const okRes = runCli(['render', modelPath, '-o', okPng, '--geom', 'param', '--w', '128', '--h', '128']);
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
    assert.equal(JSON.parse(okRes.stdout).ok, true);
    assert.ok(fs.existsSync(okPng) && fs.statSync(okPng).size > 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ A09 + query: tools/serve.mjs 查询参数与畸形编码

function rawHttpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('A09 + query (tools/serve.mjs): /?perf=1 返回 200，GET /% 返回 400 且服务保持存活，拒绝目录穿越', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'tools/serve.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const port = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`serve startup timeout: ${buf}`)), 10000);
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      child.stderr.on('data', (d) => { buf += d.toString('utf8'); });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`serve exited early (${code}): ${buf}`)); });
    });

    const qRes = await rawHttpGet(port, '/?perf=1');
    assert.equal(qRes.status, 200);
    assert.match(String(qRes.headers['content-type'] || ''), /text\/html/);
    assert.match(qRes.body, /<html/i);
    assert.match(qRes.body, /<link rel="icon" href="data:image\/svg\+xml,/, '模板内联图标应避免外部 favicon 404');

    const apiInfo = await rawHttpGet(port, '/api/info');
    assert.equal(apiInfo.status, 200, '纯静态服务探测 /api/info 应回 200 以避免控制台 404');
    assert.deepEqual(JSON.parse(apiInfo.body), { ok: false, mode: 'static', reason: 'no-photo-session' });

    const badRes = await rawHttpGet(port, '/%');
    assert.equal(badRes.status, 400);
    assert.equal(badRes.body, 'bad request');

    const travRes = await rawHttpGet(port, '/..%2fpackage.json');
    assert.equal(travRes.status, 403);

    const aliveRes = await rawHttpGet(port, '/');
    assert.equal(aliveRes.status, 200, '处理 400/403 后服务器必须继续正常响应');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
  }
});

// ------------------------------------------------------------------ A17: fix-mecha-a2 使用 mergeCatalogParts

test('A17 (tools/fix-mecha-a2.mjs): 使用 mergeCatalogParts 保留扩展连接器（如 48336 bars）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools/fix-mecha-a2.mjs'), 'utf8');
  assert.match(src, /mergeCatalogParts\s*\(/);
  assert.equal(/\{\s*\.\.\.ext\s*,/.test(src), false, '不得再使用浅对象展开覆盖 ext 零件属性');

  const ext = readJSON('catalog/parts-ldraw.json').parts;
  const curated = readJSON('catalog/parts.json').parts;
  const merged = mergeCatalogParts(ext, curated);
  assert.ok(Array.isArray(merged['48336']?.bars) && merged['48336'].bars.length > 0, '48336 必须保留扩展目录 bars');
  // 精选目录的 48336 里**没有** studs 字段（HEAD 版本也没有），凸点数量来自扩展目录的 studs: 2。
  // 原来这里断言 `studs === true` 是照「精选目录用布尔声明凸点」的旧假设写的，从未成立——
  // 真值一直是数字 2。改成断言实际语义：数量来自扩展目录，且精选目录不覆盖它。
  assert.equal(curated['48336']?.studs, undefined, '前提：精选目录不声明 48336 的 studs，数量由扩展目录给出');
  assert.equal(merged['48336']?.studs, 2, '48336 的顶凸点数量应取扩展目录实测值 2，而不是被精选目录覆盖成布尔');
  const conns = partConnectors({ id: 'p', part: '48336', at: [0, 0, 0], rot: 0 }, merged['48336']);
  assert.equal(conns.studs.length, 3, '48336 连接器必须含 2 颗顶凸点 + 1 根把柄');
});

// ------------------------------------------------------------------ A20 & Connections P3: 文档准确性

test('A20 & Connections P3: docs/数据格式.md 与 docs/乐高拼插与防穿模规范.md 与源码口径一致', () => {
  const fmt = fs.readFileSync(path.join(ROOT, 'docs/数据格式.md'), 'utf8');
  const norm = fs.readFileSync(path.join(ROOT, 'docs/乐高拼插与防穿模规范.md'), 'utf8');

  // hinge-overconstrained 默认开启（不误称须由 --motion-audit 打开）
  assert.match(fmt, /`hinge-overconstrained`\s*不受旗标控制/);
  assert.match(fmt, /`--wheel-ground-audit`/);
  // stud-intrusion 按单颗凸点检测 + approxIntruder / pairConnected 豁免
  assert.match(fmt, /`stud-intrusion`[\s\S]*0\.02[\s\S]*`approxIntruder`/);
  assert.match(norm, /0\.08[\s\S]*0\.20/);
  assert.match(norm, /`stud-intrusion`[\s\S]*`approxIntruder`/);
  // 连续 structureSim 公式无 0.98 跳变
  assert.match(fmt, /0\.75\s*\*\s*positionSim\s*\+\s*0\.25\s*\*\s*colorGridSim/);
  assert.match(fmt, /0\.105/);
  assert.match(norm, /0\.75\s*\*\s*positionSim\s*\+\s*0\.25\s*\*\s*colorGridSim/);
});
