/**
 * @fileoverview 原子采纳 / CAS / 崩溃恢复（S07 / FR-04）。
 *
 * 采纳一个候选是一次**逻辑事务**：模型 + 库存 + 步骤 + 回执必须一起生效。
 *
 * 实现选择（PRD §FR-04「不要求新引入数据库，优先利用已有会话存储和原子文件模式」）：
 *   · 库存与步骤不是独立文件——它们由模型派生（`deriveInventory` / `model.steps`）。
 *     因此「一半新模型、一半旧库存」在物理上不可能出现，前提是模型写入是原子的
 *     （`session-store.writeModel` 走 `writeFileAtomic`：临时文件 + rename）。
 *   · 需要事务化的是**模型 + 回执**这一对，以及「用户并发改模」的 CAS 前置。
 *     这里用**写前日志**：先把待提交内容与预期版本落进 `tx/`（pending），再写模型，
 *     最后把日志标 committed。中途崩溃时 `recoverTransactions()` 按模型实际 sha 判定
 *     该事务落在哪一侧——已写入就补记 committed，没写入就标 aborted，绝不猜。
 */

import fs from 'node:fs';
import path from 'node:path';
import { stableHash } from '../session-store.js';

export const COMMIT_SCHEMA = 'brickkit-optimize-commit/1';
export const TX_SCHEMA = 'brickkit-optimize-tx/1';

/** 事务日志的所有可能状态。`pending` 是唯一「需要恢复者裁决」的状态。 */
export const TX_STATES = Object.freeze(['pending', 'committed', 'aborted', 'failed', 'diverged']);

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

const readJsonSafe = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/** 模型对象的稳定 sha（与 session-store 的 stableHash 同口径）。 */
export const modelShaOf = (model) => {
  try { return stableHash(model); } catch { return null; }
};

/**
 * CAS 前置检查：候选是基于哪一版输入算出来的，提交时就必须还是那一版。
 *
 * @param {object} args
 * @param {{modelSha:string|null, photoSetHash?:string|null, manifestDigest?:string|null}} args.expected 候选生成时的绑定
 * @param {{modelSha:string|null, photoSetHash?:string|null, manifestDigest?:string|null}} args.current 提交时的实际绑定
 * @returns {{ok:boolean, conflicts:string[], reasons:string[]}}
 */
export function checkCas({ expected, current } = {}) {
  const conflicts = [];
  const reasons = [];
  const cmp = (key, label) => {
    const want = expected?.[key] ?? null;
    const got = current?.[key] ?? null;
    if (want === got) return;
    conflicts.push(key === 'modelSha' ? 'model-changed' : key === 'photoSetHash' ? 'photos-changed' : 'manifest-changed');
    reasons.push(`${label}已变（候选绑定 ${String(want).slice(0, 8)}…，当前 ${String(got).slice(0, 8)}…）：放弃旧候选并重取基线`);
  };
  cmp('modelSha', '模型版本');
  cmp('photoSetHash', '照片集');
  cmp('manifestDigest', '照片清单内容');
  return { ok: conflicts.length === 0, conflicts, reasons };
}

/**
 * 开启一次提交事务（写前日志）。**此时还没有写模型。**
 *
 * @param {object} args
 * @param {string} args.txDir 事务目录（`<sessionDir>/transactions`）
 * @param {string} args.txId 事务 id
 * @param {object} args.parentModel 提交前的模型对象
 * @param {object} args.candidateModel 待提交的候选模型对象
 * @param {object} args.receipt 候选回执（会与模型一起事务化）
 * @param {object} args.expected 候选绑定（CAS 用）
 */
export function beginTransaction({ txDir, txId, parentModel, candidateModel, receipt = null, expected = null }) {
  if (typeof txId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(txId)) {
    throw new Error(`事务 id 不合法：${JSON.stringify(txId)}`);
  }
  const dir = path.join(path.resolve(txDir), txId);
  fs.mkdirSync(dir, { recursive: true });
  const parentSha = modelShaOf(parentModel);
  const candidateSha = modelShaOf(candidateModel);
  if (!parentSha || !candidateSha) throw new Error('事务需要可稳定序列化的父模型与候选模型');
  if (parentSha === candidateSha) throw new Error('候选与父模型内容相同：没有可提交的改动');
  const journal = {
    schema: TX_SCHEMA,
    protocol: COMMIT_SCHEMA,
    txId,
    state: 'pending',
    createdAt: new Date().toISOString(),
    parentModelSha: parentSha,
    candidateModelSha: candidateSha,
    expected: expected ? {
      modelSha: expected.modelSha ?? null,
      photoSetHash: expected.photoSetHash ?? null,
      manifestDigest: expected.manifestDigest ?? null,
    } : null,
    inventoryBeforeDigest: receipt?.inventoryBeforeDigest ?? null,
    inventoryAfterDigest: receipt?.inventoryAfterDigest ?? null,
    committedModelSha: null,
    decidedAt: null,
    note: null,
  };
  // 先写内容，再写日志：恢复者只信日志里引用的 sha，所以内容必须先就位。
  writeJsonAtomic(path.join(dir, 'model.parent.json'), parentModel);
  writeJsonAtomic(path.join(dir, 'model.candidate.json'), candidateModel);
  if (receipt) writeJsonAtomic(path.join(dir, 'receipt.json'), receipt);
  writeJsonAtomic(path.join(dir, 'tx.json'), journal);
  // candidateModel 只放在内存里：内容已落盘（model.candidate.json），这里保留对象方便直接提交。
  return { txId, dir, journal, parentModel, candidateModel };
}

/**
 * 提交事务：CAS 复核 → 写模型 → 标记 committed。
 *
 * @param {object} args
 * @param {object} args.tx `beginTransaction` 的返回
 * @param {(model:object)=>object} args.writeModel 写模型的唯一入口（服务端是 `store.writeModel`）
 * @param {(model:object)=>object} args.readModel 读当前模型（CAS 复核用）
 * @returns {{ok:boolean, state:string, committedModelSha:string|null, conflicts:string[], reasons:string[], error:string|null}}
 */
export function commitTransaction({ tx, writeModel, readModel }) {
  const { dir, journal } = tx;
  const fail = (state, message) => {
    writeJsonAtomic(path.join(dir, 'tx.json'), { ...journal, state, decidedAt: new Date().toISOString(), note: message });
    return { ok: false, state, committedModelSha: null, conflicts: [], reasons: [message], error: message };
  };
  if (journal.state !== 'pending') return fail(journal.state, `事务 ${journal.txId} 不是 pending（当前 ${journal.state}），拒绝重复提交`);

  // ① CAS：提交时要再读一次真实内容。候选生成到提交之间用户可能已经改过模型。
  let current = null;
  try { current = readModel(); } catch (err) { return fail('failed', `读取当前模型失败：${err?.message || err}`); }
  const currentSha = modelShaOf(current);
  const want = journal.expected?.modelSha ?? journal.parentModelSha;
  if (currentSha !== want) {
    return {
      ...fail('aborted', `模型版本在候选生成后已变（期望 ${String(want).slice(0, 8)}…，当前 ${String(currentSha).slice(0, 8)}…）：放弃该候选，不覆盖用户修改`),
      conflicts: ['model-changed'],
    };
  }

  // ② 写模型（store.writeModel 内部是临时文件 + rename，天然原子）。
  try {
    writeModel(tx.candidateModel ?? readJsonSafe(path.join(dir, 'model.candidate.json')));
  } catch (err) {
    // 写入失败：模型仍是父版本（原子写保证），把日志标 failed 并保留父模型副本供核对。
    return fail('failed', `写入模型失败：${err?.message || err}（模型仍是提交前版本，可安全重试）`);
  }

  // ③ 复核「磁盘上真的是候选内容」——不采信 writeModel 的返回值。
  let after = null;
  try { after = modelShaOf(readModel()); } catch { after = null; }
  if (after !== journal.candidateModelSha) {
    return fail('diverged', `写入后模型 sha 与候选不符（候选 ${String(journal.candidateModelSha).slice(0, 8)}…，实际 ${String(after).slice(0, 8)}…）：不做标记，交由人工核对`);
  }
  writeJsonAtomic(path.join(dir, 'tx.json'), {
    ...journal,
    state: 'committed',
    committedModelSha: after,
    decidedAt: new Date().toISOString(),
    note: null,
  });
  return { ok: true, state: 'committed', committedModelSha: after, conflicts: [], reasons: [], error: null };
}

/**
 * 崩溃恢复：裁决所有 `pending` 事务。
 *
 * 判定只依赖「当前模型 sha」这一个事实：
 *   · 等于候选 sha → 模型已写入，补记 committed（幂等收尾，不重复写）；
 *   · 等于父 sha   → 模型没写，标 aborted（不需要回滚）；
 *   · 都不等       → 第三方写过模型，标 diverged 并报告，**不碰模型**。
 */
export function recoverTransactions({ txDir, readModel }) {
  const dirs = (() => {
    try {
      return fs.readdirSync(txDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
    } catch { return []; }
  })();
  const recovered = [];
  let currentSha = null;
  try { currentSha = modelShaOf(readModel()); } catch { currentSha = null; }
  for (const id of dirs) {
    const dir = path.join(txDir, id);
    const journal = readJsonSafe(path.join(dir, 'tx.json'));
    if (!journal || journal.state !== 'pending') continue;
    const next = { ...journal, decidedAt: new Date().toISOString() };
    if (currentSha && currentSha === journal.candidateModelSha) {
      next.state = 'committed';
      next.committedModelSha = currentSha;
      next.note = '恢复：模型已是候选内容，补记 committed';
    } else if (currentSha && currentSha === journal.parentModelSha) {
      next.state = 'aborted';
      next.note = '恢复：模型仍是父版本，事务未生效';
    } else {
      next.state = 'diverged';
      next.note = `恢复：当前模型 sha=${String(currentSha).slice(0, 8)}… 既非父版本也非候选，模型已被第三方修改，未做任何写入`;
    }
    writeJsonAtomic(path.join(dir, 'tx.json'), next);
    recovered.push({ txId: id, state: next.state, committedModelSha: next.committedModelSha ?? null, note: next.note });
  }
  return { recovered, currentModelSha: currentSha };
}

/** 列出事务（审计用，按 createdAt 倒序）。 */
export function listTransactions(txDir) {
  const dirs = (() => {
    try {
      return fs.readdirSync(txDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
    } catch { return []; }
  })();
  return dirs
    .map((id) => readJsonSafe(path.join(txDir, id, 'tx.json')))
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}
