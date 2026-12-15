/**
 * `tools/plan-repair.mjs` 的命令行回归：默认只出报告、写模型必须显式且只写新文件，
 * 以及所有预算/锁定开关都被真实透传到内核。
 *
 * 这里刻意在**临时目录**里跑（`env.cwd`），因为「不许覆盖原稿」这条护栏最容易在相对路径上破功：
 * 曾经 `--out new.brick.json` 会写到仓库根而不是调用目录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate } from '../src/core/core.js';
import { runCli, parseArgs, catalogFrom } from '../tools/plan-repair.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools', 'plan-repair.mjs');
const CAT = catalogFrom();
const VALIDATE_OPTS = { seamAudit: true, motionAudit: true };

/** 真子进程跑 CLI（不是 `runCli` 直接调用）：验证入口脚本、目录加载、报告渲染都真的能跑。 */
function runTool(args, cwd) {
  const result = spawnSync(process.execPath, [TOOL, ...args], { cwd, encoding: 'utf8' });
  return { exitCode: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** 三课墙（两列 1×2 砖，同层对齐）→ 一条竖直通缝。 */
const seamWall = () => {
  const parts = [];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) parts.push({ id: `w${course}${i}`, part: '3004', color: 4, at: [x, y, 0], rot: 0, step: 1 });
  }
  return { format: 'brickbuild', version: '0.2', meta: { name: 'cli-seam-wall', front: '+z' }, parts };
};
/** 同一条墙，但中层/上层全锁，端点层顶部只留一块 1×2 板——只有 T1 的 `maxExternalExpansion: 1` 能修。 */
const seamWallWithBridge = () => {
  const parts = [];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) parts.push({ id: `body${course}${i}`, part: '3004', color: 4, at: [x, y, 0], rot: 0, step: 1 });
  }
  parts.push({ id: 'upperBridge', part: '3023', color: 4, at: [2, 9, 0], rot: 0, step: 1 });
  return { format: 'brickbuild', version: '0.2', meta: { name: 'cli-seam-bridge', front: '+z' }, parts };
};

const twoFloating = () => ({ format: 'brickbuild', version: '0.2', meta: { name: 'cli-fixture', front: '+z' }, parts: [
  { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
  { id: 'f1', part: '3004', color: 0, at: [-3, 3, 0], rot: 0, step: 2 },
  { id: 'f2', part: '3004', color: 0, at: [6, 3, 0], rot: 0, step: 2 },
] });
const orphan = () => ({ format: 'brickbuild', version: '0.2', meta: { name: 'cli-orphan', front: '+z' }, parts: [
  { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
  { id: 'orphan', part: '3004', color: 0, at: [40, 3, 0], rot: 0, step: 2 },
] });

/** 建一个临时工作目录并写入夹具，返回 `{ dir, file }`。 */
function workspace(t, name, model) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(model));
  return { dir, file };
}

test('--help 与参数解析：未知选项/缺值都报错退出码 2', () => {
  const help = runCli(['--help']);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /用法: node tools\/plan-repair\.mjs/);
  assert.match(help.stdout, /--no-auto-protect/);
  assert.match(help.stdout, /--allow-remove/);

  const args = parseArgs(['m.json', '--lock', 'a,b', '--lock', 'c', '--no-auto-protect', '--max-depth', '2']);
  assert.deepEqual(args.lockedIds, ['a', 'b', 'c']);
  assert.equal(args['no-auto-protect'], true);
  assert.equal(args['max-depth'], '2');
  assert.deepEqual(args.positionals, ['m.json']);

  const unknown = runCli(['x.json', '--bogus']);
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.stderr, /未知选项/);

  const missing = runCli(['x.json', '--max-depth']);
  assert.equal(missing.exitCode, 2);
  assert.match(missing.stderr, /缺少取值/);

  const noPositional = runCli([]);
  assert.equal(noPositional.exitCode, 2);
  const missingFile = runCli(['does-not-exist.brick.json']);
  assert.equal(missingFile.exitCode, 2);
  assert.match(missingFile.stderr, /模型文件不存在/);
});

test('默认只出报告：人读文本含动作/变化/保留率/剩余问题/耗时，且不落盘', (t) => {
  const { dir } = workspace(t, 'm.brick.json', twoFloating());
  const result = runCli(['m.brick.json', '--no-auto-protect'], { cwd: dir, catalog: CAT });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /修复计划（brickkit-repair-plan v1\.0）/);
  assert.match(result.stdout, /状态：已完成（solved）/);
  assert.match(result.stdout, /策略：自动保护=关/);
  assert.match(result.stdout, /步骤（\d+ 步）/);
  assert.match(result.stdout, /\[visible\] 移动 \d+ 件：f\d/);
  assert.match(result.stdout, /理由：/);
  assert.match(result.stdout, /保留率：3\/3 = 100\.0%/);
  assert.match(result.stdout, /剩余问题：\n {2}（无）/);
  assert.match(result.stdout, /耗时：\d+ ms/);
  assert.deepEqual(fs.readdirSync(dir), ['m.brick.json'], '默认不得写任何文件');
});

test('--json 输出机器可解析报告且不含模型', (t) => {
  const { dir } = workspace(t, 'm.brick.json', twoFloating());
  const result = runCli(['m.brick.json', '--no-auto-protect', '--json', '--pretty'], { cwd: dir, catalog: CAT });
  assert.equal(result.exitCode, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.format, 'brickkit-repair-plan');
  assert.equal(report.status, 'solved');
  assert.equal(Object.hasOwn(report, 'model'), false, '默认 JSON 报告不得内联模型');
  assert.equal(report.input.path, path.join(dir, 'm.brick.json'));
  assert.ok(report.steps.length >= 2);
  assert.ok(report.search.evaluations <= report.search.maxEvaluations);
  assert.deepEqual(report.outputs, { model: null, report: null });
});

test('--out 写出新模型：只写新文件、内容通过完整校验', (t) => {
  const { dir } = workspace(t, 'm.brick.json', twoFloating());
  const result = runCli(['m.brick.json', '--no-auto-protect', '--out', 'fixed.brick.json'], { cwd: dir, catalog: CAT });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /已写出模型：.*fixed\.brick\.json/);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'fixed.brick.json'), 'utf8'));
  assert.deepEqual(validate(written, CAT, VALIDATE_OPTS).errors, []);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'm.brick.json')), Buffer.from(JSON.stringify(twoFloating())), '输入文件必须逐字未变');
});

test('覆盖护栏：--out 指向输入或已存在文件一律拒绝；无步骤的计划不写模型', (t) => {
  const { dir, file } = workspace(t, 'm.brick.json', twoFloating());
  const same = runCli(['m.brick.json', '--no-auto-protect', '--out', 'm.brick.json'], { cwd: dir, catalog: CAT });
  assert.equal(same.exitCode, 2);
  assert.match(same.stderr, /拒绝覆盖输入模型/);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(JSON.stringify(twoFloating())));

  fs.writeFileSync(path.join(dir, 'fixed.brick.json'), '{}');
  const exists = runCli(['m.brick.json', '--no-auto-protect', '--out', 'fixed.brick.json'], { cwd: dir, catalog: CAT });
  assert.equal(exists.exitCode, 2);
  assert.match(exists.stderr, /目标已存在，拒绝覆盖/);
  assert.equal(fs.readFileSync(path.join(dir, 'fixed.brick.json'), 'utf8'), '{}');

  // 自动保护默认开：三件可见 → 全部锁定 → 零步骤 → 拒绝写模型
  const noSteps = runCli(['m.brick.json', '--out', 'never.brick.json'], { cwd: dir, catalog: CAT });
  assert.equal(noSteps.exitCode, 2);
  assert.match(noSteps.stderr, /计划没有任何步骤/);
  assert.equal(fs.existsSync(path.join(dir, 'never.brick.json')), false);
});

test('--report 写 JSON 报告（不含模型），与 --out 互不覆盖', (t) => {
  const { dir } = workspace(t, 'm.brick.json', twoFloating());
  const result = runCli(['m.brick.json', '--no-auto-protect', '--out', 'fixed.brick.json', '--report', 'plan.json'], { cwd: dir, catalog: CAT });
  assert.equal(result.exitCode, 0, result.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
  assert.equal(report.format, 'brickkit-repair-plan');
  assert.equal(Object.hasOwn(report, 'model'), false);
  assert.equal(report.outputs.model, path.join(dir, 'fixed.brick.json'));

  const samePath = runCli(['m.brick.json', '--no-auto-protect', '--out', 'x.json', '--report', 'x.json'], { cwd: dir, catalog: CAT });
  assert.equal(samePath.exitCode, 2);
  assert.match(samePath.stderr, /不能是同一个路径/);
});

test('锁定与自动保护开关：关自动保护不绕过手工锁', (t) => {
  const { dir } = workspace(t, 'm.brick.json', twoFloating());

  const locked = runCli(['m.brick.json', '--no-auto-protect', '--lock', 'f1,f2', '--json'], { cwd: dir, catalog: CAT });
  assert.equal(locked.exitCode, 1, '未解必须是退出码 1 而不是 2');
  const lockedReport = JSON.parse(locked.stdout);
  assert.equal(lockedReport.status, 'no-solution');
  assert.equal(lockedReport.noSolution.reason, 'locks-block-all');
  assert.deepEqual(lockedReport.steps, []);
  assert.deepEqual(lockedReport.policy.locks.manual, ['f1', 'f2']);

  // 自动保护默认开时同样锁死；显式 --no-auto-protect 才能动
  const auto = JSON.parse(runCli(['m.brick.json', '--json'], { cwd: dir, catalog: CAT }).stdout);
  assert.equal(auto.status, 'no-solution');
  assert.equal(auto.policy.autoProtect, true);
  assert.equal(auto.policy.locks.effective, 3);
});

test('预算开关透传：--max-evaluations 0 明确报 budget-exhausted', (t) => {
  const { dir } = workspace(t, 'm.brick.json', twoFloating());
  const result = runCli(['m.brick.json', '--no-auto-protect', '--max-evaluations', '0', '--json'], { cwd: dir, catalog: CAT });
  assert.equal(result.exitCode, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'no-solution');
  assert.equal(report.search.evaluations, 0);
  assert.equal(report.search.maxEvaluations, 0);
  assert.equal(report.search.budgetExhausted, true);
  assert.equal(report.search.truncated, true);
  assert.equal(report.noSolution.reason, 'budget-exhausted');

  const badLimit = runCli(['m.brick.json', '--max-depth', 'x'], { cwd: dir, catalog: CAT });
  assert.equal(badLimit.exitCode, 2);
  assert.match(badLimit.stderr, /非负整数/);
});

test('--allow-remove 是显式破坏性开关：默认拒绝删除，开启后才删', (t) => {
  const { dir } = workspace(t, 'o.brick.json', orphan());
  const safe = runCli(['o.brick.json', '--no-auto-protect', '--json'], { cwd: dir, catalog: CAT });
  assert.equal(safe.exitCode, 1);
  assert.equal(JSON.parse(safe.stdout).status, 'no-solution');

  const destructive = runCli(['o.brick.json', '--no-auto-protect', '--allow-remove', '--out', 'o-fixed.brick.json', '--json'], { cwd: dir, catalog: CAT });
  assert.equal(destructive.exitCode, 0, destructive.stderr);
  const report = JSON.parse(destructive.stdout);
  assert.equal(report.status, 'solved');
  assert.deepEqual(report.retention.removed, ['orphan']);
  assert.ok(report.retention.rate < 1);
  const written = JSON.parse(fs.readFileSync(path.join(dir, 'o-fixed.brick.json'), 'utf8'));
  assert.equal(written.parts.some((part) => part.id === 'orphan'), false);
});

test('真实子进程：合并目录墙体的通缝由 tools/plan-repair.mjs 自行求解（不删墙、保留手工锁）', (t) => {
  const { dir } = workspace(t, 'wall.brick.json', seamWall());
  const result = runTool(['wall.brick.json', '--no-auto-protect', '--lock', 'w00', '--json'], dir);
  assert.equal(result.exitCode, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'solved');
  assert.equal(Object.hasOwn(report, 'model'), false, '报告默认不得内联模型');
  assert.equal(report.policy.seam.maxExternalExpansion, 0, '默认外扩档位必须如实记录');
  assert.equal(report.policy.allowRemove, false, '不允许删墙就不得打开删除');
  assert.deepEqual(report.policy.locks.manual, ['w00']);
  const seamStep = report.steps.find((step) => step.family === 'seam');
  assert.ok(seamStep, JSON.stringify(report.steps.map((step) => step.family)));
  // 手工锁必须保留：锁住的那块墙砖不得出现在任何改动里，产出模型里逐字段不变。
  const touched = new Set(report.steps.flatMap((step) => step.changes.map((change) => change.id)));
  assert.equal(touched.has('w00'), false);
  assert.deepEqual(report.retention.removed, [], '通缝修复不得靠删墙段降告警');
  for (const step of report.steps) for (const change of step.changes) assert.notEqual(change.action, 'remove');
  assert.equal(report.search.evaluations <= report.search.maxEvaluations, true);

  // 落盘产物必须真实可校验（而不是只把候选写进去）
  const out = runTool(['wall.brick.json', '--no-auto-protect', '--lock', 'w00', '--out', 'wall-fixed.brick.json'], dir);
  assert.equal(out.exitCode, 0, out.stderr);
  const fixed = JSON.parse(fs.readFileSync(path.join(dir, 'wall-fixed.brick.json'), 'utf8'));
  assert.deepEqual(validate(fixed, CAT, VALIDATE_OPTS).warnings.filter((warning) => warning.code === 'vertical-through-seam'), []);
  assert.deepEqual(fixed.parts.find((part) => part.id === 'w00'), seamWall().parts.find((part) => part.id === 'w00'));
});

test('真实子进程：--max-external-expansion 0/1 真能区分「不开外扩」与「端点层增格」', (t) => {
  const model = seamWallWithBridge();
  const { dir } = workspace(t, 'bridge.brick.json', model);
  const locks = model.parts.filter((part) => part.id.startsWith('body')).map((part) => part.id).join(',');

  const strict = runTool(['bridge.brick.json', '--no-auto-protect', '--lock', locks, '--max-external-expansion', '0', '--json'], dir);
  assert.equal(strict.exitCode, 1, '默认 0 不得静默外扩');
  const strictReport = JSON.parse(strict.stdout);
  assert.equal(strictReport.policy.seam.maxExternalExpansion, 0);
  assert.equal(strictReport.status, 'no-solution');
  assert.deepEqual(strictReport.steps, []);
  assert.ok((strictReport.policy.locks.manual || []).length === 6, '手工锁必须原样保留在报告里');

  const expanded = runTool(['bridge.brick.json', '--no-auto-protect', '--lock', locks, '--max-external-expansion', '1', '--out', 'bridge-fixed.brick.json', '--json'], dir);
  assert.equal(expanded.exitCode, 0, expanded.stderr);
  const expandedReport = JSON.parse(expanded.stdout);
  assert.equal(expandedReport.policy.seam.maxExternalExpansion, 1);
  assert.equal(expandedReport.status, 'solved');
  const seamStep = expandedReport.steps.find((step) => step.family === 'seam');
  assert.deepEqual(seamStep.changes.map((change) => change.id), ['upperBridge'], '外扩只动端点层那一块，不碰锁住的墙体');
  const fixed = JSON.parse(fs.readFileSync(path.join(dir, 'bridge-fixed.brick.json'), 'utf8'));
  for (const part of model.parts.filter((entry) => entry.id.startsWith('body'))) {
    assert.deepEqual(fixed.parts.find((entry) => entry.id === part.id), part, `${part.id} 被锁住却发生了变动`);
  }
  assert.deepEqual(validate(fixed, CAT, VALIDATE_OPTS).warnings.filter((warning) => warning.code === 'vertical-through-seam'), []);

  const invalid = runTool(['bridge.brick.json', '--max-external-expansion', '2'], dir);
  assert.equal(invalid.exitCode, 2);
  assert.match(invalid.stderr, /0 或 1/);
});
