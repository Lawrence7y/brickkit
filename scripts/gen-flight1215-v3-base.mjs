// MVIMG_194516 / 194522 / 185732. Kinematic study of the detachable base only.
import {createBuilder} from '../src/core/builder.js';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {partConnectors,validate,PLATE} from '../src/core/core.js';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
const dir=fileURLToPath(new URL('../out/flight1215-v3/',import.meta.url));
const catalog=loadRepoCatalog();
export function createBase(){
const b=createBuilder({catalog,meta:{name:'飞行器底座 · 双轴合拢验证',front:'+z',initialView:'display',description:'仅验证底座的扣位与运动。原件型号、闭合终态待实物核对。'}});
const modules=[{id:'frame',label:'固定框架',explode:[0,0,0]},{id:'front',label:'黄条端',explode:[0,-3,4]},{id:'back',label:'白条端',explode:[0,-3,-4]}];
const evidence=[185732,185818,185835,194516,194522].map(t=>'MVIMG_20261215_'+t);
const parts=[],groups=[],groupAxes=[];
const connectors=p=>partConnectors(p,catalog.parts[p.part]);
const steps=['黄条端 · 外排台阶','装红黄夹与端面','扣入灰轴，拼立板','白条端 · 内排台阶','装蓝绿夹与端面','扣入黄轴，拼立板','合并左右两道桥'];
function add(id,part,color,module,step,opts){
  const precision=['48336','63868'].includes(part)?{connectorFrame:'ldraw'}:{};
  const p=b.add(part,color,{id,step,module,status:'inferred',evidence,...precision,...opts});
  parts.push(p);return p;
}
function cells(p,dir,male){
  const [x,y]=dir.endsWith('y')?[0,2]:[0,1];
  return connectors(p)[male?'studs':'receptors'].filter(c=>c.dir===dir&&['top','side','antistud'].includes(c.kind)&&c.i!==-1)
    .sort((a,b)=>a.pos[y]-b.pos[y]||a.pos[x]-b.pos[x]);
}
function lock(id,part,color,module,step,parent,i,j,dir,rot=0,under=false,up=dir){
  const s=cells(parent,dir,!under)[i];
  const r=cells({part,at:[0,0,0],rot,up},dir,under)[j];
  if(!s||!r)throw Error(`接口缺失 ${id}`);
  const p=add(id,part,color,module,step,{on:parent.id,stud:s.index,receptor:r.index,up,rot,under});
  if(!under&&parent.up===up&&up.endsWith('z')){
    p.snot=(parent.snot||0)+catalog.parts[parent.part].h;
    p.at[2]=Number((p.at[2]-(up==='+z'?1:-1)*p.snot*PLATE).toFixed(6));
  }
  return p;
}
const tiles=[-3,1].map((x,i)=>add('bridge'+i,'3068b',i?15:19,'frame',7,{at:[x,7,-1],up:'-y'}));
for(const front of [true,false]){
  const side=front?'front':'back',prefix=side+'-',dir=front?'+z':'-z',rot=front?0:180;
  const n=front?1:4,body=front?72:0;
  const frame=(id,part,col,p,i,j,r=0,under=false)=>lock(prefix+id,part,col,'frame',n+2,p,i,j,dir,r,under);
  const feet=(id,part,col,p,i,j,r=0,under=false,step=n+1)=>lock(prefix+id,part,col,side,step,p,i,j,'+y',r,under);
  const supports=tiles.map((tile,i)=>lock(prefix+'bracket'+i,'44728',0,'frame',n+2,tile,front?2:0,front?0:2,'-y',rot,true,dir));
  const beam=frame('beam','3795',front?1:15,supports[0],0,0,0,true);
  const bar=frame('bar','48336',front?72:14,beam,2,0,rot);
  const left=frame('left','3710',front?14:4,supports[0],0,1,90);
  const right=frame('right','3710',front?72:0,supports[1],1,1,90);
  frame('left-cap','3023',front?14:4,left,2,0,90,true);
  frame('right-cap','3023',front?14:0,right,2,0,90,true);
  frame('cover','3795',front?15:0,left,1,0);
  const clips=[-0.5,0.5].map((along,i)=>add(prefix+'clip'+i,'63868',(front?[14,4]:[2,1])[i],side,n+1,
    {on:bar.id,stud:2,receptor:2,up:'+y',rot:front?180:0,along}));
  const brick=feet('brick','3001',body,clips[0],0,1,0,true,n);
  // The strips lie on complementary rows: outer on the yellow end, inner on the white end.
  const strip=feet('strip','3710',body,brick,4,0,0,true,n);
  feet('sole','3710',front?14:15,strip,0,0,0,true,n);
  const end=feet('end','44728',body,clips[0],front?1:0,0,rot);
  lock(prefix+'face','3068b',0,side,n+1,end,0,0,dir);
  feet('top','3069b',front?0:15,clips[0],front?0:1,0);
  const pivot=connectors(bar).studs.find(c=>c.kind==='bar').pos;
  groups.push(parts.filter(p=>p.module===side).map(p=>p.id));
  groupAxes.push({pivot,axis:[front?1:-1,0,0],travel:front?[10,90]:[0,80]});
}
b.setSteps(steps.map((title,i)=>({n:i+1,title})));b.setModules(modules);
const model=b.model(),ground=b.getBounds().min[1];
for(const p of model.parts){
  p.at[1]-=ground;
  const parent=parts.find(q=>q.id===p.snap?.on);
  if(parent?.up===p.up&&p.up?.endsWith('z')&&p.snap.under===false){
    const datum=parts.find(q=>q.id===p.id.split('-')[0]+'-beam');
    const origin=datum.at[2];
    p.snot+=Math.round((p.at[2]-origin)/(p.up==='+z'?PLATE:-PLATE));
    p.at[2]=origin;
  }
  if(p.rootAt)p.rootAt=[...p.at];
  if(!p.mount&&p.snap)p.mount=p.snap.on;
  if(!p.snap)p.mount=(p.id==='bridge0'?'front-bracket0':'front-bracket1');
}
for(const g of groupAxes)g.pivot[1]-=ground;
model.mechanisms=[{id:'fold',type:'hinge',label:'底部双脚 · 白条端先收',closedAtMax:true,groups,parts:groups.flat(),groupAxes,pivot:groupAxes[0].pivot,axis:groupAxes[0].axis,range:[0,90],default:0,evidence}];
return model;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const model=createBase();
  const v=validate(model,catalog,{motionAudit:true,seamAudit:true,assemblyAudit:true,strictAssembly:true,submodel:true});
  if(!v.ok||v.warnings.length)throw Error(JSON.stringify([v.errors,v.warnings]));
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(dir+'base.brick.json',JSON.stringify(model,null,2)+'\n');
  console.log(model.mechanisms[0].groupAxes,v.stats);
}
