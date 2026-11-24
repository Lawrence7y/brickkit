#!/usr/bin/env node
/**
 * 正/背视固定投影对账（第十轮任务 3）：
 *
 * 1. 从**基线**（regen）每个视角建立一次「世界坐标 → 渲染像素 → 照片像素」投影：
 *    · 相机中心 / 正交半宽半高：直接读查看器的真实取景盒（`window.brickkit.contextFit()`），
 *      再用固定相机渲染一次并与自动取景渲染**逐像素比对**（必须 0 差异，否则投影不成立）；
 *    · 场景居中补偿：查看器会按**每个模型自己的包围盒中心**平移场景（root.position =
 *      −center.x/z）。候选的包围盒一变（B 右翼外移 1 格 → 中心 6.5→7.0），整机就会在场景里
 *      漂 0.5 格（≈23 px）。固定相机必须连同这个位移一起补偿，否则"锁了相机、没锁世界坐标"。
 *    · 照片像素映射：用基线渲染掩膜与实拍掩膜的「质心 + 面积比尺度」得到唯一一组
 *      2D 平移与尺度（**与 pairWith 的预配准口径逐位一致**，因此基线整图 IoU 与官方
 *      round8 的 0.4571 / 0.3942 完全相同），所有候选共用，不各自重算。
 * 2. 候选模型（B、可选 G）一律用**同一个固定相机**渲染（`shot({camera})`），关闭自动取景。
 * 3. 锚点验收：≥2 个**未移动**机身锚点，列出基线/候选的像素坐标与差值；
 *    并给出「自动取景 + 各自居中」反事实差值，量化不锁相机时锚点会漂多少。
 * 4. 分区统计（按**模型自己的**左右翼与端面列区间，夹在图像内）：
 *    上方漏覆盖 / 下方多覆盖 / 翼尖横向误差 / 端面中央残差；逐区给像素数与面积分母，
 *    并把候选相对基线的像素变化分成四类（落在实拍前景 = 改善，落在背景 = 恶化）。
 *    整图 IoU 始终保留。实拍在该带不可辨时记 unknown。
 *
 * 用法：
 *   node tools/photo-fidelity/fixed-projection-frontback.mjs \
 *     --baseline out/photo-fidelity/round8/regen/model.brick.json \
 *     --candidate "B=out/photo-fidelity/round8/candidates/B-shift-plusx-out1/model.brick.json" \
 *     --photos out/photo-fidelity/baseline-local/photos.verified.json \
 *     --dir "D:/bingdown/黄灰小飞船" \
 *     --out-dir out/photo-fidelity/round10/fixed-projection
 *   （可重复 --candidate "G=out/photo-fidelity/round9/raise/G-diagnostic/model.brick.json"）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractPhotoMask, prepareRender, maskCentroid, maskBBox, padMask, frameClipped } from '../../src/core/diff.js';
import { writeTriptych } from '../../src/core/diff/attribution.js';
import { createRenderSession, getModelGeometries } from '../../src/core/diff/render-session.js';
import { mergeCatalogParts, partBoxes, PLATE } from '../../src/core/core.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

const baselineFile = argOf('baseline') || 'out/photo-fidelity/round8/regen/model.brick.json';
const photosFile = argOf('photos') || 'out/photo-fidelity/baseline-local/photos.verified.json';
const photoDir = argOf('dir');
const outDir = argOf('out-dir', 'out/photo-fidelity/round10/fixed-projection');
const width = Number(argOf('w', 640));
const whiteRescue = !has('no-white-rescue');
if (!photoDir) { console.error('用法：node tools/photo-fidelity/fixed-projection-frontback.mjs --dir <照片目录> [--baseline m] [--candidate name=path]…'); process.exit(2); }

const candidateArgs = [];
for (let i = 0; i < argv.length; i++) if (argv[i] === '--candidate') candidateArgs.push(argv[i + 1]);
const candidates = (candidateArgs.length ? candidateArgs : [
  'B=out/photo-fidelity/round8/candidates/B-shift-plusx-out1/model.brick.json',
]).map((s) => { const i = s.indexOf('='); return { name: s.slice(0, i), file: s.slice(i + 1) }; });

const curated = readJSON('catalog/parts.json').parts;
const ext = fs.existsSync('catalog/parts-ldraw.json') ? readJSON('catalog/parts-ldraw.json').parts : {};
const cat = { parts: mergeCatalogParts(ext, curated, {}), colors: readJSON('catalog/colors.json').colors, curated, ext };

const VIEWS = [
  { id: 'front_0', az: 0, el: 8 },
  { id: 'back_180', az: 180, el: 8 },
];
// 未移动的机身锚点（B 只移动 p025..p028 四件主翼）。
const ANCHORS = [
  { name: 'nose', parts: ['p079', 'p081'], note: '机头端面块（+z）' },
  { name: 'tail', parts: ['p080', 'p082'], note: '机尾端面块（−z）' },
  { name: 'keel-fwd', parts: ['p072'], note: '龙骨前段' },
  { name: 'keel-mid', parts: ['p075'], note: '龙骨中段' },
  { name: 'keel-aft', parts: ['p077'], note: '龙骨后段' },
];

const digestPrepared = (p) => {
  const h = crypto.createHash('sha1');
  h.update(`w${p.w}x${p.h}|`);
  h.update(Buffer.from(p.mask));
  return h.digest('hex');
};
const f4 = (v) => (v == null || Number.isNaN(v) ? '—' : Number(v).toFixed(4));

function basis(az, el) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  return {
    u: [Math.cos(a), 0, -Math.sin(a)],
    v: [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)],
  };
}
function projectWorld(cam, az, el, w, h, p) {
  const { u, v } = basis(az, el);
  const d = [p[0] - cam.center[0], p[1] - cam.center[1], p[2] - cam.center[2]];
  const xc = d[0] * u[0] + d[1] * u[1] + d[2] * u[2];
  const yc = d[0] * v[0] + d[1] * v[1] + d[2] * v[2];
  return { x: (xc / cam.hw + 1) * 0.5 * w, y: (1 - yc / cam.hh) * 0.5 * h };
}
/** 从查看器真实取景盒复现同一个正交相机（与 __bkShot 的自动取景公式逐行一致）。 */
function cameraFromFit(fit, az, el, w, h, pad = 1.08) {
  const { u, v } = basis(az, el);
  const c = fit.target;
  let hw = 0, hh = 0;
  for (let i = 0; i < 8; i++) {
    const p = [(i & 1) ? fit.max[0] : fit.min[0], (i & 2) ? fit.max[1] : fit.min[1], (i & 4) ? fit.max[2] : fit.min[2]];
    const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
    hw = Math.max(hw, Math.abs(d[0] * u[0] + d[1] * u[1] + d[2] * u[2]));
    hh = Math.max(hh, Math.abs(d[0] * v[0] + d[1] * v[1] + d[2] * v[2]));
  }
  const ar = w / Math.max(1, h);
  if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
  return { center: [c[0], c[1], c[2]], hw: hw * pad, hh: hh * pad };
}
function modelBounds(model) {
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const p of model.parts) {
    let boxes = null;
    try { boxes = partBoxes(p, cat.parts[p.part]); } catch { boxes = null; }
    if (!boxes) continue;
    for (const b of boxes) {
      const lo = [b.x0, b.y0 * PLATE, b.z0], hi = [b.x1, b.y1 * PLATE, b.z1];
      for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], lo[k]); mx[k] = Math.max(mx[k], hi[k]); }
    }
  }
  return { min: mn, max: mx };
}
/** 零件组的世界包围盒中心（官方 partBoxes 的并集盒；y 是片，按 PLATE 换成高度）。 */
function anchorWorldCenter(model, parts) {
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const sel = parts.map((id) => byId.get(id)).filter(Boolean);
  if (!sel.length) return null;
  return anchorWorldCenterOf(sel);
}
function anchorWorldCenterOf(parts) {
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    let boxes = null;
    try { boxes = partBoxes(p, cat.parts[p.part]); } catch { boxes = null; }
    if (!boxes) continue;
    for (const b of boxes) {
      const lo = [b.x0, b.y0 * PLATE, b.z0], hi = [b.x1, b.y1 * PLATE, b.z1];
      for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], lo[k]); mx[k] = Math.max(mx[k], hi[k]); }
    }
  }
  return Number.isFinite(mn[0]) ? [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2] : null;
}
function idCentroid(idInfo, parts) {
  if (!idInfo || !idInfo.idMap) return null;
  const idx = new Set();
  idInfo.partIds.forEach((pid, i) => { if (parts.includes(pid)) idx.add(i + 1); });
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < idInfo.h; y++) for (let x = 0; x < idInfo.w; x++) {
    if (idx.has(idInfo.idMap[y * idInfo.w + x])) { sx += x; sy += y; n++; }
  }
  return n ? { x: sx / n, y: sy / n, pixels: n } : { x: null, y: null, pixels: 0 };
}
function resampleToPhoto(renderMask, rw, rh, A, ca, cb, scale) {
  const W = A.w, H = A.h;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const qx = Math.round(cb.x + (x - ca.x) / scale);
      const qy = Math.round(cb.y + (y - ca.y) / scale);
      if (qx >= 0 && qx < rw && qy >= 0 && qy < rh && renderMask[qy * rw + qx]) out[y * W + x] = 1;
    }
  }
  return out;
}
/** 分区几何统计：逐列上下沿 + 区内 IoU。 */
function regionStats(photoMask, renderMask, W, H, cols, rows, pxPerStud) {
  const x0 = Math.max(0, Math.min(cols[0], cols[1])), x1 = Math.min(W - 1, Math.max(cols[0], cols[1]));
  const y0 = Math.max(0, rows[0]), y1 = Math.min(H - 1, rows[1]);
  const columnCount = Math.max(0, x1 - x0 + 1), rowSpan = Math.max(0, y1 - y0 + 1);
  const res = {
    imageColumns: [x0, x1], rows: [y0, y1], columnCount, rowSpan, bandArea: columnCount * rowSpan,
    photoFgPx: 0, renderFgPx: 0, intersectionPx: 0, unionPx: 0,
    upperUnderPx: 0, upperOverPx: 0, lowerOverPx: 0, lowerUnderPx: 0,
    columnsPhotoOnly: 0, columnsRenderOnly: 0,
  };
  if (!columnCount || !rowSpan) return { ...res, unknown: true, unknownReason: 'empty-band' };
  let bothCols = 0, topDeltaSum = 0, bottomDeltaSum = 0;
  for (let x = x0; x <= x1; x++) {
    let pt = null, pb = null, rt = null, rb = null;
    for (let y = y0; y <= y1; y++) {
      const a = photoMask[y * W + x], b = renderMask[y * W + x];
      if (a) { res.photoFgPx++; if (pt == null) pt = y; pb = y; }
      if (b) { res.renderFgPx++; if (rt == null) rt = y; rb = y; }
      if (a && b) res.intersectionPx++;
      if (a || b) res.unionPx++;
    }
    if (pt != null && rt != null) {
      bothCols++;
      topDeltaSum += rt - pt;      // >0 = 模型上沿比实拍低（漏覆盖在上方）
      bottomDeltaSum += rb - pb;   // >0 = 模型下沿比实拍低（多覆盖在下方）
      if (pt < rt) res.upperUnderPx += rt - pt; else res.upperOverPx += pt - rt;
      if (rb > pb) res.lowerOverPx += rb - pb; else res.lowerUnderPx += pb - rb;
    } else if (pt != null) {
      res.columnsPhotoOnly++;
      res.upperUnderPx += pb - pt + 1;
    } else if (rt != null) {
      res.columnsRenderOnly++;
      res.lowerOverPx += rb - rt + 1;
    }
  }
  // 端面中央残差（列均值）：只在「实拍与模型该列都有前景」的列上平均，避免空白列把均值拉平
  res.columnsBoth = bothCols;
  res.meanTopDeltaPx = bothCols ? +(topDeltaSum / bothCols).toFixed(2) : null;
  res.meanBottomDeltaPx = bothCols ? +(bottomDeltaSum / bothCols).toFixed(2) : null;
  res.iou = res.unionPx ? +(res.intersectionPx / res.unionPx).toFixed(6) : null;
  res.photoCoverage = res.bandArea ? +(res.photoFgPx / res.bandArea).toFixed(6) : null;
  res.renderCoverage = res.bandArea ? +(res.renderFgPx / res.bandArea).toFixed(6) : null;
  res.pxPerStud = +pxPerStud.toFixed(4);
  res.upperUnderStud = res.columnCount ? +((res.upperUnderPx / res.columnCount) / pxPerStud).toFixed(4) : null;
  res.lowerOverStud = res.columnCount ? +((res.lowerOverPx / res.columnCount) / pxPerStud).toFixed(4) : null;
  return res;
}
/** 候选相对基线的像素变化，按"是否落在实拍前景"分成四类（这才是改善/恶化的判据）。 */
function regionDelta(photoMask, baseMask, candMask, W, H, cols, rows) {
  const x0 = Math.max(0, Math.min(cols[0], cols[1])), x1 = Math.min(W - 1, Math.max(cols[0], cols[1]));
  const y0 = Math.max(0, rows[0]), y1 = Math.min(H - 1, rows[1]);
  const out = { addedOnPhotoPx: 0, addedOffPhotoPx: 0, removedOnPhotoPx: 0, removedOffPhotoPx: 0 };
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * W + x, a = photoMask[i], b = baseMask[i], r = candMask[i];
      if (r && !b) { if (a) out.addedOnPhotoPx++; else out.addedOffPhotoPx++; }
      else if (b && !r) { if (a) out.removedOnPhotoPx++; else out.removedOffPhotoPx++; }
    }
  }
  out.netOnPhotoPx = out.addedOnPhotoPx - out.removedOnPhotoPx;   // >0 = 净改善（补上了实拍前景）
  out.netOffPhotoPx = out.addedOffPhotoPx - out.removedOffPhotoPx; // >0 = 净恶化（多覆盖到背景）
  return out;
}
/** 新增/删除像素的像素包围盒（照片帧），用来定位"哪一块"变化，而不是只给总数。 */
function deltaBBox(baseMask, candMask, W, H) {
  const acc = { added: [Infinity, Infinity, -Infinity, -Infinity, 0], removed: [Infinity, Infinity, -Infinity, -Infinity, 0] };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, b = baseMask[i], r = candMask[i];
    const key = r && !b ? 'added' : (b && !r ? 'removed' : null);
    if (!key) continue;
    const a = acc[key];
    a[0] = Math.min(a[0], x); a[1] = Math.min(a[1], y);
    a[2] = Math.max(a[2], x); a[3] = Math.max(a[3], y); a[4]++;
  }
  const fmt = (a) => (a[4] ? { minX: a[0], minY: a[1], maxX: a[2], maxY: a[3], count: a[4] } : null);
  return { added: fmt(acc.added), removed: fmt(acc.removed) };
}
function regionTip(photoMask, renderMask, W, H, cols, rows, imageSide) {
  const x0 = Math.max(0, Math.min(cols[0], cols[1])), x1 = Math.min(W - 1, Math.max(cols[0], cols[1]));
  const y0 = Math.max(0, rows[0]), y1 = Math.min(H - 1, rows[1]);
  let photoTip = null, renderTip = null;
  for (let x = x0; x <= x1; x++) {
    let hasP = false, hasR = false;
    for (let y = y0; y <= y1; y++) { if (photoMask[y * W + x]) hasP = true; if (renderMask[y * W + x]) hasR = true; }
    if (hasP && (imageSide === 'left' ? (photoTip == null || x < photoTip) : (photoTip == null || x > photoTip))) photoTip = x;
    if (hasR && (imageSide === 'left' ? (renderTip == null || x < renderTip) : (renderTip == null || x > renderTip))) renderTip = x;
  }
  if (photoTip == null || renderTip == null) return null;
  const sign = imageSide === 'left' ? -1 : 1;
  return { imageSide, photoTipX: photoTip, renderTipX: renderTip, outwardDxPx: +((photoTip - renderTip) * sign).toFixed(2) };
}
const fullSet = readJSON(photosFile);
fs.mkdirSync(outDir, { recursive: true });

const baselineModel = readJSON(baselineFile);
const baselineSession = await createRenderSession(baselineModel, await getModelGeometries(baselineModel, cat));
const baselineByView = {};
let sceneCenter = null;
const toScene = (p) => [p[0] - sceneCenter[0], p[1], p[2] - sceneCenter[2]];

const baselineBounds = modelBounds(baselineModel);
// 机腹核心的 x 范围（左右翼区的内边界）
let bellyX0 = Infinity, bellyX1 = -Infinity;
for (const p of baselineModel.parts.filter((q) => q.module === 'belly-core')) {
  let boxes = null;
  try { boxes = partBoxes(p, cat.parts[p.part]); } catch {}
  if (!boxes) continue;
  for (const b of boxes) { bellyX0 = Math.min(bellyX0, b.x0); bellyX1 = Math.max(bellyX1, b.x1); }
}

for (const view of VIEWS) {
  const photo = (fullSet.photos || []).find((p) => p.id === view.id);
  if (!photo) throw new Error(`照片清单里没有 ${view.id}`);
  const photoBuf = fs.readFileSync(path.join(photoDir, photo.file));
  const A = await extractPhotoMask(photoBuf, {
    subject: photo.subject ?? null, dir: photoDir, elevation: photo.elevation ?? null,
    whiteRescue, symmetricRescue: whiteRescue,
  });
  const autoPrepared = await prepareRender(await baselineSession.shot({ az: view.az, el: view.el, w: width, h: width, ortho: true }));
  const fit = await baselineSession.contextFit();
  if (!fit) throw new Error('查看器未暴露 contextFit()，无法从基线建立固定投影');
  if (!Array.isArray(fit.center)) throw new Error('contextFit() 未返回 center：无法把模型 at 坐标换算到场景坐标');
  if (!sceneCenter) sceneCenter = fit.center;
  else if (Math.abs(sceneCenter[0] - fit.center[0]) > 1e-9 || Math.abs(sceneCenter[2] - fit.center[2]) > 1e-9) {
    throw new Error(`各视角的模型居中位移不一致：${JSON.stringify(sceneCenter)} vs ${JSON.stringify(fit.center)}`);
  }
  const cam = cameraFromFit(fit, view.az, view.el, width, width);
  const fixedPrepared = await prepareRender(await baselineSession.shot({ az: view.az, el: view.el, w: width, h: width, ortho: true, camera: cam }));
  let pixelDiff = null;
  if (fixedPrepared.w === autoPrepared.w && fixedPrepared.h === autoPrepared.h) {
    pixelDiff = 0;
    for (let i = 0; i < autoPrepared.mask.length; i++) if (!!autoPrepared.mask[i] !== !!fixedPrepared.mask[i]) pixelDiff++;
  }
  const fixedId = await baselineSession.idShot({ az: view.az, el: view.el, w: width, h: width, ortho: true, camera: cam });

  const W = Math.max(A.w, fixedPrepared.w), H = Math.max(A.h, fixedPrepared.h);
  const ca = maskCentroid(padMask(A.mask, A.w, A.h, W, H), W, H);
  const cb = maskCentroid(padMask(fixedPrepared.mask, fixedPrepared.w, fixedPrepared.h, W, H), W, H);
  let areaA = 0, areaB = 0;
  for (let i = 0; i < A.mask.length; i++) areaA += A.mask[i];
  for (let i = 0; i < fixedPrepared.mask.length; i++) areaB += fixedPrepared.mask[i];
  const scale = Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaB))));
  const pxPerStud = (width / 2 / cam.hw) * scale;
  const photoOf = (r) => ({ x: ca.x + (r.x - cb.x) * scale, y: ca.y + (r.y - cb.y) * scale });
  const colOfWorldX = (x) => photoOf(projectWorld(cam, view.az, view.el, width, width, toScene([x, 1.0 * PLATE, 9]))).x;
  const renderBasePhoto = resampleToPhoto(fixedPrepared.mask, fixedPrepared.w, fixedPrepared.h, A, ca, cb, scale);
  const photoBBox = maskBBox(A.mask, A.w, A.h);
  const rows = [photoBBox.minY, photoBBox.maxY];

  // 分区按**模型自己的**几何定义（基线）：左翼 [模型最外 x, 机腹左缘]，右翼 [机腹右缘, 模型最外 x]，
  // 端面 = 机腹跨度。夹在图像内并记录被裁掉的列数。
  const colBodyL = colOfWorldX(bellyX0), colBodyR = colOfWorldX(bellyX1);
  const colOuterL = colOfWorldX(baselineBounds.min[0]), colOuterR = colOfWorldX(baselineBounds.max[0]);
  const makeRegion = (name, side, cA, cB) => {
    const lo = Math.min(cA, cB), hi = Math.max(cA, cB);
    const clipped = Math.max(0, Math.round(-lo)) + Math.max(0, Math.round(hi - (A.w - 1)));
    return { name, side, cols: [Math.round(lo), Math.round(hi)], clippedColumns: clipped };
  };
  const regionsDef = [
    makeRegion('wingL', '-x', colOuterL, colBodyL),
    makeRegion('wingR', '+x', colBodyR, colOuterR),
    makeRegion('endFace', 'center', colBodyL, colBodyR),
  ];
  const imageSideOf = (r) => (r.cols[0] <= colBodyL ? 'left' : 'right');

  const anchorsBase = ANCHORS.map((a) => {
    const world = anchorWorldCenter(baselineModel, a.parts);
    const rp = world ? projectWorld(cam, view.az, view.el, width, width, toScene(world)) : null;
    const pp = rp ? photoOf(rp) : null;
    const meas = fixedId ? idCentroid(fixedId, a.parts) : null;
    const measPhoto = meas && meas.pixels ? photoOf(meas) : null;
    return {
      name: a.name, note: a.note, parts: a.parts,
      world: world ? world.map((v) => +v.toFixed(4)) : null,
      analyticPhotoPx: pp ? { x: +pp.x.toFixed(2), y: +pp.y.toFixed(2) } : null,
      measuredPixels: meas?.pixels ?? 0,
      measuredPhotoPx: measPhoto ? { x: +measPhoto.x.toFixed(2), y: +measPhoto.y.toFixed(2) } : null,
    };
  });

  const regionsBase = {};
  for (const r of regionsDef) {
    const st = regionStats(A.mask, renderBasePhoto, A.w, A.h, r.cols, rows, pxPerStud);
    st.side = r.side; st.clippedColumns = r.clippedColumns;
    if (A.degraded) { st.unknown = true; st.unknownReason = 'photo-mask-degraded'; }
    else if (st.photoFgPx === 0) { st.unknown = true; st.unknownReason = 'photo-no-foreground'; }
    else if (st.columnCount < 8) { st.unknown = true; st.unknownReason = 'photo-band-too-narrow/clipped'; }
    // 实拍在该带几乎没有前景（<5% 面积）⇒ 该带的"边缘/漏覆盖"判据不可辨，记 unknown；
    // 但下面的像素增减四分类仍然有效（它就是"多覆盖到背景"的直接证据）。
    else if (st.photoFgPx / st.bandArea < 0.05) { st.unknown = true; st.unknownReason = 'photo-band-sparse'; }
    if (r.name !== 'endFace') st.tip = regionTip(A.mask, renderBasePhoto, A.w, A.h, r.cols, rows, imageSideOf(r));
    regionsBase[r.name] = st;
  }

  let inter = 0, union = 0;
  for (let i = 0; i < A.mask.length; i++) { if (A.mask[i] && renderBasePhoto[i]) inter++; if (A.mask[i] || renderBasePhoto[i]) union++; }
  const wholeBase = { intersectionPx: inter, unionPx: union, iou: +(inter / Math.max(1, union)).toFixed(6) };

  baselineByView[view.id] = {
    view, photo, A, cam, scale, ca, cb, W, H, pxPerStud, photoOf, renderBasePhoto, rows, regionsDef, regionsBase,
    anchorsBase, wholeBase, sceneCenter,
    autoVsFixedPixelDiff: pixelDiff, autoDigest: digestPrepared(autoPrepared), fixedDigest: digestPrepared(fixedPrepared),
    photoMeta: {
      maskPath: A.maskPath, degraded: !!A.degraded, frameClipped: frameClipped(A) || null,
      workSize: [A.w, A.h], workHeight: 512, subject: photo.subject ?? null,
      photoBBox,
    },
  };
  await writeTriptych(path.join(outDir, `${view.id}-baseline.png`), { A, B: fixedPrepared, W, H, ca, cb, scale, cameraTransform: null });
}
await baselineSession.close();

const result = {
  generatedAt: new Date().toISOString(),
  baseline: baselineFile, candidates, workSize: { width, maskHeight: 512 },
  sceneCenter, anchors: ANCHORS, views: {},
};
const md = [];
md.push('# 正/背视固定投影对账（M10）');
md.push('');
md.push(`基线：\`${baselineFile}\`；工作画幅 ${width}×${width} → 掩膜高 512；whiteRescue=${whiteRescue}`);
md.push('');

for (const c of candidates) {
  const model = readJSON(c.file);
  const session = await createRenderSession(model, await getModelGeometries(model, cat));
  await session.shot({ az: VIEWS[0].az, el: VIEWS[0].el, w: width, h: width, ortho: true });
  const candFit = await session.contextFit();
  const candCenter = Array.isArray(candFit?.center) ? candFit.center : null;
  if (!candCenter) throw new Error(`候选 ${c.name} 的 contextFit().center 不可用，无法补偿场景居中位移`);
  const toSceneCand = (p) => [p[0] - candCenter[0], p[1], p[2] - candCenter[2]];
  for (const view of VIEWS) {
    const base = baselineByView[view.id];
    const { A, scale, ca, cb, photoOf } = base;
    // 固定相机 + 场景居中补偿
    const camCand = {
      ...base.cam,
      center: [
        base.cam.center[0] + (sceneCenter[0] - candCenter[0]),
        base.cam.center[1],
        base.cam.center[2] + (sceneCenter[2] - candCenter[2]),
      ],
    };
    const fixedPrepared = await prepareRender(await session.shot({ az: view.az, el: view.el, w: width, h: width, ortho: true, camera: camCand }));
    const fixedId = await session.idShot({ az: view.az, el: view.el, w: width, h: width, ortho: true, camera: camCand });
    // 反事实：不锁相机（自动取景 + 各自居中）
    const autoPrepared = await prepareRender(await session.shot({ az: view.az, el: view.el, w: width, h: width, ortho: true }));
    const autoId = await session.idShot({ az: view.az, el: view.el, w: width, h: width, ortho: true });
    const autoCb = maskCentroid(padMask(autoPrepared.mask, autoPrepared.w, autoPrepared.h, base.W, base.H), base.W, base.H);
    let areaA = 0, areaAuto = 0;
    for (let i = 0; i < A.mask.length; i++) areaA += A.mask[i];
    for (let i = 0; i < autoPrepared.mask.length; i++) areaAuto += autoPrepared.mask[i];
    const autoScale = Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaAuto))));
    const autoMap = (p) => ({ x: ca.x + (p.x - autoCb.x) * autoScale, y: ca.y + (p.y - autoCb.y) * autoScale });

    const renderPhoto = resampleToPhoto(fixedPrepared.mask, fixedPrepared.w, fixedPrepared.h, A, ca, cb, scale);
    const anchors = ANCHORS.map((a) => {
      const b = base.anchorsBase.find((x) => x.name === a.name);
      const world = anchorWorldCenter(model, a.parts);
      const rp = world ? projectWorld(camCand, view.az, view.el, width, width, toSceneCand(world)) : null;
      const pp = rp ? photoOf(rp) : null;
      const meas = fixedId ? idCentroid(fixedId, a.parts) : null;
      const measPhoto = meas && meas.pixels ? photoOf(meas) : null;
      const autoMeas = autoId ? idCentroid(autoId, a.parts) : null;
      const autoPhoto = autoMeas && autoMeas.pixels ? autoMap(autoMeas) : null;
      const d = (p, q) => (p && q ? { dx: +(q.x - p.x).toFixed(2), dy: +(q.y - p.y).toFixed(2) } : null);
      return {
        name: a.name, note: a.note, parts: a.parts,
        world: world ? world.map((v) => +v.toFixed(4)) : null,
        analyticPhotoPx: pp ? { x: +pp.x.toFixed(2), y: +pp.y.toFixed(2) } : null,
        baselineAnalyticPhotoPx: b?.analyticPhotoPx ?? null,
        analyticDelta: d(b?.analyticPhotoPx, pp),
        measuredPixels: meas?.pixels ?? 0,
        measuredPhotoPx: measPhoto ? { x: +measPhoto.x.toFixed(2), y: +measPhoto.y.toFixed(2) } : null,
        baselineMeasuredPhotoPx: b?.measuredPhotoPx ?? null,
        measuredDelta: d(b?.measuredPhotoPx, measPhoto),
        autoMeasuredPhotoPx: autoPhoto ? { x: +autoPhoto.x.toFixed(2), y: +autoPhoto.y.toFixed(2) } : null,
        autoDelta: d(b?.measuredPhotoPx, autoPhoto),
      };
    });

    const regions = {};
    for (const r of base.regionsDef) {
      const st = regionStats(A.mask, renderPhoto, A.w, A.h, r.cols, base.rows, base.pxPerStud);
      st.side = r.side; st.clippedColumns = r.clippedColumns;
      if (A.degraded) { st.unknown = true; st.unknownReason = 'photo-mask-degraded'; }
      else if (st.photoFgPx === 0) { st.unknown = true; st.unknownReason = 'photo-no-foreground'; }
      else if (st.columnCount < 8) { st.unknown = true; st.unknownReason = 'photo-band-too-narrow/clipped'; }
      else if (st.photoFgPx / st.bandArea < 0.05) { st.unknown = true; st.unknownReason = 'photo-band-sparse'; }
      if (r.name !== 'endFace') st.tip = regionTip(A.mask, renderPhoto, A.w, A.h, r.cols, base.rows, r.cols[0] <= base.regionsDef[2].cols[0] ? 'left' : 'right');
      st.delta = regionDelta(A.mask, base.renderBasePhoto, renderPhoto, A.w, A.h, r.cols, base.rows);
      regions[r.name] = st;
    }

    let inter = 0, union = 0;
    for (let i = 0; i < A.mask.length; i++) { if (A.mask[i] && renderPhoto[i]) inter++; if (A.mask[i] || renderPhoto[i]) union++; }
    const wholeDelta = regionDelta(A.mask, base.renderBasePhoto, renderPhoto, A.w, A.h, [0, A.w - 1], [0, A.h - 1]);

    const overlayFile = path.join(outDir, `${view.id}-${c.name}.png`);
    await writeTriptych(overlayFile, { A, B: fixedPrepared, W: base.W, H: base.H, ca, cb, scale, cameraTransform: null });
    const raw = Buffer.alloc(A.w * A.h * 3);
    for (let i = 0; i < A.w * A.h; i++) {
      const a = A.mask[i], b = base.renderBasePhoto[i], r = renderPhoto[i];
      let rgb = [18, 18, 22];
      if (a && b && r) rgb = [70, 150, 90];
      else if (a && !b && !r) rgb = [205, 205, 205];
      else if (a && !b && r) rgb = [235, 70, 55];
      else if (a && b && !r) rgb = [55, 120, 235];
      else if (!a && !b && r) rgb = [255, 140, 60];
      else if (!a && b && !r) rgb = [90, 175, 255];
      else if (!a && b && r) rgb = [40, 40, 150];
      raw[i * 3] = rgb[0]; raw[i * 3 + 1] = rgb[1]; raw[i * 3 + 2] = rgb[2];
    }
    const { default: sharp } = await import('sharp');
    await sharp(raw, { raw: { width: A.w, height: A.h, channels: 3 } }).png().toFile(path.join(outDir, `${view.id}-${c.name}-vs-baseline.png`));

    const perRegionDelta = {};
    for (const key of Object.keys(regions)) {
      const r0 = base.regionsBase[key], r1 = regions[key];
      perRegionDelta[key] = {
        iouBaseline: r0.iou, iouCandidate: r1.iou,
        iou: r1.iou == null || r0.iou == null ? null : +(r1.iou - r0.iou).toFixed(6),
        upperUnderPx: r1.upperUnderPx - r0.upperUnderPx,
        lowerOverPx: r1.lowerOverPx - r0.lowerOverPx,
        photoFgPx: r1.photoFgPx - r0.photoFgPx,
        renderFgPx: r1.renderFgPx - r0.renderFgPx,
        outwardDxPx: r1.tip?.outwardDxPx != null && r0.tip?.outwardDxPx != null ? +(r1.tip.outwardDxPx - r0.tip.outwardDxPx).toFixed(2) : null,
        ...r1.delta,
      };
    }

    const record = {
      model: c.name, file: c.file,
      sceneCenter: { baseline: sceneCenter, candidate: candCenter, cameraCenterUsed: camCand.center },
      fixedDigest: digestPrepared(fixedPrepared), autoDigest: digestPrepared(autoPrepared),
      anchors, regions,
      whole: {
        intersectionPx: inter, unionPx: union,
        iouFixed: +(inter / Math.max(1, union)).toFixed(6),
        iouBaseline: base.wholeBase.iou,
        deltaIouFixed: +((inter / Math.max(1, union)) - base.wholeBase.iou).toFixed(6),
        ...wholeDelta,
        bbox: deltaBBox(base.renderBasePhoto, renderPhoto, A.w, A.h),
      },
      deltaVsBaseline: { perRegion: perRegionDelta },
      overlay: overlayFile.replace(/\\/g, '/'),
      overlayVsBaseline: path.join(outDir, `${view.id}-${c.name}-vs-baseline.png`).replace(/\\/g, '/'),
    };

    result.views[view.id] ||= {
      view,
      camera: { cam: base.cam, scale, ca, cb, pxPerStud: base.pxPerStud, sceneCenter },
      photoMeta: base.photoMeta,
      projectionCheck: {
        method: 'fixed camera from window.brickkit.contextFit() vs auto-framed shot',
        autoVsFixedPixelDiff: base.autoVsFixedPixelDiff,
        passed: base.autoVsFixedPixelDiff === 0,
        anchorsAtBaseline: base.anchorsBase,
      },
      baseline: {
        fixedDigest: base.fixedDigest, autoDigest: base.autoDigest,
        whole: base.wholeBase, regions: base.regionsBase,
        regionsDef: base.regionsDef, rows: base.rows,
        overlay: path.join(outDir, `${view.id}-baseline.png`).replace(/\\/g, '/'),
      },
      candidates: {},
    };
    result.views[view.id].candidates[c.name] = record;
    console.log(`[${view.id}] ${c.name}: iouFixed=${record.whole.iouFixed} (base ${record.whole.iouBaseline}, Δ${record.whole.deltaIouFixed}) addedOn=${wholeDelta.addedOnPhotoPx} addedOff=${wholeDelta.addedOffPhotoPx} removedOn=${wholeDelta.removedOnPhotoPx} removedOff=${wholeDelta.removedOffPhotoPx}`);
  }
  await session.close();
}

// ---------------- Markdown 汇总 ----------------
for (const [vid, v] of Object.entries(result.views)) {
  md.push(`## ${vid}（az=${v.view.az} el=${v.view.el}）`);
  md.push('');
  md.push(`- 固定投影验收：固定相机 vs 自动取景逐像素差 = **${v.projectionCheck.autoVsFixedPixelDiff}**（${v.projectionCheck.passed ? '通过' : '不通过'}）`);
  md.push(`- 相机：center=${JSON.stringify(v.camera.cam.center.map((x) => +x.toFixed(3)))} hw=hh=${v.camera.cam.hw.toFixed(4)}；照片映射 scale=${v.camera.scale.toFixed(4)}，ca=(${v.camera.ca.x.toFixed(2)},${v.camera.ca.y.toFixed(2)})，cb=(${v.camera.cb.x.toFixed(2)},${v.camera.cb.y.toFixed(2)})，px/格=${v.camera.pxPerStud.toFixed(2)}`);
  md.push(`- 照片掩膜：${v.photoMeta.maskPath}，workSize ${v.photoMeta.workSize.join('×')}，degraded=${v.photoMeta.degraded}，frameClipped=${JSON.stringify(v.photoMeta.frameClipped)}`);
  md.push('');
  md.push('### 锚点（未移动机身件；像素坐标为"照片像素帧"）');
  md.push('');
  md.push('| 锚点 | 可见像素 | 基线坐标 | ' + Object.keys(v.candidates).map((n) => `${n} 坐标`).join(' | ') + ' | ' + Object.keys(v.candidates).map((n) => `${n} Δ`).join(' | ') + ' | 自动取景 Δ（反事实，各候选） |');
  md.push('|---|---|---|' + Object.keys(v.candidates).map(() => '---|').join('') + Object.keys(v.candidates).map(() => '---|').join('') + '---|');
  const first = v.projectionCheck.anchorsAtBaseline;
  for (const a of first) {
    const candCols = Object.keys(v.candidates).map((n) => {
      const ca2 = v.candidates[n].anchors.find((x) => x.name === a.name);
      return ca2?.measuredPhotoPx ? `(${ca2.measuredPhotoPx.x}, ${ca2.measuredPhotoPx.y})` : (ca2?.measuredPixels === 0 ? '遮挡' : '—');
    });
    const candDeltas = Object.keys(v.candidates).map((n) => {
      const ca2 = v.candidates[n].anchors.find((x) => x.name === a.name);
      return ca2?.measuredDelta ? `(${ca2.measuredDelta.dx}, ${ca2.measuredDelta.dy})` : '—';
    });
    const autoDeltas = Object.keys(v.candidates).map((n) => {
      const ca2 = v.candidates[n].anchors.find((x) => x.name === a.name);
      return ca2?.autoDelta ? `(${ca2.autoDelta.dx}, ${ca2.autoDelta.dy})` : '—';
    });
    md.push(`| ${a.name} | ${a.measuredPixels} | ${a.measuredPhotoPx ? `(${a.measuredPhotoPx.x}, ${a.measuredPhotoPx.y})` : '遮挡'} | ${candCols.join(' | ')} | ${candDeltas.join(' | ')} | ${autoDeltas.map((d, i) => `${Object.keys(v.candidates)[i]} ${d}`).join('；')} |`);
  }
  md.push('');
  md.push('### 分区（像素数为照片帧；分母 = 列数×行高）');
  md.push('');
  md.push('| 模型 | 区 | 列区间（裁剪列） | 列数×行高 | 实拍前景 | 模型前景 | 区 IoU | 上方漏覆盖 px | 下方多覆盖 px | 上沿均值 Δpx | 下沿均值 Δpx | 翼尖外伸误差 px | 新增落在实拍 | 新增落在背景 | 删除落在实拍 | 删除落在背景 |');
  md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  const rowsDef = [['baseline', v.baseline.regions], ...Object.entries(v.candidates).map(([n, r]) => [n, r.regions])];
  for (const [name, regs] of rowsDef) {
    for (const key of Object.keys(regs)) {
      const r = regs[key];
      const d = r.delta || {};
      md.push(`| ${name} | ${key} | ${r.imageColumns.join('–')}${r.clippedColumns ? `（裁 ${r.clippedColumns}）` : ''} | ${r.columnCount}×${r.rowSpan}=${r.bandArea} | ${r.photoFgPx} | ${r.renderFgPx} | ${r.iou == null ? '—' : r.iou.toFixed(4)}${r.unknown ? ` ⚠${r.unknownReason}` : ''} | ${r.upperUnderPx} | ${r.lowerOverPx} | ${r.meanTopDeltaPx ?? '—'} | ${r.meanBottomDeltaPx ?? '—'} | ${r.tip?.outwardDxPx ?? '—'} | ${d.addedOnPhotoPx ?? '—'} | ${d.addedOffPhotoPx ?? '—'} | ${d.removedOnPhotoPx ?? '—'} | ${d.removedOffPhotoPx ?? '—'} |`);
    }
  }
  md.push('');
  md.push('### 整图');
  md.push('');
  md.push('| 模型 | 固定投影 IoU | 相对基线 ΔIoU | 新增落在实拍 | 新增落在背景 | 删除落在实拍 | 删除落在背景 | 净改善（实拍） | 净恶化（背景） |');
  md.push('|---|---|---|---|---|---|---|---|---|');
  const baseWhole = v.baseline.whole;
  md.push(`| baseline | ${baseWhole.iou.toFixed(4)} | — | — | — | — | — | — | — |`);
  for (const [n, r] of Object.entries(v.candidates)) {
    md.push(`| ${n} | ${r.whole.iouFixed.toFixed(4)} | ${r.whole.deltaIouFixed >= 0 ? '+' : ''}${r.whole.deltaIouFixed.toFixed(4)} | ${r.whole.addedOnPhotoPx} | ${r.whole.addedOffPhotoPx} | ${r.whole.removedOnPhotoPx} | ${r.whole.removedOffPhotoPx} | ${r.whole.netOnPhotoPx >= 0 ? '+' : ''}${r.whole.netOnPhotoPx} | ${r.whole.netOffPhotoPx >= 0 ? '+' : ''}${r.whole.netOffPhotoPx} |`);
  }
  md.push('');
}

fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(result, null, 2));
fs.writeFileSync(path.join(outDir, 'table.md'), md.join('\n') + '\n');

// ---------------- 硬门禁：投影不成立 / 锚点没对齐，就不允许把分区数字当结论 ----------------
const problems = [];
for (const [vid, v] of Object.entries(result.views)) {
  if (v.projectionCheck.autoVsFixedPixelDiff !== 0) {
    problems.push(`${vid}: 固定相机未能复现基线自动取景（逐像素差 ${v.projectionCheck.autoVsFixedPixelDiff}）`);
  }
  for (const [name, c] of Object.entries(v.candidates)) {
    const okAnchors = c.anchors.filter((a) => a.measuredPixels > 0 && a.measuredDelta && a.measuredDelta.dx === 0 && a.measuredDelta.dy === 0);
    if (okAnchors.length < 2) {
      problems.push(`${vid}/${name}: 只有 ${okAnchors.length} 个未移动锚点做到 Δ=(0,0)（要求 ≥2）`);
    }
    for (const a of c.anchors) {
      if (a.analyticDelta && (a.analyticDelta.dx !== 0 || a.analyticDelta.dy !== 0)) {
        problems.push(`${vid}/${name}: 锚点 ${a.name} 的解析坐标发生漂移 ${JSON.stringify(a.analyticDelta)}（未移动件不应漂）`);
      }
    }
  }
}
if (problems.length) {
  console.error('\n[锚点/投影验收失败]\n' + problems.join('\n'));
  process.exit(1);
}
console.log(`\n[anchors] 每个视角每个候选均有 ≥2 个未移动锚点 Δ=(0,0)；固定相机逐像素复现基线取景`);
console.log(`[done] ${path.join(outDir, 'report.json')}`);




