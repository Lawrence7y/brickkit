import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { createBuilder } from '../src/core/builder.js';
import { createLoopContext } from '../tools/photo-loop/protocol.mjs';
import { runOptimize } from '../tools/photo-optimize.mjs';
import { stableHash } from '../src/core/session-store.js';
import { analyzePartPositionSymmetry } from '../src/core/convert/seam-symmetry.js';
import { symmetryEvidence, compileSymmetryCandidate } from '../src/core/revise-symmetry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cat = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));

test('W1.3: default optimization path (without --assume-symmetry) repairs one-sided missing symmetric part via core-symmetry + diff corroboration', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-sym-auto-'));
  const sessionId = 'sym-auto';
  const sessionDir = path.join(root, 'work', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'photos'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });

  try {
    const refDir = path.join(root, 'ref');
    fs.mkdirSync(refDir, { recursive: true });
    const mk = (name, addRight) => {
      const b = createBuilder({ catalog: cat, meta: { name, front: '+z' } });
      b.add('3001', 4, { at: [0, 0, 0], step: 1, id: 'base' });
      b.add('3004', 4, { at: [0, 3, 0], step: 2, id: 'arm_l' });
      if (addRight) b.add('3004', 4, { at: [2, 3, 0], step: 2, id: 'arm_r' });
      b.assert();
      const file = path.join(refDir, `${name}.brick.json`);
      b.save(file);
      return file;
    };
    const fullFile = mk('sym-full', true);
    const missingFile = mk('sym-missing', false);
    fs.copyFileSync(missingFile, path.join(sessionDir, 'model.brick.json'));

    const missingModel = JSON.parse(fs.readFileSync(missingFile, 'utf8'));
    const posSym = analyzePartPositionSymmetry(missingModel, cat);
    assert.equal(posSym.symX, 0.8);
    assert.equal(posSym.coreSymX, 1);
    assert.equal(posSym.oneSidedMissingX, true);

    const views = [[0, 'v0'], [90, 'v90'], [180, 'v180'], [270, 'v270']];
    for (const [az, name] of views) {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), 'render', fullFile,
        '-o', path.join(sessionDir, 'photos', `${name}.png`), '--az', String(az), '--el', '5', '--w', '480', '--h', '480'],
      { cwd: ROOT, encoding: 'utf8', timeout: 300000, shell: false });
      assert.equal(r.status, 0, `render 失败（az=${az}）：${r.stderr?.slice(-300)}`);
    }
    fs.writeFileSync(path.join(sessionDir, 'loop/photos.json'), `${JSON.stringify({
      photos: views.map(([az, name]) => ({ id: name, file: `${name}.png`, kind: 'exterior', azimuth: az, elevation: 5, roll: 0, state: 'closed' })),
    }, null, 2)}\n`);
    fs.writeFileSync(path.join(sessionDir, 'spare.json'), `${JSON.stringify([{ part: '3004', color: 4, qty: 4 }], null, 2)}\n`);
    fs.writeFileSync(path.join(sessionDir, 'optimize.json'), `${JSON.stringify({ maxRounds: 2, patience: 1, renderWidth: 320, reviseMaxActions: 8 }, null, 2)}\n`);

    // NO assumeSymmetry flag!
    const ctx = createLoopContext({
      repoRoot: ROOT, workRoot: root, sessionId,
      opts: { spare: [{ part: '3004', color: 4, qty: 4 }] },
      log: () => {},
    });
    const result = await runOptimize({ ctx, log: () => {} });

    const all = (result.rounds || []).flatMap((r) => r.candidates || []);
    const symCandidate = all.find((c) => c.rule === 'SYM');
    assert.ok(symCandidate, `默认路径应自动生成对称候选，实际候选：${JSON.stringify(all.map((c) => [c.candidateId, c.rule, c.decision]))}`);
    assert.equal(symCandidate.decision, 'accepted', `对称候选应被质量比较采纳，实际 ${symCandidate.decision}：${JSON.stringify(symCandidate.reasons)}`);

    const after = JSON.parse(fs.readFileSync(path.join(sessionDir, 'model.brick.json'), 'utf8'));
    assert.equal(after.parts.length, 3);
    assert.equal(stableHash(after), result.best.modelSha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('W1.3 negative: truly asymmetric model + asymmetric photos are strictly rejected', () => {
  const b = createBuilder({ catalog: cat, meta: { name: 'true-asym', front: '+z' } });
  b.add('3001', 4, { at: [0, 0, 0], step: 1, id: 'base' });
  b.add('3004', 4, { at: [0, 3, 0], step: 2, id: 'arm_l' });
  b.assert();
  const model = b.model();
  const symDiag = analyzePartPositionSymmetry(model, cat);

  // Photos also show the asymmetric single-arm silhouette (photoSymmetry < 0.80)
  const asymDiff = {
    photos: [
      { id: 'v0', poseAz: 0, elevation: 5, photoSymmetry: 0.72, renderSymmetry: 0.72, chiralMismatch: false, attribution: { missingAdjacentParts: [], excessParts: [] } },
      { id: 'v180', poseAz: 180, elevation: 5, photoSymmetry: 0.72, renderSymmetry: 0.72, chiralMismatch: false, attribution: { missingAdjacentParts: [], excessParts: [] } },
    ],
  };

  const ev = symmetryEvidence(model, { diagnosis: { symmetryDiagnosis: symDiag }, diffReport: asymDiff });
  assert.equal(ev.proven, false);
  assert.ok(ev.codes.includes('symmetry-below-threshold'));

  const cand = compileSymmetryCandidate(model, cat, asymDiff, {
    diagnosis: { symmetryDiagnosis: symDiag },
    spare: [{ part: '3004', color: 4, qty: 4 }],
  });
  assert.equal(cand.ok, false);
  assert.equal(cand.added.length, 0);

  // Two-sided mismatch (both left and right have unpaired voxels) -> oneSidedMissingX === false
  const b2 = createBuilder({ catalog: cat, meta: { name: 'two-sided-asym', front: '+z' } });
  b2.add('3001', 4, { at: [0, 0, 0], step: 1, id: 'base' });
  b2.add('3004', 4, { at: [0, 3, 0], step: 2, id: 'arm_l' });
  b2.add('3005', 1, { at: [3, 3, 1], step: 2, id: 'peg_r' });
  b2.assert();
  const m2 = b2.model();
  const sym2 = analyzePartPositionSymmetry(m2, cat);
  assert.equal(sym2.oneSidedMissingX, false);
  const ev2 = symmetryEvidence(m2, {
    diagnosis: { symmetryDiagnosis: sym2 },
    diffReport: {
      photos: [{ id: 'v0', poseAz: 0, elevation: 5, photoSymmetry: 0.95, renderSymmetry: 0.78, attribution: { missingAdjacentParts: [{ partId: 'base' }], excessParts: [] } }],
    },
  });
  assert.equal(ev2.proven, false);
});
