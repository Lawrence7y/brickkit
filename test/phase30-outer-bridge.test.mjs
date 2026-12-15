import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mergeCatalogParts } from '../src/core/core.js';
import { planRepair } from '../src/core/repair/planner.js';
import { repairWingSupport } from '../src/core/repair/wing-support.js';
import { repairOuterBridge } from '../src/core/repair/outer-bridge.js';
const read=name=>JSON.parse(fs.readFileSync(new URL(`../catalog/${name}.json`,import.meta.url)));
const catalog={parts:mergeCatalogParts(read('parts-ldraw').parts,read('parts').parts),colors:read('colors').colors};
const run=(m,o={})=>repairOuterBridge(m,catalog,{allowExterior:true,...o});
function wall(sign=1,x=0,prefix='unit') {
  const up=sign>0?'+z':'-z',z=sign>0?0:-1;
  const rows=[['3022',0,-1,0],['22885',1,z],['22885',6,z],['22885',11,z],['3023',16,z,0],['3020',1,sign,90,up],['3022',11,sign,0,up]];
  return {parts:rows.map(([part,y,k,rot=sign>0?0:180,side],i)=>({part,color:1,at:[x,y,k],rot,id:prefix+i,step:i+1,...(side?{up:side}:{})}))};
}
for (const [sign,x,name] of [[1,0,'unit'],[-1,11,'mirror']]) test(`two sided cap ${name}`,()=>{
  const m=wall(sign,x,name),copy=structuredClone(m);
  const {report,model}=run(m);
  assert.ok(model,JSON.stringify([report.before.errors,report.before.seams,report.rejections]));
  assert.equal(report.after.seams.length,0);
  assert.equal(report.after.components,1);
  assert.deepEqual(m,copy);
  assert.ok(report.proof[0].upper.every(e=>e.points.length>=2));
  for(const p of m.parts)assert.equal(model.parts.find(q=>q.id===p.id).step,p.step);
});

test('no exterior opt-in, exhausted budget and manual or evidence locks prevent changes',()=>{
  const m=wall();
  assert.equal(repairOuterBridge(m,catalog).model,undefined);
  assert.equal(run(m,{maxEvaluations:0}).report.evaluations,0);
  assert.equal(run(m,{lockedIds:[m.parts[4].id]}).model,undefined);
  m.evidence=[{subject:m.parts[5].id}];
  assert.equal(run(m).model,undefined);
});
test('a cap with no side-to-up stud pair is not a bridge',()=>{
  const parts=Object.fromEntries(Object.entries(catalog.parts).filter(([,d])=>!(d.kind==='snot' && d.size.every(n=>n===2))));
  const {model,report}=repairOuterBridge(wall(),{...catalog,parts},{allowExterior:true});
  assert.equal(model,undefined);
  assert.equal(report.rejections[0].reason,'no-upward-adapter');
});
test('step inversion cannot be hidden by final connectivity',()=>{
  const m=wall();m.parts[4].step=2;
  const {model,report}=run(m);
  assert.equal(model,undefined);
  assert.match(report.rejections[0].reason,/step-order/);
});
test('a mounted obstacle in the expanded volume blocks the bridge',()=>{
  const m=wall();
  m.parts.push({part:'3023',color:1,at:[0,1,1],up:'+z',snot:1,rot:0,id:'obstacle',step:8});
  const result=run(m);
  assert.deepEqual(result.report.before.errors,[]);
  assert.equal(result.model,undefined);
  assert.ok(result.report.rejections[0].after.errors.some(e=>e.code==='overlap'));
});

test('external reinforcement preserves the dual pivots and all untouched connectors',()=>{
  const raw=JSON.parse(fs.readFileSync(new URL('./fixtures/astra-mecha/raw/model.brick.json',import.meta.url)));
  const first=planRepair(raw,catalog,{localJointRepair:true,includeModel:true}).model;
  const reinforced=repairWingSupport(first,catalog).model;
  const {report,model}=run(reinforced);
  assert.ok(model,JSON.stringify(report.rejections));
  assert.equal(report.before.seams.length-report.after.seams.length,4);
  assert.equal(report.motion.samples,50);
  assert.deepEqual(report.boundary.lost,[]);
  assert.deepEqual(model.subassemblies,reinforced.subassemblies);
  for(const group of report.motion.groups){
    assert.equal(group.edges.length,2);
    for(const [i,e] of group.edges.entries())assert.ok(!e.path.includes(group.edges[1-i].fixed));
  }
});
