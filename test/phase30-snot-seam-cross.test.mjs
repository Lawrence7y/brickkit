import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts,validate } from '../src/core/core.js';
import { proposeSnotSeamRepairs as solve } from '../src/core/repair/snot-seam.js';
const load=n=>JSON.parse(fs.readFileSync(new URL(`../catalog/${n}.json`,import.meta.url)));
const catalog={parts:mergeCatalogParts(load('parts-ldraw').parts,load('parts').parts),colors:load('colors').colors};
const opts={crossStep:true,maxGroup:3};
function wall(x=0,name='brick',clad=false) {
  const b=createBuilder({catalog});
  b.add('3023',4,{at:[x,0,0],step:1});
  for(let row=0;row<4;row++) for(let col=0;col<2;col++) {
    const p=b.add('32952',4,{id:`${name}-${row}-${col}`,at:[x+col,1+5*row,0],step:2+row+col});
    if(clad) b.add('3024',4,{on:p.id,stud:1,step:7});
  }
  const model=b.toJSON();
  for(const p of model.parts) if(p.mount) {delete p.mount;delete p.snap;}
  model.parts.sort((a,b)=>a.step-b.step);
  return model;
}
test('adjacent construction steps can share a supported bridge after both columns exist',()=>{
  const m=wall(), copy=structuredClone(m);
  assert.equal(solve(m,catalog).best,null);
  const {best,report}=solve(m,catalog,opts);
  assert.ok(best,JSON.stringify(report.targets));
  assert.deepEqual(m,copy);
  const bridge=best.model.parts.find(p=>p.part==='22885');
  assert.equal(bridge.step,3+(bridge.at[1]-1)/5);
  assert.equal(report.after.length,0);
  assert.deepEqual(validate(best.model,catalog,{seamAudit:true,motionAudit:true}).errors,[]);
});
test('coordinates and names do not determine the solution',()=>{
  const a=solve(wall(),catalog,opts), b=solve(wall(-14,'other'),catalog,opts);
  assert.ok(b.best);
  assert.equal(a.report.evaluations,b.report.evaluations);
  assert.equal(b.report.before[0].k,a.report.before[0].k-14);
});
test('manual locks, declarations, evidence and step gaps prevent edits',()=>{
  const m=wall(),lockedIds=m.parts.map(p=>p.id);
  assert.equal(solve(m,catalog,{...opts,lockedIds}).best,null);
  m.meta.references=lockedIds;
  assert.equal(solve(m,catalog,opts).best,null);
  delete m.meta.references;
  for(const p of m.parts) p.step*=2;
  assert.equal(solve(m,catalog,opts).best,null);
  for(const p of m.parts) {p.step/=2;p.evidence=['manual'];}
  assert.equal(solve(m,catalog,opts).best,null);
});
test('external cladding remains snapped and a missing interface cannot be dropped',()=>{
  const m=wall(8,'column',true), {best}=solve(m,catalog,opts);
  assert.ok(best);
  assert.deepEqual(best.model.parts.filter(p=>p.up==='+z'),m.parts.filter(p=>p.up==='+z'));
  const reduced=structuredClone(catalog);delete reduced.parts['22885'];
  assert.equal(solve(m,reduced,opts).best,null);
});
test('bounded deterministic cross-step search',()=>{
  const m=wall(),budget={...opts,maxNodes:31};
  const result=solve(m,catalog,budget);
  assert.deepEqual(result,solve(m,catalog,budget));
  assert.equal(result.report.nodes,31);
  assert.ok(result.report.truncated);
  assert.equal(result.best,null);
});
