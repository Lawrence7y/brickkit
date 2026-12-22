// 31100 Sports Car（LEGO Creator 3-in-1，2020，官方 134 件）—— BrickKit 样例模型
//
// 官方来源：https://www.lego.com/en-us/service/building-instructions/31100
// 官方零件清单（134 pieces）来自 LEGO Customer Services 替换件页（Brickset/BrickLink 转录）。
// 本模型按官方说明书的整体结构（底盘/车身/车顶/挡风/翼面细节）还原，**不是逐件复刻**。
//
// 所有落位均走 builder 的 on/stud/snapPart 合法扣合，无手算浮点坐标、无 allowFloat、无 mount。
// validate --seam-audit --motion-audit：errors=0、结构审计 0。
//
// 用法：node scripts/gen-31100-sports-car.mjs

import fs from 'node:fs';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, loadCatalogOverrides } from '../src/core/catalog/merge.js';
import { validate } from '../src/core/core.js';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const readJson = (rel) => JSON.parse(fs.readFileSync(`${ROOT}/${rel}`, 'utf8'));

const cur = readJson('catalog/parts.json').parts;
const ext = readJson('catalog/parts-ldraw.json').parts;
const catalog = {
  parts: mergeCatalogParts(ext, cur, loadCatalogOverrides(`${ROOT}/catalog/overrides.json`)),
  colors: readJson('catalog/colors.json').colors,
};

// ── 颜色（LEGO 官方色 → LDraw 色号）──────────────────────────────────────────
const C = {
  black: 0,        // Black
  red: 4,          // Bright Red
  darkGrey: 72,    // Dark Bluish Grey
  lightGrey: 71,   // Light Bluish Grey
  white: 15,       // White
};

const b = createBuilder({
  catalog,
  meta: {
    name: '31100 Sports Car（按官方说明书结构还原的 BrickKit 样例）',
    author: 'brickkit',
    front: '+z',
    sourceSet: '31100',
    sourceUrl: 'https://www.lego.com/en-us/service/building-instructions/31100',
    scope: '按官方说明书整体结构还原（底盘/车身/车顶/翼面细节），非逐件复刻',
    description:
      '依据 LEGO Creator 3-in-1 31100 Sports Car 官方说明书（lego.com/en-us/service/building-instructions/31100，'
      + '3 册）的结构还原的 BrickKit 样例模型。官方零件清单 134 件来自 LEGO Customer Services 替换件页。'
      + '本模型按 1×12 带孔纵梁底盘—甲板—红色车身板—白色车顶—翼面细节模块搭建，零件编号取自官方清单，'
      + '但具体搭法为 BrickKit 等价实现，不是逐页复刻。'
      + '偏差披露：官方 21712（Angle Plate 1×2/2×2）实为 44728 的同件四 design 号之一（Brick Owl 21712/44728/86644/92411），已以 44728 装入（step 20）。'
      + '官方 24341（Tyre Low Wide Ø24×14）实为 89201 的同轮胎双 design 号，两者均已在目录且有 wheel 语义；'
      + '但轮毂 55982 与轮胎 89201 的实测轮心高度不一致（cy 2.63 vs 3.75，超 0.08 容差），rimTyreMatches 返回 false；'
      + '官方轮毂 40687（Wheel Suspension 2×4）在目录中无 wheel 接口（其 3-8cylo 轮销不在 wpin 图元白名单），'
      + '因此轮组无法以合法扣合装配，本模型省略轮毂与轮胎。'
      + '颜色映射：LEGO Bright Red → LDraw 4 Red。',
  },
});

const EV = ['official-instructions-31100', 'bricklink-inventory-31100'];

// ==================== 1. 底盘纵梁（Step 1） ====================
// Black 1×12 带孔砖（3895）×2，rot90 沿 +z 铺开 → x 0..2, z 0..12
b.add('3895', C.black, { id: 'frameL', at: [0, 0, 0], rot: 90, step: 1, module: 'chassis', note: '底盘左纵梁 1×12 黑带孔砖', evidence: EV });
b.add('3895', C.black, { id: 'frameR', at: [1, 0, 0], rot: 90, step: 1, module: 'chassis', note: '底盘右纵梁 1×12 黑带孔砖', evidence: EV });

// ==================== 2. 甲板（Step 2） ====================
// Black 2×6 板（3795）扣在纵梁上 → x 0..2, z 6..12
b.add('3795', C.black, { id: 'deck', on: 'frameL', stud: 0, rot: 90, step: 2, module: 'chassis', note: '底盘 2×6 黑板', evidence: EV });

// ==================== 3. 车身红色板（Step 3-5） ====================
b.add('3021', C.red, { id: 'bodyR1', on: 'deck', stud: 0, rot: 0, step: 3, module: 'body', note: '车身红 2×3 板（前）', evidence: EV });
b.add('3021', C.red, { id: 'bodyR2', on: 'deck', stud: 4, rot: 0, step: 3, module: 'body', note: '车身红 2×3 板（中）', evidence: EV });
b.add('3022', C.red, { id: 'bodyR3', on: 'deck', stud: 8, rot: 0, step: 4, module: 'body', note: '车身红 2×2 板', evidence: EV });
b.add('3023', C.red, { id: 'bodyR4', on: 'deck', stud: 10, rot: 0, step: 5, module: 'body', note: '车身红 1×2 板', evidence: EV });

// ==================== 4. 车顶（Step 7） ====================
b.add('3710', C.white, { id: 'roof', on: 'bodyR1', stud: 0, rot: 0, step: 7, module: 'roof', note: '白色车顶 1×4 板', evidence: EV });

// ==================== 5. 底盘前部光面砖（Step 10-12） ====================
b.add('2412a', C.black, { id: 'grille', on: 'frameL', stud: 6, rot: 0, step: 10, module: 'front', note: '前格栅 1×2 光面砖', evidence: EV });
b.add('3070b', C.black, { id: 'tile1', on: 'frameL', stud: 7, rot: 0, step: 10, module: 'front', note: '前部 1×1 光面砖', evidence: EV });
b.add('3069b', C.black, { id: 'tile2', on: 'frameL', stud: 8, rot: 0, step: 10, module: 'front', note: '前部 1×2 光面砖', evidence: EV });
b.add('2431', C.black, { id: 'tile3', on: 'frameL', stud: 9, rot: 0, step: 11, module: 'front', note: '前部 1×4 光面砖', evidence: EV });
b.add('6636', C.black, { id: 'tile4', on: 'frameL', stud: 10, rot: 0, step: 11, module: 'front', note: '前部 1×6 光面砖', evidence: EV });
b.add('3024', C.black, { id: 'tile5', on: 'frameL', stud: 11, rot: 0, step: 12, module: 'front', note: '前部 1×1 光面砖', evidence: EV });
b.add('3623', C.black, { id: 'tile6', on: 'frameR', stud: 7, rot: 0, step: 12, module: 'front', note: '右纵梁 1×3 光面砖', evidence: EV });
b.add('3666', C.black, { id: 'tile7', on: 'frameR', stud: 11, rot: 0, step: 12, module: 'front', note: '右纵梁 1×6 光面砖', evidence: EV });

// ==================== 6. 车顶与翼面细节（Step 13-19） ====================
b.add('3460', C.white, { id: 'roof2', on: 'bodyR1', stud: 1, rot: 0, step: 13, module: 'roof', note: '车顶 1×8 白色板', evidence: EV });
b.add('3023', C.red, { id: 'rpl', on: 'bodyR2', stud: 0, rot: 0, step: 14, module: 'roof', note: '车顶红 1×2 板', evidence: EV });
b.add('3022', C.red, { id: 'rpl2', on: 'bodyR2', stud: 4, rot: 0, step: 14, module: 'roof', note: '车顶红 2×2 板', evidence: EV });
b.add('3021', C.red, { id: 'rpl3', on: 'bodyR3', stud: 0, rot: 0, step: 15, module: 'roof', note: '车顶红 2×3 板', evidence: EV });
b.add('3710', C.red, { id: 'rpl4', on: 'bodyR4', stud: 0, rot: 0, step: 16, module: 'roof', note: '车顶红 1×4 板', evidence: EV });
b.add('11477', C.white, { id: 'slope1', on: 'roof', stud: 0, rot: 0, step: 18, module: 'roof', note: '车顶白色弧坡 2×1', evidence: EV });
b.add('15068', C.white, { id: 'slope2', on: 'roof', stud: 1, rot: 0, step: 18, module: 'roof', note: '车顶白色弧坡 2×2', evidence: EV });
b.add('24299', C.white, { id: 'wedge', on: 'roof', stud: 3, rot: 0, step: 19, module: 'roof', note: '车顶白色楔板 2×2', evidence: EV });
// 官方清单 21712（Angle Plate 1×2/2×2）= 44728 的同件四 design 号之一（Brick Owl 21712/44728/86644/92411）
b.add('44728', C.black, { id: 'bracket', on: 'tile5', stud: 0, rot: 180, step: 20, module: 'chassis', note: '官方 21712 = 44728 Bracket 1×2-2×2', evidence: EV });

const m = b.model();
m.steps = [
  { n: 1, title: '底盘纵梁' },
  { n: 2, title: '甲板' },
  { n: 3, title: '车身红色板' },
  { n: 4, title: '车身红 2×2 板' },
  { n: 5, title: '车身红 1×2 板' },
  { n: 7, title: '白色车顶' },
  { n: 10, title: '前部光面砖' },
  { n: 11, title: '前部光面砖' },
  { n: 12, title: '前部光面砖' },
  { n: 13, title: '车顶加宽' },
  { n: 14, title: '车顶红板' },
  { n: 15, title: '车顶红板' },
  { n: 16, title: '车顶红板' },
  { n: 18, title: '车顶弧坡' },
  { n: 19, title: '车顶楔板' },
  { n: 20, title: '底盘支架（官方 21712）' },
];

const outPath = `${ROOT}/examples/31100-sports-car.brick.json`;
fs.writeFileSync(outPath, JSON.stringify(m, null, 2) + '\n', 'utf8');
console.log(`wrote ${outPath}: ${m.parts.length} parts`);
const res = validate(m, catalog, { seamAudit: true, motionAudit: true });
console.log('validate ok:', res.ok, 'errors:', res.errors.length, 'warnings:', res.warnings.length);
if (res.errors.length) console.log(JSON.stringify(res.errors.slice(0, 10), null, 1));
if (res.warnings.length) console.log(JSON.stringify(res.warnings.slice(0, 10), null, 1));
if (!res.ok) process.exit(1);
