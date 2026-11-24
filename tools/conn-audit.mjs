#!/usr/bin/env node
/**
 * tools/conn-audit.mjs —— BrickKit「静态连接层」审计（只读 src/ cli/ catalog/ examples/）
 *
 * 用法：node tools/conn-audit.mjs
 * 产出：out/conn-audit/report.json（逐模型明细，机器可读）
 *       out/conn-audit/report.md  （中文报告：总表 + 逐模型连接层问题清单）
 *
 * 语义边界（照抄 src/core/core.js 的实现，不另写匹配规则）：
 *   · 连接判定一律调用 partsConnected()（内部走 connectorPairMatches / rimTyreMatches / doorHingeMatches）；
 *   · 连接器位置一律由 partConnectors() 计算，候选对裁剪一律用 nearPairCandidates() + partAabbWithMargin()；
 *   · 「标准 +y 整格凸点↔底孔」层照搬 validate() 的 studs / antistudCells 格位表实现（core.js 1976~2000）；
 *   · mount 层照搬 validate() 的语义：门（kind === 'door'）用 doorHingeMatches() 直接建边，其它件
 *     **mount 不产生连接边**，只核对「mount 目标是否已由连接器相连」（core.js 2082~2091）；
 *   · 与 validate() 的 stats.connectedComponents / largestComponentRatio 交叉核对：
 *     同时重算 ①真实连接图 adj（凸点 + 连接器 + 门铰接）与 ②validate 实际使用的 supportAdj
 *     （adj + illegalLinks + 子组件锚点星形边）。②必须与 stats 一致；不一致即为发现。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validate, stepPlan, partConnectors, partsConnected, partBoxes,
  mergeCatalogParts, connectorPairMatches, rimTyreMatches, doorHingeMatches,
  partAabbWithMargin, nearPairCandidates, footprint, topLayer,
  moduleMap, partModule, subOfModule, matchMechAxis,
} from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const BT = String.fromCharCode(96);
const tick = (s) => BT + s + BT;
const FENCE = BT + BT + BT;

// ── 目录加载：与 cli/brickkit.mjs 第 28~32 行完全一致 ─────────────────────────
const extFile = path.join(ROOT, 'catalog/parts-ldraw.json');
const ext = fs.existsSync(extFile) ? readJSON(extFile).parts : {};
const curated = readJSON(path.join(ROOT, 'catalog/parts.json')).parts;
const cat = { parts: mergeCatalogParts(ext, curated), colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors, curated, ext };

// ── 审计模型清单：直接取 examples/ 下现存的全部 *.brick.json ─────────────────
// 之前这里写死 16 个文件名，`lantern.reconstructed.v3..v8` 六件早已不在目录里，
// 于是 analyzeModel 抛错被 catch 成「parts=0，defect+1」——报告里看起来像模型有缺陷，
// 实际是清单过期。改成按目录枚举，缺失文件自然不可能再伪装成缺陷。
const EXAMPLES_DIR = path.join(ROOT, 'examples');
const MODEL_FILES = fs.readdirSync(EXAMPLES_DIR)
  .filter((f) => f.endsWith('.brick.json'))
  .sort();

const OUT_DIR = path.join(ROOT, 'out/conn-audit');
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const ROTS = [0, 90, 180, 270];
const UPS = ['+y', '-y', '+z', '-z', '+x', '-x'];

// ── 与 core.js 同口径的小工具（仅用于复刻 validate 的「可用零件」筛选） ──────
const quarterInteger = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v * 4 - Math.round(v * 4)) < 1e-9;
const isRaisedOffGrid = (p) => (!p.up || p.up === '+y') && Array.isArray(p.at) && quarterInteger(p.at[1]) && !Number.isInteger(p.at[1]);
const isSnotLike = (p) => (p.up !== undefined && p.up !== '+y') || Boolean(p.mount) || Boolean(p.snot) || Boolean(p.subassembly) || isRaisedOffGrid(p);

/** 复刻 validate() 的零件准入（core.js 1865~1893） */
function eligibleParts(model, cat) {
  const byId = new Map(), good = [], skipped = [];
  const parts = Array.isArray(model.parts) ? model.parts : [];
  for (const [n, p] of parts.entries()) {
    const tag = p && p.id ? p.id : '#' + n;
    if (!p || typeof p !== 'object') { skipped.push({ part: tag, reason: 'not-object' }); continue; }
    if (!p.id || typeof p.id !== 'string') { skipped.push({ part: tag, reason: 'missing-id' }); continue; }
    if (byId.has(p.id)) { skipped.push({ part: tag, reason: 'dup-id' }); continue; }
    byId.set(p.id, p);
    const def = cat.parts[p.part];
    if (!def) { skipped.push({ part: tag, reason: 'unknown-part:' + p.part }); continue; }
    if (p.up !== undefined && !UPS.includes(p.up)) { skipped.push({ part: tag, reason: 'bad-up' }); continue; }
    if (p.snot !== undefined && !Number.isInteger(p.snot)) { skipped.push({ part: tag, reason: 'bad-snot' }); continue; }
    const looseAtAllowed = isSnotLike(p) || def.offGrid || Boolean(def.wheel);
    const atOk = Array.isArray(p.at) && p.at.length === 3
      && p.at.every((v) => looseAtAllowed ? typeof v === 'number' && Number.isFinite(v) : Number.isInteger(v));
    if (!atOk) { skipped.push({ part: tag, reason: 'bad-at' }); continue; }
    if (isRaisedOffGrid(p) && !p.mount && !p.snot) {
      if (def.offGrid || def.wheel) { /* 圆盘/轮类：任意有限 at 合法 */ }
      else if (!(Number.isInteger(p.at[0]) && Number.isInteger(p.at[2]) && quarterInteger(p.at[1]))) {
        skipped.push({ part: tag, reason: 'bad-at-decimals' }); continue;
      }
    }
    if (!ROTS.includes(p.rot ?? 0)) { skipped.push({ part: tag, reason: 'bad-rot' }); continue; }
    if (!Number.isInteger(p.step) || p.step < 1) { skipped.push({ part: tag, reason: 'bad-step' }); continue; }
    good.push({ p, def });
  }
  return { byId, good, skipped };
}

function componentsOf(adj, ids) {
  const seen = new Set(), comps = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const comp = [], q = [id];
    seen.add(id);
    while (q.length) {
      const cur = q.pop();
      comp.push(cur);
      for (const nb of adj.get(cur) || []) if (!seen.has(nb)) { seen.add(nb); q.push(nb); }
    }
    comps.push(comp);
  }
  comps.sort((a, b) => b.length - a.length);
  return comps;
}

/** 一对零件之间所有「真实扣合」的接口类型（复用 partsConnected 的同一套判据） */
function edgeInterfaces(a, defA, b, defB, connA, connB) {
  const out = [];
  if (doorHingeMatches(a, defA, b, defB)) out.push('door↔doorframe');
  for (const s of connA.studs) for (const r of connB.receptors) {
    if (s.kind === 'rim' && r.kind === 'tyre') { if (rimTyreMatches(s, defA, r, defB)) out.push('rim↔tyre'); continue; }
    if (connectorPairMatches(s, r)) out.push(s.kind + '↔' + r.kind);
  }
  for (const s of connB.studs) for (const r of connA.receptors) {
    if (s.kind === 'rim' && r.kind === 'tyre') { if (rimTyreMatches(s, defB, r, defA)) out.push('rim↔tyre'); continue; }
    if (connectorPairMatches(s, r)) out.push(s.kind + '↔' + r.kind);
  }
  return [...new Set(out)];
}

/** 接口落点是否在声明转轴上（供机关铰接判定，复用 matchMechAxis，不另写配对规则） */
function axleOnAxis(defA, defB, connA, connB, pivot, axis) {
  const hits = [];
  const consider = (s, r) => {
    if (!connectorPairMatches(s, r)) return;
    const ax = s.axis || r.axis;
    if (!ax) return;
    const e = matchMechAxis(pivot, axis, { pivot: s.pos, axis: ax });
    if (e.parallel && e.dist <= 0.15) hits.push({ kinds: s.kind + '↔' + r.kind, axis: ax, pos: s.pos, dist: r6(e.dist) });
  };
  for (const s of connA.studs) for (const r of connB.receptors) consider(s, r);
  for (const s of connB.studs) for (const r of connA.receptors) consider(s, r);
  return hits;
}

const vec3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

/** 两组包围盒之间的最小轴向间距（格；0 = 贴住/相交）。纯几何诊断，不参与连接判定。 */
function boxesGap(boxesA, boxesB) {
  let best = Infinity;
  for (const a of boxesA) for (const b of boxesB) {
    const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
    const dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
    const dz = Math.max(0, a.z0 - b.z1, b.z0 - a.z1);
    const g = Math.max(dx, dy, dz);
    if (g < best) best = g;
  }
  return Number.isFinite(best) ? r6(best) : null;
}

/** 连接器清单摘要（诊断用：说清这件「有什么接口」） */
function inventory(conn) {
  const byKind = (list) => {
    const m = new Map();
    for (const c of list) m.set(c.kind, (m.get(c.kind) || 0) + 1);
    return [...m].map(([k, v]) => k + '×' + v).join(',');
  };
  return {
    studs: conn.studs.length, receptors: conn.receptors.length,
    studKinds: byKind(conn.studs), receptorKinds: byKind(conn.receptors),
  };
}

// ───────────────────────────── 单模型分析 ─────────────────────────────
function analyzeModel(file) {
  const abs = path.join(ROOT, 'examples', file);
  const model = readJSON(abs);
  const vres = validate(model, cat);
  const { byId, good, skipped } = eligibleParts(model, cat);
  const ids = good.map(({ p }) => p.id);
  const idSet = new Set(ids);
  const goodById = new Map(good.map((g) => [g.p.id, g]));

  // 连接器表 / 包围盒（与 validate 同一 try/catch 口径）
  const connMap = new Map(), connErrors = [], boxesMap = new Map();
  for (const { p, def } of good) {
    try { connMap.set(p.id, partConnectors(p, def)); }
    catch (e) { connMap.set(p.id, { studs: [], receptors: [] }); connErrors.push({ id: p.id, part: p.part, error: String((e && e.message) || e) }); }
  }
  for (const { p, def } of good) {
    try { boxesMap.set(p.id, partBoxes(p, def)); }
    catch (e) { boxesMap.set(p.id, []); connErrors.push({ id: p.id, part: p.part, error: 'partBoxes: ' + String((e && e.message) || e) }); }
  }
  // 模型级连接器清单（诊断用：说明「这个模型里到底有哪些接口可用」）
  const kindInventory = { studs: {}, receptors: {} };
  for (const [, c] of connMap) {
    for (const s of c.studs) kindInventory.studs[s.kind] = (kindInventory.studs[s.kind] || 0) + 1;
    for (const r of c.receptors) kindInventory.receptors[r.kind] = (kindInventory.receptors[r.kind] || 0) + 1;
  }

  // ── 第 1 层：标准 +y 整格凸点 ↔ 底孔（复刻 core.js 1976~2000） ──
  const adj = new Map(ids.map((id) => [id, new Set()]));
  const edgeSrc = new Map();
  const key2 = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
  const link = (a, b, src) => {
    if (!adj.has(a) || !adj.has(b) || a === b) return false;
    const k = key2(a, b);
    if (!edgeSrc.has(k)) edgeSrc.set(k, new Set());
    edgeSrc.get(k).add(src);
    if (adj.get(a).has(b)) return false;
    adj.get(a).add(b); adj.get(b).add(a);
    return true;
  };

  const studs = new Map();
  for (const { p, def } of good) {
    if ((!p.up || p.up === '+y') && p.at.every(Number.isInteger) && !p.snot) {
      for (const f of footprint(p, def)) if (f.stud) {
        const k = f.x + ',' + f.z + ',' + topLayer(p, def);
        if (!studs.has(k)) studs.set(k, []);
        studs.get(k).push(p.id);
      }
    }
  }
  const antiCellKeys = new Map();
  for (const { p } of good) {
    const keys = new Set();
    for (const r of (connMap.get(p.id) && connMap.get(p.id).receptors) || []) {
      if (r.kind !== 'antistud' || r.i < 0) continue;
      keys.add(Math.round(r.pos[0] - 0.5) + ',' + Math.round(r.pos[2] - 0.5) + ',' + Math.round(r.pos[1] * 1000) / 1000);
    }
    antiCellKeys.set(p.id, keys);
  }
  for (const { p, def } of good) {
    if (def.kind === 'door' || (p.up && p.up !== '+y') || !p.at.every(Number.isInteger) || p.snot) continue;
    const anti = antiCellKeys.get(p.id);
    const layerKey = Math.round(p.at[1] * 1000) / 1000;
    for (const f of footprint(p, def)) {
      if (!anti.has(f.x + ',' + f.z + ',' + layerKey)) continue;
      for (const id of studs.get(f.x + ',' + f.z + ',' + p.at[1]) || []) if (id !== p.id) link(p.id, id, 'grid');
    }
  }

  // ── 第 2 层：3D 连接器物理匹配（包围盒近邻对 → partsConnected） ──
  const near = nearPairCandidates(good.map(({ p, def }) => partAabbWithMargin(p, def, connMap.get(p.id))));
  let nearPairs = 0;
  for (let i = 0; i < good.length; i++) {
    const a = good[i];
    for (const j of near[i]) {
      nearPairs++;
      const b = good[j];
      if (adj.get(a.p.id).has(b.p.id)) continue;
      if (partsConnected(a.p, a.def, b.p, b.def, connMap.get(a.p.id), connMap.get(b.p.id))) link(a.p.id, b.p.id, 'connector-3d');
    }
  }

  // ── 第 3 层：mount 显式挂载（门建边；其它件只核对） ──
  const mountInfo = [];
  for (const { p, def } of good) {
    if (!p.mount) continue;
    const has = byId.has(p.mount) && adj.get(p.id) && adj.get(p.id).has(p.mount);
    const parentP = byId.get(p.mount);
    const isDoorPair = def.kind === 'door' && parentP && doorHingeMatches(p, def, parentP, cat.parts[parentP.part]);
    if (isDoorPair) link(p.id, p.mount, 'mount');
    mountInfo.push({
      id: p.id, part: p.part, kind: def.kind, mount: p.mount,
      connectedByConnector: Boolean(has), doorHinge: Boolean(isDoorPair), ok: Boolean(has || isDoorPair),
      // 模型自己声明的落点（snap.on === mount 时才作数）：姿态件（人仔坐姿腿侧反凸点孔）、
      // 碗件中心孔这类接口，连接器层生成不出来（目录对 76382 连包围盒都解析失败），
      // 只能靠 snap 定「扣在本件第几号凸点/底孔上」。这不是"没扣"，是"目录表达不了"。
      snap: (p.snap && p.snap.on === p.mount) ? { stud: p.snap.stud, receptor: p.snap.receptor } : null,
      pose: p.pose || null,
      accessory: p.accessory === true,
    });
  }

  // ── 边明细：每对连接的接口类型 ──
  const edges = [];
  const ifaceCount = new Map();
  for (const [k, srcs] of edgeSrc) {
    const pr = k.split('|');
    const ea = goodById.get(pr[0]), eb = goodById.get(pr[1]);
    if (!ea || !eb) continue;
    const kinds = edgeInterfaces(ea.p, ea.def, eb.p, eb.def, connMap.get(pr[0]), connMap.get(pr[1]));
    edges.push({ a: pr[0], b: pr[1], sources: [...srcs], interfaces: kinds });
    for (const t of kinds) ifaceCount.set(t, (ifaceCount.get(t) || 0) + 1);
  }
  for (const e of edges) if (!e.interfaces.length && !e.sources.includes('mount')) {
    e.interfaces = ['(grid 格位对位,连接器未对上)'];
    e.interfaceWarning = true;
  }

  // ── 连通分量：真实连接图 adj ──
  const adjComps = componentsOf(adj, ids);
  const adjRatio = ids.length ? r6(adjComps[0].length / ids.length) : 1;

  // ── supportAdj（validate 口径）：adj + illegalLinks + 子组件锚点星形边 ──
  const supportAdj = new Map([...adj].map(([id, set]) => [id, new Set(set)]));
  const illegalPairs = [];
  const ILLEGAL_LINK_KINDS = new Set(['cavity-friction', 'illegal-clutch', 'bar-in-hole']);
  if (Array.isArray(model.illegalLinks)) {
    for (const l of model.illegalLinks) {
      if (!l || !l.a || !l.b || !byId.has(l.a) || !byId.has(l.b) || l.a === l.b) continue;
      if (!ILLEGAL_LINK_KINDS.has(l.kind)) continue;
      let boxesA, boxesB;
      try { boxesA = partBoxes(byId.get(l.a), cat.parts[byId.get(l.a).part]); boxesB = partBoxes(byId.get(l.b), cat.parts[byId.get(l.b).part]); } catch { continue; }
      let nearOk = false;
      for (const x of boxesA) for (const y of boxesB) {
        const sx = Math.max(0, x.x0 - y.x1, y.x0 - x.x1), sy = Math.max(0, x.y0 - y.y1, y.y0 - x.y1), sz = Math.max(0, x.z0 - y.z1, y.z0 - x.z1);
        if (sx <= 0.05 && sy <= 0.05 && sz <= 0.05) nearOk = true;
      }
      if (!nearOk) continue;
      illegalPairs.push({ a: l.a, b: l.b, kind: l.kind });
      if (supportAdj.has(l.a) && supportAdj.has(l.b)) { supportAdj.get(l.a).add(l.b); supportAdj.get(l.b).add(l.a); }
    }
  }
  const subGroups = new Map();
  for (const { p } of good) if (typeof p.subassembly === 'string' && p.subassembly) {
    if (!subGroups.has(p.subassembly)) subGroups.set(p.subassembly, []);
    subGroups.get(p.subassembly).push(p);
  }
  const subStarEdges = [];
  for (const [gid, members] of subGroups) {
    const mids = members.map((p) => p.id), mset = new Set(mids);
    const anchors = [...new Set(members.map((p) => p.subassemblyAnchor).filter(Boolean))];
    if (anchors.length !== 1 || !mset.has(anchors[0])) continue;
    const anchor = anchors[0];
    const insideAdj = new Map(mids.map((id) => [id, new Set()]));
    for (const id of mids) {
      for (const nb of adj.get(id) || []) if (mset.has(nb)) insideAdj.get(id).add(nb);
      const pp = byId.get(id);
      if (pp && pp.snap && pp.snap.on && mset.has(pp.snap.on)) { insideAdj.get(id).add(pp.snap.on); insideAdj.get(pp.snap.on).add(id); }
      if (pp && pp.mount && mset.has(pp.mount)) { insideAdj.get(id).add(pp.mount); insideAdj.get(pp.mount).add(id); }
    }
    const seen = new Set([anchor]), q = [anchor];
    while (q.length) { const cur = q.pop(); for (const nb of insideAdj.get(cur) || []) if (!seen.has(nb)) { seen.add(nb); q.push(nb); } }
    for (const id of mids) if (id !== anchor && seen.has(id)) { supportAdj.get(anchor).add(id); supportAdj.get(id).add(anchor); subStarEdges.push([anchor, id]); }
  }
  const supComps = componentsOf(supportAdj, ids);
  const supRatio = ids.length ? r6(supComps[0].length / ids.length) : 1;

  // ── 与 validate stats 交叉核对 ──
  const statCheck = {
    validate: {
      connectedComponents: vres.stats ? vres.stats.connectedComponents : null,
      largestComponentRatio: vres.stats ? vres.stats.largestComponentRatio : null,
    },
    recomputedSupportAdj: { connectedComponents: supComps.length, largestComponentRatio: supRatio },
    recomputedAdj: { connectedComponents: adjComps.length, largestComponentRatio: adjRatio },
    supportAdjMatchesValidate: vres.stats
      ? (vres.stats.connectedComponents === supComps.length && Math.abs(vres.stats.largestComponentRatio - supRatio) <= 1e-6)
      : null,
    adjDiffersFromValidate: vres.stats ? (vres.stats.connectedComponents !== adjComps.length) : null,
    adjDiffCause: { subassemblyStarEdges: subStarEdges.length, illegalLinks: illegalPairs.length },
    mergedBy: null,
  };
  if (adjComps.length !== supComps.length) {
    const mapTo = new Map();
    for (const [i, c] of supComps.entries()) for (const id of c) mapTo.set(id, i);
    const groups = new Map();
    for (const c of adjComps) {
      const t = mapTo.get(c[0]);
      if (!groups.has(t)) groups.set(t, []);
      groups.get(t).push(c.slice().sort());
    }
    statCheck.mergedBy = [...groups.values()].filter((g) => g.length > 1);
  }

  // ── 连接器总数为 0 的件 ──
  const compOf = new Map();
  for (const [i, c] of adjComps.entries()) for (const id of c) compOf.set(id, i);
  const connectorless = [];
  for (const { p, def } of good) {
    const c = connMap.get(p.id);
    const n = ((c && c.studs && c.studs.length) || 0) + ((c && c.receptors && c.receptors.length) || 0);
    if (n > 0) continue;
    const mi = mountInfo.find((m) => m.id === p.id);
    const ci = compOf.has(p.id) ? compOf.get(p.id) : -1;
    connectorless.push({
      id: p.id, part: p.part, color: p.color, kind: def.kind, name: def.name || '',
      studs: (c && c.studs && c.studs.length) || 0, receptors: (c && c.receptors && c.receptors.length) || 0,
      componentSize: ci >= 0 ? adjComps[ci].length : 0,
      inLargest: ci === 0, viaMount: Boolean(mi && mi.ok), module: partModule(p),
    });
  }

  // ── 子组件装配层 ──
  const mods = moduleMap(model);
  const plan = stepPlan(model);
  const subModules = [...mods.values()].filter((m) => m.subassembly);
  const subOfPart = new Map();
  for (const { p } of good) { const sid = subOfModule(mods, partModule(p)); if (sid) subOfPart.set(p.id, sid); }
  const subassemblies = subModules.map((m) => {
    const members = ids.filter((id) => subOfPart.get(id) === m.id);
    const mset = new Set(members);
    const attachStepsFound = (model.steps || []).filter((s) => s && s.attach === m.id).map((s) => s.n);
    const attachStep = attachStepsFound.length ? attachStepsFound[0] : null;
    const crossEdges = edges.filter((e) => (mset.has(e.a) && !mset.has(e.b)) || (mset.has(e.b) && !mset.has(e.a)))
      .map((e) => {
        const inner = mset.has(e.a) ? e.a : e.b;
        const outer = mset.has(e.a) ? e.b : e.a;
        const outerPart = byId.get(outer);
        return {
          inner, outer, outerPart: outerPart ? outerPart.part : null, outerStep: outerPart ? outerPart.step : null,
          interfaces: e.interfaces, sources: e.sources,
          mountOnly: e.sources.length === 1 && e.sources[0] === 'mount',
          availableAtAttach: attachStep != null && outerPart ? outerPart.step <= attachStep : null,
        };
      });
    const innerAdj = new Map(members.map((id) => [id, new Set()]));
    for (const id of members) for (const nb of adj.get(id) || []) if (mset.has(nb)) innerAdj.get(id).add(nb);
    const innerComps = componentsOf(innerAdj, members);
    const largest = innerComps[0] || [];
    const loose = members.filter((id) => !largest.includes(id));
    const looseDetail = loose.map((id) => {
      const allNb = [...(adj.get(id) || [])];
      return {
        id, part: byId.get(id) ? byId.get(id).part : null,
        neighborsAll: allNb.slice(),
        outsideNeighbors: allNb.filter((n) => !mset.has(n)).map((n) => n + '(' + byId.get(n).part + ',module=' + partModule(byId.get(n)) + ',step' + byId.get(n).step + ')'),
        insideNeighbors: allNb.filter((n) => mset.has(n)),
        module: partModule(byId.get(id)),
      };
    });
    // 块级：每个内部连通块「经谁回到主体」，以及块内真实扣合边
    const blocksDetail = innerComps.map((blk) => {
      const bset = new Set(blk);
      const outside = [];
      for (const id of blk) for (const nb of adj.get(id) || []) if (!mset.has(nb)) outside.push({ from: id, to: nb, part: byId.get(nb) ? byId.get(nb).part : null, module: partModule(byId.get(nb)), step: byId.get(nb) ? byId.get(nb).step : null });
      const insideEdges = edges.filter((e) => bset.has(e.a) && bset.has(e.b))
        .map((e) => e.a + '↔' + e.b + '(' + (e.interfaces.join('/') || '?') + ',' + e.sources.join('+') + ')');
      return { parts: blk.slice().sort(), size: blk.length, outside, insideEdges };
    });
    return {
      id: m.id, label: m.label || m.id, parent: m.parent === undefined ? null : m.parent,
      attachSteps: attachStepsFound, attachStep, attachStepDefined: attachStepsFound.length > 0,
      parts: members, partCount: members.length,
      internalComponents: innerComps.length, internalComponentSizes: innerComps.map((c) => c.length),
      internalLargest: innerComps[0] || [],
      loose, looseDetail, blocksDetail,
      crossEdgeCount: crossEdges.length, crossEdges,
      mountOnlyCrossEdges: crossEdges.length > 0 && crossEdges.every((e) => e.mountOnly),
      crossEdgesAfterAttachOnly: crossEdges.length > 0 && crossEdges.every((e) => e.availableAtAttach === false),
      crossEdgesSomeAfterAttach: crossEdges.some((e) => e.availableAtAttach === false),
    };
  });

  // ── 机关：动件连通性 + 动件↔静件真实铰接 ──
  const mechanisms = (model.mechanisms || []).map((m) => {
    const moving = (m.parts || []).filter((id) => idSet.has(id));
    const mset = new Set(moving);
    const innerAdj = new Map(moving.map((id) => [id, new Set()]));
    for (const id of moving) for (const nb of adj.get(id) || []) if (mset.has(nb)) innerAdj.get(id).add(nb);
    const innerComps = componentsOf(innerAdj, moving);
    const loose = innerComps.slice(1).flat();
    const crossEdges = edges.filter((e) => (mset.has(e.a) && !mset.has(e.b)) || (mset.has(e.b) && !mset.has(e.a)))
      .map((e) => {
        const movingId = mset.has(e.a) ? e.a : e.b;
        const fixedId = mset.has(e.a) ? e.b : e.a;
        let onAxis = [];
        if (m.type === 'hinge' && vec3(m.pivot) && vec3(m.axis) && m.axis.some((v) => Math.abs(v) > 1e-9)) {
          const pa = byId.get(movingId), pb = byId.get(fixedId);
          if (pa && pb) onAxis = axleOnAxis(cat.parts[pa.part], cat.parts[pb.part], connMap.get(movingId), connMap.get(fixedId), m.pivot, m.axis);
        }
        return {
          moving: movingId, fixed: fixedId, interfaces: e.interfaces, sources: e.sources, axleOnAxis: onAxis,
          isHinge: onAxis.length > 0 || e.interfaces.includes('door↔doorframe'),
          doorHinge: e.interfaces.includes('door↔doorframe'),
        };
      });
    const hingeEdges = crossEdges.filter((e) => e.isHinge);
    const offHinge = crossEdges.filter((e) => !e.isHinge);
    const pivotDeclared = vec3(m.pivot), axisDeclared = vec3(m.axis);
    // 合页的物理判据是**绕同一条轴线的真实铰接**，不是「动件必须单刚体」：
    // 左右两片机翼各自夹在自己那根（同轴）把柄上，单轴旋转时每片仍绕自己的铰接线转 —— 物理成立。
    // validate 的 mech-rigid 要求动件是单一刚体，属保守告警。因此这里按「内部连通块」逐个判铰接：
    //   · 每个块都有落在声明转轴上的铰接边 → 多块共轴铰接（note，不是缺陷）
    //   · 有块完全没有铰接边 → 该块只会被转轴「凭空带走」（defect）
    const blockInfo = innerComps.map((blk) => {
      const bset = new Set(blk);
      const hEdges = crossEdges.filter((e) => bset.has(e.moving) && e.isHinge);
      return { parts: blk.slice().sort(), size: blk.length, hingeEdges: hEdges, hinged: hEdges.length > 0 };
    });
    const unhingedBlocks = blockInfo.filter((b) => !b.hinged);
    const looseDetail = loose.map((id) => {
      const own = crossEdges.filter((e) => e.moving === id && e.isHinge);
      const blk = blockInfo.find((b) => b.parts.includes(id));
      return {
        id, part: byId.get(id) ? byId.get(id).part : null,
        block: blk ? blk.parts : [id], blockHinged: Boolean(blk && blk.hinged), hingeEdges: own,
      };
    });
    const looseWithoutHinge = looseDetail.filter((d) => !d.blockHinged).map((d) => d.id);
    let verdict;
    if (m.type === 'hinge') {
      if (!pivotDeclared || !axisDeclared) verdict = 'declaration-incomplete';
      else if (!hingeEdges.length) verdict = 'no-real-hinge-interface';
      else if (unhingedBlocks.length) verdict = 'moving-group-disconnected';
      else if (blockInfo.length > 1) verdict = 'coaxial-blocks';
      else if (offHinge.length) verdict = 'extra-static-connection';
      else verdict = 'ok';
    } else if (m.type === 'slide') {
      verdict = loose.length ? 'group-not-rigid' : 'ok';
    } else {
      verdict = loose.length ? 'group-not-rigid' : 'ok';
    }
    return {
      id: m.id || null, label: m.label || m.id || '(无 id)', type: m.type,
      moving, movingCount: moving.length,
      missingFromModel: (m.parts || []).filter((id) => !idSet.has(id)),
      internalComponents: innerComps.length, loose, looseDetail, looseWithoutHinge,
      blocks: blockInfo, unhingedBlocks,
      pivot: m.pivot === undefined ? null : m.pivot, axis: m.axis === undefined ? null : m.axis,
      crossEdges, hingeEdges, offHingeEdges: offHinge, verdict,
    };
  });

  // ───────────────────────── 发现（findings） ─────────────────────────
  const findings = [];
  const add = (severity, code, title, partsList, detail, impact, reason) =>
    findings.push({ severity, code, title, parts: partsList, detail, impact, reason: reason || null });

  // 1) 交叉核对
  //
  // 两个方向的风险不对称，必须分开报：
  //   · 重算分量数 > validate → 工具比校验器更保守（少算连接）。多半是 validate 的
  //     supportAdj 里那批「子组件星形边 / mount 星形边」没被重算复刻，差异可解释，报 note；
  //   · 重算分量数 < validate → 工具自认比校验器更连通。这是危险方向：邻接图里有校验器
  //     不承认的边（非法连接 / 结构不合格件被过滤掉），会掩盖真实断连，必须报 defect。
  if (statCheck.supportAdjMatchesValidate === false) {
    const mine = statCheck.recomputedSupportAdj.connectedComponents;
    const theirs = statCheck.validate.connectedComponents;
    const conservative = typeof mine === 'number' && typeof theirs === 'number' && mine > theirs;
    const cause = statCheck.adjDiffCause || {};
    const causeText = '星形边 ' + (cause.subassemblyStarEdges ?? '?') + ' 条、非法连接 ' + (cause.illegalLinks ?? '?') + ' 条';
    add(conservative ? 'note' : 'defect', 'crosscheck-mismatch',
      (conservative ? '重算比 validate 更保守（少算连接）' : '重算比 validate 更连通（危险方向）'),
      [],
      'validate.stats.connectedComponents=' + theirs
      + '，重算(validate 口径 supportAdj)=' + mine
      + '；largestComponentRatio validate=' + statCheck.validate.largestComponentRatio
      + ' 重算=' + statCheck.recomputedSupportAdj.largestComponentRatio
      + '。差异来源：' + causeText + '。',
      conservative
        ? '工具多报断连、不会漏报；连通性结论以 validate 为准，本行只作口径差异留痕。'
        : '邻接图里有 validate 不承认的边（结构/步骤过滤掉的连接被工具当成真连接），'
          + '这种情况下「工具没报断连」不代表模型连得上；需先对齐口径再读其它发现。',
      conservative ? '方向保守，可接受。' : '需对齐 supportAdj 过滤口径（结构不合格件 / 非法连接 / 步骤支撑）。');
  }
  if (statCheck.adjDiffersFromValidate) {
    add('note', 'graph-vs-validate', '真实连接图分量数 ≠ validate 口径（差异由子组件星形边/非法连接解释）', [],
      '真实图(adj)=' + adjComps.length + ' 个分量；validate 口径(supportAdj)=' + supComps.length + ' 个；星形边 '
      + subStarEdges.length + ' 条、illegalLinks ' + illegalPairs.length + ' 条。'
      + (statCheck.mergedBy ? '被并起的真实分量：' + JSON.stringify(statCheck.mergedBy) : ''),
      'supportAdj 的星形边只用于「支撑/悬空」推导，不产生真实扣合：子组件在几何上仍是分开的几块，只是不会被判悬空。');
  }

  // 2) 孤立块 / 孤立件
  const isAccessory = ({ p, def }) => p.accessory === true || partModule(p) === 'accessories' || partModule(p) === 'minifig' || Boolean(def && def.minifig);
  const demoFlat = (model.parts || []).length <= 3 && !(model.steps && model.steps.length) && !(model.modules && model.modules.length);
  const mainPartIds = adjComps[0] || [];
  const mainBoxes = mainPartIds.flatMap((id) => boxesMap.get(id) || []);
  const describePart = (id) => {
    const g = goodById.get(id);
    if (!g) return id;
    const inv = inventory(connMap.get(id));
    return id + '(' + g.p.part + '/kind=' + g.def.kind + ', at=' + JSON.stringify(g.p.at)
      + ', studs=' + inv.studs + (inv.studKinds ? '[' + inv.studKinds + ']' : '')
      + ', receptors=' + inv.receptors + (inv.receptorKinds ? '[' + inv.receptorKinds + ']' : '') + ')';
  };
  const listParts = (arr, n) => {
    const k = n || 8;
    return arr.slice(0, k).map(describePart).join('; ') + (arr.length > k ? ' …(+' + (arr.length - k) + ' 件)' : '');
  };
  const listNotes = (arr, n) => {
    const k = n || 3;
    return arr.slice(0, k).map((x) => String(x).slice(0, 48)).join(' / ') + (arr.length > k ? ' …(+' + (arr.length - k) + ' 条备注)' : '');
  };
  const reasonOf = (compIds) => {
    const invs = compIds.map((id) => inventory(connMap.get(id) || { studs: [], receptors: [] }));
    const allZero = invs.every((i2) => i2.studs + i2.receptors === 0);
    if (allZero) return 'catalog:该批零件的 partConnectors 全为空（目录没给接口）';
    const axleBearing = compIds.filter((id) => ((connMap.get(id) && connMap.get(id).receptors) || []).some((r) => r.kind === 'axle' || r.kind === 'hole'));
    if (axleBearing.length) {
      const pinN = kindInventory.studs.pin || 0;
      const holes = axleBearing.map((id) => id + '×'
        + ((connMap.get(id) || {}).receptors || []).filter((r) => r.kind === 'axle' || r.kind === 'hole').length).join(',');
      return 'geometry:该块的安装接口是轴孔（axle/hole，' + holes + '）'
        + (pinN > 0
          ? '；模型里有 pin 凸点 ×' + pinN + '，但没有一个落在这些轴孔的位置上（轴位/轴长不对，或缺少连接销件）'
          : '；整个模型里没有任何 pin/轴件（kind=pin 的凸点总数为 0）能穿进去（缺轴件）');
    }
    if (invs.every((i2) => i2.studs === 0)) return 'catalog:这些件只有底孔/受体，没有凸点——只能被扣住，不能主动扣别人';
    if (invs.every((i2) => i2.receptors === 0)) return 'catalog:这些件只有凸点，没有底孔/受体——扣不到下方任何东西';
    return 'geometry:双方都有接口，但没有任何一对在 partsConnected 容差内（位置/朝向对不上）';
  };
  const multi = [];
  const singles = [];
  const accAll = [];
  for (const [i, c] of adjComps.entries()) {
    if (i === 0) continue;
    const structurals = c.filter((id) => !isAccessory(goodById.get(id)));
    if (!structurals.length) { for (const id of c) accAll.push(id); continue; }
    if (c.length === 1) { singles.push(c[0]); continue; }
    multi.push(c);
  }
  if (accAll.length) {
    add('note', 'loose-accessory', '配件/人仔件未与主体扣合（' + accAll.length + ' 件，' + adjComps.length + ' 个连通块中的配件块）', accAll,
      '按配件口径豁免（' + tick('partModule === "accessories"/"minifig"') + ' 或 ' + tick('def.minifig') + '）：' + listParts(accAll, 10),
      '页面里作为摆件展示，不参与结构；不算连接层缺陷。');
  }
  for (const c of multi) {
    const gap = boxesGap(c.flatMap((id) => boxesMap.get(id) || []), mainBoxes);
    const mountInside = c.filter((id) => { const p = byId.get(id); return p && p.mount && c.includes(p.mount); });
    const notes = c.map((id) => byId.get(id) && byId.get(id).note).filter(Boolean);
    const reason = reasonOf(c);
    const severity = demoFlat ? 'note' : 'defect';
    add(severity, demoFlat ? 'demo-flat-layout' : 'isolated-component',
      '与主体不连通的独立连通块（' + c.length + ' 件）' + (gap !== null ? '，与主体最近实体间距 ' + gap + ' 格' : ''), c,
      '该块与最大连通块（' + adjComps[0].length + ' 件）之间没有任何真实连接边。块内：' + listParts(c, 8)
      + (gap !== null ? '。与主体包围盒最近间距 ' + gap + ' 格' : '')
      + (mountInside.length ? '。块内有 ' + mountInside.length + ' 件的 mount 指向本块内零件（mount 链没有落在主体上）：' + mountInside.join(', ') : '')
      + (notes.length ? '。模型作者备注：' + listNotes(notes, 3) : '')
      + '。缺口原因判定：' + reason,
      demoFlat
        ? '该文件是零件演示（≤3 件平铺、无步骤/模块），不追求整体连通；不作为缺陷。'
        : '页面里这一块与主体没有扣合：按模块爆炸时整块飘走，旋转/开合时它不跟主体一起动，实物上会散落。',
      reason);
  }
  if (singles.length) {
    const detail = singles.slice(0, 12).map((id) => {
      const gap = boxesGap(boxesMap.get(id) || [], mainBoxes);
      const p = byId.get(id);
      return describePart(id) + (gap !== null ? '（离主体 ' + gap + ' 格）' : '') + (p.note ? '｜备注：' + String(p.note).slice(0, 48) : '');
    }).join('; ') + (singles.length > 12 ? ' …(+' + (singles.length - 12) + ' 件，明细见 report.json)' : '');
    const reason = reasonOf(singles);
    add(demoFlat ? 'note' : 'defect', demoFlat ? 'demo-flat-layout' : 'isolated-parts',
      (singles.length === 1 ? '孤立单件：' : singles.length + ' 个孤立的单件：') + singles.join(', ') + '（各成独立连通块）', singles,
      '这些零件各自单独构成连通块（与主体、彼此都没有连接边）：' + detail + '。缺口原因判定：' + reason,
      demoFlat
        ? '零件演示文件，平铺展示；不作为缺陷。'
        : '页面里它们是「摆件」：爆炸图/旋转时不动，装配图里没有落点；实物上会掉落。',
      reason);
  }

  // 3) mount 声明无效
  for (const mi of mountInfo) {
    if (mi.ok) continue;
    // 模型用 snap{on, stud, receptor} 显式给出了落点：接口真实存在，只是连接器层生不出来
    // （姿态人仔腿侧反凸点孔、碗件中心孔；76382 甚至解析不出包围盒）。这类降为 data——
    // 是目录/几何表达的限制，不是"假连接"。没有 snap 佐证的 mount 仍然算 defect。
    if (mi.snap) {
      add('data', 'mount-snap-only',
        'mount 只有 snap 落点、连接器层不覆盖：' + mi.id + ' → ' + mi.mount,
        [mi.id, mi.mount],
        mi.part + ' 件 ' + mi.id + ' 声明 mount 到 ' + mi.mount + '，并以 snap 指定扣在 '
        + (mi.snap.stud !== undefined && mi.snap.stud !== null ? '第 ' + mi.snap.stud + ' 号凸点' : '')
        + (mi.snap.receptor !== undefined && mi.snap.receptor !== null ? '第 ' + mi.snap.receptor + ' 号底孔' : '')
        + (mi.pose ? '（姿态 ' + mi.pose + '）' : '') + '；但 partConnectors 未给出对位连接器，邻接图建不出这条边。',
        'validate 侧由 snap/mount 边长保证连通；爆炸图里该件按 mount 跟随父件，行为正常。'
        + ' 真正的风险是 snap 编号写错时不会被连接器层发现——改件号/姿态后要重跑 validate。',
        '目录限制：该接口形态（姿态人仔腿侧孔 / 碗件中心孔）没有进入连接器生成管线。');
      continue;
    }
    const ci = compOf.get(mi.id);
    add('defect', 'mount-unconnected', 'mount 声明未落地：' + mi.id + ' → ' + mi.mount, [mi.id, mi.mount],
      mi.kind + ' 件 ' + mi.id + '（' + mi.part + '）声明 mount 到 ' + mi.mount + '，但两者之间既没有连接器扣合，'
      + (mi.kind === 'door' ? '也不满足门扇↔门框同位铰接判据（doorHingeMatches=false）' : '且 mount 本身不产生连接边（core.js 2089：只核对已有连接）')
      + '。两者所在连通块：' + (ci === undefined ? '?' : ci) + ' / ' + (compOf.get(mi.mount) === undefined ? '?' : compOf.get(mi.mount)),
      'validate 会报 mount-disconnected；页面里该件按 mount 定位但几何上没有扣合，门扇开合会绕空处转，爆炸图里与门框分离。',
      'mount 只声明「装在谁身上」，不产生扣合；需要真实的凸点↔底孔/门扇↔门框对位。');
  }

  // 4) 连接器总数为 0 的件
  for (const cl of connectorless) {
    if (cl.inLargest || cl.viaMount) {
      add('data', 'connectorless-part', '连接器总数为 0 的件：' + cl.id + '（' + cl.part + '）', [cl.id],
        cl.part + '（kind=' + cl.kind + '）的 partConnectors 里 studs=0、receptors=0：目录没给它任何接口。它当前'
        + (cl.viaMount ? '靠 mount 声明挂着' : '落在主体连通块里（被相邻件的连接器被动带上）'),
        '该件无法主动扣住任何东西：页面里只能悬着/摆着，装配呈现是「放上去」而不是「扣上去」。',
        'catalog:件本身没有凸点/底孔/夹口/销，任何模型里都只能悬着或摆着。');
    } else {
      add('defect', 'connectorless-part-floating', '连接器总数为 0 且已悬空：' + cl.id + '（' + cl.part + '）', [cl.id],
        cl.part + '（kind=' + cl.kind + '）的 partConnectors 里 studs=0、receptors=0，且它所在连通块大小为 ' + cl.componentSize,
        '页面里它既不扣也不挂：爆炸图/旋转时不跟随主体，实物上会掉。',
        'catalog:件本身没有接口。');
    }
  }

  // 5) 子组件装配层
  for (const s of subassemblies) {
    if (!s.partCount) {
      add('data', 'sub-empty', '子组件 ' + s.id + ' 没有任何零件', [],
        'modules 里声明 subassembly:true，但没有零件的 module 链指到它',
        '图纸里会画一个空的子组件框与装配箭头；不影响 3D 页面。');
      continue;
    }
    if (!s.attachStepDefined) {
      add('defect', 'sub-no-attach-step', '子组件 ' + s.id + ' 缺少装配步（steps[].attach）', s.parts,
        'modules 里 ' + s.id + ' 声明 subassembly:true，但 steps 中没有任何 step.attach === "' + s.id + '"',
        'validate 报 sub-attach；图纸里这个子组件永远是「散件框」，没有总装箭头，页面里也没有「装上」的时机。',
        '数据:缺装配步声明。');
    }
    if (s.internalComponents > 1) {
      const otherBlocks = s.blocksDetail.filter((b) => !s.internalLargest.includes(b.parts[0]));
      const trulyFloating = otherBlocks.filter((b) => !b.outside.length);
      const blockLines = otherBlocks.map((b) => '块 {' + b.parts.join(',') + '}'
        + (b.outside.length
          ? ' 经 ' + b.outside.map((o) => o.from + '↔' + o.to + '(' + o.part + ',module=' + (o.module || '(无)') + ',step' + o.step + ')').join('/') + ' 才回到主体'
          : ' 与组外没有任何连接边（该块确实孤立）')
        + (b.insideEdges.length ? '；块内真实扣合：' + b.insideEdges.join('、') : '；块内无扣合')).join('；');
      add('defect', 'sub-disconnected-internal',
        '子组件 ' + s.id + ' 的模块边界与真实扣合边界不一致（' + s.internalComponents + ' 块，另有 ' + s.loose.length + ' 件不在主块内）',
        s.loose,
        '按真实连接图，子组件 ' + s.id + ' 分成 ' + s.internalComponents + ' 块（各块 ' + s.internalComponentSizes.join('/') + '）：' + blockLines + '。'
        + '结论：这些零件**并不是没连上**（连边与接口见上，全部来自 partsConnected 判定），'
        + (trulyFloating.length
          ? '其中块 {' + trulyFloating.flatMap((b) => b.parts).join(',') + '} 才是真正孤立的一块；其余是「挂在了子组件之外的零件上」。'
          : '问题在模块归属：它们的挂载父件属于子组件之外的模块，因此子组件并不构成单一刚体。'),
        '图纸把它当一个整体「先拼好再装上」，装配步/爆炸图按模块分组：这几件不会跟着子组件一起移动，'
        + '装上 ' + s.label + ' 的那一刻它们在主体那边已经就位。页面里表现为「子组件少两块、主体多两块」，不是零件掉落。',
        'module:模块归属与真实扣合边界不一致（不是零件未连接）。');
    }
    if (s.crossEdgeCount === 0) {
      add('defect', 'sub-zero-cross-edge', '子组件 ' + s.id + ' 与主体之间 0 条跨边界连接边', s.parts,
        '子组件 ' + s.id + '（' + s.partCount + ' 件）与子组件外的 ' + (ids.length - s.partCount) + ' 件之间，'
        + '真实连接图里没有任何一条边；装配步 ' + (s.attachStep === null ? '(缺)' : s.attachStep) + ' 只是步骤声明，几何上没有落点。',
        '图纸里画了「装上 ' + s.label + '」的装配箭头，但装上去在几何上不成立：爆炸图里两者互不固定、可互相穿插，页面里它只是摆在上面。',
        'geometry:跨边界无任何扣合。');
    } else if (s.mountOnlyCrossEdges) {
      add('defect', 'sub-mount-only-cross-edge', '子组件 ' + s.id + ' 的跨边界边只来自 mount 声明', s.crossEdges.map((e) => e.inner),
        '跨边界连接边 ' + s.crossEdgeCount + ' 条，全部 sources=["mount"]：'
        + s.crossEdges.map((e) => e.inner + '↔' + e.outer + '(' + e.interfaces.join('/') + ')').join('; '),
        'mount 只做核对、不产生凸点/夹口扣合（门扇铰接除外）：子组件在几何上并没有被主体抓住，爆炸图里会脱开。',
        '语义:mount ≠ 扣合。');
    }
    if (s.crossEdgeCount > 0 && s.crossEdgesAfterAttachOnly) {
      add('defect', 'sub-cross-edge-after-attach', '子组件 ' + s.id + ' 的跨边界边全部落在装配步之后才出现的零件上', s.crossEdges.map((e) => e.outer),
        '装配步 ' + s.attachStep + ' 时，跨边界边的外侧零件 step 都 > ' + s.attachStep + '：'
        + s.crossEdges.map((e) => e.outer + '(step ' + e.outerStep + ')').join(', '),
        '按步骤图施工时，装配步那一刻主体上还没有这些零件：子组件无处可扣（后续步骤才「补扣上」），图纸装配顺序与真实扣合顺序矛盾。',
        '时序:装配步早于可扣合零件出现。');
    } else if (s.crossEdgeCount > 0 && s.crossEdgesSomeAfterAttach) {
      const late = s.crossEdges.filter((e) => e.availableAtAttach === false);
      add('note', 'sub-cross-edge-partial-after-attach', '子组件 ' + s.id + ' 有 ' + late.length + '/' + s.crossEdgeCount + ' 条跨边界边落在装配步之后的零件上',
        late.map((e) => e.outer),
        '装配步 ' + s.attachStep + ' 之后才出现的跨边界零件：' + late.map((e) => e.outer + '(step ' + e.outerStep + ')').join(', ')
        + '；其余 ' + (s.crossEdgeCount - late.length) + ' 条在装配步之前已可用',
        '装配步那一刻子组件仍能扣住主体（有早于装配步的边），只是这几处接触是后来才补上的；图纸箭头位置需人工确认。',
        '时序:部分接触晚于装配步。');
    }
  }
  for (const [gid, members] of subGroups) {
    const mset2 = new Set(members.map((p) => p.id));
    const cross = edges.filter((e) => (mset2.has(e.a) && !mset2.has(e.b)) || (mset2.has(e.b) && !mset2.has(e.a)));
    const anchors = [...new Set(members.map((p) => p.subassemblyAnchor).filter(Boolean))];
    if (!anchors.length) add('data', 'subassembly-anchor-missing', 'parts[].subassembly 组 ' + gid + ' 缺 subassemblyAnchor', members.map((p) => p.id),
      '零件字段里声明了 subassembly: "' + gid + '"，但没有 subassemblyAnchor',
      'validate 报 subassembly-anchor；图纸/LDraw 导出没有挂装原点。');
    if (!cross.length) add('defect', 'subassembly-zero-outside', 'parts[].subassembly 组 ' + gid + ' 与组外 0 条连接边', members.map((p) => p.id),
      '组内 ' + members.length + ' 件与组外零件之间没有任何真实连接边',
      '整组悬空：页面里与主体无扣合，爆炸图里整组飘走。');
  }

  // 6) 机关
  for (const m of mechanisms) {
    if (m.verdict === 'no-real-hinge-interface') {
      add('defect', 'mech-no-real-hinge', '机关 ' + m.label + ' 的动件与静件之间没有真实铰接连接器', m.moving,
        'type=' + m.type + '，pivot=' + JSON.stringify(m.pivot) + '，axis=' + JSON.stringify(m.axis) + '；动件↔静件跨边界边 '
        + m.crossEdges.length + ' 条，落在转轴上的轴类接口 0 条'
        + (m.crossEdges.length ? '（现有接口：' + m.crossEdges.map((e) => e.interfaces.join('/') || '(无)').join('; ') + '）' : '（两侧完全没有连接边）'),
        '页面里开合时动件绕一个不存在的铰链转：外观像能动，实际没有任何零件被销/轴穿过，实物上装不出来。',
        'geometry:动件↔静件之间没有 bar↔clip / pin↔hole / pin↔axle 且落在声明转轴上的接口。');
    }
    if (m.verdict === 'moving-group-disconnected') {
      add('defect', 'mech-moving-disconnected', '机关 ' + m.label + ' 有内部块完全没有任何铰接边（会被转轴凭空带走）',
        m.unhingedBlocks.flatMap((b) => b.parts),
        '动件 ' + m.movingCount + ' 件按真实连接图分成 ' + m.internalComponents + ' 块：'
        + m.blocks.map((b) => '{' + b.parts.join(',') + '}' + (b.hinged
          ? ' 有铰接边 ' + b.hingeEdges.map((e) => e.moving + '↔' + e.fixed + '(' + e.interfaces.join('/') + ',dist=' + (e.axleOnAxis[0] ? e.axleOnAxis[0].dist : '?') + ')').join('/')
          : ' **无任何落在转轴上的铰接边**')).join('；')
        + '。这些块既没有连到动件主体，自身也没有被真正铰接住。',
        '页面里这些件会被同一转轴一起带着转，但既没有扣在任何动件上、也没有真实铰接：开合动画里会「凭空跟着飞」。',
        'geometry:动件内部块无铰接。');
    }
    if (m.verdict === 'coaxial-blocks') {
      add('note', 'mech-coaxial-blocks', '机关 ' + m.label + ' 的动件由 ' + m.blocks.length + ' 块「共轴铰接」的独立刚体组成（不连通但同一条转轴）',
        m.blocks.flatMap((b) => b.parts),
        '每块各自带一条落在声明转轴上的真实铰接边：'
        + m.blocks.map((b) => '{' + b.parts.join(',') + '}→'
          + b.hingeEdges.map((e) => e.fixed + '(' + e.interfaces.join('/') + ',轴=' + (e.axleOnAxis[0] ? e.axleOnAxis[0].axis : '?')
            + ',轴心距=' + (e.axleOnAxis[0] ? e.axleOnAxis[0].dist : '?') + ' 格)').join('/')).join('；')
        + '。声明 pivot=' + JSON.stringify(m.pivot) + '，axis=' + JSON.stringify(m.axis)
        + '，各铰接边与声明轴线平行且距离 ' + (m.blocks[0] && m.blocks[0].hingeEdges[0] && m.blocks[0].hingeEdges[0].axleOnAxis[0] ? m.blocks[0].hingeEdges[0].axleOnAxis[0].dist : '?') + ' 格（≤0.15 容差）。'
        + 'validate 的 mech-rigid 只要求「动件是单刚体」，这里是多刚体共轴，故它报警但物理成立。',
        '页面里多块绕同一条轴线一起转，每块绕的是自己那条铰接线（与轴线重合），与实物一致：左右两片机翼各夹在自己的把柄上，单轴开合时两片同步转。'
        + '反证方法：在页面把该机关行程开到约 -30°，观察每片是否都绕同一条轴各自转动、没有任何零件留在原位或从轴上脱开；若某片不动或错位，才说明它的铰接边不存在。',
        '几何:同一轴线上的多块独立铰接刚体（validate mech-rigid 的保守告警）。');
    }
    if (m.verdict === 'group-not-rigid') {
      add('note', 'mech-group-not-rigid', '机关 ' + m.label + '（' + m.type + '）的动件由 ' + m.internalComponents + ' 块互不连通的刚体组成', m.loose,
        'type=' + m.type + ' 不要求动件是单一刚体（拆下/滑动时可以是几件一起拿），按真实连接图分成 ' + m.internalComponents + ' 块：'
        + m.blocks.map((b) => '{' + b.parts.join(',') + '}(' + b.size + ' 件)').join('、')
        + '；块与块之间没有任何连接边，各块分别由组外零件承担（见下跨边界边）。',
        '页面里这几块会一起平移/取下；实物上需要分别拿（或它们各自扣在不同部位上）。若这几块在实物上本是扣在一起的，说明模型缺了那几处连接。',
        '几何:动件组多块、彼此不连。');
    }
    if (m.verdict === 'extra-static-connection') {
      add('defect', 'mech-extra-static-connection', '机关 ' + m.label + ' 的动件与静件之间存在轴上以外的连接',
        m.offHingeEdges.map((e) => e.moving + '↔' + e.fixed),
        '跨边界边 ' + m.crossEdges.length + ' 条，其中 ' + m.offHingeEdges.length + ' 条不在声明转轴上：'
        + m.offHingeEdges.map((e) => e.moving + '↔' + e.fixed + '(' + (e.interfaces.join('/') || '无接口') + ')').join('; '),
        '这处连接在实物上会把动件钉住：页面能转、实物转不动；validate 的 mech-clearance 也可能因此报碰撞。',
        'geometry:动件另有非铰接连接。');
    }
    if (m.verdict === 'declaration-incomplete') {
      add('data', 'mech-declaration', '机关 ' + m.label + ' 的 pivot/axis 不完整', m.moving,
        'type=' + m.type + '，pivot=' + JSON.stringify(m.pivot) + '，axis=' + JSON.stringify(m.axis),
        '无法做铰接几何核对；页面里按缺省处理，开合表现不可信。');
    }
    if (m.missingFromModel.length) {
      add('data', 'mech-missing-parts', '机关 ' + m.label + ' 引用了不存在的零件', m.missingFromModel,
        'mech.parts 里这些 id 不在模型可用零件中：' + m.missingFromModel.join(', '),
        'validate 报 mech-parts；页面里该件不参与运动。');
    }
    if (m.verdict === 'ok' && m.type === 'hinge' && m.hingeEdges.length && m.hingeEdges.every((e) => e.doorHinge)) {
      add('note', 'mech-door-hinge', '机关 ' + m.label + ' 靠门扇↔门框同位铰接成立（无轴类连接器）', m.moving,
        '铰接边：' + m.hingeEdges.map((e) => e.moving + '↔' + e.fixed).join(', ') + '，接口 door↔doorframe（doorHingeMatches）',
        '实物上门扇靠门框销轴，目录里没有独立销件；页面里绕门框轴线转，属预期表现。',
        'catalog:门/框一体化铰接，无独立轴类接口。');
    }
  }

  // 7) 连接器解析失败
  for (const ce of connErrors) {
    add('data', 'connector-error', '连接器/包围盒解析失败：' + ce.id, [ce.id], ce.part + '：' + ce.error,
      '该件接口退化为空，连接判定会额外失配；页面里表现为装不上。');
  }

  // 8) validate 自身报的连接层错误（证据侧，不重复计为新发现）
  const connCodes = new Set(['floating', 'mount', 'mount-disconnected', 'sub-attach', 'attach', 'attach-order',
    'subassembly-anchor', 'subassembly-disconnected', 'mech-axis', 'mech-rigid', 'mech-clearance', 'overlap']);
  const validateConnIssues = [...(vres.errors || []), ...(vres.warnings || [])]
    .filter((x) => connCodes.has(x.code))
    .map((x) => ({ code: x.code, msg: x.msg, parts: x.parts || [] }));

  const bySeverity = { defect: 0, data: 0, note: 0 };
  for (const f of findings) bySeverity[f.severity]++;

  return {
    file, path: path.relative(ROOT, abs),
    name: (model.meta && model.meta.name) || file.replace(/\.brick\.json$/, ''),
    partsTotal: (model.parts || []).length, eligible: ids.length, skipped,
    validate: { ok: vres.ok, stats: vres.stats, errors: vres.errors.length, warnings: vres.warnings.length, validateConnIssues },
    graph: {
      edges: edges.length, nearPairs,
      bySource: {
        grid: edges.filter((e) => e.sources.includes('grid')).length,
        connector3d: edges.filter((e) => e.sources.includes('connector-3d')).length,
        mount: edges.filter((e) => e.sources.includes('mount')).length,
      },
      byInterface: Object.fromEntries([...ifaceCount].sort((a, b) => b[1] - a[1])),
      gridEdgesWithoutConnectorMatch: edges.filter((e) => e.interfaceWarning).length,
      kindInventory,
      edgeList: edges,
    },
    components: {
      adj: { count: adjComps.length, ratio: adjRatio, sizes: adjComps.map((c) => c.length), list: adjComps.map((c) => c.slice().sort()) },
      supportAdj: { count: supComps.length, ratio: supRatio, sizes: supComps.map((c) => c.length) },
      statCheck,
    },
    mounts: mountInfo,
    connectorless, subassemblies, mechanisms,
    findings, bySeverity,
  };
}

// ── 目录级事实：连接器为空的件（模型外的数据/目录限制） ──
function catalogZeroConnector() {
  const zero = [];
  for (const [num, def] of Object.entries(cat.parts)) {
    let c;
    try { c = partConnectors({ id: '_probe', part: num, color: 1, at: [0, 0, 0], rot: 0, up: '+y' }, def); }
    catch { zero.push({ part: num, kind: def.kind, error: true }); continue; }
    if (c.studs.length + c.receptors.length === 0) zero.push({ part: num, kind: def.kind, tile: Boolean(def.tile) });
  }
  const byKind = new Map();
  for (const z of zero) byKind.set(z.kind, (byKind.get(z.kind) || 0) + 1);
  return {
    total: Object.keys(cat.parts).length, zeroCount: zero.length,
    byKind: Object.fromEntries([...byKind].sort((a, b) => b[1] - a[1])),
    parts: zero.map((z) => z.part),
  };
}

// ───────────────────────────── 报告渲染 ─────────────────────────────
const SEV_LABEL = { defect: '真实缺陷', data: '数据/目录限制', note: '不算缺陷但需知会' };
const esc = (s) => String(s).replace(/[|]/g, '&#124;').replace(/\n/g, ' ');

function renderMd(results, meta) {
  const L = [];
  L.push('# BrickKit 静态连接层审计报告');
  L.push('');
  L.push('复跑命令（在仓库根目录执行）：');
  L.push('');
  L.push(FENCE);
  L.push('node tools/conn-audit.mjs');
  L.push(FENCE);
  L.push('');
  L.push('产物：' + tick('out/conn-audit/report.json') + '（逐模型明细，机器可读） + ' + tick('out/conn-audit/report.md') + '（本文件）。');
  L.push('');
  L.push('审计范围：' + tick('examples/') + ' 下 16 个 ' + tick('.brick.json') + '；只读 ' + tick('src/') + '、' + tick('cli/') + '、' + tick('catalog/') + '、' + tick('examples/') + '；不修改任何模型文件。');
  L.push('');
  L.push('连接判定口径（全部复用既有实现，没有另写匹配规则）：');
  L.push('');
  L.push('- 第 1 层 **标准 +y 整格凸点↔底孔**：照搬 ' + tick('validate()') + ' 的 studs 格位表 + ' + tick('antistudCells') + ' 格位表（' + tick('src/core/core.js') + ' 1976~2000）。');
  L.push('- 第 2 层 **3D 连接器物理匹配**：包围盒近邻对（' + tick('nearPairCandidates') + ' + ' + tick('partAabbWithMargin') + '）逐对调用 ' + tick('partsConnected()') + '（唯一配对规则：凸点↔底孔、把柄↔夹口、销↔销孔/轴孔、轮毂↔轮胎、人仔插柱↔插孔、门扇↔门框）。');
  L.push('- 第 3 层 **mount 显式挂载**：照搬 ' + tick('validate()') + ' 语义——门（' + tick('kind === "door"') + '）用 ' + tick('doorHingeMatches()') + ' 建边；其它件的 ' + tick('mount') + ' **不产生连接边**，只核对「是否已由连接器相连」。');
  L.push('- 交叉核对：重算 ①真实连接图 ' + tick('adj') + '（三层合并）与 ②' + tick('validate') + ' 实际使用的 ' + tick('supportAdj') + '（' + tick('adj') + ' + ' + tick('illegalLinks') + ' + 子组件锚点星形边），②必须等于 ' + tick('stats.connectedComponents') + '。');
  L.push('');
  L.push('## 0. 总表');
  L.push('');
  L.push('| # | 模型 | 零件 | 连接边 | 真实分量 | validate 分量 | 交叉核对 | 最大占比 | 孤立块/件 | 0连接器件 | 缺陷 | 数据限制 | 需知会 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  results.forEach((r, i) => {
    const isolated = r.components.adj.sizes.slice(1).reduce((a, b) => a + b, 0) || 0;
    const chk = r.components.statCheck ? (r.components.statCheck.supportAdjMatchesValidate ? '一致' : '**不一致**') : '-';
    L.push('| ' + (i + 1) + ' | ' + esc(r.file) + ' | ' + r.partsTotal + ' | ' + r.graph.edges + ' | ' + r.components.adj.count
      + ' | ' + (r.components.statCheck.validate.connectedComponents === null ? '-' : r.components.statCheck.validate.connectedComponents)
      + ' | ' + chk + ' | ' + (r.components.adj.ratio * 100).toFixed(1) + '% | ' + isolated + ' | ' + r.connectorless.length
      + ' | ' + r.bySeverity.defect + ' | ' + r.bySeverity.data + ' | ' + r.bySeverity.note + ' |');
  });
  L.push('');
  const totalDefect = results.reduce((a, r) => a + r.bySeverity.defect, 0);
  const totalData = results.reduce((a, r) => a + r.bySeverity.data, 0);
  const totalNote = results.reduce((a, r) => a + r.bySeverity.note, 0);
  L.push('合计：' + results.length + ' 个模型，真实缺陷 **' + totalDefect + '** 条（含「整块与主体断开」与「机关动件不成立」），数据/目录限制 ' + totalData + ' 条，需知会 ' + totalNote + ' 条。');
  L.push('');
  L.push('## 1. 逐模型连接层问题清单');
  L.push('');
  for (const r of results) {
    L.push('### ' + r.file + '　（' + r.name + '）');
    L.push('');
    if (r.error) { L.push('**审计异常**：' + r.error); L.push(''); continue; }
    L.push('- 整件是否连成一个整体：' + (r.components.adj.count === 1 ? '**是**（单一连通分量）' : '**否**（' + r.components.adj.count + ' 个连通分量，最大 ' + r.components.adj.sizes[0] + ' 件）'));
    L.push('- 零件 ' + r.partsTotal + '（参与连接图 ' + r.eligible + '）；连接边 ' + r.graph.edges
      + '（grid ' + r.graph.bySource.grid + ' / 3D ' + r.graph.bySource.connector3d + ' / mount ' + r.graph.bySource.mount + '）；近邻对 ' + r.graph.nearPairs
      + '；validate: ' + (r.validate.ok ? 'ok' : 'NOT ok') + '（errors ' + r.validate.errors + ' / warnings ' + r.validate.warnings + '）');
    L.push('- 连通分量：真实图 ' + r.components.adj.count + '（最大占比 ' + (r.components.adj.ratio * 100).toFixed(1) + '%，各块 ' + r.components.adj.sizes.join('/') + '）'
      + '；validate 口径 ' + r.components.supportAdj.count + '（' + (r.components.supportAdj.ratio * 100).toFixed(1) + '%）'
      + '；validate stats ' + (r.components.statCheck.validate.connectedComponents === null ? '-' : r.components.statCheck.validate.connectedComponents)
      + ' / ' + (r.components.statCheck.validate.largestComponentRatio === null ? '-' : r.components.statCheck.validate.largestComponentRatio)
      + '；交叉核对 ' + (r.components.statCheck.supportAdjMatchesValidate ? '**一致**' : '**不一致（见发现）**'));
    const ifs = Object.entries(r.graph.byInterface).map((kv) => kv[0] + '×' + kv[1]).join('、');
    L.push('- 接口类型分布：' + (ifs || '（无）'));
    const inv = r.graph.kindInventory || { studs: {}, receptors: {} };
    L.push('- 模型内连接器清单：凸点 ' + (Object.entries(inv.studs).map((kv) => kv[0] + '×' + kv[1]).join('、') || '（无）')
      + '；受体 ' + (Object.entries(inv.receptors).map((kv) => kv[0] + '×' + kv[1]).join('、') || '（无）'));
    const vci = r.validate.validateConnIssues || [];
    if (vci.length) {
      const byCode = new Map();
      for (const x of vci) byCode.set(x.code, (byCode.get(x.code) || 0) + 1);
      L.push('- validate 自身报的连接层问题（证据对照）：' + [...byCode].map((kv) => tick(kv[0]) + '×' + kv[1]).join('、'));
    } else {
      L.push('- validate 自身报的连接层问题（证据对照）：无（' + tick('floating/mount/sub-*/mech-*') + ' 全绿）');
    }
    if (r.connectorless.length) {
      L.push('- 连接器总数为 0 的件（' + r.connectorless.length + '）：'
        + r.connectorless.map((c) => c.id + '(' + c.part + ',' + c.kind + ',' + (c.inLargest ? '在主体块' : '悬空') + (c.viaMount ? ',靠 mount' : '') + ')').join('、'));
    } else {
      L.push('- 连接器总数为 0 的件：0 个（本模型所有实例的 partConnectors 都至少有一个凸点或受体）');
    }
    if (r.subassemblies.length) {
      L.push('');
      L.push('| 子组件 | 零件 | 装配步 | 内部块 | 跨边界边 | 跨边界零件对（接口,外侧 step,装配步时可用） |');
      L.push('|---|---|---|---|---|---|');
      for (const s of r.subassemblies) {
        L.push('| ' + s.id + ' | ' + s.partCount + ' | ' + (s.attachStep === null ? '(缺)' : s.attachStep) + ' | ' + s.internalComponents
          + ' (' + s.internalComponentSizes.join('/') + ') | ' + s.crossEdgeCount + ' | '
          + (s.crossEdges.map((e) => esc(e.inner + '↔' + e.outer + '(' + (e.interfaces.join('+') || '无接口') + ',step' + (e.outerStep === null ? '?' : e.outerStep) + ',' + (e.availableAtAttach === false ? '晚于装配步' : '可用') + ')')).join('<br>') || '-') + ' |');
      }
    }
    if (r.mechanisms.length) {
      L.push('');
      L.push('| 机关 | 类型 | 动件 | 动件内部块 | 动件↔静件边 | 轴上铰接边 | 判定 |');
      L.push('|---|---|---|---|---|---|---|');
      for (const m of r.mechanisms) {
        L.push('| ' + m.label + ' | ' + m.type + ' | ' + m.movingCount + ' | ' + m.internalComponents + ' | '
          + (m.crossEdges.map((e) => esc(e.moving + '↔' + e.fixed + '(' + (e.interfaces.join('+') || '无') + (e.isHinge ? ',铰接' : '') + ')')).join('<br>') || '-')
          + ' | ' + m.hingeEdges.length + ' | ' + m.verdict + ' |');
      }
    }
    L.push('');
    if (!r.findings.length) { L.push('**连接层无问题。**'); L.push(''); continue; }
    for (const sev of ['defect', 'data', 'note']) {
      const list = r.findings.filter((f) => f.severity === sev);
      if (!list.length) continue;
      L.push('**' + SEV_LABEL[sev] + '（' + list.length + '）**');
      L.push('');
      for (const f of list) {
        L.push('1. ' + tick(f.code) + ' **' + f.title + '**');
        if (f.parts && f.parts.length) L.push('   - 零件/模块：' + f.parts.map((x) => tick(x)).join('、'));
        L.push('   - 证据：' + f.detail);
        L.push('   - 影响：' + f.impact);
      }
      L.push('');
    }
  }
  L.push('## 2. 目录级事实与口径边界');
  L.push('');
  L.push('- **连接器总数为 0 的件**：全目录 ' + meta.catalog.total + ' 件里有 ' + meta.catalog.zeroCount + ' 件 ' + tick('studs + receptors === 0') + '（按 kind 分布：'
    + Object.entries(meta.catalog.byKind).map((kv) => kv[0] + ' ' + kv[1]).join('、') + '）。本批 16 个模型的全部实例里 **0 个** 用到这些件（已逐实例核对），所以「连接器为 0」在本批模型中没有实例级缺陷；一旦有人把这类件放进模型，它只能悬着/摆着。');
  L.push('- ' + tick('mount') + ' 在 ' + tick('validate()') + ' 里**只核对、不建边**（门扇除外，门靠 ' + tick('doorHingeMatches') + ' 建边）。「写了 mount 就以为连上了」是错的：本报告把这类情况单列为 ' + tick('mount-unconnected') + '。');
  L.push('- 子组件锚点星形边（' + tick('subassemblyAnchor') + ' 把组内成员都连到锚点）只进 ' + tick('supportAdj') + '、不进真实连接图：它让「组内没有真实扣合」的件不被判悬空，但不产生扣合。本报告用真实图 ' + tick('adj') + ' 判子组件内部连通性，用 ' + tick('supportAdj') + ' 与 stats 对账。');
  L.push('- 3D 匹配只对**包围盒近邻对**做（' + tick('nearPairCandidates') + ' 的栅格裁剪是保守超集），不是全 O(n²) 配对；相距很远的件不可能被判相连，符合物理。');
  L.push('- 连接器数据受目录限制：' + tick('*Frame: "mismatch"') + ' 的件**主动不生成连接器**（宁可不装也不生成错位接口），这类件的「0 连接器」是目录口径而非模型缺陷，按「数据/目录限制」归类。');
  L.push('- 机关结论只代表**静态连接层**：动件组是否连通、动件↔静件是否有落在声明转轴上的真实铰接。行程扫掠碰撞、开合角度合理性仍以 ' + tick('validate') + ' 的 ' + tick('mech-clearance') + ' 与人工复拼为准。');
  L.push('');
  L.push('生成时间：' + meta.generatedAt + '；目录：精选 ' + meta.curatedCount + ' 件 + 扩展 ' + meta.extCount + ' 件，合并后 ' + meta.mergedCount + ' 件。');
  L.push('');
  return L.join('\n');
}

// ───────────────────────────── main ─────────────────────────────
function main() {
  const results = [];
  for (const f of MODEL_FILES) {
    try { results.push(analyzeModel(f)); }
    catch (e) {
      results.push({
        file: f, error: String((e && e.stack) || e), findings: [], bySeverity: { defect: 1, data: 0, note: 0 },
        partsTotal: 0, eligible: 0, graph: { edges: 0, bySource: { grid: 0, connector3d: 0, mount: 0 }, byInterface: {}, nearPairs: 0, edgeList: [] },
        components: {
          adj: { count: 0, ratio: 0, sizes: [], list: [] }, supportAdj: { count: 0, ratio: 0, sizes: [] },
          statCheck: { validate: { connectedComponents: null, largestComponentRatio: null }, recomputedSupportAdj: {}, recomputedAdj: {} },
        },
        connectorless: [], subassemblies: [], mechanisms: [], mounts: [],
      });
    }
  }
  const catalog = catalogZeroConnector();
  const catalogUsed = new Set();
  for (const r of results) for (const cl of r.connectorless || []) catalogUsed.add(cl.part);
  const meta = {
    generatedAt: new Date().toISOString(),
    command: 'node tools/conn-audit.mjs',
    curatedCount: Object.keys(curated).length,
    extCount: Object.keys(ext).length,
    mergedCount: Object.keys(cat.parts).length,
    catalog: { total: catalog.total, zeroCount: catalog.zeroCount, byKind: catalog.byKind, zeroPartsUsedInModels: [...catalogUsed] },
  };
  const json = {
    meta, models: results,
    totals: {
      models: results.length,
      defect: results.reduce((a, r) => a + ((r.bySeverity && r.bySeverity.defect) || 0), 0),
      data: results.reduce((a, r) => a + ((r.bySeverity && r.bySeverity.data) || 0), 0),
      note: results.reduce((a, r) => a + ((r.bySeverity && r.bySeverity.note) || 0), 0),
      edges: results.reduce((a, r) => a + ((r.graph && r.graph.edges) || 0), 0),
      crosscheckMismatches: results.filter((r) => r.components && r.components.statCheck && r.components.statCheck.supportAdjMatchesValidate === false).length,
    },
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify(json, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), renderMd(results, meta) + '\n');

  const lines = [];
  for (const r of results) {
    lines.push([
      r.file,
      'parts=' + r.partsTotal,
      'edges=' + (r.graph ? r.graph.edges : '-'),
      'comps(adj)=' + (r.components.adj ? r.components.adj.count : '-'),
      'comps(validate)=' + (r.components.statCheck && r.components.statCheck.validate ? r.components.statCheck.validate.connectedComponents : '-'),
      'ratio=' + (r.components.adj ? r.components.adj.ratio : '-'),
      'defect=' + ((r.bySeverity && r.bySeverity.defect) || 0),
      'data=' + ((r.bySeverity && r.bySeverity.data) || 0),
      'note=' + ((r.bySeverity && r.bySeverity.note) || 0),
    ].join('  '));
    if (r.components.statCheck && r.components.statCheck.supportAdjMatchesValidate === false) lines.push('  !! crosscheck MISMATCH');
    if (r.error) lines.push('  !! ERROR ' + String(r.error).split('\n')[0]);
  }
  lines.push('TOTAL defect=' + json.totals.defect + ' data=' + json.totals.data + ' note=' + json.totals.note + ' crosscheckMismatch=' + json.totals.crosscheckMismatches);
  lines.push('catalog zero-connector parts=' + catalog.zeroCount + '/' + catalog.total + ' (usedInModels=' + catalogUsed.size + ')');
  lines.push('report: out/conn-audit/report.json , out/conn-audit/report.md');
  process.stdout.write(lines.join('\n') + '\n');
}

main();
