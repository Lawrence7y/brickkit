// 全库**真实官方几何**的按件懒加载通道（asset 层）。
//
// 背景：库里 4609 件里，模型内嵌烘焙只覆盖示例用到的 33 件，精选 LDraw 包（catalog/ldraw-pack.json）
// 覆盖 198 件，其余全部只能画参数化近似外形。全库真实几何量化后 gzip 约 60–85 MB，
// **不能内联**（内联等于把首屏拖成几十秒）。所以改成「按件懒加载」：
//
//   catalog/geom/index.json           清单（构建期内联成 window.__GEOM_ASSETS__，只放 id→[tris,gzBytes]）
//   catalog/geom/<id>.bin.gz          单件几何（平均 ~20 KB gz），按需 fetch
//
// 单件二进制（gzip 解压后，全部小端；**两个版本并存的 header 布局完全相同**）：
//   magic   "BKG1"（4B）
//   version uint16   1 = int16 量化；2 = float32 原值
//   bboxMin float32[3] / bboxMax float32[3]      （stud 单位）
//   groupCount uint32 / lineGroupCount uint32
//   groups:      uint16 color, uint32 vertCount, vertCount*3  坐标
//   lineGroups:  uint16 color, uint32 segCount,  segCount*2*3 坐标（每段两个端点）
//
// 坐标怎么读，**只看 version**：
//   v1 → int16，坐标 = int16 / quantScale（清单 quantScale:1000 → 1/1000 stud）
//   v2 → float32，原值，不除 1000
// v2 存在的原因：11 件超长件（软管/船壳/拉线）超过 int16 的 ±32.767 stud，会被截断成错误几何。
// index.json 里每件的 "quant":"int16"|"float32" 只用于核对/展示，解码口径一律以 version 为准
//（两者不一致时只记一条 stats 警告，不改变解码结果）。
//
// 三条硬规则（改这个文件前先读）：
//   1. **任何失败都返回 null，绝不抛**。file:// 双击、404、解压失败、magic 不对……
//      都只是「这一件的真实几何拿不到」，调用方回退参数化并**如实标注**，不许假装真实。
//   2. **不阻塞同步路径**。显示几何的调用方（缩略图/详情/舞台）全是同步的，
//      本模块只提供「同步窥视 peekGeomAsset + 异步后台加载」两件事。
//   3. **失败要能被解释**。每种失败都记一条 reason（文件协议/清单缺失/404/解压失败…），
//      UI 用它写清楚「为什么现在画的是近似外形」，而不是一句笼统的「几何缺失」。
//
// 与 display-geometry.js 的分工：本模块只管「字节 → {groups, lines, bbox}」与缓存/通知；
// 优先级（embedded → pack → asset → param）与 THREE 几何构建在上层。

/** 清单格式版本（与 index.json 的 version 对齐）。 */
export const GEOM_ASSET_FORMAT = 'brickkit-geom-assets';
/** v1 = int16 量化坐标；v2 = float32 原值（超长件用）。未知版本一律按「拿不到」处理。 */
export const GEOM_ASSET_BINARY_VERSION = 1;
export const GEOM_ASSET_BINARY_VERSIONS = [1, 2];
export const GEOM_ASSET_MAGIC = 'BKG1';
/** 量化分母：清单里 missing/异常时用契约默认值 1000。 */
export const DEFAULT_QUANT_SCALE = 1000;
/** 默认资产目录（相对 page URL；构建期可用 BRICKKIT_GEOM_URL 覆写，写进 __GEOM_ASSETS__.base）。 */
export const DEFAULT_GEOM_BASE = 'catalog/geom';
/** 单件 fetch 超时：卡住的请求不能把一张卡永远挂成「加载中」。 */
const FETCH_TIMEOUT_MS = 15000;
/** 解码结果的内存上限（每件约 10–40 KB 的 Float 数组；超出按插入序淘汰最旧的）。 */
const DECODED_LIMIT = 600;

/** 清单（构建期内联 或 运行时 fetch index.json） */
let manifest = null;
let manifestState = 'unknown';        // 'unknown' | 'inline' | 'fetched' | 'unavailable' | 'loading'
let manifestPromise = null;
let manifestError = '';

/** 解码缓存：id → { groups, lines, bbox, triCount, vertCount, lineSegments, bytes } */
const decoded = new Map();
/** 在途请求：id → Promise（去重，同一件只发一次 fetch） */
const inflight = new Map();
/** 失败原因：id → reason（'not-in-manifest' | 'file-protocol' | 'http-404' | ...） */
const failures = new Map();
/** 加载成功监听器：fn({ partId, triCount, source:'asset' }) */
const listeners = new Set();

/** 累计统计（诊断/QA 只读）。 */
const stats = {
  requests: 0, ok: 0, failed: 0, bytes: 0, decodeMs: 0, dedup: 0, baseRotations: 0,
  byReason: Object.create(null),
};

/** 最近一次解码失败原因（诊断/UI 文案用；成功即清空）。 */
let lastDecodeError = '';

const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

function globals() {
  return typeof window !== 'undefined' ? window : null;
}

/** 清单里声明的资产目录（内联时由 build 写入；否则契约默认 'catalog/geom'），可能仍是相对路径。 */
function declaredGeomBase() {
  const g = globals();
  const declared = g && g.__GEOM_ASSETS__ && typeof g.__GEOM_ASSETS__.base === 'string'
    ? g.__GEOM_ASSETS__.base
    : '';
  return String(declared || DEFAULT_GEOM_BASE).replace(/\/+$/, '');
}

/**
 * **站点根解析**（本轮修的缺陷）：清单里的 `catalog/geom` 是相对**站点根**的路径，
 * 不是相对页面目录。而 `serve.mjs` 默认把人送到 `/dist/viewer.html`，
 * 直接按相对路径 fetch 会变成 `/dist/catalog/geom/<id>.bin.gz` —— 404，全库退回参数化。
 *
 * 所以这里给出**候选顺序**，并对 404 逐个轮换（见 loadGeomAsset）：
 *   · 页面在 `/dist/viewer.html`（构建产物目录）→ 先试站点根 `/catalog/geom`，再试页面目录；
 *   · 页面在根（`/` 或 `/viewer.html`）→ 两种写法等价，先试页面目录；
 *   · 绝对 URL / 以 `/` 开头 → 原样一个候选；
 *   · `file://` → 只保留相对候选（fetch 必被浏览器拒绝，最终如实回退参数化）。
 */
function geomBaseCandidates() {
  const declared = declaredGeomBase();
  if (/^[a-z][a-z0-9+.-]*:/i.test(declared) || declared.startsWith('/')) return [declared];
  const loc = globals() && globals().location ? globals().location : null;
  if (!loc || loc.protocol === 'file:') return [declared];
  const dir = String(loc.pathname || '/').replace(/[^/]*$/, '') || '/';
  const pageDir = dir.endsWith('/') ? dir : dir + '/';
  const siteRoot = '/' + declared;
  const pageLocal = pageDir + declared;
  if (pageLocal === siteRoot) return [siteRoot];
  // 产物目录（/dist/）不是站点根：资产在仓库根，站点根优先
  const inProductDir = /(^|\/)dist\/$/.test(pageDir);
  return inUnitOrder(inProductDir ? [siteRoot, pageLocal] : [pageLocal, siteRoot]);
  function inUnitOrder(list) {
    return [...new Set(list.map((s) => s.replace(/\/{2,}/g, '/')))];
  }
}

/** 当前正在使用的资产目录（诊断/展示用；404 轮换后会变）。 */
export function geomAssetBase() {
  const list = geomBaseCandidates();
  return list[Math.min(baseCursor, list.length - 1)] || declaredGeomBase();
}

/** 全部候选目录（诊断用）。 */
export function geomAssetBaseCandidates() {
  return geomBaseCandidates();
}

/** 当前候选游标：遇到 404 时轮换到下一个候选（每件最多重试候选数次）。 */
let baseCursor = 0;

/** 二进制里坐标的量化分母（int16 / quantScale = stud）。 */
export function geomQuantScale() {
  const m = manifest;
  const q = Number(m && m.quantScale);
  return Number.isFinite(q) && q > 0 ? q : DEFAULT_QUANT_SCALE;
}

/** 把内联清单接管过来（同步；boot 最开始调用一次即可，未调用时各接口会自己懒接管）。 */
function adoptInlineManifest() {
  if (manifest) return manifest;
  const g = globals();
  const inline = g && g.__GEOM_ASSETS__;
  if (inline && typeof inline === 'object') {
    const parts = inline.parts && typeof inline.parts === 'object' ? inline.parts : {};
    manifest = {
      format: inline.format || GEOM_ASSET_FORMAT,
      version: Number(inline.version) || 1,
      quantScale: Number(inline.quantScale) || DEFAULT_QUANT_SCALE,
      generatedAt: inline.generatedAt || '',
      base: typeof inline.base === 'string' ? inline.base : DEFAULT_GEOM_BASE,
      parts,
      /** 内联的是**紧凑清单**（值只有 [tris,gzBytes]），没有 file/bbox/sha256 —— 够用了。 */
      compact: true,
      count: Object.keys(parts).length,
    };
    manifestState = 'inline';
    return manifest;
  }
  return null;
}

/**
 * 取清单。顺序：内联 → 运行时 fetch `<base>/index.json`（只在没有内联时发生一次）。
 * 任何失败都返回 null（并且**不重试**，避免每张卡都去撞一次 404）。
 */
export async function ensureGeomManifest({ force = false } = {}) {
  const inline = adoptInlineManifest();
  if (inline) return inline;
  if (manifestPromise && !force) return manifestPromise;
  if (manifestState === 'unavailable' && !force) return null;
  manifestState = 'loading';
  manifestPromise = (async () => {
    const g = globals();
    try {
      if (g && g.location && g.location.protocol === 'file:') {
        throw Object.assign(new Error('file 协议下不能 fetch'), { code: 'file-protocol' });
      }
      // 清单同样按候选目录轮换（/dist/ 与站点根两种部署都要能用）
      let json = null;
      let lastManifestErr = null;
      for (const dir of geomBaseCandidates()) {
        try {
          const res = await fetch(`${dir}/index.json`, { cache: 'no-store' });
          if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: 'http-' + res.status });
          json = await res.json();
          lastManifestErr = null;
          break;
        } catch (err) { lastManifestErr = err; }
      }
      if (!json) throw lastManifestErr || Object.assign(new Error('清单不可用'), { code: 'no-manifest' });
      const parts = json && json.parts && typeof json.parts === 'object' ? json.parts : {};
      manifest = {
        format: json?.format || GEOM_ASSET_FORMAT,
        version: Number(json?.version) || 1,
        quantScale: Number(json?.quantScale) || DEFAULT_QUANT_SCALE,
        generatedAt: json?.generatedAt || '',
        base: geomAssetBase(),
        parts,
        compact: false,
        count: Object.keys(parts).length,
      };
      manifestState = 'fetched';
      return manifest;
    } catch (err) {
      manifestError = String((err && (err.code || err.message)) || err);
      manifestState = 'unavailable';
      return null;
    }
  })();
  return manifestPromise;
}

/** 只读快照：清单/缓存/失败分布（诊断与 QA 用）。 */
export function geomAssetStats() {
  const m = manifest;
  return {
    manifest: m ? { count: m.count, version: m.version, quantScale: m.quantScale, base: m.base, compact: m.compact } : null,
    manifestState,
    manifestError,
    decoded: decoded.size,
    inflight: inflight.size,
    failures: failures.size,
    bytes: stats.bytes,
    requests: stats.requests,
    ok: stats.ok,
    failed: stats.failed,
    dedup: stats.dedup,
    baseRotations: stats.baseRotations,
    base: { active: geomAssetBase(), candidates: geomAssetBaseCandidates() },
    decodeMs: +stats.decodeMs.toFixed(1),
    byReason: { ...stats.byReason },
  };
}

/** 清单当前状态：'inline' | 'fetched' | 'loading' | 'unavailable' | 'unknown'。 */
export function geomAssetManifestState() {
  adoptInlineManifest();
  return manifest ? (manifestState === 'fetched' ? 'fetched' : 'inline') : manifestState;
}

/** 清单是否已知（内联已接管 / 运行时已取到 / 已确认不可用 都算已知）。 */
export function hasGeomAssetManifest() {
  if (manifest || adoptInlineManifest()) return true;
  return manifestState === 'fetched' || manifestState === 'unavailable';
}

/** 清单里有没有这一件（决定「真实几何是否可能拿到」）。 */
export function hasGeomAsset(partId) {
  const id = String(partId ?? '');
  if (!id) return false;
  const m = manifest || adoptInlineManifest();
  if (!m || !m.parts) return false;
  return Object.prototype.hasOwnProperty.call(m.parts, id);
}

/** 清单里这件声明的 [tris, gzBytes]（没有则 null）。 */
export function geomAssetMeta(partId) {
  const m = manifest || adoptInlineManifest();
  if (!m || !m.parts) return null;
  const row = m.parts[String(partId ?? '')];
  if (!row) return null;
  if (Array.isArray(row)) return { tris: Number(row[0]) || 0, gzBytes: Number(row[1]) || 0 };
  return {
    tris: Number(row.tris) || 0,
    gzBytes: Number(row.gzBytes) || 0,
    bytes: Number(row.bytes) || 0,
    bbox: Array.isArray(row.bbox) ? row.bbox : null,
    groups: row.groups ?? null,
    lines: row.lines ?? null,
    file: row.file || '',
  };
}

/** 同步窥视：已解码就返回，没有就 null（**绝不触发加载**，供同步渲染路径用）。 */
export function peekGeomAsset(partId) {
  return decoded.get(String(partId ?? '')) || null;
}

/** 这件上次加载失败的原因（没有失败记录返回空串）。 */
export function geomAssetFailure(partId) {
  return failures.get(String(partId ?? '')) || '';
}

/** 失败的技术细节（没有则空串；只用于诊断日志，不直接展示给用户）。 */
export function geomAssetFailureDetail(partId) {
  return failureDetail.get(String(partId ?? '')) || '';
}

/** 失败原因 → 给用户看的中文说明（UI 直接展示，不要各写一套）。 */
export function describeGeomAssetFailure(reason) {
  const r = String(reason || '');
  if (!r) return '';
  if (r === 'not-in-manifest') return '清单里没有这件（官方几何未生成）';
  if (r === 'file-protocol') return '真实几何需本地服务（node tools/serve.mjs）';
  if (r === 'no-manifest') return '真实几何清单缺失（node tools/build-geom-assets.mjs 生成后用 node build.mjs 重建）';
  if (r === 'decompress-failed') return '几何资产解压失败';
  if (r === 'decompression-unsupported') return '浏览器不支持 DecompressionStream，无法解压几何资产';
  if (r === 'decode-failed') return '几何资产格式不符合契约（magic/版本/长度）';
  if (r === 'timeout') return '几何资产请求超时';
  if (r.startsWith('http-')) return `几何资产请求失败（HTTP ${r.slice(5)}）`;
  if (r === 'network-or-cors') return '几何资产请求失败（网络或跨域）';
  return `几何资产不可用（${r}）`;
}

/**
 * 解码单件几何（纯函数，可单测）。
 *
 * @param {ArrayBuffer|Uint8Array} arrayBuffer gzip 解压后的字节
 * @param {{quantScale?:number}} [opts]
 * @returns {{groups:Object<string,number[]>, lines:Object<string,number[]>,
 *            bbox:{min:number[],max:number[]}, triCount:number, vertCount:number,
 *            lineSegments:number, groupCount:number, lineGroupCount:number, version:number}}
 * @throws {Error} 格式不符（magic/版本/长度越界）—— 调用方（loadGeomAsset）负责吞掉
 */
export function decodeGeomAsset(arrayBuffer, opts = {}) {
  lastDecodeError = '';
  try {
    return decodeGeomAssetInner(arrayBuffer, opts);
  } catch (err) {
    // 契约：解码**不向上抛**。格式不符/被截断/版本不认识 → 返回 null，调用方回退参数化外形。
    lastDecodeError = String((err && err.message) || err);
    return null;
  }
}

/** 最近一次解码失败的原因（诊断用；成功时为空串）。 */
export function lastGeomDecodeError() { return lastDecodeError; }

function decodeGeomAssetInner(arrayBuffer, opts = {}) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scale = Number(opts.quantScale) > 0 ? Number(opts.quantScale) : DEFAULT_QUANT_SCALE;
  const inv = 1 / scale;

  const need = (at, n, what) => {
    if (at + n > view.byteLength) throw new Error(`几何资产被截断：读 ${what} 需要 ${n} 字节，剩余 ${view.byteLength - at}`);
  };
  need(0, 6, 'header');
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== GEOM_ASSET_MAGIC) throw new Error(`几何资产 magic 不符：期望 ${GEOM_ASSET_MAGIC}，实际 ${JSON.stringify(magic)}`);
  const version = view.getUint16(4, true);
  if (version !== 1 && version !== 2) throw new Error(`不支持的几何资产版本 ${version}（支持 1=int16量化 / 2=float32原值）`);
  /** v1：int16 + 除 quantScale；v2：float32 原值。读取宽度与换算都只由 version 决定。 */
  const isFloat = version === 2;
  const coordBytes = isFloat ? 4 : 2;
  const readCoord = isFloat
    ? (at) => view.getFloat32(at, true)
    : (at) => view.getInt16(at, true) * inv;

  let off = 6;
  need(off, 24, 'bbox');
  const bboxMin = [view.getFloat32(off, true), view.getFloat32(off + 4, true), view.getFloat32(off + 8, true)];
  const bboxMax = [view.getFloat32(off + 12, true), view.getFloat32(off + 16, true), view.getFloat32(off + 20, true)];
  off += 24;
  need(off, 8, 'group counts');
  const groupCount = view.getUint32(off, true);
  const lineGroupCount = view.getUint32(off + 4, true);
  off += 8;

  const readFloats = (start, count) => {
    const floats = count * 3;
    need(start, floats * coordBytes, '顶点');
    const arr = new Array(floats);
    for (let k = 0; k < floats; k += 1) arr[k] = readCoord(start + k * coordBytes);
    return { arr, next: start + floats * coordBytes };
  };

  const groups = Object.create(null);
  let vertCount = 0;
  let triCount = 0;
  for (let i = 0; i < groupCount; i += 1) {
    need(off, 6, `group[${i}] 头`);
    const color = view.getUint16(off, true);
    const n = view.getUint32(off + 2, true);
    off += 6;
    const r = readFloats(off, n);
    off = r.next;
    const key = String(color);
    // 同一颜色码可能出现在多个 group 段：拼起来而不是覆盖（覆盖会静默丢面）。
    // 逐项 append 而不是 spread：大零件一段就有十几万个数，`push(...arr)` 会爆调用栈。
    if (groups[key]) appendAll(groups[key], r.arr); else groups[key] = r.arr;
    vertCount += n;
    triCount += (n / 3) | 0;
  }

  const lines = Object.create(null);
  let lineSegments = 0;
  for (let i = 0; i < lineGroupCount; i += 1) {
    need(off, 6, `lineGroup[${i}] 头`);
    const color = view.getUint16(off, true);
    const segs = view.getUint32(off + 2, true);
    off += 6;
    const r = readFloats(off, segs * 2);
    off = r.next;
    const key = String(color);
    if (lines[key]) appendAll(lines[key], r.arr); else lines[key] = r.arr;
    lineSegments += segs;
  }

  return {
    groups, lines,
    bbox: { min: bboxMin, max: bboxMax },
    triCount, vertCount, lineSegments,
    groupCount, lineGroupCount, version,
    /** 坐标口径（v1 'int16' / v2 'float32'），供 UI/诊断核对清单里的 quant 字段 */
    quant: isFloat ? 'float32' : 'int16',
  };
}

async function gunzip(buf) {
  if (typeof DecompressionStream !== 'function') {
    throw Object.assign(new Error('DecompressionStream 不可用'), { code: 'decompression-unsupported' });
  }
  try {
    const ds = new DecompressionStream('gzip');
    const stream = new Blob([buf]).stream().pipeThrough(ds);
    return await new Response(stream).arrayBuffer();
  } catch (err) {
    throw Object.assign(new Error(`解压失败：${(err && err.message) || err}`), { code: 'decompress-failed' });
  }
}

function appendAll(target, src) {
  for (let i = 0; i < src.length; i += 1) target.push(src[i]);
  return target;
}

function magicOf(buf) {
  const u = new Uint8Array(buf);
  if (u.length < 4) return '';
  return String.fromCharCode(u[0], u[1], u[2], u[3]);
}

function assetUrlAt(dir, id) {
  return `${dir}/${encodeURIComponent(String(id))}.bin.gz`;
}

/**
 * 按候选目录依次尝试（从当前游标开始）。
 * 只有「404」才轮换：网络错误/超时/协议不允许换目录也没用，直接如实失败。
 */
async function fetchAssetBytes(id) {
  const list = geomBaseCandidates();
  const order = [];
  for (let i = 0; i < list.length; i += 1) order.push(list[(baseCursor + i) % list.length]);
  let lastErr = null;
  for (let i = 0; i < order.length; i += 1) {
    const dir = order[i];
    try {
      return { raw: await fetchOnce(assetUrlAt(dir, id)), url: assetUrlAt(dir, id), dir };
    } catch (err) {
      lastErr = err;
      stats.requests += 1;
      const code = String((err && err.code) || '');
      const is404 = code === 'http-404';
      if (!is404 || i === order.length - 1) throw err;
      // 404 且还有候选：换下一个目录再试同一件，并把游标挪过去（后续件不再重复撞 404）
      baseCursor = (baseCursor + i + 1) % list.length;
      stats.baseRotations += 1;
    }
  }
  throw lastErr || Object.assign(new Error('no candidate'), { code: 'network-or-cors' });
}

async function fetchOnce(url) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS) : 0;
  try {
    const res = await fetch(url, ctl ? { signal: ctl.signal, cache: 'no-store' } : { cache: 'no-store' });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: `http-${res.status}` });
    return await res.arrayBuffer();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function classifyFetchError(err) {
  const g = globals();
  if (g && g.location && g.location.protocol === 'file:') return 'file-protocol';
  if (err && err.code) return String(err.code);
  const msg = String((err && err.message) || err);
  if (/timeout|aborted/i.test(msg)) return 'timeout';
  return 'network-or-cors';
}

/** 失败的技术细节（例如具体是哪一段越界），只进诊断，不进用户文案。 */
const failureDetail = new Map();

function rememberFailure(id, reason, detail = '') {
  failures.set(id, reason);
  if (detail) failureDetail.set(id, String(detail)); else failureDetail.delete(id);
  stats.failed += 1;
  stats.byReason[reason] = (stats.byReason[reason] || 0) + 1;
}

function trimDecoded() {
  while (decoded.size > DECODED_LIMIT) {
    const oldest = decoded.keys().next().value;
    if (oldest === undefined) return;
    decoded.delete(oldest);
  }
}

/**
 * 按需加载一件的真实几何。
 *
 * 语义：
 *   · 同一件只发一次请求（在途 Promise 去重，第二次调用直接拿同一个 Promise）；
 *   · 已命中内存缓存时同步可用（`peekGeomAsset`），本函数仍返回缓存对象；
 *   · **任何失败都返回 null，绝不抛**（file://、404、解压失败、格式不符…）；
 *   · 成功后通知所有监听器（上层据此清理显示缓存并让 UI 重绘该件）。
 *
 * @param {string} partId
 * @returns {Promise<{groups:object, lines:object, bbox:object, triCount:number}|null>}
 */
export async function loadGeomAsset(partId) {
  const id = String(partId ?? '');
  if (!id) return null;
  const cached = decoded.get(id);
  if (cached) return cached;
  const running = inflight.get(id);
  if (running) { stats.dedup += 1; return running; }

  const task = (async () => {
    const g = globals();
    if (g && g.location && g.location.protocol === 'file:') {
      // file:// 下 fetch 本地文件会被浏览器拒绝（CORS/协议），**先判**，省一次失败请求
      rememberFailure(id, 'file-protocol');
      return null;
    }
    const m = await ensureGeomManifest();
    if (!m) { rememberFailure(id, 'no-manifest'); return null; }
    if (!Object.prototype.hasOwnProperty.call(m.parts, id)) { rememberFailure(id, 'not-in-manifest'); return null; }

    // 候选目录轮换：serve 默认把页面放在 /dist/viewer.html，而资产在站点根 /catalog/geom
    const t0 = nowMs();
    let raw = null;
    let usedDir = '';
    try {
      const got = await fetchAssetBytes(id);
      raw = got.raw;
      usedDir = got.dir;
    } catch (err) {
      rememberFailure(id, classifyFetchError(err));
      return null;
    }
    stats.bytes += raw.byteLength;

    // 先认原始字节的 magic：某些静态服务器/代理会把 .gz 顺手解掉（Content-Encoding），
    // 这种情况下再解一次会炸，而正文其实已经是 BKG1。
    let plain = raw;
    if (magicOf(raw) !== GEOM_ASSET_MAGIC) {
      try { plain = await gunzip(raw); } catch (err) {
        rememberFailure(id, (err && err.code) || 'decompress-failed');
        return null;
      }
    }
    /**
     * 解码：不抛、失败返回 null（v1 int16 / v2 float32 由 header 的 version 决定）。
     * 未知版本/格式不符 → 这一件回退参数化外形，并记下原因给 UI 说明。
     */
    const out = decodeGeomAsset(plain, { quantScale: geomQuantScale() });
    if (!out) {
      rememberFailure(id, 'decode-failed', lastDecodeError);
      return null;
    }
    stats.decodeMs += nowMs() - t0;
    const record = { ...out, id, bytes: raw.byteLength, base: usedDir, loadedAt: Date.now() };
    decoded.set(id, record);
    trimDecoded();
    failures.delete(id);
    stats.ok += 1;
    notify(id, record);
    return record;
  })();

  inflight.set(id, task);
  try {
    return await task;
  } finally {
    if (inflight.get(id) === task) inflight.delete(id);
  }
}

function notify(partId, geom) {
  const info = { partId, triCount: geom ? geom.triCount || 0 : 0, source: 'asset' };
  for (const fn of [...listeners]) {
    try { fn(info); } catch { /* 监听器不许影响加载 */ }
  }
}

/**
 * 注册「某件真实几何加载完成」监听器（缩略图/详情/舞台据此重绘）。
 * @param {(info:{partId:string, triCount:number, source:'asset'})=>void} fn
 * @returns {()=>void} 取消注册
 */
export function registerListener(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 批量预取（去重、失败静默）。用于「库卡进入可视区」「模型用到的那批件」。
 * @param {Iterable<string>} ids
 * @returns {Promise<{requested:number, ok:number}>}
 */
export async function prefetchGeomAssets(ids) {
  const list = [...new Set([...(ids || [])].map(String).filter(Boolean))];
  if (!list.length) return { requested: 0, ok: 0 };
  await ensureGeomManifest();
  let ok = 0;
  await Promise.all(list.map(async (id) => {
    const got = await loadGeomAsset(id).catch(() => null);
    if (got) ok += 1;
  }));
  return { requested: list.length, ok };
}

/** 测试/重载用：清空所有内存状态（不触碰已注入的 window.__GEOM_ASSETS__）。 */
export function resetGeomAssetCaches() {
  decoded.clear();
  inflight.clear();
  failures.clear();
  failureDetail.clear();
  manifest = null;
  manifestPromise = null;
  manifestState = 'unknown';
  manifestError = '';
  stats.requests = 0; stats.ok = 0; stats.failed = 0; stats.bytes = 0; stats.decodeMs = 0; stats.dedup = 0; stats.baseRotations = 0;
  baseCursor = 0;
  stats.byReason = Object.create(null);
}