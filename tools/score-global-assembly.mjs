#!/usr/bin/env node
const finite=(x)=>typeof x==='number'&&Number.isFinite(x);
const rec=x=>x&&typeof x==='object'&&!Array.isArray(x);
const fail=(msg)=>{throw new TypeError(msg)};
function validatePart(p,label){if(!rec(p))fail(`${label} 必须是对象`);if(typeof p.partNo!=='string'||!p.partNo)fail(`${label}.partNo 非法`);if(!Number.isInteger(p.color)||p.color<0)fail(`${label}.color 非法`);if(!Array.isArray(p.at)||p.at.length!==3||p.at.some(x=>!finite(x)))fail(`${label}.at 非法`);if(!Number.isInteger(p.rot)||!Number.isFinite(p.rot)||p.rot%90!==0)fail(`${label}.rot 非法`);if(typeof p.up!=='string'||!/^[-+][xyz]$/.test(p.up))fail(`${label}.up 非法`)}
const key=p=>JSON.stringify([p.partNo,p.color]);
const pos=(a,b)=>a.at.every((x,i)=>x===b.at[i]);
const ori=(a,b)=>a.rot===b.rot&&a.up===b.up;
function multiset(a,b,keyFn){const used=new Set(),matches=[];for(let i=0;i<a.length;i++){const j=b.findIndex((x,k)=>!used.has(k)&&keyFn(a[i],x));if(j>=0){used.add(j);matches.push([i,j])}}return matches}
function prf(tp,p,g){const precision=p?tp/p:(g?0:1),recall=g?tp/g:(p?0:1),f=precision+recall?2*precision*recall/(precision+recall):0;return +f.toFixed(4)}
export function scoreGlobalAssembly({truth,baseline,proposed}) { if(!Array.isArray(truth)||!Array.isArray(baseline)||!Array.isArray(proposed))fail('truth/baseline/proposed 必须是数组'); [...truth,...baseline,...proposed].forEach((p,i)=>validatePart(p,`part[${i}]`)); const con=(x)=>x===undefined?[]:x; for(const [n,v] of [['truth',truth],['baseline',baseline],['proposed',proposed]]) { if(v.connections!==undefined&&!Array.isArray(v.connections))fail(`${n}.connections 非法`) }
 const pm=multiset(proposed,truth,(a,b)=>key(a)===key(b)); const bm=multiset(baseline,truth,(a,b)=>key(a)===key(b)); const missing=truth.filter((_,j)=>!pm.some(([,k])=>k===j)).map(x=>key(x)); const extra=proposed.filter((_,i)=>!pm.some(([k])=>k===i)).map(x=>key(x)); const posN=pm.filter(([i,j])=>pos(proposed[i],truth[j])).length, oriN=pm.filter(([i,j])=>ori(proposed[i],truth[j])).length;
 const edges=(v)=>new Set(con(v.connections).map(e=>JSON.stringify(e))); const pe=edges(proposed),te=edges(truth); let ctp=0;for(const e of pe)if(te.has(e))ctp++;
 return {partF1:prf(pm.length,proposed.length,truth.length),positionAccuracy:truth.length?+(posN/truth.length).toFixed(4): (proposed.length?0:1),orientationAccuracy:truth.length?+(oriN/truth.length).toFixed(4):(proposed.length?0:1),connectionF1:prf(ctp,pe.size,te.size),missing,extra,diagnostics:{baselinePartF1:prf(bm.length,baseline.length,truth.length),truthCount:truth.length,baselineCount:baseline.length,proposedCount:proposed.length,matchedParts:pm.length,matchedPositions:posN,matchedOrientations:oriN,matchedConnections:ctp}};
}
export default scoreGlobalAssembly;
