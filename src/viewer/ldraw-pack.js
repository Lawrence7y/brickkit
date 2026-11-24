// 精选目录的 **LDraw 真实几何**（浏览器侧，纯函数 + 零依赖）。
//
// 为什么需要这个模块：
//   模型查看器的舞台在「模型内嵌了烘焙几何」时画真实网格，而**零件库卡片、详情预览、
//   缩略图**一直走 `geom.partGeometry()` 的参数化外形（实心 box + 凸点）。
//   于是同一件 3001 在库里像块方砖、在模型里能看到底部管腔——用户看到的就是
//   「库里画真、详情仍是方块」。
//
// 现在按 partId 统一取几何：先查本包（精选 165 件的 .dat 依赖闭包），命中就用真实网格，
// 未命中再回退参数化并在 UI 上如实标注「真实几何缺失」。**不是**加个角标就算修好——
// 显示路径真的换了，角标只是说明这件为什么仍是近似。
//
// 数据来源：`catalog/ldraw-pack.json`（tools/build-ldraw-pack.mjs 生成）
//   - LDraw.org 官方零件库快照，许可 CC BY 2.0（见包内 license 字段）
//   - 内容 = 522 个 .dat 原文（165 个精选零件 + 其子件与 primitive）的 gzip+base64
//   - 只读、离线：不联网、不依赖 File System Access
//
// 解析口径与 `src/ldraw/loader.mjs` 的 buildPartFromText 完全一致（同一套坐标系：
// 1 格 = 20 LDU、1 片 = 8 LDU；局部位 = (x/20, -y/20, -z/20) + ldrawOrigin；
// 产出「占地中心原点、底面 y=0、未旋转」），差别只有一个 —— 那边读文件，这边读包内文本。
// 之所以复制而不用：loader.mjs 依赖 node:fs / node:path，不能进浏览器包。

const LDU_PER_STUD = 20;

// 安装基准面规则（与 Node 侧共用同一实现，见 src/ldraw/datum.mjs）
import { resolveDisplayOrigin } from '../ldraw/datum.mjs';

/** 归一化引用（与 loader.mjs 的 normRef 同一规则）。 */
export function normRef(raw) {
  let s = String(raw ?? '').trim().toLowerCase();
  // 反斜杠 → 正斜杠（LDraw 历史上两种分隔符都有）
  s = s.split(String.fromCharCode(92)).join('/');
  if (s.startsWith('./')) s = s.slice(2);
  return s;
}

/**
 * 引用 → 镜像内候选路径。与 `src/ldraw/ldraw.js#refCandidates` 同规则，
 * 但**不做 fs 探测**（包是内存 Map，命中直接查表）。
 */
export function refCandidates(raw) {
  const ref = normRef(raw);
  if (!/^[a-z0-9][a-z0-9._/-]*\.dat$/.test(ref) || ref.split('/').includes('..')) return [];
  if (ref.startsWith('s/')) return [`parts/s/${ref.slice(2)}`];
  if (ref.startsWith('parts/') || ref.startsWith('p/')) return [ref];
  return [`parts/${ref}`, `p/${ref}`, `parts/s/${ref}`];
}

/** LDraw 行解析（与 loader.mjs#parseLine 同一语义，覆盖 type 0..5）。 */
export function parseLine(line) {
  const t = String(line).trim();
  if (!t) return null;
  const tok = t.split(/\s+/);
  const type = Number(tok[0]);
  if (!Number.isInteger(type) || type < 0 || type > 5) return null;
  if (type === 0) {
    return { type: 0, invertNext: /^0\s+BFC\s+INVERTNEXT\b/i.test(t) };
  }
  const color = Number(tok[1]);
  if (!Number.isInteger(color)) return null;
  const pt = (i) => [+tok[i], +tok[i + 1], +tok[i + 2]];
  const ok3 = (p) => p.every((v) => Number.isFinite(v));
  if (type === 1) {
    if (tok.length < 15) return null;
    const pos = pt(2);
    const m = [+tok[5], +tok[6], +tok[7], +tok[8], +tok[9], +tok[10], +tok[11], +tok[12], +tok[13]];
    if (!ok3(pos) || m.some((v) => !Number.isFinite(v))) return null;
    return { type: 1, color, pos, m, file: tok.slice(14).join(' ') };
  }
  if (type === 5) return { type: 5, color };
  const n = type === 2 ? 2 : type === 3 ? 3 : 4;
  if (tok.length < 2 + n * 3) return null;
  const pts = [];
  for (let k = 0; k < n; k++) { const p = pt(2 + k * 3); if (!ok3(p)) return null; pts.push(p); }
  return type === 2 ? { type: 2, color, a: pts[0], b: pts[1] } : { type, color, pts };
}

const det3 = (m) => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[2] * m[8] - m[5] * m[6]) + m[2] * (m[1] * m[7] - m[4] * m[6]);
const mul3 = (A, B) => [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c]));
const apply3 = (M, t, p) => [
  M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + t[0],
  M[3] * p[0] + M[4] * p[1] + M[5] * p[2] + t[1],
  M[6] * p[0] + M[7] * p[1] + M[8] * p[2] + t[2],
];
const r4 = (v) => Math.round(v * 1e4) / 1e4;

/**
 * 解析一个 .dat 文本为本地几何。
 * @param {string} text
 * @param {{resolve:(ref:string)=>string|null, color?:number, origin?:number[], fileName?:string, maxDepth?:number}} opts
 * @returns {{groups:Object<string,number[]>, lines:Object<string,number[]>, stats:object, notes:string[]}|null}
 */
export function buildPartFromText(text, opts = {}) {
  const { resolve, color = 16, origin = [0, 0, 0], fileName = '', maxDepth = 12 } = opts;
  if (typeof text !== 'string' || !text) return null;
  const groups = new Map();
  const lines = new Map();
  const notes = new Set();
  const stats = { triangles: 0, quads: 0, lineSegments: 0, type5: 0, malformed: 0, files: 1, missingFiles: 0, cycles: 0, tooDeep: 0 };
  const emit = (map, key, verts) => {
    let a = map.get(key);
    if (!a) map.set(key, (a = []));
    for (const v of verts) a.push(r4(v[0]), r4(v[1]), r4(v[2]));
  };
  const toLocal = (p) => [
    p[0] / LDU_PER_STUD + origin[0],
    -p[1] / LDU_PER_STUD + origin[1],
    -p[2] / LDU_PER_STUD + origin[2],
  ];
  const effColor = (c, cur) => (c === 16 || c === 24 ? cur : String(c));

  const snapshot = () => new Map([...groups].map(([k, a]) => [k, a.length]));
  const invertSince = (saved) => {
    for (const [k, a] of groups) {
      const n = saved.get(k) ?? 0;
      for (let i = n; i + 8 < a.length; i += 9) {
        const t = [a[i + 3], a[i + 4], a[i + 5]];
        a[i + 3] = a[i + 6]; a[i + 4] = a[i + 7]; a[i + 5] = a[i + 8];
        a[i + 6] = t[0]; a[i + 7] = t[1]; a[i + 8] = t[2];
      }
    }
  };

  const walk = (txt, M, t, cur, depth, flip, stack) => {
    if (depth > maxDepth) { stats.tooDeep++; return; }
    let invertNext = false;
    for (const raw of txt.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      const l = parseLine(raw);
      if (!l) { stats.malformed++; continue; }
      if (l.type === 0) { if (l.invertNext) invertNext = true; continue; }
      if (l.type === 5) { stats.type5++; continue; }
      if (l.type === 1) {
        const key = normRef(l.file);
        const pending = invertNext;
        invertNext = false;
        if (stack.has(key)) { stats.cycles++; notes.add(`cycle:${key}`); continue; }
        const child = resolve(l.file);
        if (!child) { stats.missingFiles++; notes.add(`missing:${key}`); continue; }
        const childFlip = flip !== (det3(l.m) < 0);
        const saved = pending ? snapshot() : null;
        stack.add(key); stats.files++;
        walk(child, mul3(M, l.m), apply3(M, t, l.pos), effColor(l.color, cur), depth + 1, childFlip, stack);
        stack.delete(key);
        if (saved) invertSince(saved);
        continue;
      }
      const col = effColor(l.color, cur);
      if (l.type === 2) { emit(lines, col, [toLocal(apply3(M, t, l.a)), toLocal(apply3(M, t, l.b))]); stats.lineSegments++; continue; }
      const pts = l.pts.map((p) => toLocal(apply3(M, t, p)));
      if (l.type === 3) {
        if (flip) pts.reverse();
        emit(groups, col, pts); stats.triangles++;
      } else {
        let tris = [[pts[0], pts[1], pts[2]], [pts[0], pts[2], pts[3]]];
        if (flip) tris = tris.map((x) => [x[0], x[2], x[1]]);
        for (const tr of tris) emit(groups, col, tr);
        stats.quads++;
      }
    }
  };

  walk(text, [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0], String(color), 0, false,
    new Set(fileName ? [normRef(fileName)] : []));
  return { groups: Object.fromEntries(groups), lines: Object.fromEntries(lines), stats, notes: [...notes] };
}

/**
 * 解包 `catalog/ldraw-pack.json` 的 blob（gzip+base64）→ Map<rel, text>。
 * 浏览器里用 `DecompressionStream('gzip')`；Node（测试）用 zlib。
 * @param {string} b64
 * @returns {Promise<Map<string,string>>}
 */
export async function decodePackBlob(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const text = await gunzipToText(bytes);
  const map = new Map();
  for (const chunk of text.split('\n@@FILE@@\n')) {
    const nl = chunk.indexOf('\n');
    if (nl <= 0) continue;
    map.set(chunk.slice(0, nl), chunk.slice(nl + 1));
  }
  return map;
}

async function gunzipToText(bytes) {
  if (typeof DecompressionStream === 'function') {
    const ds = new DecompressionStream('gzip');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    return await new Response(stream).text();
  }
  // Node（单测 / 构建期预检）
  const zlibName = 'node:zlib';
  const { gunzipSync } = await import(/* @vite-ignore */ zlibName);
  return gunzipSync(bytes).toString('utf8');
}

/**
 * 显示几何的自检（不是位移步骤 —— 位移已由 origin 在解析时完成）。
 *
 * 关键区分：`bottomY < 0` **不一定是错误**。
 *   下挂支架（99781/44728/36841）、底面销孔凸台（18677/2444）、球头/夹口（14417/14418/60470）
 *   在安装面以下本来就有真实结构（"正常下挂/突出结构"）。基准面正确时，这些件的
 *   网格最低点**就应该**低于 y=0。
 *   真正的错误是：基准面推导说「安装面以下有 X 片材料」，而解析后的网格底部不是 −X。
 *   所以这里核对的是 **bottomY 与 datum.extentBelowPlates 是否一致**，而不是 bottomY 是否 0。
 *
 * 不整体缩放：真实高度与目录 h 的差如实记录在 fit.heightDelta，供账本与 UI 核对。
 *
 * @param {object} built  buildPartFromText 的产物
 * @param {object} datum  deriveDatum 的结论
 * @returns {object} built（附带 built.fit）
 */
export function fitToDeclaredFrame(built, datum) {
  if (!built || !built.groups) return built;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const arr of Object.values(built.groups)) {
    for (let i = 1; i < arr.length; i += 3) {
      const y = arr[i];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minY)) return built;
  const declaredH = datum && Number.isFinite(datum.declaredH) ? datum.declaredH * 0.4 : 0;
  const realH = maxY - minY;
  const PLATE = 0.4;
  // 期望最低点 = −(全量几何伸到安装面以下的深度)。用**全量**而不是主体：
  // 夹口下颌（11476/63868/60470）和杆端这类外挑图元本来就在安装面下方，
  // 它们属于「正常下挂/突出结构」，不是错位。用主体去算会把它们误判成残差。
  const belowPlates = datum && Number.isFinite(datum.extentBelowAllPlates)
    ? datum.extentBelowAllPlates
    : (datum && Number.isFinite(datum.extentBelowPlates) ? datum.extentBelowPlates : 0);
  const expectBottom = +(-belowPlates * PLATE).toFixed(3);
  const residual = +(minY - expectBottom).toFixed(4);
  built.fit = {
    /** 解析后网格最低点（格；下挂件的负值是正确的，见上） */
    bottomY: +minY.toFixed(4),
    /** 期望最低点 = −(安装面以下材料厚度) */
    expectedBottomY: expectBottom,
    /** 安装面以下的真实结构（格，>0 = 正常下挂，不是缺陷） */
    hangsBelow: datum && Number.isFinite(datum.extentBelowPlates) ? +(datum.extentBelowPlates * PLATE).toFixed(3) : 0,
    realHeight: +realH.toFixed(3),
    declaredHeight: declaredH ? +declaredH.toFixed(3) : null,
    /** 真实高度 − 声明高度（正 = 网格更高；不缩放去迁就目录） */
    heightDelta: declaredH ? +(realH - declaredH).toFixed(3) : null,
    basis: datum ? datum.basis : null,
    anomaly: datum ? datum.anomaly : null,
  };
  if (Math.abs(residual) > 0.05) {
    // 基准面推导与解析结果不一致：不静默位移，标出来让账本与 UI 能发现
    built.fit.warning = `安装面残差 ${residual} 格（底面 ${minY.toFixed(3)}，期望 ${expectBottom}）`;
  }
  return built;
}

/**
 * 包 → partId 的几何解析器。
 *
 * @param {object} a
 * @param {Map<string,string>} a.files   rel → .dat text
 * @param {object} [a.aliases]           目录编号 → 官方文件名主干
 * @param {(partId:string)=>{ldrawOrigin?:number[], h?:number, size?:number[]}|null} [a.defOf]
 *   取目录定义（只用 ldrawOrigin/h/size 三项）
 * @returns {{has:(id)=>boolean, build:(id, color)=>object|null, stats:object}}
 */
export function createPackGeometrySource({ files, aliases = {}, defOf = () => null } = {}) {
  const resolve = (raw) => {
    for (const cand of refCandidates(raw)) {
      const t = files.get(cand);
      if (typeof t === 'string') return t;
    }
    return null;
  };
  const cache = new Map();
  const stats = { hits: 0, misses: 0, aligned: 0, misaligned: 0, anomalies: {} };

  function officialName(id) {
    return aliases[String(id)] || String(id);
  }

  function has(id) {
    const file = `${officialName(id)}.dat`;
    return refCandidates(file).some((c) => typeof files.get(c) === 'string');
  }

  function build(id, color = 16) {
    const key = `${id}|${color}`;
    if (cache.has(key)) return cache.get(key);
    const official = officialName(id);
    const fileName = `${official}.dat`;
    const text = resolve(fileName);
    if (!text) { stats.misses += 1; cache.set(key, null); return null; }
    const def = defOf(id) || null;
    /**
     * 安装基准面：结构与目录两路证据都交给 `resolveDisplayOrigin` 判定，
     * 不再「照抄 ldrawOrigin」也不再「取包围盒最低点」（两者都会把某些件放错层位，
     * 详见 src/ldraw/datum.mjs 的文件头）。
     */
    const { origin, datum } = resolveDisplayOrigin(text, {
      resolve,
      declaredH: def && Number.isFinite(def.h) ? def.h : null,
      ldrawOrigin: def && Array.isArray(def.ldrawOrigin) ? def.ldrawOrigin : null,
      catalogOrigins: def && Array.isArray(def.ldrawOrigin) ? [def.ldrawOrigin] : [],
    });
    const built = buildPartFromText(text, { resolve, color, origin, fileName });
    if (!built) { stats.misses += 1; cache.set(key, null); return null; }
    // 自检：网格底部必须落在「安装面 + 下挂结构」期望的位置（不改几何，只核对并记录）
    fitToDeclaredFrame(built, datum);
    if (!built.fit || built.fit.warning) stats.misaligned += 1;
    else stats.aligned += 1;
    if (datum.anomaly !== 'ok') stats.anomalies[datum.anomaly] = (stats.anomalies[datum.anomaly] || 0) + 1;
    built.partId = String(id);
    built.official = official;
    built.fromPack = true;
    built.datum = datum;
    stats.hits += 1;
    cache.set(key, built);
    return built;
  }

  return { has, build, stats, resolve, officialName };
}
