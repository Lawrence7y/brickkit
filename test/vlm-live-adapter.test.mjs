import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';
import {
  createLiveVlmAdapter,
  runLiveVlm,
  createHttpVlmAdapter,
  extractVlmJson,
  runVlmReconstructionPipeline,
  HTTP_VLM_PROTOCOLS,
  STRUCTURAL_WARNING_CODES,
  DEFAULT_VLM_PROMPTS,
  PENDING_STATUS,
  loadPhotoImages,
} from '../src/core/convert/vlm/live-adapter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 真实目录（含 LDraw 几何与扣合点）：闭环必须用真几何，否则连接边与碰撞检查都是空跑。 */
let realCatalogCache = null;
function realCatalog() {
  if (realCatalogCache) return realCatalogCache;
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  realCatalogCache = {
    parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
    colors: readJson('catalog/colors.json').colors,
  };
  return realCatalogCache;
}

const OBSERVATIONS_V2 = {
  format: 'brickbuild-observations',
  version: '2.0',
  model: 'tower',
  photos: [{ id: 'p0' }, { id: 'p1' }],
  inventory: [
    { part: ['3001'], color: 4, count: [1, 1], feature: 'core', evidence: ['p0'] },
    { part: ['3004'], color: 14, count: [1, 2], evidence: ['p1'] },
  ],
};

function mockFetch({ status = 200, payload = null, body = null, capture = null } = {}) {
  return async (url, init) => {
    if (capture) capture.push({ url, init });
    if (status < 200 || status >= 300) {
      return { ok: false, status, text: async () => String(body ?? '') };
    }
    if (body !== null) {
      return { ok: true, status, json: async () => JSON.parse(body) };
    }
    return { ok: true, status, json: async () => payload };
  };
}

const openAiPayload = (text) => ({ choices: [{ message: { role: 'assistant', content: text } }] });
const anthropicPayload = (text) => ({ content: [{ type: 'text', text }] });

// ---------------------------------------------------------------- 既有 fail-closed 契约

test('live VLM is disabled by default and reports an honest pending verdict', async () => {
  const result = await runLiveVlm({ prompt: 'observe' });
  assert.equal(result.status, 'pending-live-llm-api');
  assert.equal(result.verdict.ok, false);
  assert.equal(result.verdict.code, 'pending-live-llm-api');
});

test('pending status cannot be upgraded to ok true', async () => {
  const result = await runLiveVlm({}, {
    enabled: true,
    adapter: async () => ({ status: 'pending-live-llm-api', verdict: { ok: true, code: 'pending-live-llm-api' } }),
  });
  assert.equal(result.status, 'pending-live-llm-api');
  assert.equal(result.verdict.ok, false);
});

test('injected fake adapter uses the same contract', async () => {
  const adapter = createLiveVlmAdapter({
    enabled: true,
    adapter: async (input) => ({ status: 'complete', observations: input, verdict: { ok: true, code: 'fake-ok' } }),
  });
  const result = await adapter({ sample: 1 });
  assert.equal(result.status, 'complete');
  assert.equal(result.verdict.ok, true);
  assert.deepEqual(result.observations, { sample: 1 });
});

// ---------------------------------------------------------------- HTTP adapter

test('http adapter without endpoint or apiKey never touches the network', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error('不应被调用'); };
  for (const config of [
    { fetchImpl },
    { endpoint: 'https://example.invalid/v1', fetchImpl },
    { apiKey: 'secret', fetchImpl },
  ]) {
    const adapter = createHttpVlmAdapter(config);
    const result = await runLiveVlm({ prompt: 'x' }, { enabled: true, adapter });
    assert.equal(result.status, 'pending-live-llm-api', `缺凭证时必须 pending：${JSON.stringify(config)}`);
    assert.equal(result.verdict.ok, false);
    assert.equal(result.verdict.code, 'pending-live-llm-api');
  }
  assert.equal(calls, 0, '缺凭证时不得发出任何网络请求');
});

test('http adapter speaks the OpenAI chat/completions protocol and unwraps a fenced JSON answer', async () => {
  const capture = [];
  const text = ['```json', JSON.stringify(OBSERVATIONS_V2, null, 2), '```'].join('\n');
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.openai.com/v1',
    apiKey: 'k-123',
    model: 'gpt-4o-mini',
    protocol: 'openai',
    fetchImpl: mockFetch({ payload: openAiPayload(text), capture }),
    headers: { 'x-trace': 'test' },
  });

  const result = await runLiveVlm({
    prompt: 'observe this tower',
    images: [{ id: 'p0', mediaType: 'image/png', base64: 'AAAA' }],
  }, { enabled: true, adapter });

  assert.equal(result.status, 'complete', JSON.stringify(result.verdict));
  assert.equal(result.verdict.ok, true);
  assert.deepEqual(result.observations, OBSERVATIONS_V2, '必须原样透出 observations v2');

  assert.equal(capture.length, 1);
  const [{ url, init }] = capture;
  assert.equal(url, 'https://api.openai.com/v1/chat/completions', 'base URL 应自动补上 /chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, 'Bearer k-123');
  assert.equal(init.headers['x-trace'], 'test', '调用方自定义 header 必须保留');
  const body = JSON.parse(init.body);
  assert.equal(body.model, 'gpt-4o-mini');
  assert.equal(body.messages[0].role, 'system');
  const userContent = body.messages[1].content;
  assert.equal(userContent[0].type, 'text');
  assert.equal(userContent[1].type, 'image_url');
  assert.equal(userContent[1].image_url.url, 'data:image/png;base64,AAAA', '图片必须以 data URI 内联');
});

test('http adapter speaks the Anthropic messages protocol with a base64 image block', async () => {
  const capture = [];
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.anthropic.com/v1/messages',
    apiKey: 'a-456',
    model: 'claude-sonnet-4',
    protocol: 'anthropic',
    fetchImpl: mockFetch({ payload: anthropicPayload(JSON.stringify(OBSERVATIONS_V2)), capture }),
  });

  const result = await runLiveVlm({
    images: [{ id: 'p0', mediaType: 'image/jpeg', base64: 'BBBB' }],
  }, { enabled: true, adapter });

  assert.equal(result.status, 'complete', JSON.stringify(result.verdict));
  assert.deepEqual(result.observations, OBSERVATIONS_V2);

  const [{ url, init }] = capture;
  assert.equal(url, 'https://api.anthropic.com/v1/messages', '已经带 /messages 时不得重复拼接');
  assert.equal(init.headers['x-api-key'], 'a-456');
  assert.equal(init.headers['anthropic-version'], '2023-06-01');
  const body = JSON.parse(init.body);
  assert.equal(typeof body.system, 'string');
  const blocks = body.messages[0].content;
  assert.equal(blocks[1].type, 'image');
  assert.equal(blocks[1].source.type, 'base64');
  assert.equal(blocks[1].source.media_type, 'image/jpeg');
  assert.equal(blocks[1].source.data, 'BBBB');
});

test('http adapter fails closed on HTTP 500', async () => {
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1',
    apiKey: 'k',
    model: 'm',
    fetchImpl: mockFetch({ status: 500, body: 'upstream exploded' }),
  });
  const result = await runLiveVlm({}, { enabled: true, adapter });
  assert.equal(result.status, 'adapter-error');
  assert.equal(result.verdict.ok, false);
  assert.equal(result.verdict.code, 'adapter-error');
  assert.equal(result.verdict.reason, 'http-status');
  assert.equal(result.httpStatus, 500);
  assert.match(result.bodyExcerpt, /upstream exploded/);
});

test('http adapter fails closed on timeouts without throwing', async () => {
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1',
    apiKey: 'k',
    model: 'm',
    timeoutMs: 10,
    fetchImpl: () => new Promise(() => {}),
  });
  const result = await runLiveVlm({}, { enabled: true, adapter });
  assert.equal(result.status, 'adapter-error');
  assert.equal(result.verdict.ok, false);
  assert.equal(result.verdict.reason, 'timeout');
});

test('http adapter fails closed on invalid JSON in the response body and in the model text', async () => {
  const brokenBody = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm',
    fetchImpl: mockFetch({ body: 'not json at all' }),
  });
  const r1 = await runLiveVlm({}, { enabled: true, adapter: brokenBody });
  assert.equal(r1.status, 'adapter-error');
  assert.equal(r1.verdict.ok, false);
  assert.equal(r1.verdict.reason, 'invalid-response-json');

  const proseOnly = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm',
    fetchImpl: mockFetch({ payload: openAiPayload('Sure! The model looks like a small tower.') }),
  });
  const r2 = await runLiveVlm({}, { enabled: true, adapter: proseOnly });
  assert.equal(r2.status, 'adapter-error');
  assert.equal(r2.verdict.ok, false);
  assert.equal(r2.verdict.reason, 'invalid-json');
});

test('http adapter fails closed on observations that violate the v2 schema', async () => {
  const invalid = {
    format: 'brickbuild-observations',
    version: '2.0',
    photos: [{ id: 'p0' }],
    surfaces: [{ id: 'roof', kind: 'not-a-kind', region: { x: [3, 1] } }],
  };
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm',
    fetchImpl: mockFetch({ payload: openAiPayload(JSON.stringify(invalid)) }),
  });
  const result = await runLiveVlm({}, { enabled: true, adapter });
  assert.equal(result.status, 'adapter-invalid-observations');
  assert.equal(result.verdict.ok, false);
  assert.equal(result.verdict.code, 'adapter-invalid-observations');
  assert.ok(result.verdict.errors.some((e) => e.code === 'obs-surface-kind'));
  assert.ok(result.verdict.errors.some((e) => e.code === 'obs-region-order'));
});

test('http adapter rejects observations v1: the wire contract is v2', async () => {
  const v1 = { format: 'brickbuild-observations', version: '1.0', photos: [{ id: 'p0' }] };
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm',
    fetchImpl: mockFetch({ payload: openAiPayload(JSON.stringify(v1)) }),
  });
  const result = await runLiveVlm({}, { enabled: true, adapter });
  assert.equal(result.status, 'adapter-invalid-observations');
  assert.equal(result.verdict.ok, false);
  assert.ok(result.verdict.errors.some((e) => e.code === 'obs-version-v2-required'));
});

test('json extraction tolerates fences, prose and bare documents', () => {
  assert.deepEqual(extractVlmJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractVlmJson('here you go: {"a":2} thanks'), { a: 2 });
  assert.deepEqual(extractVlmJson('{"a":3}'), { a: 3 });
  assert.equal(extractVlmJson('no json here'), null);
  assert.equal(extractVlmJson(''), null);
});

// ---------------------------------------------------------------- 端到端管线

function makePhotoFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-vlm-photos-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(ROOT, 'bench/fixtures/cottage-photos/flat_0.png');
  fs.copyFileSync(source, path.join(dir, 'flat_0.png'));
  const photoSet = {
    format: 'brickbuild-photos',
    version: '0.1',
    photos: [{ id: 'p0', file: 'flat_0.png', kind: 'exterior' }],
  };
  fs.writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(photoSet));
  return { dir, photoSetPath: path.join(dir, 'photos.json') };
}

test('pipeline is pending and makes zero network calls unless enabled', async (t) => {
  const { photoSetPath } = makePhotoFixture(t);
  let calls = 0;
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1',
    apiKey: 'k',
    model: 'm',
    fetchImpl: async () => { calls += 1; throw new Error('不应被调用'); },
  });
  const result = await runVlmReconstructionPipeline({
    photoSet: photoSetPath,
    catalog: null,
    adapter,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'pending-live-llm-api');
  assert.equal(result.verdict.ok, false);
  assert.equal(result.verdict.code, 'pending-live-llm-api');
  assert.equal(result.stage, 'live-vlm');
  assert.equal(calls, 0, '未启用时不得发出任何网络请求');
  assert.equal(result.model, undefined, '没数就没有模型，不得凭空产出');
});

test('pipeline closes the loop: photos → HTTP mock → observations v2 → proposeParts → synthesizeModules → validate', async (t) => {
  const { photoSetPath } = makePhotoFixture(t);
  const catalog = realCatalog();

  const capture = [];
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1',
    apiKey: 'k',
    model: 'm',
    fetchImpl: mockFetch({ payload: openAiPayload(JSON.stringify(OBSERVATIONS_V2)), capture }),
  });

  const result = await runVlmReconstructionPipeline({
    photoSet: photoSetPath,
    catalog,
    adapter,
    enabled: true,
  });

  assert.equal(capture.length, 1, '启用后只发一次真实 HTTP 调用');
  const body = JSON.parse(capture[0].init.body);
  const imageUrl = body.messages[1].content.find((c) => c.type === 'image_url')?.image_url?.url ?? '';
  assert.match(imageUrl, /^data:image\/png;base64,/, '照片字节必须真的被读入并发给模型');

  assert.equal(result.ok, true, JSON.stringify(result.verdict));
  assert.equal(result.status, 'complete');
  assert.equal(result.verdict.ok, true);
  assert.deepEqual(result.observations, OBSERVATIONS_V2);

  // 逐环证据：任何一环没有真的跑过，这里就会是 false
  assert.equal(result.stages.photos.ok, true);
  assert.equal(result.stages.photos.imageCount, 1);
  assert.equal(result.stages.liveVlm.ok, true);
  assert.equal(result.stages.observations.ok, true);
  assert.equal(result.stages.proposals.proposals, 2, 'proposeParts 必须真的从 observations 提出 2 条零件');
  assert.equal(result.stages.synthesis.ok, true);
  assert.equal(result.stages.synthesis.connectedComponents, 1);
  assert.equal(result.stages.validate.errors, 0);
  assert.equal(result.stages.validate.structuralWarnings, 0);
  assert.deepEqual(result.stages.validate.structuralWarningCodes, []);
  assert.equal(result.stages.validate.ok, true);

  // 模型真的由 synthesizeModules 经 createBuilder 产出，且 validate 零错误零结构告警
  assert.equal(result.validation.errors.length, 0, JSON.stringify(result.validation.errors));
  assert.deepEqual(result.structuralWarnings, []);
  assert.deepEqual(result.validation.warnings, [], '闭环测试要求零告警，否则说明样例本身在踩结构缺陷');
  assert.deepEqual(
    result.model.parts.map((part) => [part.part, part.color]).sort(),
    [['3001', 4], ['3004', 14]],
  );
  assert.ok(
    result.model.parts.some((part) => part.snap && part.snap.on),
    '第二件必须由 createBuilder 吸附到第一件上，而不是被手写坐标摆出来',
  );
  assert.equal(result.gtReport, undefined, '没给真值就不得凭空产出一个分数');
  assert.equal(result.partF1Gate, undefined, '没给真值就不得凭空给出门禁结论');
});

test('pipeline reports an honest failure when the ground-truth gate cannot be met', async (t) => {
  const { photoSetPath } = makePhotoFixture(t);
  const catalog = realCatalog();
  // 两块 3001 堆叠：闭环产出的 p001[0,0,0] / p002[0,3,0] 是真正扣合的两件（连接边 1/1）。
  const observations = {
    format: 'brickbuild-observations',
    version: '2.0',
    photos: [{ id: 'p0' }],
    inventory: [
      { part: ['3001'], color: 4, count: 1, feature: 'core', evidence: ['p0'] },
      { part: ['3001'], color: 4, count: 1, evidence: ['p0'] },
    ],
  };
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm',
    fetchImpl: mockFetch({ payload: openAiPayload(JSON.stringify(observations)) }),
  });
  const stackedTruth = {
    format: 'brickbuild',
    version: '0.3',
    meta: { name: 'truth', front: '+z' },
    parts: [
      { id: 'p001', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1, status: 'confirmed' },
      { id: 'p002', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 1, status: 'confirmed' },
    ],
  };

  // 1) 有真值但没有可达上界 → partF1Gate 必须是 ceiling-missing，管线不得自称完成
  const noCeil = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog, adapter, enabled: true, truthModel: stackedTruth,
  });
  assert.equal(noCeil.ok, false, '没有上界不得声称达标');
  assert.equal(noCeil.status, 'part-f1-gate-failed');
  assert.equal(noCeil.partF1Gate.ok, false);
  assert.equal(noCeil.partF1Gate.code, 'ceiling-missing');
  assert.ok(noCeil.gtReport, '给了真值就必须真的评测出报告');
  assert.equal(noCeil.validation.errors.length, 0, '失败必须来自门禁，而不是模型本身坏了');

  // 2) 上界齐全且重建与真值一致 → 门禁过，管线才 ok
  const withCeil = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog, adapter, enabled: true, truthModel: stackedTruth,
    ceilings: { partOnlyMax: 1, partColorMax: 1, connMax: 1 },
  });
  assert.equal(withCeil.ok, true, JSON.stringify(withCeil.verdict));
  assert.equal(withCeil.status, 'complete');
  assert.equal(withCeil.gtReport.partIdentity.strict.f1, 1);
  assert.equal(withCeil.gtReport.partIdentity.partOnly.f1, 1);
  assert.equal(withCeil.gtReport.connectionGraph.overall.f1, 1);
  assert.equal(withCeil.partF1Gate.ok, true);
  assert.equal(withCeil.stages.groundTruth.ok, true);

  // 3) 零件对得上但扣合关系对不上 → conn-low，绝不用零件分掩盖连接失败
  const swappedTruth = {
    ...stackedTruth,
    parts: [
      { id: 'p001', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 1, status: 'confirmed' },
      { id: 'p002', part: '3004', color: 14, at: [0, 0, 0], rot: 0, step: 1, status: 'confirmed' },
    ],
  };
  const mismatch = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog, adapter, enabled: true, truthModel: swappedTruth,
    ceilings: { partOnlyMax: 1, partColorMax: 1, connMax: 1 },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, 'part-f1-gate-failed');
  assert.ok(['conn-low', 'part-only-low', 'part-color-low'].includes(mismatch.partF1Gate.code), mismatch.partF1Gate.code);
  assert.ok(mismatch.partF1Gate.reasons.length > 0, '门禁失败必须给出理由，不能只给一个 false');
});

test('pipeline fails closed when the model output is not valid observations', async (t) => {
  const { photoSetPath } = makePhotoFixture(t);
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm',
    fetchImpl: mockFetch({ payload: openAiPayload('{"hello":"world"}') }),
  });
  const result = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog: { parts: {}, colors: {} }, adapter, enabled: true,
  });
  assert.equal(result.ok, false);
  assert.ok(['pipeline-invalid-observations', 'adapter-invalid-observations'].includes(result.status), result.status);
  assert.equal(result.verdict.ok, false);
  assert.equal(result.model, undefined, '观察不合法时不得继续合成模型');
});

test('pipeline fails closed when photos cannot be read', async () => {
  const result = await runVlmReconstructionPipeline({
    photoSet: { format: 'brickbuild-photos', photos: [{ id: 'p0', file: 'nope.png' }] },
    photoDir: os.tmpdir(),
    catalog: { parts: {} },
    adapter: createHttpVlmAdapter({ endpoint: 'https://x.invalid', apiKey: 'k', model: 'm', fetchImpl: mockFetch({}) }),
    enabled: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'pipeline-photos-unreadable');
  assert.equal(result.stage, 'photos');
  assert.equal(result.verdict.ok, false);
});

test('pipeline fails closed on null/empty photoSet without invoking the adapter (audit F1)', async () => {
  let adapterCalls = 0;
  const spyAdapter = async () => {
    adapterCalls += 1;
    return { status: 'complete', observations: OBSERVATIONS_V2, verdict: { ok: true, code: 'spy' } };
  };
  const catalog = realCatalog();

  const noSet = await runVlmReconstructionPipeline({
    photoSet: null, catalog, adapter: spyAdapter, enabled: true,
  });
  assert.equal(noSet.ok, false);
  assert.equal(noSet.status, 'pipeline-photo-set-missing');
  assert.equal(noSet.stage, 'photos');
  assert.equal(noSet.verdict.ok, false);

  const emptyPhotos = await runVlmReconstructionPipeline({
    photoSet: { format: 'brickbuild-photos', photos: [] }, photoDir: os.tmpdir(),
    catalog, adapter: spyAdapter, enabled: true,
  });
  assert.equal(emptyPhotos.ok, false);
  assert.equal(emptyPhotos.status, 'pipeline-photos-empty');
  assert.equal(emptyPhotos.stage, 'photos');
  assert.equal(emptyPhotos.verdict.ok, false);
  assert.equal(adapterCalls, 0, '零照片时绝不能调用线上 adapter');
});

test('pipeline fails closed on null/empty catalog and zero-proposal observations (audit F2)', async (t) => {
  const { photoSetPath } = makePhotoFixture(t);
  const validAdapter = async () => ({
    status: 'complete',
    observations: OBSERVATIONS_V2,
    verdict: { ok: true, code: 'fake-v2' },
  });

  const nullCat = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog: null, adapter: validAdapter, enabled: true,
  });
  assert.equal(nullCat.ok, false);
  assert.equal(nullCat.status, 'pipeline-catalog-missing');
  assert.equal(nullCat.stage, 'proposals');
  assert.equal(nullCat.verdict.ok, false);

  const emptyCat = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog: { parts: {}, colors: {} }, adapter: validAdapter, enabled: true,
  });
  assert.equal(emptyCat.ok, false);
  assert.equal(emptyCat.status, 'pipeline-catalog-missing');
  assert.equal(emptyCat.stage, 'proposals');
  assert.equal(emptyCat.verdict.ok, false);

  const zeroProposalAdapter = async () => ({
    status: 'complete',
    observations: { format: 'brickbuild-observations', version: '2.0', photos: [{ id: 'p0' }], inventory: [] },
    verdict: { ok: true, code: 'empty-inv' },
  });
  const noProp = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog: realCatalog(), adapter: zeroProposalAdapter, enabled: true,
  });
  assert.equal(noProp.ok, false);
  assert.equal(noProp.status, 'pipeline-no-proposals');
  assert.equal(noProp.stage, 'proposals');
  assert.equal(noProp.verdict.ok, false);
});

test('pipeline rejects observations v1 even from an arbitrary injected adapter (audit F3)', async (t) => {
  const { photoSetPath } = makePhotoFixture(t);
  const v1Adapter = async () => ({
    status: 'complete',
    observations: {
      format: 'brickbuild-observations',
      version: '1.0',
      photos: [{ id: 'p0' }],
      inventory: [{ part: ['3001'], color: 4, count: [1, 1], evidence: ['p0'] }],
    },
    verdict: { ok: true, code: 'legacy-v1' },
  });
  const result = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog: realCatalog(), adapter: v1Adapter, enabled: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'pipeline-invalid-observations');
  assert.equal(result.stage, 'observations');
  assert.equal(result.verdict.ok, false);
  assert.ok(result.observationReport.errors.some((e) => e.code === 'obs-version-v2-required'));
});

test('pipeline blocks photo path traversal escaping photoDir before reading or calling adapter (audit F4)', async (t) => {
  const { dir } = makePhotoFixture(t);
  let adapterCalls = 0;
  const spyAdapter = async () => {
    adapterCalls += 1;
    return { status: 'complete', observations: OBSERVATIONS_V2, verdict: { ok: true, code: 'spy' } };
  };
  const escape = await runVlmReconstructionPipeline({
    photoSet: { format: 'brickbuild-photos', photos: [{ id: 'escape', file: '../../package.json' }] },
    photoDir: dir,
    catalog: realCatalog(),
    adapter: spyAdapter,
    enabled: true,
  });
  assert.equal(escape.ok, false);
  assert.equal(escape.status, 'pipeline-photo-path-out-of-bounds');
  assert.equal(escape.stage, 'photos');
  assert.equal(escape.verdict.ok, false);
  assert.equal(adapterCalls, 0, '越界路径必须在调用 adapter 前被拦截');
});

test('protocols and structural warning codes are declared', () => {
  assert.deepEqual([...HTTP_VLM_PROTOCOLS], ['openai', 'anthropic']);
  assert.ok(STRUCTURAL_WARNING_CODES.includes('seam-disconnected'));
  assert.ok(STRUCTURAL_WARNING_CODES.includes('collision-incomplete'));
});

// ---------------------------------------------------------------- Phase 5 包 D：共享出口与桥接

test('P5D: PENDING_STATUS / loadPhotoImages / DEFAULT_VLM_PROMPTS 是对外契约（不得各写一份字面量）', async () => {
  assert.equal(PENDING_STATUS, 'pending-live-llm-api');
  assert.equal(typeof loadPhotoImages, 'function');
  assert.equal(typeof DEFAULT_VLM_PROMPTS.system, 'string');
  assert.equal(typeof DEFAULT_VLM_PROMPTS.user, 'string');
  // 系统提示必须真的给出 v2 结构与禁止项，而不是一句空话
  assert.ok(DEFAULT_VLM_PROMPTS.system.includes('brickbuild-observations'));
  assert.ok(DEFAULT_VLM_PROMPTS.system.includes('Do NOT invent part numbers'));
  assert.ok(DEFAULT_VLM_PROMPTS.user.includes('confidence'));

  // loadPhotoImages 在同一份边界上工作：越界路径在读盘前拒绝
  const escape = loadPhotoImages({
    photoSet: { format: 'brickbuild-photos', photos: [{ id: 'x', file: '../../package.json' }] },
    photoDir: os.tmpdir(),
  });
  assert.equal(escape.ok, false);
  assert.equal(escape.status, 'pipeline-photo-path-out-of-bounds');
});

test('P5D: HTTP adapter 缺省使用强化后的 system/user prompt（请求体可验）', async () => {
  const capture = [];
  const adapter = createHttpVlmAdapter({
    endpoint: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm',
    fetchImpl: mockFetch({ payload: openAiPayload(JSON.stringify(OBSERVATIONS_V2)), capture }),
  });
  const result = await runLiveVlm({ images: [{ id: 'p0', mediaType: 'image/png', base64: 'AAAA' }] }, { enabled: true, adapter });
  assert.equal(result.status, 'complete', JSON.stringify(result.verdict));
  const body = JSON.parse(capture[0].init.body);
  assert.equal(body.messages[0].content, DEFAULT_VLM_PROMPTS.system, '系统提示必须是导出的同一份');
  assert.equal(body.messages[1].content[0].text, DEFAULT_VLM_PROMPTS.user, '用户提示必须是导出的同一份');
});

test('P5D: fitWithPriors 桥接在缺 dims 时拒收，而不是退回照片反解尺寸', async (t) => {
  const { photoSetPath } = makePhotoFixture(t);
  const adapter = async () => ({ status: 'complete', observations: OBSERVATIONS_V2, verdict: { ok: true, code: 'fake' } });
  const result = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog: realCatalog(), adapter, enabled: true, fitWithPriors: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'pipeline-dims-missing');
  assert.equal(result.stage, 'dims');
  assert.equal(result.model, undefined);
});

test('P5D: fitWithPriors 默认关闭 —— 不传时不会出现 fit 阶段', async (t) => {
  const { photoSetPath } = makePhotoFixture(t);
  const adapter = async () => ({ status: 'complete', observations: OBSERVATIONS_V2, verdict: { ok: true, code: 'fake' } });
  const result = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, catalog: realCatalog(), adapter, enabled: true,
  });
  assert.equal(result.stages.fit, undefined);
  assert.ok(result.stages.synthesis, '默认仍走 synthesizeModules');
  assert.equal(result.ok, true, JSON.stringify(result.verdict));
});
