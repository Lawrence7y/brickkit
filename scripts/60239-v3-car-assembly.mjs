import {applyStrictPlacement} from '../src/core/interface-contract.js';
import {findMounts,partConnectors,partBoxes,connectorPairMatches} from '../src/core/core.js';
import {buildRearBumper} from './60239-v3-rear-bumper.mjs';
import {buildRearBody} from './60239-v3-rear-body.mjs';
import {buildFrontBumper} from './60239-v3-front-bumper.mjs';
const near=(a,b)=>Math.abs(a-b)<1e-6;
export function buildCarAfterPrefix(E,throughStep=45){
 const {b,catalog}=E;const receipts=[],supportReceipts=[];
 const get=id=>b.getPart(id);
 const box=p=>{const bs=partBoxes(p,catalog.parts[p.part]);return {x0:Math.min(...bs.map(b=>b.x0)),x1:Math.max(...bs.map(b=>b.x1)),y0:Math.min(...bs.map(b=>b.y0)),y1:Math.max(...bs.map(b=>b.y1)),z0:Math.min(...bs.map(b=>b.z0)),z1:Math.max(...bs.map(b=>b.z1))};};
 const add=(id,part,color,step,contract)=>{
  if(step>throughStep)return null;
  const r=applyStrictPlacement(b,catalog,part,color,contract,{id,step,note:'Official manual v3, independently built/mounted subassembly',evidence:['page-'+({15:'15',28:'22',29:'22',39:'28',40:'29',41:'30',42:'31',43:'31',44:'32',45:'32'}[step]??step)]});
  E.trace.push({step,part,color,label:id,status:r.ok?'placed':'failed',level:'INFERENCE',source:'Official manual v3',attempts:[{contract,ok:r.ok,error:r.error??null}],...(r.ok?{actual:{id,at:r.part?.at}}:{})});
  if(!r.ok)throw Object.assign(new Error(id+': '+JSON.stringify(r)),{partialModel:b.model(),placementResult:r});return r;
 };
 const top=(parent,n,region,rot)=>({parent,requireStudKinds:['top'],requireReceptorKinds:['antistud'],minEngaged:n,up:'+y',region,rot});
 const assertSupports=(id,parents,minDistinct)=>{
  const p=get(id),pc=partConnectors(p,catalog.parts[p.part]),matched=new Set();
  const supports=parents.map(parent=>{const q=get(parent),qc=partConnectors(q,catalog.parts[q.part]);const pairs=pc.receptors.flatMap(receptor=>qc.studs.filter(stud=>connectorPairMatches(stud,receptor)).map(stud=>{matched.add(receptor.index);return {stud:stud.index,receptor:receptor.index};}));return {parent,pairs};});
  if(supports.some(s=>s.pairs.length===0)||matched.size<minDistinct)throw Object.assign(new Error(id+': insufficient distinct real receptors or missing named support'),{partialModel:b.model()});
  supportReceipts.push({id,requiredParents:parents,minDistinctReceptors:minDistinct,actualDistinctReceptors:matched.size,supports});
 };
 const bridge=(id,step,parents,region,rot)=>{
  if(step>throughStep)return;
  const r=add(id,'2420',1,step,{...top(parents[0],1,region,rot),parents});
  assertSupports(id,parents,2);return r;
 };
 const mount=(sub,parent,anchor,id,step,predicate)=>{
  if(step>throughStep)return;
  const all=findMounts(b.model(),sub,catalog,{parent,anchor,maxResults:1500});
  const valid=all.filter(m=>predicate(m.placed.find(p=>p.id===anchor),m));
  const distinct=new Set(valid.map(m=>JSON.stringify(m.placed.map(p=>[p.id,p.at,p.up,p.rot]))));
  if(distinct.size!==1)throw Object.assign(new Error(id+': expected one manual-consistent rigid pose; found '+distinct.size+' among '+all.length),{partialModel:b.model()});
  const m=valid[0];b.importSubmodel(sub,{id,prefix:'',on:parent,anchor,stud:m.stud,anchorReceptor:m.anchorReceptor,rot:m.rot,step});
  receipts.push({id,step,parent,anchor,stud:m.stud,anchorReceptor:m.anchorReceptor,rot:m.rot,poses:distinct.size,parts:sub.parts.length});
 };
 add('dash','85984',72,15,top('roofRail1',2,{x:[3,4],z:[2,4]},270));
 if(throughStep>=21){const sub=buildRearBumper(catalog);const level=box(get('redKnob')).y1;mount(sub,'redKnob','rearBumper','rear-bumper',21,(p,m)=>p.up==='+x'&&partConnectors(p,catalog.parts[p.part]).studs.filter(s=>s.kind==='side').every(s=>s.dir==='+y'&&near(s.pos[1],level))&&near((m.worldBBox.z0+m.worldBBox.z1)/2,3));}
 if(throughStep>=27)mount(buildRearBody(catalog),'rearBumper','cowl','rear-body',27,p=>p.up==='+y'&&p.rot===90&&near(p.at[0],9)&&near(p.at[2],0));
 add('roofTile1','4162',15,28,top('police1',4,{x:[2,10],z:[5,6]},0));
 add('roofTile2','4162',15,28,top('police2',4,{x:[2,10],z:[0,1]},0));
 add('windBase','3023b',272,29,top('redDeck2',2,{x:[1,2],z:[2,4]},90));
 add('windshield','57783',43,29,top('roofRail1',2,{x:[2,5],z:[1,5]},270));
 if(throughStep>=38){const level=box(get('snotBrick')).y1;mount(buildFrontBumper(catalog),'snotBrick','frontBumper','front-bumper',38,(p,m)=>p.up==='-x'&&partConnectors(p,catalog.parts[p.part]).studs.filter(s=>s.kind==='side').every(s=>s.dir==='+y'&&near(s.pos[1],level))&&near((m.worldBBox.z0+m.worldBBox.z1)/2,3));}
 add('hood','93606',15,39,{parents:['frontBumper','redDeck2','windBase'],requireStudKinds:['side','top'],requireReceptorKinds:['antistud'],minEngaged:2,up:'+y',rot:270,region:{x:[-2,2],z:[2,4]}});
 if(throughStep>=39)assertSupports('hood',['frontBumper','redDeck2','windBase'],6);
 bridge('cornerNear',40,['arch1','snotBrick'],{x:[0,2],z:[0,2]},0);
 bridge('cornerFar',40,['arch2','snotBrick'],{x:[0,2],z:[4,6]},270);
 add('cornerTileNear','27263',15,41,top('arch1',3,{x:[1,3],z:[0,2]},180));
 add('cornerTileFar','27263',15,41,top('arch2',3,{x:[1,3],z:[4,6]},90));
 add('curveNearInner','29119',15,42,top('cornerNear',1,{x:[0,2],z:[1,2]},90));
 add('curveNearOuter','29120',15,42,top('cornerNear',1,{x:[0,2],z:[0,1]},90));
 add('curveFarInner','29120',15,42,top('cornerFar',1,{x:[0,2],z:[4,5]},90));
 add('curveFarOuter','29119',15,42,top('cornerFar',1,{x:[0,2],z:[5,6]},90));
 add('roof','98281',15,43,top('windshield',2,{x:[4,10],z:[1,5]},90));
 add('lightbar','2431',33,44,top('roof',2,{x:[4,10],z:[1,5]},90));
 if(throughStep>=45)for(const [axle,tag]of [['axleFront','F'],['axleRear','R']])for(const pin of partConnectors(get(axle),catalog.parts['18892']).studs.filter(s=>s.kind==='pin')){
  const rim='rim'+tag+pin.index;
  const outsideNear=pin.pos[2]<3;
  add(rim,'11208',71,45,{parent:axle,requireStudKinds:['pin'],requireReceptorKinds:['axle'],minEngaged:1,up:outsideNear?'-y':'+y',rot:0,region:{x:[pin.pos[0]-1,pin.pos[0]+1],z:outsideNear?[-2,1]:[5,8]}});
  const rb=box(get(rim));if(((rb.z0+rb.z1)/2<3)!==outsideNear)throw new Error(rim+': rim exterior must face away from the vehicle center');
  add('tyre'+tag+pin.index,'11209',0,45,{parent:rim,requireStudKinds:['rim'],requireReceptorKinds:['tyre'],minEngaged:1});
 }
 return {mounts:receipts,supports:supportReceipts};
}
