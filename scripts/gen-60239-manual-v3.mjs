#!/usr/bin/env node
// v3: explicit manual contracts override the v2 plan's incorrect early assumptions.
// Does not read any old model, output, or placement table. Legacy source is reused
// only as a step request schedule; every corrected placement is in the v3 evidence.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {makeEngine as baseEngine,buildPlan,reconcileAgainstBom} from './gen-60239-manual-v2.mjs';
import {validate,mergeCatalogParts} from '../src/core/core.js';
import {applyMinifigCavityCalibration} from '../src/core/minifig-native-interfaces.js';
import {verifyPrefix} from '../tools/60239-manual-v3-acceptance.mjs';
import {buildCarAfterPrefix} from './60239-v3-car-assembly.mjs';
import {placeMinifig,placeCones} from './60239-v3-accessories.mjs';
export {buildPlan};
const ROOT=fileURLToPath(new URL('../',import.meta.url));
const json=f=>JSON.parse(fs.readFileSync(path.resolve(ROOT,f),'utf8'));
const hash=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const pdfPath=path.join(ROOT,'assets/instructions-lego/60239_book1.pdf'); // 版权 PDF 不入库：正式验证路径必须核对真实来源，缺失即拒绝
export function loadCatalog({calibrated=true}={}){
 const c=json('catalog/parts.json'),e=json('catalog/parts-ldraw.json'),colors=json('catalog/colors.json');
 const raw={parts:mergeCatalogParts(e.parts,c.parts),colors:colors.colors??colors};
 return calibrated?applyMinifigCavityCalibration(raw).catalog:raw;
}
export function loadConstraints(){return json('examples/60239.manual-constraints.v3.json');}
export function makeEngine({catalog=loadCatalog(),constraints=loadConstraints(),throughStep=14,...options}={}){
 const useCavity=options.minifigCavityCalibration!==false&&options.minifigDatCalibration!==true;
 const cat=useCavity&&!catalog?._minifigCavityCalibrated?applyMinifigCavityCalibration(catalog).catalog:catalog;
 const E=baseEngine({catalog:cat,constraints,throughStep,...options,minifigDatCalibration:useCavity?false:options.minifigDatCalibration});
 const original=E.place;
 const instructions=new Map(constraints.steps.flatMap(s=>(s.executablePlacements??[]).map(p=>[p.id,{...p,step:s.step}])));
 E.place=(part,color,step,contracts,meta={})=>{
  const instruction=instructions.get(meta.id);
  if(step<=14&&!instruction)throw new Error('Missing reviewed manual contract: '+meta.id);
  if(instruction){
   if(instruction.part!==part||instruction.color!==color||instruction.step!==step)throw new Error('Manual contract identity mismatch: '+meta.id);
   contracts=[instruction.contract];
   meta={...meta,level:instruction.level,source:instruction.source};
  }
  return original(part,color,step,contracts,meta);
 };
 return E;
}
export function generateModel({throughStep=14,catalog=loadCatalog(),constraints=loadConstraints(),includeAccessories=throughStep>45,geometryOnly=false}={}){
 if(!geometryOnly&&!fs.existsSync(pdfPath))throw new Error('正式验证路径缺少版权说明书 assets/instructions-lego/60239_book1.pdf：来源缺失时必须拒绝产出已验证文件；仅做仓库内结构化约束的几何/装配验证请显式传 geometryOnly:true');
 const E=makeEngine({catalog,constraints,throughStep:Math.min(14,throughStep)});
 const plan=buildPlan(E);
 let late=null,buildError=null;
 if(throughStep>14)try{late=buildCarAfterPrefix(E,throughStep);}catch(error){buildError={message:error.message,code:error.placementResult?.code??'assembly-unresolved'};}
 const accessoryResults={};
 if(includeAccessories&&!buildError){accessoryResults.minifig=placeMinifig(E);accessoryResults.cones=placeCones(E);}
 const model=E.b.model();
 if(E.groundSupports?.length)model.groundSupports=E.groundSupports;
 if(E.restSupports?.length)model.restSupports=E.restSupports;
 const accessGroup=['roofRail1','dash','windshield','roofTile1','roofTile2'];
 const accessParts=['cornerTileNear','cornerTileFar'];
 if(throughStep>=41&&[...accessGroup,...accessParts].every(id=>model.parts.some(p=>p.id===id))){
  model.assemblyAccess=[{step:41,note:'补充拆装工序：整体提起已扣合的前框组件，装入两块L板，再将组件复位。原书步骤号与最终位姿不变。',lift:{parts:accessGroup,distance:12},insertions:accessParts.map(part=>({part,path:[[-16,3,0],[0,3,0],[0,0,0]]}))}];
  model.steps=model.steps.map(s=>s.n===41?{...s,title:'第41步：提起前框，装L板后复位'}:s);
 }
 const roofGroup=['roof','lightbar'];
 if(throughStep>=49&&[...roofGroup,'minifigHat'].every(id=>model.parts.some(p=>p.id===id))){
  model.assemblyAccess=[...(model.assemblyAccess??[]),{step:49,note:'参考原书 p33 抬顶方式的补充工序：整体提起车顶与警灯，从车体外侧送入警帽，再将车顶复位。此计划证明警帽路径，不代表整个人仔组件的路径。',lift:{parts:roofGroup,distance:24},insertions:[{part:'minifigHat',path:[[-16,16,0],[0,16,0],[0,0,0]]}]}];
 }
 const validation=validate(model,E.catalog,{seamAudit:true,motionAudit:true,assemblyAudit:true,wheelGroundAudit:true});
 const failed=E.trace.filter(t=>t.status==='failed');
 const unresolvedAccessories=Object.entries(accessoryResults).filter(([,r])=>r?.ok!==true).map(([name,r])=>({name,code:r.code,error:r.error}));
 const failedRequests=failed.length+unresolvedAccessories.length+(buildError&&!failed.length?1:0);
 const bom=includeAccessories?reconcileAgainstBom(model,json('examples/60239.bom.json')):null;
 const prefix=throughStep<=14?verifyPrefix(model,E.catalog,{throughStep}):null;
 const prefixScope=throughStep<=14;
 const ok=failedRequests===0&&validation.ok&&validation.errors.length===0&&validation.warnings.length===0&&(prefixScope?prefix?.ok===true:bom?.pass===true);
 model.meta={...model.meta,name:'60239 官方说明书 v3 — '+(geometryOnly?'仅几何验证（'+(prefixScope?'前'+throughStep+'步':'整车')+'，未核对说明书来源）':(prefixScope?'前'+throughStep+'步':(ok?'整车 91 件完整验证':'整车诊断未完成'))),front:'-x',generator:'scripts/gen-60239-manual-v3.mjs',minifigCavityCalibration:true,status:geometryOnly?'geometry-only':(ok?(prefixScope?'manual-prefix-verified':'manual-reconstruction-verified'):'manual-reconstruction-incomplete'),incomplete:geometryOnly?true:(!ok||prefixScope),verifiedThroughStep:geometryOnly?0:(ok?throughStep:0),requestedThroughStep:throughStep,buildTrace:E.trace,inputs:{constraintsSha256:hash(path.join(ROOT,'examples/60239.manual-constraints.v3.json')),pdfSha256:geometryOnly?null:hash(pdfPath),catalogSha256:hash(path.join(ROOT,'catalog/parts.json')),extendedCatalogSha256:hash(path.join(ROOT,'catalog/parts-ldraw.json')),cavityBoxesSha256:hash(path.join(ROOT,'src/core/minifig-cavity-boxes.json')),collisionCoversSha256:hash(path.join(ROOT,'src/core/minifig-collision-covers.json')),poseSourceSha256:hash(path.join(ROOT,'src/core/part-pose.js')),calibratedCatalogSha256:crypto.createHash('sha256').update(JSON.stringify({parts:E.catalog.parts,colors:E.catalog.colors})).digest('hex'),coreSha256:hash(path.join(ROOT,'src/core/core.js')),generatorSha256:hash(fileURLToPath(import.meta.url))},unresolved:[...failed.map(t=>({step:t.step,part:t.part,label:t.label,attempts:t.attempts})),...unresolvedAccessories],knownIssues:geometryOnly?['geometryOnly 范围：仅依据仓库内结构化约束做几何/装配验证'+(prefixScope?'（前'+throughStep+'步前缀）':'（整车）')+'，说明书 PDF 来源未核对，verifiedThroughStep 保持 0，不构成完整实物验收。',...(ok?[]:['几何范围内存在未通过项。',...(prefix&&!prefix.ok?prefix.findings.map(f=>'prefix: '+f.code):[]),...unresolvedAccessories.map(r=>r.name+': '+r.code),...validation.warnings.map(w=>w.code+': '+(w.parts??[]).join(','))])]:(prefixScope?['本模型只含已复核前缀，整车未验收。']:(ok?[]:['第15至45步使用独立子组件装配计划；整车仍需通过装配顺序、完整清单与视觉门禁。',...unresolvedAccessories.map(r=>r.name+': '+r.code),...validation.warnings.map(w=>w.code+': '+(w.parts??[]).join(','))]))};
 const report={ok,late,buildError,scope:geometryOnly?'geometry-only':(prefixScope?'manual-prefix':'full-diagnostic'),throughStep,parts:model.parts.length,failed:failed.length,failedRequests,unresolvedAccessories,failures:failed,validation,prefix,bom,accessoryResults,plan};
 return {model,report,E};
}
function parseArgs(argv){const out={throughStep:14};for(let i=0;i<argv.length;i++){const a=argv[i];if(a==='--out')out.out=argv[++i];else if(a==='--report-out')out.reportOut=argv[++i];else if(a==='--through-step')out.throughStep=Number(argv[++i]);else throw new Error('Unknown argument '+a);}if(!Number.isInteger(out.throughStep)||out.throughStep<1||out.throughStep>51)throw new Error('through-step must be 1..51');if(!out.out)throw new Error('--out is required');return out;}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=parseArgs(process.argv.slice(2));const {model,report}=generateModel(args);
 fs.mkdirSync(path.dirname(path.resolve(args.out)),{recursive:true});fs.writeFileSync(args.out,JSON.stringify(model,null,2)+'\n');
 if(args.reportOut){fs.mkdirSync(path.dirname(path.resolve(args.reportOut)),{recursive:true});fs.writeFileSync(args.reportOut,JSON.stringify(report,null,2)+'\n');}
 console.log(JSON.stringify({ok:report.ok,scope:report.scope,throughStep:report.throughStep,parts:report.parts,failed:report.failed,failedRequests:report.failedRequests,errors:report.validation.errors.length,warnings:report.validation.warnings.length,prefixPassed:report.prefix?.ok??null}));process.exitCode=report.ok?0:1;
}
