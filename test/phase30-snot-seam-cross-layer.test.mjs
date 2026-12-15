import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createBuilder} from '../src/core/builder.js';
import {proposeSnotSeamRepairs} from '../src/core/repair/snot-seam.js';
const load=name=>JSON.parse(fs.readFileSync(new URL(`../catalog/${name}.json`,import.meta.url)));
const catalog={parts:load('parts').parts,colors:load('colors').colors};
function wall(x=0,prefix='p',mixed=false) {
  const b=createBuilder({catalog});
  b.add('3023',4,{at:[x,0,0],step:1});
  for(const [step,y,part] of [[2,1,'3005'],[3,4,'3005'],[4,7,'3024'],[5,8,'3005'],[6,11,'3005']]) {
    for(let col=0;col<2;col++) b.add(part,mixed&&col?1:4,{id:`${prefix}-${step}-${col}`,at:[x+col,y,0],step});
  }
  return b.toJSON();
}
const run=(m,opts)=>proposeSnotSeamRepairs(m,catalog,{plateLayer:true,...opts});
test('plate layer bridges distinct lower supports and preserves mates',()=>{
  const m=wall(),snapshot=structuredClone(m),{best,report}=run(m);
  assert.deepEqual(m,snapshot);
  assert.ok(best,JSON.stringify(report));
  assert.equal(report.before.length,1);
  assert.equal(report.after.length,0);
  assert.equal(report.externalMates,4);
  assert.notEqual(report.bridges[0].left.id,report.bridges[0].right.id);
  assert.deepEqual(best.validation.warnings,[]);
  assert.equal(best.changes.replaced[0].to.step,4);
  assert.ok(run(wall(-24,'renamed')).best);
});
test('plate layer preserves exposed colour, locked pieces and step membership',()=>{
  const m=wall();
  assert.equal(run(wall(0,'p',true)).best,null);
  assert.equal(run(m,{lockedIds:['p-4-0']}).best,null);
  m.parts.find(p=>p.id==='p-4-0').step=3;
  assert.equal(run(m).best,null);
});
test('plate layer budgets never emit a partial cover',()=>{
  const m=wall(),a=run(m,{maxNodes:3});
  assert.deepEqual(a,run(m,{maxNodes:3}));
  assert.equal(a.best,null);
  assert.ok(a.report.truncated);
  assert.equal(run(m,{maxEvaluations:0}).best,null);
});
