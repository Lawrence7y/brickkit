import test from 'node:test';
import assert from 'node:assert/strict';
import {generateModel} from '../scripts/gen-60239-manual-v3.mjs';
import {validate} from '../src/core/core.js';
const fixture=generateModel({throughStep:51,geometryOnly:true});
const audits={seamAudit:true,motionAudit:true,assemblyAudit:true,wheelGroundAudit:true};
test('complete 91-piece build passes with collision coverage and a real articulated torso',()=>{
 const {model,report}=fixture;
 assert.equal(model.parts.length,91);assert.equal(report.bom.pass,true);
 assert.equal(report.failedRequests,0);assert.equal(report.ok,true,JSON.stringify({errors:report.validation.errors,warnings:report.validation.warnings}));
 assert.deepEqual(report.validation.errors,[]);assert.deepEqual(report.validation.warnings,[]);
 assert.equal(model.parts.find(p=>p.id==='minifigTorso').pose,'arms-forward-v1');
 const verified=report.validation.info.filter(i=>i.code==='assembly-access-verified');
 assert.deepEqual(verified.map(i=>i.step),[41,49]);
 assert.deepEqual(verified.find(i=>i.step===49).lift.parts,['roof','lightbar']);
 assert.ok(model.meta.inputs.collisionCoversSha256);assert.ok(model.meta.inputs.calibratedCatalogSha256);
});
test('a forged hat entry path fails and retains the original insertion warning',()=>{
 const model=structuredClone(JSON.parse(JSON.stringify(fixture.model)));
 model.assemblyAccess.find(p=>p.step===49).insertions[0].path=[[0,0,0],[0,0,0]];
 const r=validate(model,fixture.E.catalog,audits);
 assert.ok(r.errors.some(e=>e.code==='assembly-access-invalid'&&e.step===49));
 assert.ok(r.warnings.some(e=>e.code==='insertion-blocked'&&e.parts.includes('minifigHat')));
 assert.equal(r.info.some(e=>e.code==='assembly-access-verified'&&e.step===49),false);
});
test('a missing native cap socket never receives the axial clutch exemption',()=>{
 const cat=structuredClone(fixture.E.catalog);
 cat.parts['11303'].minifig.sockets=[];
 const r=validate(fixture.model,cat,audits);
 assert.ok(r.errors.some(e=>e.code==='assembly-access-collision'&&e.step===49&&e.parts.includes('minifigHead')));
 assert.equal(r.info.some(e=>e.code==='assembly-access-verified'&&e.step===49),false);
});
