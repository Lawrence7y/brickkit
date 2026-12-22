#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { evaluateFormalReadiness } from '../src/core/optimize/formal-acceptance.js';
import { PHYSICAL_REASSEMBLY_SCHEMA, SUMMARY_SCHEMA } from '../src/core/physical-reassembly.js';
import { TEST_EVIDENCE_FORMAT } from './test-evidence.mjs';
// P54-10：bench 报告的 manifest.blob 实时重算必须与生产者同口径（sha1-git-blob-lf-v1）。
import { hashFile } from '../bench/lib/blob-hash.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FORMAL_RELEASE_SCHEMA = 'brickkit-formal-release-acceptance/1';
export const FORMAL_EXIT = Object.freeze({ passed: 0, failed: 1, pending: 4 });
const FORMAL_USAGE_EXIT = 2;
const FIXED_IDENTITY = Object.freeze({ identityAccepted: false, applied: 0 });
const SYNTHETIC_CLASSES = new Set([
  'synthetic', 'protocol-fixture', 'constructed-fixture', 'constructed', 'fixture', 'control-scenario', 'scenario',
]);

const VALUE_FLAGS = Object.freeze({
  '--beta-report': 'betaReport',
  '--bench-report': 'benchReport',
  '--build-manifest': 'buildManifest',
  '--catalog-report': 'catalogReport',
  '--tests-report': 'testsReport',
  '--holdout-report': 'holdoutReport',
  '--physical-report': 'physicalReport',
  '--dataset': 'dataset',
  '--plan': 'plan',
  '--ledger': 'ledger',
});
const REPEATABLE_VALUE_FLAGS = new Set(['--physical-report']);
const MAX_PHYSICAL_REPORTS = 1000;

const USAGE = `用法：node tools/formal-release-check.mjs [选项]

只读正式版本验收门禁：复核构建、目录、离线 Beta 包、测试、冻结基准、holdout 与实物复拼摘要。
不读取原图、真值 payload 或绝对路径，不把文件存在当作证据，不修改任何账本或门槛。
P54-10：bench 报告的 manifest.path 必须是仓库相对路径（绝对/含 .. 逃逸/指向仓库外的路径拒绝），
且 manifest.blob 会与仓库内 manifest 文件实时重算比对（漂移即过期失败）；
scored holdout 报告必须在只读 ledger 中存在同 runId 且 digest 逐字一致的行，否则 fail closed。

选项：
  --bench-report <file>     冻结基准报告（brickkit-photo-benchmark-run，驱动 bench-passed）
  --beta-report <file>      离线 Beta 包报告（tools/check-beta.mjs --json，驱动 beta-package）
  --build-manifest <file>   Beta 构建清单（brickkit-beta-build/1）
  --catalog-report <file>   目录核对报告（catalog-verify JSON 或 verification.json）
  --tests-report <file>     全量测试结果摘要 JSON
  --holdout-report <file>   holdout 报告（brickkit-holdout-report/1）
  --physical-report <file>  实物复拼摘要或记录（brickkit-physical-reassembly[-summary]/1；可重复，每个文件一条记录）
  --dataset <file>          评测清单（brickkit-eval-dataset/1）
  --plan <file>             holdout 方案（brickkit-holdout-plan/1）
  --ledger <file>           只读 holdout 账本 JSONL
  --json                    输出 JSON
  -h, --help                显示帮助

退出码：0=release-ready，1=release-blocked，2=用法错误，4=pending`;

const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const isFiniteNonNeg = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

const safeDisplay = (file) => {
  if (!file) return null;
  const rel = path.relative(ROOT, path.resolve(file));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : '<external-evidence>';
};

/**
 * 显式合成/构造标记（P54-15A：有界递归）。
 *
 * 门禁对 dataset / plan / ledger 行 / holdout 报告 / bench 报告 / 复拼记录的顶层与嵌套字段（objects[]、
 * families[]、results[]、evaluation、嵌套 meta）一律按显式标记识别；深度 ≤ 16、节点 ≤ 4096。
 * 只认显式标志/类别值：`sourceType` / `plannedSourceType` 是合法来源字段，`synthetic-render` 是合法
 * 来源类别，不当作合成证据标记。返回值只含固定标记词与路径（路径只由字段名/下标组成，不含值）。
 */
const MARKER_SCAN_MAX_DEPTH = 16;
const MARKER_SCAN_MAX_NODES = 4096;
const SOURCE_VALUE_KEYS = new Set(['sourceType', 'plannedSourceType']);
const nodeMarkersOf = (value, path) => {
  if (!isRecord(value)) return [];
  const markers = [];
  const at = path ? `${path}:` : '';
  if (value.synthetic === true) markers.push('synthetic');
  if (value.fixture === true) markers.push('fixture');
  if (value.realEvidence === false) markers.push('real-evidence-false');
  if (value.constructed === true) markers.push('constructed');
  for (const key of ['evidenceClass', 'fixtureKind', 'class', 'kindClass', 'evidenceKind']) {
    const cls = str(value[key])?.toLowerCase();
    if (cls && SYNTHETIC_CLASSES.has(cls)) markers.push(`${key}:${cls}`);
  }
  if (typeof value.runId === 'string' && /(?:^|[-_])(?:fixture|synthetic|control|protocol)(?:[-_]|$)/i.test(value.runId)) {
    markers.push('run-id-fixture');
  }
  return markers.map((m) => (at ? `${at}${m}` : m));
};
const syntheticMarkersOf = (value) => {
  if (value === null || typeof value !== 'object') return [];
  const markers = new Set();
  let visited = 0;
  const walk = (node, path, depth, seen) => {
    if (node === null || typeof node !== 'object') return;
    if (visited >= MARKER_SCAN_MAX_NODES) return;
    visited += 1;
    if (Array.isArray(node)) {
      if (depth >= MARKER_SCAN_MAX_DEPTH || seen.has(node)) return;
      seen.add(node);
      for (let i = 0; i < node.length; i += 1) walk(node[i], `${path}[${i}]`, depth + 1, seen);
      seen.delete(node);
      return;
    }
    if (!isRecord(node)) return; // Map/Set/Date/TypedArray 等不可读字段：跳过
    for (const m of nodeMarkersOf(node, path)) markers.add(m);
    if (depth >= MARKER_SCAN_MAX_DEPTH || seen.has(node)) return;
    seen.add(node);
    for (const [k, v] of Object.entries(node)) {
      if (SOURCE_VALUE_KEYS.has(k) && (v === null || typeof v !== 'object')) continue; // 合法来源类别值
      walk(v, path ? `${path}.${k}` : k, depth + 1, seen);
    }
    seen.delete(node);
  };
  walk(value, '', 0, new Set());
  return [...markers];
};

function readEvidence(input, name) {
  if (input === undefined || input === null || input === '') {
    return { state: 'absent', name, raw: null, source: null, detail: '未提供证据摘要', errorCode: null };
  }
  if (typeof input === 'string') {
    const abs = path.resolve(input);
    const source = safeDisplay(input);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { state: 'absent', name, raw: null, source, detail: '证据文件不存在', errorCode: null };
      }
      return { state: 'invalid', name, raw: null, source, detail: '证据文件无法访问', errorCode: 'evidence-unreadable' };
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return { state: 'invalid', name, raw: null, source, detail: '证据路径不是普通文件', errorCode: 'evidence-not-file' };
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      return { state: 'invalid', name, raw: null, source, detail: '证据 JSON 无法解析', errorCode: 'evidence-json-corrupt' };
    }
    if (!isRecord(parsed)) {
      return { state: 'invalid', name, raw: null, source, detail: '证据 JSON 必须是对象', errorCode: 'evidence-not-object' };
    }
    return {
      state: 'present', name, raw: parsed, source,
      detail: typeof parsed.summary === 'string' ? parsed.summary : '已读取证据摘要',
      errorCode: null,
    };
  }
  if (!isRecord(input)) {
    return { state: 'invalid', name, raw: null, source: '<inline-evidence>', detail: '证据摘要必须是对象', errorCode: 'evidence-not-object' };
  }
  return {
    state: 'present', name, raw: input, source: '<inline-evidence>',
    detail: typeof input.summary === 'string' ? input.summary : '已读取证据摘要',
    errorCode: null,
  };
}

function readLedgerEvidence(input) {
  if (input === undefined || input === null || input === '') {
    return { state: 'absent', value: null, source: null, detail: '未提供账本文件', errorCode: null };
  }
  if (Array.isArray(input)) {
    return { state: 'present', value: input, source: '<inline-evidence>', detail: '已读取账本条目', errorCode: null };
  }
  if (isRecord(input) && (Array.isArray(input.entries) || typeof input.ok === 'boolean')) {
    return { state: 'present', value: input, source: '<inline-evidence>', detail: '已读取账本摘要', errorCode: null };
  }
  if (typeof input !== 'string') {
    return { state: 'invalid', value: { ok: false, entries: [], errors: [{ code: 'ledger-shape-invalid' }] }, source: '<inline-evidence>', detail: '账本格式非法', errorCode: 'ledger-shape-invalid' };
  }
  const abs = path.resolve(input);
  const source = safeDisplay(input);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { state: 'absent', value: null, source, detail: '账本文件不存在', errorCode: null };
    }
    return { state: 'invalid', value: { ok: false, entries: [], errors: [{ code: 'ledger-unreadable' }] }, source, detail: '账本文件无法访问', errorCode: 'ledger-unreadable' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { state: 'invalid', value: { ok: false, entries: [], errors: [{ code: 'ledger-not-file' }] }, source, detail: '账本路径不是普通文件', errorCode: 'ledger-not-file' };
  }
  const raw = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== '');
  const entries = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (!isRecord(parsed)) throw new Error('not-object');
      entries.push(parsed);
    } catch {
      return { state: 'invalid', value: { ok: false, entries: [], errors: [{ code: 'ledger-corrupt' }] }, source, detail: '账本包含损坏 JSONL 行', errorCode: 'ledger-corrupt' };
    }
  }
  return { state: 'present', value: { ok: true, entries, errors: [] }, source, detail: '已读取只读账本', errorCode: null };
}

function makeGate(name, status, ev, { required = true, reasonCodes = [] } = {}) {
  const gate = { name, status, evidence: ev.detail, source: ev.source, required };
  if (reasonCodes.length > 0) gate.reasonCodes = [...new Set(reasonCodes)].sort();
  return gate;
}

function classifyPhysicalInput(ev) {
  if (ev.state !== 'present') return { records: [], summary: null, recognized: ev.state === 'absent' };
  const raw = ev.raw;
  if (raw.schema === SUMMARY_SCHEMA) return { records: [], summary: raw, recognized: true };
  if (raw.schema === PHYSICAL_REASSEMBLY_SCHEMA) return { records: [raw], summary: null, recognized: true };
  if (Array.isArray(raw.records)) return { records: raw.records, summary: null, recognized: false };
  return { records: [], summary: null, recognized: false };
}

function readPhysicalEvidence(input) {
  const list = Array.isArray(input) ? input : [input];
  if (list.length > MAX_PHYSICAL_REPORTS) {
    return { state: 'invalid', evidences: [], detail: '实物复拼报告数量超过上限', source: null, errorCode: 'physical-report-limit' };
  }
  const evidences = list.map((item, index) => readEvidence(item, 'physical-reassembly-passed'));
  const seenPaths = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    let key = path.resolve(item);
    try { key = fs.realpathSync.native(key); } catch { /* absent file handled below */ }
    if (process.platform === 'win32') key = key.toLowerCase();
    if (seenPaths.has(key)) {
      return { state: 'invalid', evidences, detail: '实物复拼报告路径重复', source: null, errorCode: 'physical-report-duplicate' };
    }
    seenPaths.add(key);
  }
  const seenIds = new Set();
  for (const ev of evidences) {
    if (ev.state !== 'present') continue;
    if (ev.raw?.schema === PHYSICAL_REASSEMBLY_SCHEMA) {
      const id = str(ev.raw.id);
      if (id === null) continue; // 结构错误交给 summarizeReassembly 与核心门处理
      if (seenIds.has(id)) {
        return { state: 'invalid', evidences, detail: '实物复拼记录标识重复', source: null, errorCode: 'physical-report-duplicate' };
      }
      seenIds.add(id);
    } else if (ev.raw?.schema === SUMMARY_SCHEMA) {
      if (Array.isArray(ev.raw.duplicateIds) && ev.raw.duplicateIds.length > 0) {
        return { state: 'invalid', evidences, detail: '实物复拼摘要包含重复记录标识', source: null, errorCode: 'physical-report-duplicate' };
      }
      if (Array.isArray(ev.raw.records)) {
        for (const rec of ev.raw.records) {
          if (!isRecord(rec)) continue;
          const id = str(rec.id);
          if (id === null) continue;
          if (seenIds.has(id)) {
            return { state: 'invalid', evidences, detail: '实物复拼摘要内记录标识重复', source: null, errorCode: 'physical-report-duplicate' };
          }
          seenIds.add(id);
        }
      }
    }
  }
  const invalid = evidences.find((ev) => ev.state === 'invalid');
  if (invalid) return { state: 'invalid', evidences, detail: invalid.detail, source: invalid.source, errorCode: invalid.errorCode };
  if (list.length > 1 && evidences.some((ev) => ev.state === 'absent')) {
    return { state: 'invalid', evidences, detail: '重复实物复拼报告中存在缺失文件', source: null, errorCode: 'physical-report-unreadable' };
  }
  if (evidences.every((ev) => ev.state === 'absent')) {
    return { state: 'absent', evidences, detail: '未提供证据摘要', source: null, errorCode: null };
  }
  return {
    state: 'present',
    evidences,
    detail: evidences.map((ev) => ev.detail).join('；'),
    source: evidences.map((ev) => ev.source).filter(Boolean).join('；') || null,
    errorCode: null,
  };
}

function classifyPhysicalInputs(evidences) {
  if (evidences.length === 1) return classifyPhysicalInput(evidences[0]);
  const classifications = evidences.map(classifyPhysicalInput);
  if (classifications.some((c) => !c.recognized)) {
    return { records: [], summary: null, recognized: false, errorCode: 'physical-report-schema-invalid' };
  }
  if (classifications.some((c) => c.summary)) {
    return { records: [], summary: null, recognized: false, errorCode: 'physical-report-mixed-summary' };
  }
  return { records: classifications.flatMap((c) => c.records), summary: null, recognized: true };
}

function evaluateBetaPackage(ev) {
  if (ev.state === 'absent') return makeGate('beta-package', 'pending', ev);
  if (ev.state === 'invalid') return makeGate('beta-package', 'failed', ev, { reasonCodes: [ev.errorCode] });
  const raw = ev.raw;
  const markers = syntheticMarkersOf(raw);
  if (markers.length > 0) return makeGate('beta-package', 'failed', ev, { reasonCodes: ['beta-report-synthetic', ...markers] });
  if (raw.kind === 'brickkit-photo-benchmark-run') {
    return makeGate('beta-package', 'failed', ev, { reasonCodes: ['beta-report-schema-mismatch'] });
  }
  const countsOk = isRecord(raw.counts)
    && isNonNegInt(raw.counts.pass)
    && isNonNegInt(raw.counts.fail)
    && (raw.counts.skip === undefined || isNonNegInt(raw.counts.skip));
  const checksOk = Array.isArray(raw.checks) && raw.checks.length > 0;
  const failuresOk = Array.isArray(raw.failures);
  if (!countsOk || !checksOk || !failuresOk || typeof raw.ok !== 'boolean') {
    return makeGate('beta-package', 'failed', ev, { reasonCodes: ['beta-report-schema-invalid'] });
  }
  if (raw.ok === true && raw.counts.fail === 0 && raw.failures.length === 0 && raw.counts.pass > 0) {
    // 防止内部矛盾的报告（ok:true/counts.fail:0 但 checks[] 内含失败或非法条目）。
    const validStatuses = new Set(['pass', 'fail', 'skip']);
    const checksConsistent = raw.checks.every((c) => isRecord(c) && validStatuses.has(c.status) && c.status !== 'fail');
    if (!checksConsistent) {
      return makeGate('beta-package', 'failed', ev, { reasonCodes: ['beta-report-inconsistent'] });
    }
    return makeGate('beta-package', 'passed', ev);
  }
  return makeGate('beta-package', 'failed', ev, { reasonCodes: ['beta-report-failed'] });
}

function checkBuildManifest(ev) {
  if (ev.state === 'absent') return { status: 'pending', reasonCodes: [] };
  if (ev.state === 'invalid') return { status: 'failed', reasonCodes: [ev.errorCode] };
  const raw = ev.raw;
  const markers = syntheticMarkersOf(raw);
  if (markers.length > 0) return { status: 'failed', reasonCodes: ['build-manifest-synthetic', ...markers] };
  const keys = isRecord(raw.assets) ? Object.keys(raw.assets) : [];
  if (raw.format !== 'brickkit-beta-build/1' || raw.tool !== 'tools/build-beta.mjs' || keys.length === 0) {
    return { status: 'failed', reasonCodes: ['build-manifest-schema-invalid'] };
  }
  for (const key of keys) {
    const asset = raw.assets[key];
    if (!isRecord(asset) || !isRecord(asset.validation) || asset.validation.ok !== true) {
      return { status: 'failed', reasonCodes: ['build-manifest-asset-failed'] };
    }
  }
  return { status: 'passed', reasonCodes: [] };
}

function checkCatalogReport(ev) {
  if (ev.state === 'absent') return { status: 'pending', reasonCodes: [] };
  if (ev.state === 'invalid') return { status: 'failed', reasonCodes: [ev.errorCode] };
  const raw = ev.raw;
  const markers = syntheticMarkersOf(raw);
  if (markers.length > 0) return { status: 'failed', reasonCodes: ['catalog-report-synthetic', ...markers] };
  if (isRecord(raw.summary)) {
    const s = raw.summary;
    const validShape = isFiniteNonNeg(s.total) && isFiniteNonNeg(s.verified) && isFiniteNonNeg(s.missing)
      && Array.isArray(s.hardErrors) && Array.isArray(raw.missing);
    if (!validShape) return { status: 'failed', reasonCodes: ['catalog-report-schema-invalid'] };
    const resultsFailed = Array.isArray(raw.results) && raw.results.some((r) => isRecord(r) && r.ok === false);
    if (raw.ok !== false && !resultsFailed
      && s.total > 0 && s.verified === s.total && s.missing === 0 && raw.missing.length === 0 && s.hardErrors.length === 0) {
      return { status: 'passed', reasonCodes: [] };
    }
    return { status: 'failed', reasonCodes: ['catalog-report-failed'] };
  }
  const cliShape = typeof raw.ok === 'boolean' && isFiniteNonNeg(raw.total) && isFiniteNonNeg(raw.verified)
    && isFiniteNonNeg(raw.missing) && Array.isArray(raw.hardErrors);
  if (!cliShape) return { status: 'failed', reasonCodes: ['catalog-report-schema-invalid'] };
  if (raw.ok === true && raw.total > 0 && raw.verified === raw.total && raw.missing === 0 && raw.hardErrors.length === 0) {
    return { status: 'passed', reasonCodes: [] };
  }
  return { status: 'failed', reasonCodes: ['catalog-report-failed'] };
}

function evaluateBuildAndCatalog(buildEv, catalogEv) {
  const b = checkBuildManifest(buildEv);
  const c = checkCatalogReport(catalogEv);
  const reasonCodes = [...b.reasonCodes, ...c.reasonCodes];
  const status = b.status === 'failed' || c.status === 'failed'
    ? 'failed'
    : (b.status === 'passed' && c.status === 'passed' ? 'passed' : 'pending');
  return makeGate(
    'build-and-catalog',
    status,
    { detail: `${buildEv.detail}；${catalogEv.detail}`, source: buildEv.source || catalogEv.source },
    { reasonCodes },
  );
}

const LEGACY_TESTS_SHAPES = Object.freeze({
  counts: (raw) => typeof raw.ok === 'boolean' && isRecord(raw.counts)
    && isNonNegInt(raw.counts.pass) && isNonNegInt(raw.counts.fail)
    && (raw.counts.skip === undefined || isNonNegInt(raw.counts.skip)),
  flat: (raw) => typeof raw.ok === 'boolean' && isNonNegInt(raw.passed) && isNonNegInt(raw.failed),
});

/** P54-3：tests 门的证据形状与内部一致性核对（只认 brickkit-test-evidence/1 生产者形状）。 */
function evaluateTestsGate(ev) {
  if (ev.state === 'absent') return makeGate('tests', 'pending', ev);
  if (ev.state === 'invalid') return makeGate('tests', 'failed', ev, { reasonCodes: [ev.errorCode] });
  const raw = ev.raw;
  const markers = syntheticMarkersOf(raw);
  if (markers.length > 0) return makeGate('tests', 'failed', ev, { reasonCodes: ['tests-report-synthetic', ...markers] });
  // P54-3 起只接受真实生产者（tools/test-evidence.mjs）的 brickkit-test-evidence/1 形状。
  // 旧的两种手写友好形状（{ok,counts} / {ok,passed,failed}）没有真实运行背书，一律 fail closed；
  // 单独的 reason code 让「旧形状被拒」与「彻底乱格式」可区分。
  if (raw.format !== TEST_EVIDENCE_FORMAT) {
    const legacy = LEGACY_TESTS_SHAPES.counts(raw) || LEGACY_TESTS_SHAPES.flat(raw);
    return makeGate('tests', 'failed', ev, {
      reasonCodes: [legacy ? 'tests-report-legacy-shape' : 'tests-report-schema-invalid'],
    });
  }
  const commandOk = str(raw.command) !== null;
  const exitCodeOk = isNonNegInt(raw.exitCode);
  const counts = isRecord(raw.counts) ? raw.counts : null;
  const countsOk = Boolean(counts)
    && isNonNegInt(counts.pass) && isNonNegInt(counts.fail)
    && (counts.skip === undefined || isNonNegInt(counts.skip));
  const errorOk = raw.error === null
    || (isRecord(raw.error) && str(raw.error.code) !== null);
  if (!commandOk || !exitCodeOk || !countsOk || !errorOk) {
    return makeGate('tests', 'failed', ev, { reasonCodes: ['tests-report-schema-invalid'] });
  }
  if (raw.ok !== true) return makeGate('tests', 'failed', ev, { reasonCodes: ['tests-report-failed'] });
  // 内部一致性：ok:true 必须与 exitCode / error / 计数及固定身份字段互相印证，自相矛盾的摘要不放行。
  const identityOk = (raw.identityAccepted === undefined || raw.identityAccepted === false)
    && (raw.applied === undefined || raw.applied === 0);
  const consistent = raw.exitCode === 0 && raw.error === null
    && counts.fail === 0 && counts.pass > 0 && identityOk;
  if (!consistent) {
    return makeGate('tests', 'failed', ev, { reasonCodes: ['tests-report-inconsistent'] });
  }
  return makeGate('tests', 'passed', ev);
}

function evaluateBenchGate(benchEv, readinessBench) {
  if (benchEv.state === 'absent') return makeGate('bench-passed', 'pending', benchEv);
  if (benchEv.state === 'invalid') return makeGate('bench-passed', 'failed', benchEv, { reasonCodes: [benchEv.errorCode] });
  if (benchEv.raw.kind !== 'brickkit-photo-benchmark-run') {
    return makeGate('bench-passed', 'failed', benchEv, {
      reasonCodes: ['bench-report-schema-invalid', ...syntheticMarkersOf(benchEv.raw)],
    });
  }
  if (readinessBench.status === 'passed') return makeGate('bench-passed', 'passed', benchEv);
  return makeGate('bench-passed', 'failed', benchEv, { reasonCodes: readinessBench.reasonCodes || ['bench-blocked'] });
}

function evaluateHoldoutGates(holdoutEv, readiness, datasetEv) {
  if (holdoutEv.state === 'absent') {
    return {
      blind: makeGate('blind-test-passed', 'pending', holdoutEv),
      partial: makeGate('partial-evaluation', 'none', holdoutEv, { required: false }),
    };
  }
  if (holdoutEv.state === 'invalid') {
    return {
      blind: makeGate('blind-test-passed', 'failed', holdoutEv, { reasonCodes: [holdoutEv.errorCode] }),
      partial: makeGate('partial-evaluation', 'none', holdoutEv, { required: false }),
    };
  }
  const raw = holdoutEv.raw;
  const rh = readiness.gates.holdout;
  const isPartial = raw.verdict === 'partial-evaluation' || rh.partial === true;
  const partial = makeGate('partial-evaluation', isPartial ? 'reported' : 'none', holdoutEv, { required: false });
  const markers = [...new Set([...syntheticMarkersOf(raw), ...(rh.syntheticMarkers || [])])];
  if (markers.length > 0) {
    return { blind: makeGate('blind-test-passed', 'failed', holdoutEv, { reasonCodes: ['holdout-report-synthetic', ...markers] }), partial };
  }
  if (raw.schema !== 'brickkit-holdout-report/1') {
    return { blind: makeGate('blind-test-passed', 'failed', holdoutEv, { reasonCodes: ['holdout-report-schema-invalid'] }), partial };
  }
  if (rh.status === 'pending' && raw.verdict === 'holdout-not-collected') {
    return { blind: makeGate('blind-test-passed', 'pending', holdoutEv, { reasonCodes: rh.reasons || [] }), partial };
  }
  if (datasetEv.state !== 'present') {
    const reasons = [...new Set([...(rh.reasons || []), 'holdout-dataset-required'])];
    return { blind: makeGate('blind-test-passed', 'failed', holdoutEv, { reasonCodes: reasons }), partial };
  }
  if (rh.status === 'passed' && rh.partial === true) {
    return { blind: makeGate('blind-test-passed', 'pending', holdoutEv, { reasonCodes: ['partial-evaluation'] }), partial };
  }
  if (readiness.gates['blind-test-passed'].status === 'passed' && rh.status === 'passed' && rh.partial !== true) {
    return { blind: makeGate('blind-test-passed', 'passed', holdoutEv), partial };
  }
  return {
    blind: makeGate('blind-test-passed', 'failed', holdoutEv, { reasonCodes: rh.reasons?.length ? rh.reasons : ['holdout-blocked'] }),
    partial,
  };
}

function evaluatePhysicalGate(physicalInputs, physicalInput, readinessPhys, datasetEv) {
  const gateEv = { detail: physicalInputs.detail, source: physicalInputs.source };
  if (physicalInputs.state === 'absent') return makeGate('physical-reassembly-passed', 'pending', gateEv);
  if (physicalInputs.state === 'invalid') {
    return makeGate('physical-reassembly-passed', 'failed', gateEv, { reasonCodes: [physicalInputs.errorCode || 'physical-report-invalid'] });
  }
  const markers = [...new Set([
    ...physicalInputs.evidences.flatMap((ev) => syntheticMarkersOf(ev.raw)),
    ...(readinessPhys.syntheticMarkers || []),
  ])];
  if (markers.length > 0) {
    return makeGate('physical-reassembly-passed', 'failed', gateEv, { reasonCodes: ['physical-reassembly-synthetic', ...markers] });
  }
  const failedRaw = physicalInputs.evidences.some((ev) => {
    const raw = ev.raw;
    return raw?.status === 'failed' || raw?.result === 'failed' || raw?.ok === false
      || raw?.readiness?.state === 'invalid'
      || (raw?.byResult && (Number(raw.byResult.failed) > 0 || Number(raw.byResult.blocked) > 0));
  });
  if (failedRaw || readinessPhys.status === 'blocked') {
    return makeGate('physical-reassembly-passed', 'failed', gateEv, {
      reasonCodes: readinessPhys.reasonCodes?.length ? readinessPhys.reasonCodes : ['physical-reassembly-failed'],
    });
  }
  if (!physicalInput.recognized) {
    return makeGate('physical-reassembly-passed', 'failed', gateEv, { reasonCodes: [physicalInput.errorCode || 'physical-report-schema-invalid'] });
  }
  if (readinessPhys.status === 'passed') {
    if (datasetEv.state !== 'present') {
      return makeGate('physical-reassembly-passed', 'pending', gateEv, { reasonCodes: ['physical-reassembly-unaligned'] });
    }
    const alignment = readinessPhys.alignment;
    const alignmentStatus = alignment?.status ?? (readinessPhys.matched === true ? 'matched' : undefined);
    if (alignmentStatus !== 'matched') {
      const conflict = (alignment?.reasonCodes?.includes('physical-reassembly-identity-conflict'))
        || (readinessPhys.reasonCodes?.includes('physical-reassembly-identity-conflict'));
      const missing = readinessPhys.missingObjectIds?.length > 0;
      const reasons = [];
      if (conflict) reasons.push('physical-reassembly-identity-conflict');
      if (missing) reasons.push('physical-reassembly-objects-missing');
      if (reasons.length === 0) {
        reasons.push(...(alignment?.reasonCodes?.length ? alignment.reasonCodes : ['physical-reassembly-unmatched']));
      }
      return makeGate('physical-reassembly-passed', 'failed', gateEv, { reasonCodes: reasons });
    }
    return makeGate('physical-reassembly-passed', 'passed', gateEv);
  }
  return makeGate('physical-reassembly-passed', 'pending', gateEv, { reasonCodes: readinessPhys.reasonCodes || [] });
}

/**
 * bench 报告自身证据绑定的内部一致性（不读盘、不比较实时文件）：
 *   · `manifest.path` 非空、`manifest.blob` 是 git blob 长度（40/64 位 hex）；
 *   · 报告里如果带了 `manifest.id`，必须与 `manifest.path` 文件名主干一致（声明生产者与被绑定对象不矛盾）；
 *   · 报告若另带 `verdict.manifestDigest`，必须与 `manifest.blob` 或 `manifest.expectationDigest` 一致。
 * 这是「报告的声明自相矛盾 / 无绑定」的 fail closed；不声称能验证 live manifest 是否存在或未漂移
 * （那是静态读盘的活，见 limitations）。
 */
function checkBenchBinding(ev) {
  const raw = ev.raw;
  const m = isRecord(raw.manifest) ? raw.manifest : null;
  if (!m) return 'bench-binding-missing';
  const pathStr = str(m.path);
  const blob = str(m.blob);
  if (!pathStr || !blob) return 'bench-binding-missing';
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(blob)) return 'bench-binding-blob-invalid';
  if (str(m.id) !== null) {
    const base = path.basename(pathStr.replace(/\\/g, '/')).replace(/\.json$/i, '');
    if (base && base !== m.id.trim()) return 'bench-binding-id-path-mismatch';
  }
  const verdictDigest = str(raw.verdict?.manifestDigest);
  if (verdictDigest !== null) {
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(verdictDigest)) return 'bench-binding-digest-inconsistent';
    if (verdictDigest !== blob && verdictDigest !== str(m.expectationDigest)) {
      return 'bench-binding-digest-inconsistent';
    }
  }
  return null;
}

/**
 * P54-10：bench 报告与「仓库里当前 manifest 文件内容」的实时绑定（只读重算，无密钥）。
 *
 * P54-9 的 `checkBenchBinding` 只核对报告**自述**的内部一致性；一份字段齐全的手写报告
 * 仍能自洽。本检查补上另一半：`manifest.blob` 必须等于现在盘上那份 manifest 文件按生产者
 * 同一算法（`bench/lib/blob-hash.mjs` 的 sha1-git-blob-lf-v1，`.json` 先 CRLF→LF 再算 git blob）
 * 重算出的指纹。manifest 在 run 之后被显式 re-freeze 过 → 报告已经不绑定当前基准 → 过期证据，
 * fail closed（stale）。manifest 文件缺失 / 不是普通文件（含符号链接）/ 不可读同样 fail closed。
 *
 * 路径边界（P54-10 后续补强）：生产者只发布仓库相对路径（`bench/run-photo-benchmark.mjs`
 * 写入 `rel(args.manifest)`）；正式门禁也承诺不读取绝对路径。因此 `manifest.path` 必须是
 * 仓库相对路径：绝对路径（含盘符/UNC/POSIX 根）、含 `..` 段、以及解析后落在仓库根之外的
 * 路径一律在读任何外部文件**之前**拒绝（`bench-manifest-path-invalid`）——既不 lstat、
 * 也不哈希，外部文件是否存在/内容如何都不影响结论。
 *
 * 剩余限制（如实声明，不假装解决）：能同时改写报告**和** manifest 文件的人仍可伪造一致证据
 * ——那需要带密钥的运行回执新协议，本轮不做；本检查只把「只改报告、不改盘上 manifest」和
 * 「run 之后基准被换掉」这两类来源漂移变成必然失败。
 *
 * 仅在 `checkBenchBinding` 通过（path/blob 自洽）后调用；返回 null 或一个 reason code。
 */
function checkBenchManifestLive(ev) {
  const raw = ev.raw;
  const m = isRecord(raw.manifest) ? raw.manifest : null;
  if (!m) return null; // 缺绑定已由 checkBenchBinding 拦下
  const pathStr = str(m.path);
  if (!pathStr) return null;
  // —— 路径边界先于任何读盘：绝对路径 / `..` 逃逸 / 解析到仓库外 → 不 lstat、不哈希，直接拒绝 ——
  if (path.isAbsolute(pathStr) || /^[a-zA-Z]:/.test(pathStr) || pathStr.startsWith('\\\\')) {
    return 'bench-manifest-path-invalid';
  }
  const posixish = pathStr.replace(/\\/g, '/');
  if (posixish.split('/').includes('..')) return 'bench-manifest-path-invalid';
  const abs = path.resolve(ROOT, pathStr);
  const relToRoot = path.relative(ROOT, abs);
  if (relToRoot === '' || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    return 'bench-manifest-path-invalid';
  }
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'bench-manifest-file-missing';
    return 'bench-manifest-unreadable';
  }
  if (st.isSymbolicLink() || !st.isFile()) return 'bench-manifest-not-file';
  // 二次真实路径检查：防止仓库内中间父目录是符号链接/junction 把相对路径折出仓库外。
  try {
    const realRoot = fs.realpathSync.native(ROOT);
    const realTarget = fs.realpathSync.native(abs);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel === '' || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return 'bench-manifest-path-invalid';
    }
  } catch {
    return 'bench-manifest-unreadable';
  }
  let live;
  try {
    live = hashFile(ROOT, pathStr);
  } catch {
    return 'bench-manifest-unreadable';
  }
  if (live.blob !== m.blob) return 'bench-manifest-blob-drift';
  return null;
}

/** 与 `tools/eval-holdout.mjs` 的 sha256Of 同口径：对象按 JSON.stringify 计算（不加盐）。 */
function sha256JsonOf(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const SCORED_HOLDOUT_VERDICTS = new Set(['blind-test-passed', 'partial-evaluation']);
const HOLDOUT_LEDGER_SCHEMA_VALUE = 'brickkit-holdout-run/1';

/**
 * P54-10：scored holdout 报告的证据来源边界（只读、无密钥、fail closed）。
 *
 * 协议契约（docs/holdout-run-protocol.md §4.3 / §5.2）：**每**一次已完成的评估（含
 * partial-evaluation）都由 `eval-holdout` 向 append-only ledger 追加**恰好一行**，行内
 * `verdict` / `datasetDigest` / `planDigest` / `rubricDigest` / `datasetBlob` / `planBlob`
 * 与同一次运行报告的对应字段**逐字相同**（同一对象写两处）。因此一份带分数的 holdout 报告
 * （blind-test-passed / partial-evaluation）若在 ledger 里找不到同 `runId` 的一行，就是
 * 「没有操作记录的分数」——伪造或至少不可追溯，fail closed。
 *
 * 检查项（全部只读比较，不读真值、不写任何文件）：
 *   1) scored 报告必须带非空 `runId`（一次性凭据）；
 *   2) 必须提供 ledger，且存在恰好一条该 `runId` 的 `brickkit-holdout-run/1` 行；
 *   3) 行内 `verdict` / `datasetDigest` / `planDigest` / `rubricDigest` 与报告逐字一致；
 *   4) 行内 `datasetBlob` / `planBlob` 必须能自算出 `datasetDigest` / `planDigest`
 *      （手写行最常见的内部矛盾：改了 blob 忘了改 digest）；
 *   5) 报告声明的 `dataset.digest` / `plan.digest` 必须与本次门禁实际读到的 dataset / plan
 *      文件内容（同口径 JSON.stringify sha256）一致——报告不能指着另一版清单说话。
 *
 * 剩余限制（如实声明）：ledger 仍无密码学身份绑定——能同时伪造报告**和** ledger 行的人
 * 仍可通过（协议文档 §4.3 已声明的边界）。本检查把伪造成本从「一份报告」提高到
 * 「报告 + 账本行 + 清单/方案文件四处逐字自洽」，并把「有分无账」这一整类来源缺失变成必然失败。
 *
 * @returns {string[]} reason codes；空数组 = 通过（或该报告不适用本检查）。
 */
function checkHoldoutProvenance({ holdout, ledger, dataset, plan }) {
  if (holdout.state !== 'present') return [];
  const raw = holdout.raw;
  if (!SCORED_HOLDOUT_VERDICTS.has(raw?.verdict)) return [];

  // 1) 一次性凭据必须存在
  const runId = str(raw.runId);
  if (!runId) return ['holdout-report-run-id-missing'];

  // 2) 有分必有账
  if (ledger.state === 'absent') return ['holdout-ledger-required'];
  if (ledger.state !== 'present') return []; // 损坏/不可读 ledger 已另行 extraBlocked，这里不重复计
  // ledger 证据两种形状：行数组（inline JSONL 条目）或 {ok, entries, errors} 摘要对象。
  const rawEntries = Array.isArray(ledger.value) ? ledger.value : ledger.value?.entries;
  const entries = Array.isArray(rawEntries) ? rawEntries.filter(isRecord) : [];
  const matches = entries.filter((e) => str(e.runId) === runId);
  if (matches.length === 0) return ['holdout-report-run-not-in-ledger'];
  const codes = [];
  if (matches.length > 1) codes.push('holdout-ledger-run-duplicated');
  const entry = matches[0];
  if (entry.schema !== HOLDOUT_LEDGER_SCHEMA_VALUE) codes.push('holdout-ledger-entry-schema-unsupported');
  if (syntheticMarkersOf(entry).length > 0) codes.push('holdout-ledger-synthetic');

  // 3) 报告与账本行逐字段互相印证
  if (str(entry.verdict) !== raw.verdict) codes.push('holdout-report-ledger-verdict-mismatch');
  const digestPairs = [
    ['datasetDigest', str(raw?.dataset?.digest)],
    ['planDigest', str(raw?.plan?.digest)],
    ['rubricDigest', str(raw?.rubricDigest)],
  ];
  for (const [field, rv] of digestPairs) {
    const ev2 = str(entry[field]);
    if (!rv || !ev2 || rv !== ev2) codes.push(`holdout-report-ledger-${field}-mismatch`);
  }

  // 3b) 账本行 results / objectIds / familyIds 必须与报告结论及 (objectId, familyId) 对一致
  if (raw.verdict === 'blind-test-passed' && Array.isArray(entry.results)
    && entry.results.some((r) => !isRecord(r) || r.ok !== true)) {
    codes.push('holdout-ledger-result-failed');
  }
  const reportResults = Array.isArray(raw.results) ? raw.results.filter(isRecord) : [];
  if (reportResults.length > 0) {
    const reportObjs = [...new Set(reportResults.map((r) => str(r.objectId)).filter(Boolean))].sort();
    const reportFams = [...new Set(reportResults.map((r) => str(r.familyId)).filter(Boolean))].sort();
    if (!Array.isArray(entry.objectIds)) {
      codes.push('holdout-report-ledger-objects-mismatch');
    } else {
      const ledgerObjs = [...new Set(entry.objectIds.map((x) => str(x)).filter(Boolean))].sort();
      if (ledgerObjs.length !== reportObjs.length || ledgerObjs.some((v, i) => v !== reportObjs[i])) {
        codes.push('holdout-report-ledger-objects-mismatch');
      }
    }
    if (!Array.isArray(entry.familyIds)) {
      codes.push('holdout-report-ledger-families-mismatch');
    } else {
      const ledgerFams = [...new Set(entry.familyIds.map((x) => str(x)).filter(Boolean))].sort();
      if (ledgerFams.length !== reportFams.length || ledgerFams.some((v, i) => v !== reportFams[i])) {
        codes.push('holdout-report-ledger-families-mismatch');
      }
    }
    if (Array.isArray(entry.results)) {
      const reportPairs = reportResults.map((r) => JSON.stringify([str(r.objectId), str(r.familyId)])).sort();
      const ledgerPairs = entry.results.filter(isRecord).map((r) => JSON.stringify([str(r.objectId), str(r.familyId)])).sort();
      if (ledgerPairs.length !== reportPairs.length || ledgerPairs.some((v, i) => v !== reportPairs[i])) {
        codes.push('holdout-report-ledger-pair-mismatch');
      }
    }
    // 跨 run 复用 family 检查：任何其他 runId 的 ledger 行若已消费本轮 family → fail closed。
    const currentFams = new Set([
      ...reportFams,
      ...(Array.isArray(entry.familyIds) ? entry.familyIds.map((x) => str(x)).filter(Boolean) : []),
    ]);
    for (const other of entries) {
      const otherRunId = str(other.runId);
      if (!otherRunId || otherRunId === runId) continue;
      const otherFams = Array.isArray(other.familyIds) ? other.familyIds.map((x) => str(x)).filter(Boolean) : [];
      if (otherFams.some((fid) => currentFams.has(fid))) {
        codes.push('holdout-ledger-family-reused');
        break;
      }
    }
  }

  // 4) 账本行 digest 必须能由行内 blob 自算复现（协议要求每次运行快照写入两份 blob）
  if (entry.datasetBlob === undefined || entry.planBlob === undefined) {
    codes.push('holdout-ledger-blob-missing');
  } else {
    if (sha256JsonOf(entry.datasetBlob) !== str(entry.datasetDigest)) {
      codes.push('holdout-ledger-digest-inconsistent');
    }
    if (sha256JsonOf(entry.planBlob) !== str(entry.planDigest)) {
      codes.push('holdout-ledger-digest-inconsistent');
    }
  }

  // 5) 报告的 dataset/plan digest 必须绑定到本次实际读取的证据文件
  if (dataset.state === 'present') {
    const rd = str(raw?.dataset?.digest);
    if (!rd || rd !== sha256JsonOf(dataset.raw)) codes.push('holdout-report-dataset-digest-mismatch');
  }
  if (plan.state === 'present') {
    const rp = str(raw?.plan?.digest);
    if (!rp || rp !== sha256JsonOf(plan.raw)) codes.push('holdout-report-plan-digest-mismatch');
  }
  return [...new Set(codes)];
}

export function inspectFormalEvidence(inputs = {}) {
  const beta = readEvidence(inputs.betaReport, 'beta-package');
  const bench = readEvidence(inputs.benchReport, 'bench-passed');
  const tests = readEvidence(inputs.testsReport, 'tests');
  const holdout = readEvidence(inputs.holdoutReport, 'blind-test-passed');
  const physicalInputs = readPhysicalEvidence(inputs.physicalReport);
  const build = readEvidence(inputs.buildManifest, 'build');
  const catalog = readEvidence(inputs.catalogReport, 'catalog');
  const dataset = readEvidence(inputs.dataset, 'dataset');
  const plan = readEvidence(inputs.plan, 'plan');
  const ledger = readLedgerEvidence(inputs.ledger);
  const physicalInput = classifyPhysicalInputs(physicalInputs.evidences);

  const readiness = evaluateFormalReadiness({
    dataset: dataset.state === 'present' ? dataset.raw : null,
    plan: plan.state === 'present' ? plan.raw : null,
    ledger: ledger.state === 'absent' ? null : ledger.value,
    benchReports: bench.state === 'present' && bench.raw.kind === 'brickkit-photo-benchmark-run' ? [bench.raw] : [],
    physicalReports: physicalInput.records,
    options: {
      holdoutReport: holdout.state === 'present' ? holdout.raw : null,
      physicalSummary: physicalInput.summary,
    },
  });

  const benchPassed = evaluateBenchGate(bench, readiness.gates['bench-passed']);
  if (bench.state === 'present' && benchPassed.status === 'passed') {
    const bindingCode = checkBenchBinding(bench);
    if (bindingCode) {
      benchPassed.status = 'failed';
      benchPassed.reasonCodes = [...new Set([...(benchPassed.reasonCodes || []), bindingCode])];
    } else {
      // P54-10：内部自洽之外，还要与盘上 manifest 内容实时对上（过期/漂移 → fail closed）。
      const liveCode = checkBenchManifestLive(bench);
      if (liveCode) {
        benchPassed.status = 'failed';
        benchPassed.reasonCodes = [...new Set([...(benchPassed.reasonCodes || []), liveCode])];
      }
    }
  }
  const betaPackage = evaluateBetaPackage(beta);
  const { blind, partial } = evaluateHoldoutGates(holdout, readiness, dataset);
  const phys = evaluatePhysicalGate(physicalInputs, physicalInput, readiness.gates['physical-reassembly-passed'], dataset);
  const buildGate = evaluateBuildAndCatalog(build, catalog);
  const testGate = evaluateTestsGate(tests);

  const extraBlocked = [];
  if (dataset.state === 'invalid') extraBlocked.push(`dataset:${dataset.errorCode}`);
  if (plan.state === 'invalid') extraBlocked.push(`plan:${plan.errorCode}`);
  if (ledger.state === 'invalid') extraBlocked.push(`ledger:${ledger.errorCode}`);
  if (dataset.state === 'present' && readiness.gates.dataset.status === 'blocked') extraBlocked.push('dataset-blocked');
  if (plan.state === 'present' && readiness.gates.plan.status === 'blocked') extraBlocked.push('plan-blocked');
  if (ledger.state === 'present' && readiness.gates.ledger.status === 'blocked') extraBlocked.push('ledger-corrupt');
  if (dataset.state === 'present' && syntheticMarkersOf(dataset.raw).length > 0) {
    extraBlocked.push('dataset-synthetic');
    blind.status = 'failed';
    blind.reasonCodes = [...new Set([...(blind.reasonCodes || []), 'dataset-synthetic'])];
  }
  if (plan.state === 'present' && syntheticMarkersOf(plan.raw).length > 0) {
    extraBlocked.push('plan-synthetic');
    blind.status = 'failed';
    blind.reasonCodes = [...new Set([...(blind.reasonCodes || []), 'plan-synthetic'])];
  }

  // P54-10：scored holdout 报告的证据来源边界（有分必有账 + 四处 digest 逐字自洽）。
  const provenanceCodes = checkHoldoutProvenance({ holdout, ledger, dataset, plan });
  if (provenanceCodes.length > 0) {
    blind.status = 'failed';
    blind.reasonCodes = [...new Set([...(blind.reasonCodes || []), ...provenanceCodes])];
    extraBlocked.push(...provenanceCodes);
  }

  const gates = {
    'bench-passed': benchPassed,
    'partial-evaluation': partial,
    'blind-test-passed': blind,
    'physical-reassembly-passed': phys,
    'beta-package': betaPackage,
    'build-and-catalog': buildGate,
    tests: testGate,
  };
  const pending = Object.values(gates).filter((g) => g.required && g.status === 'pending').map((g) => g.name);
  const failed = [
    ...Object.values(gates).filter((g) => g.required && g.status === 'failed').map((g) => g.name),
    ...extraBlocked,
  ];
  const verdict = failed.length ? 'release-blocked' : pending.length ? 'pending' : 'release-ready';
  return {
    ...FIXED_IDENTITY,
    schema: FORMAL_RELEASE_SCHEMA,
    verdict,
    exitCode: failed.length ? FORMAL_EXIT.failed : pending.length ? FORMAL_EXIT.pending : FORMAL_EXIT.passed,
    blockedBy: [...new Set([...failed, ...pending])],
    missingGates: pending,
    gates,
    readiness: {
      format: readiness.format,
      verdict: readiness.verdict,
      exitCode: readiness.exitCode,
      missingGates: readiness.missingGates,
      blockedBy: readiness.blockedBy.map((b) => ({ code: b.code, reasons: b.reasons })),
    },
    limitations: [
      '本报告只读取已有证据摘要，不包含原图、真值 payload 或绝对路径。',
      '正式候选尚未发布；bench-passed、beta-package、partial-evaluation、blind-test-passed 与 physical-reassembly-passed 互不等价。',
      'P54-10 来源边界：bench 报告的 manifest.blob 与仓库内 manifest 文件实时重算比对（漂移即过期失败）；'
        + 'scored holdout 报告必须在只读 ledger 中存在同 runId 且 verdict/dataset/plan/rubric digest 逐字一致的行，'
        + '且其 dataset/plan digest 须与本次读取的证据文件一致。全部证据文件都能被同一人改写时仍可伪造一致证据'
        + '（无密钥签名的固有限制，见 docs/holdout-run-protocol.md §4.3）。',
    ],
  };
}

export function parseArgs(argv) {
  const out = { json: false, help: false, errors: [] };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') {
      if (seen.has('--json')) out.errors.push('参数重复：--json');
      seen.add('--json');
      out.json = true;
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    } else if (Object.hasOwn(VALUE_FLAGS, a)) {
      const key = VALUE_FLAGS[a];
      const repeatable = REPEATABLE_VALUE_FLAGS.has(a);
      if (seen.has(a) && !repeatable) { out.errors.push(`参数重复：${a}`); continue; }
      const val = argv[i + 1];
      if (val === undefined || val === '' || val.startsWith('--')) {
        out.errors.push(`参数缺少取值：${a}`);
        continue;
      }
      seen.add(a);
      if (repeatable) {
        if (!Array.isArray(out[key])) out[key] = [];
        out[key].push(val);
      } else {
        out[key] = val;
      }
      i += 1;
    } else {
      out.errors.push(`无法识别的参数：${a}`);
    }
  }
  if (out.help && argv.length > 1) out.errors.push('--help 必须单独使用');
  return out;
}

export function runFormalReleaseCheck(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  if (a.help && a.errors.length === 0) {
    console.log(USAGE);
    return 0;
  }
  if (a.errors.length > 0) {
    const errReport = {
      ...FIXED_IDENTITY,
      schema: FORMAL_RELEASE_SCHEMA,
      verdict: 'usage-error',
      exitCode: FORMAL_USAGE_EXIT,
      errors: a.errors,
    };
    if (a.json) console.log(JSON.stringify(errReport, null, 2));
    else {
      for (const e of a.errors) console.error(e);
      console.error(USAGE);
    }
    return FORMAL_USAGE_EXIT;
  }
  const result = inspectFormalEvidence({
    betaReport: a.betaReport,
    benchReport: a.benchReport,
    buildManifest: a.buildManifest,
    catalogReport: a.catalogReport,
    testsReport: a.testsReport,
    holdoutReport: a.holdoutReport,
    physicalReport: a.physicalReport,
    dataset: a.dataset,
    plan: a.plan,
    ledger: a.ledger,
  });
  if (!a.json) console.log(`${result.verdict}：${result.blockedBy.join('、') || '所有门已通过'}`);
  else console.log(JSON.stringify(result, null, 2));
  return result.exitCode;
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  process.exitCode = runFormalReleaseCheck();
}
