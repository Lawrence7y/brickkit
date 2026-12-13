/**
 * Phase 18-C3：真实渲染的合成补拍视图（tools/retake-render.mjs）。
 *
 * 分三层验证：
 *  1. **入参与相机契约**：坏 model/catalog/dims/poses/重复 id/坏相机必须抛错，
 *     且全部在启动 Chromium 之前失败（这几条不需要浏览器，跑得快）。
 *  2. **真实渲染**（小屋合成模型，斜视）：形状、通道、前景/背景、曝光、方向、
 *     以及「`grid.projectVoxelToView(x,y,z,view)` 的投影必须匹配补拍像素」的标定验收。
 *  3. **方向与比例的像素级反证**：同一次会话里再拍一张「相机沿 u/v 各平移 0.3 格」的
 *     等价机位（395°≡35°），掩膜包围盒必须整体平移 `∓0.3×像素/格`——这同时验了
 *     手性（方向）与比例，且完全不用模型几何/真值。
 *
 * C1（`makeRetakeCamera`）尚未落地：测试注入本文件内的**临时独立相机**（与
 * `src/core/visual-hull.js` 的 `getCameraProjection` 同口径），不改动任何他人模块；
 * C1 到位后换成它的导出即可，本文件其余断言不用改。
 *
 * 临时产物只写 `out/phase18c/render/`（PNG 证据），不落其它磁盘。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderRetakeViews } from '../tools/retake-render.mjs';
import { carveVisualHull } from '../src/core/visual-hull.js';
import { mergeCatalogParts, PLATE } from '../src/core/core.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const OUT = path.join(ROOT, 'out', 'phase18c', 'render');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const COTTAGE = readJSON('examples/cottage.brick.json');
const DIMS = { xStuds: 8, zStuds: 8, yPlates: 29 };   // 小屋声明尺寸（model.meta 未声明，按示例模型实测包围盒取整）
const SIZE = 320;

function buildCatalog() {
  const curated = readJSON('catalog/parts.json').parts;
  const ext = readJSON('catalog/parts-ldraw.json').parts;
  return { parts: mergeCatalogParts(ext, curated, {}), colors: readJSON('catalog/colors.json').colors, curated, ext };
}
const CATALOG = buildCatalog();
/** 单件模型：只为相机契约/几何校验用，烘焙 1 个 .dat 约 10ms，不碰浏览器。 */
const TINY = { parts: [{ id: 'p1', part: '3005', color: 2, at: [0, 0, 0], rot: 0, step: 1 }] };
const TINY_DIMS = { xStuds: 1, zStuds: 1, yPlates: 3 };

/** 正交基向量（与 `getCameraProjection` 同一套：+z 为前、+y 为世界向上、roll=0）。 */
function basis(az, el) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  return { dir: [sa * ce, se, ca * ce], u: [ca, 0, -sa], v: [-sa * se, ce, -ca * se] };
}

/**
 * 临时独立相机（C1 未到时的替身）：`hw=hh=最大投影半宽高×1.08`，中心在声明包围盒中心。
 * `shift` 只用于本测试的反证：把相机沿 u/v 平移若干格，定宽高不变。
 */
function tempRetakeCamera({ dims, az, el, size, shift = [0, 0] }) {
  const X = dims.xStuds, Z = dims.zStuds, Y = dims.yPlates * PLATE;
  const { dir, u, v } = basis(az, el);
  const cx = X / 2, cy = Y / 2, cz = Z / 2;
  let hu = 0, hv = 0;
  for (let i = 0; i < 8; i++) {
    const dx = ((i & 1) ? X : 0) - cx;
    const dy = ((i & 2) ? Y : 0) - cy;
    const dz = ((i & 4) ? Z : 0) - cz;
    hu = Math.max(hu, Math.abs(dx * u[0] + dy * u[1] + dz * u[2]));
    hv = Math.max(hv, Math.abs(dx * v[0] + dy * v[1] + dz * v[2]));
  }
  const H = Math.max(hu, hv, 1) * 1.08;
  return {
    cx: cx + u[0] * shift[0] + v[0] * shift[1],
    cy: cy + u[1] * shift[0] + v[1] * shift[1],
    cz: cz + u[2] * shift[0] + v[2] * shift[1],
    dir, u_axis: u, v_axis: v, hw: H, hh: H,
  };
}

/** 三视图项应有的键（多一个都算「附带模型/标签/GT」的风险）。 */
const VIEW_KEYS = ['alignMode', 'az', 'bbox', 'cam', 'colorImg', 'el', 'h', 'mask', 'method', 'photoId', 'roll', 'uniform', 'w'];
const CAM_NUMERIC_KEYS = ['cx', 'cy', 'cz', 'hw', 'hh', 'minXc', 'maxXc', 'minYc', 'maxYc'];

/** 整体刚性平移（只改 at，不改 rot/pose/颜色）：用来验证「模型原点不必是 (0,0,0)」。 */
function translateModel(model, [dx, dy, dz]) {
  return { ...model, parts: model.parts.map((p) => ({ ...p, at: [p.at[0] + dx, p.at[1] + dy, p.at[2] + dz] })) };
}

/** 两掩膜的 IoU（0..1）。 */
function maskIoU(a, b) {
  let inter = 0, uni = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x && y) inter++;
    if (x || y) uni++;
  }
  return uni ? inter / uni : 1;
}

function probeChromium() {
  const cands = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  if (!cands.some((p) => { try { return fs.existsSync(p); } catch { return false; } })) {
    return import('playwright').then(({ chromium }) => {
      try {
        const p = chromium.executablePath();
        return Boolean(p) && fs.existsSync(p);
      } catch { return false; }
    }).catch(() => false);
  }
  return Promise.resolve(true);
}

// ------------------------------------------------------------------ 1. 入参
test('renderRetakeViews 拒绝无效入参（不启动渲染）', async (t) => {
  const ok = {
    model: TINY, catalog: CATALOG, dims: TINY_DIMS, poses: [{ photoId: 'a', az: 35, el: 25 }], size: 64, makeRetakeCamera: tempRetakeCamera,
  };
  const rejects = (patch, re) => assert.rejects(() => renderRetakeViews({ ...ok, ...patch }), re);

  await t.test('缺 model / 空 parts', async () => {
    await rejects({ model: undefined }, /model\.parts/);
    await rejects({ model: { parts: [] } }, /model\.parts/);
  });
  await t.test('缺 catalog', async () => {
    await rejects({ catalog: undefined }, /catalog/);
    await rejects({ catalog: { colors: {} } }, /catalog/);
  });
  await t.test('makeRetakeCamera 非函数', () => rejects({ makeRetakeCamera: null }, /makeRetakeCamera/));
  await t.test('dims 非法', async () => {
    await rejects({ dims: undefined }, /dims/);
    await rejects({ dims: { xStuds: 0, zStuds: 8, yPlates: 29 } }, /dims\.xStuds/);
    await rejects({ dims: { xStuds: 8, zStuds: 8.5, yPlates: 29 } }, /dims\.zStuds/);
    await rejects({ dims: { xStuds: 8, zStuds: 8, yPlates: -1 } }, /dims\.yPlates/);
  });
  await t.test('size 非法', async () => {
    await rejects({ size: 12.5 }, /size/);
    await rejects({ size: 0 }, /size/);
    await rejects({ size: 9000 }, /size/);
  });
  await t.test('poses 非法', async () => {
    await rejects({ poses: 'nope' }, /poses 必须是数组/);
    await rejects({ poses: [null] }, /poses\[0\]/);
    await rejects({ poses: [{ photoId: '  ', az: 0, el: 0 }] }, /photoId/);
    await rejects({ poses: [{ photoId: 'a', az: Number.NaN, el: 0 }] }, /az/);
    await rejects({ poses: [{ photoId: 'a', az: 0, el: 91 }] }, /el/);
    await rejects({ poses: [{ photoId: 'a', az: 0, el: -90.5 }] }, /el/);
    await rejects({ poses: Array.from({ length: 65 }, (_, i) => ({ photoId: `p${i}`, az: 0, el: 10 })) }, /poses 过多/);
  });
  await t.test('重复 photoId', () => rejects({
    poses: [{ photoId: 'dup', az: 0, el: 10 }, { photoId: 'dup', az: 90, el: 10 }],
  }, /重复/));
  await t.test('空 poses 直接返回空数组', async () => {
    assert.deepEqual(await renderRetakeViews({ ...ok, poses: [] }), []);
  });
  await t.test('catalog 缺少模型用到的零件', () => rejects({
    model: { parts: [{ id: 'p1', part: 'not-in-catalog', color: 2, at: [0, 0, 0] }] },
  }, /缺少模型用到的零件定义/));
  await t.test('零件没有真实 LDraw 几何时拒绝（不许用包围盒冒充）', () => rejects({
    model: { parts: [{ id: 'p1', part: 'fake-part', color: 2, at: [0, 0, 0] }] },
    catalog: { ...CATALOG, parts: { ...CATALOG.parts, 'fake-part': { size: [1, 1], h: 3 } } },
  }, /缺少真实 LDraw 几何/));
});

test('renderRetakeViews 校验注入相机（C1 契约）', async (t) => {
  const base = {
    model: TINY, catalog: CATALOG, dims: TINY_DIMS, poses: [{ photoId: 'a', az: 35, el: 25 }], size: 64, makeRetakeCamera: tempRetakeCamera,
  };
  const withCam = (patch) => assert.rejects(
    () => renderRetakeViews({ ...base, makeRetakeCamera: () => ({ ...tempRetakeCamera({ dims: TINY_DIMS, az: 35, el: 25 }), ...patch }) }),
  );

  await t.test('非对象', () => assert.rejects(() => renderRetakeViews({ ...base, makeRetakeCamera: () => null }), /必须返回对象/));
  await t.test('roll 非 0', () => withCam({ roll: 90 }));
  await t.test('hw/hh 非正', async () => {
    await withCam({ hw: 0 });
    await withCam({ hh: -1 });
  });
  await t.test('非有限数', async () => {
    await withCam({ cx: Number.NaN });
    await withCam({ hw: Infinity });
  });
  await t.test('dir 与机位不一致（别的机位/反向）', async () => {
    const other = tempRetakeCamera({ dims: TINY_DIMS, az: 80, el: 25 });
    await withCam({ dir: other.dir });
    await withCam({ dir: tempRetakeCamera({ dims: TINY_DIMS, az: 35, el: -25 }).dir });
  });
  await t.test('基向量被滚转（u/v 与机位不一致）', async () => {
    // roll=90 的等价基向量：u→v, v→−u（正好是「相机没按 roll=0 拍」的样子）
    const cam = tempRetakeCamera({ dims: TINY_DIMS, az: 35, el: 25 });
    await withCam({ u_axis: cam.v_axis, v_axis: cam.u_axis.map((v) => -v) });
  });
});

// ------------------------------------------------------------------ 2/3. 真实渲染
test('真实渲染补拍：小屋斜视的前景/背景、曝光、方向与标定', async (t) => {
  const ready = await probeChromium();
  const viewerOk = fs.existsSync(path.join(ROOT, 'dist', 'viewer.html'));
  const mirrorOk = fs.existsSync(path.join(ROOT, 'catalog', 'ldraw'));
  if (!ready || !viewerOk || !mirrorOk) {
    t.skip(`没有可用的离线渲染环境（chromium=${ready} viewer=${viewerOk} ldraw=${mirrorOk}）`);
    return;
  }

  // 机位 3 是机位 1 的等价角度（395°≡35°）并把相机沿 u/v 各推 0.3 格：同一次会话里多拍一张，
  // 用来做「方向 + 比例」的像素级反证。
  const SHIFT = 0.3;
  const poses = [
    { photoId: 'rz-oblique', az: 35, el: 25 },
    { photoId: 'rz-level', az: 0, el: 8 },
    { photoId: 'rz-oblique-shifted', az: 395, el: 25 },
  ];
  const viewCam = ({ dims, az, el, size }) => tempRetakeCamera({
    dims, az, el, size, shift: az === 395 ? [SHIFT, SHIFT] : [0, 0],
  });

  const views = await renderRetakeViews({ model: COTTAGE, catalog: CATALOG, dims: DIMS, poses, size: SIZE, makeRetakeCamera: viewCam });
  assert.equal(views.length, poses.length, '视图数必须等于机位数');
  assert.deepEqual(views.map((v) => v.photoId), poses.map((p) => p.photoId), '必须按 poses 同序');

  const [v0, v1, v2] = views;

  await t.test('形状与载荷：只带兼容 colorViews 的投影字段', () => {
    for (const [i, v] of views.entries()) {
      assert.deepEqual(Object.keys(v).sort(), VIEW_KEYS, `views[${i}] 的字段集必须固定`);
      assert.equal(v.photoId, poses[i].photoId);
      assert.equal(v.az, poses[i].az);
      assert.equal(v.el, poses[i].el);
      assert.equal(v.roll, 0);
      assert.equal(v.w, SIZE);
      assert.equal(v.h, SIZE);
      assert.equal(v.alignMode, 'ndc');
      assert.equal(v.uniform, null);
      assert.equal(typeof v.method, 'string');
      assert.match(v.method, /retake-render/);
      assert.match(v.method, /playwright/);
      assert.match(v.method, /ldraw/);

      assert.ok(v.mask instanceof Uint8Array, 'mask 必须是 Uint8Array');
      assert.equal(v.mask.length, SIZE * SIZE, 'mask 必须是 1 通道且铺满整幅');
      assert.ok(v.colorImg instanceof Uint8Array, 'colorImg 必须是 typed array');
      assert.equal(v.colorImg.length, SIZE * SIZE * 4, 'colorImg 必须是 RGBA');

      for (const k of CAM_NUMERIC_KEYS) assert.ok(Number.isFinite(v.cam[k]), `cam.${k} 必须是有限数`);
      for (const k of ['dir', 'u_axis', 'v_axis']) {
        assert.equal(v.cam[k].length, 3);
        assert.ok(v.cam[k].every((x) => Number.isFinite(x)), `cam.${k} 必须是 3 个有限数`);
      }
      assert.ok(v.cam.hw > 0 && v.cam.hh > 0);
      // 声明包围盒的投影范围必须落在相机画幅内（hw/hh 与 dims 一致的最低证据）
      for (const k of ['minXc', 'maxXc']) assert.ok(Math.abs(v.cam[k]) <= v.cam.hw + 1e-6, `cam.${k} 超出 hw`);
      for (const k of ['minYc', 'maxYc']) assert.ok(Math.abs(v.cam[k]) <= v.cam.hh + 1e-6, `cam.${k} 超出 hh`);

      assert.deepEqual(Object.keys(v.bbox).sort(), ['maxX', 'maxY', 'minX', 'minY']);
      for (const b of Object.values(v.bbox)) assert.ok(Number.isInteger(b));
      // 不许出现模型/零件 id/分割标签/GT 的痕迹
      const scalarText = JSON.stringify([v.photoId, v.method, v.alignMode, v.cam]);
      for (const p of COTTAGE.parts.slice(0, 10)) assert.ok(!scalarText.includes(`"${p.id}"`), '视图里不许带零件 id');
    }
  });

  await t.test('掩膜：前景有效、背景留白、无贴边截断', () => {
    for (const v of views) {
      assert.equal(v.mask.length, v.w * v.h);
      let fg = 0, alphaMismatch = 0;
      for (let i = 0; i < v.mask.length; i++) {
        const m = v.mask[i];
        assert.ok(m === 0 || m === 1, 'mask 必须是 0/1 单通道');
        if (m) fg++;
        if ((v.colorImg[i * 4 + 3] > 8 ? 1 : 0) !== m) alphaMismatch++;
      }
      assert.equal(alphaMismatch, 0, 'mask 必须与 colorImg 的 alpha 一致');
      const ratio = fg / (v.w * v.h);
      assert.ok(ratio > 0.1 && ratio < 0.9, `前景占比必须合理（实测 ${ratio.toFixed(3)}）`);
      // 四边必须是背景：相机按 8% 余量取景，模型不许被画幅切掉
      for (let x = 0; x < v.w; x++) {
        assert.equal(v.mask[x], 0, '顶边必须是背景');
        assert.equal(v.mask[(v.h - 1) * v.w + x], 0, '底边必须是背景');
      }
      for (let y = 0; y < v.h; y++) {
        assert.equal(v.mask[y * v.w], 0, '左边必须是背景');
        assert.equal(v.mask[y * v.w + v.w - 1], 0, '右边必须是背景');
      }
    }
  });

  await t.test('曝光：前景有真实着色层次，不是纯色/全黑/全白', () => {
    for (const v of views) {
      let fg = 0, sum = 0, sum2 = 0;
      const distinct = new Set();
      for (let i = 0; i < v.mask.length; i++) {
        if (!v.mask[i]) continue;
        const o = i * 4;
        const L = 0.2126 * v.colorImg[o] + 0.7152 * v.colorImg[o + 1] + 0.0722 * v.colorImg[o + 2];
        fg++; sum += L; sum2 += L * L;
        distinct.add(Math.round(L));
      }
      const mean = sum / fg;
      const sd = Math.sqrt(Math.max(0, sum2 / fg - mean * mean));
      assert.ok(mean > 20 && mean < 235, `${v.photoId} 前景平均亮度必须落在正常曝光区间（实测 ${mean.toFixed(1)}）`);
      assert.ok(sd > 10, `${v.photoId} 前景亮度标准差过小（实测 ${sd.toFixed(1)}）：像是平涂不是渲染`);
      assert.ok(distinct.size > 20, `${v.photoId} 前景亮度层次过少（实测 ${distinct.size} 档）`);
    }
  });

  await t.test('方向与中心：世界向上 → 屏幕向上；相机中心 → 画幅中心', () => {
    // 借一个真实的网格对象拿到仓库原版 `projectVoxelToView` 闭包
    const grid = carveVisualHull([v0], DIMS, { align: 'ndc' });
    assert.equal(typeof grid.projectVoxelToView, 'function');
    const cx = (SIZE - 1) / 2;
    for (const v of views) {
      const [px, py] = grid.projectVoxelToView(v.cam.cx, v.cam.cy, v.cam.cz, v);
      assert.ok(Math.abs(px - cx) <= 1, `相机中心必须投到画幅中心 x（实测 ${px}）`);
      assert.ok(Math.abs(py - cx) <= 1, `相机中心必须投到画幅中心 y（实测 ${py}）`);
      // 世界 +y 必须投到更小的屏幕 y（+y 向上）
      const [, upY] = grid.projectVoxelToView(v.cam.cx, v.cam.cy + PLATE * 2, v.cam.cz, v);
      assert.ok(upY < py, '世界向上必须映射到屏幕向上（v 轴方向错）');
      // 相机 u 轴正向必须投到更大的屏幕 x
      const [rightX] = grid.projectVoxelToView(
        v.cam.cx + v.cam.u_axis[0], v.cam.cy + v.cam.u_axis[1], v.cam.cz + v.cam.u_axis[2], v,
      );
      assert.ok(rightX > px, '相机 u 轴正向必须映射到屏幕向右（u 轴方向错）');
    }
  });

  await t.test('标定：声明包围盒的投影把补拍掩膜罩住，且余量与相机一致', () => {
    const grid = carveVisualHull([v0], DIMS, { align: 'ndc' });
    const Y = DIMS.yPlates * PLATE;
    for (const v of views) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < 8; i++) {
        const [px, py] = grid.projectVoxelToView(
          (i & 1) ? DIMS.xStuds : 0, (i & 2) ? Y : 0, (i & 4) ? DIMS.zStuds : 0, v,
        );
        minX = Math.min(minX, px); maxX = Math.max(maxX, px);
        minY = Math.min(minY, py); maxY = Math.max(maxY, py);
      }
      // 掩膜必须落在「声明包围盒的投影」里（容差 2px：round + alpha>8 的抗锯齿外扩）
      assert.ok(v.bbox.minX >= minX - 2, `${v.photoId} 掩膜左侧越出声明包围盒投影（${v.bbox.minX} < ${minX}）`);
      assert.ok(v.bbox.maxX <= maxX + 2, `${v.photoId} 掩膜右侧越出声明包围盒投影（${v.bbox.maxX} > ${maxX}）`);
      assert.ok(v.bbox.minY >= minY - 2, `${v.photoId} 掩膜顶侧越出声明包围盒投影（${v.bbox.minY} < ${minY}）`);
      assert.ok(v.bbox.maxY <= maxY + 2, `${v.photoId} 掩膜底侧越出声明包围盒投影（${v.bbox.maxY} > ${maxY}）`);
      // 至少一个方向要贴得足够紧（≤ 8% 余量 + 2px），否则说明投影比例错了
      const padX = 0.09 * (maxX - minX) + 2;
      const padY = 0.09 * (maxY - minY) + 2;
      const slack = Math.min(v.bbox.minX - minX, maxX - v.bbox.maxX, v.bbox.minY - minY, maxY - v.bbox.maxY);
      assert.ok(slack <= Math.max(padX, padY), `${v.photoId} 掩膜与声明包围盒投影的余量异常（${slack.toFixed(1)}px）`);
      t.diagnostic(`${v.photoId}: 掩膜 x[${v.bbox.minX},${v.bbox.maxX}] y[${v.bbox.minY},${v.bbox.maxY}] vs 投影 x[${minX},${maxX}] y[${minY},${maxY}]`);
    }
  });

  await t.test('像素级反证：相机沿 u/v 各平移 0.3 格 → 掩膜整体反向平移', () => {
    const scale = (SIZE - 1) / (2 * v0.cam.hw);   // 像素/世界单位
    const dx = v2.bbox.minX - v0.bbox.minX;
    const dy = v2.bbox.maxY - v0.bbox.maxY;
    const expectX = -SHIFT * scale;
    const expectY = SHIFT * scale;
    assert.ok(Math.abs(dx - expectX) <= 1.5, `u 轴方向/比例不符：实测 Δx=${dx}，期望 ${expectX.toFixed(2)}`);
    assert.ok(Math.abs(dy - expectY) <= 1.5, `v 轴方向/比例不符：实测 Δy=${dy}，期望 ${expectY.toFixed(2)}`);
    t.diagnostic(`平移 ${SHIFT} 格 → Δx=${dx}px（期望 ${expectX.toFixed(2)}）、Δy=${dy}px（期望 ${expectY.toFixed(2)}），比例 ${scale.toFixed(3)} px/格`);
  });

  await t.test('整体刚性平移不变性：模型原点不必是 (0,0,0)，y 以 plate 计', async () => {
    // 把整个小屋平移 (-6, +2, -4)：minX/minZ 变负、minY 变成 2 片。声明网格不变（dims 仍 8×8×29），
    // 网格原点必须跟着模型实体包围盒的最小角走，所以同一机位的像素必须**完全不变**。
    // 抓的是「假定模型 minX=minY=minZ=0」那一类错误（机甲实测 min=(-5,0,-2)，旧写法整体偏 5 格）。
    const moved = translateModel(COTTAGE, [-6, 2, -4]);
    const [mv] = await renderRetakeViews({ model: moved, catalog: CATALOG, dims: DIMS, poses: [{ photoId: 'rz-moved', az: 35, el: 25 }], size: SIZE, makeRetakeCamera: tempRetakeCamera });
    assert.deepEqual(mv.bbox, v0.bbox, '整体平移后掩膜包围盒必须一致');
    const iou = maskIoU(v0.mask, mv.mask);
    assert.ok(iou >= 0.999, `整体平移后掩膜必须一致（实测 IoU ${iou.toFixed(5)}）`);
    let diff = 0;
    for (let i = 0; i < v0.mask.length; i++) if (v0.mask[i] !== mv.mask[i]) diff++;
    t.diagnostic(`平移 (-6,+2,-4)：IoU=${iou.toFixed(5)}，逐像素差 ${diff}（0 = 完全一致）`);
  });

  await t.test('落盘证据（out/phase18c/render/）', async () => {
    fs.mkdirSync(OUT, { recursive: true });
    let sharp = null;
    try { sharp = (await import('sharp')).default; } catch { /* sharp 是可选依赖 */ }
    if (!sharp) return;
    for (const v of views) {
      const png = await sharp(Buffer.from(v.colorImg.buffer, v.colorImg.byteOffset, v.colorImg.byteLength), {
        raw: { width: v.w, height: v.h, channels: 4 },
      }).png().toBuffer();
      fs.writeFileSync(path.join(OUT, `retake-${v.photoId}.png`), png);
    }
    assert.ok(fs.existsSync(path.join(OUT, 'retake-rz-oblique.png')));
  });
});

// ------------------------------------------------------------------ 4. 与 C1 相机联调
test('与 C1 相机（tools/retake-visibility.mjs 的 makeRetakeCamera）一致且可渲染', async (t) => {
  let c1 = null;
  try {
    const mod = await import('../tools/retake-visibility.mjs');
    if (typeof mod.makeRetakeCamera === 'function') c1 = mod.makeRetakeCamera;
  } catch { /* C1 未落地：本用例跳过，上面的临时相机用例已经覆盖同一口径 */ }
  if (!c1) {
    t.skip('C1（tools/retake-visibility.mjs 的 makeRetakeCamera）尚未就位');
    return;
  }
  const ready = await probeChromium();
  if (!ready || !fs.existsSync(path.join(ROOT, 'dist', 'viewer.html')) || !fs.existsSync(path.join(ROOT, 'catalog', 'ldraw'))) {
    t.skip('没有可用的离线渲染环境');
    return;
  }

  // 先纯数值对拍：同一组 (dims,az,el) 下两台相机必须逐值相同（否则「同一个机位」有两个解释）。
  for (const [az, el] of [[0, 15], [45, 30], [135, 45], [345, 30]]) {
    const a = c1({ dims: DIMS, az, el, size: SIZE });
    const b = tempRetakeCamera({ dims: DIMS, az, el, size: SIZE });
    for (const k of ['cx', 'cy', 'cz', 'hw', 'hh']) assert.ok(Math.abs(a[k] - b[k]) <= 1e-9, `C1 与临时相机 ${k} 不一致（az=${az},el=${el}）`);
    for (const k of ['dir', 'u_axis', 'v_axis']) {
      assert.equal(a[k].length, 3);
      for (let i = 0; i < 3; i++) assert.ok(Math.abs(a[k][i] - b[k][i]) <= 1e-9, `C1 与临时相机 ${k}[${i}] 不一致（az=${az},el=${el}）`);
    }
  }

  // 再用 C1 相机真拍一张：形状 + 掩膜落在声明包围盒投影内 + 边界留白。
  const poses = [{ photoId: 'rz-c1', az: 45, el: 30 }];
  const [v] = await renderRetakeViews({ model: COTTAGE, catalog: CATALOG, dims: DIMS, poses, size: SIZE, makeRetakeCamera: c1 });
  assert.equal(v.photoId, 'rz-c1');
  assert.equal(v.alignMode, 'ndc');
  assert.equal(v.mask.length, SIZE * SIZE);
  let fg = 0;
  for (let i = 0; i < v.mask.length; i++) fg += v.mask[i];
  assert.ok(fg > 0 && fg < v.mask.length);
  for (let x = 0; x < SIZE; x++) assert.equal(v.mask[x], 0, '顶边必须是背景');
  for (let y = 0; y < SIZE; y++) assert.equal(v.mask[y * SIZE], 0, '左边必须是背景');

  const grid = carveVisualHull([v], DIMS, { align: 'ndc' });
  const Y = DIMS.yPlates * PLATE;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < 8; i++) {
    const [px, py] = grid.projectVoxelToView((i & 1) ? DIMS.xStuds : 0, (i & 2) ? Y : 0, (i & 4) ? DIMS.zStuds : 0, v);
    minX = Math.min(minX, px); maxX = Math.max(maxX, px);
    minY = Math.min(minY, py); maxY = Math.max(maxY, py);
  }
  assert.ok(v.bbox.minX >= minX - 2 && v.bbox.maxX <= maxX + 2, '掩膜横向落在声明包围盒投影内');
  assert.ok(v.bbox.minY >= minY - 2 && v.bbox.maxY <= maxY + 2, '掩膜纵向落在声明包围盒投影内');
  t.diagnostic(`C1 相机 az45/el30：掩膜 x[${v.bbox.minX},${v.bbox.maxX}] y[${v.bbox.minY},${v.bbox.maxY}]，投影 x[${minX},${maxX}] y[${minY},${maxY}]`);
});

// ------------------------------------------------------------------ 5. 负坐标参考模型不裁切
test('真实渲染：机甲（实体包围盒为负 X/Z）az315/el15 不裁切', async (t) => {
  const ready = await probeChromium();
  if (!ready || !fs.existsSync(path.join(ROOT, 'dist', 'viewer.html')) || !fs.existsSync(path.join(ROOT, 'catalog', 'ldraw'))) {
    t.skip('没有可用的离线渲染环境');
    return;
  }

  // examples/mecha.brick.json 的实体包围盒是 partBoxes 的 X[-5,7] Y[0,29]片 Z[-2,4]，
  // 而声明网格是 X[0,12] Z[0,6]：模型原点不在网格原点。以前把网格原点当成模型原点，
  // 整机因此偏 5 格，左侧被画幅切掉（实测旧写法 320px 有 162 个贴边前景像素）。
  const MECHA = readJSON('examples/mecha.brick.json');
  const MECHA_DIMS = { xStuds: 12, zStuds: 6, yPlates: 29 };
  const [v] = await renderRetakeViews({
    model: MECHA, catalog: CATALOG, dims: MECHA_DIMS, poses: [{ photoId: 'rz-mecha-315-15', az: 315, el: 15 }], size: SIZE, makeRetakeCamera: tempRetakeCamera,
  });
  assert.equal(v.photoId, 'rz-mecha-315-15');
  assert.equal(v.mask.length, SIZE * SIZE);

  // ① 不裁切：四条边必须全是背景
  let border = 0;
  for (let x = 0; x < SIZE; x++) border += v.mask[x] + v.mask[(SIZE - 1) * SIZE + x];
  for (let y = 0; y < SIZE; y++) border += v.mask[y * SIZE] + v.mask[y * SIZE + SIZE - 1];
  assert.equal(border, 0, '模型必须完整落在画幅内（贴边 = 被裁掉）');
  assert.ok(v.bbox.minX > 2 && v.bbox.maxX < SIZE - 3, '横向必须留白');
  assert.ok(v.bbox.minY > 2 && v.bbox.maxY < SIZE - 3, '纵向必须留白');

  // ② 前景有效
  let fg = 0;
  for (let i = 0; i < v.mask.length; i++) fg += v.mask[i];
  const ratio = fg / (SIZE * SIZE);
  assert.ok(ratio > 0.1 && ratio < 0.8, `前景占比必须合理（实测 ${ratio.toFixed(3)}）`);

  // ③ 标定适用性：掩膜落在声明包围盒的投影里（容差半格：真实几何会凸出名义格），
  //    且掩膜包围盒中心与投影中心相差不超过半格 —— 这两条同时错才会漏掉「整体偏移」。
  const grid = carveVisualHull([v], MECHA_DIMS, { align: 'ndc' });
  const Y = MECHA_DIMS.yPlates * PLATE;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < 8; i++) {
    const [px, py] = grid.projectVoxelToView(
      (i & 1) ? MECHA_DIMS.xStuds : 0, (i & 2) ? Y : 0, (i & 4) ? MECHA_DIMS.zStuds : 0, v,
    );
    minX = Math.min(minX, px); maxX = Math.max(maxX, px);
    minY = Math.min(minY, py); maxY = Math.max(maxY, py);
  }
  const scale = (SIZE - 1) / (2 * v.cam.hw);   // 像素/格
  const halfStud = 0.5 * scale;
  assert.ok(v.bbox.minX >= minX - halfStud, `掩膜左侧越出声明包围盒投影（${v.bbox.minX} < ${minX.toFixed(1)}）`);
  assert.ok(v.bbox.maxX <= maxX + halfStud, `掩膜右侧越出声明包围盒投影（${v.bbox.maxX} > ${maxX.toFixed(1)}）`);
  assert.ok(v.bbox.minY >= minY - halfStud, `掩膜顶侧越出声明包围盒投影（${v.bbox.minY} < ${minY.toFixed(1)}）`);
  assert.ok(v.bbox.maxY <= maxY + halfStud, `掩膜底侧越出声明包围盒投影（${v.bbox.maxY} > ${maxY.toFixed(1)}）`);
  const dcx = ((v.bbox.minX + v.bbox.maxX) / 2 - (minX + maxX) / 2) / scale;
  const dcy = ((v.bbox.minY + v.bbox.maxY) / 2 - (minY + maxY) / 2) / scale;
  assert.ok(Math.abs(dcx) <= 0.5, `掩膜中心横向偏 ${dcx.toFixed(2)} 格（上限 0.5）`);
  assert.ok(Math.abs(dcy) <= 0.5, `掩膜中心纵向偏 ${dcy.toFixed(2)} 格（上限 0.5）`);
  t.diagnostic(`机甲 az315/el15：掩膜 x[${v.bbox.minX},${v.bbox.maxX}] y[${v.bbox.minY},${v.bbox.maxY}]，投影 x[${minX},${maxX}] y[${minY},${maxY}]，中心偏 (${dcx.toFixed(2)}, ${dcy.toFixed(2)}) 格，贴边 ${border}px，前景 ${ratio.toFixed(3)}`);

  // ④ 落盘证据
  fs.mkdirSync(OUT, { recursive: true });
  let sharp = null;
  try { sharp = (await import('sharp')).default; } catch { /* sharp 是可选依赖 */ }
  if (sharp) {
    const png = await sharp(Buffer.from(v.colorImg.buffer, v.colorImg.byteOffset, v.colorImg.byteLength), {
      raw: { width: v.w, height: v.h, channels: 4 },
    }).png().toBuffer();
    fs.writeFileSync(path.join(OUT, 'retake-rz-mecha-315-15.png'), png);
  }
});
