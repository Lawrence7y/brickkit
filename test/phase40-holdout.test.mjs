// Phase 40A：正式 holdout 评估的两处假绿修复回归（多对象逐项绑定预测 + --no-diff 不得冒充通过）。
//
// 钉死的语义：
//   1) 多对象 holdout 必须逐对象绑定预测（`--pred-manifest`）：一份预测套给多个对象，等于拿 A 的预测
//      给 B 打分——报告里有分数，实际什么都没评估。单对象继续兼容 `--pred`；两参数互斥（exit 2）。
//   2) 缺漏 / 多余 / 无效预测在**读任何真值之前**拒绝（exit 2），不写 ledger。
//   3) 逐项计算并留存 path/digest；报告、ledger、CLI 三处一致。
//   4) `--no-diff` 跳过了轮廓对账 → 结论最高 `partial-evaluation`（exit 3），**永远**不是
//      `blind-test-passed`（exit 0）；已判定的条件不达标时失败原因照旧保留（`blind-test-failed` / exit 1）。
//   5) 评估（含 partial）照样消耗 runId 与 family：已暴露真值的家族不可重放，换一份预测也不行。
//   6) pending 仍然 exit 4，且不写 ledger。
//
// 所有输入、报告、账本都在独立临时目录里；真值/照片只借用仓库内**已有 dev 模型与 dev 照片**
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
import {
  HOLDOUT_EXIT, PARTIAL_VERDICT_NOTE, PARTIAL_FAILED_NOTE,
  resolveExplicitReportFile, resolvePredictionBinding, runHoldout, validatePredictionModelShape,
} from '../tools/eval-holdout.mjs';
import { createProtectedOutFixture, ancestorLinkKind } from './helpers/protected-out-fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/eval-holdout.mjs');

const sha256Of = (value) => crypto.createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value))
  .digest('hex');
const sha256OfModelFile = (file) => sha256Of(JSON.parse(fs.readFileSync(file, 'utf8')));
const displayPath = (file) => path.resolve(file).split(path.sep).join('/');
const readLedgerLines = (file) => fs.readFileSync(file, 'utf8')
  .split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => JSON.parse(line));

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

// 夹具照片/模型借自仓库的**合成渲染** dev 夹具（`bench/fixtures/*-photos`）：
// `sourceType` / `plannedSourceType` 必须如实标 `synthetic-render`，不得标成 `real-photo`（那不是实拍）。
const holdoutObject = (objectId, familyId, spec, { shaChar = 'a', truthModelPath = null } = {}) => ({
  objectId,
  familyId,
  sourceType: 'synthetic-render',
  capturedAt: '2026-12-03',
  split: 'holdout',
  photos: [photo(`p-${objectId}`, spec.photo, shaChar)],
  truth: { level: 'part-bom', source: 'counted', modelPath: truthModelPath ?? spec.model },
  expectedDims: { ...spec.dims },
  scaleReferenceNote: 'dev 模型自洽（phase40 测试夹具，不是真实留出数据）',
});

const family = (familyId, objectId) => ({
  familyId,
  plannedObjectIds: [objectId],
  plannedSourceType: 'synthetic-render',
  plannedTruthLevel: 'part-bom',
  sealedBy: 'phase40-test',
  sealedAt: '2026-12-03T00:00:00Z',
  note: 'phase40 临时夹具',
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
 * 在独立临时目录里搭一份 holdout 夹具：默认是「两个 holdout 对象 + 两份预测副本 + 相对路径清单」。
 * 预测文件复制到 `<dir>/preds/`，清单里写 `preds/xxx.brick.json` —— 用来验证相对路径按**清单目录**解析。
 */
function makeFixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-phase40-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {
    dir,
    dataset: path.join(dir, 'dataset.holdout.json'),
    plan: path.join(dir, 'plan.json'),
    manifest: path.join(dir, 'preds.manifest.json'),
    report: path.join(dir, 'report.json'),
    ledger: path.join(dir, 'ledger.jsonl'),
    noBench: path.join(dir, 'no-bench'),
    predsDir: path.join(dir, 'preds'),
  };
  fs.mkdirSync(files.predsDir, { recursive: true });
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
    id: 'holdout.plan.phase40',
    status: 'collected',
    families: objects.map((o) => family(o.familyId, o.objectId)),
  };
  fs.writeFileSync(files.dataset, JSON.stringify({ schema: DATASET_SCHEMA, id: 'dataset.holdout.phase40', createdAt: '2026-12-03', objects }));
  fs.writeFileSync(files.plan, JSON.stringify(plan));

  const manifest = overrides.manifest === undefined
    ? { predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-mecha': 'preds/mecha.brick.json' } }
    : overrides.manifest;
  if (manifest !== null) {
    fs.writeFileSync(files.manifest, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  }

  let reportSeq = 0;
  let lastReport = null;
  const run = (args = {}) => {
    reportSeq += 1;
    lastReport = path.join(files.dir, `report-${reportSeq}.json`);
    return runHoldout({
      datasetPath: files.dataset,
      planPath: files.plan,
      predManifestPath: files.manifest,
      runId: 'phase40-run-1',
      reportPath: lastReport,
      ledgerPath: files.ledger,
      benchDir: files.noBench,
      diff: false,
      ...args,
    });
  };

  return {
    dir,
    files,
    predFiles,
    digests: {
      cottage: sha256OfModelFile(predFiles.cottage),
      mecha: sha256OfModelFile(predFiles.mecha),
    },
    run,
    lastReportPath: () => lastReport,
  };
}

const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });

// ---------------------------------------------------------------- 退出码语义

test('退出码与文案：partial 独占 exit 3，不与正式成功（0）或 pending（4）混用', () => {
  assert.equal(HOLDOUT_EXIT.passed, 0);
  assert.equal(HOLDOUT_EXIT.failed, 1);
  assert.equal(HOLDOUT_EXIT.usage, 2);
  assert.equal(HOLDOUT_EXIT.partial, 3);
  assert.equal(HOLDOUT_EXIT.notCollected, 4);
  assert.match(PARTIAL_VERDICT_NOTE, /partial-evaluation/);
  assert.match(PARTIAL_VERDICT_NOTE, /--no-diff/);
  assert.ok(PARTIAL_VERDICT_NOTE.includes('不是 blind-test-passed'));
  assert.match(PARTIAL_VERDICT_NOTE, /不得当作盲测通过/);
  assert.match(PARTIAL_FAILED_NOTE, /--no-diff/);
});

// ---------------------------------------------------------------- 多对象逐项绑定

test('多对象 + 相对路径清单：逐对象绑定、逐项留存 path/digest，报告与 ledger 一致', async (t) => {
  const fx = makeFixture(t);
  const out = await fx.run();

  // --no-diff 下两个对象自身条件全部达标 → 也只能是 partial-evaluation（exit 3），不是 0。
  assert.equal(out.exitCode, 3, JSON.stringify(out.report.results?.map((r) => r.reasons)));
  assert.equal(out.report.verdict, 'partial-evaluation');
  assert.equal(out.report.verdictNote, PARTIAL_VERDICT_NOTE);
  assert.deepEqual(out.report.evaluation, { diffEnabled: false, scope: 'partial', missingGates: ['diff'] });

  // 两个对象各自用自己的预测，且都是自比（partF1=1）——若误用同一份预测，其中一项必然掉下来。
  assert.equal(out.report.results.length, 2);
  const byId = new Map(out.report.results.map((r) => [r.objectId, r]));
  for (const objectId of ['obj-cottage', 'obj-mecha']) {
    const row = byId.get(objectId);
    assert.equal(row.ok, true, `${objectId}: ${JSON.stringify(row.reasons)}`);
    assert.equal(row.partF1, 1, `${objectId} 必须是自比才可能 partF1=1`);
    assert.equal(row.scale.ok, true, `${objectId} 尺度应自洽`);
    assert.deepEqual(row.diff, { score: null, skipped: 'no-diff' }, '跳过轮廓对账必须在行内留痕');
  }

  // path 按清单目录解析（不是仓库根 / 当前工作目录），digest 指向真正被读的那份模型。
  const cottageRow = byId.get('obj-cottage');
  const mechaRow = byId.get('obj-mecha');
  assert.equal(cottageRow.prediction.path, displayPath(fx.predFiles.cottage));
  assert.equal(cottageRow.prediction.digest, fx.digests.cottage);
  assert.equal(cottageRow.prediction.declared, 'preds/cottage.brick.json');
  assert.equal(cottageRow.prediction.source, 'pred-manifest');
  assert.equal(mechaRow.prediction.path, displayPath(fx.predFiles.mecha));
  assert.equal(mechaRow.prediction.digest, fx.digests.mecha);
  assert.notEqual(cottageRow.prediction.digest, mechaRow.prediction.digest, '两个对象必须绑定到不同预测');

  // 报告顶层与逐行一致；清单模式下 model 为 null、predManifest 有 path/digest。
  assert.equal(out.report.model, null);
  assert.equal(out.report.predManifest.path, displayPath(fx.files.manifest));
  assert.equal(out.report.predManifest.digest, sha256Of(JSON.parse(fs.readFileSync(fx.files.manifest, 'utf8'))));
  assert.deepEqual(
    out.report.predictions.map((p) => ({ objectId: p.objectId, path: p.path, digest: p.digest })),
    [{ objectId: 'obj-cottage', path: displayPath(fx.predFiles.cottage), digest: fx.digests.cottage },
      { objectId: 'obj-mecha', path: displayPath(fx.predFiles.mecha), digest: fx.digests.mecha }],
  );

  // ledger：一行；verdict/evaluation/predictions/results 与报告逐字一致。
  const entries = readLedgerLines(fx.files.ledger);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.verdict, 'partial-evaluation');
  assert.deepEqual(entry.evaluation, out.report.evaluation);
  assert.deepEqual(entry.predictions, out.report.predictions);
  assert.deepEqual(entry.model, out.report.model);
  assert.deepEqual(entry.predManifest, out.report.predManifest);
  assert.deepEqual(entry.results, out.report.results);
  assert.deepEqual(entry.objectIds, ['obj-cottage', 'obj-mecha']);
  assert.deepEqual(entry.familyIds, ['fam-cottage', 'fam-mecha']);
  assert.equal(entry.modelDigest, null, '清单模式下不再有「单一 model」');
  assert.equal(entry.modelPath, null);
});

test('清单里的绝对路径同样可用（相对按清单目录、绝对原样），混用也行', async (t) => {
  const mechaAbs = displayPath(path.join(ROOT, MECHA.model));
  const fx = makeFixture(t, {
    manifest: {
      predictions: {
        'obj-cottage': 'preds/cottage.brick.json',
        'obj-mecha': mechaAbs,
      },
    },
  });
  const out = await fx.run();
  assert.equal(out.exitCode, 3, JSON.stringify(out.report.results?.map((r) => r.reasons)));
  const mechaRow = out.report.results.find((r) => r.objectId === 'obj-mecha');
  // 声明的绝对路径原样保留在 declared 里，path 按统一展示口径归一（仓库内 → 仓库相对路径）。
  assert.equal(mechaRow.prediction.declared, mechaAbs);
  assert.equal(mechaRow.prediction.path, MECHA.model);
  assert.equal(mechaRow.prediction.digest, sha256OfModelFile(path.join(ROOT, MECHA.model)));
  assert.equal(mechaRow.ok, true);
});

test('调换映射被抓到：每个对象只按自己绑定的预测打分，错配即失败（原因保留）', async (t) => {
  // 故意把两份预测互换：cottage 对象拿到 mecha 预测，反之亦然。
  const fx = makeFixture(t, {
    manifest: { predictions: { 'obj-cottage': 'preds/mecha.brick.json', 'obj-mecha': 'preds/cottage.brick.json' } },
  });
  const out = await fx.run();
  assert.equal(out.exitCode, 1, JSON.stringify(out.report.results?.map((r) => r.reasons)));
  assert.equal(out.report.verdict, 'blind-test-failed');
  assert.equal(out.report.verdictNote, PARTIAL_FAILED_NOTE, '--no-diff 下的失败必须点明少跑了轮廓对账');
  assert.deepEqual(out.report.evaluation, { diffEnabled: false, scope: 'partial', missingGates: ['diff'] });

  const byId = new Map(out.report.results.map((r) => [r.objectId, r]));
  const cottageRow = byId.get('obj-cottage');
  const mechaRow = byId.get('obj-mecha');
  // 绑定证据：cottage 行指向 mecha 预测（清单里就是这么写的），证明映射被逐项遵守而不是共用一份。
  assert.equal(cottageRow.prediction.digest, fx.digests.mecha);
  assert.equal(mechaRow.prediction.digest, fx.digests.cottage);
  // 失败原因必须保留（不被 partial 冲掉）。
  for (const row of [cottageRow, mechaRow]) {
    assert.equal(row.ok, false);
    assert.ok(row.reasons.some((r) => r.startsWith('partF1 ')), `缺 partF1 原因：${JSON.stringify(row.reasons)}`);
    assert.ok(row.reasons.includes('scale-gate-failed'), `缺 scale-gate-failed：${JSON.stringify(row.reasons)}`);
    assert.ok(row.partF1 < 0.8);
    assert.equal(row.scale.ok, false);
  }
  // 失败的评估也照样记账（消耗的是这两个 family）。
  const entries = readLedgerLines(fx.files.ledger);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].verdict, 'blind-test-failed');
  assert.deepEqual(entries[0].results, out.report.results);
});

test('多对象只给 --pred → exit 2（一份预测套多个对象等于什么都没评估），不写 ledger', async (t) => {
  const fx = makeFixture(t);
  const out = await fx.run({ predManifestPath: null, predPath: COTTAGE.model });
  assert.equal(out.exitCode, 2);
  assert.equal(out.report.verdict, 'holdout-blocked');
  assert.equal(out.report.blockedBy.code, 'pred-manifest-required-for-multi-object');
  assert.deepEqual(out.report.blockedBy.objectIds, ['obj-cottage', 'obj-mecha']);
  assert.deepEqual(out.report.results, []);
  assert.equal(fs.existsSync(fx.files.ledger), false, '绑定错误绝不能写 ledger');
});

test('单对象 --pred 保持兼容：仍是单预测绑定，但 --no-diff 只能 partial-evaluation', async (t) => {
  const fx = makeFixture(t, {
    objects: [holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' })],
  });
  const out = await fx.run({ predManifestPath: null, predPath: COTTAGE.model });
  assert.equal(out.exitCode, 3, JSON.stringify(out.report.results?.map((r) => r.reasons)));
  assert.equal(out.report.verdict, 'partial-evaluation');
  assert.equal(out.report.results[0].ok, true);
  assert.equal(out.report.results[0].partF1, 1);
  // 单 --pred：model 有 path/digest，predManifest 为 null，predictions 逐项与之一致。
  assert.deepEqual(out.report.model, { path: COTTAGE.model, digest: sha256OfModelFile(path.join(ROOT, COTTAGE.model)) });
  assert.equal(out.report.predManifest, null);
  assert.deepEqual(out.report.predictions, [{
    objectId: 'obj-cottage', declared: COTTAGE.model, path: COTTAGE.model,
    digest: sha256OfModelFile(path.join(ROOT, COTTAGE.model)), source: 'pred',
  }]);
  assert.deepEqual(out.report.results[0].prediction, out.report.predictions[0]);

  const entry = readLedgerLines(fx.files.ledger)[0];
  assert.deepEqual(entry.model, out.report.model);
  assert.equal(entry.modelDigest, sha256OfModelFile(path.join(ROOT, COTTAGE.model)));
  assert.equal(entry.modelPath, COTTAGE.model);
  assert.deepEqual(entry.predictions, out.report.predictions);
});

test('单对象也可以用 --pred-manifest（一条映射），且照旧要求与对象一一对应', async (t) => {
  const fx = makeFixture(t, {
    objects: [holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' })],
    manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json' } },
  });
  const out = await fx.run();
  assert.equal(out.exitCode, 3, JSON.stringify(out.report.results?.map((r) => r.reasons)));
  assert.equal(out.report.verdict, 'partial-evaluation');
  assert.equal(out.report.model, null, '清单模式不报单一 model');
  assert.equal(out.report.predManifest.path, displayPath(fx.files.manifest));
  assert.equal(out.report.predictions[0].source, 'pred-manifest');
  assert.equal(out.report.predictions[0].digest, fx.digests.cottage);
  assert.equal(out.report.results[0].ok, true);

  // 单对象 + 清单多写一条（多余）→ 仍然 exit 2，不能睁一只眼闭一只眼
  const extraFx = makeFixture(t, {
    objects: [holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' })],
    manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-mecha': 'preds/mecha.brick.json' } },
  });
  const extraOut = await extraFx.run();
  assert.equal(extraOut.exitCode, 2);
  assert.equal(extraOut.report.blockedBy.code, 'pred-mapping-extra');
  assert.deepEqual(extraOut.report.blockedBy.extra, ['obj-mecha']);
  assert.equal(fs.existsSync(extraFx.files.ledger), false);
});

// ---------------------------------------------------------------- 缺漏 / 多余 / 无效预测：读真值前拒绝

test('缺漏预测 → exit 2、报告无分数、不写 ledger，且发生在读真值之前', async (t) => {
  // truth.modelPath 故意指向不存在的文件：如果实现先去读真值，runHoldout 会直接抛 ENOENT。
  // 能干净返回 exit 2 报告本身就证明：绑定校验排在读真值之前。
  const fx = makeFixture(t, {
    objects: [
      holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' }),
      holdoutObject('obj-mecha', 'fam-mecha', MECHA, {
        shaChar: 'b', truthModelPath: 'truth/definitely-missing-phase40.brick.json',
      }),
    ],
    manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json' } },
  });
  const out = await fx.run();
  assert.equal(out.exitCode, 2);
  assert.equal(out.report.verdict, 'holdout-blocked');
  assert.equal(out.report.blockedBy.code, 'pred-mapping-missing');
  assert.deepEqual(out.report.blockedBy.missing, ['obj-mecha']);
  assert.deepEqual(out.report.blockedBy.extra, []);
  assert.deepEqual(out.report.results, [], '绑定失败不得产生任何结果行/分数');
  assert.equal(fs.existsSync(fx.files.ledger), false, '绑定失败不得写 ledger');
  assert.ok(fs.existsSync(fx.lastReportPath()), '阻断也要落盘报告（报告与退出码一致）');
});

test('多余预测 → exit 2 pred-mapping-extra；缺漏+多余同时 → pred-mapping-mismatch', async (t) => {
  const extraFx = makeFixture(t, {
    manifest: {
      predictions: {
        'obj-cottage': 'preds/cottage.brick.json',
        'obj-mecha': 'preds/mecha.brick.json',
        'obj-ghost': 'preds/cottage.brick.json',
      },
    },
  });
  const extra = await extraFx.run();
  assert.equal(extra.exitCode, 2);
  assert.equal(extra.report.blockedBy.code, 'pred-mapping-extra');
  assert.deepEqual(extra.report.blockedBy.extra, ['obj-ghost']);
  assert.deepEqual(extra.report.blockedBy.missing, []);
  assert.equal(fs.existsSync(extraFx.files.ledger), false);

  const mismatchFx = makeFixture(t, {
    manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-ghost': 'preds/mecha.brick.json' } },
  });
  const mismatch = await mismatchFx.run();
  assert.equal(mismatch.exitCode, 2);
  assert.equal(mismatch.report.blockedBy.code, 'pred-mapping-mismatch');
  assert.deepEqual(mismatch.report.blockedBy.missing, ['obj-mecha']);
  assert.deepEqual(mismatch.report.blockedBy.extra, ['obj-ghost']);
  assert.equal(fs.existsSync(mismatchFx.files.ledger), false);
});

test('无效预测（清单读不到 / 形状不对 / 预测文件缺失 / 坏 JSON / 不是模型对象）一律 exit 2、不写 ledger', async (t) => {
  const cases = [
    { name: 'manifest 读不到', manifest: null, code: 'pred-manifest-unreadable' },
    { name: 'manifest 不是对象', manifest: [], code: 'pred-manifest-invalid' },
    { name: 'manifest 没有 predictions', manifest: { preds: {} }, code: 'pred-manifest-invalid' },
    { name: 'predictions 不是对象', manifest: { predictions: ['preds/cottage.brick.json'] }, code: 'pred-manifest-invalid' },
    {
      name: 'predictions 值不是字符串',
      manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-mecha': 7 } },
      code: 'pred-manifest-invalid',
    },
    {
      name: '预测文件不存在',
      manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-mecha': 'preds/nope.brick.json' } },
      code: 'pred-unreadable',
    },
    {
      name: '预测文件不是合法 JSON',
      manifest: {
        predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-mecha': 'preds/broken.brick.json' },
      },
      writeBroken: 'preds/broken.brick.json',
      code: 'pred-unreadable',
    },
    {
      name: '预测文件是 JSON 但不是模型对象',
      manifest: { predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-mecha': 'preds/array.brick.json' } },
      writeArray: 'preds/array.brick.json',
      code: 'pred-invalid-model',
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async (t2) => {
      const fx = makeFixture(t2, {
        // manifest=null 时 fixture 不写清单文件 → 走「读不到」分支
        manifest: item.manifest ?? null,
      });
      if (item.writeBroken) fs.writeFileSync(path.join(fx.dir, item.writeBroken), '{ not json');
      if (item.writeArray) fs.writeFileSync(path.join(fx.dir, item.writeArray), JSON.stringify([]));
      const out = await fx.run();
      assert.equal(out.exitCode, 2, `${JSON.stringify(out.report.blockedBy)}`);
      assert.equal(out.report.verdict, 'holdout-blocked');
      assert.equal(out.report.blockedBy.code, item.code);
      assert.deepEqual(out.report.results, []);
      assert.equal(fs.existsSync(fx.files.ledger), false, '无效预测不得写 ledger');
    });
  }
});

// ---------------------------------------------------------------- 预测模型最低结构检查

const VALID_MIN_MODEL = Object.freeze({
  format: 'brickbuild',
  version: '0.3',
  parts: [{ id: 'a1', part: '3001', color: 4, at: [0, 0, 0] }],
});

/** 在夹具目录里写一份预测文件，并把清单改成指向它（obj-cottage 照旧用真模型）。 */
function writeBadPrediction(fx, name, model, { onlyObject = 'obj-mecha' } = {}) {
  const rel = `preds/${name}.brick.json`;
  fs.writeFileSync(path.join(fx.dir, rel), JSON.stringify(model));
  fs.writeFileSync(fx.files.manifest, JSON.stringify({
    predictions: {
      'obj-cottage': 'preds/cottage.brick.json',
      [onlyObject]: rel,
    },
  }));
  return rel;
}

test('validatePredictionModelShape：接受结构合法的最小模型与仓库全部现有 .brick.json', () => {
  assert.deepEqual(validatePredictionModelShape(VALID_MIN_MODEL), { ok: true });
  // 兼容现有格式：仓库里所有已发布模型都必须过（不能把原来的合法模型误杀）。
  const names = fs.readdirSync(path.join(ROOT, 'examples')).filter((f) => f.endsWith('.brick.json'));
  assert.ok(names.length > 0);
  for (const name of names) {
    const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', name), 'utf8'));
    assert.deepEqual(validatePredictionModelShape(model), { ok: true }, `现有格式被误杀：${name}`);
  }
  // 四个已复现的「只判 JSON 对象所以被接受」的输入，现在必须被拒。
  for (const [model, index, field] of [
    [{}, null, 'parts'],
    [{ parts: [] }, null, 'parts'],
    [{ parts: 'not-an-array' }, null, 'parts'],
    [{ parts: [null] }, 0, 'parts'],
  ]) {
    const r = validatePredictionModelShape(model);
    assert.equal(r.ok, false, JSON.stringify(model));
    assert.equal(r.index, index, JSON.stringify(model));
    assert.equal(r.field, field, JSON.stringify(model));
  }
});

test('validatePredictionModelShape：件字段/可选字段可解析性逐项拒绝，并点名 index 与 field', () => {
  const ok = { id: 'a1', part: '3001', color: 4, at: [0, 0, 0] };
  const cases = [
    ['非对象被放进来', { parts: ['3001'] }, 0, 'parts'],
    ['缺 at', { parts: [{ id: 'a1', part: '3001', color: 4 }] }, 0, 'at'],
    ['at 长度不对', { parts: [{ ...ok, at: [0, 0] }] }, 0, 'at'],
    ['at 有字符串', { parts: [{ ...ok, at: [0, '0', 0] }] }, 0, 'at'],
    ['at 有 NaN', { parts: [{ ...ok, at: [0, 0, Number.NaN] }] }, 0, 'at'],
    ['at 不是数组', { parts: [{ ...ok, at: '0,0,0' }] }, 0, 'at'],
    ['part 空串', { parts: [{ ...ok, part: '  ' }] }, 0, 'part'],
    ['part 缺失', { parts: [{ id: 'a1', color: 4, at: [0, 0, 0] }] }, 0, 'part'],
    ['part 不是字符串', { parts: [{ ...ok, part: 3001 }] }, 0, 'part'],
    ['id 缺失', { parts: [{ part: '3001', color: 4, at: [0, 0, 0] }] }, 0, 'id'],
    ['color 缺失', { parts: [{ id: 'a1', part: '3001', at: [0, 0, 0] }] }, 0, 'color'],
    ['color 不是数字', { parts: [{ ...ok, color: '4' }] }, 0, 'color'],
    ['up 不在枚举', { parts: [{ ...ok, up: '+w' }] }, 0, 'up'],
    ['snot 非整数', { parts: [{ ...ok, snot: 1.5 }] }, 0, 'snot'],
    ['rot 非数字', { parts: [{ ...ok, rot: '90' }] }, 0, 'rot'],
    ['id 重复', { parts: [ok, { id: 'a1', part: '3002', color: 4, at: [1, 0, 0] }] }, 1, 'id'],
    ['坏件排在最后', {
      parts: [{ ...ok }, { ...ok, id: 'a2', at: [2, 0, 0] }, { id: 'a3', part: '3001', color: 4, at: [4, 0] }],
    }, 2, 'at'],
  ];
  for (const [name, model, index, field] of cases) {
    const r = validatePredictionModelShape(model);
    assert.equal(r.ok, false, `${name}: ${JSON.stringify(model)}`);
    assert.equal(r.index, index, `${name}: index`);
    assert.equal(r.field, field, `${name}: field`);
    assert.equal(typeof r.msg, 'string');
  }
  // 可选字段写对了 / 干脆不写，都不算错（不因字段取舍误杀）。
  assert.deepEqual(validatePredictionModelShape({
    parts: [{ ...ok, rot: 90, up: '+y', snot: 0 },
      { id: 'a2', part: '3002', color: 1, at: [1, 0, 0], rot: 180, up: '+z' }],
  }), { ok: true });
});

test('--pred-manifest：坏预测（含坏对象排在最后、真值路径不存在）在读真值前 exit 2、不写账本', async (t) => {
  const okPart = { id: 'a1', part: '3001', color: 4, at: [0, 0, 0] };
  const cases = [
    ['empty-object', {}, null, 'parts'],
    ['empty-parts', { parts: [] }, null, 'parts'],
    ['parts-not-array', { parts: 'not-an-array' }, null, 'parts'],
    ['null-part', { parts: [null] }, 0, 'parts'],
    ['bad-part-last', {
      format: 'brickbuild', version: '0.3',
      parts: [okPart, { ...okPart, id: 'a2', at: [2, 0, 0] }, null],
    }, 2, 'parts'],
    ['bad-at-last', {
      format: 'brickbuild', version: '0.3',
      parts: [okPart, { id: 'a2', part: '3001', color: 4, at: '0,0,0' }],
    }, 1, 'at'],
  ];
  for (const [name, model, index, field] of cases) {
    await t.test(name, async (t2) => {
      // obj-mecha 的真值路径故意不存在：若先去读真值，runHoldout 会抛 ENOENT。
      // 能干净返回 exit 2 报告本身就证明：结构校验排在读真值之前。
      const fx = makeFixture(t2, {
        objects: [
          holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' }),
          holdoutObject('obj-mecha', 'fam-mecha', MECHA, {
            shaChar: 'b', truthModelPath: 'truth/definitely-missing-phase40.brick.json',
          }),
        ],
      });
      // 坏预测绑到最后一个对象（obj-mecha）。
      writeBadPrediction(fx, name, model);
      const out = await fx.run();
      assert.equal(out.exitCode, 2, JSON.stringify(out.report.blockedBy));
      assert.equal(out.report.verdict, 'holdout-blocked');
      assert.equal(out.report.blockedBy.code, 'pred-invalid-model');
      assert.equal(out.report.blockedBy.objectId, 'obj-mecha');
      assert.deepEqual(out.report.blockedBy.details, { index, field });
      assert.deepEqual(out.report.results, [], '结构非法不得产生任何结果行/分数');
      assert.equal(fs.existsSync(fx.files.ledger), false, '结构非法预测不得写 ledger');
      assert.ok(fs.existsSync(fx.lastReportPath()), '阻断也要落盘报告');
    });
  }
});

test('--pred 单对象路径同样做最低结构检查：坏预测 exit 2、不读真值、不写账本', async (t) => {
  const cases = [
    ['empty-object', {}, null, 'parts'],
    ['empty-parts', { parts: [] }, null, 'parts'],
    ['parts-not-array', { parts: 'not-an-array' }, null, 'parts'],
    ['null-part', { parts: [null] }, 0, 'parts'],
    ['bad-part-last', {
      parts: [{ id: 'a1', part: '3001', color: 4, at: [0, 0, 0] }, { id: 'a2', part: '', color: 4, at: [2, 0, 0] }],
    }, 1, 'part'],
  ];
  for (const [name, model, index, field] of cases) {
    await t.test(name, async (t2) => {
      const fx = makeFixture(t2, {
        objects: [holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, {
          shaChar: 'a', truthModelPath: 'truth/definitely-missing-phase40.brick.json',
        })],
      });
      const predFile = path.join(fx.files.predsDir, `bad-${name}.brick.json`);
      fs.writeFileSync(predFile, JSON.stringify(model));
      const out = await fx.run({ predManifestPath: null, predPath: predFile });
      assert.equal(out.exitCode, 2, JSON.stringify(out.report.blockedBy));
      assert.equal(out.report.verdict, 'holdout-blocked');
      assert.equal(out.report.blockedBy.code, 'pred-invalid-model');
      assert.deepEqual(out.report.blockedBy.details, { index, field });
      assert.deepEqual(out.report.results, []);
      assert.equal(fs.existsSync(fx.files.ledger), false);
    });
  }
});

test('结构合法但对不上真值的预测不是用法错误：照常评测并如实得低分（exit 1 / 3，不是 2）', async (t) => {
  // 字段齐全、能解析、能算的合法 .brick.json，但零件与真值完全不沾边。
  const validButWrong = {
    format: 'brickbuild', version: '0.3',
    parts: [
      { id: 'w1', part: '3001', color: 4, at: [0, 0, 0] },
      { id: 'w2', part: '3003', color: 1, at: [2, 0, 0] },
    ],
  };
  const fx = makeFixture(t);
  writeBadPrediction(fx, 'valid-but-wrong', validButWrong);
  // 两份对象都绑到这份合法但错误的预测上（逐对象绑定仍是合法的）。
  fs.writeFileSync(fx.files.manifest, JSON.stringify({
    predictions: {
      'obj-cottage': 'preds/valid-but-wrong.brick.json',
      'obj-mecha': 'preds/valid-but-wrong.brick.json',
    },
  }));
  const out = await fx.run();
  assert.notEqual(out.exitCode, 2, `结构合法不得当用法错误：${JSON.stringify(out.report.blockedBy)}`);
  assert.equal(out.exitCode, 1);
  assert.equal(out.report.verdict, 'blind-test-failed');
  assert.equal(out.report.predictions.length, 2);
  assert.equal(out.report.results.length, 2);
  for (const row of out.report.results) {
    assert.equal(row.ok, false);
    assert.ok(row.reasons.some((r) => r.startsWith('partF1 ')), JSON.stringify(row.reasons));
  }
  assert.equal(readLedgerLines(fx.files.ledger).length, 1, '一次真实评估要入账（消耗 family）');

  // 单 --pred 路径同理：合法但错误的预测走完评测，不是 exit 2。
  const single = makeFixture(t, {
    objects: [holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' })],
  });
  const predFile = path.join(single.files.predsDir, 'valid-but-wrong.brick.json');
  fs.writeFileSync(predFile, JSON.stringify(validButWrong));
  const singleOut = await single.run({ predManifestPath: null, predPath: predFile });
  assert.equal(singleOut.exitCode, 1, JSON.stringify(singleOut.report.blockedBy));
  assert.equal(singleOut.report.verdict, 'blind-test-failed');
  assert.equal(singleOut.report.predictions[0].source, 'pred');
});

// ---------------------------------------------------------------- 两参数互斥

test('--pred 与 --pred-manifest 互斥：总是 exit 2（与数据集是否 pending 无关），不写 ledger', async (t) => {
  const fx = makeFixture(t);
  const both = await fx.run({ predPath: COTTAGE.model, predManifestPath: fx.files.manifest });
  assert.equal(both.exitCode, 2);
  assert.equal(both.report.verdict, 'holdout-blocked');
  assert.equal(both.report.blockedBy.code, 'pred-and-pred-manifest-mutually-exclusive');
  assert.deepEqual(both.report.results, []);
  assert.equal(fs.existsSync(fx.files.ledger), false);

  // pending 数据集上两参数同给：也是用法错误 exit 2（不是 exit 4）。
  const pendingFx = makeFixture(t, {
    objects: [devObject()],
    plan: { schema: HOLDOUT_PLAN_SCHEMA, id: 'holdout.plan.phase40-pending', status: 'declared', families: [] },
  });
  const pendingBoth = await pendingFx.run({ predPath: COTTAGE.model, predManifestPath: pendingFx.files.manifest });
  assert.equal(pendingBoth.exitCode, 2);
  assert.equal(pendingBoth.report.blockedBy.code, 'pred-and-pred-manifest-mutually-exclusive');
  assert.equal(fs.existsSync(pendingFx.files.ledger), false);
});

test('CLI：--pred 与 --pred-manifest 同时给出 → exit 2 并打印用法，不落报告不写账本', (t) => {
  const fx = makeFixture(t);
  const r = runCli([
    '--dataset', fx.files.dataset, '--plan', fx.files.plan,
    '--pred', COTTAGE.model, '--pred-manifest', fx.files.manifest,
    '--run-id', 'cli-conflict', '--no-diff', '--ledger', fx.files.ledger, '--report', fx.files.report,
    '--bench-dir', fx.files.noBench, '--json',
  ]);
  assert.equal(r.status, 2, r.stderr || r.stdout);
  assert.match(r.stderr, /互斥/);
  assert.equal(fs.existsSync(fx.files.report), false, '用法错误不写报告（与 CLI 既有的缺参行为一致）');
  assert.equal(fs.existsSync(fx.files.ledger), false);
});

// ---------------------------------------------------------------- --no-diff 部分评测语义

test('--no-diff 永不假绿：CLI exit 3、报告与 ledger 与 stdout 一致', (t) => {
  const fx = makeFixture(t);
  const r = runCli([
    '--dataset', fx.files.dataset, '--plan', fx.files.plan,
    '--pred-manifest', fx.files.manifest, '--run-id', 'cli-partial-1', '--no-diff',
    '--ledger', fx.files.ledger, '--report', fx.files.report, '--bench-dir', fx.files.noBench, '--json',
  ]);
  assert.equal(r.status, 3, r.stderr || r.stdout);
  const stdoutReport = JSON.parse(r.stdout);
  const fileReport = JSON.parse(fs.readFileSync(fx.files.report, 'utf8'));
  assert.deepEqual(stdoutReport, fileReport);
  assert.equal(fileReport.verdict, 'partial-evaluation');
  assert.notEqual(fileReport.verdict, 'blind-test-passed');
  assert.deepEqual(fileReport.evaluation, { diffEnabled: false, scope: 'partial', missingGates: ['diff'] });

  const entries = readLedgerLines(fx.files.ledger);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.runId, 'cli-partial-1');
  assert.equal(entry.verdict, fileReport.verdict);
  assert.deepEqual(entry.evaluation, fileReport.evaluation);
  assert.deepEqual(entry.predictions, fileReport.predictions);
  assert.deepEqual(entry.model, fileReport.model);
  assert.deepEqual(entry.predManifest, fileReport.predManifest);
  assert.deepEqual(entry.results, fileReport.results);
  assert.deepEqual(entry.familyIds, ['fam-cottage', 'fam-mecha']);
  assert.deepEqual(entry.objectIds, fileReport.results.map((row) => row.objectId));

  // 每条绑定记录的 path 都指向盘上真实文件，digest 与文件内容一致（可复算）。
  for (const prediction of fileReport.predictions) {
    const abs = path.isAbsolute(prediction.path) ? prediction.path : path.join(ROOT, prediction.path);
    assert.ok(fs.existsSync(abs), `预测路径不存在：${prediction.path}`);
    assert.equal(sha256OfModelFile(abs), prediction.digest);
    assert.equal(sha256OfModelFile(abs), fx.digests[prediction.objectId === 'obj-cottage' ? 'cottage' : 'mecha']);
  }
});

test('CLI 人读输出：点明 --no-diff 只能是 partial-evaluation，并逐项打印预测绑定', (t) => {
  const fx = makeFixture(t);
  const r = runCli([
    '--dataset', fx.files.dataset, '--plan', fx.files.plan,
    '--pred-manifest', fx.files.manifest, '--run-id', 'cli-partial-human', '--no-diff',
    '--ledger', fx.files.ledger, '--report', fx.files.report, '--bench-dir', fx.files.noBench,
  ]);
  assert.equal(r.status, 3, r.stderr || r.stdout);
  assert.match(r.stdout, /partial-evaluation/);
  assert.match(r.stdout, /--no-diff/);
  assert.match(r.stdout, /不是 blind-test-passed/);
  assert.match(r.stdout, /obj-cottage → .*cottage\.brick\.json/);
  assert.match(r.stdout, /obj-mecha → .*mecha\.brick\.json/);
  // --no-diff 下逐行不得孤立地写「通过」：只能写「条件达标（轮廓未评）」。
  assert.match(r.stdout, /逐对象（--no-diff：轮廓对账未执行/);
  assert.match(r.stdout, /obj-cottage：条件达标（轮廓未评）/);
  assert.match(r.stdout, /obj-mecha：条件达标（轮廓未评）/);
  assert.doesNotMatch(r.stdout, /obj-cottage：通过/);
  assert.doesNotMatch(r.stdout, /obj-mecha：通过/);
});

test('--no-diff 且已判定条件不达标 → exit 1 blind-test-failed，失败原因照旧保留', async (t) => {
  // 把 cottage 的尺度锚故意写错（10×10×36 vs 实际 8×8×29）→ scale-gate-failed。
  const fx = makeFixture(t, {
    objects: [
      holdoutObject('obj-cottage', 'fam-cottage', COTTAGE, { shaChar: 'a' }),
      {
        ...holdoutObject('obj-mecha', 'fam-mecha', MECHA, { shaChar: 'b' }),
        expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
      },
    ],
  });
  const out = await fx.run();
  assert.equal(out.exitCode, 1);
  assert.equal(out.report.verdict, 'blind-test-failed');
  assert.equal(out.report.verdictNote, PARTIAL_FAILED_NOTE);
  const byId = new Map(out.report.results.map((r) => [r.objectId, r]));
  assert.equal(byId.get('obj-cottage').ok, true);
  assert.equal(byId.get('obj-mecha').ok, false);
  assert.ok(byId.get('obj-mecha').reasons.includes('scale-gate-failed'));
  // 失败也不能当作「只是 partial」：块内明写 evaluation.scope=partial 与缺失门 diff。
  assert.deepEqual(out.report.evaluation.missingGates, ['diff']);
});

// ---------------------------------------------------------------- 重放保护（已暴露真值的家族）

test('partial 评估也消耗 runId 与 family：换 runId、换预测清单都绕不过重放保护', async (t) => {
  const fx = makeFixture(t);
  const first = await fx.run();
  assert.equal(first.exitCode, 3);
  const ledgerAfterFirst = fs.readFileSync(fx.files.ledger, 'utf8');
  assert.equal(readLedgerLines(fx.files.ledger).length, 1);

  // 同 runId 重跑 → 已消费
  const sameRun = await fx.run({ runId: 'phase40-run-1' });
  assert.equal(sameRun.exitCode, 2);
  assert.equal(sameRun.report.verdict, 'holdout-already-consumed');
  assert.ok(sameRun.report.blockedBy.reasons.some((x) => /runId 已被消费/.test(x)));

  // 新 runId + 换一份预测清单（映射调换）→ family 已被消费，仍然拒绝
  fs.writeFileSync(fx.files.manifest, JSON.stringify({
    predictions: { 'obj-cottage': 'preds/mecha.brick.json', 'obj-mecha': 'preds/cottage.brick.json' },
  }));
  const newRunSwapped = await fx.run({ runId: 'phase40-run-2' });
  assert.equal(newRunSwapped.exitCode, 2);
  assert.equal(newRunSwapped.report.verdict, 'holdout-already-consumed');
  assert.ok(newRunSwapped.report.blockedBy.reasons.some((x) => /family 已被消费：fam-cottage/.test(x)));
  assert.ok(newRunSwapped.report.blockedBy.reasons.some((x) => /family 已被消费：fam-mecha/.test(x)));

  // ledger append-only：两次被拒的尝试没有追加任何一行
  assert.equal(fs.readFileSync(fx.files.ledger, 'utf8'), ledgerAfterFirst);
});

// ---------------------------------------------------------------- pending 保留

test('pending 仍然 exit 4：给了 --pred-manifest 也还是 holdout-not-collected，不写 ledger', async (t) => {
  const pendingFx = makeFixture(t, {
    objects: [devObject()],
    plan: { schema: HOLDOUT_PLAN_SCHEMA, id: 'holdout.plan.phase40-pending', status: 'declared', families: [] },
  });
  const out = await pendingFx.run({ runId: 'phase40-pending' });
  assert.equal(out.exitCode, 4);
  assert.equal(out.report.verdict, 'holdout-not-collected');
  assert.deepEqual(out.report.results, []);
  assert.equal(fs.existsSync(pendingFx.files.ledger), false, 'pending 永远不写 ledger');
  for (const field of ['partF1', 'diffScore', 'score', 'blindTestPassed', 'predictions', 'evaluation']) {
    assert.equal(Object.hasOwn(out.report, field), false, `pending 报告不应出现 ${field}`);
  }
});

// ---------------------------------------------------------------- 绑定解析单元语义

test('resolvePredictionBinding：缺漏/多余/无效的分类与参数互斥都在读文件之前给出结构化结果', (t) => {
  const fx = makeFixture(t);
  const objects = [{ objectId: 'obj-cottage' }, { objectId: 'obj-mecha' }];
  const both = resolvePredictionBinding({
    holdoutObjects: objects, predPath: COTTAGE.model, predManifestPath: fx.files.manifest,
  });
  assert.equal(both.ok, false);
  assert.equal(both.blockedBy.code, 'pred-and-pred-manifest-mutually-exclusive');

  const ok = resolvePredictionBinding({ holdoutObjects: objects, predManifestPath: fx.files.manifest });
  assert.equal(ok.ok, true);
  assert.equal(ok.mode, 'pred-manifest');
  assert.equal(ok.model, null);
  assert.equal(ok.predictions.length, 2);
  assert.equal(ok.predictions[0].path, displayPath(fx.predFiles.cottage));
  assert.equal(ok.predictions[1].path, displayPath(fx.predFiles.mecha));
  assert.equal(ok.predictions[0].digest, fx.digests.cottage);
  assert.equal(ok.predictions[1].digest, fx.digests.mecha);
  assert.equal(ok.models.get('obj-cottage').model.parts.length > 0, true);

  const single = resolvePredictionBinding({ holdoutObjects: [objects[0]], predPath: COTTAGE.model });
  assert.equal(single.ok, true);
  assert.equal(single.mode, 'pred');
  assert.deepEqual(single.model, { path: COTTAGE.model, digest: sha256OfModelFile(path.join(ROOT, COTTAGE.model)) });
  assert.equal(single.manifest, null);
  assert.equal(single.predictions.length, 1);

  const tooMany = resolvePredictionBinding({ holdoutObjects: objects, predPath: COTTAGE.model });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.blockedBy.code, 'pred-manifest-required-for-multi-object');

  // 四个只判「是 JSON 对象」会被接受的输入，现在必须在绑定阶段（读真值前）拒掉；
  // --pred 与 --pred-manifest 两条路径结果一致。
  const malformed = [
    ['empty-object', {}, null, 'parts'],
    ['empty-parts', { parts: [] }, null, 'parts'],
    ['null-part', { parts: [null] }, 0, 'parts'],
    ['parts-not-array', { parts: 'not-an-array' }, null, 'parts'],
  ];
  for (const [name, model, index, field] of malformed) {
    const file = path.join(fx.files.predsDir, `unit-${name}.brick.json`);
    fs.writeFileSync(file, JSON.stringify(model));
    fs.writeFileSync(fx.files.manifest, JSON.stringify({
      predictions: { 'obj-cottage': 'preds/cottage.brick.json', 'obj-mecha': `preds/unit-${name}.brick.json` },
    }));
    const viaManifest = resolvePredictionBinding({ holdoutObjects: objects, predManifestPath: fx.files.manifest });
    assert.equal(viaManifest.ok, false, name);
    assert.equal(viaManifest.blockedBy.code, 'pred-invalid-model', name);
    assert.equal(viaManifest.blockedBy.objectId, 'obj-mecha', name);
    assert.deepEqual(viaManifest.blockedBy.details, { index, field }, name);

    const viaPred = resolvePredictionBinding({ holdoutObjects: [objects[0]], predPath: file });
    assert.equal(viaPred.ok, false, name);
    assert.equal(viaPred.blockedBy.code, 'pred-invalid-model', name);
    assert.equal(viaPred.blockedBy.objectId, 'obj-cottage', name);
    assert.deepEqual(viaPred.blockedBy.details, { index, field }, name);
  }
});

// ---------------------------------------------------------------- P54-9：报告路径契约（显式、不覆盖、不写仓库 out/）

test('P54-9b: eval-holdout 无默认报告路径；拒绝仓库 out/、已存在文件、缺失父目录 → exit 2，不读输入不写字节', async (t) => {
  const fx = makeFixture(t);
  const repoOutPath = path.join(ROOT, 'out', 'holdout-report-p54-9-should-not-exist.json');
  const existing = path.join(fx.dir, 'existing.json');
  fs.writeFileSync(existing, '{"keep":true}\n', 'utf8');
  const missingParent = path.join(fx.dir, 'nope', 'report.json');

  // CLI 缺 --report：不落报告、不写 ledger（不再默认写 out/holdout-report.json）
  const noReport = spawnSync(process.execPath, [CLI,
    '--dataset', fx.files.dataset, '--plan', fx.files.plan, '--run-id', 'cli-noreport',
    '--ledger', fx.files.ledger, '--bench-dir', fx.files.noBench, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(noReport.status, 2, noReport.stderr || noReport.stdout);
  assert.match(noReport.stderr, /report-required/);
  assert.equal(fs.existsSync(fx.files.ledger), false);

  // CLI 指向仓库 out/：拒绝且不创建
  const repoOut = spawnSync(process.execPath, [CLI,
    '--dataset', fx.files.dataset, '--plan', fx.files.plan, '--run-id', 'cli-repoout',
    '--ledger', fx.files.ledger, '--bench-dir', fx.files.noBench, '--report', repoOutPath, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(repoOut.status, 2);
  assert.match(repoOut.stderr, /report-protected/);
  assert.equal(fs.existsSync(repoOutPath), false);

  // CLI 已存在文件：拒绝覆盖
  const exists = spawnSync(process.execPath, [CLI,
    '--dataset', fx.files.dataset, '--plan', fx.files.plan, '--run-id', 'cli-exists',
    '--ledger', fx.files.ledger, '--bench-dir', fx.files.noBench, '--report', existing, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(exists.status, 2);
  assert.match(exists.stderr, /report-exists/);
  assert.equal(fs.readFileSync(existing, 'utf8'), '{"keep":true}\n');

  // CLI 父目录缺失：不递归创建
  const parent = spawnSync(process.execPath, [CLI,
    '--dataset', fx.files.dataset, '--plan', fx.files.plan, '--run-id', 'cli-parent',
    '--ledger', fx.files.ledger, '--bench-dir', fx.files.noBench, '--report', missingParent, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(parent.status, 2);
  assert.match(parent.stderr, /report-parent-missing/);
  assert.equal(fs.existsSync(path.dirname(missingParent)), false);
  assert.equal(fs.existsSync(fx.files.ledger), false);

  // 编程入口：同样拒绝，不返回 report
  const progNoArg = await runHoldout({
    datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'prog-noreport', ledgerPath: fx.files.ledger, benchDir: fx.files.noBench, diff: false,
  });
  assert.equal(progNoArg.exitCode, 2);
  assert.equal(progNoArg.report, null);
  assert.equal(progNoArg.error.code, 'report-required');
  assert.equal(fs.existsSync(fx.files.ledger), false);

  const progExists = await runHoldout({
    datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'prog-exists', reportPath: existing, ledgerPath: fx.files.ledger, benchDir: fx.files.noBench, diff: false,
  });
  assert.equal(progExists.exitCode, 2);
  assert.equal(progExists.error.code, 'report-exists');
  assert.equal(fs.readFileSync(existing, 'utf8'), '{"keep":true}\n');
});

// ---------------------------------------------------------------- P54-9 follow-up：祖先 symlink/junction 逃逸

test('P54-9f: resolveExplicitReportFile 拒绝祖先 symlink/junction 折回仓库 out/ 或仓库根', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p54-9f-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // 夹具：仓库 out/ 下本用例自建的真实子目录（不依赖工作区历史产物，用完即删）。
  const protectedOut = createProtectedOutFixture(t, ROOT);

  const linkOut = path.join(tmp, 'link-out');
  fs.symlinkSync(protectedOut.repoOut, linkOut, ancestorLinkKind());
  // 经 junction 走进 out 下已有的真实目录：lexical 路径在仓库外、父目录不是 symlink，但真实路径在 out 内。
  const viaNested = path.join(linkOut, protectedOut.nestedName, 'p54-9f-would-not-write.json');
  const nested = resolveExplicitReportFile(viaNested);
  assert.equal(nested.ok, false);
  assert.equal(nested.code, 'report-protected');
  assert.equal(fs.existsSync(viaNested), false);

  // junction 本身就是目标父目录 → lstat 直接拒
  const viaDirect = resolveExplicitReportFile(path.join(linkOut, 'p54-9f-direct.json'));
  assert.equal(viaDirect.ok, false);
  assert.equal(viaDirect.code, 'report-parent-not-directory');

  // 指向仓库根的 junction，再走进 out/
  const linkRoot = path.join(tmp, 'link-root');
  fs.symlinkSync(ROOT, linkRoot, ancestorLinkKind());
  const viaRoot = resolveExplicitReportFile(path.join(linkRoot, 'out', 'p54-9f.json'));
  assert.equal(viaRoot.ok, false);
  assert.equal(viaRoot.code, 'report-protected');

  // 允许：普通外部临时目录（新文件、普通父目录）
  const fresh = resolveExplicitReportFile(path.join(tmp, 'fresh.json'));
  assert.equal(fresh.ok, true);
  assert.equal(fresh.abs, path.join(tmp, 'fresh.json'));

  // 仍拒绝：父目录是指向外部目录的 symlink
  const realDir = path.join(tmp, 'realdir'); fs.mkdirSync(realDir);
  const lnk = path.join(tmp, 'lnk'); fs.symlinkSync(realDir, lnk, ancestorLinkKind());
  const viaLnk = resolveExplicitReportFile(path.join(lnk, 'r.json'));
  assert.equal(viaLnk.ok, false);
  assert.equal(viaLnk.code, 'report-parent-not-directory');
});

test('P54-9g: runHoldout/CLI 经祖先 junction 折回仓库 out/ → exit 2 report-protected，不落报告不写 ledger', async (t) => {
  const fx = makeFixture(t);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p54-9g-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const protectedOut = createProtectedOutFixture(t, ROOT);
  const linkOut = path.join(tmp, 'link-out');
  fs.symlinkSync(protectedOut.repoOut, linkOut, ancestorLinkKind());
  const target = path.join(linkOut, protectedOut.nestedName, 'p54-9g-would-not-write.json');

  const prog = await runHoldout({
    datasetPath: fx.files.dataset, planPath: fx.files.plan, predManifestPath: fx.files.manifest,
    runId: 'p54-9g-prog', reportPath: target, ledgerPath: fx.files.ledger, benchDir: fx.files.noBench, diff: false,
  });
  assert.equal(prog.exitCode, 2);
  assert.equal(prog.report, null);
  assert.equal(prog.error.code, 'report-protected');
  assert.equal(fs.existsSync(target), false);

  const cli = spawnSync(process.execPath, [CLI,
    '--dataset', fx.files.dataset, '--plan', fx.files.plan, '--pred-manifest', fx.files.manifest,
    '--run-id', 'p54-9g-cli', '--no-diff', '--report', target,
    '--ledger', fx.files.ledger, '--bench-dir', fx.files.noBench, '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cli.status, 2, cli.stderr || cli.stdout);
  assert.match(cli.stderr, /report-protected/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(fx.files.ledger), false, '被拒的路径不得写 ledger');
});
