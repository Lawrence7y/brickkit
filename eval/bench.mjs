#!/usr/bin/env node
/**
 * BrickKit 端到端延迟与成本压测（local MCP 工具链 / live OpenAI-compatible LLM）。
 * 零新增依赖；成本单价默认 null，绝不内置猜测单价。
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { createMcpServer } from '../src/mcp/server.js';
import { assertSafeRemoteEndpoint, resolveChatEndpoint, estimateTokensFromText, computeCostFromUsage } from './llm-http.mjs';
import { normalizeTokenUsage, redactString, assertTraceSafe, writeSafeJson } from './trace.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BENCH_FORMAT = 'brickkit-latency-cost-bench';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function percentile(values, p) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const pos = (nums.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const val = lo === hi ? nums[lo] : nums[lo] + (nums[hi] - nums[lo]) * (pos - lo);
  return +val.toFixed(2);
}

function pctRate(n, d) {
  return d ? +(n / d).toFixed(4) : null;
}

function buildLocalJobs(server, profiles) {
  void server;
  const all = {
    short: { name: 'catalog_search', makeArgs: (i) => ({ query: ['2x4', '3001', 'snot', '斜砖'][i % 4], limit: 10 }) },
    medium: { name: 'model_validate', makeArgs: () => ({ modelPath: 'examples/cottage.brick.json' }) },
    long: { name: 'model_validate', makeArgs: () => ({ modelPath: 'examples/mecha.brick.json', seamAudit: true, motionAudit: true }) },
  };
  return profiles.map((p) => ({ profile: p, name: all[p].name, argsFor: all[p].makeArgs }));
}

function buildLivePromptSpecs(server, profiles) {
  const brief = server.tools.slice(0, 20).map((t) => `${t.name}: ${t.description}`).join('\n');
  const longCatalog = JSON.stringify(server.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), null, 0);
  const longContext = Array.from({ length: 4 }, (_, i) => `[工具目录片段 ${i + 1}]\n${longCatalog}`).join('\n');
  const specs = {
    short: {
      profile: 'short',
      maxTokens: 128,
      user: `只输出下一步工具调用的 JSON（{"name":"...","arguments":{...}}），不要解释。用户问：红色在 LDraw 色号表里对应什么？\n可用工具摘要：\n${server.tools.slice(0, 4).map((t) => `${t.name}(${t.description.slice(0, 40)})`).join('\n')}`,
    },
    medium: {
      profile: 'medium',
      maxTokens: 256,
      user: `你是 BrickKit 重建 Agent。根据以下工作流约束给出接下来 3 个工具调用（JSON 数组，每项含 name 与 arguments），不要执行：\n照片清单已建档，但顶视照片掩膜出现 subject-marginal；模型刚改完左侧模块。\n约束：先确认掩膜/机位，不捏造三维坐标，修改后必须 model_validate 与 diff_run 双门槛。\n工具说明：\n${brief}`,
    },
    long: {
      profile: 'long',
      maxTokens: 512,
      user: `请基于下面的完整 MCP 工具契约，为一个包含 SNOT 侧甲与可开合舱门的模型制定“局部精修 + 机构验证 + 六视角对账”的执行计划。输出紧凑 JSON，最多 8 步，每步写 name、关键 arguments 和预期检查字段。不要杜撰工具名。\n\n${longContext}`,
    },
  };
  return profiles.map((p) => specs[p]);
}

async function localMcpCall(server, job, index, timeoutMs) {
  const t0 = performance.now();
  const args = job.argsFor(index);
  let timer = null;
  try {
    const result = await Promise.race([
      Promise.resolve(server.handleMessage({
        jsonrpc: '2.0', id: `${job.profile}-${index}`, method: 'tools/call', params: { name: job.name, arguments: args },
      })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('local MCP 超时'), { isTimeout: true })), timeoutMs);
      }),
    ]);
    const latencyMs = +(performance.now() - t0).toFixed(3);
    const structured = result?.result?.structuredContent;
    const ok = !result?.error && result?.result?.isError !== true && structured?.ok !== false;
    return {
      ok, timeout: false, statusCode: result?.error ? 400 : 200, latencyMs, ttftMs: null, firstByteMs: null,
      tokenSource: 'n/a (non-LLM local tool path)', inputTokens: null, outputTokens: null,
      cost: 0, costBasis: 'no model API call', attempts: 1,
      ...(ok ? {} : { errorReason: result?.error?.message || structured?.error || 'tool-ok-false' }),
    };
  } catch (error) {
    return {
      ok: false, timeout: Boolean(error?.isTimeout), statusCode: null, latencyMs: +(performance.now() - t0).toFixed(3),
      ttftMs: null, firstByteMs: null, tokenSource: 'n/a', inputTokens: null, outputTokens: null,
      cost: null, costBasis: 'failed local request', attempts: 1, errorReason: redactString(String(error?.message || error)),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function extractDeltaText(json) {
  const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
  const delta = choice?.delta || choice?.message || {};
  let text = '';
  if (typeof delta.content === 'string') text += delta.content;
  if (Array.isArray(delta.content)) text += delta.content.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('');
  const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
  const hasToolDelta = toolCalls.some((tc) => tc?.function?.name || tc?.function?.arguments);
  return { text, hasOutput: Boolean(text) || hasToolDelta };
}

function consumeSseBlock(block, state, timing) {
  const dataLines = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  if (!dataLines.length) return false;
  const data = dataLines.join('\n');
  if (data === '[DONE]') { state.done = true; return true; }
  let json;
  try { json = JSON.parse(data); } catch { state.malformedEvents += 1; return false; }
  if (timing.firstEventMs === null) timing.firstEventMs = +(performance.now() - timing.t0).toFixed(3);
  const u = normalizeTokenUsage(json.usage);
  if (u) state.usage = json.usage;
  const { text, hasOutput } = extractDeltaText(json);
  if (text) state.outputText += text;
  if (hasOutput && timing.ttftMs === null) timing.ttftMs = +(performance.now() - timing.t0).toFixed(3);
  return false;
}

async function liveHttpCallOnce({ endpoint, apiKey, model, promptSpec, opts }) {
  assertSafeRemoteEndpoint(endpoint);
  const url = resolveChatEndpoint(endpoint);
  const messages = opts.promptOverride
    ? opts.promptOverride(promptSpec)
    : [{ role: 'system', content: '你是 BrickKit 工具规划器，只输出简洁、合法的 JSON 工具计划，不输出多余寒暄。' }, { role: 'user', content: promptSpec.user }];
  let userContent;
  if (opts.image) {
    const ext = path.extname(opts.image).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
    const dataUri = `data:${mime};base64,${fs.readFileSync(opts.image).toString('base64')}`;
    userContent = [
      { type: 'text', text: promptSpec.user },
      { type: 'image_url', image_url: { url: dataUri } },
    ];
  }
  const finalMessages = opts.image && !opts.promptOverride ? [messages[0], { role: 'user', content: userContent }] : messages;
  const maxTokens = opts.maxTokens || promptSpec.maxTokens;
  const body = {
    model,
    messages: finalMessages,
    stream: opts.stream,
    temperature: 0,
    [opts.maxTokensParam || 'max_tokens']: maxTokens,
    ...(opts.stream && opts.streamUsage ? { stream_options: { include_usage: true } } : {}),
    ...(opts.thinkingType ? { thinking: { type: opts.thinkingType } } : {}),
  };

  const maxAttempts = (opts.retries || 0) + 1;
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const t0 = performance.now();
    const timing = { t0, ttftMs: null, firstByteMs: null, firstEventMs: null };
    const state = { outputText: '', usage: null, done: false, malformedEvents: 0 };
    let timedOut = false;
    let timer = setTimeout(() => {
      timedOut = true;
      try { controller.abort(); } catch { /* ignore */ }
    }, opts.timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const statusCode = Number(response.status);
      if (!response.ok) {
        const errText = (await response.text()).slice(0, 300);
        const err = new Error(`HTTP ${statusCode}`);
        err.statusCode = statusCode;
        err.bodyExcerpt = redactString(errText);
        err.retryable = statusCode === 429 || statusCode >= 500;
        throw err;
      }

      const contentType = String(response.headers.get('content-type') || '');
      let isStream = opts.stream && (contentType.includes('text/event-stream') || !contentType.includes('application/json'));
      let e2eMs;
      if (isStream && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf8');
        let buf = '';
        let endedByDone = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (timing.firstByteMs === null) timing.firstByteMs = +(performance.now() - t0).toFixed(3);
          buf += decoder.decode(value, { stream: true });
          let sep;
          while ((sep = buf.search(/\r?\n\r?\n/)) >= 0) {
            const sepLen = buf.slice(sep).match(/^\r?\n\r?\n/)[0].length;
            const block = buf.slice(0, sep);
            buf = buf.slice(sep + sepLen);
            if (consumeSseBlock(block, state, timing)) { endedByDone = true; break; }
          }
          if (endedByDone) break;
        }
        if (!state.done && buf.trim()) consumeSseBlock(buf, state, timing);
        e2eMs = +(performance.now() - t0).toFixed(3);
        if (state.done) { try { await reader.cancel(); } catch { /* ignore */ } }
        void endedByDone;
      } else {
        // 非流式请求，或服务端忽略 stream=true 返回 JSON：TTFT 诚实记 null。
        const raw = await response.text();
        isStream = false;
        e2eMs = +(performance.now() - t0).toFixed(3);
        try {
          const json = JSON.parse(raw);
          if (json.usage) state.usage = json.usage;
          const c = json?.choices?.[0]?.message?.content;
          state.outputText = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b?.text || '').join('') : '');
        } catch {
          state.malformedEvents += 1;
        }
      }
      clearTimeout(timer);
      timer = null;

      const norm = normalizeTokenUsage(state.usage);
      const tokenSource = norm ? 'api_usage' : 'estimated';
      const inputTokens = norm ? norm.input_tokens : estimateTokensFromText(finalMessages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n'));
      const outputTokens = norm ? norm.output_tokens : estimateTokensFromText(state.outputText);
      const cost = computeCostFromUsage({ input_tokens: inputTokens, output_tokens: outputTokens }, opts.prices);
      return {
        ok: true, timeout: false, statusCode, latencyMs: e2eMs,
        ttftMs: opts.stream && isStream ? timing.ttftMs : null,
        firstByteMs: timing.firstByteMs, firstEventMs: timing.firstEventMs,
        inputTokens, outputTokens, tokenSource,
        cost, costBasis: cost === null ? 'price-not-configured' : (tokenSource === 'api_usage' ? 'api_usage*price' : 'estimated_tokens*price'),
        attempts: attempt, malformedEvents: state.malformedEvents, responseChars: state.outputText.length,
        cacheHitTokens: (() => {
          const v = state.usage?.prompt_cache_hit_tokens ?? state.usage?.prompt_tokens_details?.cached_tokens;
          return Number.isFinite(Number(v)) ? Number(v) : null;
        })(),
        cacheMissTokens: (() => {
          const v = state.usage?.prompt_cache_miss_tokens;
          if (Number.isFinite(Number(v))) return Number(v);
          const p = Number(state.usage?.prompt_tokens);
          const cached = state.usage?.prompt_tokens_details?.cached_tokens;
          return Number.isFinite(p) && Number.isFinite(Number(cached)) ? Math.max(0, p - Number(cached)) : null;
        })(),
      };
    } catch (error) {
      const latencyMs = +(performance.now() - t0).toFixed(3);
      const isTimeout = timedOut || error?.name === 'AbortError';
      const retryable = !isTimeout && (error?.retryable === true || error?.name === 'TypeError');
      if (retryable && attempt < maxAttempts) {
        last = error;
        await sleep(Math.min(2000, 250 * (2 ** (attempt - 1))));
        continue;
      }
      return {
        ok: false, timeout: isTimeout, statusCode: error?.statusCode || null, latencyMs,
        ttftMs: timing.ttftMs, firstByteMs: timing.firstByteMs, firstEventMs: timing.firstEventMs,
        inputTokens: null, outputTokens: null, tokenSource: 'none (failed before complete usage)',
        cost: null, costBasis: 'incomplete usage', attempts: attempt,
        errorReason: redactString(error?.statusCode ? `${error.message}: ${error.bodyExcerpt || ''}` : String(error?.message || error)),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw last;
}

function aggregateCell(rows, plannedCount, wallMs, currency, pricesConfigured) {
  const okRows = rows.filter((r) => r.ok);
  const lat = okRows.map((r) => r.latencyMs);
  const ttft = okRows.map((r) => r.ttftMs).filter((v) => v !== null);
  const usageRows = okRows.filter((r) => r.tokenSource !== 'n/a (non-LLM local tool path)' && r.tokenSource !== 'n/a' && r.inputTokens !== null);
  const costRows = okRows.map((r) => r.cost).filter((v) => v !== null);
  const sumIn = usageRows.reduce((a, r) => a + r.inputTokens, 0);
  const sumOut = usageRows.reduce((a, r) => a + r.outputTokens, 0);
  const avgCost = costRows.length === okRows.length && okRows.length ? costRows.reduce((a, b) => a + b, 0) / okRows.length : (pricesConfigured && okRows.length ? null : (rows.length && rows[0].cost === 0 ? 0 : null));
  const costSourceKinds = [...new Set(okRows.map((r) => r.costBasis))];
  return {
    planned: plannedCount,
    started: rows.length,
    succeeded: okRows.length,
    failed: rows.length - okRows.length,
    timeouts: rows.filter((r) => r.timeout).length,
    retried: rows.filter((r) => (r.attempts || 1) > 1).length,
    e2eP50Ms: percentile(lat, 0.5),
    e2eP95Ms: percentile(lat, 0.95),
    e2eP99Ms: percentile(lat, 0.99),
    ttftP50Ms: percentile(ttft, 0.5),
    ttftP95Ms: percentile(ttft, 0.95),
    ttftSamples: ttft.length,
    errorRate: pctRate(rows.filter((r) => !r.ok).length, rows.length),
    timeoutRate: pctRate(rows.filter((r) => r.timeout).length, rows.length),
    wallTimeMs: +wallMs.toFixed(2),
    throughputRps: wallMs > 0 ? +(okRows.length / (wallMs / 1000)).toFixed(3) : null,
    tokenSource: usageRows.length ? (usageRows.every((r) => r.tokenSource === 'api_usage') ? 'api_usage' : 'mixed') : (okRows.length ? 'n/a' : 'none'),
    avgInputTokens: usageRows.length ? +(sumIn / usageRows.length).toFixed(1) : null,
    avgOutputTokens: usageRows.length ? +(sumOut / usageRows.length).toFixed(1) : null,
    costPerRequest: avgCost === null ? null : +avgCost.toFixed(8),
    costPer1000: avgCost === null ? null : +((avgCost * 1000).toFixed(4)),
    currency,
    costSource: avgCost === 0 ? '0 model API calls (local tool chain)' : costSourceKinds.join('+') || 'unavailable',
    promptCacheHitTokens: okRows.length && okRows.every((r) => r.cacheHitTokens !== undefined && r.cacheHitTokens !== null)
      ? okRows.reduce((a, r) => a + r.cacheHitTokens, 0) : null,
    promptCacheMissTokens: okRows.length && okRows.every((r) => r.cacheMissTokens !== undefined && r.cacheMissTokens !== null)
      ? okRows.reduce((a, r) => a + r.cacheMissTokens, 0) : null,
  };
}

function defaultBenchOptions(opts = {}) {
  const mode = opts.mode || 'local';
  const profiles = opts.profiles || ['short', 'medium', 'long'];
  const concurrency = opts.concurrency || (mode === 'live' ? [1] : [1, 5, 10]);
  let priceFile = {};
  if (opts.pricingFile) {
    priceFile = JSON.parse(fs.readFileSync(path.resolve(opts.pricingFile), 'utf8'));
  }
  const pfInput = priceFile.inputPer1M ?? priceFile.inputPerMtok ?? priceFile.inputPricePerMtok;
  const pfOutput = priceFile.outputPer1M ?? priceFile.outputPerMtok ?? priceFile.outputPricePerMtok;
  const pickInput = opts.inputPricePerMtok ?? pfInput;
  const pickOutput = opts.outputPricePerMtok ?? pfOutput;
  const cleanPrice = (v) => (v === undefined || v === null || (typeof v === 'string' && v.trim().startsWith('<')) ? null : Number(v));
  const inPriceVal = cleanPrice(pickInput);
  const outPriceVal = cleanPrice(pickOutput);
  const pricesGiven = inPriceVal !== null && outPriceVal !== null;
  const prices = pricesGiven ? { inputPerMtok: inPriceVal, outputPerMtok: outPriceVal } : null;
  const priceSourceVal = opts.priceSource ?? priceFile.source ?? priceFile.priceSource ?? null;
  const priceDateVal = opts.priceDate ?? priceFile.asOf ?? priceFile.priceDate ?? null;
  return {
    mode,
    label: opts.label || `${mode}-bench`,
    profiles,
    concurrency,
    requests: opts.requests ?? (mode === 'live' ? 2 : 10),
    maxRequests: opts.maxRequests ?? (mode === 'live' ? 30 : 200),
    maxCost: opts.maxCost ?? null,
    maxTokens: opts.maxTokens || null,
    timeoutMs: opts.timeoutMs ?? 60000,
    retries: opts.retries ?? 0,
    thinkingType: opts.thinkingType || null,
    maxTokensParam: opts.maxTokensParam || 'max_tokens',
    stream: opts.stream !== false,
    streamUsage: opts.streamUsage !== false,
    warmup: opts.warmup ?? (mode === 'live' ? 0 : 1),
    endpoint: opts.endpoint || process.env.EVAL_LLM_ENDPOINT || null,
    model: opts.model || process.env.EVAL_LLM_MODEL || null,
    apiKeyEnv: opts.apiKeyEnv || process.env.EVAL_LLM_API_KEY_ENV || 'OPENAI_API_KEY',
    apiKey: opts.apiKey || null, // 仅内部测试注入；CLI 不提供明文 key 参数
    image: opts.image || null,
    currency: opts.currency || priceFile.currency || 'USD',
    priceSource: priceSourceVal,
    priceDate: priceDateVal,
    cacheStatus: opts.cacheStatus || (mode === 'local' ? '进程内目录索引预热（warmup 后）；系统文件缓存为 warm' : 'unknown（客户端无法证明服务端前缀/KV cache 命中状态）'),
    prices,
    priceSourceConfigured: pricesGiven ? priceSourceVal : '未配置单价（本地工具链模型 API 成本为 0；线上未配置时成本为 null）',
    priceDateConfigured: pricesGiven ? priceDateVal : null,
    dryRun: Boolean(opts.dryRun),
    promptOverride: opts.promptOverride || null,
  };
}

export async function runBench(userOpts = {}) {
  const opts = defaultBenchOptions(userOpts);
  if (!['local', 'live'].includes(opts.mode)) throw new Error('--mode 只能是 local 或 live');
  for (const p of opts.profiles) if (!['short', 'medium', 'long'].includes(p)) throw new Error(`未知 profile: ${p}`);
  if (!opts.concurrency.length || opts.concurrency.some((c) => !Number.isInteger(c) || c < 1 || c > 10)) {
    throw new Error('--concurrency 只支持 1..10 的整数（防止默认打爆配额）');
  }
  if (!Number.isInteger(opts.requests) || opts.requests < 1) throw new Error('--requests 必须是正整数（每个 profile × concurrency 单元格）');
  if (!Number.isInteger(opts.maxRequests) || opts.maxRequests < 1) throw new Error('--max-requests 必须是正整数');

  if (opts.prices) {
    if (Object.values(opts.prices).some((v) => !Number.isFinite(v) || v < 0)) throw new Error('模型单价必须是非负有限数字（每百万 token）');
    if (!opts.priceSource || !opts.priceDate) throw new Error('提供单价时必须同时提供 --price-source 与 --price-date（防止无出处价格）');
  }
  if (opts.mode === 'live' && opts.maxCost !== null && !opts.prices) {
    throw new Error('设置 --max-cost 费用上限时必须同时配置输入/输出单价，否则无法计算成本；也可只用 --max-requests 限制调用次数');
  }

  const plannedCells = opts.profiles.length * opts.concurrency.length;
  const plannedRequests = plannedCells * opts.requests;
  if (opts.dryRun) {
    return {
      dryRun: true,
      networkCallsExecuted: 0,
      mode: opts.mode,
      profiles: opts.profiles,
      concurrency: opts.concurrency,
      requestsPerCell: opts.requests,
      plannedCells,
      plannedRequests,
      maxRequestsCap: opts.maxRequests,
      maxCostCap: opts.maxCost,
      currency: opts.currency,
      pricesConfigured: Boolean(opts.prices),
      model: opts.mode === 'live' ? opts.model : null,
      costNote: opts.mode === 'local' ? '0 模型 API 调用费用' : (opts.prices ? '受 --max-cost 与 --max-requests 双重限制' : '未提供单价：成本输出为 null，仅受 --max-requests 保护'),
    };
  }

  if (opts.mode === 'live') {
    if (!opts.endpoint || !opts.model) throw new Error('live 压测需要 --endpoint 与 --model（或 EVAL_LLM_ENDPOINT / EVAL_LLM_MODEL）');
    if (!opts.apiKey) opts.apiKey = process.env[opts.apiKeyEnv];
    if (!opts.apiKey) throw new Error(`缺少 API Key 环境变量 ${opts.apiKeyEnv}`);
  }

  const server = createMcpServer({ rootDir: ROOT });
  const localJobs = opts.mode === 'local' ? buildLocalJobs(server, opts.profiles) : null;
  const livePrompts = opts.mode === 'live' ? buildLivePromptSpecs(server, opts.profiles) : null;
  const imageMeta = opts.image && fs.existsSync(opts.image) ? {
    sha256: crypto.createHash('sha256').update(fs.readFileSync(opts.image)).digest('hex'),
    bytes: fs.statSync(opts.image).size,
  } : null;

  const startedAt = new Date().toISOString();
  const runId = `${startedAt.replace(/[-:TZ.]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const budget = { startedMeasured: 0, spentMeasured: 0, warmupRequests: 0, warmupSpent: 0, stoppedByMaxRequests: false, stoppedByCost: false };
  const cells = [];
  const requests = [];
  const promptSpecsByProfile = Object.fromEntries((livePrompts || localJobs || []).map((x) => [x.profile, x]));

  // Warmup 不计入分位数样本；live warmup 仍计入 maxRequests 与 maxCost 预算消耗。
  for (const p of opts.profiles) {
    for (let w = 0; w < opts.warmup; w++) {
      if (budget.warmupRequests >= opts.maxRequests) break;
      budget.warmupRequests += 1;
      const r = opts.mode === 'local'
        ? await localMcpCall(server, localJobs.find((j) => j.profile === p), w, opts.timeoutMs)
        : await liveHttpCallOnce({ endpoint: opts.endpoint, apiKey: opts.apiKey, model: opts.model, promptSpec: promptSpecsByProfile[p], opts });
      budget.warmupSpent += r.cost || 0;
    }
  }

  for (const profile of opts.profiles) {
    for (const conc of opts.concurrency) {
      const rows = [];
      let startedInCell = 0;
      let cursor = 0;
      const t0 = performance.now();
      const worker = async () => {
        for (;;) {
          if (cursor >= opts.requests) return;
          const index = cursor++;
          const spec = promptSpecsByProfile[profile];
          const estIn = opts.mode === 'live' ? estimateTokensFromText(String(spec?.user || '')) : 0;
          const effMaxTokens = opts.maxTokens || spec?.maxTokens || 512;
          const worstCost = opts.prices ? (estIn / 1e6) * opts.prices.inputPerMtok + (effMaxTokens / 1e6) * opts.prices.outputPerMtok : 0;

          if (budget.warmupRequests + budget.startedMeasured >= opts.maxRequests) {
            budget.stoppedByMaxRequests = true;
            continue;
          }
          if (opts.maxCost !== null && budget.warmupSpent + budget.spentMeasured + worstCost > opts.maxCost) {
            budget.stoppedByCost = true;
            continue;
          }
          budget.startedMeasured += 1;
          startedInCell += 1;
          const row = opts.mode === 'local'
            ? await localMcpCall(server, localJobs.find((j) => j.profile === profile), index, opts.timeoutMs)
            : await liveHttpCallOnce({ endpoint: opts.endpoint, apiKey: opts.apiKey, model: opts.model, promptSpec: spec, opts });
          budget.spentMeasured += row.cost || 0;
          rows.push(row);
          requests.push({
            profile, concurrency: conc, ok: row.ok, timeout: row.timeout,
            statusCode: row.statusCode, latencyMs: row.latencyMs, ttftMs: row.ttftMs,
            inputTokens: row.inputTokens, outputTokens: row.outputTokens, tokenSource: row.tokenSource,
            cost: row.cost, costBasis: row.costBasis, attempts: row.attempts,
            ...(row.errorReason ? { errorReason: String(row.errorReason).slice(0, 200) } : {}),
          });
        }
      };
      await Promise.all(Array.from({ length: conc }, () => worker()));
      const wallMs = performance.now() - t0;
      cells.push({
        profile, concurrency: conc,
        scheduledAfterCaps: startedInCell,
        ...aggregateCell(rows, opts.requests, wallMs, opts.currency, Boolean(opts.prices)),
      });
    }
  }

  const finishedAt = new Date().toISOString();
  const report = {
    format: BENCH_FORMAT,
    version: 1,
    label: opts.label,
    runId,
    mode: opts.mode,
    startedAt,
    finishedAt,
    model: opts.mode === 'live' ? opts.model : 'deterministic MCP tools (no LLM)',
    environment: {
      date: startedAt,
      node: process.version,
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      cpus: os.cpus()?.length || null,
      modelVersion: opts.mode === 'live' ? opts.model : 'working-tree',
      protocol: opts.mode === 'live' ? (opts.stream ? 'openai-compatible SSE stream' : 'openai-compatible non-stream JSON') : 'MCP tools/call in-process handleMessage',
      cacheStatus: opts.cacheStatus,
      thinkingMode: opts.thinkingType || 'provider-default',
      image: imageMeta ? { sha256: imageMeta.sha256, bytes: imageMeta.bytes } : null,
    },
    pricing: {
      currency: opts.currency,
      inputPerMtok: opts.prices?.inputPerMtok ?? null,
      outputPerMtok: opts.prices?.outputPerMtok ?? null,
      source: opts.priceSourceConfigured,
      priceDate: opts.priceDateConfigured,
      tokenSourceRule: '接口返回 usage → api_usage；缺失 usage 时按 CJK≈1.5字/token、其余≈4字节/token 估算 → estimated；本地非模型链路记 n/a',
      ttftDefinition: '从发起 HTTP 请求到收到首个非空 content 或 tool_call delta；非流式/非模型链路为 null（不按 headers 到达冒充 TTFT）',
    },
    parameters: {
      profiles: opts.profiles, concurrency: opts.concurrency, requestsPerCell: opts.requests,
      maxRequests: opts.maxRequests, maxCost: opts.maxCost, timeoutMs: opts.timeoutMs,
      retries: opts.retries, warmup: opts.warmup, stream: opts.stream, maxTokens: opts.maxTokens, thinkingType: opts.thinkingType,
    },
    totals: {
      plannedRequests: opts.plannedRequests || plannedRequests,
      warmupRequests: budget.warmupRequests,
      measuredStarted: budget.startedMeasured,
      measuredSucceeded: requests.filter((r) => r.ok).length,
      measuredFailed: requests.filter((r) => !r.ok).length,
      cappedOrBudgetSkipped: plannedRequests - budget.startedMeasured,
      stoppedByMaxRequests: budget.stoppedByMaxRequests,
      stoppedByCost: budget.stoppedByCost,
      spentMeasuredCost: opts.prices || opts.mode === 'local' ? +(budget.spentMeasured).toFixed(8) : null,
      spentIncludingWarmupCost: opts.prices || opts.mode === 'local' ? +(budget.spentMeasured + budget.warmupSpent).toFixed(8) : null,
      currency: opts.currency,
    },
    cells,
    requests,
  };
  assertTraceSafe(report);
  if (opts.jsonPath) writeSafeJson(opts.jsonPath, report);
  if (opts.mdPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.mdPath)), { recursive: true });
    fs.writeFileSync(path.resolve(opts.mdPath), renderBenchMarkdown(report), 'utf8');
  }
  return report;
}

function fmt(v, digits = 2) {
  return v === null || v === undefined ? 'N/A' : Number(v).toFixed(digits);
}

function fmtCost(v, currency) {
  if (v === null || v === undefined) return '待配置单价';
  return `${currency} ${v < 0.01 && v > 0 ? v.toExponential(2) : v.toFixed(4)}`;
}

export function renderBenchMarkdown(report, { includeLivePending = report.mode === 'local' } = {}) {
  const lines = [
    `# ${report.mode === 'local' ? '本地确定性工具链' : '线上模型'}延迟与成本压测报告`,
    '',
    `> ${report.mode === 'local' ? '**实测性质说明**：本表测量 BrickKit 进程内 MCP 工具链（handleMessage → schema 校验 → 工具 handler），未调用大模型 API，因此 TTFT 与 Token 记 N/A、模型 API 成本为 0。它**不能**替代线上 LLM 推理压测。线上 LLM 表格中未实测的档位或并发保留“待实测填充”，已实测部分单独标注样本量。' : '**线上模型实测**：TTFT 取首个非空 content/tool_call delta，非首字节到达时间；E2E 分位数只对成功请求统计，超时单独计入错误率与超时率。'}`,
    '',
    '## 测试环境与价格元信息',
    '',
    '| 项目 | 值 |',
    '| --- | --- |',
    `| 运行日期 | ${report.environment.date} |`,
    `| 模型 / 版本 | \`${report.model}\` |`,
    `| 协议 | ${report.environment.protocol} |`,
    `| 运行环境 | Node ${report.environment.node} · ${report.environment.os} · ${report.environment.cpus} 逻辑核 |`,
    `| 缓存状态 | ${report.environment.cacheStatus} |`,
    `| 思考模式 (thinking) | ${report.environment.thinkingMode || 'provider-default'} |`,
    `| API 缓存 Token 汇总 | ${report.cells.some((c) => c.promptCacheHitTokens !== null) ? report.cells.map((c) => `${c.profile}/c${c.concurrency}: hit=${c.promptCacheHitTokens}, miss=${c.promptCacheMissTokens}`).join('；') : 'N/A（非模型链路或接口未返回缓存 Token 字段）'} |`,
    `| 并发 / 抽样参数 | concurrency=[${report.parameters.concurrency.join(', ')}] · 每 (profile, 并发) 计划样本=${report.parameters.requestsPerCell} · warmup=${report.parameters.warmup} |`,
    `| 预算与保护 | maxRequests=${report.parameters.maxRequests}, maxCost=${report.parameters.maxCost ?? 'null'} (${report.pricing.currency}), timeout=${report.parameters.timeoutMs}ms, retries=${report.parameters.retries} |`,
    `| 单价（每百万 Token） | 输入 ${report.pricing.inputPerMtok ?? '未配置'} / 输出 ${report.pricing.outputPerMtok ?? '未配置'} ${report.pricing.currency} |`,
    `| 价格来源与日期 | ${report.pricing.source} · ${report.pricing.priceDate || 'N/A'} |`,
    `| Token 口径 | ${report.pricing.tokenSourceRule} |`,
    `| 预算截停情况 | started=${report.totals.measuredStarted}, succeeded=${report.totals.measuredSucceeded}, failed=${report.totals.measuredFailed}, capped=${report.totals.cappedOrBudgetSkipped}, stoppedByMaxRequests=${report.totals.stoppedByMaxRequests}, stoppedByCost=${report.totals.stoppedByCost} |`,
    '',
    `## ${report.mode === 'local' ? '本地工具链实测表' : '线上模型实测表'}`,
    '',
    '| 档位 | 并发 | 成功/已发起 | TTFT P50 / P95 (ms) | E2E P50 (ms) | E2E P95 (ms) | E2E P99 (ms) | 错误率 | 超时率 | 吞吐 (req/s) | 平均输入/输出 Token | Token 来源 | 单次成本 | 每千次成本 |',
    '| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: |',
  ];

  for (const c of report.cells) {
    const tokenPair = c.avgInputTokens === null ? 'N/A' : `${c.avgInputTokens} / ${c.avgOutputTokens}`;
    lines.push(`| ${c.profile} | ${c.concurrency} | ${c.succeeded}/${c.started} | ${c.ttftP50Ms === null ? 'N/A' : `${fmt(c.ttftP50Ms)} / ${fmt(c.ttftP95Ms)}`} | ${fmt(c.e2eP50Ms)} | ${fmt(c.e2eP95Ms)} | ${fmt(c.e2eP99Ms)} | ${c.errorRate === null ? 'N/A' : `${(c.errorRate * 100).toFixed(2)}%`} | ${c.timeoutRate === null ? 'N/A' : `${(c.timeoutRate * 100).toFixed(2)}%`} | ${fmt(c.throughputRps)} | ${tokenPair} | ${c.tokenSource} | ${c.costPerRequest === null ? fmtCost(null, report.pricing.currency) : (report.mode === 'local' ? '0（无模型 API）' : fmtCost(c.costPerRequest, report.pricing.currency))} | ${c.costPer1000 === null ? fmtCost(null, report.pricing.currency) : (report.mode === 'local' ? '0' : fmtCost(c.costPer1000, report.pricing.currency))} |`);
  }

  lines.push(
    '',
    '- 分位数算法：成功请求延迟升序后的线性插值（`index=(n-1)*p`）；超时/失败样本不混入成功延迟分位数，只反映在错误率与超时率。',
    '- 吞吐口径：每个 `(profile, 并发)` 独立压测，吞吐为该单元格墙钟时间内完成的**成功请求数 / 秒**；小样本（n<50）时 P99 接近最大值，正式报告建议提高 `--requests`。',
  );

  if (includeLivePending) {
    lines.push(
      '',
      '## 线上 LLM 端到端压测（待实测填充）',
      '',
      '> 本节尚未执行收费模型调用，严禁填入估算数字。配置真实模型单价与官方价格链接后运行下方命令，再把生成的 `docs/benchmark.live.md` 合并到此节。',
      '',
      '| 档位 | 并发 | 样本量 | TTFT P50 / P95 | E2E P50 / P95 / P99 | 错误率 / 超时率 | 吞吐 (req/s) | 输入/输出 Token（来源） | 单次 / 每千次成本 | 状态 |',
      '| --- | ---: | ---: | --- | --- | --- | ---: | --- | --- | --- |',
      ...[1, 5, 10].flatMap((conc) => ['short', 'medium', 'long'].map((p) => `| ${p} | ${conc} | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 | 待实测填充 |`)),
      '',
      '```bash',
      '# 1) 先做 dry-run（0 次 API 调用，检查计划与上限）',
      'npm run bench -- --mode live --dry-run --concurrency 1,5,10 --requests 10 --max-requests 90',
      '',
      '# 2) 保守小样本实测（Key 只通过环境变量读取；单价、来源、日期请按厂商官网当日价格填写）',
      'export EVAL_LLM_ENDPOINT="https://api.example.com/v1"   # 替换为真实 HTTPS endpoint',
      'export EVAL_LLM_MODEL="your-model-name"',
      'export EVAL_LLM_API_KEY_ENV="DEEPSEEK_API_KEY"',
      'npm run bench:live -- --api-key-env "$EVAL_LLM_API_KEY_ENV" --concurrency 1 --requests 5 --max-requests 15 --max-cost 2 \\',
      '  --input-price-per-mtok <官网输入价> --output-price-per-mtok <官网输出价> \\',
      '  --price-source "<官网价格页URL>" --price-date "<YYYY-MM-DD>" \\',
      '  --json out/bench/live-c1.json --md docs/benchmark.live.md',
      '',
      '# 3) 配额允许后跑 1/5/10 三档并发（先用 --max-cost 控制预算）',
      'npm run bench:live -- --api-key-env "$EVAL_LLM_API_KEY_ENV" --concurrency 1,5,10 --requests 10 --max-requests 90 --max-cost 5 \\',
      '  --input-price-per-mtok <官网输入价> --output-price-per-mtok <官网输出价> \\',
      '  --price-source "<官网价格页URL>" --price-date "<YYYY-MM-DD>" \\',
      '  --json out/bench/live-all.json --md docs/benchmark.live.md',
      '```',
    );
  }
  return lines.join('\n');
}

export async function runBenchSelfTest() {
  let received = 0;
  const counters = new Map();
  const openTimers = new Set();
  const server = http.createServer((req, res) => {
    received += 1;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body;
      try { body = JSON.parse(raw); } catch { res.writeHead(400).end('{}'); return; }
      const userMsg = body.messages?.findLast?.((m) => m.role === 'user')?.content || '';
      const text = typeof userMsg === 'string' ? userMsg : JSON.stringify(userMsg);
      const marker = (text.match(/__BK_BENCH_SELFTEST_[A-Z0-9_]+__/) || [])[0] || 'NORMAL';
      const seen = (counters.get(marker) || 0) + 1;
      counters.set(marker, seen);

      if (marker === '__BK_BENCH_SELFTEST_429_ONCE__' && seen === 1) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'synthetic rate limit' } }));
        return;
      }
      res.on('error', () => {});
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      res.write(': connected\n\n');
      const t1 = setTimeout(() => {
        if (marker === '__BK_BENCH_SELFTEST_HANG__') {
          try {
            res.write('data: {"id":"selftest","choices":[{"delta":{"content":"partial"}}]}\n\n');
          } catch { /* socket closed */ }
          return; // 故意不发剩余 chunk / [DONE] / end
        }
        res.write('data: {"id":"selftest","choices":[{"delta":{"content":"{\\"ok\\":"}}]}\n\n');
        const t2 = setTimeout(() => {
          res.write('data: {"id":"selftest","choices":[{"delta":{"content":"true}"}}]}\n\n');
          res.write('data: {"id":"selftest","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":12,"total_tokens":132}}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 15);
        openTimers.add(t2);
      }, 20);
      openTimers.add(t1);
      if (marker === '__BK_BENCH_SELFTEST_HANG__') {
        // 首个 chunk 已发出（TTFT 已产生），但永不发 DONE / end，用来验证 E2E 超时归类。
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const receivedBeforeDry = received;
    const dry = await runBench({
      mode: 'live', dryRun: true, endpoint, model: 'selftest-sse', apiKey: 'selftest-dummy-key',
      inputPricePerMtok: 1, outputPricePerMtok: 2, priceSource: 'self-test synthetic price (not vendor)', priceDate: 'self-test',
    });
    const dryMadeNoCalls = received === receivedBeforeDry;
    const mixed = await runBench({
      mode: 'live', label: 'selftest-mixed', endpoint, model: 'selftest-sse', apiKey: 'selftest-dummy-key',
      profiles: ['short'], concurrency: [3], requests: 12, maxRequests: 50,
      timeoutMs: 150, retries: 1, warmup: 0,
      inputPricePerMtok: 1, outputPricePerMtok: 2, priceSource: 'self-test synthetic price (not vendor)', priceDate: 'self-test',
      promptOverride: (spec) => {
        const key = `${spec.profile}`;
        void key;
        const n = (counters.get('__PROMPT_INDEX__') || 0) + 1;
        counters.set('__PROMPT_INDEX__', n);
        const marker = n === 2 ? '__BK_BENCH_SELFTEST_429_ONCE__' : (n === 6 ? '__BK_BENCH_SELFTEST_HANG__' : 'NORMAL');
        return [{ role: 'user', content: `${marker} synthetic prompt` }];
      },
    });
    const cell = mixed.cells[0];
    if (!dryMadeNoCalls || !dry.dryRun) throw new Error('dry-run 不应发起 HTTP 请求');
    if (!(cell.e2eP50Ms <= cell.e2eP95Ms && cell.e2eP95Ms <= cell.e2eP99Ms)) throw new Error('E2E 分位数顺序错误');
    if (cell.ttftP50Ms === null || cell.ttftP50Ms <= 0) throw new Error('SSE TTFT 未采集到');
    if (cell.timeouts < 1) throw new Error('挂起流未计入超时');
    if (!requestsWithAttempts(mixed.requests, 2)) throw new Error('429 重试未被记录 attempts=2');

    const okRow = mixed.requests.find((r) => r.ok && r.inputTokens === 120 && r.outputTokens === 12);
    if (!okRow) throw new Error('API usage 未正确提取');
    const expectedCost = (120 / 1e6) * 1 + (12 / 1e6) * 2;
    if (Math.abs(okRow.cost - expectedCost) > 1e-12 || okRow.tokenSource !== 'api_usage') throw new Error('成本或 tokenSource 计算错误');

    const costCapped = await runBench({
      mode: 'live', endpoint, model: 'selftest-sse', apiKey: 'selftest-dummy-key',
      profiles: ['short'], concurrency: [1], requests: 10, maxRequests: 10,
      inputPricePerMtok: 1, outputPricePerMtok: 2, priceSource: 'self-test synthetic price (not vendor)', priceDate: 'self-test',
      maxCost: 0.000001, maxTokens: 32,
    });
    if (!costCapped.totals.stoppedByCost || costCapped.totals.measuredStarted !== 0) throw new Error('maxCost 预算门禁未在发请求前生效');

    return { ok: true, checks: [
      { name: 'dry-run-zero-http-calls', pass: true },
      { name: 'sse-ttft-and-percentiles', pass: true, ttftP50Ms: cell.ttftP50Ms, e2eP50Ms: cell.e2eP50Ms, e2eP95Ms: cell.e2eP95Ms, e2eP99Ms: cell.e2eP99Ms },
      { name: 'timeout-rate-and-retry-counting', pass: true, timeouts: cell.timeouts, retried: cell.retried },
      { name: 'api-usage-cost-formula', pass: true, expectedCost },
      { name: 'max-cost-pre-request-guard', pass: true },
    ] };
  } finally {
    for (const t of openTimers) clearTimeout(t);
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

function requestsWithAttempts(rows, n) {
  return rows.some((r) => r.attempts === n && r.ok);
}

function parseArgs(argv) {
  const o = { concurrencyRaw: null };
  const need = (i, k) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`${k} 缺少值`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--help' || k === '-h') return { help: true };
    if (k === '--self-test') { o.selfTest = true; continue; }
    if (k === '--dry-run') { o.dryRun = true; continue; }
    if (k === '--no-stream') { o.stream = false; continue; }
    if (k === '--no-thinking') { o.thinkingType = 'disabled'; continue; }
    if (k === '--no-stream-usage') { o.streamUsage = false; continue; }
    const v = need(i, k); i++;
    if (k === '--mode') o.mode = v;
    else if (k === '--profile') o.profile = v;
    else if (k === '--concurrency') o.concurrencyRaw = v;
    else if (k === '--requests') o.requests = Number(v);
    else if (k === '--max-requests') o.maxRequests = Number(v);
    else if (k === '--max-cost') o.maxCost = Number(v);
    else if (k === '--max-tokens') o.maxTokens = Number(v);
    else if (k === '--timeout-ms') o.timeoutMs = Number(v);
    else if (k === '--retries') o.retries = Number(v);
    else if (k === '--warmup') o.warmup = Number(v);
    else if (k === '--endpoint') o.endpoint = v;
    else if (k === '--model') o.model = v;
    else if (k === '--max-tokens-param') {
      if (v !== 'max_tokens' && v !== 'max_completion_tokens') throw new Error('--max-tokens-param 只支持 max_tokens 或 max_completion_tokens');
      o.maxTokensParam = v;
    }
    else if (k === '--thinking') {
      if (v !== 'disabled' && v !== 'enabled') throw new Error('--thinking 只支持 disabled 或 enabled');
      o.thinkingType = v;
    }
    else if (k === '--api-key-env') o.apiKeyEnv = v;
    else if (k === '--image') o.image = path.resolve(v);
    else if (k === '--input-price-per-mtok') o.inputPricePerMtok = Number(v);
    else if (k === '--output-price-per-mtok') o.outputPricePerMtok = Number(v);
    else if (k === '--price-source') o.priceSource = v;
    else if (k === '--price-date') o.priceDate = v;
    else if (k === '--pricing-file') o.pricingFile = path.resolve(v);
    else if (k === '--currency') o.currency = v;
    else if (k === '--cache-status') o.cacheStatus = v;
    else if (k === '--label') o.label = v;
    else if (k === '--json') o.jsonPath = path.resolve(v);
    else if (k === '--md') o.mdPath = path.resolve(v);
    else if (k === '--report-only') o.reportOnly = path.resolve(v);
    else throw new Error(`未知参数：${k}`);
  }
  return o;
}

const USAGE = `用法: node eval/bench.mjs [选项]
  --mode local|live         默认 local（进程内 MCP 工具链，零模型 API 成本）
  --profile short|medium|long|all  默认 all
  --concurrency 1,5,10      并发档（默认 local=1,5,10，live=1；范围 1..10）
  --requests N              每个 (profile, concurrency) 单元格的请求数（默认 local=10, live=2）
  --max-requests N          单次运行总请求数硬上限（含 warmup，默认 local=200, live=30）
  --max-cost N              费用硬上限（需同时提供单价；按最坏 max_tokens 预估、逐请求扣减）
  --input-price-per-mtok X --output-price-per-mtok Y --price-source URL --price-date YYYY-MM-DD
  --pricing-file PATH     从 JSON 读取单价（兼容 inputPer1M/outputPer1M、source、asOf、currency；命令行优先）
  --currency USD|CNY        默认 USD
  --timeout-ms N --retries N（压测默认 retries=0，避免重试掩盖错误率） --warmup N --max-tokens N
  --no-stream               关闭流式（此时 TTFT 记 N/A）
  --image PATH              可选：live 请求附带本地图片（记录 SHA256，不记录 base64）
  --endpoint URL --model NAME --api-key-env ENV（live 必填前两项；Key 只从环境变量读取）
  --json PATH --md PATH     输出逐请求 JSON 与 Markdown 表格
  --report-only FILE.json   不执行请求，仅从已有 JSON 重新渲染 Markdown
  --dry-run                 输出计划与预算检查，零请求
  --self-test               用本机模拟 SSE 验证 TTFT/分位数/成本/超时/预算，零外部调用`;

async function main() {
  const raw = parseArgs(process.argv.slice(2));
  if (raw.help) { console.log(USAGE); return; }
  if (raw.selfTest) { console.log(JSON.stringify(await runBenchSelfTest(), null, 2)); return; }
  if (raw.reportOnly) {
    const report = JSON.parse(fs.readFileSync(raw.reportOnly, 'utf8'));
    const md = renderBenchMarkdown(report);
    if (raw.mdPath) { fs.mkdirSync(path.dirname(raw.mdPath), { recursive: true }); fs.writeFileSync(raw.mdPath, md, 'utf8'); }
    else console.log(md);
    return;
  }
  const opts = { ...raw };
  delete opts.concurrencyRaw;
  if (raw.concurrencyRaw) opts.concurrency = raw.concurrencyRaw.split(',').map(Number);
  if (raw.profile && raw.profile !== 'all') opts.profiles = [raw.profile];
  const report = await runBench(opts);
  if (opts.dryRun) { console.log(JSON.stringify(report, null, 2)); return; }

  const stamp = report.startedAt.replace(/[:.]/g, '-');
  const safeLabel = (opts.label || `${opts.mode || 'local'}-bench`).replace(/[^a-zA-Z0-9._-]+/g, '-');
  const jsonPath = opts.jsonPath || path.join(ROOT, 'out/bench', `${safeLabel}-${stamp}.json`);
  const mdPath = opts.mdPath || path.join(ROOT, 'out/bench', `${safeLabel}-${stamp}.md`);
  writeSafeJson(jsonPath, report);
  fs.mkdirSync(path.dirname(mdPath), { recursive: true });
  fs.writeFileSync(mdPath, renderBenchMarkdown(report), 'utf8');
  console.log(JSON.stringify({ label: report.label, mode: report.mode, totals: report.totals, jsonPath, mdPath }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(redactString(`bench 错误：${err?.message || err}`));
    process.exitCode = 2;
  });
}
