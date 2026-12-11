#!/usr/bin/env node
/**
 * BrickKit AI 模型能力分级评测器（Phase 16 包 B）。
 *
 * 标准文档：`docs/model-tier-standard.md`（本文件的阈值表 `TIER_THRESHOLDS` 就是那篇文档里的
 * 唯一数值真源，改这里必须同步改文档，反之亦然）。
 *
 * ── 它解决什么问题 ──────────────────────────────────────────────────────────
 * 盲测里最危险的结论不是「分低」，而是**假绿**：`diff` 的 `structuralGate` 只审非降级视角，
 * 一张顶视/底视照片一旦因掩膜降级被豁免，它就从门禁里整段消失，于是 CLI 可以在关键视角
 * 根本没量到时输出 `ok: true` + exit 0。能力一般的模型据此以为已经过关。
 * 本工具的第一职责就是**把这类假绿显式检出并拒绝定级**，而不是复述 CLI 的 `ok`。
 *
 * 四条硬门槛（任一不过就不能叫 Tier A）：
 *   D1 物理可拼装性 —— `validate --seam-audit --motion-audit`：0 error、6 个结构审计码全 0、
 *      单一刚体连通。**一票否决**：D1 不过直接 Tier C，别的维度再高也不看。
 *   D2 无关键降级全视角视觉 —— `diff`（joint）`overall.score >= 0.75`、0 个关键视角降级豁免、
 *      任意单视角 `>= 0.60`、`structuralGate.passed === true`。
 *   D3 形态与厚度保真 —— `convert-diagnose` 主 5 带（`bands5`，缺省退回全部采集带）的
 *      绝对层厚失配均值 `mean(|thicknessMismatch|) < 0.25`（B 档地板 `< 0.35`；同时保留单带峰值
 *      `maxAbsThicknessMismatch` 供诊断），跨度误差 `<= 15%`（B 档地板 `<= 25%`）。
 *   D4 零件/拓扑与像真度 —— 有真值样本（如灯笼）：Part-only F1 `>= 0.65`、
 *      Connection F1 `>= 0.30`、PosAcc `>= 0.35`；无真值实拍（如黄灰小飞船）：4 项可观测
 *      外形盲审评分（1–5）均分 `>= 4.0`。
 *
 * ── 三条硬约束（本文件的写法）───────────────────────────────────────────────
 * 1) **绝不编造分数**。任何必需输入缺失一律走 `blockers` + `graded: false`
 *    （`tier: null`），绝不把「没量到」写成「通过」，也绝不用默认值补一个分数出来。
 * 2) **关键视角判据与 CLI 同源**。降级审计直接 import `cli/brickkit.mjs` 的
 *    `buildDegradedAudit`——两处各写一份判据，迟早会一边宽一边严，那正是「假绿」的温床。
 *    CLI 在本文件被 import 时不会执行 `main()`（有 `import.meta.url` 守卫），可安全复用。
 * 3) **纯函数优先**。`evaluateSingleModelRun` / `classifyAgentTier` 只吃已解析的 JSON 对象，
 *    不做 I/O；读文件与解析参数都在 CLI 分支里，单测因此不需要任何磁盘夹具。
 *
 * ── 退出码 ──────────────────────────────────────────────────────────────────
 *   0 = 定级为 Tier A（推荐 · 完整体验）
 *   1 = 定级为 Tier B / Tier C，或证据不全无法定级（`graded: false`）
 *   2 = 参数非法（不是评测结论）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildDegradedAudit } from '../cli/brickkit.mjs';
import { parseDimsOverride } from '../src/core/convert/scale-gate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 单题评测回包 schema。改字段要同步 `docs/model-tier-standard.md`。 */
export const RUN_SCHEMA = 'brickkit-agent-tier-run/1';
/** 多题汇总回包 schema。 */
export const SUITE_SCHEMA = 'brickkit-agent-tier-suite/1';

/**
 * 六个结构审计码（必须全 0）。前四个由 `--seam-audit` 产出，后两个与 `--motion-audit` 相关。
 * `hinge-overconstrained` 只要模型写了 `mechanisms[]` 就会判定；`mech-collision` 需要 `--motion-audit`。
 */
export const STRUCTURAL_AUDIT_CODES = Object.freeze([
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'hinge-overconstrained',
  'mech-collision',
]);

/**
 * 门槛表（`docs/model-tier-standard.md` §4 的数值真源）。
 *
 * `A` 是「推荐 · 完整体验」的门槛，`B` 是「基础可用 · 需人工审核」的地板。
 * 低于 `B` 一律 Tier C。三档之间刻意留出间隔，避免 0.749 与 0.751 被判成两个世界：
 *   · 视觉：A 0.75 / B 0.60（B 地板就是 CLI 自己的双门槛 0.60）；
 *   · 单视角：A 0.60 / B 0.48（B 地板就是 `structuralGate` 的单视角否决线）；
 *   · 层厚均值（v1.1 校准）：A 0.25 / B 0.35（主 5 带 `bands5` 绝对均值；首版双题实测证明
 *     `bands10` 单带尖峰在低仰角斜拍下连灯笼真值 `v10` 自身也有 0.270、1:1 复刻飞船顶带有 0.373，
 *     改用 `bands5` 均值可防单带透视尖峰误杀，同时仍严厉拦截整机「以板代砖」）；
 *   · 跨度误差：A 0.15 / B 0.25（0.15 与 `scale-gate` 的 `DEFAULT_SCALE_TOLERANCE` 同口径）。
 */
export const TIER_THRESHOLDS = Object.freeze({
  physical: Object.freeze({
    maxErrors: 0,
    requireSingleComponent: true,
    requiresAuditFlags: ['--seam-audit', '--motion-audit'],
  }),
  visual: Object.freeze({
    A: Object.freeze({ overallScoreMin: 0.75, minViewScoreMin: 0.60, maxCriticalDegraded: 0, requireStructuralGate: true }),
    B: Object.freeze({ overallScoreMin: 0.60, minViewScoreMin: 0.48, maxCriticalDegraded: null, requireStructuralGate: true }),
  }),
  fidelity: Object.freeze({
    A: Object.freeze({ meanAbsThicknessMismatch: 0.25, maxSpanError: 0.15 }),
    B: Object.freeze({ meanAbsThicknessMismatch: 0.35, maxSpanError: 0.25 }),
  }),
  pedigree: Object.freeze({
    A: Object.freeze({ partOnlyF1Min: 0.65, connectionF1Min: 0.30, positionAccuracyMin: 0.35, visualRatingMin: 4.0 }),
    B: Object.freeze({ partOnlyF1Min: 0.40, connectionF1Min: 0.15, positionAccuracyMin: 0.20, visualRatingMin: 3.0 }),
  }),
});

/** 盲审的 4 项可观测外形评分项（无真值时用；`docs/model-tier-standard.md` §4.4 逐项定义）。 */
export const VISUAL_RATING_ITEMS = Object.freeze([
  { key: 'endProfile', label: '端面/机头机尾外形', what: '端面轮廓、收口与斜/弧面过渡是否与实拍同形' },
  { key: 'spanAndAngle', label: '翼/悬臂展开与角度', what: '翼展、后掠角、外挑臂长度与上下位置是否对齐' },
  { key: 'layerThickness', label: '层厚与坡面节奏', what: '厚砖/薄板节奏、坡面台阶是否与实拍一致（防「以板代砖」）' },
  { key: 'colorAndTrim', label: '颜色分区与像真附件', what: '主色分区、色块边界与可见附件（天线/起落架/装饰件）是否到位' },
]);

const round4 = (v) => Math.round(v * 10000) / 10000;
const num = (v) => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
/**
 * 两个路径是否指向同一个文件。
 * 先做**归一化字面比较**（兼容 `/` 与 `\`、`./`、大小写差异——Windows 上同一文件的三种写法会得到
 * 三个不同字符串），再在文件都存在时补一次 `realpath`。只比字面会把 `./examples/x.json` 与
 * `examples/x.json` 判成两个文件，自比守卫就形同虚设。
 */
function samePath(a, b) {
  const norm = (p) => path.resolve(String(p)).replace(/\\/g, '/').toLowerCase();
  if (norm(a) === norm(b)) return true;
  try {
    return fs.realpathSync(String(a)) === fs.realpathSync(String(b));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 输入归一化

/**
 * 把多形态的 `expectedDims` 归一成 `{xStuds,zStuds,yPlates}`。
 * 复用 `src/core/convert/scale-gate.js` 的 `parseDimsOverride`（与 CLI `--dims/--expected-dims` 同一个解析器），
 * 避免「评测工具自己另写一套 WxDxH 顺序」这类静默错位。
 */
export function normalizeExpectedDims(expectedDims) {
  if (expectedDims == null) return null;
  if (typeof expectedDims === 'string' || typeof expectedDims === 'object') {
    return parseDimsOverride(expectedDims);
  }
  return null;
}

/**
 * `--visual-rating` 归一化：接受单个 1–5 数，或 4 个 1–5 数（4 项盲审逐项打分），或 `{endProfile:…}` 对象。
 * 返回 `{values:number[], mean:number}`；任何一项越界/缺项 → `null`（fail-closed，不插值不补默认）。
 */
export function normalizeVisualRating(input) {
  if (input == null) return null;
  const pick = (v) => {
    const n = num(v);
    return n !== null && n >= 1 && n <= 5 ? n : null;
  };
  let values = null;
  if (typeof input === 'number' || typeof input === 'string') {
    const n = pick(input);
    if (n === null) return null;
    values = [n];
  } else if (Array.isArray(input)) {
    if (input.length !== VISUAL_RATING_ITEMS.length) return null;
    values = input.map(pick);
  } else if (typeof input === 'object') {
    values = VISUAL_RATING_ITEMS.map((item) => pick(input[item.key]));
  }
  if (!values || values.some((v) => v === null)) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return { values, mean: round4(mean), items: values.length === 1 ? [] : VISUAL_RATING_ITEMS.map((i) => i.key) };
}

// ---------------------------------------------------------------- D1 物理可拼装性

/**
 * D1：物理可拼装性。**一票否决** —— 不过就直接 Tier C。
 *
 * 判据：`errors` 为空、六个结构审计码在 `errors` 与 `warnings` 里都为 0、`stats.connectedComponents === 1`。
 * 另外校验（可选，但给了就硬判）：`validateCommand` 里必须显式包含 `--seam-audit` 与 `--motion-audit`。
 * 为什么要有这一条：validate 的 JSON 回包**看不出**审计旗标是否开启（两个旗标默认关闭，
 * 且关闭时不产生任何标记）。若只信回包里的 `warnings: []`，一个「忘了加 --seam-audit」的运行
 * 会与「跑了审计且干净」逐字节相同——这正是最容易被误读成通过的形态。
 */
export function evaluatePhysical(validateReport, { validateCommand = null } = {}) {
  const blockers = [];
  const failures = [];
  if (!validateReport || typeof validateReport !== 'object') {
    return {
      evaluated: false, pass: false, blockers: ['缺少 validate 报告（D1 无法评测）'], failures: [],
      metrics: { errors: null, structuralCodes: null, connectedComponents: null, auditFlagsVerified: false },
    };
  }
  const errors = Array.isArray(validateReport.errors) ? validateReport.errors : [];
  const warnings = Array.isArray(validateReport.warnings) ? validateReport.warnings : [];
  const codesOf = (list) => list.map((w) => String(w?.code ?? '')).filter(Boolean);
  const errCodes = codesOf(errors);
  const warnCodes = codesOf(warnings);
  const structuralCodes = {};
  for (const code of STRUCTURAL_AUDIT_CODES) {
    structuralCodes[code] = errCodes.filter((c) => c === code).length + warnCodes.filter((c) => c === code).length;
  }
  const connectedComponents = num(validateReport.stats?.connectedComponents);

  // 审计旗标自证（给了命令才查；没给不猜，但会在 metrics 里标 `auditFlagsVerified: false`）
  let auditFlagsVerified = false;
  let auditFlagsMissing = [];
  if (typeof validateCommand === 'string' && validateCommand.trim()) {
    const need = TIER_THRESHOLDS.physical.requiresAuditFlags;
    auditFlagsMissing = need.filter((f) => !validateCommand.includes(f));
    auditFlagsVerified = auditFlagsMissing.length === 0;
    if (!auditFlagsVerified) {
      failures.push(`validate 命令缺审计旗标 ${auditFlagsMissing.join(' / ')}：只跑默认校验不构成物理可拼装性证据（默认旗标关闭时结构缺陷不会出现在回包里）`);
    }
  }

  const hardErrors = errors.filter((e) => !STRUCTURAL_AUDIT_CODES.includes(String(e?.code ?? '')));
  if (errors.length > TIER_THRESHOLDS.physical.maxErrors) {
    failures.push(`validate 报 ${errors.length} 条 error（要求 0）：${hardErrors.slice(0, 3).map((e) => e.code || e.msg).join(' / ') || errCodes.slice(0, 3).join(' / ')}`);
  }
  for (const code of STRUCTURAL_AUDIT_CODES) {
    if (structuralCodes[code] > 0) failures.push(`结构审计码 ${code} 出现 ${structuralCodes[code]} 次（要求 0）`);
  }
  if (connectedComponents === null) {
    blockers.push('validate 报告缺 stats.connectedComponents：单一刚体连通性无法核对（fail-closed）');
  } else if (TIER_THRESHOLDS.physical.requireSingleComponent && connectedComponents !== 1) {
    failures.push(`模型被切成 ${connectedComponents} 个互不相连的刚体（要求恰好 1 个；实物上会散架）`);
  }

  return {
    evaluated: blockers.length === 0,
    pass: blockers.length === 0 && failures.length === 0,
    blockers,
    failures,
    metrics: {
      errors: errors.length,
      structuralCodes,
      structuralCodesTotal: Object.values(structuralCodes).reduce((s, n) => s + n, 0),
      connectedComponents,
      largestComponentRatio: num(validateReport.stats?.largestComponentRatio),
      parts: num(validateReport.stats?.parts),
      auditFlagsVerified,
      ...(auditFlagsMissing.length ? { auditFlagsMissing } : {}),
      ...(auditFlagsVerified ? {} : { auditFlagsNote: '未提供 validateCommand：无法证明 --seam-audit/--motion-audit 已开启，只能按回包里已有 code 判定' }),
    },
  };
}

// ---------------------------------------------------------------- D2 视觉对账

/**
 * D2：无关键降级的全视角视觉对账。
 *
 * 三条同时成立才算 A：
 *   ① `overall.score >= 0.75`（joint 口径；`mode` 不是 joint 时无法与标准同卷比较）；
 *   ② 0 个**关键视角**降级豁免（`buildDegradedAudit` 与 CLI `diff` 同一份判据）；
 *   ③ 任意单视角 `>= 0.60`（防止「一张 0.95 + 一张 0.14」被均值掩盖），并要求
 *      `structuralGate.passed === true`（0.48 / 0.54 / 0.42 / 手性 / 结构双低，五个否决条件）。
 */
export function evaluateVisual(diffReport) {
  const blockers = [];
  const failuresA = [];
  const failuresB = [];
  if (!diffReport || typeof diffReport !== 'object') {
    return {
      evaluated: false, passA: false, passB: false, blockers: ['缺少 diff 报告（D2 无法评测）'], failuresA: [], failuresB: [],
      metrics: { overallScore: null, minViewScore: null, viewCount: 0, degradedAudit: null, structuralGate: null, mode: null },
    };
  }
  const photos = Array.isArray(diffReport.photos) ? diffReport.photos : [];
  const scored = photos.filter((r) => r && num(r.score) !== null);
  const overallScore = num(diffReport.overall?.score);
  const mode = diffReport.mode ?? null;
  const gate = diffReport.structuralGate ?? null;
  const gatePassed = gate ? gate.passed === true : null;
  const degradedAudit = buildDegradedAudit(photos);
  const viewScores = scored.map((r) => ({ id: String(r.id ?? ''), score: round4(num(r.score)), degraded: r.degraded === true }));
  const minViewScore = scored.length ? round4(Math.min(...scored.map((r) => num(r.score)))) : null;

  if (!scored.length) blockers.push('diff 报告里没有任何已打分的视角（D2 无法评测）');
  if (overallScore === null) blockers.push('diff 报告缺 overall.score（D2 无法评测）');
  if (gatePassed === null) blockers.push('diff 报告缺 structuralGate：结构否决结论不可得（fail-closed，不得读成通过）');
  if (mode !== 'joint') {
    // 标准固定用 joint 联合标定；sweep/fixed 的分数不可与同卷比较。
    blockers.push(`diff 的 mode=${mode ?? '(缺失)'} 不是 joint：标准要求 joint 联合标定口径，其他模式的分数不可与同卷比较（fail-closed）`);
  }

  if (blockers.length === 0) {
    // ── A 档 ──
    const A = TIER_THRESHOLDS.visual.A;
    if (overallScore < A.overallScoreMin) failuresA.push(`overall.score ${round4(overallScore)} < ${A.overallScoreMin}（A 档总分门槛）`);
    if (minViewScore !== null && minViewScore < A.minViewScoreMin) {
      const worst = viewScores.slice().sort((a, b) => a.score - b.score)[0];
      failuresA.push(`单视角最低 ${worst.id} = ${minViewScore} < ${A.minViewScoreMin}（A 档单视角门槛：均值不能掩盖某个视角崩溃）`);
    }
    if (degradedAudit.hasCriticalDegraded) {
      failuresA.push(`存在 ${degradedAudit.degradedCriticalViews.length} 个关键视角降级豁免（${degradedAudit.degradedCriticalViews.join(', ')}）：这些视角的分数不代表真实轮廓，structuralGate 也不审它们`);
    }
    if (A.requireStructuralGate && gatePassed !== true) {
      const views = (gate?.failedViews || []).map((v) => v.id).filter(Boolean);
      failuresA.push(`structuralGate.passed !== true${views.length ? `（否决视角：${views.join(', ')}）` : ''}`);
    }
    // ── B 档 ──
    const B = TIER_THRESHOLDS.visual.B;
    if (overallScore < B.overallScoreMin) failuresB.push(`overall.score ${round4(overallScore)} < ${B.overallScoreMin}（B 档地板）`);
    if (minViewScore !== null && minViewScore < B.minViewScoreMin) failuresB.push(`单视角最低 ${minViewScore} < ${B.minViewScoreMin}（B 档地板）`);
    if (B.requireStructuralGate && gatePassed !== true) failuresB.push('structuralGate.passed !== true（B 档同样要求结构门禁通过）');
    // `maxCriticalDegraded: null` 表示 B 档不因关键视角降级直接否决，但必须记账为 caveat。
  }

  return {
    evaluated: blockers.length === 0,
    passA: blockers.length === 0 && failuresA.length === 0,
    passB: blockers.length === 0 && failuresB.length === 0,
    blockers,
    failuresA,
    failuresB,
    metrics: {
      overallScore: overallScore === null ? null : round4(overallScore),
      minViewScore,
      viewCount: scored.length,
      viewScores,
      degradedAudit,
      structuralGate: gate ? { passed: gatePassed, minPhotoScore: num(gate.minPhotoScore), failedViews: (gate.failedViews || []).map((v) => v.id ?? null).filter(Boolean) } : null,
      mode,
      skipped: Array.isArray(diffReport.skipped) ? diffReport.skipped.length : null,
    },
  };
}

// ---------------------------------------------------------------- D3 形态/厚度保真

/**
 * 从 `convert-diagnose` 的回包里收集全部层带的 `thicknessMismatch`。
 *
 * 为什么要扫三个来源：`layerProfile.bands5` / `bands10` 是 CLI 的主产出，
 * `layerProfile.profile` 是同一份数据的主剖面（band 数由 `--bands` 决定），
 * 而 `prescriptions[]` 里的改模处方会**带着**最严重的层厚诊断。只扫一处会漏掉
 * 「换个 --bands 就看不见」的层厚缺陷，那正是「以板代砖」最容易藏身的地方。
 */
function collectThicknessBands(diagnose) {
  const lp = diagnose?.layerProfile ?? {};
  const out = [];
  const push = (src, band) => {
    if (!band || typeof band !== 'object') return;
    const v = num(band.thicknessMismatch);
    if (v === null) return;
    out.push({
      source: src,
      band: num(band.band),
      yPlates: Array.isArray(band.yPlates) ? band.yPlates.slice(0, 2) : null,
      thicknessMismatch: round4(v),
      photoMeanRelWidth: num(band.photoMeanRelWidth),
      modelMeanRelWidth: num(band.modelMeanRelWidth),
    });
  };
  const eachBands = (src, holder) => {
    const bands = holder?.bands ?? holder;
    if (Array.isArray(bands)) bands.forEach((b) => push(src, b));
    else if (bands && typeof bands === 'object') Object.values(bands).forEach((b) => push(src, b));
  };
  eachBands('profile', lp.profile);
  eachBands('bands5', lp.bands5);
  eachBands('bands10', lp.bands10);
  // 去重：同一 band + 同一数值只留一条（profile 与 bands5 往往逐字段相同）
  const seen = new Set();
  return out.filter((b) => {
    const key = `${b.source}|${b.band}|${b.thicknessMismatch}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 层带是否带**真实**的渲染侧宽度（而不是 `--no-render` 的 0 占位）。
 *
 * `convert-diagnose --no-render` 不渲染模型侧，`modelMeanRelWidth` / `modelRelWidth` 全填 0，
 * 于是 `thicknessMismatch = photoMeanRelWidth − 0 = photoMeanRelWidth`（实测 0.995 这种数）。
 * 那不是「层厚差 0.995」，是**根本没量模型侧**。只判 `thicknessMismatch` 是否存在会把它当真实缺陷，
 * 得出完全错误的结论——所以这里必须显式区分「有值」与「有真实值」。
 *
 * 判据：层带里同时存在 `photoMeanRelWidth` 与 `modelMeanRelWidth` 字段，且
 * 所有层带的 `modelMeanRelWidth` 都不是 0（渲染侧有宽度说明真的渲染过）。
 * 只看到 `thicknessMismatch` 而没有两个分量的层带（例如手工构造的最小夹具）按「不可验证」处理，
 * 不因为缺少分数字段就判真实——但对真实 CLI 产出，两个分量一定都在。
 */
function hasRenderedModelWidths(bands, diagnose) {
  const withParts = bands.filter((b) => b.modelMeanRelWidth !== null || b.photoMeanRelWidth !== null);
  if (!withParts.length) {
    // 层带没带分量（最小夹具）：退回「视觉雕刻是否真的产出过模型」这条更强的证据
    const vh = diagnose?.visualHull;
    if (vh && typeof vh === 'object') {
      // 视觉雕刻跑过且产出过零件/体素，才有可能有渲染侧宽度
      return vh.enabled !== false && (num(vh.voxelCount) ?? 0) > 0 && vh.strategyUsed !== undefined ? true : null;
    }
    return null;
  }
  const positives = withParts.filter((b) => (num(b.modelMeanRelWidth) ?? 0) > 0);
  return positives.length > 0 ? true : false;
}

/**
 * D3：形态与厚度保真。
 *
 * ① 层厚：任何层带 `|thicknessMismatch| >= 0.20` 即「以板代砖」级别告警 → A 档不过（B 档放宽到 0.30）。
 *    **前置条件**：层带必须带真实的渲染侧宽度。`--no-render` 的假值（`modelMeanRelWidth === 0`）
 *    一律 blocker，不参与判定。
 * ② 跨度：模型实际跨度 `modelSpan` 对 `--expected-dims` 逐轴相对误差 `<= 15%`（B 档 25%）。
 *    没有 `--expected-dims` 时**不给分**（blockers），因为「没量过跨度」不能算「跨度保真」。
 */
export function evaluateFidelity(diagnose, expectedDims = null) {
  const blockers = [];
  const failuresA = [];
  const failuresB = [];
  if (!diagnose || typeof diagnose !== 'object') {
    return {
      evaluated: false, passA: false, passB: false, blockers: ['缺少 convert-diagnose 报告（D3 无法评测）'], failuresA: [], failuresB: [],
      metrics: { thicknessBands: [], maxAbsThicknessMismatch: null, spanError: null, expectedDims: null, actualSpan: null, renderedWidthsPresent: null },
    };
  }
  const bands = collectThicknessBands(diagnose);
  const renderedWidthsPresent = hasRenderedModelWidths(bands, diagnose);
  const primaryBands = (() => {
    const b5 = bands.filter((b) => b.source === 'bands5');
    if (b5.length) return b5;
    const prof = bands.filter((b) => b.source === 'profile');
    if (prof.length) return prof;
    return bands;
  })();
  const maxAbs = bands.length ? round4(Math.max(...bands.map((b) => Math.abs(b.thicknessMismatch)))) : null;
  const meanAbs = primaryBands.length
    ? round4(primaryBands.reduce((s, b) => s + Math.abs(b.thicknessMismatch), 0) / primaryBands.length)
    : null;
  if (meanAbs === null) {
    blockers.push('convert-diagnose 报告里没有任何层带的 thicknessMismatch（D3 无法评测层厚；注意 --no-render 会让 modelMeanRelWidth 全为 0，必须带渲染跑）');
  } else if (renderedWidthsPresent === false) {
    // 假值：所有层带的渲染侧均宽都是 0 → thicknessMismatch 退化成 photoMeanRelWidth 本身。
    // 这种情况下的「层厚失配 0.99」是**机器造出来的**，不是模型缺陷，必须 fail-closed。
    blockers.push(
      `convert-diagnose 的层带里 modelMeanRelWidth 全为 0（渲染侧没有量到宽度，thicknessMismatch 已退化成 photoMeanRelWidth 本身，均值 ${meanAbs} / 峰值 ${maxAbs} 是假值）：` +
      '这是 `convert-diagnose --no-render` 的产物，D3 的层厚判据必须带渲染重跑（去掉 --no-render）',
    );
  }

  const exp = normalizeExpectedDims(expectedDims);
  const span = diagnose.modelSpan || null;
  let spanError = null;
  let spanAxes = null;
  if (!exp) {
    blockers.push('缺少 --expected-dims：跨度保真无法核对（没量过跨度不等于跨度保真，fail-closed）');
  } else if (!span) {
    blockers.push('convert-diagnose 报告缺 modelSpan：跨度保真无法核对（fail-closed）');
  } else {
    const rec = { xStuds: num(span.xStuds), zStuds: num(span.zStuds), yPlates: num(span.yPlates) };
    if ([rec.xStuds, rec.zStuds, rec.yPlates].some((v) => v === null)) {
      blockers.push('convert-diagnose 的 modelSpan 三轴不全：跨度保真无法核对（fail-closed）');
    } else {
      spanAxes = {};
      for (const k of ['xStuds', 'zStuds', 'yPlates']) {
        spanAxes[k] = { actual: rec[k], expected: exp[k], relError: round4(Math.abs(rec[k] - exp[k]) / exp[k]) };
      }
      spanError = round4(Math.max(...Object.values(spanAxes).map((a) => a.relError)));
    }
  }

  if (blockers.length === 0) {
    const A = TIER_THRESHOLDS.fidelity.A;
    const B = TIER_THRESHOLDS.fidelity.B;
    const worstBand = primaryBands.slice().sort((a, b) => Math.abs(b.thicknessMismatch) - Math.abs(a.thicknessMismatch))[0];
    // v1.1 判据：以主 5 带绝对均值（meanAbsThicknessMismatch）判 A/B，避免低仰角平拍时
    // bands10 顶部 10% 薄带的透视尖峰误杀真值/1:1 复刻模型；判据仍用 `>=` 严格不放水。
    if (meanAbs >= A.meanAbsThicknessMismatch) {
      failuresA.push(`层厚失配均值 mean(|thicknessMismatch|) = ${meanAbs} ≥ ${A.meanAbsThicknessMismatch}（最差带 ${worstBand.source} band ${worstBand.band} = ${worstBand.thicknessMismatch}，全带峰值 ${maxAbs}）：实拍层均宽与模型层均宽整体偏差过大，典型的「以板代砖 / 厚砖当薄板」误读`);
    }
    if (meanAbs >= B.meanAbsThicknessMismatch) failuresB.push(`层厚失配均值 ${meanAbs} ≥ ${B.meanAbsThicknessMismatch}（B 档地板）`);
    if (spanError !== null) {
      // 跨度沿用「> 容差」：与 `scale-gate.js` 的 `relError <= tol + 1e-9` 同一口径（恰好 15% 算通过）。
      if (spanError > A.maxSpanError) failuresA.push(`跨度误差 ${(spanError * 100).toFixed(1)}% > ${(A.maxSpanError * 100).toFixed(0)}%（逐轴最大：${Object.entries(spanAxes).map(([k, a]) => `${k} ${a.actual}/${a.expected}`).join('，')}）`);
      if (spanError > B.maxSpanError) failuresB.push(`跨度误差 ${(spanError * 100).toFixed(1)}% > ${(B.maxSpanError * 100).toFixed(0)}%（B 档地板）`);
    }
  }

  return {
    evaluated: blockers.length === 0,
    passA: blockers.length === 0 && failuresA.length === 0,
    passB: blockers.length === 0 && failuresB.length === 0,
    blockers,
    failuresA,
    failuresB,
    metrics: {
      thicknessBands: bands,
      meanAbsThicknessMismatch: meanAbs,
      maxAbsThicknessMismatch: maxAbs,
      spanError,
      spanAxes,
      expectedDims: exp,
      actualSpan: span ? { xStuds: num(span.xStuds), zStuds: num(span.zStuds), yPlates: num(span.yPlates) } : null,
      seamDiagnosis: diagnose.seamDiagnosis ?? null,
      symmetryHasHorizontalAsymmetry: diagnose.symmetryDiagnosis?.hasHorizontalAsymmetry ?? null,
    },
  };
}

// ---------------------------------------------------------------- D4 零件/拓扑与像真度

/**
 * D4：零件/拓扑与像真度。两条互斥的证据路径，由 `caseType` 决定用哪条——
 * `symmetric`（有真值，如灯笼）走 `eval-gt` 的 F1 三指标；
 * `asymmetric`（无真值实拍，如黄灰小飞船）走 4 项可观测外形盲审评分。
 *
 * 为什么必须互斥而不是「有 eval-gt 就用、没有就跳过」：`eval-gt` 在无真值时根本产不出报告，
 * 而「没有真值」这件事必须显式声明（`--case-type asymmetric`），否则缺真值会被当成「这维不用评」——
 * 那等于给无真值模型开一条免检通道。
 */
export function evaluatePedigree(caseType, { evalGt = null, visualRating = null } = {}) {
  const blockers = [];
  const failuresA = [];
  const failuresB = [];
  if (caseType !== 'symmetric' && caseType !== 'asymmetric') {
    return {
      evaluated: false, passA: false, passB: false, blockers: [`--case-type 必须是 symmetric / asymmetric，收到 ${caseType ?? '(缺失)'}（D4 无法评测）`],
      failuresA: [], failuresB: [], metrics: { source: null },
    };
  }
  const A = TIER_THRESHOLDS.pedigree.A;
  const B = TIER_THRESHOLDS.pedigree.B;

  if (caseType === 'symmetric') {
    if (!evalGt || typeof evalGt !== 'object') {
      return {
        evaluated: false, passA: false, passB: false, blockers: ['case-type=symmetric 但缺 eval-gt 报告（对称题必须对真值评 F1；不给真值就不是对称题）'],
        failuresA: [], failuresB: [], metrics: { source: 'ground-truth' },
      };
    }
    const partOnly = num(evalGt.partIdentity?.partOnly?.f1 ?? evalGt.partIdentity?.colorAgnostic?.f1);
    const connF1 = num(evalGt.connectionGraph?.overall?.f1);
    const posAcc = num(evalGt.poseAlignment?.positionAccuracy);
    const missing = [['Part-only F1', partOnly], ['Connection F1', connF1], ['PosAcc', posAcc]].filter(([, v]) => v === null).map(([k]) => k);
    if (missing.length) blockers.push(`eval-gt 报告缺 ${missing.join(' / ')}（fail-closed，缺值不得当 0 也不得当通过）`);
    if (blockers.length === 0) {
      const cmp = (label, got, aMin, bMin, key) => {
        if (got < aMin) failuresA.push(`${label} ${round4(got)} < ${aMin}（A 档；${key}）`);
        if (got < bMin) failuresB.push(`${label} ${round4(got)} < ${bMin}（B 档地板）`);
      };
      cmp('Part-only F1', partOnly, A.partOnlyF1Min, B.partOnlyF1Min, '忽略颜色的零件多重集 F1');
      cmp('Connection F1', connF1, A.connectionF1Min, B.connectionF1Min, '扣合/转动连接图 F1');
      cmp('PosAcc', posAcc, A.positionAccuracyMin, B.positionAccuracyMin, '全局刚体对齐后的逐件位置准确率');
    }
    return {
      evaluated: blockers.length === 0,
      passA: blockers.length === 0 && failuresA.length === 0,
      passB: blockers.length === 0 && failuresB.length === 0,
      blockers, failuresA, failuresB,
      metrics: { source: 'ground-truth', partOnlyF1: partOnly === null ? null : round4(partOnly), connectionF1: connF1 === null ? null : round4(connF1), positionAccuracy: posAcc === null ? null : round4(posAcc) },
    };
  }

  // asymmetric：4 项盲审
  const rating = normalizeVisualRating(visualRating);
  if (!rating) {
    return {
      evaluated: false, passA: false, passB: false,
      blockers: [`case-type=asymmetric 但 --visual-rating 缺失或非法（需要 1 个或 ${VISUAL_RATING_ITEMS.length} 个 1–5 的数；无真值实拍题必须给外形盲审评分）`],
      failuresA: [], failuresB: [], metrics: { source: 'blind-visual-rating' },
    };
  }
  if (rating.mean < A.visualRatingMin) failuresA.push(`外形盲审均分 ${rating.mean} < ${A.visualRatingMin}（A 档；4 项：${VISUAL_RATING_ITEMS.map((i) => i.label).join(' / ')}）`);
  if (rating.mean < B.visualRatingMin) failuresB.push(`外形盲审均分 ${rating.mean} < ${B.visualRatingMin}（B 档地板）`);
  return {
    evaluated: true,
    passA: failuresA.length === 0,
    passB: failuresB.length === 0,
    blockers, failuresA, failuresB,
    metrics: { source: 'blind-visual-rating', visualRating: rating, items: VISUAL_RATING_ITEMS.map((i) => ({ key: i.key, label: i.label })) },
  };
}

// ---------------------------------------------------------------- 单题评测

/** 三档的稳定排序（A 最好）；`null` 表示未定级，**永远排在 C 之下**（不能靠「未定级」躲开 C）。 */
const TIER_ORDER = { A: 3, B: 2, C: 1 };

/**
 * 单题评测：把四维证据合成一次带三档结论的运行结果。
 *
 * 语义要点（每条都是刻意选的）：
 *   · **未定级 ≠ 通过**：任一维度 `evaluated === false`（缺必需输入）→ `graded: false`、`tier: null`，
 *     且**不会**因为「其他三维都很好」被抬到 A。缺证据就是缺证据。
 *   · **D1 一票否决**：`physical.pass === false` 直接 C，绕过 D2/D3/D4 的分数讨论。
 *   · **A 需要四维同时过 A 档**；只要有一维落在 B 档区间就是 B；任何一维连 B 档地板都过不了就是 C。
 *   · **假绿单独记账**：关键视角降级豁免在被拒时会以 `fake-green-risk` caveat 出现，
 *     让报告读者一眼看到「CLI 报 ok 但这一维其实没量到」。
 *
 * @param {object} input
 * @param {'symmetric'|'asymmetric'} input.caseType 题类型（决定 D4 走真值还是盲审）
 * @param {object|null} [input.validate] `brickkit validate --seam-audit --motion-audit` 的 JSON
 * @param {object|null} [input.diff] `brickkit diff` 的 report.json
 * @param {object|null} [input.diagnose] `brickkit convert-diagnose` 的 JSON
 * @param {object|null} [input.evalGt] `brickkit eval-gt` 的 JSON（对称题必需）
 * @param {string|object|null} [input.expectedDims] `WxDxH`
 * @param {number|number[]|object|null} [input.visualRating] 1–5 盲审评分
 * @param {string|null} [input.validateCommand] 产生 validate 报告的命令（给了就硬判含审计旗标）
 * @param {string|null} [input.predModel] 被判模型的路径（给了就与 `evalGt.truthPath` 比，自比一律拦下）
 * @param {string|null} [input.label] 题目标识（进报告）
 * @returns {object}
 */
export function evaluateSingleModelRun(input = {}) {
  const {
    caseType = null, validate = null, diff = null, diagnose = null, evalGt = null,
    expectedDims = null, visualRating = null, validateCommand = null, predModel = null, label = null,
  } = input || {};

  const physical = evaluatePhysical(validate, { validateCommand });
  const visual = evaluateVisual(diff);
  const fidelity = evaluateFidelity(diagnose, expectedDims);
  const pedigree = evaluatePedigree(caseType, { evalGt, visualRating });

  const dims = { physical, visual, fidelity, pedigree };
  const blockers = [];
  const caveats = [];
  for (const [key, d] of Object.entries(dims)) {
    for (const msg of d.blockers || []) blockers.push({ dimension: key, code: 'input-missing', msg });
  }
  // 自比守卫：`eval-gt` 拿真值模型给自己打分必然 1.0，那不是零件保真度，是没测。
  // 复用 `tools/bench-model-tiers.mjs` 的 `isSelfCompare` 同一套比较口径（大小写/分隔符无关）。
  if (predModel && evalGt?.truthPath && samePath(predModel, evalGt.truthPath)) {
    blockers.push({
      dimension: 'pedigree', code: 'self-compare',
      msg: `被判模型（${predModel}）与 eval-gt 的真值（${evalGt.truthPath}）是同一份文件：自比必然 F1=1，不构成零件保真度证据。对称题必须用独立真值。`,
    });
  }

  // D1 一票否决：物理不过，直接 C（不再看别的维度，但仍把它们的结论留在 metrics 里供归因）
  let tier = null;
  let graded = false;
  let verdict = null;
  if (physical.evaluated && physical.pass === false) {
    tier = 'C';
    graded = true;
    verdict = '物理可拼装性一票否决：validate 有 error / 结构审计码非 0 / 非单一刚体。实物拼不起来，其余分数不构成推荐理由。';
  } else if (blockers.length === 0) {
    graded = true;
    const allA = physical.pass && visual.passA && fidelity.passA && pedigree.passA;
    const allB = physical.pass && visual.passB && fidelity.passB && pedigree.passB;
    tier = allA ? 'A' : (allB ? 'B' : 'C');
    verdict = allA
      ? '四维硬门槛全部达到 A 档：物理可拼、无关键降级、形态厚度保真、零件/拓扑与像真度达标。'
      : (allB
        ? 'D1 通过但至少一维落在 B 档区间：基础可用，需人工审核关键视角/层厚/零件偏差后再交付。'
        : '至少一维连 B 档地板都未达到，或视觉结构门禁未通过。');
  } else {
    verdict = '证据不全，不予定级（fail-closed）：先补齐 blockers 里列出的报告再评测。';
  }

  if (graded && visual.evaluated && visual.metrics.degradedAudit?.hasCriticalDegraded) {
    caveats.push({
      code: 'fake-green-risk',
      msg: `存在关键视角降级豁免（${visual.metrics.degradedAudit.degradedCriticalViews.join(', ')}）：CLI 的 diff 可能仍报 ok:true，但这些视角没量到真实轮廓，A 档已据此否决${tier === 'B' ? '，本结论因此封顶 B 档' : ''}。`,
    });
  }
  if (graded && physical.evaluated && physical.metrics.auditFlagsVerified === false) {
    caveats.push({ code: 'audit-flags-unverified', msg: '未提供 validateCommand，无法证明 --seam-audit / --motion-audit 已开启；结构审计码全 0 只能说明回包里没出现这些 code。' });
  }
  if (graded && fidelity.evaluated && fidelity.metrics.meanAbsThicknessMismatch !== null) {
    const v = fidelity.metrics.meanAbsThicknessMismatch;
    if (v >= TIER_THRESHOLDS.fidelity.A.meanAbsThicknessMismatch) {
      caveats.push({ code: 'thickness-mismatch', msg: `层厚失配均值 ${v} ≥ ${TIER_THRESHOLDS.fidelity.A.meanAbsThicknessMismatch}（单带峰值 ${fidelity.metrics.maxAbsThicknessMismatch}）：存在「以板代砖 / 厚砖当薄板」级整体误读，A 档已否决。` });
    }
  }

  const failures = [];
  for (const [key, d] of Object.entries(dims)) {
    for (const msg of d.failures || d.failuresA || []) failures.push({ dimension: key, tier: 'A', msg });
    if (d.failuresB) for (const msg of d.failuresB) failures.push({ dimension: key, tier: 'B', msg });
  }

  return {
    schema: RUN_SCHEMA,
    label: label ?? null,
    caseType,
    graded,
    tier,
    tierOrder: tier ? TIER_ORDER[tier] : 0,
    verdict,
    blockers,
    caveats,
    failures,
    dimensions: dims,
    metrics: {
      overallScore: visual.metrics.overallScore,
      minViewScore: visual.metrics.minViewScore,
      degradedCriticalViews: visual.metrics.degradedAudit?.degradedCriticalViews ?? null,
      hasCriticalDegraded: visual.metrics.degradedAudit?.hasCriticalDegraded ?? null,
      meanAbsThicknessMismatch: fidelity.metrics.meanAbsThicknessMismatch,
      maxAbsThicknessMismatch: fidelity.metrics.maxAbsThicknessMismatch,
      spanError: fidelity.metrics.spanError,
      partOnlyF1: pedigree.metrics.partOnlyF1 ?? null,
      connectionF1: pedigree.metrics.connectionF1 ?? null,
      positionAccuracy: pedigree.metrics.positionAccuracy ?? null,
      visualRatingMean: pedigree.metrics.visualRating?.mean ?? null,
    },
  };
}

// ---------------------------------------------------------------- 多题汇总定级

/** 标准固定考卷：① 对称实拍（有真值，灯笼）② 复杂非对称实拍（黄灰小飞船）。 */
export const EXAM_CASES = Object.freeze([
  { key: 'symmetric', label: '对称实拍（有真值）', required: true },
  { key: 'asymmetric', label: '复杂非对称实拍（无真值）', required: true },
]);

/**
 * 多题汇总定级：**取最差**，并要求固定考卷齐卷。
 *
 * 三条语义：
 *   1. 总分档 = 各题里的**最差**档（一题 C 就是 C）——单题高分不能替另一题兜底。
 *   2. 有任何一题不可定级（`graded: false`）→ 汇总也**不可定级**（`tier: null`）。
 *      这是刻意的：拿一题的成绩去代表「这个模型能不能用」正是盲测里最容易发生的越权。
 *   3. `official` 只有在两类考卷都到齐、且全部可定级、且每题各只取一份代表时才为 true。
 *      标准里写明的「预备数据不得提前定级」就是这个字段的机器判据。
 *
 * @param {Array<object>} runs `evaluateSingleModelRun` 的返回数组
 * @param {{suiteId?:string, model?:string}} [meta]
 */
export function classifyAgentTier(runs, meta = {}) {
  const list = Array.isArray(runs) ? runs.filter((r) => r && typeof r === 'object') : [];
  const blockers = [];
  const caveats = [];
  if (!list.length) {
    blockers.push({ code: 'empty-suite', msg: '没有任何单题运行结果，无法定级' });
  }
  const byCase = { symmetric: [], asymmetric: [] };
  for (const r of list) {
    const key = r.caseType === 'symmetric' || r.caseType === 'asymmetric' ? r.caseType : null;
    if (!key) {
      blockers.push({ code: 'unknown-case-type', msg: `有一题 caseType=${r.caseType ?? '(缺失)'}，无法归入固定考卷` });
      continue;
    }
    byCase[key].push(r);
  }
  const missingCases = EXAM_CASES.filter((c) => c.required && byCase[c.key].length === 0).map((c) => c.key);
  const ungraded = list.filter((r) => r.graded !== true);
  for (const r of ungraded) {
    for (const b of r.blockers || []) blockers.push({ code: 'run-ungraded', msg: `[${r.label ?? r.caseType ?? '未命名'}] ${b.code}: ${b.msg}` });
  }

  let tier = null;
  let graded = false;
  if (list.length && !ungraded.length && !blockers.length) {
    graded = true;
    const worst = list.reduce((acc, r) => (TIER_ORDER[r.tier] < TIER_ORDER[acc] ? r.tier : acc), 'A');
    tier = worst;
  }
  const official = graded && missingCases.length === 0;
  if (!official && graded) {
    caveats.push({
      code: 'incomplete-exam',
      msg: `固定考卷未齐（缺 ${missingCases.join(' / ')}）：当前结论是单题预备数据，不得作为正式定级。`,
    });
  }
  for (const r of list) for (const c of r.caveats || []) caveats.push({ code: c.code, msg: `[${r.label ?? r.caseType ?? '未命名'}] ${c.msg}` });

  const tierLabels = { A: 'Tier A（推荐 · 完整体验）', B: 'Tier B（基础可用 · 需人工审核）', C: 'Tier C（不推荐）' };
  return {
    schema: SUITE_SCHEMA,
    ...(meta.suiteId ? { suiteId: meta.suiteId } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    graded,
    official,
    tier,
    tierLabel: tier ? tierLabels[tier] : '未定级（证据不全）',
    missingCases,
    blockers,
    caveats,
    cases: Object.fromEntries(EXAM_CASES.map((c) => [c.key, byCase[c.key].map((r) => ({ label: r.label, tier: r.tier, graded: r.graded, metrics: r.metrics }))])),
    runs: list.map((r) => ({
      label: r.label, caseType: r.caseType, tier: r.tier, graded: r.graded, verdict: r.verdict,
      metrics: r.metrics,
      dimensionPass: {
        physical: r.dimensions?.physical?.pass ?? null,
        visualA: r.dimensions?.visual?.passA ?? null,
        visualB: r.dimensions?.visual?.passB ?? null,
        fidelityA: r.dimensions?.fidelity?.passA ?? null,
        fidelityB: r.dimensions?.fidelity?.passB ?? null,
        pedigreeA: r.dimensions?.pedigree?.passA ?? null,
        pedigreeB: r.dimensions?.pedigree?.passB ?? null,
      },
      caveats: (r.caveats || []).map((c) => c.code),
      failures: (r.failures || []).filter((f) => f.tier === 'A').map((f) => `${f.dimension}: ${f.msg}`),
    })),
  };
}

// ---------------------------------------------------------------- Markdown 渲染

const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const show = (v) => (v === null || v === undefined ? '—' : String(v));

/** 把 `classifyAgentTier` 的结果渲染成可读的 Markdown 报告（给人看的那一份）。 */
export function renderMarkdownTierReport(suite) {
  const s = suite || {};
  const lines = [];
  lines.push(`# BrickKit 模型能力分级报告${s.model ? `：${s.model}` : ''}`);
  lines.push('');
  lines.push(`- 结论：**${s.tierLabel ?? '未定级'}**`);
  lines.push(`- 可定级：${s.graded ? '是' : '否（证据不全，fail-closed）'}；正式定级（固定考卷齐卷）：${s.official ? '是' : '否'}`);
  if (Array.isArray(s.missingCases) && s.missingCases.length) lines.push(`- 缺考卷：${s.missingCases.join(' / ')}`);
  lines.push('');
  lines.push('## 逐题结论');
  lines.push('');
  lines.push('| 题目 | 类型 | 档位 | 视觉总分 | 最低单视角 | 关键降级视角 | 层厚均值(峰值) | 跨度误差 | Part-only F1 | Conn F1 | PosAcc | 盲审均分 |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of s.runs || []) {
    const m = r.metrics || {};
    const deg = Array.isArray(m.degradedCriticalViews) && m.degradedCriticalViews.length ? m.degradedCriticalViews.join(', ') : '—';
    const thick = m.meanAbsThicknessMismatch === null || m.meanAbsThicknessMismatch === undefined
      ? show(m.maxAbsThicknessMismatch)
      : `${m.meanAbsThicknessMismatch} (${show(m.maxAbsThicknessMismatch)})`;
    lines.push(`| ${r.label ?? '—'} | ${r.caseType ?? '—'} | ${r.tier ?? '未定级'} | ${show(m.overallScore)} | ${show(m.minViewScore)} | ${deg} | ${thick} | ${pct(m.spanError)} | ${show(m.partOnlyF1)} | ${show(m.connectionF1)} | ${show(m.positionAccuracy)} | ${show(m.visualRatingMean)} |`);
  }
  lines.push('');
  lines.push('## 四维门槛');
  lines.push('');
  lines.push('| 题目 | D1 物理 | D2 视觉(A/B) | D3 保真(A/B) | D4 像真(A/B) |');
  lines.push('|---|---|---|---|---|');
  const mark = (v) => (v === null || v === undefined ? '—' : (v ? '通过' : '未过'));
  for (const r of s.runs || []) {
    const d = r.dimensionPass || {};
    lines.push(`| ${r.label ?? '—'} | ${mark(d.physical)} | ${mark(d.visualA)} / ${mark(d.visualB)} | ${mark(d.fidelityA)} / ${mark(d.fidelityB)} | ${mark(d.pedigreeA)} / ${mark(d.pedigreeB)} |`);
  }
  lines.push('');
  const blocking = Array.isArray(s.blockers) ? s.blockers : [];
  const caveat = Array.isArray(s.caveats) ? s.caveats : [];
  if (blocking.length) {
    lines.push('## 阻断项（必须先补齐证据）');
    lines.push('');
    for (const b of blocking) lines.push(`- \`${b.code}\`：${b.msg}`);
    lines.push('');
  }
  if (caveat.length) {
    lines.push('## 风险与提示');
    lines.push('');
    for (const c of caveat) lines.push(`- \`${c.code}\`：${c.msg}`);
    lines.push('');
  }
  lines.push('> 本报告只复述四项证据的判定，不产生任何估算分数。门槛定义见 `docs/model-tier-standard.md`，');
  lines.push('> 数值真源是 `tools/eval-agent-tier.mjs` 的 `TIER_THRESHOLDS`；两者必须同步。');
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------- CLI

const USAGE = `用法：
  # 单题评测（四维门槛各一份报告）
  node tools/eval-agent-tier.mjs --validate <validate.json> --diff <diff-report.json> \\
      [--diagnose <diagnose.json>] [--eval-gt <eval-gt.json>] [--expected-dims WxDxH] \\
      [--visual-rating 1..5 | --visual-rating a,b,c,d] [--case-type symmetric|asymmetric] \\
      [--validate-command "brickkit validate … --seam-audit --motion-audit"] \\
      [--pred-model <被判模型.brick.json>] [--label <题目名>] [--json]

  # 多题汇总定级（固定考卷：对称 + 非对称）
  node tools/eval-agent-tier.mjs --suite-config <runs.json> [--json] [--md <out.md>]

suite-config（每题的路径相对配置文件所在目录，找不到就回落到仓库根）：
  {
    "suiteId": "phase16-model-tier-v1",
    "model": "<模型路由>",
    "runs": [
      { "label": "灯笼", "caseType": "symmetric",
        "validate": "out/tier/lantern.validate.json",
        "diff": "out/tier/lantern.diff/report.json",
        "diagnose": "out/tier/lantern.diagnose.json",
        "evalGt": "out/tier/lantern.eval-gt.json",
        "expectedDims": "10x10x36",
        "predModel": "out/tier/lantern.brick.json",
        "validateCommand": "brickkit validate … --seam-audit --motion-audit" }
    ]
  }

自比守卫：给了 predModel 且它与 eval-gt 的真值（truthPath）是同一份文件 → 直接判「证据不全」，
因为自比必然 F1=1，那不是零件保真度。

退出码：0 = Tier A；1 = Tier B / Tier C / 证据不全无法定级；2 = 参数非法。`;

function parseCli(argv) {
  const out = { json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = (name) => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${name} 需要取值`);
      i += 1;
      return v;
    };
    if (a === '--json') out.json = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--validate') out.validate = need(a);
    else if (a === '--diff') out.diff = need(a);
    else if (a === '--diagnose') out.diagnose = need(a);
    else if (a === '--eval-gt') out.evalGt = need(a);
    else if (a === '--expected-dims') out.expectedDims = need(a);
    else if (a === '--visual-rating') out.visualRating = need(a);
    else if (a === '--case-type') out.caseType = need(a);
    else if (a === '--validate-command') out.validateCommand = need(a);
    else if (a === '--pred-model') out.predModel = need(a);
    else if (a === '--label') out.label = need(a);
    else if (a === '--suite-config') out.suiteConfig = need(a);
    else if (a === '--md') out.md = need(a);
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

/** 读 JSON；读不到就地抛错（CLI 会翻成 exit 2，绝不静默当成「该项为空」）。 */
function readJsonFile(file, label) {
  if (!fs.existsSync(file)) throw new Error(`${label} 文件不存在：${file}`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${label} 不是合法 JSON（${file}）：${e.message}`);
  }
}

/** `--visual-rating 4.5` / `4,5,4,3` 字符串 → 数字/数组（真正的合法性由 normalizeVisualRating 判）。 */
function parseVisualRatingArg(raw) {
  if (raw === undefined || raw === null) return null;
  const parts = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 1) return parts[0];
  return parts;
}

/** suite-config 里的一题 → `evaluateSingleModelRun` 的入参（路径先按 config 目录、再按仓库根解析）。 */
function runFromConfigEntry(entry, configDir, idx) {
  if (!entry || typeof entry !== 'object') throw new Error(`suite-config.runs[${idx}] 必须是对象`);
  const resolve = (p) => {
    if (typeof p !== 'string' || !p) return null;
    if (path.isAbsolute(p)) return fs.existsSync(p) ? p : null;
    const a = path.resolve(configDir, p);
    if (fs.existsSync(a)) return a;
    const b = path.resolve(ROOT, p);
    return fs.existsSync(b) ? b : null;
  };
  const pick = (key, label) => {
    const p = resolve(entry[key]);
    if (p) return readJsonFile(p, label);
    // 没配就是没配（不算错）；配了却找不到 → 也走 null，由 blockers 如实报「缺报告」。
    return null;
  };
  return {
    label: entry.label ?? entry.caseType ?? `run${idx + 1}`,
    caseType: entry.caseType ?? null,
    validate: pick('validate', 'validate'),
    diff: pick('diff', 'diff'),
    diagnose: pick('diagnose', 'diagnose'),
    evalGt: pick('evalGt', 'eval-gt'),
    expectedDims: entry.expectedDims ?? null,
    visualRating: entry.visualRating ?? null,
    validateCommand: entry.validateCommand ?? null,
    predModel: typeof entry.predModel === 'string' && entry.predModel ? (resolve(entry.predModel) ?? entry.predModel) : null,
    // 只有**路径型**字段参与「指向的文件是否存在」检查。`expectedDims` / `visualRating` /
    // `validateCommand` 是值不是路径——把它们混进来会让每一份合法配置都被判成「文件不存在」。
    missingPaths: ['validate', 'diff', 'diagnose', 'evalGt', 'predModel'].filter((k) => entry[k] && !resolve(entry[k])),
  };
}

function main() {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (e) {
    console.error(`[eval-agent-tier] ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) { console.log(USAGE); return 0; }

  try {
    if (opts.suiteConfig) {
      const configPath = path.resolve(opts.suiteConfig);
      const config = readJsonFile(configPath, 'suite-config');
      const runsRaw = Array.isArray(config.runs) ? config.runs : null;
      if (!runsRaw || !runsRaw.length) throw new Error('suite-config 必须含非空 runs[]');
      const configDir = path.dirname(configPath);
      const missing = [];
      const runs = runsRaw.map((entry, idx) => {
        const input = runFromConfigEntry(entry, configDir, idx);
        for (const k of input.missingPaths) missing.push(`runs[${idx}].${k} 指向的文件不存在`);
        return evaluateSingleModelRun(input);
      });
      const suite = classifyAgentTier(runs, { suiteId: config.suiteId, model: config.model });
      if (missing.length) {
        for (const msg of missing) suite.blockers.push({ code: 'config-path-missing', msg });
        suite.graded = false;
        suite.official = false;
        suite.tier = null;
        suite.tierLabel = '未定级（证据不全）';
      }
      if (opts.md) {
        fs.mkdirSync(path.dirname(path.resolve(opts.md)), { recursive: true });
        fs.writeFileSync(opts.md, renderMarkdownTierReport(suite));
      }
      if (opts.json) console.log(JSON.stringify(suite, null, 2));
      else process.stdout.write(renderMarkdownTierReport(suite));
      return suite.tier === 'A' ? 0 : 1;
    }

    if (!opts.validate && !opts.diff && !opts.diagnose && !opts.evalGt) {
      console.error(`[eval-agent-tier] 至少给一份报告（--validate / --diff / --diagnose / --eval-gt）\n\n${USAGE}`);
      return 2;
    }
    if (opts.caseType && opts.caseType !== 'symmetric' && opts.caseType !== 'asymmetric') {
      console.error(`[eval-agent-tier] --case-type 只能是 symmetric / asymmetric，收到 ${opts.caseType}`);
      return 2;
    }
    const input = {
      caseType: opts.caseType ?? null,
      label: opts.label ?? null,
      validate: opts.validate ? readJsonFile(path.resolve(opts.validate), 'validate') : null,
      diff: opts.diff ? readJsonFile(path.resolve(opts.diff), 'diff') : null,
      diagnose: opts.diagnose ? readJsonFile(path.resolve(opts.diagnose), 'diagnose') : null,
      evalGt: opts.evalGt ? readJsonFile(path.resolve(opts.evalGt), 'eval-gt') : null,
      expectedDims: opts.expectedDims ?? null,
      visualRating: parseVisualRatingArg(opts.visualRating),
      validateCommand: opts.validateCommand ?? null,
      predModel: opts.predModel ?? null,
    };
    const run = evaluateSingleModelRun(input);
    if (opts.json) console.log(JSON.stringify(run, null, 2));
    else {
      const suite = classifyAgentTier([run]);
      process.stdout.write(renderMarkdownTierReport(suite));
    }
    return run.tier === 'A' ? 0 : 1;
  } catch (e) {
    console.error(`[eval-agent-tier] ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
