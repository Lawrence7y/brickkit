import { admitJointRequest, buildMotionContext } from '../motion-check.js';
import { jointClock } from '../joint-timing.js';

// Each cue starts from the current manual pose. Only one independent joint is
// driven at a time. A declared multi-axis hinge still moves as one mechanism.
export function createIdleCues(scene, catalog, classification) {
  const {S}=scene;
  const joints=S.mechs.filter(mm=>!mm.duplicate && ['hinge','slide'].includes(mm.m.type));
  let cursor=0, rotation=0, context;
  function nextJoint() {
    if (!joints.length || S.mechs.some(mm=>mm.cur!==mm.target)) return null;
    context ??= buildMotionContext(S.model,catalog);
    const values=Object.fromEntries(S.mechs.map(mm=>[mm.m.id,mm.cur]));
    for(let i=0;i<joints.length;i++) {
      const mm=joints[cursor++%joints.length];
      const {m,lo,hi,cur:base}=mm;
      for(const end of [lo,hi].sort((a,b)=>Math.abs(b-base)-Math.abs(a-base))) {
        if(!Number.isFinite(end)||Math.abs(end-base)<1e-6)continue;
        const forward=admitJointRequest(context,m.id,end,{base,values,clamp:false});
        if(!forward.ok)continue;
        const back=admitJointRequest(context,m.id,base,{base:end,values:{...values,[m.id]:end},clamp:false});
        if(!back.ok)continue;
        const duration=Number.isFinite(m.durationSeconds)&&m.durationSeconds>0?m.durationSeconds:Math.max(1.2,Math.min(3,Math.abs(end-base)/70));
        return {mm,base,at:jointClock(m,base,end),duration:duration*2+.45};
      }
    }
    return null;
  }
  return function choose({sequence,restYaw=0}={}) {
    const names=joints.length?['joint','inspect','showcase']:['inspect','detail','showcase'];
    const mode=sequence||names[rotation++%names.length];
    if(mode==='showcase')return null;
    const joint=mode==='joint'?nextJoint():null;
    const duration=joint?.duration??4.2;
    const air=['aircraft','rocket'].includes(classification.archetype);
    const side=mode==='detail'?-1:1;
    const height=air?Math.min(1.2,classification.scale*.32):0;
    let last=joint?.base;
    if(joint)joint.mm.showcaseOwned=true;
    return {
      duration, label:joint?.mm.m.label||joint?.mm.m.id||(side===1?'左右巡看':'细节展示'),
      frame(t){
        const u=Math.min(1,t/duration),wave=Math.sin(2*Math.PI*u),weight=Math.sin(Math.PI*u)**2;
        if(joint&&joint.mm.showcaseOwned){
          const progress=Math.min(1,Math.min(t,duration-t)/((duration-.45)/2));
          joint.mm.cur=last=joint.at(progress);
        }
        const turn=joint?.mm ? 0 : side*weight*(side===1?.58*wave:.35);
        const lift=joint?0:height*weight;
        return {bodyPose:{pos:{x:0,y:lift,z:0},yaw:restYaw+turn,pitch:0,roll:lift*.12*wave,scaleY:1},
          restYawOffset:restYaw,lightPulse:{active:true,mode:'warm',phase:u,intensity:weight*(.6+.3*wave)},propPoses:[],vfxCommands:[]};
      },
      returning(alpha){if(joint?.mm.showcaseOwned)joint.mm.cur=joint.base+(last-joint.base)*alpha;},
      release(){if(joint)joint.mm.showcaseOwned=false;},
      reset(){if(joint?.mm.showcaseOwned){joint.mm.cur=joint.base;joint.mm.showcaseOwned=false;}},
    };
  };
}
