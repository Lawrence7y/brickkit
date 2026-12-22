import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreGlobalAssembly } from '../tools/score-global-assembly.mjs';
const p=(partNo='3001',at=[0,0,0],rot=0,up='+y',color=4)=>({partNo,color,at,rot,up});
test('global assembly score uses one-to-one multisets and empty-set convention',()=>{
 const r=scoreGlobalAssembly({truth:[],baseline:[],proposed:[]});
 assert.equal(r.partF1,1); assert.equal(r.positionAccuracy,1); assert.equal(r.orientationAccuracy,1); assert.equal(r.connectionF1,1);
});
test('reports missing and extra duplicate parts',()=>{
 const r=scoreGlobalAssembly({truth:[p('3001')],baseline:[],proposed:[p('3001'),p('3001')]});
 assert.equal(r.partF1,0.6667); assert.deepEqual(r.missing,[]); assert.deepEqual(r.extra,['["3001",4]']);
});
test('separately scores position, orientation and connections',()=>{
 const truth=[p('3001',[0,0,0],0),p('3002',[1,0,0],90,'+z')]; truth.connections=[['a','b']];
 const proposed=[p('3001',[1,0,0],90),p('3002',[1,0,0],90,'+z')]; proposed.connections=[['a','c']];
 const r=scoreGlobalAssembly({truth,baseline:truth,proposed}); assert.equal(r.positionAccuracy,.5); assert.equal(r.orientationAccuracy,.5); assert.equal(r.connectionF1,0);
});
test('rejects non-finite and malformed orientation input',()=>{assert.throws(()=>scoreGlobalAssembly({truth:[p('3001',[NaN,0,0])],baseline:[],proposed:[]}));assert.throws(()=>scoreGlobalAssembly({truth:[p('3001',[0,0,0],13)],baseline:[],proposed:[]}));});
