import test from 'node:test';
import assert from 'node:assert/strict';
import {triangleIntersectsBox,voxelizeSurfaces,erodeVoxelOccupancy} from '../src/ldraw/solid-voxel.mjs';
import {boxesCollide,PLATE} from '../src/core/core.js';
function cube(x0,x1,y0,y1,z0,z1){
 const v=[[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];
 return [[0,1,2,3],[4,7,6,5],[0,4,5,1],[3,2,6,7],[0,3,7,4],[1,5,6,2]].flatMap(([a,b,c,d])=>[[v[a],v[b],v[c]],[v[a],v[c],v[d]]]);
}
const inside=(boxes,p)=>boxes.some(b=>p[0]>=b.x0-1e-9&&p[0]<=b.x1+1e-9&&p[1]>=b.y0-1e-9&&p[1]<=b.y1+1e-9&&p[2]>=b.z0-1e-9&&p[2]<=b.z1+1e-9);
const plates=boxes=>boxes.map(b=>({...b,y0:b.y0/PLATE,y1:b.y1/PLATE}));
test('SAT detects crossing and contact but rejects corner separation despite AABB overlap',()=>{
 const b={x0:-.5,x1:.5,y0:-.5,y1:.5,z0:-.5,z1:.5};
 assert.equal(triangleIntersectsBox([[0,0,0],[1,0,0],[0,1,0]],b),true);
 assert.equal(triangleIntersectsBox([[.5,0,0],[.5,.1,0],[.5,0,.1]],b),true);
 assert.equal(triangleIntersectsBox([[2,0,0],[2,1,0],[2,0,1]],b),false);
 assert.equal(triangleIntersectsBox([[1.1,1.1,0],[1.1,0,1.1],[0,1.1,1.1]],b),false);
});
test('closed bulk is filled, bounded, completely meshed and retains all surface samples',()=>{
 const r=voxelizeSurfaces(cube(.013,.217,-.087,.119,.021,.229));
 assert.ok(r.stats.filledCells>0);assert.equal(r.stats.missedSamples,0);
 assert.equal(r.stats.materialCells,r.stats.boundaryCells+r.stats.filledCells);
 assert.equal(inside(r.boxes,[.1,.01,.1]),true);
 for(const b of r.boxes){assert.ok(b.x0>=.013&&b.x1<=.217);assert.ok(b.y0>=-.087&&b.y1<=.119);assert.ok(b.z0>=.021&&b.z1<=.229);}
});
test('an open cavity remains empty while its actual floor and walls stay solid',()=>{
 const tris=[cube(0,.4,0,.04,0,.4),cube(0,.04,.04,.4,0,.4),cube(.36,.4,.04,.4,0,.4),cube(.04,.36,.04,.4,0,.04),cube(.04,.36,.04,.4,.36,.4)].flat();
 const r=voxelizeSurfaces(tris);
 assert.equal(inside(r.boxes,[.2,.2,.2]),false);
 assert.equal(inside(r.boxes,[.02,.2,.2]),true);
 assert.equal(inside(r.boxes,[.2,.02,.2]),true);
 // The redundant cover must not add material to the known analytic empty core.
 for(const b of r.boxes.slice(r.stats.materialBoxes)){
  for(const x of [b.x0,(b.x0+b.x1)/2,b.x1])for(const y of [b.y0,(b.y0+b.y1)/2,b.y1])for(const z of [b.z0,(b.z0+b.z1)/2,b.z1])assert.ok(x<=.051||x>=.349||y<=.051||z<=.051||z>=.349);
 }
});
test('contained overlapping cover restores unchanged collision thresholds across subdivision seams',()=>{
 const r=voxelizeSurfaces(cube(0,.08,0,.08,0,.08));
 const split=[];for(const x of [0,.04])for(const y of [0,.04])for(const z of [0,.04])split.push({x0:x,x1:x+.04,y0:y,y1:y+.04,z0:z,z1:z+.04});
 const original=plates(split);assert.equal(boxesCollide(original,original),null,'old per-box predicate misses the same occupied union if subdivided');
 const cover=r.boxes.slice(r.stats.materialBoxes);assert.ok(cover.length);
 assert.ok(cover.every(b=>b.x0>=0&&b.x1<=.08&&b.y0>=0&&b.y1<=.08&&b.z0>=0&&b.z1<=.08),'cover is contained in the original material');
 const augmented=plates(split.concat(cover));assert.ok(boxesCollide(augmented,augmented));
 assert.ok(boxesCollide(augmented,augmented.map(b=>({...b,x0:b.x0+.025,x1:b.x1+.025}))));
 assert.equal(boxesCollide(augmented,augmented.map(b=>({...b,x0:b.x0+.08,x1:b.x1+.08}))),null,'face-touching objects still do not collide');
});
test('sequential erosion equals a full cubic neighbourhood, including off-axis holes',()=>{
 const n=[9,9,9],index=(i,j,k)=>(j*n[2]+k)*n[0]+i,grid={n,index};
 let seed=241;const random=()=>{seed=(1664525*seed+1013904223)>>>0;return seed/2**32;};
 for(const radius of [1,2])for(let trial=0;trial<5;trial++){
  const state=Uint8Array.from({length:729},()=>random()<.99?1:0);
  // This diagonal hole does not lie on any of the three lines through centre.
  state.fill(1);state[index(4-radius,4-radius,4-radius)]=0;
  if(trial)for(let i=0;i<state.length;i++)if(random()<.01)state[i]=0;
  const actual=erodeVoxelOccupancy(grid,state,radius);
  assert.equal(actual[index(4,4,4)],0,'off-axis holes must be removed by sequential, rather than cross-shaped, erosion');
  for(let j=0;j<9;j++)for(let k=0;k<9;k++)for(let i=0;i<9;i++){
   let full=true;
   for(let dy=-radius;dy<=radius;dy++)for(let dz=-radius;dz<=radius;dz++)for(let dx=-radius;dx<=radius;dx++)if(i+dx<0||i+dx>=9||j+dy<0||j+dy>=9||k+dz<0||k+dz>=9||state[index(i+dx,j+dy,k+dz)]!==1)full=false;
   assert.equal(actual[index(i,j,k)],full?1:0);
  }
 }
});
test('unsupported precision and excessive memory fail before generating a proxy',()=>{
 assert.throws(()=>voxelizeSurfaces(cube(0,.1,0,.1,0,.1),{pitch:.025}),/exactly divide/);
 assert.throws(()=>voxelizeSurfaces(cube(0,.1,0,.1,0,.1),{maxCells:100}),/cell limit/);
 assert.throws(()=>voxelizeSurfaces([]),/triangles/);
 assert.throws(()=>voxelizeSurfaces([[[0,0,0],[1,0,0],[0,NaN,0]]]),/finite/);
});
