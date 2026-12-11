
/**
 * Phase 15 包 B —— `npm run test:fast` 的**执行契约**（本文件是轻量件，实测 < 1 秒）。
 *
 * 为什么单独成文件：本包的增强验证（`phase15-low-contrast-mask-and-fast-test.test.mjs`）
 * 要做 60239 六视角 + 四模型端到端重建，实测 **186 秒**——那是验收套件，不能塞进
 * 「15–90 秒的日常入口」里。而**快速入口自己的契约**（清单存在性、`package.json` 接线、
 * Windows 不弹黑窗、`--filter`/位置参数语义）恰恰是最该由日常入口守护的：
 * 它一旦漂移，所有人都会以为自己跑过了回归。因此把它拆出来收进 `test:fast` 清单。
 *
 * 本文件只做四件事，全部是**文本/进程契约**，不碰模型与几何：
 *   · `P15B.7`  `--list` 逐行输出真实存在的 `test/…test.mjs`，且 `--json` 与逐行一致；
 *   · `P15B.8`  `package.json` 新增 `test:fast` 且 `test` / `test:e2e` / `test:all` 逐字未改；
 *   · `P15B.9`  Windows 不弹黑窗：`windowsHide: true` 显式、可执行代码里无 `detached`/`shell`；
 *   · `P15B.10` `--filter` 与位置参数的选择语义正确，非法参数 exit 2 而非静默跑全量。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

// ================================================================ 6) 快速入口契约

test('P15B.7: tools/run-fast-tests.mjs --list 逐行列出真实存在的 test/*.test.mjs', () => {
  const res = spawnSync(process.execPath, ['tools/run-fast-tests.mjs', '--list'], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(res.status, 0, `--list 必须 exit 0，实测 ${res.status}：${res.stderr}`);
  const lines = res.stdout.split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 15, `快速清单至少 15 个文件，实测 ${lines.length}`);
  for (const line of lines) {
    assert.match(line, /^test\/.+\.test\.mjs$/, `--list 每行必须是 test/…test.mjs，实测 ${line}`);
    assert.ok(fs.existsSync(path.join(ROOT, line)), `清单文件必须真实存在：${line}`);
    // 快速入口不得收浏览器用例
    assert.ok(!line.startsWith('test/e2e/'), `快速入口不得收 e2e 用例：${line}`);
  }
  // --list --json 必须能被解析且与逐行清单一致
  const resJson = spawnSync(process.execPath, ['tools/run-fast-tests.mjs', '--list', '--json'], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(resJson.status, 0);
  const parsed = JSON.parse(resJson.stdout);
  assert.equal(parsed.count, lines.length);
  assert.deepEqual(parsed.tests.map((t) => t.file), lines);
  for (const t of parsed.tests) assert.ok(typeof t.why === 'string' && t.why.length > 5, `每条清单必须带 why：${t.file}`);
});

test('P15B.8: package.json 新增 test:fast，且 test / test:e2e / test:all 逐字未被改动', () => {
  const pkg = readJSON('package.json');
  assert.equal(pkg.scripts['test:fast'], 'node tools/run-fast-tests.mjs');
  // 三条既有脚本必须保持原样：本包只新增，不改语义。
  assert.equal(pkg.scripts.test, 'node --test --test-concurrency=2 "test/*.test.mjs"');
  assert.equal(pkg.scripts['test:e2e'], 'node --test --test-concurrency=1 "test/e2e/**/*.test.mjs"');
  assert.equal(pkg.scripts['test:all'], 'npm run test && npm run test:e2e');
  assert.ok(fs.existsSync(path.join(ROOT, 'tools/run-fast-tests.mjs')));
});

test('P15B.9: 快速入口严格不弹黑窗 —— windowsHide 显式、无 detached、无 shell', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools/run-fast-tests.mjs'), 'utf8');
  // 先剥掉块注释与行注释：注释里为了解释「为什么不用」会提到这两个选项名，
  // 断言应针对**可执行代码**而不是说明文字（否则注释里写一句就成了自相矛盾）。
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/).map((line) => line.replace(/(^|\s)\/\/.*$/, '$1')).join('\n');
  // 用户硬要求（Windows）：不许弹命令提示符黑窗。
  assert.match(code, /windowsHide:\s*true/, 'spawn 必须显式 windowsHide: true');
  assert.doesNotMatch(code, /detached\s*:/, '可执行代码里不得出现 detached 选项（会开独立控制台窗口）');
  assert.doesNotMatch(code, /shell\s*:/, '可执行代码里不得出现 shell 选项（会多一层 cmd.exe）');
  // 必须直接 exec node（不经 npm 转发），否则 Windows 下 npm 自己就是一层 cmd。
  assert.match(code, /spawnSync\(process\.execPath/, '必须用 spawnSync(process.execPath, …) 直接起 node');
  assert.doesNotMatch(code, /execSync\(|exec\(/, '不得用 exec/execSync（它们走 shell）');
  // 用 spawnSync 同步跑：不留下后台进程（后台进程在本 worker 退出后仍可能弹窗）。
  assert.doesNotMatch(code, /[^S]spawn\(/, '必须用 spawnSync（同步），不得用异步 spawn');
});

test('P15B.10: --filter 与位置参数的选择语义正确，且非法参数 exit 2 而不是静默跑全量', () => {
  const run = (args) => spawnSync(process.execPath, ['tools/run-fast-tests.mjs', ...args], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
  });
  const all = run(['--list']).stdout.split(/\r?\n/).filter(Boolean);

  const filtered = run(['--list', '--filter', 'mask']).stdout.split(/\r?\n/).filter(Boolean);
  assert.ok(filtered.length > 0 && filtered.length < all.length, `--filter mask 必须缩小清单：${filtered.length}/${all.length}`);
  for (const f of filtered) assert.ok(f.includes('mask'), `--filter mask 的结果必须都含 mask：${f}`);

  // 位置参数：只跑清单内的那些，且顺序稳定（按文件名排序）。
  const picks = [all[0], all[2]];
  const explicit = run(['--list', ...picks]).stdout.split(/\r?\n/).filter(Boolean);
  assert.deepEqual(explicit, picks.slice().sort(), '位置参数选择必须与清单排序一致');

  // 清单外的文件 → exit 2 并给出明确提示（绝不静默跑全量）。
  const bad = run(['--list', 'test/not-in-list.test.mjs']);
  assert.equal(bad.status, 2, `清单外文件必须 exit 2，实测 ${bad.status}`);
  assert.match(bad.stderr, /不在快速清单内/);

  // 未知选项 → exit 2。
  assert.equal(run(['--nope']).status, 2);
  // 带 `--` 透传时不报错（--list 只看清单，不跑测试）。
  assert.equal(run(['--list', '--', '--test-name-pattern', 'P13B']).status, 0);
});
