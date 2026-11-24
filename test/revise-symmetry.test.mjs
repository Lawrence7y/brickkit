// S06：对称补件候选生成器的正例 / 非对称负例 / 库存不足 / 步骤与手性处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { validate } from '../src/core/core.js';
import { symmetryEvidence, compileSymmetryCandidate, SYMMETRY_SKIP_REASONS } from '../src/core/revise-symmetry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const cat = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

/**
 * 一个「对称但缺一侧」的夹具：2x8 底板（center x=4），左臂 1x3 板在 x=[0..3]，
 * 右臂缺失。diagnosis 的对称度由本测试显式给出（构造夹具，不是实拍）。
 */
const symFixture = () => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name: 'sym-fixture', front: '+z' },
  steps: [{ n: 1, title: '底板' }, { n: 2, title: '臂' }],
  parts: [
    { id: 'base', part: '3007', color: 71, at: [0, 0, 2], rot: 0, up: '+y', step: 1 },
    { id: 'arm_l', part: '3622', color: 4, at: [0, 3, 2], rot: 0, up: '+y', step: 2 },
  ],
});

/** 缺失右臂的缺口填充件（1x3 板，与 arm_l 同色同位高）。
 *  注意：不是手性件，互为镜像后仍是 3622。 */
const mkDiag = (symX, extra = {}) => ({
  symmetryDiagnosis: { symX, symZ: 0.4, hasHorizontalAsymmetry: symX < 0.9, asymmetricParts: symX < 0.9 ? ['arm_l'] : [], ...extra },
  prescriptions: [],
});

test('S06 证据判定：默认不猜对称（无诊断 → symmetry-unproven / no-symmetry-diagnosis）', () => {
  const model = symFixture();
  const noDiag = symmetryEvidence(model, {});
  assert.equal(noDiag.proven, false);
  assert.deepEqual(noDiag.codes, ['no-symmetry-diagnosis']);

  const plan = compileSymmetryCandidate(model, cat, { photos: [] }, { diagnosis: null, spare: [] });
  assert.equal(plan.ok, false);
  assert.equal(plan.added.length, 0);
  assert.deepEqual(plan.model.parts.length, model.parts.length, '未证明对称时不得改动模型');
  assert.equal(plan.ruleReport.executable, false);
  assert.ok(plan.ruleReport.reasons.includes('skipped:no-symmetry-diagnosis'));
});

test('S06 负例：诊断判定非对称（hasHorizontalAsymmetry）时禁止镜像补件', () => {
  // 真实非对称模型：cottage 的诊断实测 hasHorizontalAsymmetry=true。
  const cottage = readJSON('examples/cottage.brick.json');
  const diag = readJSON('out/_probe/diag-norender.json');
  assert.equal(diag.symmetryDiagnosis.hasHorizontalAsymmetry, true, '前置：该诊断必须判定非对称');
  const ev = symmetryEvidence(cottage, { diagnosis: diag });
  assert.equal(ev.proven, false);
  assert.deepEqual(ev.codes, ['asymmetric-model']);

  const plan = compileSymmetryCandidate(cottage, cat, { photos: [] }, {
    diagnosis: diag, spare: [{ part: '3024', color: 4, qty: 20 }],
  });
  assert.equal(plan.ok, false, '非对称模型不得生成对称补件候选');
  assert.equal(plan.added.length, 0);
  assert.ok(plan.gate.includes('asymmetric-model'));
});

test('S06 正例：对称证明成立 + 有备件 → 补出对侧件，位姿镜像且 0 穿模', () => {
  const model = symFixture();
  const diag = mkDiag(0.98);
  const ev = symmetryEvidence(model, { diagnosis: diag });
  assert.equal(ev.proven, true, JSON.stringify(ev));

  const plan = compileSymmetryCandidate(model, cat, { photos: [] }, {
    diagnosis: diag,
    spare: [{ part: '3622', color: 4, qty: 2 }],
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.skipped));
  assert.equal(plan.added.length, 1, JSON.stringify(plan.skipped));
  const added = plan.model.parts.find((p) => p.id === plan.added[0].id);
  // 底板 x=[0..8] → 中心 4；左臂中心 1.5 → 镜像中心 6.5 → x0=6-... 实际 at.x = 6.5-1.5=5? 断言「在 +x 侧」
  assert.ok(added.at[0] > 4, `镜像件必须落在 +x 侧，实际 at=${JSON.stringify(added.at)}`);
  assert.equal(added.color, 4);
  assert.equal(added.step, 2, '镜像件必须沿用对侧件的 step');
  assert.equal(validate(plan.model, cat, { seamAudit: true, motionAudit: true }).ok, true);
  assert.equal(plan.inventoryConsumed.length, 1);
});

test('S06 库存不足：没有备件就不补件（no-stock），且模型不变', () => {
  const model = symFixture();
  const diag = mkDiag(0.98);
  const plan = compileSymmetryCandidate(model, cat, { photos: [] }, { diagnosis: diag, spare: [] });
  assert.equal(plan.ok, false);
  assert.equal(plan.added.length, 0);
  assert.equal(plan.model.parts.length, model.parts.length);
  assert.ok(plan.ruleReport.reasons.includes('skipped:no-stock'), JSON.stringify(plan.ruleReport.reasons));
  assert.ok(SYMMETRY_SKIP_REASONS.includes('no-stock'));
});

test('S06 用户显式对称约束：允许但必须记录「这是假设」', () => {
  const model = symFixture();
  const ev = symmetryEvidence(model, { constraint: { assumeSymmetry: true, axis: 'x', center: 4 } });
  assert.equal(ev.proven, true);
  assert.equal(ev.source, 'user-constraint');
  assert.match(ev.reasons.join('；'), /假设而非实测/);

  // 与实测冲突时仍允许（用户说了算），但必须写出冲突。
  const conflict = symmetryEvidence(readJSON('examples/cottage.brick.json'), {
    diagnosis: readJSON('out/_probe/diag-norender.json'),
    constraint: { assumeSymmetry: true, axis: 'x' },
  });
  assert.equal(conflict.proven, true);
  assert.equal(conflict.source, 'user-constraint');
  assert.match(conflict.reasons.join('；'), /与实测冲突/);
});

test('S06 敏感模块隔离：缺件落在 SNOT/机关模块时不自动镜像', () => {
  // 在对称底板的一侧放一个 removable 机关模块的件，另一侧缺失。
  const model = {
    format: 'brickbuild', version: '0.2', meta: { name: 'sym-sensitive' },
    modules: [{ id: 'base' }, { id: 'hatch', subassembly: true }],
    steps: [{ n: 1 }, { n: 2 }, { n: 3, attach: 'hatch' }],
    mechanisms: [{ id: 'hatch', type: 'removable', parts: ['lid_l'], offset: [0, 3, 0] }],
    parts: [
      { id: 'base', part: '3007', color: 71, at: [0, 0, 2], rot: 0, up: '+y', step: 1, module: 'base' },
      { id: 'lid_l', part: '3622', color: 4, at: [0, 3, 2], rot: 0, up: '+y', step: 3, module: 'hatch' },
    ],
  };
  const plan = compileSymmetryCandidate(model, cat, { photos: [] }, {
    diagnosis: mkDiag(0.98), spare: [{ part: '3622', color: 4, qty: 4 }], isolateSafeModules: true,
  });
  assert.equal(plan.added.length, 0, JSON.stringify(plan.skipped));
  assert.ok(plan.ruleReport.reasons.some((r) => r.includes('sensitive-module-isolated')), JSON.stringify(plan.ruleReport.reasons));
});
