// Ground contact is an independently checked constraint, never a coordinate exemption.
export function verifyGroundSupports(model,cat,{partBoxes,wheelCylinder,wheelGroundFindings,PLATE}){
 const declarations=model.groundSupports;
 const result={validIds:new Set(),errors:[],info:[]};
 if(declarations===undefined)return result;
 const fail=(id,msg)=>result.errors.push({code:'ground-support',msg,parts:id?[id]:[]});
 if(!Array.isArray(declarations)){fail(null,'groundSupports must be an array');return result;}
 const eligible=(model.parts||[]).filter(p=>p&&cat.parts[p.part]&&Array.isArray(p.at)&&p.at.length===3&&p.at.every(Number.isFinite));
 const byId=new Map(eligible.map(p=>[p.id,p]));
 const tyres=eligible.filter(p=>cat.parts[p.part].wheel?.role==='tyre');
 const tyreIds=tyres.map(p=>p.id).sort();
 let contact=null;
 try{
  const wheels=eligible.filter(p=>cat.parts[p.part].wheel).map(p=>({p,def:cat.parts[p.part]}));
  const other=eligible.filter(p=>!cat.parts[p.part].wheel).flatMap(p=>partBoxes(p,cat.parts[p.part]));
  const chassisY=other.length?Math.min(...other.map(b=>b.y0)):null;
  if(wheels.length)contact=wheelGroundFindings(wheels,chassisY,{wheelCylinder,PLATE});
 }catch(error){fail(null,'Ground geometry could not be evaluated: '+error.message);return result;}
 const seen=new Set();
 for(const declaration of declarations){
  const id=declaration?.part,p=byId.get(id),refs=declaration?.sourceWheels;
  if(typeof id!=='string'||seen.has(id)||!p||p.snap||p.mount){fail(id,'Ground declaration must name one unique independent root');continue;}
  seen.add(id);
  if(!tyres.length||!Array.isArray(refs)||refs.length!==new Set(refs).size||JSON.stringify([...refs].sort())!==JSON.stringify(tyreIds)){
   fail(id,'Ground evidence must reference every actual tyre exactly once');continue;
  }
  if(!contact||!contact.coplanar||contact.chassisDrags||contact.groundedIds.length!==tyres.length||!Number.isFinite(contact.groundY)){
   fail(id,'Referenced tyres do not establish one grounded contact plane');continue;
  }
  if(!Number.isFinite(declaration.planeY)||Math.abs(declaration.planeY-contact.groundY)>1e-6){fail(id,'Declared ground height differs from the measured tyre contact plane');continue;}
  const boxes=partBoxes(p,cat.parts[p.part]),bottom=boxes.length?Math.min(...boxes.map(b=>b.y0)):NaN;
  if(!Number.isInteger(p.at[0])||!Number.isInteger(p.at[2])||!Number.isFinite(bottom)||Math.abs(bottom-contact.groundY)>1e-6){
   fail(id,'Independent root does not physically touch the measured ground plane');continue;
  }
  result.validIds.add(id);
  result.info.push({code:'ground-support',parts:[id],msg:'Root contact verified against all tyre cylinders',planeY:contact.groundY,contactY:bottom,sourceWheels:[...refs]});
 }
 return result;
}
