// Rebuild from the ten MVIMG_20261215 files. +z is the yellow wing face.
import { createBuilder } from '../src/core/builder.js';
import { loadRepoCatalog } from '../src/core/builder/catalog-source.js';
import { partConnectors, partsConnected, validate, PLATE } from '../src/core/core.js';
import { fileURLToPath } from 'node:url';
const catalog = loadRepoCatalog();
const b = createBuilder({catalog,meta:{name:'飞行器 · 红黄双翼',front:'+z',description:'按实物拆解分组。机芯和灯座采用可扣合的替代结构。'}});
const folder = fileURLToPath(new URL('../out/flight1215/',import.meta.url));
const modules=[],steps=[],mechanisms=[];
let module,step;
function group(id,label,explode){module=id;modules.push({id,label,explode});}
function stage(title,az=25,el=22){step=steps.length+1;steps.push({n:step,title,view:{az,el}});}
function base(id,part,color,[x,y,z],rot=0){return b.add(part,color,{id,at:[x,y+1,z],rot,step,module});}
const ports=p=>partConnectors(p,catalog.parts[p.part]);
// Pick the matching socket by its order in the model's world frame, independent of LDraw's local numbering.
function grid(list,dir){
  const axis=dir[1]==='x'?[2,1]:dir[1]==='z'?[0,1]:[0,2];
  return list.filter(a=>a.dir===dir && ['top','side','antistud'].includes(a.kind) && a.i!==-1)
    .sort((a,b)=>a.pos[axis[1]]-b.pos[axis[1]]||a.pos[axis[0]]-b.pos[axis[0]]);
}
function join(id,part,color,parent,stud,receptor,up,rot=0,extra={}){
  const p=b.add(part,color,{id,on:parent.id,stud,receptor,up,rot,step,module,...extra});
  // snapPart returns absolute offsets. Encode stacked side plates relative to the first mounting face.
  if(up[1]!=='y'&&parent.up===up){
    const axis=up[1]==='z'?2:0;
    const depth=(parent.snot||0)+(extra.under? -catalog.parts[part].h:catalog.parts[parent.part].h);
    if(depth>0){p.at[axis]=Number((p.at[axis]-(up[0]==='+'?1:-1)*depth*PLATE).toFixed(6));p.snot=depth;}
  }
  return p;
}
function snap(id,part,color,parent,stud,rec,up,rot=0,under=false){
  const probe={id,part,up,rot,at:[0,0,0]};
  const a=grid(ports(parent)[under?'receptors':'studs'],up)[stud];
  const z=grid(ports(probe)[under?'studs':'receptors'],up)[rec];
  if(!a||!z)throw Error(`缺少扣位 ${id} ${parent.id} ${stud} ${rec}`);
  return join(id,part,color,parent,a.index,z.index,up,rot,{under});
}
function lamp(name,panel,idx,up,foot,metal,lens,rot){
  const footplate=snap(name+'-center','15573',foot,panel,idx,0,up,up[1]==='x'?90:0);
  const elbow=snap(name+'-base','87087',metal,footplate,0,0,up,rot);
  const stem=up[1]==='x'?snap(name+'-ring','4073',metal,elbow,0,0,'+y'):elbow;
  const post=snap(name+'-post','3062b',metal,stem,0,0,'+y');
  const lensBase=up[1]==='x'?snap(name+'-rim','4073',metal,post,0,0,'+y'):post;
  snap(name+'-light',up[1]==='x'?'3024':'4073',lens,lensBase,0,0,'+y');
}
group('core','机身骨架',[0,0,0]);
stage('底板与四向扣座');
base('keel','3795',0,[-3,8,-1]);
base('runner-l','3710',19,[-2,7,-2],90);
base('runner-r','3710',15,[1,7,-2],90);
const faces=[];
for(let i=0;i<3;i++){
  if(i)stage(i===1?'中段侧装砖':'上段与灯座接口');
  const y=9+i*5;
  faces.push({
    front:base('f'+i,'22885',i===1?72:0,[-1,y,0]),back:base('b'+i,'22885',0,[-1,y,-1],180),
    left:base('l'+i,'22885',i===0?72:0,[-2,y,-1],270),right:base('r'+i,'22885',i===1?72:0,[1,y,-1],90)
  });
}
stage('压住机芯，装左右侧板');
base('cap-l','3710',0,[-2,24,-2],90);
base('cap-r','3710',14,[1,24,-2],90);
base('socket','3022',15,[-1,24,-1]);
base('tie','3020',0,[-2,25,-1]);
const hubMount=base('hub-mount','87580',0,[-1,26,-1]);
const panels={};
for(const [side,dir,color] of [['left','-x',0],['right','+x',4]])panels[side]=snap(side+'-panel','3020',color,faces[0][side],0,0,dir);
stage('左右信号灯',55,20);
for(const [side,dir,metal,lens,rot] of [['left','-x',72,46,90],['right','+x',0,36,270]]){
  lamp(side,panels[side],6,dir,72,metal,lens,rot);
}
for(const front of [true,false]){
  const side=front?'front':'back',dir=front?'+z':'-z',sgn=front?1:-1,az=front?20:200;
  const root=side+'-foot';
  group(root,front?'黄底支脚':'白底支脚',[0,-5,sgn*6]);
  stage(front?'前支架与蓝色横梁':'后支架与白色横梁',az,15);
  const inner=snap(root+'-spine','3021',72,faces[0][side],0,2,dir,90);
  const bar=snap(root+'-bar','48336',front?72:14,inner,0,0,dir,front?0:180);
  const beam=snap(root+'-beam','3795',front?1:15,inner,2,2,dir);
  stage('端柱与外层横板',az,10);
  snap(root+'-left','3710',front?14:4,beam,0,1,dir,90);
  snap(root+'-right','3710',front?72:0,beam,5,1,dir,90);
  const fill=snap(root+'-brace','3020',0,beam,1,0,dir);
  snap(root+'-cover','3795',front?15:0,fill,0,1,dir);
  stage('将两个脚夹扣在横杆上',az,-22);
  const clips=[-0.5,0.5].map((along,i)=>join(root+'-clip'+i,'63868',(front?[14,4]:[2,1])[i],bar,2,2,'+y',front?180:0,{along}));
  const heel=snap(root+'-block','3001',72,clips[0],0,1,'+y',0,true);
  stage('脚底色条与上盖',az,25);
  const sole=snap(root+'-midsole','3020',72,heel,front?4:0,front?0:4,'+y',0,true);
  const row=front?4:0;
  snap(root+'-sole','3710',front?14:15,sole,row,0,'+y',0,true);
  const toe=snap(root+'-toe','11211',72,sole,row+1,0,'+y',front?0:180);
  for(const edge of [0,3])snap(root+'-end'+edge,'3005',72,sole,row+edge,0,'+y');
  snap(root+'-tip','3068b',0,toe,0,0,dir);
  snap(root+'-tile','3068b',front?0:15,clips[0],0,0,'+y');
}
for(const front of [true,false]){
  const side=front?'front':'back',dir=front?'+z':'-z',sgn=front?1:-1,az=front?15:195;
  const title=front?'黄翼':'红翼';
  group(side+'-wings',title+'组件',[0,4,sgn*6]);
  stage(title+'内侧单指合页',az,12);
  const hinges=[false,true].map((right,i)=>snap(side+'-inner'+i,'44301',front?15:(right?0:19),faces[1][side],2+i,right?0:1,dir,right?90:270));
  snap(side+'-upper','3023',72,faces[2][side],0,0,dir);
  const plate=snap(side+'-plate','3020',front?15:6,hinges[0],0,0,dir);
  stage(title+'双指外臂与楔形翼板',az,15);
  for(const [i,right] of [false,true].entries()){
    const arm=join(side+'-arm'+i,'44302',front?(right?70:0):4,hinges[i],2,2,dir,right?270:90,{under:true});
    const wing=snap(side+'-wing'+i,front===right?'41770':'41769',front?14:(right?4:320),arm,0,right?0:2,dir,right?90:270);
    const pivot=ports(arm).studs.find(c=>c.kind==='bar').pos;
    mechanisms.push({id:arm.id,label:title+(right?'右折':'左折'),type:'hinge',parts:[arm.id,wing.id],axis:[0,(right?-1:1)*sgn,0],pivot,range:[0,45],default:0,
      evidence:['MVIMG_20261215_185928',front?'MVIMG_20261215_185653':'MVIMG_20261215_185707'],
      note:'实拍为完全展开状态。45° 是模型演示角度，未从照片测出最大行程。'});
  }
  stage(title+'中央信号灯',az,18);
  lamp(side,plate,1,dir,front?71:19,front?72:0,front?43:36,front?180:0);
}
group('roof','黄绿斜面',[0,10,0]);stage('黄绿斜面与机顶',30,28);
snap('yellow-slope','3039',14,faces[2].front,2,0,'+z',180);
snap('green-slope','3039',2,faces[2].back,2,0,'-z');
group('crown','三色圆顶',[0,17,0]);stage('圆顶与四盏透明灯',25,55);
const crown=join('hub','3941',72,hubMount,0,4,'+y');
[46,36,36,43].forEach((color,i)=>snap('light'+i,'4073',color,crown,i,0,'+y'));
for(const m of modules.filter(m=>m.id.endsWith('-foot')||m.id==='crown')){
  mechanisms.push({type:'removable',id:'detach-'+m.id,label:'取下'+m.label,parts:b.model().parts.filter(p=>p.module===m.id).map(p=>p.id),offset:m.id==='crown'?[0,8,0]:[0,0,m.explode[2]],
    evidence:(m.id==='crown'?['185928','185936']:['185818','185835']).map(t=>'MVIMG_20261215_'+t)});
}
// Assemble each foot from the sole, then bridge the two supported halves with the keel.
const sequence=[9,8,6,7,13,12,10,11,1,2,3,4,5,14,15,16,17,18,19,20,21];
const reordered=sequence.map((n,i)=>({...steps[n-1],n:i+1}));
for(const i of [0,4]){
  reordered[i].title=i?'白底脚掌与夹板':'黄底脚掌与夹板';
  reordered[i+1].title='脚面盖板与横杆';
}
for(const p of b.model().parts){
  let n=sequence.indexOf(p.step)+1;
  if(p.id.endsWith('-tile')||p.id.endsWith('-tip'))n++;
  if(p.id.endsWith('-block')||p.id.includes('-clip'))n--;
  if(p.id.endsWith('-bar'))n--;
  b.setStep(p.id,n);
}
b.setSteps(reordered);b.setModules(modules);b.setMechanisms(mechanisms);
const audit={seamAudit:true,motionAudit:true};
b.assert(audit);
// The two clips leave the aircraft a quarter plate above the frame's origin.
// Move the entire assembly, including pivots, to the measured sole plane.
const model=b.model(),ground=b.getBounds().min[1];
for(const p of model.parts){
  p.at=[p.at[0],p.at[1]-ground,p.at[2]];
  if(p.rootAt)p.rootAt=[...p.at];
}
for(const m of model.mechanisms)if(m.pivot)m.pivot[1]-=ground;
const center=ports(hubMount).studs[0].pos;
model.subassemblies=[{id:'lamp-angle',parts:model.parts.filter(p=>p.module==='crown').map(p=>p.id),pivot:[center[0],center[1]-ground,center[2]],axis:[0,1,0],restAngle:45}];
// Visible elements are separated from concealed structure and substitute mounts.
for(const p of model.parts){
  const exposed=/(-wing[01]|-plate|-slope|-panel|-light|-cover|-left|-right|-tile|-tip|^light\d)$/.test(p.id);
  p.status=exposed?'confirmed':/(-base|-post|-ring|-rim|^hub$|^hub-mount$)/.test(p.id)?'uncertain':'inferred';
  if(exposed){
    const frame=p.id.startsWith('light')?'185646':p.module.endsWith('foot')?(p.module.startsWith('front')?'185653':'185707'):p.id.endsWith('-panel')?(p.id==='left-panel'?'185712':'185701'):'185928';
    p.evidence=['MVIMG_20261215_'+frame];
  }
}
const seen=new Set(['front-foot-sole']);
const queue=[model.parts.find(p=>p.id==='front-foot-sole')];
for(const parent of queue){
  for(const child of model.parts){
    if(seen.has(child.id)||!partsConnected(parent,catalog.parts[parent.part],child,catalog.parts[child.part]))continue;
    seen.add(child.id);queue.push(child);
    if(!child.at.every(Number.isInteger))child.mount=parent.id;
  }
}
if(seen.size!==model.parts.length)throw Error('主扣合图不完整');
const result=validate(model,catalog,audit);
if(!result.ok||result.warnings.length)throw Error(JSON.stringify([result.errors,result.warnings],null,2));
b.save(folder+'flight.brick.json',model);
console.log(b.getBounds().size,steps.length,modules.length,model.parts.length);
