import { partBoxes, unionBox, partConnectors, connectorPairMatches, validate } from '../core.js';
import { touchingSeamPairs, verticalThroughSeams } from '../audit/seam-core.js';
import { isPlainRectangleDefinition } from './seam.js';
import { auditHingeCompatibility } from './hinge.js';
import { verifyMotion } from './outer-bridge-motion.js';

const options = { seamAudit:true, motionAudit:true };
const index = axis => axis === 'x' ? 0 : 2;
const other = axis => axis === 'x' ? 'z' : 'x';
const origin = (axis,k,y,u) => axis === 'x' ? [k,y,u] : [u,y,k];
const same = (a,b) => Math.abs(a-b)<1e-6;
const box = (p,c) => unionBox(partBoxes(p,c.parts[p.part]));
const ports = (p,c) => partConnectors(p,c.parts[p.part]);
const plain = p => Object.keys(p).every(k=>['part','color','step','id','at','rot','up','snot'].includes(k));
const references = (o,id) => o === id || (o && typeof o === 'object' && (Object.hasOwn(o,id) || Object.values(o).some(v=>references(v,id))));
const fail = reason => { throw new RangeError(reason); };
function mates(a,b,c) {
  const studs = ports(a,c).studs, holes = ports(b,c).receptors;
  return studs.filter(s=>['side','top'].includes(s.kind) && holes.some(h=>h.kind==='antistud' && connectorPairMatches(s,h))).map(s=>s.pos);
}
function geometry(m,c) {
  const entries = m.parts.map(p=>({id:p.id,up:p.up??'+y',box:box(p,c)}));
  const pairs = touchingSeamPairs(entries);
  return verticalThroughSeams(entries,pairs,{groundY:Math.min(...entries.map(e=>e.box.y0))});
}
const issue = w => JSON.stringify([w.code,[...(w.parts??[])].sort(),w.msg]);
export function auditOuterBridge(model,catalog) {
  const result = validate(model,catalog,options);
  return { errors:result.errors, warnings:result.warnings, components:result.stats.connectedComponents,
    hinge:auditHingeCompatibility(model,catalog), seams:geometry(model,catalog) };
}
function unchangedIssues(before,after) {
  if (after.errors.length || after.components!==1 || after.hinge.errors.length || after.hinge.warnings.length) return false;
  const old = before.warnings.map(issue);
  for (const w of after.warnings) if (w.code!=='vertical-through-seam') {
    const i = old.indexOf(issue(w)); if (i<0) return false;
    old.splice(i,1);
  }
  return after.seams.every(s=>before.seams.some(t=>s.axis===t.axis && same(s.k,t.k) && same(s.y0,t.y0) && same(s.y1,t.y1)));
}

// Recognize by mating surface, not by wall coordinates or part numbers.
function wall(seam,model,c) {
  const {axis,k,y0,y1} = seam, u = other(axis);
  const pieces = model.parts.filter(p=>seam.parts.includes(p.id));
  const panel = pieces.find(p=>p.up?.endsWith(axis) && same(box(p,c).y0,y0) && isPlainRectangleDefinition(c.parts[p.part]));
  if (!panel) return;
  const sign = panel.up[0]==='+'?1:-1;
  const seat = sign>0?axis+'1':axis+'0';
  const blocks = pieces.filter(p=>c.parts[p.part].kind==='snot' && (p.up??'+y')==='+y' && same(box(p,c)[seat],k) && same(box(p,c).y0,y0) && mates(p,panel,c).length>=2);
  if (!blocks.length || blocks.some(p=>c.parts[p.part].h!==5 || !same(box(p,c)[u+'1']-box(p,c)[u+'0'],2) || !same(box(p,c)[axis+'1']-box(p,c)[axis+'0'],1))) return;
  const top = pieces.find(p=>p.up===panel.up && isPlainRectangleDefinition(c.parts[p.part]) && same(box(p,c).y1,y1) && p!==panel);
  const width = box(panel,c)[u+'1']-box(panel,c)[u+'0'];
  if (!same(width,blocks.length*2)) return;
  return {axis,k,y0,y1,sign,panel,blocks,top,width,u,seat};
}

function build(input,c,walls,locked) {
  const m = structuredClone(input), ids = new Map(m.parts.map(p=>[p.id,p]));
  const parts = Object.entries(c.parts).filter(([,d])=>d.checked);
  const proof = [], changes = new Set(), caps = new Map();
  function edit(p) {
    if (!p || !plain(p) || locked.has(p.id) || references({...input,parts:undefined},p.id)
      || input.parts.some(q=>q.id!==p.id && references(q,p.id))) fail('locked-or-referenced:'+p?.id);
    changes.add(p.id);
    return ids.get(p.id);
  }
  function add(template) {
    const p = structuredClone(template);
    let i=1;
    while (ids.has(`${template.id}-tie-${i}`)) i++;
    p.id=`${template.id}-tie-${i}`;
    ids.set(p.id,p); m.parts.push(p); changes.add(p.id);
    return p;
  }
  function rect(p,kind,axis,depth,width,at) {
    const sizes = axis==='x'?[depth,width]:[width,depth];
    for (const [part,d] of parts) {
      if (d.kind!==kind || !(kind==='tile' ? d.h===1 && !d.boxes && !d.hollow && /^Tile \d+ x \d+$/.test(d.name) : isPlainRectangleDefinition(d))) continue;
      for (const rot of [0,90]) if (sizes.every((v,i)=>v===d.size[rot?1-i:i])) {
        Object.assign(p,{part,rot,at}); delete p.up; delete p.snot; return p;
      }
    }
    fail('no-rectangle:'+sizes.join('x'));
  }
  function edge(a,b,min=2) {
    const points=mates(a,b,c);
    if (points.length<min) fail(`missing-clutch:${a.id}:${b.id}`);
    if ((a.step??1)>(b.step??1)) fail('step-order:'+a.id);
    return {from:a.id,to:b.id,points};
  }
  // Each original endpoint plate is expanded once, including both opposing faces.
  function extend(w,above) {
    const {axis,k,y0,y1,seat,blocks,sign,u}=w;
    const p=input.parts.find(q=>(q.up??'+y')==='+y' && isPlainRectangleDefinition(c.parts[q.part]) && c.parts[q.part].h===1
      && same(box(q,c)[above?'y0':'y1'],above?y1:y0) && same(box(q,c)[seat],k)
      && blocks.every(b=>box(q,c)[u+'0']<=box(b,c)[u+'0'] && box(q,c)[u+'1']>=box(b,c)[u+'1']));
    if (!p) fail('no-endpoint-plate');
    const cap=edit(p), b=box(cap,c);
    if (caps.has(p.id) && caps.get(p.id)!==axis) fail('shared-cross-axis-cap');
    caps.set(p.id,axis);
    // Defer dimension lookup until both sides have been collected.
    return {p:cap,axis,sign,k,b};
  }
  const ends=walls.map(w=>extend(w,Boolean(w.top && w.width===2)));
  for (const [id,axis] of caps) {
    const p=ids.get(id), b=box(p,c), u=other(axis);
    const sides = ends.filter(e=>e.p===p);
    const lo=b[axis+'0']-Number(sides.some(e=>e.sign<0));
    rect(p,'plate',axis,b[axis+'1']-b[axis+'0']+sides.length,b[u+'1']-b[u+'0'],origin(axis,lo,b.y0,b[u+'0']));
  }
  for (const [i,w] of walls.entries()) {
    const {axis,k,y0,y1,sign,panel,blocks,top,width,u}=w;
    const inside=k-Math.max(0,sign), outside=k+Math.min(0,sign), lo=k-1;
    const cap=ends[i].p, lower=[], upper=[];
    for (const old of blocks) {
      const start=box(old,c)[u+'0'], at=(d,y)=>origin(axis,d,y,start);
      const foot=rect(edit(old),'brick',axis,2,2,at(lo,y0));
      const tie=rect(add(old),'plate',axis,2,2,at(lo,y0+3));
      const inner=rect(add(old),'plate',axis,1,2,at(inside,y0+4));
      const outer=rect(add(old),'tile',axis,1,2,at(outside,y0+4));
      outer.color=panel.color;
      const support=m.parts.find(p=>p!==foot && same(box(p,c).y1,y0) && mates(p,foot,c).length>=2);
      if (!support) fail('no-grounded-bed');
      const bed=edge(support,foot), core=edge(tie,inner), face=edge(tie,outer);
      const next=input.parts.find(p=>same(box(p,c).y0,y0+5) && mates(inner,p,c).length>=2);
      if (!next) fail('lost-upper-wall-support');
      if (!top && !bed.points.some(v=>sign*(v[index(axis)]-k)>0)) fail('no-outside-bearing');
      lower.push({bed,through:edge(foot,tie,4),core,face,continuation:edge(inner,next)});
    }
    if (top && width===2) {
      const head=input.parts.find(p=>mates(p,top,c).length>=2 && same(box(p,c).y1,y1) && mates(p,cap,c).length>=2);
      if (!head || !plain(head) || locked.has(head.id)) fail('no-fixed-head');
      const adapter=add(top); adapter.step=head.step;
      const start=box(top,c)[u+'0'];
      let found=false;
      search: for (const [part,d] of parts) if (d.kind==='snot' && d.size.every(v=>v===2) && !d.hollow && !d.recessed) {
        for (const rot of [0,90,180,270]) {
          Object.assign(adapter,{part,rot});
          if (mates(head,adapter,c).length>=2 && mates(adapter,cap,c).length>=2) {found=true;break search;}
        }
      }
      if (!found) fail('no-upward-adapter');
      const finish=rect(edit(top),'tile',axis,1,width,origin(axis,outside,y1+1,start));
      upper.push(edge(head,cap),edge(head,adapter),edge(adapter,cap),edge(cap,finish));
      const middle=edit(panel);
      if (!same(box(panel,c).y1-y0,10)) fail('unsupported-side-span');
      rect(middle,'plate',axis,2,width,origin(axis,k,y0+5,start)); middle.up=panel.up;
      const middleSeat=input.parts.find(p=>mates(p,middle,c).length>=2);
      if (!middleSeat) fail('no-middle-seat');
      upper.push(edge(middleSeat,middle));
    } else if (!top && width===4 && same(box(panel,c).y1-y0,5)) {
      const skin=input.parts.find(p=>p.up===panel.up && mates(panel,p,c).length>=4 && plain(p));
      if (!skin) fail('no-skin');
      const bases=input.parts.filter(p=>p!==panel && p.up===panel.up && mates(p,skin,c).length>=2);
      const rail=input.parts.find(p=>p.up===panel.up && same(box(p,c).y0,y0+5) && same(box(p,c)[u+'0'],box(panel,c)[u+'0']) && same(box(p,c)[u+'1']-box(p,c)[u+'0'],width));
      if (!rail || bases.length!==2 || ![...bases,rail].every(p=>p.step===skin.step && p.step===panel.step)) fail('unsupported-rail');
      const bar=edit(rail), cover=edit(skin), face=edit(panel);
      const type=parts.find(([,d])=>d.kind==='brick' && isPlainRectangleDefinition(d) && d.size.every((v,j)=>v===c.parts[rail.part].size[j]));
      if (!type) fail('no-support-brick');
      bar.part=type[0];
      const depth=c.parts[bar.part].h;
      cover.at[index(axis)]=k; cover.snot=depth;
      const rise=box(bar,c).y1-box(cover,c).y1;
      cover.at[1]+=rise; face.at[1]+=rise; face.snot=depth+c.parts[cover.part].h;
      for (const old of bases.filter(p=>p!==rail)) {
        const trim=edit(old); trim.snot=cover.snot-c.parts[trim.part].h;
        upper.push(edge(trim,cover));
      }
      for (const b of blocks) {
        const next=input.parts.find(p=>same(box(p,c).y0,y0+5) && same(box(p,c)[u+'0'],box(b,c)[u+'0']) && mates(p,bar,c).length>=2);
        if (!next) fail('unsupported-side-rail');
        upper.push(edge(next,bar));
      }
      upper.push(edge(bar,cover,width),edge(cover,face));
    } else fail('unsupported-end');
    proof.push({axis,k,y0,y1,cap:cap.id,lower,upper});
  }
  // Preserve every stud or socket on an untouched neighbour, even when the
  // replacement changes the identity of the part on the other side.
  function boundary(model) {
    const connectors=model.parts.map(p=>[p,ports(p,c)]);
    const modified=connectors.filter(([p])=>changes.has(p.id));
    const keys=new Set();
    for (const [p,a] of connectors) if (!changes.has(p.id)) {
      for (const [,b] of modified) {
        for (const s of a.studs) if (b.receptors.some(r=>connectorPairMatches(s,r))) keys.add(`${p.id}/stud/${s.index}`);
        for (const r of a.receptors) if (b.studs.some(s=>connectorPairMatches(s,r))) keys.add(`${p.id}/socket/${r.index}`);
      }
    }
    return keys;
  }
  const before=boundary(input),after=boundary(m);
  const lost=[...before].filter(key=>!after.has(key));
  return {model:m,proof,changed:[...changes],boundary:{before:before.size,after:after.size,lost}};
}

export function repairOuterBridge(input,catalog,{allowExterior=false,lockedIds=[],maxEvaluations=12}={}) {
  if (!Number.isInteger(maxEvaluations) || maxEvaluations<0 || maxEvaluations>32) throw new RangeError('maxEvaluations must be 0..32');
  const before=auditOuterBridge(input,catalog), locked=new Set(lockedIds);
  const report={before,allowExterior,lockedIds,maxEvaluations,evaluations:0,rejections:[],status:'diagnostic'};
  if (allowExterior!==true || before.errors.length || before.components!==1) return {report};
  const walls=before.seams.map(s=>wall(s,input,catalog)).filter(Boolean).slice(0,8);
  const bundles=[walls,...['x','z'].map(axis=>walls.filter(w=>w.axis===axis)),...walls.map(w=>[w])];
  const seen=new Set();
  for (const bundle of bundles) {
    const key=bundle.map(w=>`${w.axis}=${w.k}`).join(',');
    if (!key || seen.has(key)) continue;
    if (report.evaluations>=maxEvaluations) {report.truncated=true;break;}
    report.evaluations++; seen.add(key);
    try {
      const trial=build(input,catalog,bundle,locked), after=auditOuterBridge(trial.model,catalog);
      if (!unchangedIssues(before,after) || after.seams.length!==before.seams.length-bundle.length || bundle.some(w=>after.seams.some(s=>s.axis===w.axis && same(w.k,s.k)))) {
        report.rejections.push({key,reason:'audit',after});continue;
      }
      if (trial.boundary.lost.length) fail('lost-contact:'+trial.boundary.lost[0]);
      const motion=verifyMotion(trial.model,catalog,after);
      if (!motion.ok) {report.rejections.push({key,reason:'motion',motion});continue;}
      Object.assign(report,{status:'improved',after,proof:trial.proof,boundary:trial.boundary,changed:trial.changed,motion,count:trial.model.parts.length});
      return {report,model:trial.model};
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      report.rejections.push({key,reason:error.message});
    }
  }
  report.status='rejected'; return {report};
}
