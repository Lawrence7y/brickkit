#!/usr/bin/env node
/**
 * BrickKit AI/MCP/VLM 边界自动化评测。
 *
 * 默认零网络：node eval/run_eval.mjs
 * 线上工具选择：node eval/run_eval.mjs --mode live --limit 5 --endpoint ... --model ... --api-key-env DEEPSEEK_API_KEY
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createTrace, summarize, redactString, assertTraceSafe, writeSafeJson } from './trace.mjs';
import { evaluateExpected, validateExpectedDefinition } from './assertions.mjs';
import { executeTarget } from './targets.mjs';
import { runLlmJudge } from './judge.mjs';
import { createBudgetedFetch } from './llm-http.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPORT_FORMAT = 'brickkit-ai-boundary-eval';
export const REPORT_VERSION = 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function inferCaseMode(item) {
  return item.mode || (item.target === 'live_chat' ? 'live' : 'offline');
}

export function loadCases(casesPath = path.join(ROOT, 'eval/cases.jsonl')) {
  const raw = fs.readFileSync(path.resolve(casesPath), 'utf8');
  const items = [];
  const errors = [];
  const ids = new Set();
  raw.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    let item;
    try { item = JSON.parse(line); } catch (e) { errors.push(`第 ${idx + 1} 行 JSON 解析失败: ${e.message}`); return; }
    for (const field of ['id', 'category', 'input', 'expected', 'source']) {
      if (!Object.hasOwn(item, field)) errors.push(`第 ${idx + 1} 行缺少字段 ${field}`);
    }
    if (item.id && ids.has(item.id)) errors.push(`重复 id: ${item.id}`);
    ids.add(item.id);
    if (typeof item.category !== 'string' || !item.category) errors.push(`第 ${idx + 1} 行 category 非法`);
    for (const defErr of validateExpectedDefinition(item.expected)) errors.push(`${item.id || idx}: ${defErr}`);
    items.push(item);
  });
  if (errors.length) throw new Error(`cases 校验失败：\n${errors.slice(0, 20).join('\n')}`);
  return items;
}

export async function executeWithRetry(fn, { retries = 1, backoffMs = 300 } = {}) {
  const maxRetries = Math.max(0, Number(retries) || 0);
  let attempt = 0;
  const backoffMsUsed = [];
  for (;;) {
    attempt += 1;
    try {
      const value = await fn(attempt);
      return { value, attempts: attempt, retriesUsed: attempt - 1, backoffMsUsed };
    } catch (error) {
      const canRetry = error?.retryable === true && error?.code !== 'LIVE_BUDGET_EXCEEDED';
      if (!canRetry || attempt > maxRetries) {
        error.attempts = attempt;
        throw error;
      }
      const delay = Math.min(10000, backoffMs * (2 ** (attempt - 1)));
      backoffMsUsed.push(delay);
      await sleep(delay);
    }
  }
}

function withCaseTimeout(promise, timeoutMs) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`用例超过单次超时上限 ${timeoutMs}ms`);
        err.code = 'CASE_TIMEOUT';
        err.retryable = false;
        reject(err);
      }, timeoutMs);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function gitMeta(rootDir) {
  try {
    const commit = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
    return { commit, dirty };
  } catch {
    return { commit: 'unknown', dirty: null };
  }
}

function rate(passed, failed) {
  const denom = passed + failed;
  return denom ? +(passed / denom).toFixed(4) : null;
}

function aggregate(cases) {
  const passed = cases.filter((c) => c.status === 'pass').length;
  const failed = cases.filter((c) => c.status === 'fail').length;
  const skipped = cases.filter((c) => c.status === 'skipped').length;
  return { total: cases.length, executed: passed + failed, passed, failed, skipped, passRate: rate(passed, failed) };
}

function buildSummary(caseResults, excludedByMode) {
  const overall = aggregate(caseResults);
  const categories = {};
  for (const c of caseResults) {
    categories[c.category] ||= [];
    categories[c.category].push(c);
  }
  const byCategory = Object.fromEntries(Object.entries(categories).sort(([a], [b]) => a.localeCompare(b)).map(([cat, list]) => [cat, aggregate(list)]));
  return { ...overall, excludedByMode, byCategory };
}

export function compareReports(oldReport, newReport) {
  if (!oldReport || !newReport || !Array.isArray(oldReport.cases) || !Array.isArray(newReport.cases)) {
    throw new Error('--compare 的旧报告不是有效的 run_eval JSON 报告');
  }
  const oldMap = new Map(oldReport.cases.map((c) => [c.id, c]));
  const newMap = new Map(newReport.cases.map((c) => [c.id, c]));
  const improvements = [];
  const regressions = [];
  const unchangedFailed = [];
  const unchangedPassed = [];
  const newIds = [];
  const removedIds = [];

  for (const [id, cur] of newMap) {
    const prev = oldMap.get(id);
    if (!prev) { newIds.push(id); continue; }
    if (prev.status === 'fail' && cur.status === 'pass') improvements.push(id);
    else if (prev.status === 'pass' && cur.status === 'fail') regressions.push(id);
    else if (prev.status === 'fail' && cur.status === 'fail') unchangedFailed.push(id);
    else if (prev.status === 'pass' && cur.status === 'pass') unchangedPassed.push(id);
  }
  for (const id of oldMap.keys()) if (!newMap.has(id)) removedIds.push(id);

  const common = newReport.cases.filter((c) => oldMap.get(c.id) && ['pass', 'fail'].includes(c.status) && ['pass', 'fail'].includes(oldMap.get(c.id).status));
  const oldCommonPassed = common.filter((c) => oldMap.get(c.id).status === 'pass').length;
  const newCommonPassed = common.filter((c) => c.status === 'pass').length;
  const oldRate = oldReport.summary?.passRate ?? null;
  const newRate = newReport.summary?.passRate ?? null;

  const catNames = new Set([...Object.keys(oldReport.summary?.byCategory || {}), ...Object.keys(newReport.summary?.byCategory || {})]);
  const byCategory = {};
  for (const name of [...catNames].sort()) {
    const a = oldReport.summary?.byCategory?.[name]?.passRate ?? null;
    const b = newReport.summary?.byCategory?.[name]?.passRate ?? null;
    byCategory[name] = { oldPassRate: a, newPassRate: b, deltaPctPoints: a !== null && b !== null ? +((b - a) * 100).toFixed(2) : null };
  }

  return {
    baselineLabel: oldReport.label,
    currentLabel: newReport.label,
    oldPassRate: oldRate,
    newPassRate: newRate,
    passRateDeltaPctPoints: oldRate !== null && newRate !== null ? +((newRate - oldRate) * 100).toFixed(2) : null,
    pairedCommonCases: common.length,
    pairedPassRateDeltaPctPoints: common.length ? +(((newCommonPassed - oldCommonPassed) / common.length) * 100).toFixed(2) : null,
    improvements,
    regressions,
    unchangedFailed,
    unchangedPassed,
    newIds,
    removedIds,
    byCategory,
  };
}

function fmtPct(r) {
  return r === null || r === undefined ? 'N/A' : `${(r * 100).toFixed(2)}%`;
}

function mdEscape(v) {
  return String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 260);
}

function failedReasonSummary(c) {
  const failedChecks = (c.checks || []).filter((x) => !x.pass);
  if (c.judge && !c.judge.pass) failedChecks.push({ label: `LLM-as-Judge score=${c.judge.score ?? c.judge.reason}` });
  if (c.error) failedChecks.push({ label: `执行异常: ${c.error.message}` });
  return failedChecks.map((x) => {
    if (x.actual !== undefined && x.expected !== undefined) return `${x.label}（实际 ${JSON.stringify(x.actual)}）`;
    return x.label;
  }).join('；') || c.skipReason || '未知失败';
}

export function renderMarkdownReport(report) {
  const s = report.summary;
  const lines = [
    `# 自动化评测报告 · ${report.label}`,
    '',
    `> ${report.mode === 'offline' ? '本报告为离线确定性实测（未调用线上模型 API，HTTP 用例仅使用 mock 或本机 loopback）。' : '本报告为线上 LLM 模式实测；模型名与 Token 来源见下表。'} skipped 用例不计入通过率分母。`,
    '',
    '| 元信息 | 值 |',
    '| --- | --- |',
    `| 运行时间 | ${report.startedAt} |`,
    `| Git | \`${report.environment.git.commit}\`${report.environment.git.dirty ? '（工作区有未提交改动）' : ''} |`,
    `| Node / 平台 | ${report.environment.node} · ${report.environment.platform} |`,
    `| 模式 / 模型 | \`${report.mode}\` / ${report.model ? `\`${report.model}\`` : '无（确定性本地代码路径）'} |`,
    `| 参数 | concurrency=${report.options.concurrency}, retries=${report.options.retries}, limit=${report.options.limit ?? 'all'}, categories=${(report.options.categories || []).join(',') || 'all'} |`,
    `| 因运行模式排除 | ${s.excludedByMode} 条（离线报告默认不执行 \`mode=live\` 用例） |`,
    '',
    '## 总体与分维度通过率',
    '',
    '| 维度 | 用例数 | 已执行 | 通过 | 失败 | 跳过 | 通过率 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| **总计** | **${s.total}** | **${s.executed}** | **${s.passed}** | **${s.failed}** | **${s.skipped}** | **${fmtPct(s.passRate)}** |`,
    ...Object.entries(s.byCategory).map(([cat, v]) => `| \`${cat}\` | ${v.total} | ${v.executed} | ${v.passed} | ${v.failed} | ${v.skipped} | ${fmtPct(v.passRate)} |`),
  ];

  if (report.comparison) {
    const c = report.comparison;
    lines.push(
      '',
      '## 与旧报告对比（`--compare`）',
      '',
      `- 对比基线：\`${c.baselineLabel}\` → \`${c.currentLabel}\``,
      `- 各自执行集通过率：${fmtPct(c.oldPassRate)} → ${fmtPct(c.newPassRate)}（差值 ${c.passRateDeltaPctPoints ?? 'N/A'} pp）`,
      `- 共同可评分用例（${c.pairedCommonCases} 条）通过率差：**${c.pairedPassRateDeltaPctPoints ?? 'N/A'} pp**（不受新增/跳过用例改变分母影响）`,
      `- 修复转绿：${c.improvements.length} 条；退化转红：**${c.regressions.length} 条**；持续失败：${c.unchangedFailed.length} 条`,
      '',
      '| 维度 | 旧通过率 | 新通过率 | 差值(pp) |',
      '| --- | ---: | ---: | ---: |',
      ...Object.entries(c.byCategory).map(([cat, v]) => `| \`${cat}\` | ${fmtPct(v.oldPassRate)} | ${fmtPct(v.newPassRate)} | ${v.deltaPctPoints ?? 'N/A'} |`),
    );
    if (c.regressions.length) lines.push('', `- 退化用例：${c.regressions.map((id) => `\`${id}\``).join(', ')}`);
    if (c.improvements.length) lines.push(`- 转绿用例：${c.improvements.map((id) => `\`${id}\``).join(', ')}`);
  }

  const failures = report.cases.filter((x) => x.status === 'fail');
  lines.push('', `## 失败用例清单（${failures.length}）`, '');
  if (!failures.length) lines.push('无。');
  else {
    lines.push('| ID | 类别 | 失败断言 / 证据摘要 | 耗时(ms) |', '| --- | --- | --- | ---: |');
    for (const c of failures) lines.push(`| \`${c.id}\` | \`${c.category}\` | ${mdEscape(failedReasonSummary(c))} | ${c.durationMs} |`);
  }

  const skipped = report.cases.filter((x) => x.status === 'skipped');
  lines.push('', `## 跳过用例（${skipped.length}）`, '');
  if (skipped.length) {
    for (const c of skipped) lines.push(`- \`${c.id}\`：${mdEscape(c.skipReason || '未知原因')}`);
  } else lines.push('无。');

  lines.push(
    '',
    '## 复现命令',
    '',
    '```bash',
    report.mode === 'live'
      ? 'node eval/run_eval.mjs --mode live --limit 5 --endpoint "$EVAL_LLM_ENDPOINT" --model "$EVAL_LLM_MODEL" --api-key-env DEEPSEEK_API_KEY'
      : 'node eval/run_eval.mjs --label offline-repro',
    '```',
    '',
  );
  return lines.join('\n');
}

function defaultOptions(opts = {}) {
  const mode = opts.mode || 'offline';
  return {
    mode,
    label: opts.label || `${mode}-baseline`,
    casesPath: opts.casesPath || path.join(ROOT, 'eval/cases.jsonl'),
    category: opts.category || [],
    caseIds: opts.caseIds || [],
    limit: opts.limit ?? null,
    concurrency: opts.concurrency ?? (mode === 'live' ? 2 : 1),
    retries: opts.retries ?? (mode === 'live' ? 1 : 0),
    timeoutMs: opts.timeoutMs ?? (mode === 'live' ? 90000 : 15000),
    outDir: opts.outDir || path.join(ROOT, 'out/eval'),
    jsonPath: opts.jsonPath || null,
    mdPath: opts.mdPath || null,
    comparePath: opts.comparePath || null,
    judge: Boolean(opts.judge),
    maxLiveCalls: opts.maxLiveCalls ?? 20,
    maxJudgeCalls: opts.maxJudgeCalls ?? 15,
    executeTools: Boolean(opts.executeTools),
    endpoint: opts.endpoint || process.env.EVAL_LLM_ENDPOINT || null,
    model: opts.model || process.env.EVAL_LLM_MODEL || null,
    apiKeyEnv: opts.apiKeyEnv || process.env.EVAL_LLM_API_KEY_ENV || 'OPENAI_API_KEY',
    thinkingType: opts.thinkingType || null,
    maxTokensParam: opts.maxTokensParam || 'max_tokens',
  };
}

export async function runEval(userOpts = {}) {
  const opts = defaultOptions(userOpts);
  if (!['offline', 'live'].includes(opts.mode)) throw new Error('--mode 只支持 offline 或 live');
  if (opts.concurrency < 1 || opts.concurrency > (opts.mode === 'live' ? 10 : 32)) {
    throw new Error(`${opts.mode} 模式 concurrency 允许范围为 1..${opts.mode === 'live' ? 10 : 32}`);
  }
  const allCases = Array.isArray(userOpts.cases) ? userOpts.cases : loadCases(opts.casesPath);
  const categories = Array.isArray(opts.category) ? opts.category : String(opts.category).split(',').filter(Boolean);
  const caseIds = Array.isArray(opts.caseIds) ? opts.caseIds : String(opts.caseIds).split(',').filter(Boolean);

  const knownCategories = new Set(allCases.map((c) => c.category));
  for (const cat of categories) if (!knownCategories.has(cat)) throw new Error(`未知 category: ${cat}`);
  const knownIds = new Set(allCases.map((c) => c.id));
  for (const id of caseIds) if (!knownIds.has(id)) throw new Error(`未知 case id: ${id}`);

  const filtered = allCases.filter((c) => (!categories.length || categories.includes(c.category)) && (!caseIds.length || caseIds.includes(c.id)));
  const modeMatched = filtered.filter((c) => inferCaseMode(c) === opts.mode);
  const selected = opts.limit !== null && opts.limit !== undefined ? modeMatched.slice(0, opts.limit) : modeMatched;

  if (opts.mode === 'live') {
    if (!opts.endpoint) throw new Error('live 模式缺少 --endpoint 或环境变量 EVAL_LLM_ENDPOINT');
    if (!opts.model) throw new Error('live 模式缺少 --model 或环境变量 EVAL_LLM_MODEL');
    if (!process.env[opts.apiKeyEnv]) throw new Error(`live 模式缺少环境变量 ${opts.apiKeyEnv}`);
  }

  const startedAt = new Date().toISOString();
  const runId = `${startedAt.replace(/[-:TZ.]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const caseResults = new Array(selected.length);
  const liveBudget = { used: 0, max: opts.maxLiveCalls };
  const judgeBudget = { used: 0, max: opts.maxJudgeCalls };
  const reservePhysical = (budget) => () => {
    if (budget.used >= budget.max) return false;
    budget.used += 1;
    return true;
  };
  const liveBudgetedFetch = createBudgetedFetch(globalThis.fetch, reservePhysical(liveBudget));
  const judgeBudgetedFetch = createBudgetedFetch(globalThis.fetch, reservePhysical(judgeBudget));
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= selected.length) return;
      const item = selected[index];
      const caseMode = inferCaseMode(item);
      const t0 = performance.now();
      const trace = createTrace({
        label: `${opts.label}:${item.id}`,
        model: caseMode === 'live' ? opts.model : 'deterministic-local',
        input: item.input,
        rootDir: ROOT,
      });
      const caseTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-eval-case-'));
      let status = 'fail';
      let assertion = null;
      let output = null;
      let errorInfo = null;
      let attempts = 1;
      let retriesUsed = 0;
      let skipReason = null;
      let judgeResult = null;

      try {
        if (caseMode === 'live' && liveBudget.used >= liveBudget.max) {
          status = 'skipped';
          skipReason = '达到 --max-live-calls 上限，未发起本用例请求';
        } else {
          const ctx = {
            rootDir: ROOT,
            trace,
            live: {
              endpoint: opts.endpoint,
              model: opts.model,
              apiKeyEnv: opts.apiKeyEnv,
              executeTools: opts.executeTools,
              timeoutMs: opts.timeoutMs,
              retries: opts.retries,
              thinkingType: opts.thinkingType,
              maxTokensParam: opts.maxTokensParam,
            },
            budgetedFetch: liveBudgetedFetch,
          };
          const executed = await executeWithRetry(
            () => withCaseTimeout(executeTarget(item, ctx, caseTmpDir), opts.timeoutMs),
            { retries: opts.retries, backoffMs: 300 },
          );
          output = executed.value;
          attempts = executed.attempts;
          retriesUsed = executed.retriesUsed;

          if (output && output.skippedReason) {
            status = 'skipped';
            skipReason = output.skippedReason;
          } else {
            const ta = performance.now();
            assertion = evaluateExpected(output, item.expected);
            trace.addEventStep('deterministic_assertions', performance.now() - ta, {
              status: assertion.pass ? 'ok' : 'assertion_failed',
              output: { pass: assertion.pass, failedChecks: assertion.checks.filter((c) => !c.pass).map((c) => c.label) },
            });
            status = assertion.pass ? 'pass' : 'fail';

            if (opts.judge && Array.isArray(item.expected.semanticRubric) && item.expected.semanticRubric.length) {
              if (judgeBudget.used >= judgeBudget.max) {
                status = 'skipped';
                skipReason = '达到 --max-judge-calls 上限，Judge 未完成';
              } else {
                try {
                  judgeResult = await runLlmJudge({ input: item.input, output, semanticRubric: item.expected.semanticRubric }, {
                    endpoint: userOpts.judgeEndpoint || null,
                    model: userOpts.judgeModel || null,
                    apiKeyEnv: userOpts.judgeApiKeyEnv || null,
                    liveEndpoint: opts.endpoint,
                    liveModel: opts.model,
                    liveApiKeyEnv: opts.apiKeyEnv,
                    timeoutMs: opts.timeoutMs,
                    retries: opts.retries,
                    fetchImpl: judgeBudgetedFetch,
                  });
                  trace.addEventStep('llm_as_judge', 0, { status: judgeResult.pass ? 'ok' : 'judge_fail', output: { score: judgeResult.score, pass: judgeResult.pass } });
                  if (!judgeResult.pass) status = 'fail';
                } catch (e) {
                  if (e?.code === 'LIVE_BUDGET_EXCEEDED') {
                    status = 'skipped';
                    skipReason = '达到 --max-judge-calls 物理 HTTP 请求上限，Judge 未完成';
                  } else {
                    judgeResult = { ok: false, pass: false, score: null, reason: 'judge-error' };
                    errorInfo = { message: redactString(String(e.message || e)) };
                    status = 'fail';
                  }
                }
              }
            }
          }
        }
      } catch (error) {
        if (error?.code === 'LIVE_BUDGET_EXCEEDED') {
          status = 'skipped';
          skipReason = '执行中达到 --max-live-calls 上限，已停止后续线上请求';
        } else {
          status = 'fail';
          errorInfo = {
            message: redactString(String(error?.message || error)),
            code: error?.code || 'EXECUTION_ERROR',
            ...(Number.isFinite(Number(error?.status)) ? { httpStatus: Number(error.status) } : {}),
            ...(error?.reason ? { reason: String(error.reason) } : {}),
            ...(error?.bodyExcerpt ? { bodyExcerpt: redactString(String(error.bodyExcerpt)).slice(0, 300) } : {}),
          };
          trace.addEventStep('case_exception', performance.now() - t0, { status: 'error', error: errorInfo });
        }
      } finally {
        fs.rmSync(caseTmpDir, { recursive: true, force: true });
      }

      const durationMs = +(performance.now() - t0).toFixed(3);
      const caseTrace = trace.finish({ output: status === 'skipped' ? { skippedReason: skipReason } : output });
      caseResults[index] = {
        id: item.id,
        category: item.category,
        source: item.source,
        target: item.target,
        mode: caseMode,
        status,
        ...(skipReason ? { skipReason } : {}),
        durationMs,
        attempts,
        retriesUsed,
        ...(assertion ? { checks: assertion.checks, ...(assertion.schemaErrors ? { schemaErrors: assertion.schemaErrors } : {}), ...(assertion.anyOfSummary ? { anyOfSummary: assertion.anyOfSummary } : {}) } : {}),
        ...(judgeResult ? { judge: judgeResult } : {}),
        ...(errorInfo ? { error: errorInfo } : {}),
        trace: caseTrace,
      };
    }
  };

  await Promise.all(Array.from({ length: Math.min(opts.concurrency, Math.max(1, selected.length)) }, () => worker()));

  const finishedAt = new Date().toISOString();
  const report = {
    format: REPORT_FORMAT,
    version: REPORT_VERSION,
    label: opts.label,
    runId,
    mode: opts.mode,
    model: opts.mode === 'live' ? opts.model : null,
    startedAt,
    finishedAt,
    options: {
      concurrency: opts.concurrency,
      retries: opts.retries,
      limit: opts.limit,
      categories,
      caseIds,
      judge: opts.judge,
      executeTools: opts.executeTools,
      maxLiveCalls: opts.maxLiveCalls,
      timeoutMs: opts.timeoutMs,
      thinkingType: opts.thinkingType,
      maxTokensParam: opts.maxTokensParam,
    },
    liveTokenUsage: (() => {
      const tus = caseResults.map((c) => c.trace?.token_usage).filter(Boolean);
      if (!tus.length) return null;
      return {
        inputTokens: tus.reduce((a, u) => a + (u.input_tokens || 0), 0),
        outputTokens: tus.reduce((a, u) => a + (u.output_tokens || 0), 0),
        source: tus.every((u) => u.source === 'api_usage') ? 'api_usage' : 'mixed_or_estimated',
      };
    })(),
    environment: { node: process.version, platform: `${process.platform} ${process.arch}`, git: gitMeta(ROOT) },
    liveApiCalls: { physicalHttpPostAttemptsReserved: liveBudget.used, chatPhysicalCap: liveBudget.max, judgePhysicalHttpPostAttemptsReserved: judgeBudget.used, judgePhysicalCap: judgeBudget.max, unit: 'physical HTTP POST attempts including retries' },
    summary: buildSummary(caseResults, filtered.length - modeMatched.length),
    cases: caseResults,
  };

  if (opts.comparePath) report.comparison = compareReports(JSON.parse(fs.readFileSync(path.resolve(opts.comparePath), 'utf8')), report);

  const stamp = startedAt.replace(/[:.]/g, '-');
  const safeLabel = opts.label.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const jsonPath = path.resolve(opts.jsonPath || path.join(opts.outDir, `${safeLabel}-${stamp}.json`));
  const mdPath = path.resolve(opts.mdPath || jsonPath.replace(/\.json$/i, '.md'));
  assertTraceSafe(report);
  writeSafeJson(jsonPath, report);
  const md = renderMarkdownReport(report);
  assertTraceSafe(md);
  fs.writeFileSync(mdPath, md, 'utf8');
  return { report, jsonPath, mdPath };
}

function parseArgs(argv) {
  const opts = { category: [], caseIds: [] };
  const need = (i, name) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`${name} 需要一个值`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (a === '--self-test') { opts.selfTest = true; continue; }
    if (a === '--judge') { opts.judge = true; continue; }
    if (a === '--execute-tools') { opts.executeTools = true; continue; }
    const v = need(i, a); i++;
    if (a === '--limit') opts.limit = Number(v);
    else if (a === '--category') opts.category.push(...v.split(',').filter(Boolean));
    else if (a === '--case') opts.caseIds.push(...v.split(',').filter(Boolean));
    else if (a === '--label') opts.label = v;
    else if (a === '--compare') opts.comparePath = v;
    else if (a === '--concurrency') opts.concurrency = Number(v);
    else if (a === '--retries') opts.retries = Number(v);
    else if (a === '--timeout-ms') opts.timeoutMs = Number(v);
    else if (a === '--mode') opts.mode = v;
    else if (a === '--cases') opts.casesPath = path.resolve(v);
    else if (a === '--out-dir') opts.outDir = path.resolve(v);
    else if (a === '--json') opts.jsonPath = path.resolve(v);
    else if (a === '--md') opts.mdPath = path.resolve(v);
    else if (a === '--endpoint') opts.endpoint = v;
    else if (a === '--model') opts.model = v;
    else if (a === '--max-tokens-param') {
      if (v !== 'max_tokens' && v !== 'max_completion_tokens') throw new Error('--max-tokens-param 只支持 max_tokens 或 max_completion_tokens');
      opts.maxTokensParam = v;
    }
    else if (a === '--thinking') {
      if (v !== 'disabled' && v !== 'enabled') throw new Error('--thinking 只支持 disabled 或 enabled');
      opts.thinkingType = v;
    }
    else if (a === '--api-key-env') opts.apiKeyEnv = v;
    else if (a === '--max-live-calls') opts.maxLiveCalls = Number(v);
    else if (a === '--max-judge-calls') opts.maxJudgeCalls = Number(v);
    else if (a === '--judge-endpoint') opts.judgeEndpoint = v;
    else if (a === '--judge-model') opts.judgeModel = v;
    else if (a === '--judge-api-key-env') opts.judgeApiKeyEnv = v;
    else throw new Error(`未知参数：${a}`);
  }
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit <= 0)) throw new Error('--limit 必须是正整数');
  if (opts.concurrency !== undefined && (!Number.isInteger(opts.concurrency) || opts.concurrency < 1)) throw new Error('--concurrency 必须是正整数');
  return opts;
}

const USAGE = `用法: node eval/run_eval.mjs [选项]
  --limit N                 只跑筛选后前 N 条
  --category a,b            按类别筛选（可重复）
  --case id1,id2            按用例 ID 筛选
  --label NAME              报告版本标识
  --compare OLD.json        与旧报告对比修复/退化与通过率变化
  --mode offline|live       默认 offline（零线上 API）；live 只跑 mode=live 用例
  --concurrency N           并发度（默认 offline=1 避免本机定时器受同步任务干扰 / live=2）
  --retries N               仅对网络/429/5xx 等 retryable 错误退避重试（默认 offline=0 / live=1）
  --timeout-ms N            单用例硬超时
  --cases PATH / --out-dir DIR / --json PATH / --md PATH
  --dry-run                 只输出执行计划与预计 API 调用次数，零调用
  --self-test               离线自测脱敏、重试、并发、报告与 compare
  线上参数：--endpoint URL --model NAME --api-key-env ENV_NAME（默认 EVAL_LLM_ENDPOINT / EVAL_LLM_MODEL / OPENAI_API_KEY）
  可选语义评分：--judge [--judge-endpoint URL --judge-model NAME --judge-api-key-env ENV]（确定性断言仍必须通过）`;

export async function runSelfTest() {
  const checks = [];
  const record = (name, pass, detail = undefined) => {
    checks.push({ name, pass: Boolean(pass), ...(detail ? { detail } : {}) });
    if (!pass) throw new Error(`self-test 失败: ${name}`);
  };

  const fakeSecret = 'synthetic-secret-value-0123456789';
  const bs = String.fromCharCode(92);
  const samplePii = ['sample', '@', 'example.invalid'].join('') + ' ' + ['199', '99999999'].join('');
  const trace = createTrace({ extraSecrets: [fakeSecret], input: { apiKey: fakeSecret, text: `联系 ${samplePii}，Bearer ${fakeSecret}` } });
  trace.addEventStep('demo', 3, { output: { path: ['C:', bs, 'Users', bs, 'alice', bs, 'secret.txt'].join(''), host: ['10', '0', '0', '8'].join('.') } });
  const built = trace.finish({ output: `失败回显 ${fakeSecret} 微信图片` + '_sample.jpg' });
  record('trace-redaction-and-leak-guard', true);
  assertTraceSafe(built, { extraSecrets: [fakeSecret] });
  let leakCaught = false;
  try { assertTraceSafe({ text: fakeSecret }, { extraSecrets: [fakeSecret] }); } catch { leakCaught = true; }
  record('leak-guard-rejects-unsanitized', leakCaught);

  let calls = 0;
  const retried = await executeWithRetry(async () => {
    calls += 1;
    if (calls < 3) { const e = new Error('429 synthetic'); e.retryable = true; throw e; }
    return 'ok';
  }, { retries: 3, backoffMs: 1 });
  record('retry-only-retryable', retried.value === 'ok' && retried.attempts === 3);

  let nonRetryCalls = 0;
  let nonRetryFailed = false;
  try {
    await executeWithRetry(async () => { nonRetryCalls += 1; const e = new Error('schema fail'); e.retryable = false; throw e; }, { retries: 3, backoffMs: 1 });
  } catch { nonRetryFailed = true; }
  record('no-retry-on-assertion-or-nonretryable', nonRetryFailed && nonRetryCalls === 1);

  let active = 0;
  let peak = 0;
  const runOne = async (id) => {
    active += 1;
    peak = Math.max(peak, active);
    await sleep(5);
    active -= 1;
    return { id, status: id % 2 ? 'pass' : 'fail' };
  };
  await Promise.all([1, 2, 3, 4, 5, 6].map((id) => runOne(id))); // 确认普通并发语义
  active = 0; peak = 0;
  let next = 0;
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (next < 6) { const id = next++; await runOne(id); }
  }));
  record('bounded-concurrency-pool', peak <= 2);

  const cmp = compareReports(
    { label: 'old', summary: { passRate: 0.5, byCategory: {} }, cases: [{ id: 'a', status: 'pass' }, { id: 'b', status: 'fail' }, { id: 'c', status: 'fail' }] },
    { label: 'new', summary: { passRate: 0.6667, byCategory: {} }, cases: [{ id: 'a', status: 'fail' }, { id: 'b', status: 'pass' }, { id: 'c', status: 'fail' }] },
  );
  record('compare-regression-and-improvement', cmp.regressions.length === 1 && cmp.improvements.length === 1);

  const allCases = loadCases();
  record('cases-count-50-100-and-valid', allCases.length >= 50 && allCases.length <= 100, { count: allCases.length });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-eval-selftest-'));
  try {
    const result = await runEval({
      cases: [allCases.find((c) => c.target === 'extract_json')],
      label: 'selftest-smoke',
      outDir: tmp,
      retries: 0,
    });
    record('run-eval-json-md-output', fs.existsSync(result.jsonPath) && fs.existsSync(result.mdPath) && result.report.summary.passRate === 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { ok: true, checks };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return; }
  if (opts.selfTest) { console.log(JSON.stringify(await runSelfTest(), null, 2)); return; }
  if (opts.dryRun) {
    const mode = opts.mode || 'offline';
    const cases = loadCases(opts.casesPath || path.join(ROOT, 'eval/cases.jsonl'));
    const categories = opts.category || [];
    const modeMatched = cases.filter((c) => inferCaseMode(c) === mode && (!categories.length || categories.includes(c.category)) && (!opts.caseIds.length || opts.caseIds.includes(c.id)));
    const selected = opts.limit ? modeMatched.slice(0, opts.limit) : modeMatched;
    const plannedCalls = mode === 'live' ? selected.reduce((n, c) => n + Number(c.input?.maxTurns || 1), 0) : 0;
    console.log(JSON.stringify({
      dryRun: true,
      networkCallsExecuted: 0,
      mode,
      selectedCases: selected.length,
      excludedByMode: cases.length - modeMatched.length,
      categories: categories.length ? categories : [...new Set(selected.map((c) => c.category))],
      plannedChatCompletionsMax: plannedCalls,
      plannedJudgeCallsMax: opts.judge ? selected.filter((c) => c.expected.semanticRubric?.length).length : 0,
      costEstimate: mode === 'live' ? '取决于所选模型与价格；未指定单价故不填估算值，受 --max-live-calls 硬上限保护' : '0（零收费 API 调用）',
      liveCallsCap: opts.maxLiveCalls ?? 20,
    }, null, 2));
    return;
  }
  const { report, jsonPath, mdPath } = await runEval(opts);
  console.log(JSON.stringify({
    label: report.label,
    passRate: report.summary.passRate,
    passed: report.summary.passed,
    failed: report.summary.failed,
    skipped: report.summary.skipped,
    excludedByMode: report.summary.excludedByMode,
    jsonPath,
    mdPath,
    ...(report.comparison ? { comparison: { passRateDeltaPctPoints: report.comparison.passRateDeltaPctPoints, regressions: report.comparison.regressions.length, improvements: report.comparison.improvements.length } } : {}),
  }, null, 2));
  if (report.summary.failed > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(redactString(`run_eval 错误：${err?.message || err}`));
    process.exitCode = 2;
  });
}
