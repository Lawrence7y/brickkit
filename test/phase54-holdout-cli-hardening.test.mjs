// Phase 54-15B：holdout 运行器 CLI 边界加固（tools/eval-holdout.mjs / tools/formal-holdout-run.mjs）。
//
// 钉死的三条新契约（均先以临时夹具复现问题，再断言修复）：
//   1) 错误消息脱敏：dataset / plan / 预测清单 / 预测文件 / ledger 坏行 / --rubric 的读取失败
//      消息是稳定的原因码描述（`<label> 无法读取（<code>）：系统错误详情已省略`），
//      JSON 报告与 CLI stderr/stdout 都不含系统错误原文、不含任何绝对路径（临时目录或仓库路径）。
//   2) objectId 输出边界：holdout objectId 直接用作 diff 输出目录名，含路径分隔符 / `..` 的值
//      会把 diff 产物写到报告目录之外。现在在**任何字节写出之前**失败关闭：exit 2 结构化
//      `object-id-unsafe`，不写报告、不写 ledger、不产生任何 diff 目录（合法 id 的完整评估
//      照常把 `<objectId>-diff` 落在报告目录内）。
//   3) 预测绑定守卫：零/单对象且缺可用的 --pred 时返回结构化 `pred-missing`（exit 2），
//      不再让 null 流进 path.resolve 抛出带调用栈的 TypeError；多对象一一对应的映射契约不变。
//
// 所有输入、报告、账本都在独立临时目录里；模型/照片只借用仓库内已有合成渲染 dev 夹具
// （examples/cottage.brick.json、bench/fixtures/cottage-photos），不是真实留出数据，
// 也不碰正式账本（bench/fixtures/holdout.run.v1.ledger.jsonl）与仓库 out/。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import {
  HOLDOUT_EXIT,
  findUnsafeHoldoutObjectId,
  resolvePredictionBinding,
  SAFE_OBJECT_ID_PATTERN,
  runHoldout,
} from '../tools/eval-holdout.mjs';
import { preflightFormalHoldoutRun, runFormalHoldout } from '../tools/formal-holdout-run.mjs';
import { withHeavyLock } from './helpers/heavy-test-lock.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVAL_CLI = path.join(ROOT, 'tools/eval-holdout.mjs');
const FORMAL_CLI = path.join(ROOT, 'tools/formal-holdout-run.mjs');

/** 仓库内合成渲染 dev 夹具（与 phase53 同源；不是真实留出数据）。 */
const COTTAGE = Object.freeze({
  model: 'examples/cottage.brick.json',
  dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
  photo: 'bench/fixtures/cottage-photos/flat_0.png',
});

const photo = (id, file, shaChar) => ({
  id, file, kind: 'exterior', azimuth: 0, elevation: 0, roll: 0,
  poseSource: 'measured', sha256: shaChar.repeat(64), maskReviewed: true, role: 'appearance',
});

const shaCharOf = (objectId) => {
  let sum = 0;
  for (const ch of objectId) sum = (sum + ch.charCodeAt(0)) % 6;
  return String.fromCharCode(97 + sum); // a-f，保证 sha256 夹具始终是合法十六进制串
};

const holdoutObject = (objectId, familyId, spec) => ({
  objectId,
  familyId,
  sourceType: 'synthetic-render',
  capturedAt: '2026-12-03',
  split: 'holdout',
  photos: [photo(`p-${objectId}`, spec.photo, shaCharOf(objectId))],
  truth: { level: 'part-bom', source: 'counted', modelPath: spec.model },
  expectedDims: { ...spec.dims },
  scaleReferenceNote: 'phase54 临时夹具（合成渲染 dev 模型，不是真实留出数据）',
});

const family = (familyId, objectId) => ({
  familyId,
  plannedObjectIds: [objectId],
  plannedSourceType: 'synthetic-render',
  plannedTruthLevel: 'part-bom',
  sealedBy: 'phase54-test',
  sealedAt: '2026-12-03T00:00:00Z',
  note: 'phase54 临时夹具',
});

/**
 * 独立临时目录夹具：默认单 holdout 对象（obj-cottage）。objectIds 可换成任意 id（含恶意形状）。
 * 预测文件复制自仓库合成 dev 模型（清单内相对路径按清单目录解析，与协议一致）。
 */
function makeFixture(t, { objectIds = ['obj-cottage'], manifest = undefined, ledgerText = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-phase54-hardening-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {
    dir,
    dataset: path.join(dir, 'dataset.holdout.json'),
    plan: path.join(dir, 'plan.json'),
    manifest: path.join(dir, 'preds.manifest.json'),
    report: path.join(dir, 'report.json'),
    ledger: path.join(dir, 'ledger.jsonl'),
    benchDir: path.join(dir, 'bench'),
    missing: path.join(dir, 'nope-missing.json'),
  };
  fs.mkdirSync(files.benchDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'preds'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, COTTAGE.model), path.join(dir, 'preds/cottage.brick.json'));

  const objects = objectIds.map((id) => holdoutObject(id, `fam-${id.replace(/\W/g, '-')}`, COTTAGE));
  fs.writeFileSync(files.dataset, JSON.stringify({
    schema: DATASET_SCHEMA, id: 'dataset.holdout.phase54', createdAt: '2026-12-03', objects,
  }));
  fs.writeFileSync(files.plan, JSON.stringify({
    schema: HOLDOUT_PLAN_SCHEMA, id: 'holdout.plan.phase54', status: 'collected',
    families: objects.map((o) => family(o.familyId, o.objectId)),
  }));

  const manifestValue = manifest === undefined
    ? { predictions: Object.fromEntries(objectIds.map((id) => [id, 'preds/cottage.brick.json'])) }
    : manifest;
  if (manifestValue !== null) {
    fs.writeFileSync(files.manifest, JSON.stringify(manifestValue));
  }
  if (ledgerText !== null) fs.writeFileSync(files.ledger, ledgerText);

  let reportSeq = 0;
  const freshReport = () => path.join(dir, `report-${reportSeq += 1}.json`);
  const run = (args = {}) => runHoldout({
    datasetPath: files.dataset,
    planPath: files.plan,
    predManifestPath: files.manifest,
    runId: 'phase54-run-1',
    reportPath: freshReport(),
    ledgerPath: files.ledger,
    benchDir: files.benchDir,
    diff: false,
    ...args,
  });
  return { dir, files, run, freshReport };
}

// ---------------------------------------------------------------- 泄漏断言工具

/** 绝不允许出现在错误消息 / stderr 里的内容：绝对路径、系统错误原文签名。 */
const LEAK_PATTERNS = [
  { re: /[A-Za-z]:[\\/]/, why: 'Windows 盘符绝对路径' },
  { re: /no such file|permission denied|directory not empty/i, why: '系统错误原文' },
  { re: /ENOENT:|EISDIR:|EACCES:|EPERM:/, why: '原始 fs 错误签名' },
];

const assertRedacted = (text, label, { tempDir = null } = {}) => {
  assert.equal(typeof text, 'string', `${label} 必须是字符串`);
  for (const { re, why } of LEAK_PATTERNS) {
    assert.ok(!re.test(text), `${label} 泄漏了${why}：${JSON.stringify(text.slice(0, 200))}`);
  }
  if (tempDir) {
    assert.ok(!text.includes(tempDir), `${label} 泄漏了临时目录：${tempDir}`);
  }
};

/** 递归收集对象里全部字符串值，逐个做脱敏断言（blockedBy / checks / error 的全部字段）。 */
const assertObjectRedacted = (value, label, opts = {}) => {
  const walk = (node, at) => {
    if (typeof node === 'string') {
      assertRedacted(node, `${label}${at}`, { tempDir: opts.tempDir });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, `${at}[${i}]`));
      return;
    }
    if (node && typeof node === 'object') {
      for (const [key, item] of Object.entries(node)) walk(item, `${at}.${key}`);
    }
  };
  walk(value, '');
};

// ---------------------------------------------------------------- 发现 1：错误消息脱敏

test('发现1：dataset 读不到 → 原因码消息，报告与预检均无绝对路径/系统错误原文', async (t) => {
  const fx = makeFixture(t);
  const out = await runHoldout({
    datasetPath: fx.files.missing, planPath: fx.files.plan, reportPath: fx.freshReport(),
  });
  assert.equal(out.exitCode, HOLDOUT_EXIT.usage);
  assert.deepEqual(out.report.blockedBy, {
    code: 'dataset-unreadable', msg: 'dataset 无法读取（ENOENT）：系统错误详情已省略',
  });
  // 报告的错误承载字段逐字段脱敏（报告自身的 dataset.path 是调用方参数回显，属既有契约）。
  assertObjectRedacted(out.report.blockedBy, 'blockedBy', { tempDir: fx.dir });

  const pf = preflightFormalHoldoutRun({ datasetPath: fx.files.missing, planPath: fx.files.plan });
  assert.equal(pf.exitCode, HOLDOUT_EXIT.usage);
  const dsCheck = pf.checks.find((c) => c.id === 'dataset-readable');
  assert.equal(dsCheck.code, 'dataset-unreadable');
  assert.equal(dsCheck.msg, 'dataset 无法读取（ENOENT）：系统错误详情已省略');
  assertObjectRedacted({ checks: pf.checks, blockedBy: pf.blockedBy }, 'preflight', { tempDir: fx.dir });

  // 正式入口的 dry-run 预检报告同样脱敏。
  const formal = await runFormalHoldout({
    dryRun: true, datasetPath: fx.files.missing, planPath: fx.files.plan, reportPath: fx.freshReport(),
  });
  assert.equal(formal.exitCode, HOLDOUT_EXIT.usage);
  assertObjectRedacted(formal.report.blockedBy ?? {}, 'formal blockedBy', { tempDir: fx.dir });
  assertObjectRedacted({ checks: formal.report.checks }, 'formal checks', { tempDir: fx.dir });
});

test('发现1：plan 读不到 → 原因码消息（eval-holdout 与 preflight 同一口径）', async (t) => {
  const fx = makeFixture(t);
  const out = await fx.run({ planPath: fx.files.missing });
  assert.equal(out.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(out.report.blockedBy.code, 'plan-unreadable');
  assert.equal(out.report.blockedBy.msg, 'plan 无法读取（ENOENT）：系统错误详情已省略');
  assertObjectRedacted(out.report.blockedBy, 'blockedBy', { tempDir: fx.dir });

  const pf = preflightFormalHoldoutRun({ datasetPath: fx.files.dataset, planPath: fx.files.missing });
  assert.equal(pf.blockedBy.code, 'plan-unreadable');
  assert.equal(pf.blockedBy.msg, 'plan 无法读取（ENOENT）：系统错误详情已省略');
});

test('发现1：预测清单/预测文件读不到 → 消息脱敏，blockedBy.path 记录清单声明值', async (t) => {
  // 清单文件缺失。
  const fxManifestMissing = makeFixture(t, { manifest: null });
  const mfMissing = await fxManifestMissing.run();
  assert.equal(mfMissing.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(mfMissing.report.blockedBy.code, 'pred-manifest-unreadable');
  assert.equal(mfMissing.report.blockedBy.msg, '预测清单 无法读取（ENOENT）：系统错误详情已省略');
  assertObjectRedacted(mfMissing.report.blockedBy, 'pred-manifest-unreadable', { tempDir: fxManifestMissing.dir });

  // 清单指向不存在的预测文件：path 必须是声明值（相对），不得回显解析后的绝对路径。
  const fxPredMissing = makeFixture(t, {
    manifest: { predictions: { 'obj-cottage': 'preds/nope.brick.json' } },
  });
  const predMissing = await fxPredMissing.run();
  assert.equal(predMissing.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(predMissing.report.blockedBy.code, 'pred-unreadable');
  assert.equal(predMissing.report.blockedBy.path, 'preds/nope.brick.json');
  assert.equal(predMissing.report.blockedBy.msg, '对象「obj-cottage」的预测文件无法读取（ENOENT）：系统错误详情已省略');
  assertObjectRedacted(predMissing.report.blockedBy, 'pred-unreadable', { tempDir: fxPredMissing.dir });
});

test('发现1：ledger 坏行 → 保留行号与原因码，不携带原行内容或路径', async (t) => {
  const fx = makeFixture(t, { ledgerText: '{ 这不是 JSON\n' });
  const out = await fx.run({ diff: false });
  assert.equal(out.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(out.report.blockedBy.code, 'ledger-corrupt');
  assert.deepEqual(out.report.blockedBy.errors, [
    { code: 'ledger-corrupt', msg: '第 1 行无法解析（json-parse）：系统错误详情已省略' },
  ]);
  assertObjectRedacted(out.report.blockedBy, 'ledger-corrupt', { tempDir: fx.dir });
});

test('发现1：CLI stderr/stdout 无绝对路径与系统错误原文（两家 CLI，dataset 读不到场景）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-phase54-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, 'nope-dataset.json');
  const common = ['--dataset', missing, '--plan', missing, '--report', path.join(dir, 'report.json')];

  // eval-holdout：非 --json 人类输出会把 blockedBy JSON 打到 stdout（报告路径行回显的是调用方
  // 自己传入的 --report 参数，属既有契约；扫描前先剥去该回显，只验“除此之外无任何绝对路径”）。
  const evalRes = spawnSync(process.execPath, [EVAL_CLI, ...common], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(evalRes.status, HOLDOUT_EXIT.usage, evalRes.stderr || evalRes.stdout);
  const evalOut = evalRes.stdout.split(path.join(dir, 'report.json')).join('<report-arg-echo>');
  assertRedacted(evalOut, 'eval-holdout stdout', { tempDir: dir });
  assertRedacted(evalRes.stderr, 'eval-holdout stderr', { tempDir: dir });

  // formal-holdout-run：预检拦下，检查项消息里曾泄漏；预检报告本身也必须脱敏。
  const reportFile = path.join(dir, 'preflight.json');
  const formalRes = spawnSync(process.execPath, [FORMAL_CLI,
    '--dataset', missing, '--plan', missing, '--report', reportFile, '--dry-run',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(formalRes.status, HOLDOUT_EXIT.usage, formalRes.stderr || formalRes.stdout);
  const formalOut = formalRes.stdout.split(reportFile).join('<report-arg-echo>')
    .split(reportFile.split(path.sep).join('/')).join('<report-arg-echo>');
  assertRedacted(formalOut, 'formal stdout', { tempDir: dir });
  assertRedacted(formalRes.stderr, 'formal stderr', { tempDir: dir });
  assert.ok(fs.existsSync(reportFile), '预检报告应已落盘');
  assertRedacted(fs.readFileSync(reportFile, 'utf8'), '预检报告全文', { tempDir: dir });
});

test('发现1：--rubric 读不到 → stderr 原因码消息（eval-holdout 专用参数）', (t) => {
  const fx = makeFixture(t);
  const report = fx.freshReport();
  const res = spawnSync(process.execPath, [EVAL_CLI,
    '--dataset', fx.files.dataset, '--plan', fx.files.plan, '--report', report,
    '--rubric', path.join(fx.dir, 'nope.rubric.json'),
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(res.status, HOLDOUT_EXIT.usage, res.stderr || res.stdout);
  assert.match(res.stderr, /--rubric 读取失败（ENOENT）：系统错误详情已省略/);
  assertRedacted(res.stderr, 'rubric stderr', { tempDir: fx.dir });
});

// ---------------------------------------------------------------- 发现 2：objectId 输出边界

test('发现2：SAFE_OBJECT_ID_PATTERN 白名单与 findUnsafeHoldoutObjectId 的形状判定', () => {
  for (const id of ['obj-cottage', 'cottage-synthetic-01', 'lantern-real-gt4', 'obj_dev.1-x', 'a']) {
    assert.ok(SAFE_OBJECT_ID_PATTERN.test(id), `${id} 应是安全 id`);
  }
  for (const id of ['../escape', '..\\escape', 'C:\\abs', 'a/b', 'a.', 'a ', '.hidden', '', 'a/b/c']) {
    assert.ok(!SAFE_OBJECT_ID_PATTERN.test(id), `${JSON.stringify(id)} 必须拒绝`);
  }
  assert.equal(findUnsafeHoldoutObjectId([{ objectId: 'obj-ok' }]), null);
  assert.equal(findUnsafeHoldoutObjectId([{ objectId: 'obj-ok' }, { objectId: '../bad' }]), '../bad');
  assert.equal(findUnsafeHoldoutObjectId([{ objectId: 7 }]), 7);
  assert.equal(findUnsafeHoldoutObjectId([]), null);
});

test('发现2：穿越 objectId → 失败关闭：exit 2 object-id-unsafe，不写报告/ledger/任何 diff 目录', async (t) => {
  const fx = makeFixture(t, { objectIds: ['../escape-obj'] });
  const out = await fx.run({ diff: true, runId: 'phase54-traversal-1' });
  assert.equal(out.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(out.report, null, '失败关闭：不写报告');
  assert.equal(out.reportFile, null);
  assert.equal(out.error.code, 'object-id-unsafe');
  assert.match(out.error.msg, /不能安全用作 diff 输出目录名/);
  assert.match(out.error.msg, /未写入任何文件/);
  assertRedacted(out.error.msg, 'object-id-unsafe msg', { tempDir: fx.dir });

  // 夹具目录里没有报告、没有 ledger、没有 -diff 产物；父目录（tmpdir）也没有穿越写出的目录。
  assert.equal(fs.existsSync(fx.files.report), false);
  assert.equal(fs.existsSync(fx.files.ledger), false);
  assert.equal(fs.readdirSync(fx.dir).filter((n) => n.endsWith('-diff')).join(','), '',
    '夹具目录内不得出现 diff 输出目录');
  assert.deepEqual(
    fs.readdirSync(path.join(fx.dir, '..')).filter((n) => n.endsWith('-diff')),
    [],
    '报告目录之外（父目录）不得出现穿越写出的 diff 目录',
  );

  // Windows 风格反斜杠穿越同样被拒。
  const fxBack = makeFixture(t, { objectIds: ['..\\..\\evil-obj'] });
  const outBack = await fxBack.run({ diff: true, runId: 'phase54-traversal-2' });
  assert.equal(outBack.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(outBack.error.code, 'object-id-unsafe');
  assert.equal(fs.readdirSync(fxBack.dir).filter((n) => n.endsWith('-diff')).join(','), '');
});

test('发现2：formal 入口原样上抛 object-id-unsafe，同样不写任何文件', async (t) => {
  const fx = makeFixture(t, { objectIds: ['../escape-obj'] });
  const reportPath = fx.freshReport();
  const out = await runFormalHoldout({
    datasetPath: fx.files.dataset, planPath: fx.files.plan,
    predManifestPath: fx.files.manifest, runId: 'phase54-traversal-3',
    reportPath, ledgerPath: fx.files.ledger, benchDir: fx.files.benchDir, diff: true,
  });
  assert.equal(out.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(out.error?.code, 'object-id-unsafe', '委派方的失败关闭错误必须上抛给 CLI');
  assert.equal(out.report, null);
  assert.equal(fs.existsSync(reportPath), false, 'formal 入口同样不落报告');
  assert.equal(fs.existsSync(fx.files.ledger), false, 'formal 入口同样不写 ledger');
  assert.equal(fs.readdirSync(fx.dir).filter((n) => n.endsWith('-diff')).join(','), '');
});

test('发现2：合法 objectId 的完整评估照常运行，diff 产物只落在报告目录内', async (t) => {
  const fx = makeFixture(t, { objectIds: ['obj-cottage'] });
  // 完整 diff 是 20s+ 重负载，与其它重负载测试串行。
  const out = await withHeavyLock(() => fx.run({ diff: true, runId: 'phase54-boundary-ok' }), {
    label: 'phase54-holdout-cli-hardening:full-diff',
  });
  assert.notEqual(out.exitCode, HOLDOUT_EXIT.usage,
    `合法 id 不得被边界检查误拒：${JSON.stringify(out.error ?? out.report?.blockedBy)}`);
  assert.ok(out.report, '合法 id 必须产出报告');
  // diff 输出目录落在报告同目录（夹具目录内），且夹具外没有任何 -diff 目录。
  assert.ok(fs.existsSync(path.join(fx.dir, 'obj-cottage-diff')), 'diff 输出目录应在报告目录内');
  assert.deepEqual(
    fs.readdirSync(path.join(fx.dir, '..')).filter((n) => n.endsWith('-diff')),
    [],
    '报告目录之外不得出现 diff 输出目录',
  );
});

// ---------------------------------------------------------------- 发现 3：预测绑定守卫

test('发现3：零/单对象且缺 --pred → 结构化 pred-missing，不抛 TypeError', (t) => {
  const one = [{ objectId: 'obj-cottage', familyId: 'fam-cottage', split: 'holdout' }];
  for (const holdoutObjects of [[], one]) {
    for (const predPath of [null, undefined, '', '   ']) {
      const r = resolvePredictionBinding({ holdoutObjects, predPath, predManifestPath: null });
      assert.equal(r.ok, false, `objects=${holdoutObjects.length} pred=${JSON.stringify(predPath)} 应结构化失败`);
      assert.equal(r.blockedBy.code, 'pred-missing');
      assert.match(r.blockedBy.msg, /缺少预测来源/);
      assert.equal(Object.hasOwn(r, 'stack'), false, '不得携带调用栈');
    }
  }
  // 多对象一一对应的映射契约保持不变：空预测表 → pred-mapping-missing（点名缺哪个）。
  const emptyManifest = path.join(os.tmpdir(), `bk-phase54-empty-mf-${Date.now()}.json`);
  t.after(() => fs.rmSync(emptyManifest, { force: true }));
  fs.writeFileSync(emptyManifest, JSON.stringify({ predictions: {} }));
  const two = [one[0], { objectId: 'obj-mecha', familyId: 'fam-mecha', split: 'holdout' }];
  const missingMapping = resolvePredictionBinding({
    holdoutObjects: two, predPath: null, predManifestPath: emptyManifest,
  });
  assert.equal(missingMapping.ok, false);
  assert.equal(missingMapping.blockedBy.code, 'pred-mapping-missing');
  assert.deepEqual(missingMapping.blockedBy.missing, ['obj-cottage', 'obj-mecha']);
  // 多对象只给 --pred 仍是既有的 pred-manifest-required-for-multi-object。
  const multiWithPred = resolvePredictionBinding({
    holdoutObjects: two, predPath: 'examples/cottage.brick.json', predManifestPath: null,
  });
  assert.equal(multiWithPred.ok, false);
  assert.equal(multiWithPred.blockedBy.code, 'pred-manifest-required-for-multi-object');
});

test('发现3：runHoldout / preflight 的缺预测来源路径保持结构化 exit 2（无栈、无报告写入泄漏）', async (t) => {
  const fx = makeFixture(t);
  // runHoldout：单对象 collected + runId，但没有任何预测来源 → 既有守卫 code 不变。
  const out = await fx.run({ predManifestPath: null, predPath: null, runId: 'phase54-nopred-1' });
  assert.equal(out.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(out.report.blockedBy.code, 'pred-or-run-id-missing');
  assertRedacted(JSON.stringify(out.report.blockedBy), 'pred-or-run-id-missing', { tempDir: fx.dir });

  // preflight：同样的输入 → 同码（镜像守卫），只读不写。
  const pf = preflightFormalHoldoutRun({
    datasetPath: fx.files.dataset, planPath: fx.files.plan,
    predPath: null, predManifestPath: null, runId: 'phase54-nopred-2',
    ledgerPath: fx.files.ledger, benchDir: fx.files.benchDir,
  });
  assert.equal(pf.exitCode, HOLDOUT_EXIT.usage);
  assert.equal(pf.blockedBy.code, 'pred-or-run-id-missing');
  assert.ok(pf.checks.find((c) => c.id === 'prediction-bound' && c.ok === false));
});

// ---------------------------------------------------------------- 兜底：truth 读不到不再裸抛

test('发现1（附带）：truth.modelPath 指向不存在的文件 → 结构化低分失败，不裸抛 ENOENT 栈', async (t) => {
  const fx = makeFixture(t);
  // 把真值路径改成不存在的绝对路径（写死在 dataset 里）。
  // familyId 必须与 makeFixture 写进 plan 的 `fam-<objectId>` 一致（P54-16 会核对 dataset↔plan 绑定）。
  const objects = [{
    ...holdoutObject('obj-cottage', 'fam-obj-cottage', COTTAGE),
    truth: { level: 'part-bom', source: 'counted', modelPath: path.join(fx.dir, 'nope.truth.json') },
  }];
  fs.writeFileSync(fx.files.dataset, JSON.stringify({
    schema: DATASET_SCHEMA, id: 'ds', createdAt: '2026-12-03', objects,
  }));
  const out = await fx.run({ diff: false, runId: 'phase54-truth-missing' });
  // 不崩；真值缺失按 rubric.requireTruthModel 判不通过，并在 notes 留痕。
  assert.equal(out.exitCode, HOLDOUT_EXIT.failed);
  assert.equal(out.report.results[0].ok, false);
  assert.ok(out.report.results[0].reasons.includes('truth-model-required'));
  assert.ok(out.report.results[0].notes.includes('truth-unreadable'));
  // 错误原因与备注脱敏（prediction.path 是 displayPathOf 审计字段，属既有契约，不在本断言范围）。
  assertRedacted(JSON.stringify(out.report.results[0].reasons), 'results reasons', { tempDir: fx.dir });
  assertRedacted(JSON.stringify(out.report.results[0].notes), 'results notes', { tempDir: fx.dir });
});
