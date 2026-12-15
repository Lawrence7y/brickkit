/**
 * `src/core/repair-visible.js` + `tools/repair-visible.mjs` 的回归（「可见特征保护 + 最小改动修复候选」）。
 *
 * 这里钉住的是**判据**，不是观感：
 *   1. **可重复成功**：同一份输入跑两次，报告逐字节相同、产物逐字节相同，且产物自身
 *      `validate` 干净（零错误零警告）——候选不是「看起来能装」，是物理上通过全部审计。
 *   2. **无解必须明说**：没有候选时 `status='no-solution'` + `noSolution.reason` + 逐故障
 *      的拒绝计数，CLI 退出码 1，且**绝不写盘**。
 *   3. **锁定证据件零改动**：`--lock` 给的件不得被删除 / 换色 / 移动 / 换件号；哪怕它是
 *      唯一的故障件，也只能得到 `locked` 拒绝与无解，不能「顺手挪一下就好了」。
 *   4. **不新增 error / warning**：每条候选的 `added` 必须为空；「删掉支撑件让上面那件悬空」
 *      这种改动必须被 `new-error` 拒绝（见 fixture `bridge`）。
 *   5. **保留原件身份**：产物零件 id / 件号 / 颜色 / 步序一律原样，只允许「某件被移动」或
 *      「某件消失」；`--out` 拒绝覆盖输入文件，被拒时输入文件字节不变。
 *
 * 夹具都是本文件用显式 `at` 手搭的最小合成模型（不是照片重建产物、不冒充实拍真值）：
 * `3001` = 砖 2×4（x 4 格 / z 2 格 / 3 片高），`3004` = 砖 1×2（x 2 格 / z 1 格 / 3 片高）。
 * 选它们是因为尺寸/凸点/底孔都来自合并目录的实测接口，断言的坐标可以手算复核。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { mergeCatalogParts, partConnectors, partsConnected, validate } from '../src/core/core.js';
import {
  DEFAULT_LIMITS,
  FAULT_CODES,
  REPAIR_FORMAT,
  REPAIR_VERSION,
  VALIDATE_OPTS,
  diagnoseFaults,
  diffParts,
  issueKeysOf,
  lockViolations,
  newIssueKeys,
  repairVisible,
  resolveLocks,
  snapPlacements,
} from '../src/core/repair-visible.js';
import { checkOutputPath, catalogForModel, loadRepoCatalog, parseArgs, runRepair } from '../tools/repair-visible.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = loadRepoCatalog(ROOT);

const clone = (v) => JSON.parse(JSON.stringify(v));
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const modelOf = (parts, extra = {}) => ({
  format: 'brickbuild', version: '0.2', meta: { name: 'repair-visible fixture' },
  steps: [{ n: 1 }, { n: 2 }], ...extra, parts: parts.map((p) => ({ color: 4, rot: 0, up: '+y', step: 1, ...p })),
});

/* ─────────────────────────── 夹具 ─────────────────────────── */

/**
 * `floating`：p2 悬在底座正上方 1 片处（未扣合）。
 * 唯一的最小改动是「往下扣 1 片」`at: [1,4,0] → [1,3,0]`（位移 0.4 格 = 1 片）。
 */
const FLOATING = modelOf([
  { id: 'p1', part: '3001', at: [0, 0, 0] },
  { id: 'p2', part: '3004', at: [1, 4, 0] },
]);

/**
 * `collision` + `new-error` 门禁：p2 与 p3 都扣在底座上、彼此重叠；
 * p4 只靠 p3 顶着（它的底孔对不上 p2 的凸点）——所以「删 p3」会让 p4 悬空
 * （必须被 `new-error` 拒绝），而「挪 p2 / 删 p2」是可行解。
 */
const COLLISION = modelOf([
  { id: 'p1', part: '3001', at: [0, 0, 0] },
  { id: 'p2', part: '3004', at: [1, 3, 0] },
  { id: 'p3', part: '3004', at: [2, 3, 0] },
  { id: 'p4', part: '3004', at: [3, 6, 0] },
]);

/**
 * `mating`：p2 落在地面上（validate 认为它「站得住」，不会报悬空），
 * 但它的 `snap.on` 声明的是 p1 的第 0 号凸点，实际上两件没有任何连接器配对。
 */
const MATING = modelOf([
  { id: 'p1', part: '3001', at: [0, 0, 0] },
  { id: 'p2', part: '3004', at: [1, 0, 2], snap: { on: 'p1', stud: 0, receptor: 0 } },
]);

/** `locked`：与 FLOATING 同形，但悬空件被锁定证据件保护。 */
const LOCKED = FLOATING;

/** 干净模型：没有任何局部故障。 */
const CLEAN = modelOf([
  { id: 'p1', part: '3001', at: [0, 0, 0] },
  { id: 'p2', part: '3004', at: [1, 3, 0] },
]);

/** 两件抱团悬空、且远离底座（超出 `reach`）：唯一可行的修复是整簇删。 */
const CLUSTER2 = modelOf([
  { id: 'p1', part: '3001', at: [0, 0, 0] },
  { id: 'p2', part: '3004', at: [40, 10, 0] },
  { id: 'p3', part: '3004', at: [40, 13, 0], snap: { on: 'p2', stud: 0, receptor: 0 } },
]);

/** 远处悬空（超出 `reach`），配合 `--no-remove` 时无解。 */
const FAR = modelOf([
  { id: 'p1', part: '3001', at: [0, 0, 0] },
  { id: 'p2', part: '3004', at: [40, 4, 0] },
]);

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'astra-repair-visible-'));
function writeModel(dir, name, model) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${JSON.stringify(model, null, 2)}\n`);
  return file;
}

/* ─────────────────────────── 1. 可重复成功 ─────────────────────────── */

test('可重复成功：悬空件被吸附回合法凸点，报告与产物两次逐字节相同', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'floating.brick.json', FLOATING);
  const outFile = path.join(dir, 'floating.repaired.brick.json');
  const before = fs.readFileSync(modelFile, 'utf8');

  const first = runRepair({ argv: [modelFile, '--out', outFile], cwd: dir });
  assert.equal(first.exitCode, 0, first.message ?? JSON.stringify(first.report?.noSolution));
  const firstOut = fs.readFileSync(outFile, 'utf8');

  const second = runRepair({ argv: [modelFile, '--out', outFile, '--force'], cwd: dir });
  assert.equal(second.exitCode, 0, second.message ?? '第二次运行应当同样成功');
  const secondOut = fs.readFileSync(outFile, 'utf8');

  // 报告逐字节相同（无时间戳、无随机 id、无运行期状态）
  assert.equal(JSON.stringify(second.report), JSON.stringify(first.report), '两次运行的报告必须完全一致');
  assert.equal(secondOut, firstOut, '两次写出的模型必须逐字节相同');

  // 源文件一个字节都没动
  assert.equal(fs.readFileSync(modelFile, 'utf8'), before, '默认只读：源模型不得被改写');

  const report = first.report;
  assert.equal(report.format, REPAIR_FORMAT);
  assert.equal(report.version, REPAIR_VERSION);
  assert.equal(report.status, 'repair-candidate');
  assert.equal(report.ok, true);
  assert.equal(report.faults.length, 1);
  assert.equal(report.faults[0].code, 'floating');
  assert.deepEqual(report.faults[0].parts, ['p2']);

  const chosen = report.candidates.find((c) => c.id === report.chosen);
  assert.ok(chosen, 'chosen 必须指向候选表里的一条');
  assert.equal(chosen.id, report.candidates[0].id, 'chosen 必须是排序第一的候选');
  assert.equal(chosen.kind, 'snap');
  assert.equal(chosen.changeCount, 1);
  assert.deepEqual(chosen.added, { errors: [], warnings: [] }, '候选不得新增错误或警告');
  assert.equal(chosen.remaining.errors, 0);
  assert.equal(chosen.remaining.warnings, 0);
  assert.deepEqual(chosen.changes.map((c) => c.id), ['p2']);
  assert.equal(chosen.changes[0].op, 'edit');
  assert.deepEqual(chosen.changes[0].from.at, [1, 4, 0]);
  assert.deepEqual(chosen.changes[0].to.at, [1, 3, 0], '唯一的最小改动是向下扣 1 片');
  assert.ok(Math.abs(chosen.displacement - 0.4) < 1e-6, `位移应是 1 片 = 0.4 格，收到 ${chosen.displacement}`);

  // 产物：通过全审计、身份保留、写盘自检通过
  const written = JSON.parse(firstOut);
  const check = validate(written, CATALOG, VALIDATE_OPTS);
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.deepEqual(check.warnings, []);
  assert.deepEqual(written.parts.map((p) => p.id), FLOATING.parts.map((p) => p.id), '零件 id 集合与顺序必须原样保留');
  for (const [i, p] of written.parts.entries()) {
    assert.equal(p.part, FLOATING.parts[i].part, '件号不得改变');
    assert.equal(p.color, FLOATING.parts[i].color, '颜色不得改变');
    assert.equal(p.step, FLOATING.parts[i].step, '步序不得改变');
  }
  assert.equal(report.write.written, true);
  assert.equal(report.write.sha256, sha256(firstOut));
  assert.deepEqual(report.write.validated, { errors: 0, warnings: 0 });
});

test('候选排序：剩余错误数优先、其次改动件数，且每条都不新增问题', () => {
  for (const fixture of [FLOATING, COLLISION, MATING]) {
    const result = repairVisible(fixture, CATALOG, {});
    assert.equal(result.ok, true, '这三个夹具都应当有解');
    assert.ok(result.candidates.length >= 1);
    for (const c of result.candidates) {
      assert.deepEqual(c.added.errors, [], `${c.id}：不得新增错误`);
      assert.deepEqual(c.added.warnings, [], `${c.id}：不得新增警告`);
      assert.ok(c.changeCount >= 1, '改动件数至少为 1');
      assert.equal(c.changes.length, c.changeCount);
    }
    for (let i = 1; i < result.candidates.length; i++) {
      const a = result.candidates[i - 1];
      const b = result.candidates[i];
      const key = (x) => [x.remaining.errors, x.changeCount];
      const [ae, ac] = key(a);
      const [be, bc] = key(b);
      assert.ok(ae < be || (ae === be && ac <= bc), `排序必须按（剩余错误数 → 改动件数）单调：${a.id}=[${ae},${ac}] 在 ${b.id}=[${be},${bc}] 之前`);
    }
  }
});

/* ─────────────────────────── 2. 无解必须明说 ─────────────────────────── */

test('无解（超距 + 禁删）：明确报 no-candidate，退出码 1，且不写任何文件', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'far.brick.json', FAR);
  const outFile = path.join(dir, 'far.repaired.brick.json');

  const run = runRepair({ argv: [modelFile, '--no-remove', '--out', outFile], cwd: dir });
  assert.equal(run.exitCode, 1);
  assert.equal(run.report.status, 'no-solution');
  assert.equal(run.report.ok, false);
  assert.deepEqual(run.report.candidates, []);
  assert.equal(run.report.chosen, null);
  assert.equal(run.report.noSolution.reason, 'no-candidate');
  assert.equal(run.report.policy.allowRemove, false);
  assert.deepEqual(run.report.policy.families, ['snap'], '禁删时只允许吸附家族');
  assert.ok(run.report.noSolution.perFault.length >= 1);
  const reasons = run.report.noSolution.perFault[0].rejected;
  assert.ok(reasons['no-placement'] >= 1, `应记录「超距无落位」，收到 ${JSON.stringify(reasons)}`);
  assert.ok(reasons['remove-disabled'] >= 1, `应记录「删除被策略禁用」，收到 ${JSON.stringify(reasons)}`);
  assert.equal(fs.existsSync(outFile), false, '无解时 --out 不得创建文件');
  assert.deepEqual(run.report.write, { requested: true, written: false, refused: '无解：没有任何通过门禁的候选，未写盘' });
});

test('无故障模型：报 no-fault，而不是「无解」式的失败', () => {
  const result = repairVisible(CLEAN, CATALOG, {});
  assert.equal(result.ok, false);
  assert.equal(result.status, 'no-solution');
  assert.deepEqual(result.faults, []);
  assert.equal(result.noSolution.reason, 'no-fault');
  assert.equal(result.baseline.errors, 0);
});

test('悬空簇：不允许只删其中一件（留着的那几件仍然浮着），只给整簇删除', () => {
  const result = repairVisible(CLUSTER2, CATALOG, {});
  assert.equal(result.ok, true);
  assert.equal(result.candidates.length, 1, JSON.stringify(result.candidates.map((c) => [c.kind, c.parts])));
  const only = result.candidates[0];
  assert.equal(only.kind, 'remove-cluster');
  assert.equal(only.changeCount, 2, '整簇删除的改动件数 = 簇大小');
  assert.deepEqual(only.changes.map((c) => c.id), ['p2', 'p3']);
  assert.equal(only.destructive, true);
  assert.ok(!result.candidates.some((c) => c.kind === 'remove'), '不得提供「只删 p2」这种半截修复');
  assert.equal(only.remaining.errors, 0, '删除整簇后底座保持干净');
  // 簇 ≤ maxClusterRemove，所以是可行解；超过上限时必须明确报 cluster-too-large
  const big = modelOf([
    { id: 'p1', part: '3001', at: [0, 0, 0] },
    { id: 'p2', part: '3004', at: [40, 10, 0] },
    { id: 'p3', part: '3004', at: [40, 13, 0], snap: { on: 'p2', stud: 0, receptor: 0 } },
    { id: 'p4', part: '3004', at: [40, 16, 0], snap: { on: 'p3', stud: 0, receptor: 0 } },
    { id: 'p5', part: '3004', at: [40, 19, 0], snap: { on: 'p4', stud: 0, receptor: 0 } },
  ]);
  const tooBig = repairVisible(big, CATALOG, {});
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.noSolution.reason, 'no-candidate');
  assert.ok(tooBig.rejected.some((r) => r.reason === 'cluster-too-large'), JSON.stringify(tooBig.rejected.map((r) => r.reason)));
});

/* ─────────────────────────── 3. 锁定证据件保护 ─────────────────────────── */

test('保护：锁定证据件是唯一故障件时，所有候选被 locked 拒绝并报无解', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'locked.brick.json', LOCKED);
  const outFile = path.join(dir, 'locked.repaired.brick.json');

  const run = runRepair({ argv: [modelFile, '--lock', 'p2', '--out', outFile], cwd: dir });
  assert.equal(run.exitCode, 1);
  assert.deepEqual(run.report.locks.evidence, ['p2']);
  assert.deepEqual(run.report.candidates, []);
  assert.equal(run.report.noSolution.reason, 'no-candidate');
  const rejection = run.report.rejected.find((r) => r.reason === 'locked');
  assert.ok(rejection, '必须留下 locked 拒绝记录');
  assert.deepEqual(rejection.ops.map((o) => o.id), ['p2']);
  assert.ok(run.report.rejected.some((r) => r.kind === 'snap' && r.reason === 'locked'), '移动被拒');
  assert.ok(run.report.rejected.some((r) => r.kind === 'remove' && r.reason === 'locked'), '删除被拒');
  assert.equal(fs.existsSync(outFile), false);
  assert.deepEqual(run.report.parts.map((p) => p.at), [[0, 0, 0], [1, 4, 0]], '报告保留输入落位，锁定件没有被挪走');
});

test('保护：锁定件以外的故障照常给候选，且没有任何候选碰锁定件', () => {
  // p2 悬空（可修）＋ p4 也悬空但被锁：候选只能落在 p2 上，p4 必须原样保留。
  const model = modelOf([
    { id: 'p1', part: '3001', at: [0, 0, 0] },
    { id: 'p2', part: '3004', at: [1, 4, 0] },
    { id: 'p4', part: '3004', at: [40, 4, 0] },
  ]);
  const result = repairVisible(model, CATALOG, { locked: ['p4'] });
  assert.equal(result.ok, true);
  assert.ok(result.candidates.length >= 1);
  for (const c of result.candidates) {
    assert.ok(!c.changes.some((ch) => ch.id === 'p4'), `${c.id} 不得改动锁定件 p4`);
    assert.ok(!c.parts.includes('p4'), `${c.id} 不应被派给 p4 的故障`);
  }
  // p4 自己那条故障无解，但要留下 locked 记录
  const p4FaultReject = result.rejected.filter((r) => r.reason === 'locked' && r.ops.some((o) => o.id === 'p4'));
  assert.ok(p4FaultReject.length >= 1, '锁定件的故障必须留下 locked 拒绝');
});

test('保护：lockViolations 对删除/换色/移动/换件号逐条拦截', () => {
  const model = modelOf([
    { id: 'p1', part: '3001', at: [0, 0, 0] },
    { id: 'p2', part: '3004', at: [1, 3, 0], snap: { on: 'p1', stud: 0, receptor: 0 } },
  ]);
  // p1 被 p2 用 snap.on 指着 → 进入 frozen（可删不可挪）；显式锁定 p2 → evidence。
  const locks = resolveLocks(model, { locked: ['p2'] });
  assert.deepEqual(locks.evidence, ['p2']);
  assert.ok(locks.frozen.includes('p1'), 'snap.on 的父件应被冻结（不可移动）');
  assert.equal(locks.movable('p2'), false, '证据件不可移动');
  assert.equal(locks.removable('p2'), false, '证据件不可删除');
  assert.equal(locks.movable('p1'), false, '父件锚点不可移动');
  assert.equal(locks.removable('p1'), true, '父件锚点仍可删除（没有任何声明禁止）');

  const before = clone(model.parts);
  const recolored = clone(model.parts); recolored[1].color = 5;
  const moved = clone(model.parts); moved[1].at = [0, 3, 0];
  const replaced = clone(model.parts); replaced[1].part = '3001';
  const removed = [clone(model.parts)[0]];

  assert.deepEqual(lockViolations(diffParts(before, recolored), locks).map((v) => v.action), ['recolor']);
  assert.deepEqual(lockViolations(diffParts(before, moved), locks).map((v) => v.action), ['move']);
  // 换件号不改落位：只算 replace（换件号本身已被锁死拒绝，不需再报一条 move）
  assert.deepEqual(lockViolations(diffParts(before, replaced), locks).map((v) => v.action), ['replace']);
  assert.deepEqual(lockViolations(diffParts(before, removed), locks).map((v) => v.action), ['remove']);
  assert.deepEqual(lockViolations(diffParts(before, clone(model.parts)), locks), [], '没有改动就没有违规');
});

/* ─────────────────────────── 4. 不新增错误 / 警告 ─────────────────────────── */

test('门禁：删掉唯一支撑件导致上面那件悬空，必须被 new-error 拒绝', () => {
  const result = repairVisible(COLLISION, CATALOG, {});
  assert.equal(result.ok, true);
  const removeP3 = result.rejected.find((r) => r.kind === 'remove' && r.reason === 'new-error' && r.ops[0].id === 'p3');
  assert.ok(removeP3, `应记录「删 p3 会让 p4 悬空」，实际拒绝清单：${JSON.stringify(result.rejected.map((r) => `${r.kind}:${r.reason}:${r.ops.map((o) => o.id)}`))}`);
  assert.ok(removeP3.detail.some((k) => k.includes('floating')), `拒绝原因应指向 floating，收到 ${JSON.stringify(removeP3.detail)}`);
  // 同一故障仍有可行解（挪 p2 或删 p2）
  assert.ok(result.candidates.some((c) => c.parts.includes('p2')), '碰撞对里至少有一件是可动的');
  assert.equal(result.chosen, result.candidates[0].id);
});

test('问题键：悬空从 3 件修到 2 件不算「新增错误」，真新增才算', () => {
  const floating3 = {
    errors: [{ code: 'floating', parts: ['a', 'b', 'c'], msg: '3 件悬空' }],
    warnings: [],
  };
  const floating2 = {
    errors: [{ code: 'floating', parts: ['b', 'c'], msg: '2 件悬空' }],
    warnings: [],
  };
  const floating1plus = {
    errors: [{ code: 'floating', parts: ['b', 'c', 'd'], msg: '3 件悬空' }],
    warnings: [],
  };
  const keys3 = issueKeysOf(floating3, new Map());
  const keys2 = issueKeysOf(floating2, new Map());
  const keys1p = issueKeysOf(floating1plus, new Map());
  assert.equal(keys3.errors.size, 3, 'floating 必须按零件拆成三条键');
  assert.deepEqual(newIssueKeys(keys3.errors, keys2.errors), [], '少一件悬空不是新增错误');
  assert.equal(newIssueKeys(keys3.errors, keys1p.errors).length, 1, '多出一件悬空才是新增错误');
});

/* ─────────────────────────── 5. 扣合偏差与落位枚举 ─────────────────────────── */

test('扣合偏差：snap.on 没扣上（但零件踩在地面上）会被诊断出来，并能被声明落位修复', () => {
  const diagnosis = diagnoseFaults(MATING, CATALOG);
  assert.equal(diagnosis.report.ok, true, '这种偏差不会被 validate 报成 error——正是它需要单独诊断的原因');
  assert.equal(diagnosis.faults.length, 1);
  assert.equal(diagnosis.faults[0].code, 'mating');
  assert.deepEqual(diagnosis.faults[0].parts, ['p2']);
  assert.equal(diagnosis.faults[0].detail.kind, 'snap-not-mated');
  assert.equal(diagnosis.faults[0].detail.parent, 'p1');

  const result = repairVisible(MATING, CATALOG, {});
  assert.equal(result.ok, true);
  const chosen = result.candidates.find((c) => c.id === result.chosen);
  assert.equal(chosen.kind, 'snap');
  assert.equal(chosen.declared, true, '声明落位应排在首位（先把记录里的那对连接器扣回去）');
  assert.deepEqual(chosen.changes[0].to.at, [0, 3, 0], 'p1 第 0 号凸点在 (0.5,3,0.5)，p2 的 0 号底孔在原点 → at [0,3,0]');
  const after = chosen.model;
  const p1 = after.parts.find((p) => p.id === 'p1');
  const p2 = after.parts.find((p) => p.id === 'p2');
  assert.equal(partsConnected(p2, CATALOG.parts[p2.part], p1, CATALOG.parts[p1.part]), true, '修复后必须真实扣合');
});

test('落位枚举：位移升序、声明落位最先、结果确定可复现', () => {
  const a = snapPlacements(MATING, CATALOG, 'p2', {});
  const b = snapPlacements(MATING, CATALOG, 'p2', {});
  assert.deepEqual(a, b, '同一输入的落位枚举必须完全一致');
  assert.ok(a.placements.length >= 2);
  assert.equal(a.placements[0].declared, true, '第一条必须是声明落位');
  for (let i = 2; i < a.placements.length; i++) {
    assert.ok(a.placements[i - 1].dist <= a.placements[i].dist + 1e-9, '声明落位之后必须按位移升序');
  }
  for (const pl of a.placements) {
    assert.ok(pl.parent !== 'p2', '父件不能是自己');
    assert.ok(Number.isInteger(pl.stud) && Number.isInteger(pl.receptor));
  }
  // 找不到父件（孤立件）时必须给出明确原因而不是抛错
  const lonely = modelOf([{ id: 'x', part: '3004', at: [100, 100, 100] }]);
  const none = snapPlacements(lonely, CATALOG, 'x', {});
  assert.deepEqual(none.placements, []);
});

/* ─────────────────────────── 6. 写盘护栏与只读性 ─────────────────────────── */

test('拒绝覆盖源文件：--out 指向输入模型时退出码 2，源文件字节不变', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'self.brick.json', FLOATING);
  const before = fs.readFileSync(modelFile, 'utf8');
  const reportFile = path.join(dir, 'refused.json');
  const run = runRepair({ argv: [modelFile, '--out', modelFile, '--force', '--report', reportFile], cwd: dir });
  assert.equal(run.exitCode, 2);
  assert.match(run.message ?? '', /拒绝覆盖输入模型/);
  assert.equal(fs.readFileSync(modelFile, 'utf8'), before, '被拒时输入文件一个字节都不能变');
  // 拒绝原因必须留得下来：报告路径合法时照写
  const written = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(written.write.written, false);
  assert.match(written.write.refused, /拒绝覆盖输入模型/);
  assert.deepEqual(written.write.reportPath, { written: true, path: reportFile });
});

test('拒绝覆盖既有文件：--out 指向已存在的别的文件时必须 --force', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'm.brick.json', FLOATING);
  const other = path.join(dir, 'other.json');
  fs.writeFileSync(other, '{}\n');

  const refused = runRepair({ argv: [modelFile, '--out', other], cwd: dir });
  assert.equal(refused.exitCode, 2);
  assert.match(refused.message ?? '', /已存在/);
  assert.equal(fs.readFileSync(other, 'utf8'), '{}\n', '被拒时既有文件不得被改写');

  const forced = runRepair({ argv: [modelFile, '--out', other, '--force'], cwd: dir });
  assert.equal(forced.exitCode, 0);
  assert.equal(forced.report.write.written, true);
  assert.equal(JSON.parse(fs.readFileSync(other, 'utf8')).parts.length, FLOATING.parts.length);
});

test('拒绝输出路径冲突：--report 不得指向输入模型，也不得与 --out 同路径', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'm.brick.json', FLOATING);
  const outFile = path.join(dir, 'out.brick.json');

  const sameAsInput = runRepair({ argv: [modelFile, '--report', modelFile, '--force'], cwd: dir });
  assert.equal(sameAsInput.exitCode, 2);
  assert.match(sameAsInput.message ?? '', /拒绝覆盖输入模型/);

  const sameAsOut = runRepair({ argv: [modelFile, '--out', outFile, '--report', outFile, '--force'], cwd: dir });
  assert.equal(sameAsOut.exitCode, 2);
  assert.match(sameAsOut.message ?? '', /与另一份产物指向同一路径/);
});

test('报告文件与 stdout 内容一致（缩进可不同，字段一模一样）', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'm.brick.json', FLOATING);
  const reportFile = path.join(dir, 'r.json');
  const run = runRepair({ argv: [modelFile, '--report', reportFile], cwd: dir });
  assert.equal(run.exitCode, 0);
  const fromDisk = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.deepEqual(fromDisk, run.report, '落盘报告必须与返回的报告完全一致');
  assert.deepEqual(fromDisk.write.reportPath, { written: true, path: reportFile });
  assert.equal(fromDisk.write.requested, false, '没给 --out 时不得声称要写模型');
});

test('checkOutputPath：父目录不存在时明确拒绝（不偷偷建目录）', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'm.brick.json', FLOATING);
  const missing = path.join(dir, 'nope', 'out.json');
  const check = checkOutputPath({ kind: '--out', target: missing, input: modelFile });
  assert.equal(check.ok, false);
  assert.match(check.error, /父目录不存在/);
});

test('只读性：repairVisible 不修改入参模型；includeModel=false 时不返回整模型', () => {
  const snapshot = JSON.stringify(FLOATING);
  const withModels = repairVisible(FLOATING, CATALOG, {});
  assert.equal(JSON.stringify(FLOATING), snapshot, '内核不得改动入参模型');
  assert.ok(withModels.candidates.every((c) => c.model && Array.isArray(c.model.parts)));

  const without = repairVisible(FLOATING, CATALOG, { includeModel: false });
  assert.ok(without.candidates.length >= 1);
  assert.ok(without.candidates.every((c) => c.model === undefined), 'includeModel=false 时不得带整模型');
  assert.deepEqual(without.candidates[0].fingerprint, withModels.candidates[0].fingerprint, '剥掉模型不影响指纹');
});

/* ─────────────────────────── 7. CLI 契约 ─────────────────────────── */

test('CLI 参数解析：未知选项与缺值都当用法错误，不静默吞掉', () => {
  const unknown = parseArgs(['m.json', '--nope']);
  assert.deepEqual(unknown.errors, ['未知选项 --nope']);
  const missing = parseArgs(['m.json', '--lock']);
  assert.deepEqual(missing.errors, ['选项 --lock 缺少取值']);
  const ok = parseArgs(['m.json', '--lock', 'p1,p2', '--lock', 'p3', '--pretty', '--no-remove']);
  assert.deepEqual(ok.locks, ['p1', 'p2', 'p3']);
  assert.equal(ok.pretty, true);
  assert.equal(ok['no-remove'], true);
  assert.deepEqual(ok.positionals, ['m.json']);

  const usage = runRepair({ argv: ['--nope'] });
  assert.equal(usage.exitCode, 2);
  assert.match(usage.message ?? '', /未知选项/);
});

test('CLI 子进程：成功时退出码 0 且 stdout 是报告 JSON；无解时退出码 1', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'm.brick.json', FLOATING);
  const outFile = path.join(dir, 'm.fixed.brick.json');
  const cli = path.join(ROOT, 'tools/repair-visible.mjs');

  const good = spawnSync(process.execPath, [cli, modelFile, '--out', outFile], { encoding: 'utf8', windowsHide: true });
  assert.equal(good.status, 0, good.stderr || good.stdout);
  const report = JSON.parse(good.stdout);
  assert.equal(report.status, 'repair-candidate');
  assert.equal(report.write.written, true);
  assert.ok(fs.existsSync(outFile));

  const farFile = writeModel(dir, 'far.brick.json', FAR);
  const noSolution = spawnSync(process.execPath, [cli, farFile, '--no-remove'], { encoding: 'utf8', windowsHide: true });
  assert.equal(noSolution.status, 1, noSolution.stderr || noSolution.stdout);
  const noSolReport = JSON.parse(noSolution.stdout);
  assert.equal(noSolReport.status, 'no-solution');
  assert.equal(noSolReport.noSolution.reason, 'no-candidate');
});

test('CLI 子进程：锁定件保护在真实命令行下同样生效', () => {
  const dir = tmpdir();
  const modelFile = writeModel(dir, 'm.brick.json', LOCKED);
  const cli = path.join(ROOT, 'tools/repair-visible.mjs');
  const run = spawnSync(process.execPath, [cli, modelFile, '--lock', 'p2', '--pretty'], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 1, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.locks.evidence, ['p2']);
  assert.deepEqual(report.candidates, []);
  assert.ok(report.rejected.every((r) => r.reason === 'locked' || String(r.reason).startsWith('skip:')));
});

/* ─────────────────────────── 8. 契约常量 ─────────────────────────── */

test('目录选择与 brickkit validate 同口径：meta.minifigCavityCalibration 启用标定目录', () => {
  const plain = loadRepoCatalog(ROOT);
  assert.equal(catalogForModel({ meta: {} }, plain), plain, '没有声明就不换目录');
  assert.equal(catalogForModel({}, plain), plain);
  const calibrated = catalogForModel({ meta: { minifigCavityCalibration: true } }, plain);
  assert.notEqual(calibrated, plain, '声明了标定就必须换成人仔空腔标定后的目录');

  // 真实样本：官方 v3 的 60239 整车声明了标定；不换目录会凭空多报一堆错误。
  const file = path.join(ROOT, 'examples/60239.brick.json');
  if (fs.existsSync(file)) {
    const model = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (model?.meta?.minifigCavityCalibration === true) {
      const raw = validate(model, plain, VALIDATE_OPTS);
      const fixed = validate(model, catalogForModel(model, plain), VALIDATE_OPTS);
      assert.ok(raw.errors.length >= fixed.errors.length, `标定后不应变得更多错（raw=${raw.errors.length}, calibrated=${fixed.errors.length}）`);
      assert.equal(fixed.ok, true, JSON.stringify(fixed.errors.slice(0, 3)));
    }
  }
});

test('契约常量：故障码 / 预算字段 / 审计开关都按文档暴露', () => {
  assert.deepEqual([...FAULT_CODES], ['floating', 'collision', 'mating']);
  assert.deepEqual({ ...VALIDATE_OPTS }, { seamAudit: true, motionAudit: true });
  for (const key of ['maxFaults', 'maxCandidates', 'perFault', 'maxEvaluations', 'maxPlacements', 'maxParents', 'reach', 'maxClusterRemove']) {
    assert.equal(typeof DEFAULT_LIMITS[key], 'number', `DEFAULT_LIMITS.${key} 必须是数字`);
  }
  // 目录来自仓库合并目录（与 CLI 同一份），不是精选子集：3001 的实测接口必须在
  assert.equal(Object.keys(CATALOG.parts).length > 1000, true);
  const studs = partConnectors({ part: '3001', at: [0, 0, 0] }, CATALOG.parts['3001']).studs;
  assert.equal(studs.length, 8);
  assert.equal(mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts)['3001'].size.join(','), '4,2');
});
