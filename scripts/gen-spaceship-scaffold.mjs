#!/usr/bin/env node
// ============================================================================
// BrickKit 自动脚手架（由 node cli/brickkit.mjs scaffold 生成；头注释由生成器维护）
// 模型名   : -
// 生成时间 : 2026-11-18T11:10:00.261Z
// 诊断输入 : out/spaceship/spaceship.photos.json（纯照片模式 · 尺寸由基准模型反解）
// 求解尺寸 : 13 格(X) x 22 格(Z) x 15 片(Y)  —— 来自 dimensionSolver 三向比例反解（四舍五入到整数格）
// 对称模板 : none —— 检出旋转对称（radial-4）但中心奇偶不一致（13x22）且轴向镜像度 0 < 0.85，不给四臂模板（仅注释）
// 接缝风险 : 检出（断连件对 150 组，垂直通缝 4 条，局部窗口 ±6 片） -> 顶盖改用 b.interlockedCross(...) 交错穿芯咬合；铺砖层已按 parity 正交交替
// 错缝策略 : 相邻砖层主方向正交交替（偶数层长边沿 X / 奇数层长边沿 Z），同一条竖向平面上的砖缝不会在上下层共面对顶 —— 杜绝共面垂直通缝；顶盖十字再用 interlockedCross 穿芯锁死外臂。
// Visual Hull : 已启用（体素雕刻拟合 30 件零件，含色彩投票 / 4 向斜坡 / 错缝咬合，优先按层输出）
// 中央孔洞 : 未检出（edge-connected-background），逐层实心铺砌
// 层带形状 : band 10=interlocked-cross
// ----------------------------------------------------------------------------
// 分层色带（实拍高度分带 -> 自底向上的 Y 片区间 / 目标宽度 / LDraw 主色）：
//   band  1  y[14..15] 片  目标宽 9/13 格  主色 14(橙黄)  候选色 14/25/191  实拍宽差 +5.32 格  [形状: box]
//     候选砖（宽度 ≤ 9 格，可直接替换占位砖号）：3001(4×2) 3002(3×2) 3003(2×2) 3010(4×1) 3622(3×1) 3004(2×1) 3004(1×2) 3005(1×1)
//   band  2  y[12..14] 片  目标宽 9/13 格  主色 14(橙黄)  候选色 14/25/191  实拍宽差 +5.56 格  [形状: box]
//     候选砖（宽度 ≤ 9 格，可直接替换占位砖号）：3001(4×2) 3002(3×2) 3003(2×2) 3010(4×1) 3622(3×1) 3004(2×1) 3004(1×2) 3005(1×1)
//   band  3  y[11..12] 片  目标宽 10/13 格  主色 1(蓝)  候选色 1/73/272  实拍宽差 +6.05 格  [形状: box]
//     候选砖（宽度 ≤ 10 格，可直接替换占位砖号）：3001(4×2) 3002(3×2) 3003(2×2) 3010(4×1) 3622(3×1) 3004(2×1) 3004(1×2) 3005(1×1)
//   band  4  y[9..11] 片  目标宽 13/13 格  主色 1(蓝)  候选色 1/73/272  实拍宽差 +8 格  [形状: box]
//     候选砖（宽度 ≤ 13 格，可直接替换占位砖号）：3001(4×2) 3002(3×2) 3003(2×2) 3010(4×1) 3622(3×1) 3004(2×1) 3004(1×2) 3005(1×1)
//   band  5  y[8..9] 片  目标宽 10/13 格  主色 1(蓝)  候选色 1/73/272  实拍宽差 +6.46 格  [形状: box]
//     候选砖（宽度 ≤ 10 格，可直接替换占位砖号）：3001(4×2) 3002(3×2) 3003(2×2) 3010(4×1) 3622(3×1) 3004(2×1) 3004(1×2) 3005(1×1)
//   band  6  y[6..8] 片  目标宽 7/13 格  主色 1(蓝)  候选色 1/73/272  实拍宽差 +4.1 格  [形状: box]
//     候选砖（宽度 ≤ 7 格，可直接替换占位砖号）：3001(4×2) 3002(3×2) 3003(2×2) 3010(4×1) 3622(3×1) 3004(2×1) 3004(1×2) 3005(1×1)
//   band  7  y[5..6] 片  目标宽 7/13 格  主色 1(蓝)  候选色 1/73/272  实拍宽差 +4.1 格  [形状: box]
//     候选砖（宽度 ≤ 7 格，可直接替换占位砖号）：3001(4×2) 3002(3×2) 3003(2×2) 3010(4×1) 3622(3×1) 3004(2×1) 3004(1×2) 3005(1×1)
//   band  8  y[3..5] 片  目标宽 2/13 格  主色 1(蓝)  候选色 1/73/272  实拍宽差 +1.02 格  [形状: box]
//     候选砖（宽度 ≤ 2 格，可直接替换占位砖号）：3003(2×2) 3004(2×1) 3004(1×2) 3005(1×1)
//   band  9  y[2..3] 片  目标宽 2/13 格  主色 1(蓝)  候选色 1/73/272  实拍宽差 +0.69 格  [形状: box]
//     候选砖（宽度 ≤ 2 格，可直接替换占位砖号）：3003(2×2) 3004(2×1) 3004(1×2) 3005(1×1)
//   band 10  y[0..2] 片  目标宽 2/13 格  主色 1(蓝)  候选色 1/73/272  实拍宽差 +0.69 格  [形状: interlocked-cross]
//     候选砖（宽度 ≤ 2 格，可直接替换占位砖号）：3003(2×2) 3004(2×1) 3004(1×2) 3005(1×1)
//     形状判定：交错咬合十字（置信度 0.55）
//     判据：顶/底正交截面呈「中心核 + 四向悬臂」：中心填充 1、四角填充 0、对角/主臂半径比 0.678（≤0.68 即四角留空）、包围盒填充 0.442 → 用 b.interlockedCross(...) 交替穿芯咬合，而不是实心铺满
// ----------------------------------------------------------------------------
// 用法：node out/spaceship/scaffold.mjs [--out 自定义输出路径] [--model-out 自定义 .brick.json 路径]
// 注意：脚本通过 import.meta.url 反查仓库根并 import ../src/core/builder.js，因此**必须位于 brickkit 仓库内**运行；
//       仓库外的脚本请用 BRICKKIT_ROOT 指向仓库根，或先 cp 回仓库 scripts/ 下再执行。
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 从脚本所在目录向上寻找仓库根（catalog/parts.json），也可用 BRICKKIT_ROOT 覆盖；
// 因此本脚本放在 scripts/、out/ 或仓库内任意子目录都能直接运行（不依赖 cwd）。
const ROOT = (() => {
  if (process.env.BRICKKIT_ROOT) return path.resolve(process.env.BRICKKIT_ROOT);
  let dir = HERE;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'catalog', 'parts.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  throw new Error('找不到 brickkit 仓库根（catalog/parts.json）：本脚手架脚本必须位于 brickkit 仓库内运行（可放在 scripts/ 或 out/ 等任意子目录），或设置环境变量 BRICKKIT_ROOT 指向仓库根。当前脚本位置：' + HERE);
})();
if (!fs.existsSync(path.join(ROOT, "src", "core", "builder.js"))) {
  throw new Error('仓库根 ' + ROOT + ' 下找不到 src/core/builder.js：脚手架脚本只能在 brickkit 仓库内执行（或把 BRICKKIT_ROOT 指向真实仓库根）');
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const { createBuilder } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'builder.js')).href);
const catalog = {
  parts: readJson(path.join(ROOT, 'catalog', 'parts.json')).parts,
  colors: readJson(path.join(ROOT, 'catalog', 'colors.json')).colors,
};

const argv = process.argv.slice(2);
const argOf = (key) => {
  const i = argv.indexOf('--' + key);
  return i >= 0 ? argv[i + 1] : undefined;
};

// ===================== 诊断反解出的尺寸与分层骨架 =====================
// 尺寸来源：dimensionSolver 三向比例反解后四舍五入到整数格
const SOLVED = {"xStuds":13,"zStuds":22,"yPlates":15};
const SOLVED_RAW = {"xStuds":12.85,"zStuds":21.73,"yPlates":15}; // 诊断反解的原始格数（未取整）

// 分层色带：[yStart..yEnd] 为 Y 片区间（自底向上），widthStuds 为实拍目标宽度格数
const BANDS = [
  { band: 1, yStart: 14, yEnd: 15, widthStuds: 9, color: 14, colorName: "橙黄", colorCandidates: [14,25,191] },
  { band: 2, yStart: 12, yEnd: 14, widthStuds: 9, color: 14, colorName: "橙黄", colorCandidates: [14,25,191] },
  { band: 3, yStart: 11, yEnd: 12, widthStuds: 10, color: 1, colorName: "蓝", colorCandidates: [1,73,272] },
  { band: 4, yStart: 9, yEnd: 11, widthStuds: 13, color: 1, colorName: "蓝", colorCandidates: [1,73,272] },
  { band: 5, yStart: 8, yEnd: 9, widthStuds: 10, color: 1, colorName: "蓝", colorCandidates: [1,73,272] },
  { band: 6, yStart: 6, yEnd: 8, widthStuds: 7, color: 1, colorName: "蓝", colorCandidates: [1,73,272] },
  { band: 7, yStart: 5, yEnd: 6, widthStuds: 7, color: 1, colorName: "蓝", colorCandidates: [1,73,272] },
  { band: 8, yStart: 3, yEnd: 5, widthStuds: 2, color: 1, colorName: "蓝", colorCandidates: [1,73,272] },
  { band: 9, yStart: 2, yEnd: 3, widthStuds: 2, color: 1, colorName: "蓝", colorCandidates: [1,73,272] },
  { band: 10, yStart: 0, yEnd: 2, widthStuds: 2, color: 1, colorName: "蓝", colorCandidates: [1,73,272] },
];

// 砖层（3 片高）：相邻层正交交替 —— 偶数层主方向沿 X（长边沿 x、2 格宽条带沿 z 排列），
//   奇数层主方向沿 Z（长边沿 z、条带沿 x 排列）。相邻层正交交替后，同一条竖向平面上的砖缝
//   不会在上下层共面对顶，从根源杜绝共面垂直通缝（旧版全部同向 + pattern A/B 微错位仍会留缝）。
//   同时保留 pattern A/B 交替，double safety：A 层 z 向 2 格带从 0 起、B 层 z 向首带缩为 1 格。
const COURSES = [
  // 层 layer1 | y[0..3) 片 | 实拍带宽 2x22 格 | LDraw 主色 1(蓝) | parity 0（主方向 X：长边沿 x） | [形状: interlocked-cross]
  //   候选砖号（宽 ≤ 2 格）：3003 3004 3005
  { y: 0, x0: 5, z0: 0, w: 2, d: 22, color: 1, band: 10, module: "layer1", parity: 0, mainAxis: "x", pattern: "A", candidateParts: ["3003","3004","3005"], shapeHint: "interlocked-cross", hole: null, cap: null },
  // 层 layer2 | y[3..6) 片 | 实拍带宽 2x22 格 | LDraw 主色 1(蓝) | parity 1（主方向 Z：长边沿 z） | [形状: box]
  //   候选砖号（宽 ≤ 2 格）：3003 3004 3005
  { y: 3, x0: 5, z0: 0, w: 2, d: 22, color: 1, band: 8, module: "layer2", parity: 1, mainAxis: "z", pattern: "B", candidateParts: ["3003","3004","3005"], shapeHint: "box", hole: null, cap: null },
  // 层 layer3 | y[6..9) 片 | 实拍带宽 2x22 格 | LDraw 主色 1(蓝) | parity 0（主方向 X：长边沿 x） | [形状: box]
  //   候选砖号（宽 ≤ 2 格）：3003 3004 3005
  { y: 6, x0: 5, z0: 0, w: 2, d: 22, color: 1, band: 6, module: "layer3", parity: 0, mainAxis: "x", pattern: "A", candidateParts: ["3003","3004","3005"], shapeHint: "box", hole: null, cap: null },
  // 层 layer4 | y[9..12) 片 | 实拍带宽 2x22 格 | LDraw 主色 1(蓝) | parity 1（主方向 Z：长边沿 z） | [形状: box]
  //   候选砖号（宽 ≤ 2 格）：3003 3004 3005
  { y: 9, x0: 5, z0: 0, w: 2, d: 22, color: 1, band: 4, module: "layer4", parity: 1, mainAxis: "z", pattern: "B", candidateParts: ["3003","3004","3005"], shapeHint: "box", hole: null, cap: null },
  // 层 layer5 | y[12..15) 片 | 实拍带宽 2x22 格 | LDraw 主色 14(橙黄) | parity 0（主方向 X：长边沿 x） | [形状: box]
  //   候选砖号（宽 ≤ 2 格）：3003 3004 3005
  { y: 12, x0: 5, z0: 0, w: 2, d: 22, color: 14, band: 2, module: "layer5", parity: 0, mainAxis: "x", pattern: "A", candidateParts: ["3003","3004","3005"], shapeHint: "box", hole: null, cap: null },
];

// 接缝风险（seamDiagnosis）：true —— 顶盖十字走 interlockedCross 穿芯咬合（builder 无此原语时自动降级为 diagonalQuad/orthoQuad）
const SEAM_RISK = true;

// 顶部余数薄板（Y 片 % 3 的部分，铺在顶盖平台或顶层带宽上）
// 候选薄板件：3020(4×2) 3021(3×2) 3022(2×2) 3023(2×1) 3023(1×2) 3024(1×1)
const TOP_PLATES = [];

// 顶/底正交图中央孔洞结论（用于人工核对是否该保留内腔）
const ORTHO_HOLE = {"present":false,"reason":"edge-connected-background"};

// ===================== 标准件铺砌表（按面积降序，贪心铺满不留缝）=====================
const BRICK_TILES = [["3001",4,2,0],["3002",3,2,0],["3003",2,2,0],["3010",4,1,0],["3622",3,1,0],["3004",2,1,0],["3004",1,2,90],["3005",1,1,0]];
const PLATE_TILES = [["3020",4,2,0],["3021",3,2,0],["3022",2,2,0],["3023",2,1,0],["3023",1,2,90],["3024",1,1,0]];

// 分行铺砌：pattern A 为顺砌；pattern B 的 z 向首带缩为 1 格、x 向首段避让 4 长件。
// mainAxis 决定本层的主方向：
//   "x" —— 长边沿 x，2 格宽条带沿 z 排列（默认，pattern A/B 的错位都在这套坐标里生效）；
//   "z" —— 长边沿 z，2 格宽条带沿 x 排列（等价于把整层绕竖直轴转 90°，是相邻层正交交替的实现方式）。
// 相邻层 mainAxis 交替后，同一竖向平面上的砖缝不会共面对顶 —— 这是「杜绝共面垂直通缝」的关键。
function tileRect(opts) {
  const W = Math.max(1, Math.round(opts.w));
  const D = Math.max(1, Math.round(opts.d));
  const pieces = opts.pieces || BRICK_TILES;
  const pattern = opts.pattern || "A";
  const mainAxis = opts.mainAxis === "z" ? "z" : "x";
  const hole = opts.hole || null;
  // 主方向为 z 时把整层转置后再铺：逻辑坐标 (u,v) = (z,x)，最后再转回世界坐标。
  // 这样「条带沿 v 排列、长边沿 u」的统一算法对两个主方向都成立，只需交换输出坐标与 rot。
  const Wl = mainAxis === "x" ? W : D;
  const Dl = mainAxis === "x" ? D : W;
  const occ = [];
  for (let z = 0; z < Dl; z++) occ.push(new Array(Wl).fill(false));
  if (hole) {
    const hx0 = Math.max(0, Math.round(mainAxis === "x" ? hole.x : hole.z));
    const hz0 = Math.max(0, Math.round(mainAxis === "x" ? hole.z : hole.x));
    const hx1 = Math.min(Wl, Math.round((mainAxis === "x" ? hole.x : hole.z) + (mainAxis === "x" ? hole.w : hole.d)));
    const hz1 = Math.min(Dl, Math.round((mainAxis === "x" ? hole.z : hole.x) + (mainAxis === "x" ? hole.d : hole.w)));
    for (let z = hz0; z < hz1; z++) for (let x = hx0; x < hx1; x++) occ[z][x] = true;
  }
  const byDepth = new Map();
  for (const p of pieces) {
    if (!byDepth.has(p[2])) byDepth.set(p[2], []);
    byDepth.get(p[2]).push(p);
  }
  for (const list of byDepth.values()) list.sort((a, b) => b[1] - a[1]);
  const unit = pieces.find((p) => p[1] === 1 && p[2] === 1) || pieces[pieces.length - 1];
  const bands = [];
  // 条带切分：pattern A 从 0 起按 2 格宽顺砌；pattern B 的**首带缩为 1 格宽**，
  // 于是 B 的横向条带边界整体比 A 右移 1 格（A: 0,2,4,... ；B: 1,3,5,...）。
  // 配合 mainAxis 正交交替（A 沿 x / B 沿 z），A 层的沿轴接缝与 B 层的横向边界必然错开，
  // 不会在同一竖向平面上一路对顶成共面垂直通缝。
  let zb = 0;
  if (pattern === "B" && Dl > 1) { bands.push([0, 1]); zb = 1; }
  while (zb < Dl) { const e = Math.min(Dl, zb + 2); bands.push([zb, e]); zb = e; }
  const out = [];
  const fits = (pw, pd, x, z0) => {
    if (x + pw > Wl || z0 + pd > Dl) return false;
    for (let dz = 0; dz < pd; dz++) for (let dx = 0; dx < pw; dx++) if (occ[z0 + dz][x + dx]) return false;
    return true;
  };
  const place = (p, x, z0) => {
    const pw = p[1], pd = p[2];
    for (let dz = 0; dz < pd; dz++) for (let dx = 0; dx < pw; dx++) occ[z0 + dz][x + dx] = true;
    // 逻辑坐标 -> 世界坐标：x 主方向原样；z 主方向把 (u,v) 交换并按 z 主方向补 90°
    if (mainAxis === "x") out.push({ part: p[0], x: x, z: z0, w: pw, d: pd, rot: p[3] });
    else out.push({ part: p[0], x: z0, z: x, w: pd, d: pw, rot: (p[3] + 90) % 180 });
  };
  for (const band of bands) {
    const z0 = band[0], depth = band[1] - band[0];
    const list = byDepth.get(depth) || [];
    let x = 0, first = true;
    while (x < Wl) {
      if (occ[z0][x]) { x++; first = false; continue; }
      let chosen = null;
      for (const p of list) {
        // pattern B 的每条条带首段都避开 4 长件（改用 3 长件），于是Along 轴的竖缝整体右移 1 格；
        // 配合 mainAxis 正交交替，A 层与 B 层的沿轴接缝、横向接缝就都不在同一平面上。
        if (first && pattern === "B" && p[1] === 4) continue;
        if (fits(p[1], depth, x, z0)) { chosen = p; break; }
      }
      if (!chosen) chosen = unit;
      place(chosen, x, z0);
      x += chosen[1];
      first = false;
    }
  }
  for (let zz = 0; zz < Dl; zz++) {
    for (let xx = 0; xx < Wl; xx++) { if (!occ[zz][xx]) place(unit, xx, zz); }
  }
  return out;
}

// ===================== 开始搭建 =====================
const b = createBuilder({
  catalog,
  meta: {
    name: "-",
    front: '+z',
    buildScript: "scripts/gen-spaceship-scaffold.mjs",
    photoSet: "out/spaceship/spaceship.photos.json",
    scaffold: { generator: 'brickkit scaffold', generatedAt: "2026-11-18T11:10:00.261Z", solvedDimensions: {"xStuds":13,"zStuds":22,"yPlates":15}, symmetryMode: "none" },
  },
});

let stepNo = 0;
const nextStep = () => ++stepNo;

function placeCourse(c) {
  const step = nextStep();
  // ---- P10 斜坡替换模板（本层 shapeHint 为 slope/cslope 时给出；取消注释前先删掉下方的平砖 tiles 平铺循环）----
  if (c.shapeHint === 'slope' || c.shapeHint === 'cslope') {
    // const SLOPE_PART = c.shapeHint === 'slope' ? '3039' : '11477';  // 线性斜坡用 3039，凸弧用 11477
    // const SLOPE_TILES = [
    //   [SLOPE_PART, 2, 2, 0], [SLOPE_PART, 2, 2, 90],
    //   ['3004', 2, 1, 0], ['3004', 1, 2, 90],   // 2×1 侧向斜坡（外沿收窄 1 格时补缝）
    //   ['3005', 1, 1, 0],   // 1×1 平砖兜底：tileRect 必须有一个 1×1 单元件才能铺满余格
    // ];
    // for (const t of tileRect({ w: c.w, d: c.d, pieces: SLOPE_TILES, pattern: c.pattern, mainAxis: c.mainAxis })) {
    //   // 只有 2×2 槽位换成斜坡件；3004/3005 是为补满余格而铺的平砖，必须保留原件号（否则同层会与斜坡件重叠穿模）
    //   const partNo = (t.w === 2 && t.d === 2) ? SLOPE_PART : t.part;
    //   b.add(partNo, c.color, { at: [c.x0 + t.x, c.y, c.z0 + t.z], rot: t.rot, step, module: c.module, status: 'inferred', note: c.module + ' 斜坡落坡（' + (c.slopeDir || '') + '）' });
    // }
    // 注意：本层若同时带 cap（顶盖十字），取消注释后请把下方的 cap 分支也一并调整（两者会争同一层）。
  }
  if (c.cap) {
    // ---- 顶盖十字：中央平台 + 对称外臂（模板由实拍对称诊断自动选择）----
    // 接缝风险高时改用 b.interlockedCross：外臂与中心核交替穿芯咬合，交界面上必然存在跨缝件，
    // 不再是「两块大砖面对面顶在一起」（v10 灯笼顶盖 y=28..34 的真实缺陷）。
    // **必须做 typeof 检查**：b.interlockedCross 由 builder 侧独立演进，旧构建器上没有这个方法，
    // 此时自动降级为 b.diagonalQuad / b.orthoQuad（仅靠对称放置，不保证穿芯咬合）。
    if (SEAM_RISK && c.cap.interlock && !c.hole && typeof b.interlockedCross === 'function') {
      // 交错穿芯咬合（mode=penetrate）：中心核 = 顶盖中央平台，外臂向核外挑 armLength 格、
      // 多出的 1 格插进核内，于是核内与核外都有实体砖跨过接缝线。
      b.interlockedCross(c.color, {
        center: c.cap.interlock.center, coreSize: c.cap.interlock.coreSize,
        armLength: c.cap.interlock.armLength, y: c.cap.interlock.y, h: c.cap.interlock.h,
        mode: 'penetrate', step, module: c.module, idPrefix: c.module,
      });
      // 中央平台已由 interlockedCross 的穿透层铺满，不再重复铺砌（重复 = 3D 穿模）。
      return;
    }
    if (SEAM_RISK) {
      // 降级分支：builder 上没有 interlockedCross（旧构建器），退回对称放置；
      // 此时**必须**人工补跨缝件（长砖横跨中心核与外臂的交界线）才能消除悬臂断连。
      console.warn('[scaffold] 当前 builder 没有 interlockedCross，顶盖降级为 ' + c.cap.mode + ' 对称放置；请手工补跨缝长砖/板锁死接缝');
    }
    for (const t of tileRect({ w: c.cap.pw, d: c.cap.pd, pieces: BRICK_TILES })) {
      b.add(t.part, c.color, { at: [c.cap.x0 + t.x, c.y, c.cap.z0 + t.z], rot: t.rot, step, module: c.module, status: 'inferred', note: c.module + ' 顶盖中央平台' });
    }
    if (c.cap.mode === 'diagonalQuad') {
      // 四向 45 度对角双轴镜像（D_2 群）：只给 +x 侧基准件，四向坐标由 builder 推导。
      // 单层装饰件（非承力外臂）优先用它 —— 坐标自动落整数格，不会手算出风车偏置。
      b.diagonalQuad(c.cap.part, c.color, {
        at: c.cap.at, center: c.cap.center, stepFn: () => step, module: c.module, status: 'inferred',
        note: '顶盖四向单臂（对角双轴镜像，臂长 ' + c.cap.len + ' 格）',
      });
    } else if (c.cap.mode === 'orthoQuad') {
      // 四向正交 90 度旋转（C4 群）：适用于俯视/仰视正交图 4 重旋转对称
      b.orthoQuad(c.cap.part, c.color, {
        at: c.cap.at, center: c.cap.center, stepFn: () => step, module: c.module, status: 'inferred',
        note: '顶盖四向单臂（正交 90 度旋转，臂长 ' + c.cap.len + ' 格）',
      });
    } else if (c.cap.mode === 'mirror') {
      const src = b.add(c.cap.part, c.color, {
        at: c.cap.at, step, module: c.module, status: 'inferred', note: '顶盖右臂（左臂由 mirror 生成）',
      });
      b.mirror([src.id], { centerX: c.cap.center[0], step });
    }
    return;
  }
  // 铺砖层：c.mainAxis 由 parity 决定（相邻层正交交替）。
  const tiles = tileRect({ w: c.w, d: c.d, hole: c.hole, pattern: c.pattern, mainAxis: c.mainAxis, pieces: BRICK_TILES });
  for (const t of tiles) {
    b.add(t.part, c.color, { at: [c.x0 + t.x, c.y, c.z0 + t.z], rot: t.rot, step, module: c.module, status: 'inferred', note: c.module + ' 第 ' + c.band + ' 色带（主方向 ' + c.mainAxis + '）' });
  }
}

// Visual Hull 拟合零件序列（当多视角掩膜雕刻成功时，直接按砖层自底向上搭建真实外轮廓）
const VISUAL_HULL_PARTS = [{"part":"3005","color":272,"at":[8,0,12],"rot":0,"step":1,"module":"vh-y0"},{"part":"3003","color":288,"at":[7,0,14],"rot":0,"step":1,"module":"vh-y0"},{"part":"3002","color":6,"at":[7,0,16],"rot":90,"step":1,"module":"vh-y0"},{"part":"3622","color":6,"at":[3,0,17],"rot":90,"step":1,"module":"vh-y0"},{"part":"3622","color":6,"at":[8,0,19],"rot":90,"step":1,"module":"vh-y0"},{"part":"3005","color":6,"at":[4,0,20],"rot":0,"step":1,"module":"vh-y0"},{"part":"3005","color":14,"at":[4,3,16],"rot":0,"step":2,"module":"vh-y3"},{"part":"15068","color":14,"at":[3,3,17],"rot":0,"step":2,"module":"vh-y3"},{"part":"3003","color":14,"at":[7,3,17],"rot":0,"step":2,"module":"vh-y3"},{"part":"3005","color":6,"at":[4,3,19],"rot":0,"step":2,"module":"vh-y3"},{"part":"3005","color":6,"at":[8,3,19],"rot":0,"step":2,"module":"vh-y3"},{"part":"3005","color":1,"at":[3,6,1],"rot":0,"step":3,"module":"vh-y6"},{"part":"3004","color":1,"at":[3,9,0],"rot":90,"step":4,"module":"vh-y9"},{"part":"3003","color":1,"at":[7,9,0],"rot":0,"step":4,"module":"vh-y9"},{"part":"3005","color":1,"at":[4,9,1],"rot":0,"step":4,"module":"vh-y9"},{"part":"3003","color":320,"at":[3,9,8],"rot":0,"step":4,"module":"vh-y9"},{"part":"3002","color":320,"at":[7,9,8],"rot":90,"step":4,"module":"vh-y9"},{"part":"3005","color":320,"at":[2,9,9],"rot":0,"step":4,"module":"vh-y9"},{"part":"3005","color":320,"at":[11,9,9],"rot":0,"step":4,"module":"vh-y9"},{"part":"11477","color":320,"at":[11,9,10],"rot":90,"step":4,"module":"vh-y9"},{"part":"3004","color":1,"at":[3,12,0],"rot":90,"step":5,"module":"vh-y12"},{"part":"3003","color":1,"at":[7,12,0],"rot":0,"step":5,"module":"vh-y12"},{"part":"3005","color":1,"at":[4,12,1],"rot":0,"step":5,"module":"vh-y12"},{"part":"15068","color":25,"at":[3,12,8],"rot":180,"step":5,"module":"vh-y12"},{"part":"3005","color":191,"at":[1,12,9],"rot":0,"step":5,"module":"vh-y12"},{"part":"3622","color":191,"at":[7,12,9],"rot":90,"step":5,"module":"vh-y12"},{"part":"15068","color":25,"at":[8,12,9],"rot":90,"step":5,"module":"vh-y12"},{"part":"11477","color":191,"at":[3,12,10],"rot":270,"step":5,"module":"vh-y12"},{"part":"3004","color":191,"at":[3,12,11],"rot":0,"step":5,"module":"vh-y12"},{"part":"3005","color":191,"at":[8,12,11],"rot":0,"step":5,"module":"vh-y12"}];

if (VISUAL_HULL_PARTS.length > 0) {
  for (const p of VISUAL_HULL_PARTS) {
    if (p.step > stepNo) stepNo = p.step;
    b.add(p.part, p.color, { at: p.at, rot: p.rot || 0, step: p.step, module: p.module, status: 'inferred', note: 'visual-hull' });
  }
} else {
  for (const c of COURSES) placeCourse(c);

  // 顶部余数薄板（Y 片 % 3）
  for (const p of TOP_PLATES) {
    const step = nextStep();
    for (const t of tileRect({ w: p.w, d: p.d, pieces: PLATE_TILES })) {
      b.add(t.part, p.color, { at: [p.x0 + t.x, p.y, p.z0 + t.z], rot: t.rot, step, module: 'top-plates', status: 'inferred', note: '顶部余数薄板' });
    }
  }
}

// ===================== TODO：改模处方（convert-diagnose 输出内联）=====================
// 骨架只保证「尺寸/分层/对称/无穿模」正确；零件编号与颜色按下列处方逐条替换后再跑 diff。
// 每条处方给出：优先级 / 影响的 Y 片区间 / 对应的 COURSES module / 宽度偏差 / 层厚告警 / 缺失颜色 / 可用父件凸点。
// ===== TODO[HIGH] 层 [0..15] 片 =====
//    问题：【悬臂断连/垂直通缝告警】检测到 y=[0..15] 处的外伸悬臂与中心主体在交界面处无跨缝咬合（断连件对 150 组（p001↔p002@x=4（绕行 3 跳）、p001↔p003@z=2（绕行 3 跳）、p002↔p004@z=2（绕行 3 跳）、p003↔p004@x=4（绕行 3 跳） 等）；垂直通缝 4 条（x=4 y[0..15)、z=2 y[0..15)、z=4 y[0..15)、z=6 y[0..15)），形成垂直通缝或仅靠远端立柱绕行连接，实物必散架）。请改用 b.interlockedCross(color, { center, coreSize, armLength, y, h, mode: 'penetrate' | 'cap' }) 交替穿芯咬合，或用跨缝板/长砖锁死接缝！
//    对应 module：layer1(y[0..3), 宽 2 格, 色 1)；layer2(y[3..6), 宽 2 格, 色 1)；layer3(y[6..9), 宽 2 格, 色 1)；layer4(y[9..12), 宽 2 格, 色 1)；layer5(y[12..15), 宽 2 格, 色 14)
//    宽度修正：不适用（本处方只改接缝咬合方式，不要求改层宽）
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[HIGH] 层 [9..10.5] 片 =====
//    问题：高度层 [9..10.5] plates 偏窄 8 格，需向外扩充；【以板代砖告警】实拍层内均宽比 (0.875) 远大于模型 (0)，说明实拍该层为多层厚砖（Brick 3片高）或叠板结构，而模型仅用了单层薄板（Plate 1片高）撑外沿，必须将薄底板改为厚砖结构；缺失实拍颜色: 红、蓝
//    对应 module：layer3(y[6..9), 宽 2 格, 色 1)；layer4(y[9..12), 宽 2 格, 色 1)
//    宽度修正：实拍相对模型 偏宽 +8 格 -> 把这些 module 的外沿向外扩约 8 格
//    层厚修正：thicknessMismatch=0.875（实拍比模型厚：薄板 -> 3 片厚砖）
//    缺失实拍颜色：红、蓝 -> LDraw 候选 4/320；1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p089(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p091(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p093(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p095(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[HIGH] 层 [7.5..9] 片 =====
//    问题：高度层 [7.5..9] plates 偏窄 6.46 格，需向外扩充；【以板代砖告警】实拍层内均宽比 (0.605) 远大于模型 (0)，说明实拍该层为多层厚砖（Brick 3片高）或叠板结构，而模型仅用了单层薄板（Plate 1片高）撑外沿，必须将薄底板改为厚砖结构；缺失实拍颜色: 蓝
//    对应 module：layer3(y[6..9), 宽 2 格, 色 1)；layer4(y[9..12), 宽 2 格, 色 1)
//    宽度修正：实拍相对模型 偏宽 +6.46 格 -> 把这些 module 的外沿向外扩约 6.46 格
//    层厚修正：thicknessMismatch=0.605（实拍比模型厚：薄板 -> 3 片厚砖）
//    缺失实拍颜色：蓝 -> LDraw 候选 1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p073(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p075(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p077(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p079(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[HIGH] 层 [10.5..12] 片 =====
//    问题：高度层 [10.5..12] plates 偏窄 6.05 格，需向外扩充；【以板代砖告警】实拍层内均宽比 (0.593) 远大于模型 (0)，说明实拍该层为多层厚砖（Brick 3片高）或叠板结构，而模型仅用了单层薄板（Plate 1片高）撑外沿，必须将薄底板改为厚砖结构；缺失实拍颜色: 绿、蓝
//    对应 module：layer4(y[9..12), 宽 2 格, 色 1)；layer5(y[12..15), 宽 2 格, 色 14)
//    宽度修正：实拍相对模型 偏宽 +6.05 格 -> 把这些 module 的外沿向外扩约 6.05 格
//    层厚修正：thicknessMismatch=0.593（实拍比模型厚：薄板 -> 3 片厚砖）
//    缺失实拍颜色：绿、蓝 -> LDraw 候选 2/10/288；1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p097(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p099(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p101(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p103(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[HIGH] 层 [12..13.5] 片 =====
//    问题：高度层 [12..13.5] plates 偏窄 5.56 格，需向外扩充；【以板代砖告警】实拍层内均宽比 (0.522) 远大于模型 (0)，说明实拍该层为多层厚砖（Brick 3片高）或叠板结构，而模型仅用了单层薄板（Plate 1片高）撑外沿，必须将薄底板改为厚砖结构；缺失实拍颜色: 橙黄、蓝
//    对应 module：layer4(y[9..12), 宽 2 格, 色 1)；layer5(y[12..15), 宽 2 格, 色 14)
//    宽度修正：实拍相对模型 偏宽 +5.56 格 -> 把这些 module 的外沿向外扩约 5.56 格
//    层厚修正：thicknessMismatch=0.522（实拍比模型厚：薄板 -> 3 片厚砖）
//    缺失实拍颜色：橙黄、蓝 -> LDraw 候选 14/25/191；1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p113(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p115(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p117(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p119(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[HIGH] 层 [13.5..15] 片 =====
//    问题：高度层 [13.5..15] plates 偏窄 5.32 格，需向外扩充；【以板代砖告警】实拍层内均宽比 (0.412) 远大于模型 (0)，说明实拍该层为多层厚砖（Brick 3片高）或叠板结构，而模型仅用了单层薄板（Plate 1片高）撑外沿，必须将薄底板改为厚砖结构；缺失实拍颜色: 橙黄
//    对应 module：layer5(y[12..15), 宽 2 格, 色 14)
//    宽度修正：实拍相对模型 偏宽 +5.32 格 -> 把这些 module 的外沿向外扩约 5.32 格
//    层厚修正：thicknessMismatch=0.412（实拍比模型厚：薄板 -> 3 片厚砖）
//    缺失实拍颜色：橙黄 -> LDraw 候选 14/25/191
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p113(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p115(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p117(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p119(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[HIGH] 层 [6..7.5] 片 =====
//    问题：高度层 [6..7.5] plates 偏窄 4.1 格，需向外扩充；【以板代砖告警】实拍层内均宽比 (0.509) 远大于模型 (0)，说明实拍该层为多层厚砖（Brick 3片高）或叠板结构，而模型仅用了单层薄板（Plate 1片高）撑外沿，必须将薄底板改为厚砖结构；缺失实拍颜色: 蓝
//    对应 module：layer2(y[3..6), 宽 2 格, 色 1)；layer3(y[6..9), 宽 2 格, 色 1)
//    宽度修正：实拍相对模型 偏宽 +4.1 格 -> 把这些 module 的外沿向外扩约 4.1 格
//    层厚修正：thicknessMismatch=0.509（实拍比模型厚：薄板 -> 3 片厚砖）
//    缺失实拍颜色：蓝 -> LDraw 候选 1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p065(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p067(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p069(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p071(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[HIGH] 层 [4.5..6] 片 =====
//    问题：高度层 [4.5..6] plates 偏窄 4.1 格，需向外扩充；【以板代砖告警】实拍层内均宽比 (0.42) 远大于模型 (0)，说明实拍该层为多层厚砖（Brick 3片高）或叠板结构，而模型仅用了单层薄板（Plate 1片高）撑外沿，必须将薄底板改为厚砖结构；缺失实拍颜色: 蓝
//    对应 module：layer2(y[3..6), 宽 2 格, 色 1)；layer3(y[6..9), 宽 2 格, 色 1)
//    宽度修正：实拍相对模型 偏宽 +4.1 格 -> 把这些 module 的外沿向外扩约 4.1 格
//    层厚修正：thicknessMismatch=0.42（实拍比模型厚：薄板 -> 3 片厚砖）
//    缺失实拍颜色：蓝 -> LDraw 候选 1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p049(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p051(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p053(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p055(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[MEDIUM] 层 [3..4.5] 片 =====
//    问题：高度层 [3..4.5] plates 偏窄 1.02 格，需向外扩充；缺失实拍颜色: 蓝
//    对应 module：layer1(y[0..3), 宽 2 格, 色 1)；layer2(y[3..6), 宽 2 格, 色 1)
//    宽度修正：实拍相对模型 偏宽 +1.02 格 -> 把这些 module 的外沿向外扩约 1.02 格
//    缺失实拍颜色：蓝 -> LDraw 候选 1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p041(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p043(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p045(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p047(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[LOW] 层 [1.5..3] 片 =====
//    问题：高度层 [1.5..3] plates 偏窄 0.69 格，需向外扩充；缺失实拍颜色: 蓝
//    对应 module：layer1(y[0..3), 宽 2 格, 色 1)；layer2(y[3..6), 宽 2 格, 色 1)
//    宽度修正：实拍相对模型 偏宽 +0.69 格 -> 把这些 module 的外沿向外扩约 0.69 格
//    缺失实拍颜色：蓝 -> LDraw 候选 1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p025(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p027(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p029(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p031(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// ===== TODO[LOW] 层 [0..1.5] 片 =====
//    问题：高度层 [0..1.5] plates 偏窄 0.69 格，需向外扩充；缺失实拍颜色: 蓝
//    对应 module：layer1(y[0..3), 宽 2 格, 色 1)
//    宽度修正：实拍相对模型 偏宽 +0.69 格 -> 把这些 module 的外沿向外扩约 0.69 格
//    缺失实拍颜色：蓝 -> LDraw 候选 1/73/272
//    可用父件（空闲凸点，可直接 on/stud 扣装）：p017(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p019(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p021(3020/色71, 凸点#0,#1,#2,#3,#4,#5)；p023(3020/色71, 凸点#0,#1,#2,#3,#4,#5)
//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。
// 对称模板（未检出显著对称，默认不落位；如实拍确实对称可取消注释并调整坐标）：
//   b.diagonalQuad("3622", 29, { at: [6.5, 12, 11], center: [6.5, 11], step: 99 });
//   b.orthoQuad("3622", 29, { at: [6.5, 12, 11], center: [6.5, 11], step: 99 });
//   const wing = b.add("3004", 29, { at: [11, 12, 11], step: 99 });
//   b.mirror([wing.id], { centerX: 6.5, step: 99 });

// ===================== 收尾：校验并落盘 =====================
b.assert();
// --out 覆盖模型落盘路径；--model-out 为等价别名（CLI scaffold 侧同名参数）；默认落在仓库内 out/<name>.brick.json
const outArg = argOf("model-out") || argOf("out");
const outFile = outArg ? path.resolve(outArg) : path.resolve(ROOT, "out/spaceship/scaffold.brick.json");
const saved = b.save(outFile);
const modelObj = b.model();
console.log(JSON.stringify({ ok: true, file: saved, parts: modelObj.parts.length, steps: stepNo, dimensions: SOLVED }));
