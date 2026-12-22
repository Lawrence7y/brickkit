/**
 * Phase 57-H：6157（Plate 2 x 2 with 2 Wheel Pins Extended without Wishbones）官方碰撞几何
 *
 * 背景：扩展目录里 6157 的 `boxes` 来自 `ldraw-heightmap` 三盒分解，把「凸点带 + 两侧臂上部」
 * 整块当成实体。60249 底盘第 7 步把 6157 挂到 2 格宽主板（3832 rot90）下方时，这三盒让
 * 外侧臂伸进主板体内 → builder 报 3D 穿模，步骤被阻塞。
 *
 * 本组用例锁定「按官方 .dat 逐实例实测重分解后的 5 盒」的行为边界：
 *   · 旧三盒**确切失败**（历史对照，原始阻塞可复现）；
 *   · 新盒**不得越出官方真实 z 极值**（|z| ≤ 20 LDU = ±1 格）——防再次出现无据外扩；
 *   · 新盒接窄板时**不穿模**，且四颗顶凸点仍是真实扣位；
 *   · 宽板硬碰左右臂**仍被拒绝**；侧臂 / 底部 / 轮销三个负例仍被拒绝；
 *   · 凸点体积不被碰撞盒覆盖（凸点由 stud 检查单独负责）；
 *   · 旋转一致；**自建等价紧邻环境**（主板 + 两端黑板 + 中间底托 + 侧墙）里装入零重叠、
 *     且轮销/侧臂仍拒绝真碰撞；真实 CLI validate 三审计通过；离线 merge 生效。
 *
 * 覆盖层：catalog/assets-v1/overrides/6157.json（LDU 角点帧，units=ldu）。
 * 数值证据：test/fixtures/phase57-6157/measured-6157.json（纯数值：官方 .dat 逐实例包围盒 +
 * 1168 个表面样本 + 关键实测坐标 + 新旧盒集，可离线复核）。
 *
 * 复验：node --test test/phase57-6157-geometry.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { mergeCatalogParts, loadCatalogOverrides, convertLduBoxesToCoreGrid } from '../src/core/catalog/merge.js';
import { loadRepoCatalog } from '../src/core/builder/catalog-source.js';
import { partBoxes, boxesCollide } from '../src/core/collision/boxes.js';
import { partConnectors, validate } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const EXT = readJSON('catalog/parts-ldraw.json').parts;
const CURATED = readJSON('catalog/parts.json').parts;
const OVERRIDE = readJSON('catalog/assets-v1/overrides/6157.json');
const FIXTURE = readJSON('test/fixtures/phase57-6157/measured-6157.json');

/** 旧目录三盒（ldraw-heightmap）——原始阻塞的根因，必须保持「确切失败」（历史对照） */
const OLD_BOXES = [[-1.5, 1.5, 0, 1, -1, 1], [-1.5, -0.5, 1, 1.5, -1, 1], [0.5, 1.5, 1, 2, -1, 1]];

/** 官方真实 z 极值（LDU）与接触面口径：LDU 20 = 1 格；rev3 起接触面必须取精确实测值（不留余量） */
const Z_TRUTH_STUD = FIXTURE.zTruth.maxAbsZStud;
const CONTACT_EPS = 1e-9;

/** 严格正体积检查（**不使用引擎容差**：水平 0.04 格 / 竖直 0.10 片一律不算重叠） */
function strictPositiveOverlap(a, b, eps = CONTACT_EPS) {
  const dx = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const dy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  const dz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
  return (dx > eps && dy > eps && dz > eps) ? { dx, dy, dz } : null;
}

const probe = (part, at, rot = 0, id = 'probe') => ({ id, part, color: 1, at, rot, snot: 0, up: '+y' });
const hits = (a, aDef, b, bDef) => boxesCollide(partBoxes(a, aDef), partBoxes(b, bDef));

/** 覆盖层里的 LDU 盒集 → 引擎本地盒集（与 merge.js 的换算同一函数） */
const lduToEngine = (boxes, size) => convertLduBoxesToCoreGrid(boxes, size);

/** 引擎本地目录（覆盖层生效后的 6157 条目） */
function mergedCatalog() {
  return mergeCatalogParts(EXT, CURATED, { overrides: loadCatalogOverrides() });
}

test('覆盖层文件：schema / 单位 / 盒集自洽', () => {
  assert.ok(Array.isArray(OVERRIDE) && OVERRIDE.length === 1, '6157 覆盖层必须是单条数组');
  const ov = OVERRIDE[0];
  assert.equal(ov.spec, 'brickkit-asset-override@2');
  assert.equal(ov.partId, '6157');
  assert.equal(ov.baseRevision, 'r1-extracted', '6157 只存在于扩展目录，基线版本必须是 r1-extracted');
  assert.ok(ov.recordedAt && !Number.isNaN(Date.parse(ov.recordedAt)), 'recordedAt 必须是真实时间戳');
  const collision = ov.fields?.collision;
  assert.ok(collision, '覆盖层必须声明 fields.collision');
  assert.equal(collision.units, 'ldu', 'spec@2 覆盖必须显式声明单位');
  assert.equal(collision.shape, 'boxes');
  assert.equal(collision.state, 'measured');
  assert.ok(Array.isArray(collision.boxes) && collision.boxes.length >= 5, '盒集数量不足');
  for (const [i, b] of collision.boxes.entries()) {
    assert.equal(b.length, 6, `盒 #${i} 必须是 6 元组`);
    assert.ok(b.every((v) => typeof v === 'number' && Number.isFinite(v)), `盒 #${i} 含非有限数`);
    for (let a = 0; a < 3; a++) assert.ok(b[a * 2] < b[a * 2 + 1], `盒 #${i} 第 ${a} 轴范围无效`);
  }
  assert.equal(collision.evidence?.grade, 'measured');
  assert.ok(String(collision.evidence?.method || '').length > 20, '必须记录实测方法');
});

test('z 极值门禁：盒集不得越出官方 .dat 实测的 |z| ≤ 20 LDU（±1 格）', () => {
  // 证据一：夹具里逐实例世界包围盒的并集（官方 .dat 每个 type-1 引用实例）
  const inst = FIXTURE.instances.filter((i) => i.boxLdu);
  let maxAbsZ = 0, maxAbsX = 0;
  for (const i of inst) {
    maxAbsZ = Math.max(maxAbsZ, Math.abs(i.boxLdu.min[2]), Math.abs(i.boxLdu.max[2]));
    maxAbsX = Math.max(maxAbsX, Math.abs(i.boxLdu.min[0]), Math.abs(i.boxLdu.max[0]));
  }
  assert.equal(maxAbsZ, FIXTURE.zTruth.maxAbsZLdu, '夹具里的实例并集 z 极值与记录不一致');
  assert.ok(maxAbsZ <= 20, `官方 z 极值应 ≤ 20 LDU，实测 ${maxAbsZ}`);
  // 证据二：夹具里的表面样本 z 极值
  let sampleMaxZ = 0;
  for (const s of FIXTURE.samples) sampleMaxZ = Math.max(sampleMaxZ, Math.abs(s.p[2]));
  assert.ok(sampleMaxZ <= Z_TRUTH_STUD + 1e-9, `表面样本 |z| 越界：${sampleMaxZ}`);
  // 门禁本体：覆盖层的每个盒（换算到引擎本地后）z 不得超过真值（**不留余量**）
  const size = EXT['6157'].size;
  const boxes = lduToEngine(OVERRIDE[0].fields.collision.boxes, size);
  for (const [i, b] of boxes.entries()) {
    assert.ok(Math.abs(b[4]) <= Z_TRUTH_STUD + CONTACT_EPS, `盒 #${i} z 下界越界：${b[4]}`);
    assert.ok(Math.abs(b[5]) <= Z_TRUTH_STUD + CONTACT_EPS, `盒 #${i} z 上界越界：${b[5]}`);
  }
  // 臂块内沿必须落在 |x| = 1（官方材料内表面），不得侵入主板占位
  for (const [i, b] of boxes.entries()) {
    const inner = Math.min(Math.abs(b[0]), Math.abs(b[1]));
    if (inner > 0.5) assert.ok(inner >= 1 - CONTACT_EPS, `盒 #${i} 臂内沿 ${inner} 侵入了 |x|<1 的主板占位`);
  }
});

test('离线 merge 生效：mergeCatalogParts 直接吃覆盖层', () => {
  const merged = mergedCatalog();
  const def = merged['6157'];
  assert.ok(Array.isArray(def.boxes) && def.boxes.length, '合并后 6157 必须有多盒');
  assert.equal(def.boxesSource, 'measured');
  assert.equal(def.needsExactBoxCheck, true);
  const expect = lduToEngine(OVERRIDE[0].fields.collision.boxes, def.size);
  assert.deepEqual(def.boxes, expect, '合并后的盒集必须与覆盖层逐位一致');
  assert.notDeepEqual(def.boxes, OLD_BOXES, '目录原有的三盒必须已被覆盖层换掉');
});

test('覆盖层覆盖官方 .dat 表面样本（离线数值证据，口径与覆盖层一致）', () => {
  const size = EXT['6157'].size;
  const boxes = lduToEngine(OVERRIDE[0].fields.collision.boxes, size);
  let uncovered = 0;
  for (const s of FIXTURE.samples) {
    const [x, y, z] = s.p;
    const ok = boxes.some((b) => x >= b[0] - 0.006 && x <= b[1] + 0.006
      && y >= b[2] - 0.006 && y <= b[3] + 0.006
      && z >= b[4] - 0.006 && z <= b[5] + 0.006);
    if (!ok) uncovered++;
  }
  assert.equal(uncovered, 0, `有 ${uncovered} 个官方表面样本未被碰撞盒覆盖`);
  assert.ok(FIXTURE.samples.length >= 500, '证据样本量过少');
  // 口径核对：全量（覆盖层记录）与离线子集（夹具）必须同口径、同结果
  const cc = OVERRIDE[0].fields.collision.evidence.sampleCoverage;
  const fc = FIXTURE.coverageConsistency;
  assert.equal(cc.samples, fc.fullSamples, '覆盖层与夹具记录的全量样本数不一致');
  assert.equal(cc.covered, fc.fullCovered, '覆盖层与夹具记录的全量覆盖数不一致');
  assert.equal(fc.subsetSamples, FIXTURE.samples.length, '夹具子集样本数不一致');
  assert.equal(fc.subsetCovered, fc.subsetSamples, '夹具子集存在未覆盖样本');
  assert.ok(FIXTURE.samples.length < cc.samples, '离线子集应为全量的真子集');
  // 每个盒都要被样本命中（否则该盒是「无材料依据」的凭空盒）
  for (const [i, n] of (FIXTURE.perBoxHits || []).entries()) {
    assert.ok(n > 0, `盒 #${i} 没有任何官方表面样本命中`);
  }
});

test('旧定义确切失败：ldraw-heightmap 三盒让 6157 与 2 格宽主板穿模（历史对照）', () => {
  const def = { ...EXT['6157'], boxes: OLD_BOXES, needsExactBoxCheck: true };
  const main = probe('3832', [0, 1, 0], 90, 'main');
  const part = probe('6157', [-0.5, 0, 1], 0, 'p6157');
  assert.ok(hits(part, def, main, CURATED['3832']), '旧三盒必须复现穿模（否则说明阻塞根因不是这三盒）');
});

test('新定义接窄板：主板 3832 rot90 下挂不穿模，且四颗顶凸点是真实扣位', () => {
  const merged = mergedCatalog();
  const def = merged['6157'];
  const main = probe('3832', [0, 1, 0], 90, 'main');
  const part = probe('6157', [-0.5, 0, 1], 0, 'p6157');
  assert.equal(hits(part, def, main, merged['3832']), null, '6157 挂在 2 格宽主板下不得穿模');

  const studs = partConnectors(part, def).studs.filter((s) => s.kind === 'top');
  assert.equal(studs.length, 4, '6157 必须保有 4 颗顶凸点');
  // 落位 [-0.5,0,1] 时，凸点世界坐标必须落在主板的两列反凸点 (x=0.5|1.5) 与 1 格反凸点网格上
  const got = studs.map((s) => `${s.pos[0]},${s.pos[2]}`).sort();
  assert.deepEqual(got, ['0.5,1.5', '0.5,2.5', '1.5,1.5', '1.5,2.5'], '四颗凸点未落在主板的两列反凸点上');
  for (const s of studs) assert.equal(s.ly, 1, '顶凸点基面在本地 y=1 片（板顶面）');
  const anti = partConnectors(main, merged['3832']).receptors.filter((r) => r.kind === 'antistud');
  const antiXZ = new Set(anti.map((r) => `${r.pos[0]},${r.pos[2]}`));
  for (const s of studs) {
    assert.ok(antiXZ.has(`${s.pos[0]},${s.pos[2]}`), `凸点 (${s.pos[0]},${s.pos[2]}) 必须落在主板反凸点格位上`);
  }
});

test('宽板硬碰左右臂仍被拒绝', () => {
  const merged = mergedCatalog();
  const def = merged['6157'];
  const wide = probe('3031', [0, 1.5, -1], 0, 'wide');
  const part = probe('6157', [0, 0, 0], 0, 'p6157');
  assert.ok(hits(part, def, wide, merged['3031']), '宽板压臂必须被拒绝');
});

test('负例：侧臂 / 底部 / 轮销仍被拒绝', () => {
  const merged = mergedCatalog();
  const def = merged['6157'];
  const part = probe('6157', [0, 0, 0], 0, 'p6157');
  const cases = [
    ['侧臂', probe('3005', [2.4, 1.4, 0.5], 0, 'arm'), '3005'],
    ['底部', probe('3024', [0.5, 0.5, 0], 0, 'bottom'), '3024'],
    ['轮销', probe('3005', [2.9, 0.9, 0.5], 0, 'pin'), '3005'],
  ];
  for (const [label, other, otherId] of cases) {
    assert.ok(hits(part, def, other, merged[otherId]), `${label} 负例必须被拒绝（不得被盒漏掉）`);
  }
});

test('凸点体积不被碰撞盒覆盖（凸点由 stud 检查单独负责）', () => {
  const merged = mergedCatalog();
  const boxes = merged['6157'].boxes;
  const studs = FIXTURE.measurements.studs.engine;
  for (const [cx, cz] of studs.centers) {
    const v = [cx - 0.3, cx + 0.3, studs.baseYPlates, studs.topYPlates, cz - 0.3, cz + 0.3];
    const covered = boxes.some((b) => Math.min(b[1], v[1]) - Math.max(b[0], v[0]) > 0.04
      && Math.min(b[3], v[3]) - Math.max(b[2], v[2]) > 0.10
      && Math.min(b[5], v[5]) - Math.max(b[4], v[4]) > 0.04);
    assert.equal(covered, false, `凸点体积 ${JSON.stringify(v)} 被碰撞盒覆盖`);
  }
});

test('旋转一致：rot 0/90/180/270 的盒集互为绕竖直轴旋转', () => {
  const merged = mergedCatalog();
  const def = merged['6157'];
  const union = (rot) => {
    const bs = partBoxes(probe('6157', [0, 0, 0], rot), def);
    return bs.reduce((acc, b) => ([
      Math.min(acc[0], b.x0), Math.max(acc[1], b.x1),
      Math.min(acc[2], b.y0), Math.max(acc[3], b.y1),
      Math.min(acc[4], b.z0), Math.max(acc[5], b.z1),
    ]), [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity]);
  };
  const u0 = union(0);
  assert.deepEqual(union(180).map((v) => +v.toFixed(6)), u0.map((v) => +v.toFixed(6)), 'rot180 应与 rot0 同包络');
  const u90 = union(90);
  assert.deepEqual(u90.map((v) => +v.toFixed(6)), [u0[4], u0[5], u0[2], u0[3], u0[0], u0[1]].map((v) => +v.toFixed(6)), 'rot90 包络应是 rot0 的 x/z 互换');
  for (const rot of [0, 90, 180, 270]) {
    assert.equal(partBoxes(probe('6157', [0, 0, 0], rot), def).length, def.boxes.length);
  }
});

/**
 * 自建「等价紧邻环境」：主板 3832 + 两端黑板 3023 + 中间底托 3031 + 左右侧墙 3005，
 * 再用 snap 装两片 6157。
 *
 * 不依赖 out/、不依赖任何既有模型文件，也不要求模型恰有 23 件——环境在此就地拼装，
 * 用来证明：① 6157 装进这个紧邻环境后**零重叠**（上一版无据的 z 外扩会在这里报 8 处
 * overlap 与 2 处 insertion-blocked）；② 轮销与侧臂**仍拒绝真碰撞**。
 */
function buildAdjacentEnvironment() {
  const b = createBuilder({ catalog: loadRepoCatalog(), meta: { name: 'p57h-adjacent-env' } });
  const main = b.add('3832', 72, { at: [0, 1, 0], rot: 90 });          // 主板：x[0,2] y[1,2] z[0,10]
  b.add('3031', 2, { at: [-1, 0, 3] });                              // 中间底托：x[-1,3] y[0,1] z[3,7]
  b.add('3023', 0, { at: [0, 0, 0] });                               // 后端黑板：x[0,1] y[0,1] z[0,1]
  b.add('3023', 0, { at: [0, 0, 9] });                               // 前端黑板：x[0,1] y[0,1] z[9,10]
  for (const at of [[-1, 1, 3], [-1, 1, 6], [2, 1, 3], [2, 1, 6]]) {
    b.add('3005', 2, { at });                                        // 左右侧墙：x[-1,0] / x[2,3]，y[1,2]
  }
  const placed = [];
  for (const stud of [16, 4]) {
    placed.push(b.add('6157', 71, { on: main.id, stud, receptor: 0, under: true, rot: 0 }));
  }
  return { builder: b, placed };
}

test('等价紧邻环境（主板+两端黑板+中间底托+侧墙）：装入两片 6157 后零重叠', () => {
  const { builder, placed } = buildAdjacentEnvironment();
  assert.equal(placed.length, 2, '两片 6157 都应装得进去');
  for (const p of placed) assert.equal(p.at[0], -0.5, '6157 落位 x 必须是对格的 -0.5');
  const merged = mergedCatalog();
  const r = validate(builder.model(), { parts: merged, colors: readJSON('catalog/colors.json').colors }, {
    seamAudit: true, motionAudit: true, assemblyAudit: true,
  });
  assert.deepEqual(r.errors, [], '紧邻环境不得有重叠错误');
  const codes = (r.warnings || []).map((w) => w.code);
  for (const code of ['overlap', 'insertion-blocked', 'step-cantilever', 'seam-disconnected',
    'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion']) {
    assert.ok(!codes.includes(code), `紧邻环境报出 ${code}`);
  }
});

test('等价紧邻环境：严格正体积检查（不用引擎容差）零重叠', () => {
  const { builder, placed } = buildAdjacentEnvironment();
  assert.equal(placed.length, 2, '两片 6157 都应装得进去');
  const merged = mergedCatalog();
  const parts = builder.model().parts;
  const boxesOf = (p) => partBoxes({ id: p.id, part: p.part, at: p.at, rot: p.rot || 0, up: p.up || '+y', snot: p.snot || 0 }, merged[p.part]);
  const names = new Set(['3832', '3023', '3031', '3005', '6157']);
  const scope = parts.filter((p) => names.has(p.part));
  assert.equal(scope.length, parts.length, '紧邻环境应只含主板/黑板/底托/侧墙/6157');
  for (let i = 0; i < scope.length; i++) for (let j = i + 1; j < scope.length; j++) {
    for (const a of boxesOf(scope[i])) for (const b of boxesOf(scope[j])) {
      const hit = strictPositiveOverlap(a, b);
      assert.equal(hit, null, `严格正体积重叠：${scope[i].id}(${scope[i].part}) × ${scope[j].id}(${scope[j].part}) `
        + `dx=${hit && hit.dx} dy=${hit && hit.dy} dz=${hit && hit.dz} —— 不应靠引擎容差兜底`);
    }
  }
  // 反面：负例必须仍被拒（严格口径下同样成立）
  const def = merged['6157'];
  const part = { id: 'p6157', part: '6157', color: 1, at: [0, 0, 0], rot: 0, snot: 0, up: '+y' };
  const boxes = partBoxes(part, def);
  const pinBox = boxes.reduce((a, b) => (b.x1 > a.x1 ? b : a));
  const probeAt = [(pinBox.x0 + pinBox.x1) / 2 - 0.5, pinBox.y0, (pinBox.z0 + pinBox.z1) / 2 - 0.5];
  const pBoxes = partBoxes({ id: 'probe', part: '3005', color: 1, at: probeAt, rot: 0, snot: 0, up: '+y' }, merged['3005']);
  let rejected = false;
  for (const a of boxes) for (const b of pBoxes) if (strictPositiveOverlap(a, b)) rejected = true;
  assert.ok(rejected, '撞轮销的负例在严格口径下也必须被拒');
});

test('等价紧邻环境：轮销与侧臂仍拒绝真碰撞', () => {
  const merged = mergedCatalog();
  const def = merged['6157'];
  const part = probe('6157', [0, 0, 0], 0, 'p6157');
  const boxes = partBoxes(part, def);
  // 探针位置直接从碰撞盒推出（不写死坐标）：+x 侧最外的一盒 = 轮销盒；+x 侧臂块 = x0 最大的臂块
  const pinBox = boxes.reduce((a, b) => (b.x1 > a.x1 ? b : a));
  const armBox = boxes.reduce((a, b) => (b.x0 > a.x0 && b.x1 < a.x1 ? b : a));
  assert.ok(pinBox.x1 > armBox.x1, '轮销盒应在臂块之外');
  const brickAt = (b) => ({ at: [(b.x0 + b.x1) / 2 - 0.5, b.y0, (b.z0 + b.z1) / 2 - 0.5] });
  assert.ok(hits(part, def, probe('3005', brickAt(pinBox).at, 0, 'pinHit'), merged['3005']), '撞 +x 轮销必须被拒绝');
  assert.ok(hits(part, def, probe('3005', brickAt(armBox).at, 0, 'armHit'), merged['3005']), '撞 +x 侧臂必须被拒绝');
  // -x 侧：绕零件中心（at=[0,0,0] → 中心 x=1.5）镜像
  const centerX = 1.5;
  const mirrorPin = { x0: 2 * centerX - pinBox.x1, x1: 2 * centerX - pinBox.x0, y0: pinBox.y0, y1: pinBox.y1, z0: pinBox.z0, z1: pinBox.z1 };
  assert.ok(hits(part, def, probe('3005', brickAt(mirrorPin).at, 0, 'pinHit2'), merged['3005']), '撞 -x 轮销必须被拒绝');
});

test('正常 snap 可用、横向错格仍被拒（对格 x=-0.5）', () => {
  const catalog = readJSON('catalog/parts-ldraw.json');
  const okStuds = [];
  for (const stud of Array.from({ length: 20 }, (_, i) => i)) {
    const b = createBuilder({ catalog, meta: { name: 'snap-sweep' } });
    const main = b.add('3832', 72, { at: [0, 1, 0], rot: 90 });
    let placed = null;
    try { placed = b.add('6157', 71, { on: main.id, stud, receptor: 0, under: true, rot: 0 }); }
    catch { continue; }
    okStuds.push({ stud, at: placed.at });
  }
  assert.ok(okStuds.length >= 8, '对格的可落位数太少');
  for (const s of okStuds) {
    assert.equal(s.at[0], -0.5, `stud ${s.stud} 落位 x 应为 -0.5（凸点与主板两列凸点对齐）`);
  }
});

test('真实 CLI validate：紧邻环境模型通过三审计（模型写在系统临时目录，不落仓库）', () => {
  const { builder } = buildAdjacentEnvironment();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p57h-'));
  const modelPath = path.join(dir, 'adjacent.brick.json');
  builder.save(modelPath);
  try {
    const r = spawnSync(process.execPath, [
      'cli/brickkit.mjs', 'validate', modelPath,
      '--seam-audit', '--motion-audit', '--assembly-audit', '--pretty',
    ], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, `CLI validate 失败：${r.stdout}\n${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true, 'CLI validate 未通过');
    assert.deepEqual(out.errors, [], 'CLI validate 报错');
    const codes = (out.warnings || []).map((w) => w.code);
    for (const code of ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
      'stud-intrusion', 'hinge-overconstrained', 'mech-collision', 'insertion-blocked', 'step-cantilever']) {
      assert.ok(!codes.includes(code), `结构审计报出 ${code}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
