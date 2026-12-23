/**
 * 线上 VLM adapter 与确定性重建管线（Live adapter / Phase B2.x）。
 *
 * 三条硬口径，任何改动都不得放宽：
 *
 * 1) **未启用 / 无凭证 / 无 adapter ⇒ `pending-live-llm-api` 且零网络访问。**
 *    没有真数就是没有真数：`verdict.ok` 恒为 `false`，不允许被注入的 mock 升级成通过。
 * 2) **HTTP 层错误一律 fail-closed。** 非 2xx、超时、非法 JSON、非法 observations v2
 *    全部返回 `verdict.ok === false`，不抛异常、不吞错、不返回半成品分数。
 * 3) **管线只在每一环都真的通过时才 `ok: true`。**
 *    `runLiveVlm → validateObservationSet → proposeParts → synthesizeModules → validate`
 *    任何一环失败都原样上报失败码；`evaluateAgainstGroundTruth` / `evaluatePartF1Gate`
 *    是可选环，给了就一并判定，判不过就是不过。
 *
 * ## Phase 5 包 D：可选 `fitWithPriors` 桥接
 *
 * 上面的管线是**候选提议合成**，不是 `partAccurate` 拟合：它没有 `dims`、不雕刻 Visual Hull。
 * 需要「observations 真的进拟合器」时，传 `fitWithPriors: true` 即转到
 * `reconstruct-with-priors.js` 的 `runVlmPriorsFitPipeline`（先验编译 → 拟合 → 结构门禁）。
 * 默认 `false`，旧路径逐位不变；两条路径共用同一份照片读取、fail-closed 与 pending 语义。
 *
 * 仅使用 Node 22 内置能力（`fetch` / `node:fs` / `node:path`），零新增第三方依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  validateObservationSet,
  OBSERVATION_FORMAT,
  OBSERVATION_SURFACE_KINDS,
  OBSERVATION_CAVITY_KINDS,
  OBSERVATION_UPS,
} from './observation-schema.js';
import { proposeParts } from './propose-parts.js';
import { synthesizeModules } from './synthesize-modules.js';
import { validate } from '../../core.js';

/**
 * 未接入 / 无凭证时的唯一 pending 状态码。导出是刻意的：
 * `reconstruct-with-priors.js` 与 A/B harness 必须用**同一个字面量**判定 pending，
 * 各自写一次字符串迟早会漂。
 */
export const PENDING_STATUS = 'pending-live-llm-api';

function pendingResult(reason = '线上 VLM API 尚未接入，离线流程不会伪造通过结论') {
  return {
    status: PENDING_STATUS,
    verdict: { ok: false, code: PENDING_STATUS, message: reason },
  };
}

function normalizeResult(result) {
  if (!result || typeof result !== 'object') {
    return {
      status: 'adapter-invalid-result',
      verdict: { ok: false, code: 'adapter-invalid-result', message: '注入的 VLM adapter 必须返回对象' },
    };
  }
  const status = result.status || 'complete';
  if (status === PENDING_STATUS || result.verdict?.code === PENDING_STATUS) {
    return {
      ...result,
      status: PENDING_STATUS,
      verdict: {
        ...(result.verdict || {}),
        ok: false,
        code: PENDING_STATUS,
      },
    };
  }
  if (!result.verdict || typeof result.verdict !== 'object' || typeof result.verdict.ok !== 'boolean') {
    return {
      ...result,
      status: 'adapter-invalid-result',
      verdict: { ok: false, code: 'adapter-invalid-result', message: 'VLM adapter result 缺少 verdict.ok 布尔值' },
    };
  }
  return { ...result, status, verdict: { ...result.verdict } };
}

/**
 * Execute an explicitly injected live adapter. Without an enabled adapter this
 * always returns a fail-closed pending result and performs no network access.
 */
export async function runLiveVlm(input, options = {}) {
  const enabled = options.enabled === true;
  const adapter = options.adapter;
  if (!enabled || typeof adapter !== 'function') {
    return pendingResult();
  }
  try {
    return normalizeResult(await adapter(input, options));
  } catch (error) {
    return {
      status: 'adapter-error',
      verdict: { ok: false, code: 'adapter-error', message: String(error?.message || error) },
    };
  }
}

/** Create a callable adapter with a fixed enabled/fake implementation boundary. */
export function createLiveVlmAdapter(options = {}) {
  return (input, invocationOptions = {}) => runLiveVlm(input, { ...options, ...invocationOptions });
}

export const pendingLiveVlm = pendingResult;
export const runLiveAdapter = runLiveVlm;

// ---------------------------------------------------------------- HTTP adapter

/** 支持的线上协议。新增协议必须同时扩这个常量、`PROTOCOL_PATHS` 与 `extractAssistantText`。 */
export const HTTP_VLM_PROTOCOLS = Object.freeze(['openai', 'anthropic']);

const PROTOCOL_PATHS = Object.freeze({
  openai: '/chat/completions',
  anthropic: '/messages',
});

const DEFAULT_SYSTEM_PROMPT = [
  'You are a brick-model observation engine for the BrickKit photo-to-model pipeline.',
  'You look at several photos of ONE physical LEGO model and return a single observations document.',
  '',
  'Output contract (hard):',
  `- One JSON object, format "${OBSERVATION_FORMAT}", version "2.0". No prose, no markdown fences, no comments.`,
  '- Sections: "photos", "inventory", "surfaces", "cavities", "assemblies", "decisions".',
  `- surfaces[].kind ∈ ${JSON.stringify(OBSERVATION_SURFACE_KINDS)}`,
  `- cavities[].kind ∈ ${JSON.stringify(OBSERVATION_CAVITY_KINDS)}`,
  `- assemblies[].up ∈ ${JSON.stringify(OBSERVATION_UPS)}; any "up" other than "+y" is a side mount and MUST carry an integer "snot" level (0 for the first side-mounted layer, +1 per plate outward).`,
  '- region.<axis> is an integer cell/plate index or a [min, max] pair with min < max, in stud/plate units of the model grid.',
  '- Every inventory/surface/cavity/assembly entry carries "confidence" (0..1) and "evidence" (photo ids taken from the photos you were given).',
  '',
  'Hard prohibitions (violating any of these makes the answer unusable):',
  '- Do NOT invent part numbers that the photos do not support. If a family is visible but the exact part is ambiguous, list candidate numbers in an array and keep "count" as a [min, max] range.',
  '- Do NOT output absolute sizes, millimeter measurements or stud pitch unless the photos contain a calibration mat or an explicit scale reference.',
  '- Do NOT compute or emit part coordinates/placements. Placement is done by a deterministic fitter, never by you.',
  '- Do NOT treat "I cannot see inside" as a cavity. A cavity must be a visible through-opening or an interior void that is consistent across at least two views.',
  '- Do NOT reference photo ids that were not supplied.',
  '',
  'Reply with the JSON document only.',
].join('\n');

const DEFAULT_USER_PROMPT = [
  'These photos show the same LEGO model from different angles.',
  'Return exactly one observations document:',
  `{"format":"${OBSERVATION_FORMAT}","version":"2.0","model":"<short name>","photos":[{"id":"<photo id from the input>","azimuth":<deg>,"elevation":<deg>,"kind":"exterior|top|bottom|interior|detail"}],`
  + '"inventory":[...],"surfaces":[...],"cavities":[...],"assemblies":[...],"decisions":[...]}',
  '',
  'Inventory: visible part families with candidate part numbers (array), colors, and a count range [min, max].',
  'Surfaces: coarse regions of the outer skin, each with kind, facing ("up"/"faces"), region and optional partHints.',
  'Cavities: visible through-holes / recesses / hollow interiors, each with kind and a bounded region.',
  'Assemblies: side-mounted (SNOT) or module groups, each with up, snot level and a bounded region.',
  'Decisions: ambiguous calls you had to make, with the photos that support them.',
  'Every entry needs a confidence and the evidence photo ids. Omit a section you have no evidence for rather than guessing.',
].join('\n');

/** 默认 prompt 文本（导出供 A/B 报告的 `promptHash` 与测试断言使用；不要内联另写一份）。 */
export const DEFAULT_VLM_PROMPTS = Object.freeze({
  system: DEFAULT_SYSTEM_PROMPT,
  user: DEFAULT_USER_PROMPT,
});

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});

/**
 * 统一的 fail-closed 结果。`code` 恒为 `adapter-error`（便于上游只按 status/code 判定），
 * 具体原因放在 `reason` 里——不要把「超时」和「模型返回垃圾」混成同一个看不见的来源。
 */
function adapterError(reason, message, extra = {}) {
  return {
    status: 'adapter-error',
    verdict: { ok: false, code: 'adapter-error', reason, message },
    ...extra,
  };
}

function invalidObservations(report, extra = {}) {
  return {
    status: 'adapter-invalid-observations',
    verdict: {
      ok: false,
      code: 'adapter-invalid-observations',
      message: '模型返回的 observations v2 未通过 schema 校验，已拒绝（不得当可用结果）',
      errors: report?.errors || [],
    },
    observationReport: report || null,
    ...extra,
  };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const ONLINE_OBS_SECTIONS = Object.freeze(['inventory', 'surfaces', 'cavities', 'assemblies']);
const FORBIDDEN_PLACEMENT_KEYS = Object.freeze(['at', 'position', 'coordinates', 'placement', 'rootAt']);

/**
 * 线上 VLM adapter 专属严格层（不修改底层 v1/v2 schema 的宽松兼容契约）。
 * - 默认拦截：未声明的 evidence 照片、缺失/空 evidence、越界 confidence、模型手填三维坐标、非对象条目；
 * - strictObservations: true 额外强制每条 inventory/surface/cavity/assembly 显式携带 confidence（0..1）。
 */
function validateOnlineObservations(observations, baseReport, { strictObservations = false } = {}) {
  const errors = [...(baseReport?.errors || [])];
  const warnings = [...(baseReport?.warnings || [])];
  for (const w of warnings) {
    if (w.code === 'obs-evidence-unknown') {
      errors.push({ code: 'obs-evidence-unknown', msg: w.msg, owner: w.owner, photo: w.photo });
    }
  }
  for (const field of ONLINE_OBS_SECTIONS) {
    if (observations[field] === undefined || observations[field] === null) continue;
    if (!Array.isArray(observations[field])) {
      errors.push({ code: 'obs-section-not-array', msg: `线上 ${field} 必须是数组` });
      continue;
    }
    observations[field].forEach((item, index) => {
      const owner = `${field}[${index}]`;
      if (!isRecord(item)) {
        errors.push({ code: 'obs-entry-invalid', msg: `${owner} 必须是 JSON 对象` });
        return;
      }
      const ev = item.evidence;
      if (!Array.isArray(ev) || ev.length === 0 || !ev.every((id) => typeof id === 'string' && id.trim())) {
        errors.push({ code: 'obs-evidence-required', msg: `${owner} 必须携带非空 evidence 照片 ID 数组` });
      }
      if (item.confidence !== undefined || strictObservations) {
        if (typeof item.confidence !== 'number' || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1) {
          errors.push({ code: 'obs-confidence-invalid', msg: `${owner} 的 confidence 必须是 0..1 的有限数值` });
        }
      }
      for (const key of FORBIDDEN_PLACEMENT_KEYS) {
        if (Object.hasOwn(item, key)) {
          errors.push({ code: 'obs-coordinate-forbidden', msg: `${owner} 不得由模型输出三维坐标/位置字段 ${key}` });
        }
      }
    });
  }
  return { ok: errors.length === 0, version: baseReport?.version ?? null, errors, warnings };
}

/** endpoint 既可以是完整 URL，也可以是 base URL；已带协议路径时不重复拼接。 */
function resolveEndpoint(endpoint, protocol) {
  const base = String(endpoint || '').replace(/\/+$/, '');
  const suffix = PROTOCOL_PATHS[protocol] || '';
  if (!base) return '';
  if (base.endsWith(suffix)) return base;
  return `${base}${suffix}`;
}

function mimeForFile(file) {
  return MIME_BY_EXT[path.extname(String(file || '')).toLowerCase()] || 'image/png';
}

function dataUriForImage(image) {
  if (typeof image === 'string') return image;
  if (!isRecord(image)) return null;
  if (typeof image.dataUri === 'string' && image.dataUri) return image.dataUri;
  const data = image.base64 ?? image.data;
  if (typeof data !== 'string' || !data) return null;
  const mediaType = image.mediaType || image.mimeType || mimeForFile(image.file);
  return `data:${mediaType};base64,${data}`;
}

function buildRequestBody(protocol, { model, system, prompt, images, maxTokens }) {
  const uris = images.map(dataUriForImage).filter(Boolean);
  if (protocol === 'anthropic') {
    return {
      model,
      max_tokens: maxTokens,
      temperature: 0,
      system,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          ...uris.map((uri) => {
            const match = /^data:([^;]+);base64,(.*)$/.exec(uri);
            return {
              type: 'image',
              source: {
                type: 'base64',
                media_type: match ? match[1] : 'image/png',
                data: match ? match[2] : uri,
              },
            };
          }),
        ],
      }],
    };
  }
  return {
    model,
    temperature: 0,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: system },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          ...uris.map((uri) => ({ type: 'image_url', image_url: { url: uri } })),
        ],
      },
    ],
  };
}

function buildHeaders(protocol, apiKey, extraHeaders) {
  const headers = { 'content-type': 'application/json', ...(extraHeaders || {}) };
  if (protocol === 'anthropic') {
    headers['x-api-key'] = apiKey;
    if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

/** 从两家协议的响应体里取出助手文本。取不到就返回 null（由调用方 fail-closed）。 */
function extractAssistantText(protocol, payload) {
  if (!isRecord(payload)) return null;
  if (protocol === 'anthropic') {
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    const text = blocks
      .map((block) => (isRecord(block) ? block.text : null))
      .filter((value) => typeof value === 'string' && value.trim())
      .join('\n');
    return text || null;
  }
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  const content = choice?.message?.content ?? choice?.text ?? payload.output_text ?? null;
  if (typeof content === 'string') return content.trim() ? content : null;
  if (Array.isArray(content)) {
    const text = content
      .map((block) => (isRecord(block) ? (block.text ?? block.content) : block))
      .filter((value) => typeof value === 'string' && value.trim())
      .join('\n');
    return text || null;
  }
  return null;
}

/**
 * 从模型文本里提取 JSON：容忍 ```json 代码块、前后寒暄、以及整段就是 JSON 三种情况。
 * 解析失败返回 `null`——调用方据此报 `adapter-error`，绝不返回半个对象。
 */
export function extractVlmJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  // 1) 显式 Markdown 代码围栏优先（取第一个可解析为 JSON 对象的围栏）。
  for (const m of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    try {
      const parsed = JSON.parse(String(m[1]).trim());
      if (isRecord(parsed)) return parsed;
    } catch { /* 继续尝试其他候选 */ }
  }

  // 2) 整段就是 JSON。
  try {
    const whole = JSON.parse(raw);
    if (isRecord(whole)) return whole;
  } catch { /* 进入前后寒暄兜底 */ }

  // 3) 扫描顶层平衡的 {...} 块（跳过字符串内部的括号），避免被散文里的 {模板} / {x} 撑坏切片。
  // 恰好找到 1 个合法 JSON 对象才采用；≥2 个不同/相同对象视为歧义，fail-closed。
  const validObjects = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const slice = raw.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (isRecord(parsed)) validObjects.push(parsed);
        } catch { /* 散文中的 {模板} 之类非法片段忽略 */ }
        start = -1;
      }
    }
  }
  return validObjects.length === 1 ? validObjects[0] : null;
}

async function readResponseJson(response) {
  if (typeof response?.json === 'function') return response.json();
  if (typeof response?.text === 'function') return JSON.parse(await response.text());
  return JSON.parse(String(response?.body ?? ''));
}

/**
 * 真实多模态 HTTP VLM adapter。
 *
 * ```js
 * const adapter = createHttpVlmAdapter({
 *   endpoint: 'https://api.openai.com/v1',   // 或完整 .../chat/completions
 *   apiKey: process.env.OPENAI_API_KEY,
 *   model: 'gpt-4o-mini',
 *   protocol: 'openai',                       // 'openai' | 'anthropic'
 *   fetchImpl: globalThis.fetch,              // 可注入，便于离线单测
 *   timeoutMs: 60000,
 *   headers: {},
 * });
 * const result = await runLiveVlm({ prompt, images }, { enabled: true, adapter });
 * ```
 *
 * `input` 形状：`{ prompt?, system?, images?: [{ id?, file?, mediaType?, base64?|dataUri? }], maxTokens? }`。
 * 缺 `endpoint` / `apiKey` 时**绝不发网络请求**，直接 `pending-live-llm-api`。
 */
export function createHttpVlmAdapter(config = {}) {
  const base = {
    endpoint: config.endpoint ?? null,
    apiKey: config.apiKey ?? null,
    model: config.model ?? null,
    protocol: config.protocol ?? 'openai',
    fetchImpl: config.fetchImpl ?? globalThis.fetch,
    timeoutMs: config.timeoutMs ?? 60000,
    headers: config.headers ?? {},
    maxTokens: config.maxTokens ?? 4096,
    strictObservations: config.strictObservations ?? false,
  };

  return async function httpVlmAdapter(input = {}, invocationOptions = {}) {
    const pick = (key) => (invocationOptions[key] === undefined ? base[key] : invocationOptions[key]);
    const endpoint = pick('endpoint');
    const apiKey = pick('apiKey');
    const model = pick('model');
    const protocol = pick('protocol');
    const fetchImpl = pick('fetchImpl');
    const timeoutMs = Number(pick('timeoutMs')) || 60000;
    const headers = pick('headers');
    const maxTokens = Number(input?.maxTokens ?? pick('maxTokens')) || 4096;
    const strictObservations = pick('strictObservations') === true;

    if (!endpoint || !apiKey) {
      return pendingResult(
        '未提供 VLM endpoint 或 apiKey：未启用线上调用，不会发出任何网络请求，也不伪造观察结论',
      );
    }
    if (!HTTP_VLM_PROTOCOLS.includes(protocol)) {
      return adapterError('unsupported-protocol', `不支持的 VLM 协议 ${JSON.stringify(protocol)}（支持：${HTTP_VLM_PROTOCOLS.join(' / ')}）`);
    }
    if (!model) {
      return adapterError('missing-model', '缺少 model：无法构造多模态请求');
    }
    if (typeof fetchImpl !== 'function') {
      return adapterError('fetch-unavailable', '当前运行时没有可用的 fetch，且未注入 fetchImpl');
    }

    const images = Array.isArray(input?.images) ? input.images : [];
    const body = buildRequestBody(protocol, {
      model,
      system: input?.system || DEFAULT_SYSTEM_PROMPT,
      prompt: input?.prompt || DEFAULT_USER_PROMPT,
      images,
      maxTokens,
    });
    const url = resolveEndpoint(endpoint, protocol);

    let timerId = null;
    let timedOut = false;
    let lastHttpStatus = null;
    let payload = null;
    let httpStatus = 0;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    try {
      const timeout = new Promise((_resolve, reject) => {
        timerId = setTimeout(() => {
          timedOut = true;
          try { controller?.abort(); } catch { /* 忽略 abort 失败 */ }
          const error = new Error(`VLM HTTP 请求或响应体读取超时（${timeoutMs}ms）`);
          error.code = 'vlm-timeout';
          reject(error);
        }, timeoutMs);
      });
      // 单一总超时覆盖 fetch（响应头）以及后续完整 body 读取，绝不提前撤销定时器。
      const stage = await Promise.race([
        (async () => {
          const response = await fetchImpl(url, {
            method: 'POST',
            headers: buildHeaders(protocol, apiKey, headers),
            body: JSON.stringify(body),
            ...(controller ? { signal: controller.signal } : {}),
          });
          const status = Number(response?.status ?? 0);
          lastHttpStatus = status || null;
          const okStatus = typeof response?.ok === 'boolean' ? response.ok : (status >= 200 && status < 300);
          if (!okStatus) {
            let excerpt = '';
            try {
              excerpt = typeof response?.text === 'function' ? String(await response.text()).slice(0, 400) : '';
            } catch (err) {
              if (timedOut) throw err;
            }
            return { kind: 'http-status', httpStatus: status, bodyExcerpt: excerpt };
          }
          try {
            const data = await readResponseJson(response);
            return { kind: 'json', httpStatus: status, payload: data };
          } catch (err) {
            if (timedOut || err?.name === 'AbortError' || err?.code === 'vlm-timeout') throw err;
            const wrapped = new Error(`VLM 响应体不是合法 JSON：${String(err?.message || err)}`);
            wrapped.code = 'vlm-invalid-response-json';
            throw wrapped;
          }
        })(),
        timeout,
      ]);

      if (stage.kind === 'http-status') {
        return adapterError('http-status', `VLM HTTP 返回 ${stage.httpStatus || '(未知状态码)'}，按 fail-closed 处理`, {
          protocol, model, httpStatus: stage.httpStatus, bodyExcerpt: stage.bodyExcerpt,
        });
      }
      payload = stage.payload;
      httpStatus = stage.httpStatus;
    } catch (error) {
      const statusExtra = lastHttpStatus !== null ? { httpStatus: lastHttpStatus } : {};
      if (timedOut || error?.code === 'vlm-timeout') {
        // 非 2xx 状态码在 header 阶段已明确失败，即使错误正文卡住也保留 http-status 语义。
        if (lastHttpStatus !== null && !(lastHttpStatus >= 200 && lastHttpStatus < 300)) {
          return adapterError('http-status', `VLM HTTP 返回 ${lastHttpStatus}（错误正文读取超时），按 fail-closed 处理`, {
            protocol, model, httpStatus: lastHttpStatus, bodyExcerpt: '',
          });
        }
        return adapterError('timeout', String(error?.message || `VLM HTTP 超时（${timeoutMs}ms）`), {
          protocol, model, imageCount: images.length, ...statusExtra,
        });
      }
      if (error?.code === 'vlm-invalid-response-json') {
        return adapterError('invalid-response-json', error.message, { protocol, model, ...statusExtra });
      }
      return adapterError('network-error', String(error?.message || error), {
        protocol, model, imageCount: images.length, ...statusExtra,
      });
    } finally {
      if (timerId) clearTimeout(timerId);
    }
    lastHttpStatus = httpStatus;

    const text = extractAssistantText(protocol, payload);
    if (!text) {
      return adapterError('empty-completion', 'VLM 响应里没有可用的助手文本', { protocol, model, httpStatus });
    }

    const parsed = extractVlmJson(text);
    if (!parsed) {
      return adapterError('invalid-json', '模型返回文本中无法提取合法 JSON 对象', {
        protocol, model, httpStatus, rawText: text.slice(0, 800),
      });
    }

    const observations = isRecord(parsed.observations) ? parsed.observations : parsed;
    const report = validateObservationSet(observations);
    if (report.ok && typeof report.version === 'number' && report.version < 2) {
      return invalidObservations({
        ok: false,
        version: report.version,
        errors: [{
          code: 'obs-version-v2-required',
          msg: `线上 adapter 必须返回 observations v2（收到 version ${report.version}）`,
        }],
        warnings: report.warnings,
      }, { protocol, model, httpStatus });
    }
    if (!report.ok) return invalidObservations(report, { protocol, model, httpStatus });
    const onlineReport = validateOnlineObservations(observations, report, { strictObservations });
    if (!onlineReport.ok) return invalidObservations(onlineReport, { protocol, model, httpStatus });

    return {
      status: 'complete',
      observations,
      observationReport: onlineReport,
      response: {
        protocol, model, httpStatus, text,
        ...(isRecord(payload?.usage) ? { usage: payload.usage } : {}),
      },
      verdict: { ok: true, code: 'http-vlm-complete' },
    };
  };
}

// ---------------------------------------------------------------- 端到端管线

/**
 * 「结构告警」口径：这些 code 说明模型虽然没硬错，但结构本身没立住
 * （接缝断开、单柱悬挑、穿透、散件、碰撞未验收）。管线要求**零结构告警**——
 * 把「能通过 lint」当成「重建成功」是最容易自欺的口子。
 */
export const STRUCTURAL_WARNING_CODES = Object.freeze([
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'scattered-parts',
  'collision-incomplete',
  'gravity-topple',
]);

function pipelineFailure(stage, status, message, extra = {}) {
  return {
    ok: false,
    status,
    stage,
    verdict: { ok: false, code: status, message },
    ...extra,
  };
}

function isWithin(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 照片集 → 可读图片字节的 fail-closed 入口。
 *
 * 返回 `{ ok, images, warnings, set }`。`images[].base64` 是已读好的字节，
 * 供 HTTP adapter 内联成 data URI；调用方据此判定「有没有一张真的能读的图片」。
 * 导出原因：`reconstruct-with-priors.js` 必须复用**同一份**读盘与越界门禁，
 * 再写第二份就等于给路径穿越留第二个口子。
 */
export function loadPhotoImages({ photoSet, photoDir }) {
  if (!photoSet) {
    return {
      ok: false,
      status: 'pipeline-photo-set-missing',
      message: '缺少照片集（photoSet）：照片重建管线不能在零照片下声称成功',
      warnings: [],
    };
  }
  let set = photoSet;
  let baseDir = typeof photoDir === 'string' && photoDir.trim() ? path.resolve(photoDir) : null;
  if (typeof photoSet === 'string') {
    if (!photoSet.trim()) {
      return {
        ok: false,
        status: 'pipeline-photo-set-missing',
        message: '照片集路径为空：照片重建管线必须提供有效照片集',
        warnings: [],
      };
    }
    const abs = path.resolve(photoSet);
    try {
      set = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (error) {
      return {
        ok: false,
        status: 'pipeline-photo-set-unreadable',
        message: `照片集无法读取：${String(error?.message || error)}`,
        warnings: [],
      };
    }
    if (!baseDir) baseDir = path.dirname(abs);
  }
  const photos = Array.isArray(set?.photos) ? set.photos : [];
  if (!photos.length) {
    return {
      ok: false,
      status: 'pipeline-photos-empty',
      message: '照片集不含任何照片：照片重建管线至少需要一张可读图片',
      warnings: [],
    };
  }
  if (!baseDir) {
    return {
      ok: false,
      status: 'pipeline-photo-dir-missing',
      message: '给了照片集但没有有效的 photoDir：无法读取照片字节，线上调用只会看到空图片',
      warnings: [],
    };
  }
  const warnings = [];
  const images = [];
  for (const photo of photos) {
    const file = isRecord(photo) ? (photo.file ?? photo.path ?? null) : (typeof photo === 'string' ? photo : null);
    const id = isRecord(photo) ? (photo.id ?? file) : file;
    if (typeof file !== 'string' || !file.trim()) {
      warnings.push({ code: 'photo-file-undeclared', id });
      continue;
    }
    const abs = path.resolve(baseDir, file);
    if (!isWithin(baseDir, abs)) {
      return {
        ok: false,
        status: 'pipeline-photo-path-out-of-bounds',
        message: `照片路径越界：${file} 超出 photoDir (${baseDir})，已拒绝读取`,
        warnings: [...warnings, { code: 'photo-path-out-of-bounds', id, file }],
      };
    }
    let data = null;
    try {
      data = fs.readFileSync(abs);
    } catch {
      warnings.push({ code: 'photo-file-unreadable', id, file });
      continue;
    }
    images.push({ id, file, path: abs, mediaType: mimeForFile(abs), base64: data.toString('base64') });
  }
  if (!images.length) {
    return {
      ok: false,
      status: 'pipeline-photos-unreadable',
      message: `照片集声明了 ${photos.length} 张照片，但没有一张能读到字节（photoDir=${baseDir}）`,
      warnings,
    };
  }
  return { ok: true, images, warnings, set };
}

/**
 * 完整确定性重建闭环。
 *
 * `runLiveVlm → validateObservationSet → proposeParts → synthesizeModules → validate`
 * 之后可选 `evaluateAgainstGroundTruth` + `evaluatePartF1Gate`。
 * 默认 `enabled: false`：没显式启用线上调用时返回 `pending-live-llm-api`，不做任何网络访问。
 *
 * `fitWithPriors: true` 时改走 `reconstruct-with-priors.js` 的 `runVlmPriorsFitPipeline`
 * （额外要求 `dims`）：照片 → observations v2 → `compileObservationPriors` → `partAccurate` 拟合。
 * 默认 `false`，本函数原有行为逐位不变。
 */
export async function runVlmReconstructionPipeline({
  photoSet = null,
  photoDir = null,
  catalog = null,
  adapter = null,
  enabled = false,
  truthModel = null,
  ceilings = null,
  modelKey = null,
  prompt = null,
  system = null,
  maxTokens = 4096,
  fitWithPriors = false,
  dims = null,
  bands = 5,
  noRender = true,
} = {}) {
  // 可选桥接：把 observations 真的送进 `partAccurate` 拟合器（Phase 5 包 D）。
  // 用动态 import 而不是顶层 import —— `reconstruct-with-priors.js` 反过来依赖本模块的
  // `runLiveVlm` / `loadPhotoImages`，静态双向 import 会形成 ESM 循环并让一侧拿到半初始化的绑定。
  if (fitWithPriors === true) {
    const { runVlmPriorsFitPipeline } = await import('./reconstruct-with-priors.js');
    return runVlmPriorsFitPipeline({
      photoSet, photoDir, catalog, adapter, enabled, dims, truthModel, ceilings,
      modelKey, prompt, system, maxTokens, bands, noRender,
    });
  }

  const stages = {};

  const isEnabled = enabled === true && typeof adapter === 'function';
  let photos;
  if (!isEnabled && !photoSet) {
    photos = { ok: true, images: [], warnings: [], set: null };
  } else {
    photos = loadPhotoImages({ photoSet, photoDir });
    if (!photos.ok) {
      return pipelineFailure('photos', photos.status, photos.message, { photoWarnings: photos.warnings, stages });
    }
  }
  stages.photos = { ok: true, imageCount: photos.images.length, warnings: photos.warnings };

  if (isEnabled && photos.images.length === 0) {
    stages.photos = { ok: false, imageCount: 0, warnings: photos.warnings };
    return pipelineFailure(
      'photos',
      'pipeline-photos-empty',
      '启用线上 VLM 调用时必须至少有一张可读图片，已拒绝调用 adapter',
      { photoWarnings: photos.warnings, stages },
    );
  }

  const live = await runLiveVlm(
    {
      prompt: prompt || DEFAULT_USER_PROMPT,
      system: system || DEFAULT_SYSTEM_PROMPT,
      images: photos.images,
      maxTokens,
      photoSet: photos.set,
    },
    { enabled, adapter },
  );
  stages.liveVlm = { status: live.status, ok: live.verdict?.ok === true, code: live.verdict?.code ?? null };
  if (!live.verdict || live.verdict.ok !== true || live.status !== 'complete') {
    const status = live.status === PENDING_STATUS ? PENDING_STATUS : (live.status || 'adapter-error');
    return pipelineFailure('live-vlm', status, live.verdict?.message || '线上 VLM 环节未产出可用结果', {
      verdict: { ok: false, code: status, ...(live.verdict?.reason ? { reason: live.verdict.reason } : {}) },
      liveResult: live,
      stages,
    });
  }

  const observations = live.observations;
  const rawObsReport = validateObservationSet(observations);
  const isObsV2 = typeof rawObsReport.version === 'number' && rawObsReport.version >= 2;
  const obsErrors = [...(rawObsReport.errors || [])];
  if (rawObsReport.ok && !isObsV2) {
    obsErrors.push({
      code: 'obs-version-v2-required',
      msg: `重建管线必须接收 observations v2（收到 version ${rawObsReport.version ?? 'unknown'}）`,
    });
  }
  const obsOk = rawObsReport.ok && isObsV2;
  const observationReport = obsOk ? rawObsReport : { ...rawObsReport, ok: false, errors: obsErrors };
  stages.observations = {
    ok: obsOk,
    version: rawObsReport.version,
    errors: obsErrors.length,
    warnings: rawObsReport.warnings.length,
  };
  if (!obsOk) {
    return pipelineFailure(
      'observations',
      'pipeline-invalid-observations',
      isObsV2
        ? '模型返回的 observations 未通过 schema 校验'
        : `模型返回的 observations 版本低于 v2（收到 version ${rawObsReport.version ?? 'unknown'}）`,
      { observations, observationReport, liveResult: live, photoWarnings: photos.warnings, stages },
    );
  }

  const hasCatalogParts = isRecord(catalog) && isRecord(catalog.parts) && Object.keys(catalog.parts).length > 0;
  if (!hasCatalogParts) {
    stages.proposals = { ok: false, proposals: 0, warnings: 0, reason: 'catalog-missing' };
    return pipelineFailure(
      'proposals',
      'pipeline-catalog-missing',
      '缺少可用零件目录（catalog.parts 为空）：无法执行真实几何提议与校验，拒绝产出空模型',
      { observations, observationReport, liveResult: live, photoWarnings: photos.warnings, stages },
    );
  }

  const proposalBundle = proposeParts(observations, catalog);
  const proposalCatalogMissing = (proposalBundle.warnings || []).some((w) => w?.code === 'catalog-missing');
  const proposalOk = !proposalCatalogMissing && Array.isArray(proposalBundle.proposals) && proposalBundle.proposals.length > 0;
  stages.proposals = {
    ok: proposalOk,
    proposals: proposalBundle.proposals.length,
    warnings: proposalBundle.warnings.length,
  };
  if (!proposalOk) {
    return pipelineFailure(
      'proposals',
      proposalCatalogMissing ? 'pipeline-catalog-missing' : 'pipeline-no-proposals',
      proposalCatalogMissing
        ? 'proposeParts 报告 catalog-missing：缺少可用零件目录，拒绝产出空模型'
        : 'observations 未产出任何有效零件提议（0 proposals）：拒绝产出空模型',
      {
        observations,
        observationReport,
        proposals: proposalBundle.proposals,
        shapeHints: proposalBundle.shapeHints,
        proposalWarnings: proposalBundle.warnings,
        liveResult: live,
        photoWarnings: photos.warnings,
        stages,
      },
    );
  }

  const synthesis = synthesizeModules(
    {
      proposals: proposalBundle.proposals,
      shapeHints: proposalBundle.shapeHints,
      assemblies: observations.assemblies,
    },
    catalog,
    modelKey ? { name: `${modelKey}-vlm-reconstruction` } : {},
  );
  const synthesizedPartCount = Array.isArray(synthesis.model?.parts) ? synthesis.model.parts.length : 0;
  const synthesisOk = synthesis.ok === true && synthesizedPartCount > 0;
  stages.synthesis = {
    ok: synthesisOk,
    parts: synthesizedPartCount,
    warnings: synthesis.warnings.length,
    connectedComponents: synthesis.validation?.stats?.connectedComponents ?? null,
  };
  if (!synthesisOk) {
    return pipelineFailure(
      'synthesis',
      synthesizedPartCount === 0 ? 'pipeline-empty-model' : 'pipeline-synthesis-failed',
      synthesizedPartCount === 0
        ? 'synthesizeModules 产出 0 件空模型：拒绝宣称重建成功'
        : 'synthesizeModules 合成失败：拒绝放行未完成模型',
      {
        observations,
        observationReport,
        proposals: proposalBundle.proposals,
        shapeHints: proposalBundle.shapeHints,
        proposalWarnings: proposalBundle.warnings,
        model: synthesis.model,
        synthesis: { ok: synthesis.ok, warnings: synthesis.warnings, stats: synthesis.validation?.stats ?? null },
        photoWarnings: photos.warnings,
        stages,
      },
    );
  }

  const validation = validate(synthesis.model, catalog, { seamAudit: true, motionAudit: true });
  const structuralWarnings = validation.warnings.filter((warning) => STRUCTURAL_WARNING_CODES.includes(warning.code));
  const validateComponents = validation.stats?.connectedComponents ?? synthesis.validation?.stats?.connectedComponents ?? 0;
  stages.validate = {
    ok: validation.errors.length === 0
      && structuralWarnings.length === 0
      && synthesizedPartCount > 0
      && validateComponents === 1,
    errors: validation.errors.length,
    warnings: validation.warnings.length,
    structuralWarnings: structuralWarnings.length,
    structuralWarningCodes: structuralWarnings.map((warning) => warning.code),
  };

  const baseExtra = {
    observations,
    observationReport,
    proposals: proposalBundle.proposals,
    shapeHints: proposalBundle.shapeHints,
    proposalWarnings: proposalBundle.warnings,
    model: synthesis.model,
    synthesis: { ok: synthesis.ok, warnings: synthesis.warnings, stats: synthesis.validation?.stats ?? null },
    validation: {
      ok: validation.errors.length === 0,
      errors: validation.errors,
      warnings: validation.warnings,
      stats: validation.stats,
    },
    structuralWarnings,
    photoWarnings: photos.warnings,
    stages,
  };

  let gtReport = null;
  let partF1Gate = null;
  if (truthModel) {
    const [{ evaluateAgainstGroundTruth }, { evaluatePartF1Gate }] = await Promise.all([
      import('../../../../tools/eval-gt.mjs'),
      import('../../../../tools/part-f1-gate.mjs'),
    ]);
    gtReport = evaluateAgainstGroundTruth(synthesis.model, truthModel, catalog);
    partF1Gate = evaluatePartF1Gate({ gtReport, ceilings });
    stages.groundTruth = { ok: partF1Gate.ok, code: partF1Gate.code };
  }

  const structuralOk = validation.errors.length === 0
    && structuralWarnings.length === 0
    && synthesizedPartCount > 0
    // `synthesizeModules` 与最终 `validate` 都必须确认是单一连通刚体（components === 1），
    // 不允许散件或 0 件空壳混过去。
    && (synthesis.validation?.stats?.connectedComponents ?? 0) === 1
    && validateComponents === 1;
  const gateOk = partF1Gate ? partF1Gate.ok : true;
  if (!structuralOk) {
    const codes = [...validation.errors.map((error) => error.code), ...structuralWarnings.map((warning) => warning.code)];
    return {
      ok: false,
      status: 'pipeline-invalid-model',
      stage: 'validate',
      verdict: {
        ok: false,
        code: 'pipeline-invalid-model',
        message: `合成模型未通过 validate（错误 ${validation.errors.length} / 结构告警 ${structuralWarnings.length}）`,
        codes,
      },
      ...baseExtra,
      ...(gtReport ? { gtReport, partF1Gate } : {}),
    };
  }
  if (!gateOk) {
    return {
      ok: false,
      status: 'part-f1-gate-failed',
      stage: 'part-f1-gate',
      verdict: {
        ok: false,
        code: partF1Gate.code || 'part-f1-gate-failed',
        message: '重建结果未达到 Part 级 F1 门禁（门禁不过就是不过，不做四舍五入）',
      },
      ...baseExtra,
      ...(gtReport ? { gtReport, partF1Gate } : {}),
    };
  }
  return {
    ok: true,
    status: 'complete',
    verdict: { ok: true, code: partF1Gate ? 'vlm-reconstruction-complete' : 'vlm-reconstruction-structural-only' },
    ...baseExtra,
    ...(gtReport ? { gtReport, partF1Gate } : {}),
  };
}
