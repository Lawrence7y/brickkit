# 最小 Holdout 盲测框架 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不伪造真实留出数据的前提下，建立可机器判定的 holdout 声明、受控评测、一次性账本、跨基准防泄漏和尺度锚点链路，使“未采集”只能诚实返回 pending，不能冒充盲测通过。

**Architecture:** 新增独立 `brickkit-holdout-plan/1` 与纯函数模块 `src/core/optimize/holdout.js`；dataset/1 仅增加可选 `expectedDims` 与缺失字段告警；新增 `tools/eval-holdout.mjs` 组合现有 dataset 校验、`eval-gt`、`runDiff` 和 scale gate；ledger 使用 append-only JSONL。优化器入口继续只读 dev，holdout 只能通过带 oneShot 凭据的 `evaluationView` 消费。

**Tech Stack:** Node.js 22、ES Modules、node:test、现有 dataset/eval-gt/diff/scale-gate、JSONL ledger。

---

## File Structure

- Create: `src/core/optimize/holdout.js` — holdout plan 校验、readiness、evaluationView、跨 bench 泄漏、尺度锚统计。
- Create: `tools/eval-holdout.mjs` — 一次性留出评测运行器与报告/ledger。
- Create: `bench/fixtures/holdout.plan.v1.json` — “已声明、未采集”的诚实夹具。
- Create: `bench/fixtures/holdout.run.v1.ledger.jsonl` — 空 ledger。
- Create: `test/holdout-honesty.test.mjs`
- Create: `test/scale-holdout-binding.test.mjs`
- Modify: `src/core/optimize/dataset.js` — `expectedDims` 校验、`photo-kind-missing`、`leakage-check-weakened`。
- Modify: `src/core/optimize/index.js` — re-export holdout 模块。
- Modify: `tools/eval-dataset.mjs` — `--report`、`--holdout-status`，补齐 USAGE。
- Modify: `tools/bench-model-tiers.mjs` — `--dataset` 输入侧 holdout 硬拦截。
- Modify: `tools/photo-loop/cli-args.mjs` — `--dataset`、`--object-id`，从 dataset 读取 `expectedDims` 并拒绝 holdout 进入优化/修订。
- Modify: `tools/photo-loop/gates.mjs` — session 状态汇总 scale。
- Modify: `bench/fixtures/dataset.dev.v1.json` — 为已知模型对象补 `expectedDims`。
- Modify: `test/optimize-dataset.test.mjs`
- Modify: `test/eval-gt-and-tiers.test.mjs`
- Modify: `docs/eval-dataset-schema.md`
- Modify: `docs/eval-dataset-collection-checklist.md`
- Modify: `docs/photo-benchmark-implementation.md`
- Create: `docs/holdout-run-protocol.md`

## Dependency

本计划依赖《自动复原绝对尺度修复》中的 `evaluateScaleBundle` 与 photo-loop scale 阶段。若先执行本计划，可暂时使用 `evaluateScaleGate` 完成对象级尺度检查，后续再切换为组合 gate。

---

### Task 1: Holdout plan schema 与 readiness

**Files:**
- Create: `src/core/optimize/holdout.js`
- Create: `test/holdout-honesty.test.mjs`
- Modify: `src/core/optimize/index.js`

- [ ] **Step 1: Write the failing test**

```js
// test/holdout-honesty.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOLDOUT_PLAN_SCHEMA, validateHoldoutPlan, holdoutReadiness,
} from '../src/core/optimize/holdout.js';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';

const photo = (id = 'p1') => ({
  id, file: `photos/${id}.png`, kind: 'exterior', azimuth: 0, elevation: 0,
  roll: 0, poseSource: 'measured', sha256: 'a'.repeat(64), maskReviewed: true, role: 'appearance',
});
const object = (over = {}) => ({
  objectId: 'obj-1', familyId: 'fam-1', sourceType: 'real-photo', capturedAt: '2026-12-03',
  split: 'dev', photos: [photo()], truth: { level: 'appearance-only', source: 'visual-only' }, ...over,
});
const dataset = (objects) => ({ schema: DATASET_SCHEMA, id: 'ds', createdAt: '2026-12-03', objects });
const plan = (over = {}) => ({
  schema: HOLDOUT_PLAN_SCHEMA, status: 'declared',
  families: [{
    familyId: 'fam-1', plannedObjectIds: ['obj-1'], plannedSourceType: 'real-photo',
    plannedTruthLevel: 'part-bom', sealedBy: 'collector', sealedAt: '2026-12-03T00:00:00Z', note: '尚未采集',
  }],
  ...over,
});

test('合法 declared plan 通过，但 readiness 必须是 holdout-not-collected', () => {
  assert.equal(validateHoldoutPlan(plan()).ok, true);
  const r = holdoutReadiness(dataset([object()]), plan());
  assert.equal(r.state, 'declared');
  assert.equal(r.verdict, 'holdout-not-collected');
  assert.equal(r.scoringCapabilities.perPart, false);
});

test('plan schema 错误必须 invalid', () => {
  const r = validateHoldoutPlan(plan({ schema: 'brickkit-holdout-plan/2' }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'holdout-plan-schema-unsupported'));
});

test('declared plan 与 dev 同 family 是泄漏，不得变成 collected', () => {
  const r = holdoutReadiness(dataset([object()]), plan({ status: 'collected' }));
  assert.equal(r.state, 'invalid');
  assert.ok(r.reasons.some((x) => x.includes('fam-1')));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/holdout-honesty.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Write minimal implementation**

```js
// src/core/optimize/holdout.js
import { DATASET_SCHEMA, SOURCE_TYPES, TRUTH_LEVELS, objectsOf, objectSplitOf, detectGroupLeakage } from './dataset.js';
import { normalizeDims } from '../convert/scale-gate.js';

export const HOLDOUT_PLAN_SCHEMA = 'brickkit-holdout-plan/1';
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

export function validateHoldoutPlan(plan) {
  const errors = [];
  if (!isObj(plan)) return { ok: false, errors: [{ code: 'holdout-plan-missing', msg: 'plan 必须是对象', path: '' }] };
  if (plan.schema !== HOLDOUT_PLAN_SCHEMA) errors.push({ code: 'holdout-plan-schema-unsupported', msg: `schema 应为 ${HOLDOUT_PLAN_SCHEMA}`, path: 'schema' });
  if (!['declared', 'collected'].includes(plan.status)) errors.push({ code: 'holdout-plan-status-invalid', msg: 'status 必须是 declared / collected', path: 'status' });
  if (!Array.isArray(plan.families)) errors.push({ code: 'holdout-plan-families-missing', msg: 'families 必须是数组', path: 'families' });
  else plan.families.forEach((f, i) => {
    const p = `families[${i}]`;
    if (!isObj(f)) { errors.push({ code: 'holdout-plan-family-invalid', msg: 'family 必须是对象', path: p }); return; }
    if (!nonEmpty(f.familyId)) errors.push({ code: 'holdout-plan-family-id-missing', msg: '缺少 familyId', path: `${p}.familyId` });
    if (!Array.isArray(f.plannedObjectIds) || !f.plannedObjectIds.every(nonEmpty)) errors.push({ code: 'holdout-plan-objects-invalid', msg: 'plannedObjectIds 必须是非空字符串数组', path: `${p}.plannedObjectIds` });
    if (!SOURCE_TYPES.includes(f.plannedSourceType)) errors.push({ code: 'holdout-plan-source-invalid', msg: 'plannedSourceType 非法', path: `${p}.plannedSourceType` });
    if (!TRUTH_LEVELS.includes(f.plannedTruthLevel)) errors.push({ code: 'holdout-plan-truth-invalid', msg: 'plannedTruthLevel 非法', path: `${p}.plannedTruthLevel` });
    if (!nonEmpty(f.sealedBy) || !nonEmpty(f.sealedAt)) errors.push({ code: 'holdout-plan-seal-missing', msg: 'sealedBy/sealedAt 必填', path: p });
  });
  return { ok: errors.length === 0, errors };
}

export function holdoutReadiness(manifest, plan) {
  const pv = validateHoldoutPlan(plan);
  const dv = manifest?.schema === DATASET_SCHEMA;
  const leakage = detectGroupLeakage(manifest);
  const holdoutObjects = objectsOf(manifest).filter((o) => objectSplitOf(o) === 'holdout');
  const reasons = [];
  if (!pv.ok) reasons.push(...pv.errors.map((e) => `${e.path}:${e.code}`));
  if (!dv) reasons.push('dataset-schema-invalid');
  if (!leakage.ok) reasons.push(...leakage.leaks.map((l) => `${l.code}:${l.objectId}`));
  if (plan?.status !== 'collected') reasons.push('holdout-plan-status-declared');
  if (holdoutObjects.length === 0) reasons.push('holdout-objects-empty');
  if (pv.ok && plan.status === 'collected') {
    const planned = new Set(plan.families.flatMap((f) => f.plannedObjectIds));
    for (const o of holdoutObjects) if (!planned.has(o.objectId)) reasons.push(`holdout-object-not-planned:${o.objectId}`);
    const devFamilies = new Set(objectsOf(manifest).filter((o) => objectSplitOf(o) === 'dev').map((o) => o.familyId));
    for (const f of plan.families) if (devFamilies.has(f.familyId)) reasons.push(`holdout-plan-family-in-dev:${f.familyId}`);
  }
  const state = !pv.ok || !dv || !leakage.ok ? 'invalid' : (plan?.status === 'collected' && holdoutObjects.length ? 'collected' : (plan ? 'declared' : 'absent'));
  const levels = new Set(holdoutObjects.map((o) => o.truth?.level));
  return {
    state,
    verdict: state === 'collected' ? 'holdout-ready' : 'holdout-not-collected',
    families: plan?.families ?? [],
    holdoutObjects: holdoutObjects.length,
    scaleAnchors: summarizeScaleAnchors(manifest),
    scoringCapabilities: {
      appearance: holdoutObjects.length > 0,
      perPart: levels.has('part-bom') || levels.has('connection-graph') || levels.has('physical-build'),
      connectionGraph: levels.has('connection-graph') || levels.has('physical-build'),
      physicalBuild: levels.has('physical-build'),
    },
    reasons,
  };
}

export function summarizeScaleAnchors(manifest) {
  const rows = objectsOf(manifest).map((o) => ({ objectId: o.objectId, split: objectSplitOf(o), dims: normalizeDims(o.expectedDims) }));
  return {
    total: rows.length,
    withExpectedDims: rows.filter((r) => r.dims).length,
    withoutExpectedDims: rows.filter((r) => !r.dims).length,
    objects: rows,
  };
}
```

在 `src/core/optimize/index.js` 加入：

```js
export * from './holdout.js';
```

- [ ] **Step 4: Run tests**

Run: `node --test test/holdout-honesty.test.mjs`
Expected: 3/3 PASS。

- [ ] **Step 5: Commit (only after user authorization)**

```bash
git add src/core/optimize/holdout.js src/core/optimize/index.js test/holdout-honesty.test.mjs
git commit -m "feat(eval): add holdout plan readiness"
```

---

### Task 2: Dataset 尺寸锚与诚实告警

**Files:**
- Modify: `src/core/optimize/dataset.js:20,160-227`
- Modify: `bench/fixtures/dataset.dev.v1.json`
- Modify: `test/optimize-dataset.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
test('expectedDims 非法必须报错，合法时不改变既有统计', () => {
  const bad = expectError(dataset([object({ expectedDims: { xStuds: 10, zStuds: 10 } })]), 'expected-dims-invalid');
  assert.equal(bad.stats.objects, 1);
  const good = validateDataset(dataset([object({ expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 } })]));
  assert.equal(good.ok, true);
  assert.deepEqual(good.warnings, []);
});

test('缺 kind / sha256 必须显式告警', () => {
  const p = photo(); delete p.kind; delete p.sha256;
  const r = expectWarning(dataset([object({ photos: [p] })]), 'photo-kind-missing');
  assert.ok(hasCode(r.warnings, 'leakage-check-weakened'));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/optimize-dataset.test.mjs`
Expected: FAIL。

- [ ] **Step 3: Implement validation and warnings**

在 `src/core/optimize/dataset.js` 顶部加入：

```js
import { normalizeDims } from '../convert/scale-gate.js';
```

在 object 的 truth 校验后加入：

```js
if (object.expectedDims !== undefined) {
  if (!normalizeDims(object.expectedDims)) {
    err('expected-dims-invalid', `${op}.expectedDims 必须是 {xStuds,zStuds,yPlates} 且每轴 > 0`, `${op}.expectedDims`);
  }
}
```

在 photo 的 `sha256` 校验后加入：

```js
if (!nonEmptyString(photo.kind)) {
  warn('photo-kind-missing', `${pp} 缺少 kind：是否参与打分/姿态判定将不明确`, `${pp}.kind`);
}
if (photo.sha256 === undefined || photo.sha256 === null || photo.sha256 === '') {
  warn('leakage-check-weakened', `${pp} 缺少 sha256：跨 split 图片泄漏检查被弱化`, `${pp}.sha256`);
}
```

- [ ] **Step 4: Update dev fixture dimensions**

为 `bench/fixtures/dataset.dev.v1.json` 中已知绑定模型的对象加入：

```json
"expectedDims": { "xStuds": 8, "zStuds": 8, "yPlates": 29 },
"scaleReferenceNote": "synthetic-render-of-known-model:examples/cottage.brick.json"
```

mecha 对象使用：

```json
"expectedDims": { "xStuds": 12, "zStuds": 6, "yPlates": 29 },
"scaleReferenceNote": "synthetic-render-of-known-model:examples/mecha.brick.json"
```

若 fixture 中存在 lantern 真实对象，可加入 `10×10×36`，并在 note 中写明来源为仓库真值模型/实物测量记录；不得给未知真实对象猜尺寸。

- [ ] **Step 5: Run tests**

Run: `node --test test/optimize-dataset.test.mjs test/holdout-honesty.test.mjs`
Expected: PASS。既有 41 条 dataset 测试保持通过，新增 warning 只在对应缺失场景出现。

- [ ] **Step 6: Commit (only after user authorization)**

```bash
git add src/core/optimize/dataset.js bench/fixtures/dataset.dev.v1.json test/optimize-dataset.test.mjs
git commit -m "feat(eval): register expected dimensions and honesty warnings"
```

---

### Task 3: evaluationView 与跨 bench 防泄漏

**Files:**
- Modify: `src/core/optimize/holdout.js`
- Modify: `test/holdout-honesty.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
test('evaluationView 必须持 oneShot 凭据，且只接受 holdout', () => {
  const ds = dataset([object({ split: 'holdout', truth: { level: 'part-bom', source: 'count', modelPath: 'truth/obj-1.brick.json' } })]);
  const denied = evaluationView(ds, { objectId: 'obj-1' });
  assert.equal(denied.ok, false);
  assert.ok(denied.reasons.includes('attestation-required'));

  const devDenied = evaluationView(dataset([object()]), { objectId: 'obj-1', attestation: { oneShot: true, runId: 'r1' } });
  assert.equal(devDenied.ok, false);
  assert.ok(devDenied.reasons.includes('not-holdout'));

  const ok = evaluationView(ds, { objectId: 'obj-1', attestation: { oneShot: true, runId: 'r1' } });
  assert.equal(ok.ok, true);
  assert.equal(ok.photos.length, 1);
  assert.equal(ok.truth.modelPath, 'truth/obj-1.brick.json');
});

test('linkBenchManifest 抓出 holdout 照片/模型被 bench 引用', () => {
  const ds = dataset([object({
    split: 'holdout',
    photos: [photo('hold-p1')],
    truth: { level: 'part-bom', source: 'count', modelPath: 'truth/obj-1.brick.json' },
  })]);
  const bench = {
    model: { path: 'truth/obj-1.brick.json' },
    photos: { files: [{ path: 'photos/hold-p1.png' }] },
  };
  const r = linkBenchManifest(ds, bench);
  assert.equal(r.ok, false);
  assert.ok(r.leaks.some((l) => l.code === 'holdout-model-in-bench'));
  assert.ok(r.leaks.some((l) => l.code === 'holdout-photo-in-bench'));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/holdout-honesty.test.mjs`
Expected: FAIL with missing exports。

- [ ] **Step 3: Implement functions**

在 `src/core/optimize/holdout.js` 加入：

```js
export function evaluationView(manifest, { objectId, attestation } = {}) {
  const object = objectsOf(manifest).find((o) => o.objectId === objectId);
  if (!object) return { ok: false, objectId, photos: [], truth: null, reasons: ['object-not-found'] };
  if (objectSplitOf(object) !== 'holdout') return { ok: false, objectId, photos: [], truth: null, reasons: ['not-holdout'] };
  if (!attestation || attestation.oneShot !== true || !nonEmpty(attestation.runId)) {
    return { ok: false, objectId, photos: [], truth: null, reasons: ['attestation-required'] };
  }
  return {
    ok: true,
    objectId,
    runId: attestation.runId,
    photos: Array.isArray(object.photos) ? object.photos : [],
    truth: object.truth ?? null,
    expectedDims: normalizeDims(object.expectedDims),
    reasons: [],
  };
}

export function linkBenchManifest(manifest, benchManifest) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const holdoutPhotos = new Set();
  const holdoutModels = new Set();
  for (const o of objectsOf(manifest)) {
    if (objectSplitOf(o) !== 'holdout') continue;
    for (const p of Array.isArray(o.photos) ? o.photos : []) if (nonEmpty(p.file)) holdoutPhotos.add(norm(p.file));
    if (nonEmpty(o.truth?.modelPath)) holdoutModels.add(norm(o.truth.modelPath));
  }
  const benchPhotos = new Set((benchManifest?.photos?.files || []).map((f) => norm(f.path)).filter(Boolean));
  const benchModels = new Set();
  if (nonEmpty(benchManifest?.model?.path)) benchModels.add(norm(benchManifest.model.path));
  const leaks = [];
  for (const p of holdoutPhotos) if (benchPhotos.has(p)) leaks.push({ code: 'holdout-photo-in-bench', target: p });
  for (const m of holdoutModels) if (benchModels.has(m)) leaks.push({ code: 'holdout-model-in-bench', target: m });
  return { ok: leaks.length === 0, leaks };
}
```

- [ ] **Step 4: Run tests**

Run: `node --test test/holdout-honesty.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit (only after user authorization)**

```bash
git add src/core/optimize/holdout.js test/holdout-honesty.test.mjs
git commit -m "feat(eval): add controlled holdout evaluation view"
```

---

### Task 4: 一次性 ledger 与 eval-holdout 运行器

**Files:**
- Create: `tools/eval-holdout.mjs`
- Create: `bench/fixtures/holdout.plan.v1.json`
- Create: `bench/fixtures/holdout.run.v1.ledger.jsonl`
- Create: `test/holdout-honesty.test.mjs`

- [ ] **Step 1: Write the failing CLI test**

```js
test('未采集 holdout 必须 exit 4，报告 verdict=holdout-not-collected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-'));
  const ds = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  const report = path.join(dir, 'report.json');
  fs.writeFileSync(ds, JSON.stringify(dataset([object()])));
  fs.writeFileSync(planPath, JSON.stringify(plan()));
  const r = spawnSync(process.execPath, [
    path.join(ROOT, 'tools/eval-holdout.mjs'), '--dataset', ds, '--plan', planPath,
    '--ledger', path.join(dir, 'ledger.jsonl'), '--report', report, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 4, r.stderr || r.stdout);
  const body = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(body.verdict, 'holdout-not-collected');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/holdout-honesty.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `tools/eval-holdout.mjs`。

- [ ] **Step 3: Implement runner**

```js
// tools/eval-holdout.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';
import { runDiff } from '../src/core/diff.js';
import { computeModelSpan } from '../src/core/convert/layer-profile.js';
import { evaluateScaleGate } from '../src/core/convert/scale-gate.js';
import { validateDataset, detectGroupLeakage, summarizeCoverage } from '../src/core/optimize/dataset.js';
import { holdoutReadiness, evaluationView, linkBenchManifest } from '../src/core/optimize/holdout.js';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `用法：node tools/eval-holdout.mjs --dataset <ds.json> --plan <plan.json> [--pred <model> --run-id <id>] [--report <out.json>] [--ledger <file.jsonl>] [--rubric <json>] [--no-diff] [--json]`;
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
const has = (name) => args.includes(`--${name}`);
const readJson = (p) => JSON.parse(fs.readFileSync(path.resolve(ROOT, p), 'utf8'));
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };
const sha = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');

if (has('help') || !flag('dataset') || !flag('plan')) { console.log(USAGE); process.exit(2); }

const dataset = readJson(flag('dataset'));
const plan = readJson(flag('plan'));
const reportPath = path.resolve(ROOT, flag('report') || 'out/holdout-report.json');
const ledgerPath = path.resolve(ROOT, flag('ledger') || 'bench/fixtures/holdout.run.v1.ledger.jsonl');
const validation = validateDataset(dataset);
const leakage = detectGroupLeakage(dataset);
const readiness = holdoutReadiness(dataset, plan);
const rubric = flag('rubric') ? readJson(flag('rubric')) : {
  minPartF1: 0.8, minDiffScore: 0.6, requireStructuralGate: true, scaleTolerance: 0.15, minVolumeRatio: 0.55,
};
const benchDir = path.join(ROOT, 'bench/manifests');
const benchLeaks = fs.existsSync(benchDir)
  ? fs.readdirSync(benchDir).filter((f) => f.endsWith('.json')).flatMap((f) => linkBenchManifest(dataset, readJson(path.join(benchDir, f))).leaks)
  : [];

const baseReport = {
  schema: 'brickkit-holdout-report/1', generatedAt: new Date().toISOString(),
  dataset: dataset.id, plan: plan.id ?? null, validation, leakage, readiness, benchLeaks,
  coverage: summarizeCoverage(dataset), rubricDigest: sha(rubric),
};

if (validation.errors.length || leakage.leaks.length || benchLeaks.length) {
  writeJson(reportPath, { ...baseReport, verdict: 'holdout-blocked' });
  if (has('json')) console.log(JSON.stringify(baseReport, null, 2));
  process.exit(1);
}
if (readiness.verdict !== 'holdout-ready') {
  writeJson(reportPath, { ...baseReport, verdict: 'holdout-not-collected' });
  if (has('json')) console.log(JSON.stringify({ verdict: 'holdout-not-collected', readiness }, null, 2));
  process.exit(4);
}
if (!flag('pred') || !flag('run-id')) { console.error('collected holdout 需要 --pred 与 --run-id'); process.exit(2); }

const ledger = fs.existsSync(ledgerPath)
  ? fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  : [];
const runId = flag('run-id');
const holdoutObjects = dataset.objects.filter((o) => o.split === 'holdout');
const consumed = new Set(ledger.flatMap((e) => e.familyIds || []));
if (ledger.some((e) => e.runId === runId) || holdoutObjects.some((o) => consumed.has(o.familyId))) {
  writeJson(reportPath, { ...baseReport, verdict: 'holdout-already-consumed', runId });
  process.exit(2);
}

const cat = { parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts) };
const pred = readJson(flag('pred'));
const results = [];
for (const object of holdoutObjects) {
  const view = evaluationView(dataset, { objectId: object.objectId, attestation: { oneShot: true, runId } });
  if (!view.ok) { results.push({ objectId: object.objectId, ok: false, reasons: view.reasons }); continue; }
  const truth = view.truth?.modelPath ? readJson(view.truth.modelPath) : null;
  const gt = truth ? evaluateAgainstGroundTruth(pred, truth, cat) : null;
  const builtSpan = (() => {
    try { const s = computeModelSpan(pred, cat); return { xStuds: s.xStuds, zStuds: s.zStuds, yPlates: s.yPlates }; } catch { return null; }
  })();
  const scale = view.expectedDims
    ? evaluateScaleGate({ reconstructed: builtSpan, expected: view.expectedDims, tolerance: rubric.scaleTolerance, minVolumeRatio: rubric.minVolumeRatio })
    : { ok: false, skipped: 'expected-dims-missing' };
  let diff = null;
  if (!has('no-diff') && view.photos.length) {
    const report = await runDiff(pred, cat, { photos: view.photos }, ROOT, {
      outDir: path.join(path.dirname(reportPath), `${object.objectId}-diff`), mode: 'joint',
    });
    diff = { score: report.overall?.score ?? null, structuralGate: report.structuralGate ?? null };
  }
  const partF1 = gt?.partIdentity?.strict?.f1 ?? null;
  const ok = (!truth || partF1 >= rubric.minPartF1)
    && (!scale.skipped ? scale.ok : true)
    && (!diff || (diff.score >= rubric.minDiffScore && (!rubric.requireStructuralGate || diff.structuralGate?.passed === true)));
  results.push({ objectId: object.objectId, familyId: object.familyId, ok, partF1, scale, diff });
}
const passed = results.every((r) => r.ok);
const entry = { runId, at: new Date().toISOString(), rubricDigest: baseReport.rubricDigest, familyIds: holdoutObjects.map((o) => o.familyId), verdict: passed ? 'passed' : 'failed', results };
fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
fs.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`);
writeJson(reportPath, { ...baseReport, runId, verdict: passed ? 'blind-test-passed' : 'blind-test-failed', results });
if (has('json')) console.log(JSON.stringify({ verdict: passed ? 'blind-test-passed' : 'blind-test-failed', results }, null, 2));
process.exit(passed ? 0 : 1);
```

实现时保持与尺度修复计划 Task 5 的 scale gate 口径一致。

- [ ] **Step 4: Create honest fixtures**

`bench/fixtures/holdout.plan.v1.json`：

```json
{
  "schema": "brickkit-holdout-plan/1",
  "id": "holdout.plan.v1",
  "status": "declared",
  "families": [],
  "note": "尚未采集任何隔离 holdout 实物；空 families 是诚实的 pending 状态。"
}
```

`bench/fixtures/holdout.run.v1.ledger.jsonl` 创建为空文件。

- [ ] **Step 5: Run tests**

Run: `node --test test/holdout-honesty.test.mjs`
Expected: PASS。未采集路径 exit 4，且不写 ledger。

- [ ] **Step 6: Commit (only after user authorization)**

```bash
git add tools/eval-holdout.mjs bench/fixtures/holdout.plan.v1.json bench/fixtures/holdout.run.v1.ledger.jsonl test/holdout-honesty.test.mjs
git commit -m "feat(eval): add one-shot holdout runner and ledger"
```

---

### Task 5: 优化器/档位评测/photo-loop 输入侧防泄漏

**Files:**
- Modify: `tools/bench-model-tiers.mjs:19-29,295-438`
- Modify: `tools/photo-loop/cli-args.mjs`
- Modify: `tools/photo-loop/gates.mjs:513-611`
- Modify: `test/eval-gt-and-tiers.test.mjs`
- Modify: `test/scale-holdout-binding.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
// 先将 test/eval-gt-and-tiers.test.mjs 现有 bench-model-tiers import 加入 runPlaybookSuiteBenchmark。
test('档位评测带 --dataset 时，holdout 输入必须在 MCP 前被拒', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-tier-holdout-'));
  const dsPath = path.join(dir, 'dataset.json');
  fs.writeFileSync(dsPath, JSON.stringify({
    schema: DATASET_SCHEMA, id: 'holdout-test', createdAt: '2026-12-03',
    objects: [{
      objectId: 'hold-cottage', familyId: 'cottage-holdout', sourceType: 'real-photo',
      capturedAt: '2026-12-03', split: 'holdout',
      photos: [{ id: 'p1', file: 'photos/p1.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, poseSource: 'measured', sha256: 'a'.repeat(64), maskReviewed: true, role: 'appearance' }],
      truth: { level: 'part-bom', source: 'test', modelPath: 'examples/cottage.brick.json' },
    }],
  }));
  const bench = await runPlaybookSuiteBenchmark({ datasetPath: dsPath });
  assert.equal(bench.ok, false);
  assert.equal(bench.failureStage, 'holdout-exposed');
  assert.equal(bench.tiers.length, 0);
});
```

```js
test('photo-loop dataset 的 expectedDims 流入 scale gate', () => {
  const opts = parseArgs(['s1', 'validate', '--dataset', 'bench/fixtures/dataset.dev.v1.json', '--object-id', 'mecha-synthetic-01']);
  assert.deepEqual(opts.expectedDims, { xStuds: 12, zStuds: 6, yPlates: 29 });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/eval-gt-and-tiers.test.mjs test/scale-holdout-binding.test.mjs`
Expected: FAIL。

- [ ] **Step 3: Implement bench-model-tiers guard**

在 `FAILURE_STAGES` 加入 `'holdout-exposed'`。

在 `runPlaybookSuiteBenchmark` 参数加入 `datasetPath = null`，在 `suiteSpecs` 定义后、任何 tracer/MCP 调用前加入：

```js
if (datasetPath) {
  const dataset = readJSON(datasetPath);
  const guard = assertOptimizerInputSplit(dataset, {
    objectIds: suiteSpecs.map((s) => s.objectId).filter(Boolean),
    photoIds: suiteSpecs.flatMap((s) => s.photoIds || []),
    modelPaths: suiteSpecs.flatMap((s) => [s.predPath, s.gtPath]).filter(Boolean),
  });
  if (!guard.ok) return { ok: false, schema: 'brickkit-tier-bench/1', failureStage: 'holdout-exposed', violations: guard.violations, tiers: [] };
}
```

- [ ] **Step 4: Implement photo-loop dataset anchor**

在 `tools/photo-loop/cli-args.mjs` 加入 `--dataset` 与 `--object-id` 解析。解析完成后：

```js
if (datasetPath && objectId) {
  const dataset = JSON.parse(fs.readFileSync(path.resolve(datasetPath), 'utf8'));
  const guard = assertOptimizerInputSplit(dataset, { objectIds: [objectId] });
  if (!guard.ok) throw new PhotoLoopError('holdout-exposed', 'holdout 对象不得进入 photo-loop 优化/修订；请使用 tools/eval-holdout.mjs', { status: 1 });
  const object = dataset.objects.find((o) => o.objectId === objectId);
  if (!expectedDims && object?.expectedDims) expectedDims = object.expectedDims;
}
```

在 `summarizeSession` 中读取最新 validate run 的 `scale.json`，传给 `evaluateExportGate` 与 `deriveLoopState`，并写入 `status.json`：

```js
const scaleRun = validateRun?.scale ?? (validateRun?.dir ? readJsonSafe(path.join(validateRun.dir, 'scale.json'))?.scale : null);
const scale = scaleRun?.scale ?? scaleRun ?? null;
// 传入 gate/deriveLoopState，并在 status 中加入 scale
```

- [ ] **Step 5: Extend eval-dataset CLI**

在 `tools/eval-dataset.mjs` 增加：

- `--report <file>`：写 coverage/validation/leakage/scaleAnchors JSON。
- `--holdout-status <plan.json>`：调用 `holdoutReadiness` 并打印/返回。
- USAGE 补齐 `--check-inputs`。

退出码保持：error/leakage 为 1；holdout pending 由 `eval-holdout` 专属 exit 4 表达，`eval-dataset --holdout-status` 不伪装成通过。

- [ ] **Step 6: Run tests**

Run: `node --test test/eval-gt-and-tiers.test.mjs test/scale-holdout-binding.test.mjs test/holdout-honesty.test.mjs`
Expected: PASS。

- [ ] **Step 7: Commit (only after user authorization)**

```bash
git add tools/bench-model-tiers.mjs tools/photo-loop tools/eval-dataset.mjs test/eval-gt-and-tiers.test.mjs test/scale-holdout-binding.test.mjs
git commit -m "feat(eval): enforce holdout input guards across tooling"
```

---

### Task 6: 文档、采集清单与全量验证

**Files:**
- Create: `docs/holdout-run-protocol.md`
- Modify: `docs/eval-dataset-schema.md`
- Modify: `docs/eval-dataset-collection-checklist.md`
- Modify: `docs/photo-benchmark-implementation.md`
- Modify: `docs/photo-loop-user-guide.md`
- Modify: `docs/development-photo-loop-plan.md`

- [ ] **Step 1: Write protocol doc**

`docs/holdout-run-protocol.md` 必须包含：

- `pending ≠ pass`；
- `bench-passed / scale-passed / blind-test-passed` 三层结论；
- plan、dataset、ledger、report 的字段与示例；
- exit 0/1/2/4 语义；
- oneShot attestation 与 family 消耗规则；
- “看过 holdout 后调参则转 dev”的记录方式；
- 标尺照片 → `expectedDims` → scale gate 的采集链路。

- [ ] **Step 2: Update schema and checklist**

在 `docs/eval-dataset-schema.md` 增加：

```json
"expectedDims": { "xStuds": 10, "zStuds": 10, "yPlates": 36 },
"scaleReferenceNote": "1×2 标尺同框照 + 人工核验"
```

并明确：

- `kind` 缺失产生 `photo-kind-missing` warning；
- `sha256` 缺失产生 `leakage-check-weakened` warning；
- holdout 未采集用独立 plan 表达，不在 dev 清单里临时改标。

在 `docs/eval-dataset-collection-checklist.md` 为每条待采集项补充“写入文件/字段”，至少覆盖：

- `familyId` → holdout plan；
- `objectId/photos/truth` → dataset；
- `expectedDims/scaleReferenceNote` → dataset object；
- 评估结果 → ledger/report。

- [ ] **Step 3: Fix stale benchmark doc statement**

将 `docs/photo-benchmark-implementation.md` 中“整个 bench 目前未被 git 跟踪”的过期表述改为当前事实，并增加：

> `bench-passed` 只证明冻结基准未退化；`scale-passed` 证明产物尺寸与真值锚一致；`blind-test-passed` 只由一次性 holdout 评估产生。

在 `docs/photo-loop-user-guide.md` 与 `docs/development-photo-loop-plan.md` 指向 `docs/holdout-run-protocol.md`，保留“已知照片集不是盲测”的边界。

- [ ] **Step 4: Run focused and full verification**

```bash
node --test test/holdout-honesty.test.mjs test/optimize-dataset.test.mjs test/eval-gt-and-tiers.test.mjs test/scale-holdout-binding.test.mjs
node tools/eval-holdout.mjs --dataset bench/fixtures/dataset.dev.v1.json --plan bench/fixtures/holdout.plan.v1.json --report out/holdout-pending.json --json
npm run test:all
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --runs-dir out/_holdout_verify
node bench/run-photo-benchmark.mjs --manifest bench/manifests/cottage.v1.json --runs-dir out/_holdout_verify
node bench/run-photo-benchmark.mjs --manifest bench/manifests/mecha.v1.json --runs-dir out/_holdout_verify
```

Expected:

- `eval-holdout` 对未采集夹具 exit 4，报告 `holdout-not-collected`；
- 全量测试通过；
- 三份基准 `bench-passed`；
- 不出现任何 `blind-test-passed` 虚假结论。

- [ ] **Step 5: Commit (only after user authorization)**

```bash
git add docs bench/fixtures test
git commit -m "docs(eval): define honest holdout protocol and verification"
```

---

## Plan Self-Review

- Spec §5.2.1 → Task 1 + Task 4 fixture。
- Spec §5.2.2 → Task 2。
- Spec §5.2.3 → Task 3。
- Spec §5.2.4 → Task 4。
- Spec §5.2.5 → Task 4。
- Spec §6.2/6.4 → Task 5 + 依赖尺度修复计划。
- Spec §8–9 → 各 Task 单元/集成测试与最终全量验证。
- 未伪造 holdout 数据；未把 dev 对象临时改标；未修改 diff 公式；pending 路径固定 exit 4。
