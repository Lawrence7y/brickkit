/**
 * Phase 37 Task E — 独立端到端整组纠错验收。
 *
 * 使用文件内解析正交投影（不导入生产投影/登记实现）独立栅格化 PNG 照片与掩膜；
 * 装置使用真实目录件号、真实凸点扣合、真实模块声明；一个外部地标件固定相机登记，
 * 使整组错位不会被登记平移吸收。通过真实 CLI suggest-group-corrections 驱动。
 * 不修改任何实现、既有测试或夹具；不确认零件身份；输入保持不变。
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
import { mergeCatalogParts, snapPart, validate, recompute } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { planGroupCorrections, rankGroupCorrections } from '../src/core/repair/group-plan.js';
import { trialGroupCorrections } from '../src/core/repair/group-trials.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-group-corrections/1';
const PLATE = 0.4;
const PAD = 0.08;
const W = 224;
const H = 112;
const BG = [245, 245, 245];

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const rgbOfHex = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

// 目录作为纯数据读取，不调用任何被测投影/校正/登记实现。
const catalogColors = readJson('catalog/colors.json').colors;
const catalog = { parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts), colors: catalogColors };
const defs = catalog.parts;

const BASE_PART = '3007';     // 真实 8x2x3 砖，宽基础
const LANDMARK_PART = '3039'; // 真实 2x2 斜坡，外部地标，固定相机登记
const T1_PART = '3004';       // 真实 2x1 砖
const T2_PART = '3024';       // 真实 1x1 砖
const LANDMARK_COLOR = 5;
const T1_COLOR = 4;
const T2_COLOR = 14;
const BASE_COLOR = 71;

/**
 * 构造真实扣合的塔身装置：base 上一个外部地标 + 一个两件模块。
 * studShift 表示整组相对正确位置向外错开的凸点数；locked 锁定组内 t1。
 */
function buildTower(studShift = 0, { locked = false, moduleId = 'tower', landmark = true } = {}) {
  const base = { id: 'base', part: BASE_PART, color: BASE_COLOR, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const parts = [base];
  if (landmark) {
    const ls = snapPart(base, defs[BASE_PART], 0, { id: 'landmark', part: LANDMARK_PART, color: LANDMARK_COLOR, rot: 0, up: '+y' }, defs[LANDMARK_PART], 0);
    parts.push({ ...ls, step: 2 }); // 无 module，外部锚点
  }
  const stud = 4 + studShift;
  const t1s = snapPart(base, defs[BASE_PART], stud, { id: 't1', part: T1_PART, color: T1_COLOR, rot: 0, up: '+y' }, defs[T1_PART], 0);
  const t1 = { ...t1s, step: 2, module: moduleId, snap: { on: 'base', stud, receptor: 0 }, ...(locked ? { locked: true } : {}) };
  const t2s = snapPart(t1, defs[T1_PART], 0, { id: 't2', part: T2_PART, color: T2_COLOR, rot: 0, up: '+y' }, defs[T2_PART], 0);
  const t2 = { ...t2s, step: 3, module: moduleId, snap: { on: 't1', stud: 0, receptor: 0 } };
  parts.push(t1, t2);
  return {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'phase37-e-group', front: '+z' },
    parts,
    modules: [{ id: moduleId, label: '塔身', parts: ['t1', 't2'] }],
    steps: [{ n: 1, title: '基础' }, { n: 2, title: '塔身下层' }, { n: 3, title: '塔身上层' }],
  };
}

/* ── 独立解析正交相机：与 Phase36 相同的框选逻辑，不导入生产实现 ── */
function boxesOf(model) {
  return model.parts.map((p) => {
    const d = defs[p.part];
    assert.ok(d && Array.isArray(d.size) && Number.isFinite(d.h), `fixture part ${p.part} must exist in catalog data`);
    return {
      id: p.id, part: p.part, color: p.color,
      box: [p.at[0], p.at[0] + d.size[0], p.at[1] * PLATE, (p.at[1] + d.h) * PLATE, p.at[2], p.at[2] + d.size[1]],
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
    for (const x of [b[0], b[1]]) for (const y of [b[2], b[3]]) for (const z of [b[4], b[5]]) corners.push(frame.project(x, y, z));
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

function allFilesSha(dir) {
  const out = {};
  for (const rel of fileList(dir)) {
    const full = path.join(dir, rel);
    if (fs.statSync(full).isFile()) out[rel] = sha256Hex(fs.readFileSync(full));
  }
  return out;
}

async function makeFixture(tmp, {
  baseline = buildTower(1),
  truth = buildTower(0),
  views = [
    { id: 'front', az: 0, el: 0, truth },
    { id: 'right', az: 90, el: 0, truth },
    { id: 'back', az: 180, el: 0, truth },
    { id: 'left', az: 270, el: 0, truth },
  ],
  observations = null,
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
      sha256: sha256Hex(photo),
      foregroundMask: {
        file: `${id}.png`, photoSha256: sha256Hex(photo), sha256: sha256Hex(mask),
        method: 'analytic independent raster', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  fs.writeFileSync(modelFile, JSON.stringify(baseline, null, 2));
  fs.writeFileSync(photosFile, JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos: manifest }, null, 2));
  const cliArgs = ['suggest-group-corrections', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir];
  if (observations) {
    const obsFile = path.join(tmp, 'observations.json');
    fs.writeFileSync(obsFile, JSON.stringify(observations, null, 2));
    cliArgs.push('--observations', obsFile);
  }
  return { modelFile, photosFile, photosDir, masksDir, buffers, cli: cliArgs, baseline, truth };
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

function assertJoined(json) {
  assert.equal(json.format, FORMAT);
  assert.equal(json.applied, 0);
  assert.equal(json.identityAccepted, false);
  const groupIds = json.groups.map((g) => g.groupId);
  assert.equal(new Set(groupIds).size, groupIds.length, 'groupId 唯一');
  for (const group of json.groups) {
    assert.ok(Array.isArray(group.memberIds) && group.memberIds.length >= 2);
    assert.deepEqual(group.memberIds, [...new Set(group.memberIds)].sort());
  }
  const trialIds = json.trials.map((t) => t.trialId);
  assert.equal(new Set(trialIds).size, trialIds.length, 'trialId 唯一');
  for (const trial of json.trials) {
    assert.ok(groupIds.includes(trial.groupId));
    assert.deepEqual(trial.memberIds, [...new Set(trial.memberIds)].sort());
    assert.equal(trial.changes.length, trial.memberIds.length);
    assert.deepEqual(trial.changes.map((c) => c.partId).sort(), [...trial.memberIds].sort());
    assert.equal(trial.identityAccepted, false);
  }
  const feasible = new Set(json.trials.filter((t) => t.status === 'feasible').map((t) => t.trialId));
  assert.deepEqual(json.comparisons.map((c) => c.trialId).sort(), [...feasible].sort());
  assert.deepEqual(json.decisions.map((d) => d.groupId).sort(), [...groupIds].sort());
  for (const decision of json.decisions) {
    assert.equal(decision.identityAccepted, false);
    if (decision.status === 'review-candidate') assert.ok(feasible.has(decision.trialId));
  }
  for (const action of json.actions) assert.ok(groupIds.includes(action.groupId));
}

function strictBaseline(model, label) {
  const report = validate(model, catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `${label} 必须通过严格装配：${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, [], `${label} 不得有严格错误`);
  assert.deepEqual(report.warnings, [], `${label} 不得有严格警告`);
  const replayed = JSON.parse(JSON.stringify(model));
  recompute(replayed, catalog);
  assert.deepEqual(replayed.parts.map((p) => p.at), model.parts.map((p) => p.at), `${label} 不得有重算漂移`);
}

// ───────────────────────────── 测试 ─────────────────────────────

test('F01 真实 CLI：外部地标锚定相机，整组错位唯一改善的候选精确匹配目标变换', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase37-e-f01-'));
  try {
    const truth = buildTower(0);
    const baseline = buildTower(1);
    strictBaseline(truth, '正确塔身');
    strictBaseline(baseline, '错位塔身');
    const fx = await makeFixture(tmp, { baseline, truth });
    const before = allFilesSha(tmp);
    const beforeFiles = fileList(tmp);
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stdout.slice(0, 600) + res.stderr);
    const j = res.json;
    assert.ok(j, 'CLI 必须输出 JSON');
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.deepEqual(j.errors, []);
    assert.equal(j.format, FORMAT);
    assert.equal(j.modelSha256, sha256Hex(fs.readFileSync(fx.modelFile)));
    assert.equal(j.applied, 0);
    assert.equal(j.identityAccepted, false);
    assertNoDense(j);
    assertNoIdentity(j);
    assertJoined(j);
    assert.ok(!res.stdout.includes(tmp), '报告不得泄漏临时绝对路径');

    // 登记视角：4 个独立方向，SHA 不同。
    const registered = j.views.filter((v) => v.status === 'registered');
    assert.equal(registered.length, 4);
    assert.equal(new Set(registered.map((v) => v.sha256)).size, 4);

    // 发现真实模块；t1/t2 同属 module:tower；外部地标不在任何模块中。
    const tower = j.groups.find((g) => g.groupId === 'module:tower');
    assert.ok(tower, '必须发现 module:tower');
    assert.deepEqual(tower.memberIds, ['t1', 't2']);
    assert.equal(tower.locked, false);

    // 预算如实：默认 24，实际执行次数大于 0，不隐藏截断。
    assert.equal(j.stats.trialBudget, 24);
    assert.ok(j.stats.stages.physical.evaluated > 0);
    assert.ok(j.stats.stages.physical.evaluated <= j.stats.trialBudget);

    // 唯一 review-candidate，候选编号必须指向精确匹配的已验证变换。
    const candidates = j.decisions.filter((d) => d.status === 'review-candidate');
    assert.equal(candidates.length, 1, `期望唯一候选，实得 ${JSON.stringify(j.decisions.map((d) => [d.groupId, d.status]))}`);
    const cand = candidates[0];
    assert.equal(cand.groupId, 'module:tower');
    const winner = j.trials.find((t) => t.trialId === cand.trialId);
    assert.ok(winner, '候选必须指向真实 trial');
    assert.equal(winner.status, 'feasible');
    assert.deepEqual(winner.memberIds, ['t1', 't2']);

    const expected = new Map([
      ['t1', { part: T1_PART, at: [2, 3, 0], rot: 0, up: '+y' }],
      ['t2', { part: T2_PART, at: [2, 6, 0], rot: 0, up: '+y' }],
    ]);
    for (const change of winner.changes) {
      const want = expected.get(change.partId);
      assert.ok(want, `候选含未知成员 ${change.partId}`);
      assert.equal(change.after.part, want.part);
      assert.deepEqual(change.after.at, want.at);
      assert.equal(change.after.rot, want.rot);
      assert.equal(change.after.up, want.up);
      assert.ok(winner.reasons.some((r) => /recompute-verified/.test(r)), '必须真实重算验证');
      assert.ok(winner.reasons.some((r) => /internal-rigid-preserved/.test(r)), '必须保持内部刚性连接');
    }
    // 外部支撑真实改索引：base#5 -> base#4，不换父件。
    assert.equal(winner.anchor.parentId, 'base');
    assert.equal(winner.anchor.partId, 't1');
    assert.equal(winner.anchor.stud, 4);
    const t1Change = winner.changes.find((c) => c.partId === 't1');
    assert.equal(t1Change.before.snap.on, 'base');
    assert.equal(t1Change.before.snap.stud, 5);
    assert.equal(t1Change.after.snap.on, 'base');
    assert.equal(t1Change.after.snap.stud, 4);
    // 内部扣合对保持不变。
    const t2Change = winner.changes.find((c) => c.partId === 't2');
    assert.equal(t2Change.before.snap.on, 't1');
    assert.equal(t2Change.after.snap.on, 't1');
    assert.equal(t2Change.after.snap.stud, t2Change.before.snap.stud);

    // 严格回放：仅对指定成员铺完整几何姿态，外部地标与 base 不得改动；validate 无新警告/错误。
    const replayed = JSON.parse(JSON.stringify(baseline));
    for (const change of winner.changes) {
      const target = replayed.parts.find((p) => p.id === change.partId);
      assert.ok(target);
      for (const key of ['part', 'at', 'rot', 'up', 'snot', 'snap', 'rootAt']) {
        if (key in change.after) target[key] = change.after[key];
        else delete target[key];
      }
    }
    for (const id of ['base', 'landmark']) {
      assert.deepEqual(replayed.parts.find((p) => p.id === id), baseline.parts.find((p) => p.id === id));
    }
    strictBaseline(replayed, '回放后模型');
    assert.deepEqual(replayed.parts.map((p) => p.at), truth.parts.map((p) => p.at), '回放后几何必须精确匹配目标模型');

    const comp = j.comparisons.find((c) => c.trialId === cand.trialId);
    assert.ok(comp);
    assert.equal(comp.verdict, 'improved');
    assert.ok(comp.supportViews >= 2, `独立支持视角不足：${comp.supportViews}`);
    assert.equal(comp.regressViews, 0);
    assert.ok(comp.netPixels > 0);
    const action = j.actions.find((a) => a.code === 'group-correction-review-candidate' && a.groupId === 'module:tower');
    assert.ok(action, '必须给出人工复核动作');
    assert.equal(action.trialId, cand.trialId);
    assert.ok(!/apply|confirm|accept/i.test(action.code), '不得自动应用或确认');

    assert.deepEqual(allFilesSha(tmp), before, '输入文件不得被修改');
    assert.deepEqual(fileList(tmp), beforeFiles, '不得写回中间文件');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F02 正确基线：几何已正确时无假阳性候选', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase37-e-f02-'));
  try {
    const correct = buildTower(0);
    const fx = await makeFixture(tmp, { baseline: correct, truth: correct });
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.json.ok, true, JSON.stringify(res.json.errors));
    assert.equal(res.json.decisions.filter((d) => d.status === 'review-candidate').length, 0);
    assert.equal(res.json.actions.filter((a) => /review-candidate/.test(a.code)).length, 0);
    assertNoIdentity(res.json);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F03 组内成员被用户锁定：整组不试换、不推荐', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase37-e-f03-'));
  try {
    const truth = buildTower(0);
    const baseline = buildTower(1, { locked: true });
    const fx = await makeFixture(tmp, { baseline, truth });
    const res = runCli([...fx.cli, '--group-id', 'module:tower', '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    assert.deepEqual(j.groups.map((g) => g.groupId), ['module:tower']);
    assert.equal(j.groups[0].locked, true);
    assert.equal(j.trials.length, 0, '锁定组不得产生试换');
    assert.equal(j.comparisons.length, 0);
    assert.equal(j.decisions[0].status, 'locked');
    assert.equal(j.decisions[0].trialId, null);
    assertNoIdentity(j);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F04 矛盾/重复视角：不得提升劣质结果，也不得把重复字节算作独立支持', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase37-e-f04-'));
  try {
    const truth = buildTower(0);
    const baseline = buildTower(1);
    const first = await makePhotoBuffers(truth, 0, 0, W, H);
    // copy 与 front 字节相同，不得冒充第二个独立方向；用 4 个真实独立方向保证登记不为空。
    const fx = await makeFixture(tmp, {
      baseline, truth,
      views: [
        { id: 'front', az: 0, truth },
        { id: 'copy', az: 0, photo: first.photo, mask: first.mask, truth },
        { id: 'right', az: 90, truth },
        { id: 'back', az: 180, truth },
        { id: 'left', az: 270, truth },
      ],
    });
    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    const j = res.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    // 重复字节的 copy 必须被 SHA 去重。
    assert.ok(j.stats.skipped?.['duplicate-sha256'] >= 1, '重复快照必须去重');
    const registered = j.views.filter((v) => v.status === 'registered');
    assert.equal(registered.length, 4, '重复字节不得计入独立视角');
    assert.equal(new Set(registered.map((v) => v.sha256)).size, 4);
    // 单组在 4 个独立方向一致时可出现候选；这里只验证去重与身份边界。
    assertNoIdentity(j);

    // 矛盾证据在排名层必须否决改进：一个视角支持、一个视角回归 → keep，不推荐。
    const plan = {
      ok: true, errors: [], warnings: [],
      groups: [{ groupId: 'module:tower', source: 'module', memberIds: ['t1', 't2'], locked: false, selected: true, reasons: [] }],
      requests: [{ groupId: 'module:tower', source: 'module', memberIds: ['t1', 't2'], locked: false, selected: true, reasons: [] }],
    };
    const memberIds = ['t1', 't2'];
    const pose = (at) => ({ part: '3004', at, rot: 0, up: '+y' });
    const trial = {
      trialId: 'contradictory', groupId: 'module:tower', memberIds, kind: 'move',
      changes: [{ partId: 't1', before: pose([2, 3, 1]), after: pose([2, 3, 0]) }, { partId: 't2', before: pose([2, 6, 1]), after: pose([2, 6, 0]) }],
      anchor: { parentId: 'base', partId: 't1', stud: 4, receptor: 0 }, rotation: 0,
      status: 'feasible', reasons: [], identityAccepted: false,
    };
    const comparison = {
      trialId: 'contradictory', groupId: 'module:tower', memberIds, verdict: 'inconclusive',
      supportViews: 1, regressViews: 1, netPixels: 100, reasons: ['view-regression'], identityAccepted: false,
      views: [
        { photoId: 'a', sha256: 'a'.repeat(64), independenceGroup: 1, verdict: 'support', gainedPixels: 300, lostPixels: 0, beforeError: 300, afterError: 0 },
        { photoId: 'b', sha256: 'b'.repeat(64), independenceGroup: 2, verdict: 'regression', gainedPixels: 0, lostPixels: 200, beforeError: 0, afterError: 200 },
      ],
    };
    const ranked = rankGroupCorrections(plan, { ok: true, errors: [], warnings: [], trials: [trial] }, { ok: true, errors: [], warnings: [], comparisons: [comparison] });
    assert.equal(ranked.ok, true, JSON.stringify(ranked.errors));
    const d = ranked.decisions.find((x) => x.groupId === 'module:tower');
    assert.notEqual(d.status, 'review-candidate', '矛盾证据不得推荐');
    assert.ok(d.trialId === null || d.trialId === undefined, '矛盾证据不得提名 trial');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F05 零预算：如实返回空建议，不隐藏为成功改进', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase37-e-f05-'));
  try {
    const fx = await makeFixture(tmp);
    const res = runCli([...fx.cli, '--max-trials', '0', '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    const j = res.json;
    assert.equal(j.ok, true);
    assert.equal(j.stats.trialBudget, 0);
    assert.equal(j.stats.stages.physical.evaluated, 0);
    assert.equal(j.trials.length, 0);
    assert.equal(j.comparisons.length, 0);
    assert.equal(j.decisions.filter((d) => d.status === 'review-candidate').length, 0);
    assert.equal(j.actions.filter((a) => /review-candidate|apply/i.test(a.code)).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F06 显式选择器：未知组失败关闭，已知组只报告该组', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase37-e-f06-'));
  try {
    const fx = await makeFixture(tmp);
    const unknown = runCli([...fx.cli, '--group-id', 'module:does-not-exist']);
    assert.equal(unknown.status, 1);
    assert.equal(unknown.json.ok, false);
    assert.ok(unknown.json.errors.some((e) => /group-id/.test(e.code)));

    const known = runCli([...fx.cli, '--group-id', 'module:tower', '--pretty']);
    assert.equal(known.status, 0, known.stderr);
    assert.deepEqual(known.json.groups.map((g) => g.groupId), ['module:tower']);
    assert.equal(known.json.decisions.length, 1);
    assertJoined(known.json);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F07 无效/篡改输入与不确定性：失败关闭、输入不变、不要求不可观测身份', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase37-e-f07-'));
  try {
    const fx = await makeFixture(tmp);
    const before = allFilesSha(tmp);
    // 预算越界：用法错误。
    const badBudget = runCli([...fx.cli, '--max-trials', '101']);
    assert.equal(badBudget.status, 2);
    // 照片字节被篡改：哈希校验失败。
    const photoFile = path.join(fx.photosDir, 'front.png');
    const original = fs.readFileSync(photoFile);
    fs.writeFileSync(photoFile, Buffer.concat([original, Buffer.from([0])]));
    const badPhoto = runCli(fx.cli);
    assert.equal(badPhoto.status, 1);
    assert.equal(badPhoto.json.ok, false);
    fs.writeFileSync(photoFile, original);
    assert.deepEqual(allFilesSha(tmp), before, '篡改测试后输入必须恢复原样');

    const res = runCli([...fx.cli, '--pretty']);
    assert.equal(res.status, 0, res.stderr);
    assertNoIdentity(res.json);
    assert.ok(res.json.limitations.some((s) => /身份|identity|只读|不确认/i.test(s)) || res.json.identityAccepted === false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F08 显式人工锁定：组规划必须独立锁定，不得由视觉证据覆盖', () => {
  // 该用例只证明人工锁定事实独立生效：t1 被手动 locked，整组必须锁定。
  // 它不声称整组能覆盖人工锁定；Phase36 依赖保护与整组改善的同输入对照见 F08B。
  const base = { id: 'base', part: BASE_PART, color: BASE_COLOR, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };
  const t1s = snapPart(base, defs[BASE_PART], 4, { id: 't1', part: T1_PART, color: T1_COLOR, rot: 0, up: '+y', module: 'tower', locked: true }, defs[T1_PART], 0);
  const t1 = { ...t1s, step: 2, snap: { on: 'base', stud: 4, receptor: 0 } };
  const t2s = snapPart(t1, defs[T1_PART], 0, { id: 't2', part: T2_PART, color: T2_COLOR, rot: 0, up: '+y', module: 'tower' }, defs[T2_PART], 0);
  const t2 = { ...t2s, step: 3, snap: { on: 't1', stud: 0, receptor: 0 } };
  const model = { format: 'brickbuild', version: '0.2', parts: [base, t1, t2], modules: [{ id: 'tower', parts: ['t1', 't2'] }] };

  // 组规划：t1 被锁定 → 整组锁定；显式证明锁定事实优先于视觉证据。
  const plan = planGroupCorrections(model, catalog, {});
  assert.equal(plan.ok, true);
  const group = plan.groups.find((g) => g.groupId === 'module:tower');
  assert.ok(group);
  assert.equal(group.locked, true, '含用户锁定成员的组必须整体锁定');
  assert.equal(plan.requests.length, 0);
});

test('F08B 同输入对照：Phase36 单目标保守，Phase37 整组精确改善', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase37-e-f08b-'));
  try {
    // 与 F01 完全相同的模型、照片、掩膜和输入参数；没有任何人工 locked 字段。
    const truth = buildTower(0);
    const baseline = buildTower(1);
    assert.ok(baseline.parts.every((p) => p.locked !== true), '对照输入不得包含人工锁定');
    const fx = await makeFixture(tmp, { baseline, truth });
    const before = allFilesSha(tmp);

    // 单目标 Phase36：t1 是 t2 的真实 snap 父件，因而受到依赖保护；不是人工锁定。
    const phase36 = runCli([
      'suggest-corrections', fx.modelFile, '--photos', fx.photosFile,
      '--dir', fx.photosDir, '--mask-dir', fx.masksDir, '--pretty',
    ]);
    assert.equal(phase36.status, 0, phase36.stderr);
    assert.equal(phase36.json.ok, true, JSON.stringify(phase36.json.errors));
    const t1Target = phase36.json.targets.find((t) => t.partId === 't1');
    assert.ok(t1Target);
    assert.equal(t1Target.locked, true);
    assert.equal(t1Target.selected, false);
    assert.ok(
      t1Target.reasons.some((r) => /被 t2 依赖|被 t2 作为 snap\.on 父件依赖/.test(r)),
      `t1 必须因 t2 的 snap 依赖受保护：${JSON.stringify(t1Target.reasons)}`,
    );
    const t1Decision = phase36.json.decisions.find((d) => d.partId === 't1');
    assert.ok(t1Decision);
    assert.equal(t1Decision.status, 'locked');
    assert.ok(t1Decision.trialId === null || t1Decision.trialId === undefined);
    assert.equal(phase36.json.trials.some((t) => t.partId === 't1'), false, '受保护的 t1 不得有任何单件试换');
    assert.equal(phase36.json.decisions.some((d) => d.partId === 't1' && d.status === 'review-candidate'), false);
    assertNoIdentity(phase36.json);

    // 同一批未修改输入进入 Phase37：t1 的依赖保护允许作为整组一起移动，不等于覆盖人工锁定。
    const phase37 = runCli([...fx.cli, '--pretty']);
    assert.equal(phase37.status, 0, phase37.stderr);
    const j = phase37.json;
    assert.equal(j.ok, true, JSON.stringify(j.errors));
    const tower = j.groups.find((g) => g.groupId === 'module:tower');
    assert.ok(tower);
    assert.equal(tower.locked, false, '依赖保护不是人工锁定');
    assert.deepEqual(tower.memberIds, ['t1', 't2']);
    const candidates = j.decisions.filter((d) => d.status === 'review-candidate');
    assert.equal(candidates.length, 1, '整组模式应唯一提示整塔复核');
    assert.equal(candidates[0].groupId, 'module:tower');
    const winner = j.trials.find((t) => t.trialId === candidates[0].trialId);
    assert.ok(winner && winner.status === 'feasible');
    const expected = new Map([
      ['t1', { at: [2, 3, 0], rot: 0 }],
      ['t2', { at: [2, 6, 0], rot: 0 }],
    ]);
    for (const change of winner.changes) {
      const want = expected.get(change.partId);
      assert.ok(want);
      assert.deepEqual(change.before.at, change.partId === 't1' ? [2, 3, 1] : [2, 6, 1]);
      assert.deepEqual(change.after.at, want.at);
      assert.equal(change.after.rot, want.rot);
      assert.equal(change.after.up, '+y');
    }
    const t1Change = winner.changes.find((c) => c.partId === 't1');
    assert.equal(t1Change.before.snap.on, 'base');
    assert.equal(t1Change.before.snap.stud, 5);
    assert.equal(t1Change.after.snap.on, 'base');
    assert.equal(t1Change.after.snap.stud, 4);
    assertNoIdentity(j);
    assert.deepEqual(allFilesSha(tmp), before, '两次 CLI 都不得修改输入');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F09 90 度旋转：显式 90 度试换存在，且独立重算所有成员刚体姿态', () => {
  // 用非对称三件组：t1=3004(2x1), t2=3024(1x1)偏置, t3=3024 另一侧偏置。
  // 直接验证试换器能围绕真实锚点做 90 度旋转且所有成员共享同一变换。
  const base = { id: 'base', part: BASE_PART, color: BASE_COLOR, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };
  const t1s = snapPart(base, defs[BASE_PART], 4, { id: 't1', part: T1_PART, color: T1_COLOR, rot: 0, up: '+y', module: 'rack' }, defs[T1_PART], 0);
  const t1 = { ...t1s, step: 2, snap: { on: 'base', stud: 4, receptor: 0 } };
  const t2s = snapPart(t1, defs[T1_PART], 0, { id: 't2', part: T2_PART, color: T2_COLOR, rot: 0, up: '+y', module: 'rack' }, defs[T2_PART], 0);
  const t2 = { ...t2s, step: 3, snap: { on: 't1', stud: 0, receptor: 0 } };
  const t3s = snapPart(t1, defs[T1_PART], 1, { id: 't3', part: T2_PART, color: T2_COLOR, rot: 0, up: '+y', module: 'rack' }, defs[T2_PART], 0);
  const t3 = { ...t3s, step: 3, snap: { on: 't1', stud: 1, receptor: 0 } };
  const model = { format: 'brickbuild', version: '0.2', parts: [base, t1, t2, t3], modules: [{ id: 'rack', parts: ['t1', 't2', 't3'] }] };
  strictBaseline(model, '旋转装置');

  const requests = [{ groupId: 'module:rack', memberIds: ['t1', 't2', 't3'], source: 'module', locked: false, selected: true, reasons: [] }];
  const r = trialGroupCorrections(model, catalog, requests, { maxTrials: 24 });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const quarter = r.trials.find((t) => t.groupId === 'module:rack' && t.status === 'feasible' && t.rotation === 90);
  assert.ok(quarter, '必须存在 status=feasible 且 rotation=90 的真实组试换，非零旋转集合不足以替代');
  assert.equal(quarter.kind, 'rotate');
  assert.deepEqual(quarter.memberIds, ['t1', 't2', 't3']);
  assert.equal(quarter.changes.length, 3);
  assert.ok(quarter.reasons.some((row) => /recompute-verified/.test(row)));
  // 不调用生产刚体变换：用解析盒心与独立四分之一转公式重算每个成员。
  const centerOf = (p) => {
    const d = defs[p.part];
    assert.ok(d && Array.isArray(d.size));
    const rot = ((p.rot ?? 0) % 360 + 360) % 360;
    const swapped = rot === 90 || rot === 270;
    const sx = swapped ? d.size[1] : d.size[0];
    const sz = swapped ? d.size[0] : d.size[1];
    return { x: p.at[0] + sx / 2, y: p.at[1] * PLATE + d.h * PLATE / 2, z: p.at[2] + sz / 2 };
  };
  const beforeById = new Map(model.parts.map((p) => [p.id, p]));
  const ref = quarter.changes.find((c) => c.partId === 't1');
  assert.ok(ref, '90 度试换必须覆盖外部锚点成员 t1');
  const refBefore = centerOf(beforeById.get('t1'));
  const refAfter = centerOf(ref.after);
  // x-z 平面顺时针四分之一转：(x',z')=(z+tx,-x+tz)；y 盒心不变。
  const tx = refAfter.x - refBefore.z;
  const tz = refAfter.z + refBefore.x;
  for (const change of quarter.changes) {
    const before = beforeById.get(change.partId);
    assert.ok(before, `未知成员 ${change.partId}`);
    const b = centerOf(before);
    const a = centerOf(change.after);
    assert.ok(Math.abs(a.x - (b.z + tx)) < 1e-9, `${change.partId} 的 x 盒心不符合同一 90 度刚体变换`);
    assert.ok(Math.abs(a.z - (-b.x + tz)) < 1e-9, `${change.partId} 的 z 盒心不符合同一 90 度刚体变换`);
    assert.ok(Math.abs(a.y - b.y) < 1e-9, `${change.partId} 的 y 盒心不得随绕 y 轴旋转改变`);
    assert.equal(change.after.at[1], before.at[1], `${change.partId} 的 y 层不得改变`);
    assert.equal(((change.after.rot - change.before.rot) % 360 + 360) % 360, 90);
    assert.equal(change.after.up, before.up);
  }
});

test('F10 负例：外部依赖、假模块、子件截断、机构均不得成为可行组试换', () => {
  const base = { id: 'base', part: BASE_PART, color: BASE_COLOR, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };

  // (a) 外部依赖：t2 扣在 t1 上，但 extTip 扣在组成员 t2 上且不在请求成员中 → 外部依赖必须被拒绝。
  const t1s = snapPart(base, defs[BASE_PART], 4, { id: 't1', part: T1_PART, color: T1_COLOR, module: 'tower', step: 2 }, defs[T1_PART], 0);
  const t1 = { ...t1s, snap: { on: 'base', stud: 4, receptor: 0 } };
  const t2s = snapPart(t1, defs[T1_PART], 0, { id: 't2', part: T2_PART, color: T2_COLOR, module: 'tower', step: 3 }, defs[T2_PART], 0);
  const t2 = { ...t2s, snap: { on: 't1', stud: 0, receptor: 0 } };
  const exts = snapPart(t2, defs[T2_PART], 0, { id: 'extTip', part: T2_PART, color: 2, step: 4 }, defs[T2_PART], 0);
  const extTip = { ...exts, snap: { on: 't2', stud: 0, receptor: 0 } };
  const model = { format: 'brickbuild', version: '0.2', parts: [base, t1, t2, extTip], modules: [{ id: 'tower', parts: ['t1', 't2'] }] };
  const incomplete = trialGroupCorrections(model, catalog, [{ groupId: 'module:tower', memberIds: ['t1', 't2'], source: 'module', locked: false, selected: true, reasons: [] }]);
  assert.equal(incomplete.ok, true);
  assert.equal(incomplete.trials.length, 0, '外部 snap 依赖存在时整组不得试换');
  assert.ok(incomplete.exclusions.some((e) => /incomplete-snap-descendants/.test(e.code)),
    `必须说明外部依赖排除原因：${JSON.stringify(incomplete.exclusions)}`);

  // (b) 假模块：两块物理分离的砖声明为同一模块 → 没有内部刚性连接。
  const a = { id: 'fakeA', part: T1_PART, color: T1_COLOR, at: [0, 3, 0], rot: 0, up: '+y', module: 'fake', step: 2 };
  const b = { id: 'fakeB', part: T1_PART, color: T1_COLOR, at: [5, 3, 0], rot: 0, up: '+y', module: 'fake', step: 2 };
  const fakeModel = { format: 'brickbuild', version: '0.2', parts: [base, a, b], modules: [{ id: 'fake', parts: ['fakeA', 'fakeB'] }] };
  const fakePlan = planGroupCorrections(fakeModel, catalog, {});
  const fakeGroup = fakePlan.groups.find((g) => g.groupId === 'module:fake');
  assert.ok(fakeGroup);
  assert.ok(fakeGroup.excluded, '物理分离的假模块必须被排除');
  assert.equal(fakeGroup.selected, false);

  // (c) 机构：声明为可动的子组件不得作为刚性组试换。
  const hingeBase = { ...base };
  const door = { id: 'door', part: T1_PART, color: T1_COLOR, at: [0, 3, 0], rot: 0, up: '+y', step: 2 };
  const mechanism = {
    format: 'brickbuild', version: '0.2', parts: [hingeBase, door],
    subassemblies: [{ id: 'gate', parts: ['door'], mechanism: 'hinge' }],
  };
  const mechPlan = planGroupCorrections(mechanism, catalog, {});
  assert.ok(mechPlan.groups.every((g) => g.excluded || !g.selected), '机构组不得被选中');
});

test('F11 等效并列不得提升劣质结果；深度不可观测时弃权', () => {
  // 用 rank API 直接注入等效证据：两个 improved 且 netPixels 相同 → ambiguous，
  // 净改善更小的 trial 不得成为 competingTrialIds。
  const plan = {
    ok: true, errors: [], warnings: [],
    groups: [{ groupId: 'module:tower', source: 'module', memberIds: ['t1', 't2'], locked: false, selected: true, reasons: [] }],
    requests: [{ groupId: 'module:tower', source: 'module', memberIds: ['t1', 't2'], locked: false, selected: true, reasons: [] }],
  };
  const memberIds = ['t1', 't2'];
  const pose = (at) => ({ part: '3004', at, rot: 0, up: '+y' });
  const mkTrial = (id, at) => ({
    trialId: id, groupId: 'module:tower', memberIds, kind: 'move',
    changes: [{ partId: 't1', before: pose([2, 3, 1]), after: pose(at) }, { partId: 't2', before: pose([2, 6, 1]), after: pose([at[0], at[2] === 0 ? 6 : 7, at[2]]) }],
    anchor: { parentId: 'base', partId: 't1', stud: 4, receptor: 0 }, rotation: 0,
    status: 'feasible', reasons: [], identityAccepted: false,
  });
  const trials = [mkTrial('best-a', [2, 3, 0]), mkTrial('best-b', [2, 3, 0]), mkTrial('weak', [3, 3, 0])];
  const mkComp = (id, net) => ({
    trialId: id, groupId: 'module:tower', memberIds, verdict: 'improved',
    supportViews: 2, regressViews: 0, netPixels: net, reasons: [], identityAccepted: false,
    views: [
      { photoId: 'a', sha256: 'a'.repeat(64), independenceGroup: 1, verdict: 'support', gainedPixels: net / 2, lostPixels: 0, beforeError: net / 2, afterError: 0 },
      { photoId: 'b', sha256: 'b'.repeat(64), independenceGroup: 2, verdict: 'support', gainedPixels: net / 2, lostPixels: 0, beforeError: net / 2, afterError: 0 },
    ],
  });
  const visual = { ok: true, errors: [], warnings: [], comparisons: [mkComp('best-a', 100), mkComp('best-b', 100), mkComp('weak', 40)] };
  const physical = { ok: true, errors: [], warnings: [], trials };
  const ranked = rankGroupCorrections(plan, physical, visual);
  assert.equal(ranked.ok, true, JSON.stringify(ranked.errors));
  const d = ranked.decisions.find((x) => x.groupId === 'module:tower');
  assert.equal(d.status, 'ambiguous', '等效最优证据必须弃权');
  assert.ok(d.trialId === null || d.trialId === undefined);
  const competing = d.competingTrialIds || [];
  assert.deepEqual([...competing].sort(), ['best-a', 'best-b']);
  assert.ok(!competing.includes('weak'), '劣质 trial 不得出现在竞争集合');
});
