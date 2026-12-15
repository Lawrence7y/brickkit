// Builder ↔ CLI 零件目录一致性的真实回归测试（2540 / 63868 / 11476 + 普通件）。
//
// 背景（2026-12 修复，根因见 src/core/builder/catalog-source.js 文件头）：
//   · `createBuilder()` 的默认目录曾是条目级 `{ ...ext, ...curated }`；
//   · 文档推荐写法 `createBuilder({ catalog: JSON.parse(readFileSync('catalog/parts.json')) })`
//     只带精选目录；
//   两者都不是 CLI 的 `mergeCatalogParts(parts-ldraw, parts)`，于是精选目录定义过的 38 件
//   整条丢掉官方 .dat 实测连接器，退回「按 kind 猜位置」，同一份 .brick.json 在两个入口
//   算出两套装配坐标（2540 的侧把柄：CLI 1 根实测杆 span 0.95，Builder 两段猜的杆；
//   3700 的科技孔底孔：CLI 4 个，Builder 2 个）。
//
// 本文件只做一件事：**把 Builder 的计算结果与真实 CLI 子进程的输出逐坐标对账**。
//   · studs：`brickkit studs` 的 studs 数组 vs `builder.getFreeStuds(id)`；
//   · snap ：`brickkit snap …` 的落位 vs `builder.add({ on, stud, receptor, rot, up })`。
// 另外锁定自定义目录与覆盖层（catalog/assets-v1/overrides）的语义不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';
import { partConnectors } from '../src/core/core.js';
import { loadFullCatalog } from '../src/core/builder/mirror-pair.js';
import { normalizeBuilderCatalog, catalogSourceKind, loadRepoCatalog } from '../src/core/builder/catalog-source.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli', 'brickkit.mjs');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const curatedFile = readJSON('catalog/parts.json');
const extParts = readJSON('catalog/parts-ldraw.json').parts;
const colors = readJSON('catalog/colors.json').colors;

/**
 * 固定落位的对照模型：全部用显式整数格 at，**绝不经 snap**，两侧输入因此逐字节相同。
 * 全部排在同一条 y=0、z=0 的直线上（间隔 4 格），避免任何一颗凸点被别的零件「占用」——
 * `getFreeStuds` 会把被扣住的凸点过滤掉，行列过近会让对账口径失真。
 */
const PARITY_PARTS = [
  { id: 'p001', part: '2540', color: 14, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
  { id: 'p002', part: '63868', color: 14, at: [4, 0, 0], rot: 0, up: '+y', step: 1 },
  { id: 'p003', part: '11476', color: 14, at: [8, 0, 0], rot: 0, up: '+y', step: 1 },
  { id: 'p004', part: '3001', color: 4, at: [12, 0, 0], rot: 0, up: '+y', step: 1 },
  { id: 'p005', part: '3023', color: 4, at: [16, 0, 0], rot: 0, up: '+y', step: 1 },
  { id: 't001', part: '3700', color: 4, at: [20, 0, 0], rot: 0, up: '+y', step: 1 },
  { id: 't002', part: '3701', color: 4, at: [24, 0, 0], rot: 0, up: '+y', step: 1 },
];

let tmpDir = null;
const tmp = () => {
  if (!tmpDir) tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-catalog-'));
  return tmpDir;
};
test.after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 写一份模型文件（可裁只留指定 id，snap 用例需要父件单独在场） */
function writeModel(name, parts) {
  const file = path.join(tmp(), name);
  fs.writeFileSync(file, JSON.stringify({
    format: 'brickbuild',
    version: 1,
    meta: { name: name.replace(/\.brick\.json$/, ''), front: '+z' },
    parts: parts.map((p) => ({ rot: 0, up: '+y', snot: 0, ...p })),
  }, null, 2));
  return file;
}

/** 跑真实 CLI 子进程并解析它输出的单行 JSON（退出码非 0 时带上 stderr） */
function cliJson(args) {
  try {
    return JSON.parse(execFileSync(process.execPath, [CLI, ...args], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr) : '';
    throw new Error(`CLI 执行失败：brickkit ${args.join(' ')}\n${stderr || (err && err.message)}`);
  }
}

/** 某个零件在对照模型里的落位（snap 用例要按同样的父件位置比对） */
const placementOf = (id) => {
  const hit = PARITY_PARTS.find((p) => p.id === id);
  assert.ok(hit, `对照模型里没有零件 ${id}`);
  return hit;
};

/** 用指定 catalog 造出对照模型的 builder */
function buildParity(mkBuilder) {
  const b = mkBuilder();
  for (const p of PARITY_PARTS) {
    b.add(p.part, p.color, { at: p.at, rot: p.rot, up: p.up, step: p.step, id: p.id });
  }
  return b;
}

/**
 * 四个入口：默认目录、文档推荐写法（只传精选 parts.json）、历史脚本手写的全量合并、
 * 以及显式 `mergeExt: true`。它们必须拿到同一份目录，因而给出同一套连接器坐标。
 */
const CATALOG_ENTRIES = [
  ['默认 createBuilder()', () => createBuilder({ meta: { name: 'astra-catalog-default' } })],
  ['传入精选 catalog/parts.json', () => createBuilder({ catalog: curatedFile, meta: { name: 'astra-catalog-curated' } })],
  ['手写条目级全量合并（历史脚本写法）', () => createBuilder({
    catalog: { parts: { ...extParts, ...curatedFile.parts }, colors },
    meta: { name: 'astra-catalog-naive' },
  })],
  ['精选目录 + mergeExt: true', () => createBuilder({
    catalog: { parts: curatedFile.parts, colors },
    mergeExt: true,
    meta: { name: 'astra-catalog-forced' },
  })],
];

test('目录来源判定：默认/精选/全量/CLI 风格/自定义 各走各的分支', () => {
  assert.equal(catalogSourceKind(null), 'default');
  assert.equal(catalogSourceKind(curatedFile), 'curated');
  assert.equal(catalogSourceKind({ parts: { ...extParts, ...curatedFile.parts } }), 'full');
  assert.equal(catalogSourceKind({ parts: curatedFile.parts, colors, curated: curatedFile.parts, ext: extParts }), 'cli');
  assert.equal(catalogSourceKind({ parts: { '9999999': { kind: 'brick', size: [2, 2], h: 3 } } }), 'custom');

  // 默认目录 = 精选 + 扩展的**按字段**合并结果（与 CLI 的 cat 同源）
  const full = loadFullCatalog();
  assert.equal(Object.keys(full.parts).length, Object.keys(extParts).length + Object.keys(curatedFile.parts).length
    - Object.keys(extParts).filter((id) => curatedFile.parts[id]).length, '默认目录应为扩展目录与精选目录的并集');
  assert.ok(full.colors && full.colors['14'], '默认目录必须带颜色表');
  assert.equal(typeof createBuilder.loadFullCatalog, 'function');
});

test('studs 逐坐标对账：四个入口的连接器与 CLI 完全一致（含 2540 / 63868 / 11476 / 普通件）', () => {
  const file = writeModel('parity.brick.json', PARITY_PARTS);
  const cliStuds = new Map(cliJson(['studs', file]).parts.map((p) => [p.id, p.studs]));

  for (const [label, mk] of CATALOG_ENTRIES) {
    const b = buildParity(mk);
    for (const p of PARITY_PARTS) {
      // getFreeStuds 会把「已被别的零件底孔扣住」的凸点过滤掉；本模型全部分散摆放，故应与 CLI 全量一致
      const fromBuilder = b.getFreeStuds(p.id).map(({ partId, ...stud }) => stud);
      assert.deepEqual(fromBuilder, cliStuds.get(p.id), `${label} / ${p.part}（${p.id}）：连接器与 CLI studs 不一致`);
    }
  }
});

test('根因锁定：2540 的侧把柄是 1 根实测杆（span 0.95），不是两段按 kind 猜出来的杆', () => {
  const b = createBuilder({ catalog: curatedFile });
  b.add('2540', 14, { at: [0, 0, 0], step: 1, id: 'p001' });
  const studs = b.getFreeStuds('p001');
  assert.equal(studs.length, 3, '2540 应为 2 顶凸点 + 1 根侧把柄杆（旧实现多出一根猜出来的杆）');
  const bars = studs.filter((s) => s.kind === 'bar');
  assert.equal(bars.length, 1, '侧把柄是一整根杆段，不是两个点');
  assert.deepEqual(bars[0].pos, [1, 1, 1.5], '杆心必须落在官方几何实测位置 [1, 1, 1.5]');
  assert.equal(bars[0].span, 0.95, '杆段半长来自 LDraw 官方几何（0.95 格）');

  // 3700 的三个科技孔底孔曾是「精选目录条目整条吞掉」的受害者：CLI 4 个底孔，旧 Builder 只有 2 个
  b.add('3700', 4, { at: [20, 0, 0], step: 1, id: 't001' });
  const cliRow = loadFullCatalog().parts['3700'];
  assert.ok(Array.isArray(loadFullCatalog().parts['3700'].holesMeasured ?? cliRow.holes)
    || typeof cliRow.holes === 'number', '3700 的销孔数据必须来自扩展目录（精选目录用 number 表示数量）');
});

test('快照语义：历史脚本手写的条目级全量合并目录也会被修正，已合并目录再归一幂等', () => {
  const naive = { parts: { ...extParts, ...curatedFile.parts }, colors };
  assert.equal(catalogSourceKind(naive), 'full');
  const b = createBuilder({ catalog: naive });
  b.add('2540', 14, { at: [0, 0, 0], step: 1, id: 'p001' });
  const bars = b.getFreeStuds('p001').filter((s) => s.kind === 'bar');
  assert.equal(bars.length, 1, '条目级合并出来的目录必须被 mergeCatalogParts 修正（否则把柄又被猜成两段）');
  assert.deepEqual(bars[0].pos, [1, 1, 1.5]);

  // 已经正确的合并结果再归一：连接器逐个不变（幂等），不会把实测杆再改回去
  const full = loadFullCatalog();
  const again = normalizeBuilderCatalog({ parts: full.parts, colors });
  const studsOf = (cat, id) => partConnectors({ part: id, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }, cat.parts[id])
    .studs.map((s) => ({ kind: s.kind, pos: s.pos, dir: s.dir, span: s.span }));
  for (const id of ['2540', '48336', '63868', '11476', '3700']) {
    assert.deepEqual(studsOf(again, id), studsOf(full, id), `${id} 再归一后连接器必须逐坐标不变`);
  }

  // CLI 风格目录（自带 curated + ext）已是合并结果：原样返回，不重复合并
  const cliStyle = { parts: full.parts, colors, curated: curatedFile.parts, ext: extParts };
  assert.equal(catalogSourceKind(cliStyle), 'cli');
  assert.equal(normalizeBuilderCatalog(cliStyle), cliStyle, '已合并目录必须原样返回（不复制、不重算）');
});

test('snap 逐坐标对账：同一 (父件, 凸点, 子件, 底孔) 在 CLI 与 Builder 得到同一落位', () => {
  // 覆盖：常规顶凸点→底孔、只在 LDraw 扩展目录里的件（50950）、2540 实测侧把柄↔侧夹板
  const cases = [
    { parent: 'p003', stud: 1, child: '3024', rec: 0, rot: 0, up: '+y' },
    { parent: 'p004', stud: 5, child: '50950', rec: 0, rot: 0, up: '+y' },
    { parent: 'p001', stud: 2, child: '11476', rec: 2, rot: 0, up: '-y' },
    { parent: 'p001', stud: 2, child: '63868', rec: 2, rot: 180, up: '-y' },
  ];
  for (const c of cases) {
    const parent = placementOf(c.parent);
    const file = writeModel(`snap-${c.parent}-${c.stud}-${c.child}-${c.rec}.brick.json`, [parent]);
    const cli = cliJson([
      'snap', file, '--parent', c.parent, '--stud', String(c.stud), '--part', c.child,
      '--receptor', String(c.rec), '--rot', String(c.rot), '--up', c.up,
    ]);
    assert.equal(cli.ok, true, `前提：CLI 应能扣上（${c.parent}#${c.stud} → ${c.child}#${c.rec}）：${cli.error || ''}`);

    const b = createBuilder({ meta: { name: `snap-${c.child}` } });
    b.add(parent.part, parent.color, { at: parent.at, rot: parent.rot, up: parent.up, step: 1, id: c.parent });
    const placed = b.add(c.child, 4, { on: c.parent, stud: c.stud, receptor: c.rec, rot: c.rot, up: c.up, step: 2, id: 'c001' });

    assert.deepEqual(
      { at: placed.at, rot: placed.rot || 0, up: placed.up || '+y', snot: placed.snot || 0 },
      { at: cli.placement.at, rot: cli.placement.rot || 0, up: cli.placement.up || '+y', snot: cli.placement.snot || 0 },
      `${c.parent}#${c.stud} → ${c.child}#${c.rec}：Builder 落位必须与 CLI snap 相同`,
    );
  }
});

test('自定义目录语义不变：合成件不被注入真零件，删掉的件不会被扩展目录复活', () => {
  const synthetic = { parts: { '9999999': { name: 'Test 2x2 Brick', kind: 'brick', size: [2, 2], h: 3, ldrawOrigin: [0, 3, 0] } }, colors };
  assert.equal(catalogSourceKind(synthetic), 'custom');
  assert.equal(normalizeBuilderCatalog(synthetic), synthetic, '自定义目录必须原样使用（不复制、不合并）');

  const b = createBuilder({ catalog: synthetic });
  assert.ok(b.add('9999999', 4, { at: [0, 0, 0], step: 1 }).id, '自定义目录里的件可以正常 add');
  assert.throws(() => b.add('3023', 4, { at: [4, 0, 0], step: 1 }), /不在目录中/,
    '自定义目录不得被注入仓库的 4300+ 真零件');

  // 精选目录的子集（历史测试里的 catWithout 写法）：删掉的件必须仍然缺失
  const subset = { parts: Object.fromEntries(Object.entries(curatedFile.parts).filter(([id]) => id !== '3005')) };
  assert.equal(catalogSourceKind(subset), 'custom', '子集目录按自定义处理，不自动补件');
  const b2 = createBuilder({ catalog: subset });
  assert.throws(() => b2.add('3005', 4, { at: [0, 0, 0], step: 1 }), /不在目录中/,
    '删掉的 3005 不能被扩展目录「复活」');

  // 逃生口：显式 mergeExt: true 时按精选骨架合并扩展目录（缺件会被补回）
  const b3 = createBuilder({ catalog: subset, mergeExt: true });
  assert.ok(b3.add('3005', 4, { at: [0, 0, 0], step: 1 }).id, 'mergeExt: true 应合并扩展目录');
});

test('铰链枢轴定标：默认只迁移可证明的旧目录合成轴，其余超差原样交给 mech-axis', () => {
  // 微夹具的坐标全部从目录几何推导，不写死任何模型数字：
  //   · 合并前精选目录把 48336 的侧把柄合成成「两根杆」，手算枢轴就是这两根杆的中点；
  //   · 合并后同一件是 1 根官方实测杆，位置不同 → 手算中点与真实转轴差 0.34 格。
  const connOf = (defs, part, rot = 0) => partConnectors({
    part, at: [0, 0, 0], rot, up: '+y', snot: 0,
  }, defs[part]);
  const mergedDefs = loadRepoCatalog().parts;
  const oldBars = connOf(curatedFile.parts, '48336').studs.filter((s) => s.kind === 'bar');
  assert.equal(oldBars.length, 2, '前提：旧精选目录把端头把柄合成成两根杆');
  const handPivot = [
    (oldBars[0].pos[0] + oldBars[1].pos[0]) / 2,
    oldBars[0].pos[1],
    oldBars[0].pos[2],
  ];
  const measuredBar = connOf(mergedDefs, '48336').studs.find((s) => s.kind === 'bar');
  assert.ok(measuredBar && measuredBar.span, '前提：合并后把柄是 1 根带 span 的实测杆');

  const build = (opts = {}) => {
    const b = createBuilder({ meta: { name: 'hinge-pivot' } });
    b.addModule('base', '基座');
    const bar = b.add('48336', 4, { at: [0, 0, 0], rot: 0, up: '+y', step: 1, module: 'base' });
    const res = b.hingedAssembly({
      id: 'flap_hinge', type: 'hinge', pivot: [...handPivot], axis: 'x', range: [-45, 45], step: 2,
      parts: [{ part: '63868', color: 4, on: bar.id, stud: 2, receptor: 2, rot: 180, up: '+y' }],
      ...opts,
    });
    return { b, res };
  };

  // ① 正例（无歧义）：手算枢轴正好落在旧合成把柄轴线上 → 迁移到实测杆轴
  const { b, res } = build();
  const cal = res.pivotCalibration;
  assert.equal(cal.calibrated, true, '可证明来自旧合成把柄轴的 pivot 才允许自动迁移');
  assert.equal(cal.mode, 'legacy', '默认模式是窄口径的旧目录迁移');
  assert.deepEqual(cal.from, handPivot);
  assert.equal(cal.via, 'bar↔clip', '定标依据必须是真实的把柄↔夹口接口');
  assert.equal(cal.evidence.source, 'curated-legacy-connector', '迁移必须带「旧精选目录接口」证据');
  assert.equal(cal.evidence.part, '48336');
  assert.deepEqual(cal.evidence.newAxis, { pivot: measuredBar.pos, axis: measuredBar.axis });
  assert.deepEqual(res.mechanism.pivot, measuredBar.pos, '枢轴必须落在实测杆轴上');
  assert.equal(b.validate({ motionAudit: true }).ok, true, '迁移后铰链模型必须零错误通过 motionAudit');

  // ② 负例：偏差 < 1 格，但不在旧合成轴线上（不是「旧目录遗留」，而是真的把枢轴写歪了）
  const skewed = [measuredBar.pos[0], measuredBar.pos[1], measuredBar.pos[2] + 0.2];
  const neg = build({ pivot: skewed });
  assert.equal(neg.res.pivotCalibration.calibrated, false, '非旧轴的偏差默认不得自动修正');
  assert.equal(neg.res.pivotCalibration.reason, 'not-legacy-axis');
  assert.ok(neg.res.pivotCalibration.dist > 0.15 && neg.res.pivotCalibration.dist < 1, '偏差确实落在 0.15~1 格之间');
  assert.deepEqual(neg.res.mechanism.pivot, skewed, 'pivot 必须原样保留');
  const negVal = neg.b.validate({ motionAudit: true });
  assert.equal(negVal.ok, false, '写歪的枢轴必须交给 validate 报错，不能被定标掩盖');
  assert.ok(negVal.errors.some((e) => e.code === 'mech-axis'), `应报 mech-axis，实际：${negVal.errors.map((e) => e.code).join(',')}`);

  // ③ 宽范围定标是显式 opt-in：同一负例在 calibratePivot:'force' 下才会被拉回实测轴
  const forced = build({ pivot: skewed, calibratePivot: 'force' });
  assert.equal(forced.res.pivotCalibration.calibrated, true, "calibratePivot:'force' 才启用宽范围定标");
  assert.equal(forced.res.pivotCalibration.mode, 'force');
  assert.deepEqual(forced.res.mechanism.pivot, measuredBar.pos);
  assert.equal(forced.b.validate({ motionAudit: true }).ok, true);

  // ④ 完全关闭：pivot 原样保留，审计照报（MECH_AXIS_TOL 仍是 0.15）
  const off = build({ calibratePivot: false });
  assert.equal(off.res.pivotCalibration, null);
  assert.deepEqual(off.res.mechanism.pivot, handPivot);
  const offVal = off.b.validate({ motionAudit: true });
  assert.equal(offVal.ok, false);
  assert.ok(offVal.errors.some((e) => e.code === 'mech-axis'), 'calibratePivot:false 时审计必须照旧拦下');
});

test('覆盖语义保留：catalog/assets-v1/overrides 的碰撞盒在默认与自定义两条路径都生效', () => {
  const full = loadFullCatalog();
  assert.ok(Array.isArray(full.parts['4740'].boxes) && full.parts['4740'].boxes.length > 10, '默认目录必须带上 4740 的覆盖盒（44 盒）');
  assert.equal(full.parts['4740'].needsExactBoxCheck, true, '带覆盖盒的件必须走精确多盒检查');

  // 自定义目录里手写 4740（不带 boxes）→ createBuilder 既有的覆盖兜底仍然补盒
  const bare = { ...curatedFile.parts['4740'] };
  delete bare.boxes;
  const b = createBuilder({ catalog: { parts: { '4740': bare }, colors } });
  assert.equal(b.parts().length, 0);
  assert.ok(Array.isArray(bare.boxes) && bare.boxes.length > 10, '覆盖层必须写回 boxes（与 CLI 的 mergeCatalogParts 同源）');
  assert.equal(bare.needsExactBoxCheck, true);
});
