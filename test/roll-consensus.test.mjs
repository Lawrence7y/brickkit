import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rollConsensus,
  resolvePhotoRoll,
  weightedRollMode,
  ROLL_CONSENSUS_MIN_VIEWS,
  ROLL_CONSENSUS_MIN_SHARE,
} from '../src/core/roll-consensus.js';
import { weightedCircularMode } from '../src/core/diff.js';

/** 构造一张侧视投票：weight 默认 0.6（接近真实粗扫 jointScore），degraded/explicit 可按需标 */
const side = (id, roll, weight = 0.6, extra = {}) => ({ id, delta: roll, weight, ...extra });

// ---------------------------------------------------------------- 回归：实测 9 票只有 3 票一致

test('实测证据（9 张侧视、仅 3 张给出 270）：加权众数仍会选 270，但共识门槛必须拒绝并归 0', () => {
  // 复刻 out/diff/report.json 的 rollDelta=270 / rollDisagreement=6/9：3 张报 270（分数较高），
  // 其余 6 张各说各话（0/90/180 混杂，彼此也不一致）。
  const votes = [
    side('ref_a', 270, 0.62), side('ref_b', 270, 0.60), side('ref_c', 270, 0.58),
    side('ref_d', 0, 0.10), side('ref_e', 90, 0.10), side('ref_f', 0, 0.10),
    side('ref_g', 180, 0.10), side('ref_h', 90, 0.10), side('ref_i', 0, 0.10),
  ];
  // 旧行为：加权众数直接采纳 → 整组照片被转 270° 去和直立实拍比轮廓（缺陷本身）
  assert.equal(weightedCircularMode(votes), 270);

  const r = rollConsensus(votes, { mode: weightedCircularMode });
  assert.equal(r.total, 9);
  assert.equal(r.candidate, 270, '候选档仍如实报出（报告要能解释当时想转多少度）');
  assert.equal(r.agree, 3);
  assert.equal(r.reason, 'no-consensus');
  assert.equal(r.adopted, false);
  assert.equal(r.applied, 0, '3/9 < 2/3，不采纳任何全局滚转');
  assert.deepEqual(r.excluded, { degraded: [], invalid: [], topDown: [] });
});

test('可信的 2/3 票：3 票中 2 票一致 → 采纳既有加权众数 270', () => {
  const r = rollConsensus([side('a', 270), side('b', 270), side('c', 0)], { mode: weightedCircularMode });
  assert.equal(r.reason, null);
  assert.equal(r.adopted, true);
  assert.equal(r.applied, 270);
  assert.equal(r.candidate, 270);
  assert.equal(r.agree, 2);
  assert.equal(r.total, 3);
  assert.equal(r.share, 0.667);
  assert.equal(r.required.minShare, ROLL_CONSENSUS_MIN_SHARE);
  assert.equal(r.required.minViews, ROLL_CONSENSUS_MIN_VIEWS);
});

test('2/3 是下限而不是"过半"：6 票里 3 票一致（0.5）仍拒绝，4 票一致（0.667）才采纳', () => {
  const half = rollConsensus([side('a', 0), side('b', 0), side('c', 0), side('d', 90), side('e', 180), side('f', 270)]);
  assert.equal(half.agree, 3);
  assert.equal(half.reason, 'no-consensus');
  assert.equal(half.applied, 0);

  const twoThirds = rollConsensus([side('a', 90), side('b', 90), side('c', 90), side('d', 90), side('e', 180), side('f', 270)]);
  assert.equal(twoThirds.agree, 4);
  assert.equal(twoThirds.adopted, true);
  assert.equal(twoThirds.applied, 90);
});

test('票数不足：空票与单票一律拒绝（单张照片不可能形成多视图共识）', () => {
  const empty = rollConsensus([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.agree, 0);
  assert.equal(empty.candidate, null);
  assert.equal(empty.reason, 'insufficient-views');
  assert.equal(empty.adopted, false);
  assert.equal(empty.applied, 0);
  assert.equal(empty.share, 0);

  const single = rollConsensus([side('only', 270)]);
  assert.equal(single.total, 1);
  assert.equal(single.candidate, 270);
  assert.equal(single.agree, 1);
  assert.equal(single.reason, 'insufficient-views');
  assert.equal(single.applied, 0);

  assert.equal(rollConsensus(undefined).applied, 0, '非数组输入按空票处理，不抛错');
});

test('退化（椭圆保底掩膜）票不推断全局 roll：多数退化票不能劫持，全部退化则归 0', () => {
  // 5 张 degraded 掩膜都"报" 90（椭圆掩膜的粗扫方向近乎随机），2 张有效侧视一致报 270。
  const hijack = rollConsensus([
    side('deg_1', 90, 0.9, { degraded: true }), side('deg_2', 90, 0.9, { degraded: true }),
    side('deg_3', 90, 0.9, { degraded: true }), side('deg_4', 90, 0.9, { degraded: true }),
    side('deg_5', 90, 0.9, { degraded: true }),
    side('good_1', 270, 0.6), side('good_2', 270, 0.6),
  ]);
  assert.equal(hijack.total, 2, '只有两张有效（非退化）侧视进票');
  assert.equal(hijack.agree, 2);
  assert.equal(hijack.adopted, true);
  assert.equal(hijack.applied, 270, '退化票的 90 不能劫持全局滚转');
  assert.deepEqual(hijack.excluded.degraded, ['deg_1', 'deg_2', 'deg_3', 'deg_4', 'deg_5']);

  const allDegraded = rollConsensus([
    side('deg_1', 90, 0.9, { degraded: true }), side('deg_2', 270, 0.9, { degraded: true }),
  ]);
  assert.equal(allDegraded.total, 0);
  assert.equal(allDegraded.reason, 'insufficient-views');
  assert.equal(allDegraded.applied, 0);
  assert.equal(allDegraded.excluded.degraded.length, 2);
});

test('顶/底视不投全局 roll 票（绕视线转 90° 是同一张图），只在诊断里列出', () => {
  const r = rollConsensus([side('side_a', 270), side('side_b', 270)], {
    topDown: ['top_1', 'bottom_1'],
  });
  assert.equal(r.applied, 270);
  assert.equal(r.total, 2);
  assert.deepEqual(r.excluded.topDown, ['top_1', 'bottom_1']);

  // 票条目上自带 topDown 标记时同样排除（避免调用方漏传 opts.topDown）
  const flagged = rollConsensus([side('t', 90, 0.6, { topDown: true }), side('s1', 270), side('s2', 270)]);
  assert.equal(flagged.total, 2);
  assert.equal(flagged.applied, 270);
  assert.deepEqual(flagged.excluded.topDown, ['t']);
});

test('显式 roll 标注照旧逐张优先：显式票参与共识、被否的全局值不影响该张照片', () => {
  // 两张侧视都显式标注 270（如灯笼 GT 清单）→ 共识成立，全局 270
  const lantern = rollConsensus([
    side('lantern_side_1', 270, 0.6, { explicit: true }),
    side('lantern_side_2', 270, 0.6, { explicit: true }),
  ], { topDown: ['lantern_top', 'lantern_bottom'] });
  assert.equal(lantern.adopted, true);
  assert.equal(lantern.applied, 270);
  assert.equal(lantern.explicit, 2);
  assert.deepEqual(lantern.excluded.topDown, ['lantern_top', 'lantern_bottom']);

  // 共识被否（只 1 张有效票）时全局归 0，但显式标注的那张仍然按 270 打分
  const vetoed = rollConsensus([side('only_explicit', 270, 0.6, { explicit: true })]);
  assert.equal(vetoed.applied, 0);
  assert.equal(resolvePhotoRoll({ explicitRoll: 270, globalRoll: vetoed.applied }), 270);

  // 退化票 + 显式标注：不推断全局，但该张照片自己的 roll 照旧生效
  const degradedExplicit = rollConsensus([side('deg', 270, 0.9, { degraded: true, explicit: true })]);
  assert.equal(degradedExplicit.applied, 0);
  assert.equal(resolvePhotoRoll({ explicitRoll: 270, globalRoll: degradedExplicit.applied }), 270);
});

test('resolvePhotoRoll：侧视显式标注 > 全局 roll，顶/底视仍按粗扫独立校准（机制不变）', () => {
  // 侧视：显式标注压过全局（含"全局归 0 时仍然转"与"全局 270 时仍按 0"两个方向）
  assert.equal(resolvePhotoRoll({ explicitRoll: 270, globalRoll: 0 }), 270);
  assert.equal(resolvePhotoRoll({ explicitRoll: 0, globalRoll: 270 }), 0);
  assert.equal(resolvePhotoRoll({ explicitRoll: 180, globalRoll: 90, coarseRoll: 270 }), 180);
  // 侧视：没标注则跟随全局
  assert.equal(resolvePhotoRoll({ explicitRoll: undefined, globalRoll: 270, coarseRoll: 90 }), 270);
  assert.equal(resolvePhotoRoll({ globalRoll: 90 }), 90);
  assert.equal(resolvePhotoRoll({}), 0);
  // 侧视显式标注为 null 时与旧实现逐字一致（原样返回，由 rotatePrepared 当 0 处理）
  assert.equal(resolvePhotoRoll({ explicitRoll: null, globalRoll: 270 }), null);
  // 顶/底视：粗扫校准优先，再退显式标注，最后退 0
  assert.equal(resolvePhotoRoll({ topDown: true, coarseRoll: 90, explicitRoll: 270, globalRoll: 270 }), 90);
  assert.equal(resolvePhotoRoll({ topDown: true, coarseRoll: null, explicitRoll: 180, globalRoll: 270 }), 180);
  assert.equal(resolvePhotoRoll({ topDown: true, coarseRoll: null, explicitRoll: undefined, globalRoll: 270 }), 0);
});

test('权重只影响候选档，不能替代票数共识：单张高权重票拽不走全局 roll', () => {
  const r = rollConsensus([
    side('big', 0, 100),       // 权重压倒性，但只有 1 票
    side('m1', 270, 0.05), side('m2', 270, 0.05),
  ], { mode: weightedCircularMode });
  assert.equal(r.candidate, 0, '候选档仍是加权众数（0 因权重最大）');
  assert.equal(r.agree, 1);
  assert.equal(r.total, 3);
  assert.equal(r.reason, 'no-consensus');
  assert.equal(r.applied, 0, '低票数的候选档不予采纳');
});

test('量化与环绕：358° 与 0° 落在同一档（0），视为一致；无效票不计入', () => {
  const wrap = rollConsensus([side('a', 358), side('b', 0), side('c', 1)]);
  assert.equal(wrap.candidate, 0);
  assert.equal(wrap.agree, 3);
  assert.equal(wrap.adopted, true);
  assert.equal(wrap.applied, 0);

  const invalid = rollConsensus([
    { id: 'nan', delta: NaN, weight: 1 }, { id: 'nw', delta: 270, weight: 0 },
    side('a', 270), side('b', 270),
  ]);
  assert.equal(invalid.total, 2);
  assert.deepEqual(invalid.excluded.invalid, ['nan', 'nw']);
  assert.equal(invalid.applied, 270);
});

test('默认加权众数与 diff.js 的 weightedCircularMode 同口径（防止两份实现漂移）', () => {
  const cases = [
    [side('a', 270, 0.6), side('b', 270, 0.6), side('c', 0, 0.1)],
    [side('a', 0, 0.2), side('b', 90, 0.3), side('c', 180, 0.1)],
    [side('a', 358, 0.4), side('b', 0, 0.4)],
    [side('a', 45, 0.5), side('b', 44, 0.5), side('c', 90, 0.2)],
  ];
  for (const votes of cases) {
    assert.equal(weightedRollMode(votes), weightedCircularMode(votes));
    assert.equal(rollConsensus(votes).candidate, weightedCircularMode(votes));
  }
  assert.equal(weightedRollMode([]), 0);
  assert.equal(weightedRollMode([{ delta: 270, weight: 0 }]), 0);
});
