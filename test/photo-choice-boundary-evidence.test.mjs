// Phase 17-D B —— `scoreBoundaryEvidence` 独立图像证据算法的回归（同步、纯函数、无 GT）。
//
// 契约（本文件只测 B 的接口，不假设 A 的行为）：
//   · `scoreBoundaryEvidence({ grid, catalog, removed, added, evidence })` 同步返回
//     `{ supported, reason, views, score, diagnostics }`，可 JSON 序列化，`score` 恒为有限数。
//   · 只用 `grid.colorViews` 中 `photoId` 命中 `evidence` 的视角；无数据 / 输入不可靠一律 `supported:false`。
//   · 判据来自像素本身：接缝窗口的 CIELAB 色差梯度必须显著高于两侧平行对照线窗口。
//   · **每条独立新增接缝各自举证**：按「方向 + 平面 + 两侧件对」分组，任一组无照片证据即否决，
//     绝不允许一处强响应整批放行。
//   · 没有任何真值（GT）输入，也没有任何按模型名 / 题号 / 置信度的特判。
//
// 所有用例都用**合成网格 + 合成 RGB/RGBA 照片**，照片由一个独立的迷你射线投射器按世界坐标
// 画出「真实接缝线」，因此既能精确控制正样，也能精确构造平坦 / 移位 / 遮挡 / 掩膜边缘等边界。
//
// ── 可复现正样例（供集成使用）───────────────────────────────────────────────
//   dims      = { xStuds: 4, zStuds: 2, yPlates: 3 }
//   removed   = [{ part: '3001', color: 4, at: [0,0,0], rot: 0 }]            // 2×4 砖，提示框只覆盖左半
//   added     = [{ part: '3003', color: 4, at: [0,0,0], rot: 0 },
//                { part: '3003', color: 4, at: [2,0,0], rot: 0 }]            // 补齐后新增 x=2 平面接缝
//   evidence  = ['photo-top']，该视角照片在 x=2 平面有一条真实暗缝（俯视、20 px/格）
//   期望      = { supported: true, reason: 'supported', views: 1, score > 0 }
// 见 `expansionExample()` 工厂（下方第一个用例直接调用它）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid, carveVisualHull } from '../src/core/visual-hull.js';
import { scoreBoundaryEvidence } from '../src/core/convert/choices/boundary-evidence.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../catalog/${name}.json`, import.meta.url), 'utf8'));
const catalog = { parts: load('parts').parts, colors: load('colors').colors };

const BASE = [200, 62, 48];          // 零件基色（红）
const SEAM = [70, 22, 18];           // 真实接缝的暗线颜色
const BACKGROUND = [245, 245, 240];  // 画面背景
const SEAM_HALF_WIDTH = 0.06;        // 接缝线半宽（格）

// ───────────────────────── 合成相机 / 网格 / 照片 ─────────────────────────

/** 与 `visual-hull.js` 的 `getCameraProjection` 同式的正交相机。 */
function camera(az, el, roll = 0) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180, r = (roll * Math.PI) / 180;
  const dir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  const xc = [Math.cos(a), 0, -Math.sin(a)];
  const yc = [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)];
  const cosR = Math.cos(r), sinR = Math.sin(r);
  return {
    dir,
    u_axis: [cosR * xc[0] + sinR * yc[0], cosR * xc[1] + sinR * yc[1], cosR * xc[2] + sinR * yc[2]],
    v_axis: [-sinR * xc[0] + cosR * yc[0], -sinR * xc[1] + cosR * yc[1], -sinR * xc[2] + cosR * yc[2]],
  };
}

function makeView(dims, { photoId, az = 0, el = 0, roll = 0, w = 96, h = 96, scale = 20 }) {
  const cam = camera(az, el, roll);
  cam.cx = dims.xStuds / 2;
  cam.cy = (dims.yPlates * PLATE) / 2;
  cam.cz = dims.zStuds / 2;
  return { photoId, az, el, roll, w, h, scale, cam, mask: null, colorImg: null };
}

/** 手工 VoxelGrid + 与真实口径一致的 `colorViews` / `projectVoxelToView`（不可枚举）。 */
function makeGrid(dims, views) {
  const grid = new VoxelGrid(dims);
  const project = (vx, vy, vz, view, round = Math.round) => {
    const c = view.cam;
    const dx = vx - c.cx, dy = vy - c.cy, dz = vz - c.cz;
    const xc = dx * c.u_axis[0] + dy * c.u_axis[1] + dz * c.u_axis[2];
    const yc = dx * c.v_axis[0] + dy * c.v_axis[1] + dz * c.v_axis[2];
    return [round(view.w / 2 + xc * view.scale), round(view.h / 2 - yc * view.scale)];
  };
  Object.defineProperty(grid, 'colorViews', { value: views, enumerable: false, writable: true, configurable: true });
  Object.defineProperty(grid, 'projectVoxelToView', { value: project, enumerable: false, writable: true, configurable: true });
  return grid;
}

function occupy(grid, parts) {
  for (const part of parts) {
    for (const b of partBoxes(part, catalog.parts[part.part])) {
      for (let y = Math.max(0, Math.ceil(b.y0 - 1e-6)); y < Math.min(grid.yPlates, Math.floor(b.y1 + 1e-6)); y++) {
        for (let z = Math.max(0, Math.ceil(b.z0 - 1e-6)); z < Math.min(grid.zStuds, Math.floor(b.z1 + 1e-6)); z++) {
          for (let x = Math.max(0, Math.ceil(b.x0 - 1e-6)); x < Math.min(grid.xStuds, Math.floor(b.x1 + 1e-6)); x++) {
            grid.set(x, y, z, 1);
          }
        }
      }
    }
  }
  return grid;
}

/**
 * 迷你射线投射器：按世界坐标画出「照片」。`lines` 是真实存在的接缝线
 * （`{ axis: 'x'|'z', plane }`），命中点离该平面足够近时涂成暗色。
 */
function paint(grid, view, { lines = [], color = BASE, stride = 4, maskFilter = null, halfWidth = SEAM_HALF_WIDTH } = {}) {
  const { w, h, cam, scale } = view;
  const mask = new Uint8Array(w * h);
  const img = new Uint8Array(w * h * stride);
  const reach = Math.hypot(grid.xStuds, grid.yPlates * PLATE, grid.zStuds) + 1;
  const step = 0.02;
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const xc = (px - w / 2) / scale, yc = (h / 2 - py) / scale;
      const ox = cam.cx + xc * cam.u_axis[0] + yc * cam.v_axis[0];
      const oy = cam.cy + xc * cam.u_axis[1] + yc * cam.v_axis[1];
      const oz = cam.cz + xc * cam.u_axis[2] + yc * cam.v_axis[2];
      let hit = null;
      for (let s = reach; s > -reach; s -= step) {
        const cx = Math.floor(ox + cam.dir[0] * s);
        const cy = Math.floor((oy + cam.dir[1] * s) / PLATE);
        const cz = Math.floor(oz + cam.dir[2] * s);
        if (!grid.inBounds(cx, cy, cz) || !grid.get(cx, cy, cz)) continue;
        let inside = s, outside = s + step;
        for (let i = 0; i < 10; i++) {
          const mid = (inside + outside) / 2;
          const mx = Math.floor(ox + cam.dir[0] * mid);
          const my = Math.floor((oy + cam.dir[1] * mid) / PLATE);
          const mz = Math.floor(oz + cam.dir[2] * mid);
          if (grid.inBounds(mx, my, mz) && grid.get(mx, my, mz)) inside = mid; else outside = mid;
        }
        const t = (inside + outside) / 2;
        hit = { point: [ox + cam.dir[0] * t, oy + cam.dir[1] * t, oz + cam.dir[2] * t] };
        break;
      }
      const p = py * w + px;
      const i = p * stride;
      const visible = hit && (!maskFilter || maskFilter(hit.point));
      if (visible) mask[p] = 1;
      const rgb = !visible ? BACKGROUND
        : (lines.some((l) => Math.abs(hit.point[l.axis === 'x' ? 0 : 2] - l.plane) <= halfWidth) ? SEAM : color);
      img[i] = rgb[0]; img[i + 1] = rgb[1]; img[i + 2] = rgb[2];
      if (stride === 4) img[i + 3] = visible ? 255 : 0;
    }
  }
  view.mask = mask;
  view.colorImg = img;
  return view;
}

const part = (id, at, color = 4, rot = 0) => ({ part: id, color, at, rot });
const BRICK_2X4 = (at) => part('3001', at);
const BRICK_2X2 = (at) => part('3003', at);

function shape(result) {
  assert.equal(typeof result.supported, 'boolean');
  assert.equal(typeof result.reason, 'string');
  assert.ok(Number.isInteger(result.views) && result.views >= 0, 'views 必须是非负整数');
  assert.ok(Number.isFinite(result.score), `score 必须是有限数，实际 ${result.score}`);
  assert.ok(result.score >= 0 && result.score <= 1, 'score 必须落在 [0,1]');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(result)), '返回值必须可 JSON 序列化');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, 'JSON 往返不得改变结构');
  assert.ok(result.diagnostics && Array.isArray(result.diagnostics.groups), '必须给出接缝分组诊断');
  assert.ok(result.diagnostics.samples.length <= 8, '诊断样本数必须受限');
  assert.ok(result.diagnostics.viewStates.length <= 6, '诊断视角数必须受限');
  return result;
}

// ───────────────────────── 正样例（集成可复现）─────────────────────────

/**
 * 17-D 扩框正样例：提示框只覆盖 2×2 砖，A 补齐整颗 2×4 砖后新增 x=2 平面接缝。
 * `removed` 是原件 2×4 砖（占据 x0..3），`added` 是补齐后的两颗 2×2 砖（占据逐格相等）。
 */
function expansionExample({ lines = [{ axis: 'x', plane: 2 }], stride = 4, maskFilter = null } = {}) {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const removed = [BRICK_2X4([0, 0, 0])];
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, view, { lines, stride, maskFilter });
  return { dims, grid, removed, added, evidence: ['photo-top'] };
}

test('正样例：照片上确有新增接缝时 supported=true，且给出可复核诊断', () => {
  const input = expansionExample();
  const result = shape(scoreBoundaryEvidence({ ...input, catalog }));

  assert.equal(result.supported, true);
  assert.equal(result.reason, 'supported');
  assert.equal(result.views, 1);
  assert.ok(result.score > 0.2, `正样例分数应明显为正，实际 ${result.score}`);
  assert.equal(result.diagnostics.newSeams, 6, 'x=2 平面 × 2 格深 × 3 片高 = 6 个接缝单位');
  assert.equal(result.diagnostics.goneSeams, 0);
  assert.equal(result.diagnostics.groups.length, 1, '同一平面同一对件只算一条独立接缝');
  assert.equal(result.diagnostics.groups[0].state, 'supported');
  assert.deepEqual(result.diagnostics.groups[0].parts, ['3003#0', '3003#1']);
  assert.ok(result.diagnostics.strong >= 1, '至少一条接缝片段被照片证实');
  assert.equal(result.diagnostics.contradictingViews, 0);
  assert.ok(result.diagnostics.bestSeamDelta >= 6, '接缝梯度必须超过判据下限');
  assert.ok(result.diagnostics.bestSeamDelta >= 2 * result.diagnostics.bestControlDelta, '接缝梯度必须显著高于对照线');
  assert.equal(result.diagnostics.viewStates[0].photoId, 'photo-top');
});

test('同一接缝被遮住一半仍可采纳：只要求该接缝有证据，不要求每个 y 片段都可见', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  const removed = [BRICK_2X4([0, 0, 0]), BRICK_2X4([0, 0, 2])];
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0]), BRICK_2X4([0, 0, 2])];
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }] });
  const result = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-top'] }));

  assert.equal(result.supported, true, result.reason);
  assert.equal(result.diagnostics.groups.length, 1, 'x=2 平面两侧只有一对件');
  const group = result.diagnostics.groups[0];
  assert.equal(group.units, 6, 'x=2 平面 × 2 格深 × 3 片高');
  assert.ok(group.strong > 0 && group.measured < group.units,
    `被遮住的片段不得被要求可见（strong=${group.strong} measured=${group.measured} units=${group.units}）`);
});

test('RGB（三通道）与 RGBA（四通道、背景 alpha=0）两种彩色图口径结论一致', () => {
  for (const stride of [3, 4]) {
    const result = shape(scoreBoundaryEvidence({ ...expansionExample({ stride }), catalog }));
    assert.equal(result.supported, true, `stride=${stride}`);
    assert.equal(result.reason, 'supported', `stride=${stride}`);
  }
});

test('机位旋转 / 滚转后仍能定位同一接缝（不写死任何朝向）', () => {
  for (const [az, el, roll] of [[0, 89.9, 0], [180, 89.9, 0], [90, 89.9, 0], [0, 89.9, 90], [270, 89.9, 0]]) {
    const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
    const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
    const view = makeView(dims, { photoId: 'photo-top', az, el, roll });
    const grid = occupy(makeGrid(dims, [view]), added);
    paint(grid, view, { lines: [{ axis: 'x', plane: 2 }] });
    const result = shape(scoreBoundaryEvidence({
      grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-top'],
    }));
    assert.equal(result.supported, true, `az=${az} el=${el} roll=${roll} → ${result.reason}`);
  }
});

test('z 向接缝同样成立（不是只认 x 平面）', () => {
  const dims = { xStuds: 2, zStuds: 4, yPlates: 3 };
  const removed = [part('3001', [0, 0, 0], 4, 90)];                    // 2×4 砖转 90°：x 2 格、z 4 格
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([0, 0, 2])];         // 新增 z=2 平面接缝
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, view, { lines: [{ axis: 'z', plane: 2 }] });
  const result = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-top'] }));
  assert.equal(result.supported, true, `z 向接缝应被证实，实际 ${result.reason}`);
  assert.equal(result.diagnostics.newSeams, 6);
});

// ───────────────────────── 逐条接缝各自举证（核心安全性质）─────────────────────────

test('两条独立新缝只有一条可见 → 不得放行（不能靠一处强响应整批通过）', () => {
  // 协调者实测复现：1×3 砖 → 三颗 1×1 砖，x=1 与 x=2 两条新缝。
  const dims = { xStuds: 3, zStuds: 1, yPlates: 3 };
  const removed = [part('3622', [0, 0, 0])];
  const added = [part('3005', [0, 0, 0]), part('3005', [1, 0, 0]), part('3005', [2, 0, 0])];
  const w = 175, h = 112;
  const view = {
    photoId: 'photo-front', w, h, cam: { dir: [0, 0, -1] }, alignMode: 'ndc', bbox: null,
  };
  const grid = new VoxelGrid(dims);
  occupy(grid, added);
  const project = (vx, vy, vz, v, round = Math.round) => [round(20 + vx * 40), round(20 + vy * 40)];
  Object.defineProperty(grid, 'colorViews', { value: [view], enumerable: false, writable: true, configurable: true });
  Object.defineProperty(grid, 'projectVoxelToView', { value: project, enumerable: false, writable: true, configurable: true });
  const mask = new Uint8Array(w * h);
  const img = new Uint8Array(w * h * 3).fill(220);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (x >= 88 && x <= 111) continue;                     // 第二条缝所在列被掩膜挖掉 → 不可见
    mask[y * w + x] = 1;
    if (x === 60) { const p = (y * w + x) * 3; img[p] = 10; img[p + 1] = 10; img[p + 2] = 10; }
  }
  view.mask = mask;
  view.colorImg = img;

  const result = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-front'] }));
  assert.equal(result.supported, false);
  assert.equal(result.diagnostics.newSeams, 6, 'x=1、x=2 两个平面 × 3 片高');
  assert.equal(result.diagnostics.groups.length, 2, '两条独立接缝必须分成两组');
  const states = result.diagnostics.groups.map((g) => g.state).sort();
  assert.deepEqual(states, ['supported', 'unseen'], `实际分组状态 ${JSON.stringify(result.diagnostics.groups)}`);
  assert.equal(result.reason, 'unseen-seam');
  assert.equal(result.score, 0, '有一条接缝无证据时不得给分');
});

test('同一平面两侧是不同件对时也必须各自举证', () => {
  const dims = { xStuds: 4, zStuds: 3, yPlates: 3 };
  const removed = [part('3010', [0, 0, 0]), part('3010', [0, 0, 1]), part('3010', [0, 0, 2])];
  // x=2 平面：z=0,1 行两侧是 (3003#0 | 3003#1)，z=2 行两侧是 (3004#2 | 3004#3)。
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0]), part('3004', [0, 0, 2]), part('3004', [2, 0, 2])];
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [view]), added);
  // 只画 z<2 那一段的缝：z=2 那条独立接缝没有证据。
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }], maskFilter: (point) => point[2] < 2 });
  const result = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-top'] }));
  assert.equal(result.supported, false);
  assert.equal(result.diagnostics.groups.length, 2, `实际分组 ${JSON.stringify(result.diagnostics.groups)}`);
  assert.ok(result.diagnostics.groups.some((g) => g.state === 'supported'));
  assert.ok(result.diagnostics.groups.some((g) => g.state !== 'supported'));
  assert.equal(result.score, 0);
});

test('接缝单位数超上限时直接否决，不得截断后假通过', () => {
  const dims = { xStuds: 12, zStuds: 12, yPlates: 1 };
  const removed = [];
  for (let x = 0; x < 12; x += 4) for (let z = 0; z < 12; z += 2) removed.push(part('3020', [x, 0, z]));
  const added = [];
  for (let x = 0; x < 12; x++) for (let z = 0; z < 12; z++) added.push(part('3024', [x, 0, z]));
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9, w: 96, h: 96, scale: 6 });
  const grid = occupy(makeGrid(dims, [view]), added);
  view.mask = new Uint8Array(96 * 96).fill(1);
  view.colorImg = new Uint8Array(96 * 96 * 3).fill(200);
  const result = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-top'] }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'budget-exceeded');
  assert.ok(result.diagnostics.newSeams > 96, `应超出上限，实际 ${result.diagnostics.newSeams}`);
  assert.equal(result.diagnostics.measured, 0, '超预算时不得留下「已测过」的部分结论');
  assert.equal(result.score, 0);
});

// ───────────────────────── 负样例：平坦 / 移位 / 已有缝 ─────────────────────────

test('平坦色块：照片上没有这条缝时保守否决', () => {
  const result = shape(scoreBoundaryEvidence({ ...expansionExample({ lines: [] }), catalog }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'flat-region');
  assert.equal(result.views, 1);
  assert.equal(result.score, 0);
  assert.ok(result.diagnostics.flat >= 1, '必须记录「照片上这里是平的」');
});

test('真实缝移位：照片上的缝不在预测平面上时不得凭邻近证据采纳', () => {
  const far = shape(scoreBoundaryEvidence({ ...expansionExample({ lines: [{ axis: 'x', plane: 2.5 }] }), catalog }));
  assert.equal(far.supported, false);
  assert.equal(far.reason, 'flat-region');

  const near = shape(scoreBoundaryEvidence({ ...expansionExample({ lines: [{ axis: 'x', plane: 2.15 }] }), catalog }));
  assert.equal(near.supported, false);
  assert.ok(['seam-not-localized', 'flat-region', 'insufficient-contrast'].includes(near.reason), near.reason);
});

test('基线已有缝不得冒领：替换前后同一平面都是缝 → 没有新增缝可核', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const removed = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }] });
  const result = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-top'] }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'no-new-seam');
  assert.equal(result.diagnostics.newSeams, 0);
});

test('隔壁已有缝落在对照线上：接缝与对照同时出现强梯度时不得算作定位明确的证据', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }, { axis: 'x', plane: 1.7 }, { axis: 'x', plane: 2.3 }] });
  const result = shape(scoreBoundaryEvidence({
    grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-top'],
  }));
  assert.equal(result.supported, false);
  assert.notEqual(result.reason, 'supported');
});

// ───────────────────────── 消失缝：照片上仍然存在时否决 ─────────────────────────

test('候选抹掉了照片上真实存在的缝 → removed-real-seam 并扣分', () => {
  const dims = { xStuds: 6, zStuds: 2, yPlates: 3 };
  const removed = [BRICK_2X4([0, 0, 0]), BRICK_2X2([4, 0, 0])];      // 缝在 x=4
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X4([2, 0, 0])];        // 缝移到 x=2，x=4 被抹掉
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9, w: 144, h: 96 });
  const grid = occupy(makeGrid(dims, [view]), removed);
  paint(grid, view, { lines: [{ axis: 'x', plane: 4 }] });           // 照片上 x=4 的缝是真的
  const result = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-top'] }));

  assert.equal(result.supported, false);
  assert.equal(result.reason, 'removed-real-seam');
  assert.ok(result.diagnostics.goneSeams > 0, '必须检出消失缝');
  assert.ok(result.diagnostics.goneStrong > 0, '照片上消失缝必须被实测为强');
  assert.ok(result.score <= 0.5, `消失真实缝必须扣分，实际 ${result.score}`);
});

test('同一几何但照片与候选一致（缝在 x=2、x=4 已消失）→ 正向通过', () => {
  const dims = { xStuds: 6, zStuds: 2, yPlates: 3 };
  const removed = [BRICK_2X4([0, 0, 0]), BRICK_2X2([4, 0, 0])];
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X4([2, 0, 0])];
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9, w: 144, h: 96 });
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }] });
  const result = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-top'] }));
  assert.equal(result.supported, true, result.reason);
  assert.equal(result.diagnostics.goneStrong, 0);
});

// ───────────────────────── 遮挡 / 掩膜边缘 / 采样退化 ─────────────────────────

test('被前景实体挡住：照片上看不到这条缝 → 不可见，不采纳', () => {
  const dims = { xStuds: 4, zStuds: 6, yPlates: 3 };
  const removed = [BRICK_2X4([0, 0, 1])];
  const added = [BRICK_2X2([0, 0, 1]), BRICK_2X2([2, 0, 1])];
  const wall = [BRICK_2X4([0, 0, 4])];                                // 相机（+z）前方的遮挡墙
  const view = makeView(dims, { photoId: 'photo-front', az: 0, el: 0, w: 96, h: 96 });
  const grid = occupy(makeGrid(dims, [view]), [...added, ...wall]);
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }] });
  const blocked = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-front'] }));
  assert.equal(blocked.supported, false);
  assert.equal(blocked.reason, 'no-visible-seam');
  assert.equal(blocked.views, 0);

  const open = makeView(dims, { photoId: 'photo-front', az: 0, el: 0, w: 96, h: 96 });
  const openGrid = occupy(makeGrid(dims, [open]), added);
  paint(openGrid, open, { lines: [{ axis: 'x', plane: 2 }] });
  const visible = shape(scoreBoundaryEvidence({ grid: openGrid, catalog, removed, added, evidence: ['photo-front'] }));
  assert.equal(visible.supported, true, visible.reason);
});

test('只有掩膜边缘：接缝落在前景/背景交界上时不得把边缘当成接缝', () => {
  const result = shape(scoreBoundaryEvidence({
    ...expansionExample({ maskFilter: (point) => point[0] < 2 }), catalog,
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'mask-edge');
  assert.equal(result.views, 0);
});

test('采样退化：横跨方向在照片上不足 10 px/格时不得凭噪声下结论', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  // az=90、el=26：顶面仍朝向相机（facing≈0.44），但横跨方向（+x）几乎正对视线，
  // 每格只投出 ≈8.8 px（< 10 px/格下限），剖面取样退化。
  const view = makeView(dims, { photoId: 'photo-top', az: 90, el: 26 });
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }] });
  const result = shape(scoreBoundaryEvidence({
    grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-top'],
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'degenerate-sampling');
  assert.equal(result.views, 0);
});

test('接缝被上层盖住、只剩掠射面：不算证据也不算反证（不可见）', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 6 };
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const cover = [BRICK_2X4([0, 3, 0])];                                // 整层压在接缝上方
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [view]), [...added, ...cover]);
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }] });
  const result = shape(scoreBoundaryEvidence({
    grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-top'],
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'no-visible-seam');
  assert.equal(result.views, 0);
});

// ───────────────────────── 视角选择与冲突 ─────────────────────────

test('非本题机位一律不用：evidence 之外的视角即使照片吻合也不提供证据', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const good = makeView(dims, { photoId: 'photo-good', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [good]), added);
  paint(grid, good, { lines: [{ axis: 'x', plane: 2 }] });
  const result = shape(scoreBoundaryEvidence({
    grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-other'],
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'no-evidence-views');
  assert.equal(result.views, 0);
});

test('视角互相冲突：一处证实、一处明确为平 → 保守否决', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const a = makeView(dims, { photoId: 'photo-a', az: 0, el: 89.9 });
  const b = makeView(dims, { photoId: 'photo-b', az: 180, el: 89.9 });
  const grid = occupy(makeGrid(dims, [a, b]), added);
  paint(grid, a, { lines: [{ axis: 'x', plane: 2 }] });
  paint(grid, b, { lines: [] });
  const result = shape(scoreBoundaryEvidence({
    grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-a', 'photo-b'],
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'view-conflict');
  assert.equal(result.views, 2);
  assert.equal(result.diagnostics.contradictingViews, 1);
  assert.ok(result.score < 0.5, '冲突必须压低分数');
});

test('两个视角都证实同一接缝时分数不低于单视角', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const a = makeView(dims, { photoId: 'photo-a', az: 0, el: 89.9 });
  const b = makeView(dims, { photoId: 'photo-b', az: 180, el: 89.9 });
  const grid = occupy(makeGrid(dims, [a, b]), added);
  paint(grid, a, { lines: [{ axis: 'x', plane: 2 }] });
  paint(grid, b, { lines: [{ axis: 'x', plane: 2 }] });
  const both = shape(scoreBoundaryEvidence({
    grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-a', 'photo-b'],
  }));
  const single = shape(scoreBoundaryEvidence({
    grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-a'],
  }));
  assert.equal(both.supported, true);
  assert.equal(both.views, 2);
  assert.ok(both.score >= single.score, `双视角 ${both.score} 不应低于单视角 ${single.score}`);
});

// ───────────────────────── 输入不可靠 / 无数据 ─────────────────────────

test('无数据必须 supported=false：缺视角、缺彩色图、缺 evidence 一律保守', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  const removed = [BRICK_2X4([0, 0, 0])];
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, view, { lines: [{ axis: 'x', plane: 2 }] });

  const noViews = new VoxelGrid(dims);
  occupy(noViews, added);
  assert.equal(shape(scoreBoundaryEvidence({ grid: noViews, catalog, removed, added, evidence: ['photo-top'] })).reason, 'no-grid-views');

  const noColor = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const noColorGrid = occupy(makeGrid(dims, [noColor]), added);
  const empty = shape(scoreBoundaryEvidence({ grid: noColorGrid, catalog, removed, added, evidence: ['photo-top'] }));
  assert.equal(empty.supported, false);
  assert.equal(empty.reason, 'no-view-data');

  const noEvidence = shape(scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: [] }));
  assert.equal(noEvidence.supported, false);
  assert.equal(noEvidence.reason, 'no-evidence-views');
});

test('不可靠输入（缺网格 / 缺目录 / 未知件号 / 非法落位 / 重复占用 / 越界）一律 invalid-input', () => {
  const base = expansionExample();
  const cases = [
    ['无 grid', { grid: null }],
    ['grid 缺 get', { grid: { xStuds: 4, yPlates: 3, zStuds: 2 } }],
    ['无 catalog', { catalog: null }],
    ['未知件号', { removed: [{ part: '99999', color: 4, at: [0, 0, 0], rot: 0 }] }],
    ['NaN 落位', { added: [{ part: '3003', color: 4, at: [0, NaN, 0], rot: 0 }] }],
    ['非整数落位', { added: [{ part: '3003', color: 4, at: [0, 0.5, 0], rot: 0 }] }],
    ['落位不是三元组', { added: [{ part: '3003', color: 4, at: [0, 0], rot: 0 }] }],
    ['非法旋转', { added: [{ part: '3003', color: 4, at: [0, 0, 0], rot: 45 }] }],
    ['缺颜色', { added: [{ part: '3003', at: [0, 0, 0], rot: 0 }] }],
    ['removed 不是数组', { removed: 'p1' }],
    ['同一格被两件占用', { added: [BRICK_2X2([0, 0, 0]), BRICK_2X2([0, 0, 0])] }],
    ['零件越出网格', { added: [BRICK_2X2([0, 0, 0]), BRICK_2X2([3, 0, 0])] }],
    ['evidence 不是字符串数组', { evidence: [1, 2] }],
    ['evidence 含空串', { evidence: ['  '] }],
  ];
  for (const [label, override] of cases) {
    const result = shape(scoreBoundaryEvidence({ ...base, catalog, ...override }));
    assert.equal(result.supported, false, label);
    assert.equal(result.reason, 'invalid-input', label);
    assert.equal(result.score, 0, label);
  }
  assert.equal(shape(scoreBoundaryEvidence()).reason, 'invalid-input');
  assert.equal(shape(scoreBoundaryEvidence({})).reason, 'invalid-input');
});

test('替换前后占据不等 → occupancy-mismatch（候选改了模型外形，本模块无权背书）', () => {
  const base = expansionExample();
  // 协调者实测复现：原件 1×3 砖被换成只覆盖 x=0,1 的两颗 1×1 砖。
  const dims = { xStuds: 3, zStuds: 1, yPlates: 3 };
  const view = makeView(dims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const removed = [part('3622', [0, 0, 0])];
  const short = [part('3005', [0, 0, 0]), part('3005', [1, 0, 0])];
  const grid = occupy(makeGrid(dims, [view]), short);
  paint(grid, view, { lines: [{ axis: 'x', plane: 1 }] });
  const shrunk = shape(scoreBoundaryEvidence({ grid, catalog, removed, added: short, evidence: ['photo-top'] }));
  assert.equal(shrunk.supported, false);
  assert.equal(shrunk.reason, 'occupancy-mismatch');

  // 占据扩大（补出格）同样拒绝。
  const wideDims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  const wideView = makeView(wideDims, { photoId: 'photo-top', az: 0, el: 89.9 });
  const wideAdded = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0]), BRICK_2X2([0, 0, 2])];
  const wideGrid = occupy(makeGrid(wideDims, [wideView]), wideAdded);
  paint(wideGrid, wideView, { lines: [{ axis: 'x', plane: 2 }] });
  const grown = shape(scoreBoundaryEvidence({
    grid: wideGrid, catalog, removed: [BRICK_2X4([0, 0, 0])], added: wideAdded, evidence: ['photo-top'],
  }));
  assert.equal(grown.supported, false);
  assert.equal(grown.reason, 'occupancy-mismatch');

  // 占据完全相等（同一批格换件）才进入图像判据。
  const same = shape(scoreBoundaryEvidence({ ...base, catalog }));
  assert.equal(same.reason, 'supported');
});

test('没有任何新增接缝（removed / added 为空）时不臆造证据', () => {
  const base = expansionExample();
  const result = shape(scoreBoundaryEvidence({ ...base, catalog, removed: [], added: [] }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'no-new-seam');
});

// ───────────────────────── 确定性 / 只读 / 真实网格兼容 ─────────────────────────

test('同样输入重复运行逐字一致，且不修改任何入参', () => {
  const input = expansionExample();
  const snapshot = JSON.stringify({ removed: input.removed, added: input.added, evidence: input.evidence });
  const dataBefore = Array.from(input.grid.data);
  const first = scoreBoundaryEvidence({ ...input, catalog });
  const second = scoreBoundaryEvidence({ ...input, catalog });

  assert.deepEqual(second, first);
  assert.deepEqual(JSON.stringify({ removed: input.removed, added: input.added, evidence: input.evidence }), snapshot);
  assert.deepEqual(Array.from(input.grid.data), dataBefore);
  assert.equal(shape(first).supported, true);
});

test('与真实 carveVisualHull 产出的 colorViews / projectVoxelToView 兼容', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const w = 128, h = 128;
  const mask = new Uint8Array(w * h).fill(1);
  const rgba = new Uint8Array(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    rgba[p * 4] = BASE[0]; rgba[p * 4 + 1] = BASE[1]; rgba[p * 4 + 2] = BASE[2]; rgba[p * 4 + 3] = 255;
  }
  const grid = carveVisualHull([{ az: 0, el: 89.9, roll: 0, mask, w, h, colorImg: rgba, photoId: 'photo-top',
    bbox: { minX: 0, maxX: w - 1, minY: 0, maxY: h - 1 } }], dims, { align: 'bbox' });
  const added = [BRICK_2X2([0, 0, 0]), BRICK_2X2([2, 0, 0])];
  grid.data.fill(0);
  occupy(grid, added);

  // 用网格自带的投影函数把真实接缝（x=2 平面、顶面）画进彩色图。
  const view = grid.colorViews[0];
  for (let x = 0; x <= 4; x += 0.01) {
    for (let z = 0; z <= 2; z += 0.01) {
      const [px, py] = grid.projectVoxelToView(x, dims.yPlates * PLATE, z, view);
      if (px < 0 || py < 0 || px >= w || py >= h) continue;
      if (Math.abs(x - 2) > SEAM_HALF_WIDTH) continue;
      const p = (py * w + px) * 4;
      view.colorImg[p] = SEAM[0]; view.colorImg[p + 1] = SEAM[1]; view.colorImg[p + 2] = SEAM[2];
    }
  }
  assert.equal(JSON.stringify(grid).includes('colorViews'), false, 'colorViews 必须保持不可枚举');

  const result = shape(scoreBoundaryEvidence({
    grid, catalog, removed: [BRICK_2X4([0, 0, 0])], added, evidence: ['photo-top'],
  }));
  assert.equal(result.supported, true, `真实网格口径下应被证实，实际 ${result.reason}`);
  assert.equal(result.views, 1);
  assert.equal(result.diagnostics.viewStates[0].photoId, 'photo-top');
});
