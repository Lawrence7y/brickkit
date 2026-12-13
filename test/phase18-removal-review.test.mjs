// Phase 18-E2 —— `reviewRemovedSeams` 合成正负控回归测试（零真值、零历史报告、零外部 I/O）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PLATE } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { replayCandidates } from '../tools/candidate-replay.mjs';
import { inspectCandidateSeams } from '../tools/seam-visibility.mjs';
import { reviewRemovedSeams } from '../tools/seam-removal-review.mjs';
import { CATALOG as catalog, cellsOf } from './helpers/structure-fixture.mjs';

const BASE = [200, 62, 48];
const SEAM = [55, 18, 14];
const BG = [245, 245, 240];
const SEAM_HALF_WIDTH = 0.055;

// ───────────────────────── 合成相机 / 网格 / 射线绘图 ─────────────────────────

function makeCam(az, el, roll = 0, dirScale = 1) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180, r = (roll * Math.PI) / 180;
  const dir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  const xc = [Math.cos(a), 0, -Math.sin(a)];
  const yc = [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)];
  const cosR = Math.cos(r), sinR = Math.sin(r);
  return {
    dir: dir.map((v) => v * dirScale),
    _unitDir: dir,
    u_axis: [cosR * xc[0] + sinR * yc[0], cosR * xc[1] + sinR * yc[1], cosR * xc[2] + sinR * yc[2]],
    v_axis: [-sinR * xc[0] + cosR * yc[0], -sinR * xc[1] + cosR * yc[1], -sinR * xc[2] + cosR * yc[2]],
  };
}

function makeView(dims, { photoId, az = 0, el = 35, roll = 0, w = 160, h = 160, scale = 22, dirScale = 1 }) {
  const cam = makeCam(az, el, roll, dirScale);
  cam.cx = dims.xStuds / 2;
  cam.cy = (dims.yPlates * PLATE) / 2;
  cam.cz = dims.zStuds / 2;
  return { photoId, az, el, roll, w, h, scale, cam, mask: null, colorImg: null };
}

function makeGrid(dims, views, parts) {
  const grid = new VoxelGrid(dims);
  for (const p of parts) {
    for (const [x, y, z] of cellsOf(p)) grid.set(x, y, z, 1);
  }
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

/**
 * 迷你正交射线渲染器：按真实世界坐标绘制砖面与窄暗缝。
 * `lines` 支持 `{ axis: 'x'|'y'|'z', plane, xRange?, yRange?, zRange?, halfWidth?, color? }`。
 */
function paintViews(grid, views, {
  lines = [], color = BASE, shade = null, stride = 4, maskFilter = null, alpha = 255,
} = {}) {
  for (const view of views) {
    const { w, h, cam, scale } = view;
    const unitDir = cam._unitDir ?? (() => {
      const n = Math.hypot(cam.dir[0], cam.dir[1], cam.dir[2]);
      return [cam.dir[0] / n, cam.dir[1] / n, cam.dir[2] / n];
    })();
    const mask = new Uint8Array(w * h);
    const img = new Uint8Array(w * h * stride);
    const reach = Math.hypot(grid.xStuds, grid.yPlates * PLATE, grid.zStuds) + 1;
    const step = 0.025;
    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        const xc = (px - w / 2) / scale, yc = (h / 2 - py) / scale;
        const ox = cam.cx + xc * cam.u_axis[0] + yc * cam.v_axis[0];
        const oy = cam.cy + xc * cam.u_axis[1] + yc * cam.v_axis[1];
        const oz = cam.cz + xc * cam.u_axis[2] + yc * cam.v_axis[2];
        let hit = null;
        for (let s = reach; s > -reach; s -= step) {
          const cx = Math.floor(ox + unitDir[0] * s);
          const cy = Math.floor((oy + unitDir[1] * s) / PLATE);
          const cz = Math.floor(oz + unitDir[2] * s);
          if (!grid.inBounds(cx, cy, cz) || !grid.get(cx, cy, cz)) continue;
          let inside = s, outside = s + step;
          for (let k = 0; k < 10; k++) {
            const mid = (inside + outside) * 0.5;
            const mx = Math.floor(ox + unitDir[0] * mid);
            const my = Math.floor((oy + unitDir[1] * mid) / PLATE);
            const mz = Math.floor(oz + unitDir[2] * mid);
            if (grid.inBounds(mx, my, mz) && grid.get(mx, my, mz)) inside = mid;
            else outside = mid;
          }
          const t = (inside + outside) * 0.5;
          hit = [ox + unitDir[0] * t, oy + unitDir[1] * t, oz + unitDir[2] * t];
          break;
        }
        const p = py * w + px;
        const i = p * stride;
        const visible = Boolean(hit) && (!maskFilter || maskFilter(hit, px, py));
        if (visible) mask[p] = 1;
        let rgb = visible ? color : BG;
        if (visible) {
          for (const l of lines) {
            const coord = l.axis === 'x' ? hit[0] : (l.axis === 'y' ? hit[1] : hit[2]);
            const hw = l.halfWidth ?? SEAM_HALF_WIDTH;
            if (Math.abs(coord - l.plane) > hw) continue;
            if (l.xRange && (hit[0] < l.xRange[0] || hit[0] > l.xRange[1])) continue;
            if (l.yRange && (hit[1] < l.yRange[0] || hit[1] > l.yRange[1])) continue;
            if (l.zRange && (hit[2] < l.zRange[0] || hit[2] > l.zRange[1])) continue;
            rgb = l.color ?? SEAM;
            break;
          }
        }
        const f = visible && shade ? shade(px, py, hit) : 1;
        img[i] = Math.max(0, Math.min(255, Math.round(rgb[0] * f)));
        img[i + 1] = Math.max(0, Math.min(255, Math.round(rgb[1] * f)));
        img[i + 2] = Math.max(0, Math.min(255, Math.round(rgb[2] * f)));
        if (stride === 4) img[i + 3] = visible ? alpha : 0;
      }
    }
    view.mask = mask;
    view.colorImg = img;
  }
}

const part = (id, code, at, rot = 0, color = 4) => ({ id, part: code, at, rot, color, step: 1 });

function assertContract(res) {
  assert.equal(typeof res.valid, 'boolean');
  assert.equal(typeof res.score, 'number');
  assert.ok(Number.isFinite(res.score) && res.score >= 0 && res.score <= 1, `非法分数 ${res.score}`);
  assert.equal(typeof res.reason, 'string');
  assert.ok(res.reason.length > 0);
  assert.deepEqual(JSON.parse(JSON.stringify(res)), res, '返回结果须可无损 JSON 序列化');
  if (!res.valid) assert.equal(res.score, 0, `拒绝时分数须为 0，实际 ${res.score}`);
  else assert.ok(res.score > 0, `通过时分数须为正，实际 ${res.score}`);
  return res;
}

/**
 * 标准双层砖墙场景（6×1×6，全同色）：
 *   下层 y=0..3：b0(0..2) + b1(2..4) + b2(4..6)（已知不变真缝在 x=4）
 *   上层 y=3..6：u0(0..3) + u1(3..6)（跨缝压住下层，确保移缝候选物理可行）
 *   重铺候选（kind='split'）：把 b0+b1 替换为 1×1(0..1) + 1×2(1..3) + 1×1(3..4)
 *     → 新增缝 x=1, x=3；消失旧缝 x=2；局部同向不变真缝 x=4（及上层 x=3）。
 */
function retileSplitScene({
  views = null,
  lines = [{ axis: 'x', plane: 4, yRange: [0, 3 * PLATE] }],
  shade = null,
  stride = 4,
  maskFilter = null,
  useReplay = false,
} = {}) {
  const dims = { xStuds: 6, yPlates: 6, zStuds: 1 };
  const baseViews = views ?? [
    makeView(dims, { photoId: 'v-front', az: 0, el: 20, scale: 22 }),
    makeView(dims, { photoId: 'v-angle', az: 38, el: 25, scale: 22 }),
  ];
  const baselineParts = [
    part('b0', '3004', [0, 0, 0]),
    part('b1', '3004', [2, 0, 0]),
    part('b2', '3004', [4, 0, 0]),
    part('u0', '3009', [0, 3, 0]),
  ];
  const model = { format: 'brickbuild', parts: baselineParts };
  const grid = makeGrid(dims, baseViews, baselineParts);
  paintViews(grid, baseViews, { lines, shade, stride, maskFilter });

  let candidate;
  if (useReplay) {
    const replay = replayCandidates({ model, catalog, grid });
    candidate = replay.candidates.find((c) => {
      if (c.kind !== 'split' || !c.physical.valid) return false;
      const insp = inspectCandidateSeams({ model: replay.baseline, catalog, grid, candidate: c });
      return insp.reason === 'ok'
        && insp.groups.some((g) => g.change === 'gone')
        && insp.groups.some((g) => g.change === 'new');
    });
    assert.ok(candidate, 'replayCandidates 应能产出同时含 new 与 gone 且物理可行的真实 split 候选');
    const inspection = inspectCandidateSeams({ model: replay.baseline, catalog, grid, candidate });
    return { model: replay.baseline, candidate, grid, catalog, inspection, views: baseViews };
  }

  const added = [
    part('n0', '3005', [0, 0, 0]),
    part('n1', '3004', [1, 0, 0]),
    part('n2', '3005', [3, 0, 0]),
  ];
  candidate = {
    id: 'cand-retile-split',
    kind: 'split',
    model: { ...model, parts: [...added, baselineParts[2], baselineParts[3]] },
    removedIds: ['b0', 'b1'],
    addedIds: ['n0', 'n1', 'n2'],
    physical: { valid: true, reasons: [] },
  };
  const inspection = inspectCandidateSeams({ model, catalog, grid, candidate });
  return { model, candidate, grid, catalog, inspection, views: baseViews };
}

// ───────────────────────── 正例（真实重放、三类正对照、纯 new、原型视图） ─────────────────────────

test('双视角合成正例（真实 replayCandidates split 含 gone 缝）：新缝与邻近真缝并存、旧缝平坦并通过', () => {
  // 真实重铺照片同时包含新缝 x=1/x=3 与邻近已知不变真缝 x=4，而旧缝 x=2 确实消失（平坦）
  const ctx = retileSplitScene({
    useReplay: true,
    lines: [
      { axis: 'x', plane: 1, yRange: [0, 3 * PLATE] },
      { axis: 'x', plane: 3, yRange: [0, 3 * PLATE] },
      { axis: 'x', plane: 4, yRange: [0, 3 * PLATE] },
    ],
  });
  const res = assertContract(reviewRemovedSeams(ctx));
  assert.equal(res.valid, true, res.reason);
  assert.equal(res.reason, 'removed-seams-verified');
  assert.ok(res.score > 0.5, `强双视角同向真缝对照分数应显著为正，实际 ${res.score}`);
  assert.equal(res.details.goneGroups, 1);
  assert.equal(res.details.verifiedGroups, 1);
  assert.deepEqual(res.details.groups[0].supportingViews.sort(), ['v-angle', 'v-front']);
  assert.ok(res.details.groups[0].controlTypes.includes('parallel-known-seam'));
});

test('有合法 new 组、无 gone 组：直接返回 no-removed-seams 且 score=1', () => {
  const dims = { xStuds: 4, yPlates: 6, zStuds: 1 };
  const views = [
    makeView(dims, { photoId: 'v-a', az: 0, el: 20, scale: 24 }),
    makeView(dims, { photoId: 'v-b', az: 35, el: 20, scale: 24 }),
  ];
  const baseParts = [part('b0', '3010', [0, 0, 0]), part('u0', '3010', [0, 3, 0])];
  const model = { format: 'brickbuild', parts: baseParts };
  const grid = makeGrid(dims, views, baseParts);
  paintViews(grid, views, { lines: [{ axis: 'x', plane: 2, yRange: [0, 3 * PLATE] }] });
  const replay = replayCandidates({ model, catalog, grid });
  const pureSplit = replay.candidates.find((c) => c.kind === 'split' && c.removedIds.length === 1);
  assert.ok(pureSplit);
  const inspection = inspectCandidateSeams({ model: replay.baseline, catalog, grid, candidate: pureSplit });
  assert.equal(inspection.reason, 'ok');
  assert.equal(inspection.groups.filter((g) => g.change === 'gone').length, 0);

  const res = assertContract(reviewRemovedSeams({
    model: replay.baseline, candidate: pureSplit, grid, catalog, inspection,
  }));
  assert.deepEqual(res, { valid: true, score: 1, reason: 'no-removed-seams' });
});

test('无同向平行缝时，同面层间水平已知真缝（Control B）可作独立正对照', () => {
  const dims = { xStuds: 4, yPlates: 6, zStuds: 1 };
  const views = [
    makeView(dims, { photoId: 's-front', az: 0, el: 15, scale: 26 }),
    makeView(dims, { photoId: 's-oblique', az: 36, el: 20, scale: 26 }),
  ];
  const removed = [part('b0', '3004', [0, 0, 0]), part('b1', '3004', [2, 0, 0])];
  const upper = [part('u0', '3010', [0, 3, 0])];
  const added = [part('m0', '3010', [0, 0, 0])];
  const model = { format: 'brickbuild', parts: [...removed, ...upper] };
  const candidate = {
    id: 'merge-interlayer', kind: 'merge',
    model: { ...model, parts: [...added, ...upper] },
    removedIds: ['b0', 'b1'], addedIds: ['m0'],
  };
  const grid = makeGrid(dims, views, model.parts);
  // 仅在层间 y = 3 * PLATE 绘制真实同色水平缝；x = 2 旧缝完全平坦
  paintViews(grid, views, { lines: [{ axis: 'y', plane: 3 * PLATE, halfWidth: 0.04 }] });
  const inspection = inspectCandidateSeams({ model, catalog, grid, candidate });
  const res = assertContract(reviewRemovedSeams({ model, candidate, grid, catalog, inspection }));
  assert.equal(res.valid, true, res.reason);
  assert.ok(res.details.groups[0].controlTypes.includes('local-known-seam'));
});

test('孤立单层无相邻已知缝时，新件同外露共面内连贯局部结构（Control C）可通过且分值保守', () => {
  const dims = { xStuds: 4, yPlates: 3, zStuds: 2 };
  const views = [
    makeView(dims, { photoId: 'top', az: 0, el: 89, scale: 24 }),
    makeView(dims, { photoId: 'oblique', az: 0, el: 48, scale: 24 }),
  ];
  const removed = [part('b0', '3003', [0, 0, 0]), part('b1', '3003', [2, 0, 0])];
  const added = [part('m0', '3001', [0, 0, 0])];
  const model = { format: 'brickbuild', parts: removed };
  const candidate = {
    id: 'merge-struct', kind: 'merge',
    model: { ...model, parts: added },
    removedIds: ['b0', 'b1'], addedIds: ['m0'],
  };
  const grid = makeGrid(dims, views, model.parts);
  // 沿缝方向（z）平滑照度渐变：垂直剖面内保持极平坦，而同一顶面局部有明显连贯结构
  const alongShade = (_px, _py, hit) => 0.84 + 0.14 * hit[2];
  paintViews(grid, views, { lines: [], shade: alongShade });
  const inspection = inspectCandidateSeams({ model, catalog, grid, candidate });
  const res = assertContract(reviewRemovedSeams({ model, candidate, grid, catalog, inspection }));
  assert.equal(res.valid, true, res.reason);
  assert.deepEqual(res.details.groups[0].controlTypes, ['local-structure']);
  assert.ok(res.score < 0.85, '无直接真缝对照时分值应低于满额同向真缝对照');
});

test('原型继承的 view、RGB 3 通道与非单位 cam.dir 均可正确读取并通过', () => {
  const dims = { xStuds: 6, yPlates: 6, zStuds: 1 };
  const rawViews = [
    makeView(dims, { photoId: 'proto-a', az: 0, el: 20, scale: 22, dirScale: 3.5 }),
    makeView(dims, { photoId: 'proto-b', az: 38, el: 25, scale: 22, dirScale: 2.2 }),
  ];
  const baseParts = [
    part('b0', '3004', [0, 0, 0]), part('b1', '3004', [2, 0, 0]), part('b2', '3004', [4, 0, 0]),
    part('u0', '3622', [0, 3, 0]), part('u1', '3622', [3, 3, 0]),
  ];
  const model = { format: 'brickbuild', parts: baseParts };
  const grid = makeGrid(dims, rawViews, baseParts);
  paintViews(grid, rawViews, {
    lines: [{ axis: 'x', plane: 4, yRange: [0, 3 * PLATE] }],
    stride: 3,
  });
  // 将视图全部包装为纯原型继承对象（无任何自身属性）
  grid.colorViews = rawViews.map((v) => Object.create(v));
  const added = [part('n0', '3005', [0, 0, 0]), part('n1', '3004', [1, 0, 0]), part('n2', '3005', [3, 0, 0])];
  const candidate = {
    id: 'proto-cand', kind: 'split',
    model: { ...model, parts: [...added, baseParts[2], baseParts[3], baseParts[4]] },
    removedIds: ['b0', 'b1'], addedIds: ['n0', 'n1', 'n2'],
  };
  const inspection = inspectCandidateSeams({ model, catalog, grid, candidate });
  assert.equal(inspection.reason, 'ok');
  const res = assertContract(reviewRemovedSeams({ model, candidate, grid, catalog, inspection }));
  assert.equal(res.valid, true, res.reason);
});

test('多条消失旧缝通过时，总分严格取最弱组证据', () => {
  const dims = { xStuds: 4, yPlates: 3, zStuds: 2 };
  const views = [
    makeView(dims, { photoId: 'v-top', az: 0, el: 89, scale: 24 }),
    makeView(dims, { photoId: 'v-oblique', az: 0, el: 48, scale: 24 }),
  ];
  // 两排独立合并：z=0 排消失缝在 x=1（邻近 x=2 强暗缝），z=1 排消失缝在 x=1（邻近 x=2 较弱暗缝）
  const removed = [
    part('r00', '3005', [0, 0, 0]), part('r01', '3005', [1, 0, 0]), part('r02', '3004', [2, 0, 0]),
    part('r10', '3005', [0, 0, 1]), part('r11', '3005', [1, 0, 1]), part('r12', '3004', [2, 0, 1]),
  ];
  const added = [
    part('a00', '3004', [0, 0, 0]), part('a02', '3004', [2, 0, 0]),
    part('a10', '3004', [0, 0, 1]), part('a12', '3004', [2, 0, 1]),
  ];
  const model = { format: 'brickbuild', parts: removed };
  const candidate = {
    id: 'two-gone', kind: 'merge',
    model: { ...model, parts: added },
    removedIds: removed.map((p) => p.id), addedIds: added.map((p) => p.id),
  };
  const grid = makeGrid(dims, views, removed);
  paintViews(grid, views, {
    lines: [
      { axis: 'x', plane: 2, zRange: [0, 1], color: [40, 10, 10] },
      { axis: 'x', plane: 2, zRange: [1, 2], color: [148, 44, 34] },
    ],
  });
  const inspection = inspectCandidateSeams({ model, catalog, grid, candidate });
  const res = assertContract(reviewRemovedSeams({ model, candidate, grid, catalog, inspection }));
  assert.equal(res.valid, true, res.reason);
  assert.equal(res.details.goneGroups, 2);
  const scores = res.details.groups.map((g) => g.score);
  assert.equal(res.score, Math.min(...scores));
  assert.ok(scores[0] !== scores[1], '强弱不同的两组对照应产生不同组分数');
});

// ───────────────────────── 负控（真实旧缝、无纹理、单视角、共线、未观测、损坏数据、不变性） ─────────────────────────

test('负控：真实旧缝仍存在（双视角或仅单视角可见）均须否决', () => {
  // 1) 双视角均有旧缝 x=2
  const both = retileSplitScene({
    lines: [
      { axis: 'x', plane: 2, yRange: [0, 3 * PLATE] },
      { axis: 'x', plane: 4, yRange: [0, 3 * PLATE] },
    ],
  });
  const r1 = assertContract(reviewRemovedSeams(both));
  assert.equal(r1.valid, false);
  assert.equal(r1.reason, 'removed-seam-still-present');

  // 2) 三个视角里两视角平坦，仅第三个视角看到旧缝 → 单视角可靠反证一票否决
  const dims = { xStuds: 6, yPlates: 6, zStuds: 1 };
  const views = [
    makeView(dims, { photoId: 'flat-1', az: 0, el: 20, scale: 22 }),
    makeView(dims, { photoId: 'flat-2', az: 38, el: 25, scale: 22 }),
    makeView(dims, { photoId: 'has-seam', az: -38, el: 25, scale: 22 }),
  ];
  const ctx = retileSplitScene({ views, lines: [{ axis: 'x', plane: 4, yRange: [0, 3 * PLATE] }] });
  paintViews(ctx.grid, [views[2]], {
    lines: [
      { axis: 'x', plane: 2, yRange: [0, 3 * PLATE] },
      { axis: 'x', plane: 4, yRange: [0, 3 * PLATE] },
    ],
  });
  const inspection = inspectCandidateSeams({
    model: ctx.model, catalog, grid: ctx.grid, candidate: ctx.candidate,
  });
  const r2 = assertContract(reviewRemovedSeams({ ...ctx, inspection }));
  assert.equal(r2.valid, false);
  assert.equal(r2.reason, 'removed-seam-still-present');
  assert.equal(r2.details.groups[0].refutedBy, 'has-seam');
});

test('负控：小幅偏移的真实旧缝（偏离预测平面 ~2.5px）仍被剖面检出并否决', () => {
  const ctx = retileSplitScene({
    lines: [
      { axis: 'x', plane: 2.11, yRange: [0, 3 * PLATE] },
      { axis: 'x', plane: 4, yRange: [0, 3 * PLATE] },
    ],
  });
  const res = assertContract(reviewRemovedSeams(ctx));
  assert.equal(res.valid, false);
  assert.equal(res.reason, 'removed-seam-still-present');
});

test('负控：纯色无纹理、反模糊失能及跨层借纹理均不得冒充无缝证据', () => {
  // 1) 全纯色无任何已知缝与纹理
  const blank = retileSplitScene({ lines: [], shade: null });
  const rBlank = assertContract(reviewRemovedSeams(blank));
  assert.equal(rBlank.valid, false);
  assert.equal(rBlank.reason, 'no-positive-control');

  // 2) 反模糊门禁：同向邻近已知真缝 x=4 可见却完全测平（即便砖面有低频照度梯度）→ 不得降级放行
  const blurry = retileSplitScene({
    lines: [],
    shade: (_px, _py, hit) => 0.85 + 0.10 * hit[1],
  });
  const rBlur = assertContract(reviewRemovedSeams(blurry));
  assert.equal(rBlur.valid, false);
  assert.equal(rBlur.reason, 'no-positive-control');

  // 3) 跨层借纹理守卫：下层侧面纯色，只有上层有强纹理 → 不得借用上层纹理
  const dims = { xStuds: 4, yPlates: 6, zStuds: 1 };
  const views = [
    makeView(dims, { photoId: 'side-a', az: 0, el: 15, scale: 26 }),
    makeView(dims, { photoId: 'side-b', az: 38, el: 15, scale: 26 }),
  ];
  const removed = [part('b0', '3004', [0, 0, 0]), part('b1', '3004', [2, 0, 0])];
  const upper = [part('u0', '3010', [0, 3, 0], 0, 1)];
  const added = [part('m0', '3010', [0, 0, 0])];
  const model = { format: 'brickbuild', parts: [...removed, ...upper] };
  const candidate = {
    id: 'no-borrow', kind: 'merge',
    model: { ...model, parts: [...added, ...upper] },
    removedIds: ['b0', 'b1'], addedIds: ['m0'],
  };
  const grid = makeGrid(dims, views, model.parts);
  paintViews(grid, views, {
    lines: [],
    shade: (_px, _py, hit) => (hit[1] >= 3 * PLATE ? 0.75 + 0.25 * Math.sin(hit[0] * 2) : 1),
  });
  const inspection = inspectCandidateSeams({ model, catalog, grid, candidate });
  const rBorrow = assertContract(reviewRemovedSeams({ model, candidate, grid, catalog, inspection }));
  assert.equal(rBorrow.valid, false);
  assert.equal(rBorrow.reason, 'no-positive-control');

  // 4) 高频随机噪点不可冒充无缝或局部结构正对照
  const noisy = retileSplitScene({
    lines: [],
    shade: (px, py) => 0.82 + (((px * 73 ^ py * 151) & 31) / 31) * 0.36,
  });
  const rNoisy = assertContract(reviewRemovedSeams(noisy));
  assert.equal(rNoisy.valid, false);
  assert.equal(rNoisy.reason, 'not-flat-surface');
});

test('负控：单视角（含单机位多段、及双机位但第二机位被掩膜遮挡/低分辨率）均拒绝', () => {
  const dims = { xStuds: 6, yPlates: 6, zStuds: 1 };
  // 1) 仅有 1 张照片
  const oneView = retileSplitScene({
    views: [makeView(dims, { photoId: 'only-one', az: 0, el: 20, scale: 22 })],
  });
  const r1 = assertContract(reviewRemovedSeams(oneView));
  assert.equal(r1.valid, false);
  assert.equal(r1.reason, 'single-view-evidence');

  // 2) 两张非共线照片，但第二张分辨率过低（无法分辨单格）
  const lowRes = retileSplitScene({
    views: [
      makeView(dims, { photoId: 'hi-res', az: 0, el: 20, scale: 22 }),
      makeView(dims, { photoId: 'low-res', az: 38, el: 25, scale: 6 }),
    ],
  });
  const r2 = assertContract(reviewRemovedSeams(lowRes));
  assert.equal(r2.valid, false);
  assert.equal(r2.reason, 'single-view-evidence');

  // 3) 两张非共线照片，但第二张在旧缝处被掩膜挖空
  const maskedViews = [
    makeView(dims, { photoId: 'clear-v', az: 0, el: 20, scale: 22 }),
    makeView(dims, { photoId: 'masked-v', az: 38, el: 25, scale: 22 }),
  ];
  const masked = retileSplitScene({ views: maskedViews });
  paintViews(masked.grid, [maskedViews[1]], {
    lines: [{ axis: 'x', plane: 4, yRange: [0, 3 * PLATE] }],
    maskFilter: (hit) => Math.abs(hit[0] - 2) > 0.6,
  });
  const inspMasked = inspectCandidateSeams({
    model: masked.model, catalog, grid: masked.grid, candidate: masked.candidate,
  });
  const r3 = assertContract(reviewRemovedSeams({ ...masked, inspection: inspMasked }));
  assert.equal(r3.valid, false);
  assert.equal(r3.reason, 'single-view-evidence');
});

test('负控：共线视角（正背 180° 与小夹角 20°，含非单位方向向量）均拒绝', () => {
  const dims = { xStuds: 6, yPlates: 6, zStuds: 1 };
  // 1) 正面 az=0 与背面 az=180（|dot| = 1.0 > 0.9）
  const opp = retileSplitScene({
    views: [
      makeView(dims, { photoId: 'front', az: 0, el: 0, scale: 24, dirScale: 5 }),
      makeView(dims, { photoId: 'back', az: 180, el: 0, scale: 24, dirScale: 2 }),
    ],
  });
  const rOpp = assertContract(reviewRemovedSeams(opp));
  assert.equal(rOpp.valid, false);
  assert.equal(rOpp.reason, 'collinear-views');

  // 2) 小夹角 az=0 与 az=20（cos(20°) ≈ 0.9397 > 0.9）
  const narrow = retileSplitScene({
    views: [
      makeView(dims, { photoId: 'a0', az: 0, el: 10, scale: 24 }),
      makeView(dims, { photoId: 'a20', az: 20, el: 10, scale: 24 }),
    ],
  });
  const rNarrow = assertContract(reviewRemovedSeams(narrow));
  assert.equal(rNarrow.valid, false);
  assert.equal(rNarrow.reason, 'collinear-views');
});

test('负控：未观测消失缝组拒绝，且多组之间严禁跨组凑票', () => {
  // 1) 唯一消失缝被全掩膜遮挡 → unobserved-gone-seam
  const hidden = retileSplitScene({ maskFilter: (hit) => Math.abs(hit[0] - 2) > 0.8 });
  const rHidden = assertContract(reviewRemovedSeams(hidden));
  assert.equal(rHidden.valid, false);
  assert.equal(rHidden.reason, 'unobserved-gone-seam');

  // 2) 两组消失缝：A 组在两视角通过，B 组完全未观测 → 整体拒绝（不可借 A 组背书）
  const dims = { xStuds: 4, yPlates: 3, zStuds: 2 };
  const views = [
    makeView(dims, { photoId: 'v-top', az: 0, el: 89, scale: 24 }),
    makeView(dims, { photoId: 'v-oblique', az: 0, el: 48, scale: 24 }),
  ];
  const removed = [
    part('r00', '3005', [0, 0, 0]), part('r01', '3005', [1, 0, 0]), part('r02', '3004', [2, 0, 0]),
    part('r10', '3005', [0, 0, 1]), part('r11', '3005', [1, 0, 1]), part('r12', '3004', [2, 0, 1]),
  ];
  const added = [
    part('a00', '3004', [0, 0, 0]), part('a02', '3004', [2, 0, 0]),
    part('a10', '3004', [0, 0, 1]), part('a12', '3004', [2, 0, 1]),
  ];
  const model = { format: 'brickbuild', parts: removed };
  const candidate = {
    id: 'two-groups', kind: 'merge',
    model: { ...model, parts: added },
    removedIds: removed.map((p) => p.id), addedIds: added.map((p) => p.id),
  };
  const gridUnobs = makeGrid(dims, views, removed);
  paintViews(gridUnobs, views, {
    lines: [{ axis: 'x', plane: 2 }],
    maskFilter: (hit) => hit[2] < 1,
  });
  const inspUnobs = inspectCandidateSeams({ model, catalog, grid: gridUnobs, candidate });
  const rUnobs = assertContract(reviewRemovedSeams({
    model, candidate, grid: gridUnobs, catalog, inspection: inspUnobs,
  }));
  assert.equal(rUnobs.valid, false);
  assert.equal(rUnobs.reason, 'unobserved-gone-seam');

  // 3) 两组消失缝各自仅有 1 个非共线视角支持（v-top 只看 z=0，v-oblique 只看 z=1）→ 不允许跨组凑票
  const splitViews = [
    makeView(dims, { photoId: 'v-top', az: 0, el: 89, scale: 24 }),
    makeView(dims, { photoId: 'v-oblique', az: 0, el: 48, scale: 24 }),
  ];
  const gridPool = makeGrid(dims, splitViews, removed);
  paintViews(gridPool, [splitViews[0]], { lines: [{ axis: 'x', plane: 2 }], maskFilter: (hit) => hit[2] < 1 });
  paintViews(gridPool, [splitViews[1]], { lines: [{ axis: 'x', plane: 2 }], maskFilter: (hit) => hit[2] >= 1 });
  const inspPool = inspectCandidateSeams({ model, catalog, grid: gridPool, candidate });
  const rPool = assertContract(reviewRemovedSeams({
    model, candidate, grid: gridPool, catalog, inspection: inspPool,
  }));
  assert.equal(rPool.valid, false);
  assert.equal(rPool.reason, 'single-view-evidence');
});

test('负控：损坏输入、伪造/不匹配 inspection 与缺图数据一律保守拒绝', () => {
  const ctx = retileSplitScene();

  // 空/缺参
  assert.equal(assertContract(reviewRemovedSeams()).valid, false);
  assert.equal(assertContract(reviewRemovedSeams(null)).valid, false);
  assert.equal(assertContract(reviewRemovedSeams({ ...ctx, catalog: null })).valid, false);
  assert.equal(assertContract(reviewRemovedSeams({ ...ctx, grid: null })).valid, false);

  // inspection 异常状态或空组
  assert.equal(assertContract(reviewRemovedSeams({
    ...ctx, inspection: { reason: 'no-view-data', groups: [] },
  })).reason, 'invalid-inspection');
  assert.equal(assertContract(reviewRemovedSeams({
    ...ctx, inspection: { reason: 'ok', groups: [] },
  })).reason, 'invalid-inspection');

  // 伪造 inspection 删掉 gone 组试图冒充 no-removed-seams → 必须被几何归属差识破
  const forged = {
    reason: 'ok',
    groups: ctx.inspection.groups.filter((g) => g.change === 'new'),
  };
  const rForged = assertContract(reviewRemovedSeams({ ...ctx, inspection: forged }));
  assert.equal(rForged.valid, false);
  assert.equal(rForged.reason, 'invalid-inspection');

  // 篡改 gone 组观测的 frame 为 NaN
  const badFrame = structuredClone(ctx.inspection);
  const goneObs = badFrame.groups.find((g) => g.change === 'gone').observations.find((o) => o.frame);
  goneObs.frame.p0 = [NaN, 0];
  assert.equal(assertContract(reviewRemovedSeams({ ...ctx, inspection: badFrame })).reason, 'invalid-inspection');

  // 篡改 obs.dir 与相机方向不一致
  const badDir = structuredClone(ctx.inspection);
  badDir.groups.find((g) => g.change === 'gone').observations[0].dir = [1, 0, 0];
  assert.equal(assertContract(reviewRemovedSeams({ ...ctx, inspection: badDir })).reason, 'invalid-inspection');

  // 篡改 grid.colorViews 丢弃被引用的视角
  const missingGrid = Object.create(ctx.grid);
  missingGrid.colorViews = [ctx.views[0]];
  const rMissing = assertContract(reviewRemovedSeams({ ...ctx, grid: missingGrid }));
  assert.equal(rMissing.valid, false);
  assert.equal(rMissing.reason, 'missing-view');

  // 全透明 RGBA 像素不可冒充平坦
  const transparentCtx = retileSplitScene();
  paintViews(transparentCtx.grid, transparentCtx.views, {
    lines: [{ axis: 'x', plane: 4, yRange: [0, 3 * PLATE] }],
    alpha: 0,
  });
  const rTrans = assertContract(reviewRemovedSeams(transparentCtx));
  assert.equal(rTrans.valid, false);
});

test('输入不变性与确定性：调用前后 model/candidate/grid/views/inspection 零变更且重复调用一致', () => {
  const ctx = retileSplitScene();
  const snap = () => structuredClone({
    model: ctx.model,
    candidate: ctx.candidate,
    data: ctx.grid.data,
    inspection: ctx.inspection,
    views: ctx.views.map((v) => ({
      photoId: v.photoId, w: v.w, h: v.h, cam: v.cam, mask: v.mask, colorImg: v.colorImg,
    })),
  });
  const before = snap();
  const r1 = assertContract(reviewRemovedSeams(ctx));
  const r2 = assertContract(reviewRemovedSeams(ctx));
  assert.equal(r1.valid, true);
  assert.deepEqual(r1, r2);
  assert.deepEqual(snap(), before, '纯函数不得修改任何入参或图像缓冲区');
});
