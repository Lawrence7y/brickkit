import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {generateModel,loadCatalog,loadConstraints} from '../scripts/gen-60239-manual-v3.mjs';
import {verifyPrefix} from '../tools/60239-manual-v3-acceptance.mjs';
import {makeEngine as oldEngine,buildPlan as oldPlan} from '../scripts/gen-60239-manual-v2.mjs';
const catalog=loadCatalog();
const result=generateModel({throughStep:14,catalog,geometryOnly:true});
const pdfFile=fileURLToPath(new URL('../assets/instructions-lego/60239_book1.pdf',import.meta.url));
const pdfDigest=()=>crypto.createHash('sha256').update(fs.readFileSync(pdfFile)).digest('hex');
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
 const r=generateModel({throughStep:4,catalog,constraints:c,geometryOnly:true});
 assert.equal(r.report.ok,false);
 assert.ok(codes(r.report.prefix).includes('s4-parent-chassis'));
 assert.ok(r.model.meta.knownIssues.some(k=>k.includes('几何范围内存在未通过项')),'failed geometry run must disclose the failure');
 assert.ok(r.model.meta.knownIssues.some(k=>k.includes('prefix: s4-parent-chassis')),'actual failing diagnostic must be preserved, not overridden');
 assert.ok(r.model.meta.knownIssues.every(k=>!/通过几何\/装配门禁/.test(k)),'no unconditional pass wording when the run failed');
 assert.ok(r.model.meta.knownIssues.some(k=>k.includes('来源未核对')),'source-undisclosed note must stay');
});
test('geometryOnly runs the real gates in both environments and never masquerades as verified',()=>{
 assert.equal(result.model.meta.status,'geometry-only');
 assert.equal(result.model.meta.incomplete,true,'geometry scope stays incomplete: the manual source was never checked');
 assert.equal(result.model.meta.verifiedThroughStep,0);
 assert.equal(result.report.scope,'geometry-only');
 assert.equal(result.model.meta.inputs.pdfSha256,null,'geometryOnly must not read the copyrighted PDF');
 assert.equal(result.report.ok,true,'geometry/constraint/BOM gates must genuinely pass in this scope');
 assert.equal(result.report.prefix.ok,true);
 assert.ok(!/完整验证|manual-(prefix|reconstruction)-verified/.test(result.model.meta.name+' '+result.model.meta.status),'must not claim verified status');
 assert.ok(result.model.meta.knownIssues.some(k=>k.includes('来源未核对')),'knownIssues must disclose the unchecked source');
});
test('formal path verifies the real PDF digest when present and refuses when absent',()=>{
 if(fs.existsSync(pdfFile)){
  const formal=generateModel({throughStep:14,catalog});
  assert.equal(formal.model.meta.inputs.pdfSha256,pdfDigest(),'must equal an independently computed digest of the actual PDF file');
  assert.equal(formal.report.ok,true);
  assert.equal(formal.model.meta.status,'manual-prefix-verified','formal semantics with the PDF present are unchanged');
  assert.equal(formal.report.scope,'manual-prefix');
  assert.deepEqual(formal.model.parts,result.model.parts,'geometryOnly must yield identical geometry to the formal path');
 }else{
  assert.throws(()=>generateModel({throughStep:14,catalog}),error=>/60239_book1\.pdf/.test(error.message)&&/geometryOnly/.test(error.message),'missing source must be an explicit refusal');
 }
});
test('CLI formal entry refuses and writes nothing without the PDF, and emits real-digest output with it',()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'60239-cli-'));
 const outFile=path.join(tmp,'model.brick.json');
 const script=fileURLToPath(new URL('../scripts/gen-60239-manual-v3.mjs',import.meta.url));
 try{
  const r=spawnSync(process.execPath,[script,'--out',outFile,'--through-step','14'],{cwd:tmp,encoding:'utf8'});
  if(fs.existsSync(pdfFile)){
   assert.equal(r.status,0,'CLI with the PDF present must succeed: '+r.stderr);
   const m=JSON.parse(fs.readFileSync(outFile,'utf8'));
   assert.equal(m.meta.inputs.pdfSha256,pdfDigest());
   assert.equal(m.meta.status,'manual-prefix-verified');
  }else{
   assert.notEqual(r.status,0,'CLI must refuse without the copyright PDF');
   assert.equal(fs.existsSync(outFile),false,'no verified output may be written');
   assert.match((r.stderr??'')+(r.stdout??''),/60239_book1\.pdf/);
  }
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});
test('v3 full reconstruction places all 91 parts including seated minifig in cabin with 0 errors and 0 warnings',()=>{
 const full=generateModel({throughStep:51,catalog,geometryOnly:true});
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
