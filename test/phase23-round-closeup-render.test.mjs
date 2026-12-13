/**
 * Phase 23-D：真实局部正交特写渲染（tools/round-closeup-render.mjs）。
 *
 * 分三层验证：
 *  1. **入参与相机契约**：坏 model/catalog/dims/shots/重复 photoId/坏尺寸/坏 zoom/坏相机
 *     必须抛错，且全部在启动 Chromium 之前失败（这几条不需要浏览器，跑得快）。
 *  2. **真实渲染**（`createBuilder` 现搭的双色小物体，红 3001 + 蓝 3001）：
 *     · 全景 vs 特写同角度对比：特写是**真放大**（红色面积 ≈ zoom² 倍）且**真裁切**
 *       （蓝件大半出画；同一世界点在 panorame 内、在特写里出画）；
 *     · 偏心 + 负坐标模型：同一网格相机下掩膜与 0 坐标模型**逐像素一致**（IoU=1），
 *       且已知世界点经 `projectVoxelToView` 投影后落在正确颜色上；
 *     · 合法全前景特写（用极小窗口压在一块砖顶面）被接受，且颜色通道是有效 RGB；
 *     · 视图只含观测/标定字段，不带任何模型/零件/材质信息。
 *  3. **独立 smoke**：渲染证据（PNG + 摘要 JSON）落 `out/phase23/d/`，本文件也可单独跑：
 *     `node --test test/phase23-round-closeup-render.test.mjs`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, PLATE } from '../src/core/core.js';
import { carveVisualHull } from '../src/core/visual-hull.js';
import { renderRoundCloseups } from '../tools/round-closeup-render.mjs';
import { renderRetakeViews } from '../tools/retake-render.mjs';
import { makeRetakeCamera } from '../tools/retake-visibility.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUT = path.join(ROOT, 'out', 'phase23', 'd');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

function buildCatalog() {
  const curated = readJSON('catalog/parts.json').parts;
  const ext = readJSON('catalog/parts-ldraw.json').parts;
  return { parts: mergeCatalogParts(ext, curated, {}), colors: readJSON('catalog/colors.json').colors };
}
const CATALOG = buildCatalog();

/** 双色小物体：红 3001 + 蓝 3001 沿 x 并排，可在任意整数偏移处生成（含负坐标）。 */
function buildTwoColor(base = [0, 0, 0], catalog = CATALOG) {
  const b = createBuilder({ catalog, meta: { name: 'phase23d-two-color' } });
  b.add('3001', 4, { at: [base[0], base[1], base[2]], step: 1 });
  b.add('3001', 1, { at: [base[0] + 4, base[1], base[2]], step: 1 });
  return b.model();
}
/** 声明尺寸 = 双色物体的跨度（8 studs × 2 studs × 3 plates）。 */
const DIMS = { xStuds: 8, zStuds: 2, yPlates: 3 };
const SIZE = 256;

/** 单件模型：只为入参/几何校验用（烘焙 1 个 .dat 约 10ms，不碰浏览器）。 */
const TINY = { parts: [{ id: 'p1', part: '3005', color: 2, at: [0, 0, 0], rot: 0, step: 1 }] };
const TINY_DIMS = { xStuds: 1, zStuds: 1, yPlates: 3 };

/** 与 `makeRetakeCamera` 同口径的全景半幅（独立实现，用于交叉核对）。 */
function basisOf(az, el) {
  const a = ((az % 360) * Math.PI) / 180;
  const e = (Math.max(-89.9, Math.min(89.9, el)) * Math.PI) / 180;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  return { dir: [sa * ce, se, ca * ce], u: [ca, 0, -sa], v: [-sa * se, ce, -ca * se] };
}
function panoramaHalfWidth(dims, az, el) {
  const X = dims.xStuds, Y = dims.yPlates * PLATE, Z = dims.zStuds;
  const { u, v } = basisOf(az, el);
  const extent = ([x, y, z]) => (X / 2) * Math.abs(x) + (Y / 2) * Math.abs(y) + (Z / 2) * Math.abs(z);
  return Math.max(extent(u), extent(v)) * 1.08;
}
/** 由 C1 的真实全景相机派生一台特写相机：方向不变、只在 u/v 平面平移中心、半幅 = 全景/zoom。 */
function closeupCam({ dims = DIMS, az, el, zoom, center, size = SIZE }) {
  const wide = makeRetakeCamera({ dims, az, el, size });
  assert.equal(wide.hw, wide.hh, 'makeRetakeCamera 应给出 hw=hh');
  // 交叉核对：本文件独立算出的全景半幅必须与真实相机一致（否则后续放大倍数断言会失真）。
  const mine = panoramaHalfWidth(dims, az, el);
  assert.ok(Math.abs(wide.hw - mine) <= 1e-9, `全景半幅交叉核对失败：${wide.hw} vs ${mine}`);
  assert.equal(wide.cy, (dims.yPlates * PLATE) / 2);
  return { ...wide, cx: center[0], cy: center[1], cz: center[2], hw: wide.hw / zoom, hh: wide.hw / zoom };
}

/** 视图项应有的键（多一个都算「附带模型/标签/GT」的风险）。 */
const VIEW_KEYS = ['alignMode', 'az', 'bbox', 'cam', 'closeup', 'colorImg', 'el', 'h', 'mask', 'method', 'photoId', 'roll', 'uniform', 'w', 'zoom'];
const CAM_KEYS = ['cx', 'cy', 'cz', 'dir', 'hh', 'hw', 'maxXc', 'maxYc', 'minXc', 'minYc', 'u_axis', 'v_axis'];

/** 逐像素掩膜 IoU。 */
function maskIoU(a, b) {
  let inter = 0, uni = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] && b[i]) inter++;
    if (a[i] || b[i]) uni++;
  }
  return uni ? inter / uni : 1;
}
/** 只统计「实心」像素的颜色倾向，避开 alpha 抗锯齿边缘：红 r≫b，蓝 b≫r。 */
function classifyColors(view) {
  let red = 0, blue = 0, fg = 0, solid = 0;
  for (let i = 0; i < view.mask.length; i++) {
    if (!view.mask[i]) continue;
    fg++;
    const o = i * 4;
    if (view.colorImg[o + 3] < 200) continue;
    solid++;
    const r = view.colorImg[o], b = view.colorImg[o + 2];
    if (r - b > 40 && r > 80) red++;
    else if (b - r > 40 && b > 80) blue++;
  }
  return { red, blue, fg, solid };
}
function foregroundCount(view) {
  let n = 0;
  for (const m of view.mask) n += m;
  return n;
}
/** 用网格投影闭包把世界点 (x, y*PLATE, z) 投到像素并取色。 */
function sampleAt(grid, view, x, yPlates, z) {
  const [px, py] = grid.projectVoxelToView(x, yPlates * PLATE, z, view);
  const inFrame = px >= 0 && px < view.w && py >= 0 && py < view.h;
  if (!inFrame) return { px, py, inFrame };
  const o = (py * view.w + px) * 4;
  return { px, py, inFrame, alpha: view.colorImg[o + 3], r: view.colorImg[o], g: view.colorImg[o + 1], b: view.colorImg[o + 2] };
}

function probeChromium() {
  const cands = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  if (cands.some((p) => { try { return fs.existsSync(p); } catch { return false; } })) return Promise.resolve(true);
  return import('playwright').then(({ chromium }) => {
    try {
      const p = chromium.executablePath();
      return Boolean(p) && fs.existsSync(p);
    } catch { return false; }
  }).catch(() => false);
}

// ------------------------------------------------------------------ 1. 入参
test('renderRoundCloseups 拒绝无效入参（不启动渲染）', async (t) => {
  const tinyWide = makeRetakeCamera({ dims: TINY_DIMS, az: 35, el: 25, size: 64 });
  const tinyCam = { ...tinyWide, hw: tinyWide.hw / 2, hh: tinyWide.hw / 2 };
  const ok = {
    model: TINY, catalog: CATALOG, dims: TINY_DIMS,
    shots: [{ photoId: 'a', az: 35, el: 25, size: 64, cam: tinyCam, zoom: 2 }],
  };
  const rejects = (patch, re) => assert.rejects(() => renderRoundCloseups({ ...ok, ...patch }), re);

  await t.test('缺 model / 空 parts', async () => {
    await rejects({ model: undefined }, /model\.parts/);
    await rejects({ model: { parts: [] } }, /model\.parts/);
  });
  await t.test('缺 catalog', async () => {
    await rejects({ catalog: undefined }, /catalog/);
    await rejects({ catalog: { colors: {} } }, /catalog/);
  });
  await t.test('dims 非法', async () => {
    await rejects({ dims: undefined }, /dims/);
    await rejects({ dims: { xStuds: 0, zStuds: 1, yPlates: 3 } }, /dims\.xStuds/);
    await rejects({ dims: { xStuds: 1, zStuds: 1.5, yPlates: 3 } }, /dims\.zStuds/);
    await rejects({ dims: { xStuds: 1, zStuds: 1, yPlates: -3 } }, /dims\.yPlates/);
  });
  await t.test('shots 非数组 / 过多', async () => {
    await rejects({ shots: 'nope' }, /shots 必须是数组/);
    await rejects({ shots: Array.from({ length: 65 }, (_, i) => ({ ...ok.shots[0], photoId: `p${i}` })) }, /shots 过多/);
  });
  await t.test('空 shots 直接返回空数组', async () => {
    assert.deepEqual(await renderRoundCloseups({ ...ok, shots: [] }), []);
  });
  await t.test('shot 字段非法', async () => {
    await rejects({ shots: [null] }, /shots\[0\]/);
    await rejects({ shots: [{ ...ok.shots[0], photoId: '  ' }] }, /photoId/);
    await rejects({ shots: [{ ...ok.shots[0], az: Number.NaN }] }, /az/);
    await rejects({ shots: [{ ...ok.shots[0], el: 91 }] }, /el/);
    await rejects({ shots: [{ ...ok.shots[0], el: -90.5 }] }, /el/);
  });
  await t.test('坏尺寸', async () => {
    await rejects({ shots: [{ ...ok.shots[0], size: 0 }] }, /size/);
    await rejects({ shots: [{ ...ok.shots[0], size: 12.5 }] }, /size/);
    await rejects({ shots: [{ ...ok.shots[0], size: 5000 }] }, /size/);
    await rejects({ shots: [{ ...ok.shots[0], size: undefined }] }, /size/);
  });
  await t.test('坏 zoom', async () => {
    await rejects({ shots: [{ ...ok.shots[0], zoom: 1 }] }, /zoom/);
    await rejects({ shots: [{ ...ok.shots[0], zoom: 0.5 }] }, /zoom/);
    await rejects({ shots: [{ ...ok.shots[0], zoom: Number.NaN }] }, /zoom/);
    await rejects({ shots: [{ ...ok.shots[0], zoom: undefined }] }, /zoom/);
  });
  await t.test('重复 photoId（全景/特写不得同时追加）', () => rejects({
    shots: [ok.shots[0], { ...ok.shots[0], az: 90 }],
  }, /重复/));
  await t.test('catalog 缺少模型用到的零件', () => rejects({
    model: { parts: [{ id: 'p1', part: 'not-in-catalog', color: 2, at: [0, 0, 0] }] },
  }, /缺少模型用到的零件定义/));
  await t.test('零件没有真实 LDraw 几何时拒绝（不许用包围盒冒充）', () => rejects({
    model: { parts: [{ id: 'p1', part: 'fake-part', color: 2, at: [0, 0, 0] }] },
    catalog: { ...CATALOG, parts: { ...CATALOG.parts, 'fake-part': { size: [1, 1], h: 3 } } },
  }, /缺少真实 LDraw 几何/));
});

// ------------------------------------------------------------------ 2. 相机契约
test('renderRoundCloseups 校验网格相机（方向/姿态/等比/局部/zoom）', async (t) => {
  const wide = makeRetakeCamera({ dims: TINY_DIMS, az: 35, el: 25, size: 64 });
  const baseCam = { ...wide, hw: wide.hw / 2, hh: wide.hw / 2 };
  const ok = {
    model: TINY, catalog: CATALOG, dims: TINY_DIMS,
    shots: [{ photoId: 'a', az: 35, el: 25, size: 64, cam: baseCam, zoom: 2 }],
  };
  const withCam = (patch) => assert.rejects(
    () => renderRoundCloseups({ ...ok, shots: [{ ...ok.shots[0], cam: { ...baseCam, ...patch } }] }),
  );

  await t.test('cam 非对象', () => assert.rejects(
    () => renderRoundCloseups({ ...ok, shots: [{ ...ok.shots[0], cam: null }] }),
    /cam 必须是含中心和半幅/,
  ));
  await t.test('hw/hh 非正或非有限', async () => {
    await withCam({ hw: 0 });
    await withCam({ hh: -1 });
    await withCam({ cx: Number.NaN });
    await withCam({ hw: Infinity });
  });
  await t.test('半幅不等（会把特写拉伸）', () => withCam({ hh: baseCam.hw / 2 }));
  await t.test('roll 非 0', () => withCam({ roll: 90 }));
  await t.test('相机方向/姿态与机位不一致', async () => {
    const other = { ...makeRetakeCamera({ dims: TINY_DIMS, az: 80, el: 25, size: 64 }) };
    await withCam({ dir: other.dir });
    await withCam({ dir: makeRetakeCamera({ dims: TINY_DIMS, az: 35, el: -25, size: 64 }).dir });
    await withCam({ u_axis: baseCam.v_axis, v_axis: baseCam.u_axis.map((v) => -v) });
  });
  await t.test('窗口不小于全景 → 不是特写（保留错误类别，先于 zoom 校验）', () => assert.rejects(
    // 窗口等于全景时即使 zoom 标签也错，也必须报「不是局部特写」，不能误报成「倍率不符」。
    () => renderRoundCloseups({ ...ok, shots: [{ ...ok.shots[0], cam: { ...baseCam, hw: wide.hw, hh: wide.hw }, zoom: 1.2 }] }),
    /不是局部特写/,
  ));
  await t.test('zoom 与相机半幅不符（谎报放大倍率）', () => assert.rejects(
    () => renderRoundCloseups({ ...ok, shots: [{ ...ok.shots[0], zoom: 5 }] }),
    /放大倍率/,
  ));
  await t.test('zoom 偏差 <25% 但明显非数值误差 → 仍拒绝（不再允许相对容差）', async () => {
    // baseCam.hw = 全景/2，真实倍率恰为 2；标称 2.4（偏差 20%）与 2.02（偏差 1%）都落在旧 25% 相对容差内，
    // 但远超浮点误差（~1e-15），必须按「谎报放大倍率」拒绝。
    const trueRatio = wide.hw / baseCam.hw;
    assert.ok(Math.abs(trueRatio - 2) <= 1e-12, `反例前提：这台相机的真实倍率恰为 2（实测 ${trueRatio}）`);
    for (const zoom of [2.4, 2.02]) {
      const rel = Math.abs(zoom - trueRatio) / trueRatio;
      const abs = Math.abs(zoom - trueRatio);
      assert.ok(rel < 0.25, `反例 zoom=${zoom} 必须落在旧 25% 相对容差内（实测 ${(rel * 100).toFixed(2)}%）`);
      assert.ok(abs > 1e-6, `反例 zoom=${zoom} 必须明显大于 1e-6 的数值误差（实测 ${abs}）`);
      await assert.rejects(
        () => renderRoundCloseups({ ...ok, shots: [{ ...ok.shots[0], zoom }] }),
        /放大倍率/,
      );
    }
  });
  await t.test('窗口与声明模型不重叠 → 必然全背景', () => withCam({ cx: 1000 }));
});

// ------------------------------------------------------------------ 3. 真实渲染
test('真实渲染特写：全景对比放大且裁切、偏心负坐标投影、全前景、字段纪律', async (t) => {
  const ready = await probeChromium();
  const viewerOk = fs.existsSync(path.join(ROOT, 'dist', 'viewer.html'));
  const mirrorOk = fs.existsSync(path.join(ROOT, 'catalog', 'ldraw'));
  if (!ready || !viewerOk || !mirrorOk) {
    t.skip(`没有可用的离线渲染环境（chromium=${ready} viewer=${viewerOk} ldraw=${mirrorOk}）`);
    return;
  }

  // 偏心特写：中心压在红砖中部（网格 x=2），与模型中心 x=4 偏 2 格；zoom=2。
  const AZ = 0, EL = 20, ZOOM = 2;
  const mainCam = closeupCam({ az: AZ, el: EL, zoom: ZOOM, center: [2, (DIMS.yPlates * PLATE) / 2, 1] });
  // 合法全前景：俯视（el≈90）极小窗口压在红砖顶面上。
  const tinyHw = 0.1;
  const topCam = { ...makeRetakeCamera({ dims: DIMS, az: 0, el: 89.9, size: SIZE }), cx: 3.5, cy: (DIMS.yPlates * PLATE) / 2, cz: 1, hw: tinyHw, hh: tinyHw };

  const shots = [
    { photoId: 'p23d-closeup', az: AZ, el: EL, size: SIZE, cam: mainCam, zoom: ZOOM },
    { photoId: 'p23d-top-tiny', az: 0, el: 89.9, size: SIZE, cam: topCam, zoom: makeRetakeCamera({ dims: DIMS, az: 0, el: 89.9, size: SIZE }).hw / tinyHw },
  ];
  const views = await renderRoundCloseups({ model: buildTwoColor(), catalog: CATALOG, dims: DIMS, shots });
  assert.equal(views.length, shots.length, '视图数必须等于机位数');
  assert.deepEqual(views.map((v) => v.photoId), shots.map((s) => s.photoId), '必须按 shots 同序');
  const [closeup, allFg] = views;

  // 负坐标模型（整体平移，声明网格与相机完全不变）与 0 坐标模型同机位对照。
  const negViews = await renderRoundCloseups({
    model: buildTwoColor([-6, 0, -3]), catalog: CATALOG, dims: DIMS,
    shots: [{ photoId: 'p23d-negative', az: AZ, el: EL, size: SIZE, cam: mainCam, zoom: ZOOM }],
  });
  const [negative] = negViews;

  // 全景（同一机位，真实 C1 相机），用旧补拍模块渲染，只作为「同角度全景」的对照。
  const [panorama] = await renderRetakeViews({
    model: buildTwoColor(), catalog: CATALOG, dims: DIMS,
    poses: [{ photoId: 'p23d-panorama', az: AZ, el: EL }], size: SIZE,
    makeRetakeCamera: makeRetakeCamera,
  });

  await t.test('形状与载荷：只带观测与标定字段', () => {
    for (const [i, v] of views.entries()) {
      assert.deepEqual(Object.keys(v).sort(), VIEW_KEYS, `views[${i}] 的字段集必须固定`);
      assert.equal(v.photoId, shots[i].photoId);
      assert.equal(v.az, shots[i].az);
      assert.equal(v.el, shots[i].el);
      assert.equal(v.roll, 0);
      assert.equal(v.w, SIZE);
      assert.equal(v.h, SIZE);
      assert.equal(v.alignMode, 'ndc');
      assert.equal(v.uniform, null);
      assert.equal(v.closeup, true);
      assert.equal(v.zoom, shots[i].zoom);
      assert.match(v.method, /closeup/);
      assert.match(v.method, /playwright/);
      assert.match(v.method, /ldraw/);

      assert.ok(v.mask instanceof Uint8Array, 'mask 必须是 Uint8Array');
      assert.equal(v.mask.length, SIZE * SIZE);
      assert.ok(v.colorImg instanceof Uint8Array, 'colorImg 必须是 RGBA typed array');
      assert.equal(v.colorImg.length, SIZE * SIZE * 4);
      for (let k = 0; k < v.mask.length; k++) assert.ok(v.mask[k] === 0 || v.mask[k] === 1, 'mask 必须是 0/1 单通道');

      assert.deepEqual(Object.keys(v.cam).sort(), CAM_KEYS, 'cam 字段集必须固定');
      for (const k of CAM_KEYS.filter((x) => x !== 'dir' && x !== 'u_axis' && x !== 'v_axis')) {
        assert.ok(Number.isFinite(v.cam[k]), `cam.${k} 必须是有限数`);
      }
      for (const k of ['dir', 'u_axis', 'v_axis']) {
        assert.equal(v.cam[k].length, 3);
        assert.ok(v.cam[k].every((x) => Number.isFinite(x)), `cam.${k} 必须是 3 个有限数`);
      }
    }
  });

  await t.test('相机被原样保持：中心/hw/hh/基向量逐值不变（不重新取景、不改姿态）', () => {
    for (const [i, v] of views.entries()) {
      const src = shots[i].cam;
      for (const k of ['cx', 'cy', 'cz', 'hw', 'hh']) assert.equal(v.cam[k], src[k], `cam.${k} 必须原样保持`);
      for (const k of ['dir', 'u_axis', 'v_axis']) assert.deepEqual(v.cam[k], src[k], `cam.${k} 必须原样保持`);
    }
  });

  await t.test('字段纪律：不带 coveredIds / 模型 / 零件 id / 材质', () => {
    const text = JSON.stringify([closeup.photoId, closeup.method, closeup.alignMode, closeup.cam, closeup.bbox, closeup.zoom]);
    for (const banned of ['coveredIds', 'partIds', 'model', 'material', 'colorName', 'transparent']) {
      assert.ok(!text.includes(banned), `视图标量里不许出现 ${banned}`);
    }
    for (const p of buildTwoColor().parts) {
      assert.ok(!text.includes(`"${p.id}"`), '视图里不许带零件 id');
    }
    assert.ok(!('coveredIds' in closeup), '不许把 coveredIds 传出去');
  });

  await t.test('真放大：特写红色面积 ≈ zoom² 倍全景，且不是拉伸裁图', () => {
    const cPano = classifyColors(panorama);
    const cClose = classifyColors(closeup);
    assert.ok(cPano.red > 100 && cClose.red > 100, '两次渲染都必须有足量红色像素');
    const ratio = cClose.red / cPano.red;
    const expect = ZOOM * ZOOM;
    assert.ok(ratio > expect * 0.8 && ratio < expect * 1.2,
      `红色面积放大比必须 ≈ zoom²=${expect}（实测 ${ratio.toFixed(3)}）：${cClose.red}/${cPano.red}`);
    t.diagnostic(`红色像素 全景 ${cPano.red} → 特写 ${cClose.red}（×${ratio.toFixed(3)}），期望 ×${expect}`);
  });

  await t.test('真裁切：蓝件大半出画，同一世界点全景在内、特写出画', () => {
    const cPano = classifyColors(panorama);
    const cClose = classifyColors(closeup);
    assert.ok(cPano.blue > 100, '全景里蓝件必须可见');
    assert.ok(cClose.blue < 0.5 * cPano.blue,
      `特写应裁掉大部分蓝件（全景 ${cPano.blue}，特写 ${cClose.blue}）`);
    // 解析投影：同一世界点 (7, 2 片, 1) 全景在画内、特写出画。
    const gridPano = carveVisualHull([panorama], DIMS, { align: 'ndc' });
    const gridClose = carveVisualHull([closeup], DIMS, { align: 'ndc' });
    const pPano = sampleAt(gridPano, panorama, 7, 2, 1);
    const pClose = sampleAt(gridClose, closeup, 7, 2, 1);
    assert.equal(pPano.inFrame, true, `(7,2,1) 在全景里必须在画内（px=${pPano.px}）`);
    assert.ok(pClose.px > SIZE - 1, `(7,2,1) 在特写里必须出画（px=${pClose.px}）`);
  });

  await t.test('投影到正确像素：红件投到红色、蓝件投到蓝色', () => {
    const grid = carveVisualHull([closeup], DIMS, { align: 'ndc' });
    const red = sampleAt(grid, closeup, 2, 1.5, 1);
    assert.equal(red.inFrame, true, '红件中心必须在特写画内');
    assert.ok(red.alpha > 200, '红件中心必须是实心前景');
    assert.ok(red.r - red.b > 40, `红件中心必须投影到红色（rgb=${red.r},${red.g},${red.b}）`);

    const gridPano = carveVisualHull([panorama], DIMS, { align: 'ndc' });
    const blue = sampleAt(gridPano, panorama, 6, 1.5, 1);
    assert.equal(blue.inFrame, true, '蓝件中心必须在全景画内');
    assert.ok(blue.alpha > 200 && blue.b - blue.r > 40, `蓝件中心必须投影到蓝色（rgb=${blue.r},${blue.g},${blue.b}）`);
  });

  await t.test('偏心负坐标：与 0 坐标模型逐像素一致（网格原点随实体包围盒走）', () => {
    assert.deepEqual(negative.bbox, closeup.bbox, '整体平移后掩膜包围盒必须一致');
    const iou = maskIoU(closeup.mask, negative.mask);
    assert.ok(iou >= 0.999, `整体平移后掩膜必须一致（实测 IoU ${iou.toFixed(5)}）`);
    let diff = 0;
    for (let i = 0; i < closeup.mask.length; i++) if (closeup.mask[i] !== negative.mask[i]) diff++;
    assert.equal(diff, 0, `逐像素差必须为 0（实测 ${diff}）`);
    // 负坐标模型上，同一世界点仍应投到红色。
    const grid = carveVisualHull([negative], DIMS, { align: 'ndc' });
    const red = sampleAt(grid, negative, 2, 1.5, 1);
    assert.equal(red.inFrame, true);
    assert.ok(red.alpha > 200 && red.r - red.b > 40, `负坐标模型红件必须投到红色（rgb=${red.r},${red.g},${red.b}）`);
  });

  await t.test('合法全前景：整幅被模型占满也被接受，且颜色是有效 RGB', () => {
    const fg = foregroundCount(allFg);
    assert.equal(fg, SIZE * SIZE, '极小窗口压在砖顶面：掩膜应为全前景');
    assert.deepEqual(allFg.bbox, { minX: 0, minY: 0, maxX: SIZE - 1, maxY: SIZE - 1 });
    let colored = 0;
    for (let i = 0; i < allFg.mask.length; i++) {
      const o = i * 4;
      if (allFg.colorImg[o] | allFg.colorImg[o + 1] | allFg.colorImg[o + 2]) colored++;
    }
    assert.ok(colored > 0.5 * SIZE * SIZE, `全前景必须有有效 RGB（colored=${colored}）`);
  });

  await t.test('全背景显式失败：窗口落在两件之间的空隙', async () => {
    // 两件分开（红 x[0,4]、蓝 x[12,16]），声明跨度 16；窗口 zoom=8 只覆盖中间空隙 → 渲染全透明。
    const gapDims = { xStuds: 16, zStuds: 2, yPlates: 3 };
    const b = createBuilder({ catalog: CATALOG, meta: { name: 'phase23d-gap' } });
    b.add('3001', 4, { at: [0, 0, 0], step: 1 });
    b.add('3001', 1, { at: [12, 0, 0], step: 1 });
    const gapModel = b.model();
    const gapCam = closeupCam({ dims: gapDims, az: 0, el: 20, zoom: 8, center: [8, (gapDims.yPlates * PLATE) / 2, 1] });
    await assert.rejects(
      () => renderRoundCloseups({
        model: gapModel, catalog: CATALOG, dims: gapDims,
        shots: [{ photoId: 'p23d-gap', az: 0, el: 20, size: SIZE, cam: gapCam, zoom: 8 }],
      }),
      /全背景/,
    );
  });

  await t.test('落盘 smoke 证据（out/phase23/d/）', async () => {
    fs.mkdirSync(OUT, { recursive: true });
    let sharp = null;
    try { sharp = (await import('sharp')).default; } catch { /* sharp 是可选依赖 */ }
    const summary = {
      phase: '23-D',
      size: SIZE,
      shots: shots.map((s) => ({ photoId: s.photoId, az: s.az, el: s.el, zoom: s.zoom, cam: s.cam })),
      metrics: {
        panorama: classifyColors(panorama),
        closeup: classifyColors(closeup),
        negative: classifyColors(negative),
        negativeDiffPixels: (() => { let d = 0; for (let i = 0; i < closeup.mask.length; i++) if (closeup.mask[i] !== negative.mask[i]) d++; return d; })(),
        allForegroundCoverage: foregroundCount(allFg) / (SIZE * SIZE),
      },
    };
    fs.writeFileSync(path.join(OUT, 'smoke-summary.json'), JSON.stringify(summary, null, 2));
    if (sharp) {
      for (const [name, v] of [['panorama', panorama], ['closeup', closeup], ['negative', negative], ['all-foreground', allFg]]) {
        const png = await sharp(Buffer.from(v.colorImg.buffer, v.colorImg.byteOffset, v.colorImg.byteLength), {
          raw: { width: v.w, height: v.h, channels: 4 },
        }).png().toBuffer();
        fs.writeFileSync(path.join(OUT, `${name}.png`), png);
      }
      assert.ok(fs.existsSync(path.join(OUT, 'closeup.png')));
    }
  });
});
