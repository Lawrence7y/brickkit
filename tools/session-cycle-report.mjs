#!/usr/bin/env node
// Phase 52B：会话循环干预指标只读报告 CLI。
//
// 用法：
//   node tools/session-cycle-report.mjs --session <id> [--root <dir>]
//   node tools/session-cycle-report.mjs --session-dir work/<id> [--root <dir>]
//   node tools/session-cycle-report.mjs --help
//
// 只读边界：
//   · 只 fs.readFileSync 会话目录内四个固定文件：cycle-events.ndjson / cycle.json /
//     tasks.json / state.json；不创建目录、不写文件、不抢锁、不启动服务、不联网。
//   · --session-dir 必须落在 --root 内（realpath 后判定），且目录名是合法会话 id；
//     符号链接越界、绝对路径逃逸、多余参数、非法 JSON 一律退出码 2。
//   · 输出是白名单 JSON：只有计数、耗时、缺口与版本键，不含绝对路径、原图、真值、模型、
//     任务 result/log 或任何合成评分。身份永不接受（identityAccepted:false, applied:0）。
//
// import 本模块无副作用：不读 argv、不读文件、不退出进程。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  computeInterventionMetrics,
  mergeSessionInput,
  METRICS_SCHEMA_VERSION,
  CYCLE_EVENT_FILE,
  CYCLE_STATE_FILE,
  TASKS_FILE,
  STATE_FILE,
} from '../src/core/session-intervention-metrics.js';
import { SESSION_ID_RE, SessionError, isInside, resolveInside } from '../src/core/session-store.js';

export const USAGE = `用法：node tools/session-cycle-report.mjs --session <会话id> [--root <dir>]
      node tools/session-cycle-report.mjs --session-dir work/<会话id> [--root <dir>]
      node tools/session-cycle-report.mjs --help

  --session <id>      会话 id，只允许字母数字与 . _ -（1–64 字符，且不以符号开头）
  --session-dir <dir> 会话目录（必须在 --root 内，目录名须为合法会话 id）
  --root <dir>        仓库根（默认按本文件位置推导）
  -h, --help          显示本帮助

只读输出脱敏 JSON：干预次数、任务等待/运行/总耗时、版本失效与数据缺口。
时间缺失/倒序/跨版本/重复事件一律保守披露 null 与 gaps；不使用当前时间补造。
非法输入退出码 2。不读取原图、真值、模型内容，也不输出绝对路径。`;

/** 解析 CLI 参数；纯函数，不读 process、不退出进程。 */
export function parseArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  if (list.includes('-h') || list.includes('--help')) return { help: true };

  const valueOf = (name) => {
    const flag = `--${name}`;
    const i = list.indexOf(flag);
    if (i < 0) return undefined;
    const v = list[i + 1];
    if (v === undefined || v.startsWith('--')) {
      throw new SessionError('invalid-args', `${flag} 需要一个值`);
    }
    return v;
  };
  const sessionId = valueOf('session');
  const sessionDirArg = valueOf('session-dir');
  const rootArg = valueOf('root');
  if ((sessionId === undefined) === (sessionDirArg === undefined)) {
    throw new SessionError('invalid-args', '必须且只能提供 --session 或 --session-dir 之一');
  }
  if (sessionId !== undefined && !SESSION_ID_RE.test(sessionId)) {
    throw new SessionError('invalid-session', '会话 id 只允许字母数字与 . _ -（1–64 字符，且不以符号开头）');
  }
  const known = new Set(['--session', '--session-dir', '--root']);
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (known.has(token)) {
      i += 1; // 值已由 valueOf 校验
      continue;
    }
    throw new SessionError('invalid-args', `未知参数：${token}`);
  }
  return {
    help: false,
    sessionId: sessionId ?? path.basename(path.resolve(sessionDirArg)),
    sessionDirArg: sessionDirArg ?? null,
    root: rootArg ? path.resolve(rootArg) : null,
  };
}

export function defaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/** 解析并校验会话目录边界；realpath 后必须仍在 root 内。 */
function resolveSessionDir(opts, root) {
  const rootReal = fs.realpathSync(root);
  let candidate;
  if (opts.sessionDirArg) {
    candidate = path.resolve(opts.sessionDirArg);
  } else {
    candidate = resolveInside(rootReal, path.join('work', opts.sessionId));
  }
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch (err) {
    throw new SessionError('invalid-session-dir', '会话目录不存在或不可读', { details: { code: err && err.code } });
  }
  if (!isInside(rootReal, real)) {
    throw new SessionError('path-escape', '会话目录必须位于 --root 之内');
  }
  if (!SESSION_ID_RE.test(path.basename(real))) {
    throw new SessionError('invalid-session', '会话目录名不是合法会话 id');
  }
  return { sessionDir: real, sessionId: path.basename(real), rootReal };
}

function readJson(file, { label = '输入' } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new SessionError('read-failed', `${label}读取失败`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SessionError('invalid-json', `${label}不是合法 JSON`);
  }
}

function readNdjson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new SessionError('read-failed', `${label}读取失败`);
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      throw new SessionError('invalid-json', `${label}含非法 JSON 行`);
    }
  }
  return rows;
}

/** 只读收集四类显式输入；文件路径全部由固定常量 + resolveInside 得到。 */
export function readSessionInputs(sessionDir, rootReal) {
  const fileOf = (name) => resolveInside(sessionDir, name);
  const events = readNdjson(fileOf(CYCLE_EVENT_FILE), 'cycle events');
  const cycleDoc = readJson(fileOf(CYCLE_STATE_FILE), { label: 'cycle state' });
  const tasksDoc = readJson(fileOf(TASKS_FILE), { label: 'tasks' });
  const storeState = readJson(fileOf(STATE_FILE), { label: 'session state' });
  return mergeSessionInput({ events, cycleDoc, tasksDoc, storeState });
}

/** 输出白名单字段；任何额外 key 都不会进入报告。 */
function buildReport(sessionId, input) {
  const metrics = computeInterventionMetrics(input);
  return {
    schemaVersion: 'brickkit-session-intervention-report/1',
    metricSchemaVersion: METRICS_SCHEMA_VERSION,
    sessionId,
    safe: metrics.safe,
    counts: metrics.counts,
    durations: metrics.durations,
    gaps: metrics.gaps,
    excluded: metrics.excluded,
    sources: metrics.sources,
  };
}

const DENY_KEYS = new Set([
  'path', 'dir', 'file', 'photos', 'image', 'bytes', 'buffer', 'truth',
  'groundTruth', 'raw', 'model', 'result', 'log', 'correction', 'payload',
]);

/** 防御性复查：报告里不允许出现绝对路径、分隔符、真值字段名或合成评分。 */
export function assertSanitized(value, trail = 'report') {
  if (typeof value === 'string') {
    if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.includes('\\') || value.includes('..')) {
      throw new SessionError('unsafe-output', `${trail} 含疑似路径字符串`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertSanitized(v, `${trail}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (DENY_KEYS.has(key)) throw new SessionError('unsafe-output', `${trail}.${key} 不在输出白名单`);
      assertSanitized(v, `${trail}.${key}`);
    }
  }
}

/** 构造报告对象（供测试直接调用，不写 stdout）。 */
export function buildReportFromSession(argv, { root = defaultRoot() } = {}) {
  const opts = parseArgs(argv);
  if (opts.help) return null;
  const { sessionDir, sessionId, rootReal } = resolveSessionDir(opts, path.resolve(opts.root ?? root));
  const input = readSessionInputs(sessionDir, rootReal);
  const report = buildReport(sessionId, input);
  assertSanitized(report);
  return report;
}

/** CLI 入口；返回退出码，不直接 process.exit。 */
export function run(argv = process.argv.slice(2), { root = defaultRoot(), stdout = process.stdout, stderr = process.stderr } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    stderr.write(`${USAGE}\n\n${err.message}\n`);
    return 2;
  }
  if (opts.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const report = buildReportFromSession(argv, { root });
    if (!report) return 2;
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    stderr.write(`[session-cycle-report] ${message}\n`);
    return 2;
  }
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  process.exitCode = run();
}
