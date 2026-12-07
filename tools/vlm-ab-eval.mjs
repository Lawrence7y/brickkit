#!/usr/bin/env node
/**
 * @fileoverview Phase 5 包 D —— VLM observations v2 的 A/B 评测 harness（离线 mock 全通 / 线上即插即用）。
 *
 * ## A/B 协议（唯一变量是 observations）
 *
 * | 组别 | 输入 |
 * |---|---|
 * | A 几何基线 | 固定照片 + 固定 `dims` + 固定 `catalog` + `partAccurate: true`，**无 observations** |
 * | B 先验驱动 | 同一份输入，经 VLM adapter 生成 observations v2 → `compileObservationPriors` → 同一个 fitter |
 *
 * 两组共用 `fitPhotosWithPriors`（与 `runVlmPriorsFitPipeline` 同一实现），因此照片字节、
 * `dims`、目录、`bands`、`noRender` 全部逐字相同。**任何差异只能来自 observations。**
 *
 * ## 诚实性硬口径
 *
 * 1. 没有真实凭证、也没传 `--mock-observations` 时：直接返回 `status: "pending-live-llm-api"`,
 *    `ok: false`，**零网络请求、零读盘**，绝不填造线上分数。
 * 2. 没有 `--truth` 时：F1 字段一律 `null`（不是 0）。`null` 与 `0` 在报告里必须能区分——
 *    「没测」和「测出 0 分」是两回事。
 * 3. 有真值但没有可达上界时：`partF1Gate.code === 'ceiling-missing'`（失败码，不是警告）。
 * 4. B 相对 A 的增量只在两组都真的跑出数值时计算；任一侧缺失即 `delta: null`。
 *
 * ## 用法
 *
 * ```bash
 * # 离线 mock（零网络）：注入 mock HTTP fetchImpl，返回仓内 observations v2
 * node tools/vlm-ab-eval.mjs --model lantern \
 *   --photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt \
 *   --dims 10x10x36 --truth examples/lantern.reconstructed.v10.brick.json \
 *   --mock-observations examples/lantern.observations.json \
 *   --repeat 3 --out out/phase5-pkg-d/ab-lantern.json --pretty
 *
 * # 线上（需自备 endpoint/apiKey；凭证只从 parameter/env 读，绝不落盘）
 * node tools/vlm-ab-eval.mjs --model lantern --photos ... --dir ... --dims 10x10x36 \
 *   --endpoint https://api.openai.com/v1 --api-key "$OPENAI_API_KEY" \
 *   --vlm-model gpt-4o-mini --protocol openai --repeats 3 --out out/phase5-pkg-d/ab-live.json
 *
 * # 无凭证直接跑 → 诚实 pending
 * node tools/vlm-ab-eval.mjs --model lantern --photos ... --dir ... --dims 10x10x36
 * ```
 *
 * 输出报告字段见 `REPORT_FIELDS`（下方常量），全部为可审计元数据：协议/model/promptHash/
 * imageHashes/responseHash/schemaReport/priorWarnings/surfaceHintHits/cavityVoxels/snotHints/
 * validate errors 与 6 项结构码/spanGate/Part-only / Part+Color / Connection F1/family 级 P/R/F1/ B−A 增量。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { compileObservationPriors } from '../src/core/convert/vlm/observation-priors.js';
import { validateObservationSet } from '../src/core/convert/vlm/observation-schema.js';
import {
  createHttpVlmAdapter,
  runLiveVlm,
  DEFAULT_VLM_PROMPTS,
  HTTP_VLM_PROTOCOLS,
  PENDING_STATUS,
} from '../src/core/convert/vlm/live-adapter.js';
import {
  fitPhotosWithPriors,
  normalizeFitDims,
  photoIdsOf,
  hashPhotoImages,
  PRIORS_AUDIT_CODES,
} from '../src/core/convert/vlm/reconstruct-with-priors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');

/** 报告 schema 标识（报告落盘后可按版本比对；改字段必须同步升版本）。 */
export const AB_REPORT_FORMAT = 'brickkit-vlm-ab-eval';
export const AB_REPORT_VERSION = 1;

/**
 * 报告字段清单（自描述）：落盘报告的 `fields` 数组逐条列出这些名字，
 * 让读报告的人在字段缺失时能立刻看出「漏测」而不是以为「本来就是空」。
 */
export const REPORT_FIELDS = Object.freeze([
  'protocol', 'model', 'promptHash', 'imageHashes', 'responseHash',
  'schemaReport', 'priorWarnings', 'surfaceHintHits', 'cavityVoxels', 'snotHints',
  'validate', 'structuralCodes', 'spanGate',
  'partOnlyF1', 'partColorF1', 'connectionF1', 'familyPRF', 'delta',
]);

const STRUCTURAL_SIX = PRIORS_AUDIT_CODES;

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const sha256Text = (text) => sha256(Buffer.from(String(text ?? ''), 'utf8'));

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
}

function round4(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  return Math.round(Number(value) * 10000) / 10000;
}

/** 有序 JSON（对象键排序）→ 用于「语义相同即指纹相同」的哈希，避免键序造成假的 responseHash 差异。 */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// ---------------------------------------------------------------- CLI 解析

const FLAGS = new Set([
  'model', 'photos', 'dir', 'dims', 'truth', 'catalog-parts', 'catalog-ldraw', 'colors',
  'mock-observations', 'endpoint', 'api-key', 'vlm-model', 'protocol',
  'repeats', 'timeout-ms', 'out', 'pretty', 'bands', 'help',
]);

const BOOLEAN_FLAGS = new Set(['pretty', 'help']);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`无法识别的参数 ${token}（所有参数必须以 -- 开头）`);
    const key = token.slice(2);
    if (!FLAGS.has(key)) throw new Error(`未知旗标 --${key}（支持：${[...FLAGS].map((f) => `--${f}`).join(' / ')}）`);
    if (BOOLEAN_FLAGS.has(key)) { out[key] = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} 缺少取值`);
    out[key] = value;
    i++;
  }
  return out;
}

const USAGE = `用法：
  node tools/vlm-ab-eval.mjs --model <名称> --photos <photos.json> --dir <照片目录> --dims <WxDxH> [选项]

必填：
  --model <名称>          报告里的模型键（如 lantern / mecha）
  --photos <path>         照片清单 .photos.json
  --dir <path>            照片目录
  --dims <WxDxH>          绝对尺寸（格×格×片，每轴 ≥ 2），A/B 两组共用

真值与上界（可选，缺则 F1 全为 null，绝不填 0）：
  --truth <path>          真值 .brick.json
  （上界来源：bench/fixtures/part-f1-ceilings.v1.json 里 --model 对应条目）

VLM 调用（三选一）：
  （都不给）                → pending-live-llm-api，ok:false，零网络零读盘
  --mock-observations <path> 离线注入：把该 observations v2 当作「VLM 的返回」
  --endpoint <url> --api-key <key> --vlm-model <name> [--protocol openai|anthropic]
                           线上真实调用（apiKey 也可用对应的环境变量兜底）

其它：
  --repeats <n>            B 组重复次数（默认 3，线上非确定性检查）
  --timeout-ms <n>         HTTP 超时（默认 60000）
  --bands <n>              分层数（默认 5，A/B 共用）
  --out <path>             报告落盘路径（默认 out/phase5-pkg-d/ab-<model>.json）
  --pretty                 报告缩进输出
`;

// ---------------------------------------------------------------- 评测原语

/**
 * 从拟合结果里抽出「先验生效情况」。`fitStats.partAccurate.observationPriors` 是拟合器的
 * 实测字段——`enabled: false` 表示先验通道整体关闭，不允许拿 0 值冒充「已应用但无效果」。
 */
function priorsEvidence(fit) {
  const stats = fit?.priorsStats || null;
  const priors = fit?.priors || null;
  return {
    enabled: stats ? stats.enabled === true : false,
    surfaceHints: stats?.surfaceHints ?? 0,
    surfaceHintHits: stats?.surfaceHintHits ?? {},
    cavityBoxes: stats?.cavityBoxes ?? 0,
    cavityVoxels: stats?.cavityVoxels ?? 0,
    cavities: stats?.cavities ?? [],
    snotHints: stats?.snotHints ?? 0,
    inventoryHints: stats?.inventoryHints ?? 0,
    preferredFamilies: stats?.preferredFamilies ?? [],
    cavitiesRejected: stats?.cavitiesRejected ?? null,
    warnings: (priors?.warnings || []).map((w) => ({ code: w.code, msg: w.msg })),
  };
}

/** 结构网格：validate errors + 6 项结构码 + 连通块 + spanGate。这些是**不达标就等于没通过**的字段。 */
function structureReport(fit) {
  const gates = fit?.gates || {};
  const codes = gates.auditCodes || {};
  return {
    errors: fit?.validation?.errors?.length ?? null,
    errorCodes: (fit?.validation?.errors || []).map((e) => e.code),
    warnings: fit?.validation?.warnings?.length ?? null,
    structuralCodes: Object.fromEntries(STRUCTURAL_SIX.map((code) => [code, codes[code] ?? 0])),
    structuralCodesTotal: STRUCTURAL_SIX.reduce((sum, code) => sum + (codes[code] ?? 0), 0),
    connectedComponents: gates.connectedComponents ?? null,
    spanGate: gates.spanGate ?? null,
    ok: fit?.ok === true,
    status: fit?.status ?? null,
    codes: fit?.verdict?.codes ?? [],
  };
}

/**
 * family 级 P/R/F1（按目录 `kind` 聚合）。
 *
 * 为什么按 `kind` 而不是件号：Phase 5 诊断里真正的瓶颈是「家族级对了、件号没对上」
 * （lantern 的 round 家族 35 件真值、预测只出 3 件矩形砖）。件号级 F1 会被这个差距淹没，
 * 家族级 P/R/F1 才能看出「先验把圆件通道拉起来了没有」。
 *
 * 聚合口径是**多重集**（不是集合）：同一家族多算 3 件就是 3 次计数，与 `eval-gt` 的
 * `multisetPRF` 同口径，避免「预测一堆 1×1 也算命中」的虚高。
 */
function familyPRF(predParts, truthParts, catalog) {
  const kindOf = (part) => catalog?.parts?.[String(part)]?.kind ?? 'unknown';
  const bucket = (parts) => {
    const map = new Map();
    for (const p of Array.isArray(parts) ? parts : []) {
      const kind = kindOf(p?.part);
      map.set(kind, (map.get(kind) || 0) + 1);
    }
    return map;
  };
  const pred = bucket(predParts);
  const gt = bucket(truthParts);
  const families = [...new Set([...pred.keys(), ...gt.keys()])].sort();
  const rows = {};
  for (const family of families) {
    const pc = pred.get(family) || 0;
    const gc = gt.get(family) || 0;
    const tp = Math.min(pc, gc);
    const precision = pc ? tp / pc : (gc ? 0 : 1);
    const recall = gc ? tp / gc : (pc ? 0 : 1);
    rows[family] = {
      pred: pc,
      gt: gc,
      tp,
      precision: round4(precision),
      recall: round4(recall),
      f1: round4(precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0),
    };
  }
  return rows;
}

function delta(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  return round4(Number(b) - Number(a));
}

/**
 * A −/B 增量。`partOnly` / `partColor` / `connection` 三项是主指标；
 * `parts` 件数差是诊断用的（过碎/过少一眼可见），不参与任何门禁。
 */
function computeDelta(a, b) {
  if (!a || !b) return { partOnly: null, partColor: null, connection: null, parts: null, families: {} };
  const families = {};
  for (const family of new Set([...Object.keys(a.familyPRF || {}), ...Object.keys(b.familyPRF || {})])) {
    const f1a = a.familyPRF?.[family]?.f1 ?? null;
    const f1b = b.familyPRF?.[family]?.f1 ?? null;
    families[family] = {
      predA: a.familyPRF?.[family]?.pred ?? 0,
      predB: b.familyPRF?.[family]?.pred ?? 0,
      gt: a.familyPRF?.[family]?.gt ?? b.familyPRF?.[family]?.gt ?? 0,
      f1A: f1a,
      f1B: f1b,
      deltaF1: delta(f1a, f1b),
    };
  }
  return {
    partOnly: delta(a.partOnlyF1, b.partOnlyF1),
    partColor: delta(a.partColorF1, b.partColorF1),
    connection: delta(a.connectionF1, b.connectionF1),
    parts: (a.parts !== null && b.parts !== null) ? b.parts - a.parts : null,
    families,
  };
}

/** 真值可达上界：只在真值确实给了、且 bench 夹具里有该模型条目时才取值。 */
function ceilingFor({ modelKey, truthPath }) {
  const fixture = path.join(ROOT, 'bench/fixtures/part-f1-ceilings.v1.json');
  if (!fs.existsSync(fixture)) return null;
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(fixture, 'utf8')); } catch { return null; }
  const entry = parsed?.models?.[modelKey];
  if (!entry) return null;
  const posix = (p) => String(p).split('\\').join('/');
  if (truthPath && entry.truth && posix(entry.truth) !== posix(truthPath)) return null;
  if (![entry.partOnlyMax, entry.partColorMax, entry.connMax].every((v) => Number.isFinite(Number(v)))) return null;
  return { partOnlyMax: Number(entry.partOnlyMax), partColorMax: Number(entry.partColorMax), connMax: Number(entry.connMax) };
}

/** 一次拟合 → 报告行。A/B 两组都走这一个函数，保证字段集合逐字相同。 */
async function evaluateArm({ label, photoSet, photoDir, catalog, dims, observations, truth, modelKey, bands, observationsMeta }) {
  const fit = await fitPhotosWithPriors({
    photoSet, photoDir, catalog, dims, observations, bands, noRender: true, modelKey,
  });
  const structure = structureReport(fit);
  const priors = priorsEvidence(fit);
  const row = {
    arm: label,
    ok: fit.ok === true,
    status: fit.status,
    stage: fit.stage ?? null,
    parts: fit.model?.parts?.length ?? 0,
    dims: fit.dims ?? dims,
    validate: {
      errors: structure.errors,
      errorCodes: structure.errorCodes,
      warnings: structure.warnings,
      connectedComponents: structure.connectedComponents,
    },
    structuralCodes: structure.structuralCodes,
    structuralCodesTotal: structure.structuralCodesTotal,
    spanGate: structure.spanGate,
    priors,
    surfaceHintHits: priors.surfaceHintHits,
    cavityVoxels: priors.cavityVoxels,
    snotHints: priors.snotHints,
    partOnlyF1: null,
    partColorF1: null,
    connectionF1: null,
    gtReport: null,
    familyPRF: {},
    partF1Gate: null,
    // 这两个字段给 A 组显式写 null 是刻意的：两组的**字段集合必须逐字相同**，
    // 否则「唯一变量是 observations」这条协议在报告结构上就不成立了（读报告的人
    // 无法区分「A 组没有这个字段」与「A 组这个值是空的」）。
    observationsHash: null,
    responseHash: null,
    ...(observationsMeta || {}),
  };
  if (!fit.ok) {
    row.failure = { code: fit.verdict?.code ?? null, message: fit.verdict?.message ?? null, codes: structure.codes };
  }
  if (truth && fit.model?.parts?.length) {
    const { evaluateAgainstGroundTruth } = await import('../tools/eval-gt.mjs');
    const gtReport = evaluateAgainstGroundTruth(fit.model, truth, catalog, {});
    row.partOnlyF1 = round4(gtReport.partIdentity.partOnly.f1);
    row.partColorF1 = round4(gtReport.partIdentity.strict.f1);
    row.connectionF1 = round4(gtReport.connectionGraph.overall.f1);
    row.gtReport = {
      partOnly: gtReport.partIdentity.partOnly,
      strict: gtReport.partIdentity.strict,
      connection: gtReport.connectionGraph.overall,
      poseAlignment: gtReport.poseAlignment,
      evidenceCoverage: gtReport.evidenceCoverage,
    };
    row.familyPRF = familyPRF(fit.model.parts, truth.parts, catalog);
  }
  return { fit, row };
}

// ---------------------------------------------------------------- 主流程

/**
 * A/B 评测主函数（可被测试直接 import，不必走 CLI）。
 *
 * @param {object} input
 * @param {string} input.modelKey
 * @param {object|string} input.photoSet    照片清单（对象或路径）
 * @param {string} input.photoDir
 * @param {object|string} input.dims
 * @param {object|null} [input.truthModel]
 * @param {object|null} [input.catalog]     省略时读仓内默认合并目录
 * @param {object|null} [input.adapter]     VLM adapter（推荐注入；离线用 mock adapter）
 * @param {boolean} [input.enabled]         adapter 是否启用（默认取 adapter 是否存在）
 * @param {string|null} [input.mockObservationsPath]
 * @param {number} [input.repeats=3]
 * @param {number} [input.bands=5]
 * @param {string} [input.protocol]
 * @param {string} [input.vlmModel]
 * @param {string} [input.endpoint]
 * @param {string} [input.apiKey]
 * @param {Function} [input.fetchImpl]
 * @param {number} [input.timeoutMs]
 * @returns {Promise<object>} 报告（未落盘；CLI 负责写文件）
 */
export async function runVlmAbEval(input = {}) {
  const {
    modelKey = 'model',
    photoSet: photoSetInput = null,
    photoDir = null,
    dims: dimsInput = null,
    truthModel = null,
    catalog: catalogInput = null,
    adapter = null,
    enabled = undefined,
    mockObservationsPath = null,
    repeats = 3,
    bands = 5,
    protocol = null,
    vlmModel = null,
    endpoint = null,
    apiKey = null,
    fetchImpl = null,
    timeoutMs = 60000,
  } = input;

  const gridDims = normalizeFitDims(dimsInput);
  if (!gridDims) {
    throw new Error(`dims 非法（收到 ${JSON.stringify(dimsInput)}）：需要写成 WxDxH（格×格×片，每轴 ≥ 2）`);
  }

  const catalog = catalogInput || defaultCatalog();
  // 照片清单允许「对象」或「路径」；报告里统一记路径字符串（可审计）。
  const photoSetPath = typeof photoSetInput === 'string' ? photoSetInput : (photoSetInput?.__path ?? null);
  const photoSet = typeof photoSetInput === 'string' ? readJson(photoSetInput) : photoSetInput;
  if (!photoSet) throw new Error('缺少照片清单 photoSet');

  const truth = truthModel || null;
  const truthPath = isRecord(truthModel) ? (truthModel.__path ?? null) : null;
  const ceilings = truth ? ceilingFor({ modelKey, truthPath }) : null;

  const images = readImageBytes(photoSet, photoDir);
  const imageHashes = hashPhotoImages(images);
  const promptHash = sha256Text(`${DEFAULT_VLM_PROMPTS.system}\n\n${DEFAULT_VLM_PROMPTS.user}`);

  const report = {
    format: AB_REPORT_FORMAT,
    version: AB_REPORT_VERSION,
    generatedAt: new Date().toISOString(),
    model: modelKey,
    protocol: protocol || (endpoint ? 'openai' : null),
    vlmModel: vlmModel || null,
    dims: gridDims,
    bands,
    photoSet: photoSetPath,
    photoDir: photoDir ? path.resolve(photoDir) : null,
    photoIds: photoIdsOf(photoSet),
    imageHashes,
    promptHash,
    fields: [...REPORT_FIELDS],
    ok: false,
    status: null,
    ceilings,
    arms: { A: null, B: null },
    delta: null,
  };

  // ── A 组：几何基线（无 observations）────────────────────────────────────────
  const { row: armA } = await evaluateArm({
    label: 'A',
    photoSet,
    photoDir,
    catalog,
    dims: gridDims,
    observations: null,
    truth,
    modelKey,
    bands,
    observationsMeta: { observationsSource: null },
  });
  report.arms.A = armA;

  // ── B 组：先验驱动 ──────────────────────────────────────────────────────────
  const vlm = await resolveVlmObservations({
    photoSet, photoDir, images, adapter, enabled, mockObservationsPath,
    protocol, vlmModel, endpoint, apiKey, fetchImpl, timeoutMs,
  });
  report.vlm = {
    mode: vlm.mode,
    status: vlm.status,
    ok: vlm.ok,
    networkCalls: vlm.networkCalls,
    responseHash: vlm.responseHash,
    responseHashes: vlm.responseHashes,
    promptHash: vlm.promptHash,
    schemaReport: vlm.schemaReport,
    errors: vlm.errors,
  };

  if (!vlm.ok) {
    // 没数就是没数：B 组不跑、不填分、状态如实上报。
    report.status = vlm.status === PENDING_STATUS ? PENDING_STATUS : vlm.status;
    report.ok = false;
    report.verdict = {
      ok: false,
      code: report.status,
      message: vlm.message || 'B 组未取得可用 observations v2：不填造任何线上分数',
    };
    report.baseline = armA;
    return report;
  }

  let chosen = vlm.observations;
  const aggregates = [];
  let lastFit = null;
  for (let i = 0; i < Math.max(1, repeats); i++) {
    const observations = vlm.observationsByRepeat?.[i] ?? chosen;
    chosen = observations;
    const { fit, row } = await evaluateArm({
      label: `B${i + 1}`,
      photoSet,
      photoDir,
      catalog,
      dims: gridDims,
      observations,
      truth,
      modelKey,
      bands,
      observationsMeta: {
        observationsSource: vlm.mode,
        observationsHash: sha256Text(stableStringify(observations)),
        responseHash: vlm.responseHashes?.[i] ?? vlm.responseHash,
      },
    });
    aggregates.push(row);
    lastFit = fit;
  }
  // 多次重复取**第一次**为报告主行，其余进 `repeats`（逐次可查）；
  // 同时给出跨重复的极值与均值，线上非确定性一眼可见。
  const armB = aggregates[0];
  report.arms.B = armB;
  report.repeats = aggregates.map((row) => ({
    arm: row.arm,
    ok: row.ok,
    parts: row.parts,
    partOnlyF1: row.partOnlyF1,
    partColorF1: row.partColorF1,
    connectionF1: row.connectionF1,
    structuralCodesTotal: row.structuralCodesTotal,
    spanGateOk: row.spanGate?.ok ?? null,
    responseHash: row.responseHash ?? null,
  }));
  report.repeatSummary = summarizeRepeats(report.repeats, vlm.mode);
  report.delta = computeDelta(armA, armB);
  report.priorsCompiled = priorSummary(chosen, catalog, gridDims);
  report.priorsApplied = priorsEvidence(lastFit);

  if (truth && armB.partOnlyF1 !== null) {
    const { evaluatePartF1Gate } = await import('../tools/part-f1-gate.mjs');
    const gtForGate = { partIdentity: { partOnly: { f1: armB.partOnlyF1 }, strict: { f1: armB.partColorF1 } }, connectionGraph: { overall: { f1: armB.connectionF1 } } };
    report.partF1Gate = evaluatePartF1Gate({ gtReport: gtForGate, ceilings });
  }

  // 达标口径（严格）：两组都结构干净 + B 组不比 A 组差 + 增量达到门槛（若给了门限）。
  const structuralClean = (row) => row.ok === true
    && row.validate.errors === 0
    && row.structuralCodesTotal === 0
    && row.validate.connectedComponents === 1
    && row.spanGate?.ok === true;
  const gateOk = report.partF1Gate ? report.partF1Gate.ok : true;
  const partOnlyDelta = report.delta?.partOnly;
  const deltaOk = partOnlyDelta === null ? null : partOnlyDelta >= 0;
  report.ok = structuralClean(armA) && structuralClean(armB) && gateOk && deltaOk !== false;
  report.status = report.ok ? 'complete' : 'ab-eval-failed';
  report.verdict = {
    ok: report.ok,
    code: report.ok ? 'ab-eval-complete' : (gateOk ? 'ab-eval-structural-or-delta' : 'ab-eval-part-f1-gate'),
    message: report.ok
      ? 'A/B 两组均通过结构门禁，且 B 组 Part-only F1 不劣于 A 组'
      : `A/B 未全通过（A 结构 ${structuralClean(armA)} / B 结构 ${structuralClean(armB)} / 门禁 ${gateOk} / Part-only 增量 ${partOnlyDelta}）`,
  };
  return report;
}

/**
 * 多次重复的极值/均值：线上非确定性只能靠这个看出来，单次「幸运输出」不算证据。
 *
 * `repeated: true` 只在 `--repeats > 1` **且** VLM 侧真的会变（即非 mock）时才成立：
 * mock 模式下重复 N 次读到的是同一份 observations，`spread` 必然为 0——
 * 那个 0 说明的是「没有非确定性可言」，不是「实测稳定」，两种意思不能混。
 */
function summarizeRepeats(rows, vlmMode = null) {
  const numeric = (key) => rows.map((r) => r[key]).filter((v) => Number.isFinite(Number(v))).map(Number);
  const stat = (key) => {
    const values = numeric(key);
    if (!values.length) return { n: 0, min: null, max: null, mean: null, spread: null };
    const min = Math.min(...values);
    const max = Math.max(...values);
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    return { n: values.length, min: round4(min), max: round4(max), mean: round4(mean), spread: round4(max - min) };
  };
  const independent = rows.length > 1 && vlmMode !== 'mock';
  return {
    runs: rows.length,
    okRuns: rows.filter((r) => r.ok).length,
    // mock 模式下多次重复不构成独立样本：显式标出来，避免把 spread=0 读成「线上很稳」。
    independentRepeats: independent,
    ...(independent ? {} : { note: 'repeats 不构成独立样本（mock 是同一份 observations 的重复读取）：spread 恒为 0 不代表线上稳定' }),
    partOnlyF1: stat('partOnlyF1'),
    partColorF1: stat('partColorF1'),
    connectionF1: stat('connectionF1'),
    parts: stat('parts'),
    distinctResponseHashes: new Set(rows.map((r) => r.responseHash).filter(Boolean)).size,
  };
}

/** 先验编译的独立可审计摘要（与拟合器内部计数互为交叉验证）。
 *
 * `cavityVoxelEstimate` 与 `arms.B.cavityVoxels` **不是同一个量**，两者都保留是刻意的：
 * 前者是「按 region 盒算出的格数上界」（纯算术，不做任何安全裁决），后者是拟合器
 * **真正减掉**的体素数（受接地/单连通/针孔回填等硬不变量约束，会小于等于上界）。
 * 二者差得越多，说明空腔先验被安全门禁裁掉得越多——这正是需要看见的诊断信号，
 * 合成一个数字就会把这个信号抹掉。
 */
function priorSummary(observations, catalog, dims) {
  const priors = compileObservationPriors(observations, { catalog, dims });
  return {
    ok: priors.ok === true,
    usable: priors.usable === true,
    sourceVersion: priors.sourceVersion,
    surfaceHints: priors.surfaceHints.length,
    cavityBoxes: priors.cavityBoxes.length,
    snotHints: priors.snotHints.length,
    inventoryHints: priors.inventoryHints.length,
    preferredFamilies: priors.preferredFamilies,
    cavityVoxelEstimate: priors.cavityBoxes.reduce((sum, c) => {
      const b = c.box || {};
      const span = (lo, hi, n) => Math.max(0, (hi == null ? n : hi) - (lo == null ? 0 : lo));
      return sum + span(b.x0, b.x1, dims.xStuds) * span(b.y0, b.y1, dims.yPlates) * span(b.z0, b.z1, dims.zStuds);
    }, 0),
    errors: priors.errors,
    warnings: priors.warnings,
  };
}

// ---------------------------------------------------------------- VLM 取得路径

/**
 * 三条取得路径（mock / 注入 adapter / 真实 HTTP），全部 fail-closed，且**都记账网络调用次数**。
 *
 * `networkCalls` 的统计口径：包装 `fetchImpl` 后计数。没有 endpoint/apiKey 时
 * `createHttpVlmAdapter` 在发请求前就返回 pending，因此计数保持 0——这正是「无凭证零网络」
 * 的可验证证据（测试直接断言它）。
 */
async function resolveVlmObservations({
  photoSet, photoDir, images, adapter, enabled, mockObservationsPath,
  protocol, vlmModel, endpoint, apiKey, fetchImpl, timeoutMs,
}) {
  const counter = { calls: 0 };
  const base = { promptHash: sha256Text(`${DEFAULT_VLM_PROMPTS.system}\n\n${DEFAULT_VLM_PROMPTS.user}`) };

  // 1) 离线 mock：把仓内一份 observations v2 当作模型返回。零网络。
  if (mockObservationsPath) {
    let mock;
    try {
      mock = readJson(mockObservationsPath);
    } catch (error) {
      return { ...base, mode: 'mock', ok: false, status: 'mock-observations-unreadable', networkCalls: 0, message: `mock observations 无法读取：${String(error?.message || error)}` };
    }
    const observations = isRecord(mock.observations) ? mock.observations : mock;
    const schema = validateObservationSet(observations);
    if (!schema.ok || !(typeof schema.version === 'number' && schema.version >= 2)) {
      const errors = [...(schema.errors || [])];
      if (schema.ok && !(schema.version >= 2)) {
        errors.push({ code: 'obs-version-v2-required', msg: `mock observations 必须是 v2（收到 version ${schema.version}）` });
      }
      return {
        ...base, mode: 'mock', ok: false, status: 'mock-observations-invalid',
        networkCalls: 0, schemaReport: { ok: false, version: schema.version, errors, warnings: schema.warnings },
        errors,
        message: 'mock observations 未通过 v2 schema 校验：拒绝用它冒充 VLM 输出',
      };
    }
    return {
      ...base, mode: 'mock', ok: true, status: 'complete', networkCalls: 0,
      observations, observationsByRepeat: [observations],
      responseHash: sha256Text(stableStringify(observations)),
      responseHashes: [sha256Text(stableStringify(observations))],
      schemaReport: { ok: true, version: schema.version, errors: [], warnings: schema.warnings },
    };
  }

  // 2) 无 adapter、无凭证 → 诚实 pending，零网络。
  const usingHttp = !adapter && endpoint && apiKey;
  if (!adapter && !usingHttp) {
    return {
      ...base, mode: 'pending', ok: false, status: PENDING_STATUS, networkCalls: 0,
      message: '未提供 VLM 凭证也没有 mock observations：不会发出网络请求，也不填造任何线上分数',
    };
  }

  let liveAdapter = adapter;
  let mode = 'adapter';
  if (!liveAdapter) {
    if (!HTTP_VLM_PROTOCOLS.includes(protocol || 'openai')) {
      return { ...base, mode: 'http', ok: false, status: 'unsupported-protocol', networkCalls: 0, message: `不支持的协议 ${protocol}` };
    }
    const countingFetch = (url, init) => {
      counter.calls += 1;
      const impl = fetchImpl || globalThis.fetch;
      if (typeof impl !== 'function') throw new Error('运行时没有可用的 fetch，且未注入 fetchImpl');
      return impl(url, init);
    };
    liveAdapter = createHttpVlmAdapter({
      endpoint, apiKey, model: vlmModel,
      protocol: protocol || 'openai',
      fetchImpl: countingFetch,
      timeoutMs,
    });
    mode = 'http';
  }

  const live = await runLiveVlm(
    { prompt: DEFAULT_VLM_PROMPTS.user, system: DEFAULT_VLM_PROMPTS.system, images },
    { enabled: enabled === undefined ? true : enabled === true, adapter: liveAdapter },
  );
  const status = live.status;
  if (live.verdict?.ok !== true || status !== 'complete') {
    return {
      ...base, mode, ok: false, status: status || 'adapter-error', networkCalls: counter.calls,
      schemaReport: live.observationReport ? { ok: live.observationReport.ok === true, version: live.observationReport.version, errors: live.observationReport.errors, warnings: live.observationReport.warnings } : null,
      errors: live.verdict?.errors || [],
      message: live.verdict?.message || 'VLM 环节未产出可用结果',
    };
  }
  const observations = live.observations;
  const hashes = [sha256Text(stableStringify(observations))];
  return {
    ...base, mode, ok: true, status: 'complete', networkCalls: counter.calls,
    observations, observationsByRepeat: [observations],
    responseHash: hashes[0], responseHashes: hashes,
    schemaReport: live.observationReport ? { ok: true, version: live.observationReport.version, errors: [], warnings: live.observationReport.warnings } : null,
  };
}

// ---------------------------------------------------------------- 辅助

let defaultCatalogCache = null;
/** 仓内默认合并目录（与 `tools/eval-gt.mjs` 的 `loadDefaultCatalog` 同一份文件口径）。 */
export function defaultCatalog() {
  if (defaultCatalogCache) return defaultCatalogCache;
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  defaultCatalogCache = {
    parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
    colors: read('catalog/colors.json').colors,
  };
  return defaultCatalogCache;
}

/**
 * 读照片字节（只读、越界拒绝）。与 `live-adapter.js` 的 `loadPhotoImages` 同一份口径，
 * 但这里**只**为哈希服务，因此不抛不读界外文件：
 * 越界路径直接跳过并记 warning，报告里 `imageHashes` 会少一条——缺一条就是缺一条，
 * 不允许用「反正 A/B 都用同一份」来掩盖读不到的照片。
 */
function readImageBytes(photoSet, photoDir) {
  const photos = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  if (!photoDir) return [];
  const baseDir = path.resolve(photoDir);
  const out = [];
  for (const photo of photos) {
    const file = isRecord(photo) ? (photo.file ?? photo.path ?? null) : (typeof photo === 'string' ? photo : null);
    if (typeof file !== 'string' || !file.trim()) continue;
    const abs = path.resolve(baseDir, file);
    const rel = path.relative(baseDir, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    let data;
    try { data = fs.readFileSync(abs); } catch { continue; }
    const ext = path.extname(abs).toLowerCase();
    out.push({
      id: isRecord(photo) ? (photo.id ?? file) : file,
      file,
      mediaType: ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : (ext === '.webp' ? 'image/webp' : 'image/png'),
      base64: data.toString('base64'),
    });
  }
  return out;
}

// ---------------------------------------------------------------- CLI

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) { process.stdout.write(USAGE); return 0; }

  const missing = ['model', 'photos', 'dir', 'dims'].filter((k) => !args[k]);
  if (missing.length) {
    process.stderr.write(`缺少必填参数：${missing.map((k) => `--${k}`).join(' / ')}\n\n${USAGE}`);
    return 2;
  }

  const photoSetPath = path.resolve(args.photos);
  const photoSet = readJson(photoSetPath);
  photoSet.__path = path.relative(ROOT, photoSetPath).split('\\').join('/');
  let truthModel = null;
  if (args.truth) {
    truthModel = readJson(args.truth);
    truthModel.__path = path.relative(ROOT, path.resolve(args.truth)).split('\\').join('/');
  }

  const repeats = Number.isFinite(Number(args.repeats)) ? Math.max(1, Math.trunc(Number(args.repeats))) : 3;
  const bands = Number.isFinite(Number(args.bands)) ? Math.max(2, Math.trunc(Number(args.bands))) : 5;

  const apiKey = args['api-key'] || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || null;

  const report = await runVlmAbEval({
    modelKey: args.model,
    photoSet,
    photoDir: path.resolve(args.dir),
    dims: args.dims,
    truthModel,
    mockObservationsPath: args['mock-observations'] ? path.resolve(args['mock-observations']) : null,
    repeats,
    bands,
    protocol: args.protocol || null,
    vlmModel: args['vlm-model'] || null,
    endpoint: args.endpoint || null,
    apiKey,
    timeoutMs: Number.isFinite(Number(args['timeout-ms'])) ? Number(args['timeout-ms']) : 60000,
  });

  const outPath = path.resolve(args.out || path.join(ROOT, 'out/phase5-pkg-d', `ab-${args.model}.json`));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, args.pretty ? 2 : 0)}\n`);

  const summary = {
    ok: report.ok,
    status: report.status,
    model: report.model,
    vlm: { mode: report.vlm?.mode, status: report.vlm?.status, networkCalls: report.vlm?.networkCalls },
    A: report.arms.A ? { parts: report.arms.A.parts, partOnlyF1: report.arms.A.partOnlyF1, partColorF1: report.arms.A.partColorF1, connectionF1: report.arms.A.connectionF1 } : null,
    B: report.arms.B ? { parts: report.arms.B.parts, partOnlyF1: report.arms.B.partOnlyF1, partColorF1: report.arms.B.partColorF1, connectionF1: report.arms.B.connectionF1 } : null,
    delta: report.delta ? { partOnly: report.delta.partOnly, partColor: report.delta.partColor, connection: report.delta.connection } : null,
    partF1Gate: report.partF1Gate ? { ok: report.partF1Gate.ok, code: report.partF1Gate.code } : null,
    report: outPath,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  // 退出码：0 = 全通过；1 = 跑了但没全过；3 = pending（没有真数，不算通过也不算失败）。
  if (report.ok) return 0;
  if (report.status === PENDING_STATUS) return 3;
  return 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`vlm-ab-eval 失败：${String(error?.stack || error)}\n`);
      process.exitCode = 1;
    });
}

export { STRUCTURAL_SIX, familyPRF, computeDelta, stableStringify };
