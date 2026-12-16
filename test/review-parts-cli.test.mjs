import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const RESULT_FORMAT = 'brickkit-part-review/1';
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const mkTmp = (prefix = 'brickkit-review-parts-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makePatchPng(patchHex, bgHex = '#808080', size = 120) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = patchHex;
  ctx.fillRect(Math.round(size * 0.2), Math.round(size * 0.2), Math.round(size * 0.5), Math.round(size * 0.5));
  return canvas.toBuffer('image/png');
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  let json = null;
  const text = (res.stdout || '').trim();
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function makeFixture(tmp, opts = {}) {
  const photoRoot = path.join(tmp, 'photos');
  fs.mkdirSync(photoRoot, { recursive: true });

  const detailColor = opts.detailColor ?? '#B40000'; // catalog color 4 (red)
  const detailBytes = makePatchPng(detailColor);
  const exteriorBytes = makePatchPng('#F4F4F4', '#F4F4F4');
  fs.writeFileSync(path.join(photoRoot, 'detail.png'), detailBytes);
  fs.writeFileSync(path.join(photoRoot, 'exterior.png'), exteriorBytes);

  const partId = opts.partId ?? 'p1';
  const partNumber = opts.partNumber ?? '3001';
  const modelColor = opts.modelColor ?? 4;
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'review-parts-fixture', front: '+z' },
    parts: [
      { id: partId, part: partNumber, color: modelColor, at: [0, 0, 0], rot: 0, step: 1, evidence: ['ph_detail'] },
    ],
  };

  const photoSet = {
    format: 'brickbuild-photos',
    version: '0.2',
    model: 'model.brick.json',
    photos: [
      {
        id: 'ph_ext', file: 'exterior.png', kind: 'exterior', azimuth: 0, elevation: 15,
        width: 120, height: 120, sha256: sha256Hex(exteriorBytes),
      },
      {
        id: 'ph_detail', file: 'detail.png', kind: 'detail', width: 120, height: 120,
        partIds: [partId], sha256: opts.detailSha ?? sha256Hex(detailBytes),
      },
    ],
  };

  const observations = {
    format: 'brickbuild-observations',
    version: '0.1',
    photos: [{ id: 'ph_ext' }, { id: 'ph_detail' }],
    inventory: [
      { feature: '红色砖', part: [partNumber], color: [4], count: [1, 1], evidence: ['ph_detail'] },
    ],
  };

  const regions = [
    { photoId: 'ph_detail', partId, rectNorm: [0.25, 0.25, 0.5, 0.5] },
  ];

  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  const obsFile = path.join(tmp, 'observations.json');
  const regionsFile = path.join(tmp, 'regions.json');
  writeJson(modelFile, model);
  writeJson(photosFile, photoSet);
  writeJson(obsFile, observations);
  writeJson(regionsFile, regions);

  return { photoRoot, modelFile, photosFile, obsFile, regionsFile, model, photoSet, observations, regions, detailBytes };
}

function snapshotFiles(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else rows.push([path.relative(dir, full), fs.statSync(full).size]);
    }
  };
  walk(dir);
  return rows.sort((a, b) => a[0].localeCompare(b[0]));
}

// ============================================================ 1. 模块契约 / help / 用法

test('review-parts 依赖模块与 runner 均已落地且导出约定函数', async () => {
  const detail = await import('../src/core/photos/detail-scan.js');
  assert.equal(typeof detail.scanDetailPhotos, 'function');
  const partReview = await import('../src/core/photos/part-review.js');
  assert.equal(typeof partReview.buildPartReview, 'function');
  const trials = await import('../src/core/convert/trial-substitutions.js');
  assert.equal(typeof trials.trialSubstitutions, 'function');
  const runner = await import('../src/core/photos/review-runner.js');
  assert.equal(typeof runner.runPartReview, 'function');
});

test('CLI 根帮助与 review-parts --help 提供中文用法、字段和局限声明', () => {
  const rootHelp = runCli(['--help']);
  assert.equal(rootHelp.status, 0);
  assert.match(rootHelp.stdout, /review-parts/);
  assert.match(rootHelp.stdout, /--max-trials/);

  const help = runCli(['review-parts', '--help', '--pretty']);
  assert.equal(help.status, 0, help.stderr || help.stdout);
  assert.equal(help.json?.ok, true);
  assert.equal(help.json?.command, 'review-parts');
  assert.equal(help.json?.output?.format, RESULT_FORMAT);
  assert.match(help.json?.usage, /--dir/);
  assert.ok(help.json.limitations.some((s) => s.includes('单零件')));
  assert.ok(help.json.limitations.some((s) => s.includes('同姿态')));
  assert.ok(help.json.limitations.some((s) => s.includes('confirmed')));
  assert.equal(help.json.docs, 'docs/review-parts.md');
});

test('review-parts 缺参数、错误 max-trials、错误路径与畸形 regions 文件均退出 2', () => {
  const tmp = mkTmp();
  try {
    const { modelFile, photosFile, regionsFile, photoRoot } = makeFixture(tmp);
    const badRegionsFile = path.join(tmp, 'bad-regions.json');
    writeJson(badRegionsFile, { photoId: 'ph_detail' });

    const cases = [
      ['review-parts'],
      ['review-parts', modelFile],
      ['review-parts', modelFile, '--photos', photosFile],
      ['review-parts', modelFile, '--photos', photosFile, '--dir', path.join(tmp, 'no-such-dir')],
      ['review-parts', modelFile, '--photos', photosFile, '--dir', photoRoot, '--max-trials', '101'],
      ['review-parts', modelFile, '--photos', photosFile, '--dir', photoRoot, '--max-trials', '-1'],
      ['review-parts', modelFile, '--photos', photosFile, '--dir', photoRoot, '--max-trials', '1.5'],
      ['review-parts', modelFile, '--photos', photosFile, '--dir', photoRoot, '--max-trials'],
      ['review-parts', modelFile, '--photos', photosFile, '--dir', photoRoot, '--regions', badRegionsFile],
    ];
    for (const args of cases) {
      const res = runCli(args);
      assert.equal(res.status, 2, `${args.join(' ')} => ${res.status}: ${res.stdout}${res.stderr}`);
      assert.equal(res.json?.ok, false);
    }

    // 畸形 regions 条目（语义层面）不是用法错误，而是审计错误（退出 1）。
    const semanticBadRegions = path.join(tmp, 'semantic-bad-regions.json');
    writeJson(semanticBadRegions, [{ photoId: 'ph_detail', partId: 'missing-part', rectNorm: [0.25, 0.25, 0.5, 0.5] }]);
    const semantic = runCli([
      'review-parts', modelFile, '--photos', photosFile, '--dir', photoRoot, '--regions', semanticBadRegions,
    ]);
    assert.equal(semantic.status, 1);
    assert.ok(semantic.json?.errors?.some((e) => e.stage === 'regions'));
    assert.equal(semantic.json?.stages?.scan?.status, 'skipped');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================ 2. 真实 PNG 端到端

test('review-parts：真实本地 PNG + 局部色块 + 观察清单完成只读复核，退出 0 且输入不被改写', () => {
  const tmp = mkTmp();
  try {
    // 模型声明蓝砖、照片红砖：这是可行动的视觉差异假设，但只能产出建议，不能确认。
    const fixture = makeFixture(tmp, { modelColor: 1, detailColor: '#B40000' });
    const before = {
      model: fs.readFileSync(fixture.modelFile, 'utf8'),
      photos: fs.readFileSync(fixture.photosFile, 'utf8'),
      observations: fs.readFileSync(fixture.obsFile, 'utf8'),
      regions: fs.readFileSync(fixture.regionsFile, 'utf8'),
      photo: fs.readFileSync(path.join(fixture.photoRoot, 'detail.png')),
      listing: snapshotFiles(tmp),
    };

    const res = runCli([
      'review-parts', fixture.modelFile,
      '--photos', fixture.photosFile,
      '--dir', fixture.photoRoot,
      '--observations', fixture.obsFile,
      '--regions', fixture.regionsFile,
      '--max-trials', '5',
      '--pretty',
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);

    const result = res.json;
    assert.equal(result.format, RESULT_FORMAT);
    assert.equal(result.ok, true);
    assert.deepEqual(result.errors, []);
    assert.ok(Array.isArray(result.warnings));
    assert.ok(Array.isArray(result.actions));
    assert.ok(Array.isArray(result.parts) && result.parts.length >= 1);
    assert.ok(Array.isArray(result.photos));
    assert.ok(result.photos.some((row) => row.id === 'ph_detail' && row.fileIntegrity?.status === 'verified'));
    assert.equal(result.stats.appliedActions, 0);
    assert.equal(result.stats.hashMismatchPhotos, 0);
    assert.equal(result.stats.checkedLocalPhotos, 1);
    assert.equal(result.fileIntegrity.allDeclaredHashesVerified, true);
    assert.equal(result.scopeAndLimitations.actionsApplied, false);
    assert.equal(result.scopeAndLimitations.acceptedHypothesesNotConfirmed, true);
    assert.equal(result.scopeAndLimitations.noGlobalScoringChanges, true);
    assert.ok(result.scopeAndLimitations.limitations.some((s) => s.includes('同姿态')));

    for (const [name, stage] of Object.entries(result.stages)) {
      assert.ok(stage && typeof stage === 'object', `缺少阶段 ${name}`);
      assert.ok(['passed', 'failed', 'skipped', 'not-requested'].includes(stage.status), `阶段 ${name} 状态异常：${stage.status}`);
    }
    assert.notEqual(result.stages.appearance.status, 'skipped');
    assert.equal(result.stages.scan.status, 'passed');
    assert.equal(result.stages.review.status, 'passed');
    assert.equal(result.stages.physical.status, 'passed');
    assert.ok(result.actions.length >= 1, '显式视觉矛盾应产生至少一条可行动建议');
    assert.ok(result.actions.some((action) => Array.isArray(action.partIds) && action.partIds.includes('p1')));
    assert.ok(result.physical && Array.isArray(result.physical.trials));
    assert.ok(Array.isArray(result.physical.partHypotheses));
    for (const trial of result.physical.trials) {
      assert.equal(typeof trial.partId, 'string');
      assert.ok(['feasible', 'rejected', 'unverified'].includes(trial.status));
    }
    if (result.requests.length) {
      assert.ok(result.physical.partHypotheses.some((row) => row.partId === 'p1'),
        'physical 报告必须保留零件 → 假设的关联');
    } else {
      assert.deepEqual(result.physical.partHypotheses, []);
    }
    assert.ok(result.actions.every((action) => !/confirmed/i.test(JSON.stringify(action))), '动作不得把假设写成 confirmed');

    assert.equal(fs.readFileSync(fixture.modelFile, 'utf8'), before.model);
    assert.equal(fs.readFileSync(fixture.photosFile, 'utf8'), before.photos);
    assert.equal(fs.readFileSync(fixture.obsFile, 'utf8'), before.observations);
    assert.equal(fs.readFileSync(fixture.regionsFile, 'utf8'), before.regions);
    assert.equal(sha256Hex(fs.readFileSync(path.join(fixture.photoRoot, 'detail.png'))), sha256Hex(before.photo));
    assert.deepEqual(snapshotFiles(tmp), before.listing);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('review-parts：有物理假设请求时，physical 报告保留零件 → 候选假设关联', () => {
  const tmp = mkTmp();
  try {
    const fixture = makeFixture(tmp, { modelColor: 4, detailColor: '#B40000' });
    // 去掉可见证据但保留模型状态：只生成同尺寸几何假设（明确不是视觉确认）。
    const model = JSON.parse(fs.readFileSync(fixture.modelFile, 'utf8'));
    model.parts[0].status = 'inferred';
    model.parts[0].evidence = [];
    writeJson(fixture.modelFile, model);

    const res = runCli([
      'review-parts', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photoRoot,
      '--max-trials', '4',
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const request = res.json?.requests?.[0];
    assert.ok(request, '缺证零件应产生仅作实物测量的物理假设请求');
    assert.ok(Array.isArray(request.candidates) && request.candidates.length > 0, '请求必须携带真实候选件号');
    assert.equal(request.baseline?.part, '3001', '请求基线必须保留原零件号');

    const association = res.json.physical.partHypotheses.find((row) => row.partId === 'p1');
    assert.ok(association, 'physical.partHypotheses 必须按 C 的 partId 关联');
    assert.equal(association.part, '3001', 'part 必须取 C 的原始零件号，而不是 request.id');
    assert.equal(association.originalPart, '3001');
    let matchedTrials = 0;
    for (const candidate of request.candidates) {
      const hypothesis = association.hypotheses.find((h) => h.part === candidate);
      assert.ok(hypothesis, `候选 ${candidate} 必须保留真实件号映射`);
      assert.equal(hypothesis.candidate, candidate);
      assert.equal(hypothesis.originalPart, '3001');
      assert.ok(['feasible', 'rejected', 'unverified', 'untested'].includes(hypothesis.status));
      const trial = res.json.physical.trials.find((t) => t.partId === 'p1' && t.part === candidate);
      if (trial) {
        matchedTrials += 1;
        assert.equal(hypothesis.status, trial.status, '候选状态必须来自 B 的 trial');
        assert.deepEqual(hypothesis.reasons, trial.reasons, '候选理由必须来自 B 的 trial');
      } else {
        assert.equal(hypothesis.status, 'untested', '没有 trial 的候选必须明确标为 untested');
      }
    }
    assert.ok(matchedTrials > 0, '至少一条候选必须映射到 B 的实际 trial 状态');
    assert.equal(new Set(association.hypotheses.map((h) => h.part)).size, association.hypotheses.length, '候选映射不得重复');
    assert.ok(res.json.physical.trials.every((t) => typeof t.partId === 'string' && typeof t.part === 'string'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('review-parts：无局部 detail 照片的 no-op 场景仍输出完整阶段与诚实计数，退出 0', () => {
  const tmp = mkTmp();
  try {
    const fixture = makeFixture(tmp);
    // 只保留 exterior 照片，移除 detail 声明与区域标注。
    const photoSet = JSON.parse(fs.readFileSync(fixture.photosFile, 'utf8'));
    const model = JSON.parse(fs.readFileSync(fixture.modelFile, 'utf8'));
    photoSet.photos = photoSet.photos.filter((p) => p.kind === 'exterior');
    model.parts[0].evidence = [];
    writeJson(fixture.photosFile, photoSet);
    writeJson(fixture.modelFile, model);

    const res = runCli([
      'review-parts', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photoRoot, '--max-trials', '0',
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(res.json?.format, RESULT_FORMAT);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.stages?.appearance?.status, 'not-requested');
    assert.equal(res.json?.stats?.totalLocalPhotos, 0);
    assert.equal(res.json?.stats?.checkedLocalPhotos, 0);
    assert.equal(res.json?.stats?.physicalTrials, 0);
    assert.ok(Array.isArray(res.json?.actions), 'no-op 仍应返回规范的动作数组（可含补拍建议）');
    assert.deepEqual(res.json?.physical?.trials, []);
    assert.equal(res.json?.physical?.noTrialsEvaluated, true);
    assert.equal(res.json?.physical?.trialEvaluation?.noTrialsEvaluated, true);
    assert.equal(res.json?.physical?.trialEvaluation?.reasonCode, 'no-trials-evaluated');
    assert.equal(res.json?.physical?.trialEvaluation?.evaluated, 0);
    assert.equal(res.json?.physical?.stats?.baseline?.parts, 1, '零试算也必须保留基线检查');
    assert.equal(res.json?.stats?.noTrialsEvaluated, true);
    assert.ok(!res.json.physical.trials.some((t) => t.status === 'feasible'), '零试算不得出现 feasible 结果');
    assert.equal(res.json?.scopeAndLimitations?.noGeometryConfirmation, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('review-parts：单张孤立 detail 被多零件链接时本地照片行给出完整摘要而非重复证据', () => {
  const tmp = mkTmp();
  try {
    const fixture = makeFixture(tmp, { modelColor: 4, detailColor: '#B40000' });
    const model = JSON.parse(fs.readFileSync(fixture.modelFile, 'utf8'));
    const parts = Array.from({ length: 7 }, (_, index) => ({
      id: `multi${index + 1}`,
      part: '3001',
      color: 4,
      status: 'inferred',
      at: [0, index * 3, 0],
      rot: 0,
      step: index + 1,
      evidence: ['ph_detail'],
    }));
    model.parts = parts;
    writeJson(fixture.modelFile, model);
    const photoSet = JSON.parse(fs.readFileSync(fixture.photosFile, 'utf8'));
    photoSet.photos.find((p) => p.id === 'ph_detail').partIds = parts.map((p) => p.id);
    writeJson(fixture.photosFile, photoSet);

    const res = runCli([
      'review-parts', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photoRoot,
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.photos?.length, 1, '顶层只列局部照片，不重复 exterior');
    const row = res.json.photos.find((p) => p.id === 'ph_detail');
    assert.ok(row);
    assert.equal(row.kind, 'detail');
    assert.equal(row.partIds.length, 7);
    assert.equal(row.linkCount, 7);
    assert.deepEqual(row.linkedPartIds, parts.map((p) => p.id));
    assert.equal(row.overbroad?.flagged, true);
    assert.ok(row.flags.includes('overbroad-group-citation'));
    assert.equal(row.visibleEvidence?.evidenceKind, 'overbroad-view');
    assert.equal(row.visibleEvidence?.usableForIdentity, false);
    assert.equal(row.visibleEvidence?.identityAccepted, false);
    assert.equal(row.scan?.status, 'isolated');
    assert.ok(Array.isArray(row.scan?.rectNorm) && row.scan.rectNorm.length === 4);
    assert.ok(row.scan.topTieCount >= 1);
    assert.ok(row.scan.reasons.some((r) => String(r).includes('top-tie-count')));
    assert.ok(Array.isArray(row.scan.candidates) && row.scan.candidates.length > 0);
    assert.equal(typeof row.scan.candidates[0].comparisonOnly, 'boolean');
    assert.ok(Number.isInteger(row.scan.comparisonOnlyCount));
    assert.equal(row.fileIntegrity?.status, 'verified');
    assert.equal(row.review?.identityAccepted, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('review-parts：--parts-dir 自定义零件被真实目录接纳（无 missing-in-catalog 错误）', () => {
  const tmp = mkTmp();
  try {
    const customRoot = path.join(tmp, 'parts-pack');
    fs.mkdirSync(path.join(customRoot, 'parts'), { recursive: true });
    writeJson(path.join(customRoot, 'parts.json'), {
      parts: {
        '99001': { name: 'Fixture Brick 1x1', zh: '测试砖 1×1', kind: 'brick', size: [1, 1], h: 1, category: 'brick', checked: true },
      },
    });
    const fixture = makeFixture(tmp, { partId: 'custom1', partNumber: '99001', modelColor: 4, detailColor: '#B40000' });

    const res = runCli([
      'review-parts', fixture.modelFile,
      '--photos', fixture.photosFile,
      '--dir', fixture.photoRoot,
      '--parts-dir', customRoot,
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(res.json?.ok, true);
    assert.ok(!res.json.errors.some((e) => /catalog|unknown-part/i.test(`${e.code} ${e.msg}`)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================ 3. 完整性失败与 fail-closed

test('review-parts：C 回传的 audit 警告按原阶段计一次，逐 inferred 零件严格去重', () => {
  const tmp = mkTmp();
  try {
    const fixture = makeFixture(tmp, { modelColor: 4, detailColor: '#B40000' });
    const model = JSON.parse(fs.readFileSync(fixture.modelFile, 'utf8'));
    const partIds = ['inf0', 'inf1', 'inf2'];
    model.parts = partIds.map((id, index) => ({
      id, part: '3001', color: 4, status: 'inferred',
      at: [0, index * 3, 0], rot: 0, step: index + 1, evidence: ['ph_detail'],
    }));
    writeJson(fixture.modelFile, model);
    const photoSet = JSON.parse(fs.readFileSync(fixture.photosFile, 'utf8'));
    photoSet.photos.find((p) => p.id === 'ph_detail').partIds = partIds;
    writeJson(fixture.photosFile, photoSet);

    const res = runCli([
      'review-parts', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photoRoot,
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(res.json?.ok, true);

    for (const partId of partIds) {
      const rows = res.json.warnings.filter((w) => w.code === 'part-status-inferred' && w.partId === partId);
      assert.equal(rows.length, 1, `${partId} 的 inferred 警告只能计一次`);
      assert.equal(rows[0].stage, 'audit', `${partId} 的警告必须保留原始阶段`);
      assert.notEqual(rows[0].stage, 'review');
    }
    assert.equal(res.json.warnings.filter((w) => w.code === 'part-status-inferred').length, partIds.length);
    assert.equal(res.json.warnings.filter((w) => w.stage === 'review').length, 0, 'review 不得重复审计警告');
    assert.equal(res.json.warnings.length, 5, '3 条审计警告 + 2 条物理范围警告');

    assert.equal(res.json.stats.warningsByStage.audit, 3);
    assert.equal(res.json.stats.warningsByStage.review, 0);
    assert.equal(res.json.stats.warningsByStage.physical, 2);
    assert.equal(res.json.stats.rawWarningsByStage.audit, 3);
    assert.equal(res.json.stats.rawWarningsByStage.review, 3, 'review 原始回传仍应保留可诊断计数');
    assert.equal(res.json.stats.propagatedWarningsByStage.review, 3);
    assert.equal(res.json.stats.repeatedIssuesSuppressed, 3);
    assert.equal(res.json.stages.review.rawWarnings, 3);
    assert.equal(res.json.stages.review.warnings, 0);
    assert.equal(res.json.stages.review.propagatedWarnings, 3);
    assert.equal(res.json.stages.review.repeatedWarnings, 3);
    assert.equal(res.json.stats.warnings, res.json.warnings.length);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('review-parts：SHA-256 不匹配退出 1，错误带阶段且依赖阶段全部跳过', () => {
  const tmp = mkTmp();
  try {
    const fixture = makeFixture(tmp, { detailSha: '0'.repeat(64) });
    const before = fs.readFileSync(fixture.modelFile, 'utf8');
    const res = runCli([
      'review-parts', fixture.modelFile, '--photos', fixture.photosFile, '--dir', fixture.photoRoot,
      '--regions', fixture.regionsFile,
    ]);
    assert.equal(res.status, 1);
    assert.equal(res.json?.format, RESULT_FORMAT);
    assert.equal(res.json?.ok, false);
    assert.ok(res.json.errors.some((e) => e.code === 'local-photo-hash-mismatch' && e.stage === 'integrity'));
    assert.equal(res.json.stats.hashMismatchPhotos, 1);
    assert.equal(res.json.fileIntegrity.allDeclaredHashesVerified, false);
    for (const name of ['audit', 'appearance', 'scan', 'review', 'physical']) {
      assert.equal(res.json.stages[name].status, 'skipped', `${name} 必须在完整性失败后跳过`);
    }
    assert.equal(res.json.blockedAt, 'integrity');
    assert.deepEqual(res.json.actions, []);
    assert.deepEqual(res.json.physical.trials, []);
    assert.equal(fs.readFileSync(fixture.modelFile, 'utf8'), before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
