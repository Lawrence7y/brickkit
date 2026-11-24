import test from 'node:test';
import assert from 'node:assert/strict';
import {loadCatalog} from '../scripts/gen-60239-manual-v3.mjs';
import {measureFineShell} from '../tools/measure-fine-shell.mjs';
const catalog=loadCatalog();
const contains=(boxes,[x,y,z])=>boxes.some(b=>x>=b[0]-1e-7&&x<=b[1]+1e-7&&y>=b[2]-1e-7&&y<=b[3]+1e-7&&z>=b[4]-1e-7&&z<=b[5]+1e-7);

test('official torso vertical neck faces are retained even with zero XZ projection area',()=>{
 const r=measureFineShell('76382',catalog.parts['76382'],{pitch:0.05});
 assert.equal(r.boxesCoverage,1);
 assert.deepEqual(r.evidence.missed,[]);
 // Native 973 neck cylinder at x=6.0004506 LDU, DAT y=-4/-12.
 // These samples were uncovered by the projected-area-only implementation.
 for(const point of [[0.30002253,5.36,0],[0.30002253,6.36,0],[0,6.36,-0.30002253]])assert.equal(contains(r.boxes,point),true,JSON.stringify(point));
});

test('connector filtering cannot quietly accept an incomplete head envelope',()=>{
 assert.throws(()=>measureFineShell('3626b',catalog.parts['3626b'],{pitch:0.05}),e=>e.message.startsWith('Uncovered official material samples: 3626b')&&e.evidence.missed.length>0);
 const full=measureFineShell('3626b',catalog.parts['3626b'],{pitch:0.05,includeConnectors:true});
 assert.equal(full.evidence.includeConnectors,true);
 assert.equal(full.boxesCoverage,1);
 assert.deepEqual(full.evidence.missed,[]);
 assert.equal(Math.max(...full.boxes.map(b=>b[3])),3.5,'full measurement must include the actual stud tip rather than crop it to the nominal 3 plates');
});

test('invalid column pitch fails before cell enumeration',()=>{
 for(const pitch of [0,-0.1,Infinity,NaN])assert.throws(()=>measureFineShell('3626b',catalog.parts['3626b'],{pitch}),/positive finite/);
});
