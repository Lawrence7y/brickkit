// Phase 17-C —— MCP `scaffold_generate(localSearch:true)` 走逐区域局部试拼的独立回归。
//
// 契约（只测与接口有关的行为，不假设一定有增益）：
//   · `tools/list` 声明 `localSearch` 为 boolean；`photosPath/dir/outPath` 仍是必填。
//   · localSearch 只接受 photo_choices 出题时的合法 dims + local-surfaces v2；
//     缺清单、普通 v2、缺 partAccurate、BOM、l4、noVisualHull、缺 dims、空 evidence、
//     重复 id 一律 `structuredContent.ok=false` + `code:'obs-local-search-invalid'`，
//     且**写盘之前**拒绝，绝不创建或覆盖 outPath。
//   · 合法输入回包 `partAccurate.observationPriors.search`（attempted/accepted/examined/regions），
//     `surfaceHintHits` 只按实际采纳区域汇总，`applied === accepted>0`，
//     记录保留 `enabled/scope/attemptedSurfaceHintHits/surfaceHintHits/warnings`。
//   · 生成的脚手架可执行，件数与回包拟合件数一致且通过物理校验。
//   · 未开启 localSearch 时既有回包不变（不新增 `search`）。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { createMcpServer } from '../src/mcp/server.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PHOTOS = 'bench/fixtures/cottage.bench.photos.json';
const DIR = 'bench/fixtures/cottage-photos';
const DIMS = '8x8x29'; // 出题与 scaffold_generate 必须沿用同一份
const PHOTO_IDS = JSON.parse(fs.readFileSync(path.join(ROOT, PHOTOS), 'utf8')).photos.map((p) => p.id);
const REAL_PHOTO = PHOTO_IDS[0];

const TMP_ROOT = path.join(ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, 'mcp-local-search-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const SERVER = createMcpServer({ rootDir: ROOT }); // 一个实例：目录只读一次
const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
async function callTool(name, args) {
  const res = await request('tools/call', { name, arguments: args });
  return { rpcError: res.error ?? null, sc: res.result?.structuredContent ?? null };
}
const photoBase = { photosPath: PHOTOS, dir: DIR, dims: DIMS, includeImages: false };

/** 一条合法的 local-surfaces v2 观察（photo_choices 的答案形态：只有 id/kind/confidence/region/evidence）。 */
const BASE_SURFACE = {
  id: 'S1', kind: 'round', confidence: 0.7,
  region: { x: [0, 1], y: 5, z: [0, 1] }, evidence: [REAL_PHOTO],
};
function localObservations({ surfaces = [BASE_SURFACE], omitScope = false } = {}) {
  const observations = {
    format: 'brickbuild-observations', version: '2.0',
    photos: [{ id: REAL_PHOTO }], surfaces,
  };
  if (!omitScope) observations.scope = 'local-surfaces';
  return observations;
}

const SENTINEL = '// sentinel: 被拒请求不得写或覆盖 outPath\n';
const sentinelOut = (name) => { const p = path.join(TMP, name); fs.writeFileSync(p, SENTINEL, 'utf8'); return p; };
const assertUntouched = (p, label) =>
  assert.equal(fs.readFileSync(p, 'utf8'), SENTINEL, `${label}：不得写或覆盖 outPath`);

function assertLocalSearchRejected(res, { label, match = null }) {
  const detail = JSON.stringify({ code: res.sc?.code, error: res.sc?.error });
  assert.equal(res.rpcError, null, `${label}：类型正确的输入不得走 JSON-RPC 错误（${JSON.stringify(res.rpcError)}）`);
  assert.equal(res.sc?.ok, false, `${label}：必须报告失败（${detail}）`);
  assert.equal(res.sc?.code, 'obs-local-search-invalid', `${label}：原因码应为 obs-local-search-invalid（${detail}）`);
  assert.equal(res.sc?.file, undefined, `${label}：失败回包不得带产物路径`);
  if (match) assert.match(String(res.sc?.error ?? ''), match, `${label}：错误文本应说明原因（${detail}）`);
}

/** 走一遍真实 photo_choices：出题 → 每题选第一个具名选项 → 内联 local-surfaces 清单。 */
async function submitPhotoChoices(maxTasks = 2) {
  const quiz = (await callTool('photo_choices', { ...photoBase, maxTasks })).sc;
  assert.equal(quiz?.ok, true, `photo_choices 出题失败：${quiz?.error}`);
  assert.ok(Array.isArray(quiz.tasks) && quiz.tasks.length >= 1 && quiz.tasks.length <= maxTasks);
  const answers = quiz.tasks.map((task) => ({
    taskId: task.taskId,
    optionId: (task.options.find((o) => o.kind) ?? task.options[0]).id,
  }));
  const submission = (await callTool('photo_choices', { ...photoBase, maxTasks, setId: quiz.setId, answers })).sc;
  assert.equal(submission?.ok, true, `photo_choices 提交失败：${submission?.error}`);
  assert.ok(submission.observations, '提交必须生成局部清单（全部选 ? 的场景本用例不构造）');
  assert.equal(submission.observations.scope, 'local-surfaces');
  return submission.observations;
}

// ───────────────────────── 1) tools/list 声明 ─────────────────────────

test('MCP scaffold_generate 在 tools/list 声明 localSearch 布尔开关，必填参数不变', async () => {
  const res = await request('tools/list');
  const tool = res.result.tools.find((t) => t.name === 'scaffold_generate');
  assert.ok(tool, 'tools/list 必须包含 scaffold_generate');
  assert.equal(tool.inputSchema.properties?.localSearch?.type, 'boolean',
    'localSearch 必须声明为 boolean，否则 localSearch:true 会在 JSON-RPC 类型校验被拒');
  assert.deepEqual(tool.inputSchema.required, ['photosPath', 'dir', 'outPath']);
});

// ───────────── 2) 不支持的组合：写盘前具名拒绝 ─────────────

test('localSearch 不支持的组合在写盘前返回 obs-local-search-invalid 且不覆盖已有文件', async () => {
  const cases = [
    { label: '少清单（无 observations）', extra: { partAccurate: true, localSearch: true }, match: /observations|清单/i },
    { label: '普通 v2（无 local-surfaces scope）', extra: { partAccurate: true, localSearch: true, observations: localObservations({ omitScope: true }) }, match: /local-surfaces/i },
    { label: '缺 partAccurate', extra: { localSearch: true, observations: localObservations() }, match: /partAccurate/i },
    { label: '与 BOM 组合', extra: { partAccurate: true, localSearch: true, observations: localObservations(), bom: { '3001': 10 } }, match: /BOM/i },
    { label: '与 noVisualHull 组合', extra: { partAccurate: true, localSearch: true, observations: localObservations(), noVisualHull: true }, match: /noVisualHull/i },
    { label: '与 l4 组合', extra: { partAccurate: true, localSearch: true, observations: localObservations(), l4: true }, match: /l4/i },
    { label: '缺 dims', extra: { partAccurate: true, localSearch: true, observations: localObservations() }, withDims: false, match: /dims/i },
    { label: '空 evidence', extra: { partAccurate: true, localSearch: true, observations: localObservations({ surfaces: [{ ...BASE_SURFACE, evidence: [] }] }) }, match: /evidence/i },
    { label: '重复 id', extra: { partAccurate: true, localSearch: true, observations: localObservations({ surfaces: [{ ...BASE_SURFACE }, { ...BASE_SURFACE }] }) }, match: /id|唯一|unique/i },
  ];
  for (const [index, { label, extra, withDims = true, match }] of cases.entries()) {
    const out = sentinelOut(`reject-${index}.mjs`);
    const args = { photosPath: PHOTOS, dir: DIR, outPath: out, ...(withDims ? { dims: DIMS } : {}), ...extra };
    const res = await callTool('scaffold_generate', args);
    assertLocalSearchRejected(res, { label, match });
    assertUntouched(out, label);
  }

  // 被拒请求连 outPath 都不该创建（不是靠覆盖前再回滚）。
  const never = path.join(TMP, 'never-written.mjs');
  const res = await callTool('scaffold_generate', {
    photosPath: PHOTOS, dir: DIR, dims: DIMS, outPath: never,
    partAccurate: true, localSearch: true, observations: localObservations(), noVisualHull: true,
  });
  assertLocalSearchRejected(res, { label: '不兼容模式' });
  assert.equal(fs.existsSync(never), false, '被拒请求不得创建 outPath');
});

// ───────────────── 3) 合法 localSearch：逐区试拼 + 可执行脚手架 ─────────────────

test('真实 photo_choices 提交的局部清单走 localSearch，逐区如实回包并可执行', async () => {
  const observations = await submitPhotoChoices(2);
  assert.ok(observations.surfaces.length >= 1 && observations.surfaces.length <= 2, '局部清单必须是有界的');

  const out = path.join(TMP, 'local-search.mjs');
  const gen = await callTool('scaffold_generate', {
    photosPath: PHOTOS, dir: DIR, outPath: out, dims: DIMS,
    partAccurate: true, localSearch: true, observations,
  });
  assert.equal(gen.rpcError, null);
  assert.equal(gen.sc?.ok, true, `localSearch 合法请求失败：${gen.sc?.error}`);
  assert.ok(fs.statSync(out).size > 0, '脚手架脚本必须真的写出来');

  const op = gen.sc.partAccurate?.observationPriors;
  assert.ok(op, 'localSearch 必须回包 partAccurate.observationPriors');
  assert.equal(op.enabled, true);
  assert.equal(op.scope, 'local-surfaces');
  assert.ok(Array.isArray(op.warnings), 'warnings 必须保留');
  assert.ok(op.attemptedSurfaceHintHits && typeof op.attemptedSurfaceHintHits === 'object');
  assert.ok(op.surfaceHintHits && typeof op.surfaceHintHits === 'object');

  const search = op.search;
  assert.ok(search && typeof search === 'object', 'localSearch 必须回包 observationPriors.search');
  const { attempted, accepted, examined, regions } = search;
  assert.ok(Number.isInteger(attempted) && Number.isInteger(accepted));
  assert.ok(Number.isInteger(examined) && examined >= 0 && examined <= 64, 'examined 必须受全局上限 64 约束');
  assert.ok(Array.isArray(regions));
  assert.equal(attempted, observations.surfaces.length, 'attempted 必须覆盖原始 surfaces');
  assert.equal(attempted, regions.length);
  assert.equal(accepted, regions.filter((r) => r.applied).length);
  assert.equal(examined, regions.reduce((sum, r) => sum + r.examined, 0), '全局 examined 是逐区 examined 之和');
  assert.deepEqual(regions.map((r) => r.id), observations.surfaces.map((s) => s.id), 'search 与原始 surfaces 顺序一致');

  const allowedNoApply = new Set(['no-hit', 'already-matched', 'no-safe-candidate', 'unsupported', 'budget', 'protected', 'ambiguous', 'low-confidence', 'invalid', 'baseline-unsafe']);
  for (const region of regions) {
    assert.ok(Number.isInteger(region.examined) && region.examined >= 0);
    assert.ok(Number.isInteger(region.hits) && region.hits >= 0, 'hits 是基线可见表面格命中数');
    assert.ok(Array.isArray(region.removedIds) && Array.isArray(region.addedIds));
    assert.equal(typeof region.reason, 'string');
    if (region.applied) assert.equal(region.reason, 'accepted', '成功区域 reason 必须为 accepted');
    else {
      assert.notEqual(region.reason, 'accepted');
      assert.ok(allowedNoApply.has(region.reason), `非采纳区域须给稳定原因（实际 ${region.reason}）`);
    }
    assert.equal(region.applied, region.removedIds.length > 0 && region.addedIds.length > 0,
      'applied 必须真的对应一次拆合');
  }
  // 首版明确不支持斜面：它不可能被采纳，必须诚实返回原因而不是假装成功。
  for (const [i, surface] of observations.surfaces.entries()) {
    if (surface.kind === 'slope') assert.equal(regions[i].applied, false, '不支持的斜面不得被采纳');
  }

  // applied 与采纳命中按“实际采纳区域”汇总，均以 search 为准。
  assert.equal(op.applied, accepted > 0, 'applied 等价于 accepted>0');
  const expectedHits = {};
  for (const region of regions.filter((r) => r.applied)) expectedHits[region.kind] = (expectedHits[region.kind] ?? 0) + region.hits;
  const actualHits = {};
  for (const [kind, n] of Object.entries(op.surfaceHintHits)) if (n) actualHits[kind] = n;
  assert.deepEqual(actualHits, expectedHits, 'surfaceHintHits 只能按实际采纳区域汇总');
  assert.equal(gen.sc.observations?.version, 2, '既有 observations 回包段必须保留');

  // 运行生成的脚手架，核对件数与物理校验（不假设一定有增益）。
  const modelFile = path.join(TMP, 'local-search.brick.json');
  const stdout = execFileSync(process.execPath, [out, '--out', modelFile], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  const run = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(run.ok, true, `生成的脚手架执行失败：${JSON.stringify(run)}`);
  const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
  assert.equal(model.parts.length, gen.sc.visualHull.parts, '脚手架件数必须等于回包拟合件数');
  assert.equal(run.parts, model.parts.length);
  const report = validate(model, CATALOG, { seamAudit: true, motionAudit: true });
  assert.equal(report.ok, true, `物理校验失败：${JSON.stringify(report.errors)}`);
  assert.equal(report.errors.length, 0);
  assert.equal(report.stats.connectedComponents, 1, '产物必须是单一连通刚体');
});

// ───────────────── 4) 未开启 localSearch：既有回包不变 ─────────────────

test('未开启 localSearch 时既有批量先验回包不变，不新增 search', async () => {
  const observations = await submitPhotoChoices(2);
  const out = path.join(TMP, 'legacy.mjs');
  const res = await callTool('scaffold_generate', {
    photosPath: PHOTOS, dir: DIR, outPath: out, dims: DIMS, partAccurate: true, observations,
  });
  assert.equal(res.rpcError, null);
  assert.equal(res.sc?.ok, true, `既有批量先验路径失败：${res.sc?.error}`);
  const op = res.sc.partAccurate?.observationPriors;
  assert.ok(op, '既有路径仍应回包 observationPriors');
  assert.equal(op.enabled, true);
  assert.equal('search' in op, false, '未开启 localSearch 时不得新增 search');
  assert.ok(Array.isArray(op.warnings));
  assert.ok(fs.existsSync(out), '既有路径仍应写出脚手架');
});
