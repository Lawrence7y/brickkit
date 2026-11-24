// FLAT spaceship variant — minimize y-extent to match long/low side silhouette
import fs from 'node:fs';
import path from 'node:path';
import { createBuilder } from '../src/core/builder.js';
const catalog = JSON.parse(fs.readFileSync('catalog/parts.json','utf8'));
const b = createBuilder({catalog, meta:{name:'yellow-gray-spaceship',front:'+z'}});
const C={black:0,blue:1,red:4,yellow:14,white:15,tan:19,darkBlue:272,lightBlue:212,darkGray:72,lightGray:71};
const EV={front:['front_0'],right:['right_90'],left:['left_270'],back:['back_180'],top:['top_88'],bottom:['bottom_88']};
const fails=[];
function A(id,part,color,at,opt={}){const o={id,at,step:opt.step||1,module:opt.module,note:opt.note,status:opt.status||'confirmed',evidence:opt.evidence};if(opt.rot!==undefined)o.rot=opt.rot;const r=b.tryAdd(part,color,o);if(!r.ok)fails.push({id,error:r.error});return r;}

// y=0 belly
A('belly','3033',C.darkGray,[-3,0,-5],{rot:90,step:1,module:'belly',evidence:EV.bottom});
// y=1 fuselage lower + wings (within-ish footprint, extend in x) + nose/tail
A('fusL1','3020',C.yellow,[-2,1,-4],{rot:90,step:2,module:'fuselage',evidence:EV.top});
A('fusL2','3020',C.yellow,[-2,1,0],{rot:90,step:2,module:'fuselage',evidence:EV.top});
A('fusL3','3020',C.yellow,[0,1,-4],{rot:90,step:2,module:'fuselage',evidence:EV.top});
A('fusL4','3020',C.yellow,[0,1,0],{rot:90,step:2,module:'fuselage',evidence:EV.top});
A('wingL','54384',C.white,[-6,1,-2],{rot:90,step:2,module:'wing',evidence:EV.top});
A('wingR','54383',C.white,[2,1,-2],{rot:90,step:2,module:'wing',evidence:EV.top});
A('noseL','3020',C.tan,[-2,1,4],{rot:90,step:2,module:'nose',evidence:[...EV.top,...EV.front]});
A('noseR','3020',C.tan,[0,1,4],{rot:90,step:2,module:'nose',evidence:[...EV.top,...EV.front]});
A('tailL','3020',C.black,[-2,1,-8],{rot:90,step:2,module:'tail',evidence:EV.back});
A('tailR','3020',C.black,[0,1,-8],{rot:90,step:2,module:'tail',evidence:EV.back});
// y=2 upper deck (thin plates only)
A('fusU1','3020',C.yellow,[-2,2,-4],{rot:90,step:3,module:'fuselage',evidence:EV.top});
A('fusU2','3020',C.yellow,[-2,2,0],{rot:90,step:3,module:'fuselage',evidence:EV.top});
A('fusU3','3020',C.yellow,[0,2,-4],{rot:90,step:3,module:'fuselage',evidence:EV.top});
A('fusU4','3020',C.yellow,[0,2,0],{rot:90,step:3,module:'fuselage',evidence:EV.top});
A('noseU','3020',C.tan,[-1,2,5],{rot:90,step:3,module:'nose',evidence:[...EV.top,...EV.front]});
A('canopy','3023',C.darkBlue,[-1,2,1],{step:3,module:'nose',evidence:[...EV.front,...EV.top]});
// grilles as thin tiles (h=1)
A('grilleL','2412b',C.black,[-1,2,-1],{rot:90,step:3,module:'intake',evidence:[...EV.top,...EV.front]});
A('grilleR','2412b',C.black,[0,2,-1],{rot:90,step:3,module:'intake',evidence:[...EV.top,...EV.front]});
// red bricks as thin plates
A('redBrickL','3020',C.red,[-3,2,-2],{step:3,module:'side',evidence:[...EV.top,...EV.left]});
A('redBrickR','3020',C.red,[2,2,-2],{step:3,module:'side',evidence:[...EV.top,...EV.right]});
// tail fin (thin wedge) + nozzles (thin plates)
A('tailFin','41769',C.yellow,[-1,2,-9],{step:3,module:'tail',evidence:EV.top});
A('nozzleL','3023',C.lightBlue,[-2,2,-6],{step:3,module:'tail',evidence:[...EV.back,...EV.top]});
A('nozzleR','3023',C.darkBlue,[0,2,-6],{step:3,module:'tail',evidence:[...EV.back,...EV.top]});

const model=b.model();model.version='0.3';
const out='out/bench-tiers/hy4flash/flat.brick.json';
fs.mkdirSync(path.dirname(out),{recursive:true});
fs.writeFileSync(out,JSON.stringify(model,null,2)+'\n','utf8');
console.log(JSON.stringify({saved:out,parts:model.parts.length,fails},null,1));
