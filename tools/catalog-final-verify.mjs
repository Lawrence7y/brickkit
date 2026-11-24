#!/usr/bin/env node
// 目录迁移收口验证器：按固定命令清单依次执行定向检查、语义验收、迁移 dry-run 与完整测试套件，
// 全部 stdout/stderr 原样落盘，输出 JSON 汇总（命令 / 退出码 / 日志路径），任何一条失败即退出非零。
//
// 边界（重要）：
//   - 本脚本**不执行正式迁移**：不含任何 --apply 调用；迁移 dry-run 只跑 tools/catalog-migration-shadow.mjs
//     的默认 dry-run 模式（影子目录 + 快照还原，不写正式 catalog/锁）。
//   - 所有子命令以 node child_process spawnSync **无 shell** 运行（无 glob/管道/重定向注入面）；
//     完整套件按磁盘 test/*.test.mjs 逐文件枚举后显式传参（等价于 package.json 的 test/*.test.mjs glob）。
//   - 日志不截断：stdout 与 stderr 原始字节拼接写入 <out-dir>/<id>.log，汇总不解析日志内容、
//     不用尾段推断计数（通过与否只认 spawnSync 的退出码）。
//
// 用法：node tools/catalog-final-verify.mjs [--out-dir out/catalog-final-validation]
// 退出码：0 = 全部命令成功；1 = 任一命令失败或环境异常。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const outDirFlag = args.includes('--out-dir') ? args[args.indexOf('--out-dir') + 1] : null;
const OUT_DIR = path.resolve(ROOT, outDirFlag || 'out/catalog-final-validation');

fs.mkdirSync(OUT_DIR, { recursive: true });
const logOf = (id) => path.join(OUT_DIR, `${id}.log`);

/** 无 shell 运行：stdout+stderr 原始字节完整落盘；返回 { exitCode, durationMs, log, logBytes } */
function run(id, cmd, cmdArgs) {
  const t0 = Date.now();
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'buffer', timeout: 3600000, maxBuffer: Infinity });
  const durationMs = Date.now() - t0;
  const log = logOf(id);
  if (r.error) {
    // spawn 本身失败（找不到可执行文件等）：错误消息也原样记入日志
    fs.writeFileSync(log, `SPAWN-ERROR: ${r.error.stack || r.error.message}\n`);
  } else {
    fs.writeFileSync(log, Buffer.concat([r.stdout || Buffer.alloc(0), r.stderr || Buffer.alloc(0)]));
  }
  const entry = {
    id,
    command: [cmd, ...cmdArgs].join(' '),
    cwd: ROOT,
    exitCode: r.error ? -1 : (r.status ?? -1),
    signal: r.signal || null,
    durationMs,
    log: path.relative(ROOT, log),
    logBytes: fs.statSync(log).size,
    ok: !r.error && r.status === 0,
  };
  console.log(`${entry.ok ? 'OK  ' : 'FAIL'}  ${id}  exit=${entry.exitCode}  ${durationMs}ms  ${entry.log}`);
  return entry;
}

// 完整套件：按磁盘逐文件枚举（与 package.json "test": "node --test --test-concurrency=2 test/*.test.mjs" 等价，
// 但不依赖 shell 展开；只收 *.test.mjs，与 glob 语义一致）
const testFiles = fs.readdirSync(path.join(ROOT, 'test'))
  .filter((n) => n.endsWith('.test.mjs'))
  .sort()
  .map((n) => `test/${n}`);

const commands = [
  run('01-4740-measure-check', process.execPath, ['tools/catalog-migration-4740-measure.mjs', '--check']),
  run('02-migration-tests', process.execPath, ['--test', 'test/catalog-migration.test.mjs']),
  run('03-migration-apply-fault-injection', process.execPath, ['--test', 'test/catalog-migration-apply.test.mjs']),
  run('04-catalog-semantics-test', process.execPath, ['--test', 'test/catalog-semantics.test.mjs']),
  run('05-semantic-acceptance', process.execPath, ['tools/catalog-semantics-acceptance.mjs', '--out-dir', path.join(OUT_DIR, 'catalog-semantics-validation')]),
  // 迁移 dry-run（无 --apply）：S1 影子重建 + S5b 桥接 + 夹具 + S4 取证预演，不写正式目录
  run('06-migration-dry-run', process.execPath, ['tools/catalog-migration-shadow.mjs']),
  run('07-full-suite', process.execPath, ['--test', '--test-concurrency=2', ...testFiles]),
];

const allOk = commands.every((c) => c.ok);
const summary = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform} ${process.arch}`,
  cwd: ROOT,
  note: '本脚本不执行正式迁移（无 --apply）；全部子命令无 shell 运行，日志完整落盘、不截断；'
    + '通过与否只认退出码，不从日志推断计数',
  testFileCount: testFiles.length,
  testFiles,
  commands,
  allOk,
};
const summaryFile = path.join(OUT_DIR, 'summary.json');
fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(`\n汇总：${path.relative(ROOT, summaryFile)}  全部成功=${allOk}`);
process.exit(allOk ? 0 : 1);
