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
import { assertOptimizerInputSplit } from '../src/core/optimize/dataset.js';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';
import { evaluatePartF1Gate, pickCeilingEntry, DEFAULT_FLOORS, DEFAULT_RATIOS } from './part-f1-gate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CEILINGS_FIXTURE = path.join(ROOT, 'bench/fixtures/part-f1-ceilings.v1.json');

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
  // 输入侧拦截（P3 holdout 框架）：给了 `--dataset` 且待评测对象/照片/真值属于 holdout 时，
  // 评测在**任何 MCP/CLI 调用之前**就被拒。它既是失败阶段分类，也是「这次评测没有数」的证据——
  // 不能把它混进 tool-error，否则会被读成「工具链偶发失败，重跑可能好」。
  'holdout-exposed',
  // 没有「不自比」的真值可评（P4 / B2.3）：样本与真值是同一份模型，或仓库里根本没有独立的
  // 重建产物。与 `pending-live-llm-api` 同性质——**没有数**，不是「分低」。
  // 绝不能拿自比凑一个 1.0 出来：那会让「档位全绿」成为零件全错的遮羞布（计划 §2.9）。
  'pending-truth-model',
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
 * 4 样本套组（cottage / 60239 / lantern / mecha）。
 *
 * **每一条的 `predPath` 与 `gtPath` 必须是两份不同的文件**——这是本函数最容易退化的地方：
 * 旧实现里 4 条有 3 条是「模型与自己比」（cottage / 60239 同路径；mecha 两个文件的 `parts` 逐字相同），
 * 只剩 lantern 真在比，而它比的是**已被 v10 推翻的 v9**。结果就是 `strictF1` 清一色 1.0、
 * `failureStage` 清一色 `ok`，与计划 §2.1 的 0.00~0.15 是同一件事的两面，却看不出任何问题（§2.9）。
 *
 * 现在的口径：
 *   · 有**独立重建产物**的样本才给 `gtPath`；`runPlaybookSuiteBenchmark` 还会二次校验
 *     `pred !== gt`（同路径或 `parts` 逐字相同都算自比，直接判 `self-compare` 并不给分数）。
 *   · 没有独立产物的样本（cottage / 60239 / mecha）**不再**拿自己凑数，显式标 `gtPath: null`，
 *     `failureStage = pending-truth-model`，**不计入** `meanPartOnlyF1` / `meanGraphF1` 的分母。
 *     它们是「还没有数」，不是「分低」，更不是「满分」。
 *   · lantern 的真值改用 `examples/lantern.reconstructed.v10.brick.json`：v9 已被 v10 推翻，
 *     且 `examples/lantern.brick.json` 根本不存在（旧实现的 `pickExisting` 兜底正是踩坑处）。
 *     重建产物用 `examples/lantern.reconstructed.symmetric.brick.json`——它是仓库里唯一一份
 *     「validate 全绿、且与 v10 不是同一份文件」的灯笼重建产物。
 *   · mecha **也标 pending**：`mecha.reconstructed.brick.json` 与 `mecha.brick.json` 的 `parts`
 *     逐字相同（实测），属自比；仓库内没有独立的机甲重建产物，不能拿 T-Rex 顶替。
 *
 * `truthPath` 是「该样本的参考真值」标注，**只在 `--pred-dir` 真拿到独立产物时才用作 gt**：
 * 默认路径下 cottage / 60239 / mecha 仍然是 `pending-truth-model`（没有独立产出物时，它就是自比，
 * 标签必须诚实），一旦 `--pred-dir` 指向真实重建产物目录（如 `out/_trackb_w1/`），
 * 这三条才有真值可比、才有数。
 */
export const PLAYBOOK_SUITE_SAMPLES = Object.freeze([
  {
    id: 'cottage',
    predPath: 'examples/cottage.brick.json',
    gtPath: null,
    truthPath: 'examples/cottage.brick.json',
    runAutoStep: true,
    pendingReason: '仓库内没有独立的小屋重建产物：cottage.brick.json 既是参考模型又是唯一模型，自比 F1 恒为 1',
  },
  {
    id: '60239',
    predPath: 'examples/60239.brick.json',
    gtPath: null,
    truthPath: 'examples/60239.brick.json',
    runAutoStep: true,
    pendingReason: '仓库内没有独立的 60239 重建产物（60239.fixed/stage1/stage2 是分阶段快照，validate 不通过，不能当重建产物）',
  },
  {
    id: 'lantern',
    predPath: 'examples/lantern.reconstructed.symmetric.brick.json',
    gtPath: 'examples/lantern.reconstructed.v10.brick.json',
    truthPath: 'examples/lantern.reconstructed.v10.brick.json',
    runAutoStep: false,
    pendingReason: null,
  },
  {
    id: 'mecha',
    predPath: 'examples/mecha.reconstructed.brick.json',
    gtPath: null,
    truthPath: 'examples/mecha.brick.json',
    runAutoStep: false,
    pendingReason: 'mecha.reconstructed.brick.json 与 mecha.brick.json 的 parts 逐字相同（自比）；仓库内没有独立的机甲重建产物',
  },
]);

/**
 * 两个模型是否「自比」：同一路径，或 `parts` 的身份签名（件号/颜色/坐标/朝向）逐字相同。
 * 只比路径不够——mecha 那对就是两份不同路径、内容完全相同的文件。
 */
export function isSelfCompare(predModel, gtModel, predPath = null, gtPath = null) {
  if (predPath && gtPath && path.resolve(predPath) === path.resolve(gtPath)) return true;
  const sig = (m) => JSON.stringify((Array.isArray(m?.parts) ? m.parts : [])
    .map((p) => [p.part, p.color, (p.at || [0, 0, 0]).join(','), p.rot || 0, p.up || '+y', p.snot || 0])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)));
  return sig(predModel) === sig(gtModel);
}

/**
 * `--pred-dir` 模式的 Part F1 逐模型汇总（纯函数，零 I/O）。
 *
 * 分三个名单而不是一个布尔：`passedModels` / `failedModels` / `pendingModels`。
 * 「没数」必须与「分低」分开——把 pending 算进分母就是拿 0 分稀释均值，把 pending 算成
 * 通过则是更糟的假绿。所以 `allEvaluatedPassed` 的口径写死为：**至少评过一条，且评过的全过。**
 * 一条都没评过时它是 `false`（`evaluated: 0` 才是那条「为什么 false」的证据）。
 *
 * 每个模型的明细同时带 `observed`（实测）与 `required`（门限），以及门限用的 `ceilings`——
 * 单看一个 `ok: false` 无法判断是「没达标」还是「没上界」。
 */
export function summarizePartF1(samples = [], { ceilingsByModel = {} } = {}) {
  const gated = (samples || []).filter((sample) => sample && sample.partF1Gate);
  const models = gated.map((sample) => ({
    id: sample.id,
    ok: sample.partF1Gate.ok === true,
    code: sample.partF1Gate.code ?? null,
    observed: sample.partF1Gate.observed || {},
    required: sample.partF1Gate.required || {},
    ceilings: ceilingsByModel[sample.id] ?? null,
    // 上界条目的来源类别（`synthetic-control` / `real-photo` / `unknown`）。它不影响 ok 判定，
    // 只回答「这条门禁用的上界是不是合成控制图算出来的」——合成上界算出的 `ok:true`
    // 不能被读成「实拍 F1 达标」。
    ceilingSource: ceilingSourceKind(ceilingsByModel[sample.id]),
    reasons: Array.isArray(sample.partF1Gate.reasons) ? sample.partF1Gate.reasons : [],
    ...(sample.predSource ? { predSource: sample.predSource } : {}),
    ...(sample.failureStage ? { failureStage: sample.failureStage } : {}),
  }));
  const passedModels = models.filter((model) => model.ok).map((model) => model.id);
  const failedModels = models
    .filter((model) => !model.ok)
    .map((model) => ({ id: model.id, code: model.code, reasons: model.reasons }));
  const pendingModels = (samples || [])
    .filter((sample) => sample && !sample.partF1Gate)
    .map((sample) => sample.id);
  return {
    evaluated: models.length,
    passedModels,
    failedModels,
    pendingModels,
    allEvaluatedPassed: models.length > 0 && failedModels.length === 0,
    models,
  };
}

/** 读可达上界夹具；缺失/损坏都返回 null（门禁会以 `ceiling-missing` fail-closed，不静默放行）。 */
function loadCeilingsFixture(file = null) {
  if (file === '-') return null;
  const target = file ? path.resolve(file) : CEILINGS_FIXTURE;
  if (!fs.existsSync(target)) return null;
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 上界条目的**来源类别**：`synthetic-control` / `real-photo` / `unknown`。
 *
 * 为什么要单独抽一个纯函数：这份标签会被「上界可读 → 不再 ceiling-missing」与
 * 「合成控制图不得宣称为实拍复原」两者同时读到。写在两处必然漂移——一处说合成、一处说实拍，
 * 就成了用合成图冒充实拍证据的口子。
 *
 * 口径：
 *   · `entry.provenance.source === 'synthetic-control'` → 合成控制图；
 *   · `entry.provenance.source` 是其它非空值 → 原样回包（不做白名单，避免把新来源名读成实拍）；
 *   · 没有 `provenance`（历史 lantern/cottage/mecha 三条）→ `unknown`（**不是** `real-photo`：
 *     历史条目没有声明来源，不能替它补一个更强的断言）。
 */
export function ceilingSourceKind(entry) {
  const source = entry?.provenance?.source;
  if (typeof source === 'string' && source.trim()) return source.trim() === 'synthetic-control' ? 'synthetic-control' : source.trim();
  return 'unknown';
}

/**
 * 在真实 MCP stdio 子进程上评测 4 样本 Playbook 基准套组（cottage / 60239 / lantern / mecha），
 * 汇总 MCP 调用预算、校验通过率、机制发现数、Grill 歧义问题数与 GT 指标。
 *
 * `datasetPath`（可选）：给了评测清单就在**打开 MCP 子进程之前**做输入侧 holdout 拦截
 * （`assertOptimizerInputSplit`）。理由：这份基准套组吃的是真实冻结模型与照片，
 * 一旦其中任何一份被列为 holdout，跑完就等于把留出答案公开了一遍；而「跑完再报错」
 * 已经泄漏了。拒绝时返回 `failureStage: 'holdout-exposed'` 且 `tiers: []`——
 * 空数组是刻意保留的证据：这次没有产生任何档位数据，不能让下游读成「跑了但分低」。
 *
 * `predDir`（可选）：真实**独立重建产物**目录。约定文件名 `<id>.pa.brick.json` 优先，其次
 * `<id>.brick.json`（例：`out/_trackb_w1/lantern.pa.brick.json`）。命中就用它当 pred，
 * 并把规格表里的 `truthPath` 当 gt——这才叫「非自比逐件评测」；没命中就退回规格表自带的
 * predPath、`gtPath: null`，继续诚实标 `pending-truth-model`（**不会**因为给了目录就变成"跑过了"）。
 * 自比检查（`isSelfCompare`）在这条路上同样严格执行：把真值模型复制一份放进 `predDir`
 * 仍会被判 `selfCompare: true` + `pending-truth-model`，而不是跑出一个 1.0。
 * **不传 `predDir` 时，本函数的既有输出口径 100% 不变**（新增字段只在 `predDir` 模式下出现）。
 */
export async function runPlaybookSuiteBenchmark({
  maxCallsPerSample = 10, maxTimeMs = 60000, datasetPath = null, ceilingsPath = null, predDir = null,
} = {}) {
  const startedAt = Date.now();
  const readJSON = (p) => JSON.parse(fs.readFileSync(path.resolve(p), 'utf8'));
  const relPosix = (p) => path.relative(ROOT, p).split(path.sep).join('/');
  const predDirAbs = predDir ? path.resolve(predDir) : null;
  // 规格表在模块级（`PLAYBOOK_SUITE_SAMPLES`，便于测试直接断言「没有自比样本」）；
  // 这里只把仓库相对路径解析成绝对路径，并按 `--pred-dir` 换掉 pred。
  const suiteSpecs = PLAYBOOK_SUITE_SAMPLES.map((s) => {
    let predPath = path.join(ROOT, s.predPath);
    let predFile = null;
    if (predDirAbs) {
      for (const name of [`${s.id}.pa.brick.json`, `${s.id}.brick.json`]) {
        const candidate = path.join(predDirAbs, name);
        if (!fs.existsSync(candidate)) continue;
        predPath = candidate;
        predFile = name;
        break;
      }
    }
    // 真值的取法：规格表里已经声明了独立 gt 的照旧用；没有 gt 的样本，**只有在真拿到了
    // 独立产物（predFile 命中）时**才拿 `truthPath` 当参考真值——否则拿自己的参考模型当 gt
    // 就是自比，那它就该继续标 pending，而不是凭空多一条满分为 1 的假绿样本。
    const gtRel = s.gtPath || (predFile ? s.truthPath || null : null);
    return {
      ...s,
      predPath,
      gtPath: gtRel ? path.join(ROOT, gtRel) : null,
      predFile,
    };
  });

  if (datasetPath) {
    let dataset = null;
    try {
      dataset = readJSON(datasetPath);
    } catch (err) {
      return {
        ok: false,
        schema: 'brickkit-tier-bench/1',
        failureStage: 'holdout-exposed',
        violations: [{ code: 'dataset-unreadable', target: String(datasetPath), detail: String(err?.message || err) }],
        tiers: [],
      };
    }
    // 只比「基准真正会读进去的东西」：对象 id、照片 id、以及将在 MCP/CLI 里打开的模型路径。
    // 模型路径统一换成仓库相对 posix 形式，与 dataset.truth.modelPath 的口径一致；
    // gtPath 可能为 null（候选不存在），过滤掉不参与比较。
    const modelPaths = suiteSpecs
      .flatMap((spec) => [spec.predPath, spec.gtPath])
      .filter((p) => typeof p === 'string' && p !== '')
      .map(relPosix);
    const guard = assertOptimizerInputSplit(dataset, {
      // 套组里的样本没有 objectId 字段，用 id 兜底：若某条 holdout 对象恰好以基准 id 命名，
      // 那也是「这次评测引用了留出对象」的强信号，必须拦。
      objectIds: suiteSpecs.map((spec) => spec.objectId ?? spec.id).filter(Boolean),
      photoIds: suiteSpecs.flatMap((spec) => spec.photoIds || []),
      modelPaths,
    });
    if (!guard.ok) {
      return {
        ok: false,
        schema: 'brickkit-tier-bench/1',
        failureStage: 'holdout-exposed',
        violations: guard.violations,
        tiers: [],
      };
    }
  }

  const cat = {
    parts: mergeCatalogParts(
      readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts,
      readJSON(path.join(ROOT, 'catalog/parts.json')).parts,
    ),
    colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
  };
  applyMinifigCavityCalibration(cat);

  // 可达上界夹具（Track B / B2.1 产出）：缺文件或条目缺失都**不是**错误——`evaluatePartF1Gate`
  // 会以 `ceiling-missing` fail-closed，样本上的 `partF1Gate.ok` 因此恒为 false 而不是虚高。
  const ceilingsFixture = loadCeilingsFixture(ceilingsPath);
  const ceilingFor = (spec) => pickCeilingEntry(ceilingsFixture, { truthPath: spec.gtPath });
  // 逐模型的上界明细：partF1Summary 要能直接读出「实测 vs 门限」两侧，包括门限来自哪个上界条目。
  const ceilingsByModel = {};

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
      let selfCompare = false;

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

        if (spec.gtPath) {
          const predM = readJSON(spec.predPath);
          const gtM = readJSON(spec.gtPath);
          // 自比在**评测之前**就拒：跑出来的 1.0 是假绿，比"没有数"危险得多。
          if (isSelfCompare(predM, gtM, spec.predPath, spec.gtPath)) {
            selfCompare = true;
          } else {
            gtReport = await tracer.recordCall('eval_gt', { pred: path.basename(spec.predPath), gt: path.basename(spec.gtPath) }, () =>
              evaluateAgainstGroundTruth(predM, gtM, cat),
            );
          }
        }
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
      // 门限上界只在 report 时取一次：`partF1Gate` 与 `partF1Summary` 必须看同一份上界，
      // 两处各自重算一次就会出现「门禁说的是 A、汇总说的是 B」。
      const ceilingEntry = ceilingFor(spec);
      if (ceilingEntry) {
        ceilingsByModel[spec.id] = {
          partOnlyMax: ceilingEntry.partOnlyMax ?? null,
          partColorMax: ceilingEntry.partColorMax ?? null,
          connMax: ceilingEntry.connMax ?? null,
          ...(ceilingEntry.truth ? { truth: String(ceilingEntry.truth) } : {}),
          // 来源类别随上界条目一起带出来：summary / 样本都能读到「这条上界是合成图还是实拍算的」。
          // 它不是分数，也绝不改变 `ok` 判定。
          ...(ceilingEntry.provenance ? { provenance: ceilingEntry.provenance } : {}),
        };
      }
      // 这条样本的上界来源。**只在一侧读一次**：同一份 `ceilingEntry` 派生，不允许两处各判一遍。
      const ceilingSource = ceilingEntry ? ceilingSourceKind(ceilingEntry) : null;

      // 失败阶段：先判「没有数」（pending / 自比），再判阈值。
      // `classifyFailureStage` 的阈值口径（strictF1 < 0.8 → part-id-error）**一行未改**。
      const failureStage = !gtReport
        ? 'pending-truth-model'
        : classifyFailureStage({
          validateReport,
          gtReport,
          error: stageError,
          budgetExceeded: tSum.budgetExceeded,
        });

      samples.push({
        id: spec.id,
        pred: path.relative(ROOT, spec.predPath).replace(/\\/g, '/'),
        gt: spec.gtPath
          ? path.relative(ROOT, spec.gtPath).replace(/\\/g, '/')
          : null,
        pendingTruthModel: !gtReport,
        ...(selfCompare ? { selfCompare: true } : {}),
        // `--pred-dir` 模式下要能看出这条样本的 pred 是真从目录里拿的、还是退回了规格表自带的那份。
        ...(predDirAbs ? { predSource: spec.predFile ? 'pred-dir' : 'suite-default' } : {}),
        ...(predDirAbs && spec.predFile ? { predFile: spec.predFile } : {}),
        // pending 理由只在**真的没数**时才写：`--pred-dir` 把 cottage/mecha 变成了可评样本后，
        // 还挂着「仓库内没有独立产物」那句旧理由就是误导。
        ...(!gtReport && spec.pendingReason ? { pendingReason: spec.pendingReason } : {}),
        // 上界来源类别（`synthetic-control` / `real-photo` / `unknown`）。**只在 `--pred-dir` 模式下出现**，
        // 默认路径回包口径保持不变。合成控制图上界算出的门禁结论只能读成「工具链可与真值对账」，
        // 不能读成「实拍 F1 达标」——所以这个标签必须与门禁结论一起送出，而不是另找地方说。
        ...(predDirAbs && ceilingSource ? { ceilingSource } : {}),
        failureStage,
        usedCalls: tSum.usedCalls,
        elapsedMs: tSum.totalElapsedMs,
        budgetExceeded: tSum.budgetExceeded,
        validateOk: Boolean(validateReport?.ok),
        errorsCount: (validateReport?.errors || []).length,
        warningsCount: (validateReport?.warnings || []).length,
        mechanismsDiscovered: mechanismsCount,
        grillQuestions,
        gt: {
          gtPath: spec.gtPath ? path.relative(ROOT, spec.gtPath).replace(/\\/g, '/') : null,
          strictF1: gtReport?.partIdentity?.strict?.f1 ?? null,
          colorAgnosticF1: gtReport?.partIdentity?.colorAgnostic?.f1 ?? null,
          // Part-only F1 的**规范名**（与 `partIdentity.partOnly` 同源同值）；`null` 表示没有数
          partOnlyF1: gtReport?.partIdentity?.partOnly?.f1 ?? gtReport?.partIdentity?.colorAgnostic?.f1 ?? null,
          exactPoseAccuracy: gtReport?.poseAlignment?.exactPoseAccuracy ?? null,
          chamferLdu: gtReport ? chamferLdu : null,
          f1At1Stud: gtReport ? f1At1Stud : null,
          countAccuracy: gtReport ? countAccuracy : null,
          colorAccuracy: gtReport ? colorAccuracy : null,
          graphF1: gtReport?.connectionGraph?.overall?.f1 ?? null,
          // 连接边数：分母口径，读数字时必须带上（0 / 0 与 0.00 是两件事）
          graphEdges: gtReport
            ? {
              predEdges: gtReport.connectionGraph?.overall?.predEdges ?? 0,
              gtEdges: gtReport.connectionGraph?.overall?.gtEdges ?? 0,
              tp: gtReport.connectionGraph?.overall?.tp ?? 0,
            }
            : null,
          // `--pred-dir` 模式下把三个门禁 KPI 的直读名一并透出（与 `partF1Gate.observed` 同源同值）。
          // 默认路径不输出这两个字段，保持既有回包口径。
          ...(predDirAbs
            ? {
              partColorF1: gtReport?.partIdentity?.strict?.f1 ?? null,
              connF1: gtReport?.connectionGraph?.overall?.f1 ?? null,
            }
            : {}),
        },
        ...(gtReport ? { partF1Gate: evaluatePartF1Gate({ gtReport, ceilings: ceilingEntry }) } : {}),
        ...(stageError ? { error: String(stageError?.message || stageError) } : {}),
        trace: tSum.trace,
      });
    }
  } finally {
    mcp.close();
  }

  // 汇总只统计「真的评过」的样本：pending / 自比一律不进分母，否则会把"没有数"算成 0 分，
  // 让 meanPartOnlyF1 变成一个既不是"跑到了"也不是"没跑"的混合数。
  // 同理，`meanChamferLdu` / `meanF1At1Stud` 这类既有字段也改成在 `evaluable` 上取均值：
  // 之前的 `n = samples.length` 在全是自比样本时看不出区别，一旦有 pending 样本就会把
  // 「没数」稀释成 0.0199 这种看着像"跑崩了"的数——那是另一种误导。
  const evaluable = samples.filter((s) => s.gt.partOnlyF1 !== null);
  const n = Math.max(1, samples.length);
  const nEval = Math.max(1, evaluable.length);
  const elapsedMs = Date.now() - startedAt;
  const budgetOk = samples.every((s) => !s.budgetExceeded && s.usedCalls <= maxCallsPerSample) && elapsedMs <= maxTimeMs;
  const gated = samples.filter((s) => s.partF1Gate);

  return {
    ok: budgetOk && samples.every((s) => !s.error && !s.selfCompare),
    schema: 'brickkit-playbook-suite-bench/1',
    generatedAt: new Date().toISOString(),
    budget: { maxCallsPerSample, maxTimeMs },
    budgetOk,
    totalMcpCalls,
    elapsedMs,
    sampleCount: samples.length,
    evaluatedCount: evaluable.length,
    validatePassRate: +(samples.filter((s) => s.validateOk).length / n).toFixed(4),
    meanChamferLdu: +(evaluable.reduce((s, x) => s + (x.gt.chamferLdu ?? 0), 0) / nEval).toFixed(3),
    meanF1At1Stud: +(evaluable.reduce((s, x) => s + (x.gt.f1At1Stud ?? 0), 0) / nEval).toFixed(4),
    meanCountAccuracy: +(evaluable.reduce((s, x) => s + (x.gt.countAccuracy ?? 0), 0) / nEval).toFixed(4),
    meanColorAccuracy: +(evaluable.reduce((s, x) => s + (x.gt.colorAccuracy ?? 0), 0) / nEval).toFixed(4),
    // Part 级汇总只在「真的评过」的样本上取均值；`evaluatedSamples` / `pendingSamples` 是必读的
    // 分母证据——只有 1 条样本有数时，`meanPartOnlyF1` 的说服力就是 1 条。
    meanPartOnlyF1: +(evaluable.reduce((s, x) => s + x.gt.partOnlyF1, 0) / nEval).toFixed(4),
    meanGraphF1: +(evaluable.reduce((s, x) => s + x.gt.graphF1, 0) / nEval).toFixed(4),
    evaluatedSamples: evaluable.map((s) => s.id),
    pendingSamples: samples.filter((s) => s.gt.partOnlyF1 === null).map((s) => s.id),
    selfCompareSamples: samples.filter((s) => s.selfCompare).map((s) => s.id),
    // 门禁结论必须带上"评过几条"：`ok: true` 而 `evaluated: 1/4` 不等于"套组全绿"。
    partF1Gate: {
      ok: gated.every((s) => s.partF1Gate.ok),
      evaluated: gated.length,
      notEvaluated: samples.filter((s) => !s.partF1Gate).map((s) => s.id),
      failing: gated.filter((s) => !s.partF1Gate.ok).map((s) => ({ id: s.id, code: s.partF1Gate.code })),
    },
    grillQuestionsTotal: samples.reduce((s, x) => s + x.grillQuestions, 0),
    mechanismsDiscoveredTotal: samples.reduce((s, x) => s + x.mechanismsDiscovered, 0),
    // `--pred-dir` 模式下额外给一块**逐模型门禁汇总**：谁过了、谁没过、谁没数。
    // 默认路径不输出，既有回包口径不变（新字段只在 predDir 模式下出现）。
    ...(predDirAbs ? { partF1Summary: summarizePartF1(samples, { ceilingsByModel }) } : {}),
    // `--pred-dir` 证据块：哪个目录、哪几条真拿到了独立产物。
    // 默认路径不输出，仓库既定回包口径不变。
    ...(predDirAbs
      ? {
        predDir: relPosix(predDirAbs),
        predDirSamples: samples.filter((s) => s.predSource === 'pred-dir').map((s) => s.id),
        // 诚实性标注：哪些样本的门禁上界来自 **synthetic-control 控制图**。
        // 它们的门禁结论只证明「同一份产出体素在几何上够得着真值件」，不证明实拍复原能力，
        // 也不证明绝对尺度。与 `pendingSamples` / `evaluatedSamples` 并列读，不得单独当成通过证据。
        syntheticControlSamples: samples
          .filter((s) => s.ceilingSource === 'synthetic-control')
          .map((s) => s.id),
        // 实拍证据 pending：这些样本即便门禁绿了，也**还没有真实照片**可做最终验收。
        // 名字刻意与 `pending-truth-model` 区分——前者是「还没有可比的独立产物」，后者是
        // 「有产物、有上界，但输入是合成控制图而非实拍」。两者都不是失败，也都不是通过。
        pendingRealPhotoEvidence: samples
          .filter((s) => s.ceilingSource === 'synthetic-control' && !s.pendingTruthModel)
          .map((s) => ({
            id: s.id,
            reason: '上界由 synthetic-control 六向控制图算得：可验证工具链/几何可达性，不能宣称为实拍复原或绝对尺度通过',
          })),
      }
      : {}),
    samples,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  let pred = null, gt = null, transport = 'mcp', maxCalls = 10, maxTimeMs = 60000, out = null, pretty = false, suite = false, datasetPath = null, ceilings = null, predDir = null;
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
    // 输入侧 holdout 拦截：给了清单就要求本次评测读到的对象/照片/模型都不在 holdout 里。
    else if (a === '--dataset') datasetPath = argv[++i];
    // 可达上界夹具路径（缺省 bench/fixtures/part-f1-ceilings.v1.json；显式给 `-` 表示"没有上界"，
    // 用来演示 `ceiling-missing` 的 fail-closed 行为）。
    else if (a === '--ceilings') ceilings = argv[++i];
    // 真实独立重建产物目录（`<dir>/<id>.pa.brick.json` 或 `<dir>/<id>.brick.json`）：
    // 给了它 `--suite` 才能跑「非自比逐件评测」，而不是只剩 1 条样本有数。
    else if (a === '--pred-dir') predDir = argv[++i];
  }
  const report = suite
    ? await runPlaybookSuiteBenchmark({
      maxCallsPerSample: maxCalls, maxTimeMs, datasetPath,
      ...(ceilings ? { ceilingsPath: ceilings } : {}),
      ...(predDir ? { predDir } : {}),
    })
    : await runTierBenchmark({ predPath: pred, gtPath: gt, transport, maxCalls, maxTimeMs });
  const txt = JSON.stringify(report, null, pretty ? 2 : 0);
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(path.resolve(out), txt + '\n');
  }
  console.log(txt);
}
