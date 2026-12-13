/** Phase 18-B 离线诊断。保留逐段原始测量，既不汇总为支持票，也不改动生产判据。 */
import { needsExactBoxCheck } from '../src/core/collision/boxes.js';
import { readPartShape } from '../src/core/convert/parts/part-catalog-index.js';
import { seamMeasurement } from '../src/core/convert/choices/boundary-evidence.js';

const { ownership, seamDiff, groupSeams, seamFaces, measureSeam } = seamMeasurement;
// 与 structure-evidence.js 的 pickViews / seamCase 对齐。工作量按整条候选累计。
const MAX_VIEWS = 8, MAX_NEW_UNITS = 96, MAX_GONE_UNITS = 48, WORK_BUDGET = 160000;
const empty = (reason) => ({ reason, groups: [] });

// 先筛有效彩色机位，再按照片去重。只报告可测性，单机位仍可诊断。
function colorViews(grid) {
  const picked = new Map();
  for (const view of grid.colorViews) {
    const { photoId, w, h, mask, colorImg, cam } = view ?? {};
    if (typeof photoId !== 'string' || !photoId.trim() || picked.has(photoId)) continue;
    if (![w, h].every((n) => Number.isInteger(n) && n >= 8) || mask?.length !== w * h
      || ![3 * w * h, 4 * w * h].includes(colorImg?.length)) continue;
    if (!Array.isArray(cam?.dir) || ![0, 1, 2].every((i) => Number.isFinite(cam.dir[i]))) continue;
    picked.set(photoId, view);
    if (picked.size === MAX_VIEWS) break;
  }
  return [...picked.values()];
}

function changedParts(model, ids) {
  if (!Array.isArray(model?.parts) || !Array.isArray(ids) || !ids.length
    || ids.some((id) => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) return null;
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  if (byId.size !== model.parts.length || !ids.every((id) => byId.has(id))) return null;
  return ids.map((id) => byId.get(id));
}

function plain(part, catalog) {
  const def = catalog.parts[part.part];
  const shape = def && readPartShape(part.part, def);
  if (!shape || !['brick', 'plate'].includes(shape.kind) || shape.h !== def.h
    || needsExactBoxCheck(def) || def.offGrid || def.occupies === false) return false;
  const caps = shape.capabilities ?? {};
  return !(caps.sideStuds || caps.bars || caps.clips || caps.wedge || caps.jumper || caps.chiral)
    && Array.isArray(part.at) && part.at.length === 3 && part.at.every(Number.isSafeInteger)
    && Number.isInteger((part.rot ?? 0) / 90) && Number.isFinite(Number(part.color))
    && (part.up ?? '+y') === '+y' && !part.snot && !part.mount && !part.subassembly;
}

// seamFaces 已将 y 片数换成世界长度（侧面 along 高一片）。只投影实测面，
// 横向在缝中点两侧各走半格再相减，保留透视、相机滚转和亚像素位置。
function pixelFrame(grid, view, unit, solid, faceName) {
  const face = seamFaces(unit, solid).find((f) => f.face === faceName);
  if (!face) return null;
  const { from, along, cross } = face;
  const project = (t, s) => {
    const [x, y, z] = from.map((v, i) => v + along[i] * t + cross[i] * s);
    const [u, v] = grid.projectVoxelToView(x, y, z, view, (n) => n);
    return [u, v];
  };
  const p0 = project(0, 0), p1 = project(1, 0);
  const a = project(0.5, -0.5), b = project(0.5, 0.5);
  const du = b[0] - a[0], dv = b[1] - a[1];
  const area = (p1[0] - p0[0]) * dv - (p1[1] - p0[1]) * du;
  if (!Number.isFinite(area) || area === 0) return null;
  return { p0, p1, cross: [du, dv] };
}

function inspect({ model, catalog, grid, candidate }) {
  if (candidate?.kind === 'grow' || candidate?.kind === 'trim') return empty('occupancy-mismatch');
  if (!catalog?.parts || typeof grid?.get !== 'function' || typeof grid.idx !== 'function'
    || ![grid.xStuds, grid.yPlates, grid.zStuds].every((n) => Number.isSafeInteger(n) && n > 0)) {
    return empty('invalid-input');
  }
  const removed = changedParts(model, candidate?.removedIds);
  const added = changedParts(candidate?.model, candidate?.addedIds);
  if (!removed || !added || added.some((p) => candidate.removedIds.includes(p.id))) return empty('invalid-input');
  const parts = [...removed, ...added];
  if (!parts.every((p) => plain(p, catalog))) return empty('not-plain-part');
  const first = removed[0], def = catalog.parts[first.part];
  if (parts.some((p) => p.at[1] !== first.at[1] || catalog.parts[p.part].h !== def.h)) return empty('layer-mismatch');
  if (parts.some((p) => catalog.parts[p.part].kind !== def.kind)) return empty('kind-mismatch');
  if (parts.some((p) => Number(p.color) !== Number(first.color))) return empty('color-mismatch');

  const before = ownership(removed, catalog, grid), after = ownership(added, catalog, grid);
  if (!before || !after) return empty('invalid-input');
  if (before.size !== after.size || [...before.keys()].some((k) => !after.has(k))) return empty('occupancy-mismatch');
  const { newSeams, goneSeams } = seamDiff(before, after);
  if (!newSeams.length && !goneSeams.length) return empty('no-structural-change');
  if (newSeams.length > MAX_NEW_UNITS || goneSeams.length > MAX_GONE_UNITS) return empty('budget-exceeded');
  if (!Array.isArray(grid.colorViews) || typeof grid.projectVoxelToView !== 'function') return empty('no-view-data');
  const views = colorViews(grid);
  if (!views.length) return empty('no-view-data');

  // 等占据已逐格验证。原始网格之外再补齐变动件，以免把同件内部误判成外露面。
  const solid = (x, y, z) => x >= 0 && x < grid.xStuds && y >= 0 && y < grid.yPlates && z >= 0 && z < grid.zStuds
    && (grid.get(x, y, z) || before.has(`${x},${y},${z}`));
  const collect = (change, seams, owners) => groupSeams(seams, owners).map(({ key, units }) => ({
    units, group: { key: `${change}|${key}`, change, observations: [] },
  }));
  const batches = [...collect('new', newSeams, added), ...collect('gone', goneSeams, removed)];
  const budget = { work: 0 };
  for (const view of views) {
    const cache = new Map();
    for (const { units, group } of batches) {
      for (const unit of units) {
        const m = measureSeam(grid, view, unit, solid, cache, budget);
        if (budget.work > WORK_BUDGET || m.why === 'budget') return empty('budget-exceeded');
        const { axis, plane, x, y, z } = unit;
        const observation = { photoId: view.photoId, dir: view.cam.dir.slice(0, 3), unit: { axis, plane, x, y, z } };
        const frame = m.state === 'unusable' ? null : pixelFrame(grid, view, unit, solid, m.face);
        group.observations.push(frame
          ? { ...observation, ...m, why: 'ok', frame }
          : { ...observation, state: 'unusable', why: m.why ?? 'degenerate', frame: null });
      }
    }
  }
  return { reason: 'ok', groups: batches.map(({ group }) => group) };
}

/** 输入为 replayCandidates 的一行及其原始基线。输出只含 JSON 数据，不持有图像或网格。 */
export function inspectCandidateSeams(input) {
  try {
    return inspect(input);
  } catch {
    return empty('invalid-input');
  }
}
