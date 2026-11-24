import test from 'node:test';
import assert from 'node:assert/strict';
import {createBuilder} from '../src/core/builder.js';
import {validate} from '../src/core/core.js';
import {loadCatalog} from '../scripts/gen-60239-manual-v3.mjs';
import {wheelAudit} from '../scripts/gen-60239-manual-v2.mjs';
const catalog=loadCatalog();
function fixture(){
 const b=createBuilder({catalog});
 b.add('11209',0,{id:'tyre',at:[0,0,0],step:1});
 const ground=wheelAudit(b.model(),catalog).groundY;
 b.add('4740',72,{id:'base',at:[10,ground,0],allowFloat:true,step:2,accessory:true});
 b.add('59900',25,{id:'cone',on:'base',requireStudKinds:['top'],requireReceptorKinds:['antistud'],minEngagedConnectors:1,step:3,accessory:true});
 const m=b.model();m.groundSupports=[{part:'base',planeY:ground,sourceWheels:['tyre']}];return m;
}
const codes=m=>validate(m,catalog,{seamAudit:true,motionAudit:true}).errors.map(e=>e.code);

test('measured ground contact survives serialization and retains real child snap',()=>{
 const m=JSON.parse(JSON.stringify(fixture()));
 assert.deepEqual(codes(m),[]);
 assert.equal(validate(m,catalog).info.filter(i=>i.code==='ground-support').length,1);
});
test('removing the contact witness restores strict root coordinate checking',()=>{
 // 关键前提：builder 会把 opts.allowFloat 持久化进零件（builder.js:338），validate 也认这个
 // 零件级豁免（core.js:303）。所以「见证被删掉了但 allowFloat 还留着」时，浮空仍然合法——
 // 那是 allowFloat 这条**独立**的手工豁免在起作用，不是 groundSupports 失守。
 // 要验证「见证本身是承重的」，必须同时去掉零件级的 allowFloat，否则测的是另一条通道。
 const m=fixture();delete m.groundSupports;for(const p of m.parts) delete p.allowFloat;
 assert.ok(codes(m).includes('at'),'没有 groundSupports 也没有 allowFloat 时，非整数根坐标必须报 at');
});
test('inline allowFloat alone still permits the float even without a witness',()=>{
 // 反向锁定上一条的前提：allowFloat 是独立豁免，不能因为删掉见证就失效（否则 builder 的
 // 分件临时位置会在 validate 里突然报错）。这条用例把该语义钉住。
 const m=fixture();delete m.groundSupports;
 assert.deepEqual(codes(m),[],'零件自带 allowFloat 时，缺见证也不应报 at');
});
test('forged ground height is rejected',()=>{
 const m=fixture();m.groundSupports[0].planeY+=0.25;assert.ok(codes(m).includes('ground-support'));
});
test('a floating root cannot use a valid tyre witness',()=>{
 const m=fixture();m.parts.find(p=>p.id==='base').at[1]+=0.25;assert.ok(codes(m).includes('ground-support'));
});
test('missing and duplicate tyre references are rejected',()=>{
 for(const refs of [[],['unknown'],['tyre','tyre']]){const m=fixture();m.groundSupports[0].sourceWheels=refs;assert.ok(codes(m).includes('ground-support'));}
});
test('fractional child permission does not make a forged snap valid',()=>{
 const m=fixture();m.parts.find(p=>p.id==='cone').at[0]+=0.25;const v=codes(m);assert.ok(v.includes('mount-disconnected')||v.includes('floating'));
});
test('ground contact never exempts material overlap',()=>{
 const m=fixture(),base=m.parts.find(p=>p.id==='base');m.parts.push({...base,id:'other-base',at:[...base.at]});m.groundSupports.push({...m.groundSupports[0],part:'other-base'});assert.ok(codes(m).includes('overlap'));
});
