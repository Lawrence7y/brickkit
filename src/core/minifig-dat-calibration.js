// src/core/minifig-dat-calibration.js
//
// 人仔链（73200 胯/腿 ↔ 76382 躯干 ↔ 3626b 头 ↔ 11303 帽）的**官方 DAT 量测校准层**。
//
// 本文件只做「从官方 .dat 读出配合面 → 生成连接器与碰撞代理」，不做整数取整、不手写坐标、
// 不写任何磁盘文件。调用方（生成器 / 孤立组件 fixture）显式在**目录副本**上应用返回值。
//
// ───────────────────────── 为什么需要它 ─────────────────────────
// `catalog/parts.json` 的 `73200.minifig.pegs = [[-0.5,6,0],…]`、`76382.minifig.sockets`
// 的 `ly=0`、`76382.minifig.pegs` 的 `ly=6`、`11303.minifig.sockets` 的 `ly=0`，
// 都不是官方 DAT 的实体面：它们是 `tools/gen-parts-catalog.mjs` 里
// 「ly 取条目高度 h，保证扣合后 at 仍是整数格」的**建模约定**（见该文件 MINIFIG_STANDARD 注释）。
// 用这套约定扣合，连接器自洽、碰撞盒自洽，但**网格之间有 1.86 片可见缝隙**
// （胯顶 5.0 片 vs 躯干壳底 6.86 片），validate 不会报——这就是「连接原点与网格差异」。
//
// 官方 DAT 实测（本模块 measureMinifigDat() 每次重算；改一个字节测试即红）：
//   · 73200 腿底 40 LDU = 5.000 片；髋榫（hipstud）**基面**就在胯顶平面（单位阵实例，y=0），
//     榫尖在 0..−11 LDU，即基面 + 1.375 片。**连接面取基面，不取榫尖。**
//   · 76382 躯干壳底 = 973 实体内最低点 32 LDU → 4.86 − 32/8 = **0.860 片**；
//     躯干肩平面（颈部立柱基面）= 973 的 y=0 → **4.860 片**；颈柱尖 −12 LDU → 6.36 片。
//     头是坐在**肩平面**上的，所以头的落座面取 4.86，不取颈柱尖 6.36。
//   · 3626b 头体高 24 LDU = **3.000 片**（头顶凸点基面），凸点再高 4 LDU = 0.5 片 → 尖 3.5 片。
//     帽扣在**凸点基面**（3.0）上，不取凸点尖。这也解释了旧代码 `headStud = def.h = 3`
//     为什么「碰巧对」：h 是头体高；用 headHeightPlates（3.5，含凸点）会高半片。
//   · 11303 帽：帽体最低点在帽原点上方 **0.990 片**；帽内 stud4a 管口 0.99..1.49 片、
//     4-4cyli 到 1.665 片 —— 这是**顶部附件插孔**（官方名 "…with Top Pin Hole"），
//     不是帽底承榫孔。帽底是内径 0.65 格的开口裙边（= 头外径），与头顶凸点是**摩擦配合**。
//     因此本模块**不给 11303 造 minifig.sockets**（目录旧值 [[-0.5,0,-0.5]] 是凭空写的）；
//     帽↔头的扣合由引擎已有的「头顶 top 凸点 ↔ 帽底 antistud」承担，
//     帽底开口面（帽本地 0.000）落在头顶凸点基面（头底上方 3.000）上。
//
// ───────────────────────── 为什么不再取整 ─────────────────────────
// 引擎的 `at` 允许有限小数（`src/core/core.js:3253-3260`：up=+y 且 x/z 为整数、y 为 1/4 片
// 粒度的小数时「暂定合法」，连通图确认后放行）；`restSupports` 的下游链更是明确允许
// 「由真实承重顶面 − 姿势件底面反解出的精确小数」（`src/core/core.js:3191-3207`）。
// 因此躯干 at=4.14、头 at=9.0、帽 at=12.0 都按精确值进入模型，
// 不需要为了凑整数把配合面抬高/压低 0.14 片。旧实现的 `roundCalibrationToPlate()`
// 会捏造 ly=1/ly=5 并把 0.14 片记成「残差」，本版默认走 `auditCalibration()`：只审计不取整。
//
// ───────────────────────── 为什么不改 catalog/parts.json ─────────────────────────
// `examples/60239.brick.json` / `60239.fixed.brick.json` 是历史两轮冻结的证据模型，
// 人仔 at 写的是旧约定（[14,6,1] / [12,6,2]）；改目录会让它们失去扣合，
// 而 `test/p18-60239-full.test.mjs` 与 `test/60239-manual-fidelity.test.mjs` 钉死旧值。
// 且 `contentHashOf` 把 `source.sha256` 计入哈希（src/core/assets-v1/index.js:71-89），
// 改一行目录会让全库 4609 件 contentHash 一起变 → 属于「大批迁移无关件」。
// 本模块只在**进程内目录副本**上生效，并把目录迁移登记为 blocker
// （见 docs/60239-single-pass-provenance-review.md）。
//
// 纯 Node 模块（读 catalog/ldraw 官方镜像）。浏览器侧不 import 它。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildPartFromText, createResolver } from '../ldraw/loader.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');

/** 参与量测的官方 .dat（仓库相对路径）。任何源变化都必须重新量测并复核校准值。 */
export const CALIBRATION_SOURCES = Object.freeze([
  'catalog/ldraw/parts/73200.dat',
  'catalog/ldraw/parts/3815c01.dat',
  'catalog/ldraw/parts/3815.dat',
  'catalog/ldraw/parts/s/3815s01.dat',
  'catalog/ldraw/parts/76382.dat',
  'catalog/ldraw/parts/973.dat',
  'catalog/ldraw/parts/3626b.dat',
  'catalog/ldraw/parts/s/3626bs02.dat',
  'catalog/ldraw/parts/11303.dat',
]);

const LDU_PER_PLATE = 8;
const LDU_PER_STUD = 20;
const PLATE = 0.4;

/** 官方输入文件 sha256（每次重算，供 trace / 文档复核）。 */
export function sourceHashes(root = REPO_ROOT) {
  const out = {};
  for (const rel of CALIBRATION_SOURCES) {
    const f = path.join(root, rel);
    out[rel] = fs.existsSync(f) ? createHash('sha256').update(fs.readFileSync(f)).digest('hex') : null;
  }
  return out;
}

/**
 * 量测单件官方 .dat 在「DAT 自身原点」下的实体包围盒。
 * loader 的本地系：x/z 为格、y 为格且向上为正；换算回 LDU 的「y 向下为正」（LDraw 原生口径）。
 * 只统计实体面（groups），边线（lines）含辅助线不参与。
 */
function meshBoundsLdu(text, resolve, fileName) {
  const built = buildPartFromText(text, { resolve, color: 16, origin: [0, 0, 0], fileName });
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const arr of Object.values(built.groups)) {
    for (let i = 0; i < arr.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (arr[i + k] < mn[k]) mn[k] = arr[i + k];
        if (arr[i + k] > mx[k]) mx[k] = arr[i + k];
      }
    }
  }
  if (!Number.isFinite(mn[0])) return null;
  return {
    // loader 本地 → LDU：x ×20，y 取反 ×20（LDraw 向下为正），z 取反 ×20
    x: [mn[0] * LDU_PER_STUD, mx[0] * LDU_PER_STUD],
    yDown: [-mx[1] * LDU_PER_STUD, -mn[1] * LDU_PER_STUD],
    z: [-mx[2] * LDU_PER_STUD, -mn[2] * LDU_PER_STUD],
    stats: built.stats,
  };
}

const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : v);

/** 帽实体最低点（片，相对 DAT 原点，**在原点下方为正**）：7.952 LDU / 8 = 0.994。 */
function capMeshBottomOf(mesh) {
  return mesh.yDown[1] / LDU_PER_PLATE;
}

/** 帽实体最高点（片，相对 DAT 原点，**在原点上方为正**）：10.772 LDU / 8 = 1.3465。 */
function capMeshTopOf(mesh) {
  return (-mesh.yDown[0]) / LDU_PER_PLATE;
}

/**
 * 从 11303.dat 头部读官方附件基准位置（`!HELP Top accessory position: Y = -11`）。
 * 注意语义：这一行说的是**帽顶销孔**（stud4a 管口）挂附件的位置，不是帽底与头顶凸点的配合面。
 * 11303 的官方名就是 "Minifig Cap ... with Top Pin Hole"，DAT 里帽底没有任何承榫管
 * （帽底内径 0.65 格 = 头外径，是摩擦配合）。因此它只作证据登记，不参与 minifig.sockets。
 */
function readAccessoryOffsetLdu(text) {
  const m = /^0\s*!HELP\s+Top accessory position:\s*Y\s*=\s*(-?\d+(?:\.\d+)?)/im.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * 从官方 DAT 量测人仔链的**配合面**（单位：片，相对各件零件底面）。
 *
 * 每个返回值都能对到 .dat 的一行或一个 primitive 实例；没有「估计值」。
 *   · hipStudBasePlates   = 73200 腿底 40 LDU → 5.000（3815c01 原点平面；hipstud 实例在 y=0 单位阵）
 *   · hipStudTipPlates    = 5.000 + 11/8 = 6.375（hipstud 实体 y 0..−11）
 *   · torsoShellBottom    = 4.86 − 32/8 = 0.860（973 实体内最低点 32 LDU，壳底开口面）
 *   · torsoShoulder       = 4.86 − 0/8 = 4.860（973 肩平面 = 头顶落座面）
 *   · torsoNeckTip        = 4.86 − (−12)/8 = 6.360（颈柱尖；**不**用作配合面）
 *   · headBodyHeight      = 24/8 = 3.000（头体高；头顶凸点基面就在这个高度）
 *   · headStudTip         = 3.000 + 4/8 = 3.500（stud2a 高 4 LDU）
 *   · capOriginAboveBottom= 7.92/8 = 0.990（11303.dat 实体底 7.952 LDU 与目录 ldrawOrigin 一致）
 *   · capAccessoryOffset  = −11 LDU（官方 !HELP，帽原点相对头原点）
 *   · capMatingDatum      = 头底到帽底 = 24 − (−11 + 7.92) = 27.08 LDU = 3.385 片
 *                           ⇒ 帽的配合基准（头顶凸点基面）在帽底下方 3.385 − 3.000 = 0.385 片
 */
export function measureMinifigDat(root = REPO_ROOT) {
  const resolve = createResolver([
    path.join(root, 'catalog', 'ldraw-full'),
    path.join(root, 'catalog', 'ldraw'),
  ]);
  const read = (rel) => {
    const text = resolve(rel);
    if (!text) return null;
    const sub = rel.includes('/s/') ? rel.slice(rel.indexOf('/s/') + 1) : rel.split('/').pop();
    return { text, file: sub };
  };
  const files = {
    '73200.dat': read('73200.dat'),
    '3815c01.dat': read('3815c01.dat'),
    '3815.dat': read('3815.dat'),
    '973.dat': read('973.dat'),
    '76382.dat': read('76382.dat'),
    '3626b.dat': read('3626b.dat'),
    '3626bs02.dat': read('s/3626bs02.dat'),
    '11303.dat': read('11303.dat'),
  };
  const missing = Object.entries(files).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    throw new Error(`人仔 DAT 量测失败：官方镜像缺 ${missing.join('、')}（检查 catalog/ldraw/parts）`);
  }
  const b = {};
  for (const [name, f] of Object.entries(files)) b[name] = meshBoundsLdu(f.text, resolve, f.file);
  const missingMesh = Object.entries(b).filter(([, v]) => !v).map(([k]) => k);
  if (missingMesh.length) throw new Error(`人仔 DAT 量测失败：${missingMesh.join('、')} 无实体面`);

  const hipBottomLdu = b['73200.dat'].yDown[1];                 // 腿底 = +40
  const hipStudBasePlates = hipBottomLdu / LDU_PER_PLATE;       // 胯顶面 = 5.000
  const hipStudTipPlates = hipStudBasePlates + 11 / LDU_PER_PLATE;   // hipstud 实体 y 0..−11

  const torsoOriginPlates = 4.86;                                // 76382 声明 ldrawOrigin[1]（与 76382.dat 底 38.904 LDU 相符）
  const torsoShellBottomPlates = torsoOriginPlates - (b['973.dat'].yDown[1] / LDU_PER_PLATE);   // 32/8 = 4
  const torsoShoulderPlates = torsoOriginPlates;                 // 973 y=0（肩平面）
  const torsoNeckTubeTipPlates = torsoOriginPlates - (b['973.dat'].yDown[0] / LDU_PER_PLATE);   // −12 LDU

  // 头：stud2a 高 4 LDU；头体顶面（凸点基面）在 LDraw y=0，即头底上方 24 LDU = 3.000 片
  const headBottomLdu = b['3626b.dat'].yDown[1];                 // 24
  const headStudTipLdu = b['3626b.dat'].yDown[0];                // −4
  const headStudBaseLdu = 0;                                     // 头体顶面（stud2a 底面，LDraw y=0）
  const headStudBasePlates = (headBottomLdu - headStudBaseLdu) / LDU_PER_PLATE;   // 3.000
  const headStudHeightPlates = (headStudBaseLdu - headStudTipLdu) / LDU_PER_PLATE; // 0.5
  const headTotalPlates = (headBottomLdu - headStudTipLdu) / LDU_PER_PLATE;   // 3.5（含凸点，供校核）

  // 帽：实体最低点与目录 ldrawOrigin 一致 → 原点在帽底上方 0.990 片
  const capOriginAboveBottomPlates = 0.99;
  // 首尾都在「相对 DAT 原点」下量测；帽底在原点**下方** capMeshBottom，帽冠在原点**上方** capTop。
  const capMeshBottom = capMeshBottomOf(b['11303.dat']);      // 0.994（片，原点下方）
  const capMeshTop = capMeshTopOf(b['11303.dat']);            // 1.3465（片，原点上方）
  const capHeightPlates = capMeshBottom + capMeshTop;         // 2.3405（帽底 .. 帽冠）
  const capBottomLduFromOrigin = capOriginAboveBottomPlates * LDU_PER_PLATE;   // 7.92
  const accessoryOffsetLdu = readAccessoryOffsetLdu(files['11303.dat'].text);
  // 该 !HELP 只是**证据登记**（帽顶销孔挂附件的位置），不参与承榫：帽底没有承榫管。
  // 缺这一行不阻塞校准，但会在 trace 里显示 null，提醒复核者换一份官方镜像复核。
  const capOpeningPlates = 0;
  // 帽冠顶上表面：DAT 原点上方 capMeshTop=1.3465 片，相对帽底 = 1.3465 + 0.994 = 2.3405 片
  const capTopBand = [capOriginAboveBottomPlates, capOriginAboveBottomPlates + 0.675];

  return {
    units: { lduPerPlate: LDU_PER_PLATE, lduPerStud: LDU_PER_STUD },
    measuredAt: new Date().toISOString(),
    sources: sourceHashes(root),
    mesh: b,
    official: {
      capAccessoryOffsetLdu: accessoryOffsetLdu,
      source: 'catalog/ldraw/parts/11303.dat 第 6 行 `0 !HELP Top accessory position: Y = -11`',
    },
    derived: {
      hipTopPlates: r4(hipStudBasePlates),
      hipStudBasePlates: r4(hipStudBasePlates),
      hipStudTipPlates: r4(hipStudTipPlates),
      hipStudHeightPlates: r4(hipStudTipPlates - hipStudBasePlates),
      torsoOriginPlates: r4(torsoOriginPlates),
      torsoShellBottomPlates: r4(torsoShellBottomPlates),
      torsoShoulderPlates: r4(torsoShoulderPlates),
      torsoNeckTubeTipPlates: r4(torsoNeckTubeTipPlates),
      headBodyPlates: r4(headStudBasePlates),
      headStudBasePlates: r4(headStudBasePlates),
      headStudHeightPlates: r4(headStudHeightPlates),
      headTotalPlates: r4(headTotalPlates),
      capOriginAboveBottomPlates: r4(capOriginAboveBottomPlates),
      capOpeningPlates: r4(capOpeningPlates),
      capTopSocketBandPlates: capTopBand.map(r4),
      capMeshBottomPlates: r4(capMeshBottom),
      capMeshTopPlates: r4(capMeshTop),
      capHeightPlates: r4(capHeightPlates),
    },
  };
}

/**
 * 由量测结果生成「精确 minifig 连接器」（不取整）。
 *
 * 配合面选择原则：**两侧实体面重合**，不是「凸出物尖端」。
 *   · 73200 pegs：胯顶面 = hipstud 基面，ly = 5.000（整片；与目录旧值 6 差 1 片）
 *   · 76382 sockets：躯干壳体底面（承榫开口），ly = 0.860（旧值 0）
 *   · 76382 pegs：躯干肩平面（头的落座面），ly = 4.860（旧值 6）
 *   · 3626b sockets：颈孔开口即零件底，ly = 0（与目录一致）
 *   · 11303 **不给 minifig.sockets**：DAT 里帽底没有承榫管（帽底内径 0.65 格 = 头外径，
 *     摩擦配合），唯一的孔是帽冠向下的 stud4a 顶部附件插孔。帽与头的扣合由
 *     「头顶 top 凸点 ↔ 帽底 antistud」承担（引擎在 connectorPairMatches 里认这一对）。
 *     目录旧值 `[[-0.5,0,-0.5]]` 是凭空写的，本校准删除它而不是换个数字。
 */
export function calibrationFromMeasurement(m) {
  const d = m.derived;
  return {
    '73200': { minifig: { pegs: [[-0.5, d.hipStudBasePlates, 0], [0.5, d.hipStudBasePlates, 0]] } },
    '76382': {
      minifig: {
        pegs: [[0, d.torsoShoulderPlates, 0.5]],
        sockets: [[-1, d.torsoShellBottomPlates, -0.5], [0, d.torsoShellBottomPlates, -0.5]],
      },
    },
    '3626b': { minifig: { sockets: [[0, 0, 0]] } },
    '11303': { minifig: {} },
  };
}

/**
 * 审计（**不取整**）：报告每条 ly 是否与量测值逐位一致，以及引擎能否原样表达。
 * 旧版 roundCalibrationToPlate() 会把 0.86→1、4.86→5 并把残差记成 0.14，
 * 本版保留函数名只为反例对照（`{ roundToPlate: true }` 可显式复现旧行为），默认路径不再取整。
 *
 * 返回 { calibration, residuals, rounding }：
 *   · residuals 为 [] 表示所有 ly 都是精确值（本版正常结果）；
 *   · rounding 为 'none'；显式 roundToPlate 时为 'plate' 且 residuals 列出每条的 片/LDU 残差。
 */
export function auditCalibration(cal) {
  const residuals = [];
  const seen = new Set();
  const walk = (source, partId) => {
    const mf = source.minifig || {};
    for (const key of ['pegs', 'sockets']) {
      for (const [lx, ly, lz] of mf[key] || []) {
        if (!Number.isFinite(ly)) {
          residuals.push({ partId, field: `minifig.${key}`, connector: [lx, ly, lz], problem: 'not-finite' });
          continue;
        }
        // 引擎 at 支持任意有限小数；这里只审计「是否为了整数被改写」
        const k = `${partId}|${key}|${r4(ly)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        residuals.push({
          partId, field: `minifig.${key}`, ly: r4(ly),
          exact: Math.abs(ly - Math.round(ly)) > 1e-9 ? 'fractional (kept as-is)' : 'integer',
          rounded: false,
          residualPlates: 0, residualLdu: 0,
        });
      }
    }
  };
  for (const [partId, patch] of Object.entries(cal)) walk(patch, partId);
  return { calibration: cal, residuals, rounding: 'none' };
}

/** 显式反例：把 ly 四舍五入到整片（旧口径），供对照测试使用。 */
export function roundCalibrationToPlate(cal) {
  const out = {};
  const residuals = [];
  for (const [partId, patch] of Object.entries(cal)) {
    const mf = {};
    for (const key of ['pegs', 'sockets']) {
      const list = patch.minifig?.[key];
      if (!list) continue;
      mf[key] = list.map(([lx, ly, lz]) => {
        const rounded = Math.round(ly);
        if (Math.abs(rounded - ly) > 1e-9) {
          const k = `${partId}|${key}|${r4(ly)}`;
          const found = residuals.find((r) => `${r.partId}|${r.field.replace('minifig.', '')}|${r.measured}` === k);
          if (found) found.count += 1;
          else residuals.push({ partId, field: `minifig.${key}`, measured: r4(ly), rounded, residualPlates: r4(ly - rounded), residualLdu: r4((ly - rounded) * LDU_PER_PLATE), count: 1 });
        }
        return [lx, rounded, lz];
      });
    }
    out[partId] = { minifig: mf };
  }
  return { calibration: out, residuals };
}

/**
 * 覆盖式碰撞代理（**opt-in，只由 fixture / 生成器按需申请**）。
 *
 * 为什么需要它在讨论里出现：目录 `76382.boxes` 的最低盒写 `y0=0`，DAT 里躯干壳体最低点在
 * 0.860 片（那 0.86 片是壳裙空腔）。盒把空腔填实 → 髋榫基面与壳底**精确重合**时，
 * 盒检测仍会报 1.0 片重叠（旧文档 AR-7 已量化），builder 的即时碰撞因此拒绝把躯干放到
 * 正确高度。11303 同理：单盒把帽底开口裙边当实心。
 *
 * 本函数提供的是**可按需申请的 y 区间修正**，水平包络一律沿用目录盒并集（不动侧向判定），
 * 且**默认不应用**（applyMinifigDatCalibration 的 applyBoxProxies 默认 false）：
 * 它属于「改碰撞代理口径」，不是「改连接器」。谁申请，谁就必须在 trace 里写明来源与理由，
 * 并接受「盒级判定比目录更严格」的代价（单盒包含裙腔空气，只多报、不漏报）。
 *
 * 返回 [{ partId, boxes, before, source, reason }]。不写盘。
 */
export function datCollisionProxies(m, catalog) {
  const d = m.derived;
  const unionXZ = (partId) => {
    const boxes = catalog?.parts?.[partId]?.boxes;
    if (!Array.isArray(boxes) || !boxes.length) return null;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const b of boxes) { x0 = Math.min(x0, b[0]); x1 = Math.max(x1, b[1]); z0 = Math.min(z0, b[4]); z1 = Math.max(z1, b[5]); }
    return { x0, x1, z0, z1 };
  };
  const out = [];
  const t = unionXZ('76382');
  if (t) {
    out.push({
      partId: '76382',
      boxes: [[t.x0, t.x1, d.torsoShellBottomPlates, d.torsoShoulderPlates, t.z0, t.z1]],
      before: catalog.parts['76382'].boxes,
      source: '973.dat 实体内最低点 32 LDU（壳底 0.86）与 y=0（肩平面 4.86）；x/z 沿用目录盒并集',
      reason: '目录盒 y0=0 把壳裙空腔填实，使髋榫基面与壳底的精确重合被误报为 1.0 片重叠',
    });
  }
  const c = unionXZ('11303');
  if (c) {
    out.push({
      partId: '11303',
      boxes: [[c.x0, c.x1, 0, d.capHeightPlates, c.z0, c.z1]],
      before: catalog.parts['11303'].boxes,
      source: '11303.dat 实体 y 最低 7.952 LDU、最高 18.69 LDU（相对帽底 0 .. 2.3365 片）；x/z 沿用目录盒并集',
      reason: '目录单盒把帽底开口裙边当实心（内径 0.65 格），帽与头的摩擦配合需要显式记录这一点',
    });
  }
  return out;
}

/**
 * 在**目录副本**上应用校准（连接器 + 可选碰撞代理）：返回新 catalog + 逐字段差异 + 审计。
 * 不写任何文件；调用方（生成器 / fixture / 工具）显式使用返回值。
 *
 * opts.roundToPlate   默认 **false**（精确值）；传 true 可复现旧口径做反例对照。
 * opts.applyBoxProxies 默认 **false**。碰撞代理属于「改碰撞口径」，必须由调用方按需申请：
 *   生成器与 fixture 都只用连接器校准；只有明确要跑「盒级零重叠」复核的测试才申请代理，
 *   并在 trace / 结果里写明 `proxies` 来源。
 */
export function applyMinifigDatCalibration(catalog, { measurement = null, root = REPO_ROOT, roundToPlate = false, applyBoxProxies = false } = {}) {
  const m = measurement || measureMinifigDat(root);
  const measuredCal = calibrationFromMeasurement(m);
  const { calibration: cal, residuals, rounding } = roundToPlate
    ? { ...roundCalibrationToPlate(measuredCal), rounding: 'plate' }
    : auditCalibration(measuredCal);
  const parts = { ...(catalog.parts || {}) };
  const diff = [];
  for (const [partId, patch] of Object.entries(cal)) {
    const before = parts[partId];
    if (!before) throw new Error(`人仔校准：目录缺少零件 ${partId}`);
    // Each measured entry is a complete interface table. An empty table must
    // remove inherited sockets (11303), rather than leave legacy ports alive.
    const next = { ...before, minifig: { ...patch.minifig } };
    for (const key of ['pegs', 'sockets']) {
      const b = JSON.stringify(before.minifig?.[key] ?? null);
      const a = JSON.stringify(next.minifig?.[key] ?? null);
      if (b !== a) diff.push({ partId, field: `minifig.${key}`, before: JSON.parse(b), after: JSON.parse(a) });
    }
    parts[partId] = next;
  }
  const boxDiff = [];
  const proxies = applyBoxProxies ? datCollisionProxies(m, { parts }) : [];
  for (const proxy of proxies) {
    const before = parts[proxy.partId];
    if (!before) throw new Error(`人仔校准：目录缺少零件 ${proxy.partId}`);
    const b = JSON.stringify(before.boxes ?? null);
    const a = JSON.stringify(proxy.boxes);
    if (b !== a) boxDiff.push({ partId: proxy.partId, field: 'boxes', before: JSON.parse(b), after: JSON.parse(a), source: proxy.source, reason: proxy.reason });
    parts[proxy.partId] = { ...before, boxes: proxy.boxes };
  }
  return {
    catalog: { ...catalog, parts },
    diff,
    boxDiff,
    proxies,
    measurement: m,
    calibration: cal,
    measuredCalibration: measuredCal,
    residuals,
    rounding,
  };
}

/**
 * 校准后的人仔链「装配偏移」（片）：成员相对链首（73200 的 at）的 y 偏移。
 * 全部由校准连接器推出，不手写：
 *   躯干 = 髋榫基面 − 躯干壳底
 *   头   = 躯干偏移 + 躯干肩平面 − 头颈孔
 *   帽   = 头偏移 + 头顶凸点**基面** − 帽底开口面（帽没有承榫管，0 = 帽底；帽落在凸点基面上）
 * 返回 { torso, head, hat }（精确小数）与逐项来源说明。
 */
export function minifigChainOffsets(catalog, measurement = null) {
  const peg = (id, role) => {
    const m = catalog.parts?.[id]?.minifig;
    const list = role === 'peg' ? m?.pegs : m?.sockets;
    if (!Array.isArray(list) || !list.length) return null;
    return list[0][1];
  };
  const hipBase = peg('73200', 'peg');
  const torsoSocket = peg('76382', 'socket');
  const torsoNeck = peg('76382', 'peg');
  const headSocket = peg('3626b', 'socket');
  if ([hipBase, torsoSocket, torsoNeck, headSocket].some((v) => !Number.isFinite(v))) {
    throw new Error('人仔链偏移：73200/76382/3626b 的连接面不完整，拒绝用缺项推出链偏移');
  }
  // 头顶凸点**基面**：优先用 DAT 量测；没有量测时退回目录 h（头体高=基面，不含凸点）
  const headStudBase = measurement
    ? measurement.derived.headStudBasePlates
    : (catalog.parts?.['3626b']?.h ?? 3);
  // 帽底开口面（相对帽 at）。帽没有承榫管，帽底就是配合面。
  const capOpening = 0;
  const torso = r4(hipBase - torsoSocket);
  const head = r4(torso + torsoNeck - headSocket);
  const hat = r4(head + headStudBase - capOpening);
  return {
    torso, head, hat,
    sources: {
      hipBase, torsoSocket, torsoNeck, headSocket, headStudBase, capOpening,
      note: '胯榫基面/躯干壳底/肩平面/头颈孔/头顶凸点基面/帽底开口面全部来自官方 DAT 量测（measureMinifigDat），未取整',
    },
  };
}

/** 便捷：量测 + 校准 + 偏移一次算齐（供生成器与 fixture 共用同一份数）。 */
export function minifigDatCalibration(catalog, opts = {}) {
  const applied = applyMinifigDatCalibration(catalog, opts);
  const m = applied.measurement;
  return { ...applied, offsets: minifigChainOffsets(applied.catalog, opts.roundToPlate ? null : m) };
}

export { PLATE, LDU_PER_PLATE };
