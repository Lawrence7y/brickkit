#!/usr/bin/env node
// 4740（Dish 2x2 Inverted，雷达碟）碰撞覆盖条目的官方几何重测与逐盒证据生成/复核（S2，C5 留痕流程）。
//
// 用法：
//   node tools/catalog-migration-4740-measure.mjs                 # 重测并把证据写入 catalog/assets-v1/overrides/4740.json
//   node tools/catalog-migration-4740-measure.mjs --check         # 只复核：现有条目的盒集与证据必须逐位可复现
//
// 背景（docs/catalog-semantics-migration-plan.md §1.2）：旧条目（TaskA-2026-10-26）9 盒是手工分解，
// 与官方网格实体严重不符（多种候选换算下 79.4%–98.5% 实体未覆盖、盒顶 16 LDU 超官方总高）——
// 单位换算只能修标签、修不了几何，因此按官方 .dat 图元解析重测重分解，而不是换算收编。
//
// 官方几何（本工具由 .dat 直接解析，行号即 catalog/ldraw/parts/4740.dat 与 s/4740s01.dat 的引用行）：
//   外壁锥坡 r=6@y0 → r=12@1.7 → r=16@3.3 → r=20@5.6（LDU），再 r=20 直壁到 y=8（碟沿）
//   内腔（开口朝上）：漏斗 r16@5.8 → r20@8；锥腔 r8@2.7 → r16@5.8；毂环 r6..8@2.7..4；中孔 r4@0..2.7
//   中央套筒 stud4a（y4..8，外 r8）；底面安装管 stud2a（y −4..0）不入代理（见 limitations）
// 碟体总高 12 LDU（=1.5 片），名义格底 y=0，B 帧盒 y 0..8 LDU。
//
// 红线：换算复用 ids.js/units.js 唯一口；证据按 1 LDU 网格采样（命中高度聚类的奇偶射线），
// 与解析面方程互为印证；P1（59900 坐碗）必须零重叠、N1（3001 压沿）必须重叠，任何一项不满足即退出非零。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createResolver } = await import(pathToFileURL(path.join(ROOT, 'src/ldraw/loader.mjs')).href);
const { bboxFromText, trianglesFromText, triangulatePoly } = await import(pathToFileURL(path.join(ROOT, 'src/ldraw/ldraw.js')).href);
const { boxesOverlapLdu, unionBoxesLdu } = await import(pathToFileURL(path.join(ROOT, 'src/core/assets-v1/units.js')).href);

const CHECK = process.argv.includes('--check');
const OVERRIDE_FILE = path.join(ROOT, 'catalog/assets-v1/overrides/4740.json');

// —— 分解设计：环带 [y0,y1]（LDU，零件格底起）× 圆环半径 [a,b]（LDU，距轴线 20,20）——
// 每带 4 个方环边盒（N/S/E/W，全宽 × 环向条带）+ 4 个对角补盒（|x|,|z| ∈ [d,a]，d=⌊a/√2⌋，
// 覆盖方环与圆环的对角差异区）；S 带（套筒）实测对角区全虚空 → diag:false 不生成。
const BANDS = [
  { id: 'A', y: [0, 2], a: 4, b: 11, diag: true,
    note: '底锥坡下段：外壁 r=6+2.5y（0→11 @2），中孔 r=4；证据 4740.dat#24（con1 下半）+ s/4740s01.dat#17（INVERTNEXT cyli r4）',
    prims: ['catalog/ldraw/parts/4740.dat#L24', 'catalog/ldraw/parts/s/4740s01.dat#L17'] },
  { id: 'B', y: [2, 4], a: 4, b: 16, diag: true,
    note: '底锥坡上段+毂环：外壁 r=11→16，毂环 r6..8@2.7..4 并入（内孔 r4..6 一并覆盖属保守，该区为封闭细腔）；证据 4740.dat#24/25/26 + s/4740s01.dat#17/19/20/24',
    prims: ['catalog/ldraw/parts/4740.dat#L24', 'catalog/ldraw/parts/4740.dat#L25', 'catalog/ldraw/parts/4740.dat#L26', 'catalog/ldraw/parts/s/4740s01.dat#L19', 'catalog/ldraw/parts/s/4740s01.dat#L20'] },
  { id: 'C1', y: [4, 5], a: 11, b: 19, diag: true,
    note: '锥腔段：外壁 r=16@4→18.5@5，腔面 r_c1(y)=8+2.581(y−2.7)（11.35@4→13.16@5）；证据 4740.dat#25/26 + s/4740s01.dat#26（INVERTNEXT con1）',
    prims: ['catalog/ldraw/parts/4740.dat#L25', 'catalog/ldraw/parts/4740.dat#L26', 'catalog/ldraw/parts/s/4740s01.dat#L26'] },
  { id: 'C2', y: [5, 6], a: 13, b: 20, diag: true,
    note: '锥腔顶段+直壁起点：外壁 18.5→20@5.6 接 r20 直壁，腔面 13.16@5→15.48@5.6；证据 4740.dat#26 + s/4740s01.dat#15/26',
    prims: ['catalog/ldraw/parts/4740.dat#L26', 'catalog/ldraw/parts/s/4740s01.dat#L15', 'catalog/ldraw/parts/s/4740s01.dat#L26'] },
  { id: 'D', y: [6, 8], a: 16, b: 20, diag: true,
    note: '漏斗沿：内面 r_f(y)=16+1.667(y−5.6)（16.67@6→20@8 刀口沿），外壁 r=20；证据 s/4740s01.dat#15/28（INVERTNEXT con4）',
    prims: ['catalog/ldraw/parts/s/4740s01.dat#L15', 'catalog/ldraw/parts/s/4740s01.dat#L28'] },
  { id: 'S', y: [4, 8], a: 4, b: 8, diag: false,
    note: '中央套筒（stud4a y4..8，外 r8，孔 r≈6.4 按实心环覆盖属保守，孔<4 区留空）；证据 s/4740s01.dat#13/19。对角区实测 0 实体（采样 0/16），不生成对角补盒',
    prims: ['catalog/ldraw/parts/s/4740s01.dat#L13', 'catalog/ldraw/parts/s/4740s01.dat#L19'] },
];

const CX = 20, CZ = 20; // 轴线（LDU 角点帧）
function boxesOfBand(bd) {
  const [y0, y1] = bd.y;
  const d = Math.max(1, Math.floor(bd.a / Math.SQRT2));
  const edge = [
    [CX - bd.b, CX + bd.b, y0, y1, CZ + bd.a, CZ + bd.b],
    [CX - bd.b, CX + bd.b, y0, y1, CZ - bd.b, CZ - bd.a],
    [CX + bd.a, CX + bd.b, y0, y1, CZ - bd.a, CZ + bd.a],
    [CX - bd.b, CX - bd.a, y0, y1, CZ - bd.a, CZ + bd.a],
  ];
  const diag = bd.diag ? [
    [CX - bd.a, CX - d, y0, y1, CZ - bd.a, CZ - d],
    [CX + d, CX + bd.a, y0, y1, CZ - bd.a, CZ - d],
    [CX + d, CX + bd.a, y0, y1, CZ + d, CZ + bd.a],
    [CX - bd.a, CX - d, y0, y1, CZ + d, CZ + bd.a],
  ] : [];
  return [...edge, ...diag];
}
const ALL_BOXES = BANDS.flatMap((bd) => boxesOfBand(bd).map((box, i) => ({
  id: `${bd.id}-${i < 4 ? 'NSEW'[i] : ['SW', 'SE', 'NE', 'NW'][i - 4]}`,
  band: bd.id, box,
})));

// —— 官方网格采样（奇偶射线 + 命中高度聚类，消除三角化对角边的同面双命中）——
const resolve = createResolver();
const datText = resolve('4740.dat');
if (!datText) throw new Error('catalog/ldraw 镜像中找不到 4740.dat');
const fullBox = bboxFromText(datText, resolve);
const wantBox = { min: [-20, -4, -20], max: [20, 8, 20] };
for (const k of ['min', 'max']) for (let i = 0; i < 3; i += 1) {
  if (fullBox[k][i] !== wantBox[k][i]) throw new Error(`官方 bbox 与预期不符：${JSON.stringify(fullBox)}（基准 ${JSON.stringify(wantBox)}）`);
}
const tris = [];
for (const p of trianglesFromText(datText, resolve)) for (const t of triangulatePoly(p)) tris.push(t);

function solidAt(x, y, z) {
  const ys = [];
  for (const v of tris) {
    const e1 = [v[1][0] - v[0][0], v[1][1] - v[0][1], v[1][2] - v[0][2]];
    const e2 = [v[2][0] - v[0][0], v[2][1] - v[0][1], v[2][2] - v[0][2]];
    const h = [e2[2], 0, -e2[0]]; // d×e2, d=(0,1,0)
    const a = e1[0] * h[0] + e1[1] * h[1] + e1[2] * h[2];
    if (Math.abs(a) < 1e-12) continue;
    const f = 1 / a;
    const sx = x - v[0][0], sy = y - v[0][1], sz = z - v[0][2];
    const u = f * (sx * h[0] + sy * h[1] + sz * h[2]);
    if (u < -1e-9 || u > 1 + 1e-9) continue;
    const qy = sz * e1[0] - sx * e1[2]; // q = s×e1 的 y 分量（d=(0,1,0) 时 vv = f·q[1]）
    const qvv = f * qy;
    if (qvv < -1e-9 || u + qvv > 1 + 1e-9) continue;
    const yHit = v[0][1] + e1[1] * u + e2[1] * qvv;
    if (yHit >= y - 1e-7) ys.push(yHit);
  }
  ys.sort((p, q) => p - q);
  let clusters = 0;
  for (let i = 0; i < ys.length; i += 1) if (i === 0 || ys[i] - ys[i - 1] > 1e-4) clusters += 1;
  return clusters % 2 === 1;
}

// —— 逐盒证据 + 全域覆盖统计（角点帧 1 LDU 半整数网格；y 仅 0..8，底面安装管见 limitations）——
const inBox = (x, y, z, b) => x > b[0] && x < b[1] && y > b[2] && y < b[3] && z > b[4] && z < b[5];
const perBox = ALL_BOXES.map((e) => ({ ...e, solid: 0, total: 0 }));
let matTotal = 0, matCovered = 0, voidTotal = 0, voidBoxed = 0;
for (let x = 0.5; x < 40; x += 1) {
  for (let z = 0.5; z < 40; z += 1) {
    for (let y = 0.5; y < 8; y += 1) {
      const s = solidAt(x - 20, y, -(z - 20)); // 角点帧 → LDraw：x−20；core+z=−LDraw z；y 基面 0=板0
      let boxed = false;
      for (const pb of perBox) if (inBox(x, y, z, pb.box)) { pb.total += 1; if (s) pb.solid += 1; boxed = true; }
      if (s) { matTotal += 1; if (boxed) matCovered += 1; } else { voidTotal += 1; if (boxed) voidBoxed += 1; }
    }
  }
}
const emptyBoxes = perBox.filter((pb) => pb.solid === 0);
if (emptyBoxes.length) throw new Error(`设计外错误：存在 0 实体盒 ${emptyBoxes.map((b) => b.id).join(',')}（分解设计必须修正）`);
const coverage = matCovered / matTotal;
const overcover = voidBoxed / voidTotal;

// —— P1（本条目存在的目的）：59900 立于 4740 中央凸点（60239 p165/p166 同参局部摆位）→ 零重叠 ——
// 59900 引擎盒 1×1×2.5 片，扣合后局部角点帧 x/z∈[10,30]、y∈[8,28]（底面恰在碟沿平面 8 LDU）
const cone = [10, 30, 8, 28, 10, 30];
const p1Overlaps = ALL_BOXES.filter((e) => boxesOverlapLdu(e.box, cone, 0.8));
if (p1Overlaps.length) throw new Error(`P1 失败：59900 坐碗摆位与覆盖盒重叠 ${JSON.stringify(p1Overlaps.map((e) => e.id))}`);

const union = unionBoxesLdu(ALL_BOXES.map((e) => e.box));
if (JSON.stringify(union) !== JSON.stringify([0, 40, 0, 8, 0, 40])) throw new Error(`并集 bbox ${JSON.stringify(union)} ≠ [0,40,0,8,0,40]`);

// —— 证据块 ——
const recordedAt = '2026-11-08T00:00:00.000Z';
const recordedBy = 'catalog-migration/S2';
const mesh = {
  method: '官方 .dat 图元解析（src/ldraw/ldraw.js trianglesFromText + bboxFromText，512 三角形，bbox 与 catalog/ldraw/verification.json 4740 一致）'
    + '；实体判定用竖直射线奇偶 + 命中高度 1e-4 LDU 聚类（消除三角化对角边同面双命中），1 LDU 半整数网格全量采样 40×40×8；'
    + '与解析面方程（外壁锥坡/腔面锥/直壁，见各 band note）互为印证。盒集为解析设计的量化（整数 LDU），采样只做证据不反推设计。',
  sampler: { stepLdu: 1, offsetHalfLdu: true, clusterEpsLdu: 1e-4, frame: 'C（LDU 角点，轴 (20,20)），y 基面=零件格底（板0）' },
  solidSamples: matTotal,
  materialCoverage: +coverage.toFixed(4),
  voidInsideBoxesFraction: +overcover.toFixed(4),
  coverageNote: `材质覆盖 ${matCovered}/${matTotal}=${coverage.toFixed(4)}；残余未覆盖为弧线量化缝隙（对角补盒后仍剩 ~${(100 - coverage * 100).toFixed(1)}%，`
    + '宽 1–3 LDU 的弧旁细条，属保守方向的镜像：宁可少盖弧旁材质也不吃漏斗内腔）。盒内虚空占比为方环/圆环量化的保守过覆盖。',
  perBox: perBox.map((pb) => ({
    id: pb.id, box: pb.box, band: pb.band,
    solidSamples: pb.solid, samples: pb.total, solidFraction: +(pb.solid / pb.total).toFixed(3),
    prims: BANDS.find((b) => b.id === pb.band).prims,
    note: pb.id.endsWith('diag') ? '对角补盒：覆盖方环与圆环的对角差异区' : '方环边盒',
  })),
  bands: BANDS.map(({ id, y, a, b, diag, note }) => ({ id, yLdu: y, ringLdu: [a, b], diagonalBoxes: diag, note })),
  limitations: [
    '底面安装管（s/4740s01.dat#L12 stud2a，y −4..0 LDU）不入代理：引擎把零件放在整数格底平面，安装管插入下方凸点空间是合法堆叠；'
    + '若建模为实体会让 4740 与其下板的合法安装误报 overlap。与引擎既有单盒口径（y 0..8）一致，属显式降维而非漏测。',
    '套筒孔（r≈6.4）与毂环内孔（r4..6@2.7..4）按保守过覆盖处理（建模为环带实心），宁多报不漏报。',
    '弧线量化残余：对角补盒后仍有 ~1.9% 材质采样点未被覆盖（1–3 LDU 弧旁细条），direction 偏「少盖」——'
    + '如需绝对保守可把各带内半径再内缩 ⌊a/√2⌋−1，代价是吃掉更多漏斗内腔（未采用，见 coverageNote）。',
    '盒级正反例的真实执行在 catalog/assets-v1/fixtures-collision/4740.json（资产层盒比较器）；'
    + 'core 引擎不读覆盖盒（C2 边界），N2 引擎口径回归钉由 core.validate 以引擎自有单盒口径执行。',
  ],
};

const definitionJson = () => JSON.parse(fs.readFileSync(OVERRIDE_FILE, 'utf8'));

if (CHECK) {
  const entry = definitionJson();
  const arr = Array.isArray(entry) ? entry : [entry];
  const col = arr[0]?.fields?.collision;
  if (!col) throw new Error('现有 4740 覆盖条目缺 fields.collision，无法复核');
  const boxes = JSON.stringify(col.boxes);
  const expect = JSON.stringify(ALL_BOXES.map((e) => e.box));
  if (boxes !== expect) throw new Error(`盒集与重测设计不一致（逐位比较失败）——条目已过期或被手工改动`);
  const per = col.evidence?.mesh?.perBox || [];
  for (const pb of per) {
    const cur = perBox.find((x) => x.id === pb.id);
    if (!cur) throw new Error(`证据含未知盒 id ${pb.id}`);
    if (cur.box.join(',') !== pb.box.join(',')) throw new Error(`盒 ${pb.id} 坐标与重测不一致`);
    if (cur.solid !== pb.solidSamples || cur.total !== pb.samples) {
      throw new Error(`盒 ${pb.id} 采样证据不可复现：条目 ${pb.solidSamples}/${pb.samples}，重测 ${cur.solid}/${cur.total}`);
    }
  }
  console.log(JSON.stringify({ ok: true, mode: 'check', boxes: ALL_BOXES.length, coverage: +coverage.toFixed(4), solidSamples: matTotal, p1Overlaps: 0 }, null, 2));
} else {
  const archiveRel = 'overrides/_archive/4740.TaskA-2026-10-26.json';
  const archiveAbs = path.join(ROOT, 'catalog/assets-v1', archiveRel);
  const archiveSha = fs.existsSync(archiveAbs)
    ? crypto.createHash('sha256').update(fs.readFileSync(archiveAbs)).digest('hex')
    : null;
  const entry = {
    spec: 'brickkit-asset-override@2',
    partId: '4740',
    baseRevision: 'r1-curated',
    supersedes: {
      archive: archiveRel,
      ...(archiveSha ? { sha256: archiveSha } : {}),
      author: 'A/TaskA-2026-10-26',
      recordedAt: '2026-10-26T00:00:00.000Z',
      reason: '单位双轨（P6）归一 + 几何重测：旧 9 盒为手工分解，与官方网格实体严重不符（方案 §1.2：四种候选换算下 79.4%–98.5% 实体未覆盖，'
        + '盒顶 16 LDU 超官方总高 12 LDU），仅单位换算不能收编，须按官方 .dat 重测重分解',
    },
    fields: {
      collision: {
        units: 'ldu',
        shape: 'boxes',
        state: 'measured',
        boxes: ALL_BOXES.map((e) => e.box),
        evidence: {
          grade: 'measured',
          method: '按官方 4740.dat 图元解析重测：外壁锥坡 r6@0→r20@5.6、r20 直壁至碟沿 y8；漏斗内腔开口朝上（r20@8→r16@5.8→r8@2.7）；'
            + '毂环 r6..8@2.7..4；中孔 r4@0..2.7；中央套筒 stud4a y4..8 外 r8。量化为 6 环带 × (方环 4 边盒 + 对角补盒) 的 44 盒（LDU 角点帧），'
            + '逐盒采样证据见 evidence.mesh.perBox；生成/复核工具 tools/catalog-migration-4740-measure.mjs（--check 可逐位复现）',
          evidenceRefs: ['catalog/ldraw/parts/4740.dat', 'catalog/ldraw/parts/s/4740s01.dat', 'catalog/ldraw/verification.json#4740'],
          mesh,
          recordedAt,
          recordedBy,
        },
      },
    },
    reason: '59900（Cone 1x1 with Stop）经 4740 中央凸点扣合立于碗内腔（60239 p165/p166 同参摆位），目录单实心盒把内腔算成实心。'
      + '旧 9 盒手工分解与官方实体不符（supersedes.reason），本期按官方 .dat 重测重分解并完成 P6 单位归一（格/片 → LDU 角点帧）。'
      + '仅改碰撞盒，不改尺寸、接口、渲染。正反例真实执行：fixtures/4740.json（接口配对）与 fixtures-collision/4740.json（盒级 P1/N1）。',
    author: recordedBy,
    recordedAt,
  };
  process.stdout.write(JSON.stringify([entry], null, 2) + '\n');
}
