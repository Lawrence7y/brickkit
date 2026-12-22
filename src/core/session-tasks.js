// 照片会话的任务层（W2）：任务实体、幂等入队、输入版本绑定、执行器注入与重启恢复。
//
// 设计边界（docs/photo-session-api.md §4 有完整字段说明）：
//   · 本模块**不执行任何 shell 命令、不 import CLI、不默认调用任何上传/重建脚本**。
//     真正的执行逻辑由调用方通过 `executors` 注入：`{ [kind]: async (ctx) => result }`。
//     没有注册执行器的 kind 在入队时就被拒绝，避免留下永远跑不了的任务。
//   · 入队 ≠ 完成。任务只写 status:"queued"；只有 `runTask()`/`runNext()` 把队列取出并
//     真正调用执行器后才进入 running，执行器返回才 ok，抛错才 failed。
//   · 输入版本冲突：任务在入队时记下当时的模型 sha 与照片 hash；`runNext()` 发现当前版本
//     已变则标 `stale`（不执行），runner 明确看到冲突而不是悄悄跑旧输入。
//   · 重启恢复：running 任务若所属实例已不是当前实例且**进程已不存活**，恢复时标
//     `interrupted`。`interrupted`/`stale`/`failed` 都**不是**成功，也不会写纠正处理结果。
//   · 单写者：构造时对 `work/<id>/.session.lock` 抢占式加锁（`wx`），第二个**进程**启动即
//     `409 session-locked`；同一进程内允许多个实例（测试/复用），靠 `syncFromDisk()` 按 id
//     单向合并，绝不整份覆盖别的实例刚写入的任务。
//   · 状态文件原子替换（同目录临时文件 + fsync + rename）；进程内串行化。
import fs from 'node:fs';
import path from 'node:path';

import {
  SessionError,
  SESSION_ID_RE,
  assertExpectVersions,
  withFileLock,
  writeFileAtomic,
} from './session-store.js';

export const TASKS_SCHEMA = 'photo-session-tasks/1';
export const TASK_STATUSES = new Set(['queued', 'running', 'ok', 'failed', 'cancelled', 'interrupted', 'stale']);
export const ACTIVE_TASK_STATUSES = new Set(['queued', 'running']);
export const TERMINAL_TASK_STATUSES = new Set(['ok', 'failed', 'cancelled', 'interrupted', 'stale']);
export const MAX_TASK_LOG_LINES = 200;
export const MAX_TASKS = 500;
// 状态只能单向前进：queued(0) → running(1) → 终态(2)。合并磁盘时用它判断谁更新。
const STATUS_RANK = { queued: 0, running: 1, ok: 2, failed: 2, cancelled: 2, interrupted: 2, stale: 2 };

// 只读零件复核的存盘合同。这里只放字面量，避免任务层反向 import 执行器形成依赖环。
const PART_REVIEW_TASK_KIND = 'photo-part-review';
const PART_REVIEW_RESULT_FORMAT = 'brickkit-session-part-review/1';

const TASK_ID_RE = /^task-[a-z0-9][a-z0-9._-]{0,95}$/i;
const KIND_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const IDEM_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const relPosix = (root, file) => path.relative(root, file).split(path.sep).join('/');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function normalizeVersionOf(v) {
  if (!v || typeof v !== 'object') return { modelSha: null, modelN: null, photoHash: null, photoVersion: null };
  return {
    modelSha: typeof v.modelSha === 'string' ? v.modelSha : null,
    modelN: Number.isInteger(v.modelN) ? v.modelN : null,
    photoHash: typeof v.photoHash === 'string' ? v.photoHash : null,
    photoVersion: Number.isInteger(v.photoVersion) ? v.photoVersion : null,
  };
}

/**
 * 进程级会话锁登记表：同一进程允许多个 manager（测试/复用），跨进程只允许一个写者。
 * 键 = lock 文件绝对路径；值 = { pid, count }。
 */
const processLocks = new Map();

/**
 * 抢会话写锁（`work/<id>/.session.lock`，`wx` 独占创建）。
 * 已被**另一个存活进程**持有时抛 `session-locked`(409)；持锁进程已死或就是本进程 → 接管。
 * 注意：该锁在整个 manager 生命周期内持有，所以临界区（claim/persist）用**另一个**锁文件。
 * @returns {{lockFile:string, release:()=>void}}
 */
function acquireSessionLock(sessionDir, sessionId, log) {
  const lockFile = path.join(sessionDir, '.session.lock');
  const mine = processLocks.get(lockFile);
  if (mine) {
    mine.count += 1;
    return { lockFile, release: () => releaseSessionLock(lockFile) };
  }
  fs.mkdirSync(sessionDir, { recursive: true });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try { fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, sessionId, at: new Date().toISOString() })}\n`); } finally { fs.closeSync(fd); }
      processLocks.set(lockFile, { pid: process.pid, count: 1 });
      return { lockFile, release: () => releaseSessionLock(lockFile) };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let owner = null;
      let ageMs = null;
      try {
        owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        ageMs = Date.now() - fs.statSync(lockFile).mtimeMs;
      } catch {
        // 另一个进程刚 open 还没写完内容：不当作陈旧锁，稍后重试。
        sleepSync(10);
        continue;
      }
      const ownerPid = owner && Number.isInteger(owner.pid) ? owner.pid : null;
      if (ownerPid && ownerPid !== process.pid && pidAlive(ownerPid)) {
        throw new SessionError(
          'session-locked',
          `会话 ${sessionId} 已被进程 ${ownerPid} 独占（单写者）；请先关闭那个服务，勿并发启动两个写者`,
          { status: 409, details: { sessionId, lockFile, ownerPid, owner } },
        );
      }
      // 内容还没写全（无 pid）且文件很新：可能正被另一进程创建中，短暂重试而不是抢删。
      if (!ownerPid && ageMs !== null && ageMs < 3000) {
        sleepSync(20);
        continue;
      }
      // 持锁进程已不在（崩溃遗留）或就是本进程的失联旧句柄：清掉重抢。
      log?.warn?.(`[session-tasks] 接管陈旧会话锁 ${path.basename(lockFile)}（owner pid=${ownerPid ?? '未知'}）`);
      try { fs.unlinkSync(lockFile); } catch { /* 别人刚好释放，重试即可 */ }
    }
  }
  throw new SessionError('session-locked', `无法取得会话 ${sessionId} 的写锁`, { status: 409, details: { lockFile } });
}

/** 同步小睡（仅用于锁重试；不引入 timer 泄漏）。 */
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function releaseSessionLock(lockFile) {
  const entry = processLocks.get(lockFile);
  if (!entry) return;
  entry.count -= 1;
  if (entry.count > 0) return;
  processLocks.delete(lockFile);
  try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
}

/**
 * @param {object} opts
 * @param {ReturnType<import('./session-store.js').createSessionStore>} opts.store
 * @param {Record<string, (ctx:object)=>Promise<object>|object>} [opts.executors]
 * @param {() => string} [opts.now]
 * @param {Console} [opts.log]
 * @param {string} [opts.instanceId] 测试可注入；默认随机
 * @param {boolean} [opts.lock] 是否抢会话写锁（默认 true；测试可关）
 */
export function createTaskManager({ store, executors = {}, now = () => new Date().toISOString(), log = console, instanceId, lock = true } = {}) {
  if (!store || !store.paths || !SESSION_ID_RE.test(store.sessionId || '')) {
    throw new SessionError('invalid-store', 'createTaskManager 需要 createSessionStore() 的返回值');
  }
  const instance = typeof instanceId === 'string' && instanceId ? instanceId : `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const tasksFile = path.join(store.paths.sessionDir, 'tasks.json');
  const taskFileOf = (id) => path.join(store.paths.sessionDir, 'tasks', `${id}.json`);
  const registry = new Map();
  // 先校验执行器再抢锁：参数错误时不能留下一个没人释放的 .session.lock。
  for (const [kind, fn] of Object.entries(executors || {})) {
    if (!KIND_RE.test(kind)) throw new SessionError('invalid-executor', `执行器 kind 非法：${kind}`);
    if (typeof fn !== 'function') throw new SessionError('invalid-executor', `执行器 ${kind} 不是函数`);
    registry.set(kind, fn);
  }
  const lockHandle = lock ? acquireSessionLock(store.paths.sessionDir, store.sessionId, log) : null;
  let db = loadDb();
  let inFlight = null; // 当前进程正在执行的任务 id（防重入）

  function defaultDb() {
    return { schemaVersion: TASKS_SCHEMA, sessionId: store.sessionId, seq: 0, tasks: [] };
  }

  function normalizeTask(t) {
    const status = TASK_STATUSES.has(t.status) ? t.status : 'failed';
    return {
      id: typeof t.id === 'string' ? t.id : `task-${String(t.seq ?? 0).padStart(6, '0')}`,
      seq: Number.isInteger(t.seq) ? t.seq : 0,
      kind: typeof t.kind === 'string' ? t.kind : 'unknown',
      status,
      idempotencyKey: typeof t.idempotencyKey === 'string' ? t.idempotencyKey : null,
      createdAt: typeof t.createdAt === 'string' ? t.createdAt : now(),
      startedAt: typeof t.startedAt === 'string' ? t.startedAt : null,
      endedAt: typeof t.endedAt === 'string' ? t.endedAt : null,
      instanceId: typeof t.instanceId === 'string' ? t.instanceId : null,
      pid: Number.isInteger(t.pid) ? t.pid : null,
      inputVersion: normalizeVersionOf(t.inputVersion),
      correctionKeys: Array.isArray(t.correctionKeys) ? t.correctionKeys.filter((k) => typeof k === 'string') : [],
      params: t.params && typeof t.params === 'object' && !Array.isArray(t.params) ? t.params : {},
      note: typeof t.note === 'string' ? t.note : null,
      result: t.result ?? null,
      artifacts: Array.isArray(t.artifacts) ? t.artifacts : [],
      error: t.error && typeof t.error === 'object' ? t.error : null,
      superseded: t.superseded === true,
      log: Array.isArray(t.log) ? t.log.slice(-MAX_TASK_LOG_LINES) : [],
    };
  }

  function loadDb() {
    let text = null;
    try { text = fs.readFileSync(tasksFile, 'utf8'); } catch { text = null; }
    if (text === null) return defaultDb();
    try {
      const raw = JSON.parse(text);
      if (!raw || typeof raw !== 'object' || raw.schemaVersion !== TASKS_SCHEMA) throw new Error('schemaVersion 不匹配');
      const tasks = Array.isArray(raw.tasks) ? raw.tasks.filter((t) => t && typeof t === 'object').map(normalizeTask) : [];
      return {
        schemaVersion: TASKS_SCHEMA,
        sessionId: store.sessionId,
        seq: Number.isInteger(raw.seq) && raw.seq >= tasks.length ? raw.seq : tasks.length,
        tasks,
      };
    } catch (err) {
      const backup = `${tasksFile}.corrupt-${Date.now()}`;
      try { fs.renameSync(tasksFile, backup); } catch { /* ignore */ }
      log?.warn?.(`[session-tasks] tasks.json 无法解析（${err.message}），已备份为 ${path.basename(backup)} 并重建`);
      return defaultDb();
    }
  }

  const statSig = (file) => {
    try {
      // bigint 的 mtimeNs：Windows 上同毫秒两次写入也可能 size 相同，用 ns 降低漏检概率。
      const s = fs.statSync(file, { bigint: true });
      return `${s.mtimeNs}:${s.size}`;
    } catch {
      return '0:0';
    }
  };
  let diskSig = statSig(tasksFile);

  /**
   * 把磁盘上的 tasks.json 按 id 单向合并进内存（跨进程/Harness 写入可见，且绝不整份覆盖别人）。
   * 规则：
   *   · 磁盘新任务 → 采纳（保留其 id/seq/状态）；
   *   · 同 id：状态只能 queued→running→终态 单向前进，取 rank 更高者；
   *     同为终态但状态不同 → 保留本实例记录并记 `task-state-conflict`（不静默改写别人的结论）；
   *   · 内存有、磁盘没有 → 保留内存（本实例尚未落盘或磁盘被外部重写）。
   * @returns {{reloaded:boolean, adopted:string[], conflicts:string[]}}
   */
  function syncFromDisk({ force = false } = {}) {
    const sig = statSig(tasksFile);
    if (!force && sig === diskSig) return { reloaded: false, adopted: [], conflicts: [] };
    diskSig = sig;
    const disk = loadDb();
    const adopted = [];
    const conflicts = [];
    const byMemId = new Map(db.tasks.map((t) => [t.id, t]));
    for (const t of disk.tasks) {
      const mine = byMemId.get(t.id);
      if (!mine) {
        db.tasks.push(t);
        adopted.push(t.id);
        continue;
      }
      const memRank = STATUS_RANK[mine.status] ?? 0;
      const diskRank = STATUS_RANK[t.status] ?? 0;
      if (diskRank > memRank) {
        // 另一个实例先走完了（例如本实例内存里还是 queued，磁盘已是 running/ok）。
        Object.assign(mine, t);
        adopted.push(t.id);
      } else if (diskRank < memRank) {
        // 本实例更新：保持内存，下一次 persist 会写回磁盘。
      } else if (mine.status !== t.status) {
        conflicts.push(t.id);
        log?.warn?.(`[session-tasks] task-state-conflict：${t.id} 内存 ${mine.status} / 磁盘 ${t.status}，保留内存记录`);
      } else if ((t.endedAt || t.startedAt || '') > (mine.endedAt || mine.startedAt || '')) {
        Object.assign(mine, t);
      }
    }
    db.seq = Math.max(db.seq || 0, disk.seq || 0, db.tasks.length);
    db.tasks.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    return { reloaded: true, adopted, conflicts };
  }

  const tasksLockFile = path.join(store.paths.sessionDir, '.tasks.lock');

  function persist() {
    // 写前在跨进程锁内重新合并磁盘，避免「A 读旧快照 → B 入队 → A 整份写回」把 B 的任务抹掉
    //（审查 B5 实测的丢任务路径）。
    withFileLock(tasksLockFile, () => {
      syncFromDisk({ force: true });
      writeDbUnlocked();
    });
  }

  /** 直接落盘整份 db（调用方保证已合并磁盘；持锁时只能用这个，不能再调 persist()）。 */
  function writeDbUnlocked() {
    const trimmed = db.tasks.length > MAX_TASKS ? db.tasks.slice(-MAX_TASKS) : db.tasks;
    writeFileAtomic(tasksFile, `${JSON.stringify({ ...db, tasks: trimmed }, null, 2)}\n`);
    diskSig = statSig(tasksFile);
  }

  function persistTask(task) {
    writeFileAtomic(taskFileOf(task.id), `${JSON.stringify(task, null, 2)}\n`);
  }

  function byId(id) {
    if (typeof id !== 'string' || !TASK_ID_RE.test(id)) return null;
    return db.tasks.find((t) => t.id === id) || null;
  }

  function view(t, current = null) {
    const now = current || store.getVersions();
    const active = ACTIVE_TASK_STATUSES.has(t.status);
    const modelNow = now.model.sha ?? null;
    const photoNow = now.photos.hash ?? null;
    return {
      ...t,
      active,
      done: t.status === 'ok',
      inputVersionCurrent: t.inputVersion.modelSha === modelNow && t.inputVersion.photoHash === photoNow,
      current: {
        modelSha: modelNow,
        modelN: now.model.n,
        photoHash: photoNow,
        photoVersion: now.photos.version,
      },
    };
  }

  function listTasks({ status, kind } = {}) {
    // 每次读列表都先按 mtime 比对磁盘：另一进程/Harness 入队的任务必须可见（审查 B5）。
    syncFromDisk();
    let tasks = db.tasks;
    if (status) tasks = tasks.filter((t) => t.status === status);
    if (kind) tasks = tasks.filter((t) => t.kind === kind);
    // 版本只取一次，避免每条任务都 statSync 重扫磁盘。
    const current = store.getVersions();
    return tasks.map((t) => view(t, current));
  }

  function getTask(id) {
    syncFromDisk();
    const t = byId(id);
    return t ? view(t) : null;
  }

  function summary() {
    syncFromDisk();
    const counts = { queued: 0, running: 0, ok: 0, failed: 0, cancelled: 0, interrupted: 0, stale: 0 };
    for (const t of db.tasks) counts[t.status] = (counts[t.status] || 0) + 1;
    const active = db.tasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status));
    return {
      total: db.tasks.length,
      counts,
      activeIds: active.map((t) => t.id),
      queued: active.filter((t) => t.status === 'queued').length,
      running: active.filter((t) => t.status === 'running').length,
      ok: counts.ok || 0,
      failed: counts.failed || 0,
      interrupted: counts.interrupted || 0,
      stale: counts.stale || 0,
    };
  }

  function newId(seq) {
    return `task-${String(seq).padStart(6, '0')}`;
  }

  /**
   * 入队：只登记意图与输入版本，绝不执行、绝不标记完成。
   * @param {object} input
   * @param {string} input.kind 必须已注册执行器
   * @param {string} [input.idempotencyKey] 相同 key 返回既有任务（duplicate:true）
   * @param {{modelSha?:string, photoHash?:string}} [input.expect] 调用方看到的版本；与当前不符 → 409
   * @param {string[]} [input.correctionKeys] 本次任务要消费的纠正（不存在 → 404）
   */
  function enqueue(input = {}) {
    // 显式 null / 数组 / 原始值都不是合法请求体：默认参数只覆盖 undefined（审查 B12 实测 null → 500）。
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new SessionError('bad-request', '任务请求体必须是 JSON 对象');
    }
    const kind = typeof input.kind === 'string' ? input.kind : '';
    if (!KIND_RE.test(kind)) throw new SessionError('invalid-kind', 'kind 只允许字母数字与 . _ -（1–32 字符）');
    if (!registry.has(kind)) {
      throw new SessionError('unknown-kind', `没有为 ${kind} 注册执行器；本服务不会执行任意命令`, { status: 400 });
    }
    // 先合并磁盘：另一个进程刚入队的任务不能被本实例的 seq 覆盖或重复发号。
    syncFromDisk();
    let idempotencyKey = null;
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      if (typeof input.idempotencyKey !== 'string' || !IDEM_RE.test(input.idempotencyKey)) {
        throw new SessionError('invalid-idempotency-key', 'idempotencyKey 只允许字母数字与 . _ : -（1–128 字符）');
      }
      idempotencyKey = input.idempotencyKey;
      const existing = db.tasks.find((t) => t.idempotencyKey === idempotencyKey);
      if (existing) return { task: view(existing), duplicate: true };
    }
    store.refresh();
    const versions = store.getVersions();
    assertExpectVersions(versions, input.expect);
    const correctionKeys = Array.isArray(input.correctionKeys) ? input.correctionKeys.filter((k) => typeof k === 'string' && k) : [];
    if (correctionKeys.length) store.assertCorrectionKeys(correctionKeys);
    // seq 与任务 id 也必须在锁内分配：两个进程各自 +1 会生成同一个 task-000001（审查 B5 实测
    // 第二个写者把第一个任务整条覆盖掉）。
    const outcome = withFileLock(tasksLockFile, () => {
      syncFromDisk({ force: true });
      if (idempotencyKey) {
        const existing = db.tasks.find((t) => t.idempotencyKey === idempotencyKey);
        if (existing) return { duplicateTask: existing };
      }
      const seq = Math.max(db.seq || 0, ...db.tasks.map((t) => t.seq || 0)) + 1;
      db.seq = seq;
      const task = normalizeTask({
        id: newId(seq),
        seq,
        kind,
        status: 'queued',
        idempotencyKey,
        createdAt: now(),
        inputVersion: {
          modelSha: versions.model.sha,
          modelN: versions.model.n,
          photoHash: versions.photos.hash,
          photoVersion: versions.photos.version,
        },
        correctionKeys,
        params: input.params && typeof input.params === 'object' ? input.params : {},
        note: typeof input.note === 'string' ? input.note.slice(0, 500) : null,
      });
      db.tasks.push(task);
      writeDbUnlocked(); // 锁内直接落盘；persist() 会二次抢同一把锁
      persistTask(task);
      return { task };
    });
    if (outcome.duplicateTask) return { task: view(outcome.duplicateTask), duplicate: true };
    return { task: view(outcome.task), duplicate: false };
  }

  function logLine(task, message) {
    if (task.log.length >= MAX_TASK_LOG_LINES) task.log.shift();
    task.log.push({ at: now(), message: String(message).slice(0, 500) });
  }

  function sameInputVersion(task) {
    const current = store.getVersions();
    return task.inputVersion.modelSha === current.model.sha && task.inputVersion.photoHash === current.photos.hash;
  }

  /**
   * 取出下一条可执行任务并立即执行（claim + run 一体，避免 inFlight 泄漏）。
   * 输入版本已变的任务直接标 stale（不执行），继续看下一条。
   * @returns {Promise<object|null>} 执行后的任务视图；没有可执行任务返回 null
   */
  async function runNext({ kind } = {}) {
    if (inFlight) throw new SessionError('busy', `任务 ${inFlight} 正在执行，单进程串行`, { status: 409 });
    for (;;) {
      syncFromDisk();
      const candidate = db.tasks.find((t) => t.status === 'queued' && (!kind || t.kind === kind));
      if (!candidate) {
        persist();
        return null;
      }
      if (!registry.has(candidate.kind)) {
        candidate.status = 'failed';
        candidate.endedAt = now();
        candidate.error = { code: 'executor-missing', message: `没有为 ${candidate.kind} 注册执行器` };
        persist();
        persistTask(candidate);
        continue;
      }
      if (!sameInputVersion(candidate)) {
        candidate.status = 'stale';
        candidate.endedAt = now();
        candidate.error = {
          code: 'stale-input',
          message: '排队期间模型或照片版本已变化，未执行',
          expected: candidate.inputVersion,
          current: currentVersionTuple(),
        };
        logLine(candidate, 'stale-input：版本已变，跳过');
        persist();
        persistTask(candidate);
        continue;
      }
      return runTask(candidate.id);
    }
  }

  function currentVersionTuple() {
    const v = store.getVersions();
    return { modelSha: v.model.sha, modelN: v.model.n, photoHash: v.photos.hash, photoVersion: v.photos.version };
  }

  function releaseInFlight(id) {
    if (inFlight === id) inFlight = null;
  }

  /**
   * 在跨进程文件锁内把 queued 任务原子改成 running（claim）。
   * 只有拿到 claim 的实例才允许调用执行器，因此同一任务不会被两个进程各跑一遍。
   * @returns {{ok:true}|{ok:false, code:string, status?:string, instanceId?:string|null, pid?:number|null}}
   */
  function claimTaskInFile(task) {
    return withFileLock(tasksLockFile, () => {
      syncFromDisk({ force: true });
      const fresh = byId(task.id);
      if (!fresh) return { ok: false, code: 'task-not-found' };
      if (fresh.status !== 'queued') {
        return { ok: false, code: 'task-state-conflict', status: fresh.status, instanceId: fresh.instanceId, pid: fresh.pid };
      }
      // 入队到 claim 之间模型/照片可能又变了：在锁内再确认一次，避免跑漂移输入。
      if (!sameInputVersion(fresh)) {
        fresh.status = 'stale';
        fresh.endedAt = now();
        fresh.error = { code: 'stale-input', message: '执行前发现模型或照片版本已变化，未执行', expected: fresh.inputVersion, current: currentVersionTuple() };
        persistTask(fresh);
        writeDbUnlocked();
        return { ok: false, code: 'stale-input', status: 'stale' };
      }
      fresh.status = 'running';
      fresh.startedAt = now();
      fresh.endedAt = null;
      fresh.instanceId = instance;
      fresh.pid = process.pid;
      fresh.error = null;
      // 锁内直接落盘（已含刚合并的磁盘任务），不再走 persist() 以免锁重入。
      writeDbUnlocked();
      return { ok: true };
    });
  }

  function applyCorrectionResults(task, results, { modelShaBefore, modelShaAfter }) {
    if (!Array.isArray(results) || !results.length) return [];
    // 任务只能给自己声明过的纠正写结果：执行器越权返回别的 key 一律丢弃并记日志
    //（审查 B11 实测：只声明 [c1] 的任务能把 c2 标成 handled）。
    const allowed = new Set(Array.isArray(task.correctionKeys) ? task.correctionKeys : []);
    const written = [];
    for (const r of results) {
      if (!r || typeof r.correctionKey !== 'string' || typeof r.status !== 'string') continue;
      if (!allowed.has(r.correctionKey)) {
        logLine(task, `忽略越权纠正结果：${r.correctionKey}（任务未声明该纠正）`);
        continue;
      }
      try {
        const out = store.recordCorrectionResolution({
          correctionKey: r.correctionKey,
          status: r.status,
          by: r.by ?? 'task',
          note: r.note ?? null,
          taskId: task.id,
          modelShaBefore: modelShaBefore ?? null,
          modelShaAfter: modelShaAfter ?? null,
        });
        written.push(out.row);
      } catch (err) {
        logLine(task, `纠正结果写入失败：${r.correctionKey} ${err.message}`);
      }
    }
    return written;
  }

  function registerTaskArtifacts(task, descriptors) {
    const registered = [];
    if (!Array.isArray(descriptors)) return registered;
    for (const d of descriptors) {
      if (!d || typeof d.file !== 'string') continue;
      try {
        const out = store.registerArtifact({
          kind: d.kind || task.kind,
          // registerArtifact 内部再走一次 resolveInside，这里只传相对会话目录的路径。
          file: d.file,
          taskId: task.id,
          note: d.note ?? null,
          modelVersion: { n: task.inputVersion.modelN, sha: task.inputVersion.modelSha },
          photoVersion: { version: task.inputVersion.photoVersion, hash: task.inputVersion.photoHash },
        });
        registered.push(out);
      } catch (err) {
        logLine(task, `产物登记失败：${d.file} ${err.message}`);
      }
    }
    return registered;
  }

  /**
   * 执行一条任务：claim（校验版本）→ 调用注入执行器 → 只有成功才写终态与纠正结果。
   * @param {string} id
   */
  async function runTask(id) {
    syncFromDisk();
    const task = byId(id);
    if (!task) throw new SessionError('task-not-found', `任务不存在：${id}`, { status: 404 });
    // 另一实例/进程正在跑（跨进程也读得到 running + 归属），当前实例不得抢跑或取消。
    if (task.status === 'running' && task.instanceId !== instance) {
      throw new SessionError('task-foreign', `任务 ${id} 属于另一实例（${task.instanceId ?? '未知'} / pid ${task.pid ?? '未知'}），不能由本实例执行`, { status: 409 });
    }
    if (task.status !== 'queued') {
      throw new SessionError('task-not-queued', `任务 ${id} 当前状态 ${task.status}，不能执行`, { status: 409 });
    }
    if (inFlight) throw new SessionError('busy', `任务 ${inFlight} 正在执行，单进程串行`, { status: 409 });
    if (!sameInputVersion(task)) {
      task.status = 'stale';
      task.endedAt = now();
      task.error = { code: 'stale-input', message: '执行前发现模型或照片版本已变化，未执行', expected: task.inputVersion, current: currentVersionTuple() };
      persist();
      persistTask(task);
      return view(task);
    }
    const executor = registry.get(task.kind);
    if (!executor) {
      task.status = 'failed';
      task.endedAt = now();
      task.error = { code: 'executor-missing', message: `没有为 ${task.kind} 注册执行器` };
      persist();
      persistTask(task);
      return view(task);
    }
    // claim 必须在文件锁内「重读磁盘 → 确认仍是 queued → 写 running」：
    // 只靠进程内 inFlight 时，两个 manager/进程并发 runTask 会把同一任务执行两次（审查 B5 实测）。
    const claim = claimTaskInFile(task);
    if (!claim.ok) {
      if (claim.code === 'task-not-found') throw new SessionError('task-not-found', `任务不存在：${id}`, { status: 404 });
      if (claim.code === 'stale-input') {
        const stale = byId(id);
        return view(stale || task);
      }
      throw new SessionError('task-state-conflict', `任务 ${id} 已被另一实例取走（当前 ${claim.status}），本实例不再执行`, {
        status: 409,
        details: { taskId: id, status: claim.status, instanceId: claim.instanceId ?? null, pid: claim.pid ?? null },
      });
    }
    // claim 已在文件锁内把磁盘状态写成 running（含 startedAt/instanceId/pid）；
    // 这里只剩补日志与落一份带日志的快照。
    logLine(task, `开始执行（执行器 ${task.kind}）`);
    persist();
    persistTask(task);
    inFlight = task.id;

    const ctx = {
      task: view(task),
      sessionId: store.sessionId,
      paths: store.paths,
      store,
      params: task.params,
      correctionKeys: task.correctionKeys.slice(),
      log: (m) => logLine(task, m),
    };
    let result = null;
    let failure = null;
    try {
      result = await executor(ctx);
    } catch (err) {
      failure = err;
    }
    releaseInFlight(task.id);
    // 取消可能发生在 await 期间：被取消就不再写成功终态，也不登记产物/纠正结果。
    if (task.status !== 'running') {
      logLine(task, `执行器返回，但任务已被取消（${task.status}），结果丢弃`);
      persist();
      persistTask(task);
      return view(task);
    }
    task.endedAt = now();
    if (failure) {
      task.status = 'failed';
      task.error = {
        code: (failure && failure.code) || 'executor-failed',
        message: String((failure && failure.message) || failure).slice(0, 2000),
      };
      if (failure && failure.details !== undefined) task.error.details = failure.details;
      logLine(task, `失败：${task.error.message}`);
      // 失败不写纠正处理结果、不登记产物：未完成就是未完成。
      persist();
      persistTask(task);
      return view(task);
    }

    const after = currentVersionTuple();
    task.superseded = after.modelSha !== task.inputVersion.modelSha || after.photoHash !== task.inputVersion.photoHash;
    task.result = result && typeof result === 'object' ? summarizeResult(result, task) : { value: result ?? null };
    task.artifacts = registerTaskArtifacts(task, result?.artifacts);
    const resolved = applyCorrectionResults(task, result?.corrections, {
      modelShaBefore: task.inputVersion.modelSha,
      modelShaAfter: after.modelSha,
    });
    if (resolved.length) task.result = { ...task.result, correctionsResolved: resolved.length };
    task.status = 'ok';
    logLine(task, `完成（${task.artifacts.length} 个产物，${resolved.length} 条纠正处理）${task.superseded ? '；结果对应的输入版本已被更新' : ''}`);
    persist();
    persistTask(task);
    return view(task);
  }

  /**
   * 只保留可 JSON 序列化的摘要，避免执行器把巨大 buffer 塞进状态文件。
   *
   * 审查 F9：旧实现把嵌套对象一律压成 `{keys:[...]}`，于是
   * `evaluation={ok:false,score:0.21,gatePassed:false}` 在任务结果里变成 `{keys:[...]}`——
   * 「没通过」这个判定结论被丢掉了。现在对**结论型对象**（纯标量字段组成、不含大数组/二进制）
   * 保留扁平值；只对确实庞大的数组/二进制做计数。深度上限 3，键数上限 32，字符串仍截断。
   */
  const SCALAR = new Set(['string', 'number', 'boolean']);
  function shrinkValue(v, depth = 0) {
    if (v === null || SCALAR.has(typeof v)) return typeof v === 'string' ? v.slice(0, 4000) : v;
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { bytes: v.length };
    if (Array.isArray(v)) {
      // 简单标量数组保留前 32 项（例如 failedViews 的 id 列表）；「扁平对象数组」（每项字段都是标量，
      // 如 failedViews: [{id, score, reason}]）保留前 16 项——这些是判定结论的明细，压成 count 会丢结论。
      if (v.every((x) => x === null || SCALAR.has(typeof x))) return v.slice(0, 32).map((x) => (typeof x === 'string' ? x.slice(0, 400) : x));
      const flat = v.length <= 16 && v.every((x) => x && typeof x === 'object' && !Array.isArray(x)
        && Object.values(x).every((y) => y === null || SCALAR.has(typeof y)));
      if (flat && depth < 2) return v.map((x) => shrinkValue(x, depth + 1));
      return { count: v.length };
    }
    if (typeof v === 'object') {
      const keys = Object.keys(v);
      if (depth >= 3) return { keys: keys.slice(0, 32) };
      const out = {};
      for (const k of keys.slice(0, 32)) out[k] = shrinkValue(v[k], depth + 1);
      return out;
    }
    return null;   // 函数/undefined 等不可序列化值
  }

  function boundedReviewArray(value, maxItems, maxChars) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, maxItems).map((v) => {
      if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
      return typeof v === 'string' ? v.slice(0, maxChars) : null;
    });
  }

  /**
   * 只给 photo-part-review 使用的有界行摘要：网页依赖 suspects[].reasons、retakes[].partIds，
   * 默认 shrinkValue 会把这两类行数组整体压成 {count}；candidateChanges 是 12×3 的扁平合同，
   * 也超过默认扁平行上限 16。这里只保留白名单字段和有限长度，绝不扩大其它任务的限制。
   */
  function shrinkPartReviewRows(rows, keys, arrayKeys, maxRows, maxChars = 400) {
    if (!Array.isArray(rows)) return shrinkValue(rows);
    return rows.slice(0, maxRows).map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
      const out = {};
      for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
        const v = row[key];
        if (Object.prototype.hasOwnProperty.call(arrayKeys, key)) {
          out[key] = boundedReviewArray(v, arrayKeys[key], maxChars);
        } else if (v === null || SCALAR.has(typeof v)) {
          out[key] = typeof v === 'string' ? v.slice(0, maxChars) : v;
        }
      }
      return out;
    });
  }

  function isPartReviewResult(result, task) {
    return task?.kind === PART_REVIEW_TASK_KIND
      && result?.format === PART_REVIEW_RESULT_FORMAT
      && result?.stage === PART_REVIEW_TASK_KIND;
  }

  function summarizePartReviewResult(result) {
    const out = {};
    for (const [k, v] of Object.entries(result)) {
      if (k === 'artifacts' || k === 'corrections') continue;
      if (k === 'suspects') {
        out[k] = shrinkPartReviewRows(v, ['partId', 'score', 'views', 'reasons'], { reasons: 4 }, 12);
      } else if (k === 'retakes') {
        out[k] = shrinkPartReviewRows(v, ['kind', 'partIds', 'azimuth', 'elevation', 'reason'], { partIds: 3 }, 4);
      } else if (k === 'candidateChanges') {
        out[k] = shrinkPartReviewRows(v, [
          'candidateId', 'partId', 'beforePart', 'afterPart', 'beforeAt', 'afterAt',
          'beforeRot', 'afterRot', 'beforeUp', 'afterUp', 'beforeSnot', 'afterSnot', 'color',
        ], {}, 36);
      } else {
        out[k] = shrinkValue(v);
      }
    }
    return out;
  }

  function summarizeResult(result, task = null) {
    if (!result || typeof result !== 'object') return { value: result ?? null };
    if (isPartReviewResult(result, task)) return summarizePartReviewResult(result);
    const out = {};
    for (const [k, v] of Object.entries(result)) {
      if (k === 'artifacts' || k === 'corrections') continue;
      out[k] = shrinkValue(v);
    }
    return out;
  }

  function cancelTask(id, { reason = '用户取消' } = {}) {
    syncFromDisk();
    const task = byId(id);
    if (!task) throw new SessionError('task-not-found', `任务不存在：${id}`, { status: 404 });
    if (task.status === 'running' && task.instanceId !== instance) {
      throw new SessionError('task-foreign', `任务 ${id} 属于另一实例/进程（${task.instanceId ?? '未知'} / pid ${task.pid ?? '未知'}），不能取消`, { status: 409 });
    }
    if (TERMINAL_TASK_STATUSES.has(task.status)) return view(task);
    task.status = 'cancelled';
    task.endedAt = now();
    task.error = { code: 'cancelled', message: String(reason).slice(0, 500) };
    logLine(task, `取消：${reason}`);
    persist();
    persistTask(task);
    return view(task);
  }

  /**
   * 重启恢复：running 且**所属实例不是当前实例、进程也确已不存活** → interrupted。
   * 同 pid 但存活（另一 manager/实例）必须走 foreignRunning：reviewer B6 实测旧逻辑会把
   * 一个正在跑的任务误标中断，破坏同进程复用。
   * queued 保持 queued（明确仍在排队，不会伪装成完成）。
   */
  function recover() {
    syncFromDisk({ force: true });
    const interrupted = [];
    const kept = [];
    for (const task of db.tasks) {
      if (task.status !== 'running') continue;
      const foreignInstance = task.instanceId !== instance;
      if (!foreignInstance) continue;
      const alive = task.pid === process.pid ? true : pidAlive(task.pid);
      if (!alive) {
        task.status = 'interrupted';
        task.endedAt = now();
        task.error = {
          code: 'interrupted',
          message: `执行进程 ${task.pid ?? '未知'} 已不在，任务在 ${task.startedAt ?? '未知时间'} 中断`,
        };
        logLine(task, '恢复扫描：标记 interrupted');
        persistTask(task);
        interrupted.push(task.id);
      } else {
        // 另一实例/进程仍活着：保持 running，但明确标出归属，避免当前实例误认领。
        kept.push({ id: task.id, pid: task.pid, instanceId: task.instanceId, note: 'owned-by-other-live-process' });
      }
    }
    if (interrupted.length) persist();
    return { interrupted, foreignRunning: kept, queued: db.tasks.filter((t) => t.status === 'queued').map((t) => t.id) };
  }

  function snapshotForServer() {
    return { summary: summary(), tasks: listTasks().map((t) => ({
      id: t.id, kind: t.kind, status: t.status, createdAt: t.createdAt, startedAt: t.startedAt, endedAt: t.endedAt,
      inputVersion: t.inputVersion, correctionKeys: t.correctionKeys, error: t.error, superseded: t.superseded,
      artifactIds: t.artifacts.map((a) => a.id), inputVersionCurrent: t.inputVersionCurrent,
    })) };
  }

  const recovered = recover();

  return {
    sessionId: store.sessionId,
    instanceId: instance,
    tasksFile,
    lockFile: lockHandle ? lockHandle.lockFile : null,
    executors: [...registry.keys()],
    enqueue,
    runNext,
    runTask,
    cancelTask,
    recover,
    syncFromDisk,
    listTasks,
    getTask,
    summary,
    snapshotForServer,
    startup: recovered,
    /** 释放会话写锁（HTTP server 的 close() 调用；可重复调用）。 */
    close() {
      if (lockHandle) lockHandle.release();
    },
    _internal: { taskFileOf },
  };
}
