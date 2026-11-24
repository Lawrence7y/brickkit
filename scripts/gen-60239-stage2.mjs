// 60239 警车（LEGO City Police Car）—— P13 第二阶段：车身侧板 + 车厢
//
// 起点 = 第一阶段 15 件（底盘 + 两轴 + 四轮 + 四轮拱），布局代码原样复制在本脚本内；
// 在其上继续叠加第二阶段：白色/蓝色车身侧板、车身侧墙、前盖与后甲板、车厢
// （挡风玻璃 + 车顶 + 内饰 + 顶灯），以及 BOM 里能落位的其余明细件。
//
// ======================== 几何事实（实测，勿凭想象改动） ========================
// ① 28324 十字形底盘：x 0..12（车长）、z 0..6（车宽），四角各一个 4×2 缺口（轮舱）。
//    顶面凸点三档（片）：ly=3 → x0..4 / x8..12 的 z2.5、3.5，以及 x4..8 的 z1.5、4.5；
//    ly=1.5 → x4..8 的 z0.5、5.5；ly=0.5 → x4..8 中央低槽的 z2.5、3.5。
//    **构件一律落在 y=3（ly=3 凸点平面）或 y=1.5 / y=0.5**，其余高度没有凸点、放了必悬空。
// ② 50745 的底孔（antistudCells）在**顶板下表面 ly=4**；顶板上表面还有 4 颗凸点（ly=5）。
//    拱带是 4 格长 × 0.5 格宽的半圆，只贴顶板的一条 z 边：
//      rot0 → 拱带在世界 z = at[2]-0.4 .. at[2]+0.1；rot180 → at[2]+1.5 .. at[2]+2。
//    环心在局部 (x=0, y=0 片)，环内净空 3 格 —— 正好套住 3 格直径的车轮。
// ③ 车轮中心 y = -0.75 片（胎底 -4 片、胎顶 2.5 片）。要让拱洞**真正骑在车轮正上方**，
//    轮拱必须取 at[1] = 0（顶板 y4..5、环心 y0），而不是第一阶段的 at[1] = -1
//    （顶板 y3..4、环心 y-1，被挤到车轮内侧）。这是本阶段修正的核心偏差。
// ④ 轮拱底孔 x = at[0]+1.5 / at[0]+2.5、z = at[2]+0.5 / at[2]+1.5。
//    于是「承载轮拱的侧板」必须有一条沿 z 贯通、凸点落在 x∈{2.5}（右侧 {9.5}）的板条 ——
//    用 3666（1×6 板，rot 90 → x 占 1 格、z 占 6 格）正好：它压住底盘 ly=3 主梁 2 颗凸点，
//    顶面 6 颗凸点同时承载同侧前、后两只轮拱（每只 2 颗底孔）。BOM 里 3666 c1 恰好 2 件。
// ⑤ 车身宽收窄为 z1..5（4 格），车轮（z -0.2..0.8 / 5.2..6.2）落在车身两侧之外，
//    轮拱 4 格顶板从车身外侧 z0..2 / z4..6 探出去罩住车轮 —— 与 page-15 实拍结构一致。
// ⑥ 侧墙用 3010（1×4 蓝砖）搭在底盘 x4..8 的 z1.5 / 4.5 凸点上（顶面 y=6），
//    给挡风玻璃 57783 提供 y=6 的 6 颗反扣点；57783 顶面 y=10 再承 98281 车顶。
// ⑦ 前盖/后盖用 87609（2×6 带侧凸点板）铺在 x-1..5 与 x7..13 / z2..4（y4..5）。
//    落位刻意取 x=-1 / +7 而不是 0 / 6：87609 的 4 颗侧凸点在板一条 z 边上（y5.25），
//    只有当板整体避开 x4..8 的左右车身墙时，侧凸点才不会扎进侧墙侧面（stud-intrusion）。
// ⑧ 所有零件一律从「凸点坐标」反推 at（或用 on/stud 让 snapPart 算），
//    因为 builder 只接受整数格 at；y=1.5 / 0.5 这类分数层必须走 on/stud。
//
// 执行：node scripts/gen-60239-stage2.mjs
// 产物：examples/60239.stage2.brick.json

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- 定位仓库根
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
  throw new Error(
    `找不到 brickkit 仓库根：从 ${start} 向上 12 级都没有 catalog/parts.json + src/core/builder.js。` +
    `请把脚本放回仓库内执行，或设置环境变量 BRICKKIT_ROOT 指向仓库根。`
  );
}

const ROOT = findRepoRoot(HERE);
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const { createBuilder } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'builder.js')).href);
const { mergeCatalogParts } = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'core.js')).href);

const curated = readJSON('catalog/parts.json');
const ldraw = readJSON('catalog/parts-ldraw.json');
const catalog = {
  parts: mergeCatalogParts(ldraw.parts, curated.parts),
  colors: curated.colors,
};

const b = createBuilder({
  catalog,
  meta: {
    name: '60239 警车 · 第二阶段（车身侧板 + 车厢）',
    createdAt: '2026-11-06',
    front: '-x',
    buildScript: 'scripts/gen-60239-stage2.mjs',
    photoSet: null,
    description:
      '第一阶段 15 件（28324 底盘 + 2×18892 轮轴 + 4 组轮辋轮胎 + 4×50745 轮拱）之上叠加第二阶段：' +
      '2 条 3666 蓝色侧板承载 4 个轮拱（轮拱已外移到车轮正上方）、蓝色车身侧墙、前盖/后甲板、' +
      '车厢（挡风玻璃 57783 + 98281 曲线车顶 + 内饰 + 顶灯）以及 BOM 明细件。',
    stage: 2,
  },
});

// ---------------------------------------------------------------- 放置工具
// 阶段二零件多、每件都有明确的落位理由；这里把「放置失败」收集起来统一报告，
// 而不是中途抛错打断整份布局（脚本末尾仍会 b.assert()，模型必须零错误）。
const skipped = [];
function put(part, color, opts) {
  const r = b.tryAdd(part, color, opts);
  if (!r.ok) {
    skipped.push({ part, color, id: opts.id, at: opts.at, on: opts.on, reason: r.message || r.error });
    return null;
  }
  return r.part;
}

// ================================================================ 第一阶段（15 件，原样保留）
const base = put('28324', 15, {
  at: [0, 0, 0], step: 1, id: 'p001',
  note: '白色 4×12 汽车底盘；十字形，四角 4×2 缺口留作车轮位。p001 为模型基准件。',
});

const bearingF = put('18892', 0, {
  at: [1, -3, 1], rot: 90, step: 2, id: 'p002',
  note: '前轴轴承砖：从底盘下方倒扣，两端轮销朝 ±z，前轮组 x 中心 = 2 格',
});
const bearingR = put('18892', 0, {
  at: [9, -3, 1], rot: 90, step: 2, id: 'p003',
  note: '后轴轴承砖：同上，后轮组 x 中心 = 10 格',
});

const WHEELS = [
  { id: 'p004', bearing: bearingF, stud: 8, side: '左前' },
  { id: 'p005', bearing: bearingF, stud: 9, side: '右前' },
  { id: 'p006', bearing: bearingR, stud: 8, side: '左后' },
  { id: 'p007', bearing: bearingR, stud: 9, side: '右后' },
];
const rims = [];
for (const w of WHEELS) {
  rims.push(put('11208', 71, {
    on: w.bearing.id, stud: w.stud, receptor: 0, up: '+y', rot: 0, step: 3, id: w.id,
    note: `${w.side}轮辋 11208：扣在 ${w.bearing.id} 的轮销 #${w.stud}；显式 up:'+y' 让轮轴保持水平（沿世界 z）`,
  }));
}
const TYRES = [
  { id: 'p008', rim: rims[0], side: '左前' },
  { id: 'p009', rim: rims[1], side: '右前' },
  { id: 'p010', rim: rims[2], side: '左后' },
  { id: 'p011', rim: rims[3], side: '右后' },
];
for (const t of TYRES) {
  put('11209', 0, {
    on: t.rim.id, stud: 0, receptor: 0, up: '+y', rot: 0, step: 4, id: t.id,
    note: `${t.side}轮胎 11209：扣在 ${t.rim.id} 的轮辋凸缘上，胎孔与轮辋同轴（世界 z 轴）`,
  });
}

// ================================================================ 第二阶段 Step 5：侧板（轮拱基座）
// 3666 = 1×6 蓝色板。rot 90 → x 占 1 格、z 占 6 格。
// 左侧 x2..3：底面 2 颗反扣落在底盘 ly=3 主梁凸点（x2.5 / z2.5、3.5）。
const railL = put('3666', 1, {
  at: [2, 3, 0], rot: 90, step: 5, id: 'p016',
  note: '左侧板 3666（1×6 蓝色板，rot90 → x2..3 / z0..6）：压在底盘 ly=3 主梁 2 颗凸点上，' +
    '顶面 y=4 的 6 颗凸点同时承载左侧前、后两只轮拱（每只实扣 2 颗底孔）',
});
const railR = put('3666', 1, {
  at: [9, 3, 0], rot: 90, step: 5, id: 'p017',
  note: '右侧板 3666（x9..10 / z0..6）：与 p016 关于 x=6 平移镜像（BOM 3666 c1 仅 2 件，正好一段一侧）',
});

// ================================================================ Step 6：四个轮拱（已移到车轮正上方）
const GUARDS = [
  { id: 'p012', at: [0, 0, 0], rot: 0, label: '左前', rail: 'p016', band: 'z-0.4..0.1', wheel: 'z-0.2..0.8' },
  { id: 'p013', at: [8, 0, 0], rot: 0, label: '右前', rail: 'p017', band: 'z-0.4..0.1', wheel: 'z-0.2..0.8' },
  { id: 'p014', at: [0, 0, 4], rot: 180, label: '左后', rail: 'p016', band: 'z5.5..6.0', wheel: 'z5.2..6.2' },
  { id: 'p015', at: [8, 0, 4], rot: 180, label: '右后', rail: 'p017', band: 'z5.5..6.0', wheel: 'z5.2..6.2' },
];
for (const g of GUARDS) {
  put('50745', 15, {
    at: g.at, rot: g.rot, step: 6, id: g.id,
    note: `${g.label}轮拱 50745：at=${JSON.stringify(g.at)}、rot=${g.rot}。顶板 x${g.at[0]}..${g.at[0] + 4} / ` +
      `z${g.at[2]}..${g.at[2] + 2}，y4..5 片；环心 (x=${g.at[0] + 2}, y=0) 与车轮中心 (x=${g.at[0] + 2}, y=-0.75) 重合，` +
      `**拱洞真正骑在车轮正上方**（拱带 ${g.band}，轮胎 ${g.wheel}）。` +
      `底孔（ly=4）实扣侧板 ${g.rail} 顶面凸点 2 颗。`,
  });
}

// 乘员舱地板：3020（2×4 灰板）扣在底盘 ly=0.5 的中央低槽凸点上，形成 y=1.5 的地板。
const cockpitFloor = put('3020', 71, { on: 'p001', stud: 10, receptor: 0, step: 8, id: 'p030',
  note: '乘员舱地板 3020 中等灰 2×4：扣底盘 x4..8 中央低槽（ly=0.5）凸点，顶面 y=1.5 供内饰' });

// ================================================================ 第二阶段 Step 7：车身甲板（引擎盖 / 后备箱盖）
// 87609 = 2×6 板（4 颗**侧凸点** + 4 颗抬高凸点），BOM c15 ×2 —— 正是 page-05 / page-30 里
// 车头、车尾那两块带侧凸点的白色甲板。
// 落位 x = -1 与 x = +7（各占 6 格，z2..4，y4..5）：两块的侧凸点都落在 z=4 一侧、y=5.25，
// 且**完全避开** x4..8 的左右车身墙（z1..2 / z4..5）—— 否则侧凸点会扎进侧墙侧面（stud-intrusion）。
// 顶面 y=5 出普通凸点、x 奇数格出 y=6 抬高凸点；以下细节件全部落在这些凸点上。
const hood = put('87609', 15, { at: [-1, 4, 2], rot: 0, step: 7, id: 'p018',
  note: '前盖 87609 白色 2×6 带侧凸点板：x-1..5 / z2..4，压在底盘 ly=3 主梁上；' +
    '顶面 y=5 普通凸点 + x 奇数格 y=6 抬高凸点 + z=4 侧 4 颗 +z 侧凸点' });
const trunk = put('87609', 15, { at: [7, 4, 2], rot: 0, step: 7, id: 'p019',
  note: '后盖 87609 白色 2×6 带侧凸点板：x7..13 / z2..4，与前盖并列铺满全车' });

// 车头：红色装饰块、车头饰板、方向盘总成
put('3021', 4, { on: hood.id, stud: 3, receptor: 0, step: 7, id: 'p020',
  note: '红色 2×3 板 3021：扣前盖 x0.5/z3.5 抬高凸点（y=6），page-05 实拍车头红色装饰块' });
put('3023', 15, { on: hood.id, stud: 0, receptor: 0, step: 7, id: 'p021',
  note: '白色 1×2 板 3023：扣前盖 x-0.5/z2.5 凸点（y=5），补齐车头最前端上沿' });
put('2412a', 0, { on: hood.id, stud: 11, receptor: 0, step: 7, id: 'p022',
  note: '黑色格栅 2412a 1×2：扣前盖 x4.5/z3.5 凸点（y=5），紧邻挡风玻璃前的进气格栅，page-20 位置' });
// 方向盘放在**乘员舱地板**（而不是前盖）上：73081 的立柱高 6 片，立在前盖上会顶到挡风玻璃。
// 落到 3020 地板后，转向柱 y1.5..7.5 正好在挡风玻璃（y6 起）前方，与 page-08 实拍一致。
put('73081', 14, { on: cockpitFloor.id, stud: 2, receptor: 0, step: 9, id: 'p023',
  note: '方向盘总成 73081（黄）：扣乘员舱地板 3020 的 x5.5/z2.5 凸点，转向柱朝 +x 车头方向，' +
    '与 page-08 方向盘位于挡风玻璃前的实拍位置一致' });

// 车尾：红色侧凸点砖、尾灯、后舱内饰
put('52107', 4, { on: trunk.id, stud: 3, receptor: 0, step: 7, id: 'p024',
  note: '红色 1×2 侧凸点砖 52107：扣后盖 x8.5/z3.5 抬高凸点（y=6），侧凸点朝 ±z，' +
    'page-15 右图车尾那块红砖' });
put('54200', 36, { on: trunk.id, stud: 9, receptor: 0, step: 7, id: 'p025',
  note: '尾灯 54200（透明红 1×1 cheese）：扣后盖 x11.5/z3.5 抬高凸点（y=6），车尾左角' });
put('54200', 36, { on: trunk.id, stud: 1, receptor: 0, step: 7, id: 'p026',
  note: '尾灯 54200（透明红 1×1 cheese）：扣后盖 x7.5/z3.5 顶面凸点（y=5），车尾右角' });
put('2432', 14, { on: trunk.id, stud: 8, receptor: 0, step: 9, id: 'p027',
  note: '黄色带把手光面砖 2432：扣后盖 x11.5/z2.5 凸点（y=5），page-12 的黄色饰件' });
put('3023', 272, { on: trunk.id, stud: 0, receptor: 0, step: 7, id: 'p028',
  note: '深蓝 1×2 板 3023：扣后盖 x7.5/z2.5 凸点（y=5），后排座椅前的深色饰条' });
put('35480', 71, { on: trunk.id, stud: 4, receptor: 0, step: 7, id: 'p029',
  note: '中灰圆端板 35480 1×2：扣后盖 x9.5/z2.5 凸点（y=5），连接前盖与后排饰条的过渡件' });

// ================================================================ Step 8：车身侧墙
// 3010（1×4 蓝砖）扣在底盘 x4..8 的 z1.5 / 4.5 凸点上，顶面 y=6 → 挡风玻璃的 6 颗反扣点。
put('3010', 1, { at: [4, 3, 1], rot: 0, step: 8, id: 'p031',
  note: '左侧车身墙 3010 蓝色 1×4（x4..8 / z1..2，y3..6）：底盘 ly=3 凸点支承，' +
    '顶面 y=6 的 4 颗凸点供挡风玻璃反扣 —— POLICE 字样的位置' });
put('3010', 1, { at: [4, 3, 4], rot: 0, step: 8, id: 'p032',
  note: '右侧车身墙 3010 蓝色 1×4（x4..8 / z4..5）：与左墙关于 z=3 镜像' });

// ================================================================ Step 10：挡风玻璃 + 车顶 + 顶灯
put('57783', 43, { at: [4, 6, 1], rot: 270, step: 10, id: 'p033',
  note: '挡风玻璃 57783（透明浅蓝 4×3 / 1⅓ 砖高）：8 颗反扣全部落在左右车身墙 ' +
    '(p031/p032) 顶面 y=6 的凸点上；斜面朝 +x 车头（rot270），顶面 y=10 出 2 颗凸点' });
put('98281', 15, { at: [4, 10, 1], rot: 90, step: 10, id: 'p034',
  note: '车顶 98281 白色曲线楔形（6×4，rot90 → x4..10 / z1..5）：反扣在挡风玻璃顶面 y=10 的 2 颗凸点上，' +
    '四边向下弯成车顶弧线；顶面 y=12 的 4 颗凸点备顶灯' });
put('2431', 33, { on: 'p034', stud: 2, receptor: 0, step: 10, id: 'p035',
  note: '顶灯长条 2431（透明蓝 1×4）：扣车顶 y=12 的 x6.5/z2.5 凸点，沿车长方向横跨车顶' });
put('54200', 47, { on: 'p034', stud: 0, receptor: 0, step: 10, id: 'p036',
  note: '顶灯斜砖 54200（透明 1×1 cheese）：扣车顶 y=12 的 x6.5/z3.5 凸点，做警灯圆角端头' });

// ================================================================ Step 11：车侧踏板（深蓝）+ 车头/车尾造型件
// 3710（1×4 深蓝板）扣底盘 x4..8 的 z0.5 / 5.5 低横梁（ly=1.5），是页 21-22 里那两条深蓝色侧踏板。
// 后轴附近（x6..10）被轮胎占位，只能用前段 x4..8 —— 与实拍前段踏板长度一致。
put('3710', 272, { on: 'p001', stud: 8, receptor: 0, step: 11, id: 'p039',
  note: '左侧踏板 3710（深蓝 1×4）：扣底盘 z0.5 低横梁（ly=1.5、x4.5），at=[4,1.5,0]；车侧下缘那条深蓝饰条' });
put('3710', 272, { on: 'p001', stud: 13, receptor: 0, step: 11, id: 'p040',
  note: '右侧踏板 3710（深蓝 1×4）：扣底盘 z5.5 低横梁（x4.5），at=[4,1.5,5]；关于 z=3 镜像' });

// 前脸/尾部楔形收口：60477（1×4 斜面砖，18°）扣在前盖/后盖顶面凸点上，向车外倾斜。
put('60477', 15, { on: trunk.id, stud: 11, receptor: 0, step: 11, id: 'p042',
  note: '车尾斜面 60477（白 1×4 18° 斜砖）：扣后盖 x12.5/z3.5 凸点（y=5），斜面朝车尾压低，' +
    '做成 page-27 的尾部楔形收口' });
put('34103', 0, { on: cockpitFloor.id, stud: 1, receptor: 0, step: 11, id: 'p050',
  note: '黑色 1×3 带 2 凸点跳板 34103：扣乘员舱地板 x4.5/z3.5 凸点，副驾侧的连接件（BOM c0 ×2 之一）' });
put('3023', 272, { on: 'p031', stud: 3, receptor: 0, step: 11, id: 'p051',
  note: '深蓝 1×2 板 3023：扣左侧车身墙 3010 顶面最靠车尾的凸点（x7.5/y6/z1.5），' +
    '车顶后部的深蓝压边（BOM c272 ×3 之一）' });
put('3023', 272, { on: 'p032', stud: 3, receptor: 0, step: 11, id: 'p052',
  note: '深蓝 1×2 板 3023：扣右侧车身墙顶面 x7.5/y6/z4.5 凸点，与 p051 关于 z=3 镜像（BOM c272 ×3 之三）' });
put('2420', 1, { on: trunk.id, stud: 7, receptor: 0, step: 11, id: 'p043',
  note: '蓝色 L 形转角板 2420（2×2 缺一角）：扣后盖 x10.5/z3.5 抬高凸点（y=6），车尾右角的蓝色转角' });
put('85984', 15, { on: hood.id, stud: 4, receptor: 0, step: 11, id: 'p044',
  note: '白色 1×2 斜砖 85984：扣前盖 x1.5/z2.5 凸点（y=5），车头上沿的斜收边' });
put('29119', 15, { on: hood.id, stud: 1, receptor: 0, step: 11, id: 'p047',
  note: '右弧面砖 29119（白色，带缺口）：扣前盖 x-0.5/z3.5 凸点（y=5），车头右前角的圆弧收口' });
put('29120', 15, { on: hood.id, stud: 9, receptor: 0, step: 11, id: 'p048',
  note: '左弧面砖 29120（白色，带缺口）：扣前盖 x3.5/z3.5 抬高凸点（y=6），车头左前角的圆弧收口' });
put('98138', 33, { on: hood.id, stud: 10, receptor: 0, step: 11, id: 'p049',
  note: '透明蓝圆光面砖 98138：扣前盖 x4.5/z2.5 凸点（y=5），车头顶面圆灯（BOM c33 ×2 的第二件）' });
put('98138', 33, { on: 'p034', stud: 1, receptor: 0, step: 11, id: 'p046',
  note: '透明蓝圆光面砖 98138：扣车顶 98281 y=12 的 x7.5/z3.5 凸点（BOM c33 ×2 之一），警灯前端' });


// ================================================================ 收尾
if (skipped.length) {
  console.log(`
未落位 ${skipped.length} 件：`);
  for (const sk of skipped) console.log(`  ${sk.id || ''} ${sk.part} c${sk.color} ${sk.at ? JSON.stringify(sk.at) : 'on ' + sk.on} → ${sk.reason}`);
}
b.assert();
b.save('examples/60239.stage2.brick.json');

const model = b.model();
const counts = {};
for (const p of model.parts) counts[p.part] = (counts[p.part] || 0) + 1;
console.log(`已写出 examples/60239.stage2.brick.json：${model.parts.length} 件`);
console.log('件数统计：', JSON.stringify(counts));
if (skipped.length) {
  console.log(`\n未落位 ${skipped.length} 件：`);
  for (const s of skipped) console.log(`  ${s.part} c${s.color} ${s.at ? JSON.stringify(s.at) : 'on ' + s.on} → ${s.reason}`);
}
