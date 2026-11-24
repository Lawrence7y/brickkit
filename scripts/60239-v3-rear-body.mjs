import {createBuilder} from '../src/core/builder.js';
import {applyStrictPlacement} from '../src/core/interface-contract.js';
export function buildRearBody(catalog){
 const b=createBuilder({catalog,meta:{name:'60239 rear body, official steps22..26',front:'-x'}});
 b.add('32059',1,{id:'cowl',at:[0,0,0],rot:90,step:22});
 const add=(id,part,color,step,parent,region,rot,minEngaged=2)=>{
  const r=applyStrictPlacement(b,catalog,part,color,{parent,requireStudKinds:['top'],requireReceptorKinds:['antistud'],minEngaged,up:'+y',rot,region},{id,step,evidence:['page-'+({23:'19',24:'20',25:'20',26:'21'}[step])],note:'Official standalone rear-body subassembly; inferred grid, snap solved'});
  if(!r.ok)throw new Error(id+': '+JSON.stringify(r));return r;
 };
 add('jumperL','34103',0,23,'cowl',{x:[1,4],z:[2,3]},0);
 add('jumperR','34103',0,23,'cowl',{x:[1,4],z:[3,4]},0);
 add('wingL','43723a',15,24,'cowl',{x:[1,4],z:[0,2]},90,3);
 add('wingR','43722a',15,24,'cowl',{x:[1,4],z:[4,6]},90,3);
 add('wingBase1','3023b',15,24,'cowl',{x:[-1,1],z:[1,2]},0,1);
 add('wingBase2','3023b',15,24,'cowl',{x:[-1,1],z:[4,5]},0,1);
 add('rearWindow','47456',0,25,'jumperL',{x:[0.5,4.5],z:[2,4]},90,2);
 add('rearGlass','3069b',43,25,'rearWindow',{x:[-1,4.5],z:[2,4]},90,2);
 add('rearSlope1','60477',15,26,'wingBase1',{x:[0,4],z:[1,2]},90,1);
 add('rearSlope2','60477',15,26,'wingBase2',{x:[0,4],z:[4,5]},90,1);
 return b.model();
}
