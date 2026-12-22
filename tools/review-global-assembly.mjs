#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mergeCatalogParts } from '../src/core/core.js';
import { loadFreshCorrectionContext } from '../src/core/repair/suggest-corrections.js';
const FORMAT='brickkit-review-global-assembly/1';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const args=process.argv.slice(2), vals=new Map(), bools=new Set();
const allowed=new Set(['model','photos','dir','observations','part-numbers','mode','max-trials','evidence-policy','pretty','help']);
const bool=new Set(['pretty','help']);
const fail=(msg)=>{console.log(JSON.stringify({format:FORMAT,ok:false,errors:[{code:'usage-invalid',msg}]}));process.exit(2)};
for(let i=0;i<args.length;i++) { const t=args[i]; if(!t.startsWith('--')) fail(`未知参数 ${t}`); const q=t.indexOf('='); const n=q<0?t.slice(2):t.slice(2,q); if(!allowed.has(n)||vals.has(n)||bools.has(n)) fail(`参数非法或重复 --${n}`); if(bool.has(n)){if(q>=0)fail(`布尔参数 --${n} 不接受值`);bools.add(n)} else {const v=q<0?args[++i]:t.slice(q+1);if(!v)fail(`--${n} 缺少值`);vals.set(n,v)}}
const pretty=bools.has('pretty'); const emit=(x,c=0)=>{console.log(JSON.stringify(x,null,pretty?2:0));process.exit(c)};
if(bools.has('help')) emit({format:FORMAT,ok:true,usage:'node tools/review-global-assembly.mjs --model M --photos P --dir D [--observations O] [--part-numbers N] [--mode bom|photo] [--max-trials 1..100] [--evidence-policy default|complete] [--pretty]'});
for(const k of ['model','photos','dir']) if(!vals.has(k)) fail(`缺少 --${k}`);
const mode=vals.get('mode')||'photo'; if(!['bom','photo'].includes(mode)) fail('--mode 必须是 bom 或 photo');
const budget=Number(vals.get('max-trials')||64); if(!Number.isInteger(budget)||budget<1||budget>1000) fail('--max-trials 必须是 1..1000 的整数');
const evidencePolicy=vals.get('evidence-policy')||'default'; if(!['default','complete'].includes(evidencePolicy)) fail('--evidence-policy 必须是 default 或 complete');
const isFile=f=>fs.existsSync(f)&&fs.statSync(f).isFile(), isDir=f=>fs.existsSync(f)&&fs.statSync(f).isDirectory();
if(!isFile(vals.get('model'))||!isFile(vals.get('photos'))||!isDir(vals.get('dir'))||(vals.has('observations')&&!isFile(vals.get('observations')))) fail('输入路径无效');
let model,photos,observations,modelSha256; try {const modelBytes=fs.readFileSync(vals.get('model')); modelSha256=createHash('sha256').update(modelBytes).digest('hex'); model=JSON.parse(modelBytes);photos=JSON.parse(fs.readFileSync(vals.get('photos')));if(vals.has('observations'))observations=JSON.parse(fs.readFileSync(vals.get('observations')))} catch {fail('JSON 不可读或无效')}
if(!Array.isArray(model?.parts)||!Array.isArray(photos?.photos)) fail('模型必须含 parts 数组，照片清单必须含 photos 数组');
let partNumbers; if(vals.has('part-numbers')) {try{partNumbers=JSON.parse(vals.get('part-numbers'));}catch{fail('--part-numbers 必须是 JSON 数组')} if(!Array.isArray(partNumbers)||partNumbers.some(x=>typeof x!=='string'||!x.trim())) fail('--part-numbers 必须是非空字符串数组')}
let cat; try {const extFile=path.join(ROOT,'catalog/parts-ldraw.json');cat={parts:mergeCatalogParts(fs.existsSync(extFile)?JSON.parse(fs.readFileSync(extFile)).parts:{},JSON.parse(fs.readFileSync(path.join(ROOT,'catalog/parts.json'))).parts)}}catch{emit({format:FORMAT,ok:false,errors:[{code:'catalog-failed',msg:'目录不可用'}]},1)}
let solver; try {solver=await import('../src/core/repair/solve-global-assembly.js')} catch {emit({format:FORMAT,ok:false,errors:[{code:'module-unavailable',msg:'global assembly solver 待集成'}],warnings:[],truncated:false,decision:'insufficient',bestId:null,hypotheses:[],rows:[],stats:{mode},limitations:['C solver 待集成'],identityAccepted:false,applied:0},1)}
if(typeof solver.solveGlobalAssembly!=='function') emit({format:FORMAT,ok:false,errors:[{code:'module-unavailable',msg:'global assembly solver 未导出 solveGlobalAssembly'}]},1);
const compactParts=(parts)=>parts.map(p=>({partNo:String(p.part??p.partNo),color:Number.isInteger(p.color)?p.color:0,at:Array.isArray(p.at)?p.at.slice(0,3):[0,0,0],rot:Number.isFinite(p.rot)?p.rot:0,up:typeof p.up==='string'?p.up:'+y'}));
const baseline=compactParts(model.parts);
const buildProposed=(result)=>{if(!result?.bestId||!Array.isArray(result.hypotheses))return baseline;const h=result.hypotheses.find(x=>x.id===result.bestId);if(!h||!Array.isArray(h.changes))return baseline;const out=model.parts.map(p=>({...p}));for(const c of h.changes){const p=out.find(x=>x.id===c.partId);if(p&&c.after&&typeof c.after==='object')Object.assign(p,c.after)}return compactParts(out)};
let fresh; const sink={errors:[],warnings:[],seen:new Set(),stats:{repeatedIssues:0,stages:{},skipped:{}},views:[]}; try { fresh=await loadFreshCorrectionContext(model,photos,cat,{dir:path.resolve(vals.get('dir')),modelSha256},sink);
 if(!fresh?.contexts?.length) emit({format:FORMAT,ok:false,errors:sink.errors.length?sink.errors:[{code:'invalid-contexts',msg:'没有已登记视角上下文'}],warnings:sink.warnings,truncated:false,decision:'insufficient',bestId:null,hypotheses:[],rows:[],stats:sink.stats,limitations:['未获得已登记上下文'],identityAccepted:false,applied:0},1); } catch (error) { emit({format:FORMAT,ok:false,errors:[{code:'context-load-failed',msg:'新鲜登记上下文加载失败',detail:String(error?.message||error)}],warnings:sink.warnings,stats:sink.stats,identityAccepted:false,applied:0},1); }
try {const r=solver.solveGlobalAssembly(model,cat,fresh.contexts,{mode,maxTrials:budget,partNumbers,observations,review:fresh.review,evidencePolicy}); const safe={...r,format:r.format||FORMAT,baseline,proposed:buildProposed(r),connectionEdges:Array.isArray(r?.bestId)?[]:(r?.bestId&&r.hypotheses?.find(h=>h.id===r.bestId)?.connectionEdges)||[],identityAccepted:false,applied:0}; emit(safe,Array.isArray(r?.errors)&&r.errors.length?1:0)} catch (error) {emit({format:FORMAT,ok:false,errors:[{code:'solver-failed',msg:'全局装配 solver 执行失败',detail:String(error?.message||error)}],baseline,proposed:baseline,connectionEdges:[],identityAccepted:false,applied:0},1)}
