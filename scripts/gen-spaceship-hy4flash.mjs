// yellow-gray-spaceship — clean rebuild with explicit layered coordinates
// +z = nose, -z = tail, +x = right, y = plates up
import fs from 'node:fs';
import path from 'node:path';
import { createBuilder } from '../src/core/builder.js';

const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const b = createBuilder({
  catalog,
  meta: {
    name: 'yellow-gray-spaceship',
    front: '+z',
    photoSet: 'spaceship.photos.json',
    verificationPriority: '零件位置/几何 >> 颜色',
    description: '黄灰小飞船：深灰机腹、黄色机身、米色楔形机鼻、红色侧砖与乳白侧杆、白面蓝底双三角翼、黄色尾翼与深浅蓝双色尾喷。',
  },
});

const C = { black:0, blue:1, red:4, yellow:14, white:15, tan:19,
  darkBlue:272, lightBlue:212, darkRed:320, lavender:31, darkGray:72, lightGray:71 };
const EV = { front:['front_0'], right:['right_90'], left:['left_270'],
  back:['back_180'], top:['top_88'], bottom:['bottom_88'] };

const fails = [];
function A(id, part, color, at, opt = {}) {
  const o = { id, at, step: opt.step || 1, module: opt.module,
    note: opt.note, status: opt.status, evidence: opt.evidence };
  if (opt.rot !== undefined) o.rot = opt.rot;
  if (opt.up) o.up = opt.up;
  const r = b.tryAdd(part, color, o);
  if (!r.ok) fails.push({ id, part, error: r.error, message: r.message });
  return r;
}

// ---- y=0: belly (dark gray 6x10) ----
A('belly','3033',C.darkGray,[-3,0,-5],{rot:90,step:1,module:'belly',
  note:'机腹 6×10 底板',status:'confirmed',evidence:EV.bottom});

// ---- y=1: lower fuselage (yellow), wing undersides (blue), nose/tail extensions ----
A('fusL1','3020',C.yellow,[-2,1,-4],{rot:90,step:2,module:'fuselage',note:'机身下层黄板 后段',status:'confirmed',evidence:EV.top});
A('fusL2','3020',C.yellow,[-2,1,0],{rot:90,step:2,module:'fuselage',note:'机身下层黄板 中段',status:'confirmed',evidence:EV.top});
A('fusL3','3020',C.yellow,[0,1,-4],{rot:90,step:2,module:'fuselage',note:'机身下层黄板 后段右',status:'confirmed',evidence:EV.top});
A('fusL4','3020',C.yellow,[0,1,0],{rot:90,step:2,module:'fuselage',note:'机身下层黄板 中段右',status:'confirmed',evidence:EV.top});

// wings extend along X (rot90): left x=-8..-3, right x=2..7, z=-2..0
// 单件翼板（蓝底白面分开改由单色板近似，避免双件悬臂）

// nose extension (tan) forward beyond belly, tail extension (black) backward
A('noseL1','3020',C.tan,[-2,1,4],{rot:90,step:2,module:'nose',note:'机鼻下层米板左',status:'confirmed',evidence:[...EV.top,...EV.front]});
A('noseL2','3020',C.tan,[0,1,4],{rot:90,step:2,module:'nose',note:'机鼻下层米板右',status:'confirmed',evidence:[...EV.top,...EV.front]});
A('tailL1','3020',C.black,[-2,1,-8],{rot:90,step:2,module:'tail',note:'机尾下层黑板左',status:'confirmed',evidence:EV.back});
A('tailL2','3020',C.black,[0,1,-8],{rot:90,step:2,module:'tail',note:'机尾下层黑板右',status:'confirmed',evidence:EV.back});

// ---- y=2: upper fuselage, nose upper, yellow tail fin ----
A('fusU1','3020',C.yellow,[-2,2,-4],{rot:90,step:3,module:'fuselage',note:'机身上层黄板 后段',status:'confirmed',evidence:EV.top});
A('fusU2','3020',C.yellow,[-2,2,0],{rot:90,step:3,module:'fuselage',note:'机身上层黄板 中段',status:'confirmed',evidence:EV.top});
A('fusU3','3020',C.yellow,[0,2,-4],{rot:90,step:3,module:'fuselage',note:'机身上层黄板 后段右',status:'confirmed',evidence:EV.top});
A('fusU4','3020',C.yellow,[0,2,0],{rot:90,step:3,module:'fuselage',note:'机身上层黄板 中段右',status:'confirmed',evidence:EV.top});

A('wingL','54384',C.white,[-8,1,-2],{rot:90,step:2,module:'wing',note:'左翼白楔板 6×3',status:'confirmed',evidence:EV.top});
A('wingR','54383',C.white,[2,1,-2],{rot:90,step:2,module:'wing',note:'右翼白楔板 6×3',status:'confirmed',evidence:EV.top});

A('noseU1','3020',C.tan,[-2,2,4],{rot:90,step:3,module:'nose',note:'机鼻上层米板左',status:'confirmed',evidence:[...EV.top,...EV.front]});
A('noseU2','3020',C.tan,[0,2,4],{rot:90,step:3,module:'nose',note:'机鼻上层米板右',status:'confirmed',evidence:[...EV.top,...EV.front]});

// yellow tail fin: 6x3 wedge along z, on tail extensions
A('tailFin','41769',C.yellow,[-1,2,-9],{step:3,module:'tail',note:'黄色尾翼楔板',status:'confirmed',evidence:EV.top});

// ---- y=3: top details (canopy, nose cone, grilles, red bricks, nozzles) ----
A('canopy','3023',C.darkBlue,[-1,3,1],{step:4,module:'nose',note:'深蓝座舱盖 1×2',status:'confirmed',evidence:[...EV.front,...EV.top]});
A('noseCone','15068',C.tan,[-1,3,6],{step:4,module:'nose',note:'米色弧面机鼻锥',status:'confirmed',evidence:[...EV.front,...EV.top]});

A('grilleL','2877',C.black,[-1,3,-1],{rot:90,step:4,module:'intake',note:'左黑格栅 1×2',status:'confirmed',evidence:[...EV.top,...EV.front]});
A('grilleR','2877',C.black,[0,3,-1],{rot:90,step:4,module:'intake',note:'右黑格栅 1×2',status:'confirmed',evidence:[...EV.top,...EV.front]});

// red side bricks on both sides at mid-body
A('redBrickL','3010',C.red,[-3,3,-2],{step:4,module:'side',note:'左侧红砖 1×4',status:'confirmed',evidence:[...EV.top,...EV.left]});
A('redBrickR','3010',C.red,[1,3,2],{step:4,module:'side',note:'右侧红砖 1×4',status:'confirmed',evidence:[...EV.top,...EV.right]});

// tail nozzles: light blue (left), dark blue (right)
A('nozzleL','3023',C.lightBlue,[-2,2,-5],{step:3,module:'tail',note:'左尾喷 浅蓝 1×2',status:'confirmed',evidence:[...EV.back,...EV.top]});
A('nozzleR','3023',C.darkBlue,[0,2,-5],{step:3,module:'tail',note:'右尾喷 深蓝 1×2',status:'confirmed',evidence:[...EV.back,...EV.top]});

// ---- save brickbuild 0.3 ----
const model = b.model();
model.version = '0.3';
model.meta.buildScript = 'scripts/gen-spaceship-hy4flash.mjs';
const out = 'out/bench-tiers/hy4flash/spaceship.brick.json';
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(model, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ saved: out, parts: model.parts.length, fails }, null, 1));
