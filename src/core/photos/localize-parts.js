/**
 * @fileoverview 把照片清单里的整机视角准备成 Frame，串接视角登记、可见零件观察、跨视角融合得出零件位置假设。
 *
 * 输入纪律：只读原始照片字节；--dir 与 --mask-dir 做词法 + realpath 双重 containment；
 * 清单声明 sha256 时逐字节核验；同一 sha256 只出现一次；局部/说明书/非正常装配状态一律跳过。
 * 输出纪律：报告里没有 Uint8Array / Int32Array / Buffer，也没有本机路径；不写回任何文件。
 *
 * 三个定位组件通过动态 import 加载，避免影响无关 CLI 命令。options.pipeline 仅用于单元测试注入
 * 同签名实现，生产路径（CLI）不传，不会引入替身依赖。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask, loadSharp } from '../diff/mask-extract.js';
import { EXTERNAL_MASK_PATH, ExternalPhotoMaskError } from '../external-photo-mask.js';

export const LOCALIZE_PARTS_FORMAT = 'brickkit-part-locations/1';
export const FRAME_LONG_EDGE = 224;
export const FRAME_MIN_EDGE = 32;
export const FRAME_MAX_EDGE = 256;
export const LOCALIZE_BUDGETS = Object.freeze({
  manifestPhotos: 64,
  frames: 32,
  photoBytes: 64 * 1024 * 1024,
  totalBytes: 512 * 1024 * 1024,
  maskBytes: 32 * 1024 * 1024,
  sourcePixels: 100_000_000,
});

const WHOLE_KINDS = new Set(['exterior', 'top', 'bottom']);
const NORMAL_STATES = new Set(['', 'closed', 'assembled', 'normal', 'normal-assembled']);
const HEX64 = /^[0-9a-f]{64}$/;
const OBSERVED_HEX = /^#[0-9a-fA-F]{6}$/;
const MODULES = Object.freeze({
  registerViews: 'register-views.js',
  locateVisibleParts: 'locate-visible.js',
  fusePartLocations: 'fuse-locations.js',
});
const DROP_KEYS = new Set(['owners', 'ids', 'rgba', 'mask', 'file', 'path', 'dir', 'maskDir', 'photoFile']);
// 这些跳过项代表声明本身不可信；保留逐条 skipped 原因，同时只允许一条汇总 error，避免重复计数。
const SEVERE_SKIP_CODES = new Set([
  'invalid-photo-entry', 'invalid-azimuth', 'invalid-elevation', 'invalid-roll',
  'invalid-declared-size', 'declared-size-mismatch', 'aspect-too-extreme',
  'invalid-declared-sha256', 'photo-hash-mismatch', 'photo-decode-failed',
  'photo-missing-file', 'photo-path-escape', 'photo-not-file', 'photo-read-failed', 'photo-budget',
  'frame-grid-invalid', 'frame-mask-invalid', 'frame-mask-empty', 'mask-degraded',
]);
const isSevereSkip = (code) => SEVERE_SKIP_CODES.has(code)
  || code.startsWith('mask-') || code.startsWith('photo-path-escape');

const LIMITATIONS = Object.freeze([
  '匹配位置只是投影假设，不是零件身份确认；identityAccepted 恒为 false。',
  '局部、说明书、拆开/挪动状态照片不作为整机视角；同一 sha256 的重复快照不算独立视角。',
  '颜色只记录观察一致性，不据此推断三维几何或零件身份。',
  '遮挡零件不会被推断位置；跨视角结论需要独立方位证据，不用连接关系代替佐证。',
  '不上传任何照片或模型数据，不写回模型、照片清单或目录，不改变 diff / validate 结论。',
  `输入预算：最多 ${64} 条清单条目、${32} 帧、单图 ${64} MiB、累计 ${512} MiB；工作帧长边 ${FRAME_LONG_EDGE}px（${FRAME_MIN_EDGE}..${FRAME_MAX_EDGE}px）。`,
]);

class InputError extends Error {
  constructor(code, msg) {
    super(msg);
    this.name = 'InputError';
    this.code = code;
  }
}

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const numOrNull = (v) => (isFiniteNumber(v) ? v : null);
const intOrNull = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const cleanStrings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
const BUDGET_PHOTOS = LOCALIZE_BUDGETS.manifestPhotos;
const FRAME_BUDGET = LOCALIZE_BUDGETS.frames;
const PHOTO_BYTES = LOCALIZE_BUDGETS.photoBytes;
const TOTAL_BYTES = LOCALIZE_BUDGETS.totalBytes;
const MASK_BYTES = LOCALIZE_BUDGETS.maskBytes;
const SOURCE_PIXELS = LOCALIZE_BUDGETS.sourcePixels;

function isAbsoluteDeclared(raw) {
  return path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\');
}

function hashInfo(raw) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    return { present: false, valid: false, value: null };
  }
  if (typeof raw !== 'string') return { present: true, valid: false, value: String(raw) };
  const v = raw.trim();
  if (!HEX64.test(v)) return { present: true, valid: false, value: v };
  return { present: true, valid: true, value: v.toLowerCase() };
}

function prepareRoot(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new InputError('invalid-dir', `缺少有效的 ${label}`);
  const abs = path.resolve(value);
  let st;
  try { st = fs.statSync(abs); } catch { throw new InputError('invalid-dir', `${label} 不存在或不可读`); }
  if (!st.isDirectory()) throw new InputError('invalid-dir', `${label} 不是目录`);
  let real;
  try { real = fs.realpathSync(abs); } catch { throw new InputError('invalid-dir', `${label} 无法解析为真实目录`); }
  return { abs, real };
}

function pushIssue(list, code, msg, photoId, partId) {
  const issue = { code, msg };
  if (photoId) issue.photoId = photoId;
  if (partId) issue.partId = partId;
  list.push(issue);
}

/**
 * 在批准根目录内解析声明路径；不返回任何路径给调用方报告。
 * 词法与 realpath 都必须在同一个根内，且拒绝 '..' 段与绝对路径逃逸。
 */
function resolveDeclaredFile(declared, roots, { allowAbsolute, photoId, ctx, codePrefix }) {
  if (typeof declared !== 'string' || !declared.trim()) {
    pushIssue(ctx.skipped, `${codePrefix}-missing-file`, '照片声明缺少有效的文件名', photoId);
    return null;
  }
  const raw = declared.trim();
  if (raw.includes('\0')) {
    pushIssue(ctx.skipped, `${codePrefix}-path-escape`, '照片文件名包含非法字符', photoId);
    return null;
  }
  const normalized = raw.split('\\').join('/');
  if (normalized.split('/').includes('..')) {
    pushIssue(ctx.skipped, `${codePrefix}-path-escape`, '照片文件名包含越界目录段', photoId);
    return null;
  }
  const absolute = allowAbsolute && isAbsoluteDeclared(raw);
  if (isAbsoluteDeclared(raw) && !absolute) {
    pushIssue(ctx.skipped, `${codePrefix}-path-escape`, '照片路径必须是 --dir 内的相对路径', photoId);
    return null;
  }
  const candidates = absolute ? roots : roots.map((r) => ({ abs: r.abs, real: r.real, raw }));
  for (const root of candidates) {
    const candidate = absolute ? path.resolve(raw) : path.resolve(root.abs, raw);
    if (!isInside(root.abs, candidate)) continue;
    let real;
    try { real = fs.realpathSync(candidate); } catch {
      if (absolute) continue;
      pushIssue(ctx.skipped, `${codePrefix}-missing-file`, '找不到照片或掩膜文件', photoId);
      return null;
    }
    if (!isInside(root.real, real)) {
      pushIssue(ctx.skipped, `${codePrefix}-path-escape`, '照片或掩膜经符号链接逃出批准目录', photoId);
      return null;
    }
    let st;
    try { st = fs.statSync(real); } catch {
      pushIssue(ctx.skipped, `${codePrefix}-missing-file`, '无法读取照片或掩膜文件状态', photoId);
      return null;
    }
    if (!st.isFile()) {
      pushIssue(ctx.skipped, `${codePrefix}-not-file`, '照片或掩膜路径不是普通文件', photoId);
      return null;
    }
    return { real, size: st.size };
  }
  pushIssue(ctx.skipped, `${codePrefix}-path-escape`, '照片或掩膜路径不在批准根目录内', photoId);
  return null;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep)
    && !rel.startsWith('../') && !rel.startsWith('..\\') && !path.isAbsolute(rel);
}

function readBounded(location, maxBytes, ctx, photoId, codePrefix) {
  if (location.size > maxBytes) {
    pushIssue(ctx.skipped, `${codePrefix}-budget`, '文件超过输入体积预算', photoId);
    return null;
  }
  let buf;
  try { buf = fs.readFileSync(location.real); } catch {
    pushIssue(ctx.skipped, `${codePrefix}-read-failed`, '文件读取失败', photoId);
    return null;
  }
  if (buf.length > maxBytes) {
    pushIssue(ctx.skipped, `${codePrefix}-budget`, '文件超过输入体积预算', photoId);
    return null;
  }
  return buf;
}

function resolvePose(photo, photoId, ctx) {
  const azRaw = photo.azimuth ?? photo.az ?? null;
  const elRaw = photo.elevation ?? photo.el ?? null;
  const rollRaw = photo.roll ?? null;
  if (!isFiniteNumber(azRaw)) {
    pushIssue(ctx.skipped, 'invalid-azimuth', '缺少合法的方位角 az，不能假定为 0', photoId);
    return null;
  }
  if (!isFiniteNumber(elRaw) || elRaw < -90 || elRaw > 90) {
    pushIssue(ctx.skipped, 'invalid-elevation', '俯仰角 el 必须是 -90..90 的数值', photoId);
    return null;
  }
  let roll = 0;
  let rollLocked = false;
  if (rollRaw !== null && rollRaw !== undefined) {
    if (!isFiniteNumber(rollRaw)) {
      pushIssue(ctx.skipped, 'invalid-roll', '声明的滚转 roll 必须是数值', photoId);
      return null;
    }
    roll = rollRaw;
    rollLocked = true;
  }
  return { az: azRaw, el: elRaw, roll, rollLocked };
}

function checkDeclaredSize(photo, meta, photoId, ctx) {
  const wRaw = photo.width;
  const hRaw = photo.height;
  if (wRaw === undefined || hRaw === undefined || wRaw === null || hRaw === null) {
    pushIssue(ctx.warnings, 'declared-size-missing', '清单未声明原图宽高，已按实际图像尺寸处理', photoId);
    return true;
  }
  if (!Number.isInteger(wRaw) || !Number.isInteger(hRaw) || wRaw <= 0 || hRaw <= 0) {
    pushIssue(ctx.skipped, 'invalid-declared-size', '清单声明的原图宽高不是正整数', photoId);
    return false;
  }
  const declaredRatio = wRaw / hRaw;
  const actualRatio = meta.width / meta.height;
  if (!(Math.abs(declaredRatio - actualRatio) <= Math.max(0.02, actualRatio * 0.02))) {
    pushIssue(ctx.skipped, 'declared-size-mismatch', '清单宽高比与原图不一致', photoId);
    return false;
  }
  return true;
}

function frameSize(meta) {
  let w, h;
  if (meta.width >= meta.height) {
    w = FRAME_LONG_EDGE;
    h = Math.max(1, Math.round((meta.height / meta.width) * FRAME_LONG_EDGE));
  } else {
    h = FRAME_LONG_EDGE;
    w = Math.max(1, Math.round((meta.width / meta.height) * FRAME_LONG_EDGE));
  }
  if (w < FRAME_MIN_EDGE || h < FRAME_MIN_EDGE || w > FRAME_MAX_EDGE || h > FRAME_MAX_EDGE) return null;
  return { w, h };
}

function maskRefForExtract(foregroundMask, resolved, buf, sha) {
  return {
    ...foregroundMask,
    file: resolved.real,
    sha256: foregroundMask.sha256.trim().toLowerCase(),
    photoSha256: foregroundMask.photoSha256.trim().toLowerCase(),
    reviewed: foregroundMask.reviewed === true,
    // 这里只保留绑定字段；method 存在则透传，不存在不伪造。
  };
}

function externalMaskErrorInfo(err) {
  const known = new Set([
    'invalid-ref', 'invalid-photo-buf', 'invalid-dir', 'missing-photo-sha256', 'missing-mask-sha256',
    'invalid-sha256', 'photo-decode-failed', 'photo-hash-mismatch', 'mask-read-failed',
    'mask-hash-mismatch', 'mask-not-png', 'mask-decode-failed', 'mask-not-opaque', 'mask-not-binary',
    'empty-mask', 'full-frame-mask', 'mask-aspect-mismatch',
  ]);
  if (err instanceof ExternalPhotoMaskError && known.has(err.code)) return err.code;
  return 'mask-rejected';
}

async function prepareFrames(model, photoSet, catalog, options, ctx) {
  const dirRoot = prepareRoot(options.dir, '--dir');
  const maskRoots = options.maskDir ? [prepareRoot(options.maskDir, '--mask-dir'), dirRoot] : [dirRoot];
  const photos = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  ctx.stats.manifestPhotos = photos.length;
  const frames = [];
  const seen = new Set();
  let sharp = null;
  let sharpLoaded = false;
  let budgetStop = false;

  for (let i = 0; i < photos.length; i += 1) {
    const photo = photos[i];
    const photoId = textId(photo?.id) || `photo#${i + 1}`;
    if (!isObject(photo)) {
      pushIssue(ctx.skipped, 'invalid-photo-entry', '照片清单条目不是对象', photoId);
      continue;
    }
    if (photos.length > BUDGET_PHOTOS && i >= BUDGET_PHOTOS) {
      pushIssue(ctx.skipped, 'budget-exceeded', '照片条目超过输入预算', photoId);
      continue;
    }
    if (frames.length >= FRAME_BUDGET) {
      if (!budgetStop) {
        pushIssue(ctx.warnings, 'frame-budget', '可用帧已达到预算上限，后续照片不再准备', null);
        budgetStop = true;
      }
      pushIssue(ctx.skipped, 'budget-exceeded', '可用帧数量超过输入预算', photoId);
      continue;
    }

    const kind = typeof photo.kind === 'string' ? photo.kind.trim().toLowerCase() : '';
    if (!WHOLE_KINDS.has(kind)) {
      pushIssue(ctx.skipped, 'unsupported-kind', '仅使用 exterior/top/bottom 整机视角；局部、说明书类照片不作为整机视角', photoId);
      continue;
    }
    const state = photo.state === undefined || photo.state === null ? '' : String(photo.state).trim().toLowerCase();
    if (state && !NORMAL_STATES.has(state)) {
      pushIssue(ctx.skipped, 'non-assembled-state', '照片不是正常装配整机状态（open/displaced 等状态已排除）', photoId);
      continue;
    }
    const pose = resolvePose(photo, photoId, ctx);
    if (!pose) continue;

    const located = resolveDeclaredFile(photo.file, [dirRoot], {
      allowAbsolute: false, photoId, ctx, codePrefix: 'photo',
    });
    if (!located) continue;
    const photoBuf = readBounded(located, PHOTO_BYTES, ctx, photoId, 'photo');
    if (!photoBuf) continue;
    const sha = sha256Hex(photoBuf);
    const declared = hashInfo(photo.sha256);
    if (declared.present && !declared.valid) {
      pushIssue(ctx.skipped, 'invalid-declared-sha256', '清单声明的照片 sha256 不是 64 位十六进制', photoId);
      continue;
    }
    if (declared.present && declared.value !== sha) {
      pushIssue(ctx.skipped, 'photo-hash-mismatch', '原图字节 SHA-256 与清单声明不符', photoId);
      continue;
    }
    if (!declared.present) {
      pushIssue(ctx.warnings, 'declared-sha256-missing', '清单未声明照片 sha256，已按实际字节计算并用于去重', photoId);
    }
    if (seen.has(sha)) {
      pushIssue(ctx.skipped, 'duplicate-sha256', '同一照片字节已作为另一视角使用，不作为独立视角', photoId);
      continue;
    }
    if (ctx.bytesRead + photoBuf.length > TOTAL_BYTES) {
      pushIssue(ctx.skipped, 'budget-exceeded', '累计读取字节超过输入预算', photoId);
      continue;
    }
    ctx.bytesRead += photoBuf.length;

    if (!sharpLoaded) {
      try {
        sharp = await loadSharp();
      } catch {
        pushIssue(ctx.errors, 'sharp-unavailable', '准备照片帧需要本地 sharp 解码依赖；请在项目环境安装 sharp 后重试（不会上传照片）', photoId);
        return frames;
      }
      sharpLoaded = true;
    }
    let meta;
    try { meta = await sharp(photoBuf).metadata(); } catch {
      pushIssue(ctx.skipped, 'photo-decode-failed', '原图无法解码或缺少尺寸信息', photoId);
      continue;
    }
    if (!(meta.width > 0) || !(meta.height > 0)) {
      pushIssue(ctx.skipped, 'photo-decode-failed', '原图尺寸非法', photoId);
      continue;
    }
    if (meta.width * meta.height > SOURCE_PIXELS) {
      pushIssue(ctx.skipped, 'budget-exceeded', '原图像素数量超过输入预算', photoId);
      continue;
    }
    if (!checkDeclaredSize(photo, meta, photoId, ctx)) continue;
    const size = frameSize(meta);
    if (!size) {
      pushIssue(ctx.skipped, 'aspect-too-extreme', '原图宽高比无法在 32..256px 工作尺寸内等比表示', photoId);
      continue;
    }

    let foregroundMask = null;
    if (photo.foregroundMask !== undefined && photo.foregroundMask !== null && photo.foregroundMask !== false) {
      const ref = photo.foregroundMask;
      if (!isObject(ref)) {
        pushIssue(ctx.skipped, 'mask-declaration-invalid', '外部掩膜声明必须是对象', photoId);
        continue;
      }
      const maskSha = hashInfo(ref.sha256);
      const maskPhotoSha = hashInfo(ref.photoSha256);
      if (!maskSha.present || !maskPhotoSha.present || !maskSha.valid || !maskPhotoSha.valid) {
        pushIssue(ctx.skipped, 'mask-declaration-invalid', '外部掩膜必须同时声明合法的 sha256 与 photoSha256', photoId);
        continue;
      }
      if (ref.reviewed !== true) {
        pushIssue(ctx.skipped, 'mask-unreviewed', '外部掩膜未声明人工核对（reviewed=true），拒绝作为非降级输入', photoId);
        continue;
      }
      const maskLocation = resolveDeclaredFile(ref.file, maskRoots, {
        allowAbsolute: true, photoId, ctx, codePrefix: 'mask',
      });
      if (!maskLocation) continue;
      const maskBytes = readBounded(maskLocation, MASK_BYTES, ctx, photoId, 'mask');
      if (!maskBytes) continue;
      const actualMaskSha = sha256Hex(maskBytes);
      if (actualMaskSha !== maskSha.value || sha !== maskPhotoSha.value) {
        pushIssue(ctx.skipped, 'mask-binding-mismatch', '外部掩膜的双重 sha256 绑定与当前照片/掩膜字节不一致', photoId);
        continue;
      }
      foregroundMask = maskRefForExtract(ref, maskLocation, photoBuf, sha);
    } else {
      pushIssue(ctx.warnings, 'auto-mask', '未声明外部掩膜，使用原图自动分割；降级掩膜会被跳过', photoId);
    }

    let extracted;
    try {
      extracted = await extractPhotoMask(photoBuf, {
        height: size.h,
        subject: photo.subject ?? null,
        foregroundMask,
        dir: null,
        elevation: pose.el,
      });
    } catch (err) {
      const code = externalMaskErrorInfo(err);
      pushIssue(ctx.skipped, `mask-rejected:${code}`, '外部掩膜未通过双重校验或二值 PNG 校验，不使用未验证掩膜', photoId);
      continue;
    }
    if (!extracted || extracted.w !== size.w || extracted.h !== size.h || extracted.degraded) {
      pushIssue(ctx.skipped, 'mask-degraded', '掩膜降级或工作网格与原始宽高比不一致，未生成可用帧', photoId);
      continue;
    }
    const rgba = extracted.rgba;
    const mask = extracted.mask;
    if (!(rgba instanceof Uint8Array) || rgba.length !== size.w * size.h * 4
      || !(mask instanceof Uint8Array) || mask.length !== size.w * size.h) {
      pushIssue(ctx.skipped, 'frame-grid-invalid', '掩膜/像素缓冲尺寸与工作网格不一致', photoId);
      continue;
    }
    let fg = 0;
    for (let j = 0; j < mask.length; j += 1) {
      if (mask[j] !== 0 && mask[j] !== 1) {
        pushIssue(ctx.skipped, 'frame-mask-invalid', '掩膜不是 0/1 二值', photoId);
        fg = -1;
        break;
      }
      if (mask[j]) fg += 1;
    }
    if (fg < 0) continue;
    if (fg === 0 || fg === mask.length) {
      pushIssue(ctx.skipped, 'frame-mask-empty', '掩膜在工作网格上为空或铺满整幅', photoId);
      continue;
    }

    frames.push({
      photoId,
      kind,
      sha256: sha,
      az: pose.az,
      el: pose.el,
      roll: pose.roll,
      rollLocked: pose.rollLocked,
      w: size.w,
      h: size.h,
      rgba: new Uint8Array(rgba),
      mask: new Uint8Array(mask),
      maskSource: text(extracted.maskPath) || (foregroundMask ? EXTERNAL_MASK_PATH : 'auto-mask'),
      degraded: false,
    });
    seen.add(sha);
  }
  ctx.stats.bytesRead = ctx.bytesRead;
  ctx.stats.framesPrepared = frames.length;
  return frames;
}

function textId(v) {
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

async function loadPipeline(options) {
  const injected = options.pipeline;
  const pipeline = {};
  for (const [name, file] of Object.entries(MODULES)) {
    if (injected && typeof injected[name] === 'function') {
      pipeline[name] = injected[name];
      continue;
    }
    try {
      const mod = await import(new URL(`./${file}`, import.meta.url).href);
      if (typeof mod?.[name] !== 'function') throw new Error('missing export');
      pipeline[name] = mod[name];
    } catch {
      const err = new Error(`location component ${name} unavailable`);
      err.code = 'component-unavailable';
      err.module = name;
      throw err;
    }
  }
  return pipeline;
}

function compactView(row, frame, observationCount) {
  const pose = isObject(row?.pose) ? row.pose : {};
  const transform = isObject(row?.transform) ? row.transform : null;
  return {
    photoId: textId(row?.photoId) || frame?.photoId || null,
    sha256: hashInfo(row?.sha256).value || frame?.sha256 || null,
    kind: WHOLE_KINDS.has(row?.kind) ? row.kind : (frame?.kind ?? null),
    w: intOrNull(row?.w) ?? frame?.w ?? null,
    h: intOrNull(row?.h) ?? frame?.h ?? null,
    status: row?.status === 'registered' || row?.status === 'uncertain' ? row.status : 'uncertain',
    reasons: cleanStrings(row?.reasons),
    pose: {
      az: numOrNull(pose.az),
      el: numOrNull(pose.el),
      roll: numOrNull(pose.roll) ?? 0,
    },
    iou: numOrNull(row?.iou),
    initialIoU: numOrNull(row?.initialIoU),
    transform: transform ? {
      scale: numOrNull(transform.scale),
      dx: numOrNull(transform.dx),
      dy: numOrNull(transform.dy),
      roll: numOrNull(transform.roll),
    } : null,
    maskSource: frame?.maskSource ?? null,
    observationCount,
  };
}

const RECT_KEYS = ['rectNorm', 'sampleRectNorm'];
const rectNorm = (value) => {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(isFiniteNumber)) return null;
  return value.map(clamp01);
};

function compactObservation(obs, frame, ctx) {
  const partId = textId(obs?.partId);
  if (!partId) {
    pushIssue(ctx.errors, 'invalid-observation', '可见零件观察缺少 partId', frame.photoId);
    return null;
  }
  const observedSha = hashInfo(obs?.sha256);
  if (!observedSha.valid || observedSha.value !== frame.sha256) {
    pushIssue(ctx.errors, 'observation-sha-mismatch', '观察声明的照片 SHA-256 与所属照片帧不一致，拒绝混入该视角', frame.photoId, partId);
    return null;
  }
  const declaredPhotoId = textId(obs?.photoId);
  if (declaredPhotoId && declaredPhotoId !== frame.photoId) {
    pushIssue(ctx.errors, 'observation-frame-mismatch', '观察声明的 photoId 与所属照片帧不一致，拒绝混入该视角', frame.photoId, partId);
    return null;
  }
  const rect = rectNorm(obs.rectNorm);
  if (!rect || rect[2] <= 0 || rect[3] <= 0) {
    pushIssue(ctx.errors, 'invalid-observation', '观察的 rectNorm 不是有效的归一化矩形', frame.photoId, partId);
    return null;
  }
  const sample = rectNorm(obs.sampleRectNorm);
  const pose = isObject(obs.pose) ? obs.pose : {};
  const verdict = ['consistent', 'mismatch', 'unknown'].includes(obs.colorVerdict) ? obs.colorVerdict : 'unknown';
  const observedHex = OBSERVED_HEX.test(obs.observedHex || '') ? obs.observedHex : null;
  const row = {
    partId,
    photoId: textId(obs.photoId) || frame.photoId,
    sha256: observedSha.value,
    pose: {
      az: numOrNull(pose.az) ?? frame.az,
      el: numOrNull(pose.el) ?? frame.el,
      roll: numOrNull(pose.roll) ?? frame.roll,
    },
    rectNorm: rect,
    sampleRectNorm: sample,
    ownerPixels: intOrNull(obs.ownerPixels) ?? 0,
    samplePixels: intOrNull(obs.samplePixels) ?? 0,
    coverage: isFiniteNumber(obs.coverage) ? clamp01(obs.coverage) : 0,
    colorVerdict: verdict,
    observedHex,
    deltaE: numOrNull(obs.deltaE),
    reasons: cleanStrings(obs.reasons),
    identityAccepted: false,
  };
  return row;
}

function compactActions(actions) {
  if (!Array.isArray(actions)) return [];
  return actions.filter(isObject).map((a) => ({
    code: text(a.code) || 'inspect',
    msg: text(a.msg) || '请复核该零件。',
    ...(textId(a.partId) ? { partId: textId(a.partId) } : {}),
    photoIds: cleanStrings(a.photoIds),
    priority: isFiniteNumber(a.priority) ? a.priority : 0,
  }));
}

/** 递归去掉密集缓冲与本机路径字段；报告永不携带原始像素或绝对路径。 */
const DROP = Symbol('drop');
function stripForReport(value, depth = 0) {
  if (depth > 12) return DROP;
  if (value === undefined) return DROP;
  // 显式 null 是压缩观察的契约字段（sampleRectNorm / observedHex / deltaE），必须保留。
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Uint8Array || value instanceof Int32Array || Buffer.isBuffer(value)) return DROP;
  if (Array.isArray(value)) return value.map((v) => stripForReport(v, depth + 1)).filter((v) => v !== DROP);
  if (!isObject(value)) return DROP;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (DROP_KEYS.has(k)) continue;
    const stripped = stripForReport(v, depth + 1);
    if (stripped !== DROP) out[k] = stripped;
  }
  return out;
}

function registrationDiagnostics(a) {
  const st = isObject(a?.stats) ? a.stats : {};
  return {
    totalFrames: intOrNull(st.totalFrames),
    registered: intOrNull(st.registered),
    uncertain: intOrNull(st.uncertain),
    exteriorFrames: intOrNull(st.exteriorFrames),
    independentExteriorFrames: intOrNull(st.independentExteriorFrames),
    duplicateFrames: intOrNull(st.duplicateFrames),
    commonYawDelta: numOrNull(st.commonYawDelta),
    commonYawApplied: st.commonYawApplied === true ? true : (st.commonYawApplied === false ? false : null),
    commonYawReason: text(st.commonYawReason) || null,
    commonYawGain: numOrNull(st.commonYawGain),
    commonYawAmbiguous: st.commonYawAmbiguous === true ? true : (st.commonYawAmbiguous === false ? false : null),
    commonYawConflict: st.commonYawConflict === true ? true : (st.commonYawConflict === false ? false : null),
    meanIoU: numOrNull(st.meanIoU),
    meanInitialIoU: numOrNull(st.meanInitialIoU),
  };
}

function finish(report) {
  const clean = stripForReport(report);
  return { ...clean, format: LOCALIZE_PARTS_FORMAT };
}

/**
 * 本地零件定位主入口。
 *
 * @param {object} model 模型对象（不修改）
 * @param {object} photoSet 照片清单（不修改）
 * @param {object} catalog 与 CLI --parts-dir 合并后的目录（只读传入）
 * @param {{dir?:string, maskDir?:string, modelSha256?:string, pipeline?:object}} options
 * @returns {Promise<object>} 可直接 JSON.stringify 的紧凑报告
 */
export async function localizeParts(model, photoSet, catalog, options = {}) {
  const errors = [];
  const warnings = [];
  const skipped = [];
  const prepared = [];
  const ctx = {
    errors, warnings, skipped, bytesRead: 0,
    stats: {
      manifestPhotos: 0, framesPrepared: 0, bytesRead: 0,
      registered: 0, uncertain: 0, observations: 0, partsWithObservations: 0,
    },
  };
  const modelSha256 = hashInfo(options.modelSha256).valid
    ? hashInfo(options.modelSha256).value.toLowerCase()
    : sha256Hex(Buffer.from(JSON.stringify(model ?? null)));

  const base = () => ({
    format: LOCALIZE_PARTS_FORMAT,
    modelSha256,
    ok: false,
    errors,
    warnings,
    stats: ctx.stats,
    views: [],
    parts: [],
    actions: [],
    skipped,
    limitations: [...LIMITATIONS],
  });

  let frames;
  try {
    frames = await prepareFrames(model, photoSet, catalog, options, ctx);
  } catch (err) {
    pushIssue(errors, err instanceof InputError ? err.code : 'frame-preparation-failed',
      err instanceof InputError ? err.message : '照片输入准备失败');
    return finish(base());
  }
  for (const f of frames) {
    prepared.push({ photoId: f.photoId, sha256: f.sha256, kind: f.kind, w: f.w, h: f.h, maskSource: f.maskSource });
  }

  const withFrames = (extra) => ({
    ...base(),
    ...(extra || {}),
    ...(prepared.length && !(extra?.views?.length) ? { preparedFrames: prepared } : {}),
  });

  if (skipped.some((s) => isSevereSkip(s.code))) {
    pushIssue(errors, 'input-integrity-failed', '存在照片路径、完整性或掩膜声明校验失败，相关视角已跳过；本次不宣称成功');
  }
  if (errors.length) return finish(withFrames({ stages: { frames: 'failed' } }));
  if (!frames.length) {
    pushIssue(errors, 'no-usable-views', '没有通过路径、完整性、姿态和掩膜校验的整机视角，未生成零件定位结果');
    return finish(withFrames({ stages: { frames: 'empty' } }));
  }

  let pipeline;
  try {
    pipeline = await loadPipeline(options);
  } catch (err) {
    pushIssue(errors, 'fusion-component-unavailable', '视角登记、可见零件观察或跨视角融合组件尚未就绪，本次只完成输入校验与帧准备，未生成定位结果');
    return finish(withFrames({ stages: { frames: 'ready', components: 'pending' }, missingComponent: err.module || null }));
  }

  let a;
  try {
    a = await pipeline.registerViews(model, catalog, frames);
  } catch {
    pushIssue(errors, 'registration-failed', '视角登记组件执行失败');
    return finish(withFrames({ stages: { frames: 'ready', registration: 'failed' } }));
  }
  if (!isObject(a) || !Array.isArray(a.views)) {
    pushIssue(errors, 'registration-invalid', '视角登记组件未返回合法的 views 数组');
    return finish(withFrames({ stages: { frames: 'ready', registration: 'invalid' } }));
  }
  for (const e of Array.isArray(a.errors) ? a.errors : []) {
    if (isObject(e)) pushIssue(errors, text(e.code) || 'registration-error', text(e.msg) || '视角登记组件报告错误', textId(e.photoId), textId(e.partId));
  }
  for (const w of Array.isArray(a.warnings) ? a.warnings : []) {
    if (isObject(w)) pushIssue(warnings, text(w.code) || 'registration-warning', text(w.msg) || '视角登记组件警告', textId(w.photoId), textId(w.partId));
  }
  if (a.ok !== true) {
    pushIssue(errors, a.ok === false ? 'registration-stage-failed' : 'registration-stage-invalid',
      a.ok === false ? '视角登记阶段返回未通过，未生成定位结果' : '视角登记阶段缺少合法的 ok 状态');
  }

  // A 必须为每一个输入帧返回恰好一行：重复行与缺失行都算输入/处理错误，不进入后续阶段。
  const frameIndex = new Map(frames.map((f, index) => [`${f.photoId}\u0000${f.sha256}`, { frame: f, index }]));
  const seenKeys = new Set();
  const viewsByFrame = frames.map(() => null);
  // C 的真实契约：每个输入帧一个对象 {...cleanRegistration, observations:[...]}；uncertain 也必须带空数组。
  const fusionRows = frames.map(() => null);
  const registered = [];
  let rowsWellFormed = true;

  for (const row of a.views) {
    if (!isObject(row)) {
      pushIssue(errors, 'registration-invalid-row', '视角登记组件返回了非法登记行');
      rowsWellFormed = false;
      continue;
    }
    const key = `${textId(row.photoId)}\u0000${hashInfo(row.sha256).value}`;
    const entry = frameIndex.get(key);
    if (!entry) {
      pushIssue(errors, 'registration-unknown-frame', '视角登记组件返回了未知照片帧');
      rowsWellFormed = false;
      continue;
    }
    if (seenKeys.has(key)) {
      pushIssue(errors, 'registration-duplicate-row', '同一照片帧出现多条视角登记行', entry.frame.photoId);
      rowsWellFormed = false;
      continue;
    }
    seenKeys.add(key);
    const { frame, index } = entry;
    if (row.status !== 'registered' && row.status !== 'uncertain') {
      pushIssue(errors, 'registration-invalid-status', '视角登记行状态非法', frame.photoId);
      rowsWellFormed = false;
      continue;
    }
    const cleanRow = {
      photoId: frame.photoId,
      sha256: frame.sha256,
      kind: frame.kind,
      w: intOrNull(row.w) ?? frame.w,
      h: intOrNull(row.h) ?? frame.h,
      status: row.status,
      reasons: cleanStrings(row.reasons),
      pose: {
        az: numOrNull(row.pose?.az) ?? frame.az,
        el: numOrNull(row.pose?.el) ?? frame.el,
        roll: numOrNull(row.pose?.roll) ?? frame.roll,
      },
      iou: numOrNull(row.iou),
      initialIoU: numOrNull(row.initialIoU),
      transform: isObject(row.transform) ? {
        scale: numOrNull(row.transform.scale),
        dx: numOrNull(row.transform.dx),
        dy: numOrNull(row.transform.dy),
        roll: numOrNull(row.transform.roll),
      } : null,
    };
    viewsByFrame[index] = compactView(cleanRow, frame, 0);
    fusionRows[index] = { ...cleanRow, observations: [] };
    if (row.status === 'registered') {
      // 可见零件观察阶段必须拿到 A 的完整登记行（含 owners / ids）；报告与融合入参才去掉密集缓冲。
      registered.push({ row, frame, index, cleanRow });
      ctx.stats.registered += 1;
    } else {
      ctx.stats.uncertain += 1;
    }
  }
  for (const [key, entry] of frameIndex) {
    if (!seenKeys.has(key)) {
      pushIssue(errors, 'registration-missing-row', '视角登记组件缺少该照片帧的登记行', entry.frame.photoId);
      rowsWellFormed = false;
    }
  }
  frameIndex.clear();

  const orderedViews = viewsByFrame.filter(Boolean);
  if (!rowsWellFormed) {
    return finish(withFrames({
      views: orderedViews,
      stages: { frames: 'ready', registration: 'invalid-rows', locate: 'skipped', fuse: 'skipped' },
    }));
  }

  const observations = [];
  let locateOk = true;
  for (const { row, frame, index } of registered) {
    let b;
    try {
      b = await pipeline.locateVisibleParts(model, catalog, frame, row);
    } catch {
      locateOk = false;
      pushIssue(errors, 'locate-failed', '可见零件观察组件执行失败', frame.photoId);
      continue;
    }
    if (!isObject(b) || !Array.isArray(b.observations)) {
      locateOk = false;
      pushIssue(errors, 'locate-invalid', '可见零件观察组件未返回合法的 observations 数组', frame.photoId);
      continue;
    }
    if (b.ok !== true) {
      locateOk = false;
      pushIssue(errors, b.ok === false ? 'locate-stage-failed' : 'locate-stage-invalid',
        b.ok === false ? '可见零件观察阶段返回未通过' : '可见零件观察阶段缺少合法的 ok 状态', frame.photoId);
    }
    for (const e of Array.isArray(b.errors) ? b.errors : []) {
      if (isObject(e)) pushIssue(errors, text(e.code) || 'locate-error', text(e.msg) || '可见零件观察组件报告错误', textId(e.photoId) || frame.photoId, textId(e.partId));
    }
    for (const w of Array.isArray(b.warnings) ? b.warnings : []) {
      if (isObject(w)) pushIssue(warnings, text(w.code) || 'locate-warning', text(w.msg) || '可见零件观察组件警告', textId(w.photoId) || frame.photoId, textId(w.partId));
    }
    for (const obs of b.observations) {
      const compact = compactObservation(obs, frame, ctx);
      if (!compact) continue;
      observations.push(compact);
      fusionRows[index].observations.push(compact);
      viewsByFrame[index].observationCount += 1;
    }
  }
  ctx.stats.observations = observations.length;

  if (!registered.length) {
    pushIssue(errors, 'no-registered-views', '视角登记组件没有给出 registered 视角；uncertain 视角不能用于定位');
    return finish(withFrames({
      views: orderedViews,
      stages: { frames: 'ready', registration: 'done', locate: 'skipped', fuse: 'skipped' },
    }));
  }

  let c;
  try {
    c = await pipeline.fusePartLocations(model, fusionRows);
  } catch {
    pushIssue(errors, 'fuse-failed', '跨视角融合组件执行失败');
    return finish(withFrames({ views: orderedViews, stages: { frames: 'ready', registration: 'done', locate: 'done', fuse: 'failed' } }));
  }
  if (!isObject(c)) {
    pushIssue(errors, 'fuse-invalid', '跨视角融合组件未返回合法结果');
    return finish(withFrames({ views: orderedViews, stages: { frames: 'ready', registration: 'done', locate: 'done', fuse: 'invalid' } }));
  }
  if (!Array.isArray(c.parts) || !Array.isArray(c.actions)) {
    pushIssue(errors, 'fuse-malformed', '跨视角融合结果缺少合法的 parts / actions 数组');
    return finish(withFrames({ views: orderedViews, stages: { frames: 'ready', registration: 'done', locate: 'done', fuse: 'malformed' } }));
  }
  if (c.ok !== true) {
    pushIssue(errors, c.ok === false ? 'fuse-stage-failed' : 'fuse-stage-invalid',
      c.ok === false ? '跨视角融合阶段返回未通过' : '跨视角融合阶段缺少合法的 ok 状态');
  }
  for (const e of Array.isArray(c.errors) ? c.errors : []) {
    if (isObject(e)) pushIssue(errors, text(e.code) || 'fuse-error', text(e.msg) || '跨视角融合组件报告错误', textId(e.photoId), textId(e.partId));
  }
  for (const w of Array.isArray(c.warnings) ? c.warnings : []) {
    if (isObject(w)) pushIssue(warnings, text(w.code) || 'fuse-warning', text(w.msg) || '跨视角融合组件警告', textId(w.photoId), textId(w.partId));
  }
  const parts = c.parts;
  const actions = compactActions(c.actions);
  ctx.stats.partsWithObservations = parts.filter((p) => Array.isArray(p?.observations) && p.observations.length > 0).length;

  const ok = errors.length === 0 && frames.length > 0 && registered.length > 0
    && a.ok === true && locateOk && c.ok === true;
  const fusionStats = isObject(c.stats) ? stripForReport(c.stats) : null;
  return finish(withFrames({
    ok,
    views: orderedViews,
    parts,
    actions,
    stats: {
      ...ctx.stats,
      registration: registrationDiagnostics(a),
      parts: parts.length,
      actions: actions.length,
      ...(fusionStats && fusionStats !== DROP ? { fusion: fusionStats } : {}),
    },
    stages: {
      frames: 'ready',
      registration: 'done',
      locate: locateOk ? 'done' : 'completed-with-errors',
      fuse: ok ? 'done' : 'completed-with-errors',
    },
  }));
}

export default localizeParts;
