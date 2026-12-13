// test/photo-choice-paired-questions.test.mjs
//
// Phase 17-F 角色 C：双向复核题的装配与答题编译。
//   · 同一批可测候选出一份正序题与一份镜像题，两份 setId 相同、A 在左 B 在右、? 不变；
//   · 只有「两侧都指向替换 + 照片证据有正增益」才产出 local-surfaces v2；
//   · 相同字母（= 镜像下指向相反方案）不算通过，缺证据/非法分数绝不默认为支持；
//   · 公开题面与普通 feasible 同形，统计只有计数，不含单题评分或基线。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  assemblePairedTasks, compilePairedAnswers, pairSetId, PAIRED_MODE,
} from '../src/core/convert/choices/paired-questions.js';
import {
  assembleFeasibleTasks, compileFeasibleAnswers, FEASIBLE_FORMAT, FEASIBLE_MODE, FEASIBLE_VERSION,
} from '../src/core/convert/choices/feasible-questions.js';
import { createPhotoChoicesTool } from '../src/mcp/photo-choices.js';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url));
const manifest = JSON.parse(read('bench/fixtures/cottage.bench.photos.json'));
const photos = manifest.photos.slice(0, 5).map(({ id, file, azimuth, elevation, roll }) => ({
  id, azimuth, elevation, roll, sha256: createHash('sha256').update(read(`bench/fixtures/cottage-photos/${file}`)).digest('hex'),
}));
const dims = { xStuds: 8, yPlates: 29, zStuds: 8 };

const view = (photo, i = 0) => ({
  photoId: photo.id, rectNorm: [0.1 + 0.05 * i, 0.1, 0.2, 0.2], targetRectNorm: [0.12 + 0.05 * i, 0.12, 0.1, 0.1],
  az: photo.azimuth, el: photo.elevation, roll: photo.roll,
});
const candidateAt = (i, overrides = {}) => ({
  region: { x: i % 8, y: [10, 11], z: Math.floor(i / 8) },
  views: [view(photos[i % 4], i)],
  original: { kind: 'box', parts: [{ part: '3001', color: 15, at: [i % 8, 10, Math.floor(i / 8)], rot: 0, step: 1 }] },
  alternative: { kind: 'plate', parts: [{ part: '3020', color: 15, at: [i % 8, 10, Math.floor(i / 8)], rot: 0, step: 1 }] },
  ...overrides,
});
/** 一轮真实证据的合法形状：两个分数在 [0,1]，gain 就是两者之差。 */
const score = (baseline, alternative, extra = {}) => ({
  measurable: true, supported: true, baselineScore: baseline, alternativeScore: alternative,
  gain: alternative - baseline, views: 1, reason: 'pair', ...extra,
});
const candidates = (n = 3) => Array.from({ length: n }, (_, i) => candidateAt(i));
const assemble = (overrides = {}) => assemblePairedTasks({
  candidates: candidates(), evidenceScores: [score(0.3, 0.8), score(0.5, 0.55), score(0.4, 0.9)],
  dims, photos, maxTasks: 6, ...overrides,
});
const sideLetter = (task, side) => task.options.find((option) => option.side === side).id;
/** 镜像题面里同一真实方案的字母。 */
const flip = (letter) => (letter === '?' ? '?' : letter === 'A' ? 'B' : 'A');

test('两份镜像题共用同一 setId：A 在左、B 在右、? 不变，私有题集与方向无关', () => {
  const forward = assemble();
  const backward = assemble({ reverse: true });
  assert.equal(forward.ok, true, forward.error);
  assert.equal(backward.setId, forward.setId, '两个方向必须得到同一个 setId');
  // 私有题集是正序的那一份，两个方向逐字段相同（JSON 可往返）。
  assert.deepEqual(backward.privateSet, forward.privateSet);
  assert.equal(forward.privateSet.mode, PAIRED_MODE);
  assert.notEqual(forward.privateSet.mode, FEASIBLE_MODE, '必须与普通 feasible 题集隔离');
  assert.deepEqual(JSON.parse(JSON.stringify(forward.privateSet)), forward.privateSet);

  assert.deepEqual(forward.publicSet.tasks.map((t) => t.taskId), ['Q1', 'Q2', 'Q3']);
  for (const [i, task] of forward.publicSet.tasks.entries()) {
    const mirror = backward.publicSet.tasks[i];
    assert.equal(mirror.taskId, task.taskId);
    assert.deepEqual(task.options.map((o) => o.id), ['A', 'B', '?']);
    assert.deepEqual(mirror.options.map((o) => o.id), ['A', 'B', '?']);
    assert.deepEqual(mirror.options[0].kind, task.options[1].kind, '镜像题把 B 的内容放到 A 位');
    assert.deepEqual(mirror.options[1].kind, task.options[0].kind);
    assert.deepEqual(mirror.options[2], task.options[2], '? 不变');
    assert.deepEqual(mirror.views, task.views, '视角不随镜像改变');
    // 图版与公开内容同步：渲染任务的两侧同样对换，? 不带几何。
    assert.deepEqual(forward.renderTasks[i].options[0].parts, forward.privateSet.tasks[i].options[0].parts);
    assert.deepEqual(backward.renderTasks[i].options[0].parts, forward.renderTasks[i].options[1].parts);
    assert.deepEqual(backward.renderTasks[i].options[2], { id: '?', kind: null });
  }
  // 公开题面不泄露身份、评分或三维：只有 taskId / views / options。
  for (const task of [...forward.publicSet.tasks, ...backward.publicSet.tasks]) {
    assert.deepEqual(Object.keys(task).sort(), ['options', 'taskId', 'views']);
    assert.deepEqual(Object.keys(task.views[0]).sort(), ['photoId', 'rectNorm']);
    assert.doesNotMatch(JSON.stringify(task), /"(?:original|alternative|parts|region|baselineScore|alternativeScore|gain|supported|measurable)":/);
  }
  assert.deepEqual(Object.keys(forward.publicSet).sort(), ['format', 'mode', 'setId', 'tasks', 'version']);
});

test('缺证据、错序与非法分数都不算支持：没有可测差异就不出题', () => {
  const missing = assemble({ evidenceScores: undefined });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'choice-no-measurable-options');
  assert.ok(missing.warnings.some((w) => w.code === 'choice-pair-evidence-unavailable'));

  const misaligned = assemble({ evidenceScores: [score(0.3, 0.8)] });
  assert.equal(misaligned.code, 'choice-no-measurable-options', '长度不对齐时不得按下标猜证据');

  const bad = [
    { ...score(0.3, 0.8), gain: 0.9 },                        // gain 与两分数不一致
    { ...score(0.3, 0.8), baselineScore: 1.4 },               // 越界
    { ...score(0.3, 0.8), alternativeScore: Number.NaN },     // 非有限
    { ...score(0.3, 0.8), measurable: 'yes' },                // 类型不对
    { ...score(0.3, 0.8), views: -1 },                        // 非法视角数
    { ...score(0.3, 0.8), views: 0 },                         // 声称可测却没有视角
    { measurable: false, supported: true, baselineScore: 0.4, alternativeScore: 0.4, gain: 0, views: 1 },
  ];
  for (const evidence of bad) {
    const result = assemble({ evidenceScores: [evidence, score(0.5, 0.6), score(0.4, 0.9)] });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.publicSet.tasks.length, 2, `非法证据的候选不得出题：${JSON.stringify(evidence)}`);
    assert.equal(result.pairStats.measurable, 2);
  }
  // 全部不可测（measurable:false）也是无题，而不是「按 0 分算」。
  const flat = assemble({ evidenceScores: [
    { measurable: false, supported: false, baselineScore: 0.5, alternativeScore: 0.5, gain: 0, views: 1 },
  ] });
  assert.equal(flat.code, 'choice-no-measurable-options');
  // measurable:true 但 views:0 也是坏记录：不能只因为带了个布尔值就算可测。
  const noView = assemble({ evidenceScores: [score(0.3, 0.8, { views: 0 })] });
  assert.equal(noView.code, 'choice-no-measurable-options');
});

test('stats 保留 B 的候选池计数：装配阶段丢掉重叠题后 measurable/improving 不缩水', () => {
  // 两个候选都证据可测，但区域重叠 → assembleFeasibleTasks 只能留下一题。
  const overlap = [candidateAt(0), candidateAt(0, { region: { x: 0, y: [10, 11], z: 0 } })];
  const assembled = assemble({ candidates: overlap, evidenceScores: [score(0.3, 0.8), score(0.4, 0.9)] });
  assert.equal(assembled.ok, true, assembled.error);
  assert.equal(assembled.publicSet.tasks.length, 1, '重叠区域只保留一题');
  assert.deepEqual(assembled.pairStats, { measurable: 2, improving: 2 }, '计数是候选池，不是展示数');
  // improving 按 supported 计，不要求 gain 为正。
  const control = assemble({ candidates: [candidateAt(0)], evidenceScores: [score(0.5, 0.6, { supported: false })] });
  assert.deepEqual(control.pairStats, { measurable: 1, improving: 0 });
});

test('两侧都指向替换且证据有正增益才产出 v2，置信度取较小值，review 按题序', () => {
  const assembled = assemble();
  const [q1, q2, q3] = assembled.privateSet.tasks;
  const answers = [
    { taskId: q1.taskId, optionId: sideLetter(q1, 'alternative'), confidence: 0.9 },
    { taskId: q2.taskId, optionId: sideLetter(q2, 'alternative'), confidence: 0.6 },
    { taskId: q3.taskId, optionId: sideLetter(q3, 'alternative'), confidence: 0.8 },
  ];
  const reverseAnswers = answers.map((answer) => ({
    taskId: answer.taskId, confidence: answer.confidence, optionId: flip(answer.optionId),
  }));
  const compiled = compilePairedAnswers({ privateSet: assembled.privateSet, setId: assembled.setId, answers, reverseAnswers });
  assert.equal(compiled.ok, true, compiled.error);
  assert.equal(compiled.mode, 'feasible');
  assert.equal(compiled.setId, assembled.setId);
  assert.deepEqual(compiled.kept, []);
  assert.deepEqual(compiled.skipped, []);
  assert.deepEqual(compiled.observations.surfaces.map((s) => [s.id, s.kind, s.confidence]),
    [[q1.taskId, 'plate', 0.9], [q2.taskId, 'plate', 0.6], [q3.taskId, 'plate', 0.8]]);
  assert.deepEqual(compiled.observations.surfaces[0].region, q1.region);
  assert.equal(compiled.observations.scope, 'local-surfaces');
  assert.equal(compiled.observations.version, '2.0');

  assert.deepEqual(compiled.review.map((row) => [row.taskId, row.reason]), [
    [q1.taskId, 'replace'], [q2.taskId, 'replace'], [q3.taskId, 'replace'],
  ]);
  assert.deepEqual(Object.keys(compiled.review[0]).sort(), ['alternativeScore', 'baselineScore', 'gain', 'reason', 'taskId', 'views']);
  assert.deepEqual(compiled.review[1].taskId, q2.taskId);
  assert.equal(compiled.review[1].reason, 'replace');
  assert.deepEqual([compiled.review[1].baselineScore, compiled.review[1].alternativeScore, compiled.review[1].views], [0.5, 0.55, 1]);
  assert.ok(Math.abs(compiled.review[1].gain - 0.05) < 1e-9);

  // JSON 往返后仍可编译，且不改动输入。
  const roundTrip = JSON.parse(JSON.stringify(assembled.privateSet));
  const before = structuredClone(assembled.privateSet);
  assert.equal(compilePairedAnswers({ privateSet: roundTrip, setId: assembled.setId, answers, reverseAnswers }).ok, true);
  assert.deepEqual(assembled.privateSet, before);
});

test('相同字母不算通过：镜像题同一字母指向相反方案，判分歧且不产出 v2', () => {
  const assembled = assemble({ candidates: [candidateAt(0)], evidenceScores: [score(0.3, 0.8)] });
  const [task] = assembled.privateSet.tasks;
  const alternative = sideLetter(task, 'alternative');
  const same = compilePairedAnswers({
    privateSet: assembled.privateSet, setId: assembled.setId,
    answers: [{ taskId: task.taskId, optionId: alternative, confidence: 0.9 }],
    reverseAnswers: [{ taskId: task.taskId, optionId: alternative, confidence: 0.9 }],
  });
  assert.equal(same.ok, true, same.error);
  assert.equal(same.observations, null);
  assert.deepEqual(same.skipped, [task.taskId]);
  assert.deepEqual(same.review.map((row) => row.reason), ['disagree']);

  // 反过来：两侧都指向原件时是 keep（字母不同，方案相同）。
  const kept = compilePairedAnswers({
    privateSet: assembled.privateSet, setId: assembled.setId,
    answers: [{ taskId: task.taskId, optionId: sideLetter(task, 'original'), confidence: 0.9 }],
    reverseAnswers: [{ taskId: task.taskId, optionId: sideLetter(task, 'alternative'), confidence: 0.9 }],
  });
  assert.deepEqual([kept.kept, kept.skipped, kept.observations], [[task.taskId], [], null]);
  assert.deepEqual(kept.review.map((row) => row.reason), ['keep']);
});

test('置信度、? 与无视觉增益都不得采纳：三种情形都不进 kept、不写盘', () => {
  // 中间一题只是可测但没有正增益（平局），取证会显示对照题：保留原件才有意义。
  const assembled = assemble({ evidenceScores: [score(0.3, 0.8), score(0.5, 0.5, { supported: false }), score(0.2, 0.7)] });
  const [q1, q2, q3] = assembled.privateSet.tasks;
  const second = sideLetter(q2, 'alternative');
  const answers = [
    { taskId: q1.taskId, optionId: sideLetter(q1, 'alternative'), confidence: 0.49 },   // 低置信
    { taskId: q2.taskId, optionId: second, confidence: 0.9 },
    { taskId: q3.taskId, optionId: '?', confidence: 0.9 },
  ];
  const reverseAnswers = [
    { taskId: q1.taskId, optionId: flip(sideLetter(q1, 'alternative')), confidence: 0.9 },
    { taskId: q2.taskId, optionId: flip(second), confidence: 0.9 },
    { taskId: q3.taskId, optionId: '?', confidence: 0.9 },
  ];
  const compiled = compilePairedAnswers({ privateSet: assembled.privateSet, setId: assembled.setId, answers, reverseAnswers });
  assert.equal(compiled.ok, true, compiled.error);
  assert.equal(compiled.observations, null, '没有正增益替换时不得写 v2');
  assert.deepEqual(compiled.kept, [], '两侧选的是替换，没有「保留原件」的结论');
  assert.deepEqual(compiled.skipped, [q1.taskId, q2.taskId, q3.taskId]);
  assert.deepEqual(compiled.review.map((row) => row.reason), ['uncertain', 'no-visual-gain', 'uncertain']);
  assert.deepEqual(compiled.review[1].taskId, q2.taskId);
  assert.equal(compiled.review[1].reason, 'no-visual-gain');
  assert.deepEqual([compiled.review[1].baselineScore, compiled.review[1].alternativeScore, compiled.review[1].gain, compiled.review[1].views], [0.5, 0.5, 0, 1]);

  // 一组少答就整批拒绝：两份答案必须逐题成对，不做部分采纳。
  const partial = compilePairedAnswers({
    privateSet: assembled.privateSet, setId: assembled.setId,
    answers: [{ taskId: q2.taskId, optionId: second, confidence: 0.9 }], reverseAnswers: [],
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.code, 'choice-answer-invalid');
  const uneven = compilePairedAnswers({
    privateSet: assembled.privateSet, setId: assembled.setId,
    answers: [{ taskId: q2.taskId, optionId: second, confidence: 0.9 }],
    reverseAnswers: [{ taskId: q2.taskId, optionId: flip(second), confidence: 0.9 }, { taskId: q1.taskId, optionId: 'A', confidence: 0.9 }],
  });
  assert.equal(uneven.ok, false, '两份答案的 taskId 集合必须完全相同');
});

test('拒绝坏格式、缺一组、重复 ID、越权字段、跨模式与过期 setId，且不改动输入', () => {
  const assembled = assemble();
  const [task] = assembled.privateSet.tasks;
  const valid = [{ taskId: task.taskId, optionId: sideLetter(task, 'alternative') }];
  const ok = [{ taskId: task.taskId, optionId: sideLetter(task, 'original') }];
  const before = structuredClone(assembled.privateSet);
  const reject = (overrides, code = 'choice-answer-invalid') => {
    const result = compilePairedAnswers({ privateSet: assembled.privateSet, setId: assembled.setId, answers: valid, reverseAnswers: ok, ...overrides });
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.equal(result.code, code, JSON.stringify(overrides));
  };
  reject({ reverseAnswers: undefined });
  reject({ reverseAnswers: null });
  reject({ answers: undefined });
  reject({ answers: [] }, 'choice-answer-invalid');
  reject({ answers: valid.map((answer) => ({ ...answer })).concat(valid) });
  reject({ reverseAnswers: ok.concat(ok) });
  reject({ answers: [{ taskId: 'Q9', optionId: 'A' }] });
  reject({ reverseAnswers: [{ taskId: task.taskId, optionId: 'C' }] });
  reject({ answers: [{ taskId: task.taskId, optionId: 'a' }] });
  reject({ answers: [{ taskId: task.taskId }] });
  reject({ answers: [null] });
  reject({ answers: [{ taskId: task.taskId, optionId: 'A', region: { x: 0 } }] });
  reject({ answers: [{ taskId: task.taskId, optionId: 'A', confidence: 1.2 }] });
  reject({ reverseAnswers: [{ taskId: task.taskId, optionId: 'B', confidence: '0.7' }] });
  reject({ extra: true });
  reject({ setId: 'x'.repeat(64) }, 'choice-set-mismatch');
  reject({ setId: undefined }, 'choice-set-mismatch');
  reject({ privateSet: { ...assembled.privateSet, mode: FEASIBLE_MODE } }, 'choice-set-mismatch');
  reject({ privateSet: { ...assembled.privateSet, mode: 'surface' } }, 'choice-set-mismatch');
  reject({ privateSet: { ...assembled.privateSet, version: '2.0' } }, 'choice-set-mismatch');
  assert.deepEqual(assembled.privateSet, before);

  // 跨模式隔离：普通 feasible 题集既不被本编译接受，普通 feasible 编译器也不接受双向题集。
  const plain = assembleFeasibleTasks({ candidates: candidates(), dims, photos, maxTasks: 6 });
  assert.equal(compilePairedAnswers({ privateSet: plain.privateSet, setId: plain.setId, answers: valid, reverseAnswers: ok }).code, 'choice-set-mismatch');
  assert.equal(compileFeasibleAnswers({ privateSet: assembled.privateSet, setId: assembled.setId, answers: valid }).code, 'choice-set-mismatch');
  assert.notEqual(assembled.setId, plain.setId, '双向复核题的 setId 必须与普通 feasible 不同');
  // 统计只有计数，题面里没有实际答案。
  assert.deepEqual(Object.keys(assembled.pairStats).sort(), ['improving', 'measurable']);
  assert.equal(assembled.pairStats.measurable, 3);
  assert.equal(assembled.pairStats.improving, 3);
});

test('题集摘要绑 sourceSetId/题面/证据：篡改证据、重复题号或改私有选项后旧 setId 全部失效', () => {
  const assembled = assemble();
  const [task] = assembled.privateSet.tasks;
  const answers = [{ taskId: task.taskId, optionId: sideLetter(task, 'alternative') }];
  const reverseAnswers = [{ taskId: task.taskId, optionId: flip(answers[0].optionId) }];
  // 未篡改时摘要可原样重算，且等于 setId。
  assert.equal(pairSetId({
    sourceSetId: assembled.privateSet.sourceSetId, tasks: assembled.privateSet.tasks,
    evidence: assembled.privateSet.evidence.map((item) => ({ ...item })),
  }), assembled.setId);
  const reject = (mutate, name) => {
    const privateSet = structuredClone(assembled.privateSet);
    mutate(privateSet);
    const result = compilePairedAnswers({ privateSet, setId: assembled.setId, answers, reverseAnswers });
    assert.equal(result.ok, false, name);
    assert.equal(result.code, 'choice-set-mismatch', name);
  };
  reject((set) => { set.evidence[0].alternativeScore = 0.99; }, '篡改证据分数');
  reject((set) => { set.evidence[0].measurable = false; }, '把证据改成不可测');
  reject((set) => { delete set.evidence[0].taskId; }, '删掉证据的题号绑定');
  reject((set) => { set.evidence.push({ ...set.evidence[0] }); }, '重复题号的证据');
  reject((set) => { set.tasks[1].taskId = set.tasks[0].taskId; }, '重复 taskId 的题');
  reject((set) => { set.tasks[0].options[0].parts[0].part = '3003'; }, '改私有选项的零件');
  reject((set) => { set.tasks[0].options.reverse(); }, '改私有选项的方向');
  reject((set) => { set.tasks[0].region = { x: 1, y: 9, z: 0 }; }, '改私有区域');
  reject((set) => { set.sourceSetId = 'f'.repeat(64); }, '换掉底层 feasible 题集');
  reject((set) => { delete set.sourceSetId; }, '缺 sourceSetId');
  // 换掉 setId 也不行：只认题集自己重算出的那个摘要。
  const forged = structuredClone(assembled.privateSet);
  forged.setId = 'f'.repeat(64);
  assert.equal(compilePairedAnswers({ privateSet: forged, setId: 'f'.repeat(64), answers, reverseAnswers }).code, 'choice-set-mismatch');
  // 原对象未被编译改动。
  assert.deepEqual(JSON.parse(JSON.stringify(assembled.privateSet)), assembled.privateSet);
});

test('MCP 开关：verifyPair 只允许 mode:feasible，reverse 只在出题可用，非法参数先于读盘', async () => {
  const tool = createPhotoChoicesTool({});
  assert.equal(tool.inputSchema.properties.verifyPair.type, 'boolean');
  assert.equal(tool.inputSchema.properties.verifyPair.default, false);
  assert.equal(tool.inputSchema.properties.reverse.type, 'boolean');
  assert.equal(tool.inputSchema.properties.reverseAnswers.type, 'array');
  assert.ok(tool.inputSchema.properties.reverseAnswers.items.properties.confidence);

  const base = { photosPath: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos', dims: '8x8x29' };
  const invalidCode = async (args) => {
    const result = await tool.handler({ ...base, ...args });
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.code, 'choice-answer-invalid', JSON.stringify(args));
  };
  await invalidCode({ mode: 'surface', verifyPair: true });
  await invalidCode({ verifyPair: true });                                   // 省略 mode 即 surface
  await invalidCode({ mode: 'feasible', verifyPair: true, reverse: true, setId: 'x'.repeat(64), answers: [] });
  await invalidCode({ mode: 'feasible', verifyPair: true, setId: 'x'.repeat(64), answers: [] }); // 缺 reverseAnswers
  await invalidCode({ mode: 'feasible', reverse: true });                    // 无 verifyPair
  await invalidCode({ mode: 'feasible', verifyPair: 'yes' });
  await invalidCode({ mode: 'feasible', reverse: 'yes' });
  await invalidCode({ mode: 'feasible', reverseAnswers: [] });
  await invalidCode({ mode: 'feasible', verifyPair: false, setId: 'x'.repeat(64), answers: [], reverseAnswers: [] });

  // 旧模式完全不受影响：未传 verifyPair 时选项与 setId 与显式 false 一致。
  const legacy = createPhotoChoicesTool({});
  assert.equal(legacy.inputSchema.properties.mode.enum.join(','), 'surface,feasible');
});
