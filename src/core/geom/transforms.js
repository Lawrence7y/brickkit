/**
 * @fileoverview 几何与坐标变换基础：格式常量、六向 SNOT 姿态矩阵、局部/世界坐标映射与占地格计算。
 */

export const FORMAT = 'brickbuild';
export const VERSION = '0.2';
export const LATEST_VERSION = '0.3';
export const SUPPORTED_VERSIONS = Object.freeze(['0.1', '0.2', '0.3']);
export const PLATE = 0.4;              // 1 片高度（以“格”为单位：3.2mm / 8.0mm = 0.4 格，即 5 片 = 2 格）
export const ROTS = [0, 90, 180, 270];
export const UPS = ['+y', '-y', '+z', '-z', '+x', '-x'];
export const DIR_TO_VECTOR = {
  '+x': [1, 0, 0],
  '-x': [-1, 0, 0],
  '+y': [0, 1, 0],
  '-y': [0, -1, 0],
  '+z': [0, 0, 1],
  '-z': [0, 0, -1],
};


export const r6 = (v) => Math.round(v * 1e6) / 1e6 || 0;
export function rotXZ(x, z, rot) {     // 绕竖直轴 +y 旋转（俯视逆时针）
  const t = (rot * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t);
  return [r6(x * c + z * s), r6(-x * s + z * c)];
}
export function rotatedSize(def, rot) {
  const [sx, sz] = def.size;
  return rot % 180 === 0 ? [sx, sz] : [sz, sx];
}
/** 零件底面中心（格坐标：x、z 为格，y 为片；支持 6 向 SNOT 朝向 up 与法向片偏移 snot） */
export function partCenter(p, def) {
  const [w, d] = rotatedSize(def, p.rot || 0);
  const up = p.up || '+y', s = p.snot || 0;
  if (up === '+y') return [r6(p.at[0] + w / 2), r6(p.at[1] + s), r6(p.at[2] + d / 2)];
  if (up === '-y') return [r6(p.at[0] + w / 2), r6(p.at[1] + def.h - s), r6(p.at[2] + d / 2)];
  if (up === '+z') return [r6(p.at[0] + w / 2), r6(p.at[1] + d / (2 * PLATE)), r6(p.at[2] + s * PLATE)];
  if (up === '-z') return [r6(p.at[0] + w / 2), r6(p.at[1] + d / (2 * PLATE)), r6(p.at[2] - s * PLATE)];
  if (up === '+x') return [r6(p.at[0] + s * PLATE), r6(p.at[1] + w / (2 * PLATE)), r6(p.at[2] + d / 2)];
  if (up === '-x') return [r6(p.at[0] - s * PLATE), r6(p.at[1] + w / (2 * PLATE)), r6(p.at[2] + d / 2)];
  return [r6(p.at[0] + w / 2), r6(p.at[1]), r6(p.at[2] + d / 2)];
}

/** 本地向量 (lx, ly_stud, lz) 经 rot 与 up 旋转后的世界偏移向量 (wx_stud, wy_stud, wz_stud) */
export function rotateLocalVec(lx, ly, lz, rot = 0, up = '+y') {
  const [x1, z1] = rotXZ(lx, lz, rot), y1 = ly;
  if (up === '+y') return [x1, y1, z1];
  if (up === '-y') return [x1, -y1, -z1];
  if (up === '+z') return [x1, -z1, y1];
  if (up === '-z') return [x1, z1, -y1];
  if (up === '+x') return [y1, -x1, z1];
  if (up === '-x') return [-y1, x1, z1];
  return [x1, y1, z1];
}

/** 本地坐标点 (lx, ly_stud, lz) 转换为世界坐标 [wx (格), wy (层/片), wz (格)] */
export function localToWorld(p, def, lx, ly, lz) {
  const c = partCenter(p, def);
  const [wx, wy, wz] = rotateLocalVec(lx, ly, lz, p.rot || 0, p.up || '+y');
  return [r6(c[0] + wx), r6(c[1] + wy / PLATE), r6(c[2] + wz)];
}

/** 本地法向量 (nx, ny, nz) 转换到世界朝向字符串 ('+y'|'-y'|'+z'|'-z'|'+x'|'-x') */
export function localDirToWorld(nx, ny, nz, rot = 0, up = '+y') {
  const [wx, wy, wz] = rotateLocalVec(nx, ny, nz, rot, up);
  if (Math.abs(wy) >= 0.9) return wy > 0 ? '+y' : '-y';
  if (Math.abs(wz) >= 0.9) return wz > 0 ? '+z' : '-z';
  return wx > 0 ? '+x' : '-x';
}

/**
 * 凸点本地高度表：cell "i,k"（或 centerStuds 的 "c<cx>,<cz>"）→ ly 列表（片，零件底面起算）。
 * studCells / centerStuds 条目第三位可携带 ly（多高度凸点：底盘座舱槽 / 轮拱 / 双阶斜坡等凹形件的内腔凸点）；
 * 缺省（旧条目无第三位）视为顶面 ly = def.h，走原路径（validate 结果不变）。
 * 同一格允许出现多个不同 ly（例如同一格位上下两层凸点），逐层输出。
 */
export function studLevels(def) {
  const map = new Map();
  const add = (key, ly) => {
    const arr = map.get(key);
    if (!arr) map.set(key, [ly]);
    else if (!arr.includes(ly)) arr.push(ly);
  };
  if (Array.isArray(def.studCells)) for (const [i, k, ly] of def.studCells) add(`${i},${k}`, typeof ly === 'number' ? ly : def.h);
  if (Array.isArray(def.centerStuds)) for (const [cx, cz, ly] of def.centerStuds) add(`c${cx},${cz}`, typeof ly === 'number' ? ly : def.h);
  return map;
}

/** 本地格子（i 沿本地 x，k 沿本地 z；k=0 为后排） */
export function localCells(def) {
  const [sx, sz] = def.size, out = [];
  const cellSet = Array.isArray(def.studCells) ? new Set(def.studCells.map(([i, k]) => `${i},${k}`)) : null;
  // L 形转角件缺的那一格。
  //
  // 优先用实测：扩展目录从官方 .dat 提取的 studCells 就是「哪几格有顶凸点」的实测结果，
  // 缺格自然由缺席表达，不要再额外剔除（2357/2420 实测 (0,0)(0,1)(1,1)，缺 (1,0)）。
  // 只有完全没有实测时才退回几何约定，且方位取 (sx-1, 0)：
  // 官方 2×2 corner（2357/2420/14719）的双向首撞高度图（heightMapColumns，生成器产 boxes
  // 用的同一套）显示 (1,0) 格 top/bottom 均为 null（无材料），其余三格有材料；
  // 旧代码假设的 (sx-1, sz-1) 是错的。
  const cornerGap = def.kind === 'corner' && !cellSet ? { i: sx - 1, k: 0 } : null;
  const wedgeCells = (() => {
    if (def.kind !== 'wedge' || (Array.isArray(def.boxes) && def.boxes.length)) return null;
    const occ = new Set();
    if (Array.isArray(def.antistudCells) && def.antistudCells.length) {
      for (const item of def.antistudCells) if (Array.isArray(item)) occ.add(`${item[0]},${item[1]}`);
    }
    if (Array.isArray(def.studCells) && def.studCells.length) {
      for (const item of def.studCells) if (Array.isArray(item)) occ.add(`${item[0]},${item[1]}`);
    }
    if (occ.size === 0) {
      if (def.side === 'L') {
        for (let i = 0; i < sx; i++) for (let k = 0; k < sz; k++) {
          if (i === 0 || k === 0) occ.add(`${i},${k}`);
        }
      } else if (def.side === 'R') {
        for (let i = 0; i < sx; i++) for (let k = 0; k < sz; k++) {
          if (i === sx - 1 || k === 0) occ.add(`${i},${k}`);
        }
      }
    }
    return occ.size > 0 ? occ : null;
  })();

  for (let i = 0; i < sx; i++) for (let k = 0; k < sz; k++) {
    if (cornerGap && i === cornerGap.i && k === cornerGap.k) continue;
    if (wedgeCells && !wedgeCells.has(`${i},${k}`)) continue;
    let stud = false;
    if (!def.tile && !def.noTopStuds && def.studs !== 0 && !def.centerStuds) {
      if (cellSet) stud = cellSet.has(`${i},${k}`);
      else if (def.kind === 'wedge') {
        let spineCol = def.side === 'R' ? sx - 1 : 0;
        if (wedgeCells) {
          const fullCols = [];
          for (let col = 0; col < sx; col++) {
            let all = true;
            for (let row = 0; row < sz; row++) if (!wedgeCells.has(`${col},${row}`)) { all = false; break; }
            if (all) fullCols.push(col);
          }
          if (fullCols.length === 1) spineCol = fullCols[0];
        }
        stud = i === spineCol;
      }
      else if (['brick', 'plate', 'pinplate', 'doorframe', 'round', 'snot', 'bracket', 'barplate', 'clip', 'corner', 'islope', 'arch', 'technic'].includes(def.kind)) stud = true;
      else if (def.kind === 'slope' || (def.kind === 'cslope' && def.backStuds)) stud = k === 0;
      else if (def.grid) stud = true;
    }
    out.push({ i, k, lx: i - sx / 2 + 0.5, lz: k - sz / 2 + 0.5, stud });
  }
  return out;
}

/** 世界坐标中的占地格子 [{x,z,stud}] */
export function footprint(p, def) {
  const c = partCenter(p, def);
  return localCells(def).map((cell) => {
    const [x, z] = rotXZ(cell.lx, cell.lz, p.rot || 0);
    return { x: Math.floor(c[0] + x), z: Math.floor(c[2] + z), stud: cell.stud };
  });
}
export const topLayer = (p, def) => p.at[1] + def.h;
