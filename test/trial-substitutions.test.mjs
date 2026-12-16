// Phase 34 / HY4-Flash：alternate-part 的保守物理试算。
// 只用真实合并目录与真实件号；不依赖 out/、不写文件、不改输入，测试文件内串行执行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { isTrialGeometrySupported, trialSubstitutions } from '../src/core/convert/trial-substitutions.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const model = (parts, steps, meta = { name: 'phase34-fixture' }) => ({
  format: 'brickbuild', version: '0.2', meta, parts, steps,
});

/** 2×4 砖 + 扣在其上的 2×2 砖：干净基线，两个真实件。 */
const stack = () => model([
  { id: 'a', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
  { id: 'b', part: '3003', color: 1, at: [0, 3, 0], step: 2 },
], [{ n: 1, title: 'base' }, { n: 2, title: 'top' }]);

const codes = (list) => list.map((x) => x.code);
const reason = (t) => t.reasons.join(' ');

test('P34.01 feasible alternate / wrong footprint / lost top lock，全部只读且不输出 patched model', () => {
  const m = stack();
  const before = JSON.stringify({ m, catalog });
  const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['5174', '3002', '65551', 'no-such'] }]);
  assert.equal(JSON.stringify({ m, catalog }), before, '源模型与目录不得被改写');
  assert.equal(r.ok, true, '候选拒绝是 finding，不是 fatal');
  assert.deepEqual(codes(r.errors), []);
  assert.equal(r.stats.baseline.ok, true);
  assert.deepEqual(r.stats.byStatus, { feasible: 1, rejected: 3, unverified: 0 });

  const feasible = r.trials.find((t) => t.part === '5174');
  assert.equal(feasible.status, 'feasible');
  assert.deepEqual(feasible.directNeighbors, ['b'], '同一位置的直接邻居必须保留');
  assert.match(reason(feasible), /direct-neighbors-preserved/);
  assert.match(reason(r.trials.find((t) => t.part === '3002')), /footprint-mismatch/);
  assert.match(reason(r.trials.find((t) => t.part === '65551')), /lost-direct-connection/);
  assert.match(reason(r.trials.find((t) => t.part === 'no-such')), /unknown-candidate/);

  assert.equal(r.trials.every((t) => t.partId === 'a' && t.originalPart === '3001'), true);
  assert.equal('model' in r || 'patched' in r || 'candidateModels' in r, false, '结果不得含补丁模型');
  assert.deepEqual(Object.keys(r).sort(), ['errors', 'ok', 'stats', 'trials', 'warnings']);
});

test('P34.02 全局绕路不能证明同一接缝：直接邻居丢失即拒绝', () => {
  const m = model([
    { id: 'a', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'b', part: '3005', color: 1, at: [2, 3, 1], step: 1 },
    { id: 'd', part: '3005', color: 1, at: [0, 3, 0], step: 1 },
    { id: 'p', part: '3020', color: 1, at: [0, 6, 0], step: 1 },
  ], [{ n: 1, title: 'all' }], { name: 'indirect-not-enough' });

  const swapped = JSON.parse(JSON.stringify(m));
  swapped.parts[0].part = '65551';
  const strict = { seamAudit: true, motionAudit: true, assemblyAudit: true, strictAssembly: true, submodel: true };
  assert.equal(validate(swapped, catalog, strict).ok, true, '全局校验确实仍能通过：必须用直接邻居检查兜住');

  const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['65551', '5174'] }]);
  const bad = r.trials[0];
  assert.equal(bad.status, 'rejected');
  assert.match(reason(bad), /lost-direct-connection/);
  assert.ok(bad.lostNeighbors.includes('d'), '丢失的是 a↔d 这条直接扣合');
  assert.ok(bad.candidateNeighbors.includes('b'), '候选仍有一条全局路径不能洗白丢失的接缝');
  assert.equal(r.trials[1].status, 'feasible', '同尺寸且接口一致的备选仍可通过');
});

test('P34.03 无连接器证据：不把「存在目录件」当成物理通过', () => {
  const m = model([{ id: 't', part: '3069b', color: 1, at: [0, 0, 0], step: 1 }], [{ n: 1, title: 'tile' }]);
  const r = trialSubstitutions(m, catalog, [{ partId: 't', candidates: ['3069a'] }]);
  assert.equal(r.ok, true);
  assert.equal(r.trials[0].status, 'unverified');
  assert.match(reason(r.trials[0]), /no-connector-evidence/);
});

test('P34.04 无效基线不得被候选翻案为成功', () => {
  const m = model([
    { id: 'a', part: 'NO-SUCH-PART', color: 1, at: [0, 0, 0], step: 1 },
  ], [{ n: 1, title: 'broken' }]);
  const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['5174'] }]);
  assert.equal(r.ok, false);
  assert.ok(codes(r.errors).includes('baseline-invalid'));
  assert.equal(r.stats.baseline.ok, false);
  assert.ok(r.stats.baseline.errorCodes.includes('part-unknown'));
  assert.equal(r.trials[0].status, 'unverified');
  assert.match(reason(r.trials[0]), /baseline-invalid/);
  assert.ok(r.warnings.some((w) => w.code === 'baseline-scope'), '必须解释预存问题的范围限制');
});

test('P34.05 用户确认/受保护零件被排除，不产生 feasible', () => {
  for (const flag of [{ status: 'confirmed' }, { protected: true }, { userConfirmed: true }]) {
    const m = stack();
    Object.assign(m.parts[0], flag);
    const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['5174'] }]);
    assert.equal(r.trials[0].status, 'rejected');
    assert.match(reason(r.trials[0]), /protected-part/);
    assert.equal(r.stats.protectedExcluded, 1);
    assert.ok(r.warnings.some((w) => w.code === 'protected-excluded'));
  }
});

test('P34.06 未知输入：未知目标为 fatal，未知候选为非 fatal finding', () => {
  const unknownCandidate = trialSubstitutions(stack(), catalog, [{ partId: 'a', candidates: ['ghosts-are-not-parts'] }]);
  assert.equal(unknownCandidate.ok, true, '候选件号不存在只拒绝该 trial');
  assert.equal(unknownCandidate.trials[0].status, 'rejected');
  assert.match(reason(unknownCandidate.trials[0]), /unknown-candidate/);

  const unknownTarget = trialSubstitutions(stack(), catalog, [{ partId: 'zzz', candidates: ['5174'] }]);
  assert.equal(unknownTarget.ok, false);
  assert.ok(codes(unknownTarget.errors).includes('unknown-part-id'));
  assert.match(reason(unknownTarget.trials[0]), /unknown-part-id/);

  const malformed = trialSubstitutions(stack(), catalog, [{ partId: 'a', candidates: '5174' }]);
  assert.equal(malformed.ok, false);
  assert.ok(codes(malformed.errors).includes('invalid-request'));
});

test('P34.07 现有 snap 父/子接口序号必须仍然成立', () => {
  const m = model([
    { id: 'a', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'c', part: '3005', color: 1, at: [0, 3, 0], step: 2, snap: { on: 'a', stud: 0, receptor: 0 } },
  ], [{ n: 1, title: 'base' }, { n: 2, title: 'child' }]);
  const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['5174', '65551'] }]);
  assert.equal(r.trials[0].status, 'feasible');
  assert.equal(r.trials[1].status, 'rejected');
  assert.match(reason(r.trials[1]), /snap-index-broken/);
  assert.match(reason(r.trials[1]), /不再配对/);
});

test('P34.08 特殊/未核实几何 abstain，证据字段不冒充几何', () => {
  const m = stack();
  m.parts[1].evidence = [{ photo: 'p1', claim: 'manual-support' }];
  m.parts[1].confidence = 0.99;
  const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['4739a', '5174'] }]);
  assert.equal(r.trials[0].status, 'unverified');
  assert.match(reason(r.trials[0]), /specialized-geometry-abstain/);
  assert.equal(r.trials[1].status, 'feasible', '证据字段没有被当成几何，也没有阻止真实几何通过的候选');
  assert.ok(r.warnings.some((w) => w.code === 'evidence-not-geometry'));
});

test('P34.09 预算/去重/确定性：同输入同输出，截断必须披露，源只读', () => {
  const m = stack();
  const candidates = ['5174', '3001b', '6249', '3709a', '65551', '5842', 'no-such', '5174'];
  const requests = [{ partId: 'a', candidates }];
  const before = JSON.stringify({ m, catalog, requests });
  const a = trialSubstitutions(m, catalog, requests, { maxTrials: 2 });
  const b = trialSubstitutions(m, catalog, requests, { maxTrials: 2 });
  assert.equal(JSON.stringify({ m, catalog, requests }), before);
  assert.deepEqual(a, b, '确定性：相同输入两次逐字节一致');
  assert.equal(a.stats.budget, 2);
  assert.equal(a.stats.evaluated, 2);
  assert.ok(a.stats.truncated >= 1);
  assert.ok(a.warnings.some((w) => w.code === 'trials-truncated'));
  assert.equal(a.stats.duplicates, 1, '重复 (partId,candidate) 不重复试算');
  assert.ok(a.trials.some((t) => /trial-budget-exhausted/.test(reason(t))));
  assert.equal(a.ok, true, '预算截断不是 fatal');
});

test('P34.10 基线预存 warning 保留但不是新增缺陷，不误把静态分值当通过', () => {
  const m = stack();
  m.parts[1].color = 999; // 触发 color-unknown 基线 warning，与几何无关
  const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['5174', '65551'] }]);
  assert.ok(r.stats.baseline.warnings >= 1);
  assert.ok(r.warnings.some((w) => w.code === 'baseline-scope'));
  assert.equal(r.trials[0].status, 'feasible', '预存与候选无关的 warning 不得伪装成新缺陷');
  assert.equal(r.trials[1].status, 'rejected');
  assert.match(reason(r.trials[1]), /lost-direct-connection/);
});

test('P34.11 显式 snap 锚点必须 connectorPairMatches：五个真实反例全部拒绝', () => {
  const m = stack();
  m.parts[1].snap = { on: 'a', stud: 0, receptor: 0 };
  const before = JSON.stringify(m);
  const r = trialSubstitutions(m, catalog, [{
    partId: 'a', candidates: ['48172', '60189', '60235', '65552', '65559', '5174'],
  }]);
  assert.equal(JSON.stringify(m), before, '源模型只读');
  for (const t of r.trials.slice(0, 5)) {
    assert.equal(t.status, 'rejected', `${t.part} 的 stud#0/receptor#0 已错配`);
    assert.match(reason(t), /snap-index-broken:.*显式接口不再配对/);
  }
  assert.equal(r.trials[5].status, 'feasible', '同接口实例 5174 仍可通过');
});

test('P34.12 under:true 的 snap 在两个替换方向都按 stud↔receptor 的正确顺序核对', () => {
  const m = model([
    { id: 'a', part: '3001', color: 1, at: [0, 3, 0], step: 1 },
    { id: 'c', part: '3005', color: 1, at: [0, 0, 0], step: 2, snap: { on: 'a', stud: 0, receptor: 0, under: true } },
  ], [{ n: 1, title: 'parent' }, { n: 2, title: 'child-under' }]);

  // 替换父件：父 receptor#0 与子 stud#0 必须继续配对。
  const asParent = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['5174', '5540'] }]);
  assert.equal(asParent.trials[0].status, 'feasible');
  assert.equal(asParent.trials[1].status, 'rejected');
  assert.match(reason(asParent.trials[1]), /snap-index-broken:.*显式接口不再配对/);

  // 替换子件：子 stud#0 与父 receptor#0 必须继续配对。
  const asChild = trialSubstitutions(m, catalog, [{ partId: 'c', candidates: ['11090', '4599a'] }]);
  assert.equal(asChild.trials[0].status, 'rejected');
  assert.match(reason(asChild.trials[0]), /snap-index-broken:.*显式接口不再配对/);
  assert.equal(asChild.trials[1].status, 'rejected');
  assert.match(reason(asChild.trials[1]), /snap-index-broken:.*显式接口不再配对/);
});

test('P34.13 部分/越界显式 snap 序号直接拒绝，不靠“任意连接”洗白', () => {
  for (const snap of [
    { on: 'a', stud: 0 }, { on: 'a', receptor: 0 },
    { on: 'a', stud: 99, receptor: 0 }, { on: 'a', stud: 0, receptor: 99 },
  ]) {
    const m = stack();
    m.parts[1].snap = snap;
    const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['5174'] }]);
    assert.equal(r.trials[0].status, 'rejected');
    assert.match(reason(r.trials[0]), /snap-index-broken/);
    assert.match(reason(r.trials[0]), /显式序号不完整|序号越界/);
  }
});

test('P34.14 maxTrials=0 与 0..100 边界：显式 0 不试算，越界 fail closed，基线照常', () => {
  const request = [{ partId: 'a', candidates: ['5174'] }];
  const zero = trialSubstitutions(stack(), catalog, request, { maxTrials: 0 });
  assert.equal(zero.ok, true, '显式 0 是合法预算，不是参数错误');
  assert.equal(zero.stats.budget, 0);
  assert.equal(zero.stats.evaluated, 0);
  assert.equal(zero.stats.baseline.ok, true, '零预算仍保留基线校验');
  assert.equal(zero.trials[0].status, 'unverified');
  assert.match(reason(zero.trials[0]), /trial-budget-exhausted/);
  assert.ok(zero.warnings.some((w) => w.code === 'trial-budget-zero'));

  for (const bad of [101, -1, 1.5, '2', null]) {
    const r = trialSubstitutions(stack(), catalog, request, { maxTrials: bad });
    assert.equal(r.ok, false);
    assert.ok(codes(r.errors).includes('invalid-max-trials'));
    assert.equal(r.stats.budget, 0);
    assert.equal(r.stats.evaluated, 0);
    assert.equal(r.stats.baseline.ok, true);
    assert.equal(r.trials[0].status, 'unverified');
  }
  const max = trialSubstitutions(stack(), catalog, request, { maxTrials: 100 });
  assert.equal(max.stats.budget, 100);
  assert.equal(max.trials[0].status, 'feasible');
});

test('P34.15 目录其它合法 kind 不因硬编码白名单被误判为 invalid-definition', () => {
  const r = trialSubstitutions(stack(), catalog, [{ partId: 'a', candidates: ['47759', '3037', '5540'] }]);
  assert.ok(!r.trials.some((t) => /invalid-definition/.test(reason(t))), 'wedge/slope 是真实目录件，不能只因 kind 名称判非法目录');
  assert.equal(r.trials[0].status, 'feasible');
  assert.equal(r.trials[1].status, 'feasible');
  assert.equal(r.trials[2].status, 'rejected');
  assert.match(reason(r.trials[2]), /lost-direct-connection/, '真正失去扣合的件仍按物理拒绝');
});

test('P34.16 Object.hasOwn 区分显式/隐式 snap：负数、字符串序号、半组键全部拒绝，隐式仍可', () => {
  const cases = [
    [{ on: 'a', stud: -1, receptor: -1 }, '显式序号无效'],
    [{ on: 'a', stud: '0', receptor: '0' }, '显式序号无效'],
    [{ on: 'a', stud: -2 }, '显式序号不完整'],
    [{ on: 'a', receptor: 0 }, '显式序号不完整'],
  ];
  for (const [snap, expected] of cases) {
    const m = stack();
    m.parts[1].snap = snap;
    const before = JSON.stringify(m);
    const r = trialSubstitutions(m, catalog, [{ partId: 'a', candidates: ['5174'] }]);
    assert.equal(JSON.stringify(m), before);
    assert.equal(r.trials[0].status, 'rejected');
    assert.match(reason(r.trials[0]), new RegExp(expected));
  }
  const implicit = stack();
  implicit.parts[1].snap = { on: 'a' };
  const ok = trialSubstitutions(implicit, catalog, [{ partId: 'a', candidates: ['5174'] }]);
  assert.equal(ok.trials[0].status, 'feasible', '不带显式序号时只要求真实扣合，不能被伪显式键误伤');
});

test('P34.17 isTrialGeometrySupported 是纯排序助手：缺定义/未核实几何 false，真实普通件 true', () => {
  assert.equal(isTrialGeometrySupported({ id: 'p', part: '5174', at: [0, 0, 0] }, catalog.parts['5174']), true);
  assert.equal(isTrialGeometrySupported({ id: 'p', part: '3001', at: [0, 0, 0] }, catalog.parts['3001']), true);
  assert.equal(isTrialGeometrySupported({ id: 'p', part: '4739a', at: [0, 0, 0] }, catalog.parts['4739a']), false);
  assert.equal(isTrialGeometrySupported({ id: 'p', part: 'ghost' }, null), false);
  assert.equal(isTrialGeometrySupported(null, catalog.parts['5174']), false);
  assert.equal(isTrialGeometrySupported({ id: 'p', part: '5174', pose: 'seated-v1' }, catalog.parts['5174']), false);
});
