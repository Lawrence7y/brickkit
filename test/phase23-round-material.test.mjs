/**
 * Phase 23-C 测试：`tools/round-material.mjs`（圆板材料 / 混色风险，只否决不新增）。
 *
 * ── 夹具是什么（以及它**不是**什么）────────────────────────────────────────────
 *  · **真实目录**：零件几何来自 `catalog/parts.json`（`4073` / `4032`），颜色与 alpha 来自
 *    `catalog/colors.json`（真实色号、真实 hex、真实 alpha），没有任何自造色值。
 *  · **真实投影**：每台机位一支正交相机（`u` 向右、`v` 向上、沿 `cam.dir` 观察），
 *    `projectVoxelToView` 与相机共用同一份基与同一份尺度，掩膜/像素由 `partBoxes` 的
 *    **逐像素射线-盒**深度缓冲生成（不是画家算法，也不是盒心深度）。
 *  · **不画接缝暗线**：本文件的每个断言都建立在"照片里这颗件的观测色就是夹具写下的那个颜色"
 *    之上；画暗线会把观测染成别的色（实测同一场景 d1 从 12.4 漂到 5.7），反而破坏前提。
 *    抗锯齿/接缝的剔除由 21-B 的 3×3 邻域闸门负责，本文件不重复实现也不假设。
 *  · **合成观测**：像素色是夹具写下的观测色。混色场景的观测色是
 *    `α·T + (1−α)·B`——即"渲染器只做透明度混合"那条口径的**正演**结果，不是模块内部算出来的。
 *  · **不是**实拍：本文件不证明真实照片的曝光、阴影分布或抗锯齿，只证明
 *    「观测 → 混色解释 vs 不透明解释 → 是否否决」这条判定链与它的边界。
 *
 * ── 覆盖的场景 ────────────────────────────────────────────────────────────────
 * 明显混色（两机位同一透明族、逐角度换底色）／稳定不透明件（33 个不透明色全扫 = 阴性对照）／
 * 照明差异／同色歧义（透明叠同色：不否决）／接近但未达门槛（不否决）／缺证据（无 colorViews、
 * 无 cam.dir、分辨率不足）／强反证（保留外部证据的 contradicts 与 color:null）／
 * 输入不变与确定性／穿过 round-search 与 eval 落盘口径。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { PLATE, mergeCatalogParts, validate } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { STRUCTURAL_CODES } from '../src/core/optimize/evaluate.js';
import { stripHeavy, assertNoHeavy } from '../tools/eval-candidate-reachability.mjs';
import { assembleRoundSearch } from '../tools/round-search.mjs';
import { estimateRoundColors } from '../tools/round-colors.mjs';
import {
  estimateRoundMaterialColors, THRESHOLDS, STATS_SCHEMA,
} from '../tools/round-material.mjs';

// ─────────────────────────── 目录 ────────────────────────────

const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts,
    JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};
const COLOR_TABLE = CATALOG.colors;
const OPAQUE_IDS = Object.keys(COLOR_TABLE)
  .filter((id) => !(COLOR_TABLE[id].alpha != null && Number(COLOR_TABLE[id].alpha) < 1))
  .map(Number)
  .sort((a, b) => a - b);
const TRANSPARENT_IDS = Object.keys(COLOR_TABLE)
  .filter((id) => COLOR_TABLE[id].alpha != null && Number(COLOR_TABLE[id].alpha) < 1)
  .map(Number)
  .sort((a, b) => a - b);

const hexRgb = (hex) => {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const rgbOf = (id) => hexRgb(COLOR_TABLE[id].hex);
const alphaOf = (id) => Number(COLOR_TABLE[id].alpha);

const srgbToLinear = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const linearToByte = (l) => Math.round(255 * Math.max(0, Math.min(1, l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055)));

/**
 * 夹具的正演：`α·T + (1−α)·B`。
 * `space='srgb'` 直接在 γ 编码值上插值，`'linear'` 先转到线性光再插值——两种都是真实渲染器
 * 可能采用的合成方式；被测模块不假设其中任何一种（两种都算、取更优）。
 */
function composite(tRgb, bRgb, alpha, space = 'srgb') {
  if (space === 'linear') return [0, 1, 2].map((i) => linearToByte(alpha * srgbToLinear(tRgb[i]) + (1 - alpha) * srgbToLinear(bRgb[i])));
  return [0, 1, 2].map((i) => Math.round(alpha * tRgb[i] + (1 - alpha) * bRgb[i]));
}
const scaleRgb = (rgb, k) => rgb.map((c) => Math.max(0, Math.min(255, Math.round(c * k))));

// ─────────────────────────── 合成网格 ────────────────────────────

const norm3 = (v) => { const n = Math.hypot(v[0], v[1], v[2]); return v.map((c) => c / n); };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** 射线 vs 轴对齐盒（slab 法）：返回进入参数，未命中返回 null。 */
function rayBox(origin, dir, box) {
  let tmin = -Infinity; let tmax = Infinity;
  const lo = [box.x0, box.y0, box.z0];
  const hi = [box.x1, box.y1, box.z1];
  for (let i = 0; i < 3; i++) {
    const o = origin[i]; const d = dir[i];
    if (Math.abs(d) < 1e-9) {
      if (o < lo[i] || o > hi[i]) return null;
      continue;
    }
    let t1 = (lo[i] - o) / d;
    let t2 = (hi[i] - o) / d;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  return tmax < 0 ? null : Math.max(0, tmin);
}

/**
 * 合成网格：`parts[]` 的每一件都有 `rgb`（或逐机位的 `rgbByPhoto[photoId]`）= 该件在这张照片里
 * 的观测色；像素归属由逐像素射线-盒深度决定（`cam.dir` 是"物体→相机"，沿 +dir 走，
 * 视线看到的是**最后**进入的那个盒）。
 */
function buildGrid({ parts, views, w = 150, h = 150, margin = 10 }) {
  const boxesByPart = parts.map((part) => partBoxes(part, CATALOG.parts[part.part]).map((b) => ({
    x0: b.x0, x1: b.x1, y0: b.y0 * PLATE, y1: b.y1 * PLATE, z0: b.z0, z1: b.z1,
  })));
  const painted = views.map((spec) => {
    const dir = norm3(spec.dir);
    const up = Math.abs(dir[1]) > 0.95 ? [0, 0, 1] : [0, 1, 0];
    const u = norm3(cross3(up, dir));
    const v = cross3(dir, u);
    let minU = Infinity; let maxU = -Infinity; let minV = Infinity; let maxV = -Infinity;
    for (const boxes of boxesByPart) {
      for (const b of boxes) {
        for (let k = 0; k < 8; k++) {
          const x = (k & 1) ? b.x1 : b.x0;
          const yw = (k & 2) ? b.y1 : b.y0;
          const z = (k & 4) ? b.z1 : b.z0;
          const du = x * u[0] + yw * u[1] + z * u[2];
          const dv = x * v[0] + yw * v[1] + z * v[2];
          if (du < minU) minU = du; if (du > maxU) maxU = du;
          if (dv < minV) minV = dv; if (dv > maxV) maxV = dv;
        }
      }
    }
    const scale = Math.min(
      (w - 2 * margin) / Math.max(1e-6, maxU - minU),
      (h - 2 * margin) / Math.max(1e-6, maxV - minV),
    );
    const proj = { u, v, scale, cx: w / 2 - scale * (minU + maxU) / 2, cy: h / 2 + scale * (minV + maxV) / 2 };
    const mask = new Uint8Array(w * h);
    const colorImg = new Uint8ClampedArray(w * h * 4);
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        const a = (px - proj.cx) / proj.scale;
        const b = (proj.cy - py) / proj.scale;
        const origin = [0, 1, 2].map((i) => a * u[i] + b * v[i]);
        let bestT = -Infinity; let best = -1;
        for (let i = 0; i < boxesByPart.length; i++) {
          for (const box of boxesByPart[i]) {
            const t = rayBox(origin, dir, box);
            if (t === null || t <= bestT) continue;
            bestT = t; best = i;
          }
        }
        const idx = py * w + px;
        if (best < 0) continue;
        mask[idx] = 1;
        // 轮廓边像素照写原色：采样点全部落在件内（21-B 的 3×3 邻域检查负责剔除边缘）。
        const rgb = (parts[best].rgbByPhoto && parts[best].rgbByPhoto[spec.photoId]) || parts[best].rgb;
        colorImg[idx * 4] = rgb[0];
        colorImg[idx * 4 + 1] = rgb[1];
        colorImg[idx * 4 + 2] = rgb[2];
        colorImg[idx * 4 + 3] = 255;
      }
    }
    return { photoId: spec.photoId, cam: { dir }, w, h, mask, colorImg, proj };
  });
  const grid = {
    colorViews: painted,
    projectVoxelToView: (x, y, z, view) => {
      const { u: uu, v: vv, scale, cx, cy } = view.proj;
      return [
        cx + scale * (x * uu[0] + y * uu[1] + z * uu[2]),
        cy - scale * (x * vv[0] + y * vv[1] + z * vv[2]),
      ];
    },
  };
  return { grid, views: painted };
}

// ─────────────────────────── 场景构件 ────────────────────────────

/** 两台真实注册的非共线机位（|dot| ≈ 0.653）。 */
const VIEWS = [
  { photoId: 'p_front', dir: [0, 0.35, 0.94] },
  { photoId: 'p_top', dir: [0.45, 0.8, 0.4] },
];

/** 下层件：真实 2×2 板（`4032`），占住 y[0..1) 片。 */
const underlay = (color, extra = {}) => ({
  id: 'base', part: '4032', color, at: [0, 0, 0], rot: 0, step: 1, rgb: rgbOf(color), ...extra,
});
/** 新增件：真实 1×1 圆板（`4073`），叠在下层件上（y[1..2) 片）。 */
const roundPlate = (color, extra = {}) => ({
  id: 'r0', part: '4073', color, at: [0, 1, 0], rot: 0, step: 1, rgb: rgbOf(color), ...extra,
});

function runRaw(parts, { views = VIEWS, grid = null, catalog = CATALOG } = {}) {
  const built = grid ? { grid } : buildGrid({ parts, views });
  const candidate = {
    id: 'cand-1',
    kind: 'round',
    model: { parts },
    removedIds: ['base'],
    addedIds: parts.filter((p) => p.part === '4073').map((p) => p.id),
    physical: { valid: true, reasons: [] },
  };
  const input = { model: { parts }, catalog, grid: built.grid, candidate };
  return { input, base: estimateRoundColors(input), result: estimateRoundMaterialColors(input) };
}
const runOne = (parts, opts) => runRaw(parts, opts).result.parts[0];

/** 每个 view 都必须带一个完整的 `materialRisk` 对象（本模块对外的硬约定）。 */
function assertEveryViewHasMaterialRisk(result) {
  for (const part of result.parts) {
    assert.ok(Array.isArray(part.views), `${String(part.id)} 必须有 views 数组`);
    for (const view of part.views) {
      const risk = view.materialRisk;
      assert.ok(risk && typeof risk === 'object', `${String(part.id)}/${String(view.photoId)} 必须追加 materialRisk 对象`);
      assert.equal(typeof risk.risk, 'boolean', 'materialRisk.risk 必须是布尔值');
      assert.equal(typeof risk.assessed, 'boolean', 'materialRisk.assessed 必须是布尔值');
      assert.equal(typeof risk.reason, 'string', 'materialRisk.reason 必须是字符串');
      assert.ok(['none', 'ambiguous', 'mixing'].includes(risk.level), `materialRisk.level 非法：${risk.level}`);
      assert.equal(typeof view.state, 'string', '外部证据的 state 不得被本模块改写');
    }
    assert.ok(part.materialRisk && typeof part.materialRisk === 'object', '件级必须有 materialRisk');
    assert.equal(typeof part.materialRisk.reason, 'string');
    assert.equal(part.material, 'unconfirmed', '材质恒为 unconfirmed（本模块永不声称透光性）');
  }
}

// ─────────────────────────── 1. 明显混色 + 底层影响 ────────────────────────────

const MIX_BLACK = composite(rgbOf(34), rgbOf(0), alphaOf(34), 'linear'); // Trans Green 叠 Black
const MIX_DARKGREEN = composite(rgbOf(34), rgbOf(288), alphaOf(34), 'linear'); // Trans Green 叠 Dark Green

const mixingScene = () => [
  underlay(0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(288) } }),
  roundPlate(288, { rgbByPhoto: { p_front: MIX_BLACK, p_top: MIX_DARKGREEN } }),
];

test('23-C.1 明显混色：两台非共线视角被同一透明色族按目录 alpha 解释，否决支持但保留建议色', () => {
  const { base, result } = runRaw(mixingScene());
  assertEveryViewHasMaterialRisk(result);

  // 外部证据（21-B）在这个场景里是"支持"的：这正是本模块要拦下的强支持误判。
  assert.equal(base.parts[0].supported, true, `前提：外部证据必须支持了这个颜色；实得 ${base.parts[0].reason}`);
  assert.equal(base.parts[0].color, 288);
  for (const v of base.parts[0].views) assert.ok(v.d1 >= THRESHOLDS.minOpaqueDe, '前提：外部证据的拟合已经明显不完美');

  const part = result.parts[0];
  assert.equal(part.materialRisk.risk, true, `必须判出混色风险；实得 ${part.materialRisk.reason}`);
  assert.equal(part.materialRisk.level, 'mixing');
  assert.equal(part.materialRisk.vetoed, true);
  assert.equal(part.materialRisk.tint.color, 34, '透明族必须是观测真正用到的 Trans Green');
  assert.deepEqual(part.materialRisk.photoIds.sort(), ['p_front', 'p_top']);
  assert.ok(part.materialRisk.maxAbsDot <= THRESHOLDS.nonCollinearDot, '两台视角必须非共线');

  // 纯风险否决：只动 supported / transparentAmbiguity / weak / confidence / reason。
  assert.equal(part.color, 288, '建议色必须原样保留（错色也不改）');
  assert.equal(part.supported, false, '风险足够时必须撤支持');
  assert.equal(part.transparentAmbiguity, true, '必须显式标出材质歧义');
  assert.equal(part.weak, true);
  assert.equal(part.confidence, Math.round(base.parts[0].confidence * THRESHOLDS.vetoConfidenceScale * 1e4) / 1e4);
  assert.ok(part.confidence < base.parts[0].confidence, '置信度只能被压低，不能被抬高');
  assert.match(part.reason, /材质风险否决/);
  assert.match(part.reason, /Trans Green/, '理由必须点名透明色族');
  assert.match(part.reason, /α=0\.5/);
  assert.match(part.reason, /底层色/, '理由必须写出推断出的底层色');
  assert.deepEqual(part.evidence, base.parts[0].evidence, '支持证据列表原样保留（本模块不伪造 photoId）');

  // 底层影响：两个视角推断出的底色**不同**，这就是"跨角度偏移"的直接证据。
  const underlays = part.materialRisk.underlays;
  assert.equal(underlays.length, 2);
  assert.deepEqual(underlays.map((u) => u.photoId).sort(), ['p_front', 'p_top']);
  assert.deepEqual(underlays.map((u) => u.color).sort((a, b) => a - b), [0, 288], '底层色必须逐视角不同');
  assert.match(part.materialRisk.reason, /底层影响可见/);

  // 统计可复查：被否决者离最近不透明色一定 ≥ 门槛（不可能误伤"本来就很贴合"的正确件）。
  const stats = result.stats;
  assert.equal(stats.schema, STATS_SCHEMA);
  assert.equal(stats.vetoedParts, 1);
  assert.ok(stats.minOpaqueDeOfVetoed >= THRESHOLDS.minOpaqueDe,
    `被否决件的最近不透明色距离必须 ≥ ${THRESHOLDS.minOpaqueDe}，实得 ${stats.minOpaqueDeOfVetoed}`);
  assert.equal(stats.downgraded.length, 1);
  assert.equal(stats.downgraded[0].color, 288);
  assert.equal(stats.downgraded[0].tint.color, 34);
  assert.equal(stats.supportedBefore, 1);
  assert.equal(stats.supportedAfter, 0);
  assert.equal(stats.negativeControl.opaqueExplainedFlagged, 0);
});

// ─────────────────────────── 2. 阴性对照：稳定不透明件 ────────────────────────────

test('23-C.2 阴性对照：33 个不透明色作为稳定观测，一个都不得被否决', () => {
  let assessed = 0;
  let flagged = 0;
  for (const id of OPAQUE_IDS) {
    const part = runOne([underlay(0), roundPlate(id)]);
    if (part.materialRisk.assessed) assessed++;
    if (part.materialRisk.risk) flagged++;
    if (part.materialRisk.risk) {
      assert.fail(`${id} ${COLOR_TABLE[id].name} 是精确的不透明观测，却被判成混色：${part.materialRisk.reason}`);
    }
    // 所有视角都已"不透明解释得通"，逐视角诊断必须写明这一点。
    for (const v of part.views) {
      if (!v.materialRisk.assessed) continue;
      assert.equal(v.materialRisk.level, 'none', `${id}/${v.photoId} 不应有混色级别`);
      assert.ok(v.materialRisk.opaqueDe != null && v.materialRisk.opaqueDe < THRESHOLDS.minOpaqueDe);
    }
    // 什么都没改：支持与否、色号与外部证据逐字一致。
    assert.equal(part.color, id, '稳定不透明件必须原样给出观测到的色号');
  }
  assert.equal(assessed, OPAQUE_IDS.length, '每一个不透明色都必须被评估过（不能靠"没看"躲过对照）');
  assert.equal(flagged, 0, '阴性对照必须零误伤');
});

test('23-C.3 照明差异：同一颗不透明件逐视角亮度不同（高饱和/明亮色也一样）不得被判成混色', () => {
  // 逐视角增益不同 = 两张照片照度不同；色号仍应稳定，且不得因为"偏离色板中心"就被判混色。
  const cases = [
    [14, 0.95, 1.05],
    [27, 0.95, 1.05],
    [29, 0.95, 1.05],
    [4, 0.95, 1.05],
    [19, 0.95, 1.05],
    [31, 0.95, 1.05],
  ];
  for (const [id, kFront, kTop] of cases) {
    const rgb = rgbOf(id);
    const { base, result } = runRaw([
      underlay(0),
      roundPlate(id, { rgbByPhoto: { p_front: scaleRgb(rgb, kFront), p_top: scaleRgb(rgb, kTop) } }),
    ]);
    assert.equal(base.parts[0].supported, true,
      `前提：${id} ${COLOR_TABLE[id].name} 在 ×${kFront}/×${kTop} 的照度差下仍被外部证据支持；实得 ${base.parts[0].reason}`);
    const part = result.parts[0];
    assert.equal(part.materialRisk.risk, false,
      `${id} ${COLOR_TABLE[id].name} 只被照明差异扰动（×${kFront}/×${kTop}），不得被判成混色：${part.materialRisk.reason}`);
    assert.equal(part.color, id, '照明差异不得改变观测到的色号');
    assert.equal(part.supported, true, '没有混色证据时不得撤支持');
    for (const v of part.views) {
      if (!v.materialRisk.assessed) continue;
      // 照度偏移被逐视角记录，但绝不能被当成"混色"。
      assert.ok(Math.abs(v.exposureDl) > 1, `前提：${v.photoId} 确有照度偏移`);
      assert.equal(v.materialRisk.level, 'none');
    }
  }
});

// ─────────────────────────── 3. 同色歧义 / 门槛边界 ────────────────────────────

test('23-C.4 同色歧义：透明叠同色（观测≈更亮的同色）不否决、不写支持也不升级', () => {
  const cases = [
    [46, 14], // Trans Yellow 叠 Yellow
    [36, 4], // Trans Red 叠 Red
    [47, 15], // Trans Clear 叠 White
  ];
  for (const [t, b] of cases) {
    const obs = composite(rgbOf(t), rgbOf(b), alphaOf(t), 'srgb');
    const { base, result } = runRaw([underlay(b), roundPlate(b, { rgb: obs })]);
    const part = result.parts[0];
    assert.equal(base.parts[0].supported, true, `前提：${t} 叠 ${b} 的观测被外部证据支持`);
    assert.equal(part.materialRisk.risk, false,
      `${t} 叠 ${b} 的观测同时能被不透明 ${b} 解释，不得否决：${part.materialRisk.reason}`);
    assert.equal(part.supported, true, '不否决就不得改动 supported');
    assert.equal(part.confidence, base.parts[0].confidence, '不否决就不得改置信度');
    assert.equal(part.color, b, '建议色不得被本模块改写（哪怕它"看起来像透明的"）');
    assert.equal(part.transparentAmbiguity, base.parts[0].transparentAmbiguity, '不得凭空新增材质歧义');
    assert.match(part.materialRisk.reason, /不透明解释成立|无混色证据/);
  }
});

test('23-C.5 门槛边界：混合解释明显更好但离不透明色还不到 12 ΔE 时不否决', () => {
  // Trans Dark Blue 叠 White：混合假设拟合 ≈0、增益 ≈11，但观测仍在不透明 Medium Blue 的 12 ΔE 内。
  const obs = composite(rgbOf(33), rgbOf(15), alphaOf(33), 'srgb');
  const { base, result } = runRaw([underlay(15), roundPlate(73, { rgb: obs })]);
  assert.equal(base.parts[0].supported, true);
  const part = result.parts[0];
  assert.equal(part.materialRisk.risk, false);
  assert.equal(part.materialRisk.level, 'ambiguous', '未达门槛只能记歧义，不能否决');
  assert.equal(part.supported, true);
  for (const v of part.views) {
    assert.ok(v.materialRisk.blendGainDe >= THRESHOLDS.minGainDe - THRESHOLDS.safetyDe, '前提：混合假设确实更好');
    assert.ok(v.materialRisk.opaqueDe < THRESHOLDS.minOpaqueDe, '前提：不透明解释仍然成立');
  }
  assert.match(part.materialRisk.reason, /不据此否决/);
});

// ─────────────────────────── 4. 缺证据 / 反证 ────────────────────────────

test('23-C.6 缺证据：无 colorViews / 无 cam.dir / 分辨率不足一律弃权，不否决也不补色', () => {
  const parts = [underlay(0), roundPlate(288, { rgb: MIX_BLACK })];

  const bare = runRaw(parts, { grid: { colorViews: [], projectVoxelToView: (x, y) => [x, y] } });
  assert.equal(bare.base.parts[0].color, null, '前提：没有 colorViews 时外部证据本来就没色');
  assert.equal(bare.result.parts[0].materialRisk.assessed, false);
  assert.equal(bare.result.parts[0].materialRisk.risk, false);
  assert.equal(bare.result.parts[0].color, null, '缺证据不得补一个色号');
  assert.equal(bare.result.parts[0].supported, false);
  assert.equal(bare.result.parts[0].transparentAmbiguity, false, '缺证据不得凭空标材质歧义');

  const built = buildGrid({ parts, views: VIEWS });
  const noDir = {
    colorViews: built.grid.colorViews.map((v) => ({ ...v, cam: {} })),
    projectVoxelToView: built.grid.projectVoxelToView,
  };
  const blind = runRaw(parts, { grid: noDir });
  assert.equal(blind.result.parts[0].materialRisk.assessed, false, '没有相机方向就无法证明非共线，只能弃权');
  assert.equal(blind.result.parts[0].materialRisk.risk, false, '方向缺失绝不等于"可以凑一对非共线视角"');
  assert.equal(blind.result.parts[0].color, null);

  const tiny = buildGrid({ parts, views: VIEWS, w: 26, h: 26, margin: 12 });
  const lowRes = runRaw(parts, { grid: tiny.grid });
  assert.equal(lowRes.result.parts[0].materialRisk.assessed, false, '分辨率不足时不得拿 1 个像素报风险');
  assert.equal(lowRes.result.parts[0].materialRisk.risk, false);
});

test('23-C.7 强反证：外部证据的 contradicts 与 color:null 原样保留，本模块不去掩盖也不去补支持', () => {
  // 一台是混色观测（会被本模块单独判成 mixing），另一台是纯黄 ⇒ 外部证据给出强反证。
  const parts = [
    underlay(0),
    roundPlate(288, { rgbByPhoto: { p_front: MIX_BLACK, p_top: rgbOf(14) } }),
  ];
  const { base, result } = runRaw(parts);
  assert.equal(base.parts[0].color, null, '前提：外部证据已判成强反证（无色）');
  assert.ok(base.parts[0].conflict && base.parts[0].conflict.colors.length >= 2, '前提：必须有 conflict 明细');
  const contradicts = base.parts[0].views.filter((v) => v.state === 'contradicts');
  assert.ok(contradicts.length >= 1, '前提：至少一个视角被外部证据标为 contradicts');

  const part = result.parts[0];
  assert.equal(part.color, null, '强反证时不得因为"像透明"就冒出建议色');
  assert.equal(part.supported, false);
  assert.deepEqual(part.conflict, base.parts[0].conflict, '强反证明细必须原样保留');
  assert.deepEqual(
    part.views.map((v) => v.state),
    base.parts[0].views.map((v) => v.state),
    '逐视角 state（含 contradicts）必须原样保留',
  );
  // 混色视角本身仍被独立评估出来了（诊断不因反证而丢失），但它不得把 supported 改成 true。
  const mixView = part.views.find((v) => v.photoId === 'p_front');
  assert.equal(mixView.materialRisk.level, 'mixing');
  assert.equal(part.materialRisk.vetoed, false, '本来就不受支持时只是记录，不改任何字段');
});

test('23-C.8 只否决不升级：弱建议与无色未知一律原样，绝不新增或升级', () => {
  // 单视角（外部证据不可支持）+ 混色观测 ⇒ 本模块仍可说"有风险"，但绝不能升级成支持。
  const parts = [underlay(0), roundPlate(288, { rgb: MIX_BLACK })];
  const single = runRaw(parts, { views: VIEWS.slice(0, 1) });
  assert.equal(single.base.parts[0].supported, false, '前提：单视角不支持');
  const p1 = single.result.parts[0];
  assert.equal(p1.supported, false, '绝不把弱建议升级成支持');
  assert.equal(p1.weak, single.base.parts[0].weak, '不否决就不得改 weak');
  assert.equal(p1.confidence, single.base.parts[0].confidence);
  assert.equal(p1.materialRisk.vetoed, false);
  assert.equal(p1.materialRisk.level, 'ambiguous', '证据不足两台非共线视角时只能记歧义');
  assert.match(p1.materialRisk.reason, /不据此否决/);

  // 共线双视角：同样不得凑成强级。
  const collinear = [
    { photoId: 'p_front', dir: [0, 0.35, 0.94] },
    { photoId: 'p_anti', dir: [0, -0.35, -0.94] },
  ];
  const col = runRaw(parts, { views: collinear });
  assert.equal(col.result.parts[0].materialRisk.risk, false, '共线视角不得凑成混色风险');
  assert.equal(col.result.parts[0].supported, false);

  // 任何输入下，输出都不许出现"外部证据没有的色号"，也不许 supported 从 false 变 true。
  for (const [partsSet, opts] of [[parts, undefined], [mixingScene(), undefined], [parts, { views: VIEWS.slice(0, 1) }]]) {
    const { base, result } = runRaw(partsSet, opts);
    for (let i = 0; i < base.parts.length; i++) {
      assert.equal(result.parts[i].color, base.parts[i].color, '建议色恒不变');
      if (base.parts[i].supported !== true) assert.notEqual(result.parts[i].supported, true, '绝不升级');
    }
  }
});

// ─────────────────────────── 5. 不普遍否决 ────────────────────────────

test('23-C.9 不得普遍拒绝：透明族 × 不透明底色共 231 组里只否决少数，且全部是"不透明解释不成立"的那批', () => {
  let total = 0;
  let baseSupported = 0;
  let vetoed = 0;
  let vetoedWithoutEvidence = 0;
  for (const t of TRANSPARENT_IDS) {
    for (const b of OPAQUE_IDS) {
      const obs = composite(rgbOf(t), rgbOf(b), alphaOf(t), 'srgb');
      const { base, result } = runRaw([underlay(b), roundPlate(b, { rgb: obs })]);
      total++;
      if (base.parts[0].supported) baseSupported++;
      const part = result.parts[0];
      if (!part.materialRisk.vetoed) {
        assert.equal(part.color, base.parts[0].color, '未否决时建议色恒不变');
        continue;
      }
      vetoed++;
      // 每一次否决都必须有逐可复查的量化依据。
      for (const v of part.views) {
        if (v.materialRisk.level !== 'mixing') continue;
        if (!(v.materialRisk.opaqueDe >= THRESHOLDS.minOpaqueDe)) vetoedWithoutEvidence++;
        if (!(v.materialRisk.blendDe <= THRESHOLDS.maxBlendDe)) vetoedWithoutEvidence++;
        if (!(v.materialRisk.blendGainDe >= THRESHOLDS.minGainDe)) vetoedWithoutEvidence++;
      }
    }
  }
  assert.equal(total, TRANSPARENT_IDS.length * OPAQUE_IDS.length);
  assert.ok(vetoed > 0, '真混色必须至少抓到一次（否则是本模块失效，而不是"稳健"）');
  assert.equal(vetoedWithoutEvidence, 0, '任何一次否决都必须同时满足三条量化门槛');
  assert.ok(vetoed < baseSupported / 2,
    `否决面必须明显小于被支持面（external 支持 ${baseSupported}，否决 ${vetoed}），不能变成普遍拒绝`);
});

// ─────────────────────────── 6. 输入不变 / 确定性 ────────────────────────────

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  // 定型数组（mask / colorImg）不能 Object.freeze，也不需要：模块只读它们，测完比对内容即可。
  if (ArrayBuffer.isView(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

test('23-C.10 输入不可变 + 确定性：冻结入参照跑、两次回包逐字节相同', () => {
  const parts = mixingScene();
  const { input } = runRaw(parts);
  const frozen = deepFreeze({
    model: input.model,
    candidate: input.candidate,
    catalog: JSON.parse(JSON.stringify(CATALOG)),
    colorViews: input.grid.colorViews,
  });
  const grid = deepFreeze({
    colorViews: frozen.colorViews,
    projectVoxelToView: input.grid.projectVoxelToView,
  });
  const call = () => estimateRoundMaterialColors({
    model: frozen.model,
    candidate: frozen.candidate,
    catalog: frozen.catalog,
    grid,
  });
  const first = call();
  const second = call();
  assert.deepEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(second)), '同一输入必须给出同一回包');
  assert.equal(first.parts[0].materialRisk.risk, true, '冻输入下判定必须照旧');
  assert.equal(first.parts[0].color, 288);
});

// ─────────────────────────── 7. 穿过 round-search / eval ────────────────────────────

const P = (id, part, color, at, step = 1) => ({ id, part, color, at: [...at], rot: 0, step, status: 'inferred' });

test('23-C.11 穿过 round-search：materialRisk 逐视角保留，否决使候选不可采纳（真物理 + 真 21-B）', () => {
  const physical = (model) => {
    const reasons = [];
    const report = validate(model, CATALOG, { seamAudit: true, motionAudit: true });
    if (!report.ok || report.errors.length) reasons.push('validate-errors');
    if (report.stats?.connectedComponents !== 1) reasons.push('disconnected');
    for (const w of report.warnings) if (STRUCTURAL_CODES.includes(w.code)) reasons.push(w.code);
    return { valid: reasons.length === 0, reasons };
  };

  const baseline = { format: 'brickbuild', parts: [P('base', '4032', 4, [0, 0, 0])] };
  const candModel = { format: 'brickbuild', parts: [P('r0', '4073', 0, [0, 0, 0])] };
  assert.equal(physical(baseline).valid, true, '基线必须真实物理可行');
  assert.equal(physical(candModel).valid, true, '候选必须真实物理可行');

  const { grid } = buildGrid({ parts: [{ ...candModel.parts[0], rgb: MIX_BLACK }], views: VIEWS });
  const candidate = {
    id: 'round-1',
    kind: 'round',
    model: candModel,
    removedIds: ['base'],
    addedIds: ['r0'],
    physical: physical(candModel),
    evidence: { supported: false, score: 0, reason: 'indistinguishable-kind：round', evidence: [] },
  };
  const result = assembleRoundSearch({
    model: baseline,
    catalog: CATALOG,
    grid,
    ordinaryCandidates: [],
    ordinarySelection: null,
    repairCandidates: [candidate],
    repairSelectedId: null,
    scoreRoundEvidence: () => ({
      supported: true, score: 0.8, reason: 'synthetic-A', evidence: ['p_front', 'p_top'],
    }),
    estimateRoundColors: estimateRoundMaterialColors,
  });

  const row = result.candidates[0];
  assert.deepEqual(result.stats.errors, [], '穿过 round-search 不得产生回包缺陷');
  assert.equal(row.evidence.supported, true, '几何证据仍然受支持（本模块只否决颜色/材质）');
  assert.equal(row.eligible, false, '颜色风险否决后候选不得被采纳');
  assert.equal(result.selectedId, null, '唯一圆板候选被否决时必须弃权');
  assert.equal(row.coloredModel, null, '不得生成彩色版本');

  const entry = row.colors.parts[0];
  assert.equal(entry.color, 288, '建议色必须原样穿过（本模块不改色）');
  assert.equal(entry.supported, false);
  assert.equal(entry.transparentAmbiguity, true);
  assert.equal(entry.weak, true);
  assert.match(entry.reason, /材质风险否决/);
  for (const view of entry.views) {
    assert.ok(view.materialRisk && typeof view.materialRisk === 'object', '逐视角 materialRisk 必须穿过 round-search');
    assert.equal(typeof view.materialRisk.risk, 'boolean');
    assert.equal(typeof view.materialRisk.reason, 'string');
    assert.equal(typeof view.state, 'string');
  }

  // 穿过 eval 的落盘口径：既不夹带模型/网格，也不丢 materialRisk（含件级 stats）。
  const own = estimateRoundMaterialColors({
    model: { parts: [P('r0', '4073', 0, [0, 0, 0])] },
    candidate: {
      id: 'c', kind: 'round',
      model: { parts: [P('r0', '4073', 0, [0, 0, 0])] },
      removedIds: ['base'], addedIds: ['r0'],
      physical: { valid: true, reasons: [] },
    },
    catalog: CATALOG,
    grid: buildGrid({ parts: [{ ...P('r0', '4073', 0, [0, 0, 0]), rgb: MIX_BLACK }], views: VIEWS }).grid,
  });
  assert.equal(own.stats.vetoedParts, 1, '前提：直接调用同样否决');
  const stripped = stripHeavy(own);
  assert.doesNotThrow(() => assertNoHeavy(stripped, 'phase23-C'), 'eval 的重字段闸门必须放行');
  assert.ok(stripped.parts[0].views[0].materialRisk, 'stripHeavy 不得丢掉逐视角 materialRisk');
  assert.equal(stripped.parts[0].views[0].materialRisk.risk, true);
  assert.equal(stripped.stats.vetoedParts, 1, 'stats 也必须能随回包落盘（可复查）');
  // eval 的 sanitizeColors 口径（本文件按同样规则自查）。
  assert.ok(Object.hasOwn(COLOR_TABLE, String(entry.color)), '建议色必须是真实目录色号');
  assert.ok(entry.confidence >= 0 && entry.confidence <= 1);
  if (entry.supported === true) assert.notEqual(entry.color, null);
  assert.ok(Array.isArray(entry.evidence));
});
