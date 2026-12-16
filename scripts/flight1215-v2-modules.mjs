// Measure real clutch connectivity again after removing all cross-module connections.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {partsConnected,validate,partBoxes} from '../src/core/core.js';
import {execFileSync} from 'node:child_process';
const root=fileURLToPath(new URL('../out/flight1215-v2/',import.meta.url));
const catalog=loadRepoCatalog(),model=JSON.parse(fs.readFileSync(root+'flight.brick.json'));
const audit=[];
fs.mkdirSync(root+'modules',{recursive:true});
const checks=[...model.modules,{id:'joined-core',label:'左右机芯直接扣合'}];
for(const m of checks){
  const parts=structuredClone(model.parts.filter(p=>m.id==='joined-core'?['left','right'].includes(p.module):p.module===m.id));
  const ids=new Set(parts.map(p=>p.id));
  const ground=Math.min(...parts.flatMap(p=>partBoxes(p,catalog.parts[p.part]).map(b=>b.y0)));
  const sub={format:model.format,version:model.version,meta:{name:m.label,front:'+z',submodel:true},parts,steps:[{n:1,title:m.label}]};
  for(const p of parts){
    delete p.module;delete p.mount;delete p.rootAt;
    if(!ids.has(p.snap?.on))delete p.snap;
    p.at[1]-=ground;p.step=1;
  }
  for(const p of parts){
    const mates=parts.filter(q=>q!==p&&partsConnected(p,catalog.parts[p.part],q,catalog.parts[q.part]));
    if(mates.length&&!p.at.every(Number.isInteger))p.mount=mates[0].id;
  }
  if(m.id==='crown'){
    sub.subassemblies=structuredClone(model.subassemblies);
    sub.subassemblies[0].pivot[1]-=ground;
  }
  const result=validate(sub,catalog,{submodel:true,strictAssembly:true,seamAudit:true,motionAudit:true});
  audit.push({id:m.id,label:m.label,parts:parts.length,ok:result.ok,clutch:result.stats.clutchConnectedComponents,rigid:result.stats.rigidConnectedComponents,errors:result.errors,warnings:result.warnings});
  fs.writeFileSync(root+'modules/'+m.id+'.brick.json',JSON.stringify(sub,null,2));
}
fs.writeFileSync(root+'modules/audit.json',JSON.stringify(audit,null,2));
console.table(audit.map(a=>[a.label,a.parts,a.clutch,a.rigid,a.errors.length,a.warnings.length]));
for(const a of audit)if(!a.ok||a.warnings.length)console.log(a.id,a.errors,a.warnings);
if(audit.some(a=>!a.ok||a.clutch!==1||a.warnings.length))process.exitCode=1;
if(process.argv.includes('--render')){
  for(const [id,name,az,el] of [['stand','base',90,14],['stand','under',90,-62],['left','left',198,4],['right','right',162,4],['right','inside',225,-8],['crown','pin',148,-26]]){
    execFileSync(process.execPath,['--import','./scripts/flight1215-v2-ldraw.mjs','cli/brickkit.mjs','render',root+`modules/${id}.brick.json`,'-o',root+`modules/${name}.png`,'--az',String(az),'--el',String(el),'--w','920','--h','880'],{stdio:'inherit'});
  }
}
