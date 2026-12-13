// Phase 17-D —— MCP `scaffold_generate(expandToParts:true)` 的参数接入与集成回归（分工 C）。
//
// 契约（只测与参数接入有关的行为，不假设一定有增益）：
//   · `tools/list` 在 scaffold_generate 声明 `expandToParts` 为 boolean，必填参数不变；
//   · `expandToParts:true` 而 `localSearch !== true` → `ok:false` + `code:'obs-local-search-invalid'`，
//     且在**写盘之前**拒绝（不创建、不覆盖 outPath）；其余先决条件仍由既有 localSearch 门禁负责
//     （缺 observations / 缺 partAccurate / 缺 dims 等一律沿用同一个原因码）；
//   · 未提供或 `false` 时与 17-C 逐字同行为同回包：逐区记录不多出 `expansion`，命中与原因逐字段相同；
//   · `expandToParts:true` 时，一条「区域框只盖住普通件一部分」的提示在逐区记录里多出
//     `expansion:{extraCells, sourceIds, visual}`：`extraCells` 是按 XZ 占地格数（不是体素片数）、
//     `sourceIds` 只含**被该提示直接命中**的原件 id，不沿邻接件连锁扩张；原有字段一个不少。
//     `visual` 为 null 或是可序列化的打分对象（`supported/reason/views/score`）。
//
// 关于夹具来源（诚实声明）：候选砖取自**本次未提示基线自身的零件**，不是真值模型、不是套装名。
// 目的只是让「原框盖不全件」这条通路真的有东西可扩；它不构成任何准确率证据。
// 本包不要求最终采纳（`accepted`），只要求扩区诊断如实、物理/契约不被放宽。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMcpServer } from '../src/mcp/server.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { searchLocalSurfaces } from '../src/core/convert/choices/local-search.js';
import { partBoxes } from '../src/core/collision/boxes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PHOTOS = 'bench/fixtures/cottage.bench.photos.json';
const DIR = 'bench/fixtures/cottage-photos';
const DIMS = '8x8x29'; // 出题、基线、scaffold_generate 必须是同一份
const DIMS_OBJ = { xStuds: 8, zStuds: 8, yPlates: 29 };
const PHOTO_SET = JSON.parse(fs.readFileSync(path.join(ROOT, PHOTOS), 'utf8'));
const REAL_PHOTO = PHOTO_SET.photos[0].id;

const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

const TMP_ROOT = path.join(ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, 'mcp-expansion-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const SERVER = createMcpServer({ rootDir: ROOT });
const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
async function callTool(name, args) {
  const res = await request('tools/call', { name, arguments: args });
  return { rpcError: res.error ?? null, sc: res.result?.structuredContent ?? null };
}

// ───────────────────────── 基线：未提示的 8x8x29 拟合产物（只读） ─────────────────────────

/** 单格轴写标量（`[a,a]` 会被 schema 的 min<max 判非法），多格轴写闭区间上界。 */
const axis = (lo, hi) => (hi - lo === 1 ? lo : [lo, hi - 1]);

function boxOf(part) {
  const box = { x0: Infinity, x1: 0, y0: Infinity, y1: 0, z0: Infinity, z1: 0 };
  for (const b of partBoxes(part, CATALOG.parts[part.part])) {
    box.x0 = Math.min(box.x0, b.x0); box.x1 = Math.max(box.x1, b.x1);
    box.y0 = Math.min(box.y0, b.y0); box.y1 = Math.max(box.y1, b.y1);
    box.z0 = Math.min(box.z0, b.z0); box.z1 = Math.max(box.z1, b.z1);
  }
  return box;
}

/** 一枚「普通件」：无挂载/侧装/活动语义，落位就是自身位置（与搜索器的锁定口径同向）。 */
function plainPart(part) {
  const def = CATALOG.parts[part.part];
  if (!def || !['brick', 'plate', 'round', 'tile'].includes(def.kind)) return false;
  if (part.mount || part.snap || part.up !== undefined || part.snot || (part.status && part.status !== 'inferred')) return false;
  if (!part.at.every(Number.isInteger) || (part.rot ?? 0) % 90 !== 0) return false;
  return !(Array.isArray(part.rootAt) && part.rootAt.some((v, i) => v !== part.at[i]));
}

/** 有支撑：坐在网格底面（y0=0）或正下方确有其它件托住它的整块占地。 */
function supported(part, parts) {
  const box = boxOf(part);
  if (box.y0 === 0) return true;
  return parts.some((other) => {
    if (other === part) return false;
    const o = boxOf(other);
    return Math.abs(o.y1 - box.y0) < 1e-9 && o.x0 < box.x1 && o.x1 > box.x0 && o.z0 < box.z1 && o.z1 > box.z0;
  });
}

let baselineCache = null;
function baseline() {
  baselineCache ??= diagnosePhotoOnly({
    catalog: CATALOG,
    photoSet: PHOTO_SET,
    photoDir: path.join(ROOT, DIR),
    baseWidth: 8,
    baseDepth: null,
    baseHeight: null,
    aspectXY: null,
    dims: DIMS_OBJ,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: DIMS_OBJ, dimsBase: 'auto' },
  }).then((r) => {
    const vh = r.diag?.visualHull;
    assert.equal(vh?.enabled, true, `未提示基线没有启用 Visual Hull：${vh?.reason}`);
    assert.ok(vh.model && Array.isArray(vh.model.parts) && vh.model.parts.length, '未提示基线必须产出零件');
    return vh;
  });
  return baselineCache;
}

/**
 * 找一条「原框只盖住普通件一部分」的提示：1×3~4 直砖、有支撑、普通件，
 * region 沿长轴缩掉尾部 1 格、kind:round。
 *
 * 判定条件直接用 17-C 的搜索器（`expandToParts` 缺省，即旧路径）验证：区域有真实命中、
 * 但一件都不动、原因是 `no-safe-candidate`（存在提示件但不整体落在原框里，旧路径无从拆合）。
 * 这正是本包新增扩展要覆盖的形态；命中数与原因由基线自身决定，不写死。
 */
function partialCoverProbe(model, grid) {
  const parts = model.parts;
  for (const part of parts) {
    if (!plainPart(part)) continue;
    const def = CATALOG.parts[part.part];
    if (def.kind !== 'brick') continue;
    const [sx, sz] = def.size;
    const [w, d] = (part.rot ?? 0) % 180 ? [sz, sx] : [sx, sz];
    const long = Math.max(w, d), short = Math.min(w, d);
    if (short !== 1 || long < 3 || long > 4) continue;
    if (!supported(part, parts)) continue;
    const box = boxOf(part);
    const alongX = w >= d;
    const region = {
      x: alongX ? axis(box.x0, box.x1 - 1) : axis(box.x0, box.x1),
      y: axis(box.y0, box.y1),
      z: alongX ? axis(box.z0, box.z1) : axis(box.z0, box.z1 - 1),
    };
    const surface = { id: 'S1', kind: 'round', confidence: 0.8, region, evidence: [REAL_PHOTO] };
    const { search } = searchLocalSurfaces({ model, catalog: CATALOG, grid,
      observations: localObservations([surface]) });
    const row = search.regions[0];
    if (row.hits > 0 && !row.applied && row.reason === 'no-safe-candidate') {
      // 原框直接命中的原件（只有这一枚：区域是按它的占地截出来的）。
      return { part, surface, hits: row.hits, directlyHit: [part.id] };
    }
  }
  return null;
}

const localObservations = (surfaces) => ({
  format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces',
  photos: [{ id: REAL_PHOTO }], surfaces,
});

let probeCache = null;
async function getProbe() {
  if (probeCache) return probeCache;
  const { model, grid } = await baseline();
  probeCache = partialCoverProbe(model, grid);
  assert.ok(probeCache, '8x8x29 基线里应有一枚「原框盖不全」的 1×3~4 直砖，否则扩区通路没有端到端覆盖');
  return probeCache;
}

const SENTINEL = '// sentinel: 被拒请求不得写或覆盖 outPath\n';
const sentinelOut = (name) => { const p = path.join(TMP, name); fs.writeFileSync(p, SENTINEL, 'utf8'); return p; };
const assertUntouched = (p, label) => assert.equal(fs.readFileSync(p, 'utf8'), SENTINEL, `${label}：不得写或覆盖 outPath`);

// ───────────────────────── 1) tools/list 声明 ─────────────────────────

test('tools/list 在 scaffold_generate 声明 expandToParts 布尔开关，必填参数不变', async () => {
  const res = await request('tools/list');
  const tool = res.result.tools.find((t) => t.name === 'scaffold_generate');
  assert.ok(tool, 'tools/list 必须包含 scaffold_generate');
  assert.equal(tool.inputSchema.properties?.expandToParts?.type, 'boolean',
    'expandToParts 必须声明为 boolean，否则 expandToParts:true 会在 JSON-RPC 类型校验被拒');
  assert.equal(tool.inputSchema.properties?.localSearch?.type, 'boolean', 'localSearch 的声明不得改动');
  assert.deepEqual(tool.inputSchema.required, ['photosPath', 'dir', 'outPath'], '必填参数不得改动');

  // 非布尔值在 JSON-RPC 层就直接拒，不能一路带到求解里。
  const bad = await request('tools/call', { name: 'scaffold_generate', arguments: {
    photosPath: PHOTOS, dir: DIR, outPath: path.join(TMP, 'bad-type.mjs'), expandToParts: 'yes' } });
  assert.equal(bad.error?.code, -32602, 'expandToParts 非布尔值必须是 -32602 参数校验失败');
  assert.equal(fs.existsSync(path.join(TMP, 'bad-type.mjs')), false, '类型错误不得写盘');
});

// ───────────── 2) 不支持的组合：写盘前具名拒绝 ─────────────

test('expandToParts 没有 localSearch 时在写盘前返回 obs-local-search-invalid 且不写盘', async () => {
  const cases = [
    { label: '仅 expandToParts', extra: { expandToParts: true } },
    { label: 'expandToParts + partAccurate（仍无 localSearch）', extra: { expandToParts: true, partAccurate: true } },
    { label: 'expandToParts + localSearch:false', extra: { expandToParts: true, localSearch: false, partAccurate: true } },
    { label: 'expandToParts + observations 但无 localSearch', extra: { expandToParts: true, partAccurate: true, observations: { format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces', photos: [{ id: REAL_PHOTO }], surfaces: [{ id: 'S1', kind: 'round', confidence: 0.8, region: { x: [0, 1], y: 5, z: [0, 1] }, evidence: [REAL_PHOTO] }] } } },
  ];
  for (const [index, { label, extra }] of cases.entries()) {
    const out = sentinelOut(`reject-${index}.mjs`);
    const res = await callTool('scaffold_generate', { photosPath: PHOTOS, dir: DIR, outPath: out, dims: DIMS, ...extra });
    const detail = JSON.stringify({ code: res.sc?.code, error: res.sc?.error });
    assert.equal(res.rpcError, null, `${label}：类型正确的输入不得走 JSON-RPC 错误（${JSON.stringify(res.rpcError)}）`);
    assert.equal(res.sc?.ok, false, `${label}：必须报告失败（${detail}）`);
    assert.equal(res.sc?.code, 'obs-local-search-invalid', `${label}：原因码应为 obs-local-search-invalid（${detail}）`);
    assert.match(String(res.sc?.error ?? ''), /expandToParts/, `${label}：错误文本应点名 expandToParts（${detail}）`);
    assertUntouched(out, label);
  }
  const never = path.join(TMP, 'never-written-expansion.mjs');
  const res = await callTool('scaffold_generate', { photosPath: PHOTOS, dir: DIR, dims: DIMS, outPath: never, expandToParts: true });
  assert.equal(res.sc?.code, 'obs-local-search-invalid');
  assert.equal(fs.existsSync(never), false, '被拒请求不得创建 outPath');
});

test('expandToParts:true 不绕过既有 localSearch 先决条件（同样原因码、同样不写盘）', async () => {
  const pristine = { format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces', photos: [{ id: REAL_PHOTO }], surfaces: [{ id: 'S1', kind: 'round', confidence: 0.8, region: { x: [0, 1], y: 5, z: [0, 1] }, evidence: [REAL_PHOTO] }] };
  const cases = [
    { label: '缺 observations', extra: { partAccurate: true, localSearch: true, expandToParts: true }, match: /observations|清单/i },
    { label: '缺 partAccurate', extra: { localSearch: true, expandToParts: true, observations: pristine }, match: /partAccurate/i },
    { label: '与 BOM 组合', extra: { partAccurate: true, localSearch: true, expandToParts: true, observations: pristine, bom: { '3001': 10 } }, match: /BOM/i },
    { label: '缺 dims', extra: { partAccurate: true, localSearch: true, expandToParts: true, observations: pristine }, withDims: false, match: /dims/i },
  ];
  for (const [index, { label, extra, withDims = true, match }] of cases.entries()) {
    const out = sentinelOut(`prereq-${index}.mjs`);
    const args = { photosPath: PHOTOS, dir: DIR, outPath: out, ...(withDims ? { dims: DIMS } : {}), ...extra };
    const res = await callTool('scaffold_generate', args);
    assert.equal(res.rpcError, null, `${label}：不得走 JSON-RPC 错误`);
    assert.equal(res.sc?.ok, false, `${label}：必须报告失败`);
    assert.equal(res.sc?.code, 'obs-local-search-invalid', `${label}：先决条件复用既有原因码`);
    assert.match(String(res.sc?.error ?? ''), match, `${label}：错误文本应说明原因`);
    assertUntouched(out, label);
  }
});

// ───── 3) 默认 / false 兼容 + 4) 一次真传递（扩区诊断带 extraCells 与源 id） ─────

test('expandToParts 未提供或 false 保持 17-C 回包；true 时逐区多出真实扩区诊断', async () => {
  const { surface, hits, directlyHit } = await getProbe();
  const observations = localObservations([surface]);

  const run = async (name, extra) => {
    const out = path.join(TMP, name);
    const res = await callTool('scaffold_generate', {
      photosPath: PHOTOS, dir: DIR, outPath: out, dims: DIMS,
      partAccurate: true, localSearch: true, observations, ...extra,
    });
    assert.equal(res.rpcError, null, `${name}：不得走 JSON-RPC 错误`);
    assert.equal(res.sc?.ok, true, `${name}：合法请求失败（${res.sc?.code} ${res.sc?.error}）`);
    assert.ok(fs.existsSync(out) && fs.statSync(out).size > 0, `${name}：脚手架必须真的写出来`);
    return { search: res.sc.partAccurate.observationPriors.search, sc: res.sc, out };
  };

  const legacy = await run('expansion-default.mjs', {});
  const off = await run('expansion-off.mjs', { expandToParts: false });
  const on = await run('expansion-on.mjs', { expandToParts: true });

  const rowOf = (search, label) => {
    assert.ok(search && Array.isArray(search.regions), `${label}：必须回包逐区搜索记录`);
    assert.equal(search.attempted, 1, `${label}：attempted 须等于原始 surfaces 数`);
    assert.equal(search.regions.length, 1);
    assert.equal(search.examined, search.regions.reduce((n, r) => n + r.examined, 0), `${label}：examined 是逐区之和`);
    const [row] = search.regions;
    assert.equal(row.id, surface.id, `${label}：逐区记录必须沿用原始 surface.id`);
    assert.equal(row.kind, surface.kind, `${label}：逐区记录必须沿用原始 kind`);
    // 17-C 的原有字段一个都不能少。
    for (const key of ['id', 'kind', 'applied', 'reason', 'examined', 'hits', 'removedIds', 'addedIds']) {
      assert.ok(Object.hasOwn(row, key), `${label}：逐区记录缺少 17-C 字段 ${key}`);
    }
    assert.equal(row.hits, hits, `${label}：原始命中数不得因开关改变`);
    return row;
  };

  // 未提供与 false 必须逐字段同一件事：一条 `expansion` 都不许出现。
  const legacyRow = rowOf(legacy.search, '默认');
  const offRow = rowOf(off.search, 'false');
  assert.equal(Object.hasOwn(legacyRow, 'expansion'), false, '未提供 expandToParts 时不得多出 expansion');
  assert.equal(Object.hasOwn(offRow, 'expansion'), false, 'expandToParts:false 时不得多出 expansion');
  assert.deepEqual(offRow, legacyRow, '未提供与 false 的回包必须逐字段一致（17-C 行为不变）');
  assert.equal(legacyRow.reason, 'no-safe-candidate',
    `夹具前提失效：原框盖不全时旧路径应给 no-safe-candidate（实际 ${legacyRow.reason}）`);
  assert.equal(legacyRow.applied, false, '旧路径不得凭空接受半框提示');

  // true：真的走到扩区，逐区记录如实带出 extraCells / sourceIds（不能只看开关）。
  const onRow = rowOf(on.search, 'true');
  assert.deepEqual([onRow.id, onRow.kind, onRow.hits], [legacyRow.id, legacyRow.kind, legacyRow.hits],
    '开启扩展后原始 id / kind / 命中数不得改变');
  assert.ok(onRow.expansion, `expandToParts:true 必须给出扩区诊断（实际 reason=${onRow.reason}）`);
  const { extraCells, sourceIds, visual } = onRow.expansion;

  // extraCells 是超出原框的 **XZ 占地格数**：本夹具沿长轴缩掉尾部 1 格，所以必须恰好是 1。
  assert.equal(extraCells, 1, `extraCells 应是超出原框的占地格数（实际 ${extraCells}）`);
  assert.ok(Array.isArray(sourceIds) && sourceIds.length > 0, 'sourceIds 必须列出被直接命中的原件');
  assert.ok(sourceIds.every((id) => typeof id === 'string' && id.length > 0), 'sourceIds 只能是非空字符串');
  assert.deepEqual(sourceIds, directlyHit, 'sourceIds 只能是原框直接命中的原件，不得沿邻接件扩张');
  assert.equal(new Set(sourceIds).size, sourceIds.length, 'sourceIds 不得重复');

  // visual 只有两种合法形态：null，或可序列化的打分对象；不按置信度猜。
  if (visual !== null) {
    assert.equal(typeof visual, 'object', 'visual 必须是 null 或打分对象');
    assert.equal(typeof visual.supported, 'boolean', 'visual.supported 必须是布尔');
    assert.equal(typeof visual.reason, 'string', 'visual.reason 必须是字符串');
    assert.equal(typeof visual.views, 'number', 'visual.views 必须是数字');
    assert.ok(Number.isFinite(visual.score), 'visual.score 必须有限');
    assert.ok(Number.isInteger(onRow.examined) && onRow.examined >= 1, '真正做过照片评分就必须计入 examined');
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(visual)), 'visual 必须可序列化');
    // 被照片证据否掉时原因码必须是本包具名的那个，不能降级成「没候选」。
    if (visual.supported === false) {
      assert.ok(['insufficient-visual-evidence', 'no-safe-candidate'].includes(onRow.reason),
        `照片不支持时原因码应是 insufficient-visual-evidence（实际 ${onRow.reason}）`);
    }
  }
  if (onRow.reason === 'insufficient-visual-evidence') {
    assert.ok(visual && visual.supported === false, '报 insufficient-visual-evidence 时必须保留实测 visual');
    assert.equal(onRow.applied, false, '照片不支持时不得采纳');
  }
  assert.equal(onRow.applied, onRow.reason === 'accepted', '采纳与否只能由 reason 决定');
  // 不论采纳与否，被替换/新增的 id 记账必须自洽。
  assert.equal(onRow.applied, onRow.removedIds.length > 0 && onRow.addedIds.length > 0);
  if (!onRow.applied) assert.deepEqual([onRow.removedIds, onRow.addedIds], [[], []], '未采纳区域不得报告改动');

  // 未采纳的逐区原因必须照旧落进 warnings（17-C 的诚实回包通路不得因扩展而丢失）。
  if (onRow.reason !== 'accepted') {
    const warning = on.sc.partAccurate.observationPriors.warnings.find((w) => w.id === onRow.id);
    assert.ok(warning, `${onRow.id} 未采纳时必须留下逐区原因（reason=${onRow.reason}）`);
    assert.equal(warning.reason, onRow.reason);
    assert.equal(warning.code, `obs-local-${onRow.reason}`);
  }

  // 回包其余既有字段不变（observations 段仍在）。
  assert.equal(on.sc.observations?.version, 2, '既有 observations 回包段必须保留');
  assert.equal(on.sc.partAccurate?.observationPriors?.scope, 'local-surfaces');
});
