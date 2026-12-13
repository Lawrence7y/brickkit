import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { mergeCatalogParts } from '../src/core/core.js';
import { buildChoiceSet } from '../src/core/convert/choices/questions.js';
import {
  assembleFeasibleTasks, compileFeasibleAnswers, feasibleOptionOrder,
  FEASIBLE_FORMAT, FEASIBLE_KINDS, FEASIBLE_MODE, FEASIBLE_VERSION,
} from '../src/core/convert/choices/feasible-questions.js';
import { validateObservationSet } from '../src/core/convert/vlm/observation-schema.js';
import { createPhotoChoicesTool } from '../src/mcp/photo-choices.js';
import { gateScaffoldObservations } from '../src/mcp/scaffold-observations.js';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url));
const json = (file) => JSON.parse(read(file));
const manifest = json('bench/fixtures/cottage.bench.photos.json');
const schema = json('schema/photo-choices.schema.json');

// 真实照片字节与机位：摘要只信实际字节，不信清单自报的 sha256。
const photos = manifest.photos.slice(0, 5).map(({ id, file, azimuth, elevation, roll }) => ({
  id, azimuth, elevation, roll, sha256: createHash('sha256').update(read(`bench/fixtures/cottage-photos/${file}`)).digest('hex'),
}));
const dims = { xStuds: 8, yPlates: 29, zStuds: 8 };
const VIEW_FIELDS = ['photoId', 'rectNorm', 'targetRectNorm', 'az', 'el', 'roll'].sort();

const view = (photo, i = 0) => ({
  photoId: photo.id, rectNorm: [0.1 + 0.05 * i, 0.1, 0.2, 0.2], targetRectNorm: [0.12 + 0.05 * i, 0.12, 0.1, 0.1],
  az: photo.azimuth, el: photo.elevation, roll: photo.roll,
});

/** 合成候选：区域彼此不重叠，原件是同层同高的 2×4 砖，替换方案是同位 2×4 薄板。 */
const candidateAt = (i, overrides = {}) => ({
  region: { x: i % 8, y: [10, 11], z: Math.floor(i / 8) },
  views: [view(photos[i % 4], i)],
  original: { kind: 'box', parts: [{ part: '3001', color: 15, at: [i % 8, 10, Math.floor(i / 8)], rot: 0, step: 1 }] },
  alternative: { kind: 'plate', parts: [{ part: '3020', color: 15, at: [i % 8, 10, Math.floor(i / 8)], rot: 0, step: 1 }] },
  ...overrides,
});
const build = (candidates = [candidateAt(0), candidateAt(1), candidateAt(2)], overrides = {}) =>
  assembleFeasibleTasks({ candidates, dims, photos, maxTasks: 6, ...overrides });

/** 公开选项里哪一边是原件：两侧家族固定不同，用 kind 反查即可。 */
const originalOption = (task, kind = 'box') => task.options.find((option) => option.kind === kind);

test('公开题面只有二维视图与 A/B/?，渲染任务才拿到真实几何', () => {
  const assembled = build();
  assert.equal(assembled.ok, true, assembled.error);
  const { publicSet, privateSet, renderTasks } = assembled;
  assert.equal(publicSet.format, FEASIBLE_FORMAT);
  assert.equal(publicSet.version, FEASIBLE_VERSION);
  assert.equal(publicSet.mode, FEASIBLE_MODE);
  assert.match(publicSet.setId, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(publicSet).sort(), ['format', 'mode', 'setId', 'tasks', 'version']);
  assert.equal(publicSet.tasks.length, 3);
  assert.doesNotMatch(JSON.stringify(publicSet), /"(?:region|parts|targetRectNorm|az|el|roll|original|alternative|baseline|evidence)":/);
  for (const [i, task] of publicSet.tasks.entries()) {
    assert.equal(task.taskId, `Q${i + 1}`);
    assert.deepEqual(Object.keys(task).sort(), ['options', 'taskId', 'views']);
    assert.equal(task.views.length, 1);
    assert.deepEqual(Object.keys(task.views[0]).sort(), ['photoId', 'rectNorm']);
    assert.equal(task.options.length, 3);
    assert.deepEqual(task.options.map((option) => option.id), ['A', 'B', '?']);
    assert.deepEqual(task.options.at(-1), { id: '?', kind: null, label: '不确定' });
    for (const option of task.options.slice(0, 2)) {
      assert.deepEqual(Object.keys(option).sort(), ['id', 'kind', 'label']);
      assert.ok(FEASIBLE_KINDS.includes(option.kind));
      assert.match(option.label, /\p{Script=Han}/u);
    }
    // 同一题两个候选必须是不同家族，否则题目没有意义。
    assert.notEqual(task.options[0].kind, task.options[1].kind);
    // 渲染任务保留同一视角的机位与角标，? 不带几何。
    assert.deepEqual(Object.keys(renderTasks[i].views[0]).sort(), VIEW_FIELDS);
    assert.deepEqual(renderTasks[i].views[0].targetRectNorm, privateSet.tasks[i].views[0].targetRectNorm);
    assert.deepEqual(renderTasks[i].options.at(-1), { id: '?', kind: null });
    for (const option of renderTasks[i].options.slice(0, 2)) {
      assert.ok(Array.isArray(option.parts) && option.parts.length);
      assert.deepEqual(Object.keys(option.parts[0]).sort(), ['at', 'color', 'part', 'rot', 'step']);
    }
  }
  // 私有题集自己留 region 与真实坐标零件，公开题面拿不到。
  assert.ok(privateSet.tasks.every((task) => task.region && task.options.every((option) => option.parts.length)));
});

test('A/B 顺序由内容确定性地打散，基线不会固定落在 A', () => {
  const candidates = Array.from({ length: 11 }, (_, i) => candidateAt(i));
  const first = build(candidates);
  const again = build(structuredClone(candidates));
  assert.deepEqual(again, first);
  assert.equal(first.setId, again.setId);
  const orders = new Set();
  for (const [i, task] of first.publicSet.tasks.entries()) {
    // 題号按保留顺序顺排，选项顺序必须等于同一道题的重新计算值。
    const order = feasibleOptionOrder(candidateAt(i), task.taskId);
    assert.ok(order === 'original-first' || order === 'alternative-first');
    orders.add(order);
    assert.equal(originalOption(task).id, order === 'original-first' ? 'A' : 'B');
  }
  assert.deepEqual([...orders].sort(), ['alternative-first', 'original-first']);
  assert.ok(new Set(first.publicSet.tasks.map((task) => originalOption(task).id)).size === 2, '基线必须两种位置都出现过');
  // 内容变了，即使题号不变也会重算（不是按题号固定的）。
  const shifted = feasibleOptionOrder(candidateAt(0, { alternative: { ...candidateAt(0).alternative, parts: [{ part: '3069b', at: [0, 10, 0] }] } }), 'Q1');
  const digests = new Set([shifted, feasibleOptionOrder(candidateAt(0), 'Q1')]);
  assert.equal(digests.size, 2);
});

test('两种顺序下：原件选项只进 kept 且 observations 为 null，替换选项才给 v2，私有题集可 JSON 往返', () => {
  const candidates = Array.from({ length: 8 }, (_, i) => candidateAt(i));
  const assembled = build(candidates);
  const roundTrip = JSON.parse(JSON.stringify(assembled.privateSet));
  assert.deepEqual(roundTrip, assembled.privateSet);
  const seen = new Set();
  for (const task of assembled.publicSet.tasks) {
    const original = originalOption(task, 'box');
    const alternative = originalOption(task, 'plate');
    seen.add(original.id);
    const keptResult = compileFeasibleAnswers({ privateSet: roundTrip, setId: assembled.setId, answers: [{ taskId: task.taskId, optionId: original.id }] });
    assert.equal(keptResult.ok, true, keptResult.error);
    assert.deepEqual(keptResult.kept, [task.taskId]);
    const others = assembled.publicSet.tasks.map((item) => item.taskId).filter((id) => id !== task.taskId);
    assert.deepEqual(keptResult.skipped, others);
    assert.equal(keptResult.observations, null, '保留原件不得输出改变原件的观察');
    const replaced = compileFeasibleAnswers({ privateSet: assembled.privateSet, setId: assembled.setId, answers: [{ taskId: task.taskId, optionId: alternative.id }] });
    assert.equal(replaced.ok, true, replaced.error);
    assert.deepEqual(replaced.kept, []);
    assert.deepEqual(replaced.observations.surfaces.map((s) => [s.id, s.kind]), [[task.taskId, 'plate']]);
    const index = assembled.publicSet.tasks.indexOf(task);
    assert.deepEqual(replaced.observations.surfaces[0].region, assembled.privateSet.tasks[index].region);
  }
  assert.deepEqual([...seen].sort(), ['A', 'B']);
});

test('setId 绑定 mode、真实字节、机位、尺寸、题数与私有基线/替换内容', () => {
  const base = build();
  const reordered = photos.toReversed().map((photo) => ({ ...photo, sha256: photo.sha256.toUpperCase(), note: '备注' }));
  assert.equal(build(undefined, { photos: reordered }).setId, base.setId);
  assert.deepEqual(build(undefined, { dims: { yPlates: 29, xStuds: 8, zStuds: 8 } }).setId, base.setId);

  const variants = [
    { photos: photos.with(0, { ...photos[0], sha256: photos[1].sha256 }) },
    { photos: photos.with(0, { ...photos[0], roll: 90 }) },
    { dims: { ...dims, yPlates: 30 } },
    { maxTasks: 2 },
    { candidates: [candidateAt(0, { region: { x: 1, y: [10, 11], z: 0 } }), candidateAt(1), candidateAt(2)] },
    { candidates: [candidateAt(0, { views: [{ ...view(photos[0]), rectNorm: [0.2, 0.1, 0.2, 0.2] }] }), candidateAt(1), candidateAt(2)] },
    { candidates: [candidateAt(0, { alternative: { kind: 'tile', parts: [{ part: '3069b', color: 15, at: [0, 10, 0], rot: 0, step: 1 }] } }), candidateAt(1), candidateAt(2)] },
    { candidates: [candidateAt(0, { original: { kind: 'box', parts: [{ part: '3001', color: 1, at: [0, 10, 0], rot: 0, step: 1 }] } }), candidateAt(1), candidateAt(2)] },
  ];
  for (const variant of variants) {
    const changed = build(variant.candidates, variant);
    assert.equal(changed.ok, true, changed.error);
    assert.notEqual(changed.setId, base.setId, JSON.stringify(Object.keys(variant)));
    assert.equal(compileFeasibleAnswers({ privateSet: changed.privateSet, setId: base.setId, answers: [] }).code, 'choice-set-mismatch');
  }
});

test('跨模式 setId 不通用：V3 家族选择题与可行替换题互不承认', () => {
  const curated = json('catalog/parts.json').parts;
  const catalog = { curated, parts: mergeCatalogParts(json('catalog/parts-ldraw.json').parts, curated) };
  const legacy = buildChoiceSet({
    regions: [{
      region: { x: [1, 2], y: [20, 21], z: [1, 2] },
      views: [{ photoId: photos[0].id, rectNorm: [0.1, 0.1, 0.3, 0.3] }], suggestedKinds: ['box'],
    }],
    photos, dims, catalog,
  });
  const assembled = build();
  assert.notEqual(legacy.setId, assembled.setId);
  assert.equal(compileFeasibleAnswers({ privateSet: legacy, setId: legacy.setId, answers: [] }).code, 'choice-set-mismatch');
  assert.equal(compileFeasibleAnswers({
    privateSet: { ...assembled.privateSet, mode: 'surface' }, setId: assembled.setId, answers: [],
  }).code, 'choice-set-mismatch');
});

test('保留原件只进 kept，替换才编译 local-surfaces v2，? 与低置信度都跳过', () => {
  const assembled = build();
  const [q1, q2, q3] = assembled.publicSet.tasks;
  const keepId = originalOption(q1).id;
  const replaceId = q2.options.find((option) => option.kind === 'plate').id;
  const answers = [
    { taskId: q1.taskId, optionId: keepId },
    { taskId: q2.taskId, optionId: replaceId, confidence: 0.6 },
    { taskId: q3.taskId, optionId: '?' },
  ];
  const compiled = compileFeasibleAnswers({ privateSet: assembled.privateSet, setId: assembled.setId, answers });
  assert.equal(compiled.ok, true, compiled.error);
  assert.equal(compiled.mode, 'feasible');
  assert.equal(compiled.setId, assembled.setId);
  assert.deepEqual(compiled.kept, [q1.taskId]);
  assert.deepEqual(compiled.skipped, [q3.taskId]);
  assert.deepEqual(Object.keys(compiled).sort(), ['kept', 'mode', 'observations', 'ok', 'setId', 'skipped']);
  assert.deepEqual(compiled.observations, {
    format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces',
    photos: [{ id: q2.views[0].photoId }],
    surfaces: [{
      id: q2.taskId, kind: 'plate', confidence: 0.6,
      region: assembled.privateSet.tasks[1].region,
      evidence: q2.views.map((v) => v.photoId),
    }],
  });
  assert.deepEqual(validateObservationSet(compiled.observations), { ok: true, version: 2, errors: [], warnings: [] });
  // 可直接用原照片 + 同 dims 交给 scaffold_generate 的 localSearch 通道。
  const gate = gateScaffoldObservations(
    { partAccurate: true, localSearch: true, dims: '8x8x29', observations: compiled.observations },
    { photos: manifest.photos }, { dims },
  );
  assert.equal(gate.ok, true, gate.error);
  assert.equal(gate.report.version, 2);
  assert.equal(gate.report.priors.surfaceHints, 1);
  assert.deepEqual(gate.report.sections, { surfaces: 1, cavities: 0, assemblies: 0, inventory: 0 });

  // 全部保留 / 全部不确定：无替换 => observations:null，绝不把保留写成观察。
  const allKept = compileFeasibleAnswers({
    privateSet: assembled.privateSet, setId: assembled.setId,
    answers: assembled.publicSet.tasks.map((task) => ({ taskId: task.taskId, optionId: originalOption(task).id })),
  });
  assert.equal(allKept.ok, true, allKept.error);
  assert.equal(allKept.observations, null);
  assert.deepEqual(allKept.kept, assembled.publicSet.tasks.map((task) => task.taskId));
  assert.deepEqual(allKept.skipped, []);

  const unsure = compileFeasibleAnswers({
    privateSet: assembled.privateSet, setId: assembled.setId,
    answers: assembled.publicSet.tasks.map((task) => ({ taskId: task.taskId, optionId: '?' })),
  });
  assert.deepEqual(unsure.observations, null);
  assert.deepEqual(unsure.kept, []);
  assert.deepEqual(unsure.skipped, assembled.publicSet.tasks.map((task) => task.taskId));

  // 置信度低于 0.5（显式或默认 0.7 都不例外）按跳过处理。
  const low = [q1.taskId, q2.taskId].map((taskId) => ({ taskId, optionId: 'A', confidence: 0.49 }));
  assert.deepEqual(compileFeasibleAnswers({ privateSet: assembled.privateSet, setId: assembled.setId, answers: low }).skipped,
    [q1.taskId, q2.taskId, q3.taskId]);
});

test('拒绝未知、重复、越权答案与错误 setId，且不改动输入', () => {
  const assembled = build();
  const [q1, q2] = assembled.publicSet.tasks;
  const valid = { taskId: q1.taskId, optionId: originalOption(q1).id };
  const compile = (answers, overrides = {}) => compileFeasibleAnswers({
    privateSet: assembled.privateSet, setId: assembled.setId, answers, ...overrides,
  });
  const before = structuredClone(assembled.privateSet);
  const rejected = [
    [valid, { ...valid }],
    [valid, { taskId: 'Q9', optionId: 'A' }],
    [valid, { taskId: q2.taskId, optionId: 'C' }],
    [valid, { taskId: q2.taskId, optionId: 'D' }],
    [valid, { taskId: q2.taskId, optionId: 'a' }],
    [null],
    [{ optionId: 'A' }],
    [valid, { ...valid, region: { x: 0 } }],
    [valid, { ...valid, kind: 'box' }],
    [valid, { ...valid, photoId: photos[0].id }],
    [valid, { ...valid, confidence: 1.01 }],
    [valid, { ...valid, confidence: -0.01 }],
    [valid, { ...valid, confidence: '0.7' }],
    [valid, { ...valid, confidence: NaN }],
  ];
  for (const answers of rejected) {
    const copy = structuredClone(answers);
    const result = compile(answers);
    assert.equal(result.ok, false, JSON.stringify(answers));
    assert.equal(result.code, 'choice-answer-invalid');
    assert.deepEqual(answers, copy);
  }
  for (const overrides of [{ setId: 'other' }, { setId: undefined }, { privateSet: null }, { extra: true }]) {
    const result = compile([valid], overrides);
    assert.equal(result.ok, false);
    assert.ok(['choice-answer-invalid', 'choice-set-mismatch'].includes(result.code));
  }
  assert.equal(compileChoiceSetAnswers(assembled, [valid]), 'ok');
  assert.deepEqual(assembled.privateSet, before);
});

// 答案编译只读私有题集：一次成功作答不得改动后续调用看到的输入。
function compileChoiceSetAnswers(assembled, answers) {
  return compileFeasibleAnswers({ privateSet: assembled.privateSet, setId: assembled.setId, answers }).ok === true
    ? 'ok' : 'rejected';
}

test('不合法候选逐条跳过并给警告，不靠放宽条件补题数', () => {
  const invalid = [
    candidateAt(0, { region: { x: 0, y: [11, 12], z: 0 } }),                 // 与第 1 题区域相交
    candidateAt(2, { region: { x: 9, y: [10, 11], z: 0 } }),                 // 越界
    candidateAt(3, { original: { kind: 'box', parts: [{ part: '3001', at: [3, 10, 0] }] }, alternative: { kind: 'box', parts: [{ part: '3001', at: [3, 11, 0] }] } }),  // 两侧同家族
    candidateAt(4, { views: [{ photoId: photos[0].id, rectNorm: [0.1, 0.1, 0.2, 0.2], targetRectNorm: undefined, az: 0, el: 0, roll: 0 }] }),  // 缺角标框
    candidateAt(5, { views: [{ photoId: 'missing', rectNorm: [0.1, 0.1, 0.2, 0.2], targetRectNorm: [0.12, 0.12, 0.1, 0.1], az: 0, el: 0, roll: 0 }] }),
    candidateAt(6, { views: [{ ...view(photos[0]), rectNorm: [0.05, 0.05, 1.2, 0.2] }] }),  // 矩形越出画面
    candidateAt(7, { alternative: { kind: 'slope', parts: [{ part: '3040', at: [7, 10, 0] }] } }), // 非普通件
    candidateAt(0),                                                          // 重复使用同一原件/同一区域
    'not-a-candidate',
  ];
  const assembled = build([candidateAt(0), ...invalid]);
  assert.equal(assembled.ok, true, assembled.error);
  assert.equal(assembled.publicSet.tasks.length, 1, '只保留唯一合格题，不补题数');
  const { warnings } = assembled;
  assert.equal(warnings.length, invalid.length);
  assert.ok(warnings.every((w) => w.code === 'choice-feasible-candidate-invalid'));
  assert.match(warnings[0].msg, /重叠/);
  assert.match(warnings.find((w) => /region/.test(w.msg))?.msg ?? '', /region/);
  assert.match(warnings.find((w) => /普通件/.test(w.msg))?.msg ?? '', /普通件/);

  // 没有任何一条完整合格：明确报无可行题，不靠放宽边界凑数。
  const none = build(invalid.filter((_, i) => i !== 0 && i !== 7));
  assert.equal(none.ok, false);
  assert.equal(none.code, 'choice-no-feasible-options');
  assert.ok(none.warnings.length > 0);

  const capped = build(Array.from({ length: 11 }, (_, i) => candidateAt(i)), { maxTasks: 3 });
  assert.equal(capped.publicSet.tasks.length, 3);
  assert.deepEqual(capped.publicSet.tasks.map((task) => task.taskId), ['Q1', 'Q2', 'Q3']);
});

test('photo_choices 声明 mode 取值，非法 mode 与共享输入保护先于昂贵拟合', async () => {
  const tool = createPhotoChoicesTool({});
  assert.deepEqual(tool.inputSchema.properties.mode.enum, ['surface', 'feasible']);
  assert.equal(tool.inputSchema.properties.mode.default, 'surface');
  const base = { photosPath: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos', dims: '8x8x29' };
  for (const mode of ['feasibe', 'FEASIBLE', 1, null]) {
    const result = await tool.handler({ ...base, mode });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'choice-mode-invalid');
  }
  const badDims = await tool.handler({ ...base, dims: '8x8', mode: 'feasible' });
  assert.equal(badDims.code, 'choice-dims-invalid');
  const budget = await tool.handler({ ...base, dims: '64x64x64', mode: 'feasible' });
  assert.equal(budget.code, 'choice-budget-exceeded');
  const orphanAnswer = await tool.handler({ ...base, mode: 'feasible', answers: [{ taskId: 'Q1', optionId: 'A' }] });
  assert.equal(orphanAnswer.code, 'choice-answer-invalid');
  const orphanSetId = await tool.handler({ ...base, mode: 'feasible', setId: 'x'.repeat(64) });
  assert.equal(orphanSetId.code, 'choice-answer-invalid');
  const outAtAsk = await tool.handler({ ...base, mode: 'feasible', outPath: 'out/x.json' });
  assert.equal(outAtAsk.code, 'choice-answer-invalid');
});

// ── 下面是一个只覆盖本仓库 schema 用到的 JSON Schema 子集的校验器 ────────────────
// 仓库不提供 ajv，也不允许装依赖；这里用结构化断言代替直接读 defs，能真正区分
// 「新题面/旧题面都合法」与「夹带私有字段被拒」。
const stable = (value) => (value === null || typeof value !== 'object'
  ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(stable).join(',')}]`
    : `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`);

function schemaErrors(doc, node, path = '$') {
  const errors = [];
  const fail = (msg) => errors.push(`${path}: ${msg}`);
  if (node.$ref) return schemaErrors(doc, node.$ref.slice(2).split('/').reduce((acc, key) => acc[key], schema), path);
  if ('const' in node && stable(doc) !== stable(node.const)) return [`${path}: 应为常量 ${stable(node.const)}`];
  if (Array.isArray(node.enum) && !node.enum.some((item) => stable(item) === stable(doc))) fail(`应为 ${node.enum.join('|')} 之一`);
  const kind = doc === null ? 'null' : Array.isArray(doc) ? 'array' : typeof doc;
  if (node.type && (node.type === 'integer' ? !Number.isInteger(doc) : kind !== node.type)) fail(`应为 ${node.type}，实际 ${kind}`);
  if (node.not && schemaErrors(doc, node.not, path).length === 0) fail('命中了 not');
  for (const sub of node.allOf ?? []) errors.push(...schemaErrors(doc, sub, path));
  if (node.anyOf && !node.anyOf.some((sub) => schemaErrors(doc, sub, path).length === 0)) fail('anyOf 全部分支都不匹配');
  if (node.oneOf) {
    const hits = node.oneOf.filter((sub) => schemaErrors(doc, sub, path).length === 0).length;
    if (hits !== 1) fail(`oneOf 命中 ${hits} 个分支`);
  }
  if (node.if) errors.push(...schemaErrors(doc, schemaErrors(doc, node.if, path).length === 0 ? node.then ?? {} : node.else ?? {}, path));
  if (kind === 'string') {
    if (node.minLength != null && doc.length < node.minLength) fail('过短');
    if (node.pattern && !new RegExp(node.pattern).test(doc)) fail(`不匹配 ${node.pattern}`);
  }
  if (kind === 'number') {
    if (node.minimum != null && doc < node.minimum) fail('小于 minimum');
    if (node.maximum != null && doc > node.maximum) fail('大于 maximum');
    if (node.exclusiveMinimum != null && doc <= node.exclusiveMinimum) fail('不大于 exclusiveMinimum');
    if (node.exclusiveMaximum != null && doc >= node.exclusiveMaximum) fail('不小于 exclusiveMaximum');
  }
  if (kind === 'object') {
    for (const key of node.required ?? []) if (!(key in doc)) fail(`缺少必填 ${key}`);
    for (const [key, deps] of Object.entries(node.dependentRequired ?? {})) {
      if (key in doc) for (const dep of deps) if (!(dep in doc)) fail(`${key} 依赖 ${dep}`);
    }
    const properties = node.properties ?? {};
    const patterns = Object.entries(node.patternProperties ?? {});
    for (const [key, value] of Object.entries(doc)) {
      let matched = false;
      if (Object.hasOwn(properties, key)) {
        matched = true;
        errors.push(...schemaErrors(value, properties[key], `${path}.${key}`));
      }
      for (const [pattern, sub] of patterns) {
        if (!new RegExp(pattern).test(key)) continue;
        matched = true;
        errors.push(...schemaErrors(value, sub, `${path}.${key}`));
      }
      if (matched) continue;
      if (node.additionalProperties === false) fail(`不允许的字段 ${key}`);
      else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        errors.push(...schemaErrors(value, node.additionalProperties, `${path}.${key}`));
      }
    }
  }
  if (kind === 'array') {
    if (node.minItems != null && doc.length < node.minItems) fail('项数过少');
    if (node.maxItems != null && doc.length > node.maxItems) fail('项数过多');
    if (node.uniqueItems && new Set(doc.map(stable)).size !== doc.length) fail('有重复项');
    for (const [i, sub] of (node.prefixItems ?? []).entries()) if (i < doc.length) errors.push(...schemaErrors(doc[i], sub, `${path}[${i}]`));
    const start = (node.prefixItems ?? []).length;
    if (node.items === false && doc.length > start) fail(`不允许第 ${start} 项之后的内容`);
    if (node.items && typeof node.items === 'object') {
      for (let i = start; i < doc.length; i++) errors.push(...schemaErrors(doc[i], node.items, `${path}[${i}]`));
    }
    if (node.contains) {
      const hits = doc.filter((item) => schemaErrors(item, node.contains, path).length === 0).length;
      if (node.minContains != null && hits < node.minContains) fail('contains 项过少');
      if (node.maxContains != null && hits > node.maxContains) fail('contains 项过多');
    }
  }
  return errors;
}
const accepts = (doc) => schemaErrors(doc, schema).length === 0;

test('V3 schema 同时接受新题面与旧题面，拒绝私有字段与越权选项', () => {
  const feasible = {
    ok: true, format: 'brickkit-photo-choices', version: '3.0', mode: 'feasible',
    setId: build().setId, dims: '8x8x29', warnings: [{ code: 'skipped', msg: '已跳过重复视角' }],
    stats: { baselineParts: 38, probed: 12, feasible: 3 }, tasks: build().publicSet.tasks,
  };
  assert.deepEqual(schemaErrors(feasible, schema), []);
  const legacySet = buildChoiceSet({
    regions: [{
      region: { x: [1, 2], y: [20, 21], z: [1, 2] },
      views: [{ photoId: photos[0].id, rectNorm: [0.1, 0.1, 0.3, 0.3] }], suggestedKinds: ['box'],
    }],
    photos, dims, catalog: { curated: json('catalog/parts.json').parts, parts: mergeCatalogParts(json('catalog/parts-ldraw.json').parts, json('catalog/parts.json').parts) },
  });
  const legacy = {
    ok: true, dims: '8x8x29', warnings: [], format: legacySet.format, version: legacySet.version,
    setId: legacySet.setId, tasks: legacySet.tasks.map(({ region, ...task }) => task),
  };
  assert.deepEqual(schemaErrors(legacy, schema), []);
  // 省略 mode 的旧题面同样合法。
  assert.equal(accepts({ ...legacy, mode: 'surface' }), true);
  assert.equal(accepts({ format: legacySet.format, version: legacySet.version, setId: legacySet.setId, tasks: legacy.tasks }), true);

  const rejected = [
    // 私有几何/身份字段
    { ...feasible, tasks: feasible.tasks.map((task, i) => (i ? task : { ...task, region: { x: 0 } })) },
    { ...feasible, tasks: feasible.tasks.map((task, i) => (i ? task : { ...task, original: 'baseline' })) },
    { ...feasible, baseline: true },
    { ...feasible, tasks: feasible.tasks.map((task, i) => (i ? task : {
      ...task, views: task.views.map((view) => ({ ...view, targetRectNorm: [0.1, 0.1, 0.2, 0.2] })),
    })) },
    { ...feasible, tasks: feasible.tasks.map((task, i) => (i ? task : {
      ...task, views: task.views.map((view) => ({ ...view, az: 0, el: 0, roll: 0 })),
    })) },
    // 选项只允许 A/B/?，且不出现件号
    { ...feasible, tasks: feasible.tasks.map((task, i) => (i ? task : {
      ...task, options: task.options.map((option) => ({ ...option, part: '3001' })),
    })) },
    { ...feasible, tasks: feasible.tasks.map((task, i) => (i ? task : {
      ...task, options: [task.options[0], task.options[1], { ...task.options[2], id: 'C' }],
    })) },
    { ...feasible, tasks: feasible.tasks.map((task, i) => (i ? task : { ...task, options: task.options.slice(0, 2) })) },
    { ...feasible, tasks: feasible.tasks.map((task, i) => (i ? task : {
      ...task, options: [{ ...task.options[0], kind: 'slope' }, task.options[1], task.options[2]],
    })) },
    // mode 与 stats 必须成对出现
    { ...feasible, stats: undefined },
    { ...legacy, stats: { baselineParts: 1, probed: 1, feasible: 1 } },
    { ...feasible, mode: 'surface' },
    // 旧题面仍要 4–5 个家族选项
    { ...feasible, mode: undefined, tasks: feasible.tasks },
  ];
  for (const doc of rejected) assert.notDeepEqual(schemaErrors(doc, schema), [], JSON.stringify(Object.keys(doc)));
});

test('V3 schema 分开校验答题包：旧 {setId,answers} 与可行替换结果互不混淆', () => {
  const assembled = build();
  const [first] = assembled.publicSet.tasks;
  const legacyAnswer = { setId: assembled.setId, answers: [{ taskId: first.taskId, optionId: 'A', confidence: 0.8 }] };
  const feasibleAnswer = {
    ok: true, mode: 'feasible', setId: assembled.setId,
    observations: compileFeasibleAnswers({
      privateSet: assembled.privateSet, setId: assembled.setId,
      answers: [{ taskId: first.taskId, optionId: first.options.find((option) => option.kind === 'plate').id }],
    }).observations,
    skipped: assembled.publicSet.tasks.slice(1).map((task) => task.taskId), kept: [],
  };
  assert.deepEqual(schemaErrors(legacyAnswer, schema), []);
  assert.deepEqual(schemaErrors(feasibleAnswer, schema), []);
  assert.deepEqual(schemaErrors({ ...feasibleAnswer, observations: null, kept: [first.taskId], skipped: assembled.publicSet.tasks.map((t) => t.taskId) }, schema), []);
  for (const doc of [
    { ...feasibleAnswer, answers: [] },
    { ...feasibleAnswer, ok: false },
    { ...feasibleAnswer, observations: { format: 'brickbuild-observations' } },
    { ...feasibleAnswer, kept: [first.taskId, first.taskId] },
    { ...legacyAnswer, kept: [] },
    { ...legacyAnswer, answers: [{ taskId: first.taskId, optionId: 'A', region: { x: 0 } }] },
    { ...legacyAnswer, answers: [{ taskId: first.taskId, optionId: 'E' }] },
    { setId: assembled.setId },
  ]) {
    assert.notDeepEqual(schemaErrors(doc, schema), []);
  }
});
