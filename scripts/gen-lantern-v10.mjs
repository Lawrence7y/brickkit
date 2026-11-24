// 灯笼 v10 重建脚本 —— 45° 对角双轴严格镜像对称 + 21 片轴向精确对齐 + 端盖真实咬合
//
// 【对称约定】模型包围盒 x/z ∈ [0,10)，45° 对角双轴镜像群 D_2（中心点 center = 5）：
//   · 端盖四向悬臂全部由 b.interlockedCross 生成：penetrate 模式让外臂多出 1 格**穿进核内**，
//     四条臂因此各自横跨一条核边（x=3 / x=7 / z=3 / z=7），端盖不再是「四块板面贴面靠在一起」；
//   · 4 根 1×1 圆砖立柱对应落在 4 臂内收 1 格处（每根 7 节 = 21 片高），关于 x=z 与 x+z=9 两条 45° 轴严格镜像对称；
//   · 中央 4×4 平台（x3..6, z3..6）与 2×2 芯柱（x4..5, z4..5）关于中心完全自对称。
// 【轴向 21 片】深蓝托座 2 + 绿圆板 1 + 5 节 3941(15) + 绿圆板 1 + 深蓝托座 2 = 21 片，
//   与外圈 7 节 3062b 立柱（7×3=21 片）同层齐平，无隐藏圆砖。
//
// 【P7 接缝咬合改造】v10 原稿 44 条接缝告警（seam-disconnected 8 / vertical-through-seam 4 /
//   cantilever-single-stud 32）的几何根因有三处，逐处改造如下：
//   ① 顶盖 y=28..31：原为「中央 2×4 ×2 + 四条 1×3 臂」，臂端停在 x=7 / x=3 / z=7 / z=3，
//      与中央平台只面贴面。改为 interlockedCross(penetrate, armLength=3)：臂总长 4 格（3010），
//      从 x=10 穿到 x=6，横跨 x=7；核内 12 格由原语回溯精确覆盖补满。外端 x=10 与改造前一致。
//   ② 顶盖 y=31..34：原为「中央 2×4 ×2 + 四条 1×2 臂」。改为 interlockedCross(cap, armLength=2)：
//      中心两块 3001(2×4) 整层压住下层四条穿芯臂伸进核内的端头，把上下两层锁成一根整体。
//   ③ 顶面 y=34 盖板：原为两块 3020(2×4) 并排（z=5 处一条 4 格长的板缝贯穿 y=31..35）。
//      改为一块 3031(4×4)，一条缝都不留。
//   底座保持 v10 已验证结构：y=7 深蓝托座的四向 1×2 绑层同时压在「中央平台 + 外臂」上，
//      已经把底座 x=7/x=3/z=7/z=3 四条接缝扣死，无需改动（改成穿芯反而会把绑层赖以落座的核内格位吃掉）。
//   深蓝托座 y=7..9：y=8 由「2×2 + 四向 1×2 绑层」改为整块 3031(4×4) 板 + 四角 1×1 板，
//      用一块整板一次压住 y=7 层的全部内缝（原稿这里 4 条 hop=3 的断连对只剩绑层互相贴面）。
import fs from 'node:fs';
import { createBuilder } from '../src/core/builder.js';

const catalog = JSON.parse(fs.readFileSync(new URL('../catalog/parts.json', import.meta.url), 'utf8'));

const P = {
  colSeg: 7,
  baseCol: 378, capCol: 31, blue: 272, colCol: 29, corePink: 29, lav: 31,
};
const GREEN = P.baseCol, CAP = P.capCol, BLUE = P.blue, RED = 4, MINT = 10;

const b = createBuilder({
  catalog,
  meta: {
    name: '粉紫灯笼（v10 · 45° 对角双轴镜像对称 + 21 片轴向对齐 + 端盖穿芯咬合）',
    createdAt: '2026-11-05',
    front: '+z',
    photoSet: 'lantern.photos.gt.json',
    observations: 'lantern.observations.v10.json',
    buildScript: 'scripts/gen-lantern-v10.mjs',
    verificationPriority: '零件位置/几何 >> 颜色',
    description:
      '四向单臂与 4 根 1×1 立柱基于 45° 对角双轴（x=z 与 x+z=9）严格镜像对称，通过 b.diagonalQuad / b.interlockedCross 自动生成无偏置坐标；' +
      '上下端盖由 interlockedCross 的 penetrate + cap 两层交错咬合：四条外臂各多 1 格穿进 4×4 核内横跨核边，' +
      '核内 12 格由回溯精确覆盖补满，上层 2×4 大砖整层压住下层穿芯臂端头；顶面用一块 4×4 整板消除板缝；' +
      '轴向 21 片严格对齐：深蓝托座 2 + 绿圆板 1 + 5 节 3941(15) + 绿圆板 1 + 深蓝托座 2 = 21 片，与外圈 7 节立柱同层齐平。',
  },
});

let STEP = 0;
const stepOf = () => ++STEP;
const EV = ['lantern_gt_side_flat_1', 'lantern_gt_side_flat_2'];

/**
 * 端盖十字层：一层 4×4 中心核 + 四条 1 格宽外臂，全部由 b.interlockedCross 生成。
 *
 * penetrate：外臂总长 = armLength + 1（多出来的 1 格插进核内，横跨核边 x=3/x=7/z=3/z=7）；
 *            核内 16 格扣掉 4 个穿芯格位后剩 12 格，由原语回溯覆盖补满，零空洞零重叠。
 * cap：      中心用两块 2×4 大砖整层压住下一层穿芯臂的端头，把上下两层锁成一根整体。
 *
 * 四向坐标由原语内部的 diagonalQuad 镜像公式推导，严格关于 x−5 = z−5 与 x+z = 10 两条
 * 45° 对角轴闭合，绝不产生风车状手性偏置或 -x/-z 负向悬臂起点错位。
 */
function crossLayer({ y, h, color, mode, armLength, module, note }) {
  return b.interlockedCross(color, {
    center: 5,
    coreSize: 4,
    armLength,
    armWidth: 1,
    y,
    h,
    mode,
    step: stepOf(),
    module,
    note,
    status: 'confirmed',
    evidence: EV,
  });
}

/** 底座砖十字层（v10 保留结构）：中央 2×4 ×2 + 四向 1 格宽单臂。
 *  该层的接缝由上方的深蓝托座绑层跨接（y=7 blueSeat withTies），本身不需要穿芯。 */
function brickCross({ y, color, wide, tag }) {
  b.add('3001', color, { at: [3, y, 3], step: stepOf(), module: tag, note: tag + ' 中央平台 2×4（-z 半）', status: 'confirmed', evidence: EV });
  b.add('3001', color, { at: [3, y, 5], step: stepOf(), module: tag, note: tag + ' 中央平台 2×4（+z 半）', status: 'confirmed', evidence: EV });
  const arm = wide ? '3622' : '3004';
  const zh = wide ? '1×3 砖（内侧宽层 → 外耳）' : '1×2 砖（外侧窄层）';
  b.diagonalQuad(arm, color, {
    at: [7, y, 5], center: 5, stepFn: () => stepOf(), module: tag,
    note: tag + ' ' + zh, status: 'confirmed', evidence: EV,
  });
}

// ============ 1. 底端盖：薄荷绿薄板十字（最底面，臂端留粉砖底面）============
b.add('3020', GREEN, { at: [3, 0, 3], step: stepOf(), module: 'base', note: '底面薄板 2×4（-z 半）', status: 'confirmed', evidence: EV });
b.add('3020', GREEN, { at: [3, 0, 5], step: stepOf(), module: 'base', note: '底面薄板 2×4（+z 半）', status: 'confirmed', evidence: EV });
b.diagonalQuad('3023', GREEN, {
  at: [7, 0, 5], center: 5, stepFn: () => stepOf(), module: 'base',
  note: '底面薄板 1×2 单臂（臂端留粉砖底面）', status: 'confirmed', evidence: EV,
});
// y=1 外侧窄砖层：penetrate armLength=2 → 臂总长 3 格（3622 1×3 砖），多出的 1 格插进核内
// 横跨核边 x=7 / z=7；**外端仍是 x=9 / z=9**（与 v10 的 3004 外端逐格一致，外轮廓不变）。
// 这一层是底座四条竖缝的封口件：原稿 3004 停在 x=7，与中央 2×4（x[3,7)）只面贴面。
crossLayer({ y: 1, h: 3, color: CAP, mode: 'penetrate', armLength: 2, module: 'base', note: '底端盖外侧窄砖层（1×3 砖穿芯 1 格）' });
// y=4 内侧宽砖层：保持 v10 的「中央 2×4 ×2 + 四向 1×3 臂（外耳到 x=10）」。这一层不需要穿芯——
// 它的四条接缝已被上下两层的穿芯件（y=1 的 3622、y=7 深蓝托座绑层）跨过。
brickCross({ y: 4, color: CAP, wide: true, tag: 'base' });

// ============ 2. 轴向 21 片通道 ============
const CH_Y = 7;
// y=7 深蓝托座：中央 2×2 + 四向 1×2 绑层（绑层横跨「臂↔中央」接缝，同时压在下方砖面上）。
b.add('3022', BLUE, { at: [4, CH_Y, 4], step: stepOf(), module: 'base', note: 'base 深蓝托座：中央方板 2×2（镜像自重合）', status: 'confirmed', evidence: EV });
b.diagonalQuad('3023', BLUE, {
  at: [6, CH_Y, 5], center: 5, stepFn: () => stepOf(), module: 'base',
  note: 'base 深蓝托座：跨接缝绑层 1×2', status: 'confirmed', evidence: EV,
});
// y=8 深蓝托座：整块 4×4 板（3031）一次压住 y=7 层的全部内缝，外挑 1 格用四角 1×1 板补齐，
// 这样深蓝托座的外轮廓（x/z ∈ [2,8) 的四角外挑）与 v10 逐格一致，但内部不再有「2×2 + 四条绑层」
// 互相只面贴面的四对断连。
b.add('3031', BLUE, { at: [3, CH_Y + 1, 3], step: stepOf(), module: 'base', note: 'base 深蓝托座：整块 4×4 板（压住 y=7 层全部内缝）', status: 'confirmed', evidence: EV });
b.diagonalQuad('3024', BLUE, {
  at: [7, CH_Y + 1, 5], center: 5, stepFn: () => stepOf(), module: 'base',
  note: 'base 深蓝托座：四角 1×1 板（外挑 1 格，保住 v10 外轮廓）', status: 'confirmed', evidence: EV,
});
b.add('4032', MINT, { at: [4, CH_Y + 2, 4], step: stepOf(), module: 'core', note: '下端绿色圆板 2×2', status: 'confirmed', evidence: EV });
const coreColors = [RED, P.corePink, RED, P.corePink, RED];
for (let i = 0; i < coreColors.length; i++) {
  b.add('3941', coreColors[i], { at: [4, CH_Y + 3 + i * 3, 4], step: stepOf(), module: 'core', note: '芯柱第 ' + (i + 1) + '/5 节（2×2 圆砖）', status: 'confirmed', evidence: EV });
}
b.add('4032', MINT, { at: [4, CH_Y + 18, 4], step: stepOf(), module: 'core', note: '上端绿色圆板 2×2', status: 'confirmed', evidence: EV });
b.add('3022', BLUE, { at: [4, CH_Y + 19, 4], step: stepOf(), module: 'cap', note: 'cap 深蓝托座：中央方板 2×2（镜像自重合）', status: 'confirmed', evidence: EV });
b.add('3022', BLUE, { at: [4, CH_Y + 20, 4], step: stepOf(), module: 'cap', note: 'cap 深蓝托座：中央方板 2×2（镜像自重合）', status: 'confirmed', evidence: EV });

// ============ 3. 立柱：4 根（对角双轴对称），7 节 = 21 片 ============
for (let i = 0; i < P.colSeg; i++) {
  b.diagonalQuad('3062b', P.colCol, {
    at: [8, CH_Y + i * 3, 5], center: 5, stepFn: () => stepOf(), module: 'columns',
    note: '立柱第 ' + (i + 1) + '/7 节 1×1 圆砖', status: 'confirmed', evidence: EV,
  });
}

// ============ 4. 顶端盖 ============
const TOP_Y = CH_Y + 21;
// y=28 内侧宽砖层：penetrate armLength=3 → 3010(1×4) 砖穿芯 1 格，
// 外端 x=10 / z=10（与 v10 的 3622 外端一致），内端插到 x=6 / z=6，横跨核边 x=7 / z=7。
crossLayer({ y: TOP_Y, h: 3, color: CAP, mode: 'penetrate', armLength: 3, module: 'canopy', note: '顶端盖内侧宽砖层（1×4 砖穿芯 1 格）' });
// y=31 外侧窄砖层：cap armLength=2 → 中心两块 3001(2×4) 整层压住下层 4 条穿芯臂的端头，
// 外臂 3004(1×2) 外端 x=9 / z=9；中心 2×4 的板缝（z=5）与下层核内补缝正交，杜绝共面通缝。
crossLayer({ y: TOP_Y + 3, h: 3, color: CAP, mode: 'cap', armLength: 2, module: 'canopy', note: '顶端盖外侧窄砖层（中心 2×4 压缝）' });
// y=34 顶面：一块 3031(4×4) 整板（v10 是两块 3020 并排，z=5 处留下一条 4 格长板缝）。
// 淡紫 3021(2×3) 两块保持 v10 的 rot:90（2 宽 3 深）在 x 向并排，外轮廓 x[3,7)×z[3,6) 逐格不变；
// 两块之间的 x=5 接缝由下方 4×4 整板跨过，y=31 层的 z=5 缝由 3021 的整片跨过，不再有通缝。
const PLATE_Y = TOP_Y + 6;
b.add('3031', CAP, { at: [3, PLATE_Y, 3], step: stepOf(), module: 'canopy', note: '顶部中央盖板 4×4 整板（消除 v10 的 z=5 板缝）', status: 'confirmed', evidence: EV });
b.add('3021', P.lav, { at: [3, PLATE_Y + 1, 3], rot: 90, step: stepOf(), module: 'canopy', note: '淡紫 2×3 板（西北侧，旋转 90° → 2 宽 3 深）', status: 'confirmed', evidence: EV });
b.add('3021', P.lav, { at: [5, PLATE_Y + 1, 3], rot: 90, step: stepOf(), module: 'canopy', note: '淡紫 2×3 板（东北侧，关于 x=z 与前者镜像；x=5 接缝被下方 4×4 整板跨过）', status: 'confirmed', evidence: EV });

b.assert();
// 智能分步：上面的 stepOf() 只保证「逐件递增」，会把 4 根四向对称立柱拆成 28 个单步，说明书因此膨胀到 80+ 页。
// autoStep 按「支撑拓扑 → 同类同层对称聚类 → 子组件独立成步」重排：
// interlockedCross 写下的「错缝咬合组#…」族标记让每条端盖十字保持为不可拆的原子组。
// 只改 step 与 steps[]，坐标/颜色/零件号/对称关系一律不动（diff 与 validate 结果不变）。
const stepInfo = b.autoStep({ force: true });
// 注：曾尝试把 y≤27 的 cap 托座件并入 y=28 穿芯层以消除 --assembly-audit 的 insertion-blocked，
// 但实测反而把告警从 1 条增加到 5 条并引入 step-order 警告（p040/p041 被排到支撑件之前）。
// 该层「2×2 托座 + 4×4 穿芯补缝」本身是 interlockedCross 的固有形状，
// 要彻底解决需改原语让核内补缝件与穿芯臂同步、或在 cap 层留出装配通道——留待原语层修复。
b.save('examples/lantern.reconstructed.v10.brick.json');
const m = JSON.parse(fs.readFileSync('examples/lantern.reconstructed.v10.brick.json', 'utf8'));
console.log('parts', m.parts.length, 'CH_Y', CH_Y, 'TOP_Y', TOP_Y, 'heightPlates', PLATE_Y + 2);
console.log('steps', stepInfo.steps, 'changed', stepInfo.changed, 'stepOrderWarnings', stepInfo.stepOrderWarnings);
