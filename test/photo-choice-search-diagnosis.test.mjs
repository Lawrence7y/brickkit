// Phase 17-C —— `scaffold_generate(localSearch:true)` 的诊断级集成回归（包 B）。
//
// 这个文件刻意只测「搜索记录 ↔ 真实模型 ↔ 生成脚本产物」三者是否是同一件事：
//   · 逐区回包：`partAccurate.observationPriors.search` 与原始 surfaces 一一对应（id/kind/顺序），
//     `applied === accepted > 0`，采纳命中只按**实际采纳**的区域汇总，失败区域保留稳定原因与 warning；
//   · 一次真实采纳：在无提示基线里挑一枚普通砖，用户把它答成「圆形件」，搜索真的同层拆成 1×1 圆件；
//     成品里 `removedIds` 消失、`addedIds` 出现、**其余全部 id 与属性逐字段不变**（含 step 与颜色）；
//   · 区域隔离：同一请求里另一处（另一道配题的区域）不采纳时，该区域的零件一件都不许动；
//   · 脚本回放：跑 `outPath` 生成的脚手架，产物件数/件号与回包一致，`validate` 两次（脚本自带 b.assert()
//     与独立 seam+motion 审计）都通过，产物是单一连通刚体。
//
// 关于夹具来源（诚实声明，不夸大）：
//   · 采纳区/保留区取自**本次未提示基线自身的零件包围盒**——不是真值模型、不是套装名、不是旧答案。
//     目的只是让采纳通路真的有东西可采纳；它不构成任何准确率证据，也不表示实拍照片里那块就是圆件。
//   · 另外一条用例走**真实 photo_choices 出题→答题**的全流程，只断言「逐区如实回包」，
//     不对增益做任何假设（当前 cottage 实拍题全部 already-matched / unsupported 也是合法结果）。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { createMcpServer } from '../src/mcp/server.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { searchLocalSurfaces } from '../src/core/convert/choices/local-search.js';
import { partBoxes } from '../src/core/collision/boxes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PHOTOS = 'bench/fixtures/cottage.bench.photos.json';
const DIR = 'bench/fixtures/cottage-photos';
const DIMS = '8x8x29'; // 出题、基线、scaffold_generate 必须是同一份
const DIMS_OBJ = { xStuds: 8, zStuds: 8, yPlates: 29 };
const PHOTO_SET = JSON.parse(fs.readFileSync(path.join(ROOT, PHOTOS), 'utf8'));
const PHOTO_IDS = PHOTO_SET.photos.map((p) => p.id);
const REAL_PHOTO = PHOTO_IDS[0];

const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

const TMP_ROOT = path.join(ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, 'photo-choice-search-diag-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const SERVER = createMcpServer({ rootDir: ROOT });
const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
async function callTool(name, args) {
  const res = await request('tools/call', { name, arguments: args });
  return { rpcError: res.error ?? null, sc: res.result?.structuredContent ?? null };
}

/** 单格轴必须写标量（`[a,a]` 会被 schema 的 min<max 判非法），多格轴写闭区间上界。 */
const axis = (lo, hi) => (hi - lo === 1 ? lo : [lo, hi - 1]);

function boxOf(part) {
  const box = { x0: Infinity, x1: 0, y0: Infinity, y1: 0, z0: Infinity, z1: 0 };
  for (const b of partBoxes(part, CATALOG.parts[part.part])) {
    box.x0 = Math.min(box.x0, b.x0);
    box.x1 = Math.max(box.x1, b.x1);
    box.y0 = Math.min(box.y0, b.y0);
    box.y1 = Math.max(box.y1, b.y1);
    box.z0 = Math.min(box.z0, b.z0);
    box.z1 = Math.max(box.z1, b.z1);
  }
  return box;
}
const regionOf = (part) => {
  const b = boxOf(part);
  return { x: axis(b.x0, b.x1), y: axis(b.y0, b.y1), z: axis(b.z0, b.z1) };
};

/** 一枚「普通件」：无挂载/侧装/活动语义，落位就是自身位置（哪怕被搜索拒绝也不该被误锁）。 */
function plainPart(part) {
  const def = CATALOG.parts[part.part];
  if (!def) return false;
  if (!['brick', 'plate', 'round', 'tile'].includes(def.kind)) return false;
  if (part.mount || part.snap || part.up !== undefined || part.snot || (part.status && part.status !== 'inferred')) return false;
  if (!part.at.every(Number.isInteger) || part.rot % 90 !== 0) return false;
  return !(Array.isArray(part.rootAt) && part.rootAt.some((v, i) => v !== part.at[i]));
}

/** 未提示基线（只读输入：搜索与回放都从这份基线出发）。 */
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

const localObservations = (surfaces) => ({
  format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces',
  photos: [{ id: REAL_PHOTO }], surfaces,
});

function submitPhotoChoices(maxTasks = 12) {
  return callTool('photo_choices', {
    photosPath: PHOTOS, dir: DIR, dims: DIMS, includeImages: false, maxTasks,
  }).then(async (quizRes) => {
    const quiz = quizRes.sc;
    assert.equal(quiz?.ok, true, `photo_choices 出题失败：${quiz?.error}`);
    const answers = quiz.tasks.map((task) => ({
      taskId: task.taskId,
      optionId: (task.options.find((o) => o.kind) ?? task.options[0]).id,
    }));
    const submission = (await callTool('photo_choices', {
      photosPath: PHOTOS, dir: DIR, dims: DIMS, includeImages: false, maxTasks, setId: quiz.setId, answers,
    })).sc;
    assert.equal(submission?.ok, true, `photo_choices 提交失败：${submission?.error}`);
    assert.equal(submission.observations.scope, 'local-surfaces');
    return submission.observations;
  });
}

// ───────── 1) 真实 photo_choices 清单：逐区如实回包，不假设增益 ─────────

test('真实 photo_choices 清单在 localSearch 下逐区如实回包，不伪造采纳', async () => {
  const observations = await submitPhotoChoices(12);
  assert.ok(observations.surfaces.length >= 1 && observations.surfaces.length <= 12, '局部清单必须有界');
  const out = path.join(TMP, 'photo-choices-local.mjs');
  const gen = await callTool('scaffold_generate', {
    photosPath: PHOTOS, dir: DIR, outPath: out, dims: DIMS,
    partAccurate: true, localSearch: true, observations,
  });
  assert.equal(gen.rpcError, null);
  assert.equal(gen.sc?.ok, true, `合法 localSearch 请求失败：${gen.sc?.code} ${gen.sc?.error}`);

  const op = gen.sc.partAccurate.observationPriors;
  const search = op.search;
  assert.ok(search && Array.isArray(search.regions), '必须回包逐区搜索记录');
  assert.equal(search.attempted, observations.surfaces.length);
  assert.equal(search.regions.length, observations.surfaces.length);
  assert.deepEqual(search.regions.map((r) => r.id), observations.surfaces.map((s) => s.id), '逐区记录顺序须与原始 surfaces 一致');
  assert.deepEqual(search.regions.map((r) => r.kind), observations.surfaces.map((s) => s.kind));
  assert.equal(op.applied, search.accepted > 0, 'applied 必须等价于 accepted>0');

  // 逐区：要么真的拆合（removed+added 非空、reason=accepted），要么给出稳定原因且不动件。
  for (const region of search.regions) {
    assert.ok(Number.isInteger(region.hits) && region.hits >= 0);
    assert.ok(Number.isInteger(region.examined) && region.examined >= 0 && region.examined <= 64);
    assert.equal(typeof region.reason, 'string');
    if (region.applied) {
      assert.equal(region.reason, 'accepted');
      assert.ok(region.removedIds.length > 0 && region.addedIds.length > 0, '采纳必须真的对应一次拆合');
    } else {
      assert.ok(region.removedIds.length === 0 && region.addedIds.length === 0, '未采纳的区域不得报告改动');
      assert.notEqual(region.reason, 'accepted');
      const warning = op.warnings.find((w) => w.id === region.id);
      assert.ok(warning, `${region.id} 未采纳时必须留下逐区原因（reason=${region.reason}）`);
      assert.equal(warning.reason, region.reason);
      assert.match(warning.code, /^obs-local-/);
    }
  }

  // 命中汇总只能来自实际采纳的区域。
  const expectedHits = {};
  for (const region of search.regions.filter((r) => r.applied)) expectedHits[region.kind] = (expectedHits[region.kind] ?? 0) + region.hits;
  const actualHits = {};
  for (const [kind, n] of Object.entries(op.surfaceHintHits)) if (n) actualHits[kind] = n;
  assert.deepEqual(actualHits, expectedHits, 'surfaceHintHits 只按实际采纳区域汇总');
  const attempted = {};
  for (const region of search.regions) if (region.hits > 0) attempted[region.kind] = (attempted[region.kind] ?? 0) + region.hits;
  const actualAttempted = {};
  for (const [kind, n] of Object.entries(op.attemptedSurfaceHintHits)) if (n) actualAttempted[kind] = n;
  assert.deepEqual(actualAttempted, attempted, 'attemptedSurfaceHintHits 必须覆盖全部有命中的区域（含未采纳）');

  // 首版不支持斜面/台阶：它们不可能被采纳。
  for (const [i, surface] of observations.surfaces.entries()) {
    if (surface.kind === 'slope' || surface.kind === 'step' || surface.kind === 'cslope') {
      assert.equal(search.regions[i].applied, false, `不支持的 ${surface.kind} 不得被采纳`);
      assert.equal(search.regions[i].reason, 'unsupported');
    }
  }
  assert.ok(fs.existsSync(out), '新模式下脚手架仍必须写出来');
});

// ───────── 2) 一次真实采纳 + 一处保留：成品守恒 + 脚本回放 + 双审计 ─────────

test('localSearch 真实采纳后的成品、脚本回放与逐区记录一致', async () => {
  const { model: baseModel, grid } = await baseline();
  const candidates = baseModel.parts.filter(plainPart);
  assert.ok(candidates.length > 1, '基线里必须有多枚普通件可供试拼');

  // 采纳区：在未提示基线里找一处「答成圆形件真的能同层拆合」的普通砖（证据来自基线自身，不用真值）。
  let accepted = null;
  for (const part of candidates) {
    const region = regionOf(part);
    const { search } = searchLocalSurfaces({
      model: baseModel, catalog: CATALOG, grid,
      observations: localObservations([{ id: 'probe', kind: 'round', confidence: 0.8, region, evidence: [REAL_PHOTO] }]),
    });
    if (search.regions[0].applied) { accepted = { part, region }; break; }
  }
  assert.ok(accepted, '基线里应至少有一处可采纳的普通件（否则采纳通路无端到端覆盖）');

  // 保留区：另一道配题的区域（不同层的普通砖），答成薄板 → 高度不兼容，必须原样不动。
  const keeper = candidates.find((p) => p.id !== accepted.part.id && Math.abs(p.at[1] - accepted.part.at[1]) > 3);
  assert.ok(keeper, '需要一枚远离采纳区的普通件作为保留区');

  const surfaces = [
    { id: 'S-accept', kind: 'round', confidence: 0.8, region: accepted.region, evidence: [REAL_PHOTO] },
    { id: 'S-keep', kind: 'plate', confidence: 0.7, region: regionOf(keeper), evidence: [REAL_PHOTO] },
  ];
  const out = path.join(TMP, 'accepted-local.mjs');
  const gen = await callTool('scaffold_generate', {
    photosPath: PHOTOS, dir: DIR, outPath: out, dims: DIMS,
    partAccurate: true, localSearch: true, observations: localObservations(surfaces),
  });
  assert.equal(gen.rpcError, null);
  assert.equal(gen.sc?.ok, true, `请求失败：${gen.sc?.code} ${gen.sc?.error}`);

  const op = gen.sc.partAccurate.observationPriors;
  const search = op.search;
  assert.equal(search.attempted, 2);
  assert.equal(search.accepted, 1, `应恰好采纳一处（实际 ${JSON.stringify(search.regions)}）`);
  assert.equal(op.applied, true);
  const [acceptedRow, keptRow] = search.regions;
  assert.equal(acceptedRow.id, 'S-accept');
  assert.equal(acceptedRow.applied, true);
  assert.equal(acceptedRow.reason, 'accepted');
  assert.deepEqual(acceptedRow.removedIds, [accepted.part.id]);
  assert.ok(acceptedRow.addedIds.length > 0);
  assert.equal(keptRow.id, 'S-keep');
  assert.equal(keptRow.applied, false, '高度不兼容的区域不得采纳');
  assert.deepEqual(keptRow.removedIds, []);
  assert.deepEqual(keptRow.addedIds, []);

  // 命中汇总：只有采纳区计入 surfaceHintHits。
  assert.deepEqual(Object.fromEntries(Object.entries(op.surfaceHintHits).filter(([, n]) => n)), { round: acceptedRow.hits });
  assert.deepEqual(Object.fromEntries(Object.entries(op.attemptedSurfaceHintHits).filter(([, n]) => n)), {
    ...(acceptedRow.hits ? { round: acceptedRow.hits } : {}),
    ...(keptRow.hits ? { plate: keptRow.hits } : {}),
  }, 'attemptedSurfaceHintHits 必须包含未采纳区域的命中');
  assert.equal(op.warnings.some((w) => w.id === 'S-keep' && w.reason === keptRow.reason), true, '保留区必须留下逐区原因');

  // 诊断摘要必须与成品一致：家族直方图求和 == 件数。
  const histogramTotal = Object.values(gen.sc.partAccurate.familyHistogram).reduce((sum, n) => sum + n, 0);
  assert.equal(histogramTotal, gen.sc.visualHull.parts);
  assert.equal(gen.sc.visualHull.strategyUsed, 'visual-hull');

  // ── 脚本回放：真跑生成的脚手架，产物必须就是回包说的那份模型 ──
  const modelRun = path.join(TMP, 'replay.brick.json');
  const stdout = execFileSync(process.execPath, [out, '--out', modelRun], { cwd: ROOT, encoding: 'utf8' });
  const run = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(run.ok, true, `生成的脚手架执行失败：${JSON.stringify(run)} 或 modelOut 未生效`);
  const product = JSON.parse(fs.readFileSync(modelRun, 'utf8'));
  assert.equal(product.parts.length, gen.sc.visualHull.parts, '产物件数必须等于回包拟合件数');
  assert.equal(run.parts, product.parts.length);

  const byId = new Map(product.parts.map((p) => [p.id, p]));
  assert.equal(byId.size, product.parts.length, '产物不得出现重复件号');
  assert.equal(byId.has(accepted.part.id), false, `被替换的 ${accepted.part.id} 不得出现在产物中`);
  for (const id of acceptedRow.addedIds) assert.ok(byId.has(id), `采纳新增的 ${id} 必须出现在产物中`);
  for (const id of search.regions.flatMap((r) => r.removedIds)) assert.equal(byId.has(id), false, `被替换的 ${id} 不得出现在产物中`);

  // 未涉及的零件：id、件号、颜色、位置、旋转、step 全部逐字段不变。
  const addedIds = new Set(search.regions.flatMap((r) => r.addedIds));
  const removedIds = new Set(search.regions.flatMap((r) => r.removedIds));
  const plain = (p) => JSON.stringify([p.part, p.color, p.at, p.rot ?? 0, p.step ?? null]);
  for (const before of baseModel.parts) {
    if (removedIds.has(before.id)) continue;
    const after = byId.get(before.id);
    assert.ok(after, `未涉及的零件 ${before.id} 必须保留同一个 id`);
    assert.equal(plain(after), plain(before), `未涉及的零件 ${before.id} 不得被改动`);
  }
  assert.equal(byId.size, baseModel.parts.length - removedIds.size + addedIds.size, '件数守恒：基线 − 移除 + 新增');

  // 保留区一件都不许动：该区域内的基线件全部按原样在产物里。
  const keeperBox = boxOf(keeper);
  const keepRegion = [];
  const keeperParts = baseModel.parts.filter((p) => {
    const b = boxOf(p);
    return b.x0 < keeperBox.x1 && b.x1 > keeperBox.x0 && b.y0 < keeperBox.y1 && b.y1 > keeperBox.y0
      && b.z0 < keeperBox.z1 && b.z1 > keeperBox.z0;
  });
  for (const before of keeperParts) {
    const after = byId.get(before.id);
    keepRegion.push(before.id);
    assert.ok(after, `保留区零件 ${before.id} 必须原样保留`);
    assert.equal(plain(after), plain(before), `保留区零件 ${before.id} 不得被改动`);
  }
  assert.ok(keepRegion.length > 0);

  // 颜色格分布：拆出来的新件沿用被替换件的颜色。
  const addedColors = new Set(acceptedRow.addedIds.map((id) => byId.get(id).color));
  assert.deepEqual([...addedColors], [accepted.part.color], '新增件必须沿用被替换件的颜色');

  // 双审计：① 脚本自带 b.assert() 已随 run.ok 通过；② 独立 seam+motion 物理校验。
  const report = validate(product, CATALOG, { seamAudit: true, motionAudit: true });
  assert.equal(report.ok, true, `物理校验失败：${JSON.stringify(report.errors)}`);
  assert.equal(report.errors.length, 0);
  assert.equal(report.stats.connectedComponents, 1, '产物必须是单一连通刚体');
  const structural = report.warnings.filter((w) => ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
    'stud-intrusion', 'hinge-overconstrained', 'mech-collision'].includes(w.code));
  assert.deepEqual(structural, [], '产物不得引入结构审计告警');
});

// ───────── 3) 无命中：保留无提示基线，不新增改动 ─────────

test('无命中区域保留无提示基线，不报告任何零件改动', async () => {
  const { model: baseModel } = await baseline();
  // 基线里没有零件的空格（网格内）：区域命中 0，搜索必须原样退回基线。
  const occupied = new Set();
  for (const p of baseModel.parts) {
    const b = boxOf(p);
    for (let y = b.y0; y < b.y1; y++) for (let z = b.z0; z < b.z1; z++) for (let x = b.x0; x < b.x1; x++) occupied.add(`${x},${y},${z}`);
  }
  let empty = null;
  for (let y = DIMS_OBJ.yPlates - 1; y >= 0 && !empty; y--) {
    for (let z = 0; z < DIMS_OBJ.zStuds && !empty; z++) {
      for (let x = 0; x < DIMS_OBJ.xStuds && !empty; x++) {
        if (!occupied.has(`${x},${y},${z}`)) empty = { x, y, z };
      }
    }
  }
  assert.ok(empty, '基线里应存在空格，用于构造 no-hit 区域');

  const out = path.join(TMP, 'no-hit.mjs');
  const gen = await callTool('scaffold_generate', {
    photosPath: PHOTOS, dir: DIR, outPath: out, dims: DIMS,
    partAccurate: true, localSearch: true,
    observations: localObservations([{ id: 'S-empty', kind: 'plate', confidence: 0.7, region: empty, evidence: [REAL_PHOTO] }]),
  });
  assert.equal(gen.rpcError, null);
  assert.equal(gen.sc?.ok, true, `请求失败：${gen.sc?.code} ${gen.sc?.error}`);
  const op = gen.sc.partAccurate.observationPriors;
  assert.equal(op.search.accepted, 0);
  assert.equal(op.applied, false, '没有采纳时 applied 必须为 false');
  assert.equal(op.search.regions[0].reason, 'no-hit');
  assert.equal(op.search.regions[0].hits, 0);
  assert.deepEqual(op.search.regions[0].removedIds, []);
  assert.deepEqual(op.search.regions[0].addedIds, []);
  assert.deepEqual(op.surfaceHintHits, {}, '无采纳时不得报告采纳命中');
  assert.equal(gen.sc.visualHull.parts, baseModel.parts.length, '无作用时必须保留无提示基线的件数');
  assert.ok(op.warnings.some((w) => w.id === 'S-empty' && w.code === 'obs-local-no-hit'));
  assert.ok(fs.existsSync(out), '未采纳也必须写出脚手架（脚本仍要能执行）');
});
