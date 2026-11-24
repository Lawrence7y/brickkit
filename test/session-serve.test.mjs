// 照片会话服务（W2）定向测试：模块导入无副作用、上传/去重、纠正状态与幂等键、
// 输入版本冲突、重启恢复与中断任务、任务失败、产物版本绑定、SSE 与 /api/info 同形。
//
// 全部用临时 root（fs.mkdtempSync）+ listen(0) 随机端口，不碰真实 work/，不启动外部进程，
// 不联网，不调用任何仓库脚本。执行器全部是测试内注入的假函数。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import {
  createSessionServer,
  assertLoopbackHost,
  isLoopbackHost,
} from '../src/core/session-server.js';
import {
  SESSION_ID_RE,
  SessionError,
  createSessionStore,
  photoSetHash,
  sanitizePhotoName,
  stableHash,
  writeFileAtomic,
} from '../src/core/session-store.js';
import { createTaskManager } from '../src/core/session-tasks.js';
import { parseArgs, startFromArgs, USAGE } from '../tools/session-serve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };

// ---------------------------------------------------------------- 测试工具

/** 最小合法 PNG（8 字节签名 + IHDR 头），用于通过魔数嗅探。 */
function pngBytes(tag = 0) {
  const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(1, 8);
  ihdr.writeUInt32BE(1, 12);
  ihdr[16] = 8; ihdr[17] = 6;
  ihdr[24] = tag % 256;
  return Buffer.concat([head, ihdr, Buffer.alloc(16, tag % 256)]);
}

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-session-test-'));
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'viewer.html'), '<!doctype html><title>stub viewer</title>');
  return root;
}

async function startApp(t, { sessionId = 's1', executors = {}, pollIntervalMs = 0, allowTaskRun = true, root } = {}) {
  const base = root ?? makeRoot();
  const app = createSessionServer({ root: base, sessionId, executors, pollIntervalMs, allowTaskRun, log: quietLog });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {
    app,
    root: base,
    port,
    baseUrl,
    url: (p) => baseUrl + p,
    get: (p) => fetch(baseUrl + p),
    json: async (p) => {
      const r = await fetch(baseUrl + p);
      return { status: r.status, body: await r.json() };
    },
    postJson: async (p, obj) => {
      const r = await fetch(baseUrl + p, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(obj),
      });
      return { status: r.status, body: await r.json() };
    },
    upload: async (name, buf, extra = '') => {
      const r = await fetch(`${baseUrl}/api/photos?name=${encodeURIComponent(name)}${extra}`, {
        method: 'POST',
        body: buf,
      });
      const text = await r.text();
      return { status: r.status, body: text ? JSON.parse(text) : null };
    },
  };
}

/** 打开 SSE，返回按事件名排队的读取器；调用 stop() 关闭连接。 */
function openSse(baseUrl, { timeoutMs = 5000 } = {}) {
  const events = new Map(); // name → [payload...]
  const waiters = new Map(); // name → [{ resolve, reject, timer }]
  let buf = '';
  let closed = false;
  const req = http.get(`${baseUrl}/api/events`, { headers: { accept: 'text/event-stream' } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        idx = buf.indexOf('\n\n');
        const ev = /^event: (.+)$/m.exec(block);
        const data = /^data: (.+)$/m.exec(block);
        if (!ev || !data) continue;
        let payload;
        try { payload = JSON.parse(data[1]); } catch { continue; }
        const name = ev[1].trim();
        const list = waiters.get(name);
        if (list && list.length) {
          const w = list.shift();
          clearTimeout(w.timer);
          w.resolve(payload);
        } else {
          if (!events.has(name)) events.set(name, []);
          events.get(name).push(payload);
        }
      }
    });
  });
  req.on('error', () => { /* stop()/close 时正常 */ });
  return {
    next(name) {
      const queued = events.get(name);
      if (queued && queued.length) return Promise.resolve(queued.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待 SSE ${name} 超时（已关闭=${closed}）`)), timeoutMs);
        if (!waiters.has(name)) waiters.set(name, []);
        waiters.get(name).push({ resolve, reject, timer });
      });
    },
    stop() {
      closed = true;
      for (const list of waiters.values()) {
        for (const w of list) { clearTimeout(w.timer); w.reject(new Error('SSE 已关闭')); }
      }
      waiters.clear();
      req.destroy();
    },
  };
}

function modelA() {
  return { name: 'A', parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0] }] };
}

function modelB() {
  return { name: 'B', parts: [{ id: 'p1', part: '3001', color: 1, at: [0, 0, 0] }] };
}

// ---------------------------------------------------------------- 1. 导入无副作用

test('导入 session-serve.mjs / 工厂模块不退出进程、不建 work 目录、不 listen', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-session-import-'));
  const probe = `
    import { createSessionServer } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/core/session-server.js')).href)};
    import * as cli from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'tools/session-serve.mjs')).href)};
    console.log(JSON.stringify({ exports: Object.keys(cli).sort(), t: typeof createSessionServer }));
  `;
  // 用临时 cwd 跑：如果模块在顶层建目录，会落在 tmp 里被下面的断言发现。
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: tmp,
    encoding: 'utf8',
    timeout: 20000,
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(out.status, 0, `导入应正常退出，stderr=${out.stderr}`);
  const payload = JSON.parse(out.stdout.trim());
  assert.equal(payload.t, 'function');
  assert.deepEqual(payload.exports, ['USAGE', 'defaultRoot', 'parseArgs', 'startFromArgs']);

  // 同进程内直接 createSessionServer 也不再有任何顶层副作用：store 构造才建目录。
  const root = makeRoot();
  const before = fs.readdirSync(root).sort();
  assert.deepEqual(before, ['dist'], '未构造 store 前不应有 work/');
  const app = createSessionServer({ root, sessionId: 'dry', pollIntervalMs: 0, log: quietLog });
  assert.equal(app.server.listening, false, '工厂不应 listen');
  assert.ok(fs.existsSync(path.join(root, 'work', 'dry', 'photos')), '构造后才建会话目录');
  fs.rmSync(root, { recursive: true, force: true });
  return app.close();
});

test('CLI 参数校验：非法会话 id / 端口 / 非回环 host 都抛错，不退出进程', () => {
  assert.throws(() => parseArgs([]), (err) => err instanceof SessionError && err.code === 'invalid-session');
  assert.throws(() => parseArgs(['--session', '../etc']), (err) => err.code === 'invalid-session');
  assert.throws(() => parseArgs(['--session', 'ok', '--port', 'abc']), (err) => err.code === 'invalid-port');
  assert.throws(() => parseArgs(['--session', 'ok', '--port', '70000']), (err) => err.code === 'invalid-port');
  assert.throws(() => parseArgs(['--session', 'ok', '--host', '0.0.0.0']), (err) => err.code === 'non-loopback-host');
  assert.throws(() => parseArgs(['--session', 'ok', '--host', '192.168.1.10']), (err) => err.code === 'non-loopback-host');
  const help = parseArgs(['--help']);
  assert.equal(help.help, true);
  assert.match(USAGE, /--session/);
  assert.equal(parseArgs(['--session', 'S_1.x', '--port', '0']).sessionId, 'S_1.x');
  assert.equal(parseArgs(['--session', 'ok', '--no-task-run']).allowTaskRun, false);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(assertLoopbackHost('::1'), '::1');
});

test('startFromArgs 起随机端口、close 后端口可复用（无遗留 timer）', async () => {
  const root = makeRoot();
  const app = await startFromArgs(['--session', 'cli-smoke', '--port', '0', '--poll-ms', '0'], { root, log: quietLog });
  assert.ok(app.port > 0);
  const info = await (await fetch(`http://127.0.0.1:${app.port}/api/info`)).json();
  assert.equal(info.session, 'cli-smoke');
  assert.equal(info.ok, true);
  const port = app.port;
  await app.close();
  // 同端口能再次 listen，说明 server 与 timer 都清干净了。
  const again = http.createServer((req, res) => res.end('ok'));
  await new Promise((resolve, reject) => {
    again.once('error', reject);
    again.listen(port, '127.0.0.1', resolve);
  });
  await new Promise((resolve) => again.close(resolve));
  assert.equal(fs.existsSync(path.join(root, 'work', 'cli-smoke', 'state.json')), true, '构造时即建立持久状态基线');
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 2. 上传

test('上传：落盘、内容 sha256 去重、重名不同内容加后缀、扩展名/魔数/大小验证', async (t) => {
  const h = await startApp(t);
  const a = pngBytes(1);
  const b = pngBytes(2);

  const first = await h.upload('photo.png', a);
  assert.equal(first.status, 201);
  assert.equal(first.body.file, 'photo.png');
  assert.equal(first.body.duplicate, false);
  assert.equal(first.body.sha256.length, 64);
  assert.equal(first.body.version.count, 1);

  // 同内容换名 → 去重，不新增文件，版本不变。
  const dup = await h.upload('renamed.png', a);
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.file, 'photo.png', '内容去重返回既有文件');
  assert.equal(dup.body.version.count, 1);
  assert.equal(dup.body.version.version, 1, '改名不产生新照片版本');
  const files = fs.readdirSync(path.join(h.root, 'work', 's1', 'photos')).sort();
  assert.deepEqual(files, ['photo.png']);

  // 同名不同内容 → 加后缀，保留两张。
  const collide = await h.upload('photo.png', b);
  assert.equal(collide.status, 201);
  assert.equal(collide.body.file, 'photo-1.png');
  assert.equal(collide.body.version.count, 2);
  assert.equal(collide.body.version.version, 2);

  // 扩展名拒绝：非图片扩展名 / 路径穿越入参。
  for (const bad of ['x.exe', '../evil.png', 'a/b.png', '.hidden.png', '']) {
    const r = await h.upload(bad, a);
    assert.equal(r.status, 400, `${bad || '(empty)'} 应拒绝，实际 ${r.status}`);
    assert.equal(r.body.code, 'invalid-name');
  }
  // 魔数不符：扩展名是 png 但字节是文本。
  const fake = await h.upload('fake.jpg', Buffer.from('this is definitely not a jpeg'));
  assert.equal(fake.status, 415);
  assert.equal(fake.body.code, 'unsupported-media-type');
  // 空文件。
  const empty = await h.upload('empty.png', Buffer.alloc(0));
  assert.equal(empty.status, 400);

  // >40MB → 413（用 40MB+1 的 Buffer，不写盘）。
  const big = Buffer.alloc(40 * 1024 * 1024 + 1, 1);
  big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const tooBig = await h.upload('big.png', big);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.code, 'payload-too-large');
  assert.equal(fs.existsSync(path.join(h.root, 'work', 's1', 'photos', 'big.png')), false, '超限文件不应落盘');

  // 回取：内容与上传一致；目录穿越回取 404。
  const got = await h.get('/photos/photo.png');
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), a);
  const traversal = await h.get(`/photos/${encodeURIComponent('../model.brick.json')}`);
  assert.equal(traversal.status, 404);
});

test('照片集合哈希：只由内容 sha256 集合决定，改名/排序不产生新版本', () => {
  const x = 'a'.repeat(64);
  const y = 'b'.repeat(64);
  assert.equal(photoSetHash([{ sha256: x }, { sha256: y }]), photoSetHash([{ sha256: y }, { sha256: x }]));
  assert.equal(photoSetHash([{ sha256: x }, { sha256: x }]), photoSetHash([{ sha256: x }]));
  assert.notEqual(photoSetHash([{ sha256: x }]), photoSetHash([{ sha256: x }, { sha256: y }]));
  assert.equal(photoSetHash([]), photoSetHash([]));
});

test('上传文件名白名单与稳定哈希：空白/键序不影响模型 sha', () => {
  assert.equal(sanitizePhotoName('a.png'), 'a.png');
  // 带任何路径分隔符一律拒绝（不做静默剥离），防止 "..\\x.png" 被剥成 "x.png" 后通过。
  assert.equal(sanitizePhotoName('../../x.jpg'), null);
  assert.equal(sanitizePhotoName('a/b/c.webp'), null);
  assert.equal(sanitizePhotoName('a.gif'), null);
  assert.equal(sanitizePhotoName('a.png\0.txt'), null);
  assert.equal(sanitizePhotoName('a'.repeat(200) + '.png'), null);
  const m1 = { name: 'x', parts: [{ id: 'p1', part: '3001', at: [0, 0, 0], color: 4 }] };
  const m2 = { parts: [{ color: 4, at: [0.0, 0, 0], part: '3001', id: 'p1' }], name: 'x' };
  assert.equal(stableHash(m1), stableHash(m2), '键序/空白不同但内容相同 → 同一 sha');
  assert.notEqual(stableHash(m1), stableHash(STABLE_ALT));
});

const STABLE_ALT = { name: 'x', parts: [{ id: 'p1', part: '3001', at: [0, 0, 0], color: 1 }] };

// ---------------------------------------------------------------- 3. 在线纠正

test('纠正：带模型 sha 与照片 hash、幂等键去重、越界字段与非法输入拒绝', async (t) => {
  const h = await startApp(t);
  await h.upload('a.png', pngBytes(1));
  h.app.store.writeModel(modelA());
  const info = await h.json('/api/info');

  const post = {
    partId: 'p1',
    comment: '这件应该是浅蓝',
    idempotencyKey: 'page-7-corr-1',
    part: '3001',
    color: 1,
    at: [0, 0, 0],
  };
  const first = await h.postJson('/api/corrections', post);
  assert.equal(first.status, 201);
  const c = first.body.correction;
  assert.equal(c.idempotencyKey, 'page-7-corr-1');
  assert.equal(c.modelVersion.sha, info.body.modelVersion.sha);
  assert.equal(c.modelSha, info.body.modelVersion.sha);
  assert.equal(c.photoVersion.hash, info.body.photoHash);
  assert.equal(c.state, 'open');
  assert.equal(c.handled, false, '刚提交的纠正不能算已处理');

  // 同幂等键重复提交 → 不新增行。
  const dup = await h.postJson('/api/corrections', { ...post, comment: '改了文案也算同一次' });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.correction.correctionKey, c.correctionKey);
  const lines = fs.readFileSync(path.join(h.root, 'work', 's1', 'corrections.ndjson'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);

  // 不同幂等键 → 新行；缺 partId/comment → 400；非法幂等键 → 400。
  const second = await h.postJson('/api/corrections', { partId: 'p2', comment: '这里少一根杆', idempotencyKey: 'page-7-corr-2' });
  assert.equal(second.status, 201);
  assert.equal((await h.postJson('/api/corrections', { partId: '', comment: 'x' })).status, 400);
  assert.equal((await h.postJson('/api/corrections', { partId: 'p1', comment: '   ' })).status, 400);
  const badKey = await h.postJson('/api/corrections', { partId: 'p1', comment: 'x', idempotencyKey: 'a b/c' });
  assert.equal(badKey.status, 400);
  assert.equal(badKey.body.code, 'invalid-idempotency-key');
  const badJson = await fetch(h.url('/api/corrections'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
  assert.equal(badJson.status, 400);

  // 显式声明版本不一致 → 409。
  const conflict = await h.postJson('/api/corrections', {
    partId: 'p1', comment: 'x', idempotencyKey: 'page-7-corr-3', expect: { modelSha: 'deadbeefdeadbeef' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'version-conflict');

  const list = await h.json('/api/corrections');
  assert.equal(list.body.corrections.length, 2);
  assert.equal(list.body.summary.open, 2, '两条都是 open');
  assert.equal(list.body.summary.handled, 0, '没有处理结果就不能有 handled');
  // since 过滤按 seq。
  const since = await h.json(`/api/corrections?since=${c.seq}`);
  assert.equal(since.body.corrections.length, 1);
  assert.equal((await h.json('/api/corrections?since=-1')).status, 400);
});

test('纠正处理状态：队列中只能 queued/running，只有执行器写了结果才 applied', async (t) => {
  const store = createSessionStore({ root: makeRoot(), sessionId: 'corr-state', log: quietLog });
  t.after(() => fs.rmSync(store.paths.root, { recursive: true, force: true }));
  const manager = createTaskManager({
    store,
    log: quietLog,
    executors: {
      // 只消费纠正、不写结果：任务 ok 但纠正必须仍是 running→open，不能变 applied。
      consumeNoResult: async (ctx) => ({ consumed: ctx.correctionKeys.length }),
      applyOne: async (ctx) => ({
        corrections: ctx.correctionKeys.map((k) => ({ correctionKey: k, status: 'applied', note: '已按纠正改模' })),
      }),
    },
  });
  const c = store.addCorrection({ partId: 'p1', comment: '颜色错了', idempotencyKey: 'k-corr-1' }).row;

  const q = manager.enqueue({ kind: 'consumeNoResult', correctionKeys: [c.correctionKey] });
  assert.equal(q.task.status, 'queued');
  let view = store.listCorrections({ tasks: manager.listTasks() }).corrections[0];
  assert.equal(view.state, 'queued', '入队后应为 queued，不是 handled');
  assert.equal(view.handled, false);

  const done = await manager.runTask(q.task.id);
  assert.equal(done.status, 'ok', '任务本身成功');
  view = store.listCorrections({ tasks: manager.listTasks() }).corrections[0];
  assert.equal(view.state, 'open', '任务没写处理结果 → 纠正仍是 open');
  assert.equal(view.handled, false, '不能因为任务 ok 就把纠正算已处理');

  // 真正写结果的执行器。
  const q2 = manager.enqueue({ kind: 'applyOne', correctionKeys: [c.correctionKey] });
  const done2 = await manager.runTask(q2.task.id);
  assert.equal(done2.status, 'ok');
  assert.equal(done2.result.correctionsResolved, 1);
  view = store.listCorrections({ tasks: manager.listTasks() }).corrections[0];
  assert.equal(view.state, 'applied');
  assert.equal(view.handled, true);
  assert.equal(view.resolution.modelShaAfter !== undefined, true);
  // 结果行落在独立文件，原纠正行不被改写（append-only）。
  assert.ok(fs.existsSync(store.paths.resolutionFile));
  const raw = fs.readFileSync(store.paths.correctionFile, 'utf8').trim().split('\n');
  assert.equal(raw.length, 1);
  assert.equal(JSON.parse(raw[0]).state, undefined, 'corrections.ndjson 不写处理状态');
});

test('不存在的 correctionKey 入队 → 404；非法处理状态 → 400', async (t) => {
  const store = createSessionStore({ root: makeRoot(), sessionId: 'corr-bad', log: quietLog });
  t.after(() => fs.rmSync(store.paths.root, { recursive: true, force: true }));
  const manager = createTaskManager({ store, log: quietLog, executors: { noop: async () => ({}) } });
  assert.throws(
    () => manager.enqueue({ kind: 'noop', correctionKeys: ['nope|p9'] }),
    (err) => err.code === 'correction-not-found' && err.status === 404,
  );
  const c = store.addCorrection({ partId: 'p1', comment: 'x' }).row;
  assert.throws(
    () => store.recordCorrectionResolution({ correctionKey: c.correctionKey, status: 'done' }),
    (err) => err.code === 'bad-request',
  );
});

test('跨进程写：直接改 model.brick.json / 外部追加纠正行 → 轮询推 update 且纠正版本对齐', async (t) => {
  const h = await startApp(t, { pollIntervalMs: 50 });
  h.app.store.writeModel(modelA());
  const modelPath = path.join(h.root, 'work', 's1', 'model.brick.json');

  const sse = openSse(h.baseUrl);
  t.after(() => sse.stop());
  await sse.next('hello');

  // 模拟另一个进程原子替换模型文件（不经 store.writeModel）。
  const external = `${JSON.stringify(modelB(), null, 2)}\n`;
  const tmp = `${modelPath}.externaltmp`;
  fs.writeFileSync(tmp, external);
  fs.renameSync(tmp, modelPath);
  const update = await sse.next('update');
  assert.equal(update.reason, 'model');
  assert.equal(update.version, 2);
  assert.equal(update.modelVersion.sha, stableHash(modelB()));

  // 模拟执行者在外部追加纠正行：refresh 后版本对齐、列表可见。
  const corrFile = path.join(h.root, 'work', 's1', 'corrections.ndjson');
  fs.appendFileSync(corrFile, `${JSON.stringify({
    at: '2026-01-01T00:00:00.000Z', session: 's1', partId: 'p9', comment: '外部写入',
    modelVersion: { n: 2, sha: stableHash(modelB()) }, correctionKey: '2026-01-01T00:00:00.000Z|p9',
  })}\n`);
  h.app.refresh();
  const list = await h.json('/api/corrections');
  assert.equal(list.body.corrections.length, 1);
  assert.equal(list.body.corrections[0].partId, 'p9');
  assert.equal(list.body.corrections[0].state, 'open', '没有处理结果就是 open');
  assert.equal(list.body.summary.invalidLines, 0);

  // 外部写处理结果 → 合并视图变 applied，原行不变。
  fs.appendFileSync(path.join(h.root, 'work', 's1', 'corrections.resolution.ndjson'), `${JSON.stringify({
    at: '2026-01-01T00:10:00.000Z', correctionKey: '2026-01-01T00:00:00.000Z|p9', status: 'applied',
    by: 'harness', modelShaBefore: stableHash(modelB()), modelShaAfter: stableHash(modelB()),
  })}\n`);
  const applied = await h.json('/api/corrections');
  assert.equal(applied.body.corrections[0].state, 'applied');
  assert.equal(applied.body.corrections[0].handled, true);
  assert.equal(applied.body.summary.handled, 1);
});

// ---------------------------------------------------------------- 4. 版本与重启

test('模型稳定版本：键序/空白不变不涨版本；内容变化 sha 变且 n+1；重启不归 1；status 旧 sha 可判 stale', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createSessionStore({ root, sessionId: 'ver', log: quietLog });
  store.writeModel(modelA());
  const v1 = store.getVersions();
  assert.equal(v1.model.n, 1);
  assert.equal(v1.model.sha.length, 64);

  // 同内容不同排版：直接覆盖文件（模拟 harness 手写格式不一致），版本不涨。
  const reordered = JSON.stringify({ parts: modelA().parts, name: 'A' }, null, 4);
  fs.writeFileSync(store.paths.modelFile, reordered);
  const v1b = store.getVersions();
  assert.equal(v1b.model.sha, v1.model.sha, '键序不同但内容相同 → 同一 sha');
  assert.equal(v1b.model.n, 1, '稳定内容不产生新版本');

  // 真改内容 → n+1 且 sha 变。
  store.writeModel(modelB());
  const v2 = store.getVersions();
  assert.notEqual(v2.model.sha, v1.model.sha);
  assert.equal(v2.model.n, 2);

  // 重启：新 store 从 state.json 续读，n 不归 1。
  const reborn = createSessionStore({ root, sessionId: 'ver', log: quietLog });
  assert.equal(reborn.getVersions().model.n, 2);
  assert.equal(reborn.getVersions().model.sha, v2.model.sha);

  // status.json 指旧 sha → statusModelStale true；指当前 sha → false。
  fs.writeFileSync(store.paths.statusFile, JSON.stringify({ stage: 'm1', model: { sha256: v1.model.sha } }));
  let snap = reborn.snapshot();
  assert.equal(snap.statusModelStale, true);
  assert.equal(snap.stage, 'm1');
  fs.writeFileSync(store.paths.statusFile, JSON.stringify({ stage: 'm2', model: { sha256: v2.model.sha } }));
  snap = reborn.snapshot();
  assert.equal(snap.statusModelStale, false);

  // 模型删除 → 当前 sha 归 null（旧产物因此 stale，而不是继续冒充当前）。
  fs.rmSync(store.paths.modelFile);
  assert.equal(reborn.getVersions().model.sha, null);
  assert.equal(reborn.snapshot().hasModel, false);
  // 版本号高水位：删掉再写回不会回到 1。
  assert.equal(reborn.getVersions().model.n, 2, '删除模型不回退版本号');
  reborn.writeModel(modelA());
  assert.equal(reborn.getVersions().model.n, 3, '删除后重写继续递增，不从 1 重来');
});

test('/api/info 与 SSE hello/update 同形（photos 是数组对象，版本是数字 + modelVersion 对象）', async (t) => {
  const h = await startApp(t, { pollIntervalMs: 60 });
  h.app.store.writeModel(modelA());
  await h.upload('a.png', pngBytes(1));

  const sse = openSse(h.baseUrl);
  t.after(() => sse.stop());
  const hello = await sse.next('hello');
  const info = (await h.json('/api/info')).body;
  assert.deepEqual(Object.keys(hello).sort(), Object.keys(info).sort(), 'SSE hello 与 /api/info 键集一致');
  assert.equal(info.version, 1);
  assert.equal(typeof info.version, 'number', 'version 保持整数以兼容既有页面');
  assert.equal(info.modelVersion.n, 1);
  assert.equal(info.modelVersion.sha.length, 64);
  assert.equal(info.photos.length, 1);
  assert.equal(info.photos[0].file, 'a.png');
  assert.ok(info.photos[0].sha256.length === 64, '/api/info 的 photos 数组必须带 sha256');
  assert.equal(info.photoCount, 1);
  assert.equal(hello.photos.length, 1);
  assert.equal(hello.photoVersion, 1);

  // 进程内改模型 → store 主动通知，reason=model，形态与 info 一致。
  const updatePromise = sse.next('update');
  h.app.store.writeModel(modelB());
  const update = await updatePromise;
  assert.equal(update.reason, 'model');
  assert.equal(update.version, 2);
  assert.equal(update.modelVersion.sha, h.app.store.getVersions().model.sha);
  assert.deepEqual(Object.keys(update).sort(), Object.keys((await h.json('/api/info')).body).sort());

  // 上传 → reason=photos，同样同形。
  const photoUpdate = sse.next('update');
  await h.upload('b.png', pngBytes(9));
  const photoEvent = await photoUpdate;
  assert.equal(photoEvent.reason, 'photos');
  assert.equal(photoEvent.photos.length, 2);
  assert.deepEqual(Object.keys(photoEvent).sort(), Object.keys(info).sort());
});

test('重启恢复：queued 保持 queued；running 且进程已不在 → interrupted；不伪造完成', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createSessionStore({ root, sessionId: 'recover', log: quietLog });
  store.writeModel(modelA());
  // 第一个进程实例：入队两条任务，并把其中一条手工标成「正在跑」的遗留状态。
  const first = createTaskManager({
    store, log: quietLog, instanceId: 'inst-old',
    executors: { slow: async () => ({ ok: true }) },
  });
  const t1 = first.enqueue({ kind: 'slow', idempotencyKey: 'r1' }).task;
  const t2 = first.enqueue({ kind: 'slow', idempotencyKey: 'r2' }).task;
  const tasksPath = path.join(store.paths.sessionDir, 'tasks.json');
  const db = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
  const row = db.tasks.find((x) => x.id === t1.id);
  row.status = 'running';
  row.startedAt = new Date().toISOString();
  row.instanceId = 'inst-old';
  // pid 用一个几乎不可能存在的值，模拟崩溃后进程不在。
  row.pid = 999999;
  writeFileAtomic(tasksPath, `${JSON.stringify(db, null, 2)}\n`);

  // 新进程实例（模拟重启）。
  const second = createTaskManager({ store, log: quietLog, instanceId: 'inst-new', executors: { slow: async () => ({ ok: true }) } });
  assert.deepEqual(second.startup.interrupted, [t1.id], '遗留 running 标 interrupted');
  assert.ok(second.startup.queued.includes(t2.id), 'queued 仍在 queued');
  const recovered = second.getTask(t1.id);
  assert.equal(recovered.status, 'interrupted');
  assert.notEqual(recovered.status, 'ok');
  assert.equal(recovered.error.code, 'interrupted');
  assert.equal(second.getTask(t2.id).status, 'queued');

  // 重启后重新入队同一幂等键 → 返回既有任务，不新建。
  const again = second.enqueue({ kind: 'slow', idempotencyKey: 'r2' });
  assert.equal(again.duplicate, true);
  assert.equal(again.task.id, t2.id);

  // 中断任务不可直接 run（不是 queued）：runTask 在 async 函数里会返回 rejected promise。
  await assert.rejects(
    async () => second.runTask(t1.id),
    (err) => err.code === 'task-not-queued',
  );
  // queued 任务在重启后仍可执行，且只有执行器返回才 ok。
  const ran = await second.runTask(t2.id);
  assert.equal(ran.status, 'ok');

  // 再重启一次：ok 保持 ok，不会因为重启变成别的状态。
  const third = createTaskManager({ store, log: quietLog, instanceId: 'inst-third', executors: { slow: async () => ({}) } });
  assert.equal(third.getTask(t2.id).status, 'ok');
  assert.equal(third.getTask(t1.id).status, 'interrupted');
});

// ---------------------------------------------------------------- 5. 任务

test('运行中被取消：执行器返回不得覆盖 cancelled 为 ok，也不登记产物/纠正结果', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createSessionStore({ root, sessionId: 'cancel-run', log: quietLog });
  store.writeModel(modelA());
  const manager = createTaskManager({
    store,
    log: quietLog,
    executors: {
      slow: async () => {
        await gate;
        return { artifacts: [], corrections: [] };
      },
    },
  });
  const task = manager.enqueue({ kind: 'slow', idempotencyKey: 'cancel-inflight' }).task;
  const running = manager.runTask(task.id);
  // 等任务真正进入 running，再取消。
  for (let i = 0; i < 100 && manager.getTask(task.id).status !== 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(manager.getTask(task.id).status, 'running');
  const cancelled = manager.cancelTask(task.id, { reason: '测试取消' });
  assert.equal(cancelled.status, 'cancelled');
  release();
  const after = await running;
  assert.equal(after.status, 'cancelled', '取消后执行器返回不能改成 ok');
  assert.equal(after.done, false);
  assert.equal(manager.getTask(task.id).status, 'cancelled');
});

test('runNext：按队列顺序消费、跳过 stale、空队列返回 null，不残留 inFlight', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createSessionStore({ root, sessionId: 'queue', log: quietLog });
  store.writeModel(modelA());
  const ran = [];
  const manager = createTaskManager({
    store,
    log: quietLog,
    executors: { step: async (ctx) => { ran.push(ctx.task.id); return { ok: true }; } },
  });
  assert.equal(await manager.runNext(), null, '空队列返回 null');
  manager.enqueue({ kind: 'step', idempotencyKey: 'q1' });
  manager.enqueue({ kind: 'step', idempotencyKey: 'q2' });
  const first = await manager.runNext();
  assert.equal(first.status, 'ok');
  assert.deepEqual(ran, [first.id], '只消费一条');
  const second = await manager.runNext();
  assert.equal(second.status, 'ok');
  assert.equal(ran.length, 2);
  assert.equal(await manager.runNext(), null);
  // 连续 runNext 后仍可再入队执行（inFlight 已释放）。
  const third = manager.enqueue({ kind: 'step', idempotencyKey: 'q3' }).task;
  const done = await manager.runNext();
  assert.equal(done.id, third.id);
  assert.equal(done.status, 'ok');

  // 队列里版本已变的任务 → stale，并继续消费后面仍新鲜的任务（runNext 返回被执行的那条）。
  const t4 = manager.enqueue({ kind: 'step', idempotencyKey: 'q4' }).task;
  store.writeModel(modelB());
  const t5 = manager.enqueue({ kind: 'step', idempotencyKey: 'q5' }).task;
  const executed = await manager.runNext();
  assert.equal(executed.id, t5.id, 'q4 被跳过，q5 被执行');
  assert.equal(executed.status, 'ok');
  const skipped = manager.getTask(t4.id);
  assert.equal(skipped.status, 'stale');
  assert.equal(skipped.error.code, 'stale-input');
  assert.equal(skipped.startedAt, null, 'stale 的任务从未开始执行');
});

test('任务：入队不执行；未注册 kind 拒绝；幂等键；版本冲突 409；执行器异常 → failed 且无纠正副作用', async (t) => {
  const h = await startApp(t, {
    executors: {
      ok: async (ctx) => ({ summary: `ran ${ctx.task.id}` }),
      boom: async () => { throw new Error('执行器炸了'); },
      withCorrection: async () => ({ corrections: [{ correctionKey: 'x|y', status: 'applied' }] }),
    },
  });
  h.app.store.writeModel(modelA());

  // 未知 kind：服务端绝不执行任意命令。
  const unknown = await h.postJson('/api/tasks', { kind: 'shell', params: { cmd: 'rm -rf /' } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, 'unknown-kind');
  assert.match(unknown.body.error, /不会执行任意命令/);

  const enq = await h.postJson('/api/tasks', { kind: 'ok', idempotencyKey: 'job-1' });
  assert.equal(enq.status, 201);
  const task = enq.body.task;
  assert.equal(task.status, 'queued', '入队只到 queued');
  assert.equal(task.startedAt, null);
  let list = await h.json('/api/tasks');
  assert.equal(list.body.summary.queued, 1);
  assert.equal(list.body.summary.ok, 0);
  assert.deepEqual(list.body.executors.sort(), ['boom', 'ok', 'withCorrection']);

  // 幂等：同 key 返回既有任务。
  const dup = await h.postJson('/api/tasks', { kind: 'ok', idempotencyKey: 'job-1' });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.task.id, task.id);
  assert.equal((await h.json('/api/tasks')).body.tasks.length, 1);

  // 版本冲突：声明旧 sha。
  const stale = await h.postJson('/api/tasks', { kind: 'ok', idempotencyKey: 'job-2', expect: { modelSha: 'deadbeef' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'version-conflict');
  assert.equal(stale.body.details.expected.modelSha, 'deadbeef');
  assert.equal(typeof stale.body.details.current.modelSha, 'string');
  // expect 里的未知字段直接 400，避免调用方误以为声明了版本。
  const bogusExpect = await h.postJson('/api/tasks', { kind: 'ok', idempotencyKey: 'job-bogus', expect: { model: 'x' } });
  assert.equal(bogusExpect.status, 400);
  assert.equal(bogusExpect.body.code, 'bad-request');

  // 执行成功。
  const run = await h.postJson(`/api/tasks/${task.id}/run`, {});
  assert.equal(run.status, 200);
  assert.equal(run.body.task.status, 'ok');
  assert.equal(run.body.task.done, true);
  assert.equal(run.body.task.inputVersion.modelSha, h.app.store.getVersions().model.sha);
  // 重复 run 已终态任务 → 409，不重跑。
  const rerun = await h.postJson(`/api/tasks/${task.id}/run`, {});
  assert.equal(rerun.status, 409);

  // 执行器抛错 → failed，error 原文，不写失败任务的纠正结果。
  const boomTask = (await h.postJson('/api/tasks', { kind: 'boom' })).body.task;
  const boom = await h.postJson(`/api/tasks/${boomTask.id}/run`, {});
  assert.equal(boom.body.task.status, 'failed');
  assert.match(boom.body.task.error.message, /执行器炸了/);
  assert.equal(boom.body.task.done, false);
  assert.equal(boom.body.task.result, null);

  // 执行器返回不存在的 correctionKey → 不崩、不写结果。
  const cTask = (await h.postJson('/api/tasks', { kind: 'withCorrection' })).body.task;
  const cRun = await h.postJson(`/api/tasks/${cTask.id}/run`, {});
  assert.equal(cRun.body.task.status, 'ok');
  assert.equal(h.app.store.listResolutions().length, 0, '不存在的纠正键不写任何结果');

  // 入队时的输入版本变了 → 执行前标 stale，不调用执行器。
  const staleTask = (await h.postJson('/api/tasks', { kind: 'ok', idempotencyKey: 'job-stale' })).body.task;
  h.app.store.writeModel(modelB());
  const staleRun = await h.postJson(`/api/tasks/${staleTask.id}/run`, {});
  assert.equal(staleRun.body.task.status, 'stale');
  assert.equal(staleRun.body.task.error.code, 'stale-input');
  assert.notEqual(staleRun.body.task.status, 'ok');
});

test('任务取消与 run 开关：allowTaskRun=false → 403；queued 可取消', async (t) => {
  const h = await startApp(t, { allowTaskRun: false, executors: { ok: async () => ({}) } });
  const enq = await h.postJson('/api/tasks', { kind: 'ok', idempotencyKey: 'c1' });
  assert.equal(enq.status, 201);
  const run = await h.postJson(`/api/tasks/${enq.body.task.id}/run`, {});
  assert.equal(run.status, 403);
  assert.equal(run.body.code, 'task-run-disabled');
  const cancel = await h.postJson(`/api/tasks/${enq.body.task.id}/cancel`, {});
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.task.status, 'cancelled');
  assert.equal(cancel.body.task.done, false);
});

// ---------------------------------------------------------------- 6. 产物

test('产物：绑定创建时版本；模型更新后拒绝下载旧产物（可 allowStale=1 显式放行）', async (t) => {
  const root = makeRoot();
  const store = createSessionStore({ root, sessionId: 'art', log: quietLog });
  store.writeModel(modelA());
  const v1 = store.getVersions();
  fs.mkdirSync(path.join(store.paths.sessionDir, 'exports'), { recursive: true });
  const viewerPath = path.join(store.paths.sessionDir, 'exports', 'viewer.html');
  fs.writeFileSync(viewerPath, '<html>v1</html>');
  const art = store.registerArtifact({ kind: 'viewer', file: 'exports/viewer.html' });
  assert.equal(art.stale, false);
  assert.equal(art.modelVersion.sha, v1.model.sha);
  assert.equal(art.sha256.length, 64);

  // 版本升级后同一产物变 stale。
  store.writeModel(modelB());
  const listed = store.listArtifacts();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].stale, true, '旧产物必须标 stale，不能当新结果');

  const app = createSessionServer({ root, sessionId: 'art', pollIntervalMs: 0, log: quietLog });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const blocked = await fetch(`${baseUrl}/api/artifacts/${art.id}/file`);
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, 'artifact-stale');
  const allowed = await fetch(`${baseUrl}/api/artifacts/${art.id}/file?allowStale=1`);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('x-artifact-stale'), '1');
  assert.equal(await allowed.text(), '<html>v1</html>');
  assert.equal((await fetch(`${baseUrl}/api/artifacts/art-nope/file`)).status, 404);
  // 产物路径越界登记必须拒绝。
  assert.throws(() => store.registerArtifact({ kind: 'viewer', file: '../escape.html' }), (err) => err.code === 'invalid-path');

  // 模型文件被删除 → 旧产物必须变 stale 并拒绝下载（审查 B7：旧实现仍返回 200 + stale:0）。
  fs.rmSync(store.paths.modelFile);
  const listedAfterDelete = store.listArtifacts();
  assert.equal(listedAfterDelete[0].stale, true, '删除模型后产物必须 stale');
  assert.equal(listedAfterDelete[0].current.modelSha, null);
  assert.equal(listedAfterDelete[0].current.modelPresent, false);
  const blockedAfterDelete = await fetch(`${baseUrl}/api/artifacts/${art.id}/file`);
  assert.equal(blockedAfterDelete.status, 409);
  assert.equal((await blockedAfterDelete.json()).code, 'artifact-stale');
  const stillAllowed = await fetch(`${baseUrl}/api/artifacts/${art.id}/file?allowStale=1`);
  assert.equal(stillAllowed.status, 200, 'allowStale=1 仍可显式取旧产物');
  assert.equal(stillAllowed.headers.get('x-artifact-stale'), '1');
});

// ---------------------------------------------------------------- 7. 安全与原子写

test('只接受回环 Host/Origin；非 JSON 写请求 Content-Type 拒绝；未知路径 404', async (t) => {
  const h = await startApp(t);
  // 非回环 Host（直接用原始 http 发，绕开 fetch 对 Host 的控制）。
  const rawStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: h.port,
      path: '/api/info',
      method: 'GET',
      headers: { host: 'evil.example.com' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(rawStatus, 403);
  const badOrigin = await fetch(h.url('/api/info'), { headers: { origin: 'https://evil.example.com' } });
  assert.equal(badOrigin.status, 403);
  // Origin: null 只允许只读；写请求拒绝。
  const nullOriginGet = await fetch(h.url('/api/info'), { headers: { origin: 'null' } });
  assert.equal(nullOriginGet.status, 200);
  const nullOriginPost = await fetch(h.url('/api/corrections'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'null' },
    body: JSON.stringify({ partId: 'p1', comment: 'x' }),
  });
  assert.equal(nullOriginPost.status, 403);
  const textPlain = await fetch(h.url('/api/corrections'), {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ partId: 'p1', comment: 'x' }),
  });
  assert.equal(textPlain.status, 415);
  const unknown = await h.json('/api/definitely-not-a-route');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'not-found');
  const badMethod = await fetch(h.url('/api/model'), { method: 'DELETE' });
  assert.equal(badMethod.status, 405);
});

test('原子写：writeFileAtomic 覆盖后无残留临时文件；损坏的 state.json 被备份重建而不是静默清空', (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'work', 'sx', 'state.json');
  writeFileAtomic(file, '{"a":1}');
  writeFileAtomic(file, '{"a":2}');
  const dir = fs.readdirSync(path.dirname(file));
  assert.deepEqual(dir, ['state.json'], `不应残留临时文件，实际：${dir}`);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}');

  const store = createSessionStore({ root, sessionId: 'corrupt', log: quietLog });
  store.writeModel(modelA());
  fs.writeFileSync(store.paths.stateFile, 'not json at all');
  const reborn = createSessionStore({ root, sessionId: 'corrupt', log: quietLog });
  const backups = fs.readdirSync(path.dirname(store.paths.stateFile)).filter((f) => f.includes('.corrupt-'));
  assert.equal(backups.length, 1, '损坏状态先备份');
  // 重建后至少从磁盘模型重新推出 n=1，而不是把已有模型当成不存在。
  assert.equal(reborn.getVersions().model.n, 1);
  assert.equal(reborn.snapshot().hasModel, true);
});

test('会话 id / root 校验与路径边界', () => {
  assert.throws(() => createSessionStore({ root: 'relative/path', sessionId: 'ok' }), (err) => err.code === 'invalid-root');
  assert.throws(() => createSessionStore({ root: os.tmpdir(), sessionId: '../etc' }), (err) => err.code === 'invalid-session');
  assert.equal(SESSION_ID_RE.test('a.b_c-d'), true);
  assert.equal(SESSION_ID_RE.test('-abc'), false);
});

// ---------------------------------------------------------------- 8. 审查 B5–B12 回归

test('B5：跨进程任务可见 —— 另一进程入队/推进后本实例 GET /api/tasks 能看到', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 两个独立 store（模拟两个进程各自的进程内状态），第二个在文件里入队。
  const storeA = createSessionStore({ root, sessionId: 'xproc', log: quietLog });
  storeA.writeModel(modelA());
  const managerA = createTaskManager({ store: storeA, log: quietLog, executors: { step: async () => ({ ok: true }) } });
  assert.equal(managerA.listTasks().length, 0);

  const storeB = createSessionStore({ root, sessionId: 'xproc', log: quietLog });
  const managerB = createTaskManager({ store: storeB, log: quietLog, executors: { step: async () => ({ ok: true }) } });
  const fromB = managerB.enqueue({ kind: 'step', idempotencyKey: 'from-b' }).task;

  const seenByA = managerA.listTasks();
  assert.equal(seenByA.length, 1, 'A 必须看到 B 入队的任务');
  assert.equal(seenByA[0].id, fromB.id);
  assert.equal(seenByA[0].status, 'queued');

  // B 执行完，A 也要看到终态（不是永远 queued）。
  await managerB.runTask(fromB.id);
  assert.equal(managerA.getTask(fromB.id).status, 'ok');

  // A 再入队不能覆盖 B 的任务，也不能撞同一个 task id。
  const fromA = managerA.enqueue({ kind: 'step', idempotencyKey: 'from-a' }).task;
  assert.notEqual(fromA.id, fromB.id);
  const disk = JSON.parse(fs.readFileSync(path.join(root, 'work', 'xproc', 'tasks.json'), 'utf8'));
  assert.deepEqual(disk.tasks.map((x) => x.id).sort(), [fromA.id, fromB.id].sort(), '磁盘保留两条任务，不互相覆盖');
  assert.equal(fs.existsSync(path.join(root, 'work', 'xproc', 'tasks', `${fromB.id}.json`)), true, '每条任务有独立快照文件');
});

test('B5：同一任务被两个实例并发 runTask，执行器只跑一次（claim 在文件锁内单向推进）', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = async () => { calls += 1; await gate; return { ok: true }; };
  const storeA = createSessionStore({ root, sessionId: 'race', log: quietLog });
  storeA.writeModel(modelA());
  const a = createTaskManager({ store: storeA, log: quietLog, executors: { slow } });
  const storeB = createSessionStore({ root, sessionId: 'race', log: quietLog });
  const b = createTaskManager({ store: storeB, log: quietLog, executors: { slow } });
  const task = a.enqueue({ kind: 'slow', idempotencyKey: 'race-1' }).task;

  const firstRun = a.runTask(task.id);
  for (let i = 0; i < 100 && a.getTask(task.id).status !== 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(a.getTask(task.id).status, 'running');
  // B 抢同一个任务：必须被拒（task-foreign 或 task-state-conflict），绝不能第二次调用执行器。
  await assert.rejects(
    async () => b.runTask(task.id),
    (err) => ['task-foreign', 'task-state-conflict'].includes(err.code),
  );
  assert.equal(calls, 1, '执行器只被调用一次');
  release();
  const done = await firstRun;
  assert.equal(done.status, 'ok');
  assert.equal(calls, 1);
});

test('B6：同 pid 的另一实例在跑 → 不标 interrupted，走 foreignRunning，且拒绝 run/cancel', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const store = createSessionStore({ root, sessionId: 'samepid', log: quietLog });
  store.writeModel(modelA());
  const a = createTaskManager({
    store, log: quietLog, instanceId: 'inst-a',
    executors: { slow: async () => { await gate; return { ok: true }; } },
  });
  const task = a.enqueue({ kind: 'slow', idempotencyKey: 'sp-1' }).task;
  const running = a.runTask(task.id);
  for (let i = 0; i < 100 && a.getTask(task.id).status !== 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(a.getTask(task.id).status, 'running');

  // 同进程、同 pid、不同 instanceId 的第二实例：不得把正在跑的任务误判为中断。
  const b = createTaskManager({ store, log: quietLog, instanceId: 'inst-b', executors: { slow: async () => ({}) } });
  assert.deepEqual(b.startup.interrupted, [], '同 pid 存活时不能标 interrupted');
  assert.equal(b.startup.foreignRunning.length, 1);
  assert.equal(b.startup.foreignRunning[0].id, task.id);
  assert.equal(b.getTask(task.id).status, 'running', '磁盘状态未被改成 interrupted');
  await assert.rejects(async () => b.runTask(task.id), (err) => err.code === 'task-foreign');
  assert.throws(() => b.cancelTask(task.id), (err) => err.code === 'task-foreign');
  release();
  const done = await running;
  assert.equal(done.status, 'ok');
  assert.equal(a.getTask(task.id).status, 'ok');
});

test('B6：pid 已不存在的遗留 running 仍标 interrupted（恢复语义未被放宽）', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createSessionStore({ root, sessionId: 'deadpid', log: quietLog });
  store.writeModel(modelA());
  const a = createTaskManager({ store, log: quietLog, instanceId: 'old', executors: { step: async () => ({}) } });
  const task = a.enqueue({ kind: 'step', idempotencyKey: 'dead-1' }).task;
  const file = path.join(root, 'work', 'deadpid', 'tasks.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const row = db.tasks.find((x) => x.id === task.id);
  row.status = 'running';
  row.instanceId = 'old';
  row.pid = 999999;
  fs.writeFileSync(file, `${JSON.stringify(db, null, 2)}\n`);

  const b = createTaskManager({ store, log: quietLog, instanceId: 'new', executors: { step: async () => ({}) } });
  assert.deepEqual(b.startup.interrupted, [task.id]);
  assert.equal(b.getTask(task.id).status, 'interrupted');
});

test('B8：纠正 seq 单调 —— 外部追加 seq 50..52 后本进程下一行不倒退，since 按 seq 升序', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createSessionStore({ root, sessionId: 'seq', log: quietLog });
  store.writeModel(modelA());
  const c1 = store.addCorrection({ partId: 'p1', comment: 'a', idempotencyKey: 'k1' }).row;
  const c2 = store.addCorrection({ partId: 'p2', comment: 'b', idempotencyKey: 'k2' }).row;
  assert.equal(c1.seq, 1);
  assert.equal(c2.seq, 2);

  // 外部（Harness）直接追加 seq 50..52。
  const corrFile = path.join(root, 'work', 'seq', 'corrections.ndjson');
  for (let i = 0; i < 3; i += 1) {
    fs.appendFileSync(corrFile, `${JSON.stringify({
      at: `2026-02-0${i + 1}T00:00:00.000Z`, seq: 50 + i, session: 'seq', partId: `ext${i}`, comment: '外部',
      correctionKey: `2026-02-0${i + 1}T00:00:00.000Z|ext${i}`,
    })}\n`);
  }
  const c3 = store.addCorrection({ partId: 'p3', comment: 'c', idempotencyKey: 'k3' }).row;
  assert.equal(c3.seq, 53, '不应退回成 6');

  const all = store.listCorrections().corrections;
  assert.deepEqual(all.map((c) => c.seq), [1, 2, 50, 51, 52, 53], '列表按 seq 升序，不出现 [1,2,50,51,52,6]');
  const since = store.listCorrections({ since: 3 }).corrections;
  assert.deepEqual(since.map((c) => c.seq), [50, 51, 52, 53], '?since=3 的增量语义成立');
});

test('B8：两个 store 同时写同一会话，seq 不重复（文件锁内重算 max+1）', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = createSessionStore({ root, sessionId: 'twowriters', log: quietLog });
  const b = createSessionStore({ root, sessionId: 'twowriters', log: quietLog });
  a.writeModel(modelA());
  const ra = a.addCorrection({ partId: 'pa', comment: 'A', idempotencyKey: 'ka' }).row;
  const rb = b.addCorrection({ partId: 'pb', comment: 'B', idempotencyKey: 'kb' }).row;
  assert.notEqual(ra.seq, rb.seq, '两个写者不能拿到同一个 seq');
  const disk = fs.readFileSync(path.join(root, 'work', 'twowriters', 'corrections.ndjson'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(disk.map((r) => r.seq).sort((x, y) => x - y), [1, 2]);
});

test('B9：/api/info 的纠正摘要与 /api/corrections 一致（入队后是 queued，不是 open）', async (t) => {
  const h = await startApp(t, {
    executors: { step: async (ctx) => ({ consumed: ctx.correctionKeys.length }) },
  });
  h.app.store.writeModel(modelA());
  const corr = (await h.postJson('/api/corrections', { partId: 'p1', comment: 'x', idempotencyKey: 'b9' })).body.correction;
  const infoBefore = (await h.json('/api/info')).body;
  assert.equal(infoBefore.corrections.open, 1);
  assert.equal(infoBefore.corrections.queued, 0);

  const task = (await h.postJson('/api/tasks', { kind: 'step', correctionKeys: [corr.correctionKey] })).body.task;
  assert.equal(task.status, 'queued');
  const infoAfter = (await h.json('/api/info')).body;
  const listAfter = (await h.json('/api/corrections')).body;
  assert.equal(infoAfter.corrections.queued, 1, 'info 必须反映任务已入队');
  assert.equal(infoAfter.corrections.open, 0);
  assert.deepEqual(infoAfter.corrections, listAfter.summary, 'info 与 /api/corrections 的 summary 完全一致');
});

test('B10：Windows 保留名/冒号/结尾点/首尾空白一律 400，且不产生 500 或目录残留', async (t) => {
  const h = await startApp(t);
  const photosDir = path.join(h.root, 'work', 's1', 'photos');
  const bad = [
    'CON.png', 'con.png', 'AUX.png', 'nul.png', 'PRN.webp', 'COM1.png', 'lpt9.png',
    'a.png:hidden.jpg', 'a:b.png', 'trail.png.', ' lead.png', 'trail.png ',
  ];
  for (const name of bad) {
    const r = await h.upload(name, pngBytes(7));
    assert.equal(r.status, 400, `${name} 应 400，实际 ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'invalid-name');
  }
  const leftovers = fs.readdirSync(photosDir).filter((f) => f && f !== 'photos');
  assert.deepEqual(leftovers, [], `photos/ 不应残留任何条目，实际：${leftovers}`);
  // 合法名仍可用（不是一刀切拒绝）。
  const ok = await h.upload('normal.png', pngBytes(8));
  assert.equal(ok.status, 201);
  assert.equal(ok.body.file, 'normal.png');
  // 白名单函数本身的边界。
  assert.equal(sanitizePhotoName('a.b.png'), 'a.b.png');
  assert.equal(sanitizePhotoName('CON.png'), null);
  assert.equal(sanitizePhotoName('x.png:y'), null);
  assert.equal(sanitizePhotoName('x.png.'), null);
  assert.equal(sanitizePhotoName(' x.png'), null);
});

test('B11：任务只能给自己声明过的纠正写处理结果，越权条目丢弃并记日志', async (t) => {
  const store = createSessionStore({ root: makeRoot(), sessionId: 'b11', log: quietLog });
  t.after(() => fs.rmSync(store.paths.root, { recursive: true, force: true }));
  const c1 = store.addCorrection({ partId: 'p1', comment: '声明过', idempotencyKey: 'c1' }).row;
  const c2 = store.addCorrection({ partId: 'p2', comment: '没声明', idempotencyKey: 'c2' }).row;
  const manager = createTaskManager({
    store,
    log: quietLog,
    executors: {
      // 执行器「越权」返回另一条纠正的结果：必须被丢弃，不能把 c2 标成 handled。
      overreach: async () => ({
        corrections: [
          { correctionKey: c1.correctionKey, status: 'applied' },
          { correctionKey: c2.correctionKey, status: 'wontfix' },
        ],
      }),
    },
  });
  const task = manager.enqueue({ kind: 'overreach', correctionKeys: [c1.correctionKey] }).task;
  const done = await manager.runTask(task.id);
  assert.equal(done.status, 'ok');
  assert.equal(done.result.correctionsResolved, 1, '只写入声明过的那一条');
  const merged = store.listCorrections({ tasks: manager.listTasks() }).corrections;
  const view1 = merged.find((c) => c.correctionKey === c1.correctionKey);
  const view2 = merged.find((c) => c.correctionKey === c2.correctionKey);
  assert.equal(view1.state, 'applied');
  assert.equal(view2.state, 'open', '未声明的纠正不能被越权标成 handled');
  assert.equal(view2.handled, false);
  assert.ok(manager.getTask(task.id).log.some((l) => /越权/.test(l.message)), '越权条目记入任务日志');
});

test('B12：JSON 请求体为 null / 数组 / 原始值时 400 bad-json，不是 500', async (t) => {
  const h = await startApp(t, { executors: { ok: async () => ({}) } });
  for (const body of ['null', '[]', '"x"', '42']) {
    const corr = await fetch(h.url('/api/corrections'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    assert.equal(corr.status, 400, `/api/corrections body=${body} 应 400，实际 ${corr.status}`);
    assert.equal((await corr.json()).code, 'bad-json');
    const task = await fetch(h.url('/api/tasks'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    assert.equal(task.status, 400, `/api/tasks body=${body} 应 400，实际 ${task.status}`);
    assert.equal((await task.json()).code, 'bad-json');
  }
  // 模块入口同样不能被 null 打穿。
  const store = createSessionStore({ root: makeRoot(), sessionId: 'b12', log: quietLog });
  t.after(() => fs.rmSync(store.paths.root, { recursive: true, force: true }));
  assert.throws(() => store.addCorrection(null), (err) => err.code === 'bad-request');
  const manager = createTaskManager({ store, log: quietLog, executors: { ok: async () => ({}) } });
  assert.throws(() => manager.enqueue(null), (err) => err.code === 'bad-request');
});

test('B5：另一进程（独立 store+manager）入队后，HTTP GET /api/tasks 立即能看到并推进', async (t) => {
  const h = await startApp(t, { executors: { step: async () => ({ ok: true }) } });
  h.app.store.writeModel(modelA());
  // 模拟另一个进程：完全独立的 store/manager，写同一个 work/<id>/tasks.json。
  const foreignStore = createSessionStore({ root: h.root, sessionId: 's1', log: quietLog });
  const foreign = createTaskManager({
    store: foreignStore, log: quietLog, instanceId: 'inst-foreign',
    executors: { step: async () => ({ ok: true }) },
  });
  t.after(() => foreign.close());
  const task = foreign.enqueue({ kind: 'step', idempotencyKey: 'http-visible' }).task;

  const list1 = (await h.json('/api/tasks')).body;
  assert.equal(list1.summary.total, 1, 'HTTP 必须看到另一进程入队的任务');
  assert.equal(list1.tasks[0].id, task.id);
  assert.equal(list1.tasks[0].status, 'queued');

  await foreign.runTask(task.id);
  const list2 = (await h.json('/api/tasks')).body;
  assert.equal(list2.tasks[0].status, 'ok', '另一进程完成的终态也要可见');

  // 关掉两边的锁后，会话目录不残留锁文件。
  await h.app.close();
  foreign.close();
  const sessionDir = path.join(h.root, 'work', 's1');
  const locks = fs.readdirSync(sessionDir).filter((f) => f.endsWith('.lock'));
  assert.deepEqual(locks, [], `关闭后不应残留锁文件，实际：${locks}`);
});

test('B5：会话写锁跨进程独占（第二个进程启动 session-locked，不覆盖第一个）', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createSessionStore({ root, sessionId: 'locked', log: quietLog });
  store.writeModel(modelA());
  const holder = createTaskManager({ store, log: quietLog, executors: { ok: async () => ({}) } });
  const lockFile = holder.lockFile;
  assert.ok(lockFile && fs.existsSync(lockFile), '持锁时锁文件存在');
  assert.ok(JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid === process.pid);

  // 模拟「另一个存活进程」：锁文件里写一个活着的 pid（父进程），再让子进程尝试抢锁。
  const foreignPid = process.ppid && process.ppid > 1 ? process.ppid : 1;
  fs.writeFileSync(lockFile, `${JSON.stringify({ pid: foreignPid, sessionId: 'locked' })}\n`);
  const probe = `
    import { createSessionStore } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/core/session-store.js')).href)};
    import { createTaskManager } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/core/session-tasks.js')).href)};
    const store = createSessionStore({ root: ${JSON.stringify(root)}, sessionId: 'locked', log: { warn() {}, log() {}, error() {} } });
    try {
      createTaskManager({ store, log: { warn() {}, log() {}, error() {} } });
      console.log('ACQUIRED');
    } catch (err) { console.log('REFUSED:' + err.code + ':' + err.status); }
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', timeout: 20000 });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /REFUSED:session-locked:409/, `第二个进程必须被明确拒绝，实际：${out.stdout}`);

  // 释放后同进程可再建（不残留锁）。
  holder.close();
  assert.equal(fs.existsSync(lockFile), false, 'close() 后锁文件被清理');
  const again = createTaskManager({ store, log: quietLog, executors: { ok: async () => ({}) } });
  again.close();
});

test('锁释放边界：工厂构造中途抛错 / createSessionServer 页面路径非法，都不漏会话锁', async (t) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createSessionStore({ root, sessionId: 'lockleak', log: quietLog });
  // 非法执行器：绝不能留下没人释放的 .session.lock。
  assert.throws(
    () => createTaskManager({ store, log: quietLog, executors: { bad: 'not-a-function' } }),
    (err) => err.code === 'invalid-executor',
  );
  const lockPath = path.join(root, 'work', 'lockleak', '.session.lock');
  assert.equal(fs.existsSync(lockPath), false, '执行器校验失败不应留锁');
  // 正常建一次再关：锁不残留。
  const ok = createTaskManager({ store, log: quietLog, executors: { ok: async () => ({}) } });
  assert.equal(fs.existsSync(lockPath), true);
  ok.close();
  assert.equal(fs.existsSync(lockPath), false);

  // createSessionServer 的 viewerFile 非法 → 抛错且释放锁，第二个 server 能正常建。
  assert.throws(
    () => createSessionServer({ root, sessionId: 'lockleak', viewerFile: '../evil.html', pollIntervalMs: 0, log: quietLog }),
    (err) => err.code === 'invalid-viewer-file',
  );
  const app = createSessionServer({ root, sessionId: 'lockleak', pollIntervalMs: 0, log: quietLog });
  await app.close();
  assert.equal(fs.existsSync(lockPath), false, 'server.close() 后锁文件被清理');
});
