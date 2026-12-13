// Phase 17-G —— MCP `scaffold_generate(structureSearch:true)` 的入口与生效门禁回归（正向全流程由 D 另测）。
//
// 契约（只测与接口有关的行为，不假设一定有增益）：
//   · `tools/list` 声明 `structureSearch` 为 boolean；`photosPath/dir/outPath` 仍是必填。
//   · 只接受「纯照片 + 显式 dims + 显式 partAccurate」：与 modelPath / BOM / l4 / noVisualHull /
//     observations(Path) / localSearch / expandToParts 的任意组合、缺 dims、非法 dims、超体素上限、
//     缺 partAccurate 一律 `code:'structure-search-invalid'`，并**写盘之前**拒绝——冲突路径连读都不读
//     （用例里给的全是不存在的路径，读到就会是「无 code 的异常回包」），outPath 不被创建或覆盖。
//   · 开关不是 boolean 时由 JSON-RPC 参数校验拒绝，不进 handler。
//   · 省略或 `structureSearch:false` 时回包与旧路径逐字段一致，不新增 `structureSearch`，
//     亦不新增 `observationPriors`（结构搜索不得冒充先验）。
//   · 启用时：A 未落地则明确 `structure-search-unavailable` 且不写盘；A 落地后回包必须是自洽的
//     `partAccurate.structureSearch`（不得靠降级或模板骨架冒充成功）。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMcpServer } from '../src/mcp/server.js';
import { gateScaffoldStructureSearch, verifyScaffoldStructureApplied } from '../src/mcp/scaffold-observations.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PHOTOS = 'bench/fixtures/cottage.bench.photos.json';
const DIR = 'bench/fixtures/cottage-photos';
const DIMS = '8x8x29';
const STRUCTURE_MODULE = path.join(ROOT, 'src/core/convert/choices/structure-search.js');

const TMP = fs.mkdtempSync(path.join(ROOT, '.tmp', 'mcp-structure-search-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const SERVER = createMcpServer({ rootDir: ROOT });
const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
async function callTool(args) {
  const res = await request('tools/call', { name: 'scaffold_generate', arguments: args });
  return { rpcError: res.error ?? null, sc: res.result?.structuredContent ?? null };
}

const SENTINEL = '// sentinel: 被拒请求不得写或覆盖 outPath\n';
const sentinelOut = (name) => { const p = path.join(TMP, name); fs.writeFileSync(p, SENTINEL, 'utf8'); return p; };
const assertUntouched = (p, label) =>
  assert.equal(fs.readFileSync(p, 'utf8'), SENTINEL, `${label}：不得写或覆盖 outPath`);

function assertStructureRejected(res, { label, match = null }) {
  const detail = JSON.stringify({ code: res.sc?.code, error: res.sc?.error });
  assert.equal(res.rpcError, null, `${label}：类型正确的输入不得走 JSON-RPC 错误（${JSON.stringify(res.rpcError)}）`);
  assert.equal(res.sc?.ok, false, `${label}：必须报告失败（${detail}）`);
  assert.equal(res.sc?.code, 'structure-search-invalid', `${label}：原因码应为 structure-search-invalid（${detail}）`);
  assert.equal(res.sc?.file, undefined, `${label}：失败回包不得带产物路径`);
  if (match) assert.match(String(res.sc?.error ?? ''), match, `${label}：错误文本应说明原因（${detail}）`);
}

const MISSING_PATH = 'out/does-not-exist-structure-gate.json';
const BASE = { photosPath: PHOTOS, dir: DIR, dims: DIMS, partAccurate: true, structureSearch: true };

// ───────────────────────── 1) tools/list 声明 ─────────────────────────

test('MCP scaffold_generate 在 tools/list 声明 structureSearch 布尔开关，必填参数不变', async () => {
  const res = await request('tools/list');
  const tool = res.result.tools.find((t) => t.name === 'scaffold_generate');
  assert.ok(tool, 'tools/list 必须包含 scaffold_generate');
  assert.equal(tool.inputSchema.properties?.structureSearch?.type, 'boolean',
    'structureSearch 必须声明为 boolean，否则 structureSearch:true 会在 JSON-RPC 类型校验被拒');
  assert.deepEqual(tool.inputSchema.required, ['photosPath', 'dir', 'outPath']);
});

// ───────────── 2) 不支持的组合与非法参数：写盘前具名拒绝 ─────────────

test('structureSearch 的冲突项/非法参数在写盘前返回 structure-search-invalid', async () => {
  const cases = [
    { label: '缺 partAccurate', drop: ['partAccurate'], match: /partAccurate/ },
    { label: '缺 dims', drop: ['dims'], match: /dims/ },
    { label: 'dims 少一轴', extra: { dims: '8x8' }, match: /dims/ },
    { label: 'dims 低于 2 格', extra: { dims: '1x8x29' }, match: /dims/ },
    { label: '体素超上限', extra: { dims: '256x256x3' }, match: /dims|131072/ },
    { label: '与 modelPath 组合', extra: { modelPath: MISSING_PATH }, match: /modelPath/ },
    { label: '与 bom 组合', extra: { bom: { '3001': 10 } }, match: /bom/i },
    // 不存在的 bomPath：真的去读就会抛成「无 code 的异常回包」，所以这里同时验证「不读冲突路径」。
    { label: '与 bomPath 组合', extra: { bomPath: MISSING_PATH }, match: /bomPath/ },
    { label: '与 observations 组合', extra: { observations: { format: 'brickbuild-observations', version: '2.0', surfaces: [] } }, match: /observations/ },
    { label: '与 observationsPath 组合', extra: { observationsPath: MISSING_PATH }, match: /observationsPath/ },
    { label: '与 l4 组合', extra: { l4: true }, match: /l4/ },
    { label: '与 noVisualHull 组合', extra: { noVisualHull: true }, match: /noVisualHull/ },
    { label: '与 localSearch 组合', extra: { localSearch: true }, match: /localSearch/ },
    { label: '与 expandToParts 组合', extra: { expandToParts: true }, match: /expandToParts/ },
  ];
  for (const [index, { label, extra = {}, drop = [], match }] of cases.entries()) {
    const out = sentinelOut(`reject-${index}.mjs`);
    const args = { ...BASE, outPath: out, ...extra };
    for (const key of drop) delete args[key];
    assertStructureRejected(await callTool(args), { label, match });
    assertUntouched(out, label);
  }

  // 被拒请求连 outPath 都不该创建（不是靠覆盖前再回滚）。
  const never = path.join(TMP, 'never-written.mjs');
  assertStructureRejected(await callTool({ ...BASE, outPath: never, localSearch: true }), { label: '不兼容模式' });
  assert.equal(fs.existsSync(never), false, '被拒请求不得创建 outPath');
});

test('structureSearch 不是 boolean 时由参数校验拒绝，不进 handler', async () => {
  for (const value of ['true', 1, null]) {
    const out = sentinelOut(`type-${String(value)}.mjs`);
    const res = await callTool({ ...BASE, structureSearch: value, outPath: out });
    assert.ok(res.rpcError, `structureSearch:${JSON.stringify(value)} 必须走 JSON-RPC 参数校验错误`);
    assert.match(String(res.rpcError.message), /structureSearch/, '错误信息必须点名 structureSearch');
    assertUntouched(out, `structureSearch:${String(value)}`);
  }
});

// ───────────── 3) 省略 / false：旧路径回包逐字段不变 ─────────────

test('省略或 structureSearch:false 时旧回包逐字段不变，不新增 structureSearch 与 observationPriors', async () => {
  const legacyArgs = { photosPath: PHOTOS, dir: DIR, dims: DIMS, partAccurate: true };
  // 用同一个 outPath：脚本名会写进生成代码（`sources.script`），不同路径会让 bytes 天然不等。
  const out = path.join(TMP, 'legacy.mjs');
  const omitted = await callTool({ ...legacyArgs, outPath: out });
  const disabled = await callTool({ ...legacyArgs, structureSearch: false, outPath: out });
  for (const [label, res] of [['省略', omitted], ['false', disabled]]) {
    assert.equal(res.rpcError, null, `${label}：旧路径不得报错`);
    assert.equal(res.sc?.ok, true, `${label}：旧路径必须成功（${res.sc?.error}）`);
    assert.equal(res.sc?.code, undefined, `${label}：旧路径不得带原因码`);
    assert.equal('structureSearch' in (res.sc?.partAccurate ?? {}), false, `${label}：不得新增 partAccurate.structureSearch`);
    assert.equal('observationPriors' in (res.sc?.partAccurate ?? {}), false, `${label}：不得新增 observationPriors`);
    assert.ok(fs.statSync(res.sc.file).size > 0, `${label}：旧路径仍应写出脚手架`);
  }
  const strip = (sc) => JSON.stringify({ ...sc, file: null, modelOut: null });
  assert.equal(strip(disabled.sc), strip(omitted.sc), 'structureSearch:false 与省略必须逐字段一致');
});

// ───────────── 4) 生效核对：无基线 / 降级 / 未跑 / 计划用了别的模型 ─────────────

test('verifyScaffoldStructureApplied 逐条以 structure-search-unavailable 拒绝不可用的基线', async () => {
  const search = { attempted: 3, examined: 1, accepted: 0, rejected: { unsupported: 1 }, regions: [] };
  const parts = [{ id: 'p001', part: '3005', color: 71, at: [0, 0, 0] }];
  const model = { meta: { name: 'v' }, parts };
  const planInfo = { visualHull: { parts, model } };
  const diag = (vh) => ({ visualHull: vh });
  const base = { enabled: true, strategyUsed: 'visual-hull', degraded: false, grid: {}, parts, model,
    fitStats: { partAccurate: { structureSearch: search } } };
  const cases = [
    { label: '没有 Visual Hull', vh: null, plan: planInfo, match: /Visual Hull 没有被启用/ },
    { label: 'Visual Hull 未启用', vh: { ...base, enabled: false, reason: 'no-views' }, plan: planInfo, match: /没有被启用/ },
    { label: '降级', vh: { ...base, degraded: true, reason: 'empty-voxel-hull' }, plan: planInfo, match: /降级/ },
    { label: '拟合失败', vh: { ...base, fitFailed: 'boom' }, plan: planInfo, match: /拟合失败/ },
    { label: '缺雕刻网格', vh: { ...base, grid: null }, plan: planInfo, match: /雕刻网格/ },
    { label: '没有零件', vh: { ...base, parts: [] }, plan: planInfo, match: /没有产出任何零件/ },
    { label: '没有结构搜索记录', vh: { ...base, fitStats: { partAccurate: {} } }, plan: planInfo, match: /structureSearch/ },
    { label: 'A 不可用', vh: { ...base, structureSearchFailed: { code: 'structure-search-unavailable', error: '结构搜索模块不可用' } }, plan: planInfo, match: /模块不可用/ },
    { label: '计划用了别的模型', vh: base, plan: { visualHull: { parts, model: { ...model } } }, match: /没有采用/ },
  ];
  for (const { label, vh, plan, match } of cases) {
    const out = verifyScaffoldStructureApplied({ diag: diag(vh), planInfo: plan });
    assert.equal(out.ok, false, `${label}：必须拒绝`);
    assert.equal(out.code, 'structure-search-unavailable', `${label}：原因码应为 structure-search-unavailable`);
    assert.match(out.error, match, `${label}：错误文本应说明原因（实际：${out.error}）`);
  }
  const ok = verifyScaffoldStructureApplied({ diag: diag(base), planInfo });
  assert.equal(ok.ok, true, `同一份模型应当通过核对（${ok.error}）`);
  assert.equal(ok.stats, search, '回包直接给拟合器记录的那份 search 对象');
});

test('gateScaffoldStructureSearch 未启用时不下任何判断，返回空 dims', async () => {
  for (const args of [{}, { structureSearch: false }, { structureSearch: false, modelPath: MISSING_PATH }]) {
    assert.deepEqual(gateScaffoldStructureSearch(args), { ok: true, dims: null }, `${JSON.stringify(args)} 不得被拦截`);
  }
  assert.deepEqual(gateScaffoldStructureSearch(BASE), { ok: true, dims: { xStuds: 8, zStuds: 8, yPlates: 29 } });
});

// ─────────── 5) 启用：A 未落地则明确失败，落地后回包必须自洽 ───────────

test('structureSearch 启用时要么明确失败不写盘，要么回包自洽的结构搜索记录', async () => {
  const out = path.join(TMP, 'structure-search.mjs');
  const res = await callTool({ ...BASE, outPath: out });
  assert.equal(res.rpcError, null, '类型正确的输入不得走 JSON-RPC 错误');
  if (!fs.existsSync(STRUCTURE_MODULE)) {
    assert.equal(res.sc?.ok, false, 'A 未落地时不得报成功（不编造支持）');
    assert.equal(res.sc?.code, 'structure-search-unavailable', `A 未落地必须明确 structure-search-unavailable（${res.sc?.error}）`);
    assert.match(String(res.sc?.error ?? ''), /结构搜索/, '错误文本必须说明是结构搜索不可用');
    assert.equal(fs.existsSync(out), false, '不可用时不得写盘');
    return;
  }
  assert.equal(res.sc?.ok, true, `A 已落地时本次合法请求应成功（${res.sc?.error}）`);
  assert.ok(fs.statSync(out).size > 0, '成功时必须真的写出脚手架');
  const pa = res.sc.partAccurate ?? {};
  assert.equal(pa.enabled, true);
  assert.equal('observationPriors' in pa, false, '结构搜索不得伪装成 observationPriors');
  const search = pa.structureSearch;
  assert.ok(search && typeof search === 'object', '成功时必须回包 partAccurate.structureSearch');
  assert.ok(Number.isInteger(search.attempted) && search.attempted >= 0 && search.attempted <= 256, 'attempted 受全局上限 256 约束');
  assert.ok(Number.isInteger(search.examined) && search.examined >= 0 && search.examined <= 64, 'examined 受全局上限 64 约束');
  assert.ok(search.examined <= search.attempted, '实跑的候选数不得超过生成的候选数');
  assert.ok(search.accepted === 0 || search.accepted === 1, '一次只采纳一个改动');
  assert.ok(search.rejected && typeof search.rejected === 'object' && !Array.isArray(search.rejected), 'rejected 必须按原因计数');
  assert.ok(Array.isArray(search.regions));
  if (search.accepted === 0) {
    assert.deepEqual(search.regions, [], '无采纳时 regions 必须为空');
    assert.equal('structureSearchFailed' in (res.sc.visualHull ?? {}), false, '成功回包不得带失败标记');
    return;
  }
  assert.equal(search.regions.length, 1, '采纳时只允许一条 regions 记录');
  const [region] = search.regions;
  assert.equal(region.id, 'structure-1');
  assert.equal(region.applied, true);
  assert.equal(region.reason, 'accepted');
  assert.ok(['split', 'merge', 'retile', 'grow', 'trim'].includes(region.kind), `kind 限 split/merge/retile/grow/trim（实际 ${region.kind}）`);
  assert.ok(Array.isArray(region.removedIds) && region.removedIds.length, '采纳方案必须记录被移除的 id');
  assert.ok(Array.isArray(region.addedIds) && region.addedIds.length, '采纳方案必须记录新增的 id');
  assert.ok(Array.isArray(region.evidence) && region.evidence.length, '采纳方案必须带照片证据');
  assert.ok(Number.isFinite(region.score) && region.score > 0, '采纳方案的 score 必须是有效正分');
});
