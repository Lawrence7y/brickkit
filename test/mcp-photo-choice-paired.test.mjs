// test/mcp-photo-choice-paired.test.mjs
//
// Phase 17-F 角色 D：`photo_choices(mode:'feasible', verifyPair:true)` 双向复核的集成回归。
//
// 契约（只验接口与真实产物，不预设哪一侧是基线）：
//   · verifyPair / reverse 是可选开关，reverse 只在出题可用；未传或 false 与旧可行题逐字段一致。
//   · 两次出题同一 setId、同一 taskId 与 views，A/B 内容对换而字母与 `?` 不动，对照图同步。
//   · 答题要同时交 answers 与 reverseAnswers，字母各按眼前题面读；两份有效且指向同一真实方案才算通过。
//   · review 逐题给出 reason 与可比较分数；只有 replace 产出 v2，没有采纳不写盘。
//   · 真相集合用仓库自带的合成控制照片 `mecha`（五向：正/背/左/右/顶）：A 要求圆/方截面有独立证据后，
//     小屋那套只有正侧平视的图已经只剩不可测候选，本轮用它做「无可测题就整批不出、不写盘」的反例。
//     不伪造照片：分数与 reason 全部来自真实评分，没有正增益时不得声称覆盖 v2。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createMcpServer } from '../src/mcp/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 有可测差异的合成控制照片集。清单自带机位但不带尺寸，`dims` 是**本测试自己声明的**标定
// （与仓库其它用例的 12x6x29 不同）：只用来让未提示基线在这套多视角图上真的产生可测候选，
// 不主张这就是该模型的真实尺寸；照片、机位、目录与评分器一概未改。
const SRC = { photosPath: 'bench/fixtures/mecha.bench.photos.json', dir: 'bench/fixtures/mecha-photos', dims: '10x6x29' };
// 只有正侧平视的屋形图：圆/方截面在这些机位下投影重合，因此没有可测差异。
const SRC_FLAT = { photosPath: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos', dims: '8x8x29' };
const PHOTO_IDS = JSON.parse(fs.readFileSync(path.join(ROOT, SRC.photosPath), 'utf8')).photos.map((p) => p.id);
const TMP = path.join(ROOT, '.tmp', `paired-${process.pid}`);
fs.mkdirSync(TMP, { recursive: true });
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const SERVER = createMcpServer({ rootDir: ROOT }); // 一个实例：目录只读一次
const request = (method, params) => SERVER.handleMessage({ jsonrpc: '2.0', id: 1, method, params });
/** 调一次工具，拆掉 MCP 的图片块；答题与不出图请求都不得回图。 */
async function choices(args) {
  const res = await request('tools/call', { name: 'photo_choices', arguments: args });
  assert.equal(res.error, undefined, res.error?.message);
  const images = res.result.content.filter((block) => block.type === 'image');
  if (args.answers || args.includeImages === false) assert.equal(images.length, 0, '答题与不出图请求不得回图');
  return { ...res.result.structuredContent, images };
}

const PAIR = { ...SRC, mode: 'feasible', verifyPair: true, maxTasks: 2, includeImages: false };
// 同一组参数的旧通路（不带 verifyPair），用来证明配对题集与普通可行题集互不承认。
const PAIR_PLAIN = { ...SRC, mode: 'feasible', maxTasks: 2, includeImages: false };
// 契约以 schema 为准：回包字段集合与 reason 取值都必须落在 schema 声明里。
const SCHEMA = JSON.parse(fs.readFileSync(path.join(ROOT, 'schema/photo-choices.schema.json'), 'utf8')).$defs;
const REASONS = SCHEMA.pairedReviewItem.properties.reason.enum;
const sorted = (list) => [...list].sort();

// 出题只读照片，同一份参数跑一次给下面几个用例共用；失败就是真失败，不跳过。
let cached;
const pairQuiz = () => (cached ??= (async () => {
  const first = await choices({ ...PAIR, includeImages: true });
  assert.equal(first.ok, true, `双向复核出题失败（${first.code}）：${first.error ?? ''}`);
  const second = await choices({ ...PAIR, includeImages: true, reverse: true });
  assert.equal(second.ok, true, `反向出题失败（${second.code}）：${second.error ?? ''}`);
  return { first, second };
})());

/** 按题序核对回包：review 字段与区间、reason 与 kept/skipped/observations 的对应。 */
function checkReview(res, tasks) {
  assert.equal(res.ok, true, res.error);
  assert.equal(res.mode, 'feasible');
  assert.ok(Array.isArray(res.review), '答题后必须返回 review');
  assert.deepEqual(res.review.map((item) => item.taskId), tasks.map((task) => task.taskId), 'review 按题面顺序');
  for (const item of res.review) {
    assert.deepEqual(Object.keys(item).sort(), sorted(SCHEMA.pairedReviewItem.required));
    assert.ok(REASONS.includes(item.reason), `未知 reason：${item.reason}`);
    for (const key of ['baselineScore', 'alternativeScore']) {
      assert.ok(item[key] >= 0 && item[key] <= 1, `${key} 必须在 [0,1]：${item[key]}`);
    }
    assert.ok(Math.abs(item.gain - (item.alternativeScore - item.baselineScore)) < 1e-9, 'gain 必须是两分数之差');
    assert.ok(Number.isInteger(item.views) && item.views >= 0, `views 必须是非负整数：${item.views}`);
  }
  const kept = sorted(res.kept), skipped = sorted(res.skipped);
  const replaced = res.review.filter((item) => item.reason === 'replace').map((item) => item.taskId);
  assert.equal(kept.length + skipped.length + replaced.length, tasks.length, '每题恰好落进一个桶');
  for (const item of res.review) {
    if (item.reason === 'replace') {
      assert.ok(!kept.includes(item.taskId) && !skipped.includes(item.taskId), `${item.taskId} 采纳后不得再进 kept/skipped`);
    } else if (item.reason === 'keep') {
      assert.ok(kept.includes(item.taskId) && !skipped.includes(item.taskId), 'keep 必须进 kept');
    } else {
      assert.ok(skipped.includes(item.taskId) && !kept.includes(item.taskId), `${item.reason} 应进 skipped`);
    }
  }
  return { replaced, kept, skipped };
}

test('verifyPair/reverse/reverseAnswers 是可选开关，错配在读照片与写盘之前拒绝', async () => {
  const { tools } = (await request('tools/list')).result;
  assert.equal(tools.length, 40, '新增开关不得增加工具数量');
  const tool = tools.find((entry) => entry.name === 'photo_choices');
  const { properties, required } = tool.inputSchema;
  assert.deepEqual([...required].sort(), ['dims', 'dir', 'photosPath'], '既有必填参数不变');
  assert.deepEqual({ type: properties.verifyPair.type, default: properties.verifyPair.default }, { type: 'boolean', default: false });
  assert.equal(properties.reverse.type, 'boolean');
  assert.equal(properties.reverseAnswers.type, 'array');

  const outPath = path.join(TMP, 'rejected.json');
  fs.writeFileSync(outPath, 'keep');
  // 类型错配由参数 schema 直接拒（不进工具），所以只收 JSON-RPC 错误，不产出回包。
  for (const [name, patch] of [
    ['verifyPair 非布尔', { verifyPair: 'true' }], ['reverse 非布尔', { reverse: 1 }], ['reverseAnswers 非数组', { reverseAnswers: {} }],
  ]) {
    const res = await request('tools/call', { name: 'photo_choices', arguments: { ...SRC, mode: 'feasible', includeImages: false, ...patch } });
    assert.ok(res.error, `${name}：应由参数 schema 拒绝`);
    assert.equal(res.result, undefined, `${name}：拒绝时不得返回题面`);
  }
  const fakeSetId = 'a'.repeat(64);
  const cases = [
    ['verifyPair 缺 mode', { ...SRC, verifyPair: true, includeImages: false }],
    ['verifyPair 与 surface', { ...SRC, mode: 'surface', verifyPair: true, includeImages: false }],
    ['reverse 没有 verifyPair', { ...SRC, mode: 'feasible', reverse: true, includeImages: false }],
    ['reverseAnswers 没有 verifyPair', { ...SRC, mode: 'feasible', setId: fakeSetId, answers: [], reverseAnswers: [] }],
    ['reverse 答题时提交', { ...SRC, mode: 'feasible', verifyPair: true, reverse: true, setId: fakeSetId, answers: [], reverseAnswers: [] }],
    ['verifyPair 答题缺 reverseAnswers', { ...SRC, mode: 'feasible', verifyPair: true, setId: fakeSetId, answers: [], outPath }],
  ];
  for (const [name, args] of cases) {
    const res = await choices(args);
    assert.equal(res.ok, false, `${name}：必须拒绝`);
    assert.match(String(res.code ?? ''), /^choice-/, `${name}：缺错误码`);
    assert.ok(String(res.error ?? '').trim(), `${name}：缺错误说明`);
    assert.equal(res.review, undefined, `${name}：拒绝时不得返回 review`);
  }
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'keep', '拒绝必须先于写盘');
});

test('两次出题同一 setId，A/B 内容对换而字母与 ? 不动，stats 只多两个可比较计数', async () => {
  const { first: q1, second: q2 } = await pairQuiz();
  assert.deepEqual([q1.format, q1.version, q1.mode], ['brickkit-photo-choices', '3.0', 'feasible'], '公开题面仍是 V3 可行题形状');
  assert.equal(q1.setId, q2.setId, '反转只换展示，setId 必须相同');
  assert.deepEqual(q1.tasks.map((task) => task.taskId), q2.tasks.map((task) => task.taskId), 'taskId 不变');
  assert.ok(q1.tasks.length >= 2 && q1.tasks.length <= PAIR.maxTasks, `有可测差异的图至少要出两道题（实际 ${q1.tasks.length}）`);
  for (const [i, task] of q1.tasks.entries()) {
    const mirror = q2.tasks[i];
    assert.deepEqual(Object.keys(task).sort(), ['options', 'taskId', 'views'], '题面只能有 taskId / views / options');
    assert.deepEqual(task.views, mirror.views, '反转不得改视角');
    assert.deepEqual(task.options.map((option) => option.id), ['A', 'B', '?']);
    assert.deepEqual(mirror.options.map((option) => option.id), ['A', 'B', '?'], 'A 仍在左、B 仍在右');
    assert.notEqual(task.options[0].kind, task.options[1].kind);
    assert.equal(mirror.options[0].kind, task.options[1].kind, '第二份 A 位置换成第一份 B 的内容');
    assert.equal(mirror.options[1].kind, task.options[0].kind);
    assert.deepEqual(mirror.options[2], { id: '?', kind: null, label: '不确定' }, '? 不动');
    for (const option of task.options.slice(0, 2)) {
      assert.deepEqual(Object.keys(option).sort(), ['id', 'kind', 'label'], '选项不得带件号或基线标记');
      assert.ok(['box', 'round', 'plate', 'tile'].includes(option.kind));
    }
    for (const view of task.views) {
      assert.deepEqual(Object.keys(view).sort(), ['photoId', 'rectNorm']);
      assert.ok(PHOTO_IDS.includes(view.photoId), `views.photoId 必须来自本照片集：${view.photoId}`);
    }
    // 图版与公开内容同步：同一题的两次对照图必须不同（候选列对换），且都是真实 PNG。
    const png = (image) => Buffer.from(image.data, 'base64');
    const a = png(q1.images[i]), b = png(q2.images[i]);
    for (const buffer of [a, b]) assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.notDeepEqual(a, b, `第 ${i + 1} 题的镜像图必须把两列内容对换`);
    assert.ok((await loadImage(a)).width > 1);
  }
  assert.equal(q1.images.length, q1.tasks.length, '每题一张对照图，按 tasks 顺序');
  assert.equal(q2.images.length, q2.tasks.length);
  for (const quiz of [q1, q2]) {
    assert.ok(Array.isArray(quiz.warnings));
    assert.deepEqual(Object.keys(quiz.stats).sort(), sorted(Object.keys(SCHEMA.feasibleStats.properties)),
      'stats 只增加 schema 声明过的 measurable 与 improving，不放单题评分');
    const { baselineParts, probed, feasible, measurable, improving } = quiz.stats;
    for (const [key, value] of Object.entries({ baselineParts, probed, feasible, measurable, improving })) {
      assert.ok(Number.isInteger(value) && value >= 0, `stats.${key} 必须是非负整数（实际 ${value}）`);
    }
    assert.ok(baselineParts > 0, '无提示基线必须真的拟合出零件');
    // 计数按探测所得候选池（裁取题数之前）：不可测候选只计数、不出题。
    assert.ok(improving <= measurable && measurable <= feasible && feasible <= probed,
      `应满足 improving ≤ measurable ≤ feasible ≤ probed（实际 ${improving}/${measurable}/${feasible}/${probed}）`);
    assert.ok(measurable >= quiz.tasks.length, '展示的题必须来自可比较候选池');
  }
  // 公开题面与统计都不泄露单题评分、区域或两侧几何。
  assert.doesNotMatch(JSON.stringify([q1, q2].map(({ images, ...rest }) => rest)),
    /"(?:region|original|alternative|parts?|targetRectNorm|az|el|roll|baseline|source|scope|evidence|baselineScore|alternativeScore|gain|supported|review)":/);
});

test('两份指向同一真实方案才生效：replace 产出 v2，其余只记 kept/skipped 且不写盘', async (t) => {
  const { tasks, setId } = (await pairQuiz()).first;
  // 第 1 题两份都选正序的 A，第 2 题都选正序的 B（镜像题面上字母互换），两侧真实方案都覆盖到。
  const ask = (flip = false) => ({
    answers: tasks.map((task, i) => ({ taskId: task.taskId, optionId: (i % 2 === 0) !== flip ? 'A' : 'B', confidence: 0.9 })),
    reverseAnswers: tasks.map((task, i) => ({ taskId: task.taskId, optionId: (i % 2 === 0) !== flip ? 'B' : 'A', confidence: 0.8 })),
  });
  const outPath = path.join(TMP, 'paired-agree.json');
  let res = await choices({ ...PAIR, setId, outPath, ...ask() });
  let buckets = checkReview(res, tasks);
  if (!buckets.replaced.length) {
    // 这一轮选的恰好都是原件：换另一侧再问一次，让替换方向也有机会被检验（不强行要求采纳）。
    res = await choices({ ...PAIR, setId, outPath, ...ask(true) });
    buckets = checkReview(res, tasks);
  }
  if (!buckets.replaced.length) {
    // 真实判定就是「没有带正增益的替换」：仍然逐题交代清楚的断言，不跳过、不伪造采纳。
    assert.equal(res.observations, null, '没有采纳时 observations 必须为 null');
    assert.equal(fs.existsSync(outPath), false, '没有采纳不得写盘');
    assert.deepEqual(res.review.filter((r) => r.reason === 'no-visual-gain' || r.reason === 'keep').length,
      tasks.length, `只有 keep / no-visual-gain 才可能不采纳（实际 ${res.review.map((r) => r.reason).join(',')}）`);
    assert.ok(res.review.every((r) => Number.isFinite(r.baselineScore) && Number.isFinite(r.alternativeScore)),
      '即便不采纳，两个分数仍是真实读数');
    t.diagnostic(`本轮没有带正增益的替换（reason: ${res.review.map((r) => r.reason).join(',')}；gain: ${res.review.map((r) => r.gain.toFixed(3)).join(',')}），v2 分支由下面的条件断言守住`);
    return;
  }
  const { observations } = res;
  assert.equal(res.file, outPath);
  assert.equal(observations.scope, 'local-surfaces');
  assert.equal(observations.version, '2.0');
  assert.equal(observations.surfaces.length, buckets.replaced.length);
  assert.deepEqual(sorted(observations.surfaces.map((surface) => surface.id)), sorted(buckets.replaced));
  for (const surface of observations.surfaces) {
    assert.ok(surface.evidence.length && surface.evidence.every((id) => PHOTO_IDS.includes(id)), 'evidence 只能用本照片集的真实照片');
    assert.ok(surface.confidence <= 0.8 + 1e-9, '置信度取两份答案的较小值');
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), observations, 'outPath 必须保存与回包相同的清单');
});

test('两份指向不同方案判 disagree，选 ? 判 uncertain，都不写盘', async () => {
  const { tasks, setId } = (await pairQuiz()).first;
  const outPath = path.join(TMP, 'paired-disagree.json');
  // 同一字母在镜像题面里指向另一侧，所以 (A, A) 必定分歧；(?, B) 必定不确定。
  const res = await choices({
    ...PAIR, setId, outPath,
    answers: tasks.map((task, i) => ({ taskId: task.taskId, optionId: i === 0 ? 'A' : '?', confidence: 0.9 })),
    reverseAnswers: tasks.map((task, i) => ({ taskId: task.taskId, optionId: i === 0 ? 'A' : 'B', confidence: 0.9 })),
  });
  const { replaced, kept } = checkReview(res, tasks);
  assert.deepEqual(replaced, [], '分歧或不确定不得采纳');
  assert.equal(res.review[0].reason, 'disagree', '同一字母在镜像题面上指向另一侧');
  assert.equal(res.review[1].reason, 'uncertain', '一组选 ? 即不确定');
  assert.deepEqual(kept, [], '这些题既没保留确认也没采纳，应进 skipped');
  assert.deepEqual(sorted(res.skipped), sorted(tasks.map((task) => task.taskId)));
  assert.equal(res.observations, null);
  assert.equal(fs.existsSync(outPath), false, '没有采纳不得写盘');
});

test('缺一组、重复、越权、跨模式与过期 setId 都在写盘前整批拒绝，同题号集合可一起省略', async () => {
  const { tasks, setId } = (await pairQuiz()).first;
  const taskId = tasks[0].taskId;
  const outPath = path.join(TMP, 'paired-strict.json');
  fs.writeFileSync(outPath, 'keep');
  const answers = [{ taskId, optionId: 'A' }];
  const reverseAnswers = [{ taskId, optionId: 'B' }];
  const bad = [
    ['只交一组', { ...PAIR, setId, answers, outPath }, 'choice-answer-invalid'],
    ['重复 taskId', { ...PAIR, setId, answers: [...answers, answers[0]], reverseAnswers, outPath }, 'choice-answer-invalid'],
    ['越权字段', { ...PAIR, setId, answers: [{ ...answers[0], region: { x: 0 } }], reverseAnswers, outPath }, 'choice-answer-invalid'],
    ['选项越界', { ...PAIR, setId, answers: [{ taskId, optionId: 'C' }], reverseAnswers, outPath }, 'choice-answer-invalid'],
    // 两组题数相同却答了不同题号：不属于同一题号集合，同样整批拒绝。
    ['两组题号不同', { ...PAIR, setId, answers, reverseAnswers: [{ taskId: tasks[1].taskId, optionId: 'B' }], outPath }, 'choice-answer-invalid'],
  ];
  for (const [name, args, code] of bad) {
    const res = await choices(args);
    assert.equal(res.ok, false, `${name}：必须拒绝`);
    assert.equal(res.code, code, `${name}：${res.error}`);
    assert.equal(res.review, undefined, `${name}：拒绝时不得返回 review`);
  }
  // 跨模式：配对 setId 不能被普通可行题答题通路认下（两者 setId 与私有模式互不承认）。
  const cross = await choices({ ...PAIR_PLAIN, setId, answers, outPath });
  assert.equal(cross.ok, false, '普通 feasible 不得接受配对题集的 setId');
  assert.equal(cross.code, 'choice-set-mismatch', cross.error);

  // 两组都省略同一道题是允许的：它按未答处理进 skipped，不得整批拒绝。
  const partial = await choices({ ...PAIR, setId, answers: [answers[0]], reverseAnswers: [reverseAnswers[0]] });
  assert.equal(partial.ok, true, `两组都省略同一题时必须接受：${partial.error}`);
  checkReview(partial, tasks); // 省略的题进 skipped，答了的题照常按 reason 分桶
  assert.equal(partial.review[1].reason, 'uncertain', '两组都没答的题按不确定处理');
  assert.ok(partial.skipped.includes(tasks[1].taskId));

  // 过期 setId：同一清单、同一文件名，只改副本照片的一个背景像素。
  const dir = path.join(TMP, 'photos');
  fs.cpSync(path.join(ROOT, SRC.dir), dir, { recursive: true });
  const file = path.join(dir, `${PHOTO_IDS[0]}.png`);
  const image = await loadImage(fs.readFileSync(file));
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  ctx.fillStyle = '#ededed';
  ctx.fillRect(0, 0, 1, 1);
  fs.writeFileSync(file, canvas.toBuffer('image/png'));
  const stale = await choices({ ...PAIR, dir, setId, answers, reverseAnswers, outPath });
  assert.equal(stale.ok, false, '照片变了就不能沿用旧 setId');
  assert.equal(stale.code, 'choice-set-mismatch', stale.error);
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'keep', '所有拒绝都必须先于写盘');
});

test('只有正侧平视的屋形图没有可测差异：整批不出题，也不写盘', async () => {
  const outPath = path.join(TMP, 'cottage-never.json');
  fs.writeFileSync(outPath, 'keep');
  const flat = { ...SRC_FLAT, mode: 'feasible', verifyPair: true, maxTasks: 2, includeImages: false };
  const quiz = await choices(flat);
  assert.equal(quiz.ok, false, '没有可测差异时不得出题');
  assert.equal(quiz.code, 'choice-no-measurable-options', quiz.error);
  assert.equal(quiz.stats.measurable, 0, 'stats 要如实报告 0 个可测候选');
  assert.equal(quiz.stats.improving, 0);
  assert.ok(quiz.stats.probed > 0, '仍然真的探测过一批候选');
  // 即便硬塞一组答案，也在读不到题集时整批拒绝，不写盘。
  const answered = await choices({ ...flat, setId: 'b'.repeat(64), answers: [{ taskId: 'Q1', optionId: 'A' }], reverseAnswers: [{ taskId: 'Q1', optionId: 'B' }], outPath });
  assert.equal(answered.ok, false);
  assert.equal(answered.code, 'choice-no-measurable-options', answered.error);
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'keep', '无可测题不得写盘');
});

test('未传或 verifyPair:false 与旧可行题逐字段一致，答题不返回 review', async () => {
  const args = { ...SRC_FLAT, mode: 'feasible', maxTasks: 1, includeImages: false };
  const legacy = await choices(args);
  assert.equal(legacy.ok, true, legacy.error);
  const off = await choices({ ...args, verifyPair: false });
  assert.deepEqual(off, legacy, 'verifyPair:false 必须与省略逐字段等价');
  assert.deepEqual(Object.keys(legacy.stats).sort(), ['baselineParts', 'feasible', 'probed'], '旧路径的 stats 不新增计数');
  const taskId = legacy.tasks[0].taskId;
  const answered = await choices({ ...args, setId: legacy.setId, answers: [{ taskId, optionId: 'A', confidence: 0.9 }] });
  assert.equal(answered.ok, true, answered.error);
  assert.equal(answered.review, undefined, '普通可行题答题不得返回 review');
  assert.equal(answered.mode, 'feasible');
});
