/**
 * Phase 41 D — real CLI acceptance for review-part-hypotheses.
 *
 * Fixtures come from tools/bench-corrections.mjs#buildFixture (production builder),
 * photos/masks are written to an OS temp directory, and every assertion drives the
 * actual cli/brickkit.mjs over child_process.  There are deliberately no skips for
 * the three parallel modules: once this suite is run, missing stages are failures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildFixture } from '../tools/bench-corrections.mjs';
import { mergeCatalogParts } from '../src/core/core.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-part-hypotheses/1';
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase41-'));
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function fileList(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      rows.push(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return rows.sort();
}

async function writeFixture(tmp, { kind = 'single', shift = 1, locked = false, stripModules = false } = {}) {
  const model = buildFixture(kind, shift, { locked });
  if (stripModules) delete model.modules;
  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const size = 224;
  const manifest = [];
  const views = [
    { id: 'front', az: 0 },
    { id: 'right', az: 90 },
    { id: 'back', az: 180 },
    { id: 'left', az: 270 },
  ];
  for (const view of views) {
    const raster = projectVisibleOwners(model, catalog, { az: view.az, el: 0, w: size, h: size, pad: 0.08 });
    assert.ok(raster.ids.length > 0, `synthetic view ${view.id} must contain real parts`);
    const rawPhoto = Buffer.alloc(size * size * 4);
    const rawMask = Buffer.alloc(size * size * 4);
    const tone = view.az === 0 ? [196, 32, 32] : view.az === 90 ? [32, 96, 196] : view.az === 180 ? [196, 160, 32] : [32, 196, 96];
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      const rgb = on ? tone : [245, 245, 245];
      rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
      const maskValue = on ? 255 : 0;
      rawMask[i * 4] = maskValue; rawMask[i * 4 + 1] = maskValue; rawMask[i * 4 + 2] = maskValue; rawMask[i * 4 + 3] = 255;
    }
    const photo = await sharp(rawPhoto, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const photoFile = `${view.id}.png`;
    fs.writeFileSync(path.join(photosDir, photoFile), photo);
    fs.writeFileSync(path.join(masksDir, photoFile), mask);
    manifest.push({
      id: view.id, file: photoFile, kind: 'exterior', azimuth: view.az, elevation: 0,
      width: size, height: size, sha256: sha256Hex(photo),
      foregroundMask: {
        file: path.join(masksDir, photoFile), photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask), method: 'synthetic projection', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    modelFile, photosFile, photosDir, masksDir, model,
    cli: ['review-part-hypotheses', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir],
  };
}

test('review-part-hypotheses 帮助与用法错误：不进入阶段流程', () => {
  const root = runCli(['--help']);
  assert.equal(root.status, 0);
  assert.match(root.stdout, /review-part-hypotheses/);

  const help = runCli(['review-part-hypotheses', '--help', '--pretty']);
  assert.equal(help.status, 0, help.stdout || help.stderr);
  assert.equal(help.json?.ok, true);
  assert.equal(help.json?.command, 'review-part-hypotheses');
  assert.equal(help.json?.output?.format, FORMAT);
  assert.match(help.json?.usage, /--max-trials/);
  assert.match(help.json?.usage, /--max-retakes/);
  assert.match(help.json?.args?.['--part-id'], /1\.\.3/);
  assert.equal(help.json?.exitCodes?.[2], '用法错误（缺参数、参数无值或格式错误）');
  assert.equal(help.json?.docs, 'docs/review-part-hypotheses.md');

  const cases = [
    ['review-part-hypotheses'],
    ['review-part-hypotheses', 'x.json'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1', '--max-trials', '101'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1', '--max-trials', '-1'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1', '--max-retakes', '6'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1,'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1,p2,p3,p4'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1,p2', '--alternatives', '3001'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1', '--alternatives'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1', '--mask-dir'],
    ['review-part-hypotheses', 'x.json', '--photos', 'p.json', '--dir', 'd', '--part-id', 'p1', '--unknown-flag'],
  ];
  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.status, 2, args.join(' '));
    assert.equal(res.json?.ok, false);
  }
});

test('review-part-hypotheses 输入错误与哈希错配：失败关闭且不泄漏路径', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp);
    const unknown = runCli([...fx.cli, '--part-id', 'not-an-instance']);
    assert.equal(unknown.status, 1, unknown.stdout || unknown.stderr);
    assert.equal(unknown.json?.ok, false);
    assert.ok(unknown.json.errors.some((e) => /part-ids/.test(e.code)));

    const badConstraints = runCli([...fx.cli, '--part-id', 'target', '--field-constraints', '{not json']);
    assert.equal(badConstraints.status, 1);
    assert.equal(badConstraints.json?.ok, false);
    assert.ok(badConstraints.json.errors.some((e) => /field-constraints/.test(e.code)));

    const firstPhoto = path.join(fx.photosDir, 'front.png');
    fs.writeFileSync(firstPhoto, Buffer.from('phase41-hash-mismatch'));
    const mismatch = runCli([...fx.cli, '--part-id', 'target']);
    assert.equal(mismatch.status, 1, mismatch.stdout || mismatch.stderr);
    assert.equal(mismatch.json?.ok, false);
    assert.ok(mismatch.json.errors.length > 0);
    assert.ok(/hash|integrity|photo/i.test(JSON.stringify(mismatch.json.errors)));
    assert.equal(mismatch.json.applied, 0);
    assert.equal(mismatch.json.identityAccepted, false);
    assert.ok(!mismatch.stdout.includes(tmp), '错误报告也不得泄漏临时绝对路径');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase41 三个并行生产模块已到位：缺模块不是可跳过的状态', () => {
  for (const rel of [
    'src/core/repair/part-hypotheses.js',
    'src/core/photos/part-hypothesis-evidence.js',
    'src/core/photos/plan-part-retakes.js',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} 必须存在，不能用 skip 掩盖未集成`);
  }
});

test('真实 CLI 完整链路：求解、排名、补拍、确定性与只读', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { kind: 'group', shift: 1, stripModules: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const args = [...fx.cli, '--part-id', 't2', '--max-trials', '24', '--max-retakes', '3', '--pretty'];

    const first = runCli(args);
    assert.equal(first.status, 0, first.stdout || first.stderr);
    assert.equal(first.json?.ok, true);
    assert.equal(first.json.format, FORMAT);
    assert.deepEqual(Object.keys(first.json).sort(), [
      'applied', 'context', 'errors', 'format', 'identityAccepted', 'limitations',
      'modelSha256', 'ok', 'physical', 'ranking', 'retakes', 'stats', 'warnings',
    ].sort());
    assert.equal(first.json.modelSha256, sha256Hex(modelBefore));
    assert.deepEqual(first.json.errors, []);
    assert.equal(first.json.applied, 0);
    assert.equal(first.json.identityAccepted, false);
    assert.ok(first.json.limitations.some((s) => /草稿|验收/.test(s)));

    assert.ok(first.json.context.summary.views >= 2, '至少两个新鲜登记视角进入摘要');
    assert.ok(first.json.context.summary.contexts >= 2);
    assert.equal(first.json.stats.reviewBudget, 0);
    assert.equal(first.json.stats.trialBudget, 24);
    assert.equal(first.json.stats.retakeBudget, 3);
    for (const stage of ['review', 'locations', 'physical', 'ranking', 'retakes']) {
      assert.equal(first.json.stats.stages[stage]?.ok, true, `${stage} stage must succeed`);
    }
    const hypotheses = first.json.physical.hypotheses;
    assert.ok(hypotheses.length > 0, '真实非零物理候选必须进入报告，不能只靠空数组绿测');
    assert.ok(Number.isInteger(first.json.physical.stats.evaluated));
    assert.ok(first.json.physical.stats.evaluated > 0);
    assert.ok(first.json.physical.stats.evaluated <= 24);
    assert.notEqual(first.json.physical.blocked, undefined);
    assert.ok(Array.isArray(first.json.physical.warnings));
    assert.ok(first.json.physical.warningCount >= first.json.physical.warnings.length);
    assert.ok(Array.isArray(first.json.ranking.ranked));
    assert.equal(first.json.ranking.ranked.length, hypotheses.length, '逐项排名必须覆盖每个物理候选');
    const physicalIds = hypotheses.map((h) => h.id).sort();
    const rankedIds = first.json.ranking.ranked.map((r) => r.id).sort();
    assert.deepEqual(rankedIds, physicalIds, '排名 id 必须与物理候选一一对应，无重复无漏排');
    assert.equal(new Set(rankedIds).size, rankedIds.length);
    assert.ok(first.json.ranking.reasons.length > 0, '弃权/保持理由必须可查');
    assert.ok(isRecord(first.json.ranking.stats));
    assert.equal(typeof first.json.ranking.truncated, 'boolean');
    assert.ok(Array.isArray(first.json.ranking.warnings));
    assert.ok('decision' in first.json.ranking);
    assert.ok('bestId' in first.json.ranking);
    assert.ok(isRecord(first.json.retakes.summary));
    assert.ok(isRecord(first.json.retakes.budget));
    assert.equal(first.json.retakes.summary.decision, first.json.ranking.decision);
    assert.equal(typeof first.json.retakes.summary.planned, 'boolean');
    if (first.json.retakes.summary.planned === false) assert.ok(typeof first.json.retakes.summary.reason === 'string');
    assert.ok(Array.isArray(first.json.retakes.suggestions));
    assert.ok(first.json.retakes.suggestions.length <= 3);
    assert.ok(Array.isArray(first.json.retakes.warnings));

    assert.ok(!first.stdout.includes(tmp), '报告不得包含临时目录绝对路径');
    assert.ok(!/"frames"\s*:\[/.test(first.stdout) && !/"contexts"\s*:\[/.test(first.stdout), '报告不得包含原始帧或上下文字段数组');
    assert.ok(!first.stdout.includes('"buffer"') && !first.stdout.includes('Int32Array'));

    const second = runCli(args);
    assert.equal(second.status, 0, second.stdout || second.stderr);
    assert.deepEqual(second.json, first.json, '同输入必须得到同报告');
    assert.deepEqual(fs.readFileSync(fx.modelFile), modelBefore);
    assert.deepEqual(fs.readFileSync(fx.photosFile), photosBefore);
    assert.deepEqual(fileList(tmp), filesBefore, '本命令不得持久化中间报告或写回输入');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实单目标 --alternatives 3022：原始夹具实体候选与完整排名', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { kind: 'single', shift: 1 });
    const res = runCli([
      ...fx.cli, '--part-id', 'target', '--alternatives', '3022',
      '--max-trials', '24', '--max-retakes', '3', '--pretty',
    ]);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    assert.equal(res.json?.ok, true, res.stdout || res.stderr);
    assert.deepEqual(res.json.errors, []);
    assert.ok(!res.stdout.includes('hypothesis-no-op'), '41B 不得再把基线同形候选交给排名阶段');

    const hypotheses = res.json.physical.hypotheses;
    assert.ok(hypotheses.length > 0, '显式替代件号必须产生真实物理候选');
    const targetChanges = hypotheses.flatMap((h) => h.changes || []).filter((c) => c.partId === 'target');
    assert.ok(targetChanges.some((c) => c.after?.part === '3022'), '至少含一个 3022 目标变更');

    assert.ok(Array.isArray(res.json.ranking.ranked));
    assert.equal(res.json.ranking.ranked.length, hypotheses.length, '排名必须完整覆盖物理候选');
    const physicalIds = hypotheses.map((h) => h.id).sort();
    const rankedIds = res.json.ranking.ranked.map((r) => r.id).sort();
    assert.deepEqual(rankedIds, physicalIds, '单目标排名 id 必须与物理候选逐一对应');
    assert.equal(new Set(rankedIds).size, rankedIds.length);
    assert.ok(Array.isArray(res.json.ranking.reasons));
    assert.ok(isRecord(res.json.ranking.stats));
    assert.equal(typeof res.json.ranking.truncated, 'boolean');
    assert.ok(!res.stdout.includes(tmp));
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('显式锁独立生效：有预算也不试换并保留弃权理由', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { shift: 1, locked: true });
    const before = fs.readFileSync(fx.modelFile);
    const res = runCli([...fx.cli, '--part-id', 'target', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json.stats.trialBudget, 24);
    assert.equal(res.json.physical.stats.evaluated, 0, '锁必须独立阻断试换，不能依赖零预算');
    assert.ok(res.json.physical.blocked.some((b) => b.code === 'target-locked'));
    assert.ok(!res.json.physical.blocked.some((b) => b.code === 'trial-budget-zero'));
    assert.equal(res.json.ranking.decision, 'insufficient');
    assert.deepEqual(res.json.ranking.reasons, ['no-hypotheses']);
    assert.equal(res.json.retakes.summary.decision, 'insufficient');
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
    assert.deepEqual(fs.readFileSync(fx.modelFile), before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('零预算独立生效：未锁定也不试换、不生成补拍', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { kind: 'group', shift: 1, stripModules: true });
    const res = runCli([...fx.cli, '--part-id', 't2', '--max-trials', '0', '--max-retakes', '0', '--pretty']);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json.stats.trialBudget, 0);
    assert.equal(res.json.stats.retakeBudget, 0);
    assert.equal(res.json.physical.stats.evaluated, 0);
    assert.ok(res.json.physical.blocked.some((b) => b.code === 'trial-budget-zero'));
    assert.ok(!res.json.physical.blocked.some((b) => b.code === 'target-locked'), '零预算场景不得锁定目标');
    assert.deepEqual(res.json.ranking.reasons, ['no-hypotheses']);
    assert.equal(res.json.retakes.summary.decision, 'insufficient');
    assert.equal(res.json.retakes.suggestions.length, 0);
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('仓库自带灯笼实图：锁生效且阶段级弃权理由/补拍摘要不被证据警告淹没', () => {
  const res = runCli([
    'review-part-hypotheses',
    'examples/lantern.reconstructed.v10.brick.json',
    '--photos', 'examples/lantern.photos.gt.json',
    '--dir', 'examples/lantern-photos-gt',
    '--part-id', 'p001',
    '--max-trials', '24',
    '--pretty',
  ]);
  assert.equal(res.status, 0, res.stdout || res.stderr);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json.context.summary.contexts, 4, '真实照片清单必须完成四视角登记');
  assert.equal(res.json.context.views.length, 4);
  assert.equal(res.json.physical.stats.evaluated, 0);
  assert.ok(res.json.physical.blocked.some((b) => b.code === 'target-locked' && b.partId === 'p001'));
  assert.equal(res.json.ranking.decision, 'insufficient', '锁定实例不产生正向身份结论');
  assert.equal(res.json.ranking.bestId, null);
  assert.deepEqual(res.json.ranking.reasons, ['no-hypotheses']);
  assert.equal(res.json.ranking.stats.usableViews, 4);
  assert.equal(res.json.ranking.truncated, false);
  assert.equal(res.json.retakes.summary.decision, 'insufficient');
  assert.equal(res.json.retakes.summary.planned, false);
  assert.equal(res.json.retakes.summary.reason, 'no-doubt-or-no-candidate');
  assert.equal(res.json.retakes.budget.maxRetakes, 3);
  assert.equal(res.json.retakes.budget.directions.total > 0, true);
  assert.equal(res.json.retakes.suggestions.length, 0);
  assert.ok(res.json.physical.warnings.some((w) => w.code === 'evidence-not-identity'));
  assert.ok(res.json.retakes.warnings.some((w) => w.code === 'no-candidates'));
  assert.ok(!res.stdout.includes(ROOT), '实图报告不得泄漏仓库绝对路径');
  assert.ok(!/"frames"\s*:\s*\[/.test(res.stdout));
  assert.ok(!res.stdout.includes('"buffer"'));
  assert.equal(res.json.applied, 0);
  assert.equal(res.json.identityAccepted, false);
});

test('字段约束真实传播到 41A：fieldChecks 与阶段警告均可查', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { kind: 'group', shift: 1, stripModules: true });
    const fieldsFile = path.join(tmp, 'fields.json');
    writeJson(fieldsFile, {
      format: 'brickkit-field-constraints/1',
      modelSha256: sha256Hex(fs.readFileSync(fx.modelFile)),
      entries: [{
        partId: 't2', authority: 'user-confirmed',
        confirmed: ['connection'], search: ['position', 'orientation'],
      }],
    });
    const res = runCli([
      ...fx.cli, '--part-id', 't2', '--field-constraints', fieldsFile,
      '--max-trials', '24', '--max-retakes', '3', '--pretty',
    ]);
    assert.equal(res.status, 0, res.stdout || res.stderr);
    assert.equal(res.json?.ok, true);
    assert.deepEqual(res.json.errors, []);
    assert.equal(res.json.stats.inputs.fieldConstraints.provided, true);
    assert.ok(res.json.stats.inputs.fieldConstraints.entries > 0);
    assert.ok(isRecord(res.json.physical.fieldChecks), '字段约束必须产生真实 fieldChecks');
    assert.ok(Number.isInteger(res.json.physical.fieldChecks.examined));
    assert.ok(Number.isInteger(res.json.physical.fieldChecks.blocked));
    assert.ok(isRecord(res.json.physical.fieldChecks.byField));
    assert.ok(Array.isArray(res.json.physical.fieldChecks.examples));
    assert.ok(res.json.physical.warnings.some((w) => w.code === 'provenance-notice'));
    assert.ok(Array.isArray(res.json.ranking.reasons));
    assert.ok(isRecord(res.json.retakes.summary));
    assert.ok(!res.stdout.includes(tmp), '字段约束报告不得泄漏临时绝对路径');
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
