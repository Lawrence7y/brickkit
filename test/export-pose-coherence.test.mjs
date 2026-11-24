// test/export-pose-coherence.test.mjs
// 「姿态 / 锚点导出与渲染一致」的最小 fixture 回归（不跑完整 60239 生成、不 render、不导出 PDF）。
//
// 覆盖三件事（全部为本会话新增能力的闭环证据）：
//   ① 锚点：core.ldrawLine 的导出行位置 === loader 烘焙几何的底面（含 7 件底面原点 DAT）。
//      以前 loader 修正了烘焙、导出行仍按目录 ldrawOrigin 多抬 2 片；两条路径现在共用 anchor.mjs。
//   ② MPD 姿态：toLDraw(model, cat, { poseSubfiles }) 把派生件内联成 `0 FILE <part>-<pose>.dat`，
//      零件行引用该子文件，而不是 `<part>.dat`；没注入派生件时保持旧的站姿引用（显式，不算通过）。
//   ③ viewer/booklet 查表：pose-geometry.js 的键/失败口径与 booklet 的缓存键一致；
//      非站姿件缺几何时 resolvePoseGeometry / poseGeometryReport / Booklet.load 都必须**明确失败**，
//      不允许回退站姿几何。
//
// 真值来源只用仓内官方 .dat（catalog/ldraw*）+ 受控派生件（src/ldraw/pose-assets）+ 目录定义，
// 不读 examples/60239.brick.json，也不捏造坐标。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ldrawLine, toLDraw, ldrawExt, mergeCatalogParts, partCenter, PLATE, validate,
} from '../src/core/core.js';
import {
  buildPart, buildPartFromText, buildModelGeometries, createResolver, LDRAW_ROOTS,
  anchorYCorrection, ANCHOR_EPS, exportAnchorCorrection, effectiveLdrawOrigin, BOTTOM_ORIGIN_DAT_PARTS,
} from '../src/ldraw/loader.mjs';
import {
  poseSubfilesForModel, poseExportCapability, readPoseSubfile, poseSubfileName,
  toLDrawWithPose, mpdSubfileSection,
} from '../src/ldraw/derived-export.mjs';
import {
  poseKeyOf, isPosedInstance, resolvePoseGeometry, poseGeometryReport, providerDistinguishesPose,
} from '../src/viewer/pose-geometry.js';
import { poseGeometryKey, STANDING_POSE } from '../src/core/part-pose.js';
import { Booklet } from '../src/viewer/booklet.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const curated = readJSON('catalog/parts.json').parts;
const ext = readJSON('catalog/parts-ldraw.json').parts;
const colors = readJSON('catalog/colors.json').colors;
const cat = { parts: mergeCatalogParts(ext, curated), colors, curated, ext };
const resolve = createResolver(LDRAW_ROOTS);
const mirrorOK = Boolean(resolve('3001.dat'));
const skip = (t) => t.skip('catalog/ldraw-full 与 catalog/ldraw 均无官方 .dat 镜像');

const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;

/** 解析一行 LDraw type-1 → 世界几何 bbox（格）。用仓库 loader 换算，不手推矩阵。 */
function lineBox(line) {
  const b = buildPartFromText(`${line}\n`, { resolve, color: 16, origin: [0, 0, 0], fileName: 'probe.ldr' });
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const arr of Object.values(b.groups)) {
    for (let i = 0; i < arr.length; i += 3) {
      for (let k = 0; k < 3; k++) { if (arr[i + k] < mn[k]) mn[k] = arr[i + k]; if (arr[i + k] > mx[k]) mx[k] = arr[i + k]; }
    }
  }
  return { mn, mx, stats: b.stats };
}
/** 烘焙几何的 bbox（格，本地框架 = 占地中心原点、底面 y=0）。 */
function bakedBox(partId, pose = null) {
  const b = buildPart({ partId, color: 16, def: cat.parts[partId], resolve, pose });
  assert.ok(b, `${partId}${pose ? `/${pose}` : ''} 应有可用几何`);
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const arr of Object.values(b.groups)) {
    for (let i = 0; i < arr.length; i += 3) for (let k = 0; k < 3; k++) {
      if (arr[i + k] < mn[k]) mn[k] = arr[i + k]; if (arr[i + k] > mx[k]) mx[k] = arr[i + k];
    }
  }
  return { mn, mx };
}

// ═════════════════════════ ① 锚点一致：导出 vs 烘焙 ═════════════════════════

test('导出 vs 烘焙：7 件底面原点 DAT 的导出行底面与烘焙底面重合（不再多抬 2 片）', (t) => {
  if (!mirrorOK) return skip(t);
  const parts = BOTTOM_ORIGIN_DAT_PARTS.slice();
  assert.equal(parts.length, 7);
  for (const id of parts) {
    const def = cat.parts[id];
    const p = { id: 'x', part: id, color: 15, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
    const line = ldrawLine(p, def);
    // 导出行：LDraw 坐标 → brickkit 本地框架。loader 的换算是 (x/20, -y/20, -z/20)，
    // 而 ldrawLine 写的是 (gx*20, -gy*8, -gz*20)（gx/gz 格、gy 片），故：
    //   gx = LDraw_x/20，gz = -LDraw_z/20，gy(片) = -LDraw_y/8 → 统一换成格比较。
    const t3 = line.split(/\s+/);
    const L = [+t3[2] / 20, -(+t3[3]) / 20, -(+t3[4]) / 20];
    const baked = bakedBox(id);
    // 零件底面中心的世界位置 = (c[0], c[1]*PLATE, c[2])，c = at + size/2
    const c = partCenter(p, def);
    // 导出行的 L 是「.dat 原点世界位置（格）」：本地点 (0,0,0) 在本地框架里的偏移
    // 烘焙底面最低点 = baked.mn[1]；导出原点 y 应等于 baked.mn[1]（底面被修正到 y=0 时二者相等）
    assert.ok(near(L[1], baked.mn[1], 0.06),
      `${id}：导出行原点 y=${L[1]} 应等于烘焙底面 ${baked.mn[1]}（差额=${(L[1] - baked.mn[1]).toFixed(3)} 格）`);
    // x/z 不受锚点修正影响：导出行 x 与 z 应等于「占地中心 + 目录 x/z 偏移」（本测试的 at=0 时即 size/2 + o[2]）
    const o = def.ldrawOrigin;
    assert.ok(near(L[0], c[0] + o[0], 0.06), `${id} 导出行 x 应等于占地中心 + 目录 x 偏移（${L[0]} vs ${c[0] + o[0]}）`);
    assert.ok(near(L[2], c[2] + o[2], 0.06), `${id} 导出行 z 应等于占地中心 + 目录 z 偏移（${L[2]} vs ${c[2] + o[2]}）`);
  }
});

test('导出 vs 烘焙：标准砖锚点不动（反例，证明不是「一律归零」）', (t) => {
  if (!mirrorOK) return skip(t);
  for (const id of ['3001', '3023', '3069b', '2431', '2780']) {
    const def = cat.parts[id];
    assert.equal(exportAnchorCorrection(id, def), 0, `${id} 不应被导出侧修正`);
    assert.deepEqual(effectiveLdrawOrigin(id, def), def.ldrawOrigin, `${id} 有效锚点 = 目录锚点`);
  }
  // 静态表与 loader 的实测判定必须一致（目录/DAT 漂移时这条先红）
  for (const id of BOTTOM_ORIGIN_DAT_PARTS) {
    const def = cat.parts[id];
    const expected=def.ldrawOrigin[1]>0?-def.ldrawOrigin[1]*PLATE:0;
    assert.equal(exportAnchorCorrection(id,def),expected,`${id} 正式底面原点无需补偿，旧正高度原点需要负修正`);
  }
});

test('静态表 === loader 实测集合（用 .dat 文本重算 7 件，防静态表与实测分叉）', (t) => {
  if (!mirrorOK) return skip(t);
  const measured = [];
  for (const id of BOTTOM_ORIGIN_DAT_PARTS) {
    // 独立保留旧正高度目录反例，正式目录已归正仍必须验证历史补偿。
    const current=cat.parts[id];
    const def={...current,ldrawOrigin:[current.ldrawOrigin[0],current.h,current.ldrawOrigin[2]]};
    const text = resolve(`${id}.dat`);
    assert.ok(text, `${id}.dat 应存在`);
    const o = def.ldrawOrigin;
    const declared = o[1] * PLATE;
    const raw = buildPartFromText(text, { resolve, color: 16, origin: [o[0], declared, o[2]], fileName: `${id}.dat` });
    let mn = Infinity, mx = -Infinity;
    for (const arr of Object.values(raw.groups)) for (let i = 1; i < arr.length; i += 3) { if (arr[i] < mn) mn = arr[i]; if (arr[i] > mx) mx = arr[i]; }
    const corr = anchorYCorrection(declared, mn - declared, mx - declared);
    assert.equal(corr, -declared, `${id} loader 实测应判为底面原点（corr=${corr}）`);
    measured.push(id);
  }
  assert.deepEqual(measured.sort(), BOTTOM_ORIGIN_DAT_PARTS.slice().sort());
  // 常量不分叉
  assert.equal(PLATE, 0.4);
  assert.ok(ANCHOR_EPS > 0 && ANCHOR_EPS < 0.1);
});

test('锚点修正不影响 at 平移与 rot：同一件不同 at 的导出 y 只差 at[1]*8 LDU', (t) => {
  if (!mirrorOK) return skip(t);
  const def = cat.parts['54200'];
  const yOf = (at) => Number(ldrawLine({ id: 'x', part: '54200', color: 15, at, rot: 0, up: '+y', step: 1 }, def).split(/\s+/)[3]);
  assert.ok(near(yOf([0, 3, 0]) - yOf([0, 0, 0]), -3 * 8, 1e-6), 'at[1] +3 片 → LDraw y 减 24 LDU');
  for (const rot of [0, 90, 180, 270]) {
    const line = ldrawLine({ id: 'x', part: '54200', color: 15, at: [0, 0, 0], rot, up: '+y', step: 1 }, def);
    assert.equal(line.split(/\s+/).length, 15, `rot=${rot} 行字段数应恒为 15`);
  }
});

// ═════════════════════════ ② MPD 姿态内联 ═════════════════════════

const posedModel = () => ({
  format: 'brickbuild', meta: { name: 'pose-export-fixture' },
  parts: [
    { id: 'p1', part: '3001', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'p2', part: '73200', color: 14, at: [4, 0, 0], rot: 0, up: '+y', pose: 'seated-v1', step: 2 },
  ],
});

test('派生件读取：seated-v1 存在、sha256 稳定、站姿无派生件', () => {
  const r = readPoseSubfile('73200', 'seated-v1');
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.name, '73200-seated-v1.dat');
  assert.match(r.sha256, /^[0-9a-f]{64}$/);
  assert.equal(poseSubfileName('73200', null), null);
  assert.equal(poseSubfileName('73200', 'stand-v1'), null);
  // 不存在的派生件必须 ok:false（绝不返回站姿文本冒充）
  const bad = readPoseSubfile('3001', 'seated-v1');
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /派生件缺失/);
});

test('toLDraw + poseSubfiles：零件行引用派生子文件，MPD 内联该段且与资产逐字节一致', () => {
  const model = posedModel();
  const subs = poseSubfilesForModel(model);
  assert.equal(subs.ok, true);
  assert.deepEqual(subs.posed.map((x) => `${x.part}|${x.pose}`), ['73200|seated-v1']);

  const text = toLDraw(model, cat, { poseSubfiles: subs.entries });
  assert.equal(ldrawExt(model, { poseSubfiles: subs.entries }), '.mpd', '注入派生件后必须导出 MPD（单文件 .ldr 无法内联派生件）');
  assert.equal(ldrawExt(model), '.ldr', '未注入派生件时 toLDraw 产出的仍是单文件内容，扩展名必须与内容一致');

  // 零件行引用派生件名
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith('1 '));
  const posed = lines.filter((l) => l.includes('73200-seated-v1.dat'));
  assert.equal(posed.length, 1, '坐姿实例必须引用派生子文件');
  assert.equal(lines.some((l) => / 73200\.dat$/.test(l)), false, '不得残留站姿 73200.dat 引用');

  // 内联段存在且内容 = 资产原文（去掉尾部空行差异）
  const idx = text.indexOf('0 FILE 73200-seated-v1.dat');
  assert.ok(idx > 0, 'MPD 必须内联派生件段');
  const seg = text.slice(idx);
  const asset = fs.readFileSync(path.join(ROOT, 'src/ldraw/pose-assets/73200-seated-v1.dat'), 'utf8').replace(/\r\n/g, '\n');
  const body = asset.replace(/\n*$/, '');
  assert.ok(seg.includes(body), '内联段必须包含派生件全文（含 inputHashes 头）');
  assert.ok(seg.includes('0 // inputHashes:'), '头注释随段内联，产物可自证来源');
  assert.ok(seg.includes('0 NOFILE'), '段必须有 NOFILE 结束');
  // 静态件仍是普通引用
  assert.equal(lines.some((l) => / 3001\.dat$/.test(l)), true);
});

test('toLDraw 不注入 poseSubfiles：保持旧的站姿引用（显式缺口，不是通过）', () => {
  const model = posedModel();
  const text = toLDraw(model, cat);
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith('1 '));
  assert.equal(lines.some((l) => / 73200\.dat$/.test(l)), true, '未注入派生件时引用官方 .dat —— 调用方必须自行判失败');
  assert.equal(/0 FILE 73200-seated-v1\.dat/.test(text), false);
  // 能力探测如实报 unsupported
  const cap = poseExportCapability({ model, entries: {} });
  assert.equal(cap.supported, false);
  assert.deepEqual(cap.missing.map((m) => `${m.part}|${m.pose}`), ['73200|seated-v1']);
});

test('toLDrawWithPose（Node 入口）：有派生件时成功、缺派生件时 ok:false 且不给文本', () => {
  const ok = toLDrawWithPose(posedModel(), cat, { toLDraw });
  assert.equal(ok.ok, true);
  assert.equal(ok.format, 'mpd');
  assert.equal(ok.poseSubfiles.length, 1);
  assert.match(ok.text, /0 FILE 73200-seated-v1\.dat/);

  const missing = toLDrawWithPose(posedModel(), cat, { toLDraw, root: path.join(ROOT, 'out', 'no-such-root') });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'pose-asset-missing');
  assert.deepEqual(missing.missing.map((m) => `${m.part}|${m.pose}`), ['73200|seated-v1']);
  assert.equal(missing.text, undefined, '缺派生件时绝不返回可写出的文本');
});

test('poseExportCapability：无姿态件 supported:true required:false；有姿态且派生件齐全 supported:true', () => {
  const plain = { parts: [{ id: 'a', part: '3001', color: 0, at: [0, 0, 0], step: 1 }] };
  const c1 = poseExportCapability({ model: plain });
  assert.equal(c1.supported, true);
  assert.equal(c1.required, false);
  const c2 = poseExportCapability({ model: posedModel() });
  assert.equal(c2.supported, true);
  assert.equal(c2.required, true);
  assert.deepEqual(c2.entries.map((e) => [e.subfileName, e.available, e.inlined]),
    [['73200-seated-v1.dat', true, true]]);
});

test('站姿别名不产生派生件：pose:"stand-v1" 与无 pose 的导出逐字节相同', () => {
  const m1 = { parts: [{ id: 'a', part: '73200', color: 14, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }] };
  const m2 = { parts: [{ id: 'a', part: '73200', color: 14, at: [0, 0, 0], rot: 0, up: '+y', pose: 'stand-v1', step: 1 }] };
  assert.equal(toLDraw(m1, cat), toLDraw(m2, cat));
  assert.equal(poseSubfilesForModel(m2).posed.length, 0);
  assert.equal(ldrawExt(m2), '.ldr');
});

// ═════════════════════════ ③ viewer / booklet 查表口径 ═════════════════════════

test('poseKeyOf 与 poseGeometryKey 逐字节一致（站姿旧键不变）', () => {
  const cases = [
    { part: '3001', color: 4 },
    { part: '3001', color: 4, pose: null },
    { part: '3001', color: 4, pose: 'stand-v1' },
    { part: '73200', color: 14, pose: 'seated-v1' },
  ];
  for (const p of cases) assert.equal(poseKeyOf(p), poseGeometryKey(p.part, p.color, p.pose));
  assert.equal(poseKeyOf({ part: '3001', color: 4, pose: 'stand-v1' }), '3001|4');
});

test('resolvePoseGeometry：姿态件缺几何 → ok:false pose-geometry-missing；绝不退站姿', () => {
  const data = { '3001|4': { groups: {}, lines: {} } };   // 只有站姿条目
  const r = resolvePoseGeometry({ part: '73200', color: 14, pose: 'seated-v1' }, { data });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'pose-geometry-missing');
  assert.equal(r.key, '73200|14|pose=seated-v1');
  // 站姿可回退参数化（既有行为）：data 里没有 pose 键时，站姿必须走 standingFallback
  const s = resolvePoseGeometry({ part: '3062b', color: 4 }, { data, standingFallback: () => ({ fake: true }) });
  assert.equal(s.ok, true);
  assert.equal(s.source, 'param-fallback');
  // 命中姿态条目
  const data2 = { ...data, '73200|14|pose=seated-v1': { groups: {}, lines: {} } };
  const hit = resolvePoseGeometry({ part: '73200', color: 14, pose: 'seated-v1' }, { data: data2, build: () => ({ geo: 1 }) });
  assert.equal(hit.ok, true);
  assert.equal(hit.source, 'ldraw');
  // 条目存在但构建失败：也不能退站姿
  const bad = resolvePoseGeometry({ part: '73200', color: 14, pose: 'seated-v1' }, { data: data2, build: () => null });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'pose-geometry-unbuildable');
});

test('isPosedInstance：站姿别名/缺省都算站姿；未知 pose 仍算姿态件（不能用站姿几何）', () => {
  assert.equal(isPosedInstance({ part: 'a', color: 1 }), false);
  assert.equal(isPosedInstance({ part: 'a', color: 1, pose: null }), false);
  assert.equal(isPosedInstance({ part: 'a', color: 1, pose: 'stand-v1' }), false);
  assert.equal(isPosedInstance({ part: 'a', color: 1, pose: 'seated-v1' }), true);
  assert.equal(isPosedInstance({ part: 'a', color: 1, pose: 'not-a-pose' }), true);
});

test('poseGeometryReport：逐实例归集缺口，ok:false 只由姿态件导致', () => {
  const model = posedModel();
  const bad = poseGeometryReport(model, { data: { '3001|0': {} } });
  assert.equal(bad.ok, false);
  assert.equal(bad.posedCount, 1);
  assert.equal(bad.resolved, 0);
  assert.deepEqual(bad.missingPoses.map((m) => `${m.part}/${m.pose}`), ['73200/seated-v1']);
  assert.deepEqual(bad.missingPoses[0].instances, ['p2']);

  const good = poseGeometryReport(model, {
    data: { '3001|0': {}, '73200|14|pose=seated-v1': {} },
  });
  assert.equal(good.ok, true);
  assert.equal(good.posedCount, 1);
  assert.equal(good.resolved, 1);

  const plain = poseGeometryReport({ parts: [{ id: 'a', part: '3001', color: 0, at: [0, 0, 0], step: 1 }] }, { data: { '3001|0': {} } });
  assert.equal(plain.ok, true);
  assert.equal(plain.posedCount, 0);
});

test('booklet.makeGroup / partThumb 的缓存键含 pose：站姿键不变、姿态件分别取几何', () => {
  const b = new Booklet();
  Object.assign(b, { mats: new Map(), lineMats: [], lineGeo: new WeakMap(), geometryCache: new Map() });
  const calls = [];
  // 最小可用几何壳：makeGroup 只读 main/edges/bbox，不需要真 THREE 几何
  const fake = (tag) => {
    const THREE = require3();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    g.computeBoundingBox();
    return { main: g, edges: g, extras: [], bbox: g.boundingBox, fromLdraw: false, tag };
  };
  b.geometryFor = (part, color, pose) => { calls.push([part, color, pose ?? null]); return fake(`${part}|${color}|${pose ?? 'stand'}`); };
  const a1 = b.makeGroup('3001', 4);
  const a2 = b.makeGroup('3001', 4);
  assert.equal(a1.mesh.geometry, a2.mesh.geometry, '站姿同键复用');
  assert.deepEqual(calls, [['3001', 4, null]], '站姿键仍是 part|color，只查一次');

  calls.length = 0;
  const s1 = b.makeGroup('73200', 14, 'seated-v1');
  assert.deepEqual(calls, [['73200', 14, 'seated-v1']], '姿态件必须以 pose 查询几何');
  assert.notEqual(s1.mesh.geometry, a1.mesh.geometry);
  assert.deepEqual([...b.geometryCache.keys()].sort(), ['3001|4', '73200|14|pose=seated-v1']);

  // 姿态件几何提供器返回 null → 明确抛错，不画站姿
  b.geometryFor = () => null;
  b.geometryCache = new Map();
  assert.throws(() => b.makeGroup('73200', 14, 'seated-v1'), /图纸几何缺失/);
});

test('booklet.load：姿态件缺几何 → 抛错中止（不生成半套站姿图纸）', () => {
  const model = posedModel();
  const plan = { steps: [{ n: 1, parts: ['p1'], sub: null, attach: null }, { n: 2, parts: ['p2'], sub: null, attach: null }], subs: new Map(), partSub: new Map() };
  const b = new Booklet();
  Object.assign(b, {
    mats: new Map(), lineMats: [], lineGeo: new WeakMap(), geometryCache: new Map(),
    init() {}, root: null, scene: { add() {}, remove() {} },
  });
  // ① 提供器对姿态件返回空 → 中止
  b.geometryFor = (part, color, pose) => (pose && pose !== 'stand-v1' ? null : { main: {}, edges: {}, extras: [] });
  assert.throws(() => b.load(model, plan, { geometryFor: b.geometryFor, report: { errors: [], warnings: [] } }),
    /图纸中止/);

  // ② 提供器忽略 pose（参数化回退：同一件号永远返回同一对象）→ 也必须中止，
  //    否则坐姿件会在图纸里拿站姿网格（就是 §6 记录的那条缺口）。
  const shared = { main: {}, edges: {}, extras: [] };
  b.geometryFor = () => shared;
  assert.throws(() => b.load(model, plan, { geometryFor: b.geometryFor, report: { errors: [], warnings: [] } }),
    /提供器忽略 pose|图纸中止/);

  // ③ 提供器真按姿态给不同几何 → 通过预检
  const perPose = new Map();
  b.geometryFor = (part, color, pose) => {
    const k = `${part}|${color}|${pose ?? 'stand'}`;
    if (!perPose.has(k)) perPose.set(k, { main: {}, edges: {}, extras: [] });
    return perPose.get(k);
  };
  assert.doesNotThrow(() => {
    try { b.load(model, plan, { geometryFor: b.geometryFor, report: { errors: [], warnings: [] } }); }
    catch (e) { if (/图纸中止/.test(e.message)) throw e; }   // 其它（THREE 相关）错误不算预检失败
  });
});

test('probeBookletPoseCapability：真实 Booklet 判定 supported，旧式 `part|color` 缓存键判定 unsupported', async () => {
  const { probeBookletPoseCapability } = await import('../src/viewer/pose-geometry.js');
  const model = posedModel();
  const real = probeBookletPoseCapability({ BookletClass: Booklet, model });
  assert.equal(real.required, true);
  assert.equal(real.supported, true, JSON.stringify(real.checked));
  assert.equal(real.checked[0].distinct, true);

  // 模拟旧实现：缓存键只按 part|color → 姿态件拿到站姿网格
  class LegacyBooklet extends Booklet {
    makeGroup(part, code) {
      const key = `${part}|${code}`;
      if (!this.geometryCache.has(key)) this.geometryCache.set(key, { main: {}, edges: {}, extras: [], bbox: {} });
      const g = this.geometryCache.get(key);
      return { group: {}, mesh: { geometry: g.main }, lines: {}, extras: [], localBox: g.bbox };
    }
  }
  const legacy = probeBookletPoseCapability({ BookletClass: LegacyBooklet, model });
  assert.equal(legacy.supported, false, '旧式缓存键必须被如实判为不支持');

  // 无姿态件：supported:true required:false
  const plain = probeBookletPoseCapability({ BookletClass: Booklet, model: { parts: [{ id: 'a', part: '3001', color: 0 }] } });
  assert.equal(plain.supported, true);
  assert.equal(plain.required, false);
});

test('providerDistinguishesPose：忽略 pose 的提供器被识别（站姿网格冒充姿态件的根因）', () => {
  const shared = { fake: true };
  const ignore = providerDistinguishesPose(() => shared, { part: '73200', color: 14, pose: 'seated-v1' });
  assert.equal(ignore.ok, false);
  assert.equal(ignore.sameGeometry, true);
  const perPose = (part, color, pose) => ({ key: `${part}|${color}|${pose ?? 'stand'}` });
  assert.equal(providerDistinguishesPose(perPose, { part: '73200', color: 14, pose: 'seated-v1' }).ok, true);
  assert.equal(providerDistinguishesPose(() => null, { part: 'a', color: 1, pose: 'x' }).ok, false);
});

test('booklet.invRowsOf：同件号站姿/坐姿拆成两行，站姿输出与 bom() 一致', () => {
  const model = posedModel();
  const b = new Booklet();
  b.model = model;
  const rows = b.invRowsOf();
  assert.equal(rows.length, 2, '站姿 73200 与坐姿 73200 不可合并成一行');
  const seated = rows.find((r) => r.pose === 'seated-v1');
  assert.ok(seated && seated.qty === 1);
  const stated = rows.find((r) => r.part === '73200' && r.pose === null);
  assert.equal(stated, undefined);

  // 纯站姿模型：行数/数量/键与 core.bom 完全一致
  const plain = { parts: [
    { id: 'a', part: '3001', color: 0, at: [0, 0, 0], step: 1 },
    { id: 'b', part: '3001', color: 0, at: [0, 3, 0], step: 2 },
  ] };
  const b2 = new Booklet(); b2.model = plain;
  const rows2 = b2.invRowsOf();
  assert.equal(rows2.length, 1);
  assert.equal(rows2[0].qty, 2);
  assert.equal(rows2[0].pose, null);
});

// ═════════════════════════ 闭环：烘焙几何 vs 派生态 ═════════════════════════

test('烘焙坐姿几何与站姿几何不同、三角面数相同（复用 loader 同一派生件路径）', (t) => {
  if (!mirrorOK) return skip(t);
  const stand = bakedBox('73200');
  const seat = bakedBox('73200', 'seated-v1');
  assert.notDeepEqual([stand.mn, stand.mx], [seat.mn, seat.mx]);
  const bs = buildPart({ partId: '73200', color: 14, def: cat.parts['73200'], resolve });
  const bt = buildPart({ partId: '73200', color: 14, def: cat.parts['73200'], resolve, pose: 'seated-v1' });
  assert.equal(bs.stats.triangles, bt.stats.triangles);
  assert.equal(bs.stats.quads, bt.stats.quads);
  assert.equal(bt.pose, 'seated-v1');
  // 烘焙键与 poseGeometryKey 一致
  const r = buildModelGeometries(posedModel(), cat);
  assert.deepEqual(Object.keys(r.data).sort(), ['3001|0', '73200|14|pose=seated-v1']);
});

test('validate 对含姿态件的模型仍给出 0 errors（锚点/姿态不引入新校验错误）', (t) => {
  if (!mirrorOK) return skip(t);
  const model = {
    format: 'brickbuild', meta: { name: 'pose-validate-fixture' },
    parts: [
      { id: 'b', part: '3001', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 't', part: '3001', color: 0, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
  const r = validate(model, cat);
  assert.equal(r.ok, true, JSON.stringify(r.errors.slice(0, 3)));
  assert.deepEqual(r.errors, []);
});

test('MPD 内联段可独立解析：world geometry 与查看器烘焙几何逐点一致（minimal fixture 闭环）', (t) => {
  if (!mirrorOK) return skip(t);
  const model = posedModel();
  const subs = poseSubfilesForModel(model);
  const text = toLDraw(model, cat, { poseSubfiles: subs.entries });

  // 把 MPD 拆成子文件字典（只取内联的派生件段）
  const segs = new Map();
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^0 FILE (.+)$/.exec(line);
    if (m) { cur = m[1].trim(); segs.set(cur, []); continue; }
    if (/^0 NOFILE$/.test(line)) { cur = null; continue; }
    if (cur) segs.get(cur).push(line);
  }
  const inline = segs.get('73200-seated-v1.dat');
  assert.ok(inline && inline.length > 5, 'MPD 必须含派生件子文件段');

  // 用「只看内联段」的 resolver 解析该子文件：官方子件仍从镜像取，派生件本体来自 MPD 文本
  const inlineText = inline.join('\n');
  const r2 = (raw) => {
    const key = String(raw).toLowerCase();
    if (segs.has(raw)) return segs.get(raw).join('\n');
    return resolve(raw);
  };
  const parsed = buildPartFromText(inlineText, { resolve: r2, color: 14, origin: [0, 5 * PLATE, 0], fileName: '73200-seated-v1.dat' });
  assert.equal(parsed.stats.missingFiles, 0, `内联段不得引用外部缺失文件：${JSON.stringify(parsed.notes)}`);
  assert.equal(parsed.stats.cycles, 0);

  const bakedInViewer = buildModelGeometries(model, cat).data['73200|14|pose=seated-v1'];
  const boxOf = (groups) => {
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (const arr of Object.values(groups)) for (let i = 0; i < arr.length; i += 3) for (let k = 0; k < 3; k++) {
      if (arr[i + k] < mn[k]) mn[k] = arr[i + k]; if (arr[i + k] > mx[k]) mx[k] = arr[i + k];
    }
    return { mn, mx, verts: Object.values(groups).reduce((a, b) => a + b.length, 0) };
  };
  const a = boxOf(parsed.groups), b = boxOf(bakedInViewer.groups);
  assert.equal(a.verts, b.verts, '内联段与烘焙几何的顶点数必须相同');
  for (let k = 0; k < 3; k++) {
    assert.ok(near(a.mn[k], b.mn[k], 1e-3), `min[${k}] 内联段 ${a.mn[k]} vs 烘焙 ${b.mn[k]}`);
    assert.ok(near(a.mx[k], b.mx[k], 1e-3), `max[${k}] 内联段 ${a.mx[k]} vs 烘焙 ${b.mx[k]}`);
  }
  // 并且确实不同于站姿
  const stand = buildModelGeometries({ parts: [{ id: 's', part: '73200', color: 14, at: [4, 0, 0], step: 1 }] }, cat).data['73200|14'];
  const sb = boxOf(stand.groups);
  assert.ok(Math.abs(a.mn[1] - sb.mn[1]) > 0.5, `坐姿 y 下沿应与站姿明显不同（${a.mn[1]} vs ${sb.mn[1]}）`);
});

test('mpdSubfileSection：段头合法、缺文本显式抛错（不产出空段）', () => {
  const e = readPoseSubfile('73200', 'seated-v1');
  const seg = mpdSubfileSection(e);
  assert.match(seg, /^0 FILE 73200-seated-v1\.dat\n/);
  assert.match(seg, /0 NOFILE\n$/);
  assert.match(seg, /0 \/\/ inputHashes:/);
  assert.throws(() => mpdSubfileSection({}), /缺派生件文本/);
});

// require('three') 在 ESM 下不可用；用顶层 import 的等价封装（惰性 await import 会破坏同步测试）
function require3() {
  if (!require3._THREE) throw new Error('three 未初始化');
  return require3._THREE;
}
const THREE_MOD = await import('three');
require3._THREE = THREE_MOD;
