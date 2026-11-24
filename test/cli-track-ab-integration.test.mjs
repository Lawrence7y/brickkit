import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createMcpServer } from '../src/mcp/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    shell: false,
  });
  let json = null;
  const text = (res.stdout || '').trim();
  if (text) {
    const lastLine = text.split('\n').pop();
    try { json = JSON.parse(text); } catch {
      try { json = JSON.parse(lastLine); } catch { json = null; }
    }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

async function makeSilhouettePng(filePath, { w = 240, h = 240, rects = [[60, 60, 120, 120]], fg = [200, 35, 35], bg = [245, 245, 245] } = {}) {
  const raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    raw[i * 3] = bg[0];
    raw[i * 3 + 1] = bg[1];
    raw[i * 3 + 2] = bg[2];
  }
  for (const [rx, ry, rw, rh] of rects) {
    for (let y = ry; y < Math.min(h, ry + rh); y++) {
      for (let x = rx; x < Math.min(w, rx + rw); x++) {
        const o = (y * w + x) * 3;
        raw[o] = fg[0];
        raw[o + 1] = fg[1];
        raw[o + 2] = fg[2];
      }
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toFile(filePath);
}

test('CLI: check-photos --mask-preflight 与 mask-gen 端到端', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-cli-mask-'));
  try {
    const dir = path.join(tmp, 'photos');
    // 1 个完整块 + 1 个 5 碎片块
    await makeSilhouettePng(path.join(dir, 'ok.png'), {
      rects: [[60, 60, 120, 120]],
      fg: [30, 80, 200],
    });
    await makeSilhouettePng(path.join(dir, 'frag.png'), {
      rects: [
        [20, 20, 30, 30],
        [180, 20, 30, 30],
        [20, 180, 30, 30],
        [180, 180, 30, 30],
        [105, 105, 30, 30],
      ],
      fg: [200, 30, 30],
    });
    const photosPath = path.join(tmp, 'p.photos.json');
    fs.writeFileSync(photosPath, JSON.stringify({
      photos: [
        { id: 'ok_v', file: 'ok.png', kind: 'exterior', azimuth: 0, elevation: 0 },
        { id: 'frag_v', file: 'frag.png', kind: 'exterior', azimuth: 90, elevation: 0 },
      ],
    }, null, 2));

    const pf = runCli(['check-photos', photosPath, '--dir', dir, '--mask-preflight']);
    assert.ok(pf.json && pf.json.maskPreflight, `应包含 maskPreflight 字段：${pf.stdout}`);
    assert.equal(pf.json.maskPreflight.checked, 2);
    assert.equal(pf.json.maskPreflight.fragmented, 1);
    assert.ok(pf.json.warnings.some((w) => w.code === 'mask-fragmented' && w.photo === 'frag_v'));

    const maskOut = path.join(tmp, 'masks');
    const outPhotos = path.join(tmp, 'p.masked.json');
    const mg = runCli(['mask-gen', photosPath, '--dir', dir, '--out-dir', maskOut, '--write-photos', outPhotos]);
    assert.equal(mg.status, 0, mg.stderr || mg.stdout);
    assert.equal(mg.json.generated.length, 2);
    assert.ok(fs.existsSync(path.join(maskOut, 'ok_v.mask.png')));
    assert.ok(fs.existsSync(outPhotos));
    const updated = JSON.parse(fs.readFileSync(outPhotos, 'utf8'));
    assert.equal(updated.photos[0].foregroundMask.reviewed, false, 'mask-gen 产出 reviewed 必须为 false');
    assert.ok(updated.photos[0].foregroundMask.sha256);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI: calibration-mat, bom-check, mesh-voxelize, validate --color-availability 与 grill', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-cli-ab-'));
  try {
    // 1. calibration-mat
    const matSvg = path.join(tmp, 'mat.svg');
    const mat = runCli(['calibration-mat', '--theme', 'chroma-green', '-o', matSvg]);
    assert.equal(mat.status, 0, mat.stderr || mat.stdout);
    assert.equal(mat.json.ok, true);
    assert.equal(mat.json.theme, 'chroma-green');
    assert.equal(mat.json.metadata.paper.widthMm, 297);
    assert.equal(mat.json.metadata.paper.heightMm, 210);
    assert.ok(fs.existsSync(matSvg));
    assert.ok(fs.readFileSync(matSvg, 'utf8').includes('297mm'));

    // 2. bom-check (ok & exceeded)
    const modelPath = path.join(tmp, 'm.brick.json');
    fs.writeFileSync(modelPath, JSON.stringify({
      format: 'brickbuild',
      version: '0.2',
      meta: { name: 'cli-test', front: '+z' },
      parts: [
        { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
        { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      ],
    }, null, 2));
    const bagOk = path.join(tmp, 'bag-ok.json');
    const bagShort = path.join(tmp, 'bag-short.xml');
    fs.writeFileSync(bagOk, JSON.stringify([{ part: '3001', color: 4, qty: 2 }]));
    fs.writeFileSync(bagShort, '<INVENTORY><ITEM><ITEMTYPE>P</ITEMTYPE><ITEMID>3001</ITEMID><COLOR>5</COLOR><MINQTY>1</MINQTY></ITEM></INVENTORY>');

    const bcOk = runCli(['bom-check', modelPath, '--bag', bagOk, '--format', 'json']);
    assert.equal(bcOk.status, 0);
    assert.equal(bcOk.json.ok, true);
    assert.equal(bcOk.json.coverage, 1);

    const bcFail = runCli(['bom-check', modelPath, '--bag', bagShort, '--format', 'bricklink']);
    assert.equal(bcFail.status, 1);
    assert.equal(bcFail.json.ok, false);
    assert.equal(bcFail.json.exceeded.length, 1);

    // 3. validate --color-availability
    const caFile = path.join(tmp, 'avail.json');
    fs.writeFileSync(caFile, JSON.stringify({ '3001': [1, 15] })); // 3001 不含红色(4)
    const val = runCli(['validate', modelPath, '--color-availability', caFile]);
    assert.equal(val.status, 0); // warning 不算 error
    assert.ok(val.json.colorAvailability);
    assert.equal(val.json.colorAvailability.unavailable.length, 2);
    assert.ok(val.json.warnings.some((w) => w.code === 'color-unavailable'));

    // 4. mesh-voxelize (.obj)
    const objFile = path.join(tmp, 'box.obj');
    fs.writeFileSync(objFile, [
      'v 0 0 0', 'v 16 0 0', 'v 16 9.6 0', 'v 0 9.6 0',
      'v 0 0 16', 'v 16 0 16', 'v 16 9.6 16', 'v 0 9.6 16',
      'f 1 2 3 4', 'f 5 6 7 8', 'f 1 2 6 5', 'f 2 3 7 6', 'f 3 4 8 7', 'f 4 1 5 8',
    ].join('\n'));
    const voxOut = path.join(tmp, 'vox.json');
    const mv = runCli(['mesh-voxelize', objFile, '--unit-scale', '1', '-o', voxOut]);
    assert.equal(mv.status, 0, mv.stderr || mv.stdout);
    assert.equal(mv.json.dims.xStuds, 2);
    assert.equal(mv.json.dims.yPlates, 3);
    assert.equal(mv.json.dims.zStuds, 2);
    assert.ok(fs.existsSync(voxOut));

    // 5. grill (scan + apply)
    const obsFile = path.join(tmp, 'obs.json');
    fs.writeFileSync(obsFile, JSON.stringify({ format: 'brickbuild-observations', lockedFacts: [] }));
    const gScan = runCli(['grill', '--model', modelPath, '--observations', obsFile, '--round', '1', '--max-questions', '2']);
    assert.equal(gScan.status, 0);
    assert.equal(gScan.json.mode, 'scan');
    assert.ok(gScan.json.questions.length <= 2 && gScan.json.questions.length >= 1);

    const ansFile = path.join(tmp, 'answers.json');
    fs.writeFileSync(ansFile, JSON.stringify([
      { id: gScan.json.questions[0].id, action: 'confirm', value: 'symmetric-x', partIds: ['p1'] },
    ]));
    const obsOut = path.join(tmp, 'obs.next.json');
    const gApply = runCli(['grill', '--model', modelPath, '--observations', obsFile, '--answers', ansFile, '-o', obsOut]);
    assert.equal(gApply.status, 0, gApply.stderr || gApply.stdout);
    assert.equal(gApply.json.mode, 'apply');
    assert.equal(gApply.json.lockCheck.ok, true);
    assert.equal(gApply.json.lockedFacts[0].authority, 'user-confirmed');
    assert.ok(fs.existsSync(obsOut));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI: diff --projection perspective --no-browser 与 scaffold --dims-base xz --archetype fuselage-wing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-cli-diff-scaf-'));
  try {
    const dir = path.join(tmp, 'photos');
    await makeSilhouettePng(path.join(dir, 'front.png'), { w: 200, h: 120, rects: [[30, 30, 140, 60]], fg: [30, 80, 200] });
    await makeSilhouettePng(path.join(dir, 'side.png'), { w: 200, h: 120, rects: [[50, 30, 100, 60]], fg: [30, 80, 200] });
    await makeSilhouettePng(path.join(dir, 'top.png'), { w: 200, h: 200, rects: [[20, 60, 160, 80]], fg: [30, 80, 200] });
    const photosPath = path.join(tmp, 'p.photos.json');
    fs.writeFileSync(photosPath, JSON.stringify({
      photos: [
        { id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0 },
        { id: 'side', file: 'side.png', kind: 'exterior', azimuth: 90, elevation: 0 },
        { id: 'top', file: 'top.png', kind: 'exterior', azimuth: 0, elevation: 88 },
      ],
    }, null, 2));
    const modelPath = path.join(tmp, 'ship.brick.json');
    fs.writeFileSync(modelPath, JSON.stringify({
      format: 'brickbuild',
      version: '0.2',
      meta: { name: 'ship', front: '+z' },
      parts: [{ id: 'p1', part: '3001', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
    }, null, 2));

    const diffRes = runCli(['diff', modelPath, '--photos', photosPath, '--dir', dir, '--out-dir', path.join(tmp, 'out-diff'), '--no-browser', '--mode', 'fixed', '--projection', 'perspective', '--fov', '42', '--w', '160']);
    assert.ok(diffRes.status === 0 || diffRes.status === 1);
    assert.equal(diffRes.json.photos[0].projection, 'perspective');
    assert.equal(diffRes.json.photos[0].fovUsed, 42);

    const scafScript = path.join(tmp, 'gen-ship.mjs');
    const scafModel = path.join(tmp, 'ship-gen.brick.json');
    const scafRes = runCli(['scaffold', '--photos', photosPath, '--dir', dir, '-o', scafScript, '--model-out', scafModel, '--dims-base', 'xz', '--archetype', 'fuselage-wing']);
    assert.equal(scafRes.status, 0, scafRes.stderr || scafRes.stdout);
    assert.equal(scafRes.json.archetype, 'fuselage-wing');
    assert.ok(fs.existsSync(scafScript));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCP: 新增 6 个工具 (mask_preflight, mask_gen, calibration_mat, bom_bag_check, grill_scan, grill_apply) 正常注册并可执行', async () => {
  const srv = createMcpServer({ rootDir: ROOT });
  const listRes = await srv.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = new Set(listRes.result.tools.map((t) => t.name));
  for (const t of ['mask_preflight', 'mask_gen', 'calibration_mat', 'bom_bag_check', 'grill_scan', 'grill_apply']) {
    assert.ok(names.has(t), `MCP 缺少新工具 ${t}`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-mcp-ab-'));
  try {
    const matRes = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'calibration_mat', arguments: { theme: 'chroma-blue', outPath: path.join(tmp, 'mat.svg') } },
    });
    assert.equal(matRes.result.structuredContent.ok, true);
    assert.ok(fs.existsSync(path.join(tmp, 'mat.svg')));

    const bagRes = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'bom_bag_check',
        arguments: {
          model: { parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0] }] },
          bag: [{ part: '3001', color: 4, qty: 1 }],
          format: 'json',
        },
      },
    });
    assert.equal(bagRes.result.structuredContent.ok, true);
    assert.equal(bagRes.result.structuredContent.coverage, 1);

    const grillRes = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'grill_scan',
        arguments: { model: { parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0] }] }, maxQuestions: 2 },
      },
    });
    assert.equal(grillRes.result.structuredContent.ok, true);
    assert.ok(grillRes.result.structuredContent.questions.length >= 1);

    const applyRes = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'grill_apply',
        arguments: {
          observations: { format: 'brickbuild-observations', lockedFacts: [] },
          answers: [{ id: 'anchor:symmetry', action: 'confirm', key: 'anchor.symmetry', value: 'symmetric-x' }],
        },
      },
    });
    assert.equal(applyRes.result.structuredContent.ok, true);
    assert.equal(applyRes.result.structuredContent.lockedFacts.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
