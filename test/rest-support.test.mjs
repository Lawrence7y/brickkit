// test/rest-support.test.mjs — 重力搁置（restSupports）最小可信实现的**定向**测试。
//
// 对应交付：src/core/rest-support.js（独立纯函数）+ src/core/core.js 注入。
// 设计依据：docs/60239-seated-minifig-plan.md（本实现**不照抄**其「无向边」漏洞：
//   §3.1 只向 supportAdj 加无向 (part,on) 边、只查 id 存在；本实现把方向 / 步骤 /
//   承重方接地（baseAdj 可达，rest 边之间不互相洗白）/ 零穿透 / 零未接凸点侵入 /
//   非退化接触面 / 重心稳定性全部做成硬前置）。
//
// 测试口径：只用本会话实读的目录与引擎原语造最小模型；不修改 60239 模型、不动
// 坐姿姿态、不改 partBoxes / 连接器 / 物理审计阈值 / 目录 / 模型 / 既有断言。
// 每条断言的几何都在本文件里就地算 partBoxes 复核，不手写结论坐标。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  mergeCatalogParts, validate, partBoxes, partConnectors, partsConnected,
  boxesCollide, studIntrusionFindings,
} from '../src/core/core.js';
import { applyRestSupports, computeContact } from '../src/core/rest-support.js';

const rd = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const EXT = rd('catalog/parts-ldraw.json').parts;
const CUR = rd('catalog/parts.json').parts;
const PACK = rd('catalog/ldraw-pack.json');
const COLORS = rd('catalog/colors.json').colors;
const cat = () => ({
  parts: mergeCatalogParts(EXT, CUR, {
    datumOf: (id) => (Number.isFinite(PACK.datum?.[id]) ? PACK.datum[id] : null),
    frameOf: (id) => PACK.frame?.[id] || null,
  }),
  colors: COLORS, curated: CUR, ext: EXT,
});

const P = (id, part, at, rot = 0, step = 1) => ({ id, part, at, rot, up: '+y', step, color: 0 });
const M = (parts, restSupports, extra = {}) => ({
  format: 'brickbuild', version: '0.2', meta: { name: 'rest-support', front: '+z' },
  parts,
  ...(restSupports !== undefined ? { restSupports } : {}),
  ...extra,
});
const codes = (r, field = 'errors') => r[field].map((e) => e.code);

// 正例基准：4162 光板（无顶凸点，8×1，rot90 → x0..1 z0..8，顶 y=1）接地，
// 3024 小板（1×1，底 y=1）搁在 z=3 的一段上。实测（本会话 partBoxes）：
//   on 顶 y1=1 == part 底 y0=1，patch=[0,1,3,4] 非退化，零穿模、零凸点侵入、
//   partsConnected=false、承托簇 CoM [0.5,3.5] 落在支撑凸包内（裕度 0.5）。
const positive = (rest = [{ id: 's1', part: 'rest', on: 'seat', face: '+y' }]) => M([
  P('seat', '4162', [0, 0, 0], 90, 1),
  P('rest', '3024', [0, 1, 3], 0, 2),
], rest);

// ───────────────────── 0. 未声明时既有行为不变 ─────────────────────
test('RS-00 不声明 restSupports：floating 照报，stats 不出现任何 rest 字段（逐字节兼容）', () => {
  // 必须真正**不带** restSupports 键（不能用 default 参数，否则会拿到默认声明）。
  const m = M([
    P('seat', '4162', [0, 0, 0], 90, 1),
    P('rest', '3024', [0, 1, 3], 0, 2),
  ], undefined);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('floating'), '未声明时必须仍报悬空');
  for (const k of ['restSupports', 'restSupportsDeclared', 'restSupportsUncertain', 'restSupportsRejected']) {
    assert.equal(k in r.stats, false, `stats.${k} 未声明时不得出现`);
  }
  assert.equal(r.info.some((i) => i.code.startsWith('rest-support')), false, '未声明时不得有 rest-support info');
});

test('RS-00b 声明空数组 []：等同未声明的支撑结论，且 stats 明确登记 0', () => {
  const r = validate(positive([]), cat());
  assert.ok(codes(r).includes('floating'));
  assert.equal(r.stats.restSupportsDeclared, 0);
  assert.equal(r.stats.restSupports, 0);
});

test('RS-gate：只靠重力支撑的两件不能通过子模型/严格装配的扣合验收', () => {
  const c = cat();
  const resting = positive();
  const scene = validate(resting, c);
  assert.equal(scene.ok, true, '普通场景仍允许合法搁置');
  assert.equal(scene.stats.connectedComponents, 1);
  assert.equal(scene.stats.clutchConnectedComponents, 2);
  assert.equal(scene.stats.rigidConnectedComponents, 2);

  assert.ok(codes(validate(resting, c, { submodel: true })).includes('submodel-disconnected'));
  assert.ok(codes(validate(resting, c, { strictAssembly: true })).includes('scattered-parts-tray'));

  const snapped = validate(M([
    P('base', '3024', [0, 0, 0]),
    P('upper', '3024', [0, 1, 0], 0, 2),
  ]), c, { submodel: true, strictAssembly: true });
  assert.equal(snapped.ok, true, JSON.stringify(snapped.errors));
  assert.equal(snapped.stats.clutchConnectedComponents, 1);
  assert.equal(snapped.stats.rigidConnectedComponents, 1);
});

// ───────────────────── 1. 正例：声明不自动生效，逐项验过才生效 ─────────────────────
test('RS-01 合法搁置：floating 消失，info 标「搁置非扣合非刚性」、provenStable，stats 计数', () => {
  const r = validate(positive(), cat());
  assert.equal(r.ok, true, '正例必须 0 error：' + JSON.stringify(r.errors));
  assert.equal(codes(r).includes('floating'), false, '支撑图补上最后一跳后不应再悬空');
  const info = r.info.find((i) => i.code === 'rest-support');
  assert.ok(info, '必须留痕 rest-support info');
  assert.equal(info.clutch, false, '必须明确非扣合');
  assert.equal(info.rigid, false, '必须明确非刚性');
  assert.equal(info.rest, true, '必须标为重力搁置');
  assert.equal(info.provenStable, true, '正例必须能证明稳定');
  assert.deepEqual(info.patch, [0, 1, 3, 4], 'patch 必须是从真实盒求出的非退化支撑面');
  assert.equal(info.planeY, 1, 'planeY 必须是实测接触层');
  assert.ok(Array.isArray(info.supportHull) && info.supportHull.length >= 3, '必须给出支撑多边形凸包');
  assert.ok(Array.isArray(info.com) && info.com.length === 2, '必须给出承托组件重心水平投影');
  assert.equal(r.stats.restSupports, 1);
  assert.equal(r.stats.restSupportsUncertain, 0);
  assert.equal(r.stats.restSupportsRejected, 0);
  assert.equal(r.stats.connectedComponents, 1, '搁置后两块并在同一支撑连通块');
});

test('RS-02 不伪造扣合：partsConnected / adj / studPairCount / rigidAdj 口径不变', () => {
  const c = cat();
  const seat = { id: 'seat', part: '4162', at: [0, 0, 0], rot: 90, up: '+y' };
  const rest = { id: 'rest', part: '3024', at: [0, 1, 3], rot: 0, up: '+y' };
  const dSeat = c.parts['4162'], dRest = c.parts['3024'];
  // 引擎连接器判据：这对光板↔小板没有任何凸点↔底孔配对
  assert.equal(partsConnected(seat, dSeat, rest, dRest, partConnectors(seat, dSeat), partConnectors(rest, dRest)), false,
    'restSupports 不得让 partsConnected 认为扣上了');

  const r = validate(positive(), c, { seamAudit: true, motionAudit: true });
  // 危险悬臂 / 凸点侵入 / 机构互撞：restSupports 不进 adj/studPairCount，这些审计看到的拓扑不变
  assert.equal(codes(r, 'warnings').includes('cantilever-single-stud'), false, '不得凭空造出/抹掉悬臂');
  assert.equal(codes(r).includes('overlap'), false);
  assert.equal(codes(r, 'warnings').includes('stud-intrusion'), false);
  // partsConnected 仍为 false 的直接证明：把 rest 当成 illegalLinks 的对立面——
  // 这里用 validate 的「已扣合」拒绝码反证：若真扣合，声明会被 rest-support-already-clutched 拒绝。
  assert.equal(codes(r).includes('rest-support-already-clutched'), false, '本对确实未扣合，声明才被接受');
});

test('RS-03 危险悬臂负例仍检出：在灯笼缺陷 fixture 上附加一条无关 rest 声明，cantilever 计数不变', () => {
  const c = cat();
  const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const fixture = 'examples/fixtures/lantern.v10.seam-defects.brick.json';
  const base = readJSON(fixture);
  const withRest = { ...base, restSupports: [{ id: 'noop', part: base.parts[0].id, on: base.parts[0].id, face: '+y' }] };
  const r0 = validate(base, c, { seamAudit: true });
  // noop 声明指向自身，应被 rest-support-format 拒绝；cantilever 审计不受影响
  const r1 = validate(withRest, c, { seamAudit: true });
  const n0 = r0.warnings.filter((w) => w.code === 'cantilever-single-stud').length;
  const n1 = r1.warnings.filter((w) => w.code === 'cantilever-single-stud').length;
  assert.ok(n0 > 0, 'fixture 本身必须检出危险悬臂（基线）');
  assert.equal(n1, n0, '附加 rest 声明后 cantilever-single-stud 计数必须逐条不变');
  assert.ok(codes(r1).includes('rest-support-format'), '自指向的畸形声明必须报错');
});

// ───────────────────── 2. 接触面来自真实盒顶底（非退化 patch） ─────────────────────
test('RS-04 computeContact：真实盒求 planeY/patch；点 / 线接触无合法 patch', () => {
  const c = cat();
  const tile = P('t', '4162', [0, 0, 0], 90, 1);          // x0..1, z0..8, y0..1
  const tBox = partBoxes(tile, c.parts['4162']);
  // 面接触：小板落在 z=3 段
  const face = computeContact(tBox, partBoxes(P('p', '3024', [0, 1, 3], 0, 2), c.parts['3024']));
  assert.equal(face.ok, true);
  assert.deepEqual(face.patch, [0, 1, 3, 4]);
  assert.equal(face.planeY, 1);
  assert.ok(face.hull.length >= 3, '支撑多边形必须是 2D 凸包');
  // 点接触：小板只在一个角碰到（x 贴边 1..2 与 x0..1 只在 x=1，z 贴边 8..9 与 z0..8 只在 z=8）
  const point = computeContact(tBox, partBoxes(P('p', '3024', [1, 1, 8], 0, 2), c.parts['3024']));
  assert.equal(point.ok, false, '点接触不得算承重面');
  assert.equal(point.reason, 'no-face-contact');
  // 线接触：小板沿 x 贴边（x=1 面相邻），z 在范围内 → 只有一条线重叠
  const line = computeContact(tBox, partBoxes(P('p', '3024', [1, 1, 3], 0, 2), c.parts['3024']));
  assert.equal(line.ok, false, '线接触不得算承重面');
});

test('RS-05 侧面相贴（同层 x 相邻）不算承重面 → no-face-contact，floating 保留', () => {
  const m = M([
    P('seat', '4162', [0, 0, 0], 90, 1),   // x0..1 z0..8 y0..1（接地）
    P('rest', '3024', [1, 1, 3], 0, 2),    // x1..2 z3..4 y1..2，仅 x=1 侧面贴住 seat 的角
  ], [{ id: 's', part: 'rest', on: 'seat', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('rest-support-no-face-contact'), '侧面相贴必须被拒绝');
  assert.ok(codes(r).includes('floating'), 'rest 边未生效，悬空照报');
  assert.equal(r.stats.restSupports, 0);
});

test('RS-06 点 / 线接触声明 → no-face-contact，不得判可用', () => {
  for (const at of [[1, 1, 8] /* 点 */, [1, 1, 3] /* 线 */]) {
    const m = M([
      P('seat', '4162', [0, 0, 0], 90, 1),
      P('rest', '3024', at, 0, 2),
    ], [{ id: 's', part: 'rest', on: 'seat', face: '+y' }]);
    const r = validate(m, cat());
    assert.ok(codes(r).includes('rest-support-no-face-contact'), JSON.stringify(at) + ' 必须被拒绝');
    assert.equal(r.stats.restSupports, 0);
  }
});

// ───────────────────── 3. 远处件 / 伪造 contact 坐标 ─────────────────────
test('RS-07 远处悬空件：not-adjacent，声明不能洗白（复刻 illegalLinks 评审反例）', () => {
  const m = M([
    P('seat', '4162', [0, 0, 0], 90, 1),
    P('rest', '3024', [100, 50, 100], 0, 2),
  ], [{ id: 's', part: 'rest', on: 'seat', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('rest-support-not-adjacent'), '必须报 not-adjacent');
  assert.ok(codes(r).includes('floating'), '远处件照报悬空');
  assert.equal(r.stats.restSupports, 0);
  const e = r.errors.find((x) => x.code === 'rest-support-not-adjacent');
  assert.ok(e.bestGap > 10, 'bestGap 应是个大数，证明确实远离');
});

test('RS-08 伪造 contact 坐标（planeY=99 / 全 0 patch）→ contact-forged，几何以实测为准', () => {
  const m = M([
    P('seat', '4162', [0, 0, 0], 90, 1),
    P('rest', '3024', [0, 1, 3], 0, 2),
  ], [{ id: 's', part: 'rest', on: 'seat', face: '+y', contact: { planeY: 99, patch: [0, 0, 0, 0] } }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('rest-support-contact-forged'), '伪造坐标必须被实测推翻');
  const e = r.errors.find((x) => x.code === 'rest-support-contact-forged');
  assert.equal(e.computedPlaneY, 1);
  assert.deepEqual(e.computedPatch, [0, 1, 3, 4], '必须给出实测 patch 以便定位');
  assert.ok(codes(r).includes('floating'));
});

test('RS-09 手写但**真实**的 contact（与实测一致）允许通过；contact 字段本身不自动生效', () => {
  const m = M([
    P('seat', '4162', [0, 0, 0], 90, 1),
    P('rest', '3024', [0, 1, 3], 0, 2),
  ], [{ id: 's', part: 'rest', on: 'seat', face: '+y', contact: { planeY: 1, patch: [0, 1, 3, 4] } }]);
  const r = validate(m, cat());
  assert.equal(r.ok, true, '真实 contact 只是证据，复核通过即生效：' + JSON.stringify(r.errors));
  assert.equal(r.info.find((i) => i.code === 'rest-support').patch.join(','), '0,1,3,4');
});

// ───────────────────── 4. 零实体穿透 / 零未接凸点侵入 ─────────────────────
test('RS-10 实体穿模：rest-support-penetration + overlap 双报，声明不得豁免', () => {
  const m = M([
    P('seat', '3001', [0, 0, 0], 0, 1),   // 2×4 砖 y0..3
    P('rest', '3001', [1, 2, 0], 0, 2),   // 与 seat 在 y2..3 正体积相交
  ], [{ id: 's', part: 'rest', on: 'seat', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('overlap'), '既有 3D 穿模 error 必须照报（判据不变）');
  assert.ok(codes(r).includes('rest-support-penetration'), 'rest 侧也必须显式拒绝');
  assert.equal(r.stats.restSupports, 0);
});

test('RS-11 承重面有未被接住的凸点（3020 板 + 73200 人仔，receptors=0）→ stud-intrusion 拒绝', () => {
  const m = M([
    P('seat', '3020', [0, 0, 0], 0, 1),   // 有 8 颗顶凸点
    P('rest', '73200', [1, 1, 0], 0, 2),  // 人仔下肢，底面实心、无底孔
  ], [{ id: 's', part: 'rest', on: 'seat', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('rest-support-stud-intrusion'), '必须因凸点侵入拒绝');
  assert.ok(codes(r).includes('floating'));
  assert.equal(r.stats.restSupports, 0);
  const e = r.errors.find((x) => x.code === 'rest-support-stud-intrusion');
  assert.ok(e.intrusions >= 1, '错误必须带侵入计数，可定位');
});

// ───────────────────── 5. 方向 / 步骤必须正确 ─────────────────────
test('RS-12 方向反了（把下方的 seat 声明成被搁置件、上方 rest 当承重件）→ no-face-contact', () => {
  const r = validate(positive([{ id: 's', part: 'seat', on: 'rest', face: '+y' }]), cat());
  assert.ok(codes(r).includes('rest-support-no-face-contact'), '反方向找不到 on 顶==part 底的接触面');
  assert.equal(r.stats.restSupports, 0);
});

test('RS-13 非 +y 承重面（face=+z）最小版本不支持 → face-unsupported', () => {
  const r = validate(positive([{ id: 's', part: 'rest', on: 'seat', face: '+z' }]), cat());
  assert.ok(codes(r).includes('rest-support-face-unsupported'));
  assert.equal(r.stats.restSupports, 0);
});

test('RS-14 承重件晚于被搁置件放置（step 3 > 2）→ late-bearer', () => {
  const m = M([
    P('seat', '4162', [0, 0, 0], 90, 3),
    P('rest', '3024', [0, 1, 3], 0, 2),
  ], [{ id: 's', part: 'rest', on: 'seat', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('rest-support-late-bearer'), '承重件必须更早放');
  assert.equal(r.stats.restSupports, 0);
});

test('RS-15 已真实扣合的一对（3020 + 3024 扣上）不得用 restSupports 冒充 → already-clutched', () => {
  const m = M([
    P('seat', '3020', [0, 0, 0], 0, 1),
    P('rest', '3024', [0, 1, 0], 0, 2),
  ], [{ id: 's', part: 'rest', on: 'seat', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('rest-support-already-clutched'), '真实扣合应走 adj，不是搁置');
  assert.equal(r.stats.restSupports, 0);
});

// ───────────────────── 6. 承重方必须真正接地 / 悬空环不能互洗 ─────────────────────
test('RS-16 承重件自身悬空（同层悬空链）→ ungrounded-bearer，floating 保留', () => {
  // g 接地砖在远处；b 光板悬在 y=2；p 小板搁在 b 上方 y=3。两者都不是接地结构。
  const m = M([
    P('g', '3001', [10, 0, 0], 0, 1),
    P('b', '4162', [0, 2, 0], 90, 2),
    P('p', '3024', [0, 3, 3], 0, 3),
  ], [{ id: 's', part: 'p', on: 'b', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('rest-support-ungrounded-bearer'), '承重方没连到底座必须拒绝');
  assert.ok(codes(r).includes('floating'), '整条悬空链照报悬空');
  assert.equal(r.stats.restSupports, 0, '不得产生任何生效边');
});

test('RS-17 【A 托 B、B 托 A 悬空环】双向声明全部被拒，floating 保留、0 生效边', () => {
  // 两块悬空光板 b(y=2..3) / p(y=3..4)，互指对方为承重方。
  // 关键：isBearerGrounded 只看 baseAdj（不含任何 rest 边），因此 rest 边之间
  // 永远不能互相充当接地证据 —— 这正是设计文档 §3.1 无向边漏洞的修补点。
  const m = M([
    P('g', '3001', [10, 0, 0], 0, 1),
    P('b', '4162', [0, 2, 0], 90, 2),
    P('p', '4162', [0, 3, 0], 90, 3),
  ], [
    { id: 'c1', part: 'p', on: 'b', face: '+y' },
    { id: 'c2', part: 'b', on: 'p', face: '+y' },
  ]);
  const r = validate(m, cat());
  assert.equal(r.stats.restSupports, 0, '悬空环不得洗出任何生效边');
  assert.ok(codes(r).includes('floating'), '悬空环照报悬空');
  assert.ok(codes(r).includes('rest-support-ungrounded-bearer'), '至少一条因承重方未接地被拒');
  assert.equal(r.stats.restSupportsRejected, 2, '两条声明都必须被拒');
});

test('RS-18 定向环检测（纯函数层，stub grounded）：语法成环的声明组报 rest-support-cycle', () => {
  // 用合成多段盒让 A→B 与 B→A 两条声明都通过 face/方向/穿透/接地/时序前置，
  // 专门验证显式有向环兜底（防御 `isBearerGrounded` 被绕过的情形）。
  // 两件都带一段 y0=0 的低盒 → onLow/partLow 均为 0，方向检查双向都过；
  // 其余盒错位排布，使 on 顶==part 底 在双向都成立。
  const B = (y0, y1) => ({ x0: 0, x1: 2, y0, y1, z0: 0, z1: 2 });
  const boxOf = (id) => id === 'a' ? [B(0, 1), B(1, 2), B(2, 3)] : [B(0, 1), B(1, 2), B(3, 4)];
  const defOf = () => ({ kind: 'plate' });
  const partOf = (id) => ({ id, step: 2 });   // 同一 step，避免 late-bearer 抢先报错
  const connMap = new Map([['a', { studs: [], receptors: [] }], ['b', { studs: [], receptors: [] }]]);
  const adj = new Map([['a', new Set()], ['b', new Set()]]);
  const out = applyRestSupports({
    declarations: [{ id: 'c1', part: 'a', on: 'b', face: '+y' }, { id: 'c2', part: 'b', on: 'a', face: '+y' }],
    boxOf, defOf, partOf, connMap, adj,
    isBearerGrounded: () => true,
    boxesCollide: () => null,
    studIntrusionFindings: () => [],
  });
  assert.ok(out.errors.some((e) => e.code === 'rest-support-cycle'), '成环声明组必须报 cycle：' + JSON.stringify(out.errors.map((e) => e.code)));
  assert.equal(out.edges.length, 0, '成环不得产生任何生效边');
});

// ───────────────────── 7. 重心 / 支撑多边形：无法证明稳定不得只以「碰一下」判可用 ─────────────────────
test('RS-19 明确失稳：承托组件重心越出支撑多边形 → rest-support-unstable（带 com/outside），floating 保留', () => {
  // 小光板 b（接地 x0..1 z0..8）承 8 格宽光板 p（x0..8 z0..1），接触 patch 仅 x0..1 z0..1，
  // p 的 CoM x=4 远在 patch 外 → 真实重力下倾覆。
  const m = M([
    P('b', '4162', [0, 0, 0], 90, 1),
    P('p', '4162', [0, 1, 0], 0, 2),
  ], [{ id: 's', part: 'p', on: 'b', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('rest-support-unstable'), '必须断言失稳，不能碰一下就判可用');
  const e = r.errors.find((x) => x.code === 'rest-support-unstable');
  assert.deepEqual(e.com, [4, 0.5], '错误必须带承托组件重心（可定位）');
  assert.ok(e.outside > 0.05, '错误必须带越界距离');
  assert.deepEqual(e.patch, [0, 1, 0, 1], '错误必须带实测支撑 patch');
  assert.ok(codes(r).includes('floating'), '失稳不产生支撑边，悬空保留');
  assert.equal(r.stats.restSupports, 0);
});

test('RS-20 质量代理不可靠（人仔 73200）→ uncertain：只登记接触、明确「稳定未证明」、不当支撑边', () => {
  // 光板承重、人仔下肢搁上：零穿模、零凸点侵入、方向步骤都对，但人仔是薄壳/质量
  // 代理不可靠件，真实质心可能偏出支撑域 → 不得自动判稳定可用。
  const m = M([
    P('seat', '4162', [0, 0, 0], 90, 1),
    P('fig', '73200', [0, 1, 3], 0, 2),
  ], [{ id: 's', part: 'fig', on: 'seat', face: '+y' }]);
  const r = validate(m, cat());
  assert.ok(codes(r).includes('floating'), '不确定 → 保守不当支撑边，floating 保留');
  const info = r.info.find((i) => i.code === 'rest-support-uncertain');
  assert.ok(info, '必须给明确的不确定性 info');
  assert.equal(info.provenStable, false, '必须明确「稳定未证明」');
  assert.equal(info.clutch, false, '明确非扣合');
  assert.equal(info.rigid, false, '明确非刚性');
  assert.equal(info.proxyReliable, false, '必须标出质量代理不可靠');
  assert.ok(info.msg.includes('人工复核'), '信息必须给出明确的后续复核要求');
  assert.equal(r.stats.restSupports, 0, '不确定不得计入生效边');
  assert.equal(r.stats.restSupportsUncertain, 1);
});

// ───────────────────── 8. 格式 / 可定位性 ─────────────────────
test('RS-21 畸形声明全部报错、可定位：非数组 / 缺字段 / 自连 / 不存在 id / 重复 id', () => {
  const c = cat();
  const build = (restSupports) => M([
    P('seat', '4162', [0, 0, 0], 90, 1),
    P('rest', '3024', [0, 1, 3], 0, 2),
  ], restSupports);
  const cases = [
    [build({}), 'rest-support-format'],                                                  // 非数组
    [build([{ id: 's', part: 'rest', on: 'seat' }]), null],                             // 缺 face 允许（默认 +y）→ 合法
    [build([{ id: 's', on: 'seat', face: '+y' }]), 'rest-support-format'],              // 缺 part
    [build([{ id: 's', part: 'rest', on: 'rest', face: '+y' }]), 'rest-support-format'], // 自连
    [build([{ id: 's', part: 'rest', on: 'nope', face: '+y' }]), 'rest-support-format'], // 不存在 id
    [build([{ id: 'x', part: 'rest', on: 'seat', face: '+y' }, { id: 'x', part: 'rest', on: 'seat', face: '+y' }]), 'rest-support-format'], // 重复 id
    [build([{ id: 's', part: 'rest', on: 'seat', contact: { planeY: 'no', patch: [0, 1, 3, 4] } }]), 'rest-support-format'], // contact 形状错
  ];
  for (const [model, code] of cases) {
    const r = validate(model, c);
    if (code === null) {
      assert.equal(r.ok, true, '省略 face 的声明应按默认 +y 通过：' + JSON.stringify(r.errors));
    } else {
      assert.ok(codes(r).includes(code), `应报 ${code}，实得 ${JSON.stringify(codes(r))}`);
    }
  }
});

test('RS-22 每条错误 / info 都带 declaration、planeY、patch 等可定位量', () => {
  const r = validate(positive([{ id: 's1', part: 'rest', on: 'seat', face: '+y', contact: { planeY: 99, patch: [0, 0, 0, 0] } }]), cat());
  const e = r.errors.find((x) => x.code === 'rest-support-contact-forged');
  assert.equal(e.declaration, 's1', '错误必须指向声明 id');
  assert.deepEqual(e.parts.sort(), ['rest', 'seat'], '错误必须带双方零件 id');
  assert.equal(e.computedPlaneY, 1);
  assert.deepEqual(e.computedPatch, [0, 1, 3, 4]);
});

test('RS-23 扣合链由一处搁置整体落地，链内 partsConnected 仍为 true、与承重面仍为 false', () => {
  // 接地光板 4162 rot0（x0..8 z0..1，无顶凸点）承一条 3024 真实扣合链（a→b→d）。
  // 链的 CoM [3.5,0.5] 落在 patch [3,4,0,1] 内且裕度充足 → 稳定，整链靠一处搁置落地。
  // 目的：验证 restSupports 只补「最后一跳」，链内真实扣合不被改写、与承重面仍非扣合。
  const c = cat();
  const m = M([
    P('seat', '4162', [0, 0, 0], 0, 1),      // 接地光板（无顶凸点）
    P('a', '3024', [3, 1, 0], 0, 2),         // 链底：1×1 板，底 y=1 搁在 seat 顶 y=1
    P('b', '3024', [3, 2, 0], 0, 3),         // 扣在 a 顶凸点上（真实扣合）
    P('d', '3024', [3, 3, 0], 0, 4),         // 扣在 b 上
  ], [{ id: 's', part: 'a', on: 'seat', face: '+y' }]);
  const r = validate(m, c);
  assert.equal(r.ok, true, '整链应靠一处搁置落地：' + JSON.stringify(r.errors));
  assert.equal(codes(r).includes('floating'), false);
  // 链内真实扣合
  const pa = { id: 'a', part: '3024', at: [3, 1, 0], rot: 0, up: '+y' };
  const pb = { id: 'b', part: '3024', at: [3, 2, 0], rot: 0, up: '+y' };
  const ps = { id: 'seat', part: '4162', at: [0, 0, 0], rot: 0, up: '+y' };
  assert.equal(partsConnected(pa, c.parts['3024'], pb, c.parts['3024'], partConnectors(pa, c.parts['3024']), partConnectors(pb, c.parts['3024'])), true, '链内 b↔a 必须真扣合');
  assert.equal(partsConnected(pa, c.parts['3024'], ps, c.parts['4162'], partConnectors(pa, c.parts['3024']), partConnectors(ps, c.parts['4162'])), false, 'a↔seat 仍非扣合');
  const info = r.info.find((i) => i.code === 'rest-support');
  assert.equal(info.clutch, false, 'info 明确整段搁置非扣合');
});
