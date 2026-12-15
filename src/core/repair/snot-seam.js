import { partBoxes, partConnectors, unionBox, validate, connectorPairMatches } from '../core.js';
import { verifyMotion } from './outer-bridge-motion.js';
import { auditHingeCompatibility } from './hinge.js';
import { createBuilder } from '../builder.js';
import { touchingSeamPairs, verticalThroughSeams } from '../audit/seam-core.js';
import { isPlainRectangleDefinition } from './seam.js';

const audit = { seamAudit: true, motionAudit: true };
const fields = new Set(['id','part','color','at','rot','up','step','module','snot','rootAt']);
const allowed = d => d?.checked && (isPlainRectangleDefinition(d) ||
  (d.kind === 'snot' && d.sideFaces && !d.recessed && !d.hollow && !d.boxes));
const key = s => `${s.kind}/${s.dir}/${s.pos}`;
const sides = c => c.studs.filter(s => s.kind === 'side');
const compact = ({axis,k,y0,y1,height}) => ({axis,k,y0,y1,height});
function geometry(model, catalog) {
  const entries = model.parts.map(p => {
    const def = catalog.parts[p.part];
    return {id:p.id, p, up:p.up || '+y', def, box:unionBox(partBoxes(p,def)), c:partConnectors(p,def)};
  });
  const pairs = touchingSeamPairs(entries);
  return {entries, pairs, seams:verticalThroughSeams(entries,pairs,{groundY:Math.min(...entries.map(e=>e.box.y0))})};
}
function references(obj,id) {
  return obj === id || (obj && typeof obj === 'object' &&
    (Object.hasOwn(obj,id) || Object.values(obj).some(v => references(v,id))));
}
function cells(b) {
  const result = [];
  for (let y=b.y0;y<b.y1;y++) for(let x=b.x0;x<b.x1;x++) for(let z=b.z0;z<b.z1;z++) result.push([x,y,z]);
  return result;
}
// A side boss belongs to the voxel immediately behind its face. That voxel
// cannot be filled with an ordinary brick even if another row still fits.
function owner({dir,pos:[x,y,z]}) {
  return [Math.floor(x)-(dir==='+x'?1:0), Math.floor(y), Math.floor(z)-(dir==='+z'?1:0)].join();
}
function issues(r) {
  return ['errors','warnings'].flatMap(level=>r[level].filter(w=>w.code!=='vertical-through-seam')
    .map(w=>JSON.stringify([level,w.code,[...(w.parts||[])].sort()])));
}
function subset(before,after) {
  const pool = [...before];
  return after.every(k=>{const i=pool.indexOf(k); if(i<0)return false; pool.splice(i,1); return true;});
}
// Preserve each external mate, including its direction and location, in both
// directions. Pair identities inside the retiled volume necessarily change.
function mates(entries,ids) {
  const inside=entries.filter(e=>ids.has(e.id)), result=[];
  for(const e of entries) if(!ids.has(e.id)) for(const i of inside) {
    for(const [a,b] of [[e,i],[i,e]]) for(const s of a.c.studs) for(const r of b.c.receptors)
      if(connectorPairMatches(s,r)) result.push(JSON.stringify([e.id,key(s),key(r)]));
  }
  return result.sort();
}
function improves(before,after,target) {
  const contains=(a,b)=>a.axis===b.axis && a.k===b.k && a.y0<=b.y0 && a.y1>=b.y1;
  return after.length<=before.length && after.every(s=>before.some(t=>contains(t,s))) &&
    !after.some(s=>contains(s,target)) && after.reduce((n,s)=>n+s.height,0)<before.reduce((n,s)=>n+s.height,0);
}

// Grow face-connected patches from an actual seam pair. A horizontal
// bedding contact is eligible too, so a patch can span multiple courses.
function adjacent(a,b) {
  const overlap=['x','y','z'].map(k=>Math.min(a[k+'1'],b[k+'1'])-Math.max(a[k+'0'],b[k+'0']));
  return overlap.every(n=>n>=0) && overlap.filter(n=>n===0).length===1;
}
function* patches(seed,entries,limit,visited,consume,crossStep) {
  const spans=group=>new Set(group.map(e=>e.p.step)).size===2;
  if(limit===2) {if(!crossStep||spans(seed)) yield seed;return;}
  const {color,module,step}=seed[0].p;
  const eligible=e=>e.up==='+y' && allowed(e.def) && e.p.at.every(Number.isInteger) &&
    e.p.color===color && e.p.module===module && (crossStep?Number.isInteger(e.p.step)&&Math.abs(e.p.step-step)<=1:e.p.step===step);
  if(!seed.every(eligible)) return;
  const pool=entries.filter(eligible);
  function* grow(group) {
    if(group.length>=limit) return;
    for(const e of pool) {
      if(!consume()) return;
      if(group.includes(e)||!group.some(other=>adjacent(e.box,other.box))) continue;
      const next=[...group,e], signature=JSON.stringify(next.map(x=>x.id).sort());
      if(visited.has(signature)) continue;
      visited.add(signature);
      if(crossStep && Math.max(...next.map(t=>t.p.step))-Math.min(...next.map(t=>t.p.step))>1) continue;
      if(!crossStep||spans(next)) yield next;
      yield* grow(next);
    }
  }
  yield* grow(seed);
}

export function proposeSnotSeamRepairs(model,catalog,{lockedIds=[],maxNodes=150000,maxEvaluations=32,plateLayer=false,crossStep=false,maxGroup=crossStep?4:2}={}) {
  if(!Number.isInteger(maxGroup)||maxGroup<2||maxGroup>5) throw new RangeError('maxGroup must be 2..5');
  for(const n of [maxNodes,maxEvaluations]) if(!Number.isSafeInteger(n)||n<0) throw new RangeError('invalid budget');
  if(plateLayer) {
    if(crossStep) throw new Error('plateLayer requires a single construction step');
    return retileLayer(model,catalog,{lockedIds,maxNodes,maxEvaluations});
  }
  const {parts,...header}=model;
  const original=validate(model,catalog,audit), {entries,pairs,seams}=geometry(model,catalog);
  const byId=new Map(entries.map(e=>[e.id,e]));
  const defs=Object.entries(catalog.parts).filter(([,d])=>allowed(d)).sort(([a],[b])=>a.localeCompare(b,'en'));
  const report={before:seams.map(compact),after:seams.map(compact),nodes:0,evaluations:0,truncated:false,targets:[],baseline:original,hinges:auditHingeCompatibility(model,catalog)};
  if(crossStep) {
    report.crossStep=true;
    report.sideInterfaces=entries.filter(e=>e.up==='+y'&&e.def.kind==='snot').map(e=>{
      const ports=sides(e.c);
      const used=ports.filter(s=>entries.some(q=>q!==e&&q.c.receptors.some(r=>connectorPairMatches(s,r))));
      return {id:e.id,step:e.p.step,used:used.length,idle:ports.length-used.length};
    });
  }
  let best=null, merit=Infinity;
  for(const seam of seams) {
    const rejected={}, detail={...compact(seam),pairs:0,bridges:0,candidates:0,rejected};
    report.targets.push(detail);
    const reject=reason=>{rejected[reason]=(rejected[reason]||0)+1;};
    const exhausted=()=>{
      if(report.nodes<maxNodes && report.evaluations<maxEvaluations) return false;
      report.truncated=true; return true;
    };
    if(maxGroup>2) {report.maxGroup=maxGroup;detail.groups={};}
    const consume=()=>{if(exhausted()) return false;report.nodes++;return true;};
    for(const pair of pairs) {
      if(pair.axis!==seam.axis || pair.k!==seam.k || Math.max(pair.ya0,pair.yb0)>=seam.y1 || Math.min(pair.ya1,pair.yb1)<=seam.y0) continue;
      if(exhausted()) break;
      detail.pairs++;
      const seed=[byId.get(pair.a),byId.get(pair.b)];
      for(const group of patches(seed,entries,maxGroup,new Set(),consume,crossStep)) {
      if(exhausted()) break;
      if(detail.groups) detail.groups[group.length]=(detail.groups[group.length]||0)+1;
      const originals=group.map(e=>e.p), [a,b]=originals;
      if(!group.some(e=>e.def.kind==='snot') || group.some(e=>e.up!=='+y'||!allowed(e.def)||!e.p.at.every(Number.isInteger))) {reject('geometry');continue;}
      if(a.color!==b.color || a.module!==b.module || (!crossStep&&a.step!==b.step)) {reject('semantics');continue;}
      if(group.some(({p})=>(p.snot??0)!==0 || (p.rootAt && String(p.rootAt)!==String(p.at)) || lockedIds.includes(p.id)||Object.keys(p).some(k=>!fields.has(k))||references(header,p.id)||parts.some(q=>q!==p&&references(q,p.id)))) {reject('protected');continue;}
      const required=group.flatMap(e=>sides(e.c)), wanted=new Set(required.map(key));
      const volume=group.flatMap(e=>cells(e.box)), occupied=new Set(volume.map(String));
      if(volume.length>80 || occupied.size!==volume.length) {reject('volume');continue;}
      const sourceStep=new Map();
      if(crossStep) for(const e of group) for(const cell of cells(e.box)) sourceStep.set(String(cell),e.p.step);
      const choices=new Map(volume.map(v=>[String(v),[]])), bridges=[];
      const bounds=unionBox(group.map(e=>e.box));
      search: for(const [part,d] of defs) for(const rot of (d.kind==='snot'?[0,90,180,270]:d.size[0]===d.size[1]?[0]:[0,90])) {
        const [w,l]=rot%180?[...d.size].reverse():d.size;
        if(w>bounds.x1-bounds.x0 || l>bounds.z1-bounds.z0 || d.h>bounds.y1-bounds.y0) continue;
        for(const at of volume) {
          if(exhausted()) break search;
          report.nodes++;
          const p={...a,part,rot,at}, boxes=partBoxes(p,d);
          if(boxes.length!==1) continue;
          const box=boxes[0], keys=cells(box).map(String);
          if(keys.some(k=>!occupied.has(k))) continue;
          const c=partConnectors(p,d), side=sides(c).map(key);
          if(c.studs.length!==side.length+w*l || c.receptors.length<w*l || c.receptors.some(r=>r.kind!=='antistud')) continue;
          if(side.some(k=>!wanted.has(k))||required.some(s=>keys.includes(owner(s))&&!side.includes(key(s)))) {reject('side-interface');continue;}
          if(crossStep) p.step=Math.max(...keys.map(k=>sourceStep.get(k)));
          const tile={p,keys,box};
          for(const k of keys) choices.get(k).push(tile);
          const u=seam.axis==='x'?'z':'x';
          const crossesContact=box[u+'0']<pair.u1 && box[u+'1']>pair.u0 &&
            box.y1>Math.max(pair.ya0,pair.yb0) && box.y0<Math.min(pair.ya1,pair.yb1);
          if(((!crossStep&&maxGroup===2)||crossesContact) && box[seam.axis+'0']<seam.k && box[seam.axis+'1']>seam.k && box.y1>seam.y0 && box.y0<seam.y1 && (!crossStep || !group.some(e=>e.box[seam.axis+'0']<seam.k && e.box[seam.axis+'1']>seam.k && e.box.y0<=box.y0 && e.box.y1>=box.y1 && e.box[u+'0']<=box[u+'0'] && e.box[u+'1']>=box[u+'1']))) bridges.push(tile);
        }
      }
      detail.bridges+=bridges.length;
      if(!bridges.length) reject('no-bridge');
      const ids=new Set(originals.map(p=>p.id)), used=new Set(parts.map(p=>p.id));
      const oldMates=mates(entries,ids), seen=new Set();
      function evaluate(tiles) {
        const signature=tiles.map(({p})=>`${p.part}/${p.rot}/${p.at}`).sort().join('|');
        if(seen.has(signature)) return;
        seen.add(signature); detail.candidates++; report.evaluations++;
        const builder=createBuilder({catalog}), allocated=new Set(used);
        let serial=0;
        const replacements=tiles.map(({p},i)=>{
          let id=originals[i]?.id;
          if(!id) {do {id=`snot-seam-${++serial}`;} while(allocated.has(id)||references(model,id));allocated.add(id);}
          return {...p,id,...(p.rootAt?{rootAt:[...p.at]}:{})};
        });
        replacements.sort((a,b)=>a.at[1]-b.at[1]);
        if(crossStep) {
          // Use the latest source course, then propagate real dependencies
          // bottom-up. External receivers must never wait for a later step.
          const fixed=entries.filter(e=>!ids.has(e.id));
          const placed=[...fixed];
          for(const p of replacements) {
            const c=partConnectors(p,catalog.parts[p.part]);
            const parents=placed.filter(e=>e.c.studs.some(s=>c.receptors.some(r=>connectorPairMatches(s,r))));
            p.step=Math.max(p.step,...parents.map(e=>e.p.step??1));
            if(p.step>Math.max(...originals.map(q=>q.step)) || fixed.some(e=>(e.p.step??1)<p.step && c.studs.some(s=>e.c.receptors.some(r=>connectorPairMatches(s,r))))) {reject('step-dependency');return;}
            placed.push({p,c});
          }
          if(!originals.every(o=>replacements.some(p=>p.step===o.step))) {reject('empty-course');return;}
        }
        try {
          for(const {part,color,id,at,rot,step} of replacements) builder.add(part,color,{id,at,rot,step});
        } catch {reject('builder');return;}
        const candidate=structuredClone({...header,parts:parts.flatMap(p=>p===a?replacements:ids.has(p.id)?[]:[p])});
        if(crossStep) candidate.parts.sort((a,b)=>(a.step??1)-(b.step??1));
        const next=geometry(candidate,catalog), newIds=new Set(replacements.map(p=>p.id));
        if(maxGroup>2 && !improves(seams,next.seams,seam)) {
          const shifted=next.seams.some(s=>!seams.some(t=>t.axis===s.axis&&t.k===s.k&&t.y0<=s.y0&&t.y1>=s.y1));
          reject(shifted?'new-or-extended-seam':'no-improvement');return;
        }
        if(JSON.stringify(oldMates)!==JSON.stringify(mates(next.entries,newIds))) {reject('external-mates');return;}
        // Mixed-height top studs can leave a nominally flush plate hanging
        // from a later layer. Require real lower mates available at this step.
        const ground=Math.min(...entries.map(e=>e.box.y0));
        for(const e of next.entries) if(newIds.has(e.id) && e.box.y0>ground) {
          const supports=e.c.receptors.filter(r=>next.entries.some(other=>other!==e &&
            (other.p.step??1)<=(e.p.step??1) && other.c.studs.some(s=>s.kind==='top'&&connectorPairMatches(s,r))));
          if(supports.length<Math.min(2,e.def.size[0]*e.def.size[1])) {reject('support');return;}
        }
        if(crossStep) {
          const bridge=next.entries.find(e=>e.id===originals[0].id);
          const i=seam.axis==='x'?0:2;
          const joins=[...bridge.c.studs.filter(s=>next.entries.some(e=>e!==bridge && e.c.receptors.some(r=>connectorPairMatches(s,r)))),
            ...bridge.c.receptors.filter(r=>next.entries.some(e=>e!==bridge && e.c.studs.some(s=>connectorPairMatches(s,r))))];
          if(!joins.some(s=>s.pos[i]<seam.k)||!joins.some(s=>s.pos[i]>seam.k)) {reject('bridge-path');return;}
        }
        const validation=validate(candidate,catalog,audit);
        if(!subset(issues(original),issues(validation)) || validation.stats.connectedComponents>original.stats.connectedComponents) {reject('validation');return;}
        if(!subset(issues(report.hinges),issues(auditHingeCompatibility(candidate,catalog)))) {reject('hinge');return;}
        if(validation.warnings.filter(w=>w.code==='vertical-through-seam').length!==next.seams.length || !improves(seams,next.seams,seam)) {reject('no-improvement');return;}
        const score=next.seams.reduce((n,s)=>n+s.height,0)*100+tiles.length;
        if(score>=merit) return;
        merit=score;
        report.after=next.seams.map(compact);
        const changes={replaced:originals.filter(p=>newIds.has(p.id)).map(from=>({from,to:replacements.find(p=>p.id===from.id)})),removed:originals.filter(p=>!newIds.has(p.id)),added:replacements.filter(p=>!ids.has(p.id))};
        best={model:candidate,validation,changes};
      }
      const tileLimit=group.length+3;
      // A through-wall change must retain existing transverse bonds. Avoid
      // spending the full evaluation budget on permutations of a lost bridge.
      const bonds=[];
      if(maxGroup>2) for(const {box} of group) for(const axis of ['x','z']) {
        const u=axis==='x'?'z':'x';
        for(let k=box[axis+'0']+1;k<box[axis+'1'];k++) {
          if(!pairs.some(p=>p.axis===axis&&p.k===k&&p.u0<box[u+'1']&&p.u1>box[u+'0'])) continue;
          const crosses=b=>b[axis+'0']<k && b[axis+'1']>k && b[u+'0']<box[u+'1'] && b[u+'1']>box[u+'0'] && b.y0<box.y1 && b.y1>box.y0;
          if(!entries.some(e=>!ids.has(e.id)&&crosses(e.box))) bonds.push(crosses);
        }
      }
      function cover(left,tiles) {
        if(exhausted()) return;
        report.nodes++;
        for(const crosses of bonds) if(!tiles.some(t=>crosses(t.box))) {
          let possible=false;
          for(const k of left) if(choices.get(k).some(t=>crosses(t.box)&&t.keys.every(v=>left.has(v)))) {possible=true;break;}
          if(!possible) {reject('lost-bridge');return;}
        }
        if(!left.size) {evaluate(tiles);return;}
        if(tiles.length>=tileLimit) {reject('tile-limit');return;}
        let options;
        for(const k of left) {
          const available=choices.get(k).filter(t=>t.keys.every(v=>left.has(v)));
          if(!available.length) {reject('unfillable');return;}
          if(!options || available.length<options.length) options=available;
        }
        for(const t of options) {
          if(exhausted()) return;
          if(t.keys.every(k=>left.has(k))) cover(new Set([...left].filter(k=>!t.keys.includes(k))),[...tiles,t]);
        }
      }
      for(const t of bridges) cover(new Set([...occupied].filter(k=>!t.keys.includes(k))),[t]);
      }
    }
  }
  return {report,best};
}

// Exact cover of a face-connected plate layer. Only fully enclosed cells
// may change colour. Keep ordinary plate studs and all external mates.
function retileLayer(model,catalog,{lockedIds,maxNodes,maxEvaluations}) {
  const {parts,...header}=model;
  const {entries,pairs,seams}=geometry(model,catalog);
  const baseline=validate(model,catalog,audit);
  const report={plateLayer:true,baseline,before:seams.map(compact),after:seams.map(compact),
    nodes:0,evaluations:0,truncated:false,targets:[],rejected:{}};
  const reject=k=>{report.rejected[k]=(report.rejected[k]??0)+1;};
  const stop=()=>{
    if(report.nodes<maxNodes&&report.evaluations<maxEvaluations) return false;
    report.truncated=true;return true;
  };
  const plain=d=>d.checked&&d.kind==='plate'&&d.h===1&&isPlainRectangleDefinition(d);
  const defs=Object.entries(catalog.parts).filter(([,d])=>plain(d))
    .sort(([a,d],[b,e])=>e.size[0]*e.size[1]-d.size[0]*d.size[1]||a.localeCompare(b,'en'));
  // Prefer compact upper courses over broad foundation layers.
  const pool=new Set(entries.filter(({p,def,up})=>plain(def)&&up==='+y'&&p.at.every(Number.isInteger)&&
    !(p.snot||lockedIds.includes(p.id)||Object.keys(p).some(k=>!fields.has(k))||
      (p.rootAt&&String(p.rootAt)!==String(p.at))||references(header,p.id)||parts.some(q=>q!==p&&references(q,p.id)))).sort((a,b)=>b.box.y0-a.box.y0));
  let best=null,merit=Infinity;
  for(const seed of pool) {
    if(stop()) break;
    const group=[seed];pool.delete(seed);
    for(const e of group) for(const q of pool) if(q.box.y0===seed.box.y0&&q.p.step===seed.p.step&&
      q.p.module===seed.p.module&&adjacent(e.box,q.box)) {group.push(q);pool.delete(q);}
    const ids=new Set(group.map(e=>e.id));
    const contacts=seams.map(s=>({s,local:pairs.filter(p=>ids.has(p.a)&&ids.has(p.b)&&p.axis===s.axis&&p.k===s.k&&
      seed.box.y0<s.y1&&seed.box.y1>s.y0)})).filter(t=>t.local.length);
    if(!contacts.length) continue;
    const fixed=entries.filter(e=>!ids.has(e.id));
    const grid=new Map(group.flatMap(e=>cells(e.box).map(at=>[String(at),{at,color:e.p.color}])));
    if(grid.size>64||grid.size!==group.reduce((n,e)=>n+e.def.size[0]*e.def.size[1],0)) {reject('volume');continue;}
    const occupied=new Set(grid.keys());
    // Conservative occlusion: require a full neighbouring grid cell, never
    // infer closure from a slope, a recessed face or an angled assembly.
    const solid=fixed.filter(e=>e.up==='+y'&&e.p.at.every(Number.isInteger)&&
      (allowed(e.def)||(e.def.checked&&e.def.kind==='tile'&&!e.def.boxes&&!e.def.hollow))&&
      !e.def.studCells&&!references(model.subassemblies,e.id)&&!references(model.mechanisms,e.id));
    for(const cell of grid.values()) cell.visible=[0,1,2].some(i=>[-1,1].some(sign=>{
      const n=[...cell.at];n[i]+=sign;
      return !occupied.has(String(n))&&!solid.some(({box})=>['x','y','z'].every((k,j)=>box[k+'0']<=n[j]&&box[k+'1']>=n[j]+1));
    }));
    const detail={ids:[...ids],y:seed.box.y0,visible:[...grid.values()].filter(v=>v.visible).map(v=>v.at),placements:0};
    report.targets.push(detail);
    const old=mates(entries,ids), options=new Map([...grid.keys()].map(k=>[k,[]]));
    for(const [part,d] of defs) for(const rot of d.size[0]===d.size[1]?[0]:[0,90]) for(const {at} of grid.values()) {
      if(stop()) return {report,best};
      report.nodes++;
      const p={...seed.p,part,at,rot};
      if(p.rootAt) p.rootAt=[...at];
      const box=partBoxes(p,d)[0],keys=cells(box).map(String);
      if(keys.some(k=>!grid.has(k))) continue;
      const region=keys.map(k=>grid.get(k)), colors=new Set(region.filter(v=>v.visible).map(v=>v.color));
      if(colors.size>1) {reject('visible-color');continue;}
      p.color=colors.size?[...colors][0]:region.map(v=>v.color).sort((a,b)=>region.filter(v=>v.color===b).length-region.filter(v=>v.color===a).length)[0];
      const c=partConnectors(p,d), supports=[];
      for(const e of fixed) if((e.p.step??1)<=(p.step??1)) for(const s of e.c.studs) if(s.kind==='top'&&c.receptors.some(r=>connectorPairMatches(s,r))) supports.push({id:e.id,pos:s.pos});
      if(supports.length<Math.min(2,keys.length)) {reject('support');continue;}
      const bridges=[];
      for(const {s,local} of contacts) {
        const i=s.axis==='x'?0:2,u=i===0?'z':'x';
        if(box[s.axis+'0']>=s.k||box[s.axis+'1']<=s.k||!local.some(t=>t.u0<box[u+'1']&&t.u1>box[u+'0'])) continue;
        const aligned=(l,r)=>local.some(t=>[l,r].every(q=>q.pos[2-i]>t.u0&&q.pos[2-i]<t.u1));
        const opposite=(l,r)=>r.id!==l.id&&r.pos[i]>s.k&&aligned(l,r);
        const left=supports.find(l=>l.pos[i]<s.k&&supports.some(r=>opposite(l,r)));
        if(left) bridges.push({seam:s,left,right:supports.find(r=>opposite(left,r))});
      }
      const tile={p,keys,bridges};
      for(const k of keys) options.get(k).push(tile);
      detail.placements++;
    }
    function evaluate(tiles) {
      const bridges=tiles.flatMap(t=>t.bridges.map(b=>({...b,part:t.p.part,at:t.p.at})));
      if(!bridges.length) return;
      report.evaluations++;
      const builder=createBuilder({catalog});
      const replacements=tiles.map(({p},i)=>({...p,id:group[i].id}));
      try {for(const {part,color,id,at,rot,step} of replacements) builder.add(part,color,{id,at,rot,step});}
      catch {reject('builder');return;}
      const candidate=structuredClone({...header,parts:parts.flatMap(p=>p===seed.p?replacements:ids.has(p.id)?[]:[p])});
      const next=geometry(candidate,catalog),newIds=new Set(replacements.map(p=>p.id));
      if(JSON.stringify(old)!==JSON.stringify(mates(next.entries,newIds))) {reject('external-mates');return;}
      const changed=seams.filter(s=>!next.seams.some(t=>s.axis===t.axis&&s.k===t.k&&s.y0===t.y0&&s.y1===t.y1));
      if(next.seams.length>=seams.length||changed.some(s=>!bridges.some(b=>b.seam===s)||!improves(seams,next.seams,s))) {reject('unbridged');return;}
      const score=next.seams.length*100+tiles.length;
      if(score>=merit) return;
      const validation=validate(candidate,catalog,audit),hinge=auditHingeCompatibility(candidate,catalog);
      if(validation.errors.length||validation.stats.connectedComponents!==1||validation.warnings.length!==next.seams.length||
        validation.warnings.some(w=>w.code!=='vertical-through-seam')||hinge.errors.length||hinge.warnings.length) {reject('audit');return;}
      const motion=verifyMotion(candidate,catalog,validation);
      if(!motion.ok) {reject('motion');return;}
      const changes={added:[],removed:group.slice(tiles.length).map(e=>e.p),replaced:replacements.map((to,i)=>({from:group[i].p,to}))};
      best={model:candidate,validation,changes};merit=score;
      Object.assign(report,{after:next.seams.map(compact),motion,hinge,bridges,externalMates:old.length,
        recolored:tiles.flatMap(t=>t.keys.map(k=>grid.get(k)).filter(c=>c.color!==t.p.color).map(c=>({...c,to:t.p.color})))});
    }
    function cover(left,tiles) {
      if(stop()) return;
      report.nodes++;
      if(!left.size) {evaluate(tiles);return;}
      if(tiles.length>=group.length||tiles.length+1>=merit) return;
      const first=left.values().next().value;
      for(const t of options.get(first)) {
        if(stop()) break;
        if(t.keys.every(k=>left.has(k))) cover(new Set([...left].filter(k=>!t.keys.includes(k))),[...tiles,t]);
      }
    }
    for(const list of options.values()) list.sort((a,b)=>b.bridges.length-a.bridges.length || b.keys.length-a.keys.length);
    cover(occupied,[]);
  }
  return {report,best};
}
