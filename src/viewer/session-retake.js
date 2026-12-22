// src/viewer/session-retake.js —— 会话页补拍登记与「补拍前后复核变化」的纯逻辑。
//
// 本模块不访问网络、不写文件、不持有会话状态。它只做三件事：
//   1) 严格校验用户人工实测的三个角度：空白不是 0，规划角度不会被预填；
//   2) 判断当前会话/白名单是否允许走补拍登记（旧复核过期或照片未登记不构成阻断）；
//   3) 把两次只读复核摘要按「实例号 + 件号 + 真实位姿」对齐，绝不按会随排序变化的 H 编号对齐。
//
// 页面只把比较结果作为人工复核线索：不确认零件身份，不改变校验/验收状态。
import { PART_REVIEW_KIND } from './session-part-review.js';

export const RETAKE_KIND = 'photo-register-retake';
export const ANGLE_LIMITS = Object.freeze({
  azimuth: Object.freeze({ min: 0, max: 360 }),
  elevation: Object.freeze({ min: -90, max: 90 }),
  roll: Object.freeze({ min: -180, max: 180 }),
});
const SHA256 = /^[0-9a-f]{64}$/;
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (Number.isFinite(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);
const photoKey = (photo) => `${text(photo?.file)}|${text(photo?.sha256).toLowerCase()}`;
const photoSet = (photos) => new Set(list(photos).filter((p) => isRecord(p) && text(p.file)).map(photoKey));
const samePhotoSet = (a, b) => a.size === b.size && [...a].every((key) => b.has(key));

/**
 * 上传本身会改变 photoHash；待绑定期间不能把「自己上传的那张图」误判成并发换版。
 * 绑定后则逐文件核对：除该次上传外多出/少了其他照片都算过期。
 */
function isPendingStale(pending, view) {
  if (!isRecord(pending)) return false;
  const info = isRecord(view.info) ? view.info : {};
  const modelSha = text(info.modelVersion?.sha);
  const photoHash = text(info.photoHash);
  if (pending.session && view.session && pending.session !== view.session) return true;
  if (pending.modelSha && modelSha && pending.modelSha !== modelSha) return true;
  const boundHash = text(pending.boundPhotoHash) || (pending.awaitingVersionBind ? '' : text(pending.photoHash));
  if (boundHash && photoHash && boundHash !== photoHash) return true;
  if (!pending.awaitingVersionBind && Array.isArray(pending.photoFiles)) {
    return !samePhotoSet(photoSet(pending.photoFiles), photoSet(info.photos));
  }
  return false;
}

/**
 * 人工实测角度。只接受显式填写的有限数字；空字符串 / null / undefined 一律拒绝，
 * 不会退回 0，也不会使用补拍建议里的规划角度。
 */
export function parseMeasuredAngles(input) {
  const source = isRecord(input) ? input : {};
  const values = {};
  for (const field of ['azimuth', 'elevation', 'roll']) {
    const raw = source[field];
    if (raw === null || raw === undefined || (typeof raw === 'string' && !raw.trim())) {
      return { ok: false, field, message: `${ANGLE_LABEL[field]}未填写；请按实物实测填写，空白不会当作 0°` };
    }
    const value = typeof raw === 'number' ? raw : (typeof raw === 'string' ? Number(raw) : NaN);
    const { min, max } = ANGLE_LIMITS[field];
    if (!Number.isFinite(value) || value < min || value > max) {
      return { ok: false, field, message: `${ANGLE_LABEL[field]}必须是 ${min}..${max} 之间的有限数字（度）` };
    }
    values[field] = value;
  }
  return { ok: true, value: values };
}

const ANGLE_LABEL = Object.freeze({ azimuth: '方位角', elevation: '俯仰角', roll: '滚转角 roll' });

export function isValidPhotoSha(value) {
  return typeof value === 'string' && SHA256.test(value);
}

/** 补拍入口的可用性：只看当前会话/白名单/版本，不被旧复核失败或未登记照片误伤。 */
export function analyzeRetakeState(view = {}) {
  const info = isRecord(view.info) ? view.info : {};
  const executors = view.executors;
  const hasList = Array.isArray(executors);
  const retakeAvailable = !hasList || executors.includes(RETAKE_KIND);
  const reviewAvailable = !hasList || executors.includes(PART_REVIEW_KIND);
  const available = retakeAvailable && reviewAvailable;
  const modelSha = text(info.modelVersion?.sha);
  const photoHash = text(info.photoHash);
  const photos = list(info.photos);
  const blockers = [];
  if (view.active !== true) blockers.push('未连接本机会话服务');
  if (!available) blockers.push(hasList
    ? `当前服务未注册${!retakeAvailable ? ` ${RETAKE_KIND}` : ''}${!retakeAvailable && !reviewAvailable ? ' 与' : ''}${!reviewAvailable ? ` ${PART_REVIEW_KIND}` : ''} 执行器，不能完成登记与重新复核`
    : '当前服务未提供执行器白名单，无法确认补拍登记是否可用');
  if (view.connection === 'down') blockers.push('本地服务连接已断开，恢复连接后才能上传与登记');
  if (view.pageModelSha && modelSha && view.pageModelSha !== modelSha) {
    blockers.push('页面显示的模型不是会话当前版本，请刷新或重新载入模型后再补拍');
  }
  if (!modelSha || info.hasModel === false) blockers.push('会话里还没有模型：请先写入模型初稿');
  if (!photos.length) blockers.push('会话里还没有照片：请先上传多角度整机照片');
  const hasManifest = photos.some((p) => isRecord(p) && (
    typeof p.id === 'string' || Number.isFinite(p.azimuth) || Number.isFinite(p.elevation) || Number.isFinite(p.roll)
  ));
  if (photos.length && !hasManifest) blockers.push('还没有照片清单：请先运行「检查照片与清单」；补拍登记不会重建清单');
  const pending = isRecord(view.pending) ? view.pending : null;
  const pendingStale = isPendingStale(pending, view);
  return {
    active: view.active === true,
    available,
    retakeAvailable,
    reviewAvailable,
    blockers,
    canSubmit: view.active === true && available && blockers.length === 0 && view.connection !== 'down',
    pending,
    pendingStale,
    modelSha,
    photoHash,
  };
}

/** 复核范围：登记后的自动重算必须沿用原模式，不能悄悄改成自动或另一组实例。 */
export function reviewScopeOf(source) {
  const params = isRecord(source?.params) ? source.params : (isRecord(source) ? source : null);
  if (!params) return null;
  if (params.autoTargets === true) return { mode: 'auto', params: { autoTargets: true }, label: '一键自动排查（autoTargets）' };
  const ids = list(params.partIds);
  if (ids.length && ids.every((id) => typeof id === 'string' && id)) {
    return { mode: 'manual', params: { partIds: [...ids] }, label: `指定实例（${ids.join('、')}）` };
  }
  return null;
}

export function scopeKeyOf(scope, modelSha = '') {
  if (!scope) return '';
  // 手工范围的书写顺序不改变复核语义；比较键按成员排序，实际请求仍保持用户给定顺序。
  const params = scope.mode === 'manual' && Array.isArray(scope.params?.partIds)
    ? { ...scope.params, partIds: list(scope.params.partIds).slice().sort() }
    : scope.params;
  return `${text(modelSha)}|${JSON.stringify(params)}`;
}

const scalarText = (value) => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  try { return JSON.stringify(value); } catch { return ''; }
};
const poseString = (value) => scalarText(value) || '—';
const colorText = (value) => {
  const raw = scalarText(value);
  // 紧凑摘要既可能给数字 4，也可能给字符串 "4"；两者是同一颜色，不能因类型丢色或分裂身份。
  const parsed = raw === '' ? NaN : Number(raw);
  return Number.isFinite(parsed) ? `color:${parsed}` : `color:${raw}`;
};

const POSE_FIELDS = ['beforeAt', 'beforeRot', 'beforeUp', 'beforeSnot', 'afterAt', 'afterRot', 'afterUp', 'afterSnot'];

function changeIsPrecise(change) {
  if (!isRecord(change) || !text(change.partId) || !text(change.beforePart) || !text(change.afterPart)) return false;
  return POSE_FIELDS.every((field) => scalarText(change[field]) !== '');
}

/**
 * 一条变更的稳定身份：实例号 + 变更前后件号 + 真实位姿（含 rot/up/snot）+ 颜色。
 * candidateId（H01 等）随排序变化，刻意不参与身份计算；数字/字符串形式的同一颜色归一到同一键。
 */
export function retakeChangeKey(change) {
  if (!isRecord(change)) return '';
  const fields = [
    text(change.partId), colorText(change.color),
    text(change.beforePart), poseString(change.beforeAt), poseString(change.beforeRot), poseString(change.beforeUp), poseString(change.beforeSnot),
    text(change.afterPart), poseString(change.afterAt), poseString(change.afterRot), poseString(change.afterUp), poseString(change.afterSnot),
  ];
  if (!fields[0]) return '';
  return fields.join('\u001f');
}

export function retakeChangeLabel(change) {
  if (!isRecord(change)) return '未标注变更';
  const id = text(change.partId) || '未标注实例';
  const pair = `${text(change.beforePart) || '未知件号'} → ${text(change.afterPart) || '未知件号'}`;
  return `${id} · ${pair} · ${poseString(change.beforeAt)} → ${poseString(change.afterAt)}`;
}

function changesById(result) {
  const byId = new Map();
  for (const change of list(result?.candidateChanges)) {
    if (!isRecord(change) || !text(change.candidateId)) continue;
    const { candidateId, ...rest } = change;
    if (!byId.has(candidateId)) byId.set(candidateId, []);
    byId.get(candidateId).push(rest);
  }
  return byId;
}

/**
 * 一个候选 = 一组顺序无关的完整变更。签名保留重复项，[a,b] 与 [a,c] 不会因共享 a 被当成同一方案。
 */
export function retakeCandidateKey(changes) {
  const keys = list(changes).map(retakeChangeKey).filter(Boolean).sort();
  return keys.length ? keys.join('\u001e') : '';
}

function candidateRows(result) {
  const flat = changesById(result);
  const rows = [];
  const missing = [];
  const imprecise = [];
  for (const candidate of list(result?.candidates)) {
    if (!isRecord(candidate)) continue;
    const id = text(candidate.id);
    let changes = flat.get(id) || list(candidate.changes);
    if (!changes.length && text(candidate.partId)) changes = [{ ...candidate }];
    const keys = list(changes).map(retakeChangeKey).filter(Boolean).sort();
    const signature = keys.length ? keys.join('\u001e') : '';
    const row = {
      id,
      rank: num(candidate.rank),
      baseRank: num(candidate.baseRank),
      fineDelta: num(candidate.fineDelta),
      support: num(candidate.support),
      regress: num(candidate.regress),
      views: num(candidate.views),
      score: num(candidate.score),
      keys, signature,
      changes,
      imprecise: changes.some((c) => !changeIsPrecise(c)),
    };
    rows.push(row);
    if (!signature) missing.push(id);
    else if (row.imprecise) imprecise.push(id);
  }
  return { rows, missing, imprecise };
}

function suggestionKey(row) {
  if (!isRecord(row)) return '';
  // 建议只按「机位 + 目标实例 + 类型」判定；reason 文案或候选编号变化不算新机位。
  const parts = list(row.partIds).map(text).filter(Boolean).slice().sort();
  const geometry = ['azimuth', 'elevation', 'roll'].map((field) => scalarText(row[field])).filter(Boolean);
  return [text(row.kind), parts.join(','), geometry.join(',')].join('\u001f');
}

const suggestionLabel = (row) => {
  if (!isRecord(row)) return '无建议';
  const dir = Number.isFinite(row.azimuth) || Number.isFinite(row.elevation)
    ? `方位 ${num(row.azimuth) ?? '—'}° / 俯仰 ${num(row.elevation) ?? '—'}°`
    : (text(row.kind) === 'detail' ? '接口特写' : text(row.kind) || '补拍方向未标注');
  return `${dir}${list(row.partIds).length ? ` · 实例 ${list(row.partIds).join('、')}` : ''}`;
};

/** 决策变化只描述摘要口径；insufficient/truncated 时 comparable=false，不能说成提升。 */
function resultFlags(result) {
  const decision = text(result?.decision);
  const omitted = num(result?.candidatesOmitted) || 0;
  return {
    decision,
    bestId: text(result?.bestId) || null,
    baseDecision: text(result?.baseDecision),
    usedFine: result?.usedFine === true,
    truncated: result?.truncated === true || omitted > 0,
    insufficient: ['insufficient', 'no-evidence', 'abstained'].includes(decision) || list(result?.candidates).length === 0,
  };
}

/**
 * 比较补拍前/后两次只读复核摘要。返回 comparable=false 时页面只展示原因，不做排名结论。
 *
 * 对齐单位是「一个候选的完整变更集合」而不是单条变更或 H 编号：同一组变更可以换顺序、换编号，
 * 但 [a,b] 与 [a,c] 是不同方案；完全无共同方案时 comparable=false，并保留新增/未再入榜说明。
 */
export function compareReviewSnapshots(before, after, options = {}) {
  const empty = {
    comparable: false, notes: [], rows: [], suggestionRows: [],
    before: null, after: null, identityAccepted: false, applied: 0,
    autoTargetsChanged: false, truncated: false, insufficient: false,
    binding: null,
  };
  if (!isRecord(before) || !isRecord(after)) {
    return { ...empty, notes: ['没有同一模型、同一复核范围的补拍前只读快照，或补拍后还没有成功的复核结论；无法给出前后变化。'] };
  }
  const notes = [];
  const addNote = (note) => { if (!notes.includes(note)) notes.push(note); };
  const beforeModel = text(before.binding?.modelSha);
  const afterModel = text(after.binding?.modelSha);
  const sameModel = Boolean(beforeModel && afterModel && beforeModel === afterModel);
  if (!sameModel) addNote('补拍前摘要与补拍后摘要不属于同一模型版本，已拒绝跨版本/跨会话比较。');
  const scopeBefore = reviewScopeOf(options.beforeScope || options.scope || before);
  const scopeAfter = reviewScopeOf(options.afterScope || options.scope || after);
  const scopeKeyBefore = scopeKeyOf(scopeBefore, '');
  const scopeKeyAfter = scopeKeyOf(scopeAfter, '');
  const sameScope = Boolean(scopeBefore && scopeAfter && scopeKeyBefore === scopeKeyAfter);
  if (!sameScope) addNote('两次复核范围不同（autoTargets 或指定实例有变化），不能把排名差当作同一范围的补拍效果。');
  const beforeSelected = list(before.selection?.selectedPartIds).slice().sort();
  const afterSelected = list(after.selection?.selectedPartIds).slice().sort();
  const autoTargetsChanged = scopeBefore?.mode === 'auto' && scopeAfter?.mode === 'auto'
    && JSON.stringify(beforeSelected) !== JSON.stringify(afterSelected);
  if (autoTargetsChanged) addNote('两次都是自动排查，但实际选中的疑点实例发生变化；已拒绝按同一范围拼接排名。');

  const fBefore = resultFlags(before);
  const fAfter = resultFlags(after);
  if (fBefore.truncated || fAfter.truncated) addNote('至少一次搜索已截断（或候选被省略），排名不是完整候选集，不能据此唯一确认或声称整体提升。');
  if (fBefore.insufficient || fAfter.insufficient) addNote('至少一次结论为证据不足/弃权或没有候选，缺少可量化证据；不把空排名说成改进。');
  const b = candidateRows(before);
  const a = candidateRows(after);
  if (b.missing.length || a.missing.length) {
    addNote('有候选缺少实例号、件号或真实位姿明细，无法可靠对齐；这些候选不参与整组比较，也不按 H 编号猜测。');
  }
  if (b.imprecise.length || a.imprecise.length) {
    addNote('有候选的位姿（at/rot/up/snot）或件号不完整，不能宣称精确比对；已拒绝据此拼接排名。');
  }

  // 只有同一模型/范围且每条变更字段完整时才允许建配对；截断/弃权只取消 comparable，不抹掉按完整变更展示的排名线索。
  const pairGate = sameModel && sameScope && !autoTargetsChanged
    && b.rows.length > 0 && a.rows.length > 0 && !b.missing.length && !a.missing.length
    && !b.imprecise.length && !a.imprecise.length;
  const comparable = pairGate && !fBefore.truncated && !fAfter.truncated
    && !fBefore.insufficient && !fAfter.insufficient;

  // 先按完整方案签名建组；同签名重复候选只取排名靠前的一条作代表，重复项不会虚增行数。
  const indexBySignature = (rows) => {
    const map = new Map();
    for (const row of rows) {
      if (!row.signature) continue;
      const held = map.get(row.signature);
      if (!held || (row.rank ?? Infinity) < (held.rank ?? Infinity)) map.set(row.signature, row);
    }
    return map;
  };
  const beforeMap = pairGate ? indexBySignature(b.rows) : new Map();
  const afterMap = pairGate ? indexBySignature(a.rows) : new Map();
  const beforeSignatures = new Set(beforeMap.keys());
  const afterSignatures = new Set(afterMap.keys());
  const matched = [...beforeSignatures].filter((key) => afterSignatures.has(key));
  const added = [...afterSignatures].filter((key) => !beforeSignatures.has(key));
  const removed = [...beforeSignatures].filter((key) => !afterSignatures.has(key));
  if (pairGate && matched.length === 0) {
    addNote(`补拍前后没有任何完整方案整组对齐：补拍后新增 ${added.length} 组，补拍前 ${removed.length} 组未再入榜；不能据此判断排名变化。`);
  }
  if (pairGate && matched.length > 0 && (added.length || removed.length)) {
    addNote(`同组方案可比较；另有补拍后新增 ${added.length} 组、补拍前 ${removed.length} 组未再入榜，新增/退出不等于身份确认。`);
  }

  const pick = (row) => (row ? {
    candidateId: row.id, rank: row.rank, baseRank: row.baseRank, fineDelta: row.fineDelta,
    support: row.support, regress: row.regress, views: row.views, score: row.score,
  } : null);
  const labelFor = (row) => list(row?.changes).map(retakeChangeLabel).join('；') || '未标注变更';
  const rows = [...new Set([...beforeSignatures, ...afterSignatures])].sort().map((signature) => ({
    key: signature,
    signature,
    label: labelFor(beforeMap.get(signature) || afterMap.get(signature)),
    status: beforeSignatures.has(signature) && afterSignatures.has(signature)
      ? 'matched' : beforeSignatures.has(signature) ? 'removed' : 'added',
    before: pick(beforeMap.get(signature)),
    after: pick(afterMap.get(signature)),
  }));
  if (pairGate && !rows.length) addNote('两次复核没有可按完整方案签名对齐的变更；不按 H 编号强行拼接。');

  const beforeSuggestions = new Map(list(before.retakes).map((r) => [suggestionKey(r), r]));
  const afterSuggestions = new Map(list(after.retakes).map((r) => [suggestionKey(r), r]));
  const suggestionRows = [...new Set([...beforeSuggestions.keys(), ...afterSuggestions.keys()])]
    .filter(Boolean).sort().map((key) => ({
      key,
      label: suggestionLabel(beforeSuggestions.get(key) || afterSuggestions.get(key)),
      before: beforeSuggestions.has(key),
      after: afterSuggestions.has(key),
    }));

  const binding = {
    modelSha: sameModel ? beforeModel : null,
    scopeKey: scopeKeyAfter || scopeKeyBefore || null,
    before: {
      modelSha: beforeModel || null, photoHash: text(before.binding?.photoHash) || null,
      taskId: text(before.binding?.taskId || before.task?.id) || null,
    },
    after: {
      modelSha: afterModel || null, photoHash: text(after.binding?.photoHash) || null,
      taskId: text(after.binding?.taskId || after.task?.id) || null,
    },
  };
  return {
    comparable: comparable && matched.length > 0,
    notes,
    rows,
    suggestionRows,
    before: { ...fBefore, binding: before.binding || null },
    after: { ...fAfter, binding: after.binding || null },
    identityAccepted: false,
    applied: 0,
    autoTargetsChanged,
    truncated: fBefore.truncated || fAfter.truncated,
    insufficient: fBefore.insufficient || fAfter.insufficient,
    binding,
  };
}

// ------------------------------------------------------------------ 页面控制器
//
// 状态只留在当前页面/当前会话内：不写 localStorage、不写用户文件、不把旧会话的快照带过来。
// 上传后立刻让原复核结论失效；登记成功也不冒充复核成功，必须另起 photo-part-review。
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const shortSha = (s) => (typeof s === 'string' && s ? s.slice(0, 12) : '—');
const shortText = (s, n = 140) => (text(s).length > n ? `${text(s).slice(0, n)}…` : text(s));

function taskFailure(task, fallback = '任务未成功') {
  const code = text(task?.error?.code);
  const error = text(task?.error?.message);
  const resultErrors = list(task?.result?.errors)
    .map((e) => (isRecord(e) ? (e.msg || e.message || e.code) : e)).filter(Boolean).join('；');
  return [code && `[${code}]`, error || resultErrors || fallback].filter(Boolean).join(' ');
}

function compareHTML(compare) {
  if (!isRecord(compare)) return '';
  const notes = compare.notes.map((n) => `<li>${esc(shortText(n, 240))}</li>`).join('');
  const flags = [
    compare.comparable ? '<span class="sl-tag ok">同模型同范围，已按实例/件号/位姿对齐</span>' : '<span class="sl-tag attn">当前不可比</span>',
    compare.truncated ? '<span class="sl-tag attn">候选已截断</span>' : '',
    compare.insufficient ? '<span class="sl-tag attn">证据不足/弃权</span>' : '',
    compare.autoTargetsChanged ? '<span class="sl-tag attn">自动目标已变化</span>' : '',
  ].filter(Boolean).join('');
  const rows = compare.rows.map((row) => {
    const value = (v) => (v ? `rank ${num(v.rank) ?? '—'} / baseRank ${num(v.baseRank) ?? '—'} / fineDelta ${num(v.fineDelta) ?? '—'} · 支持 ${num(v.support) ?? '—'} / 回退 ${num(v.regress) ?? '—'}` : '未进入该次排名（rank/baseRank/fineDelta 均不可比）');
    const status = row.status === 'added' ? ' · 补拍后新增整组方案'
      : row.status === 'removed' ? ' · 补拍前方案未再入榜' : '';
    return `<div class="spr-retake-row" data-spr-retake-status="${esc(row.status || 'matched')}">
      <strong>${esc(row.label)}</strong>
      <span class="sub">补拍前 ${esc(value(row.before))}</span>
      <span class="sub">补拍后 ${esc(value(row.after))}${esc(status)}</span>
    </div>`;
  }).join('');
  const suggestions = compare.suggestionRows.map((row) => `<li>${esc(row.label)} · 补拍前 ${row.before ? '有' : '无'} / 补拍后 ${row.after ? '有' : '无'}</li>`).join('');
  const binding = compare.binding || {};
  const bindingLine = `绑定模型 ${shortSha(binding.modelSha || binding.after?.modelSha)} · 补拍前照片 ${shortSha(binding.before?.photoHash)} → 补拍后照片 ${shortSha(binding.after?.photoHash)} · 复核任务 ${text(binding.before?.taskId) || '—'} → ${text(binding.after?.taskId) || '—'}；任一项变化即撤下本比较。`;
  return `<div class="spr-retake-compare" data-spr-retake-compare
      data-spr-compare-model="${esc(binding.modelSha || binding.after?.modelSha || '')}"
      data-spr-compare-photo="${esc(binding.after?.photoHash || '')}"
      data-spr-compare-task="${esc(binding.after?.taskId || '')}"
      data-spr-before-photo="${esc(binding.before?.photoHash || '')}">
      <div class="spr-badges">${flags}</div>
      ${notes ? `<ul class="spr-list">${notes}</ul>` : ''}
      <p class="sub">决策：${esc(compare.before?.decision || '—')} → ${esc(compare.after?.decision || '—')}；usedFine：${compare.before?.usedFine ? 'true' : 'false'} → ${compare.after?.usedFine ? 'true' : 'false'}（精细几何${compare.after?.usedFine ? '已用且未截断' : '未作为完整证据'}）。identityAccepted=${compare.identityAccepted}，applied=${compare.applied}。</p>
      <p class="sub">${esc(bindingLine)}</p>
      ${rows ? `<div class="spr-retake-rows">${rows}</div>` : '<p class="sub">没有可对齐的候选变更。</p>'}
      ${suggestions ? `<div class="spr-retake-suggestions-diff"><strong>建议变化（按稳定机位/目标键）</strong><ul class="spr-list">${suggestions}</ul></div>` : ''}
      <p class="spr-note">名次与 fineDelta 只是人工复核线索；身份未确认，交付/验收状态不变。条目按实例号 + 件号 + 真实位姿对齐完整候选方案，不按 H 编号或单件共享关系拼接。</p>
    </div>`;
}

/**
 * 创建补拍控制器。getReviewSnapshot 返回零件复核面板当前可用的只读快照；
 * suppressReview / adoptReviewTask 只切换「旧结论是否展示」，不写任何会话文件。
 */
export function createRetakeController({
  getState = () => ({}),
  apiFetch = async () => ({ ok: false, text: '任务接口不可用' }),
  runTaskById = async () => ({ ok: false, text: '任务执行接口不可用' }),
  refreshAll = async () => {},
  onToast = () => {},
  getReviewSnapshot = () => null,
  suppressReview = () => {},
  adoptReviewTask = () => {},
} = {}) {
  let busy = false;
  let message = '';
  let messageTone = '';
  let currentSessionKey = null;
  let snapshot = null;              // 本次补拍前同一模型/范围的只读快照
  let pending = null;               // 已上传、绑定版本但尚未成功登记的照片
  let registered = null;            // 已登记但最近一次重新复核未成功的同一轮结果
  let comparison = null;            // 成功后才展示，且绑定模型/照片/复核任务
  let selectedSuggestion = null;
  let viewKey = '';

  function state() { return getState(); }
  function sessionOf(view) { return text(view.session || view.info?.session); }
  function clearAll() {
    snapshot = null; pending = null; registered = null; comparison = null;
    selectedSuggestion = null; message = ''; messageTone = ''; viewKey = '';
  }

  function setMessage(next, tone = '') {
    message = String(next || '');
    messageTone = tone;
  }

  function versionKey(info) {
    return {
      session: sessionOf({ session: text(info?.session) }),
      modelSha: text(info?.modelVersion?.sha),
      photoHash: text(info?.photoHash),
    };
  }

  function sameVersion(a, b) {
    return Boolean(a && b && a.modelSha && b.modelSha && a.modelSha === b.modelSha
      && a.photoHash && b.photoHash && a.photoHash === b.photoHash
      && (!a.session || !b.session || a.session === b.session));
  }

  function latestReviewTask(view) {
    const rows = list(view.tasks).filter((t) => isRecord(t) && text(t.kind) === PART_REVIEW_KIND);
    return rows.length ? rows[rows.length - 1] : null;
  }

  /** 版本/任务/断连一变就撤下旧比较与成功提示，禁止跨版本拼接。 */
  function invalidateComparison(view) {
    if (!comparison) return;
    const bound = comparison.binding || {};
    const now = versionKey(view.info);
    const latest = latestReviewTask(view);
    const stale = view.connection === 'down'
      || (bound.session && now.session && bound.session !== now.session)
      || (view.pageModelSha && now.modelSha && view.pageModelSha !== now.modelSha)
      || (bound.after?.modelSha && now.modelSha && bound.after.modelSha !== now.modelSha)
      || (bound.after?.photoHash && now.photoHash && bound.after.photoHash !== now.photoHash)
      || Boolean(latest && bound.after?.taskId && latest.id !== bound.after.taskId)
      || Boolean(latest && (latest.status !== 'ok' || latest.inputVersionCurrent === false));
    if (!stale) return;
    comparison = null;
    if (messageTone === 'ok') { message = ''; messageTone = ''; }
    if (registered && !sameVersion(registered.bind, now)) {
      registered = null;
      snapshot = null;
    }
  }

  function photoRows(info) {
    return list(info?.photos).filter((p) => isRecord(p) && text(p.file)).map((p) => ({
      file: text(p.file), sha256: text(p.sha256).toLowerCase(),
    }));
  }

  /** 上传后的 /api/info 与原集合相比，最多只能多出本次选中的那一张；重复上传允许零增量。 */
  function verifyUploadDelta(beforeInfo, afterInfo, upload) {
    const sha = text(upload.sha || upload.sha256).toLowerCase();
    const before = new Map(photoRows(beforeInfo).map((p) => [p.file, p.sha256]));
    const after = new Map(photoRows(afterInfo).map((p) => [p.file, p.sha256]));
    const matches = list(afterInfo?.photos).filter((p) => text(p?.sha256).toLowerCase() === sha);
    if (matches.length !== 1) return '上传摘要没有在 /api/info 照片集合中唯一出现，已停止登记';
    const added = [...after.entries()].filter(([file, digest]) => !before.has(file) || before.get(file) !== digest);
    const removed = [...before.entries()].filter(([file, digest]) => !after.has(file) || after.get(file) !== digest);
    if (removed.length || added.length > 1) return '上传期间照片集合发生了额外变化，已停止登记以免混入并发换版照片';
    if (added.length === 1) {
      const [file, digest] = added[0];
      if (digest !== sha) return '新增照片摘要与本次上传不一致，已停止登记';
      if (upload.duplicate) return '服务端报告内容重复，但照片集合出现新增文件，已停止登记';
      if (upload.file && file !== text(upload.file)) return '新增照片文件名与上传回执不一致，已停止登记';
    } else if (!upload.duplicate && ![...before.values()].includes(sha)) {
      return '照片集合没有记录本次上传且服务端未报告重复，已停止登记';
    }
    return null;
  }

  function alreadyListed(info, sha) {
    return list(info?.photos).find((p) => text(p?.sha256).toLowerCase() === text(sha).toLowerCase()
      && (text(p?.id) || Number.isFinite(p?.azimuth) || Number.isFinite(p?.elevation) || Number.isFinite(p?.roll))) || null;
  }

  /** 已登记照片重跑复核前必须重新核对 SHA / ID / 三个实测角，不能只凭内存状态放行。 */
  function verifyRegisteredPhoto(info, round) {
    const sha = text(round?.sha256).toLowerCase();
    const id = text(round?.photoId);
    const row = list(info?.photos).find((p) => text(p?.sha256).toLowerCase() === sha);
    if (!row || (id && text(row.id) !== id)) {
      return `登记回读失败：/api/info 中没有摘要 ${shortSha(sha)} 与登记编号 ${id || '—'} 对应的照片，不能重跑复核`;
    }
    for (const field of ['azimuth', 'elevation', 'roll']) {
      if (!Number.isFinite(row[field]) || row[field] !== round.angles?.[field]) {
        return `登记回读失败：/api/info 中的 ${field} 与登记时的实测值不一致，不能重跑复核`;
      }
    }
    return null;
  }

  function versionGuard(view, expected) {
    if (view.connection === 'down') return '本地服务连接已断开，已停止本次补拍；请恢复连接后重新操作。';
    if (view.active !== true) return '会话服务未连接，已停止本次补拍。';
    if (view.pageModelSha && expected.modelSha && view.pageModelSha !== expected.modelSha) {
      return '页面显示的模型不是会话当前版本，已停止本次补拍；请刷新或重新载入模型。';
    }
    if (text(view.info?.modelVersion?.sha) !== expected.modelSha) return '会话模型在补拍期间换版，已停止本次补拍；请重新核对后操作。';
    if (text(view.info?.photoHash) !== expected.photoHash) return '会话照片在补拍期间换版，已停止本次补拍；请重新核对后操作。';
    if (view.session && expected.session && view.session !== expected.session) return '会话已切换，已停止本次补拍。';
    return '';
  }

  async function createAndRun(kind, expected, params, note) {
    const created = await apiFetch('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind,
        expect: { modelSha: expected.modelSha, photoHash: expected.photoHash },
        params,
        note,
      }),
    });
    if (!created.ok) {
      throw new Error(`${created.text || created.body?.error || '服务端拒绝入队'}（${created.body?.code || `HTTP ${created.httpStatus ?? '?'}`}）`);
    }
    const task = created.body?.task;
    if (!task?.id) throw new Error('服务端没有返回任务编号，请刷新后重试');
    let finalTask = task;
    if (task.status === 'queued') {
      const run = await runTaskById(task.id);
      if (!run.ok) throw new Error(`任务 ${task.id} 已入队但未能执行：${run.text || run.body?.error || '请稍后刷新'}`);
      finalTask = run.body?.task || task;
    }
    return finalTask;
  }

  async function readInfo(expectedSession) {
    const r = await apiFetch('/api/info', { cache: 'no-store' });
    if (!r.ok) throw new Error(`无法读取会话快照：${r.text || r.body?.error || '请检查本地服务'}`);
    const info = r.body;
    if (info.ok === false) throw new Error('会话快照返回失败，已停止补拍流程');
    if (expectedSession && info.session && info.session !== expectedSession) throw new Error('会话已切换，已停止补拍流程');
    return info;
  }

  function captureSnapshot(view, scope) {
    const review = getReviewSnapshot();
    const result = isRecord(review?.result) ? review.result : null;
    const now = versionKey(view.info);
    const bound = result?.binding || {};
    const usable = result && (!bound.modelSha || bound.modelSha === now.modelSha)
      && (!bound.photoHash || bound.photoHash === now.photoHash);
    return {
      result: usable ? result : null,
      task: usable ? (review.task || null) : null,
      params: usable ? (review.params || review.task?.params || null) : null,
      taskId: usable ? text(review.task?.id || bound.taskId) || null : null,
      scope,
      session: now.session,
      modelSha: now.modelSha,
      photoHash: now.photoHash,
      note: usable ? '' : '补拍前没有与当前模型/照片绑定的成功复核结论',
    };
  }

  function compareWith(snap, result, task, scope) {
    const before = snap?.result ? {
      ...snap.result,
      binding: { ...(snap.result.binding || {}), taskId: snap.taskId || snap.task?.id || null },
    } : null;
    const after = result ? {
      ...result,
      binding: { ...(result.binding || {}), taskId: text(task?.id) || null },
    } : null;
    const out = compareReviewSnapshots(before, after, {
      beforeScope: snap?.scope || scope,
      afterScope: scope,
    });
    return { ...out, binding: { ...(out.binding || {}), session: snap?.session || '' } };
  }

  function checkTaskVersion(task, expected, label) {
    const v = task?.inputVersion || {};
    if (!v.modelSha || !v.photoHash || v.modelSha !== expected.modelSha || v.photoHash !== expected.photoHash) {
      throw new Error(`${label}绑定的模型/照片版本与本次补拍不一致，已停止后续流程`);
    }
    if (task?.inputVersionCurrent === false) throw new Error(`${label}执行期间版本已变化，结果不能作为本次补拍结论`);
    const binding = task?.result?.binding || {};
    if ((binding.modelSha && binding.modelSha !== expected.modelSha)
      || (binding.photoHash && binding.photoHash !== expected.photoHash)) {
      throw new Error(`${label}回执的模型/照片版本与本次补拍不一致，已停止后续流程`);
    }
  }

  function isAlreadyRegistered(task) {
    const raw = `${text(task?.error?.code)} ${text(task?.error?.message)}`;
    return /already-registered|已登记|已存在|重复登记/.test(raw);
  }

  function clearPhotoInputs(host, { keepFile = false } = {}) {
    if (!host) return;
    const file = host.querySelector('#spr-retake-file');
    if (file && !keepFile) file.value = '';
    for (const id of ['az', 'el', 'roll']) {
      const input = host.querySelector(`#spr-retake-${id}`);
      if (input) input.value = '';
    }
    const confirm = host.querySelector('#spr-retake-confirm');
    if (confirm) confirm.checked = false;
  }

  function suggestionRows() {
    const review = getReviewSnapshot();
    const rows = list(review?.result?.retakes);
    if (!rows.length) return '';
    return `<div class="spr-retake-suggest-list" role="group" aria-label="来自当前复核的补拍建议">${rows.map((r, i) => {
      const detail = text(r.kind) === 'detail';
      const label = suggestionLabel(r);
      return `<button type="button" class="spr-retake-suggestion" data-spr-retake-suggestion="${i}"
          ${detail ? 'disabled title="接口特写不能当作整机实测机位"' : ''} aria-pressed="${selectedSuggestion === i}">
          ${esc(label)}${detail ? ' · 接口特写（不用于整机登记）' : ' · 整机补拍方向（仅供参考）'}
        </button>`;
    }).join('')}</div>`;
  }

  function render() {
    const panel = document.querySelector('#session-loop');
    const host = panel?.querySelector('#spr-retake');
    if (!host) return;
    const view = state();
    const session = sessionOf(view);
    if (currentSessionKey !== null && currentSessionKey !== session) clearAll();
    currentSessionKey = session;
    if (!busy) invalidateComparison(view);
    const analysis = analyzeRetakeState({ ...view, pending });
    const guide = host.querySelector('#spr-retake-guide');
    const suggestions = host.querySelector('#spr-retake-suggestions');
    const status = host.querySelector('#spr-retake-status');
    const run = host.querySelector('#spr-retake-run');
    const cont = host.querySelector('#spr-retake-continue');
    const reset = host.querySelector('#spr-retake-reset');
    const file = host.querySelector('#spr-retake-file');
    const confirm = host.querySelector('#spr-retake-confirm');
    const compareSlot = host.querySelector('#spr-retake-compare');
    if (!guide || !suggestions || !status || !run || !cont || !reset || !file || !confirm || !compareSlot) return;

    const rows = [
      '规划方位/俯仰只供参考；三个角度必须由用户按实物实测填写，空白不会当作 0°，也不会自动带入建议值。',
      '每张新照片都要重新填写实测角度并单独勾选确认；已登记但复核失败时只能重跑复核，不能重复登记。',
      '接口特写、模块或内部照不能伪装成整机实测补拍；只选择整机照片并用人工实测角度登记。',
      '登记只追加一行受控清单，不会重建清单、不改模型；登记成功后会另起只读复核任务，登记本身不是复核结论。',
      ...analysis.blockers,
    ];
    if (analysis.pendingStale) rows.push('当前上传/登记对应的模型、照片或会话版本已变化，不能继续；请重新选择照片并重新实测确认。');
    guide.textContent = rows.join('；');
    guide.dataset.tone = analysis.blockers.length || analysis.pendingStale ? 'attn' : '';
    const enabled = analysis.canSubmit && !busy;
    for (const input of host.querySelectorAll('input')) input.disabled = !enabled;
    run.disabled = !enabled;
    reset.disabled = busy;
    const hasPending = Boolean(pending && !analysis.pendingStale);
    const hasRegistered = Boolean(registered && !analysis.pendingStale);
    cont.hidden = !hasPending && !hasRegistered;
    cont.disabled = !enabled || (!hasPending && !hasRegistered);
    cont.textContent = hasRegistered && !hasPending ? '重跑复核（不重复登记）' : '继续登记已上传照片';
    run.textContent = busy ? '补拍流程执行中…' : '上传 → 登记 → 重新复核';

    const statusText = message || (busy ? '正在执行补拍流程，请勿重复点击…'
      : hasPending ? `照片 ${shortSha(pending.sha256)} 已上传但未登记；可填写实测角度后点「继续登记」，不会重复上传。`
        : hasRegistered ? `照片 ${shortSha(registered.sha256)} 已登记（${text(registered.photoId) || '编号待核对'}），重新复核未成功；请按原范围点「重跑复核」，不要重复登记。`
          : '');
    status.hidden = !statusText;
    status.textContent = statusText;
    status.dataset.tone = messageTone || (hasPending || hasRegistered ? 'attn' : '');

    const nextKey = JSON.stringify([
      session, analysis.modelSha, analysis.photoHash, analysis.pendingStale, selectedSuggestion,
      getReviewSnapshot()?.result?.retakes || [], hasPending, hasRegistered, comparison,
    ]);
    if (nextKey !== viewKey || !suggestions.firstChild) {
      const focusKey = document.activeElement?.getAttribute?.('data-spr-retake-suggestion');
      viewKey = nextKey;
      suggestions.innerHTML = suggestionRows();
      compareSlot.innerHTML = compareHTML(comparison);
      if (focusKey) suggestions.querySelector(`[data-spr-retake-suggestion="${CSS.escape ? CSS.escape(focusKey) : focusKey}"]`)?.focus?.({ preventScroll: true });
    }
  }

  function inputValue(host, id) {
    return host.querySelector(`#spr-retake-${id}`)?.value ?? '';
  }

  function readAngles(host) {
    const raw = {
      azimuth: inputValue(host, 'az'), elevation: inputValue(host, 'el'), roll: inputValue(host, 'roll'),
    };
    return parseMeasuredAngles(raw);
  }

  function uploadedShaOf(...sources) {
    for (const source of sources) {
      const sha = text(source?.sha256);
      if (sha) return sha;
    }
    return null;
  }

  async function runFlow({ continueRegistered = false, retryReview = false } = {}) {
    if (busy) return;
    const view0 = state();
    const analysis0 = analyzeRetakeState({ ...view0, pending });
    if (!analysis0.canSubmit) {
      setMessage(analysis0.blockers[0] || '当前不能补拍登记', 'risk');
      render();
      return;
    }
    if ((continueRegistered || retryReview) && analysis0.pendingStale) {
      setMessage('当前上传/登记对应的版本已变化，不能继续；请重新选择照片并重新实测确认。', 'risk');
      render();
      return;
    }
    const host = document.querySelector('#spr-retake');
    if (!host) return;
    let anglesResult = null;
    // 重跑只沿用作废失败前的已登记值，不要求也不重写当前表单里的角度或勾选。
    if (!retryReview) {
      const confirm = host.querySelector('#spr-retake-confirm');
      if (!confirm?.checked) {
        setMessage('请先确认这是整机补拍图、三个角度均为人工实测；接口特写不能用于整机机位登记。', 'risk');
        render();
        return;
      }
      // 继续登记必须重新显式填写三个角度；清空或只填一部分都不能回退到上一次的值。
      anglesResult = readAngles(host);
      if (!anglesResult.ok) {
        setMessage(anglesResult.message, 'risk');
        render();
        host.querySelector(`#spr-retake-${anglesResult.field}`)?.focus?.({ preventScroll: true });
        return;
      }
    }

    let angles;
    let scope;
    let previous = null;
    let retry = null;
    if (retryReview) {
      retry = registered;
      if (!retry) {
        setMessage('没有可重跑的已登记复核；请重新选择照片补拍。', 'risk');
        render();
        return;
      }
      angles = retry.angles;
      scope = retry.scope;
    } else if (continueRegistered) {
      previous = pending;
      if (!previous) {
        setMessage('没有可继续登记的照片；请重新选择本地整机补拍图。', 'risk');
        render();
        return;
      }
      // 只沿用上传 SHA、版本绑定与 scope；角度一律用本次提交并通过校验的值。
      angles = anglesResult.value;
      previous = { ...previous, angles: { ...angles } };
      pending = previous;
      scope = previous.scope;
    } else {
      angles = anglesResult.value;
      comparison = null;
      registered = null;
      suppressReview('');
      const fresh = state();
      const review = getReviewSnapshot();
      scope = reviewScopeOf(review?.task || review)
        || reviewScopeOf(list(fresh.tasks).filter((t) => t?.kind === PART_REVIEW_KIND).slice().reverse()[0])
        || { mode: 'auto', params: { autoTargets: true }, label: '一键自动排查（未找到原复核范围，按自动排查重算）' };
      snapshot = captureSnapshot(fresh, scope);
    }
    if (!scope) {
      setMessage('无法确定原复核范围，已停止补拍；请先完成一次指定实例或自动排查。', 'risk');
      render();
      return;
    }

    busy = true;
    let stage = '版本核对';
    let registeredRound = null;
    let snapshotWasUsable = Boolean(snapshot?.result);
    setMessage('正在核对当前会话版本…');
    render();
    try {
      const initial = state();
      const expected = {
        session: sessionOf(initial),
        modelSha: text(initial.info?.modelVersion?.sha),
        photoHash: text(initial.info?.photoHash),
      };
      if (!expected.modelSha || !expected.photoHash) throw new Error('会话尚未报告当前模型/照片版本，请刷新后重试');
      let guard = versionGuard(initial, expected);
      if (guard) throw new Error(guard);
      const initialInfo = await readInfo(expected.session);

      if (retryReview) {
        // 登记回读失败后重跑复核，必须先在真实 /api/info 确认同一 SHA/ID/实测角确已写入。
        const info = initialInfo;
        const readbackError = verifyRegisteredPhoto(info, retry);
        if (readbackError) throw new Error(readbackError);
        const now = versionKey(info);
        if (!sameVersion(retry.bind, now)) throw new Error('登记后的模型或照片版本已变化，不能重跑原复核；请重新走补拍流程');
        stage = '重新复核';
        await refreshAll();
        guard = versionGuard(state(), retry.bind);
        if (guard) throw new Error(guard);
      } else {
        let bind = null;
        if (!continueRegistered) {
          stage = '上传';
          const file = host.querySelector('#spr-retake-file')?.files?.[0];
          if (!file) throw new Error('请先选择一张本地整机补拍图；不能只填角度');
          setMessage(`正在上传 ${file.name}…`);
          render();
          const bytes = new Uint8Array(await file.arrayBuffer());
          const upload = await apiFetch(`/api/photos?name=${encodeURIComponent(file.name)}`, {
            method: 'POST',
            headers: { 'content-type': file.type || 'application/octet-stream' },
            body: bytes,
          });
          if (!upload.ok) throw new Error(`上传失败：${upload.text || upload.body?.error || '服务端拒绝'}（${upload.body?.code || `HTTP ${upload.httpStatus ?? '?'}`}）；照片未进入补拍登记`);
          const sha = text(upload.body?.sha256);
          if (!isValidPhotoSha(sha)) throw new Error('服务端没有返回合法的小写 SHA-256，已停止登记；请核对上传响应后重试');
          stage = '上传后版本核对';
          const afterUpload = await readInfo(expected.session);
          const deltaError = verifyUploadDelta(initialInfo, afterUpload, {
            sha, file: text(upload.body?.file) || file.name, duplicate: upload.body?.duplicate === true,
          });
          if (deltaError) throw new Error(deltaError);
          const listedNow = alreadyListed(afterUpload, sha);
          if (listedNow) throw new Error(`摘要 ${shortSha(sha)} 已在照片清单中（${text(listedNow.id)}），不能重复登记；如需比对请直接重新复核。`);
          pending = {
            sha256: sha, file: text(upload.body?.file) || file.name,
            duplicateUpload: upload.body?.duplicate === true,
            angles: { ...angles }, scope, session: expected.session,
            modelSha: expected.modelSha, photoHash: expected.photoHash,
            boundPhotoHash: text(afterUpload.photoHash),
            awaitingVersionBind: true,
            photoFiles: photoRows(afterUpload),
          };
          suppressReview('补拍照片已上传，补拍前结论已只读留存，上传后不再作为当前结论；请完成登记与重新复核后查看变化。');
          setMessage(`照片 ${shortSha(sha)} 已上传${upload.body?.duplicate ? '（服务端内容重复，沿用已存原图）' : ''}；正在按真实会话版本绑定…`, 'attn');
          render();
          await refreshAll();
          const afterRefresh = await readInfo(expected.session);
          const deltaError2 = verifyUploadDelta(initialInfo, afterRefresh, {
            sha, file: text(upload.body?.file) || file.name, duplicate: upload.body?.duplicate === true,
          });
          if (deltaError2) throw new Error(deltaError2);
          const listedAfter = alreadyListed(afterRefresh, sha);
          if (listedAfter) throw new Error(`摘要 ${shortSha(sha)} 已在照片清单中（${text(listedAfter.id)}），不能重复登记；如需比对请直接重新复核。`);
          bind = {
            session: expected.session,
            modelSha: text(afterRefresh.modelVersion?.sha),
            photoHash: text(afterRefresh.photoHash),
          };
          guard = versionGuard(state(), { ...expected, photoHash: bind.photoHash });
          if (guard) throw new Error(guard);
          pending = {
            ...pending,
            boundPhotoHash: bind.photoHash, awaitingVersionBind: false,
            photoFiles: photoRows(afterRefresh), bind,
          };
        } else {
          stage = '登记版本核对';
          if (!previous?.bind) throw new Error('没有可继续登记的照片版本绑定；请重新选择同一文件');
          const info = await readInfo(expected.session);
          const now = versionKey(info);
          if (!sameVersion(previous.bind, now)) throw new Error('上传后的模型/照片版本已变化，不能继续登记；请重新选择照片');
          if (!samePhotoSet(photoSet(previous.photoFiles), photoSet(info.photos))) throw new Error('上传后的照片集合已变化，不能继续登记；请重新选择照片');
          bind = previous.bind;
        }

        const uploadSha = uploadedShaOf(previous, pending);
        stage = '登记';
        setMessage(`正在登记人工实测机位（方位 ${angles.azimuth}° / 俯仰 ${angles.elevation}° / roll ${angles.roll}°）…`);
        render();
        const regTask = await createAndRun(RETAKE_KIND, bind, {
          photoSha256: uploadSha, ...angles,
        }, '网页整机补拍：人工实测角度登记');
        checkTaskVersion(regTask, bind, '补拍登记任务');
        const regResult = regTask.result;
        if (regTask.status !== 'ok' || regResult?.stage !== RETAKE_KIND || regResult?.ok !== true) {
          if (isAlreadyRegistered(regTask)) {
            pending = null;
            suppressReview('');
            throw new Error('该照片已登记，未重复写入清单；如需复核请直接重新发起零件复核');
          }
          throw new Error(`补拍登记未成功：${taskFailure(regTask, '服务端未完成登记')}；照片已上传但未进入清单，可改角度后点「继续登记」。`);
        }
        if (text(regResult.photoSha256) !== uploadSha || !text(regResult.photoId)) {
          throw new Error('登记结果与上传摘要不一致，已停止后续复核；请核对任务详情后重试，勿重复登记。');
        }
        for (const field of ['azimuth', 'elevation', 'roll']) {
          if (regResult[field] !== angles[field]) throw new Error(`登记回执的 ${field} 与填写值不一致，已停止后续复核。`);
        }

        registeredRound = {
          sha256: uploadSha, photoId: text(regResult.photoId),
          angles: { ...angles }, scope, session: expected.session, bind,
        };
        registered = registeredRound;

        stage = '登记回读';
        pending = null;
        const afterRegister = await readInfo(expected.session);
        const readbackError = verifyRegisteredPhoto(afterRegister, registeredRound);
        if (readbackError) throw new Error(readbackError);
        const reviewBind = {
          session: expected.session,
          modelSha: text(afterRegister.modelVersion?.sha),
          photoHash: text(afterRegister.photoHash),
        };
        if (!sameVersion(bind, reviewBind)) throw new Error('登记后模型已换版，停止重新复核；请刷新后按新版本复核。');
        registeredRound.bind = reviewBind;
        registered = registeredRound;
      }

      const activeRound = retry || registeredRound;
      if (!activeRound) throw new Error('没有可复核的已登记照片');
      stage = '重新复核';
      await refreshAll();
      guard = versionGuard(state(), activeRound.bind);
      if (guard) throw new Error(guard);

      setMessage(`登记完成（${text(activeRound.photoId)}）；正在按原范围执行新的零件复核…`);
      render();
      const reviewTask = await createAndRun(PART_REVIEW_KIND, activeRound.bind, activeRound.scope.params,
        activeRound.scope.mode === 'auto' ? '补拍后网页自动零件排查' : `补拍后网页指定实例复核：${list(activeRound.scope.params.partIds).join(',')}`);
      checkTaskVersion(reviewTask, activeRound.bind, '重新复核任务');
      const reviewResult = reviewTask.result;
      if (reviewTask.status !== 'ok' || reviewResult?.stage !== PART_REVIEW_KIND || reviewResult?.ok !== true) {
        throw new Error(`登记已完成，但重新复核未成功：${taskFailure(reviewTask, '无可用复核结论')}；登记不等于复核，也不是交付结论。`);
      }
      let finalResult = reviewResult;
      if (!isRecord(finalResult)) {
        const detail = await apiFetch(`/api/tasks/${encodeURIComponent(reviewTask.id)}`);
        finalResult = detail.body?.task?.result;
      }
      adoptReviewTask({ ...reviewTask, result: finalResult });
      suppressReview('');
      comparison = compareWith(snapshot, finalResult, reviewTask, activeRound.scope);
      await refreshAll();
      pending = null;
      registered = null;
      snapshot = null;
      clearPhotoInputs(host);
      selectedSuggestion = null;
      setMessage(snapshotWasUsable
        ? '补拍登记与重新复核均完成；补拍前后变化仅供人工判断，未确认身份、未改变交付状态。'
        : '补拍登记与重新复核均完成；补拍前没有成功复核快照，无法给出前后变化。', 'ok');
      onToast('补拍登记完成，重新复核已执行；变化结论只供人工判断', false);
    } catch (err) {
      const suffix = registeredRound
        ? ' 登记已完成，请点「重跑复核（不重复登记）」按原范围重跑复核，勿重复登记。'
        : pending ? ' 照片已上传但未登记，可点「继续登记」重试，不会重复上传。'
          : '';
      setMessage(`补拍未全部完成（${stage}）：${err?.message || err}。${suffix}`, 'risk');
      onToast('补拍流程未全部完成', true);
    } finally {
      busy = false;
      render();
    }
  }

  function wire(panel) {
    if (!panel || panel.dataset.sprRetakeWired === '1') return;
    panel.dataset.sprRetakeWired = '1';
    panel.addEventListener('click', (e) => {
      const suggestion = e.target?.closest?.('[data-spr-retake-suggestion]');
      if (suggestion && !suggestion.disabled) {
        selectedSuggestion = Number(suggestion.getAttribute('data-spr-retake-suggestion'));
        const rows = list(getReviewSnapshot()?.result?.retakes);
        const r = rows[selectedSuggestion];
        setMessage(r ? `已选建议：${suggestionLabel(r)}。规划角度仅供参考，请按实物实测填写三个角度；不会自动预填。` : '', 'attn');
        render();
        panel.querySelector(`[data-spr-retake-suggestion="${selectedSuggestion}"]`)?.focus?.({ preventScroll: true });
        return;
      }
      if (e.target?.closest?.('#spr-retake-run')) { runFlow(); return; }
      if (e.target?.closest?.('#spr-retake-continue')) { runFlow({ continueRegistered: Boolean(pending), retryReview: Boolean(registered && !pending) }); return; }
      if (e.target?.closest?.('#spr-retake-reset')) {
        if (busy) return;
        clearAll();
        suppressReview('');
        const host = panel.querySelector('#spr-retake');
        if (host) {
          for (const input of host.querySelectorAll('input')) {
            if (input.type === 'checkbox') input.checked = false;
            else input.value = '';
          }
        }
        setMessage('已清空本机补拍输入；会话照片与清单未改动。');
        render();
      }
    });
    // 换图必须是新一轮独立确认：清掉待登记状态、实测角度、勾选与旧比较，避免继承上一张的输入。
    panel.addEventListener('change', (e) => {
      if (busy || e.target?.id !== 'spr-retake-file') return;
      pending = null;
      registered = null;
      comparison = null;
      if (messageTone === 'ok') { message = ''; messageTone = ''; }
      clearPhotoInputs(panel.querySelector('#spr-retake'), { keepFile: true });
      setMessage('已更换待选照片；请为这张照片重新填写实测角度并独立勾选确认。', 'attn');
      render();
    });
  }

  return { render, wire, analyze: analyzeRetakeState, compare: compareReviewSnapshots };
}
