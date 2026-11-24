import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate, snapPart } from '../src/core/core.js';
import {
  RULES,
  OPTIONAL_RULES,
  partitionModelModules,
  stepOneByNPart,
  adjustCantileverSpan,
  compileColorCorrections,
  completeBilateralSymmetry,
  compilePrescriptionsToActions,
  applyRevisionActions,
  reviseFromDiagnosis,
  modelRevisionHash,
  planHashOf,
} from '../src/core/photo-revise.js';
import {
  createPhotoLoopExecutors,
  realCalibrateFromTask,
  loopContextFromTask,
  runStageTask,
} from '../tools/photo-loop-executors.mjs';
import {
  evaluateExportGate,
  evaluateDeliveryGate,
  collectObservationCheck,
  createLoopContext,
  summarizeSession,
} from '../tools/photo-loop.mjs';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const cat = {
  parts: mergeCatalogParts(ext, curated),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

const mkDiag = (thickness = 0.3, opts = {}) => ({
  layerProfile: {
    profile: [
      {
        band: 1,
        yPlates: [0, 4],
        modelMeanRelWidth: 1,
        photoMeanRelWidth: 1.3,
        thicknessMismatch: thickness,
        deltaStuds: opts.deltaStuds ?? 0,
        photoDominantColor: opts.photoDominantColor ?? '红',
      },
    ],
  },
  prescriptions: opts.prescriptions ?? [
    { band: 1, thicknessMismatch: thickness, issue: 'band 1 test' },
  ],
});

test('F14: partitionModelModules 隔离 SNOT/机制子模块后，允许只修订纯堆叠模块而不触发全局拒绝', () => {
  const b0 = { id: 'b0', part: '3958', color: 71, at: [0, 0, 0], rot: 0, up: '+y', step: 1, module: 'base' };
  const b1 = { id: 'b1', part: '3020', color: 15, at: [0, 1, 0], rot: 0, up: '+y', step: 2, module: 'base' };
  const snotCore = { id: 't0', part: '87087', color: 4, at: [5, 1, 2], rot: 0, up: '+y', step: 3, module: 'turret' };
  const sidePlate = snapPart(snotCore, cat.parts['87087'], 1, { id: 't1', part: '3024', color: 4, step: 3, module: 'turret', snot: 0 }, cat.parts['3024'], 0);
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'f14-mixed' },
    modules: [
      { id: 'base' },
      { id: 'turret', subassembly: true },
    ],
    steps: [
      { n: 1, title: '底座' },
      { n: 2, title: '堆叠甲' },
      { n: 3, title: '预装SNOT炮塔' },
      { n: 4, title: '合拢炮塔', attach: 'turret' },
    ],
    mechanisms: [
      { id: 'hatch_turret', type: 'removable', parts: ['t0', 't1'], offset: [0, 2, 0] },
    ],
    parts: [b0, b1, snotCore, sidePlate],
  };

  assert.equal(validate(model, cat).ok, true, '初始夹具模型本身必须通过 validate');

  const part = partitionModelModules(model);
  assert.deepEqual(part.stackModules, ['base']);
  assert.deepEqual(part.sensitiveModules, ['turret']);
  assert.deepEqual(part.stackPartIds.sort(), ['b0', 'b1']);
  assert.deepEqual(part.sensitivePartIds.sort(), ['t0', 't1']);

  // 默认仍遵守 [W7][B14] 门禁
  const defaultPlan = compilePrescriptionsToActions(model, mkDiag(0.3), cat, {});
  assert.equal(defaultPlan.ok, false);
  assert.ok(defaultPlan.gate.includes('mechanism-model') || defaultPlan.gate.includes('snot-model'));

  // isolateSafeModules:true 时仅对纯堆叠模块 b1 产出 R1 动作（3958 非严格的 2x4，只有 b1=3020 参与，且不与 turret 穿模）
  const isolatedPlan = compilePrescriptionsToActions(model, mkDiag(0.3), cat, { isolateSafeModules: true });
  assert.equal(isolatedPlan.ok, true);
  assert.deepEqual(isolatedPlan.gate, []);
  assert.equal(isolatedPlan.actions.length, 1);
  assert.equal(isolatedPlan.actions[0].target.partInstanceId, 'b1');
  assert.equal(isolatedPlan.actions[0].repair.replacePartId, '3001');
  assert.deepEqual(isolatedPlan.isolated.sensitiveModules, ['turret']);

  const res = reviseFromDiagnosis(model, mkDiag(0.3), cat, {
    isolateSafeModules: true,
    spare: [{ part: '3001', color: 15, qty: 2 }],
  });
  assert.equal(res.status, 'applied', JSON.stringify(res.rejected));
  assert.equal(res.changed, 1);
  assert.equal(res.model.parts.find((p) => p.id === 'b1').part, '3001');
  assert.equal(res.model.parts.find((p) => p.id === 't1').up, sidePlate.up);
});

test('F15: stepOneByNPart 与 adjustCantileverSpan 自动处理 -x 负向悬臂起点内移并验证顺砌接缝', () => {
  assert.deepEqual(RULES, ['R1', 'R4']);
  assert.deepEqual(OPTIONAL_RULES, ['R2', 'R3']);

  const up = stepOneByNPart('3004', 1, cat);
  assert.equal(up.toPart, '3622');
  assert.equal(up.fromSpan, 2);
  assert.equal(up.toSpan, 3);
  const down = stepOneByNPart('3010', -1, cat);
  assert.equal(down.toPart, '3622');

  // 对称平台 + -x 负向悬臂：缩减时必须把 min 角点 x 向内(+x)移动，保持 max 端锚固
  const model = {
    meta: { name: 'f15-cantilever' },
    parts: [
      { id: 'core', part: '3001', color: 71, at: [2, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'arm_neg', part: '3010', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 }, // [0..4] on core [2..6]
      { id: 'arm_pos', part: '3622', color: 4, at: [4, 3, 1], rot: 0, up: '+y', step: 2 }, // [4..7]
    ],
  };
  const shrunk = adjustCantileverSpan(model, cat, 'arm_neg', -1, { anchorSide: 'auto' });
  assert.equal(shrunk.ok, true, shrunk.detail);
  assert.equal(shrunk.toPart, '3622');
  assert.equal(shrunk.anchorSide, 'max');
  assert.deepEqual(shrunk.toAt, [1, 3, 0], '负向悬臂从 1x4 缩到 1x3 后 min.x 必须从 0 移至 1');
  assert.equal(shrunk.validate.ok, true);

  // 通过 compilePrescriptionsToActions + applyRevisionActions (R2) 端到端闭环
  const diag = mkDiag(0, { deltaStuds: -1.5, prescriptions: [] });
  const r2Plan = compilePrescriptionsToActions(model, diag, cat, {
    allowCantileverAdjust: true,
    maxActions: 2,
  });
  assert.equal(r2Plan.ok, true);
  assert.ok(r2Plan.rules.includes('R2'));
  assert.equal(r2Plan.actions[0].op, 'adjust-span');

  const applied = reviseFromDiagnosis(model, diag, cat, {
    allowCantileverAdjust: true,
    maxActions: 2,
    spare: [
      { part: '3622', color: 4, qty: 4 },
      { part: '3004', color: 4, qty: 4 },
    ],
  });
  assert.ok(applied.changed >= 1);
  assert.equal(validate(applied.model, cat, { seamAudit: true, motionAudit: true }).ok, true);
});

test('F16: compileColorCorrections 只改 color 不改位姿，completeBilateralSymmetry 补全对侧手性件且 0 穿模', () => {
  const model = {
    meta: { name: 'f16-color-sym' },
    parts: [
      { id: 'base', part: '3007', color: 71, at: [0, 0, 2], rot: 0, up: '+y', step: 1 }, // 2x8 base [0..8]
      { id: 'brick_blue', part: '3004', color: 1, at: [3, 3, 2], rot: 0, up: '+y', step: 2 },
      { id: 'wing_l', part: '3023', color: 14, at: [0, 3, 2], rot: 0, up: '+y', step: 3 },
    ],
  };
  const diffReport = {
    photos: [
      {
        id: 'front',
        score: 0.78,
        degraded: false,
        structuralGate: { passed: true },
        attribution: {
          colorMismatchParts: [{ part: 'brick_blue', count: 140, ratio: 0.5 }],
          missingAdjacentParts: [{ part: 'base', count: 80, ratio: 0.4 }, { part: 'wing_l', count: 60, ratio: 0.3 }],
        },
      },
    ],
  };

  const diag = mkDiag(0, { photoDominantColor: '红', prescriptions: [] });
  const colorPlan = compileColorCorrections(model, diag, diffReport, cat, {});
  assert.equal(colorPlan.ok, true);
  assert.equal(colorPlan.actions[0].target.partInstanceId, 'brick_blue');
  assert.equal(colorPlan.actions[0].color, 4);

  const colorRes = applyRevisionActions(model, cat, colorPlan, {
    diagnosis: diag,
    diffReport,
    spare: [{ part: '3004', color: 4, qty: 1 }],
  });
  assert.equal(colorRes.status, 'applied', JSON.stringify(colorRes.rejected));
  const updatedBrick = colorRes.model.parts.find((p) => p.id === 'brick_blue');
  assert.equal(updatedBrick.color, 4);
  assert.deepEqual(updatedBrick.at, [3, 3, 2]);
  assert.equal(updatedBrick.rot, 0);

  // 未传 diffReport 直接伪造 R3 改色计划必须被 partitionPlanActions / applyRevisionActions 拒绝
  const forgedColor = applyRevisionActions(model, cat, colorPlan, {
    spare: [{ part: '3004', color: 4, qty: 1 }],
  });
  assert.equal(forgedColor.status, 'rejected');
  assert.equal(forgedColor.rejected[0].code, 'plan-not-derivable');

  // 双侧对称补全：wing_l 在 [0..2] 相对 base([0..8], center=4) 补出 right 侧 [6..8] 镜像件
  const symRes = completeBilateralSymmetry(model, cat, {
    photos: [{ id: 'front', degraded: false, attribution: { missingAdjacentParts: [{ part: 'wing_l', count: 50 }] } }],
  }, { center: 4 });
  assert.equal(symRes.ok, true, JSON.stringify(symRes.skipped));
  assert.equal(symRes.added.length, 1);
  assert.deepEqual(symRes.added[0].at, [6, 3, 2]);
  assert.equal(validate(symRes.model, cat, { seamAudit: true, motionAudit: true }).ok, true);
});

test('F17: createPhotoLoopExecutors 默认注册 calibrate 执行器且走 headless realCalibrateFromTask', async () => {
  const executors = createPhotoLoopExecutors();
  assert.equal(typeof executors['photo-inspect'], 'function');
  assert.equal(typeof executors['photo-diff'], 'function');
  assert.equal(typeof realCalibrateFromTask, 'function');

  // 缺输入时安全返回结构化响应，不抛未捕获异常
  const miss = await realCalibrateFromTask({});
  assert.equal(miss.best, null);
  assert.equal(miss.error, 'calibrate-inputs-missing');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f17-exec-'));
  try {
    const loop = loopContextFromTask({
      paths: { root: ROOT, sessionDir: tmp },
      sessionId: 's1',
      store: { paths: { sessionDir: tmp }, getVersions: () => ({ model: { sha: 'a' }, photos: { hash: 'b' } }) },
      task: { inputVersion: { modelSha: 'a', photoHash: 'b' } },
      params: { preset: 'ortho-minimal', noBrowser: true },
    }, { preset: 'ortho-minimal', noBrowser: true });
    assert.equal(loop.opts.preset, 'ortho-minimal');
    assert.equal(loop.opts.noBrowser, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F18: evaluateExportGate 与 evaluateDeliveryGate 对 obs-poisoned-evidence 双重阻断', () => {
  const poisonedCheck = {
    ok: false,
    errors: [
      { code: 'obs-poisoned-evidence', msg: '前视照片分数未过门禁', photo: 'front' },
    ],
    warnings: [],
  };

  const healthyBase = {
    pose: { passed: true },
    modelPresent: true,
    reconstruction: null,
    validateRun: { runId: 'v1' },
    diffRun: { runId: 'd1' },
    validation: { ok: true },
    diff: { ok: true, validPhotoIds: ['front'], missingPhotoIds: [] },
    bindings: { modelSha: 'abc', photoHash: 'def' },
    evidence: { missing: [], photoCountExpected: 1, photoCountPresent: 1, complete: true },
    requiredPhotoIds: ['front'],
  };

  const cleanGate = evaluateExportGate(healthyBase);
  assert.equal(cleanGate.passed, true);

  const blockedGate = evaluateExportGate({ ...healthyBase, observationCheck: poisonedCheck });
  assert.equal(blockedGate.passed, false);
  assert.ok(blockedGate.reasons.some((r) => r.includes('obs-poisoned-evidence')));

  const blockedDelivery = evaluateDeliveryGate({
    exportGate: cleanGate,
    evidence: { complete: true },
    observationCheck: poisonedCheck,
  });
  assert.equal(blockedDelivery.formal, false);
  assert.ok(blockedDelivery.reasons.some((r) => r.includes('obs-poisoned-evidence')));
});

test('F19: CLI check-photos 支持 --preset 与 --bom 参数过滤并校验分层完整度', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f19-cli-'));
  try {
    const photosFile = path.join(tmp, 'photos.json');
    const bomFile = path.join(tmp, 'bom.json');
    fs.writeFileSync(photosFile, JSON.stringify({
      photos: [
        { id: 'f', file: 'f.png', azimuth: 0, elevation: 0 },
        { id: 'r', file: 'r.png', azimuth: 90, elevation: 0 },
        { id: 'b', file: 'b.png', azimuth: 180, elevation: 0 },
        { id: 'l', file: 'l.png', azimuth: 270, elevation: 0 },
        { id: 't', file: 't.png', kind: 'top', azimuth: 0, elevation: 88 },
      ],
    }), 'utf8');
    fs.writeFileSync(bomFile, JSON.stringify({
      parts: [{ part: '3001', qty: 2 }, { part: '3004', qty: 4 }],
    }), 'utf8');

    const res = spawnSync(process.execPath, [
      path.join(ROOT, 'cli/brickkit.mjs'),
      'check-photos', photosFile,
      '--preset', 'ortho-minimal',
      '--bom', bomFile,
    ], { cwd: ROOT, encoding: 'utf8' });

    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.preset, 'ortho-minimal');
    assert.equal(parsed.complete, true);
    assert.equal(parsed.tier.ok, true);
    assert.ok(parsed.bomCatalog);
    assert.equal(parsed.bomCatalog.partCount, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('F20: 新增 cottage.v1 与 mecha.v1 冻结基准清单元数据、SHA 锚点、5 视角完整度与负向隔离校验', () => {
  const cases = [
    {
      name: 'cottage.v1',
      manifest: 'bench/manifests/cottage.v1.json',
      anchor: 'bench/manifests/cottage.v1.expectation.sha256',
      negId: 'cottage-pin-incomplete',
      negModel: 'examples/fixtures/cottage.pin-incomplete.brick.json',
      withBothWarn: ['collision-incomplete', 'vertical-through-seam'],
      withBothErr: [],
      isoFlags: { motionAudit: true, seamAudit: false },
      isoPresent: 'collision-incomplete',
      isoAbsent: 'vertical-through-seam',
    },
    {
      name: 'mecha.v1',
      manifest: 'bench/manifests/mecha.v1.json',
      anchor: 'bench/manifests/mecha.v1.expectation.sha256',
      negId: 'mecha-motion-defect',
      negModel: 'examples/fixtures/mecha.motion-defect.brick.json',
      withBothWarn: ['seam-disconnected', 'vertical-through-seam'],
      withBothErr: ['mech-collision'],
      isoFlags: { seamAudit: true, motionAudit: false },
      isoPresent: 'seam-disconnected',
      isoAbsent: 'mech-collision',
    },
  ];

  for (const c of cases) {
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, c.manifest), 'utf8'));
    const anchor = fs.readFileSync(path.join(ROOT, c.anchor), 'utf8').trim();
    assert.equal(m.kind, 'brickkit-photo-benchmark');
    assert.equal(m.id, c.name);
    assert.equal(m.expectationDigest, anchor, `${c.name} anchor mismatch`);
    assert.ok(m.frozen?.at && m.frozen?.hashAlgorithm === 'sha1-git-blob-lf-v1');
    assert.equal(m.expectation.diff.minValidPhotos, 5);
    assert.equal(m.expectation.diff.maxDegraded, 0);
    assert.equal(m.expectation.diff.requiredPhotoIds.length, 5);
    assert.equal(m.photos.files.length, 5);

    const neg = (m.negatives || []).find((n) => n.id === c.negId);
    assert.ok(neg, `missing negative ${c.negId}`);

    const negModel = JSON.parse(fs.readFileSync(path.join(ROOT, c.negModel), 'utf8'));
    const fullAudit = validate(negModel, cat, { seamAudit: true, motionAudit: true });
    for (const code of c.withBothErr) {
      assert.ok(fullAudit.errors.some((e) => e.code === code), `${c.name} expected error ${code}`);
    }
    for (const code of c.withBothWarn) {
      assert.ok(fullAudit.warnings.some((w) => w.code === code), `${c.name} expected warning ${code}`);
    }

    const isoAudit = validate(negModel, cat, c.isoFlags);
    const isoCodes = [...isoAudit.errors, ...isoAudit.warnings].map((x) => x.code);
    assert.ok(isoCodes.includes(c.isoPresent), `${c.name} isolated flag should report ${c.isoPresent}`);
    assert.ok(!isoCodes.includes(c.isoAbsent), `${c.name} isolated flag must exclude ${c.isoAbsent}`);
  }
});
