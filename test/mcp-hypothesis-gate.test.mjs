// Phase 17-H —— MCP `scaffold_generate(multiHypothesis:true)` 的入口门禁与写盘前核对回归
// （真正「比较几套骨架并出一张对照图」的正向全流程由 A/B/D 另测）。
//
// 契约（只测与本接口有关的行为，不假设一定有增益）：
//   · `tools/list` 声明 `multiHypothesis` / `hypothesisImages` 为 boolean、`hypothesisId` 为 string；
//     `photosPath/dir/outPath` 仍是必填。
//   · 只接受「纯照片 + 显式 dims + 显式 partAccurate」：与 modelPath / BOM / l4 / noVisualHull /
//     observations(Path) / localSearch / expandToParts / structureSearch 的任意组合、缺 dims、非法 dims、
//     超体素上限、缺 partAccurate 一律 `code:'hypothesis-invalid'`，且**写盘之前**拒绝——冲突路径连读
//     都不读（用例里给的全是不存在的路径，读到就会是「无 code 的异常回包」），outPath 不被创建或覆盖。
//   · 开关不是 boolean 时由 JSON-RPC 参数校验拒绝，不进 handler；`hypothesisId` 只接受
//     `^[a-f0-9]{64}$`（语法错 = `hypothesis-invalid`，格式合法但不在本轮候选里 = `hypothesis-mismatch`）。
//   · 省略或 `multiHypothesis:false` 时回包与旧路径逐字段一致，不新增 `hypotheses`。
//   · 启用时：A 未落地则明确 `hypothesis-unavailable` 且不写盘；A 落地后回包必须是自洽的
//     `partAccurate.hypotheses`（id 形态 / 候选上限 / 基线在内 / 件数与成品一致）。
//   · `verifyScaffoldHypothesesApplied` 逐条拒绝「没比较 / 记录不合约 / 计划用了别的模型 / 绑定的 id 没选中」。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMcpServer } from '../src/mcp/server.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { gateScaffoldHypotheses, verifyScaffoldHypothesesApplied } from '../src/mcp/scaffold-observations.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PHOTOS = 'bench/fixtures/cottage.bench.photos.json';
const DIR = 'bench/fixtures/cottage-photos';
const DIMS = '8x8x29';
const HYPOTHESIS_MODULE = path.join(ROOT, 'src/core/convert/hull-hypotheses.js');
const EVIDENCE_MODULE = path.join(ROOT, 'src/core/convert/hypothesis-evidence.js');
const SHEET_MODULE = path.join(ROOT, 'src/mcp/hypothesis-sheet.js');
// A（选择）与 B（评分）都落地才算「接上了」：A 自己就会在 B 缺失时具名失败。
const HYPOTHESIS_READY = fs.existsSync(HYPOTHESIS_MODULE) && fs.existsSync(EVIDENCE_MODULE);

const TMP = fs.mkdtempSync(path.join(ROOT, '.tmp', 'mcp-hypothesis-gate-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const SERVER = createMcpServer({ rootDir: ROOT });
const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
async function callTool(args) {
  const res = await request('tools/call', { name: 'scaffold_generate', arguments: args });
  const images = (res.result?.content ?? []).filter((c) => c.type === 'image');
  return { rpcError: res.error ?? null, sc: res.result?.structuredContent ?? null, images };
}

const SENTINEL = '// sentinel: 被拒请求不得写或覆盖 outPath\n';
const sentinelOut = (name) => { const p = path.join(TMP, name); fs.writeFileSync(p, SENTINEL, 'utf8'); return p; };
const assertUntouched = (p, label) =>
  assert.equal(fs.readFileSync(p, 'utf8'), SENTINEL, `${label}：不得写或覆盖 outPath`);

const MISSING_PATH = 'out/does-not-exist-hypothesis-gate.json';
const BASE = { photosPath: PHOTOS, dir: DIR, dims: DIMS, partAccurate: true, multiHypothesis: true };
const HID = (ch) => ch.repeat(64);

// ───────────────────────── 1) tools/list 声明 ─────────────────────────

test('MCP scaffold_generate 在 tools/list 声明多假设的三个开关，必填参数不变', async () => {
  const res = await request('tools/list');
  const tool = res.result.tools.find((t) => t.name === 'scaffold_generate');
  assert.ok(tool, 'tools/list 必须包含 scaffold_generate');
  assert.equal(tool.inputSchema.properties?.multiHypothesis?.type, 'boolean',
    'multiHypothesis 必须声明为 boolean，否则 true 会在 JSON-RPC 类型校验被拒');
  assert.equal(tool.inputSchema.properties?.hypothesisImages?.type, 'boolean', 'hypothesisImages 必须声明为 boolean');
  assert.equal(tool.inputSchema.properties?.hypothesisId?.type, 'string', 'hypothesisId 必须声明为 string');
  assert.deepEqual(tool.inputSchema.required, ['photosPath', 'dir', 'outPath']);
});

// ───────────── 2) 不支持的组合与非法参数：写盘前具名拒绝 ─────────────

test('multiHypothesis 的冲突项/非法参数在写盘前返回 hypothesis-invalid', async () => {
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
    { label: '与 observationPriors 组合', extra: { observationPriors: {} }, match: /observationPriors/ },
    { label: '与 l4 组合', extra: { l4: true }, match: /l4/ },
    { label: '与 noVisualHull 组合', extra: { noVisualHull: true }, match: /noVisualHull/ },
    { label: '与 localSearch 组合', extra: { localSearch: true }, match: /localSearch/ },
    { label: '与 expandToParts 组合', extra: { expandToParts: true }, match: /expandToParts/ },
    { label: '与 structureSearch 组合', extra: { structureSearch: true }, match: /structureSearch/ },
    { label: '绑定 id 语法错（短）', extra: { hypothesisId: 'abc' }, match: /hypothesisId/ },
    { label: '绑定 id 语法错（大写）', extra: { hypothesisId: HID('A') }, match: /hypothesisId/ },
    { label: '绑定 id 语法错（63 位）', extra: { hypothesisId: HID('a').slice(1) }, match: /hypothesisId/ },
    { label: '绑定 id 语法错（非十六进制）', extra: { hypothesisId: 'z'.repeat(64) }, match: /hypothesisId/ },
  ];
  for (const [index, { label, extra = {}, drop = [], match }] of cases.entries()) {
    const out = sentinelOut(`reject-${index}.mjs`);
    const args = { ...BASE, outPath: out, ...extra };
    for (const key of drop) delete args[key];
    const res = await callTool(args);
    const detail = JSON.stringify({ code: res.sc?.code, error: res.sc?.error });
    assert.equal(res.rpcError, null, `${label}：类型正确的输入不得走 JSON-RPC 错误（${JSON.stringify(res.rpcError)}）`);
    assert.equal(res.sc?.ok, false, `${label}：必须报告失败（${detail}）`);
    assert.equal(res.sc?.code, 'hypothesis-invalid', `${label}：原因码应为 hypothesis-invalid（${detail}）`);
    assert.equal(res.sc?.file, undefined, `${label}：失败回包不得带产物路径`);
    assert.match(String(res.sc?.error ?? ''), match, `${label}：错误文本应说明原因（${detail}）`);
    assertUntouched(out, label);
  }

  // 被拒请求连 outPath 都不该创建（不是靠覆盖前再回滚）。
  const never = path.join(TMP, 'never-written.mjs');
  const rejected = await callTool({ ...BASE, outPath: never, structureSearch: true });
  assert.equal(rejected.sc?.code, 'hypothesis-invalid', '兼容性反例：必须被拒绝');
  assert.equal(fs.existsSync(never), false, '被拒请求不得创建 outPath');
});

test('多假设开关不是 boolean / 绑定 id 不是 string 时由参数校验拒绝，不进 handler', async () => {
  const cases = [
    ['multiHypothesis', { multiHypothesis: 'true' }],
    ['multiHypothesis', { multiHypothesis: 1 }],
    ['multiHypothesis', { multiHypothesis: null }],
    ['hypothesisImages', { hypothesisImages: 'yes' }],
    ['hypothesisImages', { hypothesisImages: 0 }],
    ['hypothesisId', { hypothesisId: 42 }],
    ['hypothesisId', { hypothesisId: null }],
  ];
  for (const [index, [label, extra]] of cases.entries()) {
    const out = sentinelOut(`type-${index}.mjs`);
    const res = await callTool({ ...BASE, ...extra, outPath: out });
    assert.ok(res.rpcError, `${label}:${JSON.stringify(Object.values(extra)[0])} 必须走 JSON-RPC 参数校验错误`);
    assert.match(String(res.rpcError.message), new RegExp(label), `错误信息必须点名 ${label}`);
    assert.equal(res.images.length, 0, '被拒请求不得回任何图片内容');
    assertUntouched(out, `${label} 类型错`);
  }
});

test('gateScaffoldHypotheses：未启用不拦截，子开关与类型在门禁层也单独拒绝', () => {
  // 未启用（含显式 false）：只回空 dims，不因别的参数被拦（门禁不越权管旧路径）。
  for (const args of [{}, { multiHypothesis: false }, { multiHypothesis: false, hypothesisImages: false },
    { multiHypothesis: false, modelPath: MISSING_PATH }]) {
    assert.deepEqual(gateScaffoldHypotheses(args), { ok: true, dims: null, hypothesisId: null },
      `${JSON.stringify(args)} 不得被拦截`);
  }
  assert.deepEqual(gateScaffoldHypotheses({ ...BASE, hypothesisId: HID('b') }),
    { ok: true, dims: { xStuds: 8, zStuds: 8, yPlates: 29 }, hypothesisId: HID('b') });

  // 子开关单独打开：没有多假设就无候选可绑 / 无对照可画，静默无效一律拒绝。
  const subSwitches = [
    { args: { hypothesisId: HID('a') }, match: /multiHypothesis/ },
    { args: { hypothesisImages: true }, match: /multiHypothesis/ },
    { args: { multiHypothesis: false, hypothesisImages: true }, match: /multiHypothesis/ },
  ];
  for (const { args, match } of subSwitches) {
    const out = gateScaffoldHypotheses({ ...args, dims: DIMS, partAccurate: true });
    assert.equal(out.ok, false, `${JSON.stringify(args)} 必须被拒绝`);
    assert.equal(out.code, 'hypothesis-invalid');
    assert.match(out.error, match);
  }

  // 门禁层的类型/语法判定（schema 之外的第二道，供其它入口复用）。
  for (const [args, match] of [
    [{ ...BASE, multiHypothesis: 'true' }, /multiHypothesis/],
    [{ ...BASE, hypothesisImages: 1 }, /hypothesisImages/],
    [{ ...BASE, hypothesisId: 7 }, /hypothesisId/],
    [{ ...BASE, hypothesisId: 'ABC' }, /hypothesisId/],
  ]) {
    const out = gateScaffoldHypotheses(args);
    assert.equal(out.ok, false, `${JSON.stringify(args)} 必须被门禁拒绝`);
    assert.equal(out.code, 'hypothesis-invalid');
    assert.match(out.error, match);
  }
});

// ───────────── 3) 省略 / false：旧路径回包逐字段不变 ─────────────

test('省略或 multiHypothesis:false 时旧回包逐字段不变，不新增 hypotheses', async () => {
  const legacyArgs = { photosPath: PHOTOS, dir: DIR, dims: DIMS, partAccurate: true };
  // 用同一个 outPath：脚本名会写进生成代码（`sources.script`），不同路径会让 bytes 天然不等。
  const out = path.join(TMP, 'legacy.mjs');
  const omitted = await callTool({ ...legacyArgs, outPath: out });
  const disabled = await callTool({ ...legacyArgs, multiHypothesis: false, outPath: out });
  for (const [label, res] of [['省略', omitted], ['false', disabled]]) {
    assert.equal(res.rpcError, null, `${label}：旧路径不得报错`);
    assert.equal(res.sc?.ok, true, `${label}：旧路径必须成功（${res.sc?.error}）`);
    assert.equal(res.sc?.code, undefined, `${label}：旧路径不得带原因码`);
    assert.equal('hypotheses' in (res.sc?.partAccurate ?? {}), false, `${label}：不得新增 partAccurate.hypotheses`);
    assert.equal('hypothesisFailed' in (res.sc?.visualHull ?? {}), false, `${label}：不得新增 hypothesisFailed`);
    assert.ok(fs.statSync(res.sc.file).size > 0, `${label}：旧路径仍应写出脚手架`);
  }
  const strip = (sc) => JSON.stringify({ ...sc, file: null, modelOut: null });
  assert.equal(strip(disabled.sc), strip(omitted.sc), 'multiHypothesis:false 与省略必须逐字段一致');
});

test('multiHypothesis:false 时门禁不下传任何多假设字段（诊断回包不带 hypotheses）', async () => {
  const out = path.join(TMP, 'disabled-diagnosis.mjs');
  const res = await callTool({ ...BASE, multiHypothesis: false, hypothesisId: undefined, outPath: out });
  assert.equal(res.rpcError, null, '显式 false 不得走 JSON-RPC 错误');
  assert.equal(res.sc?.ok, true, `显式 false 必须走旧路径（${res.sc?.error}）`);
  assert.equal('hypotheses' in (res.sc?.partAccurate ?? {}), false, '显式 false 不得新增 hypotheses');
  assert.equal(res.images.length, 0, '显式 false 不得回图');
  assert.equal(fs.existsSync(out), true, '显式 false 仍应写出脚手架');
});

// ───────────── 4) 写盘前核对：计划必须用被选中的那一套模型 ─────────────

test('verifyScaffoldHypothesesApplied 逐条以 hypothesis-unavailable / hypothesis-mismatch 拒绝不可用的结果', () => {
  const parts = [{ id: 'p001', part: '3005', color: 71, at: [0, 0, 0] }];
  const model = { meta: { name: 'v' }, parts };
  const planInfo = { visualHull: { parts, model } };
  const view = { photoId: 'flat_0', iou: 0.9, edge: 0.8, score: 0.86 };
  const candidate = (id, count, over = {}) => ({ id, source: 'baseline', parts: count, score: 0.5, views: [view], ...over });
  const summary = (over = {}) => ({
    baselineId: HID('a'), selectedId: HID('a'), selection: 'baseline', tried: 2,
    candidates: [candidate(HID('a'), parts.length)], rejected: { unchanged: 1 }, ...over,
  });
  const diagOf = (vh) => ({ visualHull: vh });
  const base = { enabled: true, strategyUsed: 'visual-hull', degraded: false, grid: {}, parts, model,
    fitStats: { partAccurate: { hypotheses: summary() } } };
  const cases = [
    { label: '没有 Visual Hull', vh: null, plan: planInfo, match: /Visual Hull 没有被启用/ },
    { label: 'Visual Hull 未启用', vh: { ...base, enabled: false, reason: 'no-views' }, plan: planInfo, match: /没有被启用/ },
    { label: '拟合失败', vh: { ...base, fitFailed: 'boom' }, plan: planInfo, match: /拟合失败/ },
    { label: '缺雕刻网格', vh: { ...base, grid: null }, plan: planInfo, match: /雕刻网格/ },
    { label: '没有零件', vh: { ...base, parts: [] }, plan: planInfo, match: /没有产出任何零件/ },
    { label: '没有多假设记录', vh: { ...base, fitStats: { partAccurate: {} } }, plan: planInfo, match: /hypotheses/ },
    { label: 'A 不可用', vh: { ...base, hypothesisFailed: { code: 'hypothesis-unavailable', error: '多假设模块不可用：ENOENT' } }, plan: planInfo, match: /模块不可用/ },
    { label: 'summary 不是对象', vh: { ...base, fitStats: { partAccurate: { hypotheses: 'x' } } }, plan: planInfo, match: /summary/ },
    { label: '基线 id 不是摘要', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ baselineId: 'abc' }) } } }, plan: planInfo, match: /64 位小写/ },
    { label: '候选超过三套', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ candidates: [candidate(HID('a'), 1), candidate(HID('b'), 1), candidate(HID('c'), 1), candidate(HID('d'), 1)] }) } } }, plan: planInfo, match: /1 至 3 条/ },
    { label: '候选 id 重复', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ candidates: [candidate(HID('a'), 1), candidate(HID('a'), 1)] }) } } }, plan: planInfo, match: /重复 id/ },
    { label: '基线不在候选里', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ candidates: [candidate(HID('b'), 1)] }) } } }, plan: planInfo, match: /基线必须留在/ },
    { label: '分数越界', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ candidates: [candidate(HID('a'), 1, { score: 1.5 })] }) } } }, plan: planInfo, match: /score/ },
    { label: '逐视角分数越界', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ candidates: [candidate(HID('a'), 1, { views: [{ ...view, iou: -0.1 }] })] }) } } }, plan: planInfo, match: /iou/ },
    { label: 'rejected 不是计数', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ rejected: { x: -1 } }) } } }, plan: planInfo, match: /rejected/ },
    { label: 'baseline 选择与 id 不符', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ candidates: [candidate(HID('a'), 1), candidate(HID('b'), 1)], selectedId: HID('b') }) } } }, plan: planInfo, match: /selectedId 必须等于/ },
    { label: '候选件数与成品不符', vh: { ...base, fitStats: { partAccurate: { hypotheses: summary({ candidates: [candidate(HID('a'), 7)] }) } } }, plan: planInfo, match: /件数/ },
    { label: '计划用了别的模型', vh: base, plan: { visualHull: { parts, model: { ...model } } }, match: /没有采用/ },
    { label: '计划里没有 Visual Hull', vh: base, plan: {}, match: /没有采用/ },
  ];
  for (const { label, vh, plan, match } of cases) {
    const out = verifyScaffoldHypothesesApplied({ diag: diagOf(vh), planInfo: plan });
    assert.equal(out.ok, false, `${label}：必须拒绝`);
    assert.equal(out.code, 'hypothesis-unavailable', `${label}：原因码应为 hypothesis-unavailable（实际 ${out.code}）`);
    assert.match(out.error, match, `${label}：错误文本应说明原因（实际：${out.error}）`);
  }

  // 绑定的 id 没被选中：格式合法但集合不认，必须是 hypothesis-mismatch，不是 unavailable。
  const explicit = summary({ selection: 'explicit', selectedId: HID('b'), candidates: [candidate(HID('a'), 1), candidate(HID('b'), 1, { source: 'refit' })] });
  const vhExplicit = { ...base, fitStats: { partAccurate: { hypotheses: explicit } } };
  for (const requestedId of [HID('a'), HID('c')]) {
    const out = verifyScaffoldHypothesesApplied({ diag: diagOf(vhExplicit), planInfo, requestedId });
    assert.equal(out.ok, false, `requestedId=${requestedId} 必须拒绝`);
    assert.equal(out.code, 'hypothesis-mismatch', `requestedId=${requestedId} 的原因码应为 hypothesis-mismatch（实际 ${out.code}）`);
    assert.match(out.error, /没有被选中/);
  }
  const hit = verifyScaffoldHypothesesApplied({ diag: diagOf(vhExplicit), planInfo, requestedId: HID('b') });
  assert.equal(hit.ok, true, `绑定的候选就是选中的那套时必须通过（${hit.error}）`);

  const ok = verifyScaffoldHypothesesApplied({ diag: diagOf(base), planInfo });
  assert.equal(ok.ok, true, `同一份模型应当通过核对（${ok.error}）`);
  assert.equal(ok.stats, base.fitStats.partAccurate.hypotheses, '回包直接给诊断记录的那份 summary 对象');
});

// ─────────── 5) 多候选的对称性审计覆盖（A 的 symmetry gate 不得因缺证据而静默失效）───────────

test('multiHypothesis 下每个候选 attempt（旧非 sharp / 赢家 / refit）都带同一批 symmetryViews 的 builtSilhouettes', async () => {
  const catalog = {
    parts: mergeCatalogParts(
      JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
      JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
    ),
    colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
  };
  const photoSet = JSON.parse(fs.readFileSync(path.join(ROOT, PHOTOS), 'utf8'));
  const dims = { xStuds: 8, zStuds: 8, yPlates: 29 };
  const run = async (extra) => (await diagnosePhotoOnly({
    catalog, photoSet, photoDir: path.join(ROOT, DIR), baseWidth: 8, dims,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims, dimsBase: 'auto', ...extra },
  })).diag.visualHull;

  const plain = await run({});
  const multi = await run({ multiHypothesis: true });
  assert.equal(multi.enabled, true, `cottage 夹具应真的跑出 Visual Hull（${multi.reason}）`);

  const fitted = multi.carveAttempts.filter((a) => a.span);
  assert.ok(fitted.length >= 2, `本次应至少有两档拟合候选（实际 ${fitted.length}）`);
  for (const attempt of fitted) {
    const audit = attempt.builtSilhouettes;
    assert.ok(audit && Array.isArray(audit.views) && audit.views.length > 0,
      `候选 order=${attempt.order} 缺 builtSilhouettes：A 的对称性闸门会因为「没有证据」而静默失效`);
  }
  // 同一批 symmetryViews：逐档看到的是同一组照片 id（否则跨档比较的就是不同证据）。
  const idsOf = (audit) => audit.views.map((v) => v.photoId).join(',');
  const reference = idsOf(fitted[0].builtSilhouettes);
  for (const attempt of fitted) {
    assert.equal(idsOf(attempt.builtSilhouettes), reference, `order=${attempt.order} 的对称性审计不是同一批视角`);
  }
  // 原始赢家与 refit（追加在旧 attempts 之后的档）也要覆盖。
  assert.ok(multi.carveAttempts[multi.selectedAttempt].builtSilhouettes, '原始赢家必须带 builtSilhouettes');
  const appended = multi.carveAttempts.slice(plain.carveAttempts.length);
  assert.ok(appended.length > 0, '多假设应真的追加了额外拟合候选');
  for (const attempt of appended) {
    assert.ok(attempt.builtSilhouettes, `refit order=${attempt.order} 必须带 builtSilhouettes`);
  }

  // 未启用模式逐字不变：旧的非 sharp 档仍然没有这一项，赢家与零件也一模一样。
  const winnersPlain = plain.carveAttempts.filter((a) => a.builtSilhouettes).map((a) => a.order);
  const winnersMulti = multi.carveAttempts.filter((a) => a.builtSilhouettes).map((a) => a.order);
  assert.ok(winnersMulti.length > winnersPlain.length, '启用多假设才应扩大对称性审计覆盖');
  assert.equal(plain.selectedAttempt, multi.selectedAttempt, '补齐审计字段不得改变旧赢家');
  assert.equal(JSON.stringify(plain.parts), JSON.stringify(multi.parts), '补齐审计字段不得改变成品零件');
  const strip = (a) => { const { builtSilhouettes: _s, ...rest } = a; return rest; };
  assert.equal(
    JSON.stringify(plain.carveAttempts.map(strip)),
    JSON.stringify(multi.carveAttempts.slice(0, plain.carveAttempts.length).map(strip)),
    '除新增的 builtSilhouettes 外，旧 attempts 的模型/分数/验证必须逐字不变',
  );
});

// ─────────── 6) 启用：A/B 未落地则明确失败，落地后回包必须自洽 ───────────

test('multiHypothesis 启用时要么明确失败不写盘，要么回包自洽的多假设记录', async () => {
  const out = path.join(TMP, 'hypothesis.mjs');
  const res = await callTool({ ...BASE, outPath: out });
  assert.equal(res.rpcError, null, '类型正确的输入不得走 JSON-RPC 错误');
  if (!HYPOTHESIS_READY) {
    assert.equal(res.sc?.ok, false, 'A/B 未落地时不得报成功（不编造支持）');
    assert.equal(res.sc?.code, 'hypothesis-unavailable', `A/B 未落地必须明确 hypothesis-unavailable（${res.sc?.code} ${res.sc?.error}）`);
    assert.match(String(res.sc?.error ?? ''), /多假设/, '错误文本必须说明是多假设相关原因');
    assert.equal(fs.existsSync(out), false, '不可用时不得写盘（不拿模板骨架冒充成功）');
    assert.equal(res.images.length, 0, '不可用时不得回图');
    return;
  }
  assert.equal(res.sc?.ok, true, `A/B 已落地时本次合法请求应成功（${res.sc?.code} ${res.sc?.error}）`);
  assert.ok(fs.statSync(out).size > 0, '成功时必须真的写出脚手架');
  const pa = res.sc.partAccurate ?? {};
  assert.equal(pa.enabled, true);
  assert.equal('observationPriors' in pa, false, '多假设不得伪装成 observationPriors');
  const hyp = pa.hypotheses;
  assert.ok(hyp && typeof hyp === 'object', '成功时必须回包 partAccurate.hypotheses');
  // 公开记录只允许 id/来源/件数/分数与逐视角分项：原始像素、掩膜、预缆图一律不得外泄。
  assert.equal(JSON.stringify(hyp).includes('data:'), false, 'JSON 里不得夹带图片数据');
  assert.match(hyp.baselineId, /^[a-f0-9]{64}$/, 'baselineId 必须是 64 位小写十六进制');
  assert.match(hyp.selectedId, /^[a-f0-9]{64}$/, 'selectedId 必须是 64 位小写十六进制');
  assert.ok(['baseline', 'auto', 'explicit'].includes(hyp.selection), `selection 只能是 baseline/auto/explicit（实际 ${hyp.selection}）`);
  assert.ok(Array.isArray(hyp.candidates) && hyp.candidates.length >= 1 && hyp.candidates.length <= 3,
    'candidates 必须保留 1 至 3 套（含基线）');
  assert.ok(hyp.candidates.some((c) => c.id === hyp.baselineId), '基线必须留在候选里');
  assert.ok(hyp.candidates.some((c) => c.id === hyp.selectedId), '选中的 id 必须在候选里');
  const selected = hyp.candidates.find((c) => c.id === hyp.selectedId);
  assert.equal(selected.parts, res.sc.visualHull.parts, '候选件数必须与回包的成品件数一致');
  // 生成脚本必须逐件重建被选中的那份成品（不是模板骨架）。
  const bytes = fs.readFileSync(out, 'utf8');
  const vhParts = JSON.parse(/^const VISUAL_HULL_PARTS = (\[.*?\]);$/ms.exec(bytes)?.[1] ?? 'null');
  assert.ok(Array.isArray(vhParts) && vhParts.length === res.sc.visualHull.parts,
    '生成脚本里的 VISUAL_HULL_PARTS 必须是被选中的成品（件数一致）');
  // 私有像素绝不进 JSON：没有显式 hypothesisImages 时不得回图。
  assert.equal(res.images.length, 0, '没要求对照图时不得回图');
  assert.equal(Object.keys(res.sc ?? {}).includes('_mcpImages'), false, '_mcpImages 必须被回包剥离，不得出现在 JSON 里');
  assert.equal(JSON.stringify(res.sc).length < 20000, true, '回包 JSON 不得夹带像素/大图');

  // 显式 hypothesisImages:true：有可见差异时最多一张对照图，无差异（preview=null）就不回图。
  const withImage = await callTool({ ...BASE, hypothesisImages: true, outPath: out });
  assert.equal(withImage.rpcError, null, 'hypothesisImages:true 不得走 JSON-RPC 错误');
  assert.equal(withImage.sc?.ok, true, `hypothesisImages:true 也必须成功（${withImage.sc?.code} ${withImage.sc?.error}）`);
  assert.ok(withImage.images.length <= 1, `对照图最多一张（实际 ${withImage.images.length}）`);
  assert.equal(JSON.stringify(withImage.sc).length < 20000, true, '对照图只能走 MCP 图片内容，不得进 JSON');
  if (withImage.images.length === 1) {
    const [image] = withImage.images;
    assert.ok(['image/png', 'image/jpeg'].includes(image.mimeType), `对照图必须是 PNG/JPEG（实际 ${image.mimeType}）`);
    assert.match(image.data, /^[A-Za-z0-9+/=]+$/, '对照图必须是 base64');
    if (!fs.existsSync(SHEET_MODULE)) throw new Error('没有渲染模块却回了对照图（伪造图片）');
  }
});
