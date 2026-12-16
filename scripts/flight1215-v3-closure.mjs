// Independent high-resolution check for the two shaft lines, carried out in stud units.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {partBoxes,partConnectors,PLATE} from '../src/core/core.js';
import {_obbOfBox,_obbHit} from '../src/core/collision/sweep.js';
const dir=fileURLToPath(new URL('../out/flight1215-v3/',import.meta.url));
const m=JSON.parse(fs.readFileSync(dir+'base.brick.json'));
const c=loadRepoCatalog();
const j=m.mechanisms.find(m=>m.id==='fold');
const geom=m.parts.flatMap(p=>partBoxes(p,c.parts[p.part]).map(box=>({id:p.id,index:j.groups.findIndex(ids=>ids.includes(p.id)),..._obbOfBox(box)})));
function pose(b,deg){
  if(b.index<0)return b;
  const {pivot,axis,travel}=j.groupAxes[b.index];
  deg=90*Math.min(1,Math.max(0,(deg-travel[0])/(travel[1]-travel[0])));
  assert.equal(Math.abs(axis[0]),1);
  const a=deg*axis[0]*Math.PI/180,cos=Math.cos(a),sin=Math.sin(a);
  const y=b.c[1]-pivot[1]*PLATE,z=b.c[2]-pivot[2];
  return {...b,c:[b.c[0],pivot[1]*PLATE+cos*y-sin*z,pivot[2]+sin*y+cos*z],axes:[[1,0,0],[0,cos,sin],[0,-sin,cos]]};
}
const bearings=[];
for(const id of ['front','back']){
  const bar=m.parts.find(p=>p.id===id+'-bar');
  const shaft=partConnectors(bar,c.parts[bar.part]).studs.find(s=>s.kind==='bar');
  for(const p of m.parts.filter(p=>p.id.startsWith(id+'-clip'))){
    const clip=partConnectors(p,c.parts[p.part]).receptors.find(r=>r.kind==='clip');
    assert.deepEqual(shaft.pos.slice(1),clip.pos.slice(1));
    assert.equal(shaft.axis,clip.axis);
    assert.ok(Math.abs(shaft.pos[0]-clip.pos[0])<=shaft.span);
    bearings.push([p.id,bar.id]);
  }
}
const pairs=[];
for(const [i,a] of geom.entries())for(const [k,b] of geom.entries()){
  if(k<=i||a.index===b.index||bearings.some(pair=>pair.includes(a.id)&&pair.includes(b.id)))continue;
  pairs.push([i,k]);
}
const hits=new Map();
for(let step=0;step<=900;step++){
  const moved=geom.map(b=>pose(b,step/10));
  for(const [i,k] of pairs){
    const a=moved[i],b=moved[k];
    if(_obbHit(a,b,1e-7)) {
      const label=a.id+' / '+b.id;
      if(!hits.has(label))hits.set(label,step/10);
    }
  }
}
const closed=geom.map(b=>pose(b,90));
function bounds(id){
  const b=closed.find(b=>b.id===id);
  return b.c.map((v,i)=>{const h=b.axes.reduce((s,axis,k)=>s+Math.abs(axis[i])*b.h[k],0);return [v-h,v+h]});
}
const seams=[['front-sole','back-brick'],['front-brick','back-sole']].map(([f,b])=>{
  const a=bounds(f),z=bounds(b);
  const overlap=i=>Math.min(a[i][1],z[i][1])-Math.max(a[i][0],z[i][0]);
  return {parts:[f,b],gapMm:Math.abs(+((a[2][0]-z[2][1])*8).toFixed(7)),widthMm:+(overlap(0)*8).toFixed(7),heightMm:+(overlap(1)*8).toFixed(7)};
});
const result={model:'base.brick.json',angleStep:0.1,samples:901,axes:j.groupAxes,bearings,firstCollisionDegrees:Object.fromEntries(hits),seams,scope:'零件实体盒，配对夹口与横杆除外。未对圆柱凸点、塑料公差或实物扣合力做动态测量。'};
fs.writeFileSync(dir+'closure.json',JSON.stringify(result,null,2));
console.log(result);
assert.equal(hits.size,0);
for(const seam of seams)assert.deepEqual([seam.gapMm,seam.widthMm,seam.heightMm],[0,32,8]);
