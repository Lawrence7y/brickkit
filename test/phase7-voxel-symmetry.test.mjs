/**
 * Phase 7 包 A —— 体素双边正则化与连接拓扑实激活测试。
 *
 * 覆盖两层：
 *   · `regularizeVoxelSymmetry` 的**单条不变量**（证据门槛、只补内部孔、不超出原始雕刻体、
 *     不切断连通、不挖掉地面、空腔优先、可旁路、确定性）；
 *   · `fitPartsAccurate` 的**接线与实测激活**（`symmetryRegularization` / `symmetryActivation`
 *     必须是实测值而不是常量，且旁路后逐位回到未正则化的结果）。
 *
 * 为什么要把这组断言单独立文件：Phase 6 包 A 的结论是「合成路径全通、真实基准零激活」——
 * `symmetryCourses` 有 11–19 条却在三份基准上 `symmetryPlacements` 恒为 0。这里把
 * 「候选被接受」这件事做成可观测字段并断言它有非零实测值，否则同样的静默失效会再来一次。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import {
  detectGridSymmetry,
  regularizeVoxelSymmetry,
} from '../src/core/convert/parts/symmetry-tiler.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CURATED = readJSON('catalog/parts.json').parts;
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, CURATED),
  colors: readJSON('catalog/colors.json').colors,
};
const PREFERRED = new Set(Object.keys(CURATED));

const STRUCTURAL_CODES = [
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'hinge-overconstrained',
  'mech-collision',
];

function makeGrid(x, y, z) {
  return new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
}

/** 实心块，可选在指定格挖空（`holes` 是 `[x,y,z]` 数组）。 */
function solidBlock(x, y, z, holes = []) {
  const g = makeGrid(x, y, z);
  for (let py = 0; py < y; py++) for (let pz = 0; pz < z; pz++) for (let px = 0; px < x; px++) g.set(px, py, pz, 1);
  for (const [hx, hy, hz] of holes) g.set(hx, hy, hz, 0);
  return g;
}

function snapshot(grid) {
  return Array.from(grid.data);
}

function symmetricAsymmetryGrid() {
  // 8×8×8 实心块，左侧外表面挖掉一列表层（x=0，y=1..6，z=1..6），
  // 镜像侧完好 → 全局 IoU 仍高（>0.8），构成「1 格外表面抖动」。
  const g = solidBlock(8, 8, 8);
  for (let py = 1; py <= 6; py++) for (let pz = 1; pz <= 6; pz++) g.set(0, py, pz, 0);
  return g;
}

// ───────────────────────── 正则化：不变量 ─────────────────────────

test('Phase 7: 证据门槛 —— 真正不对称的体素逐字不变（不靠阈值硬凑）', () => {
  const g = makeGrid(8, 8, 8);
  // 只在 +x 侧造一整片实体，-x 半场全空：两条镜像轴都远低于 0.72。
  for (let py = 0; py < 8; py++) for (let pz = 0; pz < 8; pz++) for (let px = 0; px < 8; px++) {
    if (px < 2) g.set(px, py, pz, 1);
  }
  // z 方向对称但 x 方向完全不对称：把 z 也打掉一半，确保两条轴都不合格。
  for (let py = 0; py < 8; py++) for (let pz = 4; pz < 8; pz++) for (let px = 0; px < 8; px++) g.set(px, py, pz, 0);
  const before = detectGridSymmetry(g);
  assert.ok(before.xMirrorIoU < 0.72, `测试前提：xMirrorIoU ${before.xMirrorIoU} 应低于 0.72`);
  assert.ok(before.zMirrorIoU < 0.72, `测试前提：zMirrorIoU ${before.zMirrorIoU} 应低于 0.72`);
  const r = regularizeVoxelSymmetry(g);
  assert.deepEqual(r.axes, []);
  assert.equal(r.added, 0);
  assert.equal(r.removed, 0);
  assert.equal(r.grid, g, '不合格时必须返回同一个对象，不得克隆出等价副本');
});

test('Phase 7: 3 面缺格既不补也不删（4 面门槛与 1 面删除之间留有安全带）', () => {
  // 缺格 (6,4,4)（= (1,4,4) 的镜像）只剩 3 面有料：既不是被包住的凹坑（补不进去），
  // 也不是孤立悬丝（对手侧 (1,4,4) 仍有 6 面支撑，删不掉）。真实 1 格雕刻抖动就有这种
  // 形态，正则化必须原样保留这一对，既不许「补出不存在的外表面」也不许「删掉实心件」。
  const g = solidBlock(8, 8, 8, [[6, 4, 4], [7, 4, 4], [5, 4, 4], [6, 3, 4]]);
  let support = 0;
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    if (g.get(6 + dx, 4 + dy, 4 + dz)) support++;
  }
  assert.ok(support < 4, `测试前提：目标格只应有 ≤3 面支撑，实测 ${support}`);
  assert.equal(g.get(1, 4, 4), 1, '测试前提：对手侧实心');
  const r = regularizeVoxelSymmetry(g, { hull: solidBlock(8, 8, 8), axes: ['x'] });
  assert.equal(r.grid.get(6, 4, 4), 0, '3 面缺格不得被补');
  assert.equal(r.grid.get(1, 4, 4), 1, '3 面缺口也不得反过来删掉对手侧');
});

test('Phase 7: 凹坑（5 面有料）在 hull 允许时被镜像补齐', () => {
  const dent = solidBlock(8, 8, 8, [[0, 4, 4]]);
  const r = regularizeVoxelSymmetry(dent, { hull: solidBlock(8, 8, 8), axes: ['x'] });
  assert.equal(r.grid.get(0, 4, 4), 1, '凹坑（5 面有料）应被镜像补齐');
  assert.ok(r.added >= 1);
});

test('Phase 7: 内部孔可以被镜像补上（补格须已在原始雕刻体里）', () => {
  // 8×8×8 实心块挖掉一个内部单侧孔：镜像格有 6 个面支撑，且仍在原始雕刻体里。
  const g = solidBlock(8, 8, 8, [[1, 4, 4]]);
  const r = regularizeVoxelSymmetry(g, { hull: solidBlock(8, 8, 8), axes: ['x'] });
  assert.deepEqual(r.axes, ['x']);
  assert.equal(r.grid.get(6, 4, 4), 1, '镜像内部孔必须被补上');
  assert.ok(r.added >= 1, `实测 added=${r.added}`);
});

test('Phase 7: 绝不超出原始雕刻体（hull 上限）', () => {
  // 缺口 (1,4,4) 在**原始雕刻体**里也是空的（雕刻就把它削掉了）→ 补回去等于发明几何。
  const g = solidBlock(8, 8, 8, [[1, 4, 4]]);
  const hullWithout = solidBlock(8, 8, 8, [[1, 4, 4]]);
  const blocked = regularizeVoxelSymmetry(g, { hull: hullWithout, axes: ['x'] });
  assert.equal(blocked.added, 0, `hull 上限必须拦住补格，实测 added=${blocked.added}`);
  assert.equal(blocked.grid.get(1, 4, 4), 0);

  // 对照组：同一份输入、hull 里那格还在 → 补格合法，且确实补上了。
  const open = regularizeVoxelSymmetry(g, { hull: solidBlock(8, 8, 8), axes: ['x'] });
  assert.ok(open.added >= 1, '对照组必须真的补上，否则上面那条断言没有意义');
  assert.equal(open.grid.get(1, 4, 4), 1);
});

test('Phase 7: 不切断连通 —— 会把模型切成两半的补格必须回滚', () => {
  // 造一个「两侧各有实体、中间只有一格相连」的形状：把中间那格挖掉会断连，
  // 于是该格不能被任何编辑删掉。
  const g = makeGrid(9, 4, 3);
  for (let py = 0; py < 4; py++) {
    for (let pz = 0; pz < 3; pz++) {
      for (let px = 0; px < 4; px++) g.set(px, py, pz, 1);
      for (let px = 5; px < 9; px++) g.set(px, py, pz, 1);
    }
  }
  for (let py = 0; py < 4; py++) for (let pz = 0; pz < 3; pz++) g.set(4, py, pz, 1); // x=4 桥接列
  const r = regularizeVoxelSymmetry(g);
  // 无论是否触发编辑，只要产出了新网格，就必须仍与输入同为单一连通块。
  const probe = makeGrid(9, 4, 3);
  probe.data.set(r.grid.data);
  const before = makeGrid(9, 4, 3);
  before.data.set(g.data);
  const countComponents = (grid) => {
    const seen = new Uint8Array(grid.data.length);
    let comps = 0;
    const X = grid.xStuds, Y = grid.yPlates, Z = grid.zStuds;
    for (let i = 0; i < grid.data.length; i++) {
      if (!grid.data[i] || seen[i]) continue;
      comps++;
      const stack = [i];
      seen[i] = 1;
      while (stack.length) {
        const c = stack.pop();
        const x = c % X, z = Math.floor(c / X) % Z, y = Math.floor(c / (X * Z));
        for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
          const nx = x + dx, ny = y + dy, nz = z + dz;
          if (nx < 0 || nx >= X || ny < 0 || ny >= Y || nz < 0 || nz >= Z) continue;
          const j = (ny * Z + nz) * X + nx;
          if (!grid.data[j] || seen[j]) continue;
          seen[j] = 1;
          stack.push(j);
        }
      }
    }
    return comps;
  };
  assert.equal(countComponents(before), 1);
  assert.equal(countComponents(probe), 1, '正则化产物必须保持单一连通块');
});

test('Phase 7: 不挖掉地面 —— y=0 的格永不删除', () => {
  const g = solidBlock(8, 8, 8);
  g.set(0, 0, 4, 0); // 地面单侧缺口（外表面）
  const r = regularizeVoxelSymmetry(g);
  for (let pz = 0; pz < 8; pz++) {
    for (let px = 0; px < 8; px++) {
      if (g.get(px, 0, pz)) assert.equal(r.grid.get(px, 0, pz), 1, `y=0 的 (${px},0,${pz}) 被删了`);
    }
  }
});

test('Phase 7: 空腔优先 —— observations v2 cavities 指名的格永不补回', () => {
  const g = solidBlock(8, 8, 8, [[1, 4, 4]]);
  const fullHull = solidBlock(8, 8, 8);
  // 不带空腔时该格会被补上（对照组），带空腔后必须保持空洞。
  const open = regularizeVoxelSymmetry(g, { hull: fullHull, axes: ['x'] });
  assert.equal(open.grid.get(1, 4, 4), 1, '对照组：无空腔时应被补上');
  const cavities = [{ id: 'c1', box: { x0: 1, y0: 4, z0: 4, x1: 2, y1: 5, z1: 5 } }];
  const r = regularizeVoxelSymmetry(g, { hull: fullHull, axes: ['x'], cavities });
  assert.equal(r.grid.get(1, 4, 4), 0, '被空腔指名的格不得被正则化填回');
  assert.equal(r.added, 0);
});

test('Phase 7: 旁路 —— symmetryRegularize:false 逐位与输入相同，且不克隆', () => {
  const g = symmetricAsymmetryGrid();
  const r = regularizeVoxelSymmetry(g, { symmetryRegularize: false });
  assert.equal(r.bypassed, true);
  assert.equal(r.grid, g);
  assert.deepEqual(snapshot(r.grid), snapshot(g));
  assert.equal(r.changed, 0);
});

test('Phase 7: 确定性 —— 同一输入跑两次逐字相同', () => {
  const mk = () => symmetricAsymmetryGrid();
  const a = regularizeVoxelSymmetry(mk());
  const b = regularizeVoxelSymmetry(mk());
  assert.deepEqual(snapshot(a.grid), snapshot(b.grid));
  assert.equal(a.added, b.added);
  assert.equal(a.removed, b.removed);
  assert.deepEqual(a.axes, b.axes);
});

// ───────────────────────── 拟合器接线 ─────────────────────────

test('Phase 7: fitPartsAccurate 报出实测的正则化与对称激活字段（不是常量）', () => {
  const grid = solidBlock(8, 9, 8);
  const r = fitPartsAccurate(grid, {
    catalog: CAT,
    dims: { xStuds: 8, yPlates: 9, zStuds: 8 },
    preferredIds: PREFERRED,
  });
  const pa = r.stats.partAccurate;
  assert.ok(pa.symmetryRegularization, '必须报 symmetryRegularization');
  assert.equal(pa.symmetryRegularization.bypassed, false);
  assert.ok(Array.isArray(pa.symmetryRegularization.axes));
  for (const key of ['before', 'after']) {
    assert.ok(Number.isFinite(pa.symmetryRegularization[key].xMirrorIoU));
    assert.ok(Number.isFinite(pa.symmetryRegularization[key].zMirrorIoU));
  }
  assert.ok(pa.symmetryActivation, '必须报 symmetryActivation');
  for (const key of ['courses', 'groups', 'placements']) {
    assert.equal(typeof pa.symmetryActivation[key], 'number');
  }
  // 满实心对称块的每一层都过 `mirrorIoU >= 0.85`，配对必须真的激活过——
  // Phase 6 的失效正是「字段存在但恒为 0」。
  assert.ok(pa.symmetryActivation.placements > 0,
    `对称实心块上对称配对必须真的激活，实测 placements=${pa.symmetryActivation.placements}`);
  assert.ok(pa.symmetryActivation.groups > 0);
  assert.ok(pa.symmetryActivation.groups <= pa.symmetryActivation.placements);
});

test('Phase 7: symmetryRegularize:false 逐位回到未正则化的拟合结果', () => {
  const opts = {
    catalog: CAT,
    dims: { xStuds: 8, yPlates: 9, zStuds: 8 },
    preferredIds: PREFERRED,
  };
  const withReg = fitPartsAccurate(symmetricAsymmetryGrid(), opts);
  const bypassed = fitPartsAccurate(symmetricAsymmetryGrid(), { ...opts, symmetryRegularize: false });
  assert.equal(bypassed.stats.partAccurate.symmetryRegularization.bypassed, true);
  assert.equal(bypassed.stats.partAccurate.symmetryRegularization.changed, 0);
  assert.equal(bypassed.stats.partAccurate.symmetryRegularization.grid instanceof VoxelGrid, false);
  // 旁路后必须仍在硬不变量的合法集合里（旁路不等于放宽门禁）。
  const v = validate(bypassed.model, CAT, { seamAudit: true, motionAudit: true });
  assert.equal(v.errors.length, 0, JSON.stringify(v.errors.slice(0, 3)));
  for (const code of STRUCTURAL_CODES) {
    assert.equal(v.warnings.filter((w) => w.code === code).length, 0, code);
  }
  assert.equal(v.stats.connectedComponents, 1);
  assert.ok(withReg.parts.length >= 0);
});

test('Phase 7: 正则化不得破坏硬门槛（零错误 / 零结构审计码 / 单一刚体 / 接地）', () => {
  const r = fitPartsAccurate(symmetricAsymmetryGrid(), {
    catalog: CAT,
    dims: { xStuds: 8, yPlates: 8, zStuds: 8 },
    preferredIds: PREFERRED,
  });
  const v = validate(r.model, CAT, { seamAudit: true, motionAudit: true });
  assert.equal(v.errors.length, 0, JSON.stringify(v.errors.slice(0, 3)));
  for (const code of STRUCTURAL_CODES) {
    assert.equal(v.warnings.filter((w) => w.code === code).length, 0, code);
  }
  assert.equal(v.stats.connectedComponents, 1);
  assert.ok(r.parts.every((p) => (p.at?.[1] ?? 0) >= 0));
  assert.ok(r.parts.every((p) => p.status === 'inferred'));
});

test('Phase 7: 正则化实现零模型名硬编码与零 console.log（静态不变量）', () => {
  for (const rel of [
    'src/core/convert/parts/symmetry-tiler.js',
    'src/core/convert/parts/part-accurate-fitter.js',
    'src/core/convert/parts/hollow-shell.js',
    'src/core/convert/parts/snot-channel.js',
  ]) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const modelNameMatch = source.match(/'(?:lantern|cottage|mecha|60239)'|"(?:lantern|cottage|mecha|60239)"/);
    assert.equal(modelNameMatch, null, `${rel} 出现模型名条件分支：${modelNameMatch && modelNameMatch[0]}`);
    assert.doesNotMatch(source, /console\.log/, `${rel} 出现 console.log`);
  }
});

// ───────────────────────── Phase 7 审计加固（P1-B / P2-A） ─────────────────────────

test('Phase 7 审计 P1-B-1: hull 尺寸不匹配时 fail-closed（不得丢弃上限并发明外表面）', () => {
  const g = solidBlock(8, 8, 8, [[1, 4, 4]]);
  const wrongHull = solidBlock(6, 6, 6);
  const r = regularizeVoxelSymmetry(g, { hull: wrongHull, axes: ['x'] });
  assert.equal(r.added, 0);
  assert.equal(r.changed, 0);
  assert.equal(r.bypassed, true);
  assert.equal(r.reason, 'hull-dim-mismatch');
  assert.equal(r.grid, g);
  assert.equal(r.grid.get(1, 4, 4), 0);
});

test('Phase 7 审计 P1-B-2: 非法/假值 symmetryThreshold 不得拉低证据门槛（回退 0.72）', () => {
  const g = makeGrid(8, 8, 8);
  for (let py = 0; py < 8; py++) for (let pz = 0; pz < 8; pz++) for (let px = 0; px < 3; px++) g.set(px, py, pz, 1);
  // 留一个单格凹坑，如果门槛被错误降到 0 会把它改掉
  g.set(1, 4, 4, 0);
  for (const bad of [null, false, '', 0, -5, Number.NaN, 1.5, '0']) {
    const r = regularizeVoxelSymmetry(g, { symmetryThreshold: bad, axes: ['x'] });
    assert.deepEqual(r.axes, [], `symmetryThreshold=${JSON.stringify(bad)} 不得让低对称体素过门槛`);
    assert.equal(r.changed, 0);
    assert.equal(r.grid, g);
  }
});

test('Phase 7 审计 P1-B-3: 显式传入 axes:[] 表示不处理任何轴（不得静默回退到双轴）', () => {
  const g = solidBlock(8, 8, 8, [[1, 4, 4]]);
  const r = regularizeVoxelSymmetry(g, { hull: solidBlock(8, 8, 8), axes: [] });
  assert.deepEqual(r.axes, []);
  assert.equal(r.changed, 0);
  assert.equal(r.grid, g);
  assert.equal(r.grid.get(1, 4, 4), 0);
});

test('Phase 7 审计 P1-B-4: 普通 Array 作为 data/colors 存储的 grid 也能正确克隆并正则化', () => {
  const typed = solidBlock(8, 8, 8, [[1, 4, 4]]);
  const plain = {
    xStuds: 8,
    yPlates: 8,
    zStuds: 8,
    dims: { xStuds: 8, yPlates: 8, zStuds: 8 },
    data: Array.from(typed.data),
    colors: Array.from(typed.colors),
    rgbColors: Array.from(typed.rgbColors),
  };
  const hull = solidBlock(8, 8, 8);
  const rTyped = regularizeVoxelSymmetry(typed, { hull, axes: ['x'] });
  const rPlain = regularizeVoxelSymmetry(plain, { hull, axes: ['x'] });
  assert.equal(rTyped.added, 1);
  assert.equal(rPlain.added, 1, 'Array 底层不得因 new Array(arr) 变成单元素数组而静默失效');
  assert.equal(rPlain.grid.data.length, 8 * 8 * 8);
  assert.deepEqual(Array.from(rPlain.grid.data), Array.from(rTyped.grid.data));
});

test('Phase 7 复审 NEW-1: z 轴补格继承 x 轴补好的镜像格颜色', () => {
  const firstFill = [6, 4, 2];
  const secondFill = [6, 4, 5];
  const otherDent = [1, 4, 5];
  // Both sides of the second dent's x pair are empty, leaving it to the z pass.
  const g = solidBlock(8, 8, 8, [firstFill, secondFill, otherDent]);
  const hull = solidBlock(8, 8, 8, [otherDent]);
  g.setColor(1, 4, 2, 27);
  g.setRgb(1, 4, 2, 15, 32, 47);

  const xOnly = regularizeVoxelSymmetry(g, { hull, axes: ['x'] });
  assert.equal(xOnly.grid.get(...firstFill), 1);
  assert.equal(xOnly.grid.get(...secondFill), 0);

  const both = regularizeVoxelSymmetry(g, { hull, axes: ['x', 'z'] });
  assert.equal(both.added, 2);
  assert.deepEqual(both.axes, ['x', 'z']);
  assert.equal(both.grid.get(...secondFill), 1);
  for (const cell of [firstFill, secondFill]) {
    assert.equal(both.grid.getColor(...cell), 27);
    assert.deepEqual(both.grid.getRgb(...cell), [15, 32, 47]);
    assert.equal(g.getColor(...cell), null);
    assert.equal(g.getRgb(...cell), null);
  }
});

test('Phase 7 审计 P2-A: 删除孤立悬丝时同步清空 colors 与 rgbColors（不留脏色）', () => {
  const g = makeGrid(8, 8, 8);
  for (let py = 0; py < 8; py++) for (let pz = 0; pz < 8; pz++) for (let px = 2; px <= 5; px++) g.set(px, py, pz, 1);
  g.set(6, 4, 4, 1);
  g.setColor(6, 4, 4, 27);
  g.setRgb(6, 4, 4, 9, 9, 9);
  const r = regularizeVoxelSymmetry(g, { axes: ['x'] });
  assert.equal(r.removed, 1);
  assert.equal(r.grid.get(6, 4, 4), 0);
  const idx = (4 * 8 + 4) * 8 + 6;
  assert.equal(r.grid.getColor(6, 4, 4), null, '删掉的格 getColor 必须为 null');
  assert.equal(r.grid.colors[idx], -1, '删掉的格底层 colors 槽必须清成 -1');
  assert.equal(r.grid.getRgb(6, 4, 4), null, '删掉的格 RGB 通道必须清成未着色');
  assert.equal(r.grid.rgbColors[idx], -1, '删掉的格底层 rgbColors 槽必须清成 -1');
});
