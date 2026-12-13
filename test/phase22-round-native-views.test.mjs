/**
 * Phase 22-B 测试：`tools/round-native-views.mjs`（观测像素 → 真实原图像素，同一台相机）。
 *
 * ── 夹具是什么（也说明它**不是**什么）──────────────────────────────────────────
 *  · **真实文件**：所有被测输入都是磁盘上真实的 PNG/JPEG，像素由本测试逐像素画出来再交给
 *    `sharp` 编码；掩膜、颜色、清洗、锚框全部走**生产同一批函数**（`extractMaskWithRescue` /
 *    `rotatePrepared` / `filterMainForegroundMask` / `cleanMaskForHull` / `resolveAnchorBBox` /
 *    `carveVisualHull`）。没有任何一处自己另写一套掩膜或投影。
 *  · **真实照片集**：复用路径直接用 `bench/fixtures/cottage-photos` 与
 *    `examples/lantern-photos-gt` 两张真实原图（1024×768 / 768×1024 的真实 JPEG），
 *    尺寸断言来自文件本身而不是清单声明。
 *  · **真实标定**：`colorViews` 由 `carveVisualHull(..., {align:'auto'})` 生成，
 *    `projectVoxelToView` 就是生产那一个闭包；被测模块不许另算一套投影，测试也不许。
 *  · **不是**：`diagnoseSample` 的全链路（那要跑 3.5~9 s/样本，不进单测）。
 *    对真实 `diagnoseSample` 产出的网格另做过一次人工交叉核对（cottage/mecha/lantern），
 *    结论记在交付报告里；本文件只用「同一批函数 + 真实文件」证明模块自身口径。
 *
 * ── 覆盖的场景 ────────────────────────────────────────────────────────────────
 * 正例：320×320 观测原样复用（引用相等、`changed:false`）／真实 1024×768 原图升到 768×1024
 *      （读数来自文件、色图逐字节等于直接解码）／同名照片 2 倍 native 的 bbox 与 bbox-uniform
 *      投影换算／`ndc` 分支／横竖变换（roll 90 的宽高互换 + 掩膜与色图同步旋转）／
 *      非 90° 倍数残差 roll（`camRoll`）沿用。
 * 反例：清单缺 photoId／重复 id／文件缺失／路径越界／文件不可解码／EXIF 要求换轴／
 *      掩膜口径对不上（观测掩膜被替换）／机位字段缺失或非法／`grid` 缺 `colorViews`。
 * 边界：原图比观测**小**（不许上采样，落到真实像素且 `native < original`）／无注册机位（空 `colorViews`）／
 *      清单里有非注册机位（绝不去读它的文件）。
 * 不变量：`native ≤ sourceSize`、`changed ⇔ original ≠ native`、原网格逐字段不可变、
 *      派生网格同原型同闭包（`instanceof` / `projectVoxelToView` 同一引用）、
 *      同一体素的连续像素位置在换算后不变（中心与偏移都按像素中心换算）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PLATE } from '../src/core/core.js';
import { rotatePrepared } from '../src/core/diff.js';
import { VoxelGrid, carveVisualHull, cleanMaskForHull, resolveAnchorBBox } from '../src/core/visual-hull.js';
import { filterMainForegroundMask } from '../src/core/convert/layer-profile.js';
import { elevationFor } from '../src/core/convert/photo-aspects.js';
import { extractMaskWithRescue } from '../src/core/convert/photo-io.js';
import {
  NATIVE_VIEW_CODES, OBSERVATION_HEIGHT, loadNativeRoundViews, observationMaskOptions,
} from '../tools/round-native-views.mjs';

const sharp = (await import('sharp')).default;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'phase22b-native-'));
test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const WHITE = [255, 255, 255];
const INK = [32, 64, 150];

// ── 夹具：真实文件 + 生产同一批函数 ───────────────────────────────────────────

let dirSeq = 0;
function newDir() {
  const dir = path.join(TMP, `photos-${++dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 逐像素画一张 PNG：白底 + 一个实心矩形（可带若干「只有 native 才看得见」的细节行）。 */
async function paintPng(dir, file, W, H, rect, { rgb = INK, stripes = null } = {}) {
  const buf = Buffer.alloc(W * H * 3, WHITE[0]);
  const [x0, y0, x1, y1] = rect;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * W + x) * 3;
      buf[i] = rgb[0]; buf[i + 1] = rgb[1]; buf[i + 2] = rgb[2];
    }
  }
  if (stripes) {
    // 细到只在 native 才成形的结构（用来证明读的是原图，而不是把低分辨率掩膜放大）。
    for (const [sx, sy0, sy1, w] of stripes) {
      for (let y = sy0; y <= sy1; y++) {
        for (let x = sx; x < sx + w; x++) {
          const i = (y * W + x) * 3;
          buf[i] = WHITE[0]; buf[i + 1] = WHITE[1]; buf[i + 2] = WHITE[2];
        }
      }
    }
  }
  await sharp(buf, { raw: { width: W, height: H, channels: 3 } }).png().toFile(path.join(dir, file));
  return file;
}

/** 逐像素画一张 JPEG 并写入 EXIF orientation（sharp 的 `withMetadata` 会真的写进 APP1）。 */
async function paintJpeg(dir, file, W, H, rect, orientation) {
  const buf = Buffer.alloc(W * H * 3, WHITE[0]);
  const [x0, y0, x1, y1] = rect;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * W + x) * 3;
      buf[i] = INK[0]; buf[i + 1] = INK[1]; buf[i + 2] = INK[2];
    }
  }
  await sharp(buf, { raw: { width: W, height: H, channels: 3 } })
    .jpeg({ quality: 100 }).withMetadata({ orientation }).toFile(path.join(dir, file));
  return file;
}

/**
 * **生产同源**的观测视图构造：逐行对齐 `photo-convert.js` 第 66–80 行（掩膜 + `rot90` + 主分量过滤）
 * 与 `vh-diagnose.js` 第 600–625 行（`cleanMaskForHull` + `resolveAnchorBBox` + 丢弃 roll 的 90° 倍数
 * 后的残差 `camRoll`）。只有这样才能让「重建的 320 掩膜 === colorViews[i].mask」这条自检成立。
 */
async function makeObsView(dir, file, {
  az = 0, el = 0, roll = 0, photoId, subject = null, whiteRescue = false, symmetricRescue = null,
} = {}) {
  const buf = fs.readFileSync(path.join(dir, file));
  const rot90 = roll ? ((Math.round(roll / 90) * 90) % 360 + 360) % 360 : 0;
  const masked = await extractMaskWithRescue(buf, {
    subject,
    foregroundMask: null,
    dir,
    height: OBSERVATION_HEIGHT,
    elevation: el,
    whiteRescue,
    symmetricRescue: symmetricRescue ?? whiteRescue,
    autoRescue: whiteRescue === false,
    lowContrastRescue: false,
  });
  assert.equal(masked.ok, true, `夹具：${photoId} 的观测掩膜必须抽得出来（${masked.code}）`);
  assert.equal(Boolean(masked.info.degraded), false, `夹具：${photoId} 的观测掩膜不该是降级掩膜`);
  const rotated = rot90 ? rotatePrepared(masked.info, rot90) : masked.info;
  const filtered = filterMainForegroundMask(rotated.mask, rotated.w, rotated.h);
  const filteredInfo = filtered === rotated.mask ? rotated : { ...rotated, mask: filtered };
  const cleaned = cleanMaskForHull(filteredInfo.mask, filteredInfo.w, filteredInfo.h);
  const anchor = resolveAnchorBBox(cleaned.mask, filteredInfo.w, filteredInfo.h);
  return {
    az,
    el,
    // `camRoll = -(adoptedRoll - rot90)`：整数倍 roll 时残差为 0，非整数倍时保留残差。
    roll: rot90 - roll,
    mask: cleaned.mask,
    w: filteredInfo.w,
    h: filteredInfo.h,
    colorImg: filteredInfo.rgba,
    bbox: anchor && { minX: anchor.minX, maxX: anchor.maxX, minY: anchor.minY, maxY: anchor.maxY },
    photoId,
  };
}

/** 只替换 `colorViews` / 保留同一个 `projectVoxelToView` 的网格副本（测试自己用，不复用被测实现）。 */
function gridLike(grid, views) {
  const g = Object.create(Object.getPrototypeOf(grid));
  for (const key of Object.getOwnPropertyNames(grid)) {
    if (key === 'colorViews' || key === 'projectVoxelToView') continue;
    Object.defineProperty(g, key, Object.getOwnPropertyDescriptor(grid, key));
  }
  Object.defineProperty(g, 'colorViews', { value: views, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(g, 'projectVoxelToView', {
    value: grid.projectVoxelToView, writable: true, configurable: true, enumerable: false,
  });
  return g;
}

/** 网格 + 观测视图的完整快照（用来断言「原网格逐字段没被改」）。 */
function snapshotGrid(grid) {
  return {
    dims: { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds, dims: { ...grid.dims } },
    data: Buffer.from(grid.data).toString('base64'),
    colors: Buffer.from(grid.colors.buffer, grid.colors.byteOffset, grid.colors.byteLength).toString('base64'),
    views: grid.colorViews.map((v) => ({
      photoId: v.photoId, w: v.w, h: v.h, alignMode: v.alignMode,
      mask: Buffer.from(v.mask).toString('base64'),
      colorImg: v.colorImg ? Buffer.from(v.colorImg).toString('base64') : null,
      bbox: v.bbox ? { ...v.bbox } : null,
      uniform: v.uniform ? { ...v.uniform } : null,
    })),
    viewsRef: grid.colorViews,
    viewRefs: grid.colorViews.map((v) => v),
    dataRef: grid.data,
  };
}

async function expectCode(promise, code, label) {
  await assert.rejects(promise, (err) => {
    assert.equal(err?.code, code, `${label}：期望 code=${code}，实际 ${err?.code}（${err?.message}）`);
    return true;
  });
}

const countFg = (mask) => {
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) n++;
  return n;
};

// ── 1. 观测网格本身就是真实像素（320×320 合成照片）：原样复用 ───────────────────

test('320×320 真实原图与观测同尺寸：原样复用观测对象，不改指针、不重抽、不放大', async () => {
  const manifest = JSON.parse(fs.readFileSync('bench/fixtures/cottage.bench.photos.json', 'utf8'));
  const dir = 'bench/fixtures/cottage-photos';
  const picked = manifest.photos.filter((p) => p.id === 'flat_0' || p.id === 'top');
  assert.equal(picked.length, 2, '夹具：cottage 清单里应当有 flat_0 与 top');

  const views = [];
  for (const p of picked) {
    views.push(await makeObsView(dir, p.file, {
      // 俯仰角走全仓唯一的兜底 `elevationFor`（与 `photo-convert.js` 同一口径）。
      az: p.azimuth ?? 0, el: elevationFor(p), roll: p.roll ?? 0, photoId: p.id,
    }));
  }
  const grid = carveVisualHull(views, { xStuds: 8, yPlates: 29, zStuds: 8 }, { align: 'auto' });
  assert.equal(grid.colorViews.length, 2);
  const before = snapshotGrid(grid);

  const out = await loadNativeRoundViews({ grid, manifest, dir: path.resolve(dir) });

  assert.equal(out.details.length, 2);
  assert.equal(out.grid.colorViews.length, 2);
  for (let i = 0; i < 2; i++) {
    const d = out.details[i];
    assert.equal(d.photoId, picked[i].id);
    assert.deepEqual(d.original, [320, 320], 'original = 进入函数时的工作图像素');
    assert.deepEqual(d.native, [320, 320], 'native = 输出观测像素');
    assert.deepEqual(d.sourceSize, [320, 320], 'sourceSize = 原文件可用物理尺寸（实测自文件）');
    assert.equal(d.changed, false, '三者相同 ⇒ changed 必须为 false');
    assert.equal(d.reuseReason, 'native-equals-observation');
    assert.equal(d.maskCaliber.exact, true, '重建的 320 掩膜必须逐像素复现观测掩膜');
    assert.equal(d.maskCaliber.iou, 1);
    // 「原样复用」的硬证据：返回的就是原视图对象本身。
    assert.equal(out.grid.colorViews[i], grid.colorViews[i], '复用必须保持对象引用相等（不是复制）');
  }

  // 原网格逐字段不变。
  const after = snapshotGrid(grid);
  assert.deepEqual(after.dims, before.dims);
  assert.equal(after.data, before.data);
  assert.equal(after.colors, before.colors);
  assert.equal(after.viewsRef, before.viewsRef, 'colorViews 数组不得被换掉');
  after.viewRefs.forEach((v, i) => assert.equal(v, before.viewRefs[i], '观测视图对象不得被替换'));
  assert.deepEqual(after.views.map((v) => ({ ...v, mask: v.mask.slice(0, 32) })), before.views.map((v) => ({ ...v, mask: v.mask.slice(0, 32) })));
  assert.deepEqual(after.views.map((v) => v.w), before.views.map((v) => v.w));
});

// ── 2. 真实原图更大：读数来自文件（1024×768 真实 JPEG → native 768×1024）────────

test('真实 1024×768 原图：native 尺寸来自文件元数据，色图逐字节等于直接解码，未放大', async () => {
  const manifest = JSON.parse(fs.readFileSync('examples/lantern.photos.gt.json', 'utf8'));
  const dir = 'examples/lantern-photos-gt';
  const photo = manifest.photos.find((p) => p.id === 'lantern_gt_side_flat_1');
  assert.ok(photo, '夹具：灯笼清单里应有 lantern_gt_side_flat_1');

  const buf = fs.readFileSync(path.join(dir, photo.file));
  const meta = await sharp(buf).metadata();
  assert.deepEqual([meta.width, meta.height], [1024, 768], '夹具：这张真实 JPEG 就是 1024×768');

  const view = await makeObsView(dir, photo.file, {
    az: photo.azimuth ?? 0, el: elevationFor(photo), roll: photo.roll ?? 0, photoId: photo.id, subject: photo.subject ?? null,
  });
  const grid = carveVisualHull([view], { xStuds: 10, yPlates: 36, zStuds: 10 }, { align: 'auto' });
  const before = snapshotGrid(grid);

  const out = await loadNativeRoundViews({ grid, manifest, dir: path.resolve(dir) });
  const d = out.details[0];
  const nv = out.grid.colorViews[0];

  assert.equal(d.photoId, photo.id);
  assert.deepEqual(d.original, [view.w, view.h], 'original 就是进入函数时的工作图像素');
  assert.ok(d.original[0] === 320 && d.original[1] === 427, `夹具：观测为 320×427，实际 ${d.original}`);
  // roll 的 90° 倍数把 1024×768 转成 768×1024 —— native 必须按同一朝向报告。
  assert.deepEqual(d.sourceSize, [768, 1024], 'sourceSize 来自文件（EXIF 无换轴 + roll 定向）');
  assert.deepEqual(d.native, [768, 1024]);
  assert.equal(d.changed, true);
  assert.equal(d.rot90, 270);
  assert.deepEqual([nv.w, nv.h], [768, 1024]);
  assert.ok(d.native[0] > d.original[0] && d.native[1] > d.original[1], 'native 必须比观测更大');
  for (const k of [0, 1]) assert.ok(d.native[k] <= d.sourceSize[k], 'native 不得超过原文件可用像素');
  assert.equal(d.maskCaliber.exact, true, '同一套掩膜口径重建的 320 观测必须逐像素复现');
  assert.equal(d.exif.swapsAxes, false);
  assert.equal(d.calibration.reusedCamera, true);

  // 读数确实来自原图：native 色图与「文件直接解码 + 同一 rot90 旋转」逐字节相等。
  // 若实现是把 320 的 colorImg 放大，这里必然不等。
  const raw = await sharp(buf).ensureAlpha().raw().toBuffer();
  const rotatedRaw = rotatePrepared({ mask: new Uint8Array(meta.width * meta.height), rgba: raw, w: meta.width, h: meta.height }, 270).rgba;
  assert.equal(nv.colorImg.length, rotatedRaw.length);
  let colorDiff = 0;
  for (let i = 0; i < rotatedRaw.length; i++) if (nv.colorImg[i] !== rotatedRaw[i]) colorDiff++;
  assert.equal(colorDiff, 0, 'native 色图必须与原文件解码逐字节相同（证明不是插值放大）');
  assert.notEqual(nv.colorImg.length, view.colorImg.length, 'native 色图尺寸必须变（不是原样拷贝）');

  // 掩膜也确实按 native 像素重算（面积随分辨率缩放，而长度就是 native 像素数）。
  assert.equal(nv.mask.length, 768 * 1024);
  const ratio = countFg(nv.mask) / Math.max(1, countFg(view.mask));
  assert.ok(ratio > 4 && ratio < 8, `前景面积比应随分辨率放大（实际 ${ratio.toFixed(2)}）`);
  assert.equal(d.projection.ok, true, `投影自检必须通过（${JSON.stringify(d.projection)}）`);
  assert.ok(d.projection.maxRelative <= 0.0025, '相对残差必须在阈值内');

  const after = snapshotGrid(grid);
  assert.equal(after.data, before.data);
  assert.equal(after.viewsRef, before.viewsRef);
  assert.deepEqual(after.views.map((v) => [v.w, v.h]), before.views.map((v) => [v.w, v.h]));
});

// ── 3. 投影中心与偏移：像素中心换算（bbox / bbox-uniform / ndc）─────────────────

test('投影中心与偏移：换算后同一体素的连续像素位置不变（bbox 精确，另两种在像素级内）', async () => {
  const dir = newDir();
  await paintPng(dir, 'a_640.png', 640, 480, [170, 120, 470, 360]);
  await paintPng(dir, 'b_640.png', 640, 640, [220, 220, 420, 420]);
  const views = [
    await makeObsView(dir, 'a_640.png', { az: 0, el: 0, roll: 0, photoId: 'a' }),
    await makeObsView(dir, 'b_640.png', { az: 90, el: 0, roll: 2, photoId: 'b' }), // 残差 roll=2 ⇒ camRoll=-2
  ];
  const grid = carveVisualHull(views, { xStuds: 8, yPlates: 10, zStuds: 6 }, { align: 'auto' });
  const manifest = {
    photos: [
      { id: 'a', file: 'a_640.png', azimuth: 0, elevation: 0, roll: 0 },
      { id: 'b', file: 'b_640.png', azimuth: 90, elevation: 0, roll: 2 },
    ],
  };
  const out = await loadNativeRoundViews({ grid, manifest, dir });
  const project = out.grid.projectVoxelToView;
  assert.equal(project, grid.projectVoxelToView, '派生网格必须沿用同一个投影闭包');

  for (let i = 0; i < 2; i++) {
    const ov = grid.colorViews[i];
    const nv = out.grid.colorViews[i];
    const d = out.details[i];
    const rx = d.scale.rx, ry = d.scale.ry;
    assert.deepEqual(d.original, [ov.w, ov.h]);
    assert.deepEqual(d.native, [nv.w, nv.h]);
    // 相机逐字段沿用：世界单位的量绝不能随分辨率变。
    assert.equal(nv.cam, ov.cam, 'cam 必须是同一个标定对象');
    assert.equal(nv.alignMode, ov.alignMode);
    assert.equal(nv.az, ov.az);
    assert.equal(nv.el, ov.el);
    assert.equal(nv.roll, ov.roll);

    const tol = ov.alignMode === 'bbox' ? 1e-6 : 0.5;
    let maxDev = 0;
    let maxOffsetDev = 0;
    const identity = (t) => t;
    const at = (ix, iy, iz) => {
      const p = [ix + 0.5, (iy + 0.5) * PLATE, iz + 0.5];
      return [project(...p, ov, identity), project(...p, nv, identity)];
    };
    const origin = at(0, 0, 0);
    for (let ix = 0; ix < grid.xStuds; ix++) {
      for (let iy = 0; iy < grid.yPlates; iy++) {
        for (let iz = 0; iz < grid.zStuds; iz++) {
          const [o, n] = at(ix, iy, iz);
          // 绝对位置（中心）：(X+0.5) 必须按像素中心缩放。
          maxDev = Math.max(maxDev,
            Math.abs((n[0] + 0.5) - (o[0] + 0.5) * rx),
            Math.abs((n[1] + 0.5) - (o[1] + 0.5) * ry));
          // 相对偏移：两个体素之间的距离也必须按同一比例缩放（这就是「偏移」那一半）。
          maxOffsetDev = Math.max(maxOffsetDev,
            Math.abs((n[0] - origin[1][0]) - (o[0] - origin[0][0]) * rx),
            Math.abs((n[1] - origin[1][1]) - (o[1] - origin[0][1]) * ry));
        }
      }
    }
    assert.ok(maxDev <= tol, `${d.photoId}: 连续投影位置偏差 ${maxDev} 超过 ${tol} px`);
    assert.ok(maxOffsetDev <= tol, `${d.photoId}: 投影偏移偏差 ${maxOffsetDev} 超过 ${tol} px`);
    assert.equal(d.projection.ok, true);
    assert.ok(d.projection.maxDeviationPx <= tol, '模块自检的偏差必须与测试一致');
  }

  // 图像中心在 ndc 分支语义下的定点：nx=ny=0 的投影必须落在图幅中心（±1 px）。
  const ndcTemplate = {
    ...grid.colorViews[1], alignMode: 'ndc', bbox: undefined, uniform: undefined,
  };
  const ndcGrid = gridLike(grid, [ndcTemplate]);
  const ndcOut = await loadNativeRoundViews({
    grid: ndcGrid, manifest: { photos: [manifest.photos[1]] }, dir,
  });
  const ndcNative = ndcOut.grid.colorViews[0];
  assert.equal(ndcNative.alignMode, 'ndc');
  // 一个正对相机中心的体素：用相机平面坐标反推不到中心，改用「同一体素的两边」比较更稳。
  const identity = (t) => t;
  const rxN = ndcOut.details[0].scale.rx;
  const ryN = ndcOut.details[0].scale.ry;
  let maxNdcDev = 0;
  for (let ix = 0; ix < grid.xStuds; ix++) {
    for (let iy = 0; iy < grid.yPlates; iy++) {
      const p = [ix + 0.5, (iy + 0.5) * PLATE, 3 + 0.5];
      const [ox, oy] = grid.projectVoxelToView(...p, ndcTemplate, identity);
      const [nx, ny] = grid.projectVoxelToView(...p, ndcNative, identity);
      maxNdcDev = Math.max(maxNdcDev,
        Math.abs((nx + 0.5) - (ox + 0.5) * rxN), Math.abs((ny + 0.5) - (oy + 0.5) * ryN));
    }
  }
  // ndc 分支的 (w−1)/(h−1) 归一化不可改（在 src 里），残差上界是半个观测像素步长；
  // 这里按「相对图幅」卡与模块自检同一口径。
  assert.ok(maxNdcDev / ndcNative.w <= 0.0025, `ndc 相对残差 ${maxNdcDev / ndcNative.w} 超阈值`);
});

// ── 4. 横竖变换：roll 90 ⇒ native 宽高互换，掩膜与色图同步旋转 ──────────────────

test('竖版原图 + roll 90：native 宽高互换，掩膜/色图与观测同一方向同步旋转', async () => {
  const dir = newDir();
  await paintPng(dir, 'flat_0.png', 640, 480, [170, 120, 470, 360]);
  await paintPng(dir, 'flat_90.png', 480, 640, [90, 150, 390, 490]);
  const views = [
    await makeObsView(dir, 'flat_0.png', { az: 0, el: 0, roll: 0, photoId: 'p0' }),
    await makeObsView(dir, 'flat_90.png', { az: 90, el: 0, roll: 90, photoId: 'p90' }),
  ];
  assert.deepEqual([views[1].w, views[1].h], [320, 240], '夹具：roll 90 后观测为 320×240（横竖互换）');

  const grid = carveVisualHull(views, { xStuds: 8, yPlates: 10, zStuds: 6 }, { align: 'auto' });
  const manifest = {
    photos: [
      { id: 'p0', file: 'flat_0.png', azimuth: 0, elevation: 0, roll: 0 },
      { id: 'p90', file: 'flat_90.png', azimuth: 90, elevation: 0, roll: 90 },
    ],
  };
  const out = await loadNativeRoundViews({ grid, manifest, dir });
  const d = out.details[1];
  const nv = out.grid.colorViews[1];

  assert.equal(d.rot90, 90, '方向必须被反解成 90°（不是 0/180）');
  assert.deepEqual(d.original, [320, 240]);
  assert.deepEqual(d.sourceSize, [640, 480], '480×640 竖版原图按 roll 90 定向后是 640×480');
  assert.deepEqual(d.native, [640, 480]);
  assert.deepEqual([nv.w, nv.h], [640, 480]);
  assert.equal(d.changed, true);
  assert.equal(d.maskCaliber.exact, true);

  // 独立算一遍「native 高度重抽 + 同 rot90 旋转 + 同两步清洗」，必须逐像素相等。
  const buf = fs.readFileSync(path.join(dir, 'flat_90.png'));
  const raw = (await extractMaskWithRescue(buf, observationMaskOptions({}, dir, 640))).info;
  const rotated = rotatePrepared(raw, 90);
  const filtered = filterMainForegroundMask(rotated.mask, rotated.w, rotated.h);
  const manual = cleanMaskForHull(filtered === rotated.mask ? rotated.mask : filtered, rotated.w, rotated.h).mask;
  assert.equal(manual.length, nv.mask.length);
  let maskDiff = 0;
  for (let i = 0; i < manual.length; i++) if ((manual[i] ? 1 : 0) !== (nv.mask[i] ? 1 : 0)) maskDiff++;
  assert.equal(maskDiff, 0, 'native 掩膜必须等于「原图在 native 高度重抽后按同一 rot90 旋转」');

  // 反向证明：若方向被当成 0°，掩膜不可能与上面这份相等（否则这条用例就没有区分力）。
  const wrong = cleanMaskForHull(filterMainForegroundMask(raw.mask, raw.w, raw.h).mask ?? raw.mask, raw.w, raw.h).mask;
  let wrongDiff = 0;
  for (let i = 0; i < Math.min(wrong.length, nv.mask.length); i++) if ((wrong[i] ? 1 : 0) !== (nv.mask[i] ? 1 : 0)) wrongDiff++;
  assert.ok(wrongDiff > 0, '方向选错时掩膜应当明显不同（用例必须真有区分力）');

  // 色图也必须在同一方向旋转（否则取色会取到转错的像素）。
  const rawRgba = (await sharp(buf).ensureAlpha().raw().toBuffer());
  const expectRgba = rotatePrepared({ mask: new Uint8Array(480 * 640), rgba: rawRgba, w: 480, h: 640 }, 90).rgba;
  let colorDiff = 0;
  for (let i = 0; i < expectRgba.length; i++) if (expectRgba[i] !== nv.colorImg[i]) colorDiff++;
  assert.equal(colorDiff, 0, 'native 色图必须与原图解码后按同一 rot90 旋转逐字节相同');
});

// ── 5. 不许上采样：原图比观测小 ⇒ 落到真实像素（native < original）────────────────

test('原图比观测小：输出真实像素（native < original），绝不把 320 观测放大当成原图', async () => {
  const dir = newDir();
  await paintPng(dir, 'small.png', 240, 240, [60, 60, 180, 180]);
  const view = await makeObsView(dir, 'small.png', { az: 0, el: 0, roll: 0, photoId: 's' });
  assert.deepEqual([view.w, view.h], [320, 320], '夹具：观测链把 240 原图放大到了 320');

  const grid = carveVisualHull([view], { xStuds: 6, yPlates: 8, zStuds: 6 }, { align: 'auto' });
  const out = await loadNativeRoundViews({
    grid, manifest: { photos: [{ id: 's', file: 'small.png', azimuth: 0, elevation: 0, roll: 0 }] }, dir,
  });
  const d = out.details[0];
  const nv = out.grid.colorViews[0];
  assert.deepEqual(d.original, [320, 320]);
  assert.deepEqual(d.sourceSize, [240, 240]);
  assert.deepEqual(d.native, [240, 240], 'native 必须是原图的真实尺寸');
  assert.equal(d.changed, true, 'original ≠ native ⇒ changed');
  assert.ok(d.native[0] < d.original[0], '这里是**缩小**到真实像素，不是放大');
  assert.equal(nv.mask.length, 240 * 240);
  assert.equal(nv.colorImg.length, 240 * 240 * 4);
  const raw = await sharp(fs.readFileSync(path.join(dir, 'small.png'))).ensureAlpha().raw().toBuffer();
  assert.equal(Buffer.compare(Buffer.from(nv.colorImg), raw), 0, '色图必须逐字节等于原文件解码');
  assert.equal(d.projection.ok, true);
});

// ── 6. 原型 / 闭包 / 不可变 ────────────────────────────────────────────────────

test('派生网格：同原型、同投影闭包、体积数组独立，原网格逐字段不可变', async () => {
  const dir = newDir();
  await paintPng(dir, 'x_640.png', 640, 480, [170, 120, 470, 360]);
  await paintPng(dir, 'y_640.png', 640, 480, [190, 140, 450, 340]);
  const views = [
    await makeObsView(dir, 'x_640.png', { az: 0, el: 0, roll: 0, photoId: 'x' }),
    await makeObsView(dir, 'y_640.png', { az: 180, el: 0, roll: 0, photoId: 'y' }),
  ];
  const grid = carveVisualHull(views, { xStuds: 7, yPlates: 9, zStuds: 5 }, { align: 'auto' });
  const before = snapshotGrid(grid);
  const out = await loadNativeRoundViews({
    grid,
    manifest: {
      photos: [
        { id: 'x', file: 'x_640.png', azimuth: 0, elevation: 0, roll: 0 },
        { id: 'y', file: 'y_640.png', azimuth: 180, elevation: 0, roll: 0 },
      ],
    },
    dir,
  });

  assert.ok(grid instanceof VoxelGrid, '夹具：原网格是 VoxelGrid 实例');
  assert.ok(out.grid instanceof VoxelGrid, '派生网格必须是 VoxelGrid 实例（同原型）');
  assert.equal(Object.getPrototypeOf(out.grid), Object.getPrototypeOf(grid));
  assert.equal(Object.getPrototypeOf(out.grid), VoxelGrid.prototype);
  assert.equal(out.grid.projectVoxelToView, grid.projectVoxelToView, '投影必须是同一个闭包引用');
  assert.notEqual(out.grid, grid);
  assert.notEqual(out.grid.colorViews, grid.colorViews, 'colorViews 换成 native 数组');

  // 方法照旧可用，且占据逐体素相同（这是「同一模型、只换观测分辨率」的前提）。
  for (let iy = 0; iy < grid.yPlates; iy++) {
    for (let iz = 0; iz < grid.zStuds; iz++) {
      for (let ix = 0; ix < grid.xStuds; ix++) {
        assert.equal(out.grid.get(ix, iy, iz), grid.get(ix, iy, iz));
        assert.equal(out.grid.idx(ix, iy, iz), grid.idx(ix, iy, iz));
      }
    }
  }
  assert.equal(out.grid.count(), grid.count());
  assert.notEqual(out.grid.data, grid.data, '体积数组必须是独立副本');
  assert.equal(Buffer.compare(Buffer.from(out.grid.data), Buffer.from(grid.data)), 0);
  assert.deepEqual(out.grid.dims, grid.dims);
  assert.notEqual(out.grid.dims, grid.dims);

  // 写派生网格不污染原网格（反过来也一样）。
  const probe = out.grid.idx(0, 0, 0);
  out.grid.data[probe] = 1 - out.grid.data[probe];
  assert.equal(grid.data[probe], Buffer.from(before.data, 'base64')[probe], '原网格不得被派生网格的写入影响');
  out.grid.data[probe] = 1 - out.grid.data[probe];
  out.grid.colorViews[0].mask[0] = out.grid.colorViews[0].mask[0] ? 0 : 1;
  assert.equal(grid.colorViews[0].mask[0], views[0].mask[0], '原观测掩膜不得被派生视图影响');

  const after = snapshotGrid(grid);
  assert.equal(after.data, before.data);
  assert.equal(after.colors, before.colors);
  assert.equal(after.viewsRef, before.viewsRef);
  after.viewRefs.forEach((v, i) => assert.equal(v, before.viewRefs[i]));
  assert.deepEqual(after.views.map((v) => v.mask.slice(0, 64)), before.views.map((v) => v.mask.slice(0, 64)));
  assert.equal(after.dataRef, before.dataRef, '原 grid.data 引用不得被替换');
});

// ── 7. 缺失 / 异常 / 错配：一律显式失败 ────────────────────────────────────────

test('缺失与错配显式报错：photoId、清单、路径、解码、EXIF、掩膜口径', async () => {
  const dir = newDir();
  await paintPng(dir, 'ok.png', 640, 480, [170, 120, 470, 360]);
  fs.writeFileSync(path.join(dir, 'broken.png'), 'this is not a png');
  await paintJpeg(dir, 'exif6.jpg', 640, 480, [170, 120, 470, 360], 6);

  const view = await makeObsView(dir, 'ok.png', { az: 0, el: 0, roll: 0, photoId: 'ok' });
  const grid = carveVisualHull([view], { xStuds: 6, yPlates: 8, zStuds: 6 }, { align: 'auto' });
  const okManifest = { photos: [{ id: 'ok', file: 'ok.png', azimuth: 0, elevation: 0, roll: 0 }] };
  // 先确认正例能过（否则下面的负例说明不了任何事）。
  await loadNativeRoundViews({ grid, manifest: okManifest, dir });

  const cloneWith = (views) => gridLike(grid, views);
  const withManifest = (photos) => ({ photos });
  const photoOf = (id, file = 'ok.png') => ({ id, file, azimuth: 0, elevation: 0, roll: 0 });

  await expectCode(loadNativeRoundViews({ grid: null, manifest: okManifest, dir }),
    NATIVE_VIEW_CODES.gridInvalid, 'grid 为 null');
  await expectCode(loadNativeRoundViews({ grid: { xStuds: 2, yPlates: 2, zStuds: 2 }, manifest: okManifest, dir }),
    NATIVE_VIEW_CODES.gridInvalid, 'grid 缺 colorViews / projectVoxelToView');
  await expectCode(loadNativeRoundViews({ grid, manifest: null, dir }),
    NATIVE_VIEW_CODES.manifestInvalid, 'manifest 为 null');
  await expectCode(loadNativeRoundViews({ grid, manifest: { photos: 'nope' }, dir }),
    NATIVE_VIEW_CODES.manifestInvalid, 'manifest.photos 不是数组');
  await expectCode(loadNativeRoundViews({ grid, manifest: withManifest([{ file: 'ok.png' }]), dir }),
    NATIVE_VIEW_CODES.manifestInvalid, '清单条目缺 id');
  await expectCode(loadNativeRoundViews({ grid, manifest: withManifest([photoOf('ok'), photoOf('ok', 'ok2.png')]), dir }),
    NATIVE_VIEW_CODES.photoIdDuplicate, '清单里同名 photoId 出现两次');
  await expectCode(loadNativeRoundViews({ grid, manifest: withManifest([photoOf('other')]), dir }),
    NATIVE_VIEW_CODES.photoIdMissing, '机位 photoId 不在清单里');
  await expectCode(loadNativeRoundViews({ grid, manifest: okManifest, dir: null }),
    NATIVE_VIEW_CODES.dirInvalid, '照片目录为 null');
  await expectCode(loadNativeRoundViews({ grid, manifest: withManifest([{ id: 'ok' }]), dir }),
    NATIVE_VIEW_CODES.photoFileInvalid, '清单条目缺 file（无法定位原图）');
  await expectCode(loadNativeRoundViews({ grid, manifest: withManifest([photoOf('ok', 'missing.png')]), dir }),
    NATIVE_VIEW_CODES.photoMissing, '照片文件缺失');
  await expectCode(loadNativeRoundViews({ grid, manifest: withManifest([photoOf('ok', '../escape.png')]), dir }),
    NATIVE_VIEW_CODES.photoPathOutOfBounds, '照片路径越界（不读盘、直接拒）');
  await expectCode(loadNativeRoundViews({ grid, manifest: withManifest([photoOf('ok', 'broken.png')]), dir }),
    NATIVE_VIEW_CODES.photoDecodeFailed, '文件不可解码');
  await expectCode(loadNativeRoundViews({ grid, manifest: withManifest([photoOf('ok', 'exif6.jpg')]), dir }),
    NATIVE_VIEW_CODES.exifOrientationUnsupported, 'EXIF 要求换轴（观测链不应用 EXIF）');

  // 机位字段非法。（一律从**已注册机位**派发变体：手写的 `view` 还没有 carve 出来的 `cam`。）
  const registered = grid.colorViews[0];
  assert.ok(registered.cam, '夹具：colorViews 里的机位应当带已标定 cam');
  await expectCode(loadNativeRoundViews({
    grid: cloneWith([{ ...registered, photoId: undefined }]), manifest: okManifest, dir,
  }), NATIVE_VIEW_CODES.viewInvalid, '机位缺 photoId');
  await expectCode(loadNativeRoundViews({
    grid: cloneWith([{ ...registered, mask: new Uint8Array(3) }]), manifest: okManifest, dir,
  }), NATIVE_VIEW_CODES.viewInvalid, '掩膜长度与 w×h 不符');
  await expectCode(loadNativeRoundViews({
    grid: cloneWith([{ ...registered, alignMode: 'stretch' }]), manifest: okManifest, dir,
  }), NATIVE_VIEW_CODES.viewInvalid, 'alignMode 非法');
  await expectCode(loadNativeRoundViews({
    grid: cloneWith([{ ...registered, cam: null }]), manifest: okManifest, dir,
  }), NATIVE_VIEW_CODES.viewInvalid, '机位缺 cam');
  await expectCode(loadNativeRoundViews({
    grid: cloneWith([{ ...registered, alignMode: 'bbox', bbox: undefined }]), manifest: okManifest, dir,
  }), NATIVE_VIEW_CODES.viewInvalid, 'bbox 模式却缺锚框');

  // 掩膜口径对不上：观测掩膜被替换（模拟「外部掩膜 / 换了 height / 换了救援开关」）。
  const tamperedMask = Uint8Array.from(registered.mask);
  for (let y = 100; y < 160; y++) for (let x = 100; x < 160; x++) tamperedMask[y * registered.w + x] ^= 1;
  await expectCode(loadNativeRoundViews({
    grid: cloneWith([{ ...registered, mask: tamperedMask }]), manifest: okManifest, dir,
  }), NATIVE_VIEW_CODES.maskCaliberMismatch, '观测掩膜被替换（口径不符）');
});

test('清单里的非注册机位一律不读，details 与 colorViews 一一对应', async () => {
  const dir = newDir();
  await paintPng(dir, 'ok.png', 640, 480, [170, 120, 470, 360]);
  const view = await makeObsView(dir, 'ok.png', { az: 0, el: 0, roll: 0, photoId: 'ok' });
  const grid = carveVisualHull([view], { xStuds: 6, yPlates: 8, zStuds: 6 }, { align: 'auto' });
  const out = await loadNativeRoundViews({
    grid,
    manifest: {
      photos: [
        // 这两条如果被读，会分别撞上「路径越界」与「文件缺失」——本用例用它们当哨兵。
        { id: 'never-read-1', file: '../../etc/passwd', azimuth: 90, elevation: 0, roll: 0 },
        { id: 'never-read-2', file: 'does-not-exist.png', azimuth: 45, elevation: 0, roll: 0 },
        { id: 'ok', file: 'ok.png', azimuth: 0, elevation: 0, roll: 0 },
      ],
    },
    dir,
  });
  assert.equal(out.details.length, 1, '只处理已注册机位（绝不提取额外的非注册机位）');
  assert.equal(out.details[0].photoId, 'ok');
  assert.equal(out.grid.colorViews.length, 1);
});

test('无注册机位：空 colorViews 原样返回空 details（不伪造、也不抛）', async () => {
  const dir = newDir();
  await paintPng(dir, 'ok.png', 64, 64, [16, 16, 48, 48]);
  const empty = new VoxelGrid({ xStuds: 4, yPlates: 4, zStuds: 4 });
  Object.defineProperty(empty, 'projectVoxelToView', {
    value: () => [0, 0], writable: true, configurable: true, enumerable: false,
  });
  Object.defineProperty(empty, 'colorViews', { value: [], writable: true, configurable: true, enumerable: false });
  const out = await loadNativeRoundViews({
    grid: empty, manifest: { photos: [{ id: 'unused', file: 'ok.png' }] }, dir,
  });
  assert.deepEqual(out.details, []);
  assert.deepEqual(out.grid.colorViews, []);
  assert.equal(out.grid.projectVoxelToView, empty.projectVoxelToView);
  assert.ok(out.grid instanceof VoxelGrid);
});
