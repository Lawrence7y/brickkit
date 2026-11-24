// Verify temporary removal, insertion and restoration using continuous box sweeps.
// Geometry is injected by core so this module cannot establish a separate collision policy.
export const ACCESS_INVALID='assembly-access-invalid';
export const ACCESS_COLLISION='assembly-access-collision';
export const ACCESS_VERIFIED='assembly-access-verified';
const EPS=1e-8, axes=['x','y','z'];
const vec=v=>Array.isArray(v)&&v.length===3&&v.every(Number.isFinite);
const shift=(boxes,d)=>boxes.map(b=>Object.fromEntries(axes.flatMap((a,i)=>[[a+'0',b[a+'0']+d[i]],[a+'1',b[a+'1']+d[i]]])));
const sweep=(boxes,d)=>boxes.map(b=>Object.fromEntries(axes.flatMap((a,i)=>[[a+'0',b[a+'0']+Math.min(0,d[i])],[a+'1',b[a+'1']+Math.max(0,d[i])]])));
const reach=boxes=>boxes.length?Object.fromEntries(axes.flatMap(a=>[[a+'0',Math.min(...boxes.map(b=>b[a+'0']))],[a+'1',Math.max(...boxes.map(b=>b[a+'1']))]])):null;
const touching=(a,b)=>a&&b&&axes.every(k=>a[k+'0']<=b[k+'1']&&a[k+'1']>=b[k+'0']);
const topStuds=c=>(c.studs||[]).filter(s=>s.kind==='top'||s.kind==='side');
function studBox(s,plate){
  const axis=axes.indexOf(s.dir?.[1]);
  if(axis<0)return null;
  const lo=[...s.pos],hi=[...s.pos],sign=s.dir[0]==='-'?-1:1;
  for(let j=0;j<3;j++)if(j!==axis){const r=j===1?.28/plate:.28;lo[j]-=r;hi[j]+=r;}
  const h=axis===1?.45:.45*plate;
  if(sign>0)hi[axis]+=h;else lo[axis]-=h;
  return {x0:lo[0],x1:hi[0],y0:lo[1],y1:hi[1],z0:lo[2],z1:hi[2]};
}
export function auditAssemblyAccess({declarations,good=[],boxesMap,connMap,defOf,boxesCollide,partsConnected,connectorPairMatches,PLATE=.4}={}){
  const out={errors:[],info:[],verified:new Set()};
  if(declarations===undefined)return out;
  const fail=(step,code,message,parts=[],extra={})=>out.errors.push({code,step,message,parts,...extra});
  if(!Array.isArray(declarations)){fail(null,ACCESS_INVALID,'assemblyAccess 必须是数组');return out;}
  if(!declarations.length)return out;
  if(![boxesCollide,partsConnected,connectorPairMatches,defOf].every(f=>typeof f==='function'))throw new Error('assembly access requires core geometry dependencies');
  const byId=new Map(good.map(({p,def})=>[p.id,{p,def}]));
  const entry=id=>({id,p:byId.get(id).p,boxes:boxesMap.get(id)||[],conn:connMap.get(id)||{studs:[],receptors:[]}});
  const parkedEntry=(e,d)=>({...e,boxes:shift(e.boxes,d),conn:{studs:e.conn.studs.map(s=>({...s,pos:s.pos.map((v,i)=>v+d[i])})),receptors:e.conn.receptors.map(s=>({...s,pos:s.pos.map((v,i)=>v+d[i])}))}});
  const counts=new Map();for(const d of declarations)if(d&&typeof d==='object')counts.set(d.step,(counts.get(d.step)||0)+1);
  for(const d of declarations){
    const step=d?.step,begin=out.errors.length;
    if(!d||!Number.isInteger(step)||step<1){fail(step,ACCESS_INVALID,'step 必须是正整数');continue;}
    if(counts.get(step)!==1){fail(step,ACCESS_INVALID,'同一步只能声明一条完整临时拆装计划');continue;}
    const ids=d.lift?.parts,distance=d.lift?.distance,insertions=d.insertions;
    if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string')||!Number.isFinite(distance)||distance<=0){fail(step,ACCESS_INVALID,'lift.parts 必须非空且无重复，distance 必须是正的有限数');continue;}
    if(!Array.isArray(insertions)||!insertions.length||new Set(insertions.map(i=>i?.part)).size!==insertions.length){fail(step,ACCESS_INVALID,'insertions 必须非空且每个新件只声明一次');continue;}
    for(const id of ids){const e=byId.get(id);if(!e||!Number.isInteger(e.p.step)||e.p.step>=step||!boxesMap.get(id)?.length)fail(step,ACCESS_INVALID,'group 成员必须是有实体的已装件',[id]);}
    for(const ins of insertions){const e=byId.get(ins?.part);if(!e||e.p.step!==step||!boxesMap.get(ins.part)?.length||!Array.isArray(ins.path)||ins.path.length<2||!ins.path.every(vec)||ins.path.at(-1).some(v=>Math.abs(v)>EPS))fail(step,ACCESS_INVALID,'insertion 必须是本步有实体的新件，path 终位为 [0,0,0]',[ins?.part]);}
    if(out.errors.length>begin)continue;
    const group=ids.map(entry),members=new Set(ids),seen=new Set([ids[0]]);
    for(let pass=0;pass<group.length;pass++)for(const a of group)if(seen.has(a.id))for(const b of group)if(!seen.has(b.id)&&partsConnected(a.p,defOf(a.p),b.p,defOf(b.p),a.conn,b.conn))seen.add(b.id);
    if(seen.size!==group.length){fail(step,ACCESS_INVALID,'group 不是通过真实扣合连通的一整块',ids);continue;}
    const fixed=good.filter(({p})=>p.step<step&&!members.has(p.id)).map(({p})=>entry(p.id));
    const released=[];
    for(const g of group)for(const q of fixed){
      let linked=false;
      for(const s of q.conn.studs)for(const r of g.conn.receptors)if(connectorPairMatches(s,r)){
        linked=true;
        if((s.kind==='top'||s.kind==='side')&&s.dir==='+y'&&r.kind==='antistud'&&r.dir==='+y')released.push({part:q.id,moving:g.id,stud:s});
        else fail(step,ACCESS_INVALID,'外部扣合方向不允许沿 +y 拔脱',[g.id,q.id]);
      }
      for(const s of g.conn.studs)for(const r of q.conn.receptors)if(connectorPairMatches(s,r)){linked=true;fail(step,ACCESS_INVALID,'向上拔脱会把 moving 凸点压入 static 受体',[g.id,q.id]);}
      if(!linked&&partsConnected(g.p,defOf(g.p),q.p,defOf(q.p),g.conn,q.conn))fail(step,ACCESS_INVALID,'存在不能沿 +y 拔脱的外部机构扣合',[g.id,q.id]);
    }
    if(out.errors.length>begin)continue;
    const checkSegment=(e,a,b,statics,phase)=>{
      const delta=b.map((v,i)=>v-a[i]),active=delta.filter(v=>Math.abs(v)>EPS).length;
      if(active>1){fail(step,ACCESS_INVALID,'每一段只能沿一个世界轴平移',[e.id],{phase});return false;}
      const body=sweep(shift(e.boxes,a),delta);
      const studs=topStuds(e.conn).map(s=>studBox(s,PLATE)).filter(Boolean);
      const movedStuds=sweep(shift(studs,a),delta);
      for(const q of statics){
        if(boxesCollide(body,q.boxes)||boxesCollide(movedStuds,q.boxes)){fail(step,ACCESS_COLLISION,'连续扫掠会撞静态实体',[e.id,q.id],{phase});return false;}
        for(const s of topStuds(q.conn)){
          // An existing vertical clutch can only be entered/exited along its own
          // axis, staying at or above the declared final mounting plane.
          const vertical=active<=1&&Math.abs(a[0])+Math.abs(a[2])+Math.abs(b[0])+Math.abs(b[2])<EPS&&Math.min(a[1],b[1])>=-EPS;
          const clutch=vertical&&s.dir==='+y'&&e.conn.receptors.some(r=>(r.kind==='antistud'||(r.kind==='minifig'&&r.role==='socket'))&&r.dir==='+y'&&connectorPairMatches(s,r));
          const envelope=studBox(s,PLATE);
          if(envelope&&!clutch&&boxesCollide(body,[envelope])){fail(step,ACCESS_COLLISION,'连续扫掠会侵入未扣合凸点',[e.id,q.id],{phase,stud:s.pos});return false;}
          if(envelope&&boxesCollide(movedStuds,[envelope])){fail(step,ACCESS_COLLISION,'连续扫掠使两颗凸点实体相交',[e.id,q.id],{phase});return false;}
        }
      }
      return true;
    };
    const lift=[0,distance,0],zero=[0,0,0];
    for(const g of group)if(!checkSegment(g,zero,lift,fixed,'lift'))break;
    if(out.errors.length>begin)continue;
    const parked=group.map(g=>parkedEntry(g,lift));
    const workBbox=reach([...fixed,...parked].flatMap(e=>e.boxes.concat(topStuds(e.conn).map(s=>studBox(s,PLATE)).filter(Boolean))));
    const statics=[...fixed,...parked],receipts=[];
    for(const ins of insertions){
      const e=entry(ins.part),startBox=reach(shift(e.boxes,ins.path[0]));
      if(touching(startBox,workBbox)){fail(step,ACCESS_INVALID,'起点仍在工作模型包围盒内',[e.id],{phase:'start'});break;}
      for(let i=0;i<ins.path.length-1;i++)if(!checkSegment(e,ins.path[i],ins.path[i+1],statics,'insertion'))break;
      if(out.errors.length>begin)break;
      statics.push(e);receipts.push({part:e.id,path:ins.path,startBox,finalBox:reach(e.boxes)});
    }
    if(out.errors.length>begin)continue;
    // Every other part added in this step also obstructs restoration, even if
    // its ordinary insertion has not been described by this access plan.
    const newIds=new Set(insertions.map(i=>i.part));
    const restoredStatics=fixed.concat(good.filter(({p})=>p.step===step).map(({p})=>entry(p.id)));
    for(const g of group)if(!checkSegment(g,lift,zero,restoredStatics,'restore'))break;
    if(out.errors.length>begin)continue;
    for(const id of newIds)out.verified.add(`${step}|${id}`);
    out.info.push({code:ACCESS_VERIFIED,step,parts:[...newIds],lift:{parts:ids,distance},path:receipts,released:released.map(({part,moving,stud})=>({part,moving,stud:{kind:stud.kind,dir:stud.dir,pos:stud.pos}})),parked:ids,bbox:workBbox});
  }
  return out;
}
