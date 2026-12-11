/**
 * @fileoverview 空闲凸点扫描、对称性诊断、接缝连续性审计与改模处方生成。
 */

import {
  partBoxes,
  partConnectors,
  partsConnected,
  lockingClutchStats,
  doorHingeMatches,
  unionBox,
  partAabbWithMargin,
  nearPairCandidates,
} from '../core.js';
import {
  SEAM_CORE_DEFAULTS,
  touchingSeamPairs,
  seamDisconnected,
  verticalThroughSeams,
} from '../audit/seam-core.js';
import { negateDir } from './subject.js';

// ------------------------------------------------------------------ 4) 可用空闲凸点与改模处方
/**
 * 扫描模型未被占用的空闲凸点
 */
export function findFreeStuds(model, catalog, opts = {}) {
  const dOf = (p) => catalog.parts?.[p.part];
  const conn = new Map();
  for (const p of model.parts || []) {
    const def = dOf(p);
    if (def) conn.set(p.id, partConnectors(p, def));
  }

  const used = new Set();
  for (const p of model.parts || []) {
    const c = conn.get(p.id);
    if (!c) continue;
    for (const r of c.receptors) {
      for (const [qid, qc] of conn) {
        if (qid === p.id) continue;
        for (const s of qc.studs) {
          const d = Math.hypot(s.pos[0] - r.pos[0], s.pos[1] - r.pos[1], s.pos[2] - r.pos[2]);
          if (d < 0.2 && s.dir === negateDir(r.dir)) {
            used.add(`${qid}#${s.index}`);
          }
        }
      }
    }
  }

  const yRange = opts.yRange || [-Infinity, Infinity];
  const wantDir = opts.dir || null;
  const rows = [];

  for (const p of model.parts || []) {
    const c = conn.get(p.id);
    if (!c) continue;
    for (const s of c.studs) {
      if (used.has(`${p.id}#${s.index}`)) continue;
      const y = s.pos[1];
      if (y < yRange[0] || y > yRange[1]) continue;
      if (wantDir && s.dir !== wantDir) continue;

      rows.push({
        part: p.id,
        stud: s.index,
        idx: s.index,
        partNo: p.part,
        color: p.color,
        dir: s.dir,
        pos: s.pos.map((v) => +v.toFixed(2)),
        module: p.module || null,
      });
    }
  }

  rows.sort((a, b) => b.pos[1] - a.pos[1] || a.pos[0] - b.pos[0]);
  return rows;
}

/**
 * 3D 零件位置镜像对称性与“风车状偏置”诊断：
 * 检查模型在水平 (X, Z) 网格上的镜像对称度（symX, symZ）与 90° 旋转重合度（rot90Sym）。
 * 若模型四向悬臂/立柱呈 C4 旋转风车错位（rot90Sym 高而 symX/symZ 显著偏低），精准定位偏置零件列表。
 */
export function analyzePartPositionSymmetry(model, catalog) {
  const boxes = [];
  for (const p of model?.parts || []) {
    const def = catalog?.parts?.[p.part];
    if (!def) continue;
    for (const b of partBoxes(p, def)) {
      boxes.push({ ...b, part: p });
    }
  }
  if (!boxes.length) {
    return { symX: 1, symZ: 1, rot90Sym: 1, isPinwheelOffset: false, asymmetricParts: [] };
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const b of boxes) {
    if (b.x0 < minX) minX = b.x0; if (b.x1 > maxX) maxX = b.x1;
    if (b.y0 < minY) minY = b.y0; if (b.y1 > maxY) maxY = b.y1;
    if (b.z0 < minZ) minZ = b.z0; if (b.z1 > maxZ) maxZ = b.z1;
  }
  const ix0 = Math.floor(minX), ix1 = Math.ceil(maxX);
  const iy0 = Math.floor(minY), iy1 = Math.ceil(maxY);
  const iz0 = Math.floor(minZ), iz1 = Math.ceil(maxZ);
  const sx = ix1 - ix0, sy = iy1 - iy0, sz = iz1 - iz0;
  if (sx <= 0 || sy <= 0 || sz <= 0) {
    return { symX: 1, symZ: 1, rot90Sym: 1, isPinwheelOffset: false, asymmetricParts: [] };
  }
  const keyOf = (x, y, z) => `${x},${y},${z}`;
  const vox = new Set();
  const partCells = new Map();
  for (const b of boxes) {
    const cells = [];
    for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y++) {
      for (let z = Math.floor(b.z0); z < Math.ceil(b.z1); z++) {
        for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x++) {
          const k = keyOf(x, y, z);
          vox.add(k);
          cells.push([x, y, z]);
        }
      }
    }
    partCells.set(b.part.id, cells);
  }
  const total = vox.size;
  if (!total) return { symX: 1, symZ: 1, rot90Sym: 1, isPinwheelOffset: false, asymmetricParts: [] };

  const sumX = ix0 + ix1 - 1, sumZ = iz0 + iz1 - 1;
  const cx = (ix0 + ix1) / 2, cz = (iz0 + iz1) / 2;
  let hitX = 0, hitZ = 0, hitD1 = 0, hitD2 = 0, hitR90 = 0;
  let unpairedLeftX = 0, unpairedRightX = 0;
  let unpairedLowZ = 0, unpairedHighZ = 0;
  const ySidesX = new Map();
  const ySidesZ = new Map();
  for (const k of vox) {
    const [x, y, z] = k.split(',').map(Number);
    let sxMask = ySidesX.get(y) || 0;
    sxMask |= (x + 0.5 < cx ? 1 : x + 0.5 > cx ? 2 : 3);
    ySidesX.set(y, sxMask);
    let szMask = ySidesZ.get(y) || 0;
    szMask |= (z + 0.5 < cz ? 1 : z + 0.5 > cz ? 2 : 3);
    ySidesZ.set(y, szMask);

    if (vox.has(keyOf(sumX - x, y, z))) hitX++;
    else if (x + 0.5 < cx) unpairedLeftX++;
    else if (x + 0.5 > cx) unpairedRightX++;

    if (vox.has(keyOf(x, y, sumZ - z))) hitZ++;
    else if (z + 0.5 < cz) unpairedLowZ++;
    else if (z + 0.5 > cz) unpairedHighZ++;

    if (sx === sz) {
      const d1x = ix0 + (z - iz0), d1z = iz0 + (x - ix0);
      const d2x = ix0 + (sumZ - z - iz0), d2z = iz0 + (sumX - x - ix0);
      if (vox.has(keyOf(d1x, y, d1z))) hitD1++;
      if (vox.has(keyOf(d2x, y, d2z))) hitD2++;
    }
    const rx = Math.round(cx - (z + 0.5 - cz) - 0.5);
    const rz = Math.round(cz + (x + 0.5 - cx) - 0.5);
    if (vox.has(keyOf(rx, y, rz))) hitR90++;
  }
  let coreTotalX = 0, coreHitX = 0, coreTotalZ = 0, coreHitZ = 0;
  for (const k of vox) {
    const [x, y, z] = k.split(',').map(Number);
    if (ySidesX.get(y) === 3) {
      coreTotalX++;
      if (vox.has(keyOf(sumX - x, y, z))) coreHitX++;
    }
    if (ySidesZ.get(y) === 3) {
      coreTotalZ++;
      if (vox.has(keyOf(x, y, sumZ - z))) coreHitZ++;
    }
  }
  const symX = +(hitX / total).toFixed(3);
  const symZ = +(hitZ / total).toFixed(3);
  const coreSymX = coreTotalX > 0 ? +(coreHitX / coreTotalX).toFixed(3) : 0;
  const coreSymZ = coreTotalZ > 0 ? +(coreHitZ / coreTotalZ).toFixed(3) : 0;
  const oneSidedMissingX = (unpairedLeftX > 0 && unpairedRightX === 0) || (unpairedRightX > 0 && unpairedLeftX === 0);
  const oneSidedMissingZ = (unpairedLowZ > 0 && unpairedHighZ === 0) || (unpairedHighZ > 0 && unpairedLowZ === 0);
  const symDiag1 = sx === sz ? +(hitD1 / total).toFixed(3) : 0;
  const symDiag2 = sx === sz ? +(hitD2 / total).toFixed(3) : 0;
  const rot90Sym = +(hitR90 / total).toFixed(3);
  const minAxisRefl = Math.min(symX, symZ);
  const minDiagRefl = sx === sz ? Math.min(symDiag1, symDiag2) : 0;
  const bestMirrorSym = +(Math.max(minAxisRefl, minDiagRefl)).toFixed(3);
  const isPinwheelOffset = rot90Sym >= 0.72 && (rot90Sym - bestMirrorSym) >= 0.12;

  const asymmetricParts = [];
  const diagonalMismatchParts = [];
  if (sx === sz && Math.max(symDiag1, symDiag2) >= 0.85 && Math.abs(symDiag1 - symDiag2) >= 0.025) {
    for (const [id, cells] of partCells) {
      if (!cells.length) continue;
      let miss = 0;
      for (const [x, y, z] of cells) {
        const d1x = ix0 + (z - iz0), d1z = iz0 + (x - ix0);
        const d2x = ix0 + (sumZ - z - iz0), d2z = iz0 + (sumX - x - ix0);
        if (!vox.has(keyOf(d1x, y, d1z)) || !vox.has(keyOf(d2x, y, d2z))) miss++;
      }
      if (miss / cells.length >= 0.3) diagonalMismatchParts.push(id);
    }
  }
  if (isPinwheelOffset || bestMirrorSym < 0.78) {
    const useDiag = minDiagRefl > minAxisRefl;
    for (const [id, cells] of partCells) {
      if (!cells.length) continue;
      let miss = 0;
      for (const [x, y, z] of cells) {
        if (useDiag) {
          const d1x = ix0 + (z - iz0), d1z = iz0 + (x - ix0);
          const d2x = ix0 + (sumZ - z - iz0), d2z = iz0 + (sumX - x - ix0);
          if (!vox.has(keyOf(d1x, y, d1z)) || !vox.has(keyOf(d2x, y, d2z))) miss++;
        } else {
          if (!vox.has(keyOf(sumX - x, y, z)) || !vox.has(keyOf(x, y, sumZ - z))) miss++;
        }
      }
      if (miss / cells.length >= 0.5) asymmetricParts.push(id);
    }
  }
  const hasHorizontalAsymmetry = isPinwheelOffset || (sx === sz && bestMirrorSym < 0.78 && asymmetricParts.length >= 4);
  return {
    symX, symZ, coreSymX, coreSymZ, oneSidedMissingX, oneSidedMissingZ,
    unpairedLeftX, unpairedRightX, unpairedLowZ, unpairedHighZ,
    symDiag1, symDiag2, bestMirrorSym, rot90Sym, isPinwheelOffset, hasHorizontalAsymmetry, asymmetricParts, diagonalMismatchParts,
  };
}

// ------------------------------------------------------------------ 4.2) 接缝/错缝分析（seamDiagnosis）
function collectSeamEntries(model, catalog) {
  const good = [];
  for (const p of model?.parts || []) {
    if (!p || !p.id) continue;
    const def = catalog?.parts?.[p.part];
    if (!def) continue;
    let boxes;
    try { boxes = partBoxes(p, def); } catch { continue; }
    if (!boxes || !boxes.length) continue;
    const box = unionBox(boxes);
    if (!box || ![box.x0, box.x1, box.y0, box.y1, box.z0, box.z1].every(Number.isFinite)) continue;
    const conn = partConnectors(p, def);
    good.push({ p, def, id: p.id, boxes, box, conn });
  }
  return good;
}

/**
 * analyzeSeamContinuity：砖缝连续性诊断（委托 `audit/seam-core.js`，与 `validate --seam-audit` 口径完全一致）。
 *
 * 判定两类真实缺陷：
 *  ① 悬臂断连（hasDetachedCantilevers）：侧面紧贴的两件在「本层 ±window 片」的局部物理扣合图里不可达（含 SNOT 侧挂边）。
 *  ② 垂直通缝（hasVerticalThroughSeams）：同一平面 x=k / z=k 连续 ≥ throughRun（默认 6 片）在缝段及 ±1 片内均无跨缝拉结件。
 */
export function analyzeSeamContinuity(model, catalog, opts = {}) {
  const window = Math.max(1, Math.round(opts.window ?? SEAM_CORE_DEFAULTS.window));
  const good = collectSeamEntries(model, catalog);
  if (good.length < 2) {
    return {
      hasDetachedCantilevers: false,
      hasVerticalThroughSeams: false,
      detachedPairs: [],
      throughSeams: [],
      window,
    };
  }

  const entries = good.map(({ id, p, box }) => ({ id, up: p?.up || '+y', box }));
  const adj = new Map(good.map(({ id }) => [id, new Set()]));
  const link = (a, b) => {
    if (adj.has(a) && adj.has(b) && a !== b) {
      adj.get(a).add(b);
      adj.get(b).add(a);
    }
  };
  const near = nearPairCandidates(good.map(({ p, def, conn, boxes }) => partAabbWithMargin(p, def, conn, boxes)));
  for (let i = 0; i < good.length; i++) {
    const a = good[i];
    for (const j of near[i]) {
      const b = good[j];
      if (adj.get(a.id).has(b.id)) continue;
      const { antistudPairs: n } = lockingClutchStats(a.conn, b.conn);
      if (n > 0 || partsConnected(a.p, a.def, b.p, b.def, a.conn, b.conn)) {
        link(a.id, b.id);
      }
    }
  }
  const byId = new Map(good.map((g) => [g.id, g]));
  for (const { p, def } of good) {
    if (p.mount && def.kind === 'door') {
      const parent = byId.get(p.mount);
      if (parent && doorHingeMatches(p, def, parent.p, parent.def)) {
        link(p.id, parent.id);
      }
    }
  }

  const groundY = opts.groundY !== undefined
    ? opts.groundY
    : Math.min(...entries.map((e) => e.box.y0));
  const pairs = touchingSeamPairs(entries, opts);
  const throughRun = opts.minSeamHeight ?? opts.throughRun ?? SEAM_CORE_DEFAULTS.throughRun;

  const rawDetached = seamDisconnected(entries, adj, pairs, { window, groundY });
  const detachedPairs = rawDetached
    .map((d) => ({
      a: d.a,
      b: d.b,
      seamAxis: d.axis,
      seamCoord: +d.k.toFixed(3),
      yRange: [+Math.min(d.ya0, d.yb0).toFixed(2), +Math.max(d.ya1, d.yb1).toFixed(2)],
      localPathHops: d.localPathHops,
    }))
    .sort((x, y) => x.yRange[0] - y.yRange[0] || x.a.localeCompare(y.a));

  const rawThrough = verticalThroughSeams(entries, pairs, { throughRun, groundY });
  const throughSeams = rawThrough.map((s) => ({
    axis: s.axis,
    coord: +s.k.toFixed(2),
    k: +s.k.toFixed(2),
    y0: +s.y0.toFixed(2),
    y1: +s.y1.toFixed(2),
    height: +s.height.toFixed(2),
    partIds: [...s.parts].sort(),
    parts: [...s.parts].sort(),
  }));

  return {
    hasDetachedCantilevers: detachedPairs.length > 0,
    hasVerticalThroughSeams: throughSeams.length > 0,
    detachedPairs,
    throughSeams,
    window,
  };
}

const THICK_BRICKS = [
  ['3001', 'whole-brick', '用 2×4 三片高砖补齐较宽实心层'],
  ['3004', 'whole-brick', '用 1×2 三片高砖补齐窄边'],
  ['3010', 'whole-brick', '用 1×4 三片高长砖跨过同层拼缝'],
  ['3622', 'whole-brick', '用 1×3 三片高砖补齐窄长层段'],
];
const WEDGE_PLATES = [
  ['41769', 'right-wedge-plate', '用右楔形一片高薄板收出斜边'],
  ['41770', 'left-wedge-plate', '用左楔形一片高薄板匹配对侧斜边'],
];
const THIN_CONTOURS = [
  ...WEDGE_PLATES,
  ['3039', 'slope', '用 2×2 斜坡砖降低端面填充量，保留局部三片高度'],
  ['85984', 'low-slope', '用 1×2 两片高斜坡衔接更低的端面'],
  ['3023', 'thin-plate', '用 1×2 一片高薄板保留窄悬挑'],
  ['3020', 'thin-plate', '用 2×4 一片高薄板保留较宽平直悬挑'],
];
const SEAM_BRIDGES = [
  ['3710', 'seam-bridge', '用 1×4 长板跨缝，扣住缝两侧凸点'],
  ['3020', 'seam-bridge', '用 2×4 板跨接较宽界面并压住下层拼缝'],
  ['3010', 'running-bond', '三片高层用 1×4 长砖跨缝，与相邻层错开'],
];
const MIRRORED_ARMS = [
  ['3004', 'mirrored-arm', '短直臂用 1×2 砖，按对称轴重新放置两侧零件'],
  ['3622', 'mirrored-arm', '窄长臂用 1×3 砖，缩短时从同一外端内收'],
  ...WEDGE_PLATES,
];

function partSuggestions(candidates) {
  return candidates.map(([partNo, role, reason]) => ({ partNo, role, reason }));
}

/**
 * 根据剖面与空闲凸点生成结构化改模处方
 */
export function generatePrescriptions(layerProfile, freeStuds, modelSpan, symmetryDiagnosis = null, seamDiagnosis = null) {
  const prescriptions = [];

  // 接缝类缺陷优先级最高：它描述的是「实物一掰就散」的结构性问题，
  // 比颜色/宽度偏差更该先改。处方的 layerRange 用真实检出 y 区间（不是整模 [0, yPlates]）。
  if (seamDiagnosis?.hasDetachedCantilevers || seamDiagnosis?.hasVerticalThroughSeams) {
    const det = Array.isArray(seamDiagnosis.detachedPairs) ? seamDiagnosis.detachedPairs : [];
    const seams = Array.isArray(seamDiagnosis.throughSeams) ? seamDiagnosis.throughSeams : [];
    const ys = [
      ...det.flatMap((d) => d.yRange || []),
      ...seams.flatMap((s) => [s.y0, s.y1]),
    ].filter((v) => Number.isFinite(v));
    const yLo = ys.length ? Math.min(...ys) : 0;
    const yHi = ys.length ? Math.max(...ys) : (modelSpan?.yPlates ?? 0);
    const detText = det.length
      ? `断连件对 ${det.length} 组（${det.slice(0, 4).map((d) => `${d.a}↔${d.b}@${d.seamAxis}=${d.seamCoord}（${d.localPathHops == null ? '局部不可达' : '绕行 ' + d.localPathHops + ' 跳'}）`).join('、')}${det.length > 4 ? ' 等' : ''}）`
      : '';
    const seamText = seams.length
      ? `垂直通缝 ${seams.length} 条（${seams.slice(0, 4).map((s) => `${s.axis}=${s.coord} y[${s.y0}..${s.y1})`).join('、')}${seams.length > 4 ? ' 等' : ''}）`
      : '';
    prescriptions.push({
      priority: 'high',
      layerRange: [+yLo.toFixed(2), +yHi.toFixed(2)],
      band: 0,
      issue: `【悬臂断连/垂直通缝告警】检测到 y=[${+yLo.toFixed(2)}..${+yHi.toFixed(2)}] 处的外伸悬臂与中心主体在交界面处无跨缝咬合（${[detText, seamText].filter(Boolean).join('；')}，形成垂直通缝或仅靠远端立柱绕行连接，实物必散架）。请改用 b.interlockedCross(color, { center, coreSize, armLength, y, h, mode: 'penetrate' | 'cap' }) 交替穿芯咬合，或用跨缝板/长砖锁死接缝！`,
      targetDeltaStuds: 0,
      thicknessMismatch: 0,
      missingColors: [],
      availableParents: [],
      freeStudsCount: freeStuds.length,
      freeStuds: freeStuds.slice(0, 6),
      seamBreach: true,
      partSuggestions: partSuggestions(SEAM_BRIDGES),
      seamDiagnosis: {
        detachedPairs: det.length,
        throughSeams: seams.length,
        window: seamDiagnosis?.window ?? null,
      },
    });
  }
  if (symmetryDiagnosis?.hasHorizontalAsymmetry) {
    prescriptions.push({
      priority: 'high',
      layerRange: [0, modelSpan?.yPlates ?? 0],
      band: 0,
      issue: `【零件位置偏置/不对称告警】模型在水平 (X, Z) 网格上严重偏置不对称（X 镜像=${symmetryDiagnosis.symX}，Z 镜像=${symmetryDiagnosis.symZ}，对角镜像=${symmetryDiagnosis.bestMirrorSym}，90° 旋转=${symmetryDiagnosis.rot90Sym}），共有 ${symmetryDiagnosis.asymmetricParts.length} 个零件偏向一侧！若在偶数列中心（如 4×4 平台 x,z∈[3..6]，中心 cx=cz=5）四周布置 1 格宽单臂/立柱，切勿顺时针偏置成风车状，也无需加倍成 2 格宽双拼臂，请直接使用 builder 的 b.diagonalQuad(partNo, color, { at: [7, y, 5], center: 5, step }) 按 45° 对角双轴镜像（-x@z=4, -z@x=4, +x@z=5, +z@x=5）布置（偏置零件: ${symmetryDiagnosis.asymmetricParts.slice(0, 12).join(', ')}）`,
      targetDeltaStuds: 1,
      thicknessMismatch: 0,
      missingColors: [],
      availableParents: [],
      freeStudsCount: freeStuds.length,
      freeStuds: freeStuds.slice(0, 6),
      partSuggestions: partSuggestions(MIRRORED_ARMS),
    });
  } else if (symmetryDiagnosis?.diagonalMismatchParts?.length > 0) {
    prescriptions.push({
      priority: 'high',
      layerRange: [0, modelSpan?.yPlates ?? 0],
      band: 0,
      issue: `【负向悬臂起点坐标陷阱（at 为最小角点）】检测到两条 45° 对角轴对称度不一致（symDiag1=${symmetryDiagnosis.symDiag1} vs symDiag2=${symmetryDiagnosis.symDiag2}），零件 ${symmetryDiagnosis.diagonalMismatchParts.slice(0, 12).join(', ')} 破坏了副对角镜像！根因：乐高零件 at 始终为最小 (x,y,z) 角点，在 +x/+z 方向缩短砖长（如 1×3 改 1×2）会自动从外端内收，但在 -x/-z 方向缩短 1 格必须将 at 的 x/z 坐标 +1（例如 [0,y,4]->[1,y,4]、[4,y,0]->[4,y,1]）；建议直接改用 b.diagonalQuad(...) 自动推导四向坐标`,
      targetDeltaStuds: 1,
      thicknessMismatch: 0,
      missingColors: [],
      availableParents: [],
      freeStudsCount: freeStuds.length,
      freeStuds: freeStuds.slice(0, 6),
      partSuggestions: partSuggestions(MIRRORED_ARMS),
    });
  }

  for (const b of layerProfile) {
    const hasWidthIssue = Math.abs(b.deltaStuds) >= 0.5;
    const thicknessMismatch = b.thicknessMismatch ?? 0;
    const hasThicknessIssue = Math.abs(thicknessMismatch) >= 0.18;
    const hasColorIssue = Array.isArray(b.missingColors) && b.missingColors.length > 0;

    if (!hasWidthIssue && !hasThicknessIssue && !hasColorIssue) continue;

    // 寻找该高度层段（或邻近 ±1 片）内的可用空闲凸点
    const bandStuds = freeStuds.filter(
      (s) => s.pos[1] >= b.yPlates[0] - 1.5 && s.pos[1] <= b.yPlates[1] + 1.5
    );

    // 按父零件分组汇总可用接口
    const parentMap = new Map();
    for (const s of bandStuds) {
      const entry = parentMap.get(s.part) || {
        part: s.part,
        partNo: s.partNo,
        color: s.color,
        studs: [],
        dirs: new Set(),
      };
      entry.studs.push(s.stud);
      entry.dirs.add(s.dir);
      parentMap.set(s.part, entry);
    }

    const availableParents = [...parentMap.values()].map((e) => ({
      part: e.part,
      partNo: e.partNo,
      color: e.color,
      studs: e.studs,
      dirs: [...e.dirs],
      count: e.studs.length,
    }));

    // 确定优先级与问题描述
    let priority = 'low';
    if (Math.abs(b.deltaStuds) >= 2.0 || hasThicknessIssue) {
      priority = 'high';
    } else if (Math.abs(b.deltaStuds) >= 1.0 || (b.missingColors && b.missingColors.length >= 2)) {
      priority = 'medium';
    }

    let issue = '';
    if (b.deltaStuds >= 0.5) {
      issue = `高度层 [${b.yPlates[0]}..${b.yPlates[1]}] plates 偏窄 ${b.deltaStuds} 格，需向外扩充`;
    } else if (b.deltaStuds <= -0.5) {
      issue = `高度层 [${b.yPlates[0]}..${b.yPlates[1]}] plates 偏宽 ${Math.abs(b.deltaStuds)} 格，需向内收窄`;
    } else {
      issue = `高度层 [${b.yPlates[0]}..${b.yPlates[1]}] plates 最大外沿宽度匹配`;
    }

    if (hasThicknessIssue) {
      if (thicknessMismatch > 0) {
        issue += `；【以板代砖告警】实拍层内均宽比 (${b.photoMeanRelWidth}) 远大于模型 (${b.modelMeanRelWidth})，说明实拍该层为多层厚砖（Brick 3片高）或叠板结构，而模型仅用了单层薄板（Plate 1片高）撑外沿，必须将薄底板改为厚砖结构`;
      } else {
        issue += `；【层厚过满告警】模型层内均宽比 (${b.modelMeanRelWidth}) 显著大于实拍 (${b.photoMeanRelWidth})，说明实拍该层可能为局部悬挑薄板、镂空结构或逐段降低的斜坡，应按轮廓选择形态`;
      }
    }

    if (hasColorIssue) {
      issue += `；缺失实拍颜色: ${b.missingColors.join('、')}`;
    }

    prescriptions.push({
      priority,
      layerRange: b.yPlates,
      band: b.band,
      issue,
      targetDeltaStuds: b.deltaStuds,
      thicknessMismatch,
      partSuggestions: hasThicknessIssue
        ? partSuggestions(thicknessMismatch > 0 ? THICK_BRICKS : THIN_CONTOURS)
        : [],
      missingColors: b.missingColors || [],
      availableParents,
      freeStudsCount: bandStuds.length,
      freeStuds: bandStuds.slice(0, 8),
    });
  }

  // 排序：high > medium > low，同优先级按绝对偏差大小降序
  // 接缝类处方（seamBreach）在同优先级内永远排最前：它描述的是结构性散架风险，
  // 优先级高于同档的「宽度差 2 格」这类外观偏差。
  const prioWeight = { high: 3, medium: 2, low: 1 };
  prescriptions.sort((a, b) => {
    const pw = prioWeight[b.priority] - prioWeight[a.priority];
    if (pw !== 0) return pw;
    const sw = (b.seamBreach ? 1 : 0) - (a.seamBreach ? 1 : 0);
    if (sw !== 0) return sw;
    return Math.max(Math.abs(b.targetDeltaStuds), Math.abs(b.thicknessMismatch || 0) * 5)
      - Math.max(Math.abs(a.targetDeltaStuds), Math.abs(a.thicknessMismatch || 0) * 5);
  });

  return prescriptions;
}

// ------------------------------------------------------------------ 4.5) 整数格尺寸与顶/底正交图中央孔洞
function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

/** 把 solveDimensions 的浮点反解结果收敛成可直接搭建的整数格尺寸 */
export function solveToIntegerGrid(dimensionSolver, photoAspects = {}) {
  const t = dimensionSolver?.targets || {};
  const span = dimensionSolver?.modelSpan || {};
  const xStuds = clampInt(t.targetXStuds ?? span.xStuds ?? 8, 2, 96);
  const zStuds = clampInt(t.targetZStuds ?? span.zStuds ?? xStuds, 2, 96);
  const yPlates = clampInt(t.targetYPlates ?? span.yPlates ?? 9, 2, 480);
  return {
    xStuds,
    zStuds,
    yPlates,
    raw: {
      xStuds: t.targetXStuds ?? null,
      zStuds: t.targetZStuds ?? null,
      yPlates: t.targetYPlates ?? null,
      base: t.base ?? 'yPlates',
    },
    center: [xStuds / 2, zStuds / 2],
    evenCenterX: xStuds % 2 === 0,
    evenCenterZ: zStuds % 2 === 0,
    isSquare: xStuds === zStuds,
    sources: photoAspects.sources || dimensionSolver?.aspectRatios?.sources || {},
  };
}

/**
 * detectCentralHole：顶/底正交图的中央孔洞检测（镂空/笼状结构的核心证据）
 * 判据：① 中心窗口前景占比低（中央是背景/内腔）；② 由中心泛洪得到的背景连通块不触达包围盒边缘
 *       （触边说明是外轮廓凹陷而不是内部孔洞）；③ 孔洞横纵跨度与面积达到下限。
 * 同时给出四象限前景占比，用于 4 重旋转对称（radial-4）判定。
 */
export function detectCentralHole(maskInfo, opts = {}) {
  if (!maskInfo || !maskInfo.mask) return { present: false, reason: 'no-mask', photoId: opts.photoId ?? null };
  const { mask, w, h } = maskInfo;
  let minX = w, maxX = -1, minY = h, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const base = { photoId: opts.photoId ?? null, degraded: !!maskInfo.degraded };
  if (maxX < minX || maxY < minY) return { ...base, present: false, reason: 'empty-mask' };

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const cx = Math.round((minX + maxX) / 2);
  const cy = Math.round((minY + maxY) / 2);

  // ① 中心窗口前景占比
  const win = Math.max(3, Math.round(Math.min(bw, bh) * 0.18));
  let winFg = 0, winN = 0;
  for (let y = Math.max(minY, cy - win); y <= Math.min(maxY, cy + win); y++) {
    for (let x = Math.max(minX, cx - win); x <= Math.min(maxX, cx + win); x++) {
      winN++;
      if (mask[y * w + x]) winFg++;
    }
  }
  const centerFgRatio = winN ? winFg / winN : 0;

  // ② 由中心向外找背景种子，在包围盒内 4 邻域泛洪
  let seed = -1;
  const maxR = Math.max(bw, bh);
  outer: for (let r = 0; r <= maxR; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = cx + dx, y = cy + dy;
        if (x < minX || y < minY || x > maxX || y > maxY) continue;
        if (!mask[y * w + x]) { seed = y * w + x; break outer; }
      }
    }
  }

  // ③ 四象限前景占比（radial-4 判据）
  let q1 = 0, q2 = 0, q3 = 0, q4 = 0, fg = 0;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!mask[y * w + x]) continue;
      fg++;
      if (x >= cx && y <= cy) q1++;
      else if (x < cx && y <= cy) q2++;
      else if (x < cx && y > cy) q3++;
      else q4++;
    }
  }
  const qTotal = q1 + q2 + q3 + q4 || 1;
  const quadRatios = [+(q1 / qTotal).toFixed(3), +(q2 / qTotal).toFixed(3), +(q3 / qTotal).toFixed(3), +(q4 / qTotal).toFixed(3)];
  const maxQuadDiff = +(Math.max(...quadRatios) - Math.min(...quadRatios)).toFixed(3);
  const isRadial4 = maxQuadDiff < 0.08 && fg > 0;

  const common = {
    ...base,
    centerFgRatio: +centerFgRatio.toFixed(3),
    quadRatios,
    maxQuadDiff,
    isRadial4,
    bbox: { x: minX / w, y: minY / h, w: bw / w, h: bh / h },
    bboxAspect: +(bw / bh).toFixed(3),
  };

  if (seed < 0) return { ...common, present: false, reason: 'solid-center' };

  // 泛洪（限制在包围盒内）
  const n = w * h;
  const hole = new Uint8Array(n);
  const q = new Int32Array(n);
  let qh = 0, qt = 0;
  hole[seed] = 1;
  q[qt++] = seed;
  let hMinX = w, hMaxX = -1, hMinY = h, hMaxY = -1, holeCount = 0;
  let touchesEdge = false;
  while (qh < qt) {
    const cur = q[qh++];
    const x = cur % w, y = (cur / w) | 0;
    holeCount++;
    if (x < hMinX) hMinX = x;
    if (x > hMaxX) hMaxX = x;
    if (y < hMinY) hMinY = y;
    if (y > hMaxY) hMaxY = y;
    if (x === minX || x === maxX || y === minY || y === maxY) touchesEdge = true;
    const push = (nx, ny) => {
      if (nx < minX || ny < minY || nx > maxX || ny > maxY) return;
      const ni = ny * w + nx;
      if (mask[ni] || hole[ni]) return;
      hole[ni] = 1;
      q[qt++] = ni;
    };
    push(x - 1, y); push(x + 1, y); push(x, y - 1); push(x, y + 1);
  }

  const holeW = (hMaxX - hMinX + 1) / bw;
  const holeH = (hMaxY - hMinY + 1) / bh;
  const areaRatio = +(holeCount / (bw * bh)).toFixed(3);
  const present = !touchesEdge
    && centerFgRatio <= 0.55
    && holeW >= 0.12 && holeH >= 0.12
    && areaRatio >= 0.01;

  return {
    ...common,
    present,
    reason: present ? 'central-cavity' : (touchesEdge ? 'edge-connected-background' : 'solid-center'),
    holeWFrac: +holeW.toFixed(3),
    holeHFrac: +holeH.toFixed(3),
    areaRatio,
    touchesEdge,
    holeCenter: [((hMinX + hMaxX) / 2) / w, ((hMinY + hMaxY) / 2) / h],
  };
}

/** 汇总顶/底两个正交视角的孔洞结论（任一成立即视为中央镂空） */
export function pickHoleVerdict(topHole, bottomHole) {
  const cands = [topHole, bottomHole].filter(Boolean);
  if (!cands.length) return { present: false, reason: 'no-ortho-photo' };
  const hit = cands.find((c) => c.present);
  if (hit) {
    return {
      present: true,
      source: hit.photoId ?? null,
      wFrac: hit.holeWFrac,
      hFrac: hit.holeHFrac,
      areaRatio: hit.areaRatio,
      isRadial4: !!(topHole?.isRadial4 || bottomHole?.isRadial4),
    };
  }
  const fallback = cands[0];
  return { present: false, reason: fallback.reason || 'solid-center', isRadial4: !!(topHole?.isRadial4 || bottomHole?.isRadial4) };
}

