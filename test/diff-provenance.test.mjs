// 任务 B：照片 diff 报告溯源字段的聚焦测试（不需要浏览器 / 不需要 playwright，也不跑 runDiff）。
//
// 只验证两件事：
//   1) src/core/diff-provenance.js 的指纹语义——输入变化必然改变指纹，且构建过程不改动原输入对象；
//   2) diff.js 的接线只增字段（attachProvenance 不改既有字段），且未改动任何评分/门禁/权重常量。
// 真实 runDiff 需要 chromium，由 Lead 另行执行；本文件不做任何渲染。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROVENANCE_SCHEMA,
  CODE_INPUTS,
  DECLARED_PHOTO_KEYS,
  stableStringify,
  hashOf,
  sha256Text,
  pathRef,
  fileFingerprint,
  modelFingerprint,
  photosManifestFingerprint,
  dirFingerprint,
  renderParamsFingerprint,
  codeFingerprint,
  buildDiffProvenance,
  attachProvenance,
} from '../src/core/diff-provenance.js';
import { stableStringify as storeStringify, stableHash as storeHash } from '../src/core/session-store.js';
import { JOINT_W } from '../src/core/diff.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');   // 不依赖 cwd
const BS = String.fromCharCode(92);   // 反斜杠：用 charCode 构造，避免本文件被转义规则污染
const WIN_ABS = 'C:' + BS + 'Users' + BS + 'bob' + BS + 'secret-photos' + BS + 'front.jpg';
const DIR_ABS = 'D:' + BS + 'secret-parent-dir' + BS + 'photos';

const makeModel = () => ({
  format: 'brickkit/model',
  version: 1,
  meta: { name: 'fixture', note: '说明文字' },
  parts: [
    { id: 'p1', part: '3001', color: 15, at: [0, 0, 0], step: 1 },
    { id: 'p2', part: '3001', color: 4, at: [2, 0, 0], step: 2 },
  ],
});

const makePhotos = () => ({
  format: 'brickkit/photos',
  version: 1,
  photos: [
    { id: 'a', file: 'a.jpg', kind: 'exterior', azimuth: 0, elevation: 5, state: 'closed' },
    { id: 'b', file: 'b.jpg', kind: 'detail', azimuth: 90, elevation: 20 },
  ],
});

/** 一次完整构建的标准入参：traced 与 photoBytes 覆盖全部照片（即全部实际参与且已读字节）。 */
const baseArgs = () => {
  const photosSet = makePhotos();
  return {
    model: makeModel(),
    photosSet,
    traced: photosSet.photos.map((x) => ({ entry: x, outcome: 'scored' })),
    photoBytes: new Map([
      ['a', fileFingerprint(Buffer.from('AAA'))],
      ['b', fileFingerprint(Buffer.from('BBB'))],
    ]),
    dir: null,
    params: { mode: 'joint', geom: 'ldraw', width: 640, height: 640, maskHeight: 512, manualEls: [5, 10, 15], ldrawRoots: null },
    weights: { ...JOINT_W },
  };
};

const build = (overrides = {}) => buildDiffProvenance({ ...baseArgs(), ...overrides });

const deepFreeze = (obj) => {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const k of Object.keys(obj)) deepFreeze(obj[k]);
  return obj;
};

// ------------------------------------------------------------------ 可复算性与只读性
test('provenance：同一输入两次构建完全一致（键序无关、可复算）', () => {
  const a = build();
  const b = build();
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.schema, PROVENANCE_SCHEMA);
  assert.equal(a.inputsHash.length, 64);
  assert.equal(a.model.hash.length, 64);
  assert.equal(a.photosManifest.hash.length, 64);
});

test('provenance：不改变原输入对象（冻结入参后仍能构建，且内容逐字不变）', () => {
  const args = baseArgs();
  const modelBefore = JSON.stringify(args.model);
  const photosBefore = JSON.stringify(args.photosSet);
  const tracedBefore = JSON.stringify(args.traced);
  const weightsBefore = JSON.stringify(args.weights);
  deepFreeze(args.model);
  deepFreeze(args.photosSet);
  const prov = buildDiffProvenance(args);
  assert.equal(JSON.stringify(args.model), modelBefore);
  assert.equal(JSON.stringify(args.photosSet), photosBefore);
  assert.equal(JSON.stringify(args.traced), tracedBefore);
  assert.equal(JSON.stringify(args.weights), weightsBefore);
  assert.equal(prov.model.hash, hashOf(args.model));
  // 冻结对象上不会出现新增字段（ESM 严格模式下写入会抛错，这里没抛即证明未写）
  assert.deepEqual(Object.keys(args.photosSet).sort(), ['format', 'photos', 'version']);
});

// ------------------------------------------------------------------ 输入变化 → 指纹变化
test('provenance：零件颜色变化 → 模型完整哈希与 parts 摘要、inputsHash 全部变化', () => {
  const base = build();
  const args = baseArgs();
  args.model.parts[1].color = 14;
  const changed = buildDiffProvenance(args);
  assert.notEqual(changed.model.hash, base.model.hash);
  assert.notEqual(changed.model.partsDigest, base.model.partsDigest);
  assert.notEqual(changed.inputsHash, base.inputsHash);
  assert.equal(changed.photosManifest.hash, base.photosManifest.hash);   // 照片清单没变
});

test('provenance：零件坐标变化 → partsDigest 变化（位置也是渲染输入）', () => {
  const base = build();
  const args = baseArgs();
  args.model.parts[0].at = [0, 3, 4];
  const changed = buildDiffProvenance(args);
  assert.notEqual(changed.model.partsDigest, base.model.partsDigest);
  assert.notEqual(changed.inputsHash, base.inputsHash);
});

test('provenance：只改模型注释 → 完整哈希变，但 parts 摘要与 inputsHash 不变（两层口径可分开回答）', () => {
  const base = build();
  const args = baseArgs();
  args.model.meta.note = '另一段说明文字，与零件无关';
  const changed = buildDiffProvenance(args);
  assert.notEqual(changed.model.hash, base.model.hash);
  assert.equal(changed.model.partsDigest, base.model.partsDigest);
  assert.equal(changed.inputsHash, base.inputsHash);
});

test('provenance：照片清单增删 → 清单哈希变化', () => {
  const base = build();
  const args = baseArgs();
  args.photosSet.photos.push({ id: 'c', file: 'c.jpg', kind: 'exterior', azimuth: 180, elevation: 0 });
  const changed = buildDiffProvenance(args);
  assert.notEqual(changed.photosManifest.hash, base.photosManifest.hash);
  assert.equal(changed.photosManifest.photoCount, 3);
  assert.equal(changed.photosManifest.kinds.exterior, 2);
});

test('provenance：清单里新增但**未参与**的照片不改变 inputsHash', () => {
  const base = build();
  const args = baseArgs();
  args.photosSet.photos.push({ id: 'c', file: 'c.jpg', kind: 'exterior', azimuth: 180, elevation: 0 });
  const changed = buildDiffProvenance(args);   // traced / photoBytes 未跟着变 → 没参与本次对账
  assert.notEqual(changed.photosManifest.hash, base.photosManifest.hash);
  assert.equal(changed.inputsHash, base.inputsHash);
});

test('provenance：照片字节变化 → 清单哈希不变，但字节指纹与 inputsHash 变化', () => {
  const base = build();
  const args = baseArgs();
  args.photoBytes = new Map([
    ['a', fileFingerprint(Buffer.from('AAA-CHANGED'))],
    ['b', fileFingerprint(Buffer.from('BBB'))],
  ]);
  const changed = buildDiffProvenance(args);
  assert.equal(changed.photosManifest.hash, base.photosManifest.hash);
  assert.notEqual(changed.photos[0].fileBytes.sha256, base.photos[0].fileBytes.sha256);
  assert.notEqual(changed.inputsHash, base.inputsHash);
});

test('provenance：声明姿态变化 → inputsHash 变化', () => {
  const base = build();
  const args = baseArgs();
  args.photosSet.photos[0].elevation = 35;
  args.traced[0].entry = args.photosSet.photos[0];
  const changed = buildDiffProvenance(args);
  assert.notEqual(changed.inputsHash, base.inputsHash);
  assert.equal(changed.photos[0].declared.elevation, 35);
});

test('provenance：渲染参数变化 → render 指纹与 inputsHash 变化', () => {
  const base = build();
  const args = baseArgs();
  args.params = { ...args.params, width: 960, height: 960 };
  const changed = buildDiffProvenance(args);
  assert.notEqual(changed.render.hash, base.render.hash);
  assert.notEqual(changed.inputsHash, base.inputsHash);
  assert.equal(changed.render.values.width, 960);
  const modeChanged = buildDiffProvenance({ ...baseArgs(), params: { ...baseArgs().params, mode: 'sweep' } });
  assert.notEqual(modeChanged.render.hash, base.render.hash);
});

// ------------------------------------------------------------------ 诚实性：不误称未读字节
test('provenance：未读取字节的照片 fileBytes 必须为 null（不猜测、不补算）', () => {
  const args = baseArgs();
  args.traced = [
    { entry: args.photosSet.photos[0], outcome: 'scored' },
    { entry: args.photosSet.photos[1], outcome: 'skipped', reason: '机关 open 状态照片，对账只渲染闭合姿态，已跳过' },
  ];
  args.photoBytes = new Map([['a', fileFingerprint(Buffer.from('AAA'))]]);   // b 没有读过
  const prov = buildDiffProvenance(args);
  assert.equal(prov.photos[0].fileBytes.sha256, fileFingerprint(Buffer.from('AAA')).sha256);
  assert.equal(prov.photos[1].fileBytes, null);
  assert.equal(prov.photos[1].outcome, 'skipped');
  assert.match(prov.photos[1].reason, /已跳过/);
  // 只有参与（scored）的照片进入 inputsHash：skipped 的没有字节也不影响可比性
  const onlyA = buildDiffProvenance({ ...args, photosSet: { ...args.photosSet, photos: [args.photosSet.photos[0]] }, traced: [args.traced[0]] });
  assert.equal(onlyA.inputsHash, prov.inputsHash);
});

test('provenance：缺文件（missing-file）同样记为未读字节', () => {
  const args = baseArgs();
  args.traced = [{ entry: args.photosSet.photos[0], outcome: 'missing-file', reason: '找不到照片文件 a.jpg' }];
  args.photoBytes = new Map();
  const prov = buildDiffProvenance(args);
  assert.equal(prov.photos[0].fileBytes, null);
  assert.equal(prov.photos[0].outcome, 'missing-file');
});
// ------------------------------------------------------------------ 绝对路径不泄漏
test('provenance：报告里不出现主机绝对路径（绝对输入降级为 label + pathHash）', () => {
  const args = baseArgs();
  args.photosSet.photos[0].file = WIN_ABS;
  args.traced[0].entry = args.photosSet.photos[0];
  args.dir = DIR_ABS;
  const prov = buildDiffProvenance(args);
  const json = JSON.stringify(prov);
  assert.ok(!json.includes('C:'), '不应出现盘符');
  assert.ok(!json.includes('D:'), '不应出现盘符');
  assert.ok(!json.includes('Users'), '不应出现绝对路径片段');
  assert.ok(!json.includes('secret-photos'), '目录中间段不应出现');
  assert.ok(!json.includes('secret-parent-dir'), '目录中间段不应出现');
  assert.equal(prov.photos[0].file.redacted, true);
  assert.equal(prov.photos[0].file.label, 'front.jpg');
  assert.equal(prov.photos[0].file.pathHash.length, 64);
  assert.equal(prov.dir.redacted, true);
  assert.equal(prov.dir.label, 'photos');   // 只保留最后一段（单段名不算路径泄漏）
  // 相对路径原样保留（清单里的文件名本身不是主机信息）
  assert.deepEqual(prov.photos[1].file, { redacted: false, path: 'b.jpg' });
});

test('pathRef：相对路径/绝对路径/空值三种口径', () => {
  assert.equal(pathRef(null), null);
  assert.equal(pathRef(''), null);
  assert.deepEqual(pathRef('photos/a.jpg'), { redacted: false, path: 'photos/a.jpg' });
  const abs = pathRef(WIN_ABS);
  assert.equal(abs.redacted, true);
  assert.equal(abs.label, 'front.jpg');
  assert.equal(abs.pathHash, sha256Text(WIN_ABS.split(BS).join('/')));
});

// ------------------------------------------------------------------ 目录指纹
test('provenance：目录指纹只由文件名+大小决定，增删文件必然改变', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-prov-dir-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.jpg'), 'AAAA');
    fs.writeFileSync(path.join(dir, 'b.jpg'), 'BB');
    const before = dirFingerprint(dir);
    const again = dirFingerprint(dir);
    assert.equal(before.listingHash, again.listingHash);
    assert.equal(before.entryCount, 2);
    assert.equal(before.fileCount, 2);
    assert.equal(before.totalBytes, 6);
    assert.equal(before.redacted, true);
    assert.equal(before.label, path.basename(dir));
    assert.ok(!JSON.stringify(before).includes(dir), '目录指纹不应包含绝对路径');
    fs.writeFileSync(path.join(dir, 'c.jpg'), 'C');
    assert.notEqual(dirFingerprint(dir).listingHash, before.listingHash);
    fs.writeFileSync(path.join(dir, 'a.jpg'), 'AAAA-CHANGED');   // 同名改大小也算变化
    const resized = dirFingerprint(dir);
    assert.notEqual(resized.listingHash, before.listingHash);
    assert.equal(resized.totalBytes, 15);   // 'AAAA-CHANGED'(12) + 'BB'(2) + 'C'(1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(dirFingerprint(null), null);
  assert.equal(dirFingerprint(''), null);
});

test('provenance：目录不可读时显式报错字段，不伪造列表指纹', () => {
  const dir = path.join(os.tmpdir(), 'bk-prov-does-not-exist-' + process.pid);
  const fp = dirFingerprint(dir);
  assert.equal(fp.listingHash, null);
  assert.equal(fp.error, 'directory-unreadable');
  assert.ok(fp.pathHash);
});

// ------------------------------------------------------------------ 权重与报告字段不变
test('provenance：权重原样记录，评分权重未被改动', () => {
  const prov = build();
  assert.deepEqual(JOINT_W, { iou: 0.45, aspect: 0.10, color: 0.05, structure: 0.22, rawIou: 0.18 });
  assert.equal(prov.weights.iou, 0.45);
  assert.equal(prov.weights.rawIou, 0.18);
  assert.equal(prov.weights.structure, 0.22);
  assert.equal(prov.weights.aspect, 0.10);
  assert.equal(prov.weights.color, 0.05);
  assert.equal(prov.weights.hash, hashOf({ ...JOINT_W }));
});

test('attachProvenance：只加顶层字段，其余字段逐字不变且不改原对象', () => {
  const report = {
    generatedAt: '2026-11-12T00:00:00.000Z',
    mode: 'joint',
    structuralGate: { passed: true, minPhotoScore: 0.71, failedViews: [] },
    photos: [{ id: 'a', score: 0.71 }],
    skipped: [],
    overall: { score: 0.71, meanIoU: 0.7, structuralGatePassed: true },
  };
  const before = JSON.stringify(report);
  const prov = build();
  const out = attachProvenance(report, prov);
  assert.notEqual(out, report);
  assert.equal(JSON.stringify(report), before);   // 原 report 未被写入
  assert.equal(out.provenance, prov);
  assert.deepEqual(out.structuralGate, report.structuralGate);
  assert.deepEqual(out.overall, report.overall);
  assert.deepEqual(out.photos, report.photos);
  assert.equal(out.overall.score, 0.71);
  // 不带溯源信息时原样返回（旧行为不变）
  assert.equal(attachProvenance(report, null), report);
});

// ------------------------------------------------------------------ 算法一致性与代码指纹
test('stableStringify 与 session-store 同算法（防口径漂移）', () => {
  const samples = [
    { b: 2, a: [1, { z: 3, y: undefined }], n: NaN },
    { 'x y': '1', nested: { arr: [true, false, null] } },
    [],
    'plain',
  ];
  for (const s of samples) {
    assert.equal(stableStringify(s), storeStringify(s));
    assert.equal(hashOf(s), storeHash(s));
  }
});

test('codeFingerprint：真实文件给出 sha256，缺失文件记 missing 且不抛错', () => {
  const real = codeFingerprint();
  assert.equal(real.files.length, CODE_INPUTS.length);
  for (const f of real.files) {
    if (f.missing) continue;
    assert.equal(f.sha256.length, 64);
    assert.ok(f.bytes > 0);
    assert.equal(f.bytes, fs.statSync(path.join(REPO, f.path)).size);
  }
  assert.ok(real.files.some((f) => f.path === 'src/core/diff.js' && !f.missing));
  const missing = codeFingerprint({ files: [{ path: 'no/such/file.js', role: 'x' }] });
  assert.equal(missing.files[0].sha256, null);
  assert.equal(missing.files[0].missing, true);
});

test('provenance：渲染参数记录本次真实取值（不复制默认值）', () => {
  const prov = build({ params: { mode: 'fixed', geom: 'param', width: 320, height: 480, maskHeight: 512, manualEls: [5, 40], ldrawRoots: [path.join(REPO, 'catalog/ldraw')], photoFilter: ['a'] } });
  assert.deepEqual(prov.render.values, {
    mode: 'fixed', geom: 'param', width: 320, height: 480, maskHeight: 512, projection: 'ortho',
    manualEls: [5, 40], photoFilter: ['a'],
    ldrawRoots: { source: 'explicit', roots: [
      { label: 'ldraw', pathHash: sha256Text(path.join(REPO, 'catalog/ldraw').split(BS).join('/')), exists: true },
    ] },
  });
  assert.equal(prov.render.hash, hashOf(prov.render.values));
  // 默认（未显式传 roots）只记录来源，不谎报具体目录
  assert.deepEqual(build().render.values.ldrawRoots, { source: 'default' });
});

test('provenance：空/缺省输入不抛错（字段显式为 null）', () => {
  const prov = buildDiffProvenance();
  assert.equal(prov.model.summary.partCount, 0);
  assert.equal(prov.photosManifest.photoCount, 0);
  assert.deepEqual(prov.photos, []);
  assert.equal(prov.dir, null);
  assert.equal(prov.weights, null);
  assert.equal(prov.inputsHash.length, 64);
});

test('注入不同内存目录时，即使磁盘默认目录未变也不能沿用指纹', () => {
  const a = build({ catalog: { parts: { '3001': { h: 3 } }, colors: {} } });
  const b = build({ catalog: { parts: { '3001': { h: 1 } }, colors: {} } });
  assert.notEqual(a.catalog.hash, b.catalog.hash);
  assert.notEqual(a.inputsHash, b.inputsHash);
});

test('实际烘焙几何变化可检出，不仅检查根目录名称或解析器代码', () => {
  const a = build({ baked: { data: { '3001|4': { groups: { '4': [0, 0, 0, 1, 0, 0, 0, 1, 0] } } } } });
  const b = build({ baked: { data: { '3001|4': { groups: { '4': [0, 0, 0, 2, 0, 0, 0, 1, 0] } } } } });
  assert.notEqual(a.geometry.hash, b.geometry.hash);
  assert.notEqual(a.inputsHash, b.inputsHash);
});
