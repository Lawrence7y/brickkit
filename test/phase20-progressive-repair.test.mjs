// Phase 20-D：多步增量局部修复与物理复验（纯合成控制，零真值 / 零参考 / 零照片文件）。
//
// 全部提案与「照片视角」都由本文件注入：
//   · 提案源是两个普通函数，按模型状态返回指定的增删件；
//   · 打分器只返回**photoId 字符串**（与 20-B `tools/repair-evidence.mjs` 的真实接口一致），
//     不返回任何像素结论；
//   · `grid.colorViews` 用仓里 `wall_<方位角>` 的 photoId 命名，`cam.dir` 取
//     `visual-hull.js` 的同一条公式 `[sin(az)cos(el), sin(el), cos(az)cos(el)]`（el=0），
//     但仍是本夹具**声明**的机位，不是实拍标定。
// 因此这里验证的是编排与门槛：「物理复验有没有被跳过、证据够不够、预算有没有超、输入有没有被改、
// 会不会在已采纳状态之间来回振荡」，不是准确率，也不构成任何照片证据质量的声明。
import test from 'node:test';
import assert from 'node:assert/strict';

import { validate } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { buildMultilayerIndex } from '../tools/multilayer-catalog.mjs';
import { compareLocalParts } from '../tools/local-part-truth.mjs';
import { runProgressiveRepair } from '../tools/progressive-repair.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

const AUDIT = { seamAudit: true, motionAudit: true };
const DIMS = { xStuds: 6, yPlates: 12, zStuds: 3 };

// 平视机位的视线方向（与 visual-hull 的 az/el 公式同源，el=0）：
//   az=0 → [0,0,1]，az=90 → [1,0,0]，az=180 → [0,0,-1]，az=10 → [0.1736,0,0.9848]。
const AZ_DIR = (az) => {
  const a = (az * Math.PI) / 180;
  return [Math.sin(a), 0, Math.cos(a)];
};
/** 真实命名的视角集：`wall_10` 是 `wall_1` 的扩展名，用来钉死「子串不得计票」。 */
const VIEWS = [0, 10, 90, 180].map((az) => [`wall_${az}`, AZ_DIR(az)]);
const INDEX = buildMultilayerIndex(CATALOG);

/** 两条真实非共线机位（|cos| = 0 < 0.9）。 */
const TWO_VIEWS = ['wall_0', 'wall_90'];
/** 正背共线（|cos| = 1）。 */
const COLLINEAR_VIEWS = ['wall_0', 'wall_180'];
const SINGLE_VIEW = ['wall_0'];

const P = (id, part, color, at, rot = 0, step = 1) => ({
  id, part, color, at: [...at], rot, step, status: 'inferred',
});
/** 一堵 1×4 砖 + 压缝 1×2 砖的最小基线：单连通、零错误、无结构审计码。 */
const baselineModel = () => ({
  format: 'brickbuild',
  parts: [P('A', '3010', 4, [0, 0, 0]), P('B', '3004', 4, [1, 3, 0])],
});

function makeGrid(model, dims = DIMS, views = VIEWS) {
  const grid = new VoxelGrid(dims);
  for (const part of model.parts) {
    for (const b of partBoxes(part, CATALOG.parts[part.part])) {
      for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y += 1) {
        for (let z = Math.floor(b.z0); z < Math.ceil(b.z1); z += 1) {
          for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x += 1) grid.set(x, y, z, 1);
        }
      }
    }
  }
  Object.defineProperty(grid, 'colorViews', {
    value: views.map(([photoId, dir]) => ({ photoId, cam: { dir } })),
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

/** 合成打分器：一律声称 supported，`evidence` 由调用方给定（真实接口下就是 photoId 数组）。 */
const scorerWith = (evidence, score = 0.8) => () => ({ supported: true, score, reason: 'synthetic-pixels', evidence });

const add = (part, at, color = 4, step = 2) => ({
  kind: 'add', removedIds: [], addedParts: [{ part, color, at: [...at], rot: 0, step, status: 'inferred' }],
});
const emptyProposals = () => [];
const noScoring = () => ({ supported: false, score: 0, reason: 'not-scored' });

function run(overrides = {}) {
  const { views = VIEWS, ...rest } = overrides;
  const model = rest.model ?? baselineModel();
  return runProgressiveRepair({
    model,
    catalog: CATALOG,
    grid: makeGrid(model, DIMS, views),
    index: INDEX,
    proposeShapeRepairs: emptyProposals,
    proposeVariantRepairs: emptyProposals,
    scoreShapeRepair: noScoring,
    ...rest,
  });
}

/** 真值模型实体包围盒（格/片）：`compareLocalParts` 要求 dims 与 truth 完全相符。 */
function bboxDims(model) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const part of model.parts) {
    for (const b of partBoxes(part, CATALOG.parts[part.part])) {
      lo[0] = Math.min(lo[0], b.x0); hi[0] = Math.max(hi[0], b.x1);
      lo[1] = Math.min(lo[1], b.y0); hi[1] = Math.max(hi[1], b.y1);
      lo[2] = Math.min(lo[2], b.z0); hi[2] = Math.max(hi[2], b.z1);
    }
  }
  return { xStuds: hi[0] - lo[0], yPlates: hi[1] - lo[1], zStuds: hi[2] - lo[2] };
}

/** 基线 → 候选的真实差集必须与声明的 removedIds / addedIds 完全一致。 */
function assertDelta(before, candidate) {
  const after = new Map(candidate.model.parts.map((p) => [p.id, p]));
  const beforeIds = new Set(before.parts.map((p) => p.id));
  const expectedRemoved = [...beforeIds].filter((id) => !after.has(id)).sort();
  const expectedAdded = [...after.keys()].filter((id) => !beforeIds.has(id)).sort();
  assert.deepEqual([...candidate.removedIds].sort(), expectedRemoved, `${candidate.id} 的 removedIds 与实际差集不符`);
  assert.deepEqual([...candidate.addedIds].sort(), expectedAdded, `${candidate.id} 的 addedIds 与实际差集不符`);
  for (const [id, p] of after) {
    if (beforeIds.has(id)) assert.deepEqual(p, before.parts.find((q) => q.id === id), '未声明变更的零件被改写');
  }
  assert.equal(new Set(candidate.model.parts.map((p) => p.id)).size, candidate.model.parts.length, '候选内 id 撞号');
}

test('20-D 真实两步：每轮在新基线上重生成候选，采纳后保留已验证模型', () => {
  const shape = ({ model }) => {
    if (model.parts.length === 2) return [add('3004', [1, 6, 0])];   // 第一步：压在 B 上再加一颗 1×2
    if (model.parts.length === 3) return [add('3005', [0, 3, 0])];   // 第二步：在 A 顶面、B 左侧补一颗 1×1
    return [];
  };
  const out = run({ proposeShapeRepairs: shape, scoreShapeRepair: scorerWith(TWO_VIEWS) });

  assert.equal(out.rounds.length, 3, '两步被采纳后第三轮拿到空提案，如实记录并停止');
  assert.deepEqual(out.rounds.map((r) => r.selectedId !== null), [true, true, false]);
  assert.equal(out.rounds[1].baseline, out.rounds[0].selected, '第二轮基线必须是第一轮采纳结果');
  assert.notEqual(out.rounds[1].baseline, out.baseline, '第二轮基线不得等于原始输入');
  assert.equal(out.selected, out.rounds[1].selected);
  assert.equal(out.selected.parts.length, 4);
  assert.equal(out.stats.accepted, 2);

  for (const round of out.rounds) {
    for (const candidate of round.candidates) assertDelta(round.baseline, candidate);
  }
  const final = validate(out.selected, CATALOG, AUDIT);
  assert.equal(final.ok, true);
  assert.equal(final.stats.connectedComponents, 1);
  assert.deepEqual(final.warnings.map((w) => w.code), []);
  // 第三轮提案为空 → 没有更多可采纳处，如实记录 null 并保留当前已验证模型。
  assert.equal(out.stats.stepsRun, 3);
  assert.equal(out.rounds[2].selectedId, null);
  assert.equal(out.rounds[2].candidates.length, 0);
  assert.equal(out.rounds[2].selected, out.selected, '无采纳轮次必须原样保留当前已验证结果');
});

test('20-D 结论可直接喂 compareLocalParts（每轮基线 → 候选）', () => {
  const shape = () => [add('3004', [1, 6, 0])];
  const out = run({ proposeShapeRepairs: shape, scoreShapeRepair: scorerWith(TWO_VIEWS) });
  const round = out.rounds[0];
  const accepted = round.candidates.filter((c) => c.physical.valid);
  assert.ok(accepted.length >= 1);
  const truth = round.selected;
  const cmp = compareLocalParts({
    replay: { baseline: round.baseline, candidates: accepted },
    truth,
    catalog: CATALOG,
    dims: bboxDims(truth),
  });
  assert.equal(cmp.rows.length, accepted.length);
  const row = cmp.rows[0];
  assert.deepEqual(row.added.map((m) => m.id).sort(), accepted[0].addedIds.slice().sort());
  assert.ok(row.addedMatches >= 1, '采纳候选的新件必须能在 truth 里对上');
});

test('20-D 采纳一处后无解：保留上一轮已验证结果并停止', () => {
  const shape = ({ model }) => (model.parts.length === 2
    ? [add('3004', [1, 6, 0])]
    : [
      add('3004', [9, 9, 9]),                    // 越界
      add('3004', [0, 0, 0]),                    // 与 A 穿模
      { kind: 'remove', removedIds: [] },        // 两侧全空 → 结构上就不是提案
    ]);
  const out = run({ proposeShapeRepairs: shape, scoreShapeRepair: scorerWith(TWO_VIEWS) });

  assert.equal(out.rounds.length, 2);
  assert.equal(out.rounds[0].selectedId !== null, true);
  assert.equal(out.rounds[1].selectedId, null);
  assert.equal(out.rounds[1].selected, out.rounds[0].selected, '无解时保留上一轮已验证模型');
  assert.equal(out.selected, out.rounds[0].selected);
  assert.equal(out.stats.accepted, 1);
  assert.ok(out.stats.disclosure.some((line) => line.includes('停止并保留上一轮已验证模型')));
  const final = validate(out.selected, CATALOG, AUDIT);
  assert.equal(final.ok, true);
});

test('20-D 物理不合格候选保留原因，且不给它打照片分', () => {
  const out = run({
    proposeVariantRepairs: () => [
      add('3004', [9, 9, 9]),                    // 越界
      add('3004', [0, 0, 0]),                    // 穿模
      add('3004', [1, 9, 0]),                    // 悬空（没有任何真实扣合）
      { kind: 'remove', removedIds: ['A'] },     // 抽掉 A → B 悬空
    ],
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  assert.equal(out.rounds.length, 1);
  assert.equal(out.rounds[0].selectedId, null);
  assert.equal(out.selected, out.baseline, '没有任何候选被采纳，返回原模型');
  const rows = out.rounds[0].candidates;
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((c) => c.physical.valid), [false, false, false, false]);
  const reasons = rows.map((c) => c.physical.reasons.join(','));
  assert.ok(reasons[0].includes('grid-out-of-bounds'));
  assert.ok(reasons[1].includes('overlap'));
  assert.ok(reasons[2].includes('not-interlocked'));
  assert.ok(reasons[3].includes('new-warning'), `抽掉 A 后 B 失去支撑，必须报出告警归因，实得 ${reasons[3]}`);
  for (const row of rows) {
    assert.equal(row.evidence.supported, false);
    assert.equal(row.evidence.reason, 'physics-invalid-not-scored');
  }
  assert.equal(out.stats.valid, 0);
  assert.equal(out.stats.invalid, 4);
});

test('20-D 锁定件与用户锁一律只作障碍，不改保留件内容', () => {
  const model = baselineModel();
  model.parts[0] = { ...model.parts[0], locked: true };                    // 未知实例字段 = 用户锁
  model.parts[1] = { ...model.parts[1], module: 'left' };                  // 模块成员
  model.modules = [{ id: 'left', parts: ['B'] }];                           // 目录里声明了这个模块
  const snapshot = JSON.parse(JSON.stringify(model));
  const out = run({
    model,
    proposeShapeRepairs: () => [
      { kind: 'remove', removedIds: ['A'] },
      { kind: 'trim', removedIds: ['B'], addedParts: [{ part: '3005', color: 4, at: [1, 3, 0], rot: 0, step: 1, status: 'inferred' }] },
    ],
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  const rows = out.rounds[0].candidates;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((c) => c.physical.reasons.includes('protected')), JSON.stringify(rows.map((c) => c.physical.reasons)));
  assert.equal(out.stats.accepted, 0);
  assert.equal(out.selected, out.baseline);
  assert.equal(out.stats.stepsRun, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(model)), snapshot, '锁定件内容不得被改动');
});

test('20-D 证据门槛（合法外形改动）：单视角 / 共线拒，两条真实非共线 photoId 通过', () => {
  // 单视角：只给 wall_0 → 不足两条。
  const single = run({ proposeShapeRepairs: () => [add('3004', [1, 6, 0])], scoreShapeRepair: scorerWith(SINGLE_VIEW) });
  const singleRow = single.rounds[0].candidates[0];
  assert.equal(singleRow.physical.valid, true, '物理本身合法，卡在证据');
  assert.equal(singleRow.evidence.supported, false);
  assert.ok(singleRow.evidence.reason.includes('insufficient-independent-views'), singleRow.evidence.reason);
  assert.equal(single.rounds[0].selectedId, null);

  // 正背共线：wall_0 + wall_180（|cos| = 1）→ 拒。
  const collinear = run({ proposeShapeRepairs: () => [add('3004', [1, 6, 0])], scoreShapeRepair: scorerWith(COLLINEAR_VIEWS) });
  const collinearRow = collinear.rounds[0].candidates[0];
  assert.equal(collinearRow.physical.valid, true);
  assert.equal(collinearRow.evidence.supported, false);
  assert.ok(collinearRow.evidence.reason.includes('collinear-views'), collinearRow.evidence.reason);
  assert.equal(collinear.rounds[0].selectedId, null);

  // 两条真实非共线 photoId → 采纳，且理由里点名了这两条机位。
  const passed = run({ proposeShapeRepairs: () => [add('3004', [1, 6, 0])], scoreShapeRepair: scorerWith(TWO_VIEWS) });
  const passedRow = passed.rounds[0].candidates[0];
  assert.equal(passedRow.evidence.supported, true);
  assert.ok(passedRow.evidence.reason.includes('wall_0') && passedRow.evidence.reason.includes('wall_90'), passedRow.evidence.reason);
  assert.equal(passed.rounds[0].selectedId, passedRow.id);
  assert.deepEqual(passedRow.evidence.evidence, TWO_VIEWS, '打分器给的证据原样保留');
});

test('20-D 证据只认精确 photoId：伪造方向、内嵌文本、子串、重复 id 都不计票', () => {
  const proposals = () => [add('3004', [1, 6, 0])];
  // 下面每一组都逐条核对过「旧解析器会放行、新解析器必须拒」——
  // 旧实现按子串认 photoId 并允许内嵌 dir 覆盖视角，六组里有五组会被误采纳。
  const cases = [
    // 纯自造方向：旧实现把它当成两条非共线视线（dir:0,0,1 + dir:1,0,0）直接采纳。
    [['dir=0,0,1', 'dir=1,0,0'], 'insufficient-independent-views', VIEWS],
    // 伪造方向冒充真实机位：旧实现用 `dir=1,0,0` 覆盖 wall_0 的真实 cam.dir，与 wall_180 组成假非共线对被采纳。
    [['wall_0 dir=1,0,0', 'wall_180'], 'insufficient-independent-views', VIEWS],
    // `photoId=` 前缀写法：旧实现靠子串认出 wall_0 / wall_90 并采纳。
    [['photoId=wall_0', 'photoId=wall_90'], 'insufficient-independent-views', VIEWS],
    // 尾随 / 前导空格：旧实现 trim 不了也照样子串命中，直接采纳。
    [['wall_0 ', ' wall_90'], 'insufficient-independent-views', VIEWS],
    // 子串陷阱：只登记 wall_1 与 wall_90 时，未登记的 `wall_10` 会被旧实现认成 wall_1 的第二条视线。
    [['wall_10', 'wall_90'], 'insufficient-independent-views', [['wall_1', AZ_DIR(1)], ['wall_90', AZ_DIR(90)]]],
    // 未登记 id 一律不计票。
    [['wall_1', 'wall_90'], 'insufficient-independent-views', VIEWS],
    // 重复 photoId 不得重复计票：同一个 wall_0 写三遍仍是单视角。
    [['wall_0', 'wall_0', 'wall_0'], 'insufficient-independent-views', VIEWS],
  ];
  for (const [evidence, expected, views] of cases) {
    const out = run({ views, proposeShapeRepairs: proposals, scoreShapeRepair: scorerWith(evidence) });
    const row = out.rounds[0].candidates[0];
    assert.equal(row.physical.valid, true);
    assert.equal(row.evidence.supported, false, `${JSON.stringify(evidence)} 不该被采纳`);
    assert.ok(row.evidence.reason.includes(expected), `${JSON.stringify(evidence)} 应判 ${expected}，实得 ${row.evidence.reason}`);
    assert.equal(out.rounds[0].selectedId, null);
    assert.equal(out.selected, out.baseline);
  }
  // 同一 photoId 重复 + 一条真实不同的非共线机位 → 仍可采纳（重复不放大票数，但不影响既有两票）。
  const ok = run({ proposeShapeRepairs: proposals, scoreShapeRepair: scorerWith(['wall_0', 'wall_0', 'wall_90']) });
  assert.equal(ok.rounds[0].selectedId !== null, true);
});

test('20-D 同包络替身（variant / round）恒不自动采纳，但保留在候选池', () => {
  const variant = (kind) => () => [{
    kind,
    removedIds: ['B'],
    addedParts: [{ part: '3065', color: 4, at: [1, 3, 0], rot: 0, step: 1, status: 'inferred' }],
  }];
  for (const kind of ['variant', 'round']) {
    const out = run({ proposeVariantRepairs: variant(kind), scoreShapeRepair: scorerWith(TWO_VIEWS) });
    const rows = out.rounds[0].candidates;
    assert.equal(rows.length, 1, `${kind} 必须留在候选池里`);
    assert.equal(rows[0].physical.valid, true, '替身本身物理合法');
    assert.equal(rows[0].evidence.supported, false, '即使打分器称 supported、证据也是两条真实非共线机位，也不得自动采纳');
    assert.ok(rows[0].evidence.reason.includes('indistinguishable-kind'), rows[0].evidence.reason);
    assert.ok(rows[0].evidence.reason.includes('不自动采纳'), '必须明确给出不可辨识原因');
    assert.equal(out.rounds[0].selectedId, null);
    assert.equal(out.selected, out.baseline);
    assert.ok(out.stats.rejected['evidence:indistinguishable-kind'] >= 1);
  }
});

test('20-D 删除后原地加回不算修复：几何回退被拦住，不成循环', () => {
  const model = {
    format: 'brickbuild',
    parts: [P('A', '3010', 4, [0, 0, 0]), P('B', '3004', 4, [1, 3, 0]), P('C', '3005', 4, [1, 6, 0])],
  };
  const shape = ({ model: m }) => {
    // 第一轮：删掉顶上的 C；第二轮：把 C 原样加回去（几何回到基线）。
    if (m.parts.length === 3) return [{ kind: 'remove', removedIds: ['C'] }];
    return [add('3005', [1, 6, 0], 4, 3)];
  };
  const out = run({ model, proposeShapeRepairs: shape, scoreShapeRepair: scorerWith(TWO_VIEWS) });

  assert.equal(out.rounds[0].selectedId !== null, true, '纯删除本身是合法修复');
  assert.equal(out.rounds[0].selected.parts.length, 2);
  const back = out.rounds[1].candidates;
  assert.equal(back.length, 1);
  assert.equal(back[0].physical.valid, false);
  assert.ok(back[0].physical.reasons.includes('geometry-revert'), JSON.stringify(back[0].physical.reasons));
  assert.equal(out.rounds[1].selectedId, null);
  assert.equal(out.stats.accepted, 1, '回退不得被当成第二次采纳');
  assert.equal(out.selected, out.rounds[0].selected, '最终仍是删除后的已验证模型，没有来回振荡');
  assert.equal(out.selected.parts.length, 2);
});

test('20-D 生成模型与输入互不共享：改候选不影响输入或其它候选', () => {
  const model = baselineModel();
  const snapshot = JSON.parse(JSON.stringify(model));
  const proposals = [add('3004', [1, 6, 0]), add('3005', [0, 3, 0])];
  const frozen = JSON.parse(JSON.stringify(proposals));
  const out = run({
    model,
    proposeShapeRepairs: () => proposals.map((p) => JSON.parse(JSON.stringify(p))),
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  assert.deepEqual(JSON.parse(JSON.stringify(model)), snapshot, '输入模型不得被修改');
  assert.deepEqual(proposals, frozen, '提案输入不得被修改');
  const candidate = out.rounds[0].candidates[0];
  const kept = candidate.model.parts.find((p) => p.id === 'A');
  assert.notEqual(kept, model.parts[0], '保留件在候选里必须是副本');
  assert.notEqual(kept.at, model.parts[0].at, '保留件的 at 也必须是副本');
  kept.at[0] = 99;
  kept.part = '3005';
  assert.deepEqual(JSON.parse(JSON.stringify(model.parts[0])), snapshot.parts[0], '改候选不得回写输入');
  assert.deepEqual(out.rounds[0].candidates[1].model.parts.find((p) => p.id === 'A').at, [0, 0, 0]);
});

test('20-D 纯新增不因「接触集合变化」被一概拒绝；等体积替换则必须保持对外接触', () => {
  // 纯新增：B 与 A 的接触会多出新键，这属于允许的接触增删。
  const pureAdd = run({ proposeShapeRepairs: () => [add('3004', [1, 6, 0])], scoreShapeRepair: scorerWith(TWO_VIEWS) });
  const pureRow = pureAdd.rounds[0].candidates[0];
  assert.equal(pureRow.physical.valid, true);
  assert.equal(pureRow.physical.reasons.includes('external-contacts-changed'), false);
  assert.equal(pureAdd.rounds[0].selectedId, pureRow.id);

  // 等体积替换：A（1×4 = 12 体素）拆成两颗 1×2（各 6 体素），但把其中一颗挪出 B 的下方 → 丢接触。
  const split = [{
    kind: 'trim',
    removedIds: ['A'],
    addedParts: [
      { part: '3004', color: 4, at: [0, 0, 0], rot: 0, step: 1, status: 'inferred' },
      { part: '3004', color: 4, at: [3, 0, 0], rot: 0, step: 1, status: 'inferred' },
    ],
  }];
  const replaced = run({ proposeShapeRepairs: () => split, scoreShapeRepair: scorerWith(TWO_VIEWS) });
  const row = replaced.rounds[0].candidates[0];
  assert.ok(row.physical.reasons.includes('external-contacts-changed'), '等体积替换必须保住原对外接触');
  assert.equal(row.physical.valid, false);

  // 同一处等体积替换、两半都在 B 下方 → 接触守恒，物理合法。
  const kept = run({
    proposeShapeRepairs: () => [{
      kind: 'trim',
      removedIds: ['A'],
      addedParts: [
        { part: '3004', color: 4, at: [0, 0, 0], rot: 0, step: 1, status: 'inferred' },
        { part: '3004', color: 4, at: [2, 0, 0], rot: 0, step: 1, status: 'inferred' },
      ],
    }],
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  assert.equal(kept.rounds[0].candidates[0].physical.valid, true);
  assert.equal(kept.rounds[0].selectedId !== null, true);
});

test('20-D 预算：两源各拿非零额度，总尝试（含无效）不超过上限，且按实际尝试计数', () => {
  const limits = { shape: [], variant: [] };
  const spam = (label) => ({ limit }) => {
    limits[label].push(limit);
    return Array.from({ length: Math.max(limit, 3) }, (_, i) => add('3004', [9, 9, i % 3])); // 全部越界
  };
  const out = run({
    limit: 7,
    maxSteps: 3,
    proposeShapeRepairs: spam('shape'),
    proposeVariantRepairs: spam('variant'),
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  assert.ok(out.stats.attempted <= 7, `尝试数 ${out.stats.attempted} 不得超过上限 7`);
  assert.equal(out.stats.attempted, out.rounds.reduce((n, r) => n + r.candidates.length, 0));
  assert.equal(out.stats.remainingBudget, 7 - out.stats.attempted);
  assert.ok(out.stats.stepBudgets.length >= 1);
  assert.ok(out.stats.stepBudgets.reduce((a, b) => a + b, 0) <= 7);
  assert.ok(limits.shape.every((n) => n > 0), '外形提案源额度必须非零');
  assert.ok(limits.variant.every((n) => n > 0), '变体提案源额度必须非零');
  assert.equal(out.rounds.length, 1, '第一轮无采纳即停止');
  assert.equal(out.selected, out.baseline);
});

test('20-D 无采纳且仍有额度：扩大同基线候选池后重新决策，且不重复计数', () => {
  const seen = [];
  const shape = ({ limit }) => {
    seen.push(limit);
    // 前 4 条越界；第 5 条起按额度放大才出现的合法新增。
    const items = [0, 1, 2, 3].map((i) => add('3004', [9, 9, i]));
    for (let i = 4; i < limit; i += 1) items.push(i === 7 ? add('3004', [1, 6, 0]) : add('3004', [9, 9, i]));
    return items.slice(0, limit);
  };
  const out = run({ limit: 16, proposeShapeRepairs: shape, scoreShapeRepair: scorerWith(TWO_VIEWS) });
  assert.ok(out.stats.widenings >= 1, '第一波没拿到可采纳候选，应扩大候选池再决策');
  assert.ok(seen.length >= 2, '扩大候选池必须真的再问一次提案源');
  assert.ok(seen[1] > seen[0], '扩大的那一波额度必须更大');
  assert.ok(out.stats.skippedDuplicate > 0, '上一波试过的提案必须按签名跳过（不重复计数）');
  assert.equal(out.stats.attempted, out.stats.valid + out.stats.invalid);
  assert.ok(out.stats.attempted <= 16, `总尝试 ${out.stats.attempted} 不得超过上限 16`);
  assert.equal(out.rounds[0].selectedId !== null, true, '扩大后应能选出合法候选');
});

test('20-D 错误入参：不抛错、不改输入、rounds 为空并写明原因', () => {
  const model = baselineModel();
  const grid = makeGrid(model);
  const base = {
    model, catalog: CATALOG, grid, index: INDEX,
    proposeShapeRepairs: emptyProposals,
    proposeVariantRepairs: emptyProposals,
    scoreShapeRepair: noScoring,
  };
  const bad = [
    [{ ...base, model: null }, 'input-invalid'],
    [{ ...base, model: { format: 'brickbuild', parts: [] } }, 'input-invalid'],
    [{ ...base, catalog: null }, 'input-invalid'],
    [{ ...base, grid: { data: new Uint8Array(4) } }, 'input-invalid'],
    [{ ...base, index: null }, 'input-invalid'],
    [{ ...base, proposeShapeRepairs: null }, 'input-invalid'],
    [{ ...base, scoreShapeRepair: undefined }, 'input-invalid'],
    [{ ...base, limit: -1 }, 'input-invalid'],
    [{ ...base, limit: Number.NaN }, 'input-invalid'],
    [{ ...base, maxSteps: 0 }, 'input-invalid'],
    [{ ...base, maxSteps: 1.5 }, 'input-invalid'],
    [{ ...base, limit: 1 }, 'enough-budget'],          // 合法入参但额度不够两源各一次
  ];
  for (const [input, expected] of bad) {
    const out = runProgressiveRepair(input);
    assert.deepEqual(out.rounds, []);
    assert.equal(out.baseline, input.model, '基线原样返回');
    assert.equal(out.selected, input.model, '未做任何改动');
    if (expected === 'input-invalid') assert.equal(out.stats.rejected['input-invalid'], 1, JSON.stringify(input.limit ?? input.maxSteps));
    else assert.ok(out.stats.rejected['input-invalid'] === undefined, '额度不足不是入参错误');
    assert.ok(out.stats.disclosure.length > 0, '必须诚实披露为什么没跑');
    assert.equal(out.stats.attempted, 0);
  }
  // 提案源返回非数组 / 抛错：按空提案处理，但要在 stats 里留痕。
  const noisy = runProgressiveRepair({
    ...base,
    proposeShapeRepairs: () => { throw new Error('boom'); },
    proposeVariantRepairs: () => 'not-an-array',
  });
  assert.deepEqual(noisy.rounds.length, 1);
  assert.equal(noisy.stats.rejected['proposeShapeRepairs-threw'], 1);
  assert.equal(noisy.stats.rejected['proposeVariantRepairs-not-array'], 1);
  assert.equal(noisy.selected, model);
});

test('20-D 基线本身不可用（断连 / 有错误）时一件都不改', () => {
  const floating = {
    format: 'brickbuild',
    parts: [P('A', '3010', 4, [0, 0, 0]), P('B', '3004', 4, [0, 8, 0])],  // B 悬空
  };
  const out = run({
    model: floating,
    proposeShapeRepairs: () => [add('3004', [1, 6, 0])],
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  assert.deepEqual(out.rounds, []);
  assert.equal(out.stats.baselineUsable, false);
  assert.equal(out.stats.rejected['baseline-unsafe'], 1);
  assert.equal(out.selected, floating);
});

test('20-D maxSteps=1 只跑一轮；steps 用尽后的剩余额度如实披露', () => {
  const out = run({
    maxSteps: 1,
    proposeShapeRepairs: () => [add('3004', [1, 6, 0])],
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  assert.equal(out.stats.stepsPlanned, 1);
  assert.equal(out.stats.stepsRun, 1);
  assert.equal(out.rounds.length, 1);
  assert.equal(out.rounds[0].selectedId !== null, true);
  assert.ok(out.stats.remainingBudget > 0);
  assert.ok(out.stats.disclosure.some((line) => line.includes('未用')));
});

test('20-D 纯删除：允许接触减少，只要模型仍单连通且无新增告警', () => {
  const model = {
    format: 'brickbuild',
    parts: [P('A', '3010', 4, [0, 0, 0]), P('B', '3004', 4, [1, 3, 0]), P('C', '3005', 4, [1, 6, 0])],
  };
  const out = run({
    model,
    proposeShapeRepairs: () => [{ kind: 'remove', removedIds: ['C'] }],
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  const row = out.rounds[0].candidates[0];
  assert.equal(row.physical.valid, true, `纯删除应被接受，实得 ${row.physical.reasons}`);
  assert.deepEqual(row.addedIds, []);
  assert.deepEqual(row.removedIds, ['C']);
  assert.equal(out.selected.parts.length, 2);
  assert.equal(validate(out.selected, CATALOG, AUDIT).ok, true);
});

test('20-D 确定性：同输入两次调用给出相同轮次、相同 id、相同分数', () => {
  const shape = ({ model }) => {
    if (model.parts.length === 2) return [add('3004', [1, 6, 0])];
    if (model.parts.length === 3) return [add('3005', [0, 3, 0])];
    return [];
  };
  const variant = () => [{
    kind: 'variant',
    removedIds: ['B'],
    addedParts: [{ part: '3065', color: 4, at: [1, 3, 0], rot: 0, step: 1, status: 'inferred' }],
  }];
  const once = run({ proposeShapeRepairs: shape, proposeVariantRepairs: variant, scoreShapeRepair: scorerWith(TWO_VIEWS) });
  const twice = run({ proposeShapeRepairs: shape, proposeVariantRepairs: variant, scoreShapeRepair: scorerWith(TWO_VIEWS) });
  assert.deepEqual(twice.selected, once.selected);
  assert.deepEqual(twice.rounds.map((r) => [r.selectedId, r.candidates.length]), once.rounds.map((r) => [r.selectedId, r.candidates.length]));
  assert.deepEqual(twice.stats.acceptedIds, once.stats.acceptedIds);
  assert.deepEqual(twice.rounds.map((r) => r.candidates.map((c) => c.physical.reasons)), once.rounds.map((r) => r.candidates.map((c) => c.physical.reasons)));
  const ids = twice.selected.parts.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, '新件编号稳定且不撞号');
});

test('20-D 六个结构审计码：新增件造出单点悬臂 → 带码拒绝', () => {
  const model = { format: 'brickbuild', parts: [P('A', '3010', 4, [0, 0, 0])] };
  const out = run({
    model,
    proposeShapeRepairs: () => [{
      kind: 'add',
      removedIds: [],
      addedParts: [
        { part: '3005', color: 4, at: [3, 3, 0], rot: 0, step: 2, status: 'inferred' },
        { part: '3010', color: 4, at: [3, 6, 0], rot: 0, step: 3, status: 'inferred' },
      ],
    }],
    scoreShapeRepair: scorerWith(TWO_VIEWS),
  });
  const row = out.rounds[0].candidates[0];
  assert.equal(row.physical.valid, false);
  assert.ok(row.physical.reasons.includes('cantilever-single-stud'), JSON.stringify(row.physical.reasons));
  assert.equal(out.rounds[0].selectedId, null);
  assert.equal(out.selected, out.baseline);
});

test('20-D 已采纳的新件与关联区域被保护：下一轮拆回一律 protected', () => {
  const shape = ({ model }) => {
    if (model.parts.length === 2) return [add('3004', [1, 6, 0])];        // 压到 B 上
    const grown = model.parts.find((p) => p.id.startsWith('local-'));
    return [
      { kind: 'remove', removedIds: [grown.id] },                          // 拆掉刚采纳的新件
      { kind: 'remove', removedIds: ['B'] },                               // 拆掉与新件扣合的邻件
    ];
  };
  const out = run({ proposeShapeRepairs: shape, scoreShapeRepair: scorerWith(TWO_VIEWS) });
  assert.equal(out.rounds[0].selectedId !== null, true);
  const second = out.rounds[1];
  assert.equal(second.candidates.length, 2);
  for (const candidate of second.candidates) {
    assert.ok(candidate.physical.reasons.includes('protected'), JSON.stringify(candidate.physical.reasons));
  }
  assert.equal(second.selectedId, null);
  assert.equal(out.selected, out.rounds[0].selected, '保护生效：采纳结果不会被拆回');
  assert.equal(out.stats.stepsRun, 2);
});

test('20-D 扩大候选池超出该步配额时如实披露，且总尝试仍不超上限', () => {
  // 第 100 条才是唯一合法新增；它只在候选池扩到 100 以上时才出现。
  const shape = ({ limit }) => Array.from({ length: limit }, (_, i) => (i === 100
    ? add('3004', [1, 6, 0])
    : add('3004', [9, 9, i])));
  const out = run({ limit: 128, proposeShapeRepairs: shape, scoreShapeRepair: scorerWith(TWO_VIEWS) });
  assert.ok(out.stats.widenings >= 1, '第一波（池子只有配额一半）拿不到可采纳候选');
  const usage = out.stats.stepUsage[0];
  assert.ok(usage.used > usage.allocated, `used=${usage.used} 应超过 allocated=${usage.allocated}`);
  assert.ok(out.stats.disclosure.some((line) => line.includes('超过该步配额')));
  assert.ok(out.stats.attempted <= 128, `总尝试 ${out.stats.attempted} 不得超过上限 128`);
  assert.equal(out.rounds[0].selectedId !== null, true);
});
