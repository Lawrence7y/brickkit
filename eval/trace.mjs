/**
 * 轻量、零依赖的评测/排障 Trace 与脱敏工具。
 *
 * 设计约束：
 * - 落盘前统一脱敏并做二次泄漏检查；检测失败直接抛错，不写“看起来没问题”的文件。
 * - 仅记录摘要，不记录图片 base64、完整请求头或凭证。
 * - 未完成 span 在 finish() 时写入 unfinished_steps，用于诊断“卡在 body 读取”等问题。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const TRACE_VERSION = 1;

function isSensitiveKey(key) {
  if (!key) return false;
  const normalized = String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (normalized === 'token' || normalized === 'secret' || normalized === 'password') return true;
  return /(?:^|[_-])(api_key|access_token|refresh_token|auth_token|id_token|token_value|authorization|x_api_key|password|passwd|client_secret|cookie|set_cookie|private_key)(?:$|[_-])/.test(normalized);
}
const BINARY_KEY = /^(?:base64|data|b64_json)$/i;
const IMAGE_URI_KEY = /^(?:dataUri|image_url|url)$/i;

const SECRET_VALUE_PATTERNS = Object.freeze([
  { type: 'partial-key', re: /\b(?:api\s+key|key)\s*:\s*\*{3,}[A-Za-z0-9]{4}\b/gi },
  { type: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi },
  { type: 'api-key-token', re: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g },
  { type: 'jwt-token', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { type: 'email', re: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  { type: 'phone', re: /(?<!\d)(?:\+\d{1,3}[- ]?)?(?:1[3-9]\d{9}|\d{3,4}[- ]\d{7,8})(?!\d)/g },
  { type: 'ip-address', re: /(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?(?!\d)/g },
  { type: 'internal-url', re: /\bhttps?:\/\/(?:[^/\s"'`]*\.)?(?:internal|corp|local|intranet)(?:\.[a-z]+)?(?::\d+)?(?:\/[^\s"'`]*)?/gi },
  { type: 'internal-hostname', re: /\b[a-z0-9-]+\.(?:internal|corp|intranet)(?:\.[a-z]{2,})?\b/gi },
  { type: 'wechat-photo-name', re: /微信图片_[^\s"'`\\/]+/g },
  { type: 'data-uri', re: /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi },
  { type: 'windows-abs-path', re: /\b[A-Za-z]:\\[^\s"'`]+/g },
  { type: 'posix-user-path', re: /(?<![A-Za-z0-9])\/(?:Users|home)\/[^\s"'`]+/g },
  { type: 'msys-abs-path', re: /(?<![A-Za-z0-9])\/[a-zA-Z]\/[^\s"'`]+/g },
]);

export function collectEnvSecrets(env = process.env) {
  const secrets = [];
  for (const [name, value] of Object.entries(env || {})) {
    if (typeof value !== 'string' || value.length < 8) continue;
    if (/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name)) secrets.push(value);
  }
  return secrets;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactString(input, { extraSecrets = [], rootDir = '' } = {}) {
  let s = String(input ?? '');
  const secrets = [...collectEnvSecrets(), ...extraSecrets]
    .filter((v) => typeof v === 'string' && v.length >= 6)
    .sort((a, b) => b.length - a.length);
  for (const secret of new Set(secrets)) {
    s = s.split(secret).join('[REDACTED_SECRET]');
  }
  if (rootDir && path.isAbsolute(rootDir)) {
    const normalizedRoot = path.resolve(rootDir);
    const posixRoot = normalizedRoot.replace(/\\/g, '/');
    s = s.split(normalizedRoot).join('<WORKSPACE>');
    s = s.split(normalizedRoot.replace(/\\/g, '/')).join('<WORKSPACE>');
    // JSON 文本或日志里可能保留双反斜杠。
    s = s.split(normalizedRoot.replace(/\\/g, '\\\\')).join('<WORKSPACE>');
    const msysDrive = normalizedRoot.match(/^([A-Za-z]):\/(.*)$/);
    if (msysDrive) s = s.split(`/${msysDrive[1].toLowerCase()}/${msysDrive[2]}`).join('<WORKSPACE>');
    void posixRoot;
  }
  // JSON 字符串形式的敏感字段（如错误回显里的 {"api_key":"..."}）。
  s = s.replace(/(["']?(?:api[_-]?key|authorization|x-api-key|access_token|token|secret|password)["']?\s*[:=]\s*["']?)([^\s,"'};]{4,})/gi, '$1[REDACTED_SECRET]');
  for (const { type, re } of SECRET_VALUE_PATTERNS) {
    s = s.replace(re, (match) => {
      if (type === 'ip-address' && match.startsWith('0.0.0.0')) return match;
      return `<REDACTED_${type.toUpperCase().replace(/-/g, '_')}>`;
    });
  }
  return s;
}

export function redactValue(value, opts = {}, depth = 0, seen = new WeakSet()) {
  const maxDepth = opts.maxDepth ?? 6;
  const maxArray = opts.maxArray ?? 20;
  const maxString = opts.maxString ?? 600;
  const key = opts.key || '';
  if (value === null || value === undefined || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (isSensitiveKey(key)) return '[REDACTED_SECRET]';
  if (depth >= maxDepth) return '[MAX_DEPTH]';
  if (typeof value === 'string') {
    if (IMAGE_URI_KEY.test(key) && value.startsWith('data:')) return '<DATA_URI_OMITTED>';
    if (BINARY_KEY.test(key) && value.length > 64) return `<BINARY_OMITTED length=${value.length}>`;
    const cleaned = redactString(value, opts);
    return cleaned.length > maxString ? `${cleaned.slice(0, maxString)}…[truncated ${cleaned.length - maxString}]` : cleaned;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    const out = value.slice(0, maxArray).map((item) => redactValue(item, opts, depth + 1, seen));
    if (value.length > maxArray) out.push(`…[+${value.length - maxArray} items omitted]`);
    seen.delete(value);
    return out;
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    const out = {};
    const entries = Object.entries(value).slice(0, 80);
    for (const [k, v] of entries) out[k] = redactValue(v, { ...opts, key: k }, depth + 1, seen);
    if (Object.keys(value).length > entries.length) out._omittedKeys = Object.keys(value).length - entries.length;
    seen.delete(value);
    return out;
  }
  return String(value);
}

/** 面向 Trace 的紧凑摘要：只保留结构、错误码与少量样本，避免把模型整份 JSON 灌进日志。 */
export function summarize(value, opts = {}) {
  if (value === undefined) return null;
  if (typeof value === 'string') return redactString(value.slice(0, 1200), opts);
  return redactValue(value, { maxDepth: 6, maxArray: 10, maxString: 400, ...opts });
}

export function normalizeTokenUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount;
  const output = usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount;
  const total = usage.total_tokens ?? usage.totalTokenCount;
  const inNum = Number.isFinite(Number(input)) ? Number(input) : null;
  const outNum = Number.isFinite(Number(output)) ? Number(output) : null;
  const totalNum = Number.isFinite(Number(total)) ? Number(total)
    : (inNum !== null && outNum !== null ? inNum + outNum : null);
  if (inNum === null && outNum === null && totalNum === null) return null;
  return { input_tokens: inNum, output_tokens: outNum, total_tokens: totalNum };
}

export function detectSensitiveLeaks(text, { extraSecrets = [] } = {}) {
  const s = String(text ?? '');
  const kinds = [];
  for (const secret of [...collectEnvSecrets(), ...extraSecrets]) {
    if (typeof secret === 'string' && secret.length >= 6 && s.includes(secret)) kinds.push('known-env-secret');
  }
  for (const { type, re } of SECRET_VALUE_PATTERNS) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    re.lastIndex = 0;
    const matches = s.match(new RegExp(re.source, flags)) || [];
    for (const m of matches) {
      if (type === 'ip-address' && m.startsWith('0.0.0.0')) continue;
      kinds.push(type);
    }
  }
  return [...new Set(kinds)];
}

function* walkStrings(value, prefix = '$', seen = new WeakSet()) {
  if (typeof value === 'string') {
    yield [prefix, value];
    return;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) yield* walkStrings(value[i], `${prefix}[${i}]`, seen);
  } else {
    for (const [k, v] of Object.entries(value)) yield* walkStrings(v, `${prefix}.${k}`, seen);
  }
  seen.delete(value);
}

export function assertTraceSafe(value, opts = {}) {
  const leaks = [];
  for (const [loc, str] of walkStrings(value)) {
    let kinds = detectSensitiveLeaks(str, opts);
    // 本工具生成的 UUID 标识符不是手机号或 IPv4；其它字段仍全量检查。
    if (/(?:\.request_id|\.span_id)$/.test(loc)) kinds = kinds.filter((k) => k !== 'phone' && k !== 'ip-address');
    if (kinds.length) leaks.push({ path: loc, kinds });
    if (leaks.length >= 10) break;
  }
  if (leaks.length) {
    // 只报告位置与类型，绝不把命中的原文写进异常信息。
    throw new Error(`Trace 脱敏自检未通过：${JSON.stringify(leaks)}`);
  }
  return { ok: true };
}

export function createTrace({
  label = '',
  model = null,
  input = null,
  rootDir = '',
  extraSecrets = [],
} = {}) {
  const t0 = performance.now();
  const startedAt = new Date().toISOString();
  const redactOpts = { rootDir, extraSecrets };
  const completed = [];
  const openSpans = new Map();
  const usageSamples = [];
  let spanSeq = 0;

  function recordUsage(usage, source = 'api_usage') {
    const normalized = normalizeTokenUsage(usage);
    if (!normalized) return null;
    usageSamples.push({ ...normalized, source });
    return normalized;
  }

  function startSpan(name, meta = {}) {
    const id = `s${++spanSeq}`;
    const startPerf = performance.now();
    const span = {
      id,
      name: String(name),
      start_offset_ms: +(startPerf - t0).toFixed(3),
      model: meta.model || model || undefined,
      input: summarize(meta.input, redactOpts),
      tool: meta.tool ? summarize(meta.tool, redactOpts) : undefined,
      retrieval: meta.retrieval ? summarize(meta.retrieval, redactOpts) : undefined,
      ended: false,
    };
    openSpans.set(id, { span, startPerf });
    let closed = false;
    const finishSpan = (status = 'ok', output = undefined, error = undefined, extra = {}) => {
      if (closed) return null;
      closed = true;
      openSpans.delete(id);
      const endPerf = performance.now();
      const step = {
        span_id: id,
        name: span.name,
        start_offset_ms: span.start_offset_ms,
        latency_ms: +(endPerf - startPerf).toFixed(3),
        status,
      };
      if (span.model) step.model = span.model;
      if (span.input !== null && span.input !== undefined) step.input_summary = span.input;
      if (output !== undefined) step.output_summary = summarize(output, redactOpts);
      if (span.tool) step.tool_summary = span.tool;
      if (span.retrieval) step.retrieval_summary = span.retrieval;
      if (error !== undefined && error !== null) {
        step.error = summarize({
          message: String(error?.message || error),
          code: error?.code || undefined,
        }, redactOpts);
      }
      if (meta.usage) step.token_usage = recordUsage(meta.usage, meta.tokenSource || 'api_usage');
      for (const [k, v] of Object.entries(extra)) step[k] = redactValue(v, redactOpts);
      completed.push(step);
      return step;
    };
    return {
      id,
      end: finishSpan,
      recordUsage,
      annotate(extra) {
        const current = openSpans.get(id);
        if (current) current.span.extraMeta = { ...(current.span.extraMeta || {}), ...redactValue(extra, redactOpts) };
      },
    };
  }

  async function span(name, fn, meta = {}) {
    const s = startSpan(name, meta);
    try {
      const out = await fn();
      s.end('ok', out);
      return out;
    } catch (error) {
      s.end('error', undefined, error);
      throw error;
    }
  }

  function addEventStep(name, latencyMs, { status = 'ok', output, error, extra = {}, startOffsetMs } = {}) {
    const nowOffset = performance.now() - t0;
    const step = {
      span_id: `s${++spanSeq}`,
      name,
      start_offset_ms: +(startOffsetMs ?? Math.max(0, nowOffset - Number(latencyMs))).toFixed(3),
      latency_ms: +Number(latencyMs).toFixed(3),
      status,
    };
    if (output !== undefined) step.output_summary = summarize(output, redactOpts);
    if (error) step.error = summarize({ message: String(error?.message || error) }, redactOpts);
    for (const [k, v] of Object.entries(extra)) {
      if (k !== 'startOffsetMs') step[k] = redactValue(v, redactOpts);
    }
    completed.push(step);
  }

  function finish({ output, error, extra = {} } = {}) {
    const totalLatency = +(performance.now() - t0).toFixed(3);
    const unfinished = [...openSpans.values()].map(({ span: sp, startPerf }) => ({
      span_id: sp.id,
      name: sp.name,
      start_offset_ms: sp.start_offset_ms,
      open_for_ms: +(performance.now() - startPerf).toFixed(3),
      status: 'unfinished_at_trace_end',
      ...(sp.input !== null && sp.input !== undefined ? { input_summary: sp.input } : {}),
      ...(sp.extraMeta || {}),
    }));
    const allSteps = [...completed].sort((a, b) => a.start_offset_ms - b.start_offset_ms);
    const tokenUsage = usageSamples.length ? {
      input_tokens: usageSamples.every((u) => u.input_tokens !== null) ? usageSamples.reduce((a, u) => a + u.input_tokens, 0) : null,
      output_tokens: usageSamples.every((u) => u.output_tokens !== null) ? usageSamples.reduce((a, u) => a + u.output_tokens, 0) : null,
      total_tokens: usageSamples.reduce((a, u) => a + (u.total_tokens || 0), 0),
      source: [...new Set(usageSamples.map((u) => u.source))].join('+'),
      usage_records: usageSamples.length,
    } : null;
    const trace = {
      trace_version: TRACE_VERSION,
      request_id: crypto.randomUUID(),
      label: String(label),
      started_at: startedAt,
      total_latency_ms: totalLatency,
      ...(model ? { model: String(model) } : {}),
      input_summary: summarize(input, redactOpts),
      steps: allSteps,
      ...(unfinished.length ? { unfinished_steps: unfinished } : {}),
      token_usage: tokenUsage,
      output_summary: output !== undefined ? summarize(output, redactOpts) : null,
      ...(error ? { error_summary: summarize({ message: String(error?.message || error), code: error?.code }, redactOpts) } : {}),
      redaction: { applied: true, secrets_omitted: true, image_payloads_omitted: true },
      ...redactValue(extra, { ...redactOpts, maxDepth: 7 }),
    };
    assertTraceSafe(trace, { extraSecrets });
    return trace;
  }

  return { requestId: undefined, startSpan, span, addEventStep, recordUsage, finish, nowOffset: () => performance.now() - t0 };
}

export function writeSafeJson(filePath, value, opts = {}) {
  assertTraceSafe(value, opts);
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, abs);
  return abs;
}

export function writeSafeJsonl(filePath, rows, opts = {}) {
  for (const row of rows) assertTraceSafe(row, opts);
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const body = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  fs.writeFileSync(abs, body, 'utf8');
  return abs;
}
