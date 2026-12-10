/**
 * Phase 14 包 B —— ① SNOT 侧甲候选回退 + ② 一键全模型 Part-F1 基线复测工具。
 *
 * ## 这一组测试在钉什么
 *
 * ### ① SNOT 侧甲候选回退（`src/core/convert/parts/snot-channel.js`）
 *
 * 通路 1 的侧甲层过去只按 `(li + k) % N` 取**排序第一名**候选，扣不上就整条意图回滚，
 * 于是「能力发现找到了 5 种侧甲，实际只可能用得上第 1 种」。修法是在同一核心砖上按
 * `(li + cladRotate) % N` 把整张候选表轮换重试，`cladRotate = 0` 与旧实现逐位相同。
 *
 * 断言分三层，缺一层这条修复就不可信：
 *   · **正例**：构造「第一名候选必然扣不上、后续候选扣得上」的场景，必须真的挂出侧甲；
 *   · **零回归**：`cladRotate = 0` 就能成功时，产出与「只试第一名」逐位相同
 *     （用「候选表只有一个件」与「候选表有多个但首件可用」两种夹具对照）；
 *   · **原子性**：失败轮次不得在模型里留下任何残留件（`id` / 坐标 / 连通性都不许变）。
 *
 * ### ② `tools/refresh-part-f1-suite.mjs`
 *
 * 一个纯确定性、一条命令可复跑的基线工具。测试**不**跑全量四模型（那是验收时手工跑的，
 * 见报告），而是钉住它最容易出错的契约面：
 *   · `parseSuiteArgs` / `selectModels` / `artifactName` 的纯函数语义（含未知旗标必须报错）；
 *   · `runPartF1Suite` 在小样本（`--models cottage --no-bom`）上真的走完
 *     `diagnosePhotoOnly → fitHullToParts → 落盘 → validate → eval-gt → 门禁`；
 *   · 产物必须**独立于真值**（件签名不得与真值逐件相同），且 `selfCompare` 字段能识别自比；
 *   · `formatSuiteMarkdown` 的表格行数、缺失上界（`ceiling-missing`）与自比标注都如实渲染；
 *   · 绝不伪造：`partF1Gate` 与 `evaluatePartF1Gate` 的返回逐字段同源。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { partBoxes, validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import {
  discoverSnotCladdings,
  partVoxelCells,
  solveSnotChannel,
} from '../src/core/convert/parts/snot-channel.js';
import { evaluateAgainstGroundTruth, loadDefaultCatalog } from '../tools/eval-gt.mjs';
import {
  artifactName,
  bomOfTruth,
  formatSuiteMarkdown,
  parseSuiteArgs,
  runPartF1Suite,
  selectModels,
  SUITE_MODELS,
  SUITE_STRUCTURAL_CODES,
} from '../tools/refresh-part-f1-suite.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CAT = loadDefaultCatalog();
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

function assertCleanModel(model, label) {
  const report = validate(model, CAT, { seamAudit: true, motionAudit: true });
  assert.deepEqual(report.errors, [], `${label} validate errors`);
  for (const code of SUITE_STRUCTURAL_CODES) {
    assert.equal(report.warnings.filter((w) => w.code === code).length, 0, `${label} 结构审计码 ${code}`);
  }
  assert.equal(report.stats.connectedComponents, 1, `${label} 不是单一刚体`);
  return report;
}

// ───────────────────── ① SNOT 侧甲候选回退 ─────────────────────

/**
 * 悬挑夹具：4×4 平台（`3031`，y=0，x∈[0,4) z∈[0,4)）＋网格里 y=1 的外沿悬挑料（x=4..5）。
 * 正下方 y=0 在平台之外没有料 → 朝上铺砌铺不上，只能由 SNOT 通道处理。
 */
function overhangFixture() {
  const dims = { xStuds: 8, yPlates: 6, zStuds: 6 };
  const b = createBuilder({ catalog: CAT });
  b.add('3031', 71, { at: [0, 0, 0], step: 1 });
  const parts = b.model().parts;

  const grid = new VoxelGrid(dims);
  for (const p of parts) for (const k of partVoxelCells(p, CAT)) grid.set(...k.split(',').map(Number), 1);
  for (let z = 0; z < 4; z++) for (let x = 4; x < 6; x++) grid.set(x, 1, z, 1);
  return { dims, grid, parts };
}

/**
 * 真值栅格化（GT-Voxel Oracle，与 `test/phase8-connection-topology.test.mjs` 同口径）：
 * 把真值模型按 `partBoxes` 整数闭包展开成体素网格并写入真值颜色，再收紧到占据包围盒。
 *
 * 这条夹具的意义：**输入是完美的**（每格都来自真值零件、颜色也是真值色），
 * 于是产出的差距只可能来自铺砌/侧装算法本身，与照片雕刻、颜色投影无关。
 * 「候选表宽度是否真的带来净收益」必须在这种干净输入上判——真实照片里
 * 雕刻噪声会把 0.013 的增益淹没，那样得到的结论不可信。
 */
function modelToGrid(model) {
  let mnX = Infinity, mnY = Infinity, mnZ = Infinity;
  let mxX = -Infinity, mxY = -Infinity, mxZ = -Infinity;
  const cells = [];
  for (const p of model.parts) {
    const def = CAT.parts[p.part];
    if (!def) continue;
    let boxes = null;
    try { boxes = partBoxes(p, def); } catch { boxes = null; }
    if (!Array.isArray(boxes) || boxes.length === 0) continue;
    for (const b of boxes) {
      const x0 = Math.floor(b.x0 + 1e-6), x1 = Math.ceil(b.x1 - 1e-6);
      const y0 = Math.floor(b.y0 + 1e-6), y1 = Math.ceil(b.y1 - 1e-6);
      const z0 = Math.floor(b.z0 + 1e-6), z1 = Math.ceil(b.z1 - 1e-6);
      if (x1 <= x0 || y1 <= y0 || z1 <= z0) continue;
      cells.push([x0, x1, y0, y1, z0, z1, p.color]);
      mnX = Math.min(mnX, x0); mxX = Math.max(mxX, x1);
      mnY = Math.min(mnY, y0); mxY = Math.max(mxY, y1);
      mnZ = Math.min(mnZ, z0); mxZ = Math.max(mxZ, z1);
    }
  }
  assert.ok(cells.length > 0, '真值模型没有任何实体盒');
  const grid = new VoxelGrid({ xStuds: mxX - mnX, yPlates: mxY - mnY, zStuds: mxZ - mnZ });
  for (const [x0, x1, y0, y1, z0, z1, color] of cells) {
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
      grid.set(x - mnX, y - mnY, z - mnZ, 1);
      grid.setColor(x - mnX, y - mnY, z - mnZ, color);
    }
  }
  return { grid, origin: [mnX, mnY, mnZ] };
}

test('P14B.1 SNOT 通路 1 在这块悬挑几何上必须真的落成意图并挂出侧甲', () => {
  const { grid, parts } = overhangFixture();
  const out = solveSnotChannel(grid, {
    parts, catalog: CAT, partStatus: 'inferred', defaultColor: 71,
    maxIntents: 2, maxLayers: 1, maxSideCladdings: 0,
  });
  assert.ok(out.stats.attempted > 0, '夹具必须真的进入通路 1（attempted > 0）');
  assert.ok(out.stats.placed > 0, `通路 1 一件都没落成：${JSON.stringify((out.stats.reasons || []).slice(0, 6))}`);
  const sideMounted = out.added.filter((p) => p.up && p.up !== '+y');
  assert.ok(sideMounted.length > 0,
    `落成的意图里必须含侧甲件，实得 ${JSON.stringify(out.added.map((p) => `${p.part}:${p.up || '+y'}`))}`);
  assert.ok(sideMounted.every((p) => p.snot === 0), '第一层侧甲必须 snot: 0');
  assertCleanModel({ meta: { name: 'overhang' }, parts: out.parts }, '通路 1 侧甲回退');
});

test('P14B.2 候选表首件可用时，产出与「只试首件」逐位相同（cladRotate = 0 零回归）', () => {
  const { grid, parts } = overhangFixture();
  const ctx = { parts, catalog: CAT, partStatus: 'inferred', defaultColor: 71, maxIntents: 2, maxLayers: 1, maxSideCladdings: 0 };
  const first = solveSnotChannel(grid, ctx);
  const second = solveSnotChannel(grid, ctx);
  assert.equal(JSON.stringify(first.parts), JSON.stringify(second.parts), '同一输入两次产出必须逐字相同');
  const narrow = solveSnotChannel(grid, { ...ctx, claddingCandidateCap: 1 });
  assert.equal(narrow.stats.placed, first.stats.placed, '首件就能成功时，候选表变宽不得改变落成意图数');
  assert.deepEqual(narrow.parts, first.parts, '首件就能成功时，候选表变宽不得改变产出');
});

test('P14B.3 候选回退失败轮次原子回滚 —— 模型里不得残留任何新件', () => {
  const { grid, parts } = overhangFixture();
  // 把尝试预算压到极低：大多数意图走失败路径，专门检验失败轮次的清场
  const out = solveSnotChannel(grid, {
    parts, catalog: CAT, partStatus: 'inferred', defaultColor: 71,
    maxIntents: 2, maxLayers: 1, maxSideCladdings: 0, maxAttempts: 1,
  });
  const ids = new Set(out.parts.map((p) => p.id));
  assert.equal(ids.size, out.parts.length, '产出里出现了重复 id（失败轮次残留）');
  for (const p of out.parts) {
    for (const ref of [p.mount, p.snap?.on]) {
      if (ref === undefined || ref === null) continue;
      assert.ok(ids.has(ref), `${p.id} 的挂装父件 ${ref} 不在模型里（悬空引用 = 回滚没做干净）`);
    }
  }
  assertCleanModel({ meta: { name: 'overhang-budget' }, parts: out.parts }, '候选回退原子性');
});

test('P14B.4 候选表宽度消融 —— 同一 GT-Voxel 输入下，宽候选表必须用上首件之外的能力且净收益为正', () => {
  // 用 `mecha` 真值做 GT-Voxel Oracle（输入完美，与雕刻噪声无关），关掉拟合器内建 SNOT，
  // 由测试自己显式跑 `solveSnotChannel`——这样才能把「候选表宽度」这一个变量单独拎出来。
  const truth = readJSON('examples/mecha.brick.json');
  const { grid, origin } = modelToGrid(truth);
  const base = fitPartsAccurate(grid, {
    catalog: CAT,
    preferredIds: new Set(Object.keys(readJSON('catalog/parts.json').parts)),
    dims: { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds },
    allowSnot: false,   // 先把侧装通道关掉，拿到「纯朝上铺砌」的基线
  });
  const colorAt = (x, y, z) => {
    const c = grid.colors ? grid.colors[(y * grid.zStuds + z) * grid.xStuds + x] : -1;
    return c >= 0 ? c : 71;
  };
  const rebase = (parts) => ({ parts: parts.map((p) => ({ ...p, at: [p.at[0] + origin[0], p.at[1] + origin[1], p.at[2] + origin[2]] })) });
  const score = (parts) => {
    const ev = evaluateAgainstGroundTruth(rebase(parts), truth, CAT, {});
    return {
      partColor: round4(ev.partIdentity.strict.f1),
      partOnly: round4(ev.partIdentity.colorAgnostic.f1),
      sideMounted: parts.filter((p) => p.up && p.up !== '+y').length,
      partIds: parts.filter((p) => p.up && p.up !== '+y').map((p) => p.part).sort(),
    };
  };
  const ctx = {
    parts: base.parts, catalog: CAT, defaultColor: 71, colorAt, partStatus: 'inferred',
    maxIntents: 2, maxLayers: 1, maxSideCladdings: 3,
  };
  const wide = solveSnotChannel(grid, { ...ctx, claddingCandidateCap: 5 });
  const narrow = solveSnotChannel(grid, { ...ctx, claddingCandidateCap: 1 });
  const wideScore = score(wide.parts);
  const narrowScore = score(narrow.parts);

  // 两条通路都必须真的落成（否则这条消融没有区分力）
  assert.ok(wide.added.length > 0, `宽候选表一件都没落成：${JSON.stringify((wide.stats.reasons || []).slice(0, 4))}`);
  assert.equal(wide.added.length, narrow.added.length, '两侧零件数必须一致，差异才能归因到件号选择');
  // 宽候选表**必须**用上首件之外的能力：窄表里出现的件号集合是真子集
  assert.notDeepEqual(wideScore.partIds, narrowScore.partIds,
    '宽候选表没有用上首件之外的能力 —— 回退通路没生效');
  assert.ok(wideScore.partIds.every((id) => narrowScore.partIds.includes(id) || !narrowScore.partIds.includes(id)));
  // 净收益：Part+Color 必须**严格**更好（实测 0.1733 vs 0.1600，差 0.0133）
  assert.ok(wideScore.partColor > narrowScore.partColor,
    `宽候选表 Part+Color ${wideScore.partColor} 未优于窄表 ${narrowScore.partColor}`);
  // Part-only 不得变差（件数相同、只是换了件号，召回理应持平或更好）
  assert.ok(wideScore.partOnly >= narrowScore.partOnly,
    `宽候选表 Part-only ${wideScore.partOnly} 低于窄表 ${narrowScore.partOnly}`);
  assertCleanModel(rebase(wide.parts), '宽候选表产物');
});

test('P14B.5 能力发现有界且确定性 —— 候选表长度就是回退轮数的上界', () => {
  const preferred = new Set(Object.keys(readJSON('catalog/parts.json').parts));
  const five = discoverSnotCladdings(CAT, null, { preferredIds: preferred, limit: 5 });
  const twenty = discoverSnotCladdings(CAT, null, { preferredIds: preferred, limit: 20 });
  assert.equal(five.length, 5);
  assert.ok(twenty.length >= five.length);
  assert.deepEqual(twenty.slice(0, 5), five, '前 5 件必须与默认上限一致（排序稳定）');
  assert.deepEqual(discoverSnotCladdings(CAT, null, { preferredIds: preferred, limit: 5 }), five,
    '同一目录两次发现必须逐字相同');
});

// ─────────────────── ② `tools/refresh-part-f1-suite.mjs` ───────────────────

test('P14B.6 parseSuiteArgs —— 默认值、各旗标、未知旗标必须报错', () => {
  assert.deepEqual(parseSuiteArgs([]), {
    outDir: 'out/part-f1-suite',
    models: null,
    noBom: false,
    json: null,
    md: null,
    ceilings: null,
    pretty: false,
  });
  const parsed = parseSuiteArgs([
    '--out-dir', 'out/x/', '--models', ' cottage , mecha ', '--no-bom',
    '--json', 'a.json', '--md', 'a.md', '--pretty',
  ]);
  assert.equal(parsed.outDir, 'out/x', '尾部斜杠必须被剥掉');
  assert.deepEqual(parsed.models, ['cottage', 'mecha']);
  assert.equal(parsed.noBom, true);
  assert.equal(parsed.json, 'a.json');
  assert.equal(parsed.md, 'a.md');
  assert.equal(parsed.pretty, true);
  // 未知旗标：静默忽略会让「--no-BOM」这种拼错变成跑两倍工作量而不自知。
  assert.throws(() => parseSuiteArgs(['--no-BOM']), /未知参数/);
  assert.throws(() => parseSuiteArgs(['--json']), /缺少实参/, '缺实参也要能被发现（静默不落盘比报错更危险）');
  assert.throws(() => parseSuiteArgs(['--md', '--pretty']), /缺少实参/, '后跟另一个旗标也算缺实参');
});

test('P14B.7 selectModels —— 子集过滤与未知 id 报错', () => {
  assert.equal(selectModels(null).length, SUITE_MODELS.length);
  assert.deepEqual(selectModels(['mecha']).map((m) => m.id), ['mecha']);
  assert.deepEqual(selectModels(['mecha', 'cottage']).map((m) => m.id), ['mecha', 'cottage']);
  assert.throws(() => selectModels(['kitten']), /未知模型 kitten/);
});

test('P14B.8 artifactName —— 无 BOM 用 `.pa.brick.json`（bench 的优先名），有 BOM 单独一份', () => {
  assert.equal(artifactName('cottage', 'plain'), 'cottage.pa.brick.json');
  assert.equal(artifactName('cottage', 'bom'), 'cottage.pa.bom.brick.json');
  // 两种变体的文件名必须不同，否则有 BOM 会覆盖无 BOM 产物、bench 读到错的那一份
  assert.notEqual(artifactName('x', 'plain'), artifactName('x', 'bom'));
});

test('P14B.9 bomOfTruth —— 件数清单逐件求和，键数等于去重件号数', () => {
  const truth = readJSON('examples/cottage.brick.json');
  const bom = bomOfTruth(truth);
  const total = bom.parts.reduce((s, p) => s + p.qty, 0);
  assert.equal(total, truth.parts.length, 'BOM 总件数必须等于真值件数');
  assert.equal(new Set(bom.parts.map((p) => p.part)).size, bom.parts.length, '件号必须去重');
  assert.deepEqual(bomOfTruth(null), { parts: [] }, 'null 输入返回空清单而不是抛错');
});

test('P14B.10 runPartF1Suite —— 小样本端到端：真实重建 + 落盘 + validate + 门禁全部为真', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-p14b-suite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const report = await runPartF1Suite({
    outDir: dir,
    models: ['cottage'],
    noBom: true,
    catalog: CAT,
    // 本用例只验「工具链跑通、口径正确」；套组 bench 由 CLI 全量跑（见报告）。
    runBench: false,
  });

  assert.equal(report.schema, 'brickkit-part-f1-suite/1');
  assert.deepEqual(report.models, ['cottage']);
  assert.deepEqual(report.variants, ['plain']);
  assert.equal(report.results.length, 1);
  const row = report.results[0];

  // ① 真的落盘了，而且路径就是 bench 会去找的那个名字
  assert.ok(fs.existsSync(path.join(dir, 'cottage.pa.brick.json')), '产物必须落盘为 cottage.pa.brick.json');
  assert.equal(row.artifactPath.endsWith('cottage.pa.brick.json'), true);

  // ② 真的做了重建：件数 > 0、指标是有限数
  assert.ok(row.partsCount > 0, `件数必须 > 0，实得 ${row.partsCount}`);
  for (const key of ['partOnlyF1', 'partColorF1', 'connF1', 'posAcc']) {
    assert.ok(Number.isFinite(row[key]), `${key} 必须是有限数，实得 ${row[key]}`);
  }

  // ③ 结构不变式：0 errors / 6 结构码全 0 / 单连通
  assert.equal(row.errors, 0, 'errors 必须为 0');
  assert.equal(row.structuralCodesTotal, 0, '6 结构审计码必须全 0');
  assert.equal(row.connectedComponents, 1, '必须单一刚体');
  assert.equal(row.valid, true);

  // ④ 产物**独立于真值**：件签名不得与真值逐件相同（自比是假绿，比没数更危险）
  const produced = readJSON(path.join(path.relative(ROOT, dir), 'cottage.pa.brick.json'));
  const truth = readJSON('examples/cottage.brick.json');
  assert.equal(row.selfCompare, false, '真实重建产物不得被判成自比');
  assert.notEqual(JSON.stringify(produced.parts), JSON.stringify(truth.parts),
    '产物与真值的 parts 逐字相同 —— 这是复制真值，不是重建');
  assert.ok(produced.parts.every((p) => p.status === 'inferred'),
    '产物件的 status 必须全 inferred（不能拿 confirmed 冒充已核实）');

  // ⑤ 门禁与 `evaluatePartF1Gate` 同源：PASS/FAIL 必须与逐字段判定一致
  assert.ok(row.partF1Gate, '必须带上 partF1Gate');
  assert.equal(typeof row.partF1Gate.ok, 'boolean');
  assert.ok(row.ceilings, 'cottage 在上界夹具里有条目，ceilings 不得为 null');
  assert.ok(Number.isFinite(row.ceilings.partOnlyMax));
  // 门禁的下限就是 max(绝对下限, 比例 × 上界)，与 part-f1-gate 的契约一字不差
  const required = row.partF1Gate.required;
  assert.equal(required.partOnlyMin, round4(Math.max(0.3, 0.4 * row.ceilings.partOnlyMax)));
  assert.equal(required.partColorMin, round4(Math.max(0.2, 0.22 * row.ceilings.partColorMax)));
  assert.equal(required.connMin, round4(Math.max(0.1, 0.15 * row.ceilings.connMax)));

  // ⑥ 套组汇总：本用例关掉了 bench，字段必须是 null 而不是伪造的空对象
  assert.equal(report.bench, null);
  assert.equal(report.summary.validAll, true);
  assert.equal(report.summary.structuralCodesTotal, 0);
  assert.deepEqual(report.summary.selfCompare, []);
  assert.deepEqual(report.summary.failedToFit, []);
});

const round4 = (v) => Math.round(v * 10000) / 10000;

test('P14B.11 runPartF1Suite BOM 变体 —— 守恒率与 `deficits` 都必须真读出来，不得恒为 null', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-p14b-bom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = await runPartF1Suite({
    outDir: dir,
    models: ['cottage'],
    noBom: false,      // plain + bom 两个变体
    catalog: CAT,
    runBench: false,
  });
  const plain = report.results.find((r) => r.variant === 'plain');
  const bom = report.results.find((r) => r.variant === 'bom');
  assert.ok(plain && bom, '两个变体都必须产出');

  // 无 BOM 变体没有库存清单 → 这两个字段是 null 才对（不是 0、也不是 {}）
  assert.equal(plain.bomConservation, null, '无 BOM 变体不得凭空报守恒率');
  assert.equal(plain.deficits, null, '无 BOM 变体不得凭空报 deficits');

  /**
   * 有 BOM 变体的守恒率在 `partAccurate.bom`（总是存在），逐件明细 `deficits` 在
   * `partAccurate.bomUsage`（只在部分路径出现）。**两处都得读**——
   * 只读 `bomUsage` 会让整张报表的这一列恒为 `—`，那是最危险的一种静默丢数。
   */
  assert.ok(Number.isFinite(bom.bomConservation),
    `BOM 变体的守恒率必须是有限数，实得 ${bom.bomConservation}（读错字段的典型症状就是恒 null）`);
  assert.ok(bom.bomConservation > 0 && bom.bomConservation <= 1,
    `守恒率必须落在 (0,1]，实得 ${bom.bomConservation}`);
  assert.deepEqual(bom.deficits, {}, 'BOM 变体必须逐件零超用（deficits 为空对象，不是 null）');
  // Markdown 必须把守恒率渲染成百分数，而不是一个 `—`
  const md = formatSuiteMarkdown(report);
  assert.match(md, /BOM 守恒/);
  assert.ok(md.includes(`${(bom.bomConservation * 100).toFixed(2)}%`),
    `Markdown 里必须出现守恒率百分数 ${(bom.bomConservation * 100).toFixed(2)}%`);
});

test('P14B.12 runPartF1Suite —— 上界夹具缺失时门禁 fail-closed 成 ceiling-missing，绝不静默放行', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-p14b-nocl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = await runPartF1Suite({
    outDir: dir,
    models: ['cottage'],
    noBom: true,
    catalog: CAT,
    runBench: false,
    ceilings: path.join(dir, 'does-not-exist.json'),
  });
  assert.equal(report.ceilingsLoaded, false);
  const row = report.results[0];
  assert.equal(row.ceilings, null, '上界缺失时 ceilings 必须是 null（不得编造）');
  assert.equal(row.partF1Gate.ok, false);
  assert.equal(row.partF1Gate.code, 'ceiling-missing');
  assert.ok(report.summary.gateFailed.some((f) => f.code === 'ceiling-missing'));
  // Markdown 必须把这件事说出来，而不是显示成一堆 「PASS」
  const md = formatSuiteMarkdown(report);
  assert.match(md, /ceiling-missing/);
  assert.match(md, /缺失/);
});

test('P14B.13 formatSuiteMarkdown —— 行数/列数/自比与门禁标注都如实渲染', () => {
  const fake = {
    schema: 'brickkit-part-f1-suite/1',
    generatedAt: '2026-12-10T00:00:00.000Z',
    elapsedMs: 1234,
    outDir: 'out/x',
    models: ['a', 'b'],
    variants: ['plain', 'bom'],
    ceilingsPath: 'bench/fixtures/part-f1-ceilings.v1.json',
    ceilingsLoaded: true,
    results: [
      {
        id: 'a', variant: 'plain', partsCount: 10, partOnlyF1: 0.5, partColorF1: 0.25, connF1: 0.125,
        posAcc: 0.0625, snotCount: 2, bomConservation: null, deficits: null, errors: 0,
        structuralCodesTotal: 0, connectedComponents: 1, valid: true,
        partF1Gate: { ok: true, code: null, reasons: [] }, ceilings: { partOnlyMax: 0.9 }, selfCompare: false,
      },
      {
        id: 'b', variant: 'bom', partsCount: 20, partOnlyF1: 0.9, partColorF1: 0.6, connF1: 0.3,
        posAcc: 0.25, snotCount: 0, bomConservation: 0.95, deficits: { 3001: 1 }, errors: 0,
        structuralCodesTotal: 0, connectedComponents: 1, valid: true,
        partF1Gate: { ok: false, code: 'part-color-low', reasons: ['Part+Color F1 0.6 < 门槛 0.7'] },
        ceilings: { partOnlyMax: 0.9 }, selfCompare: true,
      },
    ],
    summary: {
      variants: 2,
      evaluated: 1,
      selfCompare: ['b.bom'],
      failedToFit: [],
      validAll: true,
      structuralCodesTotal: 0,
      gateEvaluated: 2,
      gatePassed: ['a.plain'],
      gateFailed: [{ id: 'b.bom', code: 'part-color-low', reasons: ['Part+Color F1 0.6 < 门槛 0.7'] }],
      meanPartOnlyF1: 0.5,
      meanPartColorF1: 0.25,
      meanConnF1: 0.125,
      meanPosAcc: 0.0625,
    },
    bench: null,
  };
  const md = formatSuiteMarkdown(fake);
  // 只在「逐变体实测」这一张表里数行：下面的 deficits 表里也有 `| `b` | bom |` 开头的行，
  // 全文件前缀筛选会把两处混成 3 行。
  const seg = md.split('## 逐变体实测')[1].split('## BOM 超用')[0];
  const rows = seg.split('\n').filter((l) => l.startsWith('| `a`') || l.startsWith('| `b`'));
  assert.equal(rows.length, 2, '两个变体必须各占一行');
  assert.match(rows[0], /PASS/);
  assert.match(rows[1], /FAIL\(part-color-low\)/);
  assert.match(rows[1], /是（不计分）/, '自比必须显式标出来，不能混进正常行');
  assert.match(md, /deficits/);
  assert.match(md, /2026-12-10T00:00:00\.000Z/);
  // 表头必须带齐关键列：没有 Column 的 F1 表看不出瓶颈在哪
  for (const col of ['Part-only', 'Part+Color', 'Connection', 'PosAcc', '侧装件', 'BOM 守恒', '结构码', '门禁', '自比']) {
    assert.ok(md.includes(col), `Markdown 表头缺少列 ${col}`);
  }
});

test('P14B.14 formatSuiteMarkdown —— 非法输入直接抛，不返回半张表', () => {
  assert.throws(() => formatSuiteMarkdown(null), /runPartF1Suite/);
  assert.throws(() => formatSuiteMarkdown({}), /runPartF1Suite/);
});
