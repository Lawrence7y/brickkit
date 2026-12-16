/**
 * Phase 36 Task E — 独立验收（A/B/C/D 完成后）。
 *
 * 本文件不使用 projectVisibleOwners / registerViews / extractPhotoMask 等被测实现来制造真值，
 * 而是用文件内的解析正交投影（roll=0, el=0, az=0/180）独立栅格化，sharp 生成 PNG 照片与掩膜，
 * 再驱动真实 CLI suggest-corrections。所有装置使用真实目录件号与真实凸点连接，
 * 目标件不声明 snap 父锁、不锁定、颜色与目录一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { mergeCatalogParts } from '../src/core/catalog/merge.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-corrections/1';
const PLATE = 0.4;
const PAD = 0.08;
const W = 224;
const H = 96;
const BG = [245, 245, 245];

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const rgbOfHex = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

// 目录作为纯数据读取，不调用任何被测投影/校正实现。
const defs = (() => {
  const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
  const cur = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
  return mergeCatalogParts(ext, cur);
})();
const catalogColors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;

// 装置中的两个真实件号及其独立声明的几何（格）：3007=8x2x3 基座，3003=2x2x3 顶件。
const BASE_PART = '3007';
const TOP_PART = '3003';
const BASE_COLOR = 4;
const TOP_COLOR = 14;
const BASE_AT = [0, 0, 0];
const WRONG_AT = [1, 3, 0];
const TRUE_AT = [2, 3, 0];

// E11 无歧义装置：更深的基座 + x/z 双向错位，四方向视角可分离深度。
const DEEP_BASE_PART = '2356';   // 6x4x3 真实砖
const DEEP_WRONG_AT = [1, 3, 1];  // 完整落在基座真实凸点上
const DEEP_TRUE_AT = [2, 3, 0];   // 正确位置：x 与 z 均不同

function part(id, no, color, at, step, extra = {}) {
  return { id, part: no, color, at, rot: 0, up: '+y', step, ...extra };
}

function modelWith(topOverrides = {}, extra = {}) {
  const base = part('base', BASE_PART, BASE_COLOR, BASE_AT, 1);
  const top = part('top', TOP_PART, TOP_COLOR, WRONG_AT, 2, topOverrides);
  return {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'phase36-e-controlled', front: '+z' },
    parts: [base, top],
    steps: [{ n: 1, title: 'foundation' }, { n: 2, title: 'top' }],
    ...extra,
  };
}

function deepModelWith(topOverrides = {}) {
  const base = part('base', DEEP_BASE_PART, BASE_COLOR, BASE_AT, 1);
  const top = part('top', TOP_PART, TOP_COLOR, DEEP_WRONG_AT, 2, topOverrides);
  return {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'phase36-e-unambiguous', front: '+z' },
    parts: [base, top],
    steps: [{ n: 1, title: 'deep-foundation' }, { n: 2, title: 'top' }],
  };
}

/* ── 独立解析正交相机（不导入任何生产投影代码） ── */
function boxesOf(model) {
  return model.parts.map((p) => {
    const d = defs[p.part];
    assert.ok(d && Array.isArray(d.size) && Number.isFinite(d.h), `fixture part ${p.part} must exist in catalog data`);
    return {
      id: p.id, part: p.part, color: p.color,
      box: [
        p.at[0], p.at[0] + d.size[0],
        p.at[1] * PLATE, (p.at[1] + d.h) * PLATE,
        p.at[2], p.at[2] + d.size[1],
      ],
    };
  });
}

function frameFor(boxes, az, el, w, h) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const b of boxes) {
    minX = Math.min(minX, b[0]); maxX = Math.max(maxX, b[1]);
    minY = Math.min(minY, b[2]); maxY = Math.max(maxY, b[3]);
    minZ = Math.min(minZ, b[4]); maxZ = Math.max(maxZ, b[5]);
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  const u0 = Math.cos(a), u2 = -Math.sin(a);
  const v0 = -Math.sin(a) * Math.sin(e), v1 = Math.cos(e), v2 = -Math.cos(a) * Math.sin(e);
  let hw = 0, hh = 0;
  for (let i = 0; i < 8; i += 1) {
    const dx = ((i & 1) ? maxX : minX) - cx;
    const dy = ((i & 2) ? maxY : minY) - cy;
    const dz = ((i & 4) ? maxZ : minZ) - cz;
    hw = Math.max(hw, Math.abs(dx * u0 + dz * u2));
    hh = Math.max(hh, Math.abs(dx * v0 + dy * v1 + dz * v2));
  }
  if (hw <= 1e-6) hw = 1;
  if (hh <= 1e-6) hh = 1;
  const ar = w / h;
  if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
  hw *= (1 + PAD); hh *= (1 + PAD);
  const project = (x, y, z) => {
    const dx = x - cx, dy = y - cy, dz = z - cz;
    const xc = dx * u0 + dz * u2;
    const yc = dx * v0 + dy * v1 + dz * v2;
    const depth = dx * Math.sin(a) * Math.cos(e) + dy * Math.sin(e) + dz * Math.cos(a) * Math.cos(e);
    return [(xc / hw + 1) * 0.5 * w, (1 - yc / hh) * 0.5 * h, depth];
  };
  return { project, center: [cx, cy, cz], hw, hh };
}

function analyticRaster(model, az, el, w, h) {
  const items = boxesOf(model);
  const frame = frameFor(items.map((i) => i.box), az, el, w, h);
  const mask = new Uint8Array(w * h);
  const owner = new Int32Array(w * h).fill(-1);
  const depth = new Float64Array(w * h).fill(-Infinity);
  for (let bi = 0; bi < items.length; bi += 1) {
    const b = items[bi].box;
    const corners = [];
    for (const x of [b[0], b[1]]) for (const y of [b[2], b[3]]) for (const z of [b[4], b[5]]) {
      corners.push(frame.project(x, y, z));
    }
    let px0 = Infinity, px1 = -Infinity, py0 = Infinity, py1 = -Infinity, dmax = -Infinity;
    for (const [px, py, d] of corners) {
      px0 = Math.min(px0, px); px1 = Math.max(px1, px);
      py0 = Math.min(py0, py); py1 = Math.max(py1, py);
      dmax = Math.max(dmax, d);
    }
    const x0 = Math.max(0, Math.ceil(px0 - 0.5 - 1e-4));
    const x1 = Math.min(w - 1, Math.floor(px1 - 0.5 + 1e-4));
    const y0 = Math.max(0, Math.ceil(py0 - 0.5 - 1e-4));
    const y1 = Math.min(h - 1, Math.floor(py1 - 0.5 + 1e-4));
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const i = py * w + px;
        mask[i] = 1;
        if (dmax > depth[i]) { depth[i] = dmax; owner[i] = bi; }
      }
    }
  }
  return { mask, owner, items, frame };
}

async function makePhotoBuffers(truthModel, az, el, w, h) {
  const raster = analyticRaster(truthModel, az, el, w, h);
  const rawPhoto = Buffer.alloc(w * h * 4);
  const rawMask = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    const item = raster.owner[i] >= 0 ? raster.items[raster.owner[i]] : null;
    const hex = item ? catalogColors[String(item.color)]?.hex : null;
    const rgb = item && hex ? rgbOfHex(hex) : BG;
    rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
    const mv = raster.mask[i] ? 255 : 0;
    rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
  }
  const photo = await sharp(rawPhoto, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  return { photo, mask, raster };
}

function fileList(dir) {
  const out = [];
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      out.push(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

async function makeFixture(tmp, {
  baseline = modelWith(),
  views = [{ id: 'front', az: 0, truth: modelWith({ at: TRUE_AT }) }, { id: 'back', az: 180, truth: modelWith({ at: TRUE_AT }) }],
} = {}) {
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  const buffers = {};
  for (const v of views) {
    const built = await makePhotoBuffers(v.truth, v.az, v.el ?? 0, v.w ?? W, v.h ?? H);
    const photo = v.photo ?? built.photo;
    const mask = v.mask ?? built.mask;
    const id = v.id;
    fs.writeFileSync(path.join(photosDir, `${id}.png`), photo);
    fs.writeFileSync(path.join(masksDir, `${id}.png`), mask);
    buffers[id] = { photo, mask };
    manifest.push({
      id: `view_${id}`, file: `${id}.png`, kind: v.kind ?? 'exterior', azimuth: v.az,
      elevation: v.el ?? 0, roll: 0, width: v.w ?? W, height: v.h ?? H,
      sha256: sha(photo),
      foregroundMask: {
        file: path.join(masksDir, `${id}.png`),
        photoSha256: sha(photo), sha256: sha(mask),
        method: 'analytic independent raster', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.json');
  const photosFile = path.join(tmp, 'photos.json');
  fs.writeFileSync(modelFile, JSON.stringify(baseline, null, 2));
  fs.writeFileSync(photosFile, JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos: manifest }, null, 2));
  return {
    modelFile, photosFile, photosDir, masksDir, buffers,
    cli: ['suggest-corrections', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir],
  };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'phase36-e-acceptance-'));
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function assertNoDense(value, label = 'root') {
  if (ArrayBuffer.isView(value) || Buffer.isBuffer(value)) assert.fail(`${label} must not expose binary buffers`);
  if (Array.isArray(value)) { value.forEach((v, i) => assertNoDense(v, `${label}[${i}]`)); return; }
  if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) assertNoDense(v, `${label}.${k}`);
}

function assertNoIdentity(value, label = 'root') {
  if (!value || typeof value !== 'object') return;
  if ('identityAccepted' in value) assert.equal(value.identityAccepted, false, `${label} identityAccepted must be false`);
  if (Array.isArray(value)) { value.forEach((v, i) => assertNoIdentity(v, `${label}[${i}]`)); return; }
  for (const [k, v] of Object.entries(value)) assertNoIdentity(v, `${label}.${k}`);
}

function allFilesSha(dir) {
  const out = {};
  for (const rel of fileList(dir)) {
    const full = path.join(dir, rel);
    if (fs.statSync(full).isFile()) out[rel] = sha(fs.readFileSync(full));
  }
  return out;
}

/* ── 测试 ── */

test('E01 CLI 帮助契约：format/字段/限制，无私有路径', () => {
  const res = runCli(['suggest-corrections', '--help', '--pretty']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.output.format, FORMAT);
  assert.match(res.json.usage, /--mask-dir/);
  assert.equal(res.json.docs, 'docs/suggest-corrections.md');
  assert.ok(res.json.limitations.every((s) => !/worker|Phase3\d|out\//.test(s)));
  assert.ok(!/D:\\|[A-Za-z]:\//.test(res.stdout));
});

test('E02 独立解析照片：基座单凸点错位一块，正确位置的 move 可行且双视角改善', async () => {
  const tmp = tmpDir();
  try {
    const fx = await makeFixture(tmp);
    const before = allFilesSha(tmp);
    const beforeFiles = fileList(tmp);
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 500) + res.stderr);
    const j = res.json;
    assert.ok(j, 'CLI must emit JSON');
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.deepEqual(j.errors, []);
    assert.equal(j.format, FORMAT);
    assert.equal(j.modelSha256, sha(fs.readFileSync(fx.modelFile)));
    assert.equal(j.applied, 0);
    assert.equal(j.identityAccepted, false);
    assertNoDense(j);
    assertNoIdentity(j);
    assert.ok(!res.stdout.includes(tmp), 'report must not leak temp absolute path');
    for (const forbidden of ['"owners"', '"rgba"', '"mask"', '"buffer"', 'Int32Array']) {
      assert.equal(res.stdout.includes(forbidden), false, `report must not include ${forbidden}`);
    }

    // 相机一致性：两块独立登记视角，az=0/180，el=0，roll=0，SHA 不同。
    const views = j.views;
    assert.equal(views.length, 2);
    assert.deepEqual(views.map((v) => v.status), ['registered', 'registered']);
    assert.deepEqual(views.map((v) => v.pose.az).sort((a, b) => a - b), [0, 180]);
    for (const v of views) {
      assert.equal(v.pose.el, 0);
      assert.equal(v.pose.roll, 0);
      assert.equal(v.kind, 'exterior');
      assert.ok(v.observationCount > 0);
      assert.match(v.sha256, /^[0-9a-f]{64}$/);
    }
    assert.notEqual(views[0].sha256, views[1].sha256, 'front/back must be genuinely independent photos');

    // 目标选择：顶件被选中且未锁定；基座没有被误选。
    assert.equal(j.targets.length, 2);
    const top = j.targets.find((t) => t.partId === 'top');
    const base = j.targets.find((t) => t.partId === 'base');
    assert.ok(top && base);
    assert.equal(top.selected, true);
    assert.equal(top.locked, false);
    assert.equal(base.selected, false);
    assert.ok(top.reasons.some((r) => /轮廓残差/.test(r)), 'silhouette residual must drive selection, not color');

    // 正确位置：单凸点 +x 移动，设计不变，父件是真实基座凸点。
    const moves = j.trials.filter((t) => t.partId === 'top' && t.kind === 'move' && t.after.part === TOP_PART);
    const correct = moves.find((t) => JSON.stringify(t.before.at) === JSON.stringify(WRONG_AT)
      && JSON.stringify(t.after.at) === JSON.stringify(TRUE_AT));
    assert.ok(correct, 'physically feasible move to the true stud position must be emitted');
    assert.equal(correct.status, 'feasible', JSON.stringify(correct.reasons));
    assert.equal(correct.identityAccepted, false);
    assert.deepEqual(correct.after.at, TRUE_AT);
    assert.equal(correct.after.snap?.on, 'base', 'move must land on a real neighbor stud, not a fake connector');
    assert.equal(correct.after.rot, 0);
    assert.equal(correct.after.up, '+y');

    // 视觉证据：该 move 在两个独立方向均改善，无回归。
    const comp = j.comparisons.find((c) => c.trialId === correct.trialId);
    assert.ok(comp, 'feasible trial must have one comparison');
    assert.equal(comp.verdict, 'improved');
    assert.ok(comp.supportViews >= 2, `expected >=2 independent supporting views, got ${comp.supportViews}`);
    assert.equal(comp.regressViews, 0);
    assert.ok(comp.netPixels > 0);
    assert.equal(comp.views.length, 2);
    assert.deepEqual(comp.views.map((v) => v.verdict).sort(), ['support', 'support']);
    for (const v of comp.views) {
      assert.ok(views.some((rv) => rv.photoId === v.photoId && rv.sha256 === v.sha256), 'comparison camera must reuse the registered view SHA');
      assert.ok(v.gainedPixels > v.lostPixels);
      assert.equal(v.beforeError - v.afterError, v.gainedPixels - v.lostPixels);
    }
    assert.ok(comp.reasons.some((r) => /multi-view|多视角|独立/.test(r)) || comp.supportViews >= 2);

    // 计数对账：尝试/评估/可行/改善/建议。前后两视角无法区分深度：6 个最优试换同投影并列，
    // 必须弃权为 ambiguous，不能退而推荐净改善更小的 trial。
    const st = j.stats.stages;
    assert.equal(st.review.maxTrials, 0, 'Phase34 review must not spend the correction budget');
    assert.equal(j.stats.trialBudget, 24);
    assert.equal(st.locations.frames, 2);
    assert.equal(st.locations.registered, 2);
    assert.equal(st.physical.evaluated, j.trials.length);
    assert.ok(st.physical.evaluated <= j.stats.trialBudget);
    const feasible = j.trials.filter((t) => t.status === 'feasible');
    assert.equal(feasible.length, st.physical.trials);
    assert.equal(j.comparisons.length, feasible.length, 'one comparison per feasible trial');
    const improved = j.comparisons.filter((c) => c.verdict === 'improved');
    assert.ok(improved.includes(comp));
    const bestNet = Math.max(...improved.map((c) => c.netPixels));
    const best = improved.filter((c) => c.netPixels === bestNet);
    assert.ok(best.length >= 2, 'front/back alone cannot separate depth: equal-best evidence must tie');
    assert.ok(best.some((c) => c.trialId === correct.trialId), 'correct move must be in the best competing set');
    const topDecision = j.decisions.find((d) => d.partId === 'top');
    assert.equal(topDecision.status, 'ambiguous', 'superior tied evidence must abstain');
    assert.ok(topDecision.trialId === null || topDecision.trialId === undefined, 'no recommendation on tie');
    const competing = topDecision.competingTrialIds || [];
    assert.ok(competing.includes(correct.trialId), 'correct trial must be named as best competitor');
    assert.ok(topDecision.reasons.some((r) => /不得退而推荐更弱|无法区分/.test(r)), 'must not reward an inferior result');
    const candidates = j.decisions.filter((d) => d.status === 'review-candidate');
    assert.equal(candidates.length, 0, 'no review-candidate when superior evidence ties');
    assert.equal(j.actions.filter((a) => a.code === 'correction-review-candidate').length, 0);
    assert.equal(j.actions.filter((a) => /apply|confirm|accept/i.test(a.code)).length, 0);
    // 无推荐候选，但有明确的歧义复核动作，不是静默通过。
    assert.ok(j.actions.some((a) => a.code === 'correction-ambiguous-review' && a.partId === 'top'));

    // 输入不变、目录文件清单不变。
    assert.deepEqual(allFilesSha(tmp), before);
    assert.deepEqual(fileList(tmp), beforeFiles);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E03 正确基线：没有错位就没有改进或复核候选（无假阳性）', async () => {
  const tmp = tmpDir();
  try {
    const correct = modelWith({ at: TRUE_AT });
    const truth = correct;
    const fx = await makeFixture(tmp, {
      baseline: correct,
      views: [{ id: 'front', az: 0, truth }, { id: 'back', az: 180, truth }],
    });
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 500) + res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.equal(j.comparisons.filter((c) => c.verdict === 'improved').length, 0);
    assert.equal(j.decisions.filter((d) => d.status === 'review-candidate').length, 0);
    assert.ok(j.decisions.every((d) => d.status !== 'review-candidate'));
    assertNoIdentity(j);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E04 矛盾证据：一视角支持、另一视角回归时不得给出改进', async () => {
  const tmp = tmpDir();
  try {
    const fx = await makeFixture(tmp, {
      views: [
        { id: 'front', az: 0, truth: modelWith({ at: TRUE_AT }) },   // 支持
        { id: 'back', az: 180, truth: modelWith({ at: WRONG_AT }) }, // 与基线一致 → 回归/中性
      ],
    });
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 500) + res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    const correct = j.trials.find((t) => t.partId === 'top' && t.kind === 'move'
      && JSON.stringify(t.after.at) === JSON.stringify(TRUE_AT));
    assert.ok(correct && correct.status === 'feasible');
    const comp = j.comparisons.find((c) => c.trialId === correct.trialId);
    assert.ok(comp);
    assert.notEqual(comp.verdict, 'improved', 'a contradictory view must veto improvement');
    // 真实证据：至少一个独立方向支持、另一个方向回归，而不是“没有证据”的假弃权。
    assert.equal(comp.views.length, 2);
    assert.deepEqual(comp.views.map((v) => v.verdict).sort(), ['regression', 'support']);
    assert.ok(comp.supportViews >= 1 && comp.regressViews >= 1);
    const support = comp.views.find((v) => v.verdict === 'support');
    const regression = comp.views.find((v) => v.verdict === 'regression');
    assert.ok(support.gainedPixels > support.lostPixels);
    assert.ok(regression.lostPixels > regression.gainedPixels);
    assert.equal(j.decisions.filter((d) => d.status === 'review-candidate').length, 0);
    assertNoIdentity(j);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E05 重复视图：同字节照片不能冒充第二个独立方向', async () => {
  const tmp = tmpDir();
  try {
    const first = await makePhotoBuffers(modelWith({ at: TRUE_AT }), 0, 0, W, H);
    const fx = await makeFixture(tmp, {
      views: [
        { id: 'front', az: 0, truth: modelWith({ at: TRUE_AT }) },
        { id: 'copy', az: 0, photo: first.photo, mask: first.mask, truth: modelWith({ at: TRUE_AT }) },
      ],
    });
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 500) + res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    const registered = j.views.filter((v) => v.status === 'registered');
    assert.equal(registered.length, 1, 'byte-identical photo is not a second independent view');
    assert.equal(j.comparisons.filter((c) => c.verdict === 'improved').length, 0);
    assert.equal(j.decisions.filter((d) => d.status === 'review-candidate').length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E06 已锁定件：锁定目标不试换、不复核', async () => {
  const tmp = tmpDir();
  try {
    const fx = await makeFixture(tmp, { baseline: modelWith({ locked: true }) });
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 500) + res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    const top = j.targets.find((t) => t.partId === 'top');
    assert.equal(top.locked, true);
    assert.equal(top.selected, false);
    assert.equal(j.trials.filter((t) => t.partId === 'top').length, 0);
    const decision = j.decisions.find((d) => d.partId === 'top');
    assert.equal(decision.status, 'locked');
    assert.ok(decision.trialId === null || decision.trialId === undefined, 'locked decision must not name a trial');
    assert.equal(j.actions.some((a) => a.partId === 'top' && /apply|review-candidate/i.test(a.code)), false);
    assertNoIdentity(j);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E07 零预算：不产生试换/改进/建议，如实返回成功', async () => {
  const tmp = tmpDir();
  try {
    const fx = await makeFixture(tmp);
    const res = runCli([...fx.cli, '--max-trials', '0', '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 500) + res.stderr);
    const j = res.json;
    assert.equal(j.ok, true);
    assert.equal(j.stats.trialBudget, 0);
    assert.equal(j.trials.length, 0);
    assert.equal(j.comparisons.length, 0);
    assert.equal(j.stats.stages.physical.evaluated, 0);
    assert.equal(j.decisions.filter((d) => d.status === 'review-candidate').length, 0);
    assert.equal(j.actions.filter((a) => /apply|review-candidate/i.test(a.code)).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E08 错误件号 --alternatives 不成为推荐；显式实例与目录校验', async () => {
  const tmp = tmpDir();
  try {
    const fx = await makeFixture(tmp);
    // 显式替代件（错误设计 1x2 砖）不能成为复核候选。
    const wrong = await runCli([...fx.cli, '--part-id', 'top', '--alternatives', '3004', '--pretty']);
    assert.equal(wrong.status, 0, wrong.stdout.slice(0, 500) + wrong.stderr);
    assert.equal(wrong.json.ok, true, JSON.stringify(wrong.json.errors));
    assert.equal(wrong.json.targets.length, 1);
    assert.equal(wrong.json.targets[0].partId, 'top');
    const wrongTrial = wrong.json.trials.find((t) => t.after.part === '3004');
    assert.ok(wrongTrial, 'explicit wrong design must actually be evaluated, not silently skipped');
    const wc = wrong.json.comparisons.find((c) => c.trialId === wrongTrial.trialId);
    assert.ok(wc, 'wrong-design trial must have a comparison');
    assert.notEqual(wc.verdict, 'improved', 'wrong design must not gain geometric evidence');
    const candidate = wrong.json.decisions.find((d) => d.status === 'review-candidate');
    if (candidate) {
      const ct = wrong.json.trials.find((t) => t.trialId === candidate.trialId);
      assert.ok(ct, 'winning candidate must join an actual trial');
      assert.notEqual(ct.after.part, '3004', 'wrong design must not be recommended');
    }

    // 未知实例/未知件号失败关闭，缺 --part-id 用法错误。
    const badInstance = runCli([...fx.cli, '--part-id', 'no-such-part']);
    assert.equal(badInstance.status, 1);
    assert.equal(badInstance.json.ok, false);
    const badDesign = runCli([...fx.cli, '--part-id', 'top', '--alternatives', 'no-such-design']);
    assert.equal(badDesign.status, 1);
    assert.equal(badDesign.json.ok, false);
    assert.ok(badDesign.json.errors.some((e) => /alternative/.test(e.code)));
    const noScope = runCli([...fx.cli, '--alternatives', '3004']);
    assert.equal(noScope.status, 2);
    assert.equal(noScope.json.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E09 篡改照片字节与掩膜哈希：失败关闭且输入不变', async () => {
  const tmp = tmpDir();
  try {
    const fx = await makeFixture(tmp);
    const photoFile = path.join(fx.photosDir, 'front.png');
    const original = fs.readFileSync(photoFile);
    fs.writeFileSync(photoFile, Buffer.concat([original, Buffer.from([0])]));
    const changed = runCli(fx.cli);
    assert.equal(changed.status, 1);
    assert.equal(changed.json.ok, false);
    fs.writeFileSync(photoFile, original);

    const maskFile = path.join(fx.masksDir, 'back.png');
    const originalMask = fs.readFileSync(maskFile);
    fs.writeFileSync(maskFile, Buffer.concat([originalMask, Buffer.from([1])]));
    const badMask = runCli(fx.cli);
    assert.equal(badMask.status, 1);
    assert.equal(badMask.json.ok, false);
    fs.writeFileSync(maskFile, originalMask);
    assert.deepEqual(fs.readFileSync(photoFile), original);
    assert.deepEqual(fs.readFileSync(maskFile), originalMask);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E10 确定性：同一输入两次 CLI 输出逐字节一致', async () => {
  const tmp = tmpDir();
  try {
    const fx = await makeFixture(tmp);
    const a = runCli([...fx.cli, '--pretty']);
    const b = runCli([...fx.cli, '--pretty']);
    assert.equal(a.status, 0);
    assert.equal(b.status, 0);
    assert.equal(a.stdout, b.stdout, 'deterministic command order must yield identical JSON');
    assert.equal(a.stderr, '');
    assert.equal(b.stderr, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E11 四方向独立视角分离深度：唯一胜者必须精确匹配正确件号与坐标', async () => {
  const tmp = tmpDir();
  try {
    const wrong = deepModelWith();
    const truth = deepModelWith({ at: DEEP_TRUE_AT });
    // 搜索范围约束：--max-trials 20 覆盖 7 个原始 3003 位移（含错误深度 [2,3,1]），
    // 但排除与真实件同投影、同位置的目录等价件（第 21 试换）。这不是放宽门禁，
    // 只是把显式搜索预算限制在原始件号位置候选，以便验证唯一胜者。
    const fx = await makeFixture(tmp, {
      baseline: wrong,
      views: [
        { id: 'front', az: 0, truth },
        { id: 'right', az: 90, truth },
        { id: 'back', az: 180, truth },
        { id: 'left', az: 270, truth },
      ],
    });
    const before = allFilesSha(tmp);
    const beforeFiles = fileList(tmp);
    const res = runCli([...fx.cli, '--part-id', 'top', '--max-trials', '20', '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 500) + res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.equal(j.targets.length, 1);
    assert.equal(j.targets[0].partId, 'top');
    assert.equal(j.stats.trialBudget, 20);
    assert.equal(j.trials.length, 20);
    assert.equal(j.comparisons.length, 20);

    // 登记视角：声明 4 个方向，但 front/back PNG 字节相同（对称），其中 1 个被按 SHA 去重；
    // 实际只有 front/right/left 3 帧登记。拟合 az 只作记录，不作为金标准。
    const registered = j.views.filter((v) => v.status === 'registered');
    assert.equal(registered.length, 3, `expected exactly 3 registered views, got ${registered.length}`);
    assert.equal(j.stats.skipped?.['duplicate-sha256'], 1, 'front/back identical bytes must be deduplicated once');
    const azs = registered.map((v) => ((v.pose.az % 360) + 360) % 360);
    assert.ok(azs.some((a) => a >= 60 && a <= 120 || a >= 240 && a <= 300), 'registered set must include a side view to separate depth');
    assert.ok(registered.every((v) => v.pose.el === 0 && v.pose.roll === 0));
    assert.equal(new Set(registered.map((v) => v.sha256)).size, registered.length);

    // 深度分离：错误深度 [2,3,1] 虽在正面改善，但被侧视角回归否决。
    const wrongDepth = j.trials.find((t) => t.partId === 'top' && t.kind === 'move'
      && t.after.part === TOP_PART && JSON.stringify(t.after.at) === JSON.stringify([2, 3, 1]));
    assert.ok(wrongDepth, 'wrong-depth trial must be present inside the search scope');
    const wrongDepthComp = j.comparisons.find((c) => c.trialId === wrongDepth.trialId);
    assert.ok(wrongDepthComp);
    assert.notEqual(wrongDepthComp.verdict, 'improved', 'wrong depth must be vetoed by side views');
    assert.ok(wrongDepthComp.views.some((v) => v.verdict === 'support'));
    assert.ok(wrongDepthComp.views.some((v) => v.verdict === 'regression'));

    // 唯一胜者：精确件号 + 精确坐标 + 可行 + 多视角改善。
    const desired = j.trials.find((t) => t.partId === 'top' && t.kind === 'move'
      && t.after.part === TOP_PART && JSON.stringify(t.after.at) === JSON.stringify(DEEP_TRUE_AT));
    assert.ok(desired, 'desired move to true x/z must be evaluated');
    assert.equal(desired.status, 'feasible', JSON.stringify(desired.reasons));
    assert.equal(desired.after.snap?.on, 'base');
    const comp = j.comparisons.find((c) => c.trialId === desired.trialId);
    assert.equal(comp.verdict, 'improved');
    assert.ok(comp.supportViews >= 3, `expected >=3 supporting views, got ${comp.supportViews}`);
    assert.equal(comp.regressViews, 0);
    assert.ok(comp.views.every((v) => v.verdict === 'support' || v.verdict === 'neutral'));
    assert.ok(comp.views.some((v) => v.verdict === 'support'));

    const candidate = j.decisions.find((d) => d.status === 'review-candidate');
    assert.ok(candidate, 'unambiguous geometry must produce one review-candidate');
    assert.equal(candidate.partId, 'top');
    assert.equal(candidate.trialId, desired.trialId, 'winner must be the exact desired part/coordinates');
    assert.equal(candidate.trialKind, 'move');
    assert.ok(candidate.photoIds.length >= 3);
    assert.equal(j.actions.filter((a) => a.code === 'correction-review-candidate').length, 1);
    assert.equal(j.actions.find((a) => a.code === 'correction-review-candidate').trialId, desired.trialId);
    assertNoDense(j);
    assertNoIdentity(j);
    assert.deepEqual(allFilesSha(tmp), before);
    assert.deepEqual(fileList(tmp), beforeFiles);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('E12 四方向装置默认预算：坐标在最优并列中恢复，身份不由默认搜索决定', async () => {
  const tmp = tmpDir();
  try {
    const truth = deepModelWith({ at: DEEP_TRUE_AT });
    const fx = await makeFixture(tmp, {
      baseline: deepModelWith(),
      views: [
        { id: 'front', az: 0, truth },
        { id: 'right', az: 90, truth },
        { id: 'back', az: 180, truth },
        { id: 'left', az: 270, truth },
      ],
    });
    const res = runCli([...fx.cli, '--part-id', 'top', '--pretty']); // 不传 --max-trials → 默认 24
    assert.equal(res.status, 0, res.stdout.slice(0, 500) + res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.equal(j.stats.trialBudget, 24, 'default budget must be 24');
    assert.equal(j.trials.length, 24);
    assert.equal(j.comparisons.length, j.trials.length);

    // 与 E11 同一装置/照片：4 个声明方向，front/back 字节相同，1 个按 SHA 去重，只登记 3 帧。
    const registered = j.views.filter((v) => v.status === 'registered');
    assert.equal(registered.length, 3, `expected exactly 3 registered views, got ${registered.length}`);
    assert.equal(j.stats.skipped?.['duplicate-sha256'], 1, 'front/back identical bytes must be deduplicated once');
    assert.equal(new Set(registered.map((v) => v.sha256)).size, registered.length);

    const trialById = new Map(j.trials.map((t) => [t.trialId, t]));
    const improved = j.comparisons.filter((c) => c.verdict === 'improved');
    assert.ok(improved.length >= 2);
    const bestNet = Math.max(...improved.map((c) => c.netPixels));
    const best = improved.filter((c) => c.netPixels === bestNet);
    assert.ok(best.length >= 2, 'catalog-equivalent at the same true pose must tie with the real design');

    // 按证据+设计+坐标断言，不用 trial 编号：
    // best 中必须有真实设计 3003 在真实坐标 [2,3,0]，也有另一个目录等价设计在同一坐标。
    const desired = best.find((c) => {
      const t = trialById.get(c.trialId);
      return t && t.after.part === TOP_PART && JSON.stringify(t.after.at) === JSON.stringify(DEEP_TRUE_AT)
        && t.after.snap?.on === 'base';
    });
    assert.ok(desired, 'correct part/pose must be among the best competing set');
    const alternate = best.find((c) => {
      const t = trialById.get(c.trialId);
      return t && t.after.part !== TOP_PART && JSON.stringify(t.after.at) === JSON.stringify(DEEP_TRUE_AT);
    });
    assert.ok(alternate, 'an indistinguishable catalog design at the same pose must tie, leaving identity unresolved');
    // 两条最优证据必须一致（同 support/regress/net 与逐视角 verdict），不是按编号并列。
    assert.equal(desired.supportViews, alternate.supportViews);
    assert.equal(desired.regressViews, alternate.regressViews);
    assert.equal(desired.netPixels, alternate.netPixels);
    assert.deepEqual(
      desired.views.map((v) => [v.photoId, v.verdict, v.gainedPixels, v.lostPixels]),
      alternate.views.map((v) => [v.photoId, v.verdict, v.gainedPixels, v.lostPixels]),
      'tie must be by identical per-view evidence',
    );

    // 净改善更小的设计（错误坐标/件号）绝不能成为胜者。
    const inferior = improved.filter((c) => c.netPixels < bestNet);
    assert.ok(inferior.length >= 1, 'an inferior improved trial must exist and be excluded');
    const decision = j.decisions.find((d) => d.partId === 'top');
    assert.equal(decision.status, 'ambiguous', 'default scope cannot resolve part identity when equivalents tie');
    assert.ok(decision.trialId === null || decision.trialId === undefined, 'no recommendation on tie');
    const competing = decision.competingTrialIds || [];
    assert.ok(competing.length >= 2);
    const competingBest = competing.every((id) => {
      const c = improved.find((x) => x.trialId === id);
      return c && c.netPixels === bestNet;
    });
    assert.equal(competingBest, true, 'competing set must contain only best-evidence trials');
    assert.equal(competing.includes(desired.trialId), true);
    assert.equal(competing.includes(alternate.trialId), true);
    for (const inf of inferior) {
      assert.equal(competing.includes(inf.trialId), false, 'inferior trial must not be named as best competitor');
    }
    assert.equal(j.actions.filter((a) => a.code === 'correction-review-candidate').length, 0);
    assert.ok(decision.reasons.some((r) => /不得退而推荐更弱/.test(r)), 'must not reward weaker result');
    assertNoDense(j);
    assertNoIdentity(j);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
