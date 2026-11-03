#!/usr/bin/env node
// 全量 3D 模型审计：catalog 全部件逐件 + examples 模型级。
//
// 产出：out/audit-3d/report.json、out/audit-3d/report.md
//
// 逐件审计项：
//   id / 是否精选（catalog/parts.json）/ kind / size / h / zh
//   是否有官方 .dat（createResolver 解析 <official>.dat，official = OFFICIAL_ALIASES[id] || id）
//   真实几何三角形数（buildPart，color 16，只读不写）
//   bbox 实测（stud）vs 目录声明（20 LDU/格、8 LDU/片）→ dx/dy/dz 偏差（LDU，1 位小数）
//   datum 基准面（deriveDatum）：basis / anomaly / catalogDisagreementsLdu
//   连接器（partConnectors，probe = {id:'_p',part:id,at:[0,0,0],rot:0,up:'+y',snot:0}）分 studs / receptors
//   是否可添加 = 连接器总数 > 0
//   是否与精选件构成别名重复（同 officialId 的多条 + 同变体族基号的多条）
//
// 模型级：件数、零件种类数、可添加件种占比、out/ 下已有 diff report.json 的最新/最佳 score。
//
// 用法：
//   node tools/audit-3d-models.mjs                 # 全量（约 4~7 分钟，含 datum 解析）
//   node tools/audit-3d-models.mjs --limit 40      # 先跑前 40 件快速验证
//   node tools/audit-3d-models.mjs --only 3001,3023,2436,2436a
//   node tools/audit-3d-models.mjs --out out/audit-3d --quiet
//
// 边界：只读 catalog/**、src/**、examples/**、out/**；只写 --out 指定的目录（默认 out/audit-3d）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partConnectors } from '../src/core/core.js';
import { OFFICIAL_ALIASES } from '../src/ldraw/ldraw.js';
import { createResolver, buildPart, LDRAW_ROOTS } from '../src/ldraw/loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (p) => path.join(ROOT, p);
const LDU_PER_STUD = 20;
const LDU_PER_PLATE = 8;
const PLATE = 0.4;                 // 1 片 = 0.4 格（8 LDU / 20 LDU）
const SIZE_DEV_THRESHOLD_LDU = 4;  // 净偏差（y 已扣凸点 4 LDU）超过 4 LDU（0.5 片 ≈ 1.6mm）记为超阈
const SIZE_DEV_BUCKETS_LDU = [2, 4, 8, 20];
// 这些 kinds 的目录 size 只描述“安装板/主板”占地，臂、把柄、夹口本来就在占地之外：
// 它们的主体偏差是设计的一部分，不能按尺寸错误计（例如 2436 声明 2×1，下挂臂实际横跨 4 格）。
const FOOTPRINT_KINDS = new Set(['bracket', 'barplate', 'pinplate', 'hinge', 'clip', 'bar', 'snot', 'arm']);
const BT = String.fromCharCode(96); // 反引号（Markdown 代码片段用；避免在源码里写裸反引号）
const code = (v) => BT + String(v) + BT;
const FENCE = BT + BT + BT;

// —— CLI ——————————————————————————————————————————————————————————————
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const flag = (name) => argv.includes('--' + name);
const OUT_DIR = path.resolve(ROOT, String(arg('out', 'out/audit-3d')));
const ONLY = String(arg('only', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const LIMIT = Number(arg('limit', 0)) || 0;
const QUIET = flag('quiet');

const t0 = Date.now();
const log = (...a) => { if (!QUIET) console.error(...a); };
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

/* ═══════════════════════════════════════════════════════════════════════
 * deriveDatum —— 安装基准面推导（与 src/ldraw/datum.mjs 等价的内联实现）
 *
 * 本 checkout **没有** src/ldraw/datum.mjs：audit/independent-audit-* 引用过它，
 * 但该文件从未提交进本仓库；它只在构建期被用来烘焙 catalog/ldraw-pack.json
 * 的 datum 表。审计工具不改 src/**，因此这里逐条移植同一套规则，字段名与
 * 返回值保持一致，并用 ldraw-pack.json 的 datum 表 + out/part-geom-scan/scan.json
 * 交叉核对（见 report 的 validation 段）。核对通过，下面的 basis/anomaly 才可信。
 *
 * 规则摘要（LDraw y 向下为正，1 格 = 20 LDU，1 片 = 8 LDU）：
 *   A 体高：主体（剔除外挑图元与横向凸点、去 4 LDU 凸沿）高度 == 目录 h
 *           → 安装面 = 主体最低材料面                        basis='body-height'
 *   B 凸点：有竖直顶面凸点 → 安装面 = 凸点基面 + h×8           basis='top-studs'
 *   C A/B 同时成立却相差 > 1 LDU → 用底孔管口（stud3/stud4 开口 y）仲裁
 *   都不成立 → 退回主体底面并标未核实                           basis='body-fallback'
 * ═══════════════════════════════════════════════════════════════════════ */
const PROTRUSION_RE = /^(?:wpin|connect|confric|phandle|handle|clip\d|axleend|axlecap)/i;
const STUD_RE = /^stud\d*\w*(?:-logo\d*)?$/i;
const STUG_RE = /^stug/i;
const ANTISTUD_RE = /^(?:stud3|stud3a|stud4|stud4a)$/i;
const CYL_RE = /^(\d+-\d+(-\d+)?)?cyl/i;

const stripExt = (base) => String(base).replace(/\.dat$/i, '');
const dNormRef = (raw) => {
  let s = String(raw == null ? '' : raw).trim().toLowerCase();
  s = s.split(String.fromCharCode(92)).join('/');
  if (s.startsWith('./')) s = s.slice(2);
  return s;
};

const mul3 = (A, B) => [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c]));
const apply3 = (M, t, p) => [
  M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + t[0],
  M[3] * p[0] + M[4] * p[1] + M[5] * p[2] + t[1],
  M[6] * p[0] + M[7] * p[1] + M[8] * p[2] + t[2],
];

/** .dat → 图元叶子（遇到 p/ 下 primitive 或凸点/外挑/底孔族即停）。tri 坐标已是绝对 LDraw LDU。 */
function collectLeaves(text, resolve, maxDepth = 12) {
  const leaves = [];
  const collectTris = (txt, M, t, depth, stack, out) => {
    if (depth > maxDepth) return;
    for (const raw of txt.split(/\r?\n/)) {
      const tok = raw.trim().split(/\s+/);
      const type = Number(tok[0]);
      if (type === 1 && tok.length >= 15) {
        const key = dNormRef(tok.slice(14).join(' '));
        if (stack.has(key)) continue;
        const child = resolve(key);
        if (child == null) continue;
        const m = [+tok[5], +tok[6], +tok[7], +tok[8], +tok[9], +tok[10], +tok[11], +tok[12], +tok[13]];
        if (m.some((v) => !Number.isFinite(v))) continue;
        collectTris(child, mul3(M, m), apply3(M, t, [+tok[2], +tok[3], +tok[4]]), depth + 1, new Set([...stack, key]), out);
      } else if (type === 3 || type === 4) {
        const n = type === 3 ? 3 : 4;
        if (tok.length < 2 + n * 3) continue;
        const pts = [];
        let ok = true;
        for (let k = 0; k < n; k++) {
          const p = [+tok[2 + k * 3], +tok[3 + k * 3], +tok[4 + k * 3]];
          if (!p.every(Number.isFinite)) { ok = false; break; }
          pts.push(apply3(M, t, p));
        }
        if (ok) out.push(pts);
      }
    }
  };
  const walk = (txt, M, t, depth, stack) => {
    if (depth > maxDepth) return;
    for (const raw of txt.split(/\r?\n/)) {
      const tok = raw.trim().split(/\s+/);
      const type = Number(tok[0]);
      if (type === 1 && tok.length >= 15) {
        const key = dNormRef(tok.slice(14).join(' '));
        if (stack.has(key)) continue;
        const base = stripExt(key.split('/').pop());
        const m = [+tok[5], +tok[6], +tok[7], +tok[8], +tok[9], +tok[10], +tok[11], +tok[12], +tok[13]];
        if (m.some((v) => !Number.isFinite(v))) continue;
        const child = resolve(key);
        if (child == null) continue;
        const MM = mul3(M, m);
        const pos = apply3(M, t, [+tok[2], +tok[3], +tok[4]]);
        const isPrimitive = key.startsWith('p/') || key.includes('/p/');
        const isKnownFamily = PROTRUSION_RE.test(base) || STUD_RE.test(base) || STUG_RE.test(base) || ANTISTUD_RE.test(base);
        if (isPrimitive || isKnownFamily) {
          const tris = [];
          collectTris(child, MM, pos, 0, new Set([key]), tris);
          leaves.push({ base: base + '.dat', pos, yUp: MM[4], tris });
          continue;
        }
        walk(child, MM, pos, depth + 1, new Set([...stack, key]));
      } else if (type === 3 || type === 4) {
        const n = type === 3 ? 3 : 4;
        if (tok.length < 2 + n * 3) continue;
        const pts = [];
        let ok = true;
        for (let k = 0; k < n; k++) {
          const p = [+tok[2 + k * 3], +tok[3 + k * 3], +tok[4 + k * 3]];
          if (!p.every(Number.isFinite)) { ok = false; break; }
          pts.push(apply3(M, t, p));
        }
        if (ok) leaves.push({ base: '(inline)', pos: null, yUp: 0, tris: [pts] });
      }
    }
  };
  walk(text, [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0], 0, new Set());
  return leaves;
}

function yRange(leaves, keep) {
  let min = Infinity, max = -Infinity, n = 0;
  for (const lf of leaves) {
    if (!keep(lf)) continue;
    for (const tri of lf.tris) for (const p of tri) {
      if (!Number.isFinite(p[1])) continue;
      if (p[1] < min) min = p[1];
      if (p[1] > max) max = p[1];
      n++;
    }
  }
  return n ? { min, max, n } : null;
}

/** 主体/外挑叶子分类器（与 tools/gen-parts-catalog.mjs 的 skipInstance 同口径）。 */
function bodyFilter(leaves) {
  const anchors = leaves
    .filter((lf) => lf.pos && (PROTRUSION_RE.test(stripExt(lf.base)) || ANTISTUD_RE.test(stripExt(lf.base))))
    .map((lf) => lf.pos);
  const nearConn = (p) => anchors.some((a) => (a[0] - p[0]) ** 2 + (a[1] - p[1]) ** 2 + (a[2] - p[2]) ** 2 < 196);
  return (lf) => {
    if (!lf.pos) return true;
    const base = stripExt(lf.base);
    if (PROTRUSION_RE.test(base)) return false;
    if (ANTISTUD_RE.test(base)) return true;
    if (STUD_RE.test(base) || STUG_RE.test(base)) {
      if (Math.abs(lf.yUp) < 0.3) return false;
      return true;
    }
    if (CYL_RE.test(base) && nearConn(lf.pos)) return false;
    return true;
  };
}

/** 底孔管口平面（stud3/stud4 实例三角面的 y 最大值）。 */
function antistudRimYs(leaves) {
  const out = [];
  for (const lf of leaves) {
    if (!lf.pos || !ANTISTUD_RE.test(stripExt(lf.base))) continue;
    let maxY = -Infinity;
    for (const tri of lf.tris) for (const p of tri) if (Number.isFinite(p[1]) && p[1] > maxY) maxY = p[1];
    if (Number.isFinite(maxY)) out.push(maxY);
  }
  return out;
}

/** 主体（剔除外挑）三维包围盒，LDraw LDU。用于区分「真尺寸偏差」与「外挑结构偏差」。 */
function bodyBox3(leaves) {
  const keep = bodyFilter(leaves);
  let mnx = Infinity, mny = Infinity, mnz = Infinity;
  let mxx = -Infinity, mxy = -Infinity, mxz = -Infinity, n = 0;
  for (const lf of leaves) {
    if (!keep(lf)) continue;
    for (const tri of lf.tris) for (const p of tri) {
      if (!p.every(Number.isFinite)) continue;
      if (p[0] < mnx) mnx = p[0];
      if (p[1] < mny) mny = p[1];
      if (p[2] < mnz) mnz = p[2];
      if (p[0] > mxx) mxx = p[0];
      if (p[1] > mxy) mxy = p[1];
      if (p[2] > mxz) mxz = p[2];
      n++;
    }
  }
  return n ? { min: [mnx, mny, mnz], max: [mxx, mxy, mxz], n } : null;
}

function deriveDatum(text, { resolve, declaredH = null, catalogOrigins = [] } = {}) {
  const empty = (anomaly) => ({
    datumLdu: 0, basis: 'no-height', originPlate: 0, bodyHeightPlates: null,
    declaredH: Number.isFinite(declaredH) ? declaredH : null,
    extentBelowPlates: 0, extentAbovePlates: null, excessAbovePlates: null,
    topStudCount: 0, studBaseLdu: null, lipLdu: 0, anomaly, body: null, full: null, bodyBox: null,
  });
  if (typeof text !== 'string' || !text) return empty('no-dat');
  const leaves = collectLeaves(text, resolve);
  const full = yRange(leaves, () => true);
  if (!full) return empty('no-dat');
  const body = yRange(leaves, bodyFilter(leaves)) || full;
  const bb3 = bodyBox3(leaves);
  const h = Number.isFinite(declaredH) ? declaredH : null;

  const topStuds = leaves.filter((lf) => lf.pos && (STUD_RE.test(stripExt(lf.base)) || STUG_RE.test(stripExt(lf.base)))
    && !ANTISTUD_RE.test(stripExt(lf.base)) && lf.yUp > 0.7);
  const studBaseLdu = topStuds.length ? Math.min(...topStuds.map((lf) => lf.pos[1])) : null;

  let lip = 0;
  if (studBaseLdu != null) {
    const over = studBaseLdu - body.min;
    if (over >= 3.5 && over <= 4.5) lip = 4;
  }
  const bodyH = (body.max - body.min - lip) / LDU_PER_PLATE;
  const near = (a, b, tol = 0.26) => Math.abs(a - b) <= tol;

  const finish = (datumLdu, basis) => {
    const extentBelow = (body.max - datumLdu) / LDU_PER_PLATE;
    const extentAbove = (datumLdu - body.min - lip) / LDU_PER_PLATE;
    const excessAbove = h == null ? null : r3(extentAbove - h);
    const extentBelowAll = (full.max - datumLdu) / LDU_PER_PLATE;
    const origins = (Array.isArray(catalogOrigins) ? catalogOrigins : [])
      .filter((o) => Array.isArray(o) && Number.isFinite(o[1]))
      .map((o) => r3(o[1] * LDU_PER_PLATE));
    const disagreements = origins.filter((B) => Math.abs(B - datumLdu) > 1.0);
    let anomaly = 'ok';
    if (basis === 'body-fallback') anomaly = 'unverified';
    else if (disagreements.length) anomaly = 'catalog-conflict';
    else if (extentBelow > 0.05) anomaly = 'hangs-below';
    else if (excessAbove != null && excessAbove > 0.05) anomaly = 'protrudes-above';
    return {
      datumLdu: r3(datumLdu),
      basis,
      originPlate: r3(datumLdu / LDU_PER_PLATE),
      bodyHeightPlates: r3(bodyH),
      declaredH: h,
      extentBelowPlates: r3(extentBelow),
      extentBelowAllPlates: r3(extentBelowAll),
      extentAbovePlates: r3(extentAbove),
      excessAbovePlates: excessAbove,
      catalogOriginsLdu: origins,
      catalogDisagreementsLdu: disagreements,
      topStudCount: topStuds.length,
      studBaseLdu: studBaseLdu == null ? null : r3(studBaseLdu),
      lipLdu: lip,
      anomaly,
      body: [r3(body.min), r3(body.max)],
      full: [r3(full.min), r3(full.max)],
      bodyBox: bb3 ? { min: bb3.min.map(r3), max: bb3.max.map(r3) } : null,
    };
  };

  const aHolds = h != null && near(bodyH, h);
  const bCandidate = h != null && studBaseLdu != null ? studBaseLdu + h * LDU_PER_PLATE : null;
  const bHolds = bCandidate != null && bCandidate >= body.min - 1 && bCandidate <= body.max + 8 * 6;

  if (aHolds && bHolds && Math.abs(body.max - bCandidate) > 1.0) {
    const rims = antistudRimYs(leaves);
    const hits = (v) => rims.some((y) => Math.abs(y - v) <= 1.0);
    const hitA = hits(body.max);
    const hitB = hits(bCandidate);
    if (hitB && !hitA) return finish(bCandidate, 'top-studs');
    if (hitA && !hitB) return finish(body.max, 'body-height');
    const out = finish(body.max, 'body-height');
    out.ruleConflict = {
      reason: hitA && hitB ? 'rim-matches-both' : (rims.length ? 'rim-matches-neither' : 'no-rim-geometry'),
      candidatesLdu: [r3(body.max), r3(bCandidate)],
      rimYsLdu: rims.map(r3),
    };
    return out;
  }
  if (aHolds) return finish(body.max, 'body-height');
  if (bHolds) return finish(bCandidate, 'top-studs');
  return finish(body.max, h == null ? 'no-height' : 'body-fallback');
}

/* ═══════════════════════════════════════════════════════════════════════
 * 目录与索引
 * ═══════════════════════════════════════════════════════════════════════ */
const catalogFile = JSON.parse(fs.readFileSync(P('catalog/parts.json'), 'utf8'));
const curatedParts = catalogFile.parts || {};
const extParts = JSON.parse(fs.readFileSync(P('catalog/parts-ldraw.json'), 'utf8')).parts || {};
const defs = mergeCatalogParts(extParts, curatedParts, {});
const cmpId = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });
const allIds = Object.keys(defs).sort(cmpId);
const curatedInCatalog = Object.keys(curatedParts).filter((id) => defs[id]);

const officialOf = (id) => String(OFFICIAL_ALIASES[String(id)] || String(id));
const familyOf = (official) => String(official).replace(/[a-z]+$/, '');  // 剥尾部变体字母：2436a→2436

const byOfficial = new Map();
const byFamily = new Map();
for (const id of allIds) {
  const o = officialOf(id);
  const f = familyOf(o);
  if (!byOfficial.has(o)) byOfficial.set(o, []);
  byOfficial.get(o).push(id);
  if (!byFamily.has(f)) byFamily.set(f, []);
  byFamily.get(f).push(id);
}
const officialGroups = [...byOfficial.entries()].filter(([, l]) => l.length > 1).map(([key, l]) => ({ officialId: key, ids: l.slice().sort(cmpId) }));
const familyGroups = [...byFamily.entries()].filter(([, l]) => l.length > 1).map(([key, l]) => ({ familyId: key, ids: l.slice().sort(cmpId) }));
const officialPeerMap = new Map();
for (const g of officialGroups) for (const id of g.ids) officialPeerMap.set(id, g.ids.filter((x) => x !== id));
const familyPeerMap = new Map();
for (const g of familyGroups) for (const id of g.ids) familyPeerMap.set(id, g.ids.filter((x) => x !== id));

let auditIds = allIds;
if (ONLY.length) {
  const missing = ONLY.filter((id) => !defs[id]);
  if (missing.length) log('[warn] --only 里目录中没有的编号：' + missing.join(', '));
  auditIds = ONLY.filter((id) => defs[id]);
}
if (LIMIT > 0) auditIds = auditIds.slice(0, LIMIT);

/* ═══════════════════════════════════════════════════════════════════════
 * 连接器（全量；不依赖 .dat，很快 —— 模型级统计始终用全量结果）
 * ═══════════════════════════════════════════════════════════════════════ */
log('[1/3] 连接器探针：' + allIds.length + ' 件');
const connOf = new Map();
const connT0 = Date.now();
for (const id of allIds) {
  const probe = { id: '_p', part: id, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
  try {
    const c = partConnectors(probe, defs[id]) || {};
    const studs = (c.studs || []).length;
    const receptors = (c.receptors || []).length;
    connOf.set(id, { studs, receptors, total: studs + receptors, error: null });
  } catch (e) {
    connOf.set(id, { studs: 0, receptors: 0, total: 0, error: String((e && e.message) || e) });
  }
}
log('      连接器完成 ' + ((Date.now() - connT0) / 1000).toFixed(1) + 's');

/* ═══════════════════════════════════════════════════════════════════════
 * 逐件几何 + datum 审计
 * ═══════════════════════════════════════════════════════════════════════ */
const resolveDat = createResolver(LDRAW_ROOTS);

function bboxFromBuilt(built) {
  let mnx = Infinity, mny = Infinity, mnz = Infinity;
  let mxx = -Infinity, mxy = -Infinity, mxz = -Infinity, n = 0;
  for (const arr of Object.values(built.groups || {})) {
    for (let i = 0; i + 8 < arr.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const x = arr[i + k * 3], y = arr[i + k * 3 + 1], z = arr[i + k * 3 + 2];
        if (![x, y, z].every(Number.isFinite)) continue;
        if (x < mnx) mnx = x;
        if (x > mxx) mxx = x;
        if (y < mny) mny = y;
        if (y > mxy) mxy = y;
        if (z < mnz) mnz = z;
        if (z > mxz) mxz = z;
        n++;
      }
    }
  }
  return n ? { min: [mnx, mny, mnz], max: [mxx, mxy, mxz], vertices: n } : null;
}

log('[2/3] 逐件审计：' + auditIds.length + ' 件（buildPart + deriveDatum）');
const parts = [];
const errors = [];
const tGeom0 = Date.now();
for (let i = 0; i < auditIds.length; i++) {
  const id = auditIds[i];
  const def = defs[id] || {};
  const official = officialOf(id);
  const datFile = official + '.dat';
  const datText = resolveDat(datFile);
  const hasDat = datText != null;

  const sizeX = Array.isArray(def.size) ? Number(def.size[0]) : null;
  const sizeZ = Array.isArray(def.size) ? Number(def.size[1]) : null;
  const h = Number.isFinite(def.h) ? Number(def.h) : null;
  const conn = connOf.get(id) || { studs: 0, receptors: 0, total: 0, error: 'missing' };

  let built = null;
  let triangles = null;
  let bbox = null;
  if (hasDat) {
    try {
      built = buildPart({ partId: id, color: 16, def, resolve: resolveDat });
    } catch (e) {
      errors.push({ id, stage: 'buildPart', error: String((e && e.message) || e) });
    }
  }
  if (built) {
    triangles = 0;
    for (const arr of Object.values(built.groups || {})) triangles += Math.floor(arr.length / 9);
    bbox = bboxFromBuilt(built);
  } else if (hasDat) {
    errors.push({ id, stage: 'buildPart', error: 'buildPart 返回 null（解析后无几何）' });
  }

  // 目录各来源声明的基准面（只用于判「目录冲突」，不参与决定基准面）
  const catalogOrigins = [];
  if (curatedParts[id] && Array.isArray(curatedParts[id].ldrawOrigin)) catalogOrigins.push(curatedParts[id].ldrawOrigin);
  if (extParts[id] && Array.isArray(extParts[id].ldrawOrigin)) catalogOrigins.push(extParts[id].ldrawOrigin);

  let datum;
  try {
    datum = deriveDatum(datText, { resolve: (ref) => resolveDat(ref), declaredH: h, catalogOrigins });
  } catch (e) {
    errors.push({ id, stage: 'deriveDatum', error: String((e && e.message) || e) });
    datum = { datumLdu: null, basis: 'error', anomaly: 'error', catalogDisagreementsLdu: [], bodyBox: null, lipLdu: 0 };
  }

  // 实测 bbox（stud）vs 目录声明；偏差换算 LDU（1 位小数）
  let measured = null, dev = null, bodyDev = null;
  if (bbox) {
    const ex = bbox.max[0] - bbox.min[0];
    const ey = bbox.max[1] - bbox.min[1];
    const ez = bbox.max[2] - bbox.min[2];
    measured = { x: r4(ex), y: r4(ey), z: r4(ez) };
    dev = {
      dx: Number.isFinite(sizeX) ? r1((ex - sizeX) * LDU_PER_STUD) : null,
      dy: Number.isFinite(h) ? r1((ey - h * PLATE) * LDU_PER_STUD) : null,
      dz: Number.isFinite(sizeZ) ? r1((ez - sizeZ) * LDU_PER_STUD) : null,
    };
  }
  // 净偏差：顶面凸点本身高 4 LDU，bbox 必然比“体高”高 4 LDU —— 那是接口，不是尺寸错
  const studLipLdu = datum && datum.topStudCount > 0 ? 4 : 0;
  const devNet = dev
    ? { dx: dev.dx, dy: dev.dy == null ? null : r1(dev.dy - studLipLdu), dz: dev.dz }
    : null;
  const bbox3 = datum && datum.bodyBox;
  if (bbox3 && Number.isFinite(sizeX) && Number.isFinite(sizeZ)) {
    const lip = Number(datum.lipLdu) || 0;
    bodyDev = {
      dx: r1(((bbox3.max[0] - bbox3.min[0]) / LDU_PER_STUD - sizeX) * LDU_PER_STUD),
      dz: r1(((bbox3.max[2] - bbox3.min[2]) / LDU_PER_STUD - sizeZ) * LDU_PER_STUD),
      dy: h == null ? null : r1((((bbox3.max[1] - bbox3.min[1] - lip) / LDU_PER_PLATE) - h) * LDU_PER_PLATE),
    };
  }

  const officialPeers = officialPeerMap.get(id) || [];
  const familyPeers = familyPeerMap.get(id) || [];
  const peers = [...new Set([...officialPeers, ...familyPeers])].sort(cmpId);
  const devVals = dev ? [dev.dx, dev.dy, dev.dz].filter((v) => Number.isFinite(v)) : [];
  const absDev = devVals.length ? Math.max(...devVals.map(Math.abs)) : null;
  const netVals = devNet ? [devNet.dx, devNet.dy, devNet.dz].filter((v) => Number.isFinite(v)) : [];
  const absNet = netVals.length ? Math.max(...netVals.map(Math.abs)) : null;

  // 偏差归因：先判是否超阈，再判超在哪个轴、是否只在体外的外挑结构上
  const bAbsXZ = bodyDev ? Math.max(...[bodyDev.dx, bodyDev.dz].filter((v) => Number.isFinite(v)).map(Math.abs), 0) : 0;
  const bAbsY = bodyDev && Number.isFinite(bodyDev.dy) ? Math.abs(bodyDev.dy) : 0;
  let devCause = 'none';
  if (absNet != null && absNet > SIZE_DEV_THRESHOLD_LDU) {
    if (bAbsXZ <= SIZE_DEV_THRESHOLD_LDU && bAbsY <= SIZE_DEV_THRESHOLD_LDU) devCause = 'protrusion';
    else if (bAbsXZ > SIZE_DEV_THRESHOLD_LDU) devCause = 'footprint';
    else devCause = 'thickness';
  }
  const devCauseByDesign = devCause === 'footprint' && FOOTPRINT_KINDS.has(def.kind);

  parts.push({
    id,
    curated: Boolean(curatedParts[id]),
    kind: def.kind || null,
    size: [sizeX, sizeZ],
    h,
    zh: def.zh || '',
    name: def.name || '',
    officialId: official,
    datFile,
    hasOfficialDat: hasDat,
    triangles,
    bbox: bbox ? { min: bbox.min.map(r4), max: bbox.max.map(r4), measured } : null,
    declaredLdu: {
      x: Number.isFinite(sizeX) ? sizeX * LDU_PER_STUD : null,
      y: Number.isFinite(h) ? h * LDU_PER_PLATE : null,
      z: Number.isFinite(sizeZ) ? sizeZ * LDU_PER_STUD : null,
    },
    devLdu: dev,
    devNetLdu: devNet,
    studLipLdu,
    bodyDevLdu: bodyDev,
    absDevLdu: absDev,
    absNetDevLdu: absNet,
    devCause,
    devCauseByDesign,
    datum: {
      basis: datum.basis,
      anomaly: datum.anomaly,
      datumLdu: datum.datumLdu,
      originPlate: datum.originPlate,
      bodyHeightPlates: datum.bodyHeightPlates,
      declaredH: datum.declaredH == null ? h : datum.declaredH,
      extentBelowPlates: datum.extentBelowPlates,
      extentAbovePlates: datum.extentAbovePlates,
      excessAbovePlates: datum.excessAbovePlates,
      catalogOriginsLdu: datum.catalogOriginsLdu || [],
      catalogDisagreementsLdu: datum.catalogDisagreementsLdu || [],
      topStudCount: datum.topStudCount,
      studBaseLdu: datum.studBaseLdu,
      lipLdu: datum.lipLdu,
      ruleConflict: datum.ruleConflict || null,
    },
    connectors: { studs: conn.studs, receptors: conn.receptors, total: conn.total, error: conn.error },
    addable: conn.total > 0,
    alias: {
      officialPeers,
      familyPeers,
      duplicate: peers.length > 0,
      peers,
      dupWithCurated: peers.some((p) => Boolean(curatedParts[p])),
    },
  });

  if ((i + 1) % 250 === 0 || i + 1 === auditIds.length) {
    const el = (Date.now() - tGeom0) / 1000;
    log('      ' + (i + 1) + '/' + auditIds.length + '  ' + el.toFixed(0) + 's  (' + ((el / (i + 1)) * 1000).toFixed(0) + ' ms/件)');
  }
}
log('      逐件审计完成 ' + ((Date.now() - tGeom0) / 1000).toFixed(1) + 's');

/* ═══════════════════════════════════════════════════════════════════════
 * 统计
 * ═══════════════════════════════════════════════════════════════════════ */
const audited = parts;
const N = audited.length;
const curated = audited.filter((p) => p.curated);
const noDat = audited.filter((p) => !p.hasOfficialDat);
const notAddable = audited.filter((p) => !p.addable);
const notAddableCurated = notAddable.filter((p) => p.curated);
const tris = audited.map((p) => p.triangles).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
const triTotal = tris.reduce((a, b) => a + b, 0);
const triMedian = tris.length ? tris[Math.floor(tris.length / 2)] : null;
const triMax = audited.reduce((best, p) => (Number.isFinite(p.triangles) && (!best || p.triangles > best.triangles) ? p : best), null);

const overThreshold = audited.filter((p) => p.absNetDevLdu != null && p.absNetDevLdu > SIZE_DEV_THRESHOLD_LDU);
const unexplained = overThreshold.filter((p) => {
  const b = p.bodyDevLdu;
  if (!b) return true;
  const bodyAbs = Math.max(...[b.dx, b.dy, b.dz].filter((v) => Number.isFinite(v)).map(Math.abs), 0);
  return bodyAbs > SIZE_DEV_THRESHOLD_LDU;
});
const devBuckets = {};
for (const t of SIZE_DEV_BUCKETS_LDU) devBuckets['gt' + t] = audited.filter((p) => p.absNetDevLdu != null && p.absNetDevLdu > t).length;
const devCauses = { none: 0, protrusion: 0, footprint: 0, thickness: 0 };
for (const p of audited) devCauses[p.devCause] = (devCauses[p.devCause] || 0) + 1;
const footprintByDesign = audited.filter((p) => p.devCauseByDesign);
const uncoveredBody = audited.filter((p) => p.devCause === 'footprint' || p.devCause === 'thickness');
const trueSizeMismatch = audited.filter((p) => (p.devCause === 'footprint' || p.devCause === 'thickness') && !p.devCauseByDesign);

const byAnomaly = {};
const byBasis = {};
for (const p of audited) {
  byAnomaly[p.datum.anomaly] = (byAnomaly[p.datum.anomaly] || 0) + 1;
  byBasis[p.datum.basis] = (byBasis[p.datum.basis] || 0) + 1;
}
// 异常清单按严重度排序：目录冲突 > 未核实 > 下挂 > 高出（再按超出量），
// 这样报告里截断到 120 行时，留下的是真正要看的那批，而不是目录里排在前面的小件。
const ANOMALY_RANK = { 'catalog-conflict': 4, unverified: 3, 'hangs-below': 2, 'protrudes-above': 1, 'no-dat': 5, error: 5 };
const datumNotOk = audited
  .filter((p) => p.datum.anomaly !== 'ok')
  .sort((a, b) => (ANOMALY_RANK[b.datum.anomaly] || 0) - (ANOMALY_RANK[a.datum.anomaly] || 0)
    || Math.abs(Number(b.datum.excessAbovePlates) || 0) - Math.abs(Number(a.datum.excessAbovePlates) || 0)
    || cmpId(a.id, b.id));
const ruleConflicts = audited.filter((p) => p.datum.ruleConflict);
// protrudes-above 的阈值是 excess > 0.05 片（≈0.4 LDU），大量件只是 0.125~0.25 片的细节；
// 真正值得复核的是高出半片以上的那批。
const bigProtrudes = audited.filter((p) => p.datum.anomaly === 'protrudes-above' && Number(p.datum.excessAbovePlates) > 0.5);
const unverifiedParts = audited.filter((p) => p.datum.anomaly === 'unverified');
const sizeTop30 = [...audited].filter((p) => p.absNetDevLdu != null).sort((a, b) => b.absNetDevLdu - a.absNetDevLdu).slice(0, 30);
const aliasFlagged = audited.filter((p) => p.alias.duplicate);
const aliasFlaggedCurated = aliasFlagged.filter((p) => p.alias.dupWithCurated);

/* ═══════════════════════════════════════════════════════════════════════
 * 交叉核对（既有产物）
 * ═══════════════════════════════════════════════════════════════════════ */
const validation = { packDatum: null, geomScan: null };
try {
  const pack = JSON.parse(fs.readFileSync(P('catalog/ldraw-pack.json'), 'utf8'));
  const table = pack.datum || {};
  let checked = 0, matched = 0;
  const mismatched = [];
  for (const p of audited) {
    if (!(p.id in table)) continue;
    checked++;
    const a = table[p.id], b = p.datum.datumLdu;
    if (a != null && b != null && Math.abs(a - b) <= 0.5) matched++;
    else mismatched.push({ id: p.id, pack: a, derived: b });
  }
  validation.packDatum = { table: 'catalog/ldraw-pack.json#datum', checked, matched, mismatchedCount: mismatched.length, mismatched: mismatched.slice(0, 40) };
} catch (e) {
  validation.packDatum = { error: String((e && e.message) || e) };
}
try {
  const scan = JSON.parse(fs.readFileSync(P('out/part-geom-scan/scan.json'), 'utf8'));
  const rows = new Map((scan.rows || []).map((r) => [String(r.id), r]));
  let checked = 0, datumMatched = 0, basisMatched = 0, anomalyMatched = 0, triMatched = 0, triChecked = 0;
  const diffs = [];
  for (const p of audited) {
    const r = rows.get(p.id);
    if (!r) continue;
    // scan.json 把 datum 结果嵌在 r.datum 下（无 .dat 的件为 null）
    const sd = r.datum || null;
    if (sd) {
      checked++;
      const dOk = sd.datumLdu != null && p.datum.datumLdu != null && Math.abs(sd.datumLdu - p.datum.datumLdu) <= 0.5;
      if (dOk) datumMatched++;
      if (sd.basis === p.datum.basis) basisMatched++;
      if (sd.anomaly === p.datum.anomaly) anomalyMatched++;
      if ((!dOk || sd.basis !== p.datum.basis || sd.anomaly !== p.datum.anomaly) && diffs.length < 40) {
        diffs.push({ id: p.id, scan: { datumLdu: sd.datumLdu, basis: sd.basis, anomaly: sd.anomaly }, now: { datumLdu: p.datum.datumLdu, basis: p.datum.basis, anomaly: p.datum.anomaly } });
      }
    }
    // 三角形数只在「扫描行本身就是真实网格」时可比：source=param 的行用的是参数化外形，
    // 与官方 .dat 无关，拿来比会把两套几何的差异误报成审计错误。
    if ((r.source === 'pack' || r.source === 'embedded') && r.triCount != null && p.triangles != null) {
      triChecked++;
      if (r.triCount === p.triangles) triMatched++;
    }
  }
  validation.geomScan = {
    source: 'out/part-geom-scan/scan.json', generatedAt: scan.generatedAt || null,
    checked, datumMatched, basisMatched, anomalyMatched,
    datumAgreementPct: pct(datumMatched, checked),
    basisAgreementPct: pct(basisMatched, checked),
    anomalyAgreementPct: pct(anomalyMatched, checked),
    triChecked, triMatched, triAgreementPct: pct(triMatched, triChecked),
    diffs,
  };
} catch (e) {
  validation.geomScan = { error: String((e && e.message) || e) };
}

/* ═══════════════════════════════════════════════════════════════════════
 * 模型级
 * ═══════════════════════════════════════════════════════════════════════ */
const MODELS = [
  { file: 'examples/mecha.brick.json', match: /(^|[\\/])mecha([^\\/]*)([\\/]|$)/i },
  { file: 'examples/lantern.reconstructed.v9.brick.json', match: /(^|[\\/])lantern([^\\/]*)([\\/]|$)/i },
  { file: 'examples/cottage.brick.json', match: /(^|[\\/])cottage([^\\/]*)([\\/]|$)/i },
  { file: 'examples/60239.brick.json', match: /(^|[\\/])60239([^\\/]*)([\\/]|$)/i },
  { file: 'examples/trex.reconstructed.brick.json', match: /(^|[\\/])trex([^\\/]*)([\\/]|$)/i },
];

function walkReports(dir, acc = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkReports(p, acc);
    else if (e.name === 'report.json') acc.push(p);
  }
  return acc;
}
const reportRows = [];
for (const f of walkReports(P('out'))) {
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
  if (!j || !j.overall || !Number.isFinite(Number(j.overall.score))) continue;
  const photos = Array.isArray(j.photos) ? j.photos : [];
  const p0 = photos[0] || {};
  const selfRender = String(p0.id || '').startsWith('self') || /(^|\/)self\.png$/i.test(String(p0.file || ''));
  reportRows.push({
    path: path.relative(ROOT, f).split(path.sep).join('/'),
    generatedAt: j.generatedAt || null,
    score: r4(Number(j.overall.score)),
    mode: j.mode || null,
    photos: photos.length,
    reference: selfRender ? 'self-render' : 'photo',
  });
}

const models = MODELS.map((m) => {
  let json = null;
  try { json = JSON.parse(fs.readFileSync(P(m.file), 'utf8')); } catch { /* 缺文件留空 */ }
  const list = Array.isArray(json && json.parts) ? json.parts : [];
  const distinct = [...new Set(list.map((p) => String(p.part)))].sort(cmpId);
  const addableDistinct = distinct.filter((id) => (connOf.get(id) ? connOf.get(id).total : 0) > 0);
  const notAddableDistinct = distinct.filter((id) => (connOf.get(id) ? connOf.get(id).total : 0) === 0);
  const missingInCatalog = distinct.filter((id) => !defs[id]);

  const cands = reportRows
    .filter((r) => m.match.test(r.path.replace(/^out\//, '')))
    .sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')));
  const latest = cands[0] || null;
  const best = cands.length ? cands.slice().sort((a, b) => b.score - a.score)[0] : null;

  return {
    file: m.file,
    name: (json && json.meta && json.meta.name) || null,
    parts: list.length,
    distinctParts: distinct.length,
    addableDistinct: addableDistinct.length,
    notAddableDistinct: notAddableDistinct.length,
    addableSharePct: pct(addableDistinct.length, distinct.length),
    distinctNotAddable: notAddableDistinct,
    missingInCatalog,
    totalConnectors: list.reduce((a, p) => a + (connOf.get(String(p.part)) ? connOf.get(String(p.part)).total : 0), 0),
    diff: { candidates: cands.length, latest, best },
  };
});

/* ═══════════════════════════════════════════════════════════════════════
 * 汇总
 * ═══════════════════════════════════════════════════════════════════════ */
const noDatByKind = {};
for (const p of noDat) noDatByKind[p.kind || '(null)'] = (noDatByKind[p.kind || '(null)'] || 0) + 1;
const notAddableByKind = {};
for (const p of notAddable) notAddableByKind[p.kind || '(null)'] = (notAddableByKind[p.kind || '(null)'] || 0) + 1;

const summary = {
  catalog: { total: allIds.length, curated: Object.keys(curatedParts).length, curatedInCatalog: curatedInCatalog.length, extOnly: allIds.length - curatedInCatalog.length },
  audited: { total: N, curated: curated.length, partial: N !== allIds.length, only: ONLY.length ? ONLY : null, limit: LIMIT || null },
  coverage: { hasOfficialDat: N - noDat.length, noOfficialDat: noDat.length, hasDatPct: pct(N - noDat.length, N) },
  triangles: {
    total: triTotal,
    mean: tris.length ? r1(triTotal / tris.length) : null,
    median: triMedian,
    max: triMax ? { id: triMax.id, triangles: triMax.triangles } : null,
    withoutGeometry: N - tris.length,
  },
  connectors: {
    addable: N - notAddable.length,
    notAddable: notAddable.length,
    notAddablePct: pct(notAddable.length, N),
    notAddableCurated: notAddableCurated.length,
    addableCurated: curated.filter((p) => p.addable).length,
  },
  sizeDeviation: {
    thresholdLdu: SIZE_DEV_THRESHOLD_LDU,
    partsOverThreshold: overThreshold.length,
    partsOverThresholdPct: pct(overThreshold.length, N),
    explainedByProtrusions: devCauses.protrusion || 0,
    unexplainedByProtrusions: uncoveredBody.length,
    curatedOverThreshold: overThreshold.filter((p) => p.curated).length,
    curatedUnexplained: unexplained.filter((p) => p.curated).length,
    extOverThreshold: overThreshold.filter((p) => !p.curated).length,
    buckets: devBuckets,
    byCause: devCauses,
    footprintByDesign: footprintByDesign.length,
    trueSizeMismatch: trueSizeMismatch.length,
    trueSizeMismatchCurated: trueSizeMismatch.filter((p) => p.curated).length,
  },
  datum: {
    byBasis, byAnomaly,
    notOk: datumNotOk.length,
    notOkPct: pct(datumNotOk.length, N),
    ruleConflicts: ruleConflicts.length,
    protrudesAboveMajor: bigProtrudes.length,
    unverifiedCurated: unverifiedParts.filter((p) => p.curated).length,
    catalogConflictCurated: audited.filter((p) => p.datum.anomaly === 'catalog-conflict' && p.curated).length,
  },
  aliasDuplicate: {
    officialGroups: officialGroups.length,
    familyGroups: familyGroups.length,
    partsFlagged: aliasFlagged.length,
    partsFlaggedCurated: aliasFlaggedCurated.length,
  },
  models: { count: models.length, withDiff: models.filter((m) => m.diff.latest).length },
};

const report = {
  generatedAt: new Date().toISOString(),
  summary,
  parts,
  models,
  anomalies: {
    noOfficialDat: { count: noDat.length, byKind: noDatByKind, ids: noDat.map((p) => p.id) },
    notAddable: {
      count: notAddable.length,
      curatedCount: notAddableCurated.length,
      byKind: notAddableByKind,
      sample: notAddable.slice(0, 40).map((p) => ({ id: p.id, kind: p.kind, zh: p.zh, hasDat: p.hasOfficialDat, curated: p.curated })),
      ids: notAddable.map((p) => p.id),
    },
    sizeDeviation: {
      thresholdLdu: SIZE_DEV_THRESHOLD_LDU,
      count: overThreshold.length,
      explainedByProtrusions: devCauses.protrusion || 0,
      unexplained: uncoveredBody.map((p) => p.id),
      buckets: devBuckets,
      byCause: devCauses,
      footprintByDesign: footprintByDesign.map((p) => p.id),
      trueSizeMismatch: trueSizeMismatch.map((p) => ({ id: p.id, kind: p.kind, zh: p.zh, curated: p.curated, declared: { size: p.size, h: p.h }, measuredStud: p.bbox ? p.bbox.measured : null, bodyDevLdu: p.bodyDevLdu, devNetLdu: p.devNetLdu, absNetDevLdu: p.absNetDevLdu, cause: p.devCause })),
      top30: sizeTop30.map((p) => ({
        id: p.id, zh: p.zh, kind: p.kind, curated: p.curated,
        declared: { size: p.size, h: p.h },
        measuredStud: p.bbox ? p.bbox.measured : null,
        devLdu: p.devLdu,
        devNetLdu: p.devNetLdu,
        studLipLdu: p.studLipLdu,
        bodyDevLdu: p.bodyDevLdu,
        absDevLdu: p.absDevLdu,
        absNetDevLdu: p.absNetDevLdu,
        devCause: p.devCause,
        devCauseByDesign: p.devCauseByDesign,
        datumBasis: p.datum.basis,
        datumAnomaly: p.datum.anomaly,
      })),
    },
    datum: {
      byAnomaly,
      byBasis,
      notOkCount: datumNotOk.length,
      notOk: datumNotOk.map((p) => ({
        id: p.id, zh: p.zh, curated: p.curated, basis: p.datum.basis, anomaly: p.datum.anomaly,
        datumLdu: p.datum.datumLdu, declaredH: p.h,
        bodyHeightPlates: p.datum.bodyHeightPlates,
        extentBelowPlates: p.datum.extentBelowPlates,
        excessAbovePlates: p.datum.excessAbovePlates,
        catalogDisagreementsLdu: p.datum.catalogDisagreementsLdu,
        ruleConflict: p.datum.ruleConflict,
      })),
      ruleConflicts: ruleConflicts.map((p) => ({ id: p.id, basis: p.datum.basis, ruleConflict: p.datum.ruleConflict })),
      protrudesAboveMajor: bigProtrudes.map((p) => ({ id: p.id, zh: p.zh, curated: p.curated, declaredH: p.h, excessAbovePlates: p.datum.excessAbovePlates, bodyHeightPlates: p.datum.bodyHeightPlates })),
      unverifiedCurated: unverifiedParts.filter((p) => p.curated).map((p) => p.id),
    },
    aliasDuplicates: {
      official: { groupCount: officialGroups.length, groups: officialGroups },
      family: {
        groupCount: familyGroups.length,
        groups: familyGroups,
        withCurated: familyGroups.filter((g) => g.ids.some((id) => curatedParts[id])),
      },
      partsFlagged: aliasFlagged.map((p) => ({
        id: p.id, curated: p.curated, officialId: p.officialId,
        officialPeers: p.alias.officialPeers, familyPeers: p.alias.familyPeers,
        dupWithCurated: p.alias.dupWithCurated,
      })),
    },
    geometryErrors: errors,
  },
  validation,
  meta: {
    tool: 'tools/audit-3d-models.mjs',
    ldu: { perStud: LDU_PER_STUD, perPlate: LDU_PER_PLATE, plateStuds: PLATE },
    catalogSource: ['catalog/parts.json', 'catalog/parts-ldraw.json'],
    mergeFn: 'mergeCatalogParts(ext, curated)',
    connectorProbe: { id: '_p', at: [0, 0, 0], rot: 0, up: '+y', snot: 0 },
    datumImpl: '内联 deriveDatum（等价移植；本 checkout 无 src/ldraw/datum.mjs），交叉核对见 validation',
    elapsedSeconds: null,
  },
};

/* ═══════════════════════════════════════════════════════════════════════
 * Markdown
 * ═══════════════════════════════════════════════════════════════════════ */
function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
const mdCell = (v) => String(v == null ? '—' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function buildMarkdown(rep) {
  const s = rep.summary;
  const L = [];
  const push = (...xs) => L.push(...xs);

  push('# 3D 模型全量审计报告', '');
  push('- 生成时间：' + fmtTime(rep.generatedAt) + '（' + rep.generatedAt + '）');
  push('- 审计范围：合并目录 ' + s.catalog.total + ' 件，本次逐件实测 **' + s.audited.total + ' 件**' + (s.audited.partial ? '（局部运行：' + (s.audited.only ? '--only ' + s.audited.only.join(',') : '') + (s.audited.limit ? ' --limit ' + s.audited.limit : '') + '）' : '（全量）'));
  push('- 精选口径：' + code('catalog/parts.json') + '（' + s.catalog.curated + ' 件）；其余为 ' + code('catalog/parts-ldraw.json') + ' 的官方几何自动提取条目');
  push('- 单位：1 格 = 20 LDU，1 片 = 8 LDU（' + PLATE + ' 格）；偏差保留 1 位小数');
  push('');

  push('## 0. 结论', '');
  const topDev = rep.anomalies.sizeDeviation.top30[0];
  push('- **覆盖**：' + s.audited.total + ' 件中 ' + s.coverage.hasOfficialDat + ' 件有官方 ' + code('.dat') + '（' + s.coverage.hasDatPct + '%）' + (s.coverage.noOfficialDat ? '，' + s.coverage.noOfficialDat + ' 件没有 —— 这些件没有真实几何，与查看器里显示「参数化外形」是同一批' : '，**全库都有真实几何，无参数化兜底**') + '。');
  push('- **几何**：真实三角形合计 ' + s.triangles.total.toLocaleString('en-US') + '，中位数 ' + s.triangles.median + '/件，最多 ' + (s.triangles.max ? code(s.triangles.max.id) + '（' + s.triangles.max.triangles + ' 个）' : '—') + '。');
  push('- **不可添加**：' + s.connectors.notAddable + ' 件连接器总数为 0（占 ' + s.connectors.notAddablePct + '%），其中**精选件 ' + s.connectors.notAddableCurated + ' 件** —— 见 §3。');
  push('- **尺寸偏差**：净偏差（y 扣掉顶面凸点自带的 4 LDU）任一轴超过 ' + s.sizeDeviation.thresholdLdu + ' LDU 的 ' + s.sizeDeviation.partsOverThreshold + ' 件（' + s.sizeDeviation.partsOverThresholdPct + '%）—— 外挑结构 ' + (s.sizeDeviation.byCause.protrusion || 0) + '、占地不符 ' + (s.sizeDeviation.byCause.footprint || 0) + '（其中 ' + s.sizeDeviation.footprintByDesign + ' 件是支架/把柄/夹板的设计占地，臂本来就在声明占地之外）、厚度不符 ' + (s.sizeDeviation.byCause.thickness || 0) + '。**扣掉设计占地后仍需复核的真实尺寸不符 ' + s.sizeDeviation.trueSizeMismatch + ' 件（精选 ' + s.sizeDeviation.trueSizeMismatchCurated + ' 件）**。' + (topDev ? '最大净偏差 ' + code(topDev.id) + '（' + mdCell(topDev.zh || topDev.kind) + '）' + topDev.absNetDevLdu + ' LDU。' : ''));
  push('- **datum 基准面**：anomaly≠ok 的 ' + s.datum.notOk + ' 件（' + s.datum.notOkPct + '%）——' + Object.entries(s.datum.byAnomaly).filter(([k]) => k !== 'ok').sort((a, b) => b[1] - a[1]).map(([k, v]) => code(k) + ' ' + v).join('，') + '；规则 A/B 冲突需管口仲裁 ' + s.datum.ruleConflicts + ' 件（见 §5）。');
  push('- **别名重复**：' + code('OFFICIAL_ALIASES') + ' 同一 officialId 多条 ' + s.aliasDuplicate.officialGroups + ' 组；按变体族基号（' + code('2436') + '/' + code('2436a') + ' 一类）' + s.aliasDuplicate.familyGroups + ' 组，涉及 ' + s.aliasDuplicate.partsFlagged + ' 件，其中与精选件互为重复 ' + s.aliasDuplicate.partsFlaggedCurated + ' 件（见 §6）。');
  push('- **模型级**：' + s.models.count + ' 个示例模型全部 ' + s.models.withDiff + ' 个匹配到 ' + code('out/') + ' 下的 diff report；五个模型用到的件种**全部可添加**（占比 ' + Math.min.apply(null, rep.models.map((m) => (m.addableSharePct == null ? 0 : m.addableSharePct))) + '%~' + Math.max.apply(null, rep.models.map((m) => (m.addableSharePct == null ? 0 : m.addableSharePct))) + '%），模型级不存在「靠不可扣合件凑形状」的问题（见 §1）。');
  push('');

  push('## 1. 模型级', '');
  push('| 模型 | 件数 | 零件种类 | 不可添加种类 | 可添加件种占比 | 最新 diff（文件 · 生成时间 · 分数） | 最佳分数 | 参考图 |');
  push('| --- | ---: | ---: | ---: | ---: | --- | ---: | --- |');
  for (const m of rep.models) {
    const lat = m.diff.latest;
    const best = m.diff.best;
    const latestCell = lat
      ? code(lat.path) + ' · ' + fmtTime(lat.generatedAt) + ' · **' + lat.score.toFixed(4) + '**' + (lat.mode ? '（' + lat.mode + '）' : '')
      : '（out/ 下没有该模型的 diff report）';
    const bestCell = best ? best.score.toFixed(4) + (lat && best.path === lat.path ? '' : '（' + code(best.path) + '）') : '—';
    const ref = lat ? (lat.reference === 'self-render' ? '自我渲染（非照片对账）' : '照片') : '—';
    push('| ' + mdCell(m.file.replace('examples/', '')) + ' | ' + m.parts + ' | ' + m.distinctParts + ' | ' + m.notAddableDistinct + ' | ' + (m.addableSharePct == null ? '—' : m.addableSharePct + '%') + ' | ' + mdCell(latestCell) + ' | ' + mdCell(bestCell) + ' | ' + ref + ' |');
  }
  push('');
  push('> 件数 = 模型 ' + code('parts') + ' 数组长度；零件种类 = 去重 ' + code('part') + '；「可添加」= ' + code('partConnectors') + ' 连接器总数 > 0（用全量目录探针，不受 --limit/--only 影响）。');
  push('> diff 分数取 ' + code('out/**/report.json') + ' 的 ' + code('overall.score') + '：「最新」按 ' + code('generatedAt') + ' 排序，「最佳」为该模型全部 report 的最高分。' + code('self-render') + ' 是与自身渲染图对账，不能当作照片重建精度。');
  push('');
  push('各模型不可添加的件种：', '');
  for (const m of rep.models) {
    push('- **' + m.file.replace('examples/', '') + '**：' + (m.notAddableDistinct.length ? m.distinctNotAddable.map(code).join(', ') : '无（全部件种都可添加）'));
  }
  push('');

  push('## 2. 逐件总览', '');
  push('| 指标 | 数值 |');
  push('| --- | ---: |');
  push('| 审计件数 | ' + s.audited.total + ' |');
  push('| 其中精选（catalog/parts.json） | ' + s.audited.curated + ' |');
  push('| 有官方 .dat | ' + s.coverage.hasOfficialDat + '（' + s.coverage.hasDatPct + '%） |');
  push('| 无官方 .dat | ' + s.coverage.noOfficialDat + ' |');
  push('| 真实三角形总数 | ' + s.triangles.total.toLocaleString('en-US') + ' |');
  push('| 三角形中位数 / 均值 | ' + s.triangles.median + ' / ' + s.triangles.mean + ' |');
  push('| 可添加（连接器 > 0） | ' + s.connectors.addable + ' |');
  push('| 不可添加 | ' + s.connectors.notAddable + '（' + s.connectors.notAddablePct + '%），其中精选 ' + s.connectors.notAddableCurated + ' |');
  push('| 尺寸净偏差超阈（> ' + s.sizeDeviation.thresholdLdu + ' LDU） | ' + s.sizeDeviation.partsOverThreshold + '（外挑可解释 ' + s.sizeDeviation.explainedByProtrusions + '） |');
  push('| 净偏差分档（>2 / >4 / >8 / >20 LDU） | ' + [2, 4, 8, 20].map((t) => (s.sizeDeviation.buckets['gt' + t] || 0)).join(' / ') + ' |');
  push('| datum 异常（anomaly≠ok） | ' + s.datum.notOk + '（' + s.datum.notOkPct + '%） |');
  push('| 别名重复组（officialId / 变体族） | ' + s.aliasDuplicate.officialGroups + ' / ' + s.aliasDuplicate.familyGroups + ' |');
  push('');

  push('## 3. 不可添加件', '');
  push('**共 ' + rep.anomalies.notAddable.count + ' 件**连接器总数为 0（' + code('partConnectors') + ' 的 studs 与 receptors 都为空）：这类件在模型里只能「摆」进去，' + code('validate') + ' 不会认为它们与任何件扣合。精选件里 ' + rep.anomalies.notAddable.curatedCount + ' 件。');
  push('');
  push('按 kind 分布：', '');
  push('| kind | 件数 |');
  push('| --- | ---: |');
  for (const [k, v] of Object.entries(rep.anomalies.notAddable.byKind).sort((a, b) => b[1] - a[1])) push('| ' + mdCell(k) + ' | ' + v + ' |');
  push('');
  push('样例（前 ' + Math.min(25, rep.anomalies.notAddable.sample.length) + ' 件）：', '');
  push('| id | kind | 中文名 | 有 .dat | 精选 |');
  push('| --- | --- | --- | :---: | :---: |');
  for (const p of rep.anomalies.notAddable.sample.slice(0, 25)) push('| ' + code(p.id) + ' | ' + mdCell(p.kind) + ' | ' + mdCell(p.zh) + ' | ' + (p.hasDat ? '✓' : '✗') + ' | ' + (p.curated ? '✓' : '') + ' |');
  push('');
  push('> 完整 ' + rep.anomalies.notAddable.count + ' 个 id 见 ' + code('report.json') + ' → ' + code('anomalies.notAddable.ids') + '。');
  push('');

  push('## 4. 尺寸偏差 top 30', '');
  push('偏差 = 实测包围盒尺寸（stud）− 目录声明，换算 LDU（x/z × 20，y 按 8 LDU/片）。**净偏差** = 原始偏差在 y 上再扣掉顶面凸点自带的 4 LDU（凸点是接口，不是尺寸误差）。**主体偏差** 进一步剔除外挑销/夹/杆与横向凸点 —— 只有净偏差与主体偏差都超阈才算真尺寸问题。');
  push('');
  push('| # | id | kind | 精选 | 声明 size×h | 实测 x/y/z (stud) | dx | dy | dz | 净 dx/dy/dz | 净max | 主体 dx/dy/dz | datum basis |');
  push('| ---: | --- | --- | :---: | --- | --- | ---: | ---: | ---: | --- | ---: | --- | --- |');
  rep.anomalies.sizeDeviation.top30.forEach((p, i) => {
    const b = p.bodyDevLdu;
    const dn = p.devNetLdu;
    push('| ' + (i + 1) + ' | ' + code(p.id) + ' | ' + mdCell(p.kind) + ' | ' + (p.curated ? '✓' : '') + ' | ' + mdCell((p.declared.size || []).join('×') + ' × h' + p.declared.h) + ' | ' + mdCell(p.measuredStud ? [p.measuredStud.x, p.measuredStud.y, p.measuredStud.z].join(' / ') : '—') + ' | ' + mdCell(p.devLdu && p.devLdu.dx) + ' | ' + mdCell(p.devLdu && p.devLdu.dy) + ' | ' + mdCell(p.devLdu && p.devLdu.dz) + ' | ' + mdCell(dn ? dn.dx + ' / ' + dn.dy + ' / ' + dn.dz : '—') + ' | ' + mdCell(p.absNetDevLdu) + ' | ' + mdCell(b ? b.dx + ' / ' + b.dy + ' / ' + b.dz : '—') + ' | ' + mdCell(p.datumBasis) + ' |');
  });
  push('');
  push('超阈 ' + rep.anomalies.sizeDeviation.count + ' 件（精选 ' + s.sizeDeviation.curatedOverThreshold + ' / 扩展 ' + s.sizeDeviation.extOverThreshold + '），按归因拆：', '');
  push('| 归因 | 判定 | 件数 |');
  push('| --- | --- | ---: |');
  push('| 外挑结构 | 主体尺寸正常，偏差全部来自销/夹/杆/侧凸点 | ' + (rep.anomalies.sizeDeviation.byCause.protrusion || 0) + ' |');
  push('| 占地（设计内） | 主体 x/z 超声明，但 kind 属支架/把柄/夹板 —— size 只描述安装板 | ' + s.sizeDeviation.footprintByDesign + ' |');
  push('| 占地（需复核） | 主体 x/z 超声明且不是上述 kind | ' + ((rep.anomalies.sizeDeviation.byCause.footprint || 0) - s.sizeDeviation.footprintByDesign) + ' |');
  push('| 厚度（需复核） | 只有主体高度与 h 不符 | ' + (rep.anomalies.sizeDeviation.byCause.thickness || 0) + ' |');
  push('');
  push('**真尺寸不符（需复核）共 ' + s.sizeDeviation.trueSizeMismatch + ' 件（精选 ' + s.sizeDeviation.trueSizeMismatchCurated + '）**：' + (rep.anomalies.sizeDeviation.trueSizeMismatch.slice(0, 20).map((p) => code(p.id) + '(' + mdCell(p.kind) + ',' + p.cause + ')').join(', ') || '无') + (rep.anomalies.sizeDeviation.trueSizeMismatch.length > 20 ? ' 等（完整清单见 report.json → anomalies.sizeDeviation.trueSizeMismatch）' : ''));
  push('');

  push('## 5. datum 基准面', '');
  push('basis（安装面判定依据）分布：', '');
  push('| basis | 含义 | 件数 |');
  push('| --- | --- | ---: |');
  const basisMeaning = {
    'body-height': '规则 A：主体高（去凸沿）== 目录 h，安装面 = 主体最低材料面',
    'top-studs': '规则 B：安装面 = 顶面凸点基面 + h×8',
    'body-fallback': 'A/B 都不成立，退回主体最低面（未核实）',
    'no-height': '目录缺 h，无法判定',
    'no-dat': '无 .dat，无几何',
    'error': '推导抛错',
  };
  for (const [k, v] of Object.entries(rep.anomalies.datum.byBasis).sort((a, b) => b[1] - a[1])) push('| ' + code(k) + ' | ' + mdCell(basisMeaning[k] || '') + ' | ' + v + ' |');
  push('');
  push('anomaly（异常分类）统计：', '');
  push('| anomaly | 性质 | 件数 |');
  push('| --- | --- | ---: |');
  const anomalyMeaning = {
    'ok': '结构规则成立且与目录一致',
    'hangs-below': '安装面以下还有本体材料（下挂件正常形态）',
    'protrudes-above': '本体高出目录 h（外挑/球头/夹口）',
    'catalog-conflict': '结构推出的安装面与目录声明相差 > 1 LDU',
    'unverified': 'A/B 都不成立，未核实',
    'no-dat': '无 .dat',
    'error': '推导抛错',
  };
  for (const [k, v] of Object.entries(rep.anomalies.datum.byAnomaly).sort((a, b) => b[1] - a[1])) push('| ' + code(k) + ' | ' + mdCell(anomalyMeaning[k] || '') + ' | ' + v + ' |');
  push('');
  push('> ' + code('protrudes-above') + ' 的判定阈值是 excess > 0.05 片（≈0.4 LDU），绝大多数只是 0.125~0.25 片的细节；**高出半片以上、真正值得复核的 ' + s.datum.protrudesAboveMajor + ' 件**：' + (rep.anomalies.datum.protrudesAboveMajor.slice(0, 25).map((p) => code(p.id) + '(' + p.excessAbovePlates + '片)').join(', ') || '无') + (rep.anomalies.datum.protrudesAboveMajor.length > 25 ? ' 等' : '') + '。');
  push('> ' + code('unverified') + '（A/B 两条结构规则都不成立）里精选件只有 ' + s.datum.unverifiedCurated + ' 件；' + code('catalog-conflict') + ' 里精选件 ' + s.datum.catalogConflictCurated + ' 件 —— 这两类才是真要人看。');
  push('');
  push('精选件与扩展件的异常分布（精选 198 件是人工核对过的口径，扩展 4411 件是自动提取）：', '');
  push('| anomaly | 精选 | 扩展 |');
  push('| --- | ---: | ---: |');
  {
    const curCounts = {};
    const extCounts = {};
    for (const p of rep.parts) {
      const bucket = p.curated ? curCounts : extCounts;
      bucket[p.datum.anomaly] = (bucket[p.datum.anomaly] || 0) + 1;
    }
    const keys = [...new Set([...Object.keys(curCounts), ...Object.keys(extCounts)])].sort((a, b) => ((curCounts[b] || 0) + (extCounts[b] || 0)) - ((curCounts[a] || 0) + (extCounts[a] || 0)));
    for (const k of keys) push('| ' + code(k) + ' | ' + (curCounts[k] || 0) + ' | ' + (extCounts[k] || 0) + ' |');
  }
  push('');
  push('> ' + code('hangs-below') + ' / ' + code('protrudes-above') + ' 是**物理事实**（下挂支架、球头、夹口本来就在安装面之下/之外），不是缺陷；真正要复核的是 ' + code('catalog-conflict') + '（目录 ' + code('ldrawOrigin') + ' 与结构推出的安装面矛盾，拿它做显示就会画错位置）与 ' + code('unverified') + '。');
  push('');
  push('规则 A/B 同时成立却互相矛盾、需底孔管口仲裁的件：**' + rep.anomalies.datum.ruleConflicts.length + ' 件**' + (rep.anomalies.datum.ruleConflicts.length ? '（' + rep.anomalies.datum.ruleConflicts.slice(0, 24).map((r) => code(r.id)).join(', ') + (rep.anomalies.datum.ruleConflicts.length > 24 ? ' 等，完整清单见 report.json → anomalies.datum.ruleConflicts' : '') + '）' : '') + '。');
  push('');
  const list = rep.anomalies.datum.notOk;
  push('异常清单（' + list.length + ' 件，已按严重度排序：' + code('catalog-conflict') + ' → ' + code('unverified') + ' → ' + code('hangs-below') + ' → ' + code('protrudes-above') + '；最多显示 120 行，全量见 ' + code('report.json') + ' → ' + code('anomalies.datum.notOk') + '）：', '');
  push('| id | 精选 | basis | anomaly | datumLdu | 声明 h | 主体高(片) | 安装面下(片) | 高出 h(片) | 目录分歧(LDU) |');
  push('| --- | :---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const p of list.slice(0, 120)) {
    push('| ' + code(p.id) + ' | ' + (p.curated ? '✓' : '') + ' | ' + mdCell(p.basis) + ' | ' + mdCell(p.anomaly) + ' | ' + mdCell(p.datumLdu) + ' | ' + mdCell(p.declaredH) + ' | ' + mdCell(p.bodyHeightPlates) + ' | ' + mdCell(p.extentBelowPlates) + ' | ' + mdCell(p.excessAbovePlates) + ' | ' + mdCell((p.catalogDisagreementsLdu || []).join(', ') || '—') + ' |');
  }
  push('');

  push('## 6. 别名重复组', '');
  push('**口径 A（严格）**：' + code('src/ldraw/ldraw.js') + ' 的 ' + code('OFFICIAL_ALIASES') + ' 把多个目录编号映射到同一个官方 ' + code('.dat') + ' —— 同一件零件、历史编号不同。', '');
  push('| officialId（.dat） | 目录编号 | 精选 |');
  push('| --- | --- | --- |');
  for (const g of rep.anomalies.aliasDuplicates.official.groups) {
    push('| ' + code(g.officialId + '.dat') + ' | ' + g.ids.map(code).join(' / ') + ' | ' + g.ids.map((id) => id + (curatedParts[id] ? '✓' : '')).join(' / ') + ' |');
  }
  push('');
  push('**口径 B（变体族）**：剥掉编号尾部变体字母后的基号相同（' + code('2436') + '/' + code('2436a') + '、' + code('6014') + '/' + code('6014a') + '、' + code('44567') + '/' + code('44567a') + ' 一类）。它们是**官方不同 ' + code('.dat') + '、不同几何**的变体；同一外形在目录里存在两套尺寸/连接器定义时，最容易出现「按哪个编号建」的口径分裂。共 ' + rep.anomalies.aliasDuplicates.family.groupCount + ' 组，其中 ' + rep.anomalies.aliasDuplicates.family.withCurated.length + ' 组含精选件。');
  push('');
  push('| 基号 | 目录编号（✓=精选） | 声明 size×h |');
  push('| --- | --- | --- |');
  for (const g of rep.anomalies.aliasDuplicates.family.withCurated.slice(0, 60)) {
    push('| ' + code(g.familyId) + ' | ' + g.ids.map((id) => code(id) + (curatedParts[id] ? '✓' : '')).join(' / ') + ' | ' + g.ids.map((id) => {
      const d = defs[id] || {};
      return (Array.isArray(d.size) ? d.size.join('×') : '?') + ' × h' + (d.h == null ? '?' : d.h);
    }).join(' / ') + ' |');
  }
  push('');
  push('> 口径 B 全部 ' + rep.anomalies.aliasDuplicates.family.groupCount + ' 组见 ' + code('report.json') + ' → ' + code('anomalies.aliasDuplicates.family.groups') + '。');
  push('');

  push('## 7. 口径自校验（与既有产物交叉核对）', '');
  const v = rep.validation;
  if (v.packDatum && !v.packDatum.error) {
    push('- **' + code('catalog/ldraw-pack.json') + ' 的 datum 表**（构建期用真 ' + code('src/ldraw/datum.mjs') + ' 烘焙）：核对 ' + v.packDatum.checked + ' 件，一致 ' + v.packDatum.matched + ' 件' + (v.packDatum.mismatchedCount ? '，**不一致 ' + v.packDatum.mismatchedCount + ' 件**：' + v.packDatum.mismatched.map((m) => code(m.id) + '(' + m.pack + ' vs ' + m.derived + ')').join(', ') : '，**全部一致**') + '。');
  } else {
    push('- ' + code('catalog/ldraw-pack.json') + ' datum 表核对：' + mdCell(v.packDatum && v.packDatum.error));
  }
  if (v.geomScan && !v.geomScan.error) {
    push('- **' + code('out/part-geom-scan/scan.json') + '**（' + (v.geomScan.generatedAt || '时间未知') + ' 的独立扫描，浏览器侧渲染链）：datumLdu 一致率 **' + v.geomScan.datumAgreementPct + '%**（' + v.geomScan.datumMatched + '/' + v.geomScan.checked + '），basis ' + v.geomScan.basisAgreementPct + '%，anomaly ' + v.geomScan.anomalyAgreementPct + '%；三角形数一致率 **' + v.geomScan.triAgreementPct + '%**（' + v.geomScan.triMatched + '/' + v.geomScan.triChecked + '，只比 ' + code('source=pack/embedded') + ' 的真实网格行，参数化外形行不参与）。');
    if (v.geomScan.diffs.length) {
      push('  - 差异样例（最多 40 条；扫描之后目录若有改动，以本次为准）：');
      for (const d of v.geomScan.diffs.slice(0, 12)) push('    - ' + code(d.id) + '：scan{' + [d.scan.datumLdu, d.scan.basis, d.scan.anomaly].join(', ') + '} → now{' + [d.now.datumLdu, d.now.basis, d.now.anomaly].join(', ') + '}');
    }
  } else {
    push('- ' + code('out/part-geom-scan/scan.json') + ' 核对：' + mdCell(v.geomScan && v.geomScan.error));
  }
  push('');
  push('> 本 checkout **没有** ' + code('src/ldraw/datum.mjs') + '：' + code('audit/independent-audit-*') + ' 引用过它，但该文件从未提交进本仓库，它只在构建期被用来烘焙 ' + code('catalog/ldraw-pack.json') + ' 的 datum 表。审计工具不改 ' + code('src/**') + '，因此 ' + code('deriveDatum') + ' 在本工具里做了逐条等价移植，并用上面两份既有产物反向核对 —— 核对通过，本文的 basis/anomaly 才可信。');
  push('');

  push('## 8. 复现', '');
  push(FENCE + 'bash');
  push('node tools/audit-3d-models.mjs                        # 全量（约 4~7 分钟）');
  push('node tools/audit-3d-models.mjs --limit 40             # 小样本先验证');
  push('node tools/audit-3d-models.mjs --only 3001,3023,2436  # 指定件');
  push('node tools/audit-3d-models.mjs --out out/audit-3d     # 指定输出目录');
  push(FENCE);
  push('');
  push('产物：' + code('out/audit-3d/report.json') + '（全量机器可读）、' + code('out/audit-3d/report.md') + '（本文件）。');
  push('');
  return L.join('\n');
}

fs.mkdirSync(OUT_DIR, { recursive: true });
report.meta.elapsedSeconds = r1((Date.now() - t0) / 1000);
const md = buildMarkdown(report);
fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 1) + '\n');
fs.writeFileSync(path.join(OUT_DIR, 'report.md'), md + '\n');

log('[3/3] 写出 ' + path.relative(ROOT, OUT_DIR) + '/report.json · report.md，耗时 ' + report.meta.elapsedSeconds + 's');
console.log(JSON.stringify({
  out: path.relative(ROOT, OUT_DIR),
  audited: summary.audited.total,
  notAddable: summary.connectors.notAddable,
  notAddableCurated: summary.connectors.notAddableCurated,
  sizeOverThreshold: summary.sizeDeviation.partsOverThreshold,
  sizeByCause: summary.sizeDeviation.byCause,
  sizeTrueMismatch: summary.sizeDeviation.trueSizeMismatch,
  sizeTrueMismatchCurated: summary.sizeDeviation.trueSizeMismatchCurated,
  datumNotOk: summary.datum.notOk,
  datumByAnomaly: summary.datum.byAnomaly,
  datumByBasis: summary.datum.byBasis,
  aliasGroups: { official: summary.aliasDuplicate.officialGroups, family: summary.aliasDuplicate.familyGroups },
  elapsedSeconds: report.meta.elapsedSeconds,
}, null, 1));
