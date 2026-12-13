// Phase 19-B：`tools/multilayer-evidence.mjs` 的内存合成光栅夹具测试。
//
// 全部数据均在内存中合成：用真实 3D 投影（含 PLATE = 0.4 格/片换算）、前景掩膜与光栅窄暗缝
// 检验跨层水平缝、竖缝、约束区分度、反证否决、遮挡、共线、无数据、物理无效、确定性与入参不变性。
// 不读磁盘、不读 out/、不读参考模型或任何评分标签。

import test from 'node:test';
import assert from 'node:assert/strict';
import { PLATE } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { selectMultilayer } from '../tools/multilayer-evidence.mjs';

// ───────────────────────── 最小精选目录与零件构造器 ─────────────────────────

const CATALOG = Object.freeze({
  parts: Object.freeze({
    '3001': Object.freeze({ kind: 'brick', size: [4, 2], h: 3 }),
    '3003': Object.freeze({ kind: 'brick', size: [2, 2], h: 3 }),
    '3004': Object.freeze({ kind: 'brick', size: [2, 1], h: 3 }),
    '3005': Object.freeze({ kind: 'brick', size: [1, 1], h: 3 }),
    '3020': Object.freeze({ kind: 'plate', size: [4, 2], h: 1 }),
    '3022': Object.freeze({ kind: 'plate', size: [2, 2], h: 1 }),
    '3023': Object.freeze({ kind: 'plate', size: [2, 1], h: 1 }),
    '3024': Object.freeze({ kind: 'plate', size: [1, 1], h: 1 }),
    '3039': Object.freeze({ kind: 'slope', size: [2, 2], h: 3 }),
  }),
});

const mkPart = (id, part, at, color = 4, rot = 0) => ({ id, part, at, color, rot });

function mkCandidate(id, baseline, removedIds, addedParts, extra = {}) {
  const rm = new Set(removedIds);
  const parts = baseline.parts.filter((p) => !rm.has(p.id)).concat(addedParts);
  return {
    id,
    kind: 'multilayer',
    model: { format: 'brickbuild', parts },
    removedIds: [...removedIds],
    addedIds: addedParts.map((p) => p.id),
    physical: extra.physical ?? { valid: true, reasons: [] },
    crossLayer: extra.crossLayer ?? true,
    ...extra,
  };
}

// ───────────────────────── 内存正交/斜视 3D 相机与光栅窄缝绘制 ─────────────────────────

function norm3(v) {
  const n = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / n, v[1] / n, v[2] / n];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * 构造真实正交 3D 投影相机（`y` 为世界格单位 = 片 × PLATE），自动渲染给定体素盒的外轮廓掩膜、
 * 积木表面底色，并在朝向相机的外露面上光栅化指定 3D 窄暗缝线段（抗锯齿高斯暗谷）。
 */
function renderSyntheticView({
  photoId,
  dir,
  box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 },
  w = 240,
  h = 200,
  scale = 35,
  baseRgb = [196, 62, 52],
  seamLines = [],
  seamDepth = 0.55,
  seamSigmaPx = 0.85,
  rgba = false,
}) {
  const d = norm3(dir);
  const worldUp = Math.abs(d[1]) > 0.95 ? [0, 0, -1] : [0, 1, 0];
  const uAxis = norm3(cross3(worldUp, d));
  const vAxis = norm3(cross3(d, uAxis));

  const cx = (box.x0 + box.x1) / 2;
  const cy = ((box.y0 + box.y1) * PLATE) / 2;
  const cz = (box.z0 + box.z1) / 2;

  const project = (vx, vy, vz) => {
    const dx = vx - cx, dy = vy - cy, dz = vz - cz;
    const u = w / 2 + dot3([dx, dy, dz], uAxis) * scale;
    const v = h / 2 - dot3([dx, dy, dz], vAxis) * scale;
    return [u, v];
  };

  // 将长方体 8 个角点投影求 2D 凸包/边界框（对平视与顶视严格为矩形；斜视用精确多面体投影覆盖）
  const faces = [
    { normal: [0, 0, 1], corners: [[box.x0, box.y0 * PLATE, box.z1], [box.x1, box.y0 * PLATE, box.z1], [box.x1, box.y1 * PLATE, box.z1], [box.x0, box.y1 * PLATE, box.z1]] },
    { normal: [0, 0, -1], corners: [[box.x1, box.y0 * PLATE, box.z0], [box.x0, box.y0 * PLATE, box.z0], [box.x0, box.y1 * PLATE, box.z0], [box.x1, box.y1 * PLATE, box.z0]] },
    { normal: [1, 0, 0], corners: [[box.x1, box.y0 * PLATE, box.z1], [box.x1, box.y0 * PLATE, box.z0], [box.x1, box.y1 * PLATE, box.z0], [box.x1, box.y1 * PLATE, box.z1]] },
    { normal: [-1, 0, 0], corners: [[box.x0, box.y0 * PLATE, box.z0], [box.x0, box.y0 * PLATE, box.z1], [box.x0, box.y1 * PLATE, box.z1], [box.x0, box.y1 * PLATE, box.z0]] },
    { normal: [0, 1, 0], corners: [[box.x0, box.y1 * PLATE, box.z1], [box.x1, box.y1 * PLATE, box.z1], [box.x1, box.y1 * PLATE, box.z0], [box.x0, box.y1 * PLATE, box.z0]] },
    { normal: [0, -1, 0], corners: [[box.x0, box.y0 * PLATE, box.z0], [box.x1, box.y0 * PLATE, box.z0], [box.x1, box.y0 * PLATE, box.z1], [box.x0, box.y0 * PLATE, box.z1]] },
  ];

  const stride = rgba ? 4 : 3;
  const mask = new Uint8Array(w * h);
  const colorImg = new Uint8Array(w * h * stride);
  colorImg.fill(255);

  const pointInQuad = (px, py, q) => {
    let pos = 0, neg = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      const cr = (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
      if (cr > 1e-6) pos++;
      else if (cr < -1e-6) neg++;
    }
    return pos === 0 || neg === 0;
  };

  const visQuads = [];
  for (const f of faces) {
    if (dot3(f.normal, d) <= 1e-6) continue;
    visQuads.push(f.corners.map(([x, y, z]) => project(x, y, z)));
  }

  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      if (visQuads.some((q) => pointInQuad(px, py, q))) {
        const p = py * w + px;
        mask[p] = 1;
        const idx = p * stride;
        colorImg[idx] = baseRgb[0];
        colorImg[idx + 1] = baseRgb[1];
        colorImg[idx + 2] = baseRgb[2];
        if (rgba) colorImg[idx + 3] = 255;
      }
    }
  }

  // 在朝向相机的外露面上绘制亚像素抗锯齿窄暗缝（高斯暗谷）
  const distToSegment = (px, py, a, b) => {
    const abx = b[0] - a[0], aby = b[1] - a[1];
    const len2 = abx * abx + aby * aby;
    if (!(len2 > 1e-9)) return Math.hypot(px - a[0], py - a[1]);
    const t = Math.max(0, Math.min(1, ((px - a[0]) * abx + (py - a[1]) * aby) / len2));
    return Math.hypot(px - (a[0] + abx * t), py - (a[1] + aby * t));
  };

  for (const line of seamLines) {
    if (line.normal && dot3(line.normal, d) < 0.35) continue;
    const p0 = project(...line.from);
    const p1 = project(...line.to);
    const sigma = line.sigmaPx ?? seamSigmaPx;
    const depth = line.depth ?? seamDepth;
    const pad = Math.ceil(sigma * 3.5);
    const minX = Math.max(0, Math.floor(Math.min(p0[0], p1[0]) - pad));
    const maxX = Math.min(w - 1, Math.ceil(Math.max(p0[0], p1[0]) + pad));
    const minY = Math.max(0, Math.floor(Math.min(p0[1], p1[1]) - pad));
    const maxY = Math.min(h - 1, Math.ceil(Math.max(p0[1], p1[1]) + pad));
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const p = py * w + px;
        if (!mask[p]) continue;
        const dist = distToSegment(px, py, p0, p1);
        const atten = depth * Math.exp(-(dist * dist) / (2 * sigma * sigma));
        if (atten < 0.005) continue;
        const idx = p * stride;
        const factor = Math.max(0.05, 1 - atten);
        colorImg[idx] = Math.round(colorImg[idx] * factor);
        colorImg[idx + 1] = Math.round(colorImg[idx + 1] * factor);
        colorImg[idx + 2] = Math.round(colorImg[idx + 2] * factor);
      }
    }
  }

  return { photoId, w, h, mask, colorImg, cam: { dir: d }, project };
}

/** 生成给定水平面 `yPlate` 在盒子四面侧壁上的 3D 接缝线段列表。 */
function horizontalBoxSeams(yPlate, box = { x0: 0, x1: 4, z0: 0, z1: 2 }) {
  const y = yPlate * PLATE;
  return [
    { normal: [0, 0, 1], from: [box.x0, y, box.z1], to: [box.x1, y, box.z1] },
    { normal: [0, 0, -1], from: [box.x0, y, box.z0], to: [box.x1, y, box.z0] },
    { normal: [1, 0, 0], from: [box.x1, y, box.z0], to: [box.x1, y, box.z1] },
    { normal: [-1, 0, 0], from: [box.x0, y, box.z0], to: [box.x0, y, box.z1] },
  ];
}

/** 生成竖直面 `xPlane` 在盒子前后侧面与顶面上的 3D 接缝线段列表。 */
function verticalXBoxSeams(xPlane, y0Plate, y1Plate, box = { z0: 0, z1: 2 }, includeTop = true) {
  const y0 = y0Plate * PLATE, y1 = y1Plate * PLATE;
  const lines = [
    { normal: [0, 0, 1], from: [xPlane, y0, box.z1], to: [xPlane, y1, box.z1] },
    { normal: [0, 0, -1], from: [xPlane, y0, box.z0], to: [xPlane, y1, box.z0] },
  ];
  if (includeTop) {
    lines.push({ normal: [0, 1, 0], from: [xPlane, y1, box.z0], to: [xPlane, y1, box.z1] });
  }
  return lines;
}

function buildGrid(model, views, dims = { xStuds: 6, yPlates: 8, zStuds: 6 }) {
  const grid = new VoxelGrid(dims);
  for (const part of model.parts) {
    const def = CATALOG.parts[part.part];
    for (const b of partBoxes(part, def)) {
      for (let y = Math.ceil(b.y0 - 1e-6); y < Math.floor(b.y1 + 1e-6); y++) {
        for (let z = Math.ceil(b.z0 - 1e-6); z < Math.floor(b.z1 + 1e-6); z++) {
          for (let x = Math.ceil(b.x0 - 1e-6); x < Math.floor(b.x1 + 1e-6); x++) {
            grid.set(x, y, z, 1);
          }
        }
      }
    }
  }
  grid.colorViews = views;
  grid.projectVoxelToView = (vx, vy, vz, view, round = Math.round) => view.project(vx, vy, vz).map(round);
  return grid;
}

// ───────────────────────── 正例测试 ─────────────────────────

test('正例 1：砖拆三板跨层水平窄缝在两张非共线光栅图上正确选中', () => {
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const cand = mkCandidate('split-3-plates', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);

  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const seamLines = [...horizontalBoxSeams(1, box), ...horizontalBoxSeams(2, box)];
  const views = [
    renderSyntheticView({ photoId: 'v_front', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'v_right', dir: [1, 0, 0], box, seamLines, rgba: true }),
  ];
  const grid = buildGrid(baseline, views);

  const out = selectMultilayer({ model: baseline, catalog: CATALOG, grid, candidates: [cand] });
  assert.equal(out.selectedId, 'split-3-plates');
  assert.equal(out.rows.length, 1);
  const [row] = out.rows;
  assert.equal(row.id, 'split-3-plates');
  assert.equal(row.eligible, true);
  assert.equal(row.reason, 'supported');
  assert.equal(row.crossLayer, true);
  assert.ok(Number.isFinite(row.score) && row.score > 0.5 && row.score <= 1);
  assert.equal(row.evidence.newHorizontal, 2);
  assert.equal(row.evidence.newVertical, 0);
  assert.equal(row.evidence.supportedGroups, 2);
  assert.equal(row.evidence.independentViews, 2);
  assert.deepEqual(row.evidence.constraints, { occupancyEqual: true, colorEqual: true, studsEqual: true });
  // 校验可 JSON 序列化且不携带像素/网格/模型
  const json = JSON.stringify(out);
  assert.deepEqual(JSON.parse(json), out);
  assert.ok(!json.includes('colorImg') && !json.includes('mask') && !json.includes('"parts"'));
});

test('正例 2：跨层水平缝高度移位（砖+板 → 板+砖），正确高度胜出而错误高度被否决', () => {
  // 基线：下砖 y=0..3 + 上板 y=3..4（原缝在 y=3）
  const baseline = {
    format: 'brickbuild',
    parts: [mkPart('b0', '3001', [0, 0, 0]), mkPart('p3', '3020', [0, 3, 0])],
  };
  // 候选 A（正确）：下板 y=0..1 + 上砖 y=1..4（新缝在 y=1，原缝 y=3 消失）
  const candCorrect = mkCandidate('shift-to-y1', baseline, ['b0', 'p3'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('b1', '3001', [0, 1, 0]),
  ]);
  // 候选 B（错误高度）：全拆四板（多了 y=2 和 y=3 缝）
  const candWrong = mkCandidate('all-4-plates', baseline, ['b0', 'p3'], [
    mkPart('q0', '3020', [0, 0, 0]),
    mkPart('q1', '3020', [0, 1, 0]),
    mkPart('q2', '3020', [0, 2, 0]),
    mkPart('q3', '3020', [0, 3, 0]),
  ]);

  const box = { x0: 0, x1: 4, y0: 0, y1: 4, z0: 0, z1: 2 };
  // 照片中仅在 y=1 有真实水平窄暗缝，y=2、y=3 均平坦
  const seamLines = horizontalBoxSeams(1, box);
  const views = [
    renderSyntheticView({ photoId: 'cam_a', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'cam_b', dir: [1, 0, 0], box, seamLines }),
  ];
  const grid = buildGrid(baseline, views);

  const out = selectMultilayer({
    model: baseline,
    catalog: CATALOG,
    grid,
    candidates: [candWrong, candCorrect],
  });
  assert.equal(out.selectedId, 'shift-to-y1');
  assert.equal(out.rows.length, 2);
  assert.equal(out.rows[0].id, 'all-4-plates');
  assert.equal(out.rows[0].eligible, false);
  assert.equal(out.rows[0].reason, 'new-seam-flat-refuted');
  assert.equal(out.rows[0].score, 0);
  assert.equal(out.rows[1].id, 'shift-to-y1');
  assert.equal(out.rows[1].eligible, true);
  assert.equal(out.rows[1].evidence.newHorizontal, 1);
  assert.equal(out.rows[1].evidence.goneHorizontal, 1);
  assert.equal(out.rows[1].evidence.supportedGroups, 2);
});

test('正例 3：兼顾竖缝，且同质对比度下跨层水平缝优先于纯竖缝', () => {
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const candVert = mkCandidate('vert-split', baseline, ['b0'], [
    mkPart('v0', '3003', [0, 0, 0]),
    mkPart('v1', '3003', [2, 0, 0]),
  ], { crossLayer: false });
  const candHoriz = mkCandidate('horiz-split', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ], { crossLayer: true });

  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  // 3A：仅有竖缝 x=2 → 竖缝候选可选
  const vertLines = verticalXBoxSeams(2, 0, 3, box, true);
  const viewsVert = [
    renderSyntheticView({ photoId: 'front', dir: [0, 0, 1], box, seamLines: vertLines }),
    renderSyntheticView({ photoId: 'top', dir: [0, 1, 0], box, seamLines: vertLines }),
  ];
  const outVert = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, viewsVert), candidates: [candHoriz, candVert],
  });
  assert.equal(outVert.selectedId, 'vert-split');
  assert.equal(outVert.rows[0].eligible, false);
  assert.equal(outVert.rows[1].eligible, true);
  assert.equal(outVert.rows[1].evidence.newVertical, 1);

  // 3B：照片同时具备竖缝与水平缝，两者均可分辨时跨层水平缝候选得分优先
  const bothLines = [...vertLines, ...horizontalBoxSeams(1, box), ...horizontalBoxSeams(2, box)];
  const viewsBoth = [
    renderSyntheticView({ photoId: 'front', dir: [0, 0, 1], box, seamLines: bothLines }),
    renderSyntheticView({ photoId: 'right', dir: [1, 0, 0], box, seamLines: bothLines }),
    renderSyntheticView({ photoId: 'top', dir: [0, 1, 0], box, seamLines: bothLines }),
  ];
  const outBoth = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, viewsBoth), candidates: [candVert, candHoriz],
  });
  assert.equal(outBoth.rows[0].eligible, true);
  assert.equal(outBoth.rows[1].eligible, true);
  assert.ok(outBoth.rows[1].score > outBoth.rows[0].score, '跨层水平缝候选应优先于等对比度纯竖缝');
  assert.equal(outBoth.selectedId, 'horiz-split');
});

test('正例 4：三板合一砖在同视角既有基准缝（y=3）证明鉴别力时可选；无纹理时拒选', () => {
  // 基线：下三板 y=0,1,2 + 上保留砖 y=3..6（同色）
  const baseline = {
    format: 'brickbuild',
    parts: [
      mkPart('p0', '3020', [0, 0, 0]),
      mkPart('p1', '3020', [0, 1, 0]),
      mkPart('p2', '3020', [0, 2, 0]),
      mkPart('topBrick', '3001', [0, 3, 0]),
    ],
  };
  const candMerge = mkCandidate('merge-to-brick', baseline, ['p0', 'p1', 'p2'], [
    mkPart('botBrick', '3001', [0, 0, 0]),
  ]);

  const box = { x0: 0, x1: 4, y0: 0, y1: 6, z0: 0, z1: 2 };
  // 4A：有真实基准缝 y=3（证明相机能分辨同色窄暗缝），而 y=1、y=2 清晰平坦 → 选中
  const baseSeamOnly = horizontalBoxSeams(3, box);
  const viewsDiscrim = [
    renderSyntheticView({ photoId: 'f1', dir: [0, 0, 1], box, seamLines: baseSeamOnly }),
    renderSyntheticView({ photoId: 'r1', dir: [1, 0, 0], box, seamLines: baseSeamOnly }),
  ];
  const outOk = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, viewsDiscrim), candidates: [candMerge],
  });
  assert.equal(outOk.selectedId, 'merge-to-brick');
  assert.equal(outOk.rows[0].eligible, true);
  assert.equal(outOk.rows[0].evidence.goneHorizontal, 2);

  // 4B：完全无纹理纯色图（连 y=3 也没有）→ 严禁用无纹理为消失缝背书，必须弃权
  const viewsBlank = [
    renderSyntheticView({ photoId: 'f1', dir: [0, 0, 1], box, seamLines: [] }),
    renderSyntheticView({ photoId: 'r1', dir: [1, 0, 0], box, seamLines: [] }),
  ];
  const outBlank = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, viewsBlank), candidates: [candMerge],
  });
  assert.equal(outBlank.selectedId, null);
  assert.equal(outBlank.rows[0].eligible, false);
  assert.equal(outBlank.rows[0].reason, 'gone-seam-unprovable');
  assert.equal(outBlank.rows[0].score, 0);
});

// ───────────────────────── 反例测试 ─────────────────────────

test('反例：平坦图、错误方向、错误层、相邻缝与移除真实缝强反证均否决', () => {
  const box3 = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const baseBrick = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const cand3Plates = mkCandidate('split-3', baseBrick, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);

  // 1) 平坦表面（无任何缝）：新增缝被平坦反证否决，等占据/等色/等凸点不得加分
  const flatViews = [
    renderSyntheticView({ photoId: 'f', dir: [0, 0, 1], box: box3, seamLines: [] }),
    renderSyntheticView({ photoId: 'r', dir: [1, 0, 0], box: box3, seamLines: [] }),
  ];
  const outFlat = selectMultilayer({
    model: baseBrick, catalog: CATALOG, grid: buildGrid(baseBrick, flatViews), candidates: [cand3Plates],
  });
  assert.equal(outFlat.selectedId, null);
  assert.equal(outFlat.rows[0].eligible, false);
  assert.equal(outFlat.rows[0].reason, 'new-seam-flat-refuted');
  assert.equal(outFlat.rows[0].score, 0);

  // 2) 错误方向：图上只有竖缝 x=2，候选声称水平缝 y=1,2 → 否决
  const wrongDirLines = verticalXBoxSeams(2, 0, 3, box3, false);
  const wrongDirViews = [
    renderSyntheticView({ photoId: 'f', dir: [0, 0, 1], box: box3, seamLines: wrongDirLines }),
    renderSyntheticView({ photoId: 'r', dir: [1, 0, 0], box: box3, seamLines: wrongDirLines }),
  ];
  const outWrongDir = selectMultilayer({
    model: baseBrick, catalog: CATALOG, grid: buildGrid(baseBrick, wrongDirViews), candidates: [cand3Plates],
  });
  assert.equal(outWrongDir.selectedId, null);
  assert.equal(outWrongDir.rows[0].eligible, false);

  // 3) 错误层 & 相邻缝：基线是 2 层砖（y=0..3, y=3..6），图上仅有真实缝 y=2（或仅相邻缝 y=3），
  //    候选提出把下砖改为 y=1 移位（下板 y=0..1 + 上砖 y=1..4）→ y=1 处无缝、y=2 邻缝不误认、y=3 若存在则强反证否决
  const box4 = { x0: 0, x1: 4, y0: 0, y1: 4, z0: 0, z1: 2 };
  const baseBP = {
    format: 'brickbuild',
    parts: [mkPart('b0', '3001', [0, 0, 0]), mkPart('p3', '3020', [0, 3, 0])],
  };
  const candShiftY1 = mkCandidate('shift-y1', baseBP, ['b0', 'p3'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('b1', '3001', [0, 1, 0]),
  ]);

  // 3a) 图上缝在错误层 y=2（距 y=1 仅 1 片，距 y=3 仅 1 片）
  const wrongLayerLines = horizontalBoxSeams(2, box4);
  const wrongLayerViews = [
    renderSyntheticView({ photoId: 'f', dir: [0, 0, 1], box: box4, seamLines: wrongLayerLines }),
    renderSyntheticView({ photoId: 'r', dir: [1, 0, 0], box: box4, seamLines: wrongLayerLines }),
  ];
  const outWrongLayer = selectMultilayer({
    model: baseBP, catalog: CATALOG, grid: buildGrid(baseBP, wrongLayerViews), candidates: [candShiftY1],
  });
  assert.equal(outWrongLayer.selectedId, null);
  assert.equal(outWrongLayer.rows[0].eligible, false);

  // 3b) 移除真实缝强反证：图上同时有 y=1 和 y=3，候选试图抹掉 y=3 → removed-real-seam 一票否决
  const bothY1Y3 = [...horizontalBoxSeams(1, box4), ...horizontalBoxSeams(3, box4)];
  const removedRealViews = [
    renderSyntheticView({ photoId: 'f', dir: [0, 0, 1], box: box4, seamLines: bothY1Y3 }),
    renderSyntheticView({ photoId: 'r', dir: [1, 0, 0], box: box4, seamLines: bothY1Y3 }),
  ];
  const outRemovedReal = selectMultilayer({
    model: baseBP, catalog: CATALOG, grid: buildGrid(baseBP, removedRealViews), candidates: [candShiftY1],
  });
  assert.equal(outRemovedReal.selectedId, null);
  assert.equal(outRemovedReal.rows[0].eligible, false);
  assert.equal(outRemovedReal.rows[0].reason, 'removed-real-seam');
  assert.equal(outRemovedReal.rows[0].evidence.refutedGroups, 1);
});

test('反例：3D 遮挡（按 PLATE 换算）拦截被挡视角，全部遮挡报 occluded-seam', () => {
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const cand = mkCandidate('split-3', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);

  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const seamLines = [...horizontalBoxSeams(1, box), ...horizontalBoxSeams(2, box)];
  const views = [
    renderSyntheticView({ photoId: 'front', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'right', dir: [1, 0, 0], box, seamLines }),
  ];

  // 仅在 front 前方 z=3 放一整面遮挡体素墙（即使图像里画了缝，3D 射线仍应拦截 front）
  const gridPartial = buildGrid(baseline, views, { xStuds: 6, yPlates: 6, zStuds: 6 });
  for (let x = 0; x < 4; x++) for (let y = 0; y < 3; y++) gridPartial.set(x, y, 3, 1);
  const outPartial = selectMultilayer({ model: baseline, catalog: CATALOG, grid: gridPartial, candidates: [cand] });
  assert.equal(outPartial.selectedId, null);
  assert.equal(outPartial.rows[0].eligible, false);
  assert.equal(outPartial.rows[0].reason, 'insufficient-independent-views');

  // 同时在 right 前方 x=5 再放一面遮挡墙 → 全部视角均被遮挡
  const gridFull = buildGrid(baseline, views, { xStuds: 6, yPlates: 6, zStuds: 6 });
  for (let x = 0; x < 4; x++) for (let y = 0; y < 3; y++) gridFull.set(x, y, 3, 1);
  for (let z = 0; z < 2; z++) for (let y = 0; y < 3; y++) gridFull.set(5, y, z, 1);
  const outFull = selectMultilayer({ model: baseline, catalog: CATALOG, grid: gridFull, candidates: [cand] });
  assert.equal(outFull.selectedId, null);
  assert.equal(outFull.rows[0].eligible, false);
  assert.equal(outFull.rows[0].reason, 'occluded-seam');
});

test('反例：正背共线、近共线（|dot|>0.9）与同 photoId 重复视角均无效', () => {
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const cand = mkCandidate('split-3', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);

  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const seamLines = [...horizontalBoxSeams(1, box), ...horizontalBoxSeams(2, box)];

  // 1) 正背共线：[0,0,1] vs [0,0,-1]（|dot| = 1.0 > 0.9）
  const frontBack = [
    renderSyntheticView({ photoId: 'front', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'back', dir: [0, 0, -1], box, seamLines }),
  ];
  const outFB = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, frontBack), candidates: [cand],
  });
  assert.equal(outFB.selectedId, null);
  assert.equal(outFB.rows[0].reason, 'collinear-views');

  // 2) 近共线：[0,0,1] vs [0.3, 0, 0.954]（|dot| ≈ 0.954 > 0.9）
  const nearCollinear = [
    renderSyntheticView({ photoId: 'v1', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'v2', dir: [0.3, 0, 0.954], box, seamLines }),
  ];
  const outNear = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, nearCollinear), candidates: [cand],
  });
  assert.equal(outNear.selectedId, null);
  assert.equal(outNear.rows[0].reason, 'collinear-views');

  // 3) 同 photoId 重复机位不能充当两条独立视线
  const dupId = [
    renderSyntheticView({ photoId: 'same', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'same', dir: [1, 0, 0], box, seamLines }),
  ];
  const outDup = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, dupId), candidates: [cand],
  });
  assert.equal(outDup.selectedId, null);
  assert.equal(outDup.rows[0].reason, 'insufficient-independent-views');
});

test('反例：视角冲突（一侧有缝、另一侧平坦）与多缝不互借证据', () => {
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const cand = mkCandidate('split-3', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);

  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const bothY = [...horizontalBoxSeams(1, box), ...horizontalBoxSeams(2, box)];

  // 1) 冲突：front 与 left 见缝，right 清晰平坦 → 仍必须一票否决（view-conflict）
  const conflictViews = [
    renderSyntheticView({ photoId: 'front', dir: [0, 0, 1], box, seamLines: bothY }),
    renderSyntheticView({ photoId: 'left', dir: [-1, 0, 0], box, seamLines: bothY }),
    renderSyntheticView({ photoId: 'right', dir: [1, 0, 0], box, seamLines: [] }),
  ];
  const outConflict = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, conflictViews), candidates: [cand],
  });
  assert.equal(outConflict.selectedId, null);
  assert.equal(outConflict.rows[0].eligible, false);
  assert.equal(outConflict.rows[0].reason, 'view-conflict');

  // 2) 多缝不互借：y=1 在两非共线视角均清晰可见，而 y=2 在 right 被遮挡（仅 1 视角可见）
  const viewsAll = [
    renderSyntheticView({ photoId: 'front', dir: [0, 0, 1], box, seamLines: bothY }),
    renderSyntheticView({ photoId: 'right', dir: [1, 0, 0], box, seamLines: bothY }),
  ];
  const gridBlockY2 = buildGrid(baseline, viewsAll, { xStuds: 6, yPlates: 6, zStuds: 6 });
  // 只在 right 前方遮住 y=2（片 1 和 2 交界，对应 y=1,2 行），保留 y=1（片 0 和 1）不遮挡？
  // 直接让 y=2 的片 2 在 right 前方被挡（x=5, y=2, z=0..1），y=1 的片 0,1 在 right 畅通
  gridBlockY2.set(5, 2, 0, 1);
  gridBlockY2.set(5, 2, 1, 1);
  const outNoBorrow = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: gridBlockY2, candidates: [cand],
  });
  assert.equal(outNoBorrow.selectedId, null);
  assert.equal(outNoBorrow.rows[0].eligible, false);
  assert.equal(outNoBorrow.rows[0].reason, 'insufficient-independent-views');
  assert.equal(outNoBorrow.rows[0].evidence.supportedGroups, 1);
  assert.equal(outNoBorrow.rows[0].evidence.totalGroups, 2);
});

test('反例：物理无效、占据/颜色不一致与无数据一律安全弃权不抛错', () => {
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const seamLines = [...horizontalBoxSeams(1, box), ...horizontalBoxSeams(2, box)];
  const views = [
    renderSyntheticView({ photoId: 'front', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'right', dir: [1, 0, 0], box, seamLines }),
  ];
  const grid = buildGrid(baseline, views);

  const physInvalid = mkCandidate('phys-bad', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ], { physical: { valid: false, reasons: ['floating-part'] } });

  const occMismatch = mkCandidate('occ-bad', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
  ]);

  const colorMismatch = mkCandidate('color-bad', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0], 4),
    mkPart('p1', '3020', [0, 1, 0], 1),
    mkPart('p2', '3020', [0, 2, 0], 4),
  ]);

  const nonPlain = mkCandidate('slope-bad', baseline, ['b0'], [
    mkPart('s0', '3039', [0, 0, 0]),
    mkPart('s1', '3039', [2, 0, 0]),
  ]);

  const out = selectMultilayer({
    model: baseline,
    catalog: CATALOG,
    grid,
    candidates: [physInvalid, occMismatch, colorMismatch, nonPlain],
  });
  assert.equal(out.selectedId, null);
  assert.deepEqual(out.rows.map((r) => [r.id, r.eligible, r.reason, r.score]), [
    ['phys-bad', false, 'physical-invalid', 0],
    ['occ-bad', false, 'occupancy-mismatch', 0],
    ['color-bad', false, 'color-mismatch', 0],
    ['slope-bad', false, 'not-plain-part', 0],
  ]);

  // 无数据场景（空视图、缺网格、空候选、空入参）
  const validCand = mkCandidate('valid-split', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);
  const emptyViewGrid = buildGrid(baseline, []);
  const outNoViews = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: emptyViewGrid, candidates: [validCand],
  });
  assert.equal(outNoViews.selectedId, null);
  assert.equal(outNoViews.rows[0].reason, 'no-view-data');

  const outNullGrid = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: null, candidates: [validCand],
  });
  assert.equal(outNullGrid.selectedId, null);
  assert.equal(outNullGrid.rows[0].reason, 'invalid-input');

  assert.deepEqual(selectMultilayer({ model: baseline, catalog: CATALOG, grid, candidates: [] }), {
    selectedId: null, rows: [],
  });
  assert.deepEqual(selectMultilayer(), { selectedId: null, rows: [] });
});

test('确定性、顺序与命名无关性、rows 同序一一对应及入参零修改', () => {
  const baseline = {
    format: 'brickbuild',
    parts: [mkPart('b0', '3001', [0, 0, 0]), mkPart('p3', '3020', [0, 3, 0])],
  };
  const candA = mkCandidate('zzz-candidate', baseline, ['b0', 'p3'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('b1', '3001', [0, 1, 0]),
  ]);
  const candB = mkCandidate('aaa-candidate', baseline, ['b0', 'p3'], [
    mkPart('q0', '3020', [0, 0, 0]),
    mkPart('q1', '3020', [0, 1, 0]),
    mkPart('q2', '3020', [0, 2, 0]),
    mkPart('q3', '3020', [0, 3, 0]),
  ]);

  const box = { x0: 0, x1: 4, y0: 0, y1: 4, z0: 0, z1: 2 };
  const seamLines = horizontalBoxSeams(1, box);
  const views1 = [
    renderSyntheticView({ photoId: 'view_alpha', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'view_beta', dir: [1, 0, 0], box, seamLines }),
  ];
  const grid1 = buildGrid(baseline, views1);

  const snapshot = () => JSON.stringify({
    baseline,
    candidates: [candA, candB],
    gridData: Array.from(grid1.data),
    masks: views1.map((v) => Array.from(v.mask)),
    colors: views1.map((v) => Array.from(v.colorImg)),
  });
  const beforeSnap = snapshot();

  const run1 = selectMultilayer({ model: baseline, catalog: CATALOG, grid: grid1, candidates: [candA, candB] });
  const run2 = selectMultilayer({ model: baseline, catalog: CATALOG, grid: grid1, candidates: [candA, candB] });
  assert.deepEqual(run1, run2, '重复调用结果必须完全一致');
  assert.equal(snapshot(), beforeSnap, '严禁修改任何入参对象、数组或像素缓冲');

  // 反转候选顺序：rows 跟随输入顺序，但选中 ID 与各自得分完全一致
  const runRev = selectMultilayer({ model: baseline, catalog: CATALOG, grid: grid1, candidates: [candB, candA] });
  assert.equal(runRev.selectedId, run1.selectedId);
  assert.deepEqual(runRev.rows.map((r) => r.id), ['aaa-candidate', 'zzz-candidate']);
  assert.deepEqual(runRev.rows[1], run1.rows[0]);
  assert.deepEqual(runRev.rows[0], run1.rows[1]);

  // 更改候选 ID 和机位名称，不得改变任何分数
  const views2 = [
    renderSyntheticView({ photoId: 'photo_999', dir: [0, 0, 1], box, seamLines }),
    renderSyntheticView({ photoId: 'photo_001', dir: [1, 0, 0], box, seamLines }),
  ];
  const grid2 = buildGrid(baseline, views2);
  const candARenamed = { ...candA, id: 'renamed-cand' };
  const runRenamed = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: grid2, candidates: [candARenamed],
  });
  assert.equal(runRenamed.rows[0].score, run1.rows[0].score);
  assert.equal(runRenamed.rows[0].reason, run1.rows[0].reason);
});

test('正例 5：真实 3D 斜视视角（倾斜投影缝）与跨层水平+竖直混合改铺', () => {
  // 基线：2x4 砖（y=0..3）
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  // 候选：底层 2x4 板（y=0）+ 中层两块 2x2 板（y=1, x=0/2）+ 顶层 2x4 板（y=2）
  // 同时引入跨层水平缝（y=1, y=2）与中层竖缝（x=2, y=1）
  const candMixed = mkCandidate('mixed-h-v', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1a', '3022', [0, 1, 0]),
    mkPart('p1b', '3022', [2, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);

  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const seamLines = [
    ...horizontalBoxSeams(1, box),
    ...horizontalBoxSeams(2, box),
    ...verticalXBoxSeams(2, 1, 2, box, false),
  ];
  // 两个对称 3D 斜视视角（|dot| ≈ 0.28 <= 0.9，且倾斜投影同时可见正面与侧面）
  const views = [
    renderSyntheticView({ photoId: 'oblique_fr', dir: [0.6, 0.25, 0.76], box, scale: 42, w: 300, h: 240, seamLines }),
    renderSyntheticView({ photoId: 'oblique_fl', dir: [-0.6, 0.25, 0.76], box, scale: 42, w: 300, h: 240, seamLines }),
  ];
  const grid = buildGrid(baseline, views);

  const out = selectMultilayer({ model: baseline, catalog: CATALOG, grid, candidates: [candMixed] });
  assert.equal(out.selectedId, 'mixed-h-v');
  assert.equal(out.rows[0].eligible, true);
  assert.equal(out.rows[0].crossLayer, true);
  assert.ok(out.rows[0].evidence.newHorizontal >= 2);
  assert.equal(out.rows[0].evidence.newVertical, 1);
  assert.equal(out.rows[0].evidence.supportedGroups, out.rows[0].evidence.totalGroups);
});

test('反例：混淆对照（亮线、宽阴影带、颜色阶跃）、掩膜洞与超候选预算封顶', () => {
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const cand = mkCandidate('split-3', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);
  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const hLines = [...horizontalBoxSeams(1, box), ...horizontalBoxSeams(2, box)];

  // 1) 亮高光线（负 depth → 变亮而非变暗）不得冒充砖缝
  const brightViews = [
    renderSyntheticView({ photoId: 'f', dir: [0, 0, 1], box, seamLines: hLines, seamDepth: -0.35 }),
    renderSyntheticView({ photoId: 'r', dir: [1, 0, 0], box, seamLines: hLines, seamDepth: -0.35 }),
  ];
  const outBright = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, brightViews), candidates: [cand],
  });
  assert.equal(outBright.selectedId, null);
  assert.equal(outBright.rows[0].eligible, false);

  // 2) 宽阴影带（sigmaPx = 5.0 远超窄缝宽度）不得冒充砖缝
  const wideViews = [
    renderSyntheticView({ photoId: 'f', dir: [0, 0, 1], box, seamLines: hLines, seamSigmaPx: 5.0 }),
    renderSyntheticView({ photoId: 'r', dir: [1, 0, 0], box, seamLines: hLines, seamSigmaPx: 5.0 }),
  ];
  const outWide = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, wideViews), candidates: [cand],
  });
  assert.equal(outWide.selectedId, null);
  assert.equal(outWide.rows[0].eligible, false);

  // 3) 颜色阶跃（y<1 红色，y>=1 黄色，中间并无暗缝）不得冒充砖缝
  const paintColorStep = (view) => {
    const [, yCut] = view.project(0, 1 * PLATE, 2);
    for (let py = 0; py < view.h; py++) {
      if (py >= yCut) continue;
      for (let px = 0; px < view.w; px++) {
        const p = py * view.w + px;
        if (!view.mask[p]) continue;
        view.colorImg[p * 3] = 230;
        view.colorImg[p * 3 + 1] = 205;
        view.colorImg[p * 3 + 2] = 40;
      }
    }
    return view;
  };
  const stepViews = [
    paintColorStep(renderSyntheticView({ photoId: 'f', dir: [0, 0, 1], box, seamLines: [] })),
    paintColorStep(renderSyntheticView({ photoId: 'r', dir: [1, 0, 0], box, seamLines: [] })),
  ];
  const outStep = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, stepViews), candidates: [cand],
  });
  assert.equal(outStep.selectedId, null);
  assert.equal(outStep.rows[0].eligible, false);

  // 4) 掩膜失效（将前景掩膜挖空）→ 拒绝采样，unseen-seam
  const maskedViews = [
    renderSyntheticView({ photoId: 'f', dir: [0, 0, 1], box, seamLines: hLines }),
    renderSyntheticView({ photoId: 'r', dir: [1, 0, 0], box, seamLines: hLines }),
  ];
  maskedViews[0].mask.fill(0);
  maskedViews[1].mask.fill(0);
  const outMask = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: buildGrid(baseline, maskedViews), candidates: [cand],
  });
  assert.equal(outMask.selectedId, null);
  assert.equal(outMask.rows[0].reason, 'unseen-seam');

  // 5) 掩膜失效后再单独测超限与异常边界见下方专项测试
});

test('规模上限 256：前 255 条真实实测后第 256 条强支持候选仍能参与排序胜出，第 257 条保留 budget-exceeded', () => {
  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const strongCand = mkCandidate('tail-strong-256', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);
  const weakCandBase = mkCandidate('decoy', baseline, ['b0'], [
    mkPart('v0', '3003', [0, 0, 0]),
    mkPart('v1', '3003', [2, 0, 0]),
  ], { crossLayer: false });

  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const hLines = [...horizontalBoxSeams(1, box), ...horizontalBoxSeams(2, box)];
  const views = [
    renderSyntheticView({ photoId: 'v_front', dir: [0, 0, 1], box, seamLines: hLines }),
    renderSyntheticView({ photoId: 'v_right', dir: [1, 0, 0], box, seamLines: hLines }),
  ];
  const grid = buildGrid(baseline, views);

  // 前 255 条均为完整进入像素实测的竖缝候选（累计真实工作量），第 256 条为真正强支持的跨层水平缝候选，
  // 第 257 条超出 MAX_CANDIDATES=256 上限
  const candidates = Array.from({ length: 255 }, (_, i) => ({ ...weakCandBase, id: `decoy-${i}` }));
  candidates.push(strongCand);
  candidates.push({ ...strongCand, id: 'over-cap-257' });

  const out = selectMultilayer({ model: baseline, catalog: CATALOG, grid, candidates });
  assert.equal(out.rows.length, 257);
  assert.notEqual(out.rows[0].reason, 'budget-exceeded');
  assert.notEqual(out.rows[254].reason, 'budget-exceeded');
  assert.equal(out.rows[255].id, 'tail-strong-256');
  assert.equal(out.rows[255].eligible, true);
  assert.equal(out.rows[255].reason, 'supported');
  assert.ok(out.rows[255].score > 0.5 && out.rows[255].score <= 1);
  assert.equal(out.selectedId, 'tail-strong-256');
  assert.equal(out.rows[256].id, 'over-cap-257');
  assert.equal(out.rows[256].eligible, false);
  assert.equal(out.rows[256].score, 0);
  assert.equal(out.rows[256].reason, 'budget-exceeded');
});

test('安全边界与异常不静默吞没：空输入安全弃权，非空候选运行时异常明确抛出而非返回空 rows', () => {
  // 空输入与安全边界仍返回空 rows
  assert.deepEqual(selectMultilayer(), { selectedId: null, rows: [] });
  assert.deepEqual(selectMultilayer(null), { selectedId: null, rows: [] });
  assert.deepEqual(selectMultilayer({ candidates: [] }), { selectedId: null, rows: [] });
  assert.deepEqual(selectMultilayer({ candidates: null }), { selectedId: null, rows: [] });

  const baseline = { format: 'brickbuild', parts: [mkPart('b0', '3001', [0, 0, 0])] };
  const cand = mkCandidate('split-3', baseline, ['b0'], [
    mkPart('p0', '3020', [0, 0, 0]),
    mkPart('p1', '3020', [0, 1, 0]),
    mkPart('p2', '3020', [0, 2, 0]),
  ]);

  // 畸形候选仍逐行返回完整 rows
  const outMalformed = selectMultilayer({
    model: baseline, catalog: CATALOG, grid: null, candidates: [null, cand],
  });
  assert.equal(outMalformed.selectedId, null);
  assert.equal(outMalformed.rows.length, 2);
  assert.equal(outMalformed.rows[0].reason, 'invalid-candidate');
  assert.equal(outMalformed.rows[1].reason, 'invalid-input');

  // 非空候选执行期遇到意外异常（如 grid.get 抛错）：不得静默吞成空 rows，必须明确抛错
  const box = { x0: 0, x1: 4, y0: 0, y1: 3, z0: 0, z1: 2 };
  const views = [
    renderSyntheticView({ photoId: 'v_front', dir: [0, 0, 1], box, seamLines: [] }),
    renderSyntheticView({ photoId: 'v_right', dir: [1, 0, 0], box, seamLines: [] }),
  ];
  const brokenGrid = buildGrid(baseline, views);
  brokenGrid.get = () => { throw new Error('unexpected-grid-failure'); };
  assert.throws(
    () => selectMultilayer({ model: baseline, catalog: CATALOG, grid: brokenGrid, candidates: [cand] }),
    /unexpected-grid-failure/,
  );
});
