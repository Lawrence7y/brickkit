// 40B 开发集证据分级回归：证据类别判定、掩膜复核进度、尺度锚来源、真值等级与可支持指标、
// 缺失项下一步，以及 CLI 的 --evidence JSON/中文输出与留出隔离。
//
// 钉死的产品语义：
//   1) 不按模型名硬编码；modelPath 不能把实拍外观或重建参考升级成独立实物真值；
//   2) 合成参考只支撑几何回归，不能冒充真实照片还原；
//   3) 报告只含 dev 对象，holdout 的内容/路径绝不出现在输出里。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { buildEvidenceReport } from '../src/core/optimize/dataset-evidence.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_REL = 'bench/fixtures/dataset.dev.v1.json';
const CLI = path.join(ROOT, 'tools/eval-dataset.mjs');
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const readFixture = () => JSON.parse(fs.readFileSync(path.join(ROOT, FIXTURE_REL), 'utf8'));

const photo = (over = {}) => ({
  id: 'p0',
  file: 'fixtures/p0.png',
  kind: 'exterior',
  azimuth: 0,
  elevation: 0,
  roll: 0,
  poseSource: 'measured',
  sha256: SHA_A,
  maskReviewed: true,
  role: 'appearance',
  ...over,
});

const object = (over = {}) => ({
  objectId: 'obj-1',
  familyId: 'fam-1',
  sourceType: 'real-photo',
  capturedAt: '2026-11-17',
  split: 'dev',
  note: '内联测试对象',
  photos: [photo()],
  truth: { level: 'part-bom', source: 'manual-count-from-physical-object' },
  ...over,
});

const dataset = (objects, over = {}) => ({
  schema: DATASET_SCHEMA,
  id: 'dataset.evidence.test',
  createdAt: '2026-11-17',
  objects,
  ...over,
});

const gapCodes = (item) => item.gapCodes;

const runCliRaw = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });

const runCli = (...args) => {
  const res = runCliRaw(...args);
  assert.equal(res.status, 0, `CLI 失败：${res.stderr}\n${res.stdout}`);
  return res.stdout;
};

// ---------------------------------------------------------------- 默认夹具：现状必须如实分级

test('默认夹具：3 个 dev 对象分成 2 个合成参考 + 1 个实拍仅外观，独立证据 0', () => {
  const report = buildEvidenceReport(readFixture());
  assert.equal(report.summary.devObjects, 3);
  assert.equal(report.summary.holdoutObjectsExcluded, 0);
  assert.deepEqual(report.summary.byEvidenceClass, {
    'synthetic-reference': 2,
    'real-appearance-only': 1,
    'independent-evidence': 0,
    'constructed-fixture': 0,
    unknown: 0,
  });
  const byId = new Map(report.objects.map((item) => [item.objectId, item]));
  assert.equal(byId.get('cottage-synthetic-01').evidenceClass, 'synthetic-reference');
  assert.equal(byId.get('mecha-synthetic-01').evidenceClass, 'synthetic-reference');
  assert.equal(byId.get('lantern-real-gt4').evidenceClass, 'real-appearance-only');
  assert.equal(report.summary.supportedMetrics.realPhotoRestoration, 0);
});

test('默认夹具 lantern：4 张未复核掩膜 / 无尺度锚 / appearance-only，缺失项与下一步齐全', () => {
  const item = buildEvidenceReport(readFixture()).objects.find((o) => o.objectId === 'lantern-real-gt4');
  assert.equal(item.sourceType, 'real-photo');
  assert.equal(item.truth.level, 'appearance-only');
  assert.equal(item.truth.independent, false);
  assert.deepEqual(item.maskReview, {
    scoringPhotos: 4,
    reviewed: 0,
    unreviewed: 4,
    reviewedPhotoIds: [],
    unreviewedPhotoIds: [
      'lantern_gt_base_ortho', 'lantern_gt_side_flat_1',
      'lantern_gt_top_ortho', 'lantern_gt_side_flat_2',
    ],
    complete: false,
  });
  assert.equal(item.scaleAnchor.present, false);
  assert.equal(item.scaleAnchor.valid, false);
  assert.equal(item.scaleAnchor.provenance, 'missing');
  assert.equal(item.supportedMetrics.appearance, true, '外观指标仍在能力范围内（但掩膜未审，不可信）');
  assert.equal(item.supportedMetrics.perPart, false);
  assert.equal(item.supportedMetrics.connection, false);
  assert.equal(item.supportedMetrics.physicalBuild, false);
  assert.equal(item.supportedMetrics.scale, false);
  assert.equal(item.supportedMetrics.realPhotoRestoration, false);
  assert.deepEqual(gapCodes(item), ['mask-review-incomplete', 'scale-anchor-missing', 'truth-bom-missing']);
  const maskGap = item.gaps.find((g) => g.code === 'mask-review-incomplete');
  assert.match(maskGap.nextStep, /逐张确认掩膜|maskReviewed/);
  for (const gap of item.gaps) {
    assert.ok(gap.label && gap.nextStep, `缺失项 ${gap.code} 必须有标签与下一步`);
  }
});

test('默认夹具合成对象：逐件指标只对合成参考成立，不能支撑真实照片还原', () => {
  const report = buildEvidenceReport(readFixture());
  const cottage = report.objects.find((o) => o.objectId === 'cottage-synthetic-01');
  assert.equal(cottage.evidenceClass, 'synthetic-reference');
  assert.equal(cottage.truth.level, 'part-bom');
  assert.equal(cottage.truth.modelPathReferenced, true, '报告只给布尔，不输出 modelPath 路径');
  assert.equal(cottage.supportedMetrics.perPart, true, '合成基准自己的几何回归可报逐件');
  assert.equal(cottage.supportedMetrics.realPhotoRestoration, false);
  assert.equal(cottage.scaleAnchor.provenance, 'documented');
  assert.equal(cottage.scaleAnchor.sourceKind, 'synthetic-derived');
  assert.ok(gapCodes(cottage).includes('real-photo-evidence-missing'));
  assert.ok(!JSON.stringify(cottage.truth).includes('examples/cottage.brick.json'), 'truth 不输出 modelPath 路径本身');
});

// ---------------------------------------------------------------- 独立实物证据与 modelPath 反例

test('独立实物证据：真实来源 + part-bom + 独立 truth.source + 完整掩膜 + 合法尺度锚', () => {
  const manifest = dataset([object({
    objectId: 'lantern-independent',
    photos: [
      photo({ id: 'look-1' }),
      photo({ id: 'look-2', sha256: SHA_B, azimuth: 90 }),
    ],
    truth: { level: 'connection-graph', source: 'manual-count-and-connection-map-from-physical-object' },
    expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    scaleReferenceNote: '1×2 标尺同框照 + 人工实测（lantern_gt_top_ortho 同深度并排）',
  })]);
  const item = buildEvidenceReport(manifest).objects[0];
  assert.equal(item.evidenceClass, 'independent-evidence');
  assert.equal(item.truth.independent, true);
  assert.equal(item.maskReview.complete, true);
  assert.equal(item.scaleAnchor.valid, true);
  assert.equal(item.scaleAnchor.provenance, 'documented');
  assert.equal(item.scaleAnchor.sourceKind, 'physical-measure');
  assert.equal(item.supportedMetrics.perPart, true);
  assert.equal(item.supportedMetrics.connection, true);
  assert.equal(item.supportedMetrics.physicalBuild, false, 'connection-graph 不能冒充已实物拼搭');
  assert.equal(item.supportedMetrics.scale, true);
  assert.equal(item.supportedMetrics.realPhotoRestoration, true);
  assert.deepEqual(gapCodes(item), ['physical-build-missing']);
  assert.match(item.gaps[0].nextStep, /拼过|physical-build/);
});

test('模糊 / 否定来源一律不升级：unverified、without-part-bom、未经实物清点', () => {
  const sources = [
    'unverified',
    'manual-photo-set-without-part-bom',
    '未经实物清点',
  ];
  for (const source of sources) {
    const manifest = dataset([object({
      objectId: 'real-but-unverified',
      photos: [photo({ id: 'p1' }), photo({ id: 'p2', sha256: SHA_B, azimuth: 90 })],
      truth: { level: 'part-bom', source },
      expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
      scaleReferenceNote: '1×2 标尺同框照 + 人工实测',
    })]);
    const item = buildEvidenceReport(manifest).objects[0];
    assert.equal(item.evidenceClass, 'real-appearance-only', `来源「${source}」不应被判独立证据`);
    assert.equal(item.truth.independent, false);
    assert.equal(item.supportedMetrics.realPhotoRestoration, false);
    assert.ok(gapCodes(item).includes('independent-truth-source-missing'));
  }
});

test('交叉复核：manual-count/人工清点 前缀也不能掩盖重建/渲染/合成/模型推导来源', () => {
  const cases = [
    ['manual-count-from-reconstructed-model', '人工实测'],
    ['人工清点渲染图', '标尺同框'],
    ['physical-count-from-synthetic-render', '标尺同框'],
    ['manual-count-from-model-derived-bom', '人工实测'],
  ];
  for (const [source, scaleReferenceNote] of cases) {
    const manifest = dataset([object({
      objectId: 'real-derived-source',
      photos: [photo({ id: 'p1' }), photo({ id: 'p2', sha256: SHA_B, azimuth: 90 })],
      truth: { level: 'part-bom', source },
      expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
      scaleReferenceNote,
    })]);
    const item = buildEvidenceReport(manifest).objects[0];
    assert.equal(item.evidenceClass, 'real-appearance-only', `来源「${source}」含模型推导语义，不应升级`);
    assert.equal(item.truth.independent, false);
    assert.equal(item.supportedMetrics.realPhotoRestoration, false);
    assert.ok(gapCodes(item).includes('independent-truth-source-missing'));
  }
});

test('交叉复核：尺度说明含否定/待测语义时禁止升级，明确实物清点/实测正例保持', () => {
  const negatives = ['尚未人工实测', '未经标尺同框', '待测三轴', '标尺同框待测', 'pending manual measure'];
  for (const scaleReferenceNote of negatives) {
    const manifest = dataset([object({
      objectId: 'real-scale-pending',
      photos: [photo({ id: 'p1' }), photo({ id: 'p2', sha256: SHA_B, azimuth: 90 })],
      truth: { level: 'part-bom', source: 'manual-count-from-physical-object' },
      expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
      scaleReferenceNote,
    })]);
    const item = buildEvidenceReport(manifest).objects[0];
    assert.equal(item.evidenceClass, 'independent-evidence', '真值来源独立性与尺度来源相互独立');
    assert.equal(item.scaleAnchor.sourceKind, 'unspecified', `尺度说明「${scaleReferenceNote}」不应算实物实测`);
    assert.equal(item.supportedMetrics.scale, false);
    assert.equal(item.supportedMetrics.realPhotoRestoration, false);
    assert.ok(gapCodes(item).includes('scale-source-not-physical'));
    const gap = item.gaps.find((g) => g.code === 'scale-source-not-physical');
    assert.match(gap.nextStep, /否定|待测|尚未|未经|实物/);
  }

  const positives = [
    ['manual-count-from-physical-object', '1×2 标尺同框照 + 人工实测'],
    ['实物清点', '标尺同框'],
    ['manual-count-and-connection-map-from-physical-object', '1×2 标尺同框照 + 人工实测（同深度并排）'],
  ];
  for (const [source, scaleReferenceNote] of positives) {
    const manifest = dataset([object({
      objectId: 'real-positive',
      photos: [photo({ id: 'p1' }), photo({ id: 'p2', sha256: SHA_B, azimuth: 90 })],
      truth: { level: 'part-bom', source },
      expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
      scaleReferenceNote,
    })]);
    const item = buildEvidenceReport(manifest).objects[0];
    assert.equal(item.evidenceClass, 'independent-evidence');
    assert.equal(item.truth.independent, true);
    assert.equal(item.scaleAnchor.sourceKind, 'physical-measure');
    assert.equal(item.supportedMetrics.scale, true);
    assert.equal(item.supportedMetrics.realPhotoRestoration, true);
  }
});

test('真实还原必须有明确实物尺度来源：合成 / 未注明 / 不明来源都降级并列缺口', () => {
  const scaleNotes = ['synthetic-render-of-known-model', 'some unclear note', ''];
  for (const scaleReferenceNote of scaleNotes) {
    const manifest = dataset([object({
      objectId: 'real-scale-ambiguous',
      photos: [photo({ id: 'p1' }), photo({ id: 'p2', sha256: SHA_B, azimuth: 90 })],
      truth: { level: 'part-bom', source: 'manual-count-from-physical-object' },
      expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
      scaleReferenceNote,
    })]);
    const item = buildEvidenceReport(manifest).objects[0];
    assert.equal(item.evidenceClass, 'independent-evidence', '真值独立性与尺度来源是两个独立维度');
    assert.equal(item.truth.independent, true);
    assert.equal(item.supportedMetrics.scale, false, `尺度来源「${scaleReferenceNote || '(空)'}」不能支撑 scale 指标`);
    assert.equal(item.supportedMetrics.realPhotoRestoration, false);
    const expectedGap = scaleReferenceNote === '' ? 'scale-anchor-undocumented' : 'scale-source-not-physical';
    assert.ok(gapCodes(item).includes(expectedGap), `期望缺口 ${expectedGap}，实际 ${gapCodes(item).join(',')}`);
    const gap = item.gaps.find((g) => g.code === expectedGap);
    assert.match(gap.nextStep, /标尺|实测|实物/);
  }
});

test('modelPath 不能推断独立实物真值：重建/渲染来源即使写了 part-bom 也不升级', () => {
  const sources = [
    'synthetic-render-of-known-model',
    'reconstructed-from-lantern-v10',
    'derived-from-model',
  ];
  for (const source of sources) {
    const manifest = dataset([object({
      objectId: 'lantern-model-only',
      truth: {
        level: 'part-bom',
        source,
        modelPath: 'examples/lantern.reconstructed.v10.brick.json',
      },
    })]);
    const item = buildEvidenceReport(manifest).objects[0];
    assert.equal(item.evidenceClass, 'real-appearance-only', `来源「${source}」不应被判独立证据`);
    assert.equal(item.truth.independent, false);
    assert.equal(item.truth.modelPathReferenced, true);
    assert.equal(item.supportedMetrics.realPhotoRestoration, false);
    assert.ok(gapCodes(item).includes('independent-truth-source-missing'), `来源「${source}」应提示独立来源缺失`);
    const serialized = JSON.stringify(item);
    assert.ok(!serialized.includes('lantern.reconstructed.v10.brick.json'), '路径本身不输出');
  }
});

test('非法 / 缺来源的真值不升级；构造夹具不能冒充真实照片还原', () => {
  const noSource = buildEvidenceReport(dataset([object({
    truth: { level: 'part-bom', source: '' },
  })])).objects[0];
  assert.equal(noSource.evidenceClass, 'real-appearance-only');
  assert.ok(gapCodes(noSource).includes('independent-truth-source-missing'));

  const vagueSource = buildEvidenceReport(dataset([object({
    truth: { level: 'part-bom', source: 'x' },
  })])).objects[0];
  assert.equal(vagueSource.evidenceClass, 'real-appearance-only', '含糊来源不应被当成独立实物证据');
  assert.ok(gapCodes(vagueSource).includes('independent-truth-source-missing'));

  const fixture = buildEvidenceReport(dataset([object({
    sourceType: 'constructed-fixture',
    truth: { level: 'part-bom', source: 'synthetic-fixture' },
  })])).objects[0];
  assert.equal(fixture.evidenceClass, 'constructed-fixture');
  assert.equal(fixture.supportedMetrics.perPart, true);
  assert.equal(fixture.supportedMetrics.realPhotoRestoration, false);
  assert.ok(gapCodes(fixture).includes('real-photo-evidence-missing'));
});

test('尺度锚：合法但无来源说明只算 undocumented；非法形状不算合法锚', () => {
  const undocumented = buildEvidenceReport(dataset([object({
    expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
  })])).objects[0];
  assert.equal(undocumented.scaleAnchor.valid, true);
  assert.equal(undocumented.scaleAnchor.provenance, 'undocumented');
  assert.equal(undocumented.supportedMetrics.scale, false);
  assert.ok(gapCodes(undocumented).includes('scale-anchor-undocumented'));

  const invalid = buildEvidenceReport(dataset([object({
    expectedDims: { xStuds: '10', zStuds: 10, yPlates: 36 },
    scaleReferenceNote: '标尺同框照',
  })])).objects[0];
  assert.equal(invalid.scaleAnchor.valid, false);
  assert.equal(invalid.scaleAnchor.provenance, 'missing');
  assert.ok(gapCodes(invalid).includes('scale-anchor-invalid'));
  assert.equal(invalid.supportedMetrics.scale, false);
});

// ---------------------------------------------------------------- 留出隔离与 CLI

const HOLDOUT_ID = 'SECRET-holdout-object-xyz';
const HOLDOUT_FILE = 'SECRET/holdout/photo-xyz.png';
const HOLDOUT_MODEL = 'SECRET/holdout/truth-xyz.brick.json';
const HOLDOUT_NOTE = 'SECRET holdout scale reference xyz';

const isolatedDataset = () => dataset([
  object({ objectId: 'dev-visible', familyId: 'dev-family' }),
  object({
    objectId: HOLDOUT_ID,
    familyId: 'holdout-family',
    split: 'holdout',
    photos: [photo({ id: 'secret-photo', file: HOLDOUT_FILE, sha256: SHA_B })],
    truth: { level: 'physical-build', source: 'SECRET holdout truth xyz', modelPath: HOLDOUT_MODEL },
    expectedDims: { xStuds: 99, zStuds: 99, yPlates: 99 },
    scaleReferenceNote: HOLDOUT_NOTE,
  }),
]);

test('留出隔离：报告只含 dev 对象，holdout 内容、路径与真值一律不进入', () => {
  const report = buildEvidenceReport(isolatedDataset());
  assert.equal(report.summary.devObjects, 1);
  assert.equal(report.summary.holdoutObjectsExcluded, 1);
  assert.deepEqual(report.objects.map((o) => o.objectId), ['dev-visible']);
  const serialized = JSON.stringify(report);
  for (const secret of [HOLDOUT_ID, HOLDOUT_FILE, HOLDOUT_MODEL, HOLDOUT_NOTE, 'SECRET holdout truth xyz', 'secret-photo']) {
    assert.ok(!serialized.includes(secret), `证据报告不应包含留出内容：${secret}`);
  }
});

const SECRETS = [
  HOLDOUT_ID, HOLDOUT_FILE, HOLDOUT_MODEL, HOLDOUT_NOTE,
  'SECRET holdout truth xyz', 'secret-photo',
];
const assertNoSecrets = (text) => {
  for (const secret of SECRETS) {
    assert.ok(!text.includes(secret), `输出不应包含留出内容：${secret}`);
  }
};

/** 带警告的输入：dev / holdout 都有未审掩膜，普通模式的 warning 会点名留出照片。 */
const isolatedDatasetWithWarnings = () => {
  const manifest = isolatedDataset();
  manifest.objects[0].photos[0].maskReviewed = false;
  manifest.objects[1].photos[0].maskReviewed = false;
  return manifest;
};

test('CLI --evidence --json：整份 stdout 只有 evidence，holdout 内容/路径零出现', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-evidence-'));
  const file = path.join(dir, 'dataset.json');
  fs.writeFileSync(file, JSON.stringify(isolatedDatasetWithWarnings()), 'utf8');
  try {
    const result = runCliRaw(file, '--evidence', '--json');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '', '证据模式不得向 stderr 输出任何清单内容');
    assertNoSecrets(result.stdout);
    assertNoSecrets(result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(payload), ['evidence'], '不得再混入 scaleAnchors/validation 等详情');
    assert.equal(payload.evidence.summary.devObjects, 1);
    assert.equal(payload.evidence.summary.holdoutObjectsExcluded, 1);
    assert.equal(payload.evidence.objects[0].maskReview.unreviewed, 1, 'dev 未审掩膜如实计入');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --evidence 简洁中文：只输出证据报告与计数，不输出 warning 明细或 holdout 路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-evidence-'));
  const file = path.join(dir, 'dataset.json');
  fs.writeFileSync(file, JSON.stringify(isolatedDatasetWithWarnings()), 'utf8');
  try {
    const result = runCliRaw(file, '--evidence');
    assert.equal(result.status, 0, result.stderr);
    const { stdout, stderr } = result;
    assert.match(stdout, /开发集证据报告/);
    assert.match(stdout, /逐个开发对象/);
    assert.match(stdout, /汇总缺失项与下一步/);
    assert.match(stdout, /dev-visible/);
    assert.match(stdout, /holdout 对象 1 个不进入本报告/);
    assert.match(stdout, /闸门：通过（error 0 条 · 分组泄漏 0 条/);
    assert.ok(!stdout.includes('警告：'), '带警告输入也不得在证据模式打印警告明细');
    assert.equal(stderr, '', '证据模式 stderr 必须为空');
    assertNoSecrets(stdout);
    assertNoSecrets(stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --evidence --report：报告文件只有 generatedAt/evidence，整份文件无 holdout 内容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-evidence-'));
  const file = path.join(dir, 'dataset.json');
  const reportPath = path.join(dir, 'report.json');
  fs.writeFileSync(file, JSON.stringify(isolatedDatasetWithWarnings()), 'utf8');
  try {
    const result = runCliRaw(file, '--evidence', '--report', reportPath, '--json');
    assert.equal(result.status, 0, result.stderr);
    assertNoSecrets(result.stdout);
    assertNoSecrets(result.stderr);
    const text = fs.readFileSync(reportPath, 'utf8');
    assertNoSecrets(text);
    const saved = JSON.parse(text);
    assert.deepEqual(Object.keys(saved), ['generatedAt', 'evidence']);
    assert.equal(saved.evidence.summary.devObjects, 1);
    assert.equal(saved.evidence.summary.holdoutObjectsExcluded, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --evidence 禁止与详情模式混用：用法错误且不回显清单内容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-evidence-'));
  const file = path.join(dir, 'dataset.json');
  fs.writeFileSync(file, JSON.stringify(isolatedDatasetWithWarnings()), 'utf8');
  const conflicts = [
    ['--optimizer-view', 'dev-visible'],
    ['--split', 'dev'],
    ['--check-inputs', path.join(dir, 'spec.json')],
    ['--holdout-status', path.join(dir, 'plan.json')],
    ['--part-f1', path.join(dir, 'gt.json')],
    ['--ceilings', path.join(dir, 'ceilings.json')],
    ['--floors', '0.3,0.2,0.1'],
  ];
  try {
    for (const [flag, value] of conflicts) {
      const result = runCliRaw(file, '--evidence', flag, value, '--json');
      assert.equal(result.status, 2, `混用 ${flag} 应为用法错误`);
      assert.match(result.stderr, new RegExp(`--${flag.slice(2)}`));
      assertNoSecrets(result.stdout);
      assertNoSecrets(result.stderr);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --evidence --strict：error/分组泄漏仍退出 1，但明细不外泄', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-evidence-'));
  const file = path.join(dir, 'dataset.json');
  const manifest = isolatedDataset();
  manifest.objects[1].familyId = manifest.objects[0].familyId; // 同一 familyId 跨 dev/holdout → 泄漏
  fs.writeFileSync(file, JSON.stringify(manifest), 'utf8');
  try {
    for (const extra of [['--json'], []]) {
      const result = runCliRaw(file, '--evidence', '--strict', ...extra);
      assert.equal(result.status, 1, `--strict 应在泄漏时退出 1（${extra.join(' ') || '中文'}）`);
      assertNoSecrets(result.stdout);
      assertNoSecrets(result.stderr);
      assert.ok(!result.stdout.includes('分组泄漏：发现'));
      if (extra.length === 0) assert.match(result.stdout, /闸门：未通过（error 0 条 · 分组泄漏 1 条/);
      else assert.deepEqual(Object.keys(JSON.parse(result.stdout)), ['evidence']);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 默认行为不变：不加 --evidence 时 JSON/中文输出都不带证据报告', () => {
  const json = JSON.parse(runCli(FIXTURE_REL, '--json'));
  assert.equal(Object.hasOwn(json, 'evidence'), false);
  assert.ok(json.scaleAnchors, '普通模式仍输出 scaleAnchors');
  const human = runCli(FIXTURE_REL);
  assert.ok(!human.includes('开发集证据报告'));
  assert.match(human, /清单：dataset.dev.v1/);
});
