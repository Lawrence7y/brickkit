import { partBoxes, partConnectors, lockingClutchStats, validate, partsConnected } from '../core.js';
import { auditHingeCompatibility, partPairs } from './hinge.js';
import { buildPartToRestMap, transformConnectors } from '../geom/angled-subassembly.js';
import { matchMechAxis } from '../collision/sweep.js';

export function verifyMotion(model,catalog,baseline) {
  const trial=structuredClone(model), groups=trial.subassemblies??[];
  const proof={ok:false,groups:[],samples:0};
  if (!groups.length) return {...proof,ok:true};
  const active=new Set([...groups,...(trial.mechanisms??[])].flatMap(g=>g.parts));
  const fixed=trial.parts.filter(p=>!active.has(p.id));
  const conn=new Map(trial.parts.map(p=>[p.id,partConnectors(p,catalog.parts[p.part])]));
  const floor=p=>Math.min(...partBoxes(p,catalog.parts[p.part]).map(b=>b.y0));
  const ground=Math.min(...fixed.map(floor));
  const rigid=(a,b)=>lockingClutchStats(conn.get(a),conn.get(b)).antistudPairs>0;
  function path(start,exclude) {
    const queue=[[start]], seen=new Set([exclude,start]);
    for (const route of queue) {
      const id=route.at(-1);
      if (floor(fixed.find(p=>p.id===id))===ground) return route;
      for (const q of fixed) if (!seen.has(q.id) && rigid(id,q.id)) { seen.add(q.id); queue.push([...route,q.id]); }
    }
  }
  const pairs=[...partPairs(trial,catalog)].filter(p=>p.rawMatch && p.family.state==='compatible');
  for (const g of groups) {
    if (!Number.isFinite(g.restAngle) || !g.axis || !g.pivot) return proof;
    const edges=[];
    for (const p of pairs) {
      const [a,b]=g.parts.includes(p.a.id)?[p.a,p.b]:[p.b,p.a];
      if (!g.parts.includes(a.id) || active.has(b.id)) continue;
      const ax=matchMechAxis(g.pivot,g.axis,{pivot:p.bar.pos,axis:p.bar.axis});
      if (!ax.parallel || ax.dist>1e-6) return proof;
      edges.push({moving:a.id,fixed:b.id,center:p.bar.pos});
    }
    if (edges.length!==2 || new Set(edges.flatMap(e=>[e.moving,e.fixed])).size!==4 || edges[0].center.every((v,i)=>Math.abs(v-edges[1].center[i])<1e-6)) return proof;
    for (const [i,e] of edges.entries()) {
      e.path=path(e.fixed,edges[1-i].fixed);
      e.payload=g.parts.filter(id=>!edges.some(o=>o.moving===id) && rigid(id,e.moving));
      if (!e.path || !e.payload.length) return proof;
    }
    const angles=new Set();
    for (const range of [[0,g.restAngle],...(g.range===undefined?[]:[g.range])]) {
      if (!Array.isArray(range)||range.length!==2||!range.every(Number.isFinite)) return proof;
      const [lo,hi]=range,n=Math.max(1,Math.ceil(Math.abs(hi-lo)/5));
      if (n>144) return proof;
      for (let i=0;i<=n;i++) angles.add(lo+(hi-lo)*i/n);
    }
    proof.groups.push({id:g.id,edges,angles:[...angles],rest:g.restAngle});
  }
  function check() {
    if (++proof.samples>512) return false;
    const result=validate(trial,catalog,{seamAudit:true,motionAudit:true});
    const hinge=auditHingeCompatibility(trial,catalog);
    if (result.errors.length || hinge.errors.length || hinge.warnings.length || result.stats.connectedComponents!==1 || result.warnings.some(w=>!baseline.warnings.some(b=>b.code===w.code && b.msg===w.msg))) return false;
    const map=buildPartToRestMap(trial);
    const at=id=>transformConnectors(conn.get(id),map.get(id));
    for (const [i,g] of groups.entries()) {
      let matches=0;
      for (const p of trial.parts.filter(p=>g.parts.includes(p.id))) for (const q of trial.parts) {
        if (g.parts.includes(q.id)) continue;
        const a=at(p.id),b=at(q.id);
        if (!partsConnected(p,catalog.parts[p.part],q,catalog.parts[q.part],a,b)) continue;
        if (lockingClutchStats(a,b).lockingClutches || !proof.groups[i].edges.some(e=>e.moving===p.id && e.fixed===q.id)) return false;
        matches++;
      }
      if (matches!==2) return false;
    }
    return true;
  }
  for (const [i,g] of groups.entries()) {
    for (const angle of proof.groups[i].angles) {g.restAngle=angle;if (!check()) return proof;}
    g.restAngle=proof.groups[i].rest;
  }
  const n=Math.max(1,...groups.map(g=>Math.ceil(Math.abs(g.restAngle)/5)));
  for (let j=0;j<=n;j++) {
    groups.forEach((g,i)=>{g.restAngle=proof.groups[i].rest*j/n;});
    if (!check()) return proof;
  }
  proof.ok=true;return proof;
}
