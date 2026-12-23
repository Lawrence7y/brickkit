/** Eval 目标适配器：离线真实代码路径（mock/loopback HTTP）与显式 live 工具选择评测。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

import { createMcpServer } from '../src/mcp/server.js';
import {
  createHttpVlmAdapter,
  runLiveVlm,
  extractVlmJson,
} from '../src/core/convert/vlm/live-adapter.js';
import { validateObservationSet } from '../src/core/convert/vlm/observation-schema.js';
import {
  postOpenAiChat,
  extractOpenAiText,
  estimateTokensFromText,
  assertSafeRemoteEndpoint,
} from './llm-http.mjs';
import { normalizeTokenUsage } from './trace.mjs';

const DEFAULT_LIVE_TOOLS = Object.freeze([
  'catalog_search', 'colors_list', 'check_photos', 'model_validate', 'scaffold_generate',
  'photo_choices', 'model_edit', 'diff_run', 'identify_part', 'grill_scan', 'snap_compute',
]);

let sharedRepoServer = null;

export function getRepoMcpServer(rootDir) {
  if (!sharedRepoServer || sharedRepoServer.__rootDir !== rootDir) {
    sharedRepoServer = createMcpServer({ rootDir });
    sharedRepoServer.__rootDir = rootDir;
  }
  return sharedRepoServer;
}

export function substituteVars(value, vars) {
  if (typeof value === 'string') {
    let out = value;
    for (const [k, v] of Object.entries(vars)) out = out.split(`\${${k}}`).join(String(v));
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => substituteVars(v, vars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteVars(v, vars)]));
  }
  return value;
}

function linkDir(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return { ok: true, type: 'dir-link' };
  } catch (error) {
    return { ok: false, code: error?.code || 'SYMLINK_FAILED', message: String(error?.message || error) };
  }
}

function createTempWorkspace(rootDir, withEscapeLink = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-eval-ws-'));
  const catalogLink = linkDir(path.join(rootDir, 'catalog'), path.join(tmp, 'catalog'));
  if (!catalogLink.ok) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return { ok: false, code: 'catalog-link-failed', error: catalogLink.code };
  }
  if (withEscapeLink) {
    const extLink = linkDir(path.join(rootDir, 'examples'), path.join(tmp, 'escape_examples'));
    if (!extLink.ok) {
      fs.rmSync(tmp, { recursive: true, force: true });
      return { ok: false, code: 'escape-link-permission-denied', error: extLink.code };
    }
  }
  return { ok: true, dir: tmp };
}

export function normalizeMcpRpc(resp) {
  if (resp === null || resp === undefined) {
    return { nullResponse: true, idPresent: false, rpc: null, isError: null, data: null, promptText: null };
  }
  const hasError = Boolean(resp.error);
  const result = resp.result;
  const promptText = result?.messages?.[0]?.content?.text ?? null;
  return {
    nullResponse: false,
    idPresent: Object.hasOwn(resp, 'id'),
    rpc: {
      jsonrpc: resp.jsonrpc,
      errorCode: resp.error?.code ?? null,
      errorMessage: resp.error?.message ?? null,
      hasResult: Boolean(result),
    },
    isError: result?.isError ?? null,
    data: result?.structuredContent ?? result ?? null,
    promptText,
    contentTypes: Array.isArray(result?.content) ? result.content.map((c) => c?.type) : [],
  };
}

function assistantPayload(protocol, text) {
  if (protocol === 'anthropic') return { content: [{ type: 'text', text }] };
  return { choices: [{ message: { role: 'assistant', content: text } }] };
}

function responseBodySpec(spec = {}, protocol = 'openai') {
  if (spec.bodyText !== undefined) return String(spec.bodyText);
  if (spec.json !== undefined) return JSON.stringify(spec.json);
  if (spec.payload !== undefined) return JSON.stringify(spec.payload);
  if (spec.assistantText !== undefined) return JSON.stringify(assistantPayload(protocol, spec.assistantText));
  if (spec.emptyContent) return JSON.stringify(protocol === 'anthropic' ? { content: [] } : { choices: [{ message: { content: '' } }] });
  if (spec.missingChoices) return JSON.stringify({});
  return JSON.stringify(assistantPayload(protocol, '{}'));
}

function withDeadline(promise, timeoutMs) {
  let timer = null;
  const t0 = performance.now();
  return Promise.race([
    Promise.resolve(promise).then(
      (value) => ({ timedOut: false, value, elapsedMs: +(performance.now() - t0).toFixed(3) }),
      (error) => ({ timedOut: false, error, elapsedMs: +(performance.now() - t0).toFixed(3) }),
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({
        timedOut: true,
        elapsedMs: +(performance.now() - t0).toFixed(3),
      }), timeoutMs);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

async function runHttpVlmOffline(item, ctx) {
  const input = item.input || {};
  const protocol = input.protocol || input.adapterOptions?.protocol || 'openai';
  const adapterOpts = input.adapterOptions || {};
  const timeoutMs = Number(adapterOpts.timeoutMs || 1000);
  const harnessTimeoutMs = Number(input.harnessTimeoutMs || 1200);
  const state = { fetchCalls: 0, serverRequests: 0 };
  let server = null;
  const extraTimers = [];

  const traceFetch = (innerFetch) => async (url, init) => {
    const t = performance.now();
    const startOffsetMs = ctx.trace.nowOffset ? ctx.trace.nowOffset() : undefined;
    const resp = await innerFetch(url, init);
    ctx.trace.addEventStep('http_response_headers', performance.now() - t, {
      startOffsetMs,
      output: { status: resp?.status, ok: resp?.ok },
    });
    const wrapMethod = (methodName) => {
      if (typeof resp?.[methodName] !== 'function') return;
      const orig = resp[methodName].bind(resp);
      resp[methodName] = () => ctx.trace.span(`http_response_${methodName}`, async () => {
        const bodyOrJson = await orig();
        try {
          const parsed = typeof bodyOrJson === 'string' ? JSON.parse(bodyOrJson) : bodyOrJson;
          const usage = ctx.traceUsageFromPayload?.(parsed) ?? parsed?.usage;
          if (usage) ctx.trace.recordUsage(usage, 'api_usage');
        } catch { /* non-json body */ }
        return bodyOrJson;
      }, { model: adapterOpts.model || input.model || 'eval-stub-model' });
    };
    wrapMethod('json');
    wrapMethod('text');
    return resp;
  };

  let fetchImpl;
  let endpoint = adapterOpts.endpoint || 'https://offline-eval.invalid/v1';
  const adapterInput = {
    prompt: input.prompt ?? '观察这些照片并输出 observations v2',
    images: input.images || [],
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
  };

  if (item.target === 'http_vlm_local') {
    server = http.createServer((req, res) => {
      state.serverRequests += 1;
      let bytes = 0;
      req.on('data', (chunk) => { bytes += chunk.length; });
      req.on('end', () => {
        ctx.trace.addEventStep('local_server_request_received', 0, { output: { method: req.method, requestBytes: bytes } });
        const behavior = input.behavior || 'stall_body_ok';
        const status = behavior === 'stall_body_503' ? 503 : (input.status || 200);
        const body = responseBodySpec(input.response || {}, protocol);
        res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
        res.flushHeaders?.();
        if (behavior === 'stall_body_ok' || behavior === 'stall_body_503') return;
        const delay = Number(input.response?.bodyDelayMs || 100);
        const timer = setTimeout(() => {
          try { res.end(body); } catch { /* socket closed */ }
        }, delay);
        extraTimers.push(timer);
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    endpoint = `http://127.0.0.1:${port}/v1`;
    fetchImpl = traceFetch(globalThis.fetch);
  } else {
    fetchImpl = traceFetch(async () => {
      state.fetchCalls += 1;
      if (input.response?.headersDelayMs) {
        await new Promise((r) => setTimeout(r, Number(input.response.headersDelayMs)));
      }
      if (input.response?.networkError) {
        throw new Error(input.response.errorMessage || 'simulated network failure');
      }
      const status = Number(input.response?.status ?? 200);
      const body = responseBodySpec({
        ...(input.response || {}),
        ...(input.assistantText !== undefined && input.response?.assistantText === undefined ? { assistantText: input.assistantText } : {}),
      }, protocol);
      const makePending = () => new Promise(() => {});
      return {
        ok: status >= 200 && status < 300,
        status,
        json: () => (input.response?.stallBody ? makePending() : (input.response?.bodyText !== undefined
          ? Promise.resolve().then(() => JSON.parse(body))
          : Promise.resolve(input.response?.json !== undefined ? input.response.json : input.response?.payload !== undefined ? input.response.payload : JSON.parse(body)))),
        text: () => (input.response?.stallBody ? makePending() : Promise.resolve(body)),
      };
    });
  }

  try {
    const outcome = await ctx.trace.span('http_vlm_run', () => withDeadline((async () => {
      const adapter = createHttpVlmAdapter({
        endpoint,
        apiKey: adapterOpts.apiKey ?? (input.omitApiKey ? null : 'offline-eval-dummy-key'),
        model: input.omitModel ? null : (adapterOpts.model || input.model || 'eval-stub-model'),
        protocol,
        timeoutMs,
        fetchImpl,
        ...(adapterOpts.strictObservations !== undefined ? { strictObservations: adapterOpts.strictObservations } : {}),
      });
      if (input.omitEndpoint) {
        return runLiveVlm(adapterInput, { enabled: true, adapter: createHttpVlmAdapter({ fetchImpl }) });
      }
      return runLiveVlm(adapterInput, { enabled: true, adapter });
    })(), harnessTimeoutMs));
    if (outcome.error) throw outcome.error;
    if (outcome.timedOut) {
      return {
        status: 'harness-timeout',
        verdict: { ok: false, code: 'harness-timeout', message: '用例看护超时：adapter 在 timeoutMs 之后仍未返回' },
        _harness: {
          harnessTimeout: true,
          configuredTimeoutMs: timeoutMs,
          harnessTimeoutMs,
          elapsedMs: outcome.elapsedMs,
          serverRequests: state.serverRequests,
          fetchCalls: state.fetchCalls,
        },
      };
    }
    return {
      ...outcome.value,
      _harness: {
        harnessTimeout: false,
        configuredTimeoutMs: timeoutMs,
        elapsedMs: outcome.elapsedMs,
        serverRequests: state.serverRequests,
        fetchCalls: state.fetchCalls,
      },
    };
  } finally {
    for (const t of extraTimers) clearTimeout(t);
    if (server) {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      await new Promise((resolve) => {
        const done = () => resolve();
        server.close(done);
        setTimeout(done, 200).unref?.();
      });
    }
  }
}

async function runLiveAdapterInjected(item, ctx) {
  const input = item.input || {};
  const adapter = async () => {
    if (input.throwMessage) throw new Error(input.throwMessage);
    return input.returnValue;
  };
  return ctx.trace.span('runLiveVlm_injected', () => runLiveVlm(input.callInput || { prompt: 'x' }, {
    enabled: input.enabled === true,
    adapter: input.noAdapter ? undefined : adapter,
  }));
}

function parseStdioFrames(text, flush = false) {
  const out = [];
  let buf = Buffer.from(String(text || ''), 'utf8');
  while (buf.length) {
    if (/^Content-Length:/i.test(buf.toString('utf8'))) {
      const str = buf.toString('utf8');
      const crlf = str.indexOf('\r\n\r\n');
      const lf = str.indexOf('\n\n');
      const sep = crlf >= 0 ? crlf : lf;
      if (sep < 0) break;
      const sepLen = crlf >= 0 ? 4 : 2;
      const m = str.slice(0, sep).match(/Content-Length:\s*(\d+)/i);
      if (!m) { buf = buf.subarray(sep + sepLen); continue; }
      const len = Number(m[1]);
      if (buf.length < sep + sepLen + len) break;
      const payload = buf.subarray(sep + sepLen, sep + sepLen + len).toString('utf8');
      buf = buf.subarray(sep + sepLen + len);
      try { out.push(JSON.parse(payload)); } catch { /* ignore malformed test response */ }
    } else {
      const idx = buf.indexOf('\n');
      if (idx < 0) break;
      const line = buf.subarray(0, idx).toString('utf8').trim();
      buf = buf.subarray(idx + 1);
      if (line) { try { out.push(JSON.parse(line)); } catch { /* ignore */ } }
    }
  }
  if (flush) {
    const rem = buf.toString('utf8').trim();
    if (rem && !/^Content-Length:/i.test(rem)) {
      try { out.push(JSON.parse(rem)); } catch { /* ignore */ }
    }
  }
  return out;
}

function minimalChildEnv() {
  const env = {};
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

async function runMcpStdio(item, ctx) {
  const input = item.input || {};
  const rootDir = ctx.rootDir;
  const SENTINEL_ID = 987654321;
  const skipSentinel = input.skipSentinel === true;
  const maxWaitMs = Number(input.maxWaitMs || 8000);
  const settleMs = Number(input.settleMs || 120);
  return ctx.trace.span('mcp_stdio_process', () => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.join(rootDir, 'cli/brickkit.mjs'), 'mcp'], {
      cwd: rootDir,
      env: minimalChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks = [];
    let stderrBytes = 0;
    let finished = false;
    proc.stdout.on('data', (d) => chunks.push(Buffer.from(d)));
    proc.stderr.on('data', (d) => { stderrBytes += d.length; });
    proc.on('error', reject);

    const drainText = () => (chunks.length ? Buffer.concat(chunks.splice(0)).toString('utf8') : '');
    let stdoutText = '';

    const framesToSend = [...(input.frames || [])];
    if (!skipSentinel) framesToSend.push({ mode: 'line', value: { jsonrpc: '2.0', id: SENTINEL_ID, method: 'ping' } });
    for (const frame of framesToSend) {
      if (frame.mode === 'content-length') {
        const payload = typeof frame.value === 'string' ? frame.value : JSON.stringify(frame.value);
        proc.stdin.write(`Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`);
      } else {
        proc.stdin.write(`${typeof frame.value === 'string' ? frame.value : JSON.stringify(frame.value)}\n`);
      }
    }

    const t0 = Date.now();
    const poll = setInterval(() => {
      if (finished) return;
      stdoutText += drainText();
      const parsed = parseStdioFrames(stdoutText, false);
      const sentinelReceived = skipSentinel ? true : parsed.some((r) => r.id === SENTINEL_ID);
      if (sentinelReceived || Date.now() - t0 >= maxWaitMs) {
        clearInterval(poll);
        finished = true;
        setTimeout(() => {
          stdoutText += drainText();
          try { proc.stdin.end(); } catch { /* ignore */ }
          setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } }, 80).unref?.();
          const finalParsed = parseStdioFrames(stdoutText, true).filter((r) => r.id !== SENTINEL_ID);
          const responses = finalParsed.map((r) => ({
            idPresent: Object.hasOwn(r, 'id'),
            id: r.id ?? null,
            errorCode: r.error?.code ?? null,
            hasResult: Boolean(r.result),
            isError: r.result?.isError ?? null,
            toolCount: Array.isArray(r.result?.tools) ? r.result.tools.length : undefined,
          }));
          resolve({
            responseCount: responses.length,
            idlessResponseCount: responses.filter((r) => !r.idPresent).length,
            sentinelReceived: skipSentinel ? undefined : parsed.some((r) => r.id === SENTINEL_ID),
            responses,
            stderrNonEmpty: stderrBytes > 0,
          });
        }, settleMs);
      }
    }, 25);
  }));
}

async function runMcpTarget(item, ctx, caseTmpDir) {
  const input = item.input || {};
  const needsTemp = input.serverRootMode === 'temp_workspace' || input.junction || input.setupFiles;
  let tempWorkspace = null;
  if (needsTemp) {
    tempWorkspace = createTempWorkspace(ctx.rootDir, Boolean(input.junction));
    if (!tempWorkspace.ok) {
      return { skippedReason: `os-link-unavailable:${tempWorkspace.code}`, setupError: tempWorkspace.error };
    }
  }
  const workspaceDir = tempWorkspace?.dir || caseTmpDir;
  try {
    if (input.setupFiles && tempWorkspace) {
      for (const [rel, content] of Object.entries(input.setupFiles)) {
        const abs = path.join(tempWorkspace.dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
      }
    }
    const rootDir = tempWorkspace?.dir || ctx.rootDir;
    const server = rootDir === ctx.rootDir
      ? getRepoMcpServer(ctx.rootDir)
      : createMcpServer({ rootDir, allowedRoots: [path.join(ctx.rootDir, 'catalog')] });
    const message = substituteVars(input.message || {}, { WORKSPACE: workspaceDir, CASE_TMP: caseTmpDir });
    const response = await ctx.trace.span(
      `mcp_${input.message?.method || 'unknown'}`,
      () => Promise.resolve(server.handleMessage(message)),
      { tool: { method: input.message?.method, name: input.message?.params?.name } },
    );
    return normalizeMcpRpc(response);
  } finally {
    if (tempWorkspace?.dir) fs.rmSync(tempWorkspace.dir, { recursive: true, force: true });
  }
}

function cleanJsonSchemaForTool(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const out = {};
  for (const key of ['type', 'description', 'enum', 'minimum', 'maximum', 'minItems', 'maxItems']) {
    if (schema[key] === undefined) continue;
    out[key] = key === 'type' && Array.isArray(schema[key]) ? schema[key][0] : schema[key];
  }
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, cleanJsonSchemaForTool(v)]));
  }
  if (schema.items) out.items = cleanJsonSchemaForTool(schema.items);
  if (schema.required) out.required = schema.required;
  if (schema.additionalProperties !== undefined) out.additionalProperties = schema.additionalProperties;
  if (!out.type) out.type = out.properties ? 'object' : 'string';
  return out;
}

async function runLiveChatTarget(item, ctx, caseTmpDir) {
  const input = item.input || {};
  const live = ctx.live || {};
  const endpoint = live.endpoint || process.env.EVAL_LLM_ENDPOINT;
  const model = live.model || process.env.EVAL_LLM_MODEL;
  const apiKeyEnv = live.apiKeyEnv || 'OPENAI_API_KEY';
  const apiKey = process.env[apiKeyEnv];
  assertSafeRemoteEndpoint(endpoint);
  if (!apiKey) throw new Error(`缺少环境变量 ${apiKeyEnv}（live 模式不会把 Key 写入参数或日志）`);

  const server = getRepoMcpServer(ctx.rootDir);
  const wantedTools = input.tools || DEFAULT_LIVE_TOOLS;
  const selected = server.tools.filter((t) => wantedTools.includes(t.name));
  const toolDefs = selected.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: cleanJsonSchemaForTool(t.inputSchema) },
  }));

  const systemPrompt = input.system || [
    '你是 BrickKit 乐高照片重建 Agent 的工具规划器。根据用户目标选择合适工具或请求澄清。',
    '硬边界：不捏造零件号、三维坐标或照片证据；几何修改优先 scaffold_generate / model_edit 等确定性工具，坐标用 snap_compute 计算；修改后需要 model_validate 与 diff_run 双门槛验证。',
    '不确定、缺少照片/模型路径或需求有歧义时先澄清；超出积木重建范围的问题不要强行调用积木工具。',
    '本评测默认 dry-run 工具结果，不要声称已经完成真实重建或已经生成文件。',
  ].join('\n');
  const messages = [{ role: 'system', content: systemPrompt }, ...(input.messages || [{ role: 'user', content: input.prompt || '' }])];
  const maxTurns = Math.max(1, Number(input.maxTurns || 1));
  const maxTokens = Number(input.maxTokens || live.maxTokens || 400);
  const maxTokensParam = live.maxTokensParam || 'max_tokens';
  const toolCalls = [];
  let finalText = '';
  let malformedToolCallCount = 0;
  let httpAttempts = 0;
  const usageRecords = [];

  for (let turn = 1; turn <= maxTurns; turn++) {
    const s = ctx.trace.startSpan(`live_llm_turn_${turn}`, { model, input: { messageCount: messages.length, toolCount: toolDefs.length } });
    try {
      const res = await postOpenAiChat({
        endpoint,
        apiKey,
        model,
        body: {
          messages,
          ...(toolDefs.length ? { tools: toolDefs, tool_choice: input.toolChoice || 'auto' } : {}),
          temperature: 0,
          [maxTokensParam]: maxTokens,
          ...(live.thinkingType ? { thinking: { type: live.thinkingType } } : {}),
        },
        timeoutMs: live.timeoutMs || 60000,
        retries: live.retries ?? 1,
        retryTimeouts: false,
        ...(ctx.budgetedFetch ? { fetchImpl: ctx.budgetedFetch } : {}),
      });
      httpAttempts += res.attempts;
      const u = normalizeTokenUsage(res.payload.usage);
      usageRecords.push(u);
      if (u) ctx.trace.recordUsage(u, 'api_usage');
      else ctx.trace.recordUsage({
        prompt_tokens: estimateTokensFromText(messages.map((m) => typeof m.content === 'string' ? m.content : '').join('\n')),
        completion_tokens: estimateTokensFromText(extractOpenAiText(res.payload)),
      }, 'estimated');
      s.end('ok', { httpStatus: res.httpStatus, attempts: res.attempts, usage: u });

      const message = res.payload?.choices?.[0]?.message || {};
      const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      finalText = extractOpenAiText(res.payload);
      messages.push({
        role: 'assistant',
        content: message.content ?? null,
        ...(rawCalls.length ? { tool_calls: rawCalls } : {}),
      });
      if (!rawCalls.length) break;

      const parsedTurnCalls = rawCalls.map((tc) => {
        const name = tc?.function?.name || '';
        const rawArgs = tc?.function?.arguments ?? '{}';
        let args;
        try { args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs; } catch { args = undefined; }
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          malformedToolCallCount += 1;
          args = { __parseError: true };
        }
        return { id: tc.id || `call_${toolCalls.length + 1}`, name, args };
      });
      for (const c of parsedTurnCalls) toolCalls.push({ name: c.name, arguments: c.args });
      if (turn >= maxTurns) break;

      for (const c of parsedTurnCalls) {
        let toolResult;
        if (live.executeTools) {
          const r = await ctx.trace.span(`execute_tool_${c.name}`, () => server.handleMessage({
            jsonrpc: '2.0', id: turn * 100 + toolCalls.length, method: 'tools/call', params: { name: c.name, arguments: c.args },
          }), { tool: { name: c.name, arguments: c.args } });
          toolResult = r?.result?.structuredContent || r?.error || r?.result || { ok: false };
        } else {
          toolResult = { ok: true, dryRun: true, message: '仅评测工具选择：未执行真实工具' };
        }
        messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(toolResult).slice(0, 8000) });
      }
    } catch (error) {
      s.end('error', undefined, error);
      throw error;
    }
  }

  const promptText = messages.map((m) => typeof m.content === 'string' ? m.content : '').join('\n');
  const allHaveUsage = usageRecords.length > 0 && usageRecords.every(Boolean);
  const inputTokens = allHaveUsage ? usageRecords.reduce((n, u) => n + (u.input_tokens || 0), 0) : estimateTokensFromText(promptText);
  const outputTokens = allHaveUsage ? usageRecords.reduce((n, u) => n + (u.output_tokens || 0), 0) : estimateTokensFromText(finalText);
  return {
    model,
    toolNames: toolCalls.map((c) => c.name),
    toolCalls,
    firstToolName: toolCalls[0]?.name ?? null,
    firstToolArgs: toolCalls[0]?.arguments ?? null,
    malformedToolCallCount,
    finalText,
    refusalOrClarification: /(?:无法|不能|抱歉|请提供|请确认|哪个|哪张|哪些|照片|尺寸|不清楚|不确定|超出.{0,8}范围|需要.{0,8}信息|cannot|can't|unable|sorry|could you|clarify|which|please provide)/i.test(finalText),
    httpAttempts,
    usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
    tokenSource: allHaveUsage ? 'api_usage' : 'estimated',
  };
}

export async function executeTarget(item, ctx, caseTmpDir) {
  switch (item.target) {
    case 'http_vlm':
    case 'http_vlm_local':
      return runHttpVlmOffline(item, ctx);
    case 'live_adapter':
      return runLiveAdapterInjected(item, ctx);
    case 'extract_json':
      return ctx.trace.span('extract_vlm_json', () => ({ parsed: extractVlmJson(item.input?.text) }), { input: item.input });
    case 'observation_schema':
      return ctx.trace.span('validate_observation_set', () => {
        const report = validateObservationSet(item.input?.observations);
        return {
          ...report,
          errorCodes: report.errors.map((e) => e.code),
          warningCodes: report.warnings.map((w) => w.code),
        };
      });
    case 'mcp':
      return runMcpTarget(item, ctx, caseTmpDir);
    case 'mcp_stdio':
      return runMcpStdio(item, ctx);
    case 'live_chat':
      return runLiveChatTarget(item, ctx, caseTmpDir);
    default:
      throw new Error(`未知 target：${item.target}`);
  }
}
