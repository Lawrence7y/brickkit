#!/usr/bin/env node
// BrickKit 本地照片会话服务（CLI）。真正的实现是 src/core/session-server.js 的工厂，
// 本文件只做三件事：解析参数、校验、listen。`import` 本模块不会退出进程、不会建目录、不会 listen。
//
// 用法：
//   node tools/session-serve.mjs --session lantern-bench [--port 8787] [--host 127.0.0.1]
//   node tools/session-serve.mjs --help
//
// 目录布局（会话目录 = work/<sessionId>/）：
//   photos/                       上传的照片（按内容 sha256 去重；重名不同内容加 -1 后缀）
//   model.brick.json              Harness/photo-loop 写的模型；服务只读并算稳定版本
//   status.json                   可选：Harness 写的状态摘要（只读，不校验内容）
//   corrections.ndjson            用户点选纠正（append-only）
//   corrections.resolution.ndjson 执行者写的处理结果（append-only）
//   state.json                    服务维护的版本/照片/产物索引（原子写）
//   tasks.json + tasks/*.json     任务队列与每条任务快照（原子写）
//   .session.lock / .tasks.lock / .corrections.lock  单写者与短临界区锁（自动清理）
//
// HTTP 接口与 JSON 字段见 docs/photo-session-api.md。
//
// 安全边界：
//   · 只监听回环地址；Host/Origin 只接受回环；不提供任意文件读写。
//   · 任务执行器是**白名单注入**：默认注入 tools/photo-loop-executors.mjs 的 8 个固定 kind
//     （photo-inspect / photo-scaffold / photo-validate / photo-diagnose / photo-diff /
//     photo-revise / photo-export / photo-optimize），它们只走 tools/photo-loop.mjs 的固定命令集
//     （参数数组 + `shell: false`），不执行任意命令、不接受请求体里的命令/argv；另注入独立的
//     photo-part-review 只读执行器（tools/session-part-review.mjs）与 photo-register-retake
//     补拍登记执行器（tools/session-retake.mjs）：只有后者在受控清单内原子追加一行。
//     其它 kind 仍然 400 unknown-kind；`--no-executors` 可退回「一个执行器都不注册」。
//   · 同一会话只允许一个写者进程；第二个进程会因 .session.lock 被占而报 session-locked(409)。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createSessionServer, assertLoopbackHost } from '../src/core/session-server.js';
import { SESSION_ID_RE, SessionError, stableHash } from '../src/core/session-store.js';

export const USAGE = `用法：node tools/session-serve.mjs --session <会话id> [--port 8787] [--host 127.0.0.1] [--poll-ms 1000] [--no-task-run] [--no-executors]

  --session <id>   会话 id，只允许字母数字与 . _ -（1–64 字符，且不以符号开头）
  --port <n>       端口，0–65535（0 = 随机端口，仅测试/调试用）
  --host <addr>    监听地址，只允许回环（127.0.0.1 / ::1 / localhost），默认 127.0.0.1
  --poll-ms <n>    文件轮询间隔毫秒，默认 1000；0 关闭轮询
  --no-task-run    关闭 POST /api/tasks/:id/run（任务只能由进程内执行器消费）
  --no-executors   不注册任何任务执行器：POST /api/tasks 一律 unknown-kind（纯浏览器/只读演示用）
  --root <dir>     仓库根（默认按本文件位置推导）
  -h, --help       显示本帮助

默认注册 8 个照片闭环执行器（含 optimize 优化入口）、1 个独立的只读零件复核执行器
（tools/photo-loop-executors.mjs、tools/session-part-review.mjs）与 1 个补拍登记执行器
（tools/session-retake.mjs）：它们只运行固定的本机实现，不执行请求体里的命令或任意 argv。
同一会话只允许一个写者进程（.session.lock）；第二个进程会明确报 session-locked(409)。
import 本模块无副作用：不读 argv、不建目录、不 listen、不 exit。`;

/** 解析 CLI 参数；不读 process、不退出进程。 */
export function parseArgs(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const has = (name) => list.includes(`--${name}`) || (name.length === 1 && list.includes(`-${name}`));
  const flag = (name, def) => {
    const i = list.indexOf(`--${name}`);
    if (i < 0) return def;
    const v = list[i + 1];
    if (v === undefined || v.startsWith('--')) return def;
    return v;
  };
  if (has('h') || has('help')) return { help: true };

  const sessionId = String(flag('session', ''));
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new SessionError('invalid-session', '会话 id 只允许字母数字与 . _ -（1–64 字符，且不以符号开头）');
  }
  const portRaw = flag('port', '8787');
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new SessionError('invalid-port', `端口必须是 0–65535 的整数，收到：${portRaw}`);
  }
  const host = String(flag('host', '127.0.0.1'));
  assertLoopbackHost(host);
  const pollRaw = flag('poll-ms', '1000');
  const pollIntervalMs = Number(pollRaw);
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 0 || pollIntervalMs > 600000) {
    throw new SessionError('invalid-poll', `--poll-ms 必须是 0–600000 的整数，收到：${pollRaw}`);
  }
  let root = null;
  if (flag('root')) {
    root = path.resolve(String(flag('root')));
  }
  return {
    help: false,
    sessionId,
    port,
    host,
    pollIntervalMs,
    root,
    allowTaskRun: !list.includes('--no-task-run'),
    // 默认注册照片闭环执行器；--no-executors 退回「一个都不注册」（只读演示 / 回归用）。
    registerExecutors: !list.includes('--no-executors'),
  };
}

export function defaultRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/** 加载照片闭环执行器（惰性 import：import 本模块仍然零副作用，也不预加载 3MB 目录）。 */
async function loadPhotoLoopExecutors() {
  try {
    const [loop, partReview, retake] = await Promise.all([
      import('./photo-loop-executors.mjs'),
      import('./session-part-review.mjs'),
      import('./session-retake.mjs'),
    ]);
    // 新 kind 单独注册：保留 createPhotoLoopExecutors 的旧 7 个 stage 协议与数量断言。
    return {
      ...loop.createPhotoLoopExecutors(),
      [partReview.PART_REVIEW_KIND]: partReview.createPartReviewExecutor(),
      [retake.RETAKE_KIND]: retake.createRetakeExecutor(),
    };
  } catch (err) {
    throw new Error(`照片闭环 / 零件复核 / 补拍登记执行器加载失败（${err.message}）：服务不会注册任何 kind；确认相关模块存在`);
  }
}

/** 启动服务。返回 { server, close, sessionId, port, host }；listen 失败会 reject。 */
export async function startFromArgs(argv = process.argv.slice(2), { root = defaultRoot(), log = console, executors = null } = {}) {
  const opts = parseArgs(argv);
  if (opts.help) return { help: true, usage: USAGE };
  // 执行器：调用方可显式覆盖（测试注入），否则按 --no-executors 决定是否注入照片闭环白名单。
  const resolvedExecutors = executors ?? (opts.registerExecutors === false ? {} : await loadPhotoLoopExecutors());
  const app = createSessionServer({
    root: opts.root ?? root,
    sessionId: opts.sessionId,
    executors: resolvedExecutors,
    pollIntervalMs: opts.pollIntervalMs,
    allowTaskRun: opts.allowTaskRun,
    log,
  });
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      app.server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      app.server.removeListener('error', onError);
      resolve();
    };
    app.server.once('error', onError);
    app.server.once('listening', onListening);
    app.server.listen(opts.port, opts.host);
  }).catch(async (err) => {
    // listen 失败（端口占用等）时要把会话写锁与 timer 一起释放，不能留下「锁被占但没服务」的状态。
    try { await app.close(); } catch { /* ignore */ }
    throw err;
  });
  const address = app.server.address();
  const port = address && typeof address === 'object' ? address.port : opts.port;
  log.log(`[session-serve] 会话 ${opts.sessionId}  http://${opts.host}:${port}/?session=${opts.sessionId}`);
  log.log(`[session-serve] 目录 ${app.store.paths.sessionDirRelative}  监听 model.brick.json / status.json / photos/`);
  log.log(`[session-serve] 纠正落盘 ${app.store.paths.correctionFileRelative}  处理结果 ${app.store.paths.resolutionFileRelative}`);
  const startup = app.tasks.startup;
  if (startup.interrupted.length) log.log(`[session-serve] 恢复：${startup.interrupted.length} 条中断任务已标 interrupted（${startup.interrupted.join(', ')}）`);
  if (startup.queued.length) log.log(`[session-serve] 恢复：${startup.queued.length} 条排队任务仍在 queued（${startup.queued.join(', ')}）`);
  log.log(`[session-serve] 已注册任务执行器 ${app.tasks.executors.length} 个：${app.tasks.executors.join(', ') || '(无)'}`);
  if (!app.tasks.executors.length) log.log('[session-serve] 未注册任务执行器：POST /api/tasks 会拒绝未知 kind；不执行任何命令');
  return {
    ...app,
    sessionId: opts.sessionId,
    host: opts.host,
    port,
    sessionKey: stableHash({ session: opts.sessionId, root: opts.root ?? root }).slice(0, 8),
    close: async () => {
      await app.close();
      log.log('[session-serve] 已关闭');
    },
  };
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const parsed = { help: false };
  try {
    Object.assign(parsed, parseArgs(process.argv.slice(2)));
  } catch (err) {
    console.error(`${USAGE}\n\n${err.message}`);
    process.exit(2);
  }
  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }
  let run;
  try {
    run = await startFromArgs(process.argv.slice(2));
  } catch (err) {
    // 会话已被另一存活进程独占（session-locked）或端口占用：给出可操作的中文提示，不打印裸栈。
    const hint = err && err.code === 'session-locked'
      ? '该会话已有另一个服务进程在写；请先关闭它，勿并发启动两个写者。'
      : '启动失败。';
    console.error(`[session-serve] ${hint}\n${err && err.message ? err.message : err}`);
    process.exit(2);
  }
  const shutdown = async (signal) => {
    console.log(`[session-serve] 收到 ${signal}，正在关闭…`);
    try { await run.close(); } catch (err) { console.error(err); }
    process.exit(0);
  };
  process.once('SIGINT', () => { shutdown('SIGINT'); });
  process.once('SIGTERM', () => { shutdown('SIGTERM'); });
}
