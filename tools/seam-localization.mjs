/** Phase 18-E3。只验证新增缝的正证据。平坦反证和消失缝分别由 E1、E2 判断。 */
import { PLATE } from '../src/core/core.js';
import { seamMeasurement } from '../src/core/convert/choices/boundary-evidence.js';
import { measureSeamProfile } from './seam-profile.mjs';

const { ownership, seamDiff, groupSeams, seamFaces } = seamMeasurement;
const reject = reason => ({ valid: false, score: 0, reason });
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const independent = (a, b) => Math.abs(dot(a.dir, b.dir)) <= 0.9;
const cell = ({ axis, x, y, z }) => `${axis},${x},${y},${z}`;
const MAX_RAY_STEPS = 160000;
const MAX_SHIFT = 0.18; // 保留 B2 的世界尺度上限。移动后整个剖面仍在 ±(0.70 + 0.18) 格内。
const MAX_PX = 8;       // 仅允许独立视角预测把高分辨率图上的定位范围从 5px 延至 8px。

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

// B1 在原缝线上做过遮挡检测。实际谷心可能移到另一条射线上，沿原面再查一次。
function visible({ grid, solid, budget }, { face, dir }, shift) {
  for (const t of [0.2, 0.5, 0.8]) {
    const p = face.from.map((v, i) => v + t * face.along[i] + shift * face.cross[i] + 0.06 * face.normal[i]);
    for (let d = 0; ; d += 0.25) {
      if (++budget.rays > MAX_RAY_STEPS) return false;
      const x = Math.floor(p[0] + d * dir[0]), y = Math.floor((p[1] + d * dir[1]) / PLATE);
      const z = Math.floor(p[2] + d * dir[2]);
      if (x < 0 || y < 0 || z < 0 || x >= grid.xStuds || y >= grid.yPlates || z >= grid.zStuds) break;
      if (solid(x, y, z)) return false;
    }
  }
  return true;
}

// 按 B1 的面内坐标复核窗口归属。两条缝即使平行、同色、同向，也不能互借像素。
function matchesFrame(grid, view, face, { p0, p1, cross }) {
  const project = (t, s) => {
    const [x, y, z] = face.from.map((v, i) => v + t * face.along[i] + s * face.cross[i]);
    return grid.projectVoxelToView(x, y, z, view, v => v);
  };
  const same = (a, b) => [0, 1].every(i => Math.abs(a[i] - b[i]) < 1e-6);
  const a = project(0.5, -0.5), b = project(0.5, 0.5);
  return same(p0, project(0, 0)) && same(p1, project(1, 0)) && same(cross, [b[0] - a[0], b[1] - a[1]]);
}

// cross 始终指向世界正轴。使用其法向投影，斜视、滚转、镜向及不同焦距下符号与格距均可比。
function segment(ctx, obs, view, dir) {
  const face = seamFaces(obs.unit, ctx.solid).find(f => f.face === obs.face);
  if (!face || !(dot(face.normal, dir) >= 0.35) || !matchesFrame(ctx.grid, view, face, obs.frame)) return null;
  const { p0, p1, cross } = obs.frame;
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
  const scale = Math.abs(dx * cross[1] - dy * cross[0]) / Math.hypot(dx, dy);
  const profile = measureSeamProfile({ view, frame: obs.frame });
  if (profile.state === 'unusable' || !Number.isFinite(scale) || scale < 10) return null;
  return { face, dir, frame: obs.frame, view, scale, profile };
}

function locate(ctx, s, prediction) {
  let profile = s.profile;
  if (prediction !== null) {
    // 每段只试一次由另一机位预报的位置。原窗必须有越界线索，不能从平面、
    // 阶跃、掩膜缺口或已检测到的另一条线起步。重测仍用完整 B2 双侧对照。
    const expected = Math.abs(prediction * s.scale);
    if (expected <= 5 || expected > MAX_PX || profile.state !== 'unclear'
      || !['offset-out-of-range', 'adjacent-line'].includes(profile.reason)) return null;
    const { p0, p1, cross } = s.frame;
    const move = p => p.map((v, i) => v + prediction * cross[i]);
    profile = measureSeamProfile({ view: s.view, frame: { p0: move(p0), p1: move(p1), cross } });
    if (Math.abs(profile.offsetPx) > 1) return null;
  }
  if (profile.state !== 'seam' || profile.score < 0.5 || !Number.isFinite(profile.offsetPx)) return null;
  const shift = (prediction ?? 0) + profile.offsetPx / s.scale;
  if (Math.abs(shift) > MAX_SHIFT || Math.abs(shift * s.scale) > MAX_PX || !visible(ctx, s, shift)) return null;
  return { shift, scale: s.scale, score: profile.score };
}

// 一个机位只投一票。要求多数可测片段有窄谷，且谷心在同一个格坐标附近。
function track(ctx, camera, prediction = null) {
  const hits = camera.segments.map(s => locate(ctx, s, prediction)).filter(Boolean);
  if (hits.length * 2 <= camera.segments.length) return null;
  const shift = median(hits.map(h => h.shift));
  if (hits.some(h => Math.abs(h.shift - shift) > Math.min(0.05, 1 / h.scale))) return null;
  return { dir: camera.dir, shift, scale: median(hits.map(h => h.scale)), score: Math.min(...hits.map(h => h.score)) };
}

function reviewGroup(ctx, group, units) {
  const cameras = new Map();
  for (const obs of group.observations) {
    const view = ctx.views.get(obs.photoId);
    if (!view || !units.has(cell(obs.unit)) || obs.unit.plane !== obs.unit[obs.unit.axis] + 1
      || !view.cam.dir.slice(0, 3).every((v, i) => v === obs.dir[i])) return reject('inspection-mismatch');
    if (!cameras.has(obs.photoId)) {
      const n = Math.hypot(...obs.dir);
      if (obs.dir.length !== 3 || !Number.isFinite(n) || !n) return reject('invalid-direction');
      cameras.set(obs.photoId, { dir: obs.dir.map(v => v / n), seen: new Set(), segments: [] });
    }
    const camera = cameras.get(obs.photoId);
    const key = cell(obs.unit);
    if (camera.seen.has(key)) return reject('duplicate-observation');
    camera.seen.add(key);
    if (obs.state === 'unusable') continue;
    if (!['strong', 'unclear', 'flat'].includes(obs.state) || obs.why !== 'ok' || !obs.frame) return reject('invalid-observation');
    const s = segment(ctx, obs, view, camera.dir);
    if (s) camera.segments.push(s);
  }

  const anchors = [], missing = [];
  for (const camera of cameras.values()) {
    const hit = track(ctx, camera);
    if (hit) anchors.push(hit);
    else if (camera.segments.length) missing.push(camera);
  }
  if (!anchors.length) return reject('no-reliable-anchor');
  // 一条缝只拟合一个有符号的横向平移。不同机位不允许各自选位，也不迭代传播重定位结果。
  const prediction = median(anchors.map(a => a.shift));
  if (anchors.some(a => Math.abs(a.shift - prediction) > Math.min(0.04, 0.75 / a.scale))) {
    return reject('cross-view-offset-mismatch');
  }
  const supports = [...anchors];
  for (const camera of missing) {
    if (!anchors.some(a => independent(a, camera))) continue;
    const hit = track(ctx, camera, prediction);
    if (hit) supports.push(hit);
  }
  if (supports.length < 2) return reject('insufficient-independent-views');
  let score = 0, hasPair = false;
  for (const a of anchors) for (const b of supports) {
    if (a === b || !independent(a, b)) continue;
    hasPair = true;
    const error = Math.abs(a.shift - b.shift);
    if (error > Math.min(0.05, 1 / Math.max(a.scale, b.scale))) continue;
    score = Math.max(score, Math.min(a.score, b.score) * (1 - Math.abs(prediction) - error));
  }
  if (!score) return reject(hasPair ? 'cross-view-offset-mismatch' : 'collinear-views');
  return { valid: true, score };
}

// 与 B1 同序去重，避免同名坏图遮住后面的有效窗口。
function colorViews(grid) {
  const views = new Map();
  for (const view of grid.colorViews) {
    const { photoId, w, h, mask, colorImg, cam } = view ?? {};
    if (typeof photoId !== 'string' || !photoId.trim() || views.has(photoId)) continue;
    if (![w, h].every(n => Number.isInteger(n) && n >= 8) || mask?.length !== w * h
      || ![3 * w * h, 4 * w * h].includes(colorImg?.length) || !Array.isArray(cam?.dir)
      || ![0, 1, 2].every(i => Number.isFinite(cam.dir[i]))) continue;
    views.set(photoId, view);
    if (views.size === 8) break;
  }
  return views;
}

export function reviewNewSeams(input = {}) {
  try {
    const { model, candidate, grid, catalog, inspection } = input;
    if (!Array.isArray(model?.parts) || !Array.isArray(candidate?.model?.parts) || !catalog?.parts
      || !Array.isArray(grid?.colorViews) || typeof grid.get !== 'function') return reject('invalid-input');
    if (candidate.kind !== 'split' || candidate.physical?.valid !== true) return reject('ineligible-candidate');
    if (inspection?.reason !== 'ok' || !Array.isArray(inspection.groups)) return reject('invalid-inspection');
    const groups = inspection.groups.filter(g => g.change === 'new');
    if (!groups.length) return reject('no-new-seam');
    if (groups.reduce((n, g) => n + g.observations.length, 0) > 96 * 8) return reject('budget-exceeded');

    // 按候选自身的件对和单元核对新增组，避免漏组或把同平面的另一段借来投票。
    const select = (parts, ids) => {
      const byId = new Map(parts.map(p => [p.id, p]));
      return ids.map(id => byId.get(id));
    };
    const removed = select(model.parts, candidate.removedIds), added = select(candidate.model.parts, candidate.addedIds);
    const before = ownership(removed, catalog, grid), after = ownership(added, catalog, grid);
    if (!before || !after || before.size !== after.size || [...before.keys()].some(k => !after.has(k))
      || [...removed, ...added].some(p => Number(p.color) !== Number(removed[0].color))) return reject('invalid-split');
    const expected = groupSeams(seamDiff(before, after).newSeams, added);
    const pending = new Map(expected.map(g => [`new|${g.key}`, new Set(g.units.map(cell))]));
    const solid = (x, y, z) => x >= 0 && x < grid.xStuds && y >= 0 && y < grid.yPlates && z >= 0 && z < grid.zStuds
      && (grid.get(x, y, z) || before.has(`${x},${y},${z}`));
    const ctx = { grid, solid, views: colorViews(grid), budget: { rays: 0 } };
    let score = 1;
    for (const group of groups) {
      const units = pending.get(group.key);
      if (!units || !Array.isArray(group.observations)) return reject('inspection-mismatch');
      pending.delete(group.key);
      const result = reviewGroup(ctx, group, units);
      if (ctx.budget.rays > MAX_RAY_STEPS) return reject('budget-exceeded');
      if (!result.valid) return result;
      score = Math.min(score, result.score);
    }
    if (pending.size) return reject('missing-new-seam');
    return { valid: true, score, reason: 'supported' };
  } catch {
    return reject('invalid-input');
  }
}
