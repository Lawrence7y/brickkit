// 会话页照片工作流（Phase 40D）：状态驱动引导、阻断说明、白名单任务串行触发与失败恢复。
import { createCycleView } from './session-cycle.js';
//
// 约束与边界：
//   · 只走 `/api/tasks` + `/api/tasks/:id/run` + `/api/tasks/:id/cancel` 白名单：
//     photo-inspect / photo-validate / photo-diagnose / photo-diff / photo-export；
//   · 不修改模型、不猜 roll、不降级导出/交付门禁、不自动重试失败任务；
//   · 无清单才传 init=true，已有已标定清单严禁覆盖（init=false，不传 forceReinit）；
//   · 本模块顶层无 DOM 副作用，纯函数可直接导入单测。

export const WORKFLOW_KINDS = Object.freeze([
  'photo-inspect',
  'photo-validate',
  'photo-diagnose',
  'photo-diff',
  'photo-export',
]);

export const EXPORT_KINDS = Object.freeze(['viewer', 'booklet', 'ldraw']);

export const EXPORT_KIND_LABELS = Object.freeze({
  viewer: '3D 网页',
  booklet: '拼装图纸',
  ldraw: 'LDraw 文件',
});

const POSE_CRITICAL_KINDS = new Set(['exterior', 'bottom']);
const WORKFLOW_KIND_SET = new Set(WORKFLOW_KINDS);

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/**
 * 统一判定服务端状态 / 本地页面模型是否对应当前会话版本。
 * 所有“旧成功文案”（闭环完成、对账通过、交付就绪、导出可下载）都必须先过这道闸。
 */
export function analyzeVersionFreshness({
  info = {}, status = {}, pageModelSha = null, connection = 'live', lastError = null,
} = {}) {
  const inf = info && typeof info === 'object' ? info : {};
  const st = status && typeof status === 'object' ? status : {};
  const modelStale = st.statusModelStale === true
    || inf.statusModelStale === true
    || st._meta?.modelStale === true;
  const photoHashNow = inf.photoHash ?? null;
  const statusPhotoHash = st.photos?.photoHash ?? null;
  const photoStale = Boolean(statusPhotoHash && photoHashNow && statusPhotoHash !== photoHashNow);
  const modelShaNow = inf.modelVersion?.sha ?? null;
  const pageMismatch = Boolean(
    (pageModelSha && modelShaNow && pageModelSha !== modelShaNow)
    || (lastError?.path === '/api/model' && inf.hasModel !== false),
  );
  const modelUnparseable = (lastError?.path === '/api/model' && lastError?.code === 'model-unparseable')
    || inf.model?.parseOk === false;
  const connectionDown = connection === 'down';
  const expired = modelStale || photoStale || pageMismatch || connectionDown || modelUnparseable;

  let warning = null;
  if (connectionDown) {
    warning = '与本地服务连接已断开，当前显示的内容可能已过期；请先刷新并核对版本。';
  } else if (modelUnparseable) {
    warning = '会话模型 model.brick.json 无法解析，旧的校验/对账/交付结论均不可信。';
  } else if (modelStale && photoStale) {
    warning = '模型与照片集均已更新，旧的检查/校验/对账/导出结论对当前版本已失效，需重新运行。';
  } else if (modelStale) {
    warning = '模型已更新，当前状态摘要仍对应旧版模型，旧的校验/对账/导出结论不再有效。';
  } else if (photoStale) {
    warning = '照片集已更新，旧的检查/标定/对账结论已过期，需重新检查照片与机位。';
  } else if (pageMismatch) {
    warning = '画面显示的模型与会话当前版本不一致，请先「重新载入当前模型」。';
  }

  const key = [
    modelShaNow ?? '-',
    photoHashNow ?? '-',
    pageMismatch ? 'page-mismatch' : 'page-ok',
    connectionDown ? 'down' : 'up',
    modelUnparseable ? 'bad-model' : 'model-ok',
    modelStale ? 'model-stale' : 'model-current',
    photoStale ? 'photo-stale' : 'photo-current',
  ].join('|');
  return { modelStale, photoStale, pageMismatch, modelUnparseable, connectionDown, expired, warning, key };
}

const LOOP_STATE_MAP = Object.freeze({
  'pose-unknown': { short: '机位待确认', tone: 'sb-attn', label: '机位未标定（待确认）' },
  'evidence-missing': { short: '证据不全', tone: 'sb-attn', label: '证据不全（待确认）' },
  'validation-failed': { short: '验证未通过', tone: 'sb-risk', label: '验证未通过' },
  'pending-confirmation': { short: '待确认', tone: 'sb-attn', label: '待确认（尚未出结论）' },
  completed: { short: '可导出（当前版本）', tone: 'sb-ok', label: '可导出（当前版本）' },
});

/**
 * 根据版本新鲜度对状态摘要做统一的“旧成功文案失效”处理。
 * 顶栏 loop/diff、五值状态、交付性质均从这里取口径，避免多处各自判 stale。
 */
export function deriveStaleAwareStatus({ status = {}, freshness = null } = {}) {
  const st = status && typeof status === 'object' ? status : {};
  const f = freshness || analyzeVersionFreshness({ status: st });
  const reasons = Array.isArray(st.loopReasons) ? st.loopReasons
    : (Array.isArray(st.exportGate?.reasons) ? st.exportGate.reasons : []);
  const state = st.loopState;
  const original = state ? (LOOP_STATE_MAP[state] || { short: '待确认', tone: 'sb-attn', label: '待确认（结论状态未识别）' }) : null;

  let loop = null;
  if (original) {
    const expired = f.expired;
    const expiredSuccess = expired && state === 'completed';
    const base = expiredSuccess
      ? {
        short: '旧版结论失效',
        tone: f.connectionDown || f.modelUnparseable ? 'sb-risk' : 'sb-attn',
        label: '旧版结论已失效（需重跑）',
      }
      : original;
    const baseNote = state === 'completed'
      ? '「可导出」表示机位、结构校验、视觉对账三项都有当前版本的证据；导出成功不等于验收通过，验证结论另看校验与对账。'
      : '结论来自本会话最近一次处理结果；没有对应证据时一律按「待确认」显示，不上调为通过。';
    loop = {
      state: expiredSuccess ? 'stale' : state,
      ...base,
      title: [base.label, expired ? f.warning : null, ...reasons].filter(Boolean).join('\n'),
      // 只让旧成功文案失效；失败/待确认文案如实保留，只追加过期提示。
      note: expired
        ? (expiredSuccess
          ? `${f.warning || '当前状态已过期'} 请按最新状态重新执行检查、校验与对账。`
          : `${baseNote} ${f.warning || '当前状态已过期'} 请刷新核对版本。`)
        : baseNote,
    };
  }

  const diffRaw = st.diff || {};
  const score = Number(diffRaw.score);
  const hasScore = diffRaw.score != null && Number.isFinite(score);
  let diff = { hidden: true, text: '', tone: '', title: '' };
  if (hasScore) {
    // 与 deriveWorkflowState 的 diffOk 同口径：score 有限且 >=0.6、gatePassed === true、服务端未判失败。
    const low = score < 0.6;
    const structureFailed = diffRaw.gatePassed !== true;
    const serverFailed = diffRaw.ok !== true;
    const passed = !low && !structureFailed && !serverFailed;
    const suffix = passed ? '（双门槛通过）'
      : low ? '（未达 0.6）'
        : structureFailed ? '（结构门禁未过）'
          : '（服务端未判通过）';
    if (f.expired && !passed) {
      // 旧成功文案失效；失败文案如实保留，只追加过期提示。
      diff = {
        hidden: false,
        text: `对账 ${score.toFixed(3)}${suffix}`,
        tone: serverFailed ? 'sb-risk' : 'sb-attn',
        title: `${f.warning || '当前状态已过期'}；分数只是趋势参考，不是验收通过；需要通过需同时满足总分 ≥ 0.6 与单视角结构门禁。`,
      };
    } else {
      diff = {
        hidden: false,
        text: `对账 ${score.toFixed(3)}${f.expired ? '（旧版结论已失效）' : suffix}`,
        tone: f.expired
          ? (f.connectionDown || f.modelUnparseable ? 'sb-risk' : 'sb-attn')
          : (passed ? 'sb-ok' : (serverFailed ? 'sb-risk' : 'sb-attn')),
        title: passed && !f.expired
          ? '服务端对账结论：总分 ≥ 0.6 且单视角结构门禁通过（仍不等于人工确认）'
          : '分数只是趋势参考，不是验收通过；需要通过需同时满足总分 ≥ 0.6 与单视角结构门禁。',
      };
    }
  } else if (diffRaw.note) {
    diff = { hidden: false, text: '对账仅有趋势记录', tone: 'sb-attn', title: String(diffRaw.note) };
  }

  const deliveryRaw = st.delivery;
  let delivery = { visible: false, dataset: '', text: '', stale: false };
  if (deliveryRaw && typeof deliveryRaw.formal === 'boolean') {
    if (f.expired) {
      delivery = {
        visible: true,
        dataset: 'stale',
        stale: true,
        text: f.warning
          ? `交付性质：旧版结论已失效（${f.warning}），需按当前版本重新校验/对账后确认。`
          : '交付性质：旧版结论已失效，需按当前版本重新校验/对账后确认。',
      };
    } else if (deliveryRaw.formal === true) {
      delivery = { visible: true, dataset: 'formal', stale: false, text: '交付性质：正式交付（机位覆盖齐备且结构/视觉门禁全过）。' };
    } else {
      const reasonsText = Array.isArray(deliveryRaw.reasons) ? deliveryRaw.reasons.slice(0, 3).join('；') : '';
      delivery = {
        visible: true,
        dataset: 'draft',
        stale: false,
        text: `交付性质：草稿预览（非正式交付）${reasonsText ? `——${reasonsText}` : ''}`,
      };
    }
  }

  return { freshness: f, loop, diff, delivery };
}

function isClosedPhoto(p) {
  return !p?.state || p.state === 'closed';
}

function isCriticalKind(p) {
  return POSE_CRITICAL_KINDS.has(p?.kind || 'exterior');
}

/**
 * 归一化导出格式列表：只保留协议允许的 viewer / booklet / ldraw，保序去重。
 */
export function normalizeExportKinds(kinds) {
  const list = Array.isArray(kinds) ? kinds : [];
  const out = [];
  for (const k of EXPORT_KINDS) {
    if (list.includes(k)) out.push(k);
  }
  return out;
}

/**
 * 判定当前会话的照片清单与机位标定状态。
 * 规则：
 *   · 默认相机（az=0/el=0 无 roll）一律算 assumed，不算已标定；
 *   · 只要清单或 status.pose 里存在任意带实测 roll 的记录，hasCalibratedManifest=true，
 *     严禁后续再传 init=true 覆盖清单。
 */
export function analyzeManifestState(info = {}, status = {}, tasks = []) {
  const photos = Array.isArray(info?.photos) ? info.photos : [];
  const photoCount = Number.isFinite(info?.photoCount) ? info.photoCount : photos.length;
  const statusPhotos = status?.photos || {};
  const statusPose = status?.pose || {};
  const evidenceMissing = Array.isArray(status?.evidence?.missing) ? status.evidence.missing : [];
  const statusPhotoStale = analyzeVersionFreshness({ info, status }).photoStale;

  const missingManifestInEvidence = evidenceMissing.some((m) => /缺少照片清单|清单为空/.test(String(m)));
  const latestInspect = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && t.kind === 'photo-inspect' && t.inputVersionCurrent !== false)
    .slice(-1)[0] || null;
  const failedManifestMissing = latestInspect?.status === 'failed' && latestInspect?.error?.code === 'manifest-missing';

  const infoHasManifestMeta = photos.some((p) => p && (
    (typeof p.id === 'string' && p.id.length > 0)
    || Number.isFinite(p.azimuth)
    || Number.isFinite(p.elevation)
    || Number.isFinite(p.roll)
  ));
  const statusHasManifest = Boolean(statusPhotos.manifestSha256)
    || Number(statusPose.total) > 0
    || (Array.isArray(statusPose.photos) && statusPose.photos.length > 0);

  // 逐张统计（以 info.photos + status.pose 合并，保守判定：缺任一关键照片的 roll 即不算 passed）
  let infoCalibrated = 0;
  let infoAssumed = 0;
  let infoUnknown = 0;
  let infoCritical = 0;
  let unlistedCount = 0;

  for (const p of photos) {
    if (!p) continue;
    const hasMeta = (typeof p.id === 'string' && p.id.length > 0)
      || Number.isFinite(p.azimuth)
      || Number.isFinite(p.elevation)
      || Number.isFinite(p.roll);
    if (!hasMeta) {
      unlistedCount += 1;
      continue;
    }
    if (!isCriticalKind(p) || !isClosedPhoto(p)) continue;
    infoCritical += 1;
    if (!Number.isFinite(p.azimuth) || !Number.isFinite(p.elevation)) infoUnknown += 1;
    else if (!Number.isFinite(p.roll)) infoAssumed += 1;
    else infoCalibrated += 1;
  }

  const statusMeasured = Number.isFinite(statusPose.measured) ? statusPose.measured : 0;
  const statusAssumed = Array.isArray(statusPose.assumed) ? statusPose.assumed.length : 0;
  const statusUnknown = Array.isArray(statusPose.unknown) ? statusPose.unknown.length : 0;
  const statusPosePhotos = Array.isArray(statusPose.photos) ? statusPose.photos : [];
  const statusHasMeasuredRow = statusPosePhotos.some((p) => p && (Number.isFinite(p.roll) || p.poseSource === 'measured'));

  const hasCalibratedManifest = infoCalibrated > 0 || statusMeasured > 0 || statusHasMeasuredRow;
  // 注意：如果已有实测 roll 记录，绝不允许被判定为「无清单而自动 init」
  const hasManifest = hasCalibratedManifest || (!missingManifestInEvidence && !failedManifestMissing && (infoHasManifestMeta || statusHasManifest));

  let posePassed = false;
  let assumedCount = statusAssumed;
  let unknownCount = statusUnknown;
  let measuredCount = statusMeasured;

  if (infoHasManifestMeta && infoCritical > 0) {
    assumedCount = infoAssumed;
    unknownCount = infoUnknown;
    measuredCount = infoCalibrated;
    posePassed = hasManifest && unlistedCount === 0 && infoAssumed === 0 && infoUnknown === 0 && infoCalibrated > 0
      && (!statusPhotoStale || infoCritical >= photoCount);
  } else if (hasManifest && !statusPhotoStale) {
    posePassed = statusPose.passed === true;
  }

  const allowInit = !hasManifest && !hasCalibratedManifest;

  return {
    photoCount,
    hasPhotos: photoCount > 0,
    hasManifest,
    hasCalibratedManifest,
    allowInit,
    statusPhotoStale,
    unlistedCount,
    posePassed,
    measuredCount,
    assumedCount,
    unknownCount,
    canCalibrateAssumed: hasManifest && assumedCount > 0,
  };
}

function sameJsonArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

/**
 * 判断某个已排队的任务是否可直接复用执行，避免重复排队同一操作。
 */
export function findReusableQueuedTask(tasks, kind, params = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  return list.find((t) => {
    if (!t || t.kind !== kind || t.status !== 'queued') return false;
    if (t.inputVersionCurrent === false) return false;
    const tp = t.params || {};
    if (kind === 'photo-inspect') {
      return Boolean(tp.init) === Boolean(params.init) && Boolean(tp.calibrate) === Boolean(params.calibrate);
    }
    if (kind === 'photo-diagnose') {
      return Boolean(tp.render) === Boolean(params.render);
    }
    if (kind === 'photo-export') {
      const a = normalizeExportKinds(tp.exportKinds?.length ? tp.exportKinds : EXPORT_KINDS);
      const b = normalizeExportKinds(params.exportKinds?.length ? params.exportKinds : EXPORT_KINDS);
      return sameJsonArray(a, b);
    }
    return true;
  }) || null;
}

function latestTaskFor(tasks, kind) {
  const list = Array.isArray(tasks) ? tasks : [];
  let hit = null;
  for (const t of list) {
    if (!t || t.kind !== kind) continue;
    if (!hit || (t.seq ?? 0) >= (hit.seq ?? 0)) hit = t;
  }
  return hit;
}

function latestWorkflowTaskOf(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  let hit = null;
  for (const t of list) {
    if (!t || !WORKFLOW_KIND_SET.has(t.kind)) continue;
    if (!hit || (t.seq ?? 0) >= (hit.seq ?? 0)) hit = t;
  }
  return hit;
}

/**
 * 根据服务端快照 + 本地工作流瞬时状态推导照片工作流完整视图（纯函数）。
 */
export function deriveWorkflowState({
  active = false,
  info = {},
  status = {},
  model = null,
  pageModelSha = null,
  tasks = [],
  corrections = [],
  artifacts = [],
  connection = 'idle',
  lastError = null,
  uploadState = {},
  executors = null,
  wfState = {},
  selectedExportKinds = EXPORT_KINDS,
  diagnoseRender = false,
  cycle = null,
} = {}) {
  if (!active) {
    return { visible: false };
  }

  const taskList = Array.isArray(tasks) ? tasks : [];
  const artList = Array.isArray(artifacts) ? artifacts : [];
  const st = status && typeof status === 'object' ? status : {};
  const inf = info && typeof info === 'object' ? info : {};

  const freshness = analyzeVersionFreshness({ info: inf, status: st, pageModelSha, connection, lastError });
  const {
    modelStale: statusModelStale,
    photoStale: statusPhotoStale,
    pageMismatch: pageModelMismatch,
    modelUnparseable,
    connectionDown,
    warning: staleWarning,
  } = freshness;
  const modelShaNow = inf.modelVersion?.sha ?? null;
  const modelN = inf.modelVersion?.n ?? inf.version ?? null;
  const hasSessionModel = inf.hasModel === true && !modelUnparseable;

  const manifest = analyzeManifestState(inf, st, taskList);
  const { photoCount, hasPhotos, hasManifest, hasCalibratedManifest, allowInit } = manifest;
  const isScaffoldPlaceholder = st.reconstruction === 'scaffold-placeholder';

  const versionExpired = statusModelStale || statusPhotoStale;
  const evidenceMissing = Array.isArray(st.evidence?.missing) ? st.evidence.missing : [];
  const checkBinding = st.evidence?.checkBinding ?? 'absent';

  const inspectDone = hasManifest
    && !statusPhotoStale
    && evidenceMissing.length === 0
    && (checkBinding === 'match' || checkBinding === 'model-stale' || (statusModelStale && checkBinding !== 'stale' && checkBinding !== 'unbound'));

  // 校验（只认绑定到当前版本的服务端结果）
  const gateReasons = Array.isArray(st.exportGate?.reasons) ? st.exportGate.reasons : [];
  const validateUnbound = gateReasons.some((r) => /没有与当前版本绑定的 validate/.test(String(r)));
  const validateRanForCurrent = Boolean(st.validate) && !versionExpired && !validateUnbound;
  const scaleFailed = st.scale?.available === true && st.scale?.ok === false;
  const validateOk = validateRanForCurrent
    && st.validate.ok === true
    && Number(st.validate.errors || 0) === 0
    && Number(st.validate.structuralTotal || 0) === 0
    && !scaleFailed;
  const validateFailed = validateRanForCurrent && !validateOk;

  // 诊断
  const latestDiagTask = latestTaskFor(taskList, 'photo-diagnose');
  const diagnoseRanForCurrent = !versionExpired && (
    Boolean(st.diagnose)
    || Boolean(st.partF1 && st.partF1Reason !== 'part-f1-binding-stale')
    || Boolean(latestDiagTask && latestDiagTask.status === 'ok' && latestDiagTask.inputVersionCurrent !== false && !latestDiagTask.superseded)
  );
  const partF1Blocked = st.partF1Reason === 'part-f1-binding-stale'
    || (st.partF1 && st.partF1.gate && st.partF1.gate.ok !== true);

  // 视觉对账（只认绑定到当前版本的服务端结果）
  const diffUnbound = gateReasons.some((r) => /没有与当前版本绑定的 diff/.test(String(r)));
  const diffRanForCurrent = Boolean(st.diff) && !versionExpired && !diffUnbound;
  const diffOk = diffRanForCurrent
    && st.diff.ok === true
    && st.diff.gatePassed === true
    && Number(st.diff.score) >= 0.6;
  const diffFailed = diffRanForCurrent && !diffOk;

  // 纠正与观察清单阻断
  const corrSummary = inf.corrections || {};
  const openUnresolved = Number.isFinite(corrSummary.openUnresolved)
    ? corrSummary.openUnresolved
    : Number(st.corrections?.openUnresolved ?? 0);
  const staleApplied = Number.isFinite(corrSummary.staleApplied)
    ? corrSummary.staleApplied
    : Number(st.corrections?.staleApplied ?? 0);
  const hasCorrectionBlocker = openUnresolved > 0 || staleApplied > 0;
  const hasObservationBlocker = Array.isArray(st.observationCheck?.errors)
    && st.observationCheck.errors.some((e) => e?.code === 'obs-poisoned-evidence' || e?.code === 'obs-diff-model-mismatch');

  // 导出门禁（严禁降低任何导出约束）
  const exportGatePassed = Boolean(
    hasSessionModel
    && !isScaffoldPlaceholder
    && !connectionDown
    && !versionExpired
    && !pageModelMismatch
    && manifest.posePassed
    && validateOk
    && diffOk
    && !hasCorrectionBlocker
    && !hasObservationBlocker
    && !partF1Blocked
    && st.exportGate?.passed === true
    && st.loopState === 'completed',
  );

  const currentExports = artList.filter((a) => a && a.stale !== true && EXPORT_KINDS.includes(a.kind));
  const hasCurrentExports = currentExports.length > 0;
  const staleExports = artList.filter((a) => a && a.stale === true && EXPORT_KINDS.includes(a.kind));

  const runningTask = taskList.find((t) => t && t.status === 'running') || null;
  const busy = Boolean(wfState.busy || runningTask || uploadState.running);

  const executorAvailable = (kind) => !Array.isArray(executors) || executors.includes(kind);
  const executorBlockMsg = (kind) => (Array.isArray(executors) && !executors.includes(kind)
    ? `服务端未注册 ${kind} 执行器`
    : null);

  // 版本提示
  const verParts = [];
  if (modelUnparseable) verParts.push('模型文件损坏');
  else if (hasSessionModel) verParts.push(`模型 v${modelN ?? '—'}`);
  else verParts.push('暂无模型初稿');
  verParts.push(`照片 v${inf.photoVersion ?? 0}（${photoCount} 张）`);
  const versionNote = verParts.join(' · ');

  // 过期提示由 analyzeVersionFreshness 统一口径（staleWarning 已解构），此处不再重复判定。

  // 收集可见阻断说明
  const blockers = [];
  if (modelUnparseable) {
    blockers.push('会话模型 model.brick.json 不是合法 JSON，已停止读取；修复后点「重新载入当前模型」。');
  } else if (!hasSessionModel) {
    blockers.push('会话缺少模型初稿（model.brick.json）：请先由智能体或脚本写入初稿模型，本页面不会自动生成模型。');
  }
  if (isScaffoldPlaceholder) {
    blockers.push('当前模型是脚手架占位骨架（scaffold-placeholder），仅作占位参考，导出门禁将拒绝导出。');
  }
  if (!hasPhotos) {
    blockers.push('会话中尚无照片，请先上传多角度实物照片或含原始文件的 .photos.json 清单。');
  } else {
    if (!hasManifest) {
      blockers.push('尚无照片清单 photos.json：需运行「检查照片与清单」生成初始清单（不会猜 roll）。');
    } else if (!manifest.posePassed) {
      if (manifest.assumedCount > 0) {
        blockers.push(`机位待标定：${manifest.assumedCount} 张外观/底视图缺 roll（默认初值不算校准），需真实标定。`);
      }
      if (manifest.unknownCount > 0) {
        blockers.push(`机位缺失：${manifest.unknownCount} 张照片缺少方位角或俯仰角，需先在照片对账面板或清单中补全初值。`);
      }
      if (manifest.unlistedCount > 0) {
        blockers.push(`有 ${manifest.unlistedCount} 张新上传照片尚未登记进清单，需检查或更新清单。`);
      }
    }
    if (evidenceMissing.length && !statusPhotoStale) {
      for (const m of evidenceMissing.slice(0, 3)) {
        if (!blockers.some((b) => b.includes(m))) blockers.push(m);
      }
    }
  }
  if (validateFailed) {
    const parts = [];
    if (st.validate.errors > 0) parts.push(`${st.validate.errors} 个错误`);
    if ((st.validate.structuralTotal || 0) > 0) parts.push(`${st.validate.structuralTotal} 处结构问题`);
    if (scaleFailed) parts.push('量纲验收未通过');
    blockers.push(`结构校验未通过（${parts.join('、') || '存在结构问题'}），需修正模型后重跑校验。`);
  }
  if (diffFailed) {
    const reasons = Array.isArray(st.diff?.reasons) && st.diff.reasons.length ? st.diff.reasons.join('；') : '未达总分 ≥ 0.6 与单视角门禁';
    blockers.push(`视觉对账未通过：${reasons}。`);
  }
  if (partF1Blocked) {
    blockers.push(st.partF1Reason === 'part-f1-binding-stale'
      ? '真值绑定已变更，需重跑诊断以更新 Part F1 结论。'
      : `零件级门禁未通过（${st.partF1?.gate?.code || 'part-f1-low'}）。`);
  }
  if (hasCorrectionBlocker) {
    blockers.push(`存在未结算纠正：待处理 ${openUnresolved} 条${staleApplied ? `、旧版待确认 ${staleApplied} 条` : ''}，结算前不能正式交付或完成闭环。`);
  }
  if (hasObservationBlocker) {
    blockers.push('观察清单证据与当前对账冲突，请核对观察清单后重跑对账。');
  }
  if (!exportGatePassed && hasSessionModel && hasPhotos && manifest.posePassed && validateOk && diffOk && !versionExpired && !hasCorrectionBlocker && !hasObservationBlocker && !isScaffoldPlaceholder) {
    for (const r of gateReasons.slice(0, 3)) blockers.push(r);
  }

  // 交付性质提示（保留草稿/正式区分与占位提醒）
  let deliveryNotice = null;
  if (isScaffoldPlaceholder) {
    deliveryNotice = '占位提示：当前模型为脚手架占位骨架（未通过真实零件重建），不可导出验收。';
  } else if (st.delivery && typeof st.delivery.formal === 'boolean' && !versionExpired) {
    if (st.delivery.formal) {
      deliveryNotice = '交付门禁：正式交付就绪（机位覆盖齐备且结构/视觉/纠正门禁全部通过）。';
    } else {
      const dr = Array.isArray(st.delivery.reasons) ? st.delivery.reasons.slice(0, 2).join('；') : '';
      deliveryNotice = `交付门禁：草稿预览（非正式交付）${dr ? `——${dr}` : ''}`;
    }
  } else if (hasSessionModel && (!validateRanForCurrent || !diffRanForCurrent || !manifest.posePassed)) {
    deliveryNotice = '状态说明：当前处于未验证/草稿阶段，需完成标定、校验与对账并满足门禁后才可导出。';
  }

  // 导出格式选择
  const chosenExportKinds = normalizeExportKinds(selectedExportKinds);
  const exportBlockedReason = !exportGatePassed
    ? (blockers[0] || '需先完成标定、结构校验与视觉对账并通过全部导出门禁')
    : (!chosenExportKinds.length ? '请至少选择一种导出格式（viewer / booklet / ldraw）' : executorBlockMsg('photo-export'));

  // 计算下一步主操作（状态驱动）
  const inspectParams = { init: allowInit, calibrate: false };
  const calibrateParams = { init: false, calibrate: true };
  const diagParams = { render: Boolean(diagnoseRender) };
  const exportParams = { exportKinds: chosenExportKinds };

  const inspectReusable = findReusableQueuedTask(taskList, 'photo-inspect', inspectParams);
  const calibrateReusable = findReusableQueuedTask(taskList, 'photo-inspect', calibrateParams);
  const validateReusable = findReusableQueuedTask(taskList, 'photo-validate', {});
  const diagnoseReusable = findReusableQueuedTask(taskList, 'photo-diagnose', diagParams);
  const diffReusable = findReusableQueuedTask(taskList, 'photo-diff', {});
  const exportReusable = findReusableQueuedTask(taskList, 'photo-export', exportParams);

  let phase = 'needs-inspect';
  let badge = { text: '待确认', tone: 'attn' };
  let headline = '按顺序完成照片工作流';
  let primary = {
    label: '刷新会话',
    action: 'refresh',
    kind: null,
    params: null,
    taskId: null,
    disabled: false,
    disabledReason: null,
  };

  if (connectionDown) {
    phase = 'disconnected';
    badge = { text: '连接断开', tone: 'risk' };
    headline = '与本地会话服务断开，请先刷新并恢复连接';
    primary = { label: '刷新并恢复', action: 'refresh', kind: null, params: null, taskId: null, disabled: false, disabledReason: null };
  } else if (modelUnparseable || pageModelMismatch) {
    phase = 'stale';
    badge = { text: modelUnparseable ? '模型异常' : '模型待重载', tone: 'risk' };
    headline = modelUnparseable ? '会话模型 JSON 无法解析，请修复后重载' : '页面模型不是会话最新版本，请先重载';
    primary = { label: '重新载入当前模型', action: 'reload-model', kind: null, params: null, taskId: null, disabled: false, disabledReason: null };
  } else if (runningTask) {
    phase = 'running';
    badge = { text: '执行中', tone: 'attn' };
    headline = `正在执行任务（${runningTask.id}），请等待完成`;
    primary = { label: '取消当前任务', action: 'cancel-task', kind: null, params: null, taskId: runningTask.id, disabled: false, disabledReason: null };
  } else if (uploadState.running) {
    phase = 'running';
    badge = { text: '上传中', tone: 'attn' };
    headline = `正在同步照片（${uploadState.done ?? 0}/${uploadState.total ?? 0}）…`;
    primary = { label: '照片上传中…', action: 'none', kind: null, params: null, taskId: null, disabled: true, disabledReason: '照片正在同步到会话' };
  } else if (!hasPhotos) {
    phase = 'needs-photos';
    badge = { text: '待上传照片', tone: 'attn' };
    headline = hasSessionModel
      ? '第 1 步：上传多角度实物照片（或含原始图片的 .photos.json）'
      : '第 1 步：可先上传实物照片；同时会话需要模型初稿（model.brick.json）';
    primary = { label: '上传照片', action: 'upload', kind: null, params: null, taskId: null, disabled: false, disabledReason: null };
  } else if (!hasSessionModel) {
    phase = 'needs-model';
    badge = { text: '缺少模型初稿', tone: 'risk' };
    headline = '已有照片，但会话缺少模型初稿（model.brick.json），无法标定/校验/对账';
    primary = !hasManifest && executorAvailable('photo-inspect')
      ? { label: '先检查照片与清单', action: 'inspect', kind: 'photo-inspect', params: inspectParams, taskId: inspectReusable?.id || null, disabled: busy, disabledReason: null }
      : { label: '刷新检测模型', action: 'refresh', kind: null, params: null, taskId: null, disabled: false, disabledReason: null };
  } else if (!hasManifest || statusPhotoStale || !inspectDone) {
    phase = 'needs-inspect';
    badge = { text: statusPhotoStale ? '需重新检查' : '待检查清单', tone: 'attn' };
    headline = allowInit
      ? '第 2 步：初始化照片清单并检查机位覆盖（只生成初值，不猜 roll）'
      : '第 2 步：检查照片清单与版本绑定（保留已有标定机位）';
    const exErr = executorBlockMsg('photo-inspect');
    primary = {
      label: inspectReusable ? '继续执行照片检查' : (allowInit ? '生成清单并检查' : '检查照片与清单'),
      action: 'inspect',
      kind: 'photo-inspect',
      params: inspectParams,
      taskId: inspectReusable?.id || null,
      disabled: busy || Boolean(exErr),
      disabledReason: exErr,
    };
  } else if (!manifest.posePassed) {
    phase = 'needs-pose';
    badge = { text: '机位待标定', tone: 'attn' };
    if (manifest.assumedCount > 0) {
      headline = `第 3 步：真实标定 ${manifest.assumedCount} 张缺 roll 照片的机位`;
      const exErr = executorBlockMsg('photo-inspect');
      primary = {
        label: calibrateReusable ? '继续执行机位标定' : '真实标定机位',
        action: 'calibrate',
        kind: 'photo-inspect',
        params: calibrateParams,
        taskId: calibrateReusable?.id || null,
        disabled: busy || Boolean(exErr),
        disabledReason: exErr,
      };
    } else {
      headline = '机位缺少方位角/俯仰角，请先在「照片对账」补全初值后重新检查';
      const exErr = executorBlockMsg('photo-inspect');
      primary = {
        label: '重新检查清单',
        action: 'inspect',
        kind: 'photo-inspect',
        params: inspectParams,
        taskId: inspectReusable?.id || null,
        disabled: busy || Boolean(exErr),
        disabledReason: exErr,
      };
    }
  } else if (!validateOk) {
    phase = validateFailed ? 'failed' : 'needs-validate';
    badge = { text: validateFailed ? '校验未通过' : (statusModelStale ? '版本已变待校验' : '待校验'), tone: validateFailed ? 'risk' : 'attn' };
    if (validateFailed) {
      headline = '结构校验未通过：可先运行诊断定位问题，或修正模型后重跑校验';
      const diagErr = executorBlockMsg('photo-diagnose');
      const valErr = executorBlockMsg('photo-validate');
      if (!diagnoseRanForCurrent && !diagErr) {
        primary = {
          label: diagnoseReusable ? '继续执行诊断' : '运行诊断排查',
          action: 'diagnose',
          kind: 'photo-diagnose',
          params: diagParams,
          taskId: diagnoseReusable?.id || null,
          disabled: busy,
          disabledReason: null,
        };
      } else {
        primary = {
          label: validateReusable ? '继续执行结构校验' : '重跑结构校验',
          action: 'validate',
          kind: 'photo-validate',
          params: {},
          taskId: validateReusable?.id || null,
          disabled: busy || Boolean(valErr),
          disabledReason: valErr,
        };
      }
    } else {
      headline = '第 4 步：运行结构校验（0 错 + 6 项结构审计全 0）';
      const exErr = executorBlockMsg('photo-validate');
      primary = {
        label: validateReusable ? '继续执行结构校验' : '运行结构校验',
        action: 'validate',
        kind: 'photo-validate',
        params: {},
        taskId: validateReusable?.id || null,
        disabled: busy || Boolean(exErr),
        disabledReason: exErr,
      };
    }
  } else if (!diffOk) {
    phase = diffFailed ? 'failed' : 'needs-diff';
    badge = { text: diffFailed ? '对账未过门槛' : '待视觉对账', tone: diffFailed ? 'risk' : 'attn' };
    if (diffFailed) {
      headline = '视觉对账未达双门槛：可运行诊断查看层厚/对称问题，调整模型后重跑对账';
      const diagErr = executorBlockMsg('photo-diagnose');
      const diffErr = executorBlockMsg('photo-diff');
      if (!diagnoseRanForCurrent && !diagErr) {
        primary = {
          label: diagnoseReusable ? '继续执行诊断' : '运行诊断分析',
          action: 'diagnose',
          kind: 'photo-diagnose',
          params: diagParams,
          taskId: diagnoseReusable?.id || null,
          disabled: busy,
          disabledReason: null,
        };
      } else {
        primary = {
          label: diffReusable ? '继续执行视觉对账' : '重跑视觉对账',
          action: 'diff',
          kind: 'photo-diff',
          params: {},
          taskId: diffReusable?.id || null,
          disabled: busy || Boolean(diffErr),
          disabledReason: diffErr,
        };
      }
    } else {
      headline = '第 5 步：运行视觉对账（验证总分 ≥ 0.6 且单视角门禁通过）';
      const exErr = executorBlockMsg('photo-diff');
      primary = {
        label: diffReusable ? '继续执行视觉对账' : '运行视觉对账',
        action: 'diff',
        kind: 'photo-diff',
        params: {},
        taskId: diffReusable?.id || null,
        disabled: busy || Boolean(exErr),
        disabledReason: exErr,
      };
    }
  } else if (partF1Blocked) {
    phase = 'failed';
    badge = { text: '零件级未通过', tone: 'risk' };
    headline = st.partF1Reason === 'part-f1-binding-stale'
      ? '真值/上界绑定已变，需重跑诊断刷新零件级指标'
      : '零件级门禁未通过，请查看诊断并调整模型';
    const diagErr = executorBlockMsg('photo-diagnose');
    primary = {
      label: '运行诊断更新 Part F1',
      action: 'diagnose',
      kind: 'photo-diagnose',
      params: diagParams,
      taskId: diagnoseReusable?.id || null,
      disabled: busy || Boolean(diagErr),
      disabledReason: diagErr,
    };
  } else if (hasCorrectionBlocker) {
    phase = 'needs-corrections';
    badge = { text: '待处理纠正', tone: 'attn' };
    headline = staleApplied > 0
      ? `有 ${staleApplied} 条旧版纠正需要「确认仍在」或「继续处理」`
      : `还有 ${openUnresolved} 条待处理纠正，结算后可完成闭环`;
    primary = { label: '定位到纠正列表', action: 'focus-corrections', kind: null, params: null, taskId: null, disabled: false, disabledReason: null };
  } else if (isScaffoldPlaceholder) {
    phase = 'failed';
    badge = { text: '占位骨架禁导', tone: 'risk' };
    headline = '当前模型为脚手架占位骨架，不能作为验收产物导出；需写入真实重建模型';
    primary = { label: '刷新检测模型', action: 'refresh', kind: null, params: null, taskId: null, disabled: false, disabledReason: null };
  } else if (exportGatePassed) {
    phase = hasCurrentExports ? 'exported' : 'ready-to-export';
    badge = {
      text: st.delivery?.formal === true ? (hasCurrentExports ? '已导出（正式）' : '可导出（正式）') : (hasCurrentExports ? '已导出（草稿）' : '可导出（草稿）'),
      tone: 'ok',
    };
    headline = hasCurrentExports
      ? `第 6 步完成：当前版本已有 ${currentExports.length} 个可下载产物`
      : (st.delivery?.formal === true
        ? '第 6 步：全部门禁已通过，可导出当前版本产物'
        : '第 6 步：导出前置已满足，可生成草稿预览产物（非正式交付）');
    if (hasCurrentExports) {
      primary = { label: '查看当前版本产物', action: 'focus-artifacts', kind: null, params: null, taskId: null, disabled: false, disabledReason: null };
    } else {
      primary = {
        label: exportReusable ? '继续执行导出' : '导出当前版本产物',
        action: 'export',
        kind: 'photo-export',
        params: exportParams,
        taskId: exportReusable?.id || null,
        disabled: busy || Boolean(exportBlockedReason),
        disabledReason: exportBlockedReason,
      };
    }
  } else {
    phase = 'needs-inspect';
    badge = { text: '待确认', tone: 'attn' };
    headline = gateReasons[0] || '请刷新或按步骤检查前置条件';
    primary = { label: '刷新会话', action: 'refresh', kind: null, params: null, taskId: null, disabled: false, disabledReason: null };
  }

  // 失败与断连恢复区
  const latestTask = latestWorkflowTaskOf(taskList);
  const lastFailure = wfState.lastFailure || null;
  const taskAbnormal = latestTask && ['failed', 'interrupted', 'stale'].includes(latestTask.status) && latestTask.inputVersionCurrent !== false
    ? latestTask
    : null;
  const showRecovery = Boolean(
    connectionDown
    || statusModelStale
    || statusPhotoStale
    || pageModelMismatch
    || lastFailure
    || taskAbnormal,
  );

  let recovery = { visible: false, title: '', message: '', details: null, actions: [] };
  if (showRecovery) {
    const recActions = [];
    let recTitle = '状态与失败恢复';
    let recMessage = '';
    let recDetails = null;

    if (connectionDown) {
      recTitle = '服务连接断开';
      recMessage = lastFailure?.text || '与本地服务连接中断，当前显示的内容可能已过期；恢复后请先刷新核对版本再继续操作。';
      recActions.push({ id: 'rec-refresh', label: '刷新并恢复连接', action: 'refresh' });
    } else if (lastFailure) {
      recTitle = lastFailure.title || '操作未完成';
      recMessage = lastFailure.text;
      recDetails = [lastFailure.code ? `错误码: ${lastFailure.code}` : null, lastFailure.details ? JSON.stringify(lastFailure.details) : null].filter(Boolean).join('\n') || null;
      if (lastFailure.code === 'version-conflict' || lastFailure.code === 'stale-input' || statusModelStale || statusPhotoStale) {
        recActions.push({ id: 'rec-refresh', label: '刷新并核对版本', action: 'refresh' });
      }
      if (pageModelMismatch) {
        recActions.push({ id: 'rec-reload', label: '重新载入当前模型', action: 'reload-model' });
      }
      if (lastFailure.code === 'manifest-missing' && !hasCalibratedManifest && executorAvailable('photo-inspect')) {
        recActions.push({
          id: 'rec-init-inspect',
          label: '初始化清单并检查',
          action: 'inspect',
          kind: 'photo-inspect',
          params: { init: true, calibrate: false },
        });
      } else if (lastFailure.retryAction && lastFailure.retryKind && executorAvailable(lastFailure.retryKind)) {
        // 严禁自动重试；只提供显式按钮让用户在确认原因后主动重试
        recActions.push({
          id: 'rec-retry',
          label: `重试${lastFailure.retryLabel || '当前步骤'}`,
          action: lastFailure.retryAction,
          kind: lastFailure.retryKind,
          params: lastFailure.retryParams || {},
        });
      }
      if (!recActions.some((a) => a.action === 'refresh')) {
        recActions.push({ id: 'rec-refresh', label: '刷新状态', action: 'refresh' });
      }
    } else if (taskAbnormal) {
      const code = taskAbnormal.error?.code || taskAbnormal.status;
      recTitle = taskAbnormal.status === 'stale' ? '任务因版本变化未执行'
        : taskAbnormal.status === 'interrupted' ? '任务已中断（未判定成功）'
          : '最近任务执行失败';
      recMessage = taskAbnormal.error?.message || `任务 ${taskAbnormal.id} 状态为 ${taskAbnormal.status}`;
      recDetails = code ? `错误码: ${code}` : null;
      recActions.push({ id: 'rec-refresh', label: '刷新状态', action: 'refresh' });
    } else {
      recTitle = '版本提示';
      recMessage = staleWarning || '状态或模型版本已变化，建议刷新核对。';
      if (pageModelMismatch) recActions.push({ id: 'rec-reload', label: '重新载入当前模型', action: 'reload-model' });
      recActions.push({ id: 'rec-refresh', label: '刷新会话', action: 'refresh' });
    }
    recovery = { visible: true, title: recTitle, message: recMessage, details: recDetails, actions: recActions };
  }

  // 6 个有序步骤卡状态
  const stepBusyOrDisabled = (kind, baseBlockedReason) => {
    if (busy) return { disabled: true, reason: '当前有操作或任务正在执行' };
    if (kind) {
      const ex = executorBlockMsg(kind);
      if (ex) return { disabled: true, reason: ex };
    }
    if (baseBlockedReason) return { disabled: true, reason: baseBlockedReason };
    return { disabled: false, reason: null };
  };

  const inspectStepGate = stepBusyOrDisabled(
    'photo-inspect',
    !hasPhotos ? '需先上传照片' : null,
  );
  const calibrateStepGate = stepBusyOrDisabled(
    'photo-inspect',
    !hasSessionModel ? '需先写入模型初稿'
      : !hasPhotos ? '需先上传照片'
        : !hasManifest ? '需先运行第 2 步生成或检查照片清单'
          : (manifest.assumedCount === 0 && manifest.unknownCount > 0) ? '照片缺少方位角/俯仰角，请先补全初值'
            : (manifest.posePassed && manifest.assumedCount === 0) ? '当前关键照片已标定（无需重复标定）'
              : null,
  );
  const validateStepGate = stepBusyOrDisabled(
    'photo-validate',
    !hasSessionModel ? '需先写入模型初稿' : null,
  );
  const diffStepGate = stepBusyOrDisabled(
    'photo-diff',
    !hasSessionModel ? '需先写入模型初稿'
      : !hasPhotos ? '需先上传照片'
        : !hasManifest ? '需先完成第 2 步检查照片清单'
          : null,
  );
  const exportStepGate = stepBusyOrDisabled('photo-export', exportBlockedReason);

  const steps = [
    {
      id: 'upload',
      num: 1,
      label: '上传',
      action: 'upload',
      kind: null,
      params: null,
      status: uploadState.running ? 'running' : (hasPhotos ? 'done' : 'current'),
      statusText: uploadState.running ? '同步中' : (hasPhotos ? `${photoCount} 张` : '待上传'),
      disabled: Boolean(uploadState.running || wfState.busy),
      disabledReason: uploadState.running ? '照片正在同步' : null,
      isNext: primary.action === 'upload',
    },
    {
      id: 'inspect',
      num: 2,
      label: '检查',
      action: 'inspect',
      kind: 'photo-inspect',
      params: inspectParams,
      status: runningTask?.kind === 'photo-inspect' && !runningTask?.params?.calibrate ? 'running'
        : statusPhotoStale ? 'stale'
          : inspectDone ? 'done'
            : !hasPhotos ? 'blocked'
              : 'current',
      statusText: runningTask?.kind === 'photo-inspect' && !runningTask?.params?.calibrate ? '执行中'
        : statusPhotoStale ? '需重查'
          : inspectDone ? '已核对'
            : !hasPhotos ? '缺照片'
              : (allowInit ? '待建表' : '待检查'),
      disabled: inspectStepGate.disabled,
      disabledReason: inspectStepGate.reason,
      isNext: primary.action === 'inspect',
    },
    {
      id: 'calibrate',
      num: 3,
      label: '标定',
      action: 'calibrate',
      kind: 'photo-inspect',
      params: calibrateParams,
      status: runningTask?.kind === 'photo-inspect' && runningTask?.params?.calibrate ? 'running'
        : statusPhotoStale ? 'stale'
          : manifest.posePassed ? 'done'
            : (!hasSessionModel || !hasPhotos || !hasManifest) ? 'blocked'
              : 'current',
      statusText: runningTask?.kind === 'photo-inspect' && runningTask?.params?.calibrate ? '标定中'
        : statusPhotoStale ? '待复核'
          : manifest.posePassed ? '已标定'
            : !hasSessionModel ? '缺模型'
              : !hasManifest ? '待检查'
                : (manifest.assumedCount > 0 ? `缺roll(${manifest.assumedCount})` : '缺初值'),
      disabled: calibrateStepGate.disabled,
      disabledReason: calibrateStepGate.reason,
      isNext: primary.action === 'calibrate',
    },
    {
      id: 'validate',
      num: 4,
      label: '校验',
      action: 'validate',
      kind: 'photo-validate',
      params: {},
      status: runningTask?.kind === 'photo-validate' ? 'running'
        : statusModelStale ? 'stale'
          : validateOk ? 'done'
            : validateFailed ? 'failed'
              : !hasSessionModel ? 'blocked'
                : 'current',
      statusText: runningTask?.kind === 'photo-validate' ? '校验中'
        : statusModelStale ? '旧版本'
          : validateOk ? '0错0构'
            : validateFailed ? '未通过'
              : !hasSessionModel ? '缺模型' : '待校验',
      disabled: validateStepGate.disabled,
      disabledReason: validateStepGate.reason,
      isNext: primary.action === 'validate',
    },
    {
      id: 'diff',
      num: 5,
      label: '对账',
      action: 'diff',
      kind: 'photo-diff',
      params: {},
      status: runningTask?.kind === 'photo-diff' ? 'running'
        : versionExpired ? 'stale'
          : diffOk ? 'done'
            : diffFailed ? 'failed'
              : (!hasSessionModel || !hasPhotos || !hasManifest) ? 'blocked'
                : 'current',
      statusText: runningTask?.kind === 'photo-diff' ? '对账中'
        : versionExpired ? '旧版本'
          : diffOk ? Number(st.diff.score).toFixed(2)
            : diffFailed ? '未达标'
              : (!hasSessionModel || !hasManifest) ? '未就绪' : '待对账',
      disabled: diffStepGate.disabled,
      disabledReason: diffStepGate.reason,
      isNext: primary.action === 'diff',
    },
    {
      id: 'export',
      num: 6,
      label: '导出',
      action: 'export',
      kind: 'photo-export',
      params: exportParams,
      status: runningTask?.kind === 'photo-export' ? 'running'
        : hasCurrentExports ? 'done'
          : exportGatePassed ? 'current'
            : staleExports.length > 0 ? 'stale'
              : 'blocked',
      statusText: runningTask?.kind === 'photo-export' ? '导出中'
        : hasCurrentExports ? `已出${currentExports.length}件`
          : exportGatePassed ? '可导出'
            : '门禁锁',
      disabled: exportStepGate.disabled,
      disabledReason: exportStepGate.reason,
      isNext: primary.action === 'export' || primary.action === 'focus-artifacts',
    },
  ];

  // 诊断工具条状态
  const diagGate = stepBusyOrDisabled(
    'photo-diagnose',
    !hasSessionModel ? '需先写入模型初稿'
      : !hasPhotos ? '需先上传照片'
        : !hasManifest ? '需先完成第 2 步检查照片清单'
          : null,
  );
  const diagnoseSummary = runningTask?.kind === 'photo-diagnose'
    ? '诊断执行中…'
    : diagnoseRanForCurrent
      ? `已跑诊断${Number.isFinite(st.diagnose?.prescriptions) ? `（${st.diagnose.prescriptions} 条处方）` : ''}`
      : '可选：诊断层厚、接缝与零件级指标';

  // 控制器在 setLive 时记录当时的版本指纹；版本变化后旧成功文案自动失效，回落到当前阶段文案。
  const liveText = wfState.liveVersionKey === freshness.key ? (wfState.liveMessage || '') : '';
  const liveAnnouncement = liveText || `${badge.text}：${headline}`;

  const cycleView = createCycleView(cycle || st.cycle || {}, {
    modelSha: inf.modelVersion?.sha,
    photoHash: inf.photoHash,
  });

  return {
    visible: true,
    phase,
    badge,
    versionNote,
    headline,
    staleWarning,
    blockers,
    deliveryNotice,
    primary,
    recovery,
    steps,
    manifest,
    freshness,
    cycle: cycleView,
    diagnose: {
      canRun: !diagGate.disabled,
      disabledReason: diagGate.reason,
      ranForCurrent: diagnoseRanForCurrent,
      render: Boolean(diagnoseRender),
      summaryText: diagnoseSummary,
    },
    exportOpts: {
      canExport: !exportStepGate.disabled,
      blockedReason: exportStepGate.reason,
      selectedKinds: chosenExportKinds,
      formal: st.delivery?.formal ?? null,
    },
    liveAnnouncement,
  };
}

/**
 * 在 `#session-loop` 靠前位置创建或获取工作流容器。
 */
export function ensureWorkflowContainer(panel) {
  if (!panel) return null;
  let host = panel.querySelector('#sl-workflow');
  if (host) return host;
  host = document.createElement('section');
  host.id = 'sl-workflow';
  host.className = 'sl-wf';
  host.setAttribute('aria-label', '照片工作流');
  host.tabIndex = -1;

  const anchor = panel.querySelector('#sl-delivery')
    || panel.querySelector('#sl-refresh-msg')
    || panel.querySelector('#sl-state-reasons')
    || panel.querySelector('#sl-state');
  if (anchor && anchor.parentNode === panel) {
    anchor.insertAdjacentElement('afterend', host);
  } else {
    panel.prepend(host);
  }
  return host;
}

/**
 * 渲染工作流界面，并在重新渲染前后保持键盘焦点与 aria-live 节流。
 */
export function renderWorkflowDOM(panel, view, prevState = {}) {
  if (!panel) return;
  if (!view || !view.visible) {
    const existing = panel.querySelector('#sl-workflow');
    if (existing) existing.hidden = true;
    return;
  }
  const host = ensureWorkflowContainer(panel);
  host.hidden = false;

  // 记录渲染前焦点所在控件，重渲染后恢复焦点（保证键盘可达不回退到 body）
  const doc = panel.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const activeEl = doc?.activeElement || null;
  const focusKey = activeEl && host.contains(activeEl)
    ? (activeEl.getAttribute('data-wf-focus') || activeEl.id || null)
    : null;

  const blockersHtml = view.blockers.length
    ? `<ul id="sl-wf-blockers" class="sl-wf-blockers" aria-label="阻断与前置说明">${view.blockers.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>`
    : '<ul id="sl-wf-blockers" class="sl-wf-blockers" hidden></ul>';

  const staleHtml = view.staleWarning
    ? `<p id="sl-wf-stale" class="sl-wf-banner is-warn">${esc(view.staleWarning)}</p>`
    : '<p id="sl-wf-stale" class="sl-wf-banner" hidden></p>';

  const deliveryHtml = view.deliveryNotice
    ? `<p id="sl-wf-delivery-note" class="sl-wf-note">${esc(view.deliveryNotice)}</p>`
    : '<p id="sl-wf-delivery-note" class="sl-wf-note" hidden></p>';

  const recoveryHtml = view.recovery.visible
    ? `<div id="sl-wf-recovery" class="sl-wf-recovery" role="region" aria-label="失败与状态恢复">
        <div class="sl-wf-rec-head">
          <strong>${esc(view.recovery.title)}</strong>
        </div>
        <p class="sl-wf-rec-msg" title="${esc(view.recovery.details || '')}">${esc(view.recovery.message)}</p>
        <div class="sl-wf-rec-actions">
          ${view.recovery.actions.map((a) => `<button type="button" class="sl-btn" data-wf-focus="${esc(a.id)}" data-wf-action="${esc(a.action)}"${a.kind ? ` data-wf-kind="${esc(a.kind)}"` : ''}${a.taskId ? ` data-wf-task="${esc(a.taskId)}"` : ''}${a.params ? ` data-wf-params="${esc(JSON.stringify(a.params))}"` : ''}>${esc(a.label)}</button>`).join('')}
        </div>
      </div>`
    : '<div id="sl-wf-recovery" class="sl-wf-recovery" hidden></div>';

  const stepsHtml = view.steps.map((s) => `
    <button type="button"
      class="sl-wf-step is-${esc(s.status)}${s.isNext ? ' is-next' : ''}"
      data-wf-focus="step-${esc(s.id)}"
      data-wf-step="${esc(s.id)}"
      data-wf-action="${esc(s.action)}"
      ${s.kind ? `data-wf-kind="${esc(s.kind)}"` : ''}
      ${s.params ? `data-wf-params="${esc(JSON.stringify(s.params))}"` : ''}
      ${s.isNext ? 'aria-current="step"' : ''}
      ${s.disabled ? 'disabled' : ''}
      title="${esc(s.disabledReason || `${s.num}. ${s.label}：${s.statusText}`)}"
      aria-label="${esc(`${s.num}. ${s.label}，状态：${s.statusText}${s.disabledReason ? `，不可点击原因：${s.disabledReason}` : ''}`)}">
      <span class="sl-wf-step-num">${s.num}.${esc(s.label)}</span>
      <span class="sl-wf-step-st">${esc(s.statusText)}</span>
    </button>`).join('');

  const exportChecksHtml = EXPORT_KINDS.map((k) => {
    const checked = view.exportOpts.selectedKinds.includes(k);
    return `<label class="sl-wf-chk"><input type="checkbox" data-wf-focus="exp-${k}" data-wf-export-kind="${k}"${checked ? ' checked' : ''}><span>${esc(EXPORT_KIND_LABELS[k] || k)}</span></label>`;
  }).join('');

  const primaryDisabled = view.primary.disabled ? ' disabled' : '';
  const primaryTitle = view.primary.disabledReason ? ` title="${esc(view.primary.disabledReason)}"` : '';
  const livePrev = prevState.lastAnnouncement || '';
  const liveText = view.liveAnnouncement || '';

  const cycle = view.cycle;
  const cycleHtml = cycle ? `<section id="sl-wf-cycle" class="sl-wf-cycle" aria-label="人工确认循环">
    <div class="sl-wf-cycle-head"><strong>人工确认循环</strong><span class="sl-tag ${cycle.state === 'failed' || cycle.state === 'stale' || cycle.state === 'interrupted' ? 'risk' : 'attn'}">${esc(cycle.label)}</span></div>
    <p class="sl-wf-cycle-msg">${esc(cycle.message)}</p>
    ${cycle.candidate ? `<div class="sl-wf-cycle-candidate" aria-label="待确认候选">候选 ${esc(cycle.candidateId || '未标注')}</div>` : ''}
    <p class="sl-wf-cycle-metrics">人工干预 ${cycle.interventions.total} 次 · 补拍 ${cycle.interventions.retakes} 次 · 重算 ${cycle.interventions.recomputes} 次 · 确认 ${cycle.interventions.confirmations} 次 · 拒绝 ${cycle.interventions.rejections} 次</p>
    ${cycle.canConfirm ? '<p class="sl-wf-cycle-note">确认或拒绝前必须填写理由，并核对当前模型与照片版本。</p>' : ''}
  </section>` : '';

  host.innerHTML = `
    ${cycleHtml}
    <div class="sl-wf-head">
      <span class="sl-wf-title">照片工作流</span>
      <span id="sl-wf-badge" class="sl-tag ${esc(view.badge.tone)}">${esc(view.badge.text)}</span>
    </div>
    <p id="sl-wf-ver" class="sl-wf-ver sub">${esc(view.versionNote)}</p>
    ${staleHtml}
    <div id="sl-wf-next" class="sl-wf-next">
      <p id="sl-wf-headline" class="sl-wf-headline">${esc(view.headline)}</p>
      <div class="sl-wf-next-row">
        <button id="sl-wf-primary" type="button" class="btn small primary sl-wf-primary"
          data-wf-focus="primary"
          data-wf-action="${esc(view.primary.action)}"
          ${view.primary.kind ? `data-wf-kind="${esc(view.primary.kind)}"` : ''}
          ${view.primary.taskId ? `data-wf-task="${esc(view.primary.taskId)}"` : ''}
          ${view.primary.params ? `data-wf-params="${esc(JSON.stringify(view.primary.params))}"` : ''}${primaryDisabled}${primaryTitle}>
          ${esc(view.primary.label)}
        </button>
      </div>
      ${blockersHtml}
      ${deliveryHtml}
    </div>
    ${recoveryHtml}
    <div id="sl-wf-steps" class="sl-wf-steps" role="group" aria-label="工作流步骤">${stepsHtml}</div>
    <div id="sl-wf-tools" class="sl-wf-tools">
      <div class="sl-wf-tool-row">
        <button id="sl-wf-diagnose" type="button" class="sl-btn"
          data-wf-focus="diagnose"
          data-wf-action="diagnose"
          data-wf-kind="photo-diagnose"
          ${view.diagnose.canRun ? '' : 'disabled'}
          title="${esc(view.diagnose.disabledReason || view.diagnose.summaryText)}">运行诊断</button>
        <label class="sl-wf-chk" title="勾选后执行带渲染的层厚口径诊断（较慢，用于修订前置）">
          <input id="sl-wf-diag-render" type="checkbox" data-wf-focus="diag-render"${view.diagnose.render ? ' checked' : ''}>
          <span>渲染口径</span>
        </label>
        <span class="sl-wf-tool-sub sub">${esc(view.diagnose.summaryText)}</span>
      </div>
      <div id="sl-wf-export-opts" class="sl-wf-tool-row" role="group" aria-label="导出产物格式">
        <span class="sl-wf-tool-lbl">导出格式：</span>
        ${exportChecksHtml}
        <button id="sl-wf-export-btn" type="button" class="sl-btn"
          data-wf-focus="export-btn"
          data-wf-action="export"
          data-wf-kind="photo-export"
          ${view.exportOpts.canExport ? '' : 'disabled'}
          title="${esc(view.exportOpts.blockedReason || '按当前选定格式导出产物')}">立即导出</button>
      </div>
    </div>
    <p id="sl-wf-live" class="sl-wf-live sub" role="status" aria-live="polite" aria-atomic="true">${esc(liveText)}</p>
  `;

  if (liveText && liveText !== livePrev) {
    prevState.lastAnnouncement = liveText;
  }

  // 焦点恢复
  if (focusKey && doc) {
    const escaped = focusKey.replace(/["\\]/g, '\\$&');
    const target = host.querySelector(`[data-wf-focus="${escaped}"]`) || host.querySelector(`#${escaped}`);
    if (target && !target.disabled && !target.hidden) {
      target.focus({ preventScroll: true });
    } else {
      const fallback = host.querySelector('#sl-wf-primary');
      if (fallback && !fallback.disabled) fallback.focus({ preventScroll: true });
      else host.focus({ preventScroll: true });
    }
  }
}

/**
 * 构造工作流控制器：封装防重复点击、白名单任务入队/执行、版本校验与失败恢复。
 * 所有外部副作用通过依赖注入（便于单测与真实页面复用）。
 */
export function createWorkflowController({
  getState,
  apiFetch,
  runTaskById,
  cancelTaskById,
  refreshAll,
  pullModel,
  triggerUpload,
  focusCorrections,
  focusArtifacts,
  onRender,
  onToast = null,
}) {
  const wfState = {
    busy: false,
    runningKind: null,
    selectedExportKinds: [...EXPORT_KINDS],
    diagnoseRender: false,
    lastFailure: null,
    liveMessage: '',
    liveVersionKey: null,
    lastAnnouncement: '',
    attemptSeq: 0,
  };

  function getView() {
    const st = getState();
    return deriveWorkflowState({
      ...st,
      wfState,
      selectedExportKinds: wfState.selectedExportKinds,
      diagnoseRender: wfState.diagnoseRender,
    });
  }

  function render(panel) {
    const view = getView();
    renderWorkflowDOM(panel, view, wfState);
    return view;
  }

  function setLive(msg) {
    wfState.liveMessage = msg;
    wfState.liveVersionKey = analyzeVersionFreshness(getState()).key;
  }

  /** 操作后的状态核对：刷新失败也写入可恢复提示，绝不静默吞错。 */
  async function refreshAfterAction() {
    let ok = false;
    try {
      ok = await refreshAll({ reloadModel: false });
    } catch (err) {
      const detail = String(err?.message || err);
      if (wfState.lastFailure) {
        wfState.lastFailure.details = [wfState.lastFailure.details, `状态刷新异常：${detail}`].filter(Boolean).join('\n');
        wfState.lastFailure.retryAction = 'refresh';
        wfState.lastFailure.retryKind = null;
        wfState.lastFailure.retryLabel = '刷新会话';
      } else {
        wfState.lastFailure = {
          title: '状态刷新异常',
          text: `操作后的状态刷新异常：${detail}，请刷新会话并核对版本。`,
          code: 'refresh-error',
          details: detail,
          retryAction: 'refresh',
          retryKind: null,
          retryLabel: '刷新会话',
        };
      }
      setLive(wfState.lastFailure.text);
      return false;
    }
    if (ok === false) {
      const note = '操作后状态刷新未成功，请手动刷新并核对版本。';
      if (wfState.lastFailure) {
        wfState.lastFailure.text = `${wfState.lastFailure.text}（${note}）`;
      } else {
        wfState.lastFailure = {
          title: '状态刷新未完成',
          text: note,
          code: 'refresh-failed',
          retryAction: 'refresh',
          retryKind: null,
          retryLabel: '刷新会话',
        };
      }
      setLive(wfState.lastFailure.text);
    }
    return ok;
  }

  async function executeStageTask(kind, rawParams = {}, { actionLabel = '任务', retryAction = null } = {}) {
    if (!WORKFLOW_KIND_SET.has(kind)) {
      wfState.lastFailure = {
        title: '拒绝未注册的任务类型',
        text: `任务类型 ${kind} 不在工作流白名单内，已拒绝执行。`,
        code: 'unknown-kind',
      };
      setLive(wfState.lastFailure.text);
      onRender?.();
      return { ok: false, reason: 'unknown-kind' };
    }

    if (wfState.busy) {
      setLive('已有工作流操作在进行中，请等待当前任务完成。');
      onRender?.();
      return { ok: false, reason: 'busy' };
    }

    const viewBefore = getView();
    if (!viewBefore.visible) return { ok: false, reason: 'inactive' };
    if (viewBefore.phase === 'disconnected') {
      setLive('当前与本地服务断开，请先刷新并恢复连接。');
      onRender?.();
      return { ok: false, reason: 'disconnected' };
    }

    // 二次防线：严禁在已有已标定清单时发送 init=true 或 forceReinit
    const params = { ...(rawParams || {}) };
    if (kind === 'photo-inspect') {
      delete params.forceReinit;
      if (viewBefore.manifest.hasManifest || viewBefore.manifest.hasCalibratedManifest) {
        params.init = false;
      } else {
        params.init = Boolean(params.init);
      }
      params.calibrate = Boolean(params.calibrate);
    } else if (kind === 'photo-export') {
      const kinds = normalizeExportKinds(params.exportKinds ?? wfState.selectedExportKinds);
      if (!kinds.length || !viewBefore.exportOpts.canExport) {
        wfState.lastFailure = {
          title: '导出受阻',
          text: viewBefore.exportOpts.blockedReason || '导出前置条件未满足。',
          code: 'export-gated',
        };
        setLive(wfState.lastFailure.text);
        onRender?.();
        return { ok: false, reason: 'export-gated' };
      }
      params.exportKinds = kinds;
    } else if (kind === 'photo-diagnose') {
      params.render = Boolean(params.render ?? wfState.diagnoseRender);
    }

    wfState.busy = true;
    wfState.runningKind = kind;
    wfState.lastFailure = null;
    setLive(`正在提交并运行「${actionLabel}」…`);
    onRender?.();

    const retryParams = { ...params };
    try {
      const st = getState();
      const tasks = Array.isArray(st.tasks) ? st.tasks : [];
      const reusable = findReusableQueuedTask(tasks, kind, params);
      let taskId = reusable?.id || null;

      if (!taskId) {
        wfState.attemptSeq += 1;
        const idem = `wf-${kind}-${Date.now().toString(36)}-${wfState.attemptSeq}`;
        const expect = {
          modelSha: st.info?.modelVersion?.sha ?? null,
          photoHash: st.info?.photoHash ?? null,
        };
        const created = await apiFetch('/api/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind, expect, params, idempotencyKey: idem }),
        });
        if (!created.ok) {
          const code = created.code || `http-${created.httpStatus || 0}`;
          const text = created.text || '任务创建失败';
          wfState.lastFailure = {
            title: code === 'version-conflict' ? '版本已变化，已拒绝提交' : `未能创建${actionLabel}`,
            text,
            code,
            details: created.details || null,
            retryAction: code === 'version-conflict' ? null : (retryAction || kind.replace('photo-', '')),
            retryKind: kind,
            retryParams,
            retryLabel: actionLabel,
          };
          setLive(`未能创建${actionLabel}：${text}`);
          if (code === 'version-conflict') {
            await refreshAll({ reloadModel: false });
          }
          return { ok: false, reason: code };
        }
        taskId = created.body?.task?.id || null;
      }

      if (!taskId) {
        wfState.lastFailure = { title: '任务响应异常', text: '服务端未返回有效任务编号。', code: 'invalid-task' };
        setLive(wfState.lastFailure.text);
        return { ok: false, reason: 'invalid-task' };
      }

      const runRes = await runTaskById(taskId);
      if (!runRes.ok) {
        const code = runRes.code || `http-${runRes.httpStatus || 0}`;
        const text = runRes.text || '任务未能启动执行';
        wfState.lastFailure = {
          title: code === 'task-run-disabled' ? '任务已入队（需本地执行）' : `${actionLabel}未完成`,
          text: code === 'task-run-disabled'
            ? `任务 ${taskId} 已入队，但当前服务未开放网页端执行；请由本机 CLI/Harness 运行后刷新。`
            : text,
          code,
          details: runRes.details || null,
          retryAction: (code === 'task-run-disabled' || code === 'network-error') ? null : (retryAction || kind.replace('photo-', '')),
          retryKind: kind,
          retryParams,
          retryLabel: actionLabel,
        };
        if (!runRes.networkError) {
          await refreshAfterAction();
        }
        setLive(wfState.lastFailure.text);
        onToast?.(wfState.lastFailure.text, code !== 'task-run-disabled');
        return { ok: false, reason: code, taskId };
      }

      const task = runRes.body?.task || {};
      if (task.status === 'stale') {
        wfState.lastFailure = {
          title: '输入版本已过期，任务未执行',
          text: task.error?.message || '排队或启动期间模型或照片版本已变化，请刷新核对后重跑。',
          code: task.error?.code || 'stale-input',
          details: task.error || null,
          retryAction: 'refresh',
          retryKind: null,
          retryLabel: '刷新会话',
        };
        await refreshAfterAction();
        setLive(wfState.lastFailure.text);
        return { ok: false, reason: 'stale-input', task };
      }
      if (task.status === 'failed' || task.status === 'interrupted' || task.status === 'cancelled') {
        const code = task.error?.code || task.status;
        const msg = task.error?.message || `任务状态：${task.status}`;
        wfState.lastFailure = {
          title: task.status === 'interrupted' ? '任务已中断' : task.status === 'cancelled' ? '任务已取消' : `${actionLabel}执行失败`,
          text: msg,
          code,
          details: task.error?.details || null,
          retryAction: retryAction || kind.replace('photo-', ''),
          retryKind: kind,
          retryParams,
          retryLabel: actionLabel,
        };
        await refreshAfterAction();
        setLive(`${wfState.lastFailure.title}：${msg}`);
        return { ok: false, reason: code, task };
      }

      // task.status === 'ok'：根据刷新后的服务端状态给诚实结论（绝不把任务完成写成验证通过）
      await refreshAll({ reloadModel: false });
      const after = getView();
      let doneMsg = `${actionLabel}任务已完成。`;
      if (task.superseded) {
        doneMsg = `${actionLabel}已完成，但执行期间版本已更新，当前结果对应旧版本，请刷新核对。`;
      } else if (kind === 'photo-inspect') {
        doneMsg = after.manifest.posePassed
          ? '照片与机位检查完成：关键机位已有实测记录。'
          : `照片检查完成：仍有 ${after.manifest.assumedCount + after.manifest.unknownCount} 张缺完整机位，请继续标定。`;
      } else if (kind === 'photo-validate') {
        doneMsg = after.phase === 'failed'
          ? '结构校验已执行，但模型未通过校验，请查看阻断说明。'
          : '结构校验已完成（0 错、6 项结构码全 0）。';
      } else if (kind === 'photo-diff') {
        doneMsg = after.phase === 'failed'
          ? '视觉对账已执行，但未达双门槛，请查看阻断说明。'
          : '视觉对账已完成并达到双门槛。';
      } else if (kind === 'photo-diagnose') {
        doneMsg = '诊断任务已完成，请结合处方与门禁继续处理。';
      } else if (kind === 'photo-export') {
        doneMsg = after.exportOpts.formal === true
          ? '导出完成：正式交付产物已登记，可在下方下载。'
          : '导出完成：已生成草稿预览产物（非正式交付），可在下方下载。';
      }
      setLive(doneMsg);
      return { ok: true, task, msg: doneMsg };
    } finally {
      wfState.busy = false;
      wfState.runningKind = null;
      onRender?.();
    }
  }

  async function handleAction(action, { kind = null, params = null, taskId = null } = {}) {
    switch (action) {
      case 'upload':
        setLive('请选择要上传的多角度照片或清单文件。');
        triggerUpload?.();
        return { ok: true };
      case 'refresh': {
        wfState.lastFailure = null;
        setLive('正在刷新会话状态并核对版本…');
        onRender?.();
        const ok = await refreshAll({ reloadModel: false, reconnect: true });
        setLive(ok ? '会话状态已刷新。' : '刷新失败：仍无法连接本地服务，请检查服务进程。');
        onRender?.();
        return { ok };
      }
      case 'reload-model': {
        wfState.lastFailure = null;
        setLive('正在重新载入当前模型…');
        onRender?.();
        const ok = await pullModel?.('model');
        setLive(ok ? '已重新载入当前模型。' : '未能载入当前模型，请查看恢复提示。');
        onRender?.();
        return { ok };
      }
      case 'cancel-task':
        if (!taskId) return { ok: false };
        setLive(`正在取消任务 ${taskId}…`);
        await cancelTaskById?.(taskId);
        await refreshAll({ reloadModel: false });
        setLive(`已请求取消任务 ${taskId}。`);
        onRender?.();
        return { ok: true };
      case 'focus-corrections':
        focusCorrections?.();
        setLive('已定位到纠正列表，请处理待办纠正后继续。');
        return { ok: true };
      case 'focus-artifacts':
        focusArtifacts?.();
        setLive('已定位到当前版本产物列表。');
        return { ok: true };
      case 'inspect':
        return executeStageTask('photo-inspect', params || { init: false, calibrate: false }, {
          actionLabel: '照片与清单检查',
          retryAction: 'inspect',
        });
      case 'calibrate':
        return executeStageTask('photo-inspect', { init: false, calibrate: true }, {
          actionLabel: '真实机位标定',
          retryAction: 'calibrate',
        });
      case 'validate':
        return executeStageTask('photo-validate', {}, {
          actionLabel: '结构校验',
          retryAction: 'validate',
        });
      case 'diagnose':
        return executeStageTask('photo-diagnose', params || { render: wfState.diagnoseRender }, {
          actionLabel: '模型诊断',
          retryAction: 'diagnose',
        });
      case 'diff':
        return executeStageTask('photo-diff', {}, {
          actionLabel: '视觉对账',
          retryAction: 'diff',
        });
      case 'export':
        return executeStageTask('photo-export', params || { exportKinds: wfState.selectedExportKinds }, {
          actionLabel: '导出产物',
          retryAction: 'export',
        });
      default:
        return { ok: false };
    }
  }

  function wire(panel) {
    if (!panel || panel.dataset.wfWired === '1') return;
    panel.dataset.wfWired = '1';

    panel.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('#sl-workflow [data-wf-action]');
      if (!btn || btn.disabled) return;
      const action = btn.getAttribute('data-wf-action');
      const kind = btn.getAttribute('data-wf-kind') || null;
      const taskId = btn.getAttribute('data-wf-task') || null;
      let params = null;
      const rawParams = btn.getAttribute('data-wf-params');
      if (rawParams) {
        try { params = JSON.parse(rawParams); } catch { params = null; }
      }
      handleAction(action, { kind, params, taskId });
    });

    panel.addEventListener('change', (e) => {
      const expChk = e.target?.closest?.('#sl-workflow [data-wf-export-kind]');
      if (expChk) {
        const k = expChk.getAttribute('data-wf-export-kind');
        const next = new Set(wfState.selectedExportKinds);
        if (expChk.checked) next.add(k);
        else next.delete(k);
        wfState.selectedExportKinds = normalizeExportKinds([...next]);
        setLive(wfState.selectedExportKinds.length
          ? `已选导出格式：${wfState.selectedExportKinds.map((x) => EXPORT_KIND_LABELS[x] || x).join('、')}`
          : '未选择任何导出格式：导出按钮已锁定，请至少勾选一种格式。');
        onRender?.();
        return;
      }
      const diagChk = e.target?.closest?.('#sl-workflow #sl-wf-diag-render');
      if (diagChk) {
        wfState.diagnoseRender = Boolean(diagChk.checked);
        setLive(wfState.diagnoseRender ? '已切换为渲染口径诊断（含层厚处方）。' : '已切换为快速诊断（no-render）。');
        onRender?.();
      }
    });

    panel.addEventListener('keydown', (e) => {
      const stepBtn = e.target?.closest?.('#sl-wf-steps .sl-wf-step');
      if (!stepBtn) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      const stepsWrap = panel.querySelector('#sl-wf-steps');
      if (!stepsWrap) return;
      const enabled = [...stepsWrap.querySelectorAll('.sl-wf-step')].filter((b) => !b.disabled);
      if (!enabled.length) return;
      const idx = enabled.indexOf(stepBtn);
      if (idx < 0) return;
      e.preventDefault();
      const delta = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
      const next = enabled[(idx + delta + enabled.length) % enabled.length];
      next.focus();
    });
  }

  return {
    state: wfState,
    getView,
    render,
    wire,
    handleAction,
    executeStageTask,
  };
}
