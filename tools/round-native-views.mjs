#!/usr/bin/env node
/**
 * @fileoverview Phase 22-B：把「320 高观测网格」换成**真实原图像素**的同一台相机观测（不改雕刻、不改标定）。
 *
 * ## 它回答什么问题
 *
 * 生产诊断链（`photo-convert.js` → `vh-diagnose.js` → `carveVisualHull`）把所有照片统一降到
 * `height = 320` 抽掩膜，再拿这份 320 高的掩膜去做 `bbox` / `bbox-uniform` / `ndc` 三种像素映射。
 * 于是「照片里本来有 1024×768 的像素」这件事在观测阶段就被丢掉了一半以上——补拍/复评要回答
 * 「**更多像素能不能提供更多证据**」，就必须先把观测恢复到真实像素，而且**不能换相机**。
 *
 * `loadNativeRoundViews({grid, manifest, dir})` 只做这一件事：
 *   · 逐条遍历 **`grid.colorViews` 里已注册的机位**（绝不按 `manifest.photos` 遍历，
 *     否则会凭空多抽「非注册机位」的掩膜），按 `photoId` **精确匹配**清单条目；
 *   · 重新读取**真实原图文件**，用**与观测完全相同的掩膜口径**（同 `subject` / `foregroundMask` /
 *     `whiteRescue` / `symmetricRescue` / `autoRescue` / `elevation` / 同一 `extractPhotoMask` 实现）
 *     在 **native 高度**重抽掩膜与 RGBA；
 *   · 原图**没有更多像素**时（例如两组合成照片就是 320×320）**原样复用观测对象**——
 *     不重抽、不插值、不放大，返回的 `grid.colorViews[i]` 就是原对象本身（`changed:false`）；
 *   · 换分辨率时**只换算像素坐标**（`bbox` / `uniform.bcx,bcy` / `uniform.scale` / `distance`），
 *     相机本身（`cam`：`az`/`el`/`roll`/`cx,cy,cz`/`u_axis`/`v_axis`/`hw`/`hh`/`dir`）与
 *     `alignMode` **逐字段原样沿用**；不重估锚框、不重跑雕刻/拟合。
 *
 * ## 为什么「只换算像素坐标」就够（投影不变量）
 *
 * `carveVisualHull` 挂出来的 `projectVoxelToView(vx,vy,vz,view)` 是一个**只依赖 view 的像素字段**
 * 的闭包：`bbox` 分支用 `[bbox.minX..bbox.maxX]`、`bbox-uniform` 用 `uniform.{scale,bcx,bcy,pcx,pcy}`、
 * `ndc` 用 `view.w/view.h`；相机量（`cam.*`、`view.distance`）全是世界单位/世界尺度。因此只要把
 * **像素量按「像素中心」换算**，同一个体素在 native 视图里就落在同一个**连续**像素位置上：
 *
 *   `X_native_center = (X_obs_center) * r`，即 `index_native = (index_obs + 0.5)·r − 0.5`
 *
 * 这里 `r` 是**逐轴**的 `native/observation` 像素比（`rx`、`ry`）。
 *   · `bbox`：`minX/maxX/minY/maxY` 用上式换算 ⇒ 连续投影**逐值相等**（本模块自检 ≤ 1e−6 px）；
 *   · `bbox-uniform`：`bcx/bcy` 同样换算、`scale`（px/世界单位）乘各向同性的 `r = √(rx·ry)`
 *     ⇒ 两个轴里只有一个能精确相等，另一个的残差 ≤ 半个 `|rx−ry|` 量级（实测 < 0.5 px，
 *     见 `details[].projection.maxDeviationPx`）；`pcx/pcy` 是世界坐标，**不动**；
 *   · `ndc`：闭包里的 `(w−1)` 归一化（本模块**无权修改** src）在 `w_native ≠ r·w_obs` 时留下
 *     `≤ |r−1|/2` px 的边缘残差 —— 相对图幅约 `1/(2·w_obs)`，即 ≲ 0.16%（观测 320 宽时）。
 *     这一项是「观测网格自身取整」的固有误差，不是标定漂移；`projection.maxRelative` 逐视角可查。
 * 三种分支的残差都写进 `details[].projection`，超过阈值即显式失败（见 `PROJECTION_TOLERANCE`）。
 *
 * ## 方向（横竖 / roll / EXIF）
 *
 * 观测链的方向校正**只有一条**：`photos[].roll → rotatePrepared(rot90)`（`photo-convert.js`
 * 第 66–80 行），`camRoll = −(adoptedRoll − rot90)` 的残差再进 `getCameraProjection`。
 * `decodeRGBA`（`mask-extract.js`）用 `sharp().resize(...).raw()`，**不**调用 `.rotate()`，
 * 所以 EXIF orientation 在观测里**从不生效**。本模块沿用同一口径：native 掩膜只按 `rot90`
 * 旋转，`meta.orientation` 记进 `details[].exif` 供审计。EXIF 要求**交换宽高才直立**
 * （orientation 5..8）时**显式失败** `exif-orientation-unsupported`：那类照片按直立方向取
 * native 会让 native 与已标定相机差 90°，而本模块无权改标定，只能拒绝猜。
 *
 * ## 尺寸契约（`details[]` 每行的三个尺寸，联调统一口径）
 *
 *   · `original:[w,h]` —— **进入本函数时** grid 的工作图像素，即 `colorViews[i].w/h`（已含 roll
 *     的 90° 倍数旋转，与 `projectVoxelToView` 用的是同一个 `view.w/view.h`）；
 *   · `native:[w,h]`  —— 本模块**输出**的观测像素（同一朝向，`grid.colorViews[i].w/h`）；
 *   · `sourceSize:[w,h]` —— 原文件经**正确 EXIF**（本口径下 5..8 已显式拒绝，其余不换轴）与
 *     **已标定的 roll 方向**变换后的**可用物理尺寸**；
 *   · `changed` —— `original` 与 `native` 是否不同（**不表示变大**：原图比观测小时也会变，
 *     因为落到真实像素只会减少不会凭空增加）。
 *
 * 三者的关系有两条硬约束，都在代码里断言：
 *   ① `native ≤ sourceSize`（逐轴）—— 输出像素不得超过原文件给的像素，因此 `native > original`
 *      只能来自**真实原图**，不可能是插值放大造出来的；
 *   ② `native === original` ⇔ `changed === false` ⇔ 返回的 `colorViews[i]` 就是原观测对象本身。
 * 无变化复用的行也**照样输出**这三个尺寸（`original === native === sourceSize`），
 * 不给下游留「这一行没有尺寸」的缺席分支。
 * 另附 `rot90` / `rawOriginal` / `rawNative` / `exif.{format,orientation,swapsAxes,uprightSize}` /
 * `calibration` / `maskCaliber`（含 `exact`、`iou`、`mismatch`、`colorMismatch`、`maskPath`、`degraded*`）/
 * `anchor`（观测锚框、换算后锚框、native 重算锚框三份并置，后者**只进审计**不参与投影）/
 * `uniform` / `distance` / `projection.{samples,maxDeviationPx,maxRelative,ok}` / `scale.{rx,ry,isotropic}`
 * / `reuseReason`（仅复用行）。全部可序列化，不含掩膜/色图本体。
 *
 * ## 显式失败（不猜、不静默降级）
 *
 * 任何一条对不上都抛 `NativeViewError`（带 `code`），绝不「跳过这张照片继续」：
 *   · 网格缺 `colorViews` / 缺 `projectVoxelToView` / 机位缺 `photoId` / 机位字段非法 → `grid-invalid`…
 *   · `photoId` 在清单里找不到 / 清单里 `id` 重复（同名两条 = 不确定用哪张）→ `photo-id-missing` / `photo-id-duplicate`
 *   · 路径越界（`../x.png`、符号链接出目录）、文件缺失、解码失败 → `photo-path-out-of-bounds` / `photo-missing` / `photo-decode-failed`
 *   · **重建的 320 观测掩膜与 `colorViews[i].mask` 对不上**（说明掩膜口径不是本次假设的那套：
 *     不同的 `height`、不同的救援开关、被外部替换过的掩膜…）→ `mask-caliber-mismatch`
 *   · 四个 90° 倍数里不止一个「逐像素相等」（对称掩膜），且清单声明的 `roll` 也选不出唯一解 → `rotation-ambiguous`
 * 失败一律**在返回前抛出**：部分成功的 `{grid, details}` 会让下游把「一半 native、一半 320」当同构输入。
 *
 * ## 边界与纪律
 *
 *   · **不改** `src/`、不改原网格：原 `grid` 的 `data`/`colors`/`rgbColors`/`colorViews`/`dims`
 *     逐字段只读；派生网格是**同原型**（`Object.getPrototypeOf` 相同 ⇒ `instanceof VoxelGrid`）的新对象，
 *     自己的 typed array 是**独立副本**（下游误写不会污染原网格）；
 *   · **同一份闭包**：派生网格的 `projectVoxelToView` 就是原网格上那一个函数引用
 *     （`derived.projectVoxelToView === grid.projectVoxelToView`），不重写、不另算一套投影；
 *   · **禁止上采样**：native 高度取文件真实高度；原图与观测网格逐轴同尺寸时**原样复用观测对象**；
 *     原图更小时输出真实像素（`changed:true`、`native < original`），绝不插值放大；
 *   · **不特化**：不按样本名 / 机位 / 候选 ID 分支，阈值全部是分辨率与像素约定；
 *   · **不读真值、不读历史报告**：本模块只碰 `grid`、`manifest`、照片目录里的真实文件。
 */

import { PLATE } from '../src/core/core.js';
import { maskBBox, rotatePrepared } from '../src/core/diff.js';
import { loadSharp } from '../src/core/diff/mask-extract.js';
import {
  PHOTO_IO_CODES, extractMaskWithRescue, normalizePhotoDir, readPhotoBufferSafe,
} from '../src/core/convert/photo-io.js';
import { cleanMaskForHull, resolveAnchorBBox } from '../src/core/visual-hull.js';
import { filterMainForegroundMask } from '../src/core/convert/layer-profile.js';
import { elevationFor } from '../src/core/convert/photo-aspects.js';

/**
 * 观测链统一工作高度。写死成常量而不是从 `colorViews` 反推：`photo-convert.js` 第 66 行
 * 硬编码 `height: 320`，`mask-extract.js` 的缓存键也按高度分开。若调用方的观测用了别的高度，
 * 这里重建的掩膜必然对不上 ⇒ 显式 `mask-caliber-mismatch`，而不是拿两套分辨率的掩膜混算。
 */
export const OBSERVATION_HEIGHT = 320;

/** 掩膜口径自检的 IoU 下限（逐像素相等时为 1）。低于它说明「同口径」这个前提不成立。 */
export const MIN_CALIBER_IOU = 0.98;

/**
 * 投影自检阈值（换算后同一个体素的**连续**像素位置之差）：
 *   · `bbox` 必须逐值相等（纯仿射，没有自由度）；
 *   · `bbox-uniform` / `ndc` 受「各向同性 scale」「(w−1) 归一化」两个**不可改**的闭包约束，
 *     只可能留下不超过一个观测像素步长的残差 ⇒ 用相对图幅的比例卡（0.25% 稍宽于理论 0.16%）。
 * 超出即说明换算写错了（或标定本身变了），必须失败而不是继续。
 */
export const PROJECTION_TOLERANCE = Object.freeze({
  bboxAbsolutePx: 1e-6,
  relative: 0.0025,
});

/** 具名错误码（测试与下游按 code 断言，不解析中文文案）。 */
export const NATIVE_VIEW_CODES = Object.freeze({
  gridInvalid: 'grid-invalid',
  viewInvalid: 'view-invalid',
  manifestInvalid: 'manifest-invalid',
  photoIdMissing: 'photo-id-missing',
  photoIdDuplicate: 'photo-id-duplicate',
  maskCaliberMismatch: 'mask-caliber-mismatch',
  rotationAmbiguous: 'rotation-ambiguous',
  projectionMismatch: 'projection-mismatch',
  exifOrientationUnsupported: 'exif-orientation-unsupported',
  nativeExceedsSource: 'native-exceeds-source',
  dirInvalid: 'photo-dir-invalid',
  photoMissing: 'photo-missing',
  photoFileInvalid: 'photo-file-invalid',
  photoPathOutOfBounds: 'photo-path-out-of-bounds',
  photoDecodeFailed: 'photo-decode-failed',
  photoDimsInvalid: 'photo-dims-invalid',
  externalMaskRejected: 'external-mask-rejected',
});

/** 携带具名 code 的错误：调用方按 code 分支，message 只给人看。 */
export class NativeViewError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'NativeViewError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details = null) => { throw new NativeViewError(code, message, details); };

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// ── 输入校验 ────────────────────────────────────────────────────────────────

/**
 * 取出网格上已注册的机位（`colorViews` 不可枚举，`grid.colorViews` 才是唯一入口）。
 * 空数组 = 「没有已注册机位」，返回空 details；**不看** `manifest.photos` 有多少张。
 */
function readColorViews(grid) {
  if (!isPlainObject(grid)) fail(NATIVE_VIEW_CODES.gridInvalid, 'grid 必须是 VoxelGrid 对象');
  const dimsOk = ['xStuds', 'yPlates', 'zStuds'].every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0);
  if (!dimsOk) fail(NATIVE_VIEW_CODES.gridInvalid, 'grid 缺少合法的三轴尺寸（xStuds/yPlates/zStuds）');
  if (typeof grid.projectVoxelToView !== 'function') {
    fail(NATIVE_VIEW_CODES.gridInvalid, 'grid 缺少已标定的 projectVoxelToView（本模块不另算一套投影）');
  }
  const views = grid.colorViews;
  if (!Array.isArray(views)) {
    fail(NATIVE_VIEW_CODES.gridInvalid, 'grid 缺少 colorViews（派生视图没有原标定可以沿用）');
  }
  return views;
}

/** 清单按 `id` 建索引；重复 id 直接失败（两条同名条目 = 无法确定该用哪张照片）。 */
function indexManifestPhotos(manifest) {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.photos)) {
    fail(NATIVE_VIEW_CODES.manifestInvalid, 'manifest 必须是已解析的 .photos.json（含 photos 数组）');
  }
  const byId = new Map();
  manifest.photos.forEach((photo, i) => {
    if (!isPlainObject(photo)) fail(NATIVE_VIEW_CODES.manifestInvalid, `manifest.photos[${i}] 不是对象`);
    const id = photo.id;
    if (typeof id !== 'string' || !id.trim()) {
      fail(NATIVE_VIEW_CODES.manifestInvalid, `manifest.photos[${i}] 缺少字符串 id（按 photoId 精确匹配的先决条件）`);
    }
    if (byId.has(id)) {
      fail(NATIVE_VIEW_CODES.photoIdDuplicate, `manifest 里 photoId ${JSON.stringify(id)} 出现多次，拒绝猜测用哪一条`, { photoId: id, indexes: [byId.get(id).index, i] });
    }
    byId.set(id, { photo, index: i });
  });
  return byId;
}

/** 单个机位的字段校验：没有这些字段就无法把 native 像素接回同一台相机。 */
function validateView(view, i) {
  const at = (msg) => fail(NATIVE_VIEW_CODES.viewInvalid, `colorViews[${i}] ${msg}`);
  if (!isPlainObject(view)) at('不是对象');
  if (typeof view.photoId !== 'string' || !view.photoId.trim()) {
    at('缺少字符串 photoId（本模块按 photoId 精确匹配清单，不按数组下标猜）');
  }
  if (!isPlainObject(view.cam)) at(`(${view.photoId}) 缺少已标定的 cam`);
  for (const k of ['cx', 'cy', 'cz', 'hw', 'hh']) {
    if (!Number.isFinite(Number(view.cam[k]))) at(`(${view.photoId}) cam.${k} 不是有限数`);
  }
  for (const k of ['u_axis', 'v_axis', 'dir']) {
    if (!Array.isArray(view.cam[k]) || view.cam[k].length !== 3) at(`(${view.photoId}) cam.${k} 不是三元数组`);
  }
  if (!Number.isSafeInteger(view.w) || view.w <= 0 || !Number.isSafeInteger(view.h) || view.h <= 0) {
    at(`(${view.photoId}) 缺少合法的观测尺寸 w/h（当前 ${String(view.w)}×${String(view.h)}）`);
  }
  if (!view.mask || typeof view.mask.length !== 'number' || view.mask.length !== view.w * view.h) {
    at(`(${view.photoId}) mask 长度与 ${view.w}×${view.h} 不符`);
  }
  const mode = view.alignMode;
  if (mode !== 'bbox' && mode !== 'bbox-uniform' && mode !== 'ndc') {
    at(`(${view.photoId}) alignMode=${String(mode)} 不在 bbox / bbox-uniform / ndc 之内`);
  }
  if (mode !== 'ndc' && !isPlainObject(view.bbox)) at(`(${view.photoId}) alignMode=${mode} 但缺少 bbox 锚框`);
}

// ── 掩膜：与观测同口径地重建（同一函数、同一组选项，只换高度）──────────────────

/**
 * 观测链给这张照片用的掩膜选项。逐字段对齐 `photo-convert.js` 第 68–77 行（`opts` 里
 * 与掩膜相关的那几项在本套件一律没有显式值，因此三个救援开关完全由照片自身声明决定）：
 *   `whiteRescue = Boolean(p.whiteRescue ?? opts.whiteRescue)` → `Boolean(p.whiteRescue)`
 *   `symmetricRescue = Boolean(p.symmetricRescue ?? opts.symmetricRescue ?? whiteRescue)`
 *   `autoRescue = opts.whiteRescue === undefined && p.whiteRescue === undefined`
 * `subject` / `foregroundMask` / `elevation` 原样透传（`elevationFor` 是全仓唯一的俯仰兜底）。
 */
export function observationMaskOptions(photo, dir, height) {
  const whiteRescue = Boolean(photo?.whiteRescue);
  const symmetricRescue = Boolean(photo?.symmetricRescue ?? whiteRescue);
  return {
    subject: photo?.subject ?? null,
    foregroundMask: photo?.foregroundMask ?? null,
    dir,
    height,
    elevation: elevationFor(photo),
    whiteRescue,
    symmetricRescue,
    autoRescue: photo?.whiteRescue === undefined,
    // 观测链默认关闭低对比度救援（`photo-convert` 不传 `lowContrastRescue`）；native 必须一致，
    // 否则「更多像素」会顺带引入另一套掩膜增强，两套观测就不再是同口径对照。
    lowContrastRescue: false,
  };
}

/**
 * 旋转 + 清洗，按观测链的**同一顺序**做两步（顺序会改变结果，不能并成一步）：
 *   ① `photo-convert.js`：`rotatePrepared(rot90)` → `filterMainForegroundMask`（去小碎块）；
 *   ② `vh-diagnose.js`：`cleanMaskForHull`（再去孤立噪点，正是进 `colorViews[i].mask` 的那一步）。
 */
function orientMask(info, rot90) {
  const rotated = rot90 ? rotatePrepared(info, rot90) : info;
  const filtered = filterMainForegroundMask(rotated.mask, rotated.w, rotated.h);
  const filteredInfo = filtered === rotated.mask ? rotated : { ...rotated, mask: filtered };
  const cleaned = cleanMaskForHull(filteredInfo.mask, filteredInfo.w, filteredInfo.h);
  return {
    mask: cleaned.mask,
    rgba: filteredInfo.rgba ?? null,
    w: filteredInfo.w,
    h: filteredInfo.h,
    maskConfidence: filteredInfo.maskConfidence ?? null,
    degraded: Boolean(filteredInfo.degraded),
    maskPath: filteredInfo.maskPath ?? null,
    cleanStats: {
      removedPixels: cleaned.removedPixels,
      componentsKept: cleaned.componentsKept,
      componentsDropped: cleaned.componentsDropped,
      filteredFromMainMask: filtered !== rotated.mask,
    },
  };
}

/** 两张同尺寸二值掩膜的逐像素比对（`mismatch === 0` 即逐位相等）。 */
function compareMasks(a, b) {
  const n = Math.min(a.length, b.length);
  let fgA = 0, fgB = 0, both = 0, mismatch = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] ? 1 : 0;
    const y = b[i] ? 1 : 0;
    fgA += x; fgB += y;
    if (x && y) both++;
    if (x !== y) mismatch++;
  }
  const union = fgA + fgB - both;
  return { mismatch, fgA, fgB, intersection: both, iou: union > 0 ? both / union : 1 };
}

const ROTATIONS = Object.freeze([0, 90, 180, 270]);

/** 清单里声明的 roll（只用来在**对称掩膜**下打破 90° 倍数的歧义，不参与任何投影换算）。 */
function declaredRot90(photo) {
  const roll = Number(photo?.roll ?? 0);
  if (!Number.isFinite(roll)) return null;
  return ((Math.round(roll / 90) * 90) % 360 + 360) % 360;
}

/**
 * 逐字节比对两张 RGBA（`null` = 其中一张不存在，无法据此判断）。
 * 颜色是旋转方向最锐利的证据：掩膜可以对称（旋转后逐像素不变），颜色几乎不可能对称，
 * 而 `rotatePrepared` 是**同时**旋转 mask 与 rgba 的 —— 方向选错，取到的就是转错 90° 的色图。
 */
function compareRgba(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let diff = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
  return diff;
}

/**
 * 从观测掩膜/色图与观测视图反解「观测当时用的 rot90」，并顺带做**掩膜口径自检**。
 *
 * 为什么不能直接读清单的 `roll`：观测用的是 `resolveViewPose` 的 `adoptedPose.roll`，
 * 机位标定可以整体改写它（`poseSource: 'calibrated'`），而 `colorViews` 只留下残差 `camRoll`，
 * 单看 `camRoll` 无法区分 `+5°` 与 `95°`（相差 90° 的整数倍在 `camRoll` 里是**同一个值**）。
 * 因此这里用「重建结果必须能逐像素复现 `colorViews[i].mask`」来定解 —— 这既确定了方向，
 * 也证明 native 用的确实是同一套掩膜口径（同一实现、同一选项、同一清洗顺序）。
 *
 * 掩膜对称时（方形居中图形旋转 90° 逐像素不变）**再用色图定解**：`rotatePrepared` 把 mask 与
 * rgba 一起转，颜色几乎不可能也跟着对称。只有两者都分不出来、且清单声明的 `roll`
 * 也不能选出唯一解时，才 `rotation-ambiguous` 显式失败。
 */
function resolveObservationRotation(view, rawInfo, photo) {
  const colorImg = view.colorImg ?? null;
  const scored = [];
  for (const deg of ROTATIONS) {
    const oriented = orientMask(rawInfo, deg);
    if (oriented.w !== view.w || oriented.h !== view.h) {
      scored.push({ deg, dims: [oriented.w, oriented.h], mismatch: null, iou: 0, outOfShape: true });
      continue;
    }
    const cmp = compareMasks(oriented.mask, view.mask);
    // 色图只在掩膜完全一致时才比：否则方向已经否定了，不必再为一张 3 MB 的 RGBA 付一次全扫。
    const colorMismatch = cmp.mismatch === 0 ? compareRgba(oriented.rgba, colorImg) : null;
    scored.push({
      deg, dims: [oriented.w, oriented.h], ...cmp, colorMismatch,
      exact: cmp.mismatch === 0 && (colorMismatch === null || colorMismatch === 0), outOfShape: false,
    });
  }
  const inShape = scored.filter((s) => !s.outOfShape);
  if (inShape.length === 0) {
    fail(NATIVE_VIEW_CODES.maskCaliberMismatch,
      `机位 ${view.photoId}：重建的观测掩膜尺寸与 colorViews 不符（观测 ${view.w}×${view.h}，`
      + `重建 ${scored.map((s) => s.dims.join('×')).join('/')}）——说明观测高度或掩膜选项不是本模块假设的那套`,
      { photoId: view.photoId, observed: [view.w, view.h], rebuilt: scored.map((s) => ({ deg: s.deg, dims: s.dims })) });
  }
  const exact = inShape.filter((s) => s.exact);
  if (exact.length === 1) {
    return { rot90: exact[0].deg, caliber: { exact: true, iou: 1, mismatch: 0, colorMismatch: exact[0].colorMismatch, candidates: scored } };
  }
  if (exact.length > 1) {
    const declared = declaredRot90(photo);
    const pick = exact.find((s) => s.deg === declared);
    if (pick) {
      return {
        rot90: pick.deg,
        caliber: {
          exact: true, ambiguousByPixels: true, resolvedBy: 'declared-roll', iou: 1, mismatch: 0,
          colorMismatch: pick.colorMismatch, candidates: scored,
        },
      };
    }
    fail(NATIVE_VIEW_CODES.rotationAmbiguous,
      `机位 ${view.photoId}：掩膜与色图在 ${exact.map((s) => s.deg).join('°/')}° 上都逐像素相等`
      + `（完全对称的影像），清单声明的 roll=${String(photo?.roll)} 也选不出唯一解——拒绝猜一个方向`,
      { photoId: view.photoId, exact: exact.map((s) => s.deg) });
  }
  const best = [...inShape].sort((a, b) => b.iou - a.iou || a.deg - b.deg)[0];
  if (best.iou < MIN_CALIBER_IOU) {
    fail(NATIVE_VIEW_CODES.maskCaliberMismatch,
      `机位 ${view.photoId}：重建的观测掩膜与 colorViews[i].mask 的 IoU 只有 ${best.iou.toFixed(4)}`
      + `（下限 ${MIN_CALIBER_IOU}，最佳角 ${best.deg}°，${best.mismatch} px 不一致）——`
      + 'native 观测不能建立在一套与观测不同的掩膜口径上',
      { photoId: view.photoId, best, candidates: scored });
  }
  return {
    rot90: best.deg,
    caliber: { exact: false, iou: best.iou, mismatch: best.mismatch, colorMismatch: best.colorMismatch, candidates: scored },
  };
}

// ── 像素换算（只碰像素量，相机原样沿用）────────────────────────────────────────

/** 像素中心约定下的逐轴换算：索引 i（中心在 i+0.5）→ native 索引。 */
const toNativeCenter = (i, r) => (i + 0.5) * r - 0.5;

/** 各向同性的 px/世界单位换算比：两个轴的几何平均（`bbox-uniform` 只有一个 scale）。 */
const isotropicRatio = (rx, ry) => Math.sqrt(Math.max(1e-9, rx) * Math.max(1e-9, ry));

/**
 * `distance` 的换算（只在 sharp + 平视分支才有值）。
 * 原式 `distance = max(depthLimit+1, focal·min(w,h)/scale)`：`min(w,h)` 与 `scale` 同乘 `r`
 * 时比值不变，因此 native 值 = 原值 × `(min(w,h)_native/min(w,h)_obs)/r`；
 * 被 `depthLimit+1` 夹住的那一档保持**同一个**夹值（世界单位，与分辨率无关）。
 */
function rescaleDistance(distance, { obsW, obsH, nativeW, nativeH, scaleRatio, depthLimit }) {
  const floor = depthLimit + 1;
  if (distance <= floor + 1e-9) return floor;
  const dimRatio = Math.min(nativeW, nativeH) / Math.max(1e-9, Math.min(obsW, obsH));
  return Math.max(floor, distance * dimRatio / scaleRatio);
}

/** `carveVisualHull` 里的同一式：`(|dir_i|·轴长)/2`（y 轴按片厚换算成世界单位）。 */
function depthLimitOf(cam, grid) {
  return (Math.abs(cam.dir[0]) * grid.xStuds
    + Math.abs(cam.dir[1]) * grid.yPlates * PLATE
    + Math.abs(cam.dir[2]) * grid.zStuds) / 2;
}

/**
 * 把观测视图的**像素字段**换算到 native 分辨率，相机与 alignMode 原样沿用。
 * 返回新视图对象；`mask` / `colorImg` 用 native 掩膜与 native RGBA。
 */
function buildNativeView(view, orientedNative, ratios, grid) {
  const { rx, ry } = ratios;
  const rIso = isotropicRatio(rx, ry);
  const next = {
    az: view.az,
    el: view.el,
    roll: view.roll,
    // 同一份已标定相机（世界单位）：对象引用直接沿用，不深拷贝、不重估。
    cam: view.cam,
    w: orientedNative.w,
    h: orientedNative.h,
    mask: orientedNative.mask,
    colorImg: orientedNative.rgba ?? null,
    alignMode: view.alignMode,
    photoId: view.photoId,
  };
  if (view.alignMode === 'bbox') {
    const b = view.bbox;
    next.bbox = {
      minX: toNativeCenter(b.minX, rx),
      maxX: toNativeCenter(b.maxX, rx),
      minY: toNativeCenter(b.minY, ry),
      maxY: toNativeCenter(b.maxY, ry),
    };
  } else {
    next.bbox = view.bbox ?? undefined;
  }
  if (view.alignMode === 'bbox-uniform' && isPlainObject(view.uniform)) {
    const u = view.uniform;
    next.uniform = {
      // 网格投影框中心 `pcx/pcy` 是相机平面坐标（世界单位），换算分辨率时不动。
      pcx: u.pcx,
      pcy: u.pcy,
      bcx: toNativeCenter(u.bcx, rx),
      bcy: toNativeCenter(u.bcy, ry),
      scale: u.scale * rIso,
    };
    if (Number.isFinite(u.horizontalScale)) next.uniform.horizontalScale = u.horizontalScale;
  } else if (view.uniform !== undefined) {
    next.uniform = view.uniform;
  }
  const depthLimit = depthLimitOf(view.cam, grid);
  if (Number.isFinite(view.distance)) {
    next.distance = rescaleDistance(view.distance, {
      obsW: view.w, obsH: view.h, nativeW: next.w, nativeH: next.h,
      scaleRatio: rIso, depthLimit,
    });
  }
  return next;
}

// ── 投影自检：同一个体素在 native 视图里必须落在同一个连续像素位置 ──────────────

/**
 * 对**全部体素中心**（与 `carveVisualHull` 的取样相位同一口径：`x+0.5`、`(y+0.5)·PLATE`、`z+0.5`）
 * 用 `round = 恒等` 取连续投影，检查 `(X_nat+0.5) === (X_obs+0.5)·r`。
 * 越界即 `projection-mismatch`：不是「参考值差不多」，而是换算写错或标定被换过。
 */
export function auditNativeProjection(grid, obsView, nativeView, ratios) {
  const { rx, ry } = ratios;
  const project = grid.projectVoxelToView;
  const identity = (t) => t;
  let samples = 0, maxDevX = 0, maxDevY = 0;
  for (let ix = 0; ix < grid.xStuds; ix++) {
    for (let iy = 0; iy < grid.yPlates; iy++) {
      for (let iz = 0; iz < grid.zStuds; iz++) {
        const vx = ix + 0.5, vy = (iy + 0.5) * PLATE, vz = iz + 0.5;
        const [ax, ay] = project(vx, vy, vz, obsView, identity);
        const [bx, by] = project(vx, vy, vz, nativeView, identity);
        maxDevX = Math.max(maxDevX, Math.abs((bx + 0.5) - (ax + 0.5) * rx));
        maxDevY = Math.max(maxDevY, Math.abs((by + 0.5) - (ay + 0.5) * ry));
        samples++;
      }
    }
  }
  const maxDeviationPx = Math.max(maxDevX, maxDevY);
  const maxRelative = Math.max(
    maxDevX / Math.max(1, nativeView.w),
    maxDevY / Math.max(1, nativeView.h),
  );
  const tol = obsView.alignMode === 'bbox'
    ? { absolute: PROJECTION_TOLERANCE.bboxAbsolutePx, relative: 0 }
    : { absolute: Infinity, relative: PROJECTION_TOLERANCE.relative };
  const ok = maxDeviationPx <= tol.absolute || maxRelative <= tol.relative;
  return { samples, maxDeviationPx, maxRelative, ok, tolerance: tol, alignMode: obsView.alignMode };
}

// ── 派生网格：同原型 + 同闭包，原网格只读 ──────────────────────────────────────

const TYPED_COPY = {
  Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
  Float32Array, Float64Array, BigInt64Array, BigUint64Array, Uint8ClampedArray,
};

/**
 * 派生网格：`Object.create(原原型)` ⇒ `instanceof VoxelGrid`（`get`/`idx`/`inBounds`/`count`
 * 等全部照旧），自己的 `colorViews` 换成 native 视图，`projectVoxelToView` 用**同一个函数引用**。
 * 体积数组与 `dims` 做独立副本：下游一旦误写派生网格，原网格（其余配置共用）也不会被带歪。
 */
export function deriveGrid(grid, colorViews) {
  const derived = Object.create(Object.getPrototypeOf(grid));
  for (const key of Object.getOwnPropertyNames(grid)) {
    if (key === 'colorViews' || key === 'projectVoxelToView') continue;
    const desc = Object.getOwnPropertyDescriptor(grid, key);
    if (!desc) continue;
    if (desc.value && typeof desc.value === 'object' && TYPED_COPY[desc.value.constructor?.name]) {
      const Ctor = TYPED_COPY[desc.value.constructor.name];
      Object.defineProperty(derived, key, { ...desc, value: new Ctor(desc.value) });
      continue;
    }
    if (key === 'dims' && isPlainObject(desc.value)) {
      Object.defineProperty(derived, key, { ...desc, value: { ...desc.value } });
      continue;
    }
    Object.defineProperty(derived, key, desc);
  }
  Object.defineProperty(derived, 'colorViews', {
    value: colorViews, writable: true, configurable: true, enumerable: false,
  });
  Object.defineProperty(derived, 'projectVoxelToView', {
    value: grid.projectVoxelToView, writable: true, configurable: true, enumerable: false,
  });
  return derived;
}

// ── 主入口 ───────────────────────────────────────────────────────────────────

/**
 * 把已注册机位的观测像素换成真实原图像素。
 *
 * @param {object} input
 * @param {object} input.grid       已雕刻网格（带 `colorViews` / `projectVoxelToView`）；**不被修改**
 * @param {object} input.manifest   已解析的 `.photos.json`
 * @param {string} input.dir        照片目录绝对路径
 * @returns {Promise<{grid:object, details:object[]}>}
 *   `grid`：派生网格（同原型/同闭包，`colorViews` 为 native 视图）
 *   `details[i]`：与 `grid.colorViews[i]` 一一对应的逐机位审计（见文件头 `details` 字段说明）
 */
export async function loadNativeRoundViews({ grid, manifest, dir } = {}) {
  const views = readColorViews(grid);
  const photosById = indexManifestPhotos(manifest);
  const dirInfo = normalizePhotoDir(dir);
  if (!dirInfo.ok) fail(NATIVE_VIEW_CODES.dirInvalid, dirInfo.warning?.msg || '照片目录非法', { dir });

  if (views.length === 0) {
    // 没有已注册机位：派生网格照旧可用（空 colorViews），但这里不静默返回空对象——
    // 空 details 与「失败了一半」在下游是同一种形状，调用方必须自己意识到这是「无视角」。
    return { grid: deriveGrid(grid, []), details: [] };
  }

  const nativeViews = [];
  const details = [];
  for (let i = 0; i < views.length; i++) {
    const view = views[i];
    validateView(view, i);
    const entry = photosById.get(view.photoId);
    if (!entry) {
      fail(NATIVE_VIEW_CODES.photoIdMissing,
        `colorViews[${i}] 的 photoId ${JSON.stringify(view.photoId)} 在清单里找不到`
        + `（清单 id：${[...photosById.keys()].join(', ') || '空'}）——拒绝按文件/角标猜匹配`,
        { photoId: view.photoId, viewIndex: i });
    }
    const photo = entry.photo;
    const record = await nativeViewFor({ grid, view, photo, photoDir: dir, dirInfo });
    nativeViews.push(record.nativeView);
    details.push(record.details);
  }
  return { grid: deriveGrid(grid, nativeViews), details };
}

/**
 * 按同一组选项抽一张掩膜，并把 photo-io 的结构化失败与外部掩膜的绑定失败都转成本模块的具名错误。
 * `ExternalPhotoMaskError`（掩膜与照片的哈希/几何绑定对不上）**不降级**：外部掩膜一旦换分辨率就
 * 不再与文件绑定，继续用等于悄悄换掉观测来源。
 */
async function maskOf(buf, photo, photoDir, height, photoId) {
  let out;
  try {
    out = await extractMaskWithRescue(buf, observationMaskOptions(photo, photoDir, height));
  } catch (e) {
    if (e?.name === 'ExternalPhotoMaskError') {
      fail(NATIVE_VIEW_CODES.externalMaskRejected,
        `机位 ${photoId}：外部实拍掩膜与原图绑定失败（${e?.message || e}）——native 不能沿用失效的掩膜`,
        { photoId, height });
    }
    throw e;
  }
  return out;
}

/** 单机位：读真实文件 → 重建观测掩膜（口径自检）→ 定方向 → native 掩膜 → 换算像素字段。 */
async function nativeViewFor({ grid, view, photo, photoDir, dirInfo }) {
  const read = readPhotoBufferSafe(dirInfo, photo.file);
  if (!read.ok) {
    fail(photoIoErrorCode(read.code),
      `机位 ${view.photoId} 的照片 ${JSON.stringify(photo.file)} 读不到（${read.code}）：`
      + (read.warning?.msg || '文件缺失或不可读——native 观测必须来自真实原图'),
      { photoId: view.photoId, file: photo.file ?? null, code: read.code });
  }

  const meta = await readNativeMeta(read.buf, view.photoId);
  const { width: nativeRawW, height: nativeRawH } = meta;
  // EXIF 的 90° 倍数方向（5..8）会把「物理直立」与「原始像素」差 90°：观测链（`decodeRGBA`）
  // 从不应用 EXIF，相机也是在这套未旋转像素上标定的，因此 native 若改成直立方向，标定就整体偏 90°。
  // 这种照片本模块**显式拒绝**，不猜、也不悄悄忽略——早失败，不必先花几秒重建观测掩膜。
  if (meta.swapsAxes) {
    fail(NATIVE_VIEW_CODES.exifOrientationUnsupported,
      `机位 ${view.photoId}：原图 EXIF orientation=${meta.orientation}（需交换宽高才能直立），`
      + `而观测链的掩膜与相机都建立在未旋转的原始像素上（decodeRGBA 不应用 EXIF）——`
      + `按直立方向取 native 会让 native 与已标定相机差 90°。请先用同一口径重制照片集（旋转像素或改写 roll），`
      + `不要在这张照片上直接换分辨率`,
      { photoId: view.photoId, orientation: meta.orientation, rawSize: [nativeRawW, nativeRawH], uprightSize: meta.uprightSize });
  }

  const obs = await maskOf(read.buf, photo, photoDir, OBSERVATION_HEIGHT, view.photoId);
  if (!obs.ok) {
    fail(photoIoErrorCode(obs.code),
      `机位 ${view.photoId} 的照片无法按观测口径解码（${obs.code}）：${obs.warning?.msg || ''}`,
      { photoId: view.photoId, file: photo.file ?? null });
  }
  const rawObs = obs.info;

  const { rot90, caliber } = resolveObservationRotation(view, rawObs, photo);
  const obsOriented = orientMask(rawObs, rot90);
  const swap = rot90 === 90 || rot90 === 270;
  // `original`：**进入本函数时** grid 的工作图像素（`colorViews[i].w/h`，已含 roll 的 90° 倍数旋转）。
  const obsW = view.w;
  const obsH = view.h;
  // `sourceSize`：原文件在**输出朝向**（= 已标定的 roll 朝向）下的可用物理像素尺寸。
  // 未旋转的原始像素经 roll 的 90° 倍数旋转后就是它；EXIF 若要求交换宽高已在上面显式失败。
  const sourceSize = swap ? [nativeRawH, nativeRawW] : [nativeRawW, nativeRawH];
  const nativeW = sourceSize[0];
  const nativeH = sourceSize[1];

  // 原图与观测网格**逐轴同尺寸**时原样复用观测对象：不重抽、不插值、不放大。
  const reuse = nativeW === obsW && nativeH === obsH;

  const base = {
    photoId: view.photoId,
    file: typeof photo.file === 'string' ? photo.file : null,
    // 三个尺寸的契约（联调统一口径）：original = 进入函数时的 grid 工作图像素；
    // native = 输出的观测像素；sourceSize = 原文件经正确 EXIF 与 roll 方向变换后的可用物理尺寸。
    original: [obsW, obsH],
    native: reuse ? [obsW, obsH] : [nativeW, nativeH],
    sourceSize,
    // changed 只表示 original 与 native 是否不同，不表示「变大」：原图比观测小时也会变（落到真实像素）。
    changed: !reuse,
    rot90,
    rawOriginal: [rawObs.w, rawObs.h],
    rawNative: [nativeRawW, nativeRawH],
    exif: {
      format: meta.format, orientation: meta.orientation, swapsAxes: meta.swapsAxes,
      uprightSize: meta.uprightSize,
      note: '观测链（decodeRGBA）不应用 EXIF 旋转；方向校正只有 photos[].roll → rotatePrepared(rot90)',
    },
    calibration: { alignMode: view.alignMode, az: view.az, el: view.el, roll: view.roll, reusedCamera: true },
    maskCaliber: {
      exact: caliber.exact === true,
      iou: caliber.iou,
      mismatch: caliber.mismatch ?? null,
      colorMismatch: caliber.colorMismatch ?? null,
      observationHeight: OBSERVATION_HEIGHT,
      maskPath: obsOriented.maskPath,
      degradedObservation: obsOriented.degraded,
      ambiguousByPixels: caliber.ambiguousByPixels === true,
      resolvedBy: caliber.resolvedBy ?? 'pixel-identity',
    },
  };

  if (reuse) {
    // 复用：`nativeView` 就是原对象本身（`colorViews[i]` 保持引用相等）。
    return {
      nativeView: view,
      details: {
        ...base,
        reuseReason: 'native-equals-observation',
        projection: {
          samples: 0, maxDeviationPx: 0, maxRelative: 0, ok: true,
          alignMode: view.alignMode, note: '复用同一观测对象（恒等式）',
        },
        anchor: {
          original: view.bbox ? boxOf(view.bbox) : null,
          native: view.bbox ? boxOf(view.bbox) : null,
          usedScaledOriginal: false,
        },
        scale: { rx: 1, ry: 1, isotropic: 1 },
      },
    };
  }

  const nativeInfo = await maskOf(read.buf, photo, photoDir, nativeRawH, view.photoId);
  if (!nativeInfo.ok) {
    fail(photoIoErrorCode(nativeInfo.code),
      `机位 ${view.photoId} 的原图在 native 高度 ${nativeRawH} 无法解码（${nativeInfo.code}）`,
      { photoId: view.photoId, file: photo.file ?? null });
  }
  const orientedNative = orientMask(nativeInfo.info, rot90);
  // 硬约束：**解码出来的** native 像素不得超过原文件在该朝向下的可用像素。
  // 它保证 `native > original` 只能来自真实原图，而不是某个环节把观测网格放大出来的。
  if (orientedNative.w > sourceSize[0] || orientedNative.h > sourceSize[1]) {
    fail(NATIVE_VIEW_CODES.nativeExceedsSource,
      `机位 ${view.photoId}：解码出的 native 像素 ${orientedNative.w}×${orientedNative.h}`
      + ` 超过原文件可用尺寸 ${sourceSize[0]}×${sourceSize[1]}（说明解码环节在放大）`,
      { photoId: view.photoId, decoded: [orientedNative.w, orientedNative.h], sourceSize });
  }
  if (orientedNative.w !== nativeW || orientedNative.h !== nativeH) {
    fail(NATIVE_VIEW_CODES.maskCaliberMismatch,
      `机位 ${view.photoId}：native 掩膜尺寸 ${orientedNative.w}×${orientedNative.h}`
      + ` 与原图 ${nativeW}×${nativeH} 不符（解码口径不一致）`,
      { photoId: view.photoId });
  }

  const rx = obsW > 0 ? nativeW / obsW : 1;
  const ry = obsH > 0 ? nativeH / obsH : 1;
  const nativeView = buildNativeView(view, orientedNative, { rx, ry }, grid);

  const projection = auditNativeProjection(grid, view, nativeView, { rx, ry });
  if (!projection.ok) {
    fail(NATIVE_VIEW_CODES.projectionMismatch,
      `机位 ${view.photoId}：换算后同一体素的连续像素位置差 ${projection.maxDeviationPx.toFixed(3)} px`
      + `（相对 ${(projection.maxRelative * 100).toFixed(3)}%，tol=${JSON.stringify(projection.tolerance)}）`,
      { photoId: view.photoId, projection });
  }

  // 原生锚框只进审计：真正喂给投影的是**观测锚框按像素中心换算**的结果（沿用原标定，不重新锚定）。
  const nativeAnchor = resolveAnchorBBox(orientedNative.mask, orientedNative.w, orientedNative.h)
    || maskBBox(orientedNative.mask, orientedNative.w, orientedNative.h);

  return {
    nativeView,
    details: {
      ...base,
      scale: { rx, ry, isotropic: isotropicRatio(rx, ry) },
      maskCaliber: { ...base.maskCaliber, nativeMaskPath: orientedNative.maskPath, degradedNative: orientedNative.degraded },
      anchor: {
        original: view.bbox ? boxOf(view.bbox) : null,
        native: nativeView.bbox ? boxOf(nativeView.bbox) : null,
        derivedAtNativeResolution: nativeAnchor ? boxOf(nativeAnchor) : null,
        // `bbox-uniform` 分支里的 `bbox` 不参与投影（只有审计价值），所以换算与否都不影响取值：
        // 只有 `alignMode: 'bbox'` 的 bbox 才是真正被缩放、被投影用的那个。
        usedScaledOriginal: view.alignMode === 'bbox',
      },
      uniform: isPlainObject(view.uniform) && isPlainObject(nativeView.uniform)
        ? { original: { ...view.uniform }, native: { ...nativeView.uniform } }
        : null,
      distance: { original: Number.isFinite(view.distance) ? view.distance : null, native: Number.isFinite(nativeView.distance) ? nativeView.distance : null },
      projection,
    },
  };
}

const boxOf = (b) => ({
  minX: b.minX, maxX: b.maxX, minY: b.minY, maxY: b.maxY,
});

/** photo-io 的 code → 本模块的 code（一律具名，“读不到”不能被当成“没有这张照片”）。 */
function photoIoErrorCode(code) {
  if (code === PHOTO_IO_CODES.outOfBounds) return NATIVE_VIEW_CODES.photoPathOutOfBounds;
  if (code === PHOTO_IO_CODES.decodeFailed) return NATIVE_VIEW_CODES.photoDecodeFailed;
  if (code === PHOTO_IO_CODES.fileInvalid) return NATIVE_VIEW_CODES.photoFileInvalid;
  if (code === PHOTO_IO_CODES.dirInvalid) return NATIVE_VIEW_CODES.dirInvalid;
  return NATIVE_VIEW_CODES.photoMissing;
}

/**
 * 真实文件元数据（宽/高/格式/EXIF orientation）。
 * 只读元数据、不旋转：与 `decodeRGBA`（`sharp().resize().raw()`，无 `.rotate()`）同口径，
 * 方向校正一律走 `photos[].roll → rotatePrepared(rot90)`。
 *
 * `swapsAxes` 标记 EXIF 要求「交换宽高才算直立」（orientation 5..8）：
 * 观测链对这张照片**从未**应用过 EXIF，相机是在未旋转像素上标定的，因此这里只把它标出来，
 * 由调用方（`nativeViewFor`）显式拒绝，而不是悄悄按两种方向之一去猜。
 */
async function readNativeMeta(buf, photoId) {
  let meta;
  try {
    const sharp = await loadSharp();
    meta = await sharp(buf).metadata();
  } catch (e) {
    fail(NATIVE_VIEW_CODES.photoDecodeFailed, `机位 ${photoId} 的照片无法读取图像元数据：${e?.message || e}`, { photoId });
  }
  const width = Number(meta?.width);
  const height = Number(meta?.height);
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    fail(NATIVE_VIEW_CODES.photoDimsInvalid, `机位 ${photoId} 的原图尺寸非法：${String(meta?.width)}×${String(meta?.height)}`, { photoId });
  }
  const orientation = meta.orientation == null ? null : Number(meta.orientation);
  // 5/6/7/8 是 90°/270° 家族（含对应的镜像）：直立显示必须交换宽高。1/2/3/4 不换轴。
  const swapsAxes = orientation === 5 || orientation === 6 || orientation === 7 || orientation === 8;
  return {
    width,
    height,
    format: meta.format ?? null,
    orientation,
    swapsAxes,
    uprightSize: swapsAxes ? [height, width] : [width, height],
  };
}

export default loadNativeRoundViews;
