// Phase 17-G B —— `scoreStructureEvidence` 的独立图像证据回归（同步、纯函数、无 GT）。
//
// 契约（本文件只测 B 自己的接口，不假设 A 的行为）：
//   · `scoreStructureEvidence({ model, catalog, grid, removed, added })` 同步返回
//     `{ supported, reason, score, evidence }`，可 JSON 序列化，`score` 恒为有限数 ∈ [0,1]，
//     `evidence` 只放真正支持这次改动的照片 ID。
//   · 等占据（拆 / 合 / 移缝）：每条独立新增接缝各自举证；每条消失接缝各自实测清晰平坦、任何视角
//     都不得看到它；纯合并还要求当处有鉴别力（同局部平行真实缝可分辨，或多机位有效平坦）。
//   · 占据变化（单件自由端伸缩一格）：用真实前景掩膜比较改动前后的投影，被挡住 / 后方另有实体 /
//     不构成轮廓差的点一律排除。
//   · 每个改动至少两条非共线视线独立支持；退化 / 缺数据 / 空白 / 预算不足一律不通过。
//   · 没有任何真值输入，也没有按模型名 / 照片名 / 件号 / 置信度的特判。
//
// 所有用例都用**合成网格 + 合成 RGB/RGBA 照片**：照片由一个独立的迷你射线投射器按世界坐标画出
// 真实接缝线、真实颜色阶跃与真实轮廓，因此正样例与各种边界（平坦 / 移位 / 视角冲突 / 遮挡 /
// 掩膜边缘 / 大色块阶跃 / 一格增缩）都能精确构造。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { scoreStructureEvidence } from '../src/core/convert/choices/structure-evidence.js';
import { scoreBoundaryEvidence, seamMeasurement } from '../src/core/convert/choices/boundary-evidence.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../catalog/${name}.json`, import.meta.url), 'utf8'));
const catalog = { parts: load('parts').parts, colors: load('colors').colors };

const BASE = [200, 62, 48];          // 零件基色（红）
const OTHER = [40, 60, 180];         // 大色块阶跃用的另一种颜色（蓝）
const SEAM = [70, 22, 18];           // 真实接缝的暗线
const BACKGROUND = [245, 245, 240];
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

function makeView(dims, { photoId, az = 0, el = 0, roll = 0, w = 128, h = 128, scale = 20 }) {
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
  for (const piece of parts) {
    for (const b of partBoxes(piece, catalog.parts[piece.part])) {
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
 * 迷你射线投射器：按世界坐标画出「照片」。`lines` 是真实存在的接缝线（`{ axis, plane, below? }`），
 * 命中点离该平面足够近时涂成暗色（给了 `below` 就只画在该世界高度以下的面上，即只画在侧面）；
 * `colorAt` 可以按世界坐标给出另一侧的颜色（大色块阶跃 / 上层异色板）；
 * `shade(px, py, point)` 给出真实照片里的照明梯度（局部光滑、够宽，用来区分「有效平坦」与
 * 「一片空白」），可以按命中点的世界高度只照某一段（例如只照上层、下层侧面保持纯色）。
 */
function paint(source, views, { lines = [], color = BASE, colorAt = null, shade = null, stride = 4,
  maskFilter = null, halfWidth = SEAM_HALF_WIDTH } = {}) {
  for (const view of views) {
    const { w, h, cam, scale } = view;
    const mask = new Uint8Array(w * h);
    const img = new Uint8Array(w * h * stride);
    const reach = Math.hypot(source.xStuds, source.yPlates * PLATE, source.zStuds) + 1;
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
          if (!source.inBounds(cx, cy, cz) || !source.get(cx, cy, cz)) continue;
          let inside = s, outside = s + step;
          for (let i = 0; i < 10; i++) {
            const mid = (inside + outside) / 2;
            const mx = Math.floor(ox + cam.dir[0] * mid);
            const my = Math.floor((oy + cam.dir[1] * mid) / PLATE);
            const mz = Math.floor(oz + cam.dir[2] * mid);
            if (source.inBounds(mx, my, mz) && source.get(mx, my, mz)) inside = mid; else outside = mid;
          }
          hit = { point: [ox + cam.dir[0] * (inside + outside) / 2, oy + cam.dir[1] * (inside + outside) / 2,
            oz + cam.dir[2] * (inside + outside) / 2] };
          break;
        }
        const p = py * w + px;
        const i = p * stride;
        const visible = hit && (!maskFilter || maskFilter(hit.point));
        if (visible) mask[p] = 1;
        let rgb = !visible ? BACKGROUND : (colorAt ? colorAt(hit.point) : color);
        const onLine = visible && lines.some((l) => Math.abs(hit.point[l.axis === 'x' ? 0 : 2] - l.plane) <= halfWidth
          && (l.below === undefined || hit.point[1] < l.below));
        if (onLine) rgb = SEAM;
        const factor = visible && shade ? shade(px, py, hit.point) : 1;
        img[i] = Math.min(255, Math.round(rgb[0] * factor));
        img[i + 1] = Math.min(255, Math.round(rgb[1] * factor));
        img[i + 2] = Math.min(255, Math.round(rgb[2] * factor));
        if (stride === 4) img[i + 3] = visible ? 255 : 0;
      }
    }
    view.mask = mask;
    view.colorImg = img;
  }
  return views;
}

const part = (id, partId, at, rot = 0, color = 4) => ({ id, part: partId, color, at, rot });
/** 照片里可见的照明梯度：局部光滑（不破坏「平」判据），窗口内确有真实纹理。 */
const lightGradient = (px, py) => 1 + 0.3 * Math.sin(px / 20 + py / 25);
const topView = (dims, id = 'photo-top') => makeView(dims, { photoId: id, az: 0, el: 89.9 });
const obliqueView = (dims, id = 'photo-oblique') => makeView(dims, { photoId: id, az: 0, el: 45 });

function shape(result) {
  assert.deepEqual(Object.keys(result).sort(), ['evidence', 'reason', 'score', 'supported']);
  assert.equal(typeof result.supported, 'boolean');
  assert.equal(typeof result.reason, 'string');
  assert.ok(Array.isArray(result.evidence));
  assert.ok(result.evidence.every((id) => typeof id === 'string'));
  assert.ok(Number.isFinite(result.score) && result.score >= 0 && result.score <= 1);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, 'JSON 往返不得改变结构');
  if (!result.supported) {
    assert.equal(result.score, 0);
    assert.deepEqual(result.evidence, []);
  } else {
    assert.ok(result.evidence.length >= 2, '支持的改动必须给出至少两条证据视线');
  }
  return result;
}

// ───────────────────────── 等占据：拆件（新增接缝） ─────────────────────────

/**
 * 17-G 正样例：2×4 砖拆成两颗 2×2 砖（占据逐格相等），新增 x=2 平面接缝在照片里真实存在。
 */
function splitScene({ lines = [{ axis: 'x', plane: 2 }], photo = null, stride = 4 } = {}) {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const views = [topView(dims), obliqueView(dims)];
  const removed = [part('a', '3001', [0, 0, 0])];
  const added = [part('b', '3003', [0, 0, 0]), part('c', '3003', [2, 0, 0])];
  const grid = occupy(makeGrid(dims, views), added);
  paint(photo ?? grid, views, { lines, stride });
  const model = { parts: [{ id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0 }] };
  return { model, grid, removed, added, views, dims };
}

test('拆件正样例：照片在 x=2 平面都有真实缝 → 两条非共线视线支持，分数与证据可复核', () => {
  const result = shape(scoreStructureEvidence({ ...splitScene(), catalog }));
  assert.equal(result.supported, true, result.reason);
  assert.equal(result.reason, 'supported');
  assert.deepEqual(result.evidence.sort(), ['photo-oblique', 'photo-top']);
  assert.ok(result.score > 0.2, `正样例分数应明显为正，实际 ${result.score}`);
});

test('RGB（三通道）与 RGBA（四通道）两种彩色图口径结论一致', () => {
  for (const stride of [3, 4]) {
    const result = shape(scoreStructureEvidence({ ...splitScene({ stride }), catalog }));
    assert.equal(result.supported, true, `stride=${stride} → ${result.reason}`);
  }
});

test('平坦色块：照片上没有这条缝时保守否决（不许凭拟合网格下结论）', () => {
  const result = shape(scoreStructureEvidence({ ...splitScene({ lines: [] }), catalog }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'flat-region');
});

test('真实缝移位：照片上的缝不在预测平面上时不得凭邻近证据采纳', () => {
  for (const plane of [2.5, 1.5, 2.15]) {
    const result = shape(scoreStructureEvidence({ ...splitScene({ lines: [{ axis: 'x', plane }] }), catalog }));
    assert.equal(result.supported, false, `plane=${plane} 不得通过`);
    assert.ok(['flat-region', 'unseen-seam', 'insufficient-views'].includes(result.reason), result.reason);
  }
});

test('大色块交界冒充缝：两个同高同色件之间只有持久颜色阶跃、没有窄缝响应 → 不采纳', () => {
  const scene = splitScene();
  const split = (point) => (point[0] < 2 ? BASE : OTHER);
  paint(scene.grid, scene.views, { colorAt: split });
  const result = shape(scoreStructureEvidence({ ...scene, catalog }));
  assert.equal(result.supported, false, '只有颜色阶跃时不得当成真实缝');
  assert.equal(result.reason, 'unseen-seam');
});

test('视角冲突：一处证实、一处明确为平 → 保守否决', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const views = [topView(dims, 'photo-a'), obliqueView(dims, 'photo-b')];
  const removed = [part('a', '3001', [0, 0, 0])];
  const added = [part('b', '3003', [0, 0, 0]), part('c', '3003', [2, 0, 0])];
  const grid = occupy(makeGrid(dims, views), added);
  const flatGrid = occupy(makeGrid(dims, [views[1]]), added);
  paint(grid, [views[0]], { lines: [{ axis: 'x', plane: 2 }] });
  paint(flatGrid, [views[1]], { lines: [] });
  const result = shape(scoreStructureEvidence({
    model: { parts: [{ id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0 }] },
    catalog, grid, removed, added,
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'flat-region');
});

test('遮挡：缝被上方实体压住时该视角不算证据 → 只剩一条视线时否决', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  // 视场放大到 30 px/格：一片高的侧缝在斜视下也够长，避免落到「采样退化」而不是「被挡住」。
  const flatView = (id, el) => makeView(dims, { photoId: id, az: 0, el, scale: 30 });
  const removed = [part('a', '3001', [0, 0, 0])];
  const added = [part('b', '3003', [0, 0, 0]), part('c', '3003', [2, 0, 0])];
  const cover = [part('w', '3001', [0, 1, 0])];                    // 整层压在接缝上方：顶视无外露面
  const model = { parts: [removed[0], ...cover] };

  const openViews = [flatView('photo-top', 89.9), flatView('photo-oblique', 45)];
  const openGrid = occupy(makeGrid(dims, openViews), added);
  paint(openGrid, openViews, { lines: [{ axis: 'x', plane: 2 }] });
  const open = shape(scoreStructureEvidence({ model, catalog, grid: openGrid, removed, added }));
  assert.equal(open.supported, true, open.reason);

  const views = [flatView('photo-top', 89.9), flatView('photo-oblique', 45)];
  const grid = occupy(makeGrid(dims, views), [...added, ...cover]);
  paint(grid, views, { lines: [{ axis: 'x', plane: 2 }] });
  const blocked = shape(scoreStructureEvidence({ model, catalog, grid, removed, added }));
  assert.equal(blocked.supported, false);
  assert.equal(blocked.reason, 'single-view-evidence');
});

test('既存缝不得冒领：同一平面替换前后都是缝 → 没有结构改动可核', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const views = [topView(dims), obliqueView(dims)];
  const parts = [part('b', '3003', [0, 0, 0]), part('c', '3003', [2, 0, 0])];
  const same = [part('d', '3003', [0, 0, 0]), part('e', '3003', [2, 0, 0])];   // 逐格相等的新旧件
  const grid = occupy(makeGrid(dims, views), parts);
  paint(grid, views, { lines: [{ axis: 'x', plane: 2 }] });
  const result = shape(scoreStructureEvidence({
    model: { parts }, catalog, grid, removed: parts, added: same,
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'no-structural-change');
});

test('两条新缝各自只有一个机位作证时不得互相背书（逐缝证据 + 非共线）', () => {
  // 1×4 板拆成 1×1 + 1×2 + 1×1：x=1、x=3 两条独立新缝。
  const dims = { xStuds: 4, zStuds: 1, yPlates: 1 };
  const removed = [part('a', '3710', [0, 0, 0])];
  const added = [part('b0', '3024', [0, 0, 0]), part('b1', '3023', [1, 0, 0]),
    part('b2', '3024', [3, 0, 0])];
  const lines = [{ axis: 'x', plane: 1 }, { axis: 'x', plane: 3 }];
  const model = { parts: removed };

  // 正例（对照）：两个机位都各自看到两条缝 → 采纳，且 evidence 覆盖两条缝的支撑视角。
  const openViews = [topView(dims), obliqueView(dims)];
  const openGrid = occupy(makeGrid(dims, openViews), added);
  paint(openGrid, openViews, { lines });
  const open = shape(scoreStructureEvidence({ model, catalog, grid: openGrid, removed, added }));
  assert.equal(open.supported, true, open.reason);
  assert.deepEqual(open.evidence.sort(), ['photo-oblique', 'photo-top']);

  // 负例：顶视只看到 x=1、斜视只看到 x=3；两条缝各自只有一条视线 → 不得互相当作两条。
  const views = [topView(dims), obliqueView(dims)];
  const grid = occupy(makeGrid(dims, views), added);
  paint(grid, [views[0]], { lines, maskFilter: (point) => point[0] < 2 });
  paint(grid, [views[1]], { lines, maskFilter: (point) => point[0] >= 2 });
  const split = shape(scoreStructureEvidence({ model, catalog, grid, removed, added }));
  assert.equal(split.supported, false, '每条缝各自只有一条有效视线时不得放行');
  assert.equal(split.reason, 'single-view-evidence');
});

// ───────────────────────── 侧面被量到时：远场取样必须跟着那个面走 ─────────────────────────

/**
 * 只有**侧面**才看得见接缝的场景：2×4 砖拆成两颗 2×2 砖，缝线只画在世界高度 `Y_SIDE` 以下
 * （顶视看到的是平顶 → 顶面平；斜视才在被量到的侧面上看到这条缝）。两个斜视机位
 * （az=0 看 +z 面、az=180 看 −z 面）互不共线，且 30 px/格 保证一片高的侧面够长可测。
 */
const Y_SIDE = 0.36;                                 // 缝线只画在侧面那条带上（顶面高度 0.4 之上不画）
/**
 * 只有**侧面**才看得见接缝的场景：1×4 板拆成两颗 1×2 板（一片高、一格深），缝线只画在
 * `Y_SIDE` 以下——顶面因此是平的，只有被量到的侧面上有这条缝。两个斜视机位
 * （az=0 看 +z 面、az=180 看 −z 面）互不共线，30 px/格 保证一片高侧面够长可测。
 */
function sideSeamScene() {
  const dims = { xStuds: 4, zStuds: 1, yPlates: 1 };
  const views = [
    makeView(dims, { photoId: 'photo-side-a', az: 0, el: 45, scale: 30 }),
    makeView(dims, { photoId: 'photo-side-b', az: 180, el: 45, scale: 30 }),
  ];
  const removed = [part('a', '3710', [0, 0, 0])];
  const added = [part('b', '3023', [0, 0, 0]), part('c', '3023', [2, 0, 0])];
  const grid = occupy(makeGrid(dims, views), added);
  return { dims, views, removed, added, grid,
    model: { parts: [{ id: 'a', part: '3710', color: 4, at: [0, 0, 0], rot: 0 }] } };
}

test('真窄缝只在侧面上：远场取该侧面的两侧远处 → 仍然采纳（顶面是平的）', () => {
  const scene = sideSeamScene();
  paint(scene.grid, scene.views, { lines: [{ axis: 'x', plane: 2, below: Y_SIDE }] });
  const result = shape(scoreStructureEvidence({ ...scene, catalog }));
  assert.equal(result.supported, true, result.reason);
  assert.deepEqual(result.evidence.sort(), ['photo-side-a', 'photo-side-b']);
});

test('斜视侧面的持久颜色阶跃不得冒充窄缝（顶面同色也救不了它）', () => {
  const scene = sideSeamScene();
  // 侧面那条带上左侧红、右侧蓝（跨缝的持久色阶）；顶面（Y_SIDE 以上）两侧同色。
  const twoTone = (point) => (point[1] < Y_SIDE && point[0] > 2 ? OTHER : BASE);
  paint(scene.grid, scene.views, {
    lines: [{ axis: 'x', plane: 2, below: Y_SIDE }], colorAt: twoTone,
  });
  const result = shape(scoreStructureEvidence({ ...scene, catalog }));
  // 与上一个用例只差「侧面是否有持久色阶」：那边采纳、这边否决，说明远场确实跟着被量到的侧面走
  // （旧实现一律取顶面中心，这里顶面两侧同色，会把这条色阶放过去）。
  assert.equal(result.supported, false, '侧面只有大色块阶跃时不得采纳（旧实现在顶面取样会误判）');
  assert.equal(result.reason, 'unseen-seam');
});

test('贴着层边界：上层异色板压在缝上方时，远场不得取到上层的颜色（侧缝仍采纳）', () => {
  // 下层 2×4 板拆成两颗 2×2（缝在 x=2，只在侧面看得见），上层另铺两颗**异色**板；
  // 若把远场取样错放到「缝上方那一层」的像素上，就会把上层两色当成阶跃而误拒这条真缝。
  const dims = { xStuds: 4, zStuds: 2, yPlates: 2 };
  const views = [
    makeView(dims, { photoId: 'photo-side-a', az: 0, el: 45, scale: 30 }),
    makeView(dims, { photoId: 'photo-side-b', az: 180, el: 45, scale: 30 }),
  ];
  const removed = [part('a', '3020', [0, 0, 0])];                          // 2×4 板：y 0..1、z 0..2
  const added = [part('b', '3022', [0, 0, 0]), part('c', '3022', [2, 0, 0])];
  // 上层与下层同深（2×2 也是 z 0..2）：外挑会把侧缝自己挡掉，那是几何遮挡，不是本用例要测的事。
  const upper = [part('u0', '3022', [0, 1, 0], 0, 1), part('u1', '3022', [2, 1, 0], 0, 5)];
  const grid = occupy(makeGrid(dims, views), [...added, ...upper]);
  paint(grid, views, {
    lines: [{ axis: 'x', plane: 2, below: Y_SIDE }],
    // 上层（y >= 0.4）是两颗异色板；下层侧面只有一条真窄缝、两侧同色。
    colorAt: (point) => (point[1] >= 0.4 ? (point[0] > 2 ? OTHER : [250, 250, 250]) : BASE),
  });
  const result = shape(scoreStructureEvidence({
    model: { parts: [removed[0], ...upper] }, catalog, grid, removed, added,
  }));
  assert.equal(result.supported, true, `上层异色板不得让这条真侧缝被误拒：${result.reason}`);
});

// ───────────────────────── 等占据：合并 / 移缝（消失接缝） ─────────────────────────

/**
 * 纯合并：四颗 1×1 板合成两颗 1×2 板。x=1 消失（合并），x=2 / x=3 是既有真实缝
 * （同一局部的平行真实缝，用来证明「当处有鉴别力」）。
 */
function mergeScene({ lines = [{ axis: 'x', plane: 2 }, { axis: 'x', plane: 3 }], shade = null } = {}) {
  const dims = { xStuds: 4, zStuds: 1, yPlates: 1 };
  const views = [topView(dims), obliqueView(dims)];
  const removed = [
    part('a0', '3024', [0, 0, 0]), part('a1', '3024', [1, 0, 0]),
    part('a2', '3024', [2, 0, 0]), part('a3', '3024', [3, 0, 0]),
  ];
  const added = [
    part('b0', '3023', [0, 0, 0]), part('b2', '3024', [2, 0, 0]), part('b3', '3024', [3, 0, 0]),
  ];
  const grid = occupy(makeGrid(dims, views), added);
  paint(grid, views, { lines, shade });
  return { model: { parts: removed }, grid, removed, added, views, dims };
}

test('纯合并正样例：消失缝实测清晰平坦，同局部另有平行真实缝可分辨 → 采纳', () => {
  const result = shape(scoreStructureEvidence({ ...mergeScene(), catalog }));
  assert.equal(result.supported, true, result.reason);
  assert.equal(result.reason, 'supported');
  assert.equal(result.evidence.length >= 2, true);
});

test('多机位有效平坦同样算鉴别力：照片有真实纹理（无相邻缝）但两机位都确证为平 → 采纳', () => {
  const result = shape(scoreStructureEvidence({
    ...mergeScene({ lines: [], shade: lightGradient }), catalog,
  }));
  assert.equal(result.supported, true, result.reason);
});

test('纯色 / 一片空白不算鉴别力：既无相邻真实缝、照片也没有纹理 → 否决', () => {
  const result = shape(scoreStructureEvidence({ ...mergeScene({ lines: [], shade: null }), catalog }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'gone-seam-flat-unproven');
});

test('消失缝在照片里仍真实存在 → removed-real-seam，且不给分', () => {
  const result = shape(scoreStructureEvidence({
    ...mergeScene({ lines: [{ axis: 'x', plane: 1 }, { axis: 'x', plane: 2 }, { axis: 'x', plane: 3 }] }), catalog,
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'removed-real-seam');
});

test('每条消失缝各自举证：一条被遮住无信息时不得用另一条的平坦结论顶替', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 1 };
  const views = [topView(dims), obliqueView(dims)];
  const row = (z) => [
    part(`a${z}0`, '3024', [0, 0, z]), part(`a${z}1`, '3024', [1, 0, z]),
    part(`a${z}2`, '3024', [2, 0, z]), part(`a${z}3`, '3024', [3, 0, z]),
  ];
  const mergedRow = (z) => [part(`b${z}0`, '3023', [0, 0, z]), part(`b${z}2`, '3024', [2, 0, z]), part(`b${z}3`, '3024', [3, 0, z])];
  const removed = [...row(0), ...row(1)];
  const added = [...mergedRow(0), ...mergedRow(1)];
  const grid = occupy(makeGrid(dims, views), added);
  const lines = [{ axis: 'x', plane: 2 }, { axis: 'x', plane: 3 }];
  // z=1 那一行整行被掩膜挖掉：它的消失缝没有任何可用信息。
  paint(grid, views, { lines, maskFilter: (point) => point[2] < 1 });
  const result = shape(scoreStructureEvidence({
    model: { parts: removed }, catalog, grid, removed, added,
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'gone-seam-flat-unproven');
});

test('移缝（多→多）：新缝被证实、消失缝平坦 → 采纳；新缝无证据 → 否决', () => {
  const dims = { xStuds: 4, zStuds: 1, yPlates: 1 };
  const removed = [part('a0', '3023', [0, 0, 0]), part('a1', '3023', [2, 0, 0])];   // 缝在 x=2
  const added = [part('b0', '3024', [0, 0, 0]), part('b1', '3023', [1, 0, 0]),
    part('b2', '3024', [3, 0, 0])];                                                 // 缝移到 x=1 / x=3
  const model = { parts: removed };

  const views = [topView(dims, 'photo-top'), obliqueView(dims, 'photo-oblique')];
  const good = occupy(makeGrid(dims, views), added);
  paint(good, views, { lines: [{ axis: 'x', plane: 1 }, { axis: 'x', plane: 3 }], shade: lightGradient });
  const accepted = shape(scoreStructureEvidence({ model, catalog, grid: good, removed, added }));
  assert.equal(accepted.supported, true, accepted.reason);

  const flatViews = [topView(dims, 'photo-top'), obliqueView(dims, 'photo-oblique')];
  const flat = occupy(makeGrid(dims, flatViews), added);
  paint(flat, flatViews, { lines: [] });
  const rejected = shape(scoreStructureEvidence({ model, catalog, grid: flat, removed, added }));
  assert.equal(rejected.supported, false);
  assert.equal(rejected.reason, 'flat-region');
});

test('鉴别力要量在被量到的那条缝隙处：纯色侧面不得借用上层纹理', () => {
  // 下层 1×2+1×2 合并成 1×4（缝 x=2 消失），上面整层压住 → 平的实测只能落在侧面上。
  const dims = { xStuds: 4, zStuds: 2, yPlates: 2 };
  const sideViews = () => [
    makeView(dims, { photoId: 'photo-side-a', az: 0, el: 45, scale: 30 }),
    makeView(dims, { photoId: 'photo-side-b', az: 180, el: 45, scale: 30 }),
  ];
  const removed = [part('a0', '3023', [0, 0, 0]), part('a1', '3023', [2, 0, 0])];
  const added = [part('b0', '3710', [0, 0, 0])];
  // 上层与下层同深（不做外挑），否则侧缝会被上层自己挡住 —— 那是几何遮挡，不是本用例要测的事。
  const upper = [part('u0', '3023', [0, 1, 0], 0, 1), part('u1', '3023', [2, 1, 0], 0, 5)];
  const model = { parts: [...removed, ...upper] };

  // 只有上层有照明纹理、下层侧面是纯色 → 当处没有鉴别力，不得采纳。
  const blankViews = sideViews();
  const blankGrid = occupy(makeGrid(dims, blankViews), [...added, ...upper]);
  paint(blankGrid, blankViews, {
    shade: (px, py, point) => (point && point[1] >= 0.4 ? lightGradient(px, py) : 1),
  });
  const blank = shape(scoreStructureEvidence({ model, catalog, grid: blankGrid, removed, added }));
  assert.equal(blank.supported, false, '纯色的那条缝隙处不构成「有效平坦」');
  assert.equal(blank.reason, 'gone-seam-flat-unproven');

  // 侧面本身也有真实纹理 → 当处有鉴别力，采纳。
  const litViews = sideViews();
  const litGrid = occupy(makeGrid(dims, litViews), [...added, ...upper]);
  paint(litGrid, litViews, { shade: lightGradient });
  const lit = shape(scoreStructureEvidence({ model, catalog, grid: litGrid, removed, added }));
  assert.equal(lit.supported, true, lit.reason);
});

// ───────────────────────── 占据变化：一格伸缩 ─────────────────────────

/**
 * 单件自由端增长一格：1×2 板 → 1×3 板（x 端 +1 格），旁边另有一颗上层板把全局边界撑住，
 * 让改动本身不改变模型的六个边界。
 */
function growScene({ photoParts = null } = {}) {
  const dims = { xStuds: 6, zStuds: 2, yPlates: 3 };
  const views = [topView(dims), makeView(dims, { photoId: 'photo-oblique', az: 0, el: 60 })];
  const before = [part('p', '3023', [0, 0, 0])];                    // x 0..2、z 0..1、y 0..1
  const after = [part('p2', '3623', [0, 0, 0])];                    // x 0..3
  const base = [part('base', '3003', [4, 0, 0])];                   // 远处一颗砖撑住全局边界
  const model = { parts: [...before, ...base] };
  const occupied = [...after, ...base];
  const grid = occupy(makeGrid(dims, views), occupied);
  const source = occupy(makeGrid(dims, []), photoParts ?? occupied);
  paint(source, views, {});
  return { model, grid, removed: before, added: after, views, dims };
}

/** 同一场景反过来的缩短：1×3 板 → 1×2 板。 */
function trimScene({ photoParts = null } = {}) {
  const dims = { xStuds: 6, zStuds: 2, yPlates: 3 };
  const views = [topView(dims), makeView(dims, { photoId: 'photo-oblique', az: 0, el: 60 })];
  const before = [part('p', '3623', [0, 0, 0])];
  const after = [part('p2', '3023', [0, 0, 0])];
  const base = [part('base', '3003', [4, 0, 0])];
  const model = { parts: [...before, ...base] };
  const occupied = [...after, ...base];
  const grid = occupy(makeGrid(dims, views), occupied);
  const source = occupy(makeGrid(dims, []), photoParts ?? occupied);
  paint(source, views, {});
  return { model, grid, removed: before, added: after, views, dims };
}

test('一格增长正样例：照片真的多出这一格 → 两条非共线视线支持', () => {
  const scene = growScene();
  const result = shape(scoreStructureEvidence({ ...scene, catalog }));
  assert.equal(result.supported, true, result.reason);
  assert.equal(result.evidence.length >= 2, true);
  assert.ok(result.score > 0.2, `实际 ${result.score}`);
});

test('一格增长反例：照片上没有这一格 → 轮廓不一致，否决', () => {
  const scene = growScene();
  const short = [part('p', '3023', [0, 0, 0]), part('base', '3003', [4, 0, 0])];
  const source = occupy(makeGrid(scene.dims, []), short);
  paint(source, scene.views, {});
  const result = shape(scoreStructureEvidence({ ...scene, catalog }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'silhouette-mismatch');
});

test('一格缩短正样例与反例（照片与候选一致才采纳）', () => {
  const accepted = shape(scoreStructureEvidence({ ...trimScene(), catalog }));
  assert.equal(accepted.supported, true, accepted.reason);

  const scene = trimScene();
  const long = [part('p', '3623', [0, 0, 0]), part('base', '3003', [4, 0, 0])];
  const source = occupy(makeGrid(scene.dims, []), long);
  paint(source, scene.views, {});
  const rejected = shape(scoreStructureEvidence({ ...scene, catalog }));
  assert.equal(rejected.supported, false);
  assert.equal(rejected.reason, 'silhouette-mismatch');
});

test('端部不自由（新格贴着别的件，会增缝）→ end-not-free', () => {
  const dims = { xStuds: 6, zStuds: 2, yPlates: 3 };
  const views = [topView(dims), obliqueView(dims)];
  const before = [part('p', '3023', [0, 0, 0])];
  const after = [part('p2', '3623', [0, 0, 0])];
  const neighbour = [part('n', '3024', [3, 0, 0])];                 // 新格 x=2 的隔壁
  const base = [part('base', '3003', [4, 0, 0])];
  const occupied = [...after, ...neighbour, ...base];
  const grid = occupy(makeGrid(dims, views), occupied);
  paint(grid, views, {});
  const result = shape(scoreStructureEvidence({
    model: { parts: [...before, ...neighbour, ...base] }, catalog, grid, removed: before, added: after,
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'end-not-free');
});

test('宽 2 的整排伸缩不算「一个 XZ 格」→ occupancy-mismatch', () => {
  const dims = { xStuds: 3, zStuds: 4, yPlates: 2 };
  const views = [topView(dims), obliqueView(dims)];
  const before = [part('p', '3022', [0, 0, 0])];                    // 2×2 板
  const after = [part('p2', '3021', [0, 0, 0])];                    // 2×3 板：整排 +1 格
  const grid = occupy(makeGrid(dims, views), after);
  paint(grid, views, {});
  const result = shape(scoreStructureEvidence({
    model: { parts: before }, catalog, grid, removed: before, added: after,
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'occupancy-mismatch');
});

test('全空 / 全满前景掩膜不算伸缩证据（没有可归因的轮廓）', () => {
  for (const fill of [0, 1]) {
    const grow = growScene();
    for (const view of grow.views) {
      view.mask.fill(fill);
      view.colorImg.fill(200);
      if (view.colorImg.length === view.w * view.h * 4) {
        for (let p = 0; p < view.w * view.h; p++) view.colorImg[p * 4 + 3] = view.mask[p] ? 255 : 0;
      }
    }
    const grown = shape(scoreStructureEvidence({ ...grow, catalog }));
    assert.equal(grown.supported, false, `全${fill ? '满' : '空'}掩膜不得支持增长：${grown.reason}`);

    const trim = trimScene();
    for (const view of trim.views) view.mask.fill(fill);
    const trimmed = shape(scoreStructureEvidence({ ...trim, catalog }));
    assert.equal(trimmed.supported, false, `全${fill ? '满' : '空'}掩膜不得支持缩短：${trimmed.reason}`);
  }
});

test('全局六个边界改变（件本身就是全局极值）→ bounds-changed', () => {
  const dims = { xStuds: 4, zStuds: 1, yPlates: 1 };
  const views = [topView(dims), obliqueView(dims)];
  const before = [part('p', '3023', [0, 0, 0])];
  const after = [part('p2', '3623', [0, 0, 0])];
  const grid = occupy(makeGrid(dims, views), after);
  paint(grid, views, {});
  const result = shape(scoreStructureEvidence({
    model: { parts: before }, catalog, grid, removed: before, added: after,
  }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'bounds-changed');
});

// ───────────────────────── 不可靠输入 / 无数据 / 预算 ─────────────────────────

test('非普通件（圆 / SNOT 等）、颜色或层高不同、外形改变过多一律保守拒绝', () => {
  const base = splitScene();
  const cases = [
    ['圆件', { removed: [part('a', '3062b', [0, 0, 0])], added: [part('b', '3062b', [0, 0, 0])] }, 'not-plain-part'],
    ['颜色不同', { added: [part('b', '3003', [0, 0, 0], 0, 1), part('c', '3003', [2, 0, 0], 0, 1)] }, 'color-mismatch'],
    ['层高不同', { added: [part('b', '3020', [0, 0, 0]), part('c', '3003', [2, 0, 0])] }, 'layer-mismatch'],
    ['占据变化不合规则', { added: [part('b', '3005', [0, 0, 0])] }, 'occupancy-mismatch'],
  ];
  for (const [label, override, reason] of cases) {
    const result = shape(scoreStructureEvidence({ ...base, catalog, ...override }));
    assert.equal(result.supported, false, label);
    assert.equal(result.reason, reason, label);
  }
});

test('件 ID 不完整 / 重复 / removed 不在模型里 → invalid-input', () => {
  const base = splitScene();
  const noId = [{ part: '3001', color: 4, at: [0, 0, 0], rot: 0 }];
  const dupIds = [part('b', '3003', [0, 0, 0]), part('b', '3003', [2, 0, 0])];
  const overlap = [{ id: 'a', part: '3003', color: 4, at: [2, 0, 0], rot: 0 }];
  const cases = [
    ['removed 缺 id', { removed: noId }],
    ['added 缺 id', { added: dupIds }],
    ['新旧 id 重号', { added: [{ ...base.added[0], id: 'a' }, base.added[1]] }],
    ['removed 不在模型里', { model: { parts: [{ id: 'zz', part: '3001', color: 4, at: [0, 0, 0], rot: 0 }] } }],
    ['同占据也没有该件', { added: overlap }],
  ];
  for (const [label, override] of cases) {
    const result = shape(scoreStructureEvidence({ ...base, catalog, ...override }));
    assert.equal(result.supported, false, label);
    assert.equal(result.reason, 'invalid-input', label);
  }
});

test('缺网格 / 缺目录 / 缺模型 / 非法落位 / 未知件号一律 invalid-input', () => {
  const base = splitScene();
  const cases = [
    ['无 grid', { grid: null }],
    ['grid 缺 projectVoxelToView', { grid: { xStuds: 4, yPlates: 3, zStuds: 2, get: () => 0, idx: () => 0 } }],
    ['无 catalog', { catalog: null }],
    ['无 model', { model: null }],
    ['未知件号', { added: [part('b', '99999', [0, 0, 0])] }, 'not-plain-part'],
    ['非整数落位', { added: [part('b', '3003', [0, 0.5, 0])] }, 'not-plain-part'],
    ['非法旋转', { added: [part('b', '3003', [0, 0, 0], 45)] }, 'not-plain-part'],
    ['同一格两件', { added: [part('b', '3003', [0, 0, 0]), part('c', '3003', [0, 0, 0])] }],
    ['零件越界', { added: [part('b', '3003', [0, 0, 0]), part('c', '3003', [3, 0, 0])] }],
  ];
  for (const [label, override, reason = 'invalid-input'] of cases) {
    const result = shape(scoreStructureEvidence({ ...base, catalog, ...override }));
    assert.equal(result.supported, false, label);
    assert.equal(result.reason, reason, label);
  }
  assert.equal(shape(scoreStructureEvidence()).reason, 'invalid-input');
});

test('缺彩色图 / 只有一条视线 / 超预算：不可测一律否决，不截断后假通过', () => {
  const scene = splitScene();
  const noColor = [topView(scene.dims), obliqueView(scene.dims)];
  const gridNoColor = occupy(makeGrid(scene.dims, noColor), scene.added);
  const noColorResult = shape(scoreStructureEvidence({
    model: scene.model, catalog, grid: gridNoColor, removed: scene.removed, added: scene.added,
  }));
  assert.equal(noColorResult.supported, false);
  assert.equal(noColorResult.reason, 'no-view-data');

  const single = [topView(scene.dims)];
  const singleGrid = occupy(makeGrid(scene.dims, single), scene.added);
  paint(singleGrid, single, { lines: [{ axis: 'x', plane: 2 }] });
  const singleResult = shape(scoreStructureEvidence({
    model: scene.model, catalog, grid: singleGrid, removed: scene.removed, added: scene.added,
  }));
  assert.equal(singleResult.supported, false);
  assert.equal(singleResult.reason, 'insufficient-views');

  // 12×12 一格铺满：新增接缝单位数超上限 → budget-exceeded，不留「测了一半」的结论。
  const dims = { xStuds: 12, zStuds: 12, yPlates: 1 };
  const views = [topView(dims), obliqueView(dims)];
  const removed = [];
  for (let x = 0; x < 12; x += 4) for (let z = 0; z < 12; z += 2) removed.push(part(`r${x}_${z}`, '3020', [x, 0, z]));
  const added = [];
  for (let x = 0; x < 12; x++) for (let z = 0; z < 12; z++) added.push(part(`a${x}_${z}`, '3024', [x, 0, z]));
  const grid = occupy(makeGrid(dims, views), added);
  paint(grid, views, {});
  const result = shape(scoreStructureEvidence({ model: { parts: removed }, catalog, grid, removed, added }));
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'budget-exceeded');
});

test('同输入重复运行逐字一致，且不修改任何入参', () => {
  const scene = splitScene();
  const input = { ...scene, catalog };
  const snapshot = JSON.stringify({ removed: scene.removed, added: scene.added, model: scene.model });
  const first = scoreStructureEvidence(input);
  const second = scoreStructureEvidence(input);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify({ removed: scene.removed, added: scene.added, model: scene.model }), snapshot);
});

// ───────────────────────── 旧 17-D 边界回归 ─────────────────────────

test('旧 17-D 边界回归：`scoreBoundaryEvidence` 的正 / 负结论与复用原语都未变', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
  const removed = [part('a', '3001', [0, 0, 0])];
  const added = [part('b', '3003', [0, 0, 0]), part('c', '3003', [2, 0, 0])];
  const view = topView(dims, 'photo-top');
  const grid = occupy(makeGrid(dims, [view]), added);
  paint(grid, [view], { lines: [{ axis: 'x', plane: 2 }] });
  const good = scoreBoundaryEvidence({ grid, catalog, removed, added, evidence: ['photo-top'] });
  assert.equal(good.supported, true);
  assert.equal(good.diagnostics.newSeams, 6);
  assert.equal(good.diagnostics.groups.length, 1);

  const flat = occupy(makeGrid(dims, [topView(dims, 'photo-top')]), added);
  paint(flat, [flat.colorViews[0]], { lines: [] });
  const bad = scoreBoundaryEvidence({ grid: flat, catalog, removed, added, evidence: ['photo-top'] });
  assert.equal(bad.supported, false);
  assert.equal(bad.reason, 'flat-region');

  // 转出的实测原语保持同一口径：归属差 / 分组 / 实测。
  assert.deepEqual(Object.keys(seamMeasurement).sort(),
    ['groupSeams', 'measureSeam', 'ownership', 'partCells', 'seamDiff', 'seamFaces']);
  const bMap = seamMeasurement.ownership(removed, catalog, grid);
  const aMap = seamMeasurement.ownership(added, catalog, grid);
  const diff = seamMeasurement.seamDiff(bMap, aMap);
  assert.equal(diff.newSeams.length, 6);
  assert.equal(diff.goneSeams.length, 0);
  assert.equal(diff.baseline.length, 0);
});
