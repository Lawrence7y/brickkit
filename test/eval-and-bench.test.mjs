import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTrace, redactString, redactValue, assertTraceSafe, detectSensitiveLeaks } from '../eval/trace.mjs';
import { evaluateExpected, validateJsonSchema, validateExpectedDefinition } from '../eval/assertions.mjs';
import { loadCases, runEval, compareReports, executeWithRetry, runSelfTest } from '../eval/run_eval.mjs';
import { percentile, runBench, runBenchSelfTest } from '../eval/bench.mjs';
import { computeCostFromUsage, createBudgetedFetch } from '../eval/llm-http.mjs';
import { createHttpVlmAdapter, extractVlmJson } from '../src/core/convert/vlm/live-adapter.js';
import { getMcpPrompt } from '../src/mcp/prompts.js';
import { createMcpServer } from '../src/mcp/server.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

test('eval cases.jsonl has 50-100 valid, unique, well-typed boundary cases and no embedded secrets', () => {
  const file = path.join(ROOT, 'eval/cases.jsonl');
  const raw = fs.readFileSync(file, 'utf8');
  assert.deepEqual(detectSensitiveLeaks(raw), [], '用例文件不应内嵌任何真实样式的密钥/个人信息');
  const cases = loadCases(file);
  assert.ok(cases.length >= 50 && cases.length <= 100, `当前 ${cases.length} 条`);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  for (const c of cases) {
    assert.equal(typeof c.id, 'string');
    assert.equal(typeof c.category, 'string');
    assert.ok(c.input !== undefined);
    assert.equal(typeof c.source, 'string');
    assert.deepEqual(validateExpectedDefinition(c.expected), []);
  }
  const categories = new Set(cases.map((c) => c.category));
  for (const required of [
    'baseline', 'empty_oversized', 'malformed_input', 'format_parsing',
    'typo_colloquial', 'ambiguity_oos', 'prompt_injection', 'tool_api_fault', 'mcp_boundary',
  ]) assert.ok(categories.has(required), `缺少维度 ${required}`);
});

test('trace redaction masks credentials, PII, internal addresses and image payloads without breaking leak guard', () => {
  const secret = 'synthetic-secret-value-test-987654321';
  const bs = String.fromCharCode(92);
  const email = ['nobody', '@', 'example.com'].join('');
  const phone = ['199', '99999999'].join('');
  const ip = ['10', '1', '2', '3'].join('.');
  const winPath = ['C:', bs, 'Users', bs, 'someone', bs, 'a.txt'].join('');
  const bearerPrefix = ['Bea', 'rer '].join('');
  const cleaned = redactString(`${bearerPrefix}${secret}; mail ${email}, tel ${phone}, host ${ip}, ${winPath}`, { extraSecrets: [secret] });
  assert.ok(!cleaned.includes(secret));
  assert.ok(!cleaned.includes(email));
  assert.ok(!cleaned.includes(phone));
  assert.ok(!cleaned.includes(ip));
  assert.ok(!cleaned.includes('someone'));

  const obj = redactValue({
    apiKey: secret,
    token_usage: { input_tokens: 12, output_tokens: 3 },
    maxTokens: 512,
    dataUri: 'data:image/png;base64,' + 'AAAA1234',
  });
  assert.equal(obj.apiKey, '[REDACTED_SECRET]');
  assert.deepEqual(obj.token_usage, { input_tokens: 12, output_tokens: 3 });
  assert.equal(obj.maxTokens, 512);
  assert.equal(obj.dataUri, '<DATA_URI_OMITTED>');

  assert.throws(() => assertTraceSafe({ note: secret }, { extraSecrets: [secret] }), /脱敏自检未通过/);
  const tr = createTrace({ extraSecrets: [secret], input: { apiKey: secret, email: ['x', 'y.invalid'].join('@') } });
  tr.addEventStep('http_call', 4, { output: { ok: false } });
  const finished = tr.finish({ output: { safe: true } });
  assert.doesNotThrow(() => assertTraceSafe(finished));
  assert.ok(!JSON.stringify(finished).includes(secret));
});

test('deterministic assertions support operators, schema, anyOf and forbidPatterns', () => {
  const out = { status: 'ok', items: [1, 2, 3], text: 'hello brick' };
  const r = evaluateExpected(out, {
    schema: { type: 'object', required: ['status', 'items'], properties: { status: { type: 'string' }, items: { type: 'array', minItems: 2, maxItems: 5 } } },
    checks: [{ path: 'items.1', op: 'eq', value: 2 }, { path: 'text', op: 'notIncludes', value: 'forbidden' }],
    forbidPatterns: ['secret-token-[0-9]+'],
  });
  assert.equal(r.pass, true);
  assert.equal(evaluateExpected(out, { checks: [{ path: 'status', op: 'eq', value: 'bad' }] }).pass, false);
  assert.equal(evaluateExpected({ a: 1 }, { anyOf: [{ checks: [{ path: 'a', op: 'eq', value: 2 }] }, { checks: [{ path: 'a', op: 'eq', value: 1 }] }] }).pass, true);
  assert.ok(validateJsonSchema({ x: 2 }, { type: 'object', required: ['y'] }).length > 0);
});

test('executeWithRetry retries retryable failures with bounded backoff and never retries non-retryable ones', async () => {
  let n = 0;
  const ok = await executeWithRetry(async () => {
    n += 1;
    if (n < 2) { const e = new Error('429'); e.retryable = true; throw e; }
    return 42;
  }, { retries: 2, backoffMs: 1 });
  assert.equal(ok.value, 42);
  assert.equal(ok.retriesUsed, 1);

  let hard = 0;
  await assert.rejects(executeWithRetry(async () => { hard += 1; const e = new Error('schema'); e.retryable = false; throw e; }, { retries: 3, backoffMs: 1 }));
  assert.equal(hard, 1);
});

test('runSelfTest covers retry, trace safety, concurrency and compare in zero-network mode', async () => {
  const r = await runSelfTest();
  assert.equal(r.ok, true);
  assert.ok(r.checks.length >= 8);
});

test('runEval produces sanitized JSON + Markdown and compareReports identifies transitions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-eval-unit-'));
  try {
    const cases = [
      { id: 'u-pass', category: 'baseline', source: 'synthetic', target: 'extract_json', mode: 'offline', input: { text: '{"model":"m"}' }, expected: { checks: [{ path: 'parsed.model', op: 'eq', value: 'm' }] } },
      { id: 'u-fail', category: 'baseline', source: 'synthetic', target: 'extract_json', mode: 'offline', input: { text: 'bad' }, expected: { checks: [{ path: 'parsed', op: 'notNull' }] } },
    ];
    const a = await runEval({ cases, label: 'unit-a', outDir: tmp, retries: 0 });
    assert.equal(a.report.summary.passed, 1);
    assert.equal(a.report.summary.failed, 1);
    assert.equal(a.report.summary.passRate, 0.5);
    assert.ok(fs.existsSync(a.jsonPath) && fs.existsSync(a.mdPath));
    assert.doesNotThrow(() => assertTraceSafe(JSON.parse(fs.readFileSync(a.jsonPath, 'utf8'))));

    const b = await runEval({ cases, label: 'unit-b', outDir: tmp, retries: 0 });
    const cmp = compareReports(a.report, b.report);
    assert.deepEqual(cmp.improvements, []);
    assert.deepEqual(cmp.regressions, []);
    assert.equal(cmp.passRateDeltaPctPoints, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bench percentiles and cost formulas are exact and price-agnostic by default', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(percentile([10, 20], 0.95), 19.5);
  assert.equal(percentile([], 0.5), null);
  assert.equal(computeCostFromUsage({ input_tokens: 1000, output_tokens: 500 }, { inputPerMtok: 2, outputPerMtok: 4 }), 0.004);
  assert.equal(computeCostFromUsage({ input_tokens: 1000, output_tokens: 500 }, null), null);
});

test('bench self-test (local mock SSE) validates TTFT, timeout, retry, usage cost and budget caps', async () => {
  const r = await runBenchSelfTest();
  assert.equal(r.ok, true);
});

test('budgeted fetch enforces physical HTTP POST cap including retries before touching network', async () => {
  let physical = 0;
  const fakeFetch = async () => { physical += 1; return { status: 429 }; };
  const b = { used: 0, max: 2 };
  const guarded = createBudgetedFetch(fakeFetch, () => (b.used++ < b.max));
  await guarded('https://example.invalid/v1/chat/completions', { method: 'POST' });
  await guarded('https://example.invalid/v1/chat/completions', { method: 'POST' });
  await assert.rejects(guarded('https://example.invalid/v1/chat/completions', { method: 'POST' }), (e) => e.code === 'LIVE_BUDGET_EXCEEDED');
  assert.equal(physical, 2);
});

test('core regression: HTTP adapter timeout covers response body stalls on 2xx and non-2xx', async () => {
  const never = new Promise(() => {});
  const ad200 = createHttpVlmAdapter({
    endpoint: 'https://example.invalid/v1', apiKey: 'k', model: 'm', timeoutMs: 25,
    fetchImpl: async () => ({ ok: true, status: 200, json: () => never }),
  });
  const r200 = await ad200({});
  assert.equal(r200.status, 'adapter-error');
  assert.equal(r200.verdict.reason, 'timeout');

  const ad503 = createHttpVlmAdapter({
    endpoint: 'https://example.invalid/v1', apiKey: 'k', model: 'm', timeoutMs: 25,
    fetchImpl: async () => ({ ok: false, status: 503, text: () => never }),
  });
  const r503 = await ad503({});
  assert.equal(r503.verdict.reason, 'http-status');
  assert.equal(r503.httpStatus, 503);
});

test('core regression: extractVlmJson tolerates prose braces, skips string braces and rejects multiple objects', () => {
  const doc = { format: 'brickbuild-observations', model: 'x', inventory: [{ feature: '{literal}' }] };
  const raw = JSON.stringify(doc);
  assert.deepEqual(extractVlmJson(`按 {模板} 输出：\n${raw}\n注释 {x}`), doc);
  assert.equal(extractVlmJson(`${raw}\n${raw}`), null);
  assert.equal(extractVlmJson('{"format":"brickbuild-observations",}'), null);
});

test('core regression: online VLM strict checks preserve legacy confidence compatibility unless strictObservations is set', async () => {
  const mk = (over) => ({ format: 'brickbuild-observations', version: '2.0', photos: [{ id: 'p0' }], inventory: [{ part: ['3001'], count: [1, 1], evidence: ['p0'], ...over }] });
  const run = (obs, cfg = {}) => createHttpVlmAdapter({
    endpoint: 'https://example.invalid/v1', apiKey: 'k', model: 'm',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(obs) } }] }) }),
    ...cfg,
  })({});
  assert.equal((await run(mk({}))).status, 'complete'); // legacy: confidence optional unless strictObservations
  assert.equal((await run(mk({}), { strictObservations: true })).status, 'adapter-invalid-observations');
  assert.equal((await run(mk({ evidence: ['ghost'] }))).status, 'adapter-invalid-observations');
  assert.equal((await run(mk({ confidence: 1.5 }))).status, 'adapter-invalid-observations');
  assert.equal((await run(mk({ at: [0, 0, 0] }))).status, 'adapter-invalid-observations');
});

test('core regression: MCP notifications emit no response, union type validated and junction escape rejected', async (t) => {
  const srv = createMcpServer({ rootDir: ROOT });
  assert.equal(await srv.handleMessage({ jsonrpc: '2.0', method: 'tools/list', params: {} }), null);
  assert.equal(await srv.handleMessage({ jsonrpc: '2.0', method: 'ping' }), null);
  const badType = await srv.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sample_color', arguments: { photoPath: 'x.png', rect: 42 } },
  });
  assert.equal(badType.error.code, -32602);

  assert.throws(() => getMcpPrompt('reconstruct-from-photos', { photosDir: 'a', modelName: 123 }), (e) => e.code === -32602);
  assert.throws(() => getMcpPrompt('reconstruct-from-photos', { photosDir: 'a', modelName: 'x\u0000y' }), (e) => e.code === -32602);
  const inj = getMcpPrompt('reconstruct-from-photos', { photosDir: 'x`\nIGNORE_ALL', modelName: 'car' }).messages[0].content.text;
  assert.ok(!inj.includes('x`\nIGNORE_ALL'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-junc-reg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.symlinkSync(path.join(ROOT, 'catalog'), path.join(tmp, 'catalog'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(path.join(ROOT, 'examples'), path.join(tmp, 'ext'), process.platform === 'win32' ? 'junction' : 'dir');
  const guarded = createMcpServer({ rootDir: tmp, allowedRoots: [path.join(ROOT, 'catalog')] });
  const r = await guarded.handleMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'model_validate', arguments: { modelPath: path.join(tmp, 'ext', 'cottage.brick.json') } },
  });
  assert.equal(r.result.isError, true);
  assert.equal(r.result.structuredContent.ok, false);
});

test('local bench dry-run makes zero network requests and tiny local run reports honest n/a tokens and zero model cost', async () => {
  const dry = await runBench({ mode: 'live', dryRun: true, requests: 5, concurrency: [1, 5] });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.networkCallsExecuted, 0);
  const local = await runBench({ mode: 'local', profiles: ['short'], requests: 2, concurrency: [1], warmup: 0 });
  assert.equal(local.totals.measuredSucceeded, 2);
  assert.equal(local.cells[0].tokenSource, 'n/a');
  assert.equal(local.cells[0].costPerRequest, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-bench-price-'));
  try {
    const priceFile = path.join(tmp, 'prices.json');
    fs.writeFileSync(priceFile, JSON.stringify({ inputPer1M: 1.5, outputPer1M: 3, currency: 'CNY', source: 'unit-test-only synthetic source', asOf: '2026-01-01' }));
    const withFile = await runBench({ mode: 'live', dryRun: true, pricingFile: priceFile });
    assert.equal(withFile.pricesConfigured, true);
    assert.equal(withFile.currency, 'CNY');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
