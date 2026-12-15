import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createBuilder } from '../src/core/builder.js';
import { proposeSnotSeamRepairs } from '../src/core/repair/snot-seam.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';

const load=n=>JSON.parse(fs.readFileSync(new URL(`../catalog/${n}.json`,import.meta.url)));
const catalog={parts:load('parts').parts,colors:load('colors').colors};
function wall({shift=0,prefix='wall',opposed=false,clad=false}={}) {
  const b=createBuilder({catalog,meta:{name:'snot'}});
  b.add('3023',4,{at:[shift,0,0],step:1});
  for(let row=0;row<3;row++) for(let col=0;col<2;col++) {
    const p=b.add('32952',4,{id:`${prefix}-${row}-${col}`,at:[shift+col,1+5*row,0],rot:opposed&&col?180:0,step:row+2});
    if(clad) b.add('3024',0,{on:p.id,stud:1,step:5});
  }
  const model=b.toJSON();
  // Bake the computed pose for a raw import. Retained mount declarations lock parents.
  for(const p of model.parts) if(p.mount) {delete p.mount;delete p.snap;}
  return model;
}
const run=(m,opts)=>proposeSnotSeamRepairs(m,catalog,opts);
test('a physical bridge clears a through-seam and keeps every external plate',()=>{
  const m=wall({clad:true}), snapshot=structuredClone(m), {best,report}=run(m);
  assert.deepEqual(m,snapshot);
  assert.equal(report.before.length,1);
  assert.ok(best,JSON.stringify(report.targets));
  assert.equal(report.after.length,0);
  assert.equal(best.changes.removed.length,1);
  assert.deepEqual(best.model.parts.filter(p=>p.step===5),m.parts.filter(p=>p.step===5));
  const result=validate(best.model,catalog,{seamAudit:true,motionAudit:true});
  assert.deepEqual(result.errors,[]);
  assert.deepEqual(result.warnings,[]);
});
test('locked, evidence-bearing or referenced instances are immutable',()=>{
  const m=wall();
  assert.equal(run(m,{lockedIds:m.parts.map(p=>p.id)}).best,null);
  m.meta.references=m.parts.map(p=>p.id);
  assert.equal(run(m).best,null);
  delete m.meta.references;
  for(const p of m.parts) p.evidence=['front'];
  assert.equal(run(m).best,null);
});
test('opposed outward faces cannot be merged even if the volume matches',()=>{
  assert.equal(run(wall({opposed:true})).best,null);
});
test('no substitute when all bridging parts would lose cladding studs',()=>{
  const m=wall({clad:true}), reduced=structuredClone(catalog);
  delete reduced.parts['22885'];
  const {best,report}=proposeSnotSeamRepairs(m,reduced);
  assert.equal(best,null);
  assert.ok(report.targets[0].rejected['side-interface']>0);
});
test('renamed and translated wall yields the same bridge',()=>{
  const a=run(wall()), b=run(wall({prefix:'other',shift:-18}));
  assert.equal(b.report.before[0].k,a.report.before[0].k-18);
  assert.equal(b.best.changes.replaced[0].to.part,a.best.changes.replaced[0].to.part);
});
test('cross-layer bridge supports the cap despite the recessed rear studs',()=>{
  const merged={...catalog,parts:mergeCatalogParts(load('parts-ldraw').parts,catalog.parts)};
  const b=createBuilder({catalog:merged});
  b.add('3021',4,{at:[0,0,0],rot:90,step:1});
  for(let i=0;i<3;i++) {
    const y=1+i*5,step=i+2;
    b.add('22885',4,{at:[0,y,2],step});
    b.add('3003',4,{at:[0,y,0],step});
    for(const dy of [3,4]) b.add('3022',4,{at:[0,y+dy,0],step});
  }
  const {report,best}=proposeSnotSeamRepairs(b.toJSON(),merged);
  assert.ok(best,JSON.stringify(report.targets));
  assert.ok(report.targets.some(t=>t.rejected.support>0));
  assert.ok(best.model.parts.some(p=>p.part==='99206'));
  assert.ok(best.model.parts.some(p=>p.part==='11211'));
  assert.equal(best.changes.added.length,3);
  assert.deepEqual(best.validation.errors,[]);
  assert.deepEqual(best.validation.warnings.map(w=>w.code),['vertical-through-seam']);
  assert.deepEqual(report.after,[{axis:'z',k:2,y0:4,y1:10,height:6}]);
  assert.ok(report.before[0].height>report.after[0].height);
});

test('budget cutoffs are reproducible and cannot turn into partial repairs',()=>{
  const m=wall(),opts={maxNodes:7},r=run(m,opts);
  assert.deepEqual(run(m,opts),r);
  assert.ok(r.report.truncated);
  assert.equal(r.best,null);
  assert.equal(run(m,{maxEvaluations:0}).best,null);
  assert.throws(()=>run(m,{maxNodes:-1}),RangeError);
});
