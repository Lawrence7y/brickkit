// 黄灰小飞船重建 — lead 会话专用副本；所有件通过 on/near 确定性扣合
import fs from 'node:fs';
import { createBuilder } from '../src/core/builder.js';

const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const b = createBuilder({
  catalog,
  meta: {
    name: '黄灰小飞船（BrickKit 多角度重建）',
    front: '+z',
    photoSet: 'spaceship.photos.json',
    verificationPriority: '零件位置/几何 >> 颜色',
    description: '双三角翼喷气式小飞船：深灰机腹、黄色机身、米色机鼻、红/深红侧甲、乳白侧挂圆杆、黄色垂尾与深浅蓝双色尾喷。',
  },
});

const C = { black:0, blue:1, green:2, red:4, yellow:14, white:15, tan:19,
  darkBlue:272, lightBlue:212, darkRed:320, lavender:31, darkGray:72, lightGray:71 };
const EV = {
  front:['front_0'], right:['right_90'], left:['left_270'],
  back:['back_180'], top:['top_88'], bottom:['bottom_88'],
};
const fails = [];
function O(id, part, color, parent, target, opt = {}) {
  const opts = { id, on: parent, near: target, step: opt.step || 1,
    module: opt.module, note: opt.note, status: opt.status, evidence: opt.evidence };
  if (opt.rot !== undefined) opts.rot = opt.rot;
  if (opt.up) opts.up = opt.up;
  const r = b.tryAdd(part, color, opts);
  if (!r.ok) fails.push({ id, part, error: r.error, message: r.message });
  return r;
}
function A(id, part, color, at, opt = {}) {
  const opts = { id, at, step: opt.step || 1, module: opt.module,
    note: opt.note, status: opt.status, evidence: opt.evidence };
  if (opt.rot !== undefined) opts.rot = opt.rot;
  const r = b.tryAdd(part, color, opts);
  if (!r.ok) fails.push({ id, part, error: r.error, message: r.message });
  return r;
}
function U(id, part, color, parent, target, opt = {}) {
  const opts = { id, on: parent, under: true, near: target, step: 1,
    module: opt.module, note: opt.note, status: opt.status, evidence: opt.evidence };
  const r = b.tryAdd(part, color, opts);
  if (!r.ok) fails.push({ id, part, error: r.error, message: r.message });
  return r;
}

// 底座：机腹 6×10
A('belly', '3033', C.darkGray, [-3,0,-5], { rot:90, step:1, module:'belly',
  note:'机腹大底板 6×10', status:'confirmed', evidence:EV.bottom });

// 黄色机身骨架（叠放链）
O('fusA','3020',C.yellow,'belly',[-2,1,2], { step:2, module:'fuselage', note:'机身黄板前段 2×4', status:'confirmed', evidence:EV.top });
O('fusB','3020',C.yellow,'belly',[-2,1,-2],{ step:2, module:'fuselage', note:'机身黄板后段 2×4', status:'confirmed', evidence:EV.top });
O('fusC','3020',C.yellow,'fusA', [-2,2,2], { step:3, module:'fuselage', note:'机身黄板上层前 2×4', status:'confirmed', evidence:EV.top });
O('fusD','3020',C.yellow,'fusB', [-2,2,-2],{ step:3, module:'fuselage', note:'机身黄板上层后 2×4', status:'confirmed', evidence:EV.top });

// 三角翼（蓝底白面），扣在机腹/蓝底上
O('wingBlueL','54384',C.blue,'belly',[-3,1,-1],{ step:2, module:'wing', note:'左翼蓝底楔板 6×3', status:'confirmed', evidence:EV.bottom });
O('wingWhiteL','54384',C.white,'wingBlueL',[-4,2,-1],{ step:3, module:'wing', note:'左翼白面楔板 6×3', status:'confirmed', evidence:EV.top });
O('wingBlueR','54383',C.blue,'belly',[0,1,-1],  { step:2, module:'wing', note:'右翼蓝底楔板 6×3', status:'confirmed', evidence:EV.bottom });
O('wingWhiteR','54383',C.white,'wingBlueR',[1,2,-1],{ step:3, module:'wing', note:'右翼白面楔板 6×3', status:'confirmed', evidence:EV.top });

// 机鼻
O('noseBase','3020',C.tan,'fusC',[-2,3,4],{ step:4, module:'nose', note:'机鼻米色底板 2×4', status:'confirmed', evidence:[...EV.front,...EV.top] });
O('noseTip','3023',C.tan,'noseBase',[-1,4,6],{ step:5, module:'nose', note:'机鼻米色尖端 1×2', status:'confirmed', evidence:[...EV.front,...EV.top] });
O('canopy','3023',C.darkBlue,'noseBase',[-1,4,4],{ step:5, module:'nose', note:'深蓝座舱盖 1×2', status:'confirmed', evidence:[...EV.front,...EV.top] });
O('noseSlopeL','15068',C.darkRed,'fusC',[-3,3,3],{ step:4, module:'nose', note:'左机鼻深红弧面斜片', status:'confirmed', evidence:[EV.front,EV.left].flat() });
O('noseSlopeR','15068',C.red,'fusC',[2,3,3],{ step:4, module:'nose', note:'右机鼻红色弧面斜片', status:'confirmed', evidence:[EV.front,EV.right].flat() });

// 进气格栅 + 中央灰板
O('grilleL','2877',C.black,'fusC',[-2,3,1],{ step:4, module:'intake', note:'左黑格栅 1×2', status:'confirmed', evidence:[EV.top,EV.front].flat() });
O('grilleR','2877',C.black,'fusC',[1,3,1], { step:4, module:'intake', note:'右黑格栅 1×2', status:'confirmed', evidence:[EV.top,EV.front].flat() });
O('centerPlate','3023',C.lightGray,'fusC',[-1,3,3],{ step:4, module:'fuselage', note:'中央灰板 1×2', status:'confirmed', evidence:EV.top });

// 侧挂红砖 + 白杆
O('redBrickL','3010',C.red,'fusD',[-3,3,-2],{ step:4, module:'side', note:'左侧红砖 1×4', status:'confirmed', evidence:[EV.top,EV.left].flat() });
O('redBrickR','3010',C.red,'fusD',[2,3,-2], { step:4, module:'side', note:'右侧红砖 1×4', status:'confirmed', evidence:[EV.top,EV.right].flat() });
O('maroonPlate','3020',C.darkRed,'fusC',[-2,3,3],{ step:4, module:'side', note:'深红 2×4 板', status:'confirmed', evidence:EV.top });
O('snotL','87087',C.yellow,'redBrickL',[-3,6,-2],{ step:5, module:'side', note:'左 SNOT 核心', status:'inferred' });
O('snotR','87087',C.yellow,'redBrickR',[2,6,-2], { step:5, module:'side', note:'右 SNOT 核心', status:'inferred' });
O('rodL','3062b',C.tan,'snotL',[-4,6,-2],{ up:'+z', step:6, module:'side', note:'左乳白圆杆', status:'confirmed', evidence:EV.left });
O('rodR','3062b',C.tan,'snotR',[3,6,-2], { up:'+z', step:6, module:'side', note:'右乳白圆杆', status:'confirmed', evidence:EV.right });

// 尾部
O('tailBlock','3001',C.black,'belly',[-2,1,-5],{ step:3, module:'tail', note:'尾黑砖 2×4', status:'confirmed', evidence:[EV.back,EV.top].flat() });
O('tailFin','54383',C.yellow,'fusD',[1,3,-5],{ step:4, module:'tail', note:'黄色尾翼楔板 6×3', status:'confirmed', evidence:EV.top });
O('nozzleL','3023',C.lightBlue,'tailBlock',[-3,2,-6],{ step:4, module:'tail', note:'左尾喷浅蓝 1×2', status:'confirmed', evidence:[EV.back,EV.top].flat() });
O('nozzleR','3023',C.darkBlue,'tailBlock',[1,2,-6],{ step:4, module:'tail', note:'右尾喷深蓝 1×2', status:'confirmed', evidence:[EV.back,EV.top].flat() });
O('tailRod','3062b',C.tan,'tailBlock',[-1,2,-6],{ step:4, module:'tail', note:'尾中央乳白圆柱', status:'confirmed', evidence:EV.back });

// 机腹细节（底视可见）
U('lavL','3666',C.lavender,'belly',[-4,0,1],{ module:'belly', note:'左淡紫 1×6 条', status:'confirmed', evidence:EV.bottom });
U('lavR','3666',C.lavender,'belly',[3,0,1], { module:'belly', note:'右淡紫 1×6 条', status:'confirmed', evidence:EV.bottom });

// 保存（version 升级到 0.3，保留 evidence/status）
const model = b.model();
model.version = '0.3';
model.meta.buildScript = 'scripts/gen-spaceship-lead.mjs';
fs.mkdirSync('out/spaceship', { recursive: true });
fs.writeFileSync('out/spaceship/lead-spaceship.brick.json', JSON.stringify(model, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ saved:'out/spaceship/lead-spaceship.brick.json', parts:model.parts.length, fails }, null, 1));
