import { groupAngle } from '../core/group-axes.js';

const smooth = t => t*t*(3-2*t);

// Keep the declared coupled path intact. Redistribute playback time at steep
// sections by the largest joint displacement, never by easing axes separately.
export function jointClock(m, from, to) {
  const travels = m.groupAxes?.map(g=>g.travel).filter(Boolean) || [];
  if (!travels.length || from === to) return t => from+(to-from)*smooth(t);
  const knots = new Set([from,to]);
  for (const travel of travels) {
    for (const point of travel) {
      const x=Array.isArray(point)?point[0]:point;
      if (x>Math.min(from,to)&&x<Math.max(from,to)) knots.add(x);
    }
  }
  const xs=[...knots].sort((a,b)=>from<to?a-b:b-a), lengths=[0];
  let prev=travels.map(g=>groupAngle(m.range,g,from));
  for(let i=1;i<xs.length;i++) {
    const angles=travels.map(g=>groupAngle(m.range,g,xs[i]));
    const delta=Math.max(...angles.map((a,j)=>Math.abs(a-prev[j])));
    // Preserve holds and gently varying authored timing, stretch abrupt jumps.
    lengths.push(lengths[i-1]+Math.max(Math.abs(xs[i]-xs[i-1]),delta/2));
    prev=angles;
  }
  return t=>{
    const distance=lengths.at(-1)*smooth(t);
    let i=1;
    while(i<xs.length-1&&lengths[i]<distance)i++;
    return xs[i-1]+(xs[i]-xs[i-1])*(distance-lengths[i-1])/(lengths[i]-lengths[i-1]);
  };
}

export function advanceJoint(mm, dt, reduced=false) {
  const {target,cur,lo,hi,m}=mm;
  if(reduced || cur===target || hi<=lo){mm.tween=null;mm.cur=target;return;}
  if(!mm.tween||mm.tween.target!==target||mm.tween.last!==cur){
    const authored=Number.isFinite(m.durationSeconds)&&m.durationSeconds>0;
    const full=authored?m.durationSeconds:m.type==='hinge'?Math.min(2.4,Math.max(.6,(hi-lo)/90)): .85;
    const duration=Math.max(Math.min(.12,full),full*Math.abs(target-cur)/(hi-lo));
    mm.tween={target,duration,elapsed:0,at:jointClock(m,cur,target)};
  }
  const tween=mm.tween;
  tween.elapsed+=Math.max(0,dt);
  mm.cur=tween.elapsed>=tween.duration-1e-9?target:tween.at(tween.elapsed/tween.duration);
  tween.last=mm.cur;
  if(mm.cur===target)mm.tween=null;
}
