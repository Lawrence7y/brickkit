/**
 * @fileoverview 按件外露表面取样（Phase 4A / Track B 颜色通道）。
 *
 * ── 它解决什么 ──────────────────────────────────────────────────────────────
 * `visual-hull.js` 的颜色通道一直是「逐体素投票 → 放置件按**整盒体积**多数票取色」
 * （`part-accurate-fitter.js` 的 `resolveColor`、`visual-hull.js` 的 `resolvePlacementColor`）。
 * 两个结构性缺陷：
 *
 *   1. **内部体素把邻件颜色投进来**。整盒多数票里，一个被剥壳只剩表皮的件，其包围盒内
 *      大部分体素其实属于**隔壁件**（1×1 圆砖、2×2 薄板最典型：一件 1×1 件的盒只覆盖
 *      1 格，但那一格的体素色可能来自压在上面的邻件底面）。体积加权 8:1 的"表层优先"
 *      只是把这个问题减轻，没消除——实测 lantern BOM 的件级色命中只有 25/88。
 *   2. **采样点没有逐视角遮挡剔除的加权**。Pass 2 的可见性检查用的是体素中心沿相机方向的
 *      整数步进，且一个体素只投 1 个像素；1 格宽的小件投影面积只有几十个像素，
 *      抗噪声能力远低于它旁边的 4×2 大板。
 *
 * 本模块只做一件事：**对给定放置件，逐视角找出它自己的外露面（法线朝向该视角的那几格），
 * 按「可见性 × 迎面度 × 投影到掩膜内」加权投票**，返回该件的颜色。
 *
 * ── 设计约束（为什么这么写）────────────────────────────────────────────────
 *  · **纯函数**：输入 `voxelGrid`（+ 可选的 `partBoxes` 形态盒）与放置件几何，输出颜色与证据；
 *    不读文件、不写网格、不改 `opts`。
 *  · **零侵入默认路径**：`visual-hull.js` 只在 `partAccurate === true` 分支里调用本模块；
 *    默认路径（`resolvePlacementColor` / `resolveColor`）一个字节都不改。
 *  · **可降级**：网格上没有 `colorViews`（例如直接构造的 `VoxelGrid`，或雕刻时没拿到彩色图）
 *    时，退回到"外露面 + 网格自带 `colors` 投票"。这条降级路径与旧行为**同构但更严**：
 *    它也只数外露面，但不再额外要求逐视角可见性。
 *
 * ── 度量口径 ────────────────────────────────────────────────────────────────
 * 权重 `w = facing × visibility × pixelConfidence`：
 *   · `facing = max(0, dot(faceNormal, -cameraDir))` —— 正对镜头的面比掠射面可信；
 *   · `visibility` —— 从该面沿相机方向步进，直到出网格边界（视为可见）或撞到别的体素
 *     （视为被遮挡，权重直接归零 —— 这一项是「小件不被邻件串色」的关键）；
 *   · `pixelConfidence` —— 投影像素若落在掩膜前景之外则归零（照片背景不是零件颜色）。
 * 颜色在 CIELAB 里聚合（`Lab` 均值 + 最近 LDraw 色号），而不是 sRGB 均值：
 * 白色/浅色件的镜面高光在 sRGB 里会把均值拉爆，Lab 的 L 通道能吸收大部分照度偏差。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 色号映射**刻意本地实现**，不从 `visual-hull.js` 借 `mapRgbToLdrawColor`：
 * `visual-hull.js` 要 import 本模块（在 `partAccurate` 分支里调用），反向再 import 回去
 * 就构成模块环。ESM 能容忍函数级环，但环的求值顺序一旦被其它中间模块改变（例如测试先
 * import 了 `visual-hull`），`mapRgbToLdrawColor` 在顶层求值时就是 `undefined`。
 * 颜色匹配只有 20 行，重复实现比留一个只在特定 import 顺序下才成立的隐患划算。
 */
let DEFAULT_COLORS = null;
function getDefaultColors() {
  if (!DEFAULT_COLORS) {
    try {
      const p = path.join(__dirname, '../../../../catalog/colors.json');
      DEFAULT_COLORS = fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')).colors || {}) : {};
    } catch {
      DEFAULT_COLORS = {};
    }
  }
  return DEFAULT_COLORS;
}

/** 骨架（6 邻域）面法线，单位：格 / 片 / 格（y 已乘 PLATE 由调用方换算）。 */
const FACE_NORMALS = [
  [1, 0, 0], [-1, 0, 0],
  [0, 1, 0], [0, -1, 0],
  [0, 0, 1], [0, 0, -1],
];

const PLATE = 0.4;

/** sRGB → CIELAB（D65）。与 `visual-hull.js` / `sample-color.js` 同一套常量。 */
export function srgbToLab(r, g, b) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lr = lin(r), lg = lin(g), lb = lin(b);
  const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
  const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function hexToRgbTriplet(hex) {
  const clean = String(hex || '').replace('#', '');
  if (clean.length !== 6) return null;
  const n = parseInt(clean, 16);
  if (!Number.isFinite(n)) return null;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * 取出放置件覆盖的体素格集合。
 *
 * 优先用**精确多盒**（`partBoxes` 的结果），而不是 `size × rot` 换算出的整块盒：
 *  · 斜面/支架/拱门/凹形件的实心部分远小于其外形盒，整盒会把邻件体素算进来；
 *  · 但 `partBoxes` 的盒是**世界坐标半开区间**且可能是小数（`snot` 件外挑 0.2 格），
 *    所以取整策略必须保守：向内取整（`ceil` 起点 / `floor` 终点），宁可少算一格。
 * 没有盒信息时退回 `[x0, x0+w) × [y0, y0+h) × [z0, z0+d)`。
 */
export function collectPartCells(voxelGrid, placement, boxes = null) {
  const X = voxelGrid.xStuds;
  const Y = voxelGrid.yPlates;
  const Z = voxelGrid.zStuds;
  const cells = [];
  const pushBox = (bx0, bx1, by0, by1, bz0, bz1) => {
    const x0 = Math.max(0, Math.ceil(bx0 - 1e-6));
    const x1 = Math.min(X, Math.floor(bx1 + 1e-6));
    const y0 = Math.max(0, Math.ceil(by0 - 1e-6));
    const y1 = Math.min(Y, Math.floor(by1 + 1e-6));
    const z0 = Math.max(0, Math.ceil(bz0 - 1e-6));
    const z1 = Math.min(Z, Math.floor(bz1 + 1e-6));
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) cells.push([x, y, z]);
      }
    }
  };
  if (Array.isArray(boxes) && boxes.length > 0) {
    for (const b of boxes) {
      const bx0 = b.x0 ?? b[0];
      const bx1 = b.x1 ?? b[1];
      const by0 = b.y0 ?? b[2];
      const by1 = b.y1 ?? b[3];
      const bz0 = b.z0 ?? b[4];
      const bz1 = b.z1 ?? b[5];
      if (![bx0, bx1, by0, by1, bz0, bz1].every((v) => Number.isFinite(v))) continue;
      pushBox(bx0, bx1, by0, by1, bz0, bz1);
    }
  } else {
    const at = placement.at || [0, 0, 0];
    const [w, d, h] = placement.footprint || [1, 1, 1];
    pushBox(at[0], at[0] + w, at[1], at[1] + h, at[2], at[2] + d);
  }
  return cells;
}

const inBounds = (g, x, y, z) => x >= 0 && x < g.xStuds && y >= 0 && y < g.yPlates && z >= 0 && z < g.zStuds;
const occupied = (g, x, y, z) => (inBounds(g, x, y, z) ? (g.data[(y * g.zStuds + z) * g.xStuds + x] ? 1 : 0) : 0);

/**
 * 一组体内体素的**外露面**列表。面朝向该件外部（6 邻域为空）即为外露。
 *
 * `excludeGroundFaces` 默认 `true`：贴地的那个面在**没有底视照片**时采到的只是桌面反光/
 * 阴影，必须挡掉。但判据不能是硬编码的「`y === 0` 且朝下」——灯笼 GT 恰好有 `el=-90` 的
 * 正对底拍（`lantern_gt_base_ortho`），那样会让整个底板层一个样本都取不到（实测底视贡献
 * 从 0 变成正常值就是这条造成的）。
 * 调用方应通过 `hasDownwardView` 告诉本函数「这批相机里有没有真的朝下看的」：
 *   · 有 → 底面是真观测，保留；
 *   · 没有 → 底面不可观测，剔除。
 */
export function exposedFaces(voxelGrid, cells, opts = {}) {
  const excludeGroundFaces = opts.excludeGroundFaces !== false;
  const hasDownwardView = opts.hasDownwardView === true;
  const dropGround = excludeGroundFaces && !hasDownwardView;
  const ownSet = opts.ownSet || null;
  const faces = [];
  for (const [x, y, z] of cells) {
    if (!occupied(voxelGrid, x, y, z)) continue;
    for (const n of FACE_NORMALS) {
      if (dropGround && n[1] === -1 && y === 0) continue; // 无底视相机时，贴地面不可观测
      const nx = x + n[0], ny = y + n[1], nz = z + n[2];
      // 同件内部的相邻格不算外露（多盒件可能有两格在盒外沿相邻）
      if (ownSet && ownSet.has(`${nx},${ny},${nz}`) && occupied(voxelGrid, nx, ny, nz)) continue;
      if (!occupied(voxelGrid, nx, ny, nz)) faces.push({ x, y, z, normal: n });
    }
  }
  return faces;
}

/** 这组视图里是否存在真的朝下看的相机（`el` 足够负，能看到底面）。 */
export function hasDownwardCamera(views) {
  return Array.isArray(views) && views.some((v) => Number.isFinite(Number(v?.el)) && Number(v.el) <= -60);
}

function cellKeySet(cells) {
  if (!cells || cells.length < 32) return null;
  const s = new Set();
  for (const [x, y, z] of cells) s.add(`${x},${y},${z}`);
  return s;
}

/**
 * 沿 `dir` 从 `(x+0.5, (y+0.5)*PLATE, z+0.5)` 步进，看是否在到达边界前撞到别的体素。
 * 返回 `true` = 可见（一路出界），`false` = 被遮挡。
 *
 * 步长 0.5 格：比 Pass 2 的 `0.5` 更细不划算（采样面本身已带 `facing` 权重），
 * 比 1 格粗会漏掉 1 格厚的挡板——小件串色的**正是**这种 1 格厚邻件。
 */
export function faceVisible(voxelGrid, x, y, z, normal, ownSet = null) {
  const ox = x + 0.5;
  const oy = (y + 0.5) * PLATE;
  const oz = z + 0.5;
  const step = 0.45;
  const maxSteps = Math.ceil((voxelGrid.xStuds + voxelGrid.yPlates + voxelGrid.zStuds) * 3);
  for (let k = 1; k <= maxSteps; k++) {
    const px = ox + normal[0] * step * k;
    const py = oy + (normal[1] * step * k) * PLATE;
    const pz = oz + normal[2] * step * k;
    const jx = Math.floor(px);
    const jy = Math.floor(py / PLATE);
    const jz = Math.floor(pz);
    if (!inBounds(voxelGrid, jx, jy, jz)) return true;
    if (jx === x && jy === y && jz === z) continue;
    if (!occupied(voxelGrid, jx, jy, jz)) continue;
    if (ownSet && ownSet.has(`${jx},${jy},${jz}`)) continue;
    return false;
  }
  return true;
}

/**
 * 对单个放置件按「外露表面 + 逐视角可见性」取样颜色。
 *
 * @param {object} voxelGrid  雕刻体素（可带不可枚举的 `colorViews` / `projectVoxelToView`）
 * @param {object} placement  `{ at:[x,y,z], footprint:[w,d,h], color }`
 * @param {object} [options]
 * @param {Array}  [options.boxes]           精确多盒（世界坐标，`partBoxes` 的返回）
 * @param {object} [options.colors]          LDraw 颜色表（映射用）
 * @param {number} [options.fallbackColor]   无任何证据时的兜底色（通常为课程/整件多数票色）
 * @param {number} [options.minEvidence=1]   至少需要多少张（加权前的）采样点才认这份证据
 * @param {number} [options.luminanceWeight=1] 匹配 LDraw 时 L 通道的权重（1 = 原口径）
 * @returns {{ color:number, evidence:number, samples:number, source:string, confidence:number }}
 *   `source`：`"views"` = 用了逐视角投影；`"grid"` = 退回网格自带 `colors`；`"fallback"` = 无证据。
 */
export function resolveSurfacePartColor(voxelGrid, placement, options = {}) {
  const fallbackColor = Number.isFinite(Number(options.fallbackColor))
    ? Number(options.fallbackColor)
    : Number.isFinite(Number(placement?.color)) ? Number(placement.color) : 71;
  const minEvidence = Number.isFinite(Number(options.minEvidence)) ? Math.max(1, Number(options.minEvidence)) : 1;
  const luminanceWeight = Number.isFinite(Number(options.luminanceWeight)) ? Number(options.luminanceWeight) : 1;
  const cells = collectPartCells(voxelGrid, placement, options.boxes ?? null);
  if (cells.length === 0) {
    return { color: fallbackColor, evidence: 0, samples: 0, source: 'fallback', confidence: 0 };
  }
  const ownSet = cellKeySet(cells);
  const faces = exposedFaces(voxelGrid, cells, { ownSet });
  if (faces.length === 0) {
    return { color: fallbackColor, evidence: 0, samples: 0, source: 'fallback', confidence: 0 };
  }

  const views = Array.isArray(voxelGrid.colorViews) ? voxelGrid.colorViews.filter((v) => v && v.colorImg) : [];
  const project = typeof voxelGrid.projectVoxelToView === 'function' ? voxelGrid.projectVoxelToView : null;

  // ── 有视图且能投影：逐视角投票（主路径）──────────────────────────────────
  if (views.length > 0 && project) {
    const lab = [0, 0, 0];
    let wsum = 0;
    let samples = 0;
    const colorVotes = new Map();
    for (const v of views) {
      const dir = v.cam?.dir;
      if (!Array.isArray(dir)) continue;
      const dLen = Math.hypot(dir[0], dir[1], dir[2]) || 1;
      const nd = [dir[0] / dLen, dir[1] / dLen, dir[2] / dLen];
      for (const f of faces) {
        // `cam.dir` 是**从场景指向相机**的方向（`getCameraProjection`：az=0 时 dir=[0,sin(el),cos(el)]，
        // 正对 +z 的正面相机 → +z）。因此面法线与它同号即为「正对镜头」。
        // 早期写成 `facing = -(normal·dir)`（把 dir 当视线方向）会把每个件都采到背面，
        // 这是「外露面取样后颜色反而变差」的真正原因——不是权重问题，是朝向符号反了。
        const facing = f.normal[0] * nd[0] + f.normal[1] * nd[1] + f.normal[2] * nd[2];
        if (facing <= 0.05) continue;                     // 背面朝向：这张照片看不到这个面
        if (!faceVisible(voxelGrid, f.x, f.y, f.z, f.normal, ownSet)) continue;
        const vx = f.x + 0.5 + f.normal[0] * 0.25;
        const vy = (f.y + 0.5) * PLATE + f.normal[1] * 0.25 * PLATE;
        const vz = f.z + 0.5 + f.normal[2] * 0.25;
        const [px, py] = project(vx, vy, vz, v);
        if (!(px >= 0 && px < v.w && py >= 0 && py < v.h)) continue;
        if (v.mask && !(v.mask[py * v.w + px] > 0)) continue; // 背景像素不是零件颜色
        const stride = v.colorImg.length === v.w * v.h * 4 ? 4 : 3;
        const cIdx = (py * v.w + px) * stride;
        const a = stride === 4 ? v.colorImg[cIdx + 3] : 255;
        if (a <= 0) continue;
        const r = v.colorImg[cIdx], g = v.colorImg[cIdx + 1], b = v.colorImg[cIdx + 2];
        const w = facing;
        const l = srgbToLab(r, g, b);
        lab[0] += l[0] * w; lab[1] += l[1] * w; lab[2] += l[2] * w;
        wsum += w;
        samples++;
        const key = nearestLdrawForRgb(r, g, b, options.colors, luminanceWeight);
        colorVotes.set(key, (colorVotes.get(key) || 0) + w);
      }
    }
    if (samples >= minEvidence && wsum > 0) {
      // 两项证据：Lab 均值最近色 + 逐像素映射的加权众数。二者一致时直接用；
      // 不一致时取众数——众数对"少量镜面高光像素"更稳健，Lab 均值对"整体偏色"更稳健。
      const meanLab = [lab[0] / wsum, lab[1] / wsum, lab[2] / wsum];
      const nearest = nearestLdrawByLab(meanLab, options.colors, luminanceWeight);
      let modeId = nearest;
      let modeW = -1;
      for (const [id, w] of colorVotes.entries()) {
        if (w > modeW || (w === modeW && id < modeId)) { modeW = w; modeId = id; }
      }
      const total = [...colorVotes.values()].reduce((s, v) => s + v, 0) || 1;
      return {
        color: modeId,
        evidence: samples,
        samples,
        source: 'views',
        confidence: +(modeW / total).toFixed(4),
        meanLab,
        nearestByLab: nearest,
      };
    }
    // 有视图但一张有效采样都没有（全被遮挡 / 全部投到背景）：**不要**悄悄退回整盒多数票，
    // 先试网格自带 colors（下面），最后才 fallback。
  }

  // ── 降级：网格自带 colors（外露面投票，不再做逐视角可见性）──────────────────
  const counts = new Map();
  for (const f of faces) {
    const c = voxelGrid.colors ? voxelGrid.colors[(f.y * voxelGrid.zStuds + f.z) * voxelGrid.xStuds + f.x] : -1;
    if (c >= 0) counts.set(c, (counts.get(c) || 0) + 1);
  }
  if (counts.size > 0) {
    let best = fallbackColor, bestN = 0, total = 0;
    for (const [c, n] of counts.entries()) {
      total += n;
      if (n > bestN || (n === bestN && c === fallbackColor)) { bestN = n; best = c; }
    }
    return {
      color: best,
      evidence: total,
      samples: total,
      source: 'grid',
      confidence: +(bestN / Math.max(1, total)).toFixed(4),
    };
  }
  return { color: fallbackColor, evidence: faces.length, samples: 0, source: 'fallback', confidence: 0 };
}

/**
 * 在 LDraw 颜色表里找与给定 Lab 最近的色号（`luminanceWeight` 可压低 L 通道，抗照度偏差）。
 */
export function nearestLdrawByLab(meanLab, colors = null, luminanceWeight = 1) {
  if (!Array.isArray(meanLab)) return 71;
  const list = colors || getDefaultColors();
  const wl = Number.isFinite(Number(luminanceWeight)) ? Number(luminanceWeight) : 1;
  let bestId = 71;
  let bestD = Infinity;
  for (const [id, entry] of Object.entries(list || {})) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || !entry || typeof entry !== 'object') continue;
    if (entry.alpha != null && Number(entry.alpha) < 1) continue; // 透明件不参与表面色匹配
    const rgb = Array.isArray(entry.rgb) ? entry.rgb : hexToRgbTriplet(entry.hex);
    if (!rgb) continue;
    const [L, a, b] = srgbToLab(rgb[0], rgb[1], rgb[2]);
    const d2 = wl * wl * (meanLab[0] - L) ** 2 + (meanLab[1] - a) ** 2 + (meanLab[2] - b) ** 2;
    if (d2 < bestD) { bestD = d2; bestId = numId; }
  }
  return bestId;
}

/** 单像素 sRGB → 最近 LDraw 色号（与 `visual-hull.js` 的 `mapRgbToLdrawColor` 同口径）。 */
export function nearestLdrawForRgb(r, g, b, colors = null, luminanceWeight = 1) {
  return nearestLdrawByLab(srgbToLab(r, g, b), colors, luminanceWeight);
}

const NEIGHBORS_6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

/**
 * 体素颜色缓冲区去斑（Phase 4A 的核心步骤）。
 *
 * ── 判据 ──────────────────────────────────────────────────────────────────
 * 只改**孤立单格**：某占据体素，其 6 邻域里**连一个同色的邻格都没有**（`ownCount === 0`），
 * 而邻域里存在某个色至少有 `minNeighborAgreement` 个邻格支持 → 改判为该色。
 *
 * 为什么这条规则是**结构性安全**的：
 *   · 真实色块边界两侧的色块都是成片的，边界格在邻域里必然能找到 ≥1 个自己的同色格，
 *     因此 `ownCount === 0` 这个前置条件把真实边界整个排除在外；
 *   · 反过来，Pass 2 的可见性投票噪声（半格遮挡、边缘混色、镜面高光）恰恰表现为
 *     「一格一个色、四周全是别的色」的散点，正是这条规则的目标。
 *   · `minNeighborAgreement` 默认 3：至少 3 个邻格一致才算「有方向的多数」，
 *     避免 2-2 平票时凭 `id` 大小瞎猜。
 *
 * 只读 `voxelGrid.colors`，只写返回的新 `Int16Array`；不动占据 `data`，因此
 * 几何、span、结构审计、BOM 守恒全部不受影响。不可枚举的 `colorViews` /
 * `projectVoxelToView` 会原样带到新网格上（下游表面取样仍然可用）。
 *
 * @returns {{ grid:object, changedVoxels:number, before:Int16Array }}
 */
export function regularizeColorBuffer(voxelGrid, options = {}) {
  const minNeighborAgreement = Number.isFinite(Number(options.minNeighborAgreement))
    ? Math.max(1, Math.round(Number(options.minNeighborAgreement)))
    : 3;
  const X = voxelGrid.xStuds;
  const Y = voxelGrid.yPlates;
  const Z = voxelGrid.zStuds;
  const occ = (x, y, z) => (x >= 0 && x < X && y >= 0 && y < Y && z >= 0 && z < Z
    ? voxelGrid.data[(y * Z + z) * X + x]
    : 0);

  const before = Int16Array.from(voxelGrid.colors);
  const colors = Int16Array.from(voxelGrid.colors);
  let changedVoxels = 0;
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        const i = (y * Z + z) * X + x;
        if (!occ(x, y, z)) continue;
        const cur = before[i];
        if (cur < 0) continue;
        const counts = new Map();
        for (const [dx, dy, dz] of NEIGHBORS_6) {
          const nx = x + dx, ny = y + dy, nz = z + dz;
          if (!occ(nx, ny, nz)) continue;
          const nc = before[(ny * Z + nz) * X + nx];
          if (nc >= 0) counts.set(nc, (counts.get(nc) || 0) + 1);
        }
        // 前置条件：自己一个同色邻格都没有（真实色块的边界格不会满足这一条）
        if ((counts.get(cur) || 0) > 0) continue;
        let bestId = null;
        let bestN = 0;
        for (const [c, n] of counts.entries()) {
          if (n > bestN || (n === bestN && bestId != null && c < bestId)) { bestN = n; bestId = c; }
        }
        if (bestId != null && bestId !== cur && bestN >= minNeighborAgreement) {
          colors[i] = bestId;
          changedVoxels++;
        }
      }
    }
  }

  // 新网格与原网格共享占据 `data`（只读），颜色用去斑后的副本；
  // 不可枚举的 `colorViews` / `projectVoxelToView` 必须原样带过去，否则下游表面取样会失去相机。
  const grid = Object.assign(Object.create(Object.getPrototypeOf(voxelGrid)), voxelGrid, { colors });
  for (const key of ['colorViews', 'projectVoxelToView']) {
    const desc = Object.getOwnPropertyDescriptor(voxelGrid, key);
    if (desc) Object.defineProperty(grid, key, desc);
  }
  return { grid, changedVoxels, before };
}

/**
 * 把逐件取样结果无侵入地应用到 `partAccurate` 的产物上。
 *
 * 只改 `color` 字段，不动 `id/part/at/rot/step/status`；对每一件：
 *   `resolveSurfacePartColor(grid, { at, footprint, color }, { boxes, colors })`
 * 返回新颜色时替换，返回 `fallback` 时保留原色（**绝不因为取样失败而把颜色改坏**）。
 *
 * @returns {{ parts:Array<object>, changed:number, stats:object }}
 */
export function applySurfaceColors(parts, voxelGrid, options = {}) {
  const out = [];
  const minConfidence = Number.isFinite(Number(options.minConfidence)) ? Number(options.minConfidence) : 0;
  const stats = { total: parts.length, changed: 0, bySource: { views: 0, grid: 0, fallback: 0 }, lowEvidence: 0 };
  for (const p of parts) {
    const footprint = Array.isArray(p.footprint) ? p.footprint : null;
    const placement = footprint ? { at: p.at, footprint, color: p.color } : { at: p.at, color: p.color };
    const res = resolveSurfacePartColor(voxelGrid, placement, {
      boxes: options.boxesFor ? options.boxesFor(p) : (p.boxes ?? null),
      colors: options.colors,
      fallbackColor: p.color,
      minEvidence: options.minEvidence ?? 1,
      luminanceWeight: options.luminanceWeight ?? 1,
    });
    stats.bySource[res.source] = (stats.bySource[res.source] || 0) + 1;
    if (res.source !== 'fallback' && res.evidence < (options.lowEvidenceThreshold ?? 3)) stats.lowEvidence++;
    // 置信度不够时保留原色：这是「只在无歧义时才改」的落地口径。
    const accept = res.source !== 'fallback' && res.confidence >= minConfidence;
    const color = accept ? res.color : p.color;
    if (color !== p.color) stats.changed++;
    out.push(color === p.color ? p : { ...p, color });
  }
  return { parts: out, changed: stats.changed, stats };
}
