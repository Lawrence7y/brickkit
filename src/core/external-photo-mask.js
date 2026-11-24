// 可选「外部实拍二值掩膜」的严格读取 / 校验模块（纯读取，不参与评分 / 门禁口径的改动）。
//
// 要解决的问题：现有 extractPhotoMask 靠颜色洪泛分割背景，当模型本身是深灰 / 白色、
// 而桌面或键盘背景颜色接近时，实体区域会被整块判成背景删掉（见 docs/optimization-20261112.md
// 「实拍分割调查」）。人工 / 外部工具标注的二值掩膜能直接给出「哪些像素是模型」，不依赖颜色。
//
// 本模块只做一件事：把一份**可验证**的外部掩膜读成与 diff.js 工作尺寸一致的掩膜对象；
// 任何一处对不上就抛错，绝不猜测、绝不回退。
//
// 三条硬纪律：
//   1) 双向绑定：当前**原始照片字节**的 sha256 必须等于 ref.photoSha256，掩膜**实际字节**的
//      sha256 必须等于 ref.sha256。任一缺失或不符都拒绝——照片换了却沿用旧掩膜，是本类证据
//      最典型的污染方式；本模块**没有缓存，也没有「找不到就退回内置掩膜」的分支**。
//   2) 不做颜色推断：掩膜必须是真正的 PNG、全部像素不透明、且每个像素只能是纯黑或纯白
//      （R=G=B 且值属于 {0,255}）。灰阶 128、半透明、彩色标注都按「非二值」拒绝，而不是
//      猜一个阈值把中间值二分。
//   3) 几何口径唯一：掩膜纵横比必须与**原始照片**一致（允许整幅按同一比例缩小）；工作掩膜用
//      最近邻缩放到 decodeRGBA 的同一网格（w = round(photoW / photoH * height), h = height），
//      因此不改变原图构图，不做任何 crop / 补边 / EXIF 旋转。
//
// 关于 reviewed / maskConfidence（重要，别过度解读）：
//   · ref.reviewed === true 只表示**调用方声明**「有人肉眼核对过这张掩膜」，它是声明状态，
//     不是独立真值证明，本模块无法验证掩膜在语义上是否正确。
//   · 因此只有显式 reviewed === true 时 degraded 才是 false；缺省（undefined / 非布尔 true）
//     一律 degraded === true，让下游照旧降权。
//   · maskConfidence 恒为 null：外部掩膜没有可独立计算的置信度，绝不伪造 1 或任何数值。
//
// 错误信息只带**声明的文件名标签**（绝对路径降级为 basename）与错误码，不含目录、cwd、完整
// 主机路径或依赖栈，避免把无关环境信息写进日志 / 报告。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 返回值 / 错误码的 schema 版本：语义变更时递增，读日志的人据此判断是否可比。 */
export const EXTERNAL_MASK_SCHEMA = 'external-photo-mask/1';

/** 与 diff.js 的 MASK_HEIGHT 保持一致（对账统一工作高度）。 */
export const EXTERNAL_MASK_HEIGHT = 512;

/** 外部掩膜在返回值 maskPath 上的标识：与内置各条路径（subject-flood / ellipse-fallback …）区分。 */
export const EXTERNAL_MASK_PATH = 'external-mask-png';

// 纵横比只允许同一缩放比例的整数取整误差，不接受固定百分比的拉伸。

/** PNG 文件签名（8 字节）。非此签名一律「不是 PNG」，不交给解码器去猜格式。 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEX64 = /^[0-9a-f]{64}$/i;

/** 本模块可能抛出的全部错误码（测试与下游按 code 分支，不匹配文案）。 */
export const EXTERNAL_MASK_ERROR_CODES = Object.freeze([
  'invalid-ref',            // ref 不是对象 / 没有 file
  'invalid-photo-buf',      // 照片字节不是 Buffer / Uint8Array
  'invalid-dir',            // file 是相对路径但没有可用的 dir
  'missing-photo-sha256',   // 缺 photoSha256 绑定
  'missing-mask-sha256',    // 缺 sha256 绑定
  'invalid-sha256',         // 声明值不是 64 位十六进制
  'photo-decode-failed',    // 照片无法解码 / 无尺寸
  'photo-hash-mismatch',    // 当前照片字节与 photoSha256 不符
  'mask-read-failed',       // 掩膜文件不存在 / 不可读
  'mask-hash-mismatch',     // 掩膜实际字节与 sha256 不符
  'mask-not-png',           // 签名或格式不是 PNG
  'mask-decode-failed',     // PNG 解不开
  'mask-not-opaque',        // 存在非 255 的 alpha
  'mask-not-binary',        // 存在既非纯黑也非纯白的像素（含彩色）
  'empty-mask',             // 没有任何前景像素
  'full-frame-mask',        // 整幅都是前景（掩膜不携带任何信息）
  'mask-aspect-mismatch',   // 掩膜纵横比与原照片不一致
]);

/** 带机器可读 code 的错误。message 只描述错误本身，不含主机路径。 */
export class ExternalPhotoMaskError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'ExternalPhotoMaskError';
    this.code = code;
    if (detail && typeof detail === 'object') this.detail = detail;
  }
}

const fail = (code, message, detail) => { throw new ExternalPhotoMaskError(code, message, detail); };

/** 拼消息用（源码里避免模板字符串，便于逐字审阅）。 */
const msg = (...parts) => parts.join('');

/** sharp 只按需动态加载（与 diff.js 同口径），不新增生产依赖。 */
let sharpPromise = null;
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp').then((m) => m.default).catch(() => {
      throw new ExternalPhotoMaskError('mask-decode-failed', '读取外部掩膜需要 sharp（npm i sharp），当前环境无法动态加载');
    });
  }
  return sharpPromise;
}

/** 对外只暴露声明的文件名：绝对路径降级为 basename，避免错误信息泄漏主机目录结构。 */
function declaredLabel(file) {
  const s = typeof file === 'string' ? file.trim() : '';
  if (!s) return '(未声明文件)';
  const normalized = s.split(String.fromCharCode(92)).join('/');
  const base = normalized.split('/').pop();
  return path.isAbsolute(s) ? (base || '(未声明文件)') : s;
}

const hashHex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isHash = (v) => typeof v === 'string' && HEX64.test(v.trim());

/**
 * 读取并校验外部实拍二值掩膜。
 *
 * @param {Buffer|Uint8Array} photoBuf 当前**原始照片字节**（与照片清单实际读取的字节一致）
 * @param {{file: string, sha256: string, photoSha256: string, method?: string|null, reviewed?: boolean}} ref
 *        file：掩膜文件（相对 dir 或绝对路径，路径语义同照片清单的 photos[].file）；
 *        sha256：掩膜文件字节的 sha256；photoSha256：该掩膜所绑定照片字节的 sha256；
 *        method：标注方法（自由文本，仅随证据回传）；reviewed：是否已人工核对（只有严格 true 才解除降权）。
 * @param {string|null} dir 相对 file 的基准目录（绝对 file 直接使用，忽略 dir）
 * @param {{height?: number}} [opts] height 默认 512，与 diff.js 的 MASK_HEIGHT 一致
 * @returns {Promise<{mask: Uint8Array, rgba: Buffer, w: number, h: number, bgRatio: number,
 *   maskPath: string, degraded: boolean, maskConfidence: null,
 *   externalMask: {sha256: string, photoSha256: string, bytes: number, method: string|null, reviewed: boolean}}>}
 */
export async function loadExternalPhotoMask(photoBuf, ref, dir, opts = {}) {
  // ---- 1) 声明绑定（先看「凭什么信这份掩膜」，再看它长什么样） ----------------------------
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
    fail('invalid-ref', '外部掩膜必须提供 ref={file,sha256,photoSha256}；无绑定的掩膜一律拒绝', { field: 'ref' });
  }
  const file = typeof ref.file === 'string' ? ref.file.trim() : '';
  if (!file) fail('invalid-ref', '外部掩膜 ref.file 缺失：无法定位掩膜文件', { field: 'file' });
  const label = declaredLabel(file);
  // 「缺失」与「格式非法」分开报：前者是没绑定，后者是绑了个不可校验的值。
  const requireHash = (value, missingCode, field, boundTo) => {
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
      fail(missingCode, msg('外部掩膜 ', label, ' 未声明 ', field, '：拒绝使用未绑定', boundTo, '的掩膜'), { field });
    }
    if (!isHash(value)) {
      fail('invalid-sha256', msg('外部掩膜 ', label, ' 的 ', field, ' 不是 64 位十六进制 sha256：无法校验，拒绝使用'), { field });
    }
  };
  requireHash(ref.photoSha256, 'missing-photo-sha256', 'photoSha256', '照片');
  requireHash(ref.sha256, 'missing-mask-sha256', 'sha256', '字节');
  if (!Buffer.isBuffer(photoBuf) && !(photoBuf instanceof Uint8Array)) {
    fail('invalid-photo-buf', 'photoBuf 必须是当前原始照片的 Buffer / Uint8Array（不允许传路径或已缩放像素）');
  }

  // ---- 2) 照片侧绑定：掩膜只能配它被标注的那张照片 --------------------------------------
  const photoBytes = Buffer.isBuffer(photoBuf)
    ? photoBuf
    : Buffer.from(photoBuf.buffer, photoBuf.byteOffset, photoBuf.byteLength);
  const photoSha = hashHex(photoBytes);
  const photoShaDeclared = ref.photoSha256.trim().toLowerCase();
  if (photoSha !== photoShaDeclared) {
    fail('photo-hash-mismatch', '当前照片字节与掩膜声明的 photoSha256 不一致，拒绝使用该掩膜（不回退旧掩膜）',
      { expected: photoShaDeclared.slice(0, 12), actual: photoSha.slice(0, 12) });
  }

  // ---- 3) 掩膜侧绑定：实际读到的字节必须就是声明的那份 -----------------------------------
  const dirValue = typeof dir === 'string' && dir.trim() ? dir : null;
  if (!dirValue && !path.isAbsolute(file)) {
    fail('invalid-dir', msg('外部掩膜 ', declaredLabel(file), ' 是相对路径，但未提供基准目录 dir'));
  }
  const maskAbs = path.isAbsolute(file) ? file : path.join(dirValue, file);
  let maskBytes;
  try {
    maskBytes = fs.readFileSync(maskAbs);
  } catch {
    fail('mask-read-failed', msg('无法读取外部掩膜文件 ', declaredLabel(file), '（文件不存在或不可读）'));
  }
  const maskSha = hashHex(maskBytes);
  const maskShaDeclared = ref.sha256.trim().toLowerCase();
  if (maskSha !== maskShaDeclared) {
    fail('mask-hash-mismatch', msg('外部掩膜 ', declaredLabel(file), ' 的实际字节与声明 sha256 不一致，拒绝使用'),
      { expected: maskShaDeclared.slice(0, 12), actual: maskSha.slice(0, 12) });
  }

  // ---- 4) 照片工作网格：与 diff.js decodeRGBA 完全同一口径（不 crop、不补边、不转 EXIF） ----
  const sharp = await loadSharp();
  const height = Number.isFinite(opts.height) && opts.height > 0 ? Math.round(opts.height) : EXTERNAL_MASK_HEIGHT;
  let photoMeta;
  try {
    photoMeta = await sharp(photoBytes).metadata();
  } catch {
    fail('photo-decode-failed', '当前照片字节无法解码，无法确定工作尺寸');
  }
  if (!photoMeta || !(photoMeta.width > 0) || !(photoMeta.height > 0)) {
    fail('photo-decode-failed', '当前照片缺少有效尺寸，无法确定工作尺寸');
  }
  const photoW = photoMeta.width;
  const photoH = photoMeta.height;
  const w = Math.max(1, Math.round((photoW / photoH) * height));
  const h = height;

  // ---- 5) 掩膜严格解码：真 PNG、不透明、纯黑白，绝不猜阈值 -------------------------------
  if (maskBytes.length < PNG_SIGNATURE.length
    || !maskBytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    fail('mask-not-png', msg('外部掩膜 ', declaredLabel(file), ' 不是 PNG（文件签名不符）：只接受 PNG 二值掩膜'));
  }
  let maskMeta, raw, info;
  try {
    maskMeta = await sharp(maskBytes).metadata();
    if (!maskMeta || maskMeta.format !== 'png') {
      fail('mask-not-png', msg('外部掩膜 ', declaredLabel(file), ' 的解码格式不是 PNG'));
    }
    const decoded = await sharp(maskBytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    raw = decoded.data;
    info = decoded.info;
  } catch (e) {
    if (e instanceof ExternalPhotoMaskError) throw e;
    fail('mask-decode-failed', msg('外部掩膜 ', declaredLabel(file), ' 无法解码为像素'));
  }
  const mw = info.width;
  const mh = info.height;
  const channels = info.channels;
  if (!(mw > 0) || !(mh > 0)) {
    fail('mask-decode-failed', msg('外部掩膜 ', declaredLabel(file), ' 尺寸非法'));
  }

  const source = new Uint8Array(mw * mh);
  let fg = 0;
  for (let i = 0; i < mw * mh; i++) {
    const p = i * channels;
    const r = raw[p];
    const g = channels >= 3 ? raw[p + 1] : r;
    const b = channels >= 3 ? raw[p + 2] : r;
    const a = (channels === 2 || channels === 4) ? raw[p + channels - 1] : 255;
    if (a !== 255) {
      fail('mask-not-opaque', msg('外部掩膜 ', declaredLabel(file), ' 含 alpha=', String(a), ' 的像素：只接受完全不透明的掩膜'));
    }
    if (r !== g || g !== b) {
      fail('mask-not-binary', msg('外部掩膜 ', declaredLabel(file), ' 含彩色像素：只接受纯黑 / 纯白二值掩膜'));
    }
    if (r !== 0 && r !== 255) {
      fail('mask-not-binary', msg('外部掩膜 ', declaredLabel(file), ' 含灰阶 ', String(r), ' 的像素：不做颜色猜测，只接受纯黑 / 纯白'));
    }
    if (r === 255) { source[i] = 1; fg++; }
  }
  if (fg === 0) {
    fail('empty-mask', msg('外部掩膜 ', declaredLabel(file), ' 没有任何前景像素（整幅纯黑）：拒绝空掩膜'));
  }
  if (fg === mw * mh) {
    fail('full-frame-mask', msg('外部掩膜 ', declaredLabel(file), ' 整幅都是前景（无背景像素）：拒绝满图掩膜'));
  }

  // ---- 6) 纵横比必须与原照片一致（允许整幅等比缩小，不允许拉伸 / 换构图） -----------------
  // 必须存在同一比例 k，使原图宽高按 k 缩放并四舍五入后分别得到 mw/mh。
  const lower = Math.max((mw - 0.5) / photoW, (mh - 0.5) / photoH);
  const upper = Math.min((mw + 0.5) / photoW, (mh + 0.5) / photoH);
  if (!(lower < upper)) {
    fail('mask-aspect-mismatch',
      msg('外部掩膜 ', declaredLabel(file), ' 的纵横比与原始照片不一致：拒绝使用（会改变构图）'),
      { mask: msg(String(mw), 'x', String(mh)), photo: msg(String(photoW), 'x', String(photoH)) });
  }

  // ---- 7) 照片工作像素与最近邻缩放（与 decodeRGBA 的 w×h 对齐） ---------------------------
  // 放在所有掩膜校验之后：标注反复返工时，坏掩膜不该先付一次整幅照片解码的代价。
  let rgba;
  try {
    const decoded = await sharp(photoBytes).resize(w, h, { fit: 'fill' }).ensureAlpha().raw()
      .toBuffer({ resolveWithObject: true });
    rgba = decoded.data;
  } catch {
    fail('photo-decode-failed', '当前照片无法解出 RGBA 工作像素（工作掩膜必须与工作照片同网格）');
  }
  const xs = new Int32Array(w);
  const ys = new Int32Array(h);
  for (let x = 0; x < w; x++) xs[x] = Math.min(mw - 1, Math.floor(((x + 0.5) * mw) / w));
  for (let y = 0; y < h; y++) ys[y] = Math.min(mh - 1, Math.floor(((y + 0.5) * mh) / h));
  const mask = new Uint8Array(w * h);
  let count = 0;
  for (let y = 0; y < h; y++) {
    const row = ys[y] * mw;
    const out = y * w;
    for (let x = 0; x < w; x++) {
      if (source[row + xs[x]]) { mask[out + x] = 1; count++; }
    }
  }
  // 缩放后前景被采样掉 / 铺满整幅，说明这份掩膜在当前工作网格上不携带信息，同样拒绝。
  if (count === 0) {
    fail('empty-mask', msg('外部掩膜 ', declaredLabel(file), ' 缩放到 ', String(w), 'x', String(h), ' 后没有前景像素'));
  }
  if (count === w * h) {
    fail('full-frame-mask', msg('外部掩膜 ', declaredLabel(file), ' 缩放到 ', String(w), 'x', String(h), ' 后铺满整幅'));
  }

  const reviewed = ref.reviewed === true;
  return {
    mask,
    rgba,
    w,
    h,
    bgRatio: 1 - count / (w * h),
    maskPath: EXTERNAL_MASK_PATH,
    // 只有调用方显式声明 reviewed === true 才解除降权；声明不等于独立真值证明，见文件头说明。
    degraded: !reviewed,
    // 外部掩膜没有可独立计算的置信度，恒为 null（绝不伪造 1）。
    maskConfidence: null,
    externalMask: {
      sha256: maskSha,
      photoSha256: photoSha,
      bytes: maskBytes.length,
      method: typeof ref.method === 'string' ? ref.method : null,
      reviewed,
    },
  };
}

export default loadExternalPhotoMask;
