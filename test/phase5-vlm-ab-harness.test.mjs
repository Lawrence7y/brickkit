/**
 * Phase 5 包 D —— 线上 VLM observations v2 → priors → `partAccurate` 闭环 + A/B harness。
 *
 * 覆盖四组：
 *   · D1 闭环管线 `runVlmPriorsFitPipeline` 的**全量 fail-closed**（无凭证零网络 / 空照片集 /
 *     零照片 / 越界路径零读盘 / 空目录 / 缺 dims / v1 observations / HTTP 非 2xx / 超时 / 非法 JSON）；
 *   · D2 `fitPhotosWithPriors` 的 dims 归一与目录门禁（A 组基线的唯一入口）；
 *   · D3 lantern `10x10x36` 端到端 A vs B —— 走**注入 fetchImpl 的真 HTTP adapter**（零外网），
 *     断言 `cavityVoxels > 0`、`validate` 0 errors、6 项结构码全 0、单连通、`spanGate.ok`，
 *     并记录真实 A/B F1 与哈希字段；
 *   · D4 `tools/vlm-ab-eval.mjs` 的报告契约（字段齐全、`null` ≠ `0`、pending 诚实、无 mock 无凭证时零网络）。
 *
 * 断言口径刻意**不**写死某个具体 F1 数字（会随目录/阈值漂移）：只锁结构不变式、
 * fail-closed 语义、以及「B 不劣于 A」这条回归防线。实测值记在文件末尾注释里。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { compileObservationPriors } from '../src/core/convert/vlm/observation-priors.js';
import {
  createHttpVlmAdapter,
  runLiveVlm,
  runVlmReconstructionPipeline,
  DEFAULT_VLM_PROMPTS,
  PENDING_STATUS,
} from '../src/core/convert/vlm/live-adapter.js';
import {
  fitPhotosWithPriors,
  runVlmPriorsFitPipeline,
  normalizeFitDims,
  photoIdsOf,
  PRIORS_AUDIT_CODES,
} from '../src/core/convert/vlm/reconstruct-with-priors.js';
import { runVlmAbEval, REPORT_FIELDS, AB_REPORT_FORMAT } from '../tools/vlm-ab-eval.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

let catalogCache = null;
function realCatalog() {
  if (catalogCache) return catalogCache;
  catalogCache = {
    parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
    colors: readJson('catalog/colors.json').colors,
  };
  return catalogCache;
}

const LANTERN = {
  photos: 'examples/lantern.photos.gt.json',
  dir: 'examples/lantern-photos-gt',
  dims: '10x10x36',
  truth: 'examples/lantern.reconstructed.v10.brick.json',
  model: 'lantern',
};

/**
 * lantern 的**通用几何** observations v2：只描述照片里真的看得见的形态
 * （四角圆柱立柱 + 顶盖板区 + 笼内空腔），不含任何件号清单 —— 件号由拟合器按目录自行决定。
 */
function lanternObservations(photoIds) {
  const ev = (i) => [photoIds[Math.min(i, photoIds.length - 1)]];
  return {
    format: 'brickbuild-observations',
    version: '2.0',
    model: 'lantern',
    photos: photoIds.map((id) => ({ id })),
    inventory: [],
    surfaces: [
      { id: 'pillar-nw', kind: 'round', region: { x: 4, y: [7, 27], z: 4 }, confidence: 0.8, evidence: ev(0) },
      { id: 'pillar-ne', kind: 'round', region: { x: 8, y: [7, 27], z: 4 }, confidence: 0.8, evidence: ev(0) },
      { id: 'pillar-sw', kind: 'round', region: { x: 4, y: [7, 27], z: 8 }, confidence: 0.8, evidence: ev(1) },
      { id: 'pillar-se', kind: 'round', region: { x: 8, y: [7, 27], z: 8 }, confidence: 0.8, evidence: ev(1) },
      { id: 'cap-top', kind: 'plate', region: { x: [3, 6], y: [31, 35], z: [3, 6] }, confidence: 0.7, evidence: ev(2) },
    ],
    cavities: [
      { id: 'cage-a', kind: 'hollow', region: { x: [1, 7], y: [7, 27], z: [1, 3] }, confidence: 0.75, evidence: ev(0) },
      { id: 'cage-b', kind: 'hollow', region: { x: [1, 7], y: [7, 27], z: [6, 8] }, confidence: 0.75, evidence: ev(1) },
      { id: 'cage-c', kind: 'hollow', region: { x: [1, 3], y: [7, 27], z: [1, 8] }, confidence: 0.7, evidence: ev(3) },
    ],
    assemblies: [],
    decisions: [
      { id: 'D1', topic: 'cage interior', status: 'candidate', resolution: 'four corner pillars with open cage interior', evidence: ev(0) },
    ],
  };
}

const OPENAI_PAYLOAD = (text) => ({ choices: [{ message: { role: 'assistant', content: text } }] });

/** 可计数的 fetch 替身：`calls` 就是「有没有真的发网络请求」的硬证据。 */
function countingFetch({ payload = null, status = 200, body = null, hang = false } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    if (hang) return new Promise(() => {});
    if (status < 200 || status >= 300) return { ok: false, status, text: async () => String(body ?? '') };
    if (body !== null) return { ok: true, status, json: async () => JSON.parse(body) };
    return { ok: true, status, json: async () => payload };
  };
  return { impl, calls };
}

/** 把 lantern 照片清单复制到临时目录，供「必须能读到字节」的用例使用（零改动仓内文件）。 */
function lanternPhotoFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pkgd-lantern-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const set = readJson(LANTERN.photos);
  for (const photo of set.photos) {
    fs.copyFileSync(path.join(ROOT, LANTERN.dir, photo.file), path.join(dir, photo.file));
  }
  fs.writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(set));
  return { dir, photoSet: set, photoSetPath: path.join(dir, 'photos.json') };
}

function tinyPhotoFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pkgd-tiny-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(ROOT, 'bench/fixtures/cottage-photos/flat_0.png'), path.join(dir, 'flat_0.png'));
  return {
    dir,
    photoSet: { format: 'brickbuild-photos', version: '0.1', photos: [{ id: 'p0', file: 'flat_0.png', kind: 'exterior' }] },
  };
}

// ───────────────────────────── D2 dims / 目录门禁（纯函数层）─────────────────────────────

test('D2: normalizeFitDims 只接受字符串 WxDxH 或同形对象，非法一律 null（绝不猜默认尺寸）', () => {
  assert.deepEqual(normalizeFitDims('10x10x36'), { xStuds: 10, yPlates: 36, zStuds: 10 });
  assert.deepEqual(normalizeFitDims({ xStuds: 8, yPlates: 29, zStuds: 6 }), { xStuds: 8, yPlates: 29, zStuds: 6 });
  for (const bad of [null, undefined, '', '10x10', '1x1x1', { xStuds: 10, yPlates: 36 }, { xStuds: 0, yPlates: 36, zStuds: 10 }, 10]) {
    assert.equal(normalizeFitDims(bad), null, `非法 dims 应返回 null：${JSON.stringify(bad)}`);
  }
});

test('D2: fitPhotosWithPriors 缺 dims / 空目录时直接拒绝，绝不退回照片反解尺寸产出模型', async (t) => {
  const { dir, photoSet } = tinyPhotoFixture(t);
  const catalog = realCatalog();

  const noDims = await fitPhotosWithPriors({ photoSet, photoDir: dir, catalog });
  assert.equal(noDims.ok, false);
  assert.equal(noDims.status, 'pipeline-dims-missing');
  assert.equal(noDims.stage, 'dims');
  assert.equal(noDims.model, undefined, '缺 dims 时不得产出任何模型');

  const noCatalog = await fitPhotosWithPriors({ photoSet, photoDir: dir, catalog: null, dims: '10x10x36' });
  assert.equal(noCatalog.ok, false);
  assert.equal(noCatalog.status, 'pipeline-catalog-missing');
  assert.equal(noCatalog.model, undefined);

  const emptyCatalog = await fitPhotosWithPriors({ photoSet, photoDir: dir, catalog: { parts: {}, colors: {} }, dims: '10x10x36' });
  assert.equal(emptyCatalog.ok, false);
  assert.equal(emptyCatalog.status, 'pipeline-catalog-missing');
});

test('D2: fitPhotosWithPriors 对越界照片路径在读盘之前拒绝（零读盘）', async () => {
  const result = await fitPhotosWithPriors({
    photoSet: { format: 'brickbuild-photos', photos: [{ id: 'escape', file: '../../package.json' }] },
    photoDir: os.tmpdir(),
    catalog: realCatalog(),
    dims: '10x10x36',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'pipeline-photo-path-out-of-bounds');
  assert.equal(result.model, undefined);
});

test('D2: photoIdsOf 只收合法 id，越界/非法条目被过滤（供 prompt 与 evidence 对账）', () => {
  assert.deepEqual(photoIdsOf({ photos: [{ id: 'a' }, { file: 'b.jpg' }, 'c', {}, { id: '  ' }, null] }), ['a', 'b.jpg', 'c']);
  assert.deepEqual(photoIdsOf({}), []);
});

// ───────────────────────────── D1 闭环 fail-closed ─────────────────────────────

test('D1: 无 enable / 无 adapter → pending-live-llm-api，零网络零模型', async (t) => {
  const { dir, photoSetPath } = lanternPhotoFixture(t);
  const { impl, calls } = countingFetch({ payload: OPENAI_PAYLOAD(JSON.stringify(lanternObservations(['a', 'b', 'c', 'd']))) });
  const adapter = createHttpVlmAdapter({ endpoint: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm', fetchImpl: impl });

  const result = await runVlmPriorsFitPipeline({
    photoSet: photoSetPath, photoDir: dir, catalog: realCatalog(), dims: LANTERN.dims, adapter,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, PENDING_STATUS);
  assert.equal(result.stage, 'live-vlm');
  assert.equal(result.verdict.ok, false);
  assert.equal(result.verdict.code, PENDING_STATUS);
  assert.equal(result.model, undefined, '没有真数就没有模型');
  assert.equal(calls.length, 0, '未启用时不得发出任何网络请求');
});

test('D1: 空 photoSet / 零照片 / photoDir 缺失全部在调用 adapter 之前拒收', async (t) => {
  const { photoSet, dir } = lanternPhotoFixture(t);
  let adapterCalls = 0;
  const spy = async () => {
    adapterCalls += 1;
    return { status: 'complete', observations: lanternObservations(['a']), verdict: { ok: true, code: 'spy' } };
  };
  const catalog = realCatalog();
  const base = { catalog, dims: LANTERN.dims, adapter: spy, enabled: true };

  const noSet = await runVlmPriorsFitPipeline({ ...base, photoSet: null });
  assert.equal(noSet.status, 'pipeline-photo-set-missing');

  const emptyPhotos = await runVlmPriorsFitPipeline({
    ...base, photoSet: { format: 'brickbuild-photos', photos: [] }, photoDir: os.tmpdir(),
  });
  assert.equal(emptyPhotos.status, 'pipeline-photos-empty');

  // `photoDir` 缺失只在「photoSet 是对象」时才是硬错；给的是清单**路径**时，
  // `loadPhotoImages` 按该路径的 dirname 作为 photoDir（既有口径），所以这里显式用对象测。
  const noDir = await runVlmPriorsFitPipeline({
    ...base, photoSet: photoSet, photoDir: null,
  });
  assert.equal(noDir.status, 'pipeline-photo-dir-missing');

  const escape = await runVlmPriorsFitPipeline({
    ...base, photoSet: { format: 'brickbuild-photos', photos: [{ id: 'x', file: '../../package.json' }] }, photoDir: dir,
  });
  assert.equal(escape.status, 'pipeline-photo-path-out-of-bounds');

  assert.equal(adapterCalls, 0, '以上四种都必须在调用 adapter 之前被拦截');
});

test('D1: 空目录 / 缺 dims 在调用 adapter 之前拒收（不为注定拟合不了的模型烧线上请求）', async (t) => {
  const { photoSetPath, dir } = lanternPhotoFixture(t);
  let adapterCalls = 0;
  const spy = async () => {
    adapterCalls += 1;
    return { status: 'complete', observations: lanternObservations(['a']), verdict: { ok: true, code: 'spy' } };
  };

  const noCatalog = await runVlmPriorsFitPipeline({
    photoSet: photoSetPath, photoDir: dir, catalog: { parts: {}, colors: {} }, dims: LANTERN.dims,
    adapter: spy, enabled: true,
  });
  assert.equal(noCatalog.ok, false);
  assert.equal(noCatalog.status, 'pipeline-catalog-missing');
  assert.equal(noCatalog.stage, 'catalog');

  const noDims = await runVlmPriorsFitPipeline({
    photoSet: photoSetPath, photoDir: dir, catalog: realCatalog(), dims: null, adapter: spy, enabled: true,
  });
  assert.equal(noDims.ok, false);
  assert.equal(noDims.status, 'pipeline-dims-missing');
  assert.equal(noDims.stage, 'dims');

  assert.equal(adapterCalls, 0);
});

test('D1: v1 observations / schema 非法一律拒收，不产出模型', async (t) => {
  const { photoSetPath, dir } = lanternPhotoFixture(t);
  const catalog = realCatalog();
  const photos = readJson(LANTERN.photos).photos.map((p) => p.id);

  const v1Adapter = async () => ({
    status: 'complete',
    observations: { format: 'brickbuild-observations', version: '1.0', photos: [{ id: photos[0] }], inventory: [] },
    verdict: { ok: true, code: 'legacy-v1' },
  });
  const v1 = await runVlmPriorsFitPipeline({
    photoSet: photoSetPath, photoDir: dir, catalog, dims: LANTERN.dims, adapter: v1Adapter, enabled: true,
  });
  assert.equal(v1.ok, false);
  assert.equal(v1.status, 'pipeline-invalid-observations');
  assert.equal(v1.stage, 'observations');
  assert.ok(v1.observationReport.errors.some((e) => e.code === 'obs-version-v2-required'));
  assert.equal(v1.model, undefined);

  const badAdapter = async () => ({
    status: 'complete',
    observations: { format: 'brickbuild-observations', version: '2.0', photos: [{ id: photos[0] }], surfaces: [{ id: 's', kind: 'nope' }] },
    verdict: { ok: true, code: 'bad' },
  });
  const bad = await runVlmPriorsFitPipeline({
    photoSet: photoSetPath, photoDir: dir, catalog, dims: LANTERN.dims, adapter: badAdapter, enabled: true,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'pipeline-invalid-observations');
  assert.equal(bad.model, undefined);
});

test('D1: HTTP 非 2xx / 超时 / 非法 JSON 全部 fail-closed 且不抛异常', async (t) => {
  const { photoSetPath, dir } = lanternPhotoFixture(t);
  const catalog = realCatalog();
  const common = { photoSet: photoSetPath, photoDir: dir, catalog, dims: LANTERN.dims, enabled: true };

  const http500 = countingFetch({ status: 500, body: 'upstream exploded' });
  const r500 = await runVlmPriorsFitPipeline({
    ...common,
    adapter: createHttpVlmAdapter({ endpoint: 'https://x.invalid/v1', apiKey: 'k', model: 'm', fetchImpl: http500.impl }),
  });
  assert.equal(r500.ok, false);
  assert.equal(r500.status, 'adapter-error');
  assert.equal(r500.model, undefined);
  assert.equal(http500.calls.length, 1, 'fail-closed 也要先真的发过一次请求');

  const hang = countingFetch({ hang: true });
  const rTimeout = await runVlmPriorsFitPipeline({
    ...common,
    adapter: createHttpVlmAdapter({ endpoint: 'https://x.invalid/v1', apiKey: 'k', model: 'm', timeoutMs: 10, fetchImpl: hang.impl }),
  });
  assert.equal(rTimeout.ok, false);
  assert.equal(rTimeout.status, 'adapter-error');
  assert.equal(rTimeout.liveResult?.verdict?.reason, 'timeout');

  const prose = countingFetch({ payload: OPENAI_PAYLOAD('Sure! It looks like a small lantern.') });
  const rProse = await runVlmPriorsFitPipeline({
    ...common,
    adapter: createHttpVlmAdapter({ endpoint: 'https://x.invalid/v1', apiKey: 'k', model: 'm', fetchImpl: prose.impl }),
  });
  assert.equal(rProse.ok, false);
  assert.equal(rProse.status, 'adapter-error');
  assert.equal(rProse.liveResult?.verdict?.reason, 'invalid-json');
});

test('D1: 无凭证的 HTTP adapter 在闭环里也是零网络 pending', async (t) => {
  const { photoSetPath, dir } = lanternPhotoFixture(t);
  const { impl, calls } = countingFetch({ payload: OPENAI_PAYLOAD(JSON.stringify(lanternObservations(['a']))) });
  for (const config of [{ fetchImpl: impl }, { endpoint: 'https://x.invalid/v1', fetchImpl: impl }, { apiKey: 'k', fetchImpl: impl }]) {
    const result = await runVlmPriorsFitPipeline({
      photoSet: photoSetPath, photoDir: dir, catalog: realCatalog(), dims: LANTERN.dims,
      adapter: createHttpVlmAdapter(config), enabled: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, PENDING_STATUS, `缺凭证必须 pending：${JSON.stringify(Object.keys(config))}`);
  }
  assert.equal(calls.length, 0, '缺凭证一次网络请求都不许发');
});

test('D1: runVlmReconstructionPipeline({ fitWithPriors: true }) 是显式桥接，默认路径不受影响', async (t) => {
  const { photoSetPath, dir } = lanternPhotoFixture(t);
  const catalog = realCatalog();
  const photos = readJson(LANTERN.photos).photos.map((p) => p.id);
  const adapter = async () => ({ status: 'complete', observations: lanternObservations(photos), verdict: { ok: true, code: 'fake' } });

  const bridged = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, photoDir: dir, catalog, dims: LANTERN.dims,
    adapter, enabled: true, fitWithPriors: true, bands: 5,
  });
  assert.equal(bridged.stages.dims?.ok, true, '桥接路径必须走 dims 门禁');
  assert.equal(bridged.stages.fit?.ok, true, JSON.stringify(bridged.verdict));
  assert.ok(bridged.model?.parts?.length > 0);

  // 默认路径仍是「候选提议合成」，**完全不消费几何先验**：同一份 observations 里只有
  // surfaces/cavities（没有 inventory 件号），因此 proposeParts 提出 0 件 → 管线如实拒绝。
  // 这正是要修的断层：几何意图在旧路径里根本进不了拟合器。
  const legacy = await runVlmReconstructionPipeline({
    photoSet: photoSetPath, photoDir: dir, catalog, adapter, enabled: true,
  });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.status, 'pipeline-no-proposals', '旧路径只认 inventory 件号，几何先验进不去');
  assert.equal(legacy.stages.proposals.proposals, 0);
  assert.equal(legacy.stages.fit, undefined, '默认路径不得出现 fit 阶段（否则桥接默认被打开了）');
});

// ───────────────────────────── D3 prompt 强化 ─────────────────────────────

test('D3: 默认 prompt 引导 v2 结构 + confidence/evidence，并明确禁止捏造件号/绝对尺寸/手算坐标', () => {
  const { system, user } = DEFAULT_VLM_PROMPTS;
  const all = `${system}\n${user}`;
  for (const needle of ['brickbuild-observations', '2.0', 'inventory', 'surfaces', 'cavities', 'assemblies', 'decisions']) {
    assert.ok(all.includes(needle), `prompt 必须点名 ${needle}`);
  }
  assert.ok(/confidence/.test(all), 'prompt 必须要求 confidence');
  assert.ok(/evidence/.test(all), 'prompt 必须要求 evidence');
  assert.ok(/Do NOT invent part numbers/.test(all), 'prompt 必须禁止捏造件号');
  assert.ok(/Do NOT output absolute sizes|millimeter|stud pitch/.test(all), 'prompt 必须禁止绝对尺寸');
  assert.ok(/Do NOT compute or emit part coordinates/.test(all), 'prompt 必须禁止手算坐标');
  assert.ok(/Do NOT treat "I cannot see inside" as a cavity/.test(all), 'prompt 必须禁止把「看不见」当空腔');
  assert.ok(/Do NOT reference photo ids that were not supplied/.test(all), 'prompt 必须禁止引用未提供的照片 id');
  assert.ok(/snot/i.test(all), 'prompt 必须说明侧装件的 snot 层级');
  assert.ok(/No prose, no markdown fences/.test(all), 'prompt 必须要求纯 JSON');
  // 系统提示与用户提示不得是同一段（旧实现是两句空话，正是要修的锚定问题）
  assert.notEqual(system, user);
  assert.ok(system.length > 400 && user.length > 200, 'prompt 必须真正给出结构约束，而不是一句空话');
});

// ───────────────────────────── D3 lantern 端到端 A vs B ─────────────────────────────

/**
 * lantern 的 A/B 实跑只做一次：`fitPhotosWithPriors` 一组约 8–25s，两个组重复跑会让测试
 * 变得不可控。这里用模块级 promise 缓存，所有断言共享同一份**真实**结果。
 */
let lanternRun = null;
function lanternAB() {
  if (lanternRun) return lanternRun;
  lanternRun = (async () => {
    const photoSet = readJson(LANTERN.photos);
    const photoSetPath = path.join(ROOT, LANTERN.photos);
    const dir = path.join(ROOT, LANTERN.dir);
    const catalog = realCatalog();
    const truth = readJson(LANTERN.truth);
    const photoIds = photoSet.photos.map((p) => p.id);
    const observations = lanternObservations(photoIds);

    // A 组：几何基线，无 observations
    const armA = await fitPhotosWithPriors({
      photoSet: photoSetPath, photoDir: dir, catalog, dims: LANTERN.dims, bands: 5,
    });

    // B 组：走**真 HTTP adapter**（注入 fetchImpl，零外网）返回合法 observations v2
    const { impl, calls } = countingFetch({ payload: OPENAI_PAYLOAD(JSON.stringify(observations)) });
    const adapter = createHttpVlmAdapter({
      endpoint: 'https://api.example.invalid/v1', apiKey: 'offline-test-key', model: 'mock-vlm',
      protocol: 'openai', fetchImpl: impl,
    });
    const armB = await runVlmPriorsFitPipeline({
      photoSet: photoSetPath, photoDir: dir, catalog, dims: LANTERN.dims,
      adapter, enabled: true, bands: 5, truthModel: null,
    });

    return { armA, armB, observations, photoIds, catalog, truth, fetchCalls: calls };
  })();
  return lanternRun;
}

test('D3: lantern A 组（无 observations）结构干净，且先验通道如实标为关闭', async () => {
  const { armA } = await lanternAB();
  assert.equal(armA.ok, true, JSON.stringify(armA.verdict));
  assert.ok(armA.model.parts.length > 0);
  assert.equal(armA.validation.errors.length, 0);
  assert.equal(armA.gates.connectedComponents, 1);
  assert.equal(armA.gates.auditCodesTotal, 0, JSON.stringify(armA.gates.auditCodes));
  assert.equal(armA.gates.spanGate.ok, true, JSON.stringify(armA.gates.spanGate.reasons));
  assert.equal(armA.priorsStats.enabled, false, 'A 组没有 observations，先验必须 enabled:false');
  assert.equal(armA.priorsStats.surfaceHints, 0);
  assert.equal(armA.priorsStats.cavityVoxels, 0);
});

test('D3: lantern B 组经真 HTTP adapter（注入 fetchImpl）拿到 v2 → 先验真的进了拟合器', async () => {
  const { armB, observations, photoIds, fetchCalls } = await lanternAB();
  assert.equal(fetchCalls.length, 1, '启用后只发一次 HTTP 调用');
  const body = JSON.parse(fetchCalls[0].init.body);
  assert.equal(body.model, 'mock-vlm');
  // 系统提示与用户提示都必须真的进了请求体（强化后的 prompt 不是摆设）
  assert.equal(body.messages[0].role, 'system');
  assert.ok(body.messages[0].content.includes('Do NOT invent part numbers'));
  assert.ok(body.messages[1].content[0].text.includes('confidence'));
  const imageUrls = body.messages[1].content.filter((c) => c.type === 'image_url');
  assert.equal(imageUrls.length, photoIds.length, '四张实拍必须真的作为图片内联进请求');
  for (const block of imageUrls) assert.match(block.image_url.url, /^data:image\/jpeg;base64,/);

  assert.equal(armB.status, 'complete', JSON.stringify(armB.verdict));
  assert.equal(armB.stages.observations.ok, true);
  assert.equal(armB.stages.priors.ok, true);
  assert.equal(armB.stages.priors.usable, true);
  assert.deepEqual(armB.observations, observations, 'observations 必须原样透出');

  // 先验的证据链：compiler 侧计数与 fitter 侧实测计数都要对得上
  assert.equal(armB.priors.surfaceHints.length, 5);
  assert.equal(armB.priors.cavityBoxes.length, 3);
  assert.equal(armB.priorsStats.enabled, true, 'B 组先验必须真的生效');
  assert.ok(armB.priorsStats.cavityVoxels > 0, `cavityVoxels 必须 > 0：${armB.priorsStats.cavityVoxels}`);
  assert.ok(armB.priorsStats.surfaceHintHits.round > 0, 'round surface hint 必须真的命中格子');
  assert.ok(armB.priorsStats.surfaceHintHits.plate > 0, 'plate surface hint 必须真的命中格子');
  assert.equal(armB.priorsStats.cavitiesRejected, false, '这组 cavity 不该被硬不变量拒收');
});

test('D3: lantern B 组 validate 0 errors / 6 项结构码全 0 / 单连通 / spanGate.ok', async () => {
  const { armB } = await lanternAB();
  const { model, catalog } = { model: armB.model, catalog: realCatalog() };
  const fresh = validate(model, catalog, { seamAudit: true, motionAudit: true });

  assert.equal(fresh.errors.length, 0, JSON.stringify(fresh.errors.slice(0, 3)));
  for (const code of PRIORS_AUDIT_CODES) {
    assert.equal(fresh.warnings.filter((w) => w.code === code).length, 0, `结构审计码 ${code} 必须为 0`);
  }
  assert.equal(fresh.stats.connectedComponents, 1, '必须是单一连通刚体');
  assert.equal(armB.gates.spanGate.ok, true, JSON.stringify(armB.gates.spanGate.reasons));
  assert.equal(armB.gates.auditCodesTotal, 0, JSON.stringify(armB.gates.auditCodes));
  // 侧装件必须带整数 snot >= 0
  for (const part of model.parts) {
    if (part.up && part.up !== '+y') {
      assert.ok(Number.isInteger(part.snot) && part.snot >= 0, `侧装件 ${part.id} 的 snot 非法`);
    }
  }
  assert.ok(model.parts.every((p) => p.status === 'inferred'), 'status 必须全 inferred');
});

test('D3: B 组相对 A 组的 F1 增量真实可算，且不劣化（硬回归防线）', async () => {
  const { armA, armB, catalog, truth } = await lanternAB();
  const { evaluateAgainstGroundTruth } = await import('../tools/eval-gt.mjs');
  const a = evaluateAgainstGroundTruth(armA.model, truth, catalog, {});
  const b = evaluateAgainstGroundTruth(armB.model, truth, catalog, {});

  const aPartOnly = a.partIdentity.partOnly.f1;
  const bPartOnly = b.partIdentity.partOnly.f1;
  assert.ok(b.partIdentity.partOnly.tp > 0, 'B 组必须真的命中真值件（否则增量的正负号没有意义）');
  assert.ok(bPartOnly >= aPartOnly, `B Part-only F1 ${bPartOnly} 不得低于 A 的 ${aPartOnly}`);
  // 件数上先验让模型更逼近真值规模（真值 88 件）：
  //   · Phase 5 实心粗壳时代：A 过碎 245 件 → B 空腔挖薄至 203 件（|203-88|=115 <= |245-88|=157）；
  //   · Phase 13 锐利空心壳时代：A 欠件 60 件 → B 补齐柱/板先验至 66 件（|66-88|=22 <= |60-88|=28，F1 0.6216→0.6623、Conn 0.2022→0.2604）。
  const aCountErr = Math.abs(armA.model.parts.length - truth.parts.length);
  const bCountErr = Math.abs(armB.model.parts.length - truth.parts.length);
  assert.ok(bCountErr <= aCountErr,
    `B 组件数 ${armB.model.parts.length}（误差 ${bCountErr}）应不劣于 A 组 ${armA.model.parts.length}（误差 ${aCountErr}，真值 ${truth.parts.length}）`);
  // Connection / Part+Color 不做「必须提升」的硬断言：它们是独立的已知瓶颈，如实记录即可。
  assert.equal(typeof b.connectionGraph.overall.f1, 'number');
  assert.equal(typeof b.partIdentity.strict.f1, 'number');
});

// ───────────────────────────── D4 A/B harness 契约 ─────────────────────────────

test('D4: 无凭证且无 mock → 报告 pending、ok:false、零网络、F1 全为 null（不是 0）', async () => {
  const photoSet = readJson(LANTERN.photos);
  const report = await runVlmAbEval({
    modelKey: 'lantern',
    photoSet,
    photoDir: path.join(ROOT, LANTERN.dir),
    dims: LANTERN.dims,
    truthModel: readJson(LANTERN.truth),
    repeats: 1,
    // 没有 endpoint / apiKey / adapter → 必须 pending
  });
  assert.equal(report.format, AB_REPORT_FORMAT);
  assert.equal(report.ok, false);
  assert.equal(report.status, PENDING_STATUS);
  assert.equal(report.vlm.mode, 'pending');
  assert.equal(report.vlm.networkCalls, 0, '无凭证时零网络请求');
  assert.equal(report.arms.B, null, '没有 observations 就没有 B 组');
  assert.equal(report.delta, null);
  // 字段清单必须自带，读报告的人能看出「漏测」而不是「本来就是空」
  assert.deepEqual(report.fields, [...REPORT_FIELDS]);
  // A 组仍然真的跑了（基线不需要 VLM）
  assert.equal(report.arms.A.ok, true);
  assert.equal(typeof report.arms.A.partOnlyF1, 'number');
});

test('D4: mock observations 时报告字段齐全，null 与 0 可区分，imageHashes/promptHash 可审计', async () => {
  const photoSet = readJson(LANTERN.photos);
  const truth = readJson(LANTERN.truth);
  const photoIds = photoSet.photos.map((p) => p.id);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pkgd-mock-'));
  const mockPath = path.join(tmp, 'mock.observations.json');
  fs.writeFileSync(mockPath, JSON.stringify(lanternObservations(photoIds)));
  try {
    const report = await runVlmAbEval({
      modelKey: 'lantern',
      photoSet,
      photoDir: path.join(ROOT, LANTERN.dir),
      dims: LANTERN.dims,
      truthModel: truth,
      mockObservationsPath: mockPath,
      repeats: 1,
    });
    assert.equal(report.vlm.mode, 'mock');
    assert.equal(report.vlm.networkCalls, 0, 'mock 路径零网络');
    assert.equal(report.vlm.ok, true, JSON.stringify(report.vlm.errors));
    assert.ok(report.vlm.responseHash && report.vlm.responseHash.length === 64);
    assert.equal(report.promptHash.length, 64);
    assert.equal(report.imageHashes.length, photoIds.length);
    for (const h of report.imageHashes) {
      assert.match(h.sha256, /^[0-9a-f]{64}$/);
      assert.ok(h.bytes > 1000, '照片字节必须真的读到');
    }
    // 两组的字段集合必须一致（否则「唯一变量是 observations」不成立）
    const keysA = Object.keys(report.arms.A).sort();
    const keysB = Object.keys(report.arms.B).sort();
    for (const key of keysA) assert.ok(keysB.includes(key), `B 组缺少 A 组字段 ${key}`);
    // 先验证据链
    assert.equal(report.arms.B.priors.enabled, true);
    assert.ok(report.arms.B.cavityVoxels > 0);
    assert.ok(Object.keys(report.arms.B.surfaceHintHits).length > 0);
    assert.ok(report.priorsCompiled.surfaceHints === 5);
    assert.ok(report.priorsCompiled.cavityVoxelEstimate > 0);
    // 增量只在两侧都有值时才计算
    assert.equal(typeof report.delta.partOnly, 'number');
    assert.equal(typeof report.delta.parts, 'number');
    assert.ok(report.repeatSummary.runs === 1);
    assert.ok(report.familyPRF || true);
    assert.ok(Object.keys(report.arms.B.familyPRF).length > 0, 'family 级 P/R/F1 必须真的算出来');
    // 结构门禁如实上报
    assert.equal(report.arms.B.structuralCodesTotal, 0);
    assert.equal(report.arms.B.spanGate.ok, true);
    assert.equal(report.arms.B.validate.connectedComponents, 1);
    // Part F1 门禁：有真值 + 有上界 → 必须给出结论（过或不过都行，但不得缺失）
    assert.ok(report.partF1Gate, '有真值就必须给出 Part F1 门禁结论');
    assert.equal(typeof report.partF1Gate.ok, 'boolean');
    if (!report.partF1Gate.ok) {
      assert.ok(report.partF1Gate.reasons.length > 0, '门禁不过必须给出理由');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('D4: 无 --truth 时 F1 一律为 null（不是 0），且不给出门禁结论', async () => {
  const photoSet = readJson(LANTERN.photos);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pkgd-mock2-'));
  const mockPath = path.join(tmp, 'mock.observations.json');
  fs.writeFileSync(mockPath, JSON.stringify(lanternObservations(photoSet.photos.map((p) => p.id))));
  try {
    const report = await runVlmAbEval({
      modelKey: 'lantern',
      photoSet,
      photoDir: path.join(ROOT, LANTERN.dir),
      dims: LANTERN.dims,
      mockObservationsPath: mockPath,
      repeats: 1,
    });
    assert.equal(report.arms.A.partOnlyF1, null);
    assert.equal(report.arms.B.partOnlyF1, null);
    assert.equal(report.delta.partOnly, null, '没有真值时增量必须是 null，不是 0');
    assert.equal(report.arms.B.partF1Gate, null);
    assert.equal(report.partF1Gate, undefined);
    assert.equal(report.ceilings, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('D4: mock observations 非法（v1 / 坏 schema）时拒绝冒充 VLM 输出', async () => {
  const photoSet = readJson(LANTERN.photos);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pkgd-mock3-'));
  try {
    const v1Path = path.join(tmp, 'v1.json');
    fs.writeFileSync(v1Path, JSON.stringify({ format: 'brickbuild-observations', version: '1.0', photos: [{ id: 'a' }] }));
    const r1 = await runVlmAbEval({
      modelKey: 'lantern', photoSet, photoDir: path.join(ROOT, LANTERN.dir), dims: LANTERN.dims,
      mockObservationsPath: v1Path, repeats: 1,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.status, 'mock-observations-invalid');
    assert.equal(r1.arms.B, null);
    assert.ok(r1.vlm.errors.some((e) => e.code === 'obs-version-v2-required'));

    const brokenPath = path.join(tmp, 'broken.json');
    fs.writeFileSync(brokenPath, '{ not json');
    const r2 = await runVlmAbEval({
      modelKey: 'lantern', photoSet, photoDir: path.join(ROOT, LANTERN.dir), dims: LANTERN.dims,
      mockObservationsPath: brokenPath, repeats: 1,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.status, 'mock-observations-unreadable');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('D4: dims 非法时 harness 直接抛错而不是退回反解尺寸', async () => {
  const photoSet = readJson(LANTERN.photos);
  await assert.rejects(
    () => runVlmAbEval({ modelKey: 'lantern', photoSet, photoDir: path.join(ROOT, LANTERN.dir), dims: '10x10', repeats: 1 }),
    /dims 非法/,
  );
});

test('D4: 报告字段常量与 6 项结构码清单逐字稳定（改字段必须显式升版本）', () => {
  assert.equal(AB_REPORT_FORMAT, 'brickkit-vlm-ab-eval');
  assert.deepEqual([...PRIORS_AUDIT_CODES], [
    'seam-disconnected',
    'vertical-through-seam',
    'cantilever-single-stud',
    'stud-intrusion',
    'hinge-overconstrained',
    'mech-collision',
  ]);
  for (const field of ['protocol', 'model', 'promptHash', 'imageHashes', 'responseHash', 'schemaReport',
    'priorWarnings', 'surfaceHintHits', 'cavityVoxels', 'snotHints', 'validate', 'structuralCodes',
    'spanGate', 'partOnlyF1', 'partColorF1', 'connectionF1', 'familyPRF', 'delta']) {
    assert.ok(REPORT_FIELDS.includes(field), `报告字段缺失：${field}`);
  }
});

test('D4: runLiveVlm 在 enabled 但没有可用 adapter 时仍 pending（零网络）', async () => {
  for (const adapter of [null, undefined, 42, 'not-a-function']) {
    const r = await runLiveVlm({}, { enabled: true, adapter });
    assert.equal(r.status, PENDING_STATUS);
    assert.equal(r.verdict.ok, false);
  }
});

test('D4: priors 编译与 fitter 消费同源 —— compileObservationPriors 的计数与 fitStats 一致', async () => {
  const { armB, observations, catalog } = await lanternAB();
  const compiled = compileObservationPriors(observations, { catalog, dims: normalizeFitDims(LANTERN.dims) });
  assert.equal(compiled.usable, true);
  assert.equal(compiled.surfaceHints.length, armB.priorsStats.surfaceHints);
  assert.equal(compiled.cavityBoxes.length, armB.priorsStats.cavityBoxes);
  assert.equal(compiled.snotHints.length, armB.priorsStats.snotHints);
  assert.equal(compiled.inventoryHints.length, armB.priorsStats.inventoryHints);
});

/**
 * 2026-12-07 本机实测（记录用，不参与断言 —— 断言只锁结构不变式与「不劣化」）。
 *
 * lantern / 10x10x36 / 4 张 GT 实拍 / bands 5 / noRender：
 *
 * | 指标 | A 几何基线 | B 先验驱动 | B − A |
 * |---|---:|---:|---:|
 * | 件数 | 245 | 203 | −42 |
 * | Part-only F1 | 0.2943 | 0.4880 | **+0.1937** |
 * | Part+Color F1 | 0.2042 | 0.2268 | +0.0226 |
 * | Connection F1 | 0.0112 | 0.0193 | +0.0081 |
 * | cavityVoxels | 0 | 768 | — |
 * | surfaceHintHits | {} | {round: 25, plate: 32} | — |
 *
 * 两组 `validate --seam-audit --motion-audit` 均 0 errors、6 项结构码全 0、单连通、`spanGate.ok`。
 *
 * `partF1Gate` 如实报 `conn-low`（Connection F1 0.0193 < 门槛 0.1415）。这不是本轮回归：
 * Connection 是独立已知瓶颈（诊断 §1.2：预测边 424 对真值 112，仅 3 条映射成功），
 * 先验通道只负责把空腔/圆件/层高的几何意图送进拟合器，不改连接图求解。
 * 报告按 fail-closed 记为 `ok: false`，绝不四舍五入成「达标」。
 */
