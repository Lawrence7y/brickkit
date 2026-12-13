/**
 * @fileoverview Phase 24-D｜圆板「双假设」特写渲染的编排（**异步**，只渲染预测，**绝不读真值**）。
 *
 * ── 它做什么 ────────────────────────────────────────────────────────────────
 * 对每个已冻结、物理有效的 `kind:'round'` 候选，用**同一组三张特写相机**分别渲染两种模型：
 *  · 完整原始重建基线（squareViews）——**只渲染一次**，所有候选共享；
 *  · 该候选模型（roundViews）——逐个渲染，评完立刻丢弃像素。
 * 然后把 `{model, candidate, catalog, grid, squareViews, roundViews}` 原样交给注入的 23-B
 * 同步纯函数 `scoreRoundHypothesis` 打分，收集 `{byId:Map<candidateId, 23-B回包>, stats}`。
 * 本模块**不读任何参考/真值/历史分数**，只做「渲染 + 编排 + 校验」。真正的像素比较在 B。
 *
 * ── 为什么必须守住「网格原点」（本模块唯一不可让步的几何约束）──────────────
 * `renderRoundCloseups` 把模拟场景按**模型自己的实体包围盒最小角**放回网格原点
 * （`gridOrigin = partBoxes.min - contextFit.center`，只做刚性平移、绝不改相机姿态/半幅）。
 * 设基线最小角为 `mb`、候选最小角为 `mc`，则同一台网格相机在场景里的落点是 `cam + m - center`，
 * 而网格点 `g` 落在 `g - center`。相机相对模型的偏移是 `cam + m - g`：
 *  · `m = 0` 时两边都等于 `cam - g`——**相机框逐像素一致**，两种假设才是在「同一视野」上对比；
 *  · `m ≠ 0` 时偏移整体错开 `m`——候选等于被「各自重新居中」，相机会漂移。
 * `center` 项在两边完全抵消，所以**最小角是否为 `[0,0,0]` 是唯一需要守的不变量**。真实三样本
 * 已确认基线/候选的 `partBoxes` 最小角都是 `[0,0,0]`；因此这里对基线与每个候选都用 `partBoxes`
 * 精确核验最小角，**非零即显式拒绝**（不做任何静默默许的容差）。之所以不选「平移相机框还原」
 * 这条替代路：B 拿 `photoId` 去观测网格里配对同一台相机的指纹，若把候选的相机框整体平移，
 * 它与网格观测特写就不再是同一台相机，B 的「同名视角相机指纹逐值相同」会直接判不可比——
 * 于是**安全拒绝**才是正确方向，而不是制造一张看着对齐、实则换了相机的假图。
 *
 * ── 输入的显式校验（错一项就抛，绝不静默跳过）────────────────────────────────
 *  · model/catalog/grid/shots/candidates 形状；候选必须是 `kind:'round'`、`physical.valid===true`；
 *  · 候选的 `removedIds/addedIds` 必须与「基线 → 候选模型」的**真实差集**完全一致（实际增删）；
 *  · 基线与每个候选的 `partBoxes` 最小角必须精确为 `[0,0,0]`（见上，原点/漂移）；
 *  · 三张相机 `photoId` 唯一、`az/el/size/zoom/cam` 合法；观测网格里必须恰好有一条同名、
 *    同相机、同分辨率的观测特写（来源一致、无漏项/无重号），且观测特写带合法 RGB 与 mask；
 *  · 渲染回包：同序同 `photoId`、分辨率一致、mask/colorImg 长度正确、相机核心字段与计划逐值一致
 *   （错相机/被重新取景即失败）、字段集固定（**不许夹带 model/零件/几何/coveredIds 等标签**）。
 *
 * ── B 回包与「不写大图」──────────────────────────────────────────────────────
 * 逐个候选调用后校验 B 回包：对象、`supported` 布尔、`score∈[0,1]`、非空 `reason`、
 * `evidence` 数组且其中的 `photoId` 都来自观测网格（**来源不一致**即失败），`views[].photoId`
 * 同样必须来自观测网格；整份回包**不得夹带任何图像大缓冲**（`colorImg`/`mask`/大 TypedArray），
 * 保证报告里只有小型诊断、不落整图。最终 `byId` 的键集必须与候选 id 集完全相等（无漏项/无越界）。
 * 每次 B 调用前后还校验共享基线视图与候选视图的相机指纹未被改动（防止 B 内部重新居中）。
 *
 * ── 用量限制（显式）─────────────────────────────────────────────────────────
 * 每个模型固定三张同机位特写；候选上限 `LIMITS.maxCandidates`，模型总数与视图总数有硬上限，
 * 超限显式失败（不静默截断）。`stats.modelsRendered / viewsRendered` 是**实际**渲染计数：
 * 基线 1 次 + 每个候选 1 次，视图数 = (1+候选数)×3。
 */
import { partBoxes } from '../src/core/core.js';
import { renderRoundCloseups } from './round-closeup-render.mjs';

/** 圆板候选的 kind（与 21-C 一致）。 */
const ROUND_KIND = 'round';
/** 每个模型的预测机位数：与 23-A / 23-D 完全相同的三张特写。 */
const PREDICTION_POSE_COUNT = 3;
const MIN_SIZE = 8;
const MAX_SIZE = 4096;
/** 候选上限：只做「逐候选顺序渲染」的有限批处理，不承诺全空间。 */
const MAX_CANDIDATES = 64;

/** 显式用量限制（导出，便于调用方与测试核对，不在内部偷偷截断）。 */
export const LIMITS = Object.freeze({
  poseCount: PREDICTION_POSE_COUNT,
  maxCandidates: MAX_CANDIDATES,
  maxModels: 1 + MAX_CANDIDATES,
  maxViews: (1 + MAX_CANDIDATES) * PREDICTION_POSE_COUNT,
  minSize: MIN_SIZE,
  maxSize: MAX_SIZE,
});

/** 相机核心字段的数值容差（与 23-D/23-E 同口径 1e-6）。 */
const CAM_TOL = 1e-6;
/** 单张视图允许出现的字段（**白名单**：多一个键都按「泄漏标签」处理）。 */
const ALLOWED_VIEW_KEYS = Object.freeze([
  'photoId', 'az', 'el', 'roll', 'w', 'h', 'cam', 'mask', 'colorImg', 'bbox',
  'alignMode', 'uniform', 'method', 'closeup', 'zoom',
]);
const ALLOWED_CAM_KEYS = Object.freeze([
  'cx', 'cy', 'cz', 'dir', 'u_axis', 'v_axis', 'hw', 'hh',
  'minXc', 'maxXc', 'minYc', 'maxYc',
]);
const ALLOWED_BBOX_KEYS = Object.freeze(['minX', 'minY', 'maxX', 'maxY']);
/** 交给渲染器的 shot 字段（coveredIds 等计划侧标签不得进入渲染）。 */
const RENDER_SHOT_KEYS = Object.freeze(['photoId', 'az', 'el', 'size', 'cam', 'zoom']);
/** B 回包里出现即视为「把大图写进报告」的键。 */
const IMAGE_KEYS = Object.freeze(['colorImg', 'colorImage', 'mask', 'pixels', 'rgba', 'image']);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isId = (v) => typeof v === 'string' && v.trim().length > 0;
const near = (a, b, tol = CAM_TOL) => isFiniteNum(a) && isFiniteNum(b)
  && Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
const isThenable = (v) => Boolean(v) && (typeof v === 'object' || typeof v === 'function')
  && typeof v.then === 'function';

/** 显式失败：带机器可读 `code`，绝不用「空结果」伪装弃权。 */
function fail(code, detail) {
  const err = new Error(`${code}: ${detail}`);
  err.code = code;
  return err;
}

// ───────────────────────── 基础形状校验 ─────────────────────────

function normalizeModel(model, label) {
  if (!isPlainObject(model) || !Array.isArray(model.parts) || model.parts.length === 0) {
    throw fail('invalid-input', `${label}.parts 必须是非空数组`);
  }
  const seen = new Set();
  for (let i = 0; i < model.parts.length; i++) {
    const p = model.parts[i];
    if (!isPlainObject(p)) throw fail('invalid-input', `${label}.parts[${i}] 必须是对象`);
    if (!isId(p.id)) throw fail('invalid-input', `${label}.parts[${i}].id 必须是非空字符串`);
    if (seen.has(p.id)) throw fail('invalid-input', `${label} 存在重复 part id: ${p.id}`);
    seen.add(p.id);
    if (!isId(p.part)) throw fail('invalid-input', `${label}.parts[${i}].part 必须是非空字符串`);
    if (!Array.isArray(p.at) || p.at.length !== 3 || !p.at.every(isFiniteNum)) {
      throw fail('invalid-input', `${label}.parts[${i}]（${p.id}）的 at 必须是 3 个有限数`);
    }
  }
  return model;
}

function normalizeCatalog(catalog) {
  if (!isPlainObject(catalog) || !isPlainObject(catalog.parts)) {
    throw fail('invalid-input', 'catalog.parts 必须是对象');
  }
  return catalog;
}

function normalizeGrid(grid) {
  if (!isPlainObject(grid)) throw fail('invalid-input', 'grid 必须是带 colorViews 的观测网格');
  for (const key of ['xStuds', 'yPlates', 'zStuds']) {
    if (!Number.isSafeInteger(grid[key]) || grid[key] <= 0) {
      throw fail('invalid-input', `grid.${key} 必须是正整数`);
    }
  }
  if (!Array.isArray(grid.colorViews)) {
    throw fail('invalid-input', 'grid.colorViews 必须是数组（观测网格须含原图与追加的三张特写）');
  }
  if (typeof grid.projectVoxelToView !== 'function') {
    throw fail('invalid-input', 'grid.projectVoxelToView 必须是函数（B 依赖它做逐像素投影）');
  }
  return grid;
}

// ───────────────────────── 原点（最小角）校验 ─────────────────────────

/**
 * 模型实体包围盒最小角（**名义格**：x/z 为 stud、y 为 plate，与 `partBoxes` 同口径）。
 * 缺定义/`occupies===false` 的件不参与——与 `renderRoundCloseups` 的 `modelSolidBox` 同源。
 * 只要有任何一件的目录定义缺省就显式失败：否则算出来的最小角可能不是真实网格原点。
 */
function solidMinCorner(model, catalog, label) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  for (const p of model.parts) {
    const def = catalog.parts[p.part];
    if (!def) throw fail('invalid-input', `${label} 的零件 ${p.part}（${p.id}）不在 catalog 里：无法核验网格原点`);
    if (def.occupies === false) continue;
    let boxes;
    try {
      boxes = partBoxes(p, def);
    } catch (e) {
      throw fail('invalid-geometry', `${label} 的零件 ${p.id}（${p.part}）partBoxes 计算失败：${e?.message || e}`);
    }
    if (!Array.isArray(boxes)) throw fail('invalid-geometry', `${label} 的零件 ${p.id} 的 partBoxes 不是数组`);
    for (const b of boxes) {
      const nums = [b?.x0, b?.x1, b?.y0, b?.y1, b?.z0, b?.z1];
      if (!nums.every(isFiniteNum)) throw fail('invalid-geometry', `${label} 的零件 ${p.id} 的包围盒含非法数值`);
      if (b.x0 < minX) minX = b.x0;
      if (b.y0 < minY) minY = b.y0;
      if (b.z0 < minZ) minZ = b.z0;
    }
  }
  if (minX === Infinity) throw fail('invalid-geometry', `${label} 没有任何实体包围盒（partBoxes 全空）`);
  return [minX, minY, minZ];
}

/**
 * 最小角必须**精确**为 `[0,0,0]`：这是「两种假设共用同一相机框」的唯一不变量。
 * 非零不做任何近似或平移修补，直接拒绝（见文件头注释）。
 */
function assertOriginAtGridZero(model, catalog, label) {
  const min = solidMinCorner(model, catalog, label);
  if (min[0] !== 0 || min[1] !== 0 || min[2] !== 0) {
    throw fail('origin-drift', `${label} 的 partBoxes 最小角为 [${min.join(', ')}]，`
      + '不是 [0,0,0]：23-D 会按最小角把模拟场景放回网格原点，候选若各自重新居中会让相机框相对基线漂移'
      + '（拒绝；不做静默容差）');
  }
  return min;
}

// ───────────────────────── 相机 / shot 校验 ─────────────────────────

function normalizeShots(shots) {
  if (!Array.isArray(shots)) throw fail('invalid-input', 'shots 必须是数组');
  if (shots.length !== PREDICTION_POSE_COUNT) {
    throw fail('invalid-input', `shots 必须恰好 ${PREDICTION_POSE_COUNT} 张特写相机（预算始终三张，收到 ${shots.length}）`);
  }
  const seen = new Set();
  const out = [];
  shots.forEach((s, i) => {
    const where = `shots[${i}]`;
    if (!isPlainObject(s)) throw fail('invalid-input', `${where} 必须是 {photoId,az,el,size,cam,zoom}`);
    if (!isId(s.photoId)) throw fail('invalid-input', `${where}.photoId 必须是非空字符串`);
    if (seen.has(s.photoId)) throw fail('invalid-input', `${where}.photoId 重复：${s.photoId}（同一张照片不能重复投票）`);
    seen.add(s.photoId);
    if (!isFiniteNum(s.az) || !isFiniteNum(s.el) || Math.abs(s.el) > 90) {
      throw fail('invalid-input', `${where}（${s.photoId}）的 az/el 非法`);
    }
    if (!Number.isSafeInteger(s.size) || s.size < MIN_SIZE || s.size > MAX_SIZE) {
      throw fail('invalid-input', `${where}（${s.photoId}）.size 必须在 ${MIN_SIZE}..${MAX_SIZE} 之间，收到 ${JSON.stringify(s.size)}`);
    }
    if (!isFiniteNum(s.zoom) || !(s.zoom > 1)) {
      throw fail('invalid-input', `${where}（${s.photoId}）.zoom 必须是 > 1 的有限数`);
    }
    const cam = s.cam;
    if (!isPlainObject(cam)) throw fail('invalid-input', `${where}（${s.photoId}）缺少 cam`);
    for (const key of ['cx', 'cy', 'cz', 'hw', 'hh']) {
      if (!isFiniteNum(cam[key])) throw fail('invalid-input', `${where}.cam.${key} 必须是有限数`);
    }
    if (!(cam.hw > 0) || !(cam.hh > 0)) throw fail('invalid-input', `${where}.cam.hw/hh 必须为正`);
    for (const key of ['dir', 'u_axis', 'v_axis']) {
      if (!Array.isArray(cam[key]) || cam[key].length !== 3 || !cam[key].every(isFiniteNum)) {
        throw fail('invalid-input', `${where}.cam.${key} 必须是 3 个有限数`);
      }
    }
    out.push({ photoId: s.photoId, az: s.az, el: s.el, size: s.size, zoom: s.zoom, cam: { ...cam } });
  });
  return out;
}

/** 只保留渲染需要的字段（去掉 coveredIds 等计划标签），相机逐值原样传递——绝不重新取景。 */
function shotsForRender(shots) {
  return shots.map((s) => {
    const out = {};
    for (const key of RENDER_SHOT_KEYS) out[key] = key === 'cam' ? { ...s.cam } : s[key];
    return out;
  });
}

const camCore = (cam) => [
  cam.cx, cam.cy, cam.cz,
  ...cam.dir, ...cam.u_axis, ...cam.v_axis,
  cam.hw, cam.hh,
];

function sameCamCore(a, b, tol = CAM_TOL) {
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const x = camCore(a);
  const y = camCore(b);
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (!near(x[i], y[i], tol)) return false;
  return true;
}

/** 视图的相机指纹（photoId + 分辨率 + 核心相机字段），用于核对复用/漂移。 */
function cameraIdentityOf(views) {
  return views.map((v) => JSON.stringify([v.photoId, v.w, v.h, ...camCore(v.cam)]));
}

function assertSameIdentity(before, after, label) {
  if (before.length !== after.length) throw fail('source-mismatch', `${label} 的视图数量在调用前后变化（${before.length} → ${after.length}）`);
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== after[i]) {
      throw fail('source-mismatch', `${label} 的第 ${i + 1} 张视图相机/分辨率被改动（重新居中/漂移或错相机）`);
    }
  }
}

// ───────────────────────── 观测网格「来源一致」校验 ─────────────────────────

function knownPhotoIdsOf(grid) {
  const ids = new Set();
  for (const view of grid.colorViews) {
    if (view && isId(view.photoId)) ids.add(view.photoId);
  }
  return ids;
}

/**
 * 观测网格里必须**恰好一条**与计划同 `photoId`、同相机、同分辨率的特写，且带合法 RGB 与 mask。
 * 缺条目/重号/相机不符/分辨率不符都按「来源不一致 / 漏项」显式失败。
 */
function validateSourceViews(grid, shots) {
  for (const shot of shots) {
    const hits = grid.colorViews.filter((v) => v && v.photoId === shot.photoId);
    if (hits.length !== 1) {
      throw fail('source-mismatch', `观测网格里 photoId=${shot.photoId} 的特写有 ${hits.length} 条`
        + '（必须恰好 1 条：漏项或重号都算来源不一致）');
    }
    const view = hits[0];
    const size = shot.size;
    if (view.w !== size || view.h !== size) {
      throw fail('source-mismatch', `观测特写 ${shot.photoId} 的分辨率 ${view.w}×${view.h} 与计划 ${size}×${size} 不符`);
    }
    if (!isPlainObject(view.cam) || !sameCamCore(view.cam, shot.cam)) {
      throw fail('source-mismatch', `观测特写 ${shot.photoId} 的相机与计划不一致（错相机/来源不一致）`);
    }
    if (!view.mask || typeof view.mask.length !== 'number' || view.mask.length !== size * size) {
      throw fail('source-mismatch', `观测特写 ${shot.photoId} 的 mask 长度与 ${size}×${size} 不符`);
    }
    if (!view.colorImg || ![3 * size * size, 4 * size * size].includes(view.colorImg.length)) {
      throw fail('source-mismatch', `观测特写 ${shot.photoId} 的 colorImg 不是 RGB/RGBA`);
    }
  }
}

// ───────────────────────── 渲染回包校验 ─────────────────────────

function assertOnlyKeys(obj, allowed, label) {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) {
    throw fail('label-leak', `${label} 含白名单之外的键：${extra.join(', ')}（视图只允许观测/标定字段，禁止夹带模型/零件/几何标签）`);
  }
}

/**
 * 校验渲染器（真实或注入）回包：数量/顺序/photoId、分辨率、mask、RGB/RGBA、相机核心字段。
 * 任何一项与计划不符都显式失败（错相机、重新取景、放大插值、标签泄漏都不放过）。
 */
function validateRenderedViews(views, { shots, label }) {
  if (!Array.isArray(views)) throw fail('invalid-render', `${label} 的 render 没有返回数组`);
  if (views.length !== shots.length) {
    throw fail('invalid-render', `${label} 渲染 ${views.length} 张，与计划的 ${shots.length} 张不符（缺失或重复）`);
  }
  views.forEach((view, i) => {
    const shot = shots[i];
    const tag = `${label}[${i}]（${shot.photoId}）`;
    const size = shot.size;
    if (!isPlainObject(view)) throw fail('invalid-render', `${tag} 不是对象`);
    assertOnlyKeys(view, ALLOWED_VIEW_KEYS, tag);
    if (view.photoId !== shot.photoId) {
      throw fail('invalid-render', `${tag} 的 photoId=${view.photoId} 与计划不同序/错位`);
    }
    if (view.w !== size || view.h !== size) {
      throw fail('invalid-render', `${tag} 不是 ${size}×${size}（收到 ${view.w}×${view.h}；禁止放大插值冒充）`);
    }
    if (!view.mask || typeof view.mask.length !== 'number' || view.mask.length !== size * size) {
      throw fail('invalid-render', `${tag} 的 mask 长度与 ${size}×${size} 不符`);
    }
    if (!view.colorImg || ![3 * size * size, 4 * size * size].includes(view.colorImg.length)) {
      throw fail('invalid-render', `${tag} 的 colorImg 不是 RGB/RGBA`);
    }
    if (!isPlainObject(view.cam)) throw fail('invalid-render', `${tag} 缺少 cam（必须回传输入的网格相机）`);
    assertOnlyKeys(view.cam, ALLOWED_CAM_KEYS, `${tag}.cam`);
    if (!sameCamCore(view.cam, shot.cam)) {
      throw fail('invalid-render', `${tag} 的相机与计划不一致（错相机/被重新取景：候选不得重新居中）`);
    }
    if (view.zoom !== undefined && !near(view.zoom, shot.zoom)) {
      throw fail('invalid-render', `${tag} 的 zoom=${view.zoom} 与计划 ${shot.zoom} 不一致`);
    }
    if (view.bbox !== undefined) {
      if (!isPlainObject(view.bbox)) throw fail('invalid-render', `${tag}.bbox 不是对象`);
      assertOnlyKeys(view.bbox, ALLOWED_BBOX_KEYS, `${tag}.bbox`);
    }
  });
  return views;
}

// ───────────────────────── B 回包校验 ─────────────────────────

/** 递归扫描（有界深度）：B 的回包里不得夹带任何图像大缓冲——报告只放小型诊断。 */
function assertNoBigBuffers(value, label, path = '$', depth = 0, seen = new Set()) {
  if (depth > 10) return;
  if (value == null) return;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint' || type === 'symbol') return;
  if (type === 'function') return;
  if (value instanceof ArrayBuffer) {
    if (value.byteLength > 4096) throw fail('label-leak', `${label} 的回包在 ${path} 夹带了图像大缓冲（${value.byteLength} 字节）：报告只允许小型诊断`);
    return;
  }
  if (ArrayBuffer.isView(value)) {
    if (value.byteLength > 4096) throw fail('label-leak', `${label} 的回包在 ${path} 夹带了图像大缓冲（${value.byteLength} 字节）：报告只允许小型诊断`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && i < 100000; i++) assertNoBigBuffers(value[i], label, `${path}[${i}]`, depth + 1, seen);
    return;
  }
  if (type === 'object') {
    if (seen.has(value)) return;
    seen.add(value);
    for (const key of Object.keys(value)) {
      if (IMAGE_KEYS.includes(key)) {
        throw fail('label-leak', `${label} 的回包在 ${path}.${key} 夹带了图像字段（不得把大图写进报告）`);
      }
      assertNoBigBuffers(value[key], label, `${path}.${key}`, depth + 1, seen);
    }
  }
}

/**
 * 校验注入的 B 同步纯函数回包：形状 / 分数区间 / 非空理由 / evidence 与 views 的 photoId 来源。
 * 外加「不夹带大图」。错回包、外来 photoId、把图带回报告都在此显式失败。
 */
function validateScoreResult(result, { knownIds, label }) {
  if (!isPlainObject(result)) throw fail('bad-reply', `${label} 的 B 回包不是对象（错回包）`);
  if (typeof result.supported !== 'boolean') throw fail('bad-reply', `${label}.supported 必须是布尔值`);
  if (!isFiniteNum(result.score) || result.score < 0 || result.score > 1) {
    throw fail('bad-reply', `${label}.score 必须是 [0,1] 内的有限数（收到 ${JSON.stringify(result.score)}）`);
  }
  if (typeof result.reason !== 'string' || !result.reason.trim()) {
    throw fail('bad-reply', `${label}.reason 必须是非空字符串`);
  }
  if (!Array.isArray(result.evidence)) throw fail('bad-reply', `${label}.evidence 必须是数组`);
  for (const id of result.evidence) {
    if (!isId(id)) throw fail('bad-reply', `${label}.evidence 含空/非字符串项（错回包）`);
    if (!knownIds.has(id)) {
      throw fail('source-mismatch', `${label}.evidence 引用了不在观测网格里的 photoId=${id}（来源不一致）`);
    }
  }
  if (result.views !== undefined) {
    if (!Array.isArray(result.views)) throw fail('bad-reply', `${label}.views 必须是数组`);
    result.views.forEach((view, i) => {
      if (!isPlainObject(view)) throw fail('bad-reply', `${label}.views[${i}] 不是对象（错回包）`);
      if (view.photoId !== undefined) {
        if (!isId(view.photoId) || !knownIds.has(view.photoId)) {
          throw fail('source-mismatch', `${label}.views[${i}].photoId=${JSON.stringify(view.photoId)} 不在观测网格里（来源不一致）`);
        }
      }
    });
  }
  assertNoBigBuffers(result, label);
  return result;
}

// ───────────────────────── 候选校验 ─────────────────────────

/** 候选 `removedIds/addedIds` 必须与「基线 → 候选模型」的真实差集完全一致（实际增删）。 */
function assertDelta(baseline, candidate, label) {
  const after = new Map(candidate.model.parts.map((p) => [p.id, p]));
  const beforeIds = new Set(baseline.parts.map((p) => p.id));
  const expectedRemoved = [...beforeIds].filter((id) => !after.has(id)).sort();
  const expectedAdded = [...after.keys()].filter((id) => !beforeIds.has(id)).sort();
  const gotRemoved = [...candidate.removedIds].sort();
  const gotAdded = [...candidate.addedIds].sort();
  if (JSON.stringify(gotRemoved) !== JSON.stringify(expectedRemoved)) {
    throw fail('invalid-candidate', `${label} 的 removedIds 与实际差集不符（声明 ${JSON.stringify(gotRemoved)}，实际 ${JSON.stringify(expectedRemoved)}）`);
  }
  if (JSON.stringify(gotAdded) !== JSON.stringify(expectedAdded)) {
    throw fail('invalid-candidate', `${label} 的 addedIds 与实际差集不符（声明 ${JSON.stringify(gotAdded)}，实际 ${JSON.stringify(expectedAdded)}）`);
  }
}

/**
 * 候选白名单校验：只接受**物理有效的 round 候选**；差集必须真实；模型最小角必须 `[0,0,0]`。
 * 任一不满足显式失败（绝不把物理失败/非圆板/漂移候选偷偷渲染进证据）。
 */
function validateCandidates(candidates, model, catalog) {
  if (!Array.isArray(candidates)) throw fail('invalid-input', 'candidates 必须是数组');
  if (candidates.length > MAX_CANDIDATES) {
    throw fail('budget-exceeded', `候选数 ${candidates.length} 超过上限 ${MAX_CANDIDATES}（不静默截断）`);
  }
  const seen = new Set();
  const out = [];
  candidates.forEach((cand, i) => {
    const label = `candidates[${i}]${isPlainObject(cand) && isId(cand.id) ? `（${cand.id}）` : ''}`;
    if (!isPlainObject(cand)) throw fail('invalid-candidate', `${label} 不是对象`);
    if (!isId(cand.id)) throw fail('invalid-candidate', `${label}.id 必须是非空字符串`);
    if (seen.has(cand.id)) throw fail('invalid-candidate', `候选 id 重复：${cand.id}`);
    seen.add(cand.id);
    if (cand.kind !== ROUND_KIND) {
      throw fail('invalid-candidate', `${label}.kind=${JSON.stringify(cand.kind)}：只允许物理有效的 round 候选`);
    }
    if (!isPlainObject(cand.physical) || typeof cand.physical.valid !== 'boolean' || !Array.isArray(cand.physical.reasons)) {
      throw fail('invalid-candidate', `${label}.physical 必须是 {valid:boolean, reasons:[]}`);
    }
    if (cand.physical.valid !== true) {
      throw fail('invalid-candidate', `${label} 不是物理有效（physical.valid=false）：不得渲染进假设证据`);
    }
    normalizeModel(cand.model, `${label}.model`);
    if (!Array.isArray(cand.removedIds) || !Array.isArray(cand.addedIds)) {
      throw fail('invalid-candidate', `${label} 缺少 removedIds/addedIds`);
    }
    if (!cand.removedIds.every(isId) || !cand.addedIds.every(isId)) {
      throw fail('invalid-candidate', `${label} 的 removedIds/addedIds 含空/非字符串项`);
    }
    assertDelta(model, cand, label);
    assertOriginAtGridZero(cand.model, catalog, `${label}.model`);
    out.push(cand);
  });
  return out;
}

// ───────────────────────── 图像释放 ─────────────────────────

/** 及时丢弃一张视图的像素（报告只保留小型诊断，图像评完即释放）。 */
function releaseViews(views) {
  let released = 0;
  if (!Array.isArray(views)) return released;
  for (const view of views) {
    if (!view || typeof view !== 'object') continue;
    if (view.mask != null || view.colorImg != null) released++;
    view.mask = null;
    view.colorImg = null;
  }
  return released;
}

// ───────────────────────── 主流程 ─────────────────────────

/**
 * 用同一组三张特写相机，渲染「完整重建基线」与每个物理有效 round 候选，并交给注入的 B 打分。
 *
 * @param {object} opts
 * @param {object} opts.model   完整原始重建基线模型（`{parts:[{id,part,color,at,...}]}`）
 * @param {object} opts.catalog 零件目录（`{parts,colors}`）
 * @param {object} opts.grid    已追加 3 张主动特写的观测网格（带 `colorViews` / `projectVoxelToView`）
 * @param {Array<object>} opts.candidates 仅物理有效 `kind:'round'` 的 21-C 候选
 * @param {Array<object>} opts.shots 23-A 的三张特写相机
 * @param {Function} opts.scoreRoundHypothesis 注入的 23-B **同步纯函数**
 * @param {Function} [opts.render] 可注入渲染器（默认 `renderRoundCloseups`），供合成图单元测试
 * @returns {Promise<{byId:Map<string,object>, stats:object}>}
 */
export async function compareRoundRenders({
  model,
  catalog,
  grid,
  candidates,
  shots,
  scoreRoundHypothesis,
  render = null,
} = {}) {
  // ── 1. 入参与开关 ─────────────────────────────────────────────────────────
  normalizeModel(model, 'model');
  normalizeCatalog(catalog);
  normalizeGrid(grid);
  if (typeof scoreRoundHypothesis !== 'function') {
    throw fail('invalid-input', 'scoreRoundHypothesis 必须是注入的同步纯函数（23-B）');
  }
  const renderFn = render ?? renderRoundCloseups;
  if (typeof renderFn !== 'function') throw fail('invalid-input', 'render 必须是可调用的渲染函数');
  const cleanCandidates = validateCandidates(candidates, model, catalog);

  const stats = {
    candidates: cleanCandidates.length,
    baselineRendered: 0,
    modelsRendered: 0,
    viewsRendered: 0,
    viewsPerModel: PREDICTION_POSE_COUNT,
    imagesReleased: 0,
    limits: { ...LIMITS },
  };
  const byId = new Map();

  // 无目标：不渲染、不调用 B（空输入是「不适用」，不是错误）。
  if (cleanCandidates.length === 0) {
    return { byId, stats };
  }

  // 只用物理有效 round 候选时，三张相机必须齐全且与观测网格同源。
  const cleanShots = normalizeShots(shots);
  validateSourceViews(grid, cleanShots);
  const knownIds = knownPhotoIdsOf(grid);
  const renderShots = shotsForRender(cleanShots);

  // 基线最小角也必须精确为 [0,0,0]（与候选同一不变量）。
  assertOriginAtGridZero(model, catalog, 'model（基线）');

  // ── 2. 基线只渲染一次，所有候选共享 ──────────────────────────────────────
  let squareViews = null;
  let squareIdentity = null;
  try {
    squareViews = await renderFn({ model, catalog, dims: dimsOf(grid), shots: renderShots });
    validateRenderedViews(squareViews, { shots: cleanShots, label: '基线 squareViews' });
    squareIdentity = cameraIdentityOf(squareViews);
    stats.baselineRendered = 1;
    stats.modelsRendered += 1;
    stats.viewsRendered += squareViews.length;

    // ── 3. 逐候选顺序渲染 + 打分 ────────────────────────────────────────────
    for (const candidate of cleanCandidates) {
      const label = `候选 ${candidate.id}`;
      // 顺序执行：每个候选各自渲染，评完立刻释放像素（不把整批图同时留在内存里）。
      const roundViews = await renderFn({ model: candidate.model, catalog, dims: dimsOf(grid), shots: renderShots });
      validateRenderedViews(roundViews, { shots: cleanShots, label: `${label} roundViews` });
      stats.modelsRendered += 1;
      stats.viewsRendered += roundViews.length;

      // 两种假设必须在同一视野上比较：候选视图相机指纹必须与共享基线逐值一致。
      assertSameIdentity(squareIdentity, cameraIdentityOf(roundViews), `${label} roundViews vs 共享基线`);

      const beforeRound = cameraIdentityOf(roundViews);
      // 交给 B 的输入**恰好六个键**，不带任何额外标签；候选模型已在网格坐标中，不再重新居中。
      const bArgs = { model, candidate, catalog, grid, squareViews, roundViews };
      const inputKeys = Object.keys(bArgs);
      if (inputKeys.length !== 6) {
        throw fail('label-leak', `scoreRoundHypothesis 的输入必须恰好 6 个键（收到 ${inputKeys.join(', ')}）`);
      }

      const rawResult = scoreRoundHypothesis(bArgs);
      if (isThenable(rawResult)) {
        throw fail('bad-reply', `${label} 的 scoreRoundHypothesis 不是同步纯函数（返回了 Promise/thenable）`);
      }
      const result = validateScoreResult(rawResult, { knownIds, label });

      // B 是纯函数：调用前后共享基线 / 候选视图的相机指纹都不许变（防止内部重新居中）。
      assertSameIdentity(squareIdentity, cameraIdentityOf(squareViews), `共享基线 squareViews（B 调用后，${label}）`);
      assertSameIdentity(beforeRound, cameraIdentityOf(roundViews), `${label} roundViews（B 调用后）`);

      byId.set(candidate.id, result);
      stats.imagesReleased += releaseViews(roundViews);
    }
  } finally {
    // 无论成功失败，共享基线的像素都要释放（报告不保留整图）。
    if (squareViews) stats.imagesReleased += releaseViews(squareViews);
  }

  // ── 4. 漏项 / 越界：byId 必须与候选 id 集完全一致 ─────────────────────────
  if (byId.size !== cleanCandidates.length) {
    throw fail('bad-reply', `byId 有 ${byId.size} 项，与候选数 ${cleanCandidates.length} 不一致（漏项/越界）`);
  }
  for (const candidate of cleanCandidates) {
    if (!byId.has(candidate.id)) throw fail('bad-reply', `byId 缺少候选 ${candidate.id} 的结果（漏项）`);
  }

  return { byId, stats };
}

/** 网格声明尺寸（渲染器口径：x/z 为 stud、y 为 plate）。 */
function dimsOf(grid) {
  return { xStuds: grid.xStuds, zStuds: grid.zStuds, yPlates: grid.yPlates };
}

export default compareRoundRenders;
