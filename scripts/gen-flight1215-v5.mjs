import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createBuilder} from '../src/core/builder.js';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {validate,partConnectors,bom} from '../src/core/core.js';
import {createBase,basePack} from './flight1215-v5-base.mjs';
import {planAssembly} from './flight1215-v5-plan.mjs';
const dir=fileURLToPath(new URL('../out/flight1215-v5/',import.meta.url)),prev=dir+'../flight1215-v4/';
const read=f=>JSON.parse(fs.readFileSync(prev+f,'utf8'));
const save=(f,v)=>fs.writeFileSync(dir+f,JSON.stringify(v,null,2)+'\n');
fs.mkdirSync(dir,{recursive:true});
for(const f of ['parts-pack','masks'])fs.cpSync(prev+f,dir+f,{recursive:true});
const pack=read('parts-pack/parts.json');Object.assign(pack.parts,basePack.parts);save('parts-pack/parts.json',pack);
for(const [file,data] of Object.entries(basePack.files))fs.writeFileSync(dir+'parts-pack/parts/'+file,data);
const cat=loadRepoCatalog();Object.assign(cat.parts,pack.parts);
const m=read('flight.brick.json'),base=createBase(cat),photos=read('flight.photos.json');
for(const p of photos.photos)if(p.foregroundMask)p.foregroundMask.file=dir+'masks/'+p.id+'.png';
save('flight.photos.json',photos);
const obs=read('flight.observations.json');
for(const row of obs.inventory){
 if(row.part.includes('63868'))Object.assign(row,{part:['bk1215clip'],feature:'四只单格水平夹，按 61252 拟合'});
 if(row.part.includes('48336'))row.part=['bk1215bar'];
 if(row.part.includes('99781'))Object.assign(row,{count:[4,5],feature:'机顶和白条端的短折角',evidence:[...row.evidence,'MVIMG_20261215_194522']});
 if(row.part.includes('3068b'))Object.assign(row,{part:['3068b'],count:[6,6]});
}
obs.inventory.push({feature:'左右侧灯上方深色小斜坡',part:['85984'],color:[0],count:[2,2],evidence:['MVIMG_20261215_185653','MVIMG_20261215_185707']});
obs.note='194522 两夹和外折角同层，194516 两排共用顶板。短折角和夹口款式按运动净空推断。185653、185707 的侧坡厚边贴着长板。';save('flight.observations.json',obs);
m.meta={...m.meta,name:'红黄双翼飞行器 · V5',flightDemo:true,description:'先拼左右机芯，再把横梁、支柱、机翼、四灯和灯冠分组装回。浅色为已装零件，彩色为本步新增。'};
const builder=createBuilder({catalog:cat,meta:m.meta});
for(const p of [...base.parts,...m.parts.filter(p=>!base.parts.some(b=>b.id===p.id))])Object.assign(builder.add(p.part,p.color,p),p);
for(const s of ['left','right']){
 const p=builder.model().parts.find(p=>p.id===s+'-cap'),right=s==='right';
 const top=partConnectors(p,cat.parts[p.part]).studs.sort((a,b)=>b.pos[1]-a.pos[1]||a.pos[2]-b.pos[2])[0];
 builder.add('85984',0,{id:s+'-cheese',on:p.id,stud:top.index,receptor:right?0:1,rot:right?270:90,up:p.up,status:'inferred',evidence:obs.inventory.at(-1).evidence});
}
m.parts=builder.model().parts;
m.mechanisms[0]=base.mechanisms[0];
const detach=m.mechanisms.find(j=>j.id==='detach-crown');
const turn={id:'turn-crown',type:'hinge',label:'灯冠转向',range:[0,180],default:0,parts:[...detach.parts],axis:[0,1,0],pivot:m.subassemblies[0].pivot,durationSeconds:1.8,evidence:detach.evidence,note:'以半销和圆孔作为单轴转动的数字演示，实际阻力待核。'};
detach.parent=turn.id;detach.durationSeconds=1.05;
m.mechanisms.splice(-1,0,turn);
for(const j of m.mechanisms)if(j.id.includes('-arm'))j.durationSeconds=.85;
planAssembly(m,cat);
const report=validate(m,cat,{strictAssembly:true,submodel:true,seamAudit:true,motionAudit:true,assemblyAudit:true,photos});
save('build-audit.json',report);save('draft.json',m);console.log(report.stats,report.errors.length,report.warnings.length);
for(const x of [...report.errors,...report.warnings].slice(0,12))console.log(x.code,x.msg.slice(0,170));
if(!report.ok)process.exitCode=1;
else {
 save('flight.brick.json',m);
 const rows=bom(m,cat).map(r=>[r.part,r.def.zh||r.def.name,r.color,r.col.zh,r.qty]);
 fs.writeFileSync(dir+'parts.csv','\ufeff'+[['零件号','名称','色号','颜色','数量'],...rows].map(row=>row.map(v=>JSON.stringify(v)).join(',')).join('\r\n'));
}
