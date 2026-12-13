/**
 * Phase 21-A：`tools/round-evidence.mjs` 的合成像素测试。
 *
 * 诚实声明：这里的「照片」是本文件用**同一套正交相机**把模型真实几何逐像素射线求交画出来的掩膜，
 * 不是实拍，也不构成任何准确率证据。它只验证判据的**行为**：
 *   · 清晰圆板（1 颗 / 8 颗）能被两个非共线机位独立证实；
 *   · 完整方板是强反证，一票否决（哪怕同一张照片里也有支持的角）；
 *   · 噪声只会让读数变成 `null`（略过），不会变成反证；
 *   · 共线机位、分辨率不足、前方遮挡、后方填充（紧邻下层）、全背景、整体错位一律保守拒绝；
 *   · 输入不被修改、结果确定、可 JSON 序列化。
 *
 * 关键：照片渲染把 4073 画成**圆**（半径 0.48 格，≈真实外径 0.96），方板照 `partBoxes` 的整格
 * 矩形画。所以「圆板正例」本身就证明了工具没有把名义 1×1 外接盒当圆实体 —— 若它那样做，角隙
 * 会被判成前景并直接变成反证。
 *
 * 目录用仓库里的真实 `catalog/parts.json` + `catalog/colors.json`（不做任何改动）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { partBoxes } from '../src/core/collision/boxes.js';
import { scoreRoundEvidence } from '../tools/round-evidence.mjs';

const readJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const CATALOG = {
  parts: readJson('../catalog/parts.json').parts,
  colors: readJson('../catalog/colors.json').colors,
};

const PLATE = 0.4;
const W = 300;
const H = 300;
const TRUTH_ROUND_R = 0.48;   // 「照片」里 4073 的真实外径 ≈0.96 格（比工具假设的标称 0.5 略小）

// ───────────────────────── 合成相机与「照片」─────────────────────────

const unit = (v) => {
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
};
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];

/** 正交相机：`az`（从 +x 起的水平方位角，度）/ `el`（仰角，度）；`dir` 从物体指向相机。 */
function camera(photoId, az, el, scale) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  const dir = unit([Math.cos(e) * Math.cos(a), Math.sin(e), Math.cos(e) * Math.sin(a)]);
  const up = Math.abs(dir[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
  const u = unit(cross(up, dir));
  const v = unit(cross(dir, u));
  return { photoId, dir, u, v, scale };
}

const frameOf = (cam, dims, shift = [0, 0, 0]) => ({
  anchor: [dims.xStuds / 2 + shift[0], (dims.yPlates * PLATE) / 2 + shift[1], dims.zStuds / 2 + shift[2]],
  u: cam.u, v: cam.v, scale: cam.scale, w: W, h: H,
});

/** 世界点（y 已是世界长度）→ 像素。 */
function projectIn(frame, p) {
  const dx = p[0] - frame.anchor[0], dy = p[1] - frame.anchor[1], dz = p[2] - frame.anchor[2];
  return [
    frame.w / 2 + (dx * frame.u[0] + dy * frame.u[1] + dz * frame.u[2]) * frame.scale,
    frame.h / 2 - (dx * frame.v[0] + dy * frame.v[1] + dz * frame.v[2]) * frame.scale,
  ];
}

/**
 * 「真实几何」：普通件按 `partBoxes`（整格矩形），圆件按**圆柱**（格心 + 真实半径）。
 * 这是掩膜的真相 —— 与工具内部的标称 0.58 / 0.41 取样点相互独立。
 */
function truthShapes(parts) {
  const out = [];
  for (const part of parts) {
    const def = CATALOG.parts[part.part];
    assert.ok(def, `真实目录缺少 ${part.part}`);
    if (def.kind === 'round' && def.size[0] === def.size[1]) {
      const s = def.size[0];
      out.push({
        cyl: true,
        cx: part.at[0] + s / 2, cz: part.at[2] + s / 2, r: (TRUTH_ROUND_R * s),
        y0: part.at[1] * PLATE, y1: (part.at[1] + def.h) * PLATE,
      });
      continue;
    }
    for (const b of partBoxes(part, def)) {
      out.push({ cyl: false, lo: [b.x0, b.y0 * PLATE, b.z0], hi: [b.x1, b.y1 * PLATE, b.z1] });
    }
  }
  return out;
}

/** 形状（盒 / 圆柱）包围盒的 8 个角：正交投影的包围盒必须由全部 8 个角算，只用两个对角会漏掉整块区域。 */
const shapeCorners = (s) => {
  const lo = s.cyl ? [s.cx - s.r, s.y0, s.cz - s.r] : s.lo;
  const hi = s.cyl ? [s.cx + s.r, s.y1, s.cz + s.r] : s.hi;
  const out = [];
  for (let i = 0; i < 8; i++) out.push([i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]);
  return out;
};

/** 射线（起点 + 方向，方向已归一化）与真实形状求交。 */
function hitsShapes(base, dir, shapes, budgetGraph) {
  for (const s of shapes) {
    if (budgetGraph) budgetGraph.n += 1;
    if (s.cyl) {
      let ty0 = -Infinity, ty1 = Infinity;
      if (Math.abs(dir[1]) < 1e-12) {
        if (base[1] < s.y0 || base[1] > s.y1) continue;
      } else {
        const a = (s.y0 - base[1]) / dir[1], b = (s.y1 - base[1]) / dir[1];
        ty0 = Math.min(a, b); ty1 = Math.max(a, b);
      }
      const ox = base[0] - s.cx, oz = base[2] - s.cz;
      const dx = dir[0], dz = dir[2];
      const A = dx * dx + dz * dz;
      if (A < 1e-12) {
        if (ox * ox + oz * oz > s.r * s.r) continue;
        if (ty1 > 0 && Math.max(ty0, 0) <= ty1) return true;
        continue;
      }
      const B = 2 * (ox * dx + oz * dz);
      const C = ox * ox + oz * oz - s.r * s.r;
      const disc = B * B - 4 * A * C;
      if (disc < 0) continue;
      const root = Math.sqrt(disc);
      const t0 = (-B - root) / (2 * A), t1 = (-B + root) / (2 * A);
      if (Math.min(t1, ty1) > 0 && Math.max(t0, ty0) <= Math.min(t1, ty1)) return true;
      continue;
    }
    let t0 = -Infinity, t1 = Infinity;
    let miss = false;
    for (let i = 0; i < 3; i++) {
      const lo = s.lo[i], hi = s.hi[i];
      if (Math.abs(dir[i]) < 1e-12) {
        if (base[i] < lo - 1e-9 || base[i] > hi + 1e-9) { miss = true; break; }
        continue;
      }
      const ta = (lo - base[i]) / dir[i], tb = (hi - base[i]) / dir[i];
      t0 = Math.max(t0, Math.min(ta, tb));
      t1 = Math.min(t1, Math.max(ta, tb));
      if (t0 > t1) { miss = true; break; }
    }
    if (!miss && t1 > 0) return true;
  }
  return false;
}

/** 用 `reality` 的真实几何画一张掩膜（只画真实形状可能出现的像素区域，加速）。 */
function renderMask(reality, cam, dims, shift = [0, 0, 0]) {
  const frame = frameOf(cam, dims, shift);
  const shapes = truthShapes(reality.parts);
  const mask = new Uint8Array(W * H);
  if (!shapes.length) return { photoId: cam.photoId, w: W, h: H, mask, cam: { dir: cam.dir }, frame };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of shapes) {
    for (const c of shapeCorners(s)) {
      const p = projectIn(frame, c);
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
  }
  const x0 = Math.max(0, Math.floor(minX) - 2), x1 = Math.min(W - 1, Math.ceil(maxX) + 2);
  const y0 = Math.max(0, Math.floor(minY) - 2), y1 = Math.min(H - 1, Math.ceil(maxY) + 2);
  const back = [-cam.dir[0], -cam.dir[1], -cam.dir[2]];
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const uu = (px - W / 2) / cam.scale, vv = -(py - H / 2) / cam.scale;
      const base = [
        frame.anchor[0] + cam.u[0] * uu + cam.v[0] * vv,
        frame.anchor[1] + cam.u[1] * uu + cam.v[1] * vv,
        frame.anchor[2] + cam.u[2] * uu + cam.v[2] * vv,
      ];
      if (hitsShapes(base, back, shapes) || hitsShapes(base, cam.dir, shapes)) mask[py * W + px] = 1;
    }
  }
  return { photoId: cam.photoId, w: W, h: H, mask, cam: { dir: cam.dir }, frame };
}

/**
 * 诊断网格：每张「照片」用同一个相机把 `reality` 画成掩膜；`grid.get` 故意恒返回 false，
 * 用来证明判定**不是**拿原始整格占据当结论（只看两个完整模型 + 真实掩膜）。
 */
function makeGrid(dims, shots) {
  const grid = {
    xStuds: dims.xStuds, yPlates: dims.yPlates, zStuds: dims.zStuds,
    get: () => false,
    idx: (x, y, z) => (y * dims.zStuds + z) * dims.xStuds + x,
  };
  grid.colorViews = shots.map((shot) => (
    shot.mask ? shot : renderMask(shot.reality, shot.camera, dims, shot.shift)
  ));
  grid.projectVoxelToView = (vx, vy, vz, view, round = Math.round) => {
    const [px, py] = projectIn(view.frame, [vx, vy, vz]);
    return [round(px), round(py)];
  };
  return grid;
}

/** 真实几何的形状类对照（防止输入被改）。 */
const snapshotOf = (value) => JSON.stringify(value);

// ───────────────────────── 模型与候选 ─────────────────────────

const part = (id, partId, at, rot = 0, color = 4) => ({ id, part: String(partId), at, rot, color });
const modelOf = (...parts) => ({ parts });
const DIMS = { xStuds: 8, yPlates: 6, zStuds: 6 };

const physicalOk = { valid: true, reasons: [] };
// 与 tools/round-evidence.mjs 的对照门槛一致：不变实体前景对照合格点少于 3 个即判该机位不可用。
const MIN_CONTROL_REJECT = 3;

function roundCandidate(before, after, removedIds, addedIds) {
  return { id: 'round-1', kind: 'round', model: after, removedIds, addedIds, physical: physicalOk };
}

// 一块 2×4 板 + 四条 1×2 砖托底（托底砖同时当「邻近不变实体」对照）。
const SUPPORT = [
  part('s0', 3004, [0, 0, 0]), part('s1', 3004, [2, 0, 0]),
  part('s2', 3004, [0, 0, 1]), part('s3', 3004, [2, 0, 1]),
];
const PLATE_2X4 = part('p0', 3020, [0, 3, 0]);
const SQUARE_BOARD = modelOf(...SUPPORT, PLATE_2X4);
const ROUND_PARTS = [];
for (let z = 0; z < 2; z++) {
  for (let x = 0; x < 4; x++) ROUND_PARTS.push(part(`r${x}_${z}`, 4073, [x, 3, z]));
}
const ROUND_BOARD = modelOf(...SUPPORT, ...ROUND_PARTS);
const BOARD_CANDIDATE = roundCandidate(
  SQUARE_BOARD, ROUND_BOARD, ['p0'], ROUND_PARTS.map((p) => p.id),
);

// 方位角 45°/135°：两个机位对 2×4 板的四个外角各给出 2 个「掠射」角隙样本（见文件头说明）。
const AZ45 = camera('photo-45', 45, 20, 26);
const AZ135 = camera('photo-135', 135, 20, 26);

const shotsBoard = (reality, cameras = [AZ45, AZ135]) => cameras.map((c) => ({ camera: c, reality }));

const score = (input) => scoreRoundEvidence(input);

// ───────────────────────── 正例：清晰圆板 ─────────────────────────

test('清晰圆板：两个非共线机位各自证实角隙留空 → supported', () => {
  const grid = makeGrid(DIMS, shotsBoard(ROUND_BOARD));
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid });
  assert.equal(result.supported, true, result.reason);
  assert.equal(result.reason, 'supported');
  assert.ok(result.score > 0 && result.score <= 1, String(result.score));
  assert.deepEqual([...result.evidence].sort(), ['photo-135', 'photo-45']);
  assert.equal(result.views.length, 2);
  for (const view of result.views) {
    assert.equal(view.state, 'supports', `${view.photoId}: ${JSON.stringify(view)}`);
    assert.ok(view.measured >= 2, `${view.photoId} measured=${view.measured}`);
    assert.equal(view.support, view.measured);
    assert.equal(view.contra, 0);
    // 正对相机的两个角被投影压到 1–2 像素（本来就分不出圆/方）→ 只跳过那两个角。
    assert.ok(view.skipped.gapTooThin > 0, JSON.stringify(view.skipped));
    assert.ok(view.controls.ok >= 3, `${view.photoId} controls=${JSON.stringify(view.controls)}`);
    assert.ok(view.coverage > 0.06, `${view.photoId} coverage=${view.coverage}`);
  }
  // 8 颗里有 6 颗的角隙在掠射方向被前方的相邻圆板 / 自身柱面挡住：这是**不可测**，不是反证。
  assert.ok(result.views.every((v) => v.skipped.occluded > 0), '遮挡应当被记为不可测');
});

test('单颗圆板（1 颗 4073）同样可证；同一照片的方板假设不成立', () => {
  const dims = { xStuds: 8, yPlates: 8, zStuds: 6 };
  // 托底四条 1×2 砖 + 一根 1×1 砖柱；顶上那格放 1×1 板（方板假设）或 4073（圆板假设）。
  // 另外两件远处的 1×2 砖提供「邻近不变实体」对照（明暗标定未变，它们只当配准对照）。
  const base = [
    part('s0', 3004, [0, 0, 0]), part('s1', 3004, [2, 0, 0]),
    part('s2', 3004, [0, 0, 1]), part('s3', 3004, [2, 0, 1]),
  ];
  const extras = [part('e0', 3004, [4, 1, 0]), part('e1', 3004, [4, 1, 2])];
  const pillar = part('c0', 3005, [1, 1, 1]);
  const before = modelOf(...base, pillar, ...extras, part('q0', 3024, [1, 4, 1]));
  const after = modelOf(...base, pillar, ...extras, part('q0', 4073, [1, 4, 1]));
  const candidate = roundCandidate(before, after, ['q0'], ['q0']);
  // 角隙只有约 0.2 格宽：单颗这种小改动需要比大板更高的像面分辨率才测得干净（见 gapPixels 门槛）。
  const cameras = [camera('photo-a', 45, 20, 34), camera('photo-b', 315, 20, 34)];
  const shots = (reality) => cameras.map((c) => ({ camera: c, reality }));

  const result = score({ model: before, candidate, catalog: CATALOG, grid: makeGrid(dims, shots(after)) });
  assert.equal(result.supported, true, result.reason);
  assert.deepEqual([...result.evidence].sort(), ['photo-a', 'photo-b']);
  assert.ok(result.views.every((v) => v.measured === 2 && v.contra === 0), JSON.stringify(result.views));

  // 同一批机位、同样的方板模型 → 角隙被方板占据，强反证。
  const contra = score({ model: before, candidate, catalog: CATALOG, grid: makeGrid(dims, shots(before)) });
  assert.equal(contra.supported, false);
  assert.equal(contra.reason, 'silhouette-mismatch');
  assert.equal(contra.score, 0);
  assert.deepEqual(contra.evidence, []);
  assert.ok(contra.views.every((v) => v.contra === 2), JSON.stringify(contra.views));
});

// ───────────────────────── 反证 / 噪声 ─────────────────────────

test('完整方板：照片里角隙仍是实体 → 强反证一票否决', () => {
  const grid = makeGrid(DIMS, shotsBoard(SQUARE_BOARD));
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'silhouette-mismatch');
  assert.equal(result.score, 0);
  assert.ok(result.views.some((v) => v.state === 'contradicts' && v.contra > 0));
});

test('强反证压过部分支持：一半圆板一半方板的现实仍然否决', () => {
  // 现实：z=0 一排仍是方板（两块 1×2 板），z=1 一排是圆板。
  const mixed = modelOf(
    ...SUPPORT,
    part('m0', 3023, [0, 3, 0]), part('m1', 3023, [2, 3, 0]),
    ...ROUND_PARTS.filter((p) => p.at[2] === 1),
  );
  const grid = makeGrid(DIMS, shotsBoard(mixed));
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'silhouette-mismatch');
  // 同一视角确实同时读到了支持与反对：否决来自反证而不是「没测到」。
  assert.ok(result.views.some((v) => v.support > 0), '应当有正向样本');
  assert.ok(result.views.some((v) => v.contra > 0), '应当有反证样本');
});

test('噪声只会让读数变成不可判，不会变成反证', () => {
  const clean = renderMask(ROUND_BOARD, AZ45, DIMS);
  const noisy = { ...clean, mask: Uint8Array.from(clean.mask) };
  let seed = 2021;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  let flipped = 0;
  for (let i = 0; i < noisy.mask.length; i++) {
    if (rand() < 0.004) { noisy.mask[i] = noisy.mask[i] ? 0 : 1; ++flipped; }
  }
  assert.ok(flipped > 50, `噪声翻转数 ${flipped}`);
  const grid = makeGrid(DIMS, [noisy, { camera: AZ135, reality: ROUND_BOARD }]);
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid });
  // 0.4% 盐椒噪声会把个别角隙读数打成轮廓（null），于是这条机位只剩 1 个干净样本 → weak。
  // 关键性质：噪声**不会**被读成「方板仍在」的反证，也不会凭空凑够样本。
  assert.equal(result.supported, false, '单噪声机位不足以支持');
  assert.notEqual(result.reason, 'silhouette-mismatch');
  const view = result.views.find((v) => v.photoId === 'photo-45');
  assert.ok(view, JSON.stringify(result.views.map((v) => v.photoId)));
  assert.notEqual(view.state, 'contradicts');
  assert.equal(view.contra, 0);
  assert.ok(view.measured < 2, `噪声机位 measured=${view.measured}`);
  assert.ok(view.skipped.ambiguous + view.skipped.unregistered > 0, JSON.stringify(view.skipped));
});

// ───────────────────────── 机位独立性 / 分辨率 ─────────────────────────

test('单机位 / 共线机位都不算独立支持', () => {
  const one = score({
    model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG,
    grid: makeGrid(DIMS, shotsBoard(ROUND_BOARD, [AZ45])),
  });
  assert.equal(one.supported, false);
  assert.equal(one.reason, 'single-view-evidence');
  assert.deepEqual(one.evidence, ['photo-45'], '单个正支持机位仍然要列进 evidence');

  const twin = camera('photo-45b', 45, 20, 26);
  const collinear = score({
    model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG,
    grid: makeGrid(DIMS, shotsBoard(ROUND_BOARD, [AZ45, twin])),
  });
  assert.equal(collinear.supported, false);
  assert.equal(collinear.reason, 'collinear-views');
});

test('分辨率不足：角隙在像面上太窄 → 明确弃权而不是硬猜', () => {
  const tiny45 = camera('photo-tiny45', 45, 20, 8);
  const tiny135 = camera('photo-tiny135', 135, 20, 8);
  const grid = makeGrid(DIMS, shotsBoard(ROUND_BOARD, [tiny45, tiny135]));
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'low-resolution');
  for (const view of result.views) {
    assert.equal(view.state, 'unusable');
    assert.equal(view.measured, 0);
    assert.ok(view.skipped.gapTooThin > 0, JSON.stringify(view.skipped));
  }
});

// ───────────────────────── 遮挡 / 后方填充 ─────────────────────────

test('前方保留件挡住角隙 → 不可测（不能算成背景空隙）', () => {
  const blockers = [part('f0', 3020, [4, 3, 0]), part('f1', 3020, [0, 3, 2])];
  const before = modelOf(...SUPPORT, PLATE_2X4, ...blockers);
  const after = modelOf(...SUPPORT, ...ROUND_PARTS, ...blockers);
  const candidate = roundCandidate(before, after, ['p0'], ROUND_PARTS.map((p) => p.id));
  const grid = makeGrid(DIMS, [{ camera: AZ45, reality: after }]);
  const result = score({ model: before, candidate, catalog: CATALOG, grid });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'invisible-change');
  const view = result.views[0];
  assert.equal(view.measured, 0);
  assert.ok(view.skipped.occluded >= 2, JSON.stringify(view.skipped));

  // 同样两个角在**没有**挡件时本来可测：证明上面的 0 来自遮挡判定，不是别的门槛。
  const open = score({
    model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG,
    grid: makeGrid(DIMS, [{ camera: AZ45, reality: ROUND_BOARD }]),
  });
  assert.equal(open.views[0].measured, 2);
});

test('紧邻下层把角隙像素填成前景 → 不可测（俯视机位不产生圆板证据）', () => {
  const up = camera('photo-up', 30, 65, 26);
  const grid = makeGrid(DIMS, [{ camera: up, reality: ROUND_BOARD }]);
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'invisible-change');
  const view = result.views[0];
  assert.equal(view.measured, 0);
  assert.ok(view.skipped.occluded > 0, JSON.stringify(view.skipped));

  // 反方向证据：同一个俯视机位在**方板**现实里也读到前景 —— 两侧同亮，本来就没有轮廓差。
  const squareTruth = score({
    model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG,
    grid: makeGrid(DIMS, [{ camera: up, reality: SQUARE_BOARD }]),
  });
  assert.equal(squareTruth.supported, false);
  assert.notEqual(squareTruth.reason, 'silhouette-mismatch');
});

// ───────────────────────── 对照：全背景 / 整体错位 ─────────────────────────

test('全背景照片：角隙读到背景但没有对照 → 不算圆板证据', () => {
  const empty = { parts: [] };
  const grid = makeGrid(DIMS, shotsBoard(empty));
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'no-controlled-background');
  for (const view of result.views) {
    assert.equal(view.state, 'unusable');
    assert.equal(view.reason, 'background-only');
    assert.equal(view.coverage, 0);
  }
});

test('整体错位（照片相对标定偏移约 1.4 格）→ 不变实体对照失配，拒绝', () => {
  // 掩膜按偏移后的锚框画，但视图暴露给工具的投影仍用**已标定**的未偏移锚框：这是真实的标定错位。
  const shifted = renderMask(ROUND_BOARD, AZ45, DIMS, [1.4, 0, 0]);
  shifted.frame = frameOf(AZ45, DIMS);
  const grid = makeGrid(DIMS, [shifted, { camera: AZ135, reality: ROUND_BOARD }]);
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid });
  assert.equal(result.supported, false);
  const view = result.views.find((v) => v.photoId === 'photo-45');
  assert.ok(view, JSON.stringify(result.views.map((v) => v.photoId)));
  assert.equal(view.state, 'unusable', JSON.stringify(view));
  assert.equal(view.reason, 'control-missing');
  assert.ok(view.controls.bad >= MIN_CONTROL_REJECT, JSON.stringify(view.controls));
});

// ───────────────────────── 合同拒绝面 ─────────────────────────

test('物理不合格 / 未声明改动 / 非圆板替换 / 透明色 / 未知色 都明确拒绝', () => {
  const grid = makeGrid(DIMS, shotsBoard(ROUND_BOARD));

  const invalid = score({
    model: SQUARE_BOARD, catalog: CATALOG, grid,
    candidate: { ...BOARD_CANDIDATE, physical: { valid: false, reasons: ['overlap-plate'] } },
  });
  assert.equal(invalid.supported, false);
  assert.match(invalid.reason, /^physical-invalid: overlap-plate$/);

  const movedSupport = SQUARE_BOARD.parts.map((p) => (p.id === 's0' ? { ...p, at: [0, 1, 0] } : p));
  const undeclared = score({
    model: SQUARE_BOARD, catalog: CATALOG, grid,
    candidate: { ...BOARD_CANDIDATE, model: modelOf(...movedSupport, ...ROUND_PARTS) },
  });
  assert.equal(undeclared.reason, 'undeclared-change');

  // 加的是方板而不是 4073：不是本判据能证明的改动。
  const squareSwap = modelOf(...SUPPORT, ...ROUND_PARTS.map((p) => part(p.id, 3024, p.at)));
  const notRound = score({
    model: SQUARE_BOARD, catalog: CATALOG, grid,
    candidate: roundCandidate(SQUARE_BOARD, squareSwap, ['p0'], ROUND_PARTS.map((p) => p.id)),
  });
  assert.equal(notRound.reason, 'unsupported-part-kind');

  // 只换了一半格子：不是「逐格一颗」替换，几何差异超出角隙。
  const half = modelOf(...SUPPORT, ...ROUND_PARTS.slice(0, 4));
  const partial = score({
    model: SQUARE_BOARD, catalog: CATALOG, grid,
    candidate: roundCandidate(SQUARE_BOARD, half, ['p0'], ROUND_PARTS.slice(0, 4).map((p) => p.id)),
  });
  assert.equal(partial.reason, 'not-round-substitution');

  const transRound = ROUND_PARTS.map((p) => ({ ...p, color: 47 }));
  const transparent = score({
    model: SQUARE_BOARD, catalog: CATALOG, grid: makeGrid(DIMS, shotsBoard(modelOf(...SUPPORT, ...transRound))),
    candidate: roundCandidate(SQUARE_BOARD, modelOf(...SUPPORT, ...transRound), ['p0'], ROUND_PARTS.map((p) => p.id)),
  });
  assert.equal(transparent.reason, 'transparent-part');

  const oddColor = ROUND_PARTS.map((p) => ({ ...p, color: 999 }));
  const unknown = score({
    model: SQUARE_BOARD, catalog: CATALOG, grid,
    candidate: roundCandidate(SQUARE_BOARD, modelOf(...SUPPORT, ...oddColor), ['p0'], ROUND_PARTS.map((p) => p.id)),
  });
  assert.equal(unknown.reason, 'unknown-color');
});

test('损坏输入 / 没有可用机位 → 保守拒绝而不是抛错', () => {
  const grid = makeGrid(DIMS, shotsBoard(ROUND_BOARD));
  const noViews = {
    xStuds: DIMS.xStuds, yPlates: DIMS.yPlates, zStuds: DIMS.zStuds,
    projectVoxelToView: () => [0, 0],
    colorViews: [{ photoId: 'x', w: 100, h: 100, mask: new Uint8Array(10), cam: { dir: [0, 0, 1] } }],
  };
  const result = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid: noViews });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'no-view-data');

  // 没有真实 photoId 的视角按合同视为不可用：绝不按机位名 / 方位角自造一个 id 去凑独立性。
  const noId = makeGrid(DIMS, shotsBoard(ROUND_BOARD));
  for (const view of noId.colorViews) delete view.photoId;
  const anonymous = score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid: noId });
  assert.equal(anonymous.supported, false);
  assert.equal(anonymous.reason, 'no-view-data');

  assert.equal(score({}).supported, false);
  assert.equal(score({ model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid: null }).reason,
    'invalid-input');
  assert.equal(score({
    model: SQUARE_BOARD, candidate: null, catalog: CATALOG, grid,
  }).reason, 'physical-invalid');
});

// ───────────────────────── 确定性 / 不改入参 ─────────────────────────

test('稳定且不改输入：两次结果一致、入参 JSON 不变、结果可 JSON 序列化', () => {
  const grid = makeGrid(DIMS, shotsBoard(ROUND_BOARD));
  const input = { model: SQUARE_BOARD, candidate: BOARD_CANDIDATE, catalog: CATALOG, grid };
  const before = snapshotOf({ model: input.model, candidate: input.candidate, catalog: input.catalog });
  const masks = grid.colorViews.map((v) => [v.photoId, [...v.mask]]).map(([id, m]) => `${id}:${m.length}:${m.reduce((a, v) => a + v, 0)}`);

  const first = score(input);
  const second = score(input);
  assert.equal(first.supported, true, first.reason);
  assert.deepEqual(first, second);
  assert.equal(snapshotOf({ model: input.model, candidate: input.candidate, catalog: input.catalog }), before);
  assert.deepEqual(
    grid.colorViews.map((v) => [v.photoId, [...v.mask]]).map(([id, m]) => `${id}:${m.length}:${m.reduce((a, v) => a + v, 0)}`),
    masks,
  );
  assert.equal(grid.get(0, 0, 0), false);
  const roundtrip = JSON.parse(JSON.stringify(first));
  assert.equal(roundtrip.reason, 'supported');
  assert.deepEqual(roundtrip.evidence.sort(), ['photo-135', 'photo-45']);
  assert.ok(Number.isFinite(roundtrip.score));
});
