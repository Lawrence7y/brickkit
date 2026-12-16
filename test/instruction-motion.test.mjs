import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createBuilder,planAutoSteps } from '../src/core/builder.js';
import { loadRepoCatalog } from '../src/core/builder/catalog-source.js';
import { guideFrame,stepPlan } from '../src/core/assembly/mounts.js';
import { validate,partConnectors,snapPart } from '../src/core/core.js';
import { advanceJoint,jointClock } from '../src/editor/joint-timing.js';
import { createIdleCues } from '../src/editor/showcase/idle-cues.js';
import { buildMotionContext,inspectJoint } from '../src/editor/motion-check.js';
import { createShowcaseDirector } from '../src/editor/showcase/director.js';

const catalog=loadRepoCatalog();
const sample=name=>JSON.parse(fs.readFileSync(new URL(`../examples/${name}.brick.json`,import.meta.url)));
for (const name of ['cottage','mecha']) test(`${name}: plan, attach and replay without changing the source`,()=>{
  const src=sample(name),before=structuredClone(src);
  const r=planAutoSteps(src,catalog,{guide:true});
  assert.deepEqual(src,before);assert.equal(r.guideFallback,false);assert.deepEqual(r.errors,[]);
  assert.deepEqual(r.warnings.filter(w=>['step-order','insertion-blocked','sub-attach-order'].includes(w.code)),[]);
  const plan=stepPlan(r.model), seen=new Set();
  assert.ok(plan.subs.size>0);assert.equal(plan.steps[0].sub,null);
  for(const [i,st] of plan.steps.entries()){
    const frame=guideFrame(plan,i);assert.ok(st.note&&st.title);
    assert.ok(st.parts.length<=2);
    for(const id of st.parts){assert.ok(!seen.has(id));seen.add(id);}
    if(st.attach){assert.equal(st.parts.length,0);assert.ok(frame.added.every(id=>seen.has(id)));assert.equal(frame.offset.filter(Boolean).length,1);}
    if(st.sub)assert.ok(frame.visible.every(id=>plan.partSub.get(id)===st.sub));
    assert.ok(frame.added.every(id=>frame.visible.includes(id)));
  }
  assert.equal(seen.size,src.parts.length);assert.equal(guideFrame(plan,plan.steps.length-1).visible.length,seen.size);
  const geometry=({step,...p})=>p;
  assert.deepEqual(src.parts.map(geometry),r.model.parts.map(geometry));
  assert.deepEqual(r.model.mechanisms,src.mechanisms);
});

test('core first even above detachable feet, independent of source order and module IDs',()=>{
  const b=createBuilder({catalog,modules:[{id:'aaa',label:'支脚'},{id:'core',label:'机身'}]});
  for(const [i,module] of ['aaa','aaa','core','core','core'].entries())b.add('3022',1,{id:`piece${i}`,module,at:[0,i,0],step:1});
  const r=b.autoStep({guide:true,maxPerStep:1}),m=b.model(),p=stepPlan(m);
  assert.equal(r.guideFallback,false);assert.equal(m.meta.buildMode,'handheld');
  assert.equal(p.steps.at(-1).attach,'aaa');assert.equal(p.mods.get('aaa').insertFrom[1],-10);
  assert.equal(p.steps[0].sub,null);assert.ok(p.steps.every(s=>s.parts.length<=1));
  assert.deepEqual(validate(m,catalog,{assemblyAudit:true}).warnings,[]);
});

test('a physically disconnected grouping cannot be detached as a single unit',()=>{
  const b=createBuilder({catalog,modules:[{id:'ends'},{id:'core'}]});
  for(const [i,module] of ['ends','core','core','ends'].entries())b.add('3022',1,{id:`p${i}`,module,at:[0,i,0],step:1});
  b.autoStep({guide:true});assert.equal(stepPlan(b.model()).subs.size,0);
});

test('motion audit flags uncovered bearings without automatically making them movable',()=>{
  const m=sample('cottage');m.mechanisms=m.mechanisms.filter(j=>j.type==='removable');
  const report=validate(m,catalog,{motionAudit:true});
  assert.ok(report.stats.motionCoverage.unchecked.some(c=>c.parts.includes('p062')));
  assert.ok(report.info.some(i=>i.code==='unverified-hinge'));assert.equal(m.mechanisms.length,1);
});

test('measured single clips accept real offsets on both sides of a continuous shaft',()=>{
  const bar={part:'48336',id:'a',at:[0,0,0],connectorFrame:'ldraw'};
  for(const part of ['61252','6019'])for(const along of [-.5,.5]){
    const p=snapPart(bar,catalog.parts[bar.part],2,{part,rot:180,up:'+y',connectorFrame:'ldraw'},catalog.parts[part],1,{along});
    const clip=partConnectors(p,catalog.parts[part]).receptors[1];assert.equal(clip.pos[0],1+along);assert.equal(clip.pos[1],.75);
  }
});

test('generic manual motion eases, reverses from current pose, and reaches both endpoints',()=>{
  const m={type:'hinge',range:[-30,0],durationSeconds:1};const mm={m,lo:-30,hi:0,target:-30,cur:0};
  advanceJoint(mm,.1);assert.ok(mm.cur<0&&mm.cur>-3);advanceJoint(mm,.4);assert.equal(mm.cur,-15);
  mm.target=0;advanceJoint(mm,.01);assert.ok(mm.cur>-15&&mm.cur<-14);advanceJoint(mm,.5);assert.equal(mm.cur,0);
  mm.target=-30;advanceJoint(mm,.01,true);assert.equal(mm.cur,-30);
  const extreme={range:[0,90],groupAxes:[{travel:[[0,0],[40,5],[41,85],[90,90]]}]};
  const at=jointClock(extreme,0,90);assert.ok(at(.5)>40&&at(.5)<41);
});

test('generic cues drive both coaxial groups, rotate the selection, and leave removable parts alone',()=>{
  const model=sample('mecha');
  const mechs=model.mechanisms.map(m=>({m,lo:m.range?.[0]??0,hi:m.range?.[1]??1,cur:0,target:0}));
  const choose=createIdleCues({S:{model,mechs}},catalog,{archetype:'creature',scale:1});
  for(const i of [0,1]){
    const cue=choose({sequence:'joint'});cue.frame(cue.duration/2);
    assert.equal(mechs[i].cur,i?30:-30);assert.ok(mechs.every((m,k)=>k===i||m.cur===0));
    cue.returning(.5);assert.equal(mechs[i].cur,i?15:-15);cue.reset();assert.ok(mechs.every(m=>m.cur===0));
  }
  model.mechanisms[0].groups.pop();
  assert.equal(inspectJoint(buildMotionContext(model,catalog),'wings_front').supported,false);
});

test('idle clock survives immediate reset with a performance.now time origin',()=>{
  const d=createShowcaseDirector();d.configure({archetype:'creature'});d.stop({immediate:true,nowMs:100});
  assert.equal(d.shouldTriggerIdle(12099,true),false);assert.equal(d.shouldTriggerIdle(12100,true),true);
});
