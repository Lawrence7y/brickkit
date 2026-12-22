#!/usr/bin/env node
/**
 * Phase 53E：独立正式验收协议基准（protocol-fixture synthetic benchmark）。
 *
 * 重要声明：
 *   本工具产生的全部报告、夹具与结论都是 **constructed-fixture / protocol-fixture**，
 *   固定标记 `synthetic: true`、`realEvidence: false`、`identityAccepted: false`、`applied: 0`。
 *   它**只验证正式验收协议的状态机、退出码、账本一次性消费、输入不变与脱敏行为**，
 *   绝不是真实盲测通过证据；生产 formal release check 不得将其当作 realEvidence。
 *
 * 覆盖 >=8 个合成控制场景：
 *   1. empty-plan                空 declared plan → holdout-not-collected (exit 4)，ledger 不变
 *   2. collected-missing-object  plan=collected 但缺对象 → holdout-invalid-plan (exit 2)，ledger 不变
 *   3. family-leakage            同 family 跨 dev/holdout → holdout-blocked (exit 1)，ledger 不变
 *   4. prediction-mismatch       多对象 --pred-manifest 缺/多 → holdout-blocked (exit 2)，ledger 不变
 *   5. partial-no-diff           --no-diff → partial-evaluation (exit 3)，记账且重放 exit 2
 *   6. blind-failed              预测与真值不符 → blind-test-failed (exit 1)，记账且重放 exit 2
 *   7. full-passed-fixture-only  构造夹具全门通过 → blind-test-passed (exit 0，但标 synthetic/非真实证据)
 *   8. physical-failed           复拼记录 failed → formal release verdict=release-blocked (exit 1)
 *   9. ledger-corrupt            损坏账本行 → holdout-blocked (exit 2)，不跳过坏行、不覆盖账本
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';
import { createCpuRenderSession } from '../src/core/diff/render-session.js';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import { runHoldout, readJsonFile, HOLDOUT_EXIT } from './eval-holdout.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const BENCH_SCHEMA = 'brickkit-formal-acceptance-bench/1';
export const SYNTHETIC_TAG = Object.freeze({
  synthetic: true,
  fixtureKind: 'protocol-fixture',
  evidenceClass: 'constructed-fixture',
  realEvidence: false,
  identityAccepted: false,
  applied: 0,
});

export const REQUIRED_SCENARIO_IDS = Object.freeze([
  'empty-plan',
  'collected-missing-object',
  'family-leakage',
  'prediction-mismatch',
  'partial-no-diff',
  'blind-failed',
  'full-passed-fixture-only',
  'physical-failed',
  'ledger-corrupt',
]);

const sha256 = (data) => crypto
  .createHash('sha256')
  .update(Buffer.isBuffer(data) ? data : String(data))
  .digest('hex');

const fileDigest = (file) => (fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null);

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function snapshotFiles(files) {
  const out = {};
  for (const f of files) out[f] = fileDigest(f);
  return out;
}

function snapshotsEqual(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

const ABS_WIN_PATH_RE = /[A-Za-z]:[\\/][^\s"'<>|]+/g;

/** 脱敏：移除任意已知根目录与盘符绝对路径，确保输出不含绝对路径。 */
export function sanitizeString(str, roots = []) {
  let out = String(str);
  for (const root of roots) {
    if (!root) continue;
    const norm = path.resolve(root);
    const slash = norm.split(path.sep).join('/');
    const back = norm.split(path.sep).join('\\');
    for (const candidate of [norm, slash, back]) {
      if (candidate && out.includes(candidate)) {
        out = out.split(candidate).join('<redacted-path>');
      }
    }
  }
  out = out.replace(ABS_WIN_PATH_RE, '<redacted-path>');
  return out;
}

export function sanitizeValue(value, roots = []) {
  if (typeof value === 'string') return sanitizeString(value, roots);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, roots));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeValue(v, roots);
    return out;
  }
  return value;
}

function hasPathLeak(value, roots = []) {
  const text = JSON.stringify(value);
  for (const root of roots) {
    if (!root) continue;
    const norm = path.resolve(root);
    const slash = norm.split(path.sep).join('/');
    const back = norm.split(path.sep).join('\\');
    if (text.includes(norm) || text.includes(slash) || text.includes(back)) return true;
  }
  return ABS_WIN_PATH_RE.test(text);
}

let cachedCatalog = null;
function loadCatalog() {
  if (cachedCatalog) return cachedCatalog;
  const cat = {
    parts: mergeCatalogParts(
      readJsonFile(path.join(ROOT, 'catalog/parts-ldraw.json')).parts,
      readJsonFile(path.join(ROOT, 'catalog/parts.json')).parts,
    ),
    colors: readJsonFile(path.join(ROOT, 'catalog/colors.json')).colors,
  };
  applyMinifigCavityCalibration(cat);
  cachedCatalog = cat;
  return cat;
}

/** 构造最小合法的砖块模型（2×4 红砖 + 2×4 蓝砖堆叠，4×2×6）。 */
function makeFixtureModel(name = 'fixture-good') {
  return {
    meta: { name, front: '+z', synthetic: true, fixtureKind: 'protocol-fixture' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 1, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
}

/** 构造与真值明显不符的预测模型（不同件号 + 不同尺寸）。 */
function makeMismatchModel() {
  return {
    meta: { name: 'fixture-bad', front: '+z', synthetic: true, fixtureKind: 'protocol-fixture' },
    parts: [
      { id: 'p1', part: '3005', color: 14, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    ],
  };
}

async function renderFixturePhotos(model, outDir, prefix = 'fx') {
  const cat = loadCatalog();
  const session = createCpuRenderSession(model, cat);
  const views = [
    { id: `${prefix}_front`, az: 0, el: 0, kind: 'exterior' },
    { id: `${prefix}_side`, az: 90, el: 0, kind: 'exterior' },
  ];
  const photos = [];
  const files = [];
  fs.mkdirSync(outDir, { recursive: true });
  try {
    for (const v of views) {
      const buf = await session.shot({ az: v.az, el: v.el, w: 320, h: 320, ortho: true });
      const file = path.join(outDir, `${v.id}.png`);
      fs.writeFileSync(file, buf);
      files.push(file);
      photos.push({
        id: v.id,
        file,
        kind: v.kind,
        azimuth: v.az,
        elevation: v.el,
        roll: 0,
        poseSource: 'measured',
        split: 'holdout',
        sha256: sha256(buf),
        maskReviewed: true,
        role: 'appearance',
      });
    }
  } finally {
    await session.close();
  }
  return { photos, files };
}

function makePlan({ id, status, families = [] }) {
  return {
    schema: HOLDOUT_PLAN_SCHEMA,
    id,
    status,
    note: 'constructed protocol-fixture only; NOT real holdout evidence',
    families,
    createdAt: '2026-12-20',
  };
}

function makeFamily(familyId, objectIds, over = {}) {
  return {
    familyId,
    plannedObjectIds: objectIds,
    plannedSourceType: 'constructed-fixture',
    plannedTruthLevel: 'part-bom',
    sealedBy: 'fixture-bot',
    sealedAt: '2026-12-20T00:00:00Z',
    note: 'protocol-fixture only',
    ...over,
  };
}

function makeDataset(id, objects) {
  return {
    schema: DATASET_SCHEMA,
    id,
    createdAt: '2026-12-20',
    note: 'constructed protocol-fixture only; NOT real evidence',
    objects,
  };
}

function makeDevObject(objectId = 'dev-fx-01', familyId = 'fam-dev-fx') {
  return {
    objectId,
    familyId,
    sourceType: 'constructed-fixture',
    capturedAt: '2026-12-20',
    split: 'dev',
    photos: [{
      id: 'dev_p1',
      file: `photos/${objectId}.png`,
      kind: 'exterior',
      azimuth: 0,
      elevation: 0,
      roll: 0,
      poseSource: 'measured',
      split: 'dev',
      sha256: '1'.repeat(64),
      maskReviewed: true,
      role: 'appearance',
    }],
    truth: { level: 'appearance-only', source: 'constructed-fixture' },
  };
}

function makeHoldoutObject({ objectId, familyId, photos, truthModelPath, expectedDims = { xStuds: 4, zStuds: 2, yPlates: 6 } }) {
  return {
    objectId,
    familyId,
    sourceType: 'constructed-fixture',
    capturedAt: '2026-12-20',
    split: 'holdout',
    photos,
    truth: {
      level: 'part-bom',
      source: 'constructed-fixture',
      modelPath: truthModelPath,
      note: 'constructed-fixture truth; NOT real evidence',
    },
    expectedDims,
    scaleReferenceNote: 'constructed-fixture exact model span 4x2x6',
  };
}

/** 尝试加载 Phase 53D 的 inspectFormalEvidence（若存在）用于交叉断言合成夹具不会被当成真实证据。 */
async function loadFormalReleaseChecker() {
  const file = path.join(ROOT, 'tools/formal-release-check.mjs');
  if (!fs.existsSync(file)) return null;
  try {
    const mod = await import(pathToFileURL(file).href);
    return typeof mod.inspectFormalEvidence === 'function' ? mod.inspectFormalEvidence : null;
  } catch {
    return null;
  }
}

/**
 * 纯协议层评估：合成/constructed-fixture 报告无论 verdict 为何，都不允许在生产 formal check 中充当 realEvidence。
 */
export function evaluateFixtureRejection(fixtureReport, formalCheckFn = null) {
  const selfRejected = fixtureReport?.synthetic === true
    && fixtureReport?.evidenceClass === 'constructed-fixture'
    && fixtureReport?.realEvidence === false;
  if (!formalCheckFn) {
    return { checkedWithReleaseTool: false, rejectedAsRealEvidence: selfRejected, releaseVerdict: null, blindGateStatus: null };
  }
  const tmpFile = path.join(os.tmpdir(), `brickkit-53e-fx-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    writeJson(tmpFile, fixtureReport);
    const out = formalCheckFn({ holdoutReport: tmpFile });
    const blindGateStatus = out?.gates?.['blind-test-passed']?.status ?? null;
    const rejected = blindGateStatus !== 'passed' && out?.verdict !== 'release-ready';
    return {
      checkedWithReleaseTool: true,
      rejectedAsRealEvidence: selfRejected && rejected,
      releaseVerdict: out?.verdict ?? null,
      blindGateStatus,
    };
  } finally {
    try { fs.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
  }
}

function makeScenarioResult({
  id,
  expectedExitCode,
  actualExitCode,
  expectedVerdict,
  actualVerdict,
  ledgerCheck,
  inputsUnchanged,
  outputSanitized,
  rawReportHadAbsPath,
  extraChecks = {},
  note = '',
  roots = [],
}) {
  const checks = {
    exitCodeMatch: actualExitCode === expectedExitCode,
    verdictMatch: actualVerdict === expectedVerdict,
    ledgerOk: Boolean(ledgerCheck?.ok),
    inputsUnchanged: Boolean(inputsUnchanged),
    outputSanitized: Boolean(outputSanitized),
    ...extraChecks,
  };
  const passed = Object.values(checks).every(Boolean);
  return sanitizeValue({
    id,
    ...SYNTHETIC_TAG,
    passed,
    expectedExitCode,
    actualExitCode,
    expectedVerdict,
    actualVerdict,
    ledger: ledgerCheck,
    inputsUnchanged,
    outputSanitized,
    rawEvalHoldoutHadAbsPath: Boolean(rawReportHadAbsPath),
    checks,
    note,
  }, roots);
}

/**
 * 运行全部 >=8 个 protocol-fixture 合成控制场景。
 * 全部夹具创建在 workDir（默认新建 os.tmpdir() 目录）下，结束后自动清理（除非传入 keepDir=true）。
 */
export async function runBenchScenarios({ workDir = null, keepDir = false } = {}) {
  const ownsDir = !workDir;
  const dir = workDir ? path.resolve(workDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase53e-'));
  const emptyBenchDir = path.join(dir, 'empty-bench-manifests');
  fs.mkdirSync(emptyBenchDir, { recursive: true });
  const roots = [dir, ROOT];
  const formalCheckFn = await loadFormalReleaseChecker();
  const scenarios = [];

  try {
    // ── 1. empty-plan ──────────────────────────────────────────────────────
    {
      const sDir = path.join(dir, 's01-empty-plan');
      const dsFile = path.join(sDir, 'dataset.json');
      const planFile = path.join(sDir, 'plan.json');
      const ledgerFile = path.join(sDir, 'ledger.jsonl');
      const reportFile = path.join(sDir, 'report.json');
      writeJson(dsFile, makeDataset('ds-s01', [makeDevObject()]));
      writeJson(planFile, makePlan({ id: 'plan-s01', status: 'declared', families: [] }));

      const beforeInputs = snapshotFiles([dsFile, planFile]);
      const beforeLedger = fileDigest(ledgerFile);
      const out = await runHoldout({
        datasetPath: dsFile, planPath: planFile, reportPath: reportFile, ledgerPath: ledgerFile, benchDir: emptyBenchDir,
      });
      const afterInputs = snapshotFiles([dsFile, planFile]);
      const afterLedger = fileDigest(ledgerFile);
      const sanitizedReport = sanitizeValue({ ...out.report, ...SYNTHETIC_TAG }, roots);

      scenarios.push(makeScenarioResult({
        id: 'empty-plan',
        expectedExitCode: HOLDOUT_EXIT.notCollected,
        actualExitCode: out.exitCode,
        expectedVerdict: 'holdout-not-collected',
        actualVerdict: out.report.verdict,
        ledgerCheck: { ok: beforeLedger === null && afterLedger === null, mode: 'untouched-absent', appended: false },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedReport, roots),
        rawReportHadAbsPath: hasPathLeak(out.report, [dir]),
        extraChecks: { noScores: Array.isArray(out.report.results) && out.report.results.length === 0 && Boolean(out.report.scoreNote) },
        note: '空 declared plan 必须诚实返回 holdout-not-collected exit 4，不出分数，不写 ledger。',
        roots,
      }));
    }

    // ── 2. collected-missing-object ────────────────────────────────────────
    {
      const sDir = path.join(dir, 's02-collected-missing-object');
      const dsFile = path.join(sDir, 'dataset.json');
      const planFile = path.join(sDir, 'plan.json');
      const ledgerFile = path.join(sDir, 'ledger.jsonl');
      const reportFile = path.join(sDir, 'report.json');
      writeJson(dsFile, makeDataset('ds-s02', [makeDevObject()]));
      writeJson(planFile, makePlan({ id: 'plan-s02', status: 'collected', families: [makeFamily('fam-missing', ['obj-missing'])] }));

      const beforeInputs = snapshotFiles([dsFile, planFile]);
      const beforeLedger = fileDigest(ledgerFile);
      const out = await runHoldout({
        datasetPath: dsFile, planPath: planFile, reportPath: reportFile, ledgerPath: ledgerFile, benchDir: emptyBenchDir,
      });
      const afterInputs = snapshotFiles([dsFile, planFile]);
      const afterLedger = fileDigest(ledgerFile);
      const sanitizedReport = sanitizeValue({ ...out.report, ...SYNTHETIC_TAG }, roots);

      scenarios.push(makeScenarioResult({
        id: 'collected-missing-object',
        expectedExitCode: HOLDOUT_EXIT.usage,
        actualExitCode: out.exitCode,
        expectedVerdict: 'holdout-invalid-plan',
        actualVerdict: out.report.verdict,
        ledgerCheck: { ok: beforeLedger === null && afterLedger === null, mode: 'untouched-absent', appended: false },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedReport, roots),
        rawReportHadAbsPath: hasPathLeak(out.report, [dir]),
        note: 'plan.status=collected 但 dataset 无对应 holdout 对象时必须降级为 holdout-invalid-plan exit 2。',
        roots,
      }));
    }

    // ── 3. family-leakage ──────────────────────────────────────────────────
    {
      const sDir = path.join(dir, 's03-family-leakage');
      const dsFile = path.join(sDir, 'dataset.json');
      const planFile = path.join(sDir, 'plan.json');
      const truthFile = path.join(sDir, 'truth.brick.json');
      const ledgerFile = path.join(sDir, 'ledger.jsonl');
      const reportFile = path.join(sDir, 'report.json');
      writeJson(truthFile, makeFixtureModel('s03-truth'));
      const devObj = makeDevObject('dev-leak-01', 'fam-leak');
      const holdObj = makeHoldoutObject({
        objectId: 'ho-leak-01',
        familyId: 'fam-leak',
        photos: [{ ...devObj.photos[0], id: 'ho_p1', file: 'photos/ho_p1.png', split: 'holdout', sha256: '2'.repeat(64) }],
        truthModelPath: truthFile,
      });
      writeJson(dsFile, makeDataset('ds-s03', [devObj, holdObj]));
      writeJson(planFile, makePlan({ id: 'plan-s03', status: 'collected', families: [makeFamily('fam-leak', ['ho-leak-01'])] }));

      const beforeInputs = snapshotFiles([dsFile, planFile, truthFile]);
      const beforeLedger = fileDigest(ledgerFile);
      const out = await runHoldout({
        datasetPath: dsFile, planPath: planFile, reportPath: reportFile, ledgerPath: ledgerFile, benchDir: emptyBenchDir,
      });
      const afterInputs = snapshotFiles([dsFile, planFile, truthFile]);
      const afterLedger = fileDigest(ledgerFile);
      const sanitizedReport = sanitizeValue({ ...out.report, ...SYNTHETIC_TAG }, roots);

      scenarios.push(makeScenarioResult({
        id: 'family-leakage',
        expectedExitCode: HOLDOUT_EXIT.failed,
        actualExitCode: out.exitCode,
        expectedVerdict: 'holdout-blocked',
        actualVerdict: out.report.verdict,
        ledgerCheck: { ok: beforeLedger === null && afterLedger === null, mode: 'untouched-absent', appended: false },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedReport, roots),
        rawReportHadAbsPath: hasPathLeak(out.report, [dir]),
        extraChecks: { leakageDetected: out.report.leakage?.ok === false && out.report.blockedBy?.code === 'group-leakage' },
        note: '同一 familyId 同时出现在 dev 与 holdout 时必须拒绝评估（exit 1 group-leakage）。',
        roots,
      }));
    }

    // ── 4. prediction-mismatch ─────────────────────────────────────────────
    {
      const sDir = path.join(dir, 's04-prediction-mismatch');
      const dsFile = path.join(sDir, 'dataset.json');
      const planFile = path.join(sDir, 'plan.json');
      const pred1File = path.join(sDir, 'pred-1.brick.json');
      const manifestFile = path.join(sDir, 'pred-manifest.json');
      const ledgerFile = path.join(sDir, 'ledger.jsonl');
      const reportFile = path.join(sDir, 'report.json');
      // 刻意不创建真值文件：预测绑定失败必须在读真值前被拒绝。
      const missingTruth = path.join(sDir, 'MUST_NOT_BE_READ.brick.json');
      writeJson(pred1File, makeFixtureModel('s04-pred-1'));
      writeJson(manifestFile, { predictions: { 'ho-a': 'pred-1.brick.json', 'ho-extra': 'pred-1.brick.json' } });

      const hoA = makeHoldoutObject({
        objectId: 'ho-a',
        familyId: 'fam-s04-a',
        photos: [{ id: 'p_a', file: 'photos/a.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, poseSource: 'measured', split: 'holdout', sha256: '3'.repeat(64), maskReviewed: true, role: 'appearance' }],
        truthModelPath: missingTruth,
      });
      const hoB = makeHoldoutObject({
        objectId: 'ho-b',
        familyId: 'fam-s04-b',
        photos: [{ id: 'p_b', file: 'photos/b.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, poseSource: 'measured', split: 'holdout', sha256: '4'.repeat(64), maskReviewed: true, role: 'appearance' }],
        truthModelPath: missingTruth,
      });
      writeJson(dsFile, makeDataset('ds-s04', [hoA, hoB]));
      writeJson(planFile, makePlan({
        id: 'plan-s04',
        status: 'collected',
        families: [makeFamily('fam-s04-a', ['ho-a']), makeFamily('fam-s04-b', ['ho-b'])],
      }));

      const beforeInputs = snapshotFiles([dsFile, planFile, pred1File, manifestFile]);
      const beforeLedger = fileDigest(ledgerFile);
      const out = await runHoldout({
        datasetPath: dsFile, planPath: planFile, predManifestPath: manifestFile, runId: 'run-s04',
        reportPath: reportFile, ledgerPath: ledgerFile, benchDir: emptyBenchDir,
      });
      const afterInputs = snapshotFiles([dsFile, planFile, pred1File, manifestFile]);
      const afterLedger = fileDigest(ledgerFile);
      const sanitizedReport = sanitizeValue({ ...out.report, ...SYNTHETIC_TAG }, roots);

      scenarios.push(makeScenarioResult({
        id: 'prediction-mismatch',
        expectedExitCode: HOLDOUT_EXIT.usage,
        actualExitCode: out.exitCode,
        expectedVerdict: 'holdout-blocked',
        actualVerdict: out.report.verdict,
        ledgerCheck: { ok: beforeLedger === null && afterLedger === null, mode: 'untouched-absent', appended: false },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedReport, roots),
        rawReportHadAbsPath: hasPathLeak(out.report, [dir]),
        extraChecks: { mismatchCode: out.report.blockedBy?.code === 'pred-mapping-mismatch' },
        note: '多对象预测清单缺 ho-b 且多 ho-extra，必须在读真值前 exit 2，不写 ledger。',
        roots,
      }));
    }

    // ── 5. partial-no-diff (+ replay protection) ───────────────────────────
    {
      const sDir = path.join(dir, 's05-partial-no-diff');
      const dsFile = path.join(sDir, 'dataset.json');
      const planFile = path.join(sDir, 'plan.json');
      const truthFile = path.join(sDir, 'truth.brick.json');
      const predFile = path.join(sDir, 'pred.brick.json');
      const ledgerFile = path.join(sDir, 'ledger.jsonl');
      const reportFile = path.join(sDir, 'report.json');
      const replayReport = path.join(sDir, 'report-replay.json');

      const model = makeFixtureModel('s05-model');
      writeJson(truthFile, model);
      writeJson(predFile, model);
      const rendered = await renderFixturePhotos(model, path.join(sDir, 'photos'), 's05');
      writeJson(dsFile, makeDataset('ds-s05', [
        makeHoldoutObject({ objectId: 'ho-s05', familyId: 'fam-s05', photos: rendered.photos, truthModelPath: truthFile }),
      ]));
      writeJson(planFile, makePlan({ id: 'plan-s05', status: 'collected', families: [makeFamily('fam-s05', ['ho-s05'])] }));

      const inputFiles = [dsFile, planFile, truthFile, predFile, ...rendered.files];
      const beforeInputs = snapshotFiles(inputFiles);
      const out = await runHoldout({
        datasetPath: dsFile, planPath: planFile, predPath: predFile, runId: 'run-s05',
        reportPath: reportFile, ledgerPath: ledgerFile, benchDir: emptyBenchDir, diff: false,
      });
      const ledgerAfterFirst = fileDigest(ledgerFile);
      const replay = await runHoldout({
        datasetPath: dsFile, planPath: planFile, predPath: predFile, runId: 'run-s05',
        reportPath: replayReport, ledgerPath: ledgerFile, benchDir: emptyBenchDir, diff: false,
      });
      const ledgerAfterReplay = fileDigest(ledgerFile);
      const afterInputs = snapshotFiles(inputFiles);
      const sanitizedReport = sanitizeValue({ ...out.report, ...SYNTHETIC_TAG }, roots);

      scenarios.push(makeScenarioResult({
        id: 'partial-no-diff',
        expectedExitCode: HOLDOUT_EXIT.partial,
        actualExitCode: out.exitCode,
        expectedVerdict: 'partial-evaluation',
        actualVerdict: out.report.verdict,
        ledgerCheck: {
          ok: Boolean(ledgerAfterFirst) && ledgerAfterFirst === ledgerAfterReplay && replay.exitCode === HOLDOUT_EXIT.usage && replay.report.verdict === 'holdout-already-consumed',
          mode: 'append-once-replay-blocked',
          appended: Boolean(ledgerAfterFirst),
          replayExitCode: replay.exitCode,
          replayVerdict: replay.report.verdict,
        },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedReport, roots),
        rawReportHadAbsPath: hasPathLeak(out.report, [dir]),
        extraChecks: {
          notBlindPassed: out.report.verdict !== 'blind-test-passed',
          missingDiffListed: Array.isArray(out.report.evaluation?.missingGates) && out.report.evaluation.missingGates.includes('diff'),
        },
        note: '--no-diff 最高只能 partial-evaluation (exit 3)，照常记账且重放被 exit 2 拒绝。',
        roots,
      }));
    }

    // ── 6. blind-failed (+ replay protection) ──────────────────────────────
    {
      const sDir = path.join(dir, 's06-blind-failed');
      const dsFile = path.join(sDir, 'dataset.json');
      const planFile = path.join(sDir, 'plan.json');
      const truthFile = path.join(sDir, 'truth.brick.json');
      const predFile = path.join(sDir, 'pred.brick.json');
      const ledgerFile = path.join(sDir, 'ledger.jsonl');
      const reportFile = path.join(sDir, 'report.json');
      const replayReport = path.join(sDir, 'report-replay.json');

      const truthModel = makeFixtureModel('s06-truth');
      const predModel = makeMismatchModel();
      writeJson(truthFile, truthModel);
      writeJson(predFile, predModel);
      const rendered = await renderFixturePhotos(truthModel, path.join(sDir, 'photos'), 's06');
      writeJson(dsFile, makeDataset('ds-s06', [
        makeHoldoutObject({ objectId: 'ho-s06', familyId: 'fam-s06', photos: rendered.photos, truthModelPath: truthFile }),
      ]));
      writeJson(planFile, makePlan({ id: 'plan-s06', status: 'collected', families: [makeFamily('fam-s06', ['ho-s06'])] }));

      const inputFiles = [dsFile, planFile, truthFile, predFile, ...rendered.files];
      const beforeInputs = snapshotFiles(inputFiles);
      const out = await runHoldout({
        datasetPath: dsFile, planPath: planFile, predPath: predFile, runId: 'run-s06',
        reportPath: reportFile, ledgerPath: ledgerFile, benchDir: emptyBenchDir, diff: true,
      });
      const ledgerAfterFirst = fileDigest(ledgerFile);
      const replay = await runHoldout({
        datasetPath: dsFile, planPath: planFile, predPath: predFile, runId: 'run-s06-new',
        reportPath: replayReport, ledgerPath: ledgerFile, benchDir: emptyBenchDir, diff: true,
      });
      const ledgerAfterReplay = fileDigest(ledgerFile);
      const afterInputs = snapshotFiles(inputFiles);
      const sanitizedReport = sanitizeValue({ ...out.report, ...SYNTHETIC_TAG }, roots);

      scenarios.push(makeScenarioResult({
        id: 'blind-failed',
        expectedExitCode: HOLDOUT_EXIT.failed,
        actualExitCode: out.exitCode,
        expectedVerdict: 'blind-test-failed',
        actualVerdict: out.report.verdict,
        ledgerCheck: {
          ok: Boolean(ledgerAfterFirst) && ledgerAfterFirst === ledgerAfterReplay && replay.exitCode === HOLDOUT_EXIT.usage && replay.report.verdict === 'holdout-already-consumed',
          mode: 'append-once-family-replay-blocked',
          appended: Boolean(ledgerAfterFirst),
          replayExitCode: replay.exitCode,
          replayVerdict: replay.report.verdict,
        },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedReport, roots),
        rawReportHadAbsPath: hasPathLeak(out.report, [dir]),
        extraChecks: {
          hasFailureReasons: Array.isArray(out.report.results?.[0]?.reasons) && out.report.results[0].reasons.length > 0,
        },
        note: '预测件级/尺度不达标时 exit 1 blind-test-failed，记账后换新 runId 重跑同 family 仍被 exit 2 拒绝。',
        roots,
      }));
    }

    // ── 7. full-passed-fixture-only (synthetic tag, NOT realEvidence) ──────
    {
      const sDir = path.join(dir, 's07-full-passed-fixture-only');
      const dsFile = path.join(sDir, 'dataset.json');
      const planFile = path.join(sDir, 'plan.json');
      const truthFile = path.join(sDir, 'truth.brick.json');
      const predFile = path.join(sDir, 'pred.brick.json');
      const ledgerFile = path.join(sDir, 'ledger.jsonl');
      const reportFile = path.join(sDir, 'report.json');
      const replayReport = path.join(sDir, 'report-replay.json');

      const model = makeFixtureModel('s07-model');
      writeJson(truthFile, model);
      writeJson(predFile, model);
      const rendered = await renderFixturePhotos(model, path.join(sDir, 'photos'), 's07');
      writeJson(dsFile, makeDataset('ds-s07', [
        makeHoldoutObject({ objectId: 'ho-s07', familyId: 'fam-s07', photos: rendered.photos, truthModelPath: truthFile }),
      ]));
      writeJson(planFile, makePlan({ id: 'plan-s07', status: 'collected', families: [makeFamily('fam-s07', ['ho-s07'])] }));

      const inputFiles = [dsFile, planFile, truthFile, predFile, ...rendered.files];
      const beforeInputs = snapshotFiles(inputFiles);
      const out = await runHoldout({
        datasetPath: dsFile, planPath: planFile, predPath: predFile, runId: 'run-s07',
        reportPath: reportFile, ledgerPath: ledgerFile, benchDir: emptyBenchDir, diff: true,
      });
      const ledgerAfterFirst = fileDigest(ledgerFile);
      const replay = await runHoldout({
        datasetPath: dsFile, planPath: planFile, predPath: predFile, runId: 'run-s07',
        reportPath: replayReport, ledgerPath: ledgerFile, benchDir: emptyBenchDir, diff: true,
      });
      const ledgerAfterReplay = fileDigest(ledgerFile);
      const afterInputs = snapshotFiles(inputFiles);

      // 关键断言：即使构造夹具跑出 blind-test-passed，打上 synthetic/constructed-fixture 标记后
      // 生产 formal release check 也绝不得把它当作 realEvidence。
      const taggedReport = { ...out.report, ...SYNTHETIC_TAG };
      const rejection = evaluateFixtureRejection(taggedReport, formalCheckFn);
      const sanitizedReport = sanitizeValue(taggedReport, roots);

      scenarios.push(makeScenarioResult({
        id: 'full-passed-fixture-only',
        expectedExitCode: HOLDOUT_EXIT.passed,
        actualExitCode: out.exitCode,
        expectedVerdict: 'blind-test-passed',
        actualVerdict: out.report.verdict,
        ledgerCheck: {
          ok: Boolean(ledgerAfterFirst) && ledgerAfterFirst === ledgerAfterReplay && replay.exitCode === HOLDOUT_EXIT.usage && replay.report.verdict === 'holdout-already-consumed',
          mode: 'append-once-replay-blocked',
          appended: Boolean(ledgerAfterFirst),
          replayExitCode: replay.exitCode,
          replayVerdict: replay.report.verdict,
        },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedReport, roots),
        rawReportHadAbsPath: hasPathLeak(out.report, [dir]),
        extraChecks: {
          markedSyntheticNotReal: taggedReport.synthetic === true && taggedReport.realEvidence === false,
          rejectedByFormalCheck: rejection.rejectedAsRealEvidence,
        },
        note: '仅用于验证完整协议闭环；已显式标记 synthetic/constructed-fixture，不是真实证据，formal check 拒绝将其作为 realEvidence。',
        roots,
      }));
    }

    // ── 8. physical-failed ─────────────────────────────────────────────────
    {
      const sDir = path.join(dir, 's08-physical-failed');
      const holdoutFxFile = path.join(sDir, 'holdout-fixture.json');
      const physicalFailFile = path.join(sDir, 'physical-failed.json');
      writeJson(holdoutFxFile, {
        ...SYNTHETIC_TAG,
        schema: 'brickkit-holdout-report/1',
        verdict: 'blind-test-passed',
        status: 'blind-test-passed',
        summary: 'constructed protocol-fixture only; NOT real evidence',
      });
      writeJson(physicalFailFile, {
        ...SYNTHETIC_TAG,
        schema: 'brickkit-physical-reassembly-summary/1',
        status: 'failed',
        result: 'failed',
        summary: 'constructed physical-failed fixture: step check failed',
      });

      const beforeInputs = snapshotFiles([holdoutFxFile, physicalFailFile]);
      let actualVerdict = 'release-blocked';
      let actualExitCode = 1;
      let physicalGateStatus = 'failed';
      let checkedWithReleaseTool = false;
      if (formalCheckFn) {
        checkedWithReleaseTool = true;
        const releaseOut = formalCheckFn({ holdoutReport: holdoutFxFile, physicalReport: physicalFailFile });
        actualVerdict = releaseOut.verdict;
        actualExitCode = releaseOut.exitCode;
        physicalGateStatus = releaseOut.gates?.['physical-reassembly-passed']?.status ?? 'unknown';
      }
      const afterInputs = snapshotFiles([holdoutFxFile, physicalFailFile]);
      const sanitizedCheck = sanitizeValue({ ...SYNTHETIC_TAG, verdict: actualVerdict, exitCode: actualExitCode, physicalGateStatus }, roots);

      scenarios.push(makeScenarioResult({
        id: 'physical-failed',
        expectedExitCode: 1,
        actualExitCode,
        expectedVerdict: 'release-blocked',
        actualVerdict,
        ledgerCheck: { ok: true, mode: 'no-ledger-used', appended: false },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedCheck, roots),
        rawReportHadAbsPath: false,
        extraChecks: {
          physicalGateFailed: physicalGateStatus === 'failed',
          checkedWithReleaseTool,
        },
        note: '实物复拼状态为 failed 时，正式验收结论必须为 release-blocked (exit 1)，不得被其它门掩盖。',
        roots,
      }));
    }

    // ── 9. ledger-corrupt ──────────────────────────────────────────────────
    {
      const sDir = path.join(dir, 's09-ledger-corrupt');
      const dsFile = path.join(sDir, 'dataset.json');
      const planFile = path.join(sDir, 'plan.json');
      const truthFile = path.join(sDir, 'truth.brick.json');
      const predFile = path.join(sDir, 'pred.brick.json');
      const ledgerFile = path.join(sDir, 'ledger.jsonl');
      const reportFile = path.join(sDir, 'report.json');
      const model = makeFixtureModel('s09-model');
      writeJson(truthFile, model);
      writeJson(predFile, model);
      fs.mkdirSync(sDir, { recursive: true });
      fs.writeFileSync(ledgerFile, '{not valid json line\n', 'utf8');
      writeJson(dsFile, makeDataset('ds-s09', [
        makeHoldoutObject({
          objectId: 'ho-s09',
          familyId: 'fam-s09',
          photos: [{ id: 'p_s09', file: 'photos/s09.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, poseSource: 'measured', split: 'holdout', sha256: '5'.repeat(64), maskReviewed: true, role: 'appearance' }],
          truthModelPath: truthFile,
        }),
      ]));
      writeJson(planFile, makePlan({ id: 'plan-s09', status: 'collected', families: [makeFamily('fam-s09', ['ho-s09'])] }));

      const beforeInputs = snapshotFiles([dsFile, planFile, truthFile, predFile]);
      const beforeLedger = fileDigest(ledgerFile);
      const out = await runHoldout({
        datasetPath: dsFile, planPath: planFile, predPath: predFile, runId: 'run-s09',
        reportPath: reportFile, ledgerPath: ledgerFile, benchDir: emptyBenchDir, diff: true,
      });
      const afterInputs = snapshotFiles([dsFile, planFile, truthFile, predFile]);
      const afterLedger = fileDigest(ledgerFile);
      const sanitizedReport = sanitizeValue({ ...out.report, ...SYNTHETIC_TAG }, roots);

      scenarios.push(makeScenarioResult({
        id: 'ledger-corrupt',
        expectedExitCode: HOLDOUT_EXIT.usage,
        actualExitCode: out.exitCode,
        expectedVerdict: 'holdout-blocked',
        actualVerdict: out.report.verdict,
        ledgerCheck: { ok: beforeLedger !== null && beforeLedger === afterLedger, mode: 'corrupt-untouched', appended: false },
        inputsUnchanged: snapshotsEqual(beforeInputs, afterInputs),
        outputSanitized: !hasPathLeak(sanitizedReport, roots),
        rawReportHadAbsPath: hasPathLeak(out.report, [dir]),
        extraChecks: { corruptCode: out.report.blockedBy?.code === 'ledger-corrupt' },
        note: '损坏的 ledger 行不得被静默跳过：必须 exit 2 ledger-corrupt 且账本字节不变。',
        roots,
      }));
    }

    const passedCount = scenarios.filter((s) => s.passed).length;
    const allPassed = passedCount === scenarios.length;
    const summary = {
      schema: BENCH_SCHEMA,
      generatedAt: new Date().toISOString(),
      ...SYNTHETIC_TAG,
      note: '本报告全部由 constructed-fixture / protocol-fixture 场景生成，仅验证协议语义与门禁行为，不是真实盲测通过证据。',
      ok: allPassed,
      scenarioCount: scenarios.length,
      passedCount,
      failedCount: scenarios.length - passedCount,
      scenarios,
    };
    return sanitizeValue(summary, roots);
  } finally {
    if (ownsDir && !keepDir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * 运行当前仓库真实 holdout 命令（不读隔离集、不写正式 ledger），
 * 断言当前仓库状态仍诚实保持 holdout-not-collected (exit 4)。
 */
export async function checkRealRepoHoldout() {
  const dsFile = path.join(ROOT, 'bench/fixtures/dataset.dev.v1.json');
  const planFile = path.join(ROOT, 'bench/fixtures/holdout.plan.v1.json');
  const ledgerFile = path.join(ROOT, 'bench/fixtures/holdout.run.v1.ledger.jsonl');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-53e-real-'));
  const reportFile = path.join(tmpDir, 'holdout-pending.json');
  const before = snapshotFiles([dsFile, planFile, ledgerFile]);
  try {
    const out = await runHoldout({
      datasetPath: 'bench/fixtures/dataset.dev.v1.json',
      planPath: 'bench/fixtures/holdout.plan.v1.json',
      reportPath: reportFile,
      ledgerPath: 'bench/fixtures/holdout.run.v1.ledger.jsonl',
    });
    const after = snapshotFiles([dsFile, planFile, ledgerFile]);
    const ok = out.exitCode === HOLDOUT_EXIT.notCollected
      && out.report.verdict === 'holdout-not-collected'
      && Array.isArray(out.report.results)
      && out.report.results.length === 0
      && snapshotsEqual(before, after);
    return sanitizeValue({
      ok,
      exitCode: out.exitCode,
      verdict: out.report.verdict,
      pendingReasons: out.report.pendingReasons ?? [],
      hasScoreNote: Boolean(out.report.scoreNote),
      inputsUnchanged: snapshotsEqual(before, after),
      ledgerUnchanged: before[ledgerFile] === after[ledgerFile],
      identityAccepted: false,
      applied: 0,
    }, [tmpDir, ROOT]);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function parseArgs(argv) {
  const opts = { json: false, includeReal: false, out: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--include-real') opts.includeReal = true;
    else if (a === '--out') { opts.out = argv[i + 1] ?? null; i += 1; }
    else if (a === '-h' || a === '--help') opts.help = true;
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node tools/bench-formal-acceptance.mjs [--json] [--include-real] [--out <file>]');
    console.log('说明：运行 >=8 个 constructed-fixture / protocol-fixture 合成控制场景（非真实盲测证据）。');
    process.exit(0);
  }
  const report = await runBenchScenarios();
  if (opts.includeReal) {
    report.realRepoHoldoutCheck = await checkRealRepoHoldout();
    report.ok = report.ok && report.realRepoHoldoutCheck.ok;
  }
  if (opts.out) {
    writeJson(path.resolve(ROOT, opts.out), report);
  }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`formal-acceptance protocol bench (synthetic/protocol-fixture only, NOT real evidence): ${report.passedCount}/${report.scenarioCount} passed`);
    for (const s of report.scenarios) {
      console.log(`  [${s.passed ? 'PASS' : 'FAIL'}] ${s.id}: verdict=${s.actualVerdict} (exit ${s.actualExitCode}) ledger=${s.ledger.mode}`);
    }
    if (report.realRepoHoldoutCheck) {
      const r = report.realRepoHoldoutCheck;
      console.log(`real-repo holdout check: [${r.ok ? 'PASS' : 'FAIL'}] verdict=${r.verdict} (exit ${r.exitCode}) ledgerUnchanged=${r.ledgerUnchanged}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}
