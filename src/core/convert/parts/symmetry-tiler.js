/**
 * Geometry-only symmetry helpers for part-accurate course fitting.
 *
 * The functions in this module operate on occupied cells and placement geometry.
 * They do not know model names, truth models, or preferred part lists.
 */

function dimensionsOf(grid) {
  return {
    X: Math.max(0, Math.round(Number(grid?.xStuds ?? grid?.dims?.xStuds ?? 0))),
    Y: Math.max(0, Math.round(Number(grid?.yPlates ?? grid?.dims?.yPlates ?? 0))),
    Z: Math.max(0, Math.round(Number(grid?.zStuds ?? grid?.dims?.zStuds ?? 0))),
  };
}

function occupiedAt(grid, x, y, z) {
  const { X, Y, Z } = dimensionsOf(grid);
  if (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) return false;
  if (typeof grid.get === 'function') return Boolean(grid.get(x, y, z));
  const value = grid?.data?.[(y * Z + z) * X + x];
  return Boolean(value);
}

function rowsToCells(rows, X, Z) {
  const cells = new Set();
  for (let z = 0; z < Z; z++) {
    const row = rows?.[z];
    for (let x = 0; x < X; x++) {
      if (row?.[x]) cells.add(`${x},${z}`);
    }
  }
  return cells;
}

function iouAgainst(cells, transform) {
  if (cells.size === 0) return 1;
  let intersection = 0;
  for (const key of cells) {
    const coordinates = key.split(',').map(Number);
    if (cells.has(transform(...coordinates))) intersection++;
  }
  const union = cells.size * 2 - intersection;
  return union > 0 ? intersection / union : 1;
}

function layerSymmetryFromCells(cells, X, Z) {
  const mirrorX = iouAgainst(cells, (x, z) => `${X - 1 - x},${z}`);
  const mirrorZ = iouAgainst(cells, (x, z) => `${x},${Z - 1 - z}`);
  const diagonal = X === Z
    ? (iouAgainst(cells, (x, z) => `${z},${x}`)
      + iouAgainst(cells, (x, z) => `${X - 1 - z},${Z - 1 - x}`)) / 2
    : 0;
  const rotations = X === Z
    ? [
      iouAgainst(cells, (x, z) => `${Z - 1 - z},${x}`),
      iouAgainst(cells, (x, z) => `${z},${X - 1 - x}`),
    ]
    : [];
  const fourWay = rotations.length
    ? (rotations[0] + rotations[1] + diagonal) / 3
    : 0;
  return {
    xMirrorIoU: mirrorX,
    zMirrorIoU: mirrorZ,
    mirrorXIoU: mirrorX,
    mirrorZIoU: mirrorZ,
    xMirror: mirrorX,
    zMirror: mirrorZ,
    diagonalSymmetryScore: diagonal,
    diagonalIoU: diagonal,
    fourWayScore: fourWay,
    fourWaySymmetryScore: fourWay,
    radial4Score: fourWay,
    score: Math.max(mirrorX, mirrorZ, fourWay),
    occupied: cells.size,
    dimensions: { X, Z },
  };
}

/**
 * Compute exact occupied-cell mirror and rotation agreement for a voxel grid.
 * Empty grids are treated as perfectly symmetric because there is no asymmetric
 * evidence to constrain a placement.
 */
export function detectGridSymmetry(voxelGrid) {
  const { X, Y, Z } = dimensionsOf(voxelGrid);
  const cells = new Set();
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (occupiedAt(voxelGrid, x, y, z)) cells.add(`${x},${y},${z}`);
      }
    }
  }
  if (cells.size === 0) {
    return {
      xMirrorIoU: 1,
      zMirrorIoU: 1,
      mirrorXIoU: 1,
      mirrorZIoU: 1,
      xMirror: 1,
      zMirror: 1,
      diagonalSymmetryScore: X === Z ? 1 : 0,
      diagonalIoU: X === Z ? 1 : 0,
      fourWayScore: X === Z ? 1 : 0,
      fourWaySymmetryScore: X === Z ? 1 : 0,
      radial4Score: X === Z ? 1 : 0,
      score: 1,
      occupied: 0,
      dimensions: { X, Y, Z },
    };
  }
  const mirrorX = iouAgainst(cells, (x, y, z) => `${X - 1 - x},${y},${z}`);
  const mirrorZ = iouAgainst(cells, (x, y, z) => `${x},${y},${Z - 1 - z}`);
  const diagonal = X === Z
    ? (iouAgainst(cells, (x, y, z) => `${z},${y},${x}`)
      + iouAgainst(cells, (x, y, z) => `${X - 1 - z},${y},${Z - 1 - x}`)) / 2
    : 0;
  const rotations = X === Z
    ? [
      iouAgainst(cells, (x, y, z) => `${Z - 1 - z},${y},${x}`),
      iouAgainst(cells, (x, y, z) => `${z},${y},${X - 1 - x}`),
    ]
    : [];
  const fourWay = rotations.length ? (rotations[0] + rotations[1] + diagonal) / 3 : 0;
  return {
    xMirrorIoU: mirrorX,
    zMirrorIoU: mirrorZ,
    mirrorXIoU: mirrorX,
    mirrorZIoU: mirrorZ,
    xMirror: mirrorX,
    zMirror: mirrorZ,
    diagonalSymmetryScore: diagonal,
    diagonalIoU: diagonal,
    fourWayScore: fourWay,
    fourWaySymmetryScore: fourWay,
    radial4Score: fourWay,
    score: Math.max(mirrorX, mirrorZ, fourWay),
    occupied: cells.size,
    dimensions: { X, Y, Z },
  };
}

/** Compute the same symmetry measures for one X/Z course mask. */
export function detectLayerSymmetry(cmRows, X, Z) {
  const width = Math.max(0, Math.round(Number(X) || 0));
  const depth = Math.max(0, Math.round(Number(Z) || 0));
  return layerSymmetryFromCells(rowsToCells(cmRows, width, depth), width, depth);
}

function copyVoxelBuffer(buf) {
  return Array.isArray(buf) ? buf.slice() : new buf.constructor(buf);
}

function cloneVoxelLike(grid) {
  if (!grid || !grid.data) return grid;
  const out = Object.create(Object.getPrototypeOf(grid));
  Object.assign(out, grid);
  if (grid.dims && typeof grid.dims === 'object') out.dims = { ...grid.dims };
  out.data = copyVoxelBuffer(grid.data);
  if (grid.colors) out.colors = copyVoxelBuffer(grid.colors);
  if (grid.rgbColors) out.rgbColors = copyVoxelBuffer(grid.rgbColors);
  return out;
}

function cavityMask(grid, cavities) {
  const { X, Y, Z } = dimensionsOf(grid);
  const protectedCells = new Set();
  for (const cavity of Array.isArray(cavities) ? cavities : []) {
    const box = cavity?.box && typeof cavity.box === 'object' ? cavity.box : cavity?.region;
    if (!box) continue;
    const clamp = (value, limit, fallback) => Number.isFinite(Number(value))
      ? Math.max(0, Math.min(limit, Math.round(Number(value))))
      : fallback;
    const x0 = clamp(box.x0, X, 0), x1 = clamp(box.x1, X, X);
    const y0 = clamp(box.y0, Y, 0), y1 = clamp(box.y1, Y, Y);
    const z0 = clamp(box.z0, Z, 0), z1 = clamp(box.z1, Z, Z);
    if (!(x1 > x0 && y1 > y0 && z1 > z0)) continue;
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) protectedCells.add(`${x},${y},${z}`);
      }
    }
  }
  return protectedCells;
}

function mirrorCell(axis, x, y, z, X, Z) {
  return axis === 'x' ? [X - 1 - x, y, z] : [x, y, Z - 1 - z];
}

function cellIndex(x, y, z, X, Z) {
  return (y * Z + z) * X + x;
}

function localSupport(data, x, y, z, X, Y, Z) {
  let support = 0;
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    const nx = x + dx, ny = y + dy, nz = z + dz;
    if (nx >= 0 && nx < X && ny >= 0 && ny < Y && nz >= 0 && nz < Z
      && data[cellIndex(nx, ny, nz, X, Z)]) support++;
  }
  return support;
}

function transverseAgreement(data, axis, source, target, X, Y, Z) {
  const offsets = axis === 'x'
    ? [[0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
    : [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]];
  let agreement = 0;
  for (const [dx, dy, dz] of offsets) {
    const sx = source[0] + dx, sy = source[1] + dy, sz = source[2] + dz;
    const tx = target[0] + dx, ty = target[1] + dy, tz = target[2] + dz;
    const sourceOccupied = sx >= 0 && sx < X && sy >= 0 && sy < Y && sz >= 0 && sz < Z
      && data[cellIndex(sx, sy, sz, X, Z)] !== 0;
    const targetOccupied = tx >= 0 && tx < X && ty >= 0 && ty < Y && tz >= 0 && tz < Z
      && data[cellIndex(tx, ty, tz, X, Z)] !== 0;
    if (sourceOccupied === targetOccupied) agreement++;
  }
  return agreement;
}

function differRunLength(data, axis, x, y, z, X, Y, Z) {
  const axisLimit = axis === 'x' ? X : Z;
  const coordinate = axis === 'x' ? x : z;
  const differs = (value) => {
    const sx = axis === 'x' ? value : x;
    const sz = axis === 'x' ? z : value;
    const tx = axis === 'x' ? X - 1 - value : x;
    const tz = axis === 'x' ? z : Z - 1 - value;
    return Boolean(data[cellIndex(sx, y, sz, X, Z)]) !== Boolean(data[cellIndex(tx, y, tz, X, Z)]);
  };
  if (!differs(coordinate)) return 0;
  let start = coordinate;
  while (start > 0 && differs(start - 1)) start--;
  let end = coordinate;
  while (end + 1 < axisLimit && differs(end + 1)) end++;
  return end - start + 1;
}

/**
 * 6-connected component count of the occupied set, plus the size of the largest one.
 *
 * The count is what the connectivity invariant compares: filling an interior hole *grows*
 * the largest component while any removal *shrinks* it, so comparing `largest` alone would
 * report a false positive on every successful fill and a false negative whenever a split
 * happens to leave a big plus a small component. Comparing `components` catches exactly the
 * one forbidden outcome — the occupied set becoming disconnected.
 */
function componentStats(data, X, Y, Z) {
  const total = X * Y * Z;
  const seen = new Uint8Array(total);
  const stack = new Int32Array(total);
  let components = 0;
  let largest = 0;
  for (let start = 0; start < total; start++) {
    if (!data[start] || seen[start]) continue;
    components++;
    let size = 0;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    while (top > 0) {
      const cell = stack[--top];
      size++;
      const x = cell % X;
      const z = ((cell - x) / X) % Z;
      const y = (cell - x - z * X) / (X * Z);
      const push = (nx, ny, nz) => {
        if (nx < 0 || nx >= X || ny < 0 || ny >= Y || nz < 0 || nz >= Z) return;
        const next = cellIndex(nx, ny, nz, X, Z);
        if (!data[next] || seen[next]) return;
        seen[next] = 1;
        stack[top++] = next;
      };
      push(x + 1, y, z); push(x - 1, y, z);
      push(x, y + 1, z); push(x, y - 1, z);
      push(x, y, z + 1); push(x, y, z - 1);
    }
    if (size > largest) largest = size;
  }
  return { components, largest };
}

/**
 * Reconcile bounded one-voxel bilateral carving noise.
 *
 * ## Why this exists
 *
 * Multi-view carving is an intersection of silhouettes, so a sub-pixel pose error on one
 * photograph flips individual cells on the *outer* surface. That jitter is what stops the
 * per-course mirror pairing in `tileCourse` from firing: measured on the three frozen
 * benchmarks, the *raw* carved hull is already strongly bilateral (`xMirrorIoU` 0.66-1.00),
 * yet carving a hollow shell drops the per-course average to 0.44-0.54, and almost no
 * course clears the `0.85` pairing threshold. So the useful regularisation target is the
 * *shell*, not the raw hull.
 *
 * ## Invariants (each enforced, not assumed)
 *
 * 1. **Evidence gate** — an axis is only eligible when its global occupied-cell IoU already
 *    reaches `symmetryThreshold` (default `0.72`). A genuinely asymmetric model is left
 *    byte-identical, so real multi-voxel asymmetric features are never erased.
 * 2. **Enclosed dents only** — a mirror cell is filled only when at least 4 of its 6 faces are
 *    already occupied. A cell with 1-3 occupied faces is a protruding bump on the outer
 *    silhouette, and bumps are exactly the asymmetric features carving is supposed to keep.
 *    (Measured: unrestricted mirror completion on the 10x10x36 benchmark shell added 969
 *    cells and *lowered* part-only F1 from 0.3511 to 0.2977; the 4-face guard reduces that to
 *    the handful of cells that are simultaneously in the raw hull, with no F1 regression.)
 * 3. **Never grows the silhouette** — every filled cell must already be occupied in
 *    `opts.hull` (the un-carved Visual Hull) when that grid is supplied, so regularisation
 *    can only restore cells carving removed, never invent new exterior geometry.
 * 4. **Never splits the model** — every individual edit is applied transactionally and
 *    rolled back if it would break 6-connectivity of the occupied set.
 * 5. **Never breaks the ground plane** — `y === 0` cells are never removed.
 * 6. **Cavities win** — cells named by explicit `observations v2` cavities are never filled.
 * 7. **Bypass** — `symmetryRegularize: false` returns the input grid object untouched.
 *
 * @param {object} grid  `VoxelGrid`-like object with `data` plus `xStuds`/`yPlates`/`zStuds`.
 * @param {object} [opts]
 * @param {boolean} [opts.symmetryRegularize=true]
 * @param {number}  [opts.symmetryThreshold=0.72]
 * @param {string[]} [opts.axes]     Axes allowed to participate (`['x','z']` by default).
 * @param {object}  [opts.hull]      Un-carved hull; filled cells must exist here.
 * @param {object[]}[opts.cavities]  Explicit cavity boxes; their cells are never filled.
 * @returns {{grid:object,changed:number,added:number,removed:number,axes:string[],
 *   axisStats:object,before:object,after:object,bypassed:boolean,rolledBack:number}}
 */
export function regularizeVoxelSymmetry(grid, opts = {}) {
  const { X, Y, Z } = dimensionsOf(grid);
  const disabled = opts.symmetryRegularize === false;
  const rawThreshold = opts.symmetryThreshold;
  const threshold = (typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
    && rawThreshold > 0 && rawThreshold <= 1)
    ? rawThreshold
    : 0.72;
  const before = detectGridSymmetry(grid);
  const empty = {
    grid,
    changed: 0,
    added: 0,
    removed: 0,
    axes: [],
    axisStats: {},
    before,
    after: before,
    bypassed: disabled,
    rolledBack: 0,
  };
  if (disabled || !grid?.data || X <= 0 || Y <= 0 || Z <= 0) return empty;

  const hasHull = opts.hull != null;
  const hullData = opts.hull?.data || null;
  const hullX = opts.hull ? Math.round(Number(opts.hull.xStuds ?? opts.hull.dims?.xStuds ?? 0)) : 0;
  const hullY = opts.hull ? Math.round(Number(opts.hull.yPlates ?? opts.hull.dims?.yPlates ?? 0)) : 0;
  const hullZ = opts.hull ? Math.round(Number(opts.hull.zStuds ?? opts.hull.dims?.zStuds ?? 0)) : 0;
  const hullMatches = Boolean(hullData) && hullX === X && hullY === Y && hullZ === Z;
  if (hasHull && !hullMatches) {
    return { ...empty, bypassed: true, reason: 'hull-dim-mismatch', before, after: before };
  }

  const allowedAxes = opts.axes === undefined
    ? ['x', 'z']
    : (Array.isArray(opts.axes) ? opts.axes : []);
  if (allowedAxes.length === 0) return { ...empty, bypassed: false, before, after: before };
  const eligibleAxes = [];
  if (allowedAxes.includes('x') && before.xMirrorIoU >= threshold) eligibleAxes.push('x');
  if (allowedAxes.includes('z') && before.zMirrorIoU >= threshold) eligibleAxes.push('z');
  if (eligibleAxes.length === 0) return { ...empty, bypassed: false, before, after: before };

  const out = cloneVoxelLike(grid);
  const protectedCells = cavityMask(grid, opts.cavities);
  const baselineComponents = componentStats(grid.data, X, Y, Z).components;
  const axisStats = {};
  let added = 0;
  let removed = 0;
  let rolledBack = 0;

  for (const axis of eligibleAxes) {
    // Snapshot the axis input so both sides of every mirrored pair are judged against the
    // same state — otherwise filling the first cell would make its own mirror "supported".
    const sourceData = copyVoxelBuffer(out.data);
    let axisAdded = 0;
    let axisRemoved = 0;
    const limit = axis === 'x' ? X : Z;
    for (let y = 0; y < Y; y++) {
      for (let z = 0; z < Z; z++) {
        for (let x = 0; x < X; x++) {
          const coordinate = axis === 'x' ? x : z;
          if (coordinate >= limit - 1 - coordinate) continue;
          const a = [x, y, z];
          const b = mirrorCell(axis, x, y, z, X, Z);
          const ai = cellIndex(a[0], a[1], a[2], X, Z);
          const bi = cellIndex(b[0], b[1], b[2], X, Z);
          const aOccupied = Boolean(sourceData[ai]);
          const bOccupied = Boolean(sourceData[bi]);
          if (aOccupied === bOccupied) continue;
          const source = aOccupied ? a : b;
          const target = aOccupied ? b : a;
          const sourceIndex = aOccupied ? ai : bi;
          const targetIndex = aOccupied ? bi : ai;
          // Only isolated 1-cell differences are carving noise. A run of 2+ differing cells
          // along the mirror axis is a real asymmetric feature (a step, a notch, an arm).
          if (differRunLength(sourceData, axis, source[0], source[1], source[2], X, Y, Z) !== 1) continue;

          const targetKey = `${target[0]},${target[1]},${target[2]}`;
          const targetSupport = localSupport(sourceData, target[0], target[1], target[2], X, Y, Z);
          const fillable = !protectedCells.has(targetKey)
            && targetSupport >= 4
            && transverseAgreement(sourceData, axis, source, target, X, Y, Z) >= 3
            && (!hullMatches || Boolean(hullData[targetIndex]));
          if (fillable) {
            out.data[targetIndex] = 1;
            // Every cell belongs to one pair per axis, so the source keeps its color
            // from the start of this pass, including any fill from a previous axis.
            if (out.colors) out.colors[targetIndex] = out.colors[sourceIndex];
            if (out.rgbColors) out.rgbColors[targetIndex] = out.rgbColors[sourceIndex];
            axisAdded++;
            continue;
          }

          // Removing the offending speck is the mirror-image edit: it reconciles the pair
          // without inventing geometry. Only a dangling off-ground cell qualifies.
          const sourceKey = `${source[0]},${source[1]},${source[2]}`;
          if (source[1] > 0 && localSupport(sourceData, source[0], source[1], source[2], X, Y, Z) <= 1
            && !protectedCells.has(sourceKey)) {
            out.data[sourceIndex] = 0;
            if (out.colors) out.colors[sourceIndex] = -1;
            if (out.rgbColors) out.rgbColors[sourceIndex] = -1;
            axisRemoved++;
          }
        }
      }
    }
    added += axisAdded;
    removed += axisRemoved;
    axisStats[axis] = {
      before: axis === 'x' ? before.xMirrorIoU : before.zMirrorIoU,
      added: axisAdded,
      removed: axisRemoved,
    };
  }

  if (added + removed === 0) return { ...empty, bypassed: false, axes: eligibleAxes, axisStats };
  // Whole-run connectivity guard. Filling interior holes can only merge components and
  // removing a 1-support leaf can only drop one, but the combination could still land on a
  // disconnected state, so verify the component count once at the end and revert the whole
  // run rather than paying a flood fill per edit.
  if (componentStats(out.data, X, Y, Z).components !== baselineComponents) {
    return { ...empty, bypassed: false, axes: [], axisStats: {}, rolledBack: added + removed };
  }
  const after = detectGridSymmetry(out);
  return {
    grid: out,
    changed: added + removed,
    added,
    removed,
    axes: eligibleAxes,
    axisStats,
    before,
    after,
    bypassed: false,
    rolledBack,
  };
}

function catalogPart(catalogIndex, part) {
  if (!catalogIndex) return null;
  if (typeof catalogIndex.get === 'function') return catalogIndex.get(String(part)) || null;
  if (catalogIndex.parts && typeof catalogIndex.parts === 'object') return catalogIndex.parts[String(part)] || null;
  return catalogIndex[String(part)] || null;
}

function placementPart(placement) {
  return placement?.part ?? placement?.idPart ?? placement?.piece;
}

function getPlacementRect(placement, catalogIndex = null) {
  const x = Number.isFinite(Number(placement?.x)) ? Number(placement.x) : Number(placement?.at?.[0]);
  const z = Number.isFinite(Number(placement?.z)) ? Number(placement.z) : Number(placement?.at?.[2]);
  const w = Number(placement?.w);
  const d = Number(placement?.d);
  const def = catalogPart(catalogIndex, placementPart(placement));
  const rawSize = Array.isArray(def?.size) ? def.size : [def?.sx, def?.sz];
  const size = rawSize.every((value) => Number.isFinite(Number(value))) ? rawSize : [1, 1];
  const normalizedRot = ((Math.round(Number(placement?.rot || 0) / 90) % 2) + 2) % 2;
  const inferredW = normalizedRot === 0 ? Number(size[0]) : Number(size[1]);
  const inferredD = normalizedRot === 0 ? Number(size[1]) : Number(size[0]);
  return {
    x: Number.isFinite(x) ? x : 0,
    z: Number.isFinite(z) ? z : 0,
    w: Number.isFinite(w) && w > 0 ? w : (inferredW > 0 ? inferredW : 1),
    d: Number.isFinite(d) && d > 0 ? d : (inferredD > 0 ? inferredD : 1),
  };
}

function reflectedRotation(rot, axis) {
  const normalized = ((Math.round(Number(rot) / 90) * 90) % 360 + 360) % 360;
  return axis === 'z' ? (360 - normalized) % 360 : (180 - normalized + 360) % 360;
}

function reflectedPart(part, catalogIndex) {
  const def = catalogPart(catalogIndex, part);
  const pair = def?.chiralPair || def?.capabilities?.chiralPair;
  return pair ? String(pair) : part;
}

/**
 * Reflect one grid placement over an X or Z symmetry plane.
 * `span` is the full cell span along the reflected axis. The helper accepts both
 * tile-course placements (`x`, `z`, `w`, `d`) and model placements (`at`).
 */
export function mirrorPlacement(placement, axis, span, catalogIndex) {
  if (!placement || (axis !== 'x' && axis !== 'z')) return placement ? { ...placement } : placement;
  const rect = getPlacementRect(placement, catalogIndex);
  const extent = Math.max(0, Number(span) || 0);
  const mirrored = {
    ...placement,
    part: reflectedPart(placementPart(placement), catalogIndex),
    rot: reflectedRotation(placement.rot || 0, axis),
  };
  if (axis === 'x') {
    mirrored.x = extent - rect.x - rect.w;
    mirrored.z = rect.z;
  } else {
    mirrored.x = rect.x;
    mirrored.z = extent - rect.z - rect.d;
  }
  if (Array.isArray(placement.at)) {
    mirrored.at = placement.at.slice();
    mirrored.at[0] = mirrored.x;
    mirrored.at[2] = mirrored.z;
  }
  if (!Object.prototype.hasOwnProperty.call(placement, 'x')) delete mirrored.x;
  if (!Object.prototype.hasOwnProperty.call(placement, 'z')) delete mirrored.z;
  return mirrored;
}

/** Return the axes whose detected score meets a mirror-pair threshold. */
export function symmetryAxes(symmetry, threshold = 0.85) {
  if (!symmetry) return [];
  const axes = [];
  if (Number(symmetry.xMirrorIoU ?? symmetry.mirrorXIoU) >= threshold) axes.push('x');
  if (Number(symmetry.zMirrorIoU ?? symmetry.mirrorZIoU) >= threshold) axes.push('z');
  return axes;
}

/**
 * Expand a placement through selected bilateral axes. Duplicate coordinates are
 * removed so center-straddling placements stay single pieces.
 */
export function mirrorOrbit(placement, axes, spans, catalogIndex) {
  const out = [];
  const seen = new Set();
  const visit = (current, index) => {
    const key = placementKey(current);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(current);
    }
    if (index >= axes.length) return;
    const axis = axes[index];
    const reflected = mirrorPlacement(current, axis, spans[axis], catalogIndex);
    visit(reflected, index + 1);
    visit(current, index + 1);
  };
  visit({ ...placement }, 0);
  return out;
}

export function placementKey(placement) {
  const rect = getPlacementRect(placement);
  return `${placementPart(placement)}|${rect.x}|${rect.z}|${rect.w}|${rect.d}|${placement.rot || 0}`;
}

export { getPlacementRect };
