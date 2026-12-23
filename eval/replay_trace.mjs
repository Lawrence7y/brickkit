#!/usr/bin/env node
/**
 * 对已有模型产物做确定性门禁回放并记录脱敏 Trace（不重新调用模型 API）。
 * 用法：node eval/replay_trace.mjs --model <model.brick.json> --photos <photos.json> --dir <照片目录> [--out <trace.json>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { runDiff } from '../src/core/diff.js';
import { diagnoseConversion } from '../src/core/photo-convert.js';
import { createTrace, writeSafeJson, redactString } from './trace.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STRUCTURAL_SIX = [
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
];

function parseArgs(argv) {
  const out = { out: path.join(ROOT, 'out/eval/replay-trace.json'), modelLabel: 'historical-artifact' };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${k} 缺少值`);
    if (k === '--model') out.model = path.resolve(v);
    else if (k === '--photos') out.photos = path.resolve(v);
    else if (k === '--dir') out.dir = path.resolve(v);
    else if (k === '--out') out.out = path.resolve(v);
    else if (k === '--model-label') out.modelLabel = v;
    else throw new Error(`未知参数：${k}`);
  }
  if (!out.model || !out.photos || !out.dir) throw new Error('必须提供 --model、--photos、--dir');
  return out;
}

export async function replayModelTrace({ modelPath, photosPath, photoDir, outPath, modelLabel = 'historical-artifact' }) {
  const trace = createTrace({
    label: `model-replay:${modelLabel}`,
    model: 'no-live-model (deterministic replay)',
    input: { modelFile: path.basename(modelPath), photoCountExpected: 'from-manifest' },
    rootDir: ROOT,
  });

  let model;
  let photos;
  let cat;
  const loaded = await trace.span('load_inputs', async () => {
    const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
    model = read(modelPath);
    photos = read(photosPath);
    cat = {
      parts: mergeCatalogParts(read(path.join(ROOT, 'catalog/parts-ldraw.json')).parts, read(path.join(ROOT, 'catalog/parts.json')).parts),
      colors: read(path.join(ROOT, 'catalog/colors.json')).colors,
    };
    return { partCount: model.parts?.length || 0, photoIds: (photos.photos || []).map((p) => p.id), photoCount: photos.photos?.length || 0 };
  });
  void loaded;

  let vFull;
  const validation = await trace.span('model_validate', () => {
    vFull = validate(model, cat, { photos, seamAudit: true, motionAudit: true });
    const allIssues = [...(vFull.errors || []), ...(vFull.warnings || [])];
    const structuralCounts = Object.fromEntries(STRUCTURAL_SIX.map((code) => [code, allIssues.filter((x) => x.code === code).length]));
    return {
      ok: vFull.ok,
      errorCount: vFull.errors?.length || 0,
      warningCodes: [...new Set((vFull.warnings || []).map((w) => w.code))],
      structuralCounts,
      hardRulesAllClean: vFull.ok && Object.values(structuralCounts).every((n) => n === 0),
    };
  });
  void validation;

  let diffRaw;
  const diffDir = path.join(ROOT, 'out/eval/replay-diff', `${Date.now()}`);
  const diff = await trace.span('diff_run_joint_cpu', async () => {
    const d = await runDiff(model, cat, photos, photoDir, { outDir: diffDir, mode: 'joint', noBrowser: true });
    diffRaw = d;
    const failedViews = (d.structuralGate?.failedViews || []).map((f) => ({
      id: f.id, score: +f.score.toFixed(4), silhouetteIoU: +f.silhouetteIoU.toFixed(4),
      peripheralIoU: +f.peripheralIoU.toFixed(4), chiralMismatch: f.chiralMismatch,
    }));
    return {
      overallScore: +d.overall.score.toFixed(4),
      naiveMeanGatePassed: d.overall.score >= 0.6,
      structuralGatePassed: Boolean(d.structuralGate?.passed),
      dualGatePassed: d.overall.score >= 0.6 && Boolean(d.structuralGate?.passed),
      failedViews,
      degradedPhotos: (d.photos || []).filter((p) => p.degraded).map((p) => ({ id: p.id, score: +p.score.toFixed(4), maskPath: p.maskPath })),
      views: (d.photos || []).map((p) => ({
        id: p.id, score: +p.score.toFixed(4), silhouetteIoU: +p.silhouetteIoU.toFixed(4),
        peripheralIoU: +p.peripheralIoU.toFixed(4), colorSim: +p.colorSim.toFixed(4), chiralMismatch: Boolean(p.chiralMismatch), degraded: Boolean(p.degraded),
      })),
    };
  });

  const crosscheck = await trace.span('evidence_and_status_crosscheck', () => {
    const failedIds = new Set((diffRaw.structuralGate?.failedViews || []).map((f) => f.id));
    const statusCounts = {};
    for (const p of model.parts || []) statusCounts[p.status || 'unspecified'] = (statusCounts[p.status || 'unspecified'] || 0) + 1;
    const confirmedCitingFailed = (model.parts || []).filter((p) => p.status === 'confirmed' && (p.evidence || []).some((e) => failedIds.has(e))).length;
    return { failedViewIds: [...failedIds], statusCounts, confirmedPartsCitingFailedViews: confirmedCitingFailed, partCount: model.parts?.length || 0 };
  });

  const diagnosis = await trace.span('convert_diagnose_noRender', async () => {
    const d = await diagnoseConversion(model, cat, photos, photoDir, { noRender: true });
    const topBand = d.layerProfile?.profile?.[0] || null;
    const rawModelSpan = d.modelSpan || {};
    return {
      modelSpanStuds: { x: rawModelSpan.xStuds, yPlates: rawModelSpan.yPlates, z: rawModelSpan.zStuds },
      solvedDimensions: d.solvedDimensions ? { xStuds: d.solvedDimensions.xStuds, zStuds: d.solvedDimensions.zStuds, yPlates: d.solvedDimensions.yPlates } : null,
      seamDiagnosis: {
        hasDetachedCantilevers: Boolean(d.seamDiagnosis?.hasDetachedCantilevers),
        hasVerticalThroughSeams: Boolean(d.seamDiagnosis?.hasVerticalThroughSeams),
        detachedPairsCount: Array.isArray(d.seamDiagnosis?.detachedPairs) ? d.seamDiagnosis.detachedPairs.length : undefined,
      },
      topLayerBand: topBand ? {
        band: topBand.band, yPlates: topBand.yPlates,
        photoMeanRelWidth: topBand.photoMeanRelWidth, modelMeanRelWidth: topBand.modelMeanRelWidth,
        thicknessMismatch: topBand.thicknessMismatch, missingColors: topBand.missingColors,
      } : null,
      freeStudsTotal: d.freeStudsTotal,
      prescriptionCount: d.prescriptions?.length || 0,
      firstPrescriptionIssue: d.prescriptions?.[0]?.issue ? redactString(d.prescriptions[0].issue).slice(0, 360) : null,
    };
  });

  const hardRulesAllClean = Boolean(vFull.ok && STRUCTURAL_SIX.every((code) => !(vFull.warnings || []).concat(vFull.errors || []).some((x) => x.code === code)));
  const dualGatePassed = diffRaw.overall.score >= 0.6 && Boolean(diffRaw.structuralGate?.passed);
  const finalTrace = trace.finish({
    output: {
      verdict: hardRulesAllClean && dualGatePassed ? 'replay-passed' : 'replay-rejected-by-gates',
      hardRulesAllClean,
      dualGatePassed,
      partCount: model.parts?.length || 0,
    },
    extra: {
      replay: true,
      historicalInferenceTokenUsage: null,
      historicalInferenceTokenUsageNote: '历史模型产物未保存推理 token usage；本次只回放确定性门禁，token_usage 为 null（不估算冒充真实值）',
      naiveMeanGateWouldPass: diffRaw.overall.score >= 0.6,
      crosscheckSummary: crosscheck,
      diagnosisSummary: diagnosis,
    },
  });
  writeSafeJson(outPath, finalTrace);
  return finalTrace;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = await replayModelTrace({ modelPath: opts.model, photosPath: opts.photos, photoDir: opts.dir, outPath: opts.out, modelLabel: opts.modelLabel });
    console.log(JSON.stringify({ ok: true, request_id: result.request_id, out: opts.out, total_latency_ms: result.total_latency_ms, steps: result.steps.map((s) => ({ name: s.name, latency_ms: s.latency_ms, status: s.status })) }, null, 2));
  } catch (error) {
    console.error(redactString(`replay_trace 失败：${error?.message || error}`));
    process.exitCode = 2;
  }
}
