import {partBoxes} from '../src/core/core.js';
import {wheelAudit,minifigInCabin} from './gen-60239-manual-v2.mjs';

const MINIFIG_IDS=['minifig','minifigTorso','minifigHead','minifigHat'];

export function placeMinifig(E){
 const {b}=E;
 const hips=b.tryAdd('73200',272,{
  id:'minifig',
  on:'chassis',
  pose:'seated-v1',
  rot:270,
  step:46,
  requireStudKinds:['top'],
  requireReceptorKinds:['minifig'],
  minEngagedConnectors:2,
  note:'p4 预备页 & p33 终图：坐姿人仔腿后侧双反凸点孔（s/3816s02.dat, s/3817s02.dat 4-4ndis.dat）扣合底盘座舱地板双凸点',
 });
 E.trace.push({
  step:46,page:4,pagePng:'page-04.png',part:'73200',color:272,label:'minifig',
  level:'INFERENCE',source:'p4 预备页 + p33 终图：坐姿人仔腿后侧双孔扣合座舱地板凸点，朝车头（-x）驾驶',
  requested:{parents:['chassis'],pose:'seated-v1',rot:270,requireStudKinds:['top'],requireReceptorKinds:['minifig'],minEngaged:2},
  attempts:[{ok:hips.ok,message:hips.message??null}],
  status:hips.ok?'placed':'failed',
  ...(hips.ok?{actual:{id:hips.part.id,at:[...hips.part.at],rot:hips.part.rot??0,up:hips.part.up??'+y',pose:hips.part.pose??null,parent:'chassis',engagedOnParent:2}}:{}),
 });
 if(!hips.ok)return {ok:false,code:'minifig-hips-failed',error:hips.message};

 const rest=[
  ['76382',212,47,'minifigTorso','minifig',['minifig'],['minifig'],2],
  ['3626b',14,48,'minifigHead','minifigTorso',['minifig'],['minifig'],1],
  ['11303',272,49,'minifigHat','minifigHead',['top'],['minifig'],1],
 ];
 const chain=[hips.part.id];
 for(const [part,color,step,id,parent,sKinds,rKinds,minEng] of rest){
  const r=b.tryAdd(part,color,{
   id,on:parent,rot:270,step,...(part==='76382'?{pose:'arms-forward-v1'}:{}),
   requireStudKinds:sKinds,requireReceptorKinds:rKinds,minEngagedConnectors:minEng,
  });
  E.trace.push({
   step,page:4,pagePng:'page-04.png',part,color,label:id,
   level:part==='76382'?'INFERENCE':'FACT',source:'p4 原生接口四级链；p33 舱内姿态采用官方 HELP 抬臂预设避让，不声明手与方向盘扣合',
   requested:{parents:[parent],rot:270,...(part==='76382'?{pose:'arms-forward-v1'}:{}),requireStudKinds:sKinds,requireReceptorKinds:rKinds,minEngaged:minEng},
   attempts:[{ok:r.ok,message:r.message??null}],
   status:r.ok?'placed':'failed',
   ...(r.ok?{actual:{id:r.part.id,at:[...r.part.at],rot:r.part.rot??0,up:r.part.up??'+y',pose:r.part.pose??null,parent,engagedOnParent:minEng}}:{}),
  });
  if(!r.ok)return {ok:false,code:'minifig-chain-failed',error:r.message,chain};
  chain.push(id);
 }
 const mic=minifigInCabin(b.model(),E.catalog,{roofId:'roof',ids:MINIFIG_IDS});
 return {
  ok:mic.ok,
  code:mic.ok?null:mic.code,
  error:mic.ok?null:'人仔足迹/高度门未通过：'+JSON.stringify(mic),
  measured:mic,
  ids:MINIFIG_IDS,
  hips:hips.part.id,
 };
}

export function placeCones(E){
 const {b,catalog}=E,model=b.model(),wheel=wheelAudit(model,catalog);
 if(!wheel.executed||!wheel.coplanar||!Number.isFinite(wheel.groundY))return {ok:false,code:'cone-ground-unresolved',wheel};
 const boxes=model.parts.flatMap(p=>partBoxes(p,catalog.parts[p.part]));
 const x0=Math.floor(Math.min(...boxes.map(b=>b.x0))),z0=Math.ceil(Math.max(...boxes.map(b=>b.z1)))+2;
 const ids=[];
 for(let i=0;i<2;i++){
  const base=b.tryAdd('4740',72,{id:'coneBase'+(i+1),at:[x0+i*3,wheel.groundY,z0],step:50,accessory:true,allowFloat:true,note:'Root height derived from measured tyre contact plane; no freehand offset'});
  if(!base.ok)return {ok:false,code:'cone-base-failed',error:base.message};
  const cone=b.tryAdd('59900',25,{id:'cone'+(i+1),on:base.part.id,requireStudKinds:['top'],requireReceptorKinds:['antistud'],minEngagedConnectors:1,step:51,accessory:true});
  if(!cone.ok)return {ok:false,code:'cone-failed',error:cone.message};
  for(const p of [base.part,cone.part])E.trace.push({step:p.step,part:p.part,color:p.color,label:p.id,status:'placed',level:'INFERENCE',source:'Official preparation page confirms two cones; display coordinates inferred outside vehicle, height measured from tyre contact',actual:{id:p.id,at:[...p.at]}});
  E.groundSupports??=[];E.groundSupports.push({part:base.part.id,sourceWheels:[...wheel.grounded],planeY:wheel.groundY});
  ids.push(base.part.id,cone.part.id);
 }
 return {ok:true,ids,groundY:wheel.groundY,placementBasis:'Outside current vehicle bounds; common measured tyre ground plane'};
}
