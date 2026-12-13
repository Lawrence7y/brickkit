/**
 * Phase 24-B：`tools/round-hypothesis.mjs` 的独立合成像素测试。
 *
 * 诚实声明：这里的「照片」由本文件用同一套正交相机、同一套明暗模型，把**真实几何**逐像素
 * 求交画成的 RGB + 二值掩膜（普通件按 `partBoxes`，圆件按真实外径 0.48 的圆柱，中心凸点单独
 * 建成圆柱），不是实拍，也不构成任何准确率证据。方板假设 / 圆板假设都是本文件渲染出的图，
 * 判据端只看到它们的 `colorImg` + `mask` + 真实投影，看不到任何几何 / 零件 id / 真值。
 *
 * 这些测试只验证判据的**行为**：
 *   · 真实是圆板时，两个非共线特写各自独立读出「更像圆板」→ 整组获新增支持；
 *   · 真实是方板时得到可追溯的强反证（view.state=contradicts），候选被拒；
 *   · 整体错位、纯颜色差异、微弱差异、遮挡、画幅裁切、单视角 / 共线、整组只成立一部分，
 *     一律不产生支持；
 *   · 21-C 已有的强反证（外部 / 内部）绝不被覆盖；
 *   · 标定不符的 photoId 不投票；非特写原图不投票；
 *   · 不改输入、结果确定、可 JSON 序列化、合同字段完整。
 *
 * 目录用仓库里真实的 `catalog/parts.json` + `catalog/colors.json`（不做任何改动）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { partBoxes } from '../src/core/collision/boxes.js';
import { scoreRoundInternal } from '../tools/round-internal-evidence.mjs';
import { scoreRoundHypothesis } from '../tools/round-hypothesis.mjs';

const readJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const CATALOG = {
  parts: readJson('../catalog/parts.json').parts,
  colors: readJson('../catalog/colors.json').colors,
};

const PLATE = 0.4;
const W = 320;
const H = 320;
const TRUTH_ROUND_R = 0.48;   // 照片里 4073 的真实外径 ≈0.96 格
const TRUTH_STUD_R = 0.30;
const TRUTH_STUD_H = 0.21;

// 亮黄（候选件，亮度高）/ 深蓝（支撑，亮度低）：圆边界在两色之间是**强亮度阶跃**。
const PLATE_RGB = [220, 200, 60];
const BASE_RGB = [20, 45, 170];
const STUD_RGB = [30, 30, 30];
const LIGHT = unit([0.35, 0.86, 0.37]);

function unit(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
}

// ───────────────────────── 合成相机 ─────────────────────────

function basis(az, el) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  return { dir: [sa * ce, se, ca * ce], u: [ca, 0, -sa], v: [-sa * se, ce, -ca * se] };
}

function makeCam({ az, el, hw, hh = hw, target, w = W, h = H }) {
  const { dir, u, v } = basis(az, el);
  const CLEAR = 6;
  return {
    cam: {
      cx: target[0] + dir[0] * CLEAR,
      cy: target[1] + dir[1] * CLEAR,
      cz: target[2] + dir[2] * CLEAR,
      hw, hh, dir, u_axis: u, v_axis: v,
    },
    w, h,
  };
}

const boxCorners = (lo, hi) => {
  const out = [];
  for (let i = 0; i < 8; i++) out.push([i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]);
  return out;
};

function projectIn(cam, w, h, p) {
  const dx = p[0] - cam.cx, dy = p[1] - cam.cy, dz = p[2] - cam.cz;
  const xc = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
  const yc = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
  return [(xc / cam.hw + 1) * 0.5 * (w - 1), (1 - yc / cam.hh) * 0.5 * (h - 1)];
}

// ───────────────────────── 真实几何与「照片」─────────────────────────

function truthShapes(parts, colorOf, studs, roundR = TRUTH_ROUND_R) {
  const out = [];
  for (const part of parts) {
    const def = CATALOG.parts[part.part];
    assert.ok(def, `真实目录缺少 ${part.part}`);
    const rgb = colorOf(part);
    if (!rgb) continue;
    if (def.kind === 'round' && def.size[0] === def.size[1]) {
      const s = def.size[0];
      out.push({
        kind: 'cyl', cx: part.at[0] + s / 2, cz: part.at[2] + s / 2, r: roundR * s,
        y0: part.at[1] * PLATE, y1: (part.at[1] + def.h) * PLATE, rgb,
      });
      continue;
    }
    for (const b of partBoxes(part, def)) {
      out.push({ kind: 'box', lo: [b.x0, b.y0 * PLATE, b.z0], hi: [b.x1, b.y1 * PLATE, b.z1], rgb });
    }
  }
  for (const [x, y, z] of studs ?? []) {
    out.push({
      kind: 'cyl', cx: x + 0.5, cz: z + 0.5, r: TRUTH_STUD_R,
      y0: y * PLATE, y1: y * PLATE + TRUTH_STUD_H, rgb: STUD_RGB, stud: true,
    });
  }
  return out;
}

function hitBox(base, dir, s) {
  let t0 = -Infinity, t1 = Infinity, axis = -1, sign = 0;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dir[i]) < 1e-12) {
      if (base[i] < s.lo[i] || base[i] > s.hi[i]) return null;
      continue;
    }
    const a = (s.lo[i] - base[i]) / dir[i], b = (s.hi[i] - base[i]) / dir[i];
    const enter = Math.min(a, b), exit = Math.max(a, b);
    if (enter > t0) { t0 = enter; axis = i; sign = dir[i] > 0 ? -1 : 1; }
    if (exit < t1) t1 = exit;
    if (t0 > t1) return null;
  }
  if (!(t1 > 0) || axis < 0) return null;
  return { t: Math.max(t0, 0), normal: [0, 0, 0].map((_, i) => (i === axis ? sign : 0)) };
}

function hitCyl(base, dir, s) {
  let ty0 = -Infinity, ty1 = Infinity;
  if (Math.abs(dir[1]) < 1e-12) {
    if (base[1] < s.y0 || base[1] > s.y1) return null;
  } else {
    const a = (s.y0 - base[1]) / dir[1], b = (s.y1 - base[1]) / dir[1];
    ty0 = Math.min(a, b); ty1 = Math.max(a, b);
  }
  const ox = base[0] - s.cx, oz = base[2] - s.cz;
  const A = dir[0] * dir[0] + dir[2] * dir[2];
  let t0 = -Infinity, t1 = Infinity;
  if (A < 1e-12) {
    if (ox * ox + oz * oz > s.r * s.r) return null;
  } else {
    const B = 2 * (ox * dir[0] + oz * dir[2]);
    const C = ox * ox + oz * oz - s.r * s.r;
    const disc = B * B - 4 * A * C;
    if (disc < 0) return null;
    const root = Math.sqrt(disc);
    t0 = (-B - root) / (2 * A);
    t1 = (-B + root) / (2 * A);
  }
  const enter = Math.max(t0, ty0, 0);
  const exit = Math.min(t1, ty1);
  if (!(exit > enter)) return null;
  let normal;
  if (ty0 >= t0 - 1e-9) {
    normal = dir[1] < 0 ? [0, 1, 0] : [0, -1, 0];
  } else {
    const px = base[0] + dir[0] * enter, pz = base[2] + dir[2] * enter;
    const nx = px - s.cx, nz = pz - s.cz;
    const len = Math.hypot(nx, nz) || 1;
    normal = [nx / len, 0, nz / len];
  }
  return { t: enter, normal };
}

function shade(rgb, normal, stud) {
  const d = Math.max(0, normal[0] * LIGHT[0] + normal[1] * LIGHT[1] + normal[2] * LIGHT[2]);
  const f = stud ? 0.9 + 0.2 * d : 0.58 + 0.42 * d;
  return rgb.map((c) => Math.max(0, Math.min(255, Math.round(c * f))));
}

function renderView({ cam, w = W, h = H, parts, colorOf, studs, roundR, closeup = false, zoom = 1, photoId }) {
  const shapes = truthShapes(parts, colorOf, studs, roundR);
  const mask = new Uint8Array(w * h);
  const colorImg = new Uint8Array(w * h * 4);
  const back = [-cam.dir[0], -cam.dir[1], -cam.dir[2]];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of shapes) {
    const lo = s.kind === 'box' ? s.lo : [s.cx - s.r, s.y0, s.cz - s.r];
    const hi = s.kind === 'box' ? s.hi : [s.cx + s.r, s.y1, s.cz + s.r];
    for (const c of boxCorners(lo, hi)) {
      const p = projectIn(cam, w, h, c);
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
  }
  if (!shapes.length) { minX = 0; maxX = w - 1; minY = 0; maxY = h - 1; }
  const x0 = Math.max(0, Math.floor(minX) - 2), x1 = Math.min(w - 1, Math.ceil(maxX) + 2);
  const y0 = Math.max(0, Math.floor(minY) - 2), y1 = Math.min(h - 1, Math.ceil(maxY) + 2);
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const uu = ((px / (w - 1)) * 2 - 1) * cam.hw;
      const vv = (1 - (py / (h - 1)) * 2) * cam.hh;
      const base = [
        cam.cx + cam.u_axis[0] * uu + cam.v_axis[0] * vv,
        cam.cy + cam.u_axis[1] * uu + cam.v_axis[1] * vv,
        cam.cz + cam.u_axis[2] * uu + cam.v_axis[2] * vv,
      ];
      let best = null, bestShape = null;
      for (const s of shapes) {
        const hit = s.kind === 'box' ? hitBox(base, back, s) : hitCyl(base, back, s);
        if (hit && (!best || hit.t < best.t)) { best = hit; bestShape = s; }
      }
      if (!best) continue;
      const i = py * w + px;
      mask[i] = 1;
      const rgb = shade(bestShape.rgb, best.normal, bestShape.stud);
      colorImg[i * 4] = rgb[0];
      colorImg[i * 4 + 1] = rgb[1];
      colorImg[i * 4 + 2] = rgb[2];
      colorImg[i * 4 + 3] = 255;
    }
  }
  return {
    photoId, w, h, mask, colorImg, cam, alignMode: 'ndc',
    ...(closeup ? { closeup: true, zoom } : {}),
  };
}

/** 把整幅图平移整数像素（用来模拟「整体错位」）：空出来的地方是背景。 */
function shiftView(view, dx, dy) {
  const { w, h, mask, colorImg } = view;
  const m2 = new Uint8Array(w * h);
  const c2 = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = x - dx, sy = y - dy;
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
      const si = sy * w + sx, di = y * w + x;
      if (!mask[si]) continue;
      m2[di] = 1;
      c2[di * 4] = colorImg[si * 4];
      c2[di * 4 + 1] = colorImg[si * 4 + 1];
      c2[di * 4 + 2] = colorImg[si * 4 + 2];
      c2[di * 4 + 3] = 255;
    }
  }
  return { ...view, mask: m2, colorImg: c2 };
}

function makeGrid(dims, views) {
  const grid = {
    xStuds: dims.xStuds, yPlates: dims.yPlates, zStuds: dims.zStuds,
    get: () => false,
    idx: (x, y, z) => (y * dims.zStuds + z) * dims.xStuds + x,
    colorViews: views,
  };
  grid.projectVoxelToView = (vx, vy, vz, view, round = Math.round) => {
    const { cam, w, h } = view;
    const dx = vx - cam.cx, dy = vy - cam.cy, dz = vz - cam.cz;
    const xc = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
    const yc = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
    return [round(((xc / cam.hw) + 1) * 0.5 * (w - 1)), round((1 - (yc / cam.hh)) * 0.5 * (h - 1))];
  };
  return grid;
}

// ───────────────────────── 模型与场景 ─────────────────────────

const part = (id, partId, at, color = 4) => ({ id, part: String(partId), at, rot: 0, color });
const modelOf = (...parts) => ({ parts });
const physicalOk = { valid: true, reasons: [] };
const DIMS = { xStuds: 8, yPlates: 12, zStuds: 8 };

const roundCand = (before, after, removedIds, addedIds) => ({
  id: 'round-1', kind: 'round', model: after, removedIds, addedIds, physical: physicalOk,
});

const scaleRgb = (rgb, k) => rgb.map((c) => Math.max(0, Math.min(255, Math.round(c * k))));

/**
 * 颜色函数：`pieceIds` 里的件用候选色（亮黄），其余用支撑色（深蓝）；`tint` 是整体色偏
 * （模拟原件色号不准，用来验证判据不靠绝对颜色）。色偏只缩放亮度，不改变结构与阶跃方向。
 */
function paintOf(pieceIds, tint = {}) {
  const set = new Set(pieceIds);
  return (p) => {
    const isPiece = set.has(p.id);
    const base = isPiece ? PLATE_RGB : BASE_RGB;
    return scaleRgb(base, isPiece ? (tint.piece ?? 1) : (tint.base ?? 1));
  };
}

const targetOf = (at) => [at[0] + 0.5, (at[1] + 1) * PLATE, at[2] + 0.5];

/** 单格场景：一块 2×4 底板 + 顶上一格（方板 3024 ↔ 圆板 4073）。 */
const CELL = [1, 5, 1];
const BASE = part('b0', 3020, [0, 4, 0]);
const BEFORE_ONE = modelOf(BASE, part('q0', 3024, CELL));
const AFTER_ONE = modelOf(BASE, part('q0', 4073, CELL));
const CAND_ONE = roundCand(BEFORE_ONE, AFTER_ONE, ['q0'], ['q0']);
const STUDS_ONE = [[CELL[0], 6, CELL[2]]];
const PIECE_ONE = ['q0'];

const ONE_CAMS = () => {
  const target = targetOf(CELL);
  return [
    { ...makeCam({ az: 35, el: 40, hw: 2.2, target }), photoId: 'cu-a' },
    { ...makeCam({ az: 305, el: 40, hw: 2.2, target }), photoId: 'cu-b' },
    { ...makeCam({ az: 150, el: 45, hw: 2.2, target }), photoId: 'cu-c' },
  ];
};

const renderThree = (parts, cams, colorOf, studs, opts = {}) => cams.map((c) => renderView({
  ...c, parts, colorOf, studs, closeup: true, ...opts,
}));

/** 组装一次完整的「三方」输入：方板渲染、圆板渲染、真实特写。 */
function buildInput({
  before = BEFORE_ONE, after = AFTER_ONE, candidate = CAND_ONE,
  pieceIds = PIECE_ONE, cams = ONE_CAMS(), studs = STUDS_ONE,
  realTruth = 'round', realTint = {}, realShift = null,
  squareTint = {}, roundTint = {}, colorOf = null,
} = {}) {
  const squareColor = colorOf ?? paintOf(pieceIds, squareTint);
  const roundColor = colorOf ?? paintOf(pieceIds, roundTint);
  const realColor = colorOf ?? paintOf(pieceIds, realTint);
  const squareViews = renderThree(before.parts, cams, squareColor, studs);
  const roundViews = renderThree(after.parts, cams, roundColor, studs);
  let realViews = renderThree((realTruth === 'round' ? after : before).parts, cams, realColor, studs);
  if (realShift) realViews = realViews.map((v) => shiftView(v, realShift[0], realShift[1]));
  const grid = makeGrid(DIMS, realViews);
  return { model: before, candidate, catalog: CATALOG, grid, squareViews, roundViews };
}

const score = (opts) => scoreRoundHypothesis(buildInput(opts));

function cellComparison(result, photoId) {
  const view = result.views.find((v) => v.photoId === photoId);
  return view?.comparison;
}

// ───────────────────────── 正例：真实是圆板 ─────────────────────────

test('真实圆板：两个非共线特写各自独立读出「更像圆板」→ 整组获新增支持', () => {
  const result = score({ realTruth: 'round', realTint: { piece: 0.86, base: 1.08 } });

  assert.equal(result.supported, true, `${result.reason} / ${JSON.stringify(result.hypothesis)}`);
  assert.ok(['supported', 'hypothesis-supported'].includes(result.reason), result.reason);
  assert.ok(result.hypothesis, 'hypothesis 摘要必须存在');
  assert.equal(result.hypothesis.state, 'supports');
  assert.equal(result.hypothesis.pieces, 1);
  assert.equal(result.hypothesis.proven, 1);
  // 两张非共线特写都必须进入证据（21-C 的其它证据可以同时存在）。
  assert.ok(result.evidence.includes('cu-a') && result.evidence.includes('cu-b'),
    JSON.stringify(result.evidence));
  assert.equal(result.score > 0 && result.score <= 1, true, String(result.score));

  for (const id of ['cu-a', 'cu-b']) {
    const cmp = cellComparison(result, id);
    assert.ok(cmp, id);
    assert.equal(cmp.state, 'supports', `${id}: ${JSON.stringify(cmp)}`);
    assert.equal(cmp.cells.length, 1);
    const cell = cmp.cells[0];
    assert.equal(cell.id, 'q0');
    assert.equal(cell.verdict, 'supports', `${id}: ${JSON.stringify(cell)}`);
    assert.ok(cell.measured >= 3, `${id} measured=${cell.measured}`);
    assert.ok(cell.support > cell.contra, `${id} support=${cell.support} contra=${cell.contra}`);
    assert.ok(typeof cell.errorRound === 'number' && typeof cell.errorSquare === 'number');
    assert.ok(cell.errorRound <= cell.errorSquare, `${id}: ${JSON.stringify(cell)}`);
    assert.equal(cell.registration.ok, true, `${id}: ${JSON.stringify(cell.registration)}`);
    assert.ok(cell.registration.edgeSamples >= 2, `${id}: ${JSON.stringify(cell.registration)}`);
  }
});

test('21-C 的旧字段全部保留：顶层 internal 与逐视图 internal 仍在', () => {
  const input = buildInput({ realTruth: 'round', realTint: { piece: 0.9 } });
  const result = scoreRoundHypothesis(input);
  const baseline = scoreRoundInternal(input);
  // 顶层 internal 来自 21-C（可能为 undefined 或对象），本模块必须原样保留。
  assert.deepEqual(result.internal, baseline.internal);
  for (const v of result.views) {
    const baseView = baseline.views.find((b) => b.photoId === v.photoId);
    if (baseView) assert.deepEqual(v.internal, baseView.internal);
    // 每条视图都要有 comparison 字段（合同要求），即使旧结论已经 internal-supported。
    assert.ok(v.comparison && typeof v.comparison.state === 'string', v.photoId);
  }
  // 即使已有旧结论，也要完整给出整组反事实摘要（D/E 接口依赖）。
  assert.ok(result.hypothesis && typeof result.hypothesis.state === 'string', '旧结论下仍须有 hypothesis');
});

// ───────────────────────── 反例：真实是方板 ─────────────────────────

test('真实方板：可追溯的强反证，候选被拒', () => {
  const result = score({ realTruth: 'square', realTint: { piece: 1.05 } });
  assert.equal(result.supported, false, result.reason);
  assert.ok(['silhouette-mismatch', 'hypothesis-silhouette-mismatch'].includes(result.reason),
    `实际 reason=${result.reason}`);

  const contraViews = result.views.filter((v) => v.comparison?.state === 'contradicts');
  assert.ok(contraViews.length >= 1, JSON.stringify(result.views.map((v) => ({
    id: v.photoId, st: v.state, cmp: v.comparison?.state,
  }))));
  // 强反证必须能逐格追溯到具体的 id，并给出两侧误差。
  const cell = contraViews[0].comparison.cells.find((c) => c.verdict === 'contradicts');
  assert.ok(cell, JSON.stringify(contraViews[0].comparison));
  assert.equal(cell.id, 'q0');
  assert.ok(cell.contra >= cell.support, JSON.stringify(cell));
  assert.ok(cell.errorSquare < cell.errorRound, JSON.stringify(cell));
  // 顶层必须能在某个视图上看到 state=contradicts（下游以此为否决证据）。
  assert.ok(result.views.some((v) => v.state === 'contradicts'), JSON.stringify(result.views.map((v) => v.state)));
});

// ───────────────────────── 错位 / 纯色 / 微弱差异 ─────────────────────────

test('整体错位：不变边缘上的配准失败 → 该格不可测，不产生支持', () => {
  const result = score({ realTruth: 'round', realShift: [6, -5] });
  assert.notEqual(result.reason, 'hypothesis-supported', result.reason);
  assert.notEqual(result.hypothesis.state, 'supports', JSON.stringify(result.hypothesis));
  assert.equal(result.hypothesis.proven, 0, JSON.stringify(result.hypothesis.cellsDetail));
  for (const v of result.views) {
    const cmp = v.comparison;
    if (!cmp || !cmp.cells.length) continue;
    for (const cell of cmp.cells) {
      assert.notEqual(cell.verdict, 'supports', `${v.photoId}: ${JSON.stringify(cell)}`);
    }
  }
  const anyRegFail = result.views.some((v) => v.comparison?.cells?.some(
    (c) => c.registration && c.registration.ok === false,
  ));
  assert.ok(anyRegFail, '错位应当让至少一格配准失败');

  // 对照：同一批机位不偏移时反事实证据是支持的。
  const aligned = score({ realTruth: 'round', realTint: { piece: 0.9 } });
  assert.equal(aligned.hypothesis.state, 'supports', JSON.stringify(aligned.hypothesis));
});

test('纯颜色差异：两种假设几何完全相同、只差颜色 → 不投票（不靠颜色判断）', () => {
  const cams = ONE_CAMS();
  // 方板与圆板假设都渲染成**方板几何**（结构相同），圆板那一侧只是把颜色整体换个色。
  const squareViews = renderThree(BEFORE_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const roundViews = renderThree(BEFORE_ONE.parts, cams, paintOf(PIECE_ONE, { piece: 0.55, base: 1.2 }), STUDS_ONE);
  const realViews = renderThree(BEFORE_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const grid = makeGrid(DIMS, realViews);
  const result = scoreRoundHypothesis({
    model: BEFORE_ONE, candidate: CAND_ONE, catalog: CATALOG, grid, squareViews, roundViews,
  });
  assert.equal(result.supported, false, result.reason);
  // 没有任何格被判「支持」——纯颜色差异不是证据。
  for (const v of result.views) {
    for (const cell of v.comparison?.cells ?? []) {
      assert.notEqual(cell.verdict, 'supports', `${v.photoId}: ${JSON.stringify(cell)}`);
    }
  }
});

test('微弱差异 / 分辨率不足：格子在像面上太小 → low-resolution，不产生支持', () => {
  // 极宽的窗口：一格在像面上不足 8 像素（MIN_PIECE_PX），圆 / 方的差异根本不可辨。
  const azList = [35, 305, 150];
  const cams = azList.map((az, i) => ({
    ...makeCam({ az, el: 40, hw: 60, target: targetOf(CELL) }), photoId: ['cu-a', 'cu-b', 'cu-c'][i],
  }));
  const result = score({ realTruth: 'round', cams });
  assert.notEqual(result.hypothesis.state, 'supports', JSON.stringify(result.hypothesis));
  let sawLowRes = false;
  for (const v of result.views) {
    for (const cell of v.comparison?.cells ?? []) {
      assert.notEqual(cell.verdict, 'supports', `${v.photoId}: ${JSON.stringify(cell)}`);
      if (cell.reason === 'low-resolution') sawLowRes = true;
    }
  }
  assert.ok(sawLowRes, '应当记 low-resolution');
});

// ───────────────────────── 遮挡 / 裁切 ─────────────────────────

test('遮挡：把整格围在 1×1 深井里 → 差异区不可测，不产生支持', () => {
  const base = [part('b0', 3020, [0, 4, 0])];
  const ring = [];
  for (const [x, z] of [[0, 0], [1, 0], [2, 0], [0, 1], [2, 1], [0, 2], [1, 2], [2, 2]]) {
    ring.push(part(`k${x}_${z}_a`, 3005, [x, 5, z]));   // y 5..8
    ring.push(part(`k${x}_${z}_b`, 3005, [x, 8, z]));   // y 8..11
  }
  const before = modelOf(...base, part('q0', 3024, CELL), ...ring);
  const after = modelOf(...base, part('q0', 4073, CELL), ...ring);
  const candidate = roundCand(before, after, ['q0'], ['q0']);
  const colorOf = (p) => (p.id === 'q0' ? PLATE_RGB : (p.id?.startsWith('k') ? [0, 133, 43] : BASE_RGB));
  const cams = ONE_CAMS();
  const squareViews = renderThree(before.parts, cams, colorOf, STUDS_ONE);
  const roundViews = renderThree(after.parts, cams, colorOf, STUDS_ONE);
  const realViews = renderThree(after.parts, cams, colorOf, STUDS_ONE);
  const grid = makeGrid(DIMS, realViews);
  const result = scoreRoundHypothesis({ model: before, candidate, catalog: CATALOG, grid, squareViews, roundViews });
  assert.notEqual(result.hypothesis.state, 'supports', JSON.stringify(result.hypothesis));
  for (const v of result.views) {
    for (const cell of v.comparison?.cells ?? []) {
      assert.notEqual(cell.verdict, 'supports', `${v.photoId}: ${JSON.stringify(cell)}`);
    }
  }

  // 对照：同样机位、没有围栏时反事实证据是支持的。
  const open = score({ realTruth: 'round' });
  assert.equal(open.hypothesis.state, 'supports', JSON.stringify(open.hypothesis));
});

test('画幅裁切：格体有一个投影角出画 → 该格 out-of-frame，不投票', () => {
  const target = targetOf(CELL);
  const cams = [
    // 把窗口中心从格子中心挪开，使格体一部分出画。
    { ...makeCam({ az: 35, el: 40, hw: 0.8, target: [target[0] + 1.2, target[1] - 0.2, target[2] + 1.2] }), photoId: 'cu-a' },
    { ...makeCam({ az: 305, el: 40, hw: 0.8, target: [target[0] + 1.2, target[1] - 0.2, target[2] + 1.2] }), photoId: 'cu-b' },
  ];
  const result = score({ realTruth: 'round', cams });
  assert.notEqual(result.hypothesis.state, 'supports', JSON.stringify(result.hypothesis));
  let sawOob = false;
  for (const v of result.views) {
    for (const cell of v.comparison?.cells ?? []) {
      assert.notEqual(cell.verdict, 'supports', `${v.photoId}: ${JSON.stringify(cell)}`);
      if (cell.reason === 'out-of-frame') sawOob = true;
    }
  }
  assert.ok(sawOob, '裁切应当记 out-of-frame');
});

// ───────────────────────── 单视角 / 共线 ─────────────────────────

test('单视角：只有一张特写拿到渲染时，不足以支持整组', () => {
  const cams = ONE_CAMS();
  const squareViews = renderThree(BEFORE_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const roundViews = renderThree(AFTER_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  // 只保留一张圆板渲染：另外两个 photoId 没有配对 → 该 photoId 不投票。
  const realViews = renderThree(AFTER_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const grid = makeGrid(DIMS, realViews);
  const result = scoreRoundHypothesis({
    model: BEFORE_ONE, candidate: CAND_ONE, catalog: CATALOG, grid,
    squareViews: [squareViews[0]], roundViews: [roundViews[0]],
  });
  assert.notEqual(result.reason, 'hypothesis-supported', result.reason);
  assert.notEqual(result.hypothesis.state, 'supports', JSON.stringify(result.hypothesis));
  assert.match(result.hypothesis.reason, /single-view|group-incomplete|collinear|no-rendered/);
  assert.equal(result.hypothesis.proven, 0);
});

test('共线机位：两张同方向特写只算一条，不足以支持整组', () => {
  const target = targetOf(CELL);
  const c1 = { ...makeCam({ az: 35, el: 40, hw: 2.2, target }), photoId: 'cu-a' };
  const c2 = { ...makeCam({ az: 35, el: 40, hw: 2.2, target }), photoId: 'cu-a2' };
  const cams = [c1, c2];
  const result = score({ realTruth: 'round', cams });
  assert.notEqual(result.reason, 'hypothesis-supported', result.reason);
  assert.notEqual(result.hypothesis.state, 'supports', JSON.stringify(result.hypothesis));
  assert.match(result.hypothesis.reason, /collinear|single-view|group-incomplete/);
  assert.equal(result.hypothesis.proven, 0);
});

// ───────────────────────── 整组：一部分成立不推整组 ─────────────────────────

const GROUP_BEFORE = modelOf(BASE, part('p0', 3023, [0, 5, 0]));
const GROUP_CELLS = [[0, 5, 0], [1, 5, 0]];
const GROUP_ROUNDS = GROUP_CELLS.map((c, i) => part(`r${i}`, 4073, c));
const GROUP_AFTER = modelOf(BASE, ...GROUP_ROUNDS);
const GROUP_CAND = roundCand(GROUP_BEFORE, GROUP_AFTER, ['p0'], GROUP_ROUNDS.map((p) => p.id));
const GROUP_STUDS = GROUP_CELLS.map((c) => [c[0], 6, c[2]]);
const GROUP_PIECE_IDS = GROUP_ROUNDS.map((p) => p.id);

function groupCams(targetX, hw = 2.6, el = 45) {
  return [35, 155, 275].map((az, i) => ({
    ...makeCam({ az, el, hw, target: [targetX, 5 * PLATE, 0.5] }), photoId: `g-${i}`,
  }));
}

test('整组 2 颗：每颗都在 ≥2 个非共线特写里各自成立才算支持', () => {
  const cams = groupCams(1.0);
  const result = scoreRoundHypothesis(buildInput({
    before: GROUP_BEFORE, after: GROUP_AFTER, candidate: GROUP_CAND,
    pieceIds: GROUP_PIECE_IDS, cams, studs: GROUP_STUDS, realTruth: 'round',
  }));
  assert.equal(result.supported, true, `${result.reason} ${JSON.stringify(result.hypothesis)}`);
  assert.equal(result.hypothesis.pieces, 2);
  assert.equal(result.hypothesis.proven, 2, JSON.stringify(result.hypothesis.cellsDetail));
});

test('整组部分成立：只把两颗里的一颗拍全（另一颗出画）→ 支撑不了整组', () => {
  // 相机聚焦到第一颗，第二颗在画外 → 只证一颗。
  const cams = groupCams(0.5, 1.4, 45);
  const result = scoreRoundHypothesis(buildInput({
    before: GROUP_BEFORE, after: GROUP_AFTER, candidate: GROUP_CAND,
    pieceIds: GROUP_PIECE_IDS, cams, studs: GROUP_STUDS, realTruth: 'round',
  }));
  assert.notEqual(result.reason, 'hypothesis-supported', result.reason);
  assert.notEqual(result.hypothesis.state, 'supports', JSON.stringify(result.hypothesis));
  assert.equal(result.hypothesis.pieces, 2);
  assert.ok(result.hypothesis.proven < 2, JSON.stringify(result.hypothesis.cellsDetail));
});

// ───────────────────────── 旧强反证不得被覆盖 ─────────────────────────

test('21-C 旧强反证原样保留：reason / score / evidence 不被改写，只补 comparison', () => {
  const input = buildInput({ realTruth: 'square' });
  const baseline = scoreRoundInternal(input);
  const result = scoreRoundHypothesis(input);

  // 只要 21-C 给出强反证，本模块就绝不能把它翻成支持。
  const baselineContra = baseline.reason === 'silhouette-mismatch'
    || baseline.reason === 'internal-silhouette-mismatch'
    || baseline.views.some((v) => v.state === 'contradicts');
  if (baselineContra) {
    assert.equal(result.supported, false);
    assert.equal(result.reason, baseline.reason, '旧强反证 reason 不得被覆盖');
    assert.deepEqual(result.evidence, baseline.evidence, '旧 evidence 不得被改写');
    assert.equal(result.score, baseline.score, '旧 score 不得被改写');
    assert.ok(result.views.some((v) => v.state === 'contradicts'), '旧反证视图仍然可追溯');
  } else {
    // 旧结论不是强反证时，至少不能凭空变成支持。
    assert.equal(result.supported, false, result.reason);
  }
  // comparison 仍然逐视图存在，整组摘要也必须在（旧强反证下依旧可追溯）。
  for (const v of result.views) assert.ok(v.comparison, v.photoId);
  assert.ok(result.hypothesis && typeof result.hypothesis.state === 'string', '旧强反证下仍须有 hypothesis');
});

// ───────────────────────── 标定不符 / 非特写 ─────────────────────────

test('相机不符：方 / 圆渲染的半幅与真实特写不同 → 该 photoId 记 calibration-mismatch，不投票', () => {
  const cams = ONE_CAMS();
  const squareViews = renderThree(BEFORE_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  // 圆板渲染用略不同的半幅（模拟「同机位」谎报）。
  const badCams = cams.map((c) => ({ ...c, cam: { ...c.cam, hw: c.cam.hw * 1.02 } }));
  const roundViews = renderThree(AFTER_ONE.parts, badCams, paintOf(PIECE_ONE), STUDS_ONE);
  const realViews = renderThree(AFTER_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const grid = makeGrid(DIMS, realViews);
  const result = scoreRoundHypothesis({
    model: BEFORE_ONE, candidate: CAND_ONE, catalog: CATALOG, grid, squareViews, roundViews,
  });
  assert.notEqual(result.hypothesis.state, 'supports', JSON.stringify(result.hypothesis));
  for (const v of result.views) {
    assert.notEqual(v.comparison?.state, 'supports', v.photoId);
  }
  const mismatch = result.views.filter((v) => v.comparison?.reason === 'calibration-mismatch');
  assert.ok(mismatch.length >= 1, JSON.stringify(result.views.map((v) => v.comparison?.reason)));
});

test('非特写原图不投票：comparison 记 not-closeup', () => {
  const cams = ONE_CAMS();
  const squareViews = renderThree(BEFORE_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const roundViews = renderThree(AFTER_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const realViews = renderThree(AFTER_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE).map((v) => {
    const copy = { ...v };
    delete copy.closeup;
    delete copy.zoom;
    return copy;
  });
  const grid = makeGrid(DIMS, realViews);
  const result = scoreRoundHypothesis({
    model: BEFORE_ONE, candidate: CAND_ONE, catalog: CATALOG, grid, squareViews, roundViews,
  });
  assert.notEqual(result.reason, 'hypothesis-supported', result.reason);
  for (const v of result.views) {
    assert.equal(v.comparison.state, 'unusable', v.photoId);
    assert.equal(v.comparison.reason, 'not-closeup', v.photoId);
    assert.equal(v.comparison.measured, 0);
  }
});

test('原图（非特写全景）占位：不投票但每条视图都有 comparison，整组摘要仍在', () => {
  const cams = ONE_CAMS();
  const closeViews = renderThree(AFTER_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const panoCam = { ...makeCam({ az: 45, el: 30, hw: 4.2, target: targetOf(CELL) }), photoId: 'pano' };
  const pano = renderView({
    ...panoCam, parts: AFTER_ONE.parts, colorOf: paintOf(PIECE_ONE), studs: STUDS_ONE,
    closeup: false,
  });
  const grid = makeGrid(DIMS, [pano, ...closeViews]);
  const squareViews = renderThree(BEFORE_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const roundViews = renderThree(AFTER_ONE.parts, cams, paintOf(PIECE_ONE), STUDS_ONE);
  const result = scoreRoundHypothesis({
    model: BEFORE_ONE, candidate: CAND_ONE, catalog: CATALOG, grid, squareViews, roundViews,
  });

  assert.equal(result.views.length, 4, JSON.stringify(result.views.map((v) => v.photoId)));
  for (const v of result.views) assert.ok(v.comparison && typeof v.comparison.state === 'string', v.photoId);
  const panoView = result.views.find((v) => v.photoId === 'pano');
  assert.equal(panoView.comparison.state, 'unusable');
  assert.equal(panoView.comparison.reason, 'not-closeup');
  assert.equal(panoView.comparison.measured, 0);
  assert.ok(result.hypothesis && typeof result.hypothesis.state === 'string');
  // 全景不投票：证据只能来自特写。
  assert.ok(!result.evidence.includes('pano'), JSON.stringify(result.evidence));
});

test('无法逐颗归因（新增件不是逐格 1×1 圆件）：仍落占位 comparison + hypothesis，不改结论', () => {
  // 用一个 2×2 圆板当「新增件」：不是逐格 1×1，本模块不臆测逐颗归属。
  const after = modelOf(BASE, part('r0', 2654, [1, 5, 1]));
  const candidate = roundCand(BEFORE_ONE, after, ['q0'], ['r0']);
  const cams = ONE_CAMS();
  const squareViews = renderThree(BEFORE_ONE.parts, cams, paintOf(['r0']), []);
  const roundViews = renderThree(after.parts, cams, paintOf(['r0']), []);
  const realViews = renderThree(after.parts, cams, paintOf(['r0']), []);
  const grid = makeGrid(DIMS, realViews);
  const baseline = scoreRoundInternal({ model: BEFORE_ONE, candidate, catalog: CATALOG, grid });
  const result = scoreRoundHypothesis({
    model: BEFORE_ONE, candidate, catalog: CATALOG, grid, squareViews, roundViews,
  });
  // 结论沿用 21-C（不因反事实证据改变）。
  assert.equal(result.supported, baseline.supported, `${result.reason} vs ${baseline.reason}`);
  assert.equal(result.reason, baseline.reason);
  assert.ok(result.hypothesis, '无法归因时仍须有 hypothesis');
  assert.equal(result.hypothesis.state, 'unusable');
  assert.equal(result.hypothesis.reason, 'not-attributable');
  for (const v of result.views) assert.ok(v.comparison && typeof v.comparison.state === 'string', v.photoId);
});

// ───────────────────────── 合同面 / 稳定 / 不改输入 ─────────────────────────

test('合同字段完整：{supported,score,reason,evidence,views[].comparison,hypothesis}', () => {
  const result = score({ realTruth: 'round' });
  assert.equal(typeof result.supported, 'boolean');
  assert.ok(Number.isFinite(result.score) && result.score >= 0 && result.score <= 1);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.trim().length > 0);
  assert.ok(Array.isArray(result.evidence));
  assert.ok(Array.isArray(result.views) && result.views.length === 3);
  for (const v of result.views) {
    assert.equal(typeof v.state, 'string');
    assert.equal(typeof v.reason, 'string');
    assert.ok(v.comparison, v.photoId);
    for (const key of ['state', 'reason', 'measured']) {
      assert.ok(key in v.comparison, `${v.photoId}.comparison.${key}`);
    }
    assert.ok(Array.isArray(v.comparison.cells));
  }
  assert.ok(result.hypothesis && result.hypothesis.limits, '应当公开样本 / 工作量限制');
  // supported=true 时不能有任何视图 state=contradicts（下游会当自相矛盾拒绝）。
  if (result.supported) assert.ok(!result.views.some((v) => v.state === 'contradicts'));
});

test('稳定、不改输入、可 JSON 序列化', () => {
  const input = buildInput({ realTruth: 'round', realTint: { piece: 0.9 } });
  const snapshot = JSON.stringify({ model: input.model, candidate: input.candidate });
  const pixelSig = input.grid.colorViews.map((v) => `${v.photoId}:${v.mask.reduce((a, x) => a + x, 0)}:${v.colorImg.length}`);
  const hypSig = [input.squareViews, input.roundViews].map((list) => list.map(
    (v) => `${v.photoId}:${v.mask.reduce((a, x) => a + x, 0)}:${v.colorImg.length}`,
  ));

  const first = scoreRoundHypothesis(input);
  const second = scoreRoundHypothesis(input);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify({ model: input.model, candidate: input.candidate }), snapshot);
  assert.deepEqual(
    input.grid.colorViews.map((v) => `${v.photoId}:${v.mask.reduce((a, x) => a + x, 0)}:${v.colorImg.length}`),
    pixelSig,
  );
  assert.deepEqual([input.squareViews, input.roundViews].map((list) => list.map(
    (v) => `${v.photoId}:${v.mask.reduce((a, x) => a + x, 0)}:${v.colorImg.length}`,
  )), hypSig);
  assert.equal(input.grid.get(0, 0, 0), false);

  const roundtrip = JSON.parse(JSON.stringify(first));
  assert.equal(roundtrip.reason, first.reason);
  assert.deepEqual(roundtrip.evidence.slice().sort(), first.evidence.slice().sort());
  assert.equal(roundtrip.hypothesis.state, first.hypothesis.state);
});

test('合同拒绝面原样来自基线：结论不改写，但仍记录逐视角 comparison', () => {
  const input = buildInput({ realTruth: 'round' });
  const invalidCandidate = { ...input.candidate, physical: { valid: false, reasons: ['overlap-plate'] } };
  const baseline = scoreRoundInternal({ ...input, candidate: invalidCandidate });
  const bad = scoreRoundHypothesis({ ...input, candidate: invalidCandidate });
  assert.equal(bad.supported, false, '合同拒绝绝不能因反事实证据变成支持');
  assert.match(bad.reason, /^physical-invalid: overlap-plate$/);
  assert.equal(bad.score, 0);
  assert.deepEqual(bad.evidence, baseline.evidence ?? []);
  // 即使合同拒绝，也要落满 comparison 与整组摘要（D/E 接口）。

  for (const v of bad.views) assert.ok(v.comparison && typeof v.comparison.state === 'string', v.photoId);
  assert.ok(bad.hypothesis && typeof bad.hypothesis.state === 'string', '合同拒绝下仍须有 hypothesis');
});

test('注入抛错：基线本可「旧支持」时绝不静默退回，而是把异常抛给调用方', () => {
  const input = buildInput({ realTruth: 'round', realTint: { piece: 0.9 } });
  // 前提：21-C 单独跑在这份输入上本来就「支持」——旧 catch 会把这个旧支持原样吐回来。
  const baseline = scoreRoundInternal(input);
  assert.equal(baseline.supported, true, `前提不成立：${baseline.reason}`);

  // 在**只有本模块读取**的 squareViews 里注入一个抛错的视图属性：这是在基线之后才发生的实现侧异常。
  const evilView = {};
  Object.defineProperty(evilView, 'photoId', {
    enumerable: true,
    get() { throw new Error('injected-fault-squareviews'); },
  });
  const squareViews = [evilView, ...input.squareViews.slice(1)];

  assert.throws(
    () => scoreRoundHypothesis({ ...input, squareViews }),
    /injected-fault-squareviews/,
    '实现侧异常必须向上传播，不得退回旧支持',
  );
});

test('注入抛错：基线本应「普通弃权」时绝不静默吞掉，而是把异常抛给调用方', () => {
  const input = buildInput({ realTruth: 'round' });
  // 坏掉的投影函数：21-C 自己会兜底成 invalid-input（一种普通弃权）。
  const evilGrid = { ...input.grid, projectVoxelToView() { throw new Error('injected-fault-grid'); } };
  const evilInput = { ...input, grid: evilGrid };
  assert.equal(scoreRoundInternal(evilInput).reason, 'invalid-input', '前提：基线会弃权');

  assert.throws(
    () => scoreRoundHypothesis(evilInput),
    /injected-fault-grid/,
    '实现侧异常必须向上传播，不得退回普通弃权',
  );
});

test('没有渲染图时原样返回基线（保留旧支持或弃权）', () => {
  const input = buildInput({ realTruth: 'round' });
  const baseline = scoreRoundInternal(input);
  const noRender = scoreRoundHypothesis({ ...input, squareViews: [], roundViews: [] });
  assert.deepEqual(noRender, baseline);
  assert.equal(noRender.hypothesis, undefined);
});
