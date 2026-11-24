/**
 * Geometry asset prefetch, scope toggle badge, and non-disruptive stage mesh refresh.
 */
import { hasGeomAsset, ensureGeomManifest } from './geom-assets.js';
import { onGeometryAssetReady, onLdrawPackReady, prefetchGeometryAssets } from '../editor/display-geometry.js';
import { WORKBENCH_EVENTS } from '../editor/contracts.js';

export function createGeomRefresh(ctx) {
  const {
    perfMark, catalogIndex, getLibraryUI, modelScene, jointDrag,
    requestRender, documentStore, events,
  } = ctx;

  const BOOT_GEOM_PREFETCH_BYTES = 6 * 1024 * 1024;
  /** 预取整体超时：慢服务/离线时不许把「正在搭建模型…」卡在这里。 */
  const BOOT_GEOM_PREFETCH_MS = 2500;
  /** 舞台重建配额：同一份模型最多重建 2 次（资产通常是成批到达的）。 */
  const STAGE_REBUILD_MAX = 2;
  let stageRebuilds = 0;

  /** 模型里用到的件号（去重、按清单声明的 gzBytes 截断到预算内）。 */
  function modelPartIdsBounded(model, budgetBytes = BOOT_GEOM_PREFETCH_BYTES) {
    const seen = new Set();
    const out = [];
    let bytes = 0;
    const declared = (typeof window !== 'undefined' && window.__GEOM_ASSETS__ && window.__GEOM_ASSETS__.parts) || null;
    for (const p of (model && model.parts) || []) {
      const id = String(p && p.part != null ? p.part : '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (!hasGeomAsset(id)) continue;
      const row = declared ? declared[id] : null;
      const gz = Array.isArray(row) ? Number(row[1]) || 0 : 0;
      if (bytes > 0 && bytes + gz > budgetBytes) continue;
      bytes += gz;
      out.push(id);
    }
    return out;
  }

  /**
   * 首屏建场景**之前**把模型用到的按件几何取回来。
   *
   * 为什么必须在建场景之前：舞台几何是 modelScene.load 里同步取的，建完再补只能整场重建
   *（那会打断用户正在看的步骤/爆炸/选择）。超时或失败一律放行：按参数化画，UI 如实标注。
   */
  async function prefetchBootGeometry(model) {
    try {
      await ensureGeomManifest();
      const ids = modelPartIdsBounded(model);
      if (!ids.length) return { requested: 0, ok: 0 };
      const res = await Promise.race([
        prefetchGeometryAssets(ids).catch(() => ({ requested: ids.length, ok: 0 })),
        new Promise((resolve) => setTimeout(() => resolve({ requested: ids.length, ok: -1, timeout: true }), BOOT_GEOM_PREFETCH_MS)),
      ]);
      perfMark('geom:prefetch');
      return res;
    } catch { return { requested: 0, ok: 0 }; }
  }

  /** 零件库首屏那批卡（默认口径只列可添加件）预取，让第一批图直接是真实几何。 */
  function prefetchLibraryFirstScreen(limit = 36) {
    try {
      const rows = catalogIndex.filter({ sort: 'id' }).items || [];
      const ids = rows.slice(0, Math.max(1, limit)).map((r) => r.partId);
      if (ids.length) prefetchGeometryAssets(ids).catch(() => {});
      return ids.length;
    } catch { return 0; }
  }

  /** 「显示全部」开关的 DOM（构造一次，注入到库的筛选行）。 */
  let dataScopeToggle = null;
  let dataScopeObserver = null;

  function buildDataScopeToggle() {
    const lab = document.createElement('label');
    lab.className = 'wb-lib-sort';
    lab.title = '默认只列「有接口 且 有真实几何」的零件；打开后显示全库（含扣不住、或只有近似外形的件）';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = 'wb-lib-showall';
    cb.style.accentColor = 'var(--v3-accent, #8a6a4a)';
    cb.setAttribute('aria-label', '显示全部零件（含无接口或无真实几何的件）');
    cb.addEventListener('change', () => {
      catalogIndex.setShowAll(cb.checked);
      try { getLibraryUI()?.dialog?.refresh?.(); } catch { /* 未就绪 */ }
      syncDataScopeToggle();
    });
    const text = document.createElement('span');
    text.className = 'wb-lib-filterlabel';
    text.textContent = '显示全部';
    lab.append(cb, text);
    return { el: lab, cb, text };
  }

  /** 开关文案随口径更新：默认态写「只列可添加（可添加/全库）」，让数字本身可核对。 */
  function syncDataScopeToggle() {
    if (!dataScopeToggle) return;
    const showAll = Boolean(catalogIndex.showAll);
    dataScopeToggle.cb.checked = showAll;
    let label = '显示全部';
    try {
      const st = catalogIndex.addableStats();
      label = showAll
        ? '显示全部（' + st.total + ' 件）'
        : '只列可添加（' + st.addable + '/' + st.total + '）';
    } catch { /* 统计失败就退回纯文案 */ }
    dataScopeToggle.text.textContent = label;
  }

  /** 把开关注入库的筛选行（库主体首次 open 时才建，所以要等它出现）。幂等。 */
  function ensureDataScopeToggle(ui) {
    // library/index.js 的 API 上**没有** el：外壳在 dialog 上（dialog.el）。
    // 早先按 ui.el 取会拿到 undefined，于是观察器根本没挂上、开关永不出现（实测 0 个注入）。
    const root = (ui && (ui.el || (ui.dialog && ui.dialog.el))) || null;
    if (!root || typeof document === 'undefined') return null;
    const inject = () => {
      const host = root.querySelector('.wb-lib-filters');
      if (!host) return false;
      if (dataScopeToggle && dataScopeToggle.el.isConnected) return true;
      dataScopeToggle = buildDataScopeToggle();
      host.append(dataScopeToggle.el);
      syncDataScopeToggle();
      return true;
    };
    if (inject()) return dataScopeToggle;
    if (typeof MutationObserver !== 'function') return null;
    if (dataScopeObserver) dataScopeObserver.disconnect();
    dataScopeObserver = new MutationObserver(() => {
      if (inject() && dataScopeObserver) { dataScopeObserver.disconnect(); dataScopeObserver = null; }
    });
    dataScopeObserver.observe(root, { childList: true, subtree: true });
    return null;
  }

  /** 库的接线：注入开关 + 打开时预取首屏。幂等。 */
  function installLibraryGeometryWiring(ui) {
    if (!ui) return;
    ensureDataScopeToggle(ui);
    if (ui.__geomWired) return;
    ui.__geomWired = true;
    const openRaw = ui.open;
    if (typeof openRaw === 'function') {
      ui.open = function openWithGeometryPrefetch() {
        const out = openRaw.apply(this, arguments);
        try { prefetchLibraryFirstScreen(); } catch { /* 预取失败不影响开库 */ }
        try { syncDataScopeToggle(); } catch { /* 未就绪 */ }
        return out;
      };
    }
  }

  // ── 资产加载完成 → 让三个消费方各自重绘 ──
  let geomAssetRefreshTimer = 0;
  const pendingGeomAssetParts = new Set();

  /** 舞台现在是否处于「重建一次用户也不会察觉」的干净状态。 */
  function stageIsPristine() {
    try {
      const S = modelScene.S;
      if (!S || !S.model || !S.steps || !S.steps.length) return false;
      if (document.body.dataset.boot !== 'ready') return false;
      if (S.playing) return false;
      if (S.stepIdx !== S.steps.length - 1) return false;   // 停在某一步：重建会把步骤重置
      if (S.sel) return false;                              // 有选中：重建会丢选中
      if (S.hidden && S.hidden.size) return false;          // 有隐藏件：重建会把它们显示回来
      if (S.emode !== 'layer') return false;                // 正在看模块爆炸视图
      if (S.explode && (Math.abs(S.explode.cur) > 1e-4 || Math.abs(S.explode.target) > 1e-4)) return false;
      if (jointDrag.active) return false;                   // 正在拖关节
      return true;
    } catch { return false; }
  }

  /** 详情正在看这一件 → 原地换成新几何。 */
  function refreshDetailForAssets(ids) {
    const lib = typeof getLibraryUI === 'function' ? getLibraryUI() : null;
    const detail = lib && lib.dialog && lib.dialog.detail;
    if (!detail || typeof detail.isOpen !== 'function' || !detail.isOpen()) return false;
    const pid = String(detail.partId || '');
    if (!pid || ids.indexOf(pid) < 0) return false;
    const ad = detail.adapter;
    if (!ad || typeof ad.setPart !== 'function') return false;
    try {
      const res = ad.setPart(pid);
      if (typeof requestRender === 'function') requestRender();
      return Boolean(res && res.ok);
    } catch { return false; }
  }

  /** 模型用到这些件、且舞台干净 → 重建一次场景（几何换成真实网格）。 */
  function refreshStageForAssets(ids) {
    if (!ids || !ids.length) return false;
    if (stageRebuilds >= STAGE_REBUILD_MAX) return false;
    let model = null;
    try { model = documentStore.modelSnapshot(); } catch { return false; }
    if (!model || !Array.isArray(model.parts) || !model.parts.length) return false;
    const wanted = new Set(ids.map(String));
    let used = false;
    for (const p of model.parts) { if (wanted.has(String(p && p.part))) { used = true; break; } }
    if (!used) return false;
    if (!stageIsPristine()) return false;
    try {
      modelScene.load(model, { keepView: true });
      stageRebuilds += 1;
      requestRender();
      return true;
    } catch (err) {
      console.warn('[geom] 舞台按件几何重建失败，保持当前显示', err);
      return false;
    }
  }

  /** 一批资产到齐后的统一刷新（合帧，避免逐件触发重绘）。 */
  function applyGeomAssetRefresh(ids) {
    if (!ids.length) return;
    try {
      if (ctx.thumbnails?.invalidateParts) ctx.thumbnails.invalidateParts(ids);
      const lib = getLibraryUI?.();
      if (lib?.thumbnails?.invalidateParts) lib.thumbnails.invalidateParts(ids);
      if (lib?.refreshThumbs) lib.refreshThumbs();
    } catch { /* 未就绪 */ }
    const detailDone = refreshDetailForAssets(ids);
    const stageDone = refreshStageForAssets(ids);
    try {
      window.dispatchEvent(new CustomEvent('brickkit:geometry-asset-ready', {
        detail: { parts: ids.slice(0, 200), count: ids.length, detailDone, stageDone },
      }));
    } catch { /* 事件失败不影响显示 */ }
  }

  /**
   * 精选真实几何包解包完成 → 清掉先前按参数化渲染过的缓存（含内存与持久化参数化条），
   * 并通知可见库卡、详情预览与干净舞台重绘为真实 .dat 网格。
   */
  onLdrawPackReady(({ source, upgraded = [] } = {}) => {
    const ids = new Set(upgraded.map(String));
    try {
      const lib = getLibraryUI?.();
      const cards = lib?.dialog?.root?.querySelectorAll?.('.wb-lib-card[data-part]') || [];
      for (const card of cards) {
        const pid = String(card.dataset?.part || '');
        if (pid && (!source || typeof source.has !== 'function' || source.has(pid))) ids.add(pid);
      }
      const detail = lib?.dialog?.detail;
      if (detail?.isOpen?.() && detail.partId) {
        const pid = String(detail.partId);
        if (!source || typeof source.has !== 'function' || source.has(pid)) ids.add(pid);
      }
      const snap = documentStore?.modelSnapshot?.();
      for (const p of snap?.parts || []) {
        const pid = String(p?.part || '');
        if (pid && (!source || typeof source.has !== 'function' || source.has(pid))) ids.add(pid);
      }
    } catch { /* 容错 */ }
    try {
      ctx.thumbnails?.invalidateParametric?.(ids.size ? [...ids] : null);
      getLibraryUI?.()?.thumbnails?.invalidateParametric?.(ids.size ? [...ids] : null);
    } catch { /* 未就绪 */ }
    if (ids.size) applyGeomAssetRefresh([...ids]);
  });

  /**
   * 资产就绪监听：合帧窗口 200ms。一次滚动能带回十几件，逐件刷新等于把主线程打满。
   */
  onGeometryAssetReady((info) => {
    const id = String(info && info.partId ? info.partId : '');
    if (!id) return;
    pendingGeomAssetParts.add(id);
    if (geomAssetRefreshTimer) return;
    geomAssetRefreshTimer = setTimeout(() => {
      geomAssetRefreshTimer = 0;
      const ids = [...pendingGeomAssetParts];
      pendingGeomAssetParts.clear();
      applyGeomAssetRefresh(ids);
    }, 200);
  });

  // 换模型 / 换文档后舞台重建配额重新计数（否则同一页里第二次换模型永远补不上几何）
  events.on(WORKBENCH_EVENTS.documentChanged, () => { stageRebuilds = 0; });

  return {
    prefetchBootGeometry,
    prefetchLibraryFirstScreen,
    ensureDataScopeToggle,
    syncDataScopeToggle,
    installLibraryGeometryWiring,
    applyGeomAssetRefresh,
  };
}
