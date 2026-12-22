// tools/session-cycle-executors.mjs —— Phase 52C：固定白名单的补拍→复核→全局装配编排层。
//
// 职责（.tmp/orca52/contract.md C 条）：
//   1) 固定白名单任务链 `photo-register-retake -> photo-part-review -> review-global-assembly`，
//      严格顺序：每一步只在上一任务 `ok` 且其输入版本仍与当前会话版本一致时才入队下一任务。
//   2) 登记成功后必须重新读取 `/api/info` 语义对应的当前版本（store.getVersions()，含 refreshLight），
//      绝不复用入队时的旧版本或旧 contexts；全局复核每次都重新 loadFreshCorrectionContext。
//   3) 用户确认/拒绝只写 append-only 的 cycle 决策（work/<id>/cycle/decisions.ndjson）与
//      可选的 corrections.resolution.ndjson 行，绝不写模型。
//   4) 失败 / stale / interrupted（含 cancelled）不自动重试：advance() 只报告 blocked，
//      恢复必须走显式 enqueueStep（新 idempotencyKey）。
//
// 安全边界：
//   · 复用 tools/session-retake.mjs 与 tools/session-part-review.mjs 的既有执行器与参数白名单；
//     本模块不新增任何 shell/命令/路径参数。review-global-assembly 是新的只读执行器：
//     参数仅 mode/maxTrials/partNumbers，模型、清单、目录全部取自当前会话上下文。
//   · 结果只含紧凑标量与有界行；identityAccepted 恒为 false、applied 恒为 0；
//     字符串一律经路径清洗；绝不回传原始帧、buffer、真值或私有路径。
//   · 本模块不改 docs/photo-session-api.md 等旧协议，只新增本文件、测试与 docs 片段。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PhotoLoopError, readJsonFile } from './photo-loop.mjs';
import { assertInputVersion, loadCatalog } from './photo-loop-executors.mjs';
import { RETAKE_KIND, createRetakeExecutor, parseRetakeParams } from './session-retake.mjs';
import { PART_REVIEW_KIND, createPartReviewExecutor, parsePartReviewParams } from './session-part-review.mjs';
import {
  SessionError,
  appendJsonLine,
  stableHash,
  withFileLock,
} from '../src/core/session-store.js';

export { RETAKE_KIND, PART_REVIEW_KIND };

/** 全局装配复核的固定 kind（contract C 的第三步）。 */
export const GLOBAL_REVIEW_KIND = 'review-global-assembly';
export const GLOBAL_REVIEW_FORMAT = 'brickkit-session-global-review/1';

/** 固定白名单与严格顺序：index 0 最先，后一步必须等前一步 ok。 */
export const CYCLE_SEQUENCE = Object.freeze([RETAKE_KIND, PART_REVIEW_KIND, GLOBAL_REVIEW_KIND]);
export const CYCLE_KINDS = new Set(CYCLE_SEQUENCE);

const HEX64_LOWER = /^[0-9a-f]{64}$/;
const IDEM_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ACTIVE_STATUSES = new Set(['queued', 'running']);
const RETRYABLE_BLOCKED = new Set(['failed', 'stale', 'interrupted', 'cancelled']);
/** solver 的 decision 词表（src/core/repair/solve-global-assembly.js 的 DECISIONS）。 */
const SOLVER_DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
/** 我方确认语义词表：confirmed = 用户接受候选；rejected = 用户拒绝候选。 */
export const CYCLE_DECISIONS = new Set(['confirmed', 'rejected']);

const GLOBAL_MODES = new Set(['bom', 'photo']);
const GLOBAL_PART_NO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
const GLOBAL_MAX_TRIALS = Object.freeze({ min: 0, max: 100, default: 24 });
const MAX_PART_NUMBERS = 64;
const MAX_CORRECTION_KEYS = 8;
const MAX_ROWS = 16;
const MAX_CHANGES = 3;
const MAX_TEXT = 240;
const MAX_NOTE = 500;
const MAX_BY = 64;

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// 与 session-part-review / solve-global-assembly 同口径的路径清洗：结果里绝不出现私有路径。
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;
const cleanText = (v, limit = MAX_TEXT) => (typeof v === 'string' ? v.replace(ABS_PATH, '<路径>').slice(0, limit) : '');
const finiteOr = (v) => (Number.isFinite(v) ? v : null);

function fail(code, message, details = null) {
  throw Object.assign(new PhotoLoopError(code, message, { details }), { code });
}

function failSession(code, message, { status = 409, details = null } = {}) {
  throw new SessionError(code, message, { status, details });
}

// ---------------------------------------------------------------------------
// review-global-assembly：只读全局装配候选复核执行器（contract C 第三步）
// ---------------------------------------------------------------------------

/** 严格参数白名单；任何多余键、路径或越界值都在这里被拒掉。 */
export function parseGlobalReviewParams(params) {
  if (!isRecord(params)) fail('invalid-global-params', '全局复核参数必须是 JSON 对象');
  const allowed = new Set(['mode', 'maxTrials', 'partNumbers']);
  const foreign = Object.keys(params).filter((k) => !allowed.has(k));
  if (foreign.length) {
    fail('invalid-global-params', `全局复核不接受这些参数：${foreign.slice(0, 8).map((k) => cleanText(k, 32)).join('、')}`);
  }
  const mode = params.mode === undefined ? 'photo' : params.mode;
  if (!GLOBAL_MODES.has(mode)) fail('invalid-global-params', 'mode 只能是 bom 或 photo');
  let maxTrials = GLOBAL_MAX_TRIALS.default;
  if (params.maxTrials !== undefined) {
    const v = params.maxTrials;
    if (!Number.isInteger(v) || v < GLOBAL_MAX_TRIALS.min || v > GLOBAL_MAX_TRIALS.max) {
      fail('invalid-global-params', `maxTrials 必须是 ${GLOBAL_MAX_TRIALS.min}..${GLOBAL_MAX_TRIALS.max} 的整数`);
    }
    maxTrials = v;
  }
  const out = { mode, maxTrials };
  if (params.partNumbers !== undefined) {
    if (mode !== 'bom') fail('invalid-global-params', 'partNumbers 只能与 mode:"bom" 一起使用');
    const list = params.partNumbers;
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_PART_NUMBERS
      || list.some((x) => typeof x !== 'string' || !GLOBAL_PART_NO_RE.test(x))
      || new Set(list).size !== list.length) {
      fail('invalid-global-params', `partNumbers 必须是 1..${MAX_PART_NUMBERS} 个不重复的合法零件号`);
    }
    out.partNumbers = [...list];
  }
  return out;
}

/** 会话照片清单路径（与 session-retake / session-part-review 同口径）。 */
function manifestPath(ctx) {
  for (const rel of ['loop/photos.json', 'photos.json']) {
    const file = path.join(ctx.paths.sessionDir, rel);
    try { if (fs.statSync(file).isFile()) return file; } catch { /* try next */ }
  }
  return null;
}

const sha256BytesLocal = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function loadModel(ctx) {
  let buf;
  try { buf = fs.readFileSync(ctx.paths.modelFile); } catch {
    fail('model-missing', '会话里还没有模型，无法做全局装配复核；请先写入模型初稿。');
  }
  let model;
  try { model = JSON.parse(buf.toString('utf8')); } catch {
    fail('model-unparseable', '会话模型不是合法 JSON，全局复核已停止。');
  }
  if (!isRecord(model) || !Array.isArray(model.parts) || !model.parts.length) {
    fail('model-invalid', '会话模型没有零件数组，全局复核已停止。');
  }
  return { model, modelSha256: sha256BytesLocal(buf) };
}

/** 只读装载并校验清单：整机机位必须实测、原图摘要必须一致；绝不改写清单。 */
function loadPhotoSet(ctx) {
  const manifestFile = manifestPath(ctx);
  if (!manifestFile) fail('manifest-missing', '会话里没有照片清单，无法做全局装配复核。');
  let parsed;
  try { parsed = readJsonFile(manifestFile); } catch {
    fail('manifest-unreadable', '照片清单无法解析，全局复核已停止。');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.photos) || !parsed.photos.length) {
    fail('manifest-empty', '照片清单为空，全局复核已停止。');
  }
  const photoSet = { ...parsed, photos: [] };
  let fullViews = 0;
  for (const photo of parsed.photos) {
    if (!isRecord(photo) || typeof photo.file !== 'string' || !photo.file) {
      fail('manifest-photo-invalid', '清单中有照片缺少合法文件名；全局复核已停止。');
    }
    const local = ['detail', 'interior', 'module'].includes(photo?.kind) || photo?.state === 'open' || photo?.state === 'half';
    if (!local) {
      if (![photo.azimuth, photo.elevation, photo.roll].every(Number.isFinite)
        || photo.poseSource === 'assumed' || photo.poseConfidence === 'assumed') {
        fail('manifest-uncalibrated', '清单中的整机照片尚未完成真实机位标定；全局复核拒绝假标定输入。');
      }
      fullViews += 1;
    }
    let buf;
    try {
      const abs = path.join(ctx.paths.photosDir, photo.file);
      if (!fs.statSync(abs).isFile()) throw new Error('not-file');
      buf = fs.readFileSync(abs);
    } catch {
      fail('manifest-photo-missing', '清单指向的原始照片不在会话目录中；全局复核已停止。');
    }
    const digest = sha256BytesLocal(buf);
    if (typeof photo.sha256 === 'string' && !HEX64_LOWER.test(photo.sha256)) {
      fail('manifest-photo-hash-invalid', '清单中的照片 SHA-256 非法；全局复核已停止。');
    }
    if (HEX64_LOWER.test(String(photo.sha256)) && photo.sha256.toLowerCase() !== digest) {
      fail('manifest-photo-hash-mismatch', '清单中的照片与当前原始文件不一致；全局复核已停止。');
    }
    photoSet.photos.push({ ...photo, sha256: digest });
  }
  if (!fullViews) fail('manifest-view-missing', '清单里没有完成真实机位标定的整机照片；detail/interior 不能替代整机机位。');
  return photoSet;
}

const ROW_FIELDS = Object.freeze([
  'id', 'posScore', 'connScore', 'total', 'support', 'tier',
  'physicalValid', 'components', 'snapContacts', 'unsupportedContacts', 'eliminated',
]);

function sanitizeChanges(changes) {
  if (!Array.isArray(changes)) return [];
  return changes.slice(0, MAX_CHANGES).map((c) => {
    if (!isRecord(c)) return null;
    return {
      partId: cleanText(c.partId, 64) || null,
      part: cleanText(c.part, 32) || null,
      at: Array.isArray(c.at) && c.at.length === 3 ? c.at.map(finiteOr) : null,
      rot: finiteOr(c.rot),
      up: cleanText(c.up, 8) || '+y',
      snot: Number.isInteger(c.snot) ? c.snot : null,
      color: Number.isInteger(c.color) ? c.color : null,
    };
  }).filter(Boolean);
}

/**
 * 结果安全网：无论 solver（或注入替身）返回什么，任务结果只暴露有界白名单字段；
 * identityAccepted 强制 false、applied 强制 0、字符串一律路径清洗。
 */
function sanitizeGlobalResult(shell) {
  const rows = Array.isArray(shell?.rows) ? shell.rows.slice(0, MAX_ROWS).map((row) => {
    if (!isRecord(row)) return null;
    const out = {};
    for (const key of ROW_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(row, key)) continue;
      const v = row[key];
      out[key] = typeof v === 'string' ? cleanText(v) : (v === null || ['number', 'boolean'].includes(typeof v) ? v : null);
    }
    return out;
  }).filter(Boolean) : [];
  const hyps = Array.isArray(shell?.hypotheses) ? shell.hypotheses : [];
  const bestRaw = typeof shell?.bestId === 'string' ? hyps.find((h) => isRecord(h) && h.id === shell.bestId) : null;
  const best = isRecord(bestRaw) ? {
    id: cleanText(bestRaw.id, 64) || null,
    kind: cleanText(bestRaw.kind, 32) || null,
    subkind: cleanText(bestRaw.subkind, 32) || null,
    isCombo: bestRaw.isCombo === true,
    changedParts: Array.isArray(bestRaw.changedParts)
      ? bestRaw.changedParts.slice(0, 8).map((x) => cleanText(x, 64)).filter(Boolean)
      : [],
    changes: sanitizeChanges(bestRaw.changes),
  } : null;
  return {
    ok: shell?.ok === true,
    format: typeof shell?.format === 'string' ? shell.format : GLOBAL_REVIEW_FORMAT,
    decision: SOLVER_DECISIONS.has(shell?.decision) ? shell.decision : 'insufficient',
    bestId: typeof shell?.bestId === 'string' ? cleanText(shell.bestId, 64) || null : null,
    truncated: shell?.truncated === true,
    hypothesisCount: hyps.length,
    best,
    rows,
    errorCount: Array.isArray(shell?.errors) ? shell.errors.length : 0,
    warningCount: Array.isArray(shell?.warnings) ? shell.warnings.length : 0,
    limitations: Array.isArray(shell?.limitations)
      ? shell.limitations.slice(0, 8).map((x) => cleanText(x)).filter(Boolean)
      : [],
    // Phase 52 合同：任何报告都不得声明身份已接受或有任何自动应用。
    identityAccepted: false,
    applied: 0,
  };
}

/**
 * 建立只读全局装配复核执行器。
 * `solve` / `loadContexts` / `catalogLoader` 仅测试注入；缺省走生产实现
 * （solve-global-assembly + loadFreshCorrectionContext，每次任务重新取新鲜 contexts）。
 */
export function createGlobalAssemblyReviewExecutor({ solve = null, loadContexts = null, catalogLoader = null } = {}) {
  return async function reviewGlobalAssemblyExecutor(ctx) {
    if (!ctx || !ctx.store || !ctx.paths || !ctx.task) fail('invalid-context', '执行器上下文不完整');
    if (ctx.task.sessionId && ctx.task.sessionId !== ctx.sessionId) fail('session-mismatch', '任务与当前会话不一致');
    const parsed = parseGlobalReviewParams(ctx.params);
    assertInputVersion(ctx, { sessionId: ctx.sessionId });

    const { model, modelSha256 } = loadModel(ctx);
    const photoSet = loadPhotoSet(ctx);
    let catalog;
    try {
      catalog = typeof catalogLoader === 'function' ? await catalogLoader(ctx.paths.root) : loadCatalog(ctx.paths.root);
    } catch {
      fail('catalog-unavailable', '零件目录无法读取，全局复核已停止。');
    }

    // 合同 C：登记/复核后绝不能复用旧 contexts —— 每次执行都重新取新鲜登记上下文。
    const sink = { errors: [], warnings: [], seen: new Set(), stats: { repeatedIssues: 0, stages: {}, skipped: {} }, views: [] };
    let loaded = null;
    try {
      const loadFn = typeof loadContexts === 'function'
        ? loadContexts
        : (await import('../src/core/repair/suggest-corrections.js')).loadFreshCorrectionContext;
      if (typeof loadFn !== 'function') fail('context-unavailable', '新鲜上下文组件不可用，全局复核失败关闭');
      loaded = await loadFn(model, photoSet, catalog, { dir: ctx.paths.photosDir, modelSha256 }, sink);
    } catch (err) {
      fail('context-load-failed', '新鲜登记上下文加载失败，全局复核失败关闭', { detail: cleanText(String(err?.message || err)) });
    }
    if (!loaded || !Array.isArray(loaded.contexts) || !loaded.contexts.length) {
      fail('contexts-empty', '没有已登记视角上下文，全局复核失败关闭', { warnings: sink.warnings.length });
    }

    let solveFn = typeof solve === 'function' ? solve : null;
    if (!solveFn) {
      try { solveFn = (await import('../src/core/repair/solve-global-assembly.js')).solveGlobalAssembly; } catch { solveFn = null; }
    }
    if (typeof solveFn !== 'function') fail('solver-unavailable', '全局装配求解器不可用，全局复核失败关闭');
    let shell = null;
    try {
      shell = await solveFn(model, catalog, loaded.contexts, {
        mode: parsed.mode,
        maxTrials: parsed.maxTrials,
        ...(parsed.partNumbers ? { partNumbers: parsed.partNumbers } : {}),
        ...(loaded.review ? { review: loaded.review } : {}),
      });
    } catch (err) {
      fail('solver-failed', '全局装配求解器执行失败', { detail: cleanText(String(err?.message || err)) });
    }

    // 长任务期间模型/照片一旦变化，这份候选立刻作废，绝不写成成功。
    assertInputVersion(ctx, { sessionId: ctx.sessionId });
    return { ok: true, stage: GLOBAL_REVIEW_KIND, ...sanitizeGlobalResult(shell) };
  };
}

/**
 * 固定白名单执行器映射：恰好 3 个 kind、严格顺序由 CYCLE_SEQUENCE 声明。
 * `retake` / `partReview` / `globalReview` 仅测试注入；缺省用真实执行器。
 */
export function createCycleExecutors({ retake, partReview, globalReview } = {}) {
  return {
    [RETAKE_KIND]: typeof retake === 'function' ? retake : createRetakeExecutor(),
    [PART_REVIEW_KIND]: typeof partReview === 'function' ? partReview : createPartReviewExecutor(),
    [GLOBAL_REVIEW_KIND]: typeof globalReview === 'function' ? globalReview : createGlobalAssemblyReviewExecutor(),
  };
}

// ---------------------------------------------------------------------------
// 编排器：严格顺序 advance / 显式恢复入队 / append-only 确认
// ---------------------------------------------------------------------------

const DECISIONS_FILE_REL = path.join('cycle', 'decisions.ndjson');
const stepByKey = new Map(CYCLE_SEQUENCE.map((kind, index) => [kind, index]));

function versionTupleOf(versions) {
  return {
    modelSha: versions.model.sha ?? null,
    modelN: versions.model.n,
    photoHash: versions.photos.hash,
    photoVersion: versions.photos.version,
  };
}

function shaMatchesCurrent(task, versionsTuple) {
  return task.inputVersion.modelSha === (versionsTuple.modelSha ?? null)
    && task.inputVersion.photoHash === versionsTuple.photoHash;
}

/**
 * 建立循环编排器（薄适配器：只调用 createTaskManager 已有的 enqueue/listTasks API）。
 * @param {object} input
 * @param {ReturnType<import('../src/core/session-tasks.js').createTaskManager>} input.tasks 任务管理器（执行器需来自 createCycleExecutors）
 * @param {ReturnType<import('../src/core/session-store.js').createSessionStore>} input.store 会话存储（版本/纠正/分辨率）
 * @param {() => string} [input.now]
 * @param {Console} [input.log]
 */
export function createCycleOrchestrator({ tasks, store, now = () => new Date().toISOString(), log = console } = {}) {
  if (!tasks || typeof tasks.enqueue !== 'function' || typeof tasks.listTasks !== 'function') {
    failSession('invalid-tasks', 'createCycleOrchestrator 需要 createTaskManager() 的返回值', { status: 400 });
  }
  if (!store || !store.paths || typeof store.getVersions !== 'function') {
    failSession('invalid-store', 'createCycleOrchestrator 需要 createSessionStore() 的返回值', { status: 400 });
  }
  const decisionsFile = path.join(store.paths.sessionDir, DECISIONS_FILE_REL);
  const decisionsLockFile = path.join(store.paths.sessionDir, 'cycle', '.decisions.lock');

  /** 重新读取 `/api/info` 语义的当前版本（store 内部 refreshLight，绝不使用缓存快照）。 */
  function freshVersions() {
    return versionTupleOf(store.getVersions());
  }

  function latestOf(kind) {
    const list = tasks.listTasks({ kind });
    return list.length ? list[list.length - 1] : null;
  }

  function chainIds() {
    const out = {};
    for (const kind of CYCLE_SEQUENCE) out[kind] = latestOf(kind)?.id ?? null;
    return out;
  }

  function blocked(step, task, code, reason) {
    return {
      step,
      taskId: task?.id ?? null,
      taskStatus: task?.status ?? null,
      code,
      reason,
      recovery: `显式调用 enqueueStep("${step}", { idempotencyKey: "<新键>" }) 恢复；本编排器不会自动重试`,
    };
  }

  /** 某一步的「本轮」任务：step 0 恒以最新任务为锚；之后各步必须晚于上一步的完成时间。 */
  function isCurrentRound(task, prevTask) {
    if (!task) return false;
    if (!prevTask) return true;
    return typeof task.createdAt === 'string' && typeof prevTask.endedAt === 'string'
      && task.createdAt >= prevTask.endedAt;
  }

  function assertPrerequisites(step, versions) {
    const index = stepByKey.get(step);
    for (let j = 0; j < index; j += 1) {
      const prevKind = CYCLE_SEQUENCE[j];
      const prev = latestOf(prevKind);
      if (!prev) {
        failSession('cycle-prerequisite-missing', `严格顺序：必须先完成 ${prevKind} 才能入队 ${step}`, {
          status: 409, details: { step, prerequisite: prevKind },
        });
      }
      if (ACTIVE_STATUSES.has(prev.status)) {
        failSession('cycle-prerequisite-active', `严格顺序：${prevKind} 仍在 ${prev.status}，不能入队 ${step}`, {
          status: 409, details: { step, prerequisite: prevKind, taskId: prev.id, status: prev.status },
        });
      }
      if (prev.status !== 'ok') {
        failSession('cycle-prerequisite-not-ok', `严格顺序：${prevKind} 当前 ${prev.status}（非 ok），不能入队 ${step}`, {
          status: 409, details: { step, prerequisite: prevKind, taskId: prev.id, status: prev.status },
        });
      }
      if (!shaMatchesCurrent(prev, versions)) {
        failSession('cycle-prerequisite-stale', `${prevKind} 的输入版本已不匹配当前会话版本；请先显式恢复 ${prevKind}`, {
          status: 409, details: { step, prerequisite: prevKind, taskId: prev.id },
        });
      }
    }
  }

  const PARAM_PARSERS = new Map([
    [RETAKE_KIND, parseRetakeParams],
    [PART_REVIEW_KIND, parsePartReviewParams],
    [GLOBAL_REVIEW_KIND, parseGlobalReviewParams],
  ]);

  /**
   * 显式入队一步（入口 / 恢复共用）。参数白名单、严格顺序前置、expect 版本一致性都在这里把关。
   * @param {string} step CYCLE_SEQUENCE 中的 kind
   * @param {object} input
   * @param {string} input.idempotencyKey 必填；相同键幂等返回既有任务
   * @param {object} [input.params] 该步的白名单参数；缺省用最保守默认（retake 无默认，必填）
   * @param {{modelSha?:string, photoHash?:string}} [input.expect] 缺省=当前会话版本
   * @param {string[]} [input.correctionKeys] 透传给任务（不存在 → 404）
   */
  function enqueueStep(step, input = {}) {
    if (!CYCLE_KINDS.has(step)) {
      failSession('invalid-step', `step 必须是固定白名单之一：${CYCLE_SEQUENCE.join(' -> ')}`, {
        status: 400, details: { step, whitelist: [...CYCLE_SEQUENCE] },
      });
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      failSession('bad-request', '入队参数必须是 JSON 对象', { status: 400 });
    }
    if (typeof input.idempotencyKey !== 'string' || !IDEM_RE.test(input.idempotencyKey)) {
      failSession('invalid-idempotency-key', '循环入队必须提供 idempotencyKey（字母数字与 . _ : -，1–128 字符）', { status: 400 });
    }
    // 参数白名单先行：非法参数绝不落成任务，也无论当前循环处于什么状态都直接 400。
    const parser = PARAM_PARSERS.get(step);
    const params = input.params === undefined ? {} : input.params;
    const validated = parser(params);
    const versions = freshVersions();
    assertPrerequisites(step, versions);
    const own = latestOf(step);
    if (own && ACTIVE_STATUSES.has(own.status) && own.idempotencyKey !== input.idempotencyKey) {
      failSession('step-active', `${step} 已有任务 ${own.id} 处于 ${own.status}；相同 idempotencyKey 才会幂等合并`, {
        status: 409, details: { step, taskId: own.id, status: own.status },
      });
    }
    let correctionKeys = [];
    if (input.correctionKeys !== undefined && input.correctionKeys !== null) {
      if (!Array.isArray(input.correctionKeys) || input.correctionKeys.length > MAX_CORRECTION_KEYS
        || input.correctionKeys.some((k) => typeof k !== 'string' || !k)) {
        failSession('invalid-correction-keys', `correctionKeys 必须是 1..${MAX_CORRECTION_KEYS} 个非空字符串`, { status: 400 });
      }
      correctionKeys = [...input.correctionKeys];
    }
    const expect = input.expect === undefined
      ? { modelSha: versions.modelSha, photoHash: versions.photoHash }
      : input.expect;
    const out = tasks.enqueue({
      kind: step,
      params: validated,
      expect,
      idempotencyKey: input.idempotencyKey,
      ...(correctionKeys.length ? { correctionKeys } : {}),
    });
    return { step, ...out };
  }

  /** 派生的幂等键：同一步、同一前置任务只入队一次 —— advance() 天然可重入。 */
  function derivedKey(step, prevTaskId) {
    return `cycle:${step}:${prevTaskId}`;
  }

  function parseDecisionRows() {
    let text = null;
    try { text = fs.readFileSync(decisionsFile, 'utf8'); } catch { return []; }
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* 尾部半行：保守跳过，不算已决策 */ }
    }
    return rows;
  }

  function decisionFor(taskId) {
    const rows = parseDecisionRows().filter((r) => r && r.taskId === taskId);
    if (!rows.length) return null;
    return rows.reduce((a, b) => ((b.seq ?? 0) >= (a.seq ?? 0) ? b : a), rows[0]);
  }

  function readProtectedState() {
    const g = latestOf(GLOBAL_REVIEW_KIND);
    return { global: g, versions: freshVersions(), decision: g ? decisionFor(g.id) : null };
  }

  function stateForGlobal(globalTask, versions, decision) {
    if (!shaMatchesCurrent(globalTask, versions)) {
      return { state: 'stale', blocked: blocked(GLOBAL_REVIEW_KIND, globalTask, 'version-drift', '全局复核完成后的模型/照片版本已变化，候选与旧确认全部失效') };
    }
    if (decision?.decision === 'confirmed') return { state: 'confirmed', blocked: null };
    if (decision?.decision === 'rejected') return { state: 'rejected', blocked: null };
    return { state: 'needs-confirmation', blocked: null };
  }

  /**
   * 推进循环：严格按 retake -> part-review -> global 逐级检查，只在上一任务 ok 且版本
   * 仍匹配时入队下一任务；登记成功后以**刚刚重读的**当前版本作为下一任务的 expect。
   * 失败/stale/interrupted/cancelled 一律不自动重试，只返回 blocked 与恢复提示。
   * @param {object} [opts]
   * @param {'auto'|'plan'} [opts.mode] auto=允许入队（默认）；plan=只读推导，不写任何任务
   */
  function advance({ mode = 'auto' } = {}) {
    if (!['auto', 'plan'].includes(mode)) {
      failSession('invalid-mode', 'advance mode 只能是 auto 或 plan', { status: 400 });
    }
    const versions = freshVersions();
    const base = { at: now(), mode, versions, chain: chainIds(), enqueued: null, duplicate: false, next: null, blocked: null };

    // —— 第 1 步：补拍登记 ——
    const retake = latestOf(RETAKE_KIND);
    if (!retake) {
      const next = { step: RETAKE_KIND, params: null, idempotencyKey: null, expect: { modelSha: versions.modelSha, photoHash: versions.photoHash } };
      return { ...base, state: 'idle', next };
    }
    if (ACTIVE_STATUSES.has(retake.status)) return { ...base, state: 'retake-queued' };
    if (retake.status !== 'ok') {
      const code = retake.status === 'cancelled' ? 'interrupted' : retake.status;
      return { ...base, state: code, blocked: blocked(RETAKE_KIND, retake, retake.status, `补拍登记任务 ${retake.status}，不自动重试`) };
    }
    // 登记 ok：版本仍匹配才允许进入复核；不匹配 → 整轮 stale（恢复 = 显式重入队补拍）。
    if (!shaMatchesCurrent(retake, versions)) {
      return { ...base, state: 'stale', blocked: blocked(RETAKE_KIND, retake, 'version-drift', '补拍登记后的模型/照片版本已变化；请显式重新入队补拍') };
    }

    // —— 第 2 步：零件复核（入队前刚刚重读过当前版本，expect = 重读值）——
    const partReview = latestOf(PART_REVIEW_KIND);
    const partCurrent = isCurrentRound(partReview, retake);
    if (!partReview || !partCurrent) {
      const expect = { modelSha: versions.modelSha, photoHash: versions.photoHash };
      if (mode === 'plan') {
        return { ...base, state: 'retake-registered', next: { step: PART_REVIEW_KIND, params: { autoTargets: true }, idempotencyKey: derivedKey(PART_REVIEW_KIND, retake.id), expect } };
      }
      try {
        const out = enqueueStep(PART_REVIEW_KIND, {
          idempotencyKey: derivedKey(PART_REVIEW_KIND, retake.id),
          params: { autoTargets: true },
          expect,
        });
        return { ...base, chain: chainIds(), state: 'recompute-queued', enqueued: out.task, duplicate: out.duplicate };
      } catch (err) {
        if (err?.code === 'version-conflict') {
          return { ...base, state: 'stale', blocked: blocked(PART_REVIEW_KIND, retake, 'version-conflict', '入队前当前版本再次变化；请显式恢复') };
        }
        throw err;
      }
    }
    if (ACTIVE_STATUSES.has(partReview.status)) return { ...base, state: 'recompute-queued' };
    if (partReview.status !== 'ok') {
      const code = partReview.status === 'cancelled' ? 'interrupted' : partReview.status;
      return { ...base, state: code, blocked: blocked(PART_REVIEW_KIND, partReview, partReview.status, `零件复核任务 ${partReview.status}，不自动重试`) };
    }
    if (!shaMatchesCurrent(partReview, versions)) {
      return { ...base, state: 'stale', blocked: blocked(PART_REVIEW_KIND, partReview, 'version-drift', '零件复核完成后的模型/照片版本已变化') };
    }

    // —— 第 3 步：全局装配候选复核 ——
    const global = latestOf(GLOBAL_REVIEW_KIND);
    const globalCurrent = isCurrentRound(global, partReview);
    if (!global || !globalCurrent) {
      const expect = { modelSha: versions.modelSha, photoHash: versions.photoHash };
      if (mode === 'plan') {
        return { ...base, state: 'recomputed', next: { step: GLOBAL_REVIEW_KIND, params: {}, idempotencyKey: derivedKey(GLOBAL_REVIEW_KIND, partReview.id), expect } };
      }
      try {
        const out = enqueueStep(GLOBAL_REVIEW_KIND, {
          idempotencyKey: derivedKey(GLOBAL_REVIEW_KIND, partReview.id),
          params: {},
          expect,
        });
        return { ...base, chain: chainIds(), state: 'recompute-queued', enqueued: out.task, duplicate: out.duplicate };
      } catch (err) {
        if (err?.code === 'version-conflict') {
          return { ...base, state: 'stale', blocked: blocked(GLOBAL_REVIEW_KIND, partReview, 'version-conflict', '入队前当前版本再次变化；请显式恢复') };
        }
        throw err;
      }
    }
    if (ACTIVE_STATUSES.has(global.status)) return { ...base, state: 'recompute-queued' };
    if (global.status !== 'ok') {
      const code = global.status === 'cancelled' ? 'interrupted' : global.status;
      return { ...base, state: code, blocked: blocked(GLOBAL_REVIEW_KIND, global, global.status, `全局复核任务 ${global.status}，不自动重试`) };
    }
    const decision = decisionFor(global.id);
    const tail = stateForGlobal(global, versions, decision);
    return { ...base, ...tail, decision: decision ?? null };
  }

  /**
   * 用户确认/拒绝：只写 append-only cycle 决策行 + 可选 corrections.resolution 行；绝不写模型。
   * 仅允许对**最新**的 review-global-assembly 任务、其状态为 ok、且其输入版本仍与当前会话
   * 版本一致（拒绝跨版本确认）时写入。同一任务只允许一条决策：完全相同 → 幂等 duplicate；
   * 不同 decision/note → 409 already-decided。
   * @param {object} input
   * @param {'confirmed'|'rejected'} input.decision
   * @param {string} input.taskId 必须是最新全局复核任务 id
   * @param {string} [input.note] ≤500 字符，路径自动清洗
   * @param {string} [input.by]
   * @param {string[]} [input.correctionKeys] 同时写 corrections.resolution（applied/rejected）
   */
  function recordDecision(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      failSession('bad-request', '决策请求必须是 JSON 对象', { status: 400 });
    }
    if (!CYCLE_DECISIONS.has(input.decision)) {
      failSession('invalid-decision', 'decision 只能是 confirmed 或 rejected', { status: 400, details: { decision: input.decision ?? null } });
    }
    const { global, versions } = readProtectedState();
    if (!global || typeof input.taskId !== 'string' || global.id !== input.taskId) {
      failSession('decision-not-allowed', '只能对最新的 review-global-assembly 任务写确认/拒绝', {
        status: 409, details: { taskId: input.taskId ?? null, latestGlobalTaskId: global?.id ?? null },
      });
    }
    if (global.status !== 'ok') {
      failSession('decision-not-allowed', `全局复核任务当前 ${global.status}，尚未产生可确认候选`, {
        status: 409, details: { taskId: global.id, status: global.status },
      });
    }
    if (!shaMatchesCurrent(global, versions)) {
      failSession('version-conflict', '全局复核的输入版本已不匹配当前会话版本；旧候选不能被确认（拒绝跨版本确认）', {
        status: 409,
        details: { taskId: global.id, expected: global.inputVersion, current: versions },
      });
    }
    const note = input.note === undefined || input.note === null ? null : cleanText(String(input.note), MAX_NOTE);
    const by = input.by === undefined || input.by === null ? 'user' : cleanText(String(input.by), MAX_BY) || 'user';
    let correctionKeys = [];
    if (input.correctionKeys !== undefined && input.correctionKeys !== null) {
      if (!Array.isArray(input.correctionKeys) || input.correctionKeys.length > MAX_CORRECTION_KEYS
        || input.correctionKeys.some((k) => typeof k !== 'string' || !k)) {
        failSession('invalid-correction-keys', `correctionKeys 必须是 1..${MAX_CORRECTION_KEYS} 个非空字符串`, { status: 400 });
      }
      correctionKeys = [...new Set(input.correctionKeys)];
      // 提前校验存在性（store 会 404）；注意这发生在任何写入之前。
      store.assertCorrectionKeys(correctionKeys);
    }

    const decisionKey = stableHash({
      session: store.sessionId, decision: input.decision, taskId: global.id, note,
    }).slice(0, 24);

    const outcome = withFileLock(decisionsLockFile, () => {
      fs.mkdirSync(path.dirname(decisionsFile), { recursive: true });
      const allRows = parseDecisionRows();
      const rows = allRows.filter((r) => r && r.taskId === global.id);
      if (rows.length) {
        const existing = rows.reduce((a, b) => ((b.seq ?? 0) >= (a.seq ?? 0) ? b : a), rows[0]);
        if (existing.decision === input.decision && (existing.note ?? null) === note && existing.decisionKey === decisionKey) {
          return { duplicate: true, row: existing };
        }
        failSession('already-decided', `任务 ${global.id} 已有决策（${existing.decision}）；append-only 审计不允许改写，如需重开请先显式恢复新一轮复核`, {
          status: 409, details: { taskId: global.id, existing: { decision: existing.decision, at: existing.at } },
        });
      }
      const seq = allRows.reduce((m, r) => Math.max(m, r.seq ?? 0), 0) + 1;
      const row = {
        at: now(),
        seq,
        session: store.sessionId,
        kind: GLOBAL_REVIEW_KIND,
        decision: input.decision,
        taskId: global.id,
        modelShaBefore: global.inputVersion.modelSha,
        modelShaAfter: versions.modelSha,
        photoHashBefore: global.inputVersion.photoHash,
        photoHashAfter: versions.photoHash,
        note,
        by,
        correctionKeys,
        decisionKey,
      };
      appendJsonLine(decisionsFile, row);
      return { duplicate: false, row };
    });

    // 决策行落盘后，再补写可选的纠正处理结果（append-only；resolutionKey 幂等）。
    const resolutions = [];
    if (!outcome.duplicate) {
      for (const correctionKey of correctionKeys) {
        try {
          const out = store.recordCorrectionResolution({
            correctionKey,
            status: input.decision === 'confirmed' ? 'applied' : 'rejected',
            by,
            note: note ?? null,
            taskId: global.id,
            modelShaBefore: global.inputVersion.modelSha,
            modelShaAfter: versions.modelSha,
          });
          resolutions.push(out.row);
        } catch (err) {
          log?.warn?.(`[session-cycle] 纠正处理结果写入失败：${correctionKey} ${err?.message || err}`);
        }
      }
    }
    return { ok: true, duplicate: outcome.duplicate === true, decision: outcome.row, resolutions };
  }

  /** 只读循环状态（UI/报表用）：等价 advance({mode:'plan'})，但附上当前决策。 */
  function cycleStatus() {
    const out = advance({ mode: 'plan' });
    const global = latestOf(GLOBAL_REVIEW_KIND);
    return { ...out, decision: global ? decisionFor(global.id) : null };
  }

  return {
    sequence: [...CYCLE_SEQUENCE],
    enqueueStep,
    advance,
    cycleStatus,
    recordDecision,
    decisionsFile: store.paths.sessionDir ? path.join(store.paths.sessionDir, DECISIONS_FILE_REL) : null,
    freshVersions,
  };
}

export default { CYCLE_SEQUENCE, CYCLE_KINDS, createCycleExecutors, createGlobalAssemblyReviewExecutor, createCycleOrchestrator, parseGlobalReviewParams };
