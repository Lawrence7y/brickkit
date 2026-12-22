import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {auditAssemblyAccess} from '../src/core/assembly-access.js';
import {loadCatalog,generateModel} from '../scripts/gen-60239-manual-v3.mjs';
import {PLATE,partBoxes,partConnectors,boxesCollide,partsConnected,connectorPairMatches,validate} from '../src/core/core.js';
const cat=loadCatalog(),clone=x=>JSON.parse(JSON.stringify(x));
const deps={PLATE,boxesCollide,partsConnected,connectorPairMatches};
function compile(parts){const good=parts.map(p=>({p,def:cat.parts[p.part]}));return{...deps,good,boxesMap:new Map(good.map(({p,def})=>[p.id,partBoxes(p,def)])),connMap:new Map(good.map(({p,def})=>[p.id,partConnectors(p,def)])),defOf:p=>cat.parts[p.part]};}
const audit=(parts,declarations)=>auditAssemblyAccess({...compile(parts),declarations});
const bridge=()=>[
 {id:'pA',part:'3005',at:[0,0,0],step:1},
 {id:'pB',part:'3005',at:[3,0,0],step:1},
 {id:'g1',part:'3710',at:[0,3,0],step:2},
 {id:'ins',part:'3005',at:[1,0,0],step:3},
];
const plan=()=>({step:3,lift:{parts:['g1'],distance:6},insertions:[{part:'ins',path:[[-6,5,0],[0,5,0],[0,0,0]]}]});
const reject=(r,code,phase)=>{assert.equal(r.verified.size,0);assert.ok(r.errors.some(e=>e.code===code&&(!phase||e.phase===phase)),JSON.stringify(r.errors));};
test('continuous removal/insertion/restoration succeeds and does not mutate inputs',()=>{
 const parts=bridge(),p=plan(),before=JSON.stringify({parts,p});const r=audit(parts,[p]);
 assert.deepEqual(r.errors,[]);assert.deepEqual([...r.verified],['3|ins']);
 assert.deepEqual(r.info[0].released.map(x=>x.part).sort(),['pA','pB']);
 assert.equal(JSON.stringify({parts,p}),before);
});
test('absence is inert, malformed declarations are errors',()=>{
 assert.deepEqual([...audit(bridge(),undefined).verified],[]);
 for(const d of [{},[null],[{step:3.5}],[{...plan(),lift:{parts:['g1','g1'],distance:6}}],[{...plan(),lift:{parts:['nope'],distance:6}}],[{...plan(),lift:{parts:['ins'],distance:6}}]])reject(audit(bridge(),d),'assembly-access-invalid');
});
test('a disconnected group and duplicate plans cannot authorize insertion',()=>{
 const parts=bridge().concat({id:'far',part:'3710',at:[0,3,4],step:2});const p=plan();p.lift.parts.push('far');
 reject(audit(parts,[p]),'assembly-access-invalid');reject(audit(bridge(),[plan(),plan()]),'assembly-access-invalid');
});
test('horizontal locking cannot be released by vertical lift',()=>{
 const parts=[{id:'pA',part:'11211',at:[0,0,0],step:1},{id:'g1',part:'3710',at:[0,.5,1],up:'+z',step:2},bridge()[3]];
 reject(audit(parts,[plan()]),'assembly-access-invalid');
});
test('path must start outside the actual parked assembly bbox and finish at zero',()=>{
 const p=plan();p.insertions[0].path=[[0,5,0],[0,0,0]];
 reject(audit(bridge(),[p]),'assembly-access-invalid','start');
 p.insertions[0].path=[[-6,5,0],[0,1,0]];reject(audit(bridge(),[p]),'assembly-access-invalid');
});
test('a free start and free end do not bypass an intermediate obstruction',()=>{
 const parts=bridge().concat({id:'obstacle',part:'3005',at:[-2,5,0],step:2});
 const r=audit(parts,[plan()]);reject(r,'assembly-access-collision','insertion');
 assert.ok(r.errors.some(e=>e.parts.includes('obstacle')));
});
test('parked parts remain obstacles, including for a lateral approach',()=>{
 const p=plan();p.insertions[0].path=[[-6,9,0],[0,9,0],[0,0,0]];
 const r=audit(bridge(),[p]);reject(r,'assembly-access-collision','insertion');assert.ok(r.errors.some(e=>e.parts.includes('g1')));
});
test('newly inserted material can block restoring the removed group',()=>{
 const parts=bridge();parts[3].at=[1,5,0];const p=plan();p.insertions[0].path=[[-6,0,0],[0,0,0]];
 reject(audit(parts,[p]),'assembly-access-collision','restore');
});
test('a nonmatching stationary stud blocks removal even when body boxes only touch',()=>{
 const parts=bridge().concat({id:'nbr',part:'3005',at:[1,0,.5],step:2});
 const c=compile(parts),r=auditAssemblyAccess({...c,declarations:[plan()]});
 assert.equal(boxesCollide(c.boxesMap.get('g1'),c.boxesMap.get('nbr')),null);
 reject(r,'assembly-access-collision','lift');assert.ok(r.errors.some(e=>e.parts.includes('nbr')&&e.stud));
});
test('diagonal shortcuts and external ok fields do not authorize a route',()=>{
 const p=plan();p.ok=true;p.insertions[0].path=[[-6,5,0],[0,0,0]];reject(audit(bridge(),[p]),'assembly-access-invalid');
});
test('real 60239 route is recomputed from generated geometry, with an integrated audit',()=>{
 const {model}=generateModel({throughStep:41,includeAccessories:false,geometryOnly:true});
 const declarations=[{step:41,lift:{parts:['roofRail1','dash','windshield','roofTile1','roofTile2'],distance:12},insertions:['cornerTileNear','cornerTileFar'].map(part=>({part,path:[[-16,3,0],[0,3,0],[0,0,0]]}))}];
 const r=audit(model.parts,declarations);
 fs.mkdirSync('out/continuation-20261112/access-implementation',{recursive:true});
 fs.writeFileSync('out/continuation-20261112/access-implementation/lead-reviewed-plan.json',JSON.stringify({...r,verified:[...r.verified]},null,2)+'\n');
 assert.deepEqual(r.errors,[],JSON.stringify(r.errors));assert.equal(r.verified.size,2);
 const bare=clone(model);delete bare.assemblyAccess;
 const before=validate(bare,cat,{assemblyAudit:true}),after=validate({...model,assemblyAccess:declarations},cat,{assemblyAudit:true});
 assert.equal(before.warnings.filter(w=>w.code==='insertion-blocked').length,2);
 assert.equal(after.warnings.filter(w=>w.code==='insertion-blocked').length,0);
 assert.equal(after.errors.filter(e=>e.code.startsWith('assembly-access')).length,0);
 const invalid=clone(declarations);invalid[0].lift.parts=['nope'];
 const broken=validate({...model,assemblyAccess:invalid},cat,{assemblyAudit:true});
 assert.ok(broken.errors.some(e=>e.code==='assembly-access-invalid'));
 assert.equal(broken.warnings.filter(w=>w.code==='insertion-blocked').length,2,'invalid access must retain the original warnings');
});
