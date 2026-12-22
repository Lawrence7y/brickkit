// src/viewer/session-part-review.js —— 会话页「零件复核」只读面板。
//
// 这个模块只通过 /api/tasks 提交白名单 kind=photo-part-review，并把任务结果里的紧凑摘要渲染成
// 人工复核视图。它不写模型、不应用候选、不改撤销历史、不把候选当作确认或验收结论。
import { colorOf } from './geom.js';

export const PART_REVIEW_KIND = 'photo-part-review';
export const PART_REVIEW_HOST_ID = 'sl-part-review';
const SAFE_ID = /^[\w-]+$/;
const DECISION_ZH = {
  'review-candidate': { text: '有候选，待人工复核', tone: 'attn' },
  ambiguous: { text: '候选并列，无法唯一判定', tone: 'attn' },
  insufficient: { text: '证据不足，已弃权', tone: 'attn' },
  'no-evidence': { text: '无证据，已弃权', tone: 'attn' },
  keep: { text: '维持当前模型', tone: 'ok' },
  abstained: { text: '已弃权', tone: 'attn' },
};

const REASON_ZH = [
  [/^truncated-pruning$/i, '目录搜索已截断：只看了有限候选，不能据此唯一确认零件'],
  [/ambiguous|tie/i, '多个候选证据接近：无法唯一判定'],
  [/insufficient|no-evidence|no-independent/i, '缺少独立视角或有效证据：按弃权处理'],
  [/locked|protected/i, '实例被锁定或受保护：保持原样，不自动改动'],
  [/identical-projection/i, '候选投影与原件难以区分'],
  [/indistinguishable/i, '候选之间无法可靠区分'],
  [/mixed-regression/i, '候选有回退视角，不能当作改进'],
  [/no-hypotheses/i, '没有物理候选，精细几何比对未运行'],
  [/fine-geometry/i, '精细几何证据不可用，只作限制说明'],
  [/mask|sha|hash|manifest/i, '现场证据绑定校验未通过'],
];
const reasonZh = (value) => {
  const raw = text(value);
  const hit = REASON_ZH.find(([re]) => re.test(raw));
  return hit ? hit[1] : raw;
};
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const text = (v) => (typeof v === 'string' ? v : '');
const short = (s, n = 96) => (text(s).length > n ? `${text(s).slice(0, n)}…` : text(s));
const num = (v) => (Number.isFinite(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);

export function parseManualPartIds(raw) {
  const ids = String(raw ?? '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  if (!ids.length || ids.length > 3 || ids.some((id) => !SAFE_ID.test(id)) || new Set(ids).size !== ids.length) return null;
  return ids;
}

const CRITICAL_PHOTO_KINDS = new Set(['exterior', 'bottom']);
const isCriticalPhoto = (p) => CRITICAL_PHOTO_KINDS.has(text(p?.kind || 'exterior'));

/** 纯状态判定：版本变化、断连、过期任务都会让旧成功结论不再显示。 */
export function analyzePartReviewState(view = {}) {
  const info = isRecord(view.info) ? view.info : {};
  const photos = list(info.photos);
  const executors = view.executors;
  const available = !Array.isArray(executors) || executors.includes(PART_REVIEW_KIND);
  const modelSha = text(info.modelVersion?.sha);
  const photoHash = text(info.photoHash);
  const tasks = list(view.tasks).filter((t) => isRecord(t) && t.kind === PART_REVIEW_KIND);
  const latest = tasks.length ? tasks[tasks.length - 1] : null;
  const running = Boolean(latest && (latest.status === 'queued' || latest.status === 'running'));
  const canSubmitNow = view.connection !== 'down' && (!view.pageModelSha || !modelSha || view.pageModelSha === modelSha);
  const blockers = [];
  if (!view.active) blockers.push('未连接本机会话服务');
  if (!available) blockers.push('当前服务未注册 photo-part-review 执行器');
  if (view.connection === 'down') blockers.push('本地服务连接已断开，恢复连接后才能提交新复核');
  if (view.pageModelSha && modelSha && view.pageModelSha !== modelSha) blockers.push('页面显示的模型不是会话当前版本，请刷新或重新载入模型后再提交');
  if (!modelSha || info.hasModel === false) blockers.push('会话里还没有模型：请先写入模型初稿');
  if (!photos.length) blockers.push('会话里还没有照片：请先上传多角度实物照片');
  const hasManifest = photos.some((p) => isRecord(p) && (
    typeof p.id === 'string' || Number.isFinite(p.azimuth) || Number.isFinite(p.elevation) || Number.isFinite(p.roll)
  ));
  if (photos.length && !hasManifest) blockers.push('还没有照片清单：请先运行「检查照片与清单」');
  const uncalibrated = photos.filter((p) => isRecord(p) && isCriticalPhoto(p) && (
    !Number.isFinite(p.azimuth) || !Number.isFinite(p.elevation) || !Number.isFinite(p.roll)
    || p.poseSource === 'assumed' || p.poseConfidence === 'assumed'
  ));
  if (photos.length && hasManifest && uncalibrated.length) {
    blockers.push(`有 ${uncalibrated.length} 张照片尚未完成真实机位标定（缺实测方位角/俯仰角/roll 或仍标 assumed）：请先标定；复核不会猜 roll`);
  }

  const invalidReasons = [];
  if (view.connection === 'down') invalidReasons.push('本地服务连接已断开，旧复核结论已失效');
  if (view.pageModelSha && modelSha && view.pageModelSha !== modelSha) invalidReasons.push('页面显示的模型不是会话当前版本，旧复核结论已失效');
  if (latest && (latest.inputVersionCurrent === false || latest.status === 'stale')) invalidReasons.push('复核任务绑定的模型/照片版本已过期，旧结论已失效');
  const resultBinding = isRecord(latest?.result?.binding) ? latest.result.binding : null;
  const taskBinding = isRecord(latest?.inputVersion) ? latest.inputVersion : null;
  const binding = resultBinding || taskBinding;
  if (binding && modelSha && binding.modelSha && binding.modelSha !== modelSha) invalidReasons.push('复核结论的模型版本与当前会话不一致');
  if (binding && photoHash && binding.photoHash && binding.photoHash !== photoHash) invalidReasons.push('复核结论的照片版本与当前会话不一致');

  const resultOk = latest?.status === 'ok' && latest.result?.ok === true && latest.result?.stage === PART_REVIEW_KIND;
  const usableResult = resultOk
    && !running && invalidReasons.length === 0 && blockers.length === 0 && isRecord(latest.result) ? latest.result : null;
  const failedResult = latest && latest.result?.ok === false && latest.status === 'ok'
    ? {
      ...latest,
      error: {
        code: 'review-result-failed',
        message: list(latest.result.errors).map((e) => (isRecord(e) ? (e.msg || e.message || e.code) : e)).filter(Boolean).join('；')
          || '服务返回复核未完成（result.ok=false）',
      },
    }
    : null;
  return {
    active: view.active === true,
    available,
    blockers,
    canSubmit: view.active === true && available && blockers.length === 0 && !running && canSubmitNow,
    invalidReasons,
    latest,
    running,
    binding,
    result: usableResult,
    failure: failedResult || (latest && ['failed', 'interrupted', 'cancelled'].includes(latest.status) ? latest : null),
  };
}

function tag(textValue, tone = 'attn') {
  return `<span class="sl-tag ${esc(tone)}">${esc(textValue)}</span>`;
}

function reasonList(title, rows, cls = 'spr-reasons') {
  const values = list(rows).map((r) => (isRecord(r) ? (r.msg || r.reason || r.code || '') : r))
    .map((r) => reasonZh(r)).filter(Boolean);
  if (!values.length) return '';
  return `<div class="${esc(cls)}"><strong>${esc(title)}</strong><ul>${values.slice(0, 8)
    .map((r) => `<li>${esc(short(r, 180))}</li>`).join('')}</ul></div>`;
}

function colorValue(value) {
  return Number.isFinite(value) ? value : 16;
}

function colorHex(color) {
  try {
    const v = colorOf(colorValue(color));
    return typeof v?.hex === 'string' ? v.hex : '#8c93a1';
  } catch { return '#8c93a1'; }
}

/** 后端提供 changes 时逐条显示；旧摘要也能从扁平字段退化出一行，不臆造 rot/up/snot。 */
function candidateChanges(candidate, result) {
  const flat = list(result?.candidateChanges)
    .filter((row) => isRecord(row) && row.candidateId === candidate?.id)
    .map(({ candidateId, ...change }) => change);
  if (flat.length) return flat;
  if (Array.isArray(candidate?.changes) && candidate.changes.length) return candidate.changes;
  return [{
    partId: candidate?.partId, beforePart: candidate?.beforePart, afterPart: candidate?.afterPart,
    beforeAt: candidate?.beforeAt, afterAt: candidate?.afterAt,
    beforeRot: candidate?.beforeRot, afterRot: candidate?.afterRot,
    beforeUp: candidate?.beforeUp, afterUp: candidate?.afterUp,
    beforeSnot: candidate?.beforeSnot, afterSnot: candidate?.afterSnot,
    color: candidate?.color,
  }];
}

function orderedCandidates(result) {
  const rows = list(result?.candidates).map((candidate, index) => ({ candidate, index }));
  const best = text(result?.bestId);
  rows.sort((a, b) => {
    if (best && (a.candidate.id === best) !== (b.candidate.id === best)) return a.candidate.id === best ? -1 : 1;
    const rankA = num(a.candidate.rank);
    const rankB = num(b.candidate.rank);
    if (rankA !== null && rankB !== null && rankA !== rankB) return rankA - rankB;
    const scoreA = num(a.candidate.score);
    const scoreB = num(b.candidate.score);
    if (scoreA !== null || scoreB !== null) return (scoreB ?? -Infinity) - (scoreA ?? -Infinity);
    const supportA = num(a.candidate.support) ?? -1;
    const supportB = num(b.candidate.support) ?? -1;
    if (supportA !== supportB) return supportB - supportA;
    const regressA = num(a.candidate.regress) ?? Infinity;
    const regressB = num(b.candidate.regress) ?? Infinity;
    if (regressA !== regressB) return regressA - regressB;
    return a.index - b.index;
  });
  return rows.map((r) => r.candidate);
}

function fieldPair(before, after) {
  const b = before === undefined || before === null || before === '' ? '—' : String(before);
  const a = after === undefined || after === null || after === '' ? '—' : String(after);
  return b === a ? b : `${b} → ${a}`;
}

function syncThumb(part, color) {
  const api = typeof window !== 'undefined' ? window.brickkit?.thumbnails : null;
  let hit = null;
  try { hit = typeof api?.getSync === 'function' ? api.getSync(part, colorValue(color)) : null; } catch { hit = null; }
  return hit?.url && !hit.placeholder ? `<img class="spr-thumb-img is-loaded" src="${esc(hit.url)}" alt="${esc(part)} 零件缩略图" loading="lazy" decoding="async">` : '';
}

function thumbHTML(part, color, rot, up, snot, kind) {
  const hex = colorHex(color);
  const rotDeg = Number.isFinite(rot) ? Number(rot) : 0;
  const img = syncThumb(part, color);
  const badges = [
    Number.isFinite(rot) ? `rot ${esc(rot)}°` : '',
    up ? `up ${esc(up)}` : '',
    snot ? `snot ${esc(snot)}` : '',
  ].filter(Boolean).join(' · ');
  return `<div class="spr-thumb ${esc(kind)}" style="--spr-color:${esc(hex)};--spr-rot:${rotDeg}deg"
      data-thumb-part="${esc(part || '')}" data-thumb-color="${esc(colorValue(color))}">
      ${img || '<span class="spr-thumb-wait">缩略图加载中…</span>'}
      <span class="spr-thumb-arrow" aria-hidden="true">↑</span>
      <span class="spr-thumb-no" hidden>无预览</span>
      <span class="spr-thumb-meta">${badges ? esc(badges) : '朝向未标注'}</span>
    </div>`;
}

function compareHTML(result, selectedId) {
  const candidates = orderedCandidates(result);
  if (!candidates.length) {
    return `<div class="spr-no-candidate">${esc(result.decision ? reasonZh(DECISION_ZH[result.decision]?.text || result.decision) : '本次没有可切换的候选')}；请按下面的建议补拍或改件后重新复核。这里不会自动应用任何更改。</div>`;
  }
  const selected = candidates.find((c) => c.id === selectedId) || candidates[0];
  const suspect = list(result.suspects).find((s) => s.partId === selected.partId);
  const evidence = [
    num(selected.rank) == null ? null : `当前名次 ${selected.rank}${num(selected.baseRank) != null && selected.baseRank !== selected.rank ? `（原 ${selected.baseRank}）` : ''}`,
    num(selected.fineDelta) == null ? null : `精细 Δ ${selected.fineDelta}`,
    num(selected.views) == null ? null : `可见视角 ${selected.views}`,
    num(selected.support) == null ? null : `独立支持 ${selected.support}`,
    num(selected.regress) == null ? null : `回退视角 ${selected.regress}`,
    num(selected.score) == null ? null : `证据分 ${selected.score}`,
  ].filter(Boolean).join(' · ');
  const rows = candidateChanges(selected, result).map((change, i) => {
    const color = colorValue(change.color);
    const beforePart = text(change.beforePart) || '未知件号';
    const afterPart = text(change.afterPart) || '未知件号';
    const id = text(change.partId) || text(selected.partId);
    return `<div class="spr-change" data-change-index="${i}">
        <div class="spr-change-head"><strong>变更 ${i + 1}</strong> · 实例 ${esc(id || '—')} · 颜色 ${esc(color)}
          <button class="spr-locate-one" type="button" data-spr-locate-id="${esc(id)}">定位此实例</button>
        </div>
        <div class="spr-pair">
          <div class="spr-side">
            <div class="spr-side-title">原件（当前模型，未修改）</div>
            ${thumbHTML(beforePart, color, change.beforeRot, change.beforeUp, change.beforeSnot, 'is-before')}
            <p><strong>${esc(beforePart)}</strong></p>
            <p class="sub">位姿 ${esc(change.beforeAt || '—')}</p>
          </div>
          <div class="spr-side spr-after">
            <div class="spr-side-title">候选件（仅预览，不应用）</div>
            ${thumbHTML(afterPart, color, change.afterRot, change.afterUp, change.afterSnot, 'is-after')}
            <p><strong>${esc(afterPart)}</strong></p>
            <p class="sub">位姿 ${esc(change.afterAt || '—')}</p>
          </div>
        </div>
        <p class="spr-deltas">rot ${esc(fieldPair(change.beforeRot, change.afterRot))} · up ${esc(fieldPair(change.beforeUp, change.afterUp))} · snot ${esc(fieldPair(change.beforeSnot, change.afterSnot))}</p>
      </div>`;
  }).join('');
  const omitted = Number.isFinite(result.candidatesOmitted) ? result.candidatesOmitted : 0;
  const total = Number.isFinite(result.candidateCount) ? result.candidateCount : null;
  const truncatedHint = result.truncated || omitted > 0
    ? `<p class="spr-truncated">搜索已截断${total !== null ? `：共 ${total} 个候选，当前只展示 ${candidates.length} 个` : `：另有 ${omitted} 个候选未展示`}；不得据此唯一确认零件。</p>`
    : '';
  return `<div class="spr-compare" aria-label="原件与候选只读前后对比">
      ${truncatedHint}
      ${suspect ? `<p class="sub">疑点标记：${esc(suspect.partId)} · 分数 ${esc(num(suspect.score) ?? '—')} · 视角 ${esc(num(suspect.views) ?? '—')}</p>` : ''}
      ${rows}
    </div>
    <p class="spr-evidence">${esc(evidence || '暂无可量化证据，按弃权处理')}</p>
    <button id="spr-locate" class="btn small" type="button" data-spr-locate-id="${esc(text(selected.partId) || text(candidateChanges(selected, result)[0]?.partId))}">在模型中定位并高亮该实例（只读）</button>
    <p class="spr-note">候选切换只改变这里的只读预览；缩略图按真实件号与颜色渲染，旋转朝向标记仅作示意。不会写回模型、不会进入撤销历史，也不代表零件身份已确认。</p>`;
}

function resultHTML(result, selectedId) {
  if (!isRecord(result)) return '';
  const decision = DECISION_ZH[result.decision] || { text: result.decision || '待确认', tone: 'attn' };
  const candidates = orderedCandidates(result);
  const badges = [
    tag(reasonZh(decision.text), decision.tone),
    result.truncated ? tag('搜索已截断，不得唯一判定', 'attn') : '',
    result.usedFine === true ? tag('使用了未截断的精细几何证据（仍不确认身份）', 'attn') : tag('未使用完整精细几何证据', 'attn'),
    result.decision !== result.baseDecision && result.baseDecision ? tag(`原排名 ${result.baseDecision} → ${decision.text}`, 'attn') : '',
    result.selection?.blocked ? tag('存在锁定/证据阻断', 'risk') : '',
    result.ok ? '' : tag('复核未完成', 'risk'),
  ].filter(Boolean).join('');
  const suspectRows = list(result.suspects);
  const selectionRows = list(result.selection?.selectedPartIds);
  const lockedRows = list(result.lockedRows);
  const retakes = list(result.retakes);
  const fineRows = list(result.fineRows);
  const candidateButtons = candidates.map((c, i) => `<button type="button" class="spr-candidate" data-spr-focus="candidate:${esc(c.id)}"
      data-spr-candidate="${esc(c.id)}" aria-pressed="${String((selectedId || candidates[0].id) === c.id)}">
      ${c.id === result.bestId ? '★ ' : ''}${esc(c.id)} · ${esc(c.afterPart || candidateChanges(c, result)[0]?.afterPart || '候选')}
      <span class="sub">名次 ${esc(num(c.rank) ?? i + 1)}${num(c.baseRank) != null && num(c.baseRank) !== num(c.rank) ? `（原 ${esc(c.baseRank)}）` : ''}${num(c.fineDelta) != null ? ` · 精细 Δ ${esc(c.fineDelta)}` : ''} · 支持 ${esc(num(c.support) ?? '—')} / 回退 ${esc(num(c.regress) ?? '—')}</span>
    </button>`).join('');
  return `<div class="spr-result" data-spr-result>
      <div class="spr-badges">${badges}</div>
      ${selectionRows.length ? `<p class="sub">疑点实例：${selectionRows.map((id) => esc(id)).join('、')}</p>` : ''}
      ${suspectRows.length ? `<ul class="spr-list">${suspectRows.slice(0, 6).map((s) => `<li><strong>${esc(s.partId)}</strong> · 分数 ${esc(num(s.score) ?? '—')} · 视角 ${esc(num(s.views) ?? '—')}${list(s.reasons).length ? ` · ${esc(list(s.reasons).slice(0, 2).map(reasonZh).join('；'))}` : ''}</li>`).join('')}</ul>` : ''}
      ${lockedRows.length ? `<p class="spr-locked">${lockedRows.map((r) => `${esc(r.partId)} ${r.locked ? '已锁定' : '已确认'}`).join('；')}：保持原样，候选只供人工查看。</p>` : ''}
      <div id="spr-compare-slot">${compareHTML(result, selectedId)}</div>
      ${candidates.length > 1 ? `<div class="spr-candidates" role="group" aria-label="候选切换">${candidateButtons}</div>` : ''}
      ${result.bestId && result.decision === 'review-candidate' ? `<p class="sub">推荐复核候选 ${esc(result.bestId)}：仍需人工确认，不是自动应用。</p>` : ''}
      ${reasonList('弃权 / 搜索说明', result.abstentionReasons)}
      ${reasonList('无证据 / 阻断原因', result.blockedReasons)}
      ${fineRows.length ? `<details class="spr-fine"><summary>精细几何复核（补充，不改变评级）</summary>${result.fineGeometry?.available === true && result.fineGeometry?.truncated !== true ? '' : `<p class="spr-fine-off">精细几何：不可用 / 已截断；${esc(reasonZh(result.fineGeometry?.reason || result.fineLimitations?.[0] || '未生成完整明细'))}。不作为通过证据。</p>`}<ul class="spr-list">${fineRows.map((r) => `<li>${esc(r.id)} · Δ ${esc(num(r.delta) ?? '—')} · 支持 ${esc(num(r.support) ?? '—')} · 回退 ${esc(num(r.regress) ?? '—')} · 视角 ${esc(num(r.views) ?? '—')}</li>`).join('')}</ul>${reasonList('限制', result.fineLimitations)}</details>` : `<p class="spr-fine-off">精细几何：${result.fineGeometry?.available === true && result.fineGeometry?.truncated !== true ? '本次无可用明细' : '不可用 / 已截断'}；${esc(reasonZh(result.fineGeometry?.reason || result.fineLimitations?.[0] || '未运行精细几何比对'))}。不作为通过证据。</p>`}
      ${retakes.length ? `<div class="spr-retakes"><strong>建议补拍（不会自动拍照）</strong><ul class="spr-list">${retakes.map((r) => {
        const dir = Number.isFinite(r.azimuth) || Number.isFinite(r.elevation)
          ? `方位 ${esc(num(r.azimuth) ?? 0)}° / 俯仰 ${esc(num(r.elevation) ?? 0)}°`
          : (r.kind === 'detail' ? '接口特写' : '补拍特写');
        return `<li>${dir} · ${esc(list(r.partIds).join('、') || '相关实例')}${r.reason ? ` · ${esc(short(reasonZh(r.reason), 100))}` : ''}</li>`;
      }).join('')}</ul></div>` : ''}
      ${reasonList('复核警告', result.warnings)}
      ${reasonList('复核错误', result.errors, 'spr-reasons risk')}
      ${reasonList('限制说明', result.limitations)}
      <p class="sub spr-binding">绑定模型 ${esc(text(result.binding?.modelSha).slice(0, 12) || '—')} · 照片 ${esc(text(result.binding?.photoHash).slice(0, 12) || '—')}；模型或照片更新后本结论自动失效。</p>
    </div>`;
}

/**
 * 创建控制器。getState 必须返回 session.js 的会话快照；apiFetch/runTaskById 都走现有本地 API。
 */
export function createPartReviewController({
  getState = () => ({}),
  apiFetch = async () => ({ ok: false, text: '任务接口不可用' }),
  runTaskById = async () => ({ ok: false, text: '任务执行接口不可用' }),
  refreshAll = async () => {},
  onToast = () => {},
  selectPart = () => {},
} = {}) {
  let busy = false;
  let message = '';
  let messageTone = '';
  let selectedCandidateId = null;
  let resultKey = null;
  // /api/info 的任务快照为节省体积不带 result；按需用 /api/tasks/:id 读取当前会话的紧凑摘要。
  let loadedTask = null;
  let loadedKey = null;
  let loadingKey = null;
  const failedLoadKeys = new Set();
  let messageKey = null;
  let currentSessionKey = null;
  let renderedResultKey = null;
  let thumbToken = 0;
  let renderedSelectedId = null;
  // 补拍上传后原复核结论立即失效，但登记入口与重新复核仍可用；这不是版本阻断。
  let externalInvalid = '';

  function currentSession() {
    const state = getState();
    return text(state.session || state.info?.session);
  }

  function stateVersionKey() {
    const state = getState();
    return `${currentSession()}|${text(state.info?.modelVersion?.sha)}|${text(state.info?.photoHash)}`;
  }

  function resultRenderKeyOf(result) {
    if (!isRecord(result)) return '';
    return JSON.stringify([
      result.binding?.modelSha, result.binding?.photoHash, result.decision, result.bestId,
      result.baseDecision, result.baseBestId, result.usedFine,
      result.candidateCount, result.candidatesOmitted, result.truncated,
      list(result.candidates).map((c) => [c.id, c.rank, c.baseRank, c.fineDelta, c.support, c.regress, c.score]),
      list(result.candidateChanges),
      list(result.suspects), list(result.lockedRows), list(result.retakes), list(result.fineRows),
      result.fineGeometry?.available, result.fineGeometry?.truncated, result.fineGeometry?.reason,
      result.fineLimitations, result.abstentionReasons,
      result.blockedReasons, result.errors, result.warnings, result.limitations,
    ]);
  }

  function setThumbNo(box, hidden) {
    const el = box.querySelector('.spr-thumb-no');
    if (el) el.hidden = hidden;
  }

  function hydrateThumbnails(slot) {
    if (!slot) return;
    const token = ++thumbToken;
    const api = typeof window !== 'undefined' ? window.brickkit?.thumbnails : null;
    slot.querySelectorAll('[data-thumb-part]').forEach((box) => {
      const part = box.getAttribute('data-thumb-part');
      const color = Number(box.getAttribute('data-thumb-color'));
      const img = box.querySelector('img');
      const sync = api?.getSync?.(part, colorValue(color));
      if (sync?.url && !sync.placeholder) {
        if (img) img.src = sync.url;
        else box.insertAdjacentHTML('afterbegin', `<img class="spr-thumb-img is-loaded" src="${esc(sync.url)}" alt="${esc(part)} 零件缩略图">`);
        box.querySelector('.spr-thumb-wait')?.remove();
        setThumbNo(box, true);
        return;
      }
      if (!api || typeof api.get !== 'function' || !part) {
        box.querySelector('.spr-thumb-wait')?.remove();
        setThumbNo(box, false);
        return;
      }
      Promise.resolve(api.get(part, { color: colorValue(color) })).then((res) => {
        if (token !== thumbToken || !box.isConnected || !res?.url || res.placeholder) return;
        if (img) img.src = res.url;
        else box.insertAdjacentHTML('afterbegin', `<img class="spr-thumb-img is-loaded" src="${esc(res.url)}" alt="${esc(part)} 零件缩略图">`);
        box.querySelector('.spr-thumb-wait')?.remove();
        setThumbNo(box, true);
      }).catch(() => {
        if (token !== thumbToken || !box.isConnected) return;
        box.querySelector('.spr-thumb-wait')?.remove();
        setThumbNo(box, false);
      });
    });
  }

  function updateCompare(output, result, selectedId) {
    const slot = output?.querySelector('#spr-compare-slot');
    if (!slot || !isRecord(result)) return;
    slot.innerHTML = compareHTML(result, selectedId || result.bestId || orderedCandidates(result)[0]?.id);
    output.querySelectorAll('[data-spr-candidate]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.getAttribute('data-spr-candidate') === (selectedId || result.bestId || orderedCandidates(result)[0]?.id)));
    });
    hydrateThumbnails(slot);
  }

  function hostFor(panel) {
    if (!panel) return null;
    let host = document.getElementById(PART_REVIEW_HOST_ID);
    if (host && host.parentElement !== panel) host = null;
    if (!host) {
      host = document.createElement('details');
      host.id = PART_REVIEW_HOST_ID;
      host.className = 'spr';
      host.open = true;
      host.innerHTML = `<summary class="spr-summary"><span>零件复核（只读）</span><span class="sub">疑点定位 · 候选对比 · 补拍建议</span></summary>
        <div class="spr-body">
          <p id="spr-guide" class="spr-guide" aria-live="polite"></p>
          <div class="spr-actions">
            <button id="spr-auto" class="btn small" type="button">一键自动排查</button>
            <label class="spr-manual-label" for="spr-manual">指定实例</label>
            <input id="spr-manual" class="spr-input" type="text" autocomplete="off" spellcheck="false" placeholder="如 p1 或 p1,p2" aria-label="待复核实例编号，可用逗号分隔多个">
            <button id="spr-manual-run" class="btn small" type="button">复核指定实例</button>
          </div>
          <p id="spr-status" class="spr-status sl-wf-live" role="status" aria-live="polite" hidden></p>
          <div id="spr-output"></div>
          <details class="spr-retake" id="spr-retake">
            <summary class="spr-retake-summary"><span>补拍登记与重新复核（人工实测）</span><span class="sub">上传 → 登记 → 回读 → 重新复核 → 变化对比</span></summary>
            <div class="spr-retake-body">
              <p id="spr-retake-guide" class="spr-guide" aria-live="polite"></p>
              <div id="spr-retake-suggestions" class="spr-retake-suggestions"></div>
              <div class="spr-retake-upload">
                <label class="spr-retake-label" for="spr-retake-file">选择本地整机补拍图</label>
                <input id="spr-retake-file" class="spr-input" type="file" accept="image/png,image/jpeg,image/webp,image/bmp,image/gif" aria-label="本地整机补拍图片">
              </div>
              <div class="spr-retake-angles">
                <label class="spr-retake-label" for="spr-retake-az">实测方位角 azimuth（0..360）<input id="spr-retake-az" class="spr-input" type="number" min="0" max="360" step="any" inputmode="decimal" placeholder="按实物填写，不预填" autocomplete="off"></label>
                <label class="spr-retake-label" for="spr-retake-el">实测俯仰角 elevation（-90..90）<input id="spr-retake-el" class="spr-input" type="number" min="-90" max="90" step="any" inputmode="decimal" placeholder="按实物填写，不预填" autocomplete="off"></label>
                <label class="spr-retake-label" for="spr-retake-roll">实测滚转角 roll（-180..180）<input id="spr-retake-roll" class="spr-input" type="number" min="-180" max="180" step="any" inputmode="decimal" placeholder="按实物填写，不预填" autocomplete="off"></label>
              </div>
              <label class="spr-retake-confirm"><input id="spr-retake-confirm" type="checkbox"> 我确认这是整机补拍图，三个角度均来自实物实测（不是规划角度、接口特写或默认值）</label>
              <p id="spr-retake-status" class="spr-status" role="status" aria-live="polite" hidden></p>
              <div class="spr-retake-actions">
                <button id="spr-retake-run" class="btn small" type="button">上传 → 登记 → 重新复核</button>
                <button id="spr-retake-continue" class="btn small" type="button" hidden>继续登记已上传照片</button>
                <button id="spr-retake-reset" class="btn small" type="button">清空本机输入</button>
              </div>
              <div id="spr-retake-compare"></div>
            </div>
          </details>
        </div>`;
      const anchor = panel.querySelector('#sl-opt-msg') || panel.querySelector('#sl-photo-summary') || panel.querySelector('#sl-state-note');
      if (anchor && anchor.parentElement === panel) anchor.insertAdjacentElement('afterend', host);
      else panel.prepend(host);
    }
    return host;
  }

  function setMessageOnly(next, tone = '') {
    message = String(next || '');
    messageTone = tone;
  }

  function setMessage(next, tone = '') {
    message = String(next || '');
    messageTone = tone;
    messageKey = next ? stateVersionKey() : null;
  }

  function cacheKey(task, session = currentSession()) {
    return `${session}|${task?.id || ''}`;
  }

  function effectiveState() {
    const state = getState();
    const session = currentSession();
    if (!loadedTask || !loadedTask.id || loadedKey !== cacheKey(loadedTask, session)) return state;
    const tasks = list(state.tasks).map((t) => (t?.id === loadedTask.id && t?.kind === PART_REVIEW_KIND
      ? { ...loadedTask, ...t } : t));
    return { ...state, tasks };
  }

  async function loadTaskResult(task) {
    const session = currentSession();
    const key = cacheKey(task, session);
    if (!key.endsWith('|') && key !== loadedKey && key !== loadingKey && !failedLoadKeys.has(key)) {
      loadingKey = key;
      try {
        const r = await apiFetch(`/api/tasks/${encodeURIComponent(task.id)}`);
        if (currentSession() !== session) return;
        if (r.ok && r.body?.task?.id === task.id) {
          loadedTask = r.body.task;
          loadedKey = key;
          failedLoadKeys.delete(key);
        } else {
          failedLoadKeys.add(key);
        }
      } catch {
        if (currentSession() === session) failedLoadKeys.add(key);
      }
      loadingKey = null;
      render();
    }
  }

  function render() {
    const panel = document.querySelector('#session-loop');
    const rawState = getState();
    const session = currentSession();
    if (currentSessionKey !== null && currentSessionKey !== session) {
      loadedTask = null; loadedKey = null; loadingKey = null; failedLoadKeys.clear();
      selectedCandidateId = null; renderedResultKey = null; renderedSelectedId = null;
      message = ''; messageTone = ''; messageKey = null;
    }
    currentSessionKey = session;
    const state = effectiveState();
    const analysis = analyzePartReviewState(state);
    const latest = analysis.latest;
    if (messageKey && messageKey !== stateVersionKey()) {
      message = ''; messageTone = ''; messageKey = null;
    }
    if (latest && latest.status === 'ok' && !latest.result && !failedLoadKeys.has(cacheKey(latest, session))) {
      loadTaskResult(latest);
    }
    const host = rawState.active ? hostFor(panel) : document.getElementById(PART_REVIEW_HOST_ID);
    if (!host) return;
    host.hidden = !state.active;
    if (!state.active) return;

    const guide = host.querySelector('#spr-guide');
    const auto = host.querySelector('#spr-auto');
    const manual = host.querySelector('#spr-manual');
    const manualRun = host.querySelector('#spr-manual-run');
    const status = host.querySelector('#spr-status');
    const output = host.querySelector('#spr-output');
    if (!guide || !auto || !manual || !manualRun || !status || !output) return;

    const guideRows = [...analysis.blockers];
    if (analysis.invalidReasons.length) guideRows.push(...analysis.invalidReasons);
    if (externalInvalid) guideRows.push(externalInvalid);
    if (!guideRows.length) {
      guideRows.push('复核只给人工判断用的候选与补拍方向：不会确认身份、不会自动应用，也不改变校验/验收结论。');
    }
    guide.textContent = guideRows.join('；');
    guide.dataset.tone = analysis.blockers.length || analysis.invalidReasons.length || externalInvalid ? 'attn' : '';
    auto.disabled = !analysis.canSubmit || busy;
    manualRun.disabled = !analysis.canSubmit || busy;
    manual.disabled = !analysis.canSubmit || busy;
    auto.textContent = busy ? '复核中…' : '一键自动排查';

    const loadFailed = Boolean(latest && failedLoadKeys.has(cacheKey(latest, session)));
    const statusText = message || (busy ? '正在提交复核任务…'
      : externalInvalid ? externalInvalid
        : loadingKey ? '正在读取当前会话的复核结论…'
        : loadFailed ? '复核结论读取失败：可点击下方重试，旧结论不会被展示。'
          : analysis.running ? '复核任务执行中，完成后才能再次提交。'
            : analysis.failure ? `上次复核未成功：${analysis.failure.error?.message || analysis.failure.error?.code || analysis.failure.status}`
              : '');
    status.hidden = !statusText;
    status.textContent = statusText;
    status.dataset.tone = messageTone || (analysis.failure || loadFailed ? 'risk' : '');

    const result = externalInvalid ? null : analysis.result;
    const renderKey = resultRenderKeyOf(result);
    const candidates = result ? orderedCandidates(result) : [];
    const desiredSelected = candidates.find((c) => c.id === selectedCandidateId)?.id
      || candidates.find((c) => c.id === result?.bestId)?.id || candidates[0]?.id || null;
    const failKey = latest ? cacheKey(latest, session) : '';
    const outputHTML = result
      ? resultHTML(result, desiredSelected)
      : loadFailed && failKey
        ? '<div class="spr-load-error"><p>无法读取这次复核的紧凑摘要；可能是任务详情暂时不可用。</p><button id="spr-retry" class="btn small" type="button">重试读取复核结论</button></div>'
        : (externalInvalid ? '<p class="spr-note">补拍前结论已只读留存，上传后不再作为当前结论；请完成登记与重新复核后查看变化对比。</p>'
          : (analysis.invalidReasons.length || analysis.failure ? '<p class="spr-note">当前没有可展示的成功复核结论：失败、版本变化或断连后旧结论已失效，请按新版本重新发起复核。</p>' : ''));
    const modeKey = result ? 'result' : loadFailed ? 'load-error' : (externalInvalid || analysis.invalidReasons.length || analysis.failure) ? 'invalid' : 'empty';
    const viewKey = `${renderKey}|${modeKey}`;
    if (viewKey !== renderedResultKey || !output.firstChild) {
      const focusKey = document.activeElement && output.contains(document.activeElement)
        ? document.activeElement.getAttribute('data-spr-focus') : null;
      renderedResultKey = viewKey;
      renderedSelectedId = desiredSelected;
      output.innerHTML = outputHTML;
      if (result) hydrateThumbnails(output.querySelector('#spr-compare-slot'));
      if (focusKey) {
        const next = output.querySelector(`[data-spr-focus="${CSS.escape ? CSS.escape(focusKey) : focusKey}"]`);
        next?.focus?.({ preventScroll: true });
      }
    } else if (result && renderedSelectedId !== desiredSelected) {
      renderedSelectedId = desiredSelected;
      updateCompare(output, result, desiredSelected);
    }
  }

  async function submit(mode, ids = []) {
    if (busy) return;
    const analysis = analyzePartReviewState(getState());
    if (!analysis.canSubmit) {
      setMessage(analysis.blockers[0] || analysis.invalidReasons[0] || '当前不能提交复核', 'risk');
      render();
      return;
    }
    const info = getState().info || {};
    const modelSha = text(info.modelVersion?.sha);
    const photoHash = text(info.photoHash);
    if (!modelSha || !photoHash) {
      setMessage('会话尚未报告当前模型/照片版本，请刷新后重试', 'risk');
      render();
      return;
    }
    const params = mode === 'auto' ? { autoTargets: true } : { partIds: ids };
    busy = true;
    failedLoadKeys.clear();
    setMessageOnly('正在提交零件复核任务…');
    render();
    try {
      const created = await apiFetch('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: PART_REVIEW_KIND,
          expect: { modelSha, photoHash },
          params,
          note: mode === 'auto' ? '网页自动零件排查' : `网页指定实例复核：${ids.join(',')}`,
        }),
      });
      if (!created.ok) {
        setMessage(`未能提交复核：${created.text || created.body?.error || '服务端拒绝'}`, 'risk');
        return;
      }
      const task = created.body?.task;
      if (!task?.id) {
        setMessage('服务端没有返回任务编号，请刷新后重试', 'risk');
        return;
      }
      let finalTask = task;
      if (task.status === 'queued') {
        const run = await runTaskById(task.id);
        if (!run.ok) {
          setMessage(`任务 ${task.id} 已登记但未能执行：${run.text || run.body?.error || '请稍后刷新'}`, 'risk');
          return;
        }
        finalTask = run.body?.task || task;
      }
      // 任务详情是本地唯一可信终态：HTTP 200 或 status=ok 都不能替代 result.ok。
      loadedTask = finalTask;
      loadedKey = cacheKey(finalTask, currentSession());
      const failedText = finalTask.error?.message || finalTask.error?.code
        || list(finalTask.result?.errors).map((e) => (isRecord(e) ? (e.msg || e.message || e.code) : e)).filter(Boolean).join('；');
      if (finalTask.status !== 'ok' || finalTask.result?.stage !== PART_REVIEW_KIND
        || finalTask.result?.ok !== true) {
        setMessage(`复核未成功：${failedText || `任务状态 ${finalTask.status || '未知'}`}`, 'risk');
        onToast('零件复核未成功，未生成可用结论', true);
        return;
      }
      setMessage(mode === 'auto' ? '自动排查已执行，请查看复核摘要。' : `实例 ${ids.join(',')} 的复核已执行。`, 'ok');
      onToast('零件复核已完成，结论只供人工判断', false);
    } catch (err) {
      setMessage(`复核失败：${err?.message || err}`, 'risk');
    } finally {
      busy = false;
      try { await refreshAll(); } catch { /* 刷新失败由会话恢复区显示 */ }
      render();
    }
  }

  function wire(panel) {
    if (!panel || panel.dataset.sprWired === '1') return;
    panel.dataset.sprWired = '1';
    panel.addEventListener('click', (e) => {
      if (e.target?.closest?.('#spr-auto')) { submit('auto'); return; }
      if (e.target?.closest?.('#spr-manual-run')) {
        const input = panel.querySelector('#spr-manual');
        const ids = parseManualPartIds(input?.value);
        if (!ids) {
          setMessage('请填写 1..3 个合法实例编号（逗号或空格分隔，例如 p1,p2）', 'risk');
          render();
          input?.focus();
          return;
        }
        submit('manual', ids);
        return;
      }
      const candidate = e.target?.closest?.('[data-spr-candidate]');
      if (candidate) {
        selectedCandidateId = candidate.getAttribute('data-spr-candidate');
        render();
        const again = document.querySelector(`[data-spr-candidate="${CSS.escape ? CSS.escape(selectedCandidateId) : selectedCandidateId}"]`);
        again?.focus?.({ preventScroll: true });
        return;
      }
      const retry = e.target?.closest?.('#spr-retry');
      if (retry) {
        const latest = analyzePartReviewState(effectiveState()).latest;
        if (latest) failedLoadKeys.delete(cacheKey(latest, currentSession()));
        setMessageOnly('');
        render();
        return;
      }
      const locate = e.target?.closest?.('[data-spr-locate-id], #spr-locate');
      if (locate) {
        const id = locate.getAttribute('data-spr-locate-id');
        if (id) selectPart(id);
      }
    });
    panel.addEventListener('keydown', (e) => {
      if (!e.target?.matches?.('[data-spr-candidate]')) return;
      if (!['ArrowRight', 'ArrowLeft'].includes(e.key)) return;
      const buttons = [...panel.querySelectorAll('[data-spr-candidate]')];
      const i = buttons.indexOf(e.target);
      const next = buttons[(i + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
      e.preventDefault();
      next?.click();
    });
  }

  function currentSnapshot() {
    const analysis = analyzePartReviewState(effectiveState());
    if (externalInvalid || !analysis.result) return null;
    const latest = analysis.latest;
    const task = loadedTask && loadedTask.id === latest?.id ? loadedTask : latest;
    return { result: analysis.result, task, params: task?.params || null };
  }

  return {
    render, wire, analyze: analyzePartReviewState, currentSnapshot,
    setExternalInvalid(reason = '') { externalInvalid = String(reason || ''); render(); },
    adoptTask(task) {
      if (!task?.id) return;
      loadedTask = task;
      loadedKey = cacheKey(task, currentSession());
      failedLoadKeys.delete(loadedKey);
    },
  };
}
