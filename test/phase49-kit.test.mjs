// Phase 49A：首批采集计划与空白采集包生成器回归。
// 只用公开计划 fixture、真实 CLI 与 os.tmpdir 中自建临时目录；不读照片/留出/账本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { validatePlan, initPackage } from '../tools/physical-kit.mjs';
import { createIntakeTemplate } from '../tools/structure-intake.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/physical-kit.mjs');
const PLAN_FILE = path.join(ROOT, 'bench', 'fixtures', 'physical-plan.v1.json');
const CATEGORY_ORDER = ['stack', 'building', 'vehicle', 'figure', 'snot', 'mechanism'];
const EXPECTED_DEV = { stack: 4, building: 3, vehicle: 4, figure: 3, snot: 3, mechanism: 3 };
const EXPECTED_HOLDOUT = { stack: 2, building: 2, vehicle: 2, figure: 1, snot: 2, mechanism: 1 };

const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase49-kit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const out = (dir, name) => path.join(dir, name);

function runInit(t, target) {
  const result = runCli(['init', '--out', target]);
  return result;
}

// ---------- 计划文件 ----------

test('计划 fixture：schema、类别顺序与 20+10 配额一致', () => {
  const plan = readJson(PLAN_FILE);
  const check = validatePlan(plan);
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(plan.schema, 'brickkit-physical-plan/1');
  assert.deepEqual(plan.categories.map((c) => c.id), CATEGORY_ORDER);
  assert.deepEqual(plan.categories.map((c) => c.dev), CATEGORY_ORDER.map((id) => EXPECTED_DEV[id]));
  assert.deepEqual(plan.categories.map((c) => c.holdout), CATEGORY_ORDER.map((id) => EXPECTED_HOLDOUT[id]));
  assert.equal(plan.categories.reduce((s, c) => s + c.dev, 0), 20);
  assert.equal(plan.categories.reduce((s, c) => s + c.holdout, 0), 10);
});

test('计划严格校验：错误 schema / 配额 / 槽顺序 / 不连续均拒绝', () => {
  const base = readJson(PLAN_FILE);
  const bad = (mutate) => { const p = structuredClone(base); mutate(p); return validatePlan(p); };
  assert.equal(bad((p) => { p.schema = 'wrong'; }).ok, false);
  assert.equal(bad((p) => { p.categories.splice(0, 1); }).ok, false);
  assert.equal(bad((p) => { p.categories[0].dev = 99; }).ok, false);
  assert.equal(bad((p) => { p.categories[0].holdout = 99; }).ok, false);
  assert.equal(bad((p) => { p.categories[0].label = '错标签'; }).ok, false);
  assert.equal(bad((p) => { p.slots[0].id = 'X01'; }).ok, false);
  // 把 D05 从 building 改成 stack：槽数与配额、连续性均被破坏。
  assert.equal(bad((p) => { p.slots[4].category = 'stack'; }).ok, false);
  assert.equal(bad((p) => { p.slots.pop(); }).ok, false);
  assert.equal(bad((p) => { p.slots[0].category = 'nope'; }).ok, false);
});

test('计划中不含隔离组记录或真实对象身份', () => {
  const plan = readJson(PLAN_FILE);
  const text = fs.readFileSync(PLAN_FILE, 'utf8');
  assert.equal(plan.slots.length, 20);
  assert.ok(plan.slots.every((s) => /^D\d{2}$/.test(s.id) && s.category !== undefined));
  assert.ok(!text.includes('objectId'));
  assert.ok(!text.includes('familyId'));
  assert.ok(!text.includes('holdoutObjects'));
  assert.ok(!text.includes('sealed'));
});

// ---------- CLI 参数与帮助 ----------

test('--help 退出 0，未知命令/重复参数/缺参数/help 加参数退出 2', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /physical-kit\.mjs init --out/);

  for (const args of [
    ['init'],
    ['init', '--out', 'x', '--out', 'y'],
    ['init', '--out', 'x', '--bogus'],
    ['nonsense'],
    ['init', '--out'],
    ['--help', '--bogus'],
    ['init', '--invalid-flag', 'probe-private-name'],
  ]) {
    const result = runCli(args);
    assert.equal(result.status, 2, args.join(' '));
    // 用法错误统一为通用 JSON；不回显任何命令、参数、值。
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.ok(Array.isArray(report.errors));
    assert.ok(report.errors.length > 0);
    for (const e of report.errors) {
      assert.equal(typeof e.code, 'string');
      assert.equal(typeof e.msg, 'string');
      assert.ok(e.code.length > 0);
      assert.ok(e.msg.length > 0);
    }
    assert.ok(!result.stdout.includes('probe-private-name'));
    assert.ok(!result.stderr.includes('probe-private-name'));
    assert.ok(!result.stdout.includes('bogus'));
    assert.ok(!result.stderr.includes('bogus'));
    assert.ok(!result.stdout.includes('nonsense'));
    assert.ok(!result.stderr.includes('nonsense'));
  }
});

test('用法错误对 stdout 与 stderr 同时测敏感哨兵，不回显用户命令/参数/值/路径', () => {
  const sentinelFlag = '--probe-private-flag-ZZQQ99';
  const sentinelValue = 'probe-private-value-ZZQQ99';
  const sentinelPath = 'C:\\secret\\probe-private-path-ZZQQ99';
  const cases = [
    [sentinelFlag, sentinelValue],
    ['init', '--out', sentinelPath, '--bogus'],
    ['init', '--out', sentinelPath, '--out', sentinelValue],
    ['--help', sentinelValue],
    [sentinelValue],
  ];
  for (const args of cases) {
    const result = runCli(args);
    assert.equal(result.status, 2, args.join(' '));
    for (const stream of [result.stdout, result.stderr]) {
      assert.ok(!stream.includes(sentinelFlag), `flag leaked: ${args.join(' ')}`);
      assert.ok(!stream.includes(sentinelValue), `value leaked: ${args.join(' ')}`);
      assert.ok(!stream.includes(sentinelPath), `path leaked: ${args.join(' ')}`);
    }
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.deepEqual(Object.keys(report).sort(), ['errors', 'ok']);
    assert.ok(report.errors.every((e) => Object.keys(e).sort().join(',') === 'code,msg'));
  }
});

test('错误 JSON 不泄露绝对路径、用户输入或堆栈', (t) => {
  const dir = setup(t);
  const target = out(dir, '包');
  fs.mkdirSync(target, { recursive: false });
  const result = runCli(['init', '--out', target]);
  assert.equal(result.status, 2);
  for (const stream of [result.stdout, result.stderr]) {
    assert.ok(!stream.includes(target));
    assert.ok(!stream.includes(dir));
    assert.ok(!stream.includes('at '));
    assert.ok(!stream.includes('Error:'));
  }
});

// ---------- 生成完整空包 ----------

test('真实 CLI 生成完整空包：20 槽、62 文件、结构正确', (t) => {
  const dir = setup(t);
  const target = out(dir, '采集包');
  const result = runInit(t, target);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.slots, 20);
  assert.equal(report.categories, 6);
  assert.equal(report.holdoutQuota, 10);

  // 根目录：plan.json / README.md / dev/
  assert.deepEqual(fs.readdirSync(target).sort(), ['README.md', 'dev', 'plan.json']);
  assert.deepEqual(fs.readdirSync(out(target, 'dev')).sort(), CATEGORY_ORDER.length === 6
    ? Array.from({ length: 20 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`) : []);

  let fileCount = 0;
  for (const slot of readJson(PLAN_FILE).slots) {
    const slotDir = out(out(target, 'dev'), slot.id);
    assert.deepEqual(fs.readdirSync(slotDir).sort(), ['capture.json', 'count-a.json', 'count-b.json', 'photos']);
    assert.deepEqual(fs.readdirSync(out(slotDir, 'photos')), []);
    fileCount += 3;
  }
  assert.equal(fileCount + 2, 62);
});

test('plan.json 与 fixture 逐字节一致', (t) => {
  const dir = setup(t);
  const target = out(dir, '包');
  assert.equal(runInit(t, target).status, 0);
  assert.deepEqual(fs.readFileSync(out(target, 'plan.json')), fs.readFileSync(PLAN_FILE));
});

test('capture.json：默认等级 none、无身份/日期、角度 null、审核全 false', (t) => {
  const dir = setup(t);
  const target = out(dir, '包');
  assert.equal(runInit(t, target).status, 0);
  const plan = readJson(PLAN_FILE);
  for (const slot of plan.slots) {
    const cap = readJson(out(out(out(target, 'dev'), slot.id), 'capture.json'));
    assert.equal(cap.schema, 'brickkit-physical-capture/1');
    assert.equal(cap.slotId, slot.id);
    assert.equal(cap.category, slot.category);
    assert.equal(cap.split, 'dev');
    assert.equal(cap.sourceType, 'real-photo');
    assert.equal(cap.objectId, '');
    assert.equal(cap.familyId, '');
    assert.equal(cap.capturedAt, '');
    assert.deepEqual(cap.expectedDims, { xStuds: null, zStuds: null, yPlates: null });
    assert.equal(cap.scaleReferenceNote, '');
    assert.equal(cap.bottomMissingReason, '');
    assert.deepEqual(cap.truth, { level: 'none', source: '' });
    for (const p of cap.photos) {
      assert.equal(p.file, '');
      assert.equal(p.azimuth, null);
      assert.equal(p.elevation, null);
      assert.equal(p.roll, null);
      assert.equal(p.poseSource, '');
      assert.equal(p.sha256, '');
      assert.equal(p.maskReviewed, false);
      assert.deepEqual(p.review, { reviewer: '', date: '', subject: false, background: false, details: false, scale: false });
    }
  }
});

test('capture.json：普通槽 8 行、机制槽 10 行含 closed/open', (t) => {
  const dir = setup(t);
  const target = out(dir, '包');
  assert.equal(runInit(t, target).status, 0);
  const plan = readJson(PLAN_FILE);
  for (const slot of plan.slots) {
    const cap = readJson(out(out(out(target, 'dev'), slot.id), 'capture.json'));
    const ids = cap.photos.map((p) => p.id);
    assert.deepEqual(ids.slice(0, 8), ['flat_0', 'flat_90', 'flat_180', 'flat_270', 'top', 'bottom', 'explode_01', 'spread']);
    if (slot.category === 'mechanism') {
      assert.equal(ids.length, 10);
      assert.deepEqual(ids.slice(8), ['closed', 'open']);
      assert.ok(cap.photos.slice(8).every((p) => p.kind === 'detail' && p.role === 'detail'));
    } else {
      assert.equal(ids.length, 8);
    }
    // 机位/角色约定
    assert.ok(cap.photos.slice(0, 5).every((p) => p.kind === 'exterior' && p.role === 'appearance'));
    assert.equal(cap.photos[5].kind, 'bottom');
    assert.equal(cap.photos[5].role, 'appearance');
    assert.ok(cap.photos.slice(6, 8).every((p) => p.kind === 'detail' && p.role === 'exploded'));
  }
});

test('count-a/b：来自 createIntakeTemplate，占位值/来源/等级/digest 清空，无答案与通过声明', (t) => {
  const dir = setup(t);
  const target = out(dir, '包');
  assert.equal(runInit(t, target).status, 0);
  const template = createIntakeTemplate();
  const slotDir = out(out(target, 'dev'), 'D01');
  const a = readJson(out(slotDir, 'count-a.json'));
  const b = readJson(out(slotDir, 'count-b.json'));
  for (const rec of [a, b]) {
    assert.equal(rec.schema, template.schema);
    assert.deepEqual(rec._instructions, template._instructions); // 保留必要指导信息
    assert.equal(rec.recordId, '');
    assert.equal(rec.counterAlias, '');
    assert.equal(rec.objectId, '');
    assert.equal(rec.batchId, '');
    assert.equal(rec.source, '');
    assert.deepEqual(rec.evidence.refs, []);
    assert.equal(rec.evidence.digest, '');
    assert.equal(rec.truth.level, '');
    assert.equal(rec.truth.annotatedAt, '');
    assert.equal(rec.truth.poseVerified, false);
    assert.equal(rec.truth.poseEvidence, null);
    assert.deepEqual(rec.truth.items, []);
    assert.deepEqual(rec.layers, { connection: false, physicalBuild: false });
  }
  assert.deepEqual(a, b);
});

test('README.md：中文、开发组目录、四条命令、清点者分开、隔离组另行封存', (t) => {
  const dir = setup(t);
  const target = out(dir, '包');
  assert.equal(runInit(t, target).status, 0);
  const readme = fs.readFileSync(out(target, 'README.md'), 'utf8');
  assert.match(readme, /开发组/);
  assert.match(readme, /D01/);
  assert.match(readme, /D20/);
  for (const cmd of [
    'physical-kit.mjs init --out',
    'physical-capture.mjs check --slot',
    'physical-batch.mjs audit --root',
    'structure-intake.mjs template',
  ]) assert.ok(readme.includes(cmd), cmd);
  assert.match(readme, /清点者/);
  assert.match(readme, /隔离组/);
  assert.match(readme, /封存/);
  // 新版 README：无尖括号占位符、可直接运行的相对路径示例。
  assert.ok(!/<[^>]+>/.test(readme), 'README 不得含尖括号占位符');
  assert.match(readme, /从项目根目录执行/);
  assert.match(readme, /node tools\/physical-kit\.mjs init --out physical-collection/);
  assert.match(readme, /node tools\/physical-capture\.mjs hashes --slot physical-collection\/dev\/D01/);
  assert.match(readme, /node tools\/physical-capture\.mjs check --slot physical-collection\/dev\/D01/);
  assert.match(readme, /node tools\/physical-batch\.mjs audit --root physical-collection/);
  assert.match(readme, /photos\/flat_0\.jpg/);
  assert.match(readme, /先算哈希再检查/);
  assert.match(readme, /管理员手动核对并确认/);
  assert.match(readme, /保管人不得向开发组提供留出内容/);
});

// ---------- 确定性 ----------

test('生成确定性：两次生成内容逐字节一致', (t) => {
  const dir = setup(t);
  const a = out(dir, '包A');
  const b = out(dir, '包B');
  assert.equal(runInit(t, a).status, 0);
  assert.equal(runInit(t, b).status, 0);
  const snapshot = (root) => {
    const result = [];
    const walk = (d, rel) => {
      for (const name of fs.readdirSync(d).sort()) {
        const full = path.join(d, name);
        const r = path.join(rel, name);
        if (fs.statSync(full).isDirectory()) walk(full, r);
        else result.push([r, fs.readFileSync(full)]);
      }
    };
    walk(root, '');
    return result;
  };
  assert.deepEqual(snapshot(a), snapshot(b));
});

// ---------- 中文路径 ----------

test('中文路径正常生成', (t) => {
  const dir = setup(t);
  const target = out(dir, '实物采集-开发组-2026');
  const result = runInit(t, target);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(out(target, 'plan.json')).schema, 'brickkit-physical-plan/1');
  assert.equal(fs.readdirSync(out(target, 'dev')).length, 20);
});

// ---------- 安全拒绝 ----------

test('已存在目标（文件/目录/悬空链接）一律拒绝，不覆盖不填补', (t) => {
  const dir = setup(t);
  const asDir = out(dir, '已存在目录');
  fs.mkdirSync(asDir);
  fs.writeFileSync(out(asDir, 'sentinel'), 'keep');
  let result = runCli(['init', '--out', asDir]);
  assert.equal(result.status, 2);
  assert.equal(fs.readFileSync(out(asDir, 'sentinel'), 'utf8'), 'keep');
  assert.deepEqual(fs.readdirSync(asDir), ['sentinel']);

  const asFile = out(dir, '已存在文件');
  fs.writeFileSync(asFile, 'keep');
  result = runCli(['init', '--out', asFile]);
  assert.equal(result.status, 2);
  assert.equal(fs.readFileSync(asFile, 'utf8'), 'keep');

  const asLink = out(dir, '悬空链接');
  try {
    fs.symlinkSync(out(dir, '不存在目标'), asLink);
    result = runCli(['init', '--out', asLink]);
    assert.equal(result.status, 2);
    assert.equal(fs.lstatSync(asLink).isSymbolicLink(), true);
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'ENOSYS') throw err;
    // Windows 无权限建链接时跳过链接断言。
  }
});

test('目录穿越 --out 被拒绝', (t) => {
  const dir = setup(t);
  for (const raw of [
    '../outside',
    `${dir}/a/../b`,
    `${dir}/foo..bar`,
  ]) {
    const result = runCli(['init', '--out', raw]);
    assert.equal(result.status, 2, raw);
    const text = result.stdout + result.stderr;
    assert.ok(!text.includes(raw));
  }
});

test('父级含符号链接时拒绝，不写入链接目标', (t) => {
  const dir = setup(t);
  const real = out(dir, '真实目录');
  fs.mkdirSync(real);
  const link = out(dir, '链接');
  try {
    fs.symlinkSync(real, link, 'dir');
    const result = runCli(['init', '--out', out(link, '新包')]);
    assert.equal(result.status, 2);
    assert.deepEqual(fs.readdirSync(real), []);
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES' && err.code !== 'ENOSYS') throw err;
  }
});

test('父级是普通文件导致 lstat 非 ENOENT 错误时拒绝，不创建目录', (t) => {
  const dir = setup(t);
  const file = out(dir, '父级文件');
  fs.writeFileSync(file, 'x');
  const target = out(file, '子目录');
  const result = runCli(['init', '--out', target]);
  assert.equal(result.status, 2);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'x');
});

// ---------- 无留出/无默认核验 ----------

test('空包不含任何留出记录、照片文件或默认核验/通过标记', (t) => {
  const dir = setup(t);
  const target = out(dir, '包');
  assert.equal(runInit(t, target).status, 0);
  const walk = (d) => fs.readdirSync(d).flatMap((name) => {
    const full = path.join(d, name);
    return fs.statSync(full).isDirectory() ? walk(full) : [full];
  });
  const names = walk(target).map((f) => path.basename(f).toLowerCase());
  assert.ok(!names.some((n) => n.includes('holdout') || n.includes('ledger') || n.includes('seal')));
  assert.ok(!names.some((n) => /\.(png|jpe?g)$/.test(n)));

  const allText = walk(target).filter((f) => f.endsWith('.json') || f.endsWith('.md'))
    .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(!/maskReviewed"\s*:\s*true/.test(allText));
  assert.ok(!/poseVerified"\s*:\s*true/.test(allText));
  assert.ok(!/"connection"\s*:\s*true/.test(allText));
  assert.ok(!/"physicalBuild"\s*:\s*true/.test(allText));
  assert.ok(!/"level"\s*:\s*"(part-bom|physical-build|connection-graph)"/.test(allText));
  assert.ok(!/"status"\s*:\s*"(collected|sealed|passed)"/.test(allText));
});

// ---------- 纯函数不改输入 ----------

test('validatePlan 不修改输入；initPackage 导出函数可直接调用', (t) => {
  const plan = readJson(PLAN_FILE);
  const copy = structuredClone(plan);
  assert.equal(validatePlan(plan).ok, true);
  assert.deepEqual(plan, copy);

  const dir = setup(t);
  const target = out(dir, '函数生成包');
  const result = initPackage(target);
  assert.equal(result.ok, true);
  assert.equal(result.slots, 20);
  assert.equal(fs.readdirSync(out(target, 'dev')).length, 20);
});

test('initPackage 对非法 out 返回结构化错误且不创建目录', (t) => {
  const dir = setup(t);
  const existing = out(dir, '已存在');
  fs.mkdirSync(existing);
  const result = initPackage(existing);
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, 'out-exists');
  assert.deepEqual(fs.readdirSync(existing), []);
});
