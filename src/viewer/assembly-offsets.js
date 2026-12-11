import {partConnectors,partBoxes,partsConnected} from '../core/core.js';
const vectors={'+x':[1,0,0],'-x':[-1,0,0],'+y':[0,1,0],'-y':[0,-1,0],'+z':[0,0,1],'-z':[0,0,-1]};
const add=(a,b)=>a.map((v,i)=>v+b[i]);
const sub=(a,b)=>a.map((v,i)=>v-b[i]);
const scale=(v,s)=>v.map(x=>x*s||0);
function center(p,def){
 let b=null;
 if(def){
  try{b=partBoxes(p,def);}catch{try{b=partBoxes({...p,pose:undefined},def);}catch{b=null;}}
 }
 if(!b||!b.length)return [p.at?.[0]||0,p.at?.[1]||0,p.at?.[2]||0];
 return ['x','y','z'].map(a=>(Math.min(...b.map(q=>q[a+'0']))+Math.max(...b.map(q=>q[a+'1'])))/2);
}
function worldCenter(p,def){
 const c=center(p,def);
 return [c[0],c[1]*0.4,c[2]];
}
const isWheelLike=(p,def)=>{
 const name=`${p.part||''} ${def?.name||''} ${def?.zh||''}`;
 return p.part==='11208'||p.part==='11209'||/(rim|tyre|tire|wheel|轮毂|轮辋|轮胎)/i.test(name);
};
// Display-only separation vectors, not certification of a collision-free disassembly path.
export function partSeparationDirection(p,cat,byId){
 const parent=byId.get(p.snap?.on),def=parent&&cat.parts[parent.part];
 if(!parent||!def){
  const fb=vectors[parent?.up||p.up]||vectors['+y'];
  return p.snap?.under?scale(fb,-1):[...fb];
 }
 const ports=partConnectors(parent,def),port=(p.snap.under?ports.receptors:ports.studs)[p.snap.stud];
 let dir=[...(vectors[port?.dir]||vectors['+y'])];
 if(p.snap.under)return scale(dir,-1);
 if(['pin','axle','rim','tyre','hole'].includes(port?.kind)&&cat.parts[p.part]){
  const delta=sub(center(p,cat.parts[p.part]),center(parent,def));if(delta.reduce((s,v,i)=>s+v*dir[i],0)<0)dir=scale(dir,-1);
 }
 return dir;
}
// Preserve the existing layer layout except for underslung branches. Descendants inherit
// the same correction, so their parent cannot move down while they remain above it.
export function underExplodeOffsets(model,cat,baseOffsets,gap){
 const parts=model?.parts||[];
 const byId=new Map(parts.map(p=>[p.id,p])),done=new Map(),active=new Set();
 const base=id=>baseOffsets.get(id)||[0,0,0];
 const visit=id=>{
  if(done.has(id))return done.get(id);if(active.has(id))return [...base(id)];active.add(id);
  const p=byId.get(id),parentId=p?.snap?.on||p?.mount,parent=byId.get(parentId);
  let result=[...base(id)];
  if(parent){const parentOff=visit(parentId);result=add(result,sub(parentOff,base(parentId)));
   if(p.snap?.under){const distance=Math.max(gap,Math.abs(base(id)[1]-base(parentId)[1]));result=add(parentOff,scale(partSeparationDirection(p,cat,byId),distance));}
  }
  active.delete(id);done.set(id,result);return result;
 };
 for(const p of parts)visit(p.id);return done;
}
const PLATE=0.4;
function worldBox(p,def){
 let b=null;
 if(def){
  try{b=partBoxes(p,def);}catch{try{b=partBoxes({...p,pose:undefined},def);}catch{b=null;}}
 }
 if(!b||!b.length){
  const x=p.at?.[0]||0,y=(p.at?.[1]||0)*PLATE,z=p.at?.[2]||0;
  return {x0:x-0.4,x1:x+0.4,y0:y-0.2,y1:y+0.2,z0:z-0.4,z1:z+0.4,cx:x,cy:y,cz:z};
 }
 let x0=Infinity,y0=Infinity,z0=Infinity,x1=-Infinity,y1=-Infinity,z1=-Infinity;
 for(const q of b){
  if(q.x0<x0)x0=q.x0;if(q.x1>x1)x1=q.x1;
  if(q.y0*PLATE<y0)y0=q.y0*PLATE;if(q.y1*PLATE>y1)y1=q.y1*PLATE;
  if(q.z0<z0)z0=q.z0;if(q.z1>z1)z1=q.z1;
 }
 return {x0,x1,y0,y1,z0,z1,cx:(x0+x1)/2,cy:(y0+y1)/2,cz:(z0+z1)/2};
}
// Multi-directional exploded-view offsets: preserves coaxial rim/tire alignment along wheel axes,
// separates rear/front subassemblies, lifts stacked layers topologically, and enforces 3D clearance.
export function multidirExplodeOffsets(model,cat,objs,gap,modelCenter){
 const parts=model?.parts||[];
 if(!parts.length)return new Map();
 const byId=new Map(parts.map(p=>[p.id,p]));
 const wBox=new Map(parts.map(p=>[p.id,worldBox(p,cat?.parts?.[p.part])]));
 const layerRankById=new Map(objs.map(o=>[o.p.id,o.layerRank??0]));

 // Build physical connected components (snap/mount links + real connector/contact adjacency)
 // so parts placed via explicit `at` coordinates (without `snap.on`) stay in the main body
 // instead of being misclassified as detached ground props.
 const ufParent=new Map(parts.map(p=>[p.id,p.id]));
 const ufFind=id=>{
  let r=id;
  while(ufParent.get(r)!==r)r=ufParent.get(r);
  let cur=id;
  while(cur!==r){const nxt=ufParent.get(cur);ufParent.set(cur,r);cur=nxt;}
  return r;
 };
 const ufUnion=(a,b)=>{
  const ra=ufFind(a),rb=ufFind(b);
  if(ra!==rb)ufParent.set(ra,rb);
 };
 for(const p of parts){
  const pid=p?.snap?.on||p?.mount;
  if(pid&&byId.has(pid))ufUnion(p.id,pid);
 }
 const contactTol=0.14;
 for(let i=0;i<parts.length;i++){
  const a=parts[i],bA=wBox.get(a.id),defA=cat?.parts?.[a.part];
  for(let j=i+1;j<parts.length;j++){
   const b=parts[j];
   if(ufFind(a.id)===ufFind(b.id))continue;
   const bB=wBox.get(b.id);
   if(bA.x1+contactTol<bB.x0||bB.x1+contactTol<bA.x0)continue;
   if(bA.y1+contactTol<bB.y0||bB.y1+contactTol<bA.y0)continue;
   if(bA.z1+contactTol<bB.z0||bB.z1+contactTol<bA.z0)continue;
   const defB=cat?.parts?.[b.part];
   let linked=false;
   if(defA&&defB){
    try{linked=Boolean(partsConnected(a,defA,b,defB));}catch{linked=false;}
   }
   if(!linked){
    const ox=Math.min(bA.x1,bB.x1)-Math.max(bA.x0,bB.x0);
    const oy=Math.min(bA.y1,bB.y1)-Math.max(bA.y0,bB.y0);
    const oz=Math.min(bA.z1,bB.z1)-Math.max(bA.z0,bB.z0);
    const touching=(ox>=-contactTol&&oy>=-contactTol&&oz>=-contactTol)
     &&((ox>0.05&&oz>0.05)||(ox>0.05&&oy>0.05)||(oy>0.05&&oz>0.05));
    if(touching)linked=true;
   }
   if(linked)ufUnion(a.id,b.id);
  }
 }
 const compRoot=new Map(parts.map(p=>[p.id,ufFind(p.id)]));
 const compCounts=new Map();
 for(const r of compRoot.values())compCounts.set(r,(compCounts.get(r)||0)+1);
 let mainComp=compRoot.get(parts[0].id),bestCompScore=-1;
 for(const [r,cnt] of compCounts){
  let areaSum=0;
  for(const p of parts){
   if(compRoot.get(p.id)!==r)continue;
   const def=cat?.parts?.[p.part];
   areaSum+=(def?.size?.[0]||1)*(def?.size?.[1]||1);
  }
  const sc=cnt*1000+areaSum;
  if(sc>bestCompScore){bestCompScore=sc;mainComp=r;}
 }
 // Pick mainRoot inside mainComp: prefer snap-tree root at lowest layerRank with largest footprint
 const mainParts=parts.filter(p=>compRoot.get(p.id)===mainComp);
 const minMainLayer=Math.min(...mainParts.map(p=>layerRankById.get(p.id)??0));
 let mainRoot=mainParts[0]?.id||null,bestRootScore=-Infinity;
 for(const p of mainParts){
  const isTreeRoot=!(p.snap?.on&&byId.has(p.snap.on))&&!(p.mount&&byId.has(p.mount));
  const def=cat?.parts?.[p.part];
  const area=(def?.size?.[0]||1)*(def?.size?.[1]||1);
  const rank=layerRankById.get(p.id)??minMainLayer;
  const sc=(isTreeRoot?500:0)-(rank-minMainLayer)*200+area*10;
  if(sc>bestRootScore){bestRootScore=sc;mainRoot=p.id;}
 }
 // Identify genuinely detached ground props (physically disconnected AND outside main XZ footprint + 1 stud margin)
 let mainMinX=Infinity,mainMaxX=-Infinity,mainMinZ=Infinity,mainMaxZ=-Infinity;
 const compBounds=new Map();
 for(const p of parts){
  const r=compRoot.get(p.id),b=wBox.get(p.id);
  const cb=compBounds.get(r)||{x0:Infinity,x1:-Infinity,z0:Infinity,z1:-Infinity};
  if(b.x0<cb.x0)cb.x0=b.x0;if(b.x1>cb.x1)cb.x1=b.x1;
  if(b.z0<cb.z0)cb.z0=b.z0;if(b.z1>cb.z1)cb.z1=b.z1;
  compBounds.set(r,cb);
  if(r===mainComp){
   if(b.x0<mainMinX)mainMinX=b.x0;if(b.x1>mainMaxX)mainMaxX=b.x1;
   if(b.z0<mainMinZ)mainMinZ=b.z0;if(b.z1>mainMaxZ)mainMaxZ=b.z1;
  }
 }
 const detachedRoots=new Set();
 for(const [r,cb] of compBounds){
  if(r===mainComp)continue;
  if(cb.x1<mainMinX-1.0||cb.x0>mainMaxX+1.0||cb.z1<mainMinZ-1.0||cb.z0>mainMaxZ+1.0){
   detachedRoots.add(r);
  }
 }

 const mainRank=minMainLayer;
 const bodyCx=Number.isFinite(mainMinX)?(mainMinX+mainMaxX)/2:(modelCenter?.x||0);
 const bodyCz=Number.isFinite(mainMinZ)?(mainMinZ+mainMaxZ)/2:(modelCenter?.z||0);

 // Classify coaxial wheel chains (e.g. axle -> rim -> tire)
 const isCoaxialChain=new Map();
 const checkCoaxial=(id,seen=new Set())=>{
  if(isCoaxialChain.has(id))return isCoaxialChain.get(id);
  if(seen.has(id))return false;seen.add(id);
  const p=byId.get(id);
  if(!p){isCoaxialChain.set(id,false);return false;}
  const def=cat?.parts?.[p.part];
  const dir=partSeparationDirection(p,cat,byId);
  const horizDir=Math.abs(dir[1])<0.1&&(Math.abs(dir[0])>0.5||Math.abs(dir[2])>0.5);
  const pid=p.snap?.on||p.mount;
  const parentCoax=pid?checkCoaxial(pid,seen):false;
  const coax=(horizDir&&(isWheelLike(p,def)||p.up==='+y'||p.up==='-y'))||(parentCoax&&horizDir);
  isCoaxialChain.set(id,coax);return coax;
 };
 for(const p of parts)checkCoaxial(p.id);

 // True underslung parts: vertical parts mounted under chassis/plates that descend below parent
 const isUnder=new Map();
 const checkUnder=(id,seen=new Set())=>{
  if(isUnder.has(id))return isUnder.get(id);
  if(seen.has(id))return false;seen.add(id);
  const p=byId.get(id);
  if(!p){isUnder.set(id,false);return false;}
  const u=p.up||'+y';
  if(u!=='+y'&&u!=='-y'){isUnder.set(id,false);return false;}
  if(p.snap?.under){isUnder.set(id,true);return true;}
  const pid=p.snap?.on||p.mount,parent=pid?byId.get(pid):null;
  const val=Boolean(parent&&checkUnder(pid,seen)&&!isCoaxialChain.get(id)&&((p.at?.[1]??0)<(parent.at?.[1]??0)-0.05));
  isUnder.set(id,val);return val;
 };
 for(const p of parts)checkUnder(p.id);
 const underDepth=id=>{
  let d=0,cur=byId.get(id),g=0;
  while(cur&&g++<20){if(!isUnder.get(cur.id))break;d++;const pid=cur.snap?.on||cur.mount;cur=pid?byId.get(pid):null;}
  return d;
 };

 // Group horizontal SNOT subassemblies (front/rear bumpers, side cladding)
 const snotGroups=new Map();
 const snotMemberDir=new Map();
 for(const p of parts){
  const u=p.up||'+y';
  if(isCoaxialChain.get(p.id))continue;
  if(u==='+x'||u==='-x'||u==='+z'||u==='-z'){
   const key=p.module?`mod:${p.module}:${u}`:`dir:${u}:${compRoot.get(p.id)}`;
   if(!snotGroups.has(key))snotGroups.set(key,{up:u,uVec:vectors[u],ids:[]});
   snotGroups.get(key).ids.push(p.id);
   snotMemberDir.set(p.id,vectors[u]);
  }
 }

 const uprightStep=Math.max(0.62,gap*1.12);
 const stackStep=Math.max(0.68,gap*1.2);
 const snotOff=new Map();
 for(const g of snotGroups.values()){
  const projs=g.ids.map(id=>{
   const p=byId.get(id);
   const pr=(p.at[0]||0)*g.uVec[0]+(p.at[2]||0)*g.uVec[2];
   return Math.round(pr*5)/5;
  });
  const stations=[...new Set(projs)].sort((a,b)=>a-b);
  const bs=g.ids.map(id=>wBox.get(id));
  const gCx=bs.reduce((s,c)=>s+c.cx,0)/bs.length;
  const gCy=bs.reduce((s,c)=>s+c.cy,0)/bs.length;
  const gCz=bs.reduce((s,c)=>s+c.cz,0)/bs.length;
  const minY=Math.min(...g.ids.map(id=>byId.get(id).at?.[1]??0));
  const maxY=Math.max(...g.ids.map(id=>byId.get(id).at?.[1]??0));
  let anchorSum=0,anchorCnt=0;
  for(const p of parts){
   if((p.up||'+y')==='+y'&&!isCoaxialChain.get(p.id)&&!isUnder.get(p.id)&&compRoot.get(p.id)===mainComp){
    const py=p.at?.[1]??0;
    if(py>=minY-0.6&&py<=maxY+0.6){
     anchorSum+=Math.max(0,(layerRankById.get(p.id)??mainRank)-mainRank)*uprightStep;
     anchorCnt++;
    }
   }
  }
  const rawAnchor=anchorCnt?anchorSum/anchorCnt:gap*1.2;
  const anchorY=Math.max(0.4,Math.min(1.4,rawAnchor));
  const snotStep=Math.max(0.75,gap*1.25);
  g.ids.forEach((id,idx)=>{
   const rank=stations.indexOf(projs[idx]);
   const b=bs[idx];
   const axial=(2.1+rank*1.45)*snotStep;
   const lat=Math.abs(g.uVec[0])>0.5?[0,(b.cz-gCz)*0.78*snotStep]:[(b.cx-gCx)*0.78*snotStep,0];
   const dy=(b.cy-gCy)*0.85*snotStep;
   snotOff.set(id,[
    g.uVec[0]*axial+(Math.abs(g.uVec[2])>0.5?lat[0]:0),
    anchorY+dy,
    g.uVec[2]*axial+(Math.abs(g.uVec[0])>0.5?lat[1]:0),
   ]);
  });
 }

 const isMinifig=id=>{
  const p=byId.get(id),def=cat?.parts?.[p?.part];
  return def?.kind==='minifig'||String(p?.id||'').startsWith('minifig');
 };
 const uprightYMemo=new Map(),uprightVisiting=new Set();
 const solveUprightY=id=>{
  if(uprightYMemo.has(id))return uprightYMemo.get(id);
  if(uprightVisiting.has(id))return 0;
  if(id===mainRoot&&(layerRankById.get(id)??mainRank)<=mainRank){uprightYMemo.set(id,0);return 0;}
  uprightVisiting.add(id);
  const p=byId.get(id);
  const myRank=layerRankById.get(id)??mainRank;
  let y=Math.max(0,(myRank-mainRank)*uprightStep);
  const pid=p?.snap?.on||p?.mount,parent=pid?byId.get(pid):null;
  if(parent){
   const pu=parent.up||'+y';
   const pRank=layerRankById.get(pid)??mainRank;
   if((pu==='+y'||pu==='-y')&&!isUnder.get(pid)&&!isCoaxialChain.get(pid)&&!snotOff.has(pid)&&!detachedRoots.has(compRoot.get(pid))){
    // Keep same-elevation parts level across snap-linked and explicit-at parts;
    // only bump above parent when parent sits at the same or higher layerRank.
    const minAbove=pRank>=myRank?solveUprightY(pid)+stackStep:solveUprightY(pid)+uprightStep*0.65;
    y=Math.max(y,minAbove);
   }
  }
  uprightVisiting.delete(id);uprightYMemo.set(id,y);return y;
 };

 const hasCoaxialWheels=[...isCoaxialChain.values()].some(Boolean);
 const xSpread=hasCoaxialWheels?0.28:0.34;
 const zSpread=hasCoaxialWheels?0.82:0.34;
 const xDead=hasCoaxialWheels?0.75:0.35;
 const zDead=hasCoaxialWheels?0.25:0.35;
 const out=new Map(),visiting=new Set();
 const axisGap=Math.max(0.85,gap);
 const latGap=Math.max(0.68,gap*1.15);
 const underStep=Math.max(0.85,gap*1.45);
 const solve=id=>{
  if(out.has(id))return out.get(id);
  if(visiting.has(id))return [0,0,0];
  visiting.add(id);
  const p=byId.get(id);
  let res;
  if(!p){res=[0,0,0];}
  else if(isCoaxialChain.get(id)){
   const pid=p.snap?.on||p.mount;
   const pOff=(pid&&byId.has(pid))?solve(pid):[0,0,0];
   const dir=partSeparationDirection(p,cat,byId);
   const def=cat?.parts?.[p.part];
   const isTyre=p.part==='11209'||/(tyre|tire|轮胎)/i.test(`${def?.name||''} ${def?.zh||''}`);
   const step=isTyre?axisGap*2.25:axisGap*1.85;
   res=add(pOff,scale(dir,step));
  }else if(snotOff.has(id)){
   res=[...snotOff.get(id)];
  }else if(detachedRoots.has(compRoot.get(id))){
   const r=compRoot.get(id),rc=wBox.get(r);
   const rdx=rc.cx-bodyCx,rdz=rc.cz-bodyCz,push=axisGap*3.8;
   let px=0,pz=0;
   if(Math.abs(rdz)>=Math.abs(rdx)&&Math.abs(rdz)>2.0)pz=Math.sign(rdz)*push;
   else if(Math.abs(rdx)>2.0)px=Math.sign(rdx)*push;
   const rRank=layerRankById.get(r)??0,pRank=layerRankById.get(id)??rRank;
   res=id===r?[px,0,pz]:[px,Math.max(gap*1.85,(pRank-rRank)*gap*1.85),pz];
  }else if(id===mainRoot&&(layerRankById.get(id)??mainRank)<=mainRank){
   res=[0,0,0];
  }else if(isUnder.get(id)){
   const b=wBox.get(id);
   const dx=Math.abs(b.cx-bodyCx)>0.75?(b.cx-bodyCx)*0.22*latGap:0;
   res=[dx,-underDepth(id)*underStep,0];
  }else if(isMinifig(id)){
   res=[0,solveUprightY(id),0];
  }else{
   const y=solveUprightY(id),b=wBox.get(id);
   const dx=Math.abs(b.cx-bodyCx)>xDead?(b.cx-bodyCx)*xSpread*latGap:0;
   const dz=Math.abs(b.cz-bodyCz)>zDead?(b.cz-bodyCz)*zSpread*latGap:0;
   res=[dx,y,dz];
  }
  visiting.delete(id);out.set(id,res);return res;
 };
 for(const p of parts)solve(p.id);

 // 3D AABB minimum-clearance relaxation pass while preserving coaxial wheel alignment & SNOT direction
 const minGap=0.24;
 const coaxSet=new Set();
 for(const p of parts){
  if(isCoaxialChain.get(p.id)){
   coaxSet.add(p.id);
   const pid=p.snap?.on||p.mount;
   if(pid&&byId.has(pid))coaxSet.add(pid);
  }
 }
 const pinned=new Set([mainRoot]);
 const ids=parts.map(p=>p.id);
 for(let iter=0;iter<48;iter++){
  let moved=false;
  for(let i=0;i<ids.length;i++){
   const idA=ids[i],bA=wBox.get(idA),oA=out.get(idA);
   const movA=!pinned.has(idA)&&!coaxSet.has(idA)&&!detachedRoots.has(compRoot.get(idA));
   for(let j=i+1;j<ids.length;j++){
    const idB=ids[j],bB=wBox.get(idB),oB=out.get(idB);
    const movB=!pinned.has(idB)&&!coaxSet.has(idB)&&!detachedRoots.has(compRoot.get(idB));
    if(!movA&&!movB)continue;
    const ax0=bA.x0+oA[0],ax1=bA.x1+oA[0],ay0=bA.y0+oA[1],ay1=bA.y1+oA[1],az0=bA.z0+oA[2],az1=bA.z1+oA[2];
    const bx0=bB.x0+oB[0],bx1=bB.x1+oB[0],by0=bB.y0+oB[1],by1=bB.y1+oB[1],bz0=bB.z0+oB[2],bz1=bB.z1+oB[2];
    const need=[Math.min(ax1,bx1)-Math.max(ax0,bx0)+minGap,Math.min(ay1,by1)-Math.max(ay0,by0)+minGap,Math.min(az1,bz1)-Math.max(az0,bz0)+minGap];
    if(need[0]<=0||need[1]<=0||need[2]<=0)continue;
    const acx=bA.cx+oA[0],acy=bA.cy+oA[1],acz=bA.cz+oA[2];
    const bcx=bB.cx+oB[0],bcy=bB.cy+oB[1],bcz=bB.cz+oB[2];
    const sA=snotMemberDir.get(idA),sB=snotMemberDir.get(idB);
    let k=0;
    if((sA&&Math.abs(sA[0])>0.5&&!sB)||(sB&&Math.abs(sB[0])>0.5&&!sA)){
     k=need[0]<need[1]*2.2?0:(need[1]<need[2]?1:2);
    }else if(Math.abs(bA.cy-bB.cy)>0.25&&need[1]<=Math.min(need[0],need[2])*1.35){
     k=1;
    }else{
     k=need[1]<=need[0]&&need[1]<=need[2]?1:(need[2]<=need[0]?2:0);
    }
    const pushAmt=need[k]+0.01;
    if(k===1){
     const aHigh=acy>=bcy;
     if(aHigh){
      if(movA&&!isUnder.get(idA)){oA[1]+=pushAmt;moved=true;}
      else if(movB&&(isUnder.get(idB)||!movA)){oB[1]-=pushAmt;moved=true;}
     }else{
      if(movB&&!isUnder.get(idB)){oB[1]+=pushAmt;moved=true;}
      else if(movA&&(isUnder.get(idA)||!movB)){oA[1]-=pushAmt;moved=true;}
     }
    }else{
     const centerK=k===0?bodyCx:bodyCz;
     const ca=k===0?acx:acz,cb=k===0?bcx:bcz;
     if(sA&&Math.abs(sA[k])>0.5&&movA){oA[k]+=Math.sign(sA[k])*pushAmt;moved=true;}
     else if(sB&&Math.abs(sB[k])>0.5&&movB){oB[k]+=Math.sign(sB[k])*pushAmt;moved=true;}
     else{
      const da=ca-centerK,db=cb-centerK;
      if(movA&&movB){
       const sgn=Math.abs(ca-cb)>1e-3?Math.sign(ca-cb):(Math.abs(da)>=Math.abs(db)?(Math.sign(da)||1):-(Math.sign(db)||1));
       oA[k]+=sgn*pushAmt*0.52;oB[k]-=sgn*pushAmt*0.52;moved=true;
      }else if(movA){
       const sgn=Math.abs(ca-cb)>1e-3?Math.sign(ca-cb):(Math.sign(da)||1);
       oA[k]+=sgn*pushAmt;moved=true;
      }else if(movB){
       const sgn=Math.abs(cb-ca)>1e-3?Math.sign(cb-ca):(Math.sign(db)||1);
       oB[k]+=sgn*pushAmt;moved=true;
      }
     }
    }
   }
  }
  if(!moved)break;
 }
 // Re-lock coaxial child (x, y) to its parent axle/rim to guarantee exact coaxiality
 for(const p of parts){
  if(isCoaxialChain.get(p.id)){
   const pid=p.snap?.on||p.mount;
   if(pid&&out.has(pid)){
    const dir=partSeparationDirection(p,cat,byId);
    const po=out.get(pid),cur=out.get(p.id);
    if(Math.abs(dir[2])>0.5){cur[0]=po[0];cur[1]=po[1];}
    else if(Math.abs(dir[0])>0.5){cur[1]=po[1];cur[2]=po[2];}
   }
  }
 }
 return out;
}
