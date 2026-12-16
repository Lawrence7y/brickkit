/**
 * @fileoverview 从照片诊断规划并生成可运行的 ES Module 搭建脚手架脚本。
 */

import { fitHullToParts } from '../visual-hull.js';
import { solveToIntegerGrid } from './seam-symmetry.js';
import { SHAPE_LABELS } from './layer-profile.js';

// ------------------------------------------------------------------ 6) 脚手架代码生成器（brickkit scaffold）
// 设计目标：任何弱模型都不必从零推算三维空间坐标 —— 由实拍诊断（solvedDimensions / layerProfile /
// symmetryDiagnosis / 顶底正交图中央孔洞）直接产出一份可运行、可校验的 ES Module 搭建骨架，
// 人/智能体只需在骨架上替换零件编号与颜色即可进入 diff 迭代。

/** 粗色类（diff.js 的 COLOR_CLASS_NAMES）→ 推荐 LDraw 主色号 */
export const COLOR_CLASS_TO_LDRAW = {
  黑: 0, 灰: 71, 白: 15, 红: 4, 橙黄: 14, 绿: 2, 蓝: 1, 紫: 31, 粉: 29,
};

/** 粗色类 → 次要候选色号（同一粗色类下的深/浅变体，写进代码注释供人挑选） */
export const COLOR_CLASS_ALTS = {
  黑: [0, 72], 灰: [71, 72], 白: [15], 红: [4, 320], 橙黄: [14, 25, 191],
  绿: [2, 10, 288], 蓝: [1, 73, 272], 紫: [31, 26, 5], 粉: [29, 5],
};

export function colorClassToLdraw(name, fallback = 71) {
  if (name == null) return fallback;
  const v = COLOR_CLASS_TO_LDRAW[String(name)];
  return v === undefined ? fallback : v;
}

/** 砖/板铺砌件表：[零件号, 沿 x 格数, 沿 z 格数, rot]（按面积降序，贪心铺满不留缝） */
export const BRICK_TILES = [
  ['3001', 4, 2, 0], ['3002', 3, 2, 0], ['3003', 2, 2, 0],
  ['3010', 4, 1, 0], ['3622', 3, 1, 0], ['3004', 2, 1, 0],
  ['3004', 1, 2, 90], ['3005', 1, 1, 0],
];
export const PLATE_TILES = [
  ['3020', 4, 2, 0], ['3021', 3, 2, 0], ['3022', 2, 2, 0],
  ['3023', 2, 1, 0], ['3023', 1, 2, 90], ['3024', 1, 1, 0],
];

/**
 * tileFootprint：把 w×d 的矩形（可挖中央孔洞）用标准件完整铺满，返回精确整数格摆放表。
 *
 * 错缝方案（保证整模连通为单一刚体，避免「上下同缝 → 每列自成孤岛」）：
 *   · pattern 'A'：z 向 2 格带从 0 起、x 向从 4 长件起（标准顺砌）；
 *   · pattern 'B'：z 向首带缩为 1 格（整层错位 1 格）+ x 向首段避开 4 长件（错开横缝）。
 * 相邻砖层交替 A/B 后，B 层的每块砖同时跨过 A 层在 z 与 x 两条方向上的接缝，
 * 从而把 A 层的各块砖连成一体（乐高「顺砌错缝」在体素网格上的等价形式）。
 */
export function tileFootprint({ w, d, hole = null, pieces = BRICK_TILES, pattern = 'A' } = {}) {
  const W = Math.max(1, Math.round(w));
  const D = Math.max(1, Math.round(d));
  const occ = Array.from({ length: D }, () => new Array(W).fill(false));
  if (hole) {
    const hx0 = Math.max(0, Math.round(hole.x));
    const hz0 = Math.max(0, Math.round(hole.z));
    const hx1 = Math.min(W, Math.round(hole.x + hole.w));
    const hz1 = Math.min(D, Math.round(hole.z + hole.d));
    for (let z = hz0; z < hz1; z++) for (let x = hx0; x < hx1; x++) occ[z][x] = true;
  }

  // 按深度分组的候选件（同组内按长度降序）
  const byDepth = new Map();
  for (const p of pieces) {
    if (!byDepth.has(p[2])) byDepth.set(p[2], []);
    byDepth.get(p[2]).push(p);
  }
  for (const list of byDepth.values()) list.sort((a, b) => b[1] - a[1]);
  const unit = pieces.find((p) => p[1] === 1 && p[2] === 1) || pieces[pieces.length - 1];

  const bands = [];
  let z = 0;
  if (pattern === 'B' && D > 1) { bands.push([0, 1]); z = 1; }
  while (z < D) { const e = Math.min(D, z + 2); bands.push([z, e]); z = e; }

  const out = [];
  const fits = (pw, pd, x, z0) => {
    if (x + pw > W || z0 + pd > D) return false;
    for (let dz = 0; dz < pd; dz++) for (let dx = 0; dx < pw; dx++) if (occ[z0 + dz][x + dx]) return false;
    return true;
  };
  const place = (p, x, z0) => {
    const [part, pw, pd, rot] = p;
    for (let dz = 0; dz < pd; dz++) for (let dx = 0; dx < pw; dx++) occ[z0 + dz][x + dx] = true;
    out.push({ part, x, z: z0, w: pw, d: pd, rot });
  };

  for (const [z0, z1] of bands) {
    const depth = z1 - z0;
    const list = byDepth.get(depth) || [];
    let x = 0;
    let first = true;
    while (x < W) {
      if (occ[z0][x]) { x++; first = false; continue; }
      let chosen = null;
      for (const p of list) {
        if (first && pattern === 'B' && depth === 2 && p[1] === 4) continue; // 错开横缝
        if (fits(p[1], depth, x, z0)) { chosen = p; break; }
      }
      if (!chosen) chosen = unit;
      place(chosen, x, z0);
      x += chosen[1];
      first = false;
    }
  }

  // 兜底：孔洞边角留下的空格用 1×1 补齐（保证整块矩形被完全覆盖）
  for (let zz = 0; zz < D; zz++) {
    for (let xx = 0; xx < W; xx++) {
      if (!occ[zz][xx]) place(unit, xx, zz);
    }
  }
  return out;
}

/**
 * baselinePlates：基准模型的 Y 片数（纯函数，CLI 与 buildBaselineModel 共用同一个公式）。
 *
 * 单独导出是因为调用方（CLI/MCP）需要知道「本次基准用了多少片」才能判断基准比例是否
 * 与实拍自洽、要不要按 `aspectXY` 重建；两边各写一份公式迟早会漂移。
 */
export function baselinePlates({ w = 8, aspectXY = null, plates = null } = {}) {
  const aspect = Number(aspectXY);
  const derived = (Number.isFinite(aspect) && aspect > 0)
    ? Math.round((Math.max(2, Math.round(w)) / aspect) * 2.5)   // w 格 ÷ (宽/高) = 高格数；×2.5 = 片数
    : 15;
  const chosen = plates != null ? plates : derived;
  return Math.max(2, Math.round(Number(chosen)));
}

/**
 * buildBaselineModel：纯照片模式下的「尺度基准」模型（实拍没有绝对尺度，必须给定基准格数）。
 * 用 1 片薄板逐层铺满 w×d 矩形，仅用于让 diagnoseConversion 用实拍长宽比反解目标尺寸。
 *
 * 关于 `plates` 默认值：基准的**比例**必须与实拍自洽，否则反解结果会被基准自身带偏。
 * `solveDimensions` 在 base='yPlates' 时按 `X = yStuds × targetXY` 反推宽度，其中
 * `yStuds = plates / 2.5` 直接来自本函数。若高度与宽度比例和照片对不上，反解出的 X
 * 就会偏离，整机尺度随之失真——实测灯笼：默认 8×8×15（yStuds=6）配 targetXY=0.65
 * 解出 3.9×4.84×15，而实物是 10×10×36（yStuds=14.4）。把高度改按照片比例给
 * （yStuds = w / targetXY，本便自洽回到基准宽度），同一张照片即解出接近实物的尺度。
 *
 * 因此调用方应优先传 `aspectXY`（照片宽/高，与 photo-convert 的 targetXY 同口径）；
 * 传了它就不再需要凭经验写死 plates。约定：
 *   · `aspectXY > 0` 且未显式给 `plates` → plates = round(w / aspectXY × 2.5)；
 *   · 显式 `plates` 永远优先（--base-height 是用户对绝对高度的直接声明）。
 */
export function buildBaselineModel(catalog, opts = {}) {
  const w = Math.max(2, Math.round(opts.w ?? 8));
  const d = Math.max(2, Math.round(opts.d ?? w));
  const plates = baselinePlates({ w, aspectXY: opts.aspectXY, plates: opts.plates });
  const color = opts.color ?? 71;
  const parts = [];
  let pid = 0;
  for (let y = 0; y < plates; y++) {
    for (const t of tileFootprint({ w, d, pieces: PLATE_TILES })) {
      parts.push({
        id: 'p' + String(++pid).padStart(3, '0'),
        part: t.part,
        color,
        at: [t.x, y, t.z],
        rot: t.rot,
        step: y + 1,
      });
    }
  }
  return {
    format: 'brickbuild-model',
    version: '1.0',
    meta: { name: opts.name || 'scaffold-baseline', front: '+z' },
    parts,
  };
}


// ------------------------------------------------------------------ 7) 脚手架计划（纯数据）与代码生成
function scaffoldFmtNum(v) {
  return Number.isFinite(v) ? String(v) : '0';
}

function bandAtPct(bands, pctFromTop) {
  for (const b of bands) {
    if (pctFromTop >= b.fromTopPct - 1e-6 && pctFromTop <= b.toTopPct + 1e-6) return b;
  }
  return pctFromTop <= 50 ? bands[0] : bands[bands.length - 1];
}

/** 该带宽下可用的砖候选（按面积降序，带真实格数），写进脚手架注释供弱模型直接替换零件号 */
function scaffoldBrickCandidates(widthStuds) {
  const w = Math.max(1, Math.round(widthStuds));
  const seen = new Set();
  const out = [];
  for (const [part, pw, pd] of BRICK_TILES) {
    if (pw > w) continue;
    const key = part + '|' + pw + '|' + pd;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part + '(' + pw + '×' + pd + ')');
  }
  return out;
}

/** 同样的候选集合，只保留去重后的零件号（写进 COURSES 数据字段，避免注释与数据重复） */
function scaffoldCandidatePartIds(widthStuds) {
  return [...new Set(scaffoldBrickCandidates(widthStuds).map((s) => s.split('(')[0]))];
}

/** 该带宽下可用的薄板候选（顶部余数层用） */
function scaffoldPlateCandidates(widthStuds) {
  const w = Math.max(1, Math.round(widthStuds));
  const seen = new Set();
  const out = [];
  for (const [part, pw, pd] of PLATE_TILES) {
    if (pw > w) continue;
    const key = part + '|' + pw + '|' + pd;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part + '(' + pw + '×' + pd + ')');
  }
  return out;
}

/** 规范化分层色带：把 diagnoseConversion 的 layerProfile 转成「自底向上、含 Y 片区间与目标格宽」的表 */
export function normalizeScaffoldBands(diagnosis, xStuds) {
  const raw = Array.isArray(diagnosis?.layerProfile?.profile) ? diagnosis.layerProfile.profile : [];
  const X = Math.max(2, Math.round(xStuds));
  if (!raw.length) {
    return [{
      band: 1, fromTopPct: 0, toTopPct: 100, relWidth: 1, widthStuds: X,
      color: colorClassToLdraw(null), colorName: '未识别', alts: COLOR_CLASS_ALTS['灰'] || [], colors: [],
      yPlates: null, deltaStuds: null, thicknessMismatch: null, yStart: 0, yEnd: null,
      candidateParts: scaffoldBrickCandidates(X),
    }];
  }
  return raw.map((b, i) => {
    const fromTopPct = Number.isFinite(b.fromTopPct) ? b.fromTopPct : +(i * 100 / raw.length).toFixed(1);
    const toTopPct = Number.isFinite(b.toTopPct) ? b.toTopPct : +((i + 1) * 100 / raw.length).toFixed(1);
    const rel = Number.isFinite(b.photoRelWidth) && b.photoRelWidth > 0 ? b.photoRelWidth : 1;
    const cls = b.photoDominantColor || (Array.isArray(b.photoColors) && b.photoColors.length ? b.photoColors[0] : null);
    const widthStuds = Math.max(2, Math.min(X, Math.round(rel * X)));
    // P10：形状提示直接透传（diagnoseConversion 已算好）；缺失时退回 box（不引入额外计算）
    const shapeHint = typeof b.shapeHint === 'string' && b.shapeHint ? b.shapeHint : 'box';
    const shapeParts = Array.isArray(b.candidateParts) ? b.candidateParts.filter((v) => typeof v === 'string') : [];
    return {
      band: b.band ?? i + 1,
      fromTopPct,
      toTopPct,
      relWidth: +rel.toFixed(3),
      widthStuds,
      color: colorClassToLdraw(cls),
      colorName: cls || '未识别',
      alts: (cls && COLOR_CLASS_ALTS[cls]) || [],
      colors: Array.isArray(b.photoColors) ? b.photoColors.slice(0, 4) : [],
      yPlates: b.yPlates || null,
      deltaStuds: b.deltaStuds ?? null,
      thicknessMismatch: b.thicknessMismatch ?? null,
      candidateParts: scaffoldBrickCandidates(widthStuds),
      // ---- P10 新增（既有字段不变）----
      shapeHint,
      slopeDir: b.slopeDir ?? null,
      shapeConfidence: Number.isFinite(b.shapeConfidence) ? b.shapeConfidence : null,
      shapeReason: typeof b.shapeReason === 'string' ? b.shapeReason : null,
      shapeParts,
    };
  });
}

/**
 * 对称模式判定：决定顶盖十字使用 diagonalQuad / orthoQuad / mirror，还是仅给注释模板。
 *
 * 判定优先级与「中心奇偶」的因果关系（与 builder 三个方法的前置条件严格对应）：
 *   ① diagonalQuad：关于两条 45° 对角轴镜像（D_2 群）。要求 **正方形 + 偶数中心**
 *      （xStuds、zStuds 同为偶数时中心落在格缝 (cx, cz) 上，四臂对称坐标才是整数格）。
 *   ② orthoQuad：绕竖直轴 90° 旋转复制（C4 群）。**要求 X/Z 两向中心奇偶一致**
 *      （同为偶数格 → 中心为整数；同为奇数格 → 中心为半整数，如 7 格 → 3.5）。
 *      证明：+90° 旋转 (x, z) → (2cx - z, 2cz + x) 把整数格映射回整数格的充要条件是
 *      2cx、2cz 同时为整数奇偶一致的整数格 —— 即 cx、cz 同为整数或同为半整数。
 *      **奇偶不一致（如 7×8，cx=3.5、cz=4）时 90° 旋转必然产生半格坐标**，四臂会差 1 格，
 *      此时不选 orthoQuad，退回 mirror 并写明原因。
 *   ③ mirror：仅左右（X 轴）镜像对称时使用，centerX 取实际平台中心（可为 .5）。
 */
export function planScaffoldSymmetry(diagnosis, dims, opts = {}) {
  const sym = diagnosis?.symmetryDiagnosis || {};
  const ortho = diagnosis?.orthoHole || {};
  const radial4 = !!(ortho?.top?.isRadial4 || ortho?.bottom?.isRadial4
    || ortho?.center?.isRadial4 || diagnosis?.photoLayers?.detectedSymmetry === 'radial-4');
  const rot90 = Number.isFinite(sym.rot90Sym) ? sym.rot90Sym : 0;
  const diag = Math.max(sym.symDiag1 ?? 0, sym.symDiag2 ?? 0);
  const axis = Math.max(sym.symX ?? 0, sym.symZ ?? 0);
  const square = dims.xStuds === dims.zStuds;
  const evenCenterX = dims.xStuds % 2 === 0;
  const evenCenterZ = dims.zStuds % 2 === 0;
  const even = evenCenterX && evenCenterZ;
  const center = [dims.xStuds / 2, dims.zStuds / 2];
  const base = { diag, rot90, axis, radial4, square, even, evenCenterX, evenCenterZ, center };

  if (opts.symmetry) {
    return {
      ...base, mode: opts.symmetry,
      reason: '由 --symmetry 显式指定（跳过自动判定；尺寸 ' + dims.xStuds + 'x' + dims.zStuds + '，中心 ['
        + center[0] + ', ' + center[1] + '] ' + (even ? '偶数格' : '奇数/混合格') + '）',
    };
  }
  if (square && even && (diag >= 0.85 || rot90 >= 0.72 || radial4)) {
    return {
      ...base, mode: 'diagonalQuad',
      reason: '四向/对角对称成立（对角镜像 ' + diag + '，90° 旋转 ' + rot90 + (radial4 ? '，正交图 radial-4' : '')
        + '）且正方形 ' + dims.xStuds + 'x' + dims.zStuds + ' + 中心为偶数格 [' + center[0] + ', ' + center[1] + ']'
        + ' -> D_2 对角双轴镜像四臂坐标落整数格',
    };
  }
  if (rot90 >= 0.72 || radial4) {
    const parityOk = evenCenterX === evenCenterZ;
    if (parityOk) {
      // 走到这里说明 diagonalQuad 不适用：要么非正方形，要么中心非偶数格（正方形+偶数格在上一条已返回）
      const whyNotDiag = !square
        ? '尺寸 ' + dims.xStuds + 'x' + dims.zStuds + ' 非正方形（对角镜像要求 X=Z）'
        : '中心为奇数格 [' + center[0] + ', ' + center[1] + ']（对角四臂会差 1 格）';
      return {
        ...base, mode: 'orthoQuad',
        reason: (radial4
          ? '顶/底正交图四象限前景面积比一致（radial-4 4 重旋转对称），按 C4 正交旋转铺顶盖'
          : '3D 网格 90° 旋转重合度 ' + rot90 + '，按 C4 正交旋转铺顶盖')
          + '；中心 [' + center[0] + ', ' + center[1] + '] ' + (even ? '偶数格' : '同奇偶奇数格，半整数中心仍映射回整数格')
          + '；未选 diagonalQuad：' + whyNotDiag,
      };
    }
    // 中心奇偶不一致（如 7×8：cx=3.5、cz=4）：90° 旋转会让四臂在某一向差 1 格（实测 +z 臂跨 6..8、-z 臂跨 1..3）
    if (axis >= 0.85) {
      return {
        ...base, mode: 'mirror',
        reason: '检出 90°/radial-4 旋转对称（' + (radial4 ? '正交图 radial-4' : 'rot90 ' + rot90) + '），但中心 [' + center[0]
          + ', ' + center[1] + '] 的 X/Z 奇偶不一致（' + dims.xStuds + 'x' + dims.zStuds
          + '），四臂 90° 旋转会在某一向差 1 格且造成风车偏置 -> 降级为左右镜像（centerX = ' + center[0]
          + '），并按需在 diff 迭代中手工补 z 向双臂',
      };
    }
    return {
      ...base, mode: 'none',
      reason: '检出旋转对称（' + (radial4 ? 'radial-4' : 'rot90 ' + rot90) + '）但中心奇偶不一致（'
        + dims.xStuds + 'x' + dims.zStuds + '）且轴向镜像度 ' + axis + ' < 0.85，不给四臂模板（仅注释）',
    };
  }
  if (axis >= 0.85) {
    return {
      ...base, mode: 'mirror',
      reason: '左右镜像对称度 ' + axis + '（未检出 90° 旋转/对角对称），按 X 轴镜像铺顶盖；centerX = ' + center[0],
    };
  }
  return {
    ...base, mode: 'none',
    reason: '未检出显著对称（对角 ' + diag + '，90° ' + rot90 + '，轴向 ' + axis + '），顶盖对称模板仅以注释形式给出',
  };
}

/**
 * 构型原型判定：'tower' | 'fuselage-wing'。
 * --archetype auto 时仅当「top/bottom 宽深比 ≥ 2.2 且 侧视 yPlates ≤ 18 且 底板单连通（非镂空塔）」
 * 才自动识别为载具/飞行器构型，其余一律退回 tower（保持既有脚手架完全不变）。
 */
export function resolveScaffoldArchetype(diagnosis, dims, opts = {}) {
  const raw = opts.archetype ?? diagnosis?.archetype ?? 'auto';
  if (raw === 'fuselage-wing') {
    return { archetype: 'fuselage-wing', reason: '由 --archetype fuselage-wing 显式指定四段式载具骨架' };
  }
  if (raw === 'tower' || raw === 'stack') {
    return { archetype: 'tower', reason: '由 --archetype ' + raw + ' 显式指定常规堆叠骨架' };
  }
  // 照片证据优先：顶/底视里**双侧都检出带连续斜边的横向外伸** ⇒ 这就是有翼载具，
  // 与「宽深比 ≥ 2.2」的模板启发式无关（真实飞船常常接近方形平面，旧判据永远命中不了）。
  // 但必须同时满足物理几何下限，防止高耸塔体（如八角灯笼 10×10×36 的 1.37 格折角或 10×10×22 中高塔）
  // 或站立机甲（12×6×29 的 1.31 格肩甲）被误判成有翼飞行器：
  //   1) 必须显式给出 hasSlantEdge === true（缺省字段不得当作斜边成立）；
  //   2) 双侧外伸均 ≥ 1.8 格（真实机翼翼展 ≥ 3 格，扣去机身根部 1 格后可见外伸 ≥ 2 格）；
  //   3) 实体为低矮扁平载具（yPlates ≤ 18 且 高度/最大水平跨度 ≤ 0.75）。
  const we = opts.wingEvidence ?? diagnosis?.wingEvidence ?? null;
  if (we && we.ok) {
    const sides = ['+x', '-x'].map((s) => we.sides?.[s]).filter(Boolean);
    const slanted = sides.filter((s) => s.hasSlantEdge === true);
    const minWingSpan = sides.length === 2 ? Math.min(...sides.map((s) => Number(s.spanStuds) || 0)) : 0;
    const heightRatio = (dims.yPlates * 3.2) / (Math.max(1, dims.xStuds, dims.zStuds) * 8);
    if (sides.length === 2 && slanted.length === 2 && minWingSpan >= 1.8 && dims.yPlates <= 18 && heightRatio <= 0.75) {
      return {
        archetype: 'fuselage-wing',
        reason: '照片证据判定为有翼载具：顶/底视双侧均检出带连续斜边的横向外伸'
          + '（span ' + sides.map((s) => s.spanStuds).join('/') + ' 格，弦长 ' + sides.map((s) => s.chordStuds).join('/') + ' 格）',
      };
    }
  }
  const targetXZ = diagnosis?.dimensionSolver?.aspectRatios?.target?.xz ?? null;
  const geomAspect = Math.max(dims.xStuds / Math.max(1, dims.zStuds), dims.zStuds / Math.max(1, dims.xStuds));
  const photoAspect = (Number.isFinite(targetXZ) && targetXZ > 0) ? Math.max(targetXZ, 1 / targetXZ) : 0;
  const xzAspect = Math.max(geomAspect, photoAspect);
  const lowHeight = dims.yPlates <= 18;
  const holePresent = !!diagnosis?.orthoHole?.center?.present;
  const singleConnected = diagnosis?.bottomMaskSingleConnected !== false && diagnosis?.orthoHole?.bottom?.degraded !== true;
  if (xzAspect >= 2.2 && lowHeight && singleConnected && !holePresent) {
    return {
      archetype: 'fuselage-wing',
      reason: 'auto 识别为扁平载具/飞行器构型（宽深比 ' + xzAspect.toFixed(2) + ' ≥ 2.2 且 高度 ' + dims.yPlates + ' 片 ≤ 18 且底板单连通）',
    };
  }
  return {
    archetype: 'tower',
    reason: '常规堆叠构型（宽深比 ' + xzAspect.toFixed(2) + '，高度 ' + dims.yPlates + ' 片）',
  };
}

function buildFuselageWingPlan(dims, bands, wingEvidence = null) {
  const X = dims.xStuds, Z = dims.zStuds, Y = dims.yPlates;
  const centerX = X / 2;
  const keelW = X >= 10 ? (X % 2 === 0 ? 4 : 3) : (X >= 4 ? (X % 2 === 0 ? 2 : 3) : 2);
  const keelX0 = Math.floor((X - keelW) / 2);
  const bellyW = Math.min(X, keelW + 2);
  const bellyX0 = Math.floor((X - bellyW) / 2);
  const wingRoom = keelX0;
  const hasEndClearance = Z >= 4;
  const innerZ0 = hasEndClearance ? 1 : 0;
  const innerZ1 = hasEndClearance ? Z - 1 : Z;
  const innerD = Math.max(1, innerZ1 - innerZ0);

  // ---- 主翼落位：**优先用照片证据**（plan.wingEvidence），没有可靠证据才退回模板按剩余空间选件 ----
  const wings = planWingPlacement({
    dims, keelW, keelX0, bellyW, bellyX0, centerX, wingEvidence,
  });

  const bottomBand = bands[bands.length - 1] || bands[0];
  const midBand = bands[Math.floor(bands.length / 2)] || bands[0];
  const topBand = bands[0];
  const snotPart = keelW >= 2 ? '11211' : '87087';
  const noseX = Math.floor(centerX) - (keelW >= 2 ? 1 : 0);

  return {
    centerX,
    keelW,
    keelX0,
    bellyW,
    bellyX0,
    wingRoom,
    hasEndClearance,
    innerZ0,
    innerZ1,
    innerD,
    wings,
    // 兼容旧字段（模板回退时与非翼场景仍被引用）
    wingPart: wings?.mode === 'template-fallback' ? wings.part : null,
    wingAtX: wings?.mode === 'template-fallback' ? wings.atX : null,
    wingZ0: wings?.mode === 'template-fallback' ? wings.z0 : 0,
    wingRot: wings?.mode === 'template-fallback' ? wings.rot : 0,
    snotPart,
    noseX,
    bellyColor: bottomBand?.color ?? 71,
    keelColor: midBand?.color ?? 72,
    wingColor: wings?.perSide ? (wings.perSide['-x']?.topColor ?? wings.perSide['+x']?.topColor ?? (topBand?.color ?? 15)) : (topBand?.color ?? 15),
    snotColor: topBand?.color ?? 4,
    yPlates: Y,
  };
}

/**
 * planWingPlacement：把 `extractWingEvidence` 的结果落成可搭建的落位参数（B4）。
 *
 * 结构（每侧两件，颜色来自实拍）：
 *   · 底层 `underPart`（下翼面/翼主体色，底视取色）：与机腹同一 y，紧贴机腹外沿；
 *   · 上层 `topPart`（上翼面主色，顶视取色）：在底层之上、**向机身内侧错 1 格**，
 *     于是翼尖那 1 格只剩底层色 ⇒ 就是实拍里的「深色端饰」，
 *     并且上层件的内端搭在机腹凸点上，天然成为翼根跨缝锁片（不靠面贴面假连通）。
 *
 * z 向：翼根弦长中心取左右两侧照片的中位数；斜边方向（tipLeans）决定 rot：
 *   实测 az=0/el=±88 的相机约定下，41769/41770 在 rot=90 时翼端保留 +z 侧弦长，
 *   rot=270 时保留 -z 侧 —— 因此 tipLeans='tail'（-z）用 rot=270，'nose' 用 rot=90。
 */
export function planWingPlacement({ dims, keelW, keelX0, bellyW, bellyX0, centerX, wingEvidence }) {
  const X = dims.xStuds, Z = dims.zStuds;
  const ev = wingEvidence;
  const sidesAvail = ev && ev.ok && ev.chosen && (ev.chosen['+x'] || ev.chosen['-x']);

  if (!sidesAvail) {
    // ---- 模板回退（无可靠照片证据）：保留旧行为，但把原因写进计划 ----
    const wingRoom = keelX0;
    let part = null, atX = null, z0 = 0, rot = 0;
    if (wingRoom >= 3 && Z >= 6) { part = '54383'; atX = keelX0 - 3; z0 = Math.max(0, Math.floor((Z - 6) / 2)); }
    else if (wingRoom >= 2 && Z >= 3) { part = '43722'; atX = keelX0 - 2; z0 = Math.max(0, Math.floor((Z - 3) / 2)); }
    else if (wingRoom >= 1 && Z >= 2) { part = '3023'; atX = keelX0 - 1; z0 = Math.max(0, Math.floor((Z - 2) / 2)); rot = 90; }
    return {
      mode: 'template-fallback',
      reason: ev?.ok === false
        ? `照片证据不足（${ev.reason}）：退回按剩余空间选件的模板方案，翼色仍取顶部色带`
        : '未提供主翼照片证据：退回按剩余空间选件的模板方案',
      part, atX, z0, rot,
      evidence: ev ? { ok: ev.ok, reason: ev.reason ?? null, warnings: ev.warnings ?? [] } : null,
    };
  }

  // 两侧合并：斜边方向、弦长中心都取两照片的中位数（左右分开测过，取中位即可）
  const collect = (key) => {
    const vals = [];
    for (const s of ['+x', '-x']) {
      const c = ev.chosen[s];
      if (!c) continue;
      const per = ev.perPhoto?.find((p) => p.id === c.evidence?.photoId);
      const sideEv = per?.sides?.[s];
      if (sideEv && Number.isFinite(sideEv[key])) vals.push(sideEv[key]);
      const errs = ev.sides?.[s]?.crossCheck;
      if (errs && Number.isFinite(errs[key])) vals.push(errs[key]);
    }
    if (!vals.length) return null;
    vals.sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)];
  };
  const chordZ0 = collect('rootZ0');
  const chordZ1 = collect('rootZ1');
  const leans = ev.perPhoto?.flatMap((p) => Object.values(p.sides || {}).map((s) => s?.tipLeans)).filter(Boolean) ?? [];
  const tipLeans = leans.length ? leans.sort()[Math.floor(leans.length / 2)] : null;
  const rot = tipLeans === 'nose' ? 90 : 270;

  const perSide = {};
  for (const side of ['+x', '-x']) {
    const c = ev.chosen[side];
    if (!c) { perSide[side] = null; continue; }
    const span = c.spanStuds ?? 4;
    const chord = c.rootChordStuds ?? 2;
    // 底层翼件紧贴机腹外沿向外铺；上层件向机身内侧错 1 格（露出翼尖端饰），
    // 内端因此仍压在机腹顶面凸点上 ⇒ 翼根是真凸点扣合，不是面贴面假连通。
    const underX0 = side === '-x' ? bellyX0 - span : bellyX0 + bellyW;
    const topX0 = side === '-x' ? underX0 + 1 : underX0 - 1;
    const z0 = Math.max(0, Math.min(Z - chord, Math.round((chordZ0 != null && chordZ1 != null ? (chordZ0 + chordZ1) / 2 : Z / 2) - chord / 2)));
    perSide[side] = {
      underPart: c.part, underColor: c.underColor ?? c.color,
      topPart: c.part, topColor: c.topColor ?? c.color,
      underX0, topX0, z0, rot, span, chord,
      topLayY: 1, underLayY: 0,
      tipExposedStuds: Math.abs(underX0 - topX0),
      tipColor: c.topColor ?? c.color,
      tipOrnamentColor: c.tipOrnament?.color ?? null,
      sameColorLayers: (c.underColor ?? c.color) === (c.topColor ?? c.color),
      confidence: c.scoreMargin != null ? Math.max(0.45, Math.min(0.9, 0.9 - c.scoreMargin * 0.2)) : 0.6,
      evidence: c.evidence ?? null,
      alternatives: c.alternatives ?? [],
    };
  }

  return {
    mode: 'photo-evidence',
    perSide,
    tipLeans,
    chordZ: chordZ0 != null && chordZ1 != null ? [+chordZ0.toFixed(2), +chordZ1.toFixed(2)] : null,
    asymmetric: !ev.symmetric,
    source: {
      photoIds: [...new Set((ev.perPhoto || []).map((p) => p.id))],
      scale: ev.scale?.primary,
      warnings: ev.warnings ?? [],
    },
    reason: `主翼取自实拍局部证据：弦长中心 z=${chordZ0 != null ? ((chordZ0 + chordZ1) / 2).toFixed(2) : '?'}，`
      + `翼尖向${tipLeans === 'nose' ? '机头' : '机尾'}收窄（rot=${rot}），`
      + `上翼面色 ${Object.values(perSide).map((v) => v?.topColor).join('/')}、下翼面色 ${Object.values(perSide).map((v) => v?.underColor).join('/')}`,
  };
}

/** 脚手架整体计划：尺寸 / 分层色带 / 砖层 / 顶盖 / 顶部余数薄板 / 孔洞 / 对称模式 */
export function planScaffold(diagnosis, opts = {}) {
  const dimsRaw = diagnosis?.solvedDimensions || solveToIntegerGrid(diagnosis?.dimensionSolver);
  const override = opts.dims || {};
  const X = Math.max(2, Math.round(override.xStuds ?? dimsRaw.xStuds ?? 8));
  const Z = Math.max(2, Math.round(override.zStuds ?? dimsRaw.zStuds ?? X));
  const Y = Math.max(2, Math.round(override.yPlates ?? dimsRaw.yPlates ?? 9));
  const dims = { xStuds: X, zStuds: Z, yPlates: Y };
  const dimsOverride = override.xStuds != null || override.zStuds != null || override.yPlates != null;
  const dimsSource = dimsOverride ? 'command-line' : 'dimensionSolver';
  // 诊断反解的原始格数：solvedDimensions 已是取整值，优先取 dimensionSolver.targets 的浮点解
  const targets = diagnosis?.dimensionSolver?.targets || {};
  const solvedFloat = {
    xStuds: Number.isFinite(targets.targetXStuds) ? targets.targetXStuds : (dimsRaw.xStuds ?? X),
    zStuds: Number.isFinite(targets.targetZStuds) ? targets.targetZStuds : (dimsRaw.zStuds ?? Z),
    yPlates: Number.isFinite(targets.targetYPlates) ? targets.targetYPlates : (dimsRaw.yPlates ?? Y),
  };

  const bands = normalizeScaffoldBands(diagnosis, X).map((b) => ({
    ...b,
    yStart: Math.max(0, Math.round(Y - (b.toTopPct / 100) * Y)),
    yEnd: Math.min(Y, Math.round(Y - (b.fromTopPct / 100) * Y)),
  }));

  const holeVerdict = diagnosis?.orthoHole?.center || { present: false };
  const symmetry = planScaffoldSymmetry(diagnosis, dims, opts);
  const archetypeInfo = resolveScaffoldArchetype(diagnosis, dims, opts);
  const wingEvidence = opts.wingEvidence ?? diagnosis?.wingEvidence ?? null;
  const fuselage = archetypeInfo.archetype === 'fuselage-wing' ? buildFuselageWingPlan(dims, bands, wingEvidence) : null;
  // 接缝风险：diagnoseConversion 的 seamDiagnosis（悬臂断连 / 垂直通缝）。缺省视为无风险。
  const seamRaw = diagnosis?.seamDiagnosis || null;
  const seam = {
    risk: !!(seamRaw && (seamRaw.hasDetachedCantilevers || seamRaw.hasVerticalThroughSeams)),
    hasDetachedCantilevers: !!seamRaw?.hasDetachedCantilevers,
    hasVerticalThroughSeams: !!seamRaw?.hasVerticalThroughSeams,
    detachedPairs: Array.isArray(seamRaw?.detachedPairs) ? seamRaw.detachedPairs.length : 0,
    throughSeams: Array.isArray(seamRaw?.throughSeams) ? seamRaw.throughSeams.length : 0,
    window: Number.isFinite(seamRaw?.window) ? seamRaw.window : null,
  };

  const nBrick = Math.floor(Y / 3);
  const rest = Y - nBrick * 3;
  const courses = [];
  let prevW = X;
  for (let i = 0; i < nBrick; i++) {
    const y = i * 3;
    const band = bandAtPct(bands, Y > 0 ? ((Y - y) / Y) * 100 : 0);
    const w = Math.max(2, Math.min(prevW, band.widthStuds, X));
    prevW = w;
    const x0 = Math.floor((X - w) / 2);
    let hole = null;
    if (holeVerdict.present && i > 0 && w >= 4) {
      const hx = Math.max(1, Math.min(Math.round((holeVerdict.wFrac ?? 0.3) * w), w - 2));
      const hz = Math.max(1, Math.min(Math.round((holeVerdict.hFrac ?? 0.3) * Z), Z - 2));
      hole = { x: Math.floor((w - hx) / 2), z: Math.floor((Z - hz) / 2), w: hx, d: hz };
    }
    courses.push({
      y, x0, z0: 0, w, d: Z,
      band: band.band,
      color: band.color,
      colorName: band.colorName,
      alts: band.alts,
      hole,
      // 相邻层正交交替：偶数层长边沿 x（rot 0 为主），奇数层长边沿 z（rot 90 为主）。
      // 主方向交替后，同一条竖向平面上的砖缝不会在上下层共面对顶，从而杜绝共面垂直通缝。
      parity: i % 2,
      mainAxis: i % 2 === 0 ? 'x' : 'z',
      pattern: i % 2 === 1 ? 'B' : 'A',
      module: 'layer' + (i + 1),
      cap: null,
      candidateParts: scaffoldCandidatePartIds(w),
      // P10：形状提示透传到砖层（既有字段不变；仅供注释与替换模板使用，不改变铺砌逻辑）
      shapeHint: band.shapeHint || 'box',
      slopeDir: band.slopeDir ?? null,
      shapeParts: Array.isArray(band.shapeParts) ? band.shapeParts : [],
      shapeConfidence: band.shapeConfidence ?? null,
      shapeReason: band.shapeReason ?? null,
    });
  }

  // 顶盖十字：仅当对称模式成立且臂长足够时替换最上一层砖层
  let cap = null;
  const topCourse = courses.length ? courses[courses.length - 1] : null;
  if (topCourse && symmetry.mode !== 'none' && opts.cap !== false && courses.length >= 2) {
    const w = topCourse.w, d = topCourse.d;
    let pw = Math.min(4, w);
    if ((w - pw) % 2 !== 0) pw -= 1;
    pw = Math.max(2, pw);
    let pd = Math.min(4, d);
    if ((d - pd) % 2 !== 0) pd -= 1;
    pd = Math.max(2, pd);
    const availX = w - pw;
    const availZ = d - pd;
    const len = Math.min(4, availX);
    if (len >= 1) {
      // 四臂模板需要「顶盖平台在 X/Z 两向都留出至少 len 格」：平台 w×d 必须是正方形，
      // 且 z 向余量 availZ 不小于臂长 len，否则四臂会有一向落空 —— 此时降级为左右镜像（mirror）。
      const requestedMode = symmetry.mode;
      let mode = symmetry.mode;
      let downgrade = '';
      if ((mode === 'diagonalQuad' || mode === 'orthoQuad') && !(w === d && len <= availZ)) {
        mode = 'mirror';
        downgrade = '顶盖平台 ' + w + 'x' + d + ' 格不是正方形或 z 向余量 ' + availZ + ' < 臂长 ' + len
          + '，四臂无法闭合，降级为左右镜像 b.mirror(..., { centerX })';
      }
      const px = topCourse.x0 + Math.floor((w - pw) / 2);
      const pz = topCourse.z0 + Math.floor((d - pd) / 2);
      const armZ = pz + (pd % 2 === 0 ? Math.floor(pd / 2) : Math.floor((pd - 1) / 2));
      const part = len >= 4 ? '3010' : len === 3 ? '3622' : len === 2 ? '3004' : '3005';
      // interlockedCross 的落位参数：中心核取「顶盖中央平台」的几何中心。
      // center 必须是整数格（builder 侧硬校验），故平台宽/深为奇数时把中心取整到最近的格心。
      const centerX = Math.round(px + pw / 2);
      const centerZ = Math.round(pz + pd / 2);
      // 臂长必须收敛到「核边到本层外沿」的真实空间：interlockedCross 的 armLength 指**核外**格数，
      // 四臂穿芯后整层横向跨度 = coreSize + 2·armLength。若超出本层 w×d，外臂末端会飞出模型外沿、
      // 末端 1×1 补件没有任何支撑（validate 直接报 floating）。故 armLength ≤ (min(w,d) − pw)/2。
      const armRoom = Math.floor((Math.min(w, d) - pw) / 2);
      const armLength = Math.max(1, Math.min(len, armRoom));
      cap = {
        mode,
        requestedMode,
        downgrade,
        x0: px,
        z0: pz,
        pw,
        pd,
        part,
        len,
        at: [px + pw, topCourse.y, armZ],
        center: [topCourse.x0 + w / 2, topCourse.z0 + d / 2],
        // interlockedCross 参数（P5 builder 原语；不存在时生成脚本走 diagonalQuad/orthoQuad 降级）。
        // interlockedCross 只有一个 coreSize（正方核），平台 pw×pd 非正方形时不可用 → interlock 置 null。
        interlock: pw === pd
          ? {
            center: [centerX, centerZ],
            coreSize: pw,                     // 中心核 = 顶盖中央平台（pw 已收敛为偶数）
            armLength,                        // 臂向核外挑出的格数（已收敛到本层可用空间）
            y: topCourse.y,
            h: 3,                             // 砖层（与所在 course 的 3 片厚一致）
            mode: 'penetrate',                // 外臂穿芯：跨缝咬合
          }
          : null,
      };
      topCourse.cap = cap;
    }
  }

  const plates = [];
  const topColor = topCourse ? topCourse.color : (bands[0]?.color ?? 71);
  for (let k = 0; k < rest; k++) {
    const y = nBrick * 3 + k;
    if (cap) plates.push({ y, x0: cap.x0, z0: cap.z0, w: cap.pw, d: cap.pd, color: topColor });
    else if (topCourse) plates.push({ y, x0: topCourse.x0, z0: topCourse.z0, w: topCourse.w, d: topCourse.d, color: topColor });
    else plates.push({ y, x0: 0, z0: 0, w: X, d: Z, color: topColor });
  }

  // Visual Hull 计划：优先复用诊断阶段已经拟合好的 parts（diagnosis.visualHull.parts），
  // 只有拿不到 parts、但拿到了 grid 时才在本层重新拟合。
  //
  // 为什么优先 parts：`fitHullToParts` 内部含 6 轮 validate + 接缝修补，是整条诊断里最贵的一步；
  // `diagnoseConversion` 已经跑过一次并把结果放在 diagnosis.visualHull 上，这里再跑一遍
  // 既浪费也会与诊断结论不一致（两处的 defaultColor / useSlopes 默认值不完全相同）。
  // `opts.noVisualHull` 是显式的降级开关：用户想要模板/色带骨架时用它，而不是靠改照片。
  const vhDisabled = opts.noVisualHull === true;
  const vhGrid = vhDisabled ? null : (diagnosis?.visualHull?.grid || opts.visualHull?.grid || null);
  let visualHullPlan = null;
  if (vhDisabled) {
    visualHullPlan = null;
  } else if (Array.isArray(diagnosis?.visualHull?.parts) && diagnosis.visualHull.parts.length > 0) {
    // 诊断阶段已拟合好：直接复用，不再重算
    visualHullPlan = {
      grid: diagnosis.visualHull.grid ?? null,
      parts: diagnosis.visualHull.parts,
      model: diagnosis.visualHull.model
        || { meta: { name: opts.name || 'Visual Hull Scaffold', front: '+z' }, parts: diagnosis.visualHull.parts },
      stats: diagnosis.visualHull.fitStats || diagnosis.visualHull.stats || { totalParts: diagnosis.visualHull.parts.length },
    };
  } else if (vhGrid) {
    // 只有 grid、没有 parts（例如直接调 planScaffold 的调用方）：在本层补拟合
    try {
      const fitted = fitHullToParts(vhGrid, {
        catalog: opts.catalog,
        name: opts.name || 'Visual Hull Scaffold',
        defaultColor: bands[bands.length - 1]?.color ?? 71,
        useSlopes: opts.useSlopes !== false,
        // Track B / B1：与诊断阶段同一语义（默认关闭）
        ...(opts.partAccurate === true ? { partAccurate: true } : {}),
      });
      visualHullPlan = {
        grid: vhGrid,
        parts: fitted.parts,
        model: fitted.model,
        stats: fitted.stats,
      };
    } catch {
      visualHullPlan = null;
    }
  }

  return {
    name: String(opts.name || 'scaffold').replace(/[^\w.-]+/g, '-'),
    archetype: archetypeInfo.archetype,
    archetypeReason: archetypeInfo.reason,
    fuselage,
    wingEvidence: wingEvidence ? {
      ok: wingEvidence.ok,
      reason: wingEvidence.reason ?? null,
      chosen: wingEvidence.chosen ?? null,
      sides: wingEvidence.sides ?? null,
      scale: wingEvidence.scale ?? null,
      warnings: wingEvidence.warnings ?? [],
      planPhotos: wingEvidence.planPhotos ?? [],
    } : null,
    dims,
    dimsSource,
    dimsRaw: solvedFloat,
    bands,
    courses,
    plates,
    cap,
    hole: holeVerdict,
    symmetry,
    seam,
    visualHull: visualHullPlan,
    prescriptions: Array.isArray(diagnosis?.prescriptions) ? diagnosis.prescriptions : [],
    sources: opts.sources || {},
    generatedAt: opts.generatedAt || new Date().toISOString(),
    outRel: opts.outRel || null,
  };
}


const SCAFFOLD_TILE_HELPER = [
  '// 分行铺砌：pattern A 为顺砌；pattern B 的 z 向首带缩为 1 格、x 向首段避让 4 长件。',
  '// mainAxis 决定本层的主方向：',
  '//   "x" —— 长边沿 x，2 格宽条带沿 z 排列（默认，pattern A/B 的错位都在这套坐标里生效）；',
  '//   "z" —— 长边沿 z，2 格宽条带沿 x 排列（等价于把整层绕竖直轴转 90°，是相邻层正交交替的实现方式）。',
  '// 相邻层 mainAxis 交替后，同一竖向平面上的砖缝不会共面对顶 —— 这是「杜绝共面垂直通缝」的关键。',
  'function tileRect(opts) {',
  '  const W = Math.max(1, Math.round(opts.w));',
  '  const D = Math.max(1, Math.round(opts.d));',
  '  const pieces = opts.pieces || BRICK_TILES;',
  '  const pattern = opts.pattern || "A";',
  '  const mainAxis = opts.mainAxis === "z" ? "z" : "x";',
  '  const hole = opts.hole || null;',
  '  // 主方向为 z 时把整层转置后再铺：逻辑坐标 (u,v) = (z,x)，最后再转回世界坐标。',
  '  // 这样「条带沿 v 排列、长边沿 u」的统一算法对两个主方向都成立，只需交换输出坐标与 rot。',
  '  const Wl = mainAxis === "x" ? W : D;',
  '  const Dl = mainAxis === "x" ? D : W;',
  '  const occ = [];',
  '  for (let z = 0; z < Dl; z++) occ.push(new Array(Wl).fill(false));',
  '  if (hole) {',
  '    const hx0 = Math.max(0, Math.round(mainAxis === "x" ? hole.x : hole.z));',
  '    const hz0 = Math.max(0, Math.round(mainAxis === "x" ? hole.z : hole.x));',
  '    const hx1 = Math.min(Wl, Math.round((mainAxis === "x" ? hole.x : hole.z) + (mainAxis === "x" ? hole.w : hole.d)));',
  '    const hz1 = Math.min(Dl, Math.round((mainAxis === "x" ? hole.z : hole.x) + (mainAxis === "x" ? hole.d : hole.w)));',
  '    for (let z = hz0; z < hz1; z++) for (let x = hx0; x < hx1; x++) occ[z][x] = true;',
  '  }',
  '  const byDepth = new Map();',
  '  for (const p of pieces) {',
  '    if (!byDepth.has(p[2])) byDepth.set(p[2], []);',
  '    byDepth.get(p[2]).push(p);',
  '  }',
  '  for (const list of byDepth.values()) list.sort((a, b) => b[1] - a[1]);',
  '  const unit = pieces.find((p) => p[1] === 1 && p[2] === 1) || pieces[pieces.length - 1];',
  '  const bands = [];',
  '  // 条带切分：pattern A 从 0 起按 2 格宽顺砌；pattern B 的**首带缩为 1 格宽**，',
  '  // 于是 B 的横向条带边界整体比 A 右移 1 格（A: 0,2,4,... ；B: 1,3,5,...）。',
  '  // 配合 mainAxis 正交交替（A 沿 x / B 沿 z），A 层的沿轴接缝与 B 层的横向边界必然错开，',
  '  // 不会在同一竖向平面上一路对顶成共面垂直通缝。',
  '  let zb = 0;',
  '  if (pattern === "B" && Dl > 1) { bands.push([0, 1]); zb = 1; }',
  '  while (zb < Dl) { const e = Math.min(Dl, zb + 2); bands.push([zb, e]); zb = e; }',
  '  const out = [];',
  '  const fits = (pw, pd, x, z0) => {',
  '    if (x + pw > Wl || z0 + pd > Dl) return false;',
  '    for (let dz = 0; dz < pd; dz++) for (let dx = 0; dx < pw; dx++) if (occ[z0 + dz][x + dx]) return false;',
  '    return true;',
  '  };',
  '  const place = (p, x, z0) => {',
  '    const pw = p[1], pd = p[2];',
  '    for (let dz = 0; dz < pd; dz++) for (let dx = 0; dx < pw; dx++) occ[z0 + dz][x + dx] = true;',
  '    // 逻辑坐标 -> 世界坐标：x 主方向原样；z 主方向把 (u,v) 交换并按 z 主方向补 90°',
  '    if (mainAxis === "x") out.push({ part: p[0], x: x, z: z0, w: pw, d: pd, rot: p[3] });',
  '    else out.push({ part: p[0], x: z0, z: x, w: pd, d: pw, rot: (p[3] + 90) % 180 });',
  '  };',
  '  for (const band of bands) {',
  '    const z0 = band[0], depth = band[1] - band[0];',
  '    const list = byDepth.get(depth) || [];',
  '    let x = 0, first = true;',
  '    while (x < Wl) {',
  '      if (occ[z0][x]) { x++; first = false; continue; }',
  '      let chosen = null;',
  '      for (const p of list) {',
  '        // pattern B 的每条条带首段都避开 4 长件（改用 3 长件），于是Along 轴的竖缝整体右移 1 格；',
  '        // 配合 mainAxis 正交交替，A 层与 B 层的沿轴接缝、横向接缝就都不在同一平面上。',
  '        if (first && pattern === "B" && p[1] === 4) continue;',
  '        if (fits(p[1], depth, x, z0)) { chosen = p; break; }',
  '      }',
  '      if (!chosen) chosen = unit;',
  '      place(chosen, x, z0);',
  '      x += chosen[1];',
  '      first = false;',
  '    }',
  '  }',
  '  for (let zz = 0; zz < Dl; zz++) {',
  '    for (let xx = 0; xx < Wl; xx++) { if (!occ[zz][xx]) place(unit, xx, zz); }',
  '  }',
  '  return out;',
  '}',
].join('\n');

function orderHullParts(parts, parentsOf) {
  const ids = new Set(parts.map((p) => p.id));
  for (const p of parts) {
    for (const parent of parentsOf(p)) {
      if (!ids.has(parent)) throw new Error(`Visual Hull 零件 ${p.id} 引用了不存在的父件 ${parent}`);
    }
  }
  // Pick the earliest ready part in the existing height/step/position order.
  const pending = parts.slice();
  const ordered = [];
  const placedIds = new Set();
  while (pending.length) {
    const index = pending.findIndex((p) => parentsOf(p).every((parent) => placedIds.has(parent)));
    if (index < 0) throw new Error(`Visual Hull 零件的 mount / snap 引用成环：${pending.map((p) => p.id).join(', ')}`);
    const [part] = pending.splice(index, 1);
    ordered.push(part);
    placedIds.add(part.id);
  }
  return ordered;
}

/**
 * generateScaffoldCode：把 diagnoseConversion 的诊断结果编译成一份可直接运行的 ES Module 搭建脚手架。
 * 输出脚本包含：① createBuilder 初始化与目录加载；② 按 solvedDimensions + layerProfile 生成的分层铺砖骨架
 * （每层标注 Y 片区间 [yStart..yEnd]、实拍目标宽度格数、推荐 LDraw 主色号与候选零件号）；
 * ③ 由实拍对称特征自动预填的 b.diagonalQuad / b.orthoQuad / b.mirror 顶盖十字模板；
 * ④ 尾部 b.assert() + b.save()。附处方 TODO 块，弱模型只需替换零件号即可进入 diff 迭代。
 */
export function generateScaffoldCode(diagnosis, opts = {}) {
  const plan = planScaffold(diagnosis, opts);
  const dims = plan.dims;
  const X = dims.xStuds, Z = dims.zStuds, Y = dims.yPlates;
  const name = plan.name;
  const outRel = plan.outRel || ('out/' + name + '.brick.json');
  const hullParts = plan.visualHull?.parts ?? [];
  const hasMountedParts = hullParts.some((p) => p.mount || p.snap || (p.up && p.up !== '+y'));
  // 局部拆合后顺序号已不能代表零件身份。沿用带挂载件的显式 id 分支以对齐搜索报告。
  // 17-G 结构搜索采纳后同理：成品零件的 id 与搜索记录必须一致。
  // 17-H 多假设选定某一套骨架时同理：生成脚本必须逐件重建被选中的那份成品（id 一并保留）。
  const keepHullIds = (opts.localSearch === true && plan.visualHull?.stats?.partAccurate?.observationPriors?.search?.accepted > 0)
    || (opts.structureSearch === true && plan.visualHull?.stats?.partAccurate?.structureSearch?.accepted > 0)
    || (opts.multiHypothesis === true && Boolean(plan.visualHull?.stats?.partAccurate?.hypotheses?.selectedId));
  const L = [];
  const push = (...lines) => L.push(...lines);

  push('#!/usr/bin/env node');
  push('// ============================================================================');
  push('// BrickKit 自动脚手架（由 node cli/brickkit.mjs scaffold 生成；头注释由生成器维护）');
  push('// 模型名   : ' + name);
  push('// 生成时间 : ' + plan.generatedAt);
  push('// 诊断输入 : ' + (plan.sources.photos || '(未提供照片清单)') + (plan.sources.model ? ' + ' + plan.sources.model : '（纯照片模式 · 尺寸由基准模型反解）'));
  push('// 求解尺寸 : ' + X + ' 格(X) x ' + Z + ' 格(Z) x ' + Y + ' 片(Y)  —— '
    + (plan.dimsSource === 'command-line'
      ? ('--dims 显式指定' + (plan.dimsRaw && plan.dimsRaw.xStuds != null
        ? '（诊断反解为 X=' + plan.dimsRaw.xStuds + ', Z=' + plan.dimsRaw.zStuds + ', Y=' + plan.dimsRaw.yPlates + '，已按整数格取整覆盖）'
        : ''))
      : '来自 dimensionSolver 三向比例反解（四舍五入到整数格）'));
  push('// 对称模板 : ' + plan.symmetry.mode + ' —— ' + plan.symmetry.reason);
  if (plan.archetype === 'fuselage-wing') {
    push('// 构型原型 : fuselage-wing —— ' + plan.archetypeReason);
    if (plan.fuselage?.wings) {
      const w = plan.fuselage.wings;
      push('// 主翼来源 : ' + (w.mode === 'photo-evidence'
        ? ('实拍局部证据（' + (w.source?.photoIds || []).join(' + ') + '）；' + w.reason)
        : ('模板回退 —— ' + w.reason)));
      if (w.mode === 'photo-evidence') {
        for (const side of ['-x', '+x']) {
          const s = w.perSide?.[side];
          if (!s) continue;
          push('//   翼 ' + side + '：件 ' + s.underPart + '（底层色 ' + s.underColor + '）x[' + s.underX0 + '..' + (s.underX0 + s.span) + ') '
            + 'y=' + s.underLayY + ' z[' + s.z0 + '..' + (s.z0 + s.chord) + ') rot=' + s.rot
            + '；上层 x[' + s.topX0 + '..' + (s.topX0 + s.span) + ') y=' + s.topLayY
            + '；翼尖端饰 ' + s.tipExposedStuds + ' 格色 ' + s.tipColor
            + '；置信 ' + s.confidence + (s.alternatives?.length ? '；备选 ' + s.alternatives.map((a) => a.part).join('/') : ''));
        }
      }
      for (const warn of (w.source?.warnings || []).slice(0, 4)) push('// 证据告警 : ' + warn);
    }
  }
  push('// 接缝风险 : ' + (plan.seam.risk
    ? ('检出（断连件对 ' + plan.seam.detachedPairs + ' 组，垂直通缝 ' + plan.seam.throughSeams + ' 条，局部窗口 ±' + plan.seam.window + ' 片）'
      + ' -> 顶盖改用 b.interlockedCross(...) 交错穿芯咬合；铺砖层已按 parity 正交交替')
    : '未检出（悬臂断连 0 组 / 垂直通缝 0 条），铺砖层仍按 parity 正交交替铺砌'));
  push('// 错缝策略 : 相邻砖层主方向正交交替（偶数层长边沿 X / 奇数层长边沿 Z），同一条竖向平面上的砖缝'
    + '不会在上下层共面对顶 —— 杜绝共面垂直通缝；顶盖十字再用 interlockedCross 穿芯锁死外臂。');
  if (plan.visualHull?.parts?.length) {
    push('// Visual Hull : 已启用（体素雕刻拟合 ' + plan.visualHull.parts.length + ' 件零件，含色彩投票 / 4 向斜坡 / 错缝咬合，优先按层输出）');
  }
  push('// 中央孔洞 : ' + (plan.hole && plan.hole.present
    ? ('检出（' + Math.round((plan.hole.wFrac ?? 0) * 100) + '% x ' + Math.round((plan.hole.hFrac ?? 0) * 100) + '% 包围盒跨度，来源 ' + (plan.hole.source || '正交图') + '），骨架在底层以上留中央空腔')
    : ('未检出（' + ((plan.hole && plan.hole.reason) || '无正交图') + '），逐层实心铺砌')));
  // P10：形状识别总览（只列非 box 的色带；box 是缺省值不必刷屏）
  {
    const shaped = plan.bands.filter((b) => b.shapeHint && b.shapeHint !== 'box');
    push('// 层带形状 : ' + (shaped.length
      ? shaped.map((b) => 'band ' + b.band + '=' + b.shapeHint + (b.slopeDir ? '/' + b.slopeDir : '')
        + (b.shapeParts && b.shapeParts.length ? '(' + b.shapeParts.slice(0, 3).join(' ') + ')' : '')).join('；')
      : '全部为常规方块（未检出斜坡/圆柱/十字截面）'));
  }
  push('// ----------------------------------------------------------------------------');
  push('// 分层色带（实拍高度分带 -> 自底向上的 Y 片区间 / 目标宽度 / LDraw 主色）：');
  for (const b of plan.bands) {
    push('//   band ' + String(b.band).padStart(2) + '  y[' + b.yStart + '..' + b.yEnd + '] 片'
      + '  目标宽 ' + b.widthStuds + '/' + X + ' 格'
      + '  主色 ' + b.color + '(' + b.colorName + ')'
      + (b.alts && b.alts.length > 1 ? '  候选色 ' + b.alts.join('/') : '')
      + (b.deltaStuds != null ? '  实拍宽差 ' + (b.deltaStuds > 0 ? '+' : '') + b.deltaStuds + ' 格' : '')
      // P10：形状提示（放在最尾，前面既有字段的措辞与顺序保持不变）
      + '  [形状: ' + (b.shapeHint || 'box') + (b.slopeDir ? ' ' + b.slopeDir : '') + ']');
    if (b.candidateParts && b.candidateParts.length) {
      push('//     候选砖（宽度 ≤ ' + b.widthStuds + ' 格，可直接替换占位砖号）：' + b.candidateParts.join(' '));
    }
    if (b.shapeHint && b.shapeHint !== 'box') {
      const shapeLabel = SHAPE_LABELS[b.shapeHint] || b.shapeHint;
      push('//     形状判定：' + shapeLabel + (b.slopeDir ? '，坡向 ' + b.slopeDir : '')
        + (Number.isFinite(b.shapeConfidence) ? '（置信度 ' + b.shapeConfidence + '）' : ''));
      if (b.shapeParts && b.shapeParts.length) {
        push('//     异形件候选（按优先级，可直接替换占位砖号）：' + b.shapeParts.join(' '));
      }
      if (b.shapeReason) push('//     判据：' + b.shapeReason);
    }
  }
  push('// ----------------------------------------------------------------------------');
  // 顶盖模板的实际落位模式可能与对称诊断不同（平台非正方形 / 臂长不足时降级为 mirror）
  if (plan.cap && plan.cap.downgrade) {
    push('// 顶盖降级 : 对称诊断为 ' + plan.symmetry.mode + '，但' + plan.cap.downgrade);
  }
  push('// 用法：node ' + outRel.replace(/[.]brick[.]json$/, '.mjs') + ' [--out 自定义输出路径] [--model-out 自定义 .brick.json 路径]');
  push('// 注意：脚本通过 import.meta.url 反查仓库根并 import ../src/core/builder.js，因此**必须位于 brickkit 仓库内**运行；');
  push('//       仓库外的脚本请用 BRICKKIT_ROOT 指向仓库根，或先 cp 回仓库 scripts/ 下再执行。');
  push('// ============================================================================');
  push('');

  push("import fs from 'node:fs';");
  push("import path from 'node:path';");
  push("import { fileURLToPath, pathToFileURL } from 'node:url';");
  push('');
  push('const HERE = path.dirname(fileURLToPath(import.meta.url));');
  push('// 从脚本所在目录向上寻找仓库根（catalog/parts.json），也可用 BRICKKIT_ROOT 覆盖；');
  push('// 因此本脚本放在 scripts/、out/ 或仓库内任意子目录都能直接运行（不依赖 cwd）。');
  push('const ROOT = (() => {');
  push('  if (process.env.BRICKKIT_ROOT) return path.resolve(process.env.BRICKKIT_ROOT);');
  push('  let dir = HERE;');
  push('  for (let i = 0; i < 8; i++) {');
  push("    if (fs.existsSync(path.join(dir, 'catalog', 'parts.json'))) return dir;");
  push('    const up = path.dirname(dir);');
  push('    if (up === dir) break;');
  push('    dir = up;');
  push('  }');
  push("  throw new Error('找不到 brickkit 仓库根（catalog/parts.json）：本脚手架脚本必须位于 brickkit 仓库内运行（可放在 scripts/ 或 out/ 等任意子目录），"
    + "或设置环境变量 BRICKKIT_ROOT 指向仓库根。当前脚本位置：' + HERE);");
  push('})();');
  push('if (!fs.existsSync(path.join(ROOT, "src", "core", "builder.js"))) {');
  push("  throw new Error('仓库根 ' + ROOT + ' 下找不到 src/core/builder.js：脚手架脚本只能在 brickkit 仓库内执行"
    + "（或把 BRICKKIT_ROOT 指向真实仓库根）');");
  push('}');
  push('');
  push("const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));");
  push("const { createBuilder } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'builder.js')).href);");
  push("const ldrawPartsPath = path.join(ROOT, 'catalog', 'parts-ldraw.json');");
  push('const catalog = {');
  if (hasMountedParts) {
    // The fitter uses catalog geometry with the measured connector fields merged in.
    push("  parts: (await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'core.js')).href)).mergeCatalogParts(");
    push('    fs.existsSync(ldrawPartsPath) ? readJson(ldrawPartsPath).parts : {},');
    push("    readJson(path.join(ROOT, 'catalog', 'parts.json')).parts,");
    push('  ),');
  } else {
    push('  parts: {');
    push('    ...(fs.existsSync(ldrawPartsPath) ? readJson(ldrawPartsPath).parts : {}),');
    push("    ...readJson(path.join(ROOT, 'catalog', 'parts.json')).parts,");
    push('  },');
  }
  push("  colors: readJson(path.join(ROOT, 'catalog', 'colors.json')).colors,");
  push('};');
  push('');
  push('const argv = process.argv.slice(2);');
  push('const argOf = (key) => {');
  push("  const i = argv.indexOf('--' + key);");
  push('  return i >= 0 ? argv[i + 1] : undefined;');
  push('};');
  push('');

  push('// ===================== 诊断反解出的尺寸与分层骨架 =====================');
  push('// 尺寸来源：' + (plan.dimsSource === 'command-line'
    ? '--dims WxDxH 显式指定（诊断反解值见 dimsRaw，仅为参考）'
    : 'dimensionSolver 三向比例反解后四舍五入到整数格'));
  push('const SOLVED = ' + JSON.stringify({ xStuds: X, zStuds: Z, yPlates: Y }) + ';');
  if (plan.dimsRaw) push('const SOLVED_RAW = ' + JSON.stringify(plan.dimsRaw) + '; // 诊断反解的原始格数（未取整）');
  push('');
  push('// 分层色带：[yStart..yEnd] 为 Y 片区间（自底向上），widthStuds 为实拍目标宽度格数');
  push('const BANDS = [');
  for (const b of plan.bands) {
    push('  { band: ' + b.band + ', yStart: ' + b.yStart + ', yEnd: ' + b.yEnd + ', widthStuds: ' + b.widthStuds
      + ', color: ' + b.color + ', colorName: ' + JSON.stringify(b.colorName)
      + (b.alts && b.alts.length ? ', colorCandidates: ' + JSON.stringify(b.alts) : '') + ' },');
  }
  push('];');
  push('');
  push('// 砖层（3 片高）：相邻层正交交替 —— 偶数层主方向沿 X（长边沿 x、2 格宽条带沿 z 排列），');
  push('//   奇数层主方向沿 Z（长边沿 z、条带沿 x 排列）。相邻层正交交替后，同一条竖向平面上的砖缝');
  push('//   不会在上下层共面对顶，从根源杜绝共面垂直通缝（旧版全部同向 + pattern A/B 微错位仍会留缝）。');
  push('//   同时保留 pattern A/B 交替，double safety：A 层 z 向 2 格带从 0 起、B 层 z 向首带缩为 1 格。');
  push('const COURSES = [');
  for (const c of plan.courses) {
    push('  // 层 ' + c.module + ' | y[' + c.y + '..' + (c.y + 3) + ') 片 | 实拍带宽 ' + c.w + 'x' + c.d + ' 格 | LDraw 主色 ' + c.color + '(' + c.colorName + ')'
      + ' | parity ' + c.parity + '（主方向 ' + (c.mainAxis === 'x' ? 'X：长边沿 x' : 'Z：长边沿 z') + '）'
      + (c.hole ? ' | 中央空腔 ' + c.hole.w + 'x' + c.hole.d : '') + (c.cap ? ' | 顶盖十字(' + c.cap.mode + ')' : '')
      // P10：形状标签追加在行尾（行首既有字段的措辞/顺序不变，既有契约正则仍可匹配）
      + ' | [形状: ' + (c.shapeHint || 'box') + (c.slopeDir ? ' ' + c.slopeDir : '') + ']');
    if (c.candidateParts && c.candidateParts.length) {
      push('  //   候选砖号（宽 ≤ ' + c.w + ' 格）：' + c.candidateParts.join(' '));
    }
    if (c.shapeParts && c.shapeParts.length) {
      push('  //   异形件候选（' + (SHAPE_LABELS[c.shapeHint] || c.shapeHint) + '）：' + c.shapeParts.join(' '));
    }
    if (c.shapeHint === 'slope' || c.shapeHint === 'cslope') {
      // 只给一行指引；真正可执行的模板放在 placeCourse 里（那里 c/step/b 都在作用域内，取消注释即可跑）
      const part = c.shapeHint === 'slope' ? '3039' : '11477';
      push('  //   >>> 斜坡层：本层可按斜坡替换为 ' + part + '（可执行的替换模板见 placeCourse() 内 shapeHint 分支，取消注释即可试跑）');
    }
    push('  { y: ' + c.y + ', x0: ' + c.x0 + ', z0: ' + c.z0 + ', w: ' + c.w + ', d: ' + c.d
      + ', color: ' + c.color + ', band: ' + c.band + ', module: ' + JSON.stringify(c.module)
      + ', parity: ' + c.parity
      + ', mainAxis: ' + JSON.stringify(c.mainAxis || (c.parity ? 'z' : 'x'))
      + ', pattern: ' + JSON.stringify(c.pattern || 'A')
      + ', candidateParts: ' + JSON.stringify(c.candidateParts || [])
      + ', shapeHint: ' + JSON.stringify(c.shapeHint || 'box')
      + (c.slopeDir ? ', slopeDir: ' + JSON.stringify(c.slopeDir) : '')
      + ', hole: ' + (c.hole ? JSON.stringify(c.hole) : 'null')
      + ', cap: ' + (c.cap
        ? '{ x0: ' + c.cap.x0 + ', z0: ' + c.cap.z0 + ', pw: ' + c.cap.pw + ', pd: ' + c.cap.pd
          + ', mode: ' + JSON.stringify(c.cap.mode) + ', part: ' + JSON.stringify(c.cap.part)
          + ', len: ' + c.cap.len + ', at: ' + JSON.stringify(c.cap.at)
          + ', center: ' + JSON.stringify(c.cap.center)
          + ', interlock: ' + (c.cap.interlock ? JSON.stringify(c.cap.interlock) : 'null') + ' }'
        : 'null') + ' },');
  }
  push('];');
  push('');
  // 接缝风险标记：决定顶盖是否走 interlockedCross 分支
  push('// 接缝风险（seamDiagnosis）：' + (plan.seam.risk
    ? 'true —— 顶盖十字走 interlockedCross 穿芯咬合（builder 无此原语时自动降级为 diagonalQuad/orthoQuad）'
    : 'false —— 顶盖十字保持 diagonalQuad/orthoQuad 模板，但生成代码仍保留 interlockedCross 分支以备后续诊断翻出风险'));
  push('const SEAM_RISK = ' + (plan.seam.risk ? 'true' : 'false') + ';');
  push('');
  push('// 顶部余数薄板（Y 片 % 3 的部分，铺在顶盖平台或顶层带宽上）');
  push('// 候选薄板件：' + scaffoldPlateCandidates(X).join(' '));
  push('const TOP_PLATES = ' + JSON.stringify(plan.plates.map((p) => ({ y: p.y, x0: p.x0, z0: p.z0, w: p.w, d: p.d, color: p.color }))) + ';');
  push('');
  push('// 顶/底正交图中央孔洞结论（用于人工核对是否该保留内腔）');
  push('const ORTHO_HOLE = ' + JSON.stringify(plan.hole && plan.hole.present
    ? { present: true, wFrac: plan.hole.wFrac, hFrac: plan.hole.hFrac, source: plan.hole.source ?? null }
    : { present: false, reason: (plan.hole && plan.hole.reason) || 'none' }) + ';');
  push('');
  push('// ===================== 标准件铺砌表（按面积降序，贪心铺满不留缝）=====================');
  push('const BRICK_TILES = ' + JSON.stringify(BRICK_TILES) + ';');
  push('const PLATE_TILES = ' + JSON.stringify(PLATE_TILES) + ';');
  push('');
  push(SCAFFOLD_TILE_HELPER);
  push('');

  push('// ===================== 开始搭建 =====================');
  push('const b = createBuilder({');
  push('  catalog,');
  push('  meta: {');
  push('    name: ' + JSON.stringify(name) + ',');
  push("    front: '+z',");
  push('    buildScript: ' + JSON.stringify(plan.sources.script || outRel.replace(/[.]brick[.]json$/, '.mjs')) + ',');
  if (plan.sources.photos) push('    photoSet: ' + JSON.stringify(plan.sources.photos) + ',');
  if (plan.sources.model) push('    sourceModel: ' + JSON.stringify(plan.sources.model) + ',');
  push("    scaffold: { generator: 'brickkit scaffold', generatedAt: " + JSON.stringify(plan.generatedAt)
    + ', solvedDimensions: ' + JSON.stringify({ xStuds: X, zStuds: Z, yPlates: Y })
    + ', symmetryMode: ' + JSON.stringify(plan.symmetry.mode) + ' },');
  push('  },');
  push('});');
  push('');
  push('let stepNo = 0;');
  push('const nextStep = () => ++stepNo;');
  push('');
  push('function placeCourse(c) {');
  push('  const step = nextStep();');
  // P10：斜坡层的替换模板。**整段注释掉**（不参与执行），但作用域正确 —— 这里 c/step/b 都在，
  // 取消注释即可直接跑。放在 if (c.cap) 之前，保证「顶层也被判成斜坡」时模板不会被顶盖分支提前 return 掉。
  // 取消注释前须先删/注释掉下方的 tiles 平铺循环，否则同层会被平砖与斜坡各铺一遍（3D 穿模）。
  push('  // ---- P10 斜坡替换模板（本层 shapeHint 为 slope/cslope 时给出；取消注释前先删掉下方的平砖 tiles 平铺循环）----');
  push("  if (c.shapeHint === 'slope' || c.shapeHint === 'cslope') {");
  push("    // const SLOPE_PART = c.shapeHint === 'slope' ? '3039' : '11477';  // 线性斜坡用 3039，凸弧用 11477");
  push('    // const SLOPE_TILES = [');
  push("    //   [SLOPE_PART, 2, 2, 0], [SLOPE_PART, 2, 2, 90],");
  push("    //   ['3004', 2, 1, 0], ['3004', 1, 2, 90],   // 2×1 侧向斜坡（外沿收窄 1 格时补缝）");
  push("    //   ['3005', 1, 1, 0],   // 1×1 平砖兜底：tileRect 必须有一个 1×1 单元件才能铺满余格");
  push('    // ];');
  push('    // for (const t of tileRect({ w: c.w, d: c.d, pieces: SLOPE_TILES, pattern: c.pattern, mainAxis: c.mainAxis })) {');
  push("    //   // 只有 2×2 槽位换成斜坡件；3004/3005 是为补满余格而铺的平砖，必须保留原件号（否则同层会与斜坡件重叠穿模）");
  push("    //   const partNo = (t.w === 2 && t.d === 2) ? SLOPE_PART : t.part;");
  push("    //   b.add(partNo, c.color, { at: [c.x0 + t.x, c.y, c.z0 + t.z], rot: t.rot, step, module: c.module, status: 'inferred', note: c.module + ' 斜坡落坡（' + (c.slopeDir || '') + '）' });");
  push('    // }');
  push("    // 注意：本层若同时带 cap（顶盖十字），取消注释后请把下方的 cap 分支也一并调整（两者会争同一层）。");
  push('  }');
  push('  if (c.cap) {');
  push('    // ---- 顶盖十字：中央平台 + 对称外臂（模板由实拍对称诊断自动选择）----');
  push('    // 接缝风险高时改用 b.interlockedCross：外臂与中心核交替穿芯咬合，交界面上必然存在跨缝件，');
  push('    // 不再是「两块大砖面对面顶在一起」（v10 灯笼顶盖 y=28..34 的真实缺陷）。');
  push('    // **必须做 typeof 检查**：b.interlockedCross 由 builder 侧独立演进，旧构建器上没有这个方法，');
  push('    // 此时自动降级为 b.diagonalQuad / b.orthoQuad（仅靠对称放置，不保证穿芯咬合）。');
  push("    if (SEAM_RISK && c.cap.interlock && !c.hole && typeof b.interlockedCross === 'function') {");
  push('      // 交错穿芯咬合（mode=penetrate）：中心核 = 顶盖中央平台，外臂向核外挑 armLength 格、');
  push('      // 多出的 1 格插进核内，于是核内与核外都有实体砖跨过接缝线。');
  push('      b.interlockedCross(c.color, {');
  push('        center: c.cap.interlock.center, coreSize: c.cap.interlock.coreSize,');
  push('        armLength: c.cap.interlock.armLength, y: c.cap.interlock.y, h: c.cap.interlock.h,');
  push("        mode: 'penetrate', step, module: c.module, idPrefix: c.module,");
  push('      });');
  push('      // 中央平台已由 interlockedCross 的穿透层铺满，不再重复铺砌（重复 = 3D 穿模）。');
  push('      return;');
  push('    }');
  push('    if (SEAM_RISK) {');
  push('      // 降级分支：builder 上没有 interlockedCross（旧构建器），退回对称放置；');
  push('      // 此时**必须**人工补跨缝件（长砖横跨中心核与外臂的交界线）才能消除悬臂断连。');
  push("      console.warn('[scaffold] 当前 builder 没有 interlockedCross，顶盖降级为 ' + c.cap.mode + ' 对称放置；请手工补跨缝长砖/板锁死接缝');");
  push('    }');
  push('    for (const t of tileRect({ w: c.cap.pw, d: c.cap.pd, pieces: BRICK_TILES })) {');
  push("      b.add(t.part, c.color, { at: [c.cap.x0 + t.x, c.y, c.cap.z0 + t.z], rot: t.rot, step, module: c.module, status: 'inferred', note: c.module + ' 顶盖中央平台' });");
  push('    }');
  push("    if (c.cap.mode === 'diagonalQuad') {");
  push('      // 四向 45 度对角双轴镜像（D_2 群）：只给 +x 侧基准件，四向坐标由 builder 推导。');
  push('      // 单层装饰件（非承力外臂）优先用它 —— 坐标自动落整数格，不会手算出风车偏置。');
  push('      b.diagonalQuad(c.cap.part, c.color, {');
  push("        at: c.cap.at, center: c.cap.center, stepFn: () => step, module: c.module, status: 'inferred',");
  push("        note: '顶盖四向单臂（对角双轴镜像，臂长 ' + c.cap.len + ' 格）',");
  push('      });');
  push("    } else if (c.cap.mode === 'orthoQuad') {");
  push('      // 四向正交 90 度旋转（C4 群）：适用于俯视/仰视正交图 4 重旋转对称');
  push('      b.orthoQuad(c.cap.part, c.color, {');
  push("        at: c.cap.at, center: c.cap.center, stepFn: () => step, module: c.module, status: 'inferred',");
  push("        note: '顶盖四向单臂（正交 90 度旋转，臂长 ' + c.cap.len + ' 格）',");
  push('      });');
  push("    } else if (c.cap.mode === 'mirror') {");
  push('      const src = b.add(c.cap.part, c.color, {');
  push("        at: c.cap.at, step, module: c.module, status: 'inferred', note: '顶盖右臂（左臂由 mirror 生成）',");
  push('      });');
  push('      b.mirror([src.id], { centerX: c.cap.center[0], step });');
  push('    }');
  push('    return;');
  push('  }');
  push('  // 铺砖层：c.mainAxis 由 parity 决定（相邻层正交交替）。');
  push('  const tiles = tileRect({ w: c.w, d: c.d, hole: c.hole, pattern: c.pattern, mainAxis: c.mainAxis, pieces: BRICK_TILES });');
  push('  for (const t of tiles) {');
  push("    b.add(t.part, c.color, { at: [c.x0 + t.x, c.y, c.z0 + t.z], rot: t.rot, step, module: c.module, status: 'inferred', note: c.module + ' 第 ' + c.band + ' 色带（主方向 ' + c.mainAxis + '）' });");
  push('  }');
  push('}');
  push('');
const sortedHullParts = hullParts.slice().sort((a, b) => (a.at[1] - b.at[1])
  || ((a.step || 0) - (b.step || 0)) || (a.at[2] - b.at[2]) || (a.at[0] - b.at[0]));
const parentsOf = (p) => [p.mount, p.snap?.on].filter(Boolean);
const referencedIds = new Set(sortedHullParts.flatMap(parentsOf));
const orderedHullParts = referencedIds.size ? orderHullParts(sortedHullParts, parentsOf) : sortedHullParts;
const vhParts = orderedHullParts.map((p) => ({
      part: p.part,
      color: p.color,
      at: p.at,
      rot: p.rot || 0,
      step: p.step || 1,
      module: p.module || ('vh-y' + p.at[1]),
      // 侧装件（Track B / B1.5 的 SNOT 通道）必须把 up / snot 带到生成的脚本里，
      // 否则 builder 会因为 `at` 是小数而抛「at 必须是 3 个整数」。
      // 三个字段**只在真的需要时才写**：普通朝上件的输出逐字不变。
      ...(p.up && p.up !== '+y' ? { up: p.up } : {}),
      ...((Number.isInteger(p.snot) && (p.snot !== 0 || (p.up && p.up !== '+y'))) ? { snot: p.snot } : {}),
      ...((hasMountedParts && p.allowFloat === true) || p.at.some((v) => !Number.isInteger(v)) ? { allowFloat: true } : {}),
      ...(keepHullIds || referencedIds.has(p.id) || p.mount || (p.up && p.up !== '+y') ? { id: p.id } : {}),
      ...(p.mount ? { mount: p.mount } : {}),
      ...(p.snap ? { snap: p.snap } : {}),
      ...(hasMountedParts && p.rootAt && (p.snap || p.rootAt.some((v, i) => v !== p.at[i])) ? { rootAt: p.rootAt } : {}),
      ...(hasMountedParts && p.pose !== undefined ? { pose: p.pose } : {}),
    }));
  push('// Visual Hull 拟合零件序列（当多视角掩膜雕刻成功时，直接按砖层自底向上搭建真实外轮廓）');
  push('const VISUAL_HULL_PARTS = ' + JSON.stringify(vhParts) + ';');
  push('');
// ── Visual Hull 与构型模板的优先级 ────────────────────────────────────────────
// Visual Hull 是从**实拍掩膜直接雕刻**出来的体素再拟合的零件序列，它反映的就是这台
// 实物的真实外轮廓；而 `fuselage-wing` 之类构型模板是「看不出具体结构时」的降级骨架。
// 因此只要雕刻成功并拟合出零件，就必须走 Visual Hull 分支，不能被构型模板顶掉。
//
// 早先这里是 `if (archetype === 'fuselage-wing' && fuselage) { 模板骨架 } else if (vhParts) {...}`，
// 于是任何被判成有翼载具的照片（顶/底视检出横向外伸即可命中）都会走模板，
// Visual Hull 的 29 件拟合结果只被写进 `VISUAL_HULL_PARTS` 常量、从未被消费——
// 表现就是「纯照片模式永远只能出矩形/模板骨架」，与雕刻质量无关。
const useVisualHullBranch = vhParts.length > 0;
if (useVisualHullBranch) {
  push('// ===================== Visual Hull 体素骨架（实拍雕刻拟合，优先于构型模板）=====================');
  push('// 零件序列由多视角掩膜雕刻 + 逐层拟合得出，反映实物真实外轮廓（含斜坡件与逐层色带）。');
  push('// 构型模板（fuselage-wing 等）只在雕刻失败时作为降级选项，见下方 else 分支。');
  if (plan.archetype === 'fuselage-wing' && plan.fuselage) {
    push('// 注：本照片集同时命中了 fuselage-wing 构型，但 Visual Hull 已成功拟合 '
      + vhParts.length + ' 件，故按「实拍优先」采用本骨架；如需模板骨架请加 --no-visual-hull 后重新生成。');
  }
  push('');
  push('// 逐件按拟合结果搭建：at/rot/color 全部来自掩膜雕刻 + 色彩投票，不是模板坐标。');
  if (hasMountedParts || keepHullIds) {
    push('const reservedIds = new Set(VISUAL_HULL_PARTS.map((p) => p.id));');
    push('let nextPartId = 0;');
  }
  push('for (const p of VISUAL_HULL_PARTS) {');
  push('  if (p.step > stepNo) stepNo = p.step;');
  if (hasMountedParts || keepHullIds) {
    push('  let id = p.id;');
    push('  while (!id) {');
    push("    const candidate = 'p' + String(++nextPartId).padStart(3, '0');");
    push('    if (!reservedIds.has(candidate)) id = candidate;');
    push('  }');
    push('  // 用拟合结果的精确 at / snot 做碰撞检查，保留 snap 以供之后重算。');
    push("  const placed = b.add(p.part, p.color, { id, at: p.at, rot: p.rot, step: p.step, module: p.module,");
    push("    status: 'inferred', note: 'visual-hull', mount: p.mount, up: p.up, snot: p.snot, allowFloat: p.allowFloat, pose: p.pose });");
    push('  if (p.snap) {');
    push('    placed.snap = { ...p.snap };');
    push('    delete placed.rootAt;');
    push('  }');
    push('  if (p.rootAt) placed.rootAt = [...p.rootAt];');
  } else {
    push("  b.add(p.part, p.color, { at: p.at, rot: p.rot || 0, step: p.step, module: p.module, status: 'inferred', note: 'visual-hull',");
    push("    ...(p.up ? { up: p.up } : {}), ...(p.snot !== undefined ? { snot: p.snot } : {}), ...(p.allowFloat ? { allowFloat: true } : {}) });");
  }
  push('}');
  push('');
} else if (plan.archetype === 'fuselage-wing' && plan.fuselage) {
    push('// ===================== 四段式载具/飞行器骨架（--archetype fuselage-wing）=====================');
    push('// 1. 机腹核心底板（b.alternatingCore）；2. 中央机身龙骨（错缝跑砖）；');
    push('// 3. 左右对称机翼插槽（b.addMirroredPair，候选楔形板 54383/54384、41769/41770，可查 `node cli/brickkit.mjs catalog wedge`）；');
    push('// 4. 机头/机尾 SNOT 接口（11211 / 87087，第一层侧装必须 snot: 0）。');
    push('const FUSELAGE = ' + JSON.stringify(plan.fuselage) + ';');
    push('');
    push('// Stage 1: 机腹核心底板（y=0, h=1，逐层错缝天然通过 seam-audit）');
    push('b.alternatingCore(FUSELAGE.bellyColor, {');
    push('  x0: FUSELAGE.bellyX0, z0: 0, w: FUSELAGE.bellyW, d: SOLVED.zStuds,');
    push("  y: 0, h: 1, parity: 0, step: nextStep(), module: 'belly-core', status: 'inferred', note: '机腹核心底板',");
    push('});');
    push('');
    push('// Stage 2: 中央机身龙骨底层（y=1, h=1）与逐层错缝主体');
    push('b.alternatingCore(FUSELAGE.keelColor, {');
    push('  x0: FUSELAGE.keelX0, z0: 0, w: FUSELAGE.keelW, d: SOLVED.zStuds,');
    push("  y: 1, h: 1, parity: 1, step: nextStep(), module: 'fuselage-keel', status: 'inferred', note: '机身龙骨底座',");
    push('});');
    push('');
    push('// Stage 3: 左右主翼 —— **选件/位置/颜色来自实拍局部证据**（无证据时退回模板按剩余空间选件）');
    push('// 候选楔形件：54383/54384（6×3）、41769/41770（4×2）、43722/43723（3×2）；平件 3020/3021 用于无后掠替代解释。');
    push('// 每侧两件：底层（下翼面/翼主体色，底视取色）+ 上层（上翼面主色，顶视取色）；');
    push('// 上层向机身内侧错 1 格 ⇒ 翼尖露出底层的 1 格深色 = 实拍里的「翼尖端饰」，且上层内端搭在机腹凸点上充当翼根跨缝锁片。');
    push('if (FUSELAGE.wings && FUSELAGE.wings.mode === \'photo-evidence\' && FUSELAGE.wings.perSide) {');
    push('  const W = FUSELAGE.wings;');
    push('  const wingStep = nextStep();');
    push('  for (const side of ["-x", "+x"]) {');
    push('    const s = W.perSide[side];');
    push('    if (!s) continue;');
    push('    b.add(s.underPart, s.underColor, {');
    push('      at: [s.underX0, s.underLayY, s.z0], rot: s.rot, step: wingStep, module: "wings",');
    push('      status: "inferred", confidence: s.confidence,');
    push('      note: "主翼底层（" + side + "）：实拍弦长 " + s.chord + " 格 / 翼展 " + s.span + " 格，" + (W.tipLeans === "nose" ? "翼尖向机头收窄" : "翼尖向机尾收窄"),');
    push('    });');
    push('    b.add(s.topPart, s.topColor, {');
    push('      at: [s.topX0, s.topLayY, s.z0], rot: s.rot, step: wingStep, module: "wings",');
    push('      status: "inferred", confidence: s.confidence,');
    push('      note: "主翼上层（" + side + "）：上翼面主色，内端跨翼根接缝锁到机腹；翼尖露出 " + s.tipExposedStuds + " 格端饰色 " + s.tipColor,');
    push('    });');
    push('  }');
    push('} else if (FUSELAGE.wingPart) {');
    push('  const wingStep = nextStep();');
    push('  b.addMirroredPair(FUSELAGE.wingPart, FUSELAGE.wingColor, {');
    push('    at: [FUSELAGE.wingAtX, 1, FUSELAGE.wingZ0], rot: FUSELAGE.wingRot, axis: \'x\', centerX: FUSELAGE.centerX,');
    push('    step: wingStep, module: \'wings\', status: \'inferred\', note: \'模板回退：按剩余空间选件（无可信翼形证据）\',');
    push('  });');
    push('}');
    // 翼根跨缝锁片：**与主翼解耦**。它是沿全长的纵向窄条（y=2），在正/背/侧视里提供尾部与中段的横向宽度，
    // 属于「尾翼/侧舱」量级的结构，不是主翼。主翼改由照片证据落位，这一条保持不变（删掉会让背视骤然变窄）。
    push('if (FUSELAGE.wingRoom >= 1) {');
    push('  const lockStep = nextStep();');
    push('  for (let z = FUSELAGE.innerZ0; z < FUSELAGE.innerZ1; z++) {');
    push('    b.addMirroredPair(\'3023\', FUSELAGE.wingColor, {');
    push('      at: [FUSELAGE.keelX0 - 1, 2, z], rot: 0, axis: \'x\', centerX: FUSELAGE.centerX,');
    push('      step: lockStep, module: \'rear-structure\', status: \'inferred\', note: \'纵向翼根/尾段跨缝锁条（正背视横向宽度）\',');
    push('    });');
    push('  }');
    push('}');
    push('');
    push('// 中央龙骨 y=2 填芯及 y>=3 错缝砖层');
    push('if (FUSELAGE.keelW >= 3) {');
    push('  b.alternatingCore(FUSELAGE.keelColor, {');
    push('    x0: FUSELAGE.keelX0 + 1, z0: FUSELAGE.innerZ0, w: FUSELAGE.keelW - 2, d: FUSELAGE.innerD,');
    push("    y: 2, h: 1, parity: 0, step: nextStep(), module: 'fuselage-keel', status: 'inferred', note: '龙骨中脊锁层',");
    push('  });');
    push('}');
    push('let keelY = 3, keelIdx = 0;');
    push('while (keelY + 3 <= SOLVED.yPlates) {');
    push("  const pat = keelIdx % 2 ? 'B' : 'A', ax = keelIdx % 2 ? 'z' : 'x';");
    push('  const step = nextStep();');
    push('  for (const t of tileRect({ w: FUSELAGE.keelW, d: FUSELAGE.innerD, pattern: pat, mainAxis: ax, pieces: BRICK_TILES })) {');
    push("    b.add(t.part, FUSELAGE.keelColor, { at: [FUSELAGE.keelX0 + t.x, keelY, FUSELAGE.innerZ0 + t.z], rot: t.rot, step, module: 'fuselage-keel', status: 'inferred', note: '中央机身龙骨砖层' });");
    push('  }');
    push('  keelY += 3; keelIdx++;');
    push('}');
    push('while (keelY < SOLVED.yPlates) {');
    push("  const pat = keelIdx % 2 ? 'B' : 'A', ax = keelIdx % 2 ? 'z' : 'x';");
    push('  const step = nextStep();');
    push('  for (const t of tileRect({ w: FUSELAGE.keelW, d: FUSELAGE.innerD, pattern: pat, mainAxis: ax, pieces: PLATE_TILES })) {');
    push("    b.add(t.part, FUSELAGE.keelColor, { at: [FUSELAGE.keelX0 + t.x, keelY, FUSELAGE.innerZ0 + t.z], rot: t.rot, step, module: 'fuselage-keel', status: 'inferred', note: '中央机身龙骨顶板' });");
    push('  }');
    push('  keelY += 1; keelIdx++;');
    push('}');
    push('');
    push('// Stage 4: 机头/机尾 SNOT 接口（11211 / 87087）');
    push('// 铁律：直接扣在侧凸点砖外壁上的第一层侧装件必须显式写 snot: 0（每向外叠 1 片再加 1）');
    push('const snotY = FUSELAGE.hasEndClearance ? 2 : Math.max(3, keelY);');
    push('const snotStep = nextStep();');
    push('const noseSnot = b.add(FUSELAGE.snotPart, FUSELAGE.snotColor, {');
    push("  at: [FUSELAGE.noseX, snotY, SOLVED.zStuds - 1], rot: 0, step: snotStep, module: 'nose-tail-snot', status: 'inferred', note: '机头 SNOT 接口',");
    push('});');
    push('const tailSnot = b.add(FUSELAGE.snotPart, FUSELAGE.snotColor, {');
    push("  at: [FUSELAGE.noseX, snotY, 0], rot: 180, step: snotStep, module: 'nose-tail-snot', status: 'inferred', note: '机尾 SNOT 接口',");
    push('});');
    push('const cladStep = nextStep();');
    push("const cladPart = FUSELAGE.snotPart === '11211' ? '3023' : '3024';");
    push('b.add(cladPart, FUSELAGE.wingColor, {');
    push("  on: noseSnot.id, stud: 0, snot: 0, step: cladStep, module: 'nose-tail-snot', status: 'inferred', note: '机头第一层侧装件（必须 snot: 0）',");
    push('});');
    push('b.add(cladPart, FUSELAGE.wingColor, {');
    push("  on: tailSnot.id, stud: 0, snot: 0, step: cladStep, module: 'nose-tail-snot', status: 'inferred', note: '机尾第一层侧装件（必须 snot: 0）',");
    push('});');
    push('');
  } else {
    // 走到这里说明：Visual Hull 未拟合出零件，且不是 fuselage-wing 构型 → 用分层色带铺砖骨架。
    // Visual Hull 分支已在上面单独处理（`useVisualHullBranch`），此处不再重复判断。
    push('// ===================== 分层色带骨架（Visual Hull 不可用时的降级方案）=====================');
    push('for (const c of COURSES) placeCourse(c);');
    push('');
    push('// 顶部余数薄板（Y 片 % 3）');
    push('for (const p of TOP_PLATES) {');
    push('  const step = nextStep();');
    push('  for (const t of tileRect({ w: p.w, d: p.d, pieces: PLATE_TILES })) {');
    push("    b.add(t.part, p.color, { at: [p.x0 + t.x, p.y, p.z0 + t.z], rot: t.rot, step, module: 'top-plates', status: 'inferred', note: '顶部余数薄板' });");
    push('  }');
    push('}');
    push('');
  }

  push('// ===================== TODO：改模处方（convert-diagnose 输出内联）=====================');
  push('// 骨架只保证「尺寸/分层/对称/无穿模」正确；零件编号与颜色按下列处方逐条替换后再跑 diff。');
  push('// 每条处方给出：优先级 / 影响的 Y 片区间 / 对应的 COURSES module / 宽度偏差 / 层厚告警 / 缺失颜色 / 可用父件凸点。');
  if (plan.prescriptions.length) {
    for (const pr of plan.prescriptions.slice(0, 12)) {
      push('// ===== TODO[' + String(pr.priority || 'low').toUpperCase() + '] 层 ' + (Array.isArray(pr.layerRange) ? '[' + pr.layerRange.join('..') + '] 片' : 'band ' + pr.band) + ' =====');
      push('//    问题：' + pr.issue);
      // 该处方高度区间对应的 COURSES module（让弱模型知道去改哪一层）
      if (Array.isArray(pr.layerRange) && pr.layerRange.length === 2) {
        const [lo, hi] = pr.layerRange.map((v) => Number(v));
        const hit = plan.courses.filter((c) => c.y + 3 > lo - 0.6 && c.y < hi + 0.6);
        if (hit.length) {
          push('//    对应 module：' + hit.map((c) => c.module + '(y[' + c.y + '..' + (c.y + 3) + '), 宽 ' + c.w + ' 格, 色 ' + c.color + ')').join('；'));
        }
      }
      if (Number.isFinite(pr.targetDeltaStuds) && pr.targetDeltaStuds !== null) {
        // 接缝类处方的 targetDeltaStuds 恒为 0（它讲的是「接缝没有跨缝件」，与宽度无关）。
        // 若无条件渲染会产出「偏窄 0 格 -> 向内收约 0 格」这种自相矛盾的废话，这里显式分流。
        if (pr.seamBreach) {
          push('//    宽度修正：不适用（本处方只改接缝咬合方式，不要求改层宽）');
        } else {
          push('//    宽度修正：实拍相对模型 ' + (pr.targetDeltaStuds > 0 ? '偏宽 +' : '偏窄 ') + pr.targetDeltaStuds
            + ' 格 -> 把这些 module 的外沿' + (pr.targetDeltaStuds > 0 ? '向外扩' : '向内收') + '约 ' + Math.abs(pr.targetDeltaStuds) + ' 格');
        }
      }
      if (Number.isFinite(pr.thicknessMismatch) && Math.abs(pr.thicknessMismatch) >= 0.18) {
        push('//    层厚修正：thicknessMismatch=' + pr.thicknessMismatch
          + (pr.thicknessMismatch > 0 ? '（实拍比模型厚：薄板 -> 3 片厚砖）' : '（模型比实拍厚：厚砖 -> 局部薄板或斜坡）'));
      }
      if (Array.isArray(pr.partSuggestions) && pr.partSuggestions.length) {
        for (const { partNo, role, reason } of pr.partSuggestions) {
          push('//    候选零件：' + partNo + '（' + role + '） ' + reason);
        }
      }
      if (Array.isArray(pr.missingColors) && pr.missingColors.length) {
        push('//    缺失实拍颜色：' + pr.missingColors.join('、')
          + ' -> LDraw 候选 ' + pr.missingColors.map((c) => (COLOR_CLASS_ALTS[c] || []).join('/') || '?').join('；'));
      }
      if (Array.isArray(pr.availableParents) && pr.availableParents.length) {
        const parents = pr.availableParents.slice(0, 4).map((x) => x.part + '(' + x.partNo + '/色' + x.color + ', 凸点#' + (x.studs || []).slice(0, 6).join(',#') + ')').join('；');
        push('//    可用父件（空闲凸点，可直接 on/stud 扣装）：' + parents);
      }
      push('//    改法：找到上面列出的 module，把占位砖替换为真实零件（候选零件见 COURSES 注释），并用 on/stud 或 snap 计算坐标；改完执行 node cli/brickkit.mjs validate + diff。');
    }
  } else {
    push('// （本次诊断未给出处方：尺寸/分层均已匹配，直接按实拍替换零件编号与颜色即可）');
  }
  if (!plan.courses.length) push('// 注意：Y 片不足以构成 3 片砖层，骨架全部使用 1 片薄板；请核对实拍高度或 --base-height。');
  if (plan.symmetry.mode === 'none') {
    push('// 对称模板（未检出显著对称，默认不落位；如实拍确实对称可取消注释并调整坐标）：');
    push('//   b.diagonalQuad("3622", 29, { at: [' + (X / 2) + ', ' + Math.max(0, Y - 3) + ', ' + (Z / 2) + '], center: [' + (X / 2) + ', ' + (Z / 2) + '], step: 99 });');
    push('//   b.orthoQuad("3622", 29, { at: [' + (X / 2) + ', ' + Math.max(0, Y - 3) + ', ' + (Z / 2) + '], center: [' + (X / 2) + ', ' + (Z / 2) + '], step: 99 });');
    push('//   const wing = b.add("3004", 29, { at: [' + (X - 2) + ', ' + Math.max(0, Y - 3) + ', ' + Math.floor(Z / 2) + '], step: 99 });');
    push('//   b.mirror([wing.id], { centerX: ' + (X / 2) + ', step: 99 });');
  }
  push('');
  push('// ===================== 收尾：校验并落盘 =====================');
  // A partAccurate fit already carries authoritative assembly-ordered steps: replay
  // modes (local/structure search incl. accepted-zero, selected hypothesis) and a
  // plain fitted baseline must keep them byte-exact (replacements inherit the
  // replaced step, untouched pieces keep theirs, no-op equals the fit). autoStep
  // force-re-plans and destroys that provenance. A default photo fit only carries
  // layer-index steps, so fresh >2 fitted builds and templates still get guide;
  // 1-2 part fits keep their original script.
  const planGuide = !useVisualHullBranch || (vhParts.length > 2 && opts.partAccurate !== true);
  if (planGuide) push('const guide = b.autoStep({ guide: true });');
  push('b.assert();');
  push('// --out 覆盖模型落盘路径；--model-out 为等价别名（CLI scaffold 侧同名参数）；默认落在仓库内 out/<name>.brick.json');
  push('const outArg = argOf("model-out") || argOf("out");');
  push('const outFile = outArg ? path.resolve(outArg) : path.resolve(ROOT, ' + JSON.stringify(outRel) + ');');
  push('const saved = b.save(outFile);');
  push('const modelObj = b.model();');
  const stepInfo = planGuide ? 'guide.steps, guideFallback: guide.guideFallback, warnings: guide.warnings' : 'stepNo';
  push("console.log(JSON.stringify({ ok: true, file: saved, parts: modelObj.parts.length, steps: " + stepInfo + ", dimensions: SOLVED" + (plan.archetype === 'fuselage-wing' ? ", archetype: 'fuselage-wing'" : '') + ' }));');
  push('');

  return L.join('\n');
}

