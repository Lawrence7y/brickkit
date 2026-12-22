/**
 * Phase 42 A — real CLI acceptance for `review-part-hypotheses --auto-targets`.
 *
 * Fixtures are built with the production createBuilder + merged catalog and
 * projected from a hidden truth model (3004) over an asymmetric base + static
 * landmark; only the *baseline* model (deliberately wrong 3023, or locked /
 * frozen / mechanism variants) is written to disk.  The auto invocation never
 * receives the truth part number, a target instance id, or explicit alternatives.
 *
 * Coverage: automatic wrong-part discovery without truth hints, correct baseline
 * with no false positive, model/observation/mechanism/frozen locks, duplicated
 * directions & duplicated sha256, CLI mutual exclusion + help, manual-path
 * compatibility, read-only + determinism, zero budget, adaptive pass-through,
 * fine-geometry contract (never boosts ranking / never bypasses physical gate),
 * and API-level fail-closed validation (empty selection still validates locks
 * and field constraints).  Also covers field declarations with empty `search`
 * (non-searchable target + explicit blocked reason; unlisted / entries:[] /
 * partial search keep old semantics), independent observation-only and
 * mechanism-only locks, skipping a blocked top suspect to the next legal one,
 * and full-list selection with truncation (pickReviewTargets regression).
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
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';
import { fineGeometryCandidateBudget, reviewPartHypotheses } from '../src/core/repair/review-part-hypotheses.js';
import { pickReviewTargets, selectReviewTargets } from '../src/core/photos/select-review-targets.js';
import { loadFreshCorrectionContext } from '../src/core/repair/suggest-corrections.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-part-hypotheses/1';
const SIZE = 224;
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase42-auto-'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeFieldConstraints(dir, modelFile, name, entries) {
  const file = path.join(dir, `${name}.fields.json`);
  writeJson(file, {
    format: 'brickkit-field-constraints/1',
    modelSha256: sha256Hex(fs.readFileSync(modelFile)),
    entries,
  });
  return file;
}

function fileList(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      rows.push(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return rows.sort();
}

/** 非对称支撑：3001 底座 + 一端 3003 静止地标 + 另一端目标实例。 */
function buildModel(targetPart, { locked = false, frozen = false, frozenIds = [] } = {}) {
  const b = createBuilder({ catalog, meta: { name: 'phase42-auto', front: '+z' } });
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'landmark', on: 'base', stud: 0, step: 2 });
  b.add(targetPart, 4, { id: 'target', on: 'base', stud: 6, step: 2 });
  const model = b.model();
  const target = model.parts.find((p) => p.id === 'target');
  if (locked) target.locked = true;
  if (frozen || frozenIds.includes('target')) target.frozen = true;
  return model;
}

/** 两个分离的误装实例（2×8 底座 + 静止地标）：验证多疑点只选最疑似的 1 个、不拼联合请求。 */
function buildTwoTargetsModel(part, { locked = false, frozen = false, frozenIds = [] } = {}) {
  const b = createBuilder({ catalog, meta: { name: 'phase42-auto-two', front: '+z' } });
  b.add('3007', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'landmark', on: 'base', stud: 0, step: 2 });
  b.add(part, 4, { id: 'targetA', on: 'base', stud: 6, step: 2 });
  b.add(part, 4, { id: 'targetB', on: 'base', stud: 12, step: 2 });
  const model = b.model();
  for (const id of ['targetA', 'targetB']) {
    const target = model.parts.find((p) => p.id === id);
    if (locked) target.locked = true;
    if (frozen || frozenIds.includes(id)) target.frozen = true;
  }
  return model;
}

const VIEWS = [
  { id: 'front', az: 0, el: 0 },
  { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 },
  { id: 'left', az: 270, el: 0 },
  { id: 'front-up', az: 0, el: 35 },
  { id: 'right-up', az: 90, el: 35 },
  { id: 'back-up', az: 180, el: 35 },
  { id: 'left-up', az: 270, el: 35 },
];

async function writeView(photosDir, masksDir, truth, view, requiredId = 'target') {
  const raster = projectVisibleOwners(truth, catalog, {
    az: view.az, el: view.el, w: SIZE, h: SIZE, pad: 0.08,
  });
  assert.ok(raster.ids.includes(requiredId), `${view.id}: 真值投影必须包含必需实例`);
  const raw = Buffer.alloc(SIZE * SIZE * 4);
  const rawMask = Buffer.alloc(SIZE * SIZE * 4);
  for (let i = 0; i < raster.mask.length; i++) {
    const on = raster.mask[i] === 1;
    raw[i * 4] = on ? 200 : 245;
    raw[i * 4 + 1] = on ? 50 : 245;
    raw[i * 4 + 2] = on ? 50 : 245;
    raw[i * 4 + 3] = 255;
    const maskValue = on ? 255 : 0;
    rawMask[i * 4] = maskValue;
    rawMask[i * 4 + 1] = maskValue;
    rawMask[i * 4 + 2] = maskValue;
    rawMask[i * 4 + 3] = 255;
  }
  const photo = await sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const photoFile = `${view.id}.png`;
  fs.writeFileSync(path.join(photosDir, photoFile), photo);
  fs.writeFileSync(path.join(masksDir, photoFile), mask);
  return {
    id: view.id,
    file: photoFile,
    kind: 'exterior',
    azimuth: view.az,
    elevation: view.el,
    width: SIZE,
    height: SIZE,
    sha256: sha256Hex(photo),
    foregroundMask: {
      file: path.join(masksDir, photoFile),
      photoSha256: sha256Hex(photo),
      sha256: sha256Hex(mask),
      method: 'analytic projection from truth model',
      reviewed: true,
    },
  };
}

/**
 * 用例前置：本测试假设「已分发数据里，模型中每个参与精细几何的零件都能取到完整真实三角面」。
 * 缺任何一件 DAT 时精细几何 provider 会如实返回 reason 并跳过该候选（available=false、
 * candidatesSkipped 非空、rows 少于物理候选），这是设计行为而非预算缺陷。这里用生产
 * provider 直接断言前置成立：缺件时测试在真正原因（缺 DAT）处失败，而不是在后面误报成
 * 预算/截断不一致。
 *
 * 只在精细几何相关用例上调用（includeFine）：普通方盒用例的夹具（例如 2356 底座）
 * 本来就不需要 DAT，不能因为与精细几何无关的缺件把那些用例一并卡住。
 */
function assertModelFineGeometryComplete(model) {
  const provider = createFineGeometryProvider(catalog);
  for (const p of model.parts) {
    const def = catalog.parts[p.part];
    if (!def || def.occupies === false) continue;
    const w = provider.localTrianglesFor(p);
    assert.ok(w.triangles, `用例前置不成立：零件 ${p.part} 缺完整精细几何（${w.reason}）`);
  }
}

async function writeFixture(tmp, {
  truthPart, baselinePart, views = VIEWS, locked = false, frozen = false, frozenIds = [],
  allowSame = false, duplicateFront = false, twoTargets = false, includeFine = false,
} = {}) {
  const truth = twoTargets ? buildTwoTargetsModel(truthPart) : buildModel(truthPart);
  const baseline = twoTargets
    ? buildTwoTargetsModel(baselinePart, { locked, frozen, frozenIds })
    : buildModel(baselinePart, { locked, frozen, frozenIds });
  if (includeFine) assertModelFineGeometryComplete(baseline);
  assert.equal(validate(truth, catalog, STRICT_OPTS).ok, true, 'truth model must be legal');
  assert.equal(validate(baseline, catalog, STRICT_OPTS).ok, true, `baseline model must be legal: ${JSON.stringify(validate(baseline, catalog, STRICT_OPTS).errors)}`);
  if (!allowSame) assert.notEqual(truthPart, baselinePart, 'recovery scenario must start from a deliberately wrong part number');

  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  const requiredId = twoTargets ? 'targetA' : 'target';
  for (const view of views) manifest.push(await writeView(photosDir, masksDir, truth, view, requiredId));
  if (duplicateFront) {
    // 同一张图（相同文件与 sha256）再登记一次，验证按 hash 合并独立方向。
    const front = manifest.find((row) => row.id === 'front');
    assert.ok(front, 'duplicateFront 需要先有 front 视角');
    manifest.push({ ...front, id: 'front-dup' });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    truth, baseline, modelFile, photosFile, photosDir, masksDir,
    cli: ['review-part-hypotheses', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir],
  };
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function commonAssertions(res, fx, modelBefore, photosBefore, filesBefore) {
  assert.equal(res.status, 0, res.stdout || res.stderr);
  assert.equal(res.json?.ok, true, res.stdout || res.stderr);
  assert.equal(res.json.format, FORMAT);
  assert.deepEqual(res.json.errors, []);
  assert.equal(res.json.applied, 0);
  assert.equal(res.json.identityAccepted, false);
  assert.equal(res.json.modelSha256, sha256Hex(modelBefore));
  assert.ok(!res.stdout.includes(fx.modelFile) && !res.stdout.includes(fx.photosDir), '报告不得泄漏临时路径');
  assert.ok(!/"frames"\s*:\s*\[/.test(res.stdout) && !/"contexts"\s*:\s*\[/.test(res.stdout), '报告不得包含原始帧数组');
  assert.ok(!res.stdout.includes('"buffer"') && !res.stdout.includes('Int32Array') && !/"owners"\s*:/.test(res.stdout), '报告不得包含归属栅格或二进制缓冲');
  assert.deepEqual(fs.readFileSync(fx.modelFile), modelBefore);
  assert.deepEqual(fs.readFileSync(fx.photosFile), photosBefore);
  assert.deepEqual(fileList(path.dirname(fx.modelFile)), filesBefore, '命令不得写回或落盘中间产物');
}

function hypothesesOf(report) {
  return (report.physical.hypotheses || []).map((h) => ({
    id: h.id,
    changes: h.changes.map((c) => ({ partId: c.partId, part: c.after.part, at: c.after.at })),
  }));
}

function assertSelectionShape(selection, model) {
  assert.ok(isRecord(selection), '自动模式必须输出 report.selection');
  assert.ok(Array.isArray(selection.selectedPartIds));
  assert.ok(Array.isArray(selection.suspects));
  assert.ok(Array.isArray(selection.blocked));
  assert.ok(Array.isArray(selection.reasons));
  assert.ok(selection.selectedPartIds.length <= 1, '每轮最多只选 1 个复核目标');
  const modelIds = new Set(model.parts.map((p) => p.id));
  for (const row of selection.suspects) {
    assert.ok(isRecord(row));
    assert.ok(typeof row.partId === 'string' && modelIds.has(row.partId));
    assert.equal(typeof row.score, 'number');
    assert.ok(Number.isFinite(row.score) && row.score > 0);
    assert.ok(Number.isInteger(row.views) && row.views >= 2, '疑点至少要有 2 个独立方向');
    assert.ok(Array.isArray(row.reasons) && row.reasons.length > 0);
    assert.ok(row.reasons.every((r) => typeof r === 'string' && r.length > 0));
  }
  for (const id of selection.selectedPartIds) {
    assert.ok(selection.suspects.some((row) => row.partId === id), '选中目标必须来自 suspects');
  }
  for (const row of selection.blocked) {
    assert.ok(isRecord(row) && typeof row.code === 'string');
  }
}

test('自动目标：不提供真值 ID 也能定位误装实例，并沿用手工流程给出完整候选与排名', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const args = [...fx.cli, '--auto-targets', '--max-trials', '24', '--max-retakes', '3', '--pretty'];
    assert.ok(!args.includes('--part-id') && !args.includes('--alternatives'), '自动调用不得提供手工目标或真值替代件');

    const res = runCli(args);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assert.ok('selection' in res.json, '自动模式必须输出 selection');
    assert.equal('fineGeometry' in res.json, false, '未启用 --fine-geometry 时不得出现 fineGeometry');
    assertSelectionShape(res.json.selection, fx.baseline);
    assert.deepEqual(res.json.selection.selectedPartIds, ['target'], '必须自动定位到误装实例 target');
    const top = res.json.selection.suspects[0];
    assert.equal(top.partId, 'target');
    assert.ok(top.views >= 2, `至少 2 个独立方向，实际 ${top.views}`);
    assert.ok(top.reasons.includes('photo-foreground-extra'), `应记录照片前景多出（模型缺少体积），实际 ${JSON.stringify(top.reasons)}`);
    assert.ok(top.reasons.includes('multi-view-consistent'));
    assert.ok(res.json.selection.reasons.includes('most-suspect-selected'));
    assert.equal(res.json.stats.stages.selection.ok, true);
    assert.equal(res.json.stats.stages.selection.selected, 1);
    assert.equal(res.json.stats.reviewBudget, 0, '新鲜零件复核保持零预算');
    assert.equal(res.json.stats.trialBudget, 24);
    assert.equal(res.json.stats.retakeBudget, 3);
    assert.equal(res.json.stats.inputs.autoTargets, true);
    assert.deepEqual(res.json.stats.inputs.partIds, ['target']);

    for (const stage of ['review', 'locations', 'selection', 'physical', 'ranking', 'retakes']) {
      assert.equal(res.json.stats.stages[stage]?.ok, true, `${stage} stage must succeed`);
    }
    const hypotheses = hypothesesOf(res.json);
    assert.ok(hypotheses.length > 0, '自动目标确定后必须进入真实物理候选求解');
    const truth = hypotheses.find((h) => h.changes.some((c) => c.partId === 'target'
      && c.part === '3004' && JSON.stringify(c.at) === JSON.stringify([3, 3, 0])));
    assert.ok(truth, `自动流程必须包含真值件号 3004 与原位姿 [3,3,0] 的候选；实际 ${JSON.stringify(hypotheses)}`);
    const ranked = res.json.ranking.ranked || [];
    assert.equal(ranked.length, hypotheses.length, '排名必须逐项覆盖物理候选');
    assert.deepEqual(ranked.map((r) => r.id).sort(), hypotheses.map((h) => h.id).sort());
    const truthRank = ranked.find((r) => r.id === truth.id);
    assert.ok(truthRank.support >= 2, `真值候选必须获得独立视角支持，实际 support=${truthRank.support}`);
    assert.equal(truthRank.regress, 0);
    assert.equal(truthRank.verdict, 'improved');
    assert.equal(res.json.physical.stats.truncated, true, '自动目录族必须如实报告截断');
    assert.equal(res.json.ranking.truncated, true);
    assert.notEqual(res.json.ranking.decision, 'review-candidate', '截断场景不得给出唯一复核候选');
    assert.equal(res.json.ranking.bestId, null);
    assert.ok(res.json.ranking.reasons.includes('truncated-pruning'));
    assert.equal(res.json.retakes.summary.decision, res.json.ranking.decision);
    assert.ok(res.json.retakes.suggestions.length <= 3);

    const second = runCli(args);
    assert.equal(second.status, 0, second.stdout || second.stderr);
    assert.deepEqual(second.json, res.json, '同输入必须得到同报告（稳定排序）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('自动目标也覆盖模型前景多余方向：照片前景比模型少时仍能定位实例', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3023', baselinePart: '3004' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...fx.cli, '--auto-targets', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assertSelectionShape(res.json.selection, fx.baseline);
    assert.deepEqual(res.json.selection.selectedPartIds, ['target'], '模型前景多余时必须定位到多出体积的实例');
    const top = res.json.selection.suspects[0];
    assert.equal(top.partId, 'target');
    assert.ok(top.views >= 2, `至少 2 个独立方向，实际 ${top.views}`);
    assert.ok(top.reasons.includes('model-foreground-extra'),
      `应记录模型前景多余（照片背景处模型多出体积），实际 ${JSON.stringify(top.reasons)}`);
    assert.equal(res.json.stats.stages.selection.ok, true);
    assert.equal(res.json.stats.stages.selection.selected, 1);
    assert.ok(res.json.physical.hypotheses.length > 0, '定位成功后必须继续真实物理候选求解');
    for (const h of res.json.physical.hypotheses) {
      for (const change of h.changes) assert.equal(change.partId, 'target');
    }
    assert.equal(res.json.ranking.ranked.length, res.json.physical.hypotheses.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('多疑点只选最疑似的 1 个作为复核目标：其余保留供查看，不拼联合请求', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023', twoTargets: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...fx.cli, '--auto-targets', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assertSelectionShape(res.json.selection, fx.baseline);
    const suspectIds = res.json.selection.suspects.map((s) => s.partId);
    assert.ok(suspectIds.includes('targetA') && suspectIds.includes('targetB'),
      `两个误装实例都应保留在 suspects 供用户查看，实际 ${JSON.stringify(suspectIds)}`);
    assert.equal(res.json.selection.selectedPartIds.length, 1, '每轮最多选择 1 个复核目标');
    assert.equal(res.json.selection.selectedPartIds[0], res.json.selection.suspects[0].partId,
      '选中目标必须是稳定排序后的最疑似实例');
    assert.ok(res.json.selection.reasons.includes('most-suspect-selected'));
    assert.ok(res.json.selection.reasons.includes('other-suspects-retained'));
    const chosen = res.json.selection.selectedPartIds[0];
    assert.ok(chosen === 'targetA' || chosen === 'targetB', `选中目标必须是误装实例，实际 ${chosen}`);
    const other = chosen === 'targetA' ? 'targetB' : 'targetA';
    assert.ok(res.json.physical.hypotheses.length > 0);
    for (const h of res.json.physical.hypotheses) {
      for (const change of h.changes) {
        assert.equal(change.partId, chosen, '候选只能改动选中的单一目标，不得把无关实例拼成联合请求');
        assert.notEqual(change.partId, other);
      }
    }
    assert.equal(res.json.ranking.ranked.length, res.json.physical.hypotheses.length);
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
    const second = runCli([...fx.cli, '--auto-targets', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    assert.deepEqual(second.json, res.json, '多疑点场景的排序与选择必须稳定');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('正确基线无误报：空选如实弃权，不试换，不等于复核通过；空选仍校验字段约束', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3004', allowSame: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...fx.cli, '--auto-targets', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assertSelectionShape(res.json.selection, fx.baseline);
    assert.deepEqual(res.json.selection.selectedPartIds, [], '无几何误差时不得硬选目标');
    assert.deepEqual(res.json.selection.suspects, []);
    assert.deepEqual(res.json.selection.reasons, ['no-suspects']);
    assert.equal(res.json.physical.hypotheses.length, 0);
    assert.equal(res.json.physical.stats.evaluated, 0);
    assert.equal(res.json.physical.stats.truncated, false);
    assert.ok(res.json.physical.blocked.some((b) => b.code === 'auto-targets-empty'));
    assert.equal(res.json.stats.stages.physical.skipped, true, '空选不得偷偷执行物理试换');
    assert.equal(res.json.stats.stages.ranking.skipped, true);
    assert.equal(res.json.stats.stages.retakes.skipped, true);
    assert.equal(res.json.ranking.decision, 'insufficient');
    assert.equal(res.json.ranking.bestId, null);
    assert.deepEqual(res.json.ranking.ranked, []);
    assert.ok(res.json.ranking.reasons.includes('no-auto-targets'));
    assert.ok(res.json.ranking.reasons.includes('no-suspects'));
    assert.equal(res.json.retakes.suggestions.length, 0);
    assert.equal(res.json.retakes.summary.decision, 'insufficient');
    assert.equal(res.json.retakes.summary.planned, false);
    assert.equal(res.json.retakes.summary.reason, 'no-suspects');
    assert.notEqual(res.json.physical.stats.evaluated, undefined);
    const second = runCli([...fx.cli, '--auto-targets', '--pretty']);
    assert.deepEqual(second.json, res.json, '弃权报告同样必须确定');

    // 空选也必须验证字段约束：无怀疑实例时非法 search 声明仍失败关闭。
    const model = JSON.parse(fs.readFileSync(fx.modelFile, 'utf8'));
    const photoSet = JSON.parse(fs.readFileSync(fx.photosFile, 'utf8'));
    const badField = await reviewPartHypotheses(model, photoSet, catalog, {
      dir: fx.photosDir,
      maskDir: fx.masksDir,
      modelSha256: sha256Hex(fs.readFileSync(fx.modelFile)),
      autoTargets: true,
      fieldConstraints: {
        format: 'brickkit-field-constraints/1',
        modelSha256: sha256Hex(fs.readFileSync(fx.modelFile)),
        entries: [{ partId: 'target', authority: 'user-confirmed', confirmed: ['connection'], search: ['not-a-field'] }],
      },
    });
    assert.equal(badField.ok, false, '空选也不得跳过字段约束校验');
    assert.ok(badField.errors.length > 0);
    assert.ok(/field|search/i.test(JSON.stringify(badField.errors)), JSON.stringify(badField.errors));
    assert.equal(badField.applied, 0);
    assert.equal(badField.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('自动目标受锁约束：模型锁、冻结、观测 user-confirmed 锁与机构均不可选', async () => {
  // 1) 模型 locked:true
  for (const [label, opts] of [['locked', { locked: true }], ['frozen', { frozen: true }]]) {
    const tmp = mkTmp();
    try {
      const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023', ...opts });
      const modelBefore = fs.readFileSync(fx.modelFile);
      const photosBefore = fs.readFileSync(fx.photosFile);
      const filesBefore = fileList(tmp);
      const res = runCli([...fx.cli, '--auto-targets', '--pretty']);
      commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
      assertSelectionShape(res.json.selection, fx.baseline);
      assert.deepEqual(res.json.selection.selectedPartIds, [], `${label}: 受锁实例不可被选为复核目标`);
      assert.ok(res.json.selection.suspects.some((s) => s.partId === 'target'), `${label}: 疑点仍保留给用户查看`);
      assert.ok(res.json.selection.blocked.some((b) => b.code === 'target-locked' && b.partId === 'target'), label);
      assert.deepEqual(res.json.selection.reasons, ['all-suspects-locked'], label);
      assert.equal(res.json.physical.stats.evaluated, 0);
      assert.equal(res.json.stats.stages.physical.skipped, true, `${label}: 全保护时不进入试换`);
      assert.equal(res.json.ranking.decision, 'insufficient');
      assert.equal(res.json.ranking.bestId, null);
      assert.equal(res.json.retakes.suggestions.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 2) 观测 user-confirmed 锁（单独存在）与机构声明（单独存在）必须各自独立保护。
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const model = JSON.parse(fs.readFileSync(fx.modelFile, 'utf8'));
    const photoSet = JSON.parse(fs.readFileSync(fx.photosFile, 'utf8'));
    const modelSha = sha256Hex(fs.readFileSync(fx.modelFile));
    const obsFile = path.join(tmp, 'obs.json');
    writeJson(obsFile, {
      format: 'brickbuild-observations',
      lockedFacts: [{ authority: 'user-confirmed', key: 'kept-target', partIds: ['target'] }],
    });
    // 2a) 只有观测 user-confirmed 锁（无机构、无模型锁）。
    const res = runCli([...fx.cli, '--auto-targets', '--observations', obsFile, '--pretty']);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    assert.equal(res.json?.ok, true, res.stdout || res.stderr);
    assert.deepEqual(res.json.selection.selectedPartIds, [], '观测 user-confirmed 锁不可作为自动目标');
    const obsBlocked = res.json.selection.blocked.find((b) => b.code === 'target-locked' && b.partId === 'target');
    assert.ok(obsBlocked, '观测锁必须写入 blocked');
    assert.match(obsBlocked.msg, /user-confirmed|真值锁/, `观测锁原因必须可读：${obsBlocked.msg}`);
    assert.doesNotMatch(obsBlocked.msg, /机构/, '该用例不应混入机构理由');
    assert.deepEqual(res.json.selection.reasons, ['all-suspects-locked']);
    assert.equal(res.json.physical.stats.evaluated, 0);
    assert.equal(res.json.retakes.suggestions.length, 0);

    // 2b) 只有机构声明（无观测锁、无模型锁/冻结）：API 级 selectReviewTargets 必须单独挡住。
    const sinkErrors = [];
    const sinkWarnings = [];
    const stats = { stages: {}, skipped: {}, repeatedIssues: 0 };
    const fresh = await loadFreshCorrectionContext(model, photoSet, catalog, {
      dir: fx.photosDir, maskDir: fx.masksDir, modelSha256: modelSha,
    }, { errors: sinkErrors, warnings: sinkWarnings, seen: new Set(), stats, views: [] });
    assert.ok(fresh, JSON.stringify(sinkErrors));
    const mechModel = JSON.parse(JSON.stringify(model));
    mechModel.mechanisms = [{ id: 'hinge', type: 'hinge', parts: ['target'] }];
    const sel = selectReviewTargets(mechModel, catalog, fresh.contexts, {
      review: fresh.review,
      modelSha256: modelSha,
    });
    assert.equal(sel.ok, true, JSON.stringify(sel.errors));
    assert.deepEqual(sel.selectedPartIds, [], '机构运动件单独也不得作为自动目标');
    const mechBlocked = sel.blocked.find((b) => b.code === 'target-locked' && b.partId === 'target');
    assert.ok(mechBlocked, '机构锁必须写入 blocked');
    assert.match(mechBlocked.msg, /机构/, `机构锁原因必须可读：${mechBlocked.msg}`);
    assert.doesNotMatch(mechBlocked.msg, /user-confirmed|真值锁/, '该用例不应混入观测锁理由');
    assert.deepEqual(sel.reasons, ['all-suspects-locked']);
    assert.equal(sel.identityAccepted, false);
    assert.equal(sel.applied, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('重复方向与同 SHA 合并计票：单一独立方向不足以成为疑点', async () => {
  const tmp = mkTmp();
  try {
    const views = [
      { id: 'front', az: 0, el: 0 },
      { id: 'front-near', az: 10, el: 0 },
    ];
    const fx = await writeFixture(tmp, {
      truthPart: '3004', baselinePart: '3023', views, duplicateFront: true,
    });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...fx.cli, '--auto-targets', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assertSelectionShape(res.json.selection, fx.baseline);
    assert.equal(res.json.selection.stats.independenceGroups, 1, '同向（≤20°）与同 sha 必须合并为 1 个独立方向组');
    assert.ok(res.json.selection.stats.usableViews >= 2, '重复视角仍可参与观测，但不得重复计票');
    assert.deepEqual(res.json.selection.suspects, [], '单一独立方向不得放大成疑点');
    assert.deepEqual(res.json.selection.selectedPartIds, []);
    assert.deepEqual(res.json.selection.reasons, ['insufficient-independent-views']);
    assert.ok(res.json.selection.blocked.some((b) => b.code === 'insufficient-independent-views'
      && b.partId === 'target' && b.views === 1));
    assert.equal(res.json.physical.stats.evaluated, 0);
    assert.equal(res.json.ranking.decision, 'insufficient');
    assert.equal(res.json.ranking.bestId, null);
    assert.equal(res.json.retakes.suggestions.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('--auto-targets 互斥与帮助：原无目标调用仍 exit 2，帮助说明用法与限制', () => {
  const help = runCli(['review-part-hypotheses', '--help', '--pretty']);
  assert.equal(help.status, 0, help.stdout || help.stderr);
  assert.equal(help.json?.ok, true);
  assert.match(help.json?.usage, /--auto-targets/);
  assert.match(help.json?.usage, /--adaptive/);
  assert.match(help.json?.usage, /--fine-geometry/);
  assert.match(help.json?.args?.['--part-id'], /1\.\.3/);
  assert.match(help.json?.args?.['--part-id'], /互斥/);
  assert.match(help.json?.args?.['--auto-targets'], /互斥/);
  assert.match(help.json?.args?.['--auto-targets'], /最可疑/);
  assert.match(help.json?.args?.['--adaptive'], /adaptive/);
  assert.match(help.json?.args?.['--fine-geometry'], /fineGeometry/);
  assert.equal(help.json?.docs, 'docs/review-part-hypotheses.md');
  assert.equal(help.json?.output?.format, FORMAT);

  const root = runCli(['--help']);
  assert.equal(root.status, 0);
  assert.match(root.stdout, /--auto-targets/);
  assert.match(root.stdout, /--fine-geometry/);

  const base = ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd'];
  const cases = [
    base, // 原无目标调用仍 exit 2
    [...base, '--auto-targets', '--part-id', 'p1'],
    [...base, '--part-id', 'p1', '--auto-targets'],
    [...base, '--auto-targets', '--alternatives', '3004'],
    [...base, '--auto-targets', '--alternatives'],
  ];
  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.status, 2, args.join(' '));
    assert.equal(res.json?.ok, false, args.join(' '));
  }
  // 手工参数错误仍 exit 2，不被自动开关影响。
  for (const bad of [
    [...base, '--part-id', 'p1', '--max-trials', '101'],
    [...base, '--part-id', 'p1', '--max-retakes', '6'],
    [...base, '--part-id', 'p1', '--unknown-flag'],
  ]) {
    const res = runCli(bad);
    assert.equal(res.status, 2, bad.join(' '));
    assert.equal(res.json?.ok, false);
  }
});

test('手工目标兼容：默认输出不含 selection/fineGeometry，字段与旧版一致', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...fx.cli, '--part-id', 'target', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assert.deepEqual(Object.keys(res.json).sort(), [
      'applied', 'context', 'errors', 'format', 'identityAccepted', 'limitations',
      'modelSha256', 'ok', 'physical', 'ranking', 'retakes', 'stats', 'warnings',
    ].sort(), '手工路径的顶层字段必须保持旧版一致');
    assert.equal('selection' in res.json, false);
    assert.equal('fineGeometry' in res.json, false);
    assert.equal(res.json.stats.inputs.autoTargets, undefined);
    assert.equal(res.json.stats.inputs.adaptive, undefined);
    assert.equal(res.json.stats.inputs.fineGeometry, undefined);
    assert.equal(res.json.stats.stages.selection, undefined);
    assert.deepEqual(res.json.stats.inputs.partIds, ['target']);
    assert.equal(res.json.physical.stats.truncated, true);
    const hypotheses = hypothesesOf(res.json);
    assert.ok(hypotheses.length > 0);
    assert.equal(res.json.ranking.ranked.length, hypotheses.length);
    assert.equal(res.json.identityAccepted, false);
    assert.equal(res.json.applied, 0);

    // 手工路径同样接受 --adaptive / --fine-geometry，且仍不输出 selection。
    const withFlags = runCli([
      ...fx.cli, '--part-id', 'target', '--max-trials', '24', '--max-retakes', '3',
      '--adaptive', '--fine-geometry', '--pretty',
    ]);
    commonAssertions(withFlags, fx, modelBefore, photosBefore, filesBefore);
    assert.equal('selection' in withFlags.json, false, '手工路径仍不得出现 selection');
    assert.equal(withFlags.json.stats.inputs.adaptive, true);
    assert.equal(withFlags.json.stats.inputs.fineGeometry, true);
    assert.equal(withFlags.json.stats.stages.physical.adaptiveRequested, true);
    assert.ok(isRecord(withFlags.json.fineGeometry), '手工路径同样支持 --fine-geometry');
    const manualHypCount = withFlags.json.physical.hypotheses.length;
    const manualBudget = Math.min(16, Math.max(8, manualHypCount));
    assert.equal(withFlags.json.fineGeometry.budget.maxCandidates, manualBudget, '小模型 adaptive+fine 按候选数在 8..16 扩展');
    assert.equal(withFlags.json.stats.stages.fineGeometry.budget, manualBudget);
    assert.equal(withFlags.json.fineGeometry.budget.expanded, manualBudget > 8);
    assert.ok(withFlags.json.fineGeometry.rows.length <= manualBudget);
    assert.ok(withFlags.json.fineGeometry.rows.length <= 16, '小模型双开关时预算上限 16');
    assert.equal(withFlags.json.stats.stages.fineGeometry.skipped, false);
    assert.equal(withFlags.json.ranking.ranked.length, withFlags.json.physical.hypotheses.length);
    assert.equal(withFlags.json.applied, 0);
    assert.equal(withFlags.json.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('--adaptive 透传 adaptive:true；--fine-geometry 附加只读 fineGeometry 且不改变排名', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const plain = runCli([...fx.cli, '--auto-targets', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(plain, fx, modelBefore, photosBefore, filesBefore);

    const adaptive = runCli([...fx.cli, '--auto-targets', '--adaptive', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(adaptive, fx, modelBefore, photosBefore, filesBefore);
    assert.equal(adaptive.json.stats.inputs.adaptive, true);
    assert.equal(adaptive.json.stats.stages.physical.adaptiveRequested, true);
    assert.equal(typeof adaptive.json.stats.stages.physical.adaptiveReported, 'boolean');
    if (adaptive.json.stats.stages.physical.adaptiveReported) {
      assert.ok(isRecord(adaptive.json.physical.stats.adaptive), 'adaptive 统计必须透传在 physical.stats.adaptive');
    } else {
      assert.ok(adaptive.json.physical.warnings.some((w) => w.code === 'adaptive-stats-missing'),
        '自适应求解未返回 stats.adaptive 时必须如实给出可读回退原因');
    }
    assert.equal(adaptive.json.ranking.decision, plain.json.ranking.decision);

    const fg = runCli([...fx.cli, '--auto-targets', '--fine-geometry', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(fg, fx, modelBefore, photosBefore, filesBefore);
    assert.ok(isRecord(fg.json.fineGeometry), '--fine-geometry 必须返回紧凑 report.fineGeometry');
    const fine = fg.json.fineGeometry;
    assert.equal(typeof fine.ok, 'boolean');
    assert.equal(typeof fine.available, 'boolean');
    assert.ok(Array.isArray(fine.errors));
    assert.ok(Array.isArray(fine.warnings));
    assert.ok(Array.isArray(fine.rows));
    assert.ok(isRecord(fine.stats));
    assert.ok(Array.isArray(fine.limitations) && fine.limitations.length > 0);
    assert.equal(fine.identityAccepted, false);
    assert.equal(fine.applied, 0);
    assert.equal(fine.budget.maxCandidates, 8);
    assert.equal(fine.budget.hypotheses, fg.json.physical.hypotheses.length);
    assert.ok(fine.rows.length <= 8, '精细几何行数不得超过 maxCandidates=8');
    const solvedIds = new Set(fg.json.physical.hypotheses.map((h) => h.id));
    for (const row of fine.rows) {
      assert.ok(solvedIds.has(row.id), '精细几何行只能引用已求解候选');
      assert.equal(typeof row.delta, 'number');
      assert.ok(Number.isFinite(row.delta));
      assert.ok(Number.isInteger(row.support) && row.support >= 0);
      assert.ok(Number.isInteger(row.regress) && row.regress >= 0);
      if (Number.isInteger(row.views)) {
        assert.ok(row.views >= 0);
      } else {
        assert.ok(Array.isArray(row.views), '精细几何行的 views 必须是整数或紧凑逐视角行数组');
        for (const view of row.views) {
          assert.equal(typeof view.verdict, 'string');
          assert.ok(Number.isFinite(view.delta));
        }
      }
    }
    assert.equal(fg.json.stats.stages.fineGeometry.ok, fine.ok);
    assert.equal(fg.json.stats.stages.fineGeometry.available, fine.available);
    if (fine.available === false) {
      assert.equal(typeof fine.ok, 'boolean', 'available:false 是模块的诚实弃权标记，必须显式保留');
      assert.ok(fg.json.warnings.some((w) => w.code === 'fine-geometry-unavailable'),
        'available:false 时必须有可读的回退标记，不能静默冒充成功');
    }
    if (fine.ok === false) {
      assert.ok(fine.errors.length > 0, 'ok:false 必须携带可读错误');
      assert.ok(fg.json.warnings.some((w) => w.stage === 'fine-geometry' && w.code === 'fine-geometry-unavailable'
        || (w.stage === 'fine-geometry' && /fine-geometry/.test(w.code))), '精细几何失败原因必须可读');
    }
    // 精细几何不提升、不改写原有物理/排名/补拍结论。
    assert.deepEqual(fg.json.physical.hypotheses, plain.json.physical.hypotheses);
    assert.deepEqual(fg.json.ranking, plain.json.ranking);
    assert.deepEqual(fg.json.retakes.suggestions, plain.json.retakes.suggestions);
    assert.deepEqual(fg.json.selection, plain.json.selection);
    assert.equal(fg.json.stats.stages.fineGeometry.skipped, false);
    assert.equal(fg.json.stats.stages.fineGeometry.budget, 8);

    // 无候选（空选）时精细几何必须明确跳过，不冒充成功。
    const tmp2 = mkTmp();
    try {
      const empty = await writeFixture(tmp2, { truthPart: '3004', baselinePart: '3004', allowSame: true });
      const emptyRes = runCli([...empty.cli, '--auto-targets', '--fine-geometry', '--pretty']);
      assert.equal(emptyRes.status, 0, emptyRes.stdout || emptyRes.stderr);
      assert.equal(emptyRes.json?.ok, true);
      const skipped = emptyRes.json.fineGeometry;
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.available, false);
      assert.equal(skipped.ok, false, '没有物理候选时不得冒充精细几何成功');
      assert.deepEqual(skipped.rows, []);
      assert.equal(skipped.reason, 'no-hypotheses');
      assert.ok(skipped.errors.some((e) => e.code === 'fine-geometry-skipped'));
      assert.equal(emptyRes.json.stats.stages.fineGeometry.skipped, true);
      assert.equal(emptyRes.json.applied, 0);
      assert.equal(emptyRes.json.identityAccepted, false);
    } finally {
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('零预算与 API 缺省：自动模式默认 24/3、零预算不试换、互斥与非布尔参数失败关闭', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);

    const zero = runCli([...fx.cli, '--auto-targets', '--max-trials', '0', '--max-retakes', '0', '--pretty']);
    commonAssertions(zero, fx, modelBefore, photosBefore, filesBefore);
    assert.deepEqual(zero.json.selection.selectedPartIds, ['target'], '零试换预算不影响几何目标定位');
    assert.equal(zero.json.stats.trialBudget, 0);
    assert.equal(zero.json.stats.retakeBudget, 0);
    assert.equal(zero.json.physical.stats.evaluated, 0, '零预算必须保持不试换');
    assert.ok(zero.json.physical.blocked.some((b) => b.code === 'trial-budget-zero'));
    assert.equal(zero.json.ranking.decision, 'insufficient');
    assert.equal(zero.json.ranking.bestId, null);
    assert.equal(zero.json.retakes.suggestions.length, 0);

    const model = JSON.parse(fs.readFileSync(fx.modelFile, 'utf8'));
    const photoSet = JSON.parse(fs.readFileSync(fx.photosFile, 'utf8'));
    const modelSha = sha256Hex(fs.readFileSync(fx.modelFile));
    const apiDefault = await reviewPartHypotheses(model, photoSet, catalog, {
      dir: fx.photosDir, maskDir: fx.masksDir, modelSha256: modelSha, autoTargets: true,
    });
    assert.equal(apiDefault.ok, true, JSON.stringify(apiDefault.errors));
    assert.equal(apiDefault.stats.trialBudget, 24, '自动模式省略 maxTrials 时默认 24');
    assert.equal(apiDefault.stats.retakeBudget, 3, '自动模式省略 maxRetakes 时默认 3');
    assert.equal(apiDefault.stats.reviewBudget, 0, '新鲜复核保持零预算');
    assert.deepEqual(apiDefault.selection.selectedPartIds, ['target']);

    const conflictPartIds = await reviewPartHypotheses(model, photoSet, catalog, {
      dir: fx.photosDir, maskDir: fx.masksDir, modelSha256: modelSha, autoTargets: true, partIds: ['target'],
    });
    assert.equal(conflictPartIds.ok, false);
    assert.ok(conflictPartIds.errors.some((e) => e.code === 'auto-targets-part-ids-conflict'));
    assert.equal(conflictPartIds.physical.stats.evaluated, 0);
    assert.equal(conflictPartIds.applied, 0);
    assert.equal(conflictPartIds.identityAccepted, false);

    const conflictAlternatives = await reviewPartHypotheses(model, photoSet, catalog, {
      dir: fx.photosDir, maskDir: fx.masksDir, modelSha256: modelSha, autoTargets: true,
      alternatives: { target: ['3004'] },
    });
    assert.equal(conflictAlternatives.ok, false);
    assert.ok(conflictAlternatives.errors.some((e) => e.code === 'auto-targets-alternatives-conflict'));

    const nonBoolean = await reviewPartHypotheses(model, photoSet, catalog, {
      dir: fx.photosDir, maskDir: fx.masksDir, modelSha256: modelSha, autoTargets: 'yes',
    });
    assert.equal(nonBoolean.ok, false);
    assert.ok(nonBoolean.errors.some((e) => e.code === 'auto-targets-invalid'));

    const nonBoolean2 = await reviewPartHypotheses(model, photoSet, catalog, {
      dir: fx.photosDir, maskDir: fx.masksDir, modelSha256: modelSha, partIds: ['target'], adaptive: 1,
    });
    assert.equal(nonBoolean2.ok, false);
    assert.ok(nonBoolean2.errors.some((e) => e.code === 'adaptive-invalid'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('字段声明：显式空 search 不可选目标并写明原因；entries:[]、部分允许与未列出保持原语义', async () => {
  const tmp = mkTmp();
  const fieldsDir = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);

    // 1) 显式列出且 search 为空 → 不可搜索，不选为目标，blocked 写明原因。
    const emptySearchFile = writeFieldConstraints(fieldsDir, fx.modelFile, 'empty-search', [
      { partId: 'target', authority: 'user-confirmed', confirmed: [], search: [] },
    ]);
    const blockedRes = runCli([...fx.cli, '--auto-targets', '--field-constraints', emptySearchFile, '--pretty']);
    commonAssertions(blockedRes, fx, modelBefore, photosBefore, filesBefore);
    assertSelectionShape(blockedRes.json.selection, fx.baseline);
    assert.deepEqual(blockedRes.json.selection.selectedPartIds, [], 'search 为空的显式声明不可作为自动目标');
    assert.ok(blockedRes.json.selection.suspects.some((s) => s.partId === 'target'), '疑点仍保留供用户查看');
    const fieldBlocked = blockedRes.json.selection.blocked.find((b) => b.code === 'field-search-empty' && b.partId === 'target');
    assert.ok(fieldBlocked, `blocked 必须写明空 search 原因：${JSON.stringify(blockedRes.json.selection.blocked)}`);
    assert.match(fieldBlocked.msg, /search|字段|不可搜索/);
    assert.deepEqual(blockedRes.json.selection.reasons, ['all-suspects-not-searchable']);
    assert.equal(blockedRes.json.stats.inputs.fieldConstraints.provided, true);
    assert.equal(blockedRes.json.physical.stats.evaluated, 0, '空 search 实例不得进入试换');
    assert.equal(blockedRes.json.stats.stages.physical.skipped, true);
    assert.equal(blockedRes.json.ranking.decision, 'insufficient');
    assert.equal(blockedRes.json.ranking.bestId, null);
    assert.ok(blockedRes.json.ranking.reasons.includes('all-suspects-not-searchable'));
    assert.equal(blockedRes.json.retakes.suggestions.length, 0);
    assert.equal(blockedRes.json.applied, 0);
    assert.equal(blockedRes.json.identityAccepted, false);

    // 2) entries: [] → 不限制任何实例，仍选 target。
    const emptyEntriesFile = writeFieldConstraints(fieldsDir, fx.modelFile, 'empty-entries', []);
    const emptyRes = runCli([...fx.cli, '--auto-targets', '--field-constraints', emptyEntriesFile, '--pretty']);
    commonAssertions(emptyRes, fx, modelBefore, photosBefore, filesBefore);
    assert.deepEqual(emptyRes.json.selection.selectedPartIds, ['target'], 'entries:[] 必须保持原语义');
    assert.ok(emptyRes.json.selection.reasons.includes('most-suspect-selected'));
    assert.equal(emptyRes.json.selection.blocked.some((b) => b.code === 'field-search-empty'), false);
    assert.ok(emptyRes.json.physical.hypotheses.length > 0);

    // 3) 部分字段允许（identity）→ 仍可作为目标（只按声明限制变化字段）。
    const identityFile = writeFieldConstraints(fieldsDir, fx.modelFile, 'identity-only', [
      { partId: 'target', authority: 'user-confirmed', confirmed: [], search: ['identity'] },
    ]);
    const identityRes = runCli([...fx.cli, '--auto-targets', '--field-constraints', identityFile, '--pretty']);
    commonAssertions(identityRes, fx, modelBefore, photosBefore, filesBefore);
    assert.deepEqual(identityRes.json.selection.selectedPartIds, ['target'], '部分字段允许（identity）仍可选为目标');
    assert.ok(identityRes.json.selection.reasons.includes('most-suspect-selected'));
    assert.equal(identityRes.json.selection.blocked.some((b) => b.code === 'field-search-empty'), false);
    assert.ok(identityRes.json.physical.hypotheses.length > 0);
    assert.ok(isRecord(identityRes.json.physical.fieldChecks));

    // 4) 未列出的实例保持原语义（只声明 landmark 为空 search，target 未列出 → 仍选 target）。
    const unlistedFile = writeFieldConstraints(fieldsDir, fx.modelFile, 'unlisted', [
      { partId: 'landmark', authority: 'user-confirmed', confirmed: [], search: [] },
    ]);
    const unlistedRes = runCli([...fx.cli, '--auto-targets', '--field-constraints', unlistedFile, '--pretty']);
    commonAssertions(unlistedRes, fx, modelBefore, photosBefore, filesBefore);
    assert.deepEqual(unlistedRes.json.selection.selectedPartIds, ['target'], '未列出的实例保持原语义');
    assert.ok(unlistedRes.json.selection.reasons.includes('most-suspect-selected'));
    assert.equal(unlistedRes.json.selection.blocked.some((b) => b.code === 'field-search-empty' && b.partId === 'target'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(fieldsDir, { recursive: true, force: true });
  }
});

test('多疑点首位不可选时选择下一合法疑点：字段空 search 与模型冻结两种', async () => {
  // 1) 最高分疑点 targetB 被字段声明标为空 search → 选下一合法 targetA。
  {
    const tmp = mkTmp();
    const fieldsDir = mkTmp();
    try {
      const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023', twoTargets: true });
      const modelBefore = fs.readFileSync(fx.modelFile);
      const photosBefore = fs.readFileSync(fx.photosFile);
      const filesBefore = fileList(tmp);
      const file = writeFieldConstraints(fieldsDir, fx.modelFile, 'top-empty', [
        { partId: 'targetB', authority: 'user-confirmed', confirmed: [], search: [] },
      ]);
      const res = runCli([...fx.cli, '--auto-targets', '--field-constraints', file, '--pretty']);
      commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
      assertSelectionShape(res.json.selection, fx.baseline);
      assert.equal(res.json.selection.suspects[0].partId, 'targetB', '最高分疑点仍保留在 suspects 名单');
      assert.deepEqual(res.json.selection.selectedPartIds, ['targetA'], '首位不可搜索时必须选择下一合法疑点');
      assert.ok(res.json.selection.blocked.some((b) => b.code === 'field-search-empty' && b.partId === 'targetB'));
      assert.ok(res.json.selection.reasons.includes('most-suspect-selected'));
      assert.ok(res.json.selection.reasons.includes('other-suspects-retained'));
      assert.ok(res.json.physical.hypotheses.length > 0);
      assert.ok(res.json.physical.stats.evaluated > 0);
      for (const h of res.json.physical.hypotheses) {
        for (const c of h.changes) assert.equal(c.partId, 'targetA', '只能改动选中的下一合法疑点');
      }
      assert.equal(res.json.ranking.ranked.length, res.json.physical.hypotheses.length);
      assert.equal(res.json.applied, 0);
      assert.equal(res.json.identityAccepted, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(fieldsDir, { recursive: true, force: true });
    }
  }
  // 2) 最高分疑点 targetB 被模型冻结 → 选下一合法 targetA。
  {
    const tmp = mkTmp();
    try {
      const fx = await writeFixture(tmp, {
        truthPart: '3004', baselinePart: '3023', twoTargets: true, frozenIds: ['targetB'],
      });
      const modelBefore = fs.readFileSync(fx.modelFile);
      const photosBefore = fs.readFileSync(fx.photosFile);
      const filesBefore = fileList(tmp);
      const res = runCli([...fx.cli, '--auto-targets', '--pretty']);
      commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
      assertSelectionShape(res.json.selection, fx.baseline);
      assert.equal(res.json.selection.suspects[0].partId, 'targetB', '冻结的最高分疑点仍保留在 suspects 名单');
      assert.deepEqual(res.json.selection.selectedPartIds, ['targetA'], '首位被冻结时必须选择下一合法疑点');
      const lockBlocked = res.json.selection.blocked.find((b) => b.code === 'target-locked' && b.partId === 'targetB');
      assert.ok(lockBlocked, '冻结疑点必须写入 blocked');
      assert.match(lockBlocked.msg, /frozen|冻结/);
      assert.ok(res.json.selection.reasons.includes('most-suspect-selected'));
      assert.ok(res.json.selection.reasons.includes('other-suspects-retained'));
      assert.ok(res.json.physical.hypotheses.length > 0);
      for (const h of res.json.physical.hypotheses) {
        for (const c of h.changes) assert.equal(c.partId, 'targetA');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('pickReviewTargets：完整名单先选可用最高分再截断，已选目标保留在报告名单且写明截断', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    partId: `p${String(i).padStart(2, '0')}`, score: 1000 - i, views: 3, reasons: ['photo-foreground-extra', 'multi-view-consistent'],
  }));
  const locks = new Map(rows.slice(0, 32).map((r) => [r.partId, 'locked for test']));
  const pick = pickReviewTargets(rows, { locks, maxSuspects: 32, maxBlocked: 32 });
  assert.deepEqual(pick.selectedPartIds, ['p32'], '前 32 全锁时不得假称无可选，必须选到后面最高分合法疑点');
  assert.equal(pick.totalSuspects, 40);
  assert.equal(pick.reportedCount, 32);
  assert.equal(pick.reportedSuspects.length, 32, '不得扩大报告');
  assert.equal(pick.reportedSuspects[0].partId, 'p00');
  assert.equal(pick.reportedSuspects[31].partId, 'p32', '已选目标必须出现在报告名单（用最后一个名额补入）');
  assert.equal(pick.reportedSuspects.some((r) => r.partId === 'p31'), false, '只挤掉第 32 名不可选疑点');
  assert.equal(pick.selectedPulledIn, true);
  assert.equal(pick.truncated, true);
  assert.equal(pick.lockedCount, 32);
  assert.equal(pick.blocked.length, 32);
  assert.ok(pick.blocked.every((b) => b.code === 'target-locked'));
  assert.equal(pick.blockedOmitted, 0);

  const nonSearchable = new Map([['p00', 'search 为空']]);
  const pick2 = pickReviewTargets(rows.slice(0, 3), { nonSearchable, maxSuspects: 32, maxBlocked: 32 });
  assert.deepEqual(pick2.selectedPartIds, ['p01'], '空 search 首位同样跳到下一合法疑点');
  assert.equal(pick2.nonSearchableCount, 1);
  assert.equal(pick2.lockedCount, 0);
  assert.equal(pick2.blocked[0].code, 'field-search-empty');
  assert.equal(pick2.blocked[0].partId, 'p00');
  assert.equal(pick2.truncated, false);
  assert.equal(pick2.selectedPulledIn, false);

  const pick3 = pickReviewTargets(rows.slice(0, 3), {
    locks: new Map([['p00', 'x'], ['p01', 'y']]),
    nonSearchable: new Map([['p02', 'search 为空']]),
  });
  assert.deepEqual(pick3.selectedPartIds, []);
  assert.equal(pick3.lockedCount, 2);
  assert.equal(pick3.nonSearchableCount, 1);
  assert.equal(pick3.reportedSuspects.length, 3);

  const pick4 = pickReviewTargets(rows, { maxSuspects: 32 });
  assert.deepEqual(pick4.selectedPartIds, ['p00']);
  assert.equal(pick4.selectedPulledIn, false);
  assert.deepEqual(pick4.reportedSuspects, rows.slice(0, 32));
  assert.equal(pick4.truncated, true);
  assert.equal(pick4.blocked.length, 0);

  const manyBlocked = pickReviewTargets(rows, {
    locks: new Map(rows.map((r) => [r.partId, 'locked'])),
    maxSuspects: 32,
    maxBlocked: 32,
  });
  assert.deepEqual(manyBlocked.selectedPartIds, []);
  assert.equal(manyBlocked.blocked.length, 32);
  assert.equal(manyBlocked.blockedOmitted, 8);
  assert.equal(manyBlocked.truncated, true);
});

test('精细几何预算助手：仅小模型+≤12视角+adaptive+fine 时按候选数在 8..16 扩展', () => {
  const hyps = (n) => Array.from({ length: n }, (_, i) => ({ id: `H${i}` }));
  const ctx = (n) => Array.from({ length: n }, () => ({}));
  const model = (n) => ({ parts: Array.from({ length: n }, () => ({})) });
  const both = { adaptive: true, fineGeometry: true };
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(11), both), 11, '8..16 之间按候选数扩展');
  assert.equal(fineGeometryCandidateBudget(model(16), ctx(12), hyps(11), both), 11, '实例=16、视角=12 仍在边界内');
  assert.equal(fineGeometryCandidateBudget(model(17), ctx(7), hyps(11), both), 8, '>16 实例回退 8');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(13), hyps(11), both), 8, '>12 视角回退 8');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(11), { adaptive: false, fineGeometry: true }), 8, '未开自适应保持 8');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(11), { adaptive: true, fineGeometry: false }), 8, '未开精细保持 8');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(0), both), 8, '无候选保持 8');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(5), both), 8, '不足 8 个候选仍为 8');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(16), both), 16, '16 个候选取 16');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(20), both), 16, '>16 候选时预算上限 16（不预切，交模块截断）');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(11), {}), 8, '缺省 8');
  assert.equal(fineGeometryCandidateBudget(model(3), ctx(7), hyps(11), { adaptive: true, fineGeometry: 'yes' }), 8, '只认严格 === true');
});

test('精细几何预算扩展：小模型 adaptive+fine 上 9..16 候选 rows 完整且 available=true（未开自适应仍 8）', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023', includeFine: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);

    // 双开关 + 预算 12：3 实例、7 个已登记视角、实际 12 个物理合法候选（在 9..16 之间）
    // → 预算按候选数扩展为 12，精细 rows 完整且 available=true。
    const both = runCli([...fx.cli, '--auto-targets', '--adaptive', '--fine-geometry', '--max-trials', '12', '--max-retakes', '3', '--pretty']);
    commonAssertions(both, fx, modelBefore, photosBefore, filesBefore);
    const hypCount = both.json.physical.hypotheses.length;
    assert.ok(hypCount >= 9 && hypCount <= 16, `本用例需要 9..16 个物理合法候选，实际 ${hypCount}`);
    const expectedBudget = Math.min(16, Math.max(8, hypCount));
    assert.equal(expectedBudget, hypCount);
    const fineBoth = both.json.fineGeometry;
    // 先钉死数据前置：若已分发数据缺了候选零件/子件的 DAT，精细几何会如实 skipped（available=false、
    // rows 少于候选数）。那是数据缺件，不是预算扩展失效；在这里先把真实原因报出来。
    assert.deepEqual(fineBoth.stats.candidatesSkipped, [],
      `精细候选几何应全部可用；缺 DAT 时被跳过的候选：${JSON.stringify(fineBoth.stats.candidatesSkipped)}`);
    assert.equal(fineBoth.budget.maxCandidates, expectedBudget, '预算应按候选数在 8..16 扩展');
    assert.equal(fineBoth.budget.hypotheses, hypCount);
    assert.equal(fineBoth.budget.expanded, true);
    assert.equal(both.json.stats.stages.fineGeometry.budget, expectedBudget, 'stats.stages 必须透传同一预算');
    assert.equal(both.json.stats.stages.fineGeometry.expanded, true);
    assert.equal(both.json.stats.stages.fineGeometry.candidates, hypCount);
    assert.equal(fineBoth.ok, true);
    assert.equal(fineBoth.available, true, '预算覆盖全部候选后精细几何必须可用');
    assert.equal(both.json.stats.stages.fineGeometry.available, true);
    assert.equal(fineBoth.rows.length, hypCount, '精细 rows 必须完整覆盖全部物理候选');
    assert.equal(both.json.stats.stages.fineGeometry.rows, hypCount);
    assert.equal(fineBoth.stats.maxCandidates, expectedBudget, '模块回报预算必须与请求一致');
    assert.equal(fineBoth.stats.truncated, false);
    assert.equal(fineBoth.stats.candidates, hypCount);
    assert.deepEqual(fineBoth.rows.map((r) => r.id).sort(), both.json.physical.hypotheses.map((h) => h.id).sort());
    assert.ok(!both.json.warnings.some((w) => w.stage === 'fine-geometry' && w.code === 'candidates-truncated'), '预算内不得报候选截断');
    assert.ok(!both.json.warnings.some((w) => w.code === 'fine-geometry-unavailable'));
    assert.equal(both.json.identityAccepted, false);
    assert.equal(both.json.applied, 0);

    // 对照：同一自适应预算但不带 fineGeometry 的物理候选与排名完全一致（精细几何不提升/不改写排名）。
    const adaptiveOnly = runCli([...fx.cli, '--auto-targets', '--adaptive', '--max-trials', '12', '--max-retakes', '3', '--pretty']);
    commonAssertions(adaptiveOnly, fx, modelBefore, photosBefore, filesBefore);
    assert.deepEqual(both.json.ranking, adaptiveOnly.json.ranking, '精细几何不得改变原排名');
    assert.deepEqual(both.json.physical.hypotheses, adaptiveOnly.json.physical.hypotheses);
    assert.equal('fineGeometry' in adaptiveOnly.json, false);

    // 超过扩展上限（候选 >16）：预算封顶 16，仍把全部候选原样传给模块，截断如实保留为 available:false，不改排名。
    const capped = runCli([...fx.cli, '--auto-targets', '--adaptive', '--fine-geometry', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(capped, fx, modelBefore, photosBefore, filesBefore);
    const cappedHyp = capped.json.physical.hypotheses.length;
    assert.ok(cappedHyp > 16, `本用例需要 >16 个物理合法候选，实际 ${cappedHyp}`);
    const cappedFine = capped.json.fineGeometry;
    assert.equal(cappedFine.budget.maxCandidates, 16, '超过扩展上限时预算封顶 16');
    assert.equal(cappedFine.budget.hypotheses, cappedHyp);
    assert.equal(cappedFine.budget.expanded, true);
    assert.equal(capped.json.stats.stages.fineGeometry.budget, 16);
    assert.equal(capped.json.stats.stages.fineGeometry.expanded, true);
    assert.equal(capped.json.stats.stages.fineGeometry.candidates, cappedHyp);
    assert.deepEqual(cappedFine.stats.candidatesSkipped, [],
      `精细候选几何应全部可用；缺 DAT 时被跳过的候选：${JSON.stringify(cappedFine.stats.candidatesSkipped)}`);
    assert.equal(capped.json.stats.stages.fineGeometry.rows, 16);
    assert.equal(cappedFine.rows.length, 16, '精细 rows 受预算 16 限制');
    assert.equal(cappedFine.available, false, '超出精细预算必须如实不可用，不得冒充成功');
    assert.equal(capped.json.stats.stages.fineGeometry.available, false);
    assert.equal(cappedFine.stats.candidates, cappedHyp, '必须把全部候选传给模块（不得预切掩盖截断）');
    assert.equal(cappedFine.stats.truncated, true);
    assert.equal(cappedFine.stats.truncatedCount, cappedHyp - 16);
    assert.equal(cappedFine.stats.maxCandidates, 16);
    assert.ok(capped.json.warnings.some((w) => w.code === 'fine-geometry-unavailable'), '不可用原因必须可读');
    assert.ok(capped.json.warnings.some((w) => w.stage === 'fine-geometry' && w.code === 'candidates-truncated'), '截断原因可读');
    const adaptiveOnly24 = runCli([...fx.cli, '--auto-targets', '--adaptive', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(adaptiveOnly24, fx, modelBefore, photosBefore, filesBefore);
    assert.deepEqual(capped.json.ranking, adaptiveOnly24.json.ranking, '超预算时精细几何也不得提高排名或修改物理闸门');
    assert.deepEqual(capped.json.physical.hypotheses, adaptiveOnly24.json.physical.hypotheses);
    assert.equal(capped.json.ranking.bestId, adaptiveOnly24.json.ranking.bestId);

    // 未开自适应：即使小模型 + 11 个候选，预算仍为默认 8，超预算如实 available:false（普通默认 8 不变）。
    const fineOnly = runCli([...fx.cli, '--auto-targets', '--fine-geometry', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(fineOnly, fx, modelBefore, photosBefore, filesBefore);
    const fineOnlyBudget = fineOnly.json.fineGeometry.budget;
    assert.equal(fineOnlyBudget.maxCandidates, 8, '未开 --adaptive 时精细预算保持默认 8');
    assert.equal(fineOnlyBudget.expanded, false);
    assert.equal(fineOnly.json.stats.stages.fineGeometry.budget, 8);
    assert.equal(fineOnly.json.stats.stages.fineGeometry.expanded, false);
    const fineOnlyHyp = fineOnly.json.physical.hypotheses.length;
    assert.ok(fineOnlyHyp > 8, `本用例需要未开自适应也有 >8 个候选，实际 ${fineOnlyHyp}`);
    assert.deepEqual(fineOnly.json.fineGeometry.stats.candidatesSkipped, [],
      `精细候选几何应全部可用；缺 DAT 时被跳过的候选：${JSON.stringify(fineOnly.json.fineGeometry.stats.candidatesSkipped)}`);
    assert.equal(fineOnly.json.fineGeometry.rows.length, Math.min(8, fineOnlyHyp));
    assert.equal(fineOnly.json.fineGeometry.available, false, '超出默认 8 预算必须如实不可用');
    assert.equal(fineOnly.json.fineGeometry.stats.truncated, true);
    assert.equal(fineOnly.json.fineGeometry.stats.candidates, fineOnlyHyp);
    assert.ok(fineOnly.json.warnings.some((w) => w.code === 'fine-geometry-unavailable'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('精细几何预算边界：已登记视角 >12 时 adaptive+fine 仍固定 8 并如实截断', async () => {
  const tmp = mkTmp();
  try {
    const manyViews = [
      ...VIEWS,
      { id: 'az45', az: 45, el: 0 },
      { id: 'az135', az: 135, el: 0 },
      { id: 'az225', az: 225, el: 0 },
      { id: 'az315', az: 315, el: 0 },
      { id: 'az45-up', az: 45, el: 35 },
      { id: 'az135-up', az: 135, el: 35 },
      { id: 'az225-up', az: 225, el: 35 },
      { id: 'az315-up', az: 315, el: 35 },
    ];
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023', views: manyViews, includeFine: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...fx.cli, '--auto-targets', '--adaptive', '--fine-geometry', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assert.ok(res.json.context.summary.contexts > 12, `本用例需要 >12 个已登记视角，实际 ${res.json.context.summary.contexts}`);
    assert.ok(res.json.physical.hypotheses.length > 8, '本用例需要 >8 个物理合法候选');
    assert.equal(res.json.fineGeometry.budget.maxCandidates, 8, '视角 >12 时不得扩展预算');
    assert.equal(res.json.fineGeometry.budget.expanded, false);
    assert.equal(res.json.stats.stages.fineGeometry.budget, 8);
    // 数据前置：缺 DAT 的候选会被如实跳过（candidatesSkipped），导致 rows 不足 8 行；
    // 先钉死数据完整，再断言预算截断行为。
    assert.deepEqual(res.json.fineGeometry.stats.candidatesSkipped, [],
      `精细候选几何应全部可用；缺 DAT 时被跳过的候选：${JSON.stringify(res.json.fineGeometry.stats.candidatesSkipped)}`);
    assert.equal(res.json.fineGeometry.rows.length, 8, '只保留预算内前 8 行');
    assert.equal(res.json.fineGeometry.available, false, '超预算必须如实不可用，不得冒充成功');
    assert.equal(res.json.fineGeometry.stats.truncated, true);
    assert.ok(res.json.warnings.some((w) => w.code === 'fine-geometry-unavailable'));
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('斜坡 3298 误装为 3004：现有阈值下如实弃权（仅单视角可见且缺失区域邻接多实例）', async () => {
  const tmp = mkTmp();
  try {
    const buildSlope = (bPart) => {
      const b = createBuilder({ catalog, meta: { name: 'phase42-slopeB', front: '+z' } });
      b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
      b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
      b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
      b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
      b.add(bPart, 4, { id: 'postB', on: 'deck', stud: 24, step: 2 });
      return b.model();
    };
    const truth = buildSlope('3298');
    const baseline = buildSlope('3004');
    assert.equal(validate(truth, catalog, STRICT_OPTS).ok, true, 'truth slope model must be legal');
    assert.equal(validate(baseline, catalog, STRICT_OPTS).ok, true, 'baseline model must be legal');
    const photosDir = path.join(tmp, 'photos');
    const masksDir = path.join(tmp, 'masks');
    fs.mkdirSync(photosDir, { recursive: true });
    fs.mkdirSync(masksDir, { recursive: true });
    const manifest = [];
    for (const view of VIEWS) manifest.push(await writeView(photosDir, masksDir, truth, view, 'postB'));
    const modelFile = path.join(tmp, 'model.brick.json');
    const photosFile = path.join(tmp, 'photos.json');
    writeJson(modelFile, baseline);
    writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
    const fx = { modelFile, photosFile, photosDir, masksDir, baseline };
    const cli = ['review-part-hypotheses', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir];
    const modelBefore = fs.readFileSync(modelFile);
    const photosBefore = fs.readFileSync(photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...cli, '--auto-targets', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assertSelectionShape(res.json.selection, baseline);
    // 8 张声明视角中 back/left 与 front/right 字节相同（duplicate-sha256 跳过），实际 6 个已登记视角。
    assert.equal(res.json.context.summary.contexts, 6, '实际只有 6 个已登记视角');
    assert.deepEqual(res.json.selection.selectedPartIds, [], '现有阈值下不定位 3298 斜坡');
    assert.deepEqual(res.json.selection.suspects, [], '没有满足≥ 2 独立方向的疑点');
    assert.deepEqual(res.json.selection.reasons, ['no-suspects']);
    assert.equal(res.json.selection.stats.usableViews, 6);
    assert.equal(res.json.selection.stats.independenceGroups, 6);
    assert.equal(res.json.selection.stats.ambiguousPixels, 1522, '唯一有差异的 left-up 视角产生 1522px 缺失前景');
    assert.equal(res.json.selection.stats.tiedPixels, 0);
    assert.equal(res.json.selection.stats.noisePixels, 0);
    const amb = res.json.selection.blocked.find((b) => b.code === 'ambiguous-foreground-boundary');
    assert.ok(amb, '必须保留歧义边界记录');
    assert.equal(amb.components, 1);
    assert.equal(amb.pixels, 1522);
    assert.equal(amb.multi, 1, '该缺失块同时邻接 postB 与 deck，不猜测多归属');
    assert.equal(amb.tie, 0);
    assert.equal(amb.weak, 0);
    assert.equal(res.json.physical.stats.evaluated, 0, '未达门槛不进入物理试换');
    assert.equal(res.json.ranking.decision, 'insufficient');
    assert.equal(res.json.ranking.bestId, null);
    assert.equal(res.json.retakes.suggestions.length, 0);
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
