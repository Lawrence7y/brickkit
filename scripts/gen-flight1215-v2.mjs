// Flight 1215 v2. +Z faces the yellow wing pair. All offsets follow actual connector pairs.
import {createBuilder} from '../src/core/builder.js';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {partConnectors,partsConnected,validate,PLATE} from '../src/core/core.js';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
const catalog=loadRepoCatalog();
const folder=fileURLToPath(new URL('../out/flight1215-v2/',import.meta.url));
const b=createBuilder({catalog,meta:{name:'红黄双翼飞行器 · 拆解修订版',front:'+z',description:'双横桥底座、左右机芯和两组折翼。未完全拆开的接口采用目录替代件。'}});
const modules=[],steps=[],mechanisms=[],parts=new Map();
const photo=t=>'MVIMG_20261215_'+t;
let module;
function group(id,label,explode,frames){module=id;modules.push({id,label,explode,evidence:frames.map(photo)});}
function stage(title,az=25,el=22){steps.push({n:steps.length+1,title,view:{az,el}});}
function add(id,part,color,opts){
  const p=b.add(part,color,{id,module,step:steps.length,...opts});parts.set(id,p);return p;
}
const ports=p=>partConnectors(p,catalog.parts[p.part]);
function grid(list,dir){
  const axis=dir[1]==='x'?[2,1]:dir[1]==='z'?[0,1]:[0,2];
  return list.filter(a=>a.dir===dir&&['top','side','antistud'].includes(a.kind)&&a.i!==-1)
    .sort((a,b)=>a.pos[axis[1]]-b.pos[axis[1]]||a.pos[axis[0]]-b.pos[axis[0]]);
}
function join(id,part,color,parent,stud,receptor,up,rot=0,extra={}){
  return add(id,part,color,{on:parent.id,stud,receptor,up,rot,...extra});
}
function snap(id,part,color,parent,stud,rec,up,rot=0,under=false){
  const a=grid(ports(parent)[under?'receptors':'studs'],up)[stud];
  const z=grid(ports({id,part,up,rot,at:[0,0,0]})[under?'studs':'receptors'],up)[rec];
  if(!a||!z)throw Error(`缺少扣位 ${id} ${parent.id} ${stud} ${rec}`);
  const p=join(id,part,color,parent,a.index,z.index,up,rot,{under});
  if(up[1]!=='y'&&parent.up===up&&!under){
    const axis=up[1]==='z'?2:0;
    p.snot=(parent.snot||0)+catalog.parts[parent.part].h;
    p.at[axis]=Number((p.at[axis]-(up[0]==='+'?1:-1)*p.snot*PLATE).toFixed(6));
  }
  return p;
}
function lamp(name,panel,idx,up,foot,metal,lens,rot){
  const lateral=up[1]==='x';
  const center=snap(name+'-center','15573',foot,panel,idx,0,up,lateral?90:0);
  const collar=lateral?center:snap(name+'-collar','4073',metal,center,0,0,up);
  const elbow=snap(name+'-base','87087',metal,collar,0,0,up,rot);
  const stem=lateral?snap(name+'-ring','4073',metal,elbow,0,0,'+y'):elbow;
  const post=snap(name+'-post','3062b',metal,stem,0,0,'+y');
  snap(name+'-light',lateral?'3024':'4073',lens,post,0,0,'+y');
}
// Sideways 22885s have a 2x2 outward face in Z and two interface studs in X.
// The two y courses are separated by a one-stud service opening.
const halves=[];
for(const right of [false,true]){
  const name=right?'right':'left',up=right?'+x':'-x';
  group(name,right?'红侧机芯':'深色侧机芯',[right?5:-5,7,0],[194446,right?194503:194456]);
  stage(right?'红侧长板与下扣座':'深色长板与下扣座',right?55:305);
  const lower=add(name+'-low-f','22885',right?0:72,{at:[0,10,0],up});
  const panel=snap(name+'-panel','3795',right?4:0,lower,0,1,up);
  const back=snap(name+'-low-b','22885',right?72:0,panel,0,0,up,180,true);
  stage('上扣座与内侧插接层',right?135:225);
  const frontHigh=snap(name+'-high-f','22885',right?72:0,panel,7,0,up,0,true);
  const backHigh=snap(name+'-high-b','22885',right?0:72,panel,6,0,up,180,true);
  const mid=snap(name+'-separator','3710',right?15:0,panel,4,1,up,90,true);
  const spacer=snap(name+'-spacer','3023',right?0:72,mid,1,0,up,90,true);
  if(right){
    // Two pairs of side-studded plates span the gap behind the long panels.
    const carrier=snap('cross-carrier','3023',0,spacer,0,0,up,90,true);
    for(const [i,dir] of ['-z','+z'].entries()){
      const block=join('cross-right'+i,'3386',0,carrier,grid(ports(carrier).receptors,up)[i].index,1,dir,90,{under:true});
      const lock=snap('cross-lock'+i,'3023',0,block,0,1,dir);
      snap('cross-left'+i,'3386',0,lock,0,0,dir,270,true);
    }
  }
  stage('机顶叠片与接口',right?120:240);
  let cap=snap(name+'-shoulder','3022',0,panel,10,0,up,0,true);
  cap=snap(name+'-stripe','3022',right?14:0,cap,0,0,up,0,true);
  if(right){
    cap=snap('socket-outer','3022',0,cap,0,0,up,0,true);
    cap=snap('socket-inner','3022',0,cap,0,0,up,0,true);
    // Open vertical bore in the white 1x2 brick. Leave its underside clear for the end of the pin.
    snap('bore','3700',15,cap,2,0,up,90,true);
  }else snap('left-neck','3022',0,cap,0,0,up,0,true);
  stage(right?'红色侧灯':'黄色侧灯',right?75:285);
  lamp(name,panel,8,up,0,right?0:72,right?36:46,right?270:90);
  halves.push({lower,back,frontHigh,backHigh});
}
// Both feet stay on the lower frame when the core is exposed. Each bridge connects two separate brackets.
group('stand','双横桥底座',[0,-12,0],[185732,185818,185835,194516,194522]);
const brackets=[];
for(const front of [true,false]){
  const side=front?'front':'back',dir=front?'+z':'-z',az=front?20:200;
  const root=side+'-foot',face=front?halves[0].lower:halves[0].back;
  stage(front?'黄底脚掌与双夹':'白底脚掌与双夹',az,-18);
  const inner=snap(root+'-spine','3021',72,face,1,2,dir,90);
  const bar=snap(root+'-bar','48336',front?72:14,inner,0,0,dir,front?0:180);
  const clips=[-0.5,0.5].map((along,i)=>join(root+'-clip'+i,'63868',(front?[14,4]:[2,1])[i],bar,2,2,'+y',front?180:0,{along}));
  const heel=snap(root+'-block','3010',front?72:0,clips[0],front?0:1,1,'+y',0,true);
  const sole=snap(root+'-midsole','3020',front?72:0,heel,0,front?0:4,'+y',0,true);
  const row=front?4:0;
  snap(root+'-sole','3710',front?14:15,sole,row,0,'+y',0,true);
  const toe=snap(root+'-toe','11211',72,sole,row+1,0,'+y',front?0:180);
  for(const edge of [0,3])snap(root+'-end'+edge,'3005',front?72:0,sole,row+edge,0,'+y');
  stage('脚面盖板与转接横杆',az,18);
  snap(root+'-tip','3068b',0,toe,0,0,dir);
  snap(root+'-tile','3068b',front?0:15,clips[0],0,0,'+y');
  stage(front?'蓝色立板与桥座':'白色立板与桥座',az,15);
  const beam=snap(root+'-beam','3795',front?1:15,inner,2,2,dir);
  for(const i of [0,1]){
    const bracket=snap(root+'-bracket'+i,'99780',0,beam,i*4,0,dir,front?0:180,true);
    if(front)brackets.push(bracket);
    snap(root+'-pad'+i,'3023',0,beam,6+i*4,0,dir,0,true);
  }
  stage('立板端柱与外横梁',az,12);
  snap(root+'-left','3623',front?14:4,beam,0,0,dir,90);
  snap(root+'-right','3623',front?72:0,beam,5,0,dir,90);
  const fill=snap(root+'-brace','3020',0,beam,1,0,dir);
  snap(root+'-cover','3795',front?15:0,fill,0,1,dir);
}
stage('跨接前后两脚，保留中央开口',90,-45);
for(const [i,bracket] of brackets.entries()){
  const bridge=snap('bridge'+i,'3020',0,bracket,0,6,'-y',90);
  snap('bridge-tile'+i,'3068b',i?15:19,bridge,2,0,'-y');
}
for(const front of [true,false]){
  const side=front?'front':'back',dir=front?'+z':'-z',sgn=front?1:-1,az=front?15:195;
  const title=front?'黄翼':'红翼';
  group(side+'-wings',title+'组件',[0,4,sgn*6],[185928,185936]);
  stage(title+'内侧单指合页',az,12);
  const faces=halves.map(h=>front?h.frontHigh:h.backHigh);
  const hinges=faces.map((face,i)=>snap(side+'-inner'+i,'44301',front?15:(i?0:19),face,0,0,dir,i?90:270));
  snap(side+'-upper','3020',0,faces[0],2,0,dir);
  const plate=snap(side+'-plate','3020',front?15:6,hinges[0],0,0,dir);
  stage(title+'双指外臂与楔形翼板',az,15);
  for(const [i,right] of [false,true].entries()){
    const arm=join(side+'-arm'+i,'44302',front?(right?70:0):4,hinges[i],2,2,dir,right?270:90,{under:true});
    const wing=snap(side+'-wing'+i,front===right?'41770':'41769',front?14:(right?4:320),arm,0,right?0:2,dir,right?90:270);
    mechanisms.push({id:arm.id,label:title+(right?'右折':'左折'),type:'hinge',parts:[arm.id,wing.id],axis:[0,(right?-1:1)*sgn,0],pivot:ports(arm).studs.find(c=>c.kind==='bar').pos,range:[0,45],default:0,evidence:[185928,front?185653:185707].map(photo),note:'实拍为展开状态，45° 为数字演示角度。'});
  }
  stage(title+'中央信号灯',az,18);
  lamp(side,plate,1,dir,front?71:19,front?72:0,front?43:36,front?180:0);
}
group('roof-front','黄色前斜面',[0,8,4],[185928,185936]);stage('黄绿斜面',30,28);
snap('yellow-slope','3039',14,parts.get('front-upper'),5,0,'+z',180);
group('roof-back','绿色后斜面',[0,8,-4],[185928,185936]);
snap('green-slope','3039',2,parts.get('back-upper'),5,0,'-z');
group('crown','三色灯冠',[0,16,0],[185646,185936,194446,194503]);stage('固定灯冠与四盏透明灯',25,55);
const hubMount=join('hub-mount','2476b',0,parts.get('bore'),2,4,'+y',0,{under:true});
const drum=snap('hub-skirt','4032',72,hubMount,0,0,'+y');
const crown=snap('hub','4032',72,drum,0,0,'+y');
[46,36,36,43].forEach((color,i)=>snap('light'+i,'4073',color,crown,i,0,'+y'));
for(const m of modules.filter(m=>m.id==='crown'||m.id==='stand')){
  mechanisms.push({type:'removable',id:'detach-'+m.id,label:m.id==='stand'?'底座分离（释扣后）':'拔出灯冠',note:m.id==='stand'?'先释放前后立板的侧向扣点。向下平移展示分离状态。':'沿白色通孔轴线拔出。',parts:[...parts.values()].filter(p=>p.module===m.id).map(p=>p.id),offset:m.id==='crown'?[0,8,0]:[0,-12,0],evidence:m.evidence});
}
// Reorder the snapped components so each step has a route to the floor.
const order=[9,10,11,12,13,14,15,16,1,2,3,4,5,6,7,8,17,...steps.slice(17).map(s=>s.n)];
for(const p of parts.values()){
  let n=order.indexOf(p.step)+1;
  if(p.id.endsWith('-bar'))n++;
  if(p.id.endsWith('-spine'))n+=2;
  b.setStep(p.id,n);
}
const titles={9:'先扣合深色半体的前后接口',13:'再扣合红侧半体的前后接口',14:'拼合两组内扣，连接左右机芯',17:'翻到底面，装两道横桥与压板',25:'将灯冠插入白色通孔并转至菱形'};
b.setSteps(order.map((s,i)=>({...steps[s-1],n:i+1,title:titles[i+1]??steps[s-1].title})));b.setModules(modules);b.setMechanisms(mechanisms);
const model=b.model(),ground=b.getBounds().min[1];
for(const p of model.parts){
  p.at=[p.at[0],p.at[1]-ground,p.at[2]];
  if(p.rootAt)p.rootAt=[...p.at];
  const visible=/(-wing[01]|-plate|-slope|-panel|-light|-cover|-left|-right|-tile|-tip|^light\d|^bridge-tile\d|-beam|-sole)$/.test(p.id);
  p.status=visible?'confirmed':/(-base|-post|-ring|-rim|^hub|^bore|^socket|bracket)/.test(p.id)?'uncertain':'inferred';
  p.evidence=modules.find(m=>m.id===p.module).evidence;
}
for(const m of model.mechanisms)if(m.pivot)m.pivot[1]-=ground;
const center=ports(hubMount).studs.find(s=>s.kind==='pin').pos;
model.subassemblies=[{id:'lamp-angle',parts:model.parts.filter(p=>p.module==='crown').map(p=>p.id),pivot:[center[0],center[1]-ground,center[2]],axis:[0,1,0],restAngle:45}];
const seen=new Set(['front-foot-sole']);
const queue=[model.parts.find(p=>p.id==='front-foot-sole')];
for(const parent of queue){
  for(const child of model.parts){
    if(seen.has(child.id)||!partsConnected(parent,catalog.parts[parent.part],child,catalog.parts[child.part]))continue;
    seen.add(child.id);queue.push(child);
    if(!child.at.every(Number.isInteger))child.mount=parent.id;
  }
}
if(seen.size!==model.parts.length)throw Error('存在未扣合的散件');
const audit={seamAudit:true,motionAudit:true,assemblyAudit:true,strictAssembly:true,submodel:true};
const result=validate(model,catalog,audit);
console.log(b.getBounds().size,steps.length,modules.length,model.parts.length,result.stats);
if(!result.ok||result.warnings.length){
  fs.writeFileSync(folder+'draft.json',JSON.stringify(model,null,2));
  for(const issue of [...result.errors,...result.warnings])console.error(issue.code,issue.msg,issue.parts?.slice(0,5));
  process.exitCode=1;
}else b.save(folder+'flight.brick.json',model);
