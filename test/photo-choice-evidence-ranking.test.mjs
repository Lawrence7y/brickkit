// Phase 17-F 角色 B —— `verifyPair` 的差异定位选题与计数口径。
//
// 排序：原方案自身误差大、替换有正增益、差异明显、可用视图多的位置先出题；
// 不可测或非有限的证据没有优先级（不能拿它凑题）；负增益的对照题仍然「可测」，但排在平局与正增益之后。
// 计数：feasible 含不可测的候选，measurable / improving 是它的子集，三者都在 maxTasks 裁取前统计。
// 选题：先选 supported 再补对照，形状/照片限额只在补位阶段生效。
// 独立评分只用于比较两边的照片证据，这里不断言任何还原精度结论。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import {
  evidenceCounts, evidencePriority, planFeasibleChoices, selectPairedCandidates,
} from '../src/core/convert/choices/feasible.js';

/** 自造一条 A（`scorePhotoEvidence`）形状的记录：gain 恒等于两分数之差。 */
const record = (baselineScore, alternativeScore, extra = {}) => ({
  measurable: true,
  supported: alternativeScore - baselineScore > 0,
  baselineScore,
  alternativeScore,
  gain: alternativeScore - baselineScore,
  views: 1,
  reason: 'unit',
  ...extra,
});

test('不可测与非有限证据没有优先级：调用方整题剔除', () => {
  const bad = [
    null,
    {},
    record(0.2, 0.5, { measurable: false, supported: false }),
    record(0.2, 0.5, { baselineScore: Number.NaN }),
    record(0.2, 0.5, { alternativeScore: Infinity }),
    record(0.2, 0.5, { gain: 0.75 }), // gain 与两分数不自洽 → 坏记录
    record(0.2, 0.5, { views: 0 }),
    record(0.2, 0.5, { supported: 'true' }),
  ];
  for (const each of bad) assert.equal(evidencePriority(each), -Infinity, `应剔除：${JSON.stringify(each)}`);
});

test('原方案误差大、替换看起来更好的位置优先于原件本来就贴合的位置', () => {
  const originalFitsWell = record(0.85, 0.9);
  const originalOff = record(0.2, 0.5);
  assert.ok(evidencePriority(originalOff) > evidencePriority(originalFitsWell));
});

test('同一误差下：正增益 > 平局 > 负增益，负增益仍可测但排在后面', () => {
  const better = record(0.4, 0.7);
  const tie = record(0.4, 0.4);
  const worse = record(0.4, 0.25);
  for (const each of [better, tie, worse]) assert.ok(Number.isFinite(evidencePriority(each)), '可测记录必须有有限优先级');
  assert.ok(evidencePriority(better) > evidencePriority(tie));
  assert.ok(evidencePriority(tie) > evidencePriority(worse));
  assert.equal(tie.supported, false);
});

test('低对比与视角冲突（supported:false）排在同样误差的正增益之后', () => {
  const positive = record(0.3, 0.62);
  const lowContrast = record(0.3, 0.32, { supported: false, reason: 'low-contrast' });
  const conflict = record(0.3, 0.62, { supported: false, reason: 'view-conflict' });
  assert.ok(evidencePriority(positive) > evidencePriority(lowContrast));
  assert.ok(evidencePriority(positive) > evidencePriority(conflict));
});

test('同分时视图多小幅优先，且优先级有界、确定（同输入同输出）', () => {
  const one = record(0.3, 0.6, { views: 1 });
  const three = record(0.3, 0.6, { views: 3 });
  assert.ok(evidencePriority(three) > evidencePriority(one));
  assert.equal(evidencePriority(one), evidencePriority(one));
  for (const each of [one, three, record(0, 1, { views: 3 }), record(1, 0, { views: 3 })]) {
    const value = evidencePriority(each);
    assert.ok(Number.isFinite(value) && Math.abs(value) < 100, `优先级必须是有界的有限数：${value}`);
  }
});

test('verifyPair 默认关闭：旧回包的 code 与 stats 键不变，且不出现 evidenceScores', () => {
  const legacy = planFeasibleChoices({ model: { parts: [] } });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.code, 'choice-baseline-unavailable');
  assert.deepEqual(Object.keys(legacy.stats).sort(), ['baselineParts', 'feasible', 'probed']);
  assert.equal('evidenceScores' in legacy, false);

  const verify = planFeasibleChoices({ model: { parts: [] }, verifyPair: true });
  assert.equal(verify.code, 'choice-baseline-unavailable');
  assert.deepEqual(Object.keys(verify.stats).sort(), ['baselineParts', 'feasible', 'improving', 'measurable', 'probed']);
  assert.equal(verify.stats.measurable, 0);
  assert.equal(verify.stats.improving, 0);
});

// ───────── 计数口径：feasible 含不可测，measurable / improving 是它的子集 ─────────

test('计数：不可测候选算进 feasible，但不进 measurable / improving', () => {
  const items = [
    { evidence: record(0.2, 0.6) }, // 可测 + 受支持
    { evidence: record(0.3, 0.9) }, // 可测 + 受支持
    { evidence: record(0.5, 0.5) }, // 可测但平局
    { evidence: record(0.5, 0.4) }, // 可测但负增益
    { evidence: record(0.2, 0.5, { measurable: false, supported: false }) }, // 不可测
    { evidence: null }, // 没有记录
    { evidence: record(0.2, 0.5, { gain: 0.9 }) }, // 坏记录（gain 不自洽）
  ];
  const counts = evidenceCounts(items);
  assert.deepEqual(counts, { feasible: 7, measurable: 4, improving: 2 });
  assert.ok(counts.improving <= counts.measurable && counts.measurable <= counts.feasible);
  assert.deepEqual(evidenceCounts([]), { feasible: 0, measurable: 0, improving: 0 });
});

test('计数：裁取前统计，所以 feasible 可以大于实际出题数', () => {
  const items = Array.from({ length: 9 }, (_, i) => selectionItem(i + 1, record(0.2 + i / 100, 0.6)));
  const chosen = selectPairedCandidates(items, 3);
  const counts = evidenceCounts(items);
  assert.equal(chosen.length, 3);
  assert.equal(counts.feasible, 9, 'feasible 统计全部合格候选，不随出题数缩水');
  assert.ok(counts.improving <= counts.measurable && counts.measurable <= counts.feasible);
});

// ───────── 选题：先选 supported，再补对照；限额不得挤掉 supported ─────────

const selectionItem = (id, evidence, extra = {}) => ({
  id, evidence, kind: extra.kind ?? 'round', shape: extra.shape ?? 'box>round:1', layer: extra.layer ?? '0',
  views: (extra.photoIds ?? ['p1']).map((photoId) => ({ photoId })),
});

test('选题：形状限额不得把 supported 挤出给不支持的对照题', () => {
  // 三题同一形状 + 同一种替换族：17-E 的 take(true) 会在同形状第 2 题处封顶，把有证据的题换掉。
  const supported = [
    selectionItem(1, record(0.2, 0.7), { shape: 'box>round:1' }),
    selectionItem(2, record(0.3, 0.8), { shape: 'box>round:1' }),
    selectionItem(3, record(0.4, 0.9), { shape: 'box>round:1' }),
  ];
  const control = [
    selectionItem(4, record(0.9, 0.4), { shape: 'plate>tile:2', kind: 'tile' }),
    selectionItem(5, record(0.8, 0.79), { shape: 'round>box:3', kind: 'box' }),
  ];
  const chosen = selectPairedCandidates([...supported, ...control], 3);
  assert.equal(chosen.length, 3);
  assert.deepEqual(chosen.map((item) => item.id).sort(), [1, 2, 3], 'three supported 必须全部出题');
  assert.ok(chosen.every((item) => item.evidence.supported === true), '出题必须全是有证据支持的替换');
});

test('选题：supported 先占位，缺位才用可测的对照题补', () => {
  const supported = [selectionItem(1, record(0.6, 0.62))]; // 证据很弱但 supported
  const control = [selectionItem(2, record(0.95, 0.2)), selectionItem(3, record(0.9, 0.88))];
  const chosen = selectPairedCandidates([...control, ...supported], 3);
  assert.equal(chosen.length, 3);
  assert.equal(chosen[0].id, 1, 'supported 必须排在对照题之前，即使对照题的原方案误差更大');
  assert.deepEqual(chosen.map((item) => item.id).sort(), [1, 2, 3]);
});

test('选题：没有 supported 时只补可测对照，不塞不可测题；结果确定且不超题数', () => {
  const measurable = [selectionItem(1, record(0.9, 0.85)), selectionItem(2, record(0.5, 0.5))];
  const unmeasurable = [{ id: 3, evidence: record(0.2, 0.5, { measurable: false, supported: false }), kind: 'round', shape: 'x', layer: '0', views: [{ photoId: 'p1' }] }];
  const chosen = selectPairedCandidates([...measurable, ...unmeasurable], 6);
  assert.deepEqual(chosen.map((item) => item.id).sort(), [1, 2], '不可测题不得出现在选题里');
  assert.deepEqual(selectPairedCandidates([...measurable, ...unmeasurable], 6).map((item) => item.id), chosen.map((item) => item.id));
  assert.deepEqual(selectPairedCandidates([], 6), []);
  assert.equal(selectPairedCandidates([...measurable, ...unmeasurable], 1).length, 1, 'tasksLimit 必须生效');
});

// ───────── 端到端：合成控制图必须拒绝，可测正例走灯笼实拍 ─────────

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

/** 与 `scaffold_generate(partAccurate:true)` 同一条未提示拟合基线（只读输入）。 */
async function planFor({ photosPath, dir, dimsText, baseWidth, dims }) {
  const photoSet = JSON.parse(fs.readFileSync(path.join(ROOT, photosPath), 'utf8'));
  const { diag } = await diagnosePhotoOnly({
    catalog: CATALOG, photoSet, photoDir: path.join(ROOT, dir), baseWidth, dims: dimsText,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims, dimsBase: 'auto' },
  });
  const vh = diag.visualHull;
  assert.equal(vh?.enabled, true, `未提示基线不可用：${vh?.reason}`);
  const photoPoses = new Map(photoSet.photos.map((p) => [p.id, { az: p.azimuth, el: p.elevation, roll: p.roll ?? 0 }]));
  return (extra) => planFeasibleChoices({
    model: vh.model, grid: vh.grid, catalog: CATALOG, usableViews: vh.usableViews, photoPoses, ...extra,
  });
}

/** 两种模式共用的自洽检查：不变量、feasible 口径、剔除数与差额。 */
function assertCounts(result) {
  const { stats } = result;
  assert.ok(stats.improving <= stats.measurable && stats.measurable <= stats.feasible, 'improving ≤ measurable ≤ feasible');
  assert.ok(stats.feasible <= stats.probed && stats.probed <= 64, 'feasible ≤ probed ≤ 64');
  const gap = stats.feasible - stats.measurable;
  const dropped = (result.warnings ?? []).find((w) => w.code === 'choice-feasible-unmeasurable');
  if (gap === 0) {
    assert.equal(dropped, undefined, '没有不可测候选时不得报剔除警告');
    return;
  }
  assert.ok(dropped, `${gap} 个不可测候选必须如实报 choice-feasible-unmeasurable`);
  assert.equal(Number(/^(\d+)/.exec(dropped.msg)?.[1]), gap, '警告里的剔除数必须等于 feasible - measurable');
}

const LEGACY_STAT_KEYS = ['baselineParts', 'feasible', 'probed'];

// 小屋夹具是**合成控制图**（bench 渲染图，不是真值照片）：目标只在正侧平视里露出来，顶视被遮挡，
// A 的新截面对照在这种候选上找不到可比较像素，所以这里必须整批拒绝，不能把遮挡视角强塞进来凑题。
test('合成控制图：遮挡视角下拒绝 choice-no-measurable-options，计数与剔除数自洽', async () => {
  const plan = await planFor({
    photosPath: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos',
    dimsText: '8x8x29', baseWidth: 8, dims: { xStuds: 8, yPlates: 29, zStuds: 8 },
  });

  const legacy = plan({ maxTasks: 4 });
  assert.equal(legacy.ok, true, `旧模式出题失败：${legacy.code} ${legacy.error}`);
  assert.equal('evidenceScores' in legacy, false, '旧模式不得出现 evidenceScores');
  assert.deepEqual(Object.keys(legacy.stats).sort(), LEGACY_STAT_KEYS, '旧模式 stats 键不得改变');
  assert.ok(legacy.stats.feasible > 0, '旧模式仍有物理可执行的替换：证明这题不是没素材，而是没有可测证据');

  const pair = plan({ maxTasks: 4, verifyPair: true });
  assert.equal(pair.ok, false, '遮挡视角下没有可测差异，必须拒绝');
  assert.equal(pair.code, 'choice-no-measurable-options', pair.error);
  assert.equal('candidates' in pair, false, '拒绝时不得返回候选（不伪造题目）');
  assert.equal('evidenceScores' in pair, false, '拒绝时不得返回分数');
  assert.ok(pair.stats.feasible > 0, '物理预检通过的候选仍然计入 feasible');
  assert.ok(pair.stats.feasible <= pair.stats.probed);
  assert.equal(pair.stats.measurable, 0);
  assert.equal(pair.stats.improving, 0);
  assert.deepEqual(Object.keys(pair.stats).sort(), ['baselineParts', 'feasible', 'improving', 'measurable', 'probed']);
  assertCounts(pair);
  // 与同一份基线的旧模式对账：feasible 口径是「预检通过」，与可不可测无关；只有探测数相同时才可直接比总数。
  if (legacy.stats.probed === pair.stats.probed) {
    assert.equal(pair.stats.feasible, legacy.stats.feasible, '同一批探测下 feasible 必须等于旧路预检合格数');
  }
  const dropped = pair.warnings.find((w) => w.code === 'choice-feasible-unmeasurable');
  assert.equal(Number(/^(\d+)/.exec(dropped.msg)?.[1]), pair.stats.feasible, '预检通过的全部候选都没有可测证据');
});

// 可测正例：灯笼 GT 实拍（10x10x36）。慢例，按仓库惯例 BRICKKIT_SLOW_TESTS=1 才跑。
// 两种模式的预算与停探测条件不同，feasible 总数不必相等，所以这里只核对各自的自洽与不变量。
test('灯笼实拍：可测正例的计数、分数对齐与确定性', {
  skip: process.env.BRICKKIT_SLOW_TESTS ? false : '设置 BRICKKIT_SLOW_TESTS=1 才跑（约 50s）',
}, async () => {
  const plan = await planFor({
    photosPath: 'examples/lantern.photos.gt.json', dir: 'examples/lantern-photos-gt',
    dimsText: '10x10x36', baseWidth: 10, dims: { xStuds: 10, yPlates: 36, zStuds: 10 },
  });

  const legacy = plan({ maxTasks: 4 });
  assert.equal(legacy.ok, true, `旧模式出题失败：${legacy.code} ${legacy.error}`);
  assert.equal('evidenceScores' in legacy, false, '旧模式不得出现 evidenceScores');
  assert.deepEqual(Object.keys(legacy.stats).sort(), LEGACY_STAT_KEYS, '旧模式 stats 键不得改变');
  assert.ok(legacy.candidates.length >= 1 && legacy.candidates.length <= 4);

  const pair = plan({ maxTasks: 4, verifyPair: true });
  assert.equal(pair.ok, true, `verifyPair 出题失败：${pair.code} ${pair.error}`);
  const { stats } = pair;
  assertCounts(pair);
  assert.ok(stats.measurable >= 1, '灯笼实拍里至少有一道可测的对照题');
  assert.ok(pair.candidates.length >= 1 && pair.candidates.length <= 4, 'maxTasks 必须生效');
  assert.equal(pair.evidenceScores.length, pair.candidates.length, 'evidenceScores 只对应所选题');
  assert.ok(pair.evidenceScores.length <= Math.min(stats.measurable, 4), '出题数不得超过可测候选数');
  // 有证据的替换必须先在 maxTasks 内选满，不被对照题挤掉（没证据时允许全是对照题）。
  const supported = pair.evidenceScores.filter((e) => e.supported === true && e.gain > 0).length;
  assert.equal(supported, Math.min(stats.improving, 4));
  for (const [i, candidate] of pair.candidates.entries()) {
    assert.deepEqual(Object.keys(candidate).sort(), ['alternative', 'original', 'region', 'views'], '候选对象形状不得新增字段');
    const score = pair.evidenceScores[i];
    assert.equal(score.measurable, true, '展示的题必须可测');
    for (const key of ['baselineScore', 'alternativeScore']) {
      assert.ok(Number.isFinite(score[key]) && score[key] >= 0 && score[key] <= 1, `${key} 必须在 [0,1]`);
    }
    assert.ok(Number.isFinite(score.gain) && Math.abs(score.gain) <= 1, 'gain 是差值，须有限且 |gain| ≤ 1');
    assert.ok(Math.abs(score.gain - (score.alternativeScore - score.baselineScore)) < 1e-6, 'gain 必须等于两分数之差');
    assert.ok(Number.isSafeInteger(score.views) && score.views >= 1, '可测题至少有一个可用视角');
    assert.equal(typeof score.reason, 'string');
    assert.equal(score.supported, score.reason === 'supported');
  }
  // 同一份基线的规划必须确定：两份同参题（正序与镜像）因此共享同一 setId 与题序。
  assert.equal(JSON.stringify(plan({ maxTasks: 4, verifyPair: true })), JSON.stringify(pair), '同一份基线两次规划必须逐字节相同');
});
