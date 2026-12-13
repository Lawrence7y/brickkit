// Phase 17-D —— MCP `scaffold_generate(expandToParts:true)` 的**正向**端到端回归。
//
// 与 `test/mcp-photo-choice-expansion.test.mjs`（参数接入 / 诊断契约）互补：那个文件只要求
// 「扩区诊断如实」，明确不要求采纳。本文件要的是一条真实走通的闭环：真实已标机位照片 → MCP 诊断
// → 逐区扩展替换**真的被采纳**（`visual.supported === true`）→ 生成脚本 → 回放产物 → 新旧 id
// 与未改件逐字段核对 → `validate(seamAudit, motionAudit)` 零错误、单一连通；并在**同一几何的
// 平坦无缝反例**下确认它不被采纳、回放成品与未提示 MCP 基线成品逐件相同。
//
// ── 合成控制（诚实声明，逐条对应本文件的代码）────────────────────────────────
//  · 照片是本测试自己在 `.tmp` 里画的（不是实拍、不是仓库既有素材，也不构成准确率证据）：一个
//    `3x2x6` 实心长方体，四个平视机位（方位角 0/90/180/270、仰角与滚转 0），机位是**声明值**
//    （`poseSource: 'declared'`）——与「已标机位」同义：相机参数是输入清单给定的，不是猜的。
//  · 轮廓是该机位下长方体的正投影（平视即轴对齐矩形）：先画矩形跑一次**未提示基线**，再用这份
//    基线自己的 `grid.projectVoxelToView` 精确复位轮廓并定位新缝平面（缝的位置只来自几何尺寸，
//    不来自任何真值答案）；第一段用例反向核对「投影角点 = 实际画出的矩形」。
//  · 「明确细缝」= 被探测那层的**每个格列边界**上一条 2px 黑线；反例只去掉黑线，几何、轮廓、
//    掩膜逐像素不变 —— 唯一变量就是「照片里到底有没有缝」。
//  · 目标件、提示区、族、证据照片**全部从未提示基线与目录推导**，不写死件号/套装号。
//
// 不 mock、不跳过、不放宽任何阈值、不给生产加任何绕过开关：判据全部是生产实现自己的。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createCanvas } from '@napi-rs/canvas';

import { createMcpServer } from '../src/mcp/server.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { searchLocalSurfaces } from '../src/core/convert/choices/local-search.js';
import { partBoxes } from '../src/core/collision/boxes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLATE = 0.4;
// 出题 / 基线 / scaffold_generate 必须是同一份尺寸（与 MCP 契约一致）。
const DIMS = { xStuds: 3, zStuds: 2, yPlates: 6 };
const DIMS_STR = `${DIMS.xStuds}x${DIMS.zStuds}x${DIMS.yPlates}`;
const W = 320;
const H = 320;
const MARGIN = 12;
// 四个平视机位：两组互相垂直的视线，足以雕出长方体，也让两个轴的接缝都有可见面。
const AZIMUTHS = [0, 90, 180, 270];
const photoId = (az) => `flat_${az}`;

const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

const TMP_ROOT = path.join(ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, 'phase17d-expansion-positive-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

/** 无缝（引导 / 反例）照片目录与带缝（正例）照片目录；两份完全独立，互不覆盖。 */
const FLAT_DIR = path.join(TMP, 'photos-flat');
const SEAM_DIR = path.join(TMP, 'photos-seam');

/** 单格轴必须写标量（`[a,a]` 会被 schema 的 min<max 判非法），多格轴写闭区间上界。 */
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

/** 零件 → 整数体素格（与边界证据 / 颜色取样同口径：半开区间向内取整）。 */
function cellsOf(part) {
  const cells = new Set();
  for (const b of partBoxes(part, CATALOG.parts[part.part])) {
    for (let y = Math.ceil(b.y0 - 1e-6); y < Math.floor(b.y1 + 1e-6); y++) {
      for (let z = Math.ceil(b.z0 - 1e-6); z < Math.floor(b.z1 + 1e-6); z++) {
        for (let x = Math.ceil(b.x0 - 1e-6); x < Math.floor(b.x1 + 1e-6); x++) cells.add(`${x},${y},${z}`);
      }
    }
  }
  return cells;
}

/** 一枚「普通件」：无挂载/侧装/活动语义，落位就是自身位置（与搜索器的锁定口径同向）。 */
function plainPart(part) {
  const def = CATALOG.parts[part.part];
  if (!def || !['brick', 'plate', 'round', 'tile'].includes(def.kind)) return false;
  if (part.mount || part.snap || part.up !== undefined || part.snot || (part.status && part.status !== 'inferred')) return false;
  if (!part.at.every(Number.isInteger) || (part.rot ?? 0) % 90 !== 0) return false;
  return !(Array.isArray(part.rootAt) && part.rootAt.some((v, i) => v !== part.at[i]));
}

// ───────────────────────── 合成照片：矩形轮廓 + 明确细缝 ─────────────────────────

/** 平视机位下长方体投影的横向跨度（格）：方位角 0/180 看 X，90/270 看 Z。 */
const spanStuds = (az) => (Math.abs(az % 180) === 0 ? DIMS.xStuds : DIMS.zStuds);
/** 全画面共用的像素/格比例：任一处都留出 `MARGIN` 像素白边。 */
const PX_PER_STUD = Math.min(
  (W - 2 * MARGIN) / Math.max(DIMS.xStuds, DIMS.zStuds),
  (H - 2 * MARGIN) / (DIMS.yPlates * PLATE),
);
const rectOf = (az) => {
  const w = spanStuds(az) * PX_PER_STUD;
  const h = DIMS.yPlates * PLATE * PX_PER_STUD;
  return { x0: (W - w) / 2, y0: (H - h) / 2, w, h };
};

function writePhoto(dir, az, { project = null, seams = null } = {}) {
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  // 白底 + 灰底轮廓矩形 = 长方体在该平视机位下的正投影。
  const rect = rectOf(az);
  ctx.fillStyle = 'rgb(255,255,255)';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = 'rgb(150,150,150)';
  ctx.fillRect(rect.x0, rect.y0, rect.w, rect.h);
  if (project && seams) {
    ctx.strokeStyle = 'rgb(0,0,0)';
    ctx.lineWidth = 2;
    for (const { from, to } of seams) {
      const a = project(from), b = project(to);
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
    }
  }
  fs.writeFileSync(path.join(dir, `${photoId(az)}.png`), canvas.toBuffer('image/png'));
}

const photoSetOf = () => ({
  model: 'phase17d-synthetic-control',
  source: 'synthetic-control',
  photos: AZIMUTHS.map((az) => ({
    id: photoId(az), file: `${photoId(az)}.png`, kind: 'exterior',
    azimuth: az, elevation: 0, roll: 0, poseSource: 'declared', width: W, height: H,
  })),
});

/** 引导段与反例段共用同一份「无缝」照片集：几何、轮廓、掩膜逐像素相同。 */
for (const dir of [FLAT_DIR, SEAM_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(photoSetOf(), null, 2));
  for (const az of AZIMUTHS) writePhoto(dir, az);
}
const relPhotos = (dir) => path.relative(ROOT, path.join(dir, 'photos.json')).replace(/\\/g, '/');
const relDir = (dir) => path.relative(ROOT, dir).replace(/\\/g, '/');

const SERVER = createMcpServer({ rootDir: ROOT });
const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
async function callTool(name, args) {
  const res = await request('tools/call', { name, arguments: args });
  return { rpcError: res.error ?? null, sc: res.result?.structuredContent ?? null };
}

/** 未提示基线：与 MCP 同一份照片、同一份 dims、同一个 partAccurate 诊断入口（只读）。 */
async function unpromptedBaseline(dir) {
  const r = await diagnosePhotoOnly({
    catalog: CATALOG,
    photoSet: photoSetOf(),
    photoDir: dir,
    baseWidth: 8,
    baseDepth: null,
    baseHeight: null,
    aspectXY: null,
    dims: DIMS,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: DIMS, dimsBase: 'auto' },
  });
  const vh = r.diag?.visualHull;
  assert.equal(vh?.enabled, true, `合成控制没跑通 Visual Hull：${vh?.reason}`);
  assert.ok(vh.model && Array.isArray(vh.model.parts) && vh.model.parts.length >= 2,
    '合成控制必须产出至少两层零件，否则「跨接 + 部分覆盖」前提不成立');
  return vh;
}

const localObservations = (surfaces) => ({
  format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces',
  photos: [...new Set(surfaces.flatMap((s) => s.evidence))].map((id) => ({ id })),
  surfaces,
});

/**
 * 在未提示基线里找探针：顶层课程的普通砖（水平两轴一轴 1 格、另一轴 3~4 格），提示区 = 该件
 * 自身占地沿长轴缩掉 1 格。用 17-D 搜索器（真实实现）确认确实枚举出了扩展候选；此时照片还是
 * 「无缝」的，所以它必然因 `insufficient-visual-evidence` 不采纳 —— 反例在探针处先成立一次。
 */
function findProbe(baseline) {
  const { model, grid } = baseline;
  for (const part of model.parts) {
    if (!plainPart(part)) continue;
    const def = CATALOG.parts[part.part];
    if (def.kind !== 'brick') continue;
    const box = boxOf(part);
    const [sx, sz] = def.size;
    const [w, d] = (part.rot ?? 0) % 180 ? [sz, sx] : [sx, sz];
    const long = Math.max(w, d), short = Math.min(w, d);
    if (short !== 1 || long < 3 || long > 4) continue;
    // 只取顶层课程：它的侧面在平视机位下外露，新接缝才有可测的可见面。
    if (Math.abs(box.y1 - grid.yPlates) > 1e-9) continue;
    const alongX = w >= d;
    const region = {
      x: alongX ? axis(box.x0, box.x1 - 1) : axis(box.x0, box.x1),
      y: axis(box.y0, box.y1),
      z: alongX ? axis(box.z0, box.z1) : axis(box.z0, box.z1 - 1),
    };
    const evidence = (alongX ? [0, 180] : [90, 270]).map(photoId);
    const surface = { id: 'S1', kind: 'round', confidence: 0.8, region, evidence };
    const { search } = searchLocalSurfaces({ model, grid, catalog: CATALOG,
      observations: localObservations([surface]), expandToParts: true });
    const row = search.regions[0];
    if (!row.expansion || row.examined < 1 || row.expansion.extraCells !== 1) continue;
    return { part, surface, box, row, seams: seamLines(box) };
  }
  return null;
}

/** 新接缝在照片上的位置：被探测件占地的每个内部格平面一条竖直线，只画在该机位真正看得见的
 *  侧面上（法线与相机方向同向，与证据模块的 `facing` 判据同阈值）。平面只来自几何尺寸。 */
function seamLines(box) {
  const lines = [];
  // 长轴 / 横轴都按格局平面算：1 格深的那一轴天然没有内部平面，不会多画。
  for (let plane = box.x0 + 1; plane < box.x1 - 1e-9; plane++) {
    for (const z of [0, DIMS.zStuds]) {
      lines.push({ axis: 'x', plane, z, from: [plane, box.y0 * PLATE, z], to: [plane, box.y1 * PLATE, z] });
    }
  }
  for (let plane = box.z0 + 1; plane < box.z1 - 1e-9; plane++) {
    for (const x of [0, DIMS.xStuds]) {
      lines.push({ axis: 'z', plane, x, from: [x, box.y0 * PLATE, plane], to: [x, box.y1 * PLATE, plane] });
    }
  }
  return lines;
}

/** 某一机位看得见的侧脸：与 `boundary-evidence` 的 MIN_FACING 取同一阈值。 */
function visibleLines(seams, dir) {
  const lines = [];
  for (const seam of seams) {
    const facing = seam.axis === 'x' ? (seam.z === 0 ? -dir[2] : dir[2]) : (seam.x === 0 ? -dir[0] : dir[0]);
    if (facing >= 0.35) lines.push({ from: seam.from, to: seam.to });
  }
  return lines;
}

/** 准备一次：引导基线 → 找探针 → 用基线自身的投影把细缝画进带缝照片集。 */
async function prepare() {
  const baseline = await unpromptedBaseline(FLAT_DIR);
  const probe = findProbe(baseline);
  assert.ok(probe, `${DIMS_STR} 合成控制里应有一枚「框只盖住一部分」的顶层普通砖，否则扩区通路没有可采纳的形态`);

  const projected = {};
  for (const az of AZIMUTHS) {
    const view = baseline.grid.colorViews.find((v) => v.photoId === photoId(az));
    assert.ok(view, `${photoId(az)} 必须带回过相机/掩膜（grid.colorViews）`);
    const project = (p) => baseline.grid.projectVoxelToView(p[0], p[1], p[2], view, (t) => t);
    writePhoto(SEAM_DIR, az, { project, seams: visibleLines(probe.seams, view.cam.dir) });
    // 合成控制自洽核对：投影出的长方体角点 bbox 必须就是画出来的那个矩形。
    const pts = [];
    for (let i = 0; i < 8; i++) {
      pts.push(project([(i & 1) ? DIMS.xStuds : 0, ((i >> 1) & 1) ? DIMS.yPlates * PLATE : 0, ((i >> 2) & 1) ? DIMS.zStuds : 0]));
    }
    const rect = rectOf(az);
    projected[az] = Math.max(
      Math.abs(Math.min(...pts.map((p) => p[0])) - rect.x0),
      Math.abs(Math.max(...pts.map((p) => p[0])) - (rect.x0 + rect.w)),
      Math.abs(Math.min(...pts.map((p) => p[1])) - rect.y0),
      Math.abs(Math.max(...pts.map((p) => p[1])) - (rect.y0 + rect.h)),
    );
  }
  return { baseline, probe, projected };
}

/** 懒加载 + 缓存：每个重活只在第一个用到它的用例里跑一次。 */
const memo = (fn) => { let p = null; return () => (p ??= fn()); };
const prep = memo(prepare);

/** 同一个请求（正例）跑两遍：第二遍只用于「重复运行确定性」。 */
const positiveRuns = memo(async () => {
  const { probe } = await prep();
  const outPath = path.join(TMP, 'gen-positive.mjs');
  const args = {
    photosPath: relPhotos(SEAM_DIR), dir: relDir(SEAM_DIR), outPath: path.relative(ROOT, outPath).replace(/\\/g, '/'),
    dims: DIMS_STR, partAccurate: true, localSearch: true, expandToParts: true,
    observations: localObservations([probe.surface]),
  };
  const run = async () => {
    const res = await callTool('scaffold_generate', args);
    assert.equal(res.rpcError, null, '合法请求不得走 JSON-RPC 错误');
    assert.equal(res.sc?.ok, true, `scaffold_generate 失败：${res.sc?.code} ${res.sc?.error}`);
    return { sc: res.sc, outPath, bytes: fs.readFileSync(outPath, 'utf8') };
  };
  const first = await run();
  const second = await run();
  return { first, second };
});

/** 反例：同一几何、同一轮廓、同一掩膜，只把细缝去掉。 */
const flatRun = memo(async () => {
  const { probe } = await prep();
  const outPath = path.join(TMP, 'gen-flat.mjs');
  const res = await callTool('scaffold_generate', {
    photosPath: relPhotos(FLAT_DIR), dir: relDir(FLAT_DIR), outPath: path.relative(ROOT, outPath).replace(/\\/g, '/'),
    dims: DIMS_STR, partAccurate: true, localSearch: true, expandToParts: true,
    observations: localObservations([probe.surface]),
  });
  assert.equal(res.rpcError, null, '反例不得走 JSON-RPC 错误');
  assert.equal(res.sc?.ok, true, `反例请求失败：${res.sc?.code} ${res.sc?.error}`);
  return { sc: res.sc, outPath };
});

/** 同一套无缝图、只是没有局部清单的未提示 MCP 基线脚手架：反例成品的对照物。 */
const unpromptedMcp = memo(async () => {
  const outPath = path.join(TMP, 'gen-baseline.mjs');
  const res = await callTool('scaffold_generate', {
    photosPath: relPhotos(FLAT_DIR), dir: relDir(FLAT_DIR), outPath: path.relative(ROOT, outPath).replace(/\\/g, '/'),
    dims: DIMS_STR, partAccurate: true,
  });
  assert.equal(res.rpcError, null, '未提示基线不得走 JSON-RPC 错误');
  assert.equal(res.sc?.ok, true, `未提示基线请求失败：${res.sc?.code} ${res.sc?.error}`);
  return { sc: res.sc, ...runScaffold(outPath, 'baseline.brick.json') };
});

/** 真跑一次生成的脚手架（唯一一处执行入口；`windowsHide` 不开黑窗）。 */
function runScaffold(outPath, name) {
  const modelOut = path.join(TMP, name);
  const stdout = execFileSync(process.execPath, [outPath, '--out', modelOut],
    { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return { run: JSON.parse(stdout.trim().split('\n').pop()), product: JSON.parse(fs.readFileSync(modelOut, 'utf8')), stdout };
}

/** 正例、反例各只回放一次。 */
const replay = memo(async () => runScaffold((await positiveRuns()).first.outPath, 'replay.brick.json'));
const flatReplay = memo(async () => runScaffold((await flatRun()).outPath, 'flat.brick.json'));

/** 逐件签名：任务要求比对的那几项（生成时间戳、脚本路径不在内）。 */
const partSignature = (p) => JSON.stringify([p.id, p.part, p.at, p.rot ?? 0, p.up ?? '+y', p.snot ?? 0, p.color, p.step ?? null]);
const sortedSignatures = (parts) => parts.map(partSignature).sort();

const rowOf = (sc) => sc.partAccurate?.observationPriors?.search?.regions?.[0];

// ───────────────────────── 1) 合成控制自洽 ─────────────────────────

test('合成控制自洽：未提示基线是分层长方体，投影角点就是画出的轮廓矩形', async () => {
  const { baseline, probe, projected } = await prep();
  const kinds = baseline.model.parts.map((p) => CATALOG.parts[p.part].kind);
  assert.ok(kinds.every((k) => ['brick', 'plate', 'round', 'tile'].includes(k)), `基线应只由规则件构成：${kinds.join(',')}`);
  assert.deepEqual({ ...baseline.grid.dims }, DIMS, '雕刻网格必须等于声明的 dims');
  assert.equal(baseline.grid.colorViews.length, AZIMUTHS.length, '四个平视机位都必须带出相机与掩膜');
  for (const az of AZIMUTHS) {
    assert.ok(projected[az] <= 1.5, `${photoId(az)} 的投影角点与实际画出的轮廓矩形偏差 ${projected[az]}px（合成控制必须自洽）`);
  }
  // 探针件与提示区都是推导来的（见 findProbe）。
  assert.equal(CATALOG.parts[probe.part.part].kind, 'brick');
  assert.equal(probe.surface.kind, 'round');
  assert.ok(probe.row.hits > 0 && probe.row.examined > 0, `探针必须真的命中并枚举过候选：${JSON.stringify(probe.row)}`);
  assert.equal(probe.row.applied, false);
  assert.equal(probe.row.reason, 'insufficient-visual-evidence', '无缝照片下探针必须先被照片证据挡住');
  assert.equal(probe.row.expansion.extraCells, 1, 'extraCells 是超出框的 XZ 占地格数');
  assert.deepEqual(probe.row.expansion.sourceIds, [probe.part.id]);
});

// ───────────────────────── 2) 正例：真的采纳一次扩展替换 ─────────────────────────

test('带缝照片下 MCP 真的采纳扩展替换：visual.supported/extraCells/removed+added 全部为真', async () => {
  const { probe, baseline } = await prep();
  const { sc } = (await positiveRuns()).first;
  const op = sc.partAccurate.observationPriors;
  const search = op.search;
  assert.equal(search.attempted, 1);
  assert.equal(search.accepted, 1, `应恰好采纳一处：${JSON.stringify(search.regions)}`);
  assert.equal(op.applied, true);

  const row = rowOf(sc);
  assert.equal(row.id, probe.surface.id);
  assert.equal(row.kind, probe.surface.kind);
  assert.equal(row.applied, true, `正例必须真的采纳（实际 ${row.reason}）：${JSON.stringify(row.expansion?.visual)}`);
  assert.equal(row.reason, 'accepted');
  assert.equal(row.hits, probe.row.hits, '命中数不得因画缝而改变');

  // 真实拆合：被替换的就是探针件，新增件非空且全部真的在成品里。
  assert.deepEqual(row.removedIds, [probe.part.id]);
  assert.ok(row.addedIds.length >= 2, '一颗 1×n 砖应被拆成多颗小件');
  assert.equal(new Set(row.addedIds).size, row.addedIds.length, '新增 id 不得重复');
  assert.ok(row.addedIds.every((id) => typeof id === 'string' && id && !baseline.model.parts.some((p) => p.id === id)));

  // 扩区诊断：真实超出 1 格，且来源只有直接命中的原件。
  assert.equal(row.expansion.extraCells, 1);
  assert.deepEqual(row.expansion.sourceIds, [probe.part.id], 'sourceIds 只能是原框直接命中的原件');
  const visual = row.expansion.visual;
  assert.equal(visual.supported, true, `照片支持必须为真：${JSON.stringify(visual?.diagnostics?.groups)}`);
  assert.equal(visual.reason, 'supported');
  assert.ok(visual.score > 0 && visual.score <= 1, `分数必须在 (0,1]：${visual.score}`);
  assert.ok(visual.views >= 1, '至少要有一个视角真正量到');
  assert.ok(visual.diagnostics.newSeams > 0, '被采纳就必须真的存在新增接缝');
  assert.deepEqual(visual.diagnostics.groups.map((g) => g.state).filter((s) => s !== 'supported'), [],
    '每一条独立新增接缝都必须有照片证据');
  assert.equal(visual.diagnostics.contradictingViews, 0, '证据视角不得互相矛盾');
  assert.equal(visual.diagnostics.flat, 0, '证据视角里不得量到「平区」');
  assert.ok(fs.existsSync((await positiveRuns()).first.outPath), '脚手架必须真的写出来');
});

// ───────────────────────── 3) 脚本回放 + id / 未改件守恒 ─────────────────────────

test('生成脚本回放：被替换 id 消失、新增 id 出现、未涉及件逐字段不变、占地逐格守恒', async () => {
  const { baseline, probe } = await prep();
  const { sc } = (await positiveRuns()).first;
  const row = rowOf(sc);

  const { run, product, stdout } = await replay();
  assert.equal(run.ok, true, `脚手架执行失败：${stdout}`);
  assert.equal(product.parts.length, sc.visualHull.parts, '产物件数必须等于回包拟合件数');
  assert.equal(run.parts, product.parts.length);

  const byId = new Map(product.parts.map((p) => [p.id, p]));
  assert.equal(byId.size, product.parts.length, '产物不得出现重复件号');
  assert.equal(byId.has(probe.part.id), false, `被替换的 ${probe.part.id} 不得出现在产物里`);
  for (const id of row.addedIds) assert.ok(byId.has(id), `回包新增的 ${id} 必须在产物里`);

  // 未涉及的件：id / 件号 / 颜色 / 位置 / 旋转 / step 逐字段不变。
  const removed = new Set(row.removedIds);
  for (const before of baseline.model.parts) {
    if (removed.has(before.id)) continue;
    const after = byId.get(before.id);
    assert.ok(after, `未涉及的零件 ${before.id} 必须保留同一个 id`);
    assert.equal(partSignature(after), partSignature(before), `未涉及的零件 ${before.id} 不得被改动`);
  }
  assert.equal(product.parts.length, baseline.model.parts.length - removed.size + row.addedIds.length,
    '件数守恒：基线 − 移除 + 新增');

  // 占地守恒：新增件的体素格并集必须与原件的体素格并集逐格相同（同层同高重铺）。
  const before = [...cellsOf(probe.part)].sort();
  const after = row.addedIds.flatMap((id) => [...cellsOf(byId.get(id))]).sort();
  assert.deepEqual(after, before, '替换前后占格必须逐格相同');
  const addedColors = new Set(row.addedIds.map((id) => byId.get(id).color));
  assert.deepEqual([...addedColors], [probe.part.color], '新增件必须沿用被替换件的颜色');
  const addedSteps = new Set(row.addedIds.map((id) => byId.get(id).step ?? null));
  assert.deepEqual([...addedSteps], [probe.part.step ?? null], '新增件必须沿用被替换件的步序');
  // 框内格换成目标家族、框外补格保留原件家族（17-D 硬规则），逐格核验。
  const region = probe.surface.region;
  const range = (v) => (Array.isArray(v) ? v : [v, v]);
  const [x0, x1] = range(region.x), [y0, y1] = range(region.y), [z0, z1] = range(region.z);
  const inBox = (x, y, z) => x >= x0 && x <= x1 && y >= y0 && y <= y1 && z >= z0 && z <= z1;
  const originalKind = CATALOG.parts[probe.part.part].kind;
  for (const id of row.addedIds) {
    const kind = CATALOG.parts[byId.get(id).part].kind;
    for (const cell of cellsOf(byId.get(id))) {
      const [x, y, z] = cell.split(',').map(Number);
      const expected = inBox(x, y, z) ? 'round' : originalKind;
      assert.equal(kind, expected, `${id} 的格 ${cell} 应用 ${expected}，实际 ${kind}`);
    }
  }
  // 本夹具的预期形状：框内 2 格各一颗 1×1 圆件，框外 1 格一颗同族 1×1 砖。
  const addedKinds = row.addedIds.map((id) => CATALOG.parts[byId.get(id).part].kind).sort();
  assert.deepEqual(addedKinds, ['brick', 'round', 'round'], `正例应为 2 个 round + 1 个 brick（实际 ${addedKinds}）`);
});

// ───────────────────────── 4) 物理校验：零错误、单一连通、无结构告警 ─────────────────────────

test('产物通过 validate(seamAudit, motionAudit)：零错误、单一连通、无结构告警', async () => {
  const { baseline } = await prep();
  const { sc } = (await positiveRuns()).first;
  const { product } = await replay();
  const report = validate(product, CATALOG, { seamAudit: true, motionAudit: true });
  assert.equal(report.ok, true, `物理校验失败：${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
  assert.equal(report.stats.connectedComponents, 1, '产物必须是单一连通刚体');
  assert.deepEqual(report.warnings.filter((w) => !['format', 'step-order'].includes(w.code)), [],
    '产物不得引入新的结构审计告警');
  // 基线自身也必须是可用的（否则「搜索器在基线不安全时一律不动」会让本用例失去意义）。
  const baseReport = validate(baseline.model, CATALOG, { seamAudit: true, motionAudit: true });
  assert.equal(baseReport.ok, true);
  assert.equal(baseReport.stats.connectedComponents, 1);
  assert.ok(sc.visualHull.parts > baseline.model.parts.length, '采纳扩展后件数应增加');
});

// ───────────────────────── 5) 反例：同几何、无缝 ─────────────────────────

test('同一几何的无缝反例：物理上一样可行，但照片没有缝 → 一件都不采纳，成品等于未提示基线', async () => {
  const { baseline, probe } = await prep();
  const { sc } = await flatRun();
  const op = sc.partAccurate.observationPriors;
  const row = rowOf(sc);

  assert.equal(op.applied, false, '没有照片证据时不得采纳');
  assert.equal(op.search.accepted, 0);
  assert.equal(row.id, probe.surface.id);
  assert.equal(row.applied, false);
  assert.equal(row.reason, 'insufficient-visual-evidence',
    `无缝反例的原因码必须是 insufficient-visual-evidence（实际 ${row.reason}）`);
  assert.deepEqual([row.removedIds, row.addedIds], [[], []], '未采纳区域不得报告任何改动');
  // 关键：不是「没东西可扩」，而是「扩过、被照片否掉」。
  assert.equal(row.expansion.extraCells, 1);
  assert.deepEqual(row.expansion.sourceIds, [probe.part.id]);
  assert.ok(row.examined > 0, '物理可行候选必须真的试过并计分');
  assert.equal(row.expansion.visual.supported, false);
  assert.equal(row.expansion.visual.reason, 'flat-region', `无缝时照片应判「平区」（实际 ${row.expansion.visual.reason}）`);
  assert.equal(row.expansion.visual.score, 0);
  assert.equal(row.expansion.visual.diagnostics.strong, 0);
  assert.equal(row.expansion.visual.diagnostics.flat, row.expansion.visual.diagnostics.measured,
    '量到的每一条接缝都应是平的');
  // 模型原样保留：件数与未提示基线相同，且逐区原因落进 warnings。
  assert.equal(sc.visualHull.parts, baseline.model.parts.length, '未采纳时必须保留无提示基线');
  assert.equal(op.surfaceHintHits.round ?? 0, 0, '未采纳时不得报告采纳命中');
  const warning = op.warnings.find((w) => w.id === probe.surface.id);
  assert.ok(warning, '未采纳的区域必须留下逐区原因');
  assert.equal(warning.code, 'obs-local-insufficient-visual-evidence');
  assert.equal(sc.observations?.version, 2, '既有 observations 回包段必须保留');

  // 真实执行反例脚手架，并与「同一套无缝图、只是没有局部清单」的未提示 MCP 基线成品逐件比对：
  // 回包说「一件都没动」，成品也必须真的与原件一致（只忽略生成时间戳与脚本路径）。
  const { product: flatProduct } = await flatReplay();
  const { product: baselineProduct } = await unpromptedMcp();
  assert.equal(flatProduct.parts.length, baselineProduct.parts.length, '反例成品件数必须等于未提示基线成品');
  assert.deepEqual(sortedSignatures(flatProduct.parts), sortedSignatures(baselineProduct.parts),
    `反例成品必须与未提示基线逐件相同：${JSON.stringify({ flat: sortedSignatures(flatProduct.parts), baseline: sortedSignatures(baselineProduct.parts) })}`);
  assert.deepEqual(sortedSignatures(flatProduct.parts), sortedSignatures(baseline.model.parts),
    '反例成品还必须等于本次未提示基线自身拟合出的零件');
  assert.equal(new Set(flatProduct.parts.map((p) => p.id)).size, flatProduct.parts.length, '反例成品不得出现重复件号');
});

// ───────────────────────── 6) 确定性 ─────────────────────────

test('同一请求重复运行：逐区记录与生成脚手架一致（仅生成时间戳不同）', async () => {
  const { first, second } = await positiveRuns();
  // 生产脚手架会把生成时间写进注释与 meta.scaffold.generatedAt：那是时间戳，不是求解结果。
  const stamp = (text) => text
    .replace(/^\/\/ 生成时间 : .*$/gm, '// 生成时间 : <ts>')
    .replace(/generatedAt: "[^"]*"/g, 'generatedAt: "<ts>"');
  assert.equal(stamp(second.bytes), stamp(first.bytes), '除生成时间戳外脚手架脚本必须逐字节确定');
  assert.deepEqual(JSON.parse(JSON.stringify(rowOf(second.sc))), JSON.parse(JSON.stringify(rowOf(first.sc))),
    '逐区搜索记录必须逐字段确定');
});
