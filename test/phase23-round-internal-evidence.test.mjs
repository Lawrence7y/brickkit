/**
 * Phase 23-B：`tools/round-internal-evidence.mjs` 的合成像素测试。
 *
 * 诚实声明：这里的「照片」是本文件用**同一套正交相机**把模型真实几何逐像素求交画出来的 RGB +
 * 二值掩膜（含明暗、圆件真实外径 0.48、中心凸点的立体剪影），不是实拍，也不构成任何准确率证据。
 * 它只验证判据的**行为**：
 *   · 真实 RGB 上的圆弧能被两个非共线特写视图各自独立证实（哪怕掩膜角隙全被下层填死）；
 *   · 方板 / 直缝 / 单个角点 / 凸点 / 无纹理 / 画幅截断都不产生支持；
 *   · 共线视图、前方遮挡、画幅截断、无 RGB、非特写一律不投票；
 *   · 一颗可见圆板推不动整组：整组支持要每颗各自的充分证据；
 *   · 外部强反证与内部强反证都阻止支持；输入不被修改、结果确定、可 JSON 序列化。
 *
 * 目录用仓库里的真实 `catalog/parts.json` + `catalog/colors.json`（不做任何改动）。
 * 「照片」的颜色来自本文件的渲染器，判据端只看到 `view.colorImg` + `view.mask` + 真实投影。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { partBoxes } from '../src/core/collision/boxes.js';
import { scoreRoundInternal } from '../tools/round-internal-evidence.mjs';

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

const PLATE_RGB = [204, 60, 50];   // 候选件（红）
const BASE_RGB = [40, 90, 200];    // 支撑 / 下层（蓝）
const OTHER_RGB = [0, 133, 43];    // 另一块下层（绿），用来造「直缝」
const LIGHT = unit([0.35, 0.86, 0.37]);

function unit(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
}

// ───────────────────────── 合成相机与「照片」─────────────────────────

/** 正交相机：`az`/`el` 度；视线中心的基向量与 `makeRetakeCamera` 同口径（roll=0）。 */
function basis(az, el) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  return { dir: [sa * ce, se, ca * ce], u: [ca, 0, -sa], v: [-sa * se, ce, -ca * se] };
}

/**
 * 网格相机 `{cx,cy,cz,hw,hh,dir,u_axis,v_axis}`。相机中心沿视线推到场景之外：正交投影下
 * 与「把中心放在目标点」完全等价（沿 dir 平移不改变 ndc），但能保证整幅画面都在前方。
 */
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

/** 与 `src/core/visual-hull.js` 的 `projectVoxelToView`（alignMode 'ndc'）同一映射。 */
function projectIn(cam, w, h, p) {
  const dx = p[0] - cam.cx, dy = p[1] - cam.cy, dz = p[2] - cam.cz;
  const xc = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
  const yc = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
  return [(xc / cam.hw + 1) * 0.5 * (w - 1), (1 - yc / cam.hh) * 0.5 * (h - 1)];
}

/**
 * 「照片」的真实几何：普通件按 `partBoxes`，圆件按**圆柱**（真实半径 0.48），凸点单独建圆柱。
 * 透明件不参与渲染（它不留可判读的实体外形），与真实照片一致。
 */
function truthShapes(parts, colorOf, studs, studR = TRUTH_STUD_R) {
  const out = [];
  for (const part of parts) {
    const def = CATALOG.parts[part.part];
    assert.ok(def, `真实目录缺少 ${part.part}`);
    const rgb = colorOf(part);
    if (!rgb) continue;   // 透明件
    if (def.kind === 'round' && def.size[0] === def.size[1]) {
      const s = def.size[0];
      out.push({
        kind: 'cyl', cx: part.at[0] + s / 2, cz: part.at[2] + s / 2, r: TRUTH_ROUND_R * s,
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
      kind: 'cyl', cx: x + 0.5, cz: z + 0.5, r: studR,
      y0: y * PLATE, y1: y * PLATE + TRUTH_STUD_H, rgb: [0, 0, 0], stud: true,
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

/** 圆柱求交：入口是端面还是柱面决定法向（决定明暗），端面约束更紧时不能报柱面法向。 */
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

/** 画一张真实感的正交照片：真实几何 + 明暗；背景透明（alpha 0，与真实渲染一致）。 */
function renderView({ cam, w = W, h = H, parts, colorOf, studs, studR, closeup = false, zoom = 1, photoId }) {
  const shapes = truthShapes(parts, colorOf, studs, studR);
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
      let best = null;
      let bestShape = null;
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

// ───────────────────────── 模型与候选 ─────────────────────────

const part = (id, partId, at, color = 4) => ({ id, part: String(partId), at, rot: 0, color });
const modelOf = (...parts) => ({ parts });
const physicalOk = { valid: true, reasons: [] };
const DIMS = { xStuds: 8, yPlates: 10, zStuds: 6 };

/** 说「照片里的颜色」：候选件红，其余按 id 指定；返回 `null` 表示透明（不渲染）。 */
const colorMap = (map) => (p) => (map[p.id] === null ? null : (map[p.id] ?? BASE_RGB));

const roundCand = (before, after, removedIds, addedIds) => ({
  id: 'round-1', kind: 'round', model: after, removedIds, addedIds, physical: physicalOk,
});

const targetOf = (at) => [at[0] + 0.5, (at[1] + 1) * PLATE, at[2] + 0.5];

/** 两个非共线特写机位（35° / 305°，仰角 40°），窗口 2.2 格半幅。 */
function closeupPair(at, { hw = 2.2, el = 40, ids = ['cu-a', 'cu-b'] } = {}) {
  const target = targetOf(at);
  return [
    { ...makeCam({ az: 35, el, hw, target }), photoId: ids[0] },
    { ...makeCam({ az: 305, el, hw, target }), photoId: ids[1] },
  ];
}

/** 三个 120° 分开的特写机位（用于整组；真实规划的三张也不会都在同一半球）。 */
function closeupTrio(at, { hw = 3.4, el = 45 } = {}) {
  const target = targetOf(at);
  return [35, 155, 275].map((az, i) => ({ ...makeCam({ az, el, hw, target }), photoId: `cu-${i}` }));
}

const shoot = (cams, parts, colorOf, studs, extra = {}) => cams.map((c) => renderView({
  ...c, parts, colorOf, studs, closeup: true, ...extra,
}));

// ───────────────────────── 基本场景 ─────────────────────────
// 一块 2×4 底板（蓝）+ 顶上一格 1×1 板（方板假设）或一颗 4073（圆板假设）。
const BASE_2X4 = part('b0', 3020, [0, 4, 0]);
const ONE_CELL = [1, 5, 1];
const BEFORE_ONE = modelOf(BASE_2X4, part('q0', 3024, ONE_CELL));
const AFTER_ONE = modelOf(BASE_2X4, part('q0', 4073, ONE_CELL));
const CAND_ONE = roundCand(BEFORE_ONE, AFTER_ONE, ['q0'], ['q0']);
const COLORS_ONE = colorMap({ q0: PLATE_RGB, b0: BASE_RGB });
const STUDS_ONE = [[1, 6, 1]];

const gridOf = (views) => makeGrid(DIMS, views);
const scoreOne = (views, input = {}) => scoreRoundInternal({
  model: BEFORE_ONE, candidate: CAND_ONE, catalog: CATALOG,
  grid: gridOf(views), ...input,
});

// ───────────────────────── 正例 ─────────────────────────

test('真实 RGB 圆弧：两个非共线特写各自独立证实圆板 → 内部支持', () => {
  const cams = closeupPair(ONE_CELL);
  const views = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE);
  const result = scoreOne(views);

  // 外部（掩膜角隙）在这个场景里被下层填死 → 结论只能来自内部证据。
  assert.equal(result.supported, true, `${result.reason} / ${JSON.stringify(result.internal)}`);
  assert.equal(result.reason, 'internal-supported');
  assert.deepEqual([...result.evidence].sort(), ['cu-a', 'cu-b']);
  assert.ok(result.score > 0 && result.score <= 1, String(result.score));
  assert.equal(result.internal.state, 'supports');
  assert.equal(result.internal.cells.total, 1);
  assert.equal(result.internal.cells.proven, 1);

  for (const id of ['cu-a', 'cu-b']) {
    const view = result.views.find((v) => v.photoId === id);
    assert.ok(view, id);
    assert.equal(view.state, 'supports', `${id}: ${JSON.stringify(view)}`);
    const internal = view.internal;
    assert.equal(internal.state, 'supports', `${id}: ${JSON.stringify(internal)}`);
    assert.ok(internal.support >= 3, `${id} support=${internal.support}`);
    assert.equal(internal.contra, 0, `${id}`);
    const cell = internal.cells[0];
    assert.equal(cell.proven, true, `${id}: ${JSON.stringify(cell)}`);
    assert.ok(cell.radius >= 0.42 && cell.radius <= 0.56, `${id} radius=${cell.radius}`);
    assert.ok(cell.runSpan >= 90, `${id} runSpan=${cell.runSpan}`);
    assert.ok(cell.diffArcsInRun >= 2, `${id} diffArcs=${cell.diffArcsInRun}`);
    // 中心凸点的立体剪影挡住了远侧的一段板顶：那些方向必须是「不可测」，不是证据。
    assert.ok(internal.skipped.occluded > 0, `${id}: ${JSON.stringify(internal.skipped)}`);
  }
  // 基线外部读数被保留在视图的旧字段里（没有改成内部数字）。
  for (const view of result.views) {
    assert.equal(typeof view.measured, 'number');
    assert.equal(view.measured, 0, `${view.photoId} 外部角隙应当不可测`);
  }
});

test('完整方板：同两个机位只得到短弧，凑不出 90° 圆弧 → 不支持（也不误判为支持）', () => {
  const cams = closeupPair(ONE_CELL);
  const views = shoot(cams, BEFORE_ONE.parts, COLORS_ONE, STUDS_ONE);
  const result = scoreOne(views);
  assert.equal(result.supported, false, result.reason);
  assert.notEqual(result.internal.state, 'supports');
  for (const view of result.views) {
    const internal = view.internal;
    assert.notEqual(internal.state, 'supports', `${view.photoId}`);
    if (!internal.cells.length) continue;
    const cell = internal.cells[0];
    assert.equal(cell.proven, false, `${view.photoId}: ${JSON.stringify(cell)}`);
    // 方板的对角方向**没有**圆半径处的边界（顶面一直铺到 0.707）→ 曲率证据永远凑不齐：
    // 要么连续弧段不够长，要么段内差异带弧不足 2 条（这两种都写进 reason）。
    assert.ok((cell.diffArcsInRun ?? 0) < 2 || (cell.runSpan ?? 0) < 90,
      `${view.photoId}: ${JSON.stringify(cell)}`);
  }
});

test('中心凸点不参与弧线判定：换成 0.38 格的大凸点也拿不到支持', () => {
  const cams = closeupPair(ONE_CELL);
  // 「照片」里给这颗圆板/方板一个明显更大的中心凸点（0.38 格，仍在 0.42 的半径窗外侧之内）。
  const bumpViews = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE, { studR: 0.38 });
  const bump = scoreOne(bumpViews);
  assert.equal(bump.supported, false, `${bump.reason} ${JSON.stringify(bump.internal)}`);
  assert.notEqual(bump.internal.state, 'supports');
  for (const view of bump.views) {
    const internal = view.internal;
    assert.notEqual(internal.state, 'supports', view.photoId);
    for (const cell of internal.cells) {
      assert.equal(cell.proven, false, `${view.photoId}: ${JSON.stringify(cell)}`);
      // 被当成「弧」的边界半径必须都落在圆板外半径窗内（0.42 起）：凸点的亮环不算弧。
      if (cell.arcRadiusMin !== undefined) {
        assert.ok(cell.arcRadiusMin >= 0.42, `${view.photoId} arcRadiusMin=${cell.arcRadiusMin}`);
      }
    }
  }

  // 对照：同一批机位、正常凸点时是支持的 —— 说明「不支持」来自凸点，而不是机位变差。
  const normal = scoreOne(shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE));
  assert.equal(normal.supported, true, normal.reason);
});

// ───────────────────────── 反证 ─────────────────────────

test('方板悬挑（角下无实体）→ 内部强反证：顶面一直铺到圆半径之外', () => {
  // 1×2 砖只托住 2×4 板的一端，其余格悬空 → 角下真的没有实体。
  const support = part('s0', 3004, [0, 2, 0]);
  const before = modelOf(support, part('p0', 3020, [0, 5, 0]));
  const rounds = [];
  for (let z = 0; z < 2; z++) {
    for (let x = 0; x < 4; x++) rounds.push(part(`r${x}_${z}`, 4073, [x, 5, z]));
  }
  const after = modelOf(support, ...rounds);
  const candidate = roundCand(before, after, ['p0'], rounds.map((p) => p.id));
  const colors = colorMap({ p0: PLATE_RGB, s0: BASE_RGB });
  for (const p of rounds) colors(p);   // 圆板也走默认（红）：这里只关心方板的现实
  const colorOf = (p) => (p.id === 's0' ? BASE_RGB : PLATE_RGB);
  const cams = closeupPair([2, 5, 1], { hw: 2.6 });
  const views = shoot(cams, before.parts, colorOf, [[2, 6, 1], [3, 6, 1]]);
  const result = scoreRoundInternal({
    model: before, candidate, catalog: CATALOG, grid: gridOf(views),
  });
  assert.equal(result.supported, false);
  assert.equal(result.internal.state, 'contradicts', JSON.stringify(result.internal));
  const contraViews = result.views.filter((v) => v.internal?.state === 'contradicts');
  assert.ok(contraViews.length >= 1, JSON.stringify(result.views.map((v) => v.internal?.state)));
  const cells = contraViews[0].internal.cells.filter((c) => c.contraPairs > 0);
  assert.ok(cells.length >= 1, JSON.stringify(contraViews[0].internal.cells));
  // 外部强反证同样成立（角隙被方板填满）：两条证据都指向同一个结论。
  assert.equal(result.reason, 'silhouette-mismatch');
  assert.ok(result.views.some((v) => v.state === 'contradicts'));
});

test('内部强反证单独也拦得住：外部仅被「对照缺失」判为不可用时仍是否决', () => {
  // 同一块悬挑方板，但改变区附近放一个**透明**保留件：基线的「不变实体对照」读不到它
  // （内侧本该前景却读到背景）→ 外部整条机位判 control-missing，只有内部证据在说话。
  const support = part('s0', 3004, [0, 2, 0]);
  const before = modelOf(support, part('p0', 3020, [0, 5, 0]), part('t0', 3024, [3, 5, 2], 47));
  const rounds = [];
  for (let z = 0; z < 2; z++) {
    for (let x = 0; x < 4; x++) rounds.push(part(`r${x}_${z}`, 4073, [x, 5, z]));
  }
  const after = modelOf(support, ...rounds, part('t0', 3024, [3, 5, 2], 47));
  const candidate = roundCand(before, after, ['p0'], rounds.map((p) => p.id));
  const colorOf = (p) => (p.id === 't0' ? null : (p.id === 's0' ? BASE_RGB : PLATE_RGB));
  const cams = closeupPair([2, 5, 1], { hw: 2.6 });
  const views = shoot(cams, before.parts, colorOf, [[2, 6, 1], [3, 6, 1]]);
  const result = scoreRoundInternal({
    model: before, candidate, catalog: CATALOG, grid: gridOf(views),
  });
  assert.equal(result.supported, false);
  // 外部在这些机位上没有可归因的角隙读数（对照缺失），内部却读到了「表面一直铺过去」。
  const withInternal = result.views.filter((v) => v.internal?.state === 'contradicts');
  assert.ok(withInternal.length >= 1, JSON.stringify(result.views.map((v) => ({
    id: v.photoId, st: v.state, r: v.reason, int: v.internal?.state,
  }))));
  assert.equal(result.reason, 'internal-silhouette-mismatch', JSON.stringify(result.internal));
});

// ───────────────────────── 直缝 / 无纹理 / 无圆板 ─────────────────────────

test('直缝（一条直线）不产生支持：格内没有圆板，下层两块不同色的板在 0.5 格处接缝', () => {
  // 下层：z 0..1 蓝、z 1..2 绿，接缝正好在格心 -z 方向 0.5 格处；格内没有圆板。
  const before = modelOf(
    part('b0', 3023, [1, 4, 0]), part('b1', 3023, [1, 4, 1], 2), part('q0', 3024, ONE_CELL),
  );
  const after = modelOf(
    part('b0', 3023, [1, 4, 0]), part('b1', 3023, [1, 4, 1], 2), part('q0', 4073, ONE_CELL),
  );
  const candidate = roundCand(before, after, ['q0'], ['q0']);
  const colorOf = (p) => (p.id === 'q0' ? PLATE_RGB : (p.id === 'b1' ? OTHER_RGB : BASE_RGB));
  // 现实：格内什么都没有（方板与圆板都不在），只有下层接缝。
  const cams = closeupPair(ONE_CELL);
  const views = shoot(cams, [part('b0', 3023, [1, 4, 0]), part('b1', 3023, [1, 4, 1], 2)], colorOf, []);
  const result = scoreRoundInternal({
    model: before, candidate, catalog: CATALOG, grid: gridOf(views),
  });
  assert.equal(result.supported, false);
  for (const view of result.views) {
    const internal = view.internal;
    assert.ok(internal, view.photoId);
    assert.notEqual(internal.state, 'supports', view.photoId);
    for (const cell of internal.cells) {
      assert.equal(cell.proven, false, `${view.photoId}: ${JSON.stringify(cell)}`);
      // 一条直线与格心的距离是 d 时，窗内只覆盖 ±acos(d/0.56) ≤ 42° —— 永远到不了 90°。
      assert.ok((cell.runSpan ?? 0) < 90, `${view.photoId} 直缝只能凑出短弧，实际 ${cell.runSpan}`);
    }
  }
});

test('无纹理（整幅一个颜色 / 全空）不产生支持，只记弱诊断', () => {
  const cams = closeupPair(ONE_CELL);
  const views = cams.map((c) => renderView({
    ...c, parts: [], colorOf: COLORS_ONE, studs: [], closeup: true,
  }));
  const result = scoreOne(views);
  assert.equal(result.supported, false);
  for (const view of result.views) {
    const internal = view.internal;
    assert.equal(internal.measured, 0, view.photoId);
    assert.ok(['no-texture', 'unregistered', 'no-contrast'].includes(internal.reason),
      `${view.photoId}: ${internal.reason}`);
    assert.notEqual(internal.state, 'supports');
  }
});

// ───────────────────────── 机位独立性 / 遮挡 / 裁切 ─────────────────────────

test('共线机位不是两条独立证据：同一方向的两个特写只算一条', () => {
  const cams = closeupPair(ONE_CELL, { ids: ['cu-a', 'cu-a2'] });
  const twin = { ...cams[0], cam: { ...cams[0].cam }, photoId: 'cu-a2' };   // 与 cu-a 完全同方向
  const views = shoot([cams[0], twin], AFTER_ONE.parts, COLORS_ONE, STUDS_ONE);
  const result = scoreOne(views);
  assert.equal(result.supported, false);
  assert.equal(result.internal.cells.proven, 0, JSON.stringify(result.internal));
  assert.match(result.internal.reason, /single-view|collinear|group-incomplete/);
});

test('前方遮挡绝不支持：格前立一堵砖墙把整格挡住 → 该格不可测', () => {
  const cams = closeupPair(ONE_CELL, { hw: 2.6 });
  // 底板加长到 z 0..4，然后在这格前面（+z 侧，两个机位都在 +z 半球）立一根 1×2 砖（高 3 片）。
  const base = [part('b0', 3020, [0, 4, 0]), part('b1', 3020, [0, 4, 2])];
  // 两层高的挡墙（真的在整格上方投下阴影），立在加长的底板上。
  const wall = [
    part('k0', 3004, [0, 5, 2]), part('k1', 3004, [1, 5, 2]),
    part('k2', 3004, [0, 8, 2]), part('k3', 3004, [1, 8, 2]),
  ];
  const beforeW = modelOf(...base, part('q0', 3024, ONE_CELL), ...wall);
  const afterW = modelOf(...base, part('q0', 4073, ONE_CELL), ...wall);
  const candidate = roundCand(beforeW, afterW, ['q0'], ['q0']);
  const colorOf = colorMap({
    q0: PLATE_RGB, b0: BASE_RGB, b1: BASE_RGB, k0: OTHER_RGB, k1: OTHER_RGB, k2: OTHER_RGB, k3: OTHER_RGB,
  });
  const views = shoot(cams, afterW.parts, colorOf, STUDS_ONE);
  const result = scoreRoundInternal({
    model: beforeW, candidate, catalog: CATALOG, grid: gridOf(views),
  });
  assert.equal(result.supported, false, `${result.reason} ${JSON.stringify(result.internal)}`);
  const occluded = result.views.reduce((n, v) => n + (v.internal?.skipped.occluded ?? 0), 0);
  assert.ok(occluded >= 24, `整格被挡时每个机位都应有大量方向不可测，实际 ${occluded}`);
  assert.equal(result.internal.cells.proven, 0, JSON.stringify(result.internal));
  for (const view of result.views) {
    assert.notEqual(view.internal.state, 'supports', view.photoId);
    for (const cell of view.internal.cells) {
      assert.equal(cell.proven, false, `${view.photoId}: ${JSON.stringify(cell)}`);
      assert.equal(cell.support, 0, `${view.photoId} 遮挡方向绝不能变成支持：${JSON.stringify(cell)}`);
    }
  }

  // 对照：同一批机位、不立墙时是支持的。
  const openViews = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE);
  const open = scoreOne(openViews);
  assert.equal(open.supported, true, open.reason);
});

test('画幅截断：出画的方向只记 out-of-frame，绝不当背景证据', () => {
  const cams = closeupPair(ONE_CELL, { hw: 0.6 });   // 极窄窗：格子大半在画外
  const views = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE);
  const result = scoreOne(views);
  assert.equal(result.supported, false);
  let oob = 0;
  for (const view of result.views) {
    const internal = view.internal;
    oob += internal.skipped.outOfFrame;
    assert.notEqual(internal.state, 'supports', view.photoId);
    for (const cell of internal.cells) {
      assert.equal(cell.proven, false, `${view.photoId}: ${JSON.stringify(cell)}`);
    }
  }
  assert.ok(oob > 0, '窄画幅应当有出画的方向');
});

// ───────────────────────── 多件：每颗各自充分证据 ─────────────────────────

/**
 * 2×4 共 8 颗圆板的整组场景（底板一块 2×4）。
 * 特征：同组相邻圆板的边缘只隔 0.04 格（彼此贴边），只有朝外的方向能测到圆弧 ——
 * 正好用来检验「不能把一颗可见圆板推成整组」。
 */
function groupScene(cols = 4, rows = 2) {
  const rounds = [];
  for (let z = 0; z < rows; z++) {
    for (let x = 0; x < cols; x++) rounds.push(part(`r${x}_${z}`, 4073, [x, 5, z]));
  }
  // 被替换的「一块整板」必须正好覆盖同样的格：1×1 / 1×2 / 2×2 / 2×3 / 2×4
  const plateId = cols === 1 && rows === 1 ? 3024
    : (cols * rows === 2 ? 3023 : (cols === 2 && rows === 2 ? 3022
      : (cols * rows === 6 ? 3021 : 3020)));
  const base = part('b0', 3020, [0, 4, 0]);
  const before = modelOf(base, part('p0', plateId, [0, 5, 0], 4));
  const after = modelOf(base, ...rounds);
  const candidate = roundCand(before, after, ['p0'], rounds.map((p) => p.id));
  const studs = rounds.map((p) => [p.at[0], 6, p.at[2]]);
  const colorOf = (p) => (p.id === 'b0' ? BASE_RGB : PLATE_RGB);
  const center = [cols / 2, 5, rows / 2];
  return { before, after, candidate, rounds, studs, colorOf, center };
}

test('整组 2 颗：每颗都要在 ≥2 个非共线特写里各自成立才算支持', () => {
  const { before, after, candidate, studs, colorOf, center } = groupScene(2, 1);
  const cams = closeupTrio([center[0], 5, center[2]], { hw: 2.8, el: 45 });
  const views = shoot(cams, after.parts, colorOf, studs);
  const result = scoreRoundInternal({
    model: before, candidate, catalog: CATALOG, grid: gridOf(views),
  });
  assert.equal(result.supported, true, `${result.reason} ${JSON.stringify(result.internal)}`);
  assert.equal(result.internal.state, 'supports', JSON.stringify(result.internal));
  assert.equal(result.internal.cells.total, 2);
  assert.equal(result.internal.cells.proven, 2, JSON.stringify(result.internal));
  for (const id of ['cu-0', 'cu-1', 'cu-2']) {
    assert.ok(result.evidence.includes(id), `${id} 应当在证据里：${result.evidence}`);
  }
});

test('整组 2 颗但有一颗被挡住 → 整组不自动支持（一颗推不动整组）', () => {
  const { before, after, candidate, studs, colorOf, center } = groupScene(2, 1);
  const cams = closeupTrio([center[0], 5, center[2]], { hw: 2.8, el: 45 });
  const views = shoot(cams, after.parts, colorOf, studs);
  // 一格顶上压一颗 1×1 砖：那一格的顶面完全被挡住（两个模型都包含这件保留件）。
  const blocker = part('k0', 3005, [1, 6, 1]);
  const beforeBlocked = modelOf(...before.parts, blocker);
  const afterBlocked = modelOf(...after.parts, blocker);
  const candidateBlocked = roundCand(beforeBlocked, afterBlocked, ['p0'], candidate.addedIds);
  const viewsBlocked = shoot(cams, afterBlocked.parts, colorOf, studs);
  const blocked = scoreRoundInternal({
    model: beforeBlocked, candidate: candidateBlocked, catalog: CATALOG, grid: gridOf(viewsBlocked),
  });
  assert.equal(blocked.supported, false, JSON.stringify(blocked.internal));
  assert.ok(blocked.internal.cells.proven < 2, JSON.stringify(blocked.internal));
  assert.equal(blocked.internal.cells.total, 2);
  // 同一批机位、没有挡件时是支持的：证明「不支持」来自那颗缺失的独立证据。
  const open = scoreRoundInternal({
    model: before, candidate, catalog: CATALOG, grid: gridOf(views),
  });
  assert.equal(open.supported, true, open.reason);
});

test('密集整组（2×4 共 8 颗）：内部证据只够证明一部分 → 内部弃权，不冒充整组支持', () => {
  // 贴合在一起的同色圆板，边缘只隔两条侧壁，内部纹理在相邻边界上本就几乎不可分；
  // 逐颗都要「自己的 ≥2 个非共线视图」时自然凑不齐 —— 这是「一颗推不动整组」的直接后果：
  // 内部证据对密集整组只会弃权（顶层的支持若出现，只能来自外部掩膜证据）。
  const { before, after, candidate, studs, colorOf } = groupScene(4, 2);
  const cams = closeupTrio([2, 5, 1], { hw: 3.4, el: 45 });
  const views = shoot(cams, after.parts, colorOf, studs);
  const result = scoreRoundInternal({
    model: before, candidate, catalog: CATALOG, grid: gridOf(views),
  });
  assert.equal(result.internal.cells.total, 8);
  assert.notEqual(result.internal.state, 'supports', JSON.stringify(result.internal));
  assert.ok(result.internal.cells.proven < 8, JSON.stringify(result.internal));
  if (result.supported) {
    assert.equal(result.reason, 'supported', '密集整组的支持只能来自外部掩膜证据，不能是 internal-supported');
  }
});

test('内部不可靠只作弱诊断：特写缺 RGB 时外部支持照旧通过（内部只做加法）', () => {
  // 一根 1×1 砖柱托着顶上一格：角隙背面是空的 → 基线的掩膜角隙能读到背景并支持。
  const pillar = part('c0', 3005, [1, 1, 1]);
  const cell = [1, 4, 1];
  const before = modelOf(pillar, part('q0', 3024, cell));
  const after = modelOf(pillar, part('q0', 4073, cell));
  const candidate = roundCand(before, after, ['q0'], ['q0']);
  const colorOf = colorMap({ q0: PLATE_RGB, c0: BASE_RGB });
  const cams = closeupPair(cell, { hw: 2.2, el: 35 });
  const views = shoot(cams, after.parts, colorOf, [[1, 5, 1]]).map((v) => {
    const copy = { ...v };
    delete copy.colorImg;       // 真实 RGB 缺失：内部轮廓测不了
    return copy;
  });
  const result = scoreRoundInternal({
    model: before, candidate, catalog: CATALOG, grid: gridOf(views),
  });
  assert.equal(result.supported, true, `${result.reason} ${JSON.stringify(result.internal)}`);
  assert.equal(result.reason, 'supported', '结论必须来自外部基线，而不是内部');
  assert.equal(result.internal.state, 'unusable');
  for (const view of result.views) {
    assert.equal(view.internal.state, 'unusable', view.photoId);
    assert.equal(view.internal.reason, 'no-rgb', view.photoId);
    assert.equal(view.internal.measured, 0, view.photoId);
  }
  assert.deepEqual([...result.evidence].sort(), ['cu-a', 'cu-b']);
});

test('RGB（stride 3，无 alpha）也能测：背景是浅灰实体色而不是透明', () => {
  const cams = closeupPair(ONE_CELL);
  const views = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE).map((v) => {
    const rgb = new Uint8Array(v.w * v.h * 3);
    for (let i = 0; i < v.w * v.h; i++) {
      const fg = v.colorImg[i * 4 + 3] > 8;
      rgb[i * 3] = fg ? v.colorImg[i * 4] : 245;
      rgb[i * 3 + 1] = fg ? v.colorImg[i * 4 + 1] : 245;
      rgb[i * 3 + 2] = fg ? v.colorImg[i * 4 + 2] : 246;
    }
    return { ...v, colorImg: rgb };
  });
  const result = scoreOne(views);
  assert.equal(result.supported, true, `${result.reason} ${JSON.stringify(result.internal)}`);
  assert.equal(result.internal.state, 'supports');
  for (const view of result.views) {
    assert.equal(view.internal.state, 'supports', `${view.photoId}: ${JSON.stringify(view.internal)}`);
    assert.ok(view.internal.cells[0].radius >= 0.42, `${view.photoId}`);
  }
});

// ───────────────────────── 合同面 / 特写标记 / RGB ─────────────────────────

test('非特写视图不做内部测量；特写缺 RGB 或整幅无纹理只记不可用', () => {
  const cams = closeupPair(ONE_CELL);
  const [plainA, plainB] = cams.map((c) => {
    const view = renderView({ ...c, parts: AFTER_ONE.parts, colorOf: COLORS_ONE, studs: STUDS_ONE });
    delete view.closeup;
    return view;
  });
  const result = scoreOne([plainA, plainB]);
  assert.equal(result.supported, false);
  for (const view of result.views) {
    assert.equal(view.internal.state, 'unusable', view.photoId);
    assert.equal(view.internal.reason, 'not-closeup', view.photoId);
    assert.equal(view.internal.measured, 0);
  }

  const noRgb = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE).map((v) => {
    const copy = { ...v };
    delete copy.colorImg;
    return copy;
  });
  const noRgbResult = scoreOne(noRgb);
  assert.equal(noRgbResult.supported, false);
  for (const view of noRgbResult.views) assert.equal(view.internal.reason, 'no-rgb', view.photoId);
});

test('合同字段完整：{supported,score∈[0,1],reason,evidence,views[].internal}', () => {
  const cams = closeupPair(ONE_CELL);
  const views = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE);
  const result = scoreOne(views);
  assert.equal(typeof result.supported, 'boolean');
  assert.ok(Number.isFinite(result.score) && result.score >= 0 && result.score <= 1);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.trim().length > 0);
  assert.ok(Array.isArray(result.evidence));
  assert.ok(Array.isArray(result.views) && result.views.length === 2);
  const ids = new Set(views.map((v) => v.photoId));
  for (const id of result.evidence) assert.ok(ids.has(id), String(id));
  for (const view of result.views) {
    assert.equal(typeof view.state, 'string');
    assert.equal(typeof view.reason, 'string');
    for (const key of ['measured', 'support', 'contra']) {
      assert.equal(typeof view[key], 'number', `${view.photoId}.${key}`);
    }
    assert.deepEqual(
      Object.keys(view.internal).filter((k) => ['state', 'reason', 'measured', 'support', 'contra'].includes(k)).sort(),
      ['contra', 'measured', 'reason', 'state', 'support'],
    );
  }
  // 顶层 supported=true 时不能有任何视角 state=contradicts（下游会当自相矛盾拒绝）。
  if (result.supported) assert.ok(!result.views.some((v) => v.state === 'contradicts'));
});

test('合同拒绝面原样来自基线：物理不合格 / 透明候选 / 未换整组 都不进入内部测量', () => {
  const cams = closeupPair(ONE_CELL);
  const views = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE);
  const grid = gridOf(views);

  const invalidPhysical = scoreRoundInternal({
    model: BEFORE_ONE, catalog: CATALOG, grid,
    candidate: { ...CAND_ONE, physical: { valid: false, reasons: ['overlap-plate'] } },
  });
  assert.equal(invalidPhysical.supported, false);
  assert.match(invalidPhysical.reason, /^physical-invalid: overlap-plate$/);
  assert.equal(invalidPhysical.internal, undefined, '合同拒绝时不得伪造内部读数');

  const transparentRound = modelOf(BASE_2X4, part('q0', 4073, ONE_CELL, 47));
  const transparent = scoreRoundInternal({
    model: BEFORE_ONE, catalog: CATALOG, grid,
    candidate: roundCand(BEFORE_ONE, transparentRound, ['q0'], ['q0']),
  });
  assert.equal(transparent.reason, 'transparent-part');
  assert.equal(transparent.internal, undefined);

  // 只换了半个格组（2×4 板只换 4 颗）：不是逐格替换，内部也不越权。
  const rounds4 = [0, 1, 2, 3].map((x) => part(`r${x}`, 4073, [x, 5, 0]));
  const before2x4 = modelOf(part('b0', 3020, [0, 4, 0]), part('p0', 3020, [0, 5, 0]));
  const after4 = modelOf(part('b0', 3020, [0, 4, 0]), ...rounds4);
  const partial = scoreRoundInternal({
    model: before2x4, catalog: CATALOG, grid,
    candidate: roundCand(before2x4, after4, ['p0'], rounds4.map((p) => p.id)),
  });
  assert.equal(partial.reason, 'not-round-substitution');
  assert.equal(partial.internal, undefined);
});

test('稳定、不改输入、可 JSON 序列化', () => {
  const cams = closeupPair(ONE_CELL);
  const views = shoot(cams, AFTER_ONE.parts, COLORS_ONE, STUDS_ONE);
  const grid = gridOf(views);
  const input = { model: BEFORE_ONE, candidate: CAND_ONE, catalog: CATALOG, grid };
  const before = JSON.stringify({ model: input.model, candidate: input.candidate });
  const maskSum = views.map((v) => `${v.photoId}:${v.mask.reduce((a, x) => a + x, 0)}:${v.colorImg.length}`);

  const first = scoreRoundInternal(input);
  const second = scoreRoundInternal(input);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify({ model: input.model, candidate: input.candidate }), before);
  assert.deepEqual(views.map((v) => `${v.photoId}:${v.mask.reduce((a, x) => a + x, 0)}:${v.colorImg.length}`), maskSum);
  assert.equal(grid.get(0, 0, 0), false);
  const roundtrip = JSON.parse(JSON.stringify(first));
  assert.equal(roundtrip.reason, first.reason);
  assert.deepEqual(roundtrip.evidence.sort(), first.evidence.slice().sort());
});
