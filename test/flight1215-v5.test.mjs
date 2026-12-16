import test from 'node:test';
import assert from 'node:assert/strict';
import {createBuilder} from '../src/core/builder.js';
import {loadRepoCatalog} from '../src/core/builder/catalog-source.js';
import {validate} from '../src/core/core.js';
import {flightLabels,flightSample} from '../src/viewer/flight-motion.js';
import {createBase} from '../scripts/flight1215-v5-base.mjs';
import {groupAngle} from '../src/core/group-axes.js';

const cat=loadRepoCatalog();
const check=m=>validate(m,cat,{assemblyAudit:true,strictAssembly:true,submodel:true});
function handheld(){
  const b=createBuilder({catalog:cat,meta:{name:'机芯与底板',front:'+z',buildMode:'handheld'}});
  b.add('3022',4,{at:[0,1,0],step:1,id:'core',module:'main'});
  b.add('3022',1,{at:[0,0,0],step:2,id:'foot',module:'base'});
  b.setModules([{id:'main',label:'机芯'},{id:'base',label:'底板',subassembly:true,insertFrom:[0,-5,0]}]);
  b.setSteps([{n:1,title:'机芯'},{n:2,title:'底板'},{n:3,title:'装到底面',attach:'base'}]);
  return b.model();
}

test('手持机芯先拼、底板后装，仍检查整组回装路径和成品支撑',()=>{
  const m=handheld();
  assert.deepEqual(check(m).warnings,[]);
  m.modules[1].insertFrom=[0,5,0];
  assert.ok(check(m).warnings.some(w=>w.code==='insertion-blocked'&&w.step===3));
  m.modules[1].insertFrom=[0,0,0];
  assert.ok(check(m).warnings.some(w=>w.code==='insertion-direction'));
  delete m.meta.buildMode;
  assert.ok(check(m).warnings.some(w=>w.code==='step-order'));
  m.meta.buildMode='handheld';m.parts[0].at[1]+=2;
  assert.ok(check(m).errors.length>0);
});

test('两个独立支点不能冒充同一件手持主体',()=>{
  const m=handheld();
  m.parts.push({id:'second',part:'3024',at:[3,0,0],color:1,step:1,module:'main'},
    {id:'tie',part:'3710',at:[0,2,0],color:1,step:4,module:'main'},
    {id:'rise',part:'3024',at:[3,1,0],color:1,step:4,module:'main'});
  m.steps.push({n:4,title:'连接'});
  assert.ok(check(m).warnings.some(w=>w.code==='step-order'&&w.parts.includes('second')));
});

test('双脚在同一层锁住，合拢行程无回跳且转速连续',()=>{
  const local=loadRepoCatalog(),base=createBase(local),joint=base.mechanisms[0];
  const report=validate(base,local,{assemblyAudit:true,seamAudit:true,motionAudit:true,strictAssembly:true,submodel:true});
  assert.deepEqual([...report.errors,...report.warnings],[]);
  for(const {travel} of joint.groupAxes){
    const angle=Array.from({length:163},(_,i)=>groupAngle(joint.range,travel,i*90/162));
    assert.equal(angle[0],0);assert.equal(angle.at(-1),90);
    const increments=angle.slice(1).map((a,i)=>a-angle[i]);
    assert.ok(increments.every(v=>v>=0&&v<1.6));
    assert.ok(increments.slice(1).every((v,i)=>Math.abs(v-increments[i])<.05));
  }
});

test('四套动作均在关节限位内，结束时机身和关节回到手动姿态',()=>{
  for(const run of Object.keys(flightLabels)){
    const poses=Array.from({length:1001},(_,i)=>flightSample(run,i/1000));
    for(const [i,p] of poses.entries()){
      for(const [id,value] of Object.entries(p.joints))assert.ok(value>= (id==='detach-crown'?-1:0)&&value<=1,`${run} ${id} ${value}`);
      if(i===0||i===1000)assert.ok([p.x,p.z,p.lift,p.pitch,p.roll,p.yaw,...Object.values(p.joints)].every(v=>Math.abs(v)<1e-8));
    }
    assert.ok(poses.some(p=>p.joints['turn-crown']>.25));
  }
});
