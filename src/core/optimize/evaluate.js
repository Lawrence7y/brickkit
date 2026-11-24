/**
 * @fileoverview 候选评估适配器（S08 / FR-05）。
 *
 * 三层，顺序固定，**不互相替代**：
 *   1. 结构（`validate`）：errors 与 6 个结构审计码是硬约束。这一层最便宜，先跑。
 *   2. CPU 预筛（`scoreCpuProjection`）：只用来排候选顺序，**不得**作为正式采纳依据
 *      （PRD：CPU 只预筛，正式采纳走真实网格多视角评估）。
 *   3. 真实网格多视角（`diff`，Playwright/WebGL）：固定照片、掩膜、尺度与相机。
 *
 * 本模块只做**编排与归一化**，不自己实现渲染或目录：真实 runner 由调用方注入（工具层用
 * `tools/photo-loop/protocol.mjs` 的固定命令集），这样单元测试可以替换昂贵步骤，
 * 同时产品链路上仍然跑的是同一份代码。
 *
 * 归一化输出（`compareCandidate` 与回执都读它）：
 *   { ok, source: 'render'|'cpu-approx'|'structure-only', overall, perView[], structure, gate,
 *     error, reportFile, elapsedMs }
 */

export const EVAL_SCHEMA = 'brickkit-optimize-evaluation/1';

/** 六个结构审计码（与 photo-loop protocol 的 STRUCTURAL_CODES 同源，避免两处漂移）。 */
export const STRUCTURAL_CODES = Object.freeze([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
]);

/** `validate` JSON → 结构结论。`ok` 要求 0 error 且 6 个结构码全 0。 */
export function normalizeValidate(raw) {
  const errors = Array.isArray(raw?.errors) ? raw.errors : [];
  const warnings = Array.isArray(raw?.warnings) ? raw.warnings : [];
  const codes = {};
  for (const code of STRUCTURAL_CODES) codes[code] = 0;
  for (const w of warnings) {
    if (w && typeof w.code === 'string' && codes[w.code] !== undefined) codes[w.code] += 1;
  }
  const structuralTotal = Object.values(codes).reduce((n, x) => n + x, 0);
  return {
    ok: Boolean(raw?.ok) && errors.length === 0 && structuralTotal === 0,
    errors: errors.length,
    errorCodes: [...new Set(errors.map((e) => e?.code).filter(Boolean))],
    warningCount: warnings.length,
    structuralTotal,
    codes,
    advisories: warnings
      .filter((w) => !STRUCTURAL_CODES.includes(w?.code))
      .map((w) => ({ code: w.code, msg: String(w.msg ?? '').slice(0, 300) })),
  };
}

/** `diff` 的 report.json → 归一化评估。缺 report / 空视角集一律 `ok:false`，不当作低分。 */
export function normalizeDiffReport(report, { source = 'render', elapsedMs = null, reportFile = null } = {}) {
  if (!report || !Array.isArray(report.photos)) {
    return {
      schema: EVAL_SCHEMA, ok: false, source, overall: null, perView: [],
      structure: null, gate: null, error: 'diff-report-missing', reportFile: null, elapsedMs,
    };
  }
  const photos = report.photos;
  const scored = photos.filter((p) => p && p.score != null);
  const perView = photos.map((p) => ({
    id: p?.id ?? null,
    score: p?.score ?? null,
    degraded: p?.degraded === true,
    silhouetteIoU: p?.silhouetteIoU ?? null,
    peripheralIoU: p?.peripheralIoU ?? null,
    structuralGatePassed: p?.structuralGate ? p.structuralGate.passed === true : null,
    failedReasons: Array.isArray(p?.structuralGate?.failedViews) ? p.structuralGate.failedViews.map((v) => String(v.reason ?? '')) : [],
    maskPath: p?.maskPath ?? null,
    colorMismatchParts: Array.isArray(p?.attribution?.colorMismatchParts) ? p.attribution.colorMismatchParts.length : 0,
    missingAdjacentParts: Array.isArray(p?.attribution?.missingAdjacentParts) ? p.attribution.missingAdjacentParts.length : 0,
  }));
  const overall = typeof report?.overall?.score === 'number' ? report.overall.score : null;
  return {
    schema: EVAL_SCHEMA,
    ok: scored.length > 0 && overall != null,
    source,
    overall,
    meanIoU: report?.overall?.meanIoU ?? null,
    meanStructureSim: report?.overall?.meanStructureSim ?? null,
    meanColorSim: report?.overall?.meanColorSim ?? null,
    minPhotoScore: report?.overall?.minPhotoScore ?? null,
    meanInternalEdgeSim: report?.overall?.meanInternalEdgeSim ?? null,
    perView,
    scoredViews: scored.length,
    degradedViews: perView.filter((v) => v.degraded).length,
    structure: null,
    gate: {
      passed: report?.structuralGate?.passed === true,
      minPhotoScore: report?.structuralGate?.minPhotoScore ?? null,
      failedViews: Array.isArray(report?.structuralGate?.failedViews)
        ? report.structuralGate.failedViews.map((v) => ({ id: v.id, score: v.score, reason: String(v.reason ?? '').slice(0, 200) }))
        : [],
    },
    error: null,
    reportFile: report?.generatedAt ? null : null,
    elapsedMs,
  };
}

/**
 * 把结构结论并进评估结果（结构永远来自 validate，不来自 diff）。
 */
export function withStructure(evaluation, structure) {
  return { ...evaluation, structure, ok: evaluation.ok && structure?.ok === true };
}

/**
 * 组合三层评估。deps 全部注入，便于替换昂贵步骤：
 *   · `runValidate(modelFile)` → { raw, elapsedMs }
 *   · `runDiff({modelFile, manifestFile, photosDir, outDir})` → { report, elapsedMs, source? }
 *   · `cpuPrescreen({model, photos})` → { score } | null   （可选）
 */
export function createCandidateEvaluator({
  runValidate, runDiff, cpuPrescreen = null, now = () => Date.now(),
} = {}) {
  if (typeof runValidate !== 'function') throw new Error('createCandidateEvaluator 需要 runValidate');
  if (typeof runDiff !== 'function') throw new Error('createCandidateEvaluator 需要 runDiff');

  return async function evaluate({ modelFile, manifestFile, photosDir, outDir, model = null }) {
    const started = now();
    const out = {
      schema: EVAL_SCHEMA, ok: false, source: null, overall: null, perView: [], structure: null,
      gate: null, error: null, cpu: null, elapsedMs: null, timings: {},
    };
    // ① 结构（最便宜、硬约束）
    try {
      const t0 = now();
      const v = await runValidate(modelFile);
      out.structure = normalizeValidate(v?.raw ?? null);
      out.timings.validateMs = now() - t0;
    } catch (err) {
      out.error = `validate-failed: ${String(err?.message || err).slice(0, 300)}`;
      out.elapsedMs = now() - started;
      return out;   // 结构都跑不出来 → 评估异常（inconclusive），不继续花钱渲染
    }
    // ② CPU 预筛（可选；不参与采纳判定）
    if (typeof cpuPrescreen === 'function' && model) {
      try {
        const t0 = now();
        out.cpu = await cpuPrescreen({ model, photosDir });
        out.timings.cpuMs = now() - t0;
      } catch (err) {
        out.cpu = { error: String(err?.message || err).slice(0, 200) };
      }
    }
    // ③ 真实网格多视角
    try {
      const t0 = now();
      const d = await runDiff({ modelFile, manifestFile, photosDir, outDir });
      const normalized = normalizeDiffReport(d?.report ?? null, { source: d?.source === 'cpu-approx' ? 'cpu-approx' : 'render', elapsedMs: now() - t0 });
      out.timings.diffMs = now() - t0;
      Object.assign(out, normalized, { structure: out.structure, cpu: out.cpu, timings: out.timings });
      out.ok = normalized.ok && out.structure?.ok === true;
    } catch (err) {
      out.error = `diff-failed: ${String(err?.message || err).slice(0, 300)}`;
    }
    out.elapsedMs = now() - started;
    return out;
  };
}
