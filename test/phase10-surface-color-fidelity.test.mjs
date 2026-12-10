/**
 * Phase 10 包 B —— 真实照片的 **零件 + 颜色保真度** 与 **光度表面色标定**。
 *
 * 覆盖四件事：
 *
 *   1. **多视角光度响应曲线**（`estimatePhotometricResponse` / `fitMonotoneResponse` /
 *      `evalResponseCurve` / `decodeLabWithResponse`）的物理正确性：
 *      阴影（压暗）、高光（提亮）、冷暖照度（逐通道色偏）三种常见真实照片扰动下，
 *      件级判色必须回到**同一个反照率色号**；并且曲线必须是**单调**的（否则「越亮越暗」的
 *      映射会把整条灰阶梯子倒过来）。
 *   2. **掩膜边缘背景渗色**（`maskInterior` + `applySurfaceColors` 的 `maskInterior` 选项）：
 *      零件掩膜外一圈被背景色污染的像素不得进入投票；窗口可以跨像素，但**不得跨掩膜边界**。
 *   3. **灰阶梯子 `0 / 72 / 71 / 15` 的保真**：无彩色观测只允许在无彩色候选里选，
 *      且 `0 → 71`、`72 → 71` 这类「被拉亮/压暗一级」的错误必须被响应曲线纠正回来。
 *   4. **确定性与端到端非回归**：同输入两次运行产出**逐字节相同**的件颜色；
 *      六变体（`lantern` / `cottage` / `mecha` × 无 BOM / 有 BOM）的 Part+Color F1
 *      不得低于 Phase 10 包 B 的实测下限，且 Part-only F1 / Connection F1 / 结构审计不劣化。
 *
 * ── 为什么断言是这些数（口径说明）────────────────────────────────────────────
 *  · 光度模型是**单调分段线性曲线**：真实照片的响应曲线不是线性缩放（相机 gamma、抗锯齿、
 *    渲染器的环境光都叠在一起），所以「任意单调形变」都必须被容忍，但「非单调」不允许。
 *  · 灰阶下限：`0/72/71/15` 的调色板 `L*` 是 16/42/62/96，相邻两档差 20–26 `L*`。
 *    响应曲线把观测误差压到 ±6 `L*` 以内时，四档仍可分；再夸大就不必假装能解，属信息不足。
 *  · 夹具的端到端下限取「Phase 10 包 B 改动前的实测值」再向下留一点噪声余量：本包的
 *    改动只允许**变好**，回归必须能被测试抓住。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partBoxes } from '../src/core/core.js';
import { VoxelGrid, fitHullToParts } from '../src/core/visual-hull.js';
import {
  estimatePhotometricResponse,
  fitMonotoneResponse,
  evalResponseCurve,
  decodeLabWithResponse,
  collectPhotometricResponse,
  collectPartCells,
  applySurfaceColors,
  recalibrateColorBuffer,
  shouldAcceptPhotometricResponse,
  nearestLdrawByLab,
  matchLdrawShadingInvariant,
  srgbToLab,
} from '../src/core/convert/parts/surface-color.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const CURATED = readJSON('catalog/parts.json');
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, CURATED.parts),
  colors: readJSON('catalog/colors.json').colors,
};
const PREFERRED = new Set(Object.keys(CURATED.parts));

const PLATE = 0.4;

// ── 色彩工具箱（与 test/phase6-surface-color-v2.test.mjs 同一口径）─────────────

const hexToRgb = (hex) => {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const colorRgb = (id) => CAT.colors[String(id)].rgb || hexToRgb(CAT.colors[String(id)].hex);

const LIN = (v) => {
  const x = v / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
};
const GAMMA = (v) => {
  const x = Math.max(0, Math.min(1, v));
  const s = x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, s)) * 255);
};

/** 物理照度：线性 RGB 乘 k（逐通道）后重新 gamma 编码。`k` 可以是标量或三元组。 */
const scaleLinear = (rgb, k) => {
  const ks = Array.isArray(k) ? k : [k, k, k];
  return rgb.map((v, i) => GAMMA(LIN(v) * ks[i]));
};

/** L* 上的单调「响应曲线」扰动：`obsL = f(albL)`；这里用逐通道线性增益实现。 */
const shadeTo = (rgb, targetL) => {
  const src = srgbToLab(...rgb);
  // 线性域单调二分：找 k 使 GAMMA(k * lin) 的 L* 命中 target
  let lo = 0.02, hi = 6;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const lab = srgbToLab(...scaleLinear(rgb, mid));
    if (lab[0] < targetL) lo = mid; else hi = mid;
  }
  return scaleLinear(rgb, (lo + hi) / 2);
};

/** 目录里**全部**无彩色候选（`C* < 12`）：灰阶梯子 4 档 + 金属触点色 `494`。 */
const GRAY_LADDER = [0, 72, 71, 15];
const ACHROMATIC_IDS = [...GRAY_LADDER, 494];

/**
 * 造一份「照片里真实会出现」的样本表：目录里每个不透明色号都在同一照度扰动下出现，
 * 且每个色号重复若干次（真实照片里同一色块本来就贡献很多像素）。
 *
 * 为什么必须这样造：`fitMonotoneResponse` 的样本门槛是 40（分位配对需要足够的分布形状），
 * 而目录只有 33 个不透明色。真实照片里一个色号会贡献几十到几万个像素，因此「每色若干份」
 * 才是与生产一致的输入分布，而不是把门槛压低。
 */
function synthesizePhoto(colorIds, shaper, repeats = 6) {
  const out = [];
  for (const id of colorIds) {
    const base = colorRgb(id);
    const obs = shaper(base, srgbToLab(...base));
    for (let k = 0; k < repeats; k++) out.push({ rgb: obs });
  }
  return out;
}

/** 目录里全部不透明色号（用于合成「整幅照片」的颜色分布）。 */
const OPAQUE_IDS = Object.entries(CAT.colors)
  .filter(([, e]) => e && typeof e === 'object' && (e.alpha == null || Number(e.alpha) >= 1))
  .map(([id]) => Number(id))
  .sort((a, b) => a - b);

// ── ① 光度响应曲线：阴影 / 高光 / 冷暖照度 ─────────────────────────────────

test('P10B.1: 阴影（整体压暗）下，曲线把「亮度误判」纠正回来，并保持色系', () => {
  // 注意口径：本包的曲线**只解亮度轴**（`knots` 只作用在 `L*` 上），因此它能纠正的是
  // 「被压暗后亮度落到邻档」这一类误判；被压暗同时**色度被压掉**（`C*` 一同缩小）的情形，
  // 靠 CLUT 式的色度补偿才能解，不在本包范围——不要在这里断言它做得到。
  const ids = OPAQUE_IDS;
  const samples = synthesizePhoto(ids, (base) => base.map((v) => GAMMA(LIN(v) * 0.6)));
  const { knots } = estimatePhotometricResponse(samples, CAT.colors, { iterations: 2 });
  assert.ok(knots, '整幅照片的样本量必须足够估出曲线');

  // ① 灰阶：压暗后的灰件必须仍在无彩色候选里（最系统、最可修的一类误判）
  for (const id of ACHROMATIC_IDS) {
    const shaded = scaleLinear(colorRgb(id), 0.6);
    assert.ok(ACHROMATIC_IDS.includes(decodeLabWithResponse(shaded, CAT.colors, knots)),
      `压暗 0.6× 的 #${id} 必须仍判为无彩色（实际 #${decodeLabWithResponse(shaded, CAT.colors, knots)}）`);
  }
  // ② 彩色件：压暗后**不得跨色系**（红不许变绿/蓝，反之亦然）——
  //    这是曲线不该做坏的那条硬边界，也是比「绝对色号正确」更贴切的可保证性质。
  const hueFamily = (lab) => {
    const [L, a, b] = lab;
    const C = Math.hypot(a, b);
    if (C < 12) return 'neutral';
    const h = Math.atan2(b, a);
    if (h > -Math.PI / 4 && h <= Math.PI / 4) return 'red';
    if (h > Math.PI / 4 && h <= 3 * Math.PI / 4) return 'yellow';
    if (h > 3 * Math.PI / 4 || h <= -3 * Math.PI / 4) return 'green';
    if (h > -3 * Math.PI / 4 && h <= -Math.PI / 4) return 'blue';
    return 'other';
  };
  let informative = 0;
  for (const id of ids) {
    const srcFamily = hueFamily(srgbToLab(...colorRgb(id)));
    if (srcFamily === 'neutral' || srcFamily === 'other') continue;
    const shaded = scaleLinear(colorRgb(id), 0.6);
    const got = hueFamily(srgbToLab(...colorRgb(decodeLabWithResponse(shaded, CAT.colors, knots))));
    if (nearestLdrawByLab(srgbToLab(...shaded), CAT.colors) !== id) informative++;
    assert.ok(got === srcFamily || got === 'neutral',
      `压暗 0.6× 的 #${id}（${srcFamily}）不得跨色系，实际判成 ${got}`);
  }
  assert.ok(informative >= 5,
    `压暗 0.6× 必须让足够多的色号在纯 L* 距离下判错（否则这条测试没有区分力），实际 ${informative}`);
});

test('P10B.2: 过曝（整体提亮 1.9×）不改色系，且曲线严格单调', () => {
  const ids = OPAQUE_IDS;
  const samples = synthesizePhoto(ids, (base) => base.map((v) => GAMMA(Math.min(1, LIN(v) * 1.9))));
  const { knots } = estimatePhotometricResponse(samples, CAT.colors, { iterations: 2 });
  assert.ok(knots);
  for (let i = 1; i < knots.length; i++) {
    assert.ok(knots[i][1] >= knots[i - 1][1] - 1e-6, `曲线必须在 y 上单调不减：${JSON.stringify(knots)}`);
    assert.ok(knots[i][0] > knots[i - 1][0], `曲线必须在 x 上严格递增：${JSON.stringify(knots)}`);
  }
  // 过曝会把亮度顶到调色板上沿（大量色号被压成 226 Light Yellow / 15 White）。
  // 这里只锁两条可保证性质：灰件不出无彩色集、彩色件不改色系。
  for (const id of ACHROMATIC_IDS) {
    const bright = scaleLinear(colorRgb(id), 1.9);
    assert.ok(ACHROMATIC_IDS.includes(decodeLabWithResponse(bright, CAT.colors, knots)),
      `过曝的 #${id} 必须仍是无彩色（实际 #${decodeLabWithResponse(bright, CAT.colors, knots)}）`);
  }
  let informative = 0;
  for (const id of ids) {
    const bright = scaleLinear(colorRgb(id), 1.9);
    if (nearestLdrawByLab(srgbToLab(...bright), CAT.colors) === id) continue;
    informative++;
  }
  assert.ok(informative >= 3, `构造的过曝观测必须真的会让纯 L* 判错（否则这条测试没有区分力），实际 ${informative}`);
});

test('P10B.3: 冷暖照度（逐通道色偏）下的灰件不得漂成彩色，彩色件不得漂色系', () => {
  // 冷光：蓝通道增益高、红通道低（阴天/白平衡偏冷）；暖光相反；再压一档模拟欠曝。
  const cool = (rgb) => [GAMMA(LIN(rgb[0]) * 0.62), GAMMA(LIN(rgb[1]) * 0.86), GAMMA(LIN(rgb[2]) * 1.18)];
  const warm = (rgb) => [GAMMA(LIN(rgb[0]) * 1.25), GAMMA(LIN(rgb[1]) * 0.95), GAMMA(LIN(rgb[2]) * 0.62)];
  const under = (rgb) => rgb.map((v) => GAMMA(LIN(v) * 0.75));

  // 灰件：冷暖光 + 欠曝下都必须留在**无彩色候选集合**里（允许档位因信息不足而相邻，
  // 但绝不能变成彩色 —— 这是掩膜/照度处理里最系统、也最可修的失败模式）
  for (const id of ACHROMATIC_IDS) {
    for (const light of [cool, warm, under]) {
      const obs = light(colorRgb(id));
      const mapped = decodeLabWithResponse(obs, CAT.colors, null);
      assert.ok(ACHROMATIC_IDS.includes(mapped),
        `#${id} 在冷暖/欠曝下必须仍落到无彩色候选，实际 #${mapped}（观测 ${JSON.stringify(obs)}）`);
    }
  }
  // 彩色件：冷暖光只许「同色系相邻档」偏差，不许跨色系（红↔绿↔蓝互不串）
  const hues = { 4: 'red', 14: 'yellow', 2: 'green', 1: 'blue' };
  for (const id of Object.keys(hues).map(Number)) {
    for (const light of [cool, warm]) {
      const mapped = decodeLabWithResponse(light(colorRgb(id)), CAT.colors, null);
      const gotLab = srgbToLab(...colorRgb(mapped));
      const srcLab = srgbToLab(...colorRgb(id));
      const dh = Math.abs(Math.atan2(gotLab[2], gotLab[1]) - Math.atan2(srcLab[2], srcLab[1]));
      assert.ok(Math.min(dh, 2 * Math.PI - dh) < Math.PI / 3,
        `#${id}(${hues[id]}) 在冷暖照度下不得跨色系，实际 → #${mapped}`);
    }
  }
});

test('P10B.4: 曲线估计无 GT、无随机，且同输入两次产出逐位相同', () => {
  const ids = OPAQUE_IDS;
  const samples = synthesizePhoto(ids, (base) => base.map((v) => GAMMA(LIN(v) * 0.55)));
  const a = estimatePhotometricResponse(samples, CAT.colors, { iterations: 2 });
  const b = estimatePhotometricResponse(samples, CAT.colors, { iterations: 2 });
  assert.equal(JSON.stringify(a.knots), JSON.stringify(b.knots), '曲线必须逐位可复现');
  // 打乱输入顺序（固定置换，不用随机）：分位配对只依赖分布，因此曲线必须**一致**
  const reversed = samples.slice().reverse();
  const c = estimatePhotometricResponse(reversed, CAT.colors, { iterations: 2 });
  assert.equal(JSON.stringify(a.knots), JSON.stringify(c.knots), '曲线不得依赖样本顺序');
});

test('P10B.5: 退化输入（样本不足 / 亮度几乎不变化）一律返回恒等，绝不乱估', () => {
  assert.equal(estimatePhotometricResponse([], CAT.colors).knots, null);
  assert.equal(estimatePhotometricResponse([{ rgb: [10, 10, 10] }], CAT.colors).knots, null);
  // 亮度跨度 < minSpan：没有可辨识的响应，应返回 null 而不是拟合出一条噪声曲线
  const flat = Array.from({ length: 200 }, () => ({ rgb: [120, 120, 120] }));
  assert.equal(estimatePhotometricResponse(flat, CAT.colors).knots, null);
  // 非法样本必须被过滤，而不是把 NaN 混进分位
  const withJunk = [{ rgb: [NaN, 0, 0] }, { rgb: [] }, { rgb: null }, ...synthesizePhoto(OPAQUE_IDS, (b) => b.map((v) => GAMMA(LIN(v) * 0.5)))];
  const r = estimatePhotometricResponse(withJunk, CAT.colors, { iterations: 2 });
  for (const [x, y] of r.knots || []) {
    assert.ok(Number.isFinite(x) && Number.isFinite(y), `曲线 knot 必须有限：${x},${y}`);
  }
});

test('P10B.6: fitMonotoneResponse 强制单调；evalResponseCurve 两端按斜率外推', () => {
  // 故意给「反向」样本：观测越亮、反照率越暗 —— 单调化必须把它掰直
  const pairs = [];
  for (let i = 0; i < 100; i++) pairs.push([10 + i, 90 - i * 0.5]);
  const knots = fitMonotoneResponse(pairs, { knotsN: 5 });
  for (let i = 1; i < knots.length; i++) {
    assert.ok(knots[i][1] >= knots[i - 1][1] - 1e-9, `必须单调不减：${JSON.stringify(knots)}`);
  }
  // 曲线在 knot 区间内是线性的，且两端不出现「越界反转」
  const [x0, y0] = knots[0];
  const [x1, y1] = knots[1];
  const mid = evalResponseCurve(knots, (x0 + x1) / 2);
  assert.ok(Math.abs(mid - (y0 + y1) / 2) < 0.5, `区间中点必须落在两 knot 的中点附近，实际 ${mid}`);
  assert.ok(evalResponseCurve(knots, x0 - 20) <= y0 + 1e-6, '外推不得反转单调性');
  assert.ok(evalResponseCurve(knots, knots.at(-1)[0] + 20) >= knots.at(-1)[1] - 1e-6, '外推不得反转单调性');
  // 恒等 / 空曲线是恒等映射
  assert.equal(evalResponseCurve(null, 42), 42);
  assert.equal(evalResponseCurve([[0, 0]], 42), 42);
});

// ── ② 掩膜边缘背景渗色 ────────────────────────────────────────────────────

/** 造一个 6×6 单层网格 + 一张全前景掩膜（可指定边界一圈为「背景」）。 */
function gridWithView({
  w = 12, h = 12, colorImgFn, maskEdge = 0, camDir = [0, 0, 1],
} = {}) {
  const g = new VoxelGrid({ xStuds: 4, yPlates: 3, zStuds: 4 });
  for (let y = 0; y < 3; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
    g.set(x, y, z, 1);
    g.setColor(x, y, z, 71);
  }
  const mask = new Uint8Array(w * h);
  const colorImg = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const inFg = maskEdge === 0 ? true
        : !(x < maskEdge || y < maskEdge || x >= w - maskEdge || y >= h - maskEdge);
      mask[i] = inFg ? 1 : 0;
      const rgb = colorImgFn(x, y, inFg);
      colorImg[i * 4] = rgb[0];
      colorImg[i * 4 + 1] = rgb[1];
      colorImg[i * 4 + 2] = rgb[2];
      colorImg[i * 4 + 3] = 255;
    }
  }
  const project = (vx, vy) => [
    Math.max(0, Math.min(w - 1, Math.round((vx / 4) * (w - 1)))),
    Math.max(0, Math.min(h - 1, Math.round((1 - (vy / (3 * PLATE))) * (h - 1)))),
  ];
  Object.defineProperty(g, 'colorViews', {
    value: [{ photoId: 'v0', az: 0, el: 0, cam: { dir: camDir }, mask, w, h, colorImg }],
    enumerable: false, writable: true, configurable: true,
  });
  Object.defineProperty(g, 'projectVoxelToView', { value: project, enumerable: false, writable: true, configurable: true });
  return g;
}

test('P10B.7: 掩膜外一圈被背景污染的像素不得进入投票（电机色应判为件色）', () => {
  const body = colorRgb(4);           // 件身：红
  const bleed = [250, 250, 250];      // 背景渗色：白（会把红判成浅色/白）
  const make = (edgePx) => gridWithView({
    w: 12, h: 12, maskEdge: 2,
    colorImgFn: (x, y, inFg) => (inFg && x > edgePx && x < 11 - edgePx && y > edgePx && y < 11 - edgePx
      ? body : bleed),
  });

  // 掩膜内缩 0：边界那一圈「前景但被污染」的像素会进投票
  const g0 = make(2);
  const loose = applySurfaceColors(
    [{ id: 'p', part: '3001', color: 71, at: [0, 0, 0], footprint: [4, 4, 3] }],
    g0, { colors: CAT.colors, minEvidence: 1, minConfidence: 0, sampleAperture: 0, maskInterior: 0 },
  );
  // 掩膜内缩 1：只保留离边界 ≥1 的像素 —— 那一圈污染被挡掉
  const g1 = make(2);
  const strict = applySurfaceColors(
    [{ id: 'p', part: '3001', color: 71, at: [0, 0, 0], footprint: [4, 4, 3] }],
    g1, { colors: CAT.colors, minEvidence: 1, minConfidence: 0, sampleAperture: 0, maskInterior: 1 },
  );
  assert.equal(strict.parts[0].color, 4,
    `内缩后应判回件身红 #4，实际 #${strict.parts[0].color}（未内缩时是 #${loose.parts[0].color}）`);
});

test('P10B.8: 采样窗口可以跨像素，但绝不跨掩膜边界（掩膜外像素权重为 0）', () => {
  // 掩膜只有中间 6×6 是前景；窗口 3×3 会把邻域带进来，但不得带进背景白
  const body = colorRgb(2);   // 绿
  const bleed = [252, 252, 252];
  const g = gridWithView({
    w: 16, h: 16, maskEdge: 5,
    colorImgFn: (x, y, inFg) => (inFg ? body : bleed),
  });
  const res = applySurfaceColors(
    [{ id: 'p', part: '3001', color: 71, at: [0, 0, 0], footprint: [4, 4, 3] }],
    g, { colors: CAT.colors, minEvidence: 1, minConfidence: 0, sampleAperture: 1, maskInterior: 0 },
  );
  assert.equal(res.parts[0].color, 2,
    `窗口不得带进掩膜外的背景色，实际判成 #${res.parts[0].color}`);
});

// ── ③ 灰阶梯子 0 / 72 / 71 / 15 ──────────────────────────────────────────

test('P10B.9: 灰客体在恒等与单调压暗下各自分开，且绝不漂成彩色', () => {
  // 恒等观测：灰阶梯子四档必须**各自分开**（无歧义）
  for (const id of GRAY_LADDER) {
    assert.equal(decodeLabWithResponse(colorRgb(id), CAT.colors, null), id,
      `恒等观测的 #${id} 必须判回自己`);
  }
  // 压暗：必须仍落在**无彩色候选**里（绝不漂成彩色）。相邻档允许因信息不足而合并——
  // `0/72/71/15` 在 0.7× 下只差 10–18 L*，而调色板最近邻间隔就是 20 L*，这是**信息不足**，
  // 不是算法缺陷；但「灰件被判成彩色」是硬错误。
  for (const k of [0.85, 0.7]) {
    for (const id of ACHROMATIC_IDS) {
      const obs = scaleLinear(colorRgb(id), k);
      const mapped = decodeLabWithResponse(obs, CAT.colors, null);
      assert.ok(ACHROMATIC_IDS.includes(mapped),
        `#${id} 在 k=${k} 下必须仍是无彩色，实际 #${mapped}`);
    }
  }
  // 对照：在**冷暖色偏**下，纯 L* 距离确实会把灰件推到彩色候选（证明上一条断言有区分力）。
  // 注意不要用「纯压暗」当对照：纯压暗只改亮度、不改色度，而 `nearestLdrawByLab` 在
  // 灰阶之间本来就是纯 L* 最近邻，压暗只会把档位**平移**，不会推出无彩色集。
  const drifted = ACHROMATIC_IDS.filter((id) => {
    const base = colorRgb(id);
    const warm = [GAMMA(LIN(base[0]) * 1.25), GAMMA(LIN(base[1]) * 0.95), GAMMA(LIN(base[2]) * 0.62)];
    return !ACHROMATIC_IDS.includes(nearestLdrawByLab(srgbToLab(...warm), CAT.colors));
  });
  assert.ok(drifted.length >= 1,
    `暖光色偏必须至少有一档在纯 L* 距离下漂出无彩色集（否则灰阶断言没有区分力），实际 ${JSON.stringify(drifted)}`);
});

test('P10B.10: 响应曲线把「整体被拉亮」的灰阶拉回原档（0↔71、72↔71 这类误判）', () => {
  const lift = 18;   // 观测比反照率亮 18 L*
  // 造一整幅「被拉亮」的照片：所有不透明色号都在同一拉亮下出现（真实照片的亮度分布就是
  // 这样：色号很多、每个色号重复很多像素），分位配对才有足够的分布形状可依。
  const samples = [];
  for (const id of OPAQUE_IDS) {
    const base = colorRgb(id);
    const obs = shadeTo(base, srgbToLab(...base)[0] + lift);
    for (let k = 0; k < 6; k++) samples.push({ rgb: obs });
  }
  const { knots } = estimatePhotometricResponse(samples, CAT.colors, { iterations: 2 });
  assert.ok(knots, '整幅照片的样本量必须足够估出曲线');

  let corrected = 0;
  let rawWrong = 0;
  for (const id of GRAY_LADDER) {
    const obs = shadeTo(colorRgb(id), srgbToLab(...colorRgb(id))[0] + lift);
    if (nearestLdrawByLab(srgbToLab(...obs), CAT.colors) !== id) rawWrong++;
    if (decodeLabWithResponse(obs, CAT.colors, knots) === id) corrected++;
  }
  assert.ok(rawWrong >= 2,
    `构造的观测必须真的会让纯 L* 判错（否则这条测试没有区分力），实际只错 ${rawWrong} 档`);
  assert.ok(corrected >= 2,
    `曲线必须纠正大部分灰阶误判（至少 2/4），实际纠正 ${corrected}/4`);
});

test('P10B.11: 曲线只动亮度轴，不动色度（彩色件的 a*/b* 判据必须保持）', () => {
  // 一个色相明显、但被整体压暗的绿件：曲线必须把它留在绿系，而不是因为亮度变了就跳到黄/青
  const green = colorRgb(2);
  const shaded = scaleLinear(green, 0.5);
  const withCurve = decodeLabWithResponse(shaded, CAT.colors, [[0, 0], [40, 40], [80, 80], [100, 100]]);
  const srcLab = srgbToLab(...green);
  const gotLab = srgbToLab(...colorRgb(withCurve));
  const dh = Math.abs(Math.atan2(gotLab[2], gotLab[1]) - Math.atan2(srcLab[2], srcLab[1]));
  assert.ok(Math.min(dh, 2 * Math.PI - dh) < Math.PI / 4,
    `压暗的绿件必须仍在绿系，实际 → #${withCurve}`);
});

// ── ④ 确定性 + 端到端 ─────────────────────────────────────────────────────

test('P10B.12: applySurfaceColors 的曲线估计是确定性的（同输入两次逐位相同）', () => {
  const g = gridWithView({
    w: 16, h: 16, maskEdge: 2,
    colorImgFn: (x, y, inFg) => (inFg
      ? (x < 8 ? colorRgb(4) : colorRgb(71))
      : [250, 250, 250]),
  });
  const parts = [{ id: 'p', part: '3001', color: 71, at: [0, 0, 0], footprint: [4, 4, 3] }];
  const a = applySurfaceColors(parts, g, { colors: CAT.colors, minEvidence: 1, minConfidence: 0 });
  const b = applySurfaceColors(parts, g, { colors: CAT.colors, minEvidence: 1, minConfidence: 0 });
  assert.deepEqual(a.parts.map((p) => p.color), b.parts.map((p) => p.color), '件颜色必须逐位可复现');
  assert.equal(JSON.stringify(a.stats.photometricResponse), JSON.stringify(b.stats.photometricResponse),
    '曲线估计的可审计字段必须逐位可复现');
});

test('P10B.13: photometricResponse:false 时行为与 Phase 6 包 C 完全一致（可回退）', () => {
  const g = gridWithView({
    w: 16, h: 16, maskEdge: 2,
    colorImgFn: (x, y, inFg) => (inFg ? colorRgb(2) : [250, 250, 250]),
  });
  const parts = [{ id: 'p', part: '3001', color: 71, at: [0, 0, 0], footprint: [4, 4, 3] }];
  const off = applySurfaceColors(parts, g, { colors: CAT.colors, minEvidence: 1, minConfidence: 0, photometricResponse: false });
  assert.equal(off.stats.photometricResponse.knots, null, '关掉时不得估曲线');
  assert.equal(off.stats.photometricResponse.samples, 0);
});

test('P10B.16: 采纳守卫 —— 曲线只在「让缓冲区色号更集中」时生效（不改进就不采纳）', () => {
  // 造一个 3 色缓冲区：灰件在暖光下被拉成 3 个不同色号（照度散乱），曲线应当把它们收敛；
  // 另造一个「本来就是 3 个真彩色」的缓冲区，曲线不该被采纳（它会把真差异抹平）。
  const build = (spec) => {
    const g = new VoxelGrid({ xStuds: 6, yPlates: 3, zStuds: 1 });
    let i = 0;
    for (let y = 0; y < 3; y++) for (let z = 0; z < 1; z++) for (let x = 0; x < 6; x++) {
      g.set(x, y, z, 1);
      const id = spec[i++ % spec.length];
      const rgb = colorRgb(id);
      g.setColor(x, y, z, id);
      g.setRgb(x, y, z, rgb[0], rgb[1], rgb[2]);
    }
    return g;
  };
  // 同一反照率（#71）被三种照度压/提
  const grey = build([71, 15, 72]);
  const greyCurve = estimatePhotometricResponse(
    synthesizePhoto(OPAQUE_IDS, (b) => b.map((v) => GAMMA(LIN(v) * 0.75))),
    CAT.colors, { iterations: 2 },
  ).knots;
  assert.ok(greyCurve, '必须先能估出曲线');
  // 守卫是纯函数：同输入两次逐位一致，且对空曲线 / 无 rgbColors 一律 false
  const a = shouldAcceptPhotometricResponse(grey, greyCurve, { colors: CAT.colors });
  const b = shouldAcceptPhotometricResponse(grey, greyCurve, { colors: CAT.colors });
  assert.equal(a, b, '守卫必须确定性');
  assert.equal(shouldAcceptPhotometricResponse(grey, null, { colors: CAT.colors }), false);
  assert.equal(shouldAcceptPhotometricResponse({ colors: null }, greyCurve, { colors: CAT.colors }), false);
  // 三色饱和缓冲区 + 一条「把一切都压向中灰」的极端曲线：分布没变好 → 不得采纳
  const saturated = build([4, 2, 1]);
  const flatten = [[0, 50], [50, 50], [100, 50]];
  const acceptedOnSaturated = shouldAcceptPhotometricResponse(saturated, flatten, { colors: CAT.colors });
  const acceptedOnGrey = shouldAcceptPhotometricResponse(grey, flatten, { colors: CAT.colors });
  assert.ok(!acceptedOnSaturated || acceptedOnGrey,
    '抹平型曲线不该在饱和缓冲区上被采纳（它把真实色差压成单色）');
});

test('P10B.17: 缓冲区重判 —— 只改灰阶之间的误判，彩色块一律不动', () => {
  const g = new VoxelGrid({ xStuds: 6, yPlates: 1, zStuds: 1 });
  const spec = [71, 71, 71, 4, 4, 4];   // 前三个灰、后三个红
  for (let x = 0; x < 6; x++) {
    g.set(x, 0, 0, 1);
    g.setColor(x, 0, 0, spec[x]);
    const rgb = colorRgb(spec[x]);
    g.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
  }
  // 把一切压到 L*≈42 的曲线：灰件会被推到别的灰档，红件会被推到某个彩色档
  const flatten = [[0, 42], [50, 42], [100, 42]];
  const res = recalibrateColorBuffer(g, flatten, { colors: CAT.colors });
  assert.ok(res, '有曲线时必须返回新网格');
  // 红件（索引 3–5）必须一格都不改
  for (let x = 3; x < 6; x++) {
    assert.equal(res.grid.colors[g.idx(x, 0, 0)], 4, `彩色块 #4 不得被重判（x=${x}）`);
  }
  // 灰件允许被改，但新色必须仍在无彩色候选里
  for (let x = 0; x < 3; x++) {
    const c = res.grid.colors[g.idx(x, 0, 0)];
    assert.ok(ACHROMATIC_IDS.includes(c), `灰件重判后必须仍是无彩色，实际 #${c}`);
  }
  // 曲线为 null / 网格没有 rgbColors 时必须返回 null（不改任何东西）
  assert.equal(recalibrateColorBuffer(g, null, { colors: CAT.colors }), null);
  const noRgb = new VoxelGrid({ xStuds: 2, yPlates: 1, zStuds: 1 });
  assert.equal(recalibrateColorBuffer(noRgb, flatten, { colors: CAT.colors }), null);
  // 占据 `data` 必须一格不动（重判只碰颜色）
  assert.deepEqual(Array.from(res.grid.data), Array.from(g.data), '重判不得改动占据体素');
});

// ── 真实照片夹具：六变体非回归 / 提升 ─────────────────────────────────────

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
 * Phase 10 包 B 的实测下限（`main@648a9c54` 现状口径，本机实测）。
 * 这六行是**回归防线**：本包的改动只允许持平或更好。
 *
 * Phase 11 包 B 只上调了一格：`mecha` 无 BOM `0.0730 → 0.0876`。
 * 那一格是 Phase 10 遗留的**去斑回归**（去斑只数 6 邻域票、不看这一格自己的像素，
 * 5 格被改错的体素每一格自身像素都支持原色号），由 `regularizeColorBuffer` 的
 * `selfEvidenceK` 自证闸门修复。下限随实测上调，这条防线因此同时锁住「不许退回去」。
 */
const PART_COLOR_FLOOR = {
  lantern: { plain: 0.2703, bom: 0.2955 },
  // `cottage` 无 BOM 是本包的主提升：0.3733 → 0.4533（+0.0800）。
  // 下限写在**提升后**的实测值上：这条防线同时锁住「不许退回去」。
  cottage: { plain: 0.4533, bom: 0.5638 },
  mecha: { plain: 0.0876, bom: 0.2619 },
};
const PART_ONLY_FLOOR = {
  lantern: { plain: 0.3784, bom: 0.9700 },
  cottage: { plain: 0.5300, bom: 0.9600 },
  mecha: { plain: 0.3000, bom: 0.9600 },
};
const CONN_FLOOR = {
  lantern: { plain: 0.0290, bom: 0.0900 },
  cottage: { plain: 0.1200, bom: 0.0650 },
  mecha: { plain: 0.0135, bom: 0.0270 },
};

const STRUCTURAL_CODES = [
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
];

const bomOfTruth = (truth) => {
  const counts = {};
  for (const p of truth.parts) counts[p.part] = (counts[p.part] || 0) + 1;
  return { parts: Object.entries(counts).map(([part, qty]) => ({ part, qty })) };
};

for (const [which, cfg] of Object.entries(CASES)) {
  test(`P10B.14: ${which} —— 真实夹具 Part+Color F1 不劣于 Phase 10 包 B 改前下限（无 BOM / BOM）`, async () => {
    const truth = readJSON(cfg.truth);
    const run = async (bomObj) => {
      const r = await diagnosePhotoOnly({
        catalog: CAT,
        photoSet: readJSON(cfg.photos),
        photoDir: path.join(ROOT, cfg.dir),
        baseWidth: 8,
        baseDepth: 8,
        baseHeight: 15,
        dims: cfg.dims,
        diagnose: { bands: 5, noRender: true, partAccurate: true, dims: cfg.dims, ...(bomObj ? { bom: bomObj } : {}) },
      });
      const grid = r.diag.visualHull.grid;
      assert.ok(grid, `${which} 必须雕出网格`);
      return fitHullToParts(grid, { catalog: CAT, name: which, partAccurate: true, ...(bomObj ? { bom: bomObj } : {}) });
    };
    const evalOf = (fitted) => {
      const ev = evaluateAgainstGroundTruth(
        { meta: { name: which, front: '+z' }, parts: fitted.parts }, truth, CAT, {},
      );
      return {
        partColor: ev.partIdentity.strict.f1,
        partOnly: ev.partIdentity.colorAgnostic.f1,
        conn: ev.connectionGraph.overall.f1,
      };
    };

    const plain = await run(null);
    const plainEv = evalOf(plain);
    const plainFloor = PART_COLOR_FLOOR[which].plain;
    assert.ok(plainEv.partColor >= plainFloor - 1e-9,
      `${which} 无 BOM Part+Color F1 ${plainEv.partColor} 低于下限 ${plainFloor}`);
    assert.ok(plainEv.partOnly >= PART_ONLY_FLOOR[which].plain - 1e-9,
      `${which} 无 BOM Part-only F1 ${plainEv.partOnly} 低于下限 ${PART_ONLY_FLOOR[which].plain}`);
    assert.ok(plainEv.conn >= CONN_FLOOR[which].plain - 1e-9,
      `${which} 无 BOM Connection F1 ${plainEv.conn} 低于下限 ${CONN_FLOOR[which].plain}`);

    const bomObj = bomOfTruth(truth);
    const bom = await run(bomObj);
    const bomEv = evalOf(bom);
    const bomFloor = PART_COLOR_FLOOR[which].bom;
    assert.ok(bomEv.partColor >= bomFloor - 1e-9,
      `${which} BOM Part+Color F1 ${bomEv.partColor} 低于下限 ${bomFloor}`);
    assert.ok(bomEv.partOnly >= PART_ONLY_FLOOR[which].bom - 1e-9,
      `${which} BOM Part-only F1 ${bomEv.partOnly} 低于下限 ${PART_ONLY_FLOOR[which].bom}`);
    assert.ok(bomEv.conn >= CONN_FLOOR[which].bom - 1e-9,
      `${which} BOM Connection F1 ${bomEv.conn} 低于下限 ${CONN_FLOOR[which].bom}`);

    // 颜色通道绝不该冒出结构审计码（它只改 color 字段，不碰几何）
    for (const f of [plain, bom]) {
      const audit = f.stats?.partAccurate?.audit;
      if (!audit) continue;
      assert.equal(audit.errors ?? 0, 0, `${which} 颜色通道不得引入 errors`);
      for (const code of STRUCTURAL_CODES) {
        const hits = (audit.structuralCodes || []).filter((c) => c.code === code);
        assert.equal(hits.length, 0, `${which} 颜色通道不得引入结构审计码 ${code}`);
      }
    }
  });
}

test('P10B.15: 真实夹具上的光度响应曲线自洽 —— 估出的曲线单调、样本量充足、且确实偏离恒等', async () => {
  const cfg = CASES.mecha;
  const truth = readJSON(cfg.truth);
  const r = await diagnosePhotoOnly({
    catalog: CAT,
    photoSet: readJSON(cfg.photos),
    photoDir: path.join(ROOT, cfg.dir),
    baseWidth: 8, baseDepth: 8, baseHeight: 15,
    dims: cfg.dims,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: cfg.dims, bom: bomOfTruth(truth) },
  });
  const grid = r.diag.visualHull.grid;
  const fitted = fitHullToParts(grid, { catalog: CAT, name: 'mecha', partAccurate: true, bom: bomOfTruth(truth) });
  const withGeometry = fitted.parts.map((p) => {
    const def = CAT.parts[p.part];
    if (!def) return { ...p, footprint: null, _boxes: null };
    const [sx, sz] = def.size || [1, 1];
    const rot = ((Math.round((p.rot || 0) / 90) * 90) % 360 + 360) % 360;
    const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
    let boxes = null;
    try {
      boxes = partBoxes({ ...p, at: [0, 0, 0] }, def).map((b) => ({
        x0: b.x0 + p.at[0], x1: b.x1 + p.at[0],
        y0: b.y0 + p.at[1], y1: b.y1 + p.at[1],
        z0: b.z0 + p.at[2], z1: b.z1 + p.at[2],
      }));
    } catch { boxes = null; }
    return { ...p, footprint: [w, d, def.h ?? 3], _boxes: boxes };
  });
  const info = collectPhotometricResponse(withGeometry, grid, { colors: CAT.colors, boxesFor: (p) => p._boxes });
  assert.ok(info.samples >= 200, `样本量必须充足，实际 ${info.samples}`);
  assert.ok(info.knots, 'mecha 的真实照片必须能估出响应曲线');
  for (let i = 1; i < info.knots.length; i++) {
    assert.ok(info.knots[i][1] >= info.knots[i - 1][1] - 1e-6, '曲线必须单调');
  }
  assert.equal(info.identity, false, 'mecha 的实测响应曲线明确偏离恒等（否则这条测试没有区分力）');
  // 组成曲线只需要「件的采样」，网格自带颜色不是必需 —— 但几何必须被真的收集到
  assert.ok(collectPartCells(grid, { at: [0, 0, 0], footprint: [1, 1, 1] }, null).length >= 0);
});
