// 照片会话的持久化状态层（W2）：把 work/<sessionId>/ 下的模型、照片、纠正、产物统一成
// 可重启恢复的状态。这里只做文件系统读写与版本判定，不监听端口、不解析 CLI 参数、不执行命令。
//
// 关键口径（docs/photo-session-api.md 有完整字段说明）：
//   · 模型版本 = { n, sha }。sha 是「解析后 JSON 的稳定哈希」（键序/空白不影响），
//     n 是持久化计数，只有稳定哈希变化才 +1；重启不会归 1。
//   · 照片版本 = { version, hash }。hash 由照片内容 sha256 的排序集合算出，改名不产生新版本；
//     上传按内容 sha256 去重，同内容不重复落盘。
//   · 纠正 append-only 到 corrections.ndjson，带 idempotencyKey；处理结果写在
//     corrections.resolution.ndjson。GET 时合并，队列中的纠正只能标 queued/running，
//     没有 resolution 行就绝不会变成 applied。
//   · 产物登记在 state.json，绑定创建时（或任务入队时）的模型/照片版本；当前版本不一致即
//     stale，服务端拒绝把旧产物当新结果下载。
//   · 所有 JSON 状态用「同目录临时文件 + fsync + rename」原子替换。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  deriveCorrectionEffectiveness, resolveInheritedFlags, summarizeEffectiveness,
} from './correction-effectiveness.js';

export const SESSION_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
// `superseded` = 调用方显式确认「该修改已被后续版本取代」（不阻断交付，也不改写历史 applied）。
export const RESOLUTION_STATUSES = new Set(['applied', 'rejected', 'needs-photo', 'wontfix', 'superseded']);
export const CORRECTION_STATES = new Set(['open', 'queued', 'running', 'applied', 'rejected', 'needs-photo', 'wontfix', 'superseded']);
export const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
export const STATE_SCHEMA = 'photo-session-state/1';
export const SNAPSHOT_SCHEMA = 'photo-session/1';
export const PHOTO_NAME_RE = /^[^/\\\u0000-\u001f\u007f][^/\\\u0000-\u001f\u007f]{0,127}$/;

/** 带机器可读 code / HTTP status 的会话错误；CLI 与 HTTP 共用。 */
export class SessionError extends Error {
  constructor(code, message, { status = 400, details = null } = {}) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// ---------------------------------------------------------------- 通用工具

/** 稳定 JSON 序列化：对象键排序、数组保序；用于「同一内容不同排版 → 同一哈希」。 */
export function stableStringify(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'bigint') return JSON.stringify(`${value}n`);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined && typeof value[k] !== 'function' && typeof value[k] !== 'symbol')
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return 'null'; // undefined / function / symbol
}

export const sha256Bytes = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const sha256Text = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
export const stableHash = (value) => sha256Text(stableStringify(value));
export const shortSha = (sha) => (typeof sha === 'string' ? sha.slice(0, 8) : null);

/** 照片集合哈希：只看内容 sha256 的排序集合，因此改名/重排不产生新照片版本。 */
export function photoSetHash(files) {
  const shas = (Array.isArray(files) ? files : [])
    .map((f) => (typeof f === 'string' ? f : f && f.sha256))
    .filter((s) => typeof s === 'string' && s);
  return sha256Text([...new Set(shas)].sort().join('\n'));
}

function sleepMs(ms) {
  // 同步小睡，仅用于 Windows 上 rename 被占用时的短重试。
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

/** 同目录临时文件 + fsync + rename 的原子写；跨平台（Windows rename 为替换语义）。 */
export function writeFileAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(file);
  const tmp = path.join(dir, `.${base}.${process.pid}.${Date.now().toString(36)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, buf);
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync，忽略 */ }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  let lastErr = null;
  for (let i = 0; i < 6; i += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES', 'EEXIST'].includes(err.code)) break;
      sleepMs(10 * (i + 1));
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* 清理失败不掩盖主错误 */ }
  throw lastErr;
}

/** append-only 行式落盘（纠正/处理结果），写完 fsync。 */
export function appendJsonLine(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeFileSync(fd, `${JSON.stringify(obj)}\n`);
    try { fs.fsyncSync(fd); } catch { /* ignore */ }
  } finally {
    fs.closeSync(fd);
  }
}

/** 相对路径必须落在 baseDir 内（拒绝绝对路径、..、NUL）。 */
export function resolveInside(baseDir, relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) {
    throw new SessionError('invalid-path', '路径无效');
  }
  if (path.isAbsolute(relPath)) {
    throw new SessionError('invalid-path', '只接受相对会话目录的路径');
  }
  const base = path.resolve(baseDir);
  const abs = path.resolve(base, relPath);
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SessionError('invalid-path', '路径越出会话目录');
  }
  return abs;
}

/**
 * 校验调用方声明的输入版本。
 * `undefined` = 不关心；`null` = 期望「没有该输入」；字符串 = 必须精确相等。
 * 不一致抛 version-conflict(409)，details 同时给出期望值与当前值。
 */
export function assertExpectVersions(versions, expect) {
  if (!expect || typeof expect !== 'object' || Array.isArray(expect)) return;
  const allowed = new Set(['modelSha', 'photoHash']);
  const unknown = Object.keys(expect).filter((k) => !allowed.has(k));
  if (unknown.length) {
    throw new SessionError('bad-request', `expect 只接受 modelSha / photoHash，收到：${unknown.join(', ')}`);
  }
  const modelBad = 'modelSha' in expect && expect.modelSha !== versions.model.sha;
  const photoBad = 'photoHash' in expect && expect.photoHash !== versions.photos.hash;
  if (modelBad || photoBad) {
    throw new SessionError('version-conflict', '声明的模型/照片版本与当前会话不一致', {
      status: 409,
      details: {
        expected: { modelSha: expect.modelSha ?? null, photoHash: expect.photoHash ?? null },
        current: { modelSha: versions.model.sha, photoHash: versions.photos.hash },
      },
    });
  }
}

export function isInside(baseDir, absPath) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(absPath));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Windows 设备名（含带扩展名形式，如 CON.png）在 NTFS 上是保留字：写进去会被重定向到设备，
// 造成「索引登记两条不同 sha 的记录，却指向同一个文件」的幽灵条目（独立审查 B10 实测）。
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// Windows 文件名非法字符。`:` 还会开启 NTFS 备用数据流（a.png:hidden.jpg），rename 会抛 EINVAL。
const WINDOWS_ILLEGAL = /[<>:"|?*\u0000-\u001f\u007f]/;

/** 上传文件名白名单：拒绝任何路径分隔符（不做静默剥离），只接受纯 basename。 */
export function sanitizePhotoName(raw) {
  const value = String(raw == null ? '' : raw);
  // 先看原始入参：带 / 或 \ 一律拒绝，避免 "..\\x.png" 被剥成 "x.png" 后静默通过。
  if (value.includes('/') || value.includes('\\')) return null;
  // 不做任何静默清洗：含 Windows 非法字符、首尾空白、保留设备名一律拒绝，
  // 否则底层 rename 会抛 EINVAL 变成 500，或在 Windows 上把文件写进设备命名空间。
  if (WINDOWS_ILLEGAL.test(value)) return null;
  if (!value || value !== value.trim()) return null;
  const base = value;
  if (base.startsWith('.') || !PHOTO_NAME_RE.test(base)) return null;
  if (base.endsWith('.')) return null;
  const stem = base.includes('.') ? base.slice(0, base.indexOf('.')) : base;
  // Windows 会静默裁掉每个路径分量尾部的空格/点，`CON .png` 实际落到 `CON`：stem 再做一次严格校验。
  if (/[ .]$/.test(stem)) return null;
  if (WINDOWS_RESERVED_NAME.test(stem)) return null;
  if (!IMAGE_EXT.has(path.extname(base).toLowerCase())) return null;
  return base;
}

/** 魔数嗅探：扩展名是图片但字节不是，直接 415，避免把任意文件当照片存下来。 */
export function sniffImage(buf, ext) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  const e = String(ext || '').toLowerCase();
  if (e === '.png') {
    return buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (e === '.jpg' || e === '.jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (e === '.webp') {
    return buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

const statSig = (file) => {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}:${s.ino || 0}`;
  } catch {
    return '0:0:0';
  }
};

const relPosix = (root, file) => path.relative(root, file).split(path.sep).join('/');

function pidAliveLoose(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === 'EPERM'; }
}

/** 简单的跨进程互斥锁（同目录 lock 文件 + wx 抢占）。仅用于「读-改-追加」这类短临界区。 */
export function withFileLock(lockFile, fn) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + 5000;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // 崩溃遗留的锁：持有者 pid 已不存活就立刻清掉；pid 不可读（内容没写全）时用 10s 陈旧兜底。
      // 注意：pid 存活时**不**按年龄抢锁，否则长临界区会被别的进程误判为僵尸锁而破坏互斥。
      let stale = false;
      let ownerPid = null;
      try {
        const raw = fs.readFileSync(lockFile, 'utf8').trim();
        ownerPid = Number.parseInt(raw, 10);
        const st = fs.statSync(lockFile);
        if (Number.isInteger(ownerPid) && ownerPid > 0) {
          // 本进程自己的遗留锁（unlink 失败）必然无人在用：withFileLock 是同步的，不存在进程内并发。
          stale = ownerPid === process.pid || !pidAliveLoose(ownerPid);
        } else {
          stale = Date.now() - st.mtimeMs > 2000;
        }
      } catch {
        // 锁刚好被释放，继续重试
      }
      if (stale) {
        try { fs.unlinkSync(lockFile); } catch { /* 别人先删了 */ }
        continue;
      }
      if (Date.now() > deadline) {
        throw new SessionError('lock-timeout', `等待会话写锁超时：${path.basename(lockFile)}`, { status: 503 });
      }
      sleepMs(5);
    }
  }
  try {
    fs.writeSync(fd, `${process.pid}\n`);
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
  }
}

function readJsonLines(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { rows: [], invalid: 0, lines: 0 }; }
  const lines = text.split('\n');
  const rows = [];
  let invalid = 0;
  let count = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    count += 1;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return { rows, invalid, lines: count };
}

function normalizeModelVersion(v) {
  if (!v || typeof v !== 'object') return null;
  const n = Number.isInteger(v.n) && v.n >= 0 ? v.n : null;
  const sha = typeof v.sha === 'string' ? v.sha : null;
  return { n, sha };
}

function normalizePhotoVersion(v) {
  if (!v || typeof v !== 'object') return null;
  const version = Number.isInteger(v.version) && v.version >= 0 ? v.version : null;
  const hash = typeof v.hash === 'string' ? v.hash : null;
  return { version, hash };
}

function normalizeStr(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!s || s.length > max) return null;
  return s;
}

// ---------------------------------------------------------------- 会话存储

/**
 * @param {object} opts
 * @param {string} opts.root 仓库根（绝对路径）
 * @param {string} opts.sessionId 会话 id，[a-z0-9][a-z0-9._-]{0,63}
 * @param {() => string} [opts.now] 时间源（测试可注入）
 * @param {Console} [opts.log]
 */
export function createSessionStore({ root, sessionId, now = () => new Date().toISOString(), log = console } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new SessionError('invalid-root', 'root 必须是绝对路径');
  }
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw new SessionError('invalid-session', '会话 id 只允许字母数字与 . _ -（1–64 字符，且不以符号开头）');
  }
  const rootDir = path.resolve(root);
  const sessionDir = path.join(rootDir, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const modelFile = path.join(sessionDir, 'model.brick.json');
  const statusFile = path.join(sessionDir, 'status.json');
  const correctionFile = path.join(sessionDir, 'corrections.ndjson');
  const resolutionFile = path.join(sessionDir, 'corrections.resolution.ndjson');
  const stateFile = path.join(sessionDir, 'state.json');
  const correctionLockFile = path.join(sessionDir, '.corrections.lock');
  fs.mkdirSync(photosDir, { recursive: true });

  let state = loadState();
  // 进程内写模型/照片（同进程的 harness 或测试）不会靠 statSig 对比发现变化（缓存已被自己刷新），
  // 因此 store 主动通知监听者；跨进程写入仍由轮询的 statSig 发现。
  const changeHooks = new Set();
  const notifyChange = (kind) => {
    for (const fn of changeHooks) {
      try { fn(kind); } catch { /* 监听者异常不影响写盘 */ }
    }
  };
  // 内存缓存：文件签名 → 已算过的 sha，避免每秒轮询都重读大文件。
  const modelCache = { sig: null, sha: null, present: false, parseOk: false, error: null };
  const photoCache = { sig: null, shaByFile: new Map() };

  function defaultState() {
    return {
      schemaVersion: STATE_SCHEMA,
      sessionId,
      createdAt: now(),
      updatedAt: now(),
      model: null, // { n, sha, bytes, parseOk, updatedAt, file }
      // 模型版本号高水位：模型文件被删除后 state.model 归 null，但 n 不能因此回退，
      // 否则删掉再写回会让版本从 1 重新数（违背「重启不归 1」的同一口径）。
      modelMaxN: 0,
      photos: { version: 0, hash: photoSetHash([]), count: 0, files: [], updatedAt: now() },
      corrections: { seq: 0, version: 0 },
      artifacts: [],
      artifactSeq: 0,
    };
  }

  function normalizeState(raw) {
    const s = defaultState();
    s.createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : s.createdAt;
    s.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : s.updatedAt;
    if (raw.model && typeof raw.model === 'object' && typeof raw.model.sha === 'string') {
      s.model = {
        n: Number.isInteger(raw.model.n) && raw.model.n >= 0 ? raw.model.n : 0,
        sha: raw.model.sha,
        bytes: Number.isInteger(raw.model.bytes) ? raw.model.bytes : 0,
        parseOk: raw.model.parseOk !== false,
        updatedAt: typeof raw.model.updatedAt === 'string' ? raw.model.updatedAt : s.updatedAt,
        file: 'model.brick.json',
      };
    }
    s.modelMaxN = Math.max(
      Number.isInteger(raw.modelMaxN) && raw.modelMaxN >= 0 ? raw.modelMaxN : 0,
      s.model?.n ?? 0,
    );
    const p = raw.photos && typeof raw.photos === 'object' ? raw.photos : {};
    s.photos = {
      version: Number.isInteger(p.version) && p.version >= 0 ? p.version : 0,
      hash: typeof p.hash === 'string' ? p.hash : photoSetHash([]),
      count: Number.isInteger(p.count) && p.count >= 0 ? p.count : 0,
      files: Array.isArray(p.files)
        ? p.files.filter((f) => f && typeof f.file === 'string' && typeof f.sha256 === 'string')
          .map((f) => ({ file: f.file, sha256: f.sha256, bytes: Number.isInteger(f.bytes) ? f.bytes : 0, uploadedAt: typeof f.uploadedAt === 'string' ? f.uploadedAt : s.updatedAt }))
        : [],
      updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : s.updatedAt,
    };
    const c = raw.corrections && typeof raw.corrections === 'object' ? raw.corrections : {};
    s.corrections = {
      seq: Number.isInteger(c.seq) && c.seq >= 0 ? c.seq : 0,
      version: Number.isInteger(c.version) && c.version >= 0 ? c.version : 0,
    };
    s.artifacts = Array.isArray(raw.artifacts)
      ? raw.artifacts.filter((a) => a && typeof a.id === 'string' && typeof a.file === 'string' && typeof a.sha256 === 'string')
      : [];
    s.artifactSeq = Number.isInteger(raw.artifactSeq) && raw.artifactSeq >= 0 ? raw.artifactSeq : s.artifacts.length;
    return s;
  }

  function loadState() {
    let text = null;
    try {
      text = fs.readFileSync(stateFile, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') log?.warn?.(`[session-store] 读取 state.json 失败：${err.message}`);
    }
    if (text !== null) {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== STATE_SCHEMA) {
          throw new Error(`schemaVersion 不是 ${STATE_SCHEMA}`);
        }
        return normalizeState(parsed);
      } catch (err) {
        // 不静默覆盖：先留档再按磁盘现状重建，避免版本历史悄悄丢失。
        const backup = `${stateFile}.corrupt-${Date.now()}`;
        try { fs.renameSync(stateFile, backup); } catch { /* ignore */ }
        log?.warn?.(`[session-store] state.json 无法解析（${err.message}），已备份为 ${path.basename(backup)} 并重建`);
      }
    }
    return defaultState();
  }

  function persist() {
    state.updatedAt = now();
    writeFileAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  function readModelRaw() {
    try { return fs.readFileSync(modelFile, 'utf8'); } catch { return null; }
  }

  function refreshModel() {
    const present = fs.existsSync(modelFile);
    if (!present) {
      const changed = modelCache.present;
      modelCache.present = false;
      modelCache.sig = '0:0:0';
      modelCache.sha = null;
      // 模型文件被删除时把 state.model 置 null 并落盘：否则旧产物会继续以「与当前 sha 相同」为名
      // 冒充当前结果（artifactView 之前用 state.model?.sha 判定，审查 B7 实测 200 + x-artifact-stale:0）。
      const hadModel = state.model !== null;
      if (hadModel) {
        state.model = null;
        return true;
      }
      return changed;
    }
    const sig = statSig(modelFile);
    if (sig === modelCache.sig && modelCache.sha !== null) return false;
    const buf = fs.readFileSync(modelFile);
    let parsed = null;
    let parseOk = true;
    let error = null;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      parseOk = false;
      error = String(err.message || err);
    }
    const sha = parseOk ? stableHash(parsed) : `raw:${sha256Bytes(buf)}`;
    modelCache.sig = sig;
    modelCache.sha = sha;
    modelCache.present = true;
    modelCache.parseOk = parseOk;
    modelCache.error = error;
    if (!state.model || state.model.sha !== sha) {
      const n = Math.max(state.model?.n ?? 0, state.modelMaxN ?? 0) + 1;
      state.modelMaxN = n;
      state.model = {
        n,
        sha,
        bytes: buf.length,
        parseOk,
        updatedAt: now(),
        file: 'model.brick.json',
      };
      return true;
    }
    // 同一稳定内容换了排版/空白：不产生新版本，只更新字节数。
    state.model.bytes = buf.length;
    state.model.parseOk = parseOk;
    return false;
  }

  function scanPhotos() {
    let names = [];
    try {
      names = fs.readdirSync(photosDir)
        .filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase()) && !f.startsWith('.'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    } catch {
      names = [];
    }
    const sig = names.map((f) => `${f}:${statSig(path.join(photosDir, f))}`).join('|');
    if (sig === photoCache.sig) return false;
    const previous = new Map((state.photos.files || []).map((f) => [f.file, f]));
    const files = [];
    const nextCache = new Map();
    for (const file of names) {
      const abs = path.join(photosDir, file);
      let st;
      try { st = fs.statSync(abs); } catch { continue; }
      if (!st.isFile()) continue;
      const fileSig = `${st.mtimeMs}:${st.size}`;
      const cached = photoCache.shaByFile.get(file);
      const sha = cached && cached.sig === fileSig ? cached.sha : sha256Bytes(fs.readFileSync(abs));
      nextCache.set(file, { sig: fileSig, sha });
      const old = previous.get(file);
      const uploadedAt = old && old.sha256 === sha
        ? old.uploadedAt
        : new Date(st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs).toISOString();
      files.push({ file, sha256: sha, bytes: st.size, uploadedAt });
    }
    photoCache.sig = sig;
    photoCache.shaByFile = nextCache;
    const hash = photoSetHash(files);
    let changed = false;
    if (hash !== state.photos.hash) {
      state.photos.version = (state.photos.version || 0) + 1;
      changed = true;
    }
    if (!changed && files.length !== state.photos.files.length) changed = true;
    state.photos = {
      version: state.photos.version || 0,
      hash,
      count: files.length,
      files,
      updatedAt: changed ? now() : state.photos.updatedAt,
    };
    return changed;
  }

  /** 重扫磁盘；返回本次模型/照片是否变化（供 SSE 推送）。 */
  function refresh() {
    const changes = refreshLight();
    const lines = readJsonLines(correctionFile);
    // 外部（Harness/photo-loop）也可能追加纠正行，因此以文件行数为准对齐版本。
    const version = lines.rows.length;
    let corrections = false;
    if (version !== state.corrections.version) {
      state.corrections.version = version;
      corrections = true;
    }
    // seq 以文件内**已声明的最大值**为准（不是行数）：外部追加 seq 50..52 后再按行数取 6，
    // 会让下一行倒退成 6 并破坏 ?since 的单调语义（审查 B8）。
    let maxSeq = 0;
    for (const row of lines.rows) {
      if (Number.isInteger(row.seq) && row.seq > maxSeq) maxSeq = row.seq;
    }
    if (maxSeq > (state.corrections.seq || 0)) {
      state.corrections.seq = maxSeq;
      corrections = true;
    }
    if (corrections) persist();
    return { ...changes, corrections };
  }

  /** 只重扫模型与照片（不含纠正文件），版本文档查询走这条轻路径。 */
  function refreshLight() {
    const model = refreshModel();
    const photos = scanPhotos();
    if (model || photos) persist();
    return { model, photos };
  }

  function getVersions() {
    refreshLight();
    const present = fs.existsSync(modelFile);
    return {
      model: {
        // 模型文件被删除时 sha 归 null（旧产物因此变 stale）；n 保留高水位，不随删除回退。
        n: state.model?.n ?? state.modelMaxN ?? 0,
        sha: present ? (state.model?.sha ?? null) : null,
        present,
        parseOk: present ? modelCache.parseOk : false,
      },
      photos: {
        version: state.photos.version || 0,
        hash: state.photos.hash,
        count: state.photos.count || 0,
      },
    };
  }

  /**
   * 快照（/api/info、GET /api/snapshot、SSE hello/update 共用形态）。
   * `correctionTasks` 必须由调用方传入任务列表：纠正的 queued/running 状态只能由任务决定，
   * 不传就会把已入队的纠正显示成 open（审查 B9）。
   * 注意：该函数的 `tasks` 字段恒为 null，仅供 server 内部填充，不是独立可用接口。
   */
  function snapshot({ correctionTasks = [] } = {}) {
    refresh();
    const present = fs.existsSync(modelFile);
    const status = statusInfo();
    const model = present && state.model
      ? {
        file: 'model.brick.json',
        n: state.model.n,
        sha: state.model.sha,
        short: shortSha(state.model.sha),
        bytes: state.model.bytes,
        parseOk: modelCache.parseOk,
        updatedAt: state.model.updatedAt,
      }
      : null;
    const { summary } = listCorrections({ tasks: correctionTasks });
    return {
      ok: true,
      schemaVersion: SNAPSHOT_SCHEMA,
      session: sessionId,
      dir: relPosix(rootDir, sessionDir),
      stage: status.stage,
      hasStatus: status.present,
      statusParseOk: status.parseOk,
      statusModelStale: status.stale,
      hasModel: present,
      // `version` 保留**整数**以兼容既有页面（src/viewer/session.js 的版本芯片）；
      // 稳定版本在这里的 modelVersion 对象里，sha 变化才 +1，重启不会归 1。
      version: present ? (state.model?.n ?? 0) : (state.modelMaxN ?? 0),
      modelVersion: {
        n: present ? (state.model?.n ?? 0) : (state.modelMaxN ?? 0),
        sha: present ? (state.model?.sha ?? null) : null,
        short: shortSha(present ? (state.model?.sha ?? null) : null),
      },
      model,
      photos: (state.photos.files || []).map((f) => ({ file: f.file, sha256: f.sha256, bytes: f.bytes, uploadedAt: f.uploadedAt })),
      photoVersion: state.photos.version || 0,
      photoHash: state.photos.hash,
      photoCount: state.photos.count || 0,
      corrections: summary,
      tasks: null, // 由 session-server 填入；保持 info 与 SSE 同一形态
      artifacts: [],
      reason: null,
    };
  }

  // -------------------------------------------------------------- 模型

  /** 由 harness/photo-loop 调用；只接受对象或合法 JSON 文本，绝不接受任意路径。 */
  function writeModel(modelOrText) {
    let text;
    if (typeof modelOrText === 'string') {
      try { JSON.parse(modelOrText); } catch (err) {
        throw new SessionError('invalid-model', `模型不是合法 JSON：${err.message}`);
      }
      text = modelOrText;
    } else if (modelOrText && typeof modelOrText === 'object') {
      try { text = `${JSON.stringify(modelOrText, null, 2)}\n`; } catch (err) {
        throw new SessionError('invalid-model', `模型无法序列化：${err.message}`);
      }
    } else {
      throw new SessionError('invalid-model', 'writeModel 需要对象或 JSON 文本');
    }
    writeFileAtomic(modelFile, text);
    modelCache.sig = null; // 同尺寸同 mtime 的极端情况下也强制重算
    const before = state.model?.sha ?? null;
    refresh();
    if ((state.model?.sha ?? null) !== before) notifyChange({ model: true, photos: false, reason: 'model' });
    return getVersions();
  }

  function readModel() {
    return readModelRaw();
  }

  // -------------------------------------------------------------- 状态摘要

  function readStatusRaw() {
    try {
      const raw = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
      return { present: true, parseOk: true, raw: raw && typeof raw === 'object' ? raw : {}, error: null };
    } catch (err) {
      if (err.code === 'ENOENT') return { present: false, parseOk: true, raw: {}, error: null };
      return { present: true, parseOk: false, raw: {}, error: String(err.message || err) };
    }
  }

  function statusInfo() {
    const st = readStatusRaw();
    const raw = st.raw || {};
    const modelSha = typeof raw?.model?.sha256 === 'string'
      ? raw.model.sha256
      : typeof raw?.model?.sha === 'string'
        ? raw.model.sha
        : typeof raw?.modelSha === 'string' ? raw.modelSha : null;
    return {
      present: st.present,
      parseOk: st.parseOk,
      stage: typeof raw.stage === 'string' ? raw.stage : null,
      modelSha,
      stale: modelSha === null ? null : modelSha !== (state.model?.sha ?? null),
    };
  }

  // -------------------------------------------------------------- 照片

  function listPhotoFiles() {
    refresh();
    return (state.photos.files || []).map((f) => ({ ...f }));
  }

  /**
   * 保存一张上传照片：内容 sha256 已存在则返回既有文件（duplicate:true），不重复落盘。
   * @returns {{file:string,sha256:string,bytes:number,uploadedAt:string,duplicate:boolean}}
   */
  function savePhoto({ name, bytes }) {
    const safe = sanitizePhotoName(name);
    if (!safe) throw new SessionError('invalid-name', '需要图片文件名，扩展名限 jpg/jpeg/png/webp');
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new SessionError('invalid-photo', '空文件');
    if (!sniffImage(bytes, path.extname(safe).toLowerCase())) {
      throw new SessionError('unsupported-media-type', '文件内容不是声明的图片格式', { status: 415 });
    }
    const sha = sha256Bytes(bytes);
    refresh();
    const existing = (state.photos.files || []).find((f) => f.sha256 === sha);
    // 索引里登记过但文件实际已不在（手工删除/外部清理）时不能返回 duplicate：
    // 否则调用方会拿到一个下载 404 的「已存在」结果。
    if (existing && fs.existsSync(path.join(photosDir, existing.file))) {
      return { ...existing, duplicate: true };
    }
    const ext = path.extname(safe);
    const stem = safe.slice(0, -ext.length);
    let target = path.join(photosDir, safe);
    let i = 1;
    while (fs.existsSync(target)) {
      target = path.join(photosDir, `${stem}-${i}${ext}`);
      i += 1;
    }
    try {
      writeFileAtomic(target, bytes);
    } catch (err) {
      // 底层 errno（EINVAL/ENOENT/EPERM 等）不能变成 HTTP 500：文件名/路径已在白名单外，
      // 这里包成 4xx invalid-name，并清掉可能残留的零字节目标/临时文件（审查 B10 实测残留 .a.png）。
      try { fs.rmSync(target, { force: true }); } catch { /* ignore */ }
      throw new SessionError('invalid-name', `照片无法写入会话目录：${err.code || err.message}`, {
        status: /EACCES|EPERM|EBUSY/.test(String(err.code)) ? 409 : 400,
        details: { file: safe, errno: err.code || null },
      });
    }
    refresh();
    const meta = (state.photos.files || []).find((f) => f.file === path.basename(target));
    if (!meta) throw new SessionError('photo-index-failed', '照片已写入但未能登记到状态索引', { status: 500 });
    notifyChange({ model: false, photos: true, reason: 'photos' });
    return { ...meta, duplicate: false };
  }

  /** 只按文件名取会话 photos/ 内的文件；符号链接逃逸也拒绝。 */
  function readPhotoFile(name) {
    const safe = sanitizePhotoName(name);
    if (!safe) return null;
    const abs = path.join(photosDir, safe);
    try {
      if (!fs.statSync(abs).isFile()) return null;
      const real = fs.realpathSync(abs);
      const realBase = fs.realpathSync(photosDir);
      if (!isInside(realBase, real)) return null;
      return { file: abs, name: safe };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------- 纠正

  function correctionRows() {
    const { rows, invalid } = readJsonLines(correctionFile);
    return { rows, invalid };
  }

  function resolutionMap() {
    const { rows, invalid } = readJsonLines(resolutionFile);
    const byKey = new Map();
    const byIdem = new Map();
    for (const row of rows) {
      if (!row || typeof row.correctionKey !== 'string' || !RESOLUTION_STATUSES.has(row.status)) continue;
      byKey.set(row.correctionKey, row);
      if (typeof row.idempotencyKey === 'string') byIdem.set(row.idempotencyKey, row);
    }
    return { rows, invalid, byKey, byIdem };
  }

  /** 旧行没有 seq（外部手写）时补一个不撞号的隐式序号；有 seq 的原样。 */
  function correctionIdentity(row, implicitSeq) {
    return {
      seq: Number.isInteger(row.seq) && row.seq > 0 ? row.seq : implicitSeq,
      correctionKey: typeof row.correctionKey === 'string' ? row.correctionKey : `${row.at || 'unknown'}|${row.partId || 'unknown'}`,
      idempotencyKey: typeof row.idempotencyKey === 'string' ? row.idempotencyKey : null,
    };
  }

  function listCorrections({ since = 0, tasks = [] } = {}) {
    const { rows, invalid } = correctionRows();
    const res = resolutionMap();
    // 当前模型 sha（派生有效性用）：`applied` 只对当时那一版模型成立，换版后不能再算当前已解决。
    const currentModelSha = getVersions().model.sha ?? null;
    const active = (Array.isArray(tasks) ? tasks : []).filter((t) => t && (t.status === 'queued' || t.status === 'running'));
    const corrections = [];
    // 未声明 seq 的旧行（外部手写）排到已声明最大值之后，避免与真实 seq 撞号；
    // 返回前统一按 seq 升序排序，保证 ?since= 的增量语义（审查 B8：外部追加 seq 50..52 后
    // 本地下一行拿 6 会让列表变成 [1,2,50,51,52,6]）。
    // 连续 applied 链：判断哪些 applied 的修改被后续版本继承（复核阻断 1）。
    const resolutionRowsInOrder = res.rows.filter((r) => r && typeof r.correctionKey === 'string');
    const inheritedFlags = resolveInheritedFlags(resolutionRowsInOrder, currentModelSha);
    const declared = rows.filter((r) => Number.isInteger(r.seq) && r.seq > 0).map((r) => r.seq);
    let implicitNext = (declared.length ? Math.max(...declared) : 0) + 1;
    rows.forEach((row) => {
      const ident = correctionIdentity(row, implicitNext);
      if (!Number.isInteger(row.seq) || row.seq <= 0) implicitNext += 1;
      if (ident.seq <= since) return;
      const resolution = res.byKey.get(ident.correctionKey)
        || (ident.idempotencyKey ? res.byIdem.get(ident.idempotencyKey) : null)
        || null;
      const queuedBy = [];
      const runningBy = [];
      for (const t of active) {
        const keys = Array.isArray(t.correctionKeys) ? t.correctionKeys : [];
        if (!keys.includes(ident.correctionKey) && (!ident.idempotencyKey || !keys.includes(ident.idempotencyKey))) continue;
        (t.status === 'running' ? runningBy : queuedBy).push(t.id);
      }
      let state;
      if (resolution) state = resolution.status;
      else if (runningBy.length) state = 'running';
      else if (queuedBy.length) state = 'queued';
      else state = 'open';
      const modelVersion = row.modelVersion && typeof row.modelVersion === 'object'
        ? normalizeModelVersion(row.modelVersion)
        : { n: Number.isInteger(row.modelVersion) ? row.modelVersion : null, sha: typeof row.modelSha === 'string' ? row.modelSha : null };
      const photoVersion = row.photoVersion && typeof row.photoVersion === 'object'
        ? normalizePhotoVersion(row.photoVersion)
        : { version: null, hash: typeof row.photoHash === 'string' ? row.photoHash : null };
      // —— 派生「当前有效性」（不改写 append-only 历史 state）——
      // 规则集中在 `src/core/correction-effectiveness.js`，与 photo-loop 共用同一实现
      // （复核阻断 4：两侧各写一份会让非法 status / 字段名 / needs-photo 口径漂移）。
      const eff = deriveCorrectionEffectiveness(
        { ...row, __queuedState: queuedBy.length ? 'queued' : (runningBy.length ? 'running' : 'open') },
        resolution,
        { currentModelSha, inherited: inheritedFlags.get(ident.correctionKey) === true },
      );
      // `state` 仍以 resolution/队列为准（历史语义）；派生只看 eff。
      const state_ = resolution ? (RESOLUTION_STATUSES.has(resolution.status) ? resolution.status : 'open') : state;
      corrections.push({
        ...row,
        seq: ident.seq,
        correctionKey: ident.correctionKey,
        idempotencyKey: ident.idempotencyKey,
        modelVersion,
        photoVersion,
        state: state_,
        // `handled` 保留历史语义（当时是否出过终态结果）；页面/门禁应看 effectiveState。
        handled: state_ !== 'open' && state_ !== 'queued' && state_ !== 'running',
        effectiveState: eff.effectiveState,
        effectiveHandled: eff.effectiveHandled,
        staleApplied: eff.staleApplied,
        invalidResolution: eff.invalidResolution,
        currentModelSha,
        resolution: resolution
          ? {
            at: resolution.at ?? null,
            status: resolution.status,
            by: resolution.by ?? null,
            note: resolution.note ?? null,
            modelShaBefore: resolution.modelShaBefore ?? null,
            modelShaAfter: resolution.modelShaAfter ?? null,
          }
          : null,
        queuedBy,
        runningBy,
      });
    });
    corrections.sort((a, b) => a.seq - b.seq);
    const summary = {
      total: corrections.length,
      open: corrections.filter((c) => c.state === 'open').length,
      queued: corrections.filter((c) => c.state === 'queued').length,
      running: corrections.filter((c) => c.state === 'running').length,
      handled: corrections.filter((c) => c.handled).length,
      // 派生汇总（页面/门禁用这些，而不是上面的历史计数），与 photo-loop 共用同一函数：
      //   openUnresolved 含 open/queued/running/**needs-photo**/invalid/stale
      //   staleApplied    = applied 但无法证明其修改仍在当前模型
      ...summarizeEffectiveness(corrections),
      invalidLines: invalid,
      // 版本 = 已见纠正行数；与磁盘行数取大，避免「外部刚追加、本进程还没 refresh」时数字倒退。
      version: Math.max(state.corrections.version || 0, rows.length),
      resolutions: res.rows.length,
    };
    return { corrections, summary };
  }

  function findCorrection(key) {
    if (typeof key !== 'string' || !key) return null;
    const { corrections } = listCorrections();
    return corrections.find((c) => c.correctionKey === key || c.idempotencyKey === key) || null;
  }

  function assertCorrectionKeys(keys) {
    if (!Array.isArray(keys) || keys.length === 0) return [];
    const all = listCorrections().corrections;
    const known = new Set();
    for (const c of all) {
      known.add(c.correctionKey);
      if (c.idempotencyKey) known.add(c.idempotencyKey);
    }
    const missing = keys.filter((k) => !known.has(k));
    if (missing.length) {
      throw new SessionError('correction-not-found', `纠正不存在：${missing.join(', ')}`, { status: 404, details: { missing } });
    }
    return keys;
  }

  /**
   * 追加一条纠正。idempotencyKey 相同（或未给 key 时由内容+版本推导）则返回既有行。
   * 注意：这里只记录「用户说了什么」，不记录处理状态；处理状态只来自 resolution 文件/任务。
   */
  function addCorrection(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new SessionError('bad-request', '纠正请求体必须是 JSON 对象');
    }
    const partId = normalizeStr(input.partId, 64);
    const comment = normalizeStr(input.comment, 2000);
    if (!partId || !comment) throw new SessionError('bad-request', '需要 partId 与非空 comment');
    let idempotencyKey = null;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      if (typeof input.idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.idempotencyKey)) {
        throw new SessionError('invalid-idempotency-key', 'idempotencyKey 只允许字母数字与 . _ : -（1–128 字符）');
      }
      idempotencyKey = input.idempotencyKey;
    }
    const clientNonce = typeof input.clientNonce === 'string' && /^[A-Za-z0-9._:-]{0,128}$/.test(input.clientNonce)
      ? input.clientNonce
      : '';
    const versions = getVersions();
    const status = statusInfo();
    if (!idempotencyKey) {
      idempotencyKey = `corr-${stableHash({
        session: sessionId,
        partId,
        comment,
        modelSha: versions.model.sha,
        photoHash: versions.photos.hash,
        clientNonce,
      }).slice(0, 24)}`;
    }
    const existing = findCorrection(idempotencyKey);
    if (existing) return { row: existing, duplicate: true };

    const at = now();
    // 跨进程写者（harness / 另一个服务实例）可能同时追加：seq 必须在**文件锁内**从磁盘
    // 重算 max(seq)+1，否则两个进程各写一行都会拿到 seq:1（审查 B8 实测），?since 会漏行。
    const appended = withFileLock(correctionLockFile, () => {
      const { rows } = readJsonLines(correctionFile);
      let maxSeq = 0;
      const existingKeys = new Set();
      let idemHit = null;
      for (const r of rows) {
        if (Number.isInteger(r.seq) && r.seq > maxSeq) maxSeq = r.seq;
        const key = typeof r.correctionKey === 'string' ? r.correctionKey : `${r.at || 'unknown'}|${r.partId || 'unknown'}`;
        existingKeys.add(key);
        if (typeof r.idempotencyKey === 'string' && r.idempotencyKey === idempotencyKey) idemHit = r;
      }
      if (idemHit) return { duplicate: true, row: null, seq: maxSeq, version: rows.length };
      // 计划口径是 correctionKey = at + partId；同一毫秒同一零件重复提交时追加序号消歧，
      // 仍然不依赖 ndjson 行号（append-only 追加历史行不会让旧 key 变）。
      let correctionKey = `${at}|${partId}`;
      for (let n = 2; existingKeys.has(correctionKey); n += 1) correctionKey = `${at}|${partId}#${n}`;
      const seq = maxSeq + 1;
      const row = {
        at,
        seq,
        session: sessionId,
        partId,
        comment,
        stage: status.stage,
        modelVersion: { n: versions.model.n, sha: versions.model.sha },
        modelVersionN: versions.model.n,
        modelSha: versions.model.sha,
        photoVersion: { version: versions.photos.version, hash: versions.photos.hash },
        photoHash: versions.photos.hash,
        correctionKey,
        idempotencyKey,
        part: normalizeStr(input.part, 32) ?? null,
        color: Number.isInteger(input.color) ? input.color : null,
        at3: Array.isArray(input.at) && input.at.length === 3 && input.at.every((v) => Number.isFinite(v)) ? input.at.slice(0, 3) : null,
      };
      appendJsonLine(correctionFile, row);
      return { duplicate: false, row, seq, version: rows.length + 1 };
    });
    state.corrections.seq = Math.max(state.corrections.seq || 0, appended.seq);
    state.corrections.version = Math.max(state.corrections.version || 0, appended.version);
    persist();
    if (appended.duplicate) {
      const mergedDup = findCorrection(idempotencyKey);
      return { row: mergedDup, duplicate: true };
    }
    notifyChange({ model: false, photos: false, reason: 'corrections' });
    const merged = findCorrection(appended.row.idempotencyKey);
    return { row: merged || appended.row, duplicate: false };
  }

  /**
   * 由执行器/任务在**真正处理之后**写入处理结果；服务端不提供任意写状态的 HTTP 入口。
   * 同一 correctionKey + 状态 + 前后 sha 重复写入会被幂等合并。
   */
  function recordCorrectionResolution(input = {}) {
    const key = normalizeStr(input.correctionKey, 256);
    if (!key) throw new SessionError('bad-request', '需要 correctionKey');
    if (!RESOLUTION_STATUSES.has(input.status)) {
      throw new SessionError('bad-request', `status 必须是 ${[...RESOLUTION_STATUSES].join('/')}`);
    }
    const target = findCorrection(key);
    if (!target) throw new SessionError('correction-not-found', `纠正不存在：${key}`, { status: 404 });
    const resolutionKey = stableHash({
      correctionKey: target.correctionKey,
      status: input.status,
      modelShaBefore: input.modelShaBefore ?? null,
      modelShaAfter: input.modelShaAfter ?? null,
      note: input.note ?? null,
    }).slice(0, 24);
    const existing = resolutionMap().rows.find((r) => r.resolutionKey === resolutionKey);
    if (existing) return { row: existing, duplicate: true };
    const row = {
      at: now(),
      correctionKey: target.correctionKey,
      idempotencyKey: target.idempotencyKey,
      status: input.status,
      by: normalizeStr(input.by, 64) ?? null,
      taskId: normalizeStr(input.taskId, 64) ?? null,
      modelShaBefore: typeof input.modelShaBefore === 'string' ? input.modelShaBefore : null,
      modelShaAfter: typeof input.modelShaAfter === 'string' ? input.modelShaAfter : null,
      note: normalizeStr(input.note, 2000) ?? null,
      resolutionKey,
    };
    appendJsonLine(resolutionFile, row);
    return { row, duplicate: false };
  }

  function listResolutions() {
    return resolutionMap().rows;
  }

  /**
   * 显式确认「该纠正的修改已在当前模型里」（复核阻断 1 的第三条建议）。
   *
   * 为什么需要：`applied` 的 `modelShaAfter` 只说明「结算时模型长这样」，后续模型再变时
   * 无法从 sha 推出修改是否还在。纯自动推断有风险（会误判），所以提供一个**人工/上游显式确认**
   * 的封闭入口：
   *   · 只接受**当前 effectiveState === 'stale'** 的纠正（其他状态调用直接 409，不改变任何东西）；
   *   · 写入一条 `status:'superseded'` 的 resolution（append-only，不改写历史 applied）；
   *   · `superseded` 不算「修改丢失」，也不阻断交付（见 correction-effectiveness.js）。
   * 这样「继续处理」之外还有一条明确的清除路径，且它必须由人/上游断言，不能凭空自动通过。
   */
  function confirmCorrectionStillEffective(key, { by = null, note = null } = {}) {
    const merged = listCorrections().corrections.find((c) => c.correctionKey === key || c.idempotencyKey === key);
    if (!merged) throw new SessionError('correction-not-found', `纠正不存在：${key}`, { status: 404 });
    if (merged.effectiveState !== 'stale') {
      throw new SessionError('correction-not-stale', `纠正 ${merged.correctionKey} 当前状态是 ${merged.effectiveState}，只有 stale（已应用到旧版本）才能确认仍在当前模型`, { status: 409 });
    }
    return recordCorrectionResolution({
      correctionKey: merged.correctionKey,
      status: 'superseded',
      by: by ?? 'confirm',
      note: note ?? '确认该修改仍在当前模型（显式结算，不改写历史 applied）',
      modelShaBefore: merged.resolution?.modelShaAfter ?? null,
      modelShaAfter: getVersions().model.sha ?? null,
    });
  }

  // -------------------------------------------------------------- 产物

  function lookupArtifact(id) {
    if (typeof id !== 'string' || !/^art-[a-z0-9][a-z0-9._-]{0,95}$/i.test(id)) return null;
    return (state.artifacts || []).find((a) => a.id === id) || null;
  }

  function artifactView(a) {
    // 用 getVersions() 而不是 state.model?.sha：模型文件被删除时 getVersions().model.sha 才归 null，
    // state.model 是历史记录（可能仍有 sha）。审查 B7 实测：删模型后旧产物必须变 stale 并 409。
    const versions = getVersions();
    const currentModelSha = versions.model.sha ?? null;
    const currentPhotoHash = versions.photos.hash ?? null;
    const stale = (a.modelVersion?.sha ?? null) !== currentModelSha
      || (a.photoVersion?.hash ?? null) !== currentPhotoHash;
    return {
      ...a,
      stale,
      current: { modelSha: currentModelSha, photoHash: currentPhotoHash, modelPresent: versions.model.present },
    };
  }

  /**
   * 登记产物：文件必须已在会话目录内；sha256 从字节现算；版本默认取当前版本，
   * 任务侧应传入任务入队时的版本，从而把产物钉在那一版模型/照片上。
   */
  function registerArtifact(input = {}) {
    const kind = normalizeStr(input.kind, 32);
    if (!kind || !/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(kind)) {
      throw new SessionError('invalid-artifact', 'kind 只允许字母数字与 . _ -（1–32 字符）');
    }
    const abs = resolveInside(sessionDir, input.file);
    let st;
    try { st = fs.statSync(abs); } catch {
      throw new SessionError('invalid-artifact', `产物文件不存在：${input.file}`, { status: 404 });
    }
    if (!st.isFile()) throw new SessionError('invalid-artifact', `产物不是普通文件：${input.file}`);
    const bytes = fs.readFileSync(abs);
    const sha = sha256Bytes(bytes);
    const versions = getVersions();
    const modelVersion = normalizeModelVersion(input.modelVersion) || { n: versions.model.n, sha: versions.model.sha };
    const photoVersion = normalizePhotoVersion(input.photoVersion) || { version: versions.photos.version, hash: versions.photos.hash };
    const rel = relPosix(sessionDir, abs);
    const duplicate = (state.artifacts || []).find((a) => a.kind === kind
      && a.sha256 === sha
      && (a.modelVersion?.sha ?? null) === (modelVersion.sha ?? null)
      && (a.photoVersion?.hash ?? null) === (photoVersion.hash ?? null));
    if (duplicate) return { ...artifactView(duplicate), duplicate: true };
    state.artifactSeq = (state.artifactSeq || 0) + 1;
    const artifact = {
      id: `art-${kind}-${sha.slice(0, 8)}-${String(state.artifactSeq).padStart(3, '0')}`,
      kind,
      file: rel,
      sha256: sha,
      bytes: bytes.length,
      createdAt: now(),
      taskId: normalizeStr(input.taskId, 64) ?? null,
      modelVersion,
      photoVersion,
      note: normalizeStr(input.note, 500) ?? null,
    };
    state.artifacts.push(artifact);
    persist();
    return { ...artifactView(artifact), duplicate: false };
  }

  function listArtifacts() {
    refresh();
    return (state.artifacts || []).map((a) => artifactView(a));
  }

  function getArtifact(id) {
    refresh();
    const a = lookupArtifact(id);
    return a ? artifactView(a) : null;
  }

  const paths = {
    root: rootDir,
    sessionDir,
    sessionDirRelative: relPosix(rootDir, sessionDir),
    photosDir,
    photosDirRelative: relPosix(rootDir, photosDir),
    modelFile,
    statusFile,
    correctionFile,
    correctionFileRelative: relPosix(rootDir, correctionFile),
    resolutionFile,
    resolutionFileRelative: relPosix(rootDir, resolutionFile),
    stateFile,
    stateFileRelative: relPosix(rootDir, stateFile),
  };

  // 启动即对齐磁盘并落一份 state.json：首次打开会话就建立持久版本基线，
  // 重启后从它续读而不是归 1。旧会话（无 state.json）会从现有模型/照片补出版本记录。
  refreshLight();
  persist();

  return {
    sessionId,
    paths,
    /** 订阅进程内写（writeModel / savePhoto / addCorrection）；返回取消订阅函数。 */
    onChange(fn) {
      if (typeof fn !== 'function') throw new SessionError('bad-request', 'onChange 需要函数');
      changeHooks.add(fn);
      return () => changeHooks.delete(fn);
    },
    refresh,
    getVersions,
    snapshot,
    readModel,
    writeModel,
    readStatus: readStatusRaw,
    statusInfo,
    listPhotoFiles,
    savePhoto,
    readPhotoFile,
    listCorrections,
    findCorrection,
    assertCorrectionKeys,
    addCorrection,
    recordCorrectionResolution,
    confirmCorrectionStillEffective,
    listResolutions,
    registerArtifact,
    listArtifacts,
    getArtifact,
  };
}
