// Track B / Phase B2.4：Part 级 F1 门禁（tools/part-f1-gate.mjs）。
//
// 本文件钉的是契约（计划 §5.3），不是某个分数：
//   1) ceiling-missing 一律 ok:false —— 没有上界不得声称达标；
//   2) required = max(floor, ratio*ceiling) —— 上界低时由 floor 兜底、上界高时由 ratio 抬门槛；
//   3) 失败码只报一个（优先级 part-only → part-color → conn → regression），reasons 列全部未达标项；
//   4) 回落检测：低于上次记录超过容差即 regression；
//   5) 缺字段的观测值按未达标处理，不得当 0 通过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluatePartF1Gate, observedFromReport, pickCeilingEntry,
  DEFAULT_FLOORS, DEFAULT_RATIOS, FAILURE_CODES,
} from '../tools/part-f1-gate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const report = (partOnly, partColor, conn) => ({
  partIdentity: { colorAgnostic: { f1: partOnly }, strict: { f1: partColor } },
  connectionGraph: { overall: { f1: conn } },
});

const FLOORS = { partOnlyMin: 0.3, partColorMin: 0.2, connMin: 0.1 };
const RATIOS = { partOnlyRatio: 0.4, partColorRatio: 0.22, connRatio: 0.15 };

test('上界缺失 → ok:false / code:ceiling-missing（不得读成通过）', () => {
  const v = evaluatePartF1Gate({ gtReport: report(1, 1, 1), ceilings: null, floors: FLOORS, ratios: RATIOS });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'ceiling-missing');
  assert.ok(v.reasons.length > 0);
});

test('上界不完整（缺 connMax）同样是 ceiling-missing，而不是只查 partOnlyMax', () => {
  for (const partial of [
    { partColorMax: 1, connMax: 1 },
    { partOnlyMax: 1, connMax: 1 },
    { partOnlyMax: 1, partColorMax: 1 },
    { partOnlyMax: 1, partColorMax: 1, connMax: null },
    {},
  ]) {
    const v = evaluatePartF1Gate({ gtReport: report(1, 1, 1), ceilings: partial, floors: FLOORS, ratios: RATIOS });
    assert.equal(v.ok, false, `部分上界 ${JSON.stringify(partial)} 不得被当成有上界`);
    assert.equal(v.code, 'ceiling-missing');
  }
});

test('required = max(floor, ratio*ceiling)：上界低时由 floor 兜底', () => {
  const v = evaluatePartF1Gate({
    gtReport: report(0.31, 0.25, 0.11),
    ceilings: { partOnlyMax: 0.2, partColorMax: 0.2, connMax: 0.2 },
    floors: FLOORS,
    ratios: RATIOS,
  });
  assert.equal(v.required.partOnlyMin, 0.3);
  assert.equal(v.required.partColorMin, 0.2);
  assert.equal(v.required.connMin, 0.1);
  assert.equal(v.ok, true);
  assert.equal(v.code, null);
});

test('上界高时由 ratio 抬门槛', () => {
  const v = evaluatePartF1Gate({
    gtReport: report(0.35, 0.2, 0.1),
    ceilings: { partOnlyMax: 0.977, partColorMax: 0.97, connMax: 0.94 },
    floors: FLOORS,
    ratios: RATIOS,
  });
  assert.equal(v.required.partOnlyMin, 0.3908);
  assert.equal(v.ok, false);
  assert.equal(v.code, 'part-only-low');
  // partColor 0.2 恰好达到 0.97*0.22=0.2134 之下 → 也低；conn 0.1 < 0.141 → 也低
  assert.equal(v.reasons.length, 3, 'reasons 必须列出全部未达标项，不只第一个');
});

test('回落检测：低于上次记录超过容差即 regression', () => {
  const v = evaluatePartF1Gate({
    gtReport: report(0.5, 0.4, 0.2),
    ceilings: { partOnlyMax: 1, partColorMax: 1, connMax: 1 },
    floors: FLOORS,
    ratios: RATIOS,
    previous: { partOnlyF1: 0.55 },
    regressionTolerance: 0,
  });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'regression');
});

test('回落检测：容差内不算 regression；容差外才算', () => {
  const base = {
    gtReport: report(0.5, 0.4, 0.2),
    ceilings: { partOnlyMax: 1, partColorMax: 1, connMax: 1 },
    floors: FLOORS,
    ratios: RATIOS,
    previous: { partOnlyF1: 0.52 },
  };
  assert.equal(evaluatePartF1Gate({ ...base, regressionTolerance: 0.05 }).ok, true, '0.02 回落落在 0.05 容差内');
  assert.equal(evaluatePartF1Gate({ ...base, regressionTolerance: 0.01 }).code, 'regression');
  assert.equal(evaluatePartF1Gate({ ...base, regressionTolerance: 0.02 }).ok, true, '恰好等于容差不算回落');
});

test('门槛不过优先于 regression（低于下限比"比上次低"更严重）', () => {
  const v = evaluatePartF1Gate({
    gtReport: report(0.1, 0.05, 0.01),
    ceilings: { partOnlyMax: 1, partColorMax: 1, connMax: 1 },
    floors: FLOORS,
    ratios: RATIOS,
    previous: { partOnlyF1: 0.9 },
  });
  assert.equal(v.code, 'part-only-low');
  assert.ok(v.reasons.some((r) => r.includes('回落到')), 'regression 仍要出现在 reasons 里，只是不当 code');
});

test('失败码优先级：part-only-low → part-color-low → conn-low', () => {
  const ceilings = { partOnlyMax: 1, partColorMax: 1, connMax: 1 };
  assert.equal(evaluatePartF1Gate({ gtReport: report(0.1, 0.1, 0.1), ceilings, floors: FLOORS, ratios: RATIOS }).code, 'part-only-low');
  assert.equal(evaluatePartF1Gate({ gtReport: report(0.9, 0.1, 0.1), ceilings, floors: FLOORS, ratios: RATIOS }).code, 'part-color-low');
  assert.equal(evaluatePartF1Gate({ gtReport: report(0.9, 0.9, 0.05), ceilings, floors: FLOORS, ratios: RATIOS }).code, 'conn-low');
});

test('缺观测值按未达标处理，不得当 0 通过', () => {
  const v = evaluatePartF1Gate({
    gtReport: { partIdentity: {}, connectionGraph: {} },
    ceilings: { partOnlyMax: 1, partColorMax: 1, connMax: 1 },
    floors: FLOORS,
    ratios: RATIOS,
  });
  assert.equal(v.ok, false);
  assert.equal(v.observed.partOnlyF1, null);
  assert.ok(v.reasons.filter((r) => r.includes('缺失')).length >= 3, '三个缺失项都要报出来');
});

test('partOnly 别名优先读取：报告同时有 partOnly 与 colorAgnostic 时取 partOnly', () => {
  const both = {
    partIdentity: { partOnly: { f1: 0.42 }, colorAgnostic: { f1: 0.99 }, strict: { f1: 0.3 } },
    connectionGraph: { overall: { f1: 0.2 } },
  };
  const obs = observedFromReport(both);
  assert.equal(obs.partOnlyF1, 0.42);
  // 只有 colorAgnostic 时也要能读到（向后兼容）
  assert.equal(observedFromReport(report(0.11, 0.22, 0.33)).partOnlyF1, 0.11);
});

test('默认下限与比例与计划 §5.3 一致（0.40 / 0.22 / 0.15）', () => {
  assert.deepEqual({ ...DEFAULT_RATIOS }, { partOnlyRatio: 0.4, partColorRatio: 0.22, connRatio: 0.15 });
  assert.deepEqual({ ...DEFAULT_FLOORS }, { partOnlyMin: 0.3, partColorMin: 0.2, connMin: 0.1 });
  // 不传 floors / ratios 时用默认值
  const v = evaluatePartF1Gate({
    gtReport: report(1, 1, 1),
    ceilings: { partOnlyMax: 0.977, partColorMax: 0.128, connMax: 0.943 },
  });
  assert.equal(v.required.partOnlyMin, 0.3908);
  assert.equal(v.required.partColorMin, 0.2, '颜色上界 0.128*0.22 远低于下限，必须由 floor 兜底');
  assert.equal(v.required.connMin, 0.1415);
  assert.equal(v.ok, true);
});

test('FAILURE_CODES：枚举完整且顺序即优先级', () => {
  assert.deepEqual([...FAILURE_CODES], ['part-only-low', 'part-color-low', 'conn-low', 'regression', 'ceiling-missing']);
});

test('pickCeilingEntry：按真值路径优先匹配，其次按模型键；路径分隔符与 ./ 不敏感', () => {
  const fixture = {
    models: {
      lantern: { truth: 'examples/lantern.reconstructed.v10.brick.json', tier: 'B1a', partOnlyMax: 0.977 },
      cottage: { truth: 'examples/cottage.brick.json', tier: 'B1b', partOnlyMax: 0.923 },
    },
  };
  assert.equal(pickCeilingEntry(fixture, { truthPath: 'examples/cottage.brick.json' })?.tier, 'B1b');
  assert.equal(pickCeilingEntry(fixture, { truthPath: './examples/cottage.brick.json' })?.tier, 'B1b');
  assert.equal(pickCeilingEntry(fixture, { truthPath: 'D:\\repo\\examples\\cottage.brick.json' })?.tier, 'B1b');
  assert.equal(pickCeilingEntry(fixture, { truthPath: 'examples\\cottage.brick.json' })?.tier, 'B1b');
  assert.equal(pickCeilingEntry(fixture, { model: 'lantern' })?.tier, 'B1a');
  assert.equal(pickCeilingEntry(fixture, { truthPath: 'examples/unknown.brick.json' }), null);
  assert.equal(pickCeilingEntry(null, { model: 'lantern' }), null);
});

test('端到端：真实夹具上界 + 基线报告 → part-only-low（诚实报错，不给"上界高所以放行"）', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/fixtures/part-f1-ceilings.v1.json'), 'utf8'));
  const entry = pickCeilingEntry(fixture, { truthPath: 'examples/cottage.brick.json' });
  assert.ok(entry, 'cottage 必须在冻结夹具里有上界条目');

  // 一份典型的「轮廓对、零件全错」报告：0.1583 / 0.0432 / 0 是计划 §2.1 的 cottage 无 BOM 实测值
  const v = evaluatePartF1Gate({
    gtReport: report(0.1583, 0.0432, 0),
    ceilings: entry,
    floors: FLOORS,
    ratios: RATIOS,
  });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'part-only-low');
  // 计划 §4 目标 1 的口径：required = 0.923 × 0.40 = 0.3692
  assert.equal(v.required.partOnlyMin, 0.3692);
  assert.equal(v.required.partColorMin, 0.2, '颜色上界 0.574×0.22=0.126 低于下限，由 floor 兜底');
  assert.equal(v.required.connMin, 0.1, '连接上界 0.642×0.15=0.096 低于下限，由 floor 兜底');
  assert.equal(v.reasons.length, 3, '三项都未达标，reasons 必须全列');
});
