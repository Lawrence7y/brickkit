#!/usr/bin/env node
/**
 * scripts/gen-phase57-60249-chassis.mjs — Phase 57C 修订轮（v5 终）：LEGO City 60249 街道清扫车
 * 主车底盘（官方说明书 6305219.pdf，PDF p5–p16，步骤号 1–9 连续全覆盖，共 **25 件**）。
 *
 * v3 修订（对照首轮独立测试 + 参考转录 + 官方图纸 p12/p14/p15/p16 复核）：
 *   ① 步骤 5 模块：4×4 底托板在主板**正下方**托住主板（主板抬高 1 片），两列「砖墙」
 *      （1×1 + 科技轴孔砖 1×2 + 1×1）立在底托左右列（x=-1 / x=2）夹住主板；
 *      4×8 上盖压两列墙顶（z∈[1,9)），与车头滚刷支架行（z=9）相邻而非叠放（p12/p13/p14 证据）。
 *   ② 两片 15573 跳线板长轴沿 x（rot0），分别占行 z∈[3,4)/[6,7)，中央凸点同在 x=1；
 *      步骤 4 红 1×4 光面板用 on/stud snap 从跳线板求半格（at=[0.5,3,3] rot270），
 *      底孔 (x=1, z=3.5/4.5/5.5/6.5) 同时扣住两片跳线板中央凸点（z=3.5/6.5），零手填小数。
 *   ③ 两弧面斜砖 47457 高端各朝外：后砖 [0,2,1] rot0（高缘贴黑砖），前砖 [0,2,7] rot180（高缘贴车头端，
 *      低尾在 z=7 侧，红面板 z∈[3,7) 从其上方 0.5 片间隙越过）。
 *   ④ 步骤 7 两片 6157 轮销板（3×2，本体 1 片高 + 中央 2×2 凸点平台 + 两端轮销，element 4211569）：
 *      **已装**——on/stud/under snap 装主板底面，两片 at.x 均 -0.5（4 凸点对准主板两列 x=0.5/1.5）：
 *      后片 [-0.5,0,1]（凸点 z=1.5/2.5）、前片 [-0.5,0,7]（凸点 z=7.5/8.5）。
 *      上轮目录粗盒阻塞已由精确几何修复；23 件缺件历史见 out/phase57/chassis/revised-23/ 与 6157-blocker.json。
 *   ⑤ 步骤 8 黑 1×2 板两片紧接主板两端底面 z∈[0,1)/[9,10)（p15 像素实测：黑板-轮销-底托-轮销-黑板）。
 *   ⑥ 步骤 9 为 **30363** 18° 斜板 2×4（非 3039）：[0,5,5] rot0，抬起端双凸点朝车尾，
 *      低端朝车头黄色把柄（p16）。
 *   ⑦ 颜色按 element→LEGO Colour ID→LDraw CODE 数字映射更正：绿=2、沙=19；
 *      步骤 2 黄件为 48336（非 3839b）、透明红件为 3024（28554 的 LDraw 等价件，非 4073 圆板）。
 *
 * 坐标约定（正立车体、车头 = +z；y 单位=片，地面 y=0，整车已平移至最低实体落地）：
 *   主板 3832 [0,1,0] rot90：x∈[0,2) z∈[0,10) y∈[1,2)（由 4×4 底托与两片 6157 轮销板凸点从下方扣住）；
 *   4×4 底托 [-1,0,3]：x∈[-1,3) z∈[3,7) y∈[0,1)；砖墙两列 x=-1/2，z∈[3,7)；
 *   4×8 上盖 [-1,4,1] rot90：x∈[-1,3) z∈[1,9) y∈[4,5)；滚刷支架跨尾行 z=9；
 *   6157 轮销板 ×2：本体 y∈[0,1) 落地层、凸点平台插主板底孔；3023 黑板 ×2 装主板底面两端 y∈[0,1)：与 4×4 底托同为落地层。
 *
 * 原图纸步骤编号 1–9 原样保留于 parts[].step；步骤内子拼顺序写在 note（2-1..2-3、5-1..5-3）。
 * buildMode='handheld'：官方步骤 1–4 为手持子装配、步骤 7/9 有整模翻转图标——按手持台语义审计。
 *
 * 用法：
 *   node scripts/gen-phase57-60249-chassis.mjs            # 默认写 examples/phase57-60249-chassis.brick.json
 *   node scripts/gen-phase57-60249-chassis.mjs --out <path> # 临时输出到任意路径
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/* ------------------------------------------------ 仓库根定位（不依赖 cwd） */
const HERE = path.dirname(fileURLToPath(import.meta.url));
function findRepoRoot(dir) {
  let cur = path.resolve(dir);
  while (true) {
    if (fs.existsSync(path.join(cur, 'catalog', 'parts.json')) &&
        fs.existsSync(path.join(cur, 'src', 'core', 'builder.js'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const envRoot = process.env.BRICKKIT_ROOT;
  if (envRoot && fs.existsSync(path.join(envRoot, 'src', 'core', 'builder.js'))) return path.resolve(envRoot);
  throw new Error('找不到 brickkit 仓库根（需要 catalog/parts.json 与 src/core/builder.js）；可用 BRICKKIT_ROOT 指向仓库根兜底');
}
const ROOT = findRepoRoot(HERE);
const { createBuilder } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'builder.js')).href);

/* ------------------------------------------------ 参数 */
function parseArgs(argv) {
  const out = { out: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--out' || argv[i] === '-o') out.out = path.resolve(argv[++i]);
    else if (argv[i] === '--help' || argv[i] === '-h') out.help = true;
    else throw new Error(`未知参数：${argv[i]}`);
  }
  return out;
}
const args = parseArgs(process.argv);
const DEFAULT_OUT = path.join(ROOT, 'examples', 'phase57-60249-chassis.brick.json');
const OUT = args.out || DEFAULT_OUT;

/* ------------------------------------------------ 搭建 */
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'parts.json'), 'utf8'));
const b = createBuilder({
  catalog,
  meta: {
    name: 'LEGO City 60249 街道清扫车 主车底盘（官方说明书步骤 1–9 修订转录 v5，25 件全）',
    front: '+z',
    sourceSet: '60249',
    instructionsVariant: '60249-street-sweeper-6305219',
    buildMode: 'handheld',
    description:
      '官方说明书（6305219.pdf，p5–p16）修订轮转录，**25 件、步骤 1–9 连续全覆盖**：' +
      '4×4 底托板在主板正下方托住主板（主板抬高 1 片），两列砖墙（1×1+科技轴孔砖+1×1）在 x=-1/2 列夹住主板，' +
      '4×8 上盖压墙顶与弧面斜砖；两片 15573 跳线板长轴沿 x 占行 z=3/6，红 1×4 光面板 snap 求半格后同时' +
      '扣住两片跳线板中央凸点；两片 6157 轮销板经 on/stud/under snap 装主板底面（后片 z∈[1,3) x∈[-0.5,2.5)、' +
      '前片 z∈[7,9) x∈[0.5,3.5)，轮销朝 ±x，凸点均对准主板两列 x=0.5/1.5）；两片 3023 黑板装主板底面两端；' +
      '30363 18° 斜板 2×4 置于上盖中部，低端朝车头黄色把柄。' +
      '颜色按官方 LDConfig 数字映射：绿=2、沙=19。坐标：车头=+z，y 以片计、地面=0（最低实体=底托/轮销板/黑板）。',
  },
});

/* —— 步骤 1（PDF p5）：主板（抬高 1 片）+ 尾部科技双孔砖 —— */
const base = b.add('3832', 72, { at: [0, 1, 0], rot: 90, step: 1, module: 'chassis',
  note: '步骤1（p5）：主板 2×10 深蓝灰，rot90 占 x∈[0,2) z∈[0,10) y∈[1,2)；由 4×4 底托（步骤5）与两片 6157 轮销板凸点（步骤7）从下方扣住' });
const techRear = b.add('32000', 0, { at: [0, 2, 0], rot: 0, step: 1, module: 'chassis',
  note: '步骤1（p5）：尾部科技双孔砖 1×2 黑，横跨两列，圆孔朝 ±z' });

/* —— 步骤 2（PDF p6–7）：滚刷支架三明治（跨主板尾行 z=9） —— */
const rollerBase = b.add('3710', 2, { at: [-1, 2, 9], rot: 0, step: 2, module: 'roller',
  note: '步骤2-1（p6 子图1）：绿 1×4 板跨尾行（x∈[-1,3)），两侧各悬 1 格' });
const rollerRedL = b.add('3024', 36, { at: [-1, 3, 9], rot: 0, step: 2, module: 'roller',
  note: '步骤2-2a（p6 子图2）：透明红 1×1 板（28554 的 LDraw 等价件 3024），支架左端' });
const rollerRedR = b.add('3024', 36, { at: [2, 3, 9], rot: 0, step: 2, module: 'roller',
  note: '步骤2-2b（p6 子图2）：透明红 1×1 板，支架右端' });
const rollerYellow = b.add('48336', 14, { at: [0, 3, 9], rot: 0, step: 2, module: 'roller',
  note: '步骤2-2c（p6 子图2）：黄 48336 带侧把柄板置于中间两凸点，把柄圆端朝车头（+z 悬出端外）' });
const rollerTop = b.add('3710', 2, { at: [-1, 4, 9], rot: 0, step: 2, module: 'roller',
  note: '步骤2-3（p6 子图3）：绿 1×4 板盖上，罩住黄件与红板 4 凸点' });

/* —— 步骤 3（PDF p8）：双弧面斜砖（高端各朝外）+ 两片跳线板 —— */
const humpRear = b.add('47457', 71, { at: [0, 2, 1], rot: 0, step: 3, module: 'chassis',
  note: '步骤3（p8）：后弧面斜砖，双凸点高缘贴尾部黑砖（z=1 侧，朝车尾外），弧面向中段落' });
const humpFront = b.add('47457', 71, { at: [0, 2, 7], rot: 180, step: 3, module: 'chassis',
  note: '步骤3（p8）：前弧面斜砖，双凸点高缘贴车头端（z=9 侧，朝车头外），低尾在 z=7 侧；红面板 z∈[3,7) 从低尾上方 0.5 片间隙越过' });
const jumpRear = b.add('15573', 19, { at: [0, 2, 3], rot: 0, step: 3, module: 'chassis',
  note: '步骤3（p8）：沙色跳线板 15573，长轴沿 x 跨两列，占行 z∈[3,4)，中央凸点 (x=1,z=3.5)' });
const jumpFront = b.add('15573', 19, { at: [0, 2, 6], rot: 0, step: 3, module: 'chassis',
  note: '步骤3（p8）：沙色跳线板 15573，长轴沿 x 跨两列，占行 z∈[6,7)，中央凸点 (x=1,z=6.5)' });

/* —— 步骤 4（PDF p9）：红 1×4 光面板，on/stud snap 从跳线板求半格 —— */
const redTile = b.add('2431', 4, { on: jumpRear.id, stud: 0, receptor: 0, rot: 270, step: 4, module: 'chassis',
  note: '步骤4（p9）：红 1×4 光面板，沿 z 居中（x∈[0.5,1.5) z∈[3,7)）；snap 对齐跳线板中央凸点得半格位，' +
        '底孔 (x=1, z=3.5/4.5/5.5/6.5) 同时扣住两片跳线板中央凸点 (z=3.5/6.5)' });

/* —— 步骤 5（PDF p10–12）：4×4 底托 + 两列砖墙（在主板正下方托住主板） —— */
const modBase = b.add('3031', 2, { at: [-1, 0, 3], rot: 0, step: 5, module: 'cab-base',
  note: '步骤5-1（p10 子图1）：绿 4×4 板，x∈[-1,3) z∈[3,7) y∈[0,1)；中部 2×4 凸点向上扣入主板底面孔' });
const wallL1 = b.add('3005', 2, { at: [-1, 1, 3], rot: 0, step: 5, module: 'cab-base',
  note: '步骤5-2（p11 子图2）：左列（x=-1）车尾 1×1 砖' });
const wallL2 = b.add('32064', 2, { at: [-1, 1, 4], rot: 90, step: 5, module: 'cab-base',
  note: '步骤5-2（p11 子图2）：左列科技轴孔砖 1×2（31493 的目录件 32064，z∈[4,6)），十字孔朝 ±x' });
const wallL3 = b.add('3005', 2, { at: [-1, 1, 6], rot: 0, step: 5, module: 'cab-base',
  note: '步骤5-3（p11 子图3）：左列车头 1×1 砖' });
const wallR1 = b.add('3005', 2, { at: [2, 1, 3], rot: 0, step: 5, module: 'cab-base',
  note: '步骤5-2（p11 子图2）：右列（x=2）车尾 1×1 砖' });
const wallR2 = b.add('32064', 2, { at: [2, 1, 4], rot: 90, step: 5, module: 'cab-base',
  note: '步骤5-2（p11 子图2）：右列科技轴孔砖 1×2（z∈[4,6)），十字孔朝 ±x' });
const wallR3 = b.add('3005', 2, { at: [2, 1, 6], rot: 0, step: 5, module: 'cab-base',
  note: '步骤5-3（p11 子图3）：右列车头 1×1 砖' });

/* —— 步骤 6（PDF p13）：4×8 上盖压两列墙顶，与滚刷支架行相邻非叠放 —— */
const topPlate = b.add('3035', 2, { at: [-1, 4, 1], rot: 90, step: 6, module: 'cab-base',
  note: '步骤6（p13）：绿 4×8 上盖，x∈[-1,3) z∈[1,9) y∈[4,5)；底孔扣两列墙顶与两弧面斜砖顶凸点，' +
        '尾缘露黑砖（z=0）、前缘与滚刷支架行相邻（z=9，非叠放）' });

/* —— 步骤 7（PDF p14）：翻面，两片 6157 轮销板装主板底面（已装） ——
 * 位圣（v4 snap 实证）：两片 at.x 均 -0.5（4 凸点对准主板两列 x=0.5/1.5）：
 *   后片 [-0.5,0,1]（凸点 z=1.5/2.5；snap: on 主板 stud16/receptor0）、前片 [-0.5,0,7]（凸点 z=7.5/8.5；snap: stud4/receptor0）。
 * 历史：上轮目录粗盒曾阻塞（23 件缺件阶段归档见 out/phase57/chassis/revised-23/ 与 6157-blocker.json）；
 * 现行精确盒下 snap 解算并安装成功。首轮前片 x=+0.5 错开一格探针作废。
 * ------------------------------------------------------------------ */
const hubRear = b.add('6157', 71, { on: base.id, stud: 16, receptor: 0, under: true, rot: 0, step: 7, module: 'wheel-base',
  note: '步骤7（p14）：浅灰 6157 轮销板，底面装主板后部 z∈[1,3)（左后，x∈[-0.5,2.5)），轮销朝 ±x；' +
        'on/stud/under snap 对齐主板底孔 (x=0.5/1.5, z=1.5/2.5)' });
const hubFront = b.add('6157', 71, { on: base.id, stud: 4, receptor: 0, under: true, rot: 0, step: 7, module: 'wheel-base',
  note: '步骤7（p14）：浅灰 6157 轮销板，底面装主板前部 z∈[7,9)（右前，x∈[0.5,3.5)），轮销朝 ±x；' +
        'on/stud/under snap 对齐主板底孔 (x=1.5/2.5, z=7.5/8.5)' });

/* —— 步骤 8（PDF p15）：两片黑色 1×2 板紧接主板两端底面 —— */
const plateRear = b.add('3023', 0, { at: [0, 0, 0], rot: 0, step: 8, module: 'wheel-base',
  note: '步骤8（p15）：黑 1×2 板，底面装主板尾行 z∈[0,1)，凸点扣入主板底孔 (z=0.5)，紧接后轮销板' });
const plateFront = b.add('3023', 0, { at: [0, 0, 9], rot: 0, step: 8, module: 'wheel-base',
  note: '步骤8（p15）：黑 1×2 板，底面装主板头行 z∈[9,10)，凸点扣入主板底孔 (z=9.5)，紧接前轮销板' });

/* —— 步骤 9（PDF p16）：翻回正面，30363 18° 斜板 2×4 置于上盖中部 —— */
const hood = b.add('30363', 71, { at: [0, 5, 5], rot: 0, step: 9, module: 'cab-base',
  note: '步骤9（p16）：浅灰 30363 18° 斜板 2×4，占 x∈[0,2) z∈[5,9) y∈[5,8)；抬起端双凸点朝车尾，低端朝车头黄色把柄' });

/* ------------------------------------------------ 校验与落盘 */
b.assert();
const report = b.validate({ seamAudit: true, motionAudit: true, assemblyAudit: true });
if (report.errors.length) {
  console.error('校验失败：', JSON.stringify(report.errors.slice(0, 5), null, 2));
  process.exit(1);
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
b.save(OUT);
console.log(`已生成 ${OUT}`);
console.log(`零件数：${b.parts().length}；错误：${report.errors.length}；警告：${report.warnings.length}；连通分量：${report.stats?.connectedComponents ?? 'n/a'}`);
const byStep = {};
for (const p of b.parts()) byStep[p.step] = (byStep[p.step] || 0) + 1;
console.log(`步骤分布：${JSON.stringify(byStep)}`);
