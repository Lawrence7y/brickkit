#!/usr/bin/env node
/**
 * Phase 49B：实物开发样本照片与实测证据预检（只读）。
 *
 * 单个开发槽目录（dev/D01…D20）的预检：validate 槽与 capture.json、协议、dev/real-photo、
 * 逐张记录不越权（无 holdout / 其他 split / 其他 source 覆盖）、路径与文件名安全、数量与重复，
 * 然后才读 photos/ 内**被登记**的普通文件（不遍历目录）：真实解码 PNG/JPEG、计算 SHA-256、
 * 校验已有摘要（缺失/修改/同字节改名都拒绝），并做五面及可选底面原因、拆解与平铺、机关开合、
 * 实测机位（含 roll 与 poseSource）、类别与槽匹配、掩膜四项及复核别名/真实日期、实测尺度与
 * 独立来源类型的完整预检。成功时输出单对象 brickkit-eval-dataset/1 清单供 49C 导入。
 *
 * 复用：src/core/optimize/dataset.js 的 validateDataset / detectGroupLeakage；
 * src/core/optimize/dataset-evidence.js 的 buildEvidenceReport（独立来源/尺度判定）。
 *
 * 只做预检，不声明清点/真值/盲测通过；不写回、不联网、不读留出内容。
 *
 * 命令：
 *   node tools/physical-capture.mjs check  --slot <单个开发槽目录>
 *   node tools/physical-capture.mjs hashes --slot <单个开发槽目录>   （只打印安全 id 与计算摘要，不改记录）
 *
 * 导出：
 *   export function checkCapture({ slotDir }) -> { ok, errors, manifest, summary? }   同步
 *   export function hashPhotos({ slotDir })   -> { ok, errors, hashes, ... }          同步
 *
 * 同步实现说明：PNG/JPEG 的真实解码交给同目录 physical-capture-decode.mjs（本机已有 sharp），
 * 主模块以同步子进程 + 管道喂字节（不传路径、不遍历目录）。子进程不可用时按 photo-decoder-unavailable
 * 失败关闭，而不是跳过解码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { DATASET_SCHEMA, PHOTO_ROLES, validateDataset, detectGroupLeakage } from '../src/core/optimize/dataset.js';
import { buildEvidenceReport } from '../src/core/optimize/dataset-evidence.js';

export const CAPTURE_SCHEMA = 'brickkit-physical-capture/1';
export const CHECK_SCHEMA = 'brickkit-physical-capture-check/1';
export const HASHES_SCHEMA = 'brickkit-physical-capture-hashes/1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECODE_CHILD = path.join(HERE, 'physical-capture-decode.mjs');

// ── 固定口径（与 shared.md / docs/拍摄规范.md 对齐） ───────────────────────────

/** 六类固定顺序（shared.md 与 physical-plan.v1.json 同口径）。 */
export const CATEGORY_ORDER = Object.freeze(['stack', 'building', 'vehicle', 'figure', 'snot', 'mechanism']);
const MECHANISM_CATEGORY = 'mechanism';
const DEV_SLOT_RE = /^D(0[1-9]|1\d|20)$/; // D01..D20

/** 参与打分的照片 kind（与 dataset.js 的 SCORING_PHOTO_KINDS / dataset-evidence.js 同口径）。 */
const SCORING_KINDS = new Set(['exterior', 'bottom', 'detail', 'manual']);

/** 平视四面：id → 期望方位角（度）。 */
const FLAT_REQUIRED = Object.freeze([
  ['flat_0', 0],
  ['flat_90', 90],
  ['flat_180', 180],
  ['flat_270', 270],
]);
const TOP_ID = 'top';
const BOTTOM_ID = 'bottom';
const MECHANISM_PHOTO_IDS = Object.freeze(['closed', 'open']);

/**
 * 机位容差（依据 docs/拍摄规范.md §3）：
 *   · 方位角 ±20° —— 「方位角允许 ±20° 误差」
 *   · 平视俯角 -10..15° —— 「平视 约 0°（-10–15°）」
 *   · 顶视俯角 70..90° —— 「顶视 70–90°」
 *   · 底视俯角 -90..-70° —— 「底视 elevation ≈ -90°」
 *   · roll：只要求实测且物理合理（-360..360 的有限数）；**不设 ±15° 硬否决**——
 *     竖构图/相机滚转 90/180/270 都可能合法，一律按实测值记录，不默认。
 */
export const TOLERANCE = Object.freeze({
  azimuthDeg: 20,
  flatElevationMin: -10,
  flatElevationMax: 15,
  topElevationMin: 70,
  topElevationMax: 90,
  bottomElevationMin: -90,
  bottomElevationMax: -70,
  angleAbsMax: 360,
});

const ANG_EPS = 1e-6;

/** 尺寸上限：防过大输入（先 lstat 再读）。 */
const LIMITS = Object.freeze({
  maxCaptureBytes: 256 * 1024,
  maxPhotoBytes: 64 * 1024 * 1024,
  maxPhotos: 64,
  maxEdge: 12000,
  maxPixels: 80_000_000,
  maxNoteLen: 512,
  maxDecodeStdout: 4096,
  decodeTimeoutMs: 120_000,
});

/** 安全标识符：objectId/familyId 等元数据；不接受路径、盘符、冒号、控制字符、.. 。 */
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** 照片 id：只允许 [A-Za-z0-9][A-Za-z0-9._-]{0,63}。 */
export const PHOTO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** 审核人匿名别名（与 phase47 的 SAFE_ALIAS 同口径：不写真实姓名）。 */
const REVIEWER_ALIAS_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** 单个文件名：安全字符、无控制字符；扩展名由照片格式判定（PNG/JPEG）。 */
const PHOTO_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.(png|jpe?g)$/i;
/** 登记路径：`photos/<单层文件名>`（相对槽目录的唯一下一级，与 shared.md 一致）。 */
const PHOTO_PATH_RE = /^photos\/([A-Za-z0-9][A-Za-z0-9._-]{0,95}\.(?:png|jpe?g))$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** 清点前（照片预检）固定的中性真值说明：满足 validateDataset 对 truth.source 的必填，不声明任何独立实物来源。 */
const PRE_COUNT_TRUTH_SOURCE = '无逐件真值（照片预检阶段，待双人清点）';
/** 清点后手工填写的独立实物来源约定（与 phase47 / shared.md 一致）。 */
const POST_COUNT_TRUTH_SOURCE = 'manual-count-from-physical-object';

let todayOverride = null;
/** 测试用：把「今天」注入为固定值（不改变生产默认 todayLocal()）。 */
export function __setTodayForTest(value) {
  todayOverride = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const issue = (code, msg, extra = {}) => ({ code, msg, ...extra });
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const fmt = (n) => (Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : String(n));

/** 本地日历日 YYYY-MM-DD：当天拍摄/当天复核属于正常现场操作，允许等于本机日历今天。 */
function todayLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function currentToday() {
  return todayOverride || todayLocal();
}

// ── 角度 ─────────────────────────────────────────────────────────────────────

/** 两个角度（方位或滚转）的环形差（0..180）。 */
function angularDiff(a, b) {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return Math.min(d, 360 - d);
}
/** 俯仰角必须是 [-90, 90] 内的有限数。 */
const isElevation = (v) => typeof v === 'number' && Number.isFinite(v) && v >= -90 - ANG_EPS && v <= 90 + ANG_EPS;
/** 方位/滚转必须是 [-360, 360] 内的有限数（归一后比较）。 */
const isAngleFinite = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= TOLERANCE.angleAbsMax + ANG_EPS;

// ── 日期 ─────────────────────────────────────────────────────────────────────

/**
 * 严格日期：YYYY-MM-DD 且是真实日历日；**允许等于本机日历当天**（现场当天采集、当天复核正常），
 * 只拒绝未来日期与不存在的日期。空串允许，由调用方按阶段（空草稿 vs 完整 check）决定是否必需。
 */
export function isValidDateNotFuture(v, today = currentToday()) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return false;
  return v <= today;
}

// ── 路径与文件名安全 ─────────────────────────────────────────────────────────

/**
 * 登记 file 的通用字符串检查（只看字符串，不触盘）。返回 null 表示通过。
 * 只接受 `photos/<单层文件名>`；裸 `x.png` 作为兼容输入在 parsePhotoPath 单独处理并规范成 photos/x.png。
 */
export function fileStringIssue(raw) {
  if (typeof raw !== 'string') return 'file 必须是字符串';
  if (raw === '') return 'file 为空（尚未回填）';
  if (raw.length > 220) return 'file 过长';
  if (/[\x00-\x1f\x7f]/.test(raw)) return 'file 含控制字符';
  if (raw.includes(':') || /^[a-zA-Z]:/.test(raw)) return 'file 禁止盘符或冒号（路径分隔注入）';
  if (raw.includes('\\')) return 'file 禁止反斜杠（统一用 photos/<文件名>）';
  if (raw.startsWith('/')) return 'file 禁止绝对路径（必须是相对槽目录的 photos/<文件名>）';
  if (raw !== raw.trim()) return 'file 首尾不得有空白';
  return null;
}

/**
 * 把登记 file 解析为 `{ dirSeg, baseName }`：
 *   · 仅两端各一个 `/` 分隔，且第一段必须是 `photos`；
 *   · 拒绝 `..`、`.`、空段、多重斜杠、额外子目录；
 *   · 兼容裸 `x.png`（不含 `/`）→ 规范为 photos/x.png（返回 dirPrefix:false，供 manifest 规范为 photos/x.png）；
 *   · 单层 basename 必须匹配 PHOTO_FILE_RE，且不是 Windows 特殊设备名。
 */
export function parsePhotoPath(raw) {
  const strIssue = fileStringIssue(raw);
  if (strIssue) return { ok: false, msg: strIssue };
  let baseName;
  let explicitPhotos = false;
  if (raw.includes('/')) {
    const parts = raw.split('/');
    if (parts.length !== 2) return { ok: false, msg: 'file 只能是 photos/<单层文件名>（不得多级路径）' };
    if (parts[0] !== 'photos') return { ok: false, msg: 'file 必须位于 photos/ 下（第一段必须是 photos）' };
    if (parts[1] === '' || parts[1] === '.' || parts[1] === '..') return { ok: false, msg: 'file 含 . / .. 片段' };
    if (parts[1].includes('..')) return { ok: false, msg: 'file 禁止 .. 片段' };
    baseName = parts[1];
    explicitPhotos = true;
  } else {
    if (raw === '.' || raw === '..' || raw.includes('..')) return { ok: false, msg: 'file 禁止 . / .. 片段' };
    baseName = raw;
  }
  const reserved = windowsReservedIssue(baseName);
  if (reserved) return { ok: false, msg: reserved };
  if (!PHOTO_FILE_RE.test(baseName)) {
    return { ok: false, msg: 'file 必须是单层 .png/.jpg/.jpeg 文件名（1..96 位安全字符）' };
  }
  return { ok: true, baseName, explicitPhotos, normalized: `photos/${baseName}` };
}

/**
 * Windows 特殊设备名（CON, PRN, AUX, NUL, COM1-9, LPT1-9，含任意扩展名）与
 * 末尾点/空格（Windows 会静默改写）。返回 null 表示通过。
 */
export function windowsReservedIssue(name) {
  if (typeof name !== 'string' || name === '') return '文件名为空';
  const base = name.replace(/\.[^.]*$/, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) return 'file 是 Windows 特殊设备名（保留名）';
  if (/[. ]$/.test(name)) return 'file 不能以点或空格结尾（Windows 会静默改写）';
  return null;
}

// ── 解码器（格式签名预检 + 独立子进程真实解码） ──────────────────────────────

/**
 * 内置格式签名/结构预检（不依赖解码器）：
 *   PNG 必须是 8 字节签名、IHDR 首选、末尾 IEND 块完整；
 *   JPEG 必须是 FFD8 开头、FFD9 结尾。
 * 返回 {format, msg}；msg 为 null 表示签名层通过，还需解码器确认真实可读。
 */
function signatureIssue(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return { format: null, msg: '文件过小，无法是有效的 PNG/JPEG' };
  const isPngSig = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpegSig = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (!isPngSig && !isJpegSig) return { format: null, msg: '既不是 PNG 也不是 JPEG 签名' };
  if (isPngSig) {
    if (buffer.length < 8 + 25) return { format: 'png', msg: 'PNG 过短，缺 IHDR/IEND' };
    if (buffer.subarray(12, 16).toString('latin1') !== 'IHDR') return { format: 'png', msg: 'PNG 首选块不是 IHDR' };
    const tail = buffer.subarray(buffer.length - 12);
    if (tail.length < 8 || !tail.subarray(4, 8).equals(Buffer.from('IEND', 'latin1'))) return { format: 'png', msg: 'PNG 结尾缺 IEND 块（截断/拼接）' };
    return { format: 'png', msg: null };
  }
  if (buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) {
    return { format: 'jpeg', msg: 'JPEG 结尾缺 FFD9（截断/拼接）' };
  }
  return { format: 'jpeg', msg: null };
}

/**
 * 调独立子进程做真实解码：管道喂字节（不传路径），子进程只回一行 JSON。
 * 失败关闭：子进程超时/崩溃/输出非法都返回 ok:false，而不是跳过解码。
 */
function decodeInChild(buffer) {
  const r = spawnSync(process.execPath, [DECODE_CHILD], {
    input: buffer,
    maxBuffer: LIMITS.maxDecodeStdout,
    timeout: LIMITS.decodeTimeoutMs,
    windowsHide: true,
    encoding: 'utf8',
  });
  if (r.error && r.error.code === 'ETIMEDOUT') return { ok: false, code: 'photo-decode-failed', msg: '解码超时' };
  if (r.status !== 0 || typeof r.stdout !== 'string' || r.stdout.length === 0) {
    return { ok: false, code: 'photo-decoder-unavailable', msg: '解码子进程不可用（本机解码器缺失或异常）' };
  }
  let parsed;
  try { parsed = JSON.parse(r.stdout); } catch { return { ok: false, code: 'photo-decoder-unavailable', msg: '解码子进程输出非法' }; }
  if (!isRecord(parsed)) return { ok: false, code: 'photo-decoder-unavailable', msg: '解码子进程输出非法' };
  return parsed;
}

/**
 * 真实解码。返回 {ok:true, format:'png'|'jpeg', width, height} 或 {ok:false, code, msg}。
 * 失败码（脱敏，不含路径/字节）：
 *   photo-not-image        签名不是 PNG/JPEG（非图片、特殊设备伪造、文本等）
 *   photo-decode-failed    解码器拒绝（内容损坏 / 截断 / CRC 错）
 *   photo-format-mismatch  扩展名与真实格式不符（.png 实为 JPEG 或反之）
 *   photo-too-large        尺寸/像素超过上限
 *   photo-decoder-unavailable 本机解码器不可用
 */
export function decodePhotoBuffer(buffer, declaredExt) {
  const sig = signatureIssue(buffer);
  if (sig.msg) return { ok: false, code: 'photo-not-image', msg: sig.msg };
  const decoded = decodeInChild(buffer);
  if (!decoded.ok) {
    return { ok: false, code: typeof decoded.code === 'string' ? decoded.code : 'photo-decode-failed', msg: typeof decoded.msg === 'string' ? decoded.msg : '解码失败' };
  }
  if (decoded.format !== 'png' && decoded.format !== 'jpeg') return { ok: false, code: 'photo-not-image', msg: '解码结果不是 PNG/JPEG' };
  if (declaredExt && declaredExt !== decoded.format) {
    return { ok: false, code: 'photo-format-mismatch', msg: `扩展名 ${declaredExt} 与真实格式 ${decoded.format} 不符` };
  }
  const width = Number(decoded.width);
  const height = Number(decoded.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return { ok: false, code: 'photo-decode-failed', msg: '解码后尺寸无效' };
  }
  if (width > LIMITS.maxEdge || height > LIMITS.maxEdge || width * height > LIMITS.maxPixels) {
    return { ok: false, code: 'photo-too-large', msg: `尺寸 ${width}×${height} 超过上限（边 ≤ ${LIMITS.maxEdge}，像素 ≤ ${LIMITS.maxPixels}）` };
  }
  return { ok: true, format: decoded.format, width, height };
}

// ── 文件系统安全读取（只读指定 photos/ 内的普通文件，不遍历） ────────────────

/**
 * 校验槽目录所在采集包的三级边界：**包根（slot 的上两级）→ dev/ → 槽本身**。
 * 每一级都必须：lstat 存在且是目录、不是符号链接/junction；realpath 仍落在上一级真实路径之内、
 * 且 basename 逐字符一致（拒绝大小写别名/重解析点）。任何一级被 junction/symlink 指到别的包都被拒绝。
 * 只检查这三级（**不要求系统根以上层级无链接**：平台临时目录本身可能映射，如 macOS /var → /private/var）。
 */
function safeSlotDir(rawSlot) {
  if (!nonEmpty(rawSlot)) return { ok: false, code: 'slot-missing', msg: '需要 --slot <单个开发槽目录>' };
  const slotAbs = path.resolve(rawSlot);
  // 自顶向下：包根 → dev → 槽。三级都要 lstat + realpath 边界。
  const chain = [
    { abs: path.dirname(path.dirname(slotAbs)), code: 'package-root', label: '采集包根目录' },
    { abs: path.dirname(slotAbs), code: 'dev-dir', label: '槽的上级 dev 目录' },
    { abs: slotAbs, code: 'slot', label: '槽目录' },
  ];
  let parentReal = null;
  let slotReal = null;
  for (const level of chain) {
    const { abs, code, label } = level;
    let st;
    try { st = fs.lstatSync(abs); } catch { return { ok: false, code: 'slot-unreadable', msg: `${label}不可读` }; }
    if (st.isSymbolicLink()) return { ok: false, code: `${code}-link`, msg: `${label}不能是符号链接/junction（拒绝越界）` };
    if (!st.isDirectory()) return { ok: false, code: code === 'slot' ? 'slot-not-dir' : 'slot-layout-invalid', msg: code === 'slot' ? '槽路径不是目录' : `${label}必须是目录` };
    let real;
    try { real = fs.realpathSync(abs); } catch { return { ok: false, code: 'slot-unreadable', msg: `${label}无法解析` }; }
    if (parentReal !== null) {
      // 本级的真实路径必须在上一级真实路径之内，且不是上一级自身或越出。
      const rel = path.relative(parentReal, real);
      if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        return { ok: false, code: `${code}-link`, msg: `${label}解析后越出上一级目录（拒绝链接/解析越界）` };
      }
      if (path.basename(real) !== path.basename(abs)) {
        return { ok: false, code: `${code}-link`, msg: `${label}的真实名称与登记名称不一致（拒绝大小写别名/重解析点）` };
      }
    }
    parentReal = real;
    if (code === 'slot') slotReal = real;
  }
  const devAbs = path.dirname(slotAbs);
  const rootAbs = path.dirname(devAbs);
  return {
    ok: true, slotAbs, slotReal,
    devAbs, devReal: path.dirname(slotReal),
    rootAbs, rootReal: path.dirname(path.dirname(slotReal)),
  };
}

/**
 * 在 dir 内解析一个**单层**子项：lstat → 拒绝符号链接/junction → realpath 必须仍在 dir 内
 * 且 basename 逐字符一致（拒绝大小写别名等其他路径写法）。
 */
function lstatChild(dirAbs, dirReal, name) {
  const childAbs = path.join(dirAbs, name);
  let lst;
  try { lst = fs.lstatSync(childAbs); } catch { return { ok: false, code: 'missing', abs: childAbs }; }
  if (lst.isSymbolicLink()) return { ok: false, code: 'link', abs: childAbs };
  let real;
  try { real = fs.realpathSync(childAbs); } catch { return { ok: false, code: 'unreadable', abs: childAbs }; }
  const rel = path.relative(dirReal, real);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return { ok: false, code: 'link', abs: childAbs };
  }
  if (path.basename(real) !== name) return { ok: false, code: 'case-alias', abs: childAbs };
  return { ok: true, abs: childAbs, real, stat: lst };
}

/** 读取普通文件（带大小上限）；不跟随链接，先 lstat 再读。 */
function readPlainFile(childAbs, maxBytes) {
  let lst;
  try { lst = fs.lstatSync(childAbs); } catch { return { ok: false, code: 'missing', msg: '文件不存在' }; }
  if (lst.isSymbolicLink()) return { ok: false, code: 'link', msg: '文件是符号链接/junction' };
  if (!lst.isFile()) return { ok: false, code: 'not-regular', msg: '不是普通文件' };
  if (lst.size > maxBytes) return { ok: false, code: 'too-large', msg: `文件大小 ${lst.size} 超过上限 ${maxBytes}` };
  if (lst.size === 0) return { ok: false, code: 'empty', msg: '文件为空' };
  try {
    const buf = fs.readFileSync(childAbs);
    return { ok: true, buffer: buf };
  } catch {
    return { ok: false, code: 'unreadable', msg: '文件无法读取' };
  }
}

// ── capture.json 记录的结构校验 ───────────────────────────────────────────────

const KNOWN_TOP_KEYS = new Set([
  'schema', 'slotId', 'category', 'split', 'sourceType', 'objectId', 'familyId', 'capturedAt',
  'expectedDims', 'scaleReferenceNote', 'bottomMissingReason', 'truth', 'photos',
]);
const KNOWN_PHOTO_KEYS = new Set([
  'id', 'file', 'kind', 'role', 'azimuth', 'elevation', 'roll', 'poseSource', 'sha256', 'maskReviewed', 'review',
]);
const KNOWN_REVIEW_KEYS = new Set(['reviewer', 'date', 'subject', 'background', 'details', 'scale']);

/**
 * 任何 split/source 覆盖键（如 split、photo.split、sourceType、source、truthSource）都拒绝：
 * 只接受显式开发槽（capture.split=dev、capture.sourceType=real-photo），逐张也不得覆盖。
 */
function forbiddenOverrideKeys(obj, allowedKeys, label, errors) {
  if (!isRecord(obj)) return;
  for (const key of Object.keys(obj)) {
    if (allowedKeys.has(key)) continue;
    const low = key.toLowerCase();
    if (low.includes('split') || low.includes('source')) {
      // 不回显未知键名/字段值：说明这是被禁止的 split/source 覆盖即可。
      errors.push(issue('capture-override-forbidden', `${label} 含 split/source 覆盖字段：只允许显式 dev/real-photo，任何覆盖都拒绝（未知键不回显）`, { field: label }));
    } else {
      // 不回显未知键名/字段值（危险输入不拼进错误信息），只用固定文案。
      errors.push(issue('capture-unknown-field', `${label} 含协议约定之外的字段：check 只接受协议约定字段（未知键不回显）`, { field: label }));
    }
  }
}

/**
 * 槽目录绑定：槽目录名必须是 D01..D20，且直接位于 dev/ 下；slotId 必须与目录名一致。
 * 可选 plan.json：**只有确实不存在（ENOENT）时**才按独立槽放行（不依赖 A 的产物）。
 * 存在但异常（链接/junction、非普通文件、过大、不可读、损坏 JSON、结构无效、重复匹配、类别非法或不相符）
 * 一律失败关闭：不再静默 return。任何输出都不拼接 plan 里的原始字段值（避免回显任意外部文本）。
 */
function slotBindingCheck(slotAbs, category, recordSlotId, errors) {
  const leaf = path.basename(slotAbs);
  if (!DEV_SLOT_RE.test(leaf)) {
    errors.push(issue('slot-id-invalid', '槽目录名必须是 D01..D20 之一（只接受显式开发槽）'));
    return;
  }
  if (typeof recordSlotId === 'string' && DEV_SLOT_RE.test(recordSlotId) && recordSlotId !== leaf) {
    errors.push(issue('slot-id-mismatch', 'capture.slotId 必须与槽目录名一致', { field: 'slotId' }));
  }
  const parent = path.dirname(slotAbs);
  if (path.basename(parent) !== 'dev') {
    errors.push(issue('slot-layout-invalid', '槽目录必须直接位于采集包的 dev/ 下（dev/Dxx）'));
    return;
  }
  const planAbs = path.join(path.dirname(parent), 'plan.json');

  // 1) lstat：ENOENT → 独立槽（按原契约直接返回）；存在但链接/junction → 失败关闭。
  let pst;
  try {
    pst = fs.lstatSync(planAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    errors.push(issue('plan-unreadable', 'plan.json 存在但无法访问（不按独立槽放行）'));
    return;
  }
  if (pst.isSymbolicLink()) { errors.push(issue('plan-link', 'plan.json 不能是符号链接/junction')); return; }
  if (!pst.isFile()) { errors.push(issue('plan-not-regular', 'plan.json 不是普通文件')); return; }
  if (pst.size > LIMITS.maxCaptureBytes) { errors.push(issue('plan-too-large', 'plan.json 过大')); return; }

  // 2) 解析：损坏 JSON 失败关闭（不回显解析器消息）。
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(planAbs, 'utf8'));
  } catch {
    errors.push(issue('plan-json-invalid', 'plan.json 不是合法 JSON'));
    return;
  }

  // 3) 结构与槽条目：只信任 plan.slots 里 id 匹配且唯一、category 有效的条目。
  if (!isRecord(plan) || !Array.isArray(plan.slots)) {
    errors.push(issue('plan-invalid', 'plan.json 结构无效（缺少 slots 数组）'));
    return;
  }
  // 每一条 slots 项都必须是对象（任意数组垃圾视为结构无效，而不是「没找到槽」）。
  if (!plan.slots.every((s) => isRecord(s))) {
    errors.push(issue('plan-invalid', 'plan.json 的 slots 含非对象条目'));
    return;
  }
  const matches = plan.slots.filter((s) => s.id === leaf);
  if (matches.length === 0) {
    errors.push(issue('slot-not-in-plan', '槽目录名不在采集包 plan.json 的开发槽列表中'));
    return;
  }
  if (matches.length > 1) {
    errors.push(issue('plan-slot-duplicate', 'plan.json 中该槽条目不唯一'));
    return;
  }
  const entry = matches[0];
  if (!CATEGORY_ORDER.includes(entry.category)) {
    errors.push(issue('plan-category-invalid', 'plan.json 中该槽的 category 不在允许类别内'));
    return;
  }
  if (entry.category !== category) {
    // 固定通用文案：不拼接 plan 中的原始值（可能是外部任意文本）。
    errors.push(issue('category-slot-mismatch', '槽在计划中的类别与 capture.category 不一致'));
  }
}

/**
 * 校验 capture.json 顶层（除 photos 之外）字段。
 * 清点前 truth={level:'none', source:''}；清点后允许 truth={level:'part-bom', source:'manual-count-from-physical-object'}。
 * 其他组合一律拒绝；不自动抬级、不改写。
 * @param {object} record
 * @param {string} today
 * @param {boolean} requireComplete  true=完整 check（非空必需）；false=hashes 阶段（允许空草稿）
 */
function checkCaptureHeader(record, today, requireComplete) {
  const errors = [];
  if (!isRecord(record)) return { errors: [issue('capture-not-object', 'capture.json 顶层必须是对象')] };
  forbiddenOverrideKeys(record, KNOWN_TOP_KEYS, 'capture', errors);
  if (record.schema !== CAPTURE_SCHEMA) {
    errors.push(issue('capture-schema-invalid', `capture.json schema 必须逐字为 ${CAPTURE_SCHEMA}`, { field: 'schema' }));
  }
  if (!DEV_SLOT_RE.test(typeof record.slotId === 'string' ? record.slotId : '')) {
    errors.push(issue('capture-slot-id-invalid', 'slotId 必须是 D01..D20 之一', { field: 'slotId' }));
  }
  if (!CATEGORY_ORDER.includes(record.category)) {
    errors.push(issue('capture-category-invalid', `category 必须是 ${CATEGORY_ORDER.join(' / ')} 之一`, { field: 'category' }));
  }
  if (record.split !== 'dev') {
    errors.push(issue('capture-split-not-dev', 'capture.split 必须逐字为 dev：本工具只预检显式开发槽', { field: 'split' }));
  }
  if (record.sourceType !== 'real-photo') {
    errors.push(issue('capture-source-not-real-photo', 'capture.sourceType 必须逐字为 real-photo：只预检实物开发样本', { field: 'sourceType' }));
  }
  for (const key of ['objectId', 'familyId']) {
    const v = record[key];
    const emptyAllowed = !requireComplete;
    if (typeof v !== 'string' || (v === '' && !emptyAllowed)) {
      errors.push(issue('capture-identity-missing', `${key} 必填（安全标识符）：D01 只是工作槽，不是 objectId/familyId`, { field: key }));
    } else if (v === '') {
      // 空草稿（hashes 阶段）允许；不合法输入不检。
    } else if (!SAFE_ID_RE.test(v) || v.includes('..')) {
      errors.push(issue('capture-identity-invalid', `${key} 只允许字母/数字/点/下划线/连字符的安全标识符，禁止路径/盘符/控制字符/..`, { field: key }));
    } else if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(v)) {
      errors.push(issue('capture-identity-invalid', `${key} 是 Windows 特殊设备名（保留名），拒绝`, { field: key }));
    } else if (DEV_SLOT_RE.test(v)) {
      errors.push(issue('capture-identity-invalid', `${key} 不能直接使用槽编号（D01 只是工作槽，不是对象/family 身份）`, { field: key }));
    }
  }
  if (typeof record.capturedAt !== 'string') {
    errors.push(issue('capture-field-invalid', 'capturedAt 必须是字符串 YYYY-MM-DD', { field: 'capturedAt' }));
  } else if (record.capturedAt === '') {
    // 空草稿/待采集阶段允许（A 的初始空包由 C 报 pending）；完整 check 必须有实测日期。
    if (requireComplete) {
      errors.push(issue('capture-date-missing', 'capturedAt 必填：完整 check 需要实测日期（不晚于今天）；空草稿请先用 hashes 回填后再 check', { field: 'capturedAt' }));
    }
  } else if (!isValidDateNotFuture(record.capturedAt, today)) {
    errors.push(issue('capture-date-invalid', 'capturedAt 必须是真实存在的 YYYY-MM-DD，且不晚于今天', { field: 'capturedAt' }));
  }
  for (const key of ['scaleReferenceNote', 'bottomMissingReason']) {
    const v = record[key];
    if (v !== undefined && (typeof v !== 'string' || v.length > LIMITS.maxNoteLen)) {
      errors.push(issue('capture-field-invalid', `${key} 必须是不超过 ${LIMITS.maxNoteLen} 字符的字符串`, { field: key }));
    }
  }
  if (!isRecord(record.truth)) {
    errors.push(issue('capture-truth-invalid', 'truth 必须是对象 {level, source}', { field: 'truth' }));
  } else {
    forbiddenOverrideKeys(record.truth, new Set(['level', 'source']), 'truth', errors);
    const level = record.truth.level;
    const source = record.truth.source;
    if (level === 'none') {
      // 清点前：source 必须为空（空白草稿）或固定中性说明；不得预写独立实物来源。
      if (source !== '' && source !== PRE_COUNT_TRUTH_SOURCE) {
        errors.push(issue('capture-truth-source-invalid', 'truth.level=none 时 truth.source 只能为空字符串或照片预检中性说明；不得预写实物清点/独立来源', { field: 'truth.source' }));
      }
    } else if (level === 'part-bom' && source === POST_COUNT_TRUTH_SOURCE) {
      // 清点后：仅接受 shared.md 约定的手工清点来源，原样保留到 manifest。
    } else if (level === 'part-bom') {
      errors.push(issue('capture-truth-source-invalid', 'truth.level=part-bom 时 truth.source 必须逐字为 manual-count-from-physical-object（不得写合成/模型推导/其他来源）', { field: 'truth.source' }));
    } else {
      errors.push(issue('capture-truth-level-invalid', 'truth.level 只能是 none（清点前）或 part-bom（清点后，source=manual-count-from-physical-object）；照片预检不自动抬级', { field: 'truth.level' }));
    }
  }
  return { errors };
}

/** 校验 expectedDims / scaleReferenceNote：存在即必须有效。返回 {present, valid, dims?}。 */
function checkScale(record, errors, requireComplete) {
  const dims = record.expectedDims;
  if (!isRecord(dims)) {
    errors.push(issue('scale-dims-missing', 'expectedDims 必须是 {xStuds,zStuds,yPlates} 对象（未实测时保持三轴 null）', { field: 'expectedDims' }));
    return { present: false, valid: false };
  }
  const allowed = new Set(['xStuds', 'zStuds', 'yPlates']);
  for (const key of Object.keys(dims)) {
    // 不回显未知轴键名（可能含危险输入）。
    if (!allowed.has(key)) errors.push(issue('scale-dims-invalid', 'expectedDims 含协议之外的未知轴字段（未知键不回显）', { field: 'expectedDims' }));
  }
  const axisKeys = ['xStuds', 'zStuds', 'yPlates'];
  const anyNull = axisKeys.some((k) => dims[k] === null);
  const allNull = axisKeys.every((k) => dims[k] === null);
  if (anyNull && !allNull) {
    errors.push(issue('scale-dims-partial', 'expectedDims 三轴必须齐全（要么三轴都 null 未实测，要么三轴都为正数）：不写半截锚点', { field: 'expectedDims' }));
    return { present: true, valid: false };
  }
  if (allNull) {
    // 全 null 只在空草稿/hashes 阶段合法；完整 check 必须实测三轴（由 requireComplete 报 scale-measure-missing）。
    return { present: false, valid: false };
  }
  const validShape = axisKeys.every((k) => typeof dims[k] === 'number' && Number.isFinite(dims[k]) && dims[k] > 0);
  if (!validShape) {
    errors.push(issue('scale-dims-invalid', 'expectedDims 三轴必须是数值且 > 0（字符串尺寸非法）', { field: 'expectedDims' }));
    return { present: true, valid: false };
  }
  if (!nonEmpty(record.scaleReferenceNote)) {
    errors.push(issue('scale-note-missing', '填写 expectedDims 时必须同时填写实测 scaleReferenceNote（来源说明；合成推导/待测不算）', { field: 'scaleReferenceNote' }));
  }
  return { present: true, valid: true, dims: { xStuds: dims.xStuds, zStuds: dims.zStuds, yPlates: dims.yPlates } };
}

/**
 * 校验 review：四项布尔、复核匿名别名、真实格式日期。另核对复核日期不早于拍摄日期（若 capturedAt 已填）。
 */
function checkReview(photo, photoId, errors, today, capturedAt) {
  const label = `photos[${photoId}]`;
  const review = photo.review;
  if (!isRecord(review)) {
    errors.push(issue('review-missing', `${label} 缺少 review 对象（reviewer/date/subject/background/details/scale）`, { photoId }));
    return { fourPas: false, aliasOk: false, dateOk: false };
  }
  forbiddenOverrideKeys(review, KNOWN_REVIEW_KEYS, `${label}.review`, errors);
  const reviewer = review.reviewer;
  if (typeof reviewer !== 'string' || reviewer === '') {
    errors.push(issue('review-reviewer-missing', `${label} review.reviewer 必填（匿名别名，不写真实姓名）`, { photoId }));
  } else if (!REVIEWER_ALIAS_RE.test(reviewer)) {
    errors.push(issue('review-reviewer-invalid', `${label} review.reviewer 只允许 1..32 位字母/数字/下划线/连字符匿名别名（不得写真实姓名/路径）`, { photoId }));
  }
  const date = review.date;
  let dateOk = false;
  if (typeof date !== 'string' || date === '') {
    errors.push(issue('review-date-missing', `${label} review.date 必填（真实复核日期 YYYY-MM-DD）`, { photoId }));
  } else if (!isValidDateNotFuture(date, today)) {
    errors.push(issue('review-date-invalid', `${label} review.date 必须是真实存在的 YYYY-MM-DD 且不晚于今天（拒绝不存在的日历日与未来日期）`, { photoId }));
  } else {
    dateOk = true;
    if (typeof capturedAt === 'string' && capturedAt !== '' && date < capturedAt) {
      errors.push(issue('review-date-before-capture', `${label} review.date 早于 capturedAt：复核不能早于拍摄`, { photoId }));
      dateOk = false;
    }
  }
  const fours = ['subject', 'background', 'details', 'scale'];
  const fourPas = fours.every((key) => review[key] === true);
  if (!fourPas) {
    for (const key of fours) {
      if (review[key] !== true) {
        errors.push(issue('review-check-missing', `${label} review.${key} 未通过（必须为 true）：四项全过才算人工掩膜复核完成`, { photoId, check: key }));
      }
    }
  }
  return { fourPas, aliasOk: typeof reviewer === 'string' && REVIEWER_ALIAS_RE.test(reviewer), dateOk };
}

// ── 照片列表：结构、数量、重复、机位、掩膜 ──────────────────────────────────

const PHOTO_KINDS = new Set(['exterior', 'bottom', 'detail', 'manual']);
const PHOTO_ROLE_SET = new Set(PHOTO_ROLES);

/** `spread` / `spread_02` … 等平铺照：spread 可选步骤号。 */
const SPREAD_RE = /^spread(?:_\d{2})?$/;
const EXPLODE_RE = /^explode_\d{2}$/;

/**
 * 类别与槽匹配（kind/role 与 id 的语义）：
 *   flat_* / top → exterior + appearance；bottom → bottom + appearance；
 *   explode_XX / spread(_NN) → detail + exploded；closed/open → detail + detail 且仅 mechanism 类；
 *   追加证据照 → 必须 detail 类 + detail（不允许凭猜测 id 当机位照）。
 */
function checkKindRole(photo, photoId, cat, errors) {
  const { kind, role } = photo;
  if (!PHOTO_KINDS.has(kind)) {
    errors.push(issue('photo-kind-invalid', `photos[${photoId}] kind 必须是 exterior / bottom / detail / manual 之一`, { photoId }));
    return;
  }
  if (!PHOTO_ROLE_SET.has(role)) {
    errors.push(issue('photo-role-invalid', `photos[${photoId}] role 必须是 appearance / exploded / manual / detail 之一`, { photoId }));
    return;
  }
  if (photoId === TOP_ID) {
    if (kind !== 'exterior') errors.push(issue('photo-kind-role-mismatch', 'top 的 kind 必须是 exterior（顶视是外观而不是 bottom/detail）', { photoId }));
    if (role !== 'appearance') errors.push(issue('photo-kind-role-mismatch', 'top 的 role 必须是 appearance', { photoId }));
    return;
  }
  if (photoId === BOTTOM_ID) {
    if (kind !== 'bottom') errors.push(issue('photo-kind-role-mismatch', 'bottom 的 kind 必须是 bottom', { photoId }));
    if (role !== 'appearance') errors.push(issue('photo-kind-role-mismatch', 'bottom 的 role 必须是 appearance', { photoId }));
    return;
  }
  if (FLAT_REQUIRED.some(([id]) => id === photoId)) {
    if (kind !== 'exterior') errors.push(issue('photo-kind-role-mismatch', `${photoId} 是平视外观照，kind 必须是 exterior`, { photoId }));
    if (role !== 'appearance') errors.push(issue('photo-kind-role-mismatch', `${photoId} 的 role 必须是 appearance`, { photoId }));
    return;
  }
  if (MECHANISM_PHOTO_IDS.includes(photoId)) {
    if (kind !== 'detail') errors.push(issue('photo-kind-role-mismatch', `${photoId} 是机关开合照，kind 必须是 detail`, { photoId }));
    if (role !== 'detail') errors.push(issue('photo-kind-role-mismatch', `${photoId} 的 role 必须是 detail`, { photoId }));
    if (cat !== MECHANISM_CATEGORY) errors.push(issue('photo-category-mismatch', `${photoId} 只属于 mechanism 类：非 mechanism 槽不得登记机关开合照`, { photoId }));
    return;
  }
  if (EXPLODE_RE.test(photoId) || SPREAD_RE.test(photoId)) {
    if (kind !== 'detail') errors.push(issue('photo-kind-role-mismatch', `${photoId} 是拆解/平铺照，kind 必须是 detail`, { photoId }));
    if (role !== 'exploded') errors.push(issue('photo-kind-role-mismatch', `${photoId} 的 role 必须是 exploded`, { photoId }));
    return;
  }
  // 追加的拆解照/证据照：不接受猜测机位的 exterior/bottom。
  if (kind === 'exterior' || kind === 'bottom') {
    errors.push(issue('photo-unknown-id', `photos[${photoId}] 既不是固定机位 id 也不是拆解/平铺/机关 id：追加证据照必须是 detail 类，不得凭 id 当机位照`, { photoId }));
    return;
  }
  if (role !== 'detail') {
    errors.push(issue('photo-kind-role-mismatch', `photos[${photoId}] 是追加证据照，role 必须是 detail（禁止凭 id 代替姿态）`, { photoId }));
  }
}

/** 校验一张照片记录的对象形状（id、键集合、类型、路径）。返回 {ok, id}。 */
function checkPhotoShape(photo, index, errors, photoIds) {
  if (!isRecord(photo)) {
    errors.push(issue('photo-not-object', `photos[${index}] 必须是对象`));
    return { ok: false };
  }
  const id = photo.id;
  if (typeof id !== 'string' || !PHOTO_ID_RE.test(id) || id.includes('..')) {
    errors.push(issue('photo-id-invalid', `photos[${index}] 的 id 必须是 1..64 位安全标识符（字母/数字/点/下划线/连字符，不得含 .. 或路径）`));
    return { ok: false };
  }
  const label = `photos[${id}]`;
  forbiddenOverrideKeys(photo, KNOWN_PHOTO_KEYS, label, errors);
  if (photoIds.has(id)) errors.push(issue('photo-id-duplicate', `${label} id 在同一对象内重复：照片 id 必须唯一`, { photoId: id }));
  photoIds.add(id);

  for (const key of ['azimuth', 'elevation', 'roll']) {
    if (photo[key] !== null && !(typeof photo[key] === 'number' && Number.isFinite(photo[key]))) {
      errors.push(issue('photo-pose-invalid', `${label}.${key} 必须是有限数或 null（实测角度初始 null）`, { photoId: id }));
    }
  }
  if (typeof photo.poseSource !== 'string' || photo.poseSource.length > 64) {
    errors.push(issue('photo-pose-source-invalid', `${label}.poseSource 必须是字符串`, { photoId: id }));
  }
  if (typeof photo.sha256 !== 'string' || photo.sha256.length > 128) {
    errors.push(issue('photo-sha-invalid', `${label}.sha256 必须是字符串`, { photoId: id }));
  } else if (photo.sha256 !== '' && !SHA256_RE.test(photo.sha256)) {
    errors.push(issue('photo-sha-invalid', `${label}.sha256 必须是 64 位小写十六进制`, { photoId: id }));
  }
  if (typeof photo.maskReviewed !== 'boolean') {
    errors.push(issue('photo-mask-flag-invalid', `${label}.maskReviewed 必须是布尔值`, { photoId: id }));
  }
  return { ok: true, id };
}

// ── 机位容差检查（实测值，不默认相机角度） ───────────────────────────────────

/**
 * 校验实测机位：azimuth/elevation/roll 全实测（有限数）+ poseSource=measured +
 * 按 id 的方位/俯仰容差。roll 只要求有限且在合理角度范围（-360..360），不设 ±15° 硬否决。
 */
function checkPose(photo, photoId, errors) {
  const { azimuth: az, elevation: el, roll } = photo;
  const missing = [];
  if (typeof az !== 'number' || !Number.isFinite(az)) missing.push('azimuth');
  if (typeof el !== 'number' || !Number.isFinite(el)) missing.push('elevation');
  if (typeof roll !== 'number' || !Number.isFinite(roll)) missing.push('roll');
  if (missing.length) {
    errors.push(issue('photo-pose-missing', `photos[${photoId}] 缺实测机位 ${missing.join('/')}（初始 null 不是实测值；不得默认相机角度）`, { photoId, missing }));
    return;
  }
  if (!isAngleFinite(az) || !isAngleFinite(roll)) {
    errors.push(issue('photo-pose-invalid', `photos[${photoId}] azimuth/roll 超出 [-360,360] 的合理角度范围`, { photoId }));
    return;
  }
  if (!isElevation(el)) {
    errors.push(issue('photo-pose-invalid', `photos[${photoId}] elevation 必须在 -90..90 内`, { photoId }));
    return;
  }
  if (photo.poseSource !== 'measured') {
    errors.push(issue('photo-pose-not-measured', `photos[${photoId}].poseSource 必须是 measured（缺省、inferred、assumed 或空串都不算实测机位）`, { photoId }));
  }

  const normAz = ((az % 360) + 360) % 360;
  const flat = FLAT_REQUIRED.find(([id]) => id === photoId);
  if (flat) {
    const expected = flat[1];
    if (angularDiff(normAz, expected) > TOLERANCE.azimuthDeg + ANG_EPS) {
      errors.push(issue('photo-azimuth-out-of-tolerance', `photos[${photoId}] 方位角 ${fmt(az)}° 偏离期望 ${expected}° 超过容差 ±${TOLERANCE.azimuthDeg}°（docs/拍摄规范.md §3）`, { photoId }));
    }
    if (el < TOLERANCE.flatElevationMin - ANG_EPS || el > TOLERANCE.flatElevationMax + ANG_EPS) {
      errors.push(issue('photo-elevation-out-of-tolerance', `photos[${photoId}] 平视俯角 ${fmt(el)}° 不在 ${TOLERANCE.flatElevationMin}..${TOLERANCE.flatElevationMax}° 容差内（docs/拍摄规范.md §3 平视 -10..15°）`, { photoId }));
    }
    return;
  }
  if (photoId === TOP_ID) {
    if (el < TOLERANCE.topElevationMin - ANG_EPS || el > TOLERANCE.topElevationMax + ANG_EPS) {
      errors.push(issue('photo-elevation-out-of-tolerance', `photos[top] 俯角 ${fmt(el)}° 不在 ${TOLERANCE.topElevationMin}..${TOLERANCE.topElevationMax}° 容差内（docs/拍摄规范.md §3 顶视 70–90°）`, { photoId }));
    }
    return;
  }
  if (photoId === BOTTOM_ID) {
    if (el < TOLERANCE.bottomElevationMin - ANG_EPS || el > TOLERANCE.bottomElevationMax + ANG_EPS) {
      errors.push(issue('photo-elevation-out-of-tolerance', `photos[bottom] 俯角 ${fmt(el)}° 不在 ${TOLERANCE.bottomElevationMin}..${TOLERANCE.bottomElevationMax}° 容差内（底视 elevation ≈ -90°）`, { photoId }));
    }
    return;
  }
  // 机关开合 / explode / spread / 追加 detail：只要求实测角度与 measured（上面已检），不套固定机位容差。
}

// ── 覆盖度 ───────────────────────────────────────────────────────────────────

/** 五面及可选底面原因、至少一次拆解与平铺、机关类开闭。 */
function checkCoverage(record, photos, errors) {
  const cat = record.category;
  const byId = new Map(photos.filter(isRecord).map((p) => [p.id, p]));
  for (const [id] of FLAT_REQUIRED) {
    if (!byId.has(id)) errors.push(issue('coverage-flat-missing', `缺少必需机位 ${id}（五面：flat_0/flat_90/flat_180/flat_270/top）`, { photoId: id }));
  }
  if (!byId.has(TOP_ID)) errors.push(issue('coverage-top-missing', '缺少必需机位 top（顶视）', { photoId: TOP_ID }));

  const hasBottom = byId.has(BOTTOM_ID);
  const reason = typeof record.bottomMissingReason === 'string' ? record.bottomMissingReason.trim() : '';
  if (hasBottom && reason !== '') {
    errors.push(issue('bottom-reason-conflict', 'bottom 照片与 bottomMissingReason 不能同时成立：删掉底视行才写原因', { photoId: BOTTOM_ID }));
  }
  if (!hasBottom && reason === '') {
    errors.push(issue('bottom-missing-reason', '底视缺失时必须在 bottomMissingReason 写明原因（或补 bottom 照片）', { photoId: BOTTOM_ID }));
  }

  const explodeIds = photos.filter((p) => isRecord(p) && typeof p.id === 'string' && EXPLODE_RE.test(p.id)).map((p) => p.id);
  if (explodeIds.length === 0) errors.push(issue('coverage-explode-missing', '至少需要一张分层拆解照 explode_01（detail/exploded）'));
  else if (!explodeIds.includes('explode_01')) errors.push(issue('coverage-explode-missing', '拆解照必须从 explode_01 起（步骤号连续编号）'));
  const spreadIds = photos.filter((p) => isRecord(p) && typeof p.id === 'string' && SPREAD_RE.test(p.id)).map((p) => p.id);
  if (spreadIds.length === 0) errors.push(issue('coverage-spread-missing', '需要一张平铺照 spread（detail/exploded；可另加 spread_02..）'));

  if (cat === MECHANISM_CATEGORY) {
    for (const id of MECHANISM_PHOTO_IDS) {
      if (!byId.has(id)) errors.push(issue('coverage-mechanism-missing', `mechanism 类必须包含机关开合照 ${id}（detail/detail）`, { photoId: id }));
    }
  } else if (cat) {
    for (const id of MECHANISM_PHOTO_IDS) {
      if (byId.has(id)) errors.push(issue('coverage-mechanism-unexpected', `${id} 机关开合照只属于 mechanism 类`, { photoId: id }));
    }
  }
  if (photos.length > LIMITS.maxPhotos) {
    errors.push(issue('photo-count-too-large', `photos 数量 ${photos.length} 超过上限 ${LIMITS.maxPhotos}`));
  }
}

/** 掩膜复核：不能单凭 maskReviewed=true，也不能 flag 与 review 四项矛盾。 */
function checkMask(photo, photoId, reviewInfo, errors) {
  if (photo.maskReviewed === true && !reviewInfo.fourPas) {
    errors.push(issue('mask-reviewed-unproven', `photos[${photoId}].maskReviewed=true 但 review 四项未全通过：不得单凭布尔通过`, { photoId }));
  }
  if (photo.maskReviewed === false && reviewInfo.fourPas) {
    errors.push(issue('mask-flag-inconsistent', `photos[${photoId}] review 四项通过但 maskReviewed=false：二者矛盾`, { photoId }));
  }
  if (SCORING_KINDS.has(photo.kind) && photo.maskReviewed !== true) {
    errors.push(issue('mask-not-reviewed', `photos[${photoId}] kind=${photo.kind} 参与打分但 maskReviewed 不是 true：掩膜未人工复核`, { photoId }));
  }
}

// ── 元数据预检（不打开任何图片） ─────────────────────────────────────────────

/**
 * 第一阶段的纯元数据检查：顶层、槽绑定、尺度、photos 形状/重复/越权、kind/role、review、掩膜、机位、覆盖度、
 * 以及每张 file 的路径安全性（photos/<单层名>）与规范化。
 * 返回 { errors, record, cat, photos, validPhotos, reviewById, scale, pathByPhotoId }。
 * **不打开任何图片**：只要这里或第二步任何元数据检查有错，就完全不读照片。
 */
function preflightMetadata(slot, record, today, requireComplete = true) {
  const errors = [];
  const header = checkCaptureHeader(record, today, requireComplete);
  errors.push(...header.errors);
  const cat = CATEGORY_ORDER.includes(record.category) ? record.category : null;
  slotBindingCheck(slot.slotAbs, cat, record.slotId, errors);

  const scale = checkScale(record, errors, requireComplete);
  if (requireComplete && scale.present === false) {
    errors.push(issue('scale-measure-missing', 'expectedDims 三轴实测必填：完整 check 需要有效三轴实测和实物尺度来源（未实测请先采集，不能以全 null 通过）', { field: 'expectedDims' }));
  }

  const photos = Array.isArray(record.photos) ? record.photos : null;
  if (!photos) {
    errors.push(issue('photos-missing', 'photos 必须是数组'));
    return { errors, cat, photos: [], validPhotos: [], reviewById: new Map(), scale, pathByPhotoId: new Map() };
  }
  if (photos.length === 0) errors.push(issue('photos-empty', 'photos 不能为空'));
  if (photos.length > LIMITS.maxPhotos) errors.push(issue('photo-count-too-large', `photos 数量 ${photos.length} 超过上限 ${LIMITS.maxPhotos}`));

  const photoIds = new Set();
  photos.forEach((photo, i) => { checkPhotoShape(photo, i, errors, photoIds); });

  const validPhotos = photos.filter(isRecord);
  const reviewById = new Map();
  const pathByPhotoId = new Map();
  const normalizedPathCount = new Map();
  for (const photo of validPhotos) {
    if (typeof photo.id !== 'string' || !PHOTO_ID_RE.test(photo.id)) continue;
    if (cat) checkKindRole(photo, photo.id, cat, errors);
    reviewById.set(photo.id, checkReview(photo, photo.id, errors, today, record.capturedAt));
    checkMask(photo, photo.id, reviewById.get(photo.id), errors);
    checkPose(photo, photo.id, errors);

    // 路径解析：只接受 photos/<单层名>（兼容裸 x.png，规范为 photos/x.png）；错误一律不回显原始字符串。
    // 空 file 是尚未回填的占位：不是「完整 check」必拒的元数据错误——hashes 阶段需要它能返回缺口行；
    // 完整 check 由 checkCapture 在元数据阶段之后单独报 photo-file-invalid（见下方 blankFileRows）。
    if (photo.file === '') {
      pathByPhotoId.set(photo.id, { ok: false, blank: true });
      continue;
    }
    const parsed = parsePhotoPath(photo.file);
    if (!parsed.ok) {
      errors.push(issue('photo-file-invalid', `photos[${photo.id}].file 不安全：${parsed.msg}`, { photoId: photo.id }));
      pathByPhotoId.set(photo.id, { ok: false });
      continue;
    }
    pathByPhotoId.set(photo.id, parsed);
    if (normalizedPathCount.has(parsed.normalized)) {
      // 不拼接文件路径/文件名：只给已验证的安全照片 id（previousId 也是已校验的 id）。
      // 不拼接文件路径/文件名（可能带人名等可识别信息）：只给已校验的安全照片 id；文件名不回显。
      errors.push(issue('photo-file-duplicate', `photos[${photo.id}] 与 photos[${normalizedPathCount.get(parsed.normalized)}] 登记了同一个照片文件（重复文件名不回显）`, { photoId: photo.id }));
    } else {
      normalizedPathCount.set(parsed.normalized, photo.id);
    }
  }

  checkCoverage(record, validPhotos, errors);
  return { errors, cat, photos, validPhotos, reviewById, scale, pathByPhotoId };
}

// ── 文件检查（同步，只读登记文件，不遍历目录） ───────────────────────────────

function openPhotosDir(slotAbs, slotReal) {
  const child = lstatChild(slotAbs, slotReal, 'photos');
  if (!child.ok) {
    if (child.code === 'missing') return { ok: false, code: 'photos-dir-missing', msg: '槽目录缺少 photos/ 目录' };
    if (child.code === 'link' || child.code === 'case-alias') return { ok: false, code: 'photos-dir-link', msg: 'photos/ 不能是符号链接/junction/别名' };
    return { ok: false, code: 'photos-dir-unreadable', msg: 'photos/ 无法读取' };
  }
  if (!child.stat.isDirectory()) return { ok: false, code: 'photos-dir-invalid', msg: 'photos 必须是目录' };
  return { ok: true, abs: child.abs, real: child.real };
}

/**
 * 逐张登记照片：只取安全 basename（已解析）→ 单层 lstat（拒链接/junction）→ 带上限读取 →
 * 签名预检 → 子进程真实解码 → 计算 SHA-256。全部同步，不遍历目录。
 * fileResults[i] = { photoId, ok, sha256?, bytes?, format?, width?, height? }
 */
function inspectPhotoFiles(photosDirAbs, photosDirReal, fileRows, errors) {
  const results = [];
  for (const row of fileRows) {
    const { photoId, baseName } = row;
    const child = lstatChild(photosDirAbs, photosDirReal, baseName);
    if (!child.ok) {
      const code = child.code === 'link' || child.code === 'case-alias' ? 'photo-file-link' : child.code === 'missing' ? 'photo-file-missing' : 'photo-file-unreadable';
      errors.push(issue(code, child.code === 'link' || child.code === 'case-alias'
        ? `photos[${photoId}] 的原图指向 photos/ 之外的路径或别名（符号链接/junction/大小写别名拒绝）`
        : child.code === 'missing' ? `photos[${photoId}] 的原图不存在` : `photos[${photoId}] 的原图无法访问`, { photoId }));
      results.push({ photoId, ok: false }); continue;
    }
    if (!child.stat.isFile()) {
      errors.push(issue('photo-file-not-regular', `photos[${photoId}] 的原图不是普通文件（目录/设备等拒绝）`, { photoId }));
      results.push({ photoId, ok: false }); continue;
    }
    const read = readPlainFile(child.abs, LIMITS.maxPhotoBytes);
    if (!read.ok) {
      const code = read.code === 'link' ? 'photo-file-link'
        : read.code === 'too-large' ? 'photo-too-large'
          : read.code === 'empty' ? 'photo-empty'
            : 'photo-file-unreadable';
      errors.push(issue(code, `photos[${photoId}] 读取失败：${read.msg}`, { photoId }));
      results.push({ photoId, ok: false }); continue;
    }
    const ext = path.extname(baseName).toLowerCase();
    const declaredExt = ext === '.jpeg' || ext === '.jpg' ? 'jpeg' : 'png';
    const decoded = decodePhotoBuffer(read.buffer, declaredExt);
    if (!decoded.ok) {
      errors.push(issue(decoded.code, `photos[${photoId}] ${decoded.msg}`, { photoId }));
      results.push({ photoId, ok: false }); continue;
    }
    results.push({ photoId, ok: true, sha256: sha256(read.buffer), bytes: read.buffer.length, format: decoded.format, width: decoded.width, height: decoded.height });
  }
  return results;
}

/**
 * 摘要核对：缺失（空字符串）、修改（与磁盘不符）、同字节改名（两个 id 指向同一摘要）一律拒绝。
 */
function verifyDeclaredSha(photos, fileResults, errors) {
  const byId = new Map(fileResults.filter((r) => r.photoId).map((r) => [r.photoId, r]));
  const digestOwner = new Map();
  for (const r of fileResults) {
    if (!r.ok) continue;
    if (digestOwner.has(r.sha256)) {
      errors.push(issue('photo-duplicate-bytes', `photos[${r.photoId}] 与 photos[${digestOwner.get(r.sha256)}] 字节完全相同（同一张图换个名字）：每张需独立 SHA`, { photoId: r.photoId }));
    } else {
      digestOwner.set(r.sha256, r.photoId);
    }
  }
  for (const photo of photos) {
    if (!isRecord(photo) || typeof photo.id !== 'string') continue;
    const fresh = byId.get(photo.id);
    if (!fresh || !fresh.ok) continue;
    const declared = typeof photo.sha256 === 'string' ? photo.sha256 : '';
    if (declared === '') {
      errors.push(issue('photo-sha-missing', `photos[${photo.id}].sha256 未填写：先运行 hashes 取得计算摘要并人工回填，未回填不得通过 check`, { photoId: photo.id }));
    } else if (SHA256_RE.test(declared) && declared !== fresh.sha256) {
      errors.push(issue('photo-sha-mismatch', `photos[${photo.id}].sha256 与磁盘字节不一致（修改或同字节改名被拒）`, { photoId: photo.id }));
    }
  }
}

// ── manifest 组装 ────────────────────────────────────────────────────────────

/**
 * 组装单对象 brickkit-eval-dataset/1 清单（file 规范为相对槽目录的 photos/<文件名>）。
 * truth 原样保留捕获到的清点前/清点后状态：清点前仅补中性说明（不写回），清点后保留
 * manual-count-from-physical-object 供 49C 的 auditIntake 使用。
 */
function buildManifest(record, photos, reviewById, fileResults) {
  const freshById = new Map(fileResults.filter((r) => r.ok).map((r) => [r.photoId, r]));
  const outPhotos = photos.map((photo) => {
    const fresh = freshById.get(photo.id);
    const review = photo.review;
    const parsed = parsePhotoPath(photo.file);
    const entry = {
      id: photo.id,
      file: parsed.ok ? parsed.normalized : `photos/${photo.file}`,
      kind: photo.kind,
      role: photo.role,
      azimuth: photo.azimuth,
      elevation: photo.elevation,
      roll: photo.roll,
      poseSource: photo.poseSource,
      split: 'dev',
      sha256: fresh ? fresh.sha256 : photo.sha256,
      maskReviewed: photo.maskReviewed === true && Boolean(reviewById.get(photo.id)?.fourPas),
    };
    if (isRecord(review)) {
      entry.review = {
        reviewer: review.reviewer,
        date: review.date,
        subject: review.subject === true,
        background: review.background === true,
        details: review.details === true,
        scale: review.scale === true,
      };
    }
    return entry;
  });
  const object = {
    objectId: record.objectId,
    familyId: record.familyId,
    sourceType: record.sourceType,
    capturedAt: record.capturedAt,
    split: record.split,
    slotId: record.slotId,
    category: record.category,
    photos: outPhotos,
    truth: {
      level: record.truth.level,
      source: record.truth.level === 'none' && record.truth.source === '' ? PRE_COUNT_TRUTH_SOURCE : record.truth.source,
    },
  };
  if (isRecord(record.expectedDims) && ['xStuds', 'zStuds', 'yPlates'].every((k) => typeof record.expectedDims[k] === 'number')) {
    object.expectedDims = record.expectedDims;
  }
  if (nonEmpty(record.scaleReferenceNote)) object.scaleReferenceNote = record.scaleReferenceNote;
  if (nonEmpty(record.bottomMissingReason)) object.photoNotes = { bottomMissingReason: record.bottomMissingReason };
  return {
    schema: DATASET_SCHEMA,
    id: `dataset.phase49.slot.${record.slotId}`,
    note: 'Phase 49 开发槽预检产物（单对象）：只用于批次/清点准入，不声明清点/真值/盲测通过；仍须 49C 绑定双人双录与原图摘要。',
    createdAt: currentToday(),
    objects: [object],
  };
}

// ── 导出：checkCapture / hashPhotos ──────────────────────────────────────────

/**
 * 同步 checkCapture：完整预检单个开发槽。
 * 顺序：① 顶层/槽/尺度/照片元数据/路径/机位/掩膜/覆盖度（纯元数据，不打开任何图片）
 *       → ② 元数据有错：立即返回（不读任何图片）
 *       → ③ 无错才读 photos/ 内被登记的普通文件：解码、计算 SHA-256、校验摘要
 *       → ④ 复用 dataset.js 的验证/泄漏检查与 dataset-evidence.js 的来源/尺度判定。
 * @param {{slotDir?: string}} options
 * @returns {{ok:boolean, errors:Array<{code:string,msg:string,photoId?:string,field?:string}>, manifest:object|null, summary?:object}}
 */
export function checkCapture({ slotDir } = {}) {
  const today = currentToday();
  const slot = safeSlotDir(slotDir);
  if (!slot.ok) return { ok: false, errors: [issue(slot.code, slot.msg)], manifest: null };

  const cap = readCapture(slot.slotAbs, slot.slotReal);
  if (!cap.ok) return { ok: false, errors: [issue(cap.code, cap.msg)], manifest: null };
  const record = cap.record;

  // ① 纯元数据预检（不打开任何图片；check 阶段 requireComplete=true，空值不合法）
  const meta = preflightMetadata(slot, record, today, true);
  const errors = meta.errors;
  // 空 file 在完整 check 是必拒缺口（元数据阶段即报，不进入读取）。
  for (const photo of meta.validPhotos) {
    if (typeof photo.id !== 'string' || !PHOTO_ID_RE.test(photo.id)) continue;
    const p = meta.pathByPhotoId.get(photo.id);
    if (p && p.ok === false && p.blank === true) {
      errors.push(issue('photo-file-invalid', `photos[${photo.id}].file 为空（尚未回填）：请把带扩展名的照片放到 photos/ 并在 file 填 photos/<文件名>`, { photoId: photo.id }));
    }
  }
  if (errors.length > 0) return { ok: false, errors, manifest: null };

  // ② 仅元数据全过才读照片：photos/ 目录 + 登记文件
  const photosDir = openPhotosDir(slot.slotAbs, slot.slotReal);
  if (!photosDir.ok) {
    errors.push(issue(photosDir.code, photosDir.msg));
    return { ok: false, errors, manifest: null };
  }
  const fileRows = [];
  for (const photo of meta.validPhotos) {
    const parsed = meta.pathByPhotoId.get(photo.id);
    if (parsed && parsed.ok) fileRows.push({ photoId: photo.id, baseName: parsed.baseName });
  }
  const fileResults = inspectPhotoFiles(photosDir.abs, photosDir.real, fileRows, errors);
  verifyDeclaredSha(meta.validPhotos, fileResults, errors);
  if (errors.length > 0) return { ok: false, errors, manifest: null };

  // ③ 复用 dataset.js 的验证/泄漏检查与 dataset-evidence.js 的来源/尺度判定
  const manifest = buildManifest(record, meta.validPhotos, meta.reviewById, fileResults);
  const validation = validateDataset(manifest);
  for (const e of validation.errors) errors.push(issue(`dataset:${e.code}`, `复用 dataset 校验未通过：${e.msg}`, { field: e.path }));
  const leakage = detectGroupLeakage(manifest);
  for (const l of leakage.leaks) errors.push(issue(`dataset:${l.code}`, `复用分组泄漏检查未通过：${l.detail}`));
  const evidence = buildEvidenceReport(manifest);
  const obj = evidence.objects[0];
  if (!obj || obj.sourceType !== 'real-photo') errors.push(issue('source-type-invalid', 'manifest 对象来源不是 real-photo'));
  if (meta.scale.valid && obj && !(obj.scaleAnchor.valid && obj.scaleAnchor.sourceKind === 'physical-measure')) {
    errors.push(issue('scale-source-not-physical', 'scaleReferenceNote 未被 dataset-evidence 判为实物实测来源（合成推导/否定待测/未注明一律不算）', { field: 'scaleReferenceNote' }));
  }
  // 清点后（part-bom + manual-count…）必须是独立实物证据类别；否则来源类型不合格。
  if (record.truth.level === 'part-bom' && obj && obj.evidenceClass !== 'independent-evidence') {
    errors.push(issue('independent-source-not-accepted', 'truth.level=part-bom 时 dataset-evidence 判定为独立实物证据失败（来源类型不合格）', { field: 'truth.source' }));
  }
  if (errors.length > 0) return { ok: false, errors, manifest: null };

  const scoring = meta.validPhotos.filter((p) => SCORING_KINDS.has(p.kind));
  const reviewed = scoring.filter((p) => p.maskReviewed === true);
  return {
    ok: true,
    errors: [],
    manifest,
    summary: buildPublicSummary(record, meta.validPhotos, scoring, reviewed, record.truth.level),
  };
}

/**
 * CLI 成功时的公开摘要（脱敏）：只保留 schema / slotId / 类别 / 必要统计 / truthLevel。
 * 不含审核别名（reviewer）、objectId/familyId 等可识别身份、相对文件路径或
 * scaleReferenceNote / bottomMissingReason 等自由文本。完整 manifest 只在 checkCapture 的返回值里。
 */
function buildPublicSummary(record, photos, scoring, reviewed, truthLevel) {
  return {
    schema: CHECK_SCHEMA,
    slotId: DEV_SLOT_RE.test(typeof record.slotId === 'string' ? record.slotId : '') ? record.slotId : null,
    category: CATEGORY_ORDER.includes(record.category) ? record.category : null,
    photos: photos.length,
    scoringPhotos: scoring.length,
    maskReviewed: reviewed.length,
    hasBottom: photos.some((p) => isRecord(p) && p.id === BOTTOM_ID),
    truthLevel: truthLevel === 'part-bom' ? 'part-bom' : 'none',
    note: '预检通过只表示结构、协议与照片字节可读性成立；不声明清点/真值/盲测通过。',
  };
}

/** 读取 capture.json（带大小上限；lstat 拒链接；顶层必须是对象）。 */
function readCapture(slotAbs, slotReal) {
  const child = lstatChild(slotAbs, slotReal, 'capture.json');
  if (!child.ok) {
    if (child.code === 'missing') return { ok: false, code: 'capture-missing', msg: '槽目录缺少 capture.json' };
    if (child.code === 'link' || child.code === 'case-alias') return { ok: false, code: 'capture-link', msg: 'capture.json 不能是符号链接/junction/别名' };
    return { ok: false, code: 'capture-unreadable', msg: 'capture.json 无法读取' };
  }
  if (!child.stat.isFile()) return { ok: false, code: 'capture-not-regular', msg: 'capture.json 不是普通文件' };
  if (child.stat.size > LIMITS.maxCaptureBytes) return { ok: false, code: 'capture-too-large', msg: 'capture.json 过大' };
  let raw;
  try { raw = fs.readFileSync(child.abs, 'utf8'); } catch { return { ok: false, code: 'capture-unreadable', msg: 'capture.json 无法读取' }; }
  let record;
  try { record = JSON.parse(raw); } catch { return { ok: false, code: 'capture-json-invalid', msg: 'capture.json 不是合法 JSON' }; }
  return { ok: true, record };
}

/**
 * hashes：只打印安全 id 与计算摘要（不改记录）。初次未填实测值也可运行；
 * 顺序与 check 一致：先做全部行元数据/路径/重复检查，未通过不得打开任何图片；
 * 只接受显式 dev/real-photo 的 capture.json，且只读 photos/ 内的登记普通文件（不遍历）。
 */
export function hashPhotos({ slotDir } = {}) {
  const errors = [];
  const slot = safeSlotDir(slotDir);
  if (!slot.ok) return { ok: false, schema: HASHES_SCHEMA, errors: [issue(slot.code, slot.msg)], hashes: [] };
  const cap = readCapture(slot.slotAbs, slot.slotReal);
  if (!cap.ok) return { ok: false, schema: HASHES_SCHEMA, errors: [issue(cap.code, cap.msg)], hashes: [] };
  const record = cap.record;
  if (!isRecord(record) || record.split !== 'dev' || record.sourceType !== 'real-photo') {
    return { ok: false, schema: HASHES_SCHEMA, errors: [issue('capture-not-explicit-dev', 'hashes 只接受显式开发槽（split=dev, sourceType=real-photo）')], hashes: [] };
  }
  if (!Array.isArray(record.photos)) {
    return { ok: false, schema: HASHES_SCHEMA, errors: [issue('photos-missing', 'photos 必须是数组')], hashes: [] };
  }
  // ① 元数据：与 check 相同的预检，但只保留「会阻断回填的硬错误」（split/source、schema、photos 形状、
  //    id/键集合越权、路径安全问题）；空草稿尚未填写的 review/机位/掩膜/尺度/日期/身份不是哈希回填的前提。
  //    一旦有硬错误立即返回，绝不进入读取阶段。
  const meta = preflightMetadata(slot, record, currentToday(), false);
  const HARD = new Set([
    'capture-not-object', 'capture-schema-invalid', 'capture-slot-id-invalid', 'capture-category-invalid',
    'capture-split-not-dev', 'capture-source-not-real-photo', 'capture-override-forbidden', 'capture-unknown-field',
    'capture-truth-invalid', 'capture-truth-level-invalid', 'capture-truth-source-invalid', 'capture-field-invalid',
    'capture-identity-invalid', 'capture-date-invalid', 'photos-missing', 'photos-empty', 'photo-count-too-large',
    'photo-not-object', 'photo-id-invalid', 'photo-id-duplicate', 'photo-kind-invalid', 'photo-role-invalid',
    'photo-kind-role-mismatch', 'photo-category-mismatch', 'photo-unknown-id', 'photo-pose-invalid',
    'photo-pose-source-invalid', 'photo-sha-invalid', 'photo-mask-flag-invalid', 'photo-file-invalid',
    'photo-file-duplicate', 'scale-dims-invalid', 'scale-dims-missing', 'scale-dims-partial', 'scale-note-missing',
    'scale-source-not-physical', 'slot-id-invalid', 'slot-layout-invalid', 'slot-id-mismatch', 'slot-not-in-plan',
    'category-slot-mismatch', 'plan-link', 'plan-not-regular', 'plan-too-large', 'plan-unreadable', 'plan-json-invalid',
    'plan-invalid', 'plan-slot-duplicate', 'plan-category-invalid',
    'capture-identity-missing', 'capture-date-missing', 'scale-measure-missing',
    'coverage-flat-missing', 'coverage-top-missing', 'coverage-explode-missing', 'coverage-spread-missing',
    'coverage-mechanism-missing', 'coverage-mechanism-unexpected', 'bottom-missing-reason', 'bottom-reason-conflict',
  ]);
  const hardErrors = meta.errors.filter((e) => HARD.has(e.code));
  if (hardErrors.length > 0) return { ok: false, schema: HASHES_SCHEMA, errors: hardErrors, hashes: [] };
  const rows = [];
  for (const photo of meta.validPhotos) {
    const parsed = meta.pathByPhotoId.get(photo.id);
    if (!parsed || !parsed.ok) {
      if (parsed && parsed.blank === true) rows.push({ photoId: photo.id, ok: false, code: 'photo-file-invalid', declared: typeof photo.sha256 === 'string' ? photo.sha256 : '' });
      continue;
    }
    rows.push({ photoId: photo.id, ok: true, baseName: parsed.baseName, normalized: parsed.normalized, declared: typeof photo.sha256 === 'string' ? photo.sha256 : '' });
  }
  // ② 元数据全过才读照片
  const photosDir = openPhotosDir(slot.slotAbs, slot.slotReal);
  if (!photosDir.ok) {
    return { ok: false, schema: HASHES_SCHEMA, errors: [issue(photosDir.code, photosDir.msg)], hashes: [] };
  }
  const hashes = [];
  const seenBytes = new Map();
  for (const row of rows) {
    if (row.ok === false) {
      hashes.push({ id: row.photoId, ok: false, code: row.code });
      continue;
    }
    const child = lstatChild(photosDir.abs, photosDir.real, row.baseName);
    if (!child.ok || !child.stat.isFile()) {
      hashes.push({ id: row.photoId, ok: false, code: !child.ok ? (child.code === 'link' || child.code === 'case-alias' ? 'photo-file-link' : 'photo-file-missing') : 'photo-file-not-regular' });
      continue;
    }
    const read = readPlainFile(child.abs, LIMITS.maxPhotoBytes);
    if (!read.ok) {
      hashes.push({ id: row.photoId, ok: false, code: read.code === 'too-large' ? 'photo-too-large' : read.code === 'empty' ? 'photo-empty' : 'photo-file-unreadable' });
      continue;
    }
    const digest = sha256(read.buffer);
    if (seenBytes.has(digest)) {
      errors.push(issue('photo-duplicate-bytes', `照片 ${row.photoId} 与 ${seenBytes.get(digest)} 字节相同（每张需独立 SHA）`, { photoId: row.photoId }));
    } else {
      seenBytes.set(digest, row.photoId);
    }
    hashes.push({ id: row.photoId, ok: true, sha256: digest, declaredMatches: row.declared === digest });
  }
  return {
    ok: errors.length === 0,
    schema: HASHES_SCHEMA,
    errors,
    slotId: typeof record.slotId === 'string' && DEV_SLOT_RE.test(record.slotId) ? record.slotId : null,
    hashes,
    note: 'hashes 只打印安全 id、SHA-256 与状态，不修改 capture.json；请人工把 sha256 回填到对应照片记录后再运行 check。',
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const USAGE = `用法：
  node tools/physical-capture.mjs check  --slot <单个开发槽目录>
  node tools/physical-capture.mjs hashes --slot <单个开发槽目录>
  node tools/physical-capture.mjs --help

check  完整预检单个开发槽（协议/路径/照片解码/摘要/机位/掩膜/尺度/覆盖度），输出单对象清单或错误 JSON。
hashes 只打印每张照片的安全 id 与 SHA-256（供人工回填），不改记录；初次未填摘要也可运行。
两者只读：不写回、不遍历目录、不读留出内容、不打印原图或本地路径。`;

/** 给 Windows 特殊文件名保留名在 JSON 报错里做风险摘要：不把原样输入或它的扩展名外观拼进错误信息。 */
/** 把带敏感值的错误消息折成通用消息：未知 key、危险输入、路径一律不回显。 */
function genericError(msg, detail) {
  return issue('usage-invalid', msg, detail === undefined ? {} : { detail });
}

function emitJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function cliUsageError(msg) {
  emitJson({ ok: false, errors: [genericError(msg)], usage: USAGE });
  return 2;
}

function cliMain() {
  // 用法错误也返回通用 {ok:false,errors:[{code,msg}]} JSON、exit 2；不回显未知命令/未知选项/缺参时用户给的原文。
  // 单独 --help 仍退出 0。
  const argv = process.argv.slice(2);
  const first = argv[0];
  // 只有单独 --help / -h / help（无其它参数）才退出 0；help 混用其它选项按用法错误 exit 2。
  if (first === '--help' || first === '-h' || first === 'help') {
    if (argv.length === 1) {
      console.log(USAGE);
      return 0;
    }
    process.stderr.write(JSON.stringify({ ok: false, errors: [genericError('--help 不能与其它参数混用；请单独使用 --help')] }) + '\n');
    return 2;
  }
  if (first === undefined || first === '') {
    process.stderr.write(JSON.stringify({ ok: false, errors: [genericError('缺少命令（check 或 hashes），或使用 --help')] }) + '\n');
    return 2;
  }
  // 命令只接受 check / hashes；绝不回显未知命令原文。
  if (first !== 'check' && first !== 'hashes') {
    process.stderr.write(JSON.stringify({ ok: false, errors: [genericError('未知命令（只支持 check 或 hashes；--help 可看用法）')] }) + '\n');
    return 2;
  }
  // 第二段起只接受 --slot <目录>；绝不回显未知选项或值原文。
  const rest = argv.slice(1);
  let slot = null;
  let slotSeen = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--slot') {
      if (slotSeen) { process.stderr.write(JSON.stringify({ ok: false, errors: [genericError('重复的参数：--slot')] }) + '\n'); return 2; }
      slotSeen = true;
      const value = rest[++i];
      if (value === undefined || value.startsWith('--')) {
        process.stderr.write(JSON.stringify({ ok: false, errors: [genericError('--slot 缺少目录值')] }) + '\n');
        return 2;
      }
      slot = value;
      continue;
    }
    process.stderr.write(JSON.stringify({ ok: false, errors: [genericError('未知参数（只接受 --slot <单个开发槽目录>；--help 可看用法）')] }) + '\n');
    return 2;
  }
  if (!slotSeen) {
    process.stderr.write(JSON.stringify({ ok: false, errors: [genericError(`${first} 需要 --slot <单个开发槽目录>`)] }) + '\n');
    return 2;
  }
  if (first === 'hashes') {
    const out = hashPhotos({ slotDir: slot });
    emitJson(out);
    return out.ok ? 0 : 2;
  }
  const out = checkCapture({ slotDir: slot });
  if (out.ok) {
    // CLI 成功只输出 {ok:true, errors:[], summary}：完整 manifest 只保留在 checkCapture 返回值里（供 C 内部导入），
    // 不把照片文件名、审核别名、自由文本或可识别对象/家族打印到终端。
    emitJson({ ok: true, errors: [], summary: out.summary });
    return 0;
  }
  // 失败兼容：ok:false, errors（脱敏）, manifest:null。
  emitJson({ ok: false, errors: out.errors, manifest: null });
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = cliMain();
}
