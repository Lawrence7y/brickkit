// src/core/minifig-native-interfaces.js
//
// 人仔原生接口推导（native minifig interfaces）：从**官方 LDraw .dat 几何**推导 60239 人仔链
// （73200 胯/腿 ↔ 76382 躯干 ↔ 3626b 头 ↔ 11303 帽）的真实接口，并输出"目录副本 + 来源 + sha256 + 逐字段 diff"。
//
// ──────────────── 设计边界（刻意的选择，改动前请先读完） ────────────────
//
// · **不手写坐标**：本模块没有任何"结果坐标"字面量。所有轴向位置都从 .dat 的图元链量出来
//   （`1 16 <pos> <3×3列矩阵> <primitive>`，递归到 p/ 基元），再经 core 的 `localToWorld()` 落到世界系。
//   改官方镜像一个字节，量测结果就变，测试即红。
// · **不 silent fallback**：缺文件 / 读不了 / 图元缺失或重复 / 矩阵不是单位阵 / 圆管不同轴 / 半径不符 /
//   中央管内径不是 12 LDU / 侧壁 3.876 LDU 轮廓缺失 —— 一律抛 `MinifigInterfaceError`
//   （带 code、文件、行号、候选根目录）。绝不"量不到就用目录旧值兜底"。
// · **不改碰撞盒、不改共享文件**：只返回**新** catalog（浅拷贝 + 需要改的条目新建对象），输入 catalog
//   逐字段不变；`boxes` 原样保留，本模块不参与碰撞口径。
// · **不双造受体**：11303 帽冠中央 stud4a 管口用 `minifig.sockets` 表达；同一处的旧 `antistudCells`
//   条目被**清空**（diff 写明理由）。76382/11303 的 `minifig` 表是整表**替换**，不与旧值合并。
//
// ──────────────── 量测到的四类接口 ────────────────
//
// ① 76382 颈部插柱 peg（头落座面）
//    973.dat:31 `1 16 0 -4 0 4.243 0 -4.243 0 -8 0 -4.243 0 -4.243 1-4cyli.dat` 是**歪实例**
//    （旋转 90°、反绕、半圆柱），它的 pos 不能当轴心。轴心取自同文件 s\973s01.dat 用**单位阵**建的
//    同轴正圆管（4-4edge / 4-4cyli / 4-4disc）；两者必须共轴（> CYL_TOL 抛错）。
//    轴向取歪实例的 face 中心 R·(0,−4,0) 的 y = −4 LDU（颈柱朝头一侧的端面），**不是**肩平面 R·0 = 0。
//    旧目录 `minifig.pegs=[[0,6,0.5]]` 取的是"躯干顶 +1 片"的约定高度：z 偏 +0.5 格、落座面也不同。
//
// ② 76382 两髋承榫 sockets
//    髋榫物理上长在**胯件**上：73200 → 3815c01 → 3815 → s\3815s01.dat，
//    `1 16 ±10 0 0 (±1) 0 0 0 1 0 0 0 (±1) hipstud.dat`（镜像实例的 lx 已含镜像，左右不再取反）。
//    轴心 lx=±10 LDU=±0.5 格、lz=0；轴向取 **hipstud 基面**（实例 pos 的 y=0）而不是榫尖（−11 LDU）。
//    承榫面要写在躯干上，所以整条链（全程单位阵）用 73200/76382 的 `ldrawOrigin` 原点差换到躯干系；
//    任何一步不是单位阵就抛 `hip-transform-non-identity`，不做近似。
//    lz=0 的物理含义：hipstud 是 6 LDU 宽的方形榫，中心在胯块本地 z=0，而 2×1 胯的 v1 网格槽在 lz=±0.5——
//    这里**不落在任何标准格位**，旧值 `lz=-0.5` 是按网格凑出来的。
//
// ③ 11303 帽冠中央承榫管口 socket
//    11303.dat:20 `1 16 0 -4 0 -1 0 0 0 -1 0 0 0 1 stud4a.dat`（绕 y 转 180°）。stud4a 内的
//    `4-4ring3.dat` 是**内径 3 / 外径 4 LDU** 的环（p/4-4ring3.dat 顶点 x −3..4），缩放 2 → 内径 6 /
//    外径 8 LDU，即 **12 LDU 直径**的中央承榫管口。帽冠另有 4-4cyli ×8（外 8）与内侧 4-4cyli ×6（口径）：
//    那是**同一根管**的不同层，不是"另一个孔"。
//    ⚠ 官方零件名里的 "Top Pin Hole" 指的不是它：11303.dat 还有端点水平半径 ≈1.938 LDU
//    （内径 ≈3.876 LDU）的 5 24 侧壁轮廓。本模块按**内径**区分（12 = 中央承榫管，≈3.876 = 侧壁细孔），
//    细孔**不进接口表**，只作为区分依据写进 evidence；若找不到那圈轮廓就抛 `side-nozzle-missing`，
//    免得把两个孔混为一谈。
//    旧目录 `minifig.sockets=[[-0.5,0,-0.5]]`（凭空写的网格角点）＋`antistudCells=[[0,0]]`（管口当底孔）
//    是同一处接口的两个受体，且在世界系各偏 0.5 格 / 0.99 片。
//
// ④ 3626b 头：颈孔 socket 与头顶空心凸点 stud
//    颈孔 = s\3626bs02.dat 的 `4-4cylo ×6`（h 4..24 LDU）轴心，轴向取管下端（= 零件底）。
//    头顶凸点 = 同子文件的 `stud2a.dat` 子文件，轴向取实例 pos 的 y（= 凸点基面）。
//
// ──────────────── 目录口径与链 ────────────────
// `minifig.pegs/sockets` 条目是**零件本地** `[lx(格), ly(片), lz(格)]`，口径与 core.partConnectors 一致。
// 换算只有一条路径：`datLduToWorld()`（LDU → 世界，内部调用 `localToWorld`）与
// `worldToMinifigEntry()`（世界 → 条目，再经 `localToWorld` 回代复核）。
// 链上各件的世界偏移**只用 core.snapPart()** 求（`measureChain()`），本模块不返回任何手算偏移。
//
// 纯 Node 模块（读 catalog/ldraw 官方镜像）。浏览器侧不 import 它。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { PLATE, localToWorld, partConnectors, snapPart } from './core.js';
import { POSES, jointTransform, rotatePointLdu } from './part-pose.js';
import { bboxFromText } from '../ldraw/ldraw.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');

/** 官方镜像根（仓库相对路径，与 src/ldraw/loader.mjs 同序：完整镜像优先）。 */
export const DEFAULT_LDRAW_ROOTS = Object.freeze(['catalog/ldraw']);

const LDU_PER_STUD = 20;
/** 共轴/同平面一致性容差（LDU）。官方图元坐标 4 位小数，1/8 LDU 已足够严格。 */
export const CYL_TOL = 0.125;
/** 中央承榫管验收内径（LDU）= stud4 通用 12 LDU 直径。 */
export const CENTER_TUBE_INNER_LDU = 12;
const TOL_INNER = 0.5;
/** 侧壁细孔（官方名 "Top Pin Hole"）参考内径（LDU），仅作区分依据。 */
export const SIDE_NOZZLE_INNER_LDU = 3.876;
/** 人仔链成员（顺序即 73200 → 76382 → 3626b → 11303）。 */
export const CHAIN_PARTS = Object.freeze(['73200', '76382', '3626b', '11303']);

export class MinifigInterfaceError extends Error {
  constructor(code, message, detail = {}) {
    super(`[minifig-native-interfaces:${code}] ${message}`);
    this.name = 'MinifigInterfaceError';
    this.code = code;
    this.detail = detail;
  }
}

const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : v);
const r6 = (v) => (Math.round(v * 1e6) / 1e6 || 0);
const close = (a, b, tol = CYL_TOL) => Math.abs(a - b) <= tol;
/** 水平距离（LDU，只看 x/z）。 */
const horizontal = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const UNIT = [1, 0, 0, 0, 1, 0, 0, 0, 1];
/** LDraw 的 9 个数是**列**：X1 Y1 Z1 X2 Y2 Z2 X3 Y3 Z3。 */
const matCols = (m) => [[m[0], m[3], m[6]], [m[1], m[4], m[7]], [m[2], m[5], m[8]]];
const matApply = (m, v) => {
  const c = matCols(m);
  return [0, 1, 2].map((i) => c[0][i] * v[0] + c[1][i] * v[1] + c[2][i] * v[2]);
};
const matMul = (a, b) => {
  const cols = matCols(b).map((c) => matApply(a, c));
  return [
    cols[0][0], cols[1][0], cols[2][0],
    cols[0][1], cols[1][1], cols[2][1],
    cols[0][2], cols[1][2], cols[2][2],
  ];
};
const matScale = (m) => Math.hypot(m[0], m[3], m[6]);
const matDet = (m) => {
  const c = matCols(m);
  return c[0][0] * (c[1][1] * c[2][2] - c[1][2] * c[2][1])
    - c[1][0] * (c[0][1] * c[2][2] - c[0][2] * c[2][1])
    + c[2][0] * (c[0][1] * c[1][2] - c[0][2] * c[1][1]);
};
const isIdentity = (m) => m.every((v, i) => Math.abs(v - UNIT[i]) <= 1e-9);
const isZeroPos = (p) => p.every((v) => Math.abs(v) <= 1e-9);
const normalizeRef = (raw) => String(raw).trim().toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '');

/** 顶层的零件号（11303）→ 官方 .dat 文件（11303.dat）。 */
const datRefOf = (partId) => `${String(partId).replace(/^parts\//i, '')}.dat`;

/**
 * 官方引用候选（与 src/ldraw/ldraw.js refCandidates 的目录布局一致：s/ → parts/s/，其余 → parts/ 然后 p/）。
 * 注意 `p/xxx.dat` 这种**显式带目录**的引用要原样落到 p/ 下：官方裁剪镜像里 p/stud4a.dat 是 LDraw 0.27
 * 时代的同名旧图元（没有 ring），而 p/ 下才有真正的 stud4a —— 显式路径必须优先，否则会量到旧几何。
 */
function refCandidates(raw) {
  const ref = normalizeRef(raw);
  if (!/^[a-z0-9][a-z0-9._/-]*\.dat$/.test(ref) || ref.split('/').includes('..')) return [];
  if (ref.startsWith('parts/s/')) return [ref];
  if (ref.startsWith('s/')) return [`parts/s/${ref.slice(2)}`];
  if (ref.startsWith('p/')) return [ref, `parts/${ref.slice(2)}`];
  if (ref.startsWith('parts/')) return [ref];
  return [`parts/${ref}`, `p/${ref}`];
}

// ---------------------------------------------------------------- 读取官方镜像

/** 一行 .dat → 结构（0..5；非法行 → null，规则同 src/ldraw/loader.mjs parseLine）。 */
export function parseDatLine(raw, lineNo) {
  const text = String(raw).trim();
  if (!text) return null;
  const tok = text.split(/\s+/);
  const type = Number(tok[0]);
  if (!Number.isInteger(type) || type < 0 || type > 5) return null;
  if (type === 0) return { type: 0, line: lineNo, text, invertNext: /^0\s+BFC\s+INVERTNEXT\b/i.test(text) };
  const color = Number(tok[1]);
  if (!Number.isInteger(color)) return null;
  const nums = (from, n) => {
    if (tok.length < from + n) return null;
    const out = [];
    for (let i = 0; i < n; i++) {
      const v = Number(tok[from + i]);
      if (!Number.isFinite(v)) return null;
      out.push(v);
    }
    return out;
  };
  if (type === 1) {
    const pos = nums(2, 3);
    const m = nums(5, 9);
    if (!pos || !m || tok.length < 15) return null;
    return { type: 1, color, line: lineNo, pos, m, file: tok.slice(14).join(' ') };
  }
  if (type === 5) {
    // 5 行不参与几何；保留全部坐标点是因为"侧壁细孔"的区分依据要从这里读
    const pts = nums(2, 12);
    return { type: 5, color, line: lineNo, points: pts ? [pts.slice(0, 3), pts.slice(3, 6), pts.slice(6, 9), pts.slice(9, 12)] : [] };
  }
  const n = type === 2 ? 2 : type === 3 ? 3 : 4;
  const flat = nums(2, n * 3);
  if (!flat) return null;
  const points = [];
  for (let k = 0; k < n; k++) points.push([flat[3 * k], flat[3 * k + 1], flat[3 * k + 2]]);
  return { type, color, line: lineNo, points };
}

/**
 * 只读的官方镜像读取器：带缓存、记录 sha256 与解析顺序。
 *
 * 键是「解析后的站内 rel 小写」；引用、零件号与 rel 都走同一条 locate()，
 * 所以同一个文件无论从哪条引用进来都只读一次、只记一次 hash。
 * `load()` 入参可以是 .dat 内的原始引用（`s\3815s01.dat`、`4-4ring3.dat`）、零件号（`11303`）
 * 或站内 rel 路径（`catalog/ldraw-full/parts/973.dat`）。两条根都不命中即抛 `missing-file`。
 */
export function createLdrawReader({ root = REPO_ROOT, roots = DEFAULT_LDRAW_ROOTS } = {}) {
  const baseDirs = roots.map((r) => path.resolve(root, r));
  for (const dir of baseDirs) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new MinifigInterfaceError('missing-root', `LDraw 官方镜像根不存在：${dir}（期望 ${roots.join(' 或 ')}）`, { dir, roots });
    }
  }
  const files = new Map();
  const used = new Map();
  const relByAbs = new Map();

  const locate = (rawRef) => {
    const rel = String(rawRef).trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const withExt = /\.dat$/i.test(rel) ? rel : `${rel}.dat`;
    const stripped = withExt.replace(/^(?:catalog\/)?ldraw(?:-full)?\//i, '');
    const probes = [stripped, stripped.startsWith('parts/') ? stripped : `parts/${stripped}`];
    for (const probe of probes) {
      for (const cand of refCandidates(probe)) {
        for (const base of baseDirs) {
          const abs = path.resolve(base, cand);
          if (!abs.startsWith(base + path.sep)) continue;
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
        }
      }
    }
    return null;
  };

  const relOfAbs = (abs) => {
    if (!relByAbs.has(abs)) relByAbs.set(abs, path.relative(root, abs).replace(/\\/g, '/'));
    return relByAbs.get(abs);
  };

  const relOf = (rawRef) => {
    const abs = locate(rawRef);
    return abs ? relOfAbs(abs) : null;
  };

  const load = (rawRef, from = null) => {
    const abs = locate(rawRef);
    if (!abs) {
      throw new MinifigInterfaceError(
        'missing-file',
        `找不到官方 DAT ${rawRef}${from ? `（引用自 ${from.file}:${from.line}）` : ''}；已在 `
        + `${baseDirs.map((d) => path.relative(root, d).replace(/\\/g, '/')).join('、')} 的 parts/ 与 p/ 下查找。`
        + '不会退回目录值 —— 请补齐官方镜像。',
        { ref: rawRef, from, roots: baseDirs.map((d) => path.relative(root, d).replace(/\\/g, '/')) },
      );
    }
    const key = relOfAbs(abs).toLowerCase();
    if (files.has(key)) return files.get(key);
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch (err) {
      throw new MinifigInterfaceError('unreadable-file', `官方 DAT 存在但读不了：${abs}（${err.message}）`, { ref: rawRef, abs });
    }
    const lines = [];
    const body = text.split(/\r?\n/);
    for (let i = 0; i < body.length; i++) {
      const parsed = parseDatLine(body[i], i + 1);
      if (parsed) lines.push(parsed);
    }
    const name = /^0\s+Name:\s*(.+)$/im.exec(text);
    const rel = relOfAbs(abs);
    const record = {
      ref: normalizeRef(rel),
      abs,
      rel,
      root: baseDirs.filter((d) => abs.startsWith(d + path.sep))
        .map((d) => path.relative(root, d).replace(/\\/g, '/'))
        .sort((a, b) => b.length - a.length)[0] || '',
      sha256: createHash('sha256').update(fs.readFileSync(abs)).digest('hex'),
      name: name ? name[1].trim() : '',
      text,
      lines,
    };
    files.set(key, record);
    used.set(record.rel, { path: record.rel, sha256: record.sha256, name: record.name, root: record.root });
    return record;
  };

  return {
    root,
    roots: baseDirs.map((d) => path.relative(root, d).replace(/\\/g, '/')),
    load,
    relOf,
    has(rawRef) { return Boolean(locate(rawRef)); },
    sources() { return [...used.values()].sort((a, b) => a.path.localeCompare(b.path)); },
  };
}

// ---------------------------------------------------------------- 几何：实例展开

/**
 * 把一件零件展开成**实例表**（不建网格、不做布尔）：
 * `{ ref(站内 rel), pos(LDU, 顶层系), matrix(顶层系 3×3 列主序), depth, chain, from:{file,line}, instancePos, instanceMatrix }`。
 * 每个 `type 1` 行一条；`.dat` 子文件继续递归（非 .dat 不递归）。
 */
export function collectInstances(reader, partRef, { maxDepth = 12 } = {}) {
  const top = reader.load(partRef);
  const out = [];
  const visit = (record, prefixPos, prefixMat, depth, chain) => {
    if (depth > maxDepth) {
      throw new MinifigInterfaceError('nesting-too-deep', `${record.rel} 的子文件嵌套超过 ${maxDepth} 层（疑似循环引用）`, { file: record.rel, depth });
    }
    for (const line of record.lines) {
      if (line.type !== 1 || !/\.dat$/i.test(line.file)) continue;
      const pos = matApply(prefixMat, line.pos).map((v, i) => v + prefixPos[i]);
      const childRel = reader.relOf(line.file);
      out.push({
        ref: childRel ? normalizeRef(childRel) : normalizeRef(line.file),
        fullRef: line.file,
        present: Boolean(childRel),
        pos,
        matrix: matMul(prefixMat, line.m),
        depth,
        chain,
        from: { file: record.rel, line: line.line },
        instancePos: line.pos.slice(),
        instanceMatrix: line.m.slice(),
      });
      if (childRel) {
        const child = reader.load(line.file, { file: record.rel, line: line.line });
        visit(child, pos, matMul(prefixMat, line.m), depth + 1, [...chain, child.rel]);
      }
    }
  };
  visit(top, [0, 0, 0], UNIT, 0, [top.rel]);
  return out;
}

/** 从某个实例出发展开它的子树（含自身）。 */
function expandFrom(reader, seed) {
  const out = [seed];
  const visit = (inst) => {
    const rel = reader.relOf(inst.ref);
    if (!rel) return;
    const record = reader.load(inst.ref, inst.from);
    for (const line of record.lines) {
      if (line.type !== 1 || !/\.dat$/i.test(line.file)) continue;
      const pos = matApply(inst.matrix, line.pos).map((v, i) => v + inst.pos[i]);
      const childRel = reader.relOf(line.file);
      const child = {
        ref: childRel ? normalizeRef(childRel) : normalizeRef(line.file),
        fullRef: line.file,
        present: Boolean(childRel),
        pos,
        matrix: matMul(inst.matrix, line.m),
        depth: inst.depth + 1,
        chain: [...inst.chain, record.rel],
        from: { file: record.rel, line: line.line },
        instancePos: line.pos.slice(),
        instanceMatrix: line.m.slice(),
      };
      out.push(child);
      visit(child);
    }
  };
  visit(seed);
  return out;
}

/** 实例 → 官方文件名（不含目录），用于按族名判定图元类型。 */
const baseNameOf = (ref) => normalizeRef(ref).split('/').pop();

/**
 * 圆环/圆管/圆盘族（"绕 y 的环"）：4-4edge / 4-4disc / 4-4ringN / 1-4cyli 等。
 * 返回沿轴（局部 y）的 `{ rMin, rMax, yLo, yHi, flat }`；全部点在同一 y 平面时 `flat=true`。
 */
const CYL_FAMILY = /^\d+-\d+(?:edge|disc|ring\d+)\.dat$/i;
export function cylinderProfile(record) {
  const pts = [];
  for (const line of record.lines) {
    if (line.type === 2 || line.type === 3 || line.type === 4) pts.push(...line.points);
  }
  const offAxis = pts.filter((p) => Math.abs(p[0]) > 1e-9 || Math.abs(p[2]) > 1e-9);
  if (!offAxis.length) return null;
  const radii = offAxis.map((p) => Math.hypot(p[0], p[2])).filter((r) => r > 1e-9);
  if (!radii.length) return null;
  const ys = offAxis.map((p) => p[1]);
  return {
    rMin: Math.min(...radii),
    rMax: Math.max(...radii),
    yLo: Math.min(...ys),
    yHi: Math.max(...ys),
    flat: Math.abs(Math.max(...ys) - Math.min(...ys)) <= 1e-9,
  };
}

/** 实例 → 圆柱描述（顶层 LDU 系）。scale 取矩阵 x 列长度（官方图元只有均匀缩放）。 */
function cylOf(reader, inst) {
  if (!CYL_FAMILY.test(baseNameOf(inst.ref))) return null;
  if (!reader.relOf(inst.ref)) return null;
  const record = reader.load(inst.ref, inst.from);
  const profile = cylinderProfile(record);
  if (!profile) return null;
  const scale = matScale(inst.matrix);
  return {
    ref: baseNameOf(inst.ref),
    file: inst.from.file,
    line: inst.from.line,
    center: inst.pos,
    scale,
    rMin: profile.rMin * scale,
    rMax: profile.rMax * scale,
    yLo: Math.min(...[profile.yLo, profile.yHi].map(y => matApply(inst.matrix, [0, y, 0])[1] + inst.pos[1])),
    yHi: Math.max(...[profile.yLo, profile.yHi].map(y => matApply(inst.matrix, [0, y, 0])[1] + inst.pos[1])),
  };
}

// ---------------------------------------------------------------- 每件零件的量测

/**
 * ① 76382 颈部插柱：歪实例 → 共轴正圆管定轴心；轴向取实例 face 中心。
 */
function measureTorsoNeck(reader) {
  const part = '76382';
  const instances = collectInstances(reader, datRefOf(part));
  const seeds = instances.filter((i) => baseNameOf(i.ref) === '1-4cyli.dat' && i.chain.some((c) => /973\.dat$/i.test(c)));
  if (seeds.length !== 1) {
    throw new MinifigInterfaceError(
      'neck-seed-count',
      `${part} 的 973 子零件里应恰好有 1 个 1-4cyli 颈部台阶实例，实测 ${seeds.length}`,
      { part, seeds: seeds.map((s) => `${s.from.file}:${s.from.line}`) },
    );
  }
  const seed = seeds[0];
  const parentRel = seed.from.file;
  const parent = reader.load(parentRel, seed.from);
  const rings = [];
  for (const line of parent.lines) {
    if (line.type !== 1) continue;
    const childRel = reader.relOf(line.file);
    if (!childRel || !/\/s\/973s01\.dat$/.test(normalizeRef(childRel))) continue;
    if (!isIdentity(line.m) || !isZeroPos(line.pos)) continue;
    const child = reader.load(line.file, { file: parent.rel, line: line.line });
    for (const cl of child.lines) {
      if (cl.type !== 1) continue;
      const baseName = normalizeRef(cl.file).split('/').pop();
      if (!CYL_FAMILY.test(baseName)) continue;
      const rec = reader.load(cl.file, { file: child.rel, line: cl.line });
      const profile = cylinderProfile(rec);
      if (!profile) continue;
      const scale = matScale(cl.m);
      rings.push({
        ref: baseName,
        file: child.rel,
        line: cl.line,
        center: cl.pos,
        rMin: profile.rMin * scale,
        rMax: profile.rMax * scale,
      });
    }
  }
  const axis = seed.pos;
  const coax = rings
    .filter((r) => horizontal(r.center, axis) <= CYL_TOL && r.rMax > 1)
    .sort((a, b) => b.rMax - a.rMax || a.ref.localeCompare(b.ref));
  if (!coax.length) {
    throw new MinifigInterfaceError(
      'no-coaxial-ring',
      `${part} 的颈部台阶 ${parentRel}:${seed.from.line} 在自身 pos ${JSON.stringify(axis.map(r4))} 处没有共轴正圆管（容差 ${CYL_TOL} LDU）；`
      + '该实例是旋转 + 反绕的半圆柱，pos 不能当轴心，因此拒绝继续。',
      { part, axis, rings: rings.map((r) => ({ ref: r.ref, center: r.center, rMax: r4(r.rMax) })) },
    );
  }
  // 颈柱端面：局部 y 轴经实例矩阵映射到**竖直**方向（官方 973.dat 的 1-4cyli 实例 y 列 = (0,−8,0)）。
  // 1-4cyli 的真实轴向范围从它自己的顶点量（0..1），所以"朝头一侧的端面"= 局部 y 较小的一端，
  // 映射到世界后取 y 更小的那端；偏移幅度由矩阵给出（官方 = 8 LDU = 4 LDU 半高 × 竖直缩放 2? 不——是
  // 1-4cyli 的 y 跨度 1 × |y 列| = 8）。不写死 ±4，改一个字节这里就变。
  const yCol = matApply(seed.matrix, [0, 1, 0]);
  if (Math.abs(yCol[1]) < 1e-9 || Math.hypot(yCol[0], yCol[2]) > 1e-9) {
    throw new MinifigInterfaceError('neck-axis-not-vertical', `${part} 颈部台阶的局部 y 不竖直（→ ${JSON.stringify(yCol.map(r4))}）`, { part, line: seed.from.line });
  }
  const neckSeg = reader.load(seed.ref, seed.from);
  const neckProfile = cylinderProfile(neckSeg);
  if (!neckProfile) {
    throw new MinifigInterfaceError('neck-primitive-flat', `${part} 的 ${seed.ref} 没有任何顶点，无法量颈柱的轴向范围`, { part, file: seed.from.file, line: seed.from.line });
  }
  const spanLo = Math.min(neckProfile.yLo, neckProfile.yHi);
  const spanHi = Math.max(neckProfile.yLo, neckProfile.yHi);
  // 颈部台阶的实例 pos 就在**肩平面**上：`973.dat:31` 把 1-4cyli 放在 (0,−4,0)，但矩阵 y 列是 (0,−8,0)
  // （旋转 + 反绕的半圆柱），局部 y=0 一端正好映射回世界 y=0 —— 也就是 s\973s01.dat 用单位阵建的那圈
  // 6 LDU 圆管所在平面（`1 16 0 0 0 6 0 0 0 1 0 0 0 6 4-4edge.dat`，line 91）。头坐在这个肩平面上，
  // 所以落座面取**轴线（肩平面）**，不取颈柱下探端，更不取旧目录"躯干顶 +1 片"的约定值。
  // 同时校验颈柱确实从肩平面往下走（y 列朝负），否则说明官方把颈柱翻转了、语义需要重新复核。
  if (!(yCol[1] < 0)) {
    throw new MinifigInterfaceError(
      'neck-direction-flipped',
      `${part} 颈部台阶的局部 y 列指向 ${r4(yCol[1])} LDU（官方朝下 = −8）；颈柱方向变了，落座面语义必须重新复核`,
      { part, file: parentRel, line: seed.from.line, yCol },
    );
  }
  // The lowest (largest DAT-y) coaxial ring bounds the shoulder plane.
  // Keep the cumulative instance translation; M * origin alone discards it.
  const faceAxis = [axis[0], Math.max(...coax.map(r => r.center[1])), axis[2]];
  return {
    part,
    axisLocalLdu: faceAxis,
    evidence: {
      neckInstance: { file: parentRel, line: seed.from.line, pos: seed.pos, matrix: seed.matrix, det: r4(matDet(seed.matrix)), scale: r4(matScale(seed.matrix)) },
      shoulderPlaneLdu: r4(axis[1]),
      faceAxisLdu: faceAxis.map(r4),
      neckDropLdu: r4(spanHi * yCol[1]),
      coaxialRing: { ref: coax[0].ref, file: coax[0].file, line: coax[0].line, center: coax[0].center, rMax: r4(coax[0].rMax) },
      coaxialCandidates: coax.length,
    },
  };
}

/**
 * ② 两髋承榫：**从胯件层级**读 hipstud（73200 → 3815c01 → 3815 → s/3815s01）。
 *
 * 左右两枚髋榫在 DAT 里互为镜像：`1 16 10 0 0 1 0 0 0 1 0 0 0 1 hipstud.dat` 与
 * `1 16 -10 0 0 -1 0 0 0 1 0 0 0 -1 hipstud.dat`——镜像体现在**矩阵**里（行列式 −1），
 * 榫轴心两轴（x、z）已含镜像，所以只取实例 `pos` 即可，不需要再按左右取反。
 * 校验的是「两枚榫的 pos 都是从同一父文件的单位阵父链直出」（矩阵只需是正交镜像），
 * 这样镜像件不会被误判成"坐标系不一致"。
 */
function measureHipPegs(reader) {
  const hipsPart = '73200';
  const instances = collectInstances(reader, datRefOf(hipsPart));
  const seeds = instances.filter((i) => /^hipstud\.dat$/i.test(baseNameOf(i.ref)));
  if (seeds.length !== 2) {
    throw new MinifigInterfaceError(
      'hip-seed-count',
      `从 ${hipsPart} 的层级里应读出 2 枚 hipstud（73200 → 3815c01 → 3815 → s/3815s01 的调用链），实测 ${seeds.length}；`
      + '官方镜像缺 parts/s/3815s01.dat 或 3815.dat 的引用链断裂时都会走到这里（不会退回旧目录的 lx=-1/0）。',
      { part: hipsPart, found: seeds.map((s) => `${s.from.file}:${s.from.line}`) },
    );
  }
  if (seeds[0].from.file !== seeds[1].from.file) {
    throw new MinifigInterfaceError('hip-not-single-part', `两枚 hipstud 不在同一个文件里（${seeds[0].from.file} vs ${seeds[1].from.file}），坐标不可比`, { part: hipsPart });
  }
  for (const s of seeds) {
    const det = matDet(s.matrix);
    // 只接受正交矩阵（±1 行列式的等轴镜像/旋转）：缩放或错切会让下面的 pos 直读失真
    const scale = matScale(s.matrix);
    if (!close(Math.abs(det), 1, 1e-6) || !close(scale, 1, 1e-6)) {
      throw new MinifigInterfaceError(
        'hip-transform-not-orthogonal',
        `髋榫实例矩阵不是正交等轴变换（det=${r4(det)} scale=${r4(scale)}），榫位置不能按实例 pos 直读`,
        { part: hipsPart, file: s.from.file, line: s.from.line, matrix: s.matrix },
      );
    }
  }
  const rows = seeds.map((s) => ({
    seed: s,
    // 榫基面/榫尖必须用**顶层累积变换**（seed.pos + seed.matrix），不能用实例 pos：
    // 右榫 `1 16 -10 0 0 -1 0 0 0 1 0 0 0 -1 hipstud.dat` 的局部 pos 就是 −10，
    // 而左榫的 +10 全靠矩阵 x 列的 +1 带出来 —— 拿实例 pos 直读会让两枚榫塌到同一 x 上。
    base: s.pos.slice(),
    tip: matApply(s.matrix, [0, -11, 0]).map((v, i) => v + s.pos[i]),
    det: matDet(s.matrix),
    extent: studExtent(reader, s),
  }));
  if (!close(rows[0].base[1], rows[1].base[1], CYL_TOL)) {
    throw new MinifigInterfaceError('hip-plane-mismatch', `两髋榫基面高度不一致（${rows[0].base[1]} vs ${rows[1].base[1]} LDU），拒绝合成一对`, { part: hipsPart });
  }
  const sorted = [...rows].sort((a, b) => a.base[0] - b.base[0]);
  return {
    part: hipsPart,
    matrixIdentity: seeds.every((s) => isIdentity(s.matrix)),
    pegs: sorted.map((r) => ({ lx: r.base[0], lz: r.base[2], axialLdu: r.base[1] })),
    evidence: sorted.map((r) => ({
      file: r.seed.from.file,
      line: r.seed.from.line,
      chain: r.seed.chain,
      instancePos: r.seed.pos,
      instanceMatrix: r.seed.instanceMatrix,
      matrixDet: r4(r.det),
      baseLdu: r.base.map(r4),
      tipLdu: r.tip.map(r4),
      widthLdu: r4(r.extent.width),
      depthLdu: r4(r.extent.depth),
    })),
  };
}

/** 方形榫的横向尺寸（LDU）：取轮廓线 |x| / |z| 的最大值。 */
function studExtent(reader, inst) {
  const record = reader.load(inst.ref, inst.from);
  let width = 0;
  let depth = 0;
  for (const line of record.lines) {
    if (line.type !== 2) continue;
    for (const p of line.points) {
      width = Math.max(width, Math.abs(p[0]) * matScale(inst.matrix));
      depth = Math.max(depth, Math.abs(p[2]) * matScale(inst.matrix));
    }
  }
  if (!(width > 0) || !(depth > 0)) {
    throw new MinifigInterfaceError('hip-extent-missing', `${record.rel} 没有可用的轮廓线，量不到榫身横向尺寸`, { file: record.rel });
  }
  return { width, depth };
}

/**
 * ③ 11303 帽冠中央 stud4a 管口（+ 区分侧壁细孔）。
 */
function measureCapTube(reader) {
  const part = '11303';
  const record = reader.load(datRefOf(part));
  const instances = collectInstances(reader, datRefOf(part));
  const seeds = instances.filter((i) => /^stud4[ao]?\.dat$/.test(baseNameOf(i.ref)) && i.chain.length === 1);
  if (seeds.length !== 1) {
    throw new MinifigInterfaceError(
      'tube-seed-count',
      `${part} 顶层应有且只有 1 个 stud4 系列中央管实例，实测 ${seeds.length}`,
      { part, seeds: seeds.map((s) => `${s.from.file}:${s.from.line} → ${s.ref}`) },
    );
  }
  const seed = seeds[0];
  const yCol = matApply(seed.matrix, [0, 1, 0]);
  if (Math.abs(yCol[1]) < 0.999) {
    throw new MinifigInterfaceError('axis-not-vertical', `${part} 中央管 ${seed.ref} 的局部 y 不竖直（→ ${JSON.stringify(yCol.map(r4))}）`, { part, line: seed.from.line });
  }
  const cyls = expandFrom(reader, seed).map((i) => cylOf(reader, i)).filter(Boolean);
  const rings = cyls.filter((c) => /ring/i.test(c.ref));
  if (!rings.length) {
    throw new MinifigInterfaceError('no-mouth-ring', `${part} 中央管 ${seed.ref} 内没有 4-4ringN 环，量不到管口内径`, { part, seed: { file: seed.from.file, line: seed.from.line } });
  }
  const offAxis = cyls.filter((c) => horizontal(c.center, seed.pos) > CYL_TOL);
  if (offAxis.length) {
    throw new MinifigInterfaceError('tube-not-single', `${part} 中央管子树里有偏离轴线的圆管：${offAxis.map((c) => `${c.ref}@${JSON.stringify(c.center)}`).join('、')}`, { part });
  }
  const mouthY = Math.max(...rings.map((c) => c.yHi));
  const inner = Math.min(...rings.map((c) => c.rMin));
  const outer = Math.max(...rings.map((c) => c.rMax));
  return {
    part,
    // cylOf has already composed the tube and ring transforms into hat DAT.
    axisLocalLdu: [seed.pos[0], mouthY, seed.pos[2]],
    innerLdu: inner,
    outerLdu: outer,
    evidence: {
      tube: { file: seed.from.file, line: seed.from.line, pos: seed.pos, matrix: seed.matrix, det: r4(matDet(seed.matrix)), ref: seed.ref },
      mouthRing: rings.map((c) => ({ ref: c.ref, file: c.file, line: c.line, innerLdu: r4(c.rMin), outerLdu: r4(c.rMax), yLo: c.yLo, scale: c.scale })),
      tubeLayers: cyls.map((c) => ({ ref: c.ref, line: c.line, innerLdu: r4(c.rMin), outerLdu: r4(c.rMax), yLo: c.yLo, yHi: c.yHi })),
      innerDiameterLdu: r4(inner * 2),
      sideNozzle: findSideNozzle(record),
    },
  };
}

/**
 * 侧壁细孔（官方名 "Top Pin Hole"）：11303.dat 里端点水平半径 ≈1.938 LDU（内径 ≈3.876 LDU）的 5 24 轮廓。
 * 只作**区分依据**，不进接口表。
 */
function findSideNozzle(record) {
  const candidates = [];
  for (const line of record.lines) {
    if (line.type !== 5 || line.points.length < 2) continue;
    const ends = [line.points[0], line.points[1]];
    const radii = ends.map((p) => Math.hypot(p[0], p[2]));
    if (radii.every((v) => Math.abs(v - 1.938) <= 0.002)) candidates.push(line);
  }
  if (!candidates.length) {
    throw new MinifigInterfaceError(
      'side-nozzle-missing',
      '11303.dat 里找不到端点水平半径 ≈1.938 LDU（内径 ≈3.876 LDU）的 5 24 侧壁轮廓；'
      + '无法证明"12 LDU 中央管 ≠ 官方名里的 Top Pin Hole"，拒绝把两者混为一谈。',
      { part: '11303' },
    );
  }
  return {
    note: '侧壁/后部细孔：内径 ≈3.876 LDU，与中央承榫管（12 LDU）不是同一个孔，故不进接口表',
    radiusLdu: 1.938,
    innerDiameterLdu: SIDE_NOZZLE_INNER_LDU,
    contourLines: candidates.length,
    samples: candidates.map((c) => ({ line: c.line, endpoints: [c.points[0], c.points[1]] })),
  };
}

/**
 * ④ 3626b：颈孔 socket + 头顶空心凸点 stud。
 */
function measureHead(reader) {
  const part = '3626b';
  const instances = collectInstances(reader, datRefOf(part));
  const sub = instances.filter((i) => /\/s\/3626bs02\.dat$/.test(i.ref) && i.depth === 0);
  if (sub.length !== 1) {
    throw new MinifigInterfaceError('head-subpart-missing', `${part} 顶层应恰好引用 1 次 s/3626bs02.dat（头顶凸点与颈孔都在其中），实测 ${sub.length}`, { part, refs: instances.map((i) => i.ref) });
  }
  if (!isIdentity(sub[0].matrix) || !isZeroPos(sub[0].pos)) {
    throw new MinifigInterfaceError('head-subpart-transform', `${part} → s/3626bs02.dat 不是单位阵（matrix=${JSON.stringify(sub[0].matrix)} pos=${JSON.stringify(sub[0].pos)}）`, { part });
  }
  const inner = expandFrom(reader, sub[0]).filter((i) => i !== sub[0]);
  const neck = inner.filter((i) => baseNameOf(i.ref) === '4-4cylo.dat' && Math.abs(i.pos[1] - 4) < 1e-6);
  if (neck.length !== 1) {
    throw new MinifigInterfaceError(
      'head-neck-missing',
      `${part} 的 s/3626bs02.dat 里找不到唯一的 4-4cylo 颈孔管（官方 \`1 16 0 4 0 6 0 0 0 20 0 0 0 6\`）`,
      { part, candidates: inner.filter((i) => /\.dat$/.test(i.ref)).map((i) => `${i.fullRef}:${i.from.line}@${JSON.stringify(i.pos)}`) },
    );
  }
  const neckScale = matScale(neck[0].matrix);
  if (!close(neckScale, 6, 1e-6)) {
    throw new MinifigInterfaceError('head-neck-radius', `${part} 颈孔管半径 ${neckScale} LDU ≠ 6 LDU`, { part, scale: neckScale });
  }
  // 3626b 的 DAT 原点在**头顶凸点基面**（LDraw y=0），头体从 y=0 长到 y=24（= 零件底面）；
  // 而目录 `ldrawOrigin[1]=3`（片）= 24 LDU，正是这个底面。于是"零件底面"在世界系 = 局部 y=24。
  // 判据：颈孔管 `1 16 0 4 0 6 0 0 0 20 0 0 0 6` 从 y=4 通到 y=24，其**下端内圈** `4-4ring2` 就在底面开口上，
  // 因此颈孔承榫面 = **头体底面**，不是颈孔管的起点 y=4（那里是头顶空心凸点的内壁）。
  const headBodyBottom = bboxFromText(reader.load(datRefOf(part)).text, ref => reader.load(ref).text).max[1];
  const segs = expandFrom(reader, neck[0]).filter((i) => i !== neck[0]).map((i) => cylOf(reader, i)).filter(Boolean);
  if (!segs.length) {
    throw new MinifigInterfaceError('head-neck-flat', `${part} 的 ${neck[0].ref} 子树里没有任何圆管/圆环，量不到颈孔管轴向范围`, { part, ref: neck[0].ref });
  }
  const neckBounds = bboxFromText(reader.load(neck[0].ref).text, ref => reader.load(ref).text);
  const neckBottom = Math.max(...[neckBounds.min[1], neckBounds.max[1]].map(y => matApply(neck[0].matrix, [0, y, 0])[1] + neck[0].pos[1]));
  if (!close(neckBottom, headBodyBottom, 1e-6)) {
    throw new MinifigInterfaceError(
      'head-bottom-unexpected',
      `${part} 头体底面量到 y=${r4(neckBottom)} LDU（官方为 ${headBodyBottom}）；头体高度语义需要重新复核`,
      { part, headBodyBottom: neckBottom },
    );
  }
  const bottom = headBodyBottom;
  const studs = inner.filter((i) => baseNameOf(i.ref) === 'stud2a.dat');
  if (studs.length !== 1) {
    throw new MinifigInterfaceError('head-stud-missing', `${part} 里应恰好有 1 个 stud2a（头顶空心凸点），实测 ${studs.length}`, { part });
  }
  const stud = studs[0];
  return {
    part,
    socket: { lx: neck[0].pos[0], lz: neck[0].pos[2], axialLdu: bottom, radiusLdu: neckScale },
    stud: { lx: stud.pos[0], lz: stud.pos[2], axialLdu: stud.pos[1] },
    evidence: {
      neck: { file: neck[0].from.file, line: neck[0].from.line, pos: neck[0].pos, matrix: neck[0].matrix, radiusLdu: r4(neckScale), bottomLdu: r4(bottom) },
      stud: { file: stud.from.file, line: stud.from.line, pos: stud.pos, matrix: stud.matrix },
    },
  };
}

// ---------------------------------------------------------------- LDU ↔ 世界 ↔ 目录条目

/**
 * 零件本地 LDU 点 → 世界 `[x格, y片, z格]`。**DAT → 世界只有这一条路径**：
 * 内部用 core 的 `localToWorld`（参数是"格"，y 传格数、函数内部 ×PLATE 成片）。
 *
 * 关键口径（务必与 core 一致，否则差整片）：
 *   · `partCenter` 的 y 就是零件**底面**（目录 `at[1]`，片），`localToWorld` 的 ly 是"底面起算的格"。
 *   · LDraw 的 y 向下、底面在 y = `ldrawOrigin[1] × 8`（片 → LDU）。
 *   · 所以本地 ly(格) = (ldrawOrigin[1]*8 − lduY) / LDU_PER_STUD = 底面起算的格数。
 */
export function datLduToWorld(def, ldu) {
  const origin = def.ldrawOrigin;
  if (!Array.isArray(origin) || origin.length !== 3 || !origin.every(Number.isFinite)) {
    throw new MinifigInterfaceError('ldraw-origin-missing', `零件 ${def.id ?? '(anon)'} 缺少有限三维 ldrawOrigin`);
  }
  const probe = { part: def.id ?? '(anon)', at: [0, 0, 0], rot: 0, up: '+y' };
  return localToWorld(probe, def, ldu[0] / LDU_PER_STUD + origin[0], (origin[1] * 8 - ldu[1]) / LDU_PER_STUD, -ldu[2] / LDU_PER_STUD + origin[2]);
}

/**
 * 世界点 → 目录 `minifig` 条目 `[lx(格), ly(片), lz(格)]`（逆运算，并用 `localToWorld` 回代复核）。
 *
 * 单位口径（容易搞错的一处）：`localToWorld` 的 ly 参数是**格**，内部 ×PLATE 才成片；
 * 而目录 `minifig` 条目的 ly 是**片**，`partConnectors` 读它时会先 ×PLATE 再交给 `localToWorld`。
 * 所以这里的换算常量 d 是"格"、返回值里的 ly 要 /PLATE 成片。不取整、不吸附网格。
 */
export function worldToMinifigEntry(def, world) {
  const probe = { part: def.id ?? '(anon)', at: [0, 0, 0], rot: 0, up: '+y' };
  const center = localToWorld(probe, def, 0, 0, 0);
  const d = [world[0] - center[0], (world[1] - center[1]) * PLATE, world[2] - center[2]];
  const back = localToWorld(probe, def, d[0], d[1], d[2]);
  if (![0, 1, 2].every((i) => close(back[i], world[i], 1e-6))) {
    throw new MinifigInterfaceError('entry-frame-mismatch', `目录条目换算不自洽：${JSON.stringify(d)} → ${JSON.stringify(back)} ≠ ${JSON.stringify(world)}`, { part: def.id, world, back });
  }
  return [r6(d[0]), r6(d[1] / PLATE), r6(d[2])];
}

// ---------------------------------------------------------------- 量测与目录副本

export const LIMITATIONS = Object.freeze([
  '只推导**接口**（连接面的轴心/轴向/半径与目录 minifig 条目）；碰撞盒 boxes 原样沿用目录值，既未修正也未放宽。',
  '不构成人仔链或整车的合法物理验收：按真实接口落位后目录代理盒仍可能互撞（out/continuation-20261112/seat-probe.json 记录的 torso×hips、hat×head 互撞属**预期未解**），也不是本模块的通过条件。',
  '11303 帽 ↔ 3626b 头的配合仍由引擎的「头顶 top 凸点 ↔ 帽 minifig socket」承担；模块不新造帽底承榫管。',
  '侧壁 ≈3.876 LDU 细孔（官方名 Top Pin Hole）不在接口表内；它只作为"12 LDU 中央管不是它"的区分依据。',
  '髋榫长在胯件（73200）层级上：承榫面写到躯干条目时靠两件 ldrawOrigin 的原点差换算，全程单位阵；任何非单位阵矩阵都会拒绝而不是近似。',
]);

/**
 * 量测（不碰目录、不写盘）。
 * @returns {{ root, ldrawRoots, reader, raw, sources, hashes, unresolved }}
 */
export function measureNativeInterfaces({ root = REPO_ROOT, ldrawRoots = DEFAULT_LDRAW_ROOTS } = {}) {
  const reader = createLdrawReader({ root, roots: ldrawRoots });
  const raw = {
    cap: measureCapTube(reader),
    neck: measureTorsoNeck(reader),
    hips: measureHipPegs(reader),
    head: measureHead(reader),
  };
  if (!close(raw.cap.innerLdu * 2, CENTER_TUBE_INNER_LDU, TOL_INNER)) {
    throw new MinifigInterfaceError(
      'cap-tube-diameter',
      `11303 中央管口内径 ${r4(raw.cap.innerLdu * 2)} LDU ≠ 验收口径 ${CENTER_TUBE_INNER_LDU} LDU（stud4 通用中央承榫管）；`
      + '官方镜像若变了几何，必须重新复核口径，不允许放宽阈值。',
      { part: '11303', innerLdu: r4(raw.cap.innerLdu * 2), expected: CENTER_TUBE_INNER_LDU, evidence: raw.cap.evidence.mouthRing },
    );
  }
  if (!close(raw.cap.axisLocalLdu[0], 0, CYL_TOL) || !close(raw.cap.axisLocalLdu[2], 0, CYL_TOL)) {
    throw new MinifigInterfaceError('cap-tube-off-centre', `11303 中央管不在零件本地中心（x=${raw.cap.axisLocalLdu[0]}, z=${raw.cap.axisLocalLdu[2]} LDU）`, { part: '11303' });
  }
  return {
    root,
    ldrawRoots: reader.roots,
    reader,
    raw,
    sources: reader.sources(),
    hashes: Object.fromEntries(reader.sources().map((s) => [s.path, s.sha256])),
    unresolved: [],
  };
}

/**
 * 76382 的**髋承榫面**（= 躯干壳体底部开口面，LDU）。
 *
 * 从 973.dat 的实体面量最低点：只统计 973.dat 与 s/973s01.dat 自身的三角形/四边形顶点（不含子零件），
 * 因为壳体底部那块开口面就在这两个文件里（`4 16 -14 0 -8 …` 一圈）。颈部细管是子图元，不会混进来。
 * 官方值 32 LDU（世界 4.86 − 4 = 0.86 片）。
 */
function measureTorsoSocketPlane(reader) {
  const files = ['parts/973.dat', 'parts/s/973s01.dat'];
  let lowest = -Infinity;
  for (const ref of files) {
    const rel = reader.relOf(ref);
    if (!rel) {
      throw new MinifigInterfaceError('torso-part-missing', `找不到 ${ref}（躯干壳体），无法量髋承榫面`, { ref });
    }
    const record = reader.load(ref);
    for (const line of record.lines) {
      if (line.type !== 3 && line.type !== 4) continue;
      for (const p of line.points) lowest = Math.max(lowest, p[1]);
    }
  }
  if (!Number.isFinite(lowest)) {
    throw new MinifigInterfaceError('torso-shell-face-missing', '973.dat / s/973s01.dat 没有任何实体面，量不到壳底承榫面', { files });
  }
  return lowest;
}

/** 由量测 + 目录 def（取 ldrawOrigin/size/h）生成四件的完整 minifig 表（本地口径）。 */
export function partTablesFromMeasurement(measurement, catalog) {
  const def = (id) => {
    const d = catalog?.parts?.[id];
    if (!d) throw new MinifigInterfaceError('part-missing-in-catalog', `目录里没有零件 ${id}`, { part: id });
    return { ...d, id };
  };
  const r = measurement.raw;
  const torsoDef = def('76382');
  const headDef = def('3626b');
  const capDef = def('11303');
  const hipsDef = def('73200');

  // 髋榫：胯件 DAT 系 → 躯干 DAT 系（按两件 ldrawOrigin 原点差），再落世界 → 目录条目。
  // 左右两枚榫的矩阵互为镜像（行列式 ±1），但榫轴心 x/z 就在实例 pos 里，故只需正交性校验（见 measureHipPegs）。
  const hipsOrigin = Array.isArray(hipsDef.ldrawOrigin) ? hipsDef.ldrawOrigin : null;
  const torsoOrigin = Array.isArray(torsoDef.ldrawOrigin) ? torsoDef.ldrawOrigin : null;
  if (!hipsOrigin || !torsoOrigin) {
    throw new MinifigInterfaceError('ldraw-origin-missing', '目录条目缺 ldrawOrigin：73200/76382 的原点差无法换算，拒绝用目录 h 之类的约定值代替', { hips: hipsOrigin, torso: torsoOrigin });
  }
  // 原点差：x/z 是格（×20 = LDU），y 是片（×8 = LDU）
  const shiftLdu = [
    (hipsOrigin[0] - torsoOrigin[0]) * LDU_PER_STUD,
    (hipsOrigin[1] - torsoOrigin[1]) * 8,
    (hipsOrigin[2] - torsoOrigin[2]) * LDU_PER_STUD,
  ];
  // **轴向（ly）取躯干一侧的承榫面，不取胯榫基面**：胯顶（世界 5.000）与躯干壳底（世界 0.860）之间
  // 隔着壳裙空腔，旧目录把 sockets 的 ly 写成 0（= 世界 0.86 处）才是真正的承接面。这里从 973 壳体量最低
  // 实体点（= 壳底开口面），把两髋的 lx/lz 与这个 ly 组合成 socket 条目 —— 与 minifig-dat-calibration 的
  // `torsoShellBottomPlates` 同一口径，但由官方 .dat 现算、不抄数值。
  const shellBottomLdu = measureTorsoSocketPlane(measurement.reader);
  if (Math.abs(shellBottomLdu - 32) > CYL_TOL) {
    throw new MinifigInterfaceError(
      'torso-socket-plane-unexpected',
      `76382 壳底承榫面量到 LDU y=${r4(shellBottomLdu)}（官方 973 壳体最低实体点 32 LDU）；髋承榫的轴向语义需要重新复核`,
      { part: '76382', shellBottomLdu },
    );
  }
  // 73200 自己的 peg 条目：髋榫基面（胯件本地 LDU y=0）→ 胯件自己的条目口径。
  // 旧目录 `pegs=[[-0.5,6,0],[0.5,6,0]]` 的 ly=6 是"胯顶 +1 片"的建模约定，不是榫基面（胯顶 = 5.000 片）。
  const hipsPegs = [...r.hips.pegs]
    .sort((a, b) => a.lx - b.lx)
    .map((p) => worldToMinifigEntry(hipsDef, datLduToWorld(hipsDef, [p.lx, p.axialLdu, p.lz])));
  // 躯干的 socket 条目：胯件系的 x/z（经 ldrawOrigin 原点差换到躯干系）+ 躯干自己的壳底承榫面。
  const hipAxisLdu = (p) => [p.lx + shiftLdu[0], 0, p.lz + shiftLdu[2]];
  const hipPegs = [...r.hips.pegs]
    .sort((a, b) => a.lx - b.lx)
    .map((p) => {
      const axis = datLduToWorld(torsoDef, hipAxisLdu(p));
      const plane = datLduToWorld(torsoDef, [0, shellBottomLdu, 0]);
      return worldToMinifigEntry(torsoDef, [axis[0], plane[1], axis[2]]);
    });
  for (const [partId, pegs] of [['73200', hipsPegs], ['76382', hipPegs]]) {
    if (pegs.length !== 2 || !(pegs[0][0] < pegs[1][0]) || !close(pegs[0][0], -pegs[1][0], 1e-6)) {
      throw new MinifigInterfaceError('hip-pair-asymmetric', `${partId} 的两枚髋榫条目不成左右对称对：${JSON.stringify(pegs)}`, { part: partId, pegs });
    }
    if (!close(pegs[0][1], pegs[1][1], 1e-9) || !close(pegs[0][2], pegs[1][2], 1e-9)) {
      throw new MinifigInterfaceError('hip-pair-plane-mismatch', `${partId} 的两枚髋榫条目不在同一 ly/lz 上：${JSON.stringify(pegs)}`, { part: partId, pegs });
    }
  }
  const neckPeg = worldToMinifigEntry(torsoDef, datLduToWorld(torsoDef, r.neck.axisLocalLdu));
  const headSocket = worldToMinifigEntry(headDef, datLduToWorld(headDef, [r.head.socket.lx, r.head.socket.axialLdu, r.head.socket.lz]));
  const capSocket = worldToMinifigEntry(capDef, datLduToWorld(capDef, r.cap.axisLocalLdu));

  return {
    '73200': {
      minifig: { pegs: hipsPegs },
      sources: { pegs: 'catalog/ldraw/parts/73200.dat → 3815c01.dat → 3815.dat → s/3815s01.dat:29-30 的 hipstud 实例基面（胯件本地口径）' },
    },
    '76382': {
      minifig: { pegs: [neckPeg], sockets: hipPegs },
      sources: {
        pegs: 'catalog/ldraw/parts/973.dat:31 颈部台阶实例的端面中心；轴心由 s/973s01.dat 的同轴 4-4 圆管定',
        sockets: 'catalog/ldraw/parts/s/3815s01.dat:29-30 的两枚 hipstud 基面（胯件系，经 73200/76382 的 ldrawOrigin 原点差换到躯干系）',
      },
    },
    '3626b': {
      minifig: { sockets: [headSocket] },
      sources: { sockets: 'catalog/ldraw/parts/s/3626bs02.dat 的 4-4cylo ×6 颈孔管下端' },
    },
    '11303': {
      minifig: { sockets: [capSocket] },
      clearAntistudCells: true,
      sources: {
        sockets: 'catalog/ldraw/parts/11303.dat:20 的 stud4a 中央管（4-4ring3 → 内径 12 LDU）管口',
        antistudCells: '同一处接口改由 minifig.sockets 表达，旧 antistudCells 条目被清空（不双造受体）',
      },
    },
  };
}

/**
 * 主入口：量测 → 目录副本 + 逐字段 diff + 链（全部经 snapPart）。
 *
 * @param catalog 目录（只读，不会被改动）
 * @param opts.root / opts.ldrawRoots / opts.measurement
 * @returns {{ catalog, parts, diff, measurement, sources, hashes, chain, ports, unresolved, limitations, note }}
 */
export function applyNativeMinifigInterfaces(catalog, { root = REPO_ROOT, ldrawRoots = DEFAULT_LDRAW_ROOTS, measurement = null } = {}) {
  if (!catalog || typeof catalog !== 'object' || !catalog.parts) {
    throw new MinifigInterfaceError('catalog-invalid', '需要一个含 parts 字段的目录对象', { keys: catalog ? Object.keys(catalog) : null });
  }
  const m = measurement || measureNativeInterfaces({ root, ldrawRoots });
  const tables = partTablesFromMeasurement(m, catalog);

  const parts = { ...catalog.parts };
  const diff = [];
  for (const [partId, patch] of Object.entries(tables)) {
    const before = parts[partId];
    if (!before) throw new MinifigInterfaceError('part-missing-in-catalog', `目录里没有零件 ${partId}`, { part: partId });
    const next = { ...before, minifig: { ...patch.minifig } };
    const keys = new Set([...Object.keys(before.minifig || {}), ...Object.keys(next.minifig || {})]);
    for (const key of keys) {
      const b = JSON.stringify(before.minifig?.[key] ?? null);
      const a = JSON.stringify(next.minifig?.[key] ?? null);
      if (b !== a) {
        diff.push({ partId, field: `minifig.${key}`, before: JSON.parse(b), after: JSON.parse(a), source: patch.sources?.[key] ?? null });
      }
    }
    if (patch.clearAntistudCells) {
      next.antistudCells = [];
      if (Array.isArray(before.antistudCells) && before.antistudCells.length) {
        diff.push({
          partId,
          field: 'antistudCells',
          before: JSON.parse(JSON.stringify(before.antistudCells)),
          after: [],
          source: patch.sources?.antistudCells ?? null,
          reason: '中央 stud4a 管口已用 minifig.sockets 表达；清空旧反凸点，避免同一处接口出现两个受体（旧值世界位置也偏）',
        });
      }
    }
    parts[partId] = next;
  }

  const out = { ...catalog, parts };
  const ports = {};
  for (const id of CHAIN_PARTS) {
    ports[id] = partConnectors({ id, part: id, at: [0, 0, 0], rot: 0, up: '+y' }, parts[id]);
  }
  return {
    catalog: out,
    parts,
    diff,
    measurement: m,
    sources: m.sources.map((s) => ({ ...s })),
    hashes: { ...m.hashes },
    chain: measureChain(out, ports),
    ports,
    unresolved: m.unresolved.map((u) => ({ ...u })),
    limitations: LIMITATIONS.slice(),
    note: '目录副本；输入 catalog 未被改动。boxes 原样保留、未参与推导。',
  };
}

/**
 * chain reference helper：**只用 snapPart** 求 73200 → 76382 → 3626b → 11303 的世界偏移。
 *
 * 每一跳都按「谁的凸点插进谁的孔」定父子：
 *   hips(73200) 的 minifig peg  →  torso(76382) 的 minifig socket
 *   torso(76382) 的 minifig peg →  head(3626b) 的 minifig socket
 *   head(3626b) 的 top 凸点      →  hat(11303) 的 minifig socket
 *
 * @param catalogOrParts 目录或 parts 表（必须是**已应用原生接口**的那份）
 * @param portsIn 可选的预计算连接器（省略时用 partConnectors 现算）
 * @param hip 胯件实例（默认坐姿，沿用 out/continuation-20261112/seat-probe.mjs 的 `seated-v1`）
 */
export function measureChain(catalogOrParts, portsIn = null, hip = { id: 'hips', part: '73200', at: [0, 0, 0], pose: 'seated-v1', rot: 0 }) {
  const parts = catalogOrParts?.parts ?? catalogOrParts;
  const defOf = (id) => {
    const d = parts?.[id];
    if (!d) throw new MinifigInterfaceError('part-missing-in-catalog', `目录里没有零件 ${id}`, { part: id });
    return d;
  };
  const portsOf = (id) => portsIn?.[id]
    ?? partConnectors({ id, part: id, at: [0, 0, 0], rot: 0, up: '+y' }, defOf(id));
  const findStud = (id, kind, role) => {
    const idx = portsOf(id).studs.findIndex((s) => s.kind === kind && (!role || s.role === role));
    if (idx < 0) {
      throw new MinifigInterfaceError('chain-anchor-missing', `${id} 没有 kind=${kind}${role ? ` role=${role}` : ''} 的凸点，链无法落地`, { part: id });
    }
    return idx;
  };
  const findReceptor = (id, kind, role) => {
    const idx = portsOf(id).receptors.findIndex((r) => r.kind === kind && (!role || r.role === role));
    if (idx < 0) {
      throw new MinifigInterfaceError('chain-anchor-missing', `${id} 没有 kind=${kind}${role ? ` role=${role}` : ''} 的受体，链无法落地`, { part: id });
    }
    return idx;
  };

  const members = [{ ...hip, rot: hip.rot ?? 0 }];
  const links = [];
  const push = (parentId, childSpec, studIndex, receptorIndex) => {
    const parent = members.find((x) => x.id === parentId);
    const snapped = snapPart(parent, defOf(parent.part), studIndex, childSpec, defOf(childSpec.part), receptorIndex);
    members.push(snapped);
    links.push({ a: parentId, b: childSpec.id, studIndex, receptorIndex });
    return snapped;
  };

  push('hips', { id: 'torso', part: '76382', rot: hip.rot ?? 0 }, findStud('73200', 'minifig', 'peg'), findReceptor('76382', 'minifig', 'socket'));
  push('torso', { id: 'head', part: '3626b', rot: hip.rot ?? 0 }, findStud('76382', 'minifig', 'peg'), findReceptor('3626b', 'minifig', 'socket'));
  push('head', { id: 'hat', part: '11303', rot: hip.rot ?? 0 }, findStud('3626b', 'top'), findReceptor('11303', 'minifig', 'socket'));

  return { members, links };
}

/**
 * 文本源文件的「行尾无关」sha256：按 UTF-8 解码后把 CRLF 归一化为 LF 再取指纹。
 *
 * `catalog/parts.json`、`part-pose.js`、`loader.mjs`、`minifig-cavity-boxes.json`
 * 这类文本文件归 git `text` 管：仓库内按 LF 存储，Windows 检出（`text=auto` /
 * `core.autocrlf=true`）后工作区是 CRLF。直接对原始字节取 sha256，同一份提交在两个
 * 平台上会算出不同指纹，`minifig-collision-covers.json` 冻结的哈希就会在 Windows 上
 * 假报 `collision-cover-stale`，含人仔的整车（如 `examples/60239`）直接无法 validate。
 * 与 `src/core/assets-v1/index.js` 的 `normSha` 同口径。
 *
 * `.dat` 源不适用：它们由 `.gitattributes` 的 `-text` 钉死为仓库原字节，跨平台稳定，
 * 仍按原始字节计算（见 `createLdrawReader().sources()` 与下面的 `sourceChanged`）。
 */
export function sha256Text(bytes) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes);
  return createHash('sha256').update(Buffer.from(text.split('\r\n').join('\n'), 'utf8')).digest('hex');
}
export const sha256TextFile = (file) => sha256Text(fs.readFileSync(file));

let _cachedCavityBoxes = null, _cachedCavityHash = null, _cachedCollisionCovers = null;
function loadCavityBoxes() {
  if (!_cachedCavityBoxes) {
    const bytes = fs.readFileSync(path.join(HERE, 'minifig-cavity-boxes.json'));
    _cachedCavityHash = sha256Text(bytes);
    _cachedCavityBoxes = JSON.parse(bytes);
  }
  return _cachedCavityBoxes;
}
function loadCollisionCovers() {
  if (!_cachedCollisionCovers) {
    loadCavityBoxes();
    const covers = JSON.parse(fs.readFileSync(path.join(HERE, 'minifig-collision-covers.json'), 'utf8'));
    const poseHash = sha256TextFile(path.join(HERE, 'part-pose.js'));
    const builderHash = sha256TextFile(path.join(HERE, '..', 'ldraw', 'part-pose.mjs'));
    // `.dat` 碎片按原始字节比对：`.gitattributes` 用 `-text` 钉死其仓库字节，跨平台一致。
    const sourceChanged = (covers.sourceHashes ?? []).some(s => createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, s.path))).digest('hex') !== s.sha256);
    const loaderHash = sha256TextFile(path.join(HERE, '..', 'ldraw', 'loader.mjs'));
    const catalogHash = sha256TextFile(path.join(REPO_ROOT, 'catalog', 'parts.json'));
    if (covers.version !== 1 || covers.catalogSourceSha256 !== catalogHash || covers.sourceSha256 !== _cachedCavityHash || covers.poseSourceSha256 !== poseHash || covers.poseBuilderSourceSha256 !== builderHash || covers.meshLoaderSha256 !== loaderHash || sourceChanged) {
      throw new MinifigInterfaceError('collision-cover-stale', '碰撞覆盖资料与材料盒或姿态源不一致，请运行 node tools/build-minifig-collision-covers.mjs 重建');
    }
    _cachedCollisionCovers = covers;
  }
  return _cachedCollisionCovers;
}

/**
 * 量测 73200 在 `seated-v1` 坐姿下腿后侧（s/3816s02.dat 与 s/3817s02.dat 的 4-4ndis.dat）
 * 经同一关节变换（`POSES['seated-v1'].joints[0]`）旋转为朝下（`-y`）后的两个承榫孔条目。
 */
export function measureSeatedCalfSockets73200(reader, hipsDef) {
  const instances = collectInstances(reader, '73200');
  const calfDiscs = instances.filter((inst) => (
    baseNameOf(inst.ref) === '4-4ndis.dat'
    && /381[67]s02\.dat$/i.test(inst.from?.file ?? '')
  ));
  if (!calfDiscs.length) {
    throw new MinifigInterfaceError('seated-calf-socket-missing', '73200 (s/3816s02.dat, s/3817s02.dat) 未找到腿后侧反凸点圆盘 4-4ndis.dat', { part: '73200' });
  }
  const backZ = Math.max(...calfDiscs.map((inst) => inst.pos[2]));
  const rearOpenings = calfDiscs
    .filter((inst) => close(inst.pos[2], backZ, CYL_TOL))
    .sort((a, b) => a.pos[0] - b.pos[0]);
  if (rearOpenings.length !== 2) {
    throw new MinifigInterfaceError('seated-calf-socket-count', `73200 腿后侧开口面 z=${r4(backZ)} LDU 应有 2 个反凸点孔，实测 ${rearOpenings.length}`, { part: '73200', backZ });
  }
  const joint = POSES['seated-v1']?.joints?.[0];
  if (!joint) {
    throw new MinifigInterfaceError('seated-pose-joint-missing', 'POSES["seated-v1"] 缺少腿部旋转关节定义', { pose: 'seated-v1' });
  }
  const jt = jointTransform(joint);
  const entries = rearOpenings.map((inst) => {
    const posedLdu = rotatePointLdu(jt, inst.pos);
    const world = datLduToWorld(hipsDef, posedLdu);
    return worldToMinifigEntry(hipsDef, world);
  });
  return {
    entries,
    evidence: rearOpenings.map((inst) => ({
      file: inst.from.file,
      line: inst.from.line,
      rawPosLdu: inst.pos.map(r4),
      posedPosLdu: rotatePointLdu(jt, inst.pos).map(r4),
    })),
  };
}

/**
 * 在 `applyNativeMinifigInterfaces` 基础上，叠加从官方 .dat 测得的 0.01 格保留空腔实体盒（`minifig-cavity-boxes.json`）、
 * 73200 坐姿分件角色（`boxRoles`: `'legs'` / `'hip'`）以及 73200 坐姿腿后侧双底孔（`minifig.poseSockets['seated-v1']`）。
 */
export function applyMinifigCavityCalibration(catalog, options = {}) {
  const base = applyNativeMinifigInterfaces(catalog, options);
  const cavity = loadCavityBoxes();
  const covers = loadCollisionCovers();
  const parts = { ...base.parts };
  const hipsDef = { ...parts['73200'], id: '73200' };
  const seatedCalf = measureSeatedCalfSockets73200(base.measurement.reader, hipsDef);

  for (const [partId, rec] of Object.entries(cavity.parts ?? {})) {
    const prev = parts[partId];
    if (!prev) continue;
    const frame = covers.frames?.[partId];
    if (!frame || JSON.stringify(prev.size) !== JSON.stringify(frame.size) || JSON.stringify(prev.ldrawOrigin) !== JSON.stringify(frame.ldrawOrigin)) throw new MinifigInterfaceError('collision-cover-frame-mismatch', `零件 ${partId} 的目录尺寸或 LDraw 原点与受控材料代理不一致，必须重新测量，不能套用旧代理`);
    const next = {
      ...prev,
      boxes: rec.boxes.map((b) => b.slice()),
      collisionCovers: Object.fromEntries(Object.entries(covers.parts[partId] ?? {}).map(([pose, value]) => [pose, value.boxes.map(b => b.slice())])),
    };
    if (!next.collisionCovers['stand-v1'] || (rec.boxRoles && !next.collisionCovers['seated-v1'])) throw new MinifigInterfaceError('collision-cover-missing', `零件 ${partId} 缺少与材料盒对应的碰撞覆盖`);
    const measuredPoses = Object.entries(covers.parts[partId] ?? {}).filter(([, value]) => Array.isArray(value.posedBoxes));
    if (measuredPoses.length) next.poseBoxes = Object.fromEntries(measuredPoses.map(([pose, value]) => [pose, value.posedBoxes.map(b => b.slice())]));
    if (Array.isArray(rec.boxRoles)) {
      next.boxRoles = rec.boxRoles.slice();
    }
    delete next.boxesIncomplete;
    delete next.boxesLimitations;
    if (partId === '73200') {
      next.poseChildColorInheritance = true;
      next.minifig = {
        ...(next.minifig ?? {}),
        poseSockets: {
          ...(next.minifig?.poseSockets ?? {}),
          'seated-v1': seatedCalf.entries.map((e) => e.slice()),
        },
      };
    }
    parts[partId] = next;
  }

  const out = {
    ...base.catalog,
    parts,
    _minifigCavityCalibrated: true,
  };
  const ports = {};
  for (const id of CHAIN_PARTS) {
    ports[id] = partConnectors({ id, part: id, at: [0, 0, 0], rot: 0, up: '+y' }, parts[id]);
  }
  return {
    ...base,
    catalog: out,
    parts,
    ports,
    seatedCalf,
  };
}
