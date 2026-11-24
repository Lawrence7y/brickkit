import {createBuilder} from '../src/core/builder.js';
import {applyStrictPlacement} from '../src/core/interface-contract.js';
export function buildFrontBumper(catalog){
 const b=createBuilder({catalog,meta:{name:'60239 front bumper, official steps30..37',front:'-z'}});
 b.add('87609',15,{id:'frontBumper',at:[0,0,0],step:30,status:'inferred'});
 const add=(id,part,color,step,parent,region,rot,minEngaged=2,under=false)=>{
  const r=applyStrictPlacement(b,catalog,part,color,{parent,under,requireStudKinds:['top'],requireReceptorKinds:['antistud'],minEngaged,up:'+y',rot,region},{id,step,evidence:['page-'+(step<=31?'23':step<=33?'24':step<=35?'25':'26')],note:'Official standalone front bumper; snap-solved grid'});
  if(!r.ok)throw Object.assign(new Error(id+': '+JSON.stringify(r)),{partialModel:b.model(),placementResult:r});return r;
 };
 add('frontLift1','3023b',15,31,'frontBumper',{x:[0,1],z:[0,2]},90,2,true);
 add('frontLift2','3023b',15,31,'frontBumper',{x:[5,6],z:[0,2]},90,2,true);
 add('frontRail','3710',272,32,'frontBumper',{x:[1,5],z:[0,1]},0,4);
 add('lampWL','54200',15,33,'frontBumper',{x:[0,1],z:[0,1]},0,1);
 add('lampWR','54200',15,33,'frontBumper',{x:[5,6],z:[0,1]},0,1);
 add('lampTL','54200',47,33,'frontBumper',{x:[0,1],z:[1,2]},0,1);
 add('lampTR','54200',47,33,'frontBumper',{x:[5,6],z:[1,2]},0,1);
 add('frontFace','3020',71,34,'frontRail',{x:[1,5],z:[0,2]},0,4);
 add('nosePlate','3023b',272,35,'frontFace',{x:[2,4],z:[1,2]},0,2);
 add('headlampL','98138',33,35,'frontFace',{x:[1,2],z:[1,2]},0,1);
 add('headlampR','98138',33,35,'frontFace',{x:[4,5],z:[1,2]},0,1);
 add('grille','2412a',0,36,'nosePlate',{x:[2,4],z:[1,2]},0,2);
 add('noseBow','93273',15,36,'frontFace',{x:[1,5],z:[0,1]},90,2);
 return b.model();
}
