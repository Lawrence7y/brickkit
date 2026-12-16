import test from 'node:test';
import assert from 'node:assert/strict';
import {Vector3} from 'three';
import {createBase} from '../scripts/gen-flight1215-v3-base.mjs';
import {validate, partConnectors, partBoxes, PLATE, rotateAboutPivot, sweepGroupCollision} from '../src/core/core.js';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {buildMotionContext, admitJointRequest, inspectJoint} from '../src/editor/motion-check.js';
import {mechMatrix} from '../src/viewer/geom.js';
import {buildPartToRestMap} from '../src/core/geom/angled-subassembly.js';
const cat=loadRepoCatalog();
const options={seamAudit:true,motionAudit:true,assemblyAudit:true,strictAssembly:true,submodel:true};
const find=(m,id)=>m.parts.find(p=>p.id===id);
const boxes=p=>partBoxes(p,cat.parts[p.part]);

test('both real shafts accepted and both rows close on the opposite brick',()=>{
  const m=createBase(),j=m.mechanisms[0],r=validate(m,cat,options);
  assert.deepEqual(r.errors,[]);assert.deepEqual(r.warnings,[]);
  const ctx=buildMotionContext(m,cat);
  for(const [base,end] of [[0,90],[90,0],[0,45],[45,90]]) assert.equal(admitJointRequest(ctx,'fold',end,{base}).ok,true);
  for(const [i,side] of ['front','back'].entries()){
    const {axis,pivot}=j.groupAxes[i];
    const bar=find(m,side+'-bar');
    assert.deepEqual(partConnectors(bar,cat.parts[bar.part]).studs[2].pos,pivot);
    const p=find(m,side+'-sole'),b=boxes(p)[0];
    for(const degrees of [0,23,45,72,90]){
      const pt=[b.x0,b.y0,b.z0];
      const angle=90*Math.max(0,Math.min(1,(degrees-(i?0:10))/80));
      const [x,y,z]=rotateAboutPivot(pivot,axis,angle,pt);
      const actual=new Vector3(pt[0],pt[1]*PLATE,pt[2]).applyMatrix4(mechMatrix(j,degrees,undefined,p.id));
      assert.ok(actual.distanceTo(new Vector3(x,y*PLATE,z))<1e-5);
    }
    const target=boxes(find(m,(i?'front':'back')+'-brick'))[0];
    const opposite=j.groupAxes[1-i];
    const a=rotateAboutPivot(pivot,axis,90,[0,b.y0,b.z0]);
    const q=rotateAboutPivot(opposite.pivot,opposite.axis,90,[0,target.y0,-b.z0]);
    assert.ok(Math.abs(a[2]-q[2])<1e-8);
  }
  j.restAngle=45;
  const map=buildPartToRestMap(m);
  assert.equal(map.get('back-sole').restAngle,50.625);
  assert.equal(map.get('front-sole').restAngle,39.375);
  assert.deepEqual(map.get('back-sole').pivot,j.groupAxes[1].pivot);
  assert.deepEqual(map.get('front-sole').axis,j.groupAxes[0].axis);
});

test('invalid, missing and displaced group axes fail instead of falling back to the first bearing',()=>{
  for(const corrupt of [a=>a.pop(),a=>a[1].travel=[15,15],a=>a[0].travel=[0,95],a=>a[1].axis.fill(0),a=>a[1].pivot[2]+=1,a=>a[1].axis=[0,1,0]]){
    const m=createBase();corrupt(m.mechanisms[0].groupAxes);
    const r=validate(m,cat,options);
    assert.ok(r.errors.some(e=>e.code==='mech-axis'));
    assert.equal(inspectJoint(buildMotionContext(m,cat),'fold').supported,false);
  }
});

test('equal-speed motion catches the thin intersection before a flush final pose',()=>{
  const m=createBase();for(const a of m.mechanisms[0].groupAxes)delete a.travel;
  assert.ok(validate(m,cat,options).errors.some(e=>e.code==='mech-collision'));
  assert.equal(admitJointRequest(buildMotionContext(m,cat),'fold',90,{base:70}).ok,false);
});

test('putting both stepped strips on the same row blocks folding in CLI and editor',()=>{
  const m=createBase();for(const id of ['back-strip','back-sole'])find(m,id).at[2]-=1;
  const r=validate(m,cat,options);
  assert.ok(r.errors.some(e=>e.code==='mech-collision'));
  const ctx=buildMotionContext(m,cat);
  assert.equal(admitJointRequest(ctx,'fold',90,{base:0}).ok,false);
});

test('each moving group is checked against static parts using its own pivot',()=>{
  const m=createBase();const j=m.mechanisms[0];
  const blocker={id:'blocker',part:'3005',color:0,at:[0,-1,-2],step:1};
  m.parts.push(blocker);
  const groups=j.groups.map((ids,i)=>({...j.groupAxes[i],items:ids.map(id=>({id,boxes:boxes(find(m,id))}))}));
  const hit=sweepGroupCollision(j,groups,[{id:blocker.id,boxes:boxes(blocker)}]);
  assert.ok(hit.some(h=>h.groupA===1&&h.groupB===-1));
  assert.ok(validate(m,cat,options).errors.some(e=>e.code==='mech-clearance'&&e.msg.includes('back-')));
});
