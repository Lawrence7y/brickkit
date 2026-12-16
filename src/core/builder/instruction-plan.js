// Plan a build on the bench. A named group is only a candidate for removal:
// both sides must stay connected and the complete unit must have a clear path.
import { boxesCollide, partBoxes, connectorPairMatches, partModule } from '../core.js';
import { subOfModule } from '../assembly/mounts.js';

const vectors = { '+x':[1,0,0], '-x':[-1,0,0], '+y':[0,1,0], '-y':[0,-1,0], '+z':[0,0,1], '-z':[0,0,-1] };
const directions = { '+x':'右侧', '-x':'左侧', '+y':'上方', '-y':'底面', '+z':'正面', '-z':'背面' };
const opposite = dir => (dir[0] === '+' ? '-' : '+') + dir[1];
const viewFor = dir => ({az: ({'+x':62,'-x':298,'+z':32,'-z':212})[dir] ?? 35, el:dir === '-y' ? -38 : 29});
const validOffset = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite) && v.filter(Boolean).length === 1;
const directionOf = v => Object.keys(vectors).find(dir => vectors[dir].some((x,i) => x*v[i]>0));
const connected = (ids,adj) => {
  if (!ids.size) return false;
  const found = new Set([ids.values().next().value]);
  for (const id of found) for (const other of adj.get(id)) if (ids.has(other)) found.add(other);
  return found.size === ids.size;
};

export function planBenchBuild(model, catalog, graph, limit) {
  const {adj,connMap} = graph, byId = new Map(model.parts.map(p=>[p.id,p]));
  const remaining = new Set(byId.keys());
  if (!remaining.size || remaining.size !== model.parts.length || remaining.size !== adj.size || !connected(remaining,adj)) return null;
  const name=id=>{const p=byId.get(id),def=catalog.parts[p.part];return def.zh||def.name||String(p.part);};
  const boxes = new Map(model.parts.map(p=>[p.id,partBoxes(p,catalog.parts[p.part])]));
  const mods = new Map((model.modules || []).map(m=>[m.id,{...m}]));
  for (const p of model.parts) {
    const id=partModule(p);
    if (id && !mods.has(id)) mods.set(id,{id,label:id});
  }
  const sub = id => subOfModule(mods,partModule(byId.get(id)));
  const degree = id => adj.get(id).size;
  function pickRoot(ids) {
    let best,score=-Infinity;
    for (const id of ids) {
      const p=byId.get(id),def=catalog.parts[p.part];
      const local=[...adj.get(id)].filter(n=>ids.has(n)).length;
      const value=local*100+Math.min(50,def.size[0]*def.size[1])+(p.snap?.on?0:2);
      if(value>score){best=id;score=value;}
    }
    return best;
  }
  const main = [...remaining].filter(id=>!sub(id));
  if (!main.length) return null;
  const core = main.filter(id=>{
    const mod=partModule(byId.get(id));
    return /^(body|core|main|chassis|fuselage|主体|主机|机芯|车身|机身)$/i.test(mod) || /^(主体|机身|车身|机芯)$/.test(mods.get(mod)?.label);
  });
  const root = pickRoot(new Set(core.length?core:main));
  const candidates = new Map();
  for(const id of remaining){
    const key=sub(id)||partModule(byId.get(id));
    if(!key)continue;
    if(!candidates.has(key))candidates.set(key,new Set());
    candidates.get(key).add(id);
  }
  // A mechanism can provide a useful boundary even when a reconstruction has no modules.
  for(const joint of model.mechanisms || []){
    for(const [i,list] of (joint.groups?.length?joint.groups:[joint.parts]).entries()){
      if(!list?.length || list.some(id=>!byId.has(id)||partModule(byId.get(id))))continue;
      const key=`unit-${joint.id}-${i+1}`;
      if(mods.has(key))continue;
      candidates.set(key,new Set(list));
    }
  }
  // Unlabelled branches at a genuine cut vertex (e.g. a mast with a cap).
  // Ignore tiny leaves and avoid quadratic graph walks on very large scenes.
  if(!candidates.size && remaining.size>=6 && remaining.size<=500){
    const claimed=new Set();
    for(const pivot of [root,...main.filter(id=>id!==root).sort((a,b)=>degree(b)-degree(a))]){
      if(claimed.has(pivot)||degree(pivot)<2)continue;
      const todo=new Set(remaining);todo.delete(pivot);
      for(const seed of adj.get(pivot)){
        if(!todo.delete(seed))continue;
        const branch=new Set([seed]);
        for(const id of branch)for(const n of adj.get(id))if(todo.delete(n))branch.add(n);
        if(branch.has(root)||branch.size<3||branch.size>remaining.size/2||[...branch].some(id=>claimed.has(id)))continue;
        const key=`branch-${candidates.size+1}`;
        candidates.set(key,branch);for(const id of branch)claimed.add(id);
      }
    }
  }
  // The host's stud points towards the incoming part. Reversing which side
  // supplies the stud reverses the approach, including for upside-down work.
  function interfaces(ids,host){
    const faces=new Set(), anchors=new Set();let kind='';
    for(const a of ids)for(const b of adj.get(a))if(host.has(b)){
      anchors.add(b);
      for(const [male,female,reverse] of [[b,a,false],[a,b,true]]){
        for(const s of connMap.get(male).studs)for(const r of connMap.get(female).receptors){
          if(!connectorPairMatches(s,r))continue;
          kind ||= s.kind;
          if(['side','top'].includes(s.kind)&&vectors[s.dir])faces.add(reverse?opposite(s.dir):s.dir);
          if(s.kind==='bar'&&vectors[r.dir])faces.add(reverse?r.dir:opposite(r.dir));
        }
      }
    }
    return {faces,anchors,kind};
  }
  function clear(ids,host,offset){
    const [x,y,z]=offset;
    for(const id of ids){
      const swept=boxes.get(id).map(b=>({x0:b.x0+Math.min(0,x),x1:b.x1+Math.max(0,x),y0:b.y0+Math.min(0,y),y1:b.y1+Math.max(0,y),z0:b.z0+Math.min(0,z),z1:b.z1+Math.max(0,z)}));
      for(const other of host)if(boxesCollide(swept,boxes.get(other)))return false;
    }
    return true;
  }
  const units=[];
  let changed=true;
  while(changed){
    changed=false;
    for(const [key,ids] of candidates){
      const mod=mods.get(key);
      if(ids.has(root)||(!mod?.subassembly&&ids.size<2)||[...ids].some(id=>!remaining.has(id))||!connected(ids,adj))continue;
      const host=new Set([...remaining].filter(id=>!ids.has(id)));
      if(!connected(host,adj))continue;
      const {faces,anchors}=interfaces(ids,host);
      if(!anchors.size||faces.size>1)continue;
      const preferred=validOffset(mod?.insertFrom)?directionOf(mod.insertFrom):null;
      if(preferred&&faces.size&&!faces.has(preferred))continue;
      const choices=preferred?[preferred]:faces.size?[...faces]:['+y','+z','+x','-z','-x','-y'];
      const delta=dir=>preferred?mod.insertFrom:vectors[dir].map((v,k)=>v*(k===1?10:4));
      const dir=choices.find(d=>clear(ids,host,delta(d)));
      if(!dir)continue;
      const label=mod?.label || (mod?key:`组件 ${units.length+1}`);
      mods.set(key,{...mod,id:key,label,subassembly:true,insertFrom:delta(dir)});
      for(const id of ids){remaining.delete(id);if(!mod)byId.get(id).module=key;}
      units.push({key,ids,label,dir,anchors});candidates.delete(key);changed=true;
    }
  }
  // Never flatten an explicit subassembly whose attachment we couldn't verify.
  if([...remaining].some(id=>sub(id)))return null;
  const steps=[];
  function build(ids,seed,label){
    // Plan backwards. A cover can only be the next item removed if the rest
    // still holds together. Reversing that sequence keeps its recess open.
    const distance=new Map([[seed,0]]);
    for (const [id,depth] of distance) for (const n of adj.get(id)) {
      if(ids.has(n)&&!distance.has(n))distance.set(n,depth+1);
    }
    const order=[...ids].sort((a,b)=>distance.get(b)-distance.get(a)||degree(a)-degree(b));
    const left=new Set(ids), removal=[];
    while(left.size>1){
      let chosen=null, alternative=null;
      for(const id of order){
        if(!left.has(id)||id===seed)continue;
        left.delete(id);
        const info=interfaces([id],left);
        const safe=info.anchors.size===1||connected(left,adj);
        if(safe){
          const p=byId.get(id), dir=[...info.faces][0]||p.up||'+y';
          const item={id,dir,...info};
          alternative??=item;
          if(info.faces.size<=1&&clear([id],left,vectors[dir].map((v,k)=>v*(k===1?2:1))))chosen=item;
        }
        left.add(id);
        if(chosen)break;
      }
      const item=chosen||alternative;
      if(!item)return false;
      left.delete(item.id);removal.push(item);
    }
    const first=byId.get(seed);
    first.step=steps.length+1;
    steps.push({n:first.step,title:`${label} · 起始件`,note:`单独取出${name(seed)}，按图放置。`,view:viewFor(first.up||'+y')});
    while(removal.length){
      const item=removal.pop(), {id,dir,anchors,kind}=item;
      const p=byId.get(id), batch=[id];
      while(removal.length&&batch.length<limit){
        const next=removal.at(-1),q=byId.get(next.id);
        if(q.part!==p.part||q.color!==p.color||next.dir!==dir||batch.some(id=>next.anchors.has(id)))break;
        batch.push(removal.pop().id);
      }
      const n=steps.length+1,anchor=anchors.values().next().value;
      for(const part of batch)byId.get(part).step=n;
      const note=kind==='bar'?`将夹口对准${name(anchor)}的横杆，沿图示方向扣入。`:
        `从${directions[dir]}对准${name(anchor)}${batch.length>1?'等处的接口，逐件压紧。':'的接口，确认完全贴合。'}`;
      steps.push({n,title:`安装${name(id)}`,note,view:viewFor(dir)});
    }
    return true;
  }
  if(!build(remaining,root,'主体'))return null;
  for(const {key,ids,label,dir,anchors} of units.reverse()){
    if(!build(ids,pickRoot(ids),label))return null;
    const host=anchors.values().next().value;
    steps.push({n:steps.length+1,title:`装上${label}`,attach:key,view:viewFor(dir),note:`取刚拼好的整组，从${directions[dir]}对准${name(host)}，沿箭头装回。`});
  }
  model.steps=steps;
  if(mods.size)model.modules=[...mods.values()];
  model.meta={...model.meta,buildMode:'handheld'};
  delete model.meta.guide; // never reuse a previous visibility list after reordering
  return model;
}
