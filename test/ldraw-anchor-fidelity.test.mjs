// LDraw 锚点保真回归（2026-11-09）：官方 .dat 原点口径 vs 目录 ldrawOrigin。
//
// 背景见 docs/ldraw-anchor-fidelity-fix.md。核心事实：
//   · 大多数官方 .dat 以「凸点顶面」为原点，实体向 +y（LDraw）延伸；
//     目录 ldrawOrigin[1]=h 片把底面平移回 local y=0，正确。
//   · 一小撮新式 cheese / 双弧面斜砖（54200/85984/93273/29119/29120/11477/15068）
//     官方 DAT 直接以「零件底面」为原点建模，精选目录仍按标准砖写 h → 整件被抬高 0.8 格。
//   · src/ldraw/loader.mjs 的 anchorYCorrection 在唯一烘焙入口按官方 DAT 自身几何
//     判定并撤掉这段误加高度；查看器/导出不再二次补偿。
//
// 本测试只把**官方 .dat 文本**（catalog/ldraw-full|ldraw）当权威几何；参数化外形
// （src/viewer/geom.js partGeometry）是品类近似，仅用于「参数图不是权威」的对照，
// 绝不拿它的 bbox 当期望值。真实镜像缺失时整组 skip，不伪造通过。
//
// 覆盖：正例（7 件被修正）、反例（标准砖/带下挂销轴件/未证实中间锚点/非对称质心
// 偏移件不得被改动）、现有基准样件、四向 rot、六向 up，以及「一个零件只补偿一次」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildPart, buildPartFromText, buildModelGeometries, createResolver, LDRAW_ROOTS,
  anchorYCorrection, ANCHOR_EPS,
} from '../src/ldraw/loader.mjs';
import { mergeCatalogParts, partCenter, partConnectors, localToWorld, PLATE } from '../src/core/core.js';
import { baseMatrix } from '../src/viewer/geom.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const curated = readJSON('catalog/parts.json').parts;
const ext = readJSON('catalog/parts-ldraw.json').parts;
const cat = { parts: mergeCatalogParts(ext, curated), colors: readJSON('catalog/colors.json').colors };
const resolve = createResolver(LDRAW_ROOTS);
const mirrorOK = Boolean(resolve('3001.dat'));
const skip = (t) => t.skip('catalog/ldraw-full 与 catalog/ldraw 均无官方 .dat 镜像');
const near = (a, b, tol = 0.06) => Math.abs(a - b) <= tol;

/** 烘焙后的实体面 3D 包围盒；只看 groups（边线含可选辅助线，不参与几何判定）。 */
function bakedBox(def) {
  const b = buildPart({ partId: def.partId, color: 16, def, resolve });
  assert.ok(b, `${def.partId} 应有官方 .dat 几何`);
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const arr of Object.values(b.groups)) {
    for (let i = 0; i < arr.length; i += 3) {
      for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], arr[i + k]); mx[k] = Math.max(mx[k], arr[i + k]); }
    }
  }
  assert.ok(Number.isFinite(mn[1]), `${def.partId} 应有实体面`);
  return { mn, mx, xMid: (mn[0] + mx[0]) / 2, zMid: (mn[2] + mx[2]) / 2, built: b };
}
const catDef = (id) => ({ partId: id, ...cat.parts[id] });

/** 官方 DAT 文本本身的 y 范围，不经过目录 ldrawOrigin。
 *  buildPartFromText(origin=0) 的 local_y = -LDraw_y/20，故 LDraw_y = -local_y*20。
 *  LDraw y 向下为正：ldrawYmax（本地 minLocal 对应）是实体最低材料，ldrawYmin 是最高材料。 */
function rawDatY(id) {
  const text = resolve(`${id}.dat`);
  assert.ok(text, `${id}.dat 缺失`);
  const raw = buildPartFromText(text, { resolve, color: 16, origin: [0, 0, 0], fileName: `${id}.dat` });
  let minLocal = Infinity, maxLocal = -Infinity;
  for (const arr of Object.values(raw.groups)) for (let i = 1; i < arr.length; i += 3) { minLocal = Math.min(minLocal, arr[i]); maxLocal = Math.max(maxLocal, arr[i]); }
  return { ldrawYmax: -minLocal * 20, ldrawYmin: -maxLocal * 20, minLocal, maxLocal };
}

// —— anchorYCorrection 纯函数：三条判据缺一不可（正反例）———————————————
test('anchorYCorrection 只在「底面原点 DAT + 目录误加正高度」时返回 -declaredStuds', () => {
  // 正例签名：声明 2 片(0.8 格)、官方 DAT 底面已在 0、实体向上延伸
  assert.equal(anchorYCorrection(0.8, 0, 0.78), -0.8);
  assert.equal(anchorYCorrection(0.4, 0.0, 0.4), -0.4);
  // 反例 ①：标准砖，实体在原点之下（rawMinY<0）
  assert.equal(anchorYCorrection(1.2, -1.2, 0.2), 0);
  // 反例 ②：带下挂销轴，底面不在 0
  assert.equal(anchorYCorrection(0.4, -0.55, 0.6), 0);
  // 反例 ③：未证实的中间锚点（rawMinY 在 0 与 declaredStuds 之间）
  assert.equal(anchorYCorrection(1.2, -0.4, 0.8), 0);
  // 反例 ④：退化面（没有向上延伸的实体）
  assert.equal(anchorYCorrection(0.8, 0, 0), 0);
  // 反例 ⑤：目录没声明高度（bottom-origin 口径目录本来就是 0，无需动）
  assert.equal(anchorYCorrection(0, 0, 0.8), 0);
  // 容差边界
  assert.equal(anchorYCorrection(0.8, 0.05, 0.78), -0.8);
  assert.equal(anchorYCorrection(0.8, ANCHOR_EPS + 0.01, 0.78), 0);
});

// —— 正例：7 件底面原点 DAT，目录 ext=0 / curated=h，烘焙底面必须落回 y=0 ——
const BOTTOM_ORIGIN = ['54200', '85984', '93273', '29119', '29120', '11477', '15068'];
test('底面原点斜砖：官方 DAT 顶面在 0、目录却按凸点顶面写 h，烘焙后底面回到 y=0', (t) => {
  if (!mirrorOK) return skip(t);
  for (const id of BOTTOM_ORIGIN) {
    const d = cat.parts[id];
    assert.equal(ext[id]?.ldrawOrigin?.[1], 0, `${id} 扩展目录（官方 DAT 自动提取）应为 0`);
    const fixed=new Set(['54200','85984','93273','29119','29120']);
    assert.equal(curated[id]?.ldrawOrigin?.[1],fixed.has(id)?0:d.h,`${id} 的正式目录应使用已测量的原点`);
    const y = rawDatY(id);
    assert.ok(near(y.ldrawYmax, 0, 1.0), `${id} 官方 DAT 实体底面（LDraw y 最大处）应在 0，实际 ${y.ldrawYmax}`);
    assert.ok(y.ldrawYmin < -8, `${id} 官方 DAT 实体应向上（-y）延伸，实际 ldrawYmin=${y.ldrawYmin}`);
    const box = bakedBox(catDef(id));
    // 目录修正后仍保留旧 h 原点的独立反例，验证兼容补偿不会重复叠加。
    const legacy=bakedBox({...catDef(id),ldrawOrigin:[d.ldrawOrigin[0],d.h,d.ldrawOrigin[2]]});
    for(let axis=0;axis<3;axis++){assert.ok(near(legacy.mn[axis],box.mn[axis],1e-6));assert.ok(near(legacy.mx[axis],box.mx[axis],1e-6));}
    assert.ok(near(box.mn[1], 0, 0.06), `${id} 烘焙底面应回到 y=0，实际 ${box.mn[1]}`);
    // 高度 = 官方 DAT 实体跨度，不应被多抬 h 片；且不得被居中/归零其它维度
    assert.ok(box.mx[1] > 0.6 && box.mx[1] < 0.9, `${id} 烘焙顶面应在 ~0.8 格，实际 ${box.mx[1]}`);
  }
});

// —— 反例：标准砖与「真实下挂 / 中间锚点」不得被归零或居中 ——————————————
const UNTOUCHED = [
  // 标准砖/板：官方 DAT 以凸点顶面为原点，实体在原点之下
  '3001', '3020', '3023', '3069b', '98138', '2431', '98281', '93606', '28324', '3626b',
  // 带下挂销轴 / 侧凸点：底面本就在原点之下，历史实测锚点
  '18677', '2444', '4081b',
  // 未证实的中间锚点（0 < rawBottom < declaredStuds）：按分工保持不改
  '92946', '2780', '3705', '60623',
];
test('反例：标准砖/下挂件/未证实中间锚点，烘焙几何与目录锚点一致（不被归零/居中）', (t) => {
  if (!mirrorOK) return skip(t);
  for (const id of UNTOUCHED) {
    const d = catDef(id);
    const before = bakedBox(d);
    // 用「目录锚点本身」重算一遍期望：把同一 .dat 以 declaredStuds 平移，应当逐点相同
    const origin = [(d.ldrawOrigin || [0, d.h, 0])[0], (d.ldrawOrigin || [0, d.h, 0])[1] * PLATE, (d.ldrawOrigin || [0, d.h, 0])[2]];
    const raw = buildPartFromText(resolve(`${id}.dat`), { resolve, color: 16, origin, fileName: `${id}.dat` });
    let rawMinY = Infinity;
    for (const arr of Object.values(raw.groups)) for (let i = 1; i < arr.length; i += 3) rawMinY = Math.min(rawMinY, arr[i]);
    assert.ok(near(before.mn[1], rawMinY, 1e-6), `${id} 不应被二次平移：烘焙底 ${before.mn[1]} vs 未修正底 ${rawMinY}`);
  }
});

// —— 非对称几何质心偏移：47456/76382/11303 是连接点锚定，不是错误 ——————
test('非对称件 47456/76382/11303：x/z 质心偏移由连接点锚定，不得自动居中或改动', (t) => {
  if (!mirrorOK) return skip(t);
  // 47456：凸点必须在格心；ldrawOrigin[2]=-1.5 是目录里写明的连接点锚定结果
  assert.equal(cat.parts['47456'].ldrawOrigin[2], -1.5);
  const fin = bakedBox(catDef('47456'));
  assert.ok(near(fin.mn[1], 0, 0.06), '47456 底面仍在 y=0（目录锚点正确）');
  assert.ok(near(fin.xMid, 0, 0.06), '47456 x 向仍以占地中心为原点');
  assert.ok(fin.zMid < -0.2, `47456 的 z 质心偏置应保留（连接点锚定），实际 ${fin.zMid}`);
  // 76382/11303：非整数 ldrawOrigin[1] 来自官方 DAT 底缘实测，底面允许微小负偏差，但不得被抬/居中
  for (const id of ['76382', '11303']) {
    const d = cat.parts[id];
    assert.ok(!Number.isInteger(d.ldrawOrigin[1]), `${id} 应为官方 DAT 实测非整数锚点`);
    const b = bakedBox(catDef(id));
    assert.ok(b.mn[1] > -0.05 && b.mn[1] < 0.05, `${id} 底面应贴近 y=0，实际 ${b.mn[1]}`);
    assert.ok(Math.abs(b.zMid) > 0.05 || Math.abs(b.xMid) > 0.05 || Math.abs(b.mx[0] + b.mn[0]) > 0.05,
      `${id} 的非对称几何应保留，不应被居中抹掉`);
  }
});

// —— 四向 rot / 六向 up：本地烘焙几何与朝向无关，世界 bbox 用 baseMatrix 换算 ————
const UPS = ['+y', '-y', '+z', '-z', '+x', '-x'];
const ROTS = [0, 90, 180, 270];
test('四向 rot × 六向 up：底孔/凸点连接平面与本地烘焙底面一致，无二次补偿', async (t) => {
  if (!mirrorOK) return skip(t);
  const THREE = await import('three');
  for (const id of ['54200', '85984', '93273', '29119', '29120', '3001', '47456', '11303']) {
    const d = cat.parts[id];
    const box = bakedBox(catDef(id));
    assert.ok(near(box.mn[1], 0, 0.06), `${id} 本地底面 y=0`);
    for (const rot of ROTS) for (const up of UPS) {
      const p = { id: 'x', part: id, color: 4, at: [2, 3, 4], rot, up };
      const base = baseMatrix(p, d);
      // 本地底面角点 → 世界，应等于 baseMatrix 作用于同一本地点（同一套 baseMatrix，无额外偏移）
      const localBottom = new THREE.Vector3(box.mn[0], box.mn[1], box.mn[2]);
      const worldBottom = localBottom.clone().applyMatrix4(base);
      const c = partCenter(p, d);
      assert.ok(Number.isFinite(worldBottom.x) && Number.isFinite(worldBottom.y) && Number.isFinite(worldBottom.z),
        `${id} rot=${rot} up=${up} 世界坐标应有限`);
      // 连接平面：底孔 receptor 世界 y 必须落在零件本地底面经同一 baseMatrix 换算后的平面上
      const conn = partConnectors(p, d);
      for (const r of conn.receptors.slice(0, 1)) {
        const ly = (r.pos[1] - c[1]) * PLATE;   // 仅 +y 时可直接比；其余 up 用 localToWorld 闭环
        if (up === '+y') assert.ok(near(ly, 0, 1e-6), `${id} 底孔应在本地底面 y=0，实际 ${ly}`);
      }
      // localToWorld 与 baseMatrix 对同一本地点一致（y 片↔格换算）
      const [wx, wy, wz] = localToWorld(p, d, 0, 0, 0);
      const viaMatrix = new THREE.Vector3(0, 0, 0).applyMatrix4(base);
      assert.ok(near(viaMatrix.x, wx, 1e-6) && near(viaMatrix.y, wy * PLATE, 1e-6) && near(viaMatrix.z, wz, 1e-6),
        `${id} rot=${rot} up=${up} localToWorld 与 baseMatrix 应闭环`);
    }
  }
});

// —— 一个零件只补偿一次：buildModelGeometries 多处引用同一 part|color 复用同一份烘焙 ——
test('buildModelGeometries 去重后同一 part|color 只有一份几何，修正不会叠加', (t) => {
  if (!mirrorOK) return skip(t);
  const p = { at: [0, 3, 0], rot: 0, step: 2 };
  const model = { parts: [
    { id: 'a', part: '54200', color: 15, ...p },
    { id: 'b', part: '54200', color: 15, ...p },
    { id: 'c', part: '85984', color: 15, ...p },
    { id: 'd', part: '3001', color: 15, at: [0, 0, 0], rot: 0, step: 1 },
  ] };
  const r = buildModelGeometries(model, cat, { resolve });
  assert.deepEqual(Object.keys(r.data).sort(), ['3001|15', '54200|15', '85984|15']);
  for (const key of ['54200|15', '85984|15']) {
    let mn = Infinity;
    for (const arr of Object.values(r.data[key].groups)) for (let i = 1; i < arr.length; i += 3) mn = Math.min(mn, arr[i]);
    assert.ok(near(mn, 0, 0.06), `${key} 烘焙底面应恰好为 0（只补偿一次），实际 ${mn}`);
  }
  let mn3001 = Infinity;
  for (const arr of Object.values(r.data['3001|15'].groups)) for (let i = 1; i < arr.length; i += 3) mn3001 = Math.min(mn3001, arr[i]);
  assert.ok(near(mn3001, 0, 0.06), '3001|15 基准砖底面 y=0');
});

// —— 参数图不是权威：对照记录，不拿它的 bbox 当期望 ——————————————————
test('参数化外形是品类近似，不能当官方几何权威（对照记录）', (t) => {
  if (!mirrorOK) return skip(t);
  // 54200 参数化 cheese 的顶面按 d.h*PLATE=0.8 格生成；官方 DAT 实体顶面实测 0.78 格。
  // 二者接近，但一个是品类近似、一个是真实网格，不能互换。
  const d = cat.parts['54200'];
  const official = bakedBox(catDef('54200'));
  assert.ok(near(official.mx[1], d.h * PLATE, 0.05), `官方 DAT 顶面 ${official.mx[1]} ≈ 参数高度 ${d.h * PLATE}`);
  const y = rawDatY('54200');
  assert.ok(y.ldrawYmax >= -0.5 && y.ldrawYmax <= 0.5, `官方 DAT 底面 LDU=${y.ldrawYmax} 应为 0（参数图不含此信息）`);
  assert.ok(y.ldrawYmin < -15, `官方 DAT 顶面 LDU=${y.ldrawYmin} 才是真实网格信息`);
});
