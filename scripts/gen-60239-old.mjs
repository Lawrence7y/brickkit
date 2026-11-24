// 60239 警察巡逻车（LEGO City 60239 Police Patrol Car）—— P15 全量重建（91 件终稿）
//
// 数据来源：out/manual-pages/60239/page-01..36.png（36 页官方说明书，200 dpi）
// 零件清单：examples/60239.bom.json（52 种 / 91 件；与 page-34~35 零件总表逐件核对一致）
// 验收标准：examples/60239/60239.acceptance.json（83 主体 + 8 配件，root = p001 = 28324 底盘）
//
// ---------------------------------------------------------------------------
// 【坐标系】x = 车长（0..12，+x 车头），z = 车宽（0..6），y = 高度（片）。
//
// 【28324 底盘的实测可用面】（官方 .dat 几何 + builder 实测凸点坐标）
//   y=3   凸点：x ∈ {0.5,1.5,2.5,3.5,8.5,9.5,10.5,11.5} × z ∈ {2.5,3.5}   ← 前/后甲板
//   y=1.5 凸点：x ∈ {4.5..7.5} × z ∈ {0.5,5.5}                           ← 左右侧翼（下沉 1 片）
//   y=0.5 凸点：x ∈ {4.5..7.5} × z ∈ {2.5,3.5}                           ← 中央凹槽底
//   四角 x0..4 与 x8..12 的 z0..2 / z4..6 区域**完全没有实体** —— 那是车轮井。
//
// 【轮拱落位（本次核心考点，已用 partBoxes 逐盒验证）】
//   50745 的 2 个底孔在 ly=2 片（antistud 平面 = at[1]+2），4 个顶凸点在 ly=5 片。
//   车轮：18892 轮销在 z=0.3 / z=5.7、x=2 / x=10；轮胎 11209 盒 y[-4.125, 2.875]、z 宽 1.0。
//   车轮井内没有任何实体，因此先铺「轮拱安装板」把甲板外扩一层（y3..4），让 y=4 的凸点
//   出现在轮拱底孔正下方：前段 3021 红 2×3 ×2、后段 3666 蓝 1×6 ×2。
//   轮拱 at[1]=2，两颗底孔同时咬在安装板顶面：
//     at=[0/8, 2, -1] rot 180 → 拱带 z-0.5..0；at=[0/8, 2, 5] rot 0 → 拱带 z6.5..7
//   拱脚 y 从 2 起（低于胎顶 2.875），x 区间落在轮胎（x0.5..3.5 / 8.5..11.5）两侧 ——
//   拱洞真正套住轮胎上缘，这就是「轮拱罩住车轮」的量化判据。
//
// 【说明书步骤 → 本脚本实现】（页码 = 印刷页号，见 out/manual-pages/60239）
//   s1 28324 底盘 │ s2 3666×2 后安装板 │ s3 3021×2 前安装板 + 3023b 地板
//   s4 52107 中控台 │ s5 73081 方向盘台 + 2432 夹板 │ s6 3002 发动机 + 30414 仪表台
//   s7 22889×2 车身侧围 │ s8 18892×2 轮轴 │ s10 15207×2 窗框 │ s11/s12 3010 左右门
//   s14 50745×4 轮拱 │ s15 2412a 格栅 │ s16 87609 + 93606 车尾 │ s18 54200×2 尾灯
//   s19 85984×2 + 35480 │ s20 2431 尾灯上盖 │ s22 32059 座舱底板 │ s23 34103×2 跳板
//   s24 43722a/43723a 后窗框 │ s25 47456 + 3069b 后窗 │ s26 60477×2 引擎盖
//   s28 4162×2 侧裙 │ s29 57783 挡风玻璃 │ s32 3710 引擎盖压条 │ s34 3020 顶板
//   s35 3023b + 98138 │ s36 85984 + 93273 │ s39 98281 车顶 │ s40 2420×2 │ s41 27263×2
//   s42 29119×2 / 29120×2 │ s43 87609 车顶后缘 │ s44 2431 警灯条
//   s45 11208×4 轮辋 + 11209×4 轮胎 │ s46 8 件独立配件
//
// 执行：node scripts/gen-60239.mjs
// 产物：examples/60239.brick.json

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
// 28324 / 18892 / 32059 / 22889 / 87609 / 98281 / 43722a / 43723a / 27263 / 57783 等只存在于
// LDraw 扩充目录；50745 / 11208 / 11209 在精选目录里有人工修好的 antistudCells / wheel 字段，
// mergeCatalogParts 用后者覆盖前者（P14 修正过的 50745 就是这样生效的）。
const catalog = {
  parts: mergeCatalogParts(ldraw.parts, curated.parts),
  colors: curated.colors,
};

const b = createBuilder({
  catalog,
  meta: {
    name: 'LEGO 60239 警察巡逻车',
    createdAt: '2026-11-06',
    front: '+x',
    buildScript: 'scripts/gen-60239.mjs',
    photoSet: null,
    note:
      '按官方说明书 page-05..page-32 的 45 个步骤重建：28324 底盘 → 轮拱安装板/地板 → 座舱内饰 → ' +
      '车身侧板与 POLICE 车门 → 4 个 50745 轮拱罩住四轮 → 引擎盖与格栅 → 挡风玻璃/后窗/车顶警灯 → 4 组车轮。' +
      '共 91 件 = 83 主体 + 8 配件（人仔 4 件 + 路锥 4 件，parts[].accessory 显式声明）。',
  },
});

// ---------------------------------------------------------------- 放置工具
const FAILS = [];

/** 显式整数格坐标放置；失败记入 FAILS 并返回 null */
function P(part, color, at, opts = {}) {
  const { tag = part, ...rest } = opts;
  const r = b.tryAdd(part, color, { at, ...rest });
  if (!r.ok) { FAILS.push(`[${tag}] ${part}/${color} @${JSON.stringify(at)} rot=${rest.rot ?? 0}：${r.message}`); return null; }
  return r.part;
}
/** 按 id 取已放置零件（子件用 on/stud 扣合到父件） */
function G(id) {
  const p = b.getPart(id);
  if (!p) throw new Error(`G('${id}')：该 id 还没有被放置`);
  return p;
}
/**
 * 半格层零件：在目标点周围的合法扣合位置里取最近的一个（不手写小数坐标）。
 * 只用于 off-grid 件（如 34103 跳板必须落在底盘 y=1.5 的侧翼凸点上）。
 */
function N(part, color, target, opts = {}) {
  const { tag = part, radius = 3, ...rest } = opts;
  const [cx, cy, cz] = target;
  const cands = b.findCandidates(part, { ...(rest.rot !== undefined ? { rot: rest.rot } : {}) })
    .filter((c) => Math.abs(c.at[0] - cx) <= radius && Math.abs(c.at[1] - cy) <= radius && Math.abs(c.at[2] - cz) <= radius);
  const d = (p) => Math.hypot(p[0] - cx, p[1] - cy, p[2] - cz);
  cands.sort((x, y) => d(x.at) - d(y.at));
  for (const c of cands) {
    const r = b.tryAdd(part, color, { on: c.on, stud: c.stud, receptor: c.receptor, up: c.up, rot: c.rot, ...rest });
    if (r.ok) return r.part;
  }
  FAILS.push(`[${tag}] ${part}/${color} @${JSON.stringify(target)} ±${radius}：${cands.length} 个候选全部失败`);
  return null;
}

/** 扣合放置：由 snapPart 自动算坐标（禁止再传 at） */
function S(part, color, parentId, stud, opts = {}) {
  const { tag = part, ...rest } = opts;
  const r = b.tryAdd(part, color, { on: parentId, stud, ...rest });
  if (!r.ok) { FAILS.push(`[${tag}] ${part}/${color} on ${parentId}#${stud}：${r.message}`); return null; }
  return r.part;
}

// ================================================================ 零件清单（91 件，按说明书步骤顺序）
  P('28324', 15, [0, 0, 0], { step: 1, id: 'p001', tag: 'p001 28324', note: '28324 白色 4×12 汽车底盘（p001 = 根零件）。z2..4 为 2 格宽主台面（顶面 y=2.5、凸点 y=3）；x4..8 段左右侧翼下沉 1 片（凸点 y=1.5），中央凹槽底凸点 y=0.5；四角 4×2 区域无实体，即车轮井。' });
  P('18892', 0, [1, -3, 1], { step: 8, rot: 90, id: 'p002', tag: 'p002 18892', note: '18892 黑色轮轴轴承砖：从底盘下方跨扣（rot 90 → 长向沿 z），两端轮销伸出车侧。' });
  P('18892', 0, [9, -3, 1], { step: 8, rot: 90, id: 'p003', tag: 'p003 18892', note: '18892 黑色轮轴轴承砖：从底盘下方跨扣（rot 90 → 长向沿 z），两端轮销伸出车侧。' });
  P('32059', 1, [4, 3, 0], { step: 22, rot: 90, id: 'p004', tag: 'p004 32059', note: '32059 蓝色 4×6 26° 板（rot 90 → x4..8 / z0..6，顶面 y=4）：座舱与中段地板，把底盘 x4..8 段侧翼下沉 1 片的台阶一次抹平；底面吃 x4..8 的 z1.5 / z4.5 两排 y=3 凸点。' });
  P('3021', 4, [1, 3, 0], { step: 3, rot: 90, id: 'p005', tag: 'p005 3021', note: '3021 红色 2×3 板（顶面 y=4）：前段轮拱安装板，把甲板外扩到车轮井上方，底面吃底盘 y=3 凸点。' });
  P('3021', 4, [1, 3, 3], { step: 3, rot: 270, id: 'p006', tag: 'p006 3021', note: '3021 红色 2×3 板（顶面 y=4）：前段轮拱安装板，把甲板外扩到车轮井上方，底面吃底盘 y=3 凸点。' });
  P('3666', 1, [9, 3, 0], { step: 2, rot: 90, id: 'p007', tag: 'p007 3666', note: '3666 蓝色 1×6 板（rot 90 → z0..6，顶面 y=4）：后段轮拱安装板。' });
  P('3666', 1, [10, 3, 0], { step: 2, rot: 90, id: 'p008', tag: 'p008 3666', note: '3666 蓝色 1×6 板（rot 90 → z0..6，顶面 y=4）：后段轮拱安装板。' });
  P('3023b', 272, [0, 3, 2], { step: 3, rot: 90, id: 'p009', tag: 'p009 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('50745', 15, [0, 2, -1], { step: 14, rot: 180, id: 'p010', tag: 'p010 50745', note: '50745 白色轮拱：at[1]=2 → 底孔在 ly=2 片、平面 y=4，两颗底孔同时咬在安装板顶面凸点上；拱脚 y[2,6) 从 y=2 起（低于胎顶 2.875），横向跨在轮胎两侧 —— 拱洞真正罩住轮胎上缘。' });
  P('50745', 15, [0, 2, 5], { step: 14, id: 'p011', tag: 'p011 50745', note: '50745 白色轮拱：at[1]=2 → 底孔在 ly=2 片、平面 y=4，两颗底孔同时咬在安装板顶面凸点上；拱脚 y[2,6) 从 y=2 起（低于胎顶 2.875），横向跨在轮胎两侧 —— 拱洞真正罩住轮胎上缘。' });
  P('50745', 15, [8, 2, -1], { step: 14, rot: 180, id: 'p012', tag: 'p012 50745', note: '50745 白色轮拱：at[1]=2 → 底孔在 ly=2 片、平面 y=4，两颗底孔同时咬在安装板顶面凸点上；拱脚 y[2,6) 从 y=2 起（低于胎顶 2.875），横向跨在轮胎两侧 —— 拱洞真正罩住轮胎上缘。' });
  P('50745', 15, [8, 2, 5], { step: 14, id: 'p013', tag: 'p013 50745', note: '50745 白色轮拱：at[1]=2 → 底孔在 ly=2 片、平面 y=4，两颗底孔同时咬在安装板顶面凸点上；拱脚 y[2,6) 从 y=2 起（低于胎顶 2.875），横向跨在轮胎两侧 —— 拱洞真正罩住轮胎上缘。' });
  S('11208', 71, 'p002', 8, { receptor: 0, up: '+y', step: 45, id: 'p014', tag: 'p014 11208', note: '11208 浅灰轮辋：扣在 18892 的轮销上，显式 up:"+y" 让轮轴保持水平（世界 z 轴）。' });
  S('11209', 0, 'p014', 0, { receptor: 0, up: '+y', step: 45, id: 'p015', tag: 'p015 11209', note: '11209 黑色轮胎：扣在轮辋凸缘上，胎孔与轮辋同轴。' });
  S('11208', 71, 'p002', 9, { receptor: 0, up: '+y', step: 45, id: 'p016', tag: 'p016 11208', note: '11208 浅灰轮辋：扣在 18892 的轮销上，显式 up:"+y" 让轮轴保持水平（世界 z 轴）。' });
  S('11209', 0, 'p016', 0, { receptor: 0, up: '+y', step: 45, id: 'p017', tag: 'p017 11209', note: '11209 黑色轮胎：扣在轮辋凸缘上，胎孔与轮辋同轴。' });
  S('11208', 71, 'p003', 8, { receptor: 0, up: '+y', step: 45, id: 'p018', tag: 'p018 11208', note: '11208 浅灰轮辋：扣在 18892 的轮销上，显式 up:"+y" 让轮轴保持水平（世界 z 轴）。' });
  S('11209', 0, 'p018', 0, { receptor: 0, up: '+y', step: 45, id: 'p019', tag: 'p019 11209', note: '11209 黑色轮胎：扣在轮辋凸缘上，胎孔与轮辋同轴。' });
  S('11208', 71, 'p003', 9, { receptor: 0, up: '+y', step: 45, id: 'p020', tag: 'p020 11208', note: '11208 浅灰轮辋：扣在 18892 的轮销上，显式 up:"+y" 让轮轴保持水平（世界 z 轴）。' });
  S('11209', 0, 'p020', 0, { receptor: 0, up: '+y', step: 45, id: 'p021', tag: 'p021 11209', note: '11209 黑色轮胎：扣在轮辋凸缘上，胎孔与轮辋同轴。' });
  P('3010', 1, [4, 4, 0], { step: 11, id: 'p022', tag: 'p022 3010', note: '3010 蓝色 1×4 砖（POLICE 贴纸位）：坐在座舱地板凸点行上。' });
  P('3010', 1, [4, 4, 5], { step: 11, id: 'p023', tag: 'p023 3010', note: '3010 蓝色 1×4 砖（POLICE 贴纸位）：坐在座舱地板凸点行上。' });
  P('30414', 71, [4, 4, 2], { step: 6, id: 'p024', tag: 'p024 30414', note: '30414 浅灰 1×4 侧凸点砖：仪表台横梁，顶凸点朝上、侧凸点朝 +z。' });
  P('73081', 14, [4, 4, 1], { step: 5, id: 'p025', tag: 'p025 73081', note: '73081 黄色方向盘台（2×1×6）：司机位，底面两孔吃座舱地板凸点。' });
  P('52107', 4, [8, 4, 3], { step: 4, id: 'p026', tag: 'p026 52107', note: '52107 红色 1×2 四凸点砖：中控台，四向都有凸点。' });
  P('2432', 14, [6, 4, 3], { step: 5, rot: 90, id: 'p027', tag: 'p027 2432', note: '2432 黄色 1×2×4 夹板：副驾侧立柱。' });
  N('34103', 0, [4, 1.5, 3], { step: 23, rot: 90, id: 'p028', tag: 'p028 34103', note: '34103 黑色 1×3 跳板：座舱侧踏板，只有中间 2 颗凸点。', radius: 3 });
  N('34103', 0, [5, 1.5, 3], { step: 23, rot: 90, id: 'p029', tag: 'p029 34103', note: '34103 黑色 1×3 跳板：座舱侧踏板，只有中间 2 颗凸点。', radius: 3 });
  P('3710', 272, [0, 7, 0], { step: 32, id: 'p030', tag: 'p030 3710', note: '3710 深蓝 1×4 板：引擎舱底板 / 侧翼压条。' });
  P('3710', 272, [0, 7, 2], { step: 32, id: 'p031', tag: 'p031 3710', note: '3710 深蓝 1×4 板：引擎舱底板 / 侧翼压条。' });
  P('3002', 19, [8, 4, 1], { step: 6, id: 'p032', tag: 'p032 3002', note: '3002 米色 2×3 砖：发动机。' });
  P('15207', 72, [4, 7, 0], { step: 10, id: 'p033', tag: 'p033 15207', note: '15207 深灰 1×4×1 墙板：门窗框，坐在门顶凸点。' });
  P('15207', 72, [4, 7, 5], { step: 10, id: 'p034', tag: 'p034 15207', note: '15207 深灰 1×4×1 墙板：门窗框，坐在门顶凸点。' });
  P('22889', 1, [0, 8, 4], { step: 7, rot: 90, id: 'p035', tag: 'p035 22889', note: '22889 蓝色 2×6 倒斜面：车身侧围，倒槽朝内容纳 POLICE 砖。' });
  P('22889', 1, [-1, 9, 5], { step: 7, rot: 270, id: 'p036', tag: 'p036 22889', note: '22889 蓝色 2×6 倒斜面：车身侧围，倒槽朝内容纳 POLICE 砖。' });
  P('3710', 272, [1, 8, 0], { step: 32, rot: 90, id: 'p037', tag: 'p037 3710', note: '3710 深蓝 1×4 板：引擎舱底板 / 侧翼压条。' });
  P('87609', 15, [8, 7, 0], { step: 16, rot: 90, id: 'p038', tag: 'p038 87609', note: '87609 白色 2×6×⅔ 带 4 横凸点板：尾板 / 车顶后缘，横凸点朝车外。' });
  P('60477', 15, [0, 9, 2], { step: 26, rot: 90, id: 'p039', tag: 'p039 60477', note: '60477 白色 1×4×1 斜面：引擎盖。' });
  P('60477', 15, [0, 9, 3], { step: 26, rot: 90, id: 'p040', tag: 'p040 60477', note: '60477 白色 1×4×1 斜面：引擎盖。' });
  P('2412a', 0, [10, 7, 2], { step: 15, id: 'p041', tag: 'p041 2412a', note: '2412a 黑色 1×2 格栅：车头。' });
  P('3023b', 15, [2, 8, 2], { step: 3, rot: 90, id: 'p042', tag: 'p042 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('3023b', 15, [2, 7, 4], { step: 3, rot: 90, id: 'p043', tag: 'p043 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('43722a', 15, [9, 9, 2], { step: 24, rot: 90, id: 'p044', tag: 'p044 43722a', note: '43722a 白色 2×3 直角板（右手性）：后窗框。' });
  P('43723a', 15, [9, 9, 4], { step: 24, rot: 90, id: 'p045', tag: 'p045 43723a', note: '43723a 白色 2×3 直角板（左手性）：后窗框。' });
  P('3023b', 15, [8, 8, 1], { step: 3, rot: 90, id: 'p046', tag: 'p046 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('3023b', 15, [8, 8, 4], { step: 3, rot: 90, id: 'p047', tag: 'p047 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('54200', 36, [9, 8, 0], { step: 18, id: 'p048', tag: 'p048 54200', note: '54200 1×1×⅔ 小斜面：尾灯 / 车头过渡。' });
  P('54200', 36, [10, 7, 5], { step: 18, id: 'p049', tag: 'p049 54200', note: '54200 1×1×⅔ 小斜面：尾灯 / 车头过渡。' });
  P('85984', 15, [9, 9, 1], { step: 19, id: 'p050', tag: 'p050 85984', note: '85984 1×2×⅔ 斜面：车尾肩部 / 车顶前沿。' });
  P('85984', 15, [9, 10, 4], { step: 19, rot: 90, id: 'p051', tag: 'p051 85984', note: '85984 1×2×⅔ 斜面：车尾肩部 / 车顶前沿。' });
  P('2431', 15, [10, 10, 2], { step: 20, id: 'p052', tag: 'p052 2431', note: '2431 瓷砖：尾灯上沿 / 警灯条。' });
  P('35480', 71, [8, 9, 3], { step: 19, rot: 90, id: 'p053', tag: 'p053 35480', note: '35480 浅灰 1×2 圆角板：车尾中央。' });
  P('4162', 15, [3, 10, 0], { step: 28, rot: 90, id: 'p054', tag: 'p054 4162', note: '4162 白色 1×8 瓷砖：侧裙。' });
  P('4162', 15, [2, 10, 5], { step: 28, rot: 90, id: 'p055', tag: 'p055 4162', note: '4162 白色 1×8 瓷砖：侧裙。' });
  P('47456', 0, [7, 10, 2], { step: 25, rot: 90, id: 'p056', tag: 'p056 47456', note: '47456 黑色 2×3½ 弧板：后窗下沿。' });
  P('3069b', 43, [8, 9, 1], { step: 25, rot: 90, id: 'p057', tag: 'p057 3069b', note: '3069b 透明浅蓝 1×2 瓷砖：后窗玻璃。' });
  P('93606', 15, [10, 10, 3], { step: 16, id: 'p058', tag: 'p058 93606', note: '93606' });
  P('98138', 33, [10, 7, 1], { step: 35, id: 'p059', tag: 'p059 98138', note: '98138 透明蓝 1×1 圆瓷砖：车灯 / 警灯。' });
  P('98138', 33, [10, 7, 0], { step: 35, id: 'p060', tag: 'p060 98138', note: '98138 透明蓝 1×1 圆瓷砖：车灯 / 警灯。' });
  P('54200', 15, [0, 8, 0], { step: 18, id: 'p061', tag: 'p061 54200', note: '54200 1×1×⅔ 小斜面：尾灯 / 车头过渡。' });
  P('54200', 47, [1, 9, 1], { step: 18, id: 'p062', tag: 'p062 54200', note: '54200 1×1×⅔ 小斜面：尾灯 / 车头过渡。' });
  P('54200', 47, [2, 8, 0], { step: 18, id: 'p063', tag: 'p063 54200', note: '54200 1×1×⅔ 小斜面：尾灯 / 车头过渡。' });
  P('54200', 15, [2, 9, 4], { step: 18, id: 'p064', tag: 'p064 54200', note: '54200 1×1×⅔ 小斜面：尾灯 / 车头过渡。' });
  P('3023b', 272, [2, 9, 1], { step: 3, id: 'p065', tag: 'p065 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('3023b', 15, [3, 8, 2], { step: 3, id: 'p066', tag: 'p066 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('57783', 43, [3, 11, 1], { step: 29, rot: 90, id: 'p067', tag: 'p067 57783', note: '57783 透明浅蓝 4×3×1⅓ 挡风玻璃（rot 90 → 横跨车宽）：架在左右窗框之间。' });
  P('3023b', 15, [1, 7, 4], { step: 3, rot: 90, id: 'p068', tag: 'p068 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('3023b', 272, [4, 9, 2], { step: 3, id: 'p069', tag: 'p069 3023b', note: '3023b 1×2 板：地板与车身过渡板。' });
  P('3020', 71, [0, 11, 4], { step: 34, rot: 90, id: 'p070', tag: 'p070 3020', note: '3020 浅灰 2×4 板：车顶承托板。' });
  P('85984', 72, [3, 8, 0], { step: 19, id: 'p071', tag: 'p071 85984', note: '85984 1×2×⅔ 斜面：车尾肩部 / 车顶前沿。' });
  P('93273', 15, [4, 7, 2], { step: 36, rot: 270, id: 'p072', tag: 'p072 93273', note: '93273 白色 1×4×⅔ 弧形板：车顶过渡。' });
  P('98281', 15, [-1, 12, 0], { step: 39, id: 'p073', tag: 'p073 98281', note: '98281 白色 4×6×⅔ 车顶：盖在座舱上方，四角 26° 收角。' });
  P('2420', 1, [4, 10, 2], { step: 40, rot: 180, id: 'p074', tag: 'p074 2420', note: '2420 蓝色 2×2 角板：车顶后角收口。' });
  P('2420', 1, [3, 11, 2], { step: 40, rot: 270, id: 'p075', tag: 'p075 2420', note: '2420 蓝色 2×2 角板：车顶后角收口。' });
  P('27263', 15, [6, 12, 2], { step: 41, id: 'p076', tag: 'p076 27263', note: '27263 白色 2×2 切角瓷砖。' });
  P('27263', 15, [5, 11, 5], { step: 41, id: 'p077', tag: 'p077 27263', note: '27263 白色 2×2 切角瓷砖。' });
  P('29119', 15, [4, 12, 5], { step: 42, id: 'p078', tag: 'p078 29119', note: '29119 白色 1×2 45° 弧形板（右手性）。' });
  P('29119', 15, [1, 12, 6], { step: 42, rot: 180, id: 'p079', tag: 'p079 29119', note: '29119 白色 1×2 45° 弧形板（右手性）。' });
  P('29120', 15, [3, 12, 2], { step: 42, id: 'p080', tag: 'p080 29120', note: '29120 白色 1×2 45° 弧形板（左手性）。' });
  P('29120', 15, [3, 15, 3], { step: 42, rot: 180, id: 'p081', tag: 'p081 29120', note: '29120 白色 1×2 45° 弧形板（左手性）。' });
  P('87609', 15, [1, 14, 0], { step: 16, rot: 90, id: 'p082', tag: 'p082 87609', note: '87609 白色 2×6×⅔ 带 4 横凸点板：尾板 / 车顶后缘，横凸点朝车外。' });
  P('2431', 33, [1, 12, 1], { step: 20, rot: 90, id: 'p083', tag: 'p083 2431', note: '2431 瓷砖：尾灯上沿 / 警灯条。' });
  P('73200', 272, [14, 0, 1], { step: 46, accessory: true, id: 'p084', tag: 'p084 73200', note: '73200 人仔下肢（深蓝）：独立配件，立于地面。' });
  S('76382', 212, 'p084', 0, { receptor: 0, up: '+y', step: 46, accessory: true, id: 'p085', tag: 'p085 76382', note: '76382 人仔上身（浅皇家蓝警服）：扣在人仔下肢颈柱。' });
  S('3626b', 14, 'p085', 0, { receptor: 0, up: '+y', step: 46, accessory: true, id: 'p086', tag: 'p086 3626b', note: '3626b 人仔头（黄）：扣在上身颈柱。' });
  S('11303', 272, 'p086', 0, { receptor: 0, up: '+y', step: 46, accessory: true, id: 'p087', tag: 'p087 11303', note: '11303 警帽（深蓝）：扣在头顶。' });
  P('4740', 72, [14, 0, 5], { step: 46, accessory: true, id: 'p088', tag: 'p088 4740', note: '4740 深灰 2×2 碗：路锥底座，独立配件。' });
  S('59900', 25, 'p088', 0, { receptor: 0, up: '+y', step: 46, accessory: true, id: 'p089', tag: 'p089 59900', note: '59900 橙色路锥：扣在底座凸点。' });
  P('4740', 72, [18, 0, 5], { step: 46, accessory: true, id: 'p090', tag: 'p090 4740', note: '4740 深灰 2×2 碗：路锥底座，独立配件。' });
  S('59900', 25, 'p090', 0, { receptor: 0, up: '+y', step: 46, accessory: true, id: 'p091', tag: 'p091 59900', note: '59900 橙色路锥：扣在底座凸点。' });

// ================================================================ 收尾
if (FAILS.length) {
  console.error(`\n✗ ${FAILS.length} 件放置失败：`);
  for (const f of FAILS) console.error('  - ' + f);
}
b.autoStep({ force: true });
b.assert();
b.save('examples/60239.brick.json');

// ---- BOM 自检（与 examples/60239.bom.json 逐 (件号, 颜色) 对账）
const bomRef = {};
for (const e of readJSON('examples/60239.bom.json').parts) bomRef[`${e.ldraw}/${e.color}`] = (bomRef[`${e.ldraw}/${e.color}`] || 0) + e.qty;
const model = b.model();
const bomMine = {};
for (const p of model.parts) bomMine[`${p.part}/${p.color}`] = (bomMine[`${p.part}/${p.color}`] || 0) + 1;
const bomDiff = [];
for (const k of new Set([...Object.keys(bomRef), ...Object.keys(bomMine)])) {
  const a = bomMine[k] || 0, r = bomRef[k] || 0;
  if (a !== r) bomDiff.push(`${k}: 模型 ${a} / BOM ${r}`);
}
const steps = [...new Set(model.parts.map((p) => p.step))].sort((x, y) => x - y);
const acc = model.parts.filter((p) => p.accessory === true).length;
console.log(`\n已写出 examples/60239.brick.json：${model.parts.length} 件 / ${Object.keys(bomMine).length} 种（件号+颜色） / ${steps.length} 个步骤 / 配件 ${acc} 件`);
if (bomDiff.length) {
  console.error(`✗ BOM 与官方清单不符（${bomDiff.length} 处）：`);
  for (const d of bomDiff) console.error('  - ' + d);
} else {
  console.log('✓ BOM 与 examples/60239.bom.json 逐 (件号, 颜色) 完全一致（91 件 / 52 种）');
}
