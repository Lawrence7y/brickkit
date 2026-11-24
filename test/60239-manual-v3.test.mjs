import test from 'node:test';
import assert from 'node:assert/strict';
import {generateModel,loadCatalog,loadConstraints} from '../scripts/gen-60239-manual-v3.mjs';
import {verifyPrefix} from '../tools/60239-manual-v3-acceptance.mjs';
import {makeEngine as oldEngine,buildPlan as oldPlan} from '../scripts/gen-60239-manual-v2.mjs';
const catalog=loadCatalog();
const result=generateModel({throughStep:14,catalog});
const clone=()=>structuredClone(result.model);
const codes=r=>r.findings.map(f=>f.code);
test('v3 prefix has all 25 official parts and passes physical and independent semantic gates',()=>{
 assert.equal(result.model.parts.length,25);
 assert.equal(result.report.failed,0);
 assert.equal(result.report.ok,true);
 assert.deepEqual(result.report.validation.errors,[]);
 assert.deepEqual(result.report.validation.warnings,[]);
 assert.equal(result.report.prefix.ok,true);
 assert.equal(result.model.meta.incomplete,true,'prefix must never claim the whole car is complete');
});
test('independent gate rejects the old model even while its structural validation is green',()=>{
 const rawCat=loadCatalog({calibrated:false});
 const E=oldEngine({catalog:rawCat,constraints:loadConstraints(),throughStep:14});oldPlan(E);
 const r=verifyPrefix(E.b.model(),rawCat);
 assert.equal(r.validation.ok,true);
 for(const c of ['prefix-inventory','s3-underside','s3-opposite-ends','s4-parent-chassis','s8-axle-level','s14-upright'])assert.ok(codes(r).includes(c),c);
});
test('missing fourth arch is a failure rather than a successful smaller model',()=>{
 const m=clone();m.parts=m.parts.filter(p=>p.id!=='arch4');
 const r=verifyPrefix(m,catalog);
 assert.ok(codes(r).includes('prefix-inventory'));assert.ok(codes(r).includes('s14-four-arches'));
});
test('forged under snap metadata does not hide actual top-side geometry',()=>{
 const m=clone();const p=m.parts.find(p=>p.id==='redDeck');p.at[1]=2.5;
 assert.equal(p.snap.under,true);
 assert.ok(codes(verifyPrefix(m,catalog)).includes('s3-geometric-interface'));
});
test('horizontal wheel arch is rejected even with the correct id, count and receipt',()=>{
 const m=clone();m.parts.find(p=>p.id==='arch1').up='-x';
 assert.ok(codes(verifyPrefix(m,catalog)).includes('s14-upright'));
});
test('unequal axle heights are rejected independently of the placement trace',()=>{
 const m=clone();m.parts.find(p=>p.id==='axleRear').at[1]+=2;
 assert.ok(codes(verifyPrefix(m,catalog)).includes('s8-axle-level'));
});
test('poisoning the executable contract cannot make the independent gate green',()=>{
 const c=loadConstraints();c.steps.find(s=>s.step===4).executablePlacements[0].contract.parent='redDeck';
 const r=generateModel({throughStep:4,catalog,constraints:c});
 assert.equal(r.report.ok,false);
 assert.ok(codes(r.report.prefix).includes('s4-parent-chassis'));
});
test('v3 full reconstruction places all 91 parts including seated minifig in cabin with 0 errors and 0 warnings',()=>{
 const full=generateModel({throughStep:51,catalog});
 assert.equal(full.model.parts.length,91);
 assert.equal(full.report.failed,0);
 assert.equal(full.report.failedRequests,0);
 assert.equal(full.report.ok,true);
 assert.equal(full.report.bom.pass,true);
 assert.deepEqual(full.report.validation.errors,[]);
 assert.deepEqual(full.report.validation.warnings,[]);
 assert.equal(full.report.accessoryResults.minifig.ok,true);
 assert.equal(full.report.accessoryResults.cones.ok,true);
 const hips=full.model.parts.find(p=>p.id==='minifig');
 assert.equal(hips.pose,'seated-v1');
 assert.equal(hips.rot,270);
});
