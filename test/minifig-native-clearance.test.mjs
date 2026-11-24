import test from 'node:test';
import assert from 'node:assert/strict';
import {minifigInCabin,MINIFIG_IDS} from '../scripts/gen-60239-manual-v2.mjs';
import {loadCatalog} from '../scripts/gen-60239-manual-v3.mjs';
import {minifigDatCalibration} from '../src/core/minifig-dat-calibration.js';
import {partConnectors} from '../src/core/core.js';

const fixtureCatalog={parts:{
 roof:{kind:'tile',size:[4,4],h:3,studs:0,boxes:[[-2,-1,0,2,-2,2],[-1,2,2,3,-2,2]]},
 member:{kind:'tile',size:[1,1],h:0.5,studs:0,boxes:[[-0.5,0.5,0,0.5,-0.5,0.5]]},
}};
const fixture=()=>({parts:[{id:'roof',part:'roof',at:[0,10,0]},...MINIFIG_IDS.map((id,i)=>({id,part:'member',at:[1.5,10.5+i*0.25,1.5]}))]});

test('a high central roof cavity is not rejected by the lowest side rail',()=>{
 const r=minifigInCabin(fixture(),fixtureCatalog);
 assert.equal(r.roofUnder,10);
 assert.equal(r.top,11.75);
 assert.equal(r.roofClearance,0.25);
 assert.equal(r.ok,true,JSON.stringify(r));
});

test('local roof test still rejects a member passing into the low side rail',()=>{
 const m=fixture();m.parts.find(p=>p.id==='minifigHat').at[0]=0.5;
 const r=minifigInCabin(m,fixtureCatalog);
 assert.equal(r.ok,false);
 assert.equal(r.code,'minifig-through-roof');
 assert.ok(r.roofClearance<0);
});

test('local roof test still rejects a figure entirely above the roof',()=>{
 const m=fixture();for(const p of m.parts)if(p.id!=='roof')p.at[1]+=5;
 const r=minifigInCabin(m,fixtureCatalog);
 assert.equal(r.ok,false);assert.equal(r.code,'minifig-through-roof');
});

test('local roof test preserves footprint and complete-chain requirements',()=>{
 const outside=fixture();outside.parts.find(p=>p.id==='minifigHat').at[0]=4;
 assert.equal(minifigInCabin(outside,fixtureCatalog).code,'minifig-outside-cabin');
 const missing=fixture();missing.parts=missing.parts.filter(p=>p.id!=='minifigHead');
 assert.equal(minifigInCabin(missing,fixtureCatalog).code,'chain-missing');
});

test('measured empty interface tables remove legacy sockets without mutating the input catalog',()=>{
 const base=loadCatalog({calibrated:false}),before=structuredClone(base.parts['11303']);
 assert.ok(before.minifig.sockets.length>0);
 const cal=minifigDatCalibration(base);
 assert.deepEqual(cal.catalog.parts['11303'].minifig,{});
 assert.deepEqual(base.parts['11303'],before);
 const ports=partConnectors({id:'cap',part:'11303',at:[0,0,0]},cal.catalog.parts['11303']);
 assert.equal(ports.receptors.some(r=>r.kind==='minifig'),false);
 assert.equal(ports.receptors.filter(r=>r.kind==='antistud').length,1,'the separate legacy antistud remains pending native interface review');
 assert.ok(cal.diff.some(d=>d.partId==='11303'&&d.field==='minifig.sockets'&&d.after===null));
});
