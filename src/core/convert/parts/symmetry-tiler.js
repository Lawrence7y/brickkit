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
    const key = `${current.part}|${current.x}|${current.z}|${current.w}|${current.d}|${current.rot}`;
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
