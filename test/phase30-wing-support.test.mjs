import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { planRepair } from '../src/core/repair/planner.js';
import { repairWingSupport } from '../src/core/repair/wing-support.js';
const read = file => JSON.parse(fs.readFileSync(new URL('../' + file, import.meta.url)));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
function sample(x = 0, prefix = 'leaf') {
  const parts = [['3795',0,-3,90],['44301',1,0,0],['44302',1,3,180],['3022',2,3,0]].map(([part,y,z,rot],i) => ({ part, id: prefix+i, at: [x,y,z], color: 14, rot, step: y+1 }));
  const joint = { id: prefix+'-fold', parts: parts.slice(2).map(p=>p.id), pivot: [x+0.5, 3, 2.5], axis: [1,0,0], restAngle: -35, range: [-45,5] };
  return { parts, subassemblies: [joint] };
}
for (const [x,name] of [[0,'leaf'],[13,'replacement']]) test(`independent anchored second hinge ${name}`, () => {
  const input = sample(x,name), copy = structuredClone(input);
  const { model, report } = repairWingSupport(input,cat);
  assert.ok(model, JSON.stringify([report.baseline.errors, report.examples]));
  assert.deepEqual(input,copy);
  assert.equal(model.parts.length,6);
  assert.deepEqual(model.subassemblies[0].range,copy.subassemblies[0].range);
  const [repair] = report.repairs;
  assert.equal(new Set(repair.edges.flat()).size,4);
  assert.ok(repair.samples.includes(-45) && repair.samples.includes(5));
  assert.deepEqual(validate(model,cat,{ seamAudit:true,motionAudit:true }).errors,[]);
});

test('no second payload socket, missing fixed bed, skew axis or invalid travel cannot produce a repair', () => {
  for (const [change,reason] of [
    [m => Object.assign(m.parts[3], { part:'3023',rot:90 }), 'no-coaxial-payload-socket'],
    [m => { m.parts[0].part='3666'; }, 'missing-anchor'],
    [m => { m.subassemblies[0].axis=[1,0.1,0]; }, 'non-coaxial'],
    [m => { m.subassemblies[0].range=[0,10]; }, 'invalid-range'],
  ]) {
    const m=sample(); change(m);
    const { model, report }=repairWingSupport(m,cat);
    assert.equal(model,undefined);
    assert.ok(report.rejected[reason], `${reason} ${JSON.stringify(report.examples)}`);
  }
});

test('unknown interface and exhausted budgets do not admit a pivot-only solution', () => {
  const m=sample(); m.parts[1].part='alias';
  const cloned={ ...cat, parts:{ ...cat.parts, alias:cat.parts['44301'] } };
  assert.ok(repairWingSupport(m,cloned).report.rejected['unverified-interface']);
  for (const options of [{maxEvaluations:0},{maxSamples:1},{lockedIds:['leaf1']},{lockedIds:['leaf3']}]) {
    const result=repairWingSupport(sample(),cat,options);
    assert.equal(result.model,undefined);
    assert.ok(result.report.samples<=result.report.maxSamples);
  }
});

test('four articulated groups gain two distinct grounded leaf pairs without losing any original member', () => {
  const input = planRepair(read('test/fixtures/astra-mecha/raw/model.brick.json'), cat, { localJointRepair:true, includeModel:true }).model;
  const copy = structuredClone(input);
  const { report, model } = repairWingSupport(input,cat);
  assert.deepEqual(input,copy);
  assert.equal(report.floatingBefore,8);
  assert.equal(report.floatingAfter,0);
  assert.equal(report.count,104);
  assert.equal(report.synchronized.length,10);
  assert.deepEqual(report.after.errors,[]);
  assert.deepEqual(report.after.warnings.map(w=>w.code),Array(8).fill('vertical-through-seam'));
  for (const repair of report.repairs) {
    const old = input.subassemblies[repair.index], next = model.subassemblies[repair.index];
    assert.deepEqual(next.parts.slice(0,old.parts.length),old.parts);
    assert.equal(next.restAngle,old.restAngle);
    assert.deepEqual(next.axis,old.axis);
    assert.equal(new Set(repair.edges.flat()).size,4);
    for (const [i,path] of repair.fixedPaths.entries()) assert.ok(!path.includes(repair.edges[1-i][1]));
  }
  const lockedIds = report.relocated.map(r=>r.id);
  assert.ok(repairWingSupport(input,cat,{lockedIds}).report.rejected['protected-blocker']);
});

test('raw fixture replay is read-only', () => {
  const file='test/fixtures/astra-mecha/raw/model.brick.json';
  const digest=()=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const before=digest();
  const run=spawnSync(process.execPath,['tools/repair-wing-support.mjs',file],{encoding:'utf8'});
  assert.equal(run.status,1);
  assert.equal(JSON.parse(run.stdout).rejected['unsafe-baseline'],1);
  assert.equal(digest(),before);
});
