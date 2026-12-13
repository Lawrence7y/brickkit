/**
 * @fileoverview Phase 18-C3｜真实渲染的合成补拍视图（retake views）。
 *
 * 输入「已选定且去重的机位」+ 声明尺寸 + C1 的 `makeRetakeCamera`，输出与
 * `grid.colorViews` 同构的视图项（`{photoId,az,el,roll,w,h,cam,mask,colorImg,bbox,alignMode,uniform,method}`），
 * 让**真实离线渲染**的补拍图能直接交给 `grid.projectVoxelToView(x,y,z,view)` 逐像素使用
 * （`carveVisualHull` 会重算相机，见文末局限）。
 *
 * 为什么不能用 CPU 包围盒投影（`createCpuRenderSession` / `projectModelBoxesOrtho`）：
 * 那是参数化方盒的近似轮廓，斜视下与真实零件网格差得远；本模块只走
 * `createRenderSession`（headless Chromium + `dist/viewer.html` + `getModelGeometries` 烘焙的
 * LDraw 真实几何），并用 ID 通道核实「查看器确实把每个零件都建出来了」。
 *
 * 标定（只用声明尺寸、渲染相机、图片像素；不读模型位姿/几何/零件 id 做标定）：
 *  · 渲染相机：直接把 C1 的 `cam` 交给查看器的固定相机路径（`__bkShot` 第 4 参数），
 *    所以补拍图的取景**就是** `cam`，不需要事后拟合缩放或平移；
 *  · 投影：`alignMode: 'ndc'`（`projectVoxelToView` 的 ndc 分支）就是这台正交相机的
 *    逆运算——画布把 `[-hw,hw]×[-hh,hh]` 铺满整幅 `w×h`，故
 *    `px=(xc/hw+1)/2*(w-1)`、`py=(1-yc/hh)/2*(h-1)`，`xc/yc` 以 `cam.cx/cy/cz` 为原点。
 *    这里**不能**自作主张给 `uniform`：`bbox-uniform` 的 `scale` 由掩膜 bbox 反解，
 *    对合成补拍是多余的自由度，任何反解都会把「相机已知」这一确定性换成一个拟合误差。
 *  · **网格坐标 → 场景坐标的刚性平移**（只影响「模拟场景摆在相机前的位置」，不改相机/视图）：
 *    查看器把模型整体平移到场景原点（`root.position = (-center.x, 0, -center.z)`，y 不平移，
 *    见 `src/editor/model-scene.js`），而固定相机吃的是**场景**坐标、`projectVoxelToView`
 *    吃的是**声明网格**坐标。两者的唯一桥梁是：网格的 `(0,0,0)` 对应模型的
 *    「实体包围盒最小角」（名义格，`partBoxes` 口径），而那个角**不一定是 at=(0,0,0)**
 *    （机甲实测 X[-5,7] Y[0,29]片 Z[-2,4]，而网格是 X[0,12] Z[0,6]）：
 *      `gridOrigin = [minX - center.x, minY*PLATE, minZ - center.z]`，
 *      相机中心 = `cam.center + gridOrigin`。
 *    y 轴要乘 `PLATE`（at 的 y 以 plate 计，场景 y = at.y×PLATE），这是唯一需要单位换算的轴。
 *    `center` 取自渲染器（`contextFit().center`，几何包围盒中心），`min` 名义角取自 `partBoxes`：
 *    两者口径不同是有意的——体素格是名义格，不能拿带凸出的 LDraw 网格包围盒对网格原点
 *    （机甲 z 向各凸 0.2 格）。二者相差超过半格就抛错（说明画出来的场景不是这份参考模型）。
 *    这些都是模拟场景的定位，不参与任何选择，也不进返回值。
 *
 * 实测残余偏差：`projectVoxelToView` 用 `(w-1)` 做像素索引、画布把 NDC 映到 `[0,w]`，
 * 两者差一个 `< 0.5 px` 的常数（斜视 320px 实测包围盒逐边 ≤1 px，含 alpha>8 的抗锯齿外扩）。
 * 另：真实几何会凸出名义格（机甲 z 向 0.2 格），所以掩膜可能越出「声明包围盒投影」
 * 零点几格对应的像素量——那是实物形状，不是标定误差。
 *
 * 已知局限（不掩饰）：补拍视图的验收口径是 `grid.projectVoxelToView(x,y,z,view)`——
 * 那个闭包按**每个视图自己的** `cam`/`alignMode` 投影，所以本模块的 `ndc` + C1 方图相机
 * 与补拍像素逐像素一致（Phase 18-C4 的 `extendGrid` 把补拍视图追到原网格后走的正是这条路）。
 * 但如果把补拍视图**重新雕刻**（`carveVisualHull`），它会忽略 `v.cam`，改为按
 * `getCameraProjection(az,el,roll,dims,pad)` 重算一台 hw、hh 各自独立 ×1.08 的相机，
 * 并在 `bbox-uniform` 分支按掩膜 bbox 反解 `scale`——此时只有「显式 align:'ndc' 且 C1 的 hw/hh
 * 与 `getCameraProjection` 同口径（每轴各自取最大投影半宽高）」才仍然对齐。
 * 方图口径（`hw=hh=最大投影半宽高×1.08`）下斜视的 hw 与 hh 相差可观（小屋 az35/el25：
 * 6.02 vs 8.22），重算相机会把 u 轴拉伸 ≈1.37 倍；那种用法必须由调用方负责，本模块不能假装对齐。
 */
import { createRenderSession, getModelGeometries } from '../src/core/diff/render-session.js';
import { extractRenderMask } from '../src/core/diff/mask-extract.js';
import { maskBBox } from '../src/core/diff/metrics.js';
import { partBoxes, PLATE } from '../src/core/core.js';

/** 视图 `method` 标记：真实无头渲染 + LDraw 真实几何 + 正交固定相机。 */
const METHOD = 'retake-render/playwright-ortho+ldraw';

/** 与 `getCameraProjection` 同一套基向量（roll=0），用于校验注入相机与机位一致。
 *  `el` 按仓库口径限幅到 ±89.9（极点处的 up 向量退化），C1 与 `getCameraProjection` 同此口径。 */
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
  if (!Array.isArray(a) || a.length !== 3) return false;
  for (let i = 0; i < 3; i++) {
    const x = a[i], y = b[i];
    if (!Number.isFinite(x) || Math.abs(x - y) > tol) return false;
  }
  return true;
}

function assertFinite(name, v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${name} 必须是有限数，收到 ${JSON.stringify(v)}`);
  return v;
}

function assertPositiveInt(name, v) {
  if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`${name} 必须是正整数，收到 ${JSON.stringify(v)}`);
  return v;
}

/**
 * 校验注入相机（C1 契约）：字段齐全、基向量正交右手、方向与机位一致、半宽高为正。
 * 这里必须严格：基向量一旦和查看器的 `setView`/固定相机路径不一致，投影会**静默**偏掉，
 * 补拍图看起来正常、雕刻出来却是错的。
 */
function normalizeRetakeCam(cam, { pose, dims }) {
  const where = `makeRetakeCamera(az=${pose.az}, el=${pose.el})`;
  if (!cam || typeof cam !== 'object') throw new Error(`${where} 必须返回对象，收到 ${JSON.stringify(cam)}`);
  const cx = assertFinite(`${where}.cx`, cam.cx);
  const cy = assertFinite(`${where}.cy`, cam.cy);
  const cz = assertFinite(`${where}.cz`, cam.cz);
  const hw = assertFinite(`${where}.hw`, cam.hw);
  const hh = assertFinite(`${where}.hh`, cam.hh);
  if (!(hw > 0) || !(hh > 0)) throw new Error(`${where} 的 hw/hh 必须为正，收到 ${JSON.stringify({ hw, hh })}`);
  const roll = cam.roll === undefined || cam.roll === null ? 0 : assertFinite(`${where}.roll`, cam.roll);
  if (Math.abs(roll) > 1e-9) throw new Error(`${where}.roll 必须是 0（补拍机位不滚转），收到 ${roll}`);
  const exp = expectedBasis(pose.az, pose.el);
  if (!nearVec(cam.dir, exp.dir, 1e-6)) throw new Error(`${where}.dir 与机位 az/el 不一致：${JSON.stringify(cam.dir)} vs ${JSON.stringify(exp.dir)}`);
  if (!nearVec(cam.u_axis, exp.u, 1e-6)) throw new Error(`${where}.u_axis 与机位 az/el 的基向量不一致：${JSON.stringify(cam.u_axis)} vs ${JSON.stringify(exp.u)}`);
  if (!nearVec(cam.v_axis, exp.v, 1e-6)) throw new Error(`${where}.v_axis 与机位 az/el 的基向量不一致：${JSON.stringify(cam.v_axis)} vs ${JSON.stringify(exp.v)}`);

  // 声明包围盒在相机平面上的投影范围（`getCameraProjection` 同口径；`grid.colorViews` 的
  // `cam` 一直带这四个数，`convert/hypothesis-evidence.js` 的相机指纹要求它们有限）。
  const X = dims.xStuds, Z = dims.zStuds, Y = dims.yPlates * PLATE;
  let minXc = Infinity, maxXc = -Infinity, minYc = Infinity, maxYc = -Infinity;
  for (let i = 0; i < 8; i++) {
    const dx = ((i & 1) ? X : 0) - cx;
    const dy = ((i & 2) ? Y : 0) - cy;
    const dz = ((i & 4) ? Z : 0) - cz;
    const px = dx * exp.u[0] + dy * exp.u[1] + dz * exp.u[2];
    const py = dx * exp.v[0] + dy * exp.v[1] + dz * exp.v[2];
    if (px < minXc) minXc = px;
    if (px > maxXc) maxXc = px;
    if (py < minYc) minYc = py;
    if (py > maxYc) maxYc = py;
  }
  return {
    cx, cy, cz,
    dir: [...exp.dir],
    u_axis: [...exp.u],
    v_axis: [...exp.v],
    hw, hh,
    minXc, maxXc, minYc, maxYc,
  };
}

/** 正交相机的「世界坐标 → 图片像素」（`projectVoxelToView` 的 ndc 分支，连续坐标）。 */
function projectNdc(cam, w, h, x, y, z) {
  const dx = x - cam.cx, dy = y - cam.cy, dz = z - cam.cz;
  const xc = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
  const yc = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
  return [
    ((xc / cam.hw) + 1) * 0.5 * (w - 1),
    (1 - (yc / cam.hh)) * 0.5 * (h - 1),
  ];
}

/** 声明包围盒 8 角在当前相机下的像素包围盒。 */
function dimsBoxPixelBBox(cam, w, h, dims) {
  const X = dims.xStuds, Z = dims.zStuds, Y = dims.yPlates * PLATE;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < 8; i++) {
    const [px, py] = projectNdc(cam, w, h, (i & 1) ? X : 0, (i & 2) ? Y : 0, (i & 4) ? Z : 0);
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * 参考模型的实体包围盒（**名义格**，`partBoxes` 口径）：x/z 为 stud、y 为 plate。
 *
 * 为什么不能拿真实几何包围盒（`contextFit().min`）当网格原点：LDraw 网格会凸出名义格
 * （机甲实测 z 向各凸 0.2 stud，而声明尺寸 6 正是 `partBoxes` 的跨度），而视觉凸包雕刻的
 * 体素格是**名义格**（1 stud × 1 plate）。把网格原点钉到名义包围盒上，体素 `(gx,gy,gz)`
 * 才对应真实零件占据的那一格；拿网格包围盒对齐会让整张补拍图系统性偏移一个凸出量。
 *
 * 口径与 `render-session.js` 的 CPU 投影一致：`!def` 或 `occupies === false` 的件不参与。
 */
function modelSolidBox(model, catalog) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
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
      if (b.x1 > maxX) maxX = b.x1;
      if (b.y0 < minY) minY = b.y0;
      if (b.y1 > maxY) maxY = b.y1;
      if (b.z0 < minZ) minZ = b.z0;
      if (b.z1 > maxZ) maxZ = b.z1;
    }
  }
  if (minX === Infinity) throw new Error('参考模型没有任何实体包围盒（partBoxes 全空）：无法把模拟场景放到声明网格上');
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

/**
 * 合成补拍：对每个机位做一次真实离屏渲染，返回按 `poses` 同序的视图项数组。
 *
 * @param {object} opts
 * @param {object} opts.model   完整参考积木模型（`{parts:[{id,part,color,at,rot,...}]}`），用于真实渲染
 * @param {object} opts.catalog 零件目录（`{parts, colors}`），用于烘焙 LDraw 真实几何
 * @param {{xStuds:number,zStuds:number,yPlates:number}} opts.dims 声明尺寸（世界单位：1 stud × 1 plate）
 * @param {Array<{photoId:string,az:number,el:number}>} opts.poses 已选定且去重的机位
 * @param {number} [opts.size=640] 方图边长（像素）
 * @param {(arg:{dims:object,az:number,el:number,size:number})=>object} opts.makeRetakeCamera C1 的同步相机函数
 * @returns {Promise<Array<object>>} 每项兼容 `grid.colorViews`；不含模型/零件 id/分割标签/GT 几何
 */
export async function renderRetakeViews({ model, catalog, dims, poses, size = 640, makeRetakeCamera } = {}) {
  // ── 入参校验：全部在启动浏览器之前失败，避免为一个坏请求白起一次 Chromium ──────────
  if (!model || !Array.isArray(model.parts) || model.parts.length === 0) {
    throw new Error('renderRetakeViews: model.parts 必须是非空数组（需要完整参考模型才能真实渲染）');
  }
  if (!catalog || typeof catalog !== 'object' || !catalog.parts || typeof catalog.parts !== 'object') {
    throw new Error('renderRetakeViews: catalog 必须是含 parts 的目录对象');
  }
  if (typeof makeRetakeCamera !== 'function') {
    throw new Error('renderRetakeViews: makeRetakeCamera 必须是函数（C1 的同步相机，返回 {cx,cy,cz,dir,u_axis,v_axis,hw,hh}）');
  }
  if (!dims || typeof dims !== 'object') throw new Error('renderRetakeViews: dims 必须是 {xStuds,zStuds,yPlates}');
  const d = {
    xStuds: assertPositiveInt('dims.xStuds', dims.xStuds),
    zStuds: assertPositiveInt('dims.zStuds', dims.zStuds),
    yPlates: assertPositiveInt('dims.yPlates', dims.yPlates),
  };
  assertPositiveInt('size', size);
  if (size < 8 || size > 4096) throw new Error(`size 必须在 8..4096 之间（与 C1 同口径），收到 ${size}`);
  if (!Array.isArray(poses)) throw new Error('renderRetakeViews: poses 必须是数组');
  if (poses.length > 64) throw new Error(`poses 过多（${poses.length}）：补拍只服务于少量已选机位`);

  const seen = new Set();
  const clean = poses.map((p, i) => {
    const where = `poses[${i}]`;
    if (!p || typeof p !== 'object') throw new Error(`${where} 必须是 {photoId,az,el}`);
    const photoId = typeof p.photoId === 'string' ? p.photoId.trim() : '';
    if (!photoId) throw new Error(`${where}.photoId 必须是非空字符串，收到 ${JSON.stringify(p.photoId)}`);
    if (seen.has(photoId)) throw new Error(`${where}.photoId 重复：${photoId}（机位应已去重）`);
    seen.add(photoId);
    const az = assertFinite(`${where}.az`, p.az);
    const el = assertFinite(`${where}.el`, p.el);
    if (!(Math.abs(el) <= 90)) throw new Error(`${where}.el 必须落在 [-90, 90]（与 C1 同口径），收到 ${el}`);
    return { photoId, az, el };
  });
  if (clean.length === 0) return [];

  // 每个零件都要在目录里：查看器对目录缺件的处理是 `continue`（静默跳过），
  // 那会渲染出一张「少了几块砖」的假补拍，所以必须在 Node 侧先拦。
  const missing = [...new Set(model.parts.map((p) => p && p.part).filter((id) => id && !catalog.parts[id]))];
  if (missing.length) throw new Error(`catalog 缺少模型用到的零件定义：${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` …(+${missing.length - 8})` : ''}`);

  // ── 真实几何：LDraw .dat 烘焙；缺件回退参数化方盒的一律拒绝 ────────────────────
  const baked = await getModelGeometries(model, catalog);
  if (Array.isArray(baked?.noDat) && baked.noDat.length) {
    throw new Error(`有零件缺少真实 LDraw 几何（会退化成参数化方盒，不能冒充真实零件）：${baked.noDat.slice(0, 6).join(' / ')}${baked.noDat.length > 6 ? ` …(+${baked.noDat.length - 6})` : ''}`);
  }
  if (!baked || !baked.parts) throw new Error('LDraw 镜像里一个零件几何都没烘焙出来：无法用真实几何补拍');

  // 相机先全部校验（纯函数，不碰浏览器）：C1 返回的基向量一旦和机位对不上，
  // 投影会静默偏掉，必须在花一次 Chromium 之前就失败。
  const shots = clean.map((pose) => ({
    pose,
    cam: normalizeRetakeCam(makeRetakeCamera({ dims: { ...d }, az: pose.az, el: pose.el, size }), { pose, dims: d }),
  }));

  const session = await createRenderSession(model, baked);
  try {
    // ① 探针：加载页面并按查看器自己的方式取景一次，读出它对模型的居中位移。
    //    固定相机吃场景坐标，而 `projectVoxelToView` 吃模型坐标，两者差这个位移。
    await session.shot({ az: clean[0].az, el: clean[0].el, w: size, h: size, ortho: true });
    const fit = await session.contextFit();
    const center = fit && Array.isArray(fit.center) ? fit.center : null;
    if (!center || center.length !== 3 || !center.every((v) => Number.isFinite(v))) {
      throw new Error('渲染器没有返回模型居中位移（contextFit().center）：无法把固定相机放到与网格坐标一致的世界位置');
    }

    // ①′ 声明网格原点在**场景**坐标里的位置（只做刚性平移，不改相机、不改视图）：
    //     场景坐标 = 模型 at 坐标 + root.position，而 root.position = (-center.x, 0, -center.z)
    //     （`src/editor/model-scene.js`，y 不平移；y 的尺度是 plate×PLATE）。
    //     声明网格的 (0,0,0) 对应模型的**实体包围盒最小角**（名义格），而那个角不一定是
    //     at=(0,0,0)：机甲实测 X[-5,7] Z[-2,4]，旧写法假定 minX=minY=minZ=0，整机因此偏 5 格。
    const solid = modelSolidBox(model, catalog);
    const gridOrigin = [
      solid.min[0] - center[0],
      solid.min[1] * PLATE,
      solid.min[2] - center[2],
    ];
    // 与渲染器自己的包围盒互校：名义格与 LDraw 网格可以有微小凸出（实测机甲 z 向 0.2 格），
    // 但超过半格就说明「画出来的场景」不是这份参考模型（或目录/几何不是同一套），不能继续。
    if (fit && Array.isArray(fit.min) && fit.min.length === 3) {
      const drift = fit.min.map((v, i) => v - gridOrigin[i]);
      if (drift.some((v) => !Number.isFinite(v) || Math.abs(v) > 0.5)) {
        throw new Error(`模拟场景与声明网格不对齐：参考模型实体包围盒最小角在场景里应为 [${gridOrigin.map((v) => v.toFixed(3)).join(', ')}]，渲染器实测 [${fit.min.map((v) => Number(v).toFixed(3)).join(', ')}]（差 ${drift.map((v) => Number(v).toFixed(3)).join(', ')}），超过半格`);
      }
    }

    // ② 零件覆盖核对：ID 通道的 partIds 就是查看器真正建出来的零件集合。
    //    只用它做完整性判定，id 不进入任何返回值。
    const ids = await session.idShot({ az: clean[0].az, el: clean[0].el, w: size, h: size, ortho: true });
    if (!ids || !Array.isArray(ids.partIds)) {
      throw new Error('渲染器没有 ID 通道（idShot 返回空）：无法核实查看器是否把每个零件都建出来了');
    }
    if (ids.partIds.length !== model.parts.length) {
      throw new Error(`查看器只建出 ${ids.partIds.length} 个零件，模型有 ${model.parts.length} 个：dist/viewer.html 的目录与传入 catalog 不一致，补拍会缺件`);
    }

    const views = [];
    for (const { pose, cam } of shots) {
      // ③ 用 C1 的相机渲染：相机的中心是**网格**坐标，要加上「网格原点在场景里的位置」
      //    才得到查看器固定相机接受的**场景**坐标。
      const png = await session.shot({
        az: pose.az,
        el: clampEl(pose.el),   // el=±90 与 getCameraProjection/C1 同口径限幅到 ±89.9
        w: size,
        h: size,
        ortho: true,
        camera: {
          center: [cam.cx + gridOrigin[0], cam.cy + gridOrigin[1], cam.cz + gridOrigin[2]],
          hw: cam.hw,
          hh: cam.hh,
          roll: 0,
        },
      });
      const shot = await extractRenderMask(png, { height: size });
      if (shot.w !== size || shot.h !== size) throw new Error(`补拍图不是 ${size}×${size} 方图（收到 ${shot.w}×${shot.h}）`);
      if (shot.degraded) {
        throw new Error('补拍图没有可用的 alpha 通道（渲染器没有按透明背景出图）：不是预期的无头渲染后端');
      }
      const { mask, rgba } = shot;
      let foreground = 0;
      for (let i = 0; i < mask.length; i++) foreground += mask[i];
      if (foreground === 0) throw new Error(`补拍图（${pose.photoId}）全透明：渲染没有画出模型`);
      if (foreground === mask.length) throw new Error(`补拍图（${pose.photoId}）全不透明：渲染背景没有留空`);

      // ④ 标定适用性：声明包围盒必须整块落在画幅内（否则这张图支撑不了该声明尺寸）。
      const box = dimsBoxPixelBBox(cam, size, size, d);
      const slack = 1;
      if (box.minX < -slack || box.maxX > size - 1 + slack || box.minY < -slack || box.maxY > size - 1 + slack) {
        throw new Error(`补拍图（${pose.photoId}）装不下声明尺寸：声明包围盒投影到 x∈[${box.minX.toFixed(1)},${box.maxX.toFixed(1)}] y∈[${box.minY.toFixed(1)},${box.maxY.toFixed(1)}]，画幅 ${size}（相机的 hw/hh 与 dims 不匹配）`);
      }

      views.push({
        photoId: pose.photoId,
        az: pose.az,
        el: pose.el,
        roll: 0,
        w: shot.w,
        h: shot.h,
        cam,
        mask,
        colorImg: rgba,
        bbox: maskBBox(mask, shot.w, shot.h),
        alignMode: 'ndc',
        uniform: null,
        method: METHOD,
      });
    }
    return views;
  } finally {
    await session.close().catch(() => {});
  }
}
