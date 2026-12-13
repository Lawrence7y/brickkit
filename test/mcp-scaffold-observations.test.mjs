// test/mcp-scaffold-observations.test.mjs
//
// Phase 17 —— MCP `scaffold_generate` 接入 observations v2 软先验的独立回归。
//
// 契约：
//   · `observations`（内联对象）与 `observationsPath`（文件）二选一；不传观察单时回包不新增
//     `observations` / `partAccurate.observationPriors`（既有行为逐字不变）。
//   · 传了观察单就必须显式 `partAccurate:true`，且与 `l4:true` / `noVisualHull:true` 互斥。
//   · 参数**类型**错误沿用 `src/mcp/server.js` 的 JSON-RPC `-32602` 契约（`observations: null`、
//     `observationsPath: null` 属于这一类，不是「未提供」）。
//   · 其余输入类型正确的业务拒绝一律 `rpcError === null` + `structuredContent.ok === false` +
//     具名 `code`（照片引用统一 `obs-photo-mismatch`），且不写、不覆盖 `outPath`。
//   · 合法先验通过时 `partAccurate.observationPriors` 是拟合器**实测**统计
//     （`enabled` / `surfaceHintHits` / `cavityVoxels` / `cavities` …）。
//
// 刻意不断言：无观察时 `familyHistogram.round === 0`（基线本来就会拟合出 round 件，当对照组是假的）；
// 两次生成的脚本整文件字节相同（脚本头含时间戳，跨时刻必假红）；也不用真值模型反推输入。
//
// 夹具 `bench/fixtures/60239.synthetic.photos.json`（六向合成控制图，只读）：不是实拍，但六向正交
// 覆盖完整、单次 partAccurate 拟合 2–4 秒；同一条通路走实拍 cottage 要 30 秒以上，回归里没必要付这个价。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMcpServer } from '../src/mcp/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PHOTOS = 'bench/fixtures/60239.synthetic.photos.json';
const PHOTO_DIR = 'bench/fixtures/60239-synthetic-photos';
const PHOTO_IDS = JSON.parse(fs.readFileSync(path.join(ROOT, PHOTOS), 'utf8')).photos.map((p) => p.id);
const DIMS_LEGIT = '8x8x15'; // 合法先验用例：命中显著
const DIMS_PLAIN = '6x6x10'; // 拒绝/兼容用例：全程不走到拟合，更小的 dims 也更便宜

const TMP_ROOT = path.join(ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, 'mcp-obs-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const SERVER = createMcpServer({ rootDir: ROOT }); // 一个实例：目录只读一次

async function callScaffold(args) {
  const res = await SERVER.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'scaffold_generate', arguments: args },
  });
  return { rpcError: res.error ?? null, sc: res.result?.structuredContent ?? null };
}

const parseDims = (dims) => {
  const m = /^(\d+)x(\d+)x(\d+)$/i.exec(String(dims));
  assert.ok(m, `测试内部错误：dims ${dims} 无法解析`);
  return { xStuds: Number(m[1]), zStuds: Number(m[2]), yPlates: Number(m[3]) };
};

/**
 * 通用几何 observations v2：整模型范围的 `round` 表面提示 + 模型内部一个空腔盒。
 * 两者只有在先验真的被拟合器消费时才可能留下非零实测值。
 */
function observationsFor(dims) {
  const d = parseDims(dims);
  const evidence = [PHOTO_IDS[0]];
  return {
    format: 'brickbuild-observations',
    version: '2.0',
    photos: PHOTO_IDS.map((id) => ({ id })),
    inventory: [],
    surfaces: [{
      id: 'shell-round',
      kind: 'round',
      region: { x: [0, d.xStuds - 1], y: [0, d.yPlates - 1], z: [0, d.zStuds - 1] },
      confidence: 0.7,
      evidence,
    }],
    cavities: [{
      id: 'inner',
      kind: 'hollow',
      region: { x: [2, d.xStuds - 3], y: [4, Math.max(5, d.yPlates - 3)], z: [2, d.zStuds - 3] },
      confidence: 0.8,
      evidence,
    }],
    assemblies: [],
  };
}

const SENTINEL = '// sentinel: 失败请求不得写或覆盖 outPath\n';

/** 建一个已存在的 outPath（预置哨兵内容），用于断言「失败不覆盖」。 */
function sentinelOut(name) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, SENTINEL, 'utf8');
  return p;
}

function assertUntouched(p, label) {
  assert.equal(fs.readFileSync(p, 'utf8'), SENTINEL, `${label}：失败请求不得写或覆盖 outPath`);
}

/**
 * 业务拒绝：输入类型正确，因此**不得**走 JSON-RPC 错误，必须在回包上报具名原因码。
 *
 * @param {object} res `callScaffold` 的返回
 * @param {object} expect
 * @param {string} expect.code 约定原因码（改字符串就是改契约）
 * @param {string} expect.label 用例标签
 * @param {RegExp} [expect.match] 错误文本必须命中的语义关键词
 */
function assertBusinessRejected(res, { code, label, match = null }) {
  const detail = JSON.stringify({ code: res.sc?.code, error: res.sc?.error, detail: res.sc?.detail ?? null });
  assert.equal(res.rpcError, null,
    `${label}：类型正确的输入不得报 JSON-RPC 错误（实际 ${JSON.stringify(res.rpcError)}）`);
  assert.equal(res.sc?.ok, false, `${label}：必须在 structuredContent.ok 上报失败（实际 ${detail}）`);
  assert.ok(res.sc?.error, `${label}：必须有 error 说明（实际 ${detail}）`);
  assert.equal(res.sc?.file, undefined, `${label}：失败回包不得带产物路径`);
  assert.equal(res.sc?.code, code, `${label}：原因码应为 ${code}（实际 ${detail}）`);
  if (match) assert.match(detail, match, `${label}：错误文本应说明原因（实际 ${detail}）`);
}

// ───────────────────────── 1) tools/list 声明 ─────────────────────────

test('MCP scaffold_generate 声明 observations / observationsPath 及其类型，必填参数不变', async () => {
  const res = await SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = res.result.tools.find((t) => t.name === 'scaffold_generate');
  assert.ok(tool, 'tools/list 必须包含 scaffold_generate');
  const props = tool.inputSchema.properties || {};
  assert.equal(props.partAccurate?.type, 'boolean');
  // 声明类型是「观察来源的 null 由 JSON-RPC -32602 报出」这条契约的前提（见用例 6）。
  assert.equal(props.observations?.type, 'object', 'observations 必须声明 object（内联 v2 清单）');
  assert.equal(props.observationsPath?.type, 'string', 'observationsPath 必须声明 string（文件来源）');
  assert.deepEqual(tool.inputSchema.required, ['photosPath', 'dir', 'outPath'],
    '二选一的观察来源不能进 required（不传观察单是合法用法）');
});

// ───────────────── 2) 不传观察单：既有行为逐字不变 ─────────────────

test('不传观察单时 scaffold_generate 行为不变，先验通道保持关闭', async () => {
  const out = path.join(TMP, 'plain.mjs');
  const res = await callScaffold({
    photosPath: PHOTOS, dir: PHOTO_DIR, outPath: out,
    dims: DIMS_PLAIN, partAccurate: true,
  });
  assert.equal(res.rpcError, null);
  assert.equal(res.sc?.ok, true, res.sc?.error);
  assert.ok(fs.statSync(out).size > 0, '脚手架脚本必须真的写出来');
  // 新增字段只在传了观察单时出现：无观察回包不能被塞进「空的先验摘要」冒充已用。
  // 这条「省略即放行」同时是用例 6 的对照面（显式 null 不得等于省略）。
  assert.equal(res.sc.observations, undefined, '无观察时不得新增 observations 回包段');
  assert.equal(res.sc.partAccurate?.enabled, true, 'partAccurate 摘要本身仍是既有行为');
  assert.equal('observationPriors' in (res.sc.partAccurate || {}), false,
    '无观察时不得出现 partAccurate.observationPriors');
  assert.equal(res.sc.visualHull?.enabled, true, '本夹具应能雕刻成功，否则本用例没有意义');
});

// ───── 3) 合法先验：内联 / 文件两种来源都真实命中且逐字段一致 ─────

test('合法 observations v2：内联与 observationsPath 都真实命中（非只 enabled）', async () => {
  const observations = observationsFor(DIMS_LEGIT);
  const obsPath = path.join(TMP, 'legit.observations.json');
  fs.writeFileSync(obsPath, JSON.stringify(observations, null, 2) + '\n', 'utf8');

  const base = { photosPath: PHOTOS, dir: PHOTO_DIR, dims: DIMS_LEGIT, partAccurate: true };
  const inlineOut = path.join(TMP, 'legit-inline.mjs');
  const fileOut = path.join(TMP, 'legit-path.mjs');
  const inline = await callScaffold({ ...base, outPath: inlineOut, observations });
  const fromFile = await callScaffold({ ...base, outPath: fileOut, observationsPath: obsPath });

  for (const [label, res, out] of [['内联', inline, inlineOut], ['文件', fromFile, fileOut]]) {
    assert.equal(res.rpcError, null);
    assert.equal(res.sc?.ok, true, `${label}：${res.sc?.error}`);
    assert.ok(fs.statSync(out).size > 0, `${label}：脚手架脚本必须写出来`);
    assert.equal(res.sc.observations?.version, 2, `${label}：v2 清单的版本必须如实回报`);
    assert.deepEqual(res.sc.observations?.sections, { surfaces: 1, cavities: 1, assemblies: 0, inventory: 0 });
  }
  assert.equal(inline.sc.observations?.source, 'inline');
  assert.equal(fromFile.sc.observations?.source, 'path');

  const op = inline.sc.partAccurate?.observationPriors;
  assert.ok(op, '合法先验必须回包拟合器记录的 observationPriors');
  assert.equal(op.enabled, true);
  assert.equal(op.surfaceHints, 1, '一条 surface 提示应编译成一条先验');
  assert.equal(op.cavityBoxes, 1, '一个空腔盒应编译成一条先验');
  // 「真实命中」：表面格分类确实把整模型范围的格子判成 round，空腔盒确实挖掉了体素并被记为已应用。
  assert.ok(op.surfaceHintHits?.round > 0,
    `surfaceHintHits.round 必须 > 0（实际 ${JSON.stringify(op.surfaceHintHits)}）`);
  assert.ok(op.cavityVoxels > 0, `cavityVoxels 必须 > 0（实际 ${op.cavityVoxels}）`);
  assert.ok((op.cavities || []).some((c) => c.applied === true && c.removed > 0),
    `空腔必须记为已应用（实际 ${JSON.stringify(op.cavities)}）`);
  assert.deepEqual(op.warnings, [], '合法先验不应带 fail-closed / 越界 warning');
  assert.ok(op.preferredFamilies?.some((f) => f.family === 'round'), 'surface 提示应带出 round 家族偏好');
  assert.ok(inline.sc.partAccurate?.familyHistogram?.round > 0, 'round 提示应驱动出圆砖家族');
  assert.ok(inline.sc.visualHull?.parts > 0, '拟合必须产出零件，否则先验无从生效');

  // 同一份清单、同一 dims：文件来源不是另一套逻辑，实测统计必须逐字段一致。
  const pick = (o) => ({
    enabled: o.enabled,
    surfaceHints: o.surfaceHints,
    surfaceHintHits: o.surfaceHintHits,
    cavityBoxes: o.cavityBoxes,
    cavityVoxels: o.cavityVoxels,
    cavities: o.cavities,
  });
  assert.deepEqual(pick(fromFile.sc.partAccurate.observationPriors), pick(op),
    'observationsPath 与内联同清单必须得到同一份先验实测统计');
});

// ───────────── 4) 照片引用错误：统一 obs-photo-mismatch ─────────────

test('照片引用错误一律 obs-photo-mismatch，且不写、不覆盖 outPath', async () => {
  const legit = () => observationsFor(DIMS_PLAIN);

  const undeclaredEvidence = legit(); // evidence 引用了未声明、照片集里也没有的 id
  undeclaredEvidence.surfaces[0].evidence = ['foreign-photo-undeclared'];
  undeclaredEvidence.cavities[0].evidence = ['foreign-photo-undeclared'];

  const crossSet = legit(); // photos 声明了别家照片集的 id 并自证引用
  crossSet.photos = [{ id: 'foreign-photo-crossset' }];
  crossSet.surfaces[0].evidence = ['foreign-photo-crossset'];
  crossSet.cavities[0].evidence = ['foreign-photo-crossset'];

  // photos 写成单个对象而不是数组：schema 的 asArray 会当成「一张照片」，门禁若按数组取值就整段漏检
  const singleObjectPhotos = legit();
  singleObjectPhotos.photos = { id: 'foreign-photo-single' };
  singleObjectPhotos.surfaces[0].evidence = ['foreign-photo-single'];
  singleObjectPhotos.cavities[0].evidence = ['foreign-photo-single'];

  const cases = [
    ['evidence 引用未声明照片', undeclaredEvidence, 'foreign-photo-undeclared'],
    ['photos 跨照片集', crossSet, 'foreign-photo-crossset'],
    ['photos 为单个对象', singleObjectPhotos, 'foreign-photo-single'],
  ];

  for (const [index, [label, observations, foreignId]] of cases.entries()) {
    const out = sentinelOut(`mismatch-${index}.mjs`);
    const res = await callScaffold({
      photosPath: PHOTOS, dir: PHOTO_DIR, outPath: out,
      dims: DIMS_PLAIN, partAccurate: true, observations,
    });
    assertBusinessRejected(res, { code: 'obs-photo-mismatch', label, match: new RegExp(foreignId) });
    assertUntouched(out, label);
  }
});

// ── 5) 冲突 / 缺 partAccurate / 不兼容模式 / 坏清单：写盘之前具名拒绝 ──

test('冲突、不兼容与坏清单逐一具名拒绝，失败不碰 outPath', async () => {
  const obsPath = path.join(TMP, 'reject.observations.json');
  fs.writeFileSync(obsPath, JSON.stringify(observationsFor(DIMS_PLAIN)), 'utf8');
  const legit = () => observationsFor(DIMS_PLAIN);

  const outOfBounds = {
    ...legit(),
    surfaces: [{ id: 's', kind: 'round', region: { x: [100, 120], y: [100, 120], z: [100, 120] }, evidence: [PHOTO_IDS[0]] }],
    cavities: [{ id: 'c', kind: 'hollow', region: { x: [200, 220], y: [200, 220], z: [200, 220] }, evidence: [PHOTO_IDS[0]] }],
    assemblies: [{ id: 'a', up: '+x', snot: 0, region: { x: [300, 320], y: [300, 320], z: [300, 320] }, evidence: [PHOTO_IDS[0]] }],
  };

  const cases = [
    // 来源与模式
    ['两个来源同时给', { observations: legit(), observationsPath: obsPath, partAccurate: true }, 'obs-source-conflict', /二选一/i],
    ['缺 partAccurate', { observations: legit() }, 'obs-requires-part-accurate', /part.?accurate/i],
    ['partAccurate:false', { observations: legit(), partAccurate: false }, 'obs-requires-part-accurate', /part.?accurate/i],
    ['与 l4:true 互斥', { observations: legit(), partAccurate: true, l4: true }, 'obs-mode-unsupported', /l4/i],
    ['与 noVisualHull:true 互斥', { observations: legit(), partAccurate: true, noVisualHull: true }, 'obs-mode-unsupported', /noVisualHull/i],
    // 坏清单
    ['observationsPath 不存在', { observationsPath: path.join(TMP, 'missing.observations.json'), partAccurate: true }, 'obs-invalid', /JSON|读取|ENOENT/i],
    ['错误版本 3.0', { observations: { ...legit(), version: '3.0' }, partAccurate: true }, 'obs-schema-invalid', /version|版本/i],
    ['无效结构（未知 surface kind）', {
      observations: { ...legit(), surfaces: [{ id: 'bad', kind: 'not-a-kind', region: { x: [0, 3] } }] },
      partAccurate: true,
    }, 'obs-schema-invalid', /schema|kind/i],
    ['v1 清单没有几何段', {
      observations: { format: 'brickbuild-observations', version: '1.0', photos: PHOTO_IDS.map((id) => ({ id })), inventory: [] },
      partAccurate: true,
    }, 'obs-v1-unsupported', /v1|version 1/i],
    ['四段全空（无任何几何段）', {
      observations: { format: 'brickbuild-observations', version: '2.0', photos: PHOTO_IDS.map((id) => ({ id })), inventory: [] },
      partAccurate: true,
    }, 'obs-empty', /空|empty/i],
    ['全部 region 越界（编译不出可用先验）', { observations: outOfBounds, partAccurate: true }, 'obs-priors-unusable', /obs-region-out-of-bounds/i],
  ];

  for (const [index, [label, extra, code, match]] of cases.entries()) {
    const out = sentinelOut(`reject-${index}.mjs`);
    const res = await callScaffold({ photosPath: PHOTOS, dir: PHOTO_DIR, dims: DIMS_PLAIN, outPath: out, ...extra });
    assertBusinessRejected(res, { code, label, match });
    assertUntouched(out, label);
  }

  // 不变量：被拒请求连 outPath 都不该创建（用一条不兼容模式目测，不额外跑拟合）
  const neverWritten = path.join(TMP, 'never-written.mjs');
  const res = await callScaffold({
    photosPath: PHOTOS, dir: PHOTO_DIR, dims: DIMS_PLAIN, outPath: neverWritten,
    observations: legit(), partAccurate: true, noVisualHull: true,
  });
  assertBusinessRejected(res, { code: 'obs-mode-unsupported', label: '不兼容模式' });
  assert.equal(fs.existsSync(neverWritten), false, '被拒请求不得创建 outPath');
});

// ───────── 6) 观察来源的 null 走 JSON-RPC -32602 类型错误契约 ─────────

test('observations:null 与 observationsPath:null 报 -32602 类型错误，不产出任何文件', async () => {
  const cases = [
    ['observations', { observations: null }],
    ['observationsPath', { observationsPath: null }],
  ];
  for (const [index, [key, extra]] of cases.entries()) {
    const out = path.join(TMP, `null-${index}.mjs`);
    const res = await callScaffold({
      photosPath: PHOTOS, dir: PHOTO_DIR, dims: DIMS_PLAIN, partAccurate: true, outPath: out, ...extra,
    });
    assert.ok(res.rpcError, `${key}:null 必须被 JSON-RPC 类型校验拒绝`);
    assert.equal(res.rpcError.code, -32602, `${key}:null 应报 -32602（实际 ${JSON.stringify(res.rpcError)}）`);
    assert.match(String(res.rpcError.message), new RegExp(key),
      `${key}:null 的错误必须点名该参数（实际 ${res.rpcError.message}）`);
    assert.equal(res.sc, null, `${key}:null 不得带 structuredContent（类型错误在业务层之前返回）`);
    assert.equal(fs.existsSync(out), false, `${key}:null 不得产出脚手架`);
  }
  // 对照面在用例 2：省略这两个键必须成功（null ≠ 省略）。
});
