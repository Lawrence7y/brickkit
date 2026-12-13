/**
 * Phase 21-B 测试：`tools/round-colors.mjs`（逐圆板多视角颜色恢复）。
 *
 * ── 夹具是什么（也说明它**不是**什么）──────────────────────────────────────────
 *  · **真实目录**：零件几何来自 `catalog/parts.json`（`4073` / `3004` / `3005`），颜色来自
 *    `catalog/colors.json`（真实色号与真实 hex），没有任何自造色值。
 *  · **真实标定**：相机来自 `carveVisualHull(..., {align:'bbox'})`，与生产同一份
 *    `projectVoxelToView` 闭包；每台相机只锚一次（用首次成图的轮廓 bbox 显式钉死），
 *    并核对第二版照片的轮廓 bbox 与锚框相差 ≤ 1px。因此「照片 → 世界」的映射对红/蓝/…
 *    只有一份，被测模块不能自己另算一套投影。
 *  · **真实遮挡**：成图是**逐像素深度缓冲**（每个像素取沿 −cam.dir 最近的零件多盒），不是画家
 *    算法糊色块；零件之间还画 2px 暗接缝、俯视机位给圆件画中央凸点高光。
 *  · **不是**：圆形外轮廓成像。掩膜按零件多盒足迹生成（圆形轮廓会让 bbox 锚逐轮缩 4%，标定
 *    永不收敛）。所以这里的正例只证明**取样点选择 / 遮挡剔除 / 判色聚合 / 跨视角裁决**这条链，
 *    不证明「圆形轮廓本身能被识别」，也不证明真实照片的曝光与阴影分布。
 *
 * ── 覆盖的场景 ────────────────────────────────────────────────────────────────
 * 正例（多视角非共线一致、黑色 0 合法、不同分色各自恢复）／错误（视角互相矛盾、透明叠加造成的
 * 混色、物理不合格）／无信息（无彩色图、无 colorViews、全遮挡、分辨率不足、方向缺失）／
 * 边界（共线机位、单视角、保留件与邻件遮挡、凸点高光与零件缝、输入不可变与确定性）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { carveVisualHull } from '../src/core/visual-hull.js';
import { estimateRoundColors } from '../tools/round-colors.mjs';

const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const colorTable = JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors;

const W = 160;
const H = 160;

/** 真实目录色号的 sRGB（照片里零件的「观测色」就是它，不掺任何自造色）。 */
function rgbOf(id) {
  const n = parseInt(colorTable[id].hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rectMask(w, h, [x0, y0, x1, y1]) {
  const m = new Uint8Array(w * h);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * w + x] = 1;
  return m;
}

const studPixels = new Set();

/**
 * 逐像素深度缓冲光栅化：每个像素取沿 −cam.dir 最近的零件多盒（`partBoxes`），在零件缝上画
 * 2px 暗线（`seam`），并在俯视机位给圆件画中央凸点（`studRgb`）。
 */
function paintPhoto(grid, cv, parts, { w = W, h = H, seam = 0.55, studRgb = null } = {}) {
  const owner = new Int32Array(w * h).fill(-1);
  const depth = new Float64Array(w * h).fill(-Infinity);
  const dir = cv.cam.dir;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const def = catalog.parts[p.part];
    assert.ok(def, `夹具：目录里必须有 ${p.part}`);
    const round = def.kind === 'round' && def.size[0] === def.size[1] && (p.rot ?? 0) === 0;
    for (const b of partBoxes(p, def)) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let k = 0; k < 8; k++) {
        const [sx, sy] = grid.projectVoxelToView(
          (k & 1) ? b.x1 : b.x0, ((k & 2) ? b.y1 : b.y0) * PLATE, (k & 4) ? b.z1 : b.z0, cv, (t) => t);
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
      }
      const centreDepth = ((b.x0 + b.x1) / 2) * dir[0]
        + ((b.y0 + b.y1) / 2) * PLATE * dir[1]
        + ((b.z0 + b.z1) / 2) * dir[2];
      for (let y = Math.max(0, Math.ceil(minY)); y <= Math.min(h - 1, Math.floor(maxY)); y++) {
        for (let x = Math.max(0, Math.ceil(minX)); x <= Math.min(w - 1, Math.floor(maxX)); x++) {
          const idx = y * w + x;
          if (centreDepth <= depth[idx]) continue;
          depth[idx] = centreDepth;
          owner[idx] = i;
        }
      }
    }
    if (studRgb && round && Math.abs(dir[1]) > 0.5) {
      const [sx, sz] = def.size;
      const cxw = p.at[0] + sx / 2;
      const czw = p.at[2] + sz / 2;
      const yTop = (p.at[1] + def.h) * PLATE;
      const [cxp, cyp] = grid.projectVoxelToView(cxw, yTop, czw, cv, (t) => t);
      const [exp] = grid.projectVoxelToView(cxw + 0.3 * sx, yTop, czw, cv, (t) => t);
      const [, eyp] = grid.projectVoxelToView(cxw, yTop, czw + 0.3 * sz, cv, (t) => t);
      const rx = Math.max(0.5, Math.abs(exp - cxp));
      const ry = Math.max(0.5, Math.abs(eyp - cyp));
      for (let y = Math.max(0, Math.floor(cyp - ry)); y <= Math.min(h - 1, Math.ceil(cyp + ry)); y++) {
        for (let x = Math.max(0, Math.floor(cxp - rx)); x <= Math.min(w - 1, Math.ceil(cxp + rx)); x++) {
          const idx = y * w + x;
          if (owner[idx] !== i) continue;
          if (((x - cxp) / rx) ** 2 + ((y - cyp) / ry) ** 2 > 1) continue;
          studPixels.add(idx);
        }
      }
    }
  }
  const mask = new Uint8Array(w * h);
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const o = owner[idx];
      if (o < 0) continue;
      mask[idx] = 1;
      let edge = false;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (owner[ny * w + nx] !== o) { edge = true; break; }
      }
      const isStud = studPixels.has(idx);
      const rgb = isStud ? studRgb : parts[o].rgb;
      const k = (!isStud && edge) ? seam : 1;
      rgba[idx * 4] = rgb[0] * k;
      rgba[idx * 4 + 1] = rgb[1] * k;
      rgba[idx * 4 + 2] = rgb[2] * k;
      rgba[idx * 4 + 3] = 255;
    }
  }
  studPixels.clear();
  return { mask, rgba };
}

function foregroundBBox(mask, w = W, h = H) {
  let minX = w, maxX = -1, minY = h, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return maxX < 0 ? null : { minX, maxX, minY, maxY };
}

/**
 * 真标定 + 真照片：① 像素框掩膜粗标定 → ② 用首版轮廓 bbox 把相机钉死 → ③ 用钉死的相机再拍
 * 一版（这版就是测试用的照片），并核对轮廓 bbox 与锚框相差 ≤ 1px。
 */
function buildScene({ dims, poses, parts, w = W, h = H, seam = 0.55, studRgb = null }) {
  const shoot = (g, vs) => vs.map((v, i) => paintPhoto(g, g.colorViews[i], parts, { w, h, seam, studRgb }));
  let views = poses.map((p) => ({
    photoId: p.photoId, az: p.az, el: p.el, roll: 0, w, h, mask: rectMask(w, h, p.rect),
  }));
  let grid = carveVisualHull(views, dims, { align: 'bbox' });
  const first = shoot(grid, views);
  views = views.map((v, i) => ({ ...v, mask: first[i].mask, bbox: foregroundBBox(first[i].mask, w, h) }));
  for (const v of views) assert.ok(v.bbox, `夹具：${v.photoId} 首版照片必须有前景`);
  grid = carveVisualHull(views, dims, { align: 'bbox' });
  const second = shoot(grid, views);
  for (let i = 0; i < views.length; i++) {
    const box = foregroundBBox(second[i].mask, w, h);
    assert.ok(box, `夹具：${views[i].photoId} 第二版照片必须有前景`);
    for (const k of ['minX', 'maxX', 'minY', 'maxY']) {
      assert.ok(Math.abs(box[k] - views[i].bbox[k]) <= 1,
        `夹具：${views[i].photoId} 的 ${k} 与锚框必须自洽（相差 ${Math.abs(box[k] - views[i].bbox[k])}px）`);
    }
  }
  views = views.map((v, i) => ({ ...v, mask: second[i].mask, colorImg: second[i].rgba }));
  grid = carveVisualHull(views, dims, { align: 'bbox' });
  return { grid, views, dims, parts };
}

// ─────────────────────────── 场景 ────────────────────────────

const POSES_PLATE = [
  { photoId: 'front', az: 0, el: 0, rect: [30, 60, 129, 99] },
  { photoId: 'right', az: 90, el: 0, rect: [30, 60, 129, 99] },
  { photoId: 'top', az: 0, el: 90, rect: [30, 30, 129, 129] },
];

const round = (id, color, at, extra = {}) => ({
  id, part: '4073', color, at, rot: 0, step: 1, rgb: rgbOf(color), ...extra,
});

const SCENES = new Map();
function scene(key, build) {
  if (!SCENES.has(key)) SCENES.set(key, build());
  return SCENES.get(key);
}

/** 1×2 板拆成两颗圆板（前视 + 俯视两台非共线相机）。 */
const pairScene = () => scene('pair', () => buildScene({
  dims: { xStuds: 2, yPlates: 1, zStuds: 1 },
  poses: [POSES_PLATE[0], POSES_PLATE[2]],
  parts: [round('a', 1, [0, 0, 0]), round('b', 14, [1, 0, 0])],
  studRgb: [255, 255, 255],
}));

const estimate = (s, { addedIds, model, candidate, physical, grid } = {}) => {
  const parts = model || s.parts;
  return estimateRoundColors({
    model: { parts },
    catalog,
    grid: grid || s.grid,
    candidate: candidate || {
      id: 'cand-1',
      kind: 'round',
      model: { parts },
      removedIds: ['p0'],
      addedIds: addedIds || parts.filter((p) => p.part === '4073').map((p) => p.id),
      physical: physical || { valid: true, reasons: [] },
    },
  });
};

const partOf = (result, id) => {
  const hit = result.parts.find((p) => p.id === id);
  assert.ok(hit, `结果里必须有新增件 ${id} 的一行`);
  return hit;
};
const viewOf = (part, photoId) => part.views.find((v) => v.photoId === photoId);

// ─────────────────────────── 正例 ────────────────────────────

test('P21B.1 两块普通板拆成两颗圆板：颜色各自独立恢复，两台非共线机位一致才 supported', () => {
  const s = pairScene();
  const result = estimate(s, { addedIds: ['a', 'b'] });
  assert.equal(result.parts.length, 2, '每个新增 id 恰好一行');
  for (const id of ['a', 'b']) {
    const part = partOf(result, id);
    assert.notEqual(part.color, null, `${id} 有可靠像素就必须给色号`);
    assert.ok(Object.hasOwn(colorTable, String(part.color)), `${id} 的色号必须在真实目录里`);
    assert.equal(part.supported, true, `${id} 应被两台非共线机位支持；实得 ${part.reason}`);
    assert.ok(part.confidence > 0.5, `${id} 的置信度应高于 0.5，实得 ${part.confidence}`);
    assert.equal(part.material, 'unconfirmed', '材质永远只报 unconfirmed');
    // evidence 是真实 photoId，且至少两条（不同 photoId）
    assert.ok(part.evidence.length >= 2, `${id} 至少要两条不同 photoId 的正面证据`);
    for (const pid of part.evidence) {
      assert.ok(s.grid.colorViews.some((v) => v.photoId === pid), `evidence 里的 ${pid} 必须是真实机位`);
    }
    for (const v of part.views) {
      assert.ok(Number.isInteger(v.pixels), `${v.photoId} 必须报有效像素数`);
      assert.ok(['supports', 'weak', 'unusable', 'contradicts'].includes(v.state),
        `${v.photoId} 的 state 非法：${v.state}`);
    }
  }
  assert.equal(partOf(result, 'a').color, 1, '第一颗必须是观测到的 Blue 1');
  assert.equal(partOf(result, 'b').color, 14, '第二颗必须是观测到的 Yellow 14');
  assert.notEqual(partOf(result, 'a').color, partOf(result, 'b').color,
    '同一次替换产生的两颗圆板绝不能被合并成同一个颜色');
});

test('P21B.2 黑色 0 是合法色号（不当假值），灰色与白色也按观测给', () => {
  const s = scene('fourColors', () => buildScene({
    dims: { xStuds: 2, yPlates: 1, zStuds: 2 },
    poses: POSES_PLATE,
    parts: [
      round('black', 0, [0, 0, 0]),
      round('grey', 71, [1, 0, 0]),
      round('white', 15, [0, 0, 1]),
      round('orange', 25, [1, 0, 1]),
    ],
    studRgb: [255, 255, 255],
    seam: 0.25,
  }));
  const result = estimate(s);
  assert.equal(partOf(result, 'black').color, 0, 'Black 0 必须原样返回，不能被当成"没判出来"');
  assert.equal(typeof partOf(result, 'black').color, 'number', '色号必须是数字，而不是 truthy 假值判断的产物');
  assert.equal(partOf(result, 'grey').color, 71);
  assert.equal(partOf(result, 'white').color, 15);
  assert.equal(partOf(result, 'orange').color, 25);
  // 4 颗各自独立判色 ⇒ 4 个不同色号，没有谁把谁带偏
  const colors = result.parts.map((p) => p.color);
  assert.equal(new Set(colors).size, 4, '四颗不同色的圆板必须给出四个不同色号');
});

test('P21B.3 不默认"原颜色等于观测"：候选件自带 color 全写 71，观测是 1/14 ⇒ 输出必须是 1/14', () => {
  const s = pairScene();
  // 候选里的每一颗都自称 71（浅蓝灰），观测却是蓝与黄：只要它照抄候选色就必然错。
  const parts = s.parts.map((p) => ({ ...p, color: 71 }));
  const result = estimate(s, { model: parts, addedIds: ['a', 'b'] });
  assert.equal(partOf(result, 'a').color, 1, '必须报观测到的蓝，而不是候选自带的 71');
  assert.equal(partOf(result, 'b').color, 14, '必须报观测到的黄，而不是候选自带的 71');
  assert.notEqual(partOf(result, 'a').color, 71);
});

test('P21B.4 同一几何换一种分色 ⇒ 结果跟着观测走（不按编号/位置特化）', () => {
  const a = pairScene();
  const flipped = scene('pairFlipped', () => buildScene({
    dims: { xStuds: 2, yPlates: 1, zStuds: 1 },
    poses: [POSES_PLATE[0], POSES_PLATE[2]],
    parts: [round('a', 4, [0, 0, 0]), round('b', 1, [1, 0, 0])],
    studRgb: [255, 255, 255],
  }));
  const first = estimate(a, { addedIds: ['a', 'b'] });
  const swapped = estimate(flipped, { addedIds: ['a', 'b'], model: flipped.parts });
  assert.deepEqual([partOf(first, 'a').color, partOf(first, 'b').color], [1, 14]);
  assert.deepEqual([partOf(swapped, 'a').color, partOf(swapped, 'b').color], [4, 1],
    '几何一模一样、只换了颜色，判色就必须跟着照片变');
});

test('P21B.5 凸点高光与 2px 零件缝都在取样点之外：正例仍逐色命中且 d1=0', () => {
  const s = pairScene();
  const result = estimate(s, { addedIds: ['a', 'b'] });
  for (const id of ['a', 'b']) {
    const part = partOf(result, id);
    for (const v of part.views) {
      if (v.state !== 'supports') continue;
      assert.ok(v.pixels >= 6, `${id}/${v.photoId} 的可靠视角应有 ≥6 个有效像素，实得 ${v.pixels}`);
      assert.ok(v.d1 <= 2, `${id}/${v.photoId} 的观测应几乎精确落在所报色号上，d1=${v.d1}`);
      assert.ok(v.gap >= 10, `${id}/${v.photoId} 的次优色差距应足够大，gap=${v.gap}`);
    }
  }
});

// ─────────────────────────── 遮挡 ────────────────────────────

test('P21B.6 保留件盖住顶面：俯视被剔成 unusable/occluded，绝不把砖的红当成圆板的色', () => {
  // 3004 是 2×1 的砖（`size:[2,1]`）：横跨两颗圆板，正好把它们的顶面全盖住。
  const s = scene('roofed', () => buildScene({
    dims: { xStuds: 2, yPlates: 4, zStuds: 1 },
    poses: POSES_PLATE,
    parts: [
      round('a', 1, [0, 0, 0]),
      round('b', 14, [1, 0, 0]),
      { id: 'roof', part: '3004', color: 4, at: [0, 1, 0], rot: 0, step: 2, rgb: rgbOf(4) },
    ],
  }));
  const result = estimate(s, { addedIds: ['a'] });
  const part = partOf(result, 'a');
  const top = viewOf(part, 'top');
  assert.equal(top.state, 'unusable', `被砖盖住的俯视必须是 unusable，实得 ${top.state}`);
  assert.equal(top.reason, 'occluded', '必须明确报"被遮挡"而不是"没像素"');
  assert.ok(top.occluded >= 4, `被遮挡的采样点必须被数出来，实得 ${top.occluded}`);
  assert.notEqual(part.color, 4, '绝不能把压在上面的红砖颜色当成圆板的颜色');
  // 侧视仍能看到这颗圆板的侧面
  const front = viewOf(part, 'front');
  assert.ok(front.pixels > 0, '俯视被挡不代表侧视没信息');
});

test('P21B.7 邻件互相遮挡：挡住的圆板只给建议，且不串色到邻件', () => {
  const s = scene('fourOccluding', () => buildScene({
    dims: { xStuds: 2, yPlates: 1, zStuds: 2 },
    poses: POSES_PLATE,
    parts: [
      round('backLeft', 1, [0, 0, 0]),
      round('backRight', 14, [1, 0, 0]),
      round('frontLeft', 71, [0, 0, 1]),
      round('frontRight', 0, [1, 0, 1]),
    ],
  }));
  const result = estimate(s);
  const back = partOf(result, 'backLeft');
  assert.equal(back.color, 1, '被邻件挡住侧面的那颗仍应按俯视观测给蓝');
  assert.equal(back.supported, false, '只剩单机位 ⇒ 只能作未支持建议');
  assert.ok(back.reason.includes('single-view') || back.reason.includes('no-reliable-view'), back.reason);
  assert.equal(back.weak, true, '弱证据必须标出来');
  const frontRight = partOf(result, 'frontRight');
  assert.equal(frontRight.color, 0);
  assert.equal(frontRight.supported, true, '三机位都看得见的那颗必须 supported');
  for (const p of result.parts) {
    for (const v of p.views) {
      if (v.state !== 'supports') continue;
      assert.equal(v.color, p.color, '支持所选色号的视角必须真的一票投给它');
    }
  }
});

test('P21B.8 三面围死 ⇒ color=null，且逐视角都记着"被遮挡"', () => {
  const s = scene('hidden', () => buildScene({
    dims: { xStuds: 3, yPlates: 4, zStuds: 3 },
    poses: [
      { photoId: 'front', az: 0, el: 0, rect: [30, 40, 129, 119] },
      { photoId: 'right', az: 90, el: 0, rect: [30, 40, 129, 119] },
      { photoId: 'top', az: 0, el: 90, rect: [30, 30, 129, 129] },
    ],
    parts: [
      round('target', 1, [1, 0, 1]),
      ...[[0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 0, 1], [2, 0, 1], [0, 0, 2], [1, 0, 2], [2, 0, 2]]
        .map(([x, y, z], i) => ({ id: `w${i}`, part: '3005', color: 71, at: [x, y, z], rot: 0, step: 2, rgb: rgbOf(71) })),
      { id: 'lid', part: '3005', color: 0, at: [1, 1, 1], rot: 0, step: 3, rgb: rgbOf(0) },
    ],
  }));
  const part = partOf(estimate(s, { addedIds: ['target'] }), 'target');
  assert.equal(part.color, null, '没有任何可靠像素时必须 color=null，不许猜');
  assert.equal(part.supported, false);
  assert.equal(part.confidence, 0);
  assert.deepEqual(part.evidence, []);
  assert.equal(part.views.length, 3, '三个视角都要留下一行');
  for (const v of part.views) {
    assert.equal(v.state, 'unusable', `${v.photoId} 应被挡死`);
    assert.equal(v.reason, 'occluded', `${v.photoId} 应明确报遮挡`);
    assert.ok(v.occluded >= 4, `${v.photoId} 的遮挡采样点数应被记录`);
    assert.equal(v.color, null);
  }
});

// ─────────────────────────── 冲突 / 弱证据 ────────────────────────────

test('P21B.9 两台非共线可靠机位各咬定不同色号 ⇒ color=null + 冲突明细，不搞多数票', () => {
  const s = scene('conflict', () => buildScene({
    dims: { xStuds: 2, yPlates: 1, zStuds: 1 },
    poses: [POSES_PLATE[0], POSES_PLATE[2]],
    parts: [round('a', 1, [0, 0, 0]), round('b', 14, [1, 0, 0])],
    studRgb: [255, 255, 255],
  }));
  // 只把俯视那张照片里 'a' 的观测改成红（模拟一对互相矛盾的照片，不是模型特化）。
  const topIdx = s.grid.colorViews.findIndex((v) => v.photoId === 'top');
  assert.ok(topIdx >= 0);
  const wrong = s.parts.map((p) => (p.id === 'a' ? { ...p, rgb: rgbOf(4) } : p));
  const repainted = paintPhoto(s.grid, s.grid.colorViews[topIdx], wrong, { studRgb: [255, 255, 255] });
  s.grid.colorViews[topIdx].colorImg = repainted.rgba;
  s.grid.colorViews[topIdx].mask = repainted.mask;

  const part = partOf(estimate(s, { addedIds: ['a'] }), 'a');
  assert.equal(part.color, null, '强反证下不许给出颜色');
  assert.equal(part.supported, false);
  assert.ok(part.reason.includes('view-conflict'), part.reason);
  assert.ok(part.conflict, '必须给出可追溯的冲突明细');
  assert.deepEqual(part.conflict.colors, [1, 4], '冲突双方的两个色号都要列出来');
  assert.deepEqual(part.conflict.photoIds.slice().sort(), ['front', 'top']);
  const front = viewOf(part, 'front');
  const top = viewOf(part, 'top');
  assert.equal(front.state, 'supports');
  assert.equal(top.state, 'contradicts', '反对方视角必须是 contradicts，不能悄悄算成支持');
  assert.equal(front.color, 1);
  assert.equal(top.color, 4);
});

test('P21B.10 共线两机位不能互相验证 ⇒ supported=false，但保留建议色', () => {
  const s = scene('collinear', () => buildScene({
    dims: { xStuds: 2, yPlates: 1, zStuds: 1 },
    poses: [
      { photoId: 'front', az: 0, el: 0, rect: [30, 60, 129, 99] },
      { photoId: 'back', az: 180, el: 0, rect: [30, 60, 129, 99] },
    ],
    parts: [round('a', 1, [0, 0, 0]), round('b', 14, [1, 0, 0])],
  }));
  const dirs = s.grid.colorViews.map((v) => v.cam.dir);
  assert.ok(Math.abs(dirs[0][0] * dirs[1][0] + dirs[0][1] * dirs[1][1] + dirs[0][2] * dirs[1][2]) > 0.9,
    '夹具必须真的是共线机位');
  const part = partOf(estimate(s, { addedIds: ['a'] }), 'a');
  assert.equal(part.supported, false, '共线机位不得算作两票独立证据');
  assert.ok(part.reason.includes('collinear'), part.reason);
  assert.equal(part.color, 1, '仍然可以给出未支持的建议色');
  assert.ok(part.confidence <= 0.45, '建议色的置信度必须压低');
});

test('P21B.11 单视角 ⇒ 只作未支持建议（color 可非空，supported 必须 false）', () => {
  const s = scene('single', () => buildScene({
    dims: { xStuds: 2, yPlates: 1, zStuds: 1 },
    poses: [POSES_PLATE[0]],
    parts: [round('a', 2, [0, 0, 0]), round('b', 14, [1, 0, 0])],
  }));
  const part = partOf(estimate(s, { addedIds: ['a'] }), 'a');
  assert.equal(part.color, 2);
  assert.equal(part.supported, false);
  assert.equal(part.weak, true);
  assert.ok(part.reason.includes('single-view'), part.reason);
  assert.deepEqual(part.evidence, ['front']);
});

// ─────────────────────────── 透明材质 ────────────────────────────

test('P21B.12 白色同 Trans Clear 的歧义：判色可以支持，但绝不给透明材质的确认', () => {
  const s = scene('whiteGrey', () => buildScene({
    dims: { xStuds: 2, yPlates: 1, zStuds: 1 },
    poses: [POSES_PLATE[0], POSES_PLATE[2]],
    parts: [round('white', 15, [0, 0, 0]), round('grey', 71, [1, 0, 0])],
  }));
  const result = estimate(s);
  const white = partOf(result, 'white');
  assert.equal(white.color, 15, '颜色本身仍然可以判为 White 15');
  assert.equal(white.supported, true, '两台非共线机位一致，颜色层面可以支持');
  assert.equal(white.transparentAmbiguity, true, 'White 与 Trans Clear 的 RGB 不可区分，必须记录歧义');
  assert.equal(white.material, 'unconfirmed', '材质永远不确认');
  assert.ok(white.reason.includes('不给透明材质的确认'), white.reason);
  assert.equal(Object.hasOwn(white, 'transparent'), false, '不得凭空多一个"是透明件"的字段');
  assert.equal(Object.hasOwn(white, 'isTransparent'), false);

  const grey = partOf(result, 'grey');
  assert.equal(grey.color, 71);
  assert.equal(grey.transparentAmbiguity, false, '浅蓝灰离任何透明色号都远，不该乱标歧义');
  assert.ok(white.confidence < grey.confidence, '有材质歧义时置信度必须被压低');
});

test('P21B.13 半透明件叠在浅色底上的混色观测 ⇒ 判不出色号（color=null），不瞎给', () => {
  // Trans Red 半透明叠在 White 上：观测是混色，RGB 无法反推它是"红"还是"粉"还是"透明"。
  const blend = [223, 135, 127];
  const s = scene('blend', () => buildScene({
    dims: { xStuds: 2, yPlates: 1, zStuds: 1 },
    poses: [POSES_PLATE[0], POSES_PLATE[2]],
    parts: [
      { id: 'blend', part: '4073', color: 36, at: [0, 0, 0], rot: 0, step: 1, rgb: blend },
      round('solid', 14, [1, 0, 0]),
    ],
  }));
  const result = estimate(s, { addedIds: ['blend', 'solid'] });
  const part = partOf(result, 'blend');
  assert.equal(part.color, null, '混色观测不能反推成一个目录色号');
  assert.equal(part.supported, false);
  assert.equal(part.material, 'unconfirmed');
  assert.notEqual(part.color, 36, '绝不能因为候选件自称 Trans Red 就报 Trans Red');
  // 旁边的实色件不受影响
  assert.equal(partOf(result, 'solid').color, 14);
});

// ─────────────────────────── 无信息 / 错误输入 ────────────────────────────

test('P21B.14 没有彩色图 / 没有 colorViews ⇒ color=null，不退回任何默认色', () => {
  const s = pairScene();
  // 注意：`projectVoxelToView` 在 VoxelGrid 上是 **non-enumerable**，展开运算符会把它丢掉，
  // 所以这里用原型链造替身，而不是 `{ ...s.grid }`（否则测的就不是「没有彩色图」而是「没有投影」）。
  const withViews = (list) => Object.create(s.grid, { colorViews: { value: list } });
  const noImg = withViews(s.grid.colorViews.map((v) => ({ ...v, colorImg: null })));
  const a = estimate(s, { addedIds: ['a'], grid: noImg });
  assert.equal(partOf(a, 'a').color, null);
  assert.equal(partOf(a, 'a').supported, false);
  assert.ok(partOf(a, 'a').reason.includes('no-usable-pixels'), partOf(a, 'a').reason);

  const none = withViews([]);
  const b = estimate(s, { addedIds: ['a'], grid: none });
  assert.equal(partOf(b, 'a').color, null);
  assert.equal(partOf(b, 'a').reason, 'grid-has-no-colorViews');

  const noGrid = estimateRoundColors({
    model: { parts: s.parts }, catalog,
    candidate: { id: 'x', kind: 'round', model: { parts: s.parts }, removedIds: ['p0'], addedIds: ['a'], physical: { valid: true, reasons: [] } },
  });
  assert.equal(partOf(noGrid, 'a').color, null, '没有 grid 时不许猜');
  assert.ok(partOf(noGrid, 'a').reason.length > 0);
});

test('P21B.15 分辨率不足（远景小掩膜）⇒ 视角 unusable resolution-too-low，color=null', () => {
  const s = scene('lowres', () => buildScene({
    dims: { xStuds: 4, yPlates: 1, zStuds: 1 },
    poses: [
      { photoId: 'front', az: 0, el: 0, rect: [70, 76, 79, 81] },
      { photoId: 'top', az: 0, el: 90, rect: [70, 70, 79, 79] },
    ],
    parts: [0, 1, 2, 3].map((i) => round(`r${i}`, 1, [i, 0, 0])),
  }));
  const result = estimate(s);
  for (const p of result.parts) {
    assert.equal(p.color, null, `${p.id} 在 2px 宽的投影上不许报色号`);
    assert.equal(p.supported, false);
    assert.ok(p.views.every((v) => v.state === 'unusable'), `${p.id} 的所有视角都应 unusable`);
    assert.ok(p.views.some((v) => v.reason === 'resolution-too-low'), `${p.id} 必须报分辨率不足`);
  }
});

test('P21B.16 非圆件 / 未登记件 / 物理不合格：都不给色，也不冒充照片支持', () => {
  const s = pairScene();
  const notRound = estimateRoundColors({
    model: { parts: s.parts }, catalog, grid: s.grid,
    candidate: {
      id: 'x', kind: 'round', model: { parts: s.parts }, removedIds: ['p0'],
      addedIds: ['roof'], physical: { valid: true, reasons: [] },
    },
  });
  const partsWithBrick = [...s.parts, { id: 'roof', part: '3004', color: 4, at: [0, 1, 0], rot: 0, step: 2 }];
  const brick = estimateRoundColors({
    model: { parts: partsWithBrick }, catalog, grid: s.grid,
    candidate: {
      id: 'x', kind: 'round', model: { parts: partsWithBrick }, removedIds: ['p0'],
      addedIds: ['roof'], physical: { valid: true, reasons: [] },
    },
  });
  assert.equal(partOf(notRound, 'roof').color, null, '未登记件不许给色');
  assert.equal(partOf(notRound, 'roof').reason, 'added-part-missing');
  assert.equal(partOf(brick, 'roof').color, null, '非 1×1 圆板的新增件不许给色');
  assert.equal(partOf(brick, 'roof').reason, 'not-round-1x1-plate');

  const invalid = estimate(s, { addedIds: ['a'], physical: { valid: false, reasons: ['collision: a↔b'] } });
  const part = partOf(invalid, 'a');
  assert.equal(part.color, null, '物理不合格不得给色（更不得算照片支持）');
  assert.equal(part.supported, false);
  assert.ok(part.reason.includes('physics-invalid'), part.reason);
  assert.ok(part.views.length > 0, '逐视角估计仍要留在 views 里供离线诊断');
});

test('P21B.17 缺 cam.dir 的视角一律 unusable，绝不靠猜方向凑非共线', () => {
  const s = pairScene();
  const crippled = Object.create(s.grid, {
    colorViews: {
      value: s.grid.colorViews.map((v, i) => (i === 0 ? { ...v, cam: { ...v.cam, dir: undefined } } : v)),
    },
  });
  const part = partOf(estimate(s, { addedIds: ['a'], grid: crippled }), 'a');
  const broken = part.views[0];
  assert.equal(broken.state, 'unusable');
  assert.equal(broken.reason, 'view-has-no-cam-dir');
  assert.equal(part.supported, false, '剩下一台机位不足以支持');
  assert.equal(part.color, 1, '仍可给出建议色');
});

test('P21B.18 每个新增 id 恰好一行；重复 id 去重；空 addedIds 返回空表', () => {
  const s = pairScene();
  const dup = estimate(s, { addedIds: ['a', 'a', 'b'] });
  assert.equal(dup.parts.length, 2);
  assert.deepEqual(dup.parts.map((p) => p.id), ['a', 'b']);
  const empty = estimateRoundColors({
    model: { parts: s.parts }, catalog, grid: s.grid,
    candidate: { id: 'x', kind: 'round', model: { parts: s.parts }, removedIds: ['p0'], addedIds: [], physical: { valid: true, reasons: [] } },
  });
  assert.deepEqual(empty.parts, []);
});

// ─────────────────────────── 不变性 / 确定性 ────────────────────────────

test('P21B.19 入参不可变 + 逐位确定性（同一输入跑两次结果完全相同）', () => {
  const s = pairScene();
  const snapshotGrid = () => JSON.stringify({
    views: s.grid.colorViews.map((v) => ({
      id: v.photoId,
      dir: v.cam.dir,
      mask: Array.from(v.mask),
      img: Array.from(v.colorImg),
    })),
  });
  const before = snapshotGrid();
  const partsBefore = JSON.stringify(s.parts);

  const freeze = (o, seen = new Set()) => {
    if (!o || typeof o !== 'object' || seen.has(o)) return o;
    seen.add(o);
    for (const key of Object.keys(o)) freeze(o[key], seen);
    return Object.freeze(o);
  };
  const parts = s.parts.map((p) => ({ ...p }));
  const candidate = {
    id: 'frozen', kind: 'round', model: { parts }, removedIds: ['p0'],
    addedIds: ['a', 'b'], physical: { valid: true, reasons: [] },
  };
  freeze(parts);
  freeze(candidate);

  const first = estimateRoundColors({ model: { parts }, candidate, catalog, grid: s.grid });
  const second = estimateRoundColors({ model: { parts }, candidate, catalog, grid: s.grid });
  assert.deepEqual(first, second, '同一输入必须逐位可复现');
  assert.equal(snapshotGrid(), before, 'grid.colorViews 的掩膜/彩色图/相机被改写就是违约');
  assert.equal(JSON.stringify(s.parts), partsBefore, 'model.parts 被改写就是违约');
  assert.equal(partOf(first, 'a').color, 1);
  assert.equal(partOf(first, 'b').color, 14);
});

test('P21B.20 某一机位抛错不得伪装成"弃权"：记 view-error，其余机位照常判色', () => {
  const s = pairScene();
  // 注错：只让 `top` 这台机位的投影抛错，`front` 保持真实投影。
  const broken = Object.create(s.grid, {
    projectVoxelToView: {
      value: (x, y, z, view, round) => {
        if (view?.photoId === 'top') throw new Error('boom');
        return s.grid.projectVoxelToView(x, y, z, view, round);
      },
    },
  });
  const part = partOf(estimate(s, { addedIds: ['a'], grid: broken }), 'a');
  const top = viewOf(part, 'top');
  const front = viewOf(part, 'front');
  assert.equal(top.state, 'unusable');
  assert.ok(top.reason.startsWith('view-error'), `抛错必须原样记成 view-error，实得 ${top.reason}`);
  assert.ok(top.reason.includes('boom'), '抛错信息必须可追溯');
  assert.equal(front.state, 'supports', '没有抛错的那台照常工作');
  assert.equal(part.color, 1, '一台机位出错不等于整件判不出来');
  assert.equal(part.supported, false, '少一台机位就只剩一条证据，不得算支持');
  assert.ok(part.reason.includes('view-error'), '弱证据里必须点名出错的那台机位，不能悄悄变成弃权');
});

test('P21B.21 错误输入与真实缺证据的 reason 互不相同（谁都不能冒充谁）', () => {
  const s = pairScene();
  const hidden = scene('hidden', () => buildScene({
    dims: { xStuds: 3, yPlates: 4, zStuds: 3 },
    poses: [
      { photoId: 'front', az: 0, el: 0, rect: [30, 40, 129, 119] },
      { photoId: 'right', az: 90, el: 0, rect: [30, 40, 129, 119] },
      { photoId: 'top', az: 0, el: 90, rect: [30, 30, 129, 129] },
    ],
    parts: [
      round('target', 1, [1, 0, 1]),
      ...[[0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 0, 1], [2, 0, 1], [0, 0, 2], [1, 0, 2], [2, 0, 2]]
        .map(([x, y, z], i) => ({ id: `w${i}`, part: '3005', color: 71, at: [x, y, z], rot: 0, step: 2, rgb: rgbOf(71) })),
      { id: 'lid', part: '3005', color: 0, at: [1, 1, 1], rot: 0, step: 3, rgb: rgbOf(0) },
    ],
  }));
  const noImg = Object.create(s.grid, { colorViews: { value: s.grid.colorViews.map((v) => ({ ...v, colorImg: null })) } });
  const noViews = Object.create(s.grid, { colorViews: { value: [] } });
  const lowres = scene('lowres', () => buildScene({
    dims: { xStuds: 4, yPlates: 1, zStuds: 1 },
    poses: [
      { photoId: 'front', az: 0, el: 0, rect: [70, 76, 79, 81] },
      { photoId: 'top', az: 0, el: 90, rect: [70, 70, 79, 79] },
    ],
    parts: [0, 1, 2, 3].map((i) => round(`r${i}`, 1, [i, 0, 0])),
  }));
  const brickModel = [...s.parts, { id: 'brick', part: '3004', color: 4, at: [0, 1, 0], rot: 0, step: 2 }];

  const cases = {
    '缺少新增件': estimate(s, { addedIds: ['nope'] }),
    '非 1×1 圆板': estimateRoundColors({
      model: { parts: brickModel }, catalog, grid: s.grid,
      candidate: { id: 'x', kind: 'round', model: { parts: brickModel }, removedIds: ['p0'], addedIds: ['brick'], physical: { valid: true, reasons: [] } },
    }),
    '物理不合格': estimate(s, { addedIds: ['a'], physical: { valid: false, reasons: ['collision'] } }),
    '没有 colorViews': estimate(s, { addedIds: ['a'], grid: noViews }),
    '没有彩色图': estimate(s, { addedIds: ['a'], grid: noImg }),
    '被实物挡死': estimate(hidden, { addedIds: ['target'], model: hidden.parts }),
    '分辨率不足': estimate(lowres),
  };
  const rows = {};
  for (const [label, result] of Object.entries(cases)) {
    const id = Object.keys(cases).indexOf(label) === 0 ? 'nope'
      : label === '非 1×1 圆板' ? 'brick'
        : label === '被实物挡死' ? 'target'
          : label === '分辨率不足' ? 'r0' : 'a';
    const part = partOf(result, id);
    assert.equal(part.color, null, `${label} 一律不许给色`);
    assert.equal(part.supported, false, `${label} 一律不许声称支持`);
    assert.ok(part.reason.length > 0, `${label} 必须给出非空 reason`);
    rows[label] = part.reason;
  }
  const codes = Object.entries(rows).map(([label, reason]) => [label, reason.split(/[:：；(\s]/)[0]]);
  const byCode = new Map();
  for (const [label, code] of codes) {
    if (!byCode.has(code)) byCode.set(code, []);
    byCode.get(code).push(label);
  }
  // "没有彩色图" 与 "被实物挡死" 都表达「真的没有可用像素」，但前者在 reason 里点名弱证据，
  // 后者在 views[] 里逐视角写 occluded —— 两者必须能区分，不能都说成一句"没证据"。
  const collisions = [...byCode.entries()].filter(([, labels]) => labels.length > 1)
    .filter(([code]) => code !== 'no-usable-pixels');
  assert.deepEqual(collisions, [], '不同故障类型的 reason 代号不许撞车');
  assert.ok(rows['缺少新增件'].includes('added-part-missing'));
  assert.ok(rows['非 1×1 圆板'].includes('not-round-1x1-plate'));
  assert.ok(rows['物理不合格'].includes('physics-invalid'));
  assert.ok(rows['没有 colorViews'].includes('grid-has-no-colorViews'));
  assert.ok(rows['被实物挡死'].includes('no-usable-pixels'));
  assert.ok(rows['分辨率不足'].includes('resolution-too-low'));
  // 被挡死的件必须逐视角留着 occluded，不靠一句 reason 掩盖
  const target = partOf(cases['被实物挡死'], 'target');
  assert.ok(target.views.every((v) => v.reason === 'occluded'), '每个视角都要写明被遮挡');
});
