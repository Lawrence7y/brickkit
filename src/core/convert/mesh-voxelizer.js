/**
 * @fileoverview M17c 3D 扫描网格解析与乐高体素量化（mesh-voxelizer）。
 *
 * 纯 JS、零外部新依赖，支持：
 *   - Wavefront `.obj`（`v` 与 `f` 多边形扇形三角化）
 *   - ASCII `.ply`（动态解析 vertex 属性与 face 扇形三角化）
 *   - 二进制 `.glb` v2（JSON + BIN chunk 最小解析，提取 POSITION 三角形）
 *   - `voxelizeMeshToLegoGrid`：按 `8.0mm` stud pitch 与 `3.2mm` plate height 量化为离散 `(xStuds, yPlates, zStuds)` 网格并支持实体内部填充。
 */

function fanTriangulate(indices, out) {
  if (indices.length < 3) return;
  for (let i = 1; i + 1 < indices.length; i++) {
    out.push([indices[0], indices[i], indices[i + 1]]);
  }
}

/**
 * 解析 Wavefront OBJ 文本为 `{ vertices, triangles, vertexCount, triangleCount }`。
 */
export function parseObjMesh(text) {
  if (typeof text !== 'string') {
    throw new Error('parseObjMesh：输入必须是字符串');
  }
  const vertices = [];
  const triangles = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'v' && parts.length >= 4) {
      const x = Number(parts[1]);
      const y = Number(parts[2]);
      const z = Number(parts[3]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        vertices.push([x, y, z]);
      }
    } else if (parts[0] === 'f' && parts.length >= 4) {
      const faceIdx = [];
      for (let i = 1; i < parts.length; i++) {
        const token = parts[i].split('/')[0];
        let idx = parseInt(token, 10);
        if (!Number.isInteger(idx) || idx === 0) continue;
        idx = idx > 0 ? idx - 1 : vertices.length + idx;
        if (idx >= 0 && idx < vertices.length) faceIdx.push(idx);
      }
      fanTriangulate(faceIdx, triangles);
    }
  }
  return {
    vertices,
    triangles,
    vertexCount: vertices.length,
    triangleCount: triangles.length,
  };
}

/**
 * 解析 ASCII PLY 文本为 `{ vertices, triangles, vertexCount, triangleCount }`。
 */
export function parseAsciiPlyMesh(text) {
  if (typeof text !== 'string') {
    throw new Error('parseAsciiPlyMesh：输入必须是字符串');
  }
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  if (i >= lines.length || lines[i].trim() !== 'ply') {
    throw new Error('parseAsciiPlyMesh：缺少 ply 文件头');
  }
  i++;

  let format = null;
  let vertexCountExpected = 0;
  let faceCountExpected = 0;
  let currentElement = null;
  const vertexProps = [];
  let headerEnded = false;

  for (; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('comment')) continue;
    if (line === 'end_header') {
      headerEnded = true;
      i++;
      break;
    }
    const toks = line.split(/\s+/);
    if (toks[0] === 'format') {
      format = toks[1];
      if (format !== 'ascii') {
        throw new Error(`parseAsciiPlyMesh：仅支持 ASCII PLY 格式，收到 format=${format}`);
      }
    } else if (toks[0] === 'element') {
      currentElement = toks[1];
      const count = parseInt(toks[2], 10) || 0;
      if (currentElement === 'vertex') vertexCountExpected = count;
      else if (currentElement === 'face') faceCountExpected = count;
    } else if (toks[0] === 'property' && currentElement === 'vertex') {
      if (toks[1] !== 'list') vertexProps.push(toks[toks.length - 1]);
    }
  }

  if (!headerEnded) {
    throw new Error('parseAsciiPlyMesh：缺少 end_header');
  }
  if (format !== 'ascii') {
    throw new Error('parseAsciiPlyMesh：缺少 format ascii 声明');
  }

  const ix = vertexProps.indexOf('x');
  const iy = vertexProps.indexOf('y');
  const iz = vertexProps.indexOf('z');
  if (ix < 0 || iy < 0 || iz < 0) {
    throw new Error(`parseAsciiPlyMesh：vertex 属性缺少 x/y/z，实际 ${JSON.stringify(vertexProps)}`);
  }

  const vertices = [];
  for (; i < lines.length && vertices.length < vertexCountExpected; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const toks = line.split(/\s+/);
    const x = Number(toks[ix]);
    const y = Number(toks[iy]);
    const z = Number(toks[iz]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      vertices.push([x, y, z]);
    }
  }

  const triangles = [];
  let facesRead = 0;
  for (; i < lines.length && facesRead < faceCountExpected; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const toks = line.split(/\s+/);
    const cnt = parseInt(toks[0], 10);
    if (!Number.isInteger(cnt) || cnt < 3) { facesRead++; continue; }
    const faceIdx = [];
    for (let k = 1; k <= cnt && k < toks.length; k++) {
      const idx = parseInt(toks[k], 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < vertices.length) faceIdx.push(idx);
    }
    fanTriangulate(faceIdx, triangles);
    facesRead++;
  }

  return {
    vertices,
    triangles,
    vertexCount: vertices.length,
    triangleCount: triangles.length,
  };
}

/**
 * 最小 GLB v2（glTF Binary）解析器：提取 JSON + BIN chunk 中的全部三角形与 POSITION 顶点。
 */
export function parseGlbMesh(buffer) {
  const buf = Buffer.isBuffer(buffer)
    ? buffer
    : (buffer instanceof Uint8Array ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : null);
  if (!buf || buf.byteLength < 12) {
    throw new Error('parseGlbMesh：输入不是有效的 GLB 二进制缓冲区');
  }
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x46546C67) {
    throw new Error(`parseGlbMesh：GLB magic 非法（期望 0x46546C67 'glTF'，收到 0x${magic.toString(16)}）`);
  }
  const version = buf.readUInt32LE(4);
  if (version !== 2) {
    throw new Error(`parseGlbMesh：仅支持 GLB v2，收到 version=${version}`);
  }
  const totalLen = buf.readUInt32LE(8);
  const limit = Math.min(totalLen, buf.byteLength);

  let jsonDoc = null;
  let binChunk = null;
  let offset = 12;
  while (offset + 8 <= limit) {
    const chunkLen = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    offset += 8;
    const end = Math.min(limit, offset + chunkLen);
    if (chunkType === 0x4E4F534A) { // 'JSON'
      jsonDoc = JSON.parse(buf.subarray(offset, end).toString('utf8'));
    } else if (chunkType === 0x004E4942) { // 'BIN\0'
      binChunk = buf.subarray(offset, end);
    }
    offset = end;
  }

  if (!jsonDoc || !binChunk) {
    throw new Error('parseGlbMesh：GLB 缺少 JSON 或 BIN chunk');
  }

  const accessors = jsonDoc.accessors || [];
  const bufferViews = jsonDoc.bufferViews || [];
  const vertices = [];
  const triangles = [];

  const readScalar = (view, byteOffset, compType) => {
    if (compType === 5121) return view.getUint8(byteOffset);
    if (compType === 5123) return view.getUint16(byteOffset, true);
    if (compType === 5125) return view.getUint32(byteOffset, true);
    if (compType === 5126) return view.getFloat32(byteOffset, true);
    throw new Error(`parseGlbMesh：不支持的 accessor componentType=${compType}`);
  };
  const compSize = (compType) => (compType === 5121 ? 1 : compType === 5123 ? 2 : 4);

  const dv = new DataView(binChunk.buffer, binChunk.byteOffset, binChunk.byteLength);

  for (const mesh of jsonDoc.meshes || []) {
    for (const prim of mesh.primitives || []) {
      const posAccIdx = prim?.attributes?.POSITION;
      if (!Number.isInteger(posAccIdx) || !accessors[posAccIdx]) continue;
      const posAcc = accessors[posAccIdx];
      const posBv = bufferViews[posAcc.bufferView];
      if (!posBv) continue;
      const posStride = posBv.byteStride || (3 * compSize(posAcc.componentType));
      const posBase = (posBv.byteOffset || 0) + (posAcc.byteOffset || 0);
      const baseVertex = vertices.length;

      for (let v = 0; v < posAcc.count; v++) {
        const ptr = posBase + v * posStride;
        const cs = compSize(posAcc.componentType);
        const x = readScalar(dv, ptr, posAcc.componentType);
        const y = readScalar(dv, ptr + cs, posAcc.componentType);
        const z = readScalar(dv, ptr + cs * 2, posAcc.componentType);
        vertices.push([x, y, z]);
      }

      const rawIndices = [];
      if (Number.isInteger(prim.indices) && accessors[prim.indices]) {
        const idxAcc = accessors[prim.indices];
        const idxBv = bufferViews[idxAcc.bufferView];
        if (!idxBv) continue;
        const cs = compSize(idxAcc.componentType);
        const stride = idxBv.byteStride || cs;
        const base = (idxBv.byteOffset || 0) + (idxAcc.byteOffset || 0);
        for (let k = 0; k < idxAcc.count; k++) {
          rawIndices.push(readScalar(dv, base + k * stride, idxAcc.componentType));
        }
      } else {
        for (let k = 0; k < posAcc.count; k++) rawIndices.push(k);
      }

      const mode = prim.mode ?? 4; // 4 = TRIANGLES
      if (mode === 4) {
        for (let k = 0; k + 2 < rawIndices.length; k += 3) {
          triangles.push([
            baseVertex + rawIndices[k],
            baseVertex + rawIndices[k + 1],
            baseVertex + rawIndices[k + 2],
          ]);
        }
      } else if (mode === 5) { // TRIANGLE_STRIP
        for (let k = 0; k + 2 < rawIndices.length; k++) {
          const a = rawIndices[k], b = rawIndices[k + 1], c = rawIndices[k + 2];
          if (k % 2 === 0) triangles.push([baseVertex + a, baseVertex + b, baseVertex + c]);
          else triangles.push([baseVertex + b, baseVertex + a, baseVertex + c]);
        }
      } else if (mode === 6) { // TRIANGLE_FAN
        for (let k = 1; k + 1 < rawIndices.length; k++) {
          triangles.push([baseVertex + rawIndices[0], baseVertex + rawIndices[k], baseVertex + rawIndices[k + 1]]);
        }
      }
    }
  }

  return {
    vertices,
    triangles,
    vertexCount: vertices.length,
    triangleCount: triangles.length,
  };
}

/** 点到三角形的最短欧氏距离（Ericson 经典 Voronoi 区域投影） */
function pointToTriangleDist(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return Math.hypot(apx, apy, apz);

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return Math.hypot(bpx, bpy, bpz);

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return Math.hypot(px - (ax + v * abx), py - (ay + v * aby), pz - (az + v * abz));
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return Math.hypot(cpx, cpy, cpz);

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return Math.hypot(px - (ax + w * acx), py - (ay + w * acy), pz - (az + w * acz));
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return Math.hypot(px - (bx + w * (cx - bx)), py - (by + w * (cy - by)), pz - (bz + w * (cz - bz)));
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const qx = ax + abx * v + acx * w;
  const qy = ay + aby * v + acy * w;
  const qz = az + abz * v + acz * w;
  return Math.hypot(px - qx, py - qy, pz - qz);
}

/**
 * 将解析后的 3D 网格（对齐原点、按 stud/plate 比尺缩放）体素化为离散乐高网格。
 * 索引约定与 `visual-hull.js` `VoxelGrid` 一致：`(y * zStuds + z) * xStuds + x`。
 */
export function voxelizeMeshToLegoGrid(
  mesh,
  { unitScaleMm = 1, targetStudsX = null, studPitchMm = 8.0, plateHeightMm = 3.2, fillInterior = true } = {}
) {
  if (!mesh || !Array.isArray(mesh.vertices) || !mesh.vertices.length) {
    throw new Error('voxelizeMeshToLegoGrid：mesh.vertices 不能为空');
  }
  if (!Number.isFinite(studPitchMm) || studPitchMm <= 0 || !Number.isFinite(plateHeightMm) || plateHeightMm <= 0) {
    throw new Error('voxelizeMeshToLegoGrid：studPitchMm 与 plateHeightMm 必须为正数');
  }

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const [x, y, z] of mesh.vertices) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }

  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const spanZ = Math.max(1e-6, maxZ - minZ);

  const scaleMmPerUnit = (targetStudsX != null && Number.isFinite(targetStudsX) && targetStudsX > 0)
    ? (targetStudsX * studPitchMm) / spanX
    : unitScaleMm;
  if (!Number.isFinite(scaleMmPerUnit) || scaleMmPerUnit <= 0) {
    throw new Error(`voxelizeMeshToLegoGrid：scaleMmPerUnit 非法 (${scaleMmPerUnit})`);
  }

  const xStuds = Math.max(1, Math.round((spanX * scaleMmPerUnit) / studPitchMm));
  const yPlates = Math.max(1, Math.round((spanY * scaleMmPerUnit) / plateHeightMm));
  const zStuds = Math.max(1, Math.round((spanZ * scaleMmPerUnit) / studPitchMm));

  const occupancy = new Uint8Array(xStuds * yPlates * zStuds);
  const idxOf = (x, y, z) => (y * zStuds + z) * xStuds + x;

  // 网格连续坐标映射：保持比例，让网格顶点落在 [0, xStuds] × [0, yPlates] × [0, zStuds]
  const toGrid = ([x, y, z]) => [
    ((x - minX) * scaleMmPerUnit) / studPitchMm,
    ((y - minY) * scaleMmPerUnit) / plateHeightMm,
    ((z - minZ) * scaleMmPerUnit) / studPitchMm,
  ];
  const gVerts = mesh.vertices.map(toGrid);

  // 1) 顶点保底落格（避免极小网格或无三角形点云漏格）
  for (const [gx, gy, gz] of gVerts) {
    const ix = Math.max(0, Math.min(xStuds - 1, Math.floor(gx - 1e-9)));
    const iy = Math.max(0, Math.min(yPlates - 1, Math.floor(gy - 1e-9)));
    const iz = Math.max(0, Math.min(zStuds - 1, Math.floor(gz - 1e-9)));
    occupancy[idxOf(ix, iy, iz)] = 1;
  }

  // 2) 三角形表面光栅化（点到三角形距离 <= 0.65 体素）
  for (const tri of mesh.triangles || []) {
    const a = gVerts[tri[0]], b = gVerts[tri[1]], c = gVerts[tri[2]];
    if (!a || !b || !c) continue;
    const ix0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]) - 0.55));
    const ix1 = Math.min(xStuds - 1, Math.floor(Math.max(a[0], b[0], c[0]) + 0.55));
    const iy0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]) - 0.55));
    const iy1 = Math.min(yPlates - 1, Math.floor(Math.max(a[1], b[1], c[1]) + 0.55));
    const iz0 = Math.max(0, Math.floor(Math.min(a[2], b[2], c[2]) - 0.55));
    const iz1 = Math.min(zStuds - 1, Math.floor(Math.max(a[2], b[2], c[2]) + 0.55));
    for (let iy = iy0; iy <= iy1; iy++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const cellIdx = idxOf(ix, iy, iz);
          if (occupancy[cellIdx]) continue;
          const d = pointToTriangleDist(
            ix + 0.5, iy + 0.5, iz + 0.5,
            a[0], a[1], a[2],
            b[0], b[1], b[2],
            c[0], c[1], c[2]
          );
          if (d <= 0.65) occupancy[cellIdx] = 1;
        }
      }
    }
  }

  // 3) 可选实体内部填充：从外包一层空气壳做 6 邻域泛洪，未触达的封闭内腔全部填实
  if (fillInterior && xStuds >= 3 && yPlates >= 3 && zStuds >= 3) {
    const px = xStuds + 2;
    const py = yPlates + 2;
    const pz = zStuds + 2;
    const ext = new Uint8Array(px * py * pz);
    const pIdx = (x, y, z) => (y * pz + z) * px + x;
    const queue = new Int32Array(px * py * pz);
    let qh = 0;
    let qt = 0;
    ext[0] = 1;
    queue[qt++] = 0;
    const tryPush = (nx, ny, nz) => {
      if (nx < 0 || ny < 0 || nz < 0 || nx >= px || ny >= py || nz >= pz) return;
      const pi = pIdx(nx, ny, nz);
      if (ext[pi]) return;
      const gx = nx - 1, gy = ny - 1, gz = nz - 1;
      if (gx >= 0 && gx < xStuds && gy >= 0 && gy < yPlates && gz >= 0 && gz < zStuds) {
        if (occupancy[idxOf(gx, gy, gz)]) return;
      }
      ext[pi] = 1;
      queue[qt++] = pi;
    };
    while (qh < qt) {
      const cur = queue[qh++];
      const nx = cur % px;
      const tmp = (cur / px) | 0;
      const nz = tmp % pz;
      const ny = (tmp / pz) | 0;
      tryPush(nx - 1, ny, nz);
      tryPush(nx + 1, ny, nz);
      tryPush(nx, ny - 1, nz);
      tryPush(nx, ny + 1, nz);
      tryPush(nx, ny, nz - 1);
      tryPush(nx, ny, nz + 1);
    }
    for (let y = 0; y < yPlates; y++) {
      for (let z = 0; z < zStuds; z++) {
        for (let x = 0; x < xStuds; x++) {
          if (!ext[pIdx(x + 1, y + 1, z + 1)]) occupancy[idxOf(x, y, z)] = 1;
        }
      }
    }
  }

  let voxelCount = 0;
  for (let i = 0; i < occupancy.length; i++) if (occupancy[i]) voxelCount++;

  return {
    dims: { xStuds, yPlates, zStuds },
    occupancy,
    voxelCount,
    scaleMmPerUnit: +scaleMmPerUnit.toFixed(6),
  };
}
