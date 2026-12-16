import test from 'node:test';
import assert from 'node:assert/strict';
import {Vector3} from 'three';
import {createBase} from '../scripts/gen-flight1215-v3-base.mjs';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {validGroupAxes,groupAngle} from '../src/core/group-axes.js';
import {validate} from '../src/core/core.js';
import {buildMotionContext,admitJointRequest} from '../src/editor/motion-check.js';
import {mechMatrix} from '../src/viewer/geom.js';
import {isUnderStep} from '../src/viewer/booklet.js';
const cat=loadRepoCatalog();
function example(){
  const model=createBase(),joint=model.mechanisms[0];
  joint.groupAxes[0].travel=[[0,0],[20,35],[40,35],[70,83],[90,90]];
  joint.groupAxes[1].travel=[[0,0],[20,15],[40,57],[70,90],[90,90]];
  return {model,joint};
}
test('mirrored motion can pause, cross and finish on separate slider intervals',()=>{
  const {model,joint}=example();assert.ok(validGroupAxes(joint));
  const [front,back]=joint.groupAxes;
  assert.equal(groupAngle(joint.range,front.travel,30),35);
  assert.equal(groupAngle(joint.range,back.travel,30),36);
  assert.equal(groupAngle(joint.range,back.travel,75),90);
  for(const [i,deg] of [35,-36].entries()){
    const matrix=mechMatrix(joint,30,undefined,joint.groups[i][0]);
    const normal=new Vector3(0,1,0).transformDirection(matrix);
    assert.ok(Math.abs(normal.z-Math.sin(deg*Math.PI/180))<1e-9);
  }
  assert.deepEqual(validate(model,cat,{motionAudit:true}).errors,[]);
  const ctx=buildMotionContext(model,cat);
  for(const [base,end] of [[0,90],[90,30],[30,75],[75,0]])assert.equal(admitJointRequest(ctx,'fold',end,{base}).ok,true);
});
test('a short synchronized collision between normal sample positions cannot be skipped',()=>{
  const {model,joint}=example();
  for(const g of joint.groupAxes)g.travel=[[0,0],[42,70],[42.2,90],[90,90]];
  assert.ok(validate(model,cat,{motionAudit:true}).errors.some(e=>e.code==='mech-collision'));
  assert.equal(admitJointRequest(buildMotionContext(model,cat),'fold',43,{base:41}).ok,false);
});
test('invalid keyframe sequences are rejected; scalar two-point intervals still work',()=>{
  const {joint}=example();
  for(const path of [[[0,0],[0,90]],[[0,0],[30,80],[55,75],[90,90]],[[0,0],[90,89]],[[0,0],4],[[0,0],[91,90]],[[0,0],[50,NaN],[90,90]]]){
    joint.groupAxes[1].travel=path;assert.equal(validGroupAxes(joint),false);
  }
  joint.groupAxes[1].travel=[10,90];assert.ok(validGroupAxes(joint));assert.equal(groupAngle(joint.range,[10,90],50),45);
});
test('reverse snapping a side plate or inserting a pin does not require turning the page view upside down',()=>{
  const p={part:'3023',at:[0,0,0],up:'+x',snap:{under:true,receptor:0}};
  assert.equal(isUnderStep([p]),false);
  assert.equal(isUnderStep([{...p,up:'+y'}]),true);
  assert.equal(isUnderStep([{...p,part:'4274',up:'+z',rot:90,snap:{under:true,receptor:1}}]),false);
});
