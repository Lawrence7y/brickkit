/**
 * Phase 41 独立验收：真实 CLI 的零件误装恢复链路。
 *
 * 只新增本文件。夹具用生产 createBuilder + 真实合并目录；照片/掩膜写在 os.tmpdir，
 * 用真值模型解析投影并按 SHA-256 双绑定；驱动真实 cli/brickkit.mjs 的
 * review-part-hypotheses。基线模型只故意写错目标实例件号，不写真值姿态/身份、不伪造锁。
 *
 * 覆盖：自动搜索（截断，不得唯一）、窄域唯一恢复（未截断）、正确基线负例、
 * 同形异接口 3004↔11211 弃权+局部特写、硬锁零试换、输入只读与确定性。
 * 不把零候选、exit 0 或 skip 当成功。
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
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-review-part-hypotheses/1';
const SIZE = 224;
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase41-recovery-'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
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

/** 非对称支撑：3001 底座 + 一端 3003 静态地标 + 另一端目标实例，避免配准吸收残差。 */
function buildModel(targetPart, { locked = false } = {}) {
  const b = createBuilder({ catalog, meta: { name: 'phase41-recovery', front: '+z' } });
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'landmark', on: 'base', stud: 0, step: 2 });
  b.add(targetPart, 4, { id: 'target', on: 'base', stud: 6, step: 2 });
  const model = b.model();
  if (locked) model.parts.find((p) => p.id === 'target').locked = true;
  return model;
}

const VIEWS = [
  { id: 'front', az: 0, el: 0 },
  { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 },
  { id: 'left', az: 270, el: 0 },
  { id: 'front-up', az: 0, el: 35 },
  { id: 'right-up', az: 90, el: 35 },
  { id: 'back-up', az: 180, el: 35 },
  { id: 'left-up', az: 270, el: 35 },
];
// 同形异接口场景避开 +z：11211 的侧凸点朝 +z，从背后 hemisphere 观察不可见。
const BACK_VIEWS = [
  { id: 'back-left', az: 135, el: 0 },
  { id: 'back', az: 180, el: 0 },
  { id: 'back-right', az: 225, el: 0 },
  { id: 'back-up', az: 180, el: 35 },
  { id: 'back-down', az: 180, el: -35 },
];

async function writeFixture(tmp, { truthPart, baselinePart, views = VIEWS, locked = false, allowSame = false }) {
  const truth = buildModel(truthPart);
  const baseline = buildModel(baselinePart, { locked });
  const truthCheck = validate(truth, catalog, STRICT_OPTS);
  const baseCheck = validate(baseline, catalog, STRICT_OPTS);
  assert.equal(truthCheck.ok, true, `truth model must be legal: ${JSON.stringify(truthCheck.errors)}`);
  assert.equal(baseCheck.ok, true, `baseline model must be legal: ${JSON.stringify(baseCheck.errors)}`);
  if (!allowSame) assert.notEqual(truthPart, baselinePart, 'recovery scenario must start from a deliberately wrong part number');

  const photosDir = path.join(tmp, 'photos');
  const masksDir = path.join(tmp, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const manifest = [];
  for (const view of views) {
    const raster = projectVisibleOwners(truth, catalog, {
      az: view.az, el: view.el, w: SIZE, h: SIZE, pad: 0.08,
    });
    assert.ok(raster.ids.includes('target'), `${view.id}: 真值投影必须包含目标实例`);
    const raw = Buffer.alloc(SIZE * SIZE * 4);
    const rawMask = Buffer.alloc(SIZE * SIZE * 4);
    for (let i = 0; i < raster.mask.length; i++) {
      const on = raster.mask[i] === 1;
      raw[i * 4] = on ? 200 : 245;
      raw[i * 4 + 1] = on ? 50 : 245;
      raw[i * 4 + 2] = on ? 50 : 245;
      raw[i * 4 + 3] = 255;
      const maskValue = on ? 255 : 0;
      rawMask[i * 4] = maskValue;
      rawMask[i * 4 + 1] = maskValue;
      rawMask[i * 4 + 2] = maskValue;
      rawMask[i * 4 + 3] = 255;
    }
    const photo = await sharp(raw, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
    const mask = await sharp(rawMask, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
    const photoFile = `${view.id}.png`;
    fs.writeFileSync(path.join(photosDir, photoFile), photo);
    fs.writeFileSync(path.join(masksDir, photoFile), mask);
    manifest.push({
      id: view.id,
      file: photoFile,
      kind: 'exterior',
      azimuth: view.az,
      elevation: view.el,
      width: SIZE,
      height: SIZE,
      sha256: sha256Hex(photo),
      foregroundMask: {
        file: path.join(masksDir, photoFile),
        photoSha256: sha256Hex(photo),
        sha256: sha256Hex(mask),
        method: 'analytic projection from truth model',
        reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return {
    truth, baseline, modelFile, photosFile, photosDir, masksDir,
    cli: ['review-part-hypotheses', modelFile, '--photos', photosFile, '--dir', photosDir, '--mask-dir', masksDir],
  };
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function commonAssertions(res, fx, modelBefore, photosBefore, filesBefore) {
  assert.equal(res.status, 0, res.stdout || res.stderr);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json.format, FORMAT);
  assert.deepEqual(res.json.errors, []);
  assert.equal(res.json.applied, 0);
  assert.equal(res.json.identityAccepted, false);
  assert.equal(res.json.modelSha256, sha256Hex(modelBefore));
  assert.ok(!res.stdout.includes(fx.modelFile) && !res.stdout.includes(fx.photosDir), '报表不得泄漏临时路径');
  assert.deepEqual(fs.readFileSync(fx.modelFile), modelBefore);
  assert.deepEqual(fs.readFileSync(fx.photosFile), photosBefore);
  assert.deepEqual(fileList(path.dirname(fx.modelFile)), filesBefore, '命令不得写回或落盘中间产物');
}

function hypothesesOf(report) {
  return (report.physical.hypotheses || []).map((h) => ({
    id: h.id,
    changes: h.changes.map((c) => ({ partId: c.partId, part: c.after.part, at: c.after.at })),
  }));
}

test('自动搜索正例：不需预告答案也能找到真值候选，但截断时严禁唯一', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...fx.cli, '--part-id', 'target', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);

    const ranked = res.json.ranking.ranked || [];
    const hypotheses = hypothesesOf(res.json);
    assert.ok(hypotheses.length > 0, '自动搜索必须产生真实候选，不能靠零候选绿测');
    assert.equal(ranked.length, hypotheses.length, '排名必须逐项覆盖候选');
    const truth = hypotheses.find((h) => h.changes.some((c) => c.partId === 'target'
      && c.part === '3004' && JSON.stringify(c.at) === JSON.stringify([3, 3, 0])));
    assert.ok(truth, `自动搜索必须包含真实件号 3004 与原位姿 [3,3,0] 的候选；实际 ${JSON.stringify(hypotheses)}`);
    const truthRank = ranked.find((r) => r.id === truth.id);
    assert.ok(truthRank.support >= 2, `真值候选必须获得独立视角支持，实际 support=${truthRank.support}`);
    assert.equal(truthRank.regress, 0, '真值候选不得有回退视角');
    assert.equal(truthRank.verdict, 'improved');
    assert.equal(res.json.physical.stats.truncated, true, '自动目录族必须如实报告截断');
    assert.equal(res.json.ranking.truncated, true);
    assert.notEqual(res.json.ranking.decision, 'review-candidate', '截断场景不得给出唯一复核候选');
    assert.equal(res.json.ranking.bestId, null);
    assert.ok(res.json.ranking.reasons.includes('truncated-pruning'));
    assert.ok(res.json.retakes.summary.totalSuggestions > 0, '并列仍需给出人工复核/补拍草稿');
    assert.ok(res.json.retakes.suggestions.length <= 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('窄域未截断正例：唯一 review-candidate、真实件号与位姿、独立视角支持', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const args = [...fx.cli, '--part-id', 'target', '--alternatives', '3004', '--max-trials', '24', '--max-retakes', '3', '--pretty'];
    const first = runCli(args);
    commonAssertions(first, fx, modelBefore, photosBefore, filesBefore);

    assert.equal(first.json.stats.stages.physical.ok, true);
    assert.equal(first.json.stats.stages.ranking.ok, true);
    assert.equal(first.json.physical.stats.truncated, false, '窄域必须可穷尽，不能截断');
    assert.equal(first.json.ranking.truncated, false);
    const ranked = first.json.ranking.ranked || [];
    const hypotheses = hypothesesOf(first.json);
    assert.equal(ranked.length, hypotheses.length);
    assert.deepEqual(ranked.map((r) => r.id).sort(), hypotheses.map((h) => h.id).sort());
    assert.equal(first.json.ranking.decision, 'review-candidate', '未截断可分正例必须给出唯一复核候选');
    assert.ok(first.json.ranking.bestId, 'bestId 必须指向真实候选');
    assert.ok(first.json.ranking.reasons.includes('unique-review-candidate'));
    const best = ranked.find((r) => r.id === first.json.ranking.bestId);
    assert.ok(best && best.verdict === 'improved');
    assert.ok(best.support >= 2, `唯一候选必须有至少两个独立视角支持，实际 ${best.support}`);
    assert.equal(best.regress, 0);
    const bestHyp = hypotheses.find((h) => h.id === best.id);
    assert.equal(bestHyp.changes.length, 1);
    assert.equal(bestHyp.changes[0].partId, 'target');
    assert.equal(bestHyp.changes[0].part, '3004', '恢复出的件号必须是真值 3004');
    assert.deepEqual(bestHyp.changes[0].at, [3, 3, 0], '恢复出的位姿必须等于真值位姿');
    assert.equal(first.json.ranking.stats.independentViewGroups >= 2, true);
    assert.ok(first.json.context.summary.contexts >= 2, '至少两个新鲜登记视角参与证据');
    assert.equal(first.json.retakes.summary.decision, 'review-candidate');
    assert.equal(first.json.retakes.summary.planned, false, '唯一明确且无并列时不强制多余补拍');

    const second = runCli(args);
    assert.equal(second.status, 0);
    assert.deepEqual(second.json, first.json, '同输入必须逐字节稳定');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('正确基线负例：不得给出唯一候选或 improved 判据', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3004', allowSame: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([...fx.cli, '--part-id', 'target', '--max-trials', '24', '--max-retakes', '3', '--pretty']);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    const ranked = res.json.ranking.ranked || [];
    assert.notEqual(res.json.ranking.decision, 'review-candidate', '正确基线不得出现唯一候选');
    assert.equal(res.json.ranking.bestId, null);
    assert.ok(!ranked.some((r) => r.verdict === 'improved'), '正确基线不得有 improved 证据');
    assert.ok(['keep', 'ambiguous', 'insufficient'].includes(res.json.ranking.decision),
      `实际决策 ${res.json.ranking.decision}`);
    assert.ok(res.json.stats.stages.ranking.ok, '弃权也是成功执行，不是失败');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('同形异接口 3004 与 11211：弃权并给局部特写，不伪造机位', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '11211', views: BACK_VIEWS });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([
      ...fx.cli, '--part-id', 'target', '--alternatives', '3004',
      '--max-trials', '1', '--max-retakes', '3', '--pretty',
    ]);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);

    assert.equal(res.json.physical.stats.evaluated, 1);
    const ranked = res.json.ranking.ranked || [];
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].verdict, 'inconclusive', '同形异接口不得判为改进');
    assert.equal(ranked[0].support, 0);
    assert.equal(ranked[0].regress, 0);
    assert.ok(res.json.ranking.reasons.includes('identical-projection'));
    assert.ok(res.json.ranking.reasons.includes('indistinguishable-from-baseline'));
    assert.notEqual(res.json.ranking.decision, 'review-candidate');
    assert.equal(res.json.ranking.bestId, null);
    const suggestions = res.json.retakes.suggestions || [];
    const details = suggestions.filter((s) => s.kind === 'detail');
    assert.ok(details.length >= 1, '同形异接口必须给出局部特写指引');
    assert.equal(suggestions.filter((s) => s.kind === 'view').length, 0,
      '不可预测的轮廓差不许包装成新机位');
    for (const d of details) {
      assert.equal(d.azimuth, null, 'detail 必须按原接口保留 null 机位');
      assert.equal(d.elevation, null, 'detail 必须按原接口保留 null 俯仰');
      assert.deepEqual(d.partIds, ['target'], '必须保留实例号');
      assert.match(d.reason, /侧接口|接口品种/);
      assert.match(d.reason, /预测|人工复核/);
    }
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实硬锁：有预算也不试换，锁来自模型本身而非伪造观察', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023', locked: true });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([
      ...fx.cli, '--part-id', 'target', '--alternatives', '3004',
      '--max-trials', '24', '--max-retakes', '3', '--pretty',
    ]);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    assert.equal(res.json.stats.trialBudget, 24);
    assert.equal(res.json.physical.stats.evaluated, 0, '硬锁必须独立阻断试换');
    assert.ok(res.json.physical.blocked.some((b) => b.code === 'target-locked' && b.partId === 'target'));
    assert.ok(!res.json.physical.blocked.some((b) => b.code === 'trial-budget-zero'));
    assert.equal(res.json.ranking.decision, 'insufficient');
    assert.deepEqual(res.json.ranking.reasons, ['no-hypotheses']);
    assert.equal(res.json.ranking.bestId, null);
    assert.equal(res.json.retakes.suggestions.length, 0);
    assert.equal(res.json.applied, 0);
    assert.equal(res.json.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实扣合窄域可穷尽：预算内评估全部组合且未截断', async () => {
  const tmp = mkTmp();
  try {
    const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
    const modelBefore = fs.readFileSync(fx.modelFile);
    const photosBefore = fs.readFileSync(fx.photosFile);
    const filesBefore = fileList(tmp);
    const res = runCli([
      ...fx.cli, '--part-id', 'target', '--alternatives', '3004',
      '--max-trials', '24', '--max-retakes', '3', '--pretty',
    ]);
    commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);
    const ph = res.json.physical;
    assert.equal(ph.stats.truncated, false);
    assert.equal(ph.stats.evaluated, ph.stats.combinations, '窄域预算必须覆盖全部组合');
    assert.ok(ph.stats.evaluated > 0);
    assert.equal(ph.stats.feasible, ph.hypotheses.length);
    for (const h of ph.hypotheses) {
      assert.ok(Array.isArray(h.changes) && h.changes.length > 0);
      for (const c of h.changes) {
        assert.equal(c.partId, 'target', '候选只能作用于请求的实例');
        assert.ok(isRecord(c.after) && typeof c.after.part === 'string');
      }
    }
    assert.ok(ph.blocked.some((b) => b.code === 'frozen-anchor-prefiltered'), '真实扣合必须冻结父件接口');
    assert.equal(res.json.ranking.decision, 'review-candidate');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('有干扰项正例：两种 alternatives 顺序均唯一恢复真值，错误几何候选同榜且非退化', async () => {
  const bestIds = [];
  const observed = [];
  for (const [order, alts] of [['truth-first', '3004,3563'], ['distractor-first', '3563,3004']]) {
    const tmp = mkTmp();
    try {
      const fx = await writeFixture(tmp, { truthPart: '3004', baselinePart: '3023' });
      const modelBefore = fs.readFileSync(fx.modelFile);
      const photosBefore = fs.readFileSync(fx.photosFile);
      const filesBefore = fileList(tmp);
      const res = runCli([
        ...fx.cli, '--part-id', 'target', '--alternatives', alts,
        '--max-trials', '24', '--max-retakes', '3', '--pretty',
      ]);
      commonAssertions(res, fx, modelBefore, photosBefore, filesBefore);

      assert.equal(res.json.physical.stats.truncated, false, '干扰项窄域也必须穷尽，不能截断');
      assert.equal(res.json.ranking.truncated, false);
      assert.equal(res.json.physical.stats.evaluated, res.json.physical.stats.combinations);
      const ranked = res.json.ranking.ranked || [];
      const hypotheses = hypothesesOf(res.json);
      assert.equal(ranked.length, hypotheses.length);
      assert.deepEqual(ranked.map((r) => r.id).sort(), hypotheses.map((h) => h.id).sort());

      // 真值 3004（h=3 砖）与错误但物理可行的 3563（h=2 弧顶砖）必须同时以非退化证据进入排名。
      const improved = ranked.filter((r) => r.verdict === 'improved' && r.regress === 0 && r.support >= 2);
      assert.ok(improved.length >= 2, `${order}: 至少两个非退化改进候选，实际 ${improved.length}`);
      const improvedParts = improved.map((r) => {
        const h = hypotheses.find((x) => x.id === r.id);
        assert.equal(h.changes.length, 1);
        assert.equal(h.changes[0].partId, 'target');
        return h.changes[0].part;
      });
      assert.ok(improvedParts.includes('3004') && improvedParts.includes('3563'),
        `${order}: 真值与不同几何干扰项必须同榜，实际 ${JSON.stringify(improvedParts)}`);
      assert.notEqual(catalog.parts['3004'].h, catalog.parts['3563'].h, '干扰项必须几何不同（高度不同）');

      assert.equal(res.json.ranking.decision, 'review-candidate', `${order}: 未截断可分场景必须唯一`);
      assert.ok(res.json.ranking.reasons.includes('unique-review-candidate'));
      const best = ranked.find((r) => r.id === res.json.ranking.bestId);
      assert.ok(best && best.verdict === 'improved' && best.regress === 0 && best.support >= 2);
      const bestHyp = hypotheses.find((h) => h.id === best.id);
      assert.equal(bestHyp.changes.length, 1);
      assert.equal(bestHyp.changes[0].partId, 'target');
      assert.equal(bestHyp.changes[0].part, '3004', `${order}: 最佳件号必须是真值 3004`);
      assert.deepEqual(bestHyp.changes[0].at, [3, 3, 0], `${order}: 最佳位姿必须是真值位姿`);
      assert.equal(res.json.ranking.stats.independentViewGroups >= 2, true);
      assert.equal(res.json.retakes.summary.decision, 'review-candidate');
      assert.equal(res.json.applied, 0);
      assert.equal(res.json.identityAccepted, false);
      bestIds.push(best.id);
      observed.push({
        order,
        alts,
        candidates: hypotheses.map((h) => h.changes[0].part),
        improved: improved.map((r) => ({ id: r.id, part: hypotheses.find((x) => x.id === r.id).changes[0].part, support: r.support, regress: r.regress })),
        bestId: best.id,
        bestPart: bestHyp.changes[0].part,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  assert.equal(bestIds.length, 2);
  assert.notEqual(bestIds[0], bestIds[1], '换输入顺序不应改变胜出证据，最佳编号随排序变化但件号仍须是真值');
  console.log(JSON.stringify({ scenario: 'distractor-positive', observed }));
});
