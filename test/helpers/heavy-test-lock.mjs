// 跨进程「重负载测试」串行闸门（只用于 node:test 的并行文件 worker 之间）。
//
// 背景：`npm test` 用 `node --test --test-concurrency=2`，两个测试文件会同时跑。
// Phase 53 的两个文件各有一个 20s+ 的重活（`phase53-bench.test.mjs` 的 CLI spawn / 基准场景；
// `phase53-holdout-run.test.mjs` 的完整 diff 正式运行）。单独跑各 11–23s，同框并发时实测
// 会互相把小的工作拉长到 1.7–1.8 倍，而 `phase53-bench` 的 CLI spawn 用的是 `spawnSync`
// 60s 护栏，一次满载（机器上还跑着别的进程时）就撞线超时。
//
// 这个闸门只做一件事：**让登记过的重负载段落同一时刻只有一个在跑**。
//   · 用 `os.tmpdir()` 下一个固定名字的目录做互斥（`fs.mkdirSync` 原子建目录；EEXIST = 被占）；
//   · 等待是异步的（不阻塞事件循环），带抖动、上限与陈旧锁回收；
//   · 拿不到锁（上限用完）就**照常执行**，绝不因锁本身让测试挂死或误判失败；
//   · 释放只删自己建的锁目录。
//
// 它不是正确性门禁，只是测试调度辅助；不改变任何断言、超时或被测代码语义。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 锁目录名：所有 worker 共享同一个 tmpdir，因此这个名字必须是全机唯一约定。 */
const LOCK_DIR = path.join(os.tmpdir(), 'brickkit-heavy-test-serializer');

/** 陈旧锁回收阈值：正常重负载段落最长 ~25–40s，180s 还没释放视为崩溃残留。 */
const STALE_MS = 180_000;

/** 最多等多久拿锁；超时就直接执行（宁可并发，也不让测试挂死）。 */
const WAIT_MS = 240_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tryMkdir(lockDir, owner) {
  try {
    fs.mkdirSync(lockDir);
    try {
      fs.writeFileSync(path.join(lockDir, 'owner.json'), `${JSON.stringify(owner)}\n`, 'utf8');
    } catch { /* owner 元数据只是诊断信息，写不进去不影响互斥 */ }
    return true;
  } catch (err) {
    if (err && err.code === 'EEXIST') return false;
    // 其它错误（权限/只读 tmp 等）：不把测试拖死，调用方按「未拿到锁」照常执行。
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 存活但无权发信号；ESRCH = 已不存在。
    return Boolean(err && err.code === 'EPERM');
  }
}

function clearIfStale(lockDir) {
  try {
    const ownerFile = path.join(lockDir, 'owner.json');
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch { /* 可能还在写 */ }
    const ownerGone = owner && Number.isInteger(owner.pid) && !pidAlive(owner.pid);
    const stat = fs.statSync(lockDir);
    const tooOld = Date.now() - stat.mtimeMs > STALE_MS;
    if (ownerGone || tooOld) {
      fs.rmSync(lockDir, { recursive: true, force: true });
      return true;
    }
  } catch { /* 锁已消失或不可读，下一轮重试 */ }
  return false;
}

/**
 * 在重负载段落持有跨进程锁。必须 `await`；`fn` 抛错也保证释放。
 * @template T
 * @param {() => Promise<T> | T} fn
 * @param {{label?: string, lockDir?: string}} [options]
 * @returns {Promise<T>}
 */
export async function withHeavyLock(fn, { label = 'heavy', lockDir = LOCK_DIR } = {}) {
  const owner = { pid: process.pid, label, at: new Date().toISOString() };
  const deadline = Date.now() + WAIT_MS;
  let held = false;
  let attempt = 0;
  while (Date.now() < deadline) {
    const got = tryMkdir(lockDir, owner);
    if (got === true) { held = true; break; }
    if (got === null) break; // 无法建锁：不等待，直接跑
    clearIfStale(lockDir);
    attempt += 1;
    // 抖动等待：首几次快速重试（同批 worker 通常几乎同时到），之后退避。
    const base = Math.min(800, 25 * 2 ** Math.min(attempt, 5));
    await sleep(base + Math.floor(Math.random() * 25));
  }
  try {
    return await fn();
  } finally {
    if (held) {
      try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  }
}

/** 仅供测试/诊断：当前是否有人持锁。 */
export function heavyLockHeld(lockDir = LOCK_DIR) {
  return fs.existsSync(lockDir);
}

export const HEAVY_LOCK = Object.freeze({ dir: LOCK_DIR, staleMs: STALE_MS, waitMs: WAIT_MS });
