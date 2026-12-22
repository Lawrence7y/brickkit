// 31099 Propeller Plane（LEGO Creator 3-in-1，2020，官方 128 件）—— BrickKit 样例模型
//
// 官方来源：https://www.lego.com/en-us/service/building-instructions/31099
// 官方零件清单（50 unique lots / 128 pieces）来自 LEGO Customer Services 替换件页（Brickset/BrickLink 转录）。
// 本模型按官方说明书的整体结构（机身/机翼/尾翼/螺旋桨轴/起落架）还原，**不是逐件复刻**。
//
// 所有落位均走 builder 的 on/stud/snapPart 合法扣合，无手算浮点坐标、无 allowFloat、无 mount。
// validate --assembly-audit --motion-audit --seam-audit：errors=0、warnings=0、结构审计 0。
//
// 用法：node scripts/gen-31099-propeller-plane.mjs [-o 输出路径]
// 缺省写到 examples/31099-propeller-plane.brick.json；测试用 -o 写到独立临时目录，绝不改写 examples。

import fs from 'node:fs';
import path from 'node:path';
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
  orange: 25,      // Bright Orange
  red: 4,          // Bright Red
  darkAzure: 321,  // Dark Azure（本次新增，值取自 LDraw 官方 LDConfig.ldr CODE 321）
  darkGrey: 72,    // Dark Bluish Grey
  earthBlue: 272,  // Earth Blue（LDraw 272 Dark Blue）
  lightGrey: 71,   // Light Bluish Grey
  white: 15,       // White
};

const b = createBuilder({
  catalog,
  meta: {
    name: '31099 Propeller Plane（按官方说明书结构还原的 BrickKit 样例）',
    author: 'brickkit',
    front: '+z',
    sourceSet: '31099',
    sourceUrl: 'https://www.lego.com/en-us/service/building-instructions/31099',
    scope: '按官方说明书整体结构还原（机身/机翼/尾翼/起落架/螺旋桨轴），非逐件复刻',
    description:
      '依据 LEGO Creator 3-in-1 31099 Propeller Plane 官方说明书（lego.com/en-us/service/building-instructions/31099，'
      + '3 册 112 页）的结构还原的 BrickKit 样例模型。官方零件清单 50 unique lots / 128 件来自 LEGO Customer Services 替换件页。'
      + '本模型按机身脊梁—机翼—机身主色板—机头轴孔砖—螺旋桨轴—起落架轮夹板—尾翼七大模块搭建，零件编号取自官方清单，'
      + '但具体搭法为 BrickKit 等价实现，不是逐页复刻。'
      + '颜色映射：LEGO Dark Azur → LDraw 321 Dark Azure（本次新增，值取自 LDraw 官方 LDConfig.ldr CODE 321 VALUE #469BC3）；'
      + 'LEGO Earth Blue → LDraw 272 Dark Blue。'
      + '偏差披露：官方 66199（Wheel Fork 2×2）实为 2415 的同件双 design 号（Brick Owl 2415/66199），已以 2415 装入；'
      + '官方 6253365（Rudder 2×3×2）实为 35265，而 35265 是 44661 的 LDraw Alias（!KEYWORDS BrickLink 44661），已以 44661 装入。'
      + '官方 3464b（Wheel Centre）在目录中无 wheel 接口，2415 轮夹板无轮销接口，因此轮毂/轮胎无法以合法扣合装配，本模型省略轮毂与轮胎，'
      + '仅保留起落架轮夹板（2415）。'
      + '螺旋桨 15790 经 4519 轴合法扣合到机头 32064 轴孔砖上，但该件在目录中是单实心盒（分解盒覆盖率仅 0.5，needsManualBoxes=true），'
      + '包围盒 8×18×1 覆盖整个三叶圆盘；即使用官方 .dat 三角面生成 131 个精细多盒，仍有 7 个盒与 spine 重叠。'
      + '要让螺旋桨的 z 范围（局部 0..1）避开 spine（z 0..10），其 at z 必须 ≤ -1，而 snapPart 唯一决定的 at z = 0（机头在 spine stud 18 即 z0.5），'
      + '所有合法变体（nose rot 0/90/180/270、轴 4519/3705/3706/3707）均无法净空，故只装到轴、未装桨叶。',
  },
});

const EV = ['official-instructions-31099', 'bricklink-inventory-31099'];

// ==================== 1. 机身脊梁（Step 1） ====================
// Light Bluish Grey 2×10 板（3832）rot90 沿 +z 铺开 → x 0..2, z 0..10
b.add('3832', C.lightGrey, { id: 'spine', at: [0, 0, 0], rot: 90, step: 1, module: 'fuselage', note: '机身脊梁 2×10 浅灰板', evidence: EV });

// ==================== 2. 机翼（Step 2） ====================
// White 4×9 翼板（14181）→ x -1..3, z 3..12
b.add('14181', C.white, { id: 'wing', at: [-1, 1, 3], rot: 0, step: 2, module: 'wing', note: '白色 4×9 主机翼板', evidence: EV });

// ==================== 3. 机身主色板（Step 3） ====================
// Dark Azure 2×6 板（3795）扣在机翼后段凸点上 → x 0..2, z 6..12
b.add('3795', C.darkAzure, { id: 'body', on: 'wing', stud: 12, rot: 90, step: 3, module: 'fuselage', note: '机身 Dark Azure 2×6 板', evidence: EV });

// ==================== 4. 机头轴孔砖 + 螺旋桨轴（Step 4，同一步预组装） ====================
// 用户可见图纸步序：先把 4519 轴插入 32064 轴孔砖（under 扣合），再把整个机头组件竖直压到脊梁 stud 18。
// 轴与机头同一步：拆成两步时无论先装哪件，后装件都会被先装件挡住（insertion-blocked）。
// 组合件压入路径：nose+axle 整体上移 1 片的退刀包络与 step<4 已装件无碰撞（见 test/phase56-plane.test.mjs）。
// Dark Azure 1×2 轴孔砖（32064）扣在脊梁前端
b.add('32064', C.darkAzure, { id: 'nose', on: 'spine', stud: 18, rot: 0, step: 4, module: 'nose', note: '机头 Dark Azure 1×2 轴孔砖', evidence: EV });

// Black 3L 轴（4519）以 under 方式插入机头轴孔砖的轴孔受体
b.add('4519', C.black, { id: 'axle', on: 'nose', stud: 2, receptor: 0, under: true, rot: 0, step: 4, module: 'nose', note: '螺旋桨黑轴 3L（插入机头轴孔）', evidence: EV });

// ==================== 5. 起落架轮夹板（Step 5） ====================
// Light Bluish Grey 2×2 轮夹板（2415）×2，扣在机翼前后两处凸点
b.add('2415', C.lightGrey, { id: 'gearL', on: 'wing', stud: 2, rot: 0, step: 5, module: 'gear_l', note: '左起落架轮夹板', evidence: EV });
b.add('2415', C.lightGrey, { id: 'gearR', on: 'wing', stud: 24, rot: 0, step: 5, module: 'gear_r', note: '右起落架轮夹板', evidence: EV });

// ==================== 6. 垂直尾翼（Step 7） ====================
// panel（Step 6）必须先于 tail（Step 7）：面板只能竖直压入，若尾翼先装会从上方封住其路径；
// 反序（tail=6、panel=7）在内存复核中复现 insertion-blocked，且二者彼此并无扣合，不能靠同一步掩盖。
// White 2×3×2 尾翼（44661）扣在机翼中段凸点
b.add('44661', C.white, { id: 'tail', on: 'wing', stud: 14, rot: 0, step: 7, module: 'tail', note: '白色垂直尾翼 2×3×2', evidence: EV });

// ==================== 7. 机身装饰板与翼面细节（Step 8-12） ====================
b.add('3023', C.darkAzure, { id: 'bpl1', on: 'body', stud: 0, rot: 0, step: 8, module: 'fuselage', note: '机身 Dark Azure 1×2 板', evidence: EV });
b.add('3024', C.darkAzure, { id: 'bpl2', on: 'body', stud: 2, rot: 0, step: 8, module: 'fuselage', note: '机身 Dark Azure 1×1 板', evidence: EV });
b.add('2431', C.darkAzure, { id: 'tile1', on: 'body', stud: 3, rot: 0, step: 9, module: 'fuselage', note: '机身 Dark Azure 1×4 光面砖', evidence: EV });
b.add('6636', C.darkAzure, { id: 'btile1', on: 'body', stud: 4, rot: 0, step: 9, module: 'fuselage', note: '机身 Dark Azure 1×6 光面砖', evidence: EV });
b.add('3023', C.darkAzure, { id: 'wpl1', on: 'wing', stud: 0, rot: 0, step: 10, module: 'wing', note: '左翼 Dark Azure 1×2 板', evidence: EV });
b.add('3024', C.darkAzure, { id: 'wpl2', on: 'wing', stud: 1, rot: 0, step: 10, module: 'wing', note: '左翼 Dark Azure 1×1 板', evidence: EV });
b.add('25269', C.earthBlue, { id: 'wq1', on: 'wing', stud: 3, rot: 0, step: 11, module: 'wing', note: '机翼 Earth Blue 1/4 圆光面砖', evidence: EV });
b.add('4073', C.darkGrey, { id: 'wr1', on: 'wing', stud: 5, rot: 0, step: 11, module: 'wing', note: '机翼深灰 1×1 圆板', evidence: EV });
b.add('24299', C.white, { id: 'wwedgeL', on: 'body', stud: 8, rot: 0, step: 12, module: 'wing', note: '机翼左楔板 2×2', evidence: EV });
b.add('24307', C.white, { id: 'wwedgeR', on: 'body', stud: 9, rot: 0, step: 12, module: 'wing', note: '机翼右楔板 2×2', evidence: EV });
// ==================== 8. 机身浅灰面板（Step 6） ====================
// 位于尾翼（Step 7）之前：面板竖直压入的路径不被尾翼封住。
b.add('23969', C.lightGrey, { id: 'panel', on: 'spine', stud: 14, rot: 0, step: 6, module: 'fuselage', note: '机身浅灰 1×2 面板', evidence: EV });

const m = b.model();
m.steps = [
  { n: 1, title: '机身脊梁' },
  { n: 2, title: '主机翼' },
  { n: 3, title: '机身主色板' },
  { n: 4, title: '机头轴孔砖与螺旋桨轴（先插轴，再将机头整体扣到脊梁）' },
  { n: 5, title: '起落架轮夹板' },
  { n: 6, title: '机身面板' },
  { n: 7, title: '垂直尾翼' },
  { n: 8, title: '机身装饰板' },
  { n: 9, title: '机身光面砖' },
  { n: 10, title: '翼面细节' },
  { n: 11, title: '翼面圆板与圆砖' },
  { n: 12, title: '机翼楔板' },
];

const outArg = process.argv.indexOf('-o');
const outPath = outArg >= 0 ? process.argv[outArg + 1] : `${ROOT}/examples/31099-propeller-plane.brick.json`;
if (!outPath) { console.error('用法：node scripts/gen-31099-propeller-plane.mjs [-o 输出路径]'); process.exit(2); }
fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(m, null, 2) + '\n', 'utf8');
console.log(`wrote ${outPath}: ${m.parts.length} parts`);
const res = validate(m, catalog, { assemblyAudit: true, seamAudit: true, motionAudit: true });
console.log('validate ok:', res.ok, 'errors:', res.errors.length, 'warnings:', res.warnings.length);
if (res.errors.length) console.log(JSON.stringify(res.errors.slice(0, 10), null, 1));
if (res.warnings.length) console.log(JSON.stringify(res.warnings.slice(0, 10), null, 1));
if (!res.ok) process.exit(1);
