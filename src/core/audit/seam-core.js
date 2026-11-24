/**
 * @fileoverview 接缝断连与竖直通缝审计唯一核心（纯 JS，无 fs/DOM/network 依赖）。
 *
 * 统一 `structure-audit.js`（validate --seam-audit）与 `seam-symmetry.js`（convert-diagnose）的
 * 接缝算法、容差与窗口口径。
 */

export const SEAM_CORE_DEFAULTS = Object.freeze({
  window: 6,
  gap: 0.05,
  minOverlap: 0.5,
  throughRun: 6,
});

function boxOfEntry(entry) {
  if (!entry) return null;
  if (entry.box) return entry.box;
  if (typeof entry.x0 === 'number' && typeof entry.y0 === 'number' && typeof entry.z0 === 'number') {
    return entry;
  }
  return null;
}

/**
 * 枚举所有「水平侧面紧贴」的零件对。
 * 判据：X（或 Z）方向间隙 < gap，另一水平方向重叠 >= minOverlap，竖直方向重叠 >= minOverlap。
 * 同一接缝对按坐标低侧为 a、高侧为 b 规范排列，返回 [{ a, b, axis, k, u0, u1, ya0, ya1, yb0, yb1 }]。
 */
export function touchingSeamPairs(entries, opts = {}) {
  const gap = opts.gap ?? SEAM_CORE_DEFAULTS.gap;
  const minOverlap = opts.minOverlap ?? SEAM_CORE_DEFAULTS.minOverlap;
  const n = entries?.length || 0;
  const out = [];
  if (n < 2) return out;

  const CELL_XZ = 2;
  const CELL_Y = 4;
  const MAX_CELLS = 64;
  const grid = new Map();
  const cellRanges = new Array(n);
  const oversized = [];
  const boxes = new Array(n);

  for (let i = 0; i < n; i++) {
    const b = boxOfEntry(entries[i]);
    boxes[i] = b;
    if (!b) continue;
    const ix0 = Math.floor((b.x0 - gap) / CELL_XZ);
    const ix1 = Math.floor((b.x1 + gap) / CELL_XZ);
    const iy0 = Math.floor(b.y0 / CELL_Y);
    const iy1 = Math.floor(b.y1 / CELL_Y);
    const iz0 = Math.floor((b.z0 - gap) / CELL_XZ);
    const iz1 = Math.floor((b.z1 + gap) / CELL_XZ);
    const count = (ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (iz1 - iz0 + 1);
    if (count > MAX_CELLS || !Number.isFinite(count)) {
      oversized.push(i);
      continue;
    }
    cellRanges[i] = [ix0, ix1, iy0, iy1, iz0, iz1];
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let iz = iz0; iz <= iz1; iz++) {
          const key = `${ix},${iy},${iz}`;
          let bucket = grid.get(key);
          if (!bucket) { bucket = []; grid.set(key, bucket); }
          bucket.push(i);
        }
      }
    }
  }

  const stamp = new Int32Array(n).fill(-1);
  const testPair = (i, j) => {
    const A = entries[i], B = entries[j];
    const a = boxes[i], b = boxes[j];
    if (!a || !b) return;
    const oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    if (oy < minOverlap) return;
    const oz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
    const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    // 间隙必须确实紧贴：|gap| < 0.05 格，避免嵌套盒子被误判成接缝。
    const touchX = Math.abs(a.x1 - b.x0) < gap || Math.abs(b.x1 - a.x0) < gap;
    const touchZ = Math.abs(a.z1 - b.z0) < gap || Math.abs(b.z1 - a.z0) < gap;
    if (touchX && oz >= minOverlap) {
      const aLow = Math.abs(a.x1 - b.x0) <= Math.abs(b.x1 - a.x0) && (a.x0 + a.x1) <= (b.x0 + b.x1);
      const lowEntry = aLow ? A : B;
      const highEntry = aLow ? B : A;
      const lowBox = aLow ? a : b;
      const highBox = aLow ? b : a;
      const k = lowBox.x1;
      const u0 = Math.max(a.z0, b.z0);
      const u1 = Math.min(a.z1, b.z1);
      out.push({
        a: lowEntry.id,
        b: highEntry.id,
        axis: 'x',
        k,
        u0,
        u1,
        ya0: lowBox.y0,
        ya1: lowBox.y1,
        yb0: highBox.y0,
        yb1: highBox.y1,
      });
    }
    if (touchZ && ox >= minOverlap) {
      const aLow = Math.abs(a.z1 - b.z0) <= Math.abs(b.z1 - a.z0) && (a.z0 + a.z1) <= (b.z0 + b.z1);
      const lowEntry = aLow ? A : B;
      const highEntry = aLow ? B : A;
      const lowBox = aLow ? a : b;
      const highBox = aLow ? b : a;
      const k = lowBox.z1;
      const u0 = Math.max(a.x0, b.x0);
      const u1 = Math.min(a.x1, b.x1);
      out.push({
        a: lowEntry.id,
        b: highEntry.id,
        axis: 'z',
        k,
        u0,
        u1,
        ya0: lowBox.y0,
        ya1: lowBox.y1,
        yb0: highBox.y0,
        yb1: highBox.y1,
      });
    }
  };

  for (let i = 0; i < n; i++) {
    if (!boxes[i]) continue;
    const r = cellRanges[i];
    if (!r) {
      for (let j = i + 1; j < n; j++) {
        if (!boxes[j] || stamp[j] === i) continue;
        stamp[j] = i;
        testPair(i, j);
      }
      continue;
    }
    const [ix0, ix1, iy0, iy1, iz0, iz1] = r;
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        for (let iz = iz0; iz <= iz1; iz++) {
          const bucket = grid.get(`${ix},${iy},${iz}`);
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const j = bucket[k];
            if (j <= i || stamp[j] === i) continue;
            stamp[j] = i;
            testPair(i, j);
          }
        }
      }
    }
    for (let m = 0; m < oversized.length; m++) {
      const j = oversized[m];
      if (j <= i || stamp[j] === i) continue;
      stamp[j] = i;
      testPair(i, j);
    }
  }
  return out;
}

/**
 * 在 [lo, hi] 片窗口内对真实物理连接图 adj 做 BFS，返回 a -> b 的最少跳数（不可达返回 null）。
 * 支持 SNOT 侧挂件跨缝：所有零件均以其 3D 包围盒竖直区间 [y0, y1] 判断是否落入 [lo, hi]，
 * 只要实体在局部高度带内有交集，即可通过 adj 中的侧凸点/插销/夹口边跨过接缝。
 */
export function localHopsInWindow(parts, adj, a, b, lo, hi) {
  if (!adj || a === undefined || b === undefined) return null;
  let boxById;
  if (parts instanceof Map) {
    boxById = parts;
  } else {
    boxById = new Map();
    for (const p of parts || []) {
      const bx = boxOfEntry(p);
      if (p?.id !== undefined && bx) boxById.set(p.id, bx);
    }
  }
  const inWin = (id) => {
    const bx = boxById.get(id);
    if (!bx) return false;
    return bx.y1 >= lo - 1e-9 && bx.y0 <= hi + 1e-9;
  };
  if (!inWin(a) || !inWin(b)) return null;
  if (a === b) return 0;

  const q = [[a, 0]];
  const seen = new Set([a]);
  for (let head = 0; head < q.length; head++) {
    const [cur, d] = q[head];
    const nbs = adj.get(cur);
    if (!nbs) continue;
    for (const nb of nbs) {
      if (seen.has(nb) || !inWin(nb)) continue;
      if (nb === b) return d + 1;
      seen.add(nb);
      q.push([nb, d + 1]);
    }
  }
  return null;
}

/**
 * `seam-disconnected`：在 [min(yA,yB) - window, max(yA,yB) + window] 局部窗口内 A 到 B 走不通。
 * 每条结果附带 `localPathHops`（窗口内不可达为 `null`；若指定 `opts.maxHops` 且跳数超过阈值则为具体跳数）。
 */
export function seamDisconnected(entries, adj, pairs, opts = {}) {
  const out = [];
  const list = pairs || touchingSeamPairs(entries, opts);
  if (!list.length || !entries?.length) return out;

  const win = opts.window ?? SEAM_CORE_DEFAULTS.window;
  const gap = opts.gap ?? SEAM_CORE_DEFAULTS.gap;
  const groundY = opts.groundY !== undefined ? opts.groundY : null;
  const maxHops = opts.maxHops ?? null;

  const n = entries.length;
  const idToIdx = new Map();
  const y0Arr = new Float64Array(n);
  const y1Arr = new Float64Array(n);
  const hasBox = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    idToIdx.set(entries[i].id, i);
    const b = boxOfEntry(entries[i]);
    if (b) { hasBox[i] = 1; y0Arr[i] = b.y0; y1Arr[i] = b.y1; }
  }

  const adjIdx = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const nbs = adj?.get(entries[i].id);
    if (!nbs) continue;
    for (const nbId of nbs) {
      const j = idToIdx.get(nbId);
      if (j !== undefined && j !== i) adjIdx[i].push(j);
    }
  }

  // 预计算全局连通分量：全局都不连通的 pair 无需做局部窗口 BFS
  const compId = new Int32Array(n).fill(-1);
  let nextComp = 0;
  const compQueue = [];
  for (let i = 0; i < n; i++) {
    if (compId[i] !== -1) continue;
    compId[i] = nextComp;
    compQueue.push(i);
    let qh = 0;
    while (qh < compQueue.length) {
      const cur = compQueue[qh++];
      const nbs = adjIdx[cur];
      for (let k = 0; k < nbs.length; k++) {
        const nb = nbs[k];
        if (compId[nb] === -1) { compId[nb] = nextComp; compQueue.push(nb); }
      }
    }
    compQueue.length = 0;
    nextComp++;
  }

  const seenPair = new Set();
  const touchesGround = (idx) => groundY !== null && hasBox[idx] && Math.abs(y0Arr[idx] - groundY) < gap;
  const visitStamp = new Int32Array(n);
  let stamp = 0;
  const bfsQueue = [];
  const bfsDist = new Int32Array(n);

  for (const p of list) {
    const pairTag = p.a < p.b ? `${p.a}|${p.b}|${p.axis}` : `${p.b}|${p.a}|${p.axis}`;
    if (seenPair.has(pairTag)) continue;
    seenPair.add(pairTag);

    const idxA = idToIdx.get(p.a);
    const idxB = idToIdx.get(p.b);
    if (idxA === undefined || idxB === undefined) continue;
    if (touchesGround(idxA) && touchesGround(idxB)) continue;

    const lo = Math.min(p.ya0, p.yb0) - win;
    const hi = Math.max(p.ya1, p.yb1) + win;
    if (!hasBox[idxA] || y1Arr[idxA] < lo - 1e-9 || y0Arr[idxA] > hi + 1e-9) continue;
    if (!hasBox[idxB] || y1Arr[idxB] < lo - 1e-9 || y0Arr[idxB] > hi + 1e-9) continue;
    if (idxA === idxB) continue;

    if (compId[idxA] !== compId[idxB]) {
      out.push({ ...p, localPathHops: null });
      continue;
    }

    stamp++;
    visitStamp[idxA] = stamp;
    bfsQueue.length = 0;
    bfsQueue.push(idxA);
    bfsDist[idxA] = 0;
    let qh = 0;
    let hops = null;
    while (qh < bfsQueue.length && hops === null) {
      const cur = bfsQueue[qh++];
      const d = bfsDist[cur];
      const nbs = adjIdx[cur];
      for (let k = 0; k < nbs.length; k++) {
        const nb = nbs[k];
        if (visitStamp[nb] === stamp) continue;
        if (!hasBox[nb] || y1Arr[nb] < lo - 1e-9 || y0Arr[nb] > hi + 1e-9) continue;
        if (nb === idxB) { hops = d + 1; break; }
        visitStamp[nb] = stamp;
        bfsDist[nb] = d + 1;
        bfsQueue.push(nb);
      }
    }
    if (hops === null || (maxHops !== null && hops > maxHops)) {
      out.push({ ...p, localPathHops: hops });
    }
  }
  return out;
}

/**
 * `vertical-through-seam`：同一垂直平面 x=k（或 z=k）上两侧都有件紧贴，但连续 >= throughRun 片高度内
 * 在该缝段及上下 ±1 片内均无横跨该平面的拉结件。
 * 每条返回 { axis, k, y0, y1, height, parts }。
 */
export function verticalThroughSeams(entries, pairs, opts = {}) {
  const findings = [];
  const list = pairs || touchingSeamPairs(entries, opts);
  if (!list.length || !entries?.length) return findings;

  const throughRun = opts.throughRun ?? opts.minHeight ?? SEAM_CORE_DEFAULTS.throughRun;
  const gap = opts.gap ?? SEAM_CORE_DEFAULTS.gap;
  const groundY = opts.groundY !== undefined ? opts.groundY : null;

  const boxOf = new Map();
  const upOf = new Map();
  for (const e of entries) {
    const b = boxOfEntry(e);
    if (e?.id !== undefined && b) {
      boxOf.set(e.id, b);
      upOf.set(e.id, e.up || e.part?.up || '+y');
    }
  }
  const isBeddingPlanePair = (axis, idA, idB) => {
    const uA = String(upOf.get(idA) || '+y');
    const uB = String(upOf.get(idB) || '+y');
    return (axis === 'z' && (uA === '+z' || uA === '-z') && (uB === '+z' || uB === '-z'))
      || (axis === 'x' && (uA === '+x' || uA === '-x') && (uB === '+x' || uB === '-x'));
  };
  const touchesGround = (id) => {
    if (groundY === null) return false;
    const b = boxOf.get(id);
    return Boolean(b) && Math.abs(b.y0 - groundY) < gap;
  };

  const byPlane = new Map();
  for (const p of list) {
    if (isBeddingPlanePair(p.axis, p.a, p.b)) continue;
    if (touchesGround(p.a) && touchesGround(p.b)) continue;
    const key = `${p.axis}@${p.k.toFixed(3)}`;
    let segs = byPlane.get(key);
    if (!segs) { segs = []; byPlane.set(key, segs); }
    const lo = Math.max(p.ya0, p.yb0);
    const hi = Math.min(p.ya1, p.yb1);
    if (hi > lo) {
      const ba = boxOf.get(p.a), bb = boxOf.get(p.b);
      const u0 = typeof p.u0 === 'number'
        ? p.u0
        : (ba && bb ? (p.axis === 'x' ? Math.max(ba.z0, bb.z0) : Math.max(ba.x0, bb.x0)) : -Infinity);
      const u1 = typeof p.u1 === 'number'
        ? p.u1
        : (ba && bb ? (p.axis === 'x' ? Math.min(ba.z1, bb.z1) : Math.min(ba.x1, bb.x1)) : Infinity);
      segs.push({ y0: lo, y1: hi, u0, u1, a: p.a, b: p.b });
    }
  }
  if (!byPlane.size) return findings;

  const planeInfo = [];
  for (const key of byPlane.keys()) {
    const [axis, ko] = key.split('@');
    planeInfo.push({ key, axis, k: Number(ko) });
  }
  const xPlanes = planeInfo.filter((p) => p.axis === 'x').sort((a, b) => a.k - b.k);
  const zPlanes = planeInfo.filter((p) => p.axis === 'z').sort((a, b) => a.k - b.k);
  const crossersByPlane = new Map();
  const lowerBoundPlane = (arr, target) => {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].k <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  for (const e of entries) {
    const b = boxOfEntry(e);
    if (!b) continue;
    if (xPlanes.length && b.x1 - b.x0 > 0.2) {
      const start = lowerBoundPlane(xPlanes, b.x0 + 0.1);
      for (let i = start; i < xPlanes.length && xPlanes[i].k < b.x1 - 0.1; i++) {
        const key = xPlanes[i].key;
        let arr = crossersByPlane.get(key);
        if (!arr) { arr = []; crossersByPlane.set(key, arr); }
        arr.push({ y0: b.y0, y1: b.y1, u0: b.z0, u1: b.z1 });
      }
    }
    if (zPlanes.length && b.z1 - b.z0 > 0.2) {
      const start = lowerBoundPlane(zPlanes, b.z0 + 0.1);
      for (let i = start; i < zPlanes.length && zPlanes[i].k < b.z1 - 0.1; i++) {
        const key = zPlanes[i].key;
        let arr = crossersByPlane.get(key);
        if (!arr) { arr = []; crossersByPlane.set(key, arr); }
        arr.push({ y0: b.y0, y1: b.y1, u0: b.x0, u1: b.x1 });
      }
    }
  }

  for (const [key, segs] of byPlane) {
    const [axis, ko] = key.split('@');
    const k = Number(ko);
    const crossers = crossersByPlane.get(key) || [];
    const sorted = [...segs].sort((a, b) => (a.u0 - b.u0) || (a.u1 - b.u1));
    const uGroups = [];
    for (const seg of sorted) {
      const last = uGroups[uGroups.length - 1];
      if (last && seg.u0 <= last.u1 + gap) {
        last.u1 = Math.max(last.u1, seg.u1);
        last.segs.push(seg);
      } else {
        uGroups.push({ u0: seg.u0, u1: seg.u1, segs: [seg] });
      }
    }

    for (const grp of uGroups) {
      const gSegs = grp.segs;
      const crossing = (y0, y1) => crossers.some((c) =>
        c.y1 > y0 && c.y0 < y1 && Math.min(c.u1, grp.u1) - Math.max(c.u0, grp.u0) > gap
      );
      const marks = [...new Set(gSegs.flatMap((s) => [s.y0, s.y1]))].sort((x, y) => x - y);
      let runStart = null, runEnd = null, runParts = new Set();
      const flush = () => {
        if (runStart !== null && runEnd - runStart >= throughRun - 1e-9) {
          const clampedMonolith = [...runParts].some((tid) => {
            const tb = boxOf.get(tid);
            if (!tb || tb.y0 > runStart + 1e-6 || tb.y1 < runEnd - 1e-6) return false;
            return crossing(tb.y0 - 1, tb.y0 + 1) && crossing(tb.y1 - 1, tb.y1 + 1);
          });
          if (!clampedMonolith) {
            findings.push({
              axis,
              k,
              y0: runStart,
              y1: runEnd,
              height: runEnd - runStart,
              parts: [...runParts].sort(),
            });
          }
        }
        runStart = null; runEnd = null; runParts = new Set();
      };
      for (let i = 0; i + 1 < marks.length; i++) {
        const y0 = marks[i], y1 = marks[i + 1];
        if (!(y1 > y0 + 1e-9)) continue;
        const covered = gSegs.filter((s) => s.y0 <= y0 + 1e-9 && s.y1 >= y1 - 1e-9);
        if (!covered.length) { flush(); continue; }
        if (crossing(y0 - 1, y1 + 1)) { flush(); continue; }
        if (runStart === null || Math.abs(y0 - runEnd) > 1e-6) runStart = y0;
        runEnd = y1;
        for (const s of covered) { runParts.add(s.a); runParts.add(s.b); }
      }
      flush();
    }
  }

  findings.sort((a, b) => a.y0 - b.y0 || a.axis.localeCompare(b.axis) || a.k - b.k);
  return findings;
}
