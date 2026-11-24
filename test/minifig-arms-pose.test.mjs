import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {loadCatalog} from '../scripts/gen-60239-manual-v3.mjs';
import {createLdrawReader,parseDatLine} from '../src/core/minifig-native-interfaces.js';
import {buildPoseDatText,poseAssetFile} from '../src/ldraw/part-pose.mjs';
import {partBoxes,partConnectors,PLATE} from '../src/core/core.js';
import {buildPart,buildPartFromText} from '../src/ldraw/loader.mjs';
const pose='arms-forward-v1',reader=createLdrawReader(),cat=loadCatalog(),def=cat.parts['76382'];
const original=reader.load('76382.dat').lines.filter(l=>l.type===1);
const text=buildPoseDatText(pose),moved=text.split(/\r?\n/).map((l,i)=>parseDatLine(l,i+1)).filter(l=>l?.type===1);
const near=(a,b)=>assert.ok(Math.abs(a-b)<2e-8,`${a} versus ${b}`);
const minus=(a,b)=>a.map((v,i)=>v-b[i]);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
test('both hands and arms follow their actual native shoulder axes, while torso stays fixed',()=>{
 assert.equal(moved.length,5);assert.deepEqual(moved.map(l=>l.file),original.map(l=>l.file));
 for(let i=0;i<original.length;i++){
  const a=original[i],b=moved[i];
  if(a.file==='973.dat'){assert.deepEqual(b.pos,a.pos);assert.deepEqual(b.m,a.m);continue;}
  const shoulder=original.find(l=>(l.file==='3818.dat'||l.file==='3819.dat')&&Math.sign(l.pos[0])===Math.sign(a.pos[0]));
  const axis=[shoulder.m[0],shoulder.m[3],shoulder.m[6]],length=Math.hypot(...axis),u=axis.map(v=>v/length);
  // Independent closed form for a -90 turn: Rv = u(u.v) - u cross v.
  const turn=v=>{const d=u.reduce((s,x,k)=>s+x*v[k],0),c=cross(u,v);return u.map((x,k)=>x*d-c[k]);};
  const expected=turn(minus(a.pos,shoulder.pos)).map((v,k)=>v+shoulder.pos[k]);
  expected.forEach((v,k)=>near(v,b.pos[k]));
  for(let column=0;column<3;column++){
   const e=turn([a.m[column],a.m[3+column],a.m[6+column]]);
   e.forEach((v,row)=>near(v,b.m[row*3+column]));
  }
 }
 assert.equal(moved.filter(l=>l.file==='3820.dat'&&l.pos[1]<9).length,2,'both hands actually move forward/up');
});
test('the installed pose asset exactly reproduces the registered transform',()=>{
 assert.equal(fs.readFileSync(poseAssetFile('76382',pose),'utf8'),text);
});
test('posed mesh uses the tracked official geometry and its material profile covers the visible surface',()=>{
 const o=def.ldrawOrigin;
 const tracked=buildPartFromText(text,{resolve:r=>reader.load(r).text,color:212,origin:[o[0],o[1]*PLATE,o[2]]});
 const baked=buildPart({partId:'76382',color:212,def,pose});
 assert.ok(baked);assert.equal(baked.stats.missingFiles,0);assert.deepEqual(baked.groups,tracked.groups);
 const samples=new Map();
 for(const a of Object.values(baked.groups))for(let i=0;i<a.length;i+=9){
  const tri=[a.slice(i,i+3),a.slice(i+3,i+6),a.slice(i+6,i+9)];
  for(const p of tri.concat([tri[0].map((_,k)=>(tri[0][k]+tri[1][k]+tri[2][k])/3)]))samples.set(p.join(','),p);
 }
 let missed=0;for(const p of samples.values()){
  if(!def.poseBoxes[pose].some(b=>p[0]>=b[0]-1e-7&&p[0]<=b[1]+1e-7&&p[1]/PLATE>=b[2]-1e-7&&p[1]/PLATE<=b[3]+1e-7&&p[2]>=b[4]-1e-7&&p[2]<=b[5]+1e-7))missed++;
 }
 assert.equal(missed,0,`visible surface samples missed out of ${samples.size}`);
});
test('missing measured pose boxes fail explicitly; fixed hip/neck interfaces do not move',()=>{
 const p={part:'76382',at:[0,0,0],rot:0,pose};
 assert.throws(()=>partBoxes(p,{...def,poseBoxes:undefined}),/poseBoxes/);
 assert.throws(()=>partBoxes({...p,part:'3626b'},cat.parts['3626b']));
 assert.notDeepEqual(partBoxes(p,def),partBoxes({...p,pose:undefined},def));
 assert.deepEqual(partConnectors(p,def),partConnectors({...p,pose:undefined},def));
});
