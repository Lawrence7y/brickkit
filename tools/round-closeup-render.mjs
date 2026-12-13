/**
 * @fileoverview Phase 23-D｜真实**局部正交特写**的圆板观测视图（round closeup views）。
 *
 * 与 23-A（`tools/round-closeup-plan.mjs`）的分工：A 只规划相机（网格坐标、无像素、无参考），
 * 本模块只负责把 23-A 给出的每台**网格相机**原样落到一次真实离屏渲染上，产出与
 * `renderRetakeViews` 同构、可直接交给 `grid.projectVoxelToView(x,y,z,view)` 逐像素使用的视图项，
 * 并追加 `view.closeup=true` 与 `view.zoom`。
 *
 * ## 为什么必须是「真特写」而不是「全景放大」
 *
 * 特写的定义是**相机视锥本身变窄**：把 A 规划的 `cam.{cx,cy,cz,hw,hh}` 交给查看器的**固定相机**
 * 路径（`__bkShot` 第 4 参数），正交画布把 `[-hw,hw]×[-hh,hh]` 铺满整幅 `w×h`。因此同一世界点
 * 在特写里占更多像素，靠的是「把更小的世界窗口铺满同样的画布」，而不是对全景截图做任何
 * 插值/裁剪/缩放——本模块**从不读取全景像素**，只有真实 `createRenderSession(...).shot(...)`。
 *
 * 这也是为什么这里是**局部**裁切：A 的窗口可以只覆盖新件附近，其余模型落在视锥之外（合法的
 * 画幅裁切）。反过来，如果整幅都被模型占满（全前景），那也是合法的特写——只要颜色通道是
 * 真实渲染出的 **有效 RGB**，而不是只有 alpha 的剪影。判据见 `assertForeground`。
 *
 * ## 标定（只做刚性平移，绝不重新取景/修正姿态）
 *
 * `cam` 是**声明网格坐标**里的相机；`projectVoxelToView` 吃网格坐标，而查看器固定相机吃**场景
 * 坐标**。两者的唯一桥梁是「模拟场景摆在相机前的位置」：
 *   · 查看器把模型整体移到场景原点（`root.position = (-center.x, 0, -center.z)`，y 不平移，
 *     见 `src/editor/model-scene.js`），`center` 由 `contextFit().center` 读出；
 *   · 网格的 `(0,0,0)` 对应模型**实体包围盒最小角**（名义格，`partBoxes` 口径），它**不一定**在
 *     `at=(0,0,0)`（模型可以在负坐标里）；
 *   · 于是 `gridOrigin = [minX - center.x, minY*PLATE, minZ - center.z]`，
 *     相机中心 = `cam.center + gridOrigin`（y 轴乘 `PLATE` 是唯一需要换算单位的轴）。
 * 相机中心与半幅、基向量**逐值保持不变**（不按真值临时取景、不改姿态）：本模块只校验它们与
 * 机位 `az/el` 一致、且确实是「局部」窗口，然后把同一组数交给渲染器。
 *
 * ## 显式失败（不猜、不静默降级）
 *
 * 任何一条对不上都在返回前抛错，绝不「跳过这张继续」：
 *   · 入参：缺 model/catalog/dims、坏尺寸、坏机位、重复 photoId、坏 zoom、非方形半幅（拉伸）；
 *   · 相机：`dir/u_axis/v_axis` 与 `az/el` 不一致（姿态/方向错）、`roll≠0`、窗口不小于全景
 *     （那不是特写）、`zoom` 与 `cam.hw`/`dims` 不一致（规划谎报放大倍率）、窗口与声明模型不重叠
 *     （必然全背景）；
 *   · 渲染：catalog 缺零件、缺真实 LDraw 几何（会退化成方盒）、查看器少建零件、没有 ID 通道、
 *     没有 alpha 通道（探针全不透明）、截图尺寸不对、整幅全透明（全背景）、渲染页面报错。
 *
 * ## 纪律
 *
 * 返回项只含**观测与标定字段**：`{photoId,az,el,roll,w,h,cam,mask,colorImg,bbox,alignMode,
 * uniform,method,closeup,zoom}`。`coveredIds`、模型参考、零件 id、颜色/材质/透明标记一律
 * **不进入返回值**（本模块内部只用它们做完整性判定，不落盘、不进视图）。
 *
 * ## 已知局限（不掩饰）
 *
 * 特写的画幅只覆盖相机窗口：窗口外的体素投影到画幅之外，那**不是**「背景证据」，而是
 * 「这台相机没看见」。所以下游若把这些视图当作掩膜证据（例如对一个已有网格做全图交集/
 * 比值投票），必须按**逐视角覆盖范围**处理：出画的地方不能当成背景去否决体素。本模块只
 * 如实返回真实掩膜与真实相机，覆盖范围如何计票由使用方决定；它本身不做任何雕刻/裁剪假设。
 */

import { createRenderSession, getModelGeometries } from '../src/core/diff/render-session.js';
import { extractRenderMask } from '../src/core/diff/mask-extract.js';
import { maskBBox } from '../src/core/diff/metrics.js';
import { partBoxes, PLATE } from '../src/core/core.js';

/** 视图 `method` 标记：真实无头渲染 + LDraw 真实几何 + 正交固定相机 + 局部特写。 */
const METHOD = 'round-closeup-render/playwright-ortho+ldraw';
const MIN_SIZE = 8;
const MAX_SIZE = 4096;
const MAX_SHOTS = 64;
/** `zoom` 与「全景半幅 / 特写半幅」的**绝对**偏差上限（与 23-E 同口径 1e-6）。
 *  旧版留了 25% 相对容差，导致「实际 2 倍、标称 2.4 倍」这种错误相机标签也能通过；现在不接受任何档位谎报。 */
const ZOOM_ABS_TOLERANCE = 1e-6;
/** 基向量与机位的最大偏差（弧度）。超出即「相机方向与机位不一致」。 */
const BASIS_TOLERANCE = 1e-6;
/** 全景半幅的取景余量（与 `makeRetakeCamera` / 查看器自动取景同口径 1.08）。 */
const PANORAMA_PAD = 1.08;

const finite = (name, v) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${name} 必须是有限数，收到 ${JSON.stringify(v)}`);
  return v;
};

const positiveInt = (name, v) => {
  if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`${name} 必须是正整数，收到 ${JSON.stringify(v)}`);
  return v;
};

/** `getCameraProjection` / `makeRetakeCamera` / 查看器固定相机的同一套基向量（roll=0）。
 *  `el` 在极点处（±90）up 向量退化，三处都限幅到 ±89.9。 */
function clampEl(el) {
  return Math.abs(el) >= 89.9 ? Math.sign(el || 1) * 89.9 : el;
}

function expectedBasis(az, el) {
  const a = (az * Math.PI) / 180;
  const e = (clampEl(el) * Math.PI) / 180;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  return {
    dir: [sa * ce, se, ca * ce],
    u: [ca, 0, -sa],
    v: [-sa * se, ce, -ca * se],
  };
}

function nearVec(a, b, tol) {
  if (!Array.isArray(a) || a.length !== 3 || !Array.isArray(b) || b.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(a[i]) || Math.abs(a[i] - b[i]) > tol) return false;
  }
  return true;
}

/** 声明尺寸在给定机位下的**全景**正交半幅（名义盒、居中、1.08 余量；与 `makeRetakeCamera` 同口径）。
 *  只用来判断「这个窗口是不是真的更窄」以及核对 `zoom`，不参与任何取景。 */
function panoramaHalfWidth(dims, az, el) {
  const X = dims.xStuds, Y = dims.yPlates * PLATE, Z = dims.zStuds;
  const { u, v } = expectedBasis(az, el);
  const extent = (ax) => (X / 2) * Math.abs(ax[0]) + (Y / 2) * Math.abs(ax[1]) + (Z / 2) * Math.abs(ax[2]);
  return Math.max(extent(u), extent(v)) * PANORAMA_PAD;
}

/** 声明尺寸 8 角在相机平面上的范围（相对相机中心）。特写里会**大于** hw/hh，这是有意的：
 *  这些字段是「声明模型相对这台相机的位置」，相机指纹（`convert/hypothesis-evidence.js`）要求它们有限。 */
function projectedExtents(cam, dims) {
  const X = dims.xStuds, Y = dims.yPlates * PLATE, Z = dims.zStuds;
  let minXc = Infinity, maxXc = -Infinity, minYc = Infinity, maxYc = -Infinity;
  for (let i = 0; i < 8; i++) {
    const dx = ((i & 1) ? X : 0) - cam.cx;
    const dy = ((i & 2) ? Y : 0) - cam.cy;
    const dz = ((i & 4) ? Z : 0) - cam.cz;
    const px = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
    const py = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
    if (px < minXc) minXc = px;
    if (px > maxXc) maxXc = px;
    if (py < minYc) minYc = py;
    if (py > maxYc) maxYc = py;
  }
  return { minXc, maxXc, minYc, maxYc };
}

/**
 * 校验并**原样保留** 23-A 的网格相机：中心与 hw/hh/dir/u_axis/v_axis 必须是真实网格相机，
 * 且确实是「局部特写」而不是全景。返回带投影范围的规范副本（供 `grid.projectVoxelToView` 与
 * 相机指纹使用），但所有输入值逐值不变。
 */
function normalizeShotCam(shot, dims, where) {
  const cam = shot.cam;
  if (!cam || typeof cam !== 'object') throw new Error(`${where}.cam 必须是含中心和半幅的网格相机，收到 ${JSON.stringify(cam)}`);
  const cx = finite(`${where}.cam.cx`, cam.cx);
  const cy = finite(`${where}.cam.cy`, cam.cy);
  const cz = finite(`${where}.cam.cz`, cam.cz);
  const hw = finite(`${where}.cam.hw`, cam.hw);
  const hh = finite(`${where}.cam.hh`, cam.hh);
  if (!(hw > 0) || !(hh > 0)) throw new Error(`${where}.cam 的 hw/hh 必须为正，收到 ${JSON.stringify({ hw, hh })}`);
  // 方形画幅要求两轴半幅相等：hw≠hh 会把 u/v 轴各自缩放成不同比例（拉伸），不是正交特写。
  if (Math.abs(hw - hh) > 1e-6 * Math.max(hw, hh)) {
    throw new Error(`${where}.cam.hw 与 hh 必须相等（方形画幅，hw=hh），收到 ${JSON.stringify({ hw, hh })}：非等比半幅会拉伸特写`);
  }
  const roll = cam.roll === undefined || cam.roll === null ? 0 : finite(`${where}.cam.roll`, cam.roll);
  if (Math.abs(roll) > 1e-9) throw new Error(`${where}.cam.roll 必须是 0（特写机位不滚转），收到 ${roll}`);

  const exp = expectedBasis(shot.az, shot.el);
  if (!nearVec(cam.dir, exp.dir, BASIS_TOLERANCE)) {
    throw new Error(`${where}.cam.dir 与机位 az=${shot.az}, el=${shot.el} 不一致：${JSON.stringify(cam.dir)} vs ${JSON.stringify(exp.dir)}（相机方向/姿态错）`);
  }
  if (!nearVec(cam.u_axis, exp.u, BASIS_TOLERANCE)) {
    throw new Error(`${where}.cam.u_axis 与机位基向量不一致：${JSON.stringify(cam.u_axis)} vs ${JSON.stringify(exp.u)}（相机方向/姿态错）`);
  }
  if (!nearVec(cam.v_axis, exp.v, BASIS_TOLERANCE)) {
    throw new Error(`${where}.cam.v_axis 与机位基向量不一致：${JSON.stringify(cam.v_axis)} vs ${JSON.stringify(exp.v)}（相机方向/姿态错）`);
  }

  // 「局部」的硬判据必须排在 zoom 之前：窗口不小于全景时是「不是特写」类别，
  // 不能因为 zoom 标签也错就误报成「倍率不符」（保留正确错误类别）。
  const wide = panoramaHalfWidth(dims, shot.az, shot.el);
  if (!(hw < wide)) {
    throw new Error(`${where}.cam.hw=${hw} 不小于全景半幅 ${wide.toFixed(4)}：这不是局部特写（禁止把全景截图当特写）`);
  }
  // `zoom` 必须与相机/尺寸一致（A 的口径：zoom = 全景hw / 特写hw），绝对偏差 ≤ 1e-6（与 23-E 同口径）。
  const ratio = wide / hw;
  const zoomDrift = Math.abs(shot.zoom - ratio);
  if (zoomDrift > ZOOM_ABS_TOLERANCE) {
    throw new Error(`${where}.zoom=${shot.zoom} 与相机半幅不符（全景 ${wide.toFixed(4)} / 特写 ${hw} = ${ratio.toFixed(4)}，绝对偏差 ${zoomDrift.toExponential(2)} > ${ZOOM_ABS_TOLERANCE}）：规划谎报放大倍率`);
  }

  const out = {
    cx, cy, cz,
    dir: [...cam.dir],
    u_axis: [...cam.u_axis],
    v_axis: [...cam.v_axis],
    hw, hh,
  };
  const projectedBounds = projectedExtents(out, dims);
  // 窗口必须与声明模型在相机平面上的投影相交，否则无论怎么渲染都只会是全背景。
  if (projectedBounds.maxXc < -hw || projectedBounds.minXc > hw || projectedBounds.maxYc < -hh || projectedBounds.minYc > hh) {
    throw new Error(`${where}.cam 的窗口与声明模型不重叠（模型投影 x∈[${projectedBounds.minXc.toFixed(2)},${projectedBounds.maxXc.toFixed(2)}] y∈[${projectedBounds.minYc.toFixed(2)},${projectedBounds.maxYc.toFixed(2)}]，窗口 ±${hw}）：必然全背景`);
  }
  return { ...out, ...projectedBounds };
}

function normalizeShotHead(shot, i) {
  const where = `shots[${i}]`;
  if (!shot || typeof shot !== 'object') throw new Error(`${where} 必须是 {photoId,az,el,size,cam,zoom}`);
  const photoId = typeof shot.photoId === 'string' ? shot.photoId.trim() : '';
  if (!photoId) throw new Error(`${where}.photoId 必须是非空字符串，收到 ${JSON.stringify(shot.photoId)}`);
  const az = finite(`${where}.az`, shot.az);
  const el = finite(`${where}.el`, shot.el);
  if (!(Math.abs(el) <= 90)) throw new Error(`${where}.el 必须落在 [-90, 90]（与 getCameraProjection 同口径），收到 ${el}`);
  const size = positiveInt(`${where}.size`, shot.size);
  if (size < MIN_SIZE || size > MAX_SIZE) throw new Error(`${where}.size 必须在 ${MIN_SIZE}..${MAX_SIZE} 之间，收到 ${size}`);
  const zoom = finite(`${where}.zoom`, shot.zoom);
  if (zoom <= 1) throw new Error(`${where}.zoom 必须 > 1（特写相对全景的放大倍率），收到 ${zoom}`);
  return { photoId, az, el, size, zoom };
}

/**
 * 参考模型的实体包围盒（**名义格**：x/z 为 stud、y 为 plate，`partBoxes` 口径）。
 *
 * 不能拿真实几何包围盒（`contextFit().min`）当网格原点：LDraw 网格会凸出名义格，而视觉凸包
 * 雕刻的体素格是名义格。口径与 `render-session.js` 的 CPU 投影一致：缺定义 / `occupies===false`
 * 的件不参与。
 */
function modelSolidBox(model, catalog) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  for (const p of model.parts) {
    const def = catalog.parts?.[p?.part];
    if (!def || def.occupies === false) continue;
    let boxes;
    try {
      boxes = partBoxes(p, def);
    } catch {
      const [sx, sz] = def.size || [1, 1];
      const ph = def.h || 3;
      const x0 = p.at?.[0] ?? 0, y0 = p.at?.[1] ?? 0, z0 = p.at?.[2] ?? 0;
      boxes = [{ x0, x1: x0 + sx, y0, y1: y0 + ph, z0, z1: z0 + sz }];
    }
    for (const b of Array.isArray(boxes) ? boxes : []) {
      if (b.x0 < minX) minX = b.x0;
      if (b.y0 < minY) minY = b.y0;
      if (b.z0 < minZ) minZ = b.z0;
    }
  }
  if (minX === Infinity) throw new Error('参考模型没有任何实体包围盒（partBoxes 全空）：无法把模拟场景放到声明网格上');
  return { min: [minX, minY, minZ] };
}

/** 前景的合法性：至少要有前景；全前景合法，但必须有**有效 RGB**（不能只有 alpha 的剪影）。 */
function assertForeground(photoId, rgba, mask, n) {
  let fg = 0, colored = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    fg++;
    const o = i * 4;
    if (rgba[o] | rgba[o + 1] | rgba[o + 2]) colored++;
  }
  if (fg === 0) throw new Error(`特写图（${photoId}）全背景：渲染没有画出任何前景（相机窗口内没有模型）`);
  if (colored === 0) throw new Error(`特写图（${photoId}）前景没有任何有效 RGB：渲染只给了 alpha，没有颜色`);
  if (colored < 0.5 * fg) throw new Error(`特写图（${photoId}）有效 RGB 覆盖不足（${colored}/${fg}）：不是正常的彩色渲染`);
}

/**
 * 按 23-A 的规划做真实局部正交特写渲染。
 *
 * @param {object} opts
 * @param {object} opts.model   完整参考积木模型（`{parts:[{id,part,color,at,rot,...}]}`），仅用于隔离渲染
 * @param {object} opts.catalog 零件目录（`{parts,colors}`），用于烘焙 LDraw 真实几何
 * @param {{xStuds:number,zStuds:number,yPlates:number}} opts.dims 声明尺寸（世界单位：1 stud × 1 plate）
 * @param {Array<{photoId:string,az:number,el:number,size:number,cam:object,zoom:number}>} opts.shots 23-A 的规划
 * @returns {Promise<Array<object>>} 与 `renderRetakeViews` 同构的视图数组（按 shots 同序），
 *   追加 `closeup:true`、`zoom`；`cam` 是输入的网格相机；不含任何模型/零件/材质信息。
 */
export async function renderRoundCloseups({ model, catalog, dims, shots } = {}) {
  // ── 1. 入参：全部在启动浏览器之前失败，避免为坏请求白起一次 Chromium ──────────────
  if (!model || !Array.isArray(model.parts) || model.parts.length === 0) {
    throw new Error('renderRoundCloseups: model.parts 必须是非空数组（需要完整参考模型才能真实渲染）');
  }
  if (!catalog || typeof catalog !== 'object' || !catalog.parts || typeof catalog.parts !== 'object') {
    throw new Error('renderRoundCloseups: catalog 必须是含 parts 的目录对象');
  }
  if (!dims || typeof dims !== 'object') throw new Error('renderRoundCloseups: dims 必须是 {xStuds,zStuds,yPlates}');
  const d = {
    xStuds: positiveInt('dims.xStuds', dims.xStuds),
    zStuds: positiveInt('dims.zStuds', dims.zStuds),
    yPlates: positiveInt('dims.yPlates', dims.yPlates),
  };
  if (!Array.isArray(shots)) throw new Error('renderRoundCloseups: shots 必须是数组');
  if (shots.length > MAX_SHOTS) throw new Error(`shots 过多（${shots.length}）：特写只服务于少量已规划机位`);
  if (shots.length === 0) return [];

  // 先校验头部（含重复 photoId）：全景与特写绝不能同时追加或重复投票，这条必须在相机之前拦。
  const heads = shots.map((s, i) => normalizeShotHead(s, i));
  const seen = new Set();
  for (let i = 0; i < heads.length; i++) {
    if (seen.has(heads[i].photoId)) throw new Error(`shots[${i}].photoId 重复：${heads[i].photoId}（全景与特写绝不能同时追加或重复投票）`);
    seen.add(heads[i].photoId);
  }
  // 再逐台校验并**原样保留**网格相机。
  const clean = heads.map((h, i) => ({
    ...h,
    cam: normalizeShotCam({ az: h.az, el: h.el, zoom: h.zoom, cam: shots[i].cam }, d, `shots[${i}]`),
  }));

  // 每个零件都要在目录里：查看器对目录缺件的处理是静默跳过，那会渲染出缺砖的假特写。
  const missing = [...new Set(model.parts.map((p) => p && p.part).filter((id) => id && !catalog.parts[id]))];
  if (missing.length) {
    throw new Error(`catalog 缺少模型用到的零件定义：${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` …(+${missing.length - 8})` : ''}`);
  }

  // ── 2. 真实几何：LDraw .dat 烘焙；缺件回退参数化方盒的一律拒绝 ────────────────────
  const baked = await getModelGeometries(model, catalog);
  if (Array.isArray(baked?.noDat) && baked.noDat.length) {
    throw new Error(`有零件缺少真实 LDraw 几何（会退化成参数化方盒，不能冒充真实零件）：${baked.noDat.slice(0, 6).join(' / ')}${baked.noDat.length > 6 ? ` …(+${baked.noDat.length - 6})` : ''}`);
  }
  if (!baked || !baked.parts) throw new Error('LDraw 镜像里一个零件几何都没烘焙出来：无法用真实几何做特写');

  const session = await createRenderSession(model, baked);
  try {
    const first = clean[0];
    const n = first.size * first.size;

    // ① 探针：按查看器自己的方式取景一次，同时证明渲染后端**有可用的 alpha 通道**。
    //    自动取景带 1.08 余量，四周必然是背景；若连探针都全不透明，说明后端没按透明背景出图，
    //    那么后面「合法的全前景特写」就与「没有 alpha 的假图」无法区分——必须在这里失败。
    const probePng = await session.shot({ az: first.az, el: clampEl(first.el), w: first.size, h: first.size, ortho: true });
    const probe = await extractRenderMask(probePng, { height: first.size });
    if (probe.w !== first.size || probe.h !== first.size) {
      throw new Error(`渲染画幅不是 ${first.size}×${first.size}（收到 ${probe.w}×${probe.h}）`);
    }
    let probeFg = 0;
    for (let i = 0; i < n; i++) if (probe.rgba[i * 4 + 3] > 8) probeFg++;
    if (probeFg === 0) throw new Error('渲染后端没有按透明背景出图（探针全透明）：不是预期的无头渲染');
    if (probeFg === n) throw new Error('渲染后端没有按透明背景出图（探针全不透明）：缺少 alpha 通道，无法区分全前景特写与无 alpha 假图');

    // ② 零件覆盖核对：ID 通道的 partIds 就是查看器真正建出来的零件集合。
    //    只用它做完整性判定，id 不进入任何返回值。
    const ids = await session.idShot({ az: first.az, el: clampEl(first.el), w: first.size, h: first.size, ortho: true });
    if (!ids || !Array.isArray(ids.partIds)) {
      throw new Error('渲染器没有 ID 通道（idShot 返回空）：无法核实查看器是否把每个零件都建出来了');
    }
    if (ids.partIds.length !== model.parts.length) {
      throw new Error(`查看器只建出 ${ids.partIds.length} 个零件，模型有 ${model.parts.length} 个：dist/viewer.html 的目录与传入 catalog 不一致，特写会缺件`);
    }

    // ③ 网格原点在**场景**坐标里的位置（只做刚性平移，不改相机、不改视图）。
    //    scene = at + root.position，root.position = (-center.x, 0, -center.z)；y 的尺度是 plate×PLATE。
    const fit = await session.contextFit();
    const center = fit && Array.isArray(fit.center) ? fit.center : null;
    if (!center || center.length !== 3 || !center.every((v) => Number.isFinite(v))) {
      throw new Error('渲染器没有返回模型居中位移（contextFit().center）：无法把固定相机放到与网格坐标一致的世界位置');
    }
    const solid = modelSolidBox(model, catalog);
    const gridOrigin = [solid.min[0] - center[0], solid.min[1] * PLATE, solid.min[2] - center[2]];
    // 与渲染器自己的几何包围盒互校：名义格与 LDraw 网格可以有微小凸出，但超过半格就说明
    // 「画出来的场景」不是这份参考模型（或目录/几何不是同一套），不能继续。
    if (fit && Array.isArray(fit.min) && fit.min.length === 3) {
      const drift = fit.min.map((v, i) => v - gridOrigin[i]);
      if (drift.some((v) => !Number.isFinite(v) || Math.abs(v) > 0.5)) {
        throw new Error(`模拟场景与声明网格不对齐：参考模型实体包围盒最小角在场景里应为 [${gridOrigin.map((v) => v.toFixed(3)).join(', ')}]，渲染器实测 [${fit.min.map((v) => Number(v).toFixed(3)).join(', ')}]（差 ${drift.map((v) => Number(v).toFixed(3)).join(', ')}），超过半格`);
      }
    }

    // ④ 逐机位真实渲染：相机中心是**网格**坐标，加 `gridOrigin` 才得到查看器接受的**场景**坐标。
    const views = [];
    for (const s of clean) {
      const size = s.size;
      const cam = s.cam;
      const png = await session.shot({
        az: s.az,
        el: clampEl(s.el),   // el=±90 与 getCameraProjection 同口径限幅到 ±89.9
        w: size,
        h: size,
        ortho: true,
        camera: {
          center: [cam.cx + gridOrigin[0], cam.cy + gridOrigin[1], cam.cz + gridOrigin[2]],
          hw: cam.hw,
          hh: cam.hh,
          roll: 0,
        },
      }).catch((e) => {
        // 渲染异常（页面报错 / 截图失败 / 固定相机不被支持）必须显式失败并带上机位，不静默跳过。
        throw new Error(`特写图（${s.photoId}）渲染异常：${e?.message || e}`, { cause: e });
      });
      const raw = await extractRenderMask(png, { height: size });
      if (raw.w !== size || raw.h !== size) throw new Error(`特写图（${s.photoId}）不是 ${size}×${size}（收到 ${raw.w}×${raw.h}）`);
      const total = size * size;
      const rgba = raw.rgba;
      let fgAlpha = 0;
      for (let i = 0; i < total; i++) if (rgba[i * 4 + 3] > 8) fgAlpha++;
      let mask;
      if (fgAlpha === 0) {
        // 探针已证明后端有 alpha 通道，所以这里是真的「窗口内没有模型」：全背景，显式失败。
        throw new Error(`特写图（${s.photoId}）全背景：渲染没有画出任何前景（相机窗口内没有模型）`);
      } else if (fgAlpha === total) {
        // 合法全前景：extractRenderMask 会把 count===n 当成「可疑」并退回照片掩膜路径，
        // 但 alpha 通道已被探针证实可用，所以这里用真实的 alpha 通道（全 1）作为观测。
        mask = new Uint8Array(total).fill(1);
      } else {
        if (raw.degraded) throw new Error(`特写图（${s.photoId}）没有可用的 alpha 通道（渲染器没有按透明背景出图）`);
        mask = raw.mask;
      }
      assertForeground(s.photoId, rgba, mask, total);

      views.push({
        photoId: s.photoId,
        az: s.az,
        el: s.el,
        roll: 0,
        w: size,
        h: size,
        cam,
        mask,
        colorImg: rgba,
        bbox: maskBBox(mask, size, size),
        alignMode: 'ndc',
        uniform: null,
        method: METHOD,
        closeup: true,
        zoom: s.zoom,
      });
    }
    return views;
  } finally {
    await session.close().catch(() => {});
  }
}
