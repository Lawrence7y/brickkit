import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {loadCatalog,generateModel} from '../scripts/gen-60239-manual-v3.mjs';
import {bboxFromText,refCandidates} from '../src/ldraw/ldraw.js';
import {partConnectors,connectorPairMatches} from '../src/core/core.js';
import {buildRearBody} from '../scripts/60239-v3-rear-body.mjs';
import {partSeparationDirection,underExplodeOffsets} from '../src/viewer/assembly-offsets.js';
import * as THREE from 'three';
import {baseMatrix,composePartMatrix} from '../src/viewer/geom.js';
const c=loadCatalog();
const resolve=n=>{for(const ref of refCandidates(n))for(const root of ['catalog/ldraw','catalog/ldraw-full']){const file=path.join(root,ref);if(fs.existsSync(file))return fs.readFileSync(file,'utf8');}throw Error(n);};
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-6,a+' vs '+b);
for(const id of ['60477','2420'])test(id+' native body bounds match the declared footprint',()=>{
 const d=c.parts[id],b=bboxFromText(resolve(id+'.dat'),resolve);close(b.min[0]/20+d.ldrawOrigin[0]+d.size[0]/2,0);close(b.max[0]/20+d.ldrawOrigin[0]+d.size[0]/2,d.size[0]);close(-b.max[2]/20+d.ldrawOrigin[2]+d.size[1]/2,0);close(-b.min[2]/20+d.ldrawOrigin[2]+d.size[1]/2,d.size[1]);
});
test('2420 official stud primitives coincide with all three registered ports',()=>{
 const d=c.parts['2420'],text=resolve('2420.dat');const native=text.split(/\r?\n/).map(l=>l.trim().split(/\s+/)).filter(a=>a[0]==='1'&&a[14]==='stud.dat').map(a=>[Number(a[2])/20+d.ldrawOrigin[0]+1,d.ldrawOrigin[1]-Number(a[3])/8,-Number(a[4])/20+d.ldrawOrigin[2]+1]);
 const actual=partConnectors({id:'p',part:'2420',at:[0,0,0],rot:0,up:'+y'},d).studs.map(s=>s.pos);assert.equal(native.length,3);assert.equal(actual.length,3);for(const q of native)assert.ok(actual.some(p=>p.every((v,i)=>Math.abs(v-q[i])<1e-7)));
});
test('underslung plates explode below their parent and carry their snap descendants',()=>{
 const model={parts:[{id:'a',part:'3001',at:[0,0,0],up:'+y'},{id:'b',part:'3020',at:[0,-1,0],snap:{on:'a',stud:0,receptor:0,under:true}},{id:'d',part:'3020',at:[0,-2,0],snap:{on:'b',stud:0,receptor:0}}]};
 const saved=JSON.stringify(model),base=new Map([['a',[0,1,0]],['b',[0,2,0]],['d',[0,3,0]]]),offset=underExplodeOffsets(model,c,base,1);
 assert.deepEqual(partSeparationDirection(model.parts[1],c,new Map(model.parts.map(p=>[p.id,p]))),[0,-1,0]);assert.ok(offset.get('b')[1]<offset.get('a')[1]);close(offset.get('d')[1]-offset.get('b')[1],1);assert.equal(JSON.stringify(model),saved);
});
test('underslung direction follows a turned parent instead of global Y',()=>{
 const parts=[{id:'a',part:'3001',at:[0,0,0],up:'+x'},{id:'b',part:'3020',at:[0,0,0],snap:{on:'a',stud:0,receptor:0,under:true}}];assert.deepEqual(partSeparationDirection(parts[1],c,new Map(parts.map(p=>[p.id,p]))),[-1,0,0]);
});
test('step39 hood locks six distinct sockets across all three support heights',()=>{
 const {report}=generateModel({throughStep:40,geometryOnly:true});assert.equal(report.buildError,null);assert.equal(report.failed,0);assert.deepEqual(report.validation.errors,[]);const r=report.late.supports.find(r=>r.id==='hood');assert.equal(r.actualDistinctReceptors,6);assert.equal(r.supports.length,3);assert.ok(r.supports.every(s=>s.pairs.length===2));
});

test('underslung arrival animation starts below and ends at the unchanged assembled pose',()=>{
 const parent={id:'a',part:'3001',at:[0,0,0],up:'+y',rot:0},p={id:'b',part:'3024',at:[0,-1,0],up:'+y',rot:0,snap:{on:'a',stud:0,receptor:0,under:true}};
 const base=baseMatrix(p,c.parts[p.part]),byId=new Map([[parent.id,parent],[p.id,p]]),before=JSON.stringify(p);
 const o={base,mechs:[],off:new THREE.Vector3(),offTarget:new THREE.Vector3(),stageOff:new THREE.Vector3(),staged:false,drop:0,dropH:2.6,dropDir:new THREE.Vector3(...partSeparationDirection(p,c,byId))};
 const start=composePartMatrix(o,new THREE.Matrix4());close(start.elements[13]-base.elements[13],-2.6);
 o.drop=1;assert.deepEqual(composePartMatrix(o,new THREE.Matrix4()).elements,base.elements);assert.equal(JSON.stringify(p),before);
});

test('step26 leaves one white carrier stud exposed as shown in the official manual',()=>{
 const m=buildRearBody(c);for(const suffix of ['1','2']){const base=m.parts.find(p=>p.id==='wingBase'+suffix),slope=m.parts.find(p=>p.id==='rearSlope'+suffix);const studs=partConnectors(base,c.parts[base.part]).studs,receptors=partConnectors(slope,c.parts[slope.part]).receptors;assert.equal(studs.length,2);assert.equal(studs.filter(s=>receptors.some(r=>connectorPairMatches(s,r))).length,1);}
});
