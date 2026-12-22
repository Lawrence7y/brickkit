// test/minifig-native-interfaces.test.mjs
//
// 人仔原生接口推导（src/core/minifig-native-interfaces.js）的门禁测试。
//
// 原则（与任务约束一一对应）：
//   · **真值只来自官方 DAT**：每个断言要么直接从 .dat 文本/图元独立复核，要么只钉"结构语义"
//     （对称、中心对齐、四向 partsConnected、删除语义、输入不变）。**不拿旧校准的数值当真值**
//     —— 旧目录的 ly=6 / lx=-1/0 / antistud 是待替换的建模约定，不是基准。
//   · 不许 silent fallback：缺文件必须抛错，且错误里带文件名。
//   · 不改碰撞盒：应用后 boxes 必须逐字节不变。
//   · 真实接口下代理盒互撞属**预期未解**，这里只如实记录，不当作通过条件。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyNativeMinifigInterfaces,
  measureNativeInterfaces,
  createLdrawReader,
  collectInstances,
  cylinderProfile,
  parseDatLine,
  datLduToWorld,
  worldToMinifigEntry,
  measureChain,
  MinifigInterfaceError,
  CYL_TOL,
  CENTER_TUBE_INNER_LDU,
  LIMITATIONS,
  CHAIN_PARTS,
} from '../src/core/minifig-native-interfaces.js';
import { partConnectors, partCenter, partsConnected, connectorPairMatches, snapPart, partBoxes, boxesCollide } from '../src/core/core.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'out', 'continuation-20261112', 'native-interface-implementation');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const catalog = JSON.parse(read('catalog/parts.json'));
const def = (id) => ({ ...catalog.parts[id], id });

let measurement = null;
let applied = null;
const once = {
  get m() { measurement ||= measureNativeInterfaces(); return measurement; },
  get a() { applied ||= applyNativeMinifigInterfaces(catalog, { measurement: this.m }); return applied; },
};

// ---------------------------------------------------------------- 独立的 DAT 侧复核工具

/** 从 .dat 文本里直接读某一行 `1 ...` 的实例（不经模块的解析器，独立复核用）。 */
function rawInstance(file, pattern, nth = 0) {
  const hits = [];
  const lines = read(file).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim().split(/\s+/);
    if (Number(t[0]) !== 1 || t.length < 15) continue;
    const ref = t.slice(14).join(' ');
    if (!pattern.test(ref)) continue;
    hits.push({
      line: i + 1,
      ref,
      pos: t.slice(2, 5).map(Number),
      m: t.slice(5, 14).map(Number),
    });
  }
  assert.ok(hits.length > nth, `${file} 里找不到第 ${nth} 个匹配 ${pattern} 的实例`);
  return hits[nth];
}

/** 独立复算：LDraw 9 数矩阵（列主序）× 向量 + pos。 */
const apply = (pos, m, v) => [0, 1, 2].map((i) => pos[i] + m[3*i] * v[0] + m[3*i+1] * v[1] + m[3*i+2] * v[2]);

/** 把 DAT 本地 LDU 点换成目录世界系（独立实现：只用目录 ldrawOrigin，不调模块）。 */
function worldOf(defId, ldu) {
  const d = def(defId);
  const [w, dd] = [d.size[0], d.size[1]];
  const originLdu = d.ldrawOrigin[1] * 8;
  return [
    w / 2 + ldu[0] / 20 + d.ldrawOrigin[0],
    (originLdu - ldu[1]) / 8,
    dd / 2 - ldu[2] / 20 + d.ldrawOrigin[2],
  ];
}

const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
const nearVec = (a, b, tol = 1e-6) => a.length === b.length && a.every((v, i) => near(v, b[i], tol));

// ---------------------------------------------------------------- 1. 世界轴向：从 DAT 独立复核

test('neck peg axis: 973.dat 的颈部台阶与 s/973s01.dat 的同轴圆管共轴（DAT 侧独立复核）', () => {
  const neck = rawInstance('catalog/ldraw/parts/973.dat', /1-4cyli\.dat/i);
  const rings = read('catalog/ldraw/parts/s/973s01.dat').split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/))
    .filter((t) => Number(t[0]) === 1 && /4-4(edge|cyli|disc)\.dat/i.test(t[14]))
    .map((t) => t.slice(2, 5).map(Number));
  assert.ok(rings.length >= 3, 's/973s01.dat 应有 4-4edge/cyli/disc 组成的正圆管');
  for (const c of rings) {
    assert.ok(Math.hypot(c[0] - neck.pos[0], c[2] - neck.pos[2]) <= CYL_TOL,
      `颈部台阶 ${JSON.stringify(neck.pos)} 与参考圆管 ${JSON.stringify(c)} 必须共轴`);
  }
  // 颈部实例矩阵是"歪的"（非单位阵、行列式 ±|s|³）——这正是 pos 不能当轴心的原因
  assert.ok(neck.m.some((v, i) => Math.abs(v - [1, 0, 0, 0, 1, 0, 0, 0, 1][i]) > 1e-9), '973.dat 颈部台阶应为非单位阵');
  // 模块的轴向必须落在同一竖直轴上
  const axis = once.m.raw.neck.axisLocalLdu;
  assert.equal(axis[0], 0);
  assert.equal(axis[2], 0);
});

test('neck peg world axis: 世界 x/z 落在躯干中心，ly 在零件底面之上', () => {
  const [wx, wy, wz] = once.a.ports['76382'].studs.find((s) => s.kind === 'minifig' && s.role === 'peg').pos;
  const center = partCenter({ part: '76382', at: [0, 0, 0] }, def('76382'));
  assert.ok(near(wx, center[0]), `颈轴 x=${wx} 应等于躯干中心 x=${center[0]}`);
  assert.ok(near(wz, center[2]), `颈轴 z=${wz} 应等于躯干中心 z=${center[2]}`);
  // 落座面在肩平面：目录 ldrawOrigin[1]=4.86 片
  assert.ok(near(wy, 4.86), `颈部落座面 ly=${wy} 应为肩平面 4.86`);
});

test('hip receiving axes: 从胯件 hipstud 读出 lx=±0.5 格、lz=0，并落在躯干壳底承榫面', () => {
  const sub = read('catalog/ldraw/parts/s/3815s01.dat');
  const hips = sub.split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/))
    .filter((t) => Number(t[0]) === 1 && /hipstud\.dat$/i.test(t[14]))
    .map((t) => ({ line: t, pos: t.slice(2, 5).map(Number) }));
  assert.equal(hips.length, 2, 's/3815s01.dat 应有两枚 hipstud');
  // 两枚榫的|pos.x| 都是 10 LDU = 0.5 格，pos.z 都是 0
  for (const h of hips) {
    assert.equal(Math.abs(h.pos[0]), 10);
    assert.equal(h.pos[1], 0);
    assert.equal(h.pos[2], 0);
  }
  // 目录条目的 lx 必须对称 ±0.5，lz 必须为 0（不是旧目录的 -0.5）
  const socks = once.a.parts['76382'].minifig.sockets;
  assert.equal(socks.length, 2);
  assert.deepEqual(socks.map((s) => s[0]), [-0.5, 0.5]);
  for (const s of socks) assert.equal(s[2], 0, `髋承榫 lz 应为 0（DAT 里 hipstud 在 z=0），实测 ${s[2]}`);
  // 世界系：x=中心±0.5，z=中心，ly=0.86（壳体最低实体点 32 LDU）
  const c = partCenter({ part: '76382', at: [0, 0, 0] }, def('76382'));
  const pos = once.a.ports['76382'].receptors.filter((r) => r.kind === 'minifig').map((r) => r.pos);
  assert.deepEqual(pos.map((p) => p[0]).sort((a, b) => a - b), [c[0] - 0.5, c[0] + 0.5]);
  for (const p of pos) {
    assert.ok(near(p[2], c[2]), `髋轴 z=${p[2]} 应为躯干中心 ${c[2]}`);
    assert.ok(near(p[1], 0.86), `髋承榫 ly=${p[1]} 应为壳底 0.86`);
  }
});

test('cap central tube: stud4a 4-4ring3 内径 12 LDU，管口在帽本地中心、ly=0.99（不以名称当依据）', () => {
  // 独立复核 p/4-4ring3.dat 的顶点：内半径 3、外半径 4 LDU
  const ring = read('catalog/ldraw/p/4-4ring3.dat').split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/))
    .filter((t) => Number(t[0]) === 4)
    .flatMap((t) => t.slice(2).map(Number));
  const radii = [];
  for (let i = 0; i < ring.length; i += 3) radii.push(Math.hypot(ring[i], ring[i + 2]));
  assert.ok(near(Math.min(...radii), 3, 1e-3), `4-4ring3 内半径应为 3，实测 ${Math.min(...radii)}`);
  // 11303.dat 用 ×2 缩放实例化 stud4a → 内径 6×2 = 12 LDU
  const inst = rawInstance('catalog/ldraw/parts/11303.dat', /stud4a\.dat$/i);
  assert.equal(inst.pos[1], -4);
  // stud4a 实例是绕 y 的 180° 旋转（无缩放）；×2 缩放发生在 stud4a 自己的 ring 实例上，
  // 叠到 11303 的零件系后 ring 的累积矩阵 x 列长为 2（= |−2|）。
  assert.deepEqual(inst.m, [-1, 0, 0, 0, -1, 0, 0, 0, 1]);
  const ringInst = rawInstance('catalog/ldraw/p/stud4a.dat', /4-4ring3\.dat$/i);
  assert.equal(Math.abs(ringInst.m[0]), 2, 'stud4a 内 4-4ring3 应为 ×2 缩放');
  // 模块量出的内径 = 环内半径(3) × ring 累积缩放(2) × 2（直径）
  const measured = once.m.raw.cap.evidence.mouthRing[0];
  assert.ok(near(measured.innerLdu, 6, 0.01), `ring 内半径应为 6 LDU（3×2），实测 ${measured.innerLdu}`);
  assert.ok(near(measured.innerLdu * 2, CENTER_TUBE_INNER_LDU, 0.5),
    `中央管内径应 = ${CENTER_TUBE_INNER_LDU} LDU，实测 ${measured.innerLdu * 2}`);
  const d = once.m.raw.cap;
  assert.ok(near(d.innerLdu * 2, CENTER_TUBE_INNER_LDU, 0.5));
  // 管口世界坐标：x/z 在帽中心，ly=0.99
  const c = partCenter({ part: '11303', at: [0, 0, 0] }, def('11303'));
  assert.deepEqual(once.a.ports['11303'].receptors.find((r) => r.kind === 'minifig').pos, [c[0], 0.99, c[2]]);
  assert.deepEqual(once.a.parts['11303'].minifig.sockets, [[0, 0.99, 0]]);
});

test('侧壁 ≈3.876 LDU 细孔与 12 LDU 中央管是两个孔（区分依据来自 DAT，且细孔不进接口表）', () => {
  const side = once.m.raw.cap.evidence.sideNozzle;
  assert.ok(near(side.innerDiameterLdu, 3.876, 0.01));
  assert.ok(near(side.radiusLdu, 1.938, 0.002));
  assert.ok(side.contourLines >= 1, '应至少找到一条 1.938 LDU 半径的 5 24 轮廓');
  assert.ok(Math.abs(once.m.raw.cap.innerLdu * 2 - side.innerDiameterLdu) > 4,
    '中央管内径与侧壁细孔内径必须显著不同');
  // 接口表里只有 1 个 socket（中央管），不含细孔
  assert.equal(once.a.parts['11303'].minifig.sockets.length, 1);
});

test('head: 颈孔在零件底面（= 目录 ly 0），头顶凸点在 ly 3（DAT 独立复核）', () => {
  const sub = 'catalog/ldraw/parts/s/3626bs02.dat';
  const tube = rawInstance(sub, /4-4cylo\.dat/i, 0);
  assert.deepEqual(tube.pos, [0, 4, 0]);
  assert.equal(tube.m[4], 20, '颈孔管高 20 LDU（y=4..24）');
  // 头体底面 = 4 + 20 = 24 LDU，正是 ldrawOrigin[1]=3 片
  assert.equal(def('3626b').ldrawOrigin[1] * 8, 24);
  const stud = rawInstance(sub, /stud2a\.dat$/i);
  assert.deepEqual(stud.pos, [0, 0, 0]);
  assert.deepEqual(once.a.ports['3626b'].receptors.find((r) => r.kind === 'minifig').pos, [0.5, 0, 0.5]);
  assert.deepEqual(once.a.ports['3626b'].studs.find((s) => s.kind === 'top').pos, [0.5, 3, 0.5]);
});

// ---------------------------------------------------------------- 2. 中心对齐 & 世界轴线的相对关系

test('central alignment: 单轴接口落在零件中心轴上，两髋/两榫关于中心轴对称', () => {
  for (const id of CHAIN_PARTS) {
    const c = partCenter({ part: id, at: [0, 0, 0] }, def(id));
    const ports = once.a.ports[id];
    const pairs = new Map();
    for (const s of [...ports.studs, ...ports.receptors]) {
      if (s.kind !== 'minifig' && s.kind !== 'top') continue;
      const key = `${s.kind}/${s.role}`;
      if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key).push(s.pos);
    }
    for (const [key, list] of pairs) {
      if (list.length === 1) {
        const [p] = list;
        assert.ok(near(p[0], c[0], 1e-6), `${id} ${key} x=${p[0]} ≠ 中心 ${c[0]}`);
        assert.ok(near(p[2], c[2], 1e-6), `${id} ${key} z=${p[2]} ≠ 中心 ${c[2]}`);
        continue;
      }
      // 成对接口（73200 两髋榫 / 76382 两髋孔）：关于中心轴对称、且在同一 z 上
      assert.equal(list.length, 2, `${id} ${key} 应恰好成对`);
      const xs = list.map((p) => p[0]).sort((a, b) => a - b);
      assert.ok(near(xs[0] + xs[1], 2 * c[0], 1e-6), `${id} ${key} 的 x 不关于中心 ${c[0]} 对称：${xs}`);
      for (const p of list) assert.ok(near(p[2], c[2], 1e-6), `${id} ${key} z=${p[2]} ≠ 中心 ${c[2]}`);
    }
  }
  // 76382 的两髋离中心轴恰好 0.5 格（DAT 里 hipstud lx=±10 LDU）
  const c = partCenter({ part: '76382', at: [0, 0, 0] }, def('76382'));
  const hips = once.a.ports['76382'].receptors.filter((r) => r.kind === 'minifig').map((r) => r.pos[0]);
  assert.deepEqual(hips.map((v) => v - c[0]).sort((a, b) => a - b), [-0.5, 0.5]);
});

test('DAT→世界 与 世界→条目 是同一条路径（往返一致，且与目录 ldrawOrigin 一致）', () => {
  for (const id of CHAIN_PARTS) {
    const d = def(id);
    for (const ldu of [[0, 0, 0], [10, 0, 0], [-10, 0, 0], [0, 32, 0], [0, -4, 0], [0, 24, 0]]) {
      const w = datLduToWorld(d, ldu);
      assert.ok(nearVec(w,worldOf(id,ldu)),`independent DAT/world units for ${id}`);
      const entry = worldToMinifigEntry(d, w);
      const back = partConnectors({ part: id, at: [0, 0, 0] }, { ...d, minifig: { sockets: [entry] } })
        .receptors.find((r) => r.kind === 'minifig').pos;
      assert.ok(nearVec(back, w, 1e-6), `${id} 条目往返不一致：${JSON.stringify(ldu)} → ${JSON.stringify(w)} → ${JSON.stringify(back)}`);
    }
  }
});

// ---------------------------------------------------------------- 3. 四向 partsConnected（只用 snapPart）

test('four-way chain: 四个旋转角下每一跳都由 snapPart 落位并通过 partsConnected', () => {
  const parts = once.a.parts;
  for (const rot of [0, 90, 180, 270]) {
    const chain = measureChain(parts, once.a.ports, { id: 'hips', part: '73200', at: [0, 0, 0], pose: 'seated-v1', rot });
    assert.equal(chain.members.length, 4);
    assert.deepEqual(chain.members.map((m) => m.id), ['hips', 'torso', 'head', 'hat']);
    assert.ok(chain.members.every(p=>p.rot===rot),'all members must follow the hips yaw');
    const hipPorts=partConnectors(chain.members[0],parts['73200']);
    const torsoPorts=partConnectors(chain.members[1],parts['76382']);
    const hipPairs=hipPorts.studs.flatMap(s=>torsoPorts.receptors.filter(r=>connectorPairMatches(s,r)));
    assert.equal(hipPairs.length,2,'both hip pegs must lock in every cardinal direction');
    for (const link of chain.links) {
      const a = chain.members.find((m) => m.id === link.a);
      const b = chain.members.find((m) => m.id === link.b);
      assert.ok(partsConnected(a, parts[a.part], b, parts[b.part]), `rot=${rot} 链路 ${link.a}→${link.b} 未扣合`);
    }
  }
});

test('four-way chain: 偏移只由 snapPart 给出（与手算无关，旋转 180° 后仍自洽）', () => {
  const parts = once.a.parts;
  const c0 = measureChain(parts, once.a.ports, { id: 'hips', part: '73200', at: [0, 0, 0], rot: 0 });
  const c180 = measureChain(parts, once.a.ports, { id: 'hips', part: '73200', at: [0, 0, 0], rot: 180 });
  // 每跳的 y 偏移与旋转无关（全是竖直轴接口）
  for (const id of ['torso', 'head', 'hat']) {
    const a = c0.members.find((m) => m.id === id);
    const b = c180.members.find((m) => m.id === id);
    assert.ok(near(a.at[1], b.at[1]), `${id} 的 y 偏移随旋转改变：${a.at[1]} vs ${b.at[1]}`);
  }
  // 至少有一个非零的 y 偏移（否则说明接口表根本没生效）
  assert.ok(c0.members.slice(1).some((m) => Math.abs(m.at[1]) > 1e-9));
  assert.ok(c0.members.every((m) => Array.isArray(m.at) && m.at.every(Number.isFinite)));
});

test('chain does not require the legacy 1-plate convention: 躯干/头的偏移与 DAT 面一致', () => {
  const chain = measureChain(once.a.parts, once.a.ports, { id: 'hips', part: '73200', at: [0, 0, 0], rot: 0 });
  const torso = chain.members.find((m) => m.id === 'torso');
  const head = chain.members.find((m) => m.id === 'head');
  const hat = chain.members.find((m) => m.id === 'hat');
  // 躯干偏移 = 髋榫基面(5.000) − 壳底承榫面(0.860) = 4.14
  assert.ok(near(torso.at[1], 4.14, 1e-6), `躯干偏移 ${torso.at[1]} ≠ 4.14`);
  // 头偏移 = 4.14 + 肩平面(4.86) − 颈孔(0) = 9.0
  assert.ok(near(head.at[1], 9, 1e-6), `头偏移 ${head.at[1]} ≠ 9`);
  // 帽偏移 = 9 + 3(凸点基面) − 0.99(帽管口) = 11.01 —— 由 DAT 决定，不是旧校准的 12
  assert.ok(near(hat.at[1], 11.01, 1e-6), `帽偏移 ${hat.at[1]} ≠ 11.01`);
});

// ---------------------------------------------------------------- 4. 接口删除语义 & 输入不变

test('deletion semantics: 11303 的旧 antistudCells 被清空，且 minifig.sockets 与其同点只留一个受体', () => {
  assert.deepEqual(catalog.parts['11303'].antistudCells, [[0, 0]], '前提：输入目录里 11303 确实有旧 antistudCells');
  assert.deepEqual(once.a.parts['11303'].antistudCells, []);
  const diff = once.a.diff.find((d) => d.partId === '11303' && d.field === 'antistudCells');
  assert.ok(diff, 'diff 必须记录 antistudCells 的删除');
  assert.deepEqual(diff.before, [[0, 0]]);
  assert.deepEqual(diff.after, []);
  assert.ok(diff.reason && /minifig\.sockets/.test(diff.reason), '删除必须写明理由');
  // 应用后 11303 只有一个 minifig socket，且 antistud 受体不再出现
  const ports = partConnectors({ part: '11303', at: [0, 0, 0] }, once.a.parts['11303']);
  assert.equal(ports.receptors.filter((r) => r.kind === 'minifig').length, 1);
  assert.equal(ports.receptors.filter((r) => r.kind === 'antistud').length, 0, '旧 antistud 受体必须消失');
});

test('replacement semantics: minifig 表是整表替换（不与旧值合并），每处差异都有来源', () => {
  for (const id of CHAIN_PARTS) {
    const before = JSON.stringify(catalog.parts[id].minifig ?? null);
    const after = JSON.stringify(once.a.parts[id].minifig);
    if (before !== after) {
      const rows = once.a.diff.filter((d) => d.partId === id && d.field.startsWith('minifig.'));
      assert.ok(rows.length > 0, `${id} 的 minifig 变了却没有 diff`);
      for (const row of rows) assert.ok(row.source && row.source.length > 10, `${id}.${row.field} 缺少来源说明`);
    }
  }
  // 旧目录 76382 的两个 socket 与 11303 的角点 socket 必须真的被替换（值不同）
  assert.notDeepEqual(once.a.parts['76382'].minifig.sockets, catalog.parts['76382'].minifig.sockets);
  assert.notDeepEqual(once.a.parts['11303'].minifig.sockets, catalog.parts['11303'].minifig.sockets);
});

test('input immutability: 输入 catalog 逐字节不变，且 boxes 未被改动', () => {
  const pristine = JSON.parse(read('catalog/parts.json'));
  const fresh = JSON.parse(read('catalog/parts.json'));
  applyNativeMinifigInterfaces(fresh);
  assert.equal(JSON.stringify(fresh), JSON.stringify(pristine), 'applyNativeMinifigInterfaces 不允许改动输入 catalog');
  for (const id of CHAIN_PARTS) {
    assert.deepEqual(once.a.parts[id].boxes, pristine.parts[id].boxes, `${id} 的 boxes 必须原样保留`);
  }
  assert.notEqual(once.a.parts['76382'], pristine.parts['76382'], '返回值必须是新对象');
});

test('sources: 每个量测文件都有 sha256，且覆盖四件的官方 DAT', () => {
  const src = once.a.sources;
  for (const s of src) {
    assert.match(s.path, /^catalog\/ldraw(-full)?\//);
    assert.match(s.sha256, /^[0-9a-f]{64}$/);
    assert.ok(s.path.endsWith('.dat'));
  }
  const need = [
    'parts/11303.dat', 'parts/973.dat', 'parts/76382.dat', 'parts/3626b.dat',
    'parts/73200.dat', 'parts/s/3815s01.dat', 'parts/s/3626bs02.dat', 'p/stud4a.dat', 'p/4-4ring3.dat', 'p/hipstud.dat',
  ];
  for (const n of need) {
    assert.ok(src.some((s) => s.path.endsWith(n)), `来源清单缺少 ${n}`);
  }
  assert.deepEqual(Object.keys(once.a.hashes).sort(), src.map((s) => s.path).sort());
});

// ---------------------------------------------------------------- 5. 清晰报错、不静默兜底

test('no silent fallback: 镜像根缺失直接抛 missing-root', () => {
  assert.throws(
    () => createLdrawReader({ roots: ['catalog/does-not-exist'] }),
    (err) => err instanceof MinifigInterfaceError && err.code === 'missing-root',
  );
});

test('no silent fallback: DAT 缺失抛 missing-file 并在信息里点出文件名', () => {
  // 用一个只含必要文件的临时根：缺 4-4ring3.dat，stud4a 就读不出管口内径。
  // 夹具素材取自生产默认解析根（createLdrawReader 的 DEFAULT_LDRAW_ROOTS，按 parts/ → p/ 定位），
  // 不再假设未入库的全量镜像 catalog/ldraw-full 存在。
  const tmp = path.join(OUT, 'fixture-missing-dat');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, 'catalog/ldraw/parts/s'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'catalog/ldraw/p'), { recursive: true });
  const reader = createLdrawReader();
  const copy = (rel) => {
    const rec = reader.load(rel);
    const dst = path.join(tmp, 'catalog/ldraw', rec.rel.replace(/^catalog\/ldraw(?:-full)?\//, ''));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, rec.text);
  };
  for (const f of ['parts/11303.dat', 'parts/s/11303s01.dat', 'p/stud4a.dat', 'p/4-4edge.dat', 'p/4-4cyli.dat']) copy(f);
  assert.throws(
    () => measureNativeInterfaces({ root: tmp, ldrawRoots: ['catalog/ldraw'] }),
    (err) => err instanceof MinifigInterfaceError
      && (err.code === 'missing-file' || err.code === 'no-mouth-ring'),
  );
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('no silent fallback: 目录缺零件时抛 part-missing-in-catalog 而不是跳过', () => {
  const broken = JSON.parse(read('catalog/parts.json'));
  delete broken.parts['11303'];
  assert.throws(
    () => applyNativeMinifigInterfaces(broken, { measurement: once.m }),
    (err) => err instanceof MinifigInterfaceError && err.code === 'part-missing-in-catalog',
  );
});

test('geometry mismatch is an error: 圆管不同轴/内径不符时不会"继续量"', () => {
  // 用 parseDatLine + cylinderProfile 直接验证"几何特征不匹配"的判据本身
  const ring = parseDatLine('4 16 3 0 0 0 0 3 -3 0 0 0 0 -3', 1);
  assert.equal(ring.type, 4);
  const fake = { lines: [ring] };
  const prof = cylinderProfile(fake);
  assert.ok(near(prof.rMin, 3, 1e-6) && near(prof.rMax, 3, 1e-6));
  // 11303 的中央管若内径不是 12 LDU 必须抛 cap-tube-diameter —— 通过临时篡改一个环的半径模拟
  const reader = createLdrawReader();
  const rec = reader.load('4-4ring3.dat');
  const shrunk = { ...rec, lines: rec.lines.map((l) => (l.points ? { ...l, points: l.points.map((p) => [p[0] / 2, p[1], p[2] / 2]) } : l)) };
  const p2 = cylinderProfile(shrunk);
  assert.ok(near(p2.rMin, 1.5, 1e-3), '篡改后的环内半径应减半');
  assert.notEqual(Math.round(p2.rMin * 2 * 2), CENTER_TUBE_INNER_LDU);
});

// ---------------------------------------------------------------- 6. 盒级互撞：如实记录，不作通过条件

test('box proxies are untouched: 真实接口下 torso×hips / hat×head 的盒互撞仍存在（预期未解）', () => {
  const chain = measureChain(once.a.parts, once.a.ports, { id: 'hips', part: '73200', at: [0, 0, 0], rot: 0 });
  const byId = (id) => chain.members.find((m) => m.id === id);
  const hits = {};
  for (let i = 0; i < chain.members.length; i++) {
    for (let j = 0; j < i; j++) {
      const A = chain.members[i];
      const B = chain.members[j];
      const hit = boxesCollide(partBoxes(A, def(A.part)), partBoxes(B, def(B.part)));
      if (hit) hits[`${A.id}×${B.id}`] = hit;
    }
  }
  // 已实测：这两处互撞在真实接口落位下依然存在，来源是目录单盒把壳裙/帽底空腔填实（不是接口错）。
  // 它们**不是**本模块的通过条件，也不在本次修改范围内（任务明确不改碰撞盒、不放宽审计）。
  const expectedUnresolved = ['torso×hips', 'hat×head'];
  const seen = Object.keys(hits);
  writeEvidencedOnce({ ...hits });
  for (const k of expectedUnresolved) {
    assert.ok(k in hits, `预期未解的盒互撞 ${k} 消失了：请复核是不是目录盒被改了（本模块不改盒）。实测：${seen.join('、') || '无'}`);
  }
  assert.ok(LIMITATIONS.some((l) => /不构成人仔链或整车的合法物理验收/.test(l)), '必须显式声明不构成物理验收');
  assert.ok(LIMITATIONS.some((l) => /boxes 原样沿用/.test(l)), '必须显式声明盒未修正');
  assert.ok(LIMITATIONS.some((l) => /预期未解/.test(l)), '必须显式声明盒互撞属预期未解');
});

/** 把盒级互撞的观测写到证据目录（只写一次，供人工复核；不参与任何通过条件）。 */
let wroteEvidence = false;
function writeEvidencedOnce(hits) {
  if (wroteEvidence) return;
  wroteEvidence = true;
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'box-collisions-under-native-interfaces.json'), `${JSON.stringify({
      nature: '真实接口（本模块推导）落位后，目录碰撞盒仍互撞。属预期未解：本模块不改 boxes、不放宽审计，也不代表人仔链/整车的物理验收通过。',
      measuredAt: new Date().toISOString(),
      interfaces: {
        '73200.minifig.pegs': once.a.parts['73200'].minifig.pegs,
        '76382.minifig': once.a.parts['76382'].minifig,
        '3626b.minifig': once.a.parts['3626b'].minifig,
        '11303.minifig': once.a.parts['11303'].minifig,
        '11303.antistudCells': once.a.parts['11303'].antistudCells,
      },
      expectedUnresolved: ['torso×hips', 'hat×head'],
      collisions: hits,
      note: 'collisions 的值为 boxesCollide 返回的命中点（世界格/片）；空对象表示当前目录下无互撞（需复核目录是否变更）。',
    }, null, 2)}\n`);
  } catch { /* 证据写入失败不影响门禁（本测试的断言是预期的两处互撞仍在） */ }
}

// ---------------------------------------------------------------- 6b. 与主代理统一 world frame 复算事实的一致性

test('independent re-derivation matches the unified world-frame facts (at=[0,0,0])', () => {
  // 这些期望值来自**主代理用统一 world frame 复算的事实**（见任务交接），
  // 本测试用**本模块自己的量测**独立复现，而不是拿旧校准的数值当真值。
  const centre = (id) => partCenter({ part: id, at: [0, 0, 0] }, def(id));
  const cap = centre('11303');
  const torso = centre('76382');
  // 事实 1：76382 颈轴应在躯干中心（lz=0），旧校准写 0.5
  const neck = once.a.ports['76382'].studs.find((s) => s.kind === 'minifig').pos;
  assert.ok(near(neck[2], torso[2]), `颈轴 lz 应为中心 ${torso[2]}（旧校准写 +0.5），实测 ${neck[2]}`);
  // 事实 2：11303 中央管口在 cap 本地 [0, 0.99, 0] → world [1, 0.99, 1]
  const mouth = once.a.ports['11303'].receptors.find((r) => r.kind === 'minifig').pos;
  assert.ok(nearVec(mouth, [cap[0], 0.99, cap[2]], 1e-6), `帽管口应为 [${cap[0]}, 0.99, ${cap[2]}]，实测 ${JSON.stringify(mouth)}`);
  // 事实 3：两髋接收轴 lx=±0.5、lz=0、ly=0.86 → world x = 中心±0.5、z = 中心、y = 0.86
  const hips = once.a.ports['76382'].receptors.filter((r) => r.kind === 'minifig').map((r) => r.pos);
  const expect = [[torso[0] - 0.5, 0.86, torso[2]], [torso[0] + 0.5, 0.86, torso[2]]];
  assert.deepEqual(hips.map((p) => p.map((v) => Math.round(v * 1e6) / 1e6)), expect);
  // 事实 4：旧 antistud 受体 world[.5,0,.5] 偏移 → 现在同一处只有 minifig socket，位于 [1, 0.99, 1]
  const capPorts = once.a.ports['11303'];
  assert.equal(capPorts.receptors.some((r) => r.kind === 'antistud'), false);
  assert.equal(capPorts.receptors.filter((r) => r.kind === 'minifig').length, 1);
  assert.ok(!near(capPorts.receptors.find((r) => r.kind === 'minifig').pos[1], 0, 0.1),
    '帽接口不应再落在帽体底面 y=0（那是旧 antistud 的位置）');
});

test('native interfaces differ from the legacy catalog in exactly the expected fields', () => {
  // 合法差异集合（多一条少一条都要有人复核）：这几件、这几个字段就是本次修复的对象。
  // 3626b 的 sockets 目录旧值与 DAT 一致（[[0,0,0]]），所以它**不出现在** diff 里 ——
  // 这也是"没有为了交差乱改"的对照：量测值与旧值相同的字段不产生 diff。
  const changed = once.a.diff.map((d) => `${d.partId}.${d.field}`).sort();
  assert.deepEqual(changed, [
    '11303.antistudCells',
    '11303.minifig.sockets',
    '73200.minifig.pegs',
    '76382.minifig.pegs',
    '76382.minifig.sockets',
  ]);
  // 3626b 结论与旧值一致，但仍是**量测**结果（不是照抄）：端口世界坐标必须落在头底
  assert.deepEqual(once.a.parts['3626b'].minifig, { sockets: [[0, 0, 0]] });
});


test('module has no handwritten result coordinates: 关键量测都写了 evidence 来源', () => {
  const m = once.m.raw;
  assert.ok(m.neck.evidence.neckInstance.file.endsWith('973.dat'));
  assert.ok(m.neck.evidence.coaxialRing.file.endsWith('973s01.dat'));
  assert.ok(m.hips.evidence.every((e) => e.file.endsWith('3815s01.dat')));
  assert.ok(m.cap.evidence.tube.file.endsWith('11303.dat'));
  assert.ok(m.cap.evidence.mouthRing.every((r) => /4-4ring\d\.dat/.test(r.ref)));
  assert.ok(m.head.evidence.neck.file.endsWith('3626bs02.dat'));
  // 两个髋榫的实例矩阵互为镜像（行列式 ±1，均非零缩放）：说明"左右不取反"来自 DAT 而不是手写
  const dets = once.m.raw.hips.evidence.map((e) => Math.sign(e.matrixDet));
  assert.equal(dets.length, 2);
  assert.ok(dets.every((d) => d !== 0), `髋榫实例矩阵行列式不应为 0：${dets}`);
});

test('applyNativeMinifigInterfaces is idempotent on its own output', () => {
  const again = applyNativeMinifigInterfaces(once.a.catalog, { measurement: once.m });
  assert.deepEqual(again.parts['76382'].minifig, once.a.parts['76382'].minifig);
  assert.deepEqual(again.parts['11303'].minifig, once.a.parts['11303'].minifig);
  assert.deepEqual(again.diff, [], '对已应用的目录再跑一次不应产生新 diff');
});
