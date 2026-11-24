import test from 'node:test';
import assert from 'node:assert/strict';
import {loadCatalog} from '../scripts/gen-60239-manual-v3.mjs';
import {partBoxes,boxesCollide} from '../src/core/core.js';
import {measureChain,applyMinifigCavityCalibration} from '../src/core/minifig-native-interfaces.js';
const cat=loadCatalog();
const shift=(boxes,x)=>boxes.map(b=>({...b,x0:b.x0+x,x1:b.x1+x}));
function substantialWitness(a,b){
 const large=v=>v.filter(q=>q.x1-q.x0>.040001&&q.y1-q.y0>.100001&&q.z1-q.z0>.040001);
 for(const x of large(a))for(const y of large(b))if(Math.min(x.x1,y.x1)-Math.max(x.x0,y.x0)>.040001&&Math.min(x.y1,y.y1)-Math.max(x.y0,y.y0)>.100001&&Math.min(x.z1,y.z1)-Math.max(x.z0,y.z0)>.040001)return true;
 return false;
}
test('measured hollow head still reports a real quarter-stud overlap',()=>{
 const def=cat.parts['3626b'],p={part:'3626b',at:[0,0,0],rot:0},boxes=partBoxes(p,def);
 const material=partBoxes(p,{...def,collisionCovers:undefined});
 assert.equal(substantialWitness(material,shift(material,.25)),false,'material-only detection relies on a floating-point boundary, rather than a substantial overlap witness');
 assert.ok(substantialWitness(boxes,shift(boxes,.25)),'contained cover must supply a real witness beyond boundary rounding');
 assert.ok(boxesCollide(boxes,shift(boxes,.25)),'fine subdivision must not conceal overlapping head walls');
 assert.equal(boxesCollide(boxes,shift(boxes,4)),null);
});
test('collision cover leaves every original material box unchanged',()=>{
 for(const part of ['73200','76382','3626b','11303','2432']){
  const def=cat.parts[part],p={part,at:[0,0,0],rot:0},full=partBoxes(p,def),material=partBoxes(p,{...def,collisionCovers:undefined});
  assert.ok(full.length>material.length,part+' needs contained overlap coverage across meshing seams');
  assert.deepEqual(full.slice(0,material.length),material);
 }
});
test('calibration rejects a changed native origin or footprint instead of reusing stale material',()=>{
 for(const [part,field,value]of [['73200','ldrawOrigin',[0,6,0]],['76382','size',[4,2]]]){
  const raw=loadCatalog({calibrated:false});raw.parts[part]={...raw.parts[part],[field]:value};
  assert.throws(()=>applyMinifigCavityCalibration(raw),e=>e.code==='collision-cover-frame-mismatch');
 }
});
test('adding contained coverage does not invalidate native chain contacts',()=>{
 for(const rot of [0,270]){
  const members=measureChain(cat,null,{id:'hips',part:'73200',at:[0,0,0],pose:'seated-v1',rot}).members;
  const entries=members.map(p=>({p,boxes:partBoxes(p,cat.parts[p.part])}));
  for(let i=0;i<entries.length;i++)for(let j=0;j<i;j++)assert.equal(boxesCollide(entries[i].boxes,entries[j].boxes),null,`${rot}: ${entries[i].p.id}/${entries[j].p.id}`);
 }
});
