/** 线上 Eval / Judge 共用的 OpenAI-compatible HTTP 客户端（仅 Node 内置 fetch）。 */
import { performance } from 'node:perf_hooks';
import { redactString } from './trace.mjs';

export class LLMHttpError extends Error {
  constructor(message, { status = null, reason = 'http-error', bodyExcerpt = '', retryable = false } = {}) {
    super(message);
    this.name = 'LLMHttpError';
    this.status = status;
    this.reason = reason;
    this.bodyExcerpt = bodyExcerpt;
    this.retryable = retryable;
  }
}

export function assertSafeRemoteEndpoint(endpoint) {
  const u = new URL(String(endpoint || ''));
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new Error('线上调用 endpoint 必须使用 HTTPS（仅本机 loopback 自测允许 HTTP）');
  }
  return u;
}

export function resolveChatEndpoint(endpoint) {
  const base = String(endpoint || '').replace(/\/+$/, '');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

export function createBudgetedFetch(baseFetch, reserve) {
  return async (url, init) => {
    if (!reserve()) {
      const err = new Error('达到物理 HTTP 请求次数上限，未发出本次请求');
      err.code = 'LIVE_BUDGET_EXCEEDED';
      err.retryable = false;
      throw err;
    }
    return baseFetch(url, init);
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function postOpenAiChat({
  endpoint,
  apiKey,
  model,
  body,
  timeoutMs = 60000,
  retries = 1,
  retryBackoffsMs = [500, 1500, 3500],
  retryTimeouts = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  assertSafeRemoteEndpoint(endpoint);
  if (!apiKey) throw new LLMHttpError('缺少 API Key（请通过 --api-key-env 指定环境变量名）', { reason: 'missing-api-key' });
  if (!model) throw new LLMHttpError('缺少模型名（--model 或 EVAL_LLM_MODEL）', { reason: 'missing-model' });
  if (typeof fetchImpl !== 'function') throw new LLMHttpError('运行时无 fetch', { reason: 'fetch-unavailable' });

  const url = resolveChatEndpoint(endpoint);
  const maxAttempts = Math.max(0, retries) + 1;
  const t0 = performance.now();
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    let timer = null;
    const attemptStart = performance.now();
    try {
      const requestWithBody = (async () => {
        const resp = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ ...body, model: body.model || model }),
          signal: controller.signal,
        });
        const bodyText = await resp.text();
        return { resp, bodyText };
      })();
      const { resp: response, bodyText: text } = await Promise.race([
        requestWithBody,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { controller.abort(); } catch { /* ignore */ }
            reject(new LLMHttpError(`LLM 请求超时（${timeoutMs}ms）`, { reason: 'timeout', retryable: retryTimeouts }));
          }, timeoutMs);
        }),
      ]);
      const status = Number(response.status || 0);
      const okStatus = typeof response.ok === 'boolean' ? response.ok : (status >= 200 && status < 300);
      if (!okStatus) {
        const retryable = status === 429 || status >= 500;
        const err = new LLMHttpError(`LLM HTTP ${status}`, {
          status,
          reason: 'http-status',
          bodyExcerpt: redactString(String(text || '').slice(0, 400)),
          retryable,
        });
        const retryAfterSec = Number(response.headers?.get?.('retry-after') || 0);
        if (retryable && attempt < maxAttempts) {
          lastError = err;
          const delay = retryAfterSec > 0 ? retryAfterSec * 1000 : (retryBackoffsMs[attempt - 1] ?? 3500);
          await sleep(Math.min(delay, 15000));
          continue;
        }
        throw err;
      }
      let payload;
      try { payload = JSON.parse(text); } catch {
        throw new LLMHttpError('LLM 响应体不是合法 JSON', { status, reason: 'invalid-response-json', retryable: false });
      }
      return {
        payload,
        httpStatus: status,
        attempts: attempt,
        latencyMs: +(performance.now() - attemptStart).toFixed(3),
        totalLatencyMs: +(performance.now() - t0).toFixed(3),
      };
    } catch (error) {
      const isAbort = error?.name === 'AbortError';
      const err = error instanceof LLMHttpError ? error : new LLMHttpError(
        isAbort ? `LLM 请求被中止/超时（${timeoutMs}ms）` : `LLM 网络错误：${String(error?.message || error)}`,
        {
          reason: isAbort ? 'timeout' : 'network-error',
          bodyExcerpt: '',
          retryable: isAbort ? retryTimeouts : true,
        },
      );
      lastError = err;
      if (!err.retryable || attempt >= maxAttempts) throw err;
      const delay = retryBackoffsMs[attempt - 1] ?? 3500;
      await sleep(Math.min(delay, 15000));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastError || new LLMHttpError('LLM 请求失败', { reason: 'unknown' });
}

export function extractOpenAiText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b === 'string' ? b : b?.text || '')).filter(Boolean).join('\n');
  return '';
}

/** 仅用于无 usage 时的保守估算；报告必须标注来源为 estimated。 */
export function estimateTokensFromText(text) {
  const s = String(text || '');
  let cjk = 0;
  let otherBytes = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff)) cjk++;
    else otherBytes += Buffer.byteLength(ch, 'utf8');
  }
  return Math.max(1, Math.ceil(cjk / 1.5 + otherBytes / 4));
}

export function computeCostFromUsage(usage, prices) {
  const inPrice = Number(prices?.inputPerMtok);
  const outPrice = Number(prices?.outputPerMtok);
  if (!Number.isFinite(inPrice) || inPrice < 0 || !Number.isFinite(outPrice) || outPrice < 0) return null;
  const inTokens = Number(usage?.input_tokens ?? usage?.prompt_tokens);
  const outTokens = Number(usage?.output_tokens ?? usage?.completion_tokens);
  if (!Number.isFinite(inTokens) || !Number.isFinite(outTokens)) return null;
  return (inTokens / 1e6) * inPrice + (outTokens / 1e6) * outPrice;
}
