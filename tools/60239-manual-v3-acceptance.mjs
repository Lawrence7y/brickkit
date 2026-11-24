import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {validate,partBoxes,partConnectors} from '../src/core/core.js';
import {mergeCatalogParts} from '../src/core/core.js';
const ROOT=fileURLToPath(new URL('../',import.meta.url));
export function loadCatalog(){const json=f=>JSON.parse(fs.readFileSync(path.join(ROOT,f),'utf8'));const curated=json('catalog/parts.json'),extended=json('catalog/parts-ldraw.json'),colors=json('catalog/colors.json');return {parts:mergeCatalogParts(extended.parts,curated.parts),colors:colors.colors??colors};}

// Independent oracle transcribed from official pages 05..15, not generator receipts.
const OFFICIAL=[
 [1,'28324',15,1],[2,'3710',272,2],[3,'3021',4,1],[3,'3023b',272,1],
 [4,'52107',4,1],[5,'73081',14,1],[5,'2432',14,1],[6,'3002',19,1],[6,'30414',71,1],
 [7,'22889',1,2],[8,'18892',0,2],[9,'3021',4,1],[10,'15207',72,2],
 [11,'3010',1,1],[12,'3010',1,1],[13,'3666',1,2],[14,'50745',15,4]
];
const average=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const near=(a,b)=>Math.abs(a-b)<1e-6;
export function verifyPrefix(model,catalog,{throughStep=14}={}){
 const findings=[];
 const check=(code,pass,detail)=>{if(!pass)findings.push({code,detail});};
 const parts=model.parts||[];
 const instances=(id,color)=>parts.filter(p=>String(p.part)===id&&(color===undefined||p.color===color));
 const expected=new Map();for(const [s,id,c,n]of OFFICIAL)if(s<=throughStep)expected.set(id+'|'+c,(expected.get(id+'|'+c)||0)+n);
 const actual=new Map();for(const p of parts){const k=p.part+'|'+p.color;actual.set(k,(actual.get(k)||0)+1);}
 const inventoryDiff=[...new Set([...expected.keys(),...actual.keys()])].map(k=>({key:k,expected:expected.get(k)||0,actual:actual.get(k)||0})).filter(x=>x.actual!==x.expected);
 check('prefix-inventory',inventoryDiff.length===0,inventoryDiff);
 check('collision-exemptions',!(model.meta?.allowCollision?.length),model.meta?.allowCollision??[]);
 const chassis=instances('28324')[0];
 const bounds=p=>{const bs=partBoxes(p,catalog.parts[p.part]);return {x0:Math.min(...bs.map(b=>b.x0)),x1:Math.max(...bs.map(b=>b.x1)),z0:Math.min(...bs.map(b=>b.z0)),z1:Math.max(...bs.map(b=>b.z1)),y0:Math.min(...bs.map(b=>b.y0)),y1:Math.max(...bs.map(b=>b.y1))};};
 const center=p=>{const b=bounds(p);return [(b.x0+b.x1)/2,(b.y0+b.y1)/2,(b.z0+b.z1)/2];};
 let plateEvidence=null,axleEvidence=null,archEvidence=null;
 if(chassis&&throughStep>=3){
  const reds=instances('3021',4).filter(p=>(p.step??Infinity)<=3);
  // Some builders only assign step via steps[]: preserve explicit absence as missing evidence.
  const red=reds[0]??(throughStep<9?instances('3021',4)[0]:null);
  const blue=instances('3023b',272)[0];
  check('s3-plate-identities',!!red&&!!blue,{red:red?.id,blue:blue?.id});
  if(red&&blue){
   const cs=[center(red),center(blue)];const cb=bounds(chassis);const c0=(cb.x0+cb.x1)/2;
   const bottom=partConnectors(chassis,catalog.parts[chassis.part]).receptors.filter(r=>r.kind==='antistud'&&r.dir==='+y');
   for(const p of [red,blue]){
    check('s3-underside',p.snap?.on===chassis.id&&p.snap?.under===true,{id:p.id,snap:p.snap,at:p.at});
    const studs=partConnectors(p,catalog.parts[p.part]).studs.filter(s=>s.kind==='top');
    const matching=studs.filter(s=>s.dir==='+y'&&bottom.some(r=>s.pos.every((v,i)=>near(v,r.pos[i]))));
    const box=bounds(p);
    check('s3-geometric-interface',p.up==='+y'&&near(box.y1-box.y0,1)&&matching.length>=(p.part==='3021'?4:2),{id:p.id,matched:matching.length,up:p.up,bounds:box});
   }
   check('s3-opposite-ends',(cs[0][0]-c0)*(cs[1][0]-c0)<0&&Math.abs(cs[0][0]-cs[1][0])>=8,{centers:cs,midX:c0});
   plateEvidence={red:{id:red.id,at:red.at,snap:red.snap},blue:{id:blue.id,at:blue.at,snap:blue.snap},centers:cs};
  }
 }
 if(chassis&&throughStep>=4){const knob=instances('52107',4)[0];check('s4-parent-chassis',!!knob&&knob.snap?.on===chassis.id&&!knob.snap?.under,{id:knob?.id,snap:knob?.snap});}
 if(chassis&&throughStep>=9){
  const second=instances('3021',4).find(p=>p.step===9);
  const sand=instances('3002',19)[0];
  check('s9-front-red-plate',!!second&&!!sand&&second.snap?.on===sand.id&&center(second)[0]<center(chassis)[0]&&near(bounds(second).y0,bounds(sand).y1),{id:second?.id,snap:second?.snap,at:second?.at});
 }
 if(chassis&&throughStep>=8){
  const axles=instances('18892');const cb=bounds(chassis);const midX=(cb.x0+cb.x1)/2,midZ=(cb.z0+cb.z1)/2;
  axleEvidence=axles.map(p=>({id:p.id,at:p.at,up:p.up,center:center(p),pins:partConnectors(p,catalog.parts[p.part]).studs.filter(s=>s.kind==='pin')}));
  check('s8-two-axles',axles.length===2,{count:axles.length});
  if(axles.length===2){
   const [a,b]=axleEvidence;
   check('s8-axle-level',near(a.pins[0]?.pos[1]??Infinity,b.pins[0]?.pos[1]??-Infinity),axleEvidence);
   check('s8-symmetry',near(a.center[0]+b.center[0],2*midX)&&near(a.center[2],midZ)&&near(b.center[2],midZ),{axleEvidence,midX,midZ});
   check('s8-pin-axis',axleEvidence.every(a=>a.pins.length===2&&a.pins.every(p=>p.axis==='z')),axleEvidence);
  }
 }
 if(chassis&&throughStep>=14){
  const arches=instances('50745');const cb=bounds(chassis);const midX=(cb.x0+cb.x1)/2,midZ=(cb.z0+cb.z1)/2;
  archEvidence=arches.map(p=>{const studs=partConnectors(p,catalog.parts[p.part]).studs.filter(s=>s.kind==='top');return {id:p.id,at:p.at,up:p.up,studDirs:studs.map(s=>s.dir),studCenter:studs.length?[0,1,2].map(i=>average(studs.map(s=>s.pos[i]))):null};});
  check('s14-four-arches',arches.length===4,{count:arches.length});
  check('s14-upright',archEvidence.every(p=>p.studDirs.length===4&&p.studDirs.every(d=>d==='+y')),archEvidence);
  const quadrants=new Set(archEvidence.filter(a=>a.studCenter).map(a=>(a.studCenter[0]<midX?'L':'R')+(a.studCenter[2]<midZ?'N':'F')));
  check('s14-four-corners',quadrants.size===4,{quadrants:[...quadrants],archEvidence});
  if(archEvidence.length===4)check('s14-arch-level',archEvidence.every(a=>near(a.studCenter?.[1]??Infinity,archEvidence[0].studCenter?.[1]??-Infinity)),archEvidence);
 }
 const v=validate(model,catalog,{seamAudit:true,motionAudit:true,assemblyAudit:true});
 check('physical-validation',v.ok&&v.errors.length===0&&v.warnings.length===0,{ok:v.ok,errors:v.errors,warnings:v.warnings});
 return {ok:findings.length===0,throughStep,expectedParts:[...expected.values()].reduce((a,b)=>a+b,0),actualParts:parts.length,findings,evidence:{plateEvidence,axleEvidence,archEvidence},validation:v};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const modelPath=process.argv[2];if(!modelPath)throw new Error('Usage: node verify-prefix.mjs MODEL [THROUGH_STEP] [REPORT]');
 const report=verifyPrefix(JSON.parse(fs.readFileSync(modelPath,'utf8')),loadCatalog(),{throughStep:Number(process.argv[3]??14)});
 if(process.argv[4])fs.writeFileSync(process.argv[4],JSON.stringify(report,null,2));
 console.log(JSON.stringify({ok:report.ok,throughStep:report.throughStep,expectedParts:report.expectedParts,actualParts:report.actualParts,findings:report.findings.map(f=>f.code)},null,2));process.exitCode=report.ok?0:1;
}
