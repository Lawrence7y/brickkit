/**
 * Phase 45 C — real CLI acceptance for review-structure.
 *
 * Every assertion drives cli/brickkit.mjs via child_process.  Fixtures use the
 * production builder and production projection; no answer is hard-coded.  When
 * A/B modules are absent the suite verifies fail-closed behavior; when they are
 * present it additionally verifies the real orchestration and replay semantics.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createBuilder } from '../src/core/builder.js';
import { runPartReview } from '../src/core/photos/review-runner.js';
import { REGISTER_PAD } from '../src/core/photos/register-views.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { solveStructure } from '../src/core/repair/structure-search.js';
import { buildFixture } from '../tools/bench-corrections.mjs';
import { mergeCatalogParts, recompute } from '../src/core/core.js';
import { createBaselineProjectionFrame, projectVisibleOwners } from '../src/core/repair/visibility.js';
import {
  checkOptions, validateStageEnvelope, validateHypotheses, validateRanking, scanTruncated, safeStatsSummary, summarizeSolverStats,
} from '../src/core/repair/review-structure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-structure/1';
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const hasAB = fs.existsSync(path.join(ROOT, 'src/core/photos/structure-evidence.js'))
  && fs.existsSync(path.join(ROOT, 'src/core/repair/structure-search.js'));

function structureBaseModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase45-c-structure', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3005', 4, { id: 'x0', on: 'deck', stud: 0, step: 2 });
  b.add('3005', 4, { id: 'x1', on: 'deck', stud: 1, step: 2 });
  b.add('3005', 4, { id: 'x2', on: 'deck', stud: 2, step: 2 });
  b.add('3004', 1, { id: 's1', on: 'deck', stud: 8, step: 2 });
  return b.model();
}

async function freshStructureReview(model) {
  const review = await runPartReview(model, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  assert.equal(review.ok, true, `fresh review failed: ${JSON.stringify(review.errors)}`);
  return review;
}

const modelDigest = (model) => sha256Hex(Buffer.from(JSON.stringify(model)));

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function fileFingerprint(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      rows.push(`${path.relative(dir, full)}:${sha256Hex(fs.readFileSync(full))}`);
    }
  };
  walk(dir);
  return rows.sort();
}

async function writeFixture(tmp) {
  const model = buildFixture('single', 1);
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(photosDir, 'masks');
  fs.mkdirSync(masksDir, { recursive: true });
  const size = 224;
  const manifest = [];
  for (const view of [
    { id: 'front', az: 0 }, { id: 'right', az: 90 },
    { id: 'back', az: 180 }, { id: 'left', az: 270 },
  ]) {
    const raster = projectVisibleOwners(model, catalog, { az: view.az, el: 0, w: size, h: size, pad: 0.08 });
    assert.ok(raster.ids.length > 0, `synthetic view ${view.id} must contain real parts`);
    const rawPhoto = Buffer.alloc(size * size * 4);
    const rawMask = Buffer.alloc(size * size * 4);
    const tone = view.az === 0 ? [196, 32, 32] : view.az === 90 ? [32, 96, 196]
      : view.az === 180 ? [196, 160, 32] : [32, 196, 96];
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      const rgb = on ? tone : [245, 245, 245];
      rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
      const maskValue = on ? 255 : 0;
      rawMask[i * 4] = maskValue; rawMask[i * 4 + 1] = maskValue; rawMask[i * 4 + 2] = maskValue; rawMask[i * 4 + 3] = 255;
    }
    const photo = await sharp(rawPhoto, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(photosDir, `${view.id}.png`), photo);
    fs.writeFileSync(path.join(masksDir, `${view.id}.png`), mask);
    manifest.push({
      id: view.id, file: `${view.id}.png`, kind: 'exterior', azimuth: view.az, elevation: 0,
      width: size, height: size, sha256: sha256Hex(photo),
      foregroundMask: {
        file: `masks/${view.id}.png`, photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask), method: 'synthetic projection', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return { model, modelFile, photosFile, photosDir };
}

function forbiddenKeys(value, bad = [], depth = 0) {
  if (value === null || depth > 12) return bad;
  const forbidden = new Set([
    'frame', 'frames', 'registration', 'contexts', 'buffer', 'raw', 'bytes',
    'mask', 'file', 'path', 'dir', 'photoFile', 'photoSha256', 'rgba',
  ]);
  if (Array.isArray(value)) {
    for (const item of value) forbiddenKeys(item, bad, depth + 1);
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (forbidden.has(key) && (Array.isArray(item) || isRecord(item) || typeof item === 'string')) bad.push(key);
      forbiddenKeys(item, bad, depth + 1);
    }
  }
  return bad;
}

let tmp;
let fixture;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase45-c-'));
  fixture = await writeFixture(tmp);
});

after(() => {
  if (tmp && fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
});

test('review-structure 帮助与顶层 help 准确，且没有 --apply', () => {
  const help = runCli(['review-structure', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.json?.format, FORMAT);
  assert.equal(help.json?.ok, true);
  assert.equal(help.json?.command, 'review-structure');
  assert.match(help.json?.usage || '', /review-structure <model\.brick\.json> --photos <photos\.json> --dir <照片根目录>/);
  for (const key of ['--max-trials', '--mode', '--part-numbers', '--pretty']) {
    assert.ok(help.json?.args?.[key], `help must disclose ${key}`);
  }
  assert.match(help.json?.args?.['--mode'] || '', /auto\|add\|remove\|rebuild/);
  assert.equal(help.json?.docs, 'docs/review-structure.md');
  assert.equal(help.json?.applied, 0);
  assert.equal(help.json?.identityAccepted, false);
  assert.ok(!/--apply/.test(help.json?.usage || ''));

  const top = runCli(['help']);
  assert.equal(top.status, 0);
  assert.match(top.stdout, /review-structure <model\.brick\.json>/);
});

test('review-structure 用法错误失败关闭，不进入新鲜现场', () => {
  const cases = [
    [['review-structure'], '只接受一个非空模型位置参数'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--field-constraints', '{}'], 'field-constraints'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--auto-targets'], '不是 review-structure 的受支持参数'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '-o', 'out.json'], '不是 review-structure 的受支持参数'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--observations', '{}'], '不是 review-structure 的受支持参数'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--photos', fixture.photosFile], '只能提供一次'],
    [['review-structure', fixture.modelFile, '--photos', '', '--dir', fixture.photosDir], '缺少参数或值为空'],
    [['review-structure', fixture.modelFile, '--photos=', '--dir', fixture.photosDir], '的值不能为空'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--part-numbers', '3005,,3004'], '空段不被忽略'],
    [['review-structure', fixture.modelFile, 'extra.brick.json', '--photos', fixture.photosFile, '--dir', fixture.photosDir], '只接受一个非空模型位置参数'],
    [['review-structure', fixture.modelFile], '缺少 --photos'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile], '缺少 --dir'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--max-trials', 'abc'], '--max-trials'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--max-trials', '101'], '--max-trials'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--mode', 'bogus'], '--mode'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--part-numbers', '3005,!!'], '--part-numbers'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir, '--apply'], '未知参数'],
  ];
  for (const [args, needle] of cases) {
    const res = runCli(args);
    assert.equal(res.status, 2, `${args.join(' ')} -> ${res.stdout}`);
    assert.equal(res.json?.ok, false);
    assert.match(res.json?.error || '', new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('review-structure 输入错误返回结构化失败，不制造候选', () => {
  const badJson = path.join(tmp, 'bad.json');
  fs.writeFileSync(badJson, '{not json', 'utf8');
  const cases = [
    [['review-structure', path.join(tmp, 'missing.json'), '--photos', fixture.photosFile, '--dir', fixture.photosDir], 'input-model-missing'],
    [['review-structure', fixture.modelFile, '--photos', path.join(tmp, 'missing.json'), '--dir', fixture.photosDir], 'input-photos-missing'],
    [['review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', path.join(tmp, 'missing-dir')], 'input-dir-invalid'],
    [['review-structure', fixture.modelFile, '--photos', badJson, '--dir', fixture.photosDir], 'input-json-invalid'],
  ];
  for (const [args, code] of cases) {
    const res = runCli(args);
    assert.equal(res.status, 1, `${args.join(' ')} -> ${res.stdout}`);
    assert.equal(res.json?.format, FORMAT);
    assert.equal(res.json?.ok, false);
    assert.ok(res.json.errors.some((row) => row.code === code), `${code} missing in ${res.stdout}`);
    assert.deepEqual(res.json.hypotheses, []);
    assert.equal(res.json.ranking.bestId, null);
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
  }
});

test('零预算只报告弃权，--part-numbers 披露范围，输入文件不变', () => {
  const before = fileFingerprint(tmp);
  const res = runCli([
    'review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir,
    '--max-trials', '0', '--part-numbers', '3005,3004', '--pretty',
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.json?.format, FORMAT);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json.stats.trialBudget, 0);
  assert.equal(res.json.stats.inputs.partNumbers.provided, true);
  assert.deepEqual(res.json.stats.inputs.partNumbers.values, ['3005', '3004']);
  assert.equal(res.json.stats.inputs.partNumbers.disclosedScope, 'explicit-part-numbers');
  assert.equal(res.json.stats.stages.solver.reason, 'zero-budget');
  assert.deepEqual(res.json.hypotheses, []);
  assert.deepEqual(res.json.hints, { anchors: [], removeIds: [], groups: [] });
  assert.equal(res.json.ranking.decision, 'insufficient');
  assert.equal(res.json.ranking.bestId, null);
  assert.ok(res.json.ranking.reasons.includes('zero-budget'));
  assert.equal(res.json.applied, 0);
  assert.equal(res.json.identityAccepted, false);
  assert.deepEqual(forbiddenKeys(res.json), [], 'zero-budget report must not contain sensitive keys');
  assert.ok(!res.stdout.includes(tmp), 'report must not contain absolute temp paths');
  assert.deepEqual(fileFingerprint(tmp), before);
});

test('未知件号在新鲜现场之前被拒绝', () => {
  const res = runCli([
    'review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir,
    '--max-trials', '0', '--part-numbers', 'not-a-catalog-part',
  ]);
  assert.equal(res.status, 1, res.stdout);
  assert.equal(res.json?.ok, false);
  assert.ok(res.json.errors.some((row) => row.code === 'part-numbers-unknown'));
  assert.equal(res.json.ranking.bestId, null);
});

test('A/B 缺失时失败关闭；存在时执行真实整合与可回放校验', () => {
  const before = fileFingerprint(tmp);
  const res = runCli([
    'review-structure', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photosDir,
    '--max-trials', '4',
  ]);
  if (!hasAB) {
    assert.equal(res.status, 1, res.stdout);
    assert.equal(res.json?.ok, false);
    assert.ok(res.json.errors.some((row) => /module-unavailable|review-structure-failed/.test(row.code)), res.stdout);
    assert.equal(res.json.ranking.bestId, null);
    assert.equal(res.json.ranking.decision, 'insufficient');
    return;
  }
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.format, FORMAT);
  assert.deepEqual(Object.keys(res.json.hints).sort(), ['anchors', 'groups', 'removeIds']);
  assert.ok(Array.isArray(res.json.hypotheses));
  assert.ok(['review-candidate', 'ambiguous', 'insufficient', 'keep'].includes(res.json.ranking.decision));
  assert.equal(typeof res.json.stats.truncated, 'boolean');
  if (res.json.stats.truncated) {
    assert.equal(res.json.ranking.bestId, null);
    assert.notEqual(res.json.ranking.decision, 'review-candidate');
  }
  const ids = new Set(fixture.model.parts.map((part) => part.id));
  for (const hypothesis of res.json.hypotheses) {
    assert.equal(typeof hypothesis.id, 'string');
    assert.ok(['add', 'remove', 'rebuild'].includes(hypothesis.kind));
    assert.ok(hypothesis.removeIds.every((id) => ids.has(id)));
    assert.ok(hypothesis.addParts.every((part) => isRecord(part) && Object.prototype.hasOwnProperty.call(catalog.parts, part.part)));
    const replay = JSON.parse(JSON.stringify(fixture.model));
    const removed = new Set(hypothesis.removeIds);
    replay.parts = replay.parts.filter((part) => !removed.has(part.id)).concat(hypothesis.addParts.map((part) => ({ ...part })));
    const recomputed = recompute(replay, catalog);
    assert.ok(Array.isArray(recomputed?.parts), 'candidate replay must remain a recomputable model');
  }
  const bad = forbiddenKeys(res.json);
  assert.deepEqual(bad, [], `sensitive keys leaked: ${[...new Set(bad)].join(',')}`);
  assert.ok(!res.stdout.includes(tmp), 'report must not contain absolute temp paths');
  assert.equal(res.json.applied, 0);
  assert.equal(res.json.identityAccepted, false);
  assert.deepEqual(fileFingerprint(tmp), before);
});

test('API 未支持参数显式拒绝，不静默丢弃字段锁/观测', () => {
  const checked = checkOptions({ parts: [] }, { photos: [] }, { parts: {} }, { fieldConstraints: {} });
  assert.equal(checked.opts, null);
  assert.ok(checked.errors.some((row) => row.code === 'field-constraints-unsupported'));
  assert.ok(checked.errors.some((row) => row.code === 'dir-missing'));
  const observations = checkOptions({ parts: [] }, { photos: [] }, { parts: {} }, { observations: [] });
  assert.ok(observations.errors.some((row) => row.code === 'observations-unsupported'));
});

test('阶段协议反例：ok:false、非法 issue、敏感帧与独立去重', () => {
  const base = (over = {}) => ({
    ok: true, errors: [], warnings: [], stats: { truncated: false }, applied: 0, identityAccepted: false, ...over,
  });
  const sinks = () => ({ errors: [], warnings: [], errorSeen: new Set(), warningSeen: new Set() });

  const failed = sinks();
  const failedCheck = validateStageEnvelope(base({ ok: false }), 'solver', failed);
  assert.equal(failedCheck.ok, false);
  assert.ok(failed.errors.some((row) => row.code === 'stage-failed'));

  const malformed = sinks();
  const malformedCheck = validateStageEnvelope(base({ errors: [{ code: 7, msg: 'bad' }] }), 'solver', malformed);
  assert.equal(malformedCheck.protocolOk, false);
  assert.ok(malformed.errors.some((row) => row.code === 'protocol-issue-invalid'));

  const sensitive = sinks();
  const sensitiveCheck = validateStageEnvelope(base({ stats: { truncated: false, frames: [Buffer.from([1])] } }), 'ranking', sensitive);
  assert.equal(sensitiveCheck.ok, false);
  assert.ok(sensitive.errors.some((row) => row.code === 'protocol-sensitive-field-rejected'));

  const shared = sinks();
  validateStageEnvelope(base({ warnings: [{ code: 'same', msg: 'same' }] }), 'evidence', shared);
  validateStageEnvelope(base({ errors: [{ code: 'same', msg: 'same' }] }), 'solver', shared);
  assert.ok(shared.warnings.some((row) => row.code === 'same' && row.stage === 'evidence'));
  assert.ok(shared.errors.some((row) => row.code === 'same' && row.stage === 'solver'));
});

test('候选协议反例：kind/ID/mode/partNumbers/预算与完整零件', () => {
  const modelIds = ['base', 'old'];
  const cat = { parts: { 3005: {}, 3004: {} } };
  const part = (id, partId = '3005') => ({ id, part: partId, color: 4, at: [0, 0, 0] });
  const run = (list, opts = {}) => {
    const errors = [];
    const result = validateHypotheses(list, { modelIds, catalog: cat, maxTrials: 4, errors, ...opts });
    return { result, errors };
  };

  let out = run([{ id: 'h1', kind: 'add', removeIds: ['old'], addParts: [part('new1')] }]);
  assert.ok(out.errors.some((row) => row.code === 'hypothesis-kind-mismatch'));
  out = run([{ id: 'h1', kind: 'add', removeIds: [], addParts: [part('new1')] }], { mode: 'remove' });
  assert.ok(out.errors.some((row) => row.code === 'hypothesis-mode-mismatch'));
  out = run([{ id: 'h1', kind: 'rebuild', removeIds: ['old', 'old'], addParts: [part('new1')] }]);
  assert.ok(out.errors.some((row) => row.code === 'remove-id-duplicate'));
  out = run([{ id: 'h1', kind: 'add', removeIds: [], addParts: [part('new1')] }], { partNumbers: ['3004'] });
  assert.ok(out.errors.some((row) => row.code === 'hypothesis-part-malformed'));
  out = run([1, 2, 3, 4, 5].map((n) => ({ id: `h${n}`, kind: 'remove', removeIds: ['old'], addParts: [] })), { maxTrials: 4 });
  assert.ok(out.errors.some((row) => row.code === 'hypothesis-budget-exceeded'));
  out = run([{ id: 'h1', kind: 'add', removeIds: [], addParts: [{ id: 'new1', part: '3005', at: [0, 0, 0] }] }]);
  assert.ok(out.errors.some((row) => row.code === 'hypothesis-part-malformed'));
  out = run([{ id: 'h1', kind: 'add', removeIds: [], addParts: [part('new1', '3004')] }], { partNumbers: ['3004'] });
  assert.equal(out.result.hypotheses.length, 1);
});

test('排名协议反例：全覆盖、榜首、非负整数票与唯一门槛', () => {
  const hypotheses = [{ id: 'h1' }, { id: 'h2' }];
  const row = (id, over = {}) => ({ id, support: 2, regress: 0, netPixels: 3, ...over });
  const run = (ranked, decision, bestId, opts = {}) => {
    const errors = [];
    const result = validateRanking(ranked, decision, bestId, [], hypotheses, { errors, ...opts });
    return { result, errors };
  };

  let out = run([row('h1')], 'review-candidate', 'h1');
  assert.ok(out.errors.some((e) => e.code === 'ranking-coverage-missing'));
  out = run([row('h1'), row('h2')], 'review-candidate', 'h2');
  assert.ok(out.errors.some((e) => e.code === 'ranking-best-mismatch'));
  out = run([row('h1', { support: 1 }), row('h2')], 'review-candidate', 'h1');
  assert.ok(out.errors.some((e) => e.code === 'ranking-unique-threshold-unmet'));
  out = run([row('h1', { regress: 1 }), row('h2')], 'review-candidate', 'h1');
  assert.ok(out.errors.some((e) => e.code === 'ranking-unique-threshold-unmet'));
  out = run([row('h1', { netPixels: 0 }), row('h2')], 'review-candidate', 'h1');
  assert.ok(out.errors.some((e) => e.code === 'ranking-unique-threshold-unmet'));
  out = run([row('h1', { support: 2.5 }), row('h2')], 'review-candidate', 'h1');
  assert.ok(out.errors.some((e) => e.code === 'ranked-row-malformed'));
  out = run([row('h1'), row('h2')], 'review-candidate', 'h1', { truncated: true });
  assert.ok(out.errors.some((e) => e.code === 'ranking-truncated-unique'));
  out = run([row('h1'), row('h2')], 'review-candidate', 'h1');
  assert.equal(out.result?.bestId, 'h1');
});

test('结构化截断识别不依赖警告文案，也不把展示键名当省略', () => {
  assert.equal(scanTruncated({ truncated: false }), false);
  assert.equal(scanTruncated({ omitted: 3 }), true);
  assert.equal(scanTruncated({ omitted: { a: 1 } }), true);
  assert.equal(scanTruncated({ boundedDomain: true }), true);
  assert.equal(scanTruncated({ nonExhaustiveReasons: ['one-view'] }), true);
  assert.equal(scanTruncated({ truncatedCollections: { a: { kept: 1, total: 3 } } }), true);
  assert.equal(scanTruncated({ truncatedCollections: { a: { kept: 3, total: 3 } } }), false);

  const zeros = { anchorCandidates: 0, probeTrials: 0, anchors: 0, removeIds: 0, groups: 0 };
  assert.deepEqual(Object.keys(safeStatsSummary({ omitted: zeros }).omitted).sort(), ['keys', 'values']);
  assert.equal(scanTruncated(safeStatsSummary({ omitted: zeros })), false, '展示摘要的键名列表不是省略计数');
  assert.equal(scanTruncated({ omitted: { keys: ['a'], values: { a: 1 } } }), true, '含 keys/values 的原始对象真实省略仍须触发');
  assert.equal(scanTruncated({ omitted: { keys: ['a'], values: { a: 0 }, realOmission: 2 } }), true);
  assert.equal(scanTruncated({ omitted: safeStatsSummary(zeros) }), false, '普通非空摘要不算省略');
});

test('真实 A 合法候选：嵌套 trials 计数、modelSha256 与完整新增件通过 C 校验', async () => {
  const model = structureBaseModel();
  const review = await freshStructureReview(model);
  const solved = solveStructure(model, catalog, {
    review,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 3 }] },
    maxTrials: 24,
    modelSha256: modelDigest(model),
  });
  assert.equal(solved.ok, true, JSON.stringify(solved.errors));
  assert.ok(solved.hypotheses.length > 0);
  assert.equal(Number.isInteger(solved.stats.trials.evaluated), true);

  const envelope = validateStageEnvelope(solved, 'solver', {
    errors: [], warnings: [], errorSeen: new Set(), warningSeen: new Set(),
  });
  assert.equal(envelope.ok, true);
  const summary = summarizeSolverStats(solved.stats, { maxTrials: 24, hypothesisCount: solved.hypotheses.length });
  assert.equal(summary.ok, true, JSON.stringify(summary.errors));
  assert.equal(summary.summary.evaluated, solved.stats.trials.evaluated);
  assert.equal(summary.summary.budget, 24);
  assert.equal(summary.summary.feasible, solved.hypotheses.length);
  assert.ok(summary.summary.evaluated <= 24);
  assert.equal(typeof summary.summary.truncated, 'boolean');
  if (summary.summary.domain) assert.equal(typeof summary.summary.domain.exhaustive, 'boolean');

  const errors = [];
  const checked = validateHypotheses(solved.hypotheses, {
    modelIds: model.parts.map((part) => part.id),
    catalog, mode: 'auto', maxTrials: 24, errors,
  });
  assert.deepEqual(errors, []);
  assert.equal(checked.hypotheses.length, solved.hypotheses.length);
  for (const h of checked.hypotheses) {
    if (!h.addParts.length) continue;
    const keys = Object.keys(h.addParts[0]).sort();
    assert.deepEqual(keys, ['at', 'color', 'id', 'part', 'rot', 'snap', 'snot', 'step', 'up']);
  }
});

test('真实 A 锁定无候选：零候选合法、统计为零且不会触发排名覆盖错误', async () => {
  const model = structureBaseModel();
  model.parts.find((part) => part.id === 'x2').locked = true;
  const review = await freshStructureReview(model);
  const solved = solveStructure(model, catalog, {
    review,
    mode: 'remove',
    maxTrials: 8,
    hints: { removeIds: ['x2'] },
    modelSha256: modelDigest(model),
  });
  assert.equal(solved.ok, true, JSON.stringify(solved.errors));
  assert.deepEqual(solved.hypotheses, []);
  assert.equal(solved.stats.trials.evaluated, 0);
  const summary = summarizeSolverStats(solved.stats, { maxTrials: 8, hypothesisCount: 0 });
  assert.equal(summary.ok, true, JSON.stringify(summary.errors));
  assert.equal(summary.summary.evaluated, 0);
  assert.equal(summary.summary.feasible, 0);
  const errors = [];
  const checked = validateHypotheses(solved.hypotheses, {
    modelIds: model.parts.map((part) => part.id),
    catalog, mode: 'remove', maxTrials: 8, errors,
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(checked.hypotheses, []);
});

test('真实 A 预算截断：evaluated/remaining 准确且合法截断不报预算错误', async () => {
  const model = structureBaseModel();
  const review = await freshStructureReview(model);
  const hints = {
    anchors: [{ parentId: 'deck', stud: 5, support: 3 }, { parentId: 'x0', stud: 0, support: 1 }],
    removeIds: ['x2'],
    groups: [['s1'], ['x0', 'x1']],
  };
  const solved = solveStructure(model, catalog, {
    review, hints, mode: 'auto', maxTrials: 4, maxCandidates: 96, modelSha256: modelDigest(model),
  });
  assert.equal(solved.ok, true, JSON.stringify(solved.errors));
  assert.equal(solved.stats.trials.evaluated, 4);
  assert.equal(solved.stats.trials.truncated, true);
  assert.ok(solved.stats.trials.remaining > 0);
  const summary = summarizeSolverStats(solved.stats, { maxTrials: 4, hypothesisCount: solved.hypotheses.length });
  assert.equal(summary.ok, true, JSON.stringify(summary.errors));
  assert.equal(summary.summary.evaluated, 4);
  assert.equal(summary.summary.remaining, solved.stats.trials.remaining);
  assert.equal(summary.summary.truncated, true);
  assert.ok(summary.summary.reasons.includes('trial-budget-exhausted'));
});

test('B 截断导致部分评分时保守弃权，不误报唯一或畸形', () => {
  const hypotheses = [{ id: 'h1' }, { id: 'h2' }];
  const row = { id: 'h1', support: 3, regress: 0, netPixels: 6 };
  const errors = [];
  const checked = validateRanking([row], 'ambiguous', null, ['bounded'], hypotheses, { errors, truncated: true });
  assert.equal(checked?.partial, true);
  assert.equal(checked?.bestId, null);
  assert.equal(checked?.truncated, true);
  assert.deepEqual(errors, []);

  const strictErrors = [];
  assert.equal(validateRanking([row], 'ambiguous', null, [], hypotheses, { errors: strictErrors, truncated: false }), null);
  assert.ok(strictErrors.some((e) => e.code === 'ranking-coverage-missing'));
});

test('纯移除未使用设计域不因 exhaustive:false 误判截断', () => {
  const stats = {
    mode: 'remove',
    truncated: false,
    domain: { source: 'auto', used: false, count: 24, omittedByScope: 0, omittedByCap: 0, exhaustive: false },
    enumeration: { kept: 1 },
    trials: { budget: 24, evaluated: 1, rejected: 0, feasible: 1, remaining: 0, truncated: false },
    reasons: [],
  };
  const summary = summarizeSolverStats(stats, { maxTrials: 24, hypothesisCount: 1 });
  assert.equal(summary.ok, true, JSON.stringify(summary.errors));
  assert.equal(summary.summary.truncated, false);
  assert.equal(summary.summary.domain.used, false);
  assert.equal(scanTruncated({ stages: { solver: summary.summary } }), false);

  const usedButExhaustiveFalse = summarizeSolverStats({
    ...stats,
    domain: { ...stats.domain, used: true },
  }, { maxTrials: 24, hypothesisCount: 1 });
  assert.equal(usedButExhaustiveFalse.summary.truncated, true, '实际使用但未穷尽的有界域仍须截断');

  const unknownUsed = summarizeSolverStats({
    ...stats,
    domain: { source: 'auto', count: 24, omittedByScope: 0, omittedByCap: 0, exhaustive: false },
  }, { maxTrials: 24, hypothesisCount: 1 });
  assert.equal(unknownUsed.summary.truncated, true, 'used 未声明的来源不得被当作可穷尽');

  const realOmission = summarizeSolverStats({
    ...stats,
    domain: { ...stats.domain, used: false, omittedByScope: 3 },
  }, { maxTrials: 24, hypothesisCount: 1 });
  assert.equal(realOmission.summary.truncated, true, '未使用域中的实际省略仍须截断');
});

test('真实 A mode=remove 可行候选：未使用设计域不算截断', async () => {
  const model = structureBaseModel();
  const review = await freshStructureReview(model);
  const solved = solveStructure(model, catalog, {
    review,
    mode: 'remove',
    maxTrials: 8,
    hints: { removeIds: ['x2'] },
    modelSha256: modelDigest(model),
  });
  assert.equal(solved.ok, true, JSON.stringify(solved.errors));
  assert.equal(solved.hypotheses.length, 1);
  assert.equal(solved.stats.domain.used, false);
  assert.equal(solved.stats.domain.omittedByScope, 0);
  assert.equal(solved.stats.domain.omittedByCap, 0);
  assert.equal(solved.stats.truncated, false);
  assert.equal(scanTruncated(solved.stats), false);

  const summary = summarizeSolverStats(solved.stats, { maxTrials: 8, hypothesisCount: solved.hypotheses.length });
  assert.equal(summary.ok, true, JSON.stringify(summary.errors));
  assert.equal(summary.summary.evaluated, solved.stats.trials.evaluated);
  assert.equal(summary.summary.truncated, false);
  assert.equal(summary.summary.domain.used, false);
  assert.ok(!Object.hasOwn(summary.summary.domain, 'partNumbers'), 'domain summary must not include raw part-number array');
  assert.equal(scanTruncated({ stages: { solver: summary.summary } }), false);
});

test('真实 A 无证据与新增域分别给出合法空域和真实有界域', async () => {
  const model = structureBaseModel();
  const review = await freshStructureReview(model);
  const noEvidence = solveStructure(model, catalog, {
    review,
    mode: 'auto',
    maxTrials: 8,
    hints: { anchors: [], removeIds: [], groups: [] },
    modelSha256: modelDigest(model),
  });
  assert.equal(noEvidence.ok, true, JSON.stringify(noEvidence.errors));
  assert.deepEqual(noEvidence.hypotheses, []);
  assert.equal(noEvidence.stats.domain.used, false);
  assert.equal(noEvidence.stats.truncated, false);
  const emptySummary = summarizeSolverStats(noEvidence.stats, { maxTrials: 8, hypothesisCount: 0 });
  assert.equal(emptySummary.ok, true, JSON.stringify(emptySummary.errors));
  assert.equal(emptySummary.summary.evaluated, 0);
  assert.equal(emptySummary.summary.truncated, false);

  const addDomain = solveStructure(model, catalog, {
    review,
    mode: 'add',
    maxTrials: 24,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 3 }] },
    modelSha256: modelDigest(model),
  });
  assert.equal(addDomain.ok, true, JSON.stringify(addDomain.errors));
  assert.equal(addDomain.stats.domain.used, true);
  assert.equal(addDomain.stats.domain.exhaustive, false);
  assert.ok(addDomain.stats.domain.omittedByScope > 0);
  assert.equal(addDomain.stats.truncated, true);
  const addSummary = summarizeSolverStats(addDomain.stats, { maxTrials: 24, hypothesisCount: addDomain.hypotheses.length });
  assert.equal(addSummary.ok, true, JSON.stringify(addSummary.errors));
  assert.equal(addSummary.summary.domain.used, true);
  assert.equal(addSummary.summary.truncated, true, '真实新增域的有界省略必须保留截断');
});

// 96px 四视角真值精细投影夹具；roll 未声明时保持主实验原样，显式 roll 仅供隔离对照。
async function writeRemoveCaseFixture(caseTmp, { roll } = {}) {
  const makeFixtureModel = (withSurplus) => {
    const b = createBuilder({ catalog, meta: { name: 'phase45-c-remove-positive', front: '+z' } });
    b.add('3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
    b.add('3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 });
    if (withSurplus) b.add('3004', 4, { id: 'x', on: 'deck', stud: 14, step: 2 });
    return b.model();
  };
  const baseline = makeFixtureModel(true);
  const truth = makeFixtureModel(false);
  const modelFile = path.join(caseTmp, 'baseline.brick.json');
  writeJson(modelFile, baseline);
  const photosDir = path.join(caseTmp, 'photos');
  const masksDir = path.join(photosDir, 'masks');
  fs.mkdirSync(masksDir, { recursive: true });
  const w = 96;
  const h = 96;
  const fineProvider = createFineGeometryProvider(catalog);
  const truthItems = truth.parts
    .filter((part) => catalog.parts[part.part] && catalog.parts[part.part].occupies !== false)
    .map((part) => {
      const world = fineProvider.worldTrianglesFor(part);
      assert.ok(world.triangles, `truth part ${part.part} 缺官方精细三角面: ${world.reason}`);
      return { id: part.id, triangles: world.triangles };
    });
  const manifest = [];
  for (const view of [{ id: 'v0', az: 0 }, { id: 'v1', az: 90 }, { id: 'v2', az: 180 }, { id: 'v3', az: 270 }]) {
    const frame = createBaselineProjectionFrame(baseline, catalog, { az: view.az, el: 8, w, h, pad: REGISTER_PAD });
    const fine = rasterizeFineView(truthItems, frame, { allowExpand: true });
    const fullMask = new Uint8Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const lx = x - fine.offX;
        const ly = y - fine.offY;
        if (lx >= 0 && lx < fine.rw && ly >= 0 && ly < fine.rh && fine.mask[ly * fine.rw + lx]) {
          fullMask[y * w + x] = 1;
        }
      }
    }
    assert.ok(fullMask.some((v) => v === 1), `${view.id} 真值精细栅格为空`);
    const rawPhoto = Buffer.alloc(w * h * 4);
    const rawMask = Buffer.alloc(w * h * 4);
    for (let i = 0; i < fullMask.length; i += 1) {
      const rgb = fullMask[i] ? [40, 120, 220] : [245, 245, 245];
      rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
      const mv = fullMask[i] ? 255 : 0;
      rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
    }
    const photo = await sharp(rawPhoto, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(photosDir, `${view.id}.png`), photo);
    fs.writeFileSync(path.join(masksDir, `${view.id}.png`), mask);
    manifest.push({
      id: view.id, file: `${view.id}.png`, kind: 'exterior', azimuth: view.az, elevation: 8,
      ...(roll === undefined ? {} : { roll }),
      width: w, height: h, sha256: sha256Hex(photo),
      foregroundMask: {
        file: `masks/${view.id}.png`, photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask), method: 'truth-fine-ldraw-projection', reviewed: true,
      },
    });
  }
  const photosFile = path.join(caseTmp, 'photos.json');
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return { baseline, truth, modelFile, photosFile, photosDir, manifest, photoSha256: manifest.map((row) => row.sha256) };
}

test('完整 CLI 正例：真值精细栅格中的单件多余通过纯移除候选进入排名', async () => {
  if (!hasAB) throw new Error('45C 完整 CLI 正例要求 A/B 模块均落盘');
  const caseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase45-remove-'));
  try {
    const { baseline, modelFile, photosFile, photosDir } = await writeRemoveCaseFixture(caseTmp);
    const before = fileFingerprint(caseTmp);
    const result = runCli([
      'review-structure', modelFile, '--photos', photosFile, '--dir', photosDir,
      '--mode', 'remove', '--max-trials', '8', '--pretty',
    ]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(result.json?.ok, true, result.stdout);
    assert.deepEqual(result.json.errors, []);
    assert.ok(result.json.hints.removeIds.includes('x'), `B 应归因而多余件 x: ${JSON.stringify(result.json.hints)}`);
    const candidate = result.json.hypotheses.find((row) => row.kind === 'remove' && row.removeIds.includes('x') && row.addParts.length === 0);
    assert.ok(candidate, `A 应给出指向 x 的纯移除候选: ${JSON.stringify(result.json.hypotheses)}`);
    assert.ok(Number.isInteger(result.json.stats.stages.solver.evaluated), '正式试算数必须是整数');
    assert.ok(result.json.stats.stages.solver.evaluated > 0);
    assert.ok(result.json.stats.stages.solver.evaluated <= 8);
    assert.equal(result.json.stats.stages.solver.domain.used, false, '纯移除不得使用新增设计域');
    assert.equal(result.json.stats.stages.solver.domain.omittedByScope, 0);
    assert.equal(result.json.stats.stages.solver.domain.omittedByCap, 0);
    assert.equal(result.json.stats.stages.solver.domain.exhaustive, false);
    assert.equal(result.json.stats.stages.solver.truncated, false, '未使用设计域与零省略不得误判求解截断');
    assert.ok(Array.isArray(result.json.ranking.ranked) && result.json.ranking.ranked.length > 0, '非空候选必须进入排名');
    assert.ok(result.json.ranking.ranked.some((row) => row.id === candidate.id), '排名必须包含 x 的移除候选');
    assert.equal(result.json.stats.truncated, false, '原始未声明滚转的主实验不得被展示摘要键名误判为截断');
    for (const [stage, row] of Object.entries(result.json.stats.stages)) {
      if (isRecord(row) && Object.hasOwn(row, 'truncated')) assert.equal(row.truncated, false, `${stage} 不得出现假截断`);
    }
    assert.ok(isRecord(result.json.stats.stages.evidence?.omitted), '展示契约仍应披露证据阶段的 omitted 包装');
    const support = result.json.ranking.ranked.reduce((sum, row) => sum + row.support, 0);
    const regress = result.json.ranking.ranked.reduce((sum, row) => sum + row.regress, 0);
    if (support === 3 && regress === 1) {
      assert.equal(result.json.ranking.decision, 'keep', '3 支持 1 回退不得给出唯一候选');
      assert.equal(result.json.ranking.bestId, null);
    }
    assert.ok(!result.json.ranking.reasons.includes('truncated-evidence'));
    assert.ok(!result.json.ranking.reasons.includes('ranking-partial'));
    if (result.json.ranking.decision === 'review-candidate') {
      assert.equal(typeof result.json.ranking.bestId, 'string');
    } else {
      assert.equal(result.json.ranking.bestId, null);
      assert.ok(result.json.ranking.reasons.length > 0, '弃权必须给出原因');
    }
    const replay = JSON.parse(JSON.stringify(baseline));
    const removed = new Set(candidate.removeIds);
    replay.parts = replay.parts.filter((part) => !removed.has(part.id)).concat(candidate.addParts.map((part) => ({ ...part })));
    const recomputed = recompute(replay, catalog);
    assert.ok(Array.isArray(recomputed?.parts), '候选回放必须可 recompute');
    assert.ok(!recomputed.parts.some((part) => part.id === 'x'), '回放后不得残留多余件 x');
    assert.deepEqual(fileFingerprint(caseTmp), before, 'CLI 不得写回临时输入');
  } finally {
    fs.rmSync(caseTmp, { recursive: true, force: true });
  }
});

test('隔离对照：仅声明实测 roll:0 时唯一移除候选不再被假截断拦截', async () => {
  if (!hasAB) throw new Error('45I 隔离对照要求 A/B 模块均落盘');
  const plainTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase45-rollcontrol-plain-'));
  const rollTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase45-rollcontrol-lock-'));
  try {
    const plain = await writeRemoveCaseFixture(plainTmp);
    const rolled = await writeRemoveCaseFixture(rollTmp, { roll: 0 });
    assert.deepEqual(rolled.photoSha256, plain.photoSha256, '对照必须使用与主实验相同的照片字节');
    assert.deepEqual(
      rolled.manifest.map((row) => ({ azimuth: row.azimuth, elevation: row.elevation })),
      plain.manifest.map((row) => ({ azimuth: row.azimuth, elevation: row.elevation })),
      '对照必须使用相同的相机方位/俯仰真值',
    );
    assert.deepEqual(
      rolled.manifest.map((row) => ({ ...row, roll: undefined })),
      plain.manifest.map((row) => ({ ...row, roll: undefined })),
      '两组清单只允许 roll 声明不同',
    );
    assert.ok(plain.manifest.every((row) => !Object.hasOwn(row, 'roll')));
    assert.ok(rolled.manifest.every((row) => row.roll === 0));

    const before = fileFingerprint(rollTmp);
    const result = runCli([
      'review-structure', rolled.modelFile, '--photos', rolled.photosFile, '--dir', rolled.photosDir,
      '--mode', 'remove', '--max-trials', '8', '--pretty',
    ]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(result.json?.ok, true, result.stdout);
    assert.deepEqual(result.json.errors, []);
    assert.equal(result.json.stats.truncated, false, '隔离对照不得因展示摘要键名出现假截断');
    for (const [stage, row] of Object.entries(result.json.stats.stages)) {
      if (isRecord(row) && Object.hasOwn(row, 'truncated')) assert.equal(row.truncated, false, `${stage} 不得出现假截断`);
    }
    const candidate = result.json.hypotheses.find((row) => row.kind === 'remove' && row.removeIds.includes('x') && row.addParts.length === 0);
    assert.ok(candidate, `应给出指向多余件 x 的纯移除候选: ${JSON.stringify(result.json.hypotheses)}`);
    assert.equal(result.json.ranking.ranked.length, result.json.hypotheses.length, '非截断时排名必须覆盖全部候选');
    const tally = result.json.ranking.ranked.reduce((out, row) => ({
      support: out.support + row.support,
      regress: out.regress + row.regress,
    }), { support: 0, regress: 0 });
    assert.deepEqual(tally, { support: 4, regress: 0 }, '锁定滚转后四视角须全部支持、零回退');
    assert.equal(result.json.ranking.decision, 'review-candidate');
    assert.equal(result.json.ranking.bestId, candidate.id, 'bestId 必须指向真实可回放的移除候选');
    assert.ok(result.json.ranking.reasons.includes('unique-review-candidate'));
    assert.ok(!result.json.ranking.reasons.includes('truncated-evidence'));

    const replay = JSON.parse(JSON.stringify(rolled.baseline));
    const removed = new Set(candidate.removeIds);
    replay.parts = replay.parts.filter((part) => !removed.has(part.id)).concat(candidate.addParts.map((part) => ({ ...part })));
    const recomputed = recompute(replay, catalog);
    assert.ok(Array.isArray(recomputed?.parts), '唯一候选必须可 recompute 回放');
    assert.ok(!recomputed.parts.some((part) => part.id === 'x'), '回放后不得残留多余件 x');
    assert.deepEqual(fileFingerprint(rollTmp), before, '隔离对照 CLI 不得写回临时输入');
  } finally {
    fs.rmSync(plainTmp, { recursive: true, force: true });
    fs.rmSync(rollTmp, { recursive: true, force: true });
  }
});
