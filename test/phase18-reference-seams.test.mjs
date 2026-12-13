// Phase 18-F2：参考结构砖缝标签与逐视角几何可见性测试（纯内存合成几何，不读 out/ 或历史分数）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PLATE } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { createSeamReference } from '../tools/reference-seams.mjs';
import { CATALOG as catalog } from './helpers/structure-fixture.mjs';

const part = (id, code, at, extra = {}) => ({ id, part: code, at, color: 4, rot: 0, step: 1, ...extra });

function camView(photoId, dir, project, { w = 128, h = 128, trapPixels = false } = {}) {
  const view = { photoId, w, h, cam: { dir }, project };
  if (trapPixels) {
    Object.defineProperty(view, 'colorImg', {
      enumerable: true,
      get() { throw new Error('不应读取 colorImg'); },
    });
    Object.defineProperty(view, 'mask', {
      enumerable: true,
      get() { throw new Error('不应读取 mask'); },
    });
  }
  return view;
}

function makeGrid(dims, views, { trapGet = false, nonEnum = false } = {}) {
  const grid = new VoxelGrid(dims);
  const projectVoxelToView = (x, y, z, view, round = Math.round) => view.project(x, y, z).map(round);
  if (nonEnum) {
    Object.defineProperty(grid, 'colorViews', { value: views, writable: true, configurable: true, enumerable: false });
    Object.defineProperty(grid, 'projectVoxelToView', { value: projectVoxelToView, writable: true, configurable: true, enumerable: false });
  } else {
    grid.colorViews = views;
    grid.projectVoxelToView = projectVoxelToView;
  }
  if (trapGet) {
    grid.get = () => { throw new Error('不得从预测 grid.get 取参考遮挡'); };
  }
  return grid;
}

function closePair(actual, expected, tol = 1e-9) {
  assert.equal(actual.length, 2);
  assert.ok(Math.abs(actual[0] - expected[0]) <= tol && Math.abs(actual[1] - expected[1]) <= tol,
    `[${actual}] !== [${expected}]`);
}

test('同件(solid)与异件(seam)：普通砖/板精确标注，solid 使用相同切线无缝对照窗口', () => {
  const dims = { xStuds: 2, zStuds: 2, yPlates: 3 };
  const front = camView('front', [0, 0, 1], (x, y) => [30 + x * 20, 100 - y * 20], { trapPixels: true });
  const right = camView('right', [1, 0, 0], (x, y, z) => [30 + z * 20, 100 - y * 20], { trapPixels: true });
  const top = camView('top', [0, 1, 0], (x, _y, z) => [30 + x * 20, 30 + z * 20], { trapPixels: true });
  const grid = makeGrid(dims, [front, right, top], { trapGet: true });

  // x 方向：整砖 3004 (solid) vs 两颗 3005 (seam)
  const solidRef = createSeamReference({
    truth: { parts: [part('a', '3004', [0, 0, 0]), part('b', '3004', [0, 0, 1])] },
    catalog,
    dims,
  });
  const seamRef = createSeamReference({
    truth: {
      parts: [
        part('a1', '3005', [0, 0, 0]), part('a2', '3005', [1, 0, 0]),
        part('b1', '3005', [0, 0, 1]), part('b2', '3005', [1, 0, 1]),
      ],
    },
    catalog,
    dims,
  });
  assert.deepEqual(solidRef.origin, [0, 0, 0]);
  assert.deepEqual(seamRef.origin, [0, 0, 0]);

  const unitX = { axis: 'x', x: 0, y: 2, z: 1, plane: 1 };
  const rSolid = solidRef.labelUnit({ unit: unitX, grid });
  const rSeam = seamRef.labelUnit({ unit: unitX, grid });

  assert.equal(rSolid.label, 'solid');
  assert.equal(rSolid.reason, 'same-part');
  assert.equal(rSeam.label, 'seam');
  assert.equal(rSeam.reason, 'distinct-parts');
  // 相同切线位置与相同几何可见性，且绝不把 solid 标成 seam
  assert.deepEqual(rSolid.visibleIn, ['front', 'top']);
  assert.deepEqual(rSeam.visibleIn, ['front', 'top']);
  assert.deepEqual(rSolid.segments, rSeam.segments);
  assert.deepEqual(rSolid, JSON.parse(JSON.stringify(rSolid)));
  assert.deepEqual(Object.keys(rSolid).sort(), ['label', 'reason', 'segments', 'visibleIn']);

  // 验证世界坐标 y = 片 × PLATE
  const sideSeg = rSeam.segments.find((s) => s.photoId === 'front' && s.face === 'side-z+');
  assert.ok(sideSeg);
  closePair(sideSeg.p0, [50, 100 - 2 * PLATE * 20]);
  closePair(sideSeg.p1, [50, 100 - 3 * PLATE * 20]);
  const topSeg = rSeam.segments.find((s) => s.photoId === 'top' && s.face === 'top');
  assert.ok(topSeg);
  closePair(topSeg.p0, [50, 50]);
  closePair(topSeg.p1, [50, 70]);

  // z 方向：两排 3004 之间是 seam，rot=90 的 3004 内部是 solid（覆盖 side-x+ 与 side-x-）
  const left = camView('left', [-1, 0, 0], (x, y, z) => [90 - z * 20, 100 - y * 20], { trapPixels: true });
  const grid4 = makeGrid(dims, [front, right, left, top], { trapGet: true });
  const unitZ = { axis: 'z', x: 1, y: 2, z: 0, plane: 1 };
  const zSeam = solidRef.labelUnit({ unit: unitZ, grid: grid4 });
  assert.equal(zSeam.label, 'seam');
  assert.deepEqual(zSeam.visibleIn, ['right', 'top']);
  assert.deepEqual(zSeam.segments.map((s) => s.face), ['side-x+', 'top']);

  const zLeft = solidRef.labelUnit({ unit: { axis: 'z', x: 0, y: 2, z: 0, plane: 1 }, grid: grid4 });
  assert.equal(zLeft.label, 'seam');
  assert.deepEqual(zLeft.visibleIn, ['left', 'top']);
  assert.deepEqual(zLeft.segments.map((s) => s.face), ['side-x-', 'top']);

  const zSolidRef = createSeamReference({
    truth: { parts: [part('l', '3004', [0, 0, 0], { rot: 90 }), part('r', '3004', [1, 0, 0], { rot: 90 })] },
    catalog,
    dims,
  });
  const zSolid = zSolidRef.labelUnit({ unit: unitZ, grid: grid4 });
  assert.equal(zSolid.label, 'solid');
  assert.deepEqual(zSolid.segments, zSeam.segments);
});

test('缺件(void)：单侧缺失、双侧皆空、越界、L型转角缺口与拱门空洞', () => {
  const dims = { xStuds: 6, zStuds: 3, yPlates: 6 };
  const front = camView('front', [0, 0, 1], (x, y) => [10 + x * 16, 110 - y * 16]);
  const grid = makeGrid(dims, [front], { trapGet: true });

  // 2357 (2x2 corner) 在 (0,0,0) 缺 (1,0) 格；3307 (6x1x6 arch) 在 (0,0,2) 中间 x=1..4, y=0..3 为空洞
  const ref = createSeamReference({
    truth: {
      parts: [
        part('c', '2357', [0, 0, 0]),
        part('a', '3307', [0, 0, 2]),
      ],
    },
    catalog,
    dims,
  });

  // corner 的实心内部两格 → solid，缺口侧 → void
  const cornerSolid = ref.labelUnit({ unit: { axis: 'z', x: 0, y: 0, z: 0, plane: 1 }, grid });
  assert.equal(cornerSolid.label, 'solid');
  const cornerVoid = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 0, z: 0, plane: 1 }, grid });
  assert.equal(cornerVoid.label, 'void');
  assert.equal(cornerVoid.reason, 'missing-side');
  assert.deepEqual(cornerVoid.visibleIn, []);
  assert.deepEqual(cornerVoid.segments, []);

  // 双侧皆空：上方空气
  const bothEmpty = ref.labelUnit({ unit: { axis: 'x', x: 2, y: 4, z: 0, plane: 3 }, grid });
  assert.equal(bothEmpty.label, 'void');
  assert.equal(bothEmpty.reason, 'empty-both-sides');

  // 拱门空洞内部（3307 在 x∈[1,5), y∈[0,4) 无盒）→ void
  const archHole = ref.labelUnit({ unit: { axis: 'x', x: 2, y: 1, z: 2, plane: 3 }, grid });
  assert.equal(archHole.label, 'void');
  assert.equal(archHole.reason, 'empty-both-sides');
  const archEdge = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 1, z: 2, plane: 1 }, grid });
  assert.equal(archEdge.label, 'void');
  assert.equal(archEdge.reason, 'missing-side');

  // 越界单位 → void (out-of-bounds)
  const oob = ref.labelUnit({ unit: { axis: 'x', x: 5, y: 0, z: 0, plane: 6 }, grid });
  assert.equal(oob.label, 'void');
  assert.equal(oob.reason, 'out-of-bounds');
  assert.deepEqual(oob.segments, []);
});

test('非整格、多盒、斜坡、屋脊、圆柱、空腔与侧装件：保守标 unknown，绝不冒充 solid', () => {
  const front = camView('front', [0, 0, 1], (x, y) => [20 + x * 20, 100 - y * 20]);

  // 1) 斜坡 3039：无论底层（台阶并集满格）还是斜面上段（部分占据）都不能标成 solid
  {
    const dims = { xStuds: 2, zStuds: 2, yPlates: 3 };
    const ref = createSeamReference({ truth: { parts: [part('s', '3039', [0, 0, 0])] }, catalog, dims });
    const grid = makeGrid(dims, [front]);
    const backRow = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 0, z: 0, plane: 1 }, grid });
    const frontBottom = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 0, z: 1, plane: 1 }, grid });
    const frontTop = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 2, z: 1, plane: 1 }, grid });
    for (const r of [backRow, frontBottom, frontTop]) {
      assert.equal(r.label, 'unknown');
      assert.deepEqual(r.visibleIn, []);
      assert.deepEqual(r.segments, []);
    }
    assert.equal(frontTop.reason, 'partial-occupancy');
  }

  // 2) 屋脊 3041（单 AABB 近似）与圆柱 3941（单 AABB 近似）→ unknown，不能当 solid
  {
    const dims = { xStuds: 4, zStuds: 2, yPlates: 3 };
    const grid = makeGrid(dims, [front]);
    const ridgeRef = createSeamReference({ truth: { parts: [part('r', '3041', [0, 0, 0])] }, catalog, dims });
    assert.equal(ridgeRef.labelUnit({ unit: { axis: 'x', x: 1, y: 2, z: 0, plane: 2 }, grid }).label, 'unknown');

    const roundRef = createSeamReference({
      truth: { parts: [part('c1', '3941', [0, 0, 0]), part('c2', '3941', [2, 0, 0])] },
      catalog,
      dims,
    });
    assert.equal(roundRef.labelUnit({ unit: { axis: 'x', x: 0, y: 1, z: 0, plane: 1 }, grid }).label, 'unknown');
    assert.equal(roundRef.labelUnit({ unit: { axis: 'x', x: 1, y: 1, z: 0, plane: 2 }, grid }).label, 'unknown');
  }

  // 3) 侧装 SNOT 件（包括厚度 1.2 格覆盖满两格的侧装砖 up='+z' 与 0.4 格侧装板）→ unknown(side-mounted-part)
  {
    const dims = { xStuds: 2, zStuds: 1, yPlates: 5 };
    const grid = makeGrid(dims, [front]);
    // 3003 (2x2 brick, h=3 -> 1.2 studs thick along +z, 5 plates tall along y)
    const ref = createSeamReference({
      truth: { parts: [part('snotBrick', '3003', [0, 0, 0], { up: '+z' })] },
      catalog,
      dims,
    });
    const r = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 2, z: 0, plane: 1 }, grid });
    assert.equal(r.label, 'unknown');
    assert.equal(r.reason, 'side-mounted-part');
  }

  // 4) 离格半格偏移的普通砖（如 jumper 上 3010 偏移 +0.5 格）→ 内格也不标 solid
  {
    const dims = { xStuds: 5, zStuds: 1, yPlates: 4 };
    const grid = makeGrid(dims, [front]);
    const ref = createSeamReference({
      truth: {
        parts: [
          part('base1', '3023', [0, 0, 0]),
          part('base2', '3623', [2, 0, 0]),
          part('shifted', '3010', [0.5, 1, 0]),
        ],
      },
      catalog,
      dims,
    });
    const edge = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 1, z: 0, plane: 1 }, grid });
    const mid = ref.labelUnit({ unit: { axis: 'x', x: 1, y: 1, z: 0, plane: 2 }, grid });
    assert.equal(edge.label, 'unknown');
    assert.equal(mid.label, 'unknown');
    assert.equal(mid.reason, 'off-grid-part');
  }

  // 5) 自定义空腔件 (hollow: true) 与同格多件交错 (barplate + clip) → unknown
  {
    const customCatalog = {
      parts: {
        ...catalog.parts,
        hollow2x1: { kind: 'brick', size: [2, 1], h: 3, hollow: true },
      },
    };
    const dims = { xStuds: 2, zStuds: 1, yPlates: 3 };
    const grid = makeGrid(dims, [front]);
    const hRef = createSeamReference({ truth: { parts: [part('h', 'hollow2x1', [0, 0, 0])] }, catalog: customCatalog, dims });
    assert.equal(hRef.labelUnit({ unit: { axis: 'x', x: 0, y: 1, z: 0, plane: 1 }, grid }).label, 'unknown');

    // 48336 barplate + 60470 (rot:180) clip 在 z=1 格同时占部分空间
    const dims2 = { xStuds: 2, zStuds: 3, yPlates: 1 };
    const grid2 = makeGrid(dims2, [front]);
    const jointRef = createSeamReference({
      truth: {
        parts: [
          part('bar', '48336', [0, 0, 0]),
          part('clip', '60470', [0, 0, 2], { rot: 180 }),
        ],
      },
      catalog,
      dims: dims2,
    });
    const multi = jointRef.labelUnit({ unit: { axis: 'x', x: 0, y: 0, z: 1, plane: 1 }, grid: grid2 });
    assert.equal(multi.label, 'unknown');
    assert.equal(multi.reason, 'multi-part-cell');
  }

  // 6) 凹面 SNOT 4070（z1=0.8，与相邻砖有 0.2 格间隙）与支架 99780（含外挑竖臂）→ unknown，且竖臂遮挡后方砖缝
  {
    const dims = { xStuds: 1, zStuds: 2, yPlates: 3 };
    const ref = createSeamReference({
      truth: { parts: [part('hl', '4070', [0, 0, 0]), part('b', '3005', [0, 0, 1])] },
      catalog,
      dims,
    });
    const r = ref.labelUnit({ unit: { axis: 'z', x: 0, y: 1, z: 0, plane: 1 }, grid: makeGrid(dims, [front]) });
    assert.equal(r.label, 'unknown');
    assert.equal(r.reason, 'partial-occupancy');

    // 99781 正支架（向下垂）在 y=3 处，竖臂下垂到 y∈[1.5, 4] 且外挑 z∈[1, 1.2]，挡住下方 y=2 层砖缝的 side-z+
    const brDims = { xStuds: 2, zStuds: 1, yPlates: 4 };
    const brRef = createSeamReference({
      truth: {
        parts: [
          part('l', '3005', [0, 0, 0]),
          part('r', '3005', [1, 0, 0]),
          part('br', '99781', [0, 3, 0]),
        ],
      },
      catalog,
      dims: brDims,
    });
    const back = camView('back', [0, 0, -1], (x, y) => [90 - x * 20, 100 - y * 20]);
    const brGrid = makeGrid(brDims, [front, back], { trapGet: true });
    assert.equal(brRef.labelUnit({ unit: { axis: 'x', x: 0, y: 3, z: 0, plane: 1 }, grid: brGrid }).label, 'unknown');
    // y=2 的 side-z+ 被下垂竖臂遮挡，仅背面可见；y=0 未被遮挡，正背面均可见
    const y2 = brRef.labelUnit({ unit: { axis: 'x', x: 0, y: 2, z: 0, plane: 1 }, grid: brGrid });
    const y0 = brRef.labelUnit({ unit: { axis: 'x', x: 0, y: 0, z: 0, plane: 1 }, grid: brGrid });
    assert.equal(y2.label, 'seam');
    assert.deepEqual(y2.visibleIn, ['back']);
    assert.equal(y0.label, 'seam');
    assert.deepEqual(y0.visibleIn, ['front', 'back']);
  }
});

test('负原点与统一全局最小角平移：减全局 origin 到 18C 声明网格，尺寸不对齐必须报错', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 6 };
  const front = camView('front', [0, 0, 1], (x, y) => [20 + x * 20, 110 - y * 20]);
  const grid = makeGrid(dims, [front], { trapGet: true });

  // 模型整体位于 [-5, -1, -2] .. [-1, 5, 0]
  const truth = {
    parts: [
      part('b1', '3004', [-5, -1, -2]),
      part('b2', '3004', [-3, -1, -2]),
      part('b3', '3001', [-5, 2, -2]),
      part('b4', '3004', [-5, -1, -1]),
      part('b5', '3004', [-3, -1, -1]),
    ],
  };
  const ref = createSeamReference({ truth, catalog, dims });
  assert.deepEqual(ref.origin, [-5, -1, -2]);

  // 平移后 [-5,-1,-1] 的 3004 与 [-3,-1,-1] 的 3004 在网格 x=2 (unit x=1, plane=2) 交界
  const seam = ref.labelUnit({ unit: { axis: 'x', x: 1, y: 1, z: 1, plane: 2 }, grid });
  assert.equal(seam.label, 'seam');
  assert.deepEqual(seam.visibleIn, ['front']);
  closePair(seam.segments[0].p0, [60, 110 - 1 * PLATE * 20]);
  closePair(seam.segments[0].p1, [60, 110 - 2 * PLATE * 20]);

  // 上层整块 3001 (x∈[0,4], y∈[3,6], z∈[0,2]) 在同一 plane=2 上是 solid
  const solid = ref.labelUnit({ unit: { axis: 'x', x: 1, y: 4, z: 1, plane: 2 }, grid });
  assert.equal(solid.label, 'solid');
  assert.deepEqual(solid.visibleIn, ['front']);

  // 未平移的负坐标查询直接落到越界 void（禁止逐候选对齐）
  const rawCoord = ref.labelUnit({ unit: { axis: 'x', x: -4, y: 0, z: -1, plane: -3 }, grid });
  assert.equal(rawCoord.label, 'void');
  assert.equal(rawCoord.reason, 'out-of-bounds');

  // 声明 dims 与 truth 跨度不对齐 → 抛错
  assert.throws(() => createSeamReference({ truth, catalog, dims: { xStuds: 5, zStuds: 2, yPlates: 6 } }), RangeError);
  assert.throws(() => createSeamReference({ truth, catalog, dims: { xStuds: 4, zStuds: 6, yPlates: 2 } }), RangeError);
});

test('侧面与顶面外露、斜视多面去重、以及仅按参考几何做射线遮挡（不读 grid.get）', () => {
  // 底部 2x1x3 两颗 3005 (z=0)，前方 z=2 处放一块仅挡住 y=1 层的 1x1 板 3024（在 x=1, y=1, z=2）
  const dims = { xStuds: 2, zStuds: 3, yPlates: 3 };
  const truth = {
    parts: [
      part('left', '3005', [0, 0, 0]),
      part('right', '3005', [1, 0, 0]),
      part('blocker', '3024', [1, 1, 2]),
    ],
  };
  const ref = createSeamReference({ truth, catalog, dims });

  const front = camView('front', [0, 0, 1], (x, y) => [30 + x * 20, 100 - y * 20]);
  const frontLeft = camView('front-left', [-0.6, 0, 0.8], (x, y, z) => [30 + (x * 0.8 + z * 0.6) * 20, 100 - y * 20]);
  const oblique = camView('oblique', [0, 0.6, 0.8], (x, y, z) => [30 + x * 20, 90 + z * 10 - y * 20]);
  const back = camView('back', [0, 0, -1], (x, y) => [90 - x * 20, 100 - y * 20]);

  // 把预测 grid 全部填满 1 并拦截 grid.get：必须只用参考几何遮挡，绝不碰 grid.get
  const grid = makeGrid(dims, [front, frontLeft, oblique, back], { trapGet: true });
  grid.data.fill(1);

  // y=1 正视图被 z=2 的参考板挡住；斜前左视绕过挡板可见；背面可见
  const mid = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 1, z: 0, plane: 1 }, grid });
  assert.equal(mid.label, 'seam');
  assert.ok(!mid.visibleIn.includes('front'));
  assert.ok(mid.visibleIn.includes('front-left'));
  assert.ok(mid.visibleIn.includes('back'));

  // y=2 顶层未被挡住：oblique 同时看到 top 和 side-z+，segments 有两段，visibleIn 去重仅一项
  const topLayer = ref.labelUnit({ unit: { axis: 'x', x: 0, y: 2, z: 0, plane: 1 }, grid });
  assert.equal(topLayer.label, 'seam');
  assert.ok(topLayer.visibleIn.includes('front'));
  assert.equal(topLayer.visibleIn.filter((id) => id === 'oblique').length, 1);
  const obliqueFaces = topLayer.segments.filter((s) => s.photoId === 'oblique').map((s) => s.face).sort();
  assert.deepEqual(obliqueFaces, ['side-z+', 'top']);

  // 参考侧装 SNOT 平板贴在 side-z+ 上时，必须遮住后面砖缝的 side-z+
  const cladDims = { xStuds: 2, zStuds: 1, yPlates: 3 };
  const cladRef = createSeamReference({
    truth: {
      parts: [
        part('l', '3005', [0, 0, 0]),
        part('r', '3005', [1, 0, 0]),
        part('armor', '3069b', [0, 0, 1], { up: '+z' }),
      ],
    },
    catalog,
    dims: cladDims,
  });
  const cladGrid = makeGrid(cladDims, [front, back], { trapGet: true });
  const cladRes = cladRef.labelUnit({ unit: { axis: 'x', x: 0, y: 0, z: 0, plane: 1 }, grid: cladGrid });
  assert.equal(cladRes.label, 'seam');
  assert.deepEqual(cladRes.visibleIn, ['back']);
  assert.deepEqual(cladRes.segments.map((s) => s.face), ['side-z-']);

  // 穿过拱门 3307 空洞可见后方缝，透过拱顶横梁则被遮挡
  const archDims = { xStuds: 6, zStuds: 3, yPlates: 6 };
  const archRef = createSeamReference({
    truth: {
      parts: [
        part('a0', '3004', [1, 0, 0]),
        part('a1', '3004', [3, 0, 0]),
        part('t0', '3004', [1, 3, 0]),
        part('t1', '3004', [3, 3, 0]),
        part('arch', '3307', [0, 0, 2]),
      ],
    },
    catalog,
    dims: archDims,
  });
  const archGrid = makeGrid(archDims, [front], { trapGet: true });
  // y=1 透过拱洞 (y∈[0,4)) 可见；y=4 被拱顶横梁 (y∈[4,6)) 遮挡
  const throughHole = archRef.labelUnit({ unit: { axis: 'x', x: 2, y: 1, z: 0, plane: 3 }, grid: archGrid });
  const behindBeam = archRef.labelUnit({ unit: { axis: 'x', x: 2, y: 4, z: 0, plane: 3 }, grid: archGrid });
  assert.equal(throughHole.label, 'seam');
  assert.deepEqual(throughHole.visibleIn, ['front']);
  assert.equal(behindBeam.label, 'seam');
  assert.deepEqual(behindBeam.visibleIn, []);
});

test('相机方向、画幅边界、退化投影与 Object.create 多配置隔离', () => {
  const dims = { xStuds: 2, zStuds: 1, yPlates: 3 };
  const ref = createSeamReference({
    truth: { parts: [part('l', '3005', [0, 0, 0]), part('r', '3005', [1, 0, 0])] },
    catalog,
    dims,
  });
  const unit = { axis: 'x', x: 0, y: 1, z: 0, plane: 1 };

  const okFront = camView('front', [0, 0, 5], (x, y) => [30 + x * 20, 100 - y * 20]); // 非单位向量自动归一
  const grazing = camView('grazing', [5, 0, 1], (x, y) => [30 + x * 20, 100 - y * 20]); // cos ≈ 0.196 < 0.35
  const edgeOn = camView('edge-on', [1, 0, 0], (x, y) => [30 + x * 20, 100 - y * 20]);
  const outOfFrame = camView('oof', [0, 0, 1], (x, y) => [200 + x * 20, 100 - y * 20]);
  const nanProj = camView('nan', [0, 0, 1], () => [NaN, 50]);
  const zeroLen = camView('zero', [0, 0, 1], () => [50, 50]);
  const throwing = camView('throw', [0, 0, 1], () => { throw new Error('proj boom'); });
  const dupFront = camView('front', [0, 0, 1], (x, y) => [10 + x * 10, 10 - y * 10]); // 重复 ID 应去重
  const back = camView('back', [0, 0, -1], (x, y) => [90 - x * 20, 100 - y * 20]);

  const baseGrid = makeGrid(dims, [okFront, grazing, edgeOn, outOfFrame, nanProj, zeroLen, throwing, dupFront], {
    nonEnum: true,
    trapGet: true,
  });

  const rBase = ref.labelUnit({ unit, grid: baseGrid });
  assert.equal(rBase.label, 'seam');
  assert.deepEqual(rBase.visibleIn, ['front']);
  assert.equal(rBase.segments.length, 1);
  closePair(rBase.segments[0].p0, [50, 100 - 1 * PLATE * 20]); // 首个 front 生效

  // Object.create 继承非枚举 projectVoxelToView，不同配置切换不能串缓存
  const cfgWithBack = Object.create(baseGrid, { colorViews: { value: [okFront, back] } });
  const cfgBackOnly = Object.create(baseGrid, { colorViews: { value: [back] } });
  const cfgEmpty = Object.create(baseGrid, { colorViews: { value: [] } });

  assert.deepEqual(ref.labelUnit({ unit, grid: cfgWithBack }).visibleIn, ['front', 'back']);
  assert.deepEqual(ref.labelUnit({ unit, grid: cfgBackOnly }).visibleIn, ['back']);
  assert.deepEqual(ref.labelUnit({ unit, grid: cfgEmpty }).visibleIn, []);
  assert.deepEqual(ref.labelUnit({ unit, grid: baseGrid }).visibleIn, ['front']);
});

test('不变性、确定性与输入校验', () => {
  const dims = { xStuds: 2, zStuds: 1, yPlates: 3 };
  const truth = { parts: [part('l', '3005', [0, 0, 0]), part('r', '3005', [1, 0, 0])] };
  const truthSnap = structuredClone(truth);
  const dimsSnap = structuredClone(dims);
  const ref = createSeamReference({ truth, catalog, dims });

  const view = camView('front', [0, 0, 1], (x, y) => [30 + x * 20, 100 - y * 20], { trapPixels: true });
  const grid = makeGrid(dims, [view], { trapGet: true });
  const unit = { axis: 'x', x: 0, y: 0, z: 0, plane: 1 };
  const unitSnap = structuredClone(unit);

  const first = ref.labelUnit({ unit, grid });
  assert.deepEqual(truth, truthSnap);
  assert.deepEqual(dims, dimsSnap);
  assert.deepEqual(unit, unitSnap);

  // 外部事后篡改 truth / origin 不得影响已构建的引用器
  truth.parts[0].at[0] = 99;
  truth.parts.pop();
  ref.origin[0] = 999;
  const second = ref.labelUnit({ unit, grid });
  assert.deepEqual(second, first);

  // 非法入参必须抛错
  assert.throws(() => createSeamReference({ truth: { parts: [] }, catalog, dims }), TypeError);
  assert.throws(() => createSeamReference({ truth: { parts: [part('x', 'UNKNOWN_PART', [0, 0, 0])] }, catalog, dims }), TypeError);
  assert.throws(() => createSeamReference({ truth: truthSnap, catalog, dims: { xStuds: 0, zStuds: 1, yPlates: 3 } }), TypeError);
  assert.throws(() => ref.labelUnit({ unit: { axis: 'y', x: 0, y: 0, z: 0, plane: 1 }, grid }), TypeError);
  assert.throws(() => ref.labelUnit({ unit: { axis: 'x', x: 0, y: 0, z: 0, plane: 9 }, grid }), TypeError);
  assert.throws(() => ref.labelUnit({ unit, grid: { colorViews: [] } }), TypeError);
});
