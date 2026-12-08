// BrickKit 工作台主入口（编辑器 + 展示一体化）。
//
// 结构（与 PRD §3 对应）：
//   顶栏 → 待选条 → 模型工作台（共享视口）→ 滚动过渡区 → 展示区（原有 3D/图纸）
//
// 三条硬约束（改动前先读）：
//   1. 场景渲染与装配模型分离：所有模型写入走 document.commitTransaction；本文件不改零件坐标。
//   2. 同一个 WebGL 上下文贯穿工作台、滚动过渡与展示；不为每个零件开 context。
//   3. CLI 的 `render --shot` 与 `#view=book` 必须绕过工作台：SHOT 时代码路径只走展示。

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

import { ldrawExt, toLDraw, PLATE, partConnectors, validate } from '../core/core.js';
import { cat, colorOf, partGeometry, modelLoadProblem } from './geom.js';
import { resolvePoseGeometry, isPosedInstance } from './pose-geometry.js';
import { partSeparationDirection, underExplodeOffsets } from './assembly-offsets.js';
import { rehydratePhotoMask, updateMaskStatusBadge } from './photo-workbench.js';
import { initSession, recoveryTextForTest, sessionState } from './session.js';
import { createReviewWizard } from './review-wizard.js';

function geometryStatus(id) {
  const g = partGeometry(id);
  return {
    simplified: !!g?.simplified,
    degraded: g?.degraded || '',
  };
}
import {
  loadLdrawPack, displayGeometryStatus, geometryAuditSnapshot, hasLdrawPack,
  // 全库按件真实几何（catalog/geom/<id>.bin.gz）：订阅加载完成 + 批量预取
  prefetchGeometryAssets, geomAssetStatusOf, hasRealGeometry,
} from '../editor/display-geometry.js';
import {
  hasGeomAsset, peekGeomAsset, loadGeomAsset, geomAssetStats,
  registerListener as registerGeomAssetListener, describeGeomAssetFailure,
} from './geom-assets.js';

import { createEvents } from '../editor/events.js';
import { createCatalogIndex } from '../editor/catalog-index.js';
import { createDocument } from '../editor/document-store.js';
import { createTray } from '../editor/tray-store.js';
import { createEngine, maxInstanceSeq, setInstanceSeq } from '../editor/engine-adapter.js';
import { createPlacementMachine } from '../editor/placement-state.js';
// 放置预览的分批让出：复用零件库那套「rAF → 宏任务」调度器（两批之间必然经过一次真实绘制）。
import { createScheduler } from '../editor/library/scheduler.js';
import { createThumbnails, createIdbStore } from '../editor/thumbnails.js';
import { createStudioEnvironment, createStudioLightProbe } from '../editor/env-light.js';
import { createLightingRig, LIGHT_PRESETS } from '../editor/lighting-rig.js';
import { createShowcaseMotion } from '../editor/showcase-motion.js';
import { partDisplayName, shapeStatus, shapeBadgeHtml } from '../editor/identity.js';
import { createSceneAdapter } from '../editor/scene-adapter.js';
import { createModelScene, mats, edgeMats } from '../editor/model-scene.js';
import { createJointDrag } from '../editor/joint-drag.js';
import { buildMotionContext, admitJointRequest, inspectJoint, jointRange } from '../editor/motion-check.js';
import { createScrollTransition } from '../editor/scroll-transition.js';
import { createMouseDrag, createInPlaceBar } from '../editor/mouse-drag.js';
import { createTriGrid, GRID_PRESETS, GRID_UNITS_NOTE } from '../editor/tri-grid.js';
import { Booklet } from './booklet.js';
import { buildBookletPageHtml, openBookletWindow } from './booklet-page.js';
// 「打开模型」入口的输入分类：图片 / 二进制 / 空 / 非 JSON 文本必须在 JSON.parse 之前拦下。
import { createLibraryUI } from '../editor/library/index.js';
import { createAssemblyUI } from '../editor/assembly/index.js';
import { createCameraComposition } from '../editor/camera-composition.js';
import { createShadow } from './shadow.js';
import { createXrayUI } from './xray-ui.js';
import { createPhotoWorkbench } from './photo-ui.js';
import { createDetailMountFactory } from './detail-mount.js';
import { createViewerIO, SAMPLE_MODELS } from './viewer-io.js';
import { createGeomRefresh } from './geom-refresh.js';
// X-Ray 分级（validate code → 0..3 级）：自包含纯函数，原先内联在本文件，已抽为独立模块。
import { XRAY_LEVEL_COLOR, xrayLevelOf, xrayGradeReport } from './xray-grade.js';
import {
  cleanImportErrorMessage, readFavoritesSet, formatStepSubtitle, photoHasUnsyncedMask,
  shouldWarnBeforeUnload, createDraftStore,
  thumbPersistKey, makeAssetAwareThumbnails, renderIdShot,
  HORIZONTAL_BREAK_DIRS, attemptHorizontalDisconnect,
} from './workbench-helpers.js';
import {
  WORKBENCH_EVENTS, PLACEMENT_STATES, messageOf, ERROR_CODES, MODES,
} from '../editor/contracts.js';

const $ = (s) => document.querySelector(s);
const V3 = THREE.Vector3;
const params = new URLSearchParams(location.hash.slice(1) || location.search.slice(1));
const SHOT = params.has('shot');
/**
 * 初始化门控：模型还没建完时，依赖模型的操作一律拒绝并给一句可读反馈。
 * CSS 只负责视觉禁用，真正的拦截在这里——否则键盘快捷键 / 程序化调用仍能读空状态。
 */
const booting = () => !SHOT && document.body.dataset.boot === 'booting';
const LDRAW = window.__LDRAW_GEOM__ || window.__LDRAW_BAKED__ || null;
/**
 * 【r11 修，第七次审查 §7.4】URL `?geom=param` 与全局旗标 `__GEOM_PARAM__` 此前是两套口径：
 * 本文件两者都看，而 editor/display-geometry.js **只读全局旗标**。
 * 于是带 `?geom=param` 打开时，舞台走参数化、而库卡/缩略图仍加载真实几何 —— 同一页面两套。
 * 修法：把 URL 参数**归一化**成全局旗标（一处判定，处处同口径）。
 * 注意方向只做 param → true，不反向覆盖，避免影响 CLI 显式注入的场景。
 */
if (params.get('geom') === 'param') window.__GEOM_PARAM__ = true;
const LDRAW_ON = !!LDRAW && !window.__GEOM_PARAM__;
const reduceMotion = () => SHOT || matchMedia('(prefers-reduced-motion: reduce)').matches;
const VIEW = [35, 26];

// ------------------------------------------------------------------ 力学透视 X-Ray 分级
//
// 分级表把 validate 的 code 映射到 0..3 四级（数值越大越严重），只覆盖结构/接缝/力学检查：
//   Level 3 洋红 —— 真穿模/悬空/机构互撞/过约束/凸点被埋：模型在这个位置装不出来；
//   Level 2 亮红 —— seam-disconnected：面贴面但局部没有跨缝件扣住，实物上那块会塌；
//   Level 1 琥珀 —— 竖直通缝 / 单凸点悬臂：能装上，但抗弯抗剪很弱；
//   Level 0 灰蓝 —— collision-incomplete：只是保守包围盒近似，不是真缺陷，仅提示。
// 未列出的 code（门接口、子组件、步骤顺序等）不进入 X-Ray，避免把「装配步骤提示」涂成结构缺陷。
//
// 注意：下面这一段必须保持**自包含**（不引用外部变量），test/viewer-xray.test.mjs 会把
// 两个标记之间的源码原样抽出来跑真实 validate 结果 —— 这是分级的唯一实现，测试不复制一份。
// ---- 分级实现已抽到 ./xray-grade.js（自包含纯函数，测试直接 import 该模块）----

/**
 * 启动分点打点（性能归因用，**不是**占卜）。
 *
 * 只有带 `?perf=1` 时才调用 performance.mark，正常使用时每次都是一次布尔判断，
 * 开销可忽略。用它把「顶层 EvaluateScript 一个 1400ms 的大任务」拆成可读的阶段，
 * 而不是拿 CPU 采样占比去猜——采样只能说明"哪个函数被采样到"，不能给出墙钟归属。
 *
 * 读取：`performance.getEntriesByType('mark')` 里所有 `bk:` 前缀项，
 * 或 window.__bkPerfDump()（见文件末尾）。
 */
const PERF = params.has('perf');
const perfMark = PERF ? (name) => { try { performance.mark('bk:' + name); } catch { /* marks 不可用 */ } } : () => {};
perfMark('module:body');
// 把打点借给子模块（装配 UI 建面板是第二个大热点，需要在它内部细分）
if (PERF) globalThis.__bkMark = perfMark;

// ══════════════════════════════════════ 渲染器与场景（唯一实例）
const canvas = $('#c');
/**
 * `debug.checkShaderErrors: false`（生产构建）。
 *
 * Three.js 默认对**每个首次编译的材质程序**做一次完整错误检查：同步调用
 * `getProgramInfoLog` / `getShaderInfoLog` ×2 / `getProgramParameter(LINK_STATUS)`。
 * 这些都是**阻塞式回读**，会在编译后立刻把 GPU 管线同步一遍。
 *
 * 实测（硬件 RTX 3060，`tools/qa-phase-attribution.mjs` 的 profile）：
 * 负责这段的函数 `checkShaderErrors`（bundle 里 `y @ …:6006`）占 **853ms**，
 * 是首屏长任务里的第二大项。着色器本身没有错误，这段检查在交付构建里只是纯开销。
 *
 * 保留 `SHOT`（CLI 截图/图纸）时的检查：那条路径出了问题更难从画面上看出来，
 * 而且 CLI 不关心首屏时间。
 */
const renderer = new THREE.WebGLRenderer({
  canvas, antialias: true, alpha: true, preserveDrawingBuffer: SHOT,
});
/**
 * Three.js 的 `debug.checkShaderErrors` **不是**构造参数，而是构造后赋值到实例上的字段
 *（`WebGLRenderer` 构造函数里只有 `this.debug = {}`）。所以必须在这里显式写：
 * 传进 `new THREE.WebGLRenderer({ debug: {...} })` 会被静默忽略——我第一版就是这么写的，
 * 实测 900ms 一点没降（`y @ …:6006` 是 `checkShaderErrors` 本体）。
 *
 * 关掉它省的是**每个首次编译材质**的一次同步回读：
 * `getProgramInfoLog` + `getShaderInfoLog`×2 + `getProgramParameter(LINK_STATUS)`。
 * 交付构建里着色器没有错误，这段检查是纯开销。
 * `SHOT`（CLI 截图/图纸）保留检查：那条路径出问题更难从画面上发现，且不关心首屏时间。
 */
renderer.debug.checkShaderErrors = Boolean(SHOT);
perfMark('renderer');
// 绘制缓冲尺寸只在「舞台尺寸真的变了」时改一次，绝不逐滚动像素重分配。
// 旧实现把 resizeCanvas 挂在过渡的 onResize 上，而过渡每帧都回调，于是每个滚轮像素都会
// `canvas.width = ...`（规范规定这会重置整个绘制缓冲）→ 主线程抖动、可见跳帧。
// 实测证据：out/r2-baseline/report.json findings.scroll（29 帧滚了但画面没动，单帧最大间隔 1290ms）。
const MAX_DPR = 2;
const TRANSITION_DPR = 1;
let appliedPR = 0;
function setPixelRatio(pr) {
  const v = Math.max(0.5, Math.min(MAX_DPR, pr));
  if (Math.abs(v - appliedPR) < 1e-3) return false;
  appliedPR = v;
  renderer.setPixelRatio(v);
  return true;
}
setPixelRatio(Math.min(devicePixelRatio, MAX_DPR));
renderer.setClearColor(0xf5f6f8, 0);
renderer.toneMapping = THREE.NeutralToneMapping;
const scene = new THREE.Scene();
/**
 * 环境贴图：**延迟到外壳画出第一帧之后再建**，而且不再用 RoomEnvironment。
 *
 * 两处都是审计实测出来的（2026-10-30 Round 5）：
 *   · 位置：这一行原本在模块顶层同步执行，`pmrem.fromScene(new RoomEnvironment())`
 *     单次阻塞 **985–1161ms**（24 个 program 的大头），把首屏第一帧一起吞掉；
 *   · 成本：它是"房间几何 + 全 mip 预滤波"，而零件是漫反射塑料，看不见这层反射。
 * 换成 `createStudioEnvironment`（程序化渐变 + fromEquirectangular，实测 ~30–80ms），
 * 并挪到 bootReady 的第一次让出之后 —— 外壳先可交互，环境随后就位。
 *
 * 顺序上必须仍在**模型分批建场景之前**完成：材质按 scene.environment 决定 program 变体，
 * 建完再换环境会让整套材质重新编译一次（那是把成本又搬回来）。
 */
let envTexture = null;
let envHandle = null;
let envProbe = null;
let envPresetApplied = null;
function envMode() {
  if (SHOT || params.get('env') === 'lights') return 'lights';
  return 'pmrem';
}
const lightingRig = createLightingRig({
  scene,
  renderer,
  shot: SHOT,
  onDirty: () => { if (typeof requestRender === 'function') requestRender(); },
  onUpdate: (cur) => { if (typeof syncLightingReadout === 'function') syncLightingReadout(cur); },
});
const hemi = lightingRig.hemi;
const keyLight = lightingRig.key;
const fillLight = lightingRig.fill;

function ensureEnvironment(presetOverride = null) {
  if (envMode() === 'lights') {
    if (envTexture !== null) return envTexture;
    perfMark('env:start');
    const n = (k, d) => {
      const v = Number(params.get(k));
      return Number.isFinite(v) && params.has(k) ? v : d;
    };
    try {
      const intensity = n('probe', 3.0);
      if (intensity > 0 && !envProbe) {
        envProbe = createStudioLightProbe();
        if (envProbe) { envProbe.intensity = intensity; scene.add(envProbe); }
      }
    } catch { /* 探针不可用就退回纯灯光 */ }
    if (SHOT) {
      hemi.intensity = n('hemi', 0.55);
      keyLight.intensity = n('key', 1.15);
      fillLight.intensity = n('fill', 0.30);
    }
    envTexture = false;
    perfMark('env:end');
    return null;
  }
  const targetPreset = presetOverride || lightingRig.getState().preset;
  if (envTexture && envPresetApplied === targetPreset) return envTexture;
  perfMark('env:start');
  try {
    const prev = envHandle;
    const built = createStudioEnvironment(renderer, { preset: targetPreset });
    envHandle = built;
    envTexture = built.texture;
    envPresetApplied = built.preset;
    lightingRig.applyEnvironment(envTexture);
    if (prev && prev.dispose) prev.dispose();
  } catch (err) {
    console.warn('[env] 环境贴图生成失败，回退灯光探针', err);
    if (!envProbe) {
      try {
        envProbe = createStudioLightProbe();
        if (envProbe) { envProbe.intensity = 2.4; scene.add(envProbe); }
      } catch { /* ignore */ }
    }
    envTexture = false;
  }
  perfMark('env:end');
  return envTexture;
}

let camera = new THREE.PerspectiveCamera(30, 1, 0.1, 2000);
const perspCam = camera;
let orthoCam = null;
let isOrtho = false;
let shotFrames = 4;

const xrayGroup = new THREE.Group();
xrayGroup.visible = false;
scene.add(xrayGroup);
const _corner = new THREE.Vector3();
const _xrayM = new THREE.Matrix4();
const _xrayTmp = new THREE.Box3();

// Three.js OrbitControls 对合成 PointerEvent 调 setPointerCapture 会抛 NotFoundError；加一层安全包装避免测试/合成事件报错
if (typeof canvas.setPointerCapture === 'function') {
  const origSetCap = canvas.setPointerCapture.bind(canvas);
  canvas.setPointerCapture = (id) => { try { return origSetCap(id); } catch { return undefined; } };
}
if (typeof canvas.releasePointerCapture === 'function') {
  const origRelCap = canvas.releasePointerCapture.bind(canvas);
  canvas.releasePointerCapture = (id) => { try { return origRelCap(id); } catch { return undefined; } };
}

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI;
// 恢复鼠标滚轮直接缩放 3D 场景（不再受限于 Ctrl/⌘ 组合键，页面模式通过顶栏明确切换）
controls.enableZoom = true;
controls.minDistance = 2;
controls.maxDistance = 300;
const root = new THREE.Group();
scene.add(root);

// 三向正交辅助格线（补充规范 §二）：XZ 地面 + XY 背面 + YZ 侧面，原点一致。
// 地面默认开、两面竖墙默认开但随视角弱化；三面都可单独关闭。
// 它只是显示辅助：不建实体、不进 BOM、不参与碰撞/连接判据。
const triGrid = createTriGrid({ scene });

// 接触阴影
const shadow = createShadow(scene, renderer, { opacity: SHOT ? 0.58 : 0.22 });

perfMark('scene:end');

// ══════════════════════════════════════ 状态与共享服务
const events = createEvents();
let renderRequested = true;
const requestRender = () => { renderRequested = true; };
let inOuterGoStep = false;

const modelScene = createModelScene({
  scene, root, ldrawGeom: LDRAW, geomOn: LDRAW_ON, enableShadows: !SHOT, reduceMotion, onDirty: requestRender,
  onStepChange: () => { if (!inOuterGoStep) syncStepChanged(); },
});
const showcaseMotion = createShowcaseMotion({
  root,
  triGrid,
  getCameraBasis: () => {
    const d = camera.position.clone().sub(controls.target);
    d.y = 0;
    const len = Math.hypot(d.x, d.z);
    const toUser = len > 1e-5 ? { x: d.x / len, y: 0, z: d.z / len } : { x: 0, y: 0, z: 1 };
    return { toUser, screenRight: { x: toUser.z, y: 0, z: -toUser.x }, up: { x: 0, y: 1, z: 0 } };
  },
  onAlignFrontView: (frontAz) => {
    if (!SHOT && !userMoved.v && !params.has('az') && !params.has('el') && Number.isFinite(frontAz)) {
      setView(frontAz, 22, 1, false);
    }
  },
  onDirty: requestRender,
});

function markDisplayActivity(ev) {
  const now = typeof performance !== 'undefined' ? performance.now() : 0;
  showcaseMotion?.markActivity?.(now);
  if (ev && ev.type === 'keydown' && ['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) return;
  if (ev && (ev.type === 'pointerdown' || ev.type === 'wheel' || ev.type === 'keydown')) {
    if (ev.target?.closest?.('#btn-motion, #btn-motion-mute')) return;
    if (showcaseMotion?.getState?.().running) { showcaseMotion.interrupt(); syncMotionBtn(); }
  }
}
function syncCutawayBtn() {
  const btn = $('#btn-cutaway');
  if (btn) btn.setAttribute('aria-pressed', modelScene.S.cutaway ? 'true' : 'false');
}
function syncMotionBtn() {
  const st = showcaseMotion?.getState?.() || {};
  const btn = $('#btn-motion');
  if (btn) {
    btn.setAttribute('aria-pressed', st.running ? 'true' : 'false');
    btn.textContent = st.running ? '停止' : '演示';
  }
  const mBtn = $('#btn-motion-mute');
  if (mBtn) {
    mBtn.setAttribute('aria-pressed', st.muted ? 'true' : 'false');
    mBtn.textContent = st.muted ? '静音' : '自动';
  }
}

function fitLightingToScene() {
  if (SHOT || !lightingRig) return;
  try {
    const fit = modelScene.contextFit();
    if (fit && fit.box && !fit.box.isEmpty()) {
      lightingRig.fitToBox(fit.box);
    }
  } catch { /* ignore */ }
}

function syncViewVisualMode(isDisplay) {
  if (SHOT) return;
  modelScene.setDisplayStyle?.(isDisplay);
  triGrid.setDisplayMode?.(isDisplay);
  lightingRig?.setShowIndicator(false);
  if (isDisplay) {
    markDisplayActivity();
    const mst = showcaseMotion?.getState?.();
    if (!reduceMotion() && display.mode === '3d' && !mst?.muted && !mst?.running && modelScene.S.explode.target === 0 && modelScene.S.stepIdx === modelScene.S.steps.length - 1) {
      showcaseMotion?.playEntrance?.(); syncMotionBtn();
    }
  } else {
    showcaseMotion?.stop({ immediate: false });
    syncMotionBtn();
  }
  requestRender();
}

const {
  updateXrayBoxes,
  scheduleAudit,
  ensureAudit,
  setXray,
  getXrayBoxes,
} = createXrayUI({
  $, xrayGroup, modelScene, XRAY_LEVEL_COLOR, xrayLevelOf,
  _xrayM, _xrayTmp, xrayGradeReport, SHOT, requestRender,
  notify: (...a) => notify(...a),
});

// ------------------------------------------------------------------ 爆炸与机关说明提示
function updateExplodeNote() {
  const el = $('#explode-note');
  if (!el) return;
  const S = modelScene.S;
  const hasMechs = (S.mechs || []).length > 0;
  const isExploded = Math.abs(S.explode?.target || 0) > 1e-4;
  el.hidden = !(hasMechs && isExploded);
}

const {
  PW,
  getActivePhoto,
  syncOrthoCamera,
  setOrtho,
  renderPhotoOverlay,
  updateSubjectBoxDOM,
  renderPhotoList,
  selectPhoto,
  setOverlayMode,
  proposeSubjectBox,
  compareActivePhoto,
  exportPhotosJson,
  loadPhotos,
  wirePhotoWorkbench,
} = createPhotoWorkbench({
  $, modelScene, _corner, canvas, controls, perspCam, SHOT,
  renderer, scene, requestRender,
  get els() { return els; },
  get isOrtho() { return isOrtho; },
  set isOrtho(v) { isOrtho = v; },
  get camera() { return camera; },
  set camera(v) { camera = v; },
  get orthoCam() { return orthoCam; },
  set orthoCam(v) { orthoCam = v; },
  esc: (...a) => esc(...a),
  paintRange: (...a) => paintRange(...a),
  setView: (...a) => setView(...a),
  gotoDisplay3d: (...a) => gotoDisplay3d(...a),
  notify: (...a) => notify(...a),
  download: (...a) => download(...a),
});

const idb = createIdbStore({ dbName: 'brickkit-workbench', storeName: 'kv' });
const thumbnailsBase = createThumbnails({
  /**
   * 缩略图边长 = **卡片预览区的实际显示高度**（`CARD_PREVIEW_H = 128`，见 virtual-grid.js）。
   *
   * 原来取 160：比显示尺寸多出 25% 的边长、**多 56% 的像素**，而卡片永远只画到 128px，
   * 这些像素被白白采样一遍。代价不是抽象的——实测（子代理 B 四段拆分，
   * `out/perf-prefetch-before`）缩略图这条路径的瓶颈就是 `toBlob()` 的像素回读：
   * SwiftShader 把光栅化推迟到回读那一刻，160px 正方形要 p50=170ms 的同步阻塞。
   * 回读成本随像素量增长，降到显示尺寸是把这部分直接砍掉 44%，且**不损失任何可见清晰度**
   *（1:1 像素映射反而比 160→128 缩小采样更锐利）。
   */
  size: 128,
  /**
   * 持久化缩略图缓存**按「这件有没有按件真实几何」分命名空间**。
   *
   * 为什么必须分：缓存键是 `v2:ldraw:<件号>@<颜色>`，不含几何来源。历史会话（资产还不存在时）
   * 存下来的卡片图是**参数化方块**；现在打开库会直接命中这些旧位图，
   * 于是「几何已经真实了，卡片还是方块」。加一层命名空间等价于一次性作废旧图，
   * 又不用改缩略图模块的键格式（那是全库共用的持久化契约）。
   *
   *   A + 版本号 → 该件声明有按件真实几何（渲染出来的图就是真实网格）
   *   P + 版本号 → 没有按件几何的件（参数化 / 精选包）
   */
  persist: {
    get: (k) => idb.get(thumbPersistKey(k, hasGeomAsset)).catch(() => null),
    set: (k, v) => idb.set(thumbPersistKey(k, hasGeomAsset), v),
    del: (k) => idb.del(thumbPersistKey(k, hasGeomAsset)).catch(() => null),
    delete: (k) => idb.del(thumbPersistKey(k, hasGeomAsset)).catch(() => null),
  },
  hasGeometry: (partId) => Boolean(cat.parts[partId]),
  // 环境贴图晚一步就绪 → 缓存里的「简单光照」版本失效。
  // 让零件库把已渲染的卡片重新请求一遍，否则首屏那几张会永久停在低质量版本。
  onEnvRefine: () => { libraryUI?.refreshThumbs?.(); },
});

const thumbnails = makeAssetAwareThumbnails(thumbnailsBase, { hasGeomAsset, peekGeomAsset, loadGeomAsset });

// 启动数据：嵌入模型 > 上次草稿 > 示例。
// IndexedDB 是异步的，而 esbuild 的 iife 目标不支持顶层 await：
// 因此先用「嵌入模型或示例」同步启动，草稿到达后再以一次正常的事务替换（与「打开文件」同一条路径）。
let startModel = window.__BRICK_MODEL__ || null;
let startDraft = null;
const requestedSample = params.get('sample') || (params.get('model') && Object.keys(SAMPLE_MODELS).find((k) => params.get('model').includes(k)));
const initialModel = startModel || (requestedSample && SAMPLE_MODELS[requestedSample]) || SAMPLE_MODELS['60239'];

const documentStore = createDocument({ cat, events, model: initialModel });
setInstanceSeq(maxInstanceSeq(initialModel));

const engine = createEngine({
  cat,
  getModel: () => documentStore.modelSnapshot(),
  getJointState: () => modelScene.jointValues(),
});
const tray = createTray({ events, initial: [] });
/**
 * 放置预览的分批调度器。
 *
 * 复用零件库那套 `afterPaint`（rAF → 宏任务），理由是它已经解决了本轮同样关心的问题：
 * 两批之间**必然经过一次真实绘制**，且 `cancelAll()` 能精确清空所有排队句柄。
 * 不新造一套 setTimeout 链——那正是审计点名的「用看起来像让出的方式假装让出」。
 */
const placementScheduler = createScheduler({ origin: 'placement' });
const placement = createPlacementMachine({ events, engine, tray, document: documentStore, scheduler: placementScheduler });
const usageCounts = {};
/**
 * 「最近使用」的零件 id 顺序（新→旧、去重、有上限）。
 *
 * 之前 `usageCounts` 从来没人写过，`favorites` 有真实存储而 usage 没有：
 * 于是零件库分类条上的「最近使用」恒为 0、点进去必空态（死入口），
 * 「常用」排序也永远退化成「起手包优先」。
 * 现在由 `notePartUse()` 在**真正取件之后**写入，是唯一写入点。
 */
const RECENT_LIMIT = 24;
const recentPartIds = [];
function notePartUse(partId) {
  const id = partId === null || partId === undefined ? '' : String(partId);
  if (!id) return;
  usageCounts[id] = (Number(usageCounts[id]) || 0) + 1;
  const i = recentPartIds.indexOf(id);
  if (i >= 0) recentPartIds.splice(i, 1);
  recentPartIds.unshift(id);
  if (recentPartIds.length > RECENT_LIMIT) recentPartIds.length = RECENT_LIMIT;
}
/** 待选条只给 key（`partId@color` 之类），这里换回 partId 再计数。 */
function notePartUseByKey(key) {
  if (!key) return;
  const it = (tray.list ? tray.list() : []).find((x) => x.key === key);
  if (it) notePartUse(it.partId);
}

perfMark('modelScene+stores');
const catalogIndex = createCatalogIndex({
  cat,
  usage: () => usageCounts,
  favorites: () => readFavoritesSet(),
  /**
   * 「可添加」的两半判据之一：这件有没有**真实几何路径**
   * （内嵌烘焙 / 精选包 / 按件资产清单 catalog/geom/index.json）。
   *
   * 注入而不是让索引自己去猜：几何来源的唯一权威是 display-geometry（它知道包解到哪一步、
   * 按件清单有没有接管）。另一半点「有没有接口」由 catalog-index 自己按
   * window.__EDITABLE_PARTS__（构建期内联的权威清单）或逐件 partConnectors 现算。
   */
  hasGeometry: (partId) => hasRealGeometry(partId, LDRAW),
  editableParts: typeof window !== 'undefined' ? window.__EDITABLE_PARTS__ : null,
  showAll: false,
});

perfMark('catalogIndex');

// ══════════════════════════════════════ 场景适配器
const sceneAdapter = createSceneAdapter({
  scene, root, camera, controls,
  getModel: () => documentStore.modelSnapshot(),
  getPartObject: (id) => modelScene.objOf(id),
  geometryFor: (partId, color = 16, pose = undefined) => {
    try { return modelScene.geometryOf(partId, color, pose); } catch { return null; }
  },
  materialFor: (code) => mats(code),
  colorOf,
  requestRender,
  canReduceMotion: reduceMotion,
});
// 移动预览的显示实现来自 modelScene（场景适配器只做转发，不自己算几何）
sceneAdapter.bindMovePreview((ids, offset) => {
  if (!ids || !ids.length) { modelScene.setMovePreview(null, [0, 0, 0]); return { ok: true }; }
  modelScene.setMovePreview(ids, offset);
  return { ok: true };
});

// ══════════════════════════════════════ DOM 引用
const els = {
  name: $('#model-name'),
  saveState: $('#save-state'),
  stage: $('#stage'),
  viewport: $('#viewport'),
  displayStage: $('#display-stage'),
  badge: $('#stage-badge'),
  marquee: $('#marquee'),
  libraryRoot: $('#library-root'),
};

let libraryUI = null;
let assemblyUI = null;

// ══════════════════════════════════════ 零件库（延迟初始化）
/**
 * 零件库与待选条的初始化分两档：
 *
 *   · **待选条**是首屏的一部分（用户在开屏第一秒就该看到它），必须**立即**建 ——
 *     它只是几十个 DOM 节点，成本可忽略；
 *   · **弹窗**是几百张卡 + 索引，属于重活，推迟到真正空闲（且用户一有交互就让路，
 *     见下面的 schedulePrewarm）。
 *
 * 曾经把两者都推迟：用户滚到展示区再回来时待选区是空的（实测 5 个尺寸里
 * `.wb-tray-empty` 宽高 0），等于把首屏功能藏了起来。那不是性能优化，是缺功能。
 */
let trayReady = false;
function ensureTrayBar() {
  if (trayReady) return libraryUI;
  trayReady = true;
  buildLibrary();
  return libraryUI;
}

function ensureLibrary() {
  if (libraryUI) return libraryUI;
  trayReady = true;
  return buildLibrary();
}

const STARTER_PACK = [
  { partId: '3001', color: 4 },
  { partId: '3003', color: 14 },
  { partId: '3004', color: 1 },
  { partId: '3010', color: 15 },
  { partId: '3020', color: 71 },
  { partId: '3023', color: 0 },
];

function ensureEditableSceneState() {
  let changed = false;
  if (modelScene.S.explode.target > 1e-4) {
    resetExplodeToZero({ targetBarMode: 'step' });
    notify('已自动收起爆炸视图以便搭建');
    changed = true;
  }
  if (modelScene.S.steps.length > 1 && modelScene.S.stepIdx < modelScene.S.steps.length - 1) {
    goStep(modelScene.S.steps.length - 1, false);
    if (!changed) notify('已切回完整模型以便搭建');
    changed = true;
  }
  return changed;
}

function loadStarterBricksToTray() {
  ensureTrayBar();
  let added = 0;
  for (const item of STARTER_PACK) {
    if (!catalogIndex.getDetail?.(item.partId)) continue;
    tray.add({ partId: item.partId, color: item.color, count: 1 });
    added += 1;
  }
  if (added > 0) {
    notify(`已装入 ${added} 种常用基础砖到待选区`);
  }
  return added;
}

function buildLibrary() {
  if (libraryUI) return libraryUI;
  const trayRoot = $('#traybar-region');
  libraryUI = createLibraryUI({
    mount: { libraryRoot: els.libraryRoot, trayRoot, settingsRoot: $('#ui-layer') },
    events, catalogIndex, tray, thumbnails,
    colors: cat.colors,
    detailMount: createDetailMount(),
    // 详情里的「简化外形」标注：判据是渲染层实际输出，不是猜测。
    // 第二个返回值（geometryStatus 的 degraded）说明具体缺了哪一部分，
    // 详情可以把它显示在「简化外形」旁边——例如支架缺 vH/dir 时只画了基板。
    // 详情/库卡的形状状态：走统一显示几何入口（内嵌烘焙 → 精选真实包 → 参数化兜底）。
    // `simplified` 现在的含义是「当前显示的不是官方 .dat 网格」，`degraded` 说明为什么；
    // 额外带 `source`（embedded/pack/param）与 `real`，供 UI 区分「真实网格」与「近似外形」。
    isSimplified: (partId) => !displayGeometryStatus(partId, LDRAW).real,
    geometryStatus: (partId) => {
      const s = displayGeometryStatus(partId, LDRAW);
      return {
        simplified: !s.real,
        degraded: s.real ? '' : (s.degraded || s.why || '真实几何缺失'),
        real: s.real,
        source: s.source,
      };
    },
    onOpenTraySettings: () => closeOtherWorkbenchPopovers('traySet'),
    onLoadStarterPack: () => loadStarterBricksToTray(),
    // 「最近使用」与「常用」排序的数据源（见 notePartUse 的注释）。
    recent: () => recentPartIds.slice(),
    onAdd: (payload) => { if (!payload?.error) notePartUse(payload?.partId); },
    onQuickBuild: ({ key }) => {
      if (booting()) return { ok: false, detail: '模型正在载入，完成后再取件' };
      ensureEditableSceneState();
      const res = placement.take({ key });
      if (!res.ok) notify(res.detail || messageOf(res.reason === 'exhausted' ? ERROR_CODES.inventoryEmpty : ERROR_CODES.noCandidate), true);
      else notePartUseByKey(key);
      return res;
    },
    onTake: ({ key }) => {
      if (booting()) return { ok: false, detail: '模型正在载入，完成后再取件' };
      ensureEditableSceneState();
      const res = placement.take({ key });
      if (!res.ok) notify(res.detail || messageOf(res.reason === 'exhausted' ? ERROR_CODES.inventoryEmpty : ERROR_CODES.noCandidate), true);
      else notePartUseByKey(key);
      return res;
    },
  });
  /**
   * 把待选条的**实测高度与底边**写进 `--tray-h` / `--tray-bottom`。
   *
   * 为什么必须实测：待选条高度与位置都随内容变（空态一行 / 多张卡 / 手机顶栏折两行），
   * 而 `.stage-meta-row`（结构入口 + 模式指示）、`#tree`、`#props`、`.scroll-grip` 都靠它定位。
   * 旧实现只在 CSS 里写了高度默认值 104px，**没有任何代码去写它、更没写底边**：
   * 实测 390×844 待选条占 y=120..172、结构按钮却在 y=124 → elementFromPoint 命中
   * `.wb-tray-*`，按钮被待选条盖住点不到（用户截图「结构」与「搭建模式」重叠就是这个）。
   *
   * 两个变量分工：`--tray-h` 给「按高度往下排」的规则用；`--tray-bottom` 给
   * 「紧接在待选条下方」的规则用（后者不依赖顶栏高度，顶栏折行也不会算错）。
   */
  const syncTrayH = () => {
    const r = trayRoot.getBoundingClientRect();
    const h = Math.round(r.height || 0);
    if (h > 0) {
      document.documentElement.style.setProperty('--tray-h', `${h}px`);
      document.documentElement.style.setProperty('--tray-bottom', `${Math.round(r.bottom)}px`);
    }
  };
  syncTrayH();
  if (typeof ResizeObserver === 'function') {
    try { new ResizeObserver(syncTrayH).observe(trayRoot); } catch { /* 老浏览器 */ }
  }
  addEventListener('resize', syncTrayH, { passive: true });
  events.on(WORKBENCH_EVENTS.documentChanged, syncTrayH);

  /**
   * 把顶栏**实测高度**写进 `--topbar-h`，供"顶栏变高时整体下移"的规则消费。
   *
   * 为什么不能只在 CSS 里按断点写死：顶栏高度取决于内容换行（768–999px 会折成两行、
   * 手机折两行、桌面一行），写死任何一个数都会在另一档错位。实测证据：
   *   768/860/900 宽时 `#topbar` 的 scrollHeight 83px、clientHeight 46px —— 内容溢出
   *   顶栏 37px，而 `#traybar-region` 仍按 `top:76px` 摆放，于是被顶栏压住 7px 以上。
   *
   * 由 JS 写实测值后，CSS 只需 `top:calc(var(--topbar-bottom,76px) + 12px)`，
   * 不再需要对每个断点猜一遍顶栏高。ResizeObserver 观察的是元素盒，折行会触发。
   */
  const topbarEl = document.getElementById('topbar');
  const syncTopbarH = () => {
    if (!topbarEl) return;
    const r = topbarEl.getBoundingClientRect();
    if (!(r.height > 0)) return;
    document.documentElement.style.setProperty('--topbar-h', `${Math.round(r.height)}px`);
    document.documentElement.style.setProperty('--topbar-bottom', `${Math.round(r.bottom)}px`);
  };
  syncTopbarH();
  if (topbarEl && typeof ResizeObserver === 'function') {
    try { new ResizeObserver(syncTopbarH).observe(topbarEl); } catch { /* 老浏览器 */ }
  }

  addEventListener('resize', syncTopbarH, { passive: true });
  /*
   * 这里**不是**顶栏测量的唯一入口：`ensureLibrary()` 只在第一次开库时跑，
   * 而 768–999px 的顶栏在**首屏**就已经折成两行了。若只在这里测，
   * 首帧的 `--topbar-bottom` 还不存在，CSS 退回 76px → 待选条被顶栏压住，
   * 直到用户点开零件库才自己修正（"打开库之后布局才正常"）。
   * 所以启动流程里也调用一次（见文件末尾的 boot 段），两条路径幂等。
   */
  installLibraryGeometryWiring(libraryUI);
  return libraryUI;
}

/**
 * 详情预览适配器（用户反馈第 3 项：「零件库预览旋转卡顿」）。
 *
 * 三条硬规则（每条都对应一个已复现的卡顿来源）：
 *   1. **每个详情会话一个常驻 renderer**，切换零件只换 mesh 不重建上下文。
 *      旧实现每次 open 都 new WebGLRenderer（约 20–60ms 同步 + 上下文紧张时更久）。
 *   2. **拖动只累计角度**（orbitBy/zoomBy 只写目标值），由单一 rAF 每帧**至多渲染一次**。
 *      旧实现每个 pointermove 都 place()+render()；高回报率鼠标一帧能派发 3–8 个事件，
 *      等于一帧渲染 3–8 次（实测 p95 帧间隔 81ms、单帧最长 176ms）。
 *   3. **隐藏就停**：setVisible(false) 取消 rAF 且不再绘制；不在后台白烧 GPU。
 *
 * 契约（子代理 B 的 library-detail.js 依赖）：
 *   { setPart, setColor, resetView, setAutoRotate, orbitBy, zoomBy, setVisible,
 *     reusable: true, dispose }
 */
const createDetailMount = createDetailMountFactory({
  scene,
  V3,
  modelScene,
  getThumbnails: () => thumbnails,
});

// ══════════════════════════════════════ 视图与相机
const camAnim = { t: 1 };
// _corner declared at top

function fitDistance(dir, target, box, { maxX = 0.84, maxY = 0.84 } = {}) {
  const cam = camera.clone();
  let d = Math.max(4, box.getSize(new V3()).length() * 1.6);
  for (let it = 0; it < 7; it++) {
    cam.position.copy(dir).multiplyScalar(d).add(target);
    cam.lookAt(target);
    cam.updateMatrixWorld();
    cam.updateProjectionMatrix();
    let m = 0;
    for (let i = 0; i < 8; i++) {
      _corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(cam);
      m = Math.max(m, Math.abs(_corner.x) / maxX, Math.abs(_corner.y) / maxY);
    }
    d *= 0.35 + 0.65 * m;
  }
  return d;
}

function getDisplayUsableRect() {
  if (typeof document === 'undefined' || !els.displayStage) return null;
  const sr = els.displayStage.getBoundingClientRect();
  if (!sr || sr.width <= 0 || sr.height <= 0) return null;
  let bottom = sr.bottom;
  const sb = $('#stepbar');
  if (sb && getComputedStyle(sb).visibility !== 'hidden' && getComputedStyle(sb).display !== 'none') {
    const sbr = sb.getBoundingClientRect();
    if (sbr.height > 0 && sbr.top > sr.top + 120 && sbr.top < bottom) {
      bottom = sbr.top - 12;
    }
  }
  return { x: sr.left, y: sr.top, w: sr.width, h: Math.max(120, bottom - sr.top) };
}

let activeViewRoll = 0;
function setView(az, el, zoom = 1, animate = false, roll = 0) {
  const fit = modelScene.contextFit();
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  const dir = new V3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
  let maxX = 0.84;
  let maxY = 0.84;
  let target = fit.target.clone();
  const inDisplay3d = !SHOT && !isOrtho && typeof document !== 'undefined'
    && document.body.dataset.view === 'display' && display.mode === '3d';
  const rect = inDisplay3d ? getDisplayUsableRect() : null;
  const vw = (typeof window !== 'undefined' && window.innerWidth) || 1;
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 1;
  if (rect) {
    maxX = Math.max(0.28, Math.min(0.84, 0.78 * (rect.w / vw)));
    maxY = Math.max(0.28, Math.min(0.84, 0.78 * (rect.h / vh)));
  }
  const dist = fitDistance(dir, fit.target, fit.box, { maxX, maxY }) * zoom;
  if (rect && camera.isPerspectiveCamera) {
    const worldUp = Math.abs(dir.y) > 0.98 ? new V3(0, 0, -1) : new V3(0, 1, 0);
    const camRight = new V3().crossVectors(worldUp, dir).normalize();
    const camUp = new V3().crossVectors(dir, camRight).normalize();
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const px = cx - vw / 2;
    const py = cy - vh / 2;
    const fov = (camera.fov * Math.PI) / 180;
    const worldPerPx = (2 * dist * Math.tan(fov / 2)) / Math.max(1, vh);
    target.addScaledVector(camRight, -px * worldPerPx).addScaledVector(camUp, py * worldPerPx);
  }
  const pos = dir.clone().multiplyScalar(dist).add(target);
  activeViewRoll = Number.isFinite(roll) ? roll : 0;
  requestRender();
  if (!animate || reduceMotion()) {
    camera.position.copy(pos); controls.target.copy(target); controls.update();
    if (Math.abs(activeViewRoll) > 1e-4) { camera.rotateZ((activeViewRoll * Math.PI) / 180); camera.updateMatrixWorld(); }
    camAnim.t = 1; return;
  }
  Object.assign(camAnim, { t: 0, p0: camera.position.clone(), t0: controls.target.clone(), p1: pos, t1: target });
}
function fitCurrent() {
  const dir = camera.position.clone().sub(controls.target).normalize();
  setView((Math.atan2(dir.x, dir.z) * 180) / Math.PI, (Math.asin(dir.y) * 180) / Math.PI, 1, true);
}
const userMoved = { v: false };
controls.addEventListener('start', () => {
  userMoved.v = true;
  activeViewRoll = 0;
  camAnim.t = 1;
  markDisplayActivity();
  if (showcaseMotion?.getState?.().running) { showcaseMotion.interrupt(); syncMotionBtn(); }
  /**
   * 用户在**展示态**主动动了视角：标记为「不要恢复旧机位」。
   * 这样「返回搭建」不会把他刚调好的角度突然拉回去（规范 §7）。
   * 只在进度过半后才算数——过渡途中相机由程序驱动，不该被算成用户操作。
   */
  try { cameraComposition?.markUserAdjusted(); } catch { /* 构图模块未就绪 */ }
});
controls.addEventListener('change', requestRender);
function refit() { if (userMoved.v) fitCurrent(); else setView(...VIEW, 1, true); }

/**
 * 主画布的绘制缓冲尺寸。
 *
 * 只在**舞台尺寸真的变了**时才 `renderer.setSize`（改 canvas.width 会重置整个绘制缓冲）。
 * 滚动过渡期间舞台容器由外层 transform 缩放，因此这里必须用**未被过渡改写的舞台矩形**，
 * 不读 #viewport——过渡中它是插值出来的 fixed 矩形，跟着它走就等于逐像素重分配 GPU 缓冲。
 *
 * 过渡期间也**不切像素比**：setPixelRatio 内部同样会重建绘制缓冲，
 * 一次过渡里切两次会让起止各掉一帧（实测：0.5s 内两次 100ms 级空档伴随合成停顿）。
 * 缓冲大小由「舞台布局尺寸 × 固定 DPR」决定，过渡只做 GPU 侧 transform 缩放，
 * 缩放带来的清晰度变化由 1.0→0.68 的实际视觉幅度决定，不靠重建缓冲换。
 * 想要过渡期更低分辨率，应在**进入前**一次性设定并在退出后一次性恢复；
 * 这里选择「一次都不切」，把重建次数降为 0。
 */
const drawSize = { w: 0, h: 0 };
let inTransition = false;

function stageSize() {
  // 过渡期间沿用进入前的尺寸快照（stageEl 本身不会被过渡模块改动，读数仍是稳定的）
  const r = els.stage.getBoundingClientRect();
  return { w: Math.round(r.width), h: Math.round(r.height) };
}

function resizeCanvas({ force = false } = {}) {
  const { w, h } = stageSize();
  if (!w || !h) return false;
  if (!force && w === drawSize.w && h === drawSize.h) return false;
  drawSize.w = w; drawSize.h = h;
  renderer.setSize(w, h, false);
  camera.aspect = w / Math.max(1, h);
  camera.updateProjectionMatrix();
  requestRender();
  return true;
}

/**
 * 进入 / 退出滚动过渡：记录相位，**不动绘制缓冲**。
 *
 * 回调时点只有三种（见 scroll-transition.js 的接口契约）：
 *   onResize({ entering:true, from, reason:'enter'|'refresh' })  进入 / 起点尺寸变化
 *   onResize(null)                                              已回到常规布局
 * 过渡期间布局尺寸恒定（外层用 transform 缩放），所以这里绝不 setSize / setPixelRatio。
 */
function onTransitionPhase(info) {
  if (info && info.entering) {
    inTransition = true;
    return;
  }
  inTransition = false;
}

/**
 * 过渡结束时按**目标容器的宽高比**重新取景。
 *
 * 为什么要这一步：过渡把同一张 canvas 从 stage 尺寸缩放到展示容器尺寸，
 * 相机 aspect 一直按 stage 算（588×832 = 0.707）；而展示容器可能是 448×686 或其他比例。
 * 只要两者比例不同，模型在终点就会超出容器——实测 768×1024 下模型投影底部 1056，
 * 超出 1024 的视口。
 *
 * 这里只在**结束**时做一次 fit（不在过渡中间做，否则相机会跟着抖动），
 * 并保留用户当前观察方向。过渡期间画面被缩放，比例差异由视觉连续变换吸收，
 * 用户感知到的是"模型平滑缩到展示位"，而不是"模型被裁掉一截"。
 */
function refitForDisplayContainer() {
  /**
   * v3 全屏舞台下**禁止**这一步。
   *
   * 旧实现需要在过渡结束时按展示容器宽高比重新取景，因为那时画面是"被缩放到容器里的画布"，
   * 相机 aspect 仍按 stage 算，比例不同就会溢出容器。
   * v3 里 canvas 始终等于视口、aspect 从未变化，构图的缩放/位移**完全由相机机位承担**
   * （见 camera-composition.js）。若这里再 fit 一次，会把已经算好的展示机位覆盖掉
   * ——实测：过渡到 p=0.75 时距离已正确增长到 76.06，滚到底瞬间被本函数重置成 36.25，
   * 模型反而变回接近搭建态的大小。
   */
  if (cameraComposition) return;
  const d = els.displayStage.getBoundingClientRect();
  if (!d.width || !d.height) return;
  const target = d.width / Math.max(1, d.height);
  /**
   * 比例变化就更新投影并重新取景；比例没变就什么都不做。
   *
   * 曾试着把阈值从 0.01 收紧到 1e-6、并在"比例没变"时也调 `fitCurrent()`，
   * **引入回归**：`qa-scroll-resize` 的 resize-only V2 从 0 变成 3 ——
   * 进入展示后任何一次 resize 都会把用户已经调好的视角重置掉。
   * 所以恢复「只在比例真的变化时动相机」，把 0.01 的阈值保留：
   * 它是「视觉上比例没变」的合理门槛，而 `viewports/100%→1280x720` 那条
   * 底部越界 31px 属于**偶发单帧**（3 次复跑里出现 1 次），
   * 不是稳定缺陷，记入「待验证」而不是用一个更大的副作用去换。
   */
  if (Math.abs(camera.aspect - target) < 0.01) return;
  camera.aspect = target;
  camera.updateProjectionMatrix();
  fitCurrent();
  requestRender();
}

/**
 * 布局变化后重钉静止基座。
 *
 * 观察器注册在 scrollTransition 之前（它在下面才创建），所以用一个可替换的间接引用：
 * 直接写 scrollTransition.pinStage() 会踩 const 的暂时性死区。
 */
let repinStage = () => {};
new ResizeObserver(() => {
  if (inTransition) return;
  resizeCanvas();
  // 布局变了（侧栏折叠/抽屉/窗口 resize）→ 静止基座要跟着重钉，否则画布会停在旧矩形上。
  repinStage();
}).observe(els.stage);
addEventListener('resize', () => {
  // 窗口尺寸变了：冻结的起点矩形与终点必须重算，否则过渡会沿用旧尺寸把模型拉变形
  resizeCanvas({ force: !inTransition });
  scrollTransition.refreshFrom();
  scrollTransition.set(scrollTransition.progress);
});

perfMark('sceneAdapter');

// ══════════════════════════════════════ 滚动过渡
/**
 * 舞台钉扎走「稳定基座」（ISSUE-R3-01），不再靠"下一帧把容器改回 fixed"。
 *
 * 审计复现的机制：滚动发生时浏览器先把文档按新 scrollY 平移（合成线程上完成），
 * 而把 #viewport 钉成 fixed 的代码排在 rAF 里，于是必然有一帧画布还在文档流里
 * （实测 canvas top 152→-276、模型 minY 变成 -94.7px）。
 * 现在基座从一开始就是 fixed（矩形 = #stage 的屏幕矩形，scrollY=0 时与 absolute 完全重合），
 * 滚动只改 transform。这是布局机制，不是"把修正提前一帧"。
 * CLI 截图（SHOT）与 `#view=book` 直连路径不需要舞台，关掉以免和它们的静态布局打架。
 */
const STABLE_STAGE = !SHOT && params.get('view') !== 'book';
/**
 * UI v3：滚动过渡改为**相机取景驱动**（canvas 常驻全屏，不再移动容器）。
 *
 * 旧实现把 #viewport 从 absolute 改 fixed 再逐帧 translate+scale，把画布缩成
 * 810×506 的展示矩形——在旧三栏布局里正确，但 v3 要求「整个视口都是舞台、
 * 禁止局部画布硬边」，缩容器立刻露边（实测滚到底后 canvas={x:147,y:227,w:810,h:506}）。
 * 所以 v3 下 canvas 尺寸/位置恒定，缩小的对象是模型在画面中的构图（相机距离+注视点）。
 * CLI 截图（SHOT）与 #view=book 直链仍走旧路径。
 */
const CAMERA_COMPOSE = !SHOT && params.get('view') !== 'book';
const cameraComposition = CAMERA_COMPOSE ? createCameraComposition({
  camera,
  getTarget: () => controls.target,
  getBox: () => modelScene.contextFit().box,
  getDisplayRect: () => {
    const r = els.displayStage.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  },
  reduceMotion,
}) : null;
const scrollTransition = createScrollTransition({
  viewport: els.viewport,
  stageEl: els.stage,
  displayStageEl: els.displayStage,
  toolbarEls: () => [$('#wb-panel'), els.badge, $('#btn-scroll-down'), $('#axes-hint'), $('#btn-tree-m'), $('#btn-props-m')],
  controlsEls: () => [$('#panel')],
  displayBarEl: $('#display-bar'),
  reduceMotion,
  onProgress: (p) => {
    events.emit(WORKBENCH_EVENTS.scrollProgress, { progress: p });
    document.body.dataset.scroll = p > 0.02 ? 'transition' : '';
    /**
     * v3：进度驱动的是**相机**，不是容器。
     * 这里只写相机（每帧一次 lerp + lookAt），不碰任何 DOM 布局
     * → 不会触发 renderer.setSize / 重排 → 不会每像素重分配 GPU 绘制缓冲。
     */
    if (cameraComposition) {
      /**
       * 冻结起点必须在**第一次收到非零进度之前**完成。
       *
       * 由于 onProgress 回调的是"显示进度"，p 从 0 往上的第一帧就可能是 0.08，
       * 而那时相机还停在搭建机位——所以这里在 p 刚离开 0 的瞬间冻结，
       * 得到的就是真实的搭建机位（实测 52.03）。若等 p 变大再冻结，
       * 起点会被算成"已经在过渡中"的机位（35.96），缩放比例就变成 1.0，模型不缩小。
       */
      if (p > 1e-4) cameraComposition.freezeFrom();
      cameraComposition.apply(p);
      requestRender();
    }
  },
  // 只在外壳相位变化时回调（进入/退出过渡各一次），**不是每帧**。
  // 逐帧回调会让 renderer.setSize 每像素执行一次，等于每帧重建 GPU 绘制缓冲。
  onResize: (info) => onTransitionPhase(info),
  // v3 不钉容器（它本来就是 fixed 铺满视口，不需要再"钉"一次）
  stableBase: STABLE_STAGE && !CAMERA_COMPOSE,
  // v3：容器几何恒定，过渡模块只算进度/淡入淡出，绝不写 viewport 样式
  noContainerWrite: CAMERA_COMPOSE,
});
// 立刻钉一次：越早越好（此后滚动永远不会把这个元素带走）。
// stage 还没排版（尺寸为 0）时返回 false，由下面的 ResizeObserver 兜底重试。
scrollTransition.pinStage();
repinStage = () => scrollTransition.pinStage();

const track = $('#scroll-track');
let scrollRaf = 0;
/** 本轮过渡是否已经同步钉过一次固定舞台（见 onScroll 里的说明；只钉一次）。 */
let pinnedOnce = false;
/**
 * 展示模式下的进度是**粘滞**的。
 *
 * 进入展示后 #scroll-track 会折叠到 1px（否则展示区被顶到屏幕外），
 * 于是 fromScroll() 再也算不出 1 —— 若继续用实时值判定，下一次 scroll 事件就会读到
 * p≈0 并调用 leaveDisplay()，退回搭建后轨道恢复、进度又变 1、再进入……
 * 这就是模式切换的反馈循环（旧版用 display:none 隐藏轨道时同样成立）。
 * 现在一旦确认到达终点就锁定 latchDisplay，只有用户**明确上滚**（滚轮向上 / scrollY 明显减小 /
 * 点"返回搭建"）才解锁。
 */
let latchDisplay = false;
/**
 * 返回搭建途中的平滑滚动也会触发 scroll：此时绝不能再按进度把页面带回展示/图纸。
 * `suppressScrollNav` 由 backToBuild() 置位，平滑滚动结束后清掉；
 * 位置变化本身仍然写进过渡模块（set），否则返回后起点矩形会残留。
 */
function onScroll() {
  if (SHOT) return;
  if (suppressScrollNav) {
    // 只更新过渡进度，不做任何模式切换
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      scrollTransition.set(scrollTransition.fromScroll(window.scrollY, track));
    });
    return;
  }
  /**
   * 这里曾加过「过渡未 active 时先同步 `set(p)` 钉住固定舞台」的逻辑（为修
   * `scrollTo(0.6max)` 首帧脱屏）。本轮**回退**：它让模型在整个过渡里完全不动——
   *
   *   审计构建：scrollY 60→360 时 vy 152→163、模型投影 y0 474→481（随缩放微动）
   *   加了同步钉：vy 152→156、y0 恒 462（模型一动不动）
   *
   * 原因是 `set()` 会把收敛锚点重置到当前值，而后续 `schedule()` 又被同一帧的
   * `scrollRaf` 合并吞掉，于是收敛曲线永远追不上目标。
   * `qa-r2-accept` 的「滚动位置变化时模型投影同步变化」因此从 1/20 停滞变成 24/40。
   *
   * 程序化 `scrollTo` 首帧脱屏那条（`qa-scroll-resize` 的 `race/control-*`）
   * 如实保留为未修项，不再用破坏主路径的方式去换。
   */
  // 老路径（非稳定基座）需要在**滚动事件当场**钉一次：否则"文档已滚走、容器下一帧才 fixed"
  // 之间会露出一帧（审计逐帧抓到的那一帧）。稳定基座模式下这里是空操作。
  scrollTransition.pinForScroll?.();
  /**
   * v3 相机构图：在**滚动的第一帧之前**冻结搭建机位。
   *
   * 为什么必须在这里而不是 onProgress 里：onProgress 回调的是"显示进度"，
   * 首帧就可能带着已经收敛过的 p（例如 0.12）；若那时才冻结，
   * 起点会被记成"已经在过渡中"的机位（实测 dist 从 52.03 变成 35.96），
   * 于是展示态的距离系数算出 1.0，模型根本不缩小。
   * 这里在 scroll 事件当场、还没写相机时冻结，拿到的才是真实搭建机位。
   */
  if (cameraComposition && scrollTransition.progress <= 1e-4) cameraComposition.freezeFrom(true);
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    applyScrollState();
  });
}

/** onScroll 的实质内容（无 rAF 合并）。观察器与原生事件都调用这里。 */
function applyScrollState() {
  if (SHOT) return;
  /**
   * `suppressScrollNav`：返回搭建途中的平滑滚动**绝不能再按进度把页面带回展示**。
   * 旧实现只在 onScroll 的外层 rAF 分支里判这个标志，而我现在把实质内容抽到了
   * applyScrollState 并被观察器**同步**调用——如果不在这里也判一次，
   * 归零途中的一次轮询就会读到「scrollY 还很大」并立刻重新 enterDisplay
   * （实测：图纸页点「返回搭建」后 body[data-view] 永远是 display）。
   */
  if (suppressScrollNav) {
    scrollTransition.set(scrollTransition.fromScroll(window.scrollY, track));
    return;
  }
  {
    const p = scrollTransition.fromScroll(window.scrollY, track);

    // 已进入展示：只有「向上滚回过渡区」才退出。
    //
    // 顺序很关键：**先**决定模式、**再**应用进度。
    // 旧顺序是「先 set(p) 再判 latch」——用户滚回顶部时 set(0) 已经把过渡释放了
    // （fixed 矩形清掉、viewport 恢复常规布局），但 latch 分支随即 return，
    // leaveDisplay() 从未执行、body[data-view] 仍是 'display'。
    // 表现为「滚回顶部后模型变小一圈卡住」（实测 960 → 870 并保持不动），
    // 直到下一次 scroll 事件才恢复。
    /**
     * 已进入展示、用户开始上滚：**退出展示态**，但**不释放过渡**。
     *
     * 这两个动作必须分开：
     *   · 「退出展示」= body[data-view] 回 workbench（面板/工具条重新可用）；
     *   · 「释放过渡」= #viewport 从 fixed 插值矩形恢复成 stage 内的 absolute。
     *
     * 旧写法在 p<0.5 时就 set(0) 释放：此时用户还停在文档 811px 处，
     * 而 stage 在文档里位于 y=152，于是模型瞬间跳到视口外 y=-659（投影位移 849px）。
     * 用户看到的是"往回滚时模型突然消失再出现"。
     *
     * 现在：latch 只负责模式切换；过渡继续按进度插值回去，直到**真正回到顶部**
     * （p 收敛到 0）由 tick() 自己 release()——那时 stage 正好在屏幕原位，释放无位移。
     */
    if (latchDisplay && p < 0.5) {
      latchDisplay = false;
      if (document.body.dataset.view === 'display') leaveDisplay();
      return;
    }

    if (p > 0.001 && placement.getState() === PLACEMENT_STATES.placingPreview) {
      // 滚动不提交改动：先取消预览、保留待选项并短提示
      placement.cancel({ silent: true });
      notify('已取消临时放置');
    }
    scrollTransition.set(p);
    if (p >= 0.995) {
      if (document.body.dataset.view !== 'display') enterDisplay();
      latchDisplay = true;
      return;
    }
    // 反向：接近顶部时把 aspect 恢复成 stage 的比例（否则回搭建后模型被压扁/裁切）
    if (p <= 0.02) {
      // 回到顶部 = 这一轮过渡结束，下次滚动允许重新同步钉一次
      pinnedOnce = false;
      const s2 = els.stage.getBoundingClientRect();
      if (s2.width && s2.height && Math.abs(camera.aspect - s2.width / s2.height) > 0.01) {
        camera.aspect = s2.width / s2.height;
        camera.updateProjectionMatrix();
        requestRender();
      }
    }
    if (document.body.dataset.view === 'display' && p < 0.5) leaveDisplay();
  }
}
addEventListener('scroll', onScroll, { passive: true });
/**
 * 滚动位置也可能被**程序**改变（`scrollTo(0)`、浏览器恢复、锚点跳转），
 * 而 Chrome 在某些布局变化后不会为这种变化派发 scroll 事件。
 * 实测（reduced-motion，1440×900）：`window.scrollTo(0, 1300)` 后 `scrollTo(0, 0)`，
 * scroll 监听只收到 **1** 次事件，`#viewport` 永远停在 fixed 的 870px 宽——
 * 用户看到"滚回顶部后模型小一圈卡住"，必须再滚一下才恢复。
 *
 * 兜底：每帧比对 scrollY，变了就当作一次滚动处理。成本是一个整数比较，
 * 而且**仅在与上次值不同时**才进入 onScroll（不会重复应用）。
 */
let lastKnownScrollY = window.scrollY;

/**
 * 回到「进度 0」时**立即**释放过渡，不等 rAF。
 *
 * 软件渲染下一帧可能要 100ms+，等 rAF 意味着用户滚回顶部后模型会卡在缩小状态一段时间
 * （实测 1440×900 + SwiftShader：t+100ms 仍是 870px，t+1300ms 才回到 960px）。
 * 释放本身只是清几个 inline style（几个微秒），没有理由排队。
 */
function releaseIfAtTop() {
  if (window.scrollY > 1) return false;
  if (!scrollTransition.active && !latchDisplay) return false;
  latchDisplay = false;
  if (document.body.dataset.view === 'display') leaveDisplay();
  scrollTransition.set(0);
  return true;
}

/**
 * 滚动位置的兜底观测：**同步**用 microtask 轮询，不依赖 rAF 帧率。
 *
 * 为什么不用 rAF：软件渲染下一帧 100ms+，而「滚回顶部要把过渡释放掉」这件事
 * 必须立刻发生，否则用户看到模型卡在缩小状态。queueMicrotask 在同一个任务后立刻执行，
 * 一分钟几百次整数比较的成本可以忽略；只有 scrollY 真的变了才做事。
 */
function watchScrollY() {
  const y = window.scrollY;
  // 「位置变了」**或** 「位置没变但模式与进度不一致」都要重跑一次判定。
  //
  // 只比 scrollY 是不够的：`enterDisplay()` 会把 body[data-view] 改掉，
  // 而 #footer 的显隐会改变文档总高（实测 2910 ↔ 2971，maxScroll 1830 ↔ 1891）。
  // 于是「刚才已经到底」这个事实在切换后需要**按新分母重新确认**；
  // 否则一旦那一次 onScroll 发生在切换之前，就会停在 view=workbench 而 scrollY 已是最大值
  // （qa-display-reachable 的「窗口放大后滚到终点」三次里挂一次）。
  /**
   * 不一致判据：位置已经在底部区间（按**当前**分母算 p ≥ 0.99）但还没进入展示。
   * 用 p 而不是 `y >= max-2`：切换视图会改文档总高，用绝对像素差会在边界抖动；
   * 用归一化进度可以直接和 onScroll 里的判定同口径。
   */
  const maxNow = Math.max(1, document.documentElement.scrollHeight - innerHeight);
  const desync = y >= 1 && !latchDisplay && y / maxNow >= 0.99
    && document.body.dataset.view !== 'display';
  if (y !== lastKnownScrollY || desync) {
    lastKnownScrollY = y;
    /**
     * 直接同步执行，不走 onScroll 的 rAF 合并。
     *
     * onScroll 里 `if (scrollRaf) return;` 会丢掉「已有一帧在排队」时的调用——
     * 而那一帧排的可能是**位置变化之前**的快照。观察器本来就是去重的（lastKnownScrollY），
     * 再套一层 rAF 合并只会让补偿时不时被吞掉（实测 5 次里有 4 次停在 workbench）。
     */
    applyScrollState();
    return;
  }
  // 同值补位：顶部释放（过渡还活着就放掉）
  if (y <= 1 && scrollTransition.active) releaseIfAtTop();
}
/**
 * 用 **setInterval** 而不是 rAF 轮询：主渲染循环占着 rAF（软件渲染下一帧 100ms+），
 * 挂在 rAF 上的补偿会被拖到下一帧才跑，用户看到的就是「滚回顶部后卡住一会儿」。
 * 定时器每 80ms 读一个整数并比较，开销可以忽略；只有在状态真的不一致时才写样式。
 */
/**
 * 兜底观察同时挂在两个节奏上：
 *   · `setInterval(60)`：主渲染循环占着 rAF 时仍然会跑（软件渲染下一帧可达数百毫秒，
 *     只挂 rAF 会漏掉程序化滚动）；
 *   · `requestAnimationFrame`：正常帧率下更及时（60Hz 时 16ms 一次）。
 * 两者都只是「读一个整数并比较」，重复调用由 `lastKnownScrollY` 去重。
 */
setInterval(watchScrollY, 60);
requestAnimationFrame(function tickScroll() { watchScrollY(); requestAnimationFrame(tickScroll); });
// 原生 scroll 事件里也立即释放（不等下一帧）；程序化滚动不派发事件时由上面的定时器兜底。
addEventListener('scroll', () => {
  lastKnownScrollY = window.scrollY;
  if (window.scrollY <= 1) releaseIfAtTop();
  else onScroll();
}, { passive: true });

function enterDisplay() {
  // 进入展示永远落在 3D 视图（图纸由用户显式点选，不由滚动触发）
  document.body.dataset.view = 'display';
  nav.state = NAV.display3d;
  syncViewVisualMode(true);
  restoreMainCanvas();
  // 展示区没有「打开零件库」的落点，空态提示跟进去会误导
  syncStageEmpty();
  // 展示容器与 stage 的宽高比通常不同（右侧有面板）：按展示容器重新取景一次，
  // 否则模型在终点会超出容器（实测 768×1024 底部溢出 32px）。
  requestAnimationFrame(() => refitForDisplayContainer());
  requestRender();
  /**
   * 进入展示后必须**再确认一次进度**。
   *
   * `body[data-view=workbench]` 会隐藏 #footer，于是文档总高在进入展示的一瞬间变了：
   * `maxScroll` 从 1891 变成 1830（或反过来）。如果用户在「高度变化前的最后一刻」滚到底，
   * `p = scrollY / maxScroll` 会因为分母变化而落在 0.995 以下——实测缩放窗口后有 2/4 次
   * 停在 `view=workbench, p=1.0000`（分母已经变化，但那一帧判定用的是旧分母）。
   *
   * 这里用一个微任务补一次：切完视图后按**新的** maxScroll 重新算 p，
   * 如果确实到底就把 latch 补上。它只做一次、且条件严格（scrollY 仍在最大值附近），
   * 不会造成"滚动被打回展示"的反馈循环。
   */
  queueMicrotask(() => {
    const max = Math.max(1, document.documentElement.scrollHeight - innerHeight);
    if (window.scrollY < max - 2) return;
    latchDisplay = true;
  });
}
function leaveDisplay() {
  document.body.dataset.view = 'workbench';
  nav.state = NAV.build;
  latchDisplay = false;
  syncViewVisualMode(false);
  // 离开展示区时若停在图纸视图，必须把主视图复位——否则回到搭建后画布仍是隐藏的
  if (display.mode === 'book') setDisplayMode('3d');
  /**
   * 注意：这里**不能**无条件 restoreMainCanvas()。
   *
   * 用户反向滚动离开展示时，过渡仍处于激活状态（`#viewport` 是 fixed 的插值矩形）。
   * restoreMainCanvas 里的 `resizeCanvas({force:true})` 会强制重算尺寸——而它读的是
   * **stage** 的矩形，与过渡的 fixed 基座无关；更要紧的是它下一帧还会再补一次 resize，
   * 把过渡已经算好的绘制缓冲对齐打乱。实测：反向滚动跨过展示↔搭建边界那一帧，
   * 模型投影从上到下跳了 801px。
   *
   * 只有真正「从隐藏状态回来」（图纸视图或 display 视图曾把画布藏起来）才需要它；
   * 过渡还活着就交给过渡自己处理，等它 release 时再恢复。
   */
  if (!scrollTransition.active) restoreMainCanvas();
  // 空态只在搭建模式下有意义，退出展示时重新按当前零件数决定显隐
  syncStageEmpty();
  requestRender();
}

// ══════════════════════════════════════ 展示区
const display = { mode: '3d', bomTab: 'all' };
const MECH_ZH = { hinge: '合页', slide: '滑动', removable: '可取下' };
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const ICON = {
  first: '<svg viewBox="0 0 24 24"><path d="M6 5v14M18 6l-8 6 8 6z"/></svg>',
  prev: '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>',
  last: '<svg viewBox="0 0 24 24"><path d="M18 5v14M6 6l8 6-8 6z"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path class="fill" d="M8 5.5v13l10.5-6.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M9 6v12M15 6v12"/></svg>',
  reset: '<svg viewBox="0 0 24 24"><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v3.7h3.7"/></svg>',
};

function paintRange(r) {
  r.style.setProperty('--pct', `${((+r.value - +r.min) / Math.max(1e-9, +r.max - +r.min)) * 100}%`);
}
document.addEventListener('input', (e) => { if (e.target.type === 'range') paintRange(e.target); });

/**
 * 展示区的模块列表（爆炸方式 = 按模块时出现）。
 *
 * 与左侧模块树（renderTree）是**两个不同用途**：这里只服务于「爆炸图按模块」的
 * 高亮/选择，点击切换 hiModule；左侧树是常驻导航，点击选中成员。
 * 两者都读同一份 modelScene.S.plan.mods，不各自推导模块结构。
 */
function renderModules() {
  const box = $('#mods');
  const barMode = $('#stepbar')?.dataset.barMode || 'step';
  const show = barMode === 'explode' && modelScene.S.emode === 'module' && modelScene.S.hasModules;
  $('#mods-wrap').hidden = !show;
  if (!show) return;
  box.innerHTML = modelScene.moduleTree().map(({ id, d, m, n }) => `<li><button class="mod" data-mod="${esc(id)}" aria-pressed="${modelScene.S.hiModule === id}" style="--d:${d}">
    <span class="mod-name">${d ? '<span class="branch" aria-hidden="true"></span>' : ''}${esc(m.label || id)}${m.subassembly ? '<span class="tag info">子组件</span>' : ''}</span><span class="sub">${n} 件</span></button></li>`).join('');
  box.querySelectorAll('[data-mod]').forEach((b) => b.addEventListener('click', () => {
    modelScene.S.hiModule = modelScene.S.hiModule === b.dataset.mod ? null : b.dataset.mod;
    modelScene.refreshLook();
    renderModules();
    requestRender();
  }));
}

function syncBomSelection() {
  const list = $('#bom');
  if (!list) return;
  const selSet = new Set(selectionIds);
  list.querySelectorAll('.bom-row[data-ids]').forEach((row) => {
    const rowIds = (row.dataset.ids || '').split(',').filter(Boolean);
    const active = rowIds.length > 0 && rowIds.every((id) => selSet.has(id)) && selSet.size === rowIds.length;
    row.classList.toggle('is-selected', active);
    row.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

/** 展示区零件清单（本步 / 全部，带 3D 零件缩略图）。 */
let bomRenderToken = 0;
let bomObserver = null;
function loadBomThumb(row, token) {
  if (SHOT || !row || row.dataset.bomLoaded === '1') return;
  const partId = row.dataset.part;
  const color = Number(row.dataset.color);
  const img = row.querySelector('.bom-thumb-img');
  if (!partId || !img || typeof thumbnails?.get !== 'function') return;
  row.dataset.bomLoaded = '1';
  thumbnails.get(partId, { color: Number.isFinite(color) ? color : 16 }).then((res) => {
    if (token !== bomRenderToken || !row.isConnected || !res?.url || res.placeholder) return;
    img.src = res.url;
    img.classList.add('is-loaded');
  }).catch(() => {});
}
function renderBom() {
  const st = modelScene.S.steps[modelScene.S.stepIdx] || { parts: [], attach: null };
  const tab = display.bomTab;
  const ids = new Set(st.parts);
  const m = documentStore.modelSnapshot();
  const rows = modelScene.bomOf(m, (p) => cat.parts[p.part] && (tab === 'all' || ids.has(p.id)));
  const total = rows.reduce((a, r) => a + r.qty, 0);
  const attach = tab === 'step' && st.attach ? modelScene.S.plan.subs.get(st.attach) : null;
  const bomEl = $('#bom');
  $('#bom-count').textContent = attach ? '1 个子组件' : `${total} 件 · ${rows.length} 种`;
  const token = ++bomRenderToken;
  if (bomObserver) { bomObserver.disconnect(); bomObserver = null; }
  bomEl.innerHTML = attach
    ? `<li class="bom-row" role="button" tabindex="0" aria-pressed="false" data-ids="${esc((attach.parts || []).join(','))}"><span class="sw sub-sw" aria-hidden="true"></span><span class="bom-name"><span>子组件 · ${esc(attach.label)}</span><span class="sub">${attach.parts.length} 个零件，整体装到主体上</span></span><span class="qty">×1</span></li>`
    : rows.map((r) => {
        // 名称与「简化外形」标牌走 identity.js 的唯一来源（审计 ISSUE-R3-02）。
        const nm = partDisplayName(r.def, r.part);
        const shape = shapeBadgeHtml(shapeStatus(r.part, { geometryStatus }));
        const matchIds = (m.parts || [])
          .filter((p) => (tab === 'all' || ids.has(p.id)) && p.part === r.part && p.color === r.color)
          .map((p) => p.id);
        const syncHit = !SHOT ? thumbnails?.getSync?.(r.part, { color: r.color }) : null;
        const hasUrl = Boolean(syncHit?.url && !syncHit.placeholder);
        const colHex = colorOf(r.color).hex;
        const thumbHtml = `<span class="bom-thumb" style="--c:${colHex}">`
          + `<img class="bom-thumb-img${hasUrl ? ' is-loaded' : ''}"${hasUrl ? ` src="${esc(syncHit.url)}"` : ''} alt="${esc(nm.primary)}" loading="lazy" decoding="async">`
          + `<span class="bom-sw-dot" aria-hidden="true"></span></span>`;
        return `<li class="bom-row" role="button" tabindex="0" aria-pressed="false" data-bom-loaded="${hasUrl ? '1' : '0'}" data-part="${esc(r.part)}" data-color="${esc(String(r.color))}" data-ids="${esc(matchIds.join(','))}">${thumbHtml}`
          + `<span class="bom-name"><span>${esc(nm.primary)}${shape}</span>`
          + `<span class="sub">${esc(r.part)} · ${esc(colorOf(r.color).zh)}</span></span>`
          + `<span class="qty">×${r.qty}</span></li>`;
      }).join('')
      || '<li class="empty">这一步没有零件</li>';
  if (!SHOT && !attach) {
    const allRows = Array.from(bomEl.querySelectorAll('.bom-row[data-part]'));
    allRows.slice(0, 12).forEach((row) => loadBomThumb(row, token));
    if (allRows.length > 12 && typeof IntersectionObserver === 'function') {
      bomObserver = new IntersectionObserver((entries) => {
        for (const ent of entries) {
          if (!ent.isIntersecting) continue;
          loadBomThumb(ent.target, token);
          bomObserver?.unobserve(ent.target);
        }
      }, { root: $('#panel') || null, rootMargin: '160px 0px' });
      allRows.slice(12).forEach((row) => {
        if (row.dataset.bomLoaded !== '1') bomObserver.observe(row);
      });
    } else {
      allRows.slice(12).forEach((row) => loadBomThumb(row, token));
    }
  }
  syncBomSelection();
  document.querySelectorAll('[data-bomtab]').forEach((b) => b.setAttribute('aria-selected', b.dataset.bomtab === tab));
}
function activateBomRow(row) {
  if (!row) return;
  const rowIds = (row.dataset.ids || '').split(',').filter(Boolean);
  if (!rowIds.length) return;
  const same = rowIds.length === selectionIds.length && rowIds.every((id, i) => selectionIds[i] === id);
  setSelectionIds(same ? [] : rowIds);
}
$('#bom')?.addEventListener('click', (e) => activateBomRow(e.target.closest('.bom-row[data-ids]')));
$('#bom')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const row = e.target.closest('.bom-row[data-ids]');
  if (!row) return;
  e.preventDefault();
  activateBomRow(row);
});

/** 步骤控件文案（第 N/M 步、标题、子组件徽标、滑块位置）。 */
function updateStepUI() {
  const steps = modelScene.S.steps;
  const i = modelScene.S.stepIdx;
  const st = steps[i] || { parts: [] };
  const badge = $('#step-badge');
  $('#step-num').textContent = `第 ${i + 1} / ${steps.length} 步`;
  $('#step-title').textContent = formatStepSubtitle(steps, i, { emptyLastLabel: '完整模型' });
  const sub = st.sub || st.attach;
  badge.hidden = !sub;
  if (sub) badge.textContent = `${st.sub ? '子组件' : '装配'} · ${modelScene.S.plan.subs.get(sub)?.label || ''}`;
  const r = $('#step-range');
  r.max = String(steps.length - 1);
  r.value = String(i);
  paintRange(r);
}

/** 统一步骤变化同步点（手动翻步、拖动滑块、自动播放 tick 共用）。 */
function syncStepChanged() {
  markDisplayActivity();
  if (modelScene.S.stepIdx !== modelScene.S.steps.length - 1 && showcaseMotion?.getState?.().active) {
    showcaseMotion.stop({ immediate: true });
    syncMotionBtn();
  }
  const st = modelScene.S.steps[modelScene.S.stepIdx] || { parts: [] };
  updateStepUI();
  renderBom();
  const k = st.sub || 'main';
  if (k !== modelScene.S.fitKey) { modelScene.S.fitKey = k; refit(); }
  requestRender();
}

/** 跳转步骤：动画只作用于「本步新加的零件」，取景按子组件切换。 */
function goStep(i, animateNew = true) {
  const before = modelScene.S.stepIdx;
  inOuterGoStep = true;
  try {
    modelScene.goStep(i);
  } finally {
    inOuterGoStep = false;
  }
  const st = modelScene.S.steps[modelScene.S.stepIdx] || { parts: [] };
  if (animateNew) {
    for (const o of modelScene.S.objs) {
      const attaching = st.attach && o.sub === st.attach;
      const current = o.rank === modelScene.S.stepIdx || attaching;
      o.drop = current && modelScene.S.stepIdx > before ? 0 : 1;
    }
    modelScene.refreshLook();
  }
  syncStepChanged();
}

/** 步骤自动播放（到结尾自动停）。 */
function togglePlay(force) {
  const syncPlayButton = () => {
    const playing = Boolean(modelScene.S.playing);
    $('#play').innerHTML = playing ? ICON.pause : ICON.play;
    $('#play').setAttribute('aria-label', playing ? '暂停' : '播放');
  };
  const on = modelScene.togglePlay(force, () => {
    syncPlayButton();
  });
  syncPlayButton();
  if (on) syncStepChanged();
  return on;
}

function renderDisplay() {
  const m = documentStore.modelSnapshot();
  const st = modelScene.S.report?.stats || {};
  const steps = modelScene.S.steps;
  $('#step-count').textContent = `${steps.length} 步`;
  const titleEl = $('#display-title');
  if (titleEl) titleEl.textContent = documentStore.getSnapshot().name || m.meta?.name || '未命名搭建';
  $('#display-meta').textContent = `${st.parts ?? (m.parts || []).length} 件 · ${steps.length} 步${modelScene.S.mechs.length ? ` · ${modelScene.S.mechs.length} 处开合` : ''}`;

  const modBtn = $('[data-emode="module"]');
  modBtn.disabled = !modelScene.S.hasModules;
  modBtn.title = modelScene.S.hasModules ? '' : '模型里没有定义模块（零件的 module 字段）';
  if (typeof syncBottomBarMode === 'function') syncBottomBarMode();
  else document.querySelectorAll('[data-emode]').forEach((x) => x.setAttribute('aria-pressed', x.dataset.emode === modelScene.S.emode));

  const rep = modelScene.S.report, chip = $('#check-chip');
  const nE = rep.errors.length, nW = rep.warnings.length;
  chip.className = `chip ${nE ? 'risk' : nW ? 'attention' : 'positive'}`;
  chip.textContent = nE ? `${nE} 个错误` : nW ? `${nW} 个警告` : '校验通过';
  const items = [
    ...rep.errors.map((x) => ['risk', '错误', x]),
    ...rep.warnings.map((x) => ['attention', '警告', x]),
    ...rep.info.map((x) => ['info', '提示', x]),
  ];
  $('#checks').innerHTML = items.length
    ? items.map(([k, label, x], i) => `<li><button class="check" data-i="${i}"><span class="tag ${k}">${label}</span><span>${esc(x.msg)}</span></button></li>`).join('')
    : '<li class="empty">没有发现问题</li>';
  $('#checks').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    const x = items[+b.dataset.i][2];
    if (x.parts?.length) selectInScene(x.parts[0]);
  }));
  $('#conf-line').innerHTML = `<span><i class="dot positive"></i>已确认 ${st.confirmed ?? 0}</span><span><i class="dot attention"></i>推断 ${st.inferred ?? 0}</span><span><i class="dot risk"></i>存疑 ${st.uncertain ?? 0}</span>`;
  if (nE) $('#data-sec').open = true;

  $('#mech-section').hidden = !modelScene.S.mechs.length;
  $('#mechs').innerHTML = modelScene.S.mechs.map((mm, i) => {
    const curVal = Number.isFinite(mm.target) ? mm.target : (Number.isFinite(mm.cur) ? mm.cur : (Number.isFinite(mm.m.pose) ? mm.m.pose : mm.lo));
    const isOpen = Math.abs(curVal - mm.lo) > 1e-6;
    const removable = mm.m.type === 'removable';
    return `<li class="mech"><div class="mech-head"><div><div class="mech-name">${esc(mm.m.label || mm.m.id)}</div><div class="sub">${esc(MECH_ZH[mm.m.type] || mm.m.type)} · ${mm.m.parts.length} 个零件</div></div>
      <button class="btn small" data-mech="${i}" aria-pressed="${isOpen}">${removable ? (isOpen ? '装回' : '取下') : isOpen ? '关上' : '打开'}</button></div>
      ${removable ? '' : `<input type="range" class="mech-range" data-mr="${i}" min="${num(mm.lo)}" max="${num(mm.hi)}" step="1" value="${num(curVal)}" aria-label="${esc(mm.m.label || mm.m.id)} 角度">`}</li>`;
  }).join('');
  $('#mechs').querySelectorAll('[data-mech]').forEach((b) => b.addEventListener('click', () => {
    const i = +b.dataset.mech;
    const mm = modelScene.S.mechs[i];
    const curTarget = Number.isFinite(mm.target) ? mm.target : (Number.isFinite(mm.m.pose) ? mm.m.pose : mm.lo);
    const next = Math.abs(curTarget - mm.lo) > 1e-6 ? mm.lo : mm.hi;
    applyJointValue(mm.m.id, next);
    if (mm.m.type === 'removable') fitCurrent();
  }));
  $('#mechs').querySelectorAll('[data-mr]').forEach((r) => {
    paintRange(r);
    r.addEventListener('input', () => {
      const i = +r.dataset.mr;
      const mm = modelScene.S.mechs[i];
      applyJointValue(mm.m.id, +r.value);
    });
  });
  renderModules();
  renderBom();
  updateStepUI();
  assemblyUI?.setChecks({ errors: rep.errors.length, warnings: rep.warnings.length });
}

/** 展示区改关节：直接驱动模型场景并同步更新开关与滑块控件，不重构 DOM */
function applyJointValue(jointId, value) {
  modelScene.previewJoint(jointId, value);
  const i = modelScene.S.mechs.findIndex((mm) => mm.m.id === jointId);
  if (i >= 0) {
    const mm = modelScene.S.mechs[i];
    const open = Math.abs(value - mm.lo) > 1e-6;
    const b = $(`[data-mech="${i}"]`);
    if (b) {
      b.textContent = mm.m.type === 'removable' ? (open ? '装回' : '取下') : (open ? '关上' : '打开');
      b.setAttribute('aria-pressed', open);
    }
    const r = $(`[data-mr="${i}"]`);
    if (r) { r.value = value; paintRange(r); }
  }
  requestRender();
  return true;
}

/**
 * 运动请求的唯一入口（PRD §7：碰撞预测命中停在上一个可接受姿态并提示对象）。
 *
 * 预览 / 拖动 / 滑块 / 键盘 / 提交共用这一条路径，判定交给 motion-check 的
 * `admitJointRequest`（与 CLI QA 同一份实现，判据见该模块文件头）：
 *   1. **关节本身合法**：轴非零、转轴落在真实铰接上、滑动副有持续约束且成立、
 *      活动端没有被刚性扣在固定端上、父子拓扑无环无歧义。不合法时一律拒绝——
 *      「写了 axis/range」不构成有效关节（旧版只查碰撞，于是假滑轨也能动）；
 *   2. 取值夹到 range 端点并报告 clamped（PRD §7「到范围限位停止」）；
 *   3. 从**当前显示姿态**到请求值的整段路径采样碰撞；
 *   4. 滑动副在每个采样点都满足持续约束。
 *
 * 基准值取 `modelScene.jointValues()`（= 当前显示目标），不是 model.pose：
 * 连续多次未提交预览时，第二次必须从上一次预览停的地方出发，否则两次预览各算各的路径。
 * 被拒绝时显示回退到本次请求的起点并提示**真实原因**（不再一律说「被静态零件挡住」），
 * 且不写 documentStore（不写历史、不保存非法姿态、不改 mechanisms[].pose）。
 *
 * 检查口径见 src/editor/motion-check.js（离散采样 + AABB/圆柱代理，记录步长与容差，
 * 不声称连续精确）。
 */
function requestJointValue(jointId, value, { commit = false } = {}) {
  const ctx = motionContext();
  const mech = ctx.mechs.get(jointId);
  if (!mech) { notify(`模型里没有关节 ${jointId}`, true); return { ok: false, code: 'no-joint', reason: 'no-joint' }; }

  // 当前显示姿态：本关节取显示目标，其它关节也取各自显示目标（未提交预览也要算进去）
  const display = modelScene.jointValues();
  const displayBase = Number.isFinite(display[jointId]) ? display[jointId] : savedPoseOf(mech);
  const res = admitJointRequest(ctx, jointId, value, { values: display, base: displayBase });

  if (!res.ok) {
    // 停在上一个允许姿态：显示回退到本次请求的起点（滑块也回弹）
    const last = Number.isFinite(res.lastOk) ? res.lastOk : displayBase;
    modelScene.snapJoint(jointId, last);
    assemblyUI?.panels?.jointPanel?.revertTo?.(jointId, last);
    requestRender();
    const who = res.hits?.[0];
    if (res.code === 'collision' && who) {
      const target = `${who.b}（${modelScene.partLabel({ part: ctx.byId.get(who.b)?.part || '' })}）`;
      notify(`关节在 ${Number(last).toFixed(1)} 处被 ${target} 挡住，已停在上一个允许姿态`, true);
    } else {
      // 合法性/约束失败的原文直接给用户：那是「这个关节根本不该动」的依据，不是碰撞
      notify(res.reason || '这个关节不能这样动', true);
    }
    return { ok: false, code: res.code, reason: res.reason, blockedAt: res.blockedAt, lastOk: last, hits: res.hits };
  }

  const v = res.value;
  if (commit) {
    // 提交必须以**已保存姿态**为起点复核整段：滑块是先预览（改显示）后松手（提交）的，
    // 拿显示值当起点会得到「和当前值一样 → unchanged」，于是滑块改动永远不落盘、刷新即丢。
    const savedBase = savedPoseOf(mech);
    if (Math.abs(savedBase - v) > 1e-9) {
      const full = admitJointRequest(ctx, jointId, v, { values: display, base: savedBase });
      if (!full.ok) {
        modelScene.snapJoint(jointId, savedBase);
        assemblyUI?.panels?.jointPanel?.revertTo?.(jointId, savedBase);
        requestRender();
        notify(full.reason || '关节调整失败', true);
        return { ok: false, code: full.code, reason: full.reason, blockedAt: full.blockedAt, lastOk: savedBase };
      }
      // 提交前记下**当前真正画在屏幕上的姿态**（cur，不是 target）：
      // 事务落地会重建场景，重建后必须从这里继续动画。用 target 会让「中途反向下一个命令」
      // 先跳到上一个端点再往回播——正是规格禁止的「排队补播 / 先跳端点」。
      const shown = modelScene.jointDisplayValue(jointId);
      const fromDisplay = Number.isFinite(shown) ? shown : (Number.isFinite(display[jointId]) ? display[jointId] : savedBase);
      pendingKeepCur = new Map([[jointId, fromDisplay]]);
      const tx = documentStore.commitTransaction({ label: '调整关节', ops: [{ op: 'set-joint', jointId, value: v }] });
      if (!tx.ok) {
        pendingKeepCur = null;
        modelScene.snapJoint(jointId, savedBase);
        assemblyUI?.panels?.jointPanel?.revertTo?.(jointId, savedBase);
        notify(tx.errors?.[0]?.msg || '关节调整失败', true);
        return { ok: false, code: 'commit', reason: tx.errors?.[0]?.msg || '关节调整失败' };
      }
    }
    // 事务落地后 modelScene 会按新模型重建；把预览目标对齐到落盘值，避免动画从旧目标跳一下
    modelScene.previewJoint(jointId, v);
  } else {
    // 未提交预览
    modelScene.previewJoint(jointId, v);
  }
  requestRender();
  // removable（如屋顶「取下」）会把整组零件平移到模型外。
  // 展示区原本在取下/装回后调 fitCurrent()，工作台没有——实测屋顶抬起后完全飞出画面，
  // 用户看不到取下的到底是哪一块，只能对着空场景。
  // 判据用「两态是否翻转」（0=在位 / 1=移开），不是「值变了」：
  // 后者在滑块逐帧预览时会每帧重启一次相机动画。
  if (mech.type === 'removable' && (savedPoseOf(mech) >= 0.5) !== (v >= 0.5)) fitCurrent();
  const out = { ok: true, value: v, code: res.code };
  if (res.clamped) { out.clamped = true; out.requested = res.requested; }
  if (res.unchanged) out.unchanged = true;
  if (Number.isFinite(res.sampled)) { out.sampled = res.sampled; out.step = res.step; out.tol = res.tol; }
  return out;
}

/** 模型里**已保存**的关节姿态（pose > default > range[0]）；不会被未提交预览影响。 */
function savedPoseOf(mech) {
  return Number.isFinite(mech.pose) ? mech.pose : (Number.isFinite(mech.default) ? mech.default : jointRange(mech)[0]);
}

/**
 * 运动检查上下文：模型变化后重建（内部按 boxes/conn 缓存，重建成本可接受）。
 *
 * 失效判据是「模型对象身份」而不是 revision：undo/redo 会把 revision **递增**，
 * 但恢复到的是**以前用过的** revision 数值区段；只比 revision 时，
 * 「加挡块(rev 2) → 撤销(rev 3)」这样的往返会让缓存一直停在带挡块的旧模型上，
 * 于是挡块已经不在了、关节仍然被它拦住（实测：仍停在 15°、toast 还指名 guard）。
 * document 每次读写都换 model 对象身份，所以 identity 是可靠且零成本的变化信号。
 */
let _motionCtx = null;
let _motionCtxModel = null;
function motionContext() {
  const model = documentStore.modelSnapshot();
  if (_motionCtx && _motionCtxModel === model) return _motionCtx;
  _motionCtx = buildMotionContext(model, cat);
  _motionCtxModel = model;
  return _motionCtx;
}

/** 关节合法性查询（装配面板锁定说明用；与 requestJointValue 同一份判据） */
/**
 * 打开**独立**拼装图纸页（补充规范 §五）。
 *
 * 与旧实现的区别：图纸不再塞进工作台文档流，而是在新标签页里以自包含 HTML 打开。
 * 工作台保持原样（滚位、待选区、选择、颜色、关节姿态、撤销历史、未保存状态都不变），
 * 因此「返回搭建」不需要复位任何渲染状态——它只是切回原来那个标签页。
 *
 * 数据来自**点击那一刻的模型快照**（含 revision），之后改模型不会改动已打开的页面。
 */
let bookletBusy = false;
/** 生成中请求取消（由「取消生成」按钮置位；生成器下一页边界读到后停下）。 */
let cancelBookletRequest = null;
async function openBookletPage() {
  if (booting()) { notify('模型正在载入，完成后再操作', true); return { ok: false, reason: 'booting' }; }
  if (bookletBusy) { notify('图纸正在生成，请稍候'); return { ok: false, reason: 'busy' }; }
  const m = documentStore.modelSnapshot();
  if (!(m.parts || []).length) {
    notify('模型里还没有零件，先添加零件再打开图纸', true);
    return { ok: false, reason: 'empty' };
  }
  bookletBusy = true;
  const btn = $('#btn-open-book');
  const prev = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = '正在生成…'; }
  /**
   * 生成过程要逐页栅格化，实测本机 18 页需要 13~16 秒（SwiftShader）。
   * 旧实现只把按钮文字从「正在生成…」改成「正在生成 3/18…」，**没有任何取消入口**，
   * 用户在这十几秒里只能干等，也无法知道还能不能退出。补充规范 §五要求
   * 「图纸生成中可取消/返回」，所以这里给顶栏的同一个按钮挂上取消语义：
   * 生成期间再点一次即取消（`onProgress` 返回 false 会让生成器在下一页边界停下）。
   */
  if (btn) {
    btn.disabled = false;
    btn.textContent = '取消生成';
    btn.dataset.bookCancel = '1';
  }
  let cancelledByUser = false;
  cancelBookletRequest = () => { cancelledByUser = true; notify('正在取消…'); };
  notify('正在生成图纸…');
  try {
    const snap = JSON.parse(JSON.stringify(m));
    snap.meta = { ...(snap.meta || {}), name: documentStore.getSnapshot().name || snap.meta?.name };
    const rev = documentStore.getSnapshot().revision;
    const res = await buildBookletPageHtml({
      model: snap,
      revision: rev,
      workspaceUrl: location.href.split('#')[0],
      onProgress: (done, total) => {
        if (btn && !cancelledByUser) btn.textContent = `取消生成（${done}/${total}）`;
        return !cancelledByUser;
      },
    });
    if (res.cancelled) {
      if (cancelledByUser) notify('已取消生成图纸');
      return { ok: false, reason: 'cancelled' };
    }
    if (!res.pages) {
      notify('这份模型没有可生成图纸的步骤', true);
      return { ok: false, reason: 'no-steps' };
    }
    const safeName = (documentStore.getSnapshot().name || 'model').replace(/[\/:*?"<>|]/g, '_');
    const opened = openBookletWindow(res.html, { name: safeName });
    if (!opened.ok) {
      // 不吞操作：给出可点击链接 + 下载入口（浏览器拦截弹窗时用户仍有路可走）
      notify(opened.reason || '无法打开图纸页', true);
      showBookletFallback(opened);
      return opened;
    }
    notify(`图纸已在新标签页打开（${res.pages} 页，${revLabel(rev)}）`);
    return { ok: true, pages: res.pages, url: opened.url };
  } catch (err) {
    console.error(err);
    notify(`图纸生成失败：${err.message}`, true);
    return { ok: false, reason: 'error', error: err.message };
  } finally {
    bookletBusy = false;
    cancelBookletRequest = null;
    if (btn) {
      btn.disabled = false;
      btn.textContent = prev || '打开图纸';
      delete btn.dataset.bookCancel;
    }
  }
}

let bookJob = 0;
let bookStartTimer = 0;
async function buildInlineBooklet() {
  const S = modelScene.S;
  const pages = $('#pages');
  const status = $('#book-status');
  const bar = $('#book-progress');
  const printBtn = $('#btn-print');
  const fadeEl = $('#book-fade');
  if (!pages) { window.__bookReady = true; return; }
  const job = ++bookJob;
  S.bookDirty = false;
  window.__bookReady = false;
  pages.innerHTML = '';
  pages.setAttribute('aria-busy', 'true');
  if (printBtn) printBtn.disabled = true;
  if (bar) { bar.hidden = false; bar.value = 0; }
  if (status) status.textContent = '正在生成图纸…';
  try {
    const m = documentStore.modelSnapshot();
    const plan = S.plan || stepPlan(m);
    const report = S.report || modelScene.validateModel(m);
    if (!S.book) {
      S.book = new Booklet();
      S.book.init();
      await new Promise((r) => requestAnimationFrame(r));
      if (job !== bookJob) return;
    }
    const bookStat = { ldraw: 0, fallback: 0, fallbackKeys: new Set(), via: { embedded: 0, displayReal: 0, displayParam: 0, directParam: 0 } };
    S.book.load(m, plan, {
      report,
      geometryFor: (part, color, pose) => modelScene.geomFor({ part, color, pose }, bookStat),
    });
    let count = 0;
    await S.book.build({ fade: Boolean(fadeEl?.checked) }, (html, i, total) => {
      if (job !== bookJob) return false;
      pages.insertAdjacentHTML('beforeend', html);
      count = i + 1;
      if (status) status.textContent = `正在生成图纸 ${count} / ${total}`;
      if (bar) { bar.max = total; bar.value = count; }
    });
    if (job !== bookJob) return;
    if (status) status.textContent = `共 ${count} 页 · A4 横版`;
    if (printBtn) printBtn.disabled = false;
    window.__bookReady = true;
  } catch (err) {
    console.error(err);
    if (status) status.textContent = `生成失败：${err.message}`;
    window.__bookReady = true;
  } finally {
    if (job === bookJob) {
      pages.removeAttribute('aria-busy');
      if (bar) bar.hidden = true;
    }
  }
}

/**
 * CLI 直连与测试用内联图纸（`brickkit viewer --view book` / `#view=book`）。
 * 使用与 `[data-mode="book"]` 完全一致的 `Booklet` 渲染到 `<section id="book"><div id="pages">`，
 * 确保 `#pages .page` / `S.book` / `window.__bookReady` 口径统一。
 */
async function renderDirectBookletInPage() {
  if ($('#view3d')) $('#view3d').hidden = true;
  if ($('#book')) $('#book').hidden = false;
  document.body.dataset.mode = 'book';
  display.mode = 'book';
  syncGlobalModeSwitch('book', { animate: false });
  const m = documentStore.modelSnapshot();
  if (!(m.parts || []).length) { window.__bookReady = true; return; }
  await buildInlineBooklet();
}

const revLabel = (r) => (Number.isFinite(Number(r)) ? `v${r}` : 'v—');

/** 弹窗被拦截时的兜底入口：一个真链接 + 一个下载按钮，不用 toast 冒充成功。 */
/**
 * 图纸弹窗被拦截时的兜底浮层。
 *
 * 旧实现把 `.wb-book-fallback`（一个**静态流式 div**）append 进 `#mount-inplace`。
 * `#mount-inplace` 是 `.wb-asm-mount`，它的子元素靠各自样式定位，而 fallback 自己没有
 * 任何 `position` / `z-index`——它落在 `#viewport`（`#stage` 内的绝对定位层，滚动过渡时
 * 更会变成 `z-index:15` 的 fixed 层）**下面**。实测鼠标点在「在新标签页打开图纸」上，
 * `document.elementFromPoint()` 100% 命中 `HTMLCanvasElement`，两个链接一个都点不到，
 * 弹窗拦截这条兜底路径等于不存在。
 *
 * 现在三件事一起做，缺一条用户仍然点不到：
 *   1. 定位：`position:fixed` 钉在视口右上（顶栏下方），不依赖父容器的流式布局；
 *   2. 层叠：`z-index` 高于 `#viewport.is-fixed`(15)、`#display-bar`(45) 与 `#topbar`(40)；
 *   3. 可聚焦：两个链接是真实 `<a>`，`Tab` 能到、`Enter` 能开；出现时把焦点移到
 *      「在新标签页打开图纸」，并支持 `Esc` 关闭（把焦点还给触发按钮）。
 * 另外 `window.open` 被拦时浏览器通常也吞掉了用户手势，所以这里**不**自动重试打开，
 * 只保证「点得到、键盘到得了」。
 */
let fallbackReturnFocus = null;
function showBookletFallback(info) {
  document.querySelector('.wb-book-fallback')?.remove();
  const box = document.createElement('div');
  box.className = 'wb-book-fallback';
  box.setAttribute('role', 'alertdialog');
  box.setAttribute('aria-label', '图纸无法自动打开');
  const title = document.createElement('p');
  title.className = 'wb-book-fallback-title';
  title.textContent = '浏览器拦截了新标签页。请用下面的入口打开图纸：';
  const a = document.createElement('a');
  a.className = 'wb-book-fallback-btn is-primary';
  a.href = info.url || '#';
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = '在新标签页打开图纸';
  const dl = document.createElement('a');
  dl.className = 'wb-book-fallback-btn';
  dl.href = info.url || '#';
  dl.download = info.download || 'booklet.html';
  dl.textContent = '下载图纸 HTML';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'wb-book-fallback-close';
  close.textContent = '关闭';
  const dismiss = () => {
    box.remove();
    document.removeEventListener('keydown', onKey, true);
    if (fallbackReturnFocus?.isConnected) fallbackReturnFocus.focus();
    fallbackReturnFocus = null;
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); dismiss(); }
  };
  close.addEventListener('click', dismiss);
  document.addEventListener('keydown', onKey, true);
  box.append(title, a, dl, close);
  document.body.append(box);
  fallbackReturnFocus = document.activeElement;
  a.focus();
}

const NAV = Object.freeze({ build: 'build', display3d: 'display3d' });
const nav = { state: NAV.build };
const GLOBAL_SLOT_IDX = Object.freeze({ build: 0, '3d': 1, book: 2 });
let activeGlobalSlot = null;

/**
 * 同步顶部中央三态液态玻璃切换开关（搭建编辑 | 3D 展示 | 图纸预览）。
 * 全视图共享同一颗固定定位胶囊，跨任何两态切换都沿真实弧线顺滑滑移。
 */
function syncGlobalModeSwitch(slot, { animate = true } = {}) {
  const nextSlot = slot === 'book' ? 'book' : (slot === '3d' ? '3d' : 'build');
  const nextIdx = GLOBAL_SLOT_IDX[nextSlot];
  const seg = $('#global-mode-seg');
  if (seg) {
    seg.querySelectorAll('button[data-display-mode]').forEach((b) => {
      b.setAttribute('aria-selected', b.dataset.displayMode === nextSlot ? 'true' : 'false');
    });
    const prevSlot = activeGlobalSlot;
    seg.dataset.activeMode = nextSlot;
    seg.style.setProperty('--lg-idx', String(nextIdx));
    if (animate && prevSlot !== null && prevSlot !== nextSlot && !reduceMotion()) {
      const from = GLOBAL_SLOT_IDX[prevSlot] ?? 0;
      const to = nextIdx;
      const mid = (from + to) / 2;
      const dir = to > from ? 1 : -1;
      const over = to + dir * 0.045;
      seg.style.setProperty('--lg-from', String(from));
      seg.style.setProperty('--lg-to', String(to));
      seg.style.setProperty('--lg-mid', String(mid));
      seg.style.setProperty('--lg-over', String(over));
      seg.classList.remove('is-liquid-glide');
      requestAnimationFrame(() => {
        if (seg.dataset.activeMode === nextSlot) seg.classList.add('is-liquid-glide');
      });
    }
    activeGlobalSlot = nextSlot;
  }
  const playBtn = $('#btn-play-mode');
  if (playBtn) {
    const isPlay = document.body.dataset.view !== 'display' && document.body.dataset.mode === MODES.play;
    playBtn.setAttribute('aria-pressed', isPlay ? 'true' : 'false');
  }
}

/**
 * 展示区内的 3D 视图开关。
 */
function setDisplayMode(mode) {
  const next = mode === 'book' ? 'book' : '3d';
  const isBook = next === 'book';
  if (document.body.dataset.view === 'display' && display.mode === next && activeGlobalSlot === next && (isBook ? !$('#book')?.hidden : !$('#view3d')?.hidden)) {
    return;
  }
  display.mode = next;
  nav.state = NAV.display3d;
  document.body.classList.toggle('is-display-book', isBook);
  if ($('#view3d')) $('#view3d').hidden = isBook;
  if ($('#book')) $('#book').hidden = !isBook;
  syncGlobalModeSwitch(next, { animate: true });
  if (bookStartTimer) {
    clearTimeout(bookStartTimer);
    bookStartTimer = 0;
  }
  if (isBook) {
    document.body.dataset.mode = 'book';
    togglePlay(false);
    showcaseMotion?.stop({ immediate: true });
    syncMotionBtn();
    if (modelScene.S.bookDirty || !$('#pages')?.children.length) {
      window.__bookReady = false;
      const status = $('#book-status');
      const bar = $('#book-progress');
      if (status) status.textContent = '正在准备图纸…';
      if (bar) { bar.hidden = false; bar.value = 0; }
      const delay = reduceMotion() ? 0 : 480;
      bookStartTimer = setTimeout(() => {
        bookStartTimer = 0;
        if (display.mode === 'book' && (modelScene.S.bookDirty || !$('#pages')?.children.length)) {
          buildInlineBooklet();
        }
      }, delay);
    }
  } else {
    bookJob++;
    document.body.dataset.mode = assemblyUI?.mode || 'build';
    markDisplayActivity();
    requestAnimationFrame(() => {
      if (display.mode === '3d') restoreMainCanvas();
    });
  }
}

/** 主画布从隐藏状态恢复时必须重新量尺寸并重绘（Hide→Show 期间尺寸可能是 0）。 */
function restoreMainCanvas() {
  const changed = resizeCanvas({ force: true });
  if (!changed) requestRender();
  // 隐藏期间 resize 可能被跳过（0 尺寸），显示后补一次；下一帧再补一次兜底，
  // 避免「display 刚变成可见、布局还未结算」时量到 0。
  requestAnimationFrame(() => { resizeCanvas(); requestRender(); });
  shadowFrames = Math.max(shadowFrames, 2);
  syncInPlaceBar();
  syncStatusBar();
}

/**
 * 返回搭建：唯一入口。按钮、代码路径都走这里。
 */
let suppressScrollNav = false;
function backToBuild({ notifyUser = false } = {}) {
  suppressScrollNav = true;
  try {
    if (bookStartTimer) {
      clearTimeout(bookStartTimer);
      bookStartTimer = 0;
    }
    bookJob++;
    display.mode = '3d';
    nav.state = NAV.build;
    document.body.classList.remove('is-display-book');
    if ($('#view3d')) $('#view3d').hidden = false;
    if ($('#book')) $('#book').hidden = true;
    togglePlay(false);

    latchDisplay = false;
    document.body.dataset.view = 'workbench';
    document.body.dataset.mode = assemblyUI?.mode || 'build';
    syncViewVisualMode(false);
    syncGlobalModeSwitch('build', { animate: true });
    if (cameraComposition) {
      const prev = cameraComposition.restore();
      if (prev && cameraComposition.shouldRestoreUserView) {
        camera.position.copy(prev.position);
        controls.target.copy(prev.target);
        controls.update();
        requestRender();
      }
    }
    scrollTransition.release();

    const reduce = reduceMotion();
    if (window.scrollY > 2) {
      window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
    }
    scrollTransition.set(0);
    requestAnimationFrame(() => {
      if (document.body.dataset.view === 'workbench') restoreMainCanvas();
    });
  } finally {
    const startedAt = performance.now();
    const release = () => {
      const atTop = window.scrollY <= 2;
      const expired = performance.now() - startedAt > 2500;
      if (!atTop && !expired) { setTimeout(release, 60); return; }
      suppressScrollNav = false;
      scrollTransition.set(0);
      document.body.dataset.view = 'workbench';
      latchDisplay = false;
      restoreMainCanvas();
    };
    if (reduceMotion()) {
      if (window.scrollY > 2) window.scrollTo({ top: 0, behavior: 'auto' });
      release();
    } else {
      setTimeout(release, 60);
    }
  }
  if (notifyUser) notify('已返回搭建');
}

/** 进入 3D 展示（面板/检查入口用到）。 */
function gotoDisplay3d() {
  latchDisplay = true;
  document.body.dataset.view = 'display';
  nav.state = NAV.display3d;
  setDisplayMode('3d');
  syncViewVisualMode(true);
  requestRender();
}

// ══════════════════════════════════════ 拾取与选择
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
let selectionIds = [];

function pickPart(clientX, clientY) {
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const targets = modelScene.S.objs.filter((o) => o.group.visible).flatMap((o) => o.meshes);
  const hit = raycaster.intersectObjects(targets, false)[0];
  return hit ? hit.object.userData.id : null;
}

function selectInScene(id) {
  setSelectionIds(id ? [id] : []);
}

function marqueeBoxes() {
  const r = canvas.getBoundingClientRect();
  const out = [];
  for (const o of modelScene.S.objs) {
    if (!o.group.visible) continue;
    o.group.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(o.mesh);
    if (box.isEmpty()) continue;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < 8; i++) {
      _corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(camera);
      const px = ((_corner.x + 1) / 2) * r.width;
      const py = ((1 - _corner.y) / 2) * r.height;
      minX = Math.min(minX, px); maxX = Math.max(maxX, px);
      minY = Math.min(minY, py); maxY = Math.max(maxY, py);
    }
    out.push({ id: o.p.id, x0: minX + r.left, y0: minY + r.top, x1: maxX + r.left, y1: maxY + r.top });
  }
  return out;
}

// ══════════════════════════════════════ 指针交互
let pointerDown = null;
let dragging = false;
let marqueeOn = false;
/** 上一次悬停到的零件（只在变化时重建轮廓，避免每个 pointermove 都重建几何）。 */
let lastHoverId = null;

/**
 * 关节拖动：试玩模式下点在活动件上就把指针交给它，并**吃掉**这次 pointerdown，
 * 让相机不跟着转（PRD §7）。
 *
 * 它只负责「屏幕 → 关节值」的换算；一切合法性（范围/路径碰撞/持续约束/关节是否可动）
 * 都通过注入的 requestJoint 走同一条 admitJointRequest，不另写一套准入。
 */
const jointDrag = createJointDrag({
  cat,
  getModel: () => documentStore.modelSnapshot(),
  requestJoint: (id, value, opts) => requestJointValue(id, value, opts || {}),
  project: (wx, wy, wz) => projectWorldToClient(wx, wy, wz),
  pick: (x, y) => pickPart(x, y),
  setHandles: (id, show) => {
    const mech = id ? (documentStore.modelSnapshot().mechanisms || []).find((m) => m.id === id) : null;
    sceneAdapter.setJointHandles(show && id ? id : null, {
      arc: Boolean(mech && mech.type === 'hinge'),
      arrow: Boolean(mech && mech.type === 'slide'),
    });
  },
  setHighlight: (id) => sceneAdapter.setJointHighlight(id),
  reduceMotion,
});

/** 转轴/滑动轴在屏幕上的「每 1 格」向量：用于把像素位移换成格数。 */
function axisScreenVector(mech) {
  if (!mech) return { x: 1, y: 0 };
  const ax = Array.isArray(mech.axis) ? mech.axis : [0, 0, 1];
  const base = Array.isArray(mech.pivot) ? mech.pivot : [0, 0, 0];
  const p0 = projectWorldToClient(base[0], base[1], base[2]);
  const p1 = projectWorldToClient(base[0] + ax[0], base[1] + ax[1], base[2] + ax[2]);
  return { x: p1.x - p0.x, y: p1.y - p0.y };
}

const inPlayMode = () => document.body.dataset.mode === MODES.play && display.mode === '3d';

// ══════════════════════════════════════ 搭建模式：鼠标直接拖动零件
/**
 * 拖动落点提示：一行中文，说明「移到哪 / 能不能放」。
 * 不用三维幽灵件也能说清合法性；颜色由 validity 决定（与候选预览的配色语义一致）。
 */
const dragHud = (() => {
  const host = $('#mount-inplace');
  const node = document.createElement('div');
  node.className = 'wb-drag-hud';
  node.setAttribute('role', 'status');
  node.setAttribute('aria-live', 'polite');
  node.hidden = true;
  host.append(node);
  const VERDICT = {
    ok: ['可以放下', 'ok'],
    detached: ['会断开连接', 'warn'],
    stranded: ['会让别的零件悬空', 'bad'],
    collision: ['会和别的零件相撞', 'bad'],
    unknown: ['无法复核', 'warn'],
    noop: ['位置没有变化', 'warn'],
  };
  return {
    text(main, validity) {
      const [label, tone] = VERDICT[validity] || ['', ''];
      node.textContent = tone ? `${main} · ${label}` : main;
      node.dataset.tone = tone;
      node.hidden = false;
    },
    hide() { node.hidden = true; },
  };
})();

const sign = (n) => (n >= 0 ? `+${n}` : String(n));

/** 偏移量的中文说明：[x格, y片, z格] → 「向 +2 格 / 向前 1 格」。 */
function offsetText(offset, snapped) {
  const [dx, dy, dz] = offset || [0, 0, 0];
  const parts = [];
  if (dx) parts.push(`${dx > 0 ? '右' : '左'} ${Math.abs(dx)} 格`);
  if (dy) parts.push(`${dy > 0 ? '上' : '下'} ${Math.abs(dy)} 片`);
  if (dz) parts.push(`${dz > 0 ? '前' : '后'} ${Math.abs(dz)} 格`);
  const base = parts.length ? parts.join('，') : '原位';
  return snapped ? `${base}（已吸附到接口）` : base;
}

/**
 * 直接拖动实例。
 *
 * 几何全部由 main 提供：射线、屏幕投影、世界坐标换算；判据走 engine/document。
 * 拖动只在**同一层**内做射线投影（planeY = 起始底面高度），高度用就地控件调整，
 * 避免指针斜移把零件甩到半空。
 */
const mouseDrag = createMouseDrag({
  scene: sceneAdapter,
  engine,
  document: documentStore,
  getModel: () => documentStore.modelSnapshot(),
  // document store 没有 validateModel，验证走 modelScene 的同一份 validate（与 CLI 同源）
  validateModel: (m) => modelScene.validateModel(m),
  rayAt: (clientX, clientY) => {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    return { origin: raycaster.ray.origin.clone(), direction: raycaster.ray.direction.clone() };
  },
  // 候选的 at 是格坐标；projectWorldToClient 的第 2 个参数也是「格」（内部乘 PLATE）
  project: (at) => projectWorldToClient(at[0], at[1], at[2]),
  worldOfAt: (at) => new V3(at[0] + root.position.x, at[1] * PLATE, at[2] + root.position.z),
  onCommit: ({ ids, offset, breakConnections }) => commitMove(ids, offset, { breakConnections }),
  flash: (t, b) => notify(t, b),
  requestRender,
  reduceMotion,
});

/** pointerdown 命中零件后置位；pointermove 超过 4px 才真正进入预览。 */
let dragPartPending = null;

// 拖动过程中缓存的屏幕参考点（pivot 投影 / 每格轴向向量），每次 pointerdown 重算
let jointDragPivot = null;
let jointDragAxis = null;

/**
 * 命中活动件时必须在 **OrbitControls 之前**把这次 pointerdown 拦下来。
 *
 * OrbitControls 在构造时（第 64 行）就给自己注册了 canvas 的 pointerdown，
 * 早于本文件后面注册的处理器，所以「在 pointerup 时不提交」已经太晚——
 * 相机在 pointerdown 当场就开始转了（实测相机位移 5.15）。
 * 捕获阶段（capture:true）先于所有冒泡监听器执行，因此在这里把 controls.enabled
 * 临时关掉，并停掉它已经启动的状态；pointerup / pointercancel 时再打开。
 */
// 相机控制器在关节拖动期间被临时关掉。用一个显式标志记录「是不是我们关的」，
// 这样释放时无条件恢复——不能靠 `jointDrag.active` 判断，因为 pointerup 的处理顺序
// 会让 active 在同一时刻既可能已清空也可能还没清空，判断会漏。
// 声明必须在使用它的监听器之前（let 有暂时性死区，放在后面会让 suspendControls 抛错，
// 表现为关节拖动后相机再也转不动）。
let controlsSuspended = false;
const suspendControls = () => { if (!controls.enabled) return; controls.enabled = false; controlsSuspended = true; };
const reenableControls = () => { if (!controlsSuspended) return; controls.enabled = true; controlsSuspended = false; };

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !inPlayMode()) return;
  const hitId = pickPart(e.clientX, e.clientY);
  if (!jointDrag.jointForPart(hitId)) return;
  suspendControls();
}, { capture: true });

/**
 * 搭建模式：视角优先交互。
 * 默认模式下左键在零件上拖拽优先旋转视角；短按（位移 ≤ 4px）选中零件并唤起操作条；
 * 仅在显式开启移动工具或点击移动手柄时进入零件位置拖动。
 */
canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || inPlayMode()) return;
  if (document.body.dataset.view !== 'workbench') return;
  if (placement.getState() === PLACEMENT_STATES.placingPreview) {
    // 放置预览期间保持 OrbitControls 可用：短按落位，拖拽自由旋转视角
    return;
  }
  const isMoveTool = assemblyUI?.getTool?.() === 'move' || independentDisconnectMode;
  const isMoveHandle = Boolean(e.target?.closest?.('.wb-inplace-drag-handle, [data-act="move"]'));
  // Shift 键按下默认是多选（点选增减）或框选（拖空白）；但在移动模式下按 Shift 是独立断开移动
  if (e.shiftKey && !isMoveTool && !isMoveHandle) {
    suspendControls();
    return;
  }
  if (!isMoveTool && !isMoveHandle) {
    // 视角优先：不暂停相机控制，交由 OrbitControls 拖动旋转视角；短按在 pointerup 选中零件
    return;
  }
  const hitId = pickPart(e.clientX, e.clientY);
  if (!hitId) return;
  const useBreak = Boolean(e.shiftKey || independentDisconnectMode);
  const began = mouseDrag.begin({
    partId: hitId, clientX: e.clientX, clientY: e.clientY, pointerId: e.pointerId,
    breakConnections: useBreak,
  });
  if (began.claimed) {
    suspendControls();
    dragPartPending = { id: hitId, event: e, breakConnections: useBreak };
    selectInScene(hitId);
  }
}, { capture: true });

// 无论走哪条 pointerup/pointercancel 分支，都要把相机控制器放回来。
// 放在捕获阶段 + 独立监听，避免被任何 return 提前跳过（实测：关节拖动后 controls
// 一直是 disabled，用户再也转不动相机）。
canvas.addEventListener('pointerup', reenableControls, { capture: true });
canvas.addEventListener('pointercancel', reenableControls, { capture: true });
// 兜底：指针在画布外抬起时画布收不到 pointerup，用 document 级监听收尾
document.addEventListener('pointerup', reenableControls, { capture: true });
document.addEventListener('pointercancel', reenableControls, { capture: true });

// 窗口失焦 / 指针捕获丢失也要收尾：否则相机会一直停在 disabled，或者预览留在屏幕上
addEventListener('blur', () => {
  if (jointDrag.active) jointDrag.cancel();
  if (mouseDrag.pending) { mouseDrag.cancel(); dragPartPending = null; notify('已取消拖动（窗口失焦，未提交改动）'); }
  reenableControls();
});

let lastRightDragDist = 0;
canvas.addEventListener('pointerdown', (e) => {
  // 试玩模式 + 命中活动件 → 关节拖动（吃指针）
  if (e.button === 0 && inPlayMode()) {
    const hitId = pickPart(e.clientX, e.clientY);
    const hit = jointDrag.jointForPart(hitId);
    if (hit) {
      const mech = (documentStore.modelSnapshot().mechanisms || []).find((m) => m.id === hit.jointId);
      const base = modelScene.jointValues()[hit.jointId];
      const started = jointDrag.begin({
        partId: hitId, clientX: e.clientX, clientY: e.clientY,
        displayValue: base, pointerId: e.pointerId,
      });
      if (started.claimed) {
        jointDragPivot = mech && Array.isArray(mech.pivot)
          ? projectWorldToClient(mech.pivot[0], mech.pivot[1], mech.pivot[2]) : null;
        jointDragAxis = axisScreenVector(mech);
        try { canvas.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
        e.preventDefault();
        return;                       // 关键：不再进入相机/选择分支
      }
    }
  }

  try { canvas.focus({ preventScroll: true }); } catch { /* ignore */ }
  pointerDown = { x: e.clientX, y: e.clientY, button: e.button, shift: e.shiftKey };
  dragging = false;
  if (e.button === 2) lastRightDragDist = 0;
  // 已经由「直接拖动」接管（按在零件上）：不要再让装配 UI 打开组件选择弹层或进入旧的移动预览，
  // 否则松手前会同时存在两份"预览"状态。短按的选中在 pointerup 之后照常走 handleClick。
  if (dragPartPending) {
    marqueeOn = false;
    return;
  }
  const hit = e.button === 0 ? pickPart(e.clientX, e.clientY) : null;
  const intent = assemblyUI?.handleDragStart({
    hitId: hit, shiftKey: e.shiftKey, spaceKey: e.code === 'Space', button: e.button,
    pointerCount: 1, position: [e.clientX, e.clientY],
  });
  marqueeOn = intent?.kind === 'marquee';
  if (marqueeOn) els.marquee.hidden = true;
});

canvas.addEventListener('pointermove', (e) => {
  if (pointerDown && pointerDown.button === 2) {
    lastRightDragDist = Math.max(lastRightDragDist, Math.hypot(e.clientX - pointerDown.x, e.clientY - pointerDown.y));
  }
  // 放置预览模式：未拖拽镜头时实时吸附到最近候选，或在地面对齐幽灵预览
  if (placement.getState() === PLACEMENT_STATES.placingPreview) {
    if (!dragging) {
      const snap = placement.snapshot();
      const idx = candidateAt(snap, e.clientX, e.clientY);
      if (idx !== null && idx !== snap.activeIndex) {
        placement.setActive?.(idx);
      }
      const r = canvas.getBoundingClientRect();
      if (r.width && r.height) {
        ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
        raycaster.setFromCamera(ndc, camera);
        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        const hitPt = new THREE.Vector3();
        if (raycaster.ray.intersectPlane(groundPlane, hitPt)) {
          const groundAt = [Math.round(hitPt.x), 0, Math.round(hitPt.z)];
          const prevAt = snap.pointer?.at;
          if (!prevAt || prevAt[0] !== groundAt[0] || prevAt[2] !== groundAt[2]) {
            placement.setPointer?.({ at: groundAt, rot: snap.pointer?.rot ?? 0, up: snap.pointer?.up || '+y' });
          }
        }
      }
      canvas.style.cursor = idx !== null ? 'copy' : 'crosshair';
    }
    if (!pointerDown) return;
  }
  // 搭建模式：正在拖零件（已按在零件上）→ 只驱动预览，不进相机/框选分支
  if (dragPartPending && !inPlayMode()) {
    const shouldBreak = Boolean(e.shiftKey || independentDisconnectMode || dragPartPending.breakConnections);
    const res = mouseDrag.move({ clientX: e.clientX, clientY: e.clientY, breakConnections: shouldBreak });
    if (res.started) {
      if (!dragPartPending.editableChecked) {
        dragPartPending.editableChecked = true;
        ensureEditableSceneState();
      }
      const v = mouseDrag.validity(shouldBreak);
      dragHud.text(offsetText(res.offset, res.snapped), v);
      e.preventDefault();
      return;
    }
    // 未超过阈值：仍可能是一次点击，继续让普通分支处理相机的按下状态
  }
  // 关节拖动优先：拖动中不进入相机/框选分支
  if (jointDrag.active) {    const res = jointDrag.move({
      clientX: e.clientX, clientY: e.clientY,
      displayValue: modelScene.jointValues()[jointDrag.state?.jointId],
      pivotScreen: jointDragPivot, axisScreen: jointDragAxis,
    });
    // 拖动预览要把结果同步到关节面板（数值/滑块），否则「屏幕上转了 55°、面板还写着 0度」。
    // 只发通知（noticeOnly），不再触发一次 requestJointValue——判定已经在上面走过了。
    const jid = jointDrag.state?.jointId;
    if (jid && res && Number.isFinite(res.value)) {
      assemblyUI?.panels?.jointPanel?.revertTo?.(jid, res.value);
      events.emit(WORKBENCH_EVENTS.jointChanged, {
        jointId: jid, value: res.value, commit: false,
        joints: { ...modelScene.jointValues() }, source: 'canvas-drag', noticeOnly: true,
      });
    }
    e.preventDefault();
    return;
  }
  if (!pointerDown) {
    const hit = modelScene.S.objs.length ? pickPart(e.clientX, e.clientY) : null;
    assemblyUI?.handleHover({ hitId: hit });
    // 悬停与选择必须看得出来（补充规范 §三）：悬停 = 单层淡轮廓；选择 = 双层 + 半透明罩。
    // 已经选中的件不再叠悬停线，否则两层线打闪、反而分不清"选中"。
    if (hit !== lastHoverId) {
      lastHoverId = hit;
      sceneAdapter?.setHoverVisual?.(hit, selectionIds);
    }
    canvas.style.cursor = hit ? 'pointer' : '';
    return;
  }
  const dx = e.clientX - pointerDown.x, dy = e.clientY - pointerDown.y;
  if (!dragging && Math.hypot(dx, dy) > 4) dragging = true;
  if (marqueeOn && dragging) {
    const r = canvas.getBoundingClientRect();
    const rect = {
      x0: Math.min(pointerDown.x, e.clientX) - r.left,
      y0: Math.min(pointerDown.y, e.clientY) - r.top,
      x1: Math.max(pointerDown.x, e.clientX) - r.left,
      y1: Math.max(pointerDown.y, e.clientY) - r.top,
    };
    els.marquee.hidden = false;
    els.marquee.style.left = `${rect.x0}px`;
    els.marquee.style.top = `${rect.y0}px`;
    els.marquee.style.width = `${rect.x1 - rect.x0}px`;
    els.marquee.style.height = `${rect.y1 - rect.y0}px`;
    assemblyUI?.setMarqueeBoxes(marqueeBoxes());
  }
});

canvas.addEventListener('pointerup', (e) => {
  // 搭建模式下的零件直接拖动：松手即提交（合法）/ 回原位（非法）
  if (dragPartPending) {
    const shouldBreak = Boolean(e.shiftKey || independentDisconnectMode || dragPartPending.breakConnections);
    dragPartPending = null;
    const res = mouseDrag.end({ breakConnections: shouldBreak, clientX: e.clientX, clientY: e.clientY });
    dragHud.hide();
    reenableControls();
    if (res.committed) {
      notify(`已移动 ${res.offset[0] ? `x${sign(res.offset[0])}格 ` : ''}${res.offset[2] ? `z${sign(res.offset[2])}格` : ''}${shouldBreak ? '（已断开连接）' : ''}`.trim() || '已移动零件');
      e.preventDefault();
      return;
    }
    if (res.click) {
      // 短按（未超过 4px）= 纯选中，交给下面的点击分支
    } else {
      // 非法位置：预览已撤，模型没变，提示由 end() 给出
      e.preventDefault();
      return;
    }
  }
  // 关节拖动：释放即提交一次（走同一个 requestJointValue，含碰撞与范围裁决）
  if (jointDrag.active) {    const st = jointDrag.state;
    const res = jointDrag.end({ commit: true });
    try { canvas.releasePointerCapture?.(e.pointerId); } catch { /* 已经不持有捕获 */ }
    // 没移动 = 单击活动件：只显示把手并选中，不改姿态（end 内部 committed=false）
    if (res && res.unchanged && st) {
      jointDrag.selectPart(pickPart(e.clientX, e.clientY));
      selectInScene(pickPart(e.clientX, e.clientY) || null);
    }
    reenableControls();
    e.preventDefault();
    return;
  }
  if (!pointerDown) return;
  const down = pointerDown;
  pointerDown = null;

  // 放置预览中单击 = 落位（2026-10-29 修订：「移到目标位置后单击落位」）。
  //
  // 旧实现只有 Enter 键能确认，鼠标用户点下去毫无反应（实测：预览有 8 个候选、
  // 点画布中心零件数仍为 75、历史 0 条），违反「不强迫记按键」。
  //
  // 这个分支必须排在 `dragging` 判断**之前**：放置时用户拖着预览移动是常态，
  // 鼠标从按下到抬起往往有 1–3px 抖动，先进 dragging 分支就把这次点击吃掉
  // （表现为「点了没反应」，实测 pointerup 到达时状态仍是 placing-preview）。
  // 真正的拖动仍然通过 pointermove 的预览跟随体现，落位只在抬起时发生一次。
  if (down.button === 0 && placement.getState() === PLACEMENT_STATES.placingPreview) {
    // 只有短按（未发生镜头拖拽）才提交放置；按住拖动则平滑旋转相机且保留当前预览件
    const wasDrag = dragging || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
    dragging = false;
    marqueeOn = false;
    if (!wasDrag) commitPlacementAt(e.clientX, e.clientY);
    return;
  }

  if (marqueeOn && dragging) {
    els.marquee.hidden = true;
    const mBoxes = marqueeBoxes();
    assemblyUI?.setMarqueeBoxes(mBoxes);
    const res = assemblyUI?.handleDragEnd({
      kind: 'marquee',
      start: { x: down.x, y: down.y },
      end: { x: e.clientX, y: e.clientY },
      boxes: mBoxes,
    });
    if (res?.ids) setSelectionIds(res.ids);
    marqueeOn = false;
    dragging = false;
    return;
  }
  if (dragging) {
    assemblyUI?.handleDragEnd({
      kind: 'camera-orbit',
      start: { x: down.x, y: down.y },
      end: { x: e.clientX, y: e.clientY },
    });
    dragging = false;
    return;
  }
  if (down.button !== 0) return;
  const hit = pickPart(e.clientX, e.clientY);
  const res = assemblyUI?.handleClick({ hitId: hit, shiftKey: e.shiftKey });
  if (res?.ids) setSelectionIds(res.ids);
  syncInPlaceBar();
  if (!hit && document.body.dataset.view === 'workbench' && !inPlayMode()
    && placement.getState() === PLACEMENT_STATES.idle
    && matchMedia('(max-width: 767px)').matches
    && !document.body.classList.contains('is-wb-mobile-min')) {
    setWbMobileDrawerMinimized(true);
  }
});

let independentDisconnectMode = false;

function duplicateSelectedPart() {
  if (document.body.dataset.view !== 'workbench' || inPlayMode()) return { ok: false, reason: 'wrong-mode' };
  if (selectionIds.length !== 1) return { ok: false, reason: 'need-single-selection' };
  const target = (documentStore.modelSnapshot().parts || []).find((p) => p.id === selectionIds[0]);
  if (!target) return { ok: false, reason: 'missing-part' };
  ensureEditableSceneState();
  closeOtherWorkbenchPopovers();
  const res = placement.takePart({ partId: target.part, color: target.color ?? 0 });
  if (!res || !res.ok) {
    notify(res?.detail || '复制失败：当前无合法放置位置', true);
    return res || { ok: false };
  }
  notify(`已复制 ${target.part}，移至目标位置单击放置（R 旋转）`);
  return res;
}

function returnPartToTray(idOrIds) {
  const wanted = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
  const model = documentStore.modelSnapshot();
  const byId = new Map((model.parts || []).map((p) => [p.id, p]));
  const targets = wanted.map((id) => byId.get(id)).filter(Boolean);
  if (!targets.length) return { ok: false, reason: '零件不在模型中' };

  const removeIds = targets.map((p) => p.id);
  const res = documentStore.commitTransaction({
    label: targets.length === 1 ? `拆回零件 ${targets[0].id} 到待选区` : `拆回 ${targets.length} 件零件到待选区`,
    ops: [{ op: 'remove-parts', ids: removeIds }],
  });
  if (!res.ok) {
    notify(res.errors?.[0]?.msg || '拆卸零件失败', true);
    return res;
  }
  for (const p of targets) tray.add({ partId: p.part, color: p.color ?? 0, count: 1 });
  setSelectionIds([]);
  independentDisconnectMode = false;
  inPlaceBar.hide();
  notify(targets.length === 1 ? `已将 ${targets[0].id}（${targets[0].part}）拆回待选区` : `已将 ${targets.length} 件零件拆回待选区`);
  afterCommitRefresh();
  return { ok: true, count: targets.length };
}

/**
 * 就地控件条：选中单个零件后出现「断开连接 / 上移 / 下移 / 旋转90° / 平移 / 拆回待选区 / 取消」。
 *
 * 之所以必须有它：直接拖动只在**同一层**内平移（不做射线驱动的自由高度），
 * 高度与朝向若只能靠键盘或属性面板的坐标输入，就等于「鼠标完不成」。
 * 三个动作都走与拖动同一条事务通道（commitMove / commitRotate），失败回退并说明原因。
 */
const inPlaceBar = createInPlaceBar({
  mount: $('#mount-inplace'),
  onNudge: (dy) => {
    const id = selectionIds[0];
    if (!id) return;
    const dep = mouseDrag.dependencyOf(id);
    const useBreak = Boolean(independentDisconnectMode);
    const ids = (dep.compIds.length > 1 && !useBreak) ? dep.compIds : [id];
    const res = commitMove(ids, [0, dy, 0], { breakConnections: useBreak });
    if (res.ok) {
      notify(dy > 0
        ? (useBreak ? '已断开并上移 1 片' : `已上移 1 片（${ids.length} 件）`)
        : (useBreak ? '已断开并下移 1 片' : `已下移 1 片（${ids.length} 件）`));
    } else {
      const needsBreak = Boolean(res.canBreak);
      notify(res.reason || '这个高度放不下，已保持原样', true, needsBreak ? {
        label: '断开连接后移动',
        onClick: () => {
          const retry = commitMove([id], [0, dy, 0], { breakConnections: true });
          if (retry.ok) notify(dy > 0 ? '已断开并上移 1 片' : '已断开并下移 1 片');
          else notify(retry.reason || '断开后仍然放不下，已保持原样', true);
          syncInPlaceBar();
        },
      } : null);
    }
    syncInPlaceBar();
  },
  onRotate: () => {
    const id = selectionIds[0];
    if (!id) return;
    const part = (documentStore.modelSnapshot().parts || []).find((p) => p.id === id);
    if (!part) return;
    const cur = Number(part.rot) || 0;
    const next = (cur + 90) % 360;
    // 旋转同样**不许留下悬空/穿模**：先在一份副本上换 up/rot 再整体复核，
    // 通过才提交。旧版直接写事务，模型会静默多出悬空件（validate 里 floating 不是致命项）。
    const check = previewRotation(id, { rot: next });
    if (!check.ok) { notify(check.reason, true); return; }
    const res = documentStore.commitTransaction({ label: '旋转零件', ops: [{ op: 'set-pose', id, rot: next }] });
    if (!res.ok) { notify(res.errors?.[0]?.msg || '旋转没有通过校验', true); return; }
    notify(`已原地旋转到 ${next}°`);
    syncInPlaceBar();
  },
  onCancel: () => {
    independentDisconnectMode = false;
    inPlaceBar.hide();
    selectInScene(null);
  },
  onMove: () => {
    assemblyUI?.setTool?.('move');
    notify(independentDisconnectMode ? '已进入移动模式（独立断开）：在画布上按住零件即可平移' : '已进入移动模式：在画布上按住零件即可平移');
  },
  onDisconnect: () => {
    const id = selectionIds[0];
    if (!id) return;
    const dep = mouseDrag.dependencyOf(id);
    if (!dep.connections.length && !independentDisconnectMode) {
      notify('当前零件没有与周围零件连接');
      return;
    }
    independentDisconnectMode = !independentDisconnectMode;
    if (independentDisconnectMode) {
      assemblyUI?.setTool?.('move');
    }
    notify(independentDisconnectMode
      ? '已开启「独立断开」：可在画布上拖动平移此零件，或用操作条调整高度'
      : '已关闭「独立断开」模式');
    syncInPlaceBar();
    renderProps();
  },
  onReturnToTray: () => {
    const id = selectionIds[0];
    if (!id) return;
    returnPartToTray(id);
  },
  onDuplicate: () => duplicateSelectedPart(),
  onPaint: () => {
    assemblyUI?.setTool?.('paint', { instantApply: true });
  },
  onDelete: () => {
    const res = assemblyUI?.deleteSelection?.();
    if (res && res.reason === 'needs-confirmation') {
      pendingDeleteConfirm = { ids: selectionIds.slice(), detached: res.detached || [] };
      renderProps();
      announceA11y(`警告：删除将断开 ${pendingDeleteConfirm.detached.length} 个零件连接，请在属性栏确认删除`);
    }
  },
});

/**
 * 把「选中了什么」同步到就地控件条：只有搭建模式、单个选中、且没有放置预览时显示。
 * 选中变化的所有入口（点击、框选、外部 selectInScene、撤销后清理）都收敛到这里。
 */
function syncInPlaceBar() {
  const visible = document.body.dataset.mode !== MODES.play
    && document.body.dataset.view === 'workbench'
    && display.mode === '3d'
    && selectionIds.length === 1
    && placement.getState() === PLACEMENT_STATES.idle;
  if (!visible) { inPlaceBar.hide(); return; }
  const id = selectionIds[0];
  const part = (documentStore.modelSnapshot().parts || []).find((p) => p.id === id);
  if (!part) { inPlaceBar.hide(); return; }
  const summary = mouseDrag.dependencyOf(id);
  const note = summary.connections.length
    ? `（${summary.connections.length} 处连接${independentDisconnectMode ? ' · 独立断开' : `；移动整组件 ${summary.compIds.length} 件`}）`
    : '（未连接）';
  inPlaceBar.show({
    partId: `${id}${note}`,
    y: part.at[1],
    hasConnections: summary.connections.length > 0,
    disconnected: independentDisconnectMode,
  });
}

/**
 * 空模型空态：有零件就藏起来（含新建→挑第一件之后、撤销回到空模型时重新出现）。
 *
 * 它和状态条文案由同一个判据驱动（零件数是否为 0），避免「舞台说没零件、状态条让点零件」。
 * 只在搭建模式下显示：展示区里没有操作入口，摆一块「打开零件库」会误导。
 */
function syncStageEmpty() {
  const el = $('#stage-empty');
  if (!el) return;
  const n = (documentStore.modelSnapshot().parts || []).length;
  const show = n === 0
    && document.body.dataset.view === 'workbench'
    && document.body.dataset.mode !== MODES.play;
  el.hidden = !show;
}
$('#stage-empty-open')?.addEventListener('click', () => { ensureLibrary().open(); });
$('#stage-empty-starter')?.addEventListener('click', () => {
  loadStarterBricksToTray();
  if (document.body.classList.contains('is-wb-panel-collapsed')) setWbPanelCollapsed(false);
  if (matchMedia('(max-width: 767px)').matches) setWbMobileDrawerMinimized(false);
  setActiveWbModulePill('wb-tray-sec');
  document.getElementById('wb-tray-sec')?.scrollIntoView?.({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
});

// ══════════════════════════════════════ 左侧模块树 / 右侧属性栏 / 底部状态条
//
// 三处必须**同步**反映同一个选择（补充规范 §三）：场景轮廓、模块树高亮、属性栏内容、
// 状态条文字。它们全部由 setSelection 一个入口驱动，避免「树里高亮 A、属性栏写 B」。
//
// 模块树的数据来源只认模型里真实存在的 modules：没有 modules 时明确显示
// 「未分组」，**不虚构**模块结构（旧实现按 layer 猜模块会让用户以为模型有模块）。

const treeState = { open: new Set(), moduleId: null };

/** 由当前模型算出树的行：整个模型 → 模块（含父子缩进）→ 未分组。 */
function treeRows() {
  const model = documentStore.modelSnapshot();
  const parts = model.parts || [];
  const mods = modelScene.S.plan?.mods || new Map();
  const hasModules = modelScene.S.hasModules;
  const rows = [{ kind: 'all', id: '__all', label: '整个模型', n: parts.length, d: 0 }];
  if (hasModules) {
    for (const { id, d, m, n } of modelScene.moduleTree()) {
      rows.push({ kind: 'module', id, label: m.label || id, n, d: d + 1 });
    }
    const grouped = new Set();
    for (const o of modelScene.S.objs) if (o.module) grouped.add(o.p.id);
    const loose = parts.filter((p) => !grouped.has(p.id));
    if (loose.length) rows.push({ kind: 'ungrouped', id: '__loose', label: '未分组', n: loose.length, d: 1 });
  }
  // 选中单个零件时，把它也作为一行显示在末尾（让"当前选中"在树里可见并可点击）
  if (selectionIds.length === 1) {
    const p = parts.find((x) => x.id === selectionIds[0]);
    if (p) rows.push({ kind: 'part', id: p.id, label: `${p.id} · ${modelScene.partLabel(p)}`, n: null, d: 2 });
  }
  return { rows, hasModules, mods };
}

const EYE_OPEN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 6.2A10.7 10.7 0 0 1 12 6c6.5 0 10 6 10 6a17.7 17.7 0 0 1-3.4 4.1M6.6 6.6A17.7 17.7 0 0 0 2 12s3.5 6 10 6c1.5 0 2.9-.3 4.2-.9"/></svg>';

function getTreeMemberIds(id, kind) {
  const model = documentStore.modelSnapshot();
  if (kind === 'all') return (model.parts || []).map((p) => p.id);
  if (kind === 'ungrouped') {
    const grouped = new Set(modelScene.S.objs.filter((o) => o.module).map((o) => o.p.id));
    return (model.parts || []).filter((p) => !grouped.has(p.id)).map((p) => p.id);
  }
  if (kind === 'module') {
    return modelScene.S.objs.filter((o) => o.module && moduleChainOf(o.module).includes(id)).map((o) => o.p.id);
  }
  return kind === 'part' && id ? [id] : [];
}

function syncTreeShowAllBtn() {
  const btn = $('#btn-tree-show-all');
  if (btn) btn.hidden = modelScene.S.hidden.size === 0;
}

$('#btn-tree-show-all')?.addEventListener('click', () => {
  modelScene.showAll();
  renderTree();
  syncTreeShowAllBtn();
  requestRender();
  notify('已显示全部隐藏零件');
});

function renderTree() {
  const host = $('#tree-list');
  const emptyNote = $('#tree-empty');
  if (!host) return;
  const { rows, hasModules } = treeRows();
  emptyNote.hidden = hasModules;
  const selSet = new Set(selectionIds);
  const hiddenSet = modelScene.S.hidden;
  host.innerHTML = rows.map((r) => {
    const pressed = r.kind === 'all'
      ? selectionIds.length === (documentStore.modelSnapshot().parts || []).length && selectionIds.length > 0
      : r.kind === 'part' ? selSet.has(r.id) : treeState.moduleId === r.id;
    const canToggleEye = r.kind === 'module' || r.kind === 'ungrouped';
    let allHidden = false;
    if (canToggleEye && hiddenSet.size > 0) {
      const members = getTreeMemberIds(r.id, r.kind);
      allHidden = members.length > 0 && members.every((pid) => hiddenSet.has(pid));
    }
    const eyeBtn = canToggleEye
      ? `<button type="button" class="tree-eye${allHidden ? ' is-hidden' : ''}" data-eye="${esc(r.id)}" data-kind="${r.kind}" aria-pressed="${allHidden ? 'true' : 'false'}" aria-label="${allHidden ? '显示' : '隐藏'} ${esc(r.label)}" title="${allHidden ? '显示该模块' : '隐藏该模块'}">${allHidden ? EYE_OFF_SVG : EYE_OPEN_SVG}</button>`
      : '';
    return `<li class="tree-row${allHidden ? ' is-hidden' : ''}"><button class="tree-item${r.kind === 'part' ? ' is-part' : ''}" data-tree="${esc(r.id)}" data-kind="${r.kind}"
      aria-pressed="${pressed ? 'true' : 'false'}" style="--d:${r.d}">
      <span class="tree-name">${esc(r.label)}</span>${r.n == null ? '' : `<span class="tree-count">${r.n}</span>`}
    </button>${eyeBtn}</li>`;
  }).join('');
  host.querySelectorAll('[data-tree]').forEach((b) => {
    b.addEventListener('click', () => onTreeClick(b.dataset.tree, b.dataset.kind));
    if (b.dataset.kind === 'module') {
      b.addEventListener('mouseenter', () => {
        if (modelScene.S.explode.target > 1e-4) return;
        modelScene.S.hiModule = b.dataset.tree;
        modelScene.refreshLook();
        requestRender();
      });
      b.addEventListener('mouseleave', () => {
        if (modelScene.S.explode.target > 1e-4) return;
        if (modelScene.S.hiModule === b.dataset.tree) {
          modelScene.S.hiModule = null;
          modelScene.refreshLook();
          requestRender();
        }
      });
    }
  });
  host.querySelectorAll('[data-eye]').forEach((eye) => {
    eye.addEventListener('click', (e) => {
      e.stopPropagation();
      const members = getTreeMemberIds(eye.dataset.eye, eye.dataset.kind);
      if (!members.length) return;
      const shouldShow = members.every((pid) => modelScene.S.hidden.has(pid));
      for (const pid of members) {
        if (shouldShow) modelScene.S.hidden.delete(pid);
        else modelScene.S.hidden.add(pid);
      }
      modelScene.refreshLook();
      renderTree();
      syncTreeShowAllBtn();
      requestRender();
    });
  });
  syncTreeShowAllBtn();
}

/** 点树：整个模型 / 模块 / 未分组 / 单个零件 —— 场景与属性栏同步。 */
function onTreeClick(id, kind) {
  if (kind === 'all') {
    treeState.moduleId = null;
    const all = getTreeMemberIds(id, kind);
    setSelectionIds(all);
    notify(`已选中整个模型（${all.length} 件）`);
    return;
  }
  if (kind === 'part') { selectInScene(id); return; }
  // 模块 / 未分组：高亮成员
  const members = getTreeMemberIds(id, kind);
  treeState.moduleId = treeState.moduleId === id ? null : id;
  setSelectionIds(treeState.moduleId ? members : []);
  if (treeState.moduleId) notify(`模块：${labelOfModule(id, kind)} · ${members.length} 件`);
}

function moduleChainOf(moduleId) {
  const mods = modelScene.S.plan?.mods || new Map();
  const chain = [moduleId];
  let cur = mods.get(moduleId);
  const seen = new Set([moduleId]);
  while (cur?.parent && !seen.has(cur.parent)) { chain.push(cur.parent); seen.add(cur.parent); cur = mods.get(cur.parent); }
  return chain;
}

function labelOfModule(id, kind) {
  if (kind === 'ungrouped') return '未分组';
  const mods = modelScene.S.plan?.mods || new Map();
  return mods.get(id)?.label || id;
}

/**
 * 属性浮层的显隐同步：`.has-props` 让右侧滚动区让位（style-v3.css 里有对应规则）。
 *
 * 为什么需要它：属性浮层与滚动区都占右侧竖条，实测 1440×900 选中零件后，
 * `elementFromPoint` 在滚动区中心命中的是 `.props-body` —— 滚动区看得见、滑不动。
 * 浮层必须在上层（要能读），所以只能让它**让位**而不是加 z-index。
 */
let pendingDeleteConfirm = null;

function announceA11y(msg) {
  const a11y = document.getElementById('canvas-a11y-live');
  if (a11y && msg) {
    a11y.textContent = '';
    setTimeout(() => { a11y.textContent = msg; }, 16);
  }
}

function syncPropsHost() {
  const el = $('#props');
  const inSidebar = Boolean(el?.closest?.('#wb-panel'));
  const shown = Boolean(el) && !el.hidden && (!inSidebar || selectionIds.length > 0);
  document.body.classList.toggle('has-props', shown);
  /**
   * 手机上 `.has-props` 会把左下工具胶囊与就地条 `display:none`（见 style-v3.css）。
   * 焦点迁移：若焦点在将被隐藏的容器内，或手机端抽屉打开时，主动把焦点移入抽屉首个控件。
   */
  if (shown && !inSidebar) {
    const active = document.activeElement;
    const willHide = active && (
      active.closest?.('#mount-toolbar') || active.closest?.('#mount-inplace')
    );
    const isMobile = matchMedia('(max-width: 767px)').matches;
    if (willHide || isMobile) {
      if (typeof el.querySelector === 'function') {
        const close = el.querySelector('#btn-props-toggle') || el.querySelector('[data-props-close], .props-close, button');
        if (close && typeof close.focus === 'function') close.focus({ preventScroll: true });
      }
    }
  }
}

/** 右侧属性栏：名称 / 颜色 / 所属模块 / 连接摘要 / 操作；XYZ 与接口号收进「高级」。 */
function renderProps() {
  const host = $('#props-body');
  if (!host) return;
  const model = documentStore.modelSnapshot();

  const propsEl = $('#props');
  const propsChip = $('#btn-props-m');
  const inSidebar = Boolean(propsEl?.closest?.('#wb-panel'));
  if (!selectionIds.length) {
    host.innerHTML = `<p class="props-empty">还没有选中零件。<br>在模型里点一下零件，或点上方结构查看属性。</p>`;
    if (propsEl) propsEl.hidden = !inSidebar;
    if (propsChip) propsChip.hidden = true;
    syncPropsHost();
    return;
  }
  // 有选中：侧栏/浮层与入口都可用；用户手动收起（data-props=collapsed）时保持收起
  if (propsChip) propsChip.hidden = inSidebar;
  if (propsEl && (inSidebar || document.body.dataset.props !== 'collapsed')) propsEl.hidden = false;
  syncPropsHost();

  if (selectionIds.length > 1) {
    const isModule = Boolean(treeState.moduleId);
    const title = isModule ? `模块：${esc(labelOfModule(treeState.moduleId, 'module'))}` : `已选中 ${selectionIds.length} 件`;
    const isConfirming = pendingDeleteConfirm && pendingDeleteConfirm.ids.join('|') === selectionIds.join('|');
    host.innerHTML = `
      <div class="prop-row"><span class="prop-k">${isModule ? '模块' : '多选'}</span><span class="prop-v">${title}</span></div>
      <div class="prop-row"><span class="prop-k">成员</span><span class="prop-v">${selectionIds.slice(0, 12).map(esc).join('、')}${selectionIds.length > 12 ? ` … 等 ${selectionIds.length} 件` : ''}</span></div>
      ${isConfirming ? `
      <div class="props-confirm-box" role="alert">
        <p class="props-confirm-msg">⚠️ 删除将断开 ${pendingDeleteConfirm.detached.length} 件连接</p>
        <div class="props-actions">
          <button data-prop="confirm-delete" class="btn danger">确认删除</button>
          <button data-prop="cancel-delete" class="btn">取消</button>
        </div>
      </div>` : `
      <div class="props-actions">
        <button data-prop="paint">换色</button>
        <button data-prop="return-to-tray">拆回待选区</button>
        <button data-prop="delete">删除</button>
        <button data-prop="clear">取消选择</button>
      </div>`}`;
    bindPropActions();
    return;
  }

  const id = selectionIds[0];
  const part = (model.parts || []).find((p) => p.id === id);
  if (!part) {
    host.innerHTML = `<p class="props-empty">选中的零件已不在模型里。</p>`;
    return;
  }
  const def = cat.parts[part.part] || null;
  // 名称与简化外形标牌的唯一来源（审计 ISSUE-R3-02：属性栏此前完全没有简化标牌，
  // 且无中文名的件会被拼成裸编号）。与库卡/详情/BOM 调同一组纯函数。
  const nm = partDisplayName(def, part.part);
  const shape = shapeBadgeHtml(shapeStatus(part.part, { geometryStatus }));
  const shapeInfo = shapeStatus(part.part, { geometryStatus });
  const ci = colorOf(part.color);
  const deps = mouseDrag.dependencyOf(id);
  const moduleOf = modelScene.S.byId?.get?.(id)?.module || null;
  const mech = (model.mechanisms || []).find((m) => (m.parts || []).includes(id));
  const connText = deps.connections.length
    ? `已连接到 ${deps.connections.length} 处（组件共 ${deps.compIds.length} 件）`
    : '未连接';

  host.innerHTML = `
    <div class="prop-row"><span class="prop-k">名称</span><span class="prop-v">${esc(nm.primary)}${shape}</span></div>
    <div class="prop-row"><span class="prop-k">编号</span><span class="prop-v">${esc(part.part)}</span></div>
    ${nm.secondary ? `<div class="prop-row"><span class="prop-k">英文名</span><span class="prop-v">${esc(nm.secondary)}</span></div>` : ''}
    <div class="prop-row"><span class="prop-k">外形</span><span class="prop-v">${shapeInfo.simplified
      ? `${esc(shapeInfo.text || '简化外形')}${esc('（不代表实际形状）')}`
      : esc('按渲染层实际输出')}</span></div>
    <div class="prop-row"><span class="prop-k">颜色</span><span class="prop-v"><span class="sw" style="--c:${ci.hex};display:inline-block;vertical-align:-4px;margin-right:6px"></span>${esc(ci.zh)}</span></div>
    <div class="prop-row"><span class="prop-k">所属模块</span><span class="prop-v">${moduleOf ? esc(labelOfModule(moduleOf, 'module')) : '未分组'}</span></div>
    <div class="prop-row"><span class="prop-k">连接</span><span class="prop-v">${esc(connText)}</span></div>
    ${mech ? `<div class="prop-row"><span class="prop-k">可转动</span><span class="prop-v">${esc(mech.label || mech.id)}（${esc(mech.type || '')}）</span></div>` : ''}
    ${(pendingDeleteConfirm && pendingDeleteConfirm.ids.join('|') === selectionIds.join('|')) ? `
    <div class="props-confirm-box" role="alert">
      <p class="props-confirm-msg">⚠️ 删除将断开 ${pendingDeleteConfirm.detached.length} 件连接</p>
      <div class="props-actions">
        <button data-prop="confirm-delete" class="btn danger">确认删除</button>
        <button data-prop="cancel-delete" class="btn">取消</button>
      </div>
    </div>` : `
    <div class="props-actions">
      <button data-prop="up">上移</button>
      <button data-prop="down">下移</button>
      <button data-prop="rotate">旋转90°</button>
      <button data-prop="duplicate" title="复制当前零件并放置 (Ctrl+D)">复制</button>
      <button data-prop="paint">换色</button>
      <button data-prop="return-to-tray">拆回待选区</button>
      <button data-prop="delete">删除</button>
    </div>`}
    <!-- 连接到别的零件时，单独的移动会被「不许留下悬空」判据拒绝。
         这里常驻一个显式断开入口：用户不必先撞一次失败提示才知道有这条路。
         仍走同一条 commitMove（breakConnections），穿模/悬空判据一条不少。 -->
    ${(deps.connections.length || independentDisconnectMode) ? `<div class="props-actions props-disconnect-actions">
      <button data-prop="disconnect" aria-pressed="${independentDisconnectMode ? 'true' : 'false'}" class="${independentDisconnectMode ? 'active' : ''}">${independentDisconnectMode ? '已独立断开' : '断开连接'}</button>
      <button data-prop="up-break">断开并上移</button>
      <button data-prop="down-break">断开并下移</button>
      <button data-prop="horiz-break" title="水平方向断开与周围零件的连接并独立移动 1 格">断开并水平移</button>
      <button data-prop="x-neg-break" title="断开连接并向 X-1 格独立移动">← X-1</button>
      <button data-prop="x-pos-break" title="断开连接并向 X+1 格独立移动">X+1 →</button>
      <button data-prop="z-neg-break" title="断开连接并向 Z-1 格独立移动">↑ Z-1</button>
      <button data-prop="z-pos-break" title="断开连接并向 Z+1 格独立移动">↓ Z+1</button>
    </div>` : ''}
    <details class="props-adv">
      <summary>高级（坐标与接口号）</summary>
      <dl>
        <dt>实例</dt><dd>${esc(id)}</dd>
        <dt>位置</dt><dd>x=${part.at[0]} y=${part.at[1]} z=${part.at[2]}</dd>
        <dt>朝向</dt><dd>${esc(part.up || '+y')} · ${Number(part.rot) || 0}°</dd>
        <dt>snot</dt><dd>${Number(part.snot) || 0}</dd>
        <dt>步骤</dt><dd>${Number(part.step) || 1}</dd>
      </dl>
    </details>`;
  bindPropActions();
}

function bindPropActions() {
  const host = $('#props-body');
  host.querySelectorAll('[data-prop]').forEach((b) => b.addEventListener('click', () => {
    const act = b.dataset.prop;
    const ids = selectionIds.slice();
    if (act === 'clear') { setSelectionIds([]); return; }
    if (act === 'return-to-tray') {
      returnPartToTray(ids);
      return;
    }
    if (act === 'horiz-break' || HORIZONTAL_BREAK_DIRS[act]) {
      attemptHorizontalDisconnect({
        ids: [ids[0]],
        offset: HORIZONTAL_BREAK_DIRS[act] || null,
        commitMove,
        notify,
      });
      renderProps();
      syncInPlaceBar();
      return;
    }
    if (act === 'disconnect') {
      independentDisconnectMode = !independentDisconnectMode;
      if (independentDisconnectMode) {
        assemblyUI?.setTool?.('move');
      }
      notify(independentDisconnectMode
        ? '已开启「独立断开」：可在画布上拖动平移此零件，或用操作条调整高度'
        : '已关闭独立断开模式');
      syncInPlaceBar();
      renderProps();
      return;
    }
    if (act === 'up' || act === 'down' || act === 'up-break' || act === 'down-break') {
      const dy = /up/.test(act) ? 1 : -1;
      const breakConnections = /-break$/.test(act) || Boolean(independentDisconnectMode);
      const dep = mouseDrag.dependencyOf(ids[0]);
      const moveIds = (dep.compIds.length > 1 && !breakConnections) ? dep.compIds : [ids[0]];
      const res = commitMove(moveIds, [0, dy, 0], { breakConnections });
      if (res.ok) {
        const verb = dy > 0 ? '上移' : '下移';
        notify(breakConnections ? `已断开并${verb} 1 片（${moveIds.length} 件）` : `已${verb} 1 片（${moveIds.length} 件）`);
      } else if (!breakConnections && res.canBreak) {
        // 与就地控件条同一处理：把「下一步」做成可点按钮，而不是只念一遍原因
        notify(res.reason, true, {
          label: '断开连接后移动',
          onClick: () => {
            const retry = commitMove(moveIds, [0, dy, 0], { breakConnections: true });
            if (retry.ok) notify(dy > 0 ? `已断开并上移 1 片（${moveIds.length} 件）` : `已断开并下移 1 片（${moveIds.length} 件）`);
            else notify(retry.reason || '断开后仍然放不下，已保持原样', true);
            renderProps();
          },
        });
      } else {
        notify(res.reason || '这个高度放不下，已保持原样', true);
      }
      renderProps();
      syncInPlaceBar();
      return;
    }
    if (act === 'rotate') {
      const p = (documentStore.modelSnapshot().parts || []).find((x) => x.id === ids[0]);
      if (!p) return;
      const next = ((Number(p.rot) || 0) + 90) % 360;
      const chk = previewRotation(ids[0], { rot: next });
      if (!chk.ok) { notify(chk.reason, true); return; }
      const res = documentStore.commitTransaction({ label: '旋转零件', ops: [{ op: 'set-pose', id: ids[0], rot: next }] });
      if (!res.ok) notify(res.errors?.[0]?.msg || '旋转没有通过校验', true);
      else notify(`已原地旋转到 ${next}°`);
      return;
    }
    if (act === 'duplicate') { duplicateSelectedPart(); return; }
    if (act === 'paint') { assemblyUI?.setTool?.('paint', { instantApply: true }); return; }
    if (act === 'delete') {
      const res = assemblyUI?.deleteSelection?.();
      if (res && res.reason === 'needs-confirmation') {
        pendingDeleteConfirm = { ids: ids.slice(), detached: res.detached || [] };
        renderProps();
        announceA11y(`警告：删除将导致 ${pendingDeleteConfirm.detached.length} 个零件失去连接，请确认删除`);
      }
      return;
    }
    if (act === 'confirm-delete') {
      if (pendingDeleteConfirm) {
        const delIds = pendingDeleteConfirm.ids.slice();
        pendingDeleteConfirm = null;
        const res = documentStore.commitTransaction({ label: '删除零件（确认断开）', ops: [{ op: 'remove-parts', ids: delIds }] });
        if (res.ok) {
          notify('已确认删除零件');
          announceA11y('零件已删除');
          setSelectionIds([]);
        } else {
          notify(res.errors?.[0]?.msg || '删除失败', true);
        }
      }
      return;
    }
    if (act === 'cancel-delete') {
      pendingDeleteConfirm = null;
      renderProps();
      announceA11y('已取消删除操作');
      return;
    }
  }));
}

/**
 * 未选中任何零件时状态条上的一句话提示（补充规范 §一 / UX §二）。
 *
 * 分两种情形，因为**空模型**与**有模型但没点中零件**的下一步动作完全不同：
 *   · 空模型（0 件）：唯一有意义的第一步是去零件库挑一件，再从待选区取出——
 *     旧文案「点一下零件选中，按住拖动可移动」对空模型是纯噪音，用户照着做点不到任何东西。
 *   · 有模型：先点选已有零件；同时提示还能从零件库继续挑。
 * 规格要求的措辞是「从零件库挑选零件，再从待选区取出搭建」，两种情形都保留这句。
 */
function emptyHint() {
  const n = (documentStore.modelSnapshot().parts || []).length;
  if (!n) return '还没有零件：从零件库挑选零件，再从待选区取出搭建';
  return '左键拖拽旋转视角 · 滚轮缩放 · 单击零件打开「断开连接 / 移动 / 旋转 / 拆回待选区」操作条';
}

/** 状态条：模式 / 当前选择 / 一条当下可执行的提示。 */
function syncStatusBar() {
  const mode = $('#sb-mode');
  const sel = $('#sb-selection');
  const hint = $('#sb-hint');
  if (!mode) return;
  const isPlay = document.body.dataset.mode === MODES.play;
  mode.textContent = isPlay ? '试玩' : '搭建';
  if (!selectionIds.length) {
    sel.textContent = '未选择';
    hint.textContent = placement.getState() === PLACEMENT_STATES.placingPreview
      ? '移到目标位置后单击落位 · Esc 取消'
      : isPlay ? '直接拖动活动件演示开合' : emptyHint();
    return;
  }
  if (selectionIds.length > 1) {
    const isModule = Boolean(treeState.moduleId);
    sel.textContent = isModule ? `模块：${labelOfModule(treeState.moduleId, 'module')} · ${selectionIds.length} 件` : `已选中 ${selectionIds.length} 件`;
    hint.textContent = isModule ? '点模块行清除选择' : 'Shift 点选增减 · 拖空白旋转';
    return;
  }
  const id = selectionIds[0];
  const p = (documentStore.modelSnapshot().parts || []).find((x) => x.id === id);
  sel.textContent = p ? `${id} · ${modelScene.partLabel(p)}` : id;
  hint.textContent = isPlay
    ? (jointDrag.jointForPart(id) ? '按住拖动可转动 · 松手提交' : '此零件为固定件')
    : '拖动平移（Shift 独立断开）· 操作条可旋转或拆回';
}

/** 选择集唯一写入口：同步场景、树、属性栏、状态条、就地控件条。 */
function setSelectionIds(ids) {
  const newIds = [...new Set(ids || [])];
  if (newIds.length !== 1 || newIds[0] !== selectionIds[0]) {
    independentDisconnectMode = false;
  }
  selectionIds = newIds;
  modelScene.setSelection(selectionIds.length <= 1 ? (selectionIds[0] || null) : selectionIds);
  events.emit(WORKBENCH_EVENTS.selectionChanged, { ids: selectionIds });
  sceneAdapter?.setSelectionVisual?.(selectionIds, { jointEdges: [] });
  assemblyUI?.setSelection?.(selectionIds, { silent: true });
  renderTree();
  renderProps();
  syncBomSelection();
  syncStatusBar();
  syncInPlaceBar();
  syncStageEmpty();

  const selId = selectionIds[0] || null;
  const o = selId ? modelScene.objOf(selId) : null;
  const card = $('#infocard');
  if (o) {
    const p = o.p, st = modelScene.S.steps[o.rank] || {};
    if (card) {
      card.innerHTML = `<div class="card-head"><div><div class="card-title">${esc(p.id)} · ${esc(p.part)}</div><div class="sub">${esc(p.part)} · ${esc(colorOf(p.color).zh)} · ${esc(p.id)}</div></div><button class="icon-btn" id="card-close" aria-label="关闭">×</button></div>
        <dl><dt>位置</dt><dd>[${(Array.isArray(p.at) ? p.at : []).join(', ')}]</dd><dt>步骤</dt><dd>第 ${(o.rank ?? 0) + 1} 步${st?.title ? ` · ${esc(st.title)}` : ''}</dd></dl>`;
      card.hidden = false;
      $('#card-close')?.addEventListener('click', () => setSelectionIds([]));
    }
    dispatchEvent(new CustomEvent('bk:select', { detail: p }));
  } else {
    if (card) card.hidden = true;
    dispatchEvent(new CustomEvent('bk:select', { detail: null }));
  }

  requestRender();
}

/**
 * 在给定屏幕点提交一次放置（放置预览期间的唯一落位入口）。
 * 点中某个候选的投影点就切到它，否则沿用当前候选。
 */
function commitPlacementAt(clientX, clientY) {
  const snap = placement.snapshot();
  const idx = candidateAt(snap, clientX, clientY);
  if (idx !== null && idx !== snap.activeIndex) placement.setActive?.(idx);
  let r;
  if (!snap.candidates || snap.candidates.length === 0) {
    if (snap.pointer?.at && typeof placement.commitLoose === 'function') {
      r = placement.commitLoose({ at: snap.pointer.at, rot: snap.pointer.rot ?? 0, up: snap.pointer.up || '+y' });
    } else if (typeof placement.placeOnGround === 'function') {
      r = placement.placeOnGround();
    } else {
      r = placement.commit();
    }
  } else {
    r = placement.commit();
  }
  if (r && r.ok === false) {
    notify(r.detail || '这个位置放不下，换个位置或换扣合点', true);
  }
  requestRender();
}

/**
 * 放置 HUD 的「空白区」也要能落位。
 *
 * HUD 是 z-index:5 的浮层，窄屏（390×844）下它压在画布中部：
 * 实测 tap 画布中心时 elementFromPoint 命中的是 `.wb-asm-hud`，
 * 指针事件根本到不了 canvas（pointerdown/up 一个都没触发），
 * 用户点了模型毫无反应。这里在 HUD 容器上补一条转发：
 * 点在 HUD 的**按钮/输入之外**就当作「落位」；
 * 点在按钮上仍然由按钮自己处理（确认/切换/取消）。
 */
$('#mount-hud').addEventListener('click', (e) => {
  if (placement.getState() !== PLACEMENT_STATES.placingPreview) return;
  const interactive = e.target.closest('button, input, select, textarea, a, [role="button"]');
  if (interactive) return;                    // 按钮自己的职责
  commitPlacementAt(e.clientX, e.clientY);
});

/**
 * 点击位置命中了哪个候选（返回下标；没命中任何候选返回 null）。
 *
 * 候选吸附点在世界坐标里，屏幕投影成一个个圆点。用户点在某个候选的 40px 半径内
 * 就认为「我要放这里」；否则保持当前候选（语义是「就在你现在看到的位置落位」）。
 */
function candidateAt(snap, clientX, clientY) {
  const list = snap?.candidates || [];
  if (!list.length) return null;
  let best = null;
  let bestD = 40;                      // px
  for (let i = 0; i < list.length; i += 1) {
    const at = list[i]?.at || list[i]?.part?.at;
    if (!Array.isArray(at)) continue;
    const p = projectWorldToClient(at[0], at[1], at[2]);
    const d = Math.hypot(p.x - clientX, p.y - clientY);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

canvas.addEventListener('pointercancel', (e) => {
  // 失去指针捕获（触摸中断、系统夺走指针）：取消拖动且**不补提交**
  if (dragPartPending) {
    dragPartPending = null;
    mouseDrag.cancel();
    dragHud.hide();
    reenableControls();
    notify('已取消拖动（没有提交改动）');
    e.preventDefault();
    return;
  }
  if (jointDrag.active) {
    jointDrag.cancel();
    reenableControls();
    notify('已取消关节拖动（没有提交改动）');
    e.preventDefault();
  }
});

canvas.addEventListener('contextmenu', (e) => {
  if (placement.getState() === PLACEMENT_STATES.placingPreview) {
    e.preventDefault();
    if (lastRightDragDist <= 4) placement.cancel();
    lastRightDragDist = 0;
  }
});

function isTypingTarget(t) {
  return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 's') {
    e.preventDefault();
    if (els.name && document.activeElement === els.name) {
      const typed = String(els.name.value ?? '').trim() || '未命名搭建';
      if (typed !== documentStore.getSnapshot().name) documentStore.setName(typed);
    }
    void draftCtrl.saveNow({ notifyOnSuccess: true });
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key || '').toLowerCase() === 'd') {
    if (document.body.dataset.view === 'workbench' && !inPlayMode() && selectionIds.length === 1 && !isTypingTarget(e.target)) {
      e.preventDefault();
      duplicateSelectedPart();
      return;
    }
  }
  if (document.querySelector('.confirm:not([hidden])')) return;
  if (e.code === 'Space' && !isTypingTarget(e.target)) e.preventDefault();
  // 试玩模式 + 选中了活动件：方向键微调该关节（与拖动/滑块走同一个 requestJointValue）
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !isTypingTarget(e.target) && inPlayMode()) {
    const hit = selectionIds.length ? jointDrag.jointForPart(selectionIds[0]) : null;
    if (hit) {
      const mech = (documentStore.modelSnapshot().mechanisms || []).find((m) => m.id === hit.jointId);
      const cur = modelScene.jointValues()[hit.jointId] ?? 0;
      // 步长：hinge 5°、slide 0.1 格（与滑块 step 同量级，不新造一套刻度）
      const step = mech && mech.type === 'slide' ? 0.1 : 5;
      const next = cur + (e.key === 'ArrowRight' ? step : -step);
      e.preventDefault();
      requestJointValue(hit.jointId, next, { commit: true });
      return;
    }
  }
  // 关节拖动中按 Esc：取消并退回起点，且松手时不得补提交（jointDrag.cancel 后 end 是空操作）
  if (e.key === 'Escape' && jointDrag.active) {
    e.preventDefault();
    jointDrag.cancel();
    reenableControls();
    notify('已取消关节拖动（没有提交改动）');
    return;
  }
  // 零件直接拖动中按 Esc：回原状态，历史不增加
  if (e.key === 'Escape' && dragPartPending) {
    e.preventDefault();
    dragPartPending = null;
    mouseDrag.cancel();
    dragHud.hide();
    reenableControls();
    notify('已取消拖动（没有提交改动）');
    return;
  }
  // ── 键盘画布完整交互通道（PRD §9 / P1）──
  if (!isTypingTarget(e.target)) {
    // 方向键：候选位切换 / 模型零件连续点选
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) && !inPlayMode()) {
      if (placement.getState() === PLACEMENT_STATES.placingPreview) {
        e.preventDefault();
        const dir = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
        placement.nextCandidate(dir);
        const snap = placement.snapshot?.();
        const cands = snap?.candidates || [];
        const idx = snap?.activeIndex ?? 0;
        announceA11y(`放置候选 ${idx + 1}/${cands.length}`);
        return;
      }
      if (document.activeElement === canvas || document.activeElement === document.body) {
        const model = documentStore.modelSnapshot();
        const parts = model.parts || [];
        if (parts.length > 0) {
          e.preventDefault();
          let nextIdx = 0;
          if (selectionIds.length > 0) {
            const curIdx = parts.findIndex((p) => p.id === selectionIds[0]);
            const delta = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
            nextIdx = (curIdx + delta + parts.length) % parts.length;
          }
          const nextPart = parts[nextIdx];
          selectInScene(nextPart.id);
          const def = cat.parts[nextPart.part] || null;
          const nm = partDisplayName(def, nextPart.part);
          announceA11y(`已选中零件：${nm.primary || nextPart.part}（${nextPart.id}），第 ${nextIdx + 1} 件，共 ${parts.length} 件`);
          return;
        }
      }
    }
    // Enter：放置确认 / 待确认删除执行
    if (e.key === 'Enter') {
      if (placement.getState() === PLACEMENT_STATES.placingPreview) {
        e.preventDefault();
        e.stopPropagation();
        const snap = placement.snapshot?.();
        if ((!snap?.candidates || snap.candidates.length === 0) && typeof placement.placeOnGround === 'function') {
          placement.placeOnGround();
        } else {
          placement.commit();
        }
        announceA11y('零件已放置');
        return;
      }
      if (pendingDeleteConfirm) {
        e.preventDefault();
        e.stopPropagation();
        const delIds = pendingDeleteConfirm.ids.slice();
        pendingDeleteConfirm = null;
        const res = documentStore.commitTransaction({ label: '删除零件（确认断开）', ops: [{ op: 'remove-parts', ids: delIds }] });
        if (res.ok) {
          notify('已确认删除零件');
          announceA11y('零件已删除');
          setSelectionIds([]);
        }
        return;
      }
    }
    // Escape：放置取消 / 删除确认取消 / 选择集清空
    if (e.key === 'Escape') {
      if (placement.getState() !== PLACEMENT_STATES.idle) {
        e.preventDefault();
        e.stopPropagation();
        placement.cancel();
        announceA11y('已取消放置');
        return;
      }
      if (pendingDeleteConfirm) {
        e.preventDefault();
        e.stopPropagation();
        pendingDeleteConfirm = null;
        renderProps();
        announceA11y('已取消删除操作');
        return;
      }
      if (selectionIds.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setSelectionIds([]);
        announceA11y('已取消选择');
        return;
      }
    }
    // Delete / Backspace：删除当前选中件
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selectionIds.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const res = assemblyUI?.deleteSelection?.();
        if (res && res.reason === 'needs-confirmation') {
          pendingDeleteConfirm = { ids: selectionIds.slice(), detached: res.detached || [] };
          renderProps();
          announceA11y(`警告：删除将断开 ${pendingDeleteConfirm.detached.length} 个零件失去连接，按 Enter 确认删除，按 Esc 取消`);
        } else if (res && res.ok) {
          announceA11y('零件已删除');
        }
        return;
      }
    }
    if (e.key === 'Tab' && placement.getState() === PLACEMENT_STATES.placingPreview) {
      e.preventDefault();
      placement.nextCandidate(e.shiftKey ? -1 : 1);
      return;
    }
  }
}, { capture: true });


/**
 * 触摸导航（任务流 A-2）：画布上**双指竖向**拖动 = 滚页面；单指拖动 = 转模型。
 *
 * 为什么需要这条通道：画布是 `touch-action:none`（单指要能转相机，就必须关掉浏览器手势），
 * 于是浏览器**接管不了**画布上的任何滚动。实测 390×844 竖屏：单指上滑既不转也不滚
 * （OrbitControls 的 rotate 在这个角度下几乎无画面变化），彻底"卡住"。
 * 而唯一能到达展示区的办法此前是双指滑动 —— 一个完全没有提示的隐蔽手势。
 *
 * 现在把它变成**明确且有文案**的第二条通道：
 *   · 单指（1 个触点）：交给 OrbitControls 旋转模型，行为不变；
 *   · 双指（≥2 触点）竖向位移：滚页面（与滚动入口、滚轮同一条路径：直接改 scrollY）；
 *   · 该通道在**任何模式**下都生效（搭建/试玩/展示都能用），因为它只改文档滚动。
 *
 * 实现要点：
 *   · 用 pointer 事件（触摸/鼠标统一），不用 touch 事件，避免两套坐标；
 *   · 双指期间把 OrbitControls 关掉（否则它会把两指当成 pan/zoom，模型跟着乱动）；
 *     触点回到 1 个时不自动恢复——那会是"手指还没离开就又开始转"，等全部抬起再说；
 *   · 位移 → 滚动量用 1:1（手指移动多少像素，页面滚多少），不做加速度，避免"滑多了"。
 */
const touchScroll = (() => {
  const pts = new Map();          // pointerId → { x, y }
  let active = false;             // 当前手势是否是「双指滚页面」
  let lastY = 0;
  let startScrollY = 0;

  const twoFingerCentroidY = () => {
    let sum = 0;
    let n = 0;
    for (const p of pts.values()) { sum += p.y; n += 1; }
    return n ? sum / n : 0;
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size >= 2 && !active) {
      active = true;
      // 双指落下 = 这次手势归页面滚动，相机不动
      lastY = twoFingerCentroidY();
      startScrollY = window.scrollY;
      suspendControls();
      try { canvas.setPointerCapture?.(e.pointerId); } catch { /* 不支持捕获 */ }
    }
  }, { capture: true });

  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse') return;
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!active) return;
    const cy = twoFingerCentroidY();
    const dy = lastY - cy;              // 手指上移（cy 变小）→ dy 为正 → 页面往下滚
    if (!dy) return;
    lastY = cy;
    // 1:1 直接改 scrollY：与滚轮/滚动入口走同一个 scroll 事件路径，
    // 过渡、latch、展示进入全部由既有逻辑处理，不另写一套导航。
    window.scrollTo({ top: Math.max(0, window.scrollY + dy), behavior: 'auto' });
    e.preventDefault();
  }, { capture: false });

  const release = (e) => {
    if (e && e.pointerType === 'mouse') return;
    if (e) pts.delete(e.pointerId);
    else pts.clear();
    if (active && pts.size < 2) {
      active = false;
      // 双指手势结束后**不立刻**恢复相机：等所有手指抬起（否则剩下那根手指会突然开始转模型）
      if (pts.size === 0) reenableControls();
    } else if (pts.size === 0) {
      reenableControls();
    }
  };
  canvas.addEventListener('pointerup', release, { capture: true });
  canvas.addEventListener('pointercancel', release, { capture: true });
  addEventListener('blur', () => { pts.clear(); if (active) { active = false; reenableControls(); } });

  return {
    get active() { return active; },
    get pointers() { return pts.size; },
    /** QA 只读：本次手势实际滚了多少 */
    get scrolledBy() { return window.scrollY - startScrollY; },
  };
})();
window.__bkTouchScroll = touchScroll;

// ══════════════════════════════════════ 模型重建
/**
 * 重建场景（模型变了就重建）。
 *
 * `keepCurJoints`：要把哪些关节的**当前显示姿态**保留成重建后的渲染起点。
 * 关节命令提交后会经过这里重建场景；如果 cur 和 target 都设成新值，
 * 开合动画在启动的同一帧就结束了（审阅方复现：点击后 0→95，之后 10 帧全 95）。
 * 由调用方（requestJointValue）把提交前的 `jointDisplayValue` 传进来。
 */
let reviewWizard = null;
function afterCommitRefresh({ keepCurJoints = null } = {}) {
  /**
   * 换模型 / 撤销 / 重做之后，任何**基于旧模型**的候选求解都必须立刻作废。
   *
   * 用户要求：「旧结果不得回填新会话」。渐进枚举的批次是异步排队的，
   * 若不作废，下一批会拿旧 cursor 继续在**新模型**上算——扫描位置完全错位，
   * 结果既不属于旧会话也不属于新会话。`resetToIdle` 内部会 invalidateScan()。
   * 只在确实处于预览态时收尾，避免把用户正常的搭建状态清掉。
   */
  if (placement.getState() !== PLACEMENT_STATES.idle) placement.resetToIdle({ silent: true });
  const m = documentStore.modelSnapshot();
  modelScene.load(m, { keepView: true, keepCur: keepCurJoints });
  sceneAdapter.showAll();
  scheduleAudit();
  updateExplodeNote();

  /**
   * 换模型之后，旧的 selectionIds / treeState.moduleId 可能指向**新模型里不存在**的 id。
   * 旧实现只在渲染时按 id 查找（查不到就静默跳过），于是左侧结构树继续显示上一个模型
   * 的模块底稿：实测「新建空白」后树里仍是「底板 1 / 前院 6 / 室内家具 3 / 墙体 52」，
   * 打开 60239 警车后树里仍是林间小屋的 75 件——因为树的数据源在 renderTree 里
   * 用的是 modelScene.S（已是新模型），但 selectionIds 还留着旧 id，
   * 而 renderTree 只在 setSelectionIds 里被调用，换模型这条路径压根没调它。
   *
   * 所以这里必须做两件事，缺一不可：
   *   1. 把选择集与模块选择**裁剪到新模型**（旧 id 直接丢弃，不做猜测映射）；
   *   2. 主动重渲染树/属性/状态条，不等用户再点一下。
   * 裁剪放在渲染之前，避免「先按旧 id 渲染出一行幽灵再被下一次点击刷掉」。
   */
  const liveIds = new Set((m.parts || []).map((p) => p.id));
  const keptSel = selectionIds.filter((id) => liveIds.has(id));
  if (keptSel.length !== selectionIds.length) selectionIds = keptSel;
  if (treeState.moduleId && !modelScene.S.plan?.mods?.has(treeState.moduleId)) treeState.moduleId = null;

  if (els.name) els.name.value = documentStore.getSnapshot().name;
  renderDisplay();
  // 树与空态/撤销重做按钮先刷新；BOM/属性/状态条/就地条由紧随其后的 selectionChanged 统一刷新
  renderTree();
  syncStageEmpty();
  syncUndoRedo();
  reviewWizard?.render();
  showcaseMotion?.rebuild(modelScene, cat);
  syncMotionBtn();
  fitLightingToScene();
  events.emit(WORKBENCH_EVENTS.selectionChanged, { ids: selectionIds });
  // 预览已在函数入口被 resetToIdle 收尾（模型已换，旧候选必然过期），这里只清画面
  sceneAdapter.clearPlacementPreview();
  requestRender();
}

function validityOf(snap) {
  if (!snap || !snap.candidates?.length) return null;
  const errs = snap.errors || [];
  if (errs.some((e) => e.code === 'collision')) return 'collision';
  if (errs.some((e) => e.code === 'interface-occupied')) return 'occupied';
  if (errs.some((e) => /unsupported/.test(e.code))) return 'unsupported';
  return 'ok';
}

// ══════════════════════════════════════ 顶栏
function setSaveState(status) {
  const el = els.saveState;
  el.className = `tb-state${status === 'saving' ? ' is-saving' : status === 'failed' ? ' is-failed' : ''}`;
  el.querySelector('span').textContent = status === 'saving' ? '正在保存' : status === 'failed' ? '保存失败' : '已保存';
  el.querySelector('.ico').innerHTML = status === 'failed'
    ? '<path d="M12 8v5M12 16.5v.5"/>'
    : status === 'saving' ? '<path d="M12 5v5l3 2"/>' : '<path d="M5 13l4 4L19 7"/>';
}

let restoringBootDraft = false;
let bootRestoredDraft = null;
function draftViewSnapshot() {
  const snap = cameraSnapshot();
  return { ...(snap.view || {}), position: snap.position, target: snap.target, zoom: snap.zoom };
}
function applyDraftExtras(draft) {
  if (!draft) return false;
  if (draft.joints) {
    for (const [id, v] of Object.entries(draft.joints)) {
      modelScene.setJoint(id, v);
      const mm = modelScene.S.mechs.find((x) => x.m.id === id);
      if (mm) mm.target = v;
    }
  }
  const v = draft.view;
  if (v && Array.isArray(v.position) && v.position.length === 3 && Array.isArray(v.target) && v.target.length === 3) {
    camera.position.fromArray(v.position);
    controls.target.fromArray(v.target);
    if (Number.isFinite(v.zoom)) { camera.zoom = v.zoom; camera.updateProjectionMatrix(); }
    controls.update();
    userMoved.v = true;
    requestRender();
    return true;
  }
  return false;
}

const draftCtrl = createDraftStore({
  idb,
  documentStore,
  tray,
  draftViewSnapshot,
  setSaveState: (...a) => setSaveState(...a),
  notify: (...a) => notify(...a),
});

addEventListener('beforeunload', (e) => {
  const snap = documentStore.getSnapshot();
  if (!shouldWarnBeforeUnload({
    dirty: snap.dirty,
    saveStatus: snap.status,
    hasPendingSaveTimer: draftCtrl.hasPendingTimer,
    photoUnsynced: photoHasUnsyncedMask(PW?.photos),
  })) return;
  e.preventDefault();
  e.returnValue = '';
});

const { download, toast } = createViewerIO({
  $, els, documentStore, tray, placement, requestRender, userMoved, VIEW,
  booting,
  cameraSnapshot: () => cameraSnapshot(),
  draftViewSnapshot,
  applyDraftExtras,
  onManualSave: () => draftCtrl.saveNow(),
  onDocumentReplaced: (draft) => {
    draftCtrl.resetNewDocument();
    if (draft?.docId) draftCtrl.applyRestoredMeta(draft);
  },
  setSaveState: (...a) => setSaveState(...a),
  notify: (...a) => notify(...a),
  loadModel: (...a) => loadModel(...a),
  loadPhotos: (...a) => loadPhotos(...a),
  candidateAt: (...a) => candidateAt(...a),
  afterCommitRefresh: (...a) => afterCommitRefresh(...a),
  setView: (...a) => setView(...a),
});

// ══════════════════════════════════════ 模式
function setMode(mode) {
  if (booting()) {
    if (mode === 'book' || mode === 'display') {
      bootReady.then(() => setMode(mode), () => {});
      return;
    }
    notify('模型正在载入，完成后再切换模式', true);
    return;
  }
  if (mode === 'display') {
    gotoDisplay3d();
    return;
  }
  if (mode === 'book') {
    latchDisplay = true;
    document.body.dataset.view = 'display';
    nav.state = NAV.display3d;
    syncViewVisualMode(true);
    setDisplayMode('book');
    return;
  }
  if (document.body.dataset.view === 'display') backToBuild();
  const m = mode === MODES.play ? MODES.play : MODES.build;
  assemblyUI?.setMode(m);
  els.badge.textContent = m === MODES.play ? '试玩模式' : '搭建模式';
  document.body.dataset.mode = m;
  syncGlobalModeSwitch('build', { animate: true });
  // 切换后给一句对应提示（规格要求）；状态条与就地控件条同步刷新
  notify(m === MODES.play ? '试玩模式：直接拖动活动件演示开合' : '搭建模式：点一下选中，按住拖动可移动');
  syncStatusBar();
  syncInPlaceBar();
  syncStageEmpty();
  renderProps();
}
document.querySelectorAll('#global-mode-seg button[data-mode]').forEach((b) => {
  b.addEventListener('click', () => setMode(b.dataset.mode));
});
$('#btn-play-mode')?.addEventListener('click', () => {
  const isPlay = document.body.dataset.view !== 'display' && document.body.dataset.mode === MODES.play;
  setMode(isPlay ? MODES.build : MODES.play);
});

// ══════════════════════════════════════ 展示区事件
$('#first').innerHTML = ICON.first;
$('#prev').innerHTML = ICON.prev;
$('#next').innerHTML = ICON.next;
$('#last').innerHTML = ICON.last;
$('#play').innerHTML = ICON.play;
$('#btn-reset').innerHTML = ICON.reset;

$('#first').addEventListener('click', () => { togglePlay(false); goStep(0); });
$('#prev').addEventListener('click', () => { togglePlay(false); goStep(modelScene.S.stepIdx - 1); });
$('#next').addEventListener('click', () => { togglePlay(false); goStep(modelScene.S.stepIdx + 1); });
$('#last').addEventListener('click', () => { togglePlay(false); goStep(modelScene.S.steps.length - 1, false); });
$('#play').addEventListener('click', () => togglePlay());
function syncBottomBarMode(forceMode) {
  const bar = $('#stepbar');
  if (!bar) return 'step';
  const mode = forceMode === 'explode' || forceMode === 'step' ? forceMode : (bar.dataset.barMode === 'explode' ? 'explode' : 'step');
  bar.dataset.barMode = mode;
  document.querySelectorAll('[data-bar-tab]').forEach((t) => {
    t.setAttribute('aria-pressed', t.dataset.barTab === mode ? 'true' : 'false');
  });
  document.querySelectorAll('[data-emode]').forEach((b) => {
    b.setAttribute('aria-pressed', mode === 'explode' && b.dataset.emode === modelScene.S.emode ? 'true' : 'false');
  });
  const modeLbl = $('#explode-mode-label');
  if (modeLbl) modeLbl.textContent = modelScene.S.emode === 'module' ? '按模块展开' : '按零件展开';
  const resetBtn = $('#btn-explode-reset');
  if (resetBtn) resetBtn.hidden = !(modelScene.S.explode.target > 1e-4);
  renderModules();
  if (forceMode === 'explode' || forceMode === 'step') syncChromeHeights();
  return mode;
}
function resetExplodeToZero({ targetBarMode } = {}) {
  modelScene.S.explode.target = 0;
  modelScene.S.hiModule = null;
  if ($('#explode')) { $('#explode').value = '0'; paintRange($('#explode')); }
  if ($('#explode-val')) $('#explode-val').textContent = '0%';
  modelScene.computeExplodeTargets(false);
  updateExplodeNote();
  modelScene.refreshLook();
  if (modelScene.S.xray) updateXrayBoxes();
  fitLightingToScene();
  fitCurrent();
  syncBottomBarMode(targetBarMode);
}
$('#step-range').addEventListener('input', (e) => { togglePlay(false); goStep(+e.target.value, false); });
$('#btn-reset').addEventListener('click', () => { showcaseMotion?.stop?.({ immediate: true }); syncMotionBtn(); userMoved.v = false; setView(...VIEW, 1, true); });
$('#btn-explode-reset')?.addEventListener('click', () => {
  markDisplayActivity();
  resetExplodeToZero({ targetBarMode: 'explode' });
});
document.querySelectorAll('[data-bar-tab="step"]').forEach((b) => b.addEventListener('click', () => {
  markDisplayActivity();
  if (modelScene.S.explode.target > 0 || modelScene.S.hiModule) {
    resetExplodeToZero({ targetBarMode: 'step' });
  } else {
    syncBottomBarMode('step');
  }
}));
$('#explode').addEventListener('input', (e) => {
  showcaseMotion?.stop({ immediate: true });
  syncMotionBtn();
  markDisplayActivity();
  modelScene.S.explode.target = +e.target.value / 100;
  modelScene.computeExplodeTargets(false);
  $('#explode-val').textContent = `${e.target.value}%`;
  updateExplodeNote();
  syncBottomBarMode(+e.target.value > 0 ? 'explode' : undefined);
  if (modelScene.S.xray) updateXrayBoxes();
  fitLightingToScene();
  fitCurrent();
});
document.querySelectorAll('[data-emode]').forEach((b) => b.addEventListener('click', () => {
  if (b.disabled) return;
  togglePlay(false);
  showcaseMotion?.stop({ immediate: true });
  syncMotionBtn();
  markDisplayActivity();
  modelScene.S.emode = b.dataset.emode;
  if (modelScene.S.emode !== 'module') modelScene.S.hiModule = null;
  if (modelScene.S.explode.target === 0) {
    modelScene.S.explode.target = 0.7;
    $('#explode').value = '70';
    paintRange($('#explode'));
    $('#explode-val').textContent = '70%';
  }
  modelScene.computeExplodeTargets(false);
  updateExplodeNote();
  syncBottomBarMode('explode');
  modelScene.refreshLook();
  if (modelScene.S.xray) updateXrayBoxes();
  fitLightingToScene();
  fitCurrent();
}));
document.querySelectorAll('[data-bomtab]').forEach((b) => b.addEventListener('click', () => { display.bomTab = b.dataset.bomtab; renderBom(); }));
$('#global-mode-seg')?.addEventListener('animationend', (e) => {
  if (e.animationName === 'bkLiquidGlide') {
    e.currentTarget.classList.remove('is-liquid-glide');
  }
});
for (const k of ['highlight', 'fade', 'status']) {
  $(`#opt-${k}`).addEventListener('change', (e) => {
    modelScene.S.opts[k] = e.target.checked;
    modelScene.refreshLook();
    if (k === 'status') $('#legend').hidden = !e.target.checked;
  });
}
if (LDRAW) {
  $('#opt-geom-wrap').hidden = false;
  $('#opt-geom').checked = LDRAW_ON;
  $('#opt-geom').addEventListener('change', (e) => {
    // 用户显式勾选应当说了算：同时维护全局旗标，否则 stage 与缩略图/详情会分叉
    // （forceParam 只读旗标，见 editor/display-geometry.js）。
    window.__GEOM_PARAM__ = !e.target.checked;
    modelScene.setGeomEnabled(e.target.checked);
    afterCommitRefresh();
    notify(e.target.checked ? '已切换 LDraw 真实几何' : '已切回参数化几何');
  });
}
// 返回搭建（展示栏兼容入口）
$('#btn-back-build')?.addEventListener('click', () => backToBuild());

// ── 光影控制面板、透视按钮、行驶演示与展示侧栏收起
let activeSliderId = null;
for (const id of ['light-az', 'light-el', 'light-int']) {
  const el = $(`#${id}`);
  el?.addEventListener('pointerdown', () => { activeSliderId = id; });
  el?.addEventListener('pointerup', () => { if (activeSliderId === id) activeSliderId = null; });
  el?.addEventListener('blur', () => { if (activeSliderId === id) activeSliderId = null; });
}
function syncLightingReadout(st) {
  if (!st) return;
  const azEl = $('#light-az');
  const elEl = $('#light-el');
  const intEl = $('#light-int');
  if (azEl && activeSliderId !== 'light-az') { azEl.value = String(st.azimuth); paintRange(azEl); }
  if (elEl && activeSliderId !== 'light-el') { elEl.value = String(st.elevation); paintRange(elEl); }
  const intPct = Math.round(st.intensity * 100);
  if (intEl && activeSliderId !== 'light-int') { intEl.value = String(intPct); paintRange(intEl); }
  if ($('#val-light-az')) $('#val-light-az').textContent = `${st.azimuth}°`;
  if ($('#val-light-el')) $('#val-light-el').textContent = `${st.elevation}°`;
  if ($('#val-light-int')) $('#val-light-int').textContent = `${intPct}%`;
  if ($('#light-angle-readout')) $('#light-angle-readout').textContent = `${st.azimuth}° / ${st.elevation}°`;
}
function syncLightingUI() {
  if (!lightingRig) return;
  const st = lightingRig.getState();
  document.querySelectorAll('[data-light-preset]').forEach((btn) => {
    btn.setAttribute('aria-pressed', btn.dataset.lightPreset === st.preset ? 'true' : 'false');
  });
  syncLightingReadout(lightingRig.getCurState?.() || st);
  if ($('#light-shadows')) $('#light-shadows').checked = Boolean(st.shadows);
}
function setDisplayPanelCollapsed(collapsed) {
  document.body.classList.toggle('is-display-panel-collapsed', Boolean(collapsed));
  const btn = $('#btn-panel-toggle');
  if (btn) {
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    btn.textContent = collapsed ? '展开侧栏' : '收起侧栏';
  }
  requestAnimationFrame(() => {
    if (document.body.dataset.view === 'display' && display.mode === '3d') {
      fitCurrent();
    } else {
      refitForDisplayContainer();
    }
  });
  requestRender();
}
$('#btn-cutaway')?.addEventListener('click', () => {
  markDisplayActivity();
  modelScene.setCutaway?.(!modelScene.S.cutaway);
  syncCutawayBtn();
  requestRender();
});
$('#btn-motion')?.addEventListener('click', () => {
  markDisplayActivity();
  if (!showcaseMotion) return;
  if (showcaseMotion.getState().running) {
    showcaseMotion.stop();
  } else {
    if (modelScene.S.stepIdx !== modelScene.S.steps.length - 1) goStep(modelScene.S.steps.length - 1, false);
    if (modelScene.S.explode.target > 0) resetExplodeToZero({ targetBarMode: 'step' });
    else syncBottomBarMode('step');
    showcaseMotion.replay();
  }
  syncMotionBtn();
  requestRender();
});
$('#btn-motion-mute')?.addEventListener('click', () => {
  markDisplayActivity();
  if (!showcaseMotion) return;
  showcaseMotion.setMuted(!showcaseMotion.getState().muted);
  syncMotionBtn();
});
$('#btn-panel-toggle')?.addEventListener('click', () => {
  markDisplayActivity();
  setDisplayPanelCollapsed(!document.body.classList.contains('is-display-panel-collapsed'));
});
function setActivePanelModulePill(targetId) {
  document.querySelectorAll('#panel .panel-mod-pill[data-panel-target]').forEach((pill) => {
    pill.setAttribute('aria-current', pill.dataset.panelTarget === targetId ? 'true' : 'false');
  });
}
function syncReviewWizardModulePill() {
  const sec = $('#review-wizard-sec');
  const pill = document.querySelector('#panel .panel-mod-pill[data-panel-target="review-wizard-sec"]');
  if (pill && sec) pill.hidden = Boolean(sec.hidden);
}
document.querySelectorAll('#panel .panel-mod-pill[data-panel-target]').forEach((pill) => {
  pill.addEventListener('click', () => {
    markDisplayActivity();
    const targetId = pill.dataset.panelTarget;
    if (document.body.classList.contains('is-display-panel-collapsed')) {
      setDisplayPanelCollapsed(false);
    }
    if (targetId === 'photo-sec') {
      const photoBody = $('#photo-sec-body');
      const photoToggle = $('#photo-sec-toggle');
      if (photoBody?.classList.contains('is-collapsed')) {
        photoBody.classList.remove('is-collapsed');
        if (photoToggle) photoToggle.setAttribute('aria-expanded', 'true');
      }
    }
    setActivePanelModulePill(targetId);
    const sec = document.getElementById(targetId);
    sec?.scrollIntoView?.({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
  });
});
const panelEl = $('#panel');
if (panelEl) {
  let panelScrollRaf = 0;
  panelEl.addEventListener('scroll', () => {
    if (panelScrollRaf) return;
    panelScrollRaf = requestAnimationFrame(() => {
      panelScrollRaf = 0;
      const topLine = panelEl.getBoundingClientRect().top + 56;
      let bestId = 'lighting-sec';
      let bestDist = Infinity;
      document.querySelectorAll('#panel .panel-mod-pill[data-panel-target]').forEach((pill) => {
        if (pill.hidden) return;
        const sec = document.getElementById(pill.dataset.panelTarget);
        if (!sec || sec.hidden) return;
        const rect = sec.getBoundingClientRect();
        const dist = Math.abs(rect.top - topLine);
        if (rect.top <= topLine + 40 && dist < bestDist) {
          bestDist = dist;
          bestId = pill.dataset.panelTarget;
        }
      });
      setActivePanelModulePill(bestId);
    });
  }, { passive: true });
}

// ── 搭建态右侧模块化侧栏（与展示侧栏 #panel 对称）
function setWbPanelCollapsed(collapsed) {
  document.body.classList.toggle('is-wb-panel-collapsed', Boolean(collapsed));
  const btn = $('#btn-wb-panel-toggle');
  if (btn) {
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    btn.textContent = collapsed ? '展开侧栏' : '收起侧栏';
  }
}
function setWbMobileDrawerMinimized(minimized) {
  document.body.classList.toggle('is-wb-mobile-min', Boolean(minimized));
  requestAnimationFrame(() => syncChromeHeights());
}
function syncPropsPillBadge() {
  const pill = document.querySelector('#wb-panel .panel-mod-pill[data-wb-target="wb-props-sec"]');
  if (!pill) return;
  const n = selectionIds.length;
  pill.classList.toggle('has-selection', n > 0);
  let badge = pill.querySelector('.pill-badge');
  if (n > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'pill-badge';
      pill.appendChild(badge);
    }
    badge.textContent = String(n);
  } else if (badge) {
    badge.remove();
  }
}
const wbMobileMq = typeof matchMedia === 'function' ? matchMedia('(max-width: 767px)') : null;
if (wbMobileMq?.matches) setWbMobileDrawerMinimized(true);
wbMobileMq?.addEventListener?.('change', (ev) => {
  setWbMobileDrawerMinimized(Boolean(ev.matches));
});
$('#btn-wb-panel-toggle')?.addEventListener('click', () => {
  setWbPanelCollapsed(!document.body.classList.contains('is-wb-panel-collapsed'));
});
function setActiveWbModulePill(targetId) {
  document.querySelectorAll('#wb-panel .panel-mod-pill[data-wb-target]').forEach((pill) => {
    pill.setAttribute('aria-current', pill.dataset.wbTarget === targetId ? 'true' : 'false');
  });
}
document.querySelectorAll('#wb-panel .panel-mod-pill[data-wb-target]').forEach((pill) => {
  pill.addEventListener('click', () => {
    const targetId = pill.dataset.wbTarget;
    if (document.body.classList.contains('is-wb-panel-collapsed')) {
      setWbPanelCollapsed(false);
    }
    if (wbMobileMq?.matches) {
      const wasMin = document.body.classList.contains('is-wb-mobile-min');
      const alreadyCur = pill.getAttribute('aria-current') === 'true';
      if (!wasMin && alreadyCur) {
        setWbMobileDrawerMinimized(true);
        return;
      }
      if (wasMin) setWbMobileDrawerMinimized(false);
    }
    setActiveWbModulePill(targetId);
    const sec = document.getElementById(targetId);
    sec?.scrollIntoView?.({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
  });
});
const wbPanelEl = $('#wb-panel');
if (wbPanelEl) {
  let wbScrollRaf = 0;
  wbPanelEl.addEventListener('scroll', () => {
    if (wbScrollRaf) return;
    wbScrollRaf = requestAnimationFrame(() => {
      wbScrollRaf = 0;
      const topLine = wbPanelEl.getBoundingClientRect().top + 56;
      let bestId = 'wb-tools-sec';
      let bestDist = Infinity;
      document.querySelectorAll('#wb-panel .panel-mod-pill[data-wb-target]').forEach((pill) => {
        if (pill.hidden) return;
        const sec = document.getElementById(pill.dataset.wbTarget);
        if (!sec || sec.hidden) return;
        const rect = sec.getBoundingClientRect();
        const dist = Math.abs(rect.top - topLine);
        if (rect.top <= topLine + 40 && dist < bestDist) {
          bestDist = dist;
          bestId = pill.dataset.wbTarget;
        }
      });
      setActiveWbModulePill(bestId);
    });
  }, { passive: true });
}
const rwSecEl = $('#review-wizard-sec');
if (rwSecEl) {
  syncReviewWizardModulePill();
  new MutationObserver(syncReviewWizardModulePill).observe(rwSecEl, {
    attributes: true,
    attributeFilter: ['hidden'],
  });
}
$('#btn-light-focus')?.addEventListener('click', () => {
  markDisplayActivity();
  if (document.body.classList.contains('is-display-panel-collapsed')) {
    setDisplayPanelCollapsed(false);
  }
  setActivePanelModulePill('lighting-sec');
  $('#lighting-sec')?.scrollIntoView?.({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'start' });
});
let envSwitchTimer = 0;
document.querySelectorAll('[data-light-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    markDisplayActivity();
    const id = btn.dataset.lightPreset;
    if (!LIGHT_PRESETS[id]) return;
    lightingRig.applyPreset(id, { immediate: reduceMotion() });
    if (envSwitchTimer) { clearTimeout(envSwitchTimer); envSwitchTimer = 0; }
    if (!SHOT && envMode() === 'pmrem') {
      envSwitchTimer = setTimeout(() => { envSwitchTimer = 0; ensureEnvironment(id); }, reduceMotion() ? 0 : 420);
    }
    syncLightingUI();
    requestRender();
  });
});
$('#light-az')?.addEventListener('input', (e) => {
  markDisplayActivity();
  lightingRig.setParams({ azimuth: +e.target.value });
  syncLightingUI();
});
$('#light-el')?.addEventListener('input', (e) => {
  markDisplayActivity();
  lightingRig.setParams({ elevation: +e.target.value });
  syncLightingUI();
});
$('#light-int')?.addEventListener('input', (e) => {
  markDisplayActivity();
  lightingRig.setParams({ intensity: +e.target.value / 100 });
  syncLightingUI();
});
$('#light-shadows')?.addEventListener('change', (e) => {
  markDisplayActivity();
  lightingRig.setParams({ shadows: e.target.checked });
  syncLightingUI();
});
if (!SHOT) {
  for (const ev of ['pointerdown', 'wheel', 'keydown']) {
    addEventListener(ev, markDisplayActivity, { passive: true });
  }
}
syncLightingUI();
syncCutawayBtn();
syncMotionBtn();
// 图纸：顶栏与展示栏都打开**独立页面**（补充规范 §五）
// 独立图纸页请求「返回搭建」：它只发消息，不重载本页（重载会丢掉未保存编辑）。
// 消息里不带任何可执行内容，只认一个固定 type；来源不限是因为图纸页是 blob: URL。
addEventListener('message', (e) => {
  if (e.data?.type !== 'brickkit:back-to-build') return;
  backToBuild({ notifyUser: true });
});
/**
 * 图纸入口：生成中同一个按钮变成「取消生成」，再点一次走取消而不是重入。
 *
 * `bookletBusy` 是「已有任务在跑」的判据，但**不能**用它来吞掉点击：
 * 用户看到按钮写着「取消生成（7/18）」时点它，期望的是取消，不是收到一句「请稍候」。
 * 取消靠 `cancelledByUser` 让 `onProgress` 返回 false，生成器在下一页边界停下。
 */
$('#book-fade')?.addEventListener('change', () => buildInlineBooklet());
$('#btn-print')?.addEventListener('click', () => window.print());
$('#btn-open-book')?.addEventListener('click', () => {
  if (bookletBusy && cancelBookletRequest) { cancelBookletRequest(); return; }
  openBookletPage();
});
// ── 侧栏、状态条与网格设置（补充规范 §一 / §二 / §三）
$('#btn-tree-toggle')?.addEventListener('click', () => {
  const collapsed = document.body.dataset.tree === 'collapsed';
  document.body.dataset.tree = collapsed ? '' : 'collapsed';
  $('#btn-tree-toggle').setAttribute('aria-label', collapsed ? '收起结构栏' : '展开结构栏');
  resizeCanvas();
  requestRender();
});
$('#btn-props-toggle')?.addEventListener('click', () => {
  /**
   * v3：属性是浮层，收起/展开直接用 `hidden`（浮层不参与布局，不需要改 grid 列）。
   * 旧路径（三栏布局）仍走 data-props 的 collapsed/drawer 语义。
   */
  const propsEl = $('#props');
  if (propsEl && document.body.dataset.ui === 'v3') {
    propsEl.hidden = true;
    syncPropsHost();          // 收起后把右侧滚动区还给用户
    const btnM = $('#btn-props-m');
    if (btnM && !btnM.hidden && matchMedia('(max-width: 767px)').matches) {
      btnM.focus({ preventScroll: true });
    } else {
      canvas?.focus?.({ preventScroll: true });
    }
    return;
  }
  // <1100px 时右栏是抽屉（data-props=drawer），>=1100px 是常驻栏（data-props=collapsed）
  const narrow = matchMedia('(max-width: 1099px)').matches;
  if (narrow) document.body.dataset.props = document.body.dataset.props === 'drawer' ? '' : 'drawer';
  else document.body.dataset.props = document.body.dataset.props === 'collapsed' ? '' : 'collapsed';
  resizeCanvas();
  requestRender();
});
// 窄屏抽屉入口：状态条上的「结构」「属性」按钮（宽屏隐藏）
function syncDrawerButtons() {
  /**
   * v3：左侧「结构」是**常驻浮层入口**（规范 §3「左侧一枚结构按钮，点击展开」），
   * 不再随断点隐藏——旧的三栏布局里它是窄屏抽屉替代品，宽屏有常驻栏所以隐藏。
   * 「属性」入口在 v3 下由 renderProps() 按「有无选中」控制（见该函数），这里不插手。
   */
  if (document.body.dataset.ui === 'v3') {
    const t = $('#btn-tree-m');
    if (t) t.hidden = false;
    return;
  }
  const narrow = matchMedia('(max-width: 767px)').matches;
  const mid = matchMedia('(max-width: 1099px)').matches;
  const t = $('#btn-tree-m'), p = $('#btn-props-m');
  if (t) t.hidden = !narrow;
  if (p) p.hidden = !mid;
}
$('#btn-tree-m')?.addEventListener('click', () => {
  /** v3：结构是浮层，用 hidden 开关（不参与布局）。 */
  const t = $('#tree');
  if (t && document.body.dataset.ui === 'v3') {
    t.hidden = !t.hidden;
    $('#btn-tree-m')?.setAttribute('aria-expanded', String(!t.hidden));
    return;
  }
  document.body.dataset.tree = document.body.dataset.tree === 'drawer' ? '' : 'drawer';
  requestRender();
});
$('#btn-props-m')?.addEventListener('click', () => {
  /** v3：属性入口胶囊 = 重新打开浮层。 */
  const p = $('#props');
  if (p && document.body.dataset.ui === 'v3') {
    p.hidden = false;
    $('#btn-props-m')?.setAttribute('aria-expanded', 'true');
    syncPropsHost();          // 浮层重新出现 → 右侧滚动区让位
    return;
  }
  document.body.dataset.props = document.body.dataset.props === 'drawer' ? '' : 'drawer';
  resizeCanvas();
  requestRender();
});
/** 结构浮层自己的收起按钮（v3）。 */
$('#btn-tree-toggle')?.addEventListener('click', () => {
  const t = $('#tree');
  if (t && document.body.dataset.ui === 'v3') {
    t.hidden = true;
    $('#btn-tree-m')?.setAttribute('aria-expanded', 'false');
  }
}, { capture: true });
matchMedia('(max-width: 767px)').addEventListener?.('change', syncDrawerButtons);
matchMedia('(max-width: 1099px)').addEventListener?.('change', syncDrawerButtons);
$('#props')?.addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && matchMedia('(max-width: 767px)').matches) {
    const focusable = $('#props')?.querySelectorAll('button:not([disabled]), [tabindex]:not([tabindex="-1"])');
    if (!focusable || !focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
});
syncDrawerButtons();
syncUndoRedo();

function syncUndoRedo() {
  const u = $('#btn-undo'), r = $('#btn-redo');
  if (u) u.disabled = !documentStore.canUndo?.();
  if (r) r.disabled = !documentStore.canRedo?.();
}

$('#btn-undo')?.addEventListener('click', () => undoDoc());
$('#btn-redo')?.addEventListener('click', () => redoDoc());

function undoDoc() {
  if (booting()) { notify('模型正在载入，完成后再操作', true); return { ok: false, reason: 'booting' }; }
  const res = documentStore.undo?.();
  syncUndoRedo();
  if (!res || res.ok === false) { notify(res?.reason || '没有可撤销的操作'); return res; }
  if (!res.metaOnly) afterCommitRefresh();
  notify('已撤销');
  return res;
}
function redoDoc() {
  if (booting()) { notify('模型正在载入，完成后再操作', true); return { ok: false, reason: 'booting' }; }
  const res = documentStore.redo?.();
  syncUndoRedo();
  if (!res || res.ok === false) { notify(res?.reason || '没有可重做的操作'); return res; }
  if (!res.metaOnly) afterCommitRefresh();
  notify('已重做');
  return res;
}

// 网格设置浮层 & 搭建结构检查浮层（统一互斥打开，避免重叠）
const gridPop = $('#grid-pop');
const wbCheckPop = $('#wb-check-pop');

function closeOtherWorkbenchPopovers(except = null) {
  if (except !== 'grid' && gridPop && !gridPop.hidden) {
    gridPop.hidden = true;
    $('#btn-grid')?.setAttribute('aria-expanded', 'false');
  }
  if (except !== 'check' && wbCheckPop && !wbCheckPop.hidden) {
    wbCheckPop.hidden = true;
  }
  if (except !== 'traySet') {
    libraryUI?.closeTraySettings?.();
  }
  if (except !== 'paint' && assemblyUI?.getTool?.() === 'paint') {
    assemblyUI.setTool('select');
  }
  if (except !== 'play' && inPlayMode()) {
    setMode(MODES.build);
  }
}

$('#mount-toolbar')?.addEventListener('click', (e) => {
  const btn = e.target.closest?.('.wb-asm-tool[data-tool]');
  if (btn && btn.dataset.tool !== 'select' && inPlayMode()) {
    setMode(MODES.build);
  }
}, { capture: true });

function renderWbCheckPopover() {
  if (!wbCheckPop) return;
  if (!modelScene.S.auditReport || modelScene.S.auditModel !== modelScene.S.model) {
    ensureAudit?.();
  }
  const rep = modelScene.S.auditReport || modelScene.S.report || modelScene.validateModel(documentStore.modelSnapshot());
  const errors = Array.isArray(rep?.errors) ? rep.errors : [];
  const warnings = Array.isArray(rep?.warnings) ? rep.warnings : [];
  const items = [
    ...errors.map((x) => ({ tone: 'risk', label: '错误', x })),
    ...warnings.map((x) => ({ tone: 'attention', label: '警告', x })),
  ];
  const summary = !errors.length && !warnings.length
    ? '结构校验通过（0 错误 · 0 警告）'
    : `${errors.length} 个错误 · ${warnings.length} 个警告`;
  wbCheckPop.innerHTML = `
    <div class="wb-check-head">
      <div>
        <h3>模型结构检查</h3>
        <p class="sub wb-check-summary">${esc(summary)}</p>
      </div>
      <button type="button" class="icon-btn wb-check-close" aria-label="关闭结构检查">×</button>
    </div>
    <ul class="wb-check-list">
      ${items.length
        ? items.map(({ tone, label, x }, i) => `<li><button type="button" class="wb-check-item" data-chk="${i}"><span class="tag ${tone}">${label}</span><span class="wb-check-msg">${esc(x.msg || x.code || '结构问题')}</span></button></li>`).join('')
        : '<li class="wb-check-empty">当前模型无穿模、悬空或断连问题</li>'}
    </ul>`;
  wbCheckPop.querySelector('.wb-check-close')?.addEventListener('click', () => { wbCheckPop.hidden = true; });
  wbCheckPop.querySelectorAll('[data-chk]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = items[+btn.dataset.chk]?.x;
      const targetId = item?.part || item?.id || (Array.isArray(item?.parts) ? item.parts[0] : null);
      if (targetId) {
        selectInScene(targetId);
        sceneAdapter?.focusOn?.(Array.isArray(item?.parts) && item.parts.length ? item.parts : [targetId]);
      }
    });
  });
}

function toggleWbCheckPopover() {
  if (!wbCheckPop) return;
  const opening = wbCheckPop.hidden;
  if (opening) {
    closeOtherWorkbenchPopovers('check');
    renderWbCheckPopover();
    wbCheckPop.hidden = false;
  } else {
    wbCheckPop.hidden = true;
  }
}

$('#btn-grid')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const open = gridPop.hidden;
  if (open) closeOtherWorkbenchPopovers('grid');
  gridPop.hidden = !open;
  $('#btn-grid').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  if (gridPop && !gridPop.hidden && !e.target.closest('#grid-pop') && !e.target.closest('#btn-grid')) {
    gridPop.hidden = true;
    $('#btn-grid')?.setAttribute('aria-expanded', 'false');
  }
  if (wbCheckPop && !wbCheckPop.hidden && !e.target.closest('#wb-check-pop') && !e.target.closest('.wb-asm-check')) {
    wbCheckPop.hidden = true;
  }
});
$('#grid-units').textContent = GRID_UNITS_NOTE;
for (const [id, name] of [['grid-xz', 'xz'], ['grid-xy', 'xy'], ['grid-yz', 'yz']]) {
  const box = $(`#${id}`);
  /**
   * 初始勾选必须**以 triGrid 的实际状态为准**，不能写死在 HTML 里：
   * v3 全屏舞台默认关闭两面竖墙（避免把模型封在网格盒子里），
   * 而 HTML 若是 `checked` 就会出现「复选框勾着但画面上没有」的错位。
   */
  const st = triGrid.getState?.();
  if (box && st && st.visible) box.checked = Boolean(st.visible[name]);
  box?.addEventListener('change', (e) => {
    triGrid.setPlaneVisible(name, e.target.checked);
    requestRender();
  });
}
document.querySelectorAll('[data-grid-dark]').forEach((b) => b.addEventListener('click', () => {
  triGrid.setPreset(b.dataset.gridDark);
  document.querySelectorAll('[data-grid-dark]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  requestRender();
}));

/**
 * 进入展示区的**唯一程序入口**：把页面滚到滚动轨道末端。
 * 滚动入口的「点按」与其它按钮都调它，保证行为一致（不各自算一套目标位置）。
 */
function goToDisplayScroll() {
  const target = track.getBoundingClientRect().top + window.scrollY + track.offsetHeight;
  window.scrollTo({ top: target, behavior: reduceMotion() ? 'auto' : 'smooth' });
}
$('#btn-scroll-down').addEventListener('click', goToDisplayScroll);
$('#dl-json').addEventListener('click', () => {
  const name = (documentStore.getSnapshot().name || 'model').replace(/[\\/:*?"<>|]/g, '_');
  download(`${name}.brick.json`, documentStore.serialize({ as: 'model' }));
});
$('#dl-ldraw').addEventListener('click', () => {
  const m = documentStore.modelSnapshot();
  const name = (documentStore.getSnapshot().name || 'model').replace(/[\\/:*?"<>|]/g, '_');
  download(`${name}${ldrawExt(m)}`, toLDraw(m, cat), 'text/plain');
});

// ══════════════════════════════════════ 事件接线
events.on(WORKBENCH_EVENTS.toast, ({ message, bad }) => notify(message, bad));
/**
 * 一次事务落地 → 重建场景。
 *
 * 关节命令要保留「提交前的显示姿态」作为动画起点（`pendingKeepCur` 由 requestJointValue
 * 在提交前写入），否则重建会把 cur 与 target 一起设成新值，开合动画在启动帧就结束。
 * 其它事务（放件、移动、改色、撤销）不需要保留：那些操作本来就是瞬时的。
 */
let pendingKeepCur = null;
events.on(WORKBENCH_EVENTS.documentChanged, ({ reason } = {}) => {
  if (restoringBootDraft) return;
  if (reason === 'set-name') {
    pendingKeepCur = null;
    if (els.name) els.name.value = documentStore.getSnapshot().name;
    syncUndoRedo();
    draftCtrl.scheduleAutosave();
    return;
  }
  const keep = pendingKeepCur;
  pendingKeepCur = null;
  afterCommitRefresh({ keepCurJoints: keep });
  draftCtrl.scheduleAutosave();
});
events.on(WORKBENCH_EVENTS.documentStatus, ({ status }) => setSaveState(status === 'failed' ? 'failed' : status === 'saving' ? 'saving' : 'saved'));
/**
 * 选择集的**唯一外同步点**：所有"选择变了"的写入方都会发 selectionChanged，
 * 这里负责让场景与全部 UI 面板在同一帧收敛到新的选择集。
 *
 * 为什么必须在这里补 renderProps / syncStatusBar / syncInPlaceBar：
 *   选择集有 4 个写入方，只有 `setSelectionIds()` 自己顺手刷了面板：
 *     · `src/editor/assembly/index.js` 的 `setSelection()`（点空白、Esc、就地条取消、
 *       点结构树行都走它）——只发事件；
 *     · `src/editor/placement-state.js` 的 `afterCommit()`（放置成功 / 暂放）——只发事件；
 *     · `assembly/index.js` 的 `deleteSelection()` 在"需确认"分支——只发事件；
 *     · `setSelectionIds()`（换模型 / 载入路径）——已自刷一遍，重复调用幂等。
 *   旧实现这里只 setSelectionVisual + requestRender，于是其余三条路径会造成
 *   「状态条写『未选择』、属性浮层仍留着上一件、残留按钮点了报『零件已不在模型中』」。
 *
 * 放在事件订阅点而不是各写入方：新增写入方不必记得刷面板，避免再次漏掉某一处。
 * 幂等性：这三个函数只读 `selectionIds` 重绘，不写回选择集，不会触发递归事件。
 */
events.on(WORKBENCH_EVENTS.selectionChanged, ({ ids }) => {
  if (pendingDeleteConfirm && (!ids || ids.join('|') !== pendingDeleteConfirm.ids.join('|'))) {
    pendingDeleteConfirm = null;
  }
  selectionIds = ids || [];
  if (selectionIds.length > 0) {
    if (gridPop && !gridPop.hidden) {
      gridPop.hidden = true;
      $('#btn-grid')?.setAttribute('aria-expanded', 'false');
    }
    if (wbCheckPop && !wbCheckPop.hidden) wbCheckPop.hidden = true;
    libraryUI?.closeTraySettings?.();
  }
  modelScene.setSelection(selectionIds.length <= 1 ? (selectionIds[0] || null) : selectionIds);
  sceneAdapter.setSelectionVisual(selectionIds, { jointEdges: [] });
  syncBomSelection();
  renderProps();
  syncPropsPillBadge();
  syncStatusBar();
  syncInPlaceBar();
  requestRender();
});
// 待选条的 trayChanged 重绘由 tray-bar.js 自己订阅（createTrayBar 内部 events.on），
// 这里**不要再挂一份**：一次 trayChanged 会触发两遍全量 render。
events.on(WORKBENCH_EVENTS.placementChanged, (snap) => {
  if (snap.state === PLACEMENT_STATES.placingPreview) {
    ensureEditableSceneState();
    closeOtherWorkbenchPopovers();
    inPlaceBar.hide();
    if (snap.candidates && snap.candidates.length) {
      sceneAdapter.setPlacementPreview(snap.candidates, snap.activeIndex, validityOf(snap));
    } else if (snap.pointer?.at) {
      sceneAdapter.setLoosePartId?.(snap.partId);
      sceneAdapter.setLoosePreview(snap.pointer.at, snap.pointer.rot ?? 0, snap.pointer.up || '+y');
    } else {
      sceneAdapter.clearPlacementPreview();
    }
  } else {
    sceneAdapter.clearPlacementPreview();
    syncInPlaceBar();
  }
  requestRender();
});
events.on(WORKBENCH_EVENTS.toolChanged, ({ tool }) => {
  if (tool === 'paint') closeOtherWorkbenchPopovers('paint');
});
events.on(WORKBENCH_EVENTS.jointChanged, ({ jointId, value, noticeOnly }) => {
  if (jointId == null) return;
  // 装配 UI 已经走 requestJointValue 处理过（noticeOnly），这里只刷新显示，
  // 避免同一次请求被检查两遍（也避免重复弹提示）。外部脚本/测试发来的请求仍然过一遍检查。
  if (noticeOnly) { requestRender(); return; }
  requestJointValue(jointId, value, { commit: false });
});
events.on(WORKBENCH_EVENTS.modeChanged, ({ mode }) => {
  if (mode === MODES.play) closeOtherWorkbenchPopovers('play');
  els.badge.textContent = mode === MODES.play ? '试玩模式' : '搭建模式';
  document.body.dataset.mode = mode;
});

/**
 * 轻提示。`action` 是可选的单个动作按钮 `{ label, onClick }`。
 *
 * 为什么需要它：移动类操作失败时，判据给出的原因本身会指向一个**可执行的下一步**
 *（「移动后 1 件不再连到底座；若要保留为未连接，请选『断开选定连接后移动』」），
 * 但那个按钮原本只存在于已被隐藏的旧 inspector 里——用户读完提示无路可走。
 * 与其改文案回避，不如把下一步直接做成提示上的按钮，点一下就执行。
 */
function notify(message, bad = false, action = null) {
  const t = $('#toast');
  t.textContent = '';
  const text = document.createElement('span');
  text.className = 'toast-text';
  text.textContent = message;
  t.append(text);
  if (action && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      t.className = '';
      clearTimeout(t._h);
      action.onClick();
    });
    t.append(btn);
    // 带动作的提示留久一点：2.6s 不足以读完再点
    t.className = bad ? 'show bad has-action' : 'show has-action';
    clearTimeout(t._h);
    t._h = setTimeout(() => { t.className = ''; }, 6500);
    return;
  }
  t.className = bad ? 'show bad' : 'show';
  clearTimeout(t._h);
  t._h = setTimeout(() => { t.className = ''; }, 2600);
}

/**
 * 提交「移动整个固定组件」：把预览偏移加到每个零件的 at 上，整批一次事务。
 * 拒绝条件全部来自真实几何（离格 / 穿模 / 悬空），不做任何自动吸附兜底：
 *   · at 必须保持整数格；
 *   · 与组件外的零件不得穿模；
 *   · 悬空只允许「本次被移动的零件」——`breakConnections` 是用户显式选择的断开，
 *     但把别人留在半空必须拒绝并点名（PRD §6「拒绝静默遗留」）。
 */
function commitMove(ids, offset, { breakConnections = false, single = false } = {}) {
  const m = documentStore.modelSnapshot();
  const moving = new Set(ids || []);
  if (!moving.size) return { ok: false, reason: '没有要移动的零件' };
  const [dx, dy, dz] = offset;
  if (![dx, dy, dz].every((v) => Number.isInteger(v))) return { ok: false, reason: '移动偏移必须是整数格/片' };
  if (!dx && !dy && !dz) return { ok: false, reason: '偏移为 0，没有改动' };

  const next = JSON.parse(JSON.stringify(m));
  const touched = [];
  for (const p of next.parts || []) {
    if (!moving.has(p.id)) continue;
    const at = [p.at[0] + dx, p.at[1] + dy, p.at[2] + dz];
    if (!at.every((v) => Number.isFinite(v))) return { ok: false, reason: `${p.id} 的新位置含非法数值` };
    p.at = at;
    touched.push(p);
  }
  if (!touched.length) return { ok: false, reason: '要移动的零件已不在模型中' };

  // 整模型复核：穿模 / 离格 / 悬空都在 validate 里，一次看全
  const rep = modelScene.validateModel(next);
  const structural = rep.errors.filter((e) => ['overlap', 'at', 'part-unknown', 'id-dup', 'up', 'snot', 'rot', 'step'].includes(e.code));
  if (structural.length) {
    const e = structural[0];
    const which = e.code === 'overlap' ? '移动后会与其它零件相撞' : e.msg;
    return { ok: false, reason: `${which}（${e.parts.slice(0, 2).join('、') || '整模型'}）` };
  }
  const floatErr = rep.errors.find((e) => e.code === 'floating');
  if (floatErr) {
    // 只有「本次移动的件」可以处于未连接状态（显式断开）；其余悬空件一律拒绝
    const leftBehind = (floatErr.parts || []).filter((id) => !moving.has(id));
    if (leftBehind.length) {
      return {
        ok: false,
        reason: `移动会让 ${leftBehind.length} 件悬空（${leftBehind.slice(0, 4).join('、')}），先一起选中它们再移动`,
      };
    }
    if (!breakConnections) {
      /**
       * 这段只描述**发生了什么**，不再指路到一个不存在的按钮。
       * 「下一步」由调用方按 `canBreak` 决定：`notify(..., {label:'断开连接后移动'})`
       * 会把它做成可点动作。用结构化字段而不是让调用方去匹配文案——
       * 文案改一次就要同步改判定，那种耦合迟早会漏。
       */
      return {
        ok: false,
        canBreak: true,
        reason: `移动后 ${floatErr.parts.length} 件不再连到底座；这会留下未连接的零件`,
      };
    }
  }

  const ops = touched.map((p) => ({ op: 'set-pose', id: p.id, at: [...p.at] }));
  const res = documentStore.commitTransaction({ label: breakConnections ? '断开后移动' : '移动组件', ops });
  if (!res.ok) return { ok: false, reason: res.errors?.[0]?.msg || '提交失败' };
  const parts = [];
  if (dx) parts.push(`x${dx >= 0 ? '+' : ''}${dx}格`);
  if (dy) parts.push(`y${dy >= 0 ? '+' : ''}${dy}片`);
  if (dz) parts.push(`z${dz >= 0 ? '+' : ''}${dz}格`);
  notify(`已移动 ${touched.length} 件（${parts.join(' ')}）${breakConnections ? '，已断开原连接' : ''}`);
  syncInPlaceBar();
  return { ok: true, revision: res.revision };
}

/**
 * 原地旋转的预检：在一份副本上改 rot 再整模型复核。
 *
 * 为什么不能直接提交：`validate` 的 floating / overlap 对编辑事务不是致命项，
 * 只有 at/up/snot/rot/step 这类结构错误才拦。于是「把一件转了 90°」很容易在拓扑上
 * 断开却照常落盘——用户看到零件漂在原来的位置、既不连底座也没提示。
 * 这里按**新增**问题判：转之前就有的问题不归这次旋转负责。
 */
function previewRotation(id, patch) {
  const m = documentStore.modelSnapshot();
  const before = modelScene.validateModel(m);
  const beforeFloat = new Set((before.errors.find((e) => e.code === 'floating')?.parts) || []);
  const beforePairs = new Set(before.errors
    .filter((e) => e.code === 'overlap')
    .map((e) => (e.parts || []).slice(0, 2).join('|')));
  const next = JSON.parse(JSON.stringify(m));
  const p = (next.parts || []).find((x) => x.id === id);
  if (!p) return { ok: false, reason: '要旋转的零件不在模型里' };
  Object.assign(p, patch);
  const after = modelScene.validateModel(next);
  const newFloat = (after.errors.find((e) => e.code === 'floating')?.parts || []).filter((x) => !beforeFloat.has(x));
  if (newFloat.length) {
    return { ok: false, reason: `这样旋转会让 ${newFloat.length} 件失去连接（${newFloat.slice(0, 3).join('、')}），已取消` };
  }
  const newOverlap = after.errors.filter((e) => e.code === 'overlap'
    && !beforePairs.has((e.parts || []).slice(0, 2).join('|')));
  if (newOverlap.length) {
    const e = newOverlap[0];
    return { ok: false, reason: `这样旋转会与 ${(e.parts || []).slice(1).join('、') || '其它零件'} 相撞，已取消` };
  }
  return { ok: true };
}

// ══════════════════════════════════════ 相机快照
function cameraSnapshot() {
  camera.updateMatrixWorld();
  const t = controls.target;
  return {
    position: camera.position.toArray(), target: t.toArray(),
    dir: camera.position.clone().sub(t).normalize().toArray(),
    up: camera.up.toArray(),
    fov: camera.fov, near: camera.near, far: camera.far, aspect: camera.aspect,
    type: camera.type, zoom: camera.zoom,
    orthoHalfHeight: camera.isOrthographicCamera ? camera.top : null,
    orthoHalfWidth: camera.isOrthographicCamera ? camera.right : null,
    view: camera.view ? {
      enabled: camera.view.enabled, offsetX: camera.view.offsetX, offsetY: camera.view.offsetY,
      width: camera.view.width, height: camera.view.height,
      fullWidth: camera.view.fullWidth, fullHeight: camera.view.fullHeight,
    } : null,
    canvas: { clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight, width: canvas.width, height: canvas.height },
    plate: PLATE,
  };
}

// ══════════════════════════════════════ 启动
/**
 * 启动分阶段：**先让浏览器把界面外壳画出来并保持可响应，再分批建场景，最后挂装配 UI**。
 *
 * 实测（硬件 RTX 3060，`tools/qa-phase-attribution.mjs`）：
 *   `responseEnd=75ms`，但 `DOMContentLoaded=2361ms`、`firstPaint=2524ms`。
 * 也就是说 HTML 75ms 就到了，用户却盯 2.4 秒白屏——内联脚本在 `ParseHTML` 期间
 * 同步跑完整个初始化。长任务里最大的一条 `start=94, dur=1909` 正好覆盖这段。
 *
 * 归因（同一脚本的 profile + trace）：
 *   · `checkShaderErrors` 853ms → 已通过 `renderer.debug.checkShaderErrors=false` 消除；
 *   · 其余主要是逐件 `partGeometry` 建几何 + 合并 + 法线，**在 `modelScene.load` 的循环里**。
 *
 * 所以分三段：
 *   1. **外壳**：本函数先返回，浏览器立刻绘制顶栏/待选条/三栏/空舞台；
 *   2. **场景**：`modelScene.load` 按 `budget.maxParts` 分批，每批之间用 **MessageChannel
 *      宏任务**让出（不是 `Promise.then` / `queueMicrotask`——微任务不交出控制权给渲染，
 *      那是"假切片"，实测对首屏没有任何改善）；
 *   3. **收尾**：场景建完后再挂 `assemblyUI`、跑到展示区的渲染、取景。
 *
 * 加载期是**可点、可取消**的：外壳上的按钮都已绑定事件（打开模型/零件库由后者自行
 * 检查就绪），状态条显示进度；任何一步抛错都会被捕获并显示失败态 + 重试入口，
 * 不会把整页停在一个空白的 `window.brickkit === undefined` 上。
 */
/**
 * 每批零件数。**按渲染后端自适应**。
 *
 * 分批的收益来自「让出后浏览器能立刻绘制」——但那要求一帧足够短。
 * 硬件 GPU 下一帧 ~5ms，让出一次的成本可忽略，6~24 件一批最平滑。
 * 而 SwiftShader 软件渲染一帧 300ms+：每批都让出等于把建场景拖成
 * 「批数 × 300ms」——实测软件渲染下启动出现 2229ms / 1100ms 的大帧，
 * `qa-r2-accept` 的滚动帧间隔从 53/53 掉到 52/53。
 *
 * 所以软件渲染**一次建完**：反正那一帧本来就要几百毫秒，
 * 拆开只会让用户等得更久。判据用 `WEBGL_debug_renderer_info`，
 * 与其它性能脚本同一口径。
 */
function detectSoftwareGL() {
  try {
    // 复用主渲染器已有的上下文：新建一个会占用浏览器有限的 WebGL 上下文配额
    // （超过 ~16 个会开始丢弃最旧的），而这里只是读一个字符串。
    const gl = renderer.getContext();
    if (!gl) return false;
    const e = gl.getExtension('WEBGL_debug_renderer_info');
    const name = e ? String(gl.getParameter(e.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
    return /swiftshader|software|llvmpipe/i.test(name);
  } catch { return false; }
}
const SOFTWARE_GL = detectSoftwareGL();
/**
 * 软件渲染下同样分批，但批更大。
 *
 * 之前我判断「SwiftShader 一帧 300ms+，让出一次就多等一整帧」，于是软件渲染一次建完。
 * 实测那个判断只对了一半：总时长确实不降（4.2~4.7s vs 同步 3.9~4.4s），
 * 但**一次建完会产生一条 2s+ 的单帧**，而分批后最长帧被压到几百毫秒。
 * `qa-r2-accept` 的采样从页面加载就开始，那一条 2s 帧直接顶穿了它的 `max<=2000` 判据。
 *
 * 用户要的是「界面及时响应」，不是「总时长最短」——一条 2 秒的冻结帧比多等 300ms 更糟。
 * 所以软件渲染也分批，只是每批更大（减少让出次数，把总时长增量控制在 ~10%）。
 */
const BOOT_BATCH = SOFTWARE_GL ? 12 : 24;
/** 让出到宏任务：MessageChannel 比 setTimeout(0) 更快回到队首，且不受 timer 钳制。 */
const yieldToMain = (() => {
  const ch = typeof MessageChannel === 'function' ? new MessageChannel() : null;
  if (!ch) return () => new Promise((r) => setTimeout(r, 0));
  const waiting = [];
  ch.port1.onmessage = () => { const fn = waiting.shift(); if (fn) fn(); };
  ch.port1.start?.();
  return () => new Promise((r) => { waiting.push(r); ch.port2.postMessage(0); });
})();

/**
 * 启动期渲染闸门。
 *
 * 为什么需要它：首帧 `renderer.render()` 会把场景里所有材质的 program 一次性编译/链接，
 * 实测这一个动作在主线程上阻塞 **1041ms**（GL 调用墙钟：20 个 program 的
 * `getProgramParameter` 累计，不是采样推测）。而 three 提供了
 * `KHR_parallel_shader_compile`：`renderer.compileAsync()` 把链接交给驱动并行做，
 * 主线程只轮询完成状态 —— 期间**不阻塞**。
 *
 * 所以顺序改成：外壳先画 → 建模型 → compileAsync 预热全部 program →
 * 打开闸门再真正渲染。闸门关着的时候画布是空的（舞台底色），但外壳可点、状态条在动。
 */
let renderGate = true;
/** 预热所有 program；不支持 compileAsync 的浏览器直接放行（旧行为）。 */
async function warmPrograms() {
  if (SHOT) return;
  /**
   * A/B 开关（仅供验收脚本使用）：`window.__BK_NO_WARM = true` 时完全跳过预热。
   *
   * 为什么需要它：上一轮把预热写成"没有转移成本"，但那只是把开销从滚动期挪到启动期，
   * 并没有证明净收益。要回答"预热到底值不值"，必须能关掉它做对照，
   * 并分别记录启动时长、启动窗口 CPU 采样、最大任务、输入排队与首次滚动停顿。
   * 见 `out/fix9-20261031/verify-warmup-ab.mjs`。
   */
  if (typeof window !== 'undefined' && window.__BK_NO_WARM) { perfMark('warm:skipped'); return; }
  const cam = camera;
  perfMark('warm:start');
  try {
    if (typeof renderer.compileAsync === 'function') {
      await renderer.compileAsync(scene, cam);
      perfMark('warm:compileAsync');
      /**
       * compileAsync 的判据是 `materialProperties.currentProgram === undefined || isReady()`——
       * **program 还没建出来的材质会被当成"已就绪"直接放行**（three 源码如此）。
       * 我们的零件材质是随场景分批懒建的，所以这里再显式等一轮：
       * 只要还有未 link 完成的 program，就让出（setTimeout 宏任务），直到全部就绪。
       * 期间主线程是空闲可响应的，链接由驱动在别的线程做。
       */
      const deadline = performance.now();
      for (let i = 0; i < 600; i += 1) {
        const list = renderer.info.programs || [];
        const pending = list.filter((p) => typeof p.isReady === 'function' && !p.isReady());
        if (!pending.length) break;
        if (performance.now() - deadline > 4000) break;   // 兜底：驱动异常时不要卡死启动
        await new Promise((r) => setTimeout(r, 8));
      }
      perfMark('warm:ready');
    } else if (typeof renderer.compile === 'function') {
      renderer.compile(scene, cam);
    }
  } catch (err) {
    console.warn('[boot] program 预热失败，退回按需编译', err);
  }
  if (PERF) {
    try {
      const list = renderer.info.programs || [];
      window.__bkPrograms = {
        total: list.length,
        pending: list.filter((p) => typeof p.isReady === 'function' && !p.isReady()).length,
      };
    } catch { /* 诊断信息拿不到不影响启动 */ }
  }
  // 接触阴影走 overrideMaterial（不在 scene 遍历里），单独渲一次把它自己的 program 也编好
  try { shadow.render(); requestRender(); } catch { /* 预热失败不影响后续 */ }
  /**
   * 预热「交互才出现」的材质（修复首次滚动/首次选中的一次性编译停顿）。
   *
   * 实测：页面就绪后**第一次**滚动会出现一次 100–180ms 停顿，CPU 里最大单项是
   * `(program)` ≈75ms，调用链 `render → renderBufferDirect → setProgram`，
   * 即某个材质在**首次绘制那一刻**才编译。它不属于滚动路径的工作，是"第一次用到才编译"。
   * 实测第二轮滚动 0 长任务，确认严格一次性。
   *
   * 分两步补全：
   *   ① 把平时不挂在 scene 上的交互材质（选中/悬停/推断/存疑轮廓）临时挂到视野外的
   *      小几何上渲一次；
   *   ② 再把相机临时移到**展示构图**距离渲一帧——展示态会切到不同的深度/透明排序路径，
   *      有的材质变体只在那个距离才第一次被用到。
   * 两步都在启动期完成（外壳已可交互、用户还没开始操作），编译失败不影响后续
   * （那些材质本来就会按需编译）。
   */
  try {
    const warmGroup = new THREE.Group();
    warmGroup.position.set(0, -99999, 0);          // 放到视野外，不干扰画面
    const warmGeo = new THREE.BoxGeometry(0.01, 0.01, 0.01);
    const warmEdgeGeo = new THREE.EdgesGeometry(warmGeo);
    const warmMats = [edgeMats.accent, edgeMats.hover, edgeMats.inferred, edgeMats.uncertain];
    for (const m of warmMats) {
      if (!m) continue;
      warmGroup.add(new THREE.LineSegments(warmEdgeGeo, m));
    }
    scene.add(warmGroup);
    if (typeof renderer.compile === 'function') renderer.compile(scene, cam);
    scene.remove(warmGroup);
    warmEdgeGeo.dispose();
    warmGeo.dispose();
  } catch { /* 预热失败：这些材质仍会在首次使用时按需编译 */ }
  /**
   * ② 用展示构图距离渲一帧（不显示给用户，渲染后立刻恢复相机与闸门状态）。
   * 目的：让"只在展示态才第一次用到"的材质变体提前完成编译。
   */
  try {
    const backup = { pos: camera.position.clone(), target: controls.target.clone() };
    const dir = camera.position.clone().sub(controls.target).normalize();
    const far = controls.target.clone().add(dir.multiplyScalar(backup.pos.distanceTo(controls.target) * 1.6));
    camera.position.copy(far);
    camera.lookAt(controls.target);
    camera.updateMatrixWorld();
    if (typeof renderer.compile === 'function') renderer.compile(scene, camera);
    renderer.render(scene, camera);
    camera.position.copy(backup.pos);
    controls.target.copy(backup.target);
    camera.lookAt(controls.target);
    camera.updateMatrixWorld();
  } catch { /* 预热失败不影响后续 */ }
  perfMark('warm:end');
}

/** 首屏加载状态：外壳上显示一句进度，失败时变成可重试的提示。 */
function setBootStatus(text, kind = 'busy') {
  const el = $('#boot-status');
  if (!el) return;
  if (!text) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.textContent = text;
  el.dataset.kind = kind;
}

/**
 * 启动期守卫：舞台上是否**已经**是另一份模型。
 *
 * `bootReady` 是异步的，建场景前要等草稿读取与按件几何预取（最长 2.5s）。这段窗口里
 * 外部可能已经把别的模型装进了文档——会话页的 `initSession` 会先拉到会话模型并走
 * `loadModel → afterCommitRefresh → modelScene.load`（同步、完整）。此时再按启动时捕获的
 * `bootModel` 建场景，会把舞台**覆盖回默认示例模型**，而且之后没有任何路径会纠正它：
 * 实测会话页因此停在 60239（没有 `p001`），`selectPart('p001')` 找不到零件 → 信息卡保持
 * 隐藏 → `bk:select` 发 null → 纠正表单永不出现（等待超时，且重试无用）。
 * 所以只要舞台上已经是另一份模型，启动流程就立刻停手，把舞台留给后到的那份。
 */
function stageHoldsAnotherModel(model) {
  const cur = modelScene.S.model;
  return Boolean(cur) && cur !== model;
}

/**
 * 分批建场景。返回 Promise，全部完成后 resolve。
 * `onProgress(built, total)` 用于外壳进度显示。
 */
async function loadSceneProgressively(model, onProgress) {
  const total = (model.parts || []).length;
  const batchSize = total <= 150 ? total : BOOT_BATCH;
  let from = 0;
  for (;;) {
    // 每批之前都复查一次：让出主线程期间文档可能已被换掉（见 stageHoldsAnotherModel）。
    if (stageHoldsAnotherModel(model)) return { done: true, aborted: true };
    const res = modelScene.load(model, { keepView: true, budget: { maxParts: batchSize, resumeFrom: from } });
    if (res && res.done === false) {
      from = res.nextIndex;
      onProgress?.(res.built, res.total);
      /**
       * 每建完一批就把**新材质的 program** 交给并行编译（KHR_parallel_shader_compile）。
       *
       * 为什么不是最后一次性编译：`renderer.compile()` 对整场景做一次会形成
       * 300–430ms 的单任务（实测）。按批推进则每一步只处理"这一批新增的材质"，
       * 单个任务被压到几十毫秒；等待链接完成的轮询本身不占主线程。
       */
      if (!SHOT && typeof renderer.compileAsync === 'function') {
        try { await renderer.compileAsync(scene, camera); } catch { /* 失败时最后还会再试一次 */ }
      }
      await yieldToMain();        // 真让出：宏任务，浏览器可以绘制/响应点击
      continue;
    }
    onProgress?.(total, total);
    return res;
  }
}

const {
  prefetchBootGeometry,
  prefetchLibraryFirstScreen,
  ensureDataScopeToggle,
  syncDataScopeToggle,
  installLibraryGeometryWiring,
  applyGeomAssetRefresh,
} = createGeomRefresh({
  perfMark,
  catalogIndex,
  getLibraryUI: () => libraryUI,
  modelScene,
  jointDrag,
  requestRender,
  documentStore,
  events,
  thumbnails,
});

const bootReady = (async () => {
  setBootStatus('正在搭建模型…');
  let bootModel = initialModel;
  const initialDraftPromise = draftCtrl.readSavedDraft({
    disabled: Boolean(window.__BRICK_MODEL__ || SHOT),
    requestedSample,
  });
  try {
    /**
     * 先装**精选真实几何包**（`catalog/ldraw-pack.json`，构建期内联，gzip+base64 约 0.12MB）。
     *
     * 为什么必须在建场景之前：几何来源只应该有一条链路（`display-geometry` 的
     * embedded → pack → param）。如果先建场景再装包，首屏 75 件会全部按参数化画出
     * 方块，装完还得整场重建一次——那既慢又会出现"闪一下形状变了"。
     *
     * 时机上它是**同步解压 + 建索引**（522 个 .dat 文本，实测 20–40ms），
     * 不联网、不读盘（pack 已内联进构建）。失败不影响启动：回退参数化并如实标注。
     */
    if (!SHOT) {
      try {
        const packJson = window.__LDRAW_PACK__ || null;
        if (packJson) {
          await loadLdrawPack(packJson, (id) => cat.parts[id] || null);
          perfMark('ldraw:pack');
        }
      } catch (err) {
        console.warn('[geom] 精选真实几何包装载失败，回退参数化外形', err);
      }
    }
    const savedDraft = await initialDraftPromise;
    if (savedDraft?.raw) {
      restoringBootDraft = true;
      try {
        const r = documentStore.importText(savedDraft.raw);
        if (r.ok) {
          bootRestoredDraft = savedDraft;
          tray.reset(Array.isArray(savedDraft.parsed?.tray) ? savedDraft.parsed.tray : []);
          draftCtrl.applyRestoredMeta(savedDraft.parsed);
          documentStore.markSaved(savedDraft.parsed?.savedAt || new Date().toISOString());
          bootModel = documentStore.modelSnapshot();
          setInstanceSeq(maxInstanceSeq(bootModel));
        }
      } catch (err) {
        console.warn('[draft] 启动期草稿恢复失败，回退默认模型', err);
      } finally {
        restoringBootDraft = false;
      }
    }
    /**
     * 建场景**之前**先把模型用到的按件真实几何取回来（catalog/geom）。
     *
     * 为什么放在这里：舞台几何是在 modelScene.load 里同步取的；建完再补只能整场重建，
     * 而重建会打断用户正在看的步骤/爆炸/选择。预热这一步是唯一「不闪、不跳」的时机。
     * 取证：`window.brickkit.geomAssets.status()` 与 `geometryLedger().display.assets`。
     * 失败/超时一律放行（按参数化画，UI 如实标注），绝不阻塞启动。
     */
    if (!SHOT) {
      try {
        const pre = await prefetchBootGeometry(bootModel);
        if (pre && pre.requested) {
          console.info(`[geom] 首屏按件几何预取：${pre.ok >= 0 ? pre.ok : '超时'} / ${pre.requested} 件`);
        }
      } catch (err) {
        console.warn('[geom] 首屏按件几何预取失败，回退参数化外形', err);
      }
    }
    if (SHOT) {
      // CLI 截图/图纸：必须同步一次建完，导出依赖完整场景
      ensureEnvironment();
      if (!stageHoldsAnotherModel(bootModel)) modelScene.load(bootModel, { keepView: true });
    } else if ((bootModel.parts || []).length) {
      /**
       * **先让出一帧再开始建场景**（两种后端都要）。
       *
       * `bootReady` 是 async IIFE，调用方不 await，所以同步段只有上面那行 setBootStatus。
       * 但 `loadSceneProgressively` 的第一批仍会在**同一个任务**里跑完——
       * 实测那样首屏仍是 1652ms（外壳要等第一批建完才画）。
       * 这里显式让出到宏任务，浏览器就有机会把顶栏/待选条/空舞台先提交成一次 paint。
       *
       * 之前我按「SwiftShader 一帧 300ms+，让出不如不让」跳过软件渲染，是错的：
       * 那样会产出 2s+ 的单帧（见 BOOT_BATCH 的注释）。多等一帧换「不冻结」是值得的。
       */
      await yieldToMain();
      perfMark('boot:first-yield');
      /**
       * 待选条与环境贴图都放在**第一帧之后**、模型之前。
       *
       * 用户要的是「外壳先可响应」：顶栏/舞台/状态条先画出来、点得到，再去付初始化成本。
       * 这两步都必须在模型分批建场景之前完成——
       *   · 待选条是首屏功能（空着会像坏了），但它不值得抢第一帧；
       *   · 环境贴图决定材质 program 变体，晚于建场景等于让整套材质重编一次。
       * 中间再让出一次：待选条那一帧也画出来，避免"第一帧空、第二帧才见待选条"。
       */
      ensureTrayBar();
      perfMark('tray:done');
      await yieldToMain();
      ensureEnvironment();
      await loadSceneProgressively(bootModel, (built, total) => {
        perfMark('boot:batch' + built);
        setBootStatus(`正在搭建模型… ${built}/${total}`);
      });
    } else {
      ensureEnvironment();
      if (!stageHoldsAnotherModel(bootModel)) modelScene.load(bootModel, { keepView: true });
    }
    if (bootRestoredDraft?.parsed?.joints) {
      for (const [id, v] of Object.entries(bootRestoredDraft.parsed.joints)) {
        modelScene.setJoint(id, v);
        const mm = modelScene.S.mechs.find((x) => x.m.id === id);
        if (mm) mm.target = v;
      }
    }
    renderDisplay();
  } catch (err) {
    console.error('[boot] 建场景失败', err);
    setBootStatus(`模型载入失败：${err?.message || err}`, 'error');
    throw err;
  }

  const shadowSpan = Math.max(4, Math.max(modelScene.S.size.x, modelScene.S.size.z) * 3 + 8);
  shadow.fit(shadowSpan, shadowSpan, Math.max(2, modelScene.S.size.y * 0.8));
  showcaseMotion?.rebuild(modelScene, cat);
  syncMotionBtn();
  fitLightingToScene();
  els.name.value = documentStore.getSnapshot().name;
  /**
   * 模型建好 → 并行编译全部 program → 再开闸渲染。
   *
   * 顺序必须是这样：program 的编译/链接与材质参数（是否带环境贴图、是否投影…）绑定，
   * 材质参数又依赖"建场景时用的那份 scene/环境"。先渲染再改材质 = 重新编译一遍，
   * 那是把成本翻倍，不是优化。
   */
  await warmPrograms();
  renderGate = false;
  requestRender();
  setBootStatus('');
  if (!SHOT && !reduceMotion() && document.body.dataset.view === 'display' && display.mode === '3d') {
    showcaseMotion?.playEntrance?.();
    syncMotionBtn();
  }
  /**
   * 模型就绪：解除"依赖模型的操作"的门控。
   * 注意顺序——先让闸门打开并渲染一帧，再宣告 ready；否则用户可能在第一帧还没画出来时
   * 就去点"图纸"，拿到的是旧/空状态。
   */
  try { engine.prewarm?.(); } catch {}
  document.body.dataset.boot = 'ready';
  return true;
})();
// 让外壳先绘制一帧：不 await，下面的装配 UI 在 bootReady 之后继续
bootReady.catch(() => { /* 已在上面显示失败态 */ });

/**
 * 场景就绪后才挂装配 UI 与首屏渲染。
 *
 * 这里必须等 `bootReady`：`createAssemblyUI` 的参数里有多处读 `modelScene.S`，
 * 而分批建场景期间 `S.report` / `S.steps` 还不完整；之前把 `load` 推到后续帧却没改
 * 这一段的版本就是这样炸的（`Cannot read properties of null (reading 'errors')`，
 * `window.brickkit` 永不出现）。
 *
 * 失败时不再静默：状态条已经是错误态，这里只记录，页面其余部分（顶栏、待选条、
 * 打开模型、零件库入口）保持可用，用户仍能换一个模型继续。
 */
function finishBoot() {
  perfMark('finish:start');
  assemblyUI = createAssemblyUI({
  mounts: {
    toolbar: $('#mount-toolbar'),
    hud: $('#mount-hud'),
    // 属性改由右侧常驻属性栏（#props）承担；旧的浮层 inspector 仍然必须挂一个容器
    //（assembly 模块的契约要求五个挂载点存在），但用一个隐藏容器——两套面板同时出现
    // 会互相遮挡（实测旧浮层压在属性栏上，把「位置与朝向」盖住一半）。
    inspector: $('#mount-inspector'),
    paint: $('#mount-paint'),
    jointPanel: $('#mount-joint'),
  },
  events, engine, document: documentStore, placement,
  scene: sceneAdapter,
  catalogIndex,
  canUndo: () => documentStore.canUndo(),
  canRedo: () => documentStore.canRedo(),
  colors: cat.colors,
  thumbnails,
  view: {
    zoomIn: () => { const d = camera.position.clone().sub(controls.target).multiplyScalar(0.85); camera.position.copy(controls.target).add(d); requestRender(); },
    zoomOut: () => { const d = camera.position.clone().sub(controls.target).multiplyScalar(1.18); camera.position.copy(controls.target).add(d); requestRender(); },
    fitModel: () => { userMoved.v = false; setView(...VIEW, 1, true); },
    resetView: () => { userMoved.v = false; setView(...VIEW, 1, true); },
  },
  onOpenChecks: () => toggleWbCheckPopover(),
  onRequestReplace: (ids) => {
    ensureLibrary().open();
    notify(`请选择替换 ${ids.length} 件的零件`);
  },
  onCopyPart: (part) => {
    if (!part) return false;
    const res = placement.takePart({ partId: part.part, color: part.color });
    if (!res.ok) { notify(res.detail || '复制失败：没有合法位置', true); return false; }
    notify('已进入放置预览（复制件）');
    return true;
  },
  tray,
  onReturnToTray: (parts) => returnPartToTray((parts || []).map((p) => p.id)),
  onDisconnectMove: (parts) => attemptHorizontalDisconnect({
    ids: (parts || []).map((p) => p.id),
    commitMove,
    notify,
  }),
  getJointState: () => modelScene.jointValues(),
  /**
   * 关节值请求的**唯一**入口（预览 / 拖动 / 滑块 / 键盘 / 提交都走这里）。
   *
   * 顺序固定为「先算后显示/提交」：
   *   1. 取当前姿态（模型 mechanisms[].pose，不是渲染目标的中间值）；
   *   2. 用 motion-check 检查「当前 → 目标」**整段路径**（不只是终点）；
   *   3. 命中碰撞 → 停在上一个允许姿态（回退 + 提示碰撞对象），
   *      **不写历史、不保存非法姿态**；
   *   4. 通过 → commit 时写事务（撤销可回来），不 commit 时只更新预览。
   *
   * 失败时不改 model.mechanisms[].pose，所以「拒绝」不会污染基准数据。
   */
  setJointState: (id, value, { commit } = {}) => {
    if (id == null) return { ok: true };
    return requestJointValue(id, value, { commit });
  },
  // 移动预览落盘：偏移 → 每条 set-pose 一笔事务。先算后写，任何一件碰撞/离格都整批拒绝。
  onMoveCommit: ({ ids, offset, breakConnections }) => commitMove(ids, offset, { breakConnections }),
});

perfMark('finish:assemblyUI');
const rep0 = modelScene.S.report;
assemblyUI.setChecks({ errors: rep0.errors.length, warnings: rep0.warnings.length });
perfMark('finish:checks');

renderDisplay();
perfMark('finish:display');
renderTree();
renderProps();
syncStatusBar();
syncStageEmpty();
perfMark('finish:panels');
/**
 * 这里**不取景**：取景由下面 `bootReady.then` 里的那段负责（含「构图占 70%」）。
 * 两处都调 `setView` 会把 70% 的推远叠加两次，模型被放大/缩小到错误尺寸——
 * 实测那样相机停在 (18.8, 21.8, 26.8)，而正确值是 (26.8, 28.6, 38.3)。
 */
resizeCanvas();
setSaveState('saved');
perfMark('finish:end');
}

// 首帧外壳已绘制；场景建完后收尾（装配 UI + 首屏渲染 + 取景）
bootReady.then(() => {
  try {
    finishBoot();
  } catch (err) {
    console.error('[boot] 收尾失败', err);
    setBootStatus(`界面初始化失败：${err?.message || err}`, 'error');
  }
}, () => { /* 建场景已失败并显示错误态，这里不重复处理 */ });

/**
 * 顶栏/待选条的**实测高度**必须在启动时就写进 CSS 变量，而不是等到第一次开零件库。
 *
 * 为什么：`ensureLibrary()` 里的 ResizeObserver 只在用户第一次打开库时才建立。
 * 768–999px 顶栏在**首屏就已经折成两行**（实测 scrollHeight 83 / clientHeight 46），
 * 若首帧没有 `--topbar-bottom`，CSS 退回 76px → 待选条被顶栏压住，
 * 直到用户点开零件库那一刻才"突然变正常"。这类"要先点一下才对"的布局缺陷
 * 在截图与人工走查里很容易被记成"偶发"。
 *
 * 这里在模块加载时先测一次、boot 完成后再测一次；ResizeObserver（库初始化时建立）
 * 负责后续变化。三条路径写同一组变量，幂等。
 */
const chromeVarCache = Object.create(null);
function syncChromeHeights() {
  const set = (name, px) => {
    if (!(px > 0)) return;
    const val = `${Math.round(px)}px`;
    if (chromeVarCache[name] === val) return;
    chromeVarCache[name] = val;
    document.documentElement.style.setProperty(name, val);
  };
  const tb = document.getElementById('topbar');
  if (tb) {
    const r = tb.getBoundingClientRect();
    set('--topbar-h', r.height);
    set('--topbar-bottom', r.bottom);
  }
  const tray = document.getElementById('traybar-region');
  if (tray) {
    const r = tray.getBoundingClientRect();
    set('--tray-h', r.height);
    set('--tray-bottom', r.bottom);
  }
  const stepbar = document.getElementById('stepbar');
  if (stepbar) {
    const r = stepbar.getBoundingClientRect();
    if (r.height > 0) {
      const val = `${Math.ceil(r.height)}px`;
      if (chromeVarCache['--bk-stepbar-h'] !== val) {
        chromeVarCache['--bk-stepbar-h'] = val;
        document.documentElement.style.setProperty('--bk-stepbar-h', val);
        document.body?.style?.setProperty('--bk-stepbar-h', val);
      }
    }
  }
}
syncChromeHeights();
if (typeof ResizeObserver === 'function') {
  try {
    let chromeRoRaf = 0;
    const chromeRo = new ResizeObserver(() => {
      if (chromeRoRaf) return;
      chromeRoRaf = requestAnimationFrame(() => {
        chromeRoRaf = 0;
        syncChromeHeights();
      });
    });
    for (const id of ['topbar', 'traybar-region', 'stepbar']) {
      const el = document.getElementById(id);
      if (el) chromeRo.observe(el);
    }
  } catch { /* 老浏览器：保留上面的单次测量 */ }
}
addEventListener('resize', syncChromeHeights, { passive: true });
bootReady.then(syncChromeHeights, () => {});

/**
 * CLI `--shot` / `--view book` 直达路径。
 *
 * 这条路径**同步**执行且必须在 `finishBoot` 之后：它读 `modelScene.S.steps`、
 * 调 `goStep` / `selectInScene` / `setView`，都要求装配 UI 与首屏渲染已就绪。
 * SHOT 下 `bootReady` 是同步 resolve 的（`load` 不走分批），所以这里用
 * `await` 等它——CLI 不在首屏时间预算内，同步等没有副作用。
 */
async function bootShotPath() {
  await bootReady;
  if (SHOT) {
  document.body.classList.add('shot');
  document.body.style.background = 'transparent';
  if (triGrid?.group) triGrid.group.visible = false;
  const W = +params.get('w') || 1200, H = +params.get('h') || 900;
  els.viewport.style.cssText = `position:static;width:${W}px;height:${H}px;background:transparent`;
  els.stage.style.cssText = `width:${W}px;height:${H}px;flex:none;background:transparent;min-height:0`;
  resizeCanvas();
  if (params.has('step')) {
    const idx = modelScene.S.steps.findIndex((s) => s.n === +params.get('step'));
    goStep(idx >= 0 ? idx : modelScene.S.steps.length - 1, false);
  }
  if (params.has('emode')) modelScene.S.emode = params.get('emode') === 'module' ? 'module' : 'layer';
  modelScene.S.explode.target = (+params.get('explode') || 0) / 100;
  modelScene.computeExplodeTargets(true);
  modelScene.S.explode.cur = modelScene.S.explode.target;
  if (modelScene.S.explode.target > 0) {
    const pct = Math.round(modelScene.S.explode.target * 100);
    if ($('#explode')) { $('#explode').value = String(pct); paintRange($('#explode')); }
    if ($('#explode-val')) $('#explode-val').textContent = `${pct}%`;
    syncBottomBarMode('explode');
  }
  for (const kv of (params.get('mech') || '').split(',').filter(Boolean)) {
    const [id, v] = kv.split(':');
    modelScene.setJoint(id, +v);
    const mm = modelScene.S.mechs.find((x) => x.m.id === id);
    if (mm) mm.cur = mm.target = +v;
  }
  if (params.get('status') === '1') { modelScene.S.opts.status = true; modelScene.refreshLook(); }
  if (params.has('sel')) { selectInScene(params.get('sel')); sceneAdapter.setSelectionVisual([params.get('sel')]); }
  modelScene.frameUpdate(1);
  // 相机必须在画布达到最终尺寸之后再取景：先用目标 w/h 定尺寸，再 setView。
  // 否则 fitDistance 会用旧的 aspect / 可见区推算距离，截图里的模型会被裁掉一截。
  resizeCanvas();
  controls.enableDamping = false;
  if (params.get('ortho') === '1') {
    shadowFrames = 0;
    if (shadow.group) shadow.group.visible = false;
  }
  setView(+(params.get('az') ?? VIEW[0]), +(params.get('el') ?? VIEW[1]), +params.get('zoom') || 1, false);
  if (params.get('ortho') === '1') {
    const { box, target } = modelScene.contextFit();
    camera.lookAt(target);
    camera.updateMatrixWorld();
    let hw = 0, hh = 0;
    for (let i = 0; i < 8; i++) {
      _corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).applyMatrix4(camera.matrixWorldInverse);
      hw = Math.max(hw, Math.abs(_corner.x));
      hh = Math.max(hh, Math.abs(_corner.y));
    }
    if (hw > 0 && hh > 0) {
      const ar = canvas.width / Math.max(1, canvas.height);
      if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
      hw *= 1.08;
      hh *= 1.08;
      const oc = new THREE.OrthographicCamera(-hw, hw, hh, -hh, 0.1, 4000);
      oc.position.copy(camera.position);
      oc.quaternion.copy(camera.quaternion);
      oc.lookAt(target);
      oc.updateMatrixWorld();
      orthoCam = oc;
      camera = oc;
      controls.object = oc;
      controls.target.copy(target);
      controls.update();
    }
  }
} else if (params.get('view') === 'book') {
  // CLI 直连（`brickkit viewer --view book` / 打印页）仍然需要**内联**渲染图纸：
  // 那个入口没有用户点击、不能弹新标签页。这里把独立页的同一份 HTML 片段
  // 注入到 body，页面进入一个纯图纸状态（与交互式「打开图纸」按钮走同一生成器，
  // 不出现两套图纸模板）。
  document.body.dataset.view = 'display';
  document.body.classList.add('book-direct');
  renderDirectBookletInPage();
}
}
bootShotPath();

// 渲染循环
let last = performance.now();
let frames = 0;
let shadowFrames = 3;
/** 第一帧真正画出来的时刻（性能归因：模型可见）。 */
let firstFrameDrawn = false;
renderer.setAnimationLoop((t) => {
  const dt = Math.min(0.05, (t - last) / 1000);
  last = t;
  // 只跳过「图纸占满视口」这一种情况。旧写法 return 掉了整个循环，
  // 于是从图纸返回搭建后循环虽然还在跑，但 display.mode 仍是 'book'（返回按钮没复位），
  // 主场景永远不再绘制——用户看到画布空白。现在 display.mode 由 backToBuild 复位，
  // 这里额外要求 nav.state 也在 book 才跳过，作为第二道保险。
  // 图纸已独立成页；主循环不再有「book 期间整段跳过」的分支（它曾让返回后画布一直空白）。
  //
  // 画布尺寸为 0（还没量到 / 被 hidden 过）时先**尝试补量一次**再决定跳过。
  // 旧实现直接 return：首帧时 drawSize 还是 0，于是这一帧什么都不做，
  // 而 resizeCanvas 只由 ResizeObserver 驱动——如果观测器在挂载时不触发回调，
  // drawSize 就永远停在 0，主循环每帧空转、模型永不出现（实测：首屏 rAF 计数停住）。
  if (!drawSize.w || !drawSize.h) {
    if (!resizeCanvas()) return;
  }
  // 启动期闸门：program 还在并行编译（compileAsync），此时硬渲染会把链接等待搬回主线程。
  // 只停渲染，不停循环——rAF 继续跑，页面与外壳照常响应。
  if (renderGate && !SHOT) return;
  modelScene.frameUpdate(dt);
  if (lightingRig?.update(dt, { reduceMotion: reduceMotion() })) requestRender();
  const canAutoShowcase = !SHOT && !reduceMotion()
    && document.body.dataset.view === 'display'
    && display.mode === '3d'
    && modelScene.S.explode.target === 0
    && !modelScene.S.playing
    && modelScene.S.stepIdx === modelScene.S.steps.length - 1;
  if (showcaseMotion?.shouldTriggerIdle?.(performance.now(), canAutoShowcase)) {
    showcaseMotion.playIdleCue();
    syncMotionBtn();
  }
  const wasShowcaseRunning = Boolean(showcaseMotion?.getState?.().running);
  if (showcaseMotion?.update(dt, { reduceMotion: reduceMotion(), nowMs: performance.now() })) requestRender();
  if (wasShowcaseRunning && !showcaseMotion?.getState?.().running) syncMotionBtn();
  // 三向网格按相机方向弱化正对视线的那面墙；同时把相机位置喂进去驱动「远端淡出」
  // （v3 全屏舞台要求网格铺满视口且自然消隐，不能露出几何边缘）。
  triGrid.setTarget(controls.target);
  triGrid.update(camera.position.clone().sub(controls.target).normalize(), camera.position);
  // 相机动画必须在 controls.update() **之前**写值：
  // OrbitControls.update() 会按它内部缓存的球坐标（基于上一帧的 target/position）
  // 重新算 position 并覆盖我们写入的值。旧顺序（先 update 再 lerp）导致
  // 「适合模型 / 重置视角」的动画被立刻抵消——实测相机 target 永远停在初始值，
  // 三级链条的末端件因此投影到屏幕外（x=-513）。
  if (camAnim.t < 1) {
    camAnim.t = Math.min(1, camAnim.t + dt / 0.6);
    const e = 1 - Math.pow(1 - camAnim.t, 3);
    camera.position.lerpVectors(camAnim.p0, camAnim.p1, e);
    controls.target.lerpVectors(camAnim.t0, camAnim.t1, e);
    requestRender();
  }
  controls.update();
  if (Math.abs(activeViewRoll) > 1e-4) { camera.rotateZ((activeViewRoll * Math.PI) / 180); camera.updateMatrixWorld(); }
  if (shadowFrames > 0) { shadow.render(); shadowFrames -= 1; requestRender(); }
  if (modelScene.S.xray) updateXrayBoxes();
  if (renderRequested || SHOT) {
    const isFirstRender = !firstFrameDrawn;
    if (isFirstRender) perfMark('render:begin');
    renderer.render(scene, camera);
    renderRequested = false;
    if (isFirstRender) { firstFrameDrawn = true; perfMark('frame:1'); }
  }
  if (SHOT && ++frames === shotFrames) window.__shotReady = true;
});

if (SHOT) {
  window.__bkShot = (az, el, zoom = 1, fixed = null) => {
    frames = 0;
    shotFrames = 1;
    window.__shotReady = false;
    controls.enableDamping = false;
    camera = perspCam;
    controls.object = perspCam;
    setView(+az, +el, +zoom || 1, false);
    if (params.get('ortho') === '1') {
      shadowFrames = 0;
      if (shadow.group) shadow.group.visible = false;
      /**
       * 固定相机（M10）：`fixed = { center:[x,y,z], hw, hh, roll? }` 时**完全跳过按模型包围盒
       * 自动取景**，直接用给定的相机中心与半宽/半高构造正交相机。用途只有一个：
       * 让"同一世界坐标 → 同一屏幕像素"在**不同候选模型**之间保持不变，否则包围盒一变
       * （例如右翼外移 1 格），自动取景会连中心与缩放一起变，两张图根本无法逐像素比。
       * 缺省（不传 fixed）走原有 contextFit 分支，行为逐位不变。
       */
      const useFixed = fixed && Array.isArray(fixed.center) && fixed.center.length === 3
        && Number.isFinite(fixed.hw) && fixed.hw > 0 && Number.isFinite(fixed.hh) && fixed.hh > 0;
      if (useFixed) {
        const a = (+az * Math.PI) / 180, e = (+el * Math.PI) / 180;
        const dir = new THREE.Vector3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
        const target = new THREE.Vector3(fixed.center[0], fixed.center[1], fixed.center[2]);
        const oc = new THREE.OrthographicCamera(-fixed.hw, fixed.hw, fixed.hh, -fixed.hh, 0.1, 4000);
        oc.position.copy(target).addScaledVector(dir, 1000);
        oc.up.set(0, 1, 0);
        oc.lookAt(target);
        oc.updateMatrixWorld();
        orthoCam = oc;
        camera = oc;
        controls.object = oc;
        controls.target.copy(target);
        controls.update();
        // 滚转必须在 controls.update() **之后**施加：OrbitControls.update() 会 lookAt(target)，
        // 把先施加的 roll 覆盖掉（与 setView 里的顺序一致）。
        activeViewRoll = Number.isFinite(fixed.roll) ? fixed.roll : 0;
        if (Math.abs(activeViewRoll) > 1e-4) { camera.rotateZ((activeViewRoll * Math.PI) / 180); camera.updateMatrixWorld(); }
      } else {
        const { box, target } = modelScene.contextFit();
        camera.lookAt(target);
        camera.updateMatrixWorld();
        let hw = 0, hh = 0;
        for (let i = 0; i < 8; i++) {
          _corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
            .applyMatrix4(camera.matrixWorldInverse);
          hw = Math.max(hw, Math.abs(_corner.x)); hh = Math.max(hh, Math.abs(_corner.y));
        }
        if (hw > 0 && hh > 0) {
          const ar = canvas.width / Math.max(1, canvas.height);
          if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
          hw *= 1.08; hh *= 1.08;
          const oc = new THREE.OrthographicCamera(-hw, hw, hh, -hh, 0.1, 4000);
          oc.position.copy(camera.position); oc.quaternion.copy(camera.quaternion); oc.lookAt(target); oc.updateMatrixWorld();
          orthoCam = oc;
          camera = oc; controls.object = oc;
          controls.target.copy(target);
          controls.update();
        }
      }
    }
    modelScene.S.dirty = true;
    requestRender();
    return true;
  };
  // 能力标记：固定相机（第 4 参数）只有新构建设置它。调用方必须先查这个标记，
  // 否则对着旧构建传 fixed 会被静默忽略、悄悄退回"按包围盒自动取景"——
  // 那正是 M10 要排除的误差来源，绝不能静默发生。
  window.__bkShotSupportsFixedCamera = true;
}

window.__bkIdShot = (az, el, zoom = 1, rw, rh, fixed = null) => renderIdShot({
  THREE, renderer, scene, camera, canvas,
  modelState: modelScene.S,
  selBox: typeof selBox !== 'undefined' ? selBox : null,
  shadow,
  xrayGroup,
  shotFn: typeof window.__bkShot === 'function' ? window.__bkShot : null,
  az, el, zoom, rw, rh, fixed,
});

// 供 QA / CLI 使用的只读接口（不暴露可写内部结构）
/**
 * 世界点 → **页面**坐标（clientX/clientY 同口径）。
 *
 * projectWorldPoint 返回的是画布内坐标（CLI 截图用，画布通常从 0 开始）；
 * 但指针事件给的是 clientX/clientY，画布在工作台里还有 topbar/待选条的偏移
 * （1440×900 时画布从 y=160 起）。两者混用会让命中测试整体偏移 160px——
 * 实测表现为「明明点在杆上却 pick 到 null」。
 */
function projectWorldToClient(wx, wy, wz) {
  /**
   * 直接用**归一化设备坐标 × 视觉矩形**，不经过 `projectWorldPoint`。
   *
   * 旧写法是 `projectWorldPoint(...)`（返回「画布内像素」，分母用视觉宽 `r.width`）
   * 再加 `r.left / r.top`。滚动过渡期间 `#viewport` 是 fixed + `transform: scale()`，
   * 视觉矩形的 `left/top/width` 全都含 transform，于是位移被**算了两次**：
   *   · `projectWorldPoint` 用 `r.width`（已缩放）把 NDC 放大；
   *   · 外面再加 `r.left`（已含缩放位移）。
   * 实测后果：`scrollY` 从 60 涨到 600、`#viewport` 的 transform 从
   * `scale(0.982) translate(-9.5, 4.8)` 变到 `scale(0.9665) translate(-17.8, 9.0)`，
   * 而投影出来的 y 恒为 462 —— 调用方（`qa-r2-accept` 的「滚动位置变化时模型投影同步变化」、
   * 命中测试、可见性判定）会以为模型没动。
   *
   * 现在只做一次换算：NDC → 视觉矩形内的位置 → 加矩形原点。每项都含 transform，恰好一次。
   */
  camera.updateMatrixWorld();
  const v = new V3(wx, wy * PLATE, wz).project(camera);
  const r = canvas.getBoundingClientRect();
  const w = r.width || canvas.clientWidth || canvas.width;
  const h = r.height || canvas.clientHeight || canvas.height;
  return { x: r.left + (v.x * 0.5 + 0.5) * w, y: r.top + (-v.y * 0.5 + 0.5) * h, z: v.z };
}

/**
 * 世界坐标 → 画布内像素。
 *
 * 尺寸必须用 `getBoundingClientRect()` 的**视觉**尺寸，不能用 `clientWidth/clientHeight`：
 * 滚动过渡期间 #viewport 被 transform 缩放，`clientWidth` 仍是布局尺寸（588），
 * 而实际显示只有 375px。两者混用会让投影落在「布局坐标系」里，而调用方（命中测试、
 * QA 可见性判定）拿到的是「视觉坐标系」的位置——实测 768×1024 下模型底边被判成 1056，
 * 而 canvas 实际底边在 943，于是 5/21 个采样点被误判为"模型出屏"。
 */
function projectWorldPoint(wx, wy, wz) {
  camera.updateMatrixWorld();
  const v = new V3(wx, wy * PLATE, wz).project(camera);
  const r = canvas.getBoundingClientRect();
  const w = r.width || canvas.clientWidth || canvas.width;
  const h = r.height || canvas.clientHeight || canvas.height;
  return { x: (v.x * 0.5 + 0.5) * w, y: (-v.y * 0.5 + 0.5) * h, z: v.z };
}

// ══════════════════════════════════════ 全库按件真实几何（catalog/geom）的页面接线
//
// 这一节把「按件懒加载」接到三个消费方上，缺一个用户就会看到两套形状：
//   ① 库卡缩略图/徽标 —— 出图前先等这一件的资产（makeAssetAwareThumbnails 的资产门），
//      加载完成后重取可见卡的图与徽标；
//   ② 详情预览 —— 打开时发起加载，加载完成且仍在看这一件时原地换几何；
//   ③ 舞台 —— 首屏建场景前按模型用到的件预取；之后才到的资产只在
//      「没有停在某一步 / 没有爆炸 / 没有选择 / 没有拖动关节」时重建一次，绝不打断操作。
//
// 铁律：资产拿不到（file:// / 404 / 解压失败）时**不改任何显示逻辑**，
// 继续画参数化外形，并由 displayGeometryStatus 的 why 说明原因（UI 如实标注）。

/** 首屏预取的资产体积上限（按清单声明值，gzip 字节）：超过就只取前若干件，别把首屏拖成下载。 */

function loadModel(m, opts = {}) {
  const isDraft = Boolean(m && m.kind === 'brickkit-workbench-draft' && m.model);
  const incoming = isDraft
    ? (m.name ? { ...m.model, meta: { ...(m.model.meta || {}), name: m.name } } : m.model)
    : m;
  const problem = modelLoadProblem(incoming);
  if (!problem.ok) {
    const cleanMsg = cleanImportErrorMessage(problem.message);
    toast(`未打开：${cleanMsg}`, true);
    return { ok: false, reason: cleanMsg, code: problem.code };
  }
  const res = documentStore.replaceModel(incoming);
  if (!res || res.ok === false) {
    const cleanMsg = cleanImportErrorMessage(res?.errors?.[0]?.msg || '模型校验未通过');
    toast(`未打开：${cleanMsg}`, true);
    return { ok: false, reason: cleanMsg, code: res?.errors?.[0]?.code || 'model-invalid' };
  }
  if (isDraft && Array.isArray(m.tray)) tray.reset(m.tray);
  draftCtrl.resetNewDocument();
  if (isDraft && m.docId) draftCtrl.applyRestoredMeta(m);
  if (els.name) els.name.value = documentStore.getSnapshot().name;
  setInstanceSeq(maxInstanceSeq(documentStore.modelSnapshot()));
  afterCommitRefresh();
  if (isDraft && applyDraftExtras(m)) {
    scheduleAudit();
    return { ok: true };
  }
  if (!opts.keepCamera) {
    userMoved.v = false;
    setView(...VIEW, 1, false);
  }
  scheduleAudit();
  return { ok: true };
}

window.brickkit = {
  loadModel: (m, opts) => loadModel(m, opts),
  lighting: {
    setPreset: (id) => {
      if (!LIGHT_PRESETS[id]) return lightingRig.getState();
      lightingRig.applyPreset(id, { immediate: reduceMotion() });
      if (!SHOT && envMode() === 'pmrem') ensureEnvironment(id);
      syncLightingUI();
      requestRender();
      return lightingRig.getState();
    },
    setParams: (opts) => {
      const next = lightingRig.setParams(opts);
      syncLightingUI();
      requestRender();
      return next;
    },
    getState: () => lightingRig.getState(),
  },
  setCutaway: (on) => {
    const res = modelScene.setCutaway?.(on);
    syncCutawayBtn();
    requestRender();
    return Boolean(res);
  },
  getCutaway: () => Boolean(modelScene.S.cutaway),
  motion: {
    start: (opts) => { const r = showcaseMotion?.start?.(opts); syncMotionBtn(); requestRender(); return Boolean(r); },
    replay: (opts) => { const r = showcaseMotion?.replay?.(opts); syncMotionBtn(); requestRender(); return Boolean(r); },
    playIdleCue: (opts) => { const r = showcaseMotion?.playIdleCue?.(opts); syncMotionBtn(); requestRender(); return Boolean(r); },
    interrupt: () => { showcaseMotion?.interrupt?.(); syncMotionBtn(); requestRender(); return false; },
    stop: (opts) => { showcaseMotion?.stop?.(opts); syncMotionBtn(); requestRender(); return false; },
    toggle: () => { const r = showcaseMotion?.toggle?.(); syncMotionBtn(); requestRender(); return Boolean(r); },
    setMuted: (flag) => { const r = showcaseMotion?.setMuted?.(flag); syncMotionBtn(); return Boolean(r); },
    getState: () => showcaseMotion?.getState?.() || null,
  },
  goStep, setView, setMode, setDisplayMode, pickPart, cameraSnapshot, select: selectInScene,
  selectPart: (id) => selectInScene(id),
  projectWorldPoint,
  toast,
  setXray,
  getXray: () => {
    const S = modelScene.S;
    return {
      on: !!S.xray,
      auditMs: S.xrayStat?.ms ?? null,
      byPart: new Map([...(S.xrayByPart || [])].map(([id, v]) => [id, { level: v.level, codes: [...v.codes] }])),
      entries: (S.xrayEntries || []).map((e) => ({ ...e, parts: e.parts.slice() })),
      boxes: getXrayBoxes().map((b) => ({ ids: b.ids.slice(), visible: b.helper.visible, box: b.box.isEmpty() ? null : b.box.clone() })),
      groupVisible: xrayGroup.visible,
      groupChildren: xrayGroup.children.length,
    };
  },
  gradeXray: xrayGradeReport,
  loadPhotos,
  getPhotoFiles: () => {
    const arr = (PW.lastFiles || []).slice();
    return { files: arr, length: arr.length };
  },
  selectPhoto,
  getActivePhoto,
  rehydratePhotoMask: async (target) => {
    const p = target || getActivePhoto();
    if (!p) return { ok: false, reason: 'no-photo' };
    const res = await rehydratePhotoMask(p);
    if (res?.ok && getActivePhoto() === p) {
      updateMaskStatusBadge(p.maskReviewed === true);
      window.brickkit?.renderMaskCanvas?.();
      renderPhotoList();
      renderPhotoOverlay();
      compareActivePhoto();
    }
    return res;
  },
  setOrtho,
  setOverlayMode,
  setOpacity: (val) => {
    PW.opacity = +val;
    const s = $('#photo-opacity');
    if (s) { s.value = String(val); paintRange(s); }
    if ($('#val-opacity')) $('#val-opacity').textContent = `${val}%`;
    renderPhotoOverlay();
  },
  setWipe: (val) => {
    PW.wipe = +val;
    const s = $('#photo-wipe');
    if (s) { s.value = String(val); paintRange(s); }
    if ($('#val-wipe')) $('#val-wipe').textContent = `${val}%`;
    renderPhotoOverlay();
  },
  proposeSubjectBox,
  setSubjectBox: (box) => {
    const p = getActivePhoto();
    if (p) {
      p.subject = box;
      updateSubjectBoxDOM();
      compareActivePhoto();
    }
  },
  compareActivePhoto,
  exportPhotosJson,
  photoState: PW,
  reviewWizard: null,
  idShot: (az, el, zoom, rw, rh) => window.__bkIdShot(az, el, zoom, rw, rh),
  __renderRecoveryForTest: recoveryTextForTest,
  // 页面坐标（clientX/clientY 口径）投影：指针相关的测试与集成用它，不要混用画布内坐标
  projectWorldToClient,
  state: modelScene.S,
  // 只读查询：取景盒与相机目标（QA/集成用来核对「适合模型」是否真的重新取景）
  contextFit: () => {
    const fit = modelScene.contextFit();
    return {
      min: fit.box.min.toArray(), max: fit.box.max.toArray(),
      target: fit.target.toArray(), boxEmpty: fit.box.isEmpty(),
      // 模型在场景里的居中位移：root.position = (-center.x, 0, -center.z)。
      // 「世界坐标 → 屏幕像素」的固定投影必须用它把**模型 at 坐标**换算到场景坐标，
      // 否则投影会整体偏掉半个机身（M10 实测 x 偏 6.5 格）。
      center: modelScene.S?.center?.toArray?.() ?? null,
    };
  },
  workbench: {
    document: documentStore, tray, placement, engine, catalogIndex, events, sceneAdapter, mouseDrag, assemblyUI,
    // 零件库的只读入口（QA / 集成用）：close 是「回到搭建页」的公开动作，
    // 与 UI 上的关闭按钮走同一条路径；不暴露内部 DOM。
    library: {
      open: () => ensureLibrary().open(),
      close: () => libraryUI?.close?.(),
      /**
       * 详情旋转输入的只读诊断（验收脚本用）：合帧次数、残余补发/丢弃、待发像素。
       * 只读；不暴露任何写入口。详情未打开时返回 null。
       */
      orbitDiagnostics: () => libraryUI?.dialog?.detail?.orbitDiagnostics?.() || null,
      /**
       * 「显示全部」开关（默认关闭）。
       *
       * 默认口径是「只列可添加」（有接口 且有真实几何）；需要核查全库时打开它。
       * UI 上同一个开关在筛选行里（注入的 checkbox），两条路径写的是同一份状态。
       */
      setShowAll: (on) => {
        const next = catalogIndex.setShowAll(on);
        try { syncDataScopeToggle(); } catch { /* 未就绪 */ }
        try { libraryUI?.dialog?.refresh?.(); } catch { /* 未就绪 */ }
        return next;
      },
      showAll: () => Boolean(catalogIndex.showAll),
      /** 可添加派生统计（诊断/验收：可添加 N 件 / 全库 M 件） */
      addableStats: () => catalogIndex.addableStats(),
    },
  },
  // 关节运动请求的唯一入口（QA 与外部集成用；与 UI 单击/拖动/滑块/键盘走同一条路径）
  requestJointValue: (id, value, opts) => requestJointValue(id, value, opts || {}),
  // 画布关节拖动（试玩模式）：只暴露只读状态与显式入口，内部几何换算不外泄
  jointDrag: {
    get active() { return jointDrag.active; },
    get state() { return jointDrag.state; },
    jointForPart: (partId) => jointDrag.jointForPart(partId),
    handlesVisible: () => sceneAdapter.jointHandlesVisible(),
    cancel: () => jointDrag.cancel(),
  },
  // 装配 UI 的操作入口（QA 与外部集成用；同样是只暴露方法，不暴露内部状态）
  get assembly() { return assemblyUI; },
  thumbnails,
  openLibrary: () => ensureLibrary().open(),
  // 详情预览的只读诊断（QA 用）：说明「画了什么、画到哪」。不含任何写入口。
  detailPreview: () => libraryUI?.dialog?.detail?.adapter?.debugSummary?.() || null,
  /**
   * 显示几何审计（只读）：各来源命中数、仍是参数化外形的零件、包元数据。
   * 供 QA 与覆盖账本核对「库里/详情/舞台画的是不是真实网格」，避免用肉眼判断。
   */
  geometryAudit: () => geometryAuditSnapshot(),
  /** 舞台几何来源追踪（只读）：哪条分支真的被走了几次 —— 用来证伪「--geom param 已生效」。 */
  geomTrace: () => modelScene.geomTrace(),
  /**
   * **几何账本（合并口径）**：把「显示层来源统计」与「舞台分支计数」放在一处，
   * 并显式声明哪些路径**没有**被统计 —— 比分散在三处计数更容易看出漏洞。
   *
   * 覆盖：
   *   · display —— partDisplayGeometry 的 embedded/pack/param 命中（缩略图、详情、候选预览共用）
   *   · stage   —— model-scene.geomFor 的四条分支（embedded/displayReal/displayParam/directParam）
   * 未覆盖（如实声明，不假装统计到了）：
   *   · booklet —— src/viewer/booklet.js 直接调 partGeometry，不进 display 统计；
   *     但它调的是同一个 partGeometry，forceParam 对它同样生效（行为正确、统计缺失）。
   *   · 缩略图命中持久化缓存时不会重新解析，因此也不会增加 display 计数。
   */
  geometryLedger: () => ({
    display: geometryAuditSnapshot(),
    stage: modelScene.geomTrace(),
    coverage: {
      display: 'partDisplayGeometry（缩略图/详情/候选预览共用）',
      stage: 'model-scene.geomFor 四条分支',
      notCounted: ['booklet（直接调 partGeometry，行为正确但未入账）', '缩略图持久化命中（不重新解析，不增加计数）'],
    },
  }),
  /**
   * **全库按件真实几何**（catalog/geom/<id>.bin.gz）的只读状态与显式入口。
   *
   * 为什么要有这个出口：验收与 QA 必须能回答「这一件现在到底是什么来源、有没有真实几何、
   * 拿不到时是因为什么」，而不是靠肉眼看缩略图像不像。
   */
  /**
   * **零件库口径快照**（只读，QA/验收判定用）：全库多少件、可添加多少件、当前列表显示多少件、
   * 「可添加」结论来自权威清单还是现算、有多少可添加件缺真实几何、几何清单来自内联还是运行时。
   *
   * 为什么需要它：只看屏幕数不清「3958 件里到底显示了几件」，也分不清
   * 「默认只列可添加」的过滤是真生效还是碰巧列表很短。
   */
  /**
   * **库卡只读探针**（验收用）：当前可见卡的实时状态。
   *
   * 判据刻意分两栏：`simplified` 是**实时**结论（displayGeometryStatus），
   * `badgeStale` 是屏幕上的标牌是否与它不一致 —— 这两栏分开，才能一眼看出
   * 「几何已经真实但标牌没撤掉」这类缺陷（本轮实测 28/30 张卡就是这样）。
   */
  libraryCards: () => {
    const out = [];
    const root = libraryUI && libraryUI.dialog && libraryUI.dialog.el;
    if (!root || typeof root.querySelectorAll !== 'function') return out;
    for (const card of root.querySelectorAll('.wb-lib-card')) {
      const partId = String(card.dataset.part || '');
      const img = card.querySelector('.wb-lib-card-thumb');
      const src = img ? String(img.src || '') : '';
      let st = null;
      try { st = partId ? displayGeometryStatus(partId, LDRAW) : null; } catch { st = null; }
      const simplified = Boolean(st && !st.real);
      const hasBadge = card.classList.contains('is-simplified');
      out.push({
        partId,
        simplified,
        source: st ? st.source : null,
        why: st ? (st.why || '') : '',
        thumbSrc: src.slice(0, 48),
        thumbKind: /^data:image\/(png|jpeg)/.test(src) ? 'bitmap' : (src ? 'placeholder' : 'none'),
        placeholder: img ? img.dataset.placeholder === '1' : null,
        badge: hasBadge,
        badgeStale: hasBadge !== simplified,
      });
    }
    return out;
  },
  librarySnapshot: () => {
    const stats = (() => { try { return catalogIndex.addableStats(); } catch { return null; } })();
    const manifest = (() => { try { return geomAssetStats(); } catch { return null; } })();
    let shown = 0;
    let missingAsset = 0;
    try {
      const res = catalogIndex.filter({ sort: 'id' });
      shown = res.total;
      for (const row of res.items) {
        if (!row.addable) continue;
        if (!hasRealGeometry(row.partId, LDRAW)) missingAsset += 1;
      }
    } catch { /* 索引未就绪 */ }
    return {
      total: stats ? stats.total : (catalogIndex.size || 0),
      addable: stats ? stats.addable : null,
      shown,
      source: stats && stats.editableList !== null ? 'editable-parts' : 'derived',
      editabledParts: stats ? stats.editableList : null,
      missingAsset,
      showAll: Boolean(catalogIndex.showAll),
      filtering: stats ? stats.filtering : null,
      manifest: {
        source: manifest ? (manifest.manifestState === 'inline' ? 'inline' : manifest.manifestState === 'fetched' ? 'fetch' : 'none') : 'none',
        count: manifest && manifest.manifest ? manifest.manifest.count : 0,
        base: manifest && manifest.manifest ? manifest.manifest.base : null,
        baseActive: manifest && manifest.base ? manifest.base.active : null,
        baseCandidates: manifest && manifest.base ? manifest.base.candidates : [],
      },
    };
  },
  geomAssets: {
    /** 清单规模/缓存/失败分布（只读快照） */
    status: () => geomAssetStats(),
    /** 单件：清单是否声明、是否已加载、失败原因与给用户看的说明 */
    of: (partId) => geomAssetStatusOf(partId),
    /** 显式加载一件（返回解码后的 groups/lines；失败返回 null，不抛） */
    load: (partId) => loadGeomAsset(partId),
    /** 清单里是否有这件（同步） */
    declared: (partId) => hasGeomAsset(partId),
    /** 批量预取（去重、失败静默） */
    prefetch: (ids) => prefetchGeometryAssets(ids),
    /** 失败原因 → 中文说明（UI 文案的唯一来源） */
    describeFailure: (reason) => describeGeomAssetFailure(reason),
    /** 原始监听器（加载成功即回调；主会话内部用的是 display-geometry 那层带清缓存的） */
    onLoaded: (fn) => registerGeomAssetListener(fn),
  },
  /** 单件显示几何状态（只读，不触发冷建）。 */
  geometryStatusOf: (partId) => displayGeometryStatus(partId, LDRAW),
  hasLdrawPack: () => hasLdrawPack(),
  /**
   * 单件**显示几何本体**（只读）：`{ source, real, datum, fit, bbox, triCount }`。
   *
   * 供屏幕核对用（tools/qa-geom-align-screen.mjs）：要判断「渲染出来的凸点是否在
   * 声明位置」，必须能拿到实际喂给渲染器的网格包围盒与安装面结论，而不是再算一遍。
   * 返回的是同一个缓存对象，调用方不得修改。
   */
  geomOf: (partId, color = 16) => {
    try {
      const g = modelScene.geometryOf(partId, color);
      if (!g) return null;
      const bb = g.bbox || g.main?.boundingBox || null;
      return {
        source: g.source || null,
        real: Boolean(g.real),
        why: g.why || '',
        datum: g.datum || null,
        fit: g.fit || null,
        triCount: g.triCount ?? null,
        bbox: bb ? { min: bb.min.toArray(), max: bb.max.toArray() } : null,
      };
    } catch { return null; }
  },
  /**
   * 单件**声明的**连接器（只读，世界坐标）。
   *
   * 屏幕核对需要它：要回答「渲染出来的凸点是否与声明位置同一处」，必须同时拿到
   * ① 渲染器实际持有的网格顶点、② core 用来做扣合判定的连接器坐标。
   * 后者是唯一权威实现（`partConnectors`），不能为了测试另写一份。
   *
   * @param {object} part `{ part, at, up, rot, snot, color }`（与模型里的零件同形）
   * @returns {{studs:Array, receptors:Array}|null}
   */
  connectorsOf: (part) => {
    try {
      const def = cat.parts[part?.part];
      if (!def) return null;
      const conn = partConnectors({ id: 'probe', color: 16, ...part }, def);
      const round = (v) => Math.round(v * 1e4) / 1e4;
      const mv = (c) => ({
        kind: c.kind, dir: c.dir, axis: c.axis, label: c.label || '',
        pos: c.pos.map(round), ly: c.ly ?? null, i: c.i, k: c.k,
      });
      return { studs: conn.studs.map(mv), receptors: conn.receptors.map(mv) };
    } catch { return null; }
  },
  /** 零件目录条目（只读，屏幕核对用来判断尺寸/高度声明）。 */
  partDefOf: (partId) => cat.parts[partId] || null,
};

if (!SHOT) {
  /**
   * **取景必须在场景建好之后**。
   *
   * 这段原本在顶层同步执行。分批启动后它在 `finishBoot` 之前就跑完了——
   * 那时 `modelScene.S` 还是空的（bbox 是占位的 0..1），`setView` 按空包围盒算距离，
   * 于是相机停在错误位置：实测当前构建相机 (18.8, 21.8, 26.8)，
   * 而审计构建是 (26.8, 28.6, 38.3) —— 模型被放大了约 43%，
   * 直接导致 `qa-r2-accept` 的「滚动时模型投影同步变化」判据失败
   *（模型顶边恒在 462px，视觉上像"没动"）。
   *
   * 现在挂在 `bootReady` 之后，与 `finishBoot` 同一时机。
   */
  bootReady.then(() => {
    if (SHOT) return;
    resizeCanvas();
    const restoredView = bootRestoredDraft?.parsed ? applyDraftExtras(bootRestoredDraft.parsed) : false;
    if (!restoredView) {
      setView(...VIEW, 1, false);
      // 首屏构图占可用画面约 70%（PRD §3.3）
      const dir = camera.position.clone().sub(controls.target);
      camera.position.copy(controls.target).add(dir.multiplyScalar(1 / 0.7));
      requestRender();
    }
    if (bootRestoredDraft) notify('已恢复上次草稿');
  }, () => { /* 建场景失败：保留默认相机，不取景 */ });
  // 空闲预热零件库：让用户第一次点开时不必等构建。
  //
  // 但预热本身是一次同步 DOM 构建（实测数百毫秒到 1s 级），**绝不能和用户的滚动/拖动抢主线程**。
  // 旧实现固定在首屏后 1.2s 触发，恰好落在用户开始滚动的时刻：实测滚动采样第 4 帧
  // 出现 1297ms 空档（out/r2-accept/report.json 的 scroll.maxGapAt）。
  // 现在改为「真正空闲才做，且用户一有交互就让路」：
  //   · 需要 requestIdleCallback 且空闲预算足够；
  //   · 任何 pointerdown / wheel / keydown / scroll 都取消尚未开始的预热；
  //   · 首次打开零件库时反正会同步建一次，预热只是优化，取消它不损失功能。
  // 待选条由 bootReady 在**首帧之后**建（见那里：先让外壳可交互，再付初始化成本）。
  // 这里只登记"模块体已经跑完"，供性能归因区分「求值」与「初始化」。

  let prewarmTimer = null;
  let prewarmHandle = 0;
  let prewarmDone = false;
  const cancelPrewarm = () => {
    if (prewarmTimer) { clearTimeout(prewarmTimer); prewarmTimer = null; }
    if (typeof cancelIdleCallback === 'function' && prewarmHandle) { cancelIdleCallback(prewarmHandle); prewarmHandle = 0; }
  };
  const schedulePrewarm = () => {
    if (prewarmDone) return;
    const ric = globalThis.requestIdleCallback;
    if (typeof ric !== 'function') return;         // 没有空闲调度就不预热：宁可首次打开慢一点
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      prewarmHandle = ric(() => {
        prewarmHandle = 0;
        prewarmDone = true;
        /**
         * 先预热缩略图渲染器，再建库。
         *
         * `thumbnails.whenEnvReady(cb)` 既会建 PMREM 环境贴图，也会编译一套缩略图材质
         *（见 `src/editor/thumbnails.js` 的 `scheduleEnv`）。不预热的话，这笔开销会落在
         * **用户点开零件库的那一帧**——实测 `getProgramParameter` 53ms 就在那里。
         * 这里在同一个空闲回调里先后做完：先付掉编译，再建库。
         * 两者都在 `requestIdleCallback` 里，且被任何交互取消（见上面的 cancelPrewarm）。
         */
        /**
         * 预热缩略图管线（分任务）：建上下文 → 让出 → 并行编译首个 program。
         * 为什么要在空闲期做：首次打开零件库时，渲染器初始化 + 首个 program 编译曾是
         * 一条 106ms 长任务（只读复核在整合构建上抓到，归因 getContext 43ms + program ~100ms）。
         * 这里把它挪到用户还没点开库的空闲窗口，并且**分两个任务**做，
         * 任何单任务都不会接近 50ms；用户一有交互就取消（cancelPrewarm）。
         */
        try {
          const p = thumbnails.warmup?.();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch { /* 预热失败交给首张图自己编译 */ }
        ensureLibrary();
      }, { timeout: 4000 });
    }, 2500);
  };
  for (const ev of ['pointerdown', 'wheel', 'keydown', 'touchstart']) {
    addEventListener(ev, cancelPrewarm, { passive: true, once: false });
  }
  addEventListener('scroll', cancelPrewarm, { passive: true });
  /**
   * `?noprewarm=1` 仅供性能测试：跳过空闲预热，强制走**真正的冷打开**路径。
   *
   * 为什么需要它：预热会在加载后约 2.5s 把库建好，之后所有「冷打开」测量其实都在
   * 测热路径（实测 `prebuilt=true` 恒成立）。用户第一次点开库时如果预热还没跑
   *（或已被滚动/点击取消），走的就是这条未被预热覆盖的路径——那才是要测的最坏情况。
   * 该参数不影响默认行为，也不改变任何业务逻辑。
   */
  if (params.get('noprewarm') !== '1') schedulePrewarm();
}

bootReady.then(() => {
  if (SHOT) return;
  scheduleAudit({ immediate: true });
  updateExplodeNote();
  const schedulePrewarm = typeof requestIdleCallback === 'function' ? requestIdleCallback : (cb) => setTimeout(cb, 0);
  schedulePrewarm(() => { try { engine.prewarm?.(); } catch {} });
});

// 监听 opt-xray
$('#opt-xray')?.addEventListener('change', (e) => setXray(e.target.checked));
if (params.get('xray') === '1' || params.has('xray')) {
  setXray(true, { silent: true });
}

// 快捷跳转照片与会话面板
$('#btn-session')?.addEventListener('click', () => {
  if (typeof gotoDisplay3d === 'function') gotoDisplay3d();
  else document.body.dataset.view = 'display';
  setDisplayPanelCollapsed(false);
  const photoBody = $('#photo-sec-body');
  const photoToggle = $('#photo-sec-toggle');
  if (photoBody) photoBody.classList.remove('is-collapsed');
  if (photoToggle) photoToggle.setAttribute('aria-expanded', 'true');
  const sec = $('#photo-sec') || $('#session-loop');
  if (sec) {
    if (sec.tagName === 'DETAILS') sec.open = true;
    sec.scrollIntoView?.({ behavior: 'smooth' });
  }
});

if (params.has('session') || params.get('mode') === 'session' || params.get('view') === 'display' || params.get('mode') === 'display') {
  if (typeof gotoDisplay3d === 'function') gotoDisplay3d();
  else {
    document.body.dataset.view = 'display';
    syncGlobalModeSwitch('3d', { animate: false });
  }
} else if (params.get('view') === 'book') {
  syncGlobalModeSwitch('book', { animate: false });
} else {
  syncViewVisualMode(false);
  syncGlobalModeSwitch('build', { animate: false });
}

// 初始化照片对账模块与会话模块
wirePhotoWorkbench();
reviewWizard = createReviewWizard({
  cat, documentStore, modelScene, selectPart: selectInScene, selectPhoto, setView, requestRender,
  download, toast, onAfterCommit: () => afterCommitRefresh(), syncOrthoCamera,
  getLocalPhotos: () => PW.photos, getSessionPhotos: () => sessionState?.photos || [], isOrtho: () => isOrtho,
});
window.brickkit.reviewWizard = reviewWizard;
reviewWizard.wire();
window.addEventListener('bk:photos', () => reviewWizard.render());
window.addEventListener('bk:session', () => reviewWizard.render());
const sessionObserver = new MutationObserver(() => {
  const sl = $('#session-loop');
  if (sl && !sl.hidden) {
    if (typeof gotoDisplay3d === 'function') gotoDisplay3d();
    else document.body.dataset.view = 'display';
  }
});
const sl = $('#session-loop');
if (sl) {
  if (!sl.hidden) {
    if (typeof gotoDisplay3d === 'function') gotoDisplay3d();
    else document.body.dataset.view = 'display';
  }
  sessionObserver.observe(sl, { attributes: true, attributeFilter: ['hidden'] });
}
initSession().then(() => {
  const s = $('#session-loop');
  if (s && !s.hidden) {
    if (typeof gotoDisplay3d === 'function') gotoDisplay3d();
    else document.body.dataset.view = 'display';
  }
}).catch((err) => console.warn('[session] 初始化失败', err));

// 快捷键 L 打开零件库
window.addEventListener('keydown', (e) => {
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  if (e.key === 'l' || e.key === 'L') {
    ensureLibrary().open();
  }
});
