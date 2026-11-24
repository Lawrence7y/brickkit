import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {loadCatalog} from '../scripts/gen-60239-manual-v3.mjs';
import {bboxFromText,refCandidates,STUD_PRIMITIVES,PROTRUSION_PRIMITIVES} from '../src/ldraw/ldraw.js';
import {partBoxes,partsCollide,partConnectors} from '../src/core/core.js';
const catalog=loadCatalog();
const read=raw=>{for(const rel of refCandidates(raw))for(const dir of ['catalog/ldraw','catalog/ldraw-full']){const file=path.join(dir,rel);if(fs.existsSync(file))return fs.readFileSync(file,'utf8');}throw new Error('Missing official geometry '+raw);};
const skip=base=>STUD_PRIMITIVES.has(base)||PROTRUSION_PRIMITIVES.has(base)||(base.startsWith('stug')&&!/^stug[34]/.test(base));
const body=id=>bboxFromText(read(id+'.dat'),read,{skipInstance:skip});
const pose=(part,at,rot=0)=>({id:part,part,at,rot,up:'+y'});
const collides=(a,b)=>!!partsCollide(a,catalog.parts[a.part],partBoxes(a,catalog.parts[a.part]),b,catalog.parts[b.part],partBoxes(b,catalog.parts[b.part]));

test('small slopes use the official body-bottom origin, not nominal height',()=>{
 for(const id of ['54200','29119','29120','85984','93273']){
  const native=body(id),origin=catalog.parts[id].ldrawOrigin;
  assert.equal(origin[1]*8,native.max[1],id);
  assert.equal(native.max[1],0,id);
 }
});

test('27263 native half-stud offset is converted into the centered stud frame',()=>{
 const native=body('27263'),d=catalog.parts['27263'];
 assert.deepEqual(d.ldrawOrigin,[-0.5,1,0.5]);
 assert.equal((native.min[0]+native.max[0])/40+d.ldrawOrigin[0],0);
 assert.equal(-(native.min[2]+native.max[2])/40+d.ldrawOrigin[2],0);
 const bs=partBoxes(pose('27263',[0,0,0]),d);
 assert.equal(Math.min(...bs.map(b=>b.x0)),0);
 assert.equal(Math.max(...bs.map(b=>b.x1)),2);
 assert.equal(Math.min(...bs.map(b=>b.z0)),0);
 assert.equal(Math.max(...bs.map(b=>b.z1)),2);
});

test('same-layer blue and white L parts interlock only with complementary gaps',()=>{
 const blue=pose('2420',[0,0,0]),white=pose('27263',[1,0,0],180);
 assert.equal(collides(blue,white),false);
 assert.equal(collides(blue,{...white,rot:90}),true);
 const receptors=partConnectors(blue,catalog.parts['2420']).receptors;
 assert.equal(receptors.length,3);
 assert.equal(receptors.some(r=>r.pos[0]===1.5&&r.pos[2]===0.5),false);
});

test('correct dashboard slope clears the windscreen, reversed slope collides',()=>{
 const wind=pose('57783',[2,6.5,1],270),dash=pose('85984',[3,6.5,2],270);
 assert.equal(collides(wind,dash),false);
 assert.equal(collides(wind,{...dash,rot:90}),true);
});

test('measured shells still reject a brick piercing the windscreen body',()=>{
 assert.equal(collides(pose('57783',[2,6.5,1],270),pose('3001',[2,7.5,1])),true);
});
