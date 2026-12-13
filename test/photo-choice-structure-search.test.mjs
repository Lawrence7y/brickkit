// Phase 17-G A —— `searchStructure` / `structureCandidates` 的回归（同步、纯函数、只读输入）。
//
// 契约：
//   · 候选只从原始模型的可见普通件构造：同层、同一步、同色、同族、相接 1-3 件、总面积 ≤16 格，
//     枚举目录中真实普通件的整数网格精确覆盖（拆 / 合 / 移缝），外加单件一格伸缩；
//     过滤逐格同形的「未变化」覆盖（含纯 ID/rot 变化），锁件与挂载关系一律不碰。
//   · 全局上限：候选 ≤256、实跑物理校验 ≤64、至多采纳一处；顺序完全确定。
//   · 未采纳时 `model` 原样返回（同一个对象）；采纳时只换掉被拆/合/伸缩的原件，其余件逐字段不变。
//   · 照片证据只经 `scoreStructureEvidence`（真实调用，不 mock），无证据一律不改。
//
// 照片是本文件用合成相机 + 射线投射现画的，只有「x=2 平面有没有一条真实暗缝」这一项变量；
// 几何与 17-D 的正样例逐格一致（2×4 砖拆成两颗 2×2），不涉及任何真值或题号特判。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PLATE } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { validate } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { structureCandidates, searchStructure } from '../src/core/convert/choices/structure-search.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../catalog/${name}.json`, import.meta.url), 'utf8'));
const catalog = { parts: load('parts').parts, colors: load('colors').colors };

/** 按零件占地造同网格 VoxelGrid（手写基线没有拟合网格，用它自己的体素即可）。 */
function gridOf(dims, parts) {
  const grid = new VoxelGrid(dims);
  for (const p of parts) {
    const def = catalog.parts[p.part], [sx, sz] = def.size;
    const [w, d] = (p.rot ?? 0) % 180 ? [sz, sx] : [sx, sz];
    for (let y = p.at[1]; y < p.at[1] + def.h; y++) {
      for (let z = p.at[2]; z < p.at[2] + d; z++) {
        for (let x = p.at[0]; x < p.at[0] + w; x++) { grid.set(x, y, z, 1); grid.setColor(x, y, z, p.color); }
      }
    }
  }
  return grid;
}

const part_ = (id, code, color, at, step, extra = {}) => ({ id, part: code, color, at, rot: 0, step, ...extra });

/** 目录里真实件在整数网格上的占地格（用于核对守恒与不重叠）。 */
function voxels(parts) {
  const map = new Map();
  for (const p of parts) {
    for (const b of partBoxes(p, catalog.parts[p.part])) {
      for (let y = Math.floor(b.y0); y < b.y1; y++) {
        for (let z = Math.floor(b.z0); z < b.z1; z++) {
          for (let x = Math.floor(b.x0); x < b.x1; x++) {
            const key = `${x},${y},${z}`;
            assert.equal(map.has(key), false, `体素 ${key} 被两件同时占据`);
            map.set(key, p.color);
          }
        }
      }
    }
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

const coverText = (cover) => cover.map((p) => `${p.part}@${p.at.join(',')}`).sort().join(' ');

// ───────────────────────── 1) 等占据重新铺排：拆 / 合 / 移缝 ─────────────────────────

test('同层相接的等占据精确覆盖覆盖了拆开、合并与移缝三种改法', () => {
  const brickDims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const split = structureCandidates({ catalog, grid: gridOf(brickDims, [part_('b1', '3001', 4, [0, 0, 0], 1)]),
    model: { parts: [part_('b1', '3001', 4, [0, 0, 0], 1)] } });
  assert.ok(split.candidates.some((c) => c.kind === 'split' && coverText(c.cover) === '3003@0,0,0 3003@2,0,0'),
    '2×4 砖必须能拆成两颗 2×2 砖');

  const pair = [part_('m1', '3003', 4, [0, 0, 0], 1), part_('m2', '3003', 4, [2, 0, 0], 1)];
  const merge = structureCandidates({ catalog, model: { parts: pair }, grid: gridOf(brickDims, pair) });
  const merged = merge.candidates.filter((c) => c.kind === 'merge');
  assert.deepEqual(merged.map((c) => coverText(c.cover)), ['3001@0,0,0'], '两颗 2×2 砖必须能合并成一颗 2×4 砖');
  assert.deepEqual(merged[0].removed.map((p) => p.id), ['m1', 'm2']);

  // 两块 1×3 板并排 = 2×3，件数不变但缝可以挪到别处（移缝）。
  const retileDims = { xStuds: 3, zStuds: 2, yPlates: 1 };
  const retileParts = [part_('r1', '3623', 15, [0, 0, 0], 1), part_('r2', '3623', 15, [0, 0, 1], 1)];
  const retile = structureCandidates({ catalog, model: { parts: retileParts }, grid: gridOf(retileDims, retileParts) });
  assert.deepEqual(retile.candidates.filter((c) => c.kind === 'retile').map((c) => coverText(c.cover)),
    ['3022@0,0,0 3023@2,0,0', '3022@1,0,0 3023@0,0,0'], '2×3 必须能移缝成 2×2 板 + 1×2 板（两种摆法）');
});

test('逐格同形的覆盖（含纯 ID / rot 变化）被当作未变化过滤掉', () => {
  const parts = [part_('b1', '3001', 4, [0, 0, 0], 1)];
  const { candidates, rejected } = structureCandidates({ catalog, model: { parts },
    grid: gridOf({ xStuds: 4, zStuds: 2, yPlates: 4 }, parts) });
  assert.equal(candidates.some((c) => coverText(c.cover) === '3001@0,0,0'), false);
  assert.equal(candidates.some((c) => { const f = coverText(c.cover); return f.split(' ').length === 1; }), false);
  assert.ok(rejected.unchanged >= 1, '未变化挡位必须如实计数');
});

// ───────────────────────── 2) 单件一格伸缩 ─────────────────────────

/**
 * 一格伸缩只允许「1 个 XZ 格 × 原件片高」。三组构造都满足：
 *  · 目标件 1 格厚，端部六邻域全空（网格外按空）；
 *  · 整体六个边界由别的件撑住（x/z 各一处）；
 *  · 基线是单一连通刚体（`validate` 可过）。
 */
const STACK = (id, part, at, rot = 0) => part_(id, part, 15, at, 1, { rot });

const GROW_X = { dims: { xStuds: 6, zStuds: 1, yPlates: 3 },
  parts: [STACK('p1', '3623', [1, 0, 0]), STACK('s1', '3623', [1, 1, 0]), STACK('t1', '3710', [1, 2, 0])] };
const GROW_Z = { dims: { xStuds: 1, zStuds: 6, yPlates: 3 },
  parts: [STACK('p1', '3623', [0, 0, 1], 90), STACK('s1', '3623', [0, 1, 1], 90), STACK('t1', '3710', [0, 2, 1], 90)] };
const TRIM_ANY = { dims: { xStuds: 5, zStuds: 4, yPlates: 3 },
  parts: [STACK('p1', '3710', [0, 0, 0]), STACK('p3', '3710', [0, 0, 2]), STACK('b1', '3020', [1, 1, 0]),
    STACK('b2', '3023', [1, 1, 2]), STACK('t1', '3023', [1, 2, 1], 90)] };

const stretchesOf = ({ dims, parts }) => structureCandidates({ catalog, model: { parts }, grid: gridOf(dims, parts) })
  .candidates.filter((c) => c.kind === 'grow' || c.kind === 'trim');

test('一格伸缩：X 向长出、Z 向长出各只有一处，且都只动一个 XZ 格', () => {
  assert.deepEqual(stretchesOf(GROW_X).map((c) => [c.kind, c.removed.map((p) => p.id), coverText(c.cover)]),
    [['grow', ['p1'], '3710@1,0,0']]);
  // 转角 90 的同一构造：轴必须真的是 Z（纵坐标），不是 Y。
  assert.deepEqual(stretchesOf(GROW_Z).map((c) => [c.kind, c.removed.map((p) => p.id), coverText(c.cover)]),
    [['grow', ['p1'], '3710@0,0,1']]);

  const [grow] = stretchesOf(GROW_X);
  const before = voxels(GROW_X.parts), after = voxels([...GROW_X.parts.filter((p) => p.id !== 'p1'), grow.cover[0]]);
  const won = after.filter(([k]) => !before.some(([b]) => b === k)).map(([k]) => k);
  const lost = before.filter(([k]) => !after.some(([g]) => g === k));
  assert.deepEqual([won, lost], [['4,0,0'], []], '只新增一个 XZ 格、一根不丢');
  const bounds = (cells) => [0, 1, 2].map((i) => [Math.min(...cells.map(([k]) => +k.split(',')[i])),
    Math.max(...cells.map(([k]) => +k.split(',')[i]))]);
  assert.deepEqual(bounds(after.map(([k]) => [k])), bounds(before.map(([k]) => [k])), '整体 min/max XYZ 不变');
});

test('一格伸缩：缩回一格同样只动一个 XZ 格', () => {
  const trims = stretchesOf(TRIM_ANY);
  assert.ok(trims.length > 0);
  for (const trim of trims) {
    assert.equal(trim.kind, 'trim');
    assert.equal(trim.removed.length, 1);
    const before = voxels(TRIM_ANY.parts);
    const after = voxels([...TRIM_ANY.parts.filter((p) => p !== trim.removed[0]), trim.cover[0]]);
    assert.equal(before.length - after.length, 1, '缩一格只应少一个体素');
    const bounds = (cells) => [0, 1, 2].map((i) => [Math.min(...cells.map(([k]) => +k.split(',')[i])),
      Math.max(...cells.map(([k]) => +k.split(',')[i]))]);
    assert.deepEqual(bounds(after.map(([k]) => [k])), bounds(before.map(([k]) => [k])));
  }
});

test('一格伸缩只限自由端：宽 2 的整排、端部贴邻件的都不生成', () => {
  // 2 格厚的板沿长轴长一格会同时动两个 XZ 格 → 首版一律不做。
  assert.deepEqual(stretchesOf({ dims: { xStuds: 5, zStuds: 4, yPlates: 3 },
    parts: [STACK('w1', '3021', [0, 0, 0])] }), []);
  // 目标件正上方压着别的件（端部被扣合）时同样不生成。
  assert.deepEqual(stretchesOf({ dims: { xStuds: 5, zStuds: 1, yPlates: 3 },
    parts: [STACK('p1', '3623', [0, 0, 0]), STACK('cap', '3710', [0, 1, 0])] }), []);
});

test('锁件、挂载子件与已签收件的原地不动', () => {
  const parts = [
    part_('locked', '3003', 4, [0, 0, 0], 1, { mount: 'frame' }),
    part_('proven', '3003', 4, [2, 0, 0], 1, { status: 'proven' }),
    part_('child', '3003', 4, [0, 0, 2], 1, { snap: { on: 'locked' } }),
  ];
  const { candidates } = structureCandidates({ catalog, model: { parts },
    grid: gridOf({ xStuds: 4, zStuds: 4, yPlates: 4 }, parts) });
  assert.deepEqual(candidates, []);
});

// ───────────────────────── 3) 物理验收与照片证据 ─────────────────────────

/**
 * 合成照片：把模型投影成灰度剪影，再把 `seam(point)` 判真的外露面画成暗线。
 * 只有「照片里到底有没有这条缝」这一项是变量，其余几何逐像素相同。
 * 相机与 `visual-hull.js` 同式；两张视角（正视 + 俯视）互不共线，证据模块要求至少两条。
 */
const VIEWS = [{ photoId: 'photo-front', az: 0, el: 0 }, { photoId: 'photo-side', az: 90, el: 0 },
  { photoId: 'photo-top', az: 0, el: 88 }];

function camera(az, el) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  return { dir: [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)],
    u_axis: [Math.cos(a), 0, -Math.sin(a)],
    v_axis: [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)] };
}

function photoGrid(dims, model, { seam = null, views = VIEWS, scale = 16, size = 72 } = {}) {
  const grid = gridOf(dims, model.parts);
  const made = views.map(({ photoId, az, el }) => {
    const cam = camera(az, el);
    cam.cx = dims.xStuds / 2;
    cam.cy = (dims.yPlates * PLATE) / 2;
    cam.cz = dims.zStuds / 2;
    return paint(grid, { photoId, az, el, roll: 0, w: size, h: size, scale, cam }, seam);
  });
  const project = (vx, vy, vz, view, round = Math.round) => {
    const c = view.cam, dx = vx - c.cx, dy = vy - c.cy, dz = vz - c.cz;
    const xc = dx * c.u_axis[0] + dy * c.u_axis[1] + dz * c.u_axis[2];
    const yc = dx * c.v_axis[0] + dy * c.v_axis[1] + dz * c.v_axis[2];
    return [round(view.w / 2 + xc * view.scale), round(view.h / 2 - yc * view.scale)];
  };
  Object.defineProperty(grid, 'colorViews', { value: made, enumerable: false, writable: true, configurable: true });
  Object.defineProperty(grid, 'projectVoxelToView', { value: project, enumerable: false, writable: true, configurable: true });
  return grid;
}

/** 射线投射一张照片（测试夹具，不是被测代码）：命中面在 `seam` 上就画暗线。 */
function paint(grid, view, seam) {
  const { w, h, cam, scale } = view;
  const mask = new Uint8Array(w * h), img = new Uint8Array(w * h * 4);
  const reach = Math.hypot(grid.xStuds, grid.yPlates * PLATE, grid.zStuds) + 1;
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const xc = (px - w / 2) / scale, yc = (h / 2 - py) / scale;
      const ox = cam.cx + xc * cam.u_axis[0] + yc * cam.v_axis[0];
      const oy = cam.cy + xc * cam.u_axis[1] + yc * cam.v_axis[1];
      const oz = cam.cz + xc * cam.u_axis[2] + yc * cam.v_axis[2];
      const solid = (t) => {
        const x = Math.floor(ox + cam.dir[0] * t), y = Math.floor((oy + cam.dir[1] * t) / PLATE);
        const z = Math.floor(oz + cam.dir[2] * t);
        return grid.inBounds(x, y, z) && grid.get(x, y, z);
      };
      let inside = null, outside = null;
      for (let t = reach; t > -reach; t -= 0.1) {
        if (!solid(t)) { outside = t; continue; }
        inside = t;
        break;
      }
      const p = py * w + px, i = p * 4;
      if (inside === null) { img[i] = 245; img[i + 1] = 245; img[i + 2] = 240; continue; }
      let lo = inside, hi = outside ?? inside - 0.1;
      for (let k = 0; k < 14; k++) {
        const mid = (lo + hi) / 2;
        if (solid(mid)) lo = mid; else hi = mid;
      }
      const t = (lo + hi) / 2;
      const point = [ox + cam.dir[0] * t, oy + cam.dir[1] * t, oz + cam.dir[2] * t];
      const rgb = seam && seam(point) ? [40, 12, 10] : [200, 62, 48];
      img[i] = rgb[0]; img[i + 1] = rgb[1]; img[i + 2] = rgb[2]; img[i + 3] = 255;
      mask[p] = 1;
    }
  }
  view.mask = mask;
  view.colorImg = img;
  return view;
}

/** 一条真实接缝：`axis` 上的世界平面，只落在 [fromPlate, toPlate) 这些片层里。 */
const seamAt = (axis, plane, fromPlate = 0, toPlate = Infinity) => (point) => Math.abs(point[axis] - plane) <= 0.06
  && Math.floor(point[1] / PLATE) >= fromPlate && Math.floor(point[1] / PLATE) < toPlate;

const SEAM_DIMS = { xStuds: 4, zStuds: 2, yPlates: 4 };
/** 底板把两颗半砖连成单一刚体，砖顶外露，因此正视与俯视都能看到同一条缝。 */
const SEAM_MODEL = () => ({ parts: [part_('p0', '3020', 15, [0, 0, 0], 1), part_('p1', '3001', 4, [0, 1, 0], 2)] });
const PLATE_MODEL = () => ({ parts: [part_('p0', '3020', 15, [0, 0, 0], 1), part_('p1', '3020', 4, [0, 1, 0], 2)] });

function assertSearchShape(search) {
  assert.ok(Number.isInteger(search.attempted) && search.attempted >= 0 && search.attempted <= 256);
  assert.ok(Number.isInteger(search.examined) && search.examined >= 0 && search.examined <= 64);
  assert.ok(search.accepted === 0 || search.accepted === 1);
  assert.equal(search.regions.length, search.accepted);
  for (const [code, count] of Object.entries(search.rejected)) {
    assert.ok(Number.isInteger(count) && count > 0, `拒绝原因 ${code} 的计数必须是正整数`);
  }
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(search)), 'search 必须可 JSON 序列化');
}

test('真实照片里存在这条新接缝时，采纳唯一一处同层拆分', () => {
  const model = SEAM_MODEL();
  const before = structuredClone(model.parts);
  const { model: out, search } = searchStructure({ model, catalog, grid: photoGrid(SEAM_DIMS, model, { seam: seamAt(0, 2, 1) }) });

  assertSearchShape(search);
  assert.equal(search.accepted, 1);
  assert.deepEqual(search.regions[0].removedIds, ['p1']);
  assert.equal(search.regions[0].kind, 'split');
  assert.equal(search.regions[0].id, 'structure-1');
  assert.deepEqual(search.regions[0].evidence, ['photo-front', 'photo-top'], '证据必须是真正支持的两张照片');
  assert.ok(search.regions[0].score > 0 && search.regions[0].score <= 1);
  assert.equal(search.examined, 1, '只有被照片支持的候选才跑物理校验');

  const added = out.parts.filter((p) => search.regions[0].addedIds.includes(p.id));
  assert.deepEqual(added.map((p) => [p.part, p.color, p.at, p.rot, p.step]),
    [['3003', 4, [0, 1, 0], 0, 2], ['3003', 4, [2, 1, 0], 0, 2]], '两半都是同层同色同片高的 2×2 砖');
  assert.equal(new Set(out.parts.map((p) => p.id)).size, out.parts.length, '新增件 id 必须唯一');
  assert.deepEqual(out.parts.filter((p) => p.id === 'p0'), before.filter((p) => p.id === 'p0'),
    '未涉及的零件逐字段不变');
  assert.deepEqual(voxels(out.parts), voxels(before), '逐格占据与颜色守恒');
  assert.deepEqual(model.parts, before, '入参模型不得被修改');
});

test('缝在别处时采纳别处的改法（位置与件号都跟着照片走）', () => {
  const model = SEAM_MODEL();
  // 缝在 x=1：照片支持的是一次 1×2 + 2×3 的拆分，而不是 2×2 + 2×2。
  const { model: out, search } = searchStructure({ model, catalog, grid: photoGrid(SEAM_DIMS, model, { seam: seamAt(0, 1, 1) }) });
  assertSearchShape(search);
  assert.equal(search.accepted, 1);
  assert.deepEqual(search.regions[0].removedIds, ['p1']);
  const added = out.parts.filter((p) => search.regions[0].addedIds.includes(p.id));
  assert.deepEqual(added.map((p) => `${p.part}@${p.at.join(',')}`).sort(), ['3002@1,1,0', '3004@0,1,0'],
    '件号必须是目录里真实存在、且正好覆盖照片缝两侧的普通砖');
});

test('缝横在 z=1 平面时采纳沿 z 的拆分（换轴、换件号）', () => {
  const model = SEAM_MODEL();
  const { model: out, search } = searchStructure({ model, catalog, grid: photoGrid(SEAM_DIMS, model, { seam: seamAt(2, 1, 1) }) });
  assertSearchShape(search);
  assert.equal(search.accepted, 1);
  assert.deepEqual(search.regions[0].removedIds, ['p1']);
  const added = out.parts.filter((p) => search.regions[0].addedIds.includes(p.id));
  assert.deepEqual(added.map((p) => `${p.part}@${p.at.join(',')}`).sort(), ['3010@0,1,0', '3010@0,1,1'],
    '沿 z 拆开用的是两颗 1×4 砖，缝正好落在 z=1');
  assert.deepEqual(voxels(out.parts), voxels(model.parts), '逐格占据与颜色守恒');
});

test('照片上没有这条缝、只有一条视线、或与缝无关时一律不改', () => {
  const model = SEAM_MODEL();
  const cases = {
    '整面平色（没有任何缝）': photoGrid(SEAM_DIMS, model, {}),
    '只有一条视线（证据不足）': photoGrid(SEAM_DIMS, model, { seam: seamAt(0, 2, 1), views: [VIEWS[0]] }),
    '缝只在底板那一层（候选的缝都不在那层）': photoGrid(SEAM_DIMS, model, { seam: seamAt(0, 2, 0, 1) }),
  };
  for (const [name, grid] of Object.entries(cases)) {
    const { model: out, search } = searchStructure({ model, catalog, grid });
    assertSearchShape(search);
    assert.equal(out, model, `${name}：未采纳时必须原样返回同一个模型对象`);
    assert.equal(search.accepted, 0, name);
    assert.deepEqual(search.regions, [], name);
    assert.ok(search.rejected.evidence >= 1, `${name}：物理可行但没证据的候选必须如实计入 evidence`);
  }
});

test('拆开会断开刚体连接时，物理验收直接否决（照片再支持也不算）', () => {
  // 单颗 2×4 砖：拆成两颗 2×2 后互不相连，必然不是单一连通体。
  const model = { parts: [part_('b1', '3001', 4, [0, 0, 0], 1)] };
  const { model: out, search } = searchStructure({ model, catalog, grid: photoGrid(SEAM_DIMS, model, { seam: seamAt(0, 2) }) });
  assertSearchShape(search);
  assert.equal(search.accepted, 0);
  assert.equal(out, model);
  assert.ok(search.rejected.unsafe >= 1, '断连的拆分必须计入 unsafe');
});

test('基线本身不可用时一件都不改', () => {
  const model = { parts: [part_('b1', '3001', 4, [0, 0, 0], 1), part_('b2', '3001', 4, [0, 0, 3], 1)] };
  const { model: out, search } = searchStructure({ model, catalog, grid: photoGrid(SEAM_DIMS, model, { seam: seamAt(0, 2) }) });
  assert.equal(out, model);
  assert.equal(search.accepted, 0);
  assert.equal(search.attempted, 0);
  assert.equal(search.rejected['baseline-unsafe'], 1);
});

test('非法入参一律 input-invalid，不做任何猜测', () => {
  for (const input of [{}, { model: { parts: [] }, catalog, grid: new VoxelGrid(SEAM_DIMS) },
    { model: SEAM_MODEL(), catalog: { parts: {} }, grid: new VoxelGrid(SEAM_DIMS) }]) {
    const { model, search } = searchStructure(input);
    assert.deepEqual(search, { attempted: 0, examined: 0, accepted: 0, rejected: { 'input-invalid': 1 }, regions: [] });
    assert.equal(model, input.model);
  }
});

// ───────────────────── 3b) 枚举公平性与「不动件不换 id」 ─────────────────────

/** 占地 / 件号 / 颜色 / 等效朝向相同 → 这个件在替换里其实没变。 */
function identicalKey(p) {
  const [sx, sz] = catalog.parts[p.part].size;
  const [w, d] = (p.rot ?? 0) % 180 ? [sz, sx] : [sx, sz];
  return `${p.part}|${w}x${d}|${p.at.join(',')}|${p.color}`;
}

test('单件候选远超预算时，后面的双件合并/移缝仍然被枚举，且不动件不会被换 id', () => {
  // 一面 2×2 砖墙：每颗砖自己就有 8 个单件拆法（35 颗 = 280 个），足以把 256 个名额全部占满。
  const dims = { xStuds: 14, zStuds: 10, yPlates: 4 };
  const parts = [part_('base', '41539', 15, [0, 0, 0], 1)];
  for (let z = 0; z < 10; z += 2) for (let x = 0; x < 14; x += 2) parts.push(part_(`b${x}-${z}`, '3003', 4, [x, 1, z], 2));
  const model = { parts };
  const grid = gridOf(dims, parts);
  const { candidates } = structureCandidates({ catalog, model, grid });
  const bySize = candidates.reduce((m, c) => ({ ...m, [c.removed.length]: (m[c.removed.length] ?? 0) + 1 }), {});

  assert.ok((bySize[1] ?? 0) > 64, `单件候选必须多到能占满预算，实际 ${bySize[1]}`);
  assert.ok((bySize[2] ?? 0) > 0, `双件候选必须仍被枚举，实际 ${JSON.stringify(bySize)}`);
  assert.ok(candidates.some((c) => c.kind === 'merge' && c.removed.length === 2), '必须能枚举出双件合并');
  assert.ok(candidates.some((c) => c.kind === 'retile'), '必须能枚举出移缝');
  assert.ok(candidates.length <= 256);

  // 任何候选都不得把某个原件原样留在覆盖里（否则采纳会无故换掉它的 id）。
  for (const cand of candidates) {
    const kept = new Set(cand.cover.map(identicalKey));
    assert.deepEqual(cand.removed.filter((p) => kept.has(identicalKey(p))).map((p) => p.id), [],
      `${cand.kind} 候选里出现了没有变化的原件：${cand.removed.map((p) => p.id)}`);
  }
  // 双件候选里被改的两件确实各自都变了。
  for (const cand of candidates.filter((c) => c.removed.length === 2)) {
    assert.equal(new Set(cand.cover.map(identicalKey)).size, cand.cover.length, '覆盖里不得有重复落位');
  }
  assert.deepEqual(structureCandidates({ catalog, model, grid: gridOf(dims, parts) }).candidates, candidates,
    '同一输入的候选池必须完全一致');
});

// ───────────────────────── 4) 预算与确定性 ─────────────────────────

test('候选与物理校验都受全局上限约束，且两次调用逐字相同', () => {
  // 一层 8×8 底板 + 16 颗 2×2 砖：候选数远超单轮物理校验预算。
  const dims = { xStuds: 8, zStuds: 8, yPlates: 4 };
  const parts = [part_('base', '41539', 15, [0, 0, 0], 1)];
  for (let z = 0; z < 8; z += 2) for (let x = 0; x < 8; x += 2) parts.push(part_(`b${x}-${z}`, '3003', 4, [x, 1, z], 2));
  const model = { parts };
  const first = searchStructure({ model, catalog, grid: gridOf(dims, parts) });
  const second = searchStructure({ model, catalog, grid: gridOf(dims, parts) });
  assertSearchShape(first.search);
  assert.deepEqual(second.search, first.search, '同一输入的搜索结果必须完全一致');
  assert.equal(first.search.attempted, 256, '候选生成必须停在全局上限 256');
  assert.equal(first.search.attempted, first.search.rejected.evidence ?? 0, '每个候选都真的打过照片分');
  assert.equal(first.search.examined, 0, '没有一条被支持时不做任何物理校验');
  assert.equal(first.search.accepted, 0, '没有照片证据时一件都不改');
});
