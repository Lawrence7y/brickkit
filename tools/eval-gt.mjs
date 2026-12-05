#!/usr/bin/env node
/**
 * 逐件真值评测器（S12 / S13 / W5.1）：
 *   1) 零件身份（Part+Color 多重集 Precision / Recall / F1 及忽略颜色版本）
 *   2) 统一全局刚体/声明对称变换后的逐件位姿准确率（严禁逐件独立对齐作弊）
 *   3) 扣合与转动连接图 Precision / Recall / F1
 *   4) 证据覆盖率（confirmed / inferred / uncertain 及照片证据有效性）
 *   支持等价内部装配组声明（--equiv <equiv.json>，仅在预先登记区域内生效）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mergeCatalogParts, partBoxes, partConnectors, partsConnected, PLATE, rotXZ,
} from '../src/core/core.js';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS_YAW = { '+z': 0, '+x': 90, '-z': 180, '-x': 270 };
const YAW_DIRS = { 0: '+z', 90: '+x', 180: '-z', 270: '+x' };

function normRot(r) {
  const n = Number(r) || 0;
  return ((Math.round(n / 90) * 90) % 360 + 360) % 360;
}

function rotateUp(up, yaw, mirrorX = false, mirrorZ = false) {
  let u = up || '+y';
  if (mirrorX && (u === '+x' || u === '-x')) u = u === '+x' ? '-x' : '+x';
  if (mirrorZ && (u === '+z' || u === '-z')) u = u === '+z' ? '-z' : '+z';
  if (u === '+y' || u === '-y') return u;
  const idx = { '+z': 0, '+x': 1, '-z': 2, '-x': 3 }[u];
  if (idx === undefined) return u;
  const steps = normRot(yaw) / 90;
  return ['+z', '+x', '-z', '-x'][(idx + steps) % 4];
}

function multisetPRF(predKeys, gtKeys) {
  const pMap = new Map();
  const gMap = new Map();
  for (const k of predKeys) pMap.set(k, (pMap.get(k) || 0) + 1);
  for (const k of gtKeys) gMap.set(k, (gMap.get(k) || 0) + 1);
  let tp = 0;
  const allKeys = new Set([...pMap.keys(), ...gMap.keys()]);
  const deficits = [];
  const excesses = [];
  for (const k of allKeys) {
    const pc = pMap.get(k) || 0;
    const gc = gMap.get(k) || 0;
    tp += Math.min(pc, gc);
    if (gc > pc) deficits.push({ key: k, missing: gc - pc });
    if (pc > gc) excesses.push({ key: k, excess: pc - gc });
  }
  const precision = predKeys.length ? tp / predKeys.length : (gtKeys.length ? 0 : 1);
  const recall = gtKeys.length ? tp / gtKeys.length : (predKeys.length ? 0 : 1);
  const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    predCount: predKeys.length,
    gtCount: gtKeys.length,
    tp,
    fp: Math.max(0, predKeys.length - tp),
    fn: Math.max(0, gtKeys.length - tp),
    precision: +precision.toFixed(4),
    recall: +recall.toFixed(4),
    f1: +f1.toFixed(4),
    deficits: deficits.slice(0, 20),
    excesses: excesses.slice(0, 20),
  };
}

function edgePRF(predEdges, gtEdges) {
  let tp = 0;
  for (const e of predEdges) if (gtEdges.has(e)) tp++;
  const fp = Math.max(0, predEdges.size - tp);
  const fn = Math.max(0, gtEdges.size - tp);
  const precision = predEdges.size ? tp / predEdges.size : (gtEdges.size ? 0 : 1);
  const recall = gtEdges.size ? tp / gtEdges.size : (predEdges.size ? 0 : 1);
  const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    predEdges: predEdges.size,
    gtEdges: gtEdges.size,
    tp,
    fp,
    fn,
    precision: +precision.toFixed(4),
    recall: +recall.toFixed(4),
    f1: +f1.toFixed(4),
  };
}

function partCentroid(p, cat) {
  const def = cat.parts?.[p.part];
  if (!def) {
    const at = p.at || [0, 0, 0];
    return [at[0] + 0.5, at[1] * PLATE + 1.5 * PLATE, at[2] + 0.5];
  }
  let boxes = null;
  try { boxes = partBoxes(p, def); } catch { boxes = null; }
  if (!boxes || !boxes.length) {
    const [sx, sz] = def.size || [1, 1];
    const [w, d] = normRot(p.rot) % 180 === 0 ? [sx, sz] : [sz, sx];
    const at = p.at || [0, 0, 0];
    return [at[0] + w / 2, (at[1] + (def.h || 3) / 2) * PLATE, at[2] + d / 2];
  }
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const b of boxes) {
    const bx0 = b.x0 ?? b[0], bx1 = b.x1 ?? b[1];
    const by0 = b.y0 ?? b[2], by1 = b.y1 ?? b[3];
    const bz0 = b.z0 ?? b[4], bz1 = b.z1 ?? b[5];
    x0 = Math.min(x0, bx0); y0 = Math.min(y0, by0); z0 = Math.min(z0, bz0);
    x1 = Math.max(x1, bx1); y1 = Math.max(y1, by1); z1 = Math.max(z1, bz1);
  }
  return [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
}

function transformPointXZ(cx, cyWorld, cz, yaw, mirrorX, mirrorZ) {
  let x = mirrorX ? -cx : cx;
  let z = mirrorZ ? -cz : cz;
  const r = normRot(yaw);
  if (r === 90) return [z, cyWorld, -x];
  if (r === 180) return [-x, cyWorld, -z];
  if (r === 270) return [-z, cyWorld, x];
  return [x, cyWorld, z];
}

/**
 * 扣合边（rigid）与转动边（articulated）的构造口径。
 * 导出它是为了让 `tools/part-reach-ceiling.mjs` 的「连接 F1 上界」与这里的 F1 **同源**——
 * 两套口径的边集永远对不上账，上界就失去意义。
 */
export function extractConnectionGraphs(model, cat) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const byId = new Map();
  const boxesMap = new Map();
  const connMap = new Map();  for (const p of parts) {
    byId.set(p.id, p);
    const def = cat.parts?.[p.part];
    if (!def) continue;
    try {
      boxesMap.set(p.id, partBoxes(p, def));
      connMap.set(p.id, partConnectors(p, def));
    } catch { /* skip malformed part */ }
  }

  const rigidEdges = new Set();
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i];
    const da = cat.parts?.[a.part];
    if (!da) continue;
    for (let j = i + 1; j < parts.length; j++) {
      const b = parts[j];
      const db = cat.parts?.[b.part];
      if (!db) continue;
      const connected = (a.mount === b.id || b.mount === a.id)
        || partsConnected(a, da, b, db, connMap.get(a.id), connMap.get(b.id));
      if (connected) {
        const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
        rigidEdges.add(key);
      }
    }
  }

  const articulatedEdges = new Set();
  for (const mech of model?.mechanisms || []) {
    const mParts = (mech?.parts || []).filter((id) => byId.has(id));
    for (let i = 0; i < mParts.length; i++) {
      for (let j = i + 1; j < mParts.length; j++) {
        const a = mParts[i], b = mParts[j];
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        articulatedEdges.add(key);
      }
    }
    if (mech?.pivotPart && byId.has(mech.pivotPart)) {
      for (const id of mParts) {
        if (id === mech.pivotPart) continue;
        const key = id < mech.pivotPart ? `${id}|${mech.pivotPart}` : `${mech.pivotPart}|${id}`;
        articulatedEdges.add(key);
      }
    }
  }

  const overallEdges = new Set([...rigidEdges, ...articulatedEdges]);
  return { rigidEdges, articulatedEdges, overallEdges };
}

function inBox(pt, box) {
  if (!Array.isArray(box) || box.length !== 6) return false;
  return pt[0] >= box[0] && pt[0] <= box[3] && pt[1] >= box[1] && pt[1] <= box[4] && pt[2] >= box[2] && pt[2] <= box[5];
}

function partVolumeStuds(p, cat) {
  const def = cat.parts?.[p.part];
  if (!def) return 3;
  const [sx, sz] = def.size || [1, 1];
  const h = def.h || 3;
  return sx * sz * h;
}

function computeEquivCoverage(predParts, gtParts, cat, equiv) {
  const groups = Array.isArray(equiv?.groups) ? equiv.groups : [];
  if (!groups.length) return null;

  const predExcluded = new Set();
  const gtExcluded = new Set();
  const groupReports = [];

  for (const g of groups) {
    const pSet = new Set(Array.isArray(g.predIds) ? g.predIds : (Array.isArray(g.partIds) ? g.partIds : []));
    const gSet = new Set(Array.isArray(g.gtIds) ? g.gtIds : (Array.isArray(g.partIds) ? g.partIds : []));
    const pItems = predParts.filter((p) => pSet.has(p.id) || (g.predBox && inBox(p.at || [0, 0, 0], g.predBox)));
    const gItems = gtParts.filter((p) => gSet.has(p.id) || (g.gtBox && inBox(p.at || [0, 0, 0], g.gtBox)));
    for (const p of pItems) predExcluded.add(p.id);
    for (const p of gItems) gtExcluded.add(p.id);

    const pVol = pItems.reduce((s, p) => s + partVolumeStuds(p, cat), 0);
    const gVol = gItems.reduce((s, p) => s + partVolumeStuds(p, cat), 0);
    const equivMatched = pVol > 0 && gVol > 0 && pVol === gVol;
    groupReports.push({
      id: g.id || `group_${groupReports.length + 1}`,
      predCount: pItems.length,
      gtCount: gItems.length,
      predVolumePlateStuds: pVol,
      gtVolumePlateStuds: gVol,
      equivalentVolumeMatch: equivMatched,
    });
  }

  const outsidePred = predParts.filter((p) => !predExcluded.has(p.id)).map((p) => `${p.part}:${p.color}`);
  const outsideGt = gtParts.filter((p) => !gtExcluded.has(p.id)).map((p) => `${p.part}:${p.color}`);
  const outsidePRF = multisetPRF(outsidePred, outsideGt);

  const eqBonus = groupReports.reduce((s, r) => s + (r.equivalentVolumeMatch ? r.gtCount : 0), 0);
  const eqPredUsed = groupReports.reduce((s, r) => s + (r.equivalentVolumeMatch ? r.predCount : 0), 0);
  const totalTp = outsidePRF.tp + eqBonus;
  const denomP = outsidePred.length + groupReports.reduce((s, r) => s + r.predCount, 0);
  const denomG = outsideGt.length + groupReports.reduce((s, r) => s + r.gtCount, 0);
  const precision = denomP ? (outsidePRF.tp + eqPredUsed) / denomP : 1;
  const recall = denomG ? totalTp / denomG : 1;
  const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    groups: groupReports,
    outsideStrict: outsidePRF,
    combined: {
      precision: +precision.toFixed(4),
      recall: +recall.toFixed(4),
      f1: +f1.toFixed(4),
    },
  };
}

/**
 * 统一全局刚体/允许对称变换定位 + 逐件一对一匹配（严禁逐件独立对齐）。
 */
function alignAndEvaluatePoses(predParts, gtParts, cat, equiv = null) {
  const symOpts = [{ mirrorX: false, mirrorZ: false }];
  if (equiv?.allowSymmetryTransforms?.mirrorX) symOpts.push({ mirrorX: true, mirrorZ: false });
  if (equiv?.allowSymmetryTransforms?.mirrorZ) symOpts.push({ mirrorX: false, mirrorZ: true });
  if (equiv?.allowSymmetryTransforms?.mirrorX && equiv?.allowSymmetryTransforms?.mirrorZ) {
    symOpts.push({ mirrorX: true, mirrorZ: true });
  }

  const predCentroids = predParts.map((p) => partCentroid(p, cat));
  const gtCentroids = gtParts.map((p) => partCentroid(p, cat));

  let bestGlobal = null;

  for (const sym of symOpts) {
    for (const yaw of [0, 90, 180, 270]) {
      const rotPred = predParts.map((p, idx) => {
        const tc = transformPointXZ(predCentroids[idx][0], predCentroids[idx][1], predCentroids[idx][2], yaw, sym.mirrorX, sym.mirrorZ);
        const pRot = normRot((p.rot || 0) + yaw);
        const pUp = rotateUp(p.up || '+y', yaw, sym.mirrorX, sym.mirrorZ);
        return { part: p, tc, rot: pRot, up: pUp };
      });

      // 共识平移向量投票（只选数量最多的一组全局平移向量，不逐件微调）
      const votes = new Map();
      for (let i = 0; i < rotPred.length; i++) {
        for (let j = 0; j < gtParts.length; j++) {
          if (rotPred[i].part.part !== gtParts[j].part) continue;
          const dx = Math.round((gtCentroids[j][0] - rotPred[i].tc[0]) * 4) / 4;
          const dy = Math.round((gtCentroids[j][1] - rotPred[i].tc[1]) * 4) / 4;
          const dz = Math.round((gtCentroids[j][2] - rotPred[i].tc[2]) * 4) / 4;
          const key = `${dx},${dy},${dz}`;
          const weight = rotPred[i].part.color === gtParts[j].color ? 1.25 : 1;
          const cur = votes.get(key) || { dx, dy, dz, score: 0 };
          cur.score += weight;
          votes.set(key, cur);
        }
      }
      const candidatesT = [...votes.values()].sort((a, b) => b.score - a.score).slice(0, 6);
      if (!candidatesT.length) candidatesT.push({ dx: 0, dy: 0, dz: 0, score: 0 });

      for (const T of candidatesT) {
        // 用这个唯一全局变换 T 做贪心最近邻 1-to-1 匹配
        const pairs = [];
        for (let i = 0; i < rotPred.length; i++) {
          const rp = rotPred[i];
          const px = rp.tc[0] + T.dx;
          const py = rp.tc[1] + T.dy;
          const pz = rp.tc[2] + T.dz;
          for (let j = 0; j < gtParts.length; j++) {
            const g = gtParts[j];
            if (rp.part.part !== g.part) continue;
            const gc = gtCentroids[j];
            const dist = Math.hypot(px - gc[0], py - gc[1], pz - gc[2]);
            if (dist > 3.5) continue;
            const oriMatch = rp.rot === normRot(g.rot) && rp.up === (g.up || '+y');
            const colorMatch = rp.part.color === g.color;
            const cost = dist + (oriMatch ? 0 : 0.4) + (colorMatch ? 0 : 0.25);
            pairs.push({ i, j, dist, oriMatch, colorMatch, cost });
          }
        }
        pairs.sort((a, b) => a.cost - b.cost);
        const usedP = new Set();
        const usedG = new Set();
        const assigned = [];
        for (const pr of pairs) {
          if (usedP.has(pr.i) || usedG.has(pr.j)) continue;
          usedP.add(pr.i);
          usedG.add(pr.j);
          assigned.push(pr);
        }
        const exactCount = assigned.filter((a) => a.dist <= 0.35 && a.oriMatch).length;
        const posCount = assigned.filter((a) => a.dist <= 0.35).length;
        const sumDist = assigned.reduce((s, a) => s + a.dist, 0);
        const rankScore = exactCount * 100 + assigned.length * 10 - sumDist;
        if (!bestGlobal || rankScore > bestGlobal.rankScore) {
          bestGlobal = {
            rankScore,
            yaw,
            mirrorX: sym.mirrorX,
            mirrorZ: sym.mirrorZ,
            translation: [T.dx, +(T.dy / PLATE).toFixed(3), T.dz],
            assigned,
            exactCount,
            posCount,
            sumDist,
          };
        }
      }
    }
  }

  const predToGtId = new Map();
  for (const a of bestGlobal?.assigned || []) {
    predToGtId.set(predParts[a.i].id, gtParts[a.j].id);
  }
  const gtN = Math.max(1, gtParts.length);
  const assignedN = bestGlobal?.assigned?.length || 0;
  const oriMatches = (bestGlobal?.assigned || []).filter((a) => a.oriMatch).length;
  const fullExactMatches = (bestGlobal?.assigned || []).filter((a) => a.dist <= 0.35 && a.oriMatch && a.colorMatch).length;

  return {
    transform: {
      yaw: bestGlobal?.yaw ?? 0,
      mirrorX: Boolean(bestGlobal?.mirrorX),
      mirrorZ: Boolean(bestGlobal?.mirrorZ),
      translationPlatesY: bestGlobal?.translation ?? [0, 0, 0],
    },
    antiCheatGlobalOnly: true,
    matchedParts: assignedN,
    gtCount: gtParts.length,
    predCount: predParts.length,
    positionAccuracy: +(assignedN ? (bestGlobal.posCount / gtN) : 0).toFixed(4),
    exactPoseAccuracy: +(assignedN ? (bestGlobal.exactCount / gtN) : 0).toFixed(4),
    partAndColorPoseAccuracy: +(assignedN ? (fullExactMatches / gtN) : 0).toFixed(4),
    orientationMatchRate: +(assignedN ? (oriMatches / assignedN) : 0).toFixed(4),
    meanPositionErrorStuds: +(assignedN ? (bestGlobal.sumDist / assignedN) : 0).toFixed(4),
    predToGtId,
  };
}

export function evaluateAgainstGroundTruth(predModel, truthModel, cat, opts = {}) {
  const predParts = Array.isArray(predModel?.parts) ? predModel.parts : [];
  const gtParts = Array.isArray(truthModel?.parts) ? truthModel.parts : [];

  // 1) 零件身份（Part+Color & 忽略颜色）
  const strict = multisetPRF(
    predParts.map((p) => `${p.part}:${p.color}`),
    gtParts.map((p) => `${p.part}:${p.color}`),
  );
  const colorAgnostic = multisetPRF(
    predParts.map((p) => String(p.part)),
    gtParts.map((p) => String(p.part)),
  );
  const equivCoverage = opts.equiv ? computeEquivCoverage(predParts, gtParts, cat, opts.equiv) : null;

  // 2) 统一全局刚体（或显式允许对称）变换定位
  const pose = alignAndEvaluatePoses(predParts, gtParts, cat, opts.equiv || null);

  // 3) 扣合与转动连接图 Precision / Recall / F1
  const predGraph = extractConnectionGraphs(predModel, cat);
  const gtGraph = extractConnectionGraphs(truthModel, cat);
  const mapEdges = (edgeSet) => {
    const out = new Set();
    let unmapped = 0;
    for (const e of edgeSet) {
      const [a, b] = e.split('|');
      const ga = pose.predToGtId.get(a);
      const gb = pose.predToGtId.get(b);
      if (!ga || !gb) {
        unmapped++;
        out.add(`__unmapped:${a}|${b}`);
      } else {
        out.add(ga < gb ? `${ga}|${gb}` : `${gb}|${ga}`);
      }
    }
    return { edges: out, unmapped };
  };
  const mappedRigid = mapEdges(predGraph.rigidEdges);
  const mappedArt = mapEdges(predGraph.articulatedEdges);
  const mappedAll = mapEdges(predGraph.overallEdges);

  const connectionGraph = {
    rigid: edgePRF(mappedRigid.edges, gtGraph.rigidEdges),
    articulated: edgePRF(mappedArt.edges, gtGraph.articulatedEdges),
    overall: edgePRF(mappedAll.edges, gtGraph.overallEdges),
  };

  // 4) 证据覆盖率
  const photoIds = new Set(
    (opts.photoSet?.photos || []).map((p) => String(p.id || p.file || '')).filter(Boolean),
  );
  let confirmed = 0, inferred = 0, uncertain = 0, unlabeled = 0, reviewed = 0;
  let withEvidence = 0, validEvidence = 0;
  for (const p of predParts) {
    if (p.status === 'confirmed') confirmed++;
    else if (p.status === 'inferred') inferred++;
    else if (p.status === 'uncertain') uncertain++;
    else unlabeled++;
    if (p.reviewed && typeof p.reviewed === 'object') reviewed++;

    const evs = Array.isArray(p.evidence) ? p.evidence : (p.evidence ? [p.evidence] : []);
    if (evs.length > 0) {
      withEvidence++;
      const hasValid = !photoIds.size || evs.some((ev) => {
        const ref = typeof ev === 'string' ? ev : (ev?.photo || ev?.photoId || ev?.file || '');
        return photoIds.has(String(ref));
      });
      if (hasValid) validEvidence++;
    }
  }
  const n = Math.max(1, predParts.length);
  const evidenceCoverage = {
    totalParts: predParts.length,
    confirmed,
    inferred,
    uncertain,
    unlabeled,
    reviewed,
    confirmedRate: +(confirmed / n).toFixed(4),
    uncertainRate: +(uncertain / n).toFixed(4),
    withEvidenceCount: withEvidence,
    evidenceRate: +(withEvidence / n).toFixed(4),
    validEvidenceCount: validEvidence,
    validEvidenceRate: +(validEvidence / n).toFixed(4),
  };

  const { predToGtId: _ignoredMap, ...posePublic } = pose;
  return {
    ok: true,
    partIdentity: {
      strict,
      colorAgnostic,
      // `partOnly` 是 `colorAgnostic` 的**别名**（同一对象引用，不重算）：两个名字永远逐字段相等。
      // 为什么保留两个名字：计划与评论文档一直把「忽略颜色的多重集 F1」叫 Part-only F1，而仓库字段是
      // `colorAgnostic`；两套命名并存时最危险的是「各自重算一遍、数字慢慢漂移」，所以这里只给引用。
      partOnly: colorAgnostic,
      ...(equivCoverage ? { equivAdjusted: equivCoverage } : {}),
    },
    poseAlignment: posePublic,
    connectionGraph,
    evidenceCoverage,
  };
}

/** 仓库默认合并目录（只读，带 minifig 内腔校正）；供其他工具复用同一份口径。 */
export function loadDefaultCatalog() {
  const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const cat = {
    parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
    colors: readJSON('catalog/colors.json').colors,
  };
  applyMinifigCavityCalibration(cat);
  return cat;
}

function parseCli(argv) {
  let pred = null, gt = null, equiv = null, photos = null, ceilings = null, pretty = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--gt') gt = argv[++i];
    else if (a === '--equiv') equiv = argv[++i];
    else if (a === '--photos') photos = argv[++i];
    else if (a === '--ceilings') ceilings = argv[++i];
    else if (a === '--pretty') pretty = true;
    else if (!a.startsWith('-') && !pred) pred = a;
  }
  return { pred, gt, equiv, photos, ceilings, pretty };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCli(process.argv.slice(2));
  if (!args.pred || !args.gt) {
    console.error('用法: node tools/eval-gt.mjs <pred.brick.json> --gt <truth.brick.json> [--equiv <equiv.json>] [--photos <photos.json>] [--ceilings <part-f1-ceilings.json>] [--pretty]');
    process.exit(1);
  }
  const cat = loadDefaultCatalog();
  const predModel = JSON.parse(fs.readFileSync(path.resolve(args.pred), 'utf8'));
  const gtModel = JSON.parse(fs.readFileSync(path.resolve(args.gt), 'utf8'));
  const equiv = args.equiv ? JSON.parse(fs.readFileSync(path.resolve(args.equiv), 'utf8')) : null;
  const photoSet = args.photos ? JSON.parse(fs.readFileSync(path.resolve(args.photos), 'utf8')) : null;
  const report = evaluateAgainstGroundTruth(predModel, gtModel, cat, { equiv, photoSet });
  // 把真值路径写进回包：下游（`eval-dataset --part-f1`、`bench-model-tiers`）要按真值路径去上界夹具里
  // 找对应条目。不写这一项，下游只能靠猜模型名，`ceiling-missing` 就会变成家常便饭。
  report.truthPath = args.gt.split(path.sep).join('/');

  // `--ceilings` 是**可选**的旁挂结论：不给就保持既有回包逐字节不变（W5.1 等既有断言依赖这一点）。
  // 给了就按夹具里与该真值路径匹配的条目做 Part F1 门禁；匹配不到**不是**"跳过"，而是
  // `ceiling-missing`（fail-closed）——没有上界不得声称达标。
  if (args.ceilings) {
    const { pickCeilingEntry, evaluatePartF1Gate } = await import('./part-f1-gate.mjs');
    const fixture = JSON.parse(fs.readFileSync(path.resolve(args.ceilings), 'utf8'));
    const entry = pickCeilingEntry(fixture, { truthPath: args.gt });
    report.partF1Gate = evaluatePartF1Gate({ gtReport: report, ceilings: entry });
    report.ceilingsSource = {
      path: args.ceilings.split(path.sep).join('/'),
      matched: Boolean(entry),
      tier: entry?.tier ?? null,
    };
  }
  console.log(JSON.stringify(report, null, args.pretty ? 2 : 0));
  if (args.ceilings && report.partF1Gate && report.partF1Gate.ok !== true) process.exitCode = 1;
}
