// Phase 17-G —— MCP `scaffold_generate(structureSearch:true)` 的真实端到端回归。
//
// 真实 `createMcpServer` 调 `scaffold_generate({photosPath, dir, dims, partAccurate:true,
// structureSearch:true, outPath})`，真跑生成的脚手架，再对产物做双审计、id 核对与守恒比对。
//
// ── 合成控制（诚实声明，逐条对应本文件的代码）────────────────────────────────
//  · 照片是本测试在 `.tmp` 里画的（`test/helpers/structure-fixture.mjs`），不是实拍，也不构成
//    任何准确率证据：一面 `6x2x6` 同色砖墙，五个平视已标机位（方位角 0/45/90/180/270、仰角 0），
//    45° 斜视是为了让一条**同层接缝**同时被两条非共线视线看到（正背视图互相共线）。
//  · 轮廓 = 长方体在该机位下的正投影矩形；先画轮廓跑一次未提示基线，再用这份基线自己的
//    `grid.projectVoxelToView` 精确画出「基线模型自己的全部真实接缝」。
//  · 正例照片 = 对照照片 + 一条额外窄缝，位置是**一次同层拆分**会新造出来的那条接缝；
//    拆分方案只按几何推导（底层、最大面积、被上层一整件跨缝压住的普通砖，沿长轴中点拆成两半，
//    两半都在目录里有普通砖）。两份照片集的掩膜逐像素相同，唯一变量是「照片里有没有这条缝」。
//  · 共三套拍摄：`silhouette`（无接缝，仅用于拿基线与投影）、`control`（与基线逐缝一致）、
//    `positive`（control + 那条额外缝）。不使用真值答案、不按件号/套装号挑件、不注入观测清单。
//
// 不 mock、不跳过、不放宽阈值、不给生产加绕过开关：判据全部来自生产实现自己。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';

import { createMcpServer } from '../src/mcp/server.js';
import { validate } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import {
  ROOT, DIMS, DIMS_STR, CATALOG, AZIMUTHS, W, H, PLATE,
  photoSetOf, photoId, rel, wallRect, writeSilhouetteDir, writePhotoDir,
  seamSegments, splitCandidate, cellsOf, footprintOf, plainPart,
} from './helpers/structure-fixture.mjs';

const TMP = path.join(ROOT, '.tmp', `phase17g-structure-${process.pid}`);
const SILHOUETTE = path.join(TMP, 'photos-silhouette');
const CONTROL = path.join(TMP, 'photos-control');
const POSITIVE = path.join(TMP, 'photos-positive');
const BLANK = path.join(TMP, 'photos-blank');
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const SERVER = createMcpServer({ rootDir: ROOT });
const callTool = async (name, args) => {
  const res = await SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(res.error ?? null, null, '合法请求不得走 JSON-RPC 错误');
  return res.result?.structuredContent ?? null;
};

const diagnose = (dir) => diagnosePhotoOnly({
  catalog: CATALOG, photoSet: photoSetOf(), photoDir: dir, baseWidth: 8, baseDepth: null, baseHeight: null,
  aspectXY: null, dims: DIMS, diagnose: { bands: 5, noRender: true, partAccurate: true, dims: DIMS, dimsBase: 'auto' },
});

/** 引导一次：轮廓基线 → 几何推导接缝与拆分 → 写对照 / 正例照片集。 */
const memo = (fn) => { let p = null; return () => (p ??= fn()); };
const prep = memo(async () => {
  writeSilhouetteDir(SILHOUETTE);
  const baseline = (await diagnose(SILHOUETTE)).diag.visualHull;
  assert.equal(baseline.enabled, true, `合成控制没跑通 Visual Hull：${baseline.reason}`);
  assert.ok(baseline.model && Array.isArray(baseline.model.parts) && baseline.model.parts.length >= 2,
    '合成控制必须拟合出至少两层零件');

  const seams = seamSegments(baseline.model);
  const split = splitCandidate(baseline.model);
  assert.ok(split, `${DIMS_STR} 合成控制里应有一枚「被上层一整件跨缝压住」的底层普通砖，否则结构搜索没有可拆的形态`);
  writePhotoDir(CONTROL, { grid: baseline.grid, segments: seams });
  writePhotoDir(POSITIVE, { grid: baseline.grid, segments: seams.concat(split.seamSegments) });

  const control = (await diagnose(CONTROL)).diag.visualHull;
  const positive = (await diagnose(POSITIVE)).diag.visualHull;
  return { baseline, seams, split, control, positive };
});

const photosArgs = (dir) => ({
  photosPath: rel(path.join(dir, 'photos.json')), dir: rel(dir),
});

/** 真跑一次生成的脚手架（唯一一处执行入口；`windowsHide` 不开黑窗）。 */
function replay(outPath, name) {
  const modelOut = path.join(TMP, name);
  const stdout = execFileSync(process.execPath, [outPath, '--out', modelOut],
    { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return { run: JSON.parse(stdout.trim().split('\n').pop()), product: JSON.parse(fs.readFileSync(modelOut, 'utf8')), stdout };
}

const partSignature = (p) => JSON.stringify([p.id, p.part, p.at, p.rot ?? 0, p.up ?? '+y', p.snot ?? 0, p.color, p.step ?? null]);
const sortedSignatures = (parts) => parts.map(partSignature).sort();
const cellKeySet = (parts) => new Set(parts.flatMap((p) => cellsOf(p).map((c) => c.join(','))));
const stamp = (text) => text
  .replace(/^\/\/ 生成时间 : .*$/gm, '// 生成时间 : <ts>')
  .replace(/generatedAt: "[^"]*"/g, 'generatedAt: "<ts>"');

/** 正例：同一条请求跑两遍（第二遍只用于确定性）。 */
const positiveRuns = memo(async () => {
  const outPath = path.join(TMP, 'gen-positive.mjs');
  const args = { ...photosArgs(POSITIVE), outPath: rel(outPath), dims: DIMS_STR, partAccurate: true, structureSearch: true };
  const run = async () => {
    const sc = await callTool('scaffold_generate', args);
    assert.equal(sc?.ok, true, `scaffold_generate 失败：${sc?.code} ${sc?.error}`);
    assert.ok(fs.existsSync(outPath), '脚手架必须真的写出来');
    return { sc, bytes: fs.readFileSync(outPath, 'utf8') };
  };
  const first = await run();
  const second = await run();
  return { first, second, outPath };
});
const positiveReplay = memo(async () => replay((await positiveRuns()).outPath, 'replay.brick.json'));

/** 反例（同一几何、照片与基线逐缝一致）与「未启用结构搜索」的基线请求。 */
const controlRun = memo(async () => {
  const outPath = path.join(TMP, 'gen-control.mjs');
  const sc = await callTool('scaffold_generate',
    { ...photosArgs(CONTROL), outPath: rel(outPath), dims: DIMS_STR, partAccurate: true, structureSearch: true });
  assert.equal(sc?.ok, true, `对照请求失败：${sc?.code} ${sc?.error}`);
  return { sc, outPath };
});
const controlReplay = memo(async () => replay((await controlRun()).outPath, 'control.brick.json'));

const plainRuns = memo(async () => {
  // 两次请求写同一个路径（生成脚本会把 outPath 写进默认落盘地址，换路径本身就不同字节）。
  const outPath = path.join(TMP, 'gen-plain.mjs');
  const run = async (label, extra) => {
    const sc = await callTool('scaffold_generate',
      { ...photosArgs(CONTROL), outPath: rel(outPath), dims: DIMS_STR, partAccurate: true, ...extra });
    assert.equal(sc?.ok, true, `${label} 请求失败：${sc?.code} ${sc?.error}`);
    return { sc, bytes: fs.readFileSync(outPath, 'utf8') };
  };
  const omitted = await run('省略', {});
  const explicit = await run('显式 false', { structureSearch: false });
  return { omitted, explicit, outPath };
});
const plainReplay = memo(async () => replay((await plainRuns()).outPath, 'plain.brick.json'));

// ───────────────────────── 1) 合成控制自洽 ─────────────────────────

test('合成控制自洽：分层砖墙、投影角点即轮廓矩形、两份照片集掩膜逐像素相同', async () => {
  const { baseline, split, control, positive } = await prep();
  const kinds = baseline.model.parts.map((p) => CATALOG.parts[p.part].kind);
  assert.deepEqual([...new Set(kinds)], ['brick'], `基线应只由普通砖构成：${kinds.join(',')}`);
  assert.equal(new Set(baseline.model.parts.map((p) => p.color)).size, 1, '基线全墙同色');
  assert.deepEqual({ ...baseline.grid.dims }, DIMS, '雕刻网格必须等于声明的 dims');
  assert.equal(baseline.grid.colorViews.length, AZIMUTHS.length, '五个已标机位都必须带出相机与掩膜');

  // 投影自洽：把世界盒的 8 个角点投到每张照片上，bbox 必须就是画出来那个矩形。
  for (const az of AZIMUTHS) {
    const view = baseline.grid.colorViews.find((v) => v.photoId === photoId(az));
    assert.ok(view, `${photoId(az)} 必须带出 grid.colorViews`);
    const pts = [];
    for (let i = 0; i < 8; i++) {
      pts.push(baseline.grid.projectVoxelToView(
        (i & 1) ? DIMS.xStuds : 0, ((i >> 1) & 1) ? DIMS.yPlates * PLATE : 0, ((i >> 2) & 1) ? DIMS.zStuds : 0,
        view, (t) => t));
    }
    const rect = wallRect(az);
    const error = Math.max(
      Math.abs(Math.min(...pts.map((p) => p[0])) - rect.x0),
      Math.abs(Math.max(...pts.map((p) => p[0])) - (rect.x0 + rect.w)),
      Math.abs(Math.min(...pts.map((p) => p[1])) - rect.y0),
      Math.abs(Math.max(...pts.map((p) => p[1])) - (rect.y0 + rect.h)),
    );
    assert.ok(error <= 1.5, `${photoId(az)} 的投影角点与画出的轮廓矩形偏差 ${error}px（合成控制必须自洽）`);
  }

  // 拆分前提：被拆件是底层普通砖，缝严格在其占地内部，两半都有目录里的普通砖。
  const box = footprintOf(split.part);
  assert.equal(plainPart(split.part), true, `被拆件必须是普通件：${JSON.stringify(split.part)}`);
  assert.equal(CATALOG.parts[split.part.part].kind, 'brick');
  assert.equal(box.y0, 0, '拆分目标是落在底层的砖');
  const planeLo = split.axis === 'x' ? box.x0 : box.z0, planeHi = split.axis === 'x' ? box.x1 : box.z1;
  assert.ok(split.plane > planeLo && split.plane < planeHi, `缝 ${split.axis}=${split.plane} 必须在占地内部`);
  assert.ok(split.added.every((a) => CATALOG.parts[a.part]?.kind === 'brick'), '两半都必须是目录里的普通砖');
  assert.deepEqual(split.braces.length, split.axis === 'x' ? box.z1 - box.z0 : box.x1 - box.x0,
    '沿深度每一条都要有一整件跨缝压住（压缝基座整件扣住）');
  assert.ok(split.seamSegments.length > 0, '拆分必须真的新造出接缝');

  // 唯一变量是那条缝：两份照片集除了它以外掩膜逐像素相同，拟合出的基线逐件相同。
  assert.deepEqual(sortedSignatures(positive.model.parts), sortedSignatures(baseline.model.parts),
    '正例照片不得改变拟合基线（否则「照片证据」就换了对象）');
  assert.deepEqual(sortedSignatures(control.model.parts), sortedSignatures(baseline.model.parts));
  const differingViews = [];
  for (const az of AZIMUTHS) {
    const a = control.grid.colorViews.find((v) => v.photoId === photoId(az));
    const b = positive.grid.colorViews.find((v) => v.photoId === photoId(az));
    assert.equal(a.mask.length, b.mask.length, `${photoId(az)} 掩膜长度必须相同`);
    assert.ok(a.mask.every((v, i) => v === b.mask[i]), `${photoId(az)} 的掩膜必须逐像素相同（唯一变量是缝）`);
    let differing = 0;
    for (let i = 0; i < a.colorImg.length; i++) if (a.colorImg[i] !== b.colorImg[i]) differing++;
    if (differing) differingViews.push(photoId(az));
  }
  // 缝只可能在看得见它的机位上多出来：至少两条（正背 / 斜视），且不能是所有机位都变。
  assert.ok(differingViews.length >= 2, `彩色图必须真的多出缝线（实际只有 ${differingViews.join(', ') || '无'}）`);
  assert.ok(differingViews.length < AZIMUTHS.length, `看不见这条缝的机位必须逐字节不变：${differingViews.join(', ')}`);
});

// ───────────────────────── 2) 正例：真的采纳一次同层拆分 ─────────────────────────

test('正例：structureSearch 真的采纳一处同层拆分，计数/证据/被改件/缝位全部对得上', async () => {
  const { split, positive } = await prep();
  const { sc } = (await positiveRuns()).first;
  const search = sc.partAccurate?.structureSearch;
  assert.ok(search, '启用结构搜索时 partAccurate.structureSearch 必须出现');
  assert.ok(!('observationPriors' in sc.partAccurate), '结构搜索不得伪装成 observationPriors');

  assert.ok(Number.isInteger(search.attempted) && search.attempted > 0, `attempted 必须是打过分的候选数：${search.attempted}`);
  assert.ok(Number.isInteger(search.examined) && search.examined >= 0 && search.examined <= search.attempted,
    `examined 必须是实跑物理校验的次数（≤ attempted）：${search.examined}/${search.attempted}`);
  assert.ok(search.examined > 0, '正例必须真的跑过物理校验（不然采纳没有物理依据）');
  assert.equal(search.accepted, 1, `正例必须采纳恰好一处：${JSON.stringify(search.regions)}`);
  assert.ok(search.rejected && typeof search.rejected === 'object' && !Array.isArray(search.rejected),
    'rejected 必须是按原因计数的对象');

  assert.equal(search.regions.length, 1, '采纳时 regions 只允许一条');
  const [region] = search.regions;
  assert.equal(region.id, 'structure-1');
  assert.equal(region.applied, true);
  assert.equal(region.reason, 'accepted');
  assert.ok(['split', 'merge', 'retile', 'grow', 'trim'].includes(region.kind), `kind 非法：${region.kind}`);
  assert.ok(Number.isFinite(region.score) && region.score > 0 && region.score <= 1, `score 必须在 (0,1]：${region.score}`);

  // 照片证据必须是本照片集里真实存在的照片，且至少两条非共线视线。
  const ids = new Set(AZIMUTHS.map(photoId));
  assert.ok(Array.isArray(region.evidence) && region.evidence.length >= 2, `证据照片至少两条：${JSON.stringify(region.evidence)}`);
  for (const id of region.evidence) assert.ok(ids.has(id), `证据照片 ${id} 不在本次照片集里`);
  const dirs = region.evidence.map((id) => positive.grid.colorViews.find((v) => v.photoId === id)?.cam?.dir);
  assert.ok(dirs.every(Boolean), '证据照片必须有相机方向（真实已标机位）');
  const nonCollinear = dirs.some((a, i) => dirs.some((b, j) => i !== j
    && Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) <= 0.9));
  assert.ok(nonCollinear, '两条证据视线必须非共线（正背视图共线不算独立支持）');

  // 被改件就是推导出来的那枚底层砖，且只改它。
  assert.deepEqual(region.removedIds, [split.part.id], `被移走的必须是压缝下的那枚砖（实际 ${JSON.stringify(region.removedIds)}）`);
  assert.ok(region.addedIds.length >= 2, '一次拆分必须新增多件');
  assert.equal(new Set(region.addedIds).size, region.addedIds.length, '新增 id 不得重复');
  const baselineIds = new Set((await prep()).baseline.model.parts.map((p) => p.id));
  for (const id of region.addedIds) assert.ok(!baselineIds.has(id), `新增 id ${id} 不得复用基线 id`);

  // 缝位：新件必须真的落在照片那条缝的两侧，同层同高同色同族同步。
  const { product } = await positiveReplay();
  const byId = new Map(product.parts.map((p) => [p.id, p]));
  const removed = (await prep()).baseline.model.parts.find((p) => p.id === split.part.id);
  const added = region.addedIds.map((id) => byId.get(id));
  assert.ok(added.every(Boolean), `回包新增的件必须都在产物里：${JSON.stringify(region.addedIds)}`);
  const axisIndex = split.axis === 'x' ? 0 : 2;
  const addedCells = added.flatMap((p) => cellsOf(p));
  assert.ok(addedCells.some((c) => c[axisIndex] < split.plane), '新件必须覆盖缝的一侧');
  assert.ok(addedCells.some((c) => c[axisIndex] >= split.plane), '新件必须覆盖缝的另一侧');
  for (const part of added) {
    assert.equal(part.at[1], removed.at[1], `${part.id} 必须与原件同 Y 层`);
    assert.equal(part.color, removed.color, `${part.id} 必须沿用原色`);
    assert.equal(part.step, removed.step, `${part.id} 必须沿用原步序`);
    assert.equal(CATALOG.parts[part.part].kind, 'brick', `${part.id} 必须是同族普通砖`);
    assert.equal(CATALOG.parts[part.part].h, CATALOG.parts[removed.part].h, `${part.id} 必须同片高`);
  }
  // 等占据：替换前后体素格并集逐格相同。
  assert.deepEqual([...cellKeySet(added)].sort(), [...cellKeySet([removed])].sort(), '同层重铺必须逐格守恒');
  // 产物真的变了：不是「只统计」。
  assert.equal(product.parts.length, (await prep()).baseline.model.parts.length - 1 + region.addedIds.length,
    '件数守恒：基线 − 移除 + 新增');
  assert.notDeepEqual(sortedSignatures(product.parts), sortedSignatures((await prep()).baseline.model.parts),
    '正例必须真的改模，而不是只回报计数');
});

// ───────────────────────── 3) 回放：id 与未涉及件守恒、步序合法 ─────────────────────────

test('生成脚本回放：移除 id 消失、新增 id 出现、未涉及件逐字段不变、步序合法', async () => {
  const { baseline, split } = await prep();
  const { sc } = (await positiveRuns()).first;
  const { run, product, stdout } = await positiveReplay();
  const [region] = sc.partAccurate.structureSearch.regions;

  assert.equal(run.ok, true, `脚手架执行失败：${stdout}`);
  assert.equal(product.parts.length, sc.visualHull.parts, '产物件数必须等于回包拟合件数');
  const byId = new Map(product.parts.map((p) => [p.id, p]));
  assert.equal(byId.size, product.parts.length, '产物不得出现重复件号');
  assert.equal(byId.has(split.part.id), false, `被替换的 ${split.part.id} 不得出现在产物里`);
  for (const id of region.addedIds) assert.ok(byId.has(id), `回包新增的 ${id} 必须在产物里`);
  for (const id of region.removedIds) assert.equal(byId.has(id), false, `回包移除的 ${id} 不得留在产物里`);

  const removed = new Set(region.removedIds);
  for (const before of baseline.model.parts) {
    if (removed.has(before.id)) continue;
    const after = byId.get(before.id);
    assert.ok(after, `未涉及的零件 ${before.id} 必须保留同一个 id`);
    assert.equal(partSignature(after), partSignature(before), `未涉及的零件 ${before.id} 不得被改动`);
  }
  // 步序合法：每件都是正整数步序；每个压在另一件上的件必须晚于它所压的那件（同层并排不算）。
  for (const part of product.parts) {
    assert.ok(Number.isInteger(part.step) && part.step >= 1, `${part.id} 的 step 必须是正整数：${part.step}`);
  }
  const owner = new Map();
  for (const part of product.parts) for (const [x, y, z] of cellsOf(part)) owner.set(`${x},${y},${z}`, part);
  for (const part of product.parts) {
    for (const [x, y, z] of cellsOf(part)) {
      const below = owner.get(`${x},${y - 1},${z}`);
      if (!below || below === part) continue;
      assert.ok(below.step < part.step, `${part.id}(step ${part.step}) 压着 ${below.id}(step ${below.step})，步序必须后者晚于前者`);
    }
  }
  const bottomStep = Math.min(...product.parts.filter((p) => footprintOf(p).y0 === 0).map((p) => p.step));
  const topStep = Math.max(...product.parts.filter((p) => footprintOf(p).y0 > 0).map((p) => p.step));
  assert.ok(bottomStep < topStep, `上层件的步序必须晚于底层（${bottomStep} < ${topStep}）`);
});

// ───────────────────────── 4) 双审计 ─────────────────────────

test('产物双审计：零错误、单一连通、无新增结构告警', async () => {
  const { baseline } = await prep();
  const { product } = await positiveReplay();
  const report = validate(product, CATALOG, { seamAudit: true, motionAudit: true });
  assert.deepEqual(report.errors, [], `物理校验失败：${JSON.stringify(report.errors)}`);
  assert.equal(report.ok, true);
  assert.equal(report.stats.connectedComponents, 1, '产物必须是单一连通刚体');

  const before = validate(baseline.model, CATALOG, { seamAudit: true, motionAudit: true });
  assert.equal(before.ok, true, '基线自身必须可用，否则本文件的差异没有意义');
  const codeCount = (r) => r.warnings.reduce((acc, w) => { acc[w.code] = (acc[w.code] ?? 0) + 1; return acc; }, {});
  const after = codeCount(report), prior = codeCount(before);
  for (const [code, n] of Object.entries(after)) {
    assert.ok(n <= (prior[code] ?? 0), `产物不得新增告警 ${code}（${n} > ${prior[code] ?? 0}）`);
  }
  assert.ok(!report.warnings.some((w) => /^step-order$/.test(w.code)), '拆分不得引入新的步序越序');
});

// ───────────────────────── 5) 反例：照片与基线逐缝一致 ─────────────────────────

test('对照反例：照片与基线一致时一件都不改，accepted:0 且成品等于未提示基线', async () => {
  const { baseline } = await prep();
  const { sc } = await controlRun();
  const search = sc.partAccurate?.structureSearch;
  assert.ok(search, '反例同样必须记录结构搜索');
  assert.ok(search.attempted > 0, '反例必须真的生成并打过候选（不是没东西可搜）');
  assert.equal(search.accepted, 0, `照片没有缝时不得采纳：${JSON.stringify(search.regions)}`);
  assert.deepEqual(search.regions, [], '未采纳时 regions 必须是空数组');
  assert.ok((search.rejected.evidence ?? 0) > 0, `被照片证据否掉的计数必须如实记：${JSON.stringify(search.rejected)}`);
  assert.equal(sc.visualHull.parts, baseline.model.parts.length, '未采纳时必须保留无提示基线');

  // 成品真的没变：与「同一套照片、只是没有 structureSearch」的成品逐件相同。
  const { product: controlProduct } = await controlReplay();
  const { product: plainProduct } = await plainReplay();
  assert.deepEqual(sortedSignatures(controlProduct.parts), sortedSignatures(plainProduct.parts),
    '反例成品必须与未启用结构搜索的成品逐件相同');
  assert.deepEqual(sortedSignatures(controlProduct.parts), sortedSignatures(baseline.model.parts),
    '反例成品还必须等于本次无提示基线自身拟合出的零件');
});

// ───────────────────────── 6) 显式 false / 省略 ─────────────────────────

test('显式 false 与省略：回包不多字段，脚本与成品逐字相同', async () => {
  const { omitted, explicit } = await plainRuns();
  for (const [label, sc] of [['omitted', omitted.sc], ['explicit', explicit.sc]]) {
    assert.equal(sc.ok, true, `${label} 必须成功`);
    assert.equal('structureSearch' in sc.partAccurate, false, `${label} 时 partAccurate 不得出现 structureSearch`);
    assert.equal('structureSearch' in sc, false, `${label} 时回包顶层不得出现 structureSearch`);
  }
  assert.equal(stamp(explicit.bytes), stamp(omitted.bytes), '开启与否只应差生成时间戳');
});

// ───────────────────────── 7) 参数门禁（写盘之前）─────────────────────────

test('冲突/非法参数在写盘之前以 structure-search-invalid 拒绝', async () => {
  const base = { ...photosArgs(CONTROL), dims: DIMS_STR, partAccurate: true, structureSearch: true };
  const cases = [
    ['缺 partAccurate', { ...base, partAccurate: undefined }, 'structure-search-invalid'],
    ['与 noVisualHull 组合', { ...base, noVisualHull: true }, 'structure-search-invalid'],
    ['与 localSearch 组合', { ...base, localSearch: true }, 'structure-search-invalid'],
    ['缺显式 dims', { ...base, dims: undefined }, 'structure-search-invalid'],
    ['dims 非法', { ...base, dims: '6x0x6' }, 'structure-search-invalid'],
  ];
  for (const [label, args, code] of cases) {
    const outPath = path.join(TMP, `gen-invalid-${label.replace(/\s+/g, '-')}.mjs`);
    const sc = await callTool('scaffold_generate', { ...args, outPath: rel(outPath) });
    assert.equal(sc?.ok, false, `${label} 必须被拒绝`);
    assert.equal(sc.code, code, `${label} 的原因码：${sc.code} ${sc.error}`);
    assert.equal(typeof sc.error, 'string');
    assert.equal(fs.existsSync(outPath), false, `${label} 必须在写盘之前拒绝（不得留下文件）`);
  }
});

test('无可用真实基线：structure-search-unavailable 且不写盘', async () => {
  // 全白照片：没有主体 → Visual Hull 不启用（no-usable-views），结构搜索无从开始。
  fs.mkdirSync(BLANK, { recursive: true });
  fs.writeFileSync(path.join(BLANK, 'photos.json'), JSON.stringify(photoSetOf(), null, 2));
  for (const az of AZIMUTHS) {
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgb(255,255,255)';
    ctx.fillRect(0, 0, W, H);
    fs.writeFileSync(path.join(BLANK, `${photoId(az)}.png`), canvas.toBuffer('image/png'));
  }
  const outPath = path.join(TMP, 'gen-unavailable.mjs');
  const sc = await callTool('scaffold_generate',
    { ...photosArgs(BLANK), outPath: rel(outPath), dims: DIMS_STR, partAccurate: true, structureSearch: true });
  assert.equal(sc?.ok, false, '没有可用基线时必须拒绝');
  assert.equal(sc.code, 'structure-search-unavailable', `原因码：${sc.code} ${sc.error}`);
  assert.match(sc.error, /Visual Hull|基线/);
  assert.equal(fs.existsSync(outPath), false, '拒绝必须在写盘之前（不得留下文件）');
});

// ───────────────────────── 8) 两处记录是同一个 search 对象 ─────────────────────────

test('诊断与 MCP 回包放的是同一个 search 对象：fitStats.partAccurate.structureSearch === partAccurate.structureSearch', async () => {
  const { sc } = (await positiveRuns()).first;
  const diag = (await diagnosePhotoOnly({
    catalog: CATALOG, photoSet: photoSetOf(), photoDir: POSITIVE, baseWidth: 8, baseDepth: null, baseHeight: null,
    aspectXY: null, dims: DIMS,
    diagnose: { bands: 5, noRender: true, partAccurate: true, structureSearch: true, dims: DIMS, dimsBase: 'auto' },
  })).diag.visualHull;
  const fromDiag = diag.fitStats?.partAccurate?.structureSearch;
  assert.ok(fromDiag, '诊断里必须同样放着结构搜索记录');
  assert.deepEqual(JSON.parse(JSON.stringify(fromDiag)), JSON.parse(JSON.stringify(sc.partAccurate.structureSearch)),
    '两处必须是同一份搜索记录（不允许各算一遍或改写字段）');
  assert.deepEqual(Object.keys(fromDiag).sort(), ['accepted', 'attempted', 'examined', 'regions', 'rejected'],
    'search 只允许这五个字段的小对象');
});

// ───────────────────────── 9) 确定性 ─────────────────────────

test('同一请求重复运行：搜索记录与脚手架逐字确定（仅生成时间戳不同）', async () => {
  const { first, second } = await positiveRuns();
  assert.deepEqual(JSON.parse(JSON.stringify(second.sc.partAccurate.structureSearch)),
    JSON.parse(JSON.stringify(first.sc.partAccurate.structureSearch)), '搜索记录必须逐字段确定');
  assert.equal(stamp(second.bytes), stamp(first.bytes), '除生成时间戳外脚手架必须逐字节确定');
});
