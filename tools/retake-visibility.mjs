/** Phase 18-C：只预测拆分缝的可测机位。窗口存在不代表照片有缝。 */
import { PLATE } from '../src/core/core.js';
import { inspectCandidateSeams } from './seam-visibility.mjs';

const BATCH = 8; // B1 每次最多读取八个有效机位
const MAX_VIEWS = 512, MAX_SIZE = 4096;
const validId = (id) => typeof id === 'string' && id.trim().length > 0;

function checkGeometry(dims, size) {
  if (![dims?.xStuds, dims?.yPlates, dims?.zStuds].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError('网格尺寸无效 (input-invalid)');
  }
  if (!Number.isInteger(size) || size < 8 || size > MAX_SIZE) {
    throw new RangeError(`size 必须为 8 至 ${MAX_SIZE} 的整数 (input-invalid)`);
  }
}

/** 与 visual-hull.js 的零滚转正交相机同轴。正方形取景框的两轴共用同一世界尺度。 */
export function makeRetakeCamera({ dims, az, el, size = 640 } = {}) {
  checkGeometry(dims, size);
  if (!Number.isFinite(az) || !Number.isFinite(el) || Math.abs(el) > 90) {
    throw new TypeError('机位 az/el 无效 (input-invalid)');
  }
  const cx = dims.xStuds / 2, cy = dims.yPlates * PLATE / 2, cz = dims.zStuds / 2;
  const a = (az % 360) * Math.PI / 180;
  const e = Math.max(-89.9, Math.min(89.9, el)) * Math.PI / 180;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  const dir = [sa * ce, se, ca * ce];
  const u_axis = [ca, 0, -sa];
  const v_axis = [-sa * se, ce, -ca * se];
  // 中心对称长方体投影的半跨度等于三条半轴投影绝对值之和。
  const extent = ([x, y, z]) => cx * Math.abs(x) + cy * Math.abs(y) + cz * Math.abs(z);
  const hw = Math.max(extent(u_axis), extent(v_axis)) * 1.08;
  return { cx, cy, cz, dir, u_axis, v_axis, hw, hh: hw };
}

// 先按 B1 口径筛选、去重再分批，避免坏图或跨批重复 ID 占用机位。
function existingViews(grid) {
  const byId = new Map();
  for (const view of grid.colorViews) {
    const { photoId, w, h, cam, mask, colorImg } = view ?? {};
    if (!validId(photoId) || byId.has(photoId)) continue;
    if (![w, h].every((n) => Number.isInteger(n) && n >= 8) || mask?.length !== w * h
      || ![3 * w * h, 4 * w * h].includes(colorImg?.length)) continue;
    if (!Array.isArray(cam?.dir) || ![0, 1, 2].every((i) => Number.isFinite(cam.dir[i]))) continue;
    byId.set(photoId, view);
  }
  return byId;
}

function neutralImage(size) {
  return { w: size, h: size, mask: new Uint8Array(size * size).fill(1),
    colorImg: new Uint8Array(3 * size * size).fill(128) };
}

function planViews(grid, poses, size) {
  const original = existingViews(grid);
  const views = [], batches = [];
  const append = (images, existing) => {
    for (const { photoId, cam } of images) {
      views.push({ photoId, dir: cam.dir.slice(0, 3).map((v) => v + 0), existing });
    }
    for (let i = 0; i < images.length; i += BATCH) batches.push(images.slice(i, i + BATCH));
  };
  append([...original.values()], true);
  const ids = new Set(original.keys());
  // 所有新机位共享一份只读全前景图。无 bbox / distance，原投影闭包走默认正交分支。
  const image = poses.length ? neutralImage(size) : null;
  const predicted = [];
  for (const pose of poses) {
    const { photoId, az, el, roll = 0 } = pose ?? {};
    if (!validId(photoId) || ids.has(photoId) || roll !== 0) {
      throw new TypeError('补拍 photoId 缺失、重复或 roll 非零 (input-invalid)');
    }
    ids.add(photoId);
    const cam = makeRetakeCamera({ dims: grid, az, el, size });
    predicted.push({ photoId, az, el, roll, cam, ...image });
  }
  append(predicted, false);
  return { views, batches };
}

function inspectSplit({ model, catalog, grid, candidate }, batches) {
  const row = { id: candidate.id, groups: [] };
  const byKey = new Map();
  function collect(images, keysOnly = false) {
    // 仅遮蔽 colorViews，保留非枚举投影闭包、原型上的 get/idx 与原始占据。
    const batch = Object.create(grid, { colorViews: { value: images } });
    const { reason, groups } = inspectCandidateSeams({ model, catalog, grid: batch, candidate });
    if (reason === 'budget-exceeded' && images.length > 1) {
      // 批内预算耗尽时二分重试。单机位超限就保守地不给该机位窗口。
      const mid = images.length >> 1;
      collect(images.slice(0, mid));
      collect(images.slice(mid));
      return;
    }
    if (reason !== 'ok') return;
    if (!byKey.size) {
      for (const { key, change } of groups) {
        byKey.set(key, { change, visibleIn: new Set() });
        if (change === 'gone') row.hasGone = true;
      }
    }
    if (new Set(groups.map((g) => g.key)).size !== groups.length || groups.length !== byKey.size
      || groups.some(({ key, change }) => byKey.get(key)?.change !== change)) {
      throw new Error(`候选 ${candidate.id} 的分批缝组不一致`);
    }
    if (keysOnly) return;
    for (const { key, change, observations } of groups) {
      if (change !== 'new') continue;
      const { visibleIn } = byKey.get(key);
      for (const { photoId, frame, state } of observations) {
        if (frame && state !== 'unusable') visibleIn.add(photoId);
      }
    }
  }
  for (const batch of batches) collect(batch);
  if (!byKey.size) {
    // B1 至少要一个机位才返回组。无可测机位时用朝下方的视线只取键，B1 没有底面窗口。
    collect([{ photoId: 'keys-only', cam: { dir: [0, -1, 0] }, ...neutralImage(8) }], true);
  }
  for (const [key, { change, visibleIn }] of byKey) {
    if (change === 'new') row.groups.push({ key, visibleIn: [...visibleIn] });
  }
  return row;
}

/** 同步、只读。每个物理可行的 split 占一行，groups 为空表示无法诊断，不能据此通过。 */
export function predictRetakeVisibility({ replay, catalog, grid, poses, size = 640 } = {}) {
  checkGeometry(grid, size);
  if (!Array.isArray(replay?.baseline?.parts) || !Array.isArray(replay.candidates) || !catalog?.parts
    || !Array.isArray(poses) || !Array.isArray(grid.colorViews) || typeof grid.projectVoxelToView !== 'function'
    || typeof grid.get !== 'function' || typeof grid.idx !== 'function') {
    throw new TypeError('缺少重放、目录或原始网格机位数据 (input-invalid)');
  }
  if (grid.colorViews.length + poses.length > MAX_VIEWS || replay.candidates.length > 256) {
    throw new RangeError('机位或重放候选数量超限 (budget-exceeded)');
  }
  const { views, batches } = planViews(grid, poses, size);
  const candidates = [], ids = new Set();
  for (const candidate of replay.candidates) {
    if (candidate?.kind !== 'split' || candidate.physical?.valid !== true) continue;
    if (!validId(candidate.id) || ids.has(candidate.id)) throw new TypeError('候选 id 无效或重复 (input-invalid)');
    ids.add(candidate.id);
    candidates.push(inspectSplit({ model: replay.baseline, catalog, grid, candidate }, batches));
  }
  return { views, candidates };
}
