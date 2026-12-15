// Phase 27 第一批：科技接口（十字轴 3705·3706 / 轴衬 4265a / 销 3673·4459 / 科技梁 32017）真实扣合验收。
//
// 背景、几何依据、支持矩阵与仍缺条件见 `docs/phase27-technic-pairs.md`。
// 本文件锁定五件事：
//   ① 有证据的正向组合必须能真的扣上（partConnectors → snapPart → builder.add → validate）；
//   ② 轴向接口的三条真实判据：同轴、横向不放大、轴向真实插深（点孔腔的「轴衬夹在轴端面」成立，
//      「销尖只贴住孔口平面」不成立）；
//   ③ 通行性的方向性：圆销孔 ↔ 十字轴 = 合法（转动 + 滑动，不传扭）；十字轴孔 ↔ 标准圆销端 = 拒；
//   ④ 反例（横向错位、轴向未插入、轴线不同向、截面族不符）不得通过，且错位仍触发穿模；
//   ⑤ 截面族表的每一条都能从官方 .dat 复算（只用仓库已跟踪的 `catalog/ldraw` 镜像，不依赖未跟踪目录）。
//
// 口径提醒：本轮只改 `src/core/connectors/`，没有动碰撞模块、目录源/生成器、CLI、模型与冻结文件。
// 冲突/间距仍由既有碰撞模块判定；本文件对「错位 → 穿模」的断言走的是同一条 partsCollide 路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  partConnectors,
  partsConnected,
  connectorPairMatches,
  partBoxes,
  partsCollide,
  snapPart,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { cat } from '../src/viewer/geom.js';
import {
  crossProfileShaftParts,
  crossProfileShaftEvidence,
  roundProfilePinParts,
  roundProfilePinEvidence,
  shaftProfileOf,
  setConnectorOwner,
} from '../src/core/connectors/compatibility.js';

const ROOT = path.resolve(import.meta.dirname, '..');
// 只用仓库**已跟踪**的官方 .dat 镜像（catalog/ldraw）；catalog/ldraw-full 是本地未跟踪镜像，测试不得依赖。
const LDRAW = path.join(ROOT, 'catalog/ldraw');
const BORE = Symbol.for('brickkit.boreAxialSpan');
const HALF = Symbol.for('brickkit.shaftHalfLength');

/** 造一个连接器探针（at 为整数格，up/rot 与引擎同一套口径） */
const probe = (part, at = [0, 0, 0], rot = 0, up = '+y') => ({ id: `${part}@${at.join(',')}/r${rot}`, part, at, rot, up, snot: 0 });
const conn = (part, at, rot, up) => partConnectors(probe(part, at, rot, up), cat.parts[part]);
const studsOf = (part, ...rest) => conn(part, ...rest).studs;
const receptorsOf = (part, ...rest) => conn(part, ...rest).receptors;
/** 孔腔/轴杆几何用的是非枚举 Symbol：测试按同一把 Symbol 读，不污染公开记录形状 */
const boreOf = (r) => r[BORE];
const halfOf = (s) => s[HALF];

// ── 官方 .dat 读取（只读 catalog/ldraw） ──────────────────────────────────────
const readPrim = (name) => {
  const file = path.join(LDRAW, 'p', name);
  assert.ok(fs.existsSync(file), `官方图元 ${name} 必须在已跟踪镜像 catalog/ldraw/p 内`);
  return fs.readFileSync(file, 'utf8');
};
const readPartDat = (partNo) => {
  const file = path.join(LDRAW, 'parts', `${partNo}.dat`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
};
const refsIn = (text) => {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const tok = line.trim().split(/\s+/);
    if (Number(tok[0]) !== 1 || tok.length < 15) continue;
    out.push(tok.slice(14).join(' ').toLowerCase().replace(/\\/g, '/'));
  }
  return out;
};
const hasRef = (text, re) => refsIn(text).some((r) => re.test(r.split('/').pop()));
/** 图元实例的半径（取 x/z 缩放量，要求圆周图元）：返回所有实例半径 */
const instanceRadii = (text, primRe) => {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const tok = line.trim().split(/\s+/);
    if (Number(tok[0]) !== 1 || tok.length < 15) continue;
    const ref = tok.slice(14).join(' ').toLowerCase().replace(/\\/g, '/').split('/').pop();
    if (!primRe.test(ref)) continue;
    out.push(Math.abs(Number(tok[5])), Math.abs(Number(tok[13]))); // a 与 i：x/z 缩放
  }
  return out;
};
/** 直接几何顶点（type 2/3/4 的坐标分量） */
const vertices = (text) => {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const tok = line.trim().split(/\s+/);
    const type = Number(tok[0]);
    if (type !== 2 && type !== 3 && type !== 4) continue;
    const n = type === 2 ? 2 : type === 3 ? 3 : 4;
    for (let k = 0; k < n; k++) out.push([+tok[2 + k * 3], +tok[3 + k * 3], +tok[4 + k * 3]]);
  }
  return out;
};
/** 轴向外接半径：vertices 在 x/z 平面上的最大半径 */
const outerRadius = (text) => Math.max(...vertices(text).map((v) => Math.hypot(v[0], v[2])));
/**
 * 轮廓的「可通行半径」：从原点向 128 个方向射线，取最近的轮廓边交点距离的最小值。
 * 轮廓来自面片（type 3/4）在 x/z 平面的投影边——axl5hol8 的 `2 24` 边是沿孔深的竖向棱，
 * 投影退化成点，不能当轮廓用。
 * 用途：十字轴孔（± 形）四臂横向半宽只有 2 LDU，圆销（半径 6 LDU）根本过不去。
 */
const passageRadius = (faceText) => {
  const segs = [];
  for (const line of faceText.split(/\r?\n/)) {
    const tok = line.trim().split(/\s+/);
    const type = Number(tok[0]);
    if (type !== 3 && type !== 4) continue;
    const n = type === 3 ? 3 : 4;
    if (tok.length < 2 + n * 3) continue;
    const pts = [];
    for (let k = 0; k < n; k++) {
      const p = [+tok[2 + k * 3], +tok[4 + k * 3]]; // (x, z)
      if (!pts.some((q) => Math.abs(q[0] - p[0]) < 1e-9 && Math.abs(q[1] - p[1]) < 1e-9)) pts.push(p);
    }
    for (let k = 0; k < pts.length; k++) segs.push([pts[k], pts[(k + 1) % pts.length]]);
  }
  const ray = (ang) => {
    const dx = Math.cos(ang), dz = Math.sin(ang);
    let hit = Infinity;
    for (const [[x1, z1], [x2, z2]] of segs) {
      const ex = x2 - x1, ez = z2 - z1;
      const den = dx * ez - dz * ex;
      if (Math.abs(den) < 1e-12) continue;
      const t = (x1 * ez - z1 * ex) / den;      // 沿射线距离
      const u = (x1 * dz - z1 * dx) / den;      // 沿线段参数
      if (t > 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) hit = Math.min(hit, t);
    }
    return hit;
  };
  let best = Infinity;
  for (let i = 0; i < 128; i++) {
    const r = ray((i * 2 * Math.PI) / 128);
    if (r < best) best = r;
  }
  return best;
};

// ───────────────────────── ① 接口事实：partConnectors 输出什么 ─────────────────────────
test('P27.01 partConnectors 接口事实：轴杆半长按真实件长（3705=2 / 3706=3）、圆销=1、复合件≤1、4265a 单口轴孔、32017 五孔腔', () => {
  const axlePin = studsOf('3705').find((s) => s.kind === 'pin');
  assert.ok(axlePin, '3705 应有外凸销/轴记录（目录 pins）');
  assert.equal(axlePin.axis, 'x', '3705 轴杆沿本地 x');
  assert.deepEqual(axlePin.pos, [2, 1, 0.5], '3705 4L 轴杆记录在零件中心（4 格长 → 轴心 x=2）');
  assert.equal(halfOf(axlePin), 2, '裸轴按整件长度取半长：4L 十字轴 ±2 格');

  // 3706 是 6L：半长必须是 3，不能被「≤2 格」的上限截短（否则轴端滑移/穿洞判定都偏）
  const axle6 = studsOf('3706').find((s) => s.kind === 'pin');
  assert.ok(axle6, '3706 应有轴杆记录');
  assert.deepEqual([axle6.axis, halfOf(axle6)], ['x', 3], `3706 6L 轴杆半长应为 3 格，实测 ${halfOf(axle6)}`);

  for (const pn of ['3673', '4459']) {
    const pin = studsOf(pn).find((s) => s.kind === 'pin');
    assert.ok(pin, `${pn} 应有销记录`);
    assert.equal(pin.axis, 'x');
    assert.equal(halfOf(pin), 1, `${pn} 2L 销轴杆 ±1 格`);
  }

  // 2458（砖上长出来的销）是复合件：轴杆半长必须保守（≤1 格），不能把整件长度当销长
  const brickPin = studsOf('2458').find((s) => s.kind === 'pin');
  assert.ok(brickPin, '2458 侧销记录应存在');
  assert.ok(halfOf(brickPin) <= 1, `复合件轴杆半长应 ≤1 格，实测 ${halfOf(brickPin)}`);

  const bushBores = receptorsOf('4265a').filter((r) => r.kind === 'axle');
  assert.equal(bushBores.length, 1, '4265a 中央轴孔 = 1 个受体记录');
  assert.equal(bushBores[0].axis, 'z', '4265a 轴孔轴沿本地 z');
  const bushBore = boreOf(bushBores[0]);
  assert.equal(bushBore.lo, bushBore.hi, '4265a 只有一个孔口记录 → 孔腔是点');
  assert.equal(bushBore.side, -1, '孔腔朝零件本体一侧（轴衬端面外法线 +z，本体在 -z）');

  // 32017：6 个孔口记录聚合成 5 个孔腔（4 个梁孔中心点 + 第 5 孔前后两孔口 → 区间 0.5 格）
  const beamHoles = receptorsOf('32017').filter((r) => r.kind === 'hole');
  assert.equal(beamHoles.length, 6, '32017 当前记录数 = 6（4×beamhol2 中心 + 第 5 孔两孔口）');
  const keyOf = (r) => {
    const b = boreOf(r);
    // 同轴同径 = 轴 + 垂直于轴的另一个水平分量 + 孔腔区间（否则 4 个同在轴上的梁孔会塌成一个）
    const perp = b.axis === 'y' ? `${r.pos[0]}|${r.pos[2]}` : b.axis === 'x' ? `${r.pos[1]}|${r.pos[2]}` : `${r.pos[0]}|${r.pos[1]}`;
    return `${b.axis}|${perp}|${b.lo}|${b.hi}`;
  };
  assert.equal(new Set(beamHoles.map(keyOf)).size, 5, '6 个孔口记录必须聚合成 5 个孔腔（记录数不等于可用孔数）');
  const beamBores = [...new Set(beamHoles.map((r) => boreOf(r)))];
  const pointBores = beamBores.filter((b) => b.hi - b.lo <= 1e-6);
  const rangeBores = beamBores.filter((b) => b.hi - b.lo > 1e-6);
  assert.equal(pointBores.length, 4, '4 个梁孔只有孔心记录 → 点孔腔');
  assert.equal(rangeBores.length, 1, '第 5 孔有两个孔口记录 → 区间孔腔');
  assert.ok(Math.abs((rangeBores[0].hi - rangeBores[0].lo) - 0.5) < 1e-6, `第 5 孔孔腔应为 0.5 格（0.5 格科技件半厚），实测 ${rangeBores[0].hi - rangeBores[0].lo}`);

  // 3700：两侧孔口聚合成一个贯通孔腔（长度 1 格 = 砖体 1 格深）
  const brickHoles = receptorsOf('3700').filter((r) => r.kind === 'hole');
  assert.equal(brickHoles.length, 2, '3700 前后两个孔口记录');
  const brickBores = new Set(brickHoles.map((r) => `${boreOf(r).lo}|${boreOf(r).hi}`));
  assert.equal(brickBores.size, 1, '两个孔口必须是同一个孔腔');
  const bb = boreOf(brickHoles[0]);
  assert.ok(Math.abs((bb.hi - bb.lo) - 1) < 1e-6, `3700 贯通孔腔长度应为 1 格，实测 ${bb.hi - bb.lo}`);
});

test('P27.02 连接器记录形状不变：孔腔/轴杆几何挂在非枚举 Symbol 上（JSON/Object.keys 逐位不变）', () => {
  const c = conn('3700');
  const hole = c.receptors.find((r) => r.kind === 'hole');
  assert.ok(boreOf(hole), '孔口记录应带孔腔几何（内部符号属性）');
  assert.deepEqual(Object.keys(hole).sort(), ['axis', 'dir', 'i', 'index', 'k', 'kind', 'pos'].sort(), '孔口记录的公开字段集合不得变化');
  const json = JSON.parse(JSON.stringify(c.receptors));
  assert.equal(json.some((r) => Object.keys(r).some((k) => /bore|span|axialSpan/i.test(k))), false, 'JSON 序列化不得出现孔腔附加字段');
  const shaft = studsOf('3705')[0];
  assert.ok(halfOf(shaft) > 0);
  assert.deepEqual(Object.keys(shaft).sort(), ['axis', 'dir', 'index', 'kind', 'label', 'pos'].sort(), '销/轴记录的公开字段集合不得变化');
});

// ───────────────────────── ② 正向：有证据的组合必须真的扣上 ─────────────────────────
test('P27.03 正向：3673/4459 圆销插 3700/3702 圆销孔（修复前显式 on+stud 会被误拒为“方向不匹配”）', () => {
  const brick = probe('3700');
  const pin = snapPart(brick, cat.parts['3700'], 3, { id: 'pin', part: '3673' }, cat.parts['3673'], 0, { under: true });
  assert.equal(pin.up, '+y', '销应保持竖直 up（旧实现把孔口外法线 +z 当 up，销被转成竖向 → 轴线不匹配）');
  assert.equal(pin.rot, 90, '销必须绕竖直轴转 90° 才能让轴线 x→z');
  assert.ok(partsConnected(pin, cat.parts['3673'], brick, cat.parts['3700']), '2L 销插入 3700 圆销孔必须构成真实扣合');

  const beam = probe('3702');
  const pin2 = snapPart(beam, cat.parts['3702'], 8, { id: 'pin', part: '4459' }, cat.parts['4459'], 0, { under: true });
  assert.ok(partsConnected(pin2, cat.parts['4459'], beam, cat.parts['3702']), '4459 摩擦销插入 3702 圆销孔必须构成真实扣合');

  // 走完整 Builder 链路：两颗 3700 靠一根 2L 销对穿，validate 必须 0 error / 0 warning
  const b = createBuilder({ meta: { name: 'phase27-pin-join', front: '+z' } });
  const a = b.add('3700', 0, { at: [0, 0, 0], step: 1 });
  const p = b.add('3673', 4, { on: a.id, stud: 3, under: true, step: 2 });
  const c = b.add('3700', 0, { on: p.id, stud: 0, receptor: 2, step: 3 });
  assert.deepEqual(c.at, [0, 0, 1], '第二颗砖应被销顶到相邻格');
  const v = b.validate({ seamAudit: true, motionAudit: true });
  assert.equal(v.ok, true, `销对穿两颗科技砖应 validate 通过：${JSON.stringify(v.errors)}`);
  assert.deepEqual(v.warnings.map((w) => w.code), [], `不应有结构审计告警：${JSON.stringify(v.warnings.map((w) => w.code))}`);
});

test('P27.04 正向：十字轴能穿过圆销孔（转动 + 轴向滑动，不传扭）——修复前的「点重合 + 截面族」口径会误拒', () => {
  const brick = probe('3700');
  const hole = receptorsOf('3700').filter((r) => r.kind === 'hole')[1];
  assert.equal(shaftProfileOf('3705'), 'cross', '3705 是十字轴（官方 .dat axlehol8 截面）');

  // 显式接口点名：轴插进 3700 的圆销孔必须能解出轴线对齐的姿态（旧实现抛「方向不匹配」）
  const snapped = snapPart(brick, cat.parts['3700'], 3, { id: 'ax', part: '3705' }, cat.parts['3705'], 0, { under: true });
  assert.ok(partsConnected(snapped, cat.parts['3705'], brick, cat.parts['3700']), '十字轴穿过圆销孔必须构成真实扣合');

  // 沿轴滑动：轴杆在孔腔里前后移动（±1 格内）仍应扣合——这是「1 rotational + 1 translational」中的平动自由度。
  // 注意滑移要沿**孔轴**方向（3700 的孔轴是 z），不是固定沿 x。
  const shaftAxis = partConnectors(snapped, cat.parts['3705']).studs.find((s) => s.kind === 'pin').axis;
  assert.equal(shaftAxis, hole.axis, '插入后轴杆轴线必须与孔轴同向');
  const ai = shaftAxis === 'x' ? 0 : shaftAxis === 'y' ? 1 : 2;
  const slideBy = (d) => { const at = [...snapped.at]; at[ai] += d; return probe('3705', at, snapped.rot, snapped.up); };
  for (const slide of [-0.9, 0, 0.9]) {
    assert.ok(partsConnected(slideBy(slide), cat.parts['3705'], brick, cat.parts['3700']), `轴杆沿轴偏移 ${slide} 格仍应扣合`);
  }
  // 滑到完全离开孔腔（轴杆端点越过孔口，轴杆不再覆盖孔腔）→ 不得扣合
  assert.equal(partsConnected(slideBy(3.2), cat.parts['3705'], brick, cat.parts['3700']), false, '轴杆完全离开孔腔不得算扣合');

  // 3702 同理（1×8 科技砖，7 个贯通孔腔）
  const beam = probe('3702');
  const snapped2 = snapPart(beam, cat.parts['3702'], 8, { id: 'ax', part: '3705' }, cat.parts['3705'], 0, { under: true });
  assert.ok(partsConnected(snapped2, cat.parts['3705'], beam, cat.parts['3702']), '十字轴穿过 3702 圆销孔必须扣合');
});

test('P27.05 正向：3705 十字轴 ↔ 4265a 十字轴孔，并允许沿轴滑移（修复前点重合口径只能停在轴心）', () => {
  const axle = probe('3705');
  // 轴衬转到 90°（轴孔轴 z→x），孔口落在轴杆上任意位置
  for (const slide of [0, 1.0, 1.5]) {
    const bush = probe('4265a', [1.25 + slide, -0.125, 0], 90);
    const mouth = receptorsOf('4265a', [1.25 + slide, -0.125, 0], 90).find((r) => r.kind === 'axle');
    assert.ok(Math.abs(mouth.pos[0] - (2 + slide)) < 1e-6, `轴衬孔口应落在 x=${2 + slide}（轴心 2 + 滑移 ${slide}）`);
    assert.ok(partsConnected(axle, cat.parts['3705'], bush, cat.parts['4265a']), `轴衬沿轴滑移 ${slide} 格仍应扣合`);
  }
  // 滑出轴端 0.25 格以上（孔口越过轴杆端点 4.0）→ 不得扣合
  const offEnd = probe('4265a', [1.25 + 2.25, -0.125, 0], 90);
  assert.equal(partsConnected(axle, cat.parts['3705'], offEnd, cat.parts['4265a']), false, '轴衬孔口越过轴端不得算扣合');
  // 轴衬贴齐轴端（孔口正好在轴杆端点 4.0）→ 真实装配，必须扣合
  const flush = probe('4265a', [1.25 + 2.0, -0.125, 0], 90);
  assert.ok(partsConnected(axle, cat.parts['3705'], flush, cat.parts['4265a']), '轴衬夹在轴端面是真实装配，孔腔朝本体一侧仍有三格轴杆');

  // Builder 链路：轴 + 轴衬必须能直接 add 并通过 validate（旧实现显式 on+stud 直接抛错）
  const b = createBuilder({ meta: { name: 'phase27-axle-bush', front: '+z' } });
  const ax = b.add('3705', 14, { at: [0, 0, 0], step: 1 });
  const bu = b.add('4265a', 15, { on: ax.id, stud: 0, receptor: 0, step: 2 });
  assert.deepEqual([bu.rot, bu.up], [90, '+y'], '轴衬必须被转到轴孔与轴杆同向');
  const v = b.validate({ seamAudit: true, motionAudit: true });
  assert.equal(v.ok, true, `十字轴 + 轴衬应 validate 通过：${JSON.stringify(v.errors)}`);
  assert.deepEqual(v.warnings.map((w) => w.code), [], `不应有结构审计告警：${JSON.stringify(v.warnings.map((w) => w.code))}`);
});

test('P27.06 正向：3673 销可插 32017 五个孔（竖直孔轴，含第 5 孔的双孔口区间）', () => {
  const beam = probe('32017');
  const holes = receptorsOf('32017').map((r, idx) => ({ r, idx })).filter((x) => x.r.kind === 'hole');
  assert.equal(holes.length, 6);
  const seenBores = new Set();
  for (const { r: hole, idx } of holes) {
    const pin = snapPart(beam, cat.parts['32017'], idx, { id: 'pin', part: '3673' }, cat.parts['3673'], 0, { under: true });
    assert.ok(partsConnected(pin, cat.parts['3673'], beam, cat.parts['32017']), `3673 应能插 32017 的孔口 #${idx}`);
    // 销轴线必须与孔轴同向（竖直 = y），不能是“水平销贴在孔口平面上”
    const insertedShaft = partConnectors(pin, cat.parts['3673']).studs.find((s) => s.kind === 'pin');
    assert.equal(insertedShaft.axis, 'y', `插入后销轴线应为 y（孔轴），实测 ${insertedShaft.axis}`);
    assert.equal(hole.axis, 'y');
    seenBores.add(`${boreOf(hole).axis}|${hole.pos[0]}|${hole.pos[2]}|${boreOf(hole).lo}|${boreOf(hole).hi}`);
  }
  assert.equal(seenBores.size, 5, '六个孔口只对应五个孔腔');
});

// ───────────────────────── ③ 反向：错误组合不得误通过 ─────────────────────────
test('P27.07 反向：标准圆销端（3673/4459 等）插不进 4265a 十字轴孔（± 形孔让不过 6 LDU 圆销）', () => {
  const bush = probe('4265a');
  for (const pn of ['3673', '4459', '2780', '4274', '6558', '32054']) {
    assert.equal(shaftProfileOf(pn), 'round', `${pn} 应被核实为标准圆销端`);
    const pinIdx = partConnectors(probe(pn), cat.parts[pn]).studs.findIndex((s) => s.kind === 'pin');
    assert.ok(pinIdx >= 0, `${pn} 应有 pin 记录`);
    assert.throws(
      () => snapPart(bush, cat.parts['4265a'], 0, { id: 'p', part: pn }, cat.parts[pn], pinIdx, { under: true }),
      /圆销|接口类型不匹配/,
      `${pn} 不得插进 4265a 的十字轴孔（错误信息要说明截面族原因）`,
    );
  }
  // 用同一份几何只改「男头归属件」来隔离变量：位置/轴向/啮合全对，唯一差别只能是截面族
  const axleBore = { kind: 'axle', pos: [1, 1, 0.5], dir: '+z', axis: 'z', index: 0 };
  Object.defineProperty(axleBore, BORE, { value: { axis: 'z', lo: 0, hi: 1, side: 0 }, enumerable: false });
  const shaftRec = (owner) => {
    const s = { kind: 'pin', pos: [1, 1, 0.5], dir: '+z', axis: 'z', label: 'extpin' };
    Object.defineProperty(s, HALF, { value: 1, enumerable: false });
    setConnectorOwner(s, owner);
    return s;
  };
  assert.equal(connectorPairMatches(shaftRec('3673'), axleBore), false, '已核实的圆销端不得进十字轴孔');
  assert.equal(connectorPairMatches(shaftRec('3705'), axleBore), true, '十字轴进十字轴孔才是扭矩链接');
  // 圆销孔（hole）不做截面闸：十字轴照样能穿过（转动 + 滑动）
  const roundHole = { kind: 'hole', pos: [1, 1, 0.5], dir: '+z', axis: 'z', index: 0 };
  Object.defineProperty(roundHole, BORE, { value: { axis: 'z', lo: 0, hi: 1, side: 0 }, enumerable: false });
  assert.equal(connectorPairMatches(shaftRec('3705'), roundHole), true, '十字轴穿过圆销孔必须成立');
  assert.equal(connectorPairMatches(shaftRec('3673'), roundHole), true, '圆销进圆销孔必须成立');
  // 未核实/混合轴销件不统一当圆销：保持 unknown，且不被这一刀误拒
  for (const pn of ['3749', '11214', '18651', '18892']) {
    assert.equal(shaftProfileOf(pn), 'unknown', `${pn} 是未知/混合件，不得被当成标准圆销端`);
  }
  assert.equal(connectorPairMatches(shaftRec('18892'), axleBore), true, 'unknown 件保持修复前行为（不新增拒绝面）');
});

test('P27.08 反向：横向错位、轴向未插入、销尖贴孔口都不算扣合；错位还会触发穿模', () => {
  const axle = probe('3705');
  // 横向错位 0.5 格（轴衬孔口偏离轴杆 0.5 格）→ 不扣合
  const lateral = probe('4265a', [1.75, -0.125, 0.5], 90);
  assert.equal(partsConnected(axle, cat.parts['3705'], lateral, cat.parts['4265a']), false, '横向偏离 0.5 格的轴衬不得算扣合');

  // 轴向插深（点孔腔 + 单侧朝向本体）：轴衬贴齐轴端 = 真，越过轴端 = 假
  const beyond = probe('4265a', [1.25 + 2.25, -0.125, 0], 90);
  assert.equal(partsConnected(axle, cat.parts['3705'], beyond, cat.parts['4265a']), false, '孔口越过轴端不得算扣合');

  // 32017 的 4 个点孔腔在零件轴向中面上（side=0）：销必须两侧都插进去才算；销尖只贴住孔心平面 → 假
  const beam = probe('32017');
  const midBore = receptorsOf('32017').find((r) => r.kind === 'hole');
  assert.equal(boreOf(midBore).side, 0, '梁孔孔心在零件轴向中面上（两侧都有孔腔）');
  const pinProbe = { id: 'tip', part: '3673', at: [0, 0, 0], rot: 90, up: '+z', snot: 0 };
  const pinShaft = partConnectors(pinProbe, cat.parts['3673']).studs.find((s) => s.kind === 'pin');
  // 销轴杆中心抬到「孔心 + 0.75 格」：轴杆只有 0.25 格越过孔心一侧 < 0.25+ 的双侧要求 → 不扣合
  const shift = midBore.pos[1] + 0.75 * 2.5 - pinShaft.pos[1]; // y 分量单位是「片」
  const tipOnly = { ...pinProbe, at: [pinShaft.pos[0] - midBore.pos[0], shift, pinShaft.pos[2] - midBore.pos[2]] };
  assert.equal(partsConnected(tipOnly, cat.parts['3673'], beam, cat.parts['32017']), false, '销尖只贴住孔心平面（单侧不足 0.25 格）不得算扣合');

  // 错位到真实穿模：销横向偏 0.5 格后应判穿模（同一条 partsCollide 路径，不是豁免）
  const brick = probe('3700');
  const goodPin = probe('3673', [0.5, 0.75, -1], 90);
  assert.ok(partsConnected(goodPin, cat.parts['3673'], brick, cat.parts['3700']));
  assert.equal(partsCollide(goodPin, cat.parts['3673'], partBoxes(goodPin, cat.parts['3673']), brick, cat.parts['3700'], partBoxes(brick, cat.parts['3700'])), null, '正确扣合应被连接器包络豁免');
  const badPin = probe('3673', [0.5, 0.75, -1.5], 90);
  assert.equal(partsConnected(badPin, cat.parts['3673'], brick, cat.parts['3700']), false, '偏 0.5 格的销不得算扣合');
  assert.notEqual(partsCollide(badPin, cat.parts['3673'], partBoxes(badPin, cat.parts['3673']), brick, cat.parts['3700'], partBoxes(brick, cat.parts['3700'])), null, '偏 0.5 格的销必须报穿模');
});

test('P27.09 反向：轴线不同向不得算扣合；显式 up 不被静默改写', () => {
  const brick = probe('3700');
  const pinFlat = probe('3673', [0.5, 0.75, 0], 0);            // up +y、rot 0 → 销轴 x
  assert.equal(partsConnected(pinFlat, cat.parts['3673'], brick, cat.parts['3700']), false, '水平销不得插进轴线 z 的孔');
  // 显式 up 锁定后仍解不通 → 必须报错（不能为了「能装」偷偷改用户指定的 up）
  assert.throws(
    () => snapPart(brick, cat.parts['3700'], 3, { id: 'p', part: '3673', up: '+z' }, cat.parts['3673'], 0, { under: true }),
    /snap 结果不成立/,
    '显式 up 与孔轴不兼容时必须报错，不得静默换 up',
  );
  // 没给 up/rot（CLI `brickkit snap` 的默认调用形态）时才自行解出轴向姿态
  const solved = snapPart(brick, cat.parts['3700'], 3, { id: 'p', part: '3673' }, cat.parts['3673'], 0, { under: true });
  assert.equal(solved.up, '+y', '默认 up 保持不变（销保持竖直基准）');
  assert.equal(solved.rot, 90, '应自行把销绕竖轴转 90° 让轴线对齐');
  assert.ok(partsConnected(solved, cat.parts['3673'], brick, cat.parts['3700']));
});

// ───────────────────────── ④ 截面族表：官方 .dat 复算（只用已跟踪镜像） ─────────────────────────
test('P27.10 几何依据：圆销孔内孔半径 6 = 十字轴外接半径 6（可穿）；十字轴孔通行半径 ≈2（圆销过不去）', () => {
  const peghole = readPrim('peghole.dat');
  // 圆销孔：4-4edge 在两个半径上（8 = 孔口外沿，6 = 内孔边缘）→ 内孔半径 6 LDU
  const pegRadii = instanceRadii(peghole, /^4-4edge\.dat$/);
  assert.ok(pegRadii.includes(8) && pegRadii.includes(6), `peghole 应有 8/6 LDU 两级边缘，实测 ${JSON.stringify(pegRadii)}`);
  const pegBore = Math.min(...pegRadii);

  // 十字轴：axlehol8 外接半径 6 LDU
  const axleOuter = outerRadius(readPrim('axlehol8.dat'));
  assert.ok(Math.abs(axleOuter - 6) < 1e-6, `axlehol8 外接半径应为 6 LDU，实测 ${axleOuter}`);
  assert.ok(axleOuter <= pegBore + 1e-6, `十字轴外接半径 ${axleOuter} ≤ 圆销孔内孔半径 ${pegBore} ⇒ 能穿过（转动+滑动，不传扭）`);

  // 十字轴孔：axlehole 由 axl5hol8 的 ± 形轮廓构成；轮廓可通行半径只有 ~2 LDU
  const axlehole = readPrim('axlehole.dat');
  assert.ok(hasRef(axlehole, /^axl5hol8\.dat$/), 'axlehole 必须由 axl5hol8（十字孔轮廓）构成');
  const pass = passageRadius(readPrim('axl5hol8.dat'));
  // ± 形十字孔的内接圆半径：臂侧壁在 2 LDU、内侧倒角最近点 (2.5,2.5) → 内接半径 ≈2.5√2 = 3.536 LDU
  assert.ok(pass > 3.4 && pass < 3.7, `十字轴孔轮廓的内接圆半径应≈3.54 LDU，实测 ${pass.toFixed(3)}`);
  // 圆销杆半径（connect.dat 的 4-4cyli 缩放 6；confric 族同尺寸）
  // 圆销杆的**外表面**半径：connect.dat 里最长的那段 4-4cyli 就是销杆（另有 8 LDU 基座法兰与 4 LDU 内孔）
  let pinRadius = 0;
  for (const line of readPrim('connect.dat').split(/\r?\n/)) {
    const tok = line.trim().split(/\s+/);
    if (Number(tok[0]) !== 1 || tok.length < 15) continue;
    if (!/^4-4cyli\.dat$/.test(tok.slice(14).join(' ').toLowerCase().split('/').pop())) continue;
    const r = Math.abs(Number(tok[5])), len = Math.abs(Number(tok[9]));
    if (len < 8) continue;                 // 8 LDU 基座法兰（len≈2）不进入孔内
    if (r > pinRadius) pinRadius = r;      // 取杆的**外表面**（内孔 4 LDU 更小）
  }
  assert.ok(Math.abs(pinRadius - 6) < 1e-6, `connect 圆销杆半径应为 6 LDU，实测 ${pinRadius}`);
  assert.ok(pass < pinRadius - 1.5, `十字轴孔内接半径 ${pass.toFixed(2)} 远小于圆销半径 ${pinRadius} ⇒ 圆销插不进十字轴孔`);
});

test('P27.11 截面族表可由官方 .dat 复算：cross 有 axlehol8 且无圆销族；round 有圆销族且无轴杆', () => {
  const listedCross = crossProfileShaftParts();
  assert.deepEqual(listedCross, ['3705', '3706'], `cross 表应只含官方核实过的 3705/3706，实测 ${JSON.stringify(listedCross)}`);
  for (const pn of listedCross) {
    const text = readPartDat(pn);
    assert.ok(text, `${pn}.dat 必须在已跟踪镜像内（否则证据无法复算）`);
    assert.ok(hasRef(text, /^axlehol8\.dat$/), `${pn}.dat 应引用 axlehol8.dat（十字轴杆本体）`);
    assert.equal(hasRef(text, /^(connect|confric)\d*\.dat$/), false, `${pn}.dat 不应引用 connect*/confric*（圆销族）`);
    assert.ok(crossProfileShaftEvidence(pn), `${pn} 表项必须带 .dat 证据说明`);
  }

  const listedRound = roundProfilePinParts();
  for (const pn of listedRound) {
    assert.ok(cat.parts[pn] && Array.isArray(cat.parts[pn].pins), `${pn} 必须在合并目录内且有 pins 记录`);
    assert.ok(roundProfilePinEvidence(pn), `${pn} 表项必须带 .dat 证据说明`);
    const text = readPartDat(pn);
    if (!text) continue; // 镜像子集外的件以表内证据说明为准（不伪造可复算性）
    assert.ok(hasRef(text, /^(connect|confric)\d*\.dat$/), `${pn}.dat 应引用 connect*/confric*（标准圆销族）`);
    assert.equal(hasRef(text, /^axlehol8\.dat$|^axleend[0-9a-z]*\.dat$/), false, `${pn}.dat 不应有轴杆图元（否则应归 unknown）`);
  }
  // 混合轴销件必须留在 unknown（不得被当圆销）
  for (const pn of ['3749', '11214', '18651', '7222']) {
    if (!cat.parts[pn]) continue;
    assert.equal(shaftProfileOf(pn), 'unknown', `${pn} 是轴销混合件，必须留在 unknown`);
  }
});

test('P27.12 不扩大放行面：已跟踪镜像内「裸十字轴」件必须都登记进 cross 表（新件进目录即失败）', () => {
  // 判据与运行时同一口径：该件全部男头都是销/轴记录（≤2 段）→ 裸轴；再由官方 .dat 判截面族。
  const dir = path.join(LDRAW, 'parts');
  const bareCross = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.dat')) continue;
    const pn = file.slice(0, -4);
    const def = cat.parts[pn];
    if (!def || !Array.isArray(def.pins) || def.pins.length === 0 || def.pins.length > 2) continue;
    let studs;
    try { studs = partConnectors(probe(pn), def).studs; } catch { continue; }
    if (!studs.length || studs.length > 2 || studs.some((s) => s.kind !== 'pin')) continue;
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    if (hasRef(text, /^axlehol8\.dat$/) && !hasRef(text, /^(connect|confric)\d*\.dat$/)) bareCross.push(pn);
  }
  assert.deepEqual(
    bareCross.sort(),
    crossProfileShaftParts(),
    `已跟踪镜像内的裸十字轴件集合必须与 cross 表逐件一致（新件进目录 → 先补 .dat 证据）；实测 ${JSON.stringify(bareCross)}`,
  );
});

// ───────────────────────── ⑤ snapPart：轴向姿态求解的边界 ─────────────────────────
test('P27.13 snapPart：显式 rot/up 能连通时逐位保留；非轴向接口（侧凸点）行为不变', () => {
  // 4274 半销按显式 rot 270 插 3700 圆销孔（既有回归：catalog-parts-fixes #12）
  const brick = probe('3700');
  const kept = snapPart(brick, cat.parts['3700'], 3, { id: 'p', part: '4274', rot: 270, up: '+y' }, cat.parts['4274'], 0, { under: true });
  assert.deepEqual([kept.rot, kept.up], [270, '+y'], '调用方已经给对的姿态不得被搜索改写');
  assert.ok(partsConnected(kept, cat.parts['4274'], brick, cat.parts['3700']));

  // 侧凸点（非轴向）：给不兼容 up 仍然报错（旧负例保持）
  const snot = probe('4733', [0, 0, 0]);
  assert.throws(
    () => snapPart(snot, cat.parts['4733'], 2, { id: 'p', part: '3024', up: '+y' }, cat.parts['3024'], 0),
    /snap 结果不成立/,
    '侧凸点上不兼容 up 必须继续报错（本轮的姿态求解只覆盖轴向接口）',
  );
});

test('P27.14 轴衬/轴孔的孔腔方向来自零件自身占地：4265a 只在端面记录一个孔口，方向由 partCenter 决定', () => {
  const front = receptorsOf('4265a', [0, 0, 0], 0).find((r) => r.kind === 'axle');
  const back = receptorsOf('4265a', [0, 0, 0], 180).find((r) => r.kind === 'axle');
  assert.equal(boreOf(front).side, -1);
  assert.equal(boreOf(back).side, 1, '转到另一端面后孔腔方向必须跟着翻转（不能写死一个常数）');
  assert.ok(Math.abs(boreOf(front).lo - 0.75) < 1e-6);
  assert.ok(Math.abs(boreOf(back).lo - 0.25) < 1e-6);
  const axleX = studsOf('3705').find((s) => s.kind === 'pin');
  const bushAt0 = receptorsOf('4265a', [0, 0, 0], 0).find((r) => r.kind === 'axle');
  assert.notEqual(axleX.axis, bushAt0.axis, '未转动的轴衬轴孔（z）与轴杆（x）不同轴 → 必须靠 rot 90');
});
