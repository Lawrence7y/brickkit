// Phase 17-D A —— `searchLocalSurfaces({ expandToParts: true })` 的独立回归（纯函数、只读输入）。
//
// 契约（本文件只测 A 的接口；B 的 `scoreBoundaryEvidence` 用真实实现，不加任何绕过开关）：
//   · 未传 `expandToParts` / 传 `false` 时逐字保持 17-C 行为：部分覆盖仍 `no-safe-candidate`、零计数、无 `expansion`。
//   · 开启后仅在「提示框只盖住普通件一部分」时生效：直接命中的原件整颗纳入，
//     XZ 每侧至多越出 1 格、总共至多补 4 格且不超过框内原件格数；不沿邻接件连锁扩张。
//   · 框内格 → 目标家族；框外补格 → 同色、同原件家族、同片高的补齐件（绝不改成目标家族）。
//   · 物理口径与 17-C 完全一致：零穿模、对外真实扣合逐键守恒、单一连通、零新增告警、预算不变。
//   · 新增接缝必须再经独立照片证据核对：没有图像 / 照片不支持 → 一件都不改，
//     原因 `insufficient-visual-evidence` 并保留 B 实测的 `expansion.visual`。
//   · `expansion` 只在确实扩出原框时出现，形状为 `{ extraCells, sourceIds, visual }`。
//
// 图像样本全部是合成的：一张正对 `-z` 外露面的正交「照片」，在真正的新接缝平面上画深色线。
// 它只用来验证 A 是否如实采纳 / 拒绝 B 的结论，不代表任何真实机位的标定。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { validate } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { connectorPairMatches, partConnectors } from '../src/core/connectors/matching.js';
import { searchLocalSurfaces } from '../src/core/convert/choices/local-search.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../catalog/${name}.json`, import.meta.url), 'utf8'));
const catalog = { parts: load('parts').parts, colors: load('colors').colors };

const PLATE = 0.4;
const REASONS = new Set(['accepted', 'no-hit', 'already-matched', 'no-safe-candidate', 'unsupported',
  'budget', 'protected', 'ambiguous', 'low-confidence', 'invalid', 'baseline-unsafe',
  'insufficient-visual-evidence']);

const brick = (id, part, color, at, step, extra = {}) => ({ id, part, color, at, rot: 0, step, ...extra });

/** 按零件占地造同网格 VoxelGrid（与 17-C 用例同口径）。 */
function gridOf(dims, parts) {
  const grid = new VoxelGrid(dims);
  for (const p of parts) {
    const def = catalog.parts[p.part];
    const [sx, sz] = def.size;
    const [w, d] = (p.rot ?? 0) % 180 ? [sz, sx] : [sx, sz];
    for (let y = p.at[1]; y < p.at[1] + def.h; y++) {
      for (let z = p.at[2]; z < p.at[2] + d; z++) for (let x = p.at[0]; x < p.at[0] + w; x++) {
        grid.set(x, y, z, 1);
        grid.setColor(x, y, z, p.color);
      }
    }
  }
  return grid;
}

/**
 * 挂一张合成正交「照片」：相机在 `-z` 一侧（`cam.dir` 指向相机），每格 40 像素。
 * `seamColumns` 是照片上应当出现接缝线的像素列（世界 x 平面 → `ox + x * S`）。
 */
function withSyntheticView(grid, { photoId = 'photo-1', seamColumns = [], w = 220, h = 160, S = 40, ox = 20, oy = 20 } = {}) {
  const mask = new Uint8Array(w * h).fill(1);
  const colorImg = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { colorImg[3 * i] = 200; colorImg[3 * i + 1] = 30; colorImg[3 * i + 2] = 30; }
  for (const u of seamColumns) {
    for (let y = 0; y < h; y++) {
      const p = y * w + u;
      colorImg[3 * p] = 10; colorImg[3 * p + 1] = 10; colorImg[3 * p + 2] = 10;
    }
  }
  const view = { photoId, w, h, mask, colorImg, cam: { dir: [0, 0, -1] }, az: 180, el: 0 };
  Object.defineProperty(grid, 'colorViews', { value: [view], enumerable: false, configurable: true, writable: true });
  Object.defineProperty(grid, 'projectVoxelToView', {
    value: (vx, vy, vz, _view, round = Math.round) => [round(ox + vx * S), round(oy + vy * S)],
    enumerable: false, configurable: true, writable: true,
  });
  return grid;
}

/** 模型 → 「x,y,z → 颜色」表，核对占据与颜色格分布守恒。 */
function voxels(parts) {
  const map = new Map();
  for (const p of parts) {
    const def = catalog.parts[p.part];
    const [sx, sz] = def.size;
    const [w, d] = (p.rot ?? 0) % 180 ? [sz, sx] : [sx, sz];
    for (let y = p.at[1]; y < p.at[1] + def.h; y++) {
      for (let z = p.at[2]; z < p.at[2] + d; z++) for (let x = p.at[0]; x < p.at[0] + w; x++) {
        const key = `${x},${y},${z}`;
        assert.equal(map.has(key), false, `体素 ${key} 被两件同时占据`);
        map.set(key, p.color);
      }
    }
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/** 局部件与外围件之间真实扣合的键集合（按外围件接口 + 世界位置）。 */
function externalContacts(parts, insideIds) {
  const keys = new Set();
  const inside = parts.filter((p) => insideIds.has(p.id));
  const outside = parts.filter((p) => !insideIds.has(p.id));
  for (const a of inside) {
    const ca = partConnectors(a, catalog.parts[a.part]);
    for (const b of outside) {
      const cb = partConnectors(b, catalog.parts[b.part]);
      for (const s of cb.studs) for (const r of ca.receptors) if (connectorPairMatches(s, r)) keys.add(`${b.id}|stud|${s.index}|${r.kind}|${r.dir}|${r.pos}`);
      for (const s of ca.studs) for (const r of cb.receptors) if (connectorPairMatches(s, r)) keys.add(`${b.id}|receptor|${r.index}|${s.kind}|${s.dir}|${s.pos}`);
    }
  }
  return [...keys].sort();
}

function local(surfaces) {
  const photos = [...new Set(surfaces.flatMap((s) => s.evidence ?? ['photo-1']))];
  return {
    format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces',
    photos: photos.map((id) => ({ id })),
    surfaces: surfaces.map((s, i) => ({
      id: s.id ?? `Q${i + 1}`, kind: s.kind,
      ...(s.confidence === undefined ? {} : { confidence: s.confidence }),
      region: s.region, evidence: s.evidence ?? ['photo-1'],
    })),
  };
}

function search(model, dims, surfaces, overrides = {}) {
  const observations = overrides.observations ?? local(surfaces);
  const grid = overrides.grid ?? gridOf(dims, model.parts);
  return searchLocalSurfaces({
    model, catalog: overrides.catalog ?? catalog, observations, grid,
    ...(overrides.expandToParts === undefined ? {} : { expandToParts: overrides.expandToParts }),
  });
}

/** 通用结构断言：search 的形状、原因码、计数口径、expansion 形状。 */
function assertSearchShape(report, surfaces) {
  assert.equal(report.attempted, surfaces.length);
  assert.equal(report.regions.length, surfaces.length);
  assert.deepEqual(report.regions.map((r) => r.id), surfaces.map((s, i) => s.id ?? `Q${i + 1}`));
  assert.equal(report.accepted, report.regions.filter((r) => r.applied).length);
  assert.equal(report.examined, report.regions.reduce((n, r) => n + r.examined, 0));
  assert.ok(report.examined >= 0 && report.examined <= 64, 'examined 必须受全局上限 64 约束');
  for (const r of report.regions) {
    assert.ok(REASONS.has(r.reason), `未知原因码 ${r.reason}`);
    assert.ok(Number.isInteger(r.hits) && r.hits >= 0);
    assert.ok(Number.isInteger(r.examined) && r.examined >= 0 && r.examined <= 8);
    assert.equal(r.applied, r.reason === 'accepted');
    assert.equal(r.applied, r.removedIds.length > 0 && r.addedIds.length > 0);
    if (!r.applied) assert.deepEqual([r.removedIds, r.addedIds], [[], []]);
    if (r.expansion !== undefined) {
      assert.deepEqual(Object.keys(r.expansion).sort(), ['extraCells', 'sourceIds', 'visual']);
      assert.ok(Number.isInteger(r.expansion.extraCells) && r.expansion.extraCells > 0 && r.expansion.extraCells <= 4);
      assert.ok(Array.isArray(r.expansion.sourceIds) && r.expansion.sourceIds.length > 0
        && r.expansion.sourceIds.every((id) => typeof id === 'string' && id));
      const { visual } = r.expansion;
      assert.ok(visual === null || (typeof visual === 'object' && typeof visual.supported === 'boolean'
        && typeof visual.reason === 'string' && Number.isInteger(visual.views) && Number.isFinite(visual.score)),
        'expansion.visual 必须是 B 的实测对象或 null');
      // 视觉结论与采纳状态必须一致：禁止忽略视觉拒绝。
      if (visual) assert.equal(r.applied, visual.supported === true);
    }
  }
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(report)), 'search 必须可 JSON 序列化');
}

// 基线灯笼式场景：一颗 1×3 砖（x=0..2），提示框只盖住 x=0..1 两格。
const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
const lantern = () => ({ parts: [brick('p1', '3622', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] });
const lanternSurfaces = [{ id: 'Q2', kind: 'round', region: { x: [0, 1], y: [0, 2], z: 0 } }];
// 新接缝落在 x=1 与 x=2 两个平面上 → 照片像素列 60 与 100（ox=20、S=40）。
const SEAM_COLUMNS = [60, 100];

// ───────────────────────── 1) 旧模式不动 ─────────────────────────

test('未开启 expandToParts 时逐字保持 17-C 行为：部分覆盖仍 no-safe-candidate、零计数、无 expansion', () => {
  const model = lantern();
  const base = search(model, dims, lanternSurfaces);
  assertSearchShape(base.search, lanternSurfaces);
  assert.deepEqual(base.search.regions[0], { id: 'Q2', kind: 'round', applied: false, reason: 'no-safe-candidate',
    examined: 0, hits: 6, removedIds: [], addedIds: [] });
  assert.equal(base.model, model);

  // 显式 false 与未传必须逐字一致。
  const off = search(model, dims, lanternSurfaces, { expandToParts: false });
  assert.deepEqual(JSON.parse(JSON.stringify(off.search)), JSON.parse(JSON.stringify(base.search)));
  assert.equal(off.model, model);

  // 非布尔值（undefined / 0 / "true"）一律不生效：扩展必须显式 === true。
  for (const expandToParts of [undefined, 0, 1, 'true', null]) {
    const odd = searchLocalSurfaces({ model, catalog, observations: local(lanternSurfaces),
      grid: gridOf(dims, model.parts), expandToParts });
    assert.equal(odd.search.regions[0].reason, 'no-safe-candidate', String(expandToParts));
    assert.equal(odd.search.regions[0].examined, 0);
    assert.equal(odd.search.regions[0].expansion, undefined);
  }
});

test('开启 expandToParts 后，完全覆盖的区域仍走旧路径：不扩、不打分、无 expansion', () => {
  const full = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const plain = search(model, full, surfaces);
  const expanded = search(model, full, surfaces, { expandToParts: true });

  assertSearchShape(expanded.search, surfaces);
  assert.deepEqual(JSON.parse(JSON.stringify(expanded.search)), JSON.parse(JSON.stringify(plain.search)));
  assert.equal(expanded.search.regions[0].applied, true);
  assert.equal(expanded.search.regions[0].expansion, undefined, '没有扩出原框就不该有 expansion');
  assert.deepEqual(expanded.model.parts.map((p) => [p.part, p.at]),
    plain.model.parts.map((p) => [p.part, p.at]));
});

// ───────────────────────── 2) 局部 1×3 只命中两格：能枚举且物理可行 ─────────────────────────

test('局部 1×3 只命中两格：能枚举出候选且物理可行，无图时如实拒绝（examined>0）', () => {
  const model = lantern();
  const { model: out, search: report } = search(model, dims, lanternSurfaces, { expandToParts: true });

  assertSearchShape(report, lanternSurfaces);
  const row = report.regions[0];
  assert.equal(row.hits, 6, '命中仍按原框计算');
  assert.ok(row.examined > 0, '必须真的枚举并验证过候选');
  // 没有任何图像 → B 必然不支持 → 不得改模型。
  assert.equal(row.reason, 'insufficient-visual-evidence');
  assert.equal(row.applied, false);
  assert.equal(out, model, '无证据时原模型逐字不变');
  assert.equal(row.expansion.extraCells, 1, '补格按 XZ 占地格数计，不是体素片数');
  assert.deepEqual(row.expansion.sourceIds, ['p1'], '只记直接命中的原件');
  assert.equal(row.expansion.visual.supported, false);
  assert.equal(report.examined, row.examined);
});

test('独立复核：期望的扩展候选（两颗 1×1 圆砖 + 一颗 1×1 砖补齐件）本身物理可行', () => {
  const expected = { parts: [
    brick('n1', '3062b', 4, [0, 0, 0], 1),
    brick('n2', '3062b', 4, [1, 0, 0], 1),
    brick('n3', '3005', 4, [2, 0, 0], 1),
    brick('p2', '3020', 15, [0, 3, 0], 2),
  ] };
  const audit = validate(expected, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(audit.ok, true);
  assert.equal(audit.errors.length, 0);
  assert.equal(audit.stats.connectedComponents, 1);
  assert.deepEqual(audit.warnings.map((w) => w.code), ['format']);
  // 框外补齐件必须与原件同色、同家族、同片高；框内才换成目标家族。
  assert.equal(catalog.parts['3005'].kind, 'brick');
  assert.equal(catalog.parts['3005'].h, catalog.parts['3622'].h);
  assert.equal(catalog.parts['3062b'].kind, 'round');
});

// ───────────────────────── 3) 人工图像样本：支持即采纳 ─────────────────────────

test('照片在新接缝平面上确有接缝：采纳扩展候选，visual 如实写入，占据 / 颜色 / 对外扣合守恒', () => {
  const model = lantern();
  const grid = withSyntheticView(gridOf(dims, model.parts), { seamColumns: SEAM_COLUMNS });
  const { model: out, search: report } = search(model, dims, lanternSurfaces, { grid, expandToParts: true });

  assertSearchShape(report, lanternSurfaces);
  const row = report.regions[0];
  assert.equal(row.applied, true);
  assert.equal(row.reason, 'accepted');
  assert.deepEqual(row.removedIds, ['p1']);
  assert.equal(row.addedIds.length, 3);
  assert.equal(row.expansion.extraCells, 1);
  assert.deepEqual(row.expansion.sourceIds, ['p1']);
  assert.equal(row.expansion.visual.supported, true);
  assert.ok(row.expansion.visual.score > 0 && Number.isFinite(row.expansion.visual.score));
  assert.equal(report.accepted, 1);

  const added = out.parts.filter((p) => p.id.startsWith('local-'));
  assert.deepEqual(added.map((p) => [p.part, p.color, p.at, p.rot, p.step]), [
    ['3062b', 4, [0, 0, 0], 0, 1], ['3062b', 4, [1, 0, 0], 0, 1], ['3005', 4, [2, 0, 0], 0, 1],
  ], '框内换成 round，框外补格保留原件家族 brick');
  assert.deepEqual(out.parts.filter((p) => !p.id.startsWith('local-')), model.parts.filter((p) => p.id !== 'p1'));
  assert.deepEqual(voxels(out.parts), voxels(model.parts), '体素与颜色格分布逐格守恒');

  const inside = new Set([...row.removedIds, ...row.addedIds]);
  assert.deepEqual(externalContacts(out.parts, inside), externalContacts(model.parts, inside),
    '对外真实扣合必须逐键保留');
  const audit = validate(out, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(audit.ok, true);
  assert.equal(audit.errors.length, 0);
  assert.equal(audit.stats.connectedComponents, 1);
  assert.deepEqual(audit.warnings.map((w) => w.code), ['format']);
});

test('照片上新接缝位置是平区：拒绝采纳，保留 B 的实测 visual，原模型不动', () => {
  const model = lantern();
  const grid = withSyntheticView(gridOf(dims, model.parts), { seamColumns: [] });
  const { model: out, search: report } = search(model, dims, lanternSurfaces, { grid, expandToParts: true });

  assertSearchShape(report, lanternSurfaces);
  const row = report.regions[0];
  assert.equal(row.applied, false);
  assert.equal(row.reason, 'insufficient-visual-evidence');
  assert.ok(row.examined > 0, '物理可行候选已实际尝试并计分');
  assert.equal(row.expansion.visual.supported, false);
  assert.ok(row.expansion.visual.reason.length > 0);
  assert.equal(out, model, '视觉拒绝绝不能被忽略');
});

test('证据照片与网格视角对不上（evidence 不含该视角）同样拒绝', () => {
  const model = lantern();
  const grid = withSyntheticView(gridOf(dims, model.parts), { photoId: 'photo-9', seamColumns: SEAM_COLUMNS });
  const surfaces = [{ id: 'Q2', kind: 'round', region: { x: [0, 1], y: [0, 2], z: 0 }, evidence: ['photo-1'] }];
  const { model: out, search: report } = search(model, dims, surfaces, { grid, expandToParts: true });

  assertSearchShape(report, surfaces);
  assert.equal(report.regions[0].reason, 'insufficient-visual-evidence');
  assert.equal(report.regions[0].expansion.visual.supported, false);
  assert.equal(out, model);
});

// ───────────────────────── 4) 超过上限：不动原模型 ─────────────────────────

test('扩展硬上限：越出超过 1 格 / 补格超过 4 / 补格多于框内原件格数时一件都不动', () => {
  const cases = [
    // 1×4 砖只被盖住 x=0..1：右侧越出 2 格 → 超每侧上限。
    ['每侧至多 1 格', { xStuds: 4, zStuds: 2, yPlates: 4 },
      { parts: [brick('p1', '3010', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] },
      [{ id: 'Q1', kind: 'round', region: { x: [0, 1], y: [0, 2], z: 0 } }]],
    // 2×2 砖只被盖住 1 格：补 3 格 > 框内原件 1 格。
    ['补格不多于框内原件格数', { xStuds: 4, zStuds: 2, yPlates: 4 },
      { parts: [brick('p1', '3003', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] },
      [{ id: 'Q1', kind: 'round', region: { x: 0, y: [0, 2], z: 0 } }]],
    // 4×4 板只被盖住中心 2×2：补 12 格 > 4。
    ['补格总数至多 4', { xStuds: 4, zStuds: 4, yPlates: 5 },
      { parts: [brick('p1', '3031', 4, [0, 0, 0], 1), brick('p2', '3001', 14, [0, 1, 0], 2)] },
      [{ id: 'Q1', kind: 'tile', region: { x: [1, 2], y: 0, z: [1, 2] } }]],
  ];
  for (const [label, dimsOfCase, model, surfaces] of cases) {
    const { model: out, search: report } = search(model, dimsOfCase, surfaces, { expandToParts: true });
    assertSearchShape(report, surfaces);
    const row = report.regions[0];
    assert.ok(row.hits > 0, `${label}：提示必须真的命中`);
    assert.equal(row.reason, 'no-safe-candidate', label);
    assert.equal(row.examined, 0, `${label}：超限时不该验证任何组合`);
    assert.equal(row.expansion, undefined, `${label}：没有实际扩出原框就不写 expansion`);
    assert.equal(out, model, `${label}：原模型逐字不变`);
  }
});

test('不沿邻接件连锁扩张：只补直接命中的那颗件，邻件一律不动', () => {
  const model = { parts: [
    brick('p1', '3622', 4, [0, 0, 0], 1), // 直接命中，x=0..2
    brick('p2', '3004', 14, [3, 0, 0], 1), // 紧邻但未被提示框命中
    brick('p3', '3020', 15, [0, 3, 0], 2),
  ] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 1], y: [0, 2], z: 0 } }];
  const grid = withSyntheticView(gridOf(dims, model.parts), { seamColumns: SEAM_COLUMNS });
  const { model: out, search: report } = search(model, dims, surfaces, { grid, expandToParts: true });

  assertSearchShape(report, surfaces);
  assert.deepEqual(report.regions[0].expansion.sourceIds, ['p1']);
  assert.deepEqual(report.regions[0].removedIds, ['p1'], '邻接件不得被连带拆开');
  assert.deepEqual(out.parts.find((p) => p.id === 'p2'), model.parts[1]);
  assert.deepEqual(out.parts.find((p) => p.id === 'p3'), model.parts[2]);
});

// ───────────────────────── 5) 置信度 / 用户锁 / 外围真实扣点 ─────────────────────────

test('低置信度、用户锁与人工确认件在扩展模式下同样被挡住', () => {
  const surfaces = lanternSurfaces;
  const low = search(lantern(), dims, [{ ...lanternSurfaces[0], confidence: 0.4 }], { expandToParts: true });
  assertSearchShape(low.search, surfaces);
  assert.equal(low.search.regions[0].reason, 'low-confidence');
  assert.equal(low.search.regions[0].expansion, undefined);

  const lockedModel = { parts: [
    brick('p1', '3622', 4, [0, 0, 0], 1, { locked: true }), brick('p2', '3020', 15, [0, 3, 0], 2),
  ] };
  const confirmed = { parts: [
    brick('p1', '3622', 4, [0, 0, 0], 1, { status: 'confirmed' }), brick('p2', '3020', 15, [0, 3, 0], 2),
  ] };
  for (const [label, model] of [['用户锁', lockedModel], ['确认件', confirmed]]) {
    const { model: out, search: report } = search(model, dims, surfaces, { expandToParts: true });
    assertSearchShape(report, surfaces);
    assert.equal(report.regions[0].reason, 'protected', label);
    assert.equal(report.regions[0].expansion, undefined, label);
    assert.equal(out, model, label);
  }
});

test('外围真实扣点保不住时不得采纳：光面板化会吃掉上方零件的扣合', () => {
  const plateDims = { xStuds: 4, zStuds: 1, yPlates: 5 };
  const model = { parts: [
    brick('p1', '3010', 4, [0, 0, 0], 1), // 1×4 砖托底
    brick('p2', '3623', 15, [0, 3, 0], 2), // 1×3 板：只被盖住 x=0..1
    brick('p3', '3023', 14, [0, 4, 0], 3), // 压在 x=0..1 的凸点上
  ] };
  const surfaces = [{ id: 'Q1', kind: 'tile', region: { x: [0, 1], y: 3, z: 0 } }];
  const { model: out, search: report } = search(model, plateDims, surfaces, { expandToParts: true });

  assertSearchShape(report, surfaces);
  const row = report.regions[0];
  assert.ok(row.hits > 0);
  assert.ok(row.examined > 0, '候选必须真的被验证过');
  assert.equal(row.reason, 'no-safe-candidate', '外围扣合丢失 → 没有物理可行候选');
  assert.equal(row.applied, false);
  assert.equal(row.expansion.visual, null, '没有物理可行候选时不调用照片打分');
  assert.equal(out, model);
});

test('同置信度的两条提示抢同一颗件的扩展：双方都 ambiguous，谁也不改', () => {
  const model = lantern();
  const surfaces = [
    { id: 'QA', kind: 'round', confidence: 0.8, region: { x: [0, 1], y: [0, 2], z: 0 } },
    { id: 'QB', kind: 'tile', confidence: 0.8, region: { x: [0, 1], y: [0, 2], z: 0 } },
  ];
  const { model: out, search: report } = search(model, dims, surfaces, { expandToParts: true });
  assertSearchShape(report, surfaces);
  assert.deepEqual(report.regions.map((r) => r.reason), ['ambiguous', 'ambiguous']);
  assert.equal(report.accepted, 0);
  assert.equal(out, model);
});

// ───────────────────────── 6) 确定性与只读输入 ─────────────────────────

test('同样输入重复运行逐字一致，且不修改任何入参（含网格与清单）', () => {
  const model = lantern();
  const observations = local(lanternSurfaces);
  const grid = withSyntheticView(gridOf(dims, model.parts), { seamColumns: SEAM_COLUMNS });
  const snapshot = JSON.parse(JSON.stringify({
    model, observations, catalog: { parts: catalog.parts },
    data: [...grid.data], colors: [...grid.colors], mask: [...grid.colorViews[0].mask], img: [...grid.colorViews[0].colorImg],
  }));

  const run = () => searchLocalSurfaces({ model, catalog, observations, grid, expandToParts: true });
  const first = run(), second = run();

  assert.deepEqual(JSON.parse(JSON.stringify(second.search)), JSON.parse(JSON.stringify(first.search)));
  assert.deepEqual(first.model.parts.map((p) => [p.part, p.color, p.at, p.rot, p.step]),
    second.model.parts.map((p) => [p.part, p.color, p.at, p.rot, p.step]));
  assert.deepEqual(JSON.parse(JSON.stringify(model)), snapshot.model, '入参模型不得被修改');
  assert.deepEqual(JSON.parse(JSON.stringify(observations)), snapshot.observations);
  assert.deepEqual(JSON.parse(JSON.stringify(catalog.parts)), snapshot.catalog.parts);
  assert.deepEqual([...grid.data], snapshot.data, '网格占据不得被修改');
  assert.deepEqual([...grid.colors], snapshot.colors);
  assert.deepEqual([...grid.colorViews[0].mask], snapshot.mask);
  assert.deepEqual([...grid.colorViews[0].colorImg], snapshot.img);
});

test('扩展路径的 examined 口径：实际尝试（含照片评分）必须计数，且不超过预算', () => {
  const model = lantern();
  const grid = withSyntheticView(gridOf(dims, model.parts), { seamColumns: [] });
  const { search: report } = search(model, dims, lanternSurfaces, { grid, expandToParts: true });
  const row = report.regions[0];
  // 物理可行 → 进入照片打分 → 必须计入 examined（而不是只在采纳时计）。
  assert.ok(row.examined >= 1);
  assert.equal(report.examined, row.examined);
  assert.ok(report.examined <= 64 && row.examined <= 8);
  // 多盒件（斜面砖）仍是不可替换的普通形状，扩展不得绕过这条规则。
  const slopeDims = { xStuds: 2, zStuds: 2, yPlates: 6 };
  const slope = { parts: [brick('p1', '3039', 4, [0, 0, 0], 1), brick('p2', '3022', 15, [0, 3, 0], 2)] };
  const slopeSurfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 1], y: [0, 2], z: 0 } }];
  const blocked = search(slope, slopeDims, slopeSurfaces, { expandToParts: true });
  assertSearchShape(blocked.search, slopeSurfaces);
  assert.equal(blocked.search.regions[0].reason, 'protected');
  assert.equal(blocked.search.regions[0].expansion, undefined);
  assert.equal(blocked.model, slope);
  assert.ok(partBoxes(slope.parts[0], catalog.parts['3039']).length > 1);
});
