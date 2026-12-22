// tools/session-retake.mjs —— 网页会话补拍的**真实登记执行器**。
//
// 安全边界：
//   · 只接受 params={photoSha256,azimuth,elevation,roll}，四个字段必须齐全；拒绝路径、模型、
//     清单、kind、来源声明或任何额外键。角度范围见 ANGLE_LIMITS。
//   · 只从当前会话 store.listPhotoFiles() 与 photos/ 的实际字节找唯一「已上传但未进清单」的文件；
//     客户端只能给摘要，不能给文件名。
//   · 只在当前会话受控清单（loop/photos.json 或 photos.json）做原子追加，保留原条目全部字段；
//     追加前在 .photos-manifest.lock 内复查任务输入版本、照片版本、清单摘要与原图字节。
//   · 绝不写模型、状态、锁、掩膜、真值、正式数据或账本；失败不写清单。
//   · 结果只含紧凑标量，不含私有路径、原图或其它会话内容。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PhotoLoopError, classifyPhotoPose, readJsonFile } from './photo-loop/protocol.mjs';
import { assertInputVersion } from './photo-loop-executors.mjs';
import { resolveInside, withFileLock, writeFileAtomic } from '../src/core/session-store.js';

export const RETAKE_KIND = 'photo-register-retake';
export const RETAKE_FORMAT = 'brickkit-session-retake/1';
export const ANGLE_LIMITS = Object.freeze({
  azimuth: Object.freeze({ min: 0, max: 360 }),
  elevation: Object.freeze({ min: -90, max: 90 }),
  roll: Object.freeze({ min: -180, max: 180 }),
});

const HEX64_LOWER = /^[0-9a-f]{64}$/;
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);
const LOCAL_KINDS = new Set(['detail', 'interior', 'module']);
const TOP_MIN_ELEVATION = 60;
const BOTTOM_MAX_ELEVATION = -60;
const MAX_HEADER_SCAN = 2 * 1024 * 1024;
const MAX_DECODE_PIXELS = 64 * 1024 * 1024;
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256Bytes = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function fail(code, message, details = null) {
  throw Object.assign(new PhotoLoopError(code, message, { details }), { code });
}

/** 网页入口的唯一参数合同；任何多余键都视为越权请求。 */
export function parseRetakeParams(params) {
  if (!isRecord(params)) fail('invalid-register-params', '补拍登记参数必须是 JSON 对象');
  const keys = Object.keys(params).sort();
  const allowed = ['azimuth', 'elevation', 'photoSha256', 'roll'];
  if (JSON.stringify(keys) !== JSON.stringify(allowed)) {
    fail('invalid-register-params', `补拍登记只接受 photoSha256/azimuth/elevation/roll，收到：${keys.join(',') || '(空)'}`);
  }
  if (typeof params.photoSha256 !== 'string' || !HEX64_LOWER.test(params.photoSha256)) {
    fail('invalid-register-params', 'photoSha256 必须是 64 位小写十六进制摘要');
  }
  const angles = {};
  for (const field of ['azimuth', 'elevation', 'roll']) {
    const value = params[field];
    const { min, max } = ANGLE_LIMITS[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      fail('invalid-register-params', `${field} 必须是 ${min}..${max} 之间的有限数字（度）`);
    }
    angles[field] = value;
  }
  return { photoSha256: params.photoSha256, ...angles };
}

/** 不解码整张图，只读文件头拿到真实像素尺寸；失败关闭，不猜尺寸。 */
export function imageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) fail('image-dimensions-invalid', '图片字节不足以读取尺寸');
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    if (buf.length < 24) fail('image-dimensions-invalid', 'PNG 文件头不完整');
    return dimensions(buf.readUInt32BE(16), buf.readUInt32BE(20));
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length && offset < MAX_HEADER_SCAN) {
      if (buf[offset] !== 0xff) { offset += 1; continue; }
      let marker = buf[offset + 1];
      while (marker === 0xff && offset + 2 < buf.length) { offset += 1; marker = buf[offset + 1]; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      if (marker === 0xda || marker === 0xd9) break;
      if (offset + 4 > buf.length) break;
      const len = buf.readUInt16BE(offset + 2);
      const sof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (sof && len >= 7 && offset + 9 <= buf.length) {
        return dimensions(buf.readUInt16BE(offset + 7), buf.readUInt16BE(offset + 5));
      }
      if (len < 2) break;
      offset += 2 + len;
    }
    fail('image-dimensions-invalid', 'JPEG 中没有可读取的 SOF 尺寸段');
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const format = buf.subarray(12, 16).toString('ascii');
    if (format === 'VP8 ' && buf.length >= 30) {
      return dimensions(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
    }
    if (format === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
      return dimensions(1 + (((b1 & 0x3f) << 8) | b0),
        1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)));
    }
    if (format === 'VP8X' && buf.length >= 30) {
      return dimensions(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3));
    }
    fail('image-dimensions-invalid', 'WebP 容器格式无法读取尺寸');
  }
  const magic = buf.subarray(0, 6).toString('ascii');
  if (magic === 'GIF87a' || magic === 'GIF89a') return dimensions(buf.readUInt16LE(6), buf.readUInt16LE(8));
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    if (buf.length < 26) fail('image-dimensions-invalid', 'BMP 文件头不完整');
    const dib = buf.readUInt32LE(14);
    if (dib === 12 && buf.length >= 26) return dimensions(buf.readUInt16LE(18), buf.readUInt16LE(20));
    if (dib >= 40) return dimensions(Math.abs(buf.readInt32LE(18)), Math.abs(buf.readInt32LE(22)));
    fail('image-dimensions-invalid', 'BMP DIB 格式无法读取尺寸');
  }
  fail('image-dimensions-invalid', '不支持的图片格式，无法读取真实尺寸');
}

function dimensions(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || width > 100000 || height > 100000) fail('image-dimensions-invalid', '图片尺寸超出合法范围');
  return { width, height };
}

/**
 * 文件头只能给出声明尺寸；登记前用仓库内已有的 sharp 真正解码一次（缩到 1×1 输出），
 * 拒绝截断/伪造的伪图，避免坏清单落盘后让后续复核永久失败。sharp 不可用时失败关闭。
 */
export async function verifyImageBytes(buf) {
  const header = imageDimensions(buf);
  let sharp;
  try { sharp = (await import('sharp')).default; } catch {
    fail('image-decode-unavailable', '图片解码组件不可用，不能确认上传图片完整');
  }
  let meta;
  let tiny;
  try {
    const options = { failOn: 'error', limitInputPixels: MAX_DECODE_PIXELS };
    meta = await sharp(buf, options).metadata();
    tiny = await sharp(buf, options).resize(1, 1, { fit: 'fill' }).raw().toBuffer();
  } catch {
    fail('image-decode-failed', '图片无法完整解码，已拒绝登记；请重新上传未被截断的原图');
  }
  if (!Number.isInteger(meta?.width) || !Number.isInteger(meta?.height)
    || meta.width !== header.width || meta.height !== header.height) {
    fail('image-dimensions-invalid', '图片头声明尺寸与实际解码尺寸不一致');
  }
  if (!Buffer.isBuffer(tiny) || tiny.length === 0) {
    fail('image-decode-failed', '图片解码结果为空，已拒绝登记');
  }
  return { width: header.width, height: header.height, format: typeof meta.format === 'string' ? meta.format : null };
}

/** 与 session-part-review / check-photos 的整机机位口径一致。 */
function kindForElevation(elevation) {
  if (elevation >= TOP_MIN_ELEVATION) return 'top';
  if (elevation <= BOTTOM_MAX_ELEVATION) return 'bottom';
  return 'exterior';
}

function manifestPath(ctx) {
  for (const rel of ['loop/photos.json', 'photos.json']) {
    const file = path.join(ctx.paths.sessionDir, rel);
    try { if (fs.statSync(file).isFile()) return file; } catch { /* try next */ }
  }
  return null;
}

function assertInsideSession(ctx, file, label) {
  try {
    const realBase = fs.realpathSync(ctx.paths.sessionDir);
    const realFile = fs.realpathSync(file);
    if (!isInsideDir(realBase, realFile)) fail('directory-escape', `${label} 越出会话目录`);
  } catch (err) {
    if (err?.code === 'directory-escape') throw err;
    fail('directory-escape', `${label} 无法确认位于会话目录内`);
  }
}

function isInsideDir(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 读取并逐项校验旧清单：原条目只读、原图摘要一致、旧整机机位必须已实测标定。 */
function loadManifest(ctx, { file = manifestPath(ctx) } = {}) {
  if (!file) fail('manifest-missing', '会话里没有照片清单；补拍登记不会新建或覆盖清单。');
  assertInsideSession(ctx, file, '照片清单');
  let buf;
  try { buf = fs.readFileSync(file); } catch { fail('manifest-unreadable', '照片清单无法读取。'); }
  let parsed;
  try { parsed = readJsonFile(file); } catch { fail('manifest-unreadable', '照片清单无法解析。'); }
  if (!isRecord(parsed) || !Array.isArray(parsed.photos) || !parsed.photos.length) {
    fail('manifest-empty', '照片清单为空或 photos 不是非空数组；补拍登记不会重建清单。');
  }
  const info = { file, digest: sha256Bytes(buf), rows: parsed.photos, ids: new Set(), files: new Set(), digests: new Set(), fullViews: 0 };
  for (const photo of parsed.photos) {
    if (!isRecord(photo) || typeof photo.file !== 'string' || !photo.file) {
      fail('manifest-photo-invalid', '清单中有一行缺少合法文件名。');
    }
    if (photo.id !== undefined && (typeof photo.id !== 'string' || !photo.id)) {
      fail('manifest-photo-invalid', '清单中有一行 id 非法。');
    }
    if (typeof photo.id === 'string') {
      if (info.ids.has(photo.id)) fail('manifest-photo-conflict', '清单中存在重复照片 id。');
      info.ids.add(photo.id);
    }
    if (info.files.has(photo.file)) fail('manifest-photo-conflict', '清单中存在重复照片文件名。');
    info.files.add(photo.file);
    let abs;
    try { abs = resolveInside(ctx.paths.photosDir, photo.file); } catch {
      fail('directory-escape', '清单中的照片路径越出会话 photos 目录。');
    }
    let actual;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) throw new Error('not-file');
      actual = sha256Bytes(fs.readFileSync(abs));
    } catch { fail('manifest-photo-missing', '清单指向的原图不在会话目录中。'); }
    assertInsideSession(ctx, abs, '清单照片');
    if (photo.sha256 !== undefined && (typeof photo.sha256 !== 'string' || !HEX64_LOWER.test(photo.sha256.toLowerCase()))) {
      fail('manifest-photo-hash-invalid', '清单中已有照片的 SHA-256 格式非法。');
    }
    if (typeof photo.sha256 === 'string' && photo.sha256.toLowerCase() !== actual) {
      fail('manifest-photo-hash-mismatch', '清单摘要与当前原图字节不一致。');
    }
    info.digests.add(actual);
    if (typeof photo.sha256 === 'string') info.digests.add(photo.sha256.toLowerCase());
    const local = LOCAL_KINDS.has(photo.kind) || photo.state === 'open' || photo.state === 'half';
    if (!local) {
      const pose = classifyPhotoPose(photo);
      if (pose.poseSource !== 'measured' || photo.poseSource === 'assumed' || photo.poseConfidence === 'assumed') {
        fail('manifest-uncalibrated', '清单中的整机照片尚未完成真实机位标定；补拍登记不会沿用规划角度或假定 roll。');
      }
      info.fullViews += 1;
    }
  }
  if (!info.fullViews) fail('manifest-view-missing', '清单里没有已标定的整机照片；detail/interior 不能替代整机机位。');
  return info;
}

/** 按 store 文件清单 + 实际字节找唯一候选；客户端只提供摘要。 */
function findCandidate(ctx, manifest, photoSha256) {
  const listed = ctx.store.listPhotoFiles();
  const matches = [];
  for (const item of listed) {
    if (!item || typeof item.file !== 'string' || !item.file) continue;
    if (path.basename(item.file) !== item.file || item.file.startsWith('.')) {
      fail('directory-escape', 'store 照片索引含非法文件名。');
    }
    if (!IMAGE_EXT.has(path.extname(item.file).toLowerCase())) continue;
    let abs;
    try { abs = resolveInside(ctx.paths.photosDir, item.file); } catch {
      fail('directory-escape', 'store 照片索引路径越出会话 photos 目录。');
    }
    assertInsideSession(ctx, abs, 'store 照片');
    let bytes;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      bytes = fs.readFileSync(abs);
    } catch { fail('photo-unreadable', 'store 中的照片文件无法读取。'); }
    const digest = sha256Bytes(bytes);
    if (typeof item.sha256 === 'string' && item.sha256.toLowerCase() !== digest) {
      fail('photo-version-conflict', 'store 照片索引摘要与实际字节不一致。');
    }
    if (digest === photoSha256) matches.push({ file: item.file, bytes, digest });
  }
  if (!matches.length) fail('photo-not-found', '摘要对应的照片不在当前会话 store 中；请先用 POST /api/photos 上传。');
  if (matches.length > 1) fail('photo-ambiguous', '摘要对应多张会话照片，无法唯一登记。');
  const candidate = matches[0];
  if (manifest.files.has(candidate.file)) {
    fail('photo-already-registered', '该照片已在受控清单中，不能重复登记。');
  }
  if (manifest.digests.has(candidate.digest)) {
    fail('photo-already-registered', '同一摘要的照片已在受控清单中，不能重复登记。');
  }
  return candidate;
}

async function makeRow(ctx, candidate, params, existingIds, now) {
  const { width, height } = await verifyImageBytes(candidate.bytes);
  const base = `retake_${params.photoSha256.slice(0, 16)}`;
  let id = base;
  for (let i = 2; existingIds.has(id); i += 1) id = `${base}_${i}`;
  return {
    id,
    file: candidate.file,
    kind: kindForElevation(params.elevation),
    azimuth: params.azimuth,
    elevation: params.elevation,
    roll: params.roll,
    width,
    height,
    sha256: params.photoSha256,
    poseSource: 'measured',
    poseConfidence: 'measured',
    angleSource: 'manual-measured',
    source: 'web-session-retake/manual-measured',
    measuredBy: 'human',
    registeredAt: now(),
    note: '网页会话人工录入的实测整机机位；不是规划角度，也不构成零件身份确认。',
  };
}

function versionSnapshot(ctx) {
  const v = ctx.store.getVersions();
  return {
    modelSha: v.model.sha ?? null,
    modelN: v.model.n,
    modelPresent: v.model.present === true,
    photoHash: v.photos.hash,
    photoVersion: v.photos.version,
    photoCount: v.photos.count,
  };
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 创建独立白名单执行器；不需要注入替身，测试可通过 HTTP 直接驱动。 */
export function createRetakeExecutor() {
  return async function photoRegisterRetakeExecutor(ctx) {
    if (!ctx || !ctx.store || !ctx.paths || !ctx.task) fail('invalid-context', '执行器上下文不完整');
    if (ctx.task.sessionId && ctx.task.sessionId !== ctx.sessionId) fail('session-mismatch', '任务与当前会话不一致');
    const params = parseRetakeParams(ctx.params);

    assertInputVersion(ctx, { sessionId: ctx.sessionId });
    const before = versionSnapshot(ctx);
    if (!before.modelPresent || !before.modelSha) fail('model-missing', '会话里没有模型，不能登记补拍机位。');
    const manifest = loadManifest(ctx);
    const candidate = findCandidate(ctx, manifest, params.photoSha256);
    const row = await makeRow(ctx, candidate, params, manifest.ids, () => new Date().toISOString());
    const lockFile = path.join(ctx.paths.sessionDir, '.photos-manifest.lock');

    withFileLock(lockFile, () => {
      // 三道复查：任务版本、store 照片版本、清单字节；任一变化都放弃本次追加。
      assertInputVersion(ctx, { sessionId: ctx.sessionId });
      if (!sameJson(before, versionSnapshot(ctx))) {
        fail('input-changed', '登记期间模型或照片版本发生变化，未写清单。');
      }
      let currentBytes;
      try { currentBytes = fs.readFileSync(manifest.file); } catch {
        fail('manifest-changed', '清单在登记期间不可读，未写清单。');
      }
      if (sha256Bytes(currentBytes) !== manifest.digest) {
        fail('manifest-changed', '清单在登记期间被编辑，未写清单；请重新核对后重试。');
      }
      const currentManifest = loadManifest(ctx, { file: manifest.file });
      const currentCandidate = findCandidate(ctx, currentManifest, params.photoSha256);
      if (currentCandidate.file !== candidate.file || sha256Bytes(currentCandidate.bytes) !== params.photoSha256) {
        fail('input-changed', '补拍原图在登记期间发生变化，未写清单。');
      }
      const fresh = readJsonFile(manifest.file);
      if (!isRecord(fresh) || !Array.isArray(fresh.photos)) fail('manifest-changed', '清单结构在登记期间发生变化。');
      const appended = { ...fresh, photos: [...fresh.photos, row] };
      writeFileAtomic(manifest.file, `${JSON.stringify(appended, null, 2)}\n`);
    });

    return {
      ok: true,
      stage: RETAKE_KIND,
      format: RETAKE_FORMAT,
      photoId: row.id,
      photoSha256: params.photoSha256,
      azimuth: params.azimuth,
      elevation: params.elevation,
      roll: params.roll,
      kind: row.kind,
      width: row.width,
      height: row.height,
      binding: { ...before, manifest: 'session-controlled' },
      registeredAt: row.registeredAt,
    };
  };
}

export default createRetakeExecutor;
