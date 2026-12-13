/**
 * Phase 24-C 测试：`tools/round-material-review.mjs`（圆板混色风险复核；只诊评 + 只降级）。
 *
 * ── 夹具是什么（以及它**不是**什么）────────────────────────────────────────────
 *  · **真实目录**：零件几何来自 `catalog/parts*.json`（`4073` / `4032` / `3023` / `3005`），
 *    颜色与 alpha 来自 `catalog/colors.json`（真实色号、真实 hex、真实 alpha），没有自造色值。
 *  · **真实两份模型**：`model` 是替换前的原模型（不含圆板），`candidate.model` 是替换后的
 *    完整候选（含圆板）——这正是线上调用的形状，也是 `candidate.model.parts` 作为几何来源的合同。
 *  · **真实投影**：每台机位一支正交相机（`u` 向右、`v` 向上、沿 `cam.dir` 观察），
 *    `projectVoxelToView` 与相机共用同一份基与同一份尺度；掩膜/像素由 `partBoxes` 的
 *    **逐像素射线-盒**深度缓冲生成（不是画家算法，也不是盒心深度）。
 *  · **观测是正演出来的**：圆板像素是夹具写下的观测色；混色场景的观测色是
 *    `α·T + (1−α)·B`（`B` 可以再乘一个照明增益）——渲染器"透明度混合 × 照明"的正演结果，
 *    不是被测模块内部算出来的东西。
 *  · **照片实测底色**：托底件在照片里的像素色就是夹具写下的、**带照明**的颜色（不是目录反照率），
 *    这正是被测模块要取样比对的那批像素。
 *  · **不是实拍**：本文件不证明真实照片的曝光、阴影分布或抗锯齿，只证明
 *    「可见 RGB + 二值 mask + 几何托底件 → 混色假设 vs 不透明假设 → 是否进一步否决」这条链
 *    以及它的边界（不适用、单视角、遮挡、近色、跨机位不一致、强反证、零降级）。
 *
 * ── 覆盖的场景 ────────────────────────────────────────────────────────────────
 * 1  明显混色 + 照片可见底色（23-C 已否决 → 24-C 不再二次折扣，只记录风险）
 * 2  带阴影的混色（23-C 因"没有照明假设"漏判 → 24-C 用照片实测底色进一步否决）
 * 3  阴影里的**不透明**件（对称照明假设 → 仍按不透明解释，零降级）
 * 4  底色完全不可见（1×1 托底件被 1×1 圆板盖住）→ `mixture.applicable = false`
 * 5  底色被其它件挡住（射线遮挡）→ 不适用，不否决
 * 6  只有一张照片有混色风险 → 只记歧义，不否决
 * 7  相近不透明色（Trans Clear 叠 White ≈ White；纯不透明件）→ 不否决
 * 8  相近色多解（两个透明族几乎同样好）→ 记录 `tintAlternatives`，不归属、不否决
 * 9  跨机位不一致（两台非共线视角各自换一个透明族）→ 仍判混色风险，但显式标出不一致
 * 10 强反证 / 无建议色（21-B 的 `color:null` + `conflict`）→ 不新增支持、不改色
 * 11 零降级（普通不透明件）：`stats` 全零，调色板阴性对照 < 0
 * 12 确定性 / 不改输入 / 不改 23-C 的任何原字段
 * 13 诊断字段完整可解释（不适用 / 适用两条路径都给出理由与来源）
 * 14 真实合同（`model` 不含圆板、`candidate.model` 才含；被替换的旧方板不得当托底/遮挡）
 * 15 合同缺陷（物理有效候选里新增件缺失/重复 → 显式抛错；物理不合格 → 记录 errors 且标不可用）
 * 16 `views[].mixture.reason` 恒为非空稳定码，并直接用 24-E 的 `assertGuardedMixtures` 跑正反例
 *
 * ── 真实合同夹具（24-C 线上 680/680 `plate-not-in-model` 的回归夹具）────────────────
 * `model.parts` 是**替换前**的原模型（托底件 + 被替换的旧方板，不含 `4073`）；
 * `candidate.model.parts` 是**替换后**的完整候选（托底件 + 新增 `4073`）；
 * `removedIds` 是旧方板、`addedIds` 是新增圆板。任何把 `model.parts` 当新增件几何来源的回归，
 * 都会在这里立刻表现为 `plate-not-in-model` / 可见环被旧方板遮住。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { PLATE, mergeCatalogParts } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { estimateRoundColors } from '../tools/round-colors.mjs';
import { estimateRoundMaterialColors } from '../tools/round-material.mjs';
import {
  reviewRoundMaterial, THRESHOLDS, STATS_SCHEMA, MIXTURE_SCHEMA, MIXTURE_REASONS,
} from '../tools/round-material-review.mjs';
import { assertGuardedMixtures } from '../tools/eval-active-round.mjs';

// ─────────────────────────── 目录 ────────────────────────────

const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts,
    JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};
const COLOR_TABLE = CATALOG.colors;

const hexRgb = (hex) => {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const rgbOf = (id) => hexRgb(COLOR_TABLE[id].hex);
const alphaOf = (id) => Number(COLOR_TABLE[id].alpha);

const srgbToLinear = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const linearToByte = (l) => 255 * Math.max(0, Math.min(1, l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055));

/**
 * 夹具正演：`α·T + (1−α)·B`。`space='srgb'` 直接在 γ 编码值上插值，`'linear'` 先转线性光——
 * 两种都是真实渲染器可能采用的合成方式；被测模块不假设其中任何一种（两种都算、取更优）。
 */
function composite(tRgb, bRgb, alpha, space = 'srgb') {
  if (space === 'linear') {
    return [0, 1, 2].map((i) => linearToByte(alpha * srgbToLinear(tRgb[i]) + (1 - alpha) * srgbToLinear(bRgb[i])));
  }
  return [0, 1, 2].map((i) => Math.round(alpha * tRgb[i] + (1 - alpha) * bRgb[i]));
}
/** 线性光域乘性照明（阴影/曝光）。 */
const shadeRgb = (rgb, k) => rgb.map((c) => linearToByte(k * srgbToLinear(c)));

// ─────────────────────────── 合成网格 ────────────────────────────

const norm3 = (v) => { const n = Math.hypot(v[0], v[1], v[2]); return v.map((c) => c / n); };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** 射线 vs 轴对齐盒（slab 法）：返回 {tmin,tmax}；未命中 null。 */
function rayBox(origin, dir, box) {
  let tmin = -Infinity;
  let tmax = Infinity;
  const lo = [box.x0, box.y0, box.z0];
  const hi = [box.x1, box.y1, box.z1];
  for (let i = 0; i < 3; i++) {
    const o = origin[i];
    const d = dir[i];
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
  return tmax < 0 ? null : { tmin, tmax };
}

/**
 * 合成网格：每件有 `rgb`（或逐机位的 `rgbByPhoto[photoId]`）= 该件在这张照片里的**观测色**；
 * 像素归属由逐像素射线-盒深度决定（`cam.dir` 是"物体→相机"，视线看到的是**最后**进入的盒）。
 */
function buildGrid({ parts, views, w = 120, h = 120, margin = 8 }) {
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
        let bestT = -Infinity;
        let best = -1;
        for (let i = 0; i < boxesByPart.length; i++) {
          for (const box of boxesByPart[i]) {
            const hit = rayBox(origin, dir, box);
            if (!hit || hit.tmax <= bestT) continue;
            bestT = hit.tmax;
            best = i;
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
      return [cx + scale * (x * uu[0] + y * uu[1] + z * uu[2]), cy - scale * (x * vv[0] + y * vv[1] + z * vv[2])];
    },
  };
  return grid;
}

// ─────────────────────────── 场景构件 ────────────────────────────

/** 两台真实注册的非共线机位（|dot| ≈ 0.653）。 */
const VIEWS = [
  { photoId: 'p_front', dir: [0, 0.35, 0.94] },
  { photoId: 'p_top', dir: [0.45, 0.8, 0.4] },
];

/** 托底件：真实 1×2 板（`3023`）或 2×2 板（`4032`），占住 y[0..1) 片。 */
const underlay = (part, color, extra = {}) => ({
  id: 'base', part, color, at: [0, 0, 0], rot: 0, step: 1, rgb: rgbOf(color), ...extra,
});
/** 新增件：真实 1×1 圆板（`4073`），叠在托底件上（y[1..2) 片）。 */
const roundPlate = (color, extra = {}) => ({
  id: 'r0', part: '4073', color, at: [0, 1, 0], rot: 0, step: 1, rgb: rgbOf(color), ...extra,
});

const deepFreeze = (value, seen = new Set()) => {
  if (!value || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value) || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
};

/** 一张可复查的输入指纹（typed array 逐字节求和；普通对象用 JSON）。 */
function fingerprint(input) {
  const sum = (arr) => {
    if (!arr) return 0;
    let s = 0;
    for (let i = 0; i < arr.length; i++) s = (s + arr[i] * ((i % 97) + 1)) % 1e12;
    return s;
  };
  return JSON.stringify({
    model: input.model,
    candidate: input.candidate,
    views: input.grid.colorViews.map((v) => ({
      photoId: v.photoId, dir: v.cam.dir, w: v.w, h: v.h, mask: sum(v.mask), color: sum(v.colorImg),
    })),
  });
}

/**
 * 真实合同夹具（与线上联测一致，也是 24-C 那次 680/680 `plate-not-in-model` 的回归夹具）：
 *  · `parts` 是**替换后的候选模型** `candidate.model.parts`：托底件 + 新增 1×1 圆板；
 *  · `model.parts` 是**替换前的原模型**：托底件 + 被替换掉的旧方板（默认在圆板同一格、同一层），
 *    它**不含**任何 `4073`；
 *  · `candidate.removedIds` = 旧方板 id，`candidate.addedIds` = 新增圆板 id。
 * 旧方板只在 `model` 里、且默认覆盖整个托底件顶面（含圆板外的可见环）——如果被测模块错把
 * `model.parts` 当几何来源，它既找不到圆板、又会把可见环全判成遮挡，这个夹具会立刻失败。
 *
 * 跑完整链条：21-B（`estimateRoundColors`）→ 23-C（`estimateRoundMaterialColors`）→ 24-C。
 * `freeze: true` 时冻结全部非 typed-array 入参，任何写入都会在严格模式抛错。
 */
function makeInput(parts, { views = VIEWS, removedParts = null } = {}) {
  const postParts = parts; // 替换后的完整候选
  const roundParts = postParts.filter((p) => p && p.part === '4073');
  const removed = removedParts || roundParts.map((p) => ({
    id: `sq_${p.id}`,
    part: '3024',
    color: 4,
    at: p.at.slice(),
    rot: 0,
    step: 1,
    rgb: rgbOf(4),
  }));
  const roundIds = new Set(roundParts.map((p) => p.id));
  const preParts = [...postParts.filter((p) => !roundIds.has(p.id)), ...removed];
  const grid = buildGrid({ parts: postParts, views });
  const candidate = {
    id: 'cand-1',
    kind: 'round',
    model: { parts: postParts },
    removedIds: removed.map((p) => p.id),
    addedIds: roundParts.map((p) => p.id),
    physical: { valid: true, reasons: [] },
  };
  return {
    input: { model: { parts: preParts }, catalog: CATALOG, grid, candidate },
    preParts,
    postParts,
    removed,
  };
}

function run(parts, { views = VIEWS, freeze = false, ...rest } = {}) {
  const built = makeInput(parts, { views, ...rest });
  const { input } = built;
  const before = freeze ? null : fingerprint(input);
  if (freeze) {
    deepFreeze(input.model);
    deepFreeze(input.candidate);
    for (const view of input.grid.colorViews) deepFreeze(view);
  }
  const base = estimateRoundColors(input);
  const mat = estimateRoundMaterialColors(input);
  const rev = reviewRoundMaterial(input);
  if (!freeze) assert.equal(fingerprint(input), before, '24-C 必须不修改任何入参');
  return { ...built, base, mat, rev };
}

const revPart = (parts, opts) => run(parts, opts).rev.parts[0];

// ─────────────────────────── 通用断言 ────────────────────────────

function assertEveryViewHasMixture(result) {
  for (const part of result.parts) {
    assert.ok(Array.isArray(part.views), `${String(part.id)} 必须有 views 数组`);
    for (const view of part.views) {
      const m = view.mixture;
      assert.ok(m && typeof m === 'object', `${String(part.id)}/${String(view.photoId)} 必须追加 mixture 对象`);
      assert.equal(m.schema, MIXTURE_SCHEMA);
      assert.equal(typeof m.applicable, 'boolean', 'mixture.applicable 必须是布尔值');
      assert.equal(typeof m.risk, 'boolean', 'mixture.risk 必须是布尔值');
      // 24-E / F 的硬契约：每个视角的 mixture.reason 必须是**非空字符串**，且不能是
      // 'plate-not-in-model'（那说明诊断没看到这颗新增圆板，是错误而不是"不适用"）。
      assert.ok(typeof m.reason === 'string' && m.reason.trim().length > 0,
        'mixture.reason 必须是非空字符串（适用与否都一样）');
      assert.notEqual(m.reason, 'plate-not-in-model');
      assert.ok(['none', 'ambiguous', 'mixing'].includes(m.level), `mixture.level 非法：${m.level}`);
      if (m.applicable === true) {
        assert.ok(Object.values(MIXTURE_REASONS).includes(m.reason),
          `适用时的 reason 必须是稳定判定码，实得 ${m.reason}`);
        assert.equal(typeof m.note, 'string', '适用时必须保留人可读的 note');
      }
      if (m.applicable === true) {
        assert.ok(m.underlay && m.underlay.available === true, '适用时必须有可用的底色证据');
        assert.ok(Array.isArray(m.underlay.candidates) && m.underlay.candidates.length >= 1, '底色必须给候选集，不能伪装唯一真值');
        assert.ok(m.opaque && m.blend, '适用时必须同时给出不透明解释与混色解释');
        assert.equal(typeof m.blend.tint.color, 'number');
      }
      assert.equal(typeof view.state, 'string', '外部证据的 state 不得被本模块改写');
    }
    assert.ok(part.mixture && typeof part.mixture === 'object', '件级必须有 mixture');
    assert.equal(typeof part.mixture.reason, 'string');
    assert.equal(part.material, 'unconfirmed', '材质恒为 unconfirmed（本模块永不声称透光性）');
  }
}

/** 23-C / 21-B 的原字段必须逐字节保留（`supported` 之外一律不动）。 */
function assertOriginalFieldsPreserved(revPartValue, basePartValue) {
  assert.equal(revPartValue.id, basePartValue.id);
  assert.equal(revPartValue.color, basePartValue.color, '建议色号恒不变');
  assert.deepEqual(revPartValue.evidence, basePartValue.evidence, '证据 ID 恒不变');
  assert.deepEqual(revPartValue.conflict, basePartValue.conflict, '强反证恒不变');
  assert.deepEqual(revPartValue.materialRisk, basePartValue.materialRisk, '23-C 的 materialRisk 恒不变');
  assert.equal(revPartValue.views.length, basePartValue.views.length);
  for (let i = 0; i < revPartValue.views.length; i++) {
    const a = revPartValue.views[i];
    const b = basePartValue.views[i];
    for (const key of ['photoId', 'state', 'pixels', 'lab', 'color', 'd1', 'gap', 'nearLab', 'matcher', 'exposureDl']) {
      assert.deepEqual(a[key], b[key], `views[${i}].${key} 不得被 24-C 改写`);
    }
    assert.deepEqual(a.materialRisk, b.materialRisk, 'views[].materialRisk 恒不变');
  }
  if (revPartValue.supported === false && basePartValue.supported === true) {
    assert.equal(revPartValue.weak, true, '降级时 weak 必须为 true');
    assert.ok(Number(revPartValue.confidence) <= Number(basePartValue.confidence), '降级只允许压低置信度');
  }
}

// ─────────────────────────── 1. 明显混色 + 可见底色 ────────────────────────────

const MIX_BLACK = composite(rgbOf(34), rgbOf(0), alphaOf(34), 'linear'); // Trans Green 叠 Black
const MIX_DARKGREEN = composite(rgbOf(34), rgbOf(288), alphaOf(34), 'linear'); // Trans Green 叠 Dark Green

const mixingScene = () => [
  underlay('4032', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(288) } }),
  roundPlate(288, { rgbByPhoto: { p_front: MIX_BLACK, p_top: MIX_DARKGREEN } }),
];

test('24-C.1 明显混色 + 照片可见底色：两个非共线视角都判风险；23-C 已否决时不再二次折扣', () => {
  const { base, mat, rev } = run(mixingScene());
  assertEveryViewHasMixture(rev);

  // 前提：21-B 支持 288，23-C 已经否决了它（本模块不得把它"恢复"或再压一次）。
  assert.equal(base.parts[0].supported, true, `前提：21-B 必须支持；实得 ${base.parts[0].reason}`);
  assert.equal(mat.parts[0].supported, false, '前提：23-C 应已否决');
  const part = rev.parts[0];
  assertOriginalFieldsPreserved(part, mat.parts[0]);
  assert.equal(part.supported, false);
  assert.equal(part.mixture.risk, true, `24-C 必须独立判出混色风险；实得 ${part.mixture.reason}`);
  assert.equal(part.mixture.level, 'mixing');
  assert.equal(part.mixture.vetoed, false, '已经被 23-C 撤销的件不再二次折扣');
  assert.equal(part.mixture.tint.color, 34, '透明族必须是观测真正用到的 Trans Green');
  assert.deepEqual(part.mixture.photoIds.sort(), ['p_front', 'p_top']);
  assert.ok(part.mixture.maxAbsDot <= THRESHOLDS.nonCollinearDot);
  assert.equal(rev.stats.furtherVetoedParts, 0);
  assert.equal(rev.stats.alreadyUnsupportedRiskParts, 1);
  assert.equal(rev.stats.riskViews, 2);
  assert.deepEqual(rev.stats.errors, []);

  // 逐视角底色来自"照片里实际可见的托底件"，不是把目录色当真值：候选集带不确定性字段。
  for (const view of part.views) {
    const m = view.mixture;
    assert.equal(m.applicable, true);
    assert.equal(m.underlay.source, 'photo-visible-support-part');
    assert.ok(m.underlay.samples >= THRESHOLDS.minUnderlayPixels);
    assert.ok(typeof m.underlay.uncertaintyDe === 'number');
    assert.ok(m.underlay.candidates.some((c) => c.kind === 'observed'), '必须包含照片实测底色候选');
    assert.ok(Number.isFinite(m.opaque.de) && Number.isFinite(m.blend.de));
    assert.ok(m.opaque.de >= THRESHOLDS.minOpaqueDe);
    assert.ok(m.blend.de <= THRESHOLDS.maxBlendDe);
  }
});

// ─────────────────────────── 2. 阴影里的混色（24-C 独有的进一步否决）────────────────────────────

test('24-C.2 带阴影的混色：23-C 因无照明假设漏判，24-C 以照片实测底色进一步否决', () => {
  // 托底件在照片里被压暗到 0.7（阴影），圆板观测 = Trans Dark Blue 叠在它上面的混合。
  const scene = [
    underlay('4032', 5, { rgbByPhoto: { p_front: shadeRgb(rgbOf(5), 0.7), p_top: shadeRgb(rgbOf(5), 0.7) } }),
    roundPlate(33, { rgbByPhoto: { p_front: [131, 38, 147], p_top: [131, 38, 147] } }),
  ];
  const { base, mat, rev } = run(scene);
  assert.equal(base.parts[0].supported, true, `前提：21-B 必须支持；实得 ${base.parts[0].reason}`);
  assert.equal(mat.parts[0].supported, true, '前提：23-C 在没有照明假设时不应否决');
  assert.notEqual(mat.parts[0].materialRisk.level, 'mixing', '前提：23-C 的混色解释拟合不足');

  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  assert.equal(part.mixture.risk, true, `必须判出风险；实得 ${part.mixture.reason}`);
  assert.equal(part.mixture.vetoed, true, '两台非共线支持视角 + 充分混色风险 ⇒ 进一步否决');
  assert.equal(part.supported, false);
  assert.equal(part.transparentAmbiguity, true);
  assert.equal(part.weak, true);
  assert.equal(part.color, 26, '建议色（哪怕是错的）原样保留，只撤支持');
  assertOriginalFieldsPreserved(part, mat.parts[0]);
  assert.equal(rev.stats.furtherVetoedParts, 1);
  assert.equal(rev.stats.downgraded.length, 1);
  assert.equal(rev.stats.downgraded[0].tint.color, 33);
  // 底色候选必须同时包含"照片实测"和"目录反照率"两种假设，并给出各自的 ΔE。
  for (const view of part.views) {
    const cands = view.mixture.underlay.candidates;
    assert.ok(cands.some((c) => c.kind === 'observed'));
    assert.ok(cands.some((c) => c.kind === 'albedo'));
  }
});

// ─────────────────────────── 3. 阴影里的不透明件（零降级）────────────────────────────

test('24-C.3 阴影里的不透明件：照明假设对两种解释对称，不得误判成混色', () => {
  const scene = [
    underlay('4032', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
    roundPlate(288, { rgbByPhoto: { p_front: shadeRgb(rgbOf(288), 0.75), p_top: shadeRgb(rgbOf(288), 0.75) } }),
  ];
  const { base, rev } = run(scene);
  assert.equal(base.parts[0].supported, true, '前提：21-B 支持 Dark Green');
  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  assert.equal(part.mixture.risk, false, `阴影不透明件不得被判混色；实得 ${part.mixture.reason}`);
  assert.equal(part.mixture.level, 'none');
  assert.equal(part.supported, true, '零降级是正常结果');
  assert.equal(part.color, 288);
  for (const view of part.views) assert.ok(view.mixture.opaque.de < THRESHOLDS.minOpaqueDe, '不透明解释成立时 dOpaque 必须小');
  assert.equal(rev.stats.furtherVetoedParts, 0);
});

// ─────────────────────────── 4. 无可见底色 ────────────────────────────

test('24-C.4 底色完全不可见（1×1 托底件被圆板盖住）：mixture 不适用，不否决', () => {
  const scene = [
    underlay('3024', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
    roundPlate(288, { rgbByPhoto: { p_front: MIX_BLACK, p_top: MIX_DARKGREEN } }),
  ];
  const { base, mat, rev } = run(scene);
  assert.equal(base.parts[0].supported, true, '前提：21-B 支持');
  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  // 23-C 自己的否决是既成事实，本模块**只允许弱化**、不允许恢复；这里要断言的是
  // "24-C 不因为看不清底色就再补一刀"，而不是把 23-C 的结论翻回来。
  assert.equal(part.supported, mat.parts[0].supported, '不适用时不得改变任何支持状态');
  assert.equal(part.mixture.vetoed, false, '看不到底色就不能把"某种混色"当证据去撤支持');
  for (const view of part.views) {
    assert.equal(view.mixture.applicable, false);
    assert.match(view.mixture.reason, /underlay-not-visible/);
    assert.equal(view.mixture.risk, false);
    assert.equal(view.mixture.underlay.available, false, '不适用时也要给出底色不可用的诊断对象');
    assert.equal(view.mixture.underlay.samples, 0);
  }
  assert.equal(part.mixture.level, 'none');
  assert.equal(rev.stats.furtherVetoedParts, 0);
});

// ─────────────────────────── 5. 底色被遮挡 ────────────────────────────

test('24-C.5 底色被其它件挡住（射线遮挡）：不适用，不否决', () => {
  // 托底件是 1×2 板（x[0,2)），圆板盖住 x[0,1)；剩下唯一可见的一条 x[1,2) 被一块 1×1 砖挡住。
  const scene = [
    underlay('3023', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
    roundPlate(288, { rgbByPhoto: { p_front: MIX_BLACK, p_top: MIX_DARKGREEN } }),
    { id: 'w1', part: '3005', color: 1, at: [1, 1, 0], rot: 0, step: 1, rgb: rgbOf(1) },
  ];
  const { base, mat, rev } = run(scene);
  assert.equal(base.parts[0].supported, true, '前提：圆板自己仍可见、21-B 支持');
  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  for (const view of part.views) {
    assert.equal(view.mixture.applicable, false);
    assert.match(view.mixture.reason, /underlay-occluded/);
    assert.ok(view.mixture.underlay.occluded > 0, '必须报告被遮挡的取样点数');
  }
  assert.equal(part.supported, mat.parts[0].supported, '遮挡检查失败时不得改变支持状态');
  assert.equal(part.mixture.vetoed, false);
  assert.equal(rev.stats.furtherVetoedParts, 0);
});

// ─────────────────────────── 6. 单张照片 ────────────────────────────

test('24-C.6 只有一张照片有混色风险：只记歧义，不否决（不能一刀切）', () => {
  const scene = [
    underlay('4032', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(288) } }),
    // p_front 是混色；p_top 在照片里就是一颗不透明 Dark Green。
    roundPlate(288, { rgbByPhoto: { p_front: MIX_BLACK, p_top: rgbOf(288) } }),
  ];
  const { base, mat, rev } = run(scene);
  assert.equal(base.parts[0].supported, true, '前提：21-B 支持 288');
  assert.equal(mat.parts[0].supported, true, '前提：23-C 也不否决（只有一台机位有混色风险）');
  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  const front = part.views.find((v) => v.photoId === 'p_front');
  const top = part.views.find((v) => v.photoId === 'p_top');
  assert.equal(front.mixture.risk, true, '单张照片上的混色风险必须被记录');
  assert.equal(top.mixture.risk, false, '不透明视角不得制造混色票');
  assert.equal(part.mixture.risk, false, '只有一张照片不能构成否决');
  assert.equal(part.mixture.level, 'ambiguous');
  assert.equal(part.supported, true, 'supported 必须保持不变');
});

// ─────────────────────────── 7. 相近不透明色保留 ────────────────────────────

test('24-C.7 相近不透明色保留：Trans Clear 叠 White ≈ White、以及纯不透明件都不否决', () => {
  const nearMix = [
    underlay('4032', 15, { rgbByPhoto: { p_front: rgbOf(15), p_top: rgbOf(15) } }),
    roundPlate(15, { rgbByPhoto: { p_front: rgbOf(15), p_top: rgbOf(15) } }),
  ];
  const a = run(nearMix);
  assert.equal(a.base.parts[0].supported, true, '前提：21-B 支持 White');
  const pa = a.rev.parts[0];
  assertEveryViewHasMixture(a.rev);
  assert.equal(pa.supported, true);
  assert.equal(pa.color, 15);
  for (const view of pa.views) {
    assert.equal(view.mixture.risk, false);
    assert.ok(view.mixture.opaque.de <= THRESHOLDS.minOpaqueDe, '近色时 dOpaque 必须小，不产生增益');
  }

  const plain = [
    underlay('4032', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
    roundPlate(4, { rgbByPhoto: { p_front: rgbOf(4), p_top: rgbOf(4) } }),
  ];
  const b = run(plain);
  assert.equal(b.base.parts[0].supported, true);
  const pb = b.rev.parts[0];
  assert.equal(pb.supported, true);
  assert.equal(pb.color, 4);
  assert.equal(pb.mixture.risk, false);
  assert.equal(b.rev.stats.furtherVetoedParts, 0);
});

// ─────────────────────────── 8. 相近色多解 ────────────────────────────

test('24-C.8 相近色多解：两个透明族几乎同样好时记录 tintAlternatives，不归属某一透明色', () => {
  // 观测是两个"不同透明族 × 同一可见底色"预测的中点（真实色号、真实 alpha 正演出来的），
  // 因此两个透明族到观测的距离几乎相等。
  const mid = [181, 87, 16];
  const scene = [
    underlay('4032', 4, { rgbByPhoto: { p_front: rgbOf(4), p_top: rgbOf(4) } }),
    roundPlate(4, { rgbByPhoto: { p_front: mid, p_top: mid } }),
  ];
  const { mat, rev } = run(scene);
  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  for (const view of part.views) {
    assert.equal(view.mixture.applicable, true);
    assert.equal(view.mixture.tintAmbiguous, true, '两个透明族接近时必须标出多解');
    assert.ok(view.mixture.tintAlternatives.length >= 1);
    for (const alt of view.mixture.tintAlternatives) {
      assert.ok(alt.color !== view.mixture.blend.tint.color, '多解必须给出**不同**的透明族');
      assert.ok(alt.de <= view.mixture.blend.de + THRESHOLDS.tintAmbiguityDe + 1e-6);
    }
  }
  assert.equal(part.mixture.risk, false, '相近色多解不得单独构成风险票');
  assert.equal(part.mixture.vetoed, false);
  assert.equal(part.supported, mat.parts[0].supported, '近色多解不得改变支持状态');
  assert.equal(rev.stats.furtherVetoedParts, 0);
});

// ─────────────────────────── 9. 跨机位不一致 ────────────────────────────

test('24-C.9 跨机位不一致：两台非共线视角各自指向不同透明族，仍判混色风险并显式标出不一致', () => {
  const scene = [
    underlay('4032', 212, {
      rgb: shadeRgb(rgbOf(212), 0.55),
      rgbByPhoto: { p_front: shadeRgb(rgbOf(212), 0.55), p_top: shadeRgb(rgbOf(18), 0.85) },
    }),
    roundPlate(46, { rgbByPhoto: { p_front: [182, 177, 118], p_top: [243, 220, 180] } }),
  ];
  const { base, mat, rev } = run(scene);
  assert.equal(base.parts[0].supported, true, `前提：21-B 支持 Tan；实得 ${base.parts[0].reason}`);
  assert.equal(mat.parts[0].supported, true, '前提：23-C 不否决（它要求两台机位同一透明族）');
  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  assert.equal(part.mixture.risk, true);
  assert.equal(part.mixture.crossView.inconsistent, true, '两台机位的透明族归属不同必须被标出');
  assert.ok(part.mixture.crossView.tints.length >= 2);
  assert.match(part.mixture.reason, /跨机位归属不一致/);
  assert.equal(part.color, 19, '建议色不变');
  assert.equal(part.supported, false, '两台非共线可靠视角都有充分混色风险 ⇒ 仍只撤支持');
  assertOriginalFieldsPreserved(part, mat.parts[0]);
  assert.equal(rev.stats.crossViewInconsistentParts, 1);
});

// ─────────────────────────── 10. 强反证 / 无建议色 ────────────────────────────

test('24-C.10 强反证 + 无建议色：不新增支持、不补色、不改任何原字段', () => {
  const scene = [
    underlay('4032', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
    roundPlate(4, { rgbByPhoto: { p_front: rgbOf(4), p_top: rgbOf(1) } }),
  ];
  const { base, mat, rev } = run(scene);
  assert.equal(base.parts[0].color, null, '前提：21-B 判不出色');
  assert.equal(base.parts[0].supported, false, '前提：21-B 不支持');
  assert.ok(base.parts[0].conflict != null, '前提：存在强反证');
  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  assert.equal(part.color, null, 'color 必须保持 null（绝不因为"看起来像透明"补一个色）');
  assert.equal(part.supported, false);
  assert.equal(part.conflict !== null, true);
  assertOriginalFieldsPreserved(part, mat.parts[0]);
  assert.equal(rev.stats.furtherVetoedParts, 0);
});

// ─────────────────────────── 11. 零降级与阈值自检 ────────────────────────────

test('24-C.11 零降级是正常结果：stats 自检、调色板阴性对照与阈值都不为凑收益调整', () => {
  const { rev } = run(mixingScene());
  assert.equal(rev.stats.schema, STATS_SCHEMA);
  assert.equal(rev.stats.baseSchema, 'brickkit-phase23-round-material/1', '必须明确基线是 23-C 的回包');
  assert.ok(rev.stats.palette.paletteContrastDe < 0, '调色板阴性对照必须 < 0（没有任何不透明色号能被混色假设解释得更好）');
  assert.ok(rev.stats.palette.gainFloorDe >= THRESHOLDS.minGainDe, '实际增益门槛不得低于 10 ΔE');
  assert.deepEqual(rev.stats.thresholds.lighting, THRESHOLDS.lighting, '照明假设集合必须原样公开、可复查');
  assert.equal(rev.stats.thresholds.minOpaqueDe, THRESHOLDS.minOpaqueDe);
  assert.equal(rev.stats.thresholds.maxBlendDe, THRESHOLDS.maxBlendDe);

  // 解开一个必然零降级的场景：23-C 已否决的件被 24-C 判风险，但不产生第二次编辑。
  const plain = run([
    underlay('4032', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
    roundPlate(4, { rgbByPhoto: { p_front: rgbOf(4), p_top: rgbOf(4) } }),
  ]);
  assert.equal(plain.rev.stats.furtherVetoedParts, 0);
  assert.equal(plain.rev.stats.riskParts, 0);
  assert.equal(plain.rev.stats.crossViewInconsistentParts, 0);
  assert.deepEqual(plain.rev.stats.downgraded, []);
  assert.deepEqual(plain.rev.stats.errors, []);
});

// ─────────────────────────── 12. 确定性 / 不改输入 ────────────────────────────

test('24-C.12 确定性且不改输入：冻结入参可跑通，两次结果完全一致', () => {
  const scene = [
    underlay('4032', 5, { rgbByPhoto: { p_front: shadeRgb(rgbOf(5), 0.7), p_top: shadeRgb(rgbOf(5), 0.7) } }),
    roundPlate(33, { rgbByPhoto: { p_front: [131, 38, 147], p_top: [131, 38, 147] } }),
  ];
  const first = run(scene, { freeze: true });
  const second = run(scene, { freeze: true });
  assert.deepEqual(second.rev, first.rev, '两次调用必须完全一致（无随机、无全局状态）');
  assert.deepEqual(second.base.parts, first.base.parts);

  // 冻结的入参（model / candidate / colorViews）没有被写入——deepFreeze 下任何写入都会抛 TypeError。
  assert.equal(first.rev.parts[0].mixture.vetoed, true, '场景本身必须真的触发"进一步否决"');
  // `catalog` 是共享只读目录：逐件色号仍是目录里真实存在的色号或 null。
  for (const p of first.rev.parts) {
    if (p.color !== null) assert.ok(COLOR_TABLE[String(p.color)], `建议色 ${p.color} 必须是真实目录色号`);
  }
});

// ─────────────────────────── 13. 本色号的原字段集合不扩张为假证据 ────────────────────────────

test('24-C.13 诊断字段完整可解释：不适用 / 适用两条路径都给出理由与来源', () => {
  const invisible = revPart([
    underlay('3024', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
    roundPlate(288, { rgbByPhoto: { p_front: MIX_BLACK, p_top: MIX_DARKGREEN } }),
  ]);
  for (const view of invisible.views) {
    assert.equal(view.mixture.applicable, false);
    assert.equal(typeof view.mixture.reason, 'string');
    assert.equal(view.mixture.underlay.available, false, '不适用时不得伪造底色证据（只说明为什么不可用）');
    assert.equal(view.mixture.opaque, null);
    assert.equal(view.mixture.blend, null);
  }

  const visible = revPart(mixingScene());
  for (const view of visible.views) {
    const m = view.mixture;
    assert.equal(m.applicable, true);
    assert.equal(m.reason, MIXTURE_REASONS.MIXED, '充分混色风险的视角必须给出 mixed 判定码');
    assert.equal(typeof m.note, 'string', '适用时必须给出人可读的解释');
    assert.equal(typeof m.blend.underlay.kind, 'string');
    assert.ok(['srgb', 'linear'].includes(m.blend.space));
    assert.ok(THRESHOLDS.lighting.includes(m.blend.lighting));
    assert.equal(typeof m.gainDe, 'number');
    assert.equal(typeof m.vetoEligible, 'boolean');
    // 触发否决的视角必须同时满足三条：不透明解释不成立、混色拟合足够好、增益够大。
    if (m.risk) {
      assert.ok(m.opaque.de >= THRESHOLDS.minOpaqueDe);
      assert.ok(m.blend.de <= THRESHOLDS.maxBlendDe);
      assert.ok(m.gainDe >= THRESHOLDS.minGainDe);
    }
  }
});

// ─────────────────────────── 14. 真实合同：原模型不含圆板 ────────────────────────────

test('24-C.14 真实合同：model 不含圆板、candidate.model 才含；被替换的旧方板不得当托底或遮挡', () => {
  // 旧方板用一块 2×2 板，正好盖住托底件顶面（含圆板外那一圈可见底色）——如果模块错用
  // `model.parts` 当几何来源，可见环会被它整圈遮住，mixture 会变成"不适用"。
  const scene = mixingScene();
  const { input, preParts, postParts, base, mat, rev } = run(scene, {
    removedParts: [{ id: 'sq_big', part: '4032', color: 4, at: [0, 1, 0], rot: 0, step: 1, rgb: rgbOf(4) }],
  });

  // 合同本身：原模型没有圆板，候选模型有；两者不是同一个对象。
  assert.notEqual(input.model, input.candidate.model, 'model 与 candidate.model 必须是两份模型');
  assert.equal(preParts.filter((p) => p.part === '4073').length, 0, '原模型不得含新增圆板');
  assert.equal(postParts.filter((p) => p.part === '4073').length, 1, '候选模型必须含新增圆板');
  assert.deepEqual(input.candidate.removedIds, ['sq_big']);

  const part = rev.parts[0];
  assertEveryViewHasMixture(rev);
  assert.equal(rev.stats.geometry.source, 'candidate.model.parts', '几何来源必须是替换后的候选模型');
  assert.equal(rev.stats.geometry.candidateModelPresent, true);
  assert.equal(rev.stats.geometry.resolvedAddedParts, 1);
  assert.deepEqual(rev.stats.geometry.contractFailures, []);
  assert.deepEqual(rev.stats.errors, []);
  assert.ok(rev.stats.geometry.removedIds.includes('sq_big'));

  // 底色诊断必须真的跑起来：托底件是 base，旧方板 sq_big 既不是托底、也不是遮挡。
  for (const view of part.views) {
    const m = view.mixture;
    assert.equal(m.applicable, true, `旧方板不得把可见环判成不可用；实得 ${m.note || m.reason}`);
    assert.deepEqual(m.underlay.partIds, ['base'], '托底件必须是 base（不是被替换的旧方板）');
    assert.equal(m.underlay.samples >= THRESHOLDS.minUnderlayPixels, true);
    assert.equal(m.underlay.occluded, 0, '旧方板不得被当成遮挡物');
    assert.equal(m.risk, true);
  }
  assert.equal(part.mixture.risk, true);
  assert.equal(part.mixture.photoIds.length, 2);

  // 旧的关键保守结论仍必须成立：23-C 的否决原样保留，24-C 不二次折扣。
  assert.equal(base.parts[0].supported, true, '前提：21-B 支持');
  assert.equal(mat.parts[0].supported, false, '前提：23-C 应已否决');
  assert.equal(part.supported, false);
  assert.equal(part.mixture.vetoed, false);
  assert.equal(rev.stats.furtherVetoedParts, 0);
  assert.equal(rev.stats.alreadyUnsupportedRiskParts, 1);
  assertOriginalFieldsPreserved(part, mat.parts[0]);
});

// ─────────────────────────── 15. 合同缺陷必须显式失败 ────────────────────────────

test('24-C.15 物理有效候选里新增件 ID 缺失/重复：显式抛错，不能当"不适用"', () => {
  const scene = mixingScene();
  const built = makeInput(scene);

  const clone = () => JSON.parse(JSON.stringify({
    model: built.input.model,
    candidate: built.input.candidate,
  }));
  const rebuild = (mutate) => {
    const data = clone();
    const candidate = data.candidate;
    mutate(candidate);
    return {
      model: data.model,
      candidate,
      catalog: CATALOG,
      grid: built.input.grid,
    };
  };

  // 1) 新增件不在 candidate.model.parts 里
  const missing = rebuild((c) => {
    c.model.parts = c.model.parts.filter((p) => p.id !== 'r0');
  });
  assert.throws(() => reviewRoundMaterial(missing), /candidate\.model\.parts|新增件/,
    '新增件几何缺失必须显式失败');

  // 2) 同一新增 ID 在 candidate.model.parts 里出现两次
  const duplicated = rebuild((c) => {
    const plate = c.model.parts.find((p) => p.id === 'r0');
    c.model.parts.push({ ...plate });
  });
  assert.throws(() => reviewRoundMaterial(duplicated), /重复新增 ID|出现 2 次/,
    '重复新增 ID 必须显式失败');

  // 3) 整个 candidate.model 缺失
  const noCandidateModel = rebuild((c) => {
    c.model = undefined;
  });
  assert.throws(() => reviewRoundMaterial(noCandidateModel), /candidate\.model\.parts/,
    '缺 candidate.model 必须显式失败，不能退回原 model 猜几何');

  // 4) addedIds 自身重复
  const dupAddedIds = rebuild((c) => {
    c.addedIds = ['r0', 'r0'];
  });
  assert.throws(() => reviewRoundMaterial(dupAddedIds), /addedIds 重复/);

  // 5) 物理不合格的候选：不抛错，但必须把缺陷记录下来、并把诊断标成不可用（不能静默无事）
  const invalid = rebuild((c) => {
    c.physical = { valid: false, reasons: ['fixture-invalid'] };
    c.model.parts = c.model.parts.filter((p) => p.id !== 'r0');
  });
  const soft = reviewRoundMaterial(invalid);
  assert.equal(soft.parts.length, 1);
  assert.ok(soft.stats.errors.some((e) => /候选几何合同缺陷/.test(e)), '物理不合格时缺陷必须出现在 stats.errors');
  assert.equal(soft.parts[0].mixture.vetoed, false);
  for (const view of soft.parts[0].views) {
    assert.equal(view.mixture.applicable, false);
    assert.match(view.mixture.reason, /候选几何合同缺陷/);
  }
});

// ─────────────────────────── 16. 24-E 的 assertGuardedMixtures 正反例 ────────────────────────────

/** 把 24-C 的回包装成 24-E `assertGuardedMixtures` 认的决策形状（同池、同新增件数）。 */
function decisionOf(built, rev) {
  const candidate = built.input.candidate;
  return {
    id: candidate.id,
    candidates: [{
      id: candidate.id,
      kind: candidate.kind,
      physical: candidate.physical,
      addedIds: candidate.addedIds.slice(),
      colors: { parts: rev.parts },
    }],
  };
}

test('24-C.16 每个 views[].mixture.reason 都是非空稳定码，并通过 24-E 的 assertGuardedMixtures（含反例）', () => {
  const scenes = [
    { name: 'mixing', built: run(mixingScene()) }, // 23-C 已否决
    { name: 'further-veto', built: run([ // 24-C 进一步否决（阴影混色）
      underlay('4032', 5, { rgbByPhoto: { p_front: shadeRgb(rgbOf(5), 0.7), p_top: shadeRgb(rgbOf(5), 0.7) } }),
      roundPlate(33, { rgbByPhoto: { p_front: [131, 38, 147], p_top: [131, 38, 147] } }),
    ]) },
    { name: 'opaque', built: run([ // 纯不透明件，零降级
      underlay('4032', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
      roundPlate(4, { rgbByPhoto: { p_front: rgbOf(4), p_top: rgbOf(4) } }),
    ]) },
    { name: 'ambiguous', built: run([ // 保守：混色更好但未达门槛
      underlay('4032', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(288) } }),
      roundPlate(288, { rgbByPhoto: { p_front: shadeRgb(MIX_BLACK, 0.7), p_top: shadeRgb(MIX_DARKGREEN, 0.7) } }),
    ]) },
    { name: 'no-underlay', built: run([ // 不适用
      underlay('3024', 0, { rgbByPhoto: { p_front: rgbOf(0), p_top: rgbOf(0) } }),
      roundPlate(288, { rgbByPhoto: { p_front: MIX_BLACK, p_top: MIX_DARKGREEN } }),
    ]) },
  ];
  const seenCodes = new Set();
  for (const { name, built } of scenes) {
    const decision = decisionOf(built, built.rev);
    // 24-E 的硬校验必须直接通过（不构造特例、不改判定）。
    assert.equal(assertGuardedMixtures(decision, { context: `24-C.16/${name}` }), true);
    for (const part of built.rev.parts) {
      for (const view of part.views) {
        const m = view.mixture;
        assert.ok(typeof m.reason === 'string' && m.reason.trim().length > 0,
          `${name}/${view.photoId} 的 reason 必须非空`);
        assert.notEqual(m.reason, 'plate-not-in-model');
        if (m.applicable) {
          assert.ok(Object.values(MIXTURE_REASONS).includes(m.reason),
            `${name}/${view.photoId} 的 reason 必须是稳定判定码，实得 ${m.reason}`);
          seenCodes.add(m.reason);
        }
      }
    }
  }
  // 至少覆盖"有风险"与"不透明解释成立"两类判定码（判定逻辑未改：风险/驳回仍由数值决定）。
  assert.equal(seenCodes.has(MIXTURE_REASONS.MIXED), true, '必须出现 mixed');
  assert.equal(seenCodes.has(MIXTURE_REASONS.OPAQUE_EXPLAINED), true, '必须出现 opaque-explained');
  assert.equal(seenCodes.has(MIXTURE_REASONS.AMBIGUOUS_BLEND), true, '必须出现 ambiguous-blend（未达门槛也必须有稳定码）');

  // 反例：24-E 的四种硬失败都必须被抛出（证明我们的适配不是"宽松通过"）。
  const goodBuilt = run(mixingScene());
  const good = decisionOf(goodBuilt, goodBuilt.rev);
  const mutate = (fn) => {
    const copy = JSON.parse(JSON.stringify({
      decision: { ...good, candidates: good.candidates.map((c) => ({ ...c, colors: { parts: c.colors.parts } })) },
    })).decision;
    fn(copy.candidates[0]);
    return copy;
  };
  assert.throws(() => assertGuardedMixtures(mutate((c) => { c.colors.parts[0].views[0].mixture.reason = null; })),
    /mixture\.reason 必须是非空字符串/);
  assert.throws(() => assertGuardedMixtures(mutate((c) => { c.colors.parts[0].views[0].mixture.reason = '   '; })),
    /mixture\.reason 必须是非空字符串/);
  assert.throws(() => assertGuardedMixtures(mutate((c) => { c.colors.parts[0].views[0].mixture.reason = 'plate-not-in-model'; })),
    /MIXTURE_BAD|plate-not-in-model|错误/);
  assert.throws(() => assertGuardedMixtures(mutate((c) => { c.colors.parts[0].views = []; })),
    /缺少逐视角 mixture 诊断/);
  assert.throws(() => assertGuardedMixtures(mutate((c) => { c.colors.parts = []; })),
    /颜色行数/);
});
