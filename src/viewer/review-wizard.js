// BrickKit 0.3 审核向导（T-R1 / T-R2 / T-R3 / S3）：
//   · 列出所有 uncertain / inferred 及带 alternatives 的零件
//   · 逐件跳转 + 3D 高亮定位（可选虚化其余零件）
//   · 旁侧联动展示 evidence 实拍照片（支持本地导入 PW.photos 与会话 /photos/），一键「切到该证据视角」
//   · 候选方案即时 3D 预览（绝不污染 documentStore 撤销栈与正式模型）
// · 「接受当前 / 选用候选 / 标记错误或需补拍」写入 parts[].reviewed 与统计进度（已确认 n / 共 m、存疑占比 %、累计耗时）
// · 支持导出确认后的 brickbuild 0.3 模型 JSON，并与 Grill-Me user-confirmed 真值锁联动

import {
  GRILL_SCHEMA,
  planGrillRound,
  applyGrillAnswers,
  enforceUserConfirmedLocks,
} from '../core/grill/ledger.js';

const clone = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function fmtDuration(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function isReviewCandidatePart(p) {
  if (!p) return false;
  if (p.status === 'uncertain' || p.status === 'inferred') return true;
  if (Array.isArray(p.alternatives) && p.alternatives.length > 0) return true;
  if (p.reviewed && typeof p.reviewed === 'object') return true;
  return false;
}

function isPartConfirmed(p) {
  if (!p) return false;
  if (p.status === 'uncertain' || p.status === 'inferred') return false;
  if (p.reviewed?.choice === 'needs-photo') return false;
  return p.status === 'confirmed' || Boolean(p.reviewed);
}

function normalizeEvidenceList(evidence) {
  if (!evidence) return [];
  const raw = Array.isArray(evidence) ? evidence : [evidence];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ ref: item.trim(), box: null, note: '' });
    } else if (item && typeof item === 'object') {
      const ref = String(item.photo || item.photoId || item.id || item.file || '').trim();
      if (!ref) continue;
      const box = Array.isArray(item.box) && item.box.length === 4 && item.box.every(Number.isFinite) ? item.box : null;
      out.push({
        ref,
        box,
        note: typeof item.note === 'string' ? item.note : '',
        azimuth: Number.isFinite(item.azimuth) ? item.azimuth : null,
        elevation: Number.isFinite(item.elevation) ? item.elevation : null,
        roll: Number.isFinite(item.roll) ? item.roll : null,
      });
    }
  }
  return out;
}

function photoMatchKey(p, ref) {
  if (!p || !ref) return false;
  const target = String(ref).trim().toLowerCase();
  const baseTarget = target.split(/[\\/]/).pop();
  const id = String(p.id || '').trim().toLowerCase();
  const file = String(p.file || '').trim().toLowerCase();
  const baseFile = file.split(/[\\/]/).pop();
  const name = String(p.name || '').trim().toLowerCase();
  return id === target || file === target || name === target || baseFile === baseTarget || baseFile === target;
}

function safeImageUrl(u) {
  if (typeof u !== 'string') return '';
  const t = u.trim();
  if (!t) return '';
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(t)) return t;
  if (/^https?:\/\//i.test(t) || /^\//.test(t) || /^blob:/i.test(t)) return t;
  return '';
}

export function computeReviewStats(model, liveElapsedMs = 0) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const queue = parts.filter(isReviewCandidatePart);
  const confirmed = queue.filter(isPartConfirmed).length;
  const totalUncertainOrInferred = parts.filter((p) => p.status === 'uncertain' || p.status === 'inferred').length;
  const uncertainPct = parts.length ? Math.round((totalUncertainOrInferred / parts.length) * 1000) / 10 : 0;
  const savedElapsed = parts.reduce((acc, p) => acc + (Number(p?.reviewed?.elapsedMs) > 0 ? Number(p.reviewed.elapsedMs) : 0), 0);
  return {
    totalParts: parts.length,
    totalReviewables: queue.length,
    confirmedCount: confirmed,
    pendingCount: Math.max(0, queue.length - confirmed),
    uncertainCount: totalUncertainOrInferred,
    uncertainPct,
    elapsedMs: savedElapsed + Math.max(0, Number(liveElapsedMs) || 0),
  };
}

export function buildModelGrillRound(model, {
  maxQuestions = 3,
  round = 1,
  lockedFacts = null,
  grillSkipped = null,
} = {}) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const candidates = [];
  for (const p of parts) {
    if (!p?.id || isPartConfirmed(p)) continue;
    const alts = Array.isArray(p.alternatives) ? p.alternatives : [];
    const hasEvidence = Array.isArray(p.evidence) ? p.evidence.length > 0 : Boolean(p.evidence);
    if (alts.length > 0) {
      candidates.push({
        id: `grill:ab:${p.id}`,
        factKey: `part:${p.id}`,
        category: 'ab-choice',
        cost: 'choice',
        impact: 0.85,
        partIds: [p.id],
        prompt: `零件 ${p.id} (${p.part}) 存在 ${alts.length} 个候选方案，请确认实际外观与零件号`,
        options: [
          { id: 'orig', value: { part: p.part, color: p.color }, label: `保留原方案 ${p.part} (色 ${p.color})` },
          ...alts.map((alt, i) => ({
            id: `alt:${i}`,
            value: { part: alt.part ?? p.part, color: alt.color ?? p.color },
            label: `选用候选 #${i + 1}: ${alt.part ?? p.part} (色 ${alt.color ?? p.color})${alt.reason ? ` — ${alt.reason}` : ''}`,
          })),
        ],
      });
    } else if (p.status === 'uncertain' && !hasEvidence) {
      candidates.push({
        id: `grill:photo:${p.id}`,
        factKey: `part:${p.id}`,
        category: 'capture-photo',
        cost: 'photo',
        impact: 0.78,
        partIds: [p.id],
        prompt: `零件 ${p.id} (${p.part}) 标记为 uncertain 且缺少实拍 evidence，建议补拍局部特写或直接确认`,
      });
    } else if (p.status === 'inferred' || p.status === 'uncertain') {
      candidates.push({
        id: `grill:anchor:${p.id}`,
        factKey: `part:${p.id}`,
        category: 'anchor',
        cost: 'text',
        impact: p.status === 'uncertain' ? 0.65 : 0.55,
        partIds: [p.id],
        prompt: `零件 ${p.id} (${p.part}) 当前为 ${p.status}（${p.note || '隐蔽支撑/待核实件'}），是否锁定为实物真值？`,
      });
    }
  }

  const facts = Array.isArray(lockedFacts) ? lockedFacts : (Array.isArray(model?.meta?.lockedFacts) ? model.meta.lockedFacts : []);
  const skipped = Array.isArray(grillSkipped) ? grillSkipped : (Array.isArray(model?.meta?.grillSkipped) ? model.meta.grillSkipped : []);
  const answeredIds = facts.map((f) => f?.source).filter(Boolean);
  const skippedIds = skipped.map((s) => (typeof s === 'string' ? s : s?.id)).filter(Boolean);
  return planGrillRound(candidates, { maxQuestions, round, answeredIds, skippedIds });
}

export function createReviewWizard({
  cat,
  documentStore,
  modelScene,
  getLocalPhotos = () => [],
  getSessionPhotos = () => [],
  selectPart = () => {},
  selectPhoto = () => {},
  setView = () => {},
  requestRender = () => {},
  download = () => {},
  toast = () => {},
  onAfterCommit = () => {},
  isOrtho = () => false,
  syncOrthoCamera = () => {},
}) {
  const $ = (s) => (typeof document !== 'undefined' ? document.querySelector(s) : null);

  const state = {
    activePartId: null,
    previewAltIdx: -1, // -1 表示未启用候选替换预览；>=0 表示正在 3D 预览 alternatives[idx]
    previewActive: false,
    isolate: true,
    partEnteredAt: null,
    timerId: null,
    lockedFacts: clone(documentStore.modelSnapshot()?.meta?.lockedFacts || []),
    grillSkipped: clone(documentStore.modelSnapshot()?.meta?.grillSkipped || []),
  };

  function getModel() {
    return documentStore.modelSnapshot();
  }

  function getQueue() {
    const m = getModel();
    return (m?.parts || []).filter(isReviewCandidatePart);
  }

  function findPart(id) {
    return (getModel()?.parts || []).find((p) => p.id === id) || null;
  }

  function currentLiveElapsedMs() {
    return state.partEnteredAt && state.activePartId ? Math.max(0, Date.now() - state.partEnteredAt) : 0;
  }

  function resolveEvidencePhoto(ref) {
    const locals = Array.isArray(getLocalPhotos()) ? getLocalPhotos() : [];
    const sess = Array.isArray(getSessionPhotos()) ? getSessionPhotos() : [];
    const localHit = locals.find((p) => photoMatchKey(p, ref)) || null;
    const sessHit = sess.find((p) => photoMatchKey(p, ref)) || null;
    const merged = { ...(sessHit || {}), ...(localHit || {}) };
    const hasHttp = typeof location !== 'undefined' && /^https?:$/i.test(location.protocol);
    const file = merged.file || sessHit?.file || localHit?.file || '';
    const imgUrl = safeImageUrl(localHit?.dataUrl)
      || safeImageUrl(merged.dataUrl)
      || (hasHttp && file ? `/photos/${encodeURIComponent(file)}` : '');
    return {
      found: Boolean(localHit || sessHit),
      photo: Object.keys(merged).length ? merged : null,
      imgUrl,
      azimuth: Number.isFinite(merged.azimuth) ? merged.azimuth : null,
      elevation: Number.isFinite(merged.elevation) ? merged.elevation : null,
      roll: Number.isFinite(merged.roll) ? merged.roll : null,
      file: file || ref,
      id: merged.id || ref,
    };
  }

  function clearPreview({ rerenderScene = true } = {}) {
    if (!state.previewActive) {
      state.previewAltIdx = -1;
      return;
    }
    state.previewActive = false;
    state.previewAltIdx = -1;
    if (rerenderScene) {
      const m = getModel();
      modelScene.load(m, { keepView: true });
      if (state.activePartId) {
        modelScene.setSelection(state.activePartId);
        modelScene.setIsolate?.(state.isolate ? state.activePartId : null);
      }
      requestRender();
    }
    renderActivePanel();
  }

  function previewAlternative(altIdx) {
    const p = findPart(state.activePartId);
    if (!p) return { ok: false, reason: 'no-active-part' };
    if (altIdx === -1 || altIdx === null) {
      clearPreview({ rerenderScene: true });
      return { ok: true, preview: 'original' };
    }
    const alts = Array.isArray(p.alternatives) ? p.alternatives : [];
    const alt = alts[altIdx];
    if (!alt) return { ok: false, reason: 'invalid-alternative' };

    const canonical = getModel();
    const previewModel = {
      ...canonical,
      parts: (canonical.parts || []).map((item) => {
        if (item.id !== p.id) return item;
        return {
          ...item,
          ...(alt.part !== undefined ? { part: alt.part } : {}),
          ...(alt.color !== undefined ? { color: alt.color } : {}),
          ...(Array.isArray(alt.at) ? { at: [...alt.at] } : {}),
          ...(alt.rot !== undefined ? { rot: alt.rot } : {}),
          ...(alt.up !== undefined ? { up: alt.up } : {}),
          ...(alt.snot !== undefined ? { snot: alt.snot } : {}),
        };
      }),
    };
    state.previewAltIdx = altIdx;
    state.previewActive = true;
    // 重要：仅更新三维场景，绝对不写入 documentStore（不污染撤销栈与正式模型）
    modelScene.load(previewModel, { keepView: true });
    modelScene.setSelection(p.id);
    modelScene.setIsolate?.(state.isolate ? p.id : null);
    requestRender();
    renderActivePanel();
    return { ok: true, preview: 'alternative', altIdx };
  }

  function focusPart(partId, { jumpCamera = false } = {}) {
    clearPreview({ rerenderScene: false });
    const p = findPart(partId);
    state.activePartId = p ? p.id : null;
    state.partEnteredAt = p ? Date.now() : null;

    const canonical = getModel();
    modelScene.load(canonical, { keepView: true });
    if (p) {
      selectPart(p.id);
      modelScene.setIsolate?.(state.isolate ? p.id : null);
      if (jumpCamera) {
        const evList = normalizeEvidenceList(p.evidence);
        if (evList.length) {
          const resolved = resolveEvidencePhoto(evList[0].ref);
          const az = evList[0].azimuth ?? resolved.azimuth;
          const el = evList[0].elevation ?? resolved.elevation;
          const roll = evList[0].roll ?? resolved.roll ?? 0;
          if (Number.isFinite(az) && Number.isFinite(el)) {
            snapCameraToEvidence({ ref: evList[0].ref, az, el, roll });
          }
        }
      }
    } else {
      modelScene.setIsolate?.(null);
      selectPart(null);
    }
    requestRender();
    render();
    return { ok: Boolean(p), partId: state.activePartId };
  }

  function stepQueue(delta) {
    const queue = getQueue();
    if (!queue.length) return { ok: false, reason: 'empty-queue' };
    const idx = queue.findIndex((p) => p.id === state.activePartId);
    const nextIdx = idx < 0
      ? 0
      : (idx + delta + queue.length) % queue.length;
    return focusPart(queue[nextIdx].id);
  }

  function snapCameraToEvidence({ ref = null, az = null, el = null, roll = 0 } = {}) {
    let targetAz = az;
    let targetEl = el;
    let targetRoll = roll;
    if (ref && (!Number.isFinite(targetAz) || !Number.isFinite(targetEl))) {
      const res = resolveEvidencePhoto(ref);
      targetAz = res.azimuth;
      targetEl = res.elevation;
      targetRoll = res.roll ?? 0;
    }
    if (!Number.isFinite(targetAz) || !Number.isFinite(targetEl)) {
      toast('该证据照片暂无机位角参数', true);
      return { ok: false, reason: 'missing-pose' };
    }
    if (ref) {
      const locals = Array.isArray(getLocalPhotos()) ? getLocalPhotos() : [];
      const hitIdx = locals.findIndex((p) => photoMatchKey(p, ref));
      if (hitIdx >= 0) selectPhoto(hitIdx);
    }
    setView(targetAz, targetEl, 1, false, Number.isFinite(targetRoll) ? targetRoll : 0);
    if (isOrtho()) syncOrthoCamera();
    requestRender();
    return { ok: true, azimuth: targetAz, elevation: targetEl, roll: Number.isFinite(targetRoll) ? targetRoll : 0 };
  }

  function commitDecision(kind, { by = 'reviewer', altIdx = null } = {}) {
    const p = findPart(state.activePartId);
    if (!p) return { ok: false, reason: 'no-active-part' };
    const elapsedMs = Math.max(1, currentLiveElapsedMs());
    const reviewedAt = new Date().toISOString();
    let alt = null;
    let status = 'confirmed';
    let choice = 'accepted';

    if (kind === 'apply-alt') {
      const targetIdx = altIdx !== null ? altIdx : state.previewAltIdx;
      const alts = Array.isArray(p.alternatives) ? p.alternatives : [];
      if (targetIdx < 0 || !alts[targetIdx]) {
        toast('请先点选一个候选方案再「选用候选」', true);
        return { ok: false, reason: 'no-alternative-selected' };
      }
      alt = alts[targetIdx];
      choice = `alt:${targetIdx}`;
      status = 'confirmed';
    } else if (kind === 'needs-photo') {
      status = 'uncertain';
      choice = 'needs-photo';
    }

    // 清除预览态后通过 documentStore 提交原子事务（唯一改写正式模型的入口）
    clearPreview({ rerenderScene: false });
    const res = documentStore.commitTransaction({
      label: `review:${p.id}:${choice}`,
      ops: [{
        op: 'review-part',
        id: p.id,
        status,
        alt,
        promoteVersion: '0.3',
        reviewed: {
          by,
          at: reviewedAt,
          choice,
          elapsedMs,
        },
      }],
    });
    if (!res.ok) {
      const msg = res.errors?.[0]?.msg || '审核提交失败（引入穿模或参数非法）';
      toast(msg, true);
      modelScene.load(getModel(), { keepView: true });
      render();
      return { ok: false, errors: res.errors, reason: msg };
    }

    state.partEnteredAt = Date.now();
    // 同步记录 Grill-Me user-confirmed 真值锁（needs-photo 记为 skip，其余记为 confirm/choose）
    try {
      const roundRes = buildModelGrillRound(getModel(), {
        maxQuestions: 50,
        lockedFacts: state.lockedFacts,
        grillSkipped: state.grillSkipped,
      });
      const cand = [...roundRes.questions, ...roundRes.deferred].find((q) => (q.partIds || []).includes(p.id));
      const obsSnap = {
        format: 'brickbuild-observations',
        version: '0.2',
        lockedFacts: state.lockedFacts,
        grillSkipped: state.grillSkipped,
        grillCandidates: [...roundRes.questions, ...roundRes.deferred],
      };
      const ans = kind === 'needs-photo'
        ? { id: cand?.id || `grill:anchor:${p.id}`, action: 'skip', partIds: [p.id], note: 'reviewer flagged needs-photo' }
        : {
          id: cand?.id || `grill:anchor:${p.id}`,
          action: kind === 'apply-alt' ? 'choose' : 'confirm',
          key: `part:${p.id}`,
          partIds: [p.id],
          value: {
            part: alt?.part ?? p.part,
            color: alt?.color ?? p.color,
            choice,
          },
        };
      const nextObs = applyGrillAnswers(obsSnap, null, [ans]);
      const lockCheck = enforceUserConfirmedLocks(nextObs.observations, { lockedFacts: state.lockedFacts });
      if (lockCheck.ok || kind !== 'needs-photo') {
        state.lockedFacts = nextObs.observations.lockedFacts;
        state.grillSkipped = nextObs.observations.grillSkipped;
      }
    } catch { /* ignore grill sync error */ }
    onAfterCommit();
    modelScene.setSelection(p.id);
    modelScene.setIsolate?.(state.isolate ? p.id : null);
    render();
    toast(
      kind === 'needs-photo'
        ? `已标记 ${p.id} 需补拍 / 错误`
        : kind === 'apply-alt'
          ? `已选用候选并确认 ${p.id}`
          : `已确认 ${p.id}`
    );
    return { ok: true, partId: p.id, status, choice, version: getModel()?.version };
  }

  function answerGrillQuestion({
    id,
    action = 'confirm',
    value,
    optionId,
    partIds = null,
    note = '',
    by = 'reviewer',
  } = {}) {
    if (!id || typeof id !== 'string') return { ok: false, reason: 'missing-question-id' };
    const canonical = getModel();
    const roundRes = buildModelGrillRound(canonical, {
      maxQuestions: 50,
      lockedFacts: state.lockedFacts,
      grillSkipped: state.grillSkipped,
    });
    const allCands = [...roundRes.questions, ...roundRes.deferred];
    const cand = allCands.find((q) => q.id === id) || null;
    const obsSnap = {
      format: 'brickbuild-observations',
      version: '0.2',
      lockedFacts: state.lockedFacts,
      grillSkipped: state.grillSkipped,
      grillCandidates: allCands,
    };
    const answerPayload = {
      id,
      action,
      ...(value !== undefined ? { value } : {}),
      ...(optionId !== undefined ? { optionId } : {}),
      ...(Array.isArray(partIds) ? { partIds } : {}),
      ...(note ? { note } : {}),
    };
    const applied = applyGrillAnswers(obsSnap, canonical, [answerPayload]);
    if (applied.errors.length) {
      return { ok: false, errors: applied.errors, reason: applied.errors[0]?.msg || 'grill-answer-invalid' };
    }
    state.lockedFacts = applied.observations.lockedFacts;
    state.grillSkipped = applied.observations.grillSkipped;

    const targetIds = Array.isArray(partIds) && partIds.length
      ? partIds
      : (cand?.partIds || []);
    if (action !== 'skip' && targetIds.length) {
      let chosenAlt = null;
      if (action === 'choose' && typeof optionId === 'string' && optionId.startsWith('alt:')) {
        const idx = Number(optionId.slice(4));
        const targetPart = findPart(targetIds[0]);
        if (Number.isInteger(idx) && targetPart?.alternatives?.[idx]) {
          chosenAlt = targetPart.alternatives[idx];
        }
      }
      const ops = targetIds.map((pid) => ({
        op: 'review-part',
        id: pid,
        status: 'confirmed',
        alt: chosenAlt,
        promoteVersion: '0.3',
        reviewed: {
          by,
          at: new Date().toISOString(),
          choice: action === 'choose' ? (optionId || 'grill-choose') : 'grill-confirmed',
          elapsedMs: Math.max(1, currentLiveElapsedMs()),
        },
      }));
      const txRes = documentStore.commitTransaction({
        label: `grill:${id}:${action}`,
        ops,
      });
      if (!txRes.ok) {
        return { ok: false, errors: txRes.errors, reason: txRes.errors?.[0]?.msg || 'commit-failed' };
      }
      onAfterCommit();
    }
    render();
    return {
      ok: true,
      schema: GRILL_SCHEMA,
      lockedFacts: [...state.lockedFacts],
      grillSkipped: [...state.grillSkipped],
      applied: applied.applied,
      skipped: applied.skipped,
    };
  }

  function exportReviewedModel({ triggerDownload = true } = {}) {
    clearPreview({ rerenderScene: true });
    const m = clone(getModel());
    m.format = 'brickbuild';
    m.version = '0.3';
    m.meta = {
      ...(m.meta || {}),
      name: documentStore.getSnapshot()?.name || m.meta?.name || 'model',
      ...(state.lockedFacts.length ? { lockedFacts: clone(state.lockedFacts) } : {}),
      ...(state.grillSkipped.length ? { grillSkipped: clone(state.grillSkipped) } : {}),
    };
    const json = JSON.stringify(m, null, 2);
    if (triggerDownload) {
      const safeName = String(m.meta.name || 'model').replace(/[\\/:*?"<>|]/g, '_');
      download(`${safeName}.0.3.brick.json`, json);
      toast('已导出 brickbuild 0.3 审核模型');
    }
    return { model: m, json, stats: computeReviewStats(m, currentLiveElapsedMs()) };
  }

  function colorLabel(code) {
    const c = cat?.colors?.[String(code)];
    return c ? `${code} (${c.zh || c.name})` : String(code);
  }

  function renderActivePanel() {
    const panel = $('#rw-active-panel');
    if (!panel) return;
    const p = findPart(state.activePartId);
    if (!p) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;

    const def = cat?.parts?.[p.part];
    const titleEl = $('#rw-part-title');
    if (titleEl) {
      titleEl.textContent = `${p.id} · ${p.part} ${def?.zh || def?.name || ''}`.trim();
    }
    const statusEl = $('#rw-part-status');
    if (statusEl) {
      const label = p.reviewed?.choice === 'needs-photo'
        ? '需补拍'
        : p.status === 'confirmed'
          ? '已确认'
          : p.status === 'inferred'
            ? '推断 (inferred)'
            : p.status === 'uncertain'
              ? '存疑 (uncertain)'
              : (p.status || '待审');
      statusEl.textContent = label;
      statusEl.className = `sl-tag ${p.status === 'confirmed' && p.reviewed?.choice !== 'needs-photo' ? 'ok' : 'attn'}`;
    }

    const bannerEl = $('#rw-preview-banner');
    if (bannerEl) {
      bannerEl.hidden = !state.previewActive;
      const lbl = $('#rw-preview-label');
      if (lbl && state.previewActive) {
        lbl.textContent = `当前正在 3D 预览候选 #${state.previewAltIdx + 1}（未写入正式模型与撤销历史）`;
      }
    }

    // 1) 证据照片联动区
    const evWrap = $('#rw-evidence');
    if (evWrap) {
      const evs = normalizeEvidenceList(p.evidence);
      if (!evs.length) {
        evWrap.innerHTML = '<div class="empty sub" style="font-size:12px;">该零件暂无关联 evidence 照片</div>';
      } else {
        evWrap.innerHTML = evs.map((ev, idx) => {
          const res = resolveEvidencePhoto(ev.ref);
          const az = ev.azimuth ?? res.azimuth;
          const el = ev.elevation ?? res.elevation;
          const roll = ev.roll ?? res.roll;
          const poseText = Number.isFinite(az) && Number.isFinite(el)
            ? `方位 ${az}° · 俯仰 ${el}°${Number.isFinite(roll) ? ` · 旋转 ${roll}°` : ''}`
            : '机位待标定';
          const boxHtml = ev.box
            ? `<div class="rw-ev-box" style="left:${(ev.box[0] * 100).toFixed(1)}%;top:${(ev.box[1] * 100).toFixed(1)}%;width:${(ev.box[2] * 100).toFixed(1)}%;height:${(ev.box[3] * 100).toFixed(1)}%;"></div>`
            : '';
          const thumbHtml = res.imgUrl
            ? `<div class="rw-ev-thumb-wrap"><img class="rw-ev-img" src="${esc(res.imgUrl)}" alt="${esc(res.id)}">${boxHtml}</div>`
            : `<div class="rw-ev-thumb-wrap rw-ev-placeholder"><span>无本地/会话图：${esc(res.file)}</span></div>`;
          return `
            <div class="rw-ev-card" data-ev-idx="${idx}">
              ${thumbHtml}
              <div class="rw-ev-meta">
                <div class="rw-ev-title">${esc(res.id)}</div>
                <div class="sub" style="font-size:11px;">${esc(poseText)}${ev.note ? ` · ${esc(ev.note)}` : ''}</div>
                <button type="button" class="btn small rw-snap-view" data-ev-ref="${esc(ev.ref)}"
                  data-az="${Number.isFinite(az) ? az : ''}"
                  data-el="${Number.isFinite(el) ? el : ''}"
                  data-roll="${Number.isFinite(roll) ? roll : 0}">切到该证据视角</button>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    // 2) 候选方案列表（原始方案 + alternatives[]）
    const candWrap = $('#rw-candidates');
    if (candWrap) {
      const alts = Array.isArray(p.alternatives) ? p.alternatives : [];
      const cards = [];
      cards.push(`
        <button type="button" class="rw-cand-card${!state.previewActive ? ' active' : ''}" data-alt-idx="-1">
          <div class="rw-cand-head"><strong>原始方案</strong><span class="sub">${esc(p.part)} · 色 ${esc(colorLabel(p.color))}</span></div>
          <div class="sub" style="font-size:11px;">坐标 [${(p.at || []).join(', ')}] · rot ${p.rot ?? 0}° · up ${esc(p.up || '+y')}</div>
        </button>
      `);
      alts.forEach((alt, idx) => {
        const partNo = alt.part ?? p.part;
        const colorNo = alt.color ?? p.color;
        const atArr = Array.isArray(alt.at) ? alt.at : p.at;
        const rotVal = alt.rot ?? p.rot ?? 0;
        const upVal = alt.up ?? p.up ?? '+y';
        const confText = Number.isFinite(alt.confidence) ? ` · 置信 ${Math.round(alt.confidence * 100)}%` : '';
        cards.push(`
          <button type="button" class="rw-cand-card${state.previewActive && state.previewAltIdx === idx ? ' active' : ''}" data-alt-idx="${idx}">
            <div class="rw-cand-head"><strong>候选 #${idx + 1}</strong><span class="sub">${esc(partNo)} · 色 ${esc(colorLabel(colorNo))}${confText}</span></div>
            <div class="sub" style="font-size:11px;">坐标 [${(atArr || []).join(', ')}] · rot ${rotVal}° · up ${esc(upVal)}</div>
            ${alt.reason ? `<div class="rw-cand-reason">${esc(alt.reason)}</div>` : ''}
          </button>
        `);
      });
      candWrap.innerHTML = cards.join('');
    }

    const applyAltBtn = $('#rw-apply-alt');
    if (applyAltBtn) {
      const alts = Array.isArray(p.alternatives) ? p.alternatives : [];
      applyAltBtn.disabled = !(alts.length > 0 && state.previewActive && state.previewAltIdx >= 0);
    }

    // 3) Grill-Me 高信息增益追问卡与 user-confirmed 真值锁状态
    let grillCard = panel.querySelector('.rw-grill-card');
    const roundRes = buildModelGrillRound(getModel(), {
      maxQuestions: 3,
      lockedFacts: state.lockedFacts,
      grillSkipped: state.grillSkipped,
    });
    const activeQ = roundRes.questions.find((q) => (q.partIds || []).includes(p.id)) || roundRes.questions[0] || null;
    const lockedHit = state.lockedFacts.find((f) => f?.key === `part:${p.id}` && f.authority === 'user-confirmed');
    if (activeQ || lockedHit) {
      if (!grillCard) {
        grillCard = document.createElement('div');
        grillCard.className = 'rw-grill-card';
        grillCard.style.cssText = 'margin:8px 0;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--soft);font-size:12px;';
        panel.appendChild(grillCard);
      }
      if (lockedHit) {
        grillCard.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:6px"><strong>真值锁 · user-confirmed</strong><span class="sl-tag ok">已锁定</span></div><div class="sub" style="margin-top:4px">后续迭代不可推翻 ${esc(p.id)} 的用户确认结论。</div>`;
      } else if (activeQ) {
        grillCard.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:6px"><strong>Grill 追问 · ${esc(activeQ.category)}</strong><span class="sl-tag attn">性价比 ${activeQ.score.toFixed(2)}</span></div><div class="sub" style="margin-top:4px">${esc(activeQ.prompt || '')}</div>`;
      }
    } else if (grillCard) {
      grillCard.remove();
    }
  }

  function renderStats() {
    const st = computeReviewStats(getModel(), currentLiveElapsedMs());
    const confEl = $('#rw-progress-confirmed');
    if (confEl) confEl.textContent = `已确认 ${st.confirmedCount} / 共 ${st.totalReviewables}`;
    const pctEl = $('#rw-uncertain-pct');
    if (pctEl) pctEl.textContent = `存疑占比 ${st.uncertainPct}%`;
    const timeEl = $('#rw-elapsed');
    if (timeEl) timeEl.textContent = `耗时 ${fmtDuration(st.elapsedMs)}`;
    const sumEl = $('#rw-summary-msg');
    if (sumEl) {
      sumEl.textContent = st.totalReviewables === 0
        ? '当前模型没有待审核的 uncertain / inferred / 带候选件。'
        : `待处理 ${st.pendingCount} 件 · 全模型共 ${st.totalParts} 件`;
    }
  }

  function renderQueue() {
    const qEl = $('#rw-queue');
    if (!qEl) return;
    const queue = getQueue();
    if (!queue.length) {
      qEl.innerHTML = '<li class="empty">暂无待审核零件（uncertain / inferred / alternatives）</li>';
      return;
    }
    qEl.innerHTML = queue.map((p) => {
      const active = p.id === state.activePartId ? ' active' : '';
      const altCount = Array.isArray(p.alternatives) ? p.alternatives.length : 0;
      const badge = p.reviewed?.choice === 'needs-photo'
        ? '<span class="sl-tag risk">需补拍</span>'
        : p.status === 'confirmed'
          ? '<span class="sl-tag ok">已确认 ✓</span>'
          : `<span class="sl-tag attn">${esc(p.status || '待审')}</span>`;
      return `
        <li class="rw-item${active}" data-part-id="${esc(p.id)}">
          <span class="rw-item-main"><b>${esc(p.id)}</b> · ${esc(p.part)} ${altCount ? `(${altCount} 候选)` : ''}</span>
          ${badge}
        </li>
      `;
    }).join('');
  }

  function render() {
    if (typeof document === 'undefined') return;
    const queue = getQueue();
    const sec = $('#review-wizard-sec');
    if (sec) sec.hidden = queue.length === 0;
    if (state.activePartId && !queue.some((p) => p.id === state.activePartId)) {
      state.activePartId = null;
      state.partEnteredAt = null;
      modelScene.setIsolate?.(null);
    }
    if (!state.activePartId && queue.length) {
      // 自动聚焦第一个尚未确认的待审件（若全确认则不强占视角，等待用户点选）
      const firstPending = queue.find((p) => !isPartConfirmed(p));
      if (firstPending) {
        state.activePartId = firstPending.id;
        state.partEnteredAt = Date.now();
      }
    }
    renderStats();
    renderQueue();
    renderActivePanel();
  }

  function startTimer() {
    if (state.timerId || typeof setInterval !== 'function') return;
    state.timerId = setInterval(() => {
      if (state.activePartId && state.partEnteredAt) renderStats();
    }, 1000);
  }

  function wire() {
    if (typeof document === 'undefined') return;
    $('#rw-prev')?.addEventListener('click', () => stepQueue(-1));
    $('#rw-next')?.addEventListener('click', () => stepQueue(1));
    $('#rw-isolate')?.addEventListener('change', (e) => {
      state.isolate = Boolean(e.target.checked);
      modelScene.setIsolate?.(state.isolate && state.activePartId ? state.activePartId : null);
      requestRender();
    });
    $('#rw-queue')?.addEventListener('click', (e) => {
      const li = e.target?.closest?.('[data-part-id]');
      if (!li) return;
      focusPart(li.dataset.partId);
    });
    $('#rw-candidates')?.addEventListener('click', (e) => {
      const card = e.target?.closest?.('[data-alt-idx]');
      if (!card) return;
      const idx = Number(card.dataset.altIdx);
      previewAlternative(idx);
    });
    $('#rw-clear-preview')?.addEventListener('click', () => clearPreview({ rerenderScene: true }));
    $('#rw-evidence')?.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('.rw-snap-view');
      if (!btn) return;
      const ref = btn.dataset.evRef || null;
      const az = btn.dataset.az !== '' ? Number(btn.dataset.az) : null;
      const el = btn.dataset.el !== '' ? Number(btn.dataset.el) : null;
      const roll = btn.dataset.roll !== '' ? Number(btn.dataset.roll) : 0;
      snapCameraToEvidence({ ref, az, el, roll });
    });
    $('#rw-accept')?.addEventListener('click', () => commitDecision('accept'));
    $('#rw-apply-alt')?.addEventListener('click', () => commitDecision('apply-alt'));
    $('#rw-flag-error')?.addEventListener('click', () => commitDecision('needs-photo'));
    $('#rw-export-03')?.addEventListener('click', () => exportReviewedModel({ triggerDownload: true }));
    startTimer();
    render();
  }

  return {
    wire,
    render,
    focusPart,
    next: () => stepQueue(1),
    prev: () => stepQueue(-1),
    previewAlternative,
    clearPreview: () => clearPreview({ rerenderScene: true }),
    snapToEvidence: snapCameraToEvidence,
    acceptCurrent: (opts) => commitDecision('accept', opts),
    applyAlternative: (altIdx, opts) => commitDecision('apply-alt', { ...(opts || {}), altIdx }),
    flagNeedsPhoto: (opts) => commitDecision('needs-photo', opts),
    exportModel: exportReviewedModel,
    getGrillRound: (opts = {}) => buildModelGrillRound(getModel(), {
      ...opts,
      lockedFacts: state.lockedFacts,
      grillSkipped: state.grillSkipped,
    }),
    answerGrillQuestion,
    getLockedFacts: () => clone(state.lockedFacts),
    getState: () => ({
      activePartId: state.activePartId,
      previewActive: state.previewActive,
      previewAltIdx: state.previewAltIdx,
      isolate: state.isolate,
      queueIds: getQueue().map((p) => p.id),
      stats: computeReviewStats(getModel(), currentLiveElapsedMs()),
    }),
  };
}
