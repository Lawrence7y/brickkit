// Phase 39 C: field-guard integration tests for single / rigid-group / joint trial engines.
// Self-contained fixtures from real merged catalog; no out/ dependency, no absolute paths,
// no private data, no skips, deterministic direct-API assertions only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';

import { mergeCatalogParts, snapPart, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { trialCorrections } from '../src/core/repair/correction-trials.js';
import { trialGroupCorrections } from '../src/core/repair/group-trials.js';
import { trialJointCorrections } from '../src/core/repair/joint-trials.js';
import { resolveJointClosure } from '../src/core/repair/joint-closure.js';
import { createFieldGuard } from '../src/core/repair/field-guard.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const FORMAT = 'brickkit-field-constraints/1';
const FIELDS = ['identity', 'color', 'position', 'orientation', 'connection', 'mechanism'];
const CHECK_KEYS = ['blocked', 'byField', 'examined', 'examples', 'omitted'];
const EXAMPLE_KEYS = new Set(['code', 'partId', 'field', 'groupId', 'targetId', 'msg']);
const clone = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const digestOf = (model) => sha256(JSON.stringify(model));
const entry = (partId, confirmed, search) => ({ partId, authority: 'user-confirmed', confirmed, search });
const sidecarOf = (model, entries) => ({ format: FORMAT, modelSha256: digestOf(model), entries });
const scopedOptions = (model, entries, extra = {}) => ({
  maxTrials: 24,
  fieldConstraints: sidecarOf(model, entries),
  modelSha256: digestOf(model),
  ...extra,
});

function mkModel(parts, extra = {}) {
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase39-c-fixture', ...(extra.meta || {}) },
    parts,
    steps: [{ n: 1, title: 'b' }, { n: 2, title: 'u' }],
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'meta')),
  };
}

/** Confirmed wide base 3001 + inferred 3004 target planted one stud left, explicit snap on base. */
function singleModel() {
  return mkModel([
    { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' },
    {
      id: 'top', part: '3004', color: 4, at: [0, 3, 0], rot: 0, up: '+y', snot: 0,
      rootAt: [0, 3, 0], status: 'inferred', step: 2,
      snap: { on: 'base', stud: 0, receptor: 0 },
    },
  ]);
}

/** Confirmed base 3007 (8x2x3) + rigid tower [mid 3004, top 3024] in module:tower. */
function groupModel() {
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const mid = snapPart(base, catalog.parts['3007'], 2, {
    id: 'mid', part: '3004', color: 4, module: 'tower', status: 'inferred', step: 2,
  }, catalog.parts['3004'], 0);
  mid.rootAt = [...mid.at];
  mid.snap = { on: 'base', stud: 2, receptor: 0 };
  mid.mount = 'base';
  const top = snapPart(mid, catalog.parts['3004'], 1, {
    id: 'top', part: '3024', color: 14, module: 'tower', status: 'inferred', step: 2,
  }, catalog.parts['3024'], 0);
  top.rootAt = [...top.at];
  top.snap = { on: 'mid', stud: 1, receptor: 0 };
  top.mount = 'mid';
  return mkModel([base, mid, top], {
    modules: [{ id: 'tower', label: '塔身', parts: ['mid', 'top'] }],
  });
}

/** base -> mid -> tip snap chain with NO modules (so single-engine eligibility is not pre-excluded). */
function chainModel() {
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1 };
  const mid = snapPart(base, catalog.parts['3007'], 2, { id: 'mid', part: '3004', color: 4, status: 'inferred', step: 2 }, catalog.parts['3004'], 0);
  mid.snap = { on: 'base', stud: 2, receptor: 0 };
  const tip = snapPart(mid, catalog.parts['3004'], 1, { id: 'tip', part: '3024', color: 14, status: 'inferred', step: 3 }, catalog.parts['3024'], 0);
  tip.snap = { on: 'mid', stud: 1, receptor: 0 };
  return mkModel([base, mid, tip]);
}

/** base 3007 -> module:arm(mid 3004, tip 3024) snap chain; optional module-level lock. */
function armModel({ lockedModule = false } = {}) {
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const mid = snapPart(base, catalog.parts['3007'], 2, { id: 'mid', part: '3004', color: 4, module: 'arm', status: 'inferred', step: 2 }, catalog.parts['3004'], 0);
  mid.snap = { on: 'base', stud: 2, receptor: 0 };
  const tip = snapPart(mid, catalog.parts['3004'], 1, { id: 'tip', part: '3024', color: 14, module: 'arm', status: 'inferred', step: 3 }, catalog.parts['3024'], 0);
  tip.snap = { on: 'mid', stud: 1, receptor: 0 };
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'arm-fixture' },
    parts: [base, mid, tip],
    modules: [{ id: 'arm', label: 'arm', parts: ['mid', 'tip'], ...(lockedModule ? { locked: true } : {}) }],
    steps: [{ n: 1, title: 'b' }, { n: 2, title: 'm' }, { n: 3, title: 't' }],
  };
}

/** Phase38 E01 cross-component fixture (base 41539 + marker + two legs + span + tip). */
function jointModel(studShift = 1) {
  const base = { id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1, status: 'confirmed' };
  const marker = {
    ...snapPart(base, catalog.parts['41539'], 0, { id: 'marker', part: '3039', color: 5, rot: 0, up: '+y' }, catalog.parts['3039'], 0),
    step: 2,
  };
  marker.snap = { on: 'base', stud: 0, receptor: 0 };
  const legL = {
    ...snapPart(base, catalog.parts['41539'], 18 + studShift, { id: 'legL', part: '3022', color: 4, module: 'legs', rot: 0, up: '+y' }, catalog.parts['3022'], 0),
    step: 2,
  };
  legL.snap = { on: 'base', stud: 18 + studShift, receptor: 0 };
  const legR = {
    ...snapPart(base, catalog.parts['41539'], 34 + studShift, { id: 'legR', part: '3022', color: 2, module: 'legs', rot: 0, up: '+y' }, catalog.parts['3022'], 0),
    step: 2,
  };
  legR.snap = { on: 'base', stud: 34 + studShift, receptor: 0 };
  const span = {
    ...snapPart(legL, catalog.parts['3022'], 0, { id: 'span', part: '3020', color: 14, module: 'bridge', rot: 0, up: '+y' }, catalog.parts['3020'], 0),
    step: 3,
  };
  span.snap = { on: 'legL', stud: 0, receptor: 0 };
  const tip = {
    ...snapPart(span, catalog.parts['3020'], 5, { id: 'tip', part: '3024', color: 15, module: 'bridge', rot: 0, up: '+y' }, catalog.parts['3024'], 0),
    step: 4,
  };
  tip.snap = { on: 'span', stud: 5, receptor: 0 };
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase39-c-joint', front: '+z' },
    parts: [base, marker, legL, legR, span, tip],
    modules: [
      { id: 'legs', label: 'legs', parts: ['legL', 'legR'] },
      { id: 'bridge', label: 'bridge', parts: ['span', 'tip'] },
    ],
    steps: [{ n: 1, title: 'base' }, { n: 2, title: 'legs+marker' }, { n: 3, title: 'span' }, { n: 4, title: 'tip' }],
  };
}

function jointRequest() {
  const model = jointModel(1);
  const closure = resolveJointClosure(model, 'module:legs');
  assert.equal(closure.ok, true);
  assert.deepEqual(closure.memberIds, ['legL', 'legR', 'span', 'tip']);
  assert.deepEqual(closure.blockers, []);
  return [{ groupId: 'module:legs', source: 'module', memberIds: closure.memberIds, seedMemberIds: closure.seedMemberIds }];
}

function assertFieldChecksShape(checks) {
  assert.ok(checks && typeof checks === 'object');
  assert.deepEqual(Object.keys(checks).sort(), CHECK_KEYS);
  for (const key of ['examined', 'blocked', 'omitted']) {
    assert.ok(Number.isInteger(checks[key]) && checks[key] >= 0, `fieldChecks.${key}`);
  }
  assert.ok(checks.examined >= checks.blocked, 'examined must include blocked');
  assert.ok(checks && typeof checks.byField === 'object' && !Array.isArray(checks.byField));
  for (const [field, count] of Object.entries(checks.byField)) {
    assert.ok(FIELDS.includes(field), `byField field ${field}`);
    assert.ok(Number.isInteger(count) && count >= 0);
  }
  assert.ok(Array.isArray(checks.examples) && checks.examples.length <= 12, 'examples must be bounded');
  for (const row of checks.examples) {
    for (const key of Object.keys(row)) assert.ok(EXAMPLE_KEYS.has(key), `example key ${key}`);
    assert.equal(typeof row.code, 'string');
    assert.equal(typeof row.msg, 'string');
    if (row.field !== undefined) assert.ok(FIELDS.includes(row.field));
  }
  assert.equal(checks.omitted, Math.max(0, Object.values(checks.byField).reduce((a, b) => a + b, 0) - checks.examples.length));
}

function assertScopedDeltas(physical, model) {
  const ids = new Set(model.parts.map((p) => p.id));
  for (const trial of physical.trials) {
    if (trial.status !== 'feasible') continue;
    assert.ok(Array.isArray(trial.fieldDeltas), `feasible trial ${trial.trialId} must carry fieldDeltas`);
    const seen = new Set();
    for (const delta of trial.fieldDeltas) {
      assert.deepEqual(Object.keys(delta).sort(), ['fields', 'partId']);
      assert.ok(ids.has(delta.partId), `fieldDeltas part ${delta.partId} must be a real model instance`);
      assert.ok(!seen.has(delta.partId), 'fieldDeltas partIds unique');
      seen.add(delta.partId);
      assert.ok(Array.isArray(delta.fields) && delta.fields.length > 0);
      for (const field of delta.fields) assert.ok(FIELDS.includes(field));
    }
  }
}

function assertUnscopedShape(physical) {
  assert.equal(Object.hasOwn(physical, 'fieldChecks'), false, 'fieldChecks only when scoped');
  for (const trial of physical.trials) {
    assert.equal(Object.hasOwn(trial, 'fieldDeltas'), false, 'fieldDeltas only when scoped');
  }
}

const provenanceNotice = '用户声明仅标记输入来源，不是加密身份认证；照片与算法均不授予搜索或应用权限。';

test('C01 no-option defaults across all three APIs stay unchanged and guard is inactive without scope', () => {
  const sm = singleModel();
  assert.equal(validate(sm, catalog, STRICT_OPTS).ok, true);
  const single = trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], { maxTrials: 24 });
  assert.equal(single.ok, true);
  assert.deepEqual(single.errors, []);
  assert.equal(single.stats.evaluated, 16);
  assert.equal(single.trials.length, 16);
  assert.equal(single.stats.byStatus.feasible, 16);
  assert.ok(single.trials.some((t) => t.kind === 'rotate'));
  assert.ok(single.trials.some((t) => t.kind === 'move'));
  assertUnscopedShape(single);
  assert.deepEqual(
    trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], { maxTrials: 24 }),
    single,
    'legacy single run must be deterministic'
  );

  const gm = groupModel();
  assert.equal(validate(gm, catalog, STRICT_OPTS).ok, true);
  const group = trialGroupCorrections(gm, catalog, [{ groupId: 'module:tower', memberIds: ['mid', 'top'] }], { maxTrials: 24 });
  assert.equal(group.ok, true);
  assert.equal(group.stats.evaluated, 24);
  assert.equal(group.stats.truncated, 8);
  assert.equal(group.stats.byStatus.feasible, 24);
  assert.ok(group.trials.some((t) => t.kind === 'rotate'));
  assertUnscopedShape(group);

  const jm = jointModel(1);
  const jr = trialJointCorrections(jm, catalog, jointRequest(), { maxTrials: 24 });
  assert.equal(jr.ok, true);
  assert.equal(jr.stats.evaluated, 24);
  assert.equal(jr.stats.truncated, 24);
  assert.equal(jr.stats.byStatus.feasible, 24);
  assert.ok(jr.trials.some((t) => t.kind === 'rotate') || jr.trials.some((t) => t.kind === 'combined'));
  assertUnscopedShape(jr);

  const inactive = createFieldGuard(sm, catalog, { maxTrials: 24 });
  assert.equal(inactive.active, false);
  assert.equal(inactive.ok, true);
  assert.equal(inactive.fieldChecks(), null);
  assert.equal(inactive.lockedReason('top'), null);
});

test('C02 single scoped: declared position+connection keeps legal moves with authentic fieldDeltas', () => {
  const sm = singleModel();
  const r = trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], scopedOptions(sm, [
    entry('top', ['identity', 'color'], ['position', 'connection']),
  ]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => w.code === 'provenance-notice' && w.msg === provenanceNotice));
  assertFieldChecksShape(r.fieldChecks);
  assert.deepEqual(r.fieldChecks, {
    examined: 48,
    blocked: 36,
    byField: { orientation: 36 },
    examples: [{
      code: 'field-change-forbidden',
      partId: 'top',
      field: 'orientation',
      targetId: 'top',
      msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 top）',
    }],
    omitted: 35,
  });
  assert.equal(r.stats.evaluated, 7);
  assert.equal(r.stats.truncated, 0);
  assert.equal(r.stats.byStatus.feasible, 7);
  assert.equal(r.trials.length, 7);
  for (const trial of r.trials) {
    assert.equal(trial.kind, 'move');
    assert.equal(trial.status, 'feasible');
    assert.equal(trial.after.rot, 0);
    assert.equal(trial.after.up, '+y');
    assert.equal(Object.hasOwn(trial.after, 'color'), false);
  }
  assert.deepEqual(r.trials[0].after.at, [-1, 3, 0]);
  assert.deepEqual(r.trials[0].fieldDeltas, [
    { partId: 'base', fields: ['connection'] },
    { partId: 'top', fields: ['connection', 'position'] },
  ]);
  assertScopedDeltas(r, sm);
  // Stationary confirmed base could still serve as a genuine reattachment parent; only field constraints limit it.
  assert.equal(sm.parts[0].status, 'confirmed');
});

test('C03 single scoped: unauthorized or frozen fields block all candidates with normal exclusion', () => {
  const sm = singleModel();

  const posOnly = trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], scopedOptions(sm, [
    entry('top', ['identity', 'color'], ['position']),
  ]));
  assert.equal(posOnly.ok, true);
  assert.deepEqual(posOnly.errors, []);
  assertFieldChecksShape(posOnly.fieldChecks);
  assert.deepEqual(posOnly.fieldChecks, {
    examined: 48,
    blocked: 48,
    byField: { orientation: 36, connection: 48 },
    examples: [
      {
        code: 'field-change-forbidden',
        partId: 'top',
        field: 'connection',
        targetId: 'top',
        msg: '字段 connection 未在声明的 search 中被允许，禁止修改（零件 top）',
      },
      {
        code: 'field-change-forbidden',
        partId: 'top',
        field: 'orientation',
        targetId: 'top',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 top）',
      },
    ],
    omitted: 82,
  });
  assert.equal(posOnly.stats.evaluated, 0);
  assert.equal(posOnly.stats.truncated, 0);
  assert.equal(posOnly.trials.length, 0);
  assert.deepEqual(posOnly.exclusions, [{
    partId: 'top',
    code: 'field-constraints-blocked',
    msg: '字段约束阻止了全部 48 个候选（禁止字段：orientation, connection）',
  }]);

  // Explicitly freezing the stationary support's interface forbids its changed contact at the opposite endpoint.
  const baseFrozen = trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], scopedOptions(sm, [
    entry('base', ['identity', 'color', 'position', 'orientation', 'mechanism'], []),
    entry('top', ['identity', 'color'], ['position', 'connection']),
  ]));
  assert.equal(baseFrozen.ok, true);
  assertFieldChecksShape(baseFrozen.fieldChecks);
  assert.deepEqual(baseFrozen.fieldChecks, {
    examined: 48,
    blocked: 48,
    byField: { orientation: 36, connection: 48 },
    examples: [
      {
        code: 'field-change-forbidden',
        partId: 'base',
        field: 'connection',
        targetId: 'top',
        msg: '字段 connection 未在声明的 search 中被允许，禁止修改（零件 base）',
      },
      {
        code: 'field-change-forbidden',
        partId: 'top',
        field: 'orientation',
        targetId: 'top',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 top）',
      },
    ],
    omitted: 82,
  });
  assert.equal(baseFrozen.stats.evaluated, 0);
  assert.equal(baseFrozen.trials.length, 0);
  assert.equal(baseFrozen.exclusions[0].code, 'field-constraints-blocked');
  assert.equal(baseFrozen.exclusions[0].partId, 'top');
  assert.ok(baseFrozen.exclusions[0].msg.includes('connection'));
});

test('C04 single scoped: blocked alternatives never consume maxTrials and zero budget never fakes wins', () => {
  const sm = singleModel();
  const legacy = trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], { maxTrials: 1 });
  assert.equal(legacy.stats.evaluated, 1);
  assert.equal(legacy.trials[0].kind, 'rotate');
  assert.deepEqual(legacy.trials[0].after.at, [0, 3, -1]);

  const scoped = trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], scopedOptions(sm, [
    entry('top', ['identity', 'color'], ['position', 'connection']),
  ], { maxTrials: 1 }));
  assert.equal(scoped.ok, true);
  assert.equal(scoped.stats.evaluated, 1, 'permitted alternative must still be evaluated after 36 blocked');
  assert.equal(scoped.stats.truncated, 6);
  assert.equal(scoped.trials.length, 1);
  assert.equal(scoped.trials[0].kind, 'move');
  assert.equal(scoped.trials[0].status, 'feasible');
  assert.deepEqual(scoped.trials[0].after.at, [-1, 3, 0]);
  assert.deepEqual(scoped.trials[0].fieldDeltas, [
    { partId: 'base', fields: ['connection'] },
    { partId: 'top', fields: ['connection', 'position'] },
  ]);
  assert.deepEqual(scoped.fieldChecks, {
    examined: 48,
    blocked: 36,
    byField: { orientation: 36 },
    examples: [{
      code: 'field-change-forbidden',
      partId: 'top',
      field: 'orientation',
      targetId: 'top',
      msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 top）',
    }],
    omitted: 35,
  });
  assert.deepEqual(
    trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], scopedOptions(sm, [
      entry('top', ['identity', 'color'], ['position', 'connection']),
    ], { maxTrials: 1 })),
    scoped,
    'scoped budget run must be deterministic'
  );

  const zero = trialCorrections(sm, catalog, [{ partId: 'top', candidates: [] }], scopedOptions(sm, [
    entry('top', ['identity', 'color'], ['position', 'connection']),
  ], { maxTrials: 0 }));
  assert.equal(zero.ok, true);
  assert.equal(zero.stats.evaluated, 0);
  assert.equal(zero.trials.length, 0);
  assert.equal(zero.stats.truncated, 7, 'only permitted candidates are reported truncated');
  assert.equal(zero.fieldChecks.examined, 48);
  assert.equal(zero.fieldChecks.blocked, 36);
  assert.ok(zero.warnings.some((w) => w.code === 'trial-budget-zero'));
  assert.ok(zero.warnings.some((w) => w.code === 'trials-truncated'));
});

test('C05 single scoped: identity permission gates replacements and never changes color', () => {
  const sm = singleModel();
  const requests = [{ partId: 'top', candidates: ['3024'] }];

  const forbidden = trialCorrections(sm, catalog, requests, scopedOptions(sm, [
    entry('top', ['color'], ['position', 'connection']),
  ]));
  assert.equal(forbidden.ok, true);
  assert.deepEqual(forbidden.fieldChecks, {
    examined: 81,
    blocked: 69,
    byField: { identity: 33, orientation: 60 },
    examples: [
      {
        code: 'field-change-forbidden',
        partId: 'top',
        field: 'identity',
        targetId: 'top',
        msg: '字段 identity 未在声明的 search 中被允许，禁止修改（零件 top）',
      },
      {
        code: 'field-change-forbidden',
        partId: 'top',
        field: 'orientation',
        targetId: 'top',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 top）',
      },
    ],
    omitted: 91,
  });
  assert.equal(forbidden.stats.evaluated, 7);
  assert.equal(forbidden.trials.length, 7);
  assert.ok(forbidden.trials.every((t) => t.after.part === '3004'), 'identity changes must never surface');

  const allowed = trialCorrections(sm, catalog, requests, scopedOptions(sm, [
    entry('top', ['color'], ['identity', 'position', 'connection']),
  ]));
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.fieldChecks, {
    examined: 81,
    blocked: 60,
    byField: { orientation: 60 },
    examples: [{
      code: 'field-change-forbidden',
      partId: 'top',
      field: 'orientation',
      targetId: 'top',
      msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 top）',
    }],
    omitted: 59,
  });
  assert.equal(allowed.stats.evaluated, 15);
  assert.equal(allowed.trials.length, 15);
  const replacement = allowed.trials.find((t) => t.status === 'feasible' && t.kind === 'replace' && t.after.part === '3024');
  assert.ok(replacement, 'identity search must permit replacement candidates');
  assert.deepEqual(replacement.after.at, [0, 3, 0]);
  assert.deepEqual(replacement.fieldDeltas, [
    { partId: 'base', fields: ['connection'] },
    { partId: 'top', fields: ['connection', 'identity'] },
  ]);
  assertScopedDeltas(allowed, sm);
  for (const trial of [...forbidden.trials, ...allowed.trials]) {
    assert.equal(Object.hasOwn(trial.after, 'color'), false, 'engines must never propose recoloring');
  }
});

test('C06 single scoped: user-confirmed lockedFacts and explicit group locks take precedence over search', () => {
  const obsModel = singleModel();
  const obsResult = trialCorrections(obsModel, catalog, [{ partId: 'top', candidates: [] }], scopedOptions(obsModel, [
    entry('top', ['identity', 'color'], ['position', 'connection']),
  ], {
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'fact-top', partIds: ['top'] }] },
  }));
  assert.equal(obsResult.ok, true);
  assert.equal(obsResult.trials.length, 0);
  assert.equal(obsResult.stats.evaluated, 0);
  assert.deepEqual(obsResult.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });
  assert.deepEqual(obsResult.exclusions, [{
    partId: 'top',
    code: 'protected-part',
    msg: '受保护/已确认/锁定零件不参与自动试算（observations user-confirmed 真值锁 fact-top）',
  }]);

  const metaModel = singleModel();
  metaModel.meta.lockedFacts = [{ authority: 'user-confirmed', key: 'meta-top', partIds: ['top'] }];
  const metaResult = trialCorrections(metaModel, catalog, [{ partId: 'top', candidates: [] }], scopedOptions(metaModel, [
    entry('top', ['identity', 'color'], ['position', 'connection']),
  ], { observations: null }));
  assert.equal(metaResult.ok, true);
  assert.equal(metaResult.trials.length, 0);
  assert.equal(metaResult.exclusions[0].code, 'protected-part');
  assert.ok(metaResult.exclusions[0].msg.includes('model.meta user-confirmed 真值锁 meta-top'));

  // Branch group fact covers snap descendants mid + tip, and must stop single-engine edits of tip under scope.
  const chain = chainModel();
  const chainOpts = scopedOptions(chain, [entry('tip', ['identity', 'color'], ['position', 'connection'])]);
  const plain = trialCorrections(chain, catalog, [{ partId: 'tip', candidates: [] }], chainOpts);
  assert.equal(plain.ok, true);
  assert.equal(plain.stats.evaluated, 1);
  assert.equal(plain.trials.length, 1);
  const fact = trialCorrections(chain, catalog, [{ partId: 'tip', candidates: [] }], {
    ...chainOpts,
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'branch-fact', groupIds: ['branch:mid'] }] },
  });
  assert.equal(fact.ok, true);
  assert.equal(fact.trials.length, 0);
  assert.equal(fact.stats.evaluated, 0);
  assert.equal(fact.exclusions[0].code, 'protected-part');
  assert.ok(fact.exclusions[0].msg.includes('observations user-confirmed 组真值锁 branch-fact'));

  const lockedGroupModel = chainModel();
  lockedGroupModel.lockedGroupIds = ['branch:mid'];
  const groupLocked = trialCorrections(lockedGroupModel, catalog, [{ partId: 'tip', candidates: [] }], scopedOptions(lockedGroupModel, [
    entry('tip', ['identity', 'color'], ['position', 'connection']),
  ]));
  assert.equal(groupLocked.ok, true);
  assert.equal(groupLocked.trials.length, 0);
  assert.equal(groupLocked.exclusions[0].code, 'protected-part');
  assert.ok(groupLocked.exclusions[0].msg.includes('模型显式组锁 lockedGroupIds branch:mid'));
});

test('C07 group scoped: rigid moves keep invariant internal interfaces; rotations blocked; stationary support delta exposed', () => {
  const gm = groupModel();
  assert.equal(validate(gm, catalog, STRICT_OPTS).ok, true);
  const r = trialGroupCorrections(gm, catalog, [{ groupId: 'module:tower', memberIds: ['mid', 'top'] }], scopedOptions(gm, [
    entry('mid', ['identity', 'color'], ['position', 'connection']),
    entry('top', ['identity', 'color'], ['position']),
  ]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assertFieldChecksShape(r.fieldChecks);
  assert.deepEqual(r.fieldChecks, {
    examined: 88,
    blocked: 72,
    byField: { orientation: 144 },
    examples: [
      {
        code: 'field-change-forbidden',
        partId: 'mid',
        field: 'orientation',
        groupId: 'module:tower',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 mid）',
      },
      {
        code: 'field-change-forbidden',
        partId: 'top',
        field: 'orientation',
        groupId: 'module:tower',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 top）',
      },
    ],
    omitted: 142,
  });
  assert.equal(r.stats.evaluated, 9);
  assert.equal(r.stats.truncated, 0);
  assert.equal(r.stats.byStatus.feasible, 9);
  assert.equal(r.trials.length, 9);
  for (const trial of r.trials) {
    assert.equal(trial.kind, 'move');
    assert.equal(trial.status, 'feasible');
  }
  assert.deepEqual(r.trials[0].fieldDeltas, [
    { partId: 'base', fields: ['connection'] },
    { partId: 'mid', fields: ['connection', 'position'] },
    { partId: 'top', fields: ['position'] },
  ]);
  // top has no connection permission, yet A reports only position because internal interface is invariant.
  for (const trial of r.trials) {
    assertScopedDeltas(r, gm);
    const topDelta = trial.fieldDeltas.find((d) => d.partId === 'top');
    assert.deepEqual(topDelta.fields, ['position']);
    const baseDelta = trial.fieldDeltas.find((d) => d.partId === 'base');
    assert.deepEqual(baseDelta.fields, ['connection'], 'stationary confirmed support still reattachable (delta exposed)');
  }
});

test('C08 group scoped: accounting happens before dedup/truncation; blocked candidates spend no budget', () => {
  const gm = groupModel();
  const entries = [
    entry('mid', ['identity', 'color'], ['position', 'connection']),
    entry('top', ['identity', 'color'], ['position']),
  ];
  const req = [{ groupId: 'module:tower', memberIds: ['mid', 'top'] }];

  const scoped = trialGroupCorrections(gm, catalog, req, scopedOptions(gm, entries, { maxTrials: 4 }));
  assert.equal(scoped.ok, true);
  assert.equal(scoped.stats.evaluated, 4);
  assert.equal(scoped.stats.byStatus.feasible, 4);
  assert.equal(scoped.trials.length, 4);
  assert.equal(scoped.stats.truncated, 5, '9 permitted candidates minus 4 evaluated; 72 blocked are not queued');
  assert.ok(scoped.trials.every((t) => t.kind === 'move'));
  assert.deepEqual(scoped.fieldChecks.examined, 88);
  assert.deepEqual(scoped.fieldChecks.blocked, 72);
  assert.deepEqual(trialGroupCorrections(gm, catalog, req, scopedOptions(gm, entries, { maxTrials: 4 })), scoped);

  const legacy = trialGroupCorrections(gm, catalog, req, { maxTrials: 4 });
  assert.equal(legacy.stats.evaluated, 4);
  assert.equal(legacy.stats.truncated, 28);
  assert.deepEqual(legacy.trials.map((t) => t.kind), ['move', 'rotate', 'combined', 'move']);

  const zero = trialGroupCorrections(gm, catalog, req, scopedOptions(gm, entries, { maxTrials: 0 }));
  assert.equal(zero.ok, true);
  assert.equal(zero.stats.evaluated, 0);
  assert.equal(zero.trials.length, 0);
  assert.equal(zero.stats.truncated, 9);
  assert.equal(zero.fieldChecks.examined, 88);
  assert.equal(zero.fieldChecks.blocked, 72);
  assert.ok(zero.warnings.some((w) => w.code === 'trial-budget-zero'));
  assert.ok(zero.warnings.some((w) => w.code === 'trials-truncated'));
});

test('C09 group scoped: frozen candidates get a real exclusion; nested/alias lock facts are enforced', () => {
  const gm = groupModel();
  const frozen = trialGroupCorrections(gm, catalog, [{ groupId: 'module:tower', memberIds: ['mid', 'top'] }], scopedOptions(gm, [
    entry('mid', ['identity', 'color'], []),
    entry('top', ['identity', 'color'], []),
  ]));
  assert.equal(frozen.ok, true);
  assertFieldChecksShape(frozen.fieldChecks);
  assert.deepEqual(frozen.fieldChecks, {
    examined: 88,
    blocked: 88,
    byField: { position: 165, orientation: 144, connection: 88 },
    examples: [
      {
        code: 'field-change-forbidden',
        partId: 'mid',
        field: 'connection',
        groupId: 'module:tower',
        msg: '字段 connection 未在声明的 search 中被允许，禁止修改（零件 mid）',
      },
      {
        code: 'field-change-forbidden',
        partId: 'mid',
        field: 'orientation',
        groupId: 'module:tower',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 mid）',
      },
      {
        code: 'field-change-forbidden',
        partId: 'mid',
        field: 'position',
        groupId: 'module:tower',
        msg: '字段 position 未在声明的 search 中被允许，禁止修改（零件 mid）',
      },
      {
        code: 'field-change-forbidden',
        partId: 'top',
        field: 'orientation',
        groupId: 'module:tower',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 top）',
      },
      {
        code: 'field-change-forbidden',
        partId: 'top',
        field: 'position',
        groupId: 'module:tower',
        msg: '字段 position 未在声明的 search 中被允许，禁止修改（零件 top）',
      },
    ],
    omitted: 392,
  });
  assert.equal(frozen.stats.evaluated, 0);
  assert.equal(frozen.trials.length, 0);
  assert.deepEqual(frozen.exclusions, [{
    code: 'field-constraints-blocked',
    groupId: 'module:tower',
    msg: '字段约束阻止了全部 88 个刚体组候选（禁止字段：position, orientation, connection）',
  }]);

  // Declared module locked:true must not be bypassed by requesting the same members as branch:mid.
  const armEntries = [
    entry('mid', ['identity', 'color'], ['position', 'connection']),
    entry('tip', ['identity', 'color'], ['position']),
  ];
  const lockedArm = armModel({ lockedModule: true });
  const lockedReq = [{ groupId: 'branch:mid', memberIds: ['mid', 'tip'] }];
  const scopedLocked = trialGroupCorrections(lockedArm, catalog, lockedReq, scopedOptions(lockedArm, armEntries));
  assert.equal(scopedLocked.ok, true);
  assert.equal(scopedLocked.trials.length, 0);
  assert.equal(scopedLocked.stats.evaluated, 0);
  assert.deepEqual(scopedLocked.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });
  assert.deepEqual(scopedLocked.exclusions, [{
    code: 'group-locked',
    groupId: 'branch:mid',
    partId: 'mid',
    msg: '成员 mid 处于真值锁/显式组锁保护（模块声明显式锁 arm (locked:true)），拒绝试算',
  }]);
  // Legacy unscoped behavior is untouched.
  const legacyLocked = trialGroupCorrections(lockedArm, catalog, lockedReq, { maxTrials: 8 });
  assert.equal(legacyLocked.ok, true);
  assert.equal(legacyLocked.stats.evaluated, 8);
  assert.equal(Object.hasOwn(legacyLocked, 'fieldChecks'), false);

  const arm = armModel();
  const aliasReqA = [{ groupId: 'branch:mid', memberIds: ['mid', 'tip'] }];
  const factModule = trialGroupCorrections(arm, catalog, aliasReqA, {
    ...scopedOptions(arm, armEntries, { maxTrials: 8 }),
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'arm-fact', groupIds: ['module:arm'] }] },
  });
  assert.equal(factModule.ok, true);
  assert.equal(factModule.trials.length, 0);
  assert.equal(factModule.exclusions[0].code, 'group-locked');
  assert.ok(factModule.exclusions[0].msg.includes('observations user-confirmed 组真值锁 arm-fact'));

  const aliasReqB = [{ groupId: 'module:arm', memberIds: ['mid', 'tip'] }];
  const factBranch = trialGroupCorrections(arm, catalog, aliasReqB, {
    ...scopedOptions(arm, armEntries, { maxTrials: 8 }),
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'arm-fact2', groupIds: ['branch:mid'] }] },
  });
  assert.equal(factBranch.ok, true);
  assert.equal(factBranch.trials.length, 0);
  assert.equal(factBranch.exclusions[0].code, 'group-locked');
  assert.ok(factBranch.exclusions[0].msg.includes('observations user-confirmed 组真值锁 arm-fact2'));

  // Legacy direct call with the same observations and no field scope keeps its prior behavior.
  const legacyFact = trialGroupCorrections(arm, catalog, aliasReqB, {
    maxTrials: 8,
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'arm-fact2', groupIds: ['branch:mid'] }] },
  });
  assert.equal(legacyFact.ok, true);
  assert.equal(legacyFact.stats.evaluated, 8);
});

test('C10 all scoped APIs reject invalid sidecars fail-closed even with zero requests', () => {
  const badCases = [
    ['null', null, 'field-constraints-invalid'],
    ['undefined', undefined, 'field-constraints-invalid'],
    ['wrongDigest', { format: FORMAT, modelSha256: '0'.repeat(64), entries: [] }, 'digest-mismatch'],
    ['upperDigest', { format: FORMAT, modelSha256: 'A'.repeat(64), entries: [] }, 'digest-format-invalid'],
    ['fakeAuthority', { format: FORMAT, modelSha256: null, entries: [{ partId: 'top', authority: 'system', confirmed: [], search: ['position'] }] }, 'authority-invalid'],
    ['searchColor', null, 'search-field-unsupported'],
    ['overlap', null, 'field-overlap'],
    ['unknownPart', null, 'part-id-invalid'],
    ['duplicatePart', null, 'part-id-duplicate'],
    ['extraKey', null, 'sidecar-keys-invalid'],
  ];
  const sm = singleModel();
  for (const [label, overrideValue, expectedCode] of badCases) {
    let raw;
    let model = sm;
    if (label === 'null' || label === 'undefined') raw = overrideValue;
    else if (label === 'wrongDigest' || label === 'upperDigest' || label === 'extraKey') {
      raw = label === 'extraKey'
        ? { ...sidecarOf(sm, []), extra: 1 }
        : { ...sidecarOf(sm, []), modelSha256: overrideValue.modelSha256 };
    } else if (label === 'fakeAuthority') {
      raw = { format: FORMAT, modelSha256: digestOf(sm), entries: [{ partId: 'top', authority: 'system', confirmed: [], search: ['position'] }] };
    } else if (label === 'searchColor') raw = sidecarOf(sm, [entry('top', [], ['color'])]);
    else if (label === 'overlap') raw = sidecarOf(sm, [entry('top', ['identity'], ['identity'])]);
    else if (label === 'unknownPart') raw = sidecarOf(sm, [entry('ghost', [], [])]);
    else if (label === 'duplicatePart') raw = sidecarOf(sm, [entry('top', [], []), entry('top', [], [])]);
    const r = trialCorrections(model, catalog, [], { fieldConstraints: raw, modelSha256: digestOf(model) });
    assert.equal(r.ok, false, `${label} must fail closed`);
    assert.ok(r.errors.some((e) => e.code === expectedCode), `${label} expected ${expectedCode}, got ${JSON.stringify(r.errors)}`);
    assert.equal(r.trials.length, 0);
    assert.equal(r.stats.evaluated, 0);
    assert.deepEqual(r.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });
  }

  // Missing digest, even with zero requests.
  const noDigest = trialCorrections(sm, catalog, [], {
    fieldConstraints: sidecarOf(sm, [entry('top', ['identity'], ['position'])]),
  });
  assert.equal(noDigest.ok, false);
  assert.ok(noDigest.errors.some((e) => e.code === 'model-digest-invalid'));

  // Group + joint direct APIs reject invalid sidecars before any baseline/budget work, zero requests.
  const gm = groupModel();
  const jm = jointModel(1);
  for (const [model, kind] of [[gm, 'group'], [jm, 'joint']]) {
    const owner = kind === 'group' ? trialGroupCorrections : trialJointCorrections;
    const bad = owner(model, catalog, [], { fieldConstraints: null, modelSha256: digestOf(model) });
    assert.equal(bad.ok, false, `${kind} null sidecar`);
    assert.ok(bad.errors.some((e) => e.code === 'field-constraints-invalid'));
    assert.equal(bad.trials.length, 0);
    assert.deepEqual(bad.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });

    const stale = owner(model, catalog, [], {
      fieldConstraints: { format: FORMAT, modelSha256: '0'.repeat(64), entries: [] },
      modelSha256: digestOf(model),
    });
    assert.equal(stale.ok, false, `${kind} stale digest`);
    assert.ok(stale.errors.some((e) => e.code === 'digest-mismatch'));
    assert.equal(stale.trials.length, 0);
    assert.deepEqual(stale.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });

    const presentUndefined = owner(model, catalog, [], {
      fieldConstraints: undefined,
      modelSha256: digestOf(model),
    });
    assert.equal(presentUndefined.ok, false, `${kind} own undefined sidecar option must fail closed`);
    assert.ok(presentUndefined.errors.some((e) => e.code === 'field-constraints-invalid'));
    assert.equal(presentUndefined.trials.length, 0);
    assert.deepEqual(presentUndefined.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });

    const validEmpty = owner(model, catalog, [], scopedOptions(model, []));
    assert.equal(validEmpty.ok, true, `${kind} empty entries valid`);
    assert.deepEqual(validEmpty.errors, []);
    assert.equal(validEmpty.trials.length, 0);
    assert.deepEqual(validEmpty.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });
    assert.equal(validEmpty.warnings.some((w) => w.code === 'provenance-notice'), false);

    const validScoped = owner(model, catalog, [], scopedOptions(model, [entry(kind === 'group' ? 'mid' : 'legL', ['identity', 'color'], ['position'])]));
    assert.equal(validScoped.ok, true, `${kind} entry with zero requests`);
    assert.deepEqual(validScoped.errors, []);
    assert.equal(validScoped.trials.length, 0);
    assert.deepEqual(validScoped.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });
    assert.ok(validScoped.warnings.some((w) => w.code === 'provenance-notice' && w.msg === provenanceNotice));
  }
});

test('C11 joint scoped: move-only keeps the exact default-24 truth winner; internal interfaces need no connection permission', () => {
  const jm = jointModel(1);
  const req = jointRequest();
  const truth = jointModel(0);
  const truthPose = new Map(truth.parts.map((p) => [p.id, p]));
  const isTruth = (trial) => trial.status === 'feasible' && trial.changes.every((change) => {
    const tp = truthPose.get(change.partId);
    return JSON.stringify(change.after.at) === JSON.stringify(tp.at)
      && (change.after.rot ?? 0) === (tp.rot ?? 0)
      && (change.after.up ?? '+y') === (tp.up ?? '+y');
  });

  const legacy = trialJointCorrections(jm, catalog, req, { maxTrials: 24 });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.stats.byStatus.feasible, 24);
  const legacyTruth = legacy.trials.find(isTruth);
  assert.ok(legacyTruth, 'unscoped default-24 must contain the exact truth winner');

  const entries = [
    entry('legL', ['identity', 'color'], ['position', 'connection']),
    entry('legR', ['identity', 'color'], ['position', 'connection']),
    entry('span', ['identity', 'color', 'orientation'], ['position']),
    entry('tip', ['identity', 'color', 'orientation'], ['position']),
  ];
  const scoped = trialJointCorrections(jm, catalog, req, scopedOptions(jm, entries));
  assert.equal(scoped.ok, true);
  assert.deepEqual(scoped.errors, []);
  assertFieldChecksShape(scoped.fieldChecks);
  assert.deepEqual(scoped.fieldChecks, {
    examined: 682,
    blocked: 552,
    byField: { orientation: 2208 },
    examples: [
      {
        code: 'field-change-forbidden', partId: 'legL', field: 'orientation', groupId: 'module:legs',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 legL）',
      },
      {
        code: 'field-change-forbidden', partId: 'legR', field: 'orientation', groupId: 'module:legs',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 legR）',
      },
      {
        code: 'field-change-forbidden', partId: 'span', field: 'orientation', groupId: 'module:legs',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 span）',
      },
      {
        code: 'field-change-forbidden', partId: 'tip', field: 'orientation', groupId: 'module:legs',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 tip）',
      },
    ],
    omitted: 2204,
  });
  assert.equal(scoped.stats.evaluated, 16);
  assert.equal(scoped.stats.truncated, 0);
  assert.equal(scoped.stats.byStatus.feasible, 16);
  assert.equal(scoped.trials.length, 16);
  assert.ok(scoped.trials.every((t) => t.kind === 'move' && t.status === 'feasible'));
  const scopedTruth = scoped.trials.find(isTruth);
  assert.ok(scopedTruth, 'scoped default-24 must retain the exact truth winner');
  assert.deepEqual(scopedTruth.changes, legacyTruth.changes, 'truth winner pose must be identical to legacy winner');

  const expectedDeltas = [
    { partId: 'base', fields: ['connection'] },
    { partId: 'legL', fields: ['connection', 'position'] },
    { partId: 'legR', fields: ['connection', 'position'] },
    { partId: 'span', fields: ['position'] },
    { partId: 'tip', fields: ['position'] },
  ];
  assert.deepEqual(scoped.trials[0].fieldDeltas, expectedDeltas);
  for (const trial of scoped.trials) {
    assertScopedDeltas(scoped, jm);
    assert.deepEqual(trial.fieldDeltas.find((d) => d.partId === 'span').fields, ['position']);
    assert.deepEqual(trial.fieldDeltas.find((d) => d.partId === 'tip').fields, ['position']);
    assert.deepEqual(trial.fieldDeltas.find((d) => d.partId === 'base').fields, ['connection']);
  }
});

test('C12 joint scoped: locks/mechanisms win, frozen support blocks changed contact, budget stays deterministic', () => {
  const jm = jointModel(1);
  const req = jointRequest();
  const entries = [
    entry('legL', ['identity', 'color'], ['position', 'connection']),
    entry('legR', ['identity', 'color'], ['position', 'connection']),
    entry('span', ['identity', 'color', 'orientation'], ['position']),
    entry('tip', ['identity', 'color', 'orientation'], ['position']),
  ];

  const memberLocked = trialJointCorrections(jm, catalog, req, {
    ...scopedOptions(jm, entries, { maxTrials: 8 }),
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'leg-fact', partIds: ['legL'] }] },
  });
  assert.equal(memberLocked.ok, true);
  assert.equal(memberLocked.trials.length, 0);
  assert.equal(memberLocked.stats.evaluated, 0);
  assert.equal(memberLocked.exclusions[0].code, 'group-locked');
  assert.ok(memberLocked.exclusions[0].msg.includes('observations user-confirmed 真值锁 leg-fact'));
  assert.deepEqual(memberLocked.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });

  const mech = jointModel(1);
  mech.mechanisms = [{ id: 'hatch', type: 'removable', parts: ['tip'], offset: [0, 3, 0], evidence: ['p1'] }];
  assert.equal(validate(mech, catalog, STRICT_OPTS).ok, true);
  const mechResult = trialJointCorrections(mech, catalog, req, scopedOptions(mech, [
    entry('tip', ['identity', 'color'], ['position']),
  ], { maxTrials: 8 }));
  assert.equal(mechResult.ok, true);
  assert.equal(mechResult.trials.length, 0);
  assert.equal(mechResult.exclusions[0].code, 'joint-closure-blocked');
  assert.equal(mechResult.exclusions[0].partId, 'tip');
  assert.deepEqual(mechResult.fieldChecks, { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });

  // Explicitly freezing the stationary base's interface blocks every proposed union move on its changed contact.
  const frozenEntries = [
    entry('base', ['identity', 'color', 'position', 'orientation', 'mechanism'], []),
    ...entries,
  ];
  const baseFrozen = trialJointCorrections(jm, catalog, req, scopedOptions(jm, frozenEntries));
  assert.equal(baseFrozen.ok, true);
  assertFieldChecksShape(baseFrozen.fieldChecks);
  assert.deepEqual(baseFrozen.fieldChecks, {
    examined: 682,
    blocked: 682,
    byField: { orientation: 2208, connection: 682 },
    examples: [
      {
        code: 'field-change-forbidden', partId: 'base', field: 'connection', groupId: 'module:legs',
        msg: '字段 connection 未在声明的 search 中被允许，禁止修改（零件 base）',
      },
      {
        code: 'field-change-forbidden', partId: 'legL', field: 'orientation', groupId: 'module:legs',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 legL）',
      },
      {
        code: 'field-change-forbidden', partId: 'legR', field: 'orientation', groupId: 'module:legs',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 legR）',
      },
      {
        code: 'field-change-forbidden', partId: 'span', field: 'orientation', groupId: 'module:legs',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 span）',
      },
      {
        code: 'field-change-forbidden', partId: 'tip', field: 'orientation', groupId: 'module:legs',
        msg: '字段 orientation 未在声明的 search 中被允许，禁止修改（零件 tip）',
      },
    ],
    omitted: 2885,
  });
  assert.equal(baseFrozen.stats.evaluated, 0);
  assert.equal(baseFrozen.trials.length, 0);
  assert.deepEqual(baseFrozen.exclusions, [{
    code: 'field-constraints-blocked',
    groupId: 'module:legs',
    msg: '字段约束阻止了全部 682 个刚体组候选（禁止字段：orientation, connection）',
  }]);

  const budget = trialJointCorrections(jm, catalog, req, scopedOptions(jm, entries, { maxTrials: 4 }));
  assert.equal(budget.ok, true);
  assert.equal(budget.stats.evaluated, 4);
  assert.equal(budget.stats.byStatus.feasible, 4);
  assert.equal(budget.stats.truncated, 12, '16 permitted minus 4 evaluated; 552 blocked spend no budget');
  assert.equal(budget.trials.length, 4);
  assert.ok(budget.trials.every((t) => t.kind === 'move'));
  assert.equal(budget.fieldChecks.examined, 682);
  assert.equal(budget.fieldChecks.blocked, 552);
  assert.deepEqual(trialJointCorrections(jm, catalog, req, scopedOptions(jm, entries, { maxTrials: 4 })), budget);
});

test('C13 field guard direct: impossible proposals yield deltas, malformed candidates bail safely, color needs search, locks look up facts not dependencies', () => {
  const sm = singleModel();
  const guard = createFieldGuard(sm, catalog, scopedOptions(sm, [
    entry('top', ['identity', 'color'], ['position', 'connection']),
  ], { observations: null }));
  assert.equal(guard.active, true);
  assert.equal(guard.ok, true);
  assert.deepEqual(guard.errors, []);
  assert.deepEqual(guard.warnings, [{ code: 'provenance-notice', msg: provenanceNotice }]);
  assert.deepEqual(guard.fieldChecks(), { examined: 0, blocked: 0, byField: {}, examples: [], omitted: 0 });

  const goodAfter = {
    part: '3004', at: [1, 3, 0], rot: 0, up: '+y', snot: 0, rootAt: [1, 3, 0],
    snap: { on: 'base', stud: 1, receptor: 0 },
  };
  const good = guard.checkCandidate([{ partId: 'top', after: goodAfter }], { targetId: 'top' });
  assert.equal(good.status, 'ok');
  assert.deepEqual(good.deltas, [
    { partId: 'base', fields: ['connection'] },
    { partId: 'top', fields: ['connection', 'position'] },
  ]);

  // A physically impossible but structurally well-formed pose still yields deltas (physical gates decide feasibility).
  const impossible = guard.checkCandidate([{
    partId: 'top',
    after: {
      part: '3004', at: [50, 3, 0], rot: 0, up: '+y', snot: 0, rootAt: [50, 3, 0],
      snap: { on: 'base', stud: 0, receptor: 0 },
    },
  }], { targetId: 'top' });
  assert.equal(impossible.status, 'ok', 'impossible geometry is not malformed data');
  assert.ok(impossible.deltas.some((d) => d.partId === 'top' && d.fields.includes('position')));
  assert.equal(guard.bailed, false);
  assert.deepEqual(guard.fieldChecks(), { examined: 2, blocked: 0, byField: {}, examples: [], omitted: 0 });

  // Malformed candidate (missing geometry) must bail safely and stop further verification.
  const malformed = guard.checkCandidate([{ partId: 'top', after: { part: '3004', at: [0, 3] } }], { targetId: 'top' });
  assert.equal(malformed.status, 'unverifiable');
  assert.equal(guard.bailed, true);
  assert.equal(guard.bailIssues.length, 1);
  assert.equal(guard.bailIssues[0].code, 'field-delta-unverified');
  assert.equal(guard.bailIssues[0].partId, 'top');
  assert.match(guard.bailIssues[0].msg, /invalid-after-geometry/);
  assert.equal(guard.fieldChecks().examined, 3);
  const afterBail = guard.checkCandidate([{ partId: 'top', after: goodAfter }], { targetId: 'top' });
  assert.equal(afterBail.status, 'unverifiable');
  assert.equal(guard.fieldChecks().examined, 3, 'no further inspections after bail');

  const broken = createFieldGuard(sm, catalog, scopedOptions(sm, []));
  assert.equal(broken.active, true);
  assert.equal(broken.ok, true);
  assert.deepEqual(broken.warnings, []);
  assert.equal(broken.checkCandidate('nope', {}).status, 'unverifiable');
  assert.equal(broken.bailed, true);
  assert.equal(broken.bailIssues[0].code, 'field-changes-invalid');

  const unknown = createFieldGuard(sm, catalog, scopedOptions(sm, []));
  assert.equal(unknown.checkCandidate([{ partId: 'ghost', after: goodAfter }], {}).status, 'unverifiable');
  assert.equal(unknown.bailIssues[0].code, 'field-changes-invalid');

  // A accepts explicit color for detection; color can never be declared searchable, so it stays forbidden.
  const colorGuard = createFieldGuard(sm, catalog, scopedOptions(sm, [entry('top', ['identity'], [])]));
  const colorResult = colorGuard.checkCandidate([{
    partId: 'top',
    after: {
      part: '3004', at: [0, 3, 0], rot: 0, up: '+y', snot: 0, rootAt: [0, 3, 0],
      snap: { on: 'base', stud: 0, receptor: 0 }, color: 99,
    },
  }], { targetId: 'top' });
  assert.equal(colorResult.status, 'blocked');
  assert.deepEqual(colorResult.violations, [{ partId: 'top', field: 'color' }]);
  assert.deepEqual(colorGuard.fieldChecks(), {
    examined: 1,
    blocked: 1,
    byField: { color: 1 },
    examples: [{
      code: 'field-change-forbidden',
      partId: 'top',
      field: 'color',
      targetId: 'top',
      msg: '字段 color 未在声明的 search 中被允许，禁止修改（零件 top）',
    }],
    omitted: 0,
  });

  // Guard-side legacy lock lookup: user facts + explicit container/group locks, never dependency or confirmed-support locks.
  const arm = armModel();
  const armFacts = createFieldGuard(arm, catalog, scopedOptions(arm, [], {
    observations: {
      lockedFacts: [
        { authority: 'user-confirmed', key: 'fact-mid', partIds: ['mid'] },
        { authority: 'user-confirmed', key: 'fact-branch', groupIds: ['branch:mid'] },
      ],
    },
  }));
  assert.equal(armFacts.active, true);
  assert.equal(armFacts.ok, true);
  assert.match(armFacts.lockedReason('mid'), /真值锁 fact-mid/);
  assert.match(armFacts.lockedReason('tip'), /组真值锁 fact-branch/);
  assert.equal(armFacts.lockedReason('base'), null);

  const armLocked = armModel({ lockedModule: true });
  const containerGuard = createFieldGuard(armLocked, catalog, scopedOptions(armLocked, []));
  assert.equal(containerGuard.ok, true);
  assert.match(containerGuard.lockedReason('tip'), /模块声明显式锁 arm \(locked:true\)/);
  assert.equal(containerGuard.lockedReason('base'), null);

  const gm = groupModel();
  const dependencyGuard = createFieldGuard(gm, catalog, scopedOptions(gm, []));
  assert.equal(dependencyGuard.ok, true);
  // base is status:confirmed and mid is a snap dependency parent, but neither is a manual/group lock.
  assert.equal(dependencyGuard.lockedReason('base'), null);
  assert.equal(dependencyGuard.lockedReason('mid'), null);
  assert.equal(dependencyGuard.lockedReason('top'), null);

  const explicit = chainModel();
  explicit.lockedGroupIds = ['branch:mid'];
  const explicitGuard = createFieldGuard(explicit, catalog, scopedOptions(explicit, []));
  assert.equal(explicitGuard.ok, true);
  assert.match(explicitGuard.lockedReason('tip'), /模型显式组锁 lockedGroupIds branch:mid/);
  assert.equal(explicitGuard.lockedReason('base'), null);
});
