#!/usr/bin/env node
// tools/photo-loop-acceptance.mjs —— 照片闭环**真实 HTTP 端到端**验收（W5）
//
// 它做什么：起一个真的回环 HTTP 服务（注册 tools/photo-loop-executors.mjs 的 7 个执行器），
// 用真实 GT 照片清单（examples/lantern.photos.gt.json，4 张带 roll 的 jpg）与真实模型
// （examples/lantern.reconstructed.v10.brick.json）跑完整条链路：
//
//   上传去重 → 模型写入 → 纠正（幂等/版本冲突）→ 任务入队（queued 不是完成）
//   → 任务执行（inspect / validate / diagnose / diff）→ 失败路径（revise 无渲染诊断 → failed）
//   → 崩溃恢复（遗留 running 的 run.json → interrupted）→ 导出（版本绑定 + stale 拒绝）
//   → 进程重启（版本不归零、任务与产物仍在）
//
// 不做什么：不伪造照片、不降低任何门槛、不用 mock 执行器、不把「跳过了」写成通过。
// 所有断言都基于 HTTP 响应体、磁盘产物与 CLI 的真实退出码；每一条都写进 summary.json。
//
// 用法：
//   node tools/photo-loop-acceptance.mjs [--keep] [--with-booklet] [--session <id>] [--skip-diff]
//   日志与产物：out/photo-loop-validation/<时间戳>/{server.log,acceptance.log,summary.json,work/}
//
// 退出码：0 = 全部检查通过；1 = 有检查失败（summary.json 里逐条给出 expected/actual）；2 = 用法/环境错误。

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createSessionServer } from '../src/core/session-server.js';
import { createPhotoLoopExecutors } from './photo-loop-executors.mjs';
import { createLoopContext, readJsonFile, summarizeSession } from './photo-loop.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const OUT_ROOT = path.join(REPO, 'out', 'photo-loop-validation');
const GT_MANIFEST = path.join(REPO, 'examples', 'lantern.photos.gt.json');
const GT_PHOTO_DIR = path.join(REPO, 'examples', 'lantern-photos-gt');
const MODEL_FILE = path.join(REPO, 'examples', 'lantern.reconstructed.v10.brick.json');

const quiet = { log() {}, warn() {}, error() {} };

// ------------------------------------------------------------------ 断言收集

class Checks {
  constructor() {
    this.rows = [];
    this.failures = 0;
  }

  /** 记录一条断言。`fn` 抛错即失败，错误原文进 actual（不吞异常）。 */
  async run(name, fn, { required = true } = {}) {
    const started = Date.now();
    try {
      const value = await fn();
      this.rows.push({ name, ok: true, ms: Date.now() - started, ...(value === undefined ? {} : { actual: shrink(value) }) });
      return { ok: true, value };
    } catch (err) {
      this.failures += 1;
      this.rows.push({ name, ok: false, required, ms: Date.now() - started, error: String(err?.message || err).slice(0, 1200) });
      return { ok: false, error: err };
    }
  }

  /** 只记录信息（不算断言）。 */
  note(name, value) {
    this.rows.push({ name, ok: true, info: true, actual: shrink(value) });
  }

  get ok() { return this.failures === 0; }
}

function shrink(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  const text = JSON.stringify(value);
  if (text.length <= 1600) return value;
  return { _truncated: true, preview: `${text.slice(0, 1200)}…`, bytes: text.length };
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}：期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`);
}

function assertMatch(text, re, label) {
  if (!re.test(String(text))) throw new Error(`${label}：${JSON.stringify(text)} 不匹配 ${re}`);
}

function assertDeepEqual(actual, expected, label) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label}：期望 ${b}，实得 ${a}`);
}


/** 读 ndjson 行（坏行丢弃）。 */
function readJsonLines(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.split(String.fromCharCode(10)).filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// ------------------------------------------------------------------ HTTP 客户端

function httpJson(baseUrl, method, urlPath, body = null, headers = {}) {
  const url = new URL(urlPath, baseUrl);
  const payload = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8');
  const opts = {
    method,
    hostname: url.hostname,
    port: url.port,
    path: `${url.pathname}${url.search}`,
    headers: {
      ...(payload ? { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' } : {}),
      ...(payload ? { 'content-length': payload.length } : {}),
      ...headers,
    },
  };
  return new Promise((resolve, reject) => {
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, body: json, bytes: buf, length: buf.length });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 上传照片：`POST /api/photos?name=<文件名>`，原始字节（服务端按魔数嗅探）。 */
async function uploadPhoto(baseUrl, name, bytes) {
  const url = new URL('/api/photos', baseUrl);
  url.searchParams.set('name', name);
  return new Promise((resolve, reject) => {
    const req = http.request({
      method: 'POST', hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`,
      headers: { 'content-type': 'application/octet-stream', 'content-length': bytes.length },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { json = null; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('error', reject);
    req.write(bytes);
    req.end();
  });
}

async function downloadArtifact(baseUrl, id, { allowStale = false } = {}) {
  const url = `/api/artifacts/${encodeURIComponent(id)}/file${allowStale ? '?allowStale=1' : ''}`;
  const r = await httpJson(baseUrl, 'GET', url);
  return { status: r.status, headers: r.headers, bytes: r.length, body: r.body };
}

// ------------------------------------------------------------------ 主流程

export async function runAcceptance({
  sessionId = `accept-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`,
  keep = false,
  withBooklet = false,
  skipDiff = false,
  repo = REPO,
} = {}) {
  if (!fs.existsSync(GT_MANIFEST)) throw new Error(`缺少真实 GT 清单：${GT_MANIFEST}`);
  if (!fs.existsSync(MODEL_FILE)) throw new Error(`缺少真实模型：${MODEL_FILE}`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const runDir = path.join(OUT_ROOT, stamp);
  const workRoot = path.join(runDir, 'work');
  fs.mkdirSync(workRoot, { recursive: true });

  const logLines = [];
  const log = (line) => {
    const text = typeof line === 'string' ? line : JSON.stringify(line);
    logLines.push(`${new Date().toISOString()} ${text}`);
    fs.writeFileSync(path.join(runDir, 'acceptance.log'), `${logLines.join('\n')}\n`, 'utf8');
  };
  const checks = new Checks();
  const serverLogLines = [];
  const serverLog = { log: (...a) => { const s = a.map(String).join(' '); serverLogLines.push(s); log(`[server] ${s}`); }, warn: (...a) => log(`[server:warn] ${a.map(String).join(' ')}`), error: (...a) => log(`[server:error] ${a.map(String).join(' ')}`) };

  log(`photo-loop acceptance 开始：session=${sessionId} dir=${path.relative(repo, runDir)}`);
  let server = null;
  let baseUrl = null;
  const meta = { sessionId, runDir: path.relative(repo, runDir).split(path.sep).join('/'), startedAt: new Date().toISOString(), node: process.version, platform: process.platform };

  const stop = async (tag) => {
    if (!server) return;
    await server.close();
    log(`服务已关闭（${tag}）`);
    server = null;
    baseUrl = null;
  };

  try {
    // 会话目录必须落在本次 runDir 下：把 workRoot 注入 store 的方式是 root + work/<id>，
    // 因此这里把 repo 换成 runDir（cli 路径照旧用真实 REPO）。服务端 root 只用于解析
    // work/<session> 与 dist/viewer.html；dist 在 runDir 下不存在 → 用 viewerFile 指到真实 dist。
    const rootForServer = workRoot;
    fs.mkdirSync(path.join(rootForServer, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(repo, 'dist', 'viewer.html'), path.join(rootForServer, 'dist', 'viewer.html'));

    const createServer = (opts) => createSessionServer({
      root: rootForServer,
      sessionId,
      executors: createPhotoLoopExecutors(),
      pollIntervalMs: 0,
      allowTaskRun: true,
      log: serverLog,
      ...opts,
    });
    /** 起服务并写回外层的 server/baseUrl（stop() 只认外层变量，避免 shadow 造成「关错对象」）。 */
    const boot = async (tag) => {
      if (server) await stop(`boot-${tag}`);
      const created = createServer({});
      await new Promise((resolve, reject) => {
        created.server.once('error', reject);
        created.server.listen(0, '127.0.0.1', resolve);
      });
      const port = created.server.address().port;
      server = created;
      baseUrl = `http://127.0.0.1:${port}`;
      log(`服务已启动（${tag}）：${baseUrl}`);
      return { server: created, baseUrl };
    };

    const sessionDir = path.join(rootForServer, 'work', sessionId);
    const loopDir = path.join(sessionDir, 'loop');
    const runsDir = path.join(sessionDir, 'runs');
    const exportsDir = path.join(sessionDir, 'exports');
    const statusFile = path.join(sessionDir, 'status.json');

    // ---------------------------------------------------------------- 1) 上传去重
    await boot('第一次启动');

    const photos = fs.readdirSync(GT_PHOTO_DIR).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).sort();
    const photoBytes = photos.map((f) => ({ name: f, bytes: fs.readFileSync(path.join(GT_PHOTO_DIR, f)) }));
    await checks.run('上传：4 张 GT 照片首次上传全部 201 且非 duplicate', async () => {
      const results = [];
      for (const p of photoBytes) {
        const r = await uploadPhoto(baseUrl, p.name, p.bytes);
        results.push({ name: p.name, status: r.status, duplicate: r.body?.duplicate, file: r.body?.file });
      }
      assertEqual(results.length, 4, '上传张数');
      for (const r of results) {
        assertEqual(r.status, 201, `${r.name} 状态码`);
        assertEqual(r.duplicate, false, `${r.name} duplicate`);
      }
      return results;
    });

    await checks.run('上传去重：同内容再传 → 200 duplicate:true，且不新增文件', async () => {
      const before = fs.readdirSync(path.join(sessionDir, 'photos')).length;
      const r = await uploadPhoto(baseUrl, photoBytes[0].name, photoBytes[0].bytes);
      assertEqual(r.status, 200, '重复上传状态码');
      assertEqual(r.body?.duplicate, true, 'duplicate');
      const after = fs.readdirSync(path.join(sessionDir, 'photos')).length;
      assertEqual(after, before, '重复上传后的文件数');
      return { status: r.status, duplicate: r.body?.duplicate, file: r.body?.file, before, after };
    });

    await checks.run('上传去重：同名不同内容 → 201 且加 -1 后缀（内容不同不是重复）', async () => {
      const fake = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
      const r = await uploadPhoto(baseUrl, photoBytes[1].name, fake);
      assertEqual(r.status, 201, '同名不同内容状态码');
      assertMatch(r.body?.file, /-1\.jpe?g$/i, '同名不同内容应加后缀');
      // 清理：这个文件不属于 GT 照片集，会让照片哈希偏离清单
      fs.rmSync(path.join(sessionDir, 'photos', r.body.file), { force: true });
      server.store.refresh();
      return { status: r.status, file: r.body?.file, removed: true };
    });

    await checks.run('照片集：photoCount=4 且每张带 sha256（内容寻址）', async () => {
      const info = (await httpJson(baseUrl, 'GET', '/api/info')).body;
      assertEqual(info.photoCount, 4, 'photoCount');
      assert(Array.isArray(info.photos), 'photos 必须是数组');
      assert(info.photos.every((p) => /^[0-9a-f]{64}$/.test(p.sha256)), '每张照片必须有 64 位 sha256');
      return { photoCount: info.photoCount, photoVersion: info.photoVersion, files: info.photos.map((p) => p.file) };
    });

    // ---------------------------------------------------------------- 2) 模型写入（Harness 角色）
    await checks.run('模型写入：Harness 写 model.brick.json 后版本 n 与 sha 可读、产物绑定可算', async () => {
      const modelText = fs.readFileSync(MODEL_FILE, 'utf8');
      const before = (await httpJson(baseUrl, 'GET', '/api/info')).body;
      server.store.writeModel(modelText);
      const after = (await httpJson(baseUrl, 'GET', '/api/info')).body;
      assertEqual(before.hasModel, false, '写之前不应有模型');
      assertEqual(after.hasModel, true, '写之后必须有模型');
      assertEqual(after.modelVersion.n, 1, '版本号应从 1 开始');
      assertMatch(after.modelVersion.sha, /^[0-9a-f]{64}$/, 'sha 必须是 64 位十六进制');
      return { n: after.modelVersion.n, sha: after.modelVersion.sha.slice(0, 12), versionBefore: before.version };
    });

    // ---------------------------------------------------------------- 3) 纠正：幂等 / 版本冲突
    const modelSha = (await httpJson(baseUrl, 'GET', '/api/info')).body.modelVersion.sha;
    let correctionKey = null;
    await checks.run('纠正：带 expect.modelSha 提交 → 201 open（尚未处理）', async () => {
      const r = await httpJson(baseUrl, 'POST', '/api/corrections', {
        partId: 'p070', comment: '验收：这一层应换成同色 1x4 板', part: '3010', color: 31, at: [6, 28, 5],
        idempotencyKey: `accept-corr-${stamp}`, expect: { modelSha },
      });
      assertEqual(r.status, 201, '状态码');
      assertEqual(r.body?.correction?.state, 'open', 'state');
      assertEqual(r.body?.correction?.modelSha, modelSha, '纠正行必须带当前 modelSha');
      correctionKey = r.body?.correction?.correctionKey;
      assert(typeof correctionKey === 'string' && correctionKey.length > 0, 'correctionKey 必须存在');
      return { status: r.status, state: r.body?.correction?.state, correctionKey };
    });

    await checks.run('纠正幂等：同 idempotencyKey 再提交 → 200 duplicate:true，不新增行', async () => {
      const linesBefore = fs.readFileSync(path.join(sessionDir, 'corrections.ndjson'), 'utf8').trim().split('\n').length;
      const r = await httpJson(baseUrl, 'POST', '/api/corrections', {
        partId: 'p070', comment: '验收：这一层应换成同色 1x4 板', idempotencyKey: `accept-corr-${stamp}`,
      });
      assertEqual(r.status, 200, '状态码');
      assertEqual(r.body?.duplicate, true, 'duplicate');
      const linesAfter = fs.readFileSync(path.join(sessionDir, 'corrections.ndjson'), 'utf8').trim().split('\n').length;
      assertEqual(linesAfter, linesBefore, '纠正文件行数');
      return { status: r.status, duplicate: r.body?.duplicate, linesBefore, linesAfter };
    });

    await checks.run('纠正版本冲突：expect.modelSha 给旧值 → 409 version-conflict（details 带 expected/current）', async () => {
      const r = await httpJson(baseUrl, 'POST', '/api/corrections', {
        partId: 'p999', comment: '过期版本的纠正', expect: { modelSha: 'deadbeef'.repeat(8) },
      });
      assertEqual(r.status, 409, '状态码');
      assertEqual(r.body?.code, 'version-conflict', 'code');
      assert(r.body?.details?.expected && r.body?.details?.current, 'details 必须同时给 expected 与 current');
      return { status: r.status, code: r.body?.code, expected: r.body.details.expected.modelSha?.slice(0, 10), current: r.body.details.current.modelSha?.slice(0, 10) };
    });

    // ---------------------------------------------------------------- 4) 任务：入队 ≠ 完成
    const task = async (kind, params = {}, extra = {}) => {
      const created = await httpJson(baseUrl, 'POST', '/api/tasks', { kind, params, ...extra });
      assertEqual(created.status, 201, `入队 ${kind} 状态码`);
      assertEqual(created.body?.task?.status, 'queued', `${kind} 入队后状态`);
      const id = created.body.task.id;
      const ran = await httpJson(baseUrl, 'POST', `/api/tasks/${id}/run`);
      return { id, created, ran };
    };

    await checks.run('任务：入队只到 queued（不伪造完成），随后 run 才执行', async () => {
      // 先把「已标定清单」放进 loop/：GT 清单 4 张都带 roll，这是人工标定的清单路径
      fs.mkdirSync(loopDir, { recursive: true });
      fs.copyFileSync(GT_MANIFEST, path.join(loopDir, 'photos.json'));
      const created = await httpJson(baseUrl, 'POST', '/api/tasks', {
        kind: 'photo-inspect', idempotencyKey: `accept-inspect-${stamp}`, correctionKeys: [correctionKey],
      });
      assertEqual(created.status, 201, '入队状态码');
      const t = created.body.task;
      assertEqual(t.status, 'queued', '入队后 status');
      assertEqual(t.startedAt, null, '入队后不得有 startedAt');
      const queuedView = (await httpJson(baseUrl, 'GET', `/api/tasks/${t.id}`)).body.task;
      assertEqual(queuedView.status, 'queued', '读回仍是 queued');
      assertEqual(queuedView.done, false, 'queued 不是完成');
      // 纠正此刻必须显示 queued（被任务引用），绝不能显示 applied
      const corr = (await httpJson(baseUrl, 'GET', '/api/corrections')).body.corrections.find((c) => c.correctionKey === correctionKey);
      assertEqual(corr.state, 'queued', '被排队任务引用的纠正状态');
      const ran = await httpJson(baseUrl, 'POST', `/api/tasks/${t.id}/run`);
      assertEqual(ran.status, 200, 'run 状态码');
      return { taskId: t.id, queuedStatus: t.status, correctionStateWhileQueued: corr.state, afterRun: ran.body.task.status };
    });

    await checks.run('任务 photo-inspect：真实执行 photo-init/check-photos，落 run.json 与 status.json，机位判 measured', async () => {
      const st = readJsonFile(statusFile);
      assert(st, 'status.json 必须存在');
      assertEqual(st.writtenBy, 'photo-loop', 'writtenBy');
      assertEqual(st.stage, 'inspect', 'stage');
      assertEqual(st.pose.passed, true, `GT 清单 4 张都带 roll，机位应 passed（实际 assumed=${JSON.stringify(st.pose.assumed)}）`);
      assertEqual(st.pose.measured, 4, 'measured 张数');
      const runs = fs.readdirSync(runsDir).filter((d) => fs.existsSync(path.join(runsDir, d, 'run.json')));
      assert(runs.length >= 1, '至少一条 run.json');
      const inspectRun = runs.map((d) => readJsonFile(path.join(runsDir, d, 'run.json'))).find((r) => r.stage === 'inspect' && r.status === 'ok');
      assert(inspectRun, '必须有一条 ok 的 inspect run');
      return { loopState: st.loopState, pose: st.pose.state, measured: st.pose.measured, inspectRun: inspectRun.runId, inputDigest: inspectRun.inputDigest.slice(0, 12) };
    });

    await checks.run('任务产物：inspect 的产物已登记且可按 id 下载（版本绑定当前模型）', async () => {
      const arts = (await httpJson(baseUrl, 'GET', '/api/artifacts')).body.artifacts;
      assert(arts.length >= 1, '至少登记一个产物');
      const a = arts[0];
      assertEqual(a.stale, false, '刚登记的产物不应 stale');
      assertEqual(a.modelVersion.sha, modelSha, '产物必须钉在任务入队时的模型 sha');
      const dl = await downloadArtifact(baseUrl, a.id);
      assertEqual(dl.status, 200, '下载状态码');
      assertEqual(dl.headers['x-artifact-stale'], '0', 'x-artifact-stale');
      return { count: arts.length, id: a.id, kind: a.kind, stale: a.stale, bytes: dl.bytes };
    });

    await checks.run('纠正状态：任务 ok 但没有返回该纠正结果 → 仍是 open（不得显示已处理）', async () => {
      const r = await httpJson(baseUrl, 'GET', '/api/corrections');
      const row = r.body.corrections.find((c) => c.correctionKey === correctionKey);
      assertEqual(row.state, 'open', '纠正状态');
      assertEqual(row.handled, false, 'handled');
      assertEqual(r.body.summary.resolutions, 0, '不得有 resolution 行');
      return { state: row.state, handled: row.handled, resolutions: r.body.summary.resolutions };
    });

    // ---------------------------------------------------------------- 5) 失败路径：revise 缺渲染诊断
    await checks.run('任务 photo-revise（无渲染诊断）→ failed(no-render-diagnose)，模型与纠正都不变', async () => {
      const modelBefore = fs.readFileSync(path.join(sessionDir, 'model.brick.json'));
      const created = await httpJson(baseUrl, 'POST', '/api/tasks', { kind: 'photo-revise', params: {}, correctionKeys: [correctionKey] });
      assertEqual(created.status, 201, '入队状态码');
      const ran = await httpJson(baseUrl, 'POST', `/api/tasks/${created.body.task.id}/run`);
      assertEqual(ran.status, 200, 'run 返回 200（任务本身执行完毕）');
      const t = ran.body.task;
      assertEqual(t.status, 'failed', '任务状态');
      assertEqual(t.error?.code, 'no-render-diagnose', 'error.code');
      assertEqual(t.artifacts.length, 0, '失败任务不得登记产物');
      assertDeepEqual(fs.readFileSync(path.join(sessionDir, 'model.brick.json')), modelBefore, '失败任务不得改模型');
      const corr = (await httpJson(baseUrl, 'GET', '/api/corrections')).body.corrections.find((c) => c.correctionKey === correctionKey);
      assertEqual(corr.state, 'open', '失败任务不得把纠正标成已处理');
      return { status: t.status, code: t.error?.code, artifacts: t.artifacts.length, correctionState: corr.state };
    });

    // ---------------------------------------------------------------- 6) 崩溃恢复：遗留 running 的 run
    await checks.run('恢复：遗留 running 的 run.json（死 pid）在下一次阶段执行时标 interrupted，不重跑不标成功', async () => {
      const staleRunId = 'validate-19700101T000000Z-dead00';
      const staleDir = path.join(runsDir, staleRunId);
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(path.join(staleDir, 'run.json'), `${JSON.stringify({
        schemaVersion: 'photo-loop-run/1', runId: staleRunId, stage: 'validate', status: 'running',
        startedAt: '1970-01-01T00:00:00.000Z', endedAt: null, pid: 999999, inputDigest: 'deadbeefdead',
        inputs: [], bindings: {}, outputs: [], commands: [], exitCode: null, error: null, nextStage: null,
      }, null, 2)}\n`, 'utf8');

      const created = await httpJson(baseUrl, 'POST', '/api/tasks', { kind: 'photo-validate', params: {} });
      assertEqual(created.status, 201, '入队状态码');
      const ran = await httpJson(baseUrl, 'POST', `/api/tasks/${created.body.task.id}/run`);
      assertEqual(ran.status, 200, 'run 状态码');
      assertEqual(ran.body.task.status, 'ok', `validate 任务应 ok（实际 ${ran.body.task.status}: ${ran.body.task.error?.code}）`);
      const after = readJsonFile(path.join(staleDir, 'run.json'));
      assertEqual(after.status, 'interrupted', '遗留 run 状态');
      assertEqual(after.error?.code, 'interrupted', 'error.code');
      assert(/未完成/.test(String(after.error?.message)), '错误信息必须写明未完成');
      return { staleRunId, after: after.status, validateTask: ran.body.task.status };
    });

    await checks.run('validate 阶段：0 error 且 6 个结构审计码全 0（含 seam/motion 旗标）', async () => {
      const tasks = (await httpJson(baseUrl, 'GET', '/api/tasks?kind=photo-validate')).body.tasks;
      const ok = tasks.filter((t) => t.status === 'ok');
      assert(ok.length >= 1, '必须有成功的 validate 任务');
      const st = readJsonFile(statusFile);
      assert(st.validate, 'status.json 必须有 validate 结论');
      assertEqual(st.validate.ok, true, `validate 未通过：errors=${st.validate.errors} structural=${JSON.stringify(st.validate.structural)}`);
      assertEqual(st.validate.structuralTotal, 0, '结构码合计');
      return { errors: st.validate.errors, structuralTotal: st.validate.structuralTotal, warnings: st.validate.warnings, runId: st.validate.runId };
    });

    // ---------------------------------------------------------------- 7) 导出前置：未跑 diff 时被拦
    await checks.run('导出前置：缺 diff 证据时 export → 403/终态 failed(export-gated)，不产出任何文件', async () => {
      const created = await httpJson(baseUrl, 'POST', '/api/tasks', { kind: 'photo-export', params: { exportKinds: ['viewer'] } });
      assertEqual(created.status, 201, '入队状态码');
      const ran = await httpJson(baseUrl, 'POST', `/api/tasks/${created.body.task.id}/run`);
      assertEqual(ran.body.task.status, 'failed', '任务状态');
      assertEqual(ran.body.task.error?.code, 'export-gated', 'error.code');
      assert(/没有与当前版本绑定的 diff 证据/.test(String(ran.body.task.error?.message)), `错误信息应点名缺 diff 证据，实得：${ran.body.task.error?.message}`);
      const files = fs.existsSync(exportsDir) ? fs.readdirSync(exportsDir) : [];
      assertEqual(files.length, 0, '被拦时 exports/ 必须为空');
      const st = readJsonFile(statusFile);
      assertEqual(st.exportGate.passed, false, 'status.exportGate.passed');
      return { status: ran.body.task.status, code: ran.body.task.error?.code, exportFiles: files.length, gateReasons: st.exportGate.reasons };
    });

    // ---------------------------------------------------------------- 8) diff（慢）与状态升级
    if (skipDiff) {
      checks.note('diff 阶段：--skip-diff，本次不执行（结论只能是 pending-confirmation）', { skipped: true });
    } else {
      await checks.run('任务 photo-diff：真实 4 张 GT 对账，双门槛通过（score≥0.6 且 gate.passed）', async () => {
        const created = await httpJson(baseUrl, 'POST', '/api/tasks', { kind: 'photo-diff', params: {} });
        assertEqual(created.status, 201, '入队状态码');
        const ran = await httpJson(baseUrl, 'POST', `/api/tasks/${created.body.task.id}/run`);
        const t = ran.body.task;
        assertEqual(t.status, 'ok', `diff 任务状态（${t.error?.code || ''} ${t.error?.message || ''}）`);
        const st = readJsonFile(statusFile);
        assert(st.diff, 'status.json 必须有 diff 结论');
        assertEqual(st.diff.ok, true, `diff 未达双门槛：${JSON.stringify(st.diff.reasons)}`);
        assert(st.diff.score >= 0.6, `score ${st.diff.score}`);
        assertEqual(st.diff.gatePassed, true, 'gatePassed');
        assert(st.diff.nonDegraded >= 4, `非降级张数 ${st.diff.nonDegraded}`);
        return { score: st.diff.score, gatePassed: st.diff.gatePassed, nonDegraded: st.diff.nonDegraded, failedViews: st.diff.failedViews?.length ?? 0, runId: st.diff.runId };
      });

      // 产品语义（本轮）：会话里还留着 1 条 open 纠正 → **不得**宣称 completed。
      // exportGate 仍可全部通过（那是「能不能产出文件」），但 loopState 必须是 pending-confirmation，
      // delivery.formal 必须是 false。这里同时断言两件事，避免把「证据齐了」当成「最终交付」。
      await checks.run('状态判定：证据齐备但仍有 open 纠正 → exportGate 通过、loopState 不得 completed、delivery 非正式', async () => {
        const st = readJsonFile(statusFile);
        assertEqual(st.exportGate.passed, true, `exportGate.passed（reasons=${JSON.stringify(st.exportGate.reasons)}）`);
        assert(Math.max(0, st.corrections?.openUnresolved ?? 0) >= 1, `夹具前提：应仍有未处理纠正（实际 ${JSON.stringify(st.corrections?.openUnresolved)}）`);
        assertEqual(st.loopState, 'pending-confirmation', `loopState（reasons=${JSON.stringify(st.loopReasons)}）`);
        assertEqual(st.delivery?.formal, false, 'delivery.formal（有 open 纠正不得正式交付）');
        assert(st.loopReasons.some((r) => /未解决的纠正/.test(r)), `原因必须点名未解决纠正：${JSON.stringify(st.loopReasons)}`);
        return { loopState: st.loopState, exportGate: st.exportGate.passed, deliveryFormal: st.delivery?.formal, openUnresolved: st.corrections?.openUnresolved };
      });

      // 把那条 open 纠正显式结算（rejected 也算结算：它是当前模型上的真实结论），
      // 之后必须能升到 completed —— 证明不是「永远 pending」。
      await checks.run('结算 open 纠正后（当前模型上 rejected）→ loopState 升到 completed', async () => {
        const rows = readJsonLines(path.join(sessionDir, 'corrections.ndjson'));
        const openKeys = rows.map((r) => r.correctionKey).filter(Boolean);
        const st0 = readJsonFile(statusFile);
        const before = st0.corrections?.openUnresolved ?? 0;
        assert(before >= 1, `夹具前提：结算前应有未处理纠正，实际 ${before}`);
        for (const key of openKeys) {
          server.store.recordCorrectionResolution({
            correctionKey: key, status: 'rejected', by: 'acceptance',
            note: '验收：当前模型上不接受该修改（显式结算，保留历史）',
            modelShaBefore: server.store.getVersions().model.sha,
            modelShaAfter: server.store.getVersions().model.sha,
          });
        }
        const loopCtx = createLoopContext({ repoRoot: repo, workRoot: rootForServer, sessionId, sessionDir });
        const st = summarizeSession(loopCtx, { stage: null });
        assertEqual(st.corrections?.openUnresolved ?? 0, 0, '结算后不应再有未处理纠正');
        assertEqual(st.loopState, 'completed', `结算后 loopState（reasons=${JSON.stringify(st.loopReasons)}）`);
        // 注意：GT4 只有 4/14 张照片（check-photos.complete=false），所以**不能**正式交付。
        // completed 在这里的含义是「导出前置齐备」，不是「可正式交付」——这正是交付门禁分工的意义。
        assertEqual(st.delivery?.formal, false, 'GT4 不完整机位：即使纠正已结算也不得正式交付');
        assert(st.delivery?.reasons?.some((r) => /机位覆盖不完整/.test(r)), `必须点名机位覆盖：${JSON.stringify(st.delivery?.reasons)}`);
        return { before, after: st.corrections?.openUnresolved ?? 0, loopState: st.loopState, deliveryFormal: st.delivery?.formal };
      });
    }

    // ---------------------------------------------------------------- 9) 当前版本导出 + stale 拒绝
    if (!skipDiff) {
      const kinds = withBooklet ? ['viewer', 'ldraw', 'booklet'] : ['viewer', 'ldraw'];
      await checks.run(`任务 photo-export：当前版本导出 ${kinds.join('/')}，产物可下载且 stale=false`, async () => {
        const created = await httpJson(baseUrl, 'POST', '/api/tasks', { kind: 'photo-export', params: { exportKinds: kinds } });
        assertEqual(created.status, 201, '入队状态码');
        const ran = await httpJson(baseUrl, 'POST', `/api/tasks/${created.body.task.id}/run`);
        const t = ran.body.task;
        assertEqual(t.status, 'ok', `导出任务状态（${t.error?.code || ''} ${t.error?.message || ''}）`);
        assertEqual(t.artifacts.length, kinds.length, '产物数量');
        const downloaded = [];
        // 任务视图里 `artifacts` 是登记后的产物对象数组（id 在 `id` 字段）；没有 artifactIds 字段。
        for (const art of t.artifacts) {
          const id = art.id;
          const a = (await httpJson(baseUrl, 'GET', `/api/artifacts/${id}`)).body.artifact;
          assertEqual(a.stale, false, `${a.kind} stale`);
          const dl = await downloadArtifact(baseUrl, id);
          assertEqual(dl.status, 200, `${a.kind} 下载状态码`);
          assert(dl.bytes > 0, `${a.kind} 下载字节数必须 > 0`);
          downloaded.push({ id, kind: a.kind, bytes: dl.bytes, stale: dl.headers['x-artifact-stale'] });
        }
        return { taskId: t.id, artifacts: downloaded };
      });

      await checks.run('版本绑定：改模型后旧产物立刻 stale（下载 409），allowStale=1 才放行且带响应头', async () => {
        const arts = (await httpJson(baseUrl, 'GET', '/api/artifacts')).body.artifacts.filter((a) => a.stale === false);
        assert(arts.length >= 1, '必须有当前版本产物');
        const target = arts[0];
        // 改模型（只加一个无害的 meta 字段也会改变稳定 sha → 新版本）
        const model = JSON.parse(fs.readFileSync(path.join(sessionDir, 'model.brick.json'), 'utf8'));
        model.meta = { ...(model.meta || {}), acceptanceDrift: stamp };
        server.store.writeModel(model);
        server.store.refresh();
        const info = (await httpJson(baseUrl, 'GET', '/api/info')).body;
        assert(info.modelVersion.n >= 2, `模型版本必须递增（实得 ${info.modelVersion.n}）`);
        const blocked = await downloadArtifact(baseUrl, target.id);
        assertEqual(blocked.status, 409, '旧产物下载状态码');
        assertEqual(blocked.body?.code, 'artifact-stale', 'code');
        const allowed = await downloadArtifact(baseUrl, target.id, { allowStale: true });
        assertEqual(allowed.status, 200, 'allowStale=1 状态码');
        assertEqual(allowed.headers['x-artifact-stale'], '1', 'allowStale 必须带 x-artifact-stale:1');

        // 关键：状态必须由**当前磁盘证据**派生，而不是沿用上一次写下的 completed。
        // 直接重算一遍（等价于任意阶段执行时的刷新）——validate/diff 的 run 都绑定旧 sha，
        // 因此结论必须从 completed 退回 pending-confirmation。
        const drifted = summarizeSession(createLoopContext({
          repoRoot: repo, workRoot: rootForServer, sessionId, sessionDir,
        }), { stage: null });
        assertEqual(drifted.loopState, 'pending-confirmation', `改模型后重算的状态（reasons=${JSON.stringify(drifted.loopReasons)}）`);
        assertEqual(drifted.exportGate.passed, false, '改模型后导出前置必须失效');

        // 还原模型，让后续重启检查看到的是同一个 completed 版本
        server.store.writeModel(fs.readFileSync(MODEL_FILE, 'utf8'));
        server.store.refresh();
        const restored = summarizeSession(createLoopContext({
          repoRoot: repo, workRoot: rootForServer, sessionId, sessionDir,
        }), { stage: null });
        // 注意：此时纠正已在上一轮被显式结算（rejected），所以「模型还原 + 证据还原」后
        // 可以回到 completed；如果纠正仍未结算，这里应当是 pending-confirmation（语义见上面两条）。
        assertEqual(restored.corrections?.openUnresolved ?? 0, 0, '还原时应已无未处理纠正');
        assertEqual(restored.loopState, 'completed', `还原模型后状态应回到 completed（reasons=${JSON.stringify(restored.loopReasons)}）`);
        return {
          artifactId: target.id, blocked: blocked.status, allowed: allowed.status,
          header: allowed.headers['x-artifact-stale'],
          loopStateAfterDrift: drifted.loopState, exportGateAfterDrift: drifted.exportGate.passed,
          loopStateRestored: restored.loopState,
        };
      });
    }

    // ---------------------------------------------------------------- 10) 重启：版本不归零、任务与状态保留
    const beforeRestart = {
      modelN: (await httpJson(baseUrl, 'GET', '/api/info')).body.modelVersion.n,
      taskTotal: (await httpJson(baseUrl, 'GET', '/api/tasks')).body.summary.total,
      artifacts: (await httpJson(baseUrl, 'GET', '/api/artifacts')).body.artifacts.length,
      loopState: readJsonFile(statusFile).loopState,
    };
    await stop('重启前');
    await boot('第二次启动（同会话）');

    await checks.run('重启：模型版本 n 不归零、任务与产物仍在、status.json 可读', async () => {
      const info = (await httpJson(baseUrl, 'GET', '/api/info')).body;
      const tasks = (await httpJson(baseUrl, 'GET', '/api/tasks')).body;
      const arts = (await httpJson(baseUrl, 'GET', '/api/artifacts')).body.artifacts;
      assertEqual(info.modelVersion.n, beforeRestart.modelN, '重启后模型版本 n');
      assertEqual(tasks.summary.total, beforeRestart.taskTotal, '重启后任务总数');
      assertEqual(arts.length, beforeRestart.artifacts, '重启后产物数');
      assert(/^photo-loop-status/.test(readJsonFile(statusFile).schemaVersion || '') || readJsonFile(statusFile).schemaVersion === '2', 'status.json 版本');
      const queued = tasks.tasks.filter((t) => t.status === 'queued');
      assertEqual(queued.length, 0, '重启后不应出现幽灵 queued');
      return { modelN: info.modelVersion.n, tasks: tasks.summary.total, artifacts: arts.length, loopState: readJsonFile(statusFile).loopState };
    });

    await checks.run('重启：遗留 running 任务（原进程已死）标 interrupted，不标 ok、不写纠正结果', async () => {
      // 直接造一条「上一个进程在跑」的遗留任务
      const tasksFile = path.join(sessionDir, 'tasks.json');
      const db = readJsonFile(tasksFile);
      const ghost = {
        id: 'task-999999', seq: 999999, kind: 'photo-validate', status: 'running',
        idempotencyKey: null, createdAt: '1970-01-01T00:00:00.000Z', startedAt: '1970-01-01T00:00:00.000Z',
        endedAt: null, instanceId: 'inst-dead', pid: 999999, inputVersion: {}, correctionKeys: [],
        params: {}, note: null, result: null, artifacts: [], error: null, superseded: false, log: [],
      };
      db.tasks.push(ghost);
      db.seq = Math.max(db.seq || 0, 999999);
      fs.writeFileSync(tasksFile, `${JSON.stringify(db, null, 2)}\n`, 'utf8');
      await stop('恢复扫描前');
      await boot('第三次启动（恢复扫描）');
      const t = (await httpJson(baseUrl, 'GET', '/api/tasks/task-999999')).body.task;
      assertEqual(t.status, 'interrupted', '遗留任务状态');
      assertEqual(t.error?.code, 'interrupted', 'error.code');
      return { status: t.status, code: t.error?.code };
    });

    meta.serverLogLines = serverLogLines.length;
    meta.checks = checks.rows.length;
    meta.failures = checks.failures;
    meta.finishedAt = new Date().toISOString();

    const summary = {
      ok: checks.ok,
      protocol: 'photo-loop-acceptance/1',
      ...meta,
      sessionDir: path.relative(repo, sessionDir).split(path.sep).join('/'),
      modelFile: path.relative(repo, MODEL_FILE).split(path.sep).join('/'),
      manifestFile: path.relative(repo, GT_MANIFEST).split(path.sep).join('/'),
      checks: checks.rows,
    };
    fs.writeFileSync(path.join(runDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(runDir, 'server.log'), `${serverLogLines.join('\n')}\n`, 'utf8');
    log(`acceptance 结束：${checks.rows.length - (checks.rows.filter((r) => r.info).length)} 条断言，${checks.failures} 条失败`);
    return { ok: checks.ok, runDir, summary, checks };
  } finally {
    if (server) { try { await server.close(); } catch { /* ignore */ } }
    if (!keep) {
      // 保留日志与 summary，但清掉 work/ 下的临时会话（避免在 out/ 里堆 3.7MB viewer 与产物）；
      // --keep 时整份保留，便于人工复核。
      try { fs.rmSync(path.join(runDir, 'work'), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// ------------------------------------------------------------------ CLI

const USAGE = `用法：node tools/photo-loop-acceptance.mjs [--keep] [--with-booklet] [--skip-diff] [--session <id>]

  --keep          保留 out/photo-loop-validation/<时间戳>/work/ 下的会话目录（含产物）
  --with-booklet  导出加 booklet（需要系统 Chrome/Edge / CHROMIUM_PATH，约 +20s）
  --skip-diff     跳过真实 diff（约 115s）；此时 export 会被前置拦下，summary 里会如实记录
  --session <id>  会话 id（默认按时间戳生成）
  -h, --help      显示本帮助

退出码：0 = 全部断言通过；1 = 有断言失败；2 = 用法/环境错误。`;

function parseCli(argv) {
  const list = argv.map(String);
  if (list.includes('-h') || list.includes('--help')) return { help: true };
  const val = (k) => { const i = list.indexOf(`--${k}`); return i >= 0 ? list[i + 1] : null; };
  return {
    help: false,
    keep: list.includes('--keep'),
    withBooklet: list.includes('--with-booklet'),
    skipDiff: list.includes('--skip-diff'),
    sessionId: val('session'),
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  runAcceptance({
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    keep: opts.keep, withBooklet: opts.withBooklet, skipDiff: opts.skipDiff, repo: REPO,
  }).then((out) => {
    console.log(`[acceptance] ${out.ok ? 'PASS' : 'FAIL'}  日志：${path.relative(process.cwd(), out.runDir)}`);
    for (const row of out.checks.rows) {
      if (row.info) { console.log(`  · ${row.name}`); continue; }
      console.log(`  ${row.ok ? 'ok  ' : 'FAIL'} ${row.name}${row.ok ? '' : `\n        ${row.error}`}`);
    }
    process.exit(out.ok ? 0 : 1);
  }).catch((err) => {
    console.error(`[acceptance] 环境/用法错误：${err?.stack || err}`);
    process.exit(2);
  });
}
