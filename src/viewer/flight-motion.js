import { Matrix4, Euler, Vector3 } from 'three';

const smooth = x => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
const rad = Math.PI / 180;
const runs = { flight: 13, patrol: 8, check: 7, hover: 9 };
const idle = ['patrol', 'check', 'hover'];
export const flightLabels = {flight:'起飞巡航',patrol:'左右巡看',check:'翼面自检',hover:'收脚悬停'};

// All parameters are relative to the saved manual pose. No transforms are written into the model.
export function flightSample(run, u) {
  const ramp = (a,b) => smooth((u-a)/(b-a));
  const hold = (a,b,c,d) => ramp(a,b)-ramp(c,d);
  const t = 2*Math.PI*u, wave = Math.sin(t), weight = hold(0,.15,.85,1);
  let lift=0, x=0, z=0, roll=0, pitch=0, yaw=0, fold=0, turn=0, wings=[0,0,0,0];
  let stage = flightLabels[run];
  if (run === 'check') {
    wings = [0,.11,.055,.165].map(delay => hold(.04+delay,.19+delay,.23+delay,.4+delay) + hold(.6,.74,.8,1));
    turn=hold(.13,.45,.6,.91)*.5;
    stage = u < .58 ? '逐翼检查' : '四翼联动';
  } else if (run === 'patrol') {
    turn=hold(.02,.36,.45,.98)*(.84+.12*Math.cos(3*t));
    yaw=weight*wave*19;
    wings=[.05,.46,.13,.54].map(d=>hold(d,d+.12,d+.2,d+.38)*.64);
  } else {
    const hover=run==='hover', air=hold(0,.18,.82,1), bank=hold(.22,.36,.64,.78);
    lift=air*(1.65+.21*Math.sin(3*t));
    // The fold slider already encodes the two measured axes and the easing at the endpoints.
    const linear=v=>Math.min(1,Math.max(0,v));
    fold=linear((u-.105)/.225)-linear((u-.67)/.225);
    x=bank*wave*(hover?.55:2.35); z=bank*Math.cos(2*t)*(hover?.35:1.15);
    roll=bank*wave*(hover?8:24); pitch=air*(Math.sin(2*t)*5-3);
    yaw=bank*Math.sin(1.5*t)*(hover?18:46);
    turn=hold(.14,.46,.54,.91)*(hover?.6:1);
    wings=[1,-1,1,-1].map((side,i)=>air*(.46+.26*side*wave+.16*Math.sin(2*t+(i<2?0:Math.PI))));
    stage = u < .11 ? '垂直起飞' : u < .33 ? '收起支柱' : u < .67 ? (hover?'悬停观察':'倾侧转弯') : u < .9 ? '放下支柱' : '平稳落地';
  }
  return {stage, x, lift, z, roll, pitch, yaw, joints:{fold,'turn-crown':turn,'front-arm0':wings[0],'front-arm1':wings[1],
    'back-arm0':wings[2],'back-arm1':wings[3],'detach-crown':-weight}};
}

export function createFlightMotion(scene, dirty, muted=false) {
  const S=scene.S, body=new Matrix4(), rotation=new Euler(), center=new Vector3();
  const saved=new Map(), released=new Set();
  const hub=S.byId.get('bore');
  if (hub) center.setFromMatrixPosition(hub.base);
  center.y=S.size.y*.52;
  let last=performance.now(),next=0,run=null,time=0,returnTime=null,stage='';
  const markActivity=(now=performance.now())=>{ last=now; };
  function draw(amount) {
    const f=flightSample(run,time/runs[run]);
    stage=returnTime===null?f.stage:'归位';
    rotation.set(f.pitch*rad*amount,f.yaw*rad*amount,f.roll*rad*amount,'YXZ');
    body.makeRotationFromEuler(rotation);
    const e=body.elements, {x,y,z}=center;
    body.setPosition(x+amount*f.x-e[0]*x-e[4]*y-e[8]*z,y+amount*f.lift-e[1]*x-e[5]*y-e[9]*z,z+amount*f.z-e[2]*x-e[6]*y-e[10]*z);
    for(const [mm,base] of saved){
      if(released.has(mm))continue;
      const a=f.joints[mm.m.id]??0;
      mm.cur=base+amount*Math.abs(a)*((a<0?mm.lo:mm.hi)-base);
    }
    for(const o of S.objs){
      o.motionActive=amount>0;
      if(o.motionActive)o.motionMat.copy(body);else o.motionMat.identity();
      scene.compose(o,o.group.matrix,false);o.group.matrixWorldNeedsUpdate=true;
    }
    dirty();
  }
  function stop({immediate=false}={}) {
    markActivity();
    if(!run)return false;
    if(!immediate){returnTime??=0;return false;}
    draw(0);run=null;stage='';returnTime=null;saved.clear();released.clear();return false;
  }
  function start({sequence='flight'}={}) {
    if(!Object.hasOwn(runs,sequence)||S.stepIdx!==S.steps.length-1||S.explode.target>0)return false;
    stop({immediate:true});
    for(const mm of S.mechs)saved.set(mm,mm.cur);
    time=0;run=sequence;draw(1);return true;
  }
  function update(dt,{reduceMotion=false}={}) {
    if(!run)return false;
    if(reduceMotion||S.stepIdx!==S.steps.length-1||S.explode.target>0){stop({immediate:true});return true;}
    if(returnTime!==null){
      returnTime+=dt;
      if(returnTime>=.55)stop({immediate:true});else draw(1-smooth(returnTime/.55));
    }else{
      time+=dt;
      if(time>=runs[run])stop({immediate:true});else draw(1);
    }
    return true;
  }
  function release(id){
    if(!run)return;
    stop();
    for(const mm of saved.keys())if(mm.m.id===id)released.add(mm);
  }
  return {start,playEntrance:()=>!muted&&start(),replay:start,playIdleCue:(opts={})=>start({sequence:idle[next++%idle.length],...opts}),
    update,stop,release,interrupt:()=>stop(),markActivity,toggle:()=>run?stop():start(),
    setMuted(flag){muted=Boolean(flag);markActivity();if(muted)stop();return muted;},
    shouldTriggerIdle:(now,enabled)=>enabled&&!muted&&!run&&now-last>=12000&&S.mechs.every(mm=>mm.cur===mm.target),
    getState:()=>({active:!!run,running:!!run&&returnTime===null,mode:'flight',archetype:'flight',phase:!run?'rest':returnTime!==null?'returning':run==='flight'?'entrance':'idle_cue',simT:time,muted,sequence:run,stage}),
  };
}
