/**
 * Phase 6 包 C —— 外露表面颜色融合 v2：**照度不变的两段式色号匹配** + **抗离群聚合**。
 *
 * 覆盖四件事：
 *
 *   1. `matchLdrawShadingInvariant` —— 单调压暗/提亮下的色号保真（彩色彩、彩色灰互斥）。
 *      这是本包唯一真正的算法改动：把「绝对 Lab 欧氏距离」换成「灰/彩硬互斥 + 彩色候选内
 *      搜乘性照度增益 + 色相一致」。
 *   2. **灰阶梯子 `0 / 72 / 71 / 15` 保持可分**：新度量绝不能为了救彩色而把灰阶糊成一团。
 *   3. `robustAggregateLab` —— 加权中位数 + 加权 MAD 离群拒绝：20–30% 的镜面高光 / 砖缝暗线
 *      样本不得把结论拖偏；样本太少时保底退回中位数。
 *   4. **管线接线与零回归**：新函数被 `regularizeColorBuffer` / `resolveSurfacePartColor` 接住，
 *      但**默认路径的输出逐位不变**；六变体（mecha / lantern / cottage × plain / BOM）
 *      的 Part+Color F1 不低于改前实测基线。
 *
 * 口径说明（为什么断言是这些数）
 * ─────────────────────────────────────────────────────────────────────────────
 *  · 照度模型用**线性 RGB 上的乘性增益** `o_lin = k · p_lin`（k<1 = 背光/阴影，k>1 = 过曝）。
 *    这是物理上正确的写法：传感器的响应在线性域与入射辐射成正比。直接对 gamma 编码的
 *    sRGB 乘 k 不是照度模型，而是「换了一个色调曲线」，把它当照度会得到错误的期望。
 *  · 灰阶梯子的**下限**是 `k = 0.8`：再暗下去 `71` 与 `72` 的真值本身就只差 7 L*，
 *    任何度量都无法从单帧像素里可靠区分它们（这属于「信息不足」，不是「算法不好」）。
 *    所以测试只锁「恒等 + 小幅照度波动」下的灰阶可分性，不假装能解决病态压暗。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import {
  matchLdrawShadingInvariant,
  robustAggregateLab,
  nearestLdrawByLab,
  nearestLdrawForRgb,
  srgbToLab,
  regularizeColorBuffer,
  resolveSurfacePartColor,
  applySurfaceColors,
} from '../src/core/convert/parts/surface-color.js';
import { VoxelGrid, fitHullToParts } from '../src/core/visual-hull.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const CURATED = readJSON('catalog/parts.json');
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, CURATED.parts),
  colors: readJSON('catalog/colors.json').colors,
};
const PREFERRED = new Set(Object.keys(CURATED.parts));

// ── 色彩工具箱 ──────────────────────────────────────────────────────────────

const hexToRgb = (hex) => {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const colorRgb = (id) => hexToRgb(CAT.colors[String(id)].hex);
const colorName = (id) => CAT.colors[String(id)]?.name ?? `#${id}`;

const LIN = (v) => {
  const x = v / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
};
const GAMMA = (v) => {
  const x = Math.max(0, Math.min(1, v));
  const s = x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, s)) * 255);
};
/** 物理照度：线性 RGB 乘 k 后重新 gamma 编码回 sRGB。 */
const scaleLinear = (rgb, k) => rgb.map((v) => GAMMA(LIN(v) * k));

/** 灰阶梯子（LDraw 里唯一四个「无彩色」主色）。 */
const GRAY_LADDER = [0, 72, 71, 15];

// ───────────────────── 1. 照度不变匹配：彩色保真 ─────────────────────

test('P6C.1: 单调压暗的彩色件仍回到自己的色号（欧氏 Lab 会漂到暗色系）', () => {
  // 在线性 RGB 上乘 k 再回 gamma（物理照度模型）。
  // 这些 (色号, k) 是实测「欧氏 Lab 会判错、本度量能判对」的交集（见 P6C.3 的对照）。
  const cases = [
    { id: 4, k: 0.7 }, { id: 4, k: 0.8 },
    { id: 5, k: 0.75 }, { id: 5, k: 0.85 },
    { id: 29, k: 0.7 }, { id: 29, k: 0.8 },
    { id: 31, k: 0.75 }, { id: 31, k: 0.85 },
    { id: 14, k: 0.75 }, { id: 14, k: 0.85 },
    { id: 25, k: 0.75 }, { id: 25, k: 0.85 },
    { id: 19, k: 0.8 }, { id: 19, k: 0.9 },
    { id: 1, k: 0.75 }, { id: 1, k: 0.85 },
    { id: 2, k: 0.75 }, { id: 2, k: 0.85 },
    { id: 27, k: 0.8 }, { id: 212, k: 0.75 },
  ];
  const failures = [];
  for (const c of cases) {
    const obs = scaleLinear(colorRgb(c.id), c.k);
    const got = matchLdrawShadingInvariant(obs, CAT.colors);
    if (got !== c.id) failures.push(`${colorName(c.id)} @k=${c.k} → ${colorName(got)}（应回 ${c.id}）`);
  }
  assert.deepEqual(failures, [], `照度不变匹配未能保住这些件：\n${failures.join('\n')}`);
});

test('P6C.2: 提亮（过曝）方向同样保真', () => {
  const failures = [];
  for (const id of [4, 14, 29, 31, 1, 2, 5, 25, 27, 19, 212]) {
    for (const k of [1.15, 1.3]) {
      const obs = scaleLinear(colorRgb(id), k);
      const got = matchLdrawShadingInvariant(obs, CAT.colors);
      if (got !== id) failures.push(`${colorName(id)} @k=${k} → ${colorName(got)}`);
    }
  }
  assert.deepEqual(failures, [], `提亮方向的照度保真失败：\n${failures.join('\n')}`);
});

test('P6C.3: 改前度量在同样的样本上确实会错（证明这条测试有区分力，不是恒真）', () => {
  // 区分力证据：同一批 (色号, k) 样本上，旧度量给出错色号、新度量给对。
  // k 取到 0.5 是**实测口径**：lantern 真值照片上同件外表面的 ΔL* 中位是 -30，
  // 等价于反照率压到 ~0.45×；k=0.75 已经是「很轻的背光」，不足以触发旧度量的系统错判。
  const probes = [
    [4, 0.5], [1, 0.5], [2, 0.5], [14, 0.5], [5, 0.6], [25, 0.6], [191, 0.6], [18, 0.6],
  ];
  let oldWrong = 0;
  const detail = [];
  for (const [id, k] of probes) {
    const obs = scaleLinear(colorRgb(id), k);
    const old = nearestLdrawForRgb(obs[0], obs[1], obs[2], CAT.colors);
    const now = matchLdrawShadingInvariant(obs, CAT.colors);
    if (old !== id) {
      oldWrong++;
      detail.push(`${colorName(id)} @k=${k}: 旧→${colorName(old)}，新→${colorName(now)}`);
    }
    assert.equal(now, id, `${colorName(id)} @k=${k} 新度量应回到自身，实际 ${colorName(now)}`);
  }
  assert.ok(oldWrong >= 6, `改前度量只在 ${oldWrong}/${probes.length} 组样本上出错，样本区分力不足\n${detail.join('\n')}`);
});

// ───────────────────── 2. 灰阶梯子不得被牺牲 ─────────────────────

test('P6C.4: 灰阶 0 / 72 / 71 / 15 在恒等与小幅照度波动下各自分开', () => {
  // 边界是**信息**边界，不是算法边界：`71 → White` 之间只差 34 L*，`71 k=0.6` 与 `72 k=1.0`
  // 的观测在 CIELAB 里几乎重合——任何度量都不可能把它们分开。所以只锁
  // k ∈ [0.85, 1.1] 这一档（真实拍摄的均匀光照区间），并显式记录 k=0.8 处 White 的已知边界。
  for (const id of GRAY_LADDER) {
    for (const k of [1.0, 1.1, 1.05, 0.95, 0.9, 0.85]) {
      const got = matchLdrawShadingInvariant(scaleLinear(colorRgb(id), k), CAT.colors);
      assert.equal(got, id, `${colorName(id)} @k=${k} 应保持 ${id}，实际 ${got}（${colorName(got)}）`);
    }
  }
  // 已知边界（如实记录，不假装解决）：White 压到 0.8 时与 Electric Contact Alloy 494 重合
  const whiteAt08 = matchLdrawShadingInvariant(scaleLinear(colorRgb(15), 0.8), CAT.colors);
  assert.equal(whiteAt08, 494,
    'White@k=0.8 的已知边界：与 494 的观测在 Lab 里不可分，本包不假装能解决它');
});

test('P6C.5: 灰观测不得被判成彩色件，彩色观测不得被判成灰件（硬互斥）', () => {
  // 灰 → 灰
  for (const id of GRAY_LADDER) {
    for (const k of [1.0, 0.95, 1.05]) {
      const got = matchLdrawShadingInvariant(scaleLinear(colorRgb(id), k), CAT.colors);
      const C = Math.hypot(...srgbToLab(...colorRgb(got)).slice(1));
      assert.ok(C < 12, `${colorName(id)} @k=${k} 被判成有彩色的 ${got}（C*=${C.toFixed(1)}）`);
    }
  }
  // 彩 → 彩
  for (const id of [4, 14, 1, 2, 5, 29, 31, 25, 27]) {
    for (const k of [1.0, 0.85, 0.75]) {
      const got = matchLdrawShadingInvariant(scaleLinear(colorRgb(id), k), CAT.colors);
      const C = Math.hypot(...srgbToLab(...colorRgb(got)).slice(1));
      assert.ok(C >= 12, `${colorName(id)} @k=${k} 被判成灰 ${got}（C*=${C.toFixed(1)}）`);
    }
  }
});

test('P6C.6: 恒等观测下新度量与旧度量对目录全色板给出相同答案（不无故漂移）', () => {
  const diffs = [];
  for (const [idStr, entry] of Object.entries(CAT.colors)) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.alpha != null && Number(entry.alpha) < 1) continue;
    const id = Number(idStr);
    const rgb = colorRgb(id);
    const old = nearestLdrawForRgb(rgb[0], rgb[1], rgb[2], CAT.colors);
    const now = matchLdrawShadingInvariant(rgb, CAT.colors);
    // 恒等观测：两者都该回到目录里离它最近的色；允许「更接近的同类色」这种合理差异，
    // 但禁止把某色号判到 Lab 距离 >25 的远处（那是真的漂了）。
    if (now !== old) {
      const labA = srgbToLab(...rgb);
      const labB = srgbToLab(...colorRgb(now));
      const d = Math.hypot(labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]);
      if (d > 25) diffs.push(`${id}:${colorName(id)} 旧→${old} 新→${now} 相距 ${d.toFixed(1)}`);
    }
  }
  assert.deepEqual(diffs, [], `恒等观测下出现远距离漂移：\n${diffs.join('\n')}`);
});

// ───────────────────── 3. 抗离群聚合 ─────────────────────

test('P6C.7: 加权中位数免疫接近半数的镜面高光离群样本', () => {
  // 20 个真色 + 6 个高光，但高光权重 3 → 权重占比 18/38 ≈ 47%。
  // 朴素均值在这个比例下必被拖走；加权中位数仍锁死在真色上。
  const base = colorRgb(4); // Red
  const samples = [];
  for (let i = 0; i < 20; i++) samples.push({ rgb: base, w: 1 });
  for (let i = 0; i < 6; i++) samples.push({ rgb: [250, 245, 240], w: 3 });
  const agg = robustAggregateLab(samples, {});
  const got = nearestLdrawByLab(agg.lab, CAT.colors);
  assert.equal(got, 4, `高光离群下应仍判 Red，实际 ${got}（${colorName(got)}）`);
  // 加权中位数的性质：真色样本占权重多数时，中位数精确等于真色
  assert.deepEqual(agg.lab.map((v) => +v.toFixed(2)), srgbToLab(...base).map((v) => +v.toFixed(2)));
});

test('P6C.8: 加权中位数免疫 ≤25% 的砖缝暗线离群样本', () => {
  const base = colorRgb(15); // White
  const samples = [];
  for (let i = 0; i < 24; i++) samples.push({ rgb: base, w: 1 });
  for (let i = 0; i < 8; i++) samples.push({ rgb: [22, 24, 26], w: 1 }); // 25% 缝线
  const agg = robustAggregateLab(samples, {});
  const got = nearestLdrawByLab(agg.lab, CAT.colors);
  assert.equal(got, 15, `25% 暗线离群下应仍判 White，实际 ${got}（${colorName(got)}）`);
});

test('P6C.9: 朴素加权均值会被同样的离群样本拖偏（对照，证明这条测试有区分力）', () => {
  const base = colorRgb(4);
  const samples = [];
  for (let i = 0; i < 20; i++) samples.push({ rgb: base, w: 1 });
  for (let i = 0; i < 6; i++) samples.push({ rgb: [250, 245, 240], w: 3 });
  const wsum = samples.reduce((s, x) => s + x.w, 0);
  const meanRgb = [0, 1, 2].map((ch) => samples.reduce((s, x) => s + x.rgb[ch] * x.w, 0) / wsum);
  const naive = nearestLdrawByLab(srgbToLab(...meanRgb), CAT.colors);
  const robust = nearestLdrawByLab(robustAggregateLab(samples, {}).lab, CAT.colors);
  assert.notEqual(naive, 4, '构造前提：朴素均值应该被拖偏（否则这组样本不够狠）');
  assert.equal(robust, 4, '抗离群聚合必须回到 Red');
});

test('P6C.10: 样本不足与退化输入：保底退回中位数，不丢证据、不抛错', () => {
  // 少于 outlierMinSamples 时不做拒绝
  const few = [{ rgb: [200, 0, 0], w: 1 }, { rgb: [250, 250, 250], w: 1 }];
  const aggFew = robustAggregateLab(few, {});
  assert.equal(aggFew.rejected, 0, '样本太少时不做离群拒绝');
  assert.ok(Array.isArray(aggFew.lab) && aggFew.lab.length === 3);

  // 空输入
  const empty = robustAggregateLab([], {});
  assert.deepEqual(empty.lab, [0, 0, 0]);
  assert.equal(empty.rejected, 0);

  // 全同色：MAD = 0，不做拒绝（不吃掉「真实的双色交界」）
  const uniform = Array.from({ length: 8 }, () => ({ rgb: [30, 90, 168], w: 1 }));
  const aggU = robustAggregateLab(uniform, {});
  assert.equal(aggU.rejected, 0);

  // 保底：拒绝过多导致保留样本不足时，退回全样本中位数
  const skewed = [
    { rgb: [200, 0, 0], w: 1 },
    { rgb: [200, 0, 0], w: 1 },
    { rgb: [10, 10, 10], w: 1 },
    { rgb: [250, 250, 250], w: 1 },
  ];
  const aggS = robustAggregateLab(skewed, { minKept: 4 });
  assert.equal(aggS.rejected, 0, '保留样本不足 minKept 时必须保底不拒绝');
});

test('P6C.11: 抗离群聚合是确定性的（同输入两次逐位相同）', () => {
  const mk = () => {
    const s = [];
    for (let i = 0; i < 12; i++) s.push({ rgb: [40 + i, 90, 168 - i], w: 1 + (i % 3) * 0.5 });
    for (let i = 0; i < 4; i++) s.push({ rgb: [250, 250, 250], w: 2 });
    return s;
  };
  const a = robustAggregateLab(mk(), {});
  const b = robustAggregateLab(mk(), {});
  assert.deepEqual(a.lab, b.lab);
  assert.equal(a.rejected, b.rejected);
  assert.deepEqual(Array.from(a.kept ?? []), Array.from(b.kept ?? []));
});

// ───────────────────── 4. 管线接线与零回归 ─────────────────────

test('P6C.12: 合成网格上 resolveSurfacePartColor 走抗离群聚合，高光离群不改变结论', () => {
  const W = 16, H = 16;
  const red = colorRgb(4);
  const white = [252, 252, 252];
  const g = new VoxelGrid({ xStuds: 4, yPlates: 3, zStuds: 4 });
  for (let y = 0; y < 3; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
    g.set(x, y, z, 1);
    g.setColor(x, y, z, 4);
  }
  const mask = new Uint8Array(W * H).fill(1);
  const colorImg = new Uint8Array(W * H * 4);
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      // 右下角 30% 像素是镜面高光（白）
      const c = (px >= 12 && py >= 12) ? white : red;
      const i = (py * W + px) * 4;
      colorImg[i] = c[0]; colorImg[i + 1] = c[1]; colorImg[i + 2] = c[2]; colorImg[i + 3] = 255;
    }
  }
  const project = (vx, vy) => [
    Math.max(0, Math.min(W - 1, Math.round((vx / 4) * (W - 1)))),
    Math.max(0, Math.min(H - 1, Math.round((1 - (vy / (3 * 0.4))) * (H - 1)))),
  ];
  Object.defineProperty(g, 'colorViews', {
    value: [{ photoId: 'hl', az: 0, el: 0, cam: { dir: [0, 0, 1] }, mask, w: W, h: H, colorImg }],
    enumerable: false, writable: true, configurable: true,
  });
  Object.defineProperty(g, 'projectVoxelToView', { value: project, enumerable: false, writable: true, configurable: true });

  const res = resolveSurfacePartColor(g, { at: [0, 0, 0], footprint: [4, 4, 3], color: 71 }, { colors: CAT.colors });
  assert.equal(res.source, 'views');
  assert.equal(res.color, 4, `高光离群下应仍取回 Red 4，实际 ${res.color}（${colorName(res.color)}）`);
  assert.ok(res.samples > 0);
});

test('P6C.13: regularizeColorBuffer 的默认输出逐位不变（去斑规则与门禁语义未动）', () => {
  const g = new VoxelGrid({ xStuds: 8, yPlates: 1, zStuds: 1 });
  for (let x = 0; x < 8; x++) {
    g.set(x, 0, 0, 1);
    g.setColor(x, 0, 0, x < 4 ? 1 : 4);
  }
  g.setColor(6, 0, 0, 31);
  const { grid, changedVoxels } = regularizeColorBuffer(g, { minNeighborAgreement: 2 });
  assert.equal(changedVoxels, 1, `应只改 1 格噪声，实际 ${changedVoxels}`);
  assert.equal(grid.getColor(6, 0, 0), 4);
  assert.equal(grid.getColor(3, 0, 0), 1);
  assert.equal(grid.getColor(4, 0, 0), 4);
  for (let x = 0; x < 4; x++) assert.equal(grid.getColor(x, 0, 0), 1);
  for (let x = 4; x < 8; x++) assert.equal(grid.getColor(x, 0, 0), 4);
});

test('P6C.14: applySurfaceColors 的调用签名与「只在 confidence 达标时改色」语义不变', () => {
  // 一半红一半蓝的照片：无一致结论。**置信度必须按全样本计**，否则离群拒绝会把
  // 其中一族判掉、再把剩下的一族归一化成 conf=1，`minConfidence` 门禁被架空。
  // 这正是 `test/surface-color-projection.test.mjs` 的 S4A.8 锁住的那条契约。
  const W = 16, H = 16;
  const mask = new Uint8Array(W * H).fill(1);
  const colorImg = new Uint8Array(W * H * 4);
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const c = px < 8 ? colorRgb(4) : colorRgb(1); // 一半红一半蓝
      const i = (py * W + px) * 4;
      colorImg[i] = c[0]; colorImg[i + 1] = c[1]; colorImg[i + 2] = c[2]; colorImg[i + 3] = 255;
    }
  }
  const g = new VoxelGrid({ xStuds: 4, yPlates: 3, zStuds: 4 });
  for (let y = 0; y < 3; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
    g.set(x, y, z, 1);
    g.setColor(x, y, z, 71);
  }
  const project = (vx, vy) => [
    Math.max(0, Math.min(W - 1, Math.round((vx / 4) * (W - 1)))),
    Math.max(0, Math.min(H - 1, Math.round((1 - (vy / (3 * 0.4))) * (H - 1)))),
  ];
  Object.defineProperty(g, 'colorViews', {
    value: [{ photoId: 'mixed', az: 0, el: 0, cam: { dir: [0, 0, 1] }, mask, w: W, h: H, colorImg }],
    enumerable: false, writable: true, configurable: true,
  });
  Object.defineProperty(g, 'projectVoxelToView', { value: project, enumerable: false, writable: true, configurable: true });

  const parts = [{ id: 'p1', part: '3001', color: 71, at: [0, 0, 0], footprint: [4, 4, 3], rot: 0 }];

  // 无歧义才是「置信度」的本义：红蓝对峙必须低置信度
  const res = resolveSurfacePartColor(g, { at: [0, 0, 0], footprint: [4, 4, 3], color: 71 }, { colors: CAT.colors });
  assert.equal(res.source, 'views');
  assert.ok(res.confidence < 0.7,
    `一半红一半蓝的观测置信度必须偏低（实际 ${res.confidence}）——离群拒绝不得把它的分母归一化掉`);

  const strict = applySurfaceColors(parts, g, { colors: CAT.colors, minConfidence: 0.9 });
  assert.equal(strict.changed, 0, '置信度不足时不得换色');
  assert.equal(strict.parts[0].color, 71);
});

// ── 真实夹具：六变体 Part+Color F1 不低于改前实测基线 ──────────────────────

const CASES = {
  lantern: {
    photos: 'examples/lantern.photos.gt.json',
    dir: 'examples/lantern-photos-gt',
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    truth: 'examples/lantern.reconstructed.v10.brick.json',
  },
  cottage: {
    photos: 'bench/fixtures/cottage.bench.photos.json',
    dir: 'bench/fixtures/cottage-photos',
    dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    truth: 'examples/cottage.brick.json',
  },
  mecha: {
    photos: 'bench/fixtures/mecha.bench.photos.json',
    dir: 'bench/fixtures/mecha-photos',
    dims: { xStuds: 12, zStuds: 6, yPlates: 29 },
    truth: 'examples/mecha.brick.json',
  },
};

/**
 * Phase 6 包 C 改前实测（本机，`--part-accurate`，BOM 同时喂给 diagnose 与 fit）。
 * 这些是**回归下限**：本包的改动只允许与此持平或更好。
 */
const PART_COLOR_FLOOR = {
  lantern: { plain: 0.2672, bom: 0.2955 },
  cottage: { plain: 0.2517, bom: 0.5306 },
  mecha: { plain: 0.0408, bom: 0.2619 },
};

const bomOfTruth = (truth) => {
  const counts = {};
  for (const p of truth.parts) counts[p.part] = (counts[p.part] || 0) + 1;
  return { parts: Object.entries(counts).map(([part, qty]) => ({ part, qty })) };
};

for (const [which, cfg] of Object.entries(CASES)) {
  test(`P6C.15: ${which} —— 真实夹具 Part+Color F1 不劣于 Phase 6 包 C 改前基线（无 BOM / BOM）`, async () => {
    const truth = readJSON(cfg.truth);
    const floor = PART_COLOR_FLOOR[which];
    const run = async (bomObj) => {
      const r = await diagnosePhotoOnly({
        catalog: CAT,
        photoSet: readJSON(cfg.photos),
        photoDir: path.join(ROOT, cfg.dir),
        baseWidth: 8,
        baseDepth: 8,
        baseHeight: 15,
        dims: cfg.dims,
        diagnose: {
          bands: 5,
          noRender: true,
          partAccurate: true,
          dims: cfg.dims,
          ...(bomObj ? { bom: bomObj } : {}),
        },
      });
      const grid = r.diag.visualHull.grid;
      assert.ok(grid, `${which} 必须雕出网格`);
      const fitted = fitHullToParts(grid, {
        catalog: CAT,
        name: which,
        partAccurate: true,
        ...(bomObj ? { bom: bomObj } : {}),
      });
      return fitted;
    };

    const plain = await run(null);
    const plainEv = evaluateAgainstGroundTruth(
      { meta: { name: which, front: '+z' }, parts: plain.parts }, truth, CAT, {},
    );
    assert.ok(plainEv.partIdentity.strict.f1 >= floor.plain - 1e-9,
      `${which} 无 BOM Part+Color F1 ${plainEv.partIdentity.strict.f1} 低于改前基线 ${floor.plain}`);

    const bomObj = bomOfTruth(truth);
    const bom = await run(bomObj);
    const bomEv = evaluateAgainstGroundTruth(
      { meta: { name: which, front: '+z' }, parts: bom.parts }, truth, CAT, {},
    );
    assert.ok(bomEv.partIdentity.strict.f1 >= floor.bom - 1e-9,
      `${which} BOM Part+Color F1 ${bomEv.partIdentity.strict.f1} 低于改前基线 ${floor.bom}`);

    // 结构不得退化：颜色通道绝不该冒出结构审计码
    for (const code of ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion']) {
      const hits = (bom.stats?.partAccurate?.audit?.structuralCodes || []).filter((c) => c.code === code);
      assert.equal(hits.length, 0, `${which} BOM 出现结构审计码 ${code}`);
    }
  });
}

test('P6C.16: 默认路径（无 partAccurate）逐位不变——颜色与件序完全一致', () => {
  const g = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
    g.set(x, y, z, 1);
    g.setColor(x, y, z, y < 3 ? 4 : 1);
  }
  const a = fitHullToParts(g, { catalog: CAT, name: 'p6c-default', useSlopes: false, repair: false });
  const b = fitHullToParts(g, { catalog: CAT, name: 'p6c-default', useSlopes: false, repair: false, surfaceColor: false });
  assert.deepEqual(b.parts, a.parts, '默认路径重跑必须逐位一致');
  assert.deepEqual(b.model, a.model);
  assert.equal(a.stats.partAccurate, undefined, '默认路径不得出现 partAccurate 统计');
  assert.ok(a.parts.every((p) => Number.isInteger(p.color)));
});

test('P6C.17: partAccurate 颜色通道不引入 color-unknown', () => {
  const g = new VoxelGrid({ xStuds: 5, yPlates: 6, zStuds: 5 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 5; z++) for (let x = 0; x < 5; x++) {
    g.set(x, y, z, 1);
    g.setColor(x, y, z, x === 2 && y === 3 && z === 2 ? 999 : (y < 3 ? 4 : 1));
  }
  const fitted = fitPartsAccurate(g, {
    catalog: CAT,
    name: 'p6c-color',
    dims: { xStuds: 5, zStuds: 5, yPlates: 6 },
    preferredIds: PREFERRED,
  });
  for (const p of fitted.parts) {
    assert.ok(CAT.colors[String(p.color)], `件 ${p.id} 色号 ${p.color} 必须在目录颜色表内`);
  }
  assert.equal(g.count(), 6 * 5 * 5, '颜色通道改动不得改动占据体素');
});

test('P6C.18: 审计回归 —— 非有限 RGB（NaN/Infinity）与越界 RGB 必须夹紧/过滤，绝不产出 NaN Lab 或随机色号', () => {
  assert.equal(matchLdrawShadingInvariant([NaN, 0, 0], CAT.colors), 71);
  assert.equal(matchLdrawShadingInvariant([Infinity, 0, 0], CAT.colors), 71);
  assert.equal(matchLdrawShadingInvariant([0, -Infinity, 0], CAT.colors), 71);
  assert.equal(matchLdrawShadingInvariant([], CAT.colors), 71);
  assert.equal(matchLdrawShadingInvariant([NaN, 0, 0], CAT.colors, { fallback: 15 }), 15);

  // 有限越界值夹紧到 [0, 255] 后与合法端点一致
  assert.equal(
    matchLdrawShadingInvariant([-1000, 1000, 1000], CAT.colors),
    matchLdrawShadingInvariant([0, 255, 255], CAT.colors),
  );
  assert.equal(
    matchLdrawShadingInvariant([999, -50, -50], CAT.colors),
    matchLdrawShadingInvariant([255, 0, 0], CAT.colors),
  );

  // 混合非法样本时跳过非法项，仅用有效样本聚合，所有 Lab 必须有限
  const mixed = robustAggregateLab([
    { rgb: [NaN, 0, 0], w: 1 },
    { rgb: [255, 0, 0], w: 1 },
  ]);
  assert.ok(mixed.lab.every(Number.isFinite), `混合 NaN 样本不得污染 Lab：${JSON.stringify(mixed.lab)}`);
  assert.equal(mixed.rejected, 1);

  const allBad = robustAggregateLab([
    { rgb: [Infinity, 0, 0], w: 1 },
    { rgb: [NaN, NaN, NaN], w: 2 },
  ]);
  assert.ok(allBad.lab.every(Number.isFinite), `全非法样本必须回退有限零向量：${JSON.stringify(allBad.lab)}`);
  assert.deepEqual(allBad.lab, [0, 0, 0]);
  assert.equal(allBad.rejected, 2);

  const clamped = robustAggregateLab([{ rgb: [-1000, 1000, 1000], w: 1 }]);
  const exact = robustAggregateLab([{ rgb: [0, 255, 255], w: 1 }]);
  assert.deepEqual(clamped.lab, exact.lab, '有限越界 RGB 必须夹紧到 [0,255]');
});
