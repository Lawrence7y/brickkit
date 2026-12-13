// Phase 17-F A —— `scorePhotoEvidence` 独立差异评分的回归（同步、纯函数、无 GT）。
//
// 契约（本文件只测 A 的接口）：
//   · `scorePhotoEvidence({ grid, catalog, candidate })` 同步返回
//     `{ measurable, supported, baselineScore, alternativeScore, gain, views, reason, diagnostics }`，
//     可 JSON 序列化；两个分数恒为 [0,1] 的有限数，`gain = alternativeScore - baselineScore`。
//   · 只看真实像素：几何按件族解析（方件 = 长方体 + 整格凸点，圆件 = 同足迹内切圆柱 + 中心凸点，
//     光面板无凸点），判据是「预测边缘曲线处的 CIELAB 剖面」与遮挡 / 可见性。
//   · 没有任何真值输入，也没有按零件号 / 题号 / 置信度 / 文件名的特判。
//
// 合成照片由一个独立的正交射线投射器按解析几何画成（盒 / 圆柱 / 凸点 + 深度跳变描边），
// 因此正负样例都能精确构造：换掉真实几何就等于换掉照片，评分不必知道哪边是「真值」。
//
// ── 可复现样例（供集成与文档引用）────────────────────────────────────────────
//   dims = { xStuds: 3, zStuds: 3, yPlates: 3 }，真实件 = 3062b（圆砖 1×1）于 [1,0,1]
//   俯视照片（az=0, el=89, 26 px/格）；候选 original = 3005（方砖 1×1）/ alternative = 3062b
//   期望  = { measurable: true, supported: true, gain > 0.15 }；互换 original/alternative 后 gain 反号。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { scorePhotoEvidence } from '../src/core/convert/choices/photo-evidence.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../catalog/${name}.json`, import.meta.url), 'utf8'));
const catalog = { parts: load('parts').parts, colors: load('colors').colors };

const RED = [201, 61, 48];
const BACKGROUND = [246, 246, 243];
const LIGHT = (() => {
  const v = [0.3, 0.84, 0.42], n = Math.hypot(...v);
  return v.map((x) => x / n);
})();
// 项目口径的顶凸点包络（与 `photo-evidence.js` 同一常数；凸点**位置**取零件的真实连接点）。
const STUD_R = 0.28;
const STUD_H = 0.45 * PLATE;

// ───────────────────────── 相机 / 网格 ─────────────────────────

function camera(az, el, roll = 0) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180, r = (roll * Math.PI) / 180;
  const dir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  const xc = [Math.cos(a), 0, -Math.sin(a)];
  const yc = [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)];
  const cosR = Math.cos(r), sinR = Math.sin(r);
  return {
    dir,
    u_axis: [cosR * xc[0] + sinR * yc[0], cosR * xc[1] + sinR * yc[1], cosR * xc[2] + sinR * yc[2]],
    v_axis: [-sinR * xc[0] + cosR * yc[0], -sinR * xc[1] + cosR * yc[1], -sinR * xc[2] + cosR * yc[2]],
  };
}

function makeView(dims, { photoId, az = 0, el = 89, roll = 0, w = 180, h = 180, scale = 26 }) {
  const cam = camera(az, el, roll);
  cam.cx = dims.xStuds / 2;
  cam.cy = (dims.yPlates * PLATE) / 2;
  cam.cz = dims.zStuds / 2;
  return { photoId, az, el, roll, w, h, scale, cam, mask: null, colorImg: null };
}

/** 与真实口径一致的正交投影（x/z 以格、y 以世界单位）。 */
function projector(view) {
  return (vx, vy, vz) => {
    const c = view.cam;
    const dx = vx - c.cx, dy = vy - c.cy, dz = vz - c.cz;
    const xc = dx * c.u_axis[0] + dy * c.u_axis[1] + dz * c.u_axis[2];
    const yc = dx * c.v_axis[0] + dy * c.v_axis[1] + dz * c.v_axis[2];
    return [view.w / 2 + xc * view.scale, view.h / 2 - yc * view.scale];
  };
}

/** 手工 VoxelGrid（占位只用于遮挡判定，来自 partBoxes）。 */
function makeGrid(dims, parts, views) {
  const data = new Uint8Array(dims.xStuds * dims.yPlates * dims.zStuds);
  const idx = (x, y, z) => (y * dims.zStuds + z) * dims.xStuds + x;
  for (const part of parts) {
    for (const b of partBoxes(part, catalog.parts[part.part])) {
      for (let y = Math.max(0, Math.ceil(b.y0 - 1e-6)); y < Math.min(dims.yPlates, Math.floor(b.y1 + 1e-6)); y++) {
        for (let z = Math.max(0, Math.ceil(b.z0 - 1e-6)); z < Math.min(dims.zStuds, Math.floor(b.z1 + 1e-6)); z++) {
          for (let x = Math.max(0, Math.ceil(b.x0 - 1e-6)); x < Math.min(dims.xStuds, Math.floor(b.x1 + 1e-6)); x++) {
            data[idx(x, y, z)] = 1;
          }
        }
      }
    }
  }
  const grid = {
    xStuds: dims.xStuds, yPlates: dims.yPlates, zStuds: dims.zStuds, data, idx,
    get: (x, y, z) => data[idx(x, y, z)] === 1,
  };
  Object.defineProperty(grid, 'colorViews', { value: views, enumerable: false, writable: true, configurable: true });
  for (const view of views) {
    const project = projector(view);
    Object.defineProperty(view, '_project', { value: project, enumerable: false, configurable: true });
  }
  Object.defineProperty(grid, 'projectVoxelToView', {
    value: (vx, vy, vz, view, round = Math.round) => {
      const q = (view._project ?? projector(view))(vx, vy, vz);
      return [round(q[0]), round(q[1])];
    },
    enumerable: false, writable: true, configurable: true,
  });
  return grid;
}

// ───────────────────────── 解析几何 → 照片 ─────────────────────────

/** 目录件 → 解析实体（圆件圆柱 / 方件长方体 + **零件自己的顶凸点**，位置取 `partConnectors`）。 */
function solidsOf(part) {
  const def = catalog.parts[part.part];
  const rot = ((Number(part.rot ?? 0) % 180) + 180) % 180;
  const [sx, sz] = rot === 0 ? def.size : [def.size[1], def.size[0]];
  const x0 = part.at[0], z0 = part.at[2];
  const y0 = part.at[1] * PLATE, y1 = (part.at[1] + def.h) * PLATE;
  const out = [];
  if (def.kind === 'round') out.push({ kind: 'cyl', cx: x0 + sx / 2, cz: z0 + sz / 2, r: Math.min(sx, sz) / 2, y0, y1 });
  else out.push({ kind: 'box', lo: [x0, y0, z0], hi: [x0 + sx, y1, z0 + sz] });
  const studs = partConnectors({ part: part.part, color: part.color, at: part.at, rot: part.rot ?? 0 }, def).studs
    .filter((c) => c.kind === 'top');
  for (const c of studs) {
    const base = c.pos[1] * PLATE;
    out.push({ kind: 'cyl', cx: c.pos[0], cz: c.pos[2], r: STUD_R, y0: base, y1: base + STUD_H });
  }
  return out;
}

function rayBox(o, d, b) {
  let t0 = -Infinity, t1 = Infinity, outAxis = -1;
  for (let axis = 0; axis < 3; axis++) {
    const lo = b.lo[axis], hi = b.hi[axis], oo = o[axis], dd = d[axis];
    if (Math.abs(dd) < 1e-9) { if (oo < lo || oo > hi) return null; continue; }
    const a = (lo - oo) / dd, c = (hi - oo) / dd;
    t0 = Math.max(t0, Math.min(a, c));
    if (Math.max(a, c) < t1) { t1 = Math.max(a, c); outAxis = axis; }
    if (t0 > t1) return null;
  }
  if (!Number.isFinite(t1) || outAxis < 0) return null;
  const n = [0, 0, 0];
  n[outAxis] = d[outAxis] > 0 ? 1 : -1;
  return { t: t1, n };
}

function rayCyl(o, d, c) {
  const ox = o[0] - c.cx, oz = o[2] - c.cz;
  const A = d[0] * d[0] + d[2] * d[2];
  const B = 2 * (ox * d[0] + oz * d[2]);
  const C = ox * ox + oz * oz - c.r * c.r;
  let t0 = -Infinity, t1 = Infinity;
  if (A > 1e-12) {
    const disc = B * B - 4 * A * C;
    if (disc < 0) return null;
    const sq = Math.sqrt(disc);
    t0 = Math.max(t0, (-B - sq) / (2 * A));
    t1 = Math.min(t1, (-B + sq) / (2 * A));
  } else if (C > 0) return null;
  if (Math.abs(d[1]) < 1e-9) {
    if (o[1] < c.y0 || o[1] > c.y1) return null;
  } else {
    const a = (c.y0 - o[1]) / d[1], b = (c.y1 - o[1]) / d[1];
    t0 = Math.max(t0, Math.min(a, b));
    t1 = Math.min(t1, Math.max(a, b));
  }
  if (!(t0 <= t1) || !Number.isFinite(t1)) return null;
  const py = o[1] + d[1] * t1;
  if (Math.abs(py - c.y1) < 1e-6 && d[1] > 0) return { t: t1, n: [0, 1, 0] };
  if (Math.abs(py - c.y0) < 1e-6 && d[1] < 0) return { t: t1, n: [0, -1, 0] };
  const rx = o[0] + d[0] * t1 - c.cx, rz = o[2] + d[2] * t1 - c.cz;
  const len = Math.hypot(rx, rz) || 1;
  return { t: t1, n: [rx / len, 0, rz / len] };
}

/** 正交射线投射：取最靠近相机的出射面，按朗伯着色，并在深度跳变处压暗（真实照片的暗边）。 */
function paint(view, solids) {
  const { w, h, cam, scale } = view;
  const mask = new Uint8Array(w * h);
  const depth = new Float64Array(w * h).fill(-Infinity);
  const normals = new Array(w * h).fill(null);
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const xc = (px - w / 2) / scale, yc = (h / 2 - py) / scale;
      const o = [
        cam.cx + xc * cam.u_axis[0] + yc * cam.v_axis[0],
        cam.cy + xc * cam.u_axis[1] + yc * cam.v_axis[1],
        cam.cz + xc * cam.u_axis[2] + yc * cam.v_axis[2],
      ];
      let best = null;
      for (const s of solids) {
        const hit = s.kind === 'cyl' ? rayCyl(o, cam.dir, s) : rayBox(o, cam.dir, s);
        if (hit && (!best || hit.t > best.t)) best = hit;
      }
      if (!best) continue;
      const p = py * w + px;
      mask[p] = 1;
      depth[p] = best.t;
      normals[p] = best.n;
    }
  }
  const img = new Uint8Array(w * h * 3);
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const p = py * w + px;
      let rgb = BACKGROUND;
      if (mask[p]) {
        let dark = 1;
        for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
          const x = px + dx, y = py + dy;
          const q = y * w + x;
          if (x < 0 || y < 0 || x >= w || y >= h || !mask[q] || Math.abs(depth[q] - depth[p]) > 0.11) { dark = 0.42; break; }
        }
        const n = normals[p];
        const lam = 0.55 + 0.45 * Math.max(0, n[0] * LIGHT[0] + n[1] * LIGHT[1] + n[2] * LIGHT[2]);
        rgb = RED.map((c) => Math.min(255, Math.round(c * lam * dark)));
      }
      img[p * 3] = rgb[0];
      img[p * 3 + 1] = rgb[1];
      img[p * 3 + 2] = rgb[2];
    }
  }
  view.mask = mask;
  view.colorImg = img;
  return view;
}

// ───────────────────────── 场景 ─────────────────────────

const part = (id, at, rot = 0) => ({ part: id, color: 4, at, rot });

function candidate({ original, alternative, views, kind = 'box' }) {
  return {
    region: { x: original[0].at[0], y: original[0].at[1], z: original[0].at[2] },
    views: views.map((v) => ({ photoId: v.photoId, rectNorm: [0.4, 0.4, 0.2, 0.2], targetRectNorm: [0.45, 0.45, 0.1, 0.1],
      az: v.az, el: v.el, roll: v.roll })),
    original: { kind, parts: original },
    alternative: { kind, parts: alternative },
  };
}

/** 画一张场景：`model` 进网格占用（含邻件），`truth` 决定照片里的真实几何。 */
function scene({ dims, model, truth, views }) {
  const grid = makeGrid(dims, model, views);
  for (const view of views) paint(view, truth);
  return grid;
}

function shape(result) {
  assert.equal(typeof result.measurable, 'boolean');
  assert.equal(typeof result.supported, 'boolean');
  assert.equal(typeof result.reason, 'string');
  assert.ok(Number.isInteger(result.views) && result.views >= 0, 'views 必须是非负整数');
  for (const key of ['baselineScore', 'alternativeScore', 'gain']) {
    assert.ok(Number.isFinite(result[key]), `${key} 必须是有限数，实际 ${result[key]}`);
  }
  for (const key of ['baselineScore', 'alternativeScore']) {
    assert.ok(result[key] >= 0 && result[key] <= 1, `${key} 必须落在 [0,1]，实际 ${result[key]}`);
  }
  assert.ok(Math.abs(result.gain - (result.alternativeScore - result.baselineScore)) < 1e-9, 'gain 必须等于两分数之差');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(result)), '返回值必须可 JSON 序列化');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, 'JSON 往返不得改变结构');
  return result;
}

// ───────────────────────── 圆 / 方同占地（俯视）─────────────────────────

// 同占地 2×2（方砖 3003 / 圆砖 3941，同片高）：俯视图里四个角的地方差得最开，
// 正是「圆 vs 方」可测的最小现实尺寸——1×1 的角差只有 0.2 格（约 5 像素），
// 与剖面窗口同量级，本就该判「证据不足」。
const ROUND_DIMS = { xStuds: 4, zStuds: 4, yPlates: 3 };
const ROUND_AT = [1, 0, 1];

function roundScene({ truthPart = '3941', el = 89, az = 0 } = {}) {
  const view = makeView(ROUND_DIMS, { photoId: 'top', az, el });
  const truth = solidsOf(part(truthPart, ROUND_AT));
  const grid = scene({ dims: ROUND_DIMS, model: [part('3003', ROUND_AT)], truth, views: [view] });
  return { grid, view, truthPart };
}

test('A1 俯视正样例：真实为圆砖时，替换成圆砖的增益显著为正且被支持', () => {
  const { grid, view } = roundScene({ truthPart: '3941' });
  const result = shape(scorePhotoEvidence({
    grid, catalog, candidate: candidate({
      original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [view],
    }),
  }));
  assert.equal(result.measurable, true, `measurable 必须为真（reason=${result.reason}）`);
  assert.equal(result.supported, true, `reason=${result.reason}`);
  assert.equal(result.reason, 'supported');
  assert.ok(result.gain > 0.15, `增益必须明确为正，实际 ${result.gain}`);
  assert.ok(result.alternativeScore > result.baselineScore);
  assert.equal(result.views, 1);
  assert.equal(result.diagnostics.conflicts, 0);
});

test('A2 互换 original/alternative：符号反转，且不再被支持', () => {
  const { grid, view } = roundScene({ truthPart: '3941' });
  const forward = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [view],
  }) }));
  const backward = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3941', ROUND_AT)], alternative: [part('3003', ROUND_AT)], views: [view],
  }) }));
  assert.ok(forward.gain > 0 && backward.gain < 0, `互换后必须反号（${forward.gain} / ${backward.gain}）`);
  assert.ok(Math.abs(forward.gain + backward.gain) < 1e-9, '两种顺序的增益必须互为相反数');
  assert.equal(backward.supported, false);
  assert.equal(backward.reason, 'no-gain');
  assert.ok(backward.alternativeScore < backward.baselineScore);
});

test('A3 反向正样例：真实为方砖时，替换成方砖的增益为正（不是「只认圆件」）', () => {
  const { grid, view } = roundScene({ truthPart: '3003' });
  const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3941', ROUND_AT)], alternative: [part('3003', ROUND_AT)], views: [view],
  }) }));
  assert.equal(result.measurable, true, `reason=${result.reason}`);
  assert.equal(result.supported, true, `reason=${result.reason}`);
  assert.ok(result.gain > 0.15, `增益必须明确为正，实际 ${result.gain}`);
});

// ───────────────────────── 相同方案 / 无效证据 ─────────────────────────

test('A4 原方案与替换方案几何相同 → measurable=false（不得凭空白产生增益）', () => {
  const { grid, view } = roundScene({ truthPart: '3003' });
  for (const same of [
    { original: [part('3003', ROUND_AT)], alternative: [part('3003', ROUND_AT)] },
    { original: [part('3022', [0, 0, 0])], alternative: [part('3022', [0, 0, 0], 0)] },
  ]) {
    const result = shape(scorePhotoEvidence({
      grid, catalog, candidate: candidate({ ...same, views: [view], kind: 'box' }),
    }));
    assert.equal(result.measurable, false);
    assert.equal(result.supported, false);
    assert.equal(result.gain, 0);
    assert.equal(result.reason, 'no-geometric-difference');
  }
});

test('A5 无效 / 空证据一律 measurable=false，且分数仍是有限数', () => {
  const { grid, view } = roundScene({ truthPart: '3941' });
  const good = candidate({ original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [view] });
  const cases = [
    [{}, 'invalid-input'],
    [null, 'invalid-input'],
    [{ grid: {}, catalog, candidate: good }, 'invalid-input'],
    [{ grid, catalog: {}, candidate: good }, 'invalid-input'],
    [{ grid, catalog, candidate: null }, 'invalid-candidate'],
    [{ grid, catalog, candidate: candidate({ original: [part('999999', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [view] }) }, 'invalid-candidate'],
    [{ grid, catalog, candidate: { ...good, views: [] } }, 'no-view-data'],
    [{ grid, catalog, candidate: { ...good, views: [{ photoId: 'nope' }] } }, 'no-view-data'],
  ];
  for (const [input, reason] of cases) {
    const result = shape(scorePhotoEvidence(input));
    assert.equal(result.measurable, false, JSON.stringify(input?.candidate?.views ?? null));
    assert.equal(result.supported, false);
    assert.equal(result.reason, reason, `期望 ${reason}，实际 ${result.reason}`);
    assert.equal(result.gain, 0);
  }
  // 占了不同格子（不是同位置换方案）→ 本模块无权重判。
  const other = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3003', ROUND_AT)], alternative: [part('3941', [0, 0, 0])], views: [view],
  }) }));
  assert.equal(other.measurable, false);
  assert.equal(other.reason, 'occupancy-mismatch');
});

test('A6 占位相同的纯拆件（1×2 → 两个 1×1）不靠「拆得更碎」得分', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 1 };
  const view = makeView(dims, { photoId: 'top', az: 0, el: 89 });
  const truth = solidsOf(part('3023', [1, 0, 0]));
  const grid = scene({ dims, model: [part('3023', [1, 0, 0])], truth, views: [view] });
  const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3023', [1, 0, 0])],
    alternative: [part('3024', [1, 0, 0]), part('3024', [2, 0, 0])],
    views: [view],
  }) }));
  assert.ok(result.gain <= 0, `拆件自带的内缝断言不得把它判成更贴合（gain=${result.gain}）`);
  assert.equal(result.supported, false);
});

// ───────────────────────── 遮挡 / 视角冲突 ─────────────────────────

test('A7 目标被邻件整块挡住 → 无可用证据（measurable=false）', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 8 };
  const view = makeView(dims, { photoId: 'top', az: 0, el: 89 });
  const cover = part('3031', [0, 4, 0]); // 4×4 板压在上面
  const truth = [...solidsOf(part('3941', ROUND_AT)), ...solidsOf(cover)];
  const model = [part('3003', ROUND_AT), cover];
  const grid = scene({ dims, model, truth, views: [view] });
  const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [view],
  }) }));
  assert.equal(result.measurable, false);
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'occluded');
  assert.ok(result.diagnostics.observations.unusable > 0);
});

test('A8 相反视图（两张照片互相矛盾）→ 视角冲突，保守否决', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  const viewA = makeView(dims, { photoId: 'a', az: 0, el: 60 });
  const viewB = makeView(dims, { photoId: 'b', az: 90, el: 60 });
  const grid = makeGrid(dims, [part('3003', ROUND_AT)], [viewA, viewB]);
  paint(viewA, solidsOf(part('3003', ROUND_AT)));   // 一张按方件画
  paint(viewB, solidsOf(part('3941', ROUND_AT)));   // 另一张按圆件画
  const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [viewA, viewB],
  }) }));
  assert.equal(result.measurable, true);
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'view-conflict');
  assert.ok(result.diagnostics.conflicts > 0, '必须真的检测到冲突采样点');
  assert.equal(result.views, 2);
});

test('A9 两张同向照片互相印证时结论与单张一致（冲突检测不得误杀）', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  const viewA = makeView(dims, { photoId: 'a', az: 0, el: 89 });
  const viewB = makeView(dims, { photoId: 'b', az: 90, el: 89 });
  const truth = solidsOf(part('3941', ROUND_AT));
  const grid = makeGrid(dims, [part('3003', ROUND_AT)], [viewA, viewB]);
  paint(viewA, truth);
  paint(viewB, truth);
  const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [viewA, viewB],
  }) }));
  assert.equal(result.measurable, true, `reason=${result.reason}`);
  assert.equal(result.supported, true, `reason=${result.reason}`);
  assert.equal(result.diagnostics.conflicts, 0);
  assert.equal(result.views, 2);
});

// ───────────────────────── 凸点 vs 平顶 ─────────────────────────

function studScene({ truthPart, dims = { xStuds: 4, zStuds: 4, yPlates: 1 } }) {
  const at = [1, 0, 1];
  const view = makeView(dims, { photoId: 'top', az: 0, el: 89, scale: 30 });
  const truth = solidsOf(part(truthPart, at));
  const grid = scene({ dims, model: [part('3022', at)], truth, views: [view] });
  const make = (original, alternative) => shape(scorePhotoEvidence({
    grid, catalog, candidate: candidate({ original: [part(original, at)], alternative: [part(alternative, at)], views: [view], kind: 'plate' }),
  }));
  return { make };
}

test('A10 薄板 / 光面板靠凸点分开：真实带凸点时替换成薄板为正增益', () => {
  const { make } = studScene({ truthPart: '3022' }); // Plate 2×2：4 枚凸点
  const result = make('3068b', '3022');              // Tile 2×2 → Plate 2×2
  assert.equal(result.measurable, true, `reason=${result.reason}`);
  assert.equal(result.supported, true, `reason=${result.reason}`);
  assert.ok(result.gain > 0.15, `增益必须明确为正，实际 ${result.gain}`);
  assert.equal(make('3022', '3068b').gain < 0, true, '反向必须为负增益');
});

test('A11 真实是光板（平顶）时，替换成薄板反而是负增益', () => {
  const { make } = studScene({ truthPart: '3068b' });
  const result = make('3022', '3068b'); // Plate → Tile
  assert.equal(result.measurable, true, `reason=${result.reason}`);
  assert.equal(result.supported, true, `reason=${result.reason}`);
  assert.ok(result.gain > 0.15, `增益必须明确为正，实际 ${result.gain}`);
  const wrong = make('3068b', '3022');
  assert.ok(wrong.gain < 0);
  assert.equal(wrong.supported, false);
});

test('A12 三个机位同向印证：结论与单张一致，且各机位自己给出的增益同号', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  const views = [
    makeView(dims, { photoId: 'top', az: 0, el: 89 }),
    makeView(dims, { photoId: 'oblique-a', az: 30, el: 45 }),
    makeView(dims, { photoId: 'oblique-b', az: 120, el: 35 }),
  ];
  const truth = solidsOf(part('3003', ROUND_AT));
  const grid = scene({ dims, model: [part('3003', ROUND_AT)], truth, views });
  const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3941', ROUND_AT)], alternative: [part('3003', ROUND_AT)], views,
  }) }));
  assert.equal(result.measurable, true, `reason=${result.reason}`);
  assert.equal(result.supported, true, `reason=${result.reason}`);
  assert.equal(result.views, 3);
  assert.equal(result.diagnostics.conflicts, 0);
  const gains = result.diagnostics.viewGains.map((v) => v.gain);
  assert.equal(gains.length, 3, '三个机位都应各自给出可判增益');
  assert.ok(gains.every((g) => g > 0), `三个机位必须同向，实际 ${gains}`);
  // 反向候选在三机位下同样一致地不成立。
  const backward = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views,
  }) }));
  assert.equal(backward.supported, false);
  assert.ok(backward.diagnostics.viewGains.every((v) => v.gain < 0));
});

test('A13 同占地 1×1 圆/方在俯视下只差几像素：反向候选绝不被采纳', () => {
  const dims = { xStuds: 3, zStuds: 3, yPlates: 3 };
  const at = [1, 0, 1];
  // 1×1 的圆方角差只有 0.2 格（约 5 像素），与剖面窗口同量级：反向（往错的方向换）必须始终为负增益。
  for (const [truthPart, wrong] of [['3005', '3062b'], ['3062b', '3005']]) {
    const view = makeView(dims, { photoId: 'top', az: 0, el: 89 });
    const grid = scene({ dims, model: [part(truthPart, at)], truth: solidsOf(part(truthPart, at)), views: [view] });
    const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
      original: [part(truthPart, at)], alternative: [part(wrong, at)], views: [view],
    }) }));
    assert.equal(result.supported, false, `truth=${truthPart} 反向候选不得被采纳（reason=${result.reason}）`);
    assert.ok(result.gain <= 0, `truth=${truthPart} 反向候选增益不得为正（平局也不行），实际 ${result.gain}`);
  }
});

test('A14 分不清的机位（平视、圆方投影重合）必须给出无增益，而不是硬判', () => {
  const dims = { xStuds: 3, zStuds: 3, yPlates: 3 };
  const view = makeView(dims, { photoId: 'front', az: 0, el: 0 });
  const grid = scene({ dims, model: [part('3062b', ROUND_AT)], truth: solidsOf(part('3062b', ROUND_AT)), views: [view] });
  const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3005', ROUND_AT)], alternative: [part('3062b', ROUND_AT)], views: [view],
  }) }));
  assert.equal(result.supported, false, `平视机位不得给出采纳结论（reason=${result.reason}）`);
  assert.ok(['no-gain', 'insufficient-contrast', 'insufficient-samples', 'occluded', 'indistinguishable'].includes(result.reason), result.reason);
});

// ───────────────────────── 仰视 / 空证据 / 无对比 ─────────────────────────

test('A15 仰视看底缘：同一候选在仰视照片里同样成立，符号可逆', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  const view = makeView(dims, { photoId: 'bottom', az: 0, el: -60 });
  const grid = scene({ dims, model: [part('3003', ROUND_AT)], truth: solidsOf(part('3003', ROUND_AT)), views: [view] });
  const forward = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3941', ROUND_AT)], alternative: [part('3003', ROUND_AT)], views: [view],
  }) }));
  assert.equal(forward.measurable, true, `reason=${forward.reason}`);
  assert.equal(forward.supported, true, `仰视必须用可见的底缘判定（reason=${forward.reason}）`);
  assert.ok(forward.gain > 0.15, `增益必须明确为正，实际 ${forward.gain}`);
  const backward = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [view],
  }) }));
  assert.ok(backward.gain < 0 && backward.supported === false, '符号必须反转');
});

test('A16 全空掩膜 / 单色无对比图一律不给证据（不得当成「处处平滑」）', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  const mk = (photoId, mask, img) => {
    const view = makeView(dims, { photoId, az: 0, el: 89 });
    const grid = makeGrid(dims, [part('3003', ROUND_AT)], [view]);
    view.mask = mask;
    view.colorImg = img;
    return { grid, view };
  };
  const empty = mk('empty', new Uint8Array(180 * 180), new Uint8Array(180 * 180 * 3).fill(246));
  const blank = (() => {
    const img = new Uint8Array(180 * 180 * 3);
    for (let i = 0; i < 180 * 180; i++) { img[i * 3] = 180; img[i * 3 + 1] = 60; img[i * 3 + 2] = 50; }
    return mk('blank', new Uint8Array(180 * 180).fill(1), img);
  })();
  const cases = [[empty, 'no-foreground'], [blank, 'no-contrast']];
  for (const [{ grid, view }, reason] of cases) {
    for (const [original, alternative] of [['3003', '3941'], ['3941', '3003'], ['3068b', '3022'], ['3022', '3068b']]) {
      const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
        original: [part(original, ROUND_AT)], alternative: [part(alternative, ROUND_AT)], views: [view],
      }) }));
      assert.equal(result.measurable, false, `${reason}：measurable 必须为假`);
      assert.equal(result.supported, false);
      assert.equal(result.reason, reason, `期望 ${reason}，实际 ${result.reason}`);
      assert.equal(result.gain, 0);
    }
  }
});

test('A17 正侧平视、同占地同凸点、圆方投影重合 → 判「分不开」，绝不出 measurable', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  for (const [az, el] of [[0, 0], [90, 0], [180, 0], [0, 4]]) {
    const view = makeView(dims, { photoId: `level-${az}-${el}`, az, el });
    const grid = scene({ dims, model: [part('3941', ROUND_AT)], truth: solidsOf(part('3941', ROUND_AT)), views: [view] });
    const result = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
      original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [view],
    }) }));
    assert.equal(result.supported, false, `az=${az} el=${el} 不得采纳（reason=${result.reason}）`);
    assert.equal(result.measurable, false, `az=${az} el=${el} 投影重合时不该号称可测（reason=${result.reason}）`);
    assert.equal(result.reason, 'indistinguishable', `az=${az} el=${el} → ${result.reason}`);
  }
});

test('A18 1×1 圆方同占地（各一枚居中凸点）俯视：仍能靠角部差异分开，且符号可逆', () => {
  const dims = { xStuds: 3, zStuds: 3, yPlates: 3 };
  const at = [1, 0, 1];
  const view = makeView(dims, { photoId: 'top', az: 0, el: 89 });
  const grid = scene({ dims, model: [part('3005', at)], truth: solidsOf(part('3062b', at)), views: [view] });
  const roundWins = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3005', at)], alternative: [part('3062b', at)], views: [view],
  }) }));
  const boxWins = shape(scorePhotoEvidence({ grid, catalog, candidate: candidate({
    original: [part('3062b', at)], alternative: [part('3005', at)], views: [view],
  }) }));
  assert.ok(roundWins.gain > 0, `圆真值下圆件增益必须为正，实际 ${roundWins.gain}`);
  assert.ok(boxWins.gain < 0, `方件在圆真值下增益必须为负，实际 ${boxWins.gain}`);
  assert.ok(Math.abs(roundWins.gain + boxWins.gain) < 1e-9, '两种顺序必须互为相反数');
  assert.equal(boxWins.supported, false);
});

// ───────────────────────── 拆件 + 换截面：证据不得混用 ─────────────────────────

// 一块 1×2 长砖（3004）↔ 两块 1×1 砖（方 3005 / 圆 3062b），占据逐格相同：
// 这是「件数 + 截面同时变」的候选。正侧平视下两块方砖与两块圆砖投影完全重合，
// 中间那条竖缝既能由拆件产生、也能由圆方产生，所以**不许**只靠竖缝就给出支持。
const CONFUSE_DIMS = { xStuds: 4, zStuds: 3, yPlates: 3 };
const CONFUSE_AT = [1, 0, 1];
const LONG_1X2 = () => [part('3004', CONFUSE_AT)];
const TWO_1X1 = (id) => [part(id, CONFUSE_AT), part(id, [2, 0, 1])];

function confoundScene({ truthParts, az = 0, el = 0 }) {
  const view = makeView(CONFUSE_DIMS, { photoId: `c${az}_${el}`, az, el });
  const truth = truthParts.flatMap((p) => solidsOf(p));
  const grid = scene({ dims: CONFUSE_DIMS, model: LONG_1X2(), truth, views: [view] });
  return { grid, view };
}

const confoundPair = (grid, view, original, alternative) => shape(scorePhotoEvidence({
  grid, catalog, candidate: candidate({ original, alternative, views: Array.isArray(view) ? view : [view] }),
}));

test('A19 正侧平视 + 中竖缝：拆件与换截面混在一起时不得给出支持（双向）', () => {
  // 真实画面是两块方砖：确实有中竖缝，但那缝对「要不要换成圆件」毫无信息。
  const { grid, view } = confoundScene({ truthParts: TWO_1X1('3005'), az: 0, el: 0 });
  const forward = confoundPair(grid, view, LONG_1X2(), TWO_1X1('3062b'));   // 长砖 → 两块圆砖
  const backward = confoundPair(grid, view, TWO_1X1('3062b'), LONG_1X2());  // 两块圆砖 → 长砖
  for (const [label, result] of [['长砖→2圆', forward], ['2圆→长砖', backward]]) {
    assert.equal(result.measurable, false, `${label}：截面在平视下不可分，不得号称可测（reason=${result.reason}）`);
    assert.equal(result.supported, false, `${label}：不得只靠竖缝给出支持`);
    assert.equal(result.reason, 'indistinguishable', `${label} → ${result.reason}`);
    assert.equal(result.gain, 0);
    assert.equal(result.baselineScore, 0.5);
    assert.equal(result.alternativeScore, 0.5);
    assert.ok(result.diagnostics.confound && result.diagnostics.confound.shapeOnly === true, '必须走形状专用对照');
    assert.deepEqual(result.diagnostics.confound.sections.slice().sort(), ['b', 'r']);
  }
  // 反向真值（两块圆砖）也一样：平视里它和两块方砖投影不可区分。
  const roundTruth = confoundScene({ truthParts: TWO_1X1('3062b'), az: 0, el: 0 });
  for (const [original, alternative] of [[LONG_1X2(), TWO_1X1('3062b')], [TWO_1X1('3062b'), LONG_1X2()]]) {
    const result = confoundPair(roundTruth.grid, roundTruth.view, original, alternative);
    assert.equal(result.measurable, false, `圆真值平视也必须判不可分（${result.reason}）`);
    assert.equal(result.supported, false);
  }
});

test('A20 同一候选在可分辨的俯视里仍按形状证据裁决，且正负对称', () => {
  // 方真值：换成方截面的长砖应当被支持；换成圆截面的两块圆砖应当被否。
  const squareTruth = confoundScene({ truthParts: TWO_1X1('3005'), el: 89 });
  const toBox = confoundPair(squareTruth.grid, squareTruth.view, TWO_1X1('3062b'), LONG_1X2());
  const toRound = confoundPair(squareTruth.grid, squareTruth.view, LONG_1X2(), TWO_1X1('3062b'));
  assert.equal(toBox.measurable, true, `reason=${toBox.reason}`);
  assert.equal(toBox.supported, true, `方真值下换成长方砖应被支持（reason=${toBox.reason}）`);
  assert.ok(toBox.gain > 0.15, `增益必须明确为正，实际 ${toBox.gain}`);
  assert.equal(toRound.supported, false, '方真值下换成圆件不得被支持');
  assert.ok(toRound.gain < 0, `方真值下换成圆件必须为负增益，实际 ${toRound.gain}`);
  assert.ok(Math.abs(toBox.gain + toRound.gain) < 1e-9, '双向互换的增益必须互为相反数');

  // 圆真值：方向对调后结论也必须对调。
  const roundTruth = confoundScene({ truthParts: TWO_1X1('3062b'), el: 89 });
  const roundToRound = confoundPair(roundTruth.grid, roundTruth.view, LONG_1X2(), TWO_1X1('3062b'));
  const roundToBox = confoundPair(roundTruth.grid, roundTruth.view, TWO_1X1('3062b'), LONG_1X2());
  assert.equal(roundToRound.measurable, true, `reason=${roundToRound.reason}`);
  assert.equal(roundToRound.supported, true, `圆真值下换成圆件应被支持（reason=${roundToRound.reason}）`);
  assert.ok(roundToRound.gain > 0.15, `增益必须明确为正，实际 ${roundToRound.gain}`);
  assert.equal(roundToBox.supported, false);
  assert.ok(roundToBox.gain < 0, `圆真值下换成长方砖必须为负增益，实际 ${roundToBox.gain}`);
  assert.ok(Math.abs(roundToRound.gain + roundToBox.gain) < 1e-9, '圆真值下双向也必须互为相反数');
});

test('A21 分件那一侧没有唯一定义的「另一个截面」时，形状问题无从测起 → measurable:false', () => {
  // 分件侧是「一块圆 + 一块方」：整侧截面不唯一，「换成另一截面」没有定义。
  for (const az of [0, 89]) {
    for (const el of [0, 89]) {
      const mixed = [part('3062b', CONFUSE_AT), part('3005', [2, 0, 1])];
      const { grid, view } = confoundScene({ truthParts: mixed, az, el });
      for (const [original, alternative] of [[mixed, LONG_1X2()], [LONG_1X2(), mixed]]) {
        const result = confoundPair(grid, view, original, alternative);
        assert.equal(result.measurable, false, `az=${az} el=${el} 不得号称可测（reason=${result.reason}）`);
        assert.equal(result.supported, false);
        assert.equal(result.reason, 'section-not-testable', `az=${az} el=${el} → ${result.reason}`);
        assert.equal(result.gain, 0);
        assert.deepEqual([result.baselineScore, result.alternativeScore], [0.5, 0.5]);
      }
    }
  }
});

test('A22 多机位里只要有一张俯视可分，就按形状证据裁决（平视那张不得被当成证据）', () => {
  const dims = { xStuds: 4, zStuds: 3, yPlates: 3 };
  const level = makeView(dims, { photoId: 'level', az: 0, el: 0 });
  const top = makeView(dims, { photoId: 'top', az: 0, el: 89 });
  const truth = [...[part('3005', CONFUSE_AT), part('3005', [2, 0, 1])]].flatMap((p) => solidsOf(p));
  const grid = scene({ dims, model: [part('3004', CONFUSE_AT)], truth, views: [level, top] });
  const result = confoundPair(grid, [level, top], [part('3062b', CONFUSE_AT), part('3062b', [2, 0, 1])], [part('3004', CONFUSE_AT)]);
  assert.equal(result.measurable, true, `俯视可分就必须可测（reason=${result.reason}）`);
  assert.equal(result.supported, true, `方真值下换成长方砖应被支持（reason=${result.reason}）`);
  assert.ok(result.gain > 0.15, `增益必须明确为正，实际 ${result.gain}`);
  assert.equal(result.views, 1, '只有那张俯视在出证据，平视那张必须被排除');
  const reversed = confoundPair(grid, [level, top], [part('3004', CONFUSE_AT)], [part('3062b', CONFUSE_AT), part('3062b', [2, 0, 1])]);
  assert.equal(reversed.supported, false);
  assert.ok(Math.abs(result.gain + reversed.gain) < 1e-9, '多机位下双向仍必须互为相反数');
});

test('A23 形状专用对照的回包形状与普通路径一致（可序列化、有界、诊断可复核）', () => {
  const { grid, view } = confoundScene({ truthParts: TWO_1X1('3005'), el: 0 });
  for (const [original, alternative] of [
    [LONG_1X2(), TWO_1X1('3062b')],
    [TWO_1X1('3062b'), LONG_1X2()],
    [LONG_1X2(), TWO_1X1('3005')],
  ]) {
    const result = confoundPair(grid, view, original, alternative); // shape() 内部已断言不可测归一与可序列化
    assert.equal(typeof result.reason, 'string');
    assert.ok(Array.isArray(result.diagnostics.whys));
    assert.ok(result.diagnostics.viewStates.length <= 3);
    const roundTrip = JSON.parse(JSON.stringify(result));
    assert.deepEqual(roundTrip, result, '形状专用对照的 diagnostics 也必须可 JSON 往返');
    for (const key of ['baselineScore', 'alternativeScore', 'gain']) {
      assert.ok(Number.isFinite(roundTrip[key]), `${key} 必须是有限数，实际 ${roundTrip[key]}`);
    }
    assert.ok(Math.abs(roundTrip.gain - (roundTrip.alternativeScore - roundTrip.baselineScore)) < 1e-9);
  }
});

test('A24 不可测一律 gain=0、两边 0.5（读数不得冒充证据），纯拆件行为不变', () => {
  const cases = [
    // 平视：截面不可分
    confoundScene({ truthParts: TWO_1X1('3005'), el: 0 }),
    // 俯视：只拆件不换截面（旧行为：内缝没有外形差异 → 不给分）
    confoundScene({ truthParts: TWO_1X1('3005'), el: 89 }),
  ];
  for (const { grid, view } of cases) {
    for (const [original, alternative] of [
      [LONG_1X2(), TWO_1X1('3062b')],
      [TWO_1X1('3062b'), LONG_1X2()],
      [LONG_1X2(), TWO_1X1('3005')],   // 纯粹 1×2 → 两块 1×1：件数变、截面不变
      [TWO_1X1('3005'), LONG_1X2()],
    ]) {
      const result = confoundPair(grid, view, original, alternative);
      if (result.measurable) continue;
      assert.equal(result.gain, 0, `不可测必须 gain=0（reason=${result.reason}, gain=${result.gain}）`);
      assert.equal(result.baselineScore, 0.5);
      assert.equal(result.alternativeScore, 0.5);
      assert.equal(result.supported, false);
    }
    // 纯拆件（截面不变）绝不能被判成「换截面」的形状专用对照。
    const split = confoundPair(grid, view, LONG_1X2(), TWO_1X1('3005'));
    assert.equal(split.diagnostics.confound, null, '件数变但截面不变时不得走形状专用对照');
  }
});

// ───────────────────────── 纯函数 / 确定性 ─────────────────────────

test('A25 纯函数：不改入参、结果可复现、诊断有界', () => {
  const { grid, view } = roundScene({ truthPart: '3941' });
  const input = candidate({ original: [part('3003', ROUND_AT)], alternative: [part('3941', ROUND_AT)], views: [view] });
  const snapshot = JSON.stringify({
    candidate: input, mask: [...view.mask], img: [...view.colorImg], data: [...grid.data],
  });
  const first = shape(scorePhotoEvidence({ grid, catalog, candidate: input }));
  const second = shape(scorePhotoEvidence({ grid, catalog, candidate: input }));
  assert.deepEqual(first, second, '同一输入必须给出同一结论');
  assert.equal(JSON.stringify({
    candidate: input, mask: [...view.mask], img: [...view.colorImg], data: [...grid.data],
  }), snapshot, '不得修改入参（候选 / 掩膜 / 彩色图 / 网格占位）');
  assert.ok(Array.isArray(first.diagnostics.viewStates) && first.diagnostics.viewStates.length <= 3);
  assert.ok(Array.isArray(first.diagnostics.whys));
});
