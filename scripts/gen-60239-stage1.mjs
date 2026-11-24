// 60239 警车（LEGO City Police Car）—— P13 第一阶段：底盘 + 四轮 + 四轮拱，共 15 件
//
// 本阶段范围（严格 15 件，车身/人仔/路锥/保险杠/车顶留到第二阶段）：
//   · 28324 × 1  白色 4×12 汽车底盘（p001，模型原点 at=[0,0,0]）
//   · 18892 × 2  黑色轮轴轴承砖，从底盘**下方**倒扣（under: true），轮销朝车身两侧 ±z
//   · 50745 × 4  白色轮拱，拱洞朝下罩住四个车轮
//   · 11208 × 4  浅灰轮辋
//   · 11209 × 4  黑窄胎
//   合计 1 + 2 + 4 + 4 + 4 = 15 件。
//
// 【几何事实（逐条实测，勿凭想象改动）】
// ① 28324 是十字形底盘：x 0..12（车长）、z 0..6（车宽），四个角落 x0..4/z0..2 等
//    四个 4×2 缺口是空的，车轮就藏在这四个缺口里（与实车一致）。
//    顶面凸点高度分三档（片）：ly=3 在 z2..4 的主台面与 x4..7 的中脊，
//    ly=1.5 在 x4..7 的 z0/z5 与 z1/z4 肩部，ly=0.5 在 x4..7 的 z2/z3 深槽底。
// ② 18892 的轮销是 stud #8 / #9（kind: 'pin'），位于砖体 ±x 两端**外侧**：
//    rot:0  → 局部 ( -0.7, 2.5, 1 ) 与 ( 4.7, 2.5, 1 )，两销都在 +x 轴向；
//    rot:90 → 两销落到世界 ±z 两侧，正是「一块轴承砖横跨车宽、两端各挂一只轮」的实车结构。
//    说明书 page-10（Step 8）画的正是 2 块 18892 从底盘下方跨扣、轮销朝车身两侧。
// ③ 11208 轮辋只有 1 个受体 #0（kind: 'axle'，轴向局部 z）。
//    **必须显式写 up: '+y'**：否则 snapPart 会把轮销方向（±z）当作 up，轮辋立起来装不上；
//    rot 只能取 0 / 180（轮轴沿世界 ±z）；rot 90 / 270 会让轮轴沿 ±x，与销轴不同向，
//    snap 直接报「方向不匹配」。
// ④ 11209 轮胎同理：up: '+y'，rot 与轮辋相同，扣在轮辋的 kind:'rim' 凸缘上。
// ⑤ 50745 的 4 个底孔在顶板**下表面** ly=4 片（catalog/parts.json 已修好 antistudCells），
//    所以 at[1] = -1 时底孔正好落在底盘主台面凸点（ly=3）上，轮拱不会被倒挂到车底。
//    轮拱的裙边盒跨 3.5 格，直接铺在底盘顶面连续区域必穿模 —— 只能骑在四个角的缺口边缘。
//
// 【轮拱落位：本阶段只能落在底盘甲板上，status = 'uncertain'】
//   轮拱真实形态（catalog/ldraw/parts/50745.dat 实测栅格化）：
//     · 顶板 4 格长（x）× 2 格宽（z）× 1 片厚，凸点在上表面；
//     · 拱带只贴顶板的**一条 z 边**（宽 0.5 格），在 x-y 平面内向下弯成半圆，两端各一只"脚"
//       （脚宽 0.5 格、高 2 片，落在 y=1..3），拱洞朝下 —— 所以一片轮拱只朝它拱带所在的那一侧开口。
//   车轮轴沿世界 z，轮拱取 rot 0（拱带在局部 z0..0.5 → 世界 z1..1.5）/ rot 180（拱带在局部 z1.5..2
//   → 世界 z4.5..5）；前轴 x 中心 2 → at[0]=0，后轴 x 中心 10 → at[0]=8，关于 x=6 平移对称。
//   at[1] = -1：底孔在顶板下表面 ly=4 片，底孔平面正好落在底盘 ly=3 的台面凸点上，
//   每件实扣 2 颗（z = at[2]+0.5 那一排；另一排在底盘缺口上方，是空的）。
//
//   **为什么拱洞没有真正骑在车轮正上方**（本阶段唯一的结构性妥协，逐条实测）：
//     车轮落在底盘四角的 4×2 缺口（x0..4/z0..2 等）里，缺口区域**完全没有实体**——
//     既没有凸点也没有可搭接的面；而轮拱的底孔只能吃 +y 方向凸点。枚举全部
//     「四轮同时在场 × 真扣合 × 零穿模」的 (x, z, rot, y) 组合共 54 个合法位：
//       · 拱带想进轮胎 z 区间（-z 侧胎面 z-0.2..0.8 / +z 侧 z5.2..6.2）就必须把顶板挪到
//         z0..2 / z4..6，而底盘在这两处边缘只有 x4..7 的肩部（z=1.5 面）可扣，且顶板一压上去
//         就和 x0.5..3.5 / z-0.2..0.8 的轮胎盒穿模；
//       · 底盘中部 z2..4 的纵向脊只有 2 格宽，-z / +z 两片轮拱同时上脊必然互相穿模。
//     说明书 page-15 里轮拱是扣在**车身白色侧板**上的，那些侧板属于第二阶段（蓝色车身 + 白色侧板），
//     本阶段 15 件清单里没有它们。因此本阶段取「x 与车轮严格对齐、z 紧贴车轮内侧、拱带朝向自己那只轮」
//     的最近似合法落位（z1..3 与 z3..5 是唯一不互撞的一对），四件一律标 status: 'uncertain'，
//     留待第二阶段补上侧板后外移、真正骑到车轮上方。
//
// 执行：node scripts/gen-60239-stage1.mjs
// 产物：examples/60239.stage1.brick.json

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- 定位仓库根
// 按 import.meta.url 逐级上查 catalog/parts.json，脚本放在仓库内任意子目录都能跑；
// 复制到仓库外时给出中文提示，而不是 ERR_MODULE_NOT_FOUND。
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

// 28324 / 18892 只存在于 LDraw 扩展目录，50745 / 11208 / 11209 在精选目录里有手工修好的
// antistudCells / wheel 字段，mergeCatalogParts 以后者覆盖前者。
const catalog = {
  parts: mergeCatalogParts(ldraw.parts, curated.parts),
  colors: curated.colors,
};

const b = createBuilder({
  catalog,
  meta: {
    name: '60239 警车 · 第一阶段（底盘 + 四轮 + 四轮拱）',
    createdAt: '2026-11-06',
    front: '+z',
    buildScript: 'scripts/gen-60239-stage1.mjs',
    photoSet: null,
    description:
      '28324 十字形 4×12 底盘 + 2 块 18892 轮轴轴承（从底盘下方倒扣，轮销朝 ±z 两侧）+ 4 组 11208 轮辋 / 11209 窄胎 + 4 个 50745 轮拱（拱洞朝下罩住车轮）。' +
      '共 15 件。车轮落在底盘四角的 4×2 缺口里，轮拱骑在缺口边缘、底孔咬住底盘 ly=3 凸点。',
    stage: 1,
    stageParts: { '28324': 1, '18892': 2, '50745': 4, '11208': 4, '11209': 4 },
  },
});

// ---------------------------------------------------------------- Step 1 底盘
// 原点件：无 on，必须显式给整数格 at。
const base = b.add('28324', 15, {
  at: [0, 0, 0],
  step: 1,
  note: '白色 4×12 汽车底盘；十字形，四角 4×2 缺口留作车轮位。p001 为模型基准件。',
});

// ---------------------------------------------------------------- Step 2 轮轴轴承（倒扣）
// 18892 宽 2 格（局部 z）、长 4 格（局部 x）。rot:90 后横跨车宽 z1..5，两端轮销落在
// z≈0.3 与 z≈5.7（车身两侧之外），即「一块砖挂两只轮」。
// at[1] = -3：轴承砖体厚 3 片，顶面正好贴在底盘底面 y=0。
const BEARINGS = [
  { id: 'p002', at: [1, -3, 1], label: '前轴', note: '前轴轴承砖：从底盘下方倒扣（under），两端轮销朝 -z / +z 两侧，前轮组 x 中心 = 2 格' },
  { id: 'p003', at: [9, -3, 1], label: '后轴', note: '后轴轴承砖：同上，后轮组 x 中心 = 10 格（与前轴同构，沿 x 平移 8 格）' },
];

const bearings = BEARINGS.map(({ id, at, label, note }) => {
  const r = b.tryAdd('18892', 0, { at, rot: 90, step: 2, id, note });
  if (!r.ok) throw new Error(`${label} 18892 放置失败：${r.message}`);
  return r.part;
});

// ---------------------------------------------------------------- Step 3/4 四只车轮
// 每个轴承砖的两根轮销（#8 / #9）各挂一组「轮辋 + 轮胎」。
// 轮辋 / 轮胎都必须显式 up:'+y'（详见文件头第 ③ 条），rot 与轮轴一致取 0。
const WHEELS = [
  { id: 'p004', part: '11208', bearing: 0, stud: 8, side: '左前' },
  { id: 'p005', part: '11208', bearing: 0, stud: 9, side: '右前' },
  { id: 'p006', part: '11208', bearing: 1, stud: 8, side: '左后' },
  { id: 'p007', part: '11208', bearing: 1, stud: 9, side: '右后' },
];

const rims = [];
for (const w of WHEELS) {
  const parent = bearings[w.bearing];
  const r = b.tryAdd(w.part, 71, {
    on: parent.id,
    stud: w.stud,
    receptor: 0,
    up: '+y',
    rot: 0,
    step: 3,
    id: w.id,
    note: `${w.side}轮辋 11208：扣在 ${parent.id} 的轮销 #${w.stud}；显式 up:'+y' 让轮轴保持水平（沿世界 z）`,
  });
  if (!r.ok) throw new Error(`${w.side}轮辋 ${w.part} 挂装失败：${r.message}`);
  rims.push(r.part);
}

const TYRES = [
  { id: 'p008', rim: 0, side: '左前' },
  { id: 'p009', rim: 1, side: '右前' },
  { id: 'p010', rim: 2, side: '左后' },
  { id: 'p011', rim: 3, side: '右后' },
];

for (const t of TYRES) {
  const rim = rims[t.rim];
  const r = b.tryAdd('11209', 0, {
    on: rim.id,
    stud: 0,
    receptor: 0,
    up: '+y',
    rot: 0,
    step: 4,
    id: t.id,
    note: `${t.side}轮胎 11209：扣在 ${rim.id} 的轮辋凸缘上，胎孔与轮辋同轴（世界 z 轴）`,
  });
  if (!r.ok) throw new Error(`${t.side}轮胎 ${t.part} 挂装失败：${r.message}`);
}

// ---------------------------------------------------------------- Step 5 四个轮拱
// 落位依据见文件头【轮拱落位】：
//   -z 侧（rot 0）：at[2] = 1；+z 侧（rot 180）：at[2] = 3（关于 z=3 与 -z 侧镜像）
//   前轴 at[0] = 0（轮拱中心 x=2，对齐前轮）；后轴 at[0] = 8（中心 x=10，对齐后轮）
//   at[1] = -1：底孔在 ly=4，落到底盘 ly=3 的台面凸点上。
const GUARDS = [
  { id: 'p012', at: [0, -1, 1], rot: 0, label: '左前', wheelZ: 0.3 },
  { id: 'p013', at: [8, -1, 1], rot: 0, label: '右前', wheelZ: 0.3 },
  { id: 'p014', at: [0, -1, 3], rot: 180, label: '左后', wheelZ: 5.7 },
  { id: 'p015', at: [8, -1, 3], rot: 180, label: '右后', wheelZ: 5.7 },
];

for (const g of GUARDS) {
  // 拱带实际所在 z 区间（rot 0 → 局部 z 0..0.5；rot 180 → 局部 z 1.5..2）
  const bandZ = g.rot === 0 ? [g.at[2], g.at[2] + 0.5] : [g.at[2] + 1.5, g.at[2] + 2];
  const r = b.tryAdd('50745', 15, {
    at: g.at,
    rot: g.rot,
    step: 5,
    id: g.id,
    status: 'uncertain',
    note:
      `${g.label}轮拱 50745：at=${JSON.stringify(g.at)}、rot=${g.rot}。` +
      `顶板 x ${g.at[0]}..${g.at[0] + 4}（与车轮中心 x=${g.at[0] + 2} 对齐）、z ${g.at[2]}..${g.at[2] + 2}；` +
      `底孔平面 y=3 咬住底盘 ly=3 台面凸点（z=${g.at[2] + 0.5} 那一排实扣 2 颗）；` +
      `拱带落在 z=${bandZ[0]}..${bandZ[1]}，朝向自己那只车轮（轮胎 z 中心 ${g.wheelZ}，胎面 z 区间见 p008~p011）。` +
      `status=uncertain：**拱洞没有真正骑在车轮正上方**。底盘四角 x0..4/z0..2 等 4×2 缺口内完全没有实体` +
      `（无凸点、无搭接面），第一阶段又缺车身白色侧板；枚举 54 个「与四轮共存、真扣合、零穿模」的合法位，` +
      `没有任何一个能让拱带进入轮胎的 z 区间（向外挪到 z0..0.5 必与胎面 z-0.2..0.8 穿模），` +
      `且底盘 z2..4 的纵向脊只有 2 格宽，-z / +z 两片轮拱同时上脊必然互撞 —— 故取 z1..3 与 z3..5 这对` +
      `唯一不互撞的落位，拱带贴在车轮内侧。第二阶段补白色侧板后再外移骑到车轮上方。`,
  });
  if (!r.ok) throw new Error(`${g.label}轮拱 50745 放置失败：${r.message}`);
}

// ---------------------------------------------------------------- 收尾
b.assert();
b.save('examples/60239.stage1.brick.json');

const model = b.model();
const counts = {};
for (const p of model.parts) counts[p.part] = (counts[p.part] || 0) + 1;
console.log(`已写出 examples/60239.stage1.brick.json：${model.parts.length} 件`);
console.log('件数统计：', JSON.stringify(counts));
for (const p of model.parts) {
  console.log(
    `  ${p.id}  ${p.part}  color=${p.color}  at=${JSON.stringify(p.at)}  rot=${p.rot}` +
    `${p.up ? `  up=${p.up}` : ''}${p.snap ? `  snap=${JSON.stringify(p.snap)}` : ''}  step=${p.step}`
  );
}
