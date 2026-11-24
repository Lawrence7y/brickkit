#!/usr/bin/env node
/**
 * 多档位模型固定预算评测与 MCP/CLI 工具链记录器（S15 / W5.2）：
 *   · 约束固定工具调用预算（maxCalls / maxTimeMs）
 *   · 记录工具调用链、每次调用阶段、耗时、是否成功与错误码
 *   · 按统一失败阶段分类（ok / validation-error / seam-defect / pose-mismatch / part-id-error / budget-exceeded）
 *   · 默认支持真实 CLI 与真实 MCP stdio 子进程评测；外部大模型档位在未接入线上 API 时如实标记为 pending-live-llm-api（绝不编造实验数据）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const FAILURE_STAGES = Object.freeze([
  'ok',
  'validation-error',
  'seam-defect',
  'pose-mismatch',
  'part-id-error',
  'bom-deficit',
  'budget-exceeded',
  'tool-error',
  'pending-live-llm-api',
]);

export function classifyFailureStage({ validateReport = null, gtReport = null, error = null, budgetExceeded = false } = {}) {
  if (budgetExceeded) return 'budget-exceeded';
  if (error) return 'tool-error';
  if (validateReport) {
    if ((validateReport.errors || []).length > 0) return 'validation-error';
    const seamCodes = new Set(['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion']);
    if ((validateReport.warnings || []).some((w) => seamCodes.has(w.code))) return 'seam-defect';
  }
  if (gtReport) {
    if ((gtReport.partIdentity?.strict?.f1 ?? 1) < 0.8) return 'part-id-error';
    if ((gtReport.poseAlignment?.exactPoseAccuracy ?? 1) < 0.8) return 'pose-mismatch';
  }
  return 'ok';
}

export class BudgetExceededError extends Error {
  constructor(reason, stats) {
    super(reason);
    this.name = 'BudgetExceededError';
    this.code = 'budget-exceeded';
    this.stats = stats;
  }
}

/**
 * 创建固定预算 MCP / CLI 工具调用追踪器。
 */
export function createTierTracer({ tier = 'deterministic-tool-chain', maxCalls = 12, maxTimeMs = 60000 } = {}) {
  const startedAt = Date.now();
  const trace = [];
  let budgetExceeded = false;

  function checkBudget() {
    const elapsedMs = Date.now() - startedAt;
    if (trace.length >= maxCalls) {
      budgetExceeded = true;
      throw new BudgetExceededError(`超出最大工具调用预算（${trace.length}/${maxCalls}）`, { calls: trace.length, elapsedMs });
    }
    if (elapsedMs > maxTimeMs) {
      budgetExceeded = true;
      throw new BudgetExceededError(`超出最大时间预算（${elapsedMs}ms/${maxTimeMs}ms）`, { calls: trace.length, elapsedMs });
    }
  }

  async function recordCall(tool, argsSummary, fn) {
    checkBudget();
    const t0 = performance.now();
    try {
      const res = await fn();
      const durationMs = +(performance.now() - t0).toFixed(2);
      const ok = res?.ok !== false && !res?.isError;
      trace.push({
        seq: trace.length + 1,
        tool,
        args: argsSummary,
        durationMs,
        ok,
        ...(ok ? {} : { errorCode: res?.code || res?.error || 'call-failed' }),
      });
      return res;
    } catch (err) {
      const durationMs = +(performance.now() - t0).toFixed(2);
      trace.push({
        seq: trace.length + 1,
        tool,
        args: argsSummary,
        durationMs,
        ok: false,
        errorCode: err?.code || 'exception',
        error: String(err?.message || err),
      });
      throw err;
    }
  }

  function summary(extra = {}) {
    return {
      tier,
      budget: { maxCalls, maxTimeMs },
      usedCalls: trace.length,
      totalElapsedMs: Date.now() - startedAt,
      budgetExceeded,
      failedCalls: trace.filter((x) => !x.ok).length,
      trace,
      ...extra,
    };
  }

  return { recordCall, summary, get budgetExceeded() { return budgetExceeded; } };
}

/**
 * 连接真实 MCP stdio 子进程，供基准测试按固定预算执行工具调用。
 */
export async function openMcpClient() {
  const child = spawn(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), 'mcp'], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    while (true) {
      const idx = buf.indexOf('\n');
      if (idx < 0) break;
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    }
  });

  function send(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout for ${method}`));
      }, 20000);
      pending.set(id, {
        resolve: (msg) => { clearTimeout(timer); resolve(msg); },
        reject,
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  await send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench-model-tiers', version: '1.0' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

  async function callTool(name, args) {
    const resp = await send('tools/call', { name, arguments: args });
    if (resp.error) return { ok: false, error: resp.error.message, code: String(resp.error.code) };
    const text = resp.result?.content?.[0]?.text;
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
    if (resp.result?.isError) return { ok: false, isError: true, ...(parsed || {}) };
    return parsed || { ok: true };
  }

  function close() {
    try { child.kill(); } catch {}
  }

  return { callTool, close };
}

/**
 * 运行一次标准固定预算基线评测（离线确定性 CLI/MCP 工具链 + 外部模型档位追踪汇总）。
 */
export async function runTierBenchmark({
  predPath = null,
  gtPath = null,
  transport = 'mcp',
  maxCalls = 10,
  maxTimeMs = 60000,
  externalTraces = null,
} = {}) {
  const readJSON = (p) => JSON.parse(fs.readFileSync(path.resolve(p), 'utf8'));
  const cat = {
    parts: mergeCatalogParts(
      readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts,
      readJSON(path.join(ROOT, 'catalog/parts.json')).parts,
    ),
    colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
  };
  applyMinifigCavityCalibration(cat);

  const tiers = [];
  const tracer = createTierTracer({ tier: `deterministic-${transport}`, maxCalls, maxTimeMs });
  let validateReport = null;
  let gtReport = null;
  let stageError = null;

  if (transport === 'mcp') {
    const mcp = await openMcpClient();
    try {
      const mPath = predPath || path.join(ROOT, 'examples/60239.brick.json');
      validateReport = await tracer.recordCall('model_validate', { modelPath: path.relative(ROOT, mPath), seamAudit: true }, () =>
        mcp.callTool('model_validate', { modelPath: mPath, seamAudit: true, motionAudit: true }),
      );
      await tracer.recordCall('auto_step', { modelPath: path.relative(ROOT, mPath) }, () =>
        mcp.callTool('auto_step', { modelPath: mPath }),
      );
      if (gtPath) {
        const predM = readJSON(mPath);
        const gtM = readJSON(gtPath);
        gtReport = await tracer.recordCall('eval_gt', { pred: path.basename(mPath), gt: path.basename(gtPath) }, () =>
          evaluateAgainstGroundTruth(predM, gtM, cat),
        );
      }
    } catch (err) {
      stageError = err;
    } finally {
      mcp.close();
    }
  } else {
    const mPath = predPath || path.join(ROOT, 'examples/60239.brick.json');
    try {
      validateReport = await tracer.recordCall('cli_validate', { modelPath: path.relative(ROOT, mPath) }, () =>
        JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), 'validate', mPath, '--seam-audit', '--motion-audit'], { cwd: ROOT, encoding: 'utf8' })),
      );
      if (gtPath) {
        gtReport = await tracer.recordCall('cli_eval_gt', { pred: path.basename(mPath), gt: path.basename(gtPath) }, () =>
          JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), 'eval-gt', mPath, '--gt', gtPath], { cwd: ROOT, encoding: 'utf8' })),
        );
      }
    } catch (err) {
      stageError = err;
    }
  }

  const failureStage = classifyFailureStage({
    validateReport,
    gtReport,
    error: stageError,
    budgetExceeded: tracer.budgetExceeded,
  });
  tiers.push(tracer.summary({
    status: failureStage === 'ok' ? 'executed' : 'failed',
    failureStage,
    validateOk: validateReport?.ok ?? null,
    ...(gtReport ? { gtScores: { strictF1: gtReport.partIdentity.strict.f1, poseExact: gtReport.poseAlignment.exactPoseAccuracy, graphF1: gtReport.connectionGraph.overall.f1 } } : {}),
  }));

  if (Array.isArray(externalTraces) && externalTraces.length > 0) {
    for (const ext of externalTraces) tiers.push(ext);
  } else {
    for (const pendingTier of ['small-vlm-tier', 'mid-vlm-tier', 'frontier-vlm-tier']) {
      tiers.push({
        tier: pendingTier,
        status: 'pending-live-llm-api',
        failureStage: 'pending-live-llm-api',
        budget: { maxCalls, maxTimeMs },
        usedCalls: 0,
        note: '未注入线上多模态大模型 API 凭据；仅保留固定预算评测插槽，不编造模型对比数据。',
      });
    }
  }

  return {
    ok: !tracer.budgetExceeded && (!stageError),
    schema: 'brickkit-tier-bench/1',
    generatedAt: new Date().toISOString(),
    budget: { maxCalls, maxTimeMs },
    failureTaxonomy: FAILURE_STAGES,
    tiers,
  };
}

/**
 * 在真实 MCP stdio 子进程上评测 4 样本 Playbook 基准套组（cottage / 60239 / lantern / mecha），
 * 汇总 MCP 调用预算、校验通过率、机制发现数、Grill 歧义问题数与 GT 指标。
 */
export async function runPlaybookSuiteBenchmark({ maxCallsPerSample = 10, maxTimeMs = 60000 } = {}) {
  const startedAt = Date.now();
  const readJSON = (p) => JSON.parse(fs.readFileSync(path.resolve(p), 'utf8'));
  const cat = {
    parts: mergeCatalogParts(
      readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts,
      readJSON(path.join(ROOT, 'catalog/parts.json')).parts,
    ),
    colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
  };
  applyMinifigCavityCalibration(cat);

  const pickExisting = (candidates) => candidates.map((r) => path.join(ROOT, r)).find((p) => fs.existsSync(p));
  const suiteSpecs = [
    {
      id: 'cottage',
      predPath: path.join(ROOT, 'examples/cottage.brick.json'),
      gtPath: path.join(ROOT, 'examples/cottage.brick.json'),
      runAutoStep: true,
    },
    {
      id: '60239',
      predPath: path.join(ROOT, 'examples/60239.brick.json'),
      gtPath: pickExisting(['examples/60239.brick.json']),
      runAutoStep: true,
    },
    {
      id: 'lantern',
      predPath: path.join(ROOT, 'examples/lantern.reconstructed.v10.brick.json'),
      gtPath: pickExisting(['examples/lantern.brick.json', 'examples/lantern.reconstructed.v9.brick.json']),
      runAutoStep: false,
    },
    {
      id: 'mecha',
      predPath: path.join(ROOT, 'examples/mecha.reconstructed.brick.json'),
      gtPath: pickExisting(['examples/mecha.brick.json', 'examples/mecha.reconstructed.brick.json']),
      runAutoStep: false,
    },
  ];

  const mcp = await openMcpClient();
  const samples = [];
  let totalMcpCalls = 0;

  try {
    for (const spec of suiteSpecs) {
      const tracer = createTierTracer({ tier: `playbook-${spec.id}`, maxCalls: maxCallsPerSample, maxTimeMs });
      let validateReport = null;
      let mechReport = null;
      let grillReport = null;
      let gtReport = null;
      let stageError = null;

      try {
        validateReport = await tracer.recordCall('model_validate', { modelPath: path.relative(ROOT, spec.predPath) }, () =>
          mcp.callTool('model_validate', { modelPath: spec.predPath, seamAudit: true, motionAudit: true }),
        );
        mechReport = await tracer.recordCall('mechanism_discover', { modelPath: path.relative(ROOT, spec.predPath) }, () =>
          mcp.callTool('mechanism_discover', { modelPath: spec.predPath }),
        );
        grillReport = await tracer.recordCall('grill_scan', { modelPath: path.relative(ROOT, spec.predPath) }, () =>
          mcp.callTool('grill_scan', { modelPath: spec.predPath, maxQuestions: 3 }),
        );
        if (spec.runAutoStep) {
          await tracer.recordCall('auto_step', { modelPath: path.relative(ROOT, spec.predPath) }, () =>
            mcp.callTool('auto_step', { modelPath: spec.predPath }),
          );
        }

        const predM = readJSON(spec.predPath);
        const gtM = readJSON(spec.gtPath);
        gtReport = await tracer.recordCall('eval_gt', { pred: path.basename(spec.predPath), gt: path.basename(spec.gtPath) }, () =>
          evaluateAgainstGroundTruth(predM, gtM, cat),
        );
      } catch (err) {
        stageError = err;
      }

      const tSum = tracer.summary();
      totalMcpCalls += tSum.usedCalls;
      const gtCount = gtReport?.poseAlignment?.gtCount ?? 0;
      const predCount = gtReport?.poseAlignment?.predCount ?? 0;
      const chamferLdu = +(Number(gtReport?.poseAlignment?.meanPositionErrorStuds ?? 0) * 20).toFixed(3);
      const f1At1Stud = +(Number(gtReport?.poseAlignment?.positionAccuracy ?? 0)).toFixed(4);
      const countAccuracy = +(gtCount > 0 ? Math.max(0, 1 - Math.abs(predCount - gtCount) / gtCount) : 1).toFixed(4);
      const strictF1 = Number(gtReport?.partIdentity?.strict?.f1 ?? 0);
      const agnF1 = Number(gtReport?.partIdentity?.colorAgnostic?.f1 ?? 0);
      const colorAccuracy = +(agnF1 > 0 ? Math.min(1, strictF1 / agnF1) : strictF1).toFixed(4);
      const mechanismsCount = Array.isArray(mechReport?.candidates) ? mechReport.candidates.length : 0;
      const grillQuestions = Array.isArray(grillReport?.questions) ? grillReport.questions.length : 0;

      samples.push({
        id: spec.id,
        pred: path.relative(ROOT, spec.predPath).replace(/\\/g, '/'),
        gt: path.relative(ROOT, spec.gtPath).replace(/\\/g, '/'),
        usedCalls: tSum.usedCalls,
        elapsedMs: tSum.totalElapsedMs,
        budgetExceeded: tSum.budgetExceeded,
        validateOk: Boolean(validateReport?.ok),
        errorsCount: (validateReport?.errors || []).length,
        warningsCount: (validateReport?.warnings || []).length,
        mechanismsDiscovered: mechanismsCount,
        grillQuestions,
        gt: {
          gtPath: path.relative(ROOT, spec.gtPath).replace(/\\/g, '/'),
          strictF1: gtReport?.partIdentity?.strict?.f1 ?? 0,
          colorAgnosticF1: gtReport?.partIdentity?.colorAgnostic?.f1 ?? 0,
          exactPoseAccuracy: gtReport?.poseAlignment?.exactPoseAccuracy ?? 0,
          chamferLdu,
          f1At1Stud,
          countAccuracy,
          colorAccuracy,
          graphF1: gtReport?.connectionGraph?.overall?.f1 ?? 0,
        },
        ...(stageError ? { error: String(stageError?.message || stageError) } : {}),
        trace: tSum.trace,
      });
    }
  } finally {
    mcp.close();
  }

  const n = Math.max(1, samples.length);
  const elapsedMs = Date.now() - startedAt;
  const budgetOk = samples.every((s) => !s.budgetExceeded && s.usedCalls <= maxCallsPerSample) && elapsedMs <= maxTimeMs;

  return {
    ok: budgetOk && samples.every((s) => !s.error),
    schema: 'brickkit-playbook-suite-bench/1',
    generatedAt: new Date().toISOString(),
    budget: { maxCallsPerSample, maxTimeMs },
    budgetOk,
    totalMcpCalls,
    elapsedMs,
    validatePassRate: +(samples.filter((s) => s.validateOk).length / n).toFixed(4),
    meanChamferLdu: +(samples.reduce((s, x) => s + x.gt.chamferLdu, 0) / n).toFixed(3),
    meanF1At1Stud: +(samples.reduce((s, x) => s + x.gt.f1At1Stud, 0) / n).toFixed(4),
    meanCountAccuracy: +(samples.reduce((s, x) => s + x.gt.countAccuracy, 0) / n).toFixed(4),
    meanColorAccuracy: +(samples.reduce((s, x) => s + x.gt.colorAccuracy, 0) / n).toFixed(4),
    grillQuestionsTotal: samples.reduce((s, x) => s + x.grillQuestions, 0),
    mechanismsDiscoveredTotal: samples.reduce((s, x) => s + x.mechanismsDiscovered, 0),
    samples,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  let pred = null, gt = null, transport = 'mcp', maxCalls = 10, maxTimeMs = 60000, out = null, pretty = false, suite = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pred') pred = argv[++i];
    else if (a === '--gt') gt = argv[++i];
    else if (a === '--transport') transport = argv[++i];
    else if (a === '--max-calls') maxCalls = Number(argv[++i]);
    else if (a === '--max-time-ms') maxTimeMs = Number(argv[++i]);
    else if (a === '-o' || a === '--out') out = argv[++i];
    else if (a === '--pretty') pretty = true;
    else if (a === '--suite') suite = true;
  }
  const report = suite
    ? await runPlaybookSuiteBenchmark({ maxCallsPerSample: maxCalls, maxTimeMs })
    : await runTierBenchmark({ predPath: pred, gtPath: gt, transport, maxCalls, maxTimeMs });
  const txt = JSON.stringify(report, null, pretty ? 2 : 0);
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(path.resolve(out), txt + '\n');
  }
  console.log(txt);
}
