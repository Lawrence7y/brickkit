import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { mergeCatalogParts } from '../src/core/core.js';
import { buildChoiceSet, compileChoiceAnswers } from '../src/core/convert/choices/questions.js';
import { compileObservationPriors, SURFACE_KIND_TO_FAMILY } from '../src/core/convert/vlm/observation-priors.js';
import { OBSERVATION_SURFACE_KINDS, validateObservationSet } from '../src/core/convert/vlm/observation-schema.js';
import { gateScaffoldObservations } from '../src/mcp/scaffold-observations.js';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url));
const json = (file) => JSON.parse(read(file));
const schema = json('schema/photo-choices.schema.json');
const curated = json('catalog/parts.json').parts;
const catalog = { curated, parts: mergeCatalogParts(json('catalog/parts-ldraw.json').parts, curated) };

// 使用真实照片字节与机位。局部框是独立的协议测试数据，不读取模型或历史观察清单。
function sources(manifest, dir) {
  return json(manifest).photos.map(({ id, file, azimuth, elevation, roll }) => ({
    id, azimuth, elevation, roll, sha256: createHash('sha256').update(read(`${dir}/${file}`)).digest('hex'),
  }));
}
const photos = sources('bench/fixtures/cottage.bench.photos.json', 'bench/fixtures/cottage-photos');
const dims = { xStuds: 8, zStuds: 8, yPlates: 29 };
const view = (photo) => ({ photoId: photo.id, rectNorm: [0.1, 0.2, 0.3, 0.4] });
const regions = [
  {
    region: { x: [1, 4], y: [20, 22], z: [6, 7] }, views: [view(photos[0]), view(photos[1])],
    suggestedKinds: ['slope', 'slope', 'box', 'step', 'arch', 'round'],
  },
  { region: { x: 3, y: 28, z: 4 }, views: [view(photos[4])], suggestedKinds: ['tile', 'plate'] },
  { region: { x: 7, y: [10, 11], z: [4, 5] }, views: [view(photos[1])], suggestedKinds: ['cslope', 'round'] },
];
const build = (overrides = {}) => buildChoiceSet({ regions, photos, dims, catalog, ...overrides });
const answer = (task, optionId = 'A') => ({ taskId: task.taskId, optionId });
const compile = (choiceSet, answers, setId = choiceSet.setId) => compileChoiceAnswers({ choiceSet, setId, answers });

test('V3 公开题面只含照片局部和家族选项，答案包无几何字段', () => {
  const set = build();
  const doc = { ...set, tasks: set.tasks.map(({ region, ...task }) => task) };
  const defs = schema.$defs;
  assert.equal(doc.format, 'brickkit-photo-choices');
  assert.equal(doc.version, '3.0');
  assert.deepEqual(schema.oneOf, [{ $ref: '#/$defs/choiceSet' }, { $ref: '#/$defs/answerSet' }]);
  assert.match(doc.setId, new RegExp(defs.setId.pattern));
  assert.deepEqual(defs.choiceSet.required.toSorted(), Object.keys(doc).sort());
  assert.equal(defs.choiceSet.properties.format.const, doc.format);
  assert.equal(defs.choiceSet.properties.version.const, doc.version);
  assert.deepEqual(defs.option.properties.kind.enum, OBSERVATION_SURFACE_KINDS);
  assert.deepEqual(defs.unknown.const, { id: '?', kind: null, part: null, label: '不确定' });
  assert.deepEqual(defs.answer.properties.confidence, { type: 'number', minimum: 0, maximum: 1, default: 0.7 });
  for (const [type, instance] of [
    ['task', doc.tasks[0]], ['view', doc.tasks[0].views[0]], ['option', doc.tasks[0].options[0]],
    ['answerSet', { setId: doc.setId, answers: [] }], ['answer', { ...answer(doc.tasks[0]), confidence: 0.8 }],
  ]) {
    assert.equal(defs[type].additionalProperties, false);
    assert.deepEqual(Object.keys(defs[type].properties).sort(), Object.keys(instance).sort());
  }
  assert.equal(compile(doc, [answer(doc.tasks[0])]).code, 'choice-set-mismatch');
});

test('V3 题面也接受 MCP 完整元数据，警告只允许 code、msg 和可选的 photoId', () => {
  const { choiceSet, warning } = schema.$defs;
  const { format, version, setId, tasks } = build();
  const doc = {
    ok: true, format, version, setId, dims: '8x8x29',
    warnings: [{ code: 'skipped', msg: '已跳过重复视角', photoId: photos[1].id }],
    tasks: tasks.map(({ region, ...task }) => task),
  };
  assert.equal(choiceSet.additionalProperties, false);
  assert.deepEqual(Object.keys(choiceSet.properties).sort(), Object.keys(doc).sort());
  assert.deepEqual(choiceSet.properties.ok, { const: true });
  assert.equal(choiceSet.properties.dims.type, 'string');
  const pattern = new RegExp(choiceSet.properties.dims.pattern);
  for (const value of [doc.dims, '10x10x36', '8X8×29']) assert.match(value, pattern);
  assert.doesNotMatch('8x8', pattern);
  assert.deepEqual(choiceSet.properties.warnings, { type: 'array', items: { $ref: '#/$defs/warning' } });
  const metadata = ['ok', 'dims', 'warnings'];
  for (const key of metadata) {
    assert.deepEqual(choiceSet.dependentRequired[key].toSorted(), metadata.filter((k) => k !== key).sort());
  }
  assert.equal(warning.additionalProperties, false);
  assert.deepEqual(warning.required.toSorted(), ['code', 'msg']);
  assert.deepEqual(Object.keys(warning.properties).sort(), Object.keys(doc.warnings[0]).sort());
  for (const field of Object.values(warning.properties)) assert.equal(field.type, 'string');
});

test('只复制协议要求的局部数据，题面和引擎原始区域互不影响', () => {
  const local = structuredClone(regions[0]);
  const clean = build({ regions: [local] });
  local.views[0].region = local.region;
  local.region.note = '私有元数据';
  const set = build({ regions: [local] });
  assert.deepEqual(set, clean);
  local.region.x[0] = 0;
  local.views[0].rectNorm[0] = 0;
  assert.deepEqual(set, clean);
});

test('按建议顺序选 3–4 个不同家族，轮换长短边后取真实精选规范件', () => {
  const { tasks } = build();
  assert.equal(new Set(tasks.map((t) => t.taskId)).size, regions.length);
  for (const [i, task] of tasks.entries()) {
    assert.deepEqual(task.views, regions[i].views);
    assert.deepEqual(task.region, regions[i].region);
    assert.deepEqual(task.options.at(-1), schema.$defs.unknown.const);
    const reps = task.options.slice(0, -1);
    assert.ok(reps.length === 3 || reps.length === 4);
    assert.equal(new Set(reps.map((o) => SURFACE_KIND_TO_FAMILY[o.kind])).size, reps.length);
    for (const [j, option] of reps.entries()) {
      assert.equal(option.id, 'ABCD'[j]);
      assert.match(option.label, /\p{Script=Han}/u);
      assert.equal(typeof option.part, 'string');
      assert.equal(curated[option.part].kind, SURFACE_KIND_TO_FAMILY[option.kind]);
      assert.ok(catalog.parts[option.part]);
    }
  }
  assert.deepEqual(tasks[0].options.slice(0, 4).map((o) => o.kind), ['slope', 'box', 'arch', 'round']);
  assert.equal(tasks[0].options[0].part, '3037'); // 2×4，3 片高
  assert.equal(tasks[0].options[1].part, '3001');
  assert.equal(tasks[1].options[0].part, '3070b'); // 1×1 光面板
  assert.equal(tasks[2].options[0].part, '11477'); // 1×2，2 片高
  const step = build({ regions: [{ ...regions[0], suggestedKinds: ['step', 'box'] }] });
  assert.equal(step.tasks[0].options[0].kind, 'step');
});

test('SHA-256 对键序、照片列表顺序和无关字段稳定，绑定原图、机位、尺寸、区域、视图及候选映射', () => {
  const input = structuredClone({ regions, dims, photos });
  const base = build(input);
  assert.deepEqual(input, { regions, dims, photos });
  const reordered = photos.toReversed().map((p) => ({ ...p, sha256: p.sha256.toUpperCase(), note: '备注' }));
  assert.deepEqual(build({ photos: reordered, dims: { yPlates: 29, xStuds: 8, zStuds: 8 } }), base);
  assert.deepEqual(build({ catalog: { curated: Object.fromEntries(Object.entries(curated).reverse()) } }), base);
  const variants = [
    { photos: photos.with(0, { ...photos[0], sha256: photos[1].sha256 }) },
    { photos: photos.with(3, { ...photos[3], id: 'other' }) }, // 参与输入，即使未进局部视图也要绑定
    ...['azimuth', 'elevation', 'roll'].map((key) => ({ photos: photos.with(0, { ...photos[0], [key]: 90 }) })),
    ...Object.keys(dims).map((key) => ({ dims: { ...dims, [key]: dims[key] + 1 } })),
    { regions: regions.with(0, { ...regions[0], region: { ...regions[0].region, x: [0, 3] } }) },
    { regions: regions.with(0, { ...regions[0], views: regions[0].views.toReversed() }) },
    { regions: regions.with(1, { ...regions[1], views: [{ photoId: photos[4].id, rectNorm: [0, 0, 0.3, 0.4] }] }) },
    { regions: regions.with(1, { ...regions[1], suggestedKinds: ['plate', 'tile'] }) },
    { catalog: { curated: Object.fromEntries(Object.entries(curated).filter(([id]) => id !== '3037')) } },
  ];
  for (const variant of variants) {
    const changed = build(variant);
    assert.notEqual(changed.setId, base.setId);
    assert.equal(compile(changed, [answer(base.tasks[0])], base.setId).code, 'choice-set-mismatch');
  }
});

test('旋转实拍输入的两张侧视图保留独立证据，转动机位使旧答案失效', () => {
  const real = sources('examples/lantern.photos.gt.json', 'examples/lantern-photos-gt');
  const sides = real.filter((p) => p.elevation === 0);
  const input = {
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 }, photos: real,
    regions: [{ ...regions[0], views: sides.map(view) }],
  };
  const set = build(input);
  const answers = [answer(set.tasks[0])];
  const { observations } = compile(set, answers);
  assert.deepEqual(observations.surfaces[0].evidence, sides.map((p) => p.id));
  assert.equal(gateScaffoldObservations({ observations, partAccurate: true }, { photos: real }, input).ok, true);
  const rotated = build({ ...input, photos: real.map((p) => ({ ...p, roll: 0 })) });
  assert.equal(compile(rotated, answers, set.setId).code, 'choice-set-mismatch');
});

test('部分答题按题序产出仅 surfaces 的 v2，闭区间、单格、证据和置信度通过真实先验编译', () => {
  const set = build();
  const [a, b, c] = set.tasks;
  const answers = [{ ...answer(c), confidence: 0.5 }, answer(a)];
  const result = compile(set, answers);
  assert.equal(result.ok, true);
  assert.deepEqual(result, compile(set, answers.toReversed()));
  assert.deepEqual(result.skipped, [b.taskId]);
  assert.deepEqual(result.observations, {
    format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces',
    photos: [photos[0], photos[1]].map(({ id }) => ({ id })),
    surfaces: [
      { id: a.taskId, kind: 'slope', region: regions[0].region, confidence: 0.7, evidence: [photos[0].id, photos[1].id] },
      { id: c.taskId, kind: 'cslope', region: regions[2].region, confidence: 0.5, evidence: [photos[1].id] },
    ],
  });
  const { observations } = result;
  assert.deepEqual(validateObservationSet(observations), { ok: true, version: 2, errors: [], warnings: [] });
  const priors = compileObservationPriors(observations, { dims, catalog });
  assert.ok(priors.ok && priors.usable);
  assert.deepEqual(priors.warnings, []);
  assert.deepEqual(priors.surfaceHints.map((h) => h.box), [
    { x0: 1, x1: 5, y0: 20, y1: 23, z0: 6, z1: 8 },
    { x0: 7, x1: 8, y0: 10, y1: 12, z0: 4, z1: 6 },
  ]);
  assert.deepEqual(priors.inventoryHints, []);
  assert.ok(priors.surfaceHints.every((h) => h.bounded && !h.partHints.length));
  assert.ok(gateScaffoldObservations({ observations, partAccurate: true }, { photos }, { catalog, dims }).ok);
  observations.surfaces[0].region.x[0] = 0;
  assert.deepEqual(set, build());
  assert.equal(regions[0].region.x[0], 1);
});

test('未答、?、低置信度均跳过，全部跳过时不给空观察清单', () => {
  const set = build();
  const [a, b] = set.tasks;
  for (const answers of [[], set.tasks.map((t) => answer(t, '?')), [answer(a, '?'), { ...answer(b), confidence: 0.499 }]]) {
    assert.deepEqual(compile(set, answers), { ok: true, observations: null, skipped: set.tasks.map((t) => t.taskId) });
  }
  assert.equal(compile(set, [{ ...answer(a), confidence: 1 }]).observations.surfaces[0].confidence, 1);
  assert.equal(compile(set, [{ ...answer(a), confidence: 0 }]).observations, null);
});

test('拒绝跨题集、非法或重复答案和越权字段，整批不返回可写入的部分结果，也不改输入', () => {
  const set = build();
  const [a, b] = set.tasks;
  const valid = answer(a);
  assert.equal(compileChoiceAnswers({ choiceSet: set, answers: [valid] }).code, 'choice-set-mismatch');
  assert.equal(compile(set, [valid], 'other').code, 'choice-set-mismatch');
  assert.equal(compileChoiceAnswers({ choiceSet: set, setId: set.setId, answers: [valid], region: {} }).code, 'choice-answer-invalid');
  const malformed = [
    null, undefined, 1, {}, [], { taskId: b.taskId }, { optionId: 'A' }, { ...valid, taskId: 'unknown' },
    answer(a, '?'), answer(b, 'D'), answer(b, 'a'), answer(b, null), answer(b, 1),
    ...[null, undefined, NaN, Infinity, -Infinity, -0.01, 1.01, '0.7', false].map((confidence) => ({ ...answer(b, '?'), confidence })),
    ...['region', 'x', 'at', 'views', 'rectNorm', 'photoId', 'photos', 'evidence', 'part', 'kind', 'option', 'setId']
      .map((key) => ({ ...answer(b), [key]: 'forged' })),
  ];
  for (const answers of [null, undefined, {}, 'A', ...malformed.map((bad) => [valid, bad])]) {
    const before = structuredClone(answers);
    const result = compile(set, answers);
    assert.deepEqual(Object.keys(result).sort(), ['code', 'error', 'ok']);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'choice-answer-invalid');
    assert.deepEqual(answers, before);
  }
  assert.deepEqual(set, build());
});

test('缺少标定、图像身份、有效局部边界或真实视图时不生成题集', () => {
  const max = schema.$defs.choiceSet.properties.tasks.maxItems;
  assert.equal(build({ regions: Array(max).fill(regions[0]) }).tasks.length, 12);
  assert.throws(() => build({ regions: Array(max + 1).fill(regions[0]) }), /最多/);
  assert.throws(() => build({ dims: null }), /标定/);
  assert.throws(() => build({ photos: [...photos, photos[0]] }), /唯一/);
  assert.throws(() => build({ photos: photos.with(0, { ...photos[0], sha256: '' }) }), /SHA-256/);
  for (const region of [{}, { x: 0, y: -1, z: 0 }, { x: [3, 3], y: 0, z: 0 }, { x: 0, y: 29, z: 1 }]) {
    assert.throws(() => build({ regions: [{ ...regions[0], region }] }), /区域/);
  }
  const badRects = [[0.9, 0, 0.5, 1], [1, 0, 1e-10, 1], [0, 0, 1 + 1e-10, 1], [0, 0, 1, 0], null];
  for (const views of [[], [view({ id: 'foreign' })], ...badRects.map((rectNorm) => [{ ...view(photos[0]), rectNorm }])]) {
    assert.throws(() => build({ regions: [{ ...regions[0], views }] }), /视图/);
  }
});
