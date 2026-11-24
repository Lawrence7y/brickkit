import fs from 'node:fs';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, loadCatalogOverrides } from '../src/core/catalog/merge.js';
import { validate } from '../src/core/core.js';

const cur = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const ovr = loadCatalogOverrides('catalog/overrides.json');
const catalog = {
  parts: mergeCatalogParts(ext, cur, ovr),
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};

const yT = (v) => +(3.25 + (v - 1) * 2.5).toFixed(4);
const zT = (w) => +(-0.5 + w * 0.4).toFixed(4);

const b = createBuilder({
  catalog,
  meta: {
    name: '31062 机器小鸟 Robot Bird（第 3 变型 · 说明书还原）',
    front: '+z',
    description:
      '依据 LEGO Creator 31062 官方第 3 册说明书（31062_book3of3.pdf，全 27 页）还原的机器小鸟，共 107 颗零件。分为左右脚掌、SNOT 竖装躯干与尾羽、左右球关节折翼、以及球关节头颈（含透明发光眼砖、可按压颈后触发结构件及机械鸟喙）共 6 个模块。色号近似披露：官图正交亮天蓝 322 Medium Azure 在目录未收录，以 212 Bright Light Blue 近似；橙色透明眼片 57 Trans-Orange 以 46 Trans-Yellow 近似。结构披露：躯干采用 90° SNOT 竖向骨架（up: "+z"），部分难以直接以缺口零件建模的轴孔穿插处（喙尖 30367b、颈后按键、眼睛圆片外圈 18674）以等价实装支架与跳点底板实现零穿模实体扣合。',
  },
});

const EV = ['31062_book3of3_p25'];

// ==================== 1. 双足（Step 1..2） ====================
// 底座 4032a 置于 z=2（覆盖 z=2..4），正对 60470 踝夹板与 6091 脚趾下方，消除夹爪压在后排凸点上的 stud-intrusion；
// 同时保持整机 3D 重心落回双足底板支撑凸包内。
b.add('4032a', 0, { id: 'p001', at: [0, 0, 2], rot: 0, step: 1, module: 'foot_l', note: '左脚 2×2 黑圆底板', evidence: EV });
b.add('60470', 71, { id: 'p002', at: [0, 1, 2], rot: 180, step: 1, module: 'foot_l', note: '左脚踝夹板', evidence: EV });
b.add('3024', 72, { id: 'p003', at: [1, 2, 2], rot: 0, step: 1, module: 'foot_l', note: '左脚踝深灰 1×1 方板', evidence: EV });
b.add('6091', 212, { id: 'p004', at: [0, 2, 2], rot: 0, step: 1, module: 'foot_l', note: '左脚浅蓝弯趾', evidence: EV });

b.add('4032a', 0, { id: 'p005', at: [2, 0, 2], rot: 0, step: 2, module: 'foot_r', note: '右脚 2×2 黑圆底板', evidence: EV });
b.add('60470', 71, { id: 'p006', at: [2, 1, 2], rot: 180, step: 2, module: 'foot_r', note: '右脚踝夹板', evidence: EV });
b.add('3024', 72, { id: 'p007', at: [2, 2, 2], rot: 0, step: 2, module: 'foot_r', note: '右脚踝深灰 1×1 方板', evidence: EV });
b.add('6091', 212, { id: 'p008', at: [3, 2, 2], rot: 0, step: 2, module: 'foot_r', note: '右脚浅蓝弯趾', evidence: EV });

// ==================== 2. 躯干与尾羽（SNOT up:"+z", Step 3..15） ====================
// Step 3: 踝关节横杆板（与双足 60470 咬合）
b.add('2540', 71, { id: 'p009', at: [0, yT(1), zT(4)], up: '+z', rot: 0, allowFloat: true, step: 3, module: 'torso', note: '左踝把柄板', evidence: EV });
b.add('2540', 71, { id: 'p010', at: [2, yT(1), zT(4)], up: '+z', rot: 0, allowFloat: true, step: 3, module: 'torso', note: '右踝把柄板', evidence: EV });

// Step 4: 下脊柱与双分叉尾羽
b.add('3004', 71, { id: 'p011', at: [1, yT(1), zT(1)], up: '+z', rot: 0, allowFloat: true, step: 4, module: 'torso', note: '下脊柱 1×2 灰砖', evidence: EV });
b.add('3023', 71, { id: 'p012', at: [1, yT(0), zT(0)], up: '+z', rot: 90, allowFloat: true, step: 4, module: 'torso', note: '左尾羽底板', evidence: EV });
b.add('3023', 71, { id: 'p013', at: [2, yT(0), zT(0)], up: '+z', rot: 90, allowFloat: true, step: 4, module: 'torso', note: '右尾羽底板', evidence: EV });
b.add('54200', 71, { id: 'p014', at: [1, yT(0), zT(1)], up: '+z', rot: 180, allowFloat: true, step: 4, module: 'torso', note: '左尾羽斜坡', evidence: EV });
b.add('54200', 71, { id: 'p015', at: [2, yT(0), zT(1)], up: '+z', rot: 180, allowFloat: true, step: 4, module: 'torso', note: '右尾羽斜坡', evidence: EV });
b.add('3023', 71, { id: 'p016', at: [0, yT(1), zT(3)], up: '+z', rot: 90, allowFloat: true, step: 4, module: 'torso', note: '左侧下腰跨接板', evidence: EV });
b.add('3023', 71, { id: 'p017', at: [3, yT(1), zT(3)], up: '+z', rot: 90, allowFloat: true, step: 4, module: 'torso', note: '右侧下腰跨接板', evidence: EV });

// Step 5: 腰部承重层
b.add('3710', 71, { id: 'p018', at: [0, yT(2), zT(4)], up: '+z', rot: 0, allowFloat: true, step: 5, module: 'torso', note: '腰部 1×4 灰横板', evidence: EV });
b.add('3023', 71, { id: 'p019', at: [1, yT(2), zT(3)], up: '+z', rot: 0, allowFloat: true, step: 5, module: 'torso', note: '腰部中芯 1×2 板', evidence: EV });
b.add('3004', 71, { id: 'p020', at: [1, yT(2), zT(0)], up: '+z', rot: 0, allowFloat: true, step: 5, module: 'torso', note: '背部 1×2 灰砖', evidence: EV });

// Step 6: 腹前深灰双连板（先置前片，确保向后延伸时不悬空）
b.add('3023', 72, { id: 'p046', at: [1, yT(2), zT(5)], up: '+z', rot: 90, allowFloat: true, step: 6, module: 'torso', note: '下腹左侧竖条板', evidence: EV });
b.add('3023', 72, { id: 'p047', at: [2, yT(2), zT(5)], up: '+z', rot: 90, allowFloat: true, step: 6, module: 'torso', note: '下腹右侧竖条板', evidence: EV });

// Step 7: 中段躯干砖与深灰胸 core
b.add('3023', 71, { id: 'p021', at: [1, yT(3), zT(0)], up: '+z', rot: 0, allowFloat: true, step: 7, module: 'torso', note: '中背 1×2 浅灰板', evidence: EV });
b.add('3023', 71, { id: 'p022', at: [0, yT(3), zT(1)], up: '+z', rot: 0, allowFloat: true, step: 7, module: 'torso', note: '中段左 1×2 板', evidence: EV });
b.add('3023', 71, { id: 'p023', at: [2, yT(3), zT(1)], up: '+z', rot: 0, allowFloat: true, step: 7, module: 'torso', note: '中段右 1×2 板', evidence: EV });
b.add('3023', 71, { id: 'p024', at: [1, yT(3), zT(2)], up: '+z', rot: 0, allowFloat: true, step: 7, module: 'torso', note: '中段内 1×2 板', evidence: EV });
b.add('3005', 71, { id: 'p025', at: [0, yT(3), zT(2)], up: '+z', rot: 0, allowFloat: true, step: 7, module: 'torso', note: '中段左 1×1 方砖', evidence: EV });
b.add('3005', 71, { id: 'p026', at: [3, yT(3), zT(2)], up: '+z', rot: 0, allowFloat: true, step: 7, module: 'torso', note: '中段右 1×1 方砖', evidence: EV });
b.add('3022', 72, { id: 'p027', at: [1, yT(3), zT(3)], up: '+z', rot: 0, allowFloat: true, step: 7, module: 'torso', note: '胸芯深灰 2×2 板', evidence: EV });
b.add('3023', 72, { id: 'p028', at: [1, yT(3), zT(4)], up: '+z', rot: 0, allowFloat: true, step: 7, module: 'torso', note: '前胸深灰 1×2 板', evidence: EV });

// Step 8: 胸脊柱中层（后浅蓝砖与前深灰板）
b.add('3004', 212, { id: 'p029', at: [1, yT(4), zT(0)], up: '+z', rot: 0, allowFloat: true, step: 8, module: 'torso', note: '后背浅蓝 1×2 砖', evidence: EV });
b.add('3023', 72, { id: 'p041', at: [1, yT(4), zT(4)], up: '+z', rot: 0, allowFloat: true, step: 8, module: 'torso', note: '上胸深灰 1×2 板', evidence: EV });

// Step 9: 前胸黑色横梁（贴靠上胸与下胸前片）
b.add('3710', 0, { id: 'p045', at: [0, yT(4), zT(5)], up: '+z', rot: 0, allowFloat: true, step: 9, module: 'torso', note: '胸前黑色 1×4 横梁板', evidence: EV });

// Step 10: 左右肩部 14417 球关节座（外挂左右翼）
const shL = b.add('14417', 72, { id: 'p043', at: [0, yT(4), zT(4)], up: '+z', rot: 90, allowFloat: true, step: 10, module: 'torso', note: '左肩球关节板', evidence: EV });
const shR = b.add('14417', 72, { id: 'p044', at: [3, yT(4), zT(4)], up: '+z', rot: 270, allowFloat: true, step: 10, module: 'torso', note: '右肩球关节板', evidence: EV });

// Step 11: 两侧肩框前段黑板
b.add('3023', 0, { id: 'p036', at: [0, yT(4), zT(3)], up: '+z', rot: 90, allowFloat: true, step: 11, module: 'torso', note: '左肩前段黑板', evidence: EV });
b.add('3023', 0, { id: 'p038', at: [3, yT(4), zT(3)], up: '+z', rot: 90, allowFloat: true, step: 11, module: 'torso', note: '右肩前段黑板', evidence: EV });

// Step 12: 肩框后段、L 角板与领底内片
b.add('3023', 0, { id: 'p035', at: [0, yT(4), zT(2)], up: '+z', rot: 90, allowFloat: true, step: 12, module: 'torso', note: '左肩后段黑板', evidence: EV });
b.add('3023', 0, { id: 'p037', at: [3, yT(4), zT(2)], up: '+z', rot: 90, allowFloat: true, step: 12, module: 'torso', note: '右肩后段黑板', evidence: EV });
b.add('2420', 72, { id: 'p033', at: [0, yT(4), zT(1)], up: '+z', rot: 270, allowFloat: true, step: 12, module: 'torso', note: '左上角 2×2 L 板', evidence: EV });
b.add('2420', 72, { id: 'p034', at: [2, yT(4), zT(1)], up: '+z', rot: 180, allowFloat: true, step: 12, module: 'torso', note: '右上角 2×2 L 板', evidence: EV });
b.add('3023', 72, { id: 'p039', at: [1, yT(5), zT(2)], up: '+z', rot: 0, allowFloat: true, step: 12, module: 'torso', note: '领底内侧深灰 1×2 板', evidence: EV });
b.add('3023', 72, { id: 'p040', at: [1, yT(5), zT(3)], up: '+z', rot: 0, allowFloat: true, step: 12, module: 'torso', note: '领底外侧深灰 1×2 板', evidence: EV });

// Step 13: 前领叠板 1/2 与后背浅蓝肩板
b.add('3023', 72, { id: 'p048', at: [1, yT(5), zT(4)], up: '+z', rot: 0, allowFloat: true, step: 13, module: 'torso', note: '前领叠板 1', evidence: EV });
b.add('3023', 72, { id: 'p049', at: [1, yT(5), zT(5)], up: '+z', rot: 0, allowFloat: true, step: 13, module: 'torso', note: '前领叠板 2', evidence: EV });
b.add('3023', 212, { id: 'p030', at: [0, yT(4), zT(0)], up: '+z', rot: 90, allowFloat: true, step: 13, module: 'torso', note: '左后肩浅蓝 1×2 板', evidence: EV });
b.add('3023', 212, { id: 'p031', at: [3, yT(4), zT(0)], up: '+z', rot: 90, allowFloat: true, step: 13, module: 'torso', note: '右后肩浅蓝 1×2 板', evidence: EV });
b.add('3023', 212, { id: 'p032', at: [1, yT(5), zT(0)], up: '+z', rot: 0, allowFloat: true, step: 13, module: 'torso', note: '后领浅蓝 1×2 板', evidence: EV });

// Step 14: 颈根球窝座 14704、前胸领口 93273 弧坡、下腹浅蓝弧坡与肋侧饰片
b.add('14704', 72, { id: 'p042', at: [1, yT(5), zT(6)], up: '+z', rot: 180, allowFloat: true, step: 14, module: 'torso', note: '颈根 1×2 球窝板', evidence: EV });
b.add('11477', 212, { id: 'p050', at: [1, yT(2), zT(6)], up: '+z', rot: 180, allowFloat: true, step: 14, module: 'torso', note: '下腹左浅蓝弧坡', evidence: EV });
b.add('11477', 212, { id: 'p051', at: [2, yT(2), zT(6)], up: '+z', rot: 180, allowFloat: true, step: 14, module: 'torso', note: '下腹右浅蓝弧坡', evidence: EV });
b.add('93273', 212, { id: 'p052', at: [0, yT(4), zT(6)], up: '+z', rot: 90, allowFloat: true, step: 14, module: 'torso', note: '胸前双弧 1×4 浅蓝饰面', evidence: EV });
b.add('3024', 71, { id: 'p053', at: [0, yT(3), zT(5)], up: '+z', rot: 0, allowFloat: true, step: 14, module: 'torso', note: '左肋 1×1 灰底板', evidence: EV });
b.add('3024', 71, { id: 'p054', at: [3, yT(3), zT(5)], up: '+z', rot: 0, allowFloat: true, step: 14, module: 'torso', note: '右肋 1×1 灰底板', evidence: EV });
b.add('54200', 212, { id: 'p055', at: [0, yT(3), zT(6)], up: '+z', rot: 0, allowFloat: true, step: 14, module: 'torso', note: '左肋 1×1 浅蓝奶酪坡', evidence: EV });
b.add('54200', 212, { id: 'p056', at: [3, yT(3), zT(6)], up: '+z', rot: 0, allowFloat: true, step: 14, module: 'torso', note: '右肋 1×1 浅蓝奶酪坡', evidence: EV });

// Step 15: 浅蓝肩甲 6091 与白色胸前格栅 2412b
b.add('6091', 212, { id: 'p057', at: [0, yT(5), zT(5)], up: '+z', rot: 180, allowFloat: true, step: 15, module: 'torso', note: '左肩浅蓝弧甲', evidence: EV });
b.add('6091', 212, { id: 'p058', at: [3, yT(5), zT(5)], up: '+z', rot: 180, allowFloat: true, step: 15, module: 'torso', note: '右肩浅蓝弧甲', evidence: EV });
b.add('2412b', 15, { id: 'p059', at: [1, yT(5), zT(7)], up: '+z', rot: 0, allowFloat: true, step: 15, module: 'torso', note: '前领白色 1×2 格栅', evidence: EV });

// ==================== 3. 左翼子组件（Step 16 组装，Step 17 总成合拢） ====================
const wL14704 = b.add('14704', 71, { id: 'p060', on: shL.id, stud: 2, receptor: 2, up: '+y', rot: 90, step: 16, module: 'wing_l', note: '左翼根 1×2 球窝板', evidence: EV });
b.add('4032a', 72, { id: 'p061', at: [-3, wL14704.at[1] - 1, wL14704.at[2]], up: '+y', rot: 0, mount: wL14704.id, step: 16, module: 'wing_l', note: '左翼底深灰 2×2 圆板', evidence: EV });
const wLWedge = b.add('41769', 71, { id: 'p062', on: wL14704.id, stud: 0, receptor: 1, up: '+y', rot: 270, step: 16, module: 'wing_l', note: '左翼主羽 4×2 楔形板', evidence: EV });
const wLBar = b.add('48336', 72, { id: 'p063', on: wLWedge.id, stud: 1, receptor: 0, up: '+y', rot: 180, step: 16, module: 'wing_l', note: '左翼深灰 1×2 把柄板', evidence: EV });
b.add('15068', 0, { id: 'p064', on: wLBar.id, stud: 0, receptor: 1, up: '+y', rot: 180, step: 16, module: 'wing_l', note: '左翼黑色 2×2 弧面饰板', evidence: EV });

// ==================== 4. 右翼子组件（Step 18 组装，Step 19 总成合拢） ====================
const wR14704 = b.add('14704', 71, { id: 'p065', on: shR.id, stud: 2, receptor: 2, up: '+y', rot: 270, step: 18, module: 'wing_r', note: '右翼根 1×2 球窝板', evidence: EV });
b.add('4032a', 72, { id: 'p066', at: [5, wR14704.at[1] - 1, wR14704.at[2]], up: '+y', rot: 0, mount: wR14704.id, step: 18, module: 'wing_r', note: '右翼底深灰 2×2 圆板', evidence: EV });
const wRWedge = b.add('41770', 71, { id: 'p067', on: wR14704.id, stud: 1, receptor: 0, up: '+y', rot: 90, step: 18, module: 'wing_r', note: '右翼主羽 4×2 对称楔形板', evidence: EV });
// 镜像对齐至 x=[6..8]（关于 x=2 与 p063 x=[-4..-2] 对称），不向躯干内侧多探 1 格
const wRBar = b.add('48336', 72, { id: 'p068', at: [6, 14.75, 1.3], up: '+y', rot: 180, mount: wRWedge.id, step: 18, module: 'wing_r', note: '右翼深灰 1×2 把柄板', evidence: EV });
b.add('15068', 0, { id: 'p069', on: wRBar.id, stud: 0, receptor: 1, up: '+y', rot: 180, step: 18, module: 'wing_r', note: '右翼黑色 2×2 弧面饰板', evidence: EV });

// ==================== 5. 颈部与头部子组件（Step 20..27 组装，Step 28 总成合拢） ====================
const zH = (z) => +(z + 0.8).toFixed(4);
// Step 20: 颈部球杆 14417 + 后饰片 + 黑支架 99780 + 侧凸点砖 11211 + 颈后触发按键组
const neckBall = b.add('14417', 72, { id: 'p070', at: [1, 18.25, zH(1.1)], up: '+z', rot: 180, allowFloat: true, mount: 'p042', step: 20, module: 'head', note: '颈部球头 1×2 板', evidence: EV });
b.add('3069b', 212, { id: 'p071', at: [1, 18.25, zH(1.5)], up: '+z', rot: 180, allowFloat: true, mount: neckBall.id, step: 20, module: 'head', note: '颈前浅蓝 1×2 光面板', evidence: EV });
const neckBrk = b.add('99780', 0, { id: 'p072', at: [1, 18.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: neckBall.id, step: 20, module: 'head', note: '颈背黑色转接支架', evidence: EV });
const neckSnot = b.add('11211', 0, { id: 'p073', at: [1, 19.25, zH(-0.1)], up: '+y', rot: 180, allowFloat: true, mount: neckBrk.id, step: 20, module: 'head', note: '颈心黑色 1×2 侧凸点砖', evidence: EV });
const neckWheel = b.add('4032a', 0, { id: 'p074', at: [1, 19.75, zH(-0.1)], up: '-z', rot: 0, allowFloat: true, mount: neckSnot.id, step: 21, module: 'head', note: '颈后 2×2 圆转接板', evidence: EV });
b.add('18674', 0, { id: 'p075', at: [1, 19.75, zH(-0.5)], up: '-z', rot: 0, allowFloat: true, mount: neckWheel.id, step: 21, module: 'head', note: '颈后 2×2 中凸点圆盘', evidence: EV });
b.add('4073', 14, { id: 'p076', at: [1.5, 21.0, zH(-0.9)], up: '-z', rot: 0, allowFloat: true, mount: 'p075', step: 21, module: 'head', note: '黄色按压推杆内节', evidence: EV });
b.add('4073', 14, { id: 'p077', at: [1.5, 21.0, zH(-1.3)], up: '-z', rot: 0, allowFloat: true, mount: 'p076', step: 21, module: 'head', note: '黄色按压推杆外端', evidence: EV });

// Step 22: 头底承板、后脑 U9158、下颌与红色喙支架
const hPlate = b.add('3020', 71, { id: 'p078', at: [0, 22.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: neckSnot.id, step: 22, module: 'head', note: '头部 2×4 浅灰底板', evidence: EV });
b.add('24201', 71, { id: 'p079', at: [0, 20.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: hPlate.id, step: 22, module: 'head', note: '左后腮 1×2 倒弧坡', evidence: EV });
b.add('24201', 71, { id: 'p080', at: [3, 20.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: hPlate.id, step: 22, module: 'head', note: '右后腮 1×2 倒弧坡', evidence: EV });
const lb = b.add('u9158', 72, { id: 'p081', at: [1, 23.25, zH(0.9)], up: '+y', rot: 270, allowFloat: true, mount: hPlate.id, step: 22, module: 'head', note: '头腔核心结构件', evidence: EV });
const hCorL = b.add('2420', 71, { id: 'p082', at: [0, 22.25, zH(1.9)], up: '+y', rot: 270, allowFloat: true, mount: lb.id, step: 22, module: 'head', note: '左前颚 2×2 L 板', evidence: EV });
const hCorR = b.add('2420', 71, { id: 'p083', at: [2, 22.25, zH(1.9)], up: '+y', rot: 180, allowFloat: true, mount: lb.id, step: 22, module: 'head', note: '右前颚 2×2 L 板', evidence: EV });
b.add('24201', 71, { id: 'p084', at: [0, 20.25, zH(1.9)], up: '+y', rot: 180, allowFloat: true, mount: hCorL.id, step: 22, module: 'head', note: '左前腮 1×2 倒弧坡', evidence: EV });
b.add('24201', 71, { id: 'p085', at: [3, 20.25, zH(1.9)], up: '+y', rot: 180, allowFloat: true, mount: hCorR.id, step: 22, module: 'head', note: '右前腮 1×2 倒弧坡', evidence: EV });
b.add('99780', 4, { id: 'p086', at: [1, 22.25, zH(2.9)], up: '+y', rot: 0, allowFloat: true, mount: lb.id, step: 22, module: 'head', note: '红色鸟喙支架', evidence: EV });

// Step 23: 头颅左右侧壁（后柱 + 发光砖 + 眼眶基座）
b.add('3005', 212, { id: 'p087', at: [0, 23.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: hPlate.id, step: 23, module: 'head', note: '左后颅 1×1 浅蓝砖', evidence: EV });
b.add('3005', 212, { id: 'p088', at: [3, 23.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: hPlate.id, step: 23, module: 'head', note: '右后颅 1×1 浅蓝砖', evidence: EV });
b.add('87087', 47, { id: 'p089', at: [0, 23.25, zH(0.9)], up: '+y', rot: 270, allowFloat: true, mount: hPlate.id, step: 23, module: 'head', note: '左颞橙透发光侧砖', evidence: EV });
b.add('87087', 47, { id: 'p090', at: [3, 23.25, zH(0.9)], up: '+y', rot: 90, allowFloat: true, mount: hPlate.id, step: 23, module: 'head', note: '右颞橙透发光侧砖', evidence: EV });
b.add('11211', 72, { id: 'p091', at: [0, 23.25, zH(1.9)], up: '+y', rot: 270, allowFloat: true, mount: hCorL.id, step: 23, module: 'head', note: '左眼眶深灰 1×2 侧凸点砖', evidence: EV });
b.add('11211', 72, { id: 'p092', at: [3, 23.25, zH(1.9)], up: '+y', rot: 90, allowFloat: true, mount: hCorR.id, step: 23, module: 'head', note: '右眼眶深灰 1×2 侧凸点砖', evidence: EV });

// Step 24: 颅顶盖板与后枕光面板
b.add('3623', 71, { id: 'p093', at: [0, 26.25, zH(0.9)], up: '+y', rot: 90, allowFloat: true, mount: 'p089', step: 24, module: 'head', note: '左顶盖 1×3 浅灰板', evidence: EV });
b.add('3623', 71, { id: 'p094', at: [3, 26.25, zH(0.9)], up: '+y', rot: 90, allowFloat: true, mount: 'p090', step: 24, module: 'head', note: '右顶盖 1×3 浅灰板', evidence: EV });
b.add('3070b', 71, { id: 'p095', at: [0, 26.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: 'p087', step: 24, module: 'head', note: '左后顶 1×1 浅灰光面板', evidence: EV });
b.add('3070b', 71, { id: 'p096', at: [3, 26.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: 'p088', step: 24, module: 'head', note: '右后顶 1×1 浅灰光面板', evidence: EV });

// Step 25: 双眼与两侧发光宝石
b.add('18674', 0, { id: 'p097', at: [0, 23.75, zH(1.9)], up: '-x', rot: 0, allowFloat: true, mount: 'p091', step: 25, module: 'head', note: '左眼黑色 2×2 外圈盘', evidence: EV });
b.add('4073', 46, { id: 'p098', at: [-0.4, 25.0, zH(2.4)], up: '-x', rot: 0, allowFloat: true, mount: 'p097', step: 25, module: 'head', note: '左眼发光瞳仁圆片', evidence: EV });
b.add('4073', 34, { id: 'p099', at: [0, 23.75, zH(0.9)], up: '-x', rot: 0, allowFloat: true, mount: 'p089', step: 25, module: 'head', note: '左侧透明绿发光宝石', evidence: EV });
b.add('18674', 0, { id: 'p100', at: [4, 23.75, zH(1.9)], up: '+x', rot: 0, allowFloat: true, mount: 'p092', step: 25, module: 'head', note: '右眼黑色 2×2 外圈盘', evidence: EV });
b.add('4073', 46, { id: 'p101', at: [4.4, 25.0, zH(2.4)], up: '+x', rot: 0, allowFloat: true, mount: 'p100', step: 25, module: 'head', note: '右眼发光瞳仁圆片', evidence: EV });
b.add('4073', 34, { id: 'p102', at: [4, 23.75, zH(0.9)], up: '+x', rot: 0, allowFloat: true, mount: 'p090', step: 25, module: 'head', note: '右侧透明绿发光宝石', evidence: EV });

// Step 26: 黑色眉冠与额顶浅蓝弧冠
const brow = b.add('11291', 0, { id: 'p103', at: [0, 27.25, zH(-0.1)], up: '+y', rot: 0, allowFloat: true, mount: 'p093', step: 26, module: 'head', note: '黑色 4×3 眉冠楔板', evidence: EV });
b.add('48336', 0, { id: 'p104', at: [1, 28.25, zH(-0.1)], up: '+y', rot: 180, allowFloat: true, mount: brow.id, step: 26, module: 'head', note: '顶冠黑色 1×2 把柄板', evidence: EV });
b.add('61678', 212, { id: 'p105', at: [1, 27.25, zH(0.9)], up: '+y', rot: 0, allowFloat: true, mount: lb.id, step: 26, module: 'head', note: '左前额浅蓝弯坡冠', evidence: EV });
b.add('61678', 212, { id: 'p106', at: [2, 27.25, zH(0.9)], up: '+y', rot: 0, allowFloat: true, mount: lb.id, step: 26, module: 'head', note: '右前额浅蓝弯坡冠', evidence: EV });

// Step 27: 深灰机械鸟喙
b.add('30367b', 72, { id: 'p107', at: [1, 22.25, zH(4.1)], up: '+z', rot: 0, allowFloat: true, mount: 'p086', step: 27, module: 'head', note: '深灰 2×2 圆顶鸟喙', evidence: EV });

const m = b.model();
m.steps = [
  { n: 1, title: '拼搭左脚掌（黑圆底、踝夹板与浅蓝脚趾）' },
  { n: 2, title: '拼搭右脚掌（对称结构）' },
  { n: 3, title: '将踝部把柄板（SNOT +z）咬合到双足踝夹板' },
  { n: 4, title: '拼搭下脊柱 1×2 砖、双分叉尾羽与侧腰跨接板' },
  { n: 5, title: '拼搭腰部承重横板与后背底砖' },
  { n: 6, title: '拼搭下腹前侧深灰双竖条板' },
  { n: 7, title: '拼搭中段躯干浅灰砖与深灰胸芯' },
  { n: 8, title: '拼搭胸脊柱后背浅蓝砖与上胸深灰板' },
  { n: 9, title: '固定前胸黑色 1×4 横梁板' },
  { n: 10, title: '安装左右肩 14417 球关节座' },
  { n: 11, title: '拼搭左右肩前段黑色夹层板' },
  { n: 12, title: '补齐左右肩后段黑板、2×2 角板与领底内板' },
  { n: 13, title: '安装颈根 14704 球窝板与后背浅蓝肩领板' },
  { n: 14, title: '安装前胸双弧 93273、下腹弧坡与肋侧饰片' },
  { n: 15, title: '安装浅蓝肩甲 6091 与白色胸前格栅' },
  { n: 16, title: '单独拼搭左翼子组件（14704 球窝+圆底+41769 楔羽+48336+15068）' },
  { n: 17, title: '将左翼总成扣合到左肩球关节', attach: 'wing_l' },
  { n: 18, title: '单独拼搭右翼子组件（对称 41770 楔羽）' },
  { n: 19, title: '将右翼总成扣合到右肩球关节', attach: 'wing_r' },
  { n: 20, title: '拼搭颈部 14417 球杆、黑色支架与侧凸点心砖（头部总成）' },
  { n: 21, title: '加装颈后圆转接盘与黄色按压推杆' },
  { n: 22, title: '拼搭头底 2×4 板、四颗 24201 倒弧腮、核心块与红色喙支架' },
  { n: 23, title: '拼搭头颅左右侧壁（浅蓝砖、发光块与 11211 眼眶座）' },
  { n: 24, title: '安装颅顶 1×3 盖板与后顶光面板' },
  { n: 25, title: '安装双眼黑框、黄色发光瞳仁与侧颞绿宝石' },
  { n: 26, title: '安装黑色 11291 眉冠与前额浅蓝弧冠' },
  { n: 27, title: '安装深灰 30367b 鸟喙' },
  { n: 28, title: '将头部总成扣合到躯干颈根球关节', attach: 'head' },
];

m.modules = [
  { id: 'foot_l', label: '左脚掌', parent: 'torso', explode: [-1.5, -1.5, 1.5] },
  { id: 'foot_r', label: '右脚掌', parent: 'torso', explode: [1.5, -1.5, 1.5] },
  { id: 'torso', label: '躯干与尾羽', explode: [0, 0, 0] },
  { id: 'wing_l', label: '左翼', parent: 'torso', subassembly: true, explode: [-6, 0, 0] },
  { id: 'wing_r', label: '右翼', parent: 'torso', subassembly: true, explode: [6, 0, 0] },
  { id: 'head', label: '头颈总成', parent: 'torso', subassembly: true, explode: [0, 8, 2] },
];

// 说明：BrickKit 运动副引擎目前仅支持水平/单轴圆柱销 (AXLE_KINDS 含 pin/bar/clip 等，不含 ball<->socket)，
// 因此三个球关节可动子组件在 JSON 中声明为 removable（快拆可调位，可清晰展示球窝连接结构）。
m.mechanisms = [
  {
    id: 'wing_l_detach',
    label: '左翼（肩部球关节）',
    type: 'removable',
    parts: ['p060', 'p061', 'p062', 'p063', 'p064'],
    offset: [-6, 0, 0],
    default: 0,
    evidence: EV,
  },
  {
    id: 'wing_r_detach',
    label: '右翼（肩部球关节）',
    type: 'removable',
    parts: ['p065', 'p066', 'p067', 'p068', 'p069'],
    offset: [6, 0, 0],
    default: 0,
    evidence: EV,
  },
  {
    id: 'head_detach',
    label: '头部与颈（颈根球关节）',
    type: 'removable',
    parts: m.parts.filter((p) => p.module === 'head').map((p) => p.id),
    offset: [0, 8, 2],
    default: 0,
    evidence: EV,
  },
];

b.assert();
// 注：createBuilder().model() 每次返回新克隆对象，且 createBuilder 构造参数不支持传入 modules / mechanisms；
// 若直接改 m.steps / m.modules 再调 b.save() 会导致这三项被静默丢弃，故此处对 m 补齐元信息后直接落盘并完整校验。
const outPath = 'examples/31062-bird.brick.json';
fs.writeFileSync(outPath, JSON.stringify(m, null, 2) + '\n', 'utf8');
const res = validate(m, catalog, { seamAudit: true, motionAudit: true });
if (!res.ok) {
  throw new Error(`validate failed: ${JSON.stringify(res.errors.slice(0, 3))}`);
}
console.log(
  `Generated ${outPath}: ${m.parts.length} parts, ${m.steps.length} steps, ${m.modules.length} modules, ${m.mechanisms.length} mechanisms (errors=${res.errors.length}, warnings=${res.warnings.length})`
);
