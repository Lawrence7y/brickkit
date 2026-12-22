// Phase 56D — LEGO 11001 "Bricks and Ideas"（Classic，2020）官方说明书「Easy Building」小洋房 —— BrickKit 独立图纸样本
//
// 官方来源：https://www.lego.com/en-us/service/building-instructions/11001
// 官方只读 PDF：https://assets.prod.dbix.i.lego.com/pdf/11001/6262053.pdf
//   sha256 = 65c0c00d05cbf8700a211f69dca3091785cae84335d2a3fb9a2bd89a5eb7fbf6（23,692,963 字节，40 页）
//
// 本模型**逐页按 LEGO 官方 PDF 页图转录**（不是凭记忆）：步骤 1~9 = PDF 第 6~11 页的
// 「Easy Building」小洋房（完整独立小模型，册页 p./pag. 6..11；第 6 页是步骤 1 页，预览页在 p4/p5）。
// 件号由官方说明书第 39 页「Customer Service 零件清单」的 element 号→Brickset 设计号查得，
// 目录外件以下列等价件落地（见 meta.provenance.disclosure）。
//
// 该套装及本模型此前未纳入任何开发基准或既有样例。
//
// 所有落位均走 builder 的 at/rot（或 on/stud 扣合），无手算浮点坐标。
// validate --seam-audit --motion-audit --assembly-audit：errors=0、warnings=0。
//
// 用法：node scripts/gen-phase56-manual.mjs [--out <path>]
//   --out 指向独立临时目录（回归测试用），默认写 examples/phase56-manual.brick.json。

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
// 色号一律走**官方数字映射**：第三方零件页给出每个 element 的 LEGO Colour ID，
// 官方 LDConfig.ldr（https://library.ldraw.org/library/official/LDConfig.ldr）
// 把该数字映射到 LDraw CODE。**不做同名拼接**——LEGO「Dark Green」(28) 对应 LDraw CODE 2（名 Green），
// 而 LDraw CODE 288（名 Dark_Green）对应的是 LEGO「Earth Green」(141)。
const C = {
  green: 2,          // LEGO Colour ID 28  Dark Green      → LDraw CODE 2  (Green)          4243821 / 4529239
  yellow: 14,        // LEGO Colour ID 24  Bright Yellow   → LDraw CODE 14 (Yellow)         300124/300424/302024/300324
  orange: 25,        // LEGO Colour ID 106 Bright Orange   → LDraw CODE 25 (Orange)         4118828
  reddishBrown: 70,  // LEGO Colour ID 192 Reddish Brown   → LDraw CODE 70 (Reddish_Brown)  4595814
  // 官方 LEGO Colour ID 297 Warm Gold → LDraw CODE 297 (Pearl_Gold)。本地 catalog/colors.json **没有 297**，
  // 故烟囱金锥用**建模代色** 19 Tan 落位（代色 ≠ 官方色，已在 fixture/meta 单独登记实际色号 297）。
  warmGoldProxy: 19,
  brightPurple: 5,   // LEGO Colour ID 221 Bright Purple  → LDraw CODE 5  (Dark_Pink)      6209679
};

const EV = ['official-instructions-11001-p6-11'];

const b = createBuilder({
  catalog,
  meta: {
    name: '11001 Bricks and Ideas — Easy Building 小洋房（Phase 56D 官方图纸独立样本）',
    author: 'brickkit',
    front: '+z',
    sourceSet: '11001',
    sourceUrl: 'https://www.lego.com/en-us/service/building-instructions/11001',
    instructionsVariant: 'easy-house',
    scope: 'Easy Building 小洋房：PDF 第 6–11 页，步骤 1–9（完整独立小模型，1–9 步连续转录）',
    description:
      '按 LEGO Classic 11001 Bricks and Ideas 官方说明书（assets.prod.dbix.i.lego.com/pdf/11001/6262053.pdf，'
      + '40 页，sha256 65c0c00d…fbf6）第 6–11 页 Easy Building 小洋房的页图逐步转录的 BrickKit 模型。'
      + '步骤 1–9 连续覆盖该搭建的全部步骤：绿色 4×4 底板（4243821→3031） + 黄色 2×4 砖（300124→3001） → 两侧 1×2 黄砖立柱（300424→3004） → 红棕窗框 → '
      + '第 2 层 1×2 立柱 → 顶层 2×4 黄板（302024→3020） → 2 片橙色 45° 2×2 斜面 + 2×2 黄砖屋脊 → 第 2 层 2 片橙斜面 → '
      + '金黄锥烟囱（官方 LEGO 297 Warm Gold → LDraw 297 Pearl_Gold；本地色表无 297，建模代色 19 Tan）'
      + ' + 绿锥树 + 2 朵紫花（官方 LEGO 221 Bright Purple → LDraw 5 Dark_Pink）。'
      + '件号由官方第 39 页零件清单（element 号 300424→3004 等）查得；'
      + '偏差披露：① 窗框官方 60592 玻璃 35315（Trans Clear）本仓库目录**没有 35315**（扩展目录里的同件别名 60601 扣合接口为 assumed、同形未验证），模型仅装 60592 窗框、省略玻璃（见 meta.provenance.unverified）；'
      + '② 烟囱金锥官方 Warm Gold（LEGO Colour ID 297 → LDraw CODE 297 Pearl_Gold）不在本地 LDraw 颜色表，以目录 19 Tan 作**建模代色**落位（代色匹配，非官方精确色）；'
      + '③ 绿锥(4529239→59900)、2×2 黄砖(300324→3003)、2×4 黄砖(300124→3001) 均为官方 element→design 查得的目录同件；'
      + '④ 花 24866 官方 LEGO 221 Bright Purple → LDraw CODE 5 Dark_Pink，按官方数字映射精确落位；⑤ 依独立复核（out/phase56/review-11001/report.md）修正：'
      + '窗框落花园侧 [1,4,1]（原 [1,4,0] 为镜像错墙）、第 7 层两片斜面 rot270/90 形成 2×2 屋脊组、'
      + '烟囱移屋脊 [1,17,0]、底板花移外排树旁 [2,1,3]；⑥ 玻璃 35315 目录缺失未装，目录玻璃 60601 仅候选待核实、未伪造扣合接口。'
      + '颜色口径：全部走官方 LDConfig.ldr 的**数字**映射（LEGO Colour ID → LDraw CODE），不做同名拼接；'
      + '本模型**不是完整原色还原**——烟囱一件为建模代色（官方 297 / 落位 19）。',
    provenance: {
      manual: 'LEGO 11001 官方 PDF 6262053.pdf，第 6–11 页，步骤 1–9',
      pdfSha256: '65c0c00d05cbf8700a211f69dca3091785cae84335d2a3fb9a2bd89a5eb7fbf6',
      pageCount: 40,
      transcribersNote:
        '逐页 200/600/800dpi PNG 渲染并目视+像素栅格分析（绿/黄/橙/金/品红色块重心 → 等距格点反解），'
        + '未见实物、未声称实物验证。经独立复核修正窗框/第 7 层斜面/烟囱/底板花四处结构错。',
      unverified: [
        '窗玻璃官方 element 6254552→design 35315（Trans Clear）本仓库目录缺失（扩展目录只有同件别名 60601，扣合接口 antistudSource=assumed、同形未验证），未装入（模型 17 件；新夹具若列玻璃共 18 件，应明确 1 件缺失）',
        '目录玻璃板 60601（Glass for Window 1x2x2）在扩展目录中存在，但扣合接口为 assumed、同形未验证，未装入、未伪造扣合接口',
        '烟囱金锥：官方 LEGO Colour ID 297 Warm Gold → LDraw CODE 297 (Pearl_Gold)；本地 catalog/colors.json 无 297，模型以**建模代色** 19 Tan 落位（代色 ≠ 官方精确色，fixture 已单独登记实际色号 297）',
        '第 8/9 步花园摆件落位（绿锥/紫花）为由页图重心反解的近似：treeCone@[3,1,3]、flowerTop@[3,4,3]、flowerBase@[2,1,3]',
      ],
    },
  },
});

const add = (part, color, opts) => {
  const r = b.tryAdd(part, color, opts);
  if (!r.ok) {
    console.error(`add ${opts.id} ${part} failed:`, r.error || JSON.stringify(r).slice(0, 300));
    throw new Error(`add failed: ${opts.id}`);
  }
  return r;
};

// ==================== 1. 底板 + 黄色地板（Step 1，p6） ====================
// 绿色 4×4 板 3031 平放；黄色 2×4 砖 3001 扣在底板后半部（官方图：绿板 16 凸点、黄砖 8 凸点）
add('3031', C.green, { id: 'base', at: [0, 0, 0], rot: 0, step: 1, module: 'base', note: 'Dark Green 4×4 板 3031（底板；官方 4243821，LEGO Colour ID 28 → LDraw 色 2）', evidence: EV });
add('3001', C.yellow, { id: 'floorBrick', at: [0, 1, 0], rot: 0, step: 1, module: 'base', note: 'Yellow 2×4 砖 3001（房基砖，盖住底板后半 2 行）', evidence: EV });

// ==================== 2. 两侧 1×2 黄砖立柱第 1 层（Step 2，p7 左） ====================
add('3004', C.yellow, { id: 'wallLeft1', at: [0, 4, 0], rot: 90, step: 2, module: 'walls', note: 'Yellow 1×2 砖 3004（左立柱第 1 层）', evidence: EV });
add('3004', C.yellow, { id: 'wallRight1', at: [3, 4, 0], rot: 90, step: 2, module: 'walls', note: 'Yellow 1×2 砖 3004（右立柱第 1 层）', evidence: EV });

// ==================== 3. 红棕窗框（Step 3，p7 右） ====================
add('60592', C.reddishBrown, { id: 'windowFrame', at: [1, 4, 1], rot: 0, step: 3, module: 'window', note: 'Reddish Brown 窗框 1×2×2 60592（花园侧墙线，与外露绿凸点同侧）', evidence: EV });

// ==================== 4. 两侧 1×2 黄砖立柱第 2 层（Step 4，p8） ====================
add('3004', C.yellow, { id: 'wallLeft2', at: [0, 7, 0], rot: 90, step: 4, module: 'walls', note: 'Yellow 1×2 砖 3004（左立柱第 2 层）', evidence: EV });
add('3004', C.yellow, { id: 'wallRight2', at: [3, 7, 0], rot: 90, step: 4, module: 'walls', note: 'Yellow 1×2 砖 3004（右立柱第 2 层）', evidence: EV });

// ==================== 5. 顶层 2×4 黄板（Step 5，p9 左） ====================
add('3020', C.yellow, { id: 'topPlate', at: [0, 10, 0], rot: 0, step: 5, module: 'walls', note: 'Yellow 2×4 板 3020（官方 302024，墙顶压缝板）', evidence: EV });

// ==================== 6. 橙色斜面屋顶 + 2×2 黄砖屋脊（Step 6，p9 右） ====================
// 两片 45° 2×2 斜面（3039）分列左右外挑，2×2 黄砖（3003）压在中央做屋脊
add('3039', C.orange, { id: 'roofLeft1', at: [-1, 11, 0], rot: 270, step: 6, module: 'roof', note: 'Orange 45° 2×2 斜面 3039（左檐）', evidence: EV });
add('3039', C.orange, { id: 'roofRight1', at: [3, 11, 0], rot: 90, step: 6, module: 'roof', note: 'Orange 45° 2×2 斜面 3039（右檐）', evidence: EV });
add('3003', C.yellow, { id: 'roofCrown', at: [1, 11, 0], rot: 0, step: 6, module: 'roof', note: 'Yellow 2×2 砖 3003（屋脊中央）', evidence: EV });

// ==================== 7. 第 2 层橙色斜面（Step 7，p10） ====================
// p10/p11 页图：第 2 层两片斜面朝房子两端下倾成双层挑檐，屋脊顶为一组 2×2 橙凸点（金锥压住其一）。
// rot270/90 令两片凸点行分别落在 x=1/x=2、z=0..1，合成 2×2 屋脊组（依独立复核修正）。
add('3039', C.orange, { id: 'roofLeft2', at: [0, 14, 0], rot: 270, step: 7, module: 'roof', note: 'Orange 45° 2×2 斜面 3039（第 2 层左，朝 −x 下倾）', evidence: EV });
add('3039', C.orange, { id: 'roofRight2', at: [2, 14, 0], rot: 90, step: 7, module: 'roof', note: 'Orange 45° 2×2 斜面 3039（第 2 层右，朝 +x 下倾）', evidence: EV });

// ==================== 8. 金锥烟囱 + 绿锥树（Step 8，p11 左） ====================
add('59900', C.warmGoldProxy, { id: 'chimneyCone', at: [1, 17, 0], rot: 0, step: 8, module: 'garden', note: 'Warm Gold 1×1 锥 59900（烟囱，压屋脊 2×2 凸点组一格，官方 4529247→59900；官方色 297 Pearl_Gold 不在本地色表，建模代色 19 Tan）', evidence: EV });
add('59900', C.green, { id: 'treeCone', at: [3, 1, 3], rot: 0, step: 8, module: 'garden', note: 'Dark Green 1×1 锥 59900（花园树，官方 4529239→59900，LEGO Colour ID 28 → LDraw 色 2）', evidence: EV });

// ==================== 9. 品红小花（Step 9，p11 右） ====================
add('24866', C.brightPurple, { id: 'flowerTop', at: [3, 4, 3], rot: 0, step: 9, module: 'garden', note: 'Dark Pink 1×1 花 24866（绿锥顶，官方 6209679→24866，LEGO Colour ID 221 → LDraw 色 5）', evidence: EV });
add('24866', C.brightPurple, { id: 'flowerBase', at: [2, 1, 3], rot: 0, step: 9, module: 'garden', note: 'Dark Pink 1×1 花 24866（花园外排、树旁底板凸点；官方 6209679→24866，LEGO Colour ID 221 → LDraw 色 5）', evidence: EV });

const m = b.model();
m.steps = [
  { n: 1, title: '绿色 4×4 底板 + 黄色 2×4 砖' },
  { n: 2, title: '两侧 1×2 黄砖立柱第 1 层' },
  { n: 3, title: '红棕窗框' },
  { n: 4, title: '两侧立柱第 2 层' },
  { n: 5, title: '顶层 2×4 黄板' },
  { n: 6, title: '橙色斜面屋顶 + 2×2 黄砖屋脊' },
  { n: 7, title: '第 2 层橙色斜面' },
  { n: 8, title: '金锥烟囱（代色）+ 绿锥树' },
  { n: 9, title: '紫花（LEGO Bright Purple）' },
];

const outIdx = process.argv.indexOf('--out');
const outPath = outIdx >= 0 ? path.resolve(process.argv[outIdx + 1]) : `${ROOT}/examples/phase56-manual.brick.json`;
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(m, null, 2) + '\n', 'utf8');
console.log(`wrote ${outPath}: ${m.parts.length} parts`);
const res = validate(m, catalog, { seamAudit: true, motionAudit: true, assemblyAudit: true });
console.log('validate ok:', res.ok, 'errors:', res.errors.length, 'warnings:', res.warnings.length);
if (res.errors.length) console.log(JSON.stringify(res.errors.slice(0, 10), null, 1));
if (res.warnings.length) console.log(JSON.stringify(res.warnings.slice(0, 10), null, 1));
if (!res.ok) process.exit(1);
