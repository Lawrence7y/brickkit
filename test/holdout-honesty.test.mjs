// P3 最小 Holdout 盲测框架的诚实性回归（对应 docs/superpowers/plans/2026-12-03-holdout-framework.md
// Task 1 / Task 3 / Task 4）。
//
// 本文件钉死的是**不能造假**的那几条，而不是「功能跑通」：
//   1) 有一份 plan 文件 ≠ 通过：declared 永远是 holdout-not-collected；
//   2) declared → collected 不许靠改一个字段完成：plan 的 familyId 与 dev 撞车、或 dataset 里
//      出现计划外的 holdout 对象，状态必须压回 invalid；
//   3) holdout 只能经 evaluationView + oneShot 凭据消费，缺凭据/非 holdout 一律拒绝；
//   4) 跨 bench 泄漏（holdout 照片 / 真值模型进了冻结基准）必须报出来；
//   5) CLI 未采集时 exit 4，报告不得包含任何分数，ledger 不得被写；
//   6) 跳过了轮廓对账（--no-diff）就拿不到 blind-test-passed：结论最多是 partial-evaluation
//      （exit 3），已判定的条件不达时失败原因照旧保留，且这次消耗照常记账、不可重放。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  HOLDOUT_PLAN_SCHEMA, validateHoldoutPlan, holdoutReadiness, summarizeScaleAnchors,
  evaluationView, linkBenchManifest,
} from '../src/core/optimize/holdout.js';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { checkConsumption, loadLedger, runHoldout } from '../tools/eval-holdout.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLAN_FIXTURE = path.join(ROOT, 'bench/fixtures/holdout.plan.v1.json');
const LEDGER_FIXTURE = path.join(ROOT, 'bench/fixtures/holdout.run.v1.ledger.jsonl');

const photo = (id = 'p1', over = {}) => ({
  id, file: `photos/${id}.png`, kind: 'exterior', azimuth: 0, elevation: 0,
  roll: 0, poseSource: 'measured', sha256: 'a'.repeat(64), maskReviewed: true, role: 'appearance', ...over,
});
const object = (over = {}) => ({
  objectId: 'obj-1', familyId: 'fam-1', sourceType: 'real-photo', capturedAt: '2026-12-03',
  split: 'dev', photos: [photo()], truth: { level: 'appearance-only', source: 'visual-only' }, ...over,
});
const dataset = (objects, over = {}) => ({ schema: DATASET_SCHEMA, id: 'ds', createdAt: '2026-12-03', objects, ...over });
const plan = (over = {}) => ({
  schema: HOLDOUT_PLAN_SCHEMA,
  id: 'plan-1',
  status: 'declared',
  families: [{
    familyId: 'fam-1', plannedObjectIds: ['obj-1'], plannedSourceType: 'real-photo',
    plannedTruthLevel: 'part-bom', sealedBy: 'collector', sealedAt: '2026-12-03T00:00:00Z', note: '尚未采集',
  }],
  ...over,
});

/** 一份「已采集」的 holdout 清单（对象 split=holdout，且与 plan 对得上）。 */
const holdoutDataset = (over = {}) => dataset([object({
  objectId: 'obj-1',
  familyId: 'fam-1',
  split: 'holdout',
  truth: { level: 'part-bom', source: 'counted', modelPath: 'truth/obj-1.brick.json' },
})], over);

// ---------------------------------------------------------------- Task 1：plan 校验与 readiness

test('合法 declared plan 通过，但 readiness 必须是 holdout-not-collected', () => {
  assert.equal(validateHoldoutPlan(plan()).ok, true);
  const r = holdoutReadiness(dataset([object()]), plan());
  assert.equal(r.state, 'declared');
  assert.equal(r.verdict, 'holdout-not-collected');
  assert.equal(r.scoringCapabilities.perPart, false);
  // declared 状态必须给出 pending 原因，不能只给一个布尔
  assert.ok(r.reasons.includes('holdout-plan-status-declared'));
  assert.ok(r.reasons.includes('holdout-objects-empty'));
});

test('plan schema 错误必须 invalid（不是「乐观地当 declared」）', () => {
  const bad = validateHoldoutPlan(plan({ schema: 'brickkit-holdout-plan/2' }));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'holdout-plan-schema-unsupported'));

  const r = holdoutReadiness(dataset([object()]), plan({ schema: 'brickkit-holdout-plan/2' }));
  assert.equal(r.state, 'invalid');
  assert.equal(r.verdict, 'holdout-not-collected');
});

test('plan 缺 families / status 非法 / 封存信息缺失都必须报出来', () => {
  const noFamilies = validateHoldoutPlan(plan({ families: undefined }));
  assert.ok(noFamilies.errors.some((e) => e.code === 'holdout-plan-families-missing'));

  const badStatus = validateHoldoutPlan(plan({ status: 'ready' }));
  assert.ok(badStatus.errors.some((e) => e.code === 'holdout-plan-status-invalid'));

  const noSeal = validateHoldoutPlan(plan({
    families: [{
      familyId: 'f', plannedObjectIds: ['o'], plannedSourceType: 'real-photo', plannedTruthLevel: 'part-bom',
    }],
  }));
  assert.ok(noSeal.errors.some((e) => e.code === 'holdout-plan-seal-missing'));

  const badSource = validateHoldoutPlan(plan({
    families: [{
      familyId: 'f', plannedObjectIds: ['o'], plannedSourceType: 'phone-photo', plannedTruthLevel: 'part-bom',
      sealedBy: 'x', sealedAt: 'y',
    }],
  }));
  assert.ok(badSource.errors.some((e) => e.code === 'holdout-plan-source-invalid'));

  const dupObject = validateHoldoutPlan(plan({
    families: [
      { familyId: 'f1', plannedObjectIds: ['o'], plannedSourceType: 'real-photo', plannedTruthLevel: 'part-bom', sealedBy: 'x', sealedAt: 'y' },
      { familyId: 'f2', plannedObjectIds: ['o'], plannedSourceType: 'real-photo', plannedTruthLevel: 'part-bom', sealedBy: 'x', sealedAt: 'y' },
    ],
  }));
  assert.ok(dupObject.errors.some((e) => e.code === 'holdout-plan-object-duplicate'));
});

test('plan 不是对象时按 holdout-plan-missing 处理，不抛错', () => {
  const r = validateHoldoutPlan(null);
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'holdout-plan-missing');
  // 完全没有方案 → state=absent，仍不是 ready
  assert.equal(holdoutReadiness(dataset([object()]), null).state, 'absent');
  assert.equal(holdoutReadiness(dataset([object()]), null).verdict, 'holdout-not-collected');
});

test('declared plan 与 dev 同 family 是泄漏，不得变成 collected', () => {
  // dev 里已有 fam-1，方案却把 fam-1 当留出：collected 只是「有人把字段改了」，不能信。
  const r = holdoutReadiness(dataset([object()]), plan({ status: 'collected' }));
  assert.equal(r.state, 'invalid');
  assert.notEqual(r.verdict, 'holdout-ready');
  assert.ok(r.reasons.some((x) => x.includes('fam-1')), `reasons 必须点名 fam-1：${JSON.stringify(r.reasons)}`);
  // 而且不能降级成 declared —— 那是「看起来还在正常待采集」的假象
  assert.notEqual(r.state, 'declared');
});

test('collected + 对得上的 holdout 对象 → holdout-ready（唯一可能的 ready 路径）', () => {
  const r = holdoutReadiness(holdoutDataset(), plan({ status: 'collected' }));
  assert.equal(r.state, 'collected');
  assert.equal(r.verdict, 'holdout-ready');
  assert.equal(r.holdoutObjects, 1);
  assert.deepEqual(r.holdoutObjectIds, ['obj-1']);
  assert.equal(r.scoringCapabilities.perPart, true, 'truth.level=part-bom → 可报逐件指标');
});

test('collected 但 dataset 里没有 holdout 对象 → invalid（不许凭字段宣告）', () => {
  const r = holdoutReadiness(dataset([object()]), plan({ status: 'collected' }));
  assert.equal(r.state, 'invalid');
  assert.equal(r.verdict, 'holdout-not-collected');
  assert.ok(r.reasons.includes('holdout-objects-empty'));
});

test('collected 但存在计划外的 holdout 对象 → invalid', () => {
  const ds = dataset([
    object({
      objectId: 'obj-1', familyId: 'fam-1', split: 'holdout',
      truth: { level: 'part-bom', source: 'counted', modelPath: 'truth/obj-1.brick.json' },
    }),
    object({
      objectId: 'obj-unplanned', familyId: 'fam-2', split: 'holdout',
      photos: [photo('p2', { file: 'photos/p2.png', sha256: 'b'.repeat(64) })],
      truth: { level: 'part-bom', source: 'counted', modelPath: 'truth/obj-2.brick.json' },
    }),
  ]);
  const r = holdoutReadiness(ds, plan({ status: 'collected' }));
  assert.equal(r.state, 'invalid');
  assert.notEqual(r.verdict, 'holdout-ready');
  assert.ok(r.reasons.some((x) => x === 'holdout-object-not-planned:obj-unplanned'));
});

test('collected 但计划里的对象没采集到 → invalid（计划 ≠ 采集完成）', () => {
  const r = holdoutReadiness(holdoutDataset(), plan({
    status: 'collected',
    families: [{
      familyId: 'fam-1', plannedObjectIds: ['obj-1', 'obj-2'], plannedSourceType: 'real-photo',
      plannedTruthLevel: 'part-bom', sealedBy: 'c', sealedAt: '2026-12-03T00:00:00Z',
    }],
  }));
  assert.equal(r.state, 'invalid');
  assert.ok(r.reasons.includes('holdout-planned-object-missing:obj-2'));
});

test('dataset 自身有分组泄漏时 readiness 一定是 invalid', () => {
  const ds = dataset([
    object({ objectId: 'o-dev', familyId: 'same' }),
    object({
      objectId: 'o-hold', familyId: 'same', split: 'holdout',
      photos: [photo('hp', { file: 'photos/hp.png', sha256: 'c'.repeat(64) })],
      truth: { level: 'part-bom', source: 'counted' },
    }),
  ]);
  const r = holdoutReadiness(ds, plan({
    status: 'collected',
    families: [{
      familyId: 'same', plannedObjectIds: ['o-hold'], plannedSourceType: 'real-photo',
      plannedTruthLevel: 'part-bom', sealedBy: 'c', sealedAt: '2026-12-03T00:00:00Z',
    }],
  }));
  assert.equal(r.state, 'invalid');
  assert.ok(r.reasons.some((x) => x.startsWith('family-split-leak')));
});

test('空 families 的诚实夹具：declared + 空计划 = 明确 pending', () => {
  const fixture = JSON.parse(fs.readFileSync(PLAN_FIXTURE, 'utf8'));
  assert.equal(fixture.schema, HOLDOUT_PLAN_SCHEMA);
  assert.equal(fixture.status, 'declared');
  assert.deepEqual(fixture.families, []);
  assert.equal(validateHoldoutPlan(fixture).ok, true, `夹具必须自身合法：${JSON.stringify(validateHoldoutPlan(fixture).errors)}`);
  const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/fixtures/dataset.dev.v1.json'), 'utf8'));
  const r = holdoutReadiness(dev, fixture);
  assert.equal(r.state, 'declared');
  assert.equal(r.verdict, 'holdout-not-collected');
});

// ---------------------------------------------------------------- Task 2：尺度锚统计

test('summarizeScaleAnchors：区分有锚 / 无锚 / 有锚但没写来源', () => {
  const ds = dataset([
    object({ objectId: 'a', familyId: 'fa', expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 }, scaleReferenceNote: 'known model' }),
    object({ objectId: 'b', familyId: 'fb', expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 } }),
    object({ objectId: 'c', familyId: 'fc' }),
    object({ objectId: 'd', familyId: 'fd', expectedDims: { xStuds: 8, zStuds: 8 } }), // 缺轴 → 不算锚
  ]);
  const s = summarizeScaleAnchors(ds);
  assert.equal(s.total, 4);
  assert.equal(s.withExpectedDims, 2);
  assert.equal(s.withoutExpectedDims, 2);
  assert.equal(s.undocumented, 1);
  const byId = new Map(s.objects.map((r) => [r.objectId, r]));
  assert.deepEqual(byId.get('a').dims, { xStuds: 8, zStuds: 8, yPlates: 29 });
  assert.equal(byId.get('a').provenance, 'documented');
  assert.equal(byId.get('b').provenance, 'undocumented');
  assert.equal(byId.get('c').provenance, 'missing');
  assert.equal(byId.get('d').hasExpectedDims, false);
});

// ---------------------------------------------------------------- Task 3：受控评测视图

test('evaluationView 必须持 oneShot 凭据，且只接受 holdout', () => {
  const ds = holdoutDataset();
  const denied = evaluationView(ds, { objectId: 'obj-1' });
  assert.equal(denied.ok, false);
  assert.deepEqual(denied.reasons, ['attestation-required']);

  // 凭据形状不对（oneShot !== true / 缺 runId）一律拒绝，不给降级视图
  assert.deepEqual(evaluationView(ds, { objectId: 'obj-1', attestation: { runId: 'r1' } }).reasons, ['attestation-required']);
  assert.deepEqual(evaluationView(ds, { objectId: 'obj-1', attestation: { oneShot: 'true', runId: 'r1' } }).reasons, ['attestation-required']);
  assert.deepEqual(evaluationView(ds, { objectId: 'obj-1', attestation: { oneShot: true, runId: '' } }).reasons, ['attestation-required']);

  const devDenied = evaluationView(dataset([object()]), { objectId: 'obj-1', attestation: { oneShot: true, runId: 'r1' } });
  assert.equal(devDenied.ok, false);
  assert.deepEqual(devDenied.reasons, ['not-holdout']);

  const missing = evaluationView(ds, { objectId: 'nope', attestation: { oneShot: true, runId: 'r1' } });
  assert.deepEqual(missing.reasons, ['object-not-found']);

  const ok = evaluationView(ds, { objectId: 'obj-1', attestation: { oneShot: true, runId: 'r1' } });
  assert.equal(ok.ok, true);
  assert.equal(ok.photos.length, 1);
  assert.equal(ok.runId, 'r1');
  assert.equal(ok.truth.modelPath, 'truth/obj-1.brick.json');
  assert.equal(ok.expectedDims, null, '没有 expectedDims 的 holdout 对象不得凭空得到尺寸');
});

test('evaluationView 透出 expectedDims（仅当它真的合法）', () => {
  const ds = dataset([object({
    objectId: 'obj-1', familyId: 'fam-1', split: 'holdout',
    expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    truth: { level: 'part-bom', source: 'counted' },
  })]);
  const view = evaluationView(ds, { objectId: 'obj-1', attestation: { oneShot: true, runId: 'r1' } });
  assert.deepEqual(view.expectedDims, { xStuds: 10, zStuds: 10, yPlates: 36 });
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

test('linkBenchManifest：路径分隔符与 ./ 前缀不影响判定；dev 对象不算泄漏', () => {
  const ds = dataset([
    object({ objectId: 'obj-1', familyId: 'fam-1', split: 'holdout', photos: [photo('hp', { file: 'photos\\hp.png' })], truth: { level: 'part-bom', source: 'c' } }),
    object({ objectId: 'obj-2', familyId: 'fam-2', photos: [photo('dp', { file: 'photos/dp.png', sha256: 'd'.repeat(64) })] }),
  ]);
  const leaky = linkBenchManifest(ds, { photos: { files: [{ path: './photos/hp.png' }] } });
  assert.equal(leaky.ok, false);
  assert.equal(leaky.leaks[0].target, 'photos/hp.png');

  const devOnly = linkBenchManifest(ds, { photos: { files: [{ path: 'photos/dp.png' }] } });
  assert.equal(devOnly.ok, true, 'dev 照片出现在基准里是正常的');
});

// ---------------------------------------------------------------- Task 4：一次性 ledger 与 CLI

test('checkConsumption：runId 与 family 都只能消费一次', () => {
  const entries = [{ runId: 'r1', familyIds: ['fam-1'] }];
  assert.equal(checkConsumption(entries, { runId: 'r2', familyIds: ['fam-2'] }).ok, true);
  const sameRun = checkConsumption(entries, { runId: 'r1', familyIds: ['fam-2'] });
  assert.equal(sameRun.ok, false);
  assert.match(sameRun.reasons.join('\n'), /runId 已被消费/);
  const sameFamily = checkConsumption(entries, { runId: 'r9', familyIds: ['fam-1'] });
  assert.equal(sameFamily.ok, false);
  assert.match(sameFamily.reasons.join('\n'), /family 已被消费/);
});

test('loadLedger：坏行必须报错而不是被静默丢弃（否则重放保护会凭空失效）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ runId: 'r1', familyIds: ['f1'] })}\nnot-json\n`);
  const loaded = loadLedger(file);
  assert.equal(loaded.ok, false);
  assert.equal(loaded.errors[0].code, 'ledger-corrupt');
  assert.equal(loaded.entries.length, 1);
  // 不存在的 ledger 视为空（首次运行），不算错
  assert.deepEqual(loadLedger(path.join(dir, 'missing.jsonl')), { ok: true, entries: [], errors: [] });
});

test('未采集 holdout 必须 exit 4，报告 verdict=holdout-not-collected，且不写 ledger', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ds = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  const report = path.join(dir, 'report.json');
  const ledger = path.join(dir, 'ledger.jsonl');
  fs.writeFileSync(ds, JSON.stringify(dataset([object()])));
  fs.writeFileSync(planPath, JSON.stringify(plan()));

  const r = spawnSync(process.execPath, [
    path.join(ROOT, 'tools/eval-holdout.mjs'), '--dataset', ds, '--plan', planPath,
    '--ledger', ledger, '--report', report, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });

  assert.equal(r.status, 4, r.stderr || r.stdout);
  const body = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(body.verdict, 'holdout-not-collected');
  assert.deepEqual(body.results, []);
  assert.equal(body.scoringCapabilities.perPart, false);
  assert.ok(body.pendingReasons.length > 0);
  // 报告里不许出现任何伪造的分数
  for (const field of ['partF1', 'diffScore', 'score', 'blindTestPassed']) {
    assert.equal(Object.hasOwn(body, field), false, `未采集报告不应出现 ${field}`);
  }
  assert.equal(fs.existsSync(ledger), false, '未采集路径绝不能写 ledger');
});

test('数据集有 error 时 exit 1 且 verdict=holdout-blocked', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-bad-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ds = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  const report = path.join(dir, 'report.json');
  // 同一个 objectId 登记两次 → object-id-duplicate error
  fs.writeFileSync(ds, JSON.stringify(dataset([object(), object()])));
  fs.writeFileSync(planPath, JSON.stringify(plan()));
  const r = spawnSync(process.execPath, [
    path.join(ROOT, 'tools/eval-holdout.mjs'), '--dataset', ds, '--plan', planPath,
    '--ledger', path.join(dir, 'ledger.jsonl'), '--report', report, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr || r.stdout);
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).verdict, 'holdout-blocked');
});

test('collected 时 plan 与 dev 撞 family → 分组泄漏先拦（exit 1），不产生任何分数', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-inv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsPath = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  const reportPath = path.join(dir, 'report.json');
  fs.writeFileSync(dsPath, JSON.stringify(holdoutDataset()));
  fs.writeFileSync(planPath, JSON.stringify(plan({
    status: 'collected',
    families: [
      // 同一 familyId 里既有 holdout（obj-1）又有 dev（obj-dev）→ 这是泄漏
      { familyId: 'fam-1', plannedObjectIds: ['obj-1'], plannedSourceType: 'real-photo', plannedTruthLevel: 'part-bom', sealedBy: 'c', sealedAt: '2026-12-03T00:00:00Z' },
    ],
  })));
  // 把 dev 对象塞进同一份清单，制造 family-split-leak
  const ds = JSON.parse(fs.readFileSync(dsPath, 'utf8'));
  ds.objects.push(object({ objectId: 'obj-dev', familyId: 'fam-1', photos: [photo('dp', { file: 'photos/dp.png', sha256: 'e'.repeat(64) })] }));
  fs.writeFileSync(dsPath, JSON.stringify(ds));

  const out = await runHoldout({ datasetPath: dsPath, planPath, reportPath });
  // 分组泄漏优先于 plan 无效：exit 1（数据坏了），但同样不产生任何分数
  assert.equal(out.exitCode, 1);
  assert.equal(out.report.verdict, 'holdout-blocked');
  assert.deepEqual(out.report.results, []);
});

test('collected 但 plan 声明的 family 已经在 dev → exit 2、holdout-invalid-plan（不许降级成 pending）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-inv2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsPath = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  const ds = holdoutDataset();
  // 另有一个 dev 对象，family 与 plan 声明的一致：dataset 自身没有 family-split-leak（family 各不相同），
  // 但「拿 dev 家庭当留出」这件事只有 plan 侧能发现 —— 正是 holdoutReadiness 该拦的。
  ds.objects.push(object({ objectId: 'obj-dev', familyId: 'fam-dev', photos: [photo('dp', { file: 'photos/dp.png', sha256: 'f'.repeat(64) })] }));
  fs.writeFileSync(dsPath, JSON.stringify(ds));
  fs.writeFileSync(planPath, JSON.stringify(plan({
    status: 'collected',
    families: [{
      familyId: 'fam-dev', plannedObjectIds: ['obj-1'], plannedSourceType: 'real-photo',
      plannedTruthLevel: 'part-bom', sealedBy: 'c', sealedAt: '2026-12-03T00:00:00Z',
    }],
  })));
  const reportPath = path.join(dir, 'report.json');
  const out = await runHoldout({ datasetPath: dsPath, planPath, reportPath });
  assert.equal(out.exitCode, 2, JSON.stringify(out.report.blockedBy));
  assert.equal(out.report.verdict, 'holdout-invalid-plan');
  assert.ok(out.report.blockedBy.reasons.some((x) => x.includes('holdout-plan-family-in-dev:fam-dev')));
  assert.deepEqual(out.report.results, []);
});

test('collected 但缺 --pred/--run-id → exit 2（凭据不可省）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-attest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsPath = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  fs.writeFileSync(dsPath, JSON.stringify(holdoutDataset()));
  fs.writeFileSync(planPath, JSON.stringify(plan({ status: 'collected' })));
  const out = await runHoldout({ datasetPath: dsPath, planPath, reportPath: path.join(dir, 'report.json') });
  assert.equal(out.exitCode, 2);
  assert.equal(out.report.verdict, 'holdout-blocked');
  assert.equal(out.report.blockedBy.code, 'pred-or-run-id-missing');
});

test('已消费的 runId 再次评估 → exit 2、holdout-already-consumed，且 ledger 不追加', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsPath = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  const reportPath = path.join(dir, 'report.json');
  fs.writeFileSync(dsPath, JSON.stringify(holdoutDataset()));
  fs.writeFileSync(planPath, JSON.stringify(plan({ status: 'collected' })));
  const before = `${JSON.stringify({ runId: 'r1', familyIds: ['fam-1'], verdict: 'blind-test-failed' })}\n`;
  fs.writeFileSync(ledgerPath, before);

  const out = await runHoldout({ datasetPath: dsPath, planPath, ledgerPath, reportPath, runId: 'r1', predPath: dsPath });
  assert.equal(out.exitCode, 2);
  assert.equal(out.report.verdict, 'holdout-already-consumed');
  assert.equal(fs.readFileSync(ledgerPath, 'utf8'), before, 'ledger 必须原样保留（append-only）');
});

test('仓库内的诚实夹具：eval-holdout 只能 exit 4，且 ledger 保持为空', () => {
  const ledgerBefore = fs.readFileSync(LEDGER_FIXTURE, 'utf8');
  assert.equal(ledgerBefore, '', 'holdout ledger 夹具必须是空文件');
  const reportPath = path.join(os.tmpdir(), `bk-holdout-fixture-${process.pid}.json`);
  const r = spawnSync(process.execPath, [
    path.join(ROOT, 'tools/eval-holdout.mjs'),
    '--dataset', 'bench/fixtures/dataset.dev.v1.json',
    '--plan', 'bench/fixtures/holdout.plan.v1.json',
    '--report', reportPath,
    '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 4, r.stderr || r.stdout);
  const body = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(body.verdict, 'holdout-not-collected');
  assert.deepEqual(body.results, []);
  assert.equal(fs.readFileSync(LEDGER_FIXTURE, 'utf8'), '', '未采集路径不得改动仓库 ledger 夹具');
  fs.rmSync(reportPath, { force: true });
});

test('CLI 缺参数 → exit 2 并打印用法', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/eval-holdout.mjs'), '--dataset', 'x.json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /缺少 --plan/);
});

// ---------------------------------------------------------------- 采样口径（显式开关，不是隐藏硬规则）

/** 一条「已采集」的最小 holdout：真值模型在仓库里，可选带 expectedDims。 */
async function runCollected({
  expectedDims = null, rubricOverrides = null, truthModelPath = 'examples/cottage.brick.json',
  photoFile = 'bench/fixtures/cottage-photos/flat_0.png',
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-rubric-'));
  const dsPath = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  const ledgerPath = path.join(dir, 'ledger.jsonl');
  const reportPath = path.join(dir, 'report.json');
  const obj = object({
    objectId: 'obj-1',
    familyId: 'fam-1',
    split: 'holdout',
    photos: [photo('p1', { file: photoFile })],
    truth: { level: 'part-bom', source: 'counted', modelPath: truthModelPath },
    ...(expectedDims ? { expectedDims } : {}),
  });
  fs.writeFileSync(dsPath, JSON.stringify(dataset([obj])));
  fs.writeFileSync(planPath, JSON.stringify(plan({ status: 'collected' })));
  const out = await runHoldout({
    datasetPath: dsPath,
    planPath,
    ledgerPath,
    reportPath,
    predPath: 'examples/cottage.brick.json',
    runId: 'rubric-run-1',
    // 不跑 diff：本组测的是「口径与尺度/真值」判定，轮廓对账另有既有测试覆盖，
    // 且这里只借真实照片文件证明「文件在盘 → 不因缺文件被拦」。
    // 注意：--no-diff 跳过轮廓对账 → 结论最高 partial-evaluation（exit 3），不会是 blind-test-passed。
    diff: false,
    // 不扫真实 bench 目录：本组测的是口径，不是跨基准泄漏（那一项另有专门用例）
    benchDir: path.join(dir, 'no-bench'),
    rubricOverrides,
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

test('缺尺度锚默认判不通过（一次性机会不赌在「没量过」上），且原因可读', async () => {
  const out = await runCollected({ expectedDims: null });
  assert.equal(out.exitCode, 1, JSON.stringify(out.report.results));
  assert.equal(out.report.verdict, 'blind-test-failed');
  assert.ok(out.report.results[0].reasons.includes('expected-dims-required'));
  assert.deepEqual(out.report.results[0].scale, { ok: false, skipped: 'expected-dims-missing' });
});

test('显式 requireScaleAnchor:false 才允许无锚通过已判定的条件，但结论只能是 partial-evaluation，且该选择进 rubricDigest', async () => {
  const strict = await runCollected({ expectedDims: null });
  const relaxed = await runCollected({ expectedDims: null, rubricOverrides: { requireScaleAnchor: false } });
  // 放宽后对象自身不再因缺锚被判失败（原断言意图），但 --no-diff 跳过了轮廓对账，
  // 所以结论只能停在 partial-evaluation（exit 3）—— 不得假绿成 blind-test-passed。
  assert.equal(relaxed.report.results[0].ok, true, JSON.stringify(relaxed.report.results[0].reasons));
  assert.equal(relaxed.exitCode, 3, JSON.stringify(relaxed.report.results));
  assert.equal(relaxed.report.verdict, 'partial-evaluation');
  assert.notEqual(relaxed.report.verdict, 'blind-test-passed', '跳过轮廓对账永远得不到盲测通过');
  assert.equal(relaxed.report.evaluation.scope, 'partial');
  assert.deepEqual(relaxed.report.evaluation.missingGates, ['diff']);
  assert.ok(relaxed.report.results[0].notes.includes('expected-dims-missing'), '放宽时必须留痕迹，不能静默通过');
  assert.notEqual(relaxed.report.rubricDigest, strict.report.rubricDigest, '口径变了 digest 必须变（否则事后无法复算）');
  // strict（缺锚 + 默认口径）仍然是不达标失败，且失败原因可读（不因 partial 被冲掉）。
  assert.equal(strict.exitCode, 1);
  assert.ok(strict.report.results[0].reasons.includes('expected-dims-required'));
});

test('有锚且与产物一致时已判定条件全部达标，但 --no-diff 只能是 partial-evaluation（不能冒充 blind-test-passed）', async () => {
  const out = await runCollected({ expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 } });
  assert.equal(out.report.results[0].ok, true, JSON.stringify(out.report.results[0].reasons));
  assert.equal(out.report.results[0].scale.ok, true);
  assert.equal(out.report.results[0].partF1, 1);
  // 新语义：三项已判定条件全过，但因为跳过了轮廓对账，退出码不能是 0 = 正式成功。
  assert.equal(out.exitCode, 3, JSON.stringify(out.report.results));
  assert.equal(out.report.verdict, 'partial-evaluation');
  assert.equal(out.report.evaluation.diffEnabled, false);
  assert.deepEqual(out.report.results[0].diff, { score: null, skipped: 'no-diff' });
  assert.match(out.report.verdictNote, /partial-evaluation/);
});

test('有锚但与产物不符时判不通过（不给「差不多就行」的空间）', async () => {
  const out = await runCollected({ expectedDims: { xStuds: 10, zStudds: 10, zStuds: 10, yPlates: 36 } });
  assert.equal(out.exitCode, 1);
  assert.ok(out.report.results[0].reasons.includes('scale-gate-failed'));
  assert.equal(out.report.results[0].scale.ok, false);
});

test('缺真值模型默认判不通过；显式 requireTruthModel:false 才放开', async () => {
  // truth 里没有 modelPath → evaluationView 给出 truth 但无 modelPath
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-holdout-nomodel-'));
  const dsPath = path.join(dir, 'dataset.json');
  const planPath = path.join(dir, 'plan.json');
  const reportPath = path.join(dir, 'report.json');
  const base = object({
    objectId: 'obj-1', familyId: 'fam-1', split: 'holdout',
    photos: [photo('p1', { file: 'bench/fixtures/cottage-photos/flat_0.png' })],
    expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    truth: { level: 'part-bom', source: 'counted' },
  });
  fs.writeFileSync(dsPath, JSON.stringify(dataset([base])));
  fs.writeFileSync(planPath, JSON.stringify(plan({ status: 'collected' })));
  const common = {
    datasetPath: dsPath, planPath, reportPath, predPath: 'examples/cottage.brick.json',
    runId: 'no-model-run', diff: false, benchDir: path.join(dir, 'no-bench'),
  };
  const strict = await runHoldout({ ...common, ledgerPath: path.join(dir, 'l1.jsonl') });
  assert.equal(strict.exitCode, 1);
  assert.ok(strict.report.results[0].reasons.includes('truth-model-required'));
  const relaxed = await runHoldout({
    ...common, ledgerPath: path.join(dir, 'l2.jsonl'), runId: 'no-model-run-2',
    reportPath: path.join(dir, 'report-2.json'),
    rubricOverrides: { requireTruthModel: false },
  });
  // 放开后对象不再因缺真值模型被判失败（原断言意图），但 diff 仍是跳过的 → partial-evaluation。
  assert.equal(relaxed.report.results[0].ok, true, JSON.stringify(relaxed.report.results[0].reasons));
  assert.equal(relaxed.exitCode, 3, JSON.stringify(relaxed.report.results));
  assert.equal(relaxed.report.verdict, 'partial-evaluation');
  fs.rmSync(dir, { recursive: true, force: true });
});

