// V4. Axis +Z points towards the yellow wings. Build directly off the two inner 2x6 plates.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createBuilder} from '../src/core/builder.js';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {partConnectors,validate,PLATE,bom} from '../src/core/core.js';
import {createBase} from './gen-flight1215-v3-base.mjs';
import {install} from './flight1215-v4-parts.mjs';
const dir=fileURLToPath(new URL('../out/flight1215-v4/',import.meta.url));
const read=f=>JSON.parse(fs.readFileSync(dir+f,'utf8'));
const save=(name,v)=>fs.writeFileSync(dir+name,JSON.stringify(v,null,2)+'\n');
const cat=install(loadRepoCatalog()),defs=cat.parts;
const ref=t=>'MVIMG_20261215_'+t;
const fresh=read('raw.json'),old=read('../flight1215-v2/flight.photos.json');
fs.mkdirSync(dir+'masks',{recursive:true});
const notes=['灯柱侧面五条环筋和竖纹','灯柱方形侧插口、中心单凸点板','灯柱轮廓与 1×2 板比例','灯柱尾部圆孔及 D 形截面','方形透明红灯','机芯双面凸点片侧视'];
for(const p of fresh.photos){
  const same=old.photos.find(o=>o.sha256===p.sha256);
  if(same){
    Object.assign(p,same);
    if(p.foregroundMask){
      const file=`masks/${p.id}.png`;
      fs.copyFileSync(p.foregroundMask.file,dir+file);p.foregroundMask.file=dir+file;
    }
  }
  else {delete p.subject;p.kind='detail';p.note=notes[fresh.photos.indexOf(p)-15];p.azimuth=null;p.elevation=null;}
}
fresh.model='flight.brick.json';fresh.capture=old.capture;save('flight.photos.json',fresh);
const base=createBase(),steps=base.steps,modules=base.modules,mechanisms=base.mechanisms;
const path=read('evidence/motion-keyframes.json').keyframes;
const fold=mechanisms[0];fold.label='双脚合拢 · 黄条先动';fold.durationSeconds=path.at(-1).timeSeconds;
fold.note='按视频 211504 估计双脚内收角，白条端先接近直角，展开按相反顺序回放。';
fold.groupAxes.forEach((a,i)=>a.travel=path.map(k=>[90*k.frame/path.at(-1).frame,i?k.backWhiteDeg:k.frontYellowDeg]));
const b=createBuilder({catalog:cat,meta:{name:'红黄双翼飞行器 · V4',initialView:'display',front:'+z',description:'依据 21 张照片和 4 段视频修订。双脚动作按实拍拟合，未拆开的内层与特殊件细节为推断。'}});
const parts=new Map();let current;
function add(id,part,color,opts){
  const p=b.add(part,color,{id,step:steps.length,module:current?.id,evidence:current?.evidence,status:'inferred',...opts});parts.set(id,p);return p;
}
for(const p of base.parts){
  if(p.id==='back-brick'||p.id==='back-strip')p.color=0;
  if(p.id==='front-face')p.color=72;
  const q=add(p.id,p.part,p.color,p);Object.assign(q,p);
  if(/-(sole|beam|cover|brick)$/.test(q.id))q.status='confirmed';
}
function group(id,label,explode,images){current={id,label,explode,evidence:images.map(ref)};modules.push(current);}
function stage(title,az=25,el=22){steps.push({n:steps.length+1,title,view:{az,el}});}
const ports=p=>partConnectors(p,defs[p.part]);
function cells(p,dir,male){
  const [a,b]=dir.endsWith('x')?[2,1]:dir.endsWith('z')?[0,1]:[0,2];
  return ports(p)[male?'studs':'receptors'].filter(c=>c.dir===dir&&['top','side','antistud'].includes(c.kind)&&c.i!==-1).sort((u,v)=>u.pos[b]-v.pos[b]||u.pos[a]-v.pos[a]);
}
function snap(id,part,color,parent,i,j,dir,rot=0,under=false,up=dir){
  const s=cells(parent,dir,!under)[i],r=cells({part,at:[0,0,0],up,rot},dir,under)[j];
  if(!s||!r)throw Error('接口不符 '+id+' '+parent.id+' '+JSON.stringify([s,r]));
  const p=add(id,part,color,{on:parent.id,stud:s.index,receptor:r.index,up,rot,under});
  if(!under&&up===parent.up&&!up.endsWith('y')){
    const k=up.endsWith('x')?0:2;p.snot=(parent.snot||0)+defs[parent.part].h;
    p.at[k]=+(p.at[k]-p.snot*PLATE*(up[0]==='+'?1:-1)).toFixed(6);
  }
  return p;
}
function lamp(name,panel,i,dir,foot,body,lens,rot){
  const lateral=dir.endsWith('x');
  const center=snap(name+'-center','15573',foot,panel,i,0,dir,lateral?90:0);
  const post=snap(name+'-lamp','bk1215lamp',body,center,0,0,dir,rot);
  const light=snap(name+'-lens',lateral?'3024':'4073',lens,post,0,0,'+y');
  for(const p of [center,post,light])p.evidence=[...current.evidence,...[211556,211603,211610,211617,211622].map(ref)];
  post.status='uncertain';light.status='confirmed';
}
const halves=[];
for(const right of [false,true]){
  const name=right?'right':'left',up=right?'+x':'-x',az=right?60:300;
  group(name,right?'红侧机芯':'深色机芯',[right?6:-6,4,0],[194446,right?194503:194456,211723]);
  stage((right?'红侧':'深色侧')+' · 将四点支架扣入蓝白横板',az,12);
  const lower=snap(name+'-low-f','44728',right?0:72,parts.get('front-beam'),right?3:1,0,'+z',0,true,up);
  snap(name+'-low-b','44728',right?72:0,parts.get('back-beam'),right?3:1,0,'-z',180,true,up);
  const panel=snap(name+'-panel','3795',right?4:0,lower,0,1,up);panel.status='confirmed';
  stage('安装上排四点支架与内扣',az+30,15);
  const frontHigh=snap(name+'-high-f','44728',right?72:0,panel,7,0,up,0,true);
  const backHigh=snap(name+'-high-b','44728',right?0:72,panel,6,0,up,180,true);
  const middle=snap(name+'-mid','3023',right?15:0,panel,4,0,up,90,true);
  const inner=snap(name+'-inner','3020',0,middle,0,4,up,0,true);
  const spine=snap(name+'-link0','3021',0,inner,0,0,up,0,true);
  snap(name+'-lower-seat','3023',0,spine,0,0,up,90,true);
  let link=snap(name+'-link1','3023',0,spine,4,0,up,90,true);
  if(right){
    link=snap('right-link2','3023',0,link,0,0,up,90,true);
    snap('double-stud','bk1215dual',0,link,0,0,up,90,true);
  }
  stage('机顶侧片和两点支架',az,38);
  let cap=snap(name+'-cap','3022',0,panel,10,0,up,0,true);
  cap=snap(name+'-stripe','3022',right?14:0,cap,0,0,up,0,true);
  if(right)cap=snap('right-neck','3022',0,cap,0,0,up,0,true);
  const roof=snap(name+'-roof-f','99781',0,cap,1,0,up,0,true);
  snap(name+'-roof-b','99781',0,cap,0,0,up,180,true);
  if(right)snap('bore','3700',15,roof,1,1,up,90,true);
  stage(right?'红侧方灯':'黄侧方灯',az,12);
  lamp(name,panel,8,up,0,right?0:72,right?36:46,right?270:90);
  halves.push({frontHigh,backHigh});
}
for(const front of [true,false]){
  const name=front?'front':'back',dir=front?'+z':'-z',sgn=front?1:-1,az=front?15:195,title=front?'黄翼':'红翼';
  group(name+'-wings',title+'组件',[0,3,sgn*7],[185928,185936,front?185653:185707]);
  stage(title+' · 内侧单指合页与横板',az,10);
  const faces=halves.map(h=>front?h.frontHigh:h.backHigh);
  const hinges=faces.map((face,i)=>snap(name+'-inner'+i,'bk1215single',front?15:i?0:19,face,i,0,dir,i?90:270));
  snap(name+'-upper','3022',0,faces[0],1,0,dir);
  const panel=snap(name+'-plate','3020',front?15:6,hinges[0],0,0,dir);
  stage(title+' · 装上两块楔形翼',az,24);
  for(const [i,right] of [false,true].entries()){
    const arm=add(name+'-arm'+i,'bk1215fork',front?(right?70:0):4,{on:hinges[i].id,stud:2,receptor:2,up:dir,rot:right?270:90,under:true});
    const wing=snap(name+'-wing'+i,front===right?'41770':'41769',front?14:right?4:320,arm,0,right?0:2,dir,right?90:270);
    wing.status='confirmed';
    mechanisms.push({id:arm.id,label:title+(right?'右侧':'左侧'),type:'hinge',parts:[arm.id,wing.id],axis:[0,(right?1:-1)*sgn,0],pivot:ports(arm).studs.find(c=>c.kind==='bar').pos,range:[0,20],closedAtMax:true,default:0,evidence:current.evidence,note:'按视频 211504 向机身中面收拢。20° 为数字避碰限位，实物棘齿角度待核。'});
  }
  stage(title+' · 装上中间圆灯',az,18);
  lamp(name,panel,1,dir,front?71:19,front?72:0,front?43:36,front?180:0);
}
for(const front of [true,false]){
  const name=front?'front':'back',dir=front?'+z':'-z';group('roof-'+name,front?'黄色斜面':'绿色斜面',[0,7,front?4:-4],[185928,185936,front?185653:185707]);
  stage(current.label,front?22:202,28);
  snap(name+'-slope','3039',front?14:2,parts.get('left-roof-'+(front?'f':'b')),0,0,dir,front?180:0).status='confirmed';
}
group('crown','圆柱灯冠与半销',[0,15,0],[185646,185936,194446]);
stage('将黑色半销插入白色通孔',25,52);
const bore=parts.get('bore'),hole=ports(bore).receptors.filter(v=>v.kind==='hole').sort((a,b)=>b.pos[1]-a.pos[1])[0];
const pin=add('hub-pin','bk1215pin',0,{on:bore.id,stud:hole.index,receptor:1,up:'+y',under:true,status:'uncertain'});
const hub=add('hub','bk1215drum',72,{on:pin.id,stud:0,receptor:4,up:'+y',status:'uncertain'});
stage('圆灯冠 · 黄色、蓝色及两颗红灯',25,63);
[46,36,36,43].forEach((color,i)=>snap('light'+i,'4073',color,hub,i,0,'+y').status='confirmed');
const crown=[...parts.values()].filter(p=>p.module==='crown').map(p=>p.id);
mechanisms.push({type:'removable',id:'detach-crown',label:'拔出灯冠',offset:[0,8,0],parts:crown,evidence:current.evidence});
b.setSteps(steps);b.setModules(modules);b.setMechanisms(mechanisms);
const m=b.model();m.subassemblies=[{id:'crown-angle',parts:crown,pivot:hole.pos,axis:[0,1,0],restAngle:45}];
const observedColors=[[0,72],[0],[72],[0],[0,15,19],[0,4,70],[14,4,320],[0,72],[14,72],[1,2,4,14],[0,72],[36,46],[36,43,46],[15],[0,1,4,15],[0,19,71],[2,14],[0,15,6],[0,4,14,15],[0,4,14,15,72],[0,15,19,72],[0]];
const inventory=[
  ['四只五环灯柱','bk1215lamp',4,[211556,211603,211610,211617,185928]],
  ['双面凸点片','bk1215dual',1,[211723,194446]],
  ['圆形灯冠','bk1215drum',1,[185936,194446]],
  ['灯冠半销','bk1215pin',1,[185936,194446]],
  ['翼根单指合页','bk1215single',4,[185928,185936]],
  ['外侧双指合页','bk1215fork',4,[185928,185936]],
  ['两对楔形翼板',['41769','41770'],4,[185928,185653,185707]],
  ['脚掌砖','3001',2,[185732,185835]],
  ['两根横杆','48336',2,[185835,194522]],
  ['脚掌夹板','63868',4,[185732,194522]],
  ['四点支架','44728',[8,16],[194456,194503,194516]],
  ['方形侧灯','3024',2,[211622,185646]],
  ['前后圆灯与灯冠圆灯','4073',6,[185646,185928]],
  ['顶部白色通孔砖','3700',1,[185936,194446]],
  ['六块 2×6 长板','3795',6,[194456,194503,194516,194522]],
  ['四灯居中座','15573',4,[211603,211610,185928]],
  ['顶部斜面','3039',2,[185653,185707]],
  ['两排翼根板','3020',[2,4],[185928,194446]],
  ['机芯短板与层板',['3021','3022','3023'],[10,28],[194446,194456,194503]],
  ['侧条与双脚台阶','3710',[6,8],[185732,194516,194522]],
  ['跨接压片及脚面',['3068b','3069b'],[4,6],[185732,185835,194522]],
  ['顶端两点折角接口','99781',[2,4],[185936,194446]],
].map(([feature,part,n,photos],i)=>({feature,color:observedColors[i],part:Array.isArray(part)?part:[part],count:Array.isArray(n)?n:[n,n],evidence:photos.map(ref)}));
save('flight.observations.json',{format:'brickbuild-observations',version:'0.1',model:'flight.brick.json',note:'六张整机照片用于轮廓比对。补拍视频 211759 确认双面凸点片和四点支架，211905 末段确认圆形灯冠、半销。未拆开的层数、色号及特殊件内部仍待确认。',photos:fresh.photos.map(p=>({id:p.id,observed:[p.note]})),inventory});
const report=validate(m,cat,{seamAudit:true,motionAudit:true,assemblyAudit:true,strictAssembly:true,submodel:true,photos:fresh});
save('draft.json',m);save('build-audit.json',report);console.log(report.stats);
for(const issue of [...report.errors,...report.warnings])console.log(issue.code,issue.msg,issue.parts?.slice(0,4));
if(report.ok){
  if(report.warnings.length)m.meta.name+=' · 结构复核稿';
  save('flight.brick.json',m);
  const rows=bom(m,cat).map(r=>[r.part,r.def.zh||r.def.name,r.color,r.col.zh,r.qty]);
  fs.writeFileSync(dir+'parts.csv','\ufeff'+[['零件号','名称','色号','颜色','数量'],...rows].map(r=>r.map(v=>JSON.stringify(v)).join(',')).join('\r\n'));
}
if(!report.ok||report.warnings.length)process.exitCode=1;
