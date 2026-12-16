// Sweep the V5 folding path using oriented boxes and paired bearings.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {partBoxes,partConnectors,partsConnected,connectorPairMatches,PLATE} from '../src/core/core.js';
import {_obbHit,_obbOfBox} from '../src/core/collision/sweep.js';
import {buildMotionContext,admitJointRequest} from '../src/editor/motion-check.js';
import {groupAngle} from '../src/core/group-axes.js';
const dir=fileURLToPath(new URL('../out/flight1215-v5/',import.meta.url));
const read=f=>JSON.parse(fs.readFileSync(dir+f,'utf8'));
const m=read('flight.brick.json'),cat=loadRepoCatalog(),d=cat.parts;
Object.assign(d,read('parts-pack/parts.json').parts);
const j=m.mechanisms.find(m=>m.id==='fold');
const ctx=buildMotionContext(m,cat);
for(const joint of m.mechanisms){const max=joint.range?.[1]??1;for(const [base,value] of [[0,max],[max,0]]){
  const result=admitJointRequest(ctx,joint.id,value,{base});assert.ok(result.ok,JSON.stringify(result));
}}
const connectors=new Map(m.parts.map(p=>[p.id,partConnectors(p,d[p.part])]));
const matches=[];
for(const [id,a] of connectors)for(const [to,b] of connectors)if(id!==to){
  for(const s of a.studs)for(const r of b.receptors)if(connectorPairMatches(s,r))matches.push({id,to,kind:s.kind,dir:s.dir,pos:s.pos});
}
const seamLocks={};
for(const sign of [1,-1]){
  const joints=matches.filter(q=>q.kind==='side'&&q.dir===(sign===1?'+z':'-z')&&q.pos[2]===1.2*sign&&q.pos[1]>=14.5);
  assert.equal(joints.length,12);seamLocks[sign*1.2]=joints;
}
const dual=matches.filter(q=>q.id==='double-stud');assert.equal(dual.length,4);assert.equal(new Set(dual.map(q=>q.to)).size,2);
const interfaces=matches.filter(q=>q.to.endsWith('-beam')&&q.id.includes('-low-'));assert.equal(interfaces.length,16);
function connected(parts){const visited=new Set([parts[0]]);for(const p of visited)for(const q of parts)if(!visited.has(q)&&partsConnected(p,d[p.part],q,d[q.part]))visited.add(q);return visited.size===parts.length;}
const modules=m.modules.map(g=>{const parts=m.parts.filter(p=>p.module===g.id);return {id:g.id,count:parts.length,connected:connected(parts)};});
const core=connected(m.parts.filter(p=>['left','right'].includes(p.module)));
assert.equal(m.meta.guide.length,m.steps.length);
for(const g of m.meta.guide){
  assert.ok(g.join||g.added.length<=2);
  assert.ok(g.added.every(id=>g.visible.includes(id)));
  assert.ok(connected(m.parts.filter(p=>g.visible.includes(p.id))),g.title);
}
const bearings=matches.filter(q=>q.kind==='bar'&&q.id.endsWith('-bar'));assert.equal(bearings.length,4);
const geom=m.parts.flatMap(p=>partBoxes(p,d[p.part]).map(box=>({id:p.id,index:j.groups.findIndex(ids=>ids.includes(p.id)),..._obbOfBox(box)})));
// Probe the independent wing sliders in both orders, including poses where
// the opposite wing has already moved. Keep a beyond-limit negative control.
const wings=m.mechanisms.filter(x=>x.id.includes('-arm'));
const wingIds=new Set(wings.flatMap(w=>w.parts));
const fixed=geom.filter(o=>!wingIds.has(o.id));
function wingAt(joint,deg){
  const [x0,,z0]=joint.pivot,rad=joint.axis[1]*deg*Math.PI/180,cos=Math.cos(rad),sin=Math.sin(rad);
  return geom.filter(o=>joint.parts.includes(o.id)).map(o=>{
    const x=o.c[0]-x0,z=o.c[2]-z0;
    return {...o,c:[x0+cos*x+sin*z,o.c[1],z0+cos*z-sin*x],axes:[[cos,0,-sin],[0,1,0],[sin,0,cos]]};
  });
}
const wingCheck={limit:20,step:.1,perSideCombinations:201**2,firstContactBeyondLimit:{}};
for(const side of ['0','1']){
  const pair=wings.filter(w=>w.id.endsWith(side));assert.equal(pair.length,2);
  const [red,yellow]=pair.map(w=>Array.from({length:251},(_,i)=>wingAt(w,i/10)));
  const intersects=(a,b)=>a.some(x=>b.some(y=>_obbHit(x,y,1e-7)));
  for(let i=0;i<=200;i++){
    assert.ok(!intersects(red[i],fixed)&&!intersects(yellow[i],fixed));
    for(let k=0;k<=200;k++)assert.ok(!intersects(red[i],yellow[k]));
  }
  const beyond=red.findIndex((a,i)=>intersects(a,yellow[i]))/10;
  assert.ok(beyond>20);wingCheck.firstContactBeyondLimit[side]=beyond;
  for(const [a,b] of [pair,[...pair].reverse()]){
    assert.equal(admitJointRequest(ctx,a.id,20,{base:0,values:{[b.id]:20}}).ok,true);
    const probe=structuredClone(m);for(const w of probe.mechanisms)if(w.id===a.id||w.id===b.id)w.range=[0,25];
    assert.equal(admitJointRequest(buildMotionContext(probe,cat),a.id,23,{base:0,values:{[b.id]:23}}).ok,false);
  }
}
const pairs=[];
for(const [i,a] of geom.entries())for(const [k,b] of geom.entries()){
  if(k<=i||a.index===b.index||Math.abs(a.c[0]-b.c[0])>=a.h[0]+b.h[0]-1e-8)continue;
  if(bearings.some(q=>(q.id===a.id&&q.to===b.id)||(q.id===b.id&&q.to===a.id)))continue;
  pairs.push([i,k]);
}
const hits=new Map();let moved;
for(let tick=0;tick<=9600;tick++){
  const frame=tick/100;
  const poses=j.groupAxes.map(({pivot,axis,travel})=>{
    const degrees=groupAngle(j.range,travel,90*frame/96);
    const angle=axis[0]*degrees*Math.PI/180;return {cos:Math.cos(angle),sin:Math.sin(angle),oy:pivot[1]*PLATE,oz:pivot[2]};
  });
  moved=geom.map(o=>{
    if(o.index<0)return o;
    const {cos,sin,oy,oz}=poses[o.index],y=o.c[1]-oy,z=o.c[2]-oz;
    return {...o,c:[o.c[0],oy+cos*y-sin*z,oz+sin*y+cos*z],axes:[[1,0,0],[0,cos,sin],[0,-sin,cos]]};
  });
  for(const [i,k] of pairs){const a=moved[i],b=moved[k],id=a.id+' / '+b.id;if(_obbHit(a,b,1e-7)&&!hits.has(id))hits.set(id,frame);}
}
const bounds=id=>{const b=moved.find(o=>o.id===id);return b.c.map((v,i)=>{const h=b.axes.reduce((s,axis,k)=>s+Math.abs(axis[i])*b.h[k],0);return [v-h,v+h]});};
const contact=[['front-sole','back-brick'],['front-brick','back-sole']].map(([f,b])=>{
  const a=bounds(f),z=bounds(b);const overlap=i=>Math.min(a[i][1],z[i][1])-Math.max(a[i][0],z[i][0]);
  const mm=n=>Math.round(n*8*1e7)/1e7||0;
  return {parts:[f,b],gapMm:mm(a[2][0]-z[2][1]),widthMm:mm(overlap(0)),heightMm:mm(overlap(1))};
});
const report={model:m.meta.name,wingCheck,samples:9601,frameStep:.01,scope:'全机零件盒，双脚按视频拟合行程联动。仅排除四处已匹配夹口与轴的配合。未模拟凸点圆柱动态扫掠、塑料弹性及公差。',hits:Object.fromEntries(hits),contact,bearings,modules,core,dual,interfaces,seamLocks};
fs.writeFileSync(dir+'mechanical-check.json',JSON.stringify(report,null,2));console.log(modules,core,hits,contact);
assert.equal(hits.size,0);assert.ok(core&&modules.filter(g=>m.modules.find(x=>x.id===g.id).subassembly).every(m=>m.connected));
for(const c of contact)assert.deepEqual([c.gapMm,c.widthMm,c.heightMm],[0,32,8]);
