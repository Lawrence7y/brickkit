/**
 * Phase 20-B：`tools/repair-evidence.mjs` 的合成像素测试。
 *
 * 诚实声明：这里的「照片」是本文件用**同一套正交相机**把模型真实多盒投影、逐像素射线求交画出来的
 * 掩膜，不是实拍，也不构成任何准确率证据。它只用来验证判据的**行为**：
 * 正常机位下可采纳的新增 / 删减 / 变形、强反证否决、遮挡 / 单机位 / 共线 / 冲突、无变化与特殊件、
 * 无效物理、稳定与不改输入。
 *
 * 掩膜与 `projectVoxelToView` 共用同一个相机基（`u` / `v` / `scale` / `anchor`），因此「照片」与
 * 取样端看到的是同一份投影；掩膜来自 `partBoxes` 的真实几何射线求交，遮挡天然正确。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { partBoxes } from '../src/core/collision/boxes.js';
import { scoreShapeRepair } from '../tools/repair-evidence.mjs';

const PLATE = 0.4;
const W = 200, H = 200;

// 最小合成目录：只放本测试用到的普通砖 / 板 + 一枚圆板 + 透明 / 未知颜色。
const PARTS = {
  3001: { kind: 'brick', size: [2, 4], h: 3, name: 'Brick 2x4' },
  3010: { kind: 'brick', size: [1, 4], h: 3, name: 'Brick 1x4' },
  3004: { kind: 'brick', size: [1, 2], h: 3, name: 'Brick 1x2' },
  3005: { kind: 'brick', size: [1, 1], h: 3, name: 'Brick 1x1' },
  3020: { kind: 'plate', size: [2, 4], h: 1, name: 'Plate 2x4' },
  4073: { kind: 'round', size: [1, 1], h: 1, name: 'Plate Round 1x1' },
  // 保留件专用：小数边界薄片 / 越界片 / 不占实体装饰片 / 坏盒（保留件不参与差分，只作遮挡几何）。
  4100: { kind: 'plate', size: [1, 1], h: 1, boxes: [[-0.5, 0.5, 0, 1, -0.5, -0.1]], name: 'Thin slab 0.4' },
  4101: { kind: 'plate', size: [4, 1], h: 3, boxes: [[-2, 3, 0, 3, -0.5, -0.1]], name: 'Cover plate 0.4 thick' },
  4102: { kind: 'plate', size: [1, 1], h: 1, occupies: false, name: 'Decor (non-occupying)' },
  4103: { kind: 'plate', size: [1, 1], h: 1, boxes: [[-0.5, 0.5, 0, 1, -0.5, NaN]], name: 'Broken box' },
  4104: { kind: 'plate', size: [1, 1], h: 3, boxes: [[-0.5, 0.5, 0, 3, -0.5, 0.5]], name: 'Full slab 3 plates' },
};
const COLORS = {
  1: { name: 'Blue', hex: '#1E5AA8' },
  4: { name: 'Red', hex: '#C91A09' },
  12: { name: 'Trans Clear', hex: '#FCFCFC', alpha: 0.5 },
};
const CATALOG = { parts: PARTS, colors: COLORS };

// ───────────────────────── 合成相机与掩膜 ─────────────────────────

const unit = (v) => {
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
};
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];

/** 正交相机：`dir` 从物体指向相机；`u` / `v` 是屏幕横 / 纵轴（世界单位，正交）。 */
function camera(photoId, dir, scale) {
  const d = unit(dir);
  const up = Math.abs(d[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
  const u = unit(cross(up, d));
  const v = unit(cross(d, u));
  return { photoId, dir: d, u, v, scale };
}

const frameOf = (cam, dims) => ({
  anchor: [dims.xStuds / 2, (dims.yPlates * PLATE) / 2, dims.zStuds / 2],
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

/** 射线（起点 + 方向，方向已归一化）与轴对齐盒求交；盒 y 以片为单位，世界 y 乘 PLATE。 */
function hitsBox(base, dir, box) {
  const lo = [box.x0, box.y0 * PLATE, box.z0];
  const hi = [box.x1, box.y1 * PLATE, box.z1];
  let t0 = -Infinity, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dir[i]) < 1e-9) {
      if (base[i] < lo[i] - 1e-9 || base[i] > hi[i] + 1e-9) return false;
      continue;
    }
    const ta = (lo[i] - base[i]) / dir[i], tb = (hi[i] - base[i]) / dir[i];
    t0 = Math.max(t0, Math.min(ta, tb));
    t1 = Math.min(t1, Math.max(ta, tb));
    if (t0 > t1) return false;
  }
  return true;
}

/** 用 `reality` 模型的真实多盒画一张掩膜（沿 `-dir` 的正交射线求交）。 */
function renderMask(reality, cam, dims) {
  const frame = frameOf(cam, dims);
  const boxes = [];
  for (const part of reality.parts) {
    // 画不出来的件（坏盒 / 目录缺失）在合成照片里就是没有实体，跳过即可。
    try {
      for (const box of partBoxes(part, PARTS[part.part])) boxes.push(box);
    } catch {
      /* skip */
    }
  }
  const mask = new Uint8Array(W * H);
  const back = [-cam.dir[0], -cam.dir[1], -cam.dir[2]];
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const uu = (px - W / 2) / cam.scale, vv = -(py - H / 2) / cam.scale;
      const base = [
        frame.anchor[0] + cam.u[0] * uu + cam.v[0] * vv,
        frame.anchor[1] + cam.u[1] * uu + cam.v[1] * vv,
        frame.anchor[2] + cam.u[2] * uu + cam.v[2] * vv,
      ];
      for (const box of boxes) {
        if (hitsBox(base, back, box)) { mask[py * W + px] = 1; break; }
      }
    }
  }
  return { photoId: cam.photoId, w: W, h: H, mask, cam: { dir: cam.dir }, frame };
}

/**
 * 诊断网格：每张「照片」用同一个相机把 `reality` 画成掩膜；`grid.get` 故意恒返回 false，
 * 用来证明判定**不是**拿原始占据当结论（只看两个完整模型 + 真实掩膜）。
 */
function makeGrid(dims, shots) {
  const grid = {
    xStuds: dims.xStuds, yPlates: dims.yPlates, zStuds: dims.zStuds,
    get: () => false,
    idx: (x, y, z) => (y * dims.zStuds + z) * dims.xStuds + x,
  };
  grid.colorViews = shots.map((shot) => renderMask(shot.reality, shot.camera, dims));
  grid.projectVoxelToView = (vx, vy, vz, view, round = Math.round) => {
    const [px, py] = projectIn(view.frame, [vx, vy, vz]);
    return [round(px), round(py)];
  };
  return grid;
}

// ───────────────────────── 模型与候选 ─────────────────────────

const part = (id, partId, at, rot = 0, color = 1) => ({ id, part: String(partId), at, rot, color });
const modelOf = (...parts) => ({ parts });
const DIMS = { xStuds: 16, yPlates: 6, zStuds: 4 };
const FRONT = camera('front', [0, 0, 1], 10);
const ANGLED = camera('angled', [0.6, 0, 0.8], 10);

/** 一面 `0..12 × 0..6 片 × z 0..1` 的砖墙。 */
const WALL = [
  part('w0', 3010, [0, 0, 0], 90), part('w1', 3010, [4, 0, 0], 90), part('w2', 3010, [8, 0, 0], 90),
  part('w3', 3010, [0, 3, 0], 90), part('w4', 3010, [4, 3, 0], 90), part('w5', 3010, [8, 3, 0], 90),
];
const WALL_MODEL = modelOf(...WALL);
const EXTRA = part('add1', 3010, [12, 0, 0], 90);

function candidate(kind, before, after, removedIds, addedIds, physical = { valid: true, reasons: [] }) {
  return { id: 'candidate-1', kind, model: after, removedIds, addedIds, physical };
}

const shotsFrom = (reality) => [{ camera: FRONT, reality }, { camera: ANGLED, reality }];

// ───────────────────────── 可采纳的新增 / 删减 ─────────────────────────

test('add：两张不同且非共线的照片都证实新增整件砖', () => {
  const after = modelOf(...WALL, EXTRA);
  const grid = makeGrid(DIMS, shotsFrom(after));
  const result = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid,
    candidate: candidate('add', WALL_MODEL, after, [], ['add1']),
  });
  assert.equal(result.supported, true, result.reason);
  assert.equal(result.reason, 'supported');
  assert.ok(result.score > 0 && result.score <= 1, String(result.score));
  assert.deepEqual([...result.evidence].sort(), ['angled', 'front']);
});

test('remove：两张照片都证实整件砖被删掉', () => {
  const before = modelOf(...WALL, EXTRA);
  const after = WALL_MODEL;
  const grid = makeGrid(DIMS, shotsFrom(after));
  const result = scoreShapeRepair({
    model: before, catalog: CATALOG, grid,
    candidate: candidate('remove', before, after, ['add1'], []),
  });
  assert.equal(result.supported, true, result.reason);
  assert.deepEqual([...result.evidence].sort(), ['angled', 'front']);
});

test('grow / trim：单件变形（1x2 ⇄ 1x4）由真实像素证实', () => {
  const small = modelOf(part('p1', 3004, [0, 0, 0], 90));
  const big = modelOf(part('p1', 3010, [0, 0, 0], 90));
  const dims = { xStuds: 8, yPlates: 6, zStuds: 4 };

  const grow = scoreShapeRepair({
    model: small, catalog: CATALOG, grid: makeGrid(dims, shotsFrom(big)),
    candidate: candidate('grow', small, big, ['p1'], ['p1']),
  });
  assert.equal(grow.supported, true, grow.reason);

  const trim = scoreShapeRepair({
    model: big, catalog: CATALOG, grid: makeGrid(dims, shotsFrom(small)),
    candidate: candidate('trim', big, small, ['p1'], ['p1']),
  });
  assert.equal(trim.supported, true, trim.reason);
});

// ───────────────────────── 保守拒绝 ─────────────────────────

test('冲突：照片里没有这颗砖，强反证一票否决', () => {
  const after = modelOf(...WALL, EXTRA);
  const grid = makeGrid(DIMS, shotsFrom(WALL_MODEL)); // 现实只有墙
  const result = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid,
    candidate: candidate('add', WALL_MODEL, after, [], ['add1']),
  });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'silhouette-mismatch');
  assert.equal(result.score, 0);
  assert.deepEqual(result.evidence, []);
});

test('遮挡：新增件被前方实心墙完全挡住，等于没证据', () => {
  const hidden = { xStuds: 16, yPlates: 6, zStuds: 4 };
  const wall = [];
  for (let i = 0; i < 8; i++) wall.push(part(`f${i}`, 3004, [i * 2, 0, 2], 90));
  for (let i = 0; i < 8; i++) wall.push(part(`g${i}`, 3004, [i * 2, 3, 2], 90));
  const front = modelOf(...wall);
  const behind = part('hidden1', 3004, [0, 0, 0], 90);
  const after = modelOf(...wall, behind);
  const result = scoreShapeRepair({
    model: front, catalog: CATALOG, grid: makeGrid(hidden, shotsFrom(after)),
    candidate: candidate('add', front, after, [], ['hidden1']),
  });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'invisible-change');
});

test('单机位 / 共线机位都不算独立支持', () => {
  const after = modelOf(...WALL, EXTRA);
  const single = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(after).slice(0, 1)),
    candidate: candidate('add', WALL_MODEL, after, [], ['add1']),
  });
  assert.equal(single.reason, 'single-view-evidence');

  const collinear = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS,
      [{ camera: camera('a', [0, 0, 1], 10), reality: after },
        { camera: camera('b', [0, 0, 1], 10), reality: after }]),
    candidate: candidate('add', WALL_MODEL, after, [], ['add1']),
  });
  assert.equal(collinear.reason, 'collinear-views');
});

test('无变化 / 特殊件 / 无效物理 / 不可辨类别都明确拒绝', () => {
  const grid = makeGrid(DIMS, shotsFrom(modelOf(...WALL, EXTRA)));

  const same = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid,
    candidate: candidate('add', WALL_MODEL, WALL_MODEL, [], []),
  });
  assert.equal(same.reason, 'no-shape-change');

  const roundAdd = part('r1', 4073, [12, 0, 0], 0, 4);
  const roundModel = modelOf(...WALL, roundAdd);
  const round = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(roundModel)),
    candidate: candidate('add', WALL_MODEL, roundModel, [], ['r1']),
  });
  assert.equal(round.reason, 'unsupported-part-kind');

  const transAdd = part('t1', 3010, [12, 0, 0], 90, 12);
  const transModel = modelOf(...WALL, transAdd);
  const transparent = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(transModel)),
    candidate: candidate('add', WALL_MODEL, transModel, [], ['t1']),
  });
  assert.equal(transparent.reason, 'transparent-part');

  const unknownAdd = part('u1', 3010, [12, 0, 0], 90, 9);
  const unknownModel = modelOf(...WALL, unknownAdd);
  const unknown = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(unknownModel)),
    candidate: candidate('add', WALL_MODEL, unknownModel, [], ['u1']),
  });
  assert.equal(unknown.reason, 'unknown-color');

  const invalid = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid,
    candidate: candidate('add', WALL_MODEL, modelOf(...WALL, EXTRA), [], ['add1'],
      { valid: false, reasons: ['overlap-brick'] }),
  });
  assert.equal(invalid.supported, false);
  assert.match(invalid.reason, /^physical-invalid: overlap-brick$/);

  for (const kind of ['variant', 'round']) {
    const open = scoreShapeRepair({
      model: WALL_MODEL, catalog: CATALOG, grid,
      candidate: candidate(kind, WALL_MODEL, modelOf(...WALL, EXTRA), [], ['add1']),
    });
    assert.equal(open.reason, 'indistinguishable-kind', kind);
  }
});

test('未声明的额外改动不许无证据放行', () => {
  const after = modelOf(...WALL, EXTRA);
  const moved = modelOf(...WALL.map((p) => (p.id === 'w0' ? { ...p, at: [0, 0, 1] } : p)), EXTRA);
  const result = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(moved)),
    candidate: candidate('add', WALL_MODEL, moved, [], ['add1']),
  });
  assert.equal(result.reason, 'undeclared-change');

  const direction = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(after)),
    candidate: candidate('trim', WALL_MODEL, after, [], ['add1']),
  });
  assert.equal(direction.reason, 'occupancy-mismatch');
});

test('低分辨率 / 损坏机位 → 保守拒绝而不是硬猜', () => {
  const after = modelOf(...WALL, EXTRA);
  const tiny = { camera: camera('tiny', [0, 0, 1], 3), reality: after };
  const lowRes = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, [tiny, { ...tiny, camera: camera('tiny2', [0.6, 0, 0.8], 3) }]),
    candidate: candidate('add', WALL_MODEL, after, [], ['add1']),
  });
  assert.equal(lowRes.reason, 'low-resolution');

  const broken = {
    xStuds: DIMS.xStuds, yPlates: DIMS.yPlates, zStuds: DIMS.zStuds,
    projectVoxelToView: () => [0, 0],
    colorViews: [{ photoId: 'x', w: 100, h: 100, mask: new Uint8Array(10), cam: { dir: [0, 0, 1] } }],
  };
  const noView = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: broken,
    candidate: candidate('add', WALL_MODEL, after, [], ['add1']),
  });
  assert.equal(noView.reason, 'no-view-data');
});

// ───────────────────────── 稳定与不改输入 ─────────────────────────

test('稳定且不改输入：同输入两次结果一致，入参 JSON 不变', () => {
  const after = modelOf(...WALL, EXTRA);
  const grid = makeGrid(DIMS, shotsFrom(after));
  const input = {
    model: WALL_MODEL, catalog: CATALOG, grid,
    candidate: candidate('add', WALL_MODEL, after, [], ['add1']),
  };
  const snapshot = JSON.stringify({ model: input.model, candidate: input.candidate, catalog: input.catalog });
  const maskSnapshot = [...grid.colorViews].map((v) => [v.photoId, [...v.mask]]);
  const first = scoreShapeRepair(input);
  const second = scoreShapeRepair(input);

  assert.equal(first.supported, true, first.reason);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify({ model: input.model, candidate: input.candidate, catalog: input.catalog }), snapshot);
  assert.deepEqual([...grid.colorViews].map((v) => [v.photoId, [...v.mask]]), maskSnapshot);
  assert.equal(grid.get(0, 0, 0), false);
  // 结果可 JSON 序列化（不含 NaN / 函数）。
  assert.equal(JSON.parse(JSON.stringify(first)).reason, 'supported');
});

// ───────────────────────── 保留件回归（Phase 20-B 修复）─────────────────────────
//
// 真实照片重建的模型里，**保留件**经常带小数边界盒、多盒分解，甚至个别盒越出声明网格
// （试测：lantern / cottage / mecha 各 2 / 8 / 6 个小数盒、cottage 3 个越界盒）。
// 这些件只作遮挡几何，绝不能把整模判成 invalid-geometry，也不能抹掉局部差分。

test('远端保留的小数薄片 / 圆件 / 越界片都不影响合法正例', () => {
  const remote = [
    part('thin0', 4100, [0, 6, 0]),          // 小数边界薄片（z 0..0.4），坐在墙顶左端
    part('round0', 4073, [2, 6, 0], 0, 4),   // 保留的圆件
    part('below0', 4104, [0, -1, 0]),        // y 越出网格下界的保留片
    part('beyond0', 4104, [16, 0, 0]),       // x 越出网格上界的保留片（紧贴新增砖右端）
  ];
  const before = modelOf(...WALL, ...remote);
  const after = modelOf(...WALL, ...remote, EXTRA);
  const result = scoreShapeRepair({
    model: before, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(after)),
    candidate: candidate('add', before, after, [], ['add1']),
  });
  assert.equal(result.supported, true, result.reason);
  assert.deepEqual([...result.evidence].sort(), ['angled', 'front']);

  // 反证仍然有效：照片里没有这颗砖时照样否决（远端保留件不改变这条）。
  const contra = scoreShapeRepair({
    model: before, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(before)),
    candidate: candidate('add', before, after, [], ['add1']),
  });
  assert.equal(contra.reason, 'silhouette-mismatch');
});

test('确实被保留的小数薄片挡住时仍然拒绝', () => {
  // 0.4 格厚、覆盖新增砖正面与右端的保留片（盒跨出网格 0.5 格），两个机位都只看到它。
  const cover = part('cover0', 4101, [12, 0, 1]);
  const before = modelOf(...WALL, cover);
  const after = modelOf(...WALL, cover, EXTRA);
  const result = scoreShapeRepair({
    model: before, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(after)),
    candidate: candidate('add', before, after, [], ['add1']),
  });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'invisible-change');
  assert.deepEqual(result.evidence, []);
});

test('目录声明不占实体的装饰件不参与遮挡（按目录处理）', () => {
  const decor = part('decor0', 4102, [12, 0, 1]);   // occupies:false，正好挡在新增砖正前方
  const before = modelOf(...WALL, decor);
  const after = modelOf(...WALL, decor, EXTRA);
  const result = scoreShapeRepair({
    model: before, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(after)),
    candidate: candidate('add', before, after, [], ['add1']),
  });
  assert.equal(result.supported, true, result.reason);
});

test('保留件真的无效（盒非有限）仍然安全拒绝', () => {
  const broken = part('broken0', 4103, [12, 0, 1]);
  const before = modelOf(...WALL, broken);
  const after = modelOf(...WALL, broken, EXTRA);
  const result = scoreShapeRepair({
    model: before, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(after)),
    candidate: candidate('add', before, after, [], ['add1']),
  });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'invalid-geometry');
});

test('被改动件非整格落位 / 越界仍是无效几何，不会拿它当正例', () => {
  const offGridAdd = part('add2', 3010, [14, 0, 0], 90);   // x 14..18 越出 16 格网格
  const after = modelOf(...WALL, offGridAdd);
  const offGrid = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(after)),
    candidate: candidate('add', WALL_MODEL, after, [], ['add2']),
  });
  assert.equal(offGrid.supported, false);
  assert.equal(offGrid.reason, 'invalid-geometry');

  const fractionalAdd = part('add3', 3010, [12, 0.5, 0], 90);   // 小数层落位：不是整格外形件
  const afterFrac = modelOf(...WALL, fractionalAdd);
  const fractional = scoreShapeRepair({
    model: WALL_MODEL, catalog: CATALOG, grid: makeGrid(DIMS, shotsFrom(afterFrac)),
    candidate: candidate('add', WALL_MODEL, afterFrac, [], ['add3']),
  });
  assert.equal(fractional.supported, false);
  assert.equal(fractional.reason, 'unsupported-part-kind');
});
