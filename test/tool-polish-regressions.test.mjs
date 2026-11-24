import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createBuilder } from '../src/core/builder.js';
import { loadFullCatalog } from '../src/core/builder/mirror-pair.js';
import { partConnectors, checkPhotos } from '../src/core/core.js';
import { checkPhotoTier } from '../src/core/photo-tiers.js';
import { auditCatalog } from '../src/core/catalog-audit.mjs';
import { partGeometry } from '../src/viewer/geom.js';
import { refCandidates, safeJoin } from '../src/ldraw/ldraw.js';
import { diagnoseConversion, generateScaffoldCode } from '../src/core/photo-convert.js';
import { filterMainForegroundMask } from '../src/core/convert/layer-profile.js';
import { scorePair } from '../src/core/diff.js';
import { normalizePhotoWhiteBalance } from '../src/core/diff/metrics.js';
import { mats, glassMat } from '../src/editor/model-scene.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli', 'brickkit.mjs');

async function makeSolidRectPng(w, h, bgRgba, rects = []) {
  const buf = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    buf[o] = bgRgba[0];
    buf[o + 1] = bgRgba[1];
    buf[o + 2] = bgRgba[2];
    buf[o + 3] = bgRgba[3] ?? 255;
  }
  for (const r of rects) {
    const x0 = Math.max(0, r.x), x1 = Math.min(w, r.x + r.w);
    const y0 = Math.max(0, r.y), y1 = Math.min(h, r.y + r.h);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const o = (y * w + x) * 4;
        buf[o] = r.rgba[0];
        buf[o + 1] = r.rgba[1];
        buf[o + 2] = r.rgba[2];
        buf[o + 3] = r.rgba[3] ?? 255;
      }
    }
  }
  return sharp(buf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

// ---------- Priority 1: 手性楔形板镜像一致性 & 目录机查 ----------

test('P1: 41769/41770 与 43720/43721 手性镜像与顶凸点网格一致，auditCatalog 零误错', async () => {
  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'parts.json'), 'utf8'));
  const cat = { version: curated.version, parts: curated.parts, colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'colors.json'), 'utf8')).colors };

  const c41769 = partConnectors({ id: 'wR', part: '41769', color: 14, at: [0, 0, 0], rot: 0, step: 1 }, cat.parts['41769']);
  const c41770 = partConnectors({ id: 'wL', part: '41770', color: 14, at: [0, 0, 0], rot: 0, step: 1 }, cat.parts['41770']);
  const studsR = c41769.studs.map((s) => `${+(2 - s.pos[0]).toFixed(3)}:${+s.pos[2].toFixed(3)}`).sort();
  const studsL = c41770.studs.map((s) => `${+s.pos[0].toFixed(3)}:${+s.pos[2].toFixed(3)}`).sort();
  assert.equal(studsR.length, 4);
  assert.deepEqual(studsR, studsL, '41769 顶凸点必须是 41770 沿 X 镜像');

  const recR = c41769.receptors.filter((r) => r.kind === 'antistud').map((r) => `${+(2 - r.pos[0]).toFixed(3)}:${+r.pos[2].toFixed(3)}`).sort();
  const recL = c41770.receptors.filter((r) => r.kind === 'antistud').map((r) => `${+r.pos[0].toFixed(3)}:${+r.pos[2].toFixed(3)}`).sort();
  assert.equal(recR.length, 5);
  assert.deepEqual(recR, recL, '41769 底孔受体必须是 41770 沿 X 镜像');

  assert.equal(cat.parts['43720'].chiralPair, '43721');
  assert.equal(cat.parts['43721'].chiralPair, '43720');

  // 参数化几何 41769(side=R) vs 41770(side=L)：含楔面顶点与顶凸点应精确 X-镜像（x -> -x）
  const gR = partGeometry('41769').main;
  const gL = partGeometry('41770').main;
  assert.ok(gR?.boundingBox && gL?.boundingBox);
  assert.ok(Math.abs(gR.boundingBox.min.x + gL.boundingBox.max.x) < 1e-4);
  assert.ok(Math.abs(gR.boundingBox.max.x + gL.boundingBox.min.x) < 1e-4);
  const posSet = (geom, mirrorX = false) => {
    const arr = geom.attributes.position.array;
    const s = new Set();
    for (let i = 0; i < arr.length; i += 3) {
      const x = (mirrorX ? -arr[i] : arr[i]).toFixed(3);
      const y = arr[i + 1].toFixed(3);
      const z = arr[i + 2].toFixed(3);
      s.add(`${x === '-0.000' ? '0.000' : x},${y === '-0.000' ? '0.000' : y},${z === '-0.000' ? '0.000' : z}`);
    }
    return s;
  };
  assert.deepEqual(posSet(gR, true), posSet(gL, false), '41769 参数化网格顶点应为 41770 的精确 X 镜像');

  // auditCatalog 子集审计：41769/41770/43720/43721 均应 0 errors
  const ldrawDir = path.join(ROOT, 'catalog', 'ldraw');
  const fullDir = path.join(ROOT, 'catalog', 'ldraw-full');
  const roots = [ldrawDir, ...(fs.existsSync(fullDir) ? [fullDir] : [])];
  const cache = new Map();
  const readLib = (raw) => {
    const key = String(raw).toLowerCase();
    if (cache.has(key)) return cache.get(key);
    let t = null;
    for (const lp of refCandidates(key)) {
      for (const root of roots) {
        const f = safeJoin(root, lp);
        if (f && fs.existsSync(f)) { t = fs.readFileSync(f, 'utf8'); break; }
      }
      if (t) break;
    }
    cache.set(key, t);
    return t;
  };
  const subCat = {
    version: curated.version,
    parts: {
      '41769': cat.parts['41769'],
      '41770': cat.parts['41770'],
      '43720': cat.parts['43720'],
      '43721': cat.parts['43721'],
    },
    colors: cat.colors,
  };
  const audit = await auditCatalog({ cat: subCat, readLib, renderFn: null });
  assert.equal(audit.summary.ok, true, `auditCatalog 子集失败: ${JSON.stringify(audit.results)}`);
  for (const row of audit.results) {
    assert.equal(row.pass, true);
    assert.deepEqual(row.reasons ?? [], [], `件 ${row.part} 存在审计异常`);
  }

  // 负向验证：若故意把 41769 studCells 改回未镜像坐标，auditCatalog 应立刻报错拦截
  const badSubCat = {
    ...subCat,
    parts: {
      ...subCat.parts,
      '41769': { ...subCat.parts['41769'], studCells: [[0, 0], [0, 1], [0, 2], [0, 3]] },
    },
  };
  const badAudit = await auditCatalog({ cat: badSubCat, readLib, renderFn: null });
  assert.equal(badAudit.summary.ok, false, '手性镜像被破坏时 auditCatalog 必须检出异常');
  const row41769 = badAudit.results.find((r) => r.part === '41769');
  assert.ok((row41769?.reasons || []).some((m) => m.includes('chiralPair') || m.includes('wedge .dat')));
});

// ---------- Priority 2: kind:"top"、杂散前景滤除、白色模型自动救援 ----------

test('P2: checkPhotos 与 checkPhotoTier 接受 kind:"top" 命中顶视槽位', () => {
  const manifest = {
    photos: [
      { id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0 },
      { id: 'right', file: 'right.png', kind: 'exterior', azimuth: 90, elevation: 0 },
      { id: 'back', file: 'back.png', kind: 'exterior', azimuth: 180, elevation: 0 },
      { id: 'left', file: 'left.png', kind: 'exterior', azimuth: 270, elevation: 0 },
      { id: 'top', file: 'top.png', kind: 'top' },
    ],
  };
  const cp = checkPhotos(manifest, { parts: [], mechanisms: [] });
  assert.ok(cp.have.some((h) => h.slot === 'top' && h.photo === 'top'), 'checkPhotos 应将 kind:"top" 匹配到 top 槽位');
  assert.ok(!cp.missing.some((m) => m.slot === 'top'), '不应再报缺 top');

  const tier = checkPhotoTier(manifest, null, { preset: 'ortho-minimal' });
  assert.ok(tier.haveSlots.some((h) => h.slot === 'top' && h.photo === 'top'), 'checkPhotoTier(ortho-minimal) 应命中 top 槽位');
  assert.ok(!tier.missingSlots.some((m) => m.slot === 'top'));
});

test('P2: filterMainForegroundMask 剔除边缘小噪点岛屿并保留主连通块', () => {
  const w = 120, h = 120;
  const mask = new Uint8Array(w * h);
  // 主块：50x50 = 2500 px
  for (let y = 35; y < 85; y++) {
    for (let x = 35; x < 85; x++) mask[y * w + x] = 1;
  }
  // 左上角杂散岛屿：6x6 = 36 px (1.44% < 2.5%)
  for (let y = 2; y < 8; y++) {
    for (let x = 2; x < 8; x++) mask[y * w + x] = 1;
  }
  const filtered = filterMainForegroundMask(mask, w, h);
  let mainCount = 0, noiseCount = 0;
  for (let y = 35; y < 85; y++) {
    for (let x = 35; x < 85; x++) mainCount += filtered[y * w + x];
  }
  for (let y = 2; y < 8; y++) {
    for (let x = 2; x < 8; x++) noiseCount += filtered[y * w + x];
  }
  assert.equal(mainCount, 2500);
  assert.equal(noiseCount, 0, '小于 2.5% 的边缘孤立前景碎片应被剔除');
});

test('P2: diagnoseConversion 对白底近白模型自动触发 whiteRescue 救援', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-p2-'));
  try {
    // 400x400 纯白背景 [255,255,255] + 左右两端着色翼段中间夹近白机身 [238,238,238]（ΔL=5.7）
    // 无 whiteRescue 时洪泛会吞掉中间白色导致掩膜碎成两块 (degraded=true)；
    // 默认未显式传 whiteRescue 时 diagnoseConversion 应自动启用 whiteRescue 重连通为完整 240x120 主体 (aspect≈2.0)
    const pngBuf = await makeSolidRectPng(400, 400, [255, 255, 255, 255], [
      { x: 80, y: 140, w: 35, h: 120, rgba: [220, 175, 40, 255] },
      { x: 115, y: 140, w: 170, h: 120, rgba: [238, 238, 238, 255] },
      { x: 285, y: 140, w: 35, h: 120, rgba: [110, 110, 110, 255] },
    ]);
    fs.writeFileSync(path.join(tmpDir, 'front.png'), pngBuf);
    fs.writeFileSync(path.join(tmpDir, 'right.png'), pngBuf);
    const cat = loadFullCatalog();
    const b = createBuilder({ catalog: cat, meta: { name: 'white-test' } });
    b.add('3001', 15, { at: [0, 0, 0], step: 1 });
    const model = b.toJSON();
    const photoSet = {
      photos: [
        { id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0 },
        { id: 'right', file: 'right.png', kind: 'exterior', azimuth: 90, elevation: 0 },
      ],
    };
    const diag = await diagnoseConversion(model, cat, photoSet, tmpDir, { noRender: true, bands: 3 });
    assert.ok(diag.dimensionSolver.aspectRatios.target.xy !== null, `白底近白图应自动触发 whiteRescue 并提取 target.xy: ${JSON.stringify(diag.dimensionSolver.aspectRatios)}`);
    assert.ok(
      diag.dimensionSolver.aspectRatios.target.xy >= 1.8 && diag.dimensionSolver.aspectRatios.target.xy <= 2.2,
      `auto whiteRescue 应还原完整 240x120 机身宽高比 (~2.0)，实际为 ${diag.dimensionSolver.aspectRatios.target.xy}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------- Priority 3: 白纸底色自动白平衡 ----------

test('P3: normalizePhotoWhiteBalance 中性纸不改动、暖黄偏色纸纠正并提升 scorePair colorSim', async () => {
  const w = 100, h = 100;
  const fgMask = new Uint8Array(w * h);
  for (let y = 25; y < 75; y++) for (let x = 25; x < 75; x++) fgMask[y * w + x] = 1;

  // 1) 中性白纸底 [242, 242, 241]（spread = 1 < 2）
  const neutralRgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const isFg = fgMask[i] === 1;
    neutralRgba[o] = isFg ? 180 : 242;
    neutralRgba[o + 1] = isFg ? 180 : 242;
    neutralRgba[o + 2] = isFg ? 180 : 241;
    neutralRgba[o + 3] = 255;
  }
  const neutralRes = normalizePhotoWhiteBalance(neutralRgba, w, h, fgMask);
  assert.equal(neutralRes.applied, false);

  // 2) 暖黄灯光偏色纸底 [244, 231, 199]（spread=45）+ 前景中灰砖在暖光下偏黄 [164, 155, 134]
  const warmRgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const isFg = fgMask[i] === 1;
    warmRgba[o] = isFg ? 164 : 244;
    warmRgba[o + 1] = isFg ? 155 : 231;
    warmRgba[o + 2] = isFg ? 134 : 199;
    warmRgba[o + 3] = 255;
  }
  const warmRes = normalizePhotoWhiteBalance(warmRgba, w, h, fgMask);
  assert.equal(warmRes.applied, true);
  assert.ok(warmRes.gains[2] > 1.1, '暖黄偏色应显式拉高 B 通道增益');
  const cx = 50, cy = 50, centerIdx = (cy * w + cx) * 4;
  assert.ok(
    Math.abs(warmRes.rgba[centerIdx] - warmRes.rgba[centerIdx + 2]) < Math.abs(164 - 134),
    '纠正后中灰前景 R/B 色差应显著减小',
  );

  // 3) 端到端 scorePair：暖黄灯光下中灰块 vs 纯白渲染背景下的中灰块，开启白平衡后 colorSim 更高
  const warmPhotoBuf = await makeSolidRectPng(160, 160, [244, 231, 199, 255], [
    { x: 40, y: 40, w: 80, h: 80, rgba: [164, 155, 134, 255] },
  ]);
  const renderBuf = await makeSolidRectPng(160, 160, [255, 255, 255, 255], [
    { x: 40, y: 40, w: 80, h: 80, rgba: [148, 148, 148, 255] },
  ]);
  const sNoWb = await scorePair(warmPhotoBuf, renderBuf, { whiteBalance: false });
  const sWithWb = await scorePair(warmPhotoBuf, renderBuf, { whiteBalance: true });
  assert.ok(
    sWithWb.colorSim > sNoWb.colorSim,
    `白平衡开启应提升 colorSim（${sWithWb.colorSim} vs ${sNoWb.colorSim}）`,
  );
});

// ---------- Priority 4: Builder 完整目录/模块/toJSON、脚手架全库合并、CLI 快捷命令 ----------

test('P4: loadFullCatalog + createBuilder 默认目录/addModule/toJSON 与 generateScaffoldCode 全库合并', () => {
  assert.equal(createBuilder.loadFullCatalog, loadFullCatalog);
  const fullCat = loadFullCatalog();
  assert.ok(fullCat.parts['3001'], '应包含精选目录零件 3001');
  assert.ok(fullCat.parts['50950'], '应包含 LDraw 扩充零件 50950');
  assert.ok(fullCat.parts['49668'], '应包含 LDraw 扩充零件 49668');
  assert.ok(fullCat.colors['14'], '应包含颜色表');

  const b = createBuilder({ meta: { name: 'p4-test' } });
  b.add('50950', 14, { at: [0, 0, 0], step: 1, module: 'wing' });
  b.addModule('wing', '机翼');
  b.module({ id: 'cockpit', label: '座舱' });
  const m = b.toJSON();
  assert.equal(m.parts.length, 1);
  assert.deepEqual(m.modules, [
    { id: 'wing', label: '机翼' },
    { id: 'cockpit', label: '座舱' },
  ]);

  const code = generateScaffoldCode({
    solvedDimensions: { w: 4, d: 4, hPlates: 6 },
    layerProfile: [],
    prescriptions: [],
  }, { name: 'smoke', dims: '4x4x6' });
  assert.match(code, /parts-ldraw\.json/);
  assert.match(code, /readJson\(path\.join\(ROOT, 'catalog', 'parts\.json'\)\)\.parts/);
});

test('P4: CLI ldraw / validate --strict / render --preset six-view 冒烟', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-cli-p4-'));
  try {
    const b = createBuilder({ meta: { name: 'cli-smoke' } });
    const p1 = b.add('3001', 14, { at: [0, 0, 0], step: 1 });
    b.add('3001', 71, { on: p1.id, stud: 0, step: 2 });
    const modelFile = path.join(tmpDir, 'smoke.brick.json');
    b.save(modelFile);

    const ldrOut = path.join(tmpDir, 'smoke.ldr');
    const ldrawOut = JSON.parse(execFileSync(process.execPath, [CLI, 'ldraw', modelFile, '-o', ldrOut], { encoding: 'utf8' }));
    assert.equal(ldrawOut.ok, true);
    assert.ok(fs.existsSync(ldrOut));

    const valOut = JSON.parse(execFileSync(process.execPath, [CLI, 'validate', modelFile, '--strict'], { encoding: 'utf8' }));
    assert.equal(valOut.ok, true);
    assert.equal(valOut.stats?.gravityOverhangUncertain, 0, '--strict 应开启 seamAudit（写入 gravityOverhangUncertain）');

    // 验证 --strict 同时开启 strictAssembly（离散连通块升级为 error: scattered-parts-tray）
    const b2 = createBuilder({ meta: { name: 'cli-strict-scatter' } });
    b2.add('3001', 14, { at: [0, 0, 0], step: 1 });
    b2.add('3001', 71, { at: [10, 0, 0], step: 1 });
    const scatterFile = path.join(tmpDir, 'scatter.brick.json');
    b2.save(scatterFile);
    let strictFailed = false;
    try {
      execFileSync(process.execPath, [CLI, 'validate', scatterFile, '--strict'], { encoding: 'utf8' });
    } catch (e) {
      strictFailed = true;
      const errOut = JSON.parse(String(e.stdout || '{}'));
      assert.ok((errOut.errors || []).some((x) => x.code === 'scattered-parts-tray'), '--strict 应开启 strictAssembly');
    }
    assert.equal(strictFailed, true);

    const pngOut = path.join(tmpDir, 'six.png');
    const renderOut = JSON.parse(execFileSync(process.execPath, [CLI, 'render', modelFile, '--preset', 'six-view', '--geom', 'param', '--no-browser', '-o', pngOut], { encoding: 'utf8' }));
    assert.equal(renderOut.ok, true);
    assert.equal(renderOut.preset, 'six-view');
    assert.equal(renderOut.views, 6);
    assert.ok(fs.existsSync(pngOut) && fs.statSync(pngOut).size > 1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------- Composite Primitives & Viewer ABS Material ----------

test('Composite: symmetricWings 多层手性镜像/非对称配色与整组原子回滚', () => {
  const b = createBuilder({ meta: { name: 'sym-wings-test' } });
  // 底座跨 x=4..9
  b.add('3020', 0, { at: [5, 0, 8], rot: 0, step: 1 });
  b.add('3022', 0, { at: [4, 1, 8], rot: 0, step: 1 });
  b.add('3022', 0, { at: [8, 1, 8], rot: 0, step: 1 });

  const wings = b.symmetricWings([
    { part: '41770', color: 1, rightColor: 272, at: [1, 2, 8], rot: 270 },
    { part: '41770', color: 15, at: [1, 3, 8], rot: 270 },
  ], { centerX: 7, step: 2, module: 'wings' });

  assert.equal(wings.pairs.length, 2);
  assert.equal(wings.left[0].part, '41770');
  assert.equal(wings.right[0].part, '41769');
  assert.equal(wings.left[0].color, 1);
  assert.equal(wings.right[0].color, 272);
  assert.equal(wings.left[1].color, 15);
  assert.equal(wings.right[1].color, 15);
  assert.equal(b.parts().length, 7);

  // 负例：第 1 层合法，第 2 层刻意撞上中心底座，整组必须原子回滚，零件数保持 7
  assert.throws(() => {
    b.symmetricWings([
      { part: '3024', color: 14, at: [1, 4, 8], rot: 0 },
      { part: '3001', color: 4, at: [5, 0, 8], rot: 0 },
    ], { centerX: 7, step: 3, module: 'wings' });
  }, /symmetricWings.*已整组回滚/);
  assert.equal(b.parts().length, 7, '第 2 层失败时第 1 层也必须整组回滚');
});

test('Composite: hingedAssembly 自动注册 module + mechanism 并通过 motionAudit', () => {
  const b = createBuilder({ meta: { name: 'hinged-asm-test' } });
  b.addModule('base', '基座');
  const bar = b.add('48336', 4, { at: [0, 0, 0], rot: 0, up: '+y', step: 1, module: 'base' });

  const res = b.hingedAssembly({
    id: 'flap_hinge',
    label: '舵面合页',
    type: 'hinge',
    pivot: [1, 0.5, 1.22],
    axis: 'x',
    range: [-45, 45],
    restAngle: 0,
    step: 2,
    parts: [
      { part: '63868', color: 4, on: bar.id, stud: 2, receptor: 2, rot: 180, up: '+y' },
    ],
  });

  const model = b.toJSON();
  assert.ok(model.modules.some((m) => m.id === 'flap_hinge' && m.label === '舵面合页'));
  assert.equal(model.mechanisms.length, 1);
  assert.deepEqual(res.mechanism.axis, [1, 0, 0]);
  assert.deepEqual(res.mechanism.parts, [res.parts[0].id]);

  const val = b.validate({ motionAudit: true });
  assert.equal(val.ok, true, `hingedAssembly 校验失败: ${val.errors.map((e) => e.msg).join('; ')}`);
});

test('Viewer Material: mats() 升级为真实 ABS 塑料物理着色参数', () => {
  const m = mats(14);
  assert.equal(m.solid.clearcoat, 0.56);
  assert.equal(m.solid.clearcoatRoughness, 0.16);
  assert.equal(m.solid.sheen, 0.08);
  assert.equal(m.solid.roughness, 0.22);
  assert.ok(m.solid.ior >= 1.45);
  assert.equal(glassMat.ior, 1.52);
  assert.equal(glassMat.clearcoat, 0.6);
});
