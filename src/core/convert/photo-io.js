/**
 * @fileoverview 照片目录 / 照片文件的 fail-closed 读取边界（`diagnoseConversion` / `analyzeModelLayers` 共用）。
 *
 * 为什么需要它（Phase 4 P1-3 审计结论）：`photo-convert.js` 原先直接写
 * `const dir = path.resolve(photoDir)` 与 `path.join(dir, p.file)`，于是
 *   · `photoDir` 为 `null` / 非字符串 → `path.resolve` 抛 `TypeError`，整条诊断链崩在入口；
 *   · `p.file = '../../package.json'` → 越出照片目录被原样读入，再在图像解码处抛
 *     未捕获的 `Input buffer contains unsupported image format`。
 * 两者都是「输入不合法却以未捕获异常结束」，调用方拿不到任何结构化信息。
 *
 * 本模块把照片输入边界收成一组 fail-closed 原语（返回结构化结果，绝不抛未捕获异常）：
 *   1. `normalizePhotoDir`：把 `photoDir` 归一成 `{ ok, dir, realDir }`，类型非法时 `ok:false` 并给具名 code；
 *   2. `resolveSafePhotoPath`：目录边界判断（词法 `path.relative` + 存在时 `realpath` 复检），
 *      越界路径**不做任何 fs 调用**就直接拒绝——「不读取越界文件」是硬要求，不是「读了但丢弃」；
 *   3. `readPhotoBufferSafe`：边界内的安全读盘，缺失/不可读返回 code 而不是抛错；
 *   4. `extractMaskWithRescue`：把「抽掩膜 + 白底救援 + 低对比度救援」这段与掩膜缓存口径强耦合的代码
 *      收拢成一处，并把**解码失败**转成具名 warning。外部实拍掩膜的绑定失败（哈希/几何不符）属于
 *      安全判定，必须原样上抛，不能被降级成一条 warning 悄悄绕过；
 *   5. `readPhotoMask`：上面四步的合成入口（`diagnoseConversion` / `analyzeModelLayers` 各调一次，
 *      调用方只需判 `ok` 与收 `warning`，不会漏判某一类失败）；
 *   6. `isPhotoPathSafe`：**不读盘**的纯边界判断，给「会自行再读一遍 file」的下游
 *      （`calibratePoses` 机位扫描、`reconstructFromL4Layers` 层图解码）当准入闸；
 *   7. `toPhotoWarning`：补上 `photoId` / `file` 的统一 warning 形状。
 *
 * 兼容性纪律：本模块对**合法** `photoDir` 与**合法**照片的行为与旧实现逐位相同
 * （同一 `extractPhotoMaskCached` 调用参数与顺序、同一 320 高度、同一 rescue 条件），
 * 缺失文件仍按旧口径静默跳过，不新增 warning。
 *
 * ── 低对比度 / 白底白件救援（Phase 15 包 B，显式 opt-in）─────────────────────────
 * `lowContrastRescue` 默认 `false`。只有调用方显式打开时，才在**既有掩膜流程出完之后**追加
 * 一次 `rescueLowContrastMask`（`convert/low-contrast-mask.js`）：
 *   · 默认 `false` → 该模块的 import 到不了调用点，掩膜与旧实现**逐像素相同**；
 *   · 门禁/护栏全部在 `rescueLowContrastMask` 内部（亮背景 + 外带均匀 + 背景噪声 + 前景占比上下限），
 *     拒收时原样沿用既有掩膜并只把原因写进 `rescueStats.lowContrast`，**不改任何既有字段语义**；
 *   · 采纳时把 `mask` 换成增强掩膜并重算 `bgRatio` / `fgComponents` / `fragmentation` /
 *     `maskMainRatio` / `degraded`，`maskPath` 标成 `low-contrast-rescue`（可追溯），
 *     掩膜摘要（`maskDigest.options.lowContrastRescue`）也跟着记录，报告能区分两条路径。
 * 为什么必须 opt-in 而不能改默认：`src/core/diff/mask-extract.js` 与 `60239` 的
 * `reachColor >= 7 / partColorMax >= 0.143` 都被冻结，默认口径的任何改动都会打破既有门禁。
 */

import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask, extractPhotoMaskCached } from '../diff.js';
import { rescueLowContrastMask } from './low-contrast-mask.js';

/** 具名 code 常量：warning 与结构化跳过原因共用一份，避免字符串在各处手写漂移。 */
export const PHOTO_IO_CODES = Object.freeze({
  dirInvalid: 'photo-dir-invalid',
  fileInvalid: 'photo-file-invalid',
  outOfBounds: 'photo-path-out-of-bounds',
  missing: 'photo-missing',
  decodeFailed: 'photo-decode-failed',
});

const codeOf = (photoDir) => (photoDir === null ? 'null' : photoDir === undefined ? 'undefined' : typeof photoDir);

/**
 * 归一化照片目录。只做**类型**判定（`null` / `undefined` / 非字符串 / 空串 → 非法），
 * 不要求目录真实存在：历史上「目录不存在」等价于「每张照片都缺失」，逐张静默跳过，
 * 这里保持同一口径（否则会给既有调用方平白新增一条 warning）。
 */
export function normalizePhotoDir(photoDir) {
  if (typeof photoDir !== 'string' || !photoDir.trim()) {
    return {
      ok: false,
      dir: null,
      realDir: null,
      code: PHOTO_IO_CODES.dirInvalid,
      warning: {
        code: PHOTO_IO_CODES.dirInvalid,
        msg: `photoDir 必须是照片目录字符串（收到 ${codeOf(photoDir)}${typeof photoDir === 'string' ? '：空串' : ''}），已跳过全部读盘步骤`,
      },
    };
  }
  let dir;
  try {
    dir = path.resolve(photoDir);
  } catch (e) {
    return {
      ok: false, dir: null, realDir: null, code: PHOTO_IO_CODES.dirInvalid,
      warning: { code: PHOTO_IO_CODES.dirInvalid, msg: `photoDir 无法解析为绝对路径：${e?.message || e}` },
    };
  }
  // realpath 只用于越界复检的「真身」比对；目录不存在或不可解析时留 null，退回纯词法判断。
  let realDir = null;
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) realDir = fs.realpathSync(dir);
  } catch { realDir = null; }
  return { ok: true, dir, realDir, code: null, warning: null };
}

/** 目标是否落在基准目录之内（含目录自身）。`path.relative` 的 `..` / 绝对路径即越界。 */
function isWithin(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 解析照片文件路径并做目录边界判断。越界时**不触碰文件系统**（不 existsSync、不 readFile），
 * 只返回 `{ ok:false, code:'photo-path-out-of-bounds' }`。
 *
 * 边界判定分两层：先词法（`path.resolve` + `path.relative`），若文件存在再用 `realpath`
 * 比对真身——这样 `photos/link -> /etc` 之类的符号链接也无法把读取带出照片目录。
 */
export function resolveSafePhotoPath(dirInfo, file) {
  const base = dirInfo && dirInfo.ok ? dirInfo : null;
  if (!base) {
    return {
      ok: false, path: null, code: PHOTO_IO_CODES.dirInvalid,
      warning: { code: PHOTO_IO_CODES.dirInvalid, msg: 'photoDir 无效，拒绝解析照片路径' },
    };
  }
  if (typeof file !== 'string' || !file.trim()) {
    return {
      ok: false, path: null, code: PHOTO_IO_CODES.fileInvalid,
      warning: { code: PHOTO_IO_CODES.fileInvalid, msg: `照片 file 必须是相对照片目录的字符串（收到 ${codeOf(file)}）` },
    };
  }
  let abs;
  try {
    // 绝对路径原样保留（`path.resolve(dir, '/abs')` 即 '/abs'），随后统一走边界判断。
    abs = path.resolve(base.dir, file);
  } catch (e) {
    return {
      ok: false, path: null, code: PHOTO_IO_CODES.fileInvalid,
      warning: { code: PHOTO_IO_CODES.fileInvalid, msg: `照片路径无法解析：${e?.message || e}` },
    };
  }
  if (!isWithin(base.dir, abs)) {
    return {
      ok: false, path: abs, code: PHOTO_IO_CODES.outOfBounds,
      warning: { code: PHOTO_IO_CODES.outOfBounds, msg: `照片路径越出照片目录，已拒绝读取：${file}` },
    };
  }
  if (base.realDir) {
    let realAbs = null;
    try { if (fs.existsSync(abs)) realAbs = fs.realpathSync(abs); } catch { realAbs = null; }
    if (realAbs && !isWithin(base.realDir, realAbs)) {
      return {
        ok: false, path: abs, code: PHOTO_IO_CODES.outOfBounds,
        warning: { code: PHOTO_IO_CODES.outOfBounds, msg: `照片路径经符号链接解析后越出照片目录，已拒绝读取：${file}` },
      };
    }
  }
  return { ok: true, path: abs, code: null, warning: null };
}

/**
 * 边界内的安全读盘。缺失 / 不可读返回 `{ ok:false, code:'photo-missing' }`（不抛错）。
 * 缺失沿用历史口径：调用方静默跳过，不新增 warning。
 */
export function readPhotoBufferSafe(dirInfo, file) {
  const resolved = resolveSafePhotoPath(dirInfo, file);
  if (!resolved.ok) return resolved;
  try {
    if (!fs.existsSync(resolved.path)) return { ok: false, path: resolved.path, code: PHOTO_IO_CODES.missing, warning: null };
    return { ok: true, path: resolved.path, buf: fs.readFileSync(resolved.path), code: null, warning: null };
  } catch (e) {
    return {
      ok: false, path: resolved.path, code: PHOTO_IO_CODES.missing,
      warning: { code: PHOTO_IO_CODES.missing, msg: `照片文件不可读：${e?.message || e}` },
    };
  }
}

/**
 * 抽照片掩膜（含白底/对称救援），把解码异常转成 `{ ok:false, code:'photo-decode-failed' }`。
 *
 * `autoRescue` 由调用方按「用户没有显式声明 whiteRescue」决定，与旧实现的条件完全一致：
 * 主掩膜 degraded 且未被显式钉死时，才用 `whiteRescue + symmetricRescue` 重抽一次，
 * 救援结果未降级才采纳。两次调用的参数与顺序逐字保持，掩膜缓存键因此不变。
 *
 * `ExternalPhotoMaskError` 一律原样上抛：掩膜与照片的哈希/几何绑定失败是安全判定，
 * 降级成 warning 会让「照片换了却沿用旧掩膜」这种污染悄悄通过。
 *
 * `cached` 默认 `true`（走 `extractPhotoMaskCached` 的内容哈希缓存）；`analyzeModelLayers`
 * 历史上用的是不缓存的 `extractPhotoMask`，传 `false` 保持它那条路径逐位不变。
 *
 * `lowContrastRescue` 默认 `false`：为 `true` 时，在既有掩膜（含白底/对称救援与 autoRescue
 * 的重抽）**全部出完之后**，再调用一次 `rescueLowContrastMask` 做白底白件的选择性扩增。
 * 采纳与否都在 `rescueLowContrastMask` 内部判定，这里只负责「采纳后组装新 info 对象」——
 * **绝不在原对象上原地改写**：`extractPhotoMaskCached` 命中时返回的是缓存持有的同一份对象，
 * 原地改掩膜会污染后续走默认路径的调用方（同一张照片在不同选项下互相污染）。
 */
export async function extractMaskWithRescue(fileBuf, {
  subject = null,
  foregroundMask = null,
  dir = null,
  height = 320,
  elevation = null,
  whiteRescue = false,
  symmetricRescue = false,
  autoRescue = false,
  cached = true,
  lowContrastRescue = false,
} = {}) {
  const base = { subject, foregroundMask, dir, height, elevation, whiteRescue, symmetricRescue };
  const extract = cached ? extractPhotoMaskCached : extractPhotoMask;
  try {
    let info = await extract(fileBuf, base);
    if (info.degraded && autoRescue) {
      const rescued = await extract(fileBuf, { ...base, whiteRescue: true, symmetricRescue: true });
      if (!rescued.degraded) info = rescued;
    }
    if (lowContrastRescue) info = applyLowContrastRescue(info);
    return { ok: true, info, code: null, warning: null };
  } catch (e) {
    if (e?.name === 'ExternalPhotoMaskError') throw e;
    // 记下错误类型：`photo-decode-failed` 的主要来源是 sharp 的「不支持的图像格式」，
    // 但这里刻意不按错误文案收窄——漏掉一种解码异常就等于又回到「未捕获异常逃逸」。
    // 带上 `errorName` 让真正的代码缺陷（TypeError 之类）在 warning 里一眼可辨。
    return {
      ok: false, info: null, code: PHOTO_IO_CODES.decodeFailed,
      warning: {
        code: PHOTO_IO_CODES.decodeFailed,
        errorName: typeof e?.name === 'string' ? e.name : null,
        msg: `照片无法作为图片解码，已跳过：${e?.message || e}`,
      },
    };
  }
}

/**
 * 在 `extractPhotoMask` 的返回值上叠加低对比度救援（opt-in 支路，单独成函数便于测试与阅读）。
 *
 * 输入必须是**未被其它调用方共享**的 info（缓存命中时它由缓存持有，因此这里一律返回新对象）。
 * 拒收时把原因写进 `rescueStats.lowContrast` 并原样返回 info（**不新增 warning、不改降级口径**：
 * 用户显式要求增强却没增强成功属于诊断信息，不是输入错误）。
 */
function applyLowContrastRescue(info) {
  if (!info || !info.mask || !info.w || !info.h) return info;
  const rescued = rescueLowContrastMask({
    rgba: info.rgba ?? null, w: info.w, h: info.h, baseMask: info.mask,
  });
  const prevRescueStats = info.rescueStats && typeof info.rescueStats === 'object' ? info.rescueStats : null;
  if (!rescued.accepted) {
    return {
      ...info,
      rescueStats: { ...(prevRescueStats || {}), lowContrast: rescued.stats },
    };
  }
  const digest = info.maskDigest
    ? {
      ...info.maskDigest,
      fgCount: rescued.stats.newFg,
      fgRatio: rescued.stats.fgRatio,
      maskPath: 'low-contrast-rescue',
      degraded: !!info.degraded,
      options: { ...(info.maskDigest.options || {}), lowContrastRescue: true },
    }
    : null;
  return {
    ...info,
    mask: rescued.mask,
    bgRatio: rescued.bgRatio,
    maskPath: 'low-contrast-rescue',
    fgComponents: rescued.components,
    fragmentation: rescued.fragmentation,
    maskMainRatio: rescued.components.main,
    // 主块占比若因增强而变好，就不该继续挂着「碎片化」的降级标签；变坏时保持原判（只升不降）。
    degraded: info.degraded && rescued.fragmentation.main < (info.fragmentation?.main ?? 0),
    rescueStats: { ...(prevRescueStats || {}), lowContrast: rescued.stats },
    ...(digest ? { maskDigest: digest } : {}),
  };
}

/**
 * 这张照片的路径是否在边界内（**不判断存在性与可解码性**，也不读文件内容）。
 *
 * 用途：`diagnoseConversion` 里还有两处会**自行再读一遍** `p.file` 的子诊断
 * （`calibratePoses` 的机位扫描、`reconstructFromL4Layers` 的层图解码）。
 * 只把本函数的入口收成 fail-closed 并不够——越界路径必须在这两处之前就被筛掉，
 * 否则「本函数不读」只是把越界读取推迟到了下一层。内联像素 / 层网格（不需要读盘）直接放行。
 */
export function isPhotoPathSafe(dirInfo, photo) {
  if (!dirInfo || !dirInfo.ok) return false;
  if (photo?.grid || (photo?.rgba && photo?.width && photo?.height)) return true;
  return resolveSafePhotoPath(dirInfo, photo?.file).ok;
}

/** 把 photo-io 的结构化失败结果转成统一形状的 warning（补上 photoId / file 便于定位）。 */
export function toPhotoWarning(result, photo) {
  if (!result || !result.warning) return null;
  return {
    ...result.warning,
    photoId: typeof photo?.id === 'string' ? photo.id : null,
    file: typeof photo?.file === 'string' ? photo.file : null,
  };
}

/**
 * 「读照片 + 抽掩膜」一步到位（`diagnoseConversion` / `analyzeModelLayers` 共用）。
 *
 * 失败一律返回 `{ ok:false, warning }`：目录非法、路径越界、文件缺失、解码失败都走这条，
 * 调用方只需 `if (!r.ok) { if (r.warning) warnings.push(...); continue; }`，
 * 不会因为漏判某一类而让未捕获异常逃逸。成功时返回 `{ ok:true, buf, info }`。
 *
 * `height` / `cached` / `autoRescue` / `lowContrastRescue` 四个口径由调用方显式给出，保证两条调用路径各自的
 * 历史行为（diagnose 走 320 + 缓存 + 救援；analyzeModelLayers 走 320 + 不缓存 + 救援），
 * 且 `lowContrastRescue` 默认 `false` 时下游 `extractMaskWithRescue` 走的仍是旧口径。
 */
export async function readPhotoMask(dirInfo, photo, {
  dir = null, height = 320, elevation = null,
  whiteRescue = false, symmetricRescue = false, autoRescue = false, cached = true,
  lowContrastRescue = false,
} = {}) {
  const read = readPhotoBufferSafe(dirInfo, photo?.file);
  if (!read.ok) return { ok: false, buf: null, info: null, code: read.code, warning: toPhotoWarning(read, photo) };
  const masked = await extractMaskWithRescue(read.buf, {
    subject: photo?.subject, foregroundMask: photo?.foregroundMask ?? null, dir,
    height, elevation, whiteRescue, symmetricRescue, autoRescue, cached, lowContrastRescue,
  });
  if (!masked.ok) return { ok: false, buf: null, info: null, code: masked.code, warning: toPhotoWarning(masked, photo) };
  return { ok: true, buf: read.buf, info: masked.info, code: null, warning: null };
}
