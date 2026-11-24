// Official standalone rear bumper, steps16..20; mounted as one rigid group in21.
import {createBuilder} from '../src/core/builder.js';
import {applyStrictPlacement} from '../src/core/interface-contract.js';
export function buildRearBumper(catalog){
 const b=createBuilder({catalog,meta:{name:'60239 rear bumper, official steps16..20',front:'-z'}});
 b.add('87609',15,{id:'rearBumper',at:[0,0,0],step:16,status:'inferred'});
 const add=(id,part,color,step,region,rot,minEngaged=2,under=false)=>{
  const r=applyStrictPlacement(b,catalog,part,color,{parent:'rearBumper',under,requireStudKinds:['top'],requireReceptorKinds:['antistud'],minEngaged,up:'+y',rot,region},{id,step,note:'Official p16..18 local subassembly; solved interface coordinates',evidence:['page-'+(step<=17?'16':step<=19?'17':'18')],status:'inferred'});
  if(!r.ok)throw new Error(id+': '+JSON.stringify(r));return r;
 };
 add('rearLift1','3023b',15,17,{x:[0,1],z:[0,2]},90,2,true);
 add('rearLift2','3023b',15,17,{x:[5,6],z:[0,2]},90,2,true);
 add('tailLightL','54200',36,18,{x:[0,1],z:[1,2]},0,1);
 add('tailLightR','54200',36,18,{x:[5,6],z:[1,2]},0,1);
 add('tailSlopeL','85984',15,19,{x:[0,2],z:[0,1]},0,2);
 add('tailSlopeR','85984',15,19,{x:[4,6],z:[0,1]},0,2);
 add('rearHandle','35480',71,19,{x:[2,4],z:[0,1]},0,2);
 add('rearPlate','2431',15,20,{x:[1,5],z:[1,2]},0,4);
 return b.model();
}
