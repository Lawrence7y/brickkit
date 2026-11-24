
import fs from 'node:fs';
import { partBoxes } from '../src/core/core.js';
const cat = JSON.parse(fs.readFileSync('catalog/parts.json','utf8'));
const model = JSON.parse(fs.readFileSync('examples/lantern.reconstructed.v10.brick.json','utf8'));
const boxes=[];
for (const p of model.parts){ const def=cat.parts[p.part]; if(!def) continue; for(const bx of partBoxes(p,def)) boxes.push({...bx,p}); }
let minX=1e9,maxX=-1e9,minZ=1e9,maxZ=-1e9,minY=1e9,maxY=-1e9;
for(const b of boxes){minX=Math.min(minX,b.x0);maxX=Math.max(maxX,b.x1);minZ=Math.min(minZ,b.z0);maxZ=Math.max(maxZ,b.z1);minY=Math.min(minY,b.y0);maxY=Math.max(maxY,b.y1);}
console.log('bbox x',minX,maxX,'z',minZ,maxZ,'y',minY,maxY);
const ix0=Math.floor(minX), ix1=Math.ceil(maxX), iz0=Math.floor(minZ), iz1=Math.ceil(maxZ);
const sumX=ix0+ix1-1, sumZ=iz0+iz1-1;
console.log('sumX',sumX,'sumZ',sumZ);
const vox=new Set();
for(const b of boxes) for(let y=Math.floor(b.y0);y<Math.ceil(b.y1);y++) for(let z=Math.floor(b.z0);z<Math.ceil(b.z1);z++) for(let x=Math.floor(b.x0);x<Math.ceil(b.x1);x++) vox.add(x+','+y+','+z);
let missX=[], missZ=[];
for(const k of vox){ const [x,y,z]=k.split(',').map(Number);
  if(!vox.has((sumX-x)+','+y+','+z)) missX.push(k);
  if(!vox.has(x+','+y+','+(sumZ-z))) missZ.push(k);
}
console.log('voxels',vox.size,'missX',missX.length,'missZ',missZ.length);
const byY=new Map();
for(const k of missX){const [x,y,z]=k.split(',').map(Number); const key='y'+y; if(!byY.has(key))byY.set(key,[]); byY.get(key).push('('+x+','+z+')');}
for(const [k,v] of [...byY].sort()) console.log(' missX',k,v.slice(0,14).join(' '));
