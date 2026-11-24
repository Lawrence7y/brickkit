/**
 * Shared pure/DOM workbench helpers extracted from main.js and viewer-io.js:
 *  - sanitized Chinese import errors (empty / JSON syntax / non-model)
 *  - safe favorites localStorage access
 *  - consistent step subtitle formatting (fixes off-by-one step titles)
 *  - modal overlay + focus trap + Esc/focus-restore controller
 *  - per-tab / per-document draft persistence with revision & conflict guards
 *  - dirty / save-failed / unsynced-photo beforeunload guard
 */

export function cleanImportErrorMessage(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '空文件：没有可打开的内容';
  if (/^(空文件|JSON格式错误|不是模型文件|目录里没有|模型结构有)/.test(s)) return s;
  if (/Unexpected token|Unexpected end|Expected|SyntaxError|JSON\.parse|not valid JSON|文件不是合法 JSON/i.test(s)) {
    return 'JSON格式错误：请检查文件内容是否为有效的 JSON';
  }
  if (/没有模型对象|没有 parts 数组|parts 必须是数组|format 必须是/i.test(s)) {
    return '不是模型文件：请打开有效的模型或工作台草稿 JSON';
  }
  return s;
}

export function readFavoritesSet(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem?.('brickkit.favorites');
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((x) => typeof x === 'string' && x.length > 0));
  } catch {
    return new Set();
  }
}

/**
 * Format a step's subtitle so auto-numbered titles like "第 51 步" stay aligned
 * with the displayed 1-based step index (stepIdx + 1 / steps.length).
 */
export function formatStepSubtitle(steps, stepIdx, { emptyLastLabel = '完整模型' } = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const i = Math.max(0, Math.min(list.length - 1, Number(stepIdx) || 0));
  const st = list[i] || {};
  const raw = String(st.title ?? '').trim();
  const isGenericStep = /^第\s*(\d+)\s*步$/.test(raw);
  if ((!raw || isGenericStep) && emptyLastLabel && i === list.length - 1 && !(st.parts || []).length) {
    return emptyLastLabel;
  }
  if (!raw) return '';
  const m = raw.match(/^第\s*(\d+)\s*步$/);
  if (m && Number(m[1]) !== i + 1) {
    return `第 ${i + 1} 步`;
  }
  return raw;
}

export function photoHasUnsyncedMask(photos) {
  if (!Array.isArray(photos)) return false;
  return photos.some((p) => Boolean(
    p && (
      p.maskUnsynced === true
      || p.unsynced === true
      || p.pendingMaskSync === true
      || p.pendingSync === true
      || p._maskDirty === true
      || p.maskDirty === true
      || p.maskSynced === false
      || p.maskReview
      || (p.maskData && p.maskReviewed === false)
    )
  ));
}

export function shouldWarnBeforeUnload({
  dirty = false,
  saveStatus = 'saved',
  hasPendingSaveTimer = false,
  photoUnsynced = false,
} = {}) {
  if (dirty) return true;
  if (saveStatus === 'failed' || saveStatus === 'saving') return true;
  if (hasPendingSaveTimer) return true;
  if (photoUnsynced) return true;
  return false;
}

function getFocusableElements(container) {
  if (!container?.querySelectorAll) return [];
  const sel = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  return Array.from(container.querySelectorAll(sel)).filter((el) => {
    if (!el || el.hidden || (typeof el.closest === 'function' && el.closest('[hidden]'))) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    return true;
  });
}

/**
 * Accessible modal overlay controller for #help-dialog / #confirm-dialog:
 *  - sets inert / aria-hidden on background regions (#app, #library-root)
 *  - moves initial focus into dialog and restores trigger focus on close
 *  - traps Tab / Shift+Tab inside dialog
 *  - closes on Esc or backdrop click (in capture phase to override canvas keys)
 */
export function createModalController(dialogEl, {
  doc = dialogEl?.ownerDocument || globalThis.document,
  initialFocusSelector = null,
  backgroundSelectors = ['#app', '#library-root'],
  onClose = null,
  closeOnBackdrop = true,
} = {}) {
  let prevFocus = null;
  let savedBg = [];
  let isOpen = false;

  const isVisible = () => Boolean(dialogEl && !dialogEl.hidden);

  function setBackgroundInert(active) {
    if (!doc?.querySelector) return;
    if (active) {
      savedBg = [];
      for (const sel of backgroundSelectors) {
        const el = doc.querySelector(sel);
        if (!el || el === dialogEl || el.contains(dialogEl)) continue;
        savedBg.push({
          el,
          inert: el.inert,
          ariaHidden: el.getAttribute('aria-hidden'),
        });
        try { el.inert = true; } catch { /* ignore */ }
        el.setAttribute('aria-hidden', 'true');
      }
    } else {
      for (const item of savedBg) {
        try { item.el.inert = Boolean(item.inert); } catch { /* ignore */ }
        if (item.ariaHidden == null) item.el.removeAttribute('aria-hidden');
        else item.el.setAttribute('aria-hidden', item.ariaHidden);
      }
      savedBg = [];
    }
  }

  function focusInitial() {
    if (!dialogEl) return;
    const preferred = initialFocusSelector ? dialogEl.querySelector(initialFocusSelector) : null;
    const focusables = getFocusableElements(dialogEl);
    const target = (preferred && !preferred.disabled) ? preferred : focusables[0];
    if (target?.focus) {
      try { target.focus({ preventScroll: true }); } catch { target.focus(); }
      return;
    }
    const card = dialogEl.querySelector('.confirm-card') || dialogEl;
    if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');
    try { card.focus?.({ preventScroll: true }); } catch { card.focus?.(); }
  }

  function open({ restoreTo = null } = {}) {
    if (!dialogEl) return;
    if (!isOpen) {
      prevFocus = restoreTo || doc?.activeElement || null;
      setBackgroundInert(true);
      isOpen = true;
    }
    dialogEl.hidden = false;
    dialogEl.setAttribute('aria-hidden', 'false');
    focusInitial();
  }

  function close(reason = 'close') {
    if (!dialogEl) return;
    const wasOpen = isOpen || !dialogEl.hidden;
    dialogEl.hidden = true;
    dialogEl.setAttribute('aria-hidden', 'true');
    if (isOpen) {
      isOpen = false;
      setBackgroundInert(false);
    }
    if (wasOpen) onClose?.(reason);
    const restore = prevFocus;
    prevFocus = null;
    if (restore && restore.isConnected !== false && typeof restore.focus === 'function') {
      try { restore.focus({ preventScroll: true }); } catch { restore.focus(); }
    }
  }

  function onKeyDown(e) {
    if (!isVisible()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close('escape');
      return;
    }
    if (e.key === 'Tab') {
      const list = getFocusableElements(dialogEl);
      e.preventDefault();
      e.stopPropagation();
      if (!list.length) {
        focusInitial();
        return;
      }
      const cur = doc?.activeElement;
      const idx = list.indexOf(cur);
      const next = e.shiftKey
        ? (idx <= 0 ? list.length - 1 : idx - 1)
        : (idx === -1 || idx >= list.length - 1 ? 0 : idx + 1);
      try { list[next].focus({ preventScroll: true }); } catch { list[next].focus(); }
    }
  }

  function onPointerDown(e) {
    if (!isVisible()) return;
    if (closeOnBackdrop && e.target === dialogEl) {
      close('backdrop');
    }
  }

  doc?.addEventListener?.('keydown', onKeyDown, true);
  dialogEl?.addEventListener?.('click', onPointerDown);

  return {
    open,
    close,
    isOpen: isVisible,
    destroy() {
      doc?.removeEventListener?.('keydown', onKeyDown, true);
      dialogEl?.removeEventListener?.('click', onPointerDown);
      if (isOpen) setBackgroundInert(false);
    },
  };
}

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Per-tab + per-document IndexedDB draft persistence controller.
 *  - Isolates tabs via sessionStorage tabId so concurrent tabs never clobber one another
 *  - Captures revision/docId before async IDB writes so slow writes never markSaved newer edits
 *  - Detects cross-tab edits to the same docId and preserves separate conflict branches
 */
export function createDraftStore({
  idb,
  storage = globalThis.sessionStorage,
  documentStore,
  tray,
  draftViewSnapshot,
  setSaveState = () => {},
  notify = () => {},
  debounceMs = 500,
} = {}) {
  let tabId = null;
  try { tabId = storage?.getItem?.('brickkit.tabId') || null; } catch { tabId = null; }
  if (!tabId) {
    tabId = makeId('tab');
    try { storage?.setItem?.('brickkit.tabId', tabId); } catch { /* ignore */ }
  }

  let docId = null;
  try { docId = storage?.getItem?.('brickkit.docId') || null; } catch { docId = null; }
  if (!docId) {
    docId = makeId('doc');
    try { storage?.setItem?.('brickkit.docId', docId); } catch { /* ignore */ }
  }

  let baseRevision = 0;
  let docGen = 0;
  let saveTimer = null;
  let writing = false;
  let pendingWrite = false;
  let conflictNotifiedFor = new Set();

  const tabKey = () => `draft:tab:${tabId}`;
  const docKey = (id = docId) => `draft:doc:${id}`;

  function setDocId(nextId = makeId('doc'), nextBaseRev = documentStore?.getSnapshot?.().revision || 0) {
    docId = String(nextId || makeId('doc'));
    baseRevision = Number(nextBaseRev) || 0;
    docGen += 1;
    try { storage?.setItem?.('brickkit.docId', docId); } catch { /* ignore */ }
    return docId;
  }

  function resetNewDocument(explicitDocId = null) {
    clearTimeout(saveTimer);
    saveTimer = null;
    pendingWrite = false;
    return setDocId(explicitDocId || makeId('doc'), documentStore?.getSnapshot?.().revision || 0);
  }

  async function readSavedDraft({ disabled = false, requestedSample = null } = {}) {
    if (disabled) return null;
    let prevSample = null;
    try { prevSample = storage?.getItem?.('brickkit.sample') || null; } catch { prevSample = null; }
    if (requestedSample) {
      try { storage?.setItem?.('brickkit.sample', String(requestedSample)); } catch { /* ignore */ }
      if (prevSample && prevSample !== String(requestedSample)) return null;
    } else if (prevSample) {
      try { storage?.removeItem?.('brickkit.sample'); } catch { /* ignore */ }
    }

    const raw = await idb?.get?.(tabKey()).catch(() => null);
    if (!raw || typeof raw !== 'string') return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.kind !== 'brickkit-workbench-draft' || !parsed.model) return null;
      return { parsed, raw };
    } catch {
      return null;
    }
  }

  function buildPayload(capturedDocId, capturedRev, savedBaseRev) {
    const view = typeof draftViewSnapshot === 'function' ? draftViewSnapshot() : null;
    const baseText = documentStore.serialize({
      as: 'draft',
      tray: tray ? tray.serialize() : [],
      view,
    });
    const obj = JSON.parse(baseText);
    obj.docId = capturedDocId;
    obj.tabId = tabId;
    obj.baseRevision = savedBaseRev;
    obj.savedRevision = capturedRev;
    return JSON.stringify(obj, null, 1);
  }

  async function writeNow({ notifyOnSuccess = false } = {}) {
    clearTimeout(saveTimer);
    saveTimer = null;

    if (writing) {
      pendingWrite = true;
      return { ok: true, queued: true };
    }

    writing = true;
    setSaveState('saving');
    const capturedSnap = documentStore.getSnapshot();
    const capturedRev = capturedSnap.revision;
    let expectedGen = docGen;
    let targetDocId = docId;

    try {
      const existingRaw = await idb.get(docKey(targetDocId)).catch(() => null);
      if (docGen !== expectedGen) return { ok: true, stale: true, docId: targetDocId, revision: capturedRev };
      if (existingRaw && typeof existingRaw === 'string') {
        try {
          const existing = JSON.parse(existingRaw);
          if (
            existing
            && existing.tabId
            && existing.tabId !== tabId
            && Number(existing.savedRevision ?? 0) > baseRevision
          ) {
            const conflictKey = `draft:conflict:${targetDocId}:${tabId}`;
            const branchPayload = buildPayload(targetDocId, capturedRev, baseRevision);
            await idb.set(conflictKey, branchPayload);
            if (docGen !== expectedGen) return { ok: true, stale: true, docId: targetDocId, revision: capturedRev };
            if (!conflictNotifiedFor.has(targetDocId)) {
              conflictNotifiedFor.add(targetDocId);
              notify('检测到另一标签页修改了同一草稿，已保留当前副本为独立分支', true);
            }
            targetDocId = setDocId(makeId('doc'), capturedRev);
            expectedGen = docGen;
          }
        } catch { /* ignore malformed remote doc entry */ }
      }

      if (docGen !== expectedGen) {
        return { ok: true, stale: true, docId: targetDocId, revision: capturedRev };
      }
      const payload = buildPayload(targetDocId, capturedRev, baseRevision);
      await idb.set(tabKey(), payload);
      await idb.set(docKey(targetDocId), payload);

      const currentSnap = documentStore.getSnapshot();
      const unchanged = currentSnap.revision === capturedRev && docId === targetDocId && docGen === expectedGen;
      if (unchanged) {
        baseRevision = capturedRev;
        documentStore.markSaved();
        setSaveState('saved');
        if (notifyOnSuccess) notify('已保存草稿');
      } else {
        // Newer edit or document switch landed while IDB write was in flight: keep dirty
        pendingWrite = true;
      }
      return { ok: true, stale: !unchanged, docId: targetDocId, revision: capturedRev };
    } catch (err) {
      console.error(err);
      documentStore.markSaveFailed();
      setSaveState('failed');
      notify('保存失败，请下载草稿', true);
      return { ok: false, error: err };
    } finally {
      writing = false;
      if (pendingWrite) {
        pendingWrite = false;
        const latest = documentStore.getSnapshot();
        if (latest.dirty) scheduleAutosave();
      }
    }
  }

  function scheduleAutosave() {
    setSaveState('saving');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void writeNow();
    }, debounceMs);
  }

  function applyRestoredMeta(parsed) {
    if (parsed?.docId) setDocId(parsed.docId, parsed.savedRevision ?? parsed.revision ?? 0);
    else setDocId(docId, parsed?.revision ?? 0);
  }

  return {
    get tabId() { return tabId; },
    get docId() { return docId; },
    get hasPendingTimer() { return saveTimer !== null || writing || pendingWrite; },
    tabKey,
    docKey,
    setDocId,
    resetNewDocument,
    readSavedDraft,
    applyRestoredMeta,
    scheduleAutosave,
    saveNow: (opts) => writeNow(opts),
    cancelPending() {
      clearTimeout(saveTimer);
      saveTimer = null;
      pendingWrite = false;
    },
  };
}

const THUMB_NS_VERSION = 'a1';

/**
 * 持久化缩略图的键：在原名前补一层「几何来源 + 命名空间版本」。
 * 解析不出件号（键格式变了）时退回原键 —— 宁可多命中一次缓存，也不要误删别人的条目。
 */
export function thumbPersistKey(key, hasGeomAsset = null) {
  const raw = String(key || '');
  const m = raw.match(/:([^:]+)@[^@]*$/);
  if (!m) return `thumb:${raw}`;
  let kind = 'P';
  try {
    if (typeof hasGeomAsset === 'function' && hasGeomAsset(m[1])) kind = 'A';
  } catch { /* 保持 P */ }
  return `thumb:${kind}${THUMB_NS_VERSION}:${raw}`;
}

/**
 * 缩略图服务外面套一层**资产门**：有官方几何、但还没加载到内存的件，先等这次加载再出图。
 * 失败路径保持原样：加载失败（file:// / 404 / 解压失败）立刻放行 → 仍出参数化图。
 */
export function makeAssetAwareThumbnails(baseThumbnails, { hasGeomAsset, peekGeomAsset, loadGeomAsset } = {}) {
  const facade = Object.create(baseThumbnails);
  facade.get = async function getWithAssetGate(partId, opts = {}) {
    try {
      if (hasGeomAsset?.(partId) && !peekGeomAsset?.(partId)) await loadGeomAsset?.(partId);
    } catch { /* 资产问题不得影响出图：失败就按当前（参数化）几何画 */ }
    return baseThumbnails.get(partId, opts);
  };
  facade.getSync = function getSyncGated(partId, color) {
    try {
      if (hasGeomAsset?.(partId) && !peekGeomAsset?.(partId)) return null;
    } catch { /* 落到原实现 */ }
    return baseThumbnails.getSync(partId, color);
  };
  facade.invalidateParts = function invalidatePartsGated(partIds) {
    baseThumbnails.invalidateParts?.(partIds);
  };
  return facade;
}

/**
 * 离屏零件 ID 缓冲区渲染器（供 diff 归因与测试复用）。
 */
export function renderIdShot({
  THREE,
  renderer,
  scene,
  camera,
  canvas,
  modelState,
  selBox,
  shadow,
  xrayGroup,
  shotFn,
  az,
  el,
  zoom = 1,
  rw,
  rh,
  fixed = null,
} = {}) {
  if (az !== undefined && el !== undefined && typeof shotFn === 'function') {
    // fixed：可选固定相机（{center,hw,hh,roll?}）。窗口截图与 ID 缓冲必须共用同一个相机，
    // 否则"锚点在截图上量出来的位置"与"掩膜交给评分函数时的位置"会对不上。
    shotFn(az, el, zoom, fixed);
  }
  const w = rw || canvas.width || 640;
  const h = rh || canvas.height || 640;

  const rt = new THREE.WebGLRenderTarget(w, h, {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: true,
  });

  const savedMeshes = [];
  const savedEdges = [];
  const idMats = [];

  for (const o of modelState.objs) {
    if (o.edges) {
      savedEdges.push({ edges: o.edges, visible: o.edges.visible });
      o.edges.visible = false;
    }
  }
  const savedSel = selBox ? selBox.visible : false;
  if (selBox) selBox.visible = false;
  const savedShadow = shadow?.group ? shadow.group.visible : false;
  if (shadow?.group) shadow.group.visible = false;
  const savedXray = xrayGroup ? xrayGroup.visible : false;
  if (xrayGroup) xrayGroup.visible = false;

  for (let i = 0; i < modelState.objs.length; i++) {
    const o = modelState.objs[i];
    if (!o.group.visible) continue;
    const k = i + 1;
    const rVal = (k & 0xFF) / 255.0;
    const gVal = ((k >> 8) & 0xFF) / 255.0;
    const bVal = ((k >> 16) & 0xFF) / 255.0;
    const mat = new THREE.ShaderMaterial({
      vertexShader: 'void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
      fragmentShader: 'uniform vec3 uColor;void main(){gl_FragColor=vec4(uColor,1.0);}',
      uniforms: { uColor: { value: new THREE.Vector3(rVal, gVal, bVal) } },
      side: THREE.DoubleSide,
      depthTest: true,
      depthWrite: true,
    });
    idMats.push(mat);

    for (const m of (o.meshes || [o.mesh])) {
      if (!m) continue;
      savedMeshes.push({ mesh: m, mat: m.material, visible: m.visible });
      m.material = mat;
    }
  }

  const prevClearColor = new THREE.Color();
  renderer.getClearColor(prevClearColor);
  const prevClearAlpha = renderer.getClearAlpha();
  const prevRT = renderer.getRenderTarget();

  renderer.setRenderTarget(rt);
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  renderer.render(scene, camera);

  const pixels = new Uint8Array(w * h * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, w, h, pixels);

  renderer.setRenderTarget(prevRT);
  renderer.setClearColor(prevClearColor, prevClearAlpha);

  for (const s of savedMeshes) {
    s.mesh.material = s.mat;
    s.mesh.visible = s.visible;
  }
  for (const s of savedEdges) {
    s.edges.visible = s.visible;
  }
  if (selBox) selBox.visible = savedSel;
  if (shadow?.group) shadow.group.visible = savedShadow;
  if (xrayGroup) xrayGroup.visible = savedXray;
  for (const m of idMats) m.dispose();
  rt.dispose();

  const idArray = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) {
    const srcY = h - 1 - y;
    const dstRow = y * w;
    const srcRow = srcY * w * 4;
    for (let x = 0; x < w; x++) {
      const si = srcRow + x * 4;
      if (pixels[si + 3] > 0) {
        idArray[dstRow + x] = pixels[si] | (pixels[si + 1] << 8) | (pixels[si + 2] << 16);
      }
    }
  }

  let binary = '';
  const bytes = new Uint8Array(idArray.buffer);
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return {
    width: w,
    height: h,
    partIds: modelState.objs.map((o) => o.p.id),
    base64: btoa(binary),
  };
}

export const HORIZONTAL_BREAK_DIRS = Object.freeze({
  'x-pos-break': [1, 0, 0],
  'x-neg-break': [-1, 0, 0],
  'z-pos-break': [0, 0, 1],
  'z-neg-break': [0, 0, -1],
});

/**
 * Attempt a horizontal disconnected move (+X / -X / +Z / -Z) via commitMove.
 * When `offset` is omitted, tries all 4 horizontal cardinal directions in order.
 */
export function attemptHorizontalDisconnect({ ids, offset = null, commitMove, notify } = {}) {
  const targetIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (!targetIds.length || typeof commitMove !== 'function') {
    return { ok: false, reason: '没有可移动的零件' };
  }
  if (Array.isArray(offset)) {
    const res = commitMove(targetIds, offset, { breakConnections: true });
    if (!res?.ok) notify?.(res?.reason || '该方向有遮挡或会使邻件悬空，已保持原样', true);
    return res;
  }
  const dirs = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  let lastReason = '';
  for (const delta of dirs) {
    const res = commitMove(targetIds, delta, { breakConnections: true });
    if (res?.ok) return res;
    if (res?.reason) lastReason = res.reason;
  }
  const msg = lastReason ? `水平方向无法独立移动：${lastReason}` : '四周都有零件挡住，无法水平独立移动';
  notify?.(msg, true);
  return { ok: false, reason: msg };
}
