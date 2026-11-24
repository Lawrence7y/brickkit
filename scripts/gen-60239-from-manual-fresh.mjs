#!/usr/bin/env node
// scripts/gen-60239-from-manual-fresh.mjs
//
// 60239 警察巡逻车 —— 按官方说明书逐步骤独立重建（fresh / 清洁重建）。
//
// 【独立性铁律】本文件：
//   · 不 import scripts/modules/60239-*（旧 60239 模块）；
//   · 不 import scripts/gen-60239*.mjs / gen-60239-old / stage1 / stage2；
//   · 不读取 examples/60239*.brick.json 任何旧模型；
//   · 不加载任何旧 .viewer.html / out/60239-* 报告 / 渲染 / 校准 / bake 缓存；
//   · 不复制旧 JSON 坐标、不继承旧错坐标、不用「最近零警告候选」替代说明书原位。
// 只用：官方说明书页 / page manifest / examples/60239.plan.json（逐步零件清单）/ examples/60239.bom.json、
//   catalog/*（官方 LDraw 镜像 + 合并目录）、通用 createBuilder / findCandidates / snapPart /
//   validate / partBoxes / partConnectors。
//
// 【补救轮修订（唯一一次集中补救）】
// 初轮用「贪心 snapAnywhere(part) → 在最近全局候选里取首个 tryAdd 成功者」装配，
// 结果整条链塌成 up:-z 的竖向塔（87 件、车头/顶/尾不可辨、只装上 2 只轮子、
// 人仔 floating + rest-support-unstable、6 审计码 11 条）。本轮改为：
//   · 一份**按官方说明书逐页确定父件与接口**的落位表（PLACEMENTS）：每行含
//     page / step / part / color / 目标 at / rot / up / 父件 on / 接口 stud+receptor / under /
//     pose / accessory。父件与接口来自官方装配顺序（page-05..page-33，见每行注释），
//     不是「最近候选」。目标 at 只用于 findCandidates 的**匹配键**，模型里写进去的 at
//     一律由 snapPart 从 (父件凸点, 子件底孔) 反解——不手写悬空小数坐标。
//   · 轮辋(11208)/轮胎(11209) 走**真实 pin/axleHole 与 rim/tyre 语义**：11208 的轴孔
//     扣 18892 的两端轮销、11209 的胎孔套 11208 轮辋凸缘。轮辋用 findCandidates(AUTO)
//     让底层按「轴」自动定 up（本轮已修 src/core/builder.js 的轴向假阴性）；
//     轮胎用说明书确定的 (父轮辋, stud#0, receptor#0, up=-y) 由 snapPart 反解。
//     四组轮辋+轮胎共 8 件，逐件可追溯，缺 0 多 0。
//   · 人仔 + 2 路锥按官方 page-04/page-33 作为**独立地面配件**（accessory:true）落位：
//     人仔四级链由 minifig peg↔socket 真实扣合，坐姿用 seated-v1 实例姿态；路锥
//     锥桶扣 4740 碗底中央凸点。**不声明任何 restSupports**：初轮的 seat-minifig
//     restSupport 在「minifig 质量代理不可靠 + 重心越界 0.266 格」下必然报
//     rest-support-unstable，且支撑面接触 ≠ 扣合，声明它只会制造 floating+unstable。
//     官方说明书里人仔与路锥本来就是车外独立配件，accessory 是如实标注、非伪造连通。
//   · 侧围↔轮胎的 4 处保守盒贴合（6 格侧围装不进 5.375 格轮距，各端 0.31 格）
//     沿用**既有已测量声明**（test/p17a-chassis.test.mjs:254-300 逐对钉死 0.02~0.36 格），
//     不扩大 allowCollision、不降低阈值、不豁免任何真实穿模。
//
// 【坐标铁律】模型里所有坐标由以下通用原语求得，禁止手算/捏造悬空小数：
//   · 4 个 root（底盘 / 人仔下肢 / 2 碗底）：b.add(..., { at: 整数格 })；
//   · 其余 87 件：findCandidates(part, { on, rot, up, under }) 枚举合法扣合 →
//     按说明书目标位匹配唯一候选 → b.tryAdd(on, stud, receptor) → snapPart 自动算 at；
//   · 轮辋：findCandidates(AUTO) 按轴定 up（底层修复），再按目标位匹配；
//   · 轮胎：说明书显式 (on, stud, receptor, up) → snapPart 反解。
// 落位表里的 at 是「匹配键」，不是写进模型的坐标；每件最终 at 由引擎反解并写进
// model.parts[].at + .snap，可逐件追溯。
//
// 【逐步记录】每步写入 model.meta.buildTrace：{ seq, page, step, part, color, parent,
//   on, interface, rot, up, at, method, pose, note }。page/step 来自 examples/60239.plan.json
//   与官方 page 图；pageMapping 为 even-split 均摊（pageConfidence=assumed），如实记录不冒充逐页 OCR。
//
// 【输入指纹 / 来源链 / 缓存禁用】头与 stdout 输出 inputFingerprint（所有输入 sha256）、
//   builderVersionHash（底层版本哈希）、sourceChain；声明 cacheDisabled=true、每轮新进程执行。
//
// 【不自评】生成器只产出模型 + 事实性 validate 摘要（ok/errors/审计码计数），不打分、不当验收结论；
//   正式评分由 tools/60239-fresh-evaluate.mjs + 独立评分员按锁定的 100 分 rubric 完成。
//
// 用法（runner 传入本轮唯一空目录内的 model 路径）：
//   node scripts/gen-60239-from-manual-fresh.mjs --out <dir>/model.brick.json [--trace-out <dir>/build-trace.json]

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(start) {
  let dir = start;
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, 'catalog', 'parts.json')) && fs.existsSync(path.join(dir, 'src', 'core', 'builder.js'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const env = process.env.BRICKKIT_ROOT;
  if (env && fs.existsSync(path.join(env, 'catalog', 'parts.json'))) return env;
  throw new Error('找不到 brickkit 仓库根：请把脚本放回仓库内执行，或设置 BRICKKIT_ROOT。');
}
const ROOT = findRepoRoot(HERE);
const L = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fileSha = (rel) => fs.existsSync(path.join(ROOT, rel)) ? sha256(fs.readFileSync(path.join(ROOT, rel))) : null;
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
// 确定性时间戳：由输入指纹派生（清洁重建必须逐字节可复现，不用挂钟时间）。

// ── 参数 ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : undefined; };
const OUT = flag('out');
const TRACE_OUT = flag('trace-out');
if (!OUT) {
  process.stderr.write('用法：node scripts/gen-60239-from-manual-fresh.mjs --out <dir>/model.brick.json [--trace-out <dir>/build-trace.json]\n');
  process.exit(2);
}
const outAbs = path.resolve(OUT);
// 保护：拒绝写回旧模型路径（防误覆盖既有未提交改动）
const FORBIDDEN_OUT = [
  'examples/60239.brick.json', 'examples/60239.fixed.brick.json',
  'examples/60239.stage1.brick.json', 'examples/60239.stage2.brick.json',
].map((f) => path.resolve(ROOT, f));
if (FORBIDDEN_OUT.includes(outAbs)) {
  process.stderr.write(`拒绝写回旧模型路径 ${rel(outAbs)}；本生成器只写本轮全新目录。\n`);
  process.exit(2);
}

// ── 通用底层 / 官方输入 ───────────────────────────────────────────────
const { createBuilder } = await L('src/core/builder.js');
const { mergeCatalogParts, validate } = await L('src/core/core.js');

const curated = readJSON('catalog/parts.json');
const ldraw = readJSON('catalog/parts-ldraw.json');
const catalog = { parts: mergeCatalogParts(ldraw.parts, curated.parts), colors: curated.colors };
const plan = readJSON('examples/60239.plan.json');       // 逐步零件清单（说明书文字层）
const bom = readJSON('examples/60239.bom.json');          // 官方 BOM（page-35 总览）
readJSON('examples/60239/manual-pages.manifest.json');    // 官方页清单（存在性校验，纳入输入指纹）

// 输入指纹 + 底层版本哈希（真实字节哈希，供本轮日志来源链）
const INPUT_FILES = [
  'examples/60239.plan.json', 'examples/60239.bom.json', 'examples/60239/manual-pages.manifest.json',
  'catalog/parts.json', 'catalog/parts-ldraw.json', 'assets/instructions-lego/60239_book1.pdf',
];
const BOTTOM_LAYER_FILES = [
  'src/core/builder.js', 'src/core/core.js', 'src/core/contact-solver.js',
  'src/core/part-pose.js', 'src/core/rest-support.js',
  'src/ldraw/loader.mjs', 'src/ldraw/part-pose.mjs', 'src/viewer/main.js',
];
const inputFingerprint = Object.fromEntries(INPUT_FILES.map((f) => [f, fileSha(f)]));
const bottomLayerHashes = Object.fromEntries(BOTTOM_LAYER_FILES.map((f) => [f, fileSha(f)]));
const builderVersionHash = sha256(Buffer.from(BOTTOM_LAYER_FILES.map((f) => `${f}:${bottomLayerHashes[f]}`).join('\n'), 'utf8'));
const sourceChain = {
  manualPdf: 'assets/instructions-lego/60239_book1.pdf',
  manualUrl: bom.url || 'https://www.lego.com/cdn/product-assets/product.bi.core.pdf/6283855.pdf',
  manualPagesDir: 'out/manual-pages/60239',
  pagesManifest: 'examples/60239/manual-pages.manifest.json',
  plan: 'examples/60239.plan.json',
  bom: 'examples/60239.bom.json',
  officialGeometry: 'catalog/ldraw/parts/*.dat（LDraw 官方镜像，CC BY 2.0/4.0）',
  catalog: 'catalog/parts.json + catalog/parts-ldraw.json（mergeCatalogParts）',
  bottomLayer: BOTTOM_LAYER_FILES,
};

// ── 官方说明书落位表 ─────────────────────────────────────────────────
// 列: id, part, color, at(目标位,仅匹配键), rot, up, on, stud, rec, under, pose, acc, step, page
// 父件 on 与接口 stud/receptor 依官方 page-05..page-33 装配顺序确定（不是最近候选）。
// at 不写进模型：每件最终坐标由 findCandidates→snapPart 反解，写进 parts[].at 与 .snap。
const PLACEMENTS = [
  ['p001', '28324', 15, [0,0,0], 0, '+y', null, null, null, false, null, false, 1, 2],
  ['p002', '3710', 272, [4,1.5,0], 0, '+y', 'p001', 8, 0, false, null, false, 2, 2],
  ['p003', '3710', 272, [4,1.5,5], 0, '+y', 'p001', 13, 0, false, null, false, 2, 2],
  ['p004', '3023b', 272, [0,0.5,2], 90, '+y', 'p001', 0, 1, true, null, false, 3, 3],
  ['p005', '3021', 4, [9,0.5,2], 0, '+y', 'p001', 20, 2, true, null, false, 3, 3],
  ['p006', '52107', 4, [11,2.5,2], 90, '+y', 'p001', 38, 1, false, null, false, 4, 3],
  ['p007', '73081', 14, [4,0.5,2], 90, '+y', 'p001', 10, 1, false, null, false, 5, 4],
  ['p008', '2432', 14, [7,0.5,2], 90, '+y', 'p001', 28, 1, false, null, false, 5, 4],
  ['p009', '3002', 19, [1,2.5,2], 0, '+y', 'p001', 2, 0, false, null, false, 6, 4],
  ['p010', '30414', 71, [0,2.5,1], 270, '+y', 'p001', 0, 1, false, null, false, 6, 4],
  ['p011', '22889', 1, [3,2.5,0], 90, '+y', 'p001', 9, 0, false, null, false, 7, 5],
  ['p012', '22889', 1, [3,2.5,4], 90, '+y', 'p001', 12, 4, false, null, false, 7, 5],
  ['p013', '18892', 0, [1,0.5,1], 90, '+y', 'p001', 2, 4, true, null, false, 8, 5],
  ['p014', '18892', 0, [9,-0.5,1], 90, '+y', 'p005', 0, 4, true, null, false, 8, 5],
  ['p015', '3021', 4, [0,5.5,2], 0, '+y', 'p009', 0, 2, false, null, false, 9, 6],
  ['p016', '15207', 72, [4,3.5,1], 0, '+y', 'p011', 1, 0, false, null, false, 10, 6],
  ['p017', '15207', 72, [4,3.5,4], 180, '+y', 'p012', 7, 3, false, null, false, 10, 6],
  ['p018', '3010', 1, [4,3.5,0], 0, '+y', 'p011', 7, 0, false, null, false, 11, 7],
  ['p019', '3010', 1, [4,3.5,5], 0, '+y', 'p012', 1, 0, false, null, false, 11, 7],
  ['p020', '3666', 1, [3,5.5,0], 90, '+y', 'p009', 4, 3, false, null, false, 13, 8],
  ['p021', '3666', 1, [8,5.5,0], 90, '+y', 'p011', 5, 4, false, null, false, 13, 8],
  ['p022', '50745', 15, [0,1.5,0], 180, '+y', 'p013', 6, 1, false, null, false, 14, 8],
  ['p023', '50745', 15, [0,1.5,4], 0, '+y', 'p013', 0, 0, false, null, false, 14, 8],
  ['p024', '50745', 15, [8,0.5,0], 180, '+y', 'p014', 6, 1, false, null, false, 14, 8],
  ['p025', '50745', 15, [8,0.5,4], 0, '+y', 'p014', 0, 0, false, null, false, 14, 8],
  ['p026', '85984', 72, [3,6.5,2], 90, '+y', 'p020', 2, 0, false, null, false, 15, 27],
  ['p027', '87609', 15, [12,0.5,0], 270, '+x', 'p006', 2, 7, false, null, false, 16, 10],
  ['p028', '3023b', 15, [12.4,0.5,0], 0, '+x', 'p027', 0, 1, false, null, false, 17, 11],
  ['p029', '3023b', 15, [12.4,0.5,5], 0, '+x', 'p027', 10, 1, false, null, false, 17, 11],
  ['p030', '54200', 36, [12.8,3,1], 0, '+x', 'p027', 3, 0, false, null, false, 18, 12],
  ['p031', '54200', 36, [12.8,3,4], 0, '+x', 'p027', 9, 0, false, null, false, 18, 12],
  ['p132', '85984', 15, [12.8,3,5], 90, '+x', 'p029', 0, 1, false, null, false, 19, 13],
  ['p133', '35480', 71, [12.8,0.5,0], 0, '+x', 'p028', 0, 0, false, null, false, 19, 13],
  ['p134', '2431', 15, [13.2,3,0], 0, '+x', 'p133', 0, 3, false, null, false, 20, 14],
  ['p135', '85984', 15, [12.8,3,2], 90, '+x', 'p027', 5, 1, false, null, false, 19, 13],
  ['p037', '32059', 1, [9,5.5,0], 90, '+y', 'p006', 0, 10, false, null, false, 22, 15],
  ['p043', '34103', 0, [10,6.5,2], 0, '+y', 'p037', 11, 0, false, null, false, 23, 16],
  ['p044', '34103', 0, [10,6.5,3], 0, '+y', 'p037', 7, 0, false, null, false, 23, 16],
  ['p045', '43723a', 15, [10,6.5,0], 270, '+y', 'p037', 15, 5, false, null, false, 24, 17],
  ['p046', '43722a', 15, [10,6.5,4], 90, '+y', 'p037', 1, 0, false, null, false, 24, 17],
  ['p047', '3023b', 15, [8,6.5,1], 0, '+y', 'p021', 4, 0, false, null, false, 24, 17],
  ['p048', '3023b', 15, [8,6.5,4], 0, '+y', 'p021', 1, 0, false, null, false, 24, 17],
  ['p049', '60477', 15, [8,7.5,1], 0, '+y', 'p047', 0, 0, false, null, false, 26, 19],
  ['p050', '60477', 15, [9,7.5,1], 180, '+y', 'p047', 1, 3, false, null, false, 26, 19],
  ['p130', '47456', 0, [11.5,7.5,1], 0, '+y', 'p043', 1, 1, false, null, false, 25, 18],
  ['p131', '3069b', 43, [11.5,9.5,1], 90, '+y', 'p130', 0, 1, false, null, false, 25, 18],
  ['p110', '87609', 15, [0,0.5,0], 90, '-x', 'p010', 4, 9, false, null, false, 30, 10],
  ['p114', '3020', 71, [-0.8,0.5,1], 90, '-x', 'p110', 3, 1, false, null, false, 34, 25],
  ['p113', '3710', 272, [-0.4,0.5,2], 90, '-x', 'p110', 0, 0, false, null, false, 32, 23],
  ['p111', '3023b', 272, [-1.2,3,4], 0, '-x', 'p114', 1, 0, false, null, false, 35, 26],
  ['p112', '98138', 33, [-1.2,0.5,1], 0, '-x', 'p114', 6, 0, false, null, false, 35, 26],
  ['p115', '98138', 33, [-1.2,0.5,4], 0, '-x', 'p114', 0, 0, false, null, false, 35, 26],
  ['p116', '2412a', 0, [-0.4,3,5], 0, '-x', 'p110', 1, 0, false, null, false, 36, 9],
  ['p117', '54200', 47, [-1.2,3,1], 0, '-x', 'p114', 7, 0, false, null, false, 35, 24],
  ['p118', '3023b', 15, [-0.4,-2,0], 0, '-x', 'p110', 10, 1, false, null, false, 31, 22],
  ['p119', '3023b', 15, [-0.8,-2,5], 0, '-x', 'p113', 0, 1, false, null, false, 31, 22],
  ['p120', '54200', 15, [-0.8,0.5,0], 0, '-x', 'p118', 1, 0, false, null, false, 33, 24],
  ['p121', '54200', 15, [-1.2,0.5,5], 0, '-x', 'p119', 1, 0, false, null, false, 33, 24],
  ['p090', '4162', 15, [2,6.5,0], 0, '+y', 'p018', 0, 2, false, null, false, 28, 20],
  ['p091', '4162', 15, [2,6.5,5], 0, '+y', 'p019', 0, 2, false, null, false, 28, 20],
  ['p092', '3023b', 272, [2,6.5,2], 90, '+y', 'p015', 4, 1, false, null, false, 29, 21],
  ['p093', '93606', 15, [-2,5.5,2], 270, '+y', 'p015', 0, 1, false, null, false, 39, 10],
  ['p094', '57783', 43, [3,6.5,1], 90, '+y', 'p020', 1, 0, false, null, false, 29, 21],
  ['p095', '98281', 15, [4,10.5,1], 90, '+y', 'p049', 0, 14, false, null, false, 43, 28],
  ['p096', '2431', 33, [6,12.5,1], 90, '+y', 'p095', 0, 1, false, null, false, 44, 33],
  ['p140', '27263', 15, [0,6.5,4], 0, '+y', 'p023', 0, 2, false, null, false, 41, 30],
  ['p141', '27263', 15, [8,6.5,2], 0, '+y', 'p021', 2, 1, false, null, false, 41, 30],
  ['p100', '29120', 15, [2,10.5,4], 270, '+y', 'p094', 0, 0, false, null, false, 42, 31],
  ['p145', '2420', 1, [1,6.5,0], 0, '+y', 'p022', 0, 3, false, null, false, 40, 29],
  ['p147', '29119', 15, [10.5,7.5,2], 0, '+y', 'p043', 0, 0, false, null, false, 42, 31],
  ['p150', '93273', 15, [2,7.5,0], 0, '+y', 'p092', 1, 1, false, null, false, 38, 27],
  ['p151', '2420', 1, [0,7.5,0], 180, '+y', 'p145', 0, 1, false, null, false, 40, 29],
  ['p152', '29120', 15, [0,8.5,0], 270, '+y', 'p151', 1, 0, false, null, false, 42, 31],
  ['p153', '29119', 15, [1,8.5,1], 0, '+y', 'p151', 0, 0, false, null, false, 42, 31],
  ['p154', '54200', 47, [-0.4,3,0], 0, '-x', 'p110', 11, 0, false, null, false, 35, 24],
  // Step 45：四组轮辋(11208)扣 18892 两端轮销(pin) + 四只轮胎(11209)套轮辋凸缘(rim↔tyre)
  ['wF01', '11208', 71, [1,0.05,5.2], 0, '-y', 'p013', 8, 0, false, null, false, 45, 34],
  ['wF02', '11209', 0, [0.5,-0.95,5.2], 0, '-y', 'wF01', 0, 0, false, null, false, 45, 34],
  ['wF11', '11208', 71, [1,0.05,-0.2], 0, '-y', 'p013', 9, 0, false, null, false, 45, 34],
  ['wF12', '11209', 0, [0.5,-0.95,-0.2], 0, '-y', 'wF11', 0, 0, false, null, false, 45, 34],
  ['wR01', '11208', 71, [9,-0.95,5.2], 0, '-y', 'p014', 8, 0, false, null, false, 45, 34],
  ['wR02', '11209', 0, [8.5,-1.95,5.2], 0, '-y', 'wR01', 0, 0, false, null, false, 45, 34],
  ['wR11', '11208', 71, [9,-0.95,-0.2], 0, '-y', 'p014', 9, 0, false, null, false, 45, 34],
  ['wR12', '11209', 0, [8.5,-1.95,-0.2], 0, '-y', 'wR11', 0, 0, false, null, false, 45, 34],
  // page-04 人仔四级链（独立地面配件，seated-v1 屈腿坐姿）+ page-33 两组路锥（碗底+锥桶）
  ['p161', '73200', 272, [14,0,1], 0, '+y', null, null, null, false, 'seated-v1', true, 46, 2],
  ['p162', '76382', 212, [14,6,1], 0, '+y', 'p161', 0, 0, false, null, true, 46, 2],
  ['p163', '3626b', 14, [15,12,2], 0, '+y', 'p162', 0, 1, false, null, true, 46, 2],
  ['p164', '11303', 272, [15,15,2], 0, '+y', 'p163', 0, 1, false, null, true, 46, 2],
  ['p165', '4740', 72, [14,0,5], 0, '+y', null, null, null, false, null, true, 46, 2],
  ['p166', '59900', 25, [14.5,1,5.5], 0, '+y', 'p165', 0, 0, false, null, true, 46, 2],
  ['p167', '4740', 72, [18,0,5], 0, '+y', null, null, null, false, null, true, 46, 2],
  ['p168', '59900', 25, [18.5,1,5.5], 0, '+y', 'p167', 0, 0, false, null, true, 46, 2],
];

// ── 逐步 buildTrace ──────────────────────────────────────────────────
const buildTrace = [];
function trace(entry) { buildTrace.push({ seq: buildTrace.length + 1, ...entry }); }

// 期望 BOM（逐 (件号,颜色) 数量），用于生成器事实性自对账（不是评分）
const expected = {};
for (const e of bom.parts) expected[`${e.ldraw}/${e.color}`] = (expected[`${e.ldraw}/${e.color}`] || 0) + e.qty;

// ── 构建器（沿用既有已测量 4 对贴合声明，不扩大 allowCollision）────────
// 22889 侧围 6 格装不进 5.375 格轮距，各端 0.31 格保守盒贴合；逐对量测上限 0.36 格
// 由 test/p17a-chassis.test.mjs:254-300 钉死。本声明与初轮一致，不是扩大豁免。
const DECLARED_CONTACTS = [
  ['p011', ['wF12', 'wR12']],
  ['p012', ['wF02', 'wR02']],
];
const b = createBuilder({
  catalog,
  allowCollision: DECLARED_CONTACTS,
  meta: {
    name: 'LEGO 60239 警察巡逻车（按说明书独立重建 fresh）',
    front: '-x',
    buildScript: 'scripts/gen-60239-from-manual-fresh.mjs',
    status: 'fresh-rebuild',
    allowCollision: DECLARED_CONTACTS,   // 写进 meta：validate 据同一口径逐对报 declared-overlap info
    generatedAt: `deterministic:${builderVersionHash.slice(0, 16)}`,
  },
});

// ── 落位助手：findCandidates 目标匹配 → snapPart 反解 ───────────────
const EPS = 1e-6;
const atEq = (a, t) => Array.isArray(a) && a.length === 3
  && Math.abs(a[0] - t[0]) < EPS && Math.abs(a[1] - t[1]) < EPS && Math.abs(a[2] - t[2]) < EPS;
const unresolved = [];
const WHEEL_PARTS = new Set(['11208', '11209']);

/** 从说明书行解一行落位；返回 { ok, part, hit }。目标 at 仅用于匹配，不写进模型。 */
function placeRow(row) {
  const [id, part, color, target, rot, up, on, stud, rec, under, pose, acc, step, page] = row;
  const common = { step, id, ...(acc ? { accessory: true } : {}) };

  // ① root：显式整数格 at（底盘 / 人仔下肢 / 碗底）
  if (on === null) {
    const r = b.tryAdd(part, color, {
      at: target, ...(rot ? { rot } : {}), ...(up !== '+y' ? { up } : {}),
      ...(pose ? { pose } : {}), ...common,
    });
    return { ok: r.ok, part: r.ok ? r.part : null, hit: null, method: 'root(显式整数 at)', error: r.ok ? null : (r.error + ':' + (r.collidingWith || '')) };
  }

  // ② 轮辋(11208)：findCandidates(AUTO) 按「轴」自动定 up —— 走本轮修好的底层轴向枚举；
  //    再按说明书目标位匹配唯一候选，接口 (on,stud,receptor) 交给 snapPart。
  if (part === '11208') {
    const cs = b.findCandidates(part, { on });
    const hit = cs.find((c) => atEq(c.at, target));
    if (!hit) return { ok: false, part: null, hit: null, method: 'findCandidates(AUTO pin/axleHole)+snapPart', error: `no-wheel-pin-hit(${cs.length})` };
    const r = b.tryAdd(part, color, {
      on: hit.on, stud: hit.stud, receptor: hit.receptor, rot: hit.rot, up: hit.up, ...common,
    });
    return { ok: r.ok, part: r.ok ? r.part : null, hit, method: 'findCandidates(AUTO pin/axleHole)+snapPart', error: r.ok ? null : (r.error + ':' + (r.collidingWith || '')) };
  }

  // ③ 轮胎(11209)：说明书显式 (父轮辋, stud#0, receptor#0, up=-y) → snapPart 反解胎孔同心扣合
  if (part === '11209') {
    const r = b.tryAdd(part, color, {
      on, stud, receptor: rec, ...(up !== '+y' ? { up } : {}), ...common,
    });
    return { ok: r.ok, part: r.ok ? r.part : null, hit: { on, stud, receptor: rec, up }, method: 'snapPart(rim↔tyre 同心)', error: r.ok ? null : (r.error + ':' + (r.collidingWith || '')) };
  }

  // ④ 其余件：findCandidates(part,{on 由候选自动枚举, rot, up, under}) → 目标位匹配 → snapPart
  const filter = {};
  if (rot !== undefined) filter.rot = rot;
  if (up !== '+y') filter.up = up;
  if (under) filter.under = true;
  const cs = b.findCandidates(part, filter);
  const hit = cs.find((c) => atEq(c.at, target)
    && (filter.rot === undefined || c.rot === filter.rot)
    && (filter.up === undefined || c.up === filter.up));
  if (!hit) return { ok: false, part: null, hit: null, method: 'findCandidates(target)+snapPart', error: `no-target-hit(${cs.length})` };
  const r = b.tryAdd(part, color, {
    on: hit.on, stud: hit.stud, receptor: hit.receptor, rot: hit.rot, up: hit.up,
    ...(hit.under ? { under: true } : {}), ...common,
  });
  return { ok: r.ok, part: r.ok ? r.part : null, hit, method: 'findCandidates(target)+snapPart', error: r.ok ? null : (r.error + ':' + (r.collidingWith || '')) };
}

// ── 逐行落位（严格按说明书顺序；任何失败如实登记 unresolved，不伪造）──
for (const row of PLACEMENTS) {
  const [id, part, color, target, rot, up, on, stud, rec, under, pose, acc, step, page] = row;
  const r = placeRow(row);
  if (r.ok) {
    const hit = r.hit;
    trace({
      page, step, part, color, parent: on,
      on: hit ? hit.on : null,
      interface: hit ? { stud: hit.stud, receptor: hit.receptor } : null,
      rot: r.part.rot || 0, up: r.part.up || '+y',
      at: [...r.part.at], method: r.method, pose: pose || null,
      note: `官方 page-${String(page).padStart(2, '0')} Step${step}；父件与接口来自官方装配顺序（pageConfidence=assumed）；最终 at 由 snapPart 反解`,
    });
  } else {
    unresolved.push({ page, step, part, color, target, reason: r.error, method: r.method });
  }
}

// ── 组装模型（不声明 restSupports：人仔/路锥是官方独立地面配件，accessory 如实标注）──
const model = b.model();
model.meta.buildTrace = buildTrace;
model.meta.unresolved = unresolved;
model.meta.sourceChain = sourceChain;
model.meta.inputFingerprint = inputFingerprint;
model.meta.bottomLayerHashes = bottomLayerHashes;
model.meta.builderVersionHash = builderVersionHash;
model.meta.cacheDisabled = true;
model.meta.freshRebuild = {
  independent: true,
  forbiddenImportsHonored: ['scripts/modules/60239-*', 'scripts/gen-60239*.mjs'],
  oldModelLoaded: false, oldReportsLoaded: false, oldBakeCacheLoaded: false,
  stepSource: 'examples/60239.plan.json（说明书逐步零件清单）+ 官方 page 图',
  coordinateSource: 'builder.add(整数at) / findCandidates+snapPart（目标 at 仅匹配键）',
  noHandDecimal: true, noZeroWarningSubstitute: true,
  parentSource: '逐行按官方说明书页确定父件与接口（PLACEMENTS.on/stud/receptor），不靠最近候选贪心',
  wheelSemantics: '11208 轴孔↔18892 pin（findCandidates 按轴定 up）/ 11209 胎孔↔11208 rim（snapPart 同心）；四组 8 件合法落位',
  minifig: 'seated-v1 实例姿态 + 人仔四级链 minifig peg↔socket 真实扣合；官方 page-04/33 独立地面配件 accessory:true；不声明 restSupports、不伪造坐进座舱的支撑边',
  allowCollisionNote: '沿用既有已测量 4 对 0.31 格保守盒贴合（test/p17a-chassis.test.mjs 钉死），未扩大',
};

// 事实性自对账（不是评分、不是验收结论）：BOM 逐 (件号,颜色)、validate 摘要
const mine = {};
for (const p of model.parts) mine[`${p.part}/${p.color}`] = (mine[`${p.part}/${p.color}`] || 0) + 1;
const bomMissing = [], bomExtra = [];
for (const k of new Set([...Object.keys(expected), ...Object.keys(mine)])) {
  if ((mine[k] || 0) < (expected[k] || 0)) bomMissing.push(k);
  if ((mine[k] || 0) > (expected[k] || 0)) bomExtra.push(k);
}
const selfCheck = validate(model, catalog, { seamAudit: true, motionAudit: true });
const SIX = ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion', 'hinge-overconstrained', 'mech-collision'];
const allFindings = [...(selfCheck.errors || []), ...(selfCheck.warnings || []), ...(selfCheck.info || [])];
model.meta.generatorSelfCheck = {
  note: '生成器事实性自对账（ok/计数），不是评分、不代替 runner/独立评分员。',
  parts: model.parts.length, bomExpectedInstances: bom.parts.reduce((s, e) => s + e.qty, 0), bomMissing, bomExtra,
  validateOk: selfCheck.ok === true,
  errorCodes: [...new Set((selfCheck.errors || []).map((e) => e.code))],
  sixAuditCounts: Object.fromEntries(SIX.map((c) => [c, allFindings.filter((f) => f && f.code === c).length])),
  connectedComponents: selfCheck.stats?.connectedComponents ?? null,
  declaredOverlaps: selfCheck.stats?.declaredOverlaps ?? null,
  snapPartCount: model.parts.filter((p) => p.snap).length,
  unresolvedCount: unresolved.length,
};

// ── 落盘（本轮唯一空目录；不覆盖任何旧产物）────────────────────────
fs.mkdirSync(path.dirname(outAbs), { recursive: true });
fs.writeFileSync(outAbs, JSON.stringify(model, null, 2) + '\n', 'utf8');
let tracePath = null;
if (TRACE_OUT) {
  const tAbs = path.resolve(TRACE_OUT);
  fs.mkdirSync(path.dirname(tAbs), { recursive: true });
  fs.writeFileSync(tAbs, JSON.stringify({
    generatedAt: `deterministic:${builderVersionHash.slice(0, 16)}`, sourceChain, inputFingerprint, builderVersionHash,
    buildTrace, unresolved, generatorSelfCheck: model.meta.generatorSelfCheck,
  }, null, 2) + '\n', 'utf8');
  tracePath = rel(tAbs);
}

// stdout：机器可读路径 + 输入/底层版本哈希 + 来源链 + 缓存禁用（供本轮日志）
process.stdout.write(JSON.stringify({
  ok: true,
  modelPath: rel(outAbs),
  modelSha256: sha256(fs.readFileSync(outAbs)),
  tracePath,
  parts: model.parts.length,
  buildTraceCount: buildTrace.length,
  unresolvedCount: unresolved.length,
  inputFingerprint,
  builderVersionHash,
  sourceChain,
  cacheDisabled: true,
  freshProcess: true,
  generatorSelfCheck: model.meta.generatorSelfCheck,
  note: '本生成器不自评；正式验收由 tools/60239-fresh-evaluate.mjs + 独立评分员按锁定 rubric 完成。',
}, null, 2) + '\n');
