// v3 全屏舞台的滚动过渡：**相机取景驱动**，不移动 canvas。
//
// ───────────────────── 为什么不能沿用旧的「移动容器」方案 ─────────────────────
// 旧实现（scroll-transition.js 的 stableBase）把 #viewport 从 absolute 改成 fixed，
// 再逐帧写 transform: translate+scale，把 960×708 的画布缩成 810×506 的展示矩形。
// 在「三栏布局 + 局部画布」的旧页面里这是正确的：画布本来就是一个矩形。
//
// 但 UI v3 的硬要求是「整个可用视口都是 3D 舞台，网格自然延伸到屏幕边缘，
// 禁止把模型放进局部带边框矩形，不能出现局部画布硬边」。一旦 canvas 被缩成 810×506，
// 边缘立刻露出来（实测：docH 1800、滚到底后 canvas={x:147,y:227,w:810,h:506}）——
// 这正是规范点名禁止的现象。
//
// 所以 v3 的做法反过来：
//   · canvas **永远**铺满视口（1440×900 恒定），一次都不写它的位置/尺寸；
//   · 缩小的对象是**模型在画面中的构图**——由相机距离/注视点/投影共同表达；
//   · 过渡进度 p 只改相机，不改 DOM 布局 → 不会触发 setSize/重排（也就不会重分配 GPU 缓冲）。
//
// ───────────────────── 构图怎么定义 ─────────────────────
// 两个「机位」用一个稳定的球坐标插值，避免万向节抖动：
//   from：搭建机位 = 当前用户机位（相机到 target 的方向 + 距离）
//   to  ：展示机位 = 同一方向，但距离缩到 k 倍，注视点平移到展示区中心对应的世界点
// 距离比 k 由「目标屏幕占比」反解：把模型包围盒半径换算成需要多远才占目标比例。
// 视角方向保持不变 → 用户看到的仍是自己调好的角度，只是"退远 + 挪位"，连续可逆。
//
// ───────────────────── 与既有模块的边界 ─────────────────────
// 本模块**只**读相机与包围盒、只写相机，不碰零件物理坐标（规范铁律）；
// 也不改 DOM 结构、不碰 pointer-events。首帧钉扎仍由 scroll-transition 的
// 进度/收敛逻辑负责（它只用来算 p 与驱动 UI 淡入淡出，不再移动容器）。

import * as THREE from 'three';

/** 进度 → 相机插值的缓动。与旧实现一致的观感：起步就动，末尾缓停。 */
const smooth = (t) => t * t * (3 - 2 * t);

/**
 * 展示态相对搭建态的**退远系数**（>1 才是"缩小"）。
 *
 * 取 1.55 的依据：展示区宽 ≈ 视口 − 面板(320) − 边距，1440 下约 1090px（76%）；
 * 模型在搭建态已占屏约 70%，退远 1.55 倍后降到约 45%，在展示区内四周都有余量；
 * 390 宽下展示区几乎占满宽度，1.55 倍仍能完整容纳（实测见报告的四视口截图）。
 */
const DISPLAY_PULLBACK = 1.55;

/**
 * @param {object} a
 * @param {THREE.PerspectiveCamera} a.camera
 * @param {THREE.Vector3} a.target          当前 controls.target（会被本模块读，不持有）
 * @param {() => THREE.Box3} a.getBox       取模型包围盒（世界坐标）
 * @param {() => {x:number,y:number,w:number,h:number}} a.getDisplayRect
 *        展示构图的目标矩形（视口坐标）。用它算出「模型中心应该落在屏幕哪里」。
 * @param {() => boolean} a.reduceMotion
 */
export function createCameraComposition({
  camera, getTarget, getBox, getDisplayRect, reduceMotion = () => false,
}) {
  /** 是否处于过渡（p>0 且未释放）。 */
  let active = false;
  /** 当前显示进度（收敛后的值，由外部 schedule/set 驱动）。 */
  let progress = 0;
  /** 冻结的起点机位：{ dir, dist, target }。进入过渡那一刻确定，此后不重算。 */
  let from = null;
  /** 用户是否在展示态主动调整过视角（决定返回时是否恢复进入前机位）。 */
  let userAdjustedInDisplay = false;
  /** 进入展示前保存的用户机位（用于「返回搭建」恢复）。 */
  let savedUserView = null;

  const tmpBox = new THREE.Box3();
  const tmpSphere = new THREE.Sphere();
  const tmpV = new THREE.Vector3();

  /** 模型包围盒半径（空盒返回 1，避免除零）。 */
  function modelRadius() {
    const box = getBox ? getBox() : null;
    if (!box || box.isEmpty()) return 1;
    tmpBox.copy(box);
    tmpBox.getBoundingSphere(tmpSphere);
    const r = tmpSphere.radius;
    return Number.isFinite(r) && r > 0 ? r : 1;
  }

  /** 当前相机相对 target 的机位（方向 + 距离 + 注视点）。 */
  function currentPose() {
    const t = getTarget().clone();
    const dir = camera.position.clone().sub(t);
    const dist = dir.length() || 1;
    return { dir: dir.normalize(), dist, target: t };
  }

  /**
   * 展示机位：同一方向，退远到模型在**目标矩形内**约占 62%，并把注视点挪到目标矩形中心。
   *
   * 为什么是「相对起点距离成倍退远」而不是「按 fov 反解绝对距离」：
   * 搭建态的取景已经把模型放到画面约 70%（见 main.js 的 `1/0.7` 系数），
   * 绝对反解会算出「比搭建态更近」的距离（实测 33 < 52），模型反而变大——
   * 这正是第一版的效果错误。展示态的定义是「等比缩小、移向展示位」，
   * 所以必须**在起点距离的基础上乘一个 >1 的系数**，保证任何初始取景下都只会更远。
   *
   * 系数的取法：展示区宽度通常是视口的一半多一点（右侧有 320px 面板），
   * 要让模型在展示区里保持完整且不比搭建态更占屏，退远 1.55 倍即可满足
   * 1440/1280/768/390 四档（390 下展示区几乎占满宽度，1.55 倍仍完整）。
   */
  function displayPose() {
    const base = from || currentPose();
    const wantDist = base.dist * DISPLAY_PULLBACK;
    const fov = (camera.fov * Math.PI) / 180;

    // 把「展示区中心」映射成世界坐标里的注视点偏移：
    // 屏幕上位移 (dx, dy) 像素 ≈ 世界位移 dist * tan(fov/2) * (dy / (h/2))。
    const rect = getDisplayRect ? getDisplayRect() : null;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    let shift = new THREE.Vector3(0, 0, 0);
    if (rect && rect.w > 0 && rect.h > 0) {
      const cx = rect.x + rect.w / 2;
      const cy = rect.y + rect.h / 2;
      // 屏幕中心 → 展示区中心的像素差，换算到相机右/上方向的世界位移
      const px = cx - vw / 2;
      const py = cy - vh / 2;
      const worldPerPx = (2 * wantDist * Math.tan(fov / 2)) / vh;
      const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize();
      const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1).normalize();
      shift = right.multiplyScalar(px * worldPerPx).add(up.multiplyScalar(-py * worldPerPx));
    }
    return { dir: base.dir.clone(), dist: wantDist, target: base.target.clone().add(shift) };
  }

  /** 冻结起点（进入过渡时调用一次）。`force` 用于滚动开始时强制重取。 */
  function freezeFrom(force = false) {
    if (from && !force) return;
    from = currentPose();
    savedUserView = {
      position: camera.position.clone(),
      target: from.target.clone(),
    };
    userAdjustedInDisplay = false;
  }

  /**
   * 应用进度 p（0=搭建，1=展示）。**只写相机**，不动 DOM。
   * @param {number} p
   */
  function apply(p) {
    const t = Math.min(1, Math.max(0, p));
    progress = t;
    if (t <= 1e-4 && !active) return;
    if (t > 1e-4) { active = true; freezeFrom(); }
    const a = from || currentPose();
    const b = displayPose();
    const e = reduceMotion() ? t : smooth(t);
    const dist = a.dist + (b.dist - a.dist) * e;
    const tgt = a.target.clone().lerp(b.target, e);
    const dir = a.dir.clone().lerp(b.dir, e).normalize();
    camera.position.copy(tgt).add(dir.multiplyScalar(dist));
    camera.lookAt(tgt);
    // 记录注视点供外部 controls 同步
    lastTarget = tgt;
  }

  let lastTarget = null;

  /** 进度归零：恢复进入前的用户机位（这正是旧实现缺的那一步）。 */
  function restore() {
    if (!from) { active = false; progress = 0; return null; }
    const back = savedUserView;
    active = false;
    progress = 0;
    lastTarget = back ? back.target.clone() : null;
    const out = back ? { position: back.position.clone(), target: back.target.clone() } : null;
    from = null;
    userAdjustedInDisplay = false;
    return out;
  }

  /**
   * 用户在展示态主动调了视角：记录「不恢复」，避免之后返回时突然跳回旧机位
   * （规范 §7「用户在展示主动调整视角时制定明确行为，不突然跳变」）。
   */
  function markUserAdjusted() {
    if (progress > 0.6) userAdjustedInDisplay = true;
  }

  return {
    apply,
    restore,
    markUserAdjusted,
    freezeFrom,
    get progress() { return progress; },
    get active() { return active; },
    /** 返回时是否应恢复进入前机位（用户在展示没动手 → 恢复）。 */
    get shouldRestoreUserView() { return !userAdjustedInDisplay; },
    get savedView() { return savedUserView; },
    get target() { return lastTarget; },
  };
}
