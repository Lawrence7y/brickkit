// Phase 53C：正式 holdout 运行编排薄层（tools/formal-holdout-run.mjs）回归。
//
// 钉死的语义（全部逐字继承 tools/eval-holdout.mjs，本工具只是预检 + 委派 + 记账边界）：
//   1) `--dry-run` 只读预检：不读真值、不写 ledger、不产生任何分数、不消费 runId/family；
//      就绪时 exit 0（verdict: 'ready'）表示「可以发起正式运行」，不是盲测通过。
//   2) 未采集（空 plan）：dry-run 与正式调用都 exit 4、报告无分数、ledger 字节不变。
//   3) 正式入口必须显式 `--run-id` 与预测来源（--pred / --pred-manifest 互斥）；预检通过后
//      委派 runHoldout，退出码 0/1/2/3/4 与 verdict 原样返回；预检拦下时绝不触碰 ledger。
//   4) 多对象预测绑定、重复消费（runId/family）、--no-diff partial（exit 3）、leakage（exit 1）、
//      invalid plan（exit 2）的退出码与 verdict 命名严格继承 eval-holdout。
//   5) 绑定错误发生在读任何真值之前；dry-run 从头到尾不读真值。
//   6) 门槛一律取 eval-holdout 的 DEFAULT_HOLDOUT_RUBRIC：本工具不提供 --rubric（未知参数 exit 2）。
//
// 所有输入、报告、账本都在独立临时目录里；真值/照片只借用仓库内已有 dev 模型与合成渲染夹具
// （examples/*.brick.json、bench/fixtures/*-photos），不是真实留出数据，也不碰正式账本。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import { DEFAULT_HOLDOUT_RUBRIC, HOLDOUT_EXIT } from '../tools/eval-holdout.mjs';
import {
  FORMAL_CHECK_IDS, FORMAL_DEFAULT_LEDGER, FORMAL_PREFLIGHT_SCHEMA, FORMAL_RUBRIC,
  FORMAL_RUBRIC_DIGEST, FORMAL_USAGE, FORMAL_VERDICTS,
  preflightFormalHoldoutRun, runFormalHoldout,
} from '../tools/formal-holdout-run.mjs';
import { withHeavyLock } from './helpers/heavy-test-lock.mjs';
import { createProtectedOutFixture, ancestorLinkKind } from './helpers/protected-out-fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/formal-holdout-run.mjs');
const REPO_DATASET = 'bench/fixtures/dataset.dev.v1.json';
const REPO_PLAN = 'bench/fixtures/holdout.plan.v1.json';
const REPO_LEDGER = path.join(ROOT, FORMAL_DEFAULT_LEDGER);

const sha256Of = (value) => crypto.createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value))
  .digest('hex');
const sha256OfModelFile = (file) => sha256Of(JSON.parse(fs.readFileSync(file, 'utf8')));
const displayPath = (file) => path.resolve(file).split(path.sep).join('/');
const readLedgerLines = (file) => fs.readFileSync(file, 'utf8')
  .split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** 预检报告里绝不允许出现的分数字段（缺失本身就是结论）。 */
const SCORE_FIELDS = ['partF1', 'diffScore', 'score', 'blindTestPassed', 'results', 'scale'];

const assertNoScores = (report, label) => {
  for (const field of SCORE_FIELDS) {
    assert.equal(Object.hasOwn(report, field), false, `${label} 不应出现分数字段 ${field}`);
  }
  assert.match(String(report.scoreNote ?? ''), /不是盲测结果|不含任何分数/, `${label} 必须点明不含分数`);
};

/** 两份仓库内 dev 模型（不是真实留出数据）：尺寸不同 → 调换映射一定会被判定抓到。 */
const COTTAGE = Object.freeze({
  model: 'examples/cottage.brick.json',
  dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
  photo: 'bench/fixtures/cottage-photos/flat_0.png',
});
const MECHA = Object.freeze({
  model: 'examples/mecha.brick.json',
  dims: { xStuds: 12, zStuds: 6, yPlates: 29 },
  photo: 'bench/fixtures/mecha-photos/flat_0.png',
});

const photo = (id, file, shaChar) => ({
  id, file, kind: 'exterior', azimuth: 0, elevation: 0, roll: 0,
  poseSource: 'measured', sha256: shaChar.repeat(64), maskReviewed: true, role: 'appearance',
});

// 夹具照片/模型借自仓库的合成渲染 dev 夹具：sourceType / plannedSourceType 必须如实标
// `synthetic-render`，不得标成 `real-photo`（那不是实拍）。
const holdoutObject = (objectId, familyId, spec, { shaChar = 'a', truthModelPath = null } = {}) => ({
  objectId,
  familyId,
  sourceType: 'synthetic-render',
  capturedAt: '2026-12-03',
  split: 'holdout',
  photos: [photo(`p-${objectId}`, spec.photo, shaChar)],
  truth: { level: 'part-bom', source: 'counted', modelPath: truthModelPath ?? spec.model },
  expectedDims: { ...spec.dims },
  scaleReferenceNote: 'dev 模型自洽（phase53 测试夹具，不是真实留出数据）',
});

const family = (familyId, objectId) => ({
  familyId,
  plannedObjectIds: [objectId],
  plannedSourceType: 'synthetic-render',
  plannedTruthLevel: 'part-bom',
  sealedBy: 'phase53-test',
  sealedAt: '2026-12-03T00:00:00Z',
  note: 'phase53 临时夹具',
});

const devObject = () => ({
  objectId: 'obj-dev',
  familyId: 'fam-dev',
  sourceType: 'synthetic-render',
  capturedAt: '2026-12-03',
  split: 'dev',
  photos: [photo('p-dev', COTTAGE.photo, 'd')],
  truth: { level: 'appearance-only', source: 'visual-only' },
});

/**
 * 在独立临时目录里搭一份 holdout 夹具。默认「两个 holdout 对象 + 两份预测副本 + 相对路径清单」，
 * 与 phase40 的夹具同构；`run()` / `dryRun()` 走 formal-holdout-run 的编程入口。
 */
function makeFixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-phase53-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {
    dir,
    dataset: path.join(dir, 'dataset.holdout.json'),
    plan: path.join(dir, 'plan.json'),
    manifest: path.join(dir, 'preds.manifest.json'),
    report: path.join(dir, 'report.json'),
    ledger: path.join(dir, 'ledger.jsonl'),
    noBench: path.join(dir, 'no-bench'),
    benchDir: path.join(dir, 'bench'),
    predsDir: path.join(dir, 'preds'),
  };
  fs.mkdirSync(files.predsDir, { recursive: true });
  fs.mkdirSync(files.benchDir, { recursive: true });
  const predFiles = {
    cottage: path.join(files.predsDir, 'cottage.brick.json'),
    mecha: path.join(files.predsDir, 'mecha.brick.json'),
  };
  fs.copyFileSync(path.join(ROOT, COTTAGE.model), predFiles.cottage);
  fs.copyFileSync(path.join(ROOT, MECHA.model), predFiles.mecha);

  const objects = overrides.objects ?? [
    holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' }),
    holdoutObject('obj-mecha', 'fam-mecha', MECHA, { shaChar: 'b' }),
  ];
  const plan = overrides.plan ?? {
    schema: HOLDOUT_PLAN_SCHEMA,
    id: 'holdout.plan.phase53',
    status: 'collected',
    families: objects.map((o) => family(o.familyId, o.objectId)),
  };
  fs.writeFileSync(files.dataset, JSON.stringify({ schema: DATASET_SCHEMA, id: 'dataset.holdout.phase53', createdAt: '2026-12-03', objects }));
  fs.writeFileSync(files.plan, JSON.stringify(plan));

  const manifest = overrides.manifest === undefined
    ? { predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-mecha': 'preds/mecha.brick.json' } }
    : overrides.manifest;
  if (manifest !== null) {
    fs.writeFileSync(files.manifest, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  }

  const baseArgs = {
    datasetPath: files.dataset,
    planPath: files.plan,
    predManifestPath: files.manifest,
    ledgerPath: files.ledger,
    benchDir: files.benchDir,
  };
  // 每次编程调用默认用一份新的报告路径（报告契约拒绝覆盖已有文件）；需要固定路径时显式传 reportPath。
  let reportSeq = 0;
  const freshReport = () => path.join(files.dir, `report-${reportSeq += 1}.json`);
  const run = (args = {}) => runFormalHoldout({
    ...baseArgs, reportPath: freshReport(), runId: 'phase53-run-1', diff: false, ...args,
  });
  const dryRun = (args = {}) => runFormalHoldout({
    ...baseArgs, dryRun: true, reportPath: freshReport(), runId: 'phase53-run-1', diff: false, ...args,
  });
  const runCli = (cliArgs = [], { json = true, withManifest = true, reportOverride = null } = {}) => {
    const report = reportOverride ?? freshReport();
    const argv = [
      '--dataset', files.dataset, '--plan', files.plan,
      '--ledger', files.ledger, '--bench-dir', files.benchDir, '--report', report,
      ...(withManifest ? ['--pred-manifest', files.manifest] : []),
      ...cliArgs,
    ];
    if (json) argv.push('--json');
    const res = spawnSync(process.execPath, [CLI, ...argv], { cwd: ROOT, encoding: 'utf8' });
    res.reportFile = report;
    return res;
  };
  const readReport = (res) => readJson(res.reportFile);

  return {
    dir,
    files,
    predFiles,
    digests: {
      cottage: sha256OfModelFile(predFiles.cottage),
      mecha: sha256OfModelFile(predFiles.mecha),
    },
    run,
    dryRun,
    runCli,
    readReport,
    freshReportPath: freshReport,
    ledgerBytes: () => (fs.existsSync(files.ledger) ? fs.readFileSync(files.ledger, 'utf8') : null),
  };
}

// ---------------------------------------------------------------- 常量与门槛继承

test('退出码与门槛逐字继承 eval-holdout：本工具不另立一套，也不提供 --rubric', () => {
  assert.equal(HOLDOUT_EXIT.passed, 0);
  assert.equal(HOLDOUT_EXIT.failed, 1);
  assert.equal(HOLDOUT_EXIT.usage, 2);
  assert.equal(HOLDOUT_EXIT.partial, 3);
  assert.equal(HOLDOUT_EXIT.notCollected, 4);
  // 门槛是同一个冻结对象：正式入口不存在「调低门槛」的入口。
  assert.equal(FORMAL_RUBRIC, DEFAULT_HOLDOUT_RUBRIC);
  assert.deepEqual({ ...FORMAL_RUBRIC }, { ...DEFAULT_HOLDOUT_RUBRIC });
  assert.equal(FORMAL_RUBRIC_DIGEST, sha256Of({ ...DEFAULT_HOLDOUT_RUBRIC }));
  // 预检结论只允许继承命名 + ready，不许发明「preflight-passed」之类的新读法。
  assert.deepEqual([...FORMAL_VERDICTS], [
    'ready', 'holdout-not-collected', 'holdout-blocked', 'holdout-invalid-plan', 'holdout-already-consumed',
  ]);
  assert.match(FORMAL_USAGE, /--dry-run/);
  assert.match(FORMAL_USAGE, /--run-id/);
  assert.match(FORMAL_USAGE, /--pred-manifest/);
  assert.match(FORMAL_USAGE, /不提供 --rubric/);
  // 预检项固定顺序：报告 checks 数组按此排列。
  assert.deepEqual([...FORMAL_CHECK_IDS], [
    'dataset-readable', 'plan-readable', 'dataset-valid', 'group-leakage-clean', 'bench-leakage-clean',
    'plan-cross-validated', 'run-id-provided', 'prediction-bound', 'ledger-readable',
    'run-id-available', 'families-available',
  ]);
  assert.equal(FORMAL_PREFLIGHT_SCHEMA, 'brickkit-formal-holdout-preflight/1');
});

// ---------------------------------------------------------------- 当前仓库 pending 真实状态

test('当前仓库（空 plan）：CLI dry-run exit 4、报告无分数、正式账本字节不变', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-phase53-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = path.join(dir, 'preflight.json');
  const before = fs.existsSync(REPO_LEDGER) ? fs.readFileSync(REPO_LEDGER, 'utf8') : null;

  const r = spawnSync(process.execPath, [CLI,
    '--dataset', REPO_DATASET, '--plan', REPO_PLAN,
    '--dry-run', '--report', report, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 4, r.stderr || r.stdout);

  const parsed = JSON.parse(r.stdout);
  const fileReport = readJson(report);
  assert.deepEqual(parsed, fileReport);
  assert.equal(parsed.schema, FORMAL_PREFLIGHT_SCHEMA);
  assert.equal(parsed.mode, 'dry-run');
  assert.equal(parsed.executed, false);
  assert.equal(parsed.verdict, 'holdout-not-collected');
  assert.deepEqual(parsed.pendingReasons, ['holdout-objects-empty', 'holdout-plan-status-declared']);
  assert.equal(parsed.identityAccepted, false);
  assert.equal(parsed.applied, 0);
  assertNoScores(parsed, 'pending dry-run 报告');
  assert.equal(parsed.plan.id, 'holdout.plan.v1');
  assert.equal(parsed.plan.status, 'declared');

  // 正式账本一个字节都不能动。
  const after = fs.existsSync(REPO_LEDGER) ? fs.readFileSync(REPO_LEDGER, 'utf8') : null;
  assert.equal(after, before);
});

test('当前仓库（空 plan）：正式入口（显式 --run-id）同样 exit 4、无分数、正式账本字节不变', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-phase53-repo2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = path.join(dir, 'formal-pending.json');
  const before = fs.existsSync(REPO_LEDGER) ? fs.readFileSync(REPO_LEDGER, 'utf8') : null;

  const r = spawnSync(process.execPath, [CLI,
    '--dataset', REPO_DATASET, '--plan', REPO_PLAN,
    '--run-id', 'phase53-should-not-run', '--report', report, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 4, r.stderr || r.stdout);

  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.verdict, 'holdout-not-collected');
  assert.equal(parsed.mode, 'formal');
  assert.equal(parsed.executed, false, '正式运行不得发起');
  assertNoScores(parsed, 'pending 正式调用报告');
  const after = fs.existsSync(REPO_LEDGER) ? fs.readFileSync(REPO_LEDGER, 'utf8') : null;
  assert.equal(after, before);
});

// ---------------------------------------------------------------- 预检就绪（dry-run exit 0）

test('就绪夹具：dry-run exit 0 verdict=ready，逐项检查通过、绑定解析到 digest，不创建 ledger', async (t) => {
  const fx = makeFixture(t);
  const out = await fx.dryRun({ runId: 'phase53-preflight-1' });

  assert.equal(out.mode, 'dry-run');
  assert.equal(out.delegated, false);
  assert.equal(out.exitCode, 0);
  assert.equal(out.preflight.verdict, 'ready');

  const report = out.report;
  assert.equal(report.schema, FORMAL_PREFLIGHT_SCHEMA);
  assert.equal(report.verdict, 'ready');
  assert.equal(report.plannedScope, 'partial', '--no-diff 已列入计划时要如实写 partial');
  assert.equal(report.binding.mode, 'pred-manifest');
  assert.deepEqual(
    report.binding.predictions.map((p) => ({ objectId: p.objectId, digest: p.digest })),
    [
      { objectId: 'obj-cottage', digest: fx.digests.cottage },
      { objectId: 'obj-mecha', digest: fx.digests.mecha },
    ],
  );
  assert.equal(report.ledger.file, displayPath(fx.files.ledger));
  assert.equal(report.ledger.entryCount, 0);
  assert.deepEqual(report.ledger.usedRunIds, []);
  assert.deepEqual(report.ledger.usedFamilies, []);
  assert.equal(report.runId.provided, true);
  assert.equal(report.runId.available, true);
  assert.equal(report.identityAccepted, false);
  assert.equal(report.applied, 0);
  assertNoScores(report, 'ready 预检报告');

  // 检查项：全部 ok，顺序与 FORMAL_CHECK_IDS 一致，末尾附 diff-scope 说明。
  const ids = report.checks.map((c) => c.id);
  assert.deepEqual(ids, [...FORMAL_CHECK_IDS, 'formal-diff-scope']);
  for (const c of report.checks) assert.equal(c.ok, true, `${c.id} 应通过：${JSON.stringify(c)}`);
  assert.match(report.checks.at(-1).msg, /partial-evaluation/);

  // dry-run 不得创建 ledger，也不得消费任何东西。
  assert.equal(fx.ledgerBytes(), null, 'dry-run 绝不能创建/写 ledger');
});

test('就绪夹具：--no-diff 未给时预检写 full，并在 ready 报告里保留完整 diff 计划', async (t) => {
  const fx = makeFixture(t);
  const out = await fx.dryRun({ runId: 'phase53-preflight-full', diff: true });
  assert.equal(out.exitCode, 0);
  assert.equal(out.report.plannedDiff, true);
  assert.equal(out.report.plannedScope, 'full');
  assert.match(out.report.checks.at(-1).msg, /完整轮廓对账/);
});

// ---------------------------------------------------------------- 正式运行：委派与继承

test('就绪夹具 + 完整 diff：正式运行委派 runHoldout，exit 0 blind-test-passed，门槛 digest 一致', async (t) => {
  const fx = makeFixture(t, {
    objects: [holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' })],
    manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json' } },
  });
  // 完整 diff 是 20s+ 重负载，与 phase53-bench 的基准/CLI spawn 串行（见 helpers/heavy-test-lock.mjs）。
  const out = await withHeavyLock(() => fx.run({ runId: 'phase53-formal-full', diff: true }), { label: 'phase53-holdout-run:full-diff' });

  assert.equal(out.mode, 'formal');
  assert.equal(out.delegated, true, '预检通过后必须委派 eval-holdout，不得自行评分');
  assert.equal(out.exitCode, 0);
  assert.equal(out.report.verdict, 'blind-test-passed');
  assert.equal(out.report.schema, 'brickkit-holdout-report/1', '正式报告就是 eval-holdout 的标准报告');
  assert.equal(out.report.results.length, 1);
  assert.equal(out.report.results[0].ok, true);
  assert.equal(out.report.results[0].partF1, 1);
  assert.equal(out.report.results[0].diff.score !== null && out.report.results[0].diff.score >= 0.6, true);
  assert.equal(out.report.results[0].diff.structuralGate.passed, true);
  assert.equal(out.report.evaluation.scope, 'full');
  // 预检与正式评估用同一套冻结门槛。
  assert.equal(out.preflight.rubricDigest, FORMAL_RUBRIC_DIGEST);
  assert.equal(out.report.rubricDigest, FORMAL_RUBRIC_DIGEST);

  const entries = readLedgerLines(fx.files.ledger);
  assert.equal(entries.length, 1, '完整评估恰好人账一行');
  assert.equal(entries[0].runId, 'phase53-formal-full');
  assert.equal(entries[0].verdict, 'blind-test-passed');
  // 预检在正式评估之前跑过且不该写任何东西：报告由委派方写。
  assert.equal(out.reportFile, out.holdout.reportFile);
});

test('正式运行 --no-diff：exit 3 partial-evaluation（严格继承），照常入账一次', async (t) => {
  const fx = makeFixture(t);
  const out = await fx.run({ runId: 'phase53-formal-partial', diff: false });

  assert.equal(out.exitCode, 3);
  assert.equal(out.delegated, true);
  assert.equal(out.report.verdict, 'partial-evaluation');
  assert.match(out.report.verdictNote, /partial-evaluation/);
  assert.match(out.report.verdictNote, /不是 blind-test-passed/);
  assert.deepEqual(out.report.evaluation, { diffEnabled: false, scope: 'partial', missingGates: ['diff'] });

  const entries = readLedgerLines(fx.files.ledger);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].verdict, 'partial-evaluation');
});

test('重复消费严格继承：同 run-id 或同 family 再跑都被预检拦下（exit 2），ledger 字节不变', async (t) => {
  const fx = makeFixture(t);
  const first = await fx.run({ runId: 'phase53-consume-1', diff: false });
  assert.equal(first.exitCode, 3);
  const ledgerAfterFirst = fx.ledgerBytes();

  // 同 run-id：预检就拦下（正式运行根本不发起）。
  const sameRun = await fx.run({ runId: 'phase53-consume-1', diff: false });
  assert.equal(sameRun.exitCode, 2);
  assert.equal(sameRun.delegated, false, '已消费的正式运行不得发起');
  assert.equal(sameRun.report.schema, FORMAL_PREFLIGHT_SCHEMA);
  assert.equal(sameRun.report.verdict, 'holdout-already-consumed');
  assert.equal(sameRun.report.blockedBy.code, 'holdout-already-consumed');
  assert.ok(sameRun.report.checks.find((c) => c.id === 'run-id-available' && c.ok === false));
  assertNoScores(sameRun.report, 'already-consumed 预检报告');
  assert.equal(fx.ledgerBytes(), ledgerAfterFirst, '被拦下的重跑不得追加 ledger');

  // 换 run-id 但 family 已被消费：同样拦下（dry-run 也一样）。
  const newRunSameFamily = await fx.run({ runId: 'phase53-consume-2', diff: false });
  assert.equal(newRunSameFamily.exitCode, 2);
  assert.equal(newRunSameFamily.report.verdict, 'holdout-already-consumed');
  assert.ok(newRunSameFamily.report.checks.find((c) => c.id === 'families-available' && c.ok === false));
  const dryAfter = await fx.dryRun({ runId: 'phase53-consume-3' });
  assert.equal(dryAfter.exitCode, 2, 'dry-run 必须预演出「family 已消费」的正式失败');
  assert.equal(dryAfter.report.verdict, 'holdout-already-consumed');
  assert.equal(fx.ledgerBytes(), ledgerAfterFirst, 'dry-run 与被拦的正式调用都不写 ledger');
});

// ---------------------------------------------------------------- 绑定错误与真值顺序

test('绑定缺漏在读真值前拒绝（继承 exit 2）：真值路径不存在也不崩，不写 ledger', async (t) => {
  // obj-mecha 的真值路径故意不存在：若先读真值会直接 ENOENT；
  // 干净返回 exit 2 本身就证明绑定校验排在读真值之前（继承 eval-holdout 的硬序）。
  const fx = makeFixture(t, {
    objects: [
      holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' }),
      holdoutObject('obj-mecha', 'fam-mecha', MECHA, {
        shaChar: 'b', truthModelPath: 'truth/definitely-missing-phase53.brick.json',
      }),
    ],
    manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json' } },
  });

  const formal = await fx.run({ runId: 'phase53-binding-missing' });
  assert.equal(formal.exitCode, 2);
  assert.equal(formal.delegated, false, '绑定失败的正式运行不得发起');
  assert.equal(formal.report.verdict, 'holdout-blocked');
  assert.equal(formal.report.blockedBy.code, 'pred-mapping-missing');
  assert.deepEqual(formal.report.blockedBy.missing, ['obj-mecha']);
  assertNoScores(formal.report, '绑定失败预检报告');
  assert.equal(fx.ledgerBytes(), null, '绑定错误绝不写 ledger');

  const dry = await fx.dryRun();
  assert.equal(dry.exitCode, 2);
  assert.equal(dry.report.blockedBy.code, 'pred-mapping-missing');
  assert.equal(fx.ledgerBytes(), null);
});

test('dry-run 从头到尾不读真值：真值路径不存在也不影响就绪判定', async (t) => {
  const fx = makeFixture(t, {
    objects: [
      holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, {
        shaChar: 'a', truthModelPath: 'truth/definitely-missing-phase53.brick.json',
      }),
    ],
    manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json' } },
  });
  const out = await fx.dryRun({ runId: 'phase53-truth-untouched' });
  assert.equal(out.exitCode, 0, `dry-run 不得读真值：${JSON.stringify(out.report.blockedBy)}`);
  assert.equal(out.report.verdict, 'ready');
  assert.equal(fx.ledgerBytes(), null);
});

test('多对象只给 --pred：继承 pred-manifest-required-for-multi-object（exit 2），不写 ledger', async (t) => {
  const fx = makeFixture(t);
  const out = await fx.run({ runId: 'phase53-pred-only', predManifestPath: null, predPath: COTTAGE.model });
  assert.equal(out.exitCode, 2);
  assert.equal(out.report.verdict, 'holdout-blocked');
  assert.equal(out.report.blockedBy.code, 'pred-manifest-required-for-multi-object');
  assert.deepEqual(out.report.blockedBy.objectIds, ['obj-cottage', 'obj-mecha']);
  assert.equal(fx.ledgerBytes(), null);
});

test('正式入口缺 --run-id / 缺预测来源：继承 pred-or-run-id-missing（exit 2），不写 ledger', async (t) => {
  const fx = makeFixture(t);
  const noRunId = await fx.run({ runId: null });
  assert.equal(noRunId.exitCode, 2);
  assert.equal(noRunId.report.blockedBy.code, 'pred-or-run-id-missing');
  assert.ok(noRunId.report.checks.find((c) => c.id === 'run-id-provided' && c.ok === false));
  assert.equal(fx.ledgerBytes(), null);

  const noPred = await fx.run({ runId: 'phase53-no-pred', predManifestPath: null, predPath: null });
  assert.equal(noPred.exitCode, 2);
  assert.equal(noPred.report.blockedBy.code, 'pred-or-run-id-missing');
  assert.ok(noPred.report.checks.find((c) => c.id === 'prediction-bound' && c.ok === false));
  assert.equal(fx.ledgerBytes(), null);

  // dry-run 同样要预演出这两个失败：否则就绪结论会放走一个必然 exit 2 的正式调用。
  const dryNoRunId = await fx.dryRun({ runId: null });
  assert.equal(dryNoRunId.exitCode, 2);
  assert.equal(dryNoRunId.report.blockedBy.code, 'pred-or-run-id-missing');
  const dryNoPred = await fx.dryRun({ predManifestPath: null, predPath: null });
  assert.equal(dryNoPred.exitCode, 2);
  assert.equal(dryNoPred.report.blockedBy.code, 'pred-or-run-id-missing');
  assert.equal(fx.ledgerBytes(), null);
});

// ---------------------------------------------------------------- 泄漏 / 非法清单 / 非法方案

test('跨基准泄漏严格继承（exit 1 bench-leakage）：dry-run 与正式调用都拦下，不写 ledger', async (t) => {
  const fx = makeFixture(t);
  // 把 holdout 照片登记进一份假的已公开 bench manifest（kind 必须是 brickkit-photo-benchmark）。
  fs.writeFileSync(path.join(fx.files.benchDir, 'leaky.v1.json'), JSON.stringify({
    kind: 'brickkit-photo-benchmark',
    photos: { files: [{ path: COTTAGE.photo }] },
  }));
  const dry = await fx.dryRun();
  assert.equal(dry.exitCode, 1);
  assert.equal(dry.report.verdict, 'holdout-blocked');
  assert.equal(dry.report.blockedBy.code, 'bench-leakage');
  assert.equal(dry.report.benchLeaks.length, 1);
  assert.equal(dry.report.benchLeaks[0].code, 'holdout-photo-in-bench');
  // 泄漏阻断先于绑定/账本核对：后续检查项必须显式标 not-reached。
  assert.ok(dry.report.checks.find((c) => c.id === 'prediction-bound' && c.code === 'not-reached'));
  assertNoScores(dry.report, 'leakage 预检报告');

  const formal = await fx.run({ runId: 'phase53-leaky' });
  assert.equal(formal.exitCode, 1);
  assert.equal(formal.delegated, false);
  assert.equal(formal.report.blockedBy.code, 'bench-leakage');
  assert.equal(fx.ledgerBytes(), null, '泄漏阻断不得写 ledger');
});

test('invalid plan（交叉验证不一致）严格继承 exit 2 holdout-invalid-plan，不写 ledger', async (t) => {
  // plan 声明 collected 但 plannedObjectIds 少登记一个对象 → readiness.state = invalid。
  const fx = makeFixture(t, {
    plan: {
      schema: HOLDOUT_PLAN_SCHEMA,
      id: 'holdout.plan.phase53-invalid',
      status: 'collected',
      families: [family('fam-cottage', 'obj-cottage')],
    },
  });
  const dry = await fx.dryRun();
  assert.equal(dry.exitCode, 2);
  assert.equal(dry.report.verdict, 'holdout-invalid-plan');
  assert.equal(dry.report.blockedBy.code, 'holdout-plan-invalid');
  assert.ok(dry.report.readiness.reasons.some((r) => r.startsWith('holdout-object-not-planned:')),
    `计划外对象必须被点名：${JSON.stringify(dry.report.readiness.reasons)}`);

  const formal = await fx.run({ runId: 'phase53-invalid-plan' });
  assert.equal(formal.exitCode, 2);
  assert.equal(formal.delegated, false);
  assert.equal(formal.report.verdict, 'holdout-invalid-plan');
  assert.equal(fx.ledgerBytes(), null);
});

test('非法 dataset（对象缺 objectId）严格继承 exit 1 dataset-invalid，且优先于 pending 判定', async (t) => {
  // 缺 objectId 是 validateDataset 的硬 error：必须先于 pending/绑定/账本被拦下。
  const fx = makeFixture(t, {
    objects: [{
      familyId: 'fam-bad',
      sourceType: 'synthetic-render',
      capturedAt: '2026-12-03',
      split: 'dev',
      photos: [photo('p-bad', COTTAGE.photo, 'e')],
      truth: { level: 'appearance-only', source: 'visual-only' },
    }],
    plan: { schema: HOLDOUT_PLAN_SCHEMA, id: 'holdout.plan.phase53-bad-ds', status: 'declared', families: [] },
    manifest: null,
  });
  const dry = await fx.dryRun();
  assert.equal(dry.exitCode, 1);
  assert.equal(dry.report.verdict, 'holdout-blocked');
  assert.equal(dry.report.blockedBy.code, 'dataset-invalid');
  assert.ok(dry.report.checks.find((c) => c.id === 'dataset-valid' && c.ok === false));

  const formal = await fx.run({ runId: 'phase53-bad-ds' });
  assert.equal(formal.exitCode, 1);
  assert.equal(formal.report.blockedBy.code, 'dataset-invalid');
  assert.equal(fx.ledgerBytes(), null);
});

// ---------------------------------------------------------------- CLI 用法错误（不落报告、不碰账本）

test('CLI 用法错误：未知参数（含 --rubric）/ 缺必填 / 两参数互斥 → exit 2 + 用法，不落报告不写 ledger', (t) => {
  const fx = makeFixture(t);

  const rubric = fx.runCli(['--rubric', '{}']);
  assert.equal(rubric.status, 2, rubric.stderr || rubric.stdout);
  assert.match(rubric.stderr, /无法识别的参数：--rubric/, '正式入口必须拒绝门槛覆盖');
  assert.match(rubric.stderr, /--dry-run/);
  assert.equal(fs.existsSync(fx.files.report), false, '用法错误不写报告');
  assert.equal(fx.ledgerBytes(), null);

  // 缺 --dataset 的用法错误不能借 runCli（它总是带 --dataset）：直接拉起 CLI。
  const noDataset = spawnSync(process.execPath, [CLI,
    '--plan', fx.files.plan, '--report', path.join(fx.files.dir, 'unused.json'),
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(noDataset.status, 2);
  assert.match(noDataset.stderr, /缺少 --dataset/);
  assert.equal(fs.existsSync(path.join(fx.files.dir, 'unused.json')), false, '用法错误不写报告');

  const both = fx.runCli([
    '--pred', COTTAGE.model, '--pred-manifest', fx.files.manifest, '--run-id', 'cli-both',
  ], { withManifest: false });
  assert.equal(both.status, 2);
  assert.match(both.stderr, /互斥/);
  assert.equal(fs.existsSync(fx.files.report), false);
  assert.equal(fx.ledgerBytes(), null);

  const help = fx.runCli(['-h'], { json: false });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /正式 holdout 盲测的编排薄层/);
  assert.match(help.stdout, /--dry-run/);
});

test('CLI --dry-run（--json）：stdout 与落盘报告逐字一致；人读输出点明 ready 不是盲测结果', async (t) => {
  const fx = makeFixture(t);
  const r = fx.runCli(['--dry-run', '--run-id', 'phase53-cli-dry']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const stdoutReport = JSON.parse(r.stdout);
  assert.deepEqual(stdoutReport, fx.readReport(r));
  assert.equal(stdoutReport.verdict, 'ready');
  assert.equal(stdoutReport.mode, 'dry-run');

  const human = fx.runCli(['--dry-run', '--run-id', 'phase53-cli-dry-2'], { json: false });
  assert.equal(human.status, 0);
  assert.match(human.stdout, /ready/);
  assert.match(human.stdout, /不是盲测结果/);
  assert.match(human.stdout, /未读真值、未写 ledger/);
});

test('CLI 正式运行（--no-diff）：exit 3 与 verdict 逐字继承，stdout 报告与落盘一致', (t) => {
  const fx = makeFixture(t);
  const r = fx.runCli(['--run-id', 'phase53-cli-partial', '--no-diff']);
  assert.equal(r.status, 3, r.stderr || r.stdout);
  const stdoutReport = JSON.parse(r.stdout);
  assert.deepEqual(stdoutReport, fx.readReport(r));
  assert.equal(stdoutReport.verdict, 'partial-evaluation');
  assert.deepEqual(stdoutReport.evaluation, { diffEnabled: false, scope: 'partial', missingGates: ['diff'] });
  const entries = readLedgerLines(fx.files.ledger);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].runId, 'phase53-cli-partial');
});

// ---------------------------------------------------------------- 编程入口契约

test('编程入口：缺 dataset/plan 是用法错误（exit 2），preflight 同样守卫', async () => {
  const missing = await runFormalHoldout({
    dryRun: true, datasetPath: '', planPath: '', reportPath: path.join(os.tmpdir(), `bk-phase53-missing-${process.pid}-${Date.now()}.json`),
  });
  assert.equal(missing.exitCode, 2);
  assert.equal(missing.preflight.blockedBy.code, 'dataset-or-plan-missing');

  const both = await preflightFormalHoldoutRun({
    datasetPath: REPO_DATASET, planPath: REPO_PLAN,
    predPath: COTTAGE.model, predManifestPath: 'x.json',
  });
  assert.equal(both.ok, false);
  assert.equal(both.blockedBy.code, 'pred-and-pred-manifest-mutually-exclusive');
});

test('编程入口：正式委派结果原样透传 runHoldout 的退出码与报告对象', async (t) => {
  const fx = makeFixture(t, {
    objects: [holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' })],
    manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json' } },
  });
  const out = await fx.run({ runId: 'phase53-api-passthrough', diff: false });
  assert.equal(out.exitCode, 3);
  assert.equal(out.holdout.exitCode, 3);
  assert.equal(out.report, out.holdout.report, '委派模式下报告就是 runHoldout 的报告对象');
  assert.equal(out.reportFile, out.holdout.reportFile);
  assert.equal(out.preflight.ok, true);
  assert.equal(out.preflight.verdict, 'ready');
});

// ---------------------------------------------------------------- P54-9：报告路径契约（显式、不覆盖、不写仓库 out/）

test('P54-9a: --report 缺失 / 指向仓库 out/ / 已存在文件 / 父目录缺失 → exit 2，不读输入、不写任何字节', async (t) => {
  const fx = makeFixture(t);
  const repoOutFile = path.join(ROOT, 'out', 'formal-holdout-p54-9-should-not-exist.json');
  const existing = path.join(fx.dir, 'existing-report.json');
  fs.writeFileSync(existing, '{"keep":true}\n', 'utf8');
  const missingParent = path.join(fx.dir, 'no-such-dir', 'report.json');

  // CLI：缺 --report
  const noReport = spawnSync(process.execPath, [CLI,
    '--dataset', fx.files.dataset, '--plan', fx.files.plan, '--dry-run', '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(noReport.status, 2, noReport.stdout || noReport.stderr);
  assert.match(noReport.stderr, /report-required/);

  // CLI：指向仓库 out/（即便当时不存在也不许建）
  const repoOut = fx.runCli(['--dry-run', '--run-id', 'p54-9-out'], { reportOverride: repoOutFile });
  assert.equal(repoOut.status, 2);
  assert.match(repoOut.stderr, /report-protected/);
  assert.equal(fs.existsSync(repoOutFile), false, '不得在仓库 out/ 下创建任何文件');

  // CLI：已存在文件 → 拒绝覆盖（内容逐字保留）
  const overwrite = fx.runCli(['--dry-run', '--run-id', 'p54-9-exists'], { reportOverride: existing });
  assert.equal(overwrite.status, 2);
  assert.match(overwrite.stderr, /report-exists/);
  assert.equal(fs.readFileSync(existing, 'utf8'), '{"keep":true}\n');

  // CLI：父目录缺失 → 拒绝递归建目录
  const parentMissing = fx.runCli(['--dry-run', '--run-id', 'p54-9-parent'], { reportOverride: missingParent });
  assert.equal(parentMissing.status, 2);
  assert.match(parentMissing.stderr, /report-parent-missing/);
  assert.equal(fs.existsSync(path.dirname(missingParent)), false);

  assert.equal(fx.ledgerBytes(), null, '输出路径被拒时不得碰 ledger');

  // 编程入口：同样拒绝，report 为 null、error.code 给出原因，且不读预检
  const noArg = await runFormalHoldout({ dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest, runId: 'p54-9-prog' });
  assert.equal(noArg.exitCode, 2);
  assert.equal(noArg.report, null);
  assert.equal(noArg.error.code, 'report-required');

  const progExists = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9-prog2', reportPath: existing,
  });
  assert.equal(progExists.exitCode, 2);
  assert.equal(progExists.error.code, 'report-exists');
  assert.equal(fs.readFileSync(existing, 'utf8'), '{"keep":true}\n');

  // 已存在的正式报告（eval-holdout 报告）不得被预检报告覆盖
  const formalReport = path.join(fx.dir, 'p54-9-formal.json');
  fs.writeFileSync(formalReport, '{"schema":"brickkit-holdout-report/1","verdict":"blind-test-passed"}\n', 'utf8');
  const protectedFormal = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9-prog3', reportPath: formalReport,
  });
  assert.equal(protectedFormal.exitCode, 2);
  assert.equal(protectedFormal.error.code, 'report-exists');
  assert.equal(JSON.parse(fs.readFileSync(formalReport, 'utf8')).verdict, 'blind-test-passed');
});

// ---------------------------------------------------------------- P54-9 follow-up：祖先符号链接/junction 逃逸

test('P54-9d: 祖先 symlink/junction 指向仓库 out/ 或仓库根 → 拒绝（exit 2 report-protected），不写任何字节', async (t) => {
  const fx = makeFixture(t);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p54-9-junc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) 指向仓库 out/ 的 junction，经其中本用例自建的真实子目录折回 out/
  //    （夹具自己造、用完即删：不依赖工作区历史产物，全新检出同样可重复）
  const protectedOut = createProtectedOutFixture(t, ROOT);
  const linkOut = path.join(tmp, 'link-out');
  fs.symlinkSync(protectedOut.repoOut, linkOut, ancestorLinkKind());
  const viaNested = path.join(linkOut, protectedOut.nestedName, 'p54-9-would-not-write.json');
  assert.equal(fs.existsSync(path.dirname(viaNested)), true, '夹具前提：out 下有本用例自建的真实目录');
  const nestedRes = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9d-nested', reportPath: viaNested,
  });
  assert.equal(nestedRes.exitCode, 2);
  assert.equal(nestedRes.report, null);
  assert.equal(nestedRes.error.code, 'report-protected');
  assert.equal(fs.existsSync(viaNested), false, '不得在仓库 out 下创建任何文件');

  // 2) 直接以指向 out/ 的 junction 为父目录（lstat 直接拒绝）
  const viaDirect = path.join(linkOut, 'p54-9-direct-would-not-write.json');
  const directRes = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9d-direct', reportPath: viaDirect,
  });
  assert.equal(directRes.exitCode, 2);
  assert.equal(directRes.error.code, 'report-parent-not-directory');
  assert.equal(fs.existsSync(viaDirect), false);

  // 3) 指向仓库根的 junction，再走进 out/
  const linkRoot = path.join(tmp, 'link-root');
  fs.symlinkSync(ROOT, linkRoot, ancestorLinkKind());
  const viaRoot = path.join(linkRoot, 'out', 'p54-9-root-would-not-write.json');
  const rootRes = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9d-root', reportPath: viaRoot,
  });
  assert.equal(rootRes.exitCode, 2);
  assert.equal(rootRes.error.code, 'report-protected');
  assert.equal(fs.existsSync(viaRoot), false);

  // 4) CLI 同一条：经 junction 折回 out/ → exit 2，不写报告
  const cliRes = fx.runCli(['--dry-run', '--run-id', 'p54-9d-cli'], { reportOverride: viaNested });
  assert.equal(cliRes.status, 2, cliRes.stderr || cliRes.stdout);
  assert.match(cliRes.stderr, /report-protected/);
  assert.equal(fs.existsSync(viaNested), false);

  assert.equal(fx.ledgerBytes(), null, '被拒的路径不得碰 ledger');
});

test('P54-9e: 普通外部临时目录（含新子目录）仍允许；指向外部目录的 symlink 父目录仍被拒', async (t) => {
  const fx = makeFixture(t);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p54-9-ok-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fresh = path.join(tmp, 'report.json');
  const out = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9e-fresh', reportPath: fresh, benchDir: fx.files.benchDir, ledgerPath: fx.files.ledger,
  });
  assert.equal(out.exitCode, 0, JSON.stringify(out.error || out.report?.verdict));
  assert.equal(out.report.verdict, 'ready');
  assert.equal(fs.existsSync(fresh), true, '合法外部临时路径应落盘预检报告');

  const sub = path.join(tmp, 'sub'); fs.mkdirSync(sub);
  const inSub = path.join(sub, 'report.json');
  const subOut = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9e-sub', reportPath: inSub, benchDir: fx.files.benchDir, ledgerPath: fx.files.ledger,
  });
  assert.equal(subOut.exitCode, 0);
  assert.equal(fs.existsSync(inSub), true);

  // 指向外部目录的 symlink 父目录本身仍被拒（契约：parent 必须是真实普通目录）
  const realDir = path.join(tmp, 'realdir'); fs.mkdirSync(realDir);
  const lnk = path.join(tmp, 'lnk'); fs.symlinkSync(realDir, lnk, 'junction');
  const viaLnk = path.join(lnk, 'report.json');
  const lnkOut = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9e-lnk', reportPath: viaLnk, benchDir: fx.files.benchDir, ledgerPath: fx.files.ledger,
  });
  assert.equal(lnkOut.exitCode, 2);
  assert.equal(lnkOut.error.code, 'report-parent-not-directory');
  assert.equal(fs.existsSync(viaLnk), false);
});
