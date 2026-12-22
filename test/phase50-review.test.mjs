// Phase 50 C — 可视化零件对照清单：合并逻辑、参数校验、A/B 封套协议与真实 CLI 接线。
//
// 分层测试（对应 .tmp/orca50/contract.md 的 C 条目）：
//   1. 纯函数单测：validateVisualEnvelope / buildBaseline / buildProposed /
//      compactStructureSummary / collectLockedIds —— 不依赖任何并行模块。
//   2. 编排测试：deps 注入确定替身（loadFresh/shapes/colors/reviewStructure 四件套必须给齐），
//      覆盖成功路径、锁、合并冲突、截断弃权、结构弃权、A/B 失败传播与脱敏。
//   3. 真实接线测试：不传 deps 时走真实动态导入与真实结构复核；A/B 并行组件
//      （recognize-part-shapes.js / track-part-colors.js）在位时用真实投影合成夹具跑通
//      全链路 CLI；若 A/B 缺失则断言显式待联调（module-unavailable），绝不伪造生产接线。
//
// 全部样本都是 os.tmpdir 自建目录里由本测试程序生成的协议合成夹具（投影合成照片 + 虚构字段），
// 不代表任何真实实物采集成果；只读断言通过夹具指纹前后比对验证；不读隔离组、真实清点记录，
// 不运行盲测。脱敏断言：对输出做 JSON 结构化键扫描（禁原始帧/路径/缓冲键）与绝对路径正则扫描。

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
import { mergeCatalogParts } from '../src/core/core.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';
import {
  REVIEW_VISUAL_PARTS_FORMAT,
  checkVisualOptions,
  validateVisualEnvelope,
  buildBaseline,
  buildProposed,
  compactStructureSummary,
  collectLockedIds,
  reviewVisualParts,
} from '../src/core/repair/review-visual-parts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'review-visual-parts.mjs');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const hasAB = fs.existsSync(path.join(ROOT, 'src/core/photos/recognize-part-shapes.js'))
  && fs.existsSync(path.join(ROOT, 'src/core/photos/track-part-colors.js'));
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
const HEX64 = /^[0-9a-f]{64}$/;

function buildModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase50-c-review', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3005', 4, { id: 'x0', on: 'deck', stud: 0, step: 2 });
  b.add('3004', 14, { id: 'bar', on: 'deck', stud: 3, step: 3 });
  return b.model();
}

const MODEL = buildModel();
const MODEL_IDS = MODEL.parts.map((p) => p.id);
const BASELINE_ROWS = [
  { partNo: '3035', color: 1 },
  { partNo: '3005', color: 4 },
  { partNo: '3004', color: 14 },
];

// ── A/B 结果替身构造（严格契约封套） ──
function envelope(kind, rows, extra = {}) {
  return {
    ok: true, errors: [], truncated: false, rows, identityAccepted: false, applied: 0, ...extra,
  };
}
function rowEnvelope(kind, rows, extra = {}) { return envelope(kind, rows, extra); }

function fakeFresh({ lockedIds = [] } = {}) {
  return {
    review: {
      ok: true,
      parts: MODEL_IDS.map((id) => ({ partId: id, effectiveLocked: lockedIds.includes(id) })),
    },
    locations: { ok: true },
    contexts: [{ frame: { photoId: 'f1', sha256: 'a'.repeat(64) }, registration: { status: 'registered' } }],
    views: [],
    sha: 'b'.repeat(64),
  };
}
function freshDeps({ lockedIds = [] } = {}) {
  return {
    loadFresh: async () => fakeFresh({ lockedIds }),
    shapes: () => envelope('shapes', MODEL_IDS.map((id) => ({
      partId: id, decision: 'keep', candidate: null, supportGroups: 0, reasons: ['no-signal'],
    }))),
    colors: () => envelope('colors', MODEL_IDS.map((id) => ({
      partId: id, decision: 'keep', candidate: null, supportGroups: 0, reasons: ['no-signal'],
    }))),
    reviewStructure: () => ({
      ok: true, errors: [], warnings: [], stats: { truncated: false },
      ranking: { ranked: [], decision: 'insufficient', bestId: null, reasons: ['no-structure-evidence'] },
      hypotheses: [],
    }),
  };
}
const NO_SUGGESTION_DEPS = freshDeps();

// ── 脱敏扫描 ──
const FORBIDDEN_KEYS = new Set([
  'frame', 'frames', 'registration', 'contexts', 'buffer', 'raw', 'bytes', 'mask',
  'file', 'path', 'dir', 'photoFile', 'photoSha256', 'rgba', 'image', 'pixel',
]);
function forbiddenKeys(value, bad = [], depth = 0) {
  if (value === null || depth > 12) return bad;
  if (Array.isArray(value)) {
    for (const item of value) forbiddenKeys(item, bad, depth + 1);
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key) && (Array.isArray(item) || isRecord(item) || typeof item === 'string')) bad.push(key);
      forbiddenKeys(item, bad, depth + 1);
    }
  }
  return bad;
}
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/;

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

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

// ═══════════════════════════ 1. 参数校验（checkVisualOptions） ═══════════════════════════

test('checkVisualOptions：合法参数通过并补齐默认预算 24', () => {
  const checked = checkVisualOptions(MODEL, { photos: [] }, catalog, {
    dir: 'D:/tmp/photos', modelSha256: 'a'.repeat(64),
  });
  assert.equal(checked.errors.length, 0);
  assert.equal(checked.opts.maxTrials, 24);
  assert.equal(checked.opts.modelSha256, 'a'.repeat(64));
  assert.equal(checked.opts.deps, undefined);
});

test('checkVisualOptions：未知参数显式拒绝，不静默丢弃', () => {
  const checked = checkVisualOptions(MODEL, { photos: [] }, catalog, {
    dir: 'x', modelSha256: 'a'.repeat(64), observations: 'obs.json',
  });
  assert.ok(checked.errors.some((e) => e.code === 'options-unsupported' && /observations/.test(e.msg)));
  assert.equal(checked.opts, null);
});

test('checkVisualOptions：预算必须 1..100 正整数（A 组件拒绝 0）', () => {
  for (const bad of [0, -1, 101, 2.5, 'x', '']) {
    const checked = checkVisualOptions(MODEL, { photos: [] }, catalog, {
      dir: 'x', modelSha256: 'a'.repeat(64), maxTrials: bad,
    });
    assert.ok(checked.errors.some((e) => e.code === 'max-trials-invalid'), `maxTrials=${JSON.stringify(bad)} 应被拒绝`);
  }
  const ok = checkVisualOptions(MODEL, { photos: [] }, catalog, {
    dir: 'x', modelSha256: 'a'.repeat(64), maxTrials: 100,
  });
  assert.equal(ok.errors.length, 0);
});

test('checkVisualOptions：modelSha256/dir/model/photos/catalog 形状与 maskDir 类型', () => {
  const cases = [
    [{ modelSha256: 'a'.repeat(64) }, 'dir-missing'],
    [{ dir: 'x' }, 'model-sha-invalid'],
    [{ dir: 'x', modelSha256: 'a'.repeat(64), maskDir: 5 }, 'mask-dir-invalid'],
  ];
  for (const [opts, code] of cases) {
    const checked = checkVisualOptions(MODEL, { photos: [] }, catalog, opts);
    assert.ok(checked.errors.some((e) => e.code === code), `${code} 应出现`);
  }
  assert.ok(checkVisualOptions(null, { photos: [] }, catalog, { dir: 'x', modelSha256: 'a'.repeat(64) })
    .errors.some((e) => e.code === 'model-invalid'));
  assert.ok(checkVisualOptions(MODEL, {}, catalog, { dir: 'x', modelSha256: 'a'.repeat(64) })
    .errors.some((e) => e.code === 'photos-invalid'));
  assert.ok(checkVisualOptions(MODEL, { photos: [] }, {}, { dir: 'x', modelSha256: 'a'.repeat(64) })
    .errors.some((e) => e.code === 'catalog-invalid'));
});

test('checkVisualOptions：deps 必须四件套齐且全为函数', () => {
  const base = { dir: 'x', modelSha256: 'a'.repeat(64) };
  const partial = { ...freshDeps(), reviewStructure: undefined };
  assert.ok(checkVisualOptions(MODEL, { photos: [] }, catalog, { ...base, deps: partial })
    .errors.some((e) => e.code === 'deps-invalid'));
  const ok = checkVisualOptions(MODEL, { photos: [] }, catalog, { ...base, deps: freshDeps() });
  assert.equal(ok.errors.length, 0);
});

// ═══════════════════════════ 2. A/B 封套协议（validateVisualEnvelope） ═══════════════════════════

test('封套：合法 shapes 结果通过，候选必须是目录内件号', () => {
  const ok = validateVisualEnvelope(envelope('shapes', [
    { partId: 'bar', decision: 'review-candidate', candidate: '3003', supportGroups: 3, reasons: ['silhouette'], visiblePixels: 120 },
    { partId: 'x0', decision: 'ambiguous', candidate: null, supportGroups: 1, reasons: ['conflict'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 2, reasons: [] },
  ]), 'shapes', { modelIds: MODEL_IDS, catalog });
  assert.equal(ok.ok, true);
  assert.equal(ok.cleaned.rows.length, 3);
  assert.equal(ok.cleaned.rows[0].candidate, '3003');
  assert.equal(ok.cleaned.rows[0].visiblePixels, 120);
});

test('封套：色号 0 是合法候选（LDraw 黑色），不按假值丢弃', () => {
  const ok = validateVisualEnvelope(envelope('colors', [
    { partId: 'x0', decision: 'review-candidate', candidate: 0, supportGroups: 2, reasons: ['photo-differs'] },
  ]), 'colors', { modelIds: MODEL_IDS, catalog });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.cleaned.rows[0].candidate, 0);
});

test('封套：色号候选越界/非整数拒绝；件号候选不在目录拒绝', () => {
  for (const candidate of [-1, 1.5, 10000, '0', null]) {
    const r = validateVisualEnvelope(envelope('colors', [
      { partId: 'x0', decision: 'review-candidate', candidate, supportGroups: 1, reasons: [] },
    ]), 'colors', { modelIds: MODEL_IDS, catalog });
    assert.equal(r.ok, false, `candidate=${String(candidate)} 应拒绝`);
    assert.equal(r.errors[0].code, 'candidate-invalid');
  }
  const r = validateVisualEnvelope(envelope('shapes', [
    { partId: 'x0', decision: 'review-candidate', candidate: '99999', supportGroups: 1, reasons: [] },
  ]), 'shapes', { modelIds: MODEL_IDS, catalog });
  assert.equal(r.errors[0].code, 'candidate-invalid');
});

test('封套：非 review-candidate 行 candidate 必须为空', () => {
  const r = validateVisualEnvelope(envelope('colors', [
    { partId: 'x0', decision: 'keep', candidate: 4, supportGroups: 1, reasons: [] },
  ]), 'colors', { modelIds: MODEL_IDS, catalog });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'candidate-null-required');
});

test('封套：重复 partId / 未知实例 / 非法决策 → 失败关闭', () => {
  const dup = validateVisualEnvelope(envelope('shapes', [
    { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
    { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
  ]), 'shapes', { modelIds: MODEL_IDS, catalog });
  assert.equal(dup.errors[0].code, 'row-duplicate');
  const unknown = validateVisualEnvelope(envelope('shapes', [
    { partId: 'ghost', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
  ]), 'shapes', { modelIds: MODEL_IDS, catalog });
  assert.equal(unknown.errors[0].code, 'row-unknown-part');
  const badDecision = validateVisualEnvelope(envelope('shapes', [
    { partId: 'x0', decision: 'replace', candidate: null, supportGroups: 0, reasons: [] },
  ]), 'shapes', { modelIds: MODEL_IDS, catalog });
  assert.equal(badDecision.errors[0].code, 'row-malformed');
});

test('封套：identityAccepted/applied 越权字段硬失败', () => {
  const r1 = validateVisualEnvelope(envelope('shapes', [], { identityAccepted: true }),
    'shapes', { modelIds: MODEL_IDS, catalog });
  assert.equal(r1.errors[0].code, 'identity-accepted-violation');
  const r2 = validateVisualEnvelope(envelope('shapes', [], { applied: 3 }),
    'shapes', { modelIds: MODEL_IDS, catalog });
  assert.equal(r2.errors[0].code, 'applied-violation');
});

test('封套：行内顶层禁用键（frame/path/buffer…）硬失败；嵌套诊断只脱敏不失败', () => {
  const top = validateVisualEnvelope(envelope('colors', [
    { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [], frame: { rgba: [1, 2, 3] } },
  ]), 'colors', { modelIds: MODEL_IDS, catalog });
  assert.equal(top.errors[0].code, 'row-forbidden-key');
  const nested = validateVisualEnvelope(envelope('colors', [
    {
      partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [],
      views: [{ photoId: 'p1', sha256: 'ab12', result: { color: 4, deltaE: 1.5 }, note: 'ok' }, 'plain', 42, null],
    },
  ]), 'colors', { modelIds: MODEL_IDS, catalog });
  assert.equal(nested.ok, true, JSON.stringify(nested.errors));
  assert.equal(nested.cleaned.rows[0].views.length, 4);
  assert.equal(nested.cleaned.rows[0].views[0].result.color, 4);
  const sanitized = validateVisualEnvelope(envelope('colors', [
    {
      partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [],
      detail: { path: 'D:/secret/photo.png', inner: { frame: [1, 2] }, keep: 'yes' },
    },
  ]), 'colors', { modelIds: MODEL_IDS, catalog });
  assert.equal(sanitized.ok, true);
  assert.equal(sanitized.cleaned.rows[0].detail.path, undefined);
  assert.equal(sanitized.cleaned.rows[0].detail.inner.frame, undefined);
  assert.equal(sanitized.cleaned.rows[0].detail.keep, 'yes');
  assert.ok(sanitized.lossCount > 0);
});

test('封套：thenable / 非对象 / 缺布尔字段 → 失败关闭', () => {
  const thenable = { ...envelope('shapes', []), then: () => {} };
  assert.equal(validateVisualEnvelope(thenable, 'shapes', { modelIds: MODEL_IDS, catalog }).errors[0].code, 'envelope-invalid');
  assert.equal(validateVisualEnvelope(null, 'shapes', { modelIds: MODEL_IDS, catalog }).errors[0].code, 'envelope-invalid');
  const noFlag = envelope('shapes', []);
  delete noFlag.truncated;
  assert.equal(validateVisualEnvelope(noFlag, 'shapes', { modelIds: MODEL_IDS, catalog }).errors[0].code, 'envelope-field-invalid');
});

test('封套：封套级 warnings 仅在合法 issue 行时保留', () => {
  const ok = validateVisualEnvelope(envelope('shapes', [], { warnings: [{ code: 'w', msg: 'm' }] }),
    'shapes', { modelIds: MODEL_IDS, catalog });
  assert.deepEqual(ok.cleaned.warnings, [{ code: 'w', msg: 'm' }]);
  const bad = validateVisualEnvelope(envelope('shapes', [], { warnings: ['oops'] }),
    'shapes', { modelIds: MODEL_IDS, catalog });
  assert.equal(bad.cleaned.warnings, undefined);
  assert.ok(bad.lossCount > 0);
});

// ═══════════════════════════ 3. 基线（buildBaseline） ═══════════════════════════

test('基线：一件一行，字符串色号归一，色号 0 保留', () => {
  const b = createBuilder({ catalog, meta: { name: 't', front: '+z' } });
  b.add('3005', 4, { id: 'a', at: [0, 0, 0], step: 1 });
  const m = b.model();
  m.parts[0].color = '4';
  const r1 = buildBaseline(m, catalog);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.rows, [{ partId: 'a', partNo: '3005', color: 4 }]);
  m.parts[0].color = 0;
  const r2 = buildBaseline(m, catalog);
  assert.equal(r2.rows[0].color, 0);
});

test('基线：重复实例编号 / 未知件号 / 非法色号 → 失败关闭', () => {
  const m = JSON.parse(JSON.stringify(MODEL));
  m.parts.push({ ...m.parts[1], at: [9, 9, 9] });
  assert.equal(buildBaseline(m, catalog).errors[0].code, 'baseline-duplicate-id');
  const m2 = JSON.parse(JSON.stringify(MODEL));
  m2.parts[0].part = '99999';
  assert.equal(buildBaseline(m2, catalog).errors[0].code, 'baseline-part-unknown');
  const m3 = JSON.parse(JSON.stringify(MODEL));
  m3.parts[0].color = 'red';
  assert.equal(buildBaseline(m3, catalog).errors[0].code, 'baseline-color-invalid');
});

test('基线：模型显式锁标记进入防御性并集', () => {
  const m = JSON.parse(JSON.stringify(MODEL));
  m.parts.find((p) => p.id === 'bar').locked = true;
  m.lockedIds = ['x0'];
  const r = buildBaseline(m, catalog);
  assert.ok(r.explicitLockedIds.includes('bar'));
  assert.ok(r.explicitLockedIds.includes('x0'));
});

// ═══════════════════════════ 4. 合并（buildProposed） ═══════════════════════════

const BL = () => buildBaseline(MODEL, catalog).rows;
const NO_SUG = () => envelope('shapes', MODEL_IDS.map((id) => ({ partId: id, decision: 'keep', candidate: null, supportGroups: 0, reasons: ['x'] })));

test('合并：无建议时 proposed 与 baseline 完全一致（多重集）', () => {
  const r = buildProposed({ baseline: BL(), shapes: NO_SUG(), colors: NO_SUG(), structure: null, lockedIds: new Set(), catalog });
  assert.equal(r.ok, true);
  assert.deepEqual(r.proposed, BASELINE_ROWS);
  assert.equal(r.stats.structureAbstained, true);
});

test('合并：A/B 候选改写件号与色号（含色号 0），keep 计数如实', () => {
  const shapes = envelope('shapes', [
    { partId: 'bar', decision: 'review-candidate', candidate: '3003', supportGroups: 3, reasons: ['s'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 1, reasons: [] },
    { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 1, reasons: [] },
  ]);
  const colors = envelope('colors', [
    { partId: 'x0', decision: 'review-candidate', candidate: 0, supportGroups: 2, reasons: ['c'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 1, reasons: [] },
    { partId: 'bar', decision: 'keep', candidate: null, supportGroups: 1, reasons: [] },
  ]);
  const r = buildProposed({ baseline: BL(), shapes, colors, structure: null, lockedIds: new Set(), catalog });
  assert.equal(r.ok, true);
  assert.deepEqual(r.proposed, [
    { partNo: '3035', color: 1 },
    { partNo: '3005', color: 0 },
    { partNo: '3003', color: 14 },
  ]);
  assert.equal(r.stats.shapesChanges, 1);
  assert.equal(r.stats.colorsChanges, 1);
  assert.equal(r.stats.kept, 4);
});

test('合并：锁定实例的建议弃权并保留基线', () => {
  const shapes = envelope('shapes', [
    { partId: 'bar', decision: 'review-candidate', candidate: '3003', supportGroups: 3, reasons: ['s'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
    { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
  ]);
  const r = buildProposed({ baseline: BL(), shapes, colors: NO_SUG(), structure: null, lockedIds: new Set(['bar']), catalog });
  assert.equal(r.ok, true);
  assert.deepEqual(r.proposed, BASELINE_ROWS);
  assert.ok(r.undecided.some((u) => u.partId === 'bar' && u.code === 'locked'));
  assert.equal(r.stats.locked, 1);
});

function structureReportOf(hypothesis, decision = 'review-candidate') {
  return {
    ok: true, errors: [], warnings: [], stats: { truncated: false },
    ranking: {
      ranked: hypothesis ? [hypothesis.id] : [],
      decision,
      bestId: hypothesis ? hypothesis.id : null,
      reasons: hypothesis ? ['unique-review-candidate'] : ['ambiguous'],
    },
    hypotheses: hypothesis ? [hypothesis] : [],
  };
}
const REBUILD = {
  id: 'h1', kind: 'rebuild', removeIds: ['bar'],
  addParts: [{ id: 'n1', part: '3003', color: 2, on: 'deck', stud: 5 }],
};

test('合并：结构唯一候选与 A/B 建议同实例冲突 → 不双算，保留基线', () => {
  const shapes = envelope('shapes', [
    { partId: 'bar', decision: 'review-candidate', candidate: '3003', supportGroups: 3, reasons: ['s'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
    { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
  ]);
  const r = buildProposed({ baseline: BL(), shapes, colors: NO_SUG(), structure: structureReportOf(REBUILD), lockedIds: new Set(), catalog });
  assert.equal(r.ok, true);
  assert.deepEqual(r.proposed, BASELINE_ROWS, '冲突双方都不得改写 proposed');
  assert.equal(r.stats.conflicts, 2); // A 侧一行 + 结构维度一条
  assert.ok(r.undecided.some((u) => u.partId === 'bar' && u.code === 'structure-conflict'));
  assert.ok(r.undecided.some((u) => u.dimension === 'structure' && u.code === 'structure-conflict'));
  assert.equal(r.stats.structureApplied, false);
});

test('合并：无冲突时结构候选整体应用（删行 + 追加新增件）', () => {
  const shapes = envelope('shapes', [
    { partId: 'x0', decision: 'review-candidate', candidate: '3024', supportGroups: 2, reasons: ['s'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
    { partId: 'bar', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
  ]);
  const r = buildProposed({ baseline: BL(), shapes, colors: NO_SUG(), structure: structureReportOf(REBUILD), lockedIds: new Set(), catalog });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.proposed, [
    { partNo: '3035', color: 1 },
    { partNo: '3024', color: 4 },
    { partNo: '3003', color: 2 },
  ]);
  assert.equal(r.stats.structureApplied, true);
});

test('合并：结构候选涉及锁定实例 → 整条候选弃权', () => {
  const r = buildProposed({ baseline: BL(), shapes: NO_SUG(), colors: NO_SUG(), structure: structureReportOf(REBUILD), lockedIds: new Set(['bar']), catalog });
  assert.equal(r.ok, true);
  assert.deepEqual(r.proposed, BASELINE_ROWS);
  assert.ok(r.undecided.some((u) => u.dimension === 'structure' && u.code === 'locked'));
});

test('合并：结构歧义/失败/未运行 → 弃权保留全部基线', () => {
  for (const [structure, code] of [
    [structureReportOf(null, 'ambiguous'), 'structure-no-unique'],
    [{ ...structureReportOf(null), ok: false, errors: [{ code: 'x', msg: 'y' }] }, 'structure-unreliable'],
    [null, 'structure-not-run'],
  ]) {
    const r = buildProposed({ baseline: BL(), shapes: NO_SUG(), colors: NO_SUG(), structure, lockedIds: new Set(), catalog });
    assert.equal(r.ok, true);
    assert.deepEqual(r.proposed, BASELINE_ROWS);
    assert.ok(r.undecided.some((u) => u.dimension === 'structure' && u.code === code), code);
  }
});

test('合并：bestId 不在 hypotheses 中 → 协议矛盾失败关闭', () => {
  const bad = {
    ok: true, errors: [], warnings: [], stats: { truncated: false },
    ranking: { ranked: ['ghost'], decision: 'review-candidate', bestId: 'ghost', reasons: [] },
    hypotheses: [],
  };
  const r = buildProposed({ baseline: BL(), shapes: NO_SUG(), colors: NO_SUG(), structure: bad, lockedIds: new Set(), catalog });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'structure-best-missing');
  assert.deepEqual(r.proposed, []);
});

test('合并：截断维度整体弃权（即使含 review-candidate 行）', () => {
  const shapes = envelope('shapes', [
    { partId: 'bar', decision: 'review-candidate', candidate: '3003', supportGroups: 3, reasons: ['s'] },
  ], { truncated: true });
  const r = buildProposed({ baseline: BL(), shapes, colors: NO_SUG(), structure: null, lockedIds: new Set(), catalog });
  assert.equal(r.ok, true);
  assert.deepEqual(r.proposed, BASELINE_ROWS);
  assert.ok(r.undecided.some((u) => u.dimension === 'shapes' && u.code === 'truncated-evidence'));
});

test('合并：结构新增件色号/件号非法 → 失败关闭', () => {
  const badAdd = { ...REBUILD, removeIds: ['bar'], addParts: [{ id: 'n1', part: '3003', color: 'red', at: [0, 0, 0] }] };
  const r = buildProposed({ baseline: BL(), shapes: NO_SUG(), colors: NO_SUG(), structure: structureReportOf(badAdd), lockedIds: new Set(), catalog });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'structure-add-malformed');
  const badPart = { ...REBUILD, addParts: [{ id: 'n1', part: '99999', color: 2, at: [0, 0, 0] }] };
  const r2 = buildProposed({ baseline: BL(), shapes: NO_SUG(), colors: NO_SUG(), structure: structureReportOf(badPart), lockedIds: new Set(), catalog });
  assert.equal(r2.ok, false);
  assert.equal(r2.errors[0].code, 'structure-add-malformed');
});

test('合并：ambiguous/insufficient 行如实进入 undecided，不猜', () => {
  const shapes = envelope('shapes', [
    { partId: 'bar', decision: 'ambiguous', candidate: null, supportGroups: 1, reasons: ['conflict'] },
    { partId: 'x0', decision: 'insufficient', candidate: null, supportGroups: 0, reasons: ['occluded'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
  ]);
  const r = buildProposed({ baseline: BL(), shapes, colors: NO_SUG(), structure: null, lockedIds: new Set(), catalog });
  assert.deepEqual(r.proposed, BASELINE_ROWS);
  assert.ok(r.undecided.some((u) => u.partId === 'bar' && u.code === 'ambiguous'));
  assert.ok(r.undecided.some((u) => u.partId === 'x0' && u.code === 'insufficient'));
  assert.equal(r.stats.ambiguous, 1);
  assert.equal(r.stats.insufficient, 1);
});

// ═══════════════════════════ 5. 结构摘要与锁集合 ═══════════════════════════

test('compactStructureSummary：未运行/正常/唯一候选映射正确且封顶', () => {
  const notRun = compactStructureSummary(null);
  assert.equal(notRun.ran, false);
  const s = compactStructureSummary(structureReportOf(REBUILD));
  assert.equal(s.ran, true);
  assert.equal(s.ok, true);
  assert.equal(s.decision, 'review-candidate');
  assert.equal(s.bestId, 'h1');
  assert.equal(s.kind, 'rebuild');
  assert.deepEqual(s.removeIds, ['bar']);
  assert.equal(s.addCount, 1);
  const failed = compactStructureSummary({ ok: false, errors: [{ code: 'c', msg: 'm' }], ranking: {}, hypotheses: [] });
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCount, 1);
  assert.equal(failed.firstErrors[0].code, 'c');
});

test('collectLockedIds：effectiveLocked 权威 + 模型标记并集；畸形行返回 null', () => {
  const locked = collectLockedIds(MODEL, [
    { partId: 'deck', effectiveLocked: false },
    { partId: 'x0', effectiveLocked: true },
  ]);
  assert.ok(locked.has('x0'));
  assert.ok(!locked.has('deck'));
  const withModel = collectLockedIds(MODEL, [{ partId: 'deck', effectiveLocked: false }]);
  assert.ok(!withModel.has('deck'));
  assert.equal(collectLockedIds(MODEL, [{ effectiveLocked: true }]), null);
  assert.equal(collectLockedIds(MODEL, 'x'), null);
});

// ═══════════════════════════ 6. 编排（deps 注入） ═══════════════════════════

const ORCH_BASE = { dir: 'D:/tmp/phase50/photos', modelSha256: 'c'.repeat(64) };

test('编排：成功路径 — baseline/proposed/统计/脱敏/恒等字段', async () => {
  const deps = freshDeps();
  const shapesCalls = [];
  deps.shapes = (model, catalogArg, contexts, options) => {
    shapesCalls.push({ contexts: contexts.length, maxTrials: options.maxTrials });
    return envelope('shapes', [
      { partId: 'bar', decision: 'review-candidate', candidate: '3003', supportGroups: 3, reasons: ['s'] },
      { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
      { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
    ]);
  };
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.format, REVIEW_VISUAL_PARTS_FORMAT);
  assert.equal(result.ok, true);
  assert.equal(result.identityAccepted, false);
  assert.equal(result.applied, 0);
  assert.deepEqual(result.baseline, BASELINE_ROWS);
  assert.deepEqual(result.proposed, [
    { partNo: '3035', color: 1 },
    { partNo: '3005', color: 4 },
    { partNo: '3003', color: 14 },
  ]);
  assert.equal(shapesCalls.length, 1);
  assert.equal(shapesCalls[0].contexts, 1);
  assert.equal(shapesCalls[0].maxTrials, 24);
  assert.equal(result.stats.budget.maxTrials, 24);
  assert.equal(result.stats.contexts, 1);
  const serialized = JSON.stringify(result);
  assert.deepEqual(forbiddenKeys(result), []);
  assert.ok(!ABS_PATH.test(serialized), '输出不得包含绝对路径');
  assert.ok(HEX64.test(result.modelSha256));
});

test('编排：预算透传（maxTrials=7 → A/B/结构都收到 7，stats 披露）', async () => {
  const deps = freshDeps();
  const seen = [];
  deps.shapes = (m, c, ctx, options) => { seen.push(['shapes', options.maxTrials]); return NO_SUG(); };
  deps.colors = (m, c, ctx, options) => { seen.push(['colors', options.maxTrials]); return NO_SUG(); };
  deps.reviewStructure = (m, p, c, options) => { seen.push(['structure', options.maxTrials]); return structureReportOf(null, 'insufficient'); };
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, maxTrials: 7, deps });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [['shapes', 7], ['colors', 7], ['structure', 7]]);
  assert.equal(result.stats.budget.maxTrials, 7);
});

test('编排：新鲜复核行锁定 → A/B 建议弃权（保护锁）', async () => {
  const deps = freshDeps({ lockedIds: ['bar'] });
  deps.shapes = () => envelope('shapes', [
    { partId: 'bar', decision: 'review-candidate', candidate: '3003', supportGroups: 3, reasons: ['s'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
    { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
  ]);
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, true);
  assert.deepEqual(result.proposed, BASELINE_ROWS);
  assert.ok(result.undecided.some((u) => u.partId === 'bar' && u.code === 'locked'));
});

test('编排：结构冲突不双算；结构歧义弃权披露', async () => {
  const deps = freshDeps();
  deps.shapes = () => envelope('shapes', [
    { partId: 'bar', decision: 'review-candidate', candidate: '3003', supportGroups: 3, reasons: ['s'] },
    { partId: 'deck', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
    { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] },
  ]);
  deps.reviewStructure = () => structureReportOf(REBUILD);
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, true);
  assert.deepEqual(result.proposed, BASELINE_ROWS);
  assert.ok(result.undecided.some((u) => u.partId === 'bar' && u.code === 'structure-conflict'));
  assert.equal(result.structure.kind, 'rebuild');
});

test('编排：结构复核失败 → 弃权 + 警告，整体仍 ok:true', async () => {
  const deps = freshDeps();
  deps.reviewStructure = () => ({ ok: false, errors: [{ code: 'contexts-empty', msg: 'x' }], warnings: [], stats: {}, ranking: { decision: 'insufficient', bestId: null, reasons: [] }, hypotheses: [] });
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, true);
  assert.equal(result.structure.ran, true);
  assert.equal(result.structure.ok, false);
  assert.ok(result.warnings.some((w) => w.code === 'structure-abstained'));
  assert.ok(result.undecided.some((u) => u.dimension === 'structure' && u.code === 'structure-unreliable'));
});

test('编排：A 组件 ok:false → 整体失败关闭（不冒充成功）', async () => {
  const deps = freshDeps();
  deps.shapes = () => envelope('shapes', [], { ok: false, errors: [{ code: 'no-contexts', msg: 'x' }] });
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'shapes-failed'));
  assert.ok(result.errors.some((e) => e.code === 'shapes:no-contexts'));
  assert.deepEqual(result.proposed, []);
});

test('编排：A/B 封套违规（重复行）→ 失败关闭', async () => {
  const deps = freshDeps();
  const keep = { partId: 'x0', decision: 'keep', candidate: null, supportGroups: 0, reasons: [] };
  deps.colors = () => envelope('colors', [keep, { ...keep }]);
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'row-duplicate'));
});

test('编排：截断维度弃权但整体完成（退出 0 语义）', async () => {
  const deps = freshDeps();
  deps.colors = () => envelope('colors', MODEL_IDS.map((id) => ({
    partId: id, decision: 'insufficient', candidate: null, supportGroups: 0, reasons: ['budget'],
  })), { truncated: true });
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, true);
  assert.deepEqual(result.proposed, BASELINE_ROWS);
  assert.ok(result.undecided.some((u) => u.dimension === 'colors' && u.code === 'truncated-evidence'));
  assert.equal(result.stats.truncatedDimensions, 1);
});

test('编排：loadFresh 抛错 → fresh-context-failed 失败关闭', async () => {
  const deps = freshDeps();
  deps.loadFresh = async () => { throw new Error('boom'); };
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'fresh-context-failed'));
});

test('编排：新鲜现场上下文为空 → contexts-empty 失败关闭', async () => {
  const deps = freshDeps();
  deps.loadFresh = async () => ({ ...fakeFresh(), contexts: [] });
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'contexts-empty'));
});

test('编排：复核行畸形 → review-locks-invalid 失败关闭', async () => {
  const deps = freshDeps();
  deps.loadFresh = async () => ({
    ...fakeFresh(),
    review: { ok: true, parts: [{ effectiveLocked: false }] },
  });
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, { ...ORCH_BASE, deps });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'review-locks-invalid'));
});

test('编排：无 deps 时走真实动态导入 — A/B 在位则到达新鲜现场阶段（不再报待联调）', async () => {
  const result = await reviewVisualParts(MODEL, { photos: [] }, catalog, {
    dir: path.join(ROOT, '.tmp'), modelSha256: 'c'.repeat(64),
  });
  assert.equal(result.ok, false);
  const codes = result.errors.map((e) => e.code);
  if (hasAB) {
    assert.ok(!codes.includes('module-unavailable'), 'A/B 在位时不得报 module-unavailable');
    assert.ok(codes.some((c) => ['fresh-context-failed', 'contexts-empty', 'location-invalid', 'review-stage-failed'].includes(c)),
      `应到达新鲜现场阶段：${codes.join(',')}`);
  } else {
    assert.ok(codes.includes('module-unavailable'), 'A/B 缺失时必须显式报待联调');
    assert.ok(result.errors.some((e) => /待联调/.test(e.msg)));
  }
});

// ═══════════════════════════ 7. 真实 CLI（spawnSync） ═══════════════════════════

let tmp;
let fixture;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase50-c-'));
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, MODEL);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: [] });
  fixture = { modelFile, photosFile };

  if (hasAB) {
    // 真实投影合成夹具（与 phase45 同配方）：4 个正交视角 + 掩膜 + SHA-256 清单。
    const photosDir = path.join(tmp, 'photos');
    const masksDir = path.join(photosDir, 'masks');
    fs.mkdirSync(masksDir, { recursive: true });
    const size = 224;
    const manifest = [];
    for (const view of [
      { id: 'front', az: 0 }, { id: 'right', az: 90 },
      { id: 'back', az: 180 }, { id: 'left', az: 270 },
    ]) {
      const raster = projectVisibleOwners(MODEL, catalog, { az: view.az, el: 0, w: size, h: size, pad: 0.08 });
      assert.ok(raster.ids.length > 0, `合成视角 ${view.id} 必须含真实零件`);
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
    const fullPhotosFile = path.join(tmp, 'photos-full.json');
    writeJson(fullPhotosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
    fixture.photosDir = photosDir;
    fixture.fullPhotosFile = fullPhotosFile;
    fixture.fullFingerprint = fileFingerprint(photosDir);
  }
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('CLI --help：退出 0，含用法/退出码/限制说明', () => {
  const r = runCli(['--help']);
  assert.equal(r.status, 0);
  assert.equal(r.json.ok, true);
  assert.match(r.json.usage, /--model/);
  assert.match(r.json.usage, /--max-trials/);
  assert.ok(r.json.exitCodes['0']);
  assert.ok(r.json.limitations.some((l) => /只读|不修改/.test(l)));
  assert.equal(r.json.format, REVIEW_VISUAL_PARTS_FORMAT);
});

test('CLI 用法错误：缺参/未知旗标/重复旗标/缺值/预算非法 → 退出 2', () => {
  const cases = [
    [],
    ['--model'],
    ['--model', fixture.modelFile],
    ['--model', fixture.modelFile, '--photos', fixture.photosFile],
    ['--bogus', 'x', '--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp],
    ['--dir', tmp, '--dir', tmp, '--model', fixture.modelFile, '--photos', fixture.photosFile],
    ['--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp, '--max-trials', '0'],
    ['--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp, '--max-trials', '101'],
    ['--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp, '--max-trials', 'abc'],
    ['--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp, '--pretty=yes'],
    ['positional.json', '--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp],
  ];
  for (const args of cases) {
    const r = runCli(args);
    assert.equal(r.status, 2, `args=${JSON.stringify(args)} 应退出 2，实际 ${r.status}：${r.stdout.slice(0, 200)}`);
    assert.equal(r.json?.ok, false);
  }
});

test('CLI 无效输入：文件缺失/JSON 损坏/形状非法/目录无效 → 退出 2 且带错误码', () => {
  const badJson = path.join(tmp, 'bad.json');
  fs.writeFileSync(badJson, '{not json');
  const noParts = path.join(tmp, 'no-parts.json');
  writeJson(noParts, { meta: {} });
  const noPhotos = path.join(tmp, 'no-photos.json');
  writeJson(noPhotos, { photos: 'x' });
  const cases = [
    [['--model', path.join(tmp, 'gone.json'), '--photos', fixture.photosFile, '--dir', tmp], 'input-model-missing'],
    [['--model', badJson, '--photos', fixture.photosFile, '--dir', tmp], 'input-json-invalid'],
    [['--model', noParts, '--photos', fixture.photosFile, '--dir', tmp], 'model-invalid'],
    [['--model', fixture.modelFile, '--photos', path.join(tmp, 'gone.json'), '--dir', tmp], 'input-photos-missing'],
    [['--model', fixture.modelFile, '--photos', noPhotos, '--dir', tmp], 'photos-invalid'],
    [['--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', path.join(tmp, 'gone-dir')], 'input-dir-invalid'],
    [['--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp, '--mask-dir', path.join(tmp, 'gone-mask')], 'input-mask-dir-invalid'],
  ];
  for (const [args, code] of cases) {
    const r = runCli(args);
    assert.equal(r.status, 2, `code=${code} 应退出 2`);
    assert.equal(r.json?.errors?.[0]?.code, code, `${code}: ${r.stdout.slice(0, 200)}`);
  }
});

test('CLI 空照片清单：有效输入但新鲜现场不足 → 退出 1 且 ok:false（如实失败）', () => {
  const r = runCli(['--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp, '--pretty']);
  assert.equal(r.status, 1, r.stdout.slice(0, 400));
  assert.equal(r.json.ok, false);
  assert.ok(Array.isArray(r.json.errors) && r.json.errors.length > 0);
  assert.deepEqual(r.json.baseline, []);
  assert.deepEqual(r.json.proposed, []);
  assert.equal(r.json.identityAccepted, false);
  assert.equal(r.json.applied, 0);
});

test('CLI A/B 缺失回归位：若 A/B 被移除必须显式报待联调（当前在位则跳过）', () => {
  if (hasAB) {
    test.skip('A/B 组件当前在位，待联调分支不可触发（不伪造）', () => {});
    return;
  }
  const r = runCli(['--model', fixture.modelFile, '--photos', fixture.photosFile, '--dir', tmp]);
  assert.equal(r.status, 1);
  assert.equal(r.json.errors[0].code, 'module-unavailable');
  assert.match(r.json.errors[0].msg, /待联调/);
});

test('CLI 真实全链路（A/B 在位）：投影合成夹具 → 退出码与 ok 一致，对照清单与恒等字段正确，夹具只读', async () => {
  if (!hasAB) { test.skip('A/B 组件缺失：全链路测试待联调', () => {}); return; }
  assert.ok(fixture.fullPhotosFile, '全量夹具应已生成');
  const args = ['--model', fixture.modelFile, '--photos', fixture.fullPhotosFile, '--dir', fixture.photosDir,
    '--mask-dir', fixture.photosDir, '--max-trials', '7', '--pretty'];
  const r = runCli(args);
  assert.ok(r.json, `stdout 必须是 JSON：${r.stdout.slice(0, 400)}`);
  assert.equal(r.status, r.json.ok === true ? 0 : 1, `退出码必须与 ok 一致：${r.stdout.slice(0, 400)}`);
  assert.equal(r.json.format, REVIEW_VISUAL_PARTS_FORMAT);
  assert.equal(r.json.identityAccepted, false);
  assert.equal(r.json.applied, 0);
  assert.equal(r.json.stats.budget.maxTrials, 7);
  assert.deepEqual([...r.json.baseline].sort((a, b) => (a.partNo + a.color).localeCompare(b.partNo + b.color)),
    [...BASELINE_ROWS].sort((a, b) => (a.partNo + a.color).localeCompare(b.partNo + b.color)),
    'baseline 必须是模型自身零件的多重集');
  assert.ok(Array.isArray(r.json.proposed));
  for (const row of r.json.proposed) {
    assert.equal(typeof row.partNo, 'string');
    assert.ok(Number.isInteger(row.color) && row.color >= 0);
  }
  assert.equal(r.json.structure.ran, true);
  assert.equal(typeof r.json.shapes?.ok, 'boolean');
  assert.equal(typeof r.json.colors?.ok, 'boolean');
  assert.deepEqual(forbiddenKeys(r.json), []);
  assert.ok(!ABS_PATH.test(r.stdout), 'CLI 输出不得包含绝对路径');
  assert.deepEqual(fileFingerprint(fixture.photosDir), fixture.fullFingerprint, 'CLI 必须只读：夹具目录不得被修改');
});
