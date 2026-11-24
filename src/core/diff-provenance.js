// 照片 diff 报告的溯源层（只读计算，绝不改动任何评分 / 门禁 / 权重口径）。
//
// 要解决的问题：out/diff/report.json 里的分数本身不说明「这份报告对应哪个模型、哪批照片、哪一版
// 渲染代码」。输出目录一旦被复用（换模型、换照片、重建 viewer 后重跑），就无法判断新旧分数是否可比。
// 本模块只回答它**真能**回答的四件事，并把口径写清楚：
//   1) 模型：完整内存对象的稳定 JSON 哈希（含 meta/注释）+ 只含 parts[] 的语义摘要；
//   2) 照片清单：清单对象的稳定 JSON 哈希（实际内存语义）+ 每条进入对账流程条目的声明姿态；
//   3) 实际参与的照片文件：本次**确实读取过**的字节才有 sha256，未读取者显式 null（绝不猜测）；
//   4) 关键渲染 / 算法输入：模式 / 几何 / 画幅 / 掩膜高度 / manual elevation / LDraw 根、JOINT_W 权重，
//      以及真正驱动渲染的代码与资产指纹（diff.js、loader.mjs、dist/viewer.html、catalog/parts.json）。
//
// 两条硬纪律：
//   · 报告里不出现主机绝对路径：绝对路径一律降级为 { redacted: true, label, pathHash }；
//   · 不改变原输入对象：全部只读遍历（stableStringify），不写回、不排序原数组、不补默认字段。
//
// 分层口径（为什么有两个哈希）：
//   · model.hash / photosManifest.hash 是「整个对象」的指纹——注释、knownIssues 等叙述字段改动也会变，
//     用来回答「这份报告到底对应哪一版输入对象」；
//   · model.partsDigest 只含 parts[]，inputsHash 只聚合**真正影响本次渲染与打分**的输入，
//     因此「只改注释、不动零件」不会改变 inputsHash —— 这两个问题必须能分开回答。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BACKSLASH = String.fromCharCode(92);   // 源码里不出现反斜杠字面量，避免路径归一化处被转义误导

/** 溯源载荷的 schema 版本：字段语义变更时递增，读报告的人据此判断字段是否可比。 */
export const PROVENANCE_SCHEMA = 'diff-provenance/1';

/** 真正驱动 diff 渲染 / 打分的代码与资产文件（相对仓库根）。
 *  role 写明「它为什么算输入」，不是随手罗列：
 *   · diff.js 负责掩膜/打分/门禁与截图会话本身；
 *   · diff-provenance.js 负责指纹算法（算法变了旧指纹不可比）；
 *   · loader.mjs 决定 LDraw 几何解析与默认镜像根顺序（LDRAW_ROOTS）；
 *   · dist/viewer.html 是真正被 playwright 载入栅格化的页面模板；
 *   · catalog/parts.json 提供零件尺寸 / 原点映射（param 几何与 ldraw 对齐都靠它）。 */
export const CODE_INPUTS = Object.freeze([
  { path: 'src/core/diff.js', role: 'diff 掩膜/打分/门禁与渲染会话实现' },
  { path: 'src/core/roll-consensus.js', role: '全局滚转角共识门槛与逐照片滚转解析' },
  { path: 'src/core/external-photo-mask.js', role: '外部实拍二值掩膜读取、原照片与掩膜双重内容绑定' },
  { path: 'src/core/diff-provenance.js', role: '溯源指纹算法本身' },
  { path: 'src/ldraw/loader.mjs', role: 'LDraw 几何解析与默认镜像根顺序' },
  { path: 'dist/viewer.html', role: '实际被载入栅格化的查看器页面模板' },
  { path: 'catalog/parts.json', role: '零件尺寸/原点映射（渲染几何输入）' },
]);

/** 照片清单里会影响渲染姿态与打分的声明字段白名单（其余字段仍计入 manifest 哈希）。 */
export const DECLARED_PHOTO_KEYS = Object.freeze(['azimuth', 'elevation', 'state', 'subject', 'roll']);

/** 稳定 JSON 序列化：对象键排序、数组保序。与 src/core/session-store.js#stableStringify 同算法，
 *  因此「同一内容不同排版」得到同一哈希；test/diff-provenance.test.mjs 有一致性用例防漂移。 */
export function stableStringify(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'bigint') return JSON.stringify(value + 'n');
  if (Array.isArray(value)) return '[' + value.map((v) => stableStringify(v === undefined ? null : v)).join(',') + ']';
  if (t === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined && typeof value[k] !== 'function' && typeof value[k] !== 'symbol')
      .sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
  }
  return 'null';   // undefined / function / symbol
}

export const sha256Bytes = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const sha256Text = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
/** 任意 JSON 值的内容指纹（键序无关）。 */
export const hashOf = (value) => sha256Text(stableStringify(value));

/** 统一分隔符：不使用正则字面量，避免源码里出现反斜杠转义。 */
export const toPosixPath = (p) => String(p).split(BACKSLASH).join('/');

/** 路径的对外表示：绝对路径降级为 { redacted, label, pathHash }，相对路径只统一分隔符。
 *  label 只取最后一段（单段目录名不构成绝对路径泄漏），pathHash 是对完整路径的不可逆摘要。 */
export function pathRef(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const raw = input.trim();
  const normalized = toPosixPath(raw);
  const driveLetter = raw.length > 1 && raw[1] === ':' && /^[a-zA-Z]$/.test(raw[0]);
  const unc = normalized.startsWith('//');
  const isAbs = path.isAbsolute(raw) || driveLetter || unc;
  if (!isAbs) return { redacted: false, path: normalized };
  return { redacted: true, label: path.basename(normalized) || null, pathHash: sha256Text(normalized) };
}

/** 已读取字节的指纹。只对调用方**确实读进内存**的 Buffer 调用；本函数不读文件、不做猜测。 */
export function fileFingerprint(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? '');
  return { sha256: sha256Bytes(bytes), bytes: bytes.length };
}

const pickDefined = (obj, keys) => {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
};

/** 模型指纹：完整对象哈希 + parts[] 语义摘要 + 可读摘要（可读项只供人工确认，不用于比对）。 */
export function modelFingerprint(model) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const partNos = new Set(), colors = new Set(), steps = new Set();
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.part != null) partNos.add(String(p.part));
    if (p.color != null) colors.add(String(p.color));
    if (p.step != null) steps.add(String(p.step));
  }
  return {
    algorithm: 'stable-json-v1',
    hash: hashOf(model ?? null),
    partsDigest: hashOf(parts),
    summary: {
      partCount: parts.length,
      distinctPartNos: partNos.size,
      distinctColors: colors.size,
      distinctSteps: steps.size,
      format: typeof model?.format === 'string' ? model.format : null,
      version: model?.version ?? null,
      name: typeof model?.meta?.name === 'string' ? model.meta.name : null,
    },
  };
}

/** 照片清单指纹：整个清单对象（实际内存语义）+ 条目数与类型分布。 */
export function photosManifestFingerprint(photosSet) {
  const list = Array.isArray(photosSet?.photos) ? photosSet.photos : [];
  const counts = new Map();
  for (const p of list) {
    const k = typeof p?.kind === 'string' ? p.kind : '(none)';
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const kinds = {};
  for (const k of [...counts.keys()].sort()) kinds[k] = counts.get(k);
  return {
    algorithm: 'stable-json-v1',
    hash: hashOf(photosSet ?? null),
    photoCount: list.length,
    kinds,
  };
}

/** 照片目录指纹：**只读目录列表与文件大小**（不读未使用文件的字节），因此可以诚实地说
 *  「目录内容变了」而不声称「我核对了每个文件的内容」。列表指纹只由「文件名 + 字节数」决定，
 *  把目录整体拷到别处仍然可复算。 */
export function dirFingerprint(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  const abs = path.resolve(dir.trim());
  const ref = pathRef(abs);
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return { ...ref, listingHash: null, entryCount: null, fileCount: null, totalBytes: null, error: 'directory-unreadable' };
  }
  const rows = [];
  let totalBytes = 0, fileCount = 0;
  for (const ent of entries) {
    const name = typeof ent === 'string' ? ent : ent.name;
    let size = null;
    try {
      const st = fs.statSync(path.join(abs, String(name)));
      if (st.isFile()) { size = st.size; totalBytes += st.size; fileCount += 1; }
    } catch { /* 单个条目 stat 失败不影响整体列表指纹 */ }
    rows.push([String(name), size]);
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    ...ref,
    listingHash: hashOf(rows),
    entryCount: rows.length,
    fileCount,
    totalBytes,
  };
}

/** LDraw 镜像根：默认顺序来自 src/ldraw/loader.mjs#LDRAW_ROOTS（由 code 指纹钉住），
 *  显式 roots 只暴露「段名 + 路径摘要 + 是否存在」，不暴露绝对路径。 */
function ldrawRootsView(roots) {
  if (roots === undefined || roots === null) return { source: 'default' };
  if (!Array.isArray(roots)) return { source: 'invalid' };
  return {
    source: 'explicit',
    roots: roots.map((r) => {
      const abs = path.resolve(String(r));
      const ref = pathRef(abs);
      let exists = false;
      try { exists = fs.existsSync(abs); } catch { exists = false; }
      return { label: ref?.label ?? null, pathHash: ref?.pathHash ?? null, exists };
    }),
  };
}

/** 关键渲染 / 算法输入：runDiff 里**实际传下去**的值（不在这里复制默认值，避免与 diff.js 漂移）。
 *  projection 恒为 'ortho'：runDiff 的全部 shot/idShot 调用都带 ortho: true。 */
export function renderParamsFingerprint(params = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const values = {
    mode: p.mode ?? null,
    geom: p.geom ?? null,
    width: p.width ?? null,
    height: p.height ?? null,
    maskHeight: p.maskHeight ?? null,
    projection: 'ortho',
    manualEls: Array.isArray(p.manualEls) ? p.manualEls.slice() : null,
    photoFilter: Array.isArray(p.photoFilter) && p.photoFilter.length ? p.photoFilter.slice() : null,
    ldrawRoots: ldrawRootsView(p.ldrawRoots),
    ...(p.method ? { method: String(p.method) } : {}),
  };
  return {
    values,
    hash: hashOf(values),
    ...(p.method ? { method: String(p.method) } : {}),
  };
}

/** 代码 / 资产指纹：读取文件字节算 sha256（文件缺失记 missing，不抛错）。
 *  这是「这份报告是哪版渲染实现算出来的」的唯一可复算锚点。 */
export function codeFingerprint({ root = ROOT, files = CODE_INPUTS } = {}) {
  const list = Array.isArray(files) && files.length ? files : CODE_INPUTS;
  const out = [];
  for (const f of list) {
    const rel = typeof f === 'string' ? f : String(f.path);
    const role = typeof f === 'string' ? null : (f.role ?? null);
    const abs = path.resolve(root, rel);
    try {
      const buf = fs.readFileSync(abs);
      out.push({ path: rel, role, sha256: sha256Bytes(buf), bytes: buf.length });
    } catch {
      out.push({ path: rel, role, sha256: null, bytes: null, missing: true });
    }
  }
  return { files: out, hash: hashOf(out.map((f) => [f.path, f.sha256, f.bytes])) };
}

/** 汇总溯源载荷。**纯函数**：只读输入（model / photosSet / traced / params / weights），
 *  不修改、不排序、不补默认字段，因此可以安全地传冻结对象（测试有 Object.freeze 用例）。
 *  traced：本次真正进入对账循环的清单条目 [{ entry, outcome, reason? }]；
 *          outcome ∈ scored | skipped | missing-file | pending。
 *  photoBytes：Map<photoId, { sha256, bytes }>，只放**本次确实读取过**的照片字节。
 *  未出现在表里的照片，fileBytes 一律显式 null —— 报告绝不声称核对过没读的字节。 */
export function buildDiffProvenance({
  model = null,
  catalog = null,
  baked = null,
  photosSet = null,
  traced = [],
  photoBytes = null,
  dir = null,
  params = {},
  weights = null,
  codeRoot = ROOT,
  codeFiles = CODE_INPUTS,
} = {}) {
  const digestOf = (id) => {
    if (!photoBytes) return null;
    if (photoBytes instanceof Map) return photoBytes.get(id) ?? null;
    return photoBytes[id] ?? null;
  };
  const modelFp = modelFingerprint(model);
  // 调用方可能注入冻结目录或已烘焙几何，磁盘默认目录不能代表实际内存输入。
  const catalogFp = { source: 'runtime-object', hash: catalog == null ? null : hashOf(catalog) };
  const geometryFp = { source: baked == null ? 'parametric' : 'baked-payload', hash: baked == null ? null : hashOf(baked) };
  const manifestFp = photosManifestFingerprint(photosSet);
  const photos = [];
  for (const t of Array.isArray(traced) ? traced : []) {
    const entry = t && t.entry ? t.entry : null;
    if (!entry) continue;
    const digest = digestOf(entry.id ?? null);
    const item = {
      id: entry.id ?? null,
      kind: entry.kind ?? null,
      file: pathRef(entry.file),
      declared: pickDefined(entry, DECLARED_PHOTO_KEYS),
      outcome: typeof t.outcome === 'string' ? t.outcome : 'pending',
      fileBytes: digest ? { sha256: String(digest.sha256), bytes: Number(digest.bytes) } : null,
    };
    if (t.reason) item.reason = String(t.reason);
    if (entry.foregroundMask) item.foregroundMask = {
      declared: { ...pickDefined(entry.foregroundMask, ['sha256', 'photoSha256', 'method', 'reviewed', 'note']), file: pathRef(entry.foregroundMask.file) },
      actual: t.externalMask ?? null,
    };
    photos.push(item);
  }
  const dirFp = dirFingerprint(dir);
  const render = renderParamsFingerprint(params);
  const weightValues = weights && typeof weights === 'object' ? { ...weights } : null;
  const weightsFp = weightValues ? { ...weightValues, hash: hashOf(weightValues) } : null;
  const code = codeFingerprint({ root: codeRoot, files: codeFiles });
  const participating = photos.filter((p) => p.outcome === 'scored');
  // inputsHash 只聚合**实际参与**本次对账的输入：模型 parts 摘要 + 已打分照片的声明姿态与字节指纹
  // + 渲染参数 + 权重 + 代码指纹。因此「只改注释 / 只加一张未参与的照片」不会改变它。
  const inputsHash = hashOf({
    schema: PROVENANCE_SCHEMA,
    model: modelFp.partsDigest,
    catalog: catalogFp.hash,
    geometry: geometryFp,
    photos: participating.map((p) => [p.id, p.kind, p.declared, p.fileBytes ? p.fileBytes.sha256 : null, p.fileBytes ? p.fileBytes.bytes : null, ...(p.foregroundMask ? [p.foregroundMask] : [])]),
    render: render.values,
    weights: weightValues,
    code: code.files.map((f) => [f.path, f.sha256, f.bytes]),
  });
  return {
    schema: PROVENANCE_SCHEMA,
    model: modelFp,
    catalog: catalogFp,
    geometry: geometryFp,
    photosManifest: manifestFp,
    photos,
    dir: dirFp,
    render,
    weights: weightsFp,
    code,
    inputsHash,
    notes: {
      modelHash: '完整模型对象（含 meta/注释）的稳定 JSON 哈希：只改注释也会变',
      partsDigest: '只含 parts[] 的摘要：渲染真正消费的零件语义',
      manifestHash: '完整照片清单对象的稳定 JSON 哈希（键序/空白无关）',
      fileBytes: '只有本次确实读取过的照片字节才有 sha256；未读取为 null，不做任何猜测',
      paths: '绝对路径已降级为 { redacted: true, label, pathHash }，报告不含主机绝对路径',
      inputsHash: '只聚合实际参与本次对账的输入：模型 parts 摘要 + 已打分照片的声明姿态与字节指纹 + 渲染参数 + 权重 + 代码指纹',
      weights: '原样记录本次使用的权重对象（未改动任何评分口径）',
    },
  };
}

/** 把溯源载荷挂到报告上：返回**新对象**，不改原 report（其余字段逐字保留，评分/门禁口径不受影响）。
 *  传 null/undefined 时原样返回，便于调用方在无溯源信息时保持旧行为。 */
export function attachProvenance(report, provenance) {
  if (!report || typeof report !== 'object') throw new TypeError('attachProvenance 需要一个 report 对象');
  if (provenance === null || provenance === undefined) return report;
  return { ...report, provenance };
}
