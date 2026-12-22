#!/usr/bin/env node
/**
 * Phase 53B：实物复拼记录只读 CLI（init / validate / summarize）。
 *
 * 只读保证：validate 与 summarize 只读取 JSON 并输出脱敏结果，不写回、不创建文件。
 * init 只在用户明确指定的、尚不存在的新目录里创建一份空白计划记录（append-only
 * 语义：工具不提供任何改写/覆盖已存在记录的入口）。
 *
 * 输出一律为 JSON，不回显绝对路径、原图、BOM、真实姓名或真值 payload。
 * 退出码：init 0=已创建 / 2=拒绝（目标已存在或参数错误）；
 *         validate 0=合法 / 1=不合法 / 2=用法或 IO 错误；
 *         summarize 0=已产出汇总 / 2=用法或 IO 错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PHYSICAL_REASSEMBLY_SCHEMA,
  createBlankReassemblyRecord,
  validateReassemblyRecord,
  summarizeReassembly,
} from '../src/core/physical-reassembly.js';

const ERROR_SCHEMA = 'brickkit-physical-reassembly-error/1';
const RECORD_FILE = 'reassembly.json';
const MAX_FILE_BYTES = 1 << 20;
const MAX_RECORDS = 1000;
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const USAGE = `用法：
  node tools/physical-reassembly.mjs init --out <新目录> [--object-id <id>] [--family-id <id>]
  node tools/physical-reassembly.mjs validate --record <记录文件>
  node tools/physical-reassembly.mjs summarize --records <记录目录> | --record <记录文件>
  node tools/physical-reassembly.mjs --help

init：只在用户明确指定的新目录创建空白计划记录；目录已存在一律拒绝，绝不覆盖。
validate / summarize：只读，不写回；不输出绝对路径、原图、BOM、真实姓名或真值。
退出码：init 0=创建 / 2=拒绝；validate 0=合法 / 1=不合法 / 2=错误；summarize 0=汇总 / 2=错误。`;

const USAGE_CODES = Object.freeze({
  'usage-unknown-command': '未知命令：只接受 init、validate、summarize（输入值不回显）',
  'usage-option-not-allowed': '参数不被该命令接受（输入值不回显）',
  'usage-option-missing': '缺少必需参数（输入值不回显）',
  'usage-option-duplicate': '参数重复（输入值不回显）',
  'usage-help-mixed': '--help 必须单独使用，不能与其他参数混用',
  'usage-invalid': '参数不合法（输入值不回显）',
});

const issue = (code, msg, extra = {}) => ({ code, msg, ...extra });

function usageError(code = 'usage-invalid') {
  const safe = Object.hasOwn(USAGE_CODES, code) ? code : 'usage-invalid';
  console.log(JSON.stringify({ ok: false, schema: ERROR_SCHEMA, errors: [issue(safe, USAGE_CODES[safe])] }, null, 2));
  return 2;
}

function fail(code, msg) {
  console.log(JSON.stringify({ ok: false, schema: ERROR_SCHEMA, errors: [issue(code, msg)] }, null, 2));
  return 2;
}

function output(value, exitCode) {
  console.log(JSON.stringify(value, null, 2));
  return exitCode;
}

/** 展示用路径：仓库内相对路径，仓库外只给 basename，绝不输出绝对路径。 */
function displayPath(file) {
  const abs = path.resolve(file);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (abs.startsWith(root + path.sep)) return path.relative(root, abs).split(path.sep).join('/');
  return path.basename(abs);
}

function parse(argv) {
  const first = argv[0];
  if (first === '--help' || first === '-h') {
    return { command: null, help: true, args: {}, flags: [], unknown: [], duplicate: [], positional: 0, rawCount: argv.length };
  }
  const [command, ...rest] = argv;
  const options = {
    command: command || null, help: false, args: {}, flags: [],
    unknown: [], duplicate: [], positional: 0, rawCount: argv.length,
  };
  const valueFlags = new Map([
    ['--out', 'out'], ['--record', 'record'], ['--records', 'records'],
    ['--object-id', 'objectId'], ['--family-id', 'familyId'],
  ]);
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (valueFlags.has(arg)) {
      const key = valueFlags.get(arg);
      options.flags.push(key);
      if (Object.hasOwn(options.args, key)) options.duplicate.push(key);
      const value = rest[++i];
      if (value === undefined || value === '' || value.startsWith('--')) {
        options.unknown.push(`missing:${key}`);
        continue;
      }
      if (!Object.hasOwn(options.args, key)) options.args[key] = value;
    } else if (arg.startsWith('-')) {
      options.unknown.push('unknown-option');
    } else {
      options.positional += 1;
    }
  }
  return options;
}

function allowedFlags(command) {
  if (command === 'init') return new Set(['out', 'objectId', 'familyId']);
  if (command === 'validate') return new Set(['record']);
  if (command === 'summarize') return new Set(['record', 'records']);
  return new Set();
}

function readJsonFile(file) {
  const abs = path.resolve(file);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('not-regular');
  if (st.size > MAX_FILE_BYTES) throw new Error('too-large');
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

/** init：只创建用户明确指定的新目录；目标已存在一律拒绝，绝不覆盖。 */
function commandInit(args) {
  if (args.out === undefined) return usageError('usage-option-missing');
  if (args.objectId !== undefined && !SAFE_TOKEN.test(args.objectId)) {
    return fail('object-id-invalid', 'objectId 必须是安全 token');
  }
  if (args.familyId !== undefined && !SAFE_TOKEN.test(args.familyId)) {
    return fail('family-id-invalid', 'familyId 必须是安全 token');
  }
  const target = path.resolve(args.out);
  const parent = path.dirname(target);
  // 目标必须不存在：不覆盖、不复用、不跟随链接。
  try {
    fs.lstatSync(target);
    return fail('target-exists', '目标目录已存在：init 只接受新目录，绝不覆盖');
  } catch (err) {
    if (err && err.code !== 'ENOENT') return fail('target-unreadable', '目标路径无法检查');
  }
  // 父目录必须是真实存在的普通目录（不递归创建，避免意外扩大写入范围）。
  try {
    const pst = fs.lstatSync(parent);
    if (pst.isSymbolicLink() || !pst.isDirectory()) return fail('parent-not-directory', '父路径必须是真实存在的普通目录');
  } catch {
    return fail('parent-missing', '父目录不存在：init 不会递归创建目录');
  }
  let record;
  try {
    record = createBlankReassemblyRecord({
      objectId: args.objectId || '',
      familyId: args.familyId || '',
    });
  } catch {
    return fail('record-init-failed', '无法生成空白记录');
  }
  try {
    fs.mkdirSync(target, { recursive: false });
  } catch {
    return fail('target-create-failed', '无法创建新目录');
  }
  try {
    fs.writeFileSync(path.join(target, RECORD_FILE), JSON.stringify(record, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
  } catch {
    // 目录已创建但写文件失败：不留下可用半成品，尽量清理刚建的目录。
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
    return fail('record-write-failed', '无法写入空白记录');
  }
  return output({
    ok: true,
    schema: PHYSICAL_REASSEMBLY_SCHEMA,
    created: true,
    directory: path.basename(target),
    recordFile: RECORD_FILE,
    result: 'planned',
    note: '已创建空白计划记录；须人工填写 objectId/familyId、逐步勾选、起止时间与版本摘要后才可能判为 passed。',
  }, 0);
}

/** validate：只读校验单份记录；不写回、不回显记录原文。 */
function commandValidate(args) {
  if (args.record === undefined) return usageError('usage-option-missing');
  let record;
  try {
    record = readJsonFile(args.record);
  } catch {
    return output({ ok: false, schema: ERROR_SCHEMA, errors: [issue('record-unreadable', '记录文件无法读取或解析（不回显路径）')] }, 2);
  }
  const result = validateReassemblyRecord(record);
  return output(result, result.ok ? 0 : 1);
}

/** summarize：只读汇总目录内所有 .json 记录（或单份 --record）；不写回。 */
function commandSummarize(args) {
  const hasDir = args.records !== undefined;
  const hasFile = args.record !== undefined;
  if (hasDir === hasFile) return usageError('usage-option-missing');
  let records = [];
  const readErrors = [];
  if (hasFile) {
    try {
      records.push(readJsonFile(args.record));
    } catch {
      records.push(null);
      readErrors.push(issue('record-unreadable', '记录文件无法读取或解析'));
    }
  } else {
    let abs;
    try {
      abs = path.resolve(args.records);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isDirectory()) return fail('records-not-directory', '--records 必须是真实存在的普通目录');
    } catch {
      return fail('records-unreadable', '--records 目录无法读取');
    }
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      return fail('records-unreadable', '--records 目录无法列出');
    }
    const jsonFiles = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'));
    if (jsonFiles.length > MAX_RECORDS) return fail('records-too-many', '记录文件数量超过上限');
    for (const entry of jsonFiles) {
      try {
        records.push(readJsonFile(path.join(abs, entry.name)));
      } catch {
        records.push(null);
        readErrors.push(issue('record-unreadable', '目录内某记录无法读取或解析（不回显路径）'));
      }
    }
  }
  const summary = summarizeReassembly({ records });
  return output({
    ...summary,
    source: hasDir ? 'directory' : 'file',
    sourceDisplay: displayPath(hasDir ? args.records : args.record),
    readErrors: readErrors.length ? readErrors.map((e) => e.code) : [],
  }, 0);
}

function main() {
  const rawArgs = process.argv.slice(2);
  const options = parse(rawArgs);

  if (options.help) {
    const alone = rawArgs.length === 1 && (rawArgs[0] === '--help' || rawArgs[0] === '-h')
      || (rawArgs.length === 2 && ['init', 'validate', 'summarize'].includes(rawArgs[0]) && (rawArgs[1] === '--help' || rawArgs[1] === '-h'));
    if (alone) { console.log(USAGE); return 0; }
    return usageError('usage-help-mixed');
  }
  if (!['init', 'validate', 'summarize'].includes(options.command)) return usageError('usage-unknown-command');
  if (options.duplicate.length) return usageError('usage-option-duplicate');
  if (options.positional > 0 || options.unknown.length) {
    return usageError(options.unknown.some((u) => u.startsWith('missing:')) ? 'usage-option-missing' : 'usage-invalid');
  }
  const allowed = allowedFlags(options.command);
  for (const flag of options.flags) {
    if (!allowed.has(flag)) return usageError('usage-option-not-allowed');
  }
  if (options.command === 'init') return commandInit(options.args);
  if (options.command === 'validate') return commandValidate(options.args);
  return commandSummarize(options.args);
}

try {
  process.exitCode = main();
} catch {
  try {
    console.log(JSON.stringify({ ok: false, schema: ERROR_SCHEMA, errors: [issue('unexpected-error', '程序或输入处理异常（不显示堆栈、路径或输入值）')] }, null, 2));
  } catch { /* 输出失败也保持脱敏 */ }
  process.exitCode = 2;
}
