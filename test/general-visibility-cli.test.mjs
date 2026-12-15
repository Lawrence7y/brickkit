/**
 * `tools/visible-parts.mjs`（可见件识别 CLI）与 `tools/repair-visible.mjs` 的集成回归测试。
 *
 * 只在 `out/orca-general/t4/` 下产出临时文件（`out/` 已在 .gitignore 里），
 * 不改动任何入库文件。所有断言都走真实命令行（子进程），因此 CLI 的参数解析、
 * 退出码、写盘护栏、锁定文件格式兼容性都是被真正跑过的，而不是单测假替身。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'out', 'orca-general', 't4');
const MODEL = path.join(ROOT, 'examples', 'cottage.brick.json');
const CLI = path.join(ROOT, 'tools', 'visible-parts.mjs');
const REPAIR = path.join(ROOT, 'tools', 'repair-visible.mjs');

fs.mkdirSync(OUT, { recursive: true });

/** 跑 CLI，返回 { status, stdout, stderr }（非零退出码不抛错，由调用方断言）。 */
function run(script, args) {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err.message ?? err) };
  }
}

const readJSON = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('CLI：默认只读，stdout 输出完整报告且不写任何文件', () => {
  const before = fs.readdirSync(OUT).sort();
  const r = run(CLI, [MODEL]);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.format, 'brickkit-visible-parts');
  assert.equal(report.counts.parts, readJSON(MODEL).parts.length);
  assert.equal(report.counts.visible + report.counts.hidden + report.counts.uncertain, report.counts.parts);
  assert.deepEqual(report.views, [
    { az: 0, el: 0 }, { az: 90, el: 0 }, { az: 180, el: 0 }, { az: 270, el: 0 },
    { az: 0, el: 89.9 }, { az: 0, el: -89.9 },
  ]);
  assert.deepEqual(fs.readdirSync(OUT).sort(), before, '没有显式 --report / --lock-out 时不得写盘');
});

test('CLI：--lock-out 写出的锁定文件能被 repair-visible 的 readLocks 口径读回', () => {
  const lockOut = path.join(OUT, 'cottage.locks.json');
  const reportOut = path.join(OUT, 'cottage.visibility.json');
  const r = run(CLI, [MODEL, '--lock-out', lockOut, '--report', reportOut, '--force']);
  assert.equal(r.status, 0, r.stderr);

  const locks = readJSON(lockOut);
  assert.equal(locks.format, 'brickkit-visible-locks');
  assert.ok(Array.isArray(locks.locked));
  assert.equal(new Set(locks.locked).size, locks.locked.length, '锁定文件不得有重复 ID');

  const report = readJSON(reportOut);
  assert.deepEqual(report.locked, locks.locked, '两份产物必须给出同一份锁定集合');
  assert.deepEqual(report.locked, [...report.visibleIds, ...report.uncertainIds]);
  assert.equal(report.locked.length, new Set(report.locked).size);

  // --ids-only 与 locked 逐行一致（脚本里最常用的一档）
  const idsOnly = run(CLI, [MODEL, '--ids-only']);
  assert.equal(idsOnly.status, 0, idsOnly.stderr);
  assert.deepEqual(idsOnly.stdout.trim().split('\n'), report.locked);

  // 把锁定文件原样当手工锁再喂回去：合并去重后必须逐字相同（自洽性）
  const again = run(CLI, [MODEL, '--lock-file', lockOut, '--pretty']);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).locked, report.locked);
});

test('CLI：显式视角与栅格参数生效，报告如实回显', () => {
  const r = run(CLI, [MODEL, '--views', '0,0;180,0', '--resolution', '96x64', '--min-pixels', '6', '--pad', '0.05']);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.deepEqual(report.views, [{ az: 0, el: 0 }, { az: 180, el: 0 }]);
  assert.deepEqual(report.settings.resolution, { w: 96, h: 64 });
  assert.equal(report.settings.minPixels, 6);
  assert.equal(report.settings.pad, 0.05);
  // 只给两个视角时，被这两个方向挡死的件会比六面视角多（可见性结论必须跟着视角走）
  const six = JSON.parse(run(CLI, [MODEL]).stdout);
  assert.ok(report.counts.hidden >= six.counts.hidden);
});

test('CLI：非法参数 / 不安全路径一律退出码 2 且不写盘', () => {
  const cases = [
    [path.join(OUT, 'no-such-model.brick.json')],
    [MODEL, '--views', 'front'],
    [MODEL, '--resolution', '8'],
    [MODEL, '--min-pixels', '0'],
    [MODEL, '--unknown-flag'],
    [MODEL, '--lock-out', path.join(OUT, 'nodir', 'x.json')],
    [MODEL, '--lock-out', MODEL],                      // 拒绝覆盖输入模型
    [MODEL, '--report', MODEL],
  ];
  for (const args of cases) {
    const r = run(CLI, args);
    assert.equal(r.status, 2, `应退出 2：${args.join(' ')} → ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', '失败时 stdout 不得输出半成品 JSON');
  }
  // --help 走 0 与 stdout
  const help = run(CLI, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法: node tools\/visible-parts\.mjs/);
});

test('集成：repair-visible 用可见件锁定文件后不再对可见件出候选', () => {
  // 夹具：一块 4×4 底板 + 一件悬空的 1×1 砖（validate 会报 floating），两件都可见。
  const fixture = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: '可见件锁定集成夹具', front: '+z' },
    steps: [{ n: 1, parts: ['base', 'floating'] }],
    parts: [
      { id: 'base', part: '41539', color: 0, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'floating', part: '3005', color: 4, at: [8, 6, 8], rot: 0, step: 1 },
    ],
  };
  const modelPath = path.join(OUT, 'fixture.float.brick.json');
  const locksPath = path.join(OUT, 'fixture.float.locks.json');
  fs.writeFileSync(modelPath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');

  const gen = run(CLI, [modelPath, '--lock-out', locksPath, '--force']);
  assert.equal(gen.status, 0, gen.stderr);
  const locks = readJSON(locksPath);
  assert.deepEqual(locks.locked, ['base', 'floating'], '两件在单件模型里都可见 → 都应被锁');

  // 不加锁：repair-visible 会给出「把悬空件吸到凸点上」的候选
  const free = run(REPAIR, [modelPath, '--max-evaluations', '8']);
  assert.equal(free.status, 0, free.stderr);
  assert.equal(JSON.parse(free.stdout).status, 'repair-candidate');

  // 加上自动锁定：可见件一个都不许动 → 无解，并且原因明确写着 locked
  const locked = run(REPAIR, [modelPath, '--lock-file', locksPath, '--max-evaluations', '8']);
  assert.equal(locked.status, 1, '锁定后应无解（退出码 1）');
  const report = JSON.parse(locked.stdout);
  assert.equal(report.status, 'no-solution');
  assert.equal(report.chosen, null);
  assert.deepEqual(report.locks.evidence.sort(), ['base', 'floating']);
  const rejected = report.noSolution.perFault.flatMap((f) => Object.keys(f.rejected));
  assert.ok(rejected.includes('locked'), `候选应因锁定被否决，实际：${JSON.stringify(rejected)}`);
});
