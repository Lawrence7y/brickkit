// Conservative fine columns from clipped official LDraw surface polygons.
// Surface polygons form envelopes, including vertical faces with line-shaped XZ projections.
// Reject uncovered official surface samples; clipping must retain positive 3D surface area.
import fs from 'node:fs';
import path from 'node:path';
import {trianglesFromText,refCandidates,STUD_PRIMITIVES,PROTRUSION_PRIMITIVES} from '../src/ldraw/ldraw.js';
import {effectiveLdrawOrigin} from '../src/ldraw/anchor.mjs';
const root=path.resolve('catalog/ldraw');
const resolve=ref=>{const refs=ref.startsWith('parts/')?[ref]:refCandidates(ref);for(const rel of refs)for(const dir of [root,path.resolve('catalog/ldraw-full')]){const f=path.join(dir,rel);if(fs.existsSync(f))return fs.readFileSync(f,'utf8');}throw new Error('Missing official reference '+ref);};
const clip=(poly,axis,v,greater)=>{const out=[];for(let i=0;i<poly.length;i++){const a=poly[i],b=poly[(i+1)%poly.length],da=a[axis]-v,db=b[axis]-v,ia=greater?da>=-1e-9:da<=1e-9,ib=greater?db>=-1e-9:db<=1e-9;if(ia)out.push(a);if(ia!==ib&&Math.abs(da-db)>1e-12){const t=da/(da-db);out.push(a.map((x,j)=>x+t*(b[j]-x)));}}return out;};
const round=v=>Math.round(v*1e8)/1e8;
// A vertical polygon has zero projected XZ area but still encloses real material.
// Compute its vector area in 3D so edge/point contacts with a cell remain excluded.
function surfaceArea(poly){
 const sum=[0,0,0];
 for(let i=1;i+1<poly.length;i++){
  const a=poly[i].map((v,k)=>v-poly[0][k]),b=poly[i+1].map((v,k)=>v-poly[0][k]);
  sum[0]+=a[1]*b[2]-a[2]*b[1];sum[1]+=a[2]*b[0]-a[0]*b[2];sum[2]+=a[0]*b[1]-a[1]*b[0];
 }
 return Math.hypot(...sum)/2;
}
export function measureFineShell(id,def,{pitch=0.1,includeConnectors=false}={}){
 if(!Number.isFinite(pitch)||pitch<=0)throw new Error('pitch must be a positive finite number');
 const text=resolve('parts/'+id+'.dat');if(!text)throw new Error('Missing official part '+id);
 const skipPrim=base=>!includeConnectors&&(STUD_PRIMITIVES.has(base)||PROTRUSION_PRIMITIVES.has(base)||(base.startsWith('stug')&&!/^stug[34]/.test(base)));
 const origin=effectiveLdrawOrigin(id,def);
 const polygons=[...trianglesFromText(text,resolve,{skipPrim})].map(poly=>poly.map(v=>[v[0]/20+origin[0],(origin[1]*8-v[1])/8,-v[2]/20+origin[2]]));
 if(!polygons.length)throw new Error('No official body surface polygons: '+id);
 const all=polygons.flat(),bounds=[0,2].map(i=>[Math.min(...all.map(p=>p[i])),Math.max(...all.map(p=>p[i]))]);
 const cells=new Map();
 for(const poly of polygons){const x0=Math.floor(Math.min(...poly.map(p=>p[0]))/pitch+1e-7),x1=Math.ceil(Math.max(...poly.map(p=>p[0]))/pitch-1e-7)-1,z0=Math.floor(Math.min(...poly.map(p=>p[2]))/pitch+1e-7),z1=Math.ceil(Math.max(...poly.map(p=>p[2]))/pitch-1e-7)-1;
  for(let i=x0;i<=Math.max(x0,x1);i++)for(let k=z0;k<=Math.max(z0,z1);k++){
   let q=clip(poly,0,i*pitch,true);q=clip(q,0,(i+1)*pitch,false);q=clip(q,2,k*pitch,true);q=clip(q,2,(k+1)*pitch,false);if(!q.length)continue;
   if(surfaceArea(q)<1e-10)continue;
   const key=i+','+k,prev=cells.get(key)??{i,k,lo:Infinity,hi:-Infinity};prev.lo=Math.min(prev.lo,...q.map(v=>v[1]));prev.hi=Math.max(prev.hi,...q.map(v=>v[1]));cells.set(key,prev);
  }
 }
 const boxes=[];for(const {i,k,lo,hi}of cells.values()){const xa=Math.max(i*pitch,bounds[0][0]),xb=Math.min((i+1)*pitch,bounds[0][1]),za=Math.max(k*pitch,bounds[1][0]),zb=Math.min((k+1)*pitch,bounds[1][1]);if(hi-lo>1e-8&&xb-xa>1e-8&&zb-za>1e-8)boxes.push([round(xa),round(xb),round(lo),round(hi),round(za),round(zb)]);}
 // Merge exact-equal neighboring intervals only, never remove represented material.
 let current=boxes;for(const axis of [0,4]){const group=new Map();for(const b of current){const key=b.filter((_,i)=>i!==axis&&i!==axis+1).join(',');const rows=group.get(key)??[];rows.push(b);group.set(key,rows);}const merged=[];for(const rows of group.values()){rows.sort((a,b)=>a[axis]-b[axis]);let last=null;for(const b of rows){if(last&&Math.abs(last[axis+1]-b[axis])<1e-7)last[axis+1]=b[axis+1];else{last=[...b];merged.push(last);}}}current=merged;}
 const samples=polygons.flatMap(poly=>[...poly,poly[0].map((_,i)=>poly.reduce((s,p)=>s+p[i],0)/poly.length)]);
 const missed=samples.filter(p=>!current.some(b=>p[0]>=b[0]-1e-7&&p[0]<=b[1]+1e-7&&p[1]>=b[2]-1e-7&&p[1]<=b[3]+1e-7&&p[2]>=b[4]-1e-7&&p[2]<=b[5]+1e-7));
 if(missed.length)throw Object.assign(new Error('Uncovered official material samples: '+id+' ('+missed.length+'/'+samples.length+')'),{evidence:{part:id,pitch,missed:missed.slice(0,8)}});
 return {boxes:current,boxesSource:'ldraw-clipped-fine-columns',boxesCoverage:1-missed.length/samples.length,evidence:{part:id,pitch,includeConnectors,polygons:polygons.length,samples:samples.length,missed:missed.slice(0,8),bounds,declaredOrigin:def.ldrawOrigin,effectiveOrigin:origin,method:'Clip positive-3D-area surface polygons (including vertical faces) to XZ columns, retain full vertical envelopes, merge identical intervals, and reject uncovered official surface samples.'}};
}
