// Phase 17-C A —— `searchLocalSurfaces` 逐区域局部试拼的独立回归（纯函数、只读输入）。
//
// 契约（本文件只测 A 的接口，不假设一定有增益）：
//   · 同步返回 `{ model, search }`；无变化时 model 逐字保持基线。
//   · `search` 可 JSON 序列化，regions 与原始 surfaces 同序；`hits` 是基线可见表面格命中数。
//   · 只做同层、同片高、同一步、同色的真实零件互换 / 拆分 / 合并；外围零件与对外扣合不变。
//   · 输入非法 → 全部 `invalid`；基线本身不可用 → 全部 `baseline-unsafe`（hits 仍如实给出）。
//   · 既存 step-order 可作上限保留，任何新增告警一律不采纳。
//
// 最小成功可复现实例见第一个用例：`3001`（2×4 砖）→ 两颗 `3941`（2×2 圆砖），
// 上面压一块 `3020` 把两颗圆砖连成单一刚体。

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

const REASONS = new Set(['accepted', 'no-hit', 'already-matched', 'no-safe-candidate', 'unsupported',
  'budget', 'protected', 'ambiguous', 'low-confidence', 'invalid', 'baseline-unsafe']);

/** 按零件占地造同网格 VoxelGrid（手写基线没有拟合网格，用它自己的体素即可）。 */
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

/** 模型 → 「x,y,z → 颜色」表，用来核对占据与颜色格分布守恒。 */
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

/** 局部件与外围件之间真实扣合的键集合（按外围件接口 + 世界位置），外部连接必须逐字不变。 */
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
  return searchLocalSurfaces({
    model, catalog: overrides.catalog ?? catalog, observations,
    grid: overrides.grid ?? gridOf(dims, model.parts),
  });
}

/** 通用结构断言：search 的形状、原因码、计数口径。 */
function assertSearchShape(search, surfaces) {
  assert.equal(search.attempted, surfaces.length);
  assert.equal(search.regions.length, surfaces.length);
  assert.deepEqual(search.regions.map((r) => r.id), surfaces.map((s, i) => s.id ?? `Q${i + 1}`));
  assert.equal(search.accepted, search.regions.filter((r) => r.applied).length);
  assert.equal(search.examined, search.regions.reduce((n, r) => n + r.examined, 0));
  assert.ok(search.examined >= 0 && search.examined <= 64, 'examined 必须受全局上限 64 约束');
  for (const r of search.regions) {
    assert.ok(REASONS.has(r.reason), `未知原因码 ${r.reason}`);
    assert.ok(Number.isInteger(r.hits) && r.hits >= 0);
    assert.ok(Number.isInteger(r.examined) && r.examined >= 0 && r.examined <= 8);
    assert.equal(r.applied, r.reason === 'accepted');
    assert.equal(r.applied, r.removedIds.length > 0 && r.addedIds.length > 0);
    if (!r.applied) assert.deepEqual([r.removedIds, r.addedIds], [[], []]);
  }
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(search)), 'search 必须可 JSON 序列化');
}

const brick = (id, part, color, at, step, extra = {}) => ({ id, part, color, at, rot: 0, step, ...extra });

// ───────────────────────── 1) 最小成功实例：真实拆分 ─────────────────────────

test('最小成功实例：2×4 砖被拆成两颗 2×2 圆砖，未涉及的零件逐字不变', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const { model: out, search: report } = search(model, dims, surfaces);

  assertSearchShape(report, surfaces);
  assert.deepEqual(report.regions[0], { id: 'Q1', kind: 'round', applied: true, reason: 'accepted',
    examined: 1, hits: 24, removedIds: ['p1'], addedIds: ['local-1', 'local-2'] });
  assert.equal(report.accepted, 1);
  assert.equal(report.examined, 1);

  // 拆成两颗同层同高的圆砖，外围板原封不动。
  const added = out.parts.filter((p) => p.id.startsWith('local-'));
  assert.deepEqual(added.map((p) => [p.part, p.color, p.at, p.rot, p.step]), [
    ['3941', 4, [0, 0, 0], 0, 1], ['3941', 4, [2, 0, 0], 0, 1],
  ]);
  assert.deepEqual(out.parts.filter((p) => !p.id.startsWith('local-')), model.parts.filter((p) => p.id !== 'p1'));
  assert.notEqual(out, model);
  assert.equal(out.parts.length, 3);

  // 物理复核：零错误、单一连通、零结构告警。
  const audit = validate(out, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(audit.ok, true);
  assert.equal(audit.errors.length, 0);
  assert.equal(audit.stats.connectedComponents, 1);
  assert.deepEqual(audit.warnings.map((w) => w.code), ['format']);
});

test('真实合并：两块 1×2 板合成一块 1×4 光面板，下层砖的扣合与颜色格全部保留', () => {
  const dims = { xStuds: 4, zStuds: 1, yPlates: 4 };
  const model = { parts: [
    brick('p1', '3001', 4, [0, 0, 0], 1),
    brick('p2', '3023', 15, [0, 3, 0], 2),
    brick('p3', '3023', 15, [2, 3, 0], 2),
  ] };
  const surfaces = [{ id: 'Q1', kind: 'tile', region: { x: [0, 3], y: 3, z: 0 } }];
  const { model: out, search: report } = search(model, dims, surfaces);

  assertSearchShape(report, surfaces);
  assert.equal(report.regions[0].applied, true);
  assert.deepEqual(report.regions[0].removedIds, ['p2', 'p3']);
  assert.equal(report.regions[0].addedIds.length, 1);
  const merged = out.parts.find((p) => p.id === report.regions[0].addedIds[0]);
  assert.equal(merged.part, '2431');
  assert.deepEqual(merged.at, [0, 3, 0]);
  assert.equal(merged.color, 15);
  assert.equal(merged.step, 2);
  assert.equal(out.parts.length, 2);
  assert.deepEqual(out.parts.find((p) => p.id === 'p1'), model.parts[0]);
  assert.deepEqual(voxels(out.parts), voxels(model.parts));
  const audit = validate(out, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(audit.ok, true);
  assert.equal(audit.stats.connectedComponents, 1);
});

// ───────────────────────── 2) 两个不相邻提示：一成一败 ─────────────────────────

test('不相邻的两个提示一成一败：失败区域不影响已采纳区域，也不回滚', () => {
  const dims = { xStuds: 10, zStuds: 2, yPlates: 4 };
  const model = { parts: [
    brick('pL', '3001', 4, [0, 0, 0], 1),
    brick('pR', '3001', 14, [6, 0, 0], 1),
    brick('pT', '3034', 15, [1, 3, 0], 2),
  ] };
  const surfaces = [
    { id: 'QA', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } },
    { id: 'QB', kind: 'tile', region: { x: [6, 9], y: [0, 2], z: [0, 1] } }, // 砖高 3，光面板只有 1 片
  ];
  const { model: out, search: report } = search(model, dims, surfaces);

  assertSearchShape(report, surfaces);
  const [a, b] = report.regions;
  assert.equal(a.applied, true);
  assert.equal(b.applied, false);
  assert.equal(b.reason, 'no-safe-candidate');
  assert.equal(b.hits, 24, '失败区域也必须给出真实命中');
  assert.equal(b.examined, 0, '同层同高不存在光面板候选，不该有验证计数');
  assert.equal(report.accepted, 1);
  assert.deepEqual(a.removedIds, ['pL']);

  // 失败区域没有回滚成功区域，也没有被后续区域改写。
  assert.deepEqual(out.parts.filter((p) => p.id === 'pR' || p.id === 'pT'), [model.parts[1], model.parts[2]]);
  assert.equal(out.parts.filter((p) => p.id.startsWith('local-')).length, 2);
  const audit = validate(out, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(audit.ok, true);
  assert.equal(audit.stats.connectedComponents, 1);
});

test('同置信度的两条提示抢同一块板：双方都报 ambiguous，谁也不改', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [
    { id: 'Q1', kind: 'round', confidence: 0.8, region: { x: [0, 3], y: 3, z: [0, 1] } },
    { id: 'Q2', kind: 'tile', confidence: 0.8, region: { x: [0, 3], y: 3, z: [0, 1] } },
  ];
  const { model: out, search: report } = search(model, dims, surfaces);

  assertSearchShape(report, surfaces);
  assert.deepEqual(report.regions.map((r) => r.reason), ['ambiguous', 'ambiguous']);
  assert.deepEqual(report.regions.map((r) => r.hits), [8, 8]);
  assert.equal(report.accepted, 0);
  assert.equal(out, model);
});

test('置信度高者胜出并先试拼，低置信度提示不得改写已采纳的零件', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [
    { id: 'Q1', kind: 'round', confidence: 0.6, region: { x: [0, 3], y: 3, z: [0, 1] } },
    { id: 'Q2', kind: 'tile', confidence: 0.9, region: { x: [0, 3], y: 3, z: [0, 1] } },
  ];
  const { model: out, search: report } = search(model, dims, surfaces);

  assertSearchShape(report, surfaces);
  assert.equal(report.regions[1].applied, true, '高置信度提示优先');
  assert.deepEqual(report.regions[1].removedIds, ['p2']);
  assert.equal(report.regions[0].applied, false);
  assert.equal(report.regions[0].reason, 'protected', '已采纳的零件不得被后续区域改写');
  assert.ok(out.parts.every((p) => catalog.parts[p.part].kind !== 'round'), 'round 提示被让位');
  assert.deepEqual(out.parts.filter((p) => p.id === 'p1'), [model.parts[0]]);
});

// ───────────────────────── 3) 守恒：占据、颜色、对外连接 ─────────────────────────

test('采纳后体素占据与颜色格分布逐格守恒，对外真实扣合逐键不变', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [
    brick('p1', '3001', 4, [0, 0, 0], 1),
    brick('p2', '3020', 15, [0, 3, 0], 2),
    brick('p3', '3023', 14, [1, 4, 0], 3), // 靠 p2 的凸点扣在外围
  ] };
  const dimsWithTop = { ...dims, yPlates: 5 };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const { model: out, search: report } = search(model, dimsWithTop, surfaces);

  assert.equal(report.regions[0].applied, true);
  assert.deepEqual(voxels(out.parts), voxels(model.parts), '体素与颜色格分布必须守恒');
  const inside = new Set([...report.regions[0].removedIds, ...report.regions[0].addedIds]);
  assert.deepEqual(externalContacts(out.parts, inside), externalContacts(model.parts, inside),
    '对外已扣合的实际连接点必须逐键保留');
  // 外围零件（id / step / 位置 / 颜色）完全不变。
  assert.deepEqual(out.parts.filter((p) => !inside.has(p.id)), model.parts.filter((p) => !inside.has(p.id)));
});

test('提示框装不下整件时不动任何零件（超出边界不拆）', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 1], y: [0, 2], z: [0, 1] } }];
  const { model: out, search: report } = search(model, dims, surfaces);

  assertSearchShape(report, surfaces);
  assert.equal(report.regions[0].reason, 'no-safe-candidate');
  assert.equal(report.regions[0].examined, 0);
  assert.equal(out, model, '无变化必须逐字保持基线');
});

test('把砖拆成同层三片板这类凭空增缝的方案不存在：候选必须与原件同片高', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [{ id: 'Q1', kind: 'plate', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const { model: out, search: report } = search(model, dims, surfaces);

  assertSearchShape(report, surfaces);
  assert.equal(report.regions[0].applied, false);
  assert.equal(report.regions[0].examined, 0);
  assert.equal(out, model);
  assert.ok(out.parts.every((p) => catalog.parts[p.part].h === 3 || p.id === 'p2'));
});

// ───────────────────────── 4) 保护用户锁 / 挂载 / 确认件 ─────────────────────────

test('用户锁、人工确认件与挂载引用一律保守锁定', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const lockedModel = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1, { locked: true }), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const confirmed = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1, { status: 'confirmed' }), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const mounted = { parts: [
    brick('p1', '3001', 4, [0, 0, 0], 1, { snap: { on: 'p2', stud: 0, receptor: 0 } }),
    brick('p2', '3020', 15, [0, 3, 0], 2),
  ] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  for (const [label, model] of [['用户锁', lockedModel], ['确认件', confirmed], ['snap 引用', mounted]]) {
    const { model: out, search: report } = search(model, dims, surfaces);
    assertSearchShape(report, surfaces);
    assert.equal(report.regions[0].reason, 'protected', `${label} 必须被锁定`);
    assert.equal(out, model, `${label} 不得被改写`);
  }

  // 挂载父件被引用时同样锁定：p2 挂着 p3，p2 不许被拆。
  const mountParent = { parts: [
    brick('p1', '3001', 4, [0, 0, 0], 1),
    brick('p2', '3020', 15, [0, 3, 0], 2),
    brick('p3', '3023', 14, [0, 4, 0], 3, { mount: 'p2', up: '+y' }),
  ] };
  const parentSurfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: 3, z: [0, 1] } }];
  const { model: out, search: report } = search(mountParent, { ...dims, yPlates: 5 }, parentSurfaces);
  assert.equal(report.regions[0].reason, 'protected');
  assert.equal(out, mountParent);
});

test('装配出处字段（note / module / rootAt）不构成锁定，正常零件仍可试拼', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [
    brick('p1', '3001', 4, [0, 0, 0], 1, { note: 'visual-hull', module: 'vh-y0', rootAt: [0, 0, 0], status: 'inferred' }),
    brick('p2', '3020', 15, [0, 3, 0], 2, { note: 'visual-hull', module: 'vh-y3', rootAt: [0, 3, 0], status: 'inferred' }),
  ] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const { search: report } = search(model, dims, surfaces);
  assert.equal(report.regions[0].applied, true, '出处字段不该让整件被锁死');
});

// ───────────────────────── 5) 既存违序与新增违序 ─────────────────────────

test('基线带既存 step-order 时照常试拼：命中如实，候选不得新增任何违序', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  // 顶板 step 1 早于托它的砖（step 2）→ 基线自带一条 step-order。
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 2), brick('p2', '3020', 15, [0, 3, 0], 1)] };
  const baseline = validate(model, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(baseline.ok, true);
  assert.deepEqual(baseline.warnings.map((w) => w.code), ['format', 'step-order']);

  // 提示落在下层砖上：换成圆砖后既存违序原样保留（顶板未被触碰）→ 可采纳。
  const lower = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const { model: out, search: report } = search(model, dims, lower);
  assertSearchShape(report, lower);
  assert.equal(report.regions[0].hits, 24, '既存 step-order 不得让命中伪报为 0');
  assert.equal(report.regions[0].applied, true);
  const audit = validate(out, catalog, { seamAudit: true, motionAudit: true });
  assert.deepEqual(audit.warnings.map((w) => w.code), ['format', 'step-order']);
  assert.deepEqual(audit.warnings.find((w) => w.code === 'step-order').parts, ['p2']);
  assert.equal(audit.stats.connectedComponents, 1);

  // 提示落在违序件本身上：拆成两件会把同一条违序变成两条 → 必须拒绝。
  const upper = [{ id: 'Q2', kind: 'round', region: { x: [0, 3], y: 3, z: [0, 1] } }];
  const rejected = search(model, dims, upper);
  assertSearchShape(rejected.search, upper);
  assert.equal(rejected.search.regions[0].hits, 8);
  assert.equal(rejected.search.regions[0].applied, false);
  assert.equal(rejected.search.regions[0].reason, 'no-safe-candidate');
  assert.equal(rejected.model, model);
});

test('基线本身不可用（多连通 / 结构告警）时只如实报命中，一件都不改', () => {
  const dims = { xStuds: 8, zStuds: 2, yPlates: 3 };
  const split = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3001', 4, [4, 0, 0], 1)] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const { model: out, search: report } = search(split, dims, surfaces);
  assertSearchShape(report, surfaces);
  assert.equal(report.regions[0].reason, 'baseline-unsafe');
  assert.equal(report.regions[0].hits, 24, '基线不可用时命中仍须如实');
  assert.equal(report.regions[0].examined, 0);
  assert.equal(out, split);

  // 零错误但带结构审计告警的基线同样不可用。
  const overlap = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3001', 4, [1, 0, 0], 1)] };
  const bad = search(overlap, dims, surfaces);
  assert.equal(bad.search.regions[0].reason, 'baseline-unsafe');
  assert.equal(bad.model, overlap);
});

// ───────────────────────── 6) 无效输入 ─────────────────────────

test('无效输入整份退回：reason 全部 invalid，基线逐字保持', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const good = local([{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }]);
  const cases = [
    ['缺 scope', { ...good, scope: undefined }],
    ['混入 inventory', { ...good, inventory: [{ part: '3001' }] }],
    ['混入 partHints', { ...good, surfaces: [{ ...good.surfaces[0], partHints: ['3941'] }] }],
    ['空 surfaces', { ...good, surfaces: [] }],
    ['region 缺轴', { ...good, surfaces: [{ ...good.surfaces[0], region: { x: [0, 3], y: [0, 2] } }] }],
    ['未知 kind', { ...good, surfaces: [{ ...good.surfaces[0], kind: 'unknown' }] }],
    ['confidence 越界', { ...good, surfaces: [{ ...good.surfaces[0], confidence: 2 }] }],
    ['证据照片不存在', { ...good, photos: [], surfaces: [{ ...good.surfaces[0], evidence: ['ghost'] }] }],
    ['v1 清单', { format: 'brickbuild-observations', version: '1.0', scope: 'local-surfaces', surfaces: good.surfaces }],
    ['未知顶层键', { ...good, extra: 1 }],
  ];
  for (const [label, observations] of cases) {
    const { model: out, search: report } = search(model, dims, [], { observations });
    assertSearchShape(report, observations.surfaces ?? []);
    assert.equal(report.accepted, 0, label);
    assert.ok(report.regions.every((r) => r.reason === 'invalid' && r.hits === 0 && !r.applied), label);
    assert.equal(out, model, label);
  }

  // 网格或目录缺失、模型含目录外件号时同样整份退回。
  const noGrid = searchLocalSurfaces({ model, catalog, observations: good, grid: null });
  assert.equal(noGrid.search.regions[0].reason, 'invalid');
  assert.equal(noGrid.model, model);
  const noCatalog = searchLocalSurfaces({ model, catalog: { parts: {} }, observations: good, grid: gridOf(dims, model.parts) });
  assert.equal(noCatalog.search.regions[0].reason, 'invalid');
  const unknownPart = search({ ...model, parts: [...model.parts, brick('px', '99999', 4, [0, 0, 0], 1)] }, dims, [], {
    observations: good, grid: gridOf(dims, model.parts),
  });
  assert.equal(unknownPart.search.regions[0].reason, 'invalid');
});

test('未传参数或空对象时不抛错，返回空 search', () => {
  for (const input of [undefined, {}, { model: null }, { model: { parts: [] } }]) {
    const { model, search: report } = searchLocalSurfaces(input);
    assert.deepEqual(report, { attempted: 0, accepted: 0, examined: 0, regions: [] });
    assert.equal(model, input?.model);
  }
});

// ───────────────────────── 7) 证据、置信度与不支持的形态 ─────────────────────────

test('无命中、已匹配、低置信度与不支持的斜面各自给稳定原因', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const cases = [
    ['no-hit', model, { kind: 'round', region: { x: [0, 3], y: [0, 2], z: 5 } }, 0],
    ['low-confidence', model, { kind: 'round', confidence: 0.4, region: { x: [0, 3], y: [0, 2], z: [0, 1] } }, 24],
    ['unsupported', model, { kind: 'slope', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }, 24],
    ['unsupported', model, { kind: 'cslope', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }, 24],
    ['unsupported', model, { kind: 'arch', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }, 24],
    ['unsupported', model, { kind: 'step', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }, 24],
    // 已经是目标家族：不动。
    ['already-matched', model, { kind: 'box', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }, 24],
  ];
  for (const [reason, base, surface, hits] of cases) {
    const surfaces = [{ id: 'Q1', ...surface }];
    const { model: out, search: report } = search(base, dims, surfaces);
    assertSearchShape(report, surfaces);
    assert.equal(report.regions[0].reason, reason, JSON.stringify(surface));
    assert.equal(report.regions[0].hits, hits, JSON.stringify(surface));
    assert.equal(report.regions[0].examined, 0);
    assert.equal(out, base);
  }

  // 已经是圆件的区域同样算 already-matched。
  const roundTop = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3941', 14, [0, 3, 0], 2)] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 1], y: [3, 5], z: [0, 1] } }];
  const { model: out, search: report } = search(roundTop, { ...dims, yPlates: 6 }, surfaces);
  assertSearchShape(report, surfaces);
  assert.equal(report.regions[0].reason, 'already-matched');
  assert.equal(report.regions[0].hits, 12);
  assert.equal(out, roundTop);
});

test('省略 confidence 按 0.7 处理并正常试拼', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const observations = local(surfaces);
  assert.equal('confidence' in observations.surfaces[0], false);
  const { search: report } = search(model, dims, [], { observations });
  assert.equal(report.regions[0].applied, true);
});

// ───────────────────────── 8) 限额与确定性 ─────────────────────────

test('外部扣合保不住时逐个验证到区域上限，给 budget 而不是假装成功', () => {
  const dims = { xStuds: 4, zStuds: 4, yPlates: 3 };
  const model = { parts: [
    brick('p1', '3031', 4, [0, 0, 0], 1),
    brick('p2', '3031', 15, [0, 1, 0], 2),
    brick('p3', '3022', 14, [0, 2, 0], 3), // 靠 p2 的凸点扣住：换成光面板必然失扣
  ] };
  const surfaces = [{ id: 'Q1', kind: 'tile', region: { x: [0, 3], y: 1, z: [0, 3] } }];
  const { model: out, search: report } = search(model, dims, surfaces);

  assertSearchShape(report, surfaces);
  assert.equal(report.regions[0].applied, false);
  assert.equal(report.regions[0].reason, 'budget');
  assert.equal(report.regions[0].examined, 8, '单区域验证上限 8');
  assert.equal(report.examined, 8);
  assert.equal(out, model);
});

test('同样输入重复运行逐字一致，且不修改任何入参', () => {
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const snapshot = JSON.parse(JSON.stringify({ model, surfaces, catalog: { parts: catalog.parts } }));
  const first = search(model, dims, surfaces);
  const second = search(model, dims, surfaces);

  assert.deepEqual(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first)));
  assert.deepEqual(JSON.parse(JSON.stringify(model)), snapshot.model, '入参模型不得被修改');
  assert.deepEqual(JSON.parse(JSON.stringify(surfaces)), snapshot.surfaces);
  assert.deepEqual(JSON.parse(JSON.stringify(catalog.parts)), snapshot.catalog.parts);
  // 两次都从同一基线出发，结果的零件多重集也必须一致。
  assert.deepEqual(first.model.parts.map((p) => [p.part, p.color, p.at, p.rot, p.step]),
    second.model.parts.map((p) => [p.part, p.color, p.at, p.rot, p.step]));
});

test('合并目录（生产口径）下结论一致：最小实例仍被拆成两颗圆砖', async () => {
  const { mergeCatalogParts } = await import('../src/core/core.js');
  const merged = { parts: mergeCatalogParts(load('parts-ldraw').parts, load('parts').parts), colors: load('colors').colors };
  const dims = { xStuds: 4, zStuds: 2, yPlates: 4 };
  const model = { parts: [brick('p1', '3001', 4, [0, 0, 0], 1), brick('p2', '3020', 15, [0, 3, 0], 2)] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 3], y: [0, 2], z: [0, 1] } }];
  const { model: out, search: report } = search(model, dims, surfaces, { catalog: merged });
  assert.equal(report.regions[0].applied, true);
  assert.deepEqual(out.parts.filter((p) => p.id.startsWith('local-')).map((p) => p.part), ['3941', '3941']);
  const audit = validate(out, merged, { seamAudit: true, motionAudit: true });
  assert.equal(audit.ok, true);
  assert.equal(audit.stats.connectedComponents, 1);
});

test('partBoxes 多盒口径：被替换的零件按真实实体盒判碰撞，不靠整格近似', () => {
  // 3040b 斜面砖是多盒件，不能作为可替换的普通形状；它出现在提示区时整区不动。
  const dims = { xStuds: 2, zStuds: 2, yPlates: 6 };
  const model = { parts: [
    brick('p1', '3039', 4, [0, 0, 0], 1), // 2×2 斜面砖
    brick('p2', '3022', 15, [0, 3, 0], 2),
  ] };
  const surfaces = [{ id: 'Q1', kind: 'round', region: { x: [0, 1], y: [0, 2], z: [0, 1] } }];
  const { model: out, search: report } = search(model, dims, surfaces);
  assertSearchShape(report, surfaces);
  assert.equal(report.regions[0].applied, false);
  assert.equal(report.regions[0].reason, 'protected');
  assert.equal(out, model);
  // 斜面砖的实体盒确实比整格占用更保守：盒高不满 3 片。
  const boxes = partBoxes(model.parts[0], catalog.parts['3039']);
  assert.ok(boxes.length > 1 && boxes.some((b) => b.y1 - b.y0 < 3 - 1e-6));
});
