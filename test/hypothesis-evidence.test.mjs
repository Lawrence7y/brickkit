import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { carveVisualHull } from '../src/core/visual-hull.js';
import { scoreHullHypothesis, compareHullEvidence } from '../src/core/convert/hypothesis-evidence.js';

const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const W = 160;
const H = 160;
const GRAY = [186, 186, 186];
const BLUE = [40, 90, 200];
const RED = [200, 50, 40];

// ── 合成照片夹具 ─────────────────────────────────────────────────────────────
// 照片只有两样东西：①手工画在像素框里的**真实轮廓掩膜**（可人工核算，不由被测模块生成）；
// ②按真实几何投影出来的色块 + 零件接缝暗线。相机取自 `carveVisualHull` 的标定（与生产同一口径），
// 因此「照片框 → 世界坐标」的映射对每套候选都只有一份，谁也不能把自己缩放对框。

function rectMask(w, h, [x0, y0, x1, y1]) {
  const m = new Uint8Array(w * h);
  for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++) {
    for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x++) m[y * w + x] = 1;
  }
  return m;
}

/** 把一批零件按深度从远到近铺成色块图（正交画家算法；夹具只用轴对齐机位，投影恒为矩形）。 */
function paintPhoto(parts, grid, cv, { w, h, seam = 0.42 }) {
  const owner = new Int32Array(w * h).fill(-1);
  const order = parts.map((p, i) => {
    const boxes = partBoxes(p, catalog.parts[p.part]);
    let depth = -Infinity;
    for (const b of boxes) {
      const dx = (b.x0 + b.x1) / 2 - cv.cam.cx;
      const dy = ((b.y0 + b.y1) / 2) * PLATE - cv.cam.cy;
      const dz = (b.z0 + b.z1) / 2 - cv.cam.cz;
      depth = Math.max(depth, dx * cv.cam.dir[0] + dy * cv.cam.dir[1] + dz * cv.cam.dir[2]);
    }
    return { i, boxes, depth };
  }).sort((a, b) => a.depth - b.depth || a.i - b.i);
  for (const { i, boxes } of order) {
    for (const b of boxes) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let k = 0; k < 8; k++) {
        const [sx, sy] = grid.projectVoxelToView(
          (k & 1) ? b.x1 : b.x0, ((k & 2) ? b.y1 : b.y0) * PLATE, (k & 4) ? b.z1 : b.z0, cv, (t) => t,
        );
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
      }
      const x0 = Math.max(0, Math.ceil(minX)), x1 = Math.min(w - 1, Math.floor(maxX));
      const y0 = Math.max(0, Math.ceil(minY)), y1 = Math.min(h - 1, Math.floor(maxY));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) owner[y * w + x] = i;
    }
  }
  const mask = new Uint8Array(w * h);
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (owner[i] < 0) continue;
      mask[i] = 1;
      let edge = false;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (owner[ny * w + nx] !== owner[i]) { edge = true; break; }
      }
      const rgb = parts[owner[i]].rgb;
      const k = edge ? seam : 1;
      rgba[i * 4] = rgb[0] * k;
      rgba[i * 4 + 1] = rgb[1] * k;
      rgba[i * 4 + 2] = rgb[2] * k;
      rgba[i * 4 + 3] = 255;
    }
  }
  return { mask, rgba };
}

const camKeyOf = (grid) => grid.colorViews.map((cv) => JSON.stringify({
  min: cv.cam.minXc, max: cv.cam.maxXc, minY: cv.cam.minYc, maxY: cv.cam.maxYc, box: cv.bbox, mode: cv.alignMode,
}));

/**
 * 标定落盘：先用像素框掩膜标定，再按真实几何画照片并换成真实轮廓。
 * 真实轮廓的外轮廓 bbox 与像素框相同 ⇒ 相机映射是不动点（这里逐步迭代并要求收敛）。
 */
function buildScene({ dims, poses, truth, seam }) {
  let views = poses.map((p) => ({
    photoId: p.photoId, az: p.az, el: p.el, roll: 0, w: W, h: H, mask: rectMask(W, H, p.rect),
  }));
  let grid = carveVisualHull(views, dims, { align: 'bbox' });
  let key = camKeyOf(grid);
  let converged = false;
  for (let iter = 0; iter < 4 && !converged; iter++) {
    const painted = views.map((v, i) => paintPhoto(truth, grid, grid.colorViews[i], { w: W, h: H, seam }));
    views = views.map((v, i) => ({ ...v, mask: painted[i].mask, colorImg: painted[i].rgba }));
    grid = carveVisualHull(views, dims, { align: 'bbox' });
    const next = camKeyOf(grid);
    converged = next.join('|') === key.join('|');
    key = next;
  }
  assert.ok(converged, '照片轮廓与标定相机必须收敛到不动点');
  return { grid, views };
}

const score = (parts, scene) => scoreHullHypothesis({ model: { meta: {}, parts }, catalog, grid: scene.grid, views: scene.views });
const viewOf = (result, photoId) => result.views.find((v) => v.photoId === photoId);

// ── 夹具：底座 + 偏在一侧的短墙（左右不对称，正/背方向必须相反）────────────────
const DIR_DIMS = { xStuds: 4, yPlates: 6, zStuds: 4 };
// 底座铺 4 块 2×2（x=2、z=2 各一条真接缝）：实拍里因此始终有可判读的内部砖缝，
// 不会出现「某候选把轮廓挪走后内区变平」这种把缝证据整段丢掉的退化。
const dirBase = [
  { id: 'b1', part: '3003', color: 71, at: [0, 0, 0], rot: 0, step: 1, rgb: GRAY },
  { id: 'b2', part: '3003', color: 71, at: [2, 0, 0], rot: 0, step: 1, rgb: GRAY },
  { id: 'b3', part: '3003', color: 71, at: [0, 0, 2], rot: 0, step: 1, rgb: GRAY },
  { id: 'b4', part: '3003', color: 71, at: [2, 0, 2], rot: 0, step: 1, rgb: GRAY },
];
const dirTruth = [...dirBase, { id: 'w1', part: '3004', color: 71, at: [0, 3, 0], rot: 0, step: 2, rgb: BLUE }];
const dirMirror = [...dirBase, { id: 'w1', part: '3004', color: 71, at: [2, 3, 0], rot: 0, step: 2, rgb: BLUE }];
const dirPoses = [
  { photoId: 'front', az: 0, el: 0, rect: [30, 50, 129, 109] },
  { photoId: 'back', az: 180, el: 0, rect: [30, 50, 129, 109] },
  { photoId: 'top', az: 0, el: 90, rect: [30, 30, 129, 129] },
];

test('正反方向：同一套候选不可能同时契合正面与背面', () => {
  const scene = buildScene({ dims: DIR_DIMS, poses: dirPoses, truth: dirTruth });
  const truth = score(dirTruth, scene);
  const mirror = score(dirMirror, scene);
  assert.equal(truth.ok, true, truth.reason);
  assert.equal(mirror.ok, true, mirror.reason);

  // 真实骨架必须铺满手工轮廓（掩膜就是它自己投出来的）。
  for (const v of truth.views) assert.ok(v.iou > 0.98, `${v.photoId} 应贴合自身轮廓，实得 ${v.iou}`);
  // 正/背互为镜像：偏在 x=0 的短墙在正面看是左半边、在背面看是右半边。
  // 严格左右镜像的候选因此**两个方向都错**——这正是「正反方向不是同一份映射」的证据。
  assert.ok(viewOf(mirror, 'front').iou < 0.7,
    `镜像件在正面必须明显变差（实得 ${viewOf(mirror, 'front').iou}）`);
  assert.ok(viewOf(mirror, 'back').iou < 0.7,
    `镜像件在背面也必须变差（实得 ${viewOf(mirror, 'back').iou}）；若背面反而满分，说明背面用了正面的映射`);

  const backward = compareHullEvidence(truth, mirror);
  assert.equal(backward.preferred, false);
  assert.match(backward.reason, /退化/u);
  // 反过来：正面 + 背面虽然同轴，但顶视（非共线）也独立指认同一边，因此采纳。
  const forward = compareHullEvidence(mirror, truth);
  assert.equal(forward.preferred, true, forward.reason);
  assert.match(forward.reason, /非共线/u);
  assert.ok(viewOf(truth, 'top').edge > viewOf(mirror, 'top').edge, '顶视也是独立证据');
});

// ── 夹具：全宽横墙沿 z 错一格（正视图完全看不见，右侧才有差别）─────────────────
const dirFullWall = [...dirBase, { id: 'w1', part: '3010', color: 71, at: [0, 3, 0], rot: 0, step: 2, rgb: BLUE }];
const dirFullShift = [...dirBase, { id: 'w1', part: '3010', color: 71, at: [0, 3, 1], rot: 0, step: 2, rgb: BLUE }];
const conflictPoses = [
  { photoId: 'front', az: 0, el: 0, rect: [30, 50, 129, 109] },
  { photoId: 'right', az: 90, el: 0, rect: [30, 50, 129, 109] },
];

test('多视角冲突：正视一模一样的候选，只要任一视角退化就否决', () => {
  const scene = buildScene({ dims: DIR_DIMS, poses: conflictPoses, truth: dirFullWall });
  const baseline = score(dirFullWall, scene);
  const shifted = score(dirFullShift, scene);
  assert.equal(baseline.ok, true, baseline.reason);
  assert.equal(shifted.ok, true, shifted.reason);
  assert.ok(Math.abs(viewOf(shifted, 'front').iou - viewOf(baseline, 'front').iou) < 1e-6,
    '沿视线方向的错位在正视图里不可分辨（这正是多视角冲突的成因）');
  assert.ok(viewOf(shifted, 'right').score < viewOf(baseline, 'right').score - 0.05, '右侧必须明显退化');
  const verdict = compareHullEvidence(baseline, shifted);
  assert.equal(verdict.preferred, false);
  assert.match(verdict.reason, /退化/u);
});

// ── 夹具：短墙沿 x 与 z 同时错位（两条非共线视线同时反对）───────────────────
const diagTruth = [...dirBase, { id: 'w1', part: '3004', color: 71, at: [2, 3, 0], rot: 0, step: 2, rgb: BLUE }];
const diagWrong = [...dirBase, { id: 'w1', part: '3004', color: 71, at: [0, 3, 3], rot: 0, step: 2, rgb: BLUE }];
const diagPoses = [
  { photoId: 'front', az: 0, el: 0, rect: [30, 50, 129, 109] },
  { photoId: 'right', az: 90, el: 0, rect: [30, 50, 129, 109] },
  { photoId: 'top', az: 0, el: 90, rect: [30, 30, 129, 129] },
];

test('两条非共线视线支持才采纳；对结果不敏感的视角既不加分也不否决', () => {
  const scene = buildScene({ dims: DIR_DIMS, poses: diagPoses, truth: diagTruth });
  const truth = score(diagTruth, scene);
  const wrong = score(diagWrong, scene);
  assert.equal(truth.ok, true, truth.reason);
  assert.equal(wrong.ok, true, wrong.reason);
  // 顶视只看足迹并集：两块都落在底座 4×4 里，因此顶视对两套候选几乎相同
  // （el=90 会被钳到 89.9，只剩亚像素级的倾角差，不影响结论）。
  assert.ok(Math.abs(viewOf(truth, 'top').iou - viewOf(wrong, 'top').iou) < 0.02, '顶视足迹相同');
  assert.ok(viewOf(truth, 'front').iou > viewOf(wrong, 'front').iou + 0.3, '正视必须明显更好');
  assert.ok(viewOf(truth, 'right').iou > viewOf(wrong, 'right').iou + 0.2, '右侧必须明显更好');
  const verdict = compareHullEvidence(wrong, truth);
  assert.equal(verdict.preferred, true, verdict.reason);
  assert.match(verdict.reason, /非共线/u);
  assert.equal(compareHullEvidence(truth, wrong).preferred, false);
});

// ── 夹具：四面围合的盒子 + 完全看不见的内件 ────────────────────────────────
const BOX_DIMS = { xStuds: 4, yPlates: 4, zStuds: 4 };
const boxShell = [
  { id: 'f1', part: '3020', color: 71, at: [0, 0, 0], rot: 0, step: 1, rgb: GRAY },
  { id: 'f2', part: '3020', color: 71, at: [0, 0, 2], rot: 0, step: 1, rgb: GRAY },
  { id: 'wz0', part: '3010', color: 71, at: [0, 1, 0], rot: 0, step: 2, rgb: GRAY },
  { id: 'wz3', part: '3010', color: 71, at: [0, 1, 3], rot: 0, step: 2, rgb: GRAY },
  { id: 'wx0', part: '3004', color: 71, at: [0, 1, 1], rot: 90, step: 2, rgb: GRAY },
  { id: 'wx3', part: '3004', color: 71, at: [3, 1, 1], rot: 90, step: 2, rgb: GRAY },
];
const boxHidden = [...boxShell, { id: 'h1', part: '3003', color: 4, at: [1, 1, 1], rot: 0, step: 3, rgb: RED }];
const boxPoses = [
  { photoId: 'front', az: 0, el: 0, rect: [30, 60, 129, 99] },
  { photoId: 'right', az: 90, el: 0, rect: [30, 60, 129, 99] },
];

test('不可见内件：藏在闭合盒里的零件投影完全相同，不可能凭空获胜', () => {
  const scene = buildScene({ dims: BOX_DIMS, poses: boxPoses, truth: boxShell });
  const shell = score(boxShell, scene);
  const hidden = score(boxHidden, scene);
  assert.equal(shell.ok, true, shell.reason);
  assert.equal(hidden.ok, true, hidden.reason);
  assert.equal(hidden.score, shell.score, '内件不可见 ⇒ 总分必须逐值相同');
  for (const v of shell.views) {
    const hv = viewOf(hidden, v.photoId);
    assert.equal(hv.iou, v.iou, `${v.photoId} 掩膜相同`);
    assert.equal(hv.edge, v.edge, `${v.photoId} 砖缝相同`);
    assert.equal(hv.score, v.score, `${v.photoId} 分数相同`);
  }
  const tie = compareHullEvidence(shell, hidden);
  assert.equal(tie.preferred, false);
  assert.match(tie.reason, /同分/u);
});

// ── 夹具：同轮廓、不同接缝 ────────────────────────────────────────────────
const SEAM_DIMS = { xStuds: 4, yPlates: 3, zStuds: 2 };
const seamSplit = [
  { id: 's1', part: '3003', color: 71, at: [0, 0, 0], rot: 0, step: 1, rgb: GRAY },
  { id: 's2', part: '3003', color: 71, at: [2, 0, 0], rot: 0, step: 1, rgb: GRAY },
];
const seamWhole = [{ id: 's1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1, rgb: GRAY }];
const seamPoses = [
  { photoId: 'front', az: 0, el: 0, rect: [20, 60, 139, 95] },
  { photoId: 'top', az: 0, el: 90, rect: [20, 40, 139, 119] },
];

test('同轮廓不同接缝：轮廓 IoU 打平，靠内部砖缝决定胜负', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamSplit });
  const split = score(seamSplit, scene);
  const whole = score(seamWhole, scene);
  assert.equal(split.ok, true, split.reason);
  assert.equal(whole.ok, true, whole.reason);

  assert.ok(Math.abs(viewOf(split, 'front').iou - viewOf(whole, 'front').iou) < 1e-6, '轮廓必须逐值相同');
  assert.ok(Math.abs(viewOf(split, 'top').iou - viewOf(whole, 'top').iou) < 1e-6, '顶视轮廓也必须相同');
  // 手工可核算：接缝位置逐像素对上 ⇒ 精确率/召回率都是 1；完全没画缝 ⇒ 0。
  assert.ok(viewOf(split, 'front').edge > 0.9,
    `接缝对齐时应接近满分（实得 ${viewOf(split, 'front').edge}）`);
  assert.equal(viewOf(whole, 'front').edge, 0, '一条内部缝都没有时缝证据必须为 0');
  assert.ok(viewOf(split, 'top').edge > 0.9, '顶视同样要能看见接缝');
  assert.equal(viewOf(whole, 'top').edge, 0);

  const forward = compareHullEvidence(whole, split);
  assert.equal(forward.preferred, true, forward.reason);
  const backward = compareHullEvidence(split, whole);
  assert.equal(backward.preferred, false);
  assert.match(backward.reason, /退化/u);
});

test('多画缝不加分：同轮廓切得更碎只能拉低缝证据', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamSplit });
  const split = score(seamSplit, scene);
  // 同轮廓、切成 4 件：多出 x=1 与 x=3 两条实拍里并不存在的缝。
  const overSeg = score([
    { id: 'a', part: '3004', color: 71, at: [0, 0, 0], rot: 90, step: 1, rgb: GRAY },
    { id: 'b', part: '3004', color: 71, at: [1, 0, 0], rot: 90, step: 1, rgb: GRAY },
    { id: 'c', part: '3004', color: 71, at: [2, 0, 0], rot: 90, step: 1, rgb: GRAY },
    { id: 'd', part: '3004', color: 71, at: [3, 0, 0], rot: 90, step: 1, rgb: GRAY },
  ], scene);
  assert.equal(overSeg.ok, true, overSeg.reason);
  assert.ok(Math.abs(viewOf(overSeg, 'front').iou - viewOf(split, 'front').iou) < 1e-6, '轮廓仍须逐值相同');
  // 手工可核算：三条缝只有中间那条对得上 ⇒ 精确率 1/3、召回率 1 ⇒ F1 = 0.5。
  assert.ok(Math.abs(viewOf(overSeg, 'front').edge - 0.5) < 0.02,
    `多画缝必须按精确率扣分（实得 ${viewOf(overSeg, 'front').edge}，期望≈0.5）`);
  assert.ok(viewOf(overSeg, 'front').edge < viewOf(split, 'front').edge - 0.4);
  const verdict = compareHullEvidence(split, overSeg);
  assert.equal(verdict.preferred, false);
  assert.match(verdict.reason, /退化/u);
});

test('砖缝只标真实零件边界，不按体素画格线', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamWhole });
  const single = score(seamWhole, scene);
  const front = single.projections.find((p) => p.photoId === 'front');
  const cv = scene.grid.colorViews.find((c) => c.photoId === 'front');
  // 单件正视图只有外轮廓：向内收缩 2px 的内区里一条边都不许有。
  const interiorEdgesOf = (proj) => {
    let count = 0;
    for (let y = 2; y < H - 2; y++) {
      for (let x = 2; x < W - 2; x++) {
        const i = y * W + x;
        if (!proj.mask[i] || !proj.edges[i]) continue;
        if (!proj.mask[i - 1] || !proj.mask[i + 1] || !proj.mask[i - W] || !proj.mask[i + W]) continue;
        count++;
      }
    }
    return count;
  };
  assert.equal(interiorEdgesOf(front), 0, '整块零件内部不许出现假缝');
  assert.ok(front.edges.some((e) => e === 1), 'edges 必须至少包含轮廓');

  // 两件拼接时，内区里所有的缝都必须落在手工可核算的那一条竖缝（x=2）上。
  const split = score(seamSplit, scene);
  const p = split.projections.find((q) => q.photoId === 'front');
  const seamX = Math.round(scene.grid.projectVoxelToView(2, 0, 1, cv, (t) => t)[0]);
  let offSeam = 0;
  let onSeam = 0;
  for (let y = 2; y < H - 2; y++) {
    for (let x = 2; x < W - 2; x++) {
      const i = y * W + x;
      if (!p.mask[i] || !p.edges[i]) continue;
      if (!p.mask[i - 1] || !p.mask[i + 1] || !p.mask[i - W] || !p.mask[i + W]) continue;
      if (Math.abs(x - seamX) <= 1) onSeam++;
      else offSeam++;
    }
  }
  assert.ok(onSeam > 20, `接缝像素数应覆盖整条竖缝，实得 ${onSeam}`);
  assert.equal(offSeam, 0, `内区缝像素只许落在 x=${seamX} 这条竖缝上，越界 ${offSeam} 个`);
});

test('不同尺寸不得自动拉齐：小一圈的候选只能拿小一圈的 IoU', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamWhole });
  const full = score(seamWhole, scene);
  const small = score([{ id: 's1', part: '3003', color: 71, at: [1, 0, 0], rot: 0, step: 1, rgb: GRAY }], scene);
  assert.equal(full.ok, true);
  assert.equal(small.ok, true);
  const front = viewOf(full, 'front');
  const smallFront = viewOf(small, 'front');
  assert.ok(front.iou > 0.98, `基准应贴合自身轮廓，实得 ${front.iou}`);
  // 若按候选自身 bbox 重新对框，半宽候选会被拉到 IoU≈1；固定相机下它只覆盖一半。
  assert.ok(smallFront.iou < 0.62, `缩小候选不得被拉齐（实得 ${smallFront.iou}）`);
  assert.ok(smallFront.iou > 0.4, `半宽候选的 IoU 应接近面积比 0.5（实得 ${smallFront.iou}）`);
  assert.equal(compareHullEvidence(full, small).preferred, false);
});

// ── 夹具：只有正/背共线视角 ────────────────────────────────────────────────
const finTruth = [...dirBase, { id: 'f1', part: '3003', color: 71, at: [0, 3, 0], rot: 0, step: 2, rgb: BLUE }];
const finWrong = [...dirBase, { id: 'f1', part: '3003', color: 71, at: [2, 3, 0], rot: 0, step: 2, rgb: BLUE }];
const finPoses = [
  { photoId: 'front', az: 0, el: 0, rect: [30, 50, 129, 109] },
  { photoId: 'back', az: 180, el: 0, rect: [30, 50, 129, 109] },
];

test('共线视角：两条视线同轴时即使都有提升也保留基线', () => {
  const scene = buildScene({ dims: DIR_DIMS, poses: finPoses, truth: finTruth });
  const wrong = score(finWrong, scene);
  const truth = score(finTruth, scene);
  assert.equal(wrong.ok, true, wrong.reason);
  assert.equal(truth.ok, true, truth.reason);
  assert.ok(viewOf(truth, 'front').score > viewOf(wrong, 'front').score + 0.02, '正视图确有提升');
  assert.ok(viewOf(truth, 'back').score > viewOf(wrong, 'back').score + 0.02, '背视图确有提升');
  const verdict = compareHullEvidence(wrong, truth);
  assert.equal(verdict.preferred, false);
  assert.match(verdict.reason, /共线/u);
});

// ── 独立几何回归：可见面朝向 / 遮挡不能靠评分器自己给答案 ────────────────────
// 这两个用例的期望值全部由**正交相机公式**手算：az=0 时 u=x，
// v = cos(el)·(y·?) …这里只用到 el=45、az=0 的一支，见下；与评分器实现无关。

test('斜视整盒：可见折线必须落在近角棱上，不能落到背角', () => {
  // 单个 4×2 砖填满网格盒 x[0,4] y[0,3片=1.2格] z[0,2]，相机 az=0 / el=45（从 +z 上方看）。
  //   v = 0.7071·((y − Y/2) − (z − Z/2))，网格盒 v 范围 = ±0.7071·(Y+Z)/2
  //   近角上沿横棱 (y=Y, z=Z) 的归一化位置 t = Z / (Y + Z) = 2 / 3.2 = 0.625
  //   背角下沿横棱 (y=0, z=0) 的 t = Y / (Y+Z) = 0.375
  const dims = { xStuds: 4, yPlates: 3, zStuds: 2 };
  const rect = [30, 20, 129, 99];
  const truth = [{ id: 'b1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1, rgb: GRAY }];
  const scene = buildScene({ dims, poses: [{ photoId: 'oblique', az: 0, el: 45, rect }], truth });
  const result = score(truth, scene);
  assert.equal(result.ok, true, result.reason);
  const proj = result.projections[0];
  // 只数「四邻都在掩膜内」的边像素：这样轮廓（含六边形上下沿）不会被误当成折线。
  const perRow = new Map();
  for (let y = 1; y < H - 1; y++) {
    let c = 0;
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (!proj.mask[i] || !proj.edges[i]) continue;
      if (!proj.mask[i - 1] || !proj.mask[i + 1] || !proj.mask[i - W] || !proj.mask[i + W]) continue;
      c++;
    }
    if (c > 20) perRow.set(y, c);
  }
  assert.ok(perRow.size > 0, '斜视整盒内部必须出现一条可见折线');
  const creaseY = [...perRow.entries()].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  const nearCorner = rect[1] + (2 / (1.2 + 2)) * (rect[3] - rect[1]);
  const farCorner = rect[1] + (1.2 / (1.2 + 2)) * (rect[3] - rect[1]);
  assert.ok(Math.abs(creaseY - nearCorner) <= 2,
    `折线应落在近角棱 y≈${nearCorner.toFixed(1)}（实得 ${creaseY}）`);
  assert.ok(Math.abs(creaseY - farCorner) > 5,
    `折线不得落到背角 y≈${farCorner.toFixed(1)}（实得 ${creaseY}）——那说明可见面取反了`);
  // 侧棱在 az=0 下是刀口面（零面积），内区不该出现任何竖向折线。
  for (const [y] of perRow) assert.ok(Math.abs(y - creaseY) <= 2, `内区折线只允许出现在一条横线上，多出 y=${y}`);
});

test('互换正背机位：前后重叠件的可见遮挡关系必须跟着翻面', () => {
  // 近件 2 宽贴在 z=1..2，远件 4 宽贴在 z=0..1：正视时近件只在 x<2 挡在远件前面，
  // 因此轮廓内部有一条 x=2 的遮挡接缝；交换前后位置后近件整幅盖住 ⇒ 一条内部缝都没有。
  const dims = { xStuds: 4, yPlates: 3, zStuds: 2 };
  const near = { id: 'near', part: '3004', color: 71, at: [0, 0, 1], rot: 0, step: 1, rgb: GRAY };
  const far = { id: 'far', part: '3010', color: 71, at: [0, 0, 0], rot: 0, step: 1, rgb: GRAY };
  const truth = [far, near];
  const swapped = [
    { id: 'near', part: '3004', color: 71, at: [0, 0, 0], rot: 0, step: 1, rgb: GRAY },
    { id: 'far', part: '3010', color: 71, at: [0, 0, 1], rot: 0, step: 1, rgb: GRAY },
  ];
  const rect = [30, 60, 129, 95];
  const seamCol = (proj) => {
    const cols = new Map();
    for (let x = 1; x < W - 1; x++) {
      let c = 0;
      for (let y = 1; y < H - 1; y++) {
        const i = y * W + x;
        if (!proj.mask[i] || !proj.edges[i]) continue;
        if (!proj.mask[i - 1] || !proj.mask[i + 1] || !proj.mask[i - W] || !proj.mask[i + W]) continue;
        c++;
      }
      if (c > 10) cols.set(x, c);
    }
    if (!cols.size) return null;
    return [...cols.entries()].reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  };
  const expectedCol = rect[0] + (2 / 4) * (rect[2] - rect[0]); // x=2 落在画面正中

  // 正拍：缝在 photoId=front 那一张上。
  const s1 = buildScene({
    dims, truth, poses: [{ photoId: 'front', az: 0, el: 0, rect }, { photoId: 'back', az: 180, el: 0, rect }],
  });
  const t1 = score(truth, s1);
  const w1 = score(swapped, s1);
  assert.equal(t1.ok, true, t1.reason);
  assert.equal(w1.ok, true, w1.reason);
  const col1 = seamCol(t1.projections.find((p) => p.photoId === 'front'));
  assert.ok(col1 !== null && Math.abs(col1 - expectedCol) <= 2,
    `正视的遮挡接缝必须落在 x=${expectedCol}（实得 ${col1}）`);
  assert.equal(viewOf(w1, 'front').edge, 0, '前后互换后正视不该留下任何内部缝');
  assert.ok(viewOf(t1, 'front').edge > viewOf(w1, 'front').edge + 0.4, '缝证据必须明显偏向真解');

  // 把正背机位对调：同一份接缝必须出现在 photoId=back 那一张上，而不是还给 front。
  const s2 = buildScene({
    dims, truth, poses: [{ photoId: 'front', az: 180, el: 0, rect }, { photoId: 'back', az: 0, el: 0, rect }],
  });
  const t2 = score(truth, s2);
  assert.equal(t2.ok, true, t2.reason);
  const col2 = seamCol(t2.projections.find((p) => p.photoId === 'back'));
  assert.ok(col2 !== null && Math.abs(col2 - expectedCol) <= 2,
    `换机位后遮挡接缝必须跟到 back 视角的 x=${expectedCol}（实得 ${col2}）`);
  assert.equal(seamCol(t2.projections.find((p) => p.photoId === 'front')), null,
    '换机位后 front 视角应当看不到这条遮挡缝');
});

// ── 同坐标 ≠ 同一张照片：photoId 找不到标定时不许拿同机位的另一张顶替 ────────
test('视角身份：photoId 对不上就判未标定，绝不按下标换一张同机位照片', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamWhole });
  const [frontView, topView] = scene.views;
  // 反例：ghost 的机位与已标定的 top 完全一致，但它自己没有任何标定条目。
  const ghost = { photoId: 'ghost', az: topView.az, el: topView.el, roll: 0, w: W, h: H, mask: frontView.mask, colorImg: frontView.colorImg };
  const result = scoreHullHypothesis({ model: { parts: seamWhole }, catalog, grid: scene.grid, views: [frontView, ghost] });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.views.length, 1, '只允许剩下的那张真照片参与评分');
  assert.equal(result.views[0].photoId, 'front');
  assert.deepEqual(result._skipped, [{ photoId: 'ghost', reason: 'uncalibrated' }]);
  assert.equal(result.projections.length, 1);

  // 正例：老数据没有 photoId，按下标取同姿态的标定视图仍可用（合成夹具/历史格式）。
  const legacy = scene.views.map((v) => ({ ...v, photoId: null }));
  const legacyResult = scoreHullHypothesis({ model: { parts: seamWhole }, catalog, grid: scene.grid, views: legacy });
  assert.equal(legacyResult.ok, true, legacyResult.reason);
  assert.equal(legacyResult.views.length, scene.views.length, '缺 photoId 时仍按同序同姿态标定');
});

test('视角重复：同一张照片出现两次即判不可用，不当成两条独立视线', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamWhole });
  const duplicated = [scene.views[0], { ...scene.views[1], photoId: scene.views[0].photoId }];
  const result = scoreHullHypothesis({ model: { parts: seamWhole }, catalog, grid: scene.grid, views: duplicated });
  assert.equal(result.ok, false);
  assert.match(result.reason, /重复/u);
});

// ── compare 的证据一致性守卫（纯函数，用手工构造的结果直测契约）─────────────────
function fakeResult({ score, views, skipped = [], reliable = true, dir, cam = [0, 1, 2] }) {
  const detail = views.map((v, i) => ({
    photoId: v.photoId,
    score: v.score,
    iou: v.iou,
    edge: v.edge ?? v.score,
    dir: (dir && dir[i]) || [0, 0, 1],
    az: 0,
    el: 0,
    edgeReliable: reliable,
    cam,
  }));
  return {
    ok: true,
    score,
    views: views.map((v) => ({ photoId: v.photoId, iou: v.iou, edge: v.edge ?? v.score, score: v.score })),
    projections: views.map((v) => ({
      photoId: v.photoId, w: 8, h: 8, mask: new Uint8Array(64), edges: new Uint8Array(64),
    })),
    _viewDetail: detail,
    _skipped: skipped,
    _mean: score,
    _worst: score,
    _overflow: 0,
    _parts: 1,
  };
}

test('compare 守卫：缺证据不能靠降权变成优势，四类不一致一律保留基线', () => {
  const A = [0, 0, 1];
  const B = [1, 0, 0];
  const base = fakeResult({
    score: 0.6,
    views: [{ photoId: 'front', iou: 0.6, score: 0.6 }, { photoId: 'right', iou: 0.6, score: 0.6 }],
    dir: [A, B],
  });
  // 正例：同一组视角、同一相机、缝证据都可用，两个视角都变好 ⇒ 采纳。
  const better = fakeResult({
    score: 0.75,
    views: [{ photoId: 'front', iou: 0.75, score: 0.75 }, { photoId: 'right', iou: 0.75, score: 0.75 }],
    dir: [A, B],
  });
  assert.equal(compareHullEvidence(base, better).preferred, true);

  // 反例一：候选在 front 丢掉了缝证据（只算 IoU），绝不能因此拿分。
  const lostEdge = fakeResult({
    score: 0.75,
    views: [{ photoId: 'front', iou: 0.75, score: 0.75 }, { photoId: 'right', iou: 0.75, score: 0.75 }],
    dir: [A, B],
  });
  lostEdge._viewDetail[0].edgeReliable = false;
  const reasonEdge = compareHullEvidence(base, lostEdge);
  assert.equal(reasonEdge.preferred, false);
  assert.match(reasonEdge.reason, /砖缝证据可用性/u);

  // 反例二：候选偷偷少了一条必需视角（跳过集不同）⇒ 不许胜出。
  const dropped = fakeResult({
    score: 0.75,
    views: [{ photoId: 'front', iou: 0.75, score: 0.75 }, { photoId: 'right', iou: 0.75, score: 0.75 }],
    dir: [A, B],
    skipped: [{ photoId: 'top', reason: 'empty-mask' }],
  });
  const reasonSkip = compareHullEvidence(base, dropped);
  assert.equal(reasonSkip.preferred, false);
  assert.match(reasonSkip.reason, /被跳过的视角/u);

  // 反例三：候选按自己的框重新标定（相机指纹不同）⇒ 拒绝。
  const reframed = fakeResult({
    score: 0.75,
    views: [{ photoId: 'front', iou: 0.75, score: 0.75 }, { photoId: 'right', iou: 0.75, score: 0.75 }],
    dir: [A, B],
    cam: [0, 1, 2.5],
  });
  const reasonCam = compareHullEvidence(base, reframed);
  assert.equal(reasonCam.preferred, false);
  assert.match(reasonCam.reason, /标定相机/u);

  // 反例四：同名视角的视线方向对不上（两张不同照片用了同一个 id）⇒ 拒绝。
  const turned = fakeResult({
    score: 0.75,
    views: [{ photoId: 'front', iou: 0.75, score: 0.75 }, { photoId: 'right', iou: 0.75, score: 0.75 }],
    dir: [[0, 0, -1], B],
  });
  const reasonDir = compareHullEvidence(base, turned);
  assert.equal(reasonDir.preferred, false);
  assert.match(reasonDir.reason, /方向/u);

  // 反例五：同一结果里出现重复视角 ⇒ 连比较都无法成立。
  const dup = fakeResult({
    score: 0.75,
    views: [{ photoId: 'front', iou: 0.75, score: 0.75 }, { photoId: 'front', iou: 0.75, score: 0.75 }],
    dir: [A, B],
  });
  assert.equal(compareHullEvidence(base, dup).preferred, false);
});

// ── 缺图 / 空掩膜 / 低对比 ─────────────────────────────────────────────────
test('缺彩色图时不用中性值冒充缝证据：该视角只按掩膜计分', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamSplit });
  const bare = scene.views.map((v) => ({ ...v, colorImg: null }));
  const grid = carveVisualHull(bare, SEAM_DIMS, { align: 'bbox' });
  for (const cv of grid.colorViews) cv.colorImg = null;
  const result = scoreHullHypothesis({ model: { parts: seamSplit }, catalog, grid, views: bare });
  assert.equal(result.ok, true, result.reason);
  for (const v of result.views) {
    assert.equal(v.edge, 0.5, '无彩色图时缝读数取中性值');
    assert.equal(v.score, v.iou, '缝证据不可判读时不得参与计分');
  }
  for (const d of result._viewDetail) assert.equal(d.edgeReliable, false);
});

test('低对比（平涂无接缝）照片不给缝加权', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamWhole });
  const flatViews = scene.views.map((v) => {
    const rgba = new Uint8ClampedArray(v.colorImg);
    for (let i = 0; i < v.mask.length; i++) {
      if (!v.mask[i]) continue;
      rgba[i * 4] = 150; rgba[i * 4 + 1] = 150; rgba[i * 4 + 2] = 150; rgba[i * 4 + 3] = 255;
    }
    return { ...v, colorImg: rgba };
  });
  // 相机不变（掩膜未改），照片换成平涂：连标定视图里的色图一并换掉。
  const grid = carveVisualHull(flatViews, SEAM_DIMS, { align: 'bbox' });
  const result = scoreHullHypothesis({ model: { parts: seamSplit }, catalog, grid, views: flatViews });
  assert.equal(result.ok, true, result.reason);
  for (const d of result._viewDetail) assert.equal(d.edgeReliable, false, '平涂照片没有可判读的缝');
  for (const v of result.views) assert.equal(v.score, v.iou);
});

test('空掩膜 / 缺视角 / 缺相机都如实拒绝', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamWhole });
  const emptyViews = scene.views.map((v) => ({ ...v, mask: new Uint8Array(W * H) }));
  const emptyGrid = carveVisualHull(emptyViews, SEAM_DIMS, { align: 'bbox' });
  for (let i = 0; i < emptyViews.length; i++) emptyGrid.colorViews[i].mask = emptyViews[i].mask;
  const none = scoreHullHypothesis({ model: { parts: seamWhole }, catalog, grid: emptyGrid, views: emptyViews });
  assert.equal(none.ok, false);
  assert.match(none.reason, /没有任何视角/u);

  const noCam = scoreHullHypothesis({
    model: { parts: seamWhole }, catalog, grid: { xStuds: 4, yPlates: 3, zStuds: 2 }, views: scene.views,
  });
  assert.equal(noCam.ok, false);
  assert.match(noCam.reason, /相机|标定/u);

  assert.equal(scoreHullHypothesis({ model: { parts: seamWhole }, catalog, grid: scene.grid, views: [] }).ok, false);
  assert.equal(scoreHullHypothesis({ model: { parts: [] }, catalog, grid: scene.grid, views: scene.views }).ok, false);
});

test('异常预算：视角数 / 零件数超上限时判不可用，而不是悄悄少算', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamWhole });
  const manyViews = Array.from({ length: 13 }, (_, i) => ({ ...scene.views[i % scene.views.length], photoId: `v${i}` }));
  const tooManyViews = scoreHullHypothesis({ model: { parts: seamWhole }, catalog, grid: scene.grid, views: manyViews });
  assert.equal(tooManyViews.ok, false);
  assert.match(tooManyViews.reason, /预算/u);

  const manyParts = Array.from({ length: 4001 }, (_, i) => ({
    id: `p${i}`, part: '3005', color: 71, at: [0, 0, 0], rot: 0, step: 1,
  }));
  const tooManyParts = scoreHullHypothesis({ model: { parts: manyParts }, catalog, grid: scene.grid, views: scene.views });
  assert.equal(tooManyParts.ok, false);
  assert.match(tooManyParts.reason, /预算/u);

  const unknown = scoreHullHypothesis({
    model: { parts: [{ id: 'x', part: 'not-a-part', at: [0, 0, 0] }] }, catalog, grid: scene.grid, views: scene.views,
  });
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /目录外/u);
});

test('回包形状：分数有限、公开 views 不带视线方向、projections 与照片同尺度', () => {
  const scene = buildScene({ dims: SEAM_DIMS, poses: seamPoses, truth: seamSplit });
  const result = score(seamSplit, scene);
  assert.equal(result.ok, true);
  assert.ok(Number.isFinite(result.score) && result.score >= 0 && result.score <= 1);
  assert.equal(result.views.length, scene.views.length);
  assert.equal(result.projections.length, scene.views.length);
  for (const v of result.views) {
    assert.deepEqual(Object.keys(v).sort(), ['edge', 'iou', 'photoId', 'score']);
    for (const k of ['iou', 'edge', 'score']) {
      assert.ok(Number.isFinite(v[k]) && v[k] >= 0 && v[k] <= 1, `${v.photoId}.${k} 必须是 0..1 有限数`);
    }
  }
  for (const p of result.projections) {
    assert.equal(p.mask.length, W * H);
    assert.equal(p.edges.length, W * H);
    assert.ok(p.mask instanceof Uint8Array && p.edges instanceof Uint8Array);
  }
  // 方向只放在非公开字段里，调用方不得外泄到 summary。
  assert.ok(result._viewDetail.every((d) => Array.isArray(d.dir) && d.dir.length === 3));
  assert.equal(compareHullEvidence(result, result).preferred, false, '同一结果自比必须是同分');
});
