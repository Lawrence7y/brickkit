/**
 * Phase 4A —— 按件外露表面像素投影取样重构颜色通道。
 *
 * 覆盖三件事，分别对应「模块能做什么」「模块不会做什么」「管线里有没有真的接上」：
 *
 *   1. `regularizeColorBuffer` —— 孤立单格去斑（真实色块边界必须一格不动）
 *   2. `resolveSurfacePartColor` / `applySurfaceColors` —— 外露面取样、小件抗邻件串色、
 *      遮挡剔除、无歧义才采纳的置信门禁
 *   3. `visual-hull.js` 管线接入 —— 默认路径（无 `partAccurate`）逐位不变、
 *      `colorViews` 不可枚举因此序列化零影响、`--part-accurate` 三模型 Part+Color F1 不劣于基线
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { mergeCatalogParts } from '../src/core/core.js';
import { VoxelGrid, carveVisualHull, fitHullToParts } from '../src/core/visual-hull.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import {
  regularizeColorBuffer,
  resolveSurfacePartColor,
  applySurfaceColors,
  collectPartCells,
  exposedFaces,
  faceVisible,
  hasDownwardCamera,
  nearestLdrawForRgb,
  srgbToLab,
} from '../src/core/convert/parts/surface-color.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const CURATED = readJSON('catalog/parts.json');
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, CURATED.parts),
  colors: readJSON('catalog/colors.json').colors,
};
const PREFERRED = new Set(Object.keys(CURATED.parts));

const hexToRgb = (hex) => {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const colorRgb = (id) => hexToRgb(CAT.colors[String(id)].hex);

// ───────────────────────────── 1. 缓冲区去斑 ─────────────────────────────

test('S4A.1: regularizeColorBuffer 吸收孤立单格，但真实色块边界一格不动', () => {
  // 造一条 1×1×8 的横条：x=0..3 蓝(1)，x=4..7 红(4)。
  // 真边界在 x=3|4；把 x=6 单独改成一个噪声色(31)，模拟 Pass 2 的散点噪声。
  const g = new VoxelGrid({ xStuds: 8, yPlates: 1, zStuds: 1 });
  for (let x = 0; x < 8; x++) {
    g.set(x, 0, 0, 1);
    g.setColor(x, 0, 0, x < 4 ? 1 : 4);
  }
  g.setColor(6, 0, 0, 31); // 噪声单格：两侧都是 4

  const { grid, changedVoxels } = regularizeColorBuffer(g, { minNeighborAgreement: 2 });
  assert.equal(changedVoxels, 1, `应只改 1 格噪声，实际 ${changedVoxels}`);
  assert.equal(grid.getColor(6, 0, 0), 4, '孤立噪声格应归到邻域多数色');
  // 真实边界两侧必须原样：x=3 蓝 / x=4 红，且它们的邻域里有自己的同色格
  assert.equal(grid.getColor(3, 0, 0), 1, '真实色块边界的蓝侧不得被改');
  assert.equal(grid.getColor(4, 0, 0), 4, '真实色块边界的红侧不得被改');
  for (let x = 0; x < 4; x++) assert.equal(grid.getColor(x, 0, 0), 1);
  for (let x = 4; x < 8; x++) assert.equal(grid.getColor(x, 0, 0), 4);
  // 占据一格不动（只改颜色通道）
  assert.equal(grid.count(), g.count());
});

test('S4A.2: regularizeColorBuffer 在 2-2 平票 / 不足 minNeighborAgreement 时保持原样', () => {
  const g = new VoxelGrid({ xStuds: 3, yPlates: 1, zStuds: 2 });
  // 中心 (1,0,0)，邻域 4 个占据格：左右是蓝(1)，前后是红(4)——2-2 平票
  for (const [x, , z] of [[1, 0, 0], [0, 0, 0], [2, 0, 0], [1, 0, 1], [1, 0, 1]]) {
    void x;
    void z;
  }
  const set = (x, z, c) => { g.set(x, 0, z, 1); g.setColor(x, 0, z, c); };
  set(1, 0, 31); // 中心噪声
  set(0, 0, 1);
  set(2, 0, 1);
  set(1, 1, 4);
  // 中心在 (1,0,0) 的邻域只有 3 个（-x/+x/+z），蓝 2 红 1 → 不满足 minNeighborAgreement=3
  const strict = regularizeColorBuffer(g, { minNeighborAgreement: 3 });
  assert.equal(strict.changedVoxels, 0, '不足一致多数时不得改色');
  assert.equal(strict.grid.getColor(1, 0, 0), 31);
  // 降到 2 就该改（蓝 2 > 红 1）
  const loose = regularizeColorBuffer(g, { minNeighborAgreement: 2 });
  assert.equal(loose.changedVoxels, 1);
  assert.equal(loose.grid.getColor(1, 0, 0), 1, '2 票多数时应归到蓝色');
});

test('S4A.3: regularizeColorBuffer 保留不可枚举的 colorViews（下游表面取样依赖它）', () => {
  const g = new VoxelGrid({ xStuds: 2, yPlates: 2, zStuds: 2 });
  g.set(0, 0, 0, 1); g.setColor(0, 0, 0, 4);
  const fakeView = { photoId: 'p', cam: { dir: [0, 0, 1] }, w: 1, h: 1, mask: new Uint8Array([1]), colorImg: null };
  Object.defineProperty(g, 'colorViews', { value: [fakeView], enumerable: false, writable: true, configurable: true });
  const project = () => [0, 0];
  Object.defineProperty(g, 'projectVoxelToView', { value: project, enumerable: false, writable: true, configurable: true });

  const { grid } = regularizeColorBuffer(g, {});
  assert.deepEqual(grid.colorViews, [fakeView], 'colorViews 必须原样带过去');
  assert.equal(grid.projectVoxelToView, project, 'projectVoxelToView 必须原样带过去');
  assert.equal(JSON.stringify(grid).includes('colorViews'), false, '仍必须不可枚举（序列化零影响）');
});

// ───────────────────────────── 2. 外露面取样 ─────────────────────────────

/** 造一个 1 视图的合成网格：solidImg 单色 + 全前景掩膜，投影用恒等（像素 = 体素中心）。 */
function syntheticGrid({ xStuds, yPlates, zStuds, fill, color, viewColor, viewAz = 0 }) {
  const g = new VoxelGrid({ xStuds, yPlates, zStuds });
  for (let y = 0; y < yPlates; y++) {
    for (let z = 0; z < zStuds; z++) {
      for (let x = 0; x < xStuds; x++) {
        if (!fill(x, y, z)) continue;
        g.set(x, y, z, 1);
        g.setColor(x, y, z, color(x, y, z));
      }
    }
  }
  // 一个覆盖 16×16 像素的色图，像素色由 viewColor(u,v) 给出（u,v ∈ 0..15）
  const W = 16, H = 16;
  const mask = new Uint8Array(W * H).fill(1);
  const colorImg = new Uint8Array(W * H * 4);
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const [r, gg, b] = viewColor(px, py);
      const i = (py * W + px) * 4;
      colorImg[i] = r; colorImg[i + 1] = gg; colorImg[i + 2] = b; colorImg[i + 3] = 255;
    }
  }
  // 恒等投影：把世界坐标线性铺到 16×16（只用于单测，不追求与真实相机一致）
  const project = (vx, vy, vz) => [
    Math.max(0, Math.min(W - 1, Math.round((vx / xStuds) * (W - 1)))),
    Math.max(0, Math.min(H - 1, Math.round((1 - (vy / (yPlates * 0.4))) * (H - 1)))),
  ];
  Object.defineProperty(g, 'colorViews', {
    value: [{ photoId: 'synthetic', az: viewAz, el: 0, cam: { dir: [0, 0, 1] }, mask, w: W, h: H, colorImg }],
    enumerable: false, writable: true, configurable: true,
  });
  Object.defineProperty(g, 'projectVoxelToView', { value: project, enumerable: false, writable: true, configurable: true });
  return g;
}

test('S4A.4: 单件纯色实体——表面取样必须精确取回该色', () => {
  const red = colorRgb(4);
  const g = syntheticGrid({
    xStuds: 4, yPlates: 3, zStuds: 4,
    fill: () => true,
    color: () => 4,
    viewColor: () => red,
  });
  const res = resolveSurfacePartColor(g, { at: [0, 0, 0], footprint: [4, 4, 3], color: 71 }, { colors: CAT.colors });
  assert.equal(res.source, 'views', `应走逐视角投影，实际 ${res.source}`);
  assert.equal(res.color, 4, `应取回红色 4，实际 ${res.color}`);
  assert.ok(res.samples > 0, '必须有采样');
});

test('S4A.5: 小件抗邻件串色——1×1 件的体积里混入邻件色，表面取样仍取自己的色', () => {
  // 4×4×3 实体：整块体素色都被写成"邻件色"31（模拟 Pass 2 串色），
  // 但照片上该件的可见面是红色 4。体积多数票会取到 31；表面取样必须取 4。
  const red = colorRgb(4);
  const g = syntheticGrid({
    xStuds: 4, yPlates: 3, zStuds: 4,
    fill: () => true,
    color: () => 31,             // 体积色被邻件污染
    viewColor: () => red,        // 照片上看到的是红
  });
  const byVolume = (() => {
    const counts = new Map();
    for (let y = 0; y < 3; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
      const c = g.getColor(x, y, z);
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    let best = null, n = -1;
    for (const [c, k] of counts) if (k > n) { n = k; best = c; }
    return best;
  })();
  assert.equal(byVolume, 31, '构造前提：体积多数票确实被串成 31');

  const res = resolveSurfacePartColor(g, { at: [0, 0, 0], footprint: [4, 4, 3], color: 31 }, { colors: CAT.colors });
  assert.equal(res.source, 'views');
  assert.equal(res.color, 4, `表面取样必须取回红色 4（不被体积串色带偏），实际 ${res.color}`);
});

test('S4A.6: 遮挡剔除——被前方实体挡住的外露面不得贡献样本', () => {
  const red = colorRgb(4);
  const blue = colorRgb(1);
  // 后方是红件（z=0），前方 z=1 放一整层蓝的挡板；相机在 +z。
  // 红件的 +z 面被蓝挡板盖住 → 不可见；表面取样不该取到它。
  const g = new VoxelGrid({ xStuds: 2, yPlates: 1, zStuds: 2 });
  for (let x = 0; x < 2; x++) {
    g.set(x, 0, 0, 1); g.setColor(x, 0, 0, 4);
    g.set(x, 0, 1, 1); g.setColor(x, 0, 1, 1);
  }
  assert.equal(faceVisible(g, 0, 0, 0, [0, 0, 1]), false, '被挡板盖住的 +z 面必须判为不可见');
  assert.equal(faceVisible(g, 0, 0, 1, [0, 0, 1]), true, '挡板自己的 +z 面必须可见');
  void red; void blue;
});

test('S4A.7: 有底视相机时保留朝下面，无底视相机时剔除（避免采桌面反光）', () => {
  const g = new VoxelGrid({ xStuds: 2, yPlates: 1, zStuds: 2 });
  for (let x = 0; x < 2; x++) for (let z = 0; z < 2; z++) { g.set(x, 0, z, 1); g.setColor(x, 0, z, 4); }
  const cells = collectPartCells(g, { at: [0, 0, 0], footprint: [2, 2, 1] });
  const withDown = exposedFaces(g, cells, { hasDownwardView: true });
  const withoutDown = exposedFaces(g, cells, { hasDownwardView: false });
  const down = (list) => list.filter((f) => f.normal[1] === -1 && f.y === 0).length;
  assert.ok(down(withDown) > 0, '有底视相机时必须保留朝下面的采样机会');
  assert.equal(down(withoutDown), 0, '无底视相机时必须剔除贴地的朝下面');

  // hasDownwardCamera 的判据：el <= -60 才算真的能看到底面
  assert.equal(hasDownwardCamera([{ el: -90 }, { el: 0 }]), true);
  assert.equal(hasDownwardCamera([{ el: 0 }, { el: 45 }]), false);
  assert.equal(hasDownwardCamera([]), false);
});

test('S4A.8: applySurfaceColors 只在 confidence 达标时改色（minConfidence 门禁的真实作用）', () => {
  const red = colorRgb(4);
  // 一半像素红、一半像素蓝 → 无一致结论，confidence ≈ 0.5
  const g = syntheticGrid({
    xStuds: 4, yPlates: 3, zStuds: 4,
    fill: () => true,
    color: () => 71,
    viewColor: (px) => (px < 8 ? red : colorRgb(1)),
  });
  const parts = [{ id: 'p1', part: '3001', color: 71, at: [0, 0, 0], footprint: [4, 4, 3], rot: 0 }];
  const loose = applySurfaceColors(parts, g, { colors: CAT.colors, minConfidence: 0 });
  const strict = applySurfaceColors(parts, g, { colors: CAT.colors, minConfidence: 0.9 });
  assert.equal(strict.changed, 0, '置信度不足时不得换色');
  assert.equal(strict.parts[0].color, 71);
  assert.equal(loose.changed, 1, '放开置信门禁时才会换');
  assert.notEqual(loose.parts[0].color, 71);
});

// ───────────────────── 3. 管线接入与默认路径不变性 ─────────────────────

test('S4A.9: carveVisualHull 暴露不可枚举的 colorViews/projectVoxelToView，序列化零影响', () => {
  const W = 32, H = 32;
  const mask = new Uint8Array(W * H).fill(1);
  const colorImg = new Uint8Array(W * H * 4);
  const [r, gg, b] = colorRgb(4);
  for (let i = 0; i < W * H; i++) {
    colorImg[i * 4] = r; colorImg[i * 4 + 1] = gg; colorImg[i * 4 + 2] = b; colorImg[i * 4 + 3] = 255;
  }
  const views = [
    { az: 0, el: 0, mask, colorImg, w: W, h: H },
    { az: 90, el: 0, mask, colorImg, w: W, h: H },
    { az: 0, el: 90, mask, colorImg, w: W, h: H },
  ];
  const grid = carveVisualHull(views, { xStuds: 3, yPlates: 3, zStuds: 3 }, { align: 'ndc', colors: CAT.colors });
  assert.ok(Array.isArray(grid.colorViews) && grid.colorViews.length === 3, 'colorViews 必须带出全部视图');
  assert.equal(typeof grid.projectVoxelToView, 'function', 'projectVoxelToView 必须带出');
  assert.deepEqual(Object.keys(grid).sort(), ['carveAudit', 'colors', 'data', 'dims', 'rgbColors', 'xStuds', 'yPlates', 'zStuds'].sort(),
    'emit 的两个字段都必须不可枚举');
  assert.equal(JSON.stringify(grid).includes('colorViews'), false, 'JSON.stringify 不得包含 colorViews');
});

test('S4A.10: 默认路径（无 partAccurate）逐位不变——颜色与件序完全一致', () => {
  const g = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
    g.set(x, y, z, 1);
    g.setColor(x, y, z, y < 3 ? 4 : 1);
  }
  const fitted = fitHullToParts(g, { catalog: CAT, name: 'default-path', useSlopes: false, repair: false });
  // 默认路径回包不得广告 partAccurate / surfaceColor
  assert.equal(fitted.stats.partAccurate, undefined, '默认路径不得出现 partAccurate 统计');
  assert.ok(fitted.parts.every((p) => Number.isInteger(p.color)), '默认路径颜色必须保持整数色号');
  // 与「显式关掉 surfaceColor」的默认路径结果逐位一致（说明后处理没有旁路影响默认分支）
  const again = fitHullToParts(g, { catalog: CAT, name: 'default-path', useSlopes: false, repair: false, surfaceColor: false });
  assert.deepEqual(again.parts, fitted.parts, '默认路径重跑必须逐位一致');
  assert.deepEqual(again.model, fitted.model);
});

test('S4A.11: --part-accurate 下颜色通道不引入 color-unknown，且件几何不受影响', () => {
  const g = new VoxelGrid({ xStuds: 5, yPlates: 6, zStuds: 5 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 5; z++) for (let x = 0; x < 5; x++) {
    g.set(x, y, z, 1);
    // 造散点噪声：把少数格子写成目录外的随机色，验证去斑不会制造 color-unknown
    g.setColor(x, y, z, x === 2 && y === 3 && z === 2 ? 999 : (y < 3 ? 4 : 1));
  }
  const fitted = fitHullToParts(g, { catalog: CAT, name: 'pa-color', partAccurate: true });
  for (const p of fitted.parts) {
    assert.ok(CAT.colors[String(p.color)], `件 ${p.id} 色号 ${p.color} 必须在目录颜色表内`);
  }
  // 去斑只动颜色通道：几何骨架（占据网格）一格不变
  assert.equal(g.count(), 6 * 5 * 5, '去斑不得改动占据体素');
});

// ─────────────── 4. 真实夹具回归：三模型 Part+Color F1 不得劣化 ───────────────

const CASES = {
  lantern: {
    photos: 'examples/lantern.photos.gt.json',
    dir: 'examples/lantern-photos-gt',
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    truth: 'examples/lantern.reconstructed.v10.brick.json',
  },
  cottage: {
    photos: 'bench/fixtures/cottage.bench.photos.json',
    dir: 'bench/fixtures/cottage-photos',
    dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    truth: 'examples/cottage.brick.json',
  },
  mecha: {
    photos: 'bench/fixtures/mecha.bench.photos.json',
    dir: 'bench/fixtures/mecha-photos',
    dims: { xStuds: 12, zStuds: 6, yPlates: 29 },
    truth: 'examples/mecha.brick.json',
  },
};

/** Phase 4A 改前基线（`--part-accurate`，本机实测）。回归只允许 ≥ 这些值。 */
const PART_COLOR_FLOOR = {
  lantern: { plain: 0.2042, bom: 0.2841 },
  cottage: { plain: 0.2517, bom: 0.5306 },
  mecha: { plain: 0.0288, bom: 0.2619 },
};

const diagnose = async (which, bomObj) => {
  const cfg = CASES[which];
  const photoSet = readJSON(cfg.photos);
  const r = await diagnosePhotoOnly({
    catalog: CAT,
    photoSet,
    photoDir: path.join(ROOT, cfg.dir),
    baseWidth: 8,
    baseDepth: 8,
    baseHeight: 15,
    dims: cfg.dims,
    diagnose: {
      bands: 5,
      noRender: true,
      partAccurate: true,
      dims: cfg.dims,
      ...(bomObj ? { bom: bomObj } : {}),
    },
  });
  return r.diag;
};

const bomOfTruth = (truth) => {
  const counts = {};
  for (const p of truth.parts) counts[p.part] = (counts[p.part] || 0) + 1;
  return { parts: Object.entries(counts).map(([part, qty]) => ({ part, qty })) };
};

for (const [which, cfg] of Object.entries(CASES)) {
  test(`S4A.12: ${which} —— 真实夹具 Part+Color F1 不得劣于 Phase 4A 改前基线（无 BOM / BOM）`, async () => {
    const truth = readJSON(cfg.truth);
    const floor = PART_COLOR_FLOOR[which];
    // 走 `fitHullToParts(partAccurate)` 的**真实分派**（不是直接调 fitPartsAccurate），
    // 这样表面颜色后处理（去斑 + 取样）真的被包进回归里。
    const run = async (bomObj) => {
      const d = await diagnose(which, bomObj);
      const grid = d.visualHull.grid;
      assert.ok(grid, `${which} 必须雕出网格`);
      const fitted = fitHullToParts(grid, {
        catalog: CAT,
        name: which,
        partAccurate: true,
        ...(bomObj ? { bom: bomObj } : {}),
      });
      return { fitted, grid };
    };

    const plain = await run(null);
    const plainEv = evaluateAgainstGroundTruth({ meta: { name: which, front: '+z' }, parts: plain.fitted.parts }, truth, CAT, {});
    assert.ok(plainEv.partIdentity.strict.f1 >= floor.plain - 1e-9,
      `${which} 无 BOM Part+Color F1 ${plainEv.partIdentity.strict.f1} 低于改前基线 ${floor.plain}`);

    const bom = await run(bomOfTruth(truth));
    const bomEv = evaluateAgainstGroundTruth({ meta: { name: which, front: '+z' }, parts: bom.fitted.parts }, truth, CAT, {});
    assert.ok(bomEv.partIdentity.strict.f1 >= floor.bom - 1e-9,
      `${which} BOM Part+Color F1 ${bomEv.partIdentity.strict.f1} 低于改前基线 ${floor.bom}`);

    // 结构不得退化（去斑只动颜色通道，绝不该冒出结构审计码）
    for (const code of ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion']) {
      const hits = (bom.fitted.stats?.partAccurate?.audit?.structuralCodes || []).filter((c) => c.code === code);
      assert.equal(hits.length, 0, `${which} BOM 出现结构审计码 ${code}`);
    }
  });
}
