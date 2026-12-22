/**
 * @fileoverview Phase 47 C：补拍增量的**只读诊断复核**（`compareRetakeEvidence`）。
 *
 * 这是诊断模块，不是主路径 E 的最终建议器：同一模型、同一批冻结候选，使用生产
 * `rankStructure` 对「剔除声明补拍 id 的原视角集合」与「原视角 + 补拍视角」分别评分，
 * 用真实补拍帧在固定原登记相机/取景框下产生的票数与像素差判断是否**实测**区分了原先
 * 的竞争对。任何提升都只是观测，不确认身份、不写回模型/照片/锁，也不产出 applied。
 *
 * 复用（不重写、不改语义）：
 *  · `structure-evidence.rankStructure`：唯一评分入口；前后两次调用都传同一批冻结候选，
 *    不重新配准、不重选机位、不给候选换框。
 *  · `STRUCTURE_EVIDENCE_THRESHOLDS`：沿用 minGroupDeltaMargin / minDiscriminativeGroups /
 *    minTotalDeltaMargin / minUniqueNetPixelsMargin 等歧义与像素门槛。
 *  · `STRUCTURE_CAMERA_LIMITS.minPairDiffPixels`：候选对的像素差门槛；相机模块只用来**选**
 *    补拍方向，本模块绝不把预测投影差当实测证据。
 *  · `CORRECTION_EVIDENCE_THRESHOLDS.viewSameDirectionDeg` 与 `viewDirection /
 *    directionAngleDeg`：按同一球面 ≤20° 规则复核重复 SHA、跨 0°、极点塌缩与桥接重复。
 *  · 每轮 `rankStructure` 的组号只是**局部编号**：跨轮只按组内原片 photoId 集合做语义对齐；
 *    只有不含任何原片、可用、未裁切/遮挡的独立组才能贡献增量，同组按 SHA/近方向去重，
 *    组内优势方向相反或支持/回退对撞时整组弃用；同组多视角按**一致的最小支持差**汇总，
 *    不按编号/清单顺序/哈希挑代表，逐张原始观测与 `contributing` 实际贡献分开披露。
 *    原片组内的像素差只作披露，不计入差异、
 *    组数、提升或结论。roll 缺失保持 null（registered-fit 与 declared 分开披露）。
 *
 * 交接给 E 的接口（E 是最终建议者，本模块不写回）：
 *  · `contexts` 必须是**一次** `loadFreshCorrectionContext` 得到的 `fresh.contexts`：
 *    `{frame,registration}[]`，原片与补拍片都在内，且只有 status==='registered' 的视角。
 *  · `retakeIds` 只能是补拍条目的 `frame.photoId`（即 E 从 fresh.contexts 里挑出的 id）；
 *    本模块按 id 剔除得到原视角集合。id 不在 contexts 中即错误关闭。
 *  · 基线候选由 E 用**原视角**通过主路径生成并冻结，原样传入 `hypotheses`；
 *    建议先调用 `diagnoseStructureCamera`，按其 `retakes[].az/el`（distinguishing===
 *    'predicted-fine-geometry' 的可区分建议）拍一张独立新视角，再经同一生产登记管线
 *    生成 context 后交给本模块做实测增量复核。
 *  · 返回的 `conclusion.resolved` 恒 false；`stats` 给出测量摘要，`candidates` 给同 id
 *    前后名次/证据/支持与回退变化，`pairs` 给竞争对的实测差异。E 必须结合主路径、
 *    截断/冲突/覆盖披露自行决定，不能把本模块输出直接当唯一建议。
 */
import { rankStructure, STRUCTURE_EVIDENCE_THRESHOLDS } from './structure-evidence.js';
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  isFiniteNum,
  isPlainObject,
} from '../repair/correction-evidence.js';
import { STRUCTURE_CAMERA_LIMITS } from './structure-camera.js';
import {
  directionAngleDeg,
  norm360,
  viewDirection,
} from './disambiguation-view-input.js';

export const RETAKE_EVIDENCE_FORMAT = 'brickkit-retake-evidence/1';
export const RETAKE_EVIDENCE_VERSION = '1.0';

/** 固定上界；调用方不可放宽。与生产 maxContexts / 主路径候选上限对齐。 */
export const RETAKE_EVIDENCE_LIMITS = Object.freeze({
  contexts: CORRECTION_EVIDENCE_THRESHOLDS.maxContexts,
  retakeIds: 16,
  hypotheses: 100,
  pairs: 12,
  retakeViews: 16,
  supportGroups: 8,
  issues: 24,
  text: 240,
});

export const RETAKE_EVIDENCE_LIMITATIONS = Object.freeze([
  '只读诊断：不重配准、不重取景、不修改候选/排名/模型/照片/锁，applied 恒 0、identityAccepted 恒 false，最终建议由主路径 E 决定。',
  '同一模型与冻结候选，仅按清单声明的 photoId 剔除/纳入视角；原视角必须逐字节未变（相机、变换、掩膜、归属指纹核对），否则失败关闭。',
  '重复视角按生产 SHA-256 与单位球面视向 ≤20° 归并（含 0/360 环绕、极点塌缩与经其它补拍桥接的重复），重复不产生新独立票；配准失败、降级、裁切、遮挡的补拍只作证据损失披露。',
  '竞争对的可分性只来自补拍帧在固定原登记相机下由生产 rankStructure 重算的真实票数与净像素差，且必须出自不含任何原片的可用独立组；相机模块的预测投影仅用于选择拍摄方向，绝不代替实测。',
  '每轮组号局部有效；跨轮按组内原片 photoId 集合对齐，不用组号集合差推断新增/丢失。同组多视角按一致的最小支持差保守汇总，冲突/未达门槛不增加鉴别票，逐张观测与实际贡献分开披露且不按命名挑代表。roll 缺失保持 null，已拟合与已声明分开；原视角列表与竞争对超上界均先全量统计再截取并披露遗漏。',
  '任何截断、候选省略、引擎切换、原反对票改动、支持丢失、新回退、共同改善、无新增独立视角、证据冲突或竞争对未全量检查都会阻止声称已区分；resolved 恒 false。',
  '输出有界、确定、脱敏：比较对、候选、视角、问题与文本均有固定上限并披露未检查范围；不含原始帧、掩膜、绝对时间戳或路径。',
]);

const LIMITS = RETAKE_EVIDENCE_LIMITS;
const TH = Object.freeze({
  ...STRUCTURE_EVIDENCE_THRESHOLDS,
  pairDiffPixels: STRUCTURE_CAMERA_LIMITS.minPairDiffPixels,
  sameDirectionDeg: CORRECTION_EVIDENCE_THRESHOLDS.viewSameDirectionDeg,
  angleEpsDeg: 1e-6,
});

/* ───────────────────────── small pure utilities ───────────────────────── */

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round2 = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};

function clipText(value, max = LIMITS.text) {
  const s = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function createSink() {
  const errors = [];
  const warnings = [];
  const errorSeen = new Set();
  const warningSeen = new Set();
  const push = (list, seen, code, msg) => {
    const c = clipText(code, 80) || 'issue';
    const m = clipText(msg);
    const key = `${c}\u0000${m}`;
    if (seen.has(key) || list.length >= LIMITS.issues) return;
    seen.add(key);
    list.push({ code: c, msg: m });
  };
  return {
    errors,
    warnings,
    error(code, msg) { push(errors, errorSeen, code, msg); },
    warn(code, msg) { push(warnings, warningSeen, code, msg); },
  };
}

function uniquePush(list, value, limit = LIMITS.issues) {
  const v = clipText(value, 80);
  if (v && !list.includes(v) && list.length < limit) list.push(v);
}

/** 32 位滚动摘要；只输出十六进制，不保留原始缓冲。 */
function hashView(view) {
  let h = 0x811c9dc5 >>> 0;
  if (view && ArrayBuffer.isView(view)) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    for (let i = 0; i < bytes.length; i += 1) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h.toString(16);
}

/**
 * 原视角不可变指纹：编号、SHA、声明/登记姿态、变换、尺寸、掩膜与归属的摘要。
 * 只用于核对前后两次评分使用的是同一视角，绝不进报告。
 */
function contextFingerprint(ctx) {
  const f = ctx.frame;
  const r = ctx.registration;
  const pose = isPlainObject(r.pose) ? r.pose : {};
  const tr = isPlainObject(r.transform) ? r.transform : {};
  return JSON.stringify([
    f.photoId, f.sha256, f.kind, f.w, f.h, f.az, f.el, f.roll,
    f.rollLocked === true, f.degraded === true,
    r.status, r.photoId, r.sha256, r.w, r.h,
    pose.az, pose.el, pose.roll,
    tr.scale, tr.dx, tr.dy, tr.roll,
    hashView(f.mask), hashView(r.owners),
  ]);
}

function poseOf(ctx) {
  const rp = ctx?.registration?.pose;
  const declaredRoll = isFiniteNum(ctx?.frame?.roll) ? ctx.frame.roll : null;
  const fittedRoll = isPlainObject(rp) && isFiniteNum(rp.roll) ? rp.roll : null;
  const az = isPlainObject(rp) && isFiniteNum(rp.az) ? rp.az
    : (isFiniteNum(ctx?.frame?.az) ? ctx.frame.az : 0);
  const el = isPlainObject(rp) && isFiniteNum(rp.el) ? rp.el
    : (isFiniteNum(ctx?.frame?.el) ? ctx.frame.el : 0);
  // 方向只由 az/el 决定；roll 缺失保持 null，不用 0 冒充实测。
  return {
    az: norm360(az),
    el,
    roll: fittedRoll !== null ? fittedRoll : declaredRoll,
    declaredRoll,
    fittedRoll,
    rollSource: fittedRoll !== null ? 'registered-fit'
      : (declaredRoll !== null ? 'declared' : 'unknown'),
  };
}

function makeUnionFind(n) {
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i += 1) parent[i] = i;
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) {
      const next = parent[x];
      parent[x] = r;
      x = next;
    }
    return r;
  };
  return { find, union(a, b) { const ra = find(a); const rb = find(b); if (ra !== rb) parent[rb] = ra; } };
}

function compactCounts(rank) {
  const stats = isPlainObject(rank?.stats) ? rank.stats : {};
  const num = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  return {
    verdict: typeof rank?.decision === 'string' ? rank.decision : 'insufficient',
    bestId: typeof rank?.bestId === 'string' ? rank.bestId : null,
    ranked: Array.isArray(rank?.ranked) ? rank.ranked.length : 0,
    usableViews: num(stats.usableViews),
    unusableViews: num(stats.unusableViews),
    independentGroups: num(stats.independentViewGroups),
    duplicateShaViews: num(stats.duplicateShaViews),
    hypothesesSkipped: num(stats.hypothesesSkipped),
    engine: typeof stats.engine === 'string' ? stats.engine : 'none',
    fineGeometryAvailable: stats.fineGeometryAvailable === true,
    truncated: rank?.truncated === true || stats.truncated === true,
  };
}

function rankFailure(sink, truncated = false, extra = {}) {
  return {
    format: RETAKE_EVIDENCE_FORMAT,
    version: RETAKE_EVIDENCE_VERSION,
    ok: false,
    errors: sink.errors.slice(0, LIMITS.issues),
    warnings: sink.warnings.slice(0, LIMITS.issues),
    stats: {
      truncated: truncated === true,
      contextsReceived: 0,
      originalViews: 0,
      retakeViews: 0,
      retakeIdsDeclared: 0,
      invalidRetakeIds: [],
      newRankGroups: [],
      newIndependentGroups: 0,
      originalViewsOmitted: 0,
      pairsCompared: 0,
      pairsUnchecked: 0,
      coverageLimited: false,
      evidenceLoss: [],
      before: compactCounts(null),
      after: compactCounts(null),
      ...extra,
    },
    originalViews: [],
    retakeViews: [],
    candidates: [],
    pairs: [],
    conclusion: {
      diagnosticOnly: true,
      resolved: false,
      status: 'blocked',
      reasons: ['invalid-input'],
    },
    limitations: [...RETAKE_EVIDENCE_LIMITATIONS],
    applied: 0,
    identityAccepted: false,
  };
}

/* ───────────────────────── duplicate / direction analysis ───────────────────────── */

function analyzeDuplicates(contexts, retakeSet) {
  const infos = contexts.map((ctx, index) => {
    const pose = poseOf(ctx);
    return {
      index,
      photoId: ctx.frame.photoId,
      sha256: typeof ctx.frame.sha256 === 'string' ? ctx.frame.sha256 : null,
      isRetake: retakeSet.has(ctx.frame.photoId),
      pose,
      direction: viewDirection(pose.az, pose.el),
      sameShaWith: [],
      nearWith: [],
      dedupGroup: null,
    };
  });
  const uf = makeUnionFind(infos.length);
  const crossZero = (a, b) => Math.abs(norm360(a.pose.az) - norm360(b.pose.az)) > 180;
  const polePair = (a, b) => Math.min(Math.abs(a.pose.el), Math.abs(b.pose.el)) >= 85;
  for (let i = 0; i < infos.length; i += 1) {
    for (let j = i + 1; j < infos.length; j += 1) {
      const a = infos[i];
      const b = infos[j];
      const sameSha = a.sha256 !== null && a.sha256 === b.sha256;
      const angle = directionAngleDeg(a.direction, b.direction);
      const near = angle <= TH.sameDirectionDeg + TH.angleEpsDeg;
      if (!sameSha && !near) continue;
      uf.union(i, j);
      if (sameSha) {
        a.sameShaWith.push(b.photoId);
        b.sameShaWith.push(a.photoId);
      }
      if (near) {
        const row = {
          photoId: b.photoId,
          angleDeg: round2(angle),
          crossZeroWrap: crossZero(a, b),
          poleCollapsed: polePair(a, b),
        };
        a.nearWith.push(row);
        b.nearWith.push({ ...row, photoId: a.photoId });
      }
    }
  }
  const rootGroups = new Map();
  let nextGroup = 1;
  for (let i = 0; i < infos.length; i += 1) {
    const root = uf.find(i);
    if (!rootGroups.has(root)) rootGroups.set(root, nextGroup++);
    infos[i].dedupGroup = rootGroups.get(root);
  }
  return { infos, uf };
}

function retakeDiagnosis(info, infos) {
  const directOriginals = new Set();
  for (const row of info.sameShaWith) {
    const other = infos.find((x) => x.photoId === row);
    if (other && !other.isRetake) directOriginals.add(row);
  }
  for (const row of info.nearWith) {
    const other = infos.find((x) => x.photoId === row.photoId);
    if (other && !other.isRetake) directOriginals.add(row.photoId);
  }
  const root = infos.find((x) => x.photoId === info.photoId);
  const groupOriginals = infos.filter((x) => x.dedupGroup === root.dedupGroup && !x.isRetake).map((x) => x.photoId);
  const bridged = directOriginals.size === 0 && groupOriginals.length > 0;
  return {
    photoId: info.photoId,
    dedupGroup: info.dedupGroup,
    pose: {
      az: round2(info.pose.az),
      el: round2(info.pose.el),
      roll: info.pose.roll === null ? null : round2(info.pose.roll),
      declaredRoll: info.pose.declaredRoll === null ? null : round2(info.pose.declaredRoll),
      fittedRoll: info.pose.fittedRoll === null ? null : round2(info.pose.fittedRoll),
      rollSource: info.pose.rollSource,
    },
    sameShaWith: info.sameShaWith.slice(0, LIMITS.retakeViews).sort(byString),
    nearDirectionWith: info.nearWith
      .slice()
      .sort((a, b) => a.angleDeg - b.angleDeg || byString(a.photoId, b.photoId))
      .slice(0, LIMITS.retakeViews),
    bridgedToOriginal: bridged,
    bridgedVia: bridged ? groupOriginals.slice(0, LIMITS.retakeViews).sort(byString) : [],
    newIndependentDirection: groupOriginals.length === 0,
  };
}

/* ───────────────────────── cross-round group alignment ───────────────────────── */

/**
 * rankStructure 每轮独立编号：组号只在本轮有效。用组内**原片 photoId 集合**做跨轮
 * 语义对齐；空集合表示该组不含任何原片，是本轮真正的新独立组。
 */
function groupMembership(rank, originalIds) {
  const byPhoto = new Map();
  const groupOriginals = new Map();
  for (const row of rank?.ranked || []) {
    for (const v of row.views || []) {
      if (typeof v.photoId !== 'string' || !Number.isInteger(v.independenceGroup)) continue;
      if (!byPhoto.has(v.photoId)) byPhoto.set(v.photoId, v.independenceGroup);
      if (!groupOriginals.has(v.independenceGroup)) groupOriginals.set(v.independenceGroup, new Set());
      if (originalIds.has(v.photoId)) groupOriginals.get(v.independenceGroup).add(v.photoId);
    }
  }
  const keyOf = (gid) => [...(groupOriginals.get(gid) || [])].sort(byString).join('\u0000');
  return { byPhoto, groupOriginals, keyOf };
}

function groupKeysFor(rows, membership) {
  const keys = new Set();
  for (const gid of rows || []) {
    if (Number.isInteger(gid) && membership.groupOriginals.has(gid)) keys.add(membership.keyOf(gid));
  }
  return keys;
}

/* ───────────────────────── main entry ───────────────────────── */

/**
 * 同步、只读的补拍增量诊断。失败关闭；永不写回、永不声称已解决。
 *
 * @param {object} model 基线模型（与冻结候选同源）
 * @param {object} catalog 生产目录
 * @param {Array<{frame:object,registration:object}>} contexts 原片+补拍一次载入的已登记上下文
 * @param {Array<object>} hypotheses E 冻结的候选（原样传入 rankStructure）
 * @param {{retakeIds:string[],truncated?:boolean}} options 清单声明的补拍 id 与上游截断标记
 */
export function compareRetakeEvidence(model, catalog, contexts, hypotheses, options = {}) {
  const sink = createSink();
  const opts = isPlainObject(options) ? options : {};
  const inputTruncated = opts.truncated === true;

  if (options !== undefined && options !== null && !isPlainObject(options)) {
    sink.error('invalid-options', 'options 必须是对象');
  }
  if (opts.truncated !== undefined && typeof opts.truncated !== 'boolean') {
    sink.error('invalid-options', 'options.truncated 必须是布尔值');
  }
  if (!Array.isArray(opts.retakeIds)) {
    sink.error('invalid-retake-ids', 'options.retakeIds 必须是 photoId 字符串数组');
  }
  if (!Array.isArray(contexts)) {
    sink.error('invalid-contexts', 'contexts 必须是 {frame,registration} 数组');
  } else if (contexts.length > LIMITS.contexts) {
    sink.error('contexts-budget-exceeded', `contexts 数量 ${contexts.length} 超出上限 ${LIMITS.contexts}`);
  }
  if (!Array.isArray(hypotheses)) {
    sink.error('invalid-hypotheses', 'hypotheses 必须是数组');
  } else if (hypotheses.length > LIMITS.hypotheses) {
    sink.error('hypotheses-budget-exceeded', `hypotheses 数量 ${hypotheses.length} 超出上限 ${LIMITS.hypotheses}`);
  }
  if (sink.errors.length) return rankFailure(sink, inputTruncated);

  const retakeIds = [];
  for (const raw of opts.retakeIds) {
    if (typeof raw !== 'string' || !raw.trim()) {
      sink.error('invalid-retake-id', 'retakeIds 必须是非空 photoId 字符串');
      continue;
    }
    const id = raw.trim();
    if (retakeIds.includes(id)) {
      sink.warn('duplicate-retake-id', `retakeIds 重复声明 ${id}，只按一次剔除`);
      continue;
    }
    if (retakeIds.length >= LIMITS.retakeIds) {
      sink.error('retake-ids-budget-exceeded', `retakeIds 数量超出上限 ${LIMITS.retakeIds}`);
      break;
    }
    retakeIds.push(id);
  }
  const seenHyp = new Set();
  for (const h of hypotheses) {
    const id = isPlainObject(h) && typeof h.id === 'string' ? h.id : null;
    if (!id) sink.error('invalid-hypothesis', 'hypotheses 每项必须是含非空 id 的对象');
    else if (seenHyp.has(id)) sink.error('duplicate-hypothesis-id', `候选 id 重复：${id}`);
    seenHyp.add(id);
  }
  if (sink.errors.length) return rankFailure(sink, inputTruncated);

  const retakeSet = new Set(retakeIds);
  const byPhotoId = new Map();
  for (let i = 0; i < contexts.length; i += 1) {
    const ctx = contexts[i];
    if (!isPlainObject(ctx) || !isPlainObject(ctx.frame) || !isPlainObject(ctx.registration)) {
      sink.error('invalid-context', `contexts[${i}] 必须是含 frame/registration 的对象`);
      continue;
    }
    const id = ctx.frame.photoId;
    if (typeof id !== 'string' || !id.trim()) {
      sink.error('invalid-photo-id', `contexts[${i}].frame.photoId 必须是非空字符串`);
      continue;
    }
    if (byPhotoId.has(id)) sink.error('duplicate-photo-id', `contexts 中 photoId 重复：${id}`);
    else byPhotoId.set(id, ctx);
  }
  const invalidIds = retakeIds.filter((id) => !byPhotoId.has(id));
  for (const id of invalidIds) sink.error('invalid-retake-id', `清单声明的补拍 id 不在 contexts 中：${id}`);
  if (sink.errors.length) {
    return rankFailure(sink, inputTruncated, { retakeIdsDeclared: retakeIds.length, invalidRetakeIds: invalidIds });
  }

  const originalContexts = contexts.filter((ctx) => !retakeSet.has(ctx.frame.photoId));
  const retakeContexts = contexts.filter((ctx) => retakeSet.has(ctx.frame.photoId));
  const originalIds = new Set(originalContexts.map((ctx) => ctx.frame.photoId));
  if (originalContexts.length === 0) {
    sink.warn('no-original-views', '剔除声明补拍后没有原视角，补拍前后无法建立可比基线');
  }
  if (retakeContexts.length === 0) {
    sink.warn('no-retake-contexts', '清单声明的补拍 id 没有对应的 context，无法复核增量');
  }

  // 原视角不可变核对：前后传入的是同一批 context 对象；指纹不一致即失败关闭。
  const beforeFingerprints = originalContexts.map(contextFingerprint);
  const afterOriginals = contexts.filter((ctx) => !retakeSet.has(ctx.frame.photoId));
  const originalsUnchanged = JSON.stringify(beforeFingerprints) === JSON.stringify(afterOriginals.map(contextFingerprint));
  if (!originalsUnchanged) {
    sink.error('original-viewpoint-altered', '补拍前后原视角的相机/变换/掩膜/归属指纹不一致');
    return rankFailure(sink, inputTruncated, { retakeIdsDeclared: retakeIds.length });
  }

  let beforeRank;
  let afterRank;
  try {
    beforeRank = rankStructure(model, catalog, originalContexts, hypotheses, { truncated: inputTruncated });
  } catch {
    sink.error('before-ranking-failed', '补拍前生产 rankStructure 执行失败');
  }
  try {
    afterRank = rankStructure(model, catalog, contexts, hypotheses, { truncated: inputTruncated });
  } catch {
    sink.error('after-ranking-failed', '补拍后生产 rankStructure 执行失败');
  }
  if (beforeRank?.ok !== true || afterRank?.ok !== true) {
    const detail = [
      beforeRank?.errors?.[0]?.code,
      afterRank?.errors?.[0]?.code,
    ].filter(Boolean).join('/');
    sink.error('ranking-stage-failed', `生产排名阶段失败${detail ? `（${detail}）` : ''}`);
    return rankFailure(sink, inputTruncated, { retakeIdsDeclared: retakeIds.length });
  }

  const beforeCounts = compactCounts(beforeRank);
  const afterCounts = compactCounts(afterRank);
  const blockers = new Set();
  const evidenceLoss = [];
  const warningsFromRanks = [...(beforeRank.warnings || []), ...(afterRank.warnings || [])];
  for (const w of warningsFromRanks.slice(0, LIMITS.issues)) {
    if (['candidate-geometry-unavailable', 'ranking-partial', 'budget-exceeded', 'coverage-limited'].includes(w.code)) {
      evidenceLoss.push(w.code);
    }
  }

  if (inputTruncated || beforeCounts.truncated || afterCounts.truncated) blockers.add('truncated');
  if (beforeCounts.hypothesesSkipped > 0 || afterCounts.hypothesesSkipped > 0) {
    blockers.add('candidate-omitted');
    uniquePush(evidenceLoss, 'candidate-omitted');
  }
  if (beforeCounts.engine !== afterCounts.engine
    || beforeCounts.fineGeometryAvailable !== afterCounts.fineGeometryAvailable) {
    blockers.add('engine-changed');
    uniquePush(evidenceLoss, 'engine-changed');
  }
  if (originalContexts.length === 0) blockers.add('no-original-views');
  if (retakeContexts.length === 0) blockers.add('no-retake-contexts');

  // 权威视角组来自 rankStructure 的紧凑视图；组号各轮独立，跨轮只按组内原片 photoId 对齐。
  const beforeMembership = groupMembership(beforeRank, originalIds);
  const afterMembership = groupMembership(afterRank, originalIds);
  const beforeGroups = beforeMembership.byPhoto;
  const afterGroups = afterMembership.byPhoto;
  const { infos } = analyzeDuplicates(contexts, retakeSet);
  const byIdInfo = new Map(infos.map((info) => [info.photoId, info]));

  const retakeViews = [];
  const retakeIdsSeen = new Set();
  const clippedRetakeIds = new Set();
  const occludedRetakeIds = new Set();
  let unusableRetakes = 0;
  let sameShaCount = 0;
  let nearDirectionCount = 0;
  let bridgedCount = 0;
  let newDirectionCount = 0;
  for (const ctx of retakeContexts) {
    if (retakeIdsSeen.size >= LIMITS.retakeViews) break;
    const id = ctx.frame.photoId;
    retakeIdsSeen.add(id);
    const diag = retakeDiagnosis(byIdInfo.get(id), infos);
    if (diag.sameShaWith.length) sameShaCount += 1;
    if (diag.nearDirectionWith.length) nearDirectionCount += 1;
    if (diag.bridgedToOriginal) bridgedCount += 1;
    if (diag.newIndependentDirection) newDirectionCount += 1;

    const afterRows = [];
    for (const row of afterRank.ranked) {
      for (const v of row.views || []) if (v.photoId === id) afterRows.push({ id: row.id, ...v });
    }
    const unusable = afterRows.length > 0
      ? afterRows.every((v) => v.verdict === 'unusable')
      : (ctx.registration?.status !== 'registered' || ctx.frame?.degraded === true);
    if (unusable) {
      unusableRetakes += 1;
      uniquePush(evidenceLoss, 'retake-unusable');
    }
    const reasons = [];
    for (const v of afterRows) for (const r of v.reasons || []) uniquePush(reasons, r, 6);
    if (ctx.registration?.status !== 'registered') uniquePush(reasons, 'registration-uncertain', 6);
    if (ctx.frame?.degraded === true) uniquePush(reasons, 'degraded-frame', 6);
    const clipped = afterRows.some((v) => v.clipped === true);
    const occluded = reasons.some((r) => r === 'part-occluded' || r === 'tied-only-evidence');
    if (clipped) {
      clippedRetakeIds.add(id);
      uniquePush(evidenceLoss, 'retake-clipped');
    }
    if (occluded) {
      occludedRetakeIds.add(id);
      uniquePush(evidenceLoss, 'retake-occluded');
    }
    const rankGroup = Number.isInteger(afterGroups.get(id)) ? afterGroups.get(id) : null;
    const groupOrig = rankGroup === null ? [] : [...(afterMembership.groupOriginals.get(rankGroup) || [])].sort(byString);
    const sameShaAsOriginal = diag.sameShaWith.some((other) => originalIds.has(other));
    const excludedReasons = [];
    if (groupOrig.length) excludedReasons.push('group-contains-original');
    if (sameShaAsOriginal) excludedReasons.push('same-sha-as-original');
    if (diag.bridgedToOriginal) excludedReasons.push('bridged-to-original-group');
    if (unusable) excludedReasons.push('unusable');
    if (clipped) excludedReasons.push('clipped');
    if (occluded) excludedReasons.push('occluded');
    retakeViews.push({
      photoId: id,
      dedupGroup: diag.dedupGroup,
      rankGroup,
      groupOriginals: groupOrig,
      groupKey: rankGroup === null ? null : afterMembership.keyOf(rankGroup),
      pose: diag.pose,
      sameShaWith: diag.sameShaWith,
      nearDirectionWith: diag.nearDirectionWith,
      bridgedToOriginal: diag.bridgedToOriginal,
      bridgedVia: diag.bridgedVia,
      newIndependentDirection: diag.newIndependentDirection,
      usable: !unusable,
      registrationFailed: ctx.registration?.status !== 'registered',
      clipped,
      occluded,
      excludedReasons,
      eligibleIncrement: excludedReasons.length === 0 && diag.newIndependentDirection,
      reasons,
    });
  }
  if (clippedRetakeIds.size) blockers.add('retake-clipped');
  if (occludedRetakeIds.size) blockers.add('retake-occluded');
  if (unusableRetakes > 0) blockers.add('retake-unusable');
  if (retakeContexts.length > retakeIdsSeen.size) {
    uniquePush(evidenceLoss, 'retake-views-omitted');
  }

  // 新组判定只按「组内没有任何原片」+ 该组存在可用补拍视角；绝不做跨轮组号集合差。
  const newRankGroups = [...new Set(retakeViews.filter((v) => v.eligibleIncrement)
    .map((v) => v.rankGroup).filter(Number.isInteger))].sort((a, b) => a - b);
  const newIndependentGroups = newRankGroups.length;
  if (newIndependentGroups === 0) {
    blockers.add('no-new-independent-view');
    uniquePush(evidenceLoss, 'no-new-independent-view');
  }
  const omittedOriginalViews = Math.max(0, originalContexts.length - LIMITS.retakeViews);
  if (omittedOriginalViews > 0) {
    uniquePush(evidenceLoss, 'original-views-omitted');
  }

  const originalViews = originalContexts.slice(0, LIMITS.retakeViews).map((ctx) => {
    const id = ctx.frame.photoId;
    const pose = poseOf(ctx);
    return {
      photoId: id,
      rankGroup: Number.isInteger(beforeGroups.get(id)) ? beforeGroups.get(id) : null,
      pose: {
        az: round2(pose.az),
        el: round2(pose.el),
        roll: pose.roll === null ? null : round2(pose.roll),
        declaredRoll: pose.declaredRoll === null ? null : round2(pose.declaredRoll),
        fittedRoll: pose.fittedRoll === null ? null : round2(pose.fittedRoll),
        rollSource: pose.rollSource,
      },
      unchanged: true,
    };
  });

  const rankRow = (rank, id) => rank.ranked.find((row) => row.id === id) || null;
  const candidateRow = (row) => {
    if (!row) {
      return {
        rank: null, score: null, verdict: 'missing', support: 0, regress: 0, net: 0,
        supportGroups: [], regressGroups: [], clippedViews: 0, unusableViews: 0,
      };
    }
    return {
      rank: null, // 稍后按 ranked 顺序填入真实名次
      score: isFiniteNum(row.score) ? row.score : 0,
      verdict: typeof row.verdict === 'string' ? row.verdict : 'inconclusive',
      support: Number.isInteger(row.support) ? row.support : 0,
      regress: Number.isInteger(row.regress) ? row.regress : 0,
      net: isFiniteNum(row.netPixels) ? row.netPixels : 0,
      supportGroups: (Array.isArray(row.supportGroups) ? row.supportGroups : []).slice(0, LIMITS.supportGroups),
      regressGroups: (Array.isArray(row.regressGroups) ? row.regressGroups : []).slice(0, LIMITS.supportGroups),
      clippedViews: (row.views || []).filter((v) => v.clipped === true).length,
      unusableViews: (row.views || []).filter((v) => v.verdict === 'unusable').length,
    };
  };

  const candidates = [];
  let commonImprovement = false;
  const retakeIdsSet = new Set(retakeViews.map((v) => v.photoId));
  for (const h of hypotheses) {
    const id = h.id;
    const bRow = rankRow(beforeRank, id);
    const aRow = rankRow(afterRank, id);
    const before = candidateRow(bRow);
    const after = candidateRow(aRow);
    before.rank = Math.max(0, beforeRank.ranked.indexOf(bRow)) + 1 || null;
    after.rank = Math.max(0, afterRank.ranked.indexOf(aRow)) + 1 || null;
    if (!bRow || !aRow) {
      before.rank = null;
      after.rank = null;
    }

    const bViews = bRow?.views || [];
    const aViews = aRow?.views || [];
    const aByPhoto = new Map(aViews.map((v) => [v.photoId, v]));
    const bRegress = bViews.filter((v) => retakeIdsSet.has(v.photoId) === false && v.verdict === 'regression');
    let originalVotesPreserved = true;
    for (const v of bRegress) {
      const av = aByPhoto.get(v.photoId);
      if (!av || av.verdict !== 'regression' || av.beforeError !== v.beforeError
        || av.afterError !== v.afterError || av.netPixels !== v.netPixels || av.clipped !== v.clipped) {
        originalVotesPreserved = false;
        break;
      }
    }
    if (!originalVotesPreserved) {
      blockers.add('original-regression-altered');
      uniquePush(evidenceLoss, 'original-regression-altered');
    }

    // 组号跨轮不可直接比较：用组内原片 photoId 集合做语义对齐。
    const bSupportKeys = groupKeysFor(before.supportGroups, beforeMembership);
    const aSupportKeys = groupKeysFor(after.supportGroups, afterMembership);
    const lostSupportKeys = [...bSupportKeys].filter((k) => !aSupportKeys.has(k));
    const gainedSupportKeys = [...aSupportKeys].filter((k) => k !== '' && !bSupportKeys.has(k));
    const bRegressKeys = groupKeysFor(before.regressGroups, beforeMembership);
    const aRegressKeys = groupKeysFor(after.regressGroups, afterMembership);
    const newRegressKeys = [...aRegressKeys].filter((k) => k !== '' && !bRegressKeys.has(k));
    if (lostSupportKeys.length) blockers.add('support-lost');
    if (newRegressKeys.length) blockers.add('new-regression');
    if (bRow?.verdict === 'improved' && aRow?.verdict === 'regressed') blockers.add('verdict-conflict');

    const retakeRows = aViews.filter((v) => retakeIdsSet.has(v.photoId) && v.verdict !== 'unusable');
    const eligibleIds = new Set(retakeViews.filter((v) => v.eligibleIncrement).map((v) => v.photoId));
    const incrementRows = retakeRows.filter((v) => eligibleIds.has(v.photoId));
    const supportRetakes = incrementRows.filter((v) => v.verdict === 'support');
    let maxAbsDelta = 0;
    for (const v of incrementRows) {
      if (isFiniteNum(v.netPixels)) maxAbsDelta = Math.max(maxAbsDelta, Math.abs(v.netPixels));
    }
    const codes = [];
    if (!originalVotesPreserved) uniquePush(codes, 'original-regression-altered');
    if (lostSupportKeys.length) uniquePush(codes, 'support-lost');
    if (newRegressKeys.length) uniquePush(codes, 'new-regression');
    if (retakeRows.length === 0) uniquePush(codes, 'no-retake-evidence');
    if (incrementRows.length === 0) uniquePush(codes, 'no-independent-increment');
    if (supportRetakes.length === 0) uniquePush(codes, 'no-retake-support');
    if (aRow?.skipped === true) uniquePush(codes, 'candidate-skipped');
    candidates.push({
      id,
      before,
      after,
      delta: {
        rank: before.rank !== null && after.rank !== null ? before.rank - after.rank : null,
        support: after.support - before.support,
        regress: after.regress - before.regress,
        net: round2(after.net - before.net),
      },
      newSupportGroupIds: [...new Set(after.supportGroups.filter((g) => {
        const key = afterMembership.keyOf(g);
        return key !== '' && !bSupportKeys.has(key);
      }))].sort((a, b) => a - b).slice(0, LIMITS.supportGroups),
      newSupportGroupKeys: gainedSupportKeys.slice(0, LIMITS.supportGroups),
      lostSupportGroupKeys: lostSupportKeys.slice(0, LIMITS.supportGroups),
      newRegressGroupKeys: newRegressKeys.slice(0, LIMITS.supportGroups),
      originalRegressVotes: { count: bRegress.length, preserved: originalVotesPreserved },
      retake: {
        // 原始观测只披露，不用于独立差异/组数/提升/结论。
        allViews: retakeRows.length,
        allSupportViews: retakeRows.filter((v) => v.verdict === 'support').length,
        newGroupViews: incrementRows.length,
        newGroupSupportViews: supportRetakes.length,
        newGroupRegressViews: incrementRows.filter((v) => v.verdict === 'regression').length,
        newGroupClippedViews: incrementRows.filter((v) => v.clipped === true).length,
        maxAbsNet: round2(maxAbsDelta),
        groups: [...new Set(incrementRows.map((v) => v.independenceGroup).filter(Number.isInteger))]
          .sort((a, b) => a - b).slice(0, LIMITS.supportGroups),
      },
      codes,
    });
  }

  if (candidates.length > 1 && candidates.every((c) => c.retake.newGroupSupportViews > 0 && c.retake.newGroupViews > 0)) {
    const nets = candidates.map((c) => c.retake.maxAbsNet);
    if (Math.max(...nets) - Math.min(...nets) < TH.pairDiffPixels) commonImprovement = true;
  }
  if (commonImprovement) blockers.add('common-improvement');

  // ── 原先的竞争对：只取 rankStructure 已披露的不可区分/近似并列/同分候选 ──
  const pairIds = new Set();
  const addPair = (a, b) => {
    if (!a || !b || a === b) return;
    pairIds.add([a, b].sort(byString).join('\u0000'));
  };
  for (const row of beforeRank.ranked) {
    for (const other of row.indistinguishableWith || []) addPair(row.id, other);
    if ((row.reasons || []).includes('near-tie')) {
      const peers = beforeRank.ranked.filter((r) => r.id !== row.id
        && r.verdict === 'improved' && r.support === row.support);
      for (const p of peers) addPair(row.id, p.id);
    }
  }
  if (pairIds.size === 0 && beforeCounts.verdict !== 'review-candidate') {
    const improved = beforeRank.ranked
      .filter((r) => r.verdict === 'improved')
      .sort((a, b) => b.score - a.score || byString(a.id, b.id));
    // 先完整枚举再按上限截取，遗漏数必须来自全量而不是截断后的集合。
    for (let i = 0; i + 1 < improved.length; i += 1) {
      addPair(improved[i].id, improved[i + 1].id);
    }
  }
  const allPairs = [...pairIds].map((key) => key.split('\u0000')).sort((a, b) => byString(a[0], b[0]) || byString(a[1], b[1]));
  const comparedPairs = allPairs.slice(0, LIMITS.pairs);
  const pairsUnchecked = allPairs.length - comparedPairs.length;
  if (pairsUnchecked > 0) blockers.add('pairs-unchecked');

  const pairs = comparedPairs.map(([aId, bId]) => {
    const aRow = rankRow(afterRank, aId);
    const bRow = rankRow(afterRank, bId);
    const aBefore = rankRow(beforeRank, aId);
    const bBefore = rankRow(beforeRank, bId);
    const aViews = new Map((aRow?.views || []).map((v) => [v.photoId, v]));
    const bViews = new Map((bRow?.views || []).map((v) => [v.photoId, v]));
    const included = [];
    const observationsOutsideIncrement = [];
    const groupConflicts = [];
    let discriminativeGroups = 0;
    let maxAbsDifference = 0;
    let supportOnlyA = 0;
    let supportOnlyB = 0;
    let commonSupport = 0;
    const groups = new Set();

    // 只有不含任何原片的可用独立组才能提供增量；同组多张按 SHA/近方向去重。
    const byGroup = new Map();
    for (const rv of retakeViews) {
      if (!rv.eligibleIncrement || !Number.isInteger(rv.rankGroup)) {
        const av = aViews.get(rv.photoId);
        const bv = bViews.get(rv.photoId);
        if (av && bv) {
          observationsOutsideIncrement.push({
            photoId: rv.photoId,
            group: Number.isInteger(av.independenceGroup) ? av.independenceGroup : null,
            aVerdict: av.verdict,
            bVerdict: bv.verdict,
            aNet: isFiniteNum(av.netPixels) ? av.netPixels : 0,
            bNet: isFiniteNum(bv.netPixels) ? bv.netPixels : 0,
            deltaNet: round2((isFiniteNum(av.netPixels) ? av.netPixels : 0) - (isFiniteNum(bv.netPixels) ? bv.netPixels : 0)),
            excludedReasons: rv.excludedReasons.slice(0, 4),
          });
        }
        continue;
      }
      if (!byGroup.has(rv.rankGroup)) byGroup.set(rv.rankGroup, []);
      byGroup.get(rv.rankGroup).push(rv);
    }
    const groupSummaries = [];
    for (const [gid, viewsInGroup] of [...byGroup.entries()].sort((x, y) => x[0] - y[0])) {
      const groupRows = [];
      const shaSeen = new Set();
      for (const rv of viewsInGroup) {
        const sha = byIdInfo.get(rv.photoId)?.sha256 || null;
        if (sha) shaSeen.add(sha);
        const av = aViews.get(rv.photoId);
        const bv = bViews.get(rv.photoId);
        if (!av || !bv || av.verdict === 'unusable' || bv.verdict === 'unusable') continue;
        const delta = round2((isFiniteNum(av.netPixels) ? av.netPixels : 0) - (isFiniteNum(bv.netPixels) ? bv.netPixels : 0));
        groupRows.push({
          photoId: rv.photoId,
          group: gid,
          aVerdict: av.verdict,
          bVerdict: bv.verdict,
          aNet: isFiniteNum(av.netPixels) ? av.netPixels : 0,
          bNet: isFiniteNum(bv.netPixels) ? bv.netPixels : 0,
          deltaNet: delta,
          sha,
          contributing: false,
        });
      }
      if (!groupRows.length) continue;
      // 冲突检查覆盖**全部**可见行（含同 SHA 的多次声明），不按命名/顺序/哈希挑代表。
      const signs = new Set(groupRows.map((r) => Math.sign(r.deltaNet)).filter((v) => v !== 0));
      let verdictConflict = false;
      for (const r of groupRows) {
        if ((r.aVerdict === 'support' && r.bVerdict === 'regression')
          || (r.bVerdict === 'support' && r.aVerdict === 'regression')) verdictConflict = true;
      }
      const supportRows = groupRows.filter((r) => r.aVerdict === 'support' || r.bVerdict === 'support');
      const supportDiffs = supportRows.map((r) => Math.abs(r.deltaNet));
      // 同组一致的最小支持差：弱观测/未达门槛不增加鉴别票；无代表选择、无命名偏置。
      const minSupportDiff = supportDiffs.length ? Math.min(...supportDiffs) : 0;
      const conflict = signs.size > 1 || verdictConflict;
      const discriminative = !conflict && minSupportDiff >= TH.pairDiffPixels;
      for (const r of groupRows) {
        r.contributing = discriminative && (r.aVerdict === 'support' || r.bVerdict === 'support')
          && Math.abs(r.deltaNet) >= TH.pairDiffPixels;
      }
      if (conflict) {
        groupConflicts.push({
          group: gid,
          signs: [...signs].sort((x, y) => x - y),
          supports: [...new Set(groupRows.flatMap((r) => [
            ...(r.aVerdict === 'support' ? ['a'] : []),
            ...(r.bVerdict === 'support' ? ['b'] : []),
          ]))].sort(byString),
          verdictConflict,
        });
      }
      groupSummaries.push({
        group: gid,
        observedViews: groupRows.length,
        distinctShaViews: shaSeen.size,
        minSupportDifference: round2(minSupportDiff),
        discriminative,
        conflict,
        reasons: conflict ? ['group-conflict']
          : discriminative ? [] : ['below-threshold-or-no-support'],
      });
      if (conflict) continue;
      maxAbsDifference = Math.max(maxAbsDifference, minSupportDiff);
      for (const r of groupRows) {
        if (r.aVerdict === 'support' && r.bVerdict !== 'support') supportOnlyA += 1;
        if (r.bVerdict === 'support' && r.aVerdict !== 'support') supportOnlyB += 1;
        if (r.aVerdict === 'support' && r.bVerdict === 'support') commonSupport += 1;
      }
      if (discriminative) {
        discriminativeGroups += 1;
        groups.add(gid);
      }
      for (const r of groupRows) included.push(r);
    }
    const measured = discriminativeGroups >= 1 && maxAbsDifference >= TH.pairDiffPixels
      && groupConflicts.length === 0;
    const stillIndistinguishable = (aRow?.indistinguishableWith || []).includes(bId)
      || (bRow?.indistinguishableWith || []).includes(aId);
    const codes = [];
    if (stillIndistinguishable) uniquePush(codes, 'still-indistinguishable');
    if (!measured) uniquePush(codes, 'no-measured-separation');
    if (commonSupport > 0 && !measured) uniquePush(codes, 'common-improvement');
    if (groupConflicts.length) uniquePush(codes, 'group-conflict');
    if (observationsOutsideIncrement.length) uniquePush(codes, 'observations-outside-increment');
    if (rvOccluded(included, retakeViews)) uniquePush(codes, 'retake-occluded');
    return {
      a: aId,
      b: bId,
      beforeRelation: beforePairRelation(aBefore, bBefore),
      afterRelation: stillIndistinguishable ? 'still-indistinguishable'
        : measured ? 'measured-separation' : 'no-measured-separation',
      retakeEvidence: included.slice(0, LIMITS.retakeViews),
      observationsOutsideIncrement: observationsOutsideIncrement.slice(0, LIMITS.retakeViews),
      groupConflicts: groupConflicts.slice(0, LIMITS.retakeViews),
      groupSummaries: groupSummaries.slice(0, LIMITS.retakeViews),
      discriminativeViews: discriminativeGroups,
      independentGroups: groups.size,
      maxAbsDifference: round2(maxAbsDifference),
      supportOnlyA,
      supportOnlyB,
      commonSupport,
      measuredDifference: measured,
      codes,
    };
  });

  const anyMeasured = pairs.some((p) => p.measuredDifference);
  if (!anyMeasured && pairs.length > 0) blockers.add('no-measured-separation');
  if (pairs.length === 0) blockers.add('no-competing-pair');
  if (pairs.some((p) => p.beforeRelation === 'near-tie')) blockers.add('near-tie-unresolved');
  if (anyMeasured && pairs.some((p) => !p.measuredDifference)) {
    // 有任何已测得差异的对，同时仍有未区分对，即属部分分离；不依赖恰好等于一对。
    blockers.add('partial-pair-separation');
  }
  if (pairs.some((p) => p.groupConflicts.length > 0)) blockers.add('group-conflict');
  if (omittedOriginalViews > 0) blockers.add('original-views-omitted');

  const status = blockers.size === 0
    ? (anyMeasured ? 'measured-separation' : 'no-increment')
    : 'blocked';
  if (status === 'no-increment') blockers.add('no-increment');
  const reasons = [...blockers].sort(byString);

  const stats = {
    truncated: inputTruncated || beforeCounts.truncated || afterCounts.truncated,
    contextsReceived: contexts.length,
    originalViews: originalContexts.length,
    retakeViews: retakeContexts.length,
    retakeIdsDeclared: retakeIds.length,
    invalidRetakeIds: [],
    duplicates: {
      sameShaRetakes: sameShaCount,
      nearDirectionRetakes: nearDirectionCount,
      bridgedRetakes: bridgedCount,
      newDirectionRetakes: newDirectionCount,
    },
    independentGroupsBefore: beforeCounts.independentGroups,
    independentGroupsAfter: afterCounts.independentGroups,
    newIndependentGroups,
    newRankGroups,
    originalViewsOmitted: omittedOriginalViews,
    unusableRetakes,
    clippedRetakeViews: clippedRetakeIds.size,
    occludedRetakeViews: occludedRetakeIds.size,
    pairsCompared: pairs.length,
    pairsUnchecked,
    candidatesCompared: candidates.length,
    coverageLimited: pairsUnchecked > 0 || retakeContexts.length > retakeIdsSeen.size
      || omittedOriginalViews > 0,
    evidenceLoss: [...new Set(evidenceLoss)].sort(byString),
    uncheckedScope: [
      ...(pairsUnchecked > 0 ? ['pairs-beyond-cap'] : []),
      ...(retakeContexts.length > retakeIdsSeen.size ? ['retake-views-beyond-cap'] : []),
      ...(omittedOriginalViews > 0 ? ['original-views-beyond-cap'] : []),
      'raster-grid-bounded-by-rankStructure',
      'no-perspective-or-roll-refit',
    ],
    limits: {
      contextsCap: LIMITS.contexts,
      retakeIdsCap: LIMITS.retakeIds,
      hypothesesCap: LIMITS.hypotheses,
      pairsCap: LIMITS.pairs,
      retakeViewsCap: LIMITS.retakeViews,
      pairDiffPixels: TH.pairDiffPixels,
      minGroupDeltaMargin: TH.minGroupDeltaMargin,
      minDiscriminativeGroups: TH.minDiscriminativeGroups,
    },
    blockers: reasons,
    before: beforeCounts,
    after: afterCounts,
  };

  return {
    format: RETAKE_EVIDENCE_FORMAT,
    version: RETAKE_EVIDENCE_VERSION,
    ok: true,
    errors: sink.errors,
    warnings: sink.warnings,
    stats,
    originalViews,
    retakeViews,
    candidates,
    pairs,
    conclusion: {
      diagnosticOnly: true,
      resolved: false,
      status,
      reasons: [...blockers].sort(byString),
      note: status === 'blocked'
        ? '存在截断/冲突/重复/无增量等保守阻断；本模块不声称补拍已解决歧义，最终建议由主路径 E 决定。'
        : '仅在实测补拍视角上观察到统计差异；这是诊断观测，不是身份确认或最终建议。',
    },
    limitations: [...RETAKE_EVIDENCE_LIMITATIONS],
    applied: 0,
    identityAccepted: false,
  };
}

function rvOccluded(rows, retakeViews) {
  const ids = new Set(rows.map((r) => r.photoId));
  return retakeViews.some((v) => ids.has(v.photoId) && v.occluded === true);
}

function beforePairRelation(aRow, bRow) {
  if (!aRow || !bRow) return 'missing';
  if ((aRow.indistinguishableWith || []).includes(bRow.id)) return 'indistinguishable-geometry-or-evidence';
  if ((aRow.reasons || []).includes('near-tie') || (bRow.reasons || []).includes('near-tie')) return 'near-tie';
  if (aRow.verdict === 'improved' && bRow.verdict === 'improved') return 'both-improved';
  return 'different-verdicts';
}

export default { compareRetakeEvidence };
