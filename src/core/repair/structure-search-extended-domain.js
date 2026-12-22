/**
 * Phase 46 A: evidence-driven automatic design-domain selection for the
 * extended structure search (`solveStructure(..., { extended: true })`).
 *
 * The legacy solver uses a fixed 24-member common brick/plate family. The
 * extended solver selects a bounded, deterministic set of catalogue designs
 * from the merged catalogue using real evidence instead of a hard-coded family:
 *
 *   1. rigid supported geometry + a real connector interface   (necessary),
 *   2. footprint that fits the locally available free region   (necessary),
 *   3. evidence ranking: repeated / present model designs, local footprints and
 *      kinds, removed-region footprints, anchor/free-region footprints
 *      (photo-missing regions enter only through the validated hints).
 *
 * Nothing here reads pixels, frames, paths or hidden truth. Every dropped
 * catalogue part is counted in exactly one omission bucket so the disclosure is
 * exact and the automatic domain is never claimed to be the whole catalogue.
 *
 * Pure, synchronous, deterministic, read-only. Per-def descriptors are memoized
 * by definition object identity (catalogue definitions are treated immutable).
 */
import { partConnectors } from '../connectors/matching.js';
import { hypothesisGeometrySupported } from './part-hypotheses-candidates.js';
import { byString, getDef, isCenterTubeReceptor, isObj } from './group-geometry.js';
import {
  AUTO_PART_FAMILY,
  STRUCTURE_SEARCH_LIMITS,
  resolveStructureDomain,
} from './structure-search-candidates.js';

export const EXTENDED_SEARCH_LIMITS = Object.freeze({
  ...STRUCTURE_SEARCH_LIMITS,
  maxAutoPartNumbers: 48,
  maxPerFootprintBucket: 4,
  maxAutoArea: 128,
  maxAutoDim: 16,
  maxAutoHeight: 12,
  // ordered (designA, designB) companion pairs kept per rebuild group (mode
  // chain and sibling each use this pair set). Small explicit domains stay
  // below this limit and are enumerated completely (no fake truncation).
  maxPairCombos: 256,
  // extra trial-allocation quota floors (fractions rotate across these modes)
  maxDesignsPerBucket: 4,
  // probe cap factor over maxCandidates (bounded; disclosed as budget.probeLimit)
  probeFactor: 24,
});

/** Kinds that can participate in a bounded structural add/rebuild. */
const EXTENDED_KINDS = new Set([
  'brick', 'plate', 'tile', 'round', 'jumper', 'slope', 'cheese', 'cslope',
  'islope', 'ridge', 'wedge', 'corner', 'arch', 'cone', 'dome', 'dish',
  'panel', 'snot', 'bracket',
]);

const PROBE = Object.freeze({ id: '_probe', part: '_probe', at: [0, 0, 0], rot: 0, up: '+y', snot: 0, color: 1, step: 1 });
const fmt = (v) => String(Math.round(Number(v) * 100) / 100);

const DESC_CACHE = new WeakMap();

function footprintOf(def) {
  const size = Array.isArray(def?.size) ? def.size : null;
  if (!size || size.length !== 2) return null;
  const [a, b] = size;
  if (![a, b].every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)) return null;
  const w = Math.min(a, b);
  const d = Math.max(a, b);
  return { w, d, area: w * d, key: `${fmt(w)}x${fmt(d)}` };
}

/**
 * Immutable, model-independent description of one catalogue definition:
 * supported rigid geometry, footprint, height, kind, curated flag and the set
 * of real receptor interface kinds (center-tube sockets excluded, exactly like
 * the pose enumerator).
 */
export function describeCatalogDef(def) {
  if (!isObj(def)) return null;
  const cached = DESC_CACHE.get(def);
  if (cached !== undefined) return cached;
  let supported = false;
  let conn = null;
  let reason = null;
  try {
    supported = hypothesisGeometrySupported(PROBE, def);
  } catch {
    supported = false;
    reason = 'probe-threw';
  }
  if (supported) {
    try {
      conn = partConnectors(PROBE, def);
    } catch {
      supported = false;
      reason = 'connector-threw';
    }
  }
  if (supported && (!conn || !Array.isArray(conn.studs) || !Array.isArray(conn.receptors))) {
    supported = false;
    reason = 'connector-invalid';
  }
  const interfaceKinds = new Set();
  const interfaceRoles = new Set();
  let topStuds = 0;
  if (supported) {
    for (const rec of conn.receptors) {
      if (!isObj(rec) || isCenterTubeReceptor(rec)) continue;
      if (typeof rec.kind !== 'string') continue;
      interfaceKinds.add(rec.kind);
      if (typeof rec.role === 'string' && rec.role) interfaceRoles.add(`${rec.kind}:${rec.role}`);
    }
    for (const st of conn.studs) {
      if (isObj(st) && st.kind === 'top') topStuds += 1;
    }
  }
  const fp = footprintOf(def);
  const desc = Object.freeze({
    supported,
    reason: reason || (supported ? null : 'unsupported-geometry'),
    kind: typeof def.kind === 'string' && def.kind ? def.kind : 'other',
    h: typeof def.h === 'number' && Number.isFinite(def.h) && def.h > 0 ? def.h : null,
    footprint: fp ? Object.freeze(fp) : null,
    curated: def.auto !== true,
    interfaceKinds: Object.freeze([...interfaceKinds].sort(byString)),
    interfaceRoles: Object.freeze([...interfaceRoles].sort(byString)),
    topStuds,
  });
  DESC_CACHE.set(def, desc);
  return desc;
}

/**
 * Is the design's real receptor interface compatible with at least one anchor
 * site stud kind present in the baseline? (A necessary condition only; the
 * exact rotation/pose is still decided by real `snapPart` + strict evaluation.)
 */
export function receptorCompatibleWithStuds(desc, studSamples) {
  if (!desc || !Array.isArray(desc.interfaceKinds) || !desc.interfaceKinds.length) return false;
  const kinds = new Set(desc.interfaceKinds);
  const roles = new Set(desc.interfaceRoles);
  const has = (k) => kinds.has(k);
  for (const sample of Array.isArray(studSamples) ? studSamples : []) {
    if (!isObj(sample) || typeof sample.kind !== 'string') continue;
    if ((sample.kind === 'top' || sample.kind === 'side') && has('antistud')) return true;
    if (sample.kind === 'ball' && has('socket')) return true;
    if (sample.kind === 'bar' && has('clip')) return true;
    if (sample.kind === 'pin' && (has('hole') || has('axle'))) return true;
    if (sample.kind === 'minifig') {
      if (sample.role === 'peg' && roles.has('minifig:socket')) return true;
      if (sample.role === 'socket' && (roles.has('minifig:peg') || has('antistud') || has('minifig'))) return true;
    }
    if (sample.kind === 'top' && roles.has('minifig:socket')) return true;
    if (sample.kind === 'antistud' && has('top')) return true;
  }
  return false;
}

/* ───────────────────────── local free-region / model evidence ───────────────────────── */

const cellKey = (x, z) => `${x.toFixed(2)},${z.toFixed(2)}`;

function studGridOfParent(conn, occupied, removedSet, focusY = null) {
  const studs = Array.isArray(conn?.studs) ? conn.studs : [];
  const occ = occupied instanceof Map ? occupied : new Map();
  const xs = [];
  const zs = [];
  const freeStuds = [];
  for (const st of studs) {
    if (!isObj(st) || !Array.isArray(st.pos)) continue;
    // same-height studs only: avoids mixing top and side stud rows into one grid
    if (Number.isFinite(focusY) && Math.abs(Number(st.pos[1]) - focusY) > 1e-6) continue;
    const owner = occ.get(st.index);
    if (owner && !(removedSet && removedSet.has(owner))) continue;
    freeStuds.push(st);
    const x = Number(st.pos[0]);
    const z = Number(st.pos[2]);
    if (!xs.some((v) => Math.abs(v - x) < 1e-6)) xs.push(x);
    if (!zs.some((v) => Math.abs(v - z) < 1e-6)) zs.push(z);
  }
  xs.sort((a, b) => a - b);
  zs.sort((a, b) => a - b);
  const grid = Array.from({ length: xs.length }, () => Array(zs.length).fill(false));
  for (const st of freeStuds) {
    const ix = xs.findIndex((v) => Math.abs(v - st.pos[0]) < 1e-6);
    const iz = zs.findIndex((v) => Math.abs(v - st.pos[2]) < 1e-6);
    if (ix >= 0 && iz >= 0) grid[ix][iz] = true;
  }
  return { xs, zs, grid, studs };
}

/** Largest all-free axis-aligned stud rectangle containing the focus stud. */
function maximalFreeRect(info, focusStudIndex) {
  const { xs, zs, grid, studs } = info;
  const focus = studs.find((s) => s.index === focusStudIndex);
  if (!focus) return null;
  const fx = xs.findIndex((v) => Math.abs(v - focus.pos[0]) < 1e-6);
  const fz = zs.findIndex((v) => Math.abs(v - focus.pos[2]) < 1e-6);
  if (fx < 0 || fz < 0 || !grid[fx][fz]) return null;
  let best = null;
  for (let x0 = 0; x0 <= fx; x0 += 1) {
    for (let x1 = fx; x1 < xs.length; x1 += 1) {
      for (let z0 = 0; z0 <= fz; z0 += 1) {
        for (let z1 = fz; z1 < zs.length; z1 += 1) {
          let ok = true;
          for (let x = x0; x <= x1 && ok; x += 1) {
            for (let z = z0; z <= z1; z += 1) {
              if (!grid[x][z]) { ok = false; break; }
            }
          }
          if (!ok) continue;
          const w = x1 - x0 + 1;
          const d = z1 - z0 + 1;
          const area = w * d;
          const lo = Math.min(w, d);
          const hi = Math.max(w, d);
          if (!best || area > best.area
            || (area === best.area && (lo > best.lo || (lo === best.lo && hi > best.hi)))) {
            best = { w: lo, d: hi, lo, hi, area, key: `${fmt(lo)}x${fmt(hi)}` };
          }
        }
      }
    }
  }
  return best;
}

const pushUnique = (list, key, row) => {
  if (!list.some((r) => r.key === key)) list.push({ key, ...row });
};

/**
 * Build the bounded local-geometry evidence the automatic design selection
 * ranks against. Only baseline model geometry and validated hint entries
 * (anchors = photo-missing region, groups/removeIds = suspect region) are read.
 */
export function buildExtendedLocalEvidence({ model, catalog, hints, baselineStructure }) {
  const graph = baselineStructure.graph;
  const byId = new Map();
  for (const p of model.parts) {
    if (isObj(p) && typeof p.id === 'string' && !byId.has(p.id)) byId.set(p.id, p);
  }
  const modelFootprints = new Map();
  const modelKinds = new Map();
  const modelPartCounts = new Map();
  let maxModelH = 1;
  for (const p of model.parts) {
    if (!isObj(p)) continue;
    const def = getDef(catalog, p.part);
    if (!def) continue;
    const desc = describeCatalogDef(def);
    const fp = desc?.footprint || footprintOf(def);
    const kind = desc?.kind || (typeof def.kind === 'string' ? def.kind : 'other');
    modelPartCounts.set(p.part, (modelPartCounts.get(p.part) || 0) + 1);
    modelKinds.set(kind, (modelKinds.get(kind) || 0) + 1);
    if (typeof def.h === 'number' && def.h > maxModelH) maxModelH = def.h;
    if (fp) {
      const row = modelFootprints.get(fp.key) || { key: fp.key, count: 0, kinds: new Map(), w: fp.w, d: fp.d, area: fp.area };
      row.count += 1;
      row.kinds.set(kind, (row.kinds.get(kind) || 0) + 1);
      modelFootprints.set(fp.key, row);
    }
  }

  const removedPartNumbers = new Set();
  const removedFootprints = new Map();
  const regionMap = new Map();
  const studSamples = [];
  const seenStudKeys = new Set();
  const addStudSample = (st) => {
    if (!isObj(st) || typeof st.kind !== 'string') return;
    const key = `${st.kind}:${st.role || ''}`;
    if (seenStudKeys.has(key)) return;
    seenStudKeys.add(key);
    studSamples.push({ kind: st.kind, role: st.role || null });
  };
  const addRegion = (row) => {
    if (!row) return;
    const prev = regionMap.get(row.key);
    if (!prev) regionMap.set(row.key, { ...row });
    else {
      prev.count += 1;
      prev.area = Math.max(prev.area, row.area);
      prev.w = Math.max(prev.w, row.w);
      prev.d = Math.max(prev.d, row.d);
    }
  };

  // (a) photo-missing anchors: maximal free rectangle on the anchor parent
  for (const anchor of Array.isArray(hints?.anchors) ? hints.anchors : []) {
    if (!byId.has(anchor.parentId)) continue;
    const conn = graph.connOf(anchor.parentId);
    if (!conn) continue;
    const stud = conn.studs?.[anchor.stud];
    if (!stud) continue;
    addStudSample(stud);
    const occ = baselineStructure.occupiedStuds.get(anchor.parentId) || new Map();
    const info = studGridOfParent(conn, occ, null, Number(stud.pos[1]));
    const rect = maximalFreeRect(info, anchor.stud);
    if (rect) addRegion({ ...rect, support: anchor.support });
  }

  // (b) rebuild groups: removed-region extent + freed/adjacent free rectangles
  const groups = Array.isArray(hints?.groups) ? hints.groups : [];
  for (const group of groups) {
    const removedSet = new Set(group);
    let unionBox = null;
    let sumArea = 0;
    for (const rid of group) {
      const p = byId.get(rid);
      const def = p ? getDef(catalog, p.part) : null;
      if (!p || !def) continue;
      const desc = describeCatalogDef(def);
      const fp = desc?.footprint || footprintOf(def);
      removedPartNumbers.add(p.part);
      if (fp) {
        sumArea += fp.area;
        const row = removedFootprints.get(fp.key) || { key: fp.key, count: 0, w: fp.w, d: fp.d, area: fp.area, kinds: new Map() };
        row.count += 1;
        const kind = desc?.kind || (def.kind || 'other');
        row.kinds.set(kind, (row.kinds.get(kind) || 0) + 1);
        removedFootprints.set(fp.key, row);
      }
      const boxes = graph.boxOf(rid);
      if (Array.isArray(boxes) && boxes.length) {
        for (const b of boxes) {
          if (!isObj(b) || ![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) continue;
          if (!unionBox) unionBox = { x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, z0: b.z0, z1: b.z1 };
          else {
            unionBox.x0 = Math.min(unionBox.x0, b.x0); unionBox.x1 = Math.max(unionBox.x1, b.x1);
            unionBox.y0 = Math.min(unionBox.y0, b.y0); unionBox.y1 = Math.max(unionBox.y1, b.y1);
            unionBox.z0 = Math.min(unionBox.z0, b.z0); unionBox.z1 = Math.max(unionBox.z1, b.z1);
          }
        }
      }
    }
    if (unionBox) {
      const w = Math.max(1, Math.round(unionBox.x1 - unionBox.x0));
      const d = Math.max(1, Math.round(unionBox.z1 - unionBox.z0));
      const lo = Math.min(w, d);
      const hi = Math.max(w, d);
      addRegion({ key: `${fmt(lo)}x${fmt(hi)}`, w: lo, d: hi, lo, hi, area: lo * hi, support: 1, removed: true });
    } else if (sumArea > 0) {
      const lo = Math.min(...[...removedFootprints.values()].map((r) => r.w));
      const hi = Math.max(...[...removedFootprints.values()].map((r) => r.d));
      addRegion({ key: `${fmt(lo)}x${fmt(hi)}`, w: lo, d: hi, lo, hi, area: Math.max(1, sumArea), support: 1, removed: true });
    }
    for (const pid of baselineStructure.ids) {
      if (removedSet.has(pid)) continue;
      const occ = baselineStructure.occupiedStuds.get(pid);
      if (!occ || !occ.size) continue;
      const conn = graph.connOf(pid);
      if (!conn) continue;
      for (const [studIndex, owner] of occ.entries()) {
        if (!removedSet.has(owner)) continue;
        const st = conn.studs?.[studIndex];
        if (st) addStudSample(st);
        const info = studGridOfParent(conn, occ, removedSet, st && Array.isArray(st.pos) ? Number(st.pos[1]) : null);
        const rect = maximalFreeRect(info, studIndex);
        if (rect) addRegion({ ...rect, support: 1 });
      }
    }
  }

  // (c) pure suspected-removal ids (no groups) still describe a removed region
  for (const rid of Array.isArray(hints?.removeIds) ? hints.removeIds : []) {
    const p = byId.get(rid);
    const def = p ? getDef(catalog, p.part) : null;
    if (!p || !def) continue;
    const desc = describeCatalogDef(def);
    const fp = desc?.footprint || footprintOf(def);
    removedPartNumbers.add(p.part);
    if (fp) {
      const row = removedFootprints.get(fp.key) || { key: fp.key, count: 0, w: fp.w, d: fp.d, area: fp.area, kinds: new Map() };
      row.count += 1;
      removedFootprints.set(fp.key, row);
      addRegion({ key: fp.key, w: fp.w, d: fp.d, lo: fp.w, hi: fp.d, area: fp.area, support: 1, removed: true });
    }
  }

  // (d) rebuild sites can also be free neighbours of group anchors
  for (const anchor of Array.isArray(hints?.anchors) ? hints.anchors : []) {
    if (!byId.has(anchor.parentId)) continue;
    const conn = graph.connOf(anchor.parentId);
    const st = conn?.studs?.[anchor.stud];
    if (st) addStudSample(st);
  }

  const regions = [...regionMap.values()].sort((a, b) => b.area - a.area
    || b.d - a.d || b.w - a.w || byString(a.key, b.key));
  const maxRegionArea = regions.length ? regions[0].area : 0;
  const maxRegionDim = regions.length ? Math.max(...regions.map((r) => r.d)) : 0;
  let maxModelFootprintArea = 0;
  let maxModelFootprintDim = 0;
  for (const row of modelFootprints.values()) {
    if (row.area > maxModelFootprintArea) maxModelFootprintArea = row.area;
    if (row.d > maxModelFootprintDim) maxModelFootprintDim = row.d;
  }
  return {
    modelFootprints,
    modelKinds,
    modelPartCounts,
    removedPartNumbers,
    removedFootprints,
    regions,
    maxRegionArea,
    maxRegionDim,
    maxModelFootprintArea,
    maxModelFootprintDim,
    maxModelH,
    studSamples,
    repeatedPartCount: [...modelPartCounts.values()].filter((n) => n >= 2).length,
  };
}

/* ───────────────────────── automatic design selection ───────────────────────── */

function autoSelectionLimits(rawLimits) {
  const limits = { ...EXTENDED_SEARCH_LIMITS, ...(isObj(rawLimits) ? rawLimits : {}) };
  return limits;
}

/**
 * Score one interface-compatible, size-fitting design against local evidence.
 * Larger is better; ties are broken deterministically by curator canonicality
 * then part number.
 */
export function scoreDesign({ pno, desc, evidence, family }) {
  const fp = desc.footprint;
  let score = 0;
  const partCount = evidence.modelPartCounts.get(pno) || 0;
  if (partCount > 0) score += 5 + Math.min(3, partCount - 1); // repeated / present design
  if (evidence.removedPartNumbers.has(pno)) score += 2;
  const fpModel = evidence.modelFootprints.get(fp.key);
  if (fpModel) score += 3 + Math.min(2, fpModel.count - 1);
  if (evidence.removedFootprints.has(fp.key)) score += 4;
  const kindCount = evidence.modelKinds.get(desc.kind) || 0;
  if (kindCount > 0) score += 2 + Math.min(2, kindCount - 1);
  else if (fpModel && fpModel.kinds.has(desc.kind)) score += 2;
  if (desc.kind === 'brick' || desc.kind === 'plate') score += 1;
  else if (desc.kind === 'tile' && (evidence.modelKinds.has('plate') || evidence.modelKinds.has('tile'))) score += 0.75;
  if (desc.curated) score += 1.5;
  if (family && family.has(pno)) score += 0.75;
  // compact fills are common structural building blocks in every local gap
  if (fp.area <= 4) score += 1.5;
  else if (fp.area <= 8) score += 0.75;

  // local free-region fit: exact footprint match, or large share of the region
  const exactRegion = evidence.regions.find((r) => r.key === fp.key);
  if (exactRegion) score += 4;
  else {
    let bestRatio = 0;
    let flush = false;
    for (const r of evidence.regions) {
      if (fp.w <= r.w && fp.d <= r.d && r.area > 0) {
        bestRatio = Math.max(bestRatio, fp.area / r.area);
        if ((fp.w === r.w) || (fp.d === r.d)) flush = true;
      } else if (fp.w <= r.d && fp.d <= r.d && r.area > 0) {
        bestRatio = Math.max(bestRatio, Math.min(1, fp.area / r.area));
        if ((fp.w === r.d) || (fp.d === r.d)) flush = true;
      }
    }
    if (flush) score += 1.5;
    if (bestRatio >= 0.5) score += 2;
    else if (bestRatio >= 0.25) score += 1;
  }
  return score;
}

/**
 * Resolve the added-part design domain for the extended solver.
 *
 * - explicit `partNumbers` keeps the exact legacy hard boundary semantics;
 * - omitted `partNumbers` selects a bounded, evidence-ranked, size/shape
 *   representative design set from the merged supported catalogue and discloses
 *   exact omission buckets. It is never claimed as the whole catalogue.
 */
export function resolveExtendedDomain({
  model, catalog, hints, baselineStructure, kinds, domainUsed, partNumbers, limits: rawLimits,
}) {
  const limits = autoSelectionLimits(rawLimits);
  const errors = [];
  const diagnostics = [];

  if (partNumbers !== undefined) {
    const legacy = resolveStructureDomain(catalog, partNumbers, {
      ...STRUCTURE_SEARCH_LIMITS,
      maxExplicitPartNumbers: limits.maxExplicitPartNumbers,
    });
    if (!legacy.ok) return { ok: false, errors: legacy.errors, diagnostics: legacy.diagnostics, domain: null, selection: null };
    diagnostics.push(...legacy.diagnostics);
    return {
      ok: true,
      errors,
      diagnostics,
      domain: legacy.domain,
      selection: { source: 'explicit', explicit: true },
    };
  }

  const catalogPartCount = isObj(catalog?.parts) ? Object.keys(catalog.parts).length : 0;
  // unused design domain: keep the exact omission semantics of the legacy
  // "unused" disclosure (no positive omission counters, no fake truncation).
  if (!domainUsed) {
    return {
      ok: true,
      errors,
      diagnostics,
      domain: {
        source: 'auto',
        family: 'catalogue-evidence-selected',
        partNumbers: [],
        count: 0,
        catalogPartCount,
        supportedGeometryCount: 0,
        interfaceCompatibleCount: 0,
        sizeFitCount: 0,
        omittedByScope: 0,
        omittedByCap: 0,
        omittedByUnsupported: 0,
        omittedBySize: 0,
        omittedByInterface: 0,
        omittedByRank: 0,
        exhaustive: false,
        used: false,
      },
      selection: { source: 'auto', skipped: true, reason: 'domain-unused', catalogPartCount },
    };
  }

  const evidence = buildExtendedLocalEvidence({ model, catalog, hints, baselineStructure });
  const limitsEff = limits;
  const maxArea = Math.min(
    limitsEff.maxAutoArea,
    Math.max(1, evidence.maxRegionArea || evidence.maxModelFootprintArea || 4),
  );
  const maxDim = Math.min(
    limitsEff.maxAutoDim,
    Math.max(1, evidence.maxRegionDim || evidence.maxModelFootprintDim || 2),
  );
  const maxH = Math.min(limitsEff.maxAutoHeight, Math.max(3, Math.ceil(evidence.maxModelH || 1)));
  const family = new Set(AUTO_PART_FAMILY);

  const allIds = Object.keys(catalog.parts).sort(byString);
  let supportedCount = 0;
  let sizeFitCount = 0;
  let interfaceCount = 0;
  let unsupportedCount = 0;
  let sizeRejected = 0;
  let interfaceRejected = 0;
  const scored = [];
  for (const pno of allIds) {
    const def = catalog.parts[pno];
    const desc = describeCatalogDef(def);
    if (!desc || !desc.supported) { unsupportedCount += 1; continue; }
    supportedCount += 1;
    const fp = desc.footprint;
    if (!fp || !desc.h || !EXTENDED_KINDS.has(desc.kind)
      || fp.w > maxDim || fp.d > maxDim || fp.area > maxArea || desc.h > maxH) {
      sizeRejected += 1;
      continue;
    }
    sizeFitCount += 1;
    if (!receptorCompatibleWithStuds(desc, evidence.studSamples)) {
      interfaceRejected += 1;
      continue;
    }
    interfaceCount += 1;
    const score = scoreDesign({ pno, desc, evidence, family });
    scored.push({ pno, desc, fp, score });
  }

  // evidence buckets: one per kind × canonical footprint, round-robin selected
  const buckets = new Map();
  for (const row of scored) {
    const key = `${row.desc.kind}:${row.fp.key}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  const perBucket = Math.max(1, limitsEff.maxPerFootprintBucket);
  for (const list of buckets.values()) {
    list.sort((a, b) => b.score - a.score
      || (b.desc.curated ? 1 : 0) - (a.desc.curated ? 1 : 0)
      || byString(a.pno, b.pno));
  }
  const scoredBuckets = [...buckets.entries()].map(([key, list]) => ({
    key,
    list,
    best: list[0].score,
    bestPno: list[0].pno,
    area: list[0].fp.area,
    cursor: 0,
    taken: 0,
  })).sort((a, b) => b.best - a.best || byString(a.bestPno, b.bestPno) || byString(a.key, b.key));
  // Representative size classes: round-robin across footprint area classes so
  // compact common fills and larger local-gap designs both reach the bounded
  // slot budget instead of one size class consuming every slot.
  const sizeClassOf = (area) => (area <= 2 ? 0 : area <= 4 ? 1 : area <= 8 ? 2 : area <= 16 ? 3 : 4);
  const classLists = [[], [], [], [], []];
  for (const bucket of scoredBuckets) classLists[sizeClassOf(bucket.area)].push(bucket);
  const classOrder = [0, 1, 2, 3, 4].filter((i) => classLists[i].length)
    .sort((a, b) => classLists[b][0].best - classLists[a][0].best || a - b);
  const bucketOrder = [];
  for (let round = 0; ; round += 1) {
    let any = false;
    for (const cls of classOrder) {
      if (round < classLists[cls].length) {
        bucketOrder.push(classLists[cls][round]);
        any = true;
      }
    }
    if (!any) break;
  }

  const maxAuto = Math.max(1, Math.min(limitsEff.maxAutoPartNumbers, interfaceCount));
  const selected = [];
  let progressed = true;
  while (selected.length < maxAuto && progressed) {
    progressed = false;
    for (const bucket of bucketOrder) {
      if (selected.length >= maxAuto) break;
      if (bucket.taken >= perBucket) continue;
      if (bucket.cursor >= bucket.list.length) continue;
      selected.push(bucket.list[bucket.cursor]);
      bucket.cursor += 1;
      bucket.taken += 1;
      progressed = true;
    }
  }
  const selectedNos = selected.map((row) => row.pno);
  const omittedByRank = interfaceCount - selectedNos.length;
  const omittedByScope = catalogPartCount - selectedNos.length;
  const domain = {
    source: 'auto',
    family: 'catalogue-evidence-selected',
    partNumbers: selectedNos,
    count: selectedNos.length,
    catalogPartCount,
    supportedGeometryCount: supportedCount,
    interfaceCompatibleCount: interfaceCount,
    sizeFitCount,
    omittedByScope,
    omittedByCap: 0,
    omittedByUnsupported: unsupportedCount,
    omittedBySize: sizeRejected,
    omittedByInterface: interfaceRejected,
    omittedByRank,
    exhaustive: false,
    used: true,
  };
  if (omittedByScope > 0) {
    diagnostics.push({
      code: 'auto-domain-bounded',
      msg: `自动件号域按证据从合并目录有界筛选（${selectedNos.length} 个件号；支持几何 ${supportedCount}、尺寸拟合 ${sizeFitCount}、接口相容 ${interfaceCount}，其余 ${omittedByScope} 个未纳入），不声称全目录`,
      omitted: omittedByScope,
    });
  }
  const selection = {
    source: 'auto',
    explicit: false,
    skipped: false,
    maxAutoPartNumbers: maxAuto,
    perFootprintBucket: perBucket,
    buckets: bucketOrder.length,
    bucketsUsed: bucketOrder.filter((b) => b.taken > 0).length,
    outsideLegacyFamily: selectedNos.filter((p) => !family.has(p)).length,
    inLegacyFamily: selectedNos.filter((p) => family.has(p)).length,
    repeatedPartCount: evidence.repeatedPartCount,
    modelFootprintCount: evidence.modelFootprints.size,
    removedFootprintCount: evidence.removedFootprints.size,
    regionHintCount: evidence.regions.length,
    maxRegionArea: maxArea,
    maxRegionDim: maxDim,
    maxHeight: maxH,
    regionKeys: evidence.regions.slice(0, 8).map((r) => r.key),
    anchorStudKinds: evidence.studSamples.map((s) => s.kind),
  };
  return { ok: true, errors, diagnostics, domain, selection, evidence };
}
