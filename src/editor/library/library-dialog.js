// 零件库弹窗（PRD §4.1）与「从网格打开详情」（PRD §4.2）。
//
// 结构：标题「零件库」+ 右上关闭；搜索框（占位「搜索名称、编号或尺寸」+ 清空按钮）；
// 左侧分类（固定顺序取自 UI_CATEGORIES，显示「标签 + 数量」）＋右侧虚拟网格；
// 筛选行：「装配能力：全部 / 可装配 / 仅展示 / 待核实」、结果数量、「常用 / 编号」排序。
//
// 尺寸：min(1120px, 视口宽−64px) × min(760px, 视口高−64px)；<768px 全屏（CSS 用 data-layout 切换）。
// 虚拟化、缩略图按需请求都在 virtual-grid.js；本文件只管筛选状态、分类、详情切换与动画编排。
//
// ───────── 本轮改造（审计 ISSUE-R2-02）：造得便宜 / 外壳先可用 / 内容分批 / 过期可取消 ─────────
// 旧实现在**构造时**就把整套弹窗 DOM（分类条 14 个按钮、筛选行、结果行、网格、详情视图、已选托盘）
// 建好，而且 createVirtualGrid 构造时立刻 paint() → 一次 4605 件的目录过滤与连通统计。
// 于是「点开零件库」看起来 0 长任务，代价是**首屏同步段**多出 225–348ms（审计称 v9()）。
//
// 现在分三段，段与段之间真的让出绘制（见 scheduler.js），且每段都可取消：
//   ① 构造（createLibraryDialog 返回时）：只有 root / backdrop / 空 dialog 三个节点；
//   ② 首次 open() 的**同步段**：只建外壳——标题、关闭、搜索框、分类条、进度条。
//      搜索可点、关闭可用、分类可见；不建网格、不查目录、不建详情；
//   ③ open() 之后的分批段：右侧骨架 → 首批卡片 → 分类计数 → 剩余可见卡。
//      详情视图与「已选 N」托盘推迟到第一次真正打开详情时再建。
//
// 取消：关窗、改搜索、换分类/子分类/能力、dispose 一律 `scheduler.cancelAll()` + fill 代数前进，
// 在途批次作废（不写进新列表、不留孤儿定时器）。

import {
  UI_CATEGORIES, UI_SHORTCUTS, CAPABILITY, CAPABILITY_LABEL, WORKBENCH_EVENTS,
  categoryLabelOf, subcategoryVocabulary,
} from '../contracts.js';
import { parseDimensionQuery, matchesItemQuery } from '../catalog-index.js';
import {
  el, clear, setHidden, icon, docOf, on, rectOf, trapFocus, nextFrame, timeout, setVar,
} from './dom.js';
import { createScheduler } from './scheduler.js';
import { span, mark } from './perf.js';
import { createVirtualGrid, buildEmptyState, CARD_VIEW } from './virtual-grid.js';
import { createLibraryDetail } from './library-detail.js';
import {
  flyOpen, flyBack, flyToTray, createPickedTray, currentMotion, ANIM,
} from './detail-transition.js';

const CAPABILITY_FILTERS = Object.freeze([
  { id: 'all', label: '全部' },
  { id: CAPABILITY.assemble, label: CAPABILITY_LABEL.assemble },
  { id: CAPABILITY.display, label: CAPABILITY_LABEL.display },
  { id: CAPABILITY.unverified, label: CAPABILITY_LABEL.unverified },
]);

const SORTS = Object.freeze([
  { id: 'usage', label: '常用' },
  { id: 'id', label: '编号' },
]);

const SEARCH_PLACEHOLDER = '搜索名称、编号或尺寸（如 2x4、1x4x3、高3片）';

/** 每批预算（ms）。6ms 是实测值：留出样式与绘制余量，单批不会撞 50ms。 */
const CHUNK_BUDGET_MS = 6;

/** 视口宽度（兼容没有 window 的桩环境）。 */
export function viewportWidth(node) {
  const win = node?.ownerDocument?.defaultView;
  const w = Number(win?.innerWidth);
  if (Number.isFinite(w) && w > 0) return w;
  const h = Number(win?.innerHeight);
  if (Number.isFinite(h) && h > 0) return h * 1.4; // 只用于布局档位判断
  return 1440;
}

/** 布局档位（纯函数，PRD §4.1 / §9）：<768 全屏；768–1199 分类 120px；>=1200 桌面。 */
export function layoutFor(width) {
  const w = Number(width) || 0;
  if (w < 768) return 'mobile';
  if (w < 1200) return 'compact';
  return 'desktop';
}

/** 搜索是否命中某条目（纯函数，与 catalogIndex.filter 的规则保持一致，供测试直接断言）。 */
export function matchesQuery(entry, q) {
  return matchesItemQuery(entry, q);
}

/**
 * 结果区标题（纯函数，规格 §三：「固定显示『当前分类 › 子分类 · N件』；
 * 搜索时显示关键词与筛选标签，并提供清除按钮」）。
 *
 * 输出形如：
 *   { category: '全部', subcategory: '', query: '', filters: [], count: 4605,
 *     title: '全部 · 4605件', hasClear: false, clearLabel: '' }
 *
 * 有搜索词或有非默认筛选时 `hasClear` 为 true，`clearLabel` 是清除按钮的中文说明
 *（含关键词时写成「清除搜索」「清除筛选」两种更具体的说法）。
 */
export function buildResultTitle({
  categoryId = 'all', subcategoryId = null, query = '', capability = 'all', count = 0,
} = {}) {
  const category = categoryLabelOf(categoryId) || categoryLabelOf('all');
  const subcatRow = subcategoryId
    ? subcategoryVocabulary(categoryId).find((s) => s.id === subcategoryId)
    : null;
  const subcategory = subcatRow ? subcatRow.label : '';
  const kw = String(query || '').trim();
  const filters = [];
  if (capability && capability !== 'all') filters.push(CAPABILITY_LABEL[capability] || capability);

  const parts = [category];
  if (subcategory) parts.push(subcategory);
  const title = `${parts.join(' › ')} · ${count}件`;

  // 关键词与筛选标签：搜索时标题必须带出关键词原文，不只是数字变化
  const keywordText = kw ? `关键词「${kw}」` : '';
  const filterText = filters.length ? `筛选：${filters.join('、')}` : '';
  const tags = [keywordText, filterText].filter(Boolean);

  const hasClear = Boolean(kw) || filters.length > 0 || categoryId !== 'all' || Boolean(subcategoryId);
  const clearLabel = kw && !filters.length && categoryId === 'all'
    ? '清除搜索'
    : (kw ? '清除搜索与筛选' : '清除筛选');

  return {
    category,
    subcategory,
    query: kw,
    filters,
    count: Number(count) || 0,
    title,
    tags,
    hasClear,
    clearLabel,
  };
}
/**
 * @param {object} a
 * @param {Element} a.mount      弹窗挂载容器（libraryRoot 下的 overlay）
 * @param {object} a.events
 * @param {object} a.catalogIndex
 * @param {object} a.tray
 * @param {object} a.thumbnails
 * @param {object} a.colors
 * @param {Function|null} a.detailMount
 * @param {(payload:{partId,color,qty})=>void} [a.onAdd] 主会话可旁听添加（默认直接写 tray）
 * @param {()=>string[]} [a.recent] 「最近使用」的零件 id 列表（新→旧）；缺省为空，不编造
 * @param {Function|null} [a.isSimplified] (partId)=>boolean：该件当前是否只有简化外形
 * @param {Function|null} [a.geometryStatus] (partId)=>{simplified,degraded}：附带具体缺口说明
 * @param {()=>void} [a.onClose]
 */
export function createLibraryDialog({
  mount, events, catalogIndex, tray, thumbnails, colors, detailMount,
  onAdd = null, onQuickBuild = null, onClose = null, recent = null,
  isSimplified = null, geometryStatus = null,
}) {
  const doc = docOf(mount);

  const state = { query: '', category: 'all', subcategory: null, capability: 'all', sort: 'usage' };
  let lastPickedColor = 71; // 默认浅蓝灰（与 WIREFRAME_GRAY 71 一致）

  let open = false;
  /**
   * 打开代数：每次 `openDialog` 自增，`close()` 也自增。
   * 延后执行的内容（卡片、计数）带着自己的 token 检查，过期就整段丢弃——
   * 用户「点开 → 立刻关掉 → 再点开」时，第一次的填充不会写进第二次的列表。
   */
  let openToken = 0;
  /**
   * 填充代数：改搜索/换分类/换能力/关窗都会前进。
   * 与 openToken 分开是因为「同一次打开内换筛选」也要作废在途批次，
   * 但不能把弹窗本身判成关闭。
   */
  let fillToken = 0;
  let openerEl = null;
  let progress = null;
  let offTrap = null;
  let lastFocusInDialog = null;
  let detailOpen = false;
  let detailToken = 0;
  let savedScroll = 0;
  let sourceRect = null;
  let closing = false;

  /**
   * 分批调度器：唯一允许「延后做事」的地方。
   * 它保证每批之间经过一次真实绘制（rAF 之后接宏任务），且 cancelAll() 能一次清空。
   */
  const scheduler = createScheduler({ origin: 'dialog' });

  // ───────────────────────────────── 容器：构造时只有这三个节点
  const root = el(doc, 'div', { class: 'wb-lib-root', hidden: true });
  const backdrop = el(doc, 'div', {
    class: 'wb-lib-backdrop',
    onclick: (e) => { if (e.target === backdrop) close(); },
  });
  const dialog = el(doc, 'div', {
    class: 'wb-lib-dialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '零件库',
    tabindex: '-1',
    onclick: (e) => e.stopPropagation?.(),
  });
  backdrop.append(dialog);
  root.append(backdrop);
  mount.append(root);
  // 注意：外壳在文件下方（所有 let 声明之后）由 buildShell() 建好——见「构造期收尾」一节。

  /** 外壳（首次 open 同步建）：标题 / 关闭 / 搜索 / 进度条 / 分类条。 */
  let shell = null;
  /**
   * 由 buildShell 赋值的「失败状态同步」函数。
   *
   * 刻意**不用 setInterval 轮询**：本模块在 Node 测试里被直接 import
   * （`test/audit-library-dialog.test.mjs`），一个常驻定时器会让进程无法退出 ——
   * 实测该测试文件挂满 100s 后被 SIGTERM 杀掉（exitCode 143）。
   * 这与本项目历史上 MessageChannel 未关闭导致 `node --test` 挂死是同一类问题。
   *
   * 改为**事件驱动**：virtual-grid 在失败集合变化时调 `onThumbFailureChange` 回调，
   * 这里只做一次 DOM 更新，没有任何常驻句柄。
   */
  let syncRetryBarRef = null;
  /** 主体（首次 open 后的第一批）：筛选行 / 子分类 / 结果行 / 网格容器 + 骨架。 */
  let body = null;
  let grid = null;
  let detail = null;
  let picked = null;
  let countsPainted = false;
  const catButtons = new Map();

  // ───────────────────────────────── 外壳
  function buildShell() {
    if (shell) return shell;
    // 标题行：真实的「← 返回搭建」按钮 + 标题 + 重试条 + 关闭图标
    const backBtn = el(doc, 'button', {
      type: 'button',
      class: 'wb-lib-back',
      'aria-label': '返回搭建',
      title: '返回搭建',
      onclick: () => close(),
    }, [el(doc, 'span', { text: '← 返回搭建' })]);
    const titleEl = el(doc, 'h2', { class: 'wb-lib-title', text: '零件库', id: 'wb-lib-title' });
    dialog.setAttribute('aria-labelledby', 'wb-lib-title');
    const closeBtn = el(doc, 'button', {
      type: 'button', class: 'wb-lib-iconbtn', 'aria-label': '关闭零件库', title: '关闭零件库',
      onclick: () => close(),
    }, [icon(doc, 'close', 20)]);
    /**
     * 「重试失败缩略图」入口。
     *
     * 为什么必须有 UI 入口：出图失败后有自动重试上限（3 次，防止滚动时忙循环），
     * 达上限的卡片会停在"加载失败"。若没有任何可点的恢复入口，用户唯一出路是
     * 关库重开或刷新页面 —— 那等于把"可恢复"写进注释却没交给用户。
     * 只在确实存在失败件时显示（`retryBar.hidden = true` 默认），不制造噪音。
     */
    const retryBar = el(doc, 'button', {
      type: 'button',
      class: 'wb-lib-retry',
      hidden: true,
      'aria-live': 'polite',
      onclick: () => {
        const n = grid?.retryFailedThumbs?.() || 0;
        syncRetryBar();
        if (n) events.emit?.(WORKBENCH_EVENTS?.toast, { message: `正在重试 ${n} 张缩略图` });
      },
    }, [el(doc, 'span', { text: '部分缩略图加载失败，点此重试' })]);
    const head = el(doc, 'div', { class: 'wb-lib-head' }, [backBtn, titleEl, retryBar, closeBtn]);
    /**
     * 让重试入口的出现/消失跟随真实失败集合。
     * 用轮询而不是事件：失败状态由 virtual-grid 内部维护（每张卡的成功/失败都可能改变它），
     * 为它导出一套事件会让两个模块耦合更深；这里只在库打开期间每 1.5s 读一次只读快照，
     * 开销可忽略，且不会漏掉任何来源的变化。
     */
    function syncRetryBar() {
      if (!retryBar) return;
      const failed = grid?.failedThumbs?.() || [];
      retryBar.hidden = failed.length === 0;
      if (failed.length) retryBar.textContent = `部分缩略图加载失败（${failed.length}），点此重试`;
    }
    syncRetryBarRef = syncRetryBar;

    // 搜索
    const searchInput = el(doc, 'input', {
      class: 'wb-lib-input wb-lib-searchinput',
      type: 'search',
      placeholder: SEARCH_PLACEHOLDER,
      'aria-label': SEARCH_PLACEHOLDER,
      autocomplete: 'off',
      oninput: () => {
        state.query = searchInput.value;
        syncClear();
        resetGridScroll();
        onQueryChanged();
      },
    });
    const clearBtn = el(doc, 'button', {
      type: 'button', class: 'wb-lib-iconbtn wb-lib-clearbtn', 'aria-label': '清空搜索',
      title: '清空搜索', hidden: true,
      onclick: () => {
        searchInput.value = ''; state.query = ''; syncClear();
        resetGridScroll();
        onQueryChanged();
        searchInput.focus?.({ preventScroll: true });
      },
    }, [icon(doc, 'close', 16)]);
    const searchWrap = el(doc, 'div', { class: 'wb-lib-search' }, [
      icon(doc, 'search', 18), searchInput, clearBtn,
    ]);

    // 进度条（目录/缩略图加载骨架；setProgress 控制）
    const progressBar = el(doc, 'div', { class: 'wb-lib-progress', hidden: true, role: 'progressbar', 'aria-label': '零件库加载进度' });
    const progressFill = el(doc, 'div', { class: 'wb-lib-progress-fill' });
    progressBar.append(progressFill);

    // 分类：物理分类（主分类单选）+ 独立快捷入口（收藏 / 最近使用）。
    // 快捷入口与物理分类**在 DOM 上也分区**（中间有分隔标题），不混成一列，
    // 避免「收藏」被读成第 13 个物理分类。选中态统一用 aria-pressed（单选按钮语义），
    // 与 library.css 的 [aria-pressed=true] 规则同源。
    const cats = el(doc, 'nav', { class: 'wb-lib-cats', 'aria-label': '零件分类' });
    const makeCatButton = (c, { shortcut = false } = {}) => {
      const btn = el(doc, 'button', {
        type: 'button',
        class: shortcut ? 'wb-lib-cat is-shortcut' : 'wb-lib-cat',
        dataset: { category: c.id },
        'aria-pressed': c.id === state.category ? 'true' : 'false',
        onclick: () => setCategory(c.id),
      }, [
        el(doc, 'span', { class: 'wb-lib-cat-label', text: c.label }),
        el(doc, 'span', { class: 'wb-lib-cat-count', text: '0' }),
      ]);
      catButtons.set(c.id, btn);
      return btn;
    };
    for (const c of UI_CATEGORIES) cats.append(makeCatButton(c));
    cats.append(el(doc, 'div', { class: 'wb-lib-cats-sep', role: 'presentation', 'aria-hidden': 'true' }));
    cats.append(el(doc, 'div', { class: 'wb-lib-cats-group', text: '快捷' }));
    for (const c of UI_SHORTCUTS) cats.append(makeCatButton(c, { shortcut: true }));

    let offlineBanner = null;
    const isFileProto = typeof window !== 'undefined' && window.location && window.location.protocol === 'file:';
    if (isFileProto) {
      offlineBanner = el(doc, 'div', {
        class: 'wb-lib-offline-banner',
        role: 'note',
      }, [
        el(doc, 'span', { class: 'wb-lib-offline-icon', text: 'ℹ️' }),
        el(doc, 'span', {
          class: 'wb-lib-offline-text',
          text: '当前处于离线模式（file:// 协议），扩展零件采用参数化外形。若需按需加载全库 4,609 件真实官方几何，请在终端运行 npm run serve（或 node tools/serve.mjs）并在本地服务下打开。',
        }),
      ]);
    }

    dialog.append(head, ...(offlineBanner ? [offlineBanner] : []), searchWrap, progressBar);
    shell = { head, offlineBanner, titleEl, closeBtn, searchInput, clearBtn, searchWrap, progressBar, progressFill, cats };
    return shell;
  }
  // ───────────────────────────────── 主体（首批分批）
  function buildBody() {
    if (body) return body;
    const capButtons = new Map();
    // 子分类行：只在当前分类确有子类时出现（不造空档）
    const subcats = el(doc, 'div', {
      class: 'wb-lib-subcats', role: 'group', 'aria-label': '子分类', hidden: true,
    });

    // 筛选行
    const capGroup = el(doc, 'div', {
      class: 'wb-lib-seg', role: 'group', 'aria-label': '装配能力',
    });
    for (const f of CAPABILITY_FILTERS) {
      const btn = el(doc, 'button', {
        type: 'button',
        class: 'wb-lib-segbtn',
        dataset: { capability: f.id },
        'aria-pressed': f.id === state.capability ? 'true' : 'false',
        onclick: () => setCapability(f.id),
      }, [el(doc, 'span', { text: f.label })]);
      capButtons.set(f.id, btn);
      capGroup.append(btn);
    }
    const countEl = el(doc, 'span', { class: 'wb-lib-count', 'aria-live': 'polite' });
    const sortSelect = el(doc, 'select', {
      class: 'wb-lib-select', 'aria-label': '排序',
      onchange: () => { state.sort = sortSelect.value; resetGridScroll(); onQueryChanged(); },
    }, SORTS.map((s) => el(doc, 'option', { value: s.id, text: s.label })));
    sortSelect.value = state.sort;
    const filters = el(doc, 'div', { class: 'wb-lib-filters' }, [
      el(doc, 'span', { class: 'wb-lib-filterlabel', text: '装配能力：' }),
      capGroup,
      countEl,
      el(doc, 'span', { class: 'wb-lib-spacer' }),
      el(doc, 'label', { class: 'wb-lib-sort' }, [
        el(doc, 'span', { class: 'wb-lib-filterlabel', text: '排序' }),
        sortSelect,
      ]),
    ]);

    // 结果标题行（规格 §三）：固定「当前分类 › 子分类 · N件」；搜索时带关键词与筛选标签，
    // 右侧统一清除入口（复用 resetFilters，不再造第二套状态）。
    const resultTitleEl = el(doc, 'h3', { class: 'wb-lib-resulttitle', text: '' });
    const resultTagsEl = el(doc, 'div', { class: 'wb-lib-resulttags' });
    const resultClearBtn = el(doc, 'button', {
      type: 'button', class: 'wb-lib-resultclear', hidden: true,
      onclick: () => resetFilters(),
    }, [icon(doc, 'close', 14), el(doc, 'span', { class: 'wb-lib-resultclear-label', text: '清除筛选' })]);
    const resultBar = el(doc, 'div', { class: 'wb-lib-result' }, [
      resultTitleEl, resultTagsEl, el(doc, 'span', { class: 'wb-lib-spacer' }), resultClearBtn,
    ]);

    // 网格容器 + 首帧骨架（外壳先出现时给一句中文状态，不显示空白列表）
    const gridHost = el(doc, 'div', { class: 'wb-lib-gridhost' });
    const skeleton = el(doc, 'div', { class: 'wb-lib-skeleton', role: 'status', 'aria-live': 'polite' }, [
      el(doc, 'span', { class: 'wb-lib-skeleton-dot', 'aria-hidden': 'true' }),
      el(doc, 'span', { text: '正在加载零件…' }),
    ]);
    gridHost.append(skeleton);
    const right = el(doc, 'div', { class: 'wb-lib-right' }, [filters, subcats, resultBar, gridHost]);
    const main = el(doc, 'div', { class: 'wb-lib-main' }, [shell.cats, right]);
    dialog.append(main);

    body = {
      main, filters, subcats, resultTitleEl, resultTagsEl, resultClearBtn, resultBar,
      gridHost, skeleton, capGroup, capButtons, countEl, sortSelect,
    };
    return body;
  }

  /**
   * 网格对象：**不 paint**，而且可以挂在脱离文档的容器上先建。
   *
   * 这样做是为了同时满足两件事：
   *   ① open() 一返回，`dialog.grid` 就必须存在（测试与主会话都用它取卡片/滚位）；
   *   ② 构造与 open 的同步段不得触发目录过滤（那是 4605 件的活，必须进分批段）。
   * 等 body 建好后再把 `grid.el` 挂进 `body.gridHost`。
   */
  let gridMount = null;
  function ensureGridObject() {
    if (grid) return grid;
    gridMount = el(doc, 'div', { class: 'wb-lib-gridmount' });
    grid = createVirtualGrid({
      mount: gridMount,
      items: () => filtered(),
      thumbnails,
      colors,
      onOpen: (entry, cardEl) => openDetail(entry, cardEl),
      onQuickAdd: (entry) => quickAddEntry(entry),
      onQuickBuild: (entry) => quickBuildEntry(entry),
      emptyState: (d) => buildEmptyState(d, { onClear: () => resetFilters() }),
      // 库卡上的「简化外形」角标：与详情同一个判据、同一份缓存
      geometryStatus: (partId) => {
        if (typeof geometryStatus === 'function') return geometryStatus(partId);
        return { simplified: resolvedSimplified(partId), degraded: '' };
      },
      // 失败集合变化 → 事件驱动地刷新"重试"入口（不用定时器，避免 Node 测试挂死）
      onThumbFailureChange: () => { try { syncRetryBarRef?.(); } catch { /* 未就绪 */ } },
      autoPaint: false,
    });
    return grid;
  }

  /** 分批阶段专用：建 body 并把已建好的网格挂进去（同一时刻只挂一次）。 */
  function attachGrid() {
    const b = buildBody();
    const g = ensureGridObject();
    if (b.skeleton.isConnected) b.skeleton.remove();
    if (g.el.parentNode !== b.gridHost) b.gridHost.append(g.el);
    return g;
  }

  /**
   * 「简化外形」探测：优先用注入的 isSimplified（主会话持有几何缓存），
   * 没有注入就返回 false——不猜、也不假装已核实。
   *
   * 历史缺陷（审计 ISSUE-04）：本函数的形参 `isSimplified` 没有被入参解构接住，
   * 于是 `typeof isSimplified === 'function'` 恒为 false，详情里的「简化外形」
   * 提示永远不显示——584（科技衬套）这种只画了方块的零件被当成正常件交付。
   * 现在解构里显式接收，并由详情传给 `props.simplified`。
   */
  function resolvedSimplified(partId) {
    try { return typeof isSimplified === 'function' ? Boolean(isSimplified(partId)) : false; } catch { return false; }
  }

  /** 退化原因（空串 = 没有更具体的缺口可讲）；同样只在注入时才查。 */
  function resolvedDegraded(partId) {
    try {
      return typeof geometryStatus === 'function' ? String(geometryStatus(partId)?.degraded || '') : '';
    } catch { return ''; }
  }

  // ───────────────────────────────── 状态
  function filtered() {
    const res = catalogIndex.filter({
      q: state.query,
      category: state.category,
      subcategory: state.subcategory,
      capability: state.capability,
      sort: state.sort,
      recent: () => recentIds(),
    });
    return res.items || [];
  }

  /** 「最近使用」数据源：主会话可通过 options.recent 注入；缺省为空（不编造记录）。 */
  function recentIds() {
    try {
      const list = typeof recent === 'function' ? recent() : [];
      return Array.isArray(list) ? list.map(String) : [];
    } catch {
      return [];
    }
  }

  function paintCounts() {
    if (!shell) return;
    const rows = catalogIndex.categories ? catalogIndex.categories({ recent: () => recentIds() }) : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const [id, btn] of catButtons) {
      const row = byId.get(id);
      const n = row ? row.count : 0;
      const countNode = btn.querySelector?.('.wb-lib-cat-count');
      if (countNode) countNode.textContent = String(n);
      btn.dataset.count = String(n);
      btn.setAttribute('aria-label', `${labelOfCategory(id)}，${n} 件`);
    }
    paintSubcats(byId.get(state.category) || null);
  }

  function labelOfCategory(id) {
    return categoryLabelOf(id) || '全部';
  }

  /**
   * 子分类行（规格 §四：只列**确有数据**的子类，不造空档）。
   * 没有子类时整行隐藏，主分类按钮的「› 子分类」也不会出现在结果标题里。
   */
  function paintSubcats(catRow) {
    if (!body) return;
    const subcats = body.subcats;
    clear(subcats);
    const vocab = catRow && Array.isArray(catRow.subcategories) ? catRow.subcategories : [];
    if (!vocab.length) {
      setHidden(subcats, true);
      state.subcategory = null;
      return;
    }
    // 当前子类已不在该分类里（例如换了主分类）→ 回到「全部」
    if (state.subcategory && !vocab.some((s) => s.id === state.subcategory)) state.subcategory = null;

    const allCount = catRow ? catRow.count : 0;
    subcats.append(el(doc, 'button', {
      type: 'button',
      class: 'wb-lib-subcat',
      dataset: { subcategory: 'all' },
      'aria-pressed': state.subcategory ? 'false' : 'true',
      onclick: () => setSubcategory(null),
    }, [
      el(doc, 'span', { class: 'wb-lib-subcat-label', text: '全部' }),
      el(doc, 'span', { class: 'wb-lib-subcat-count', text: String(allCount) }),
    ]));
    for (const s of vocab) {
      subcats.append(el(doc, 'button', {
        type: 'button',
        class: 'wb-lib-subcat',
        dataset: { subcategory: s.id },
        'aria-pressed': state.subcategory === s.id ? 'true' : 'false',
        onclick: () => setSubcategory(s.id),
      }, [
        el(doc, 'span', { class: 'wb-lib-subcat-label', text: s.label }),
        el(doc, 'span', { class: 'wb-lib-subcat-count', text: String(s.count) }),
      ]));
    }
    setHidden(subcats, false);
  }
  /** 结果区标题（唯一渲染入口）。文案由 buildResultTitle 纯函数决定，便于测试。 */
  function paintResult(count) {
    if (!body) return null;
    const info = buildResultTitle({
      categoryId: state.category,
      subcategoryId: state.subcategory,
      query: state.query,
      capability: state.capability,
      count,
    });
    body.resultTitleEl.textContent = info.title;
    body.resultTitleEl.dataset.category = state.category;
    body.resultTitleEl.dataset.subcategory = state.subcategory || '';
    body.countEl.textContent = `共 ${info.count} 件`;
    clear(body.resultTagsEl);
    for (const t of info.tags) body.resultTagsEl.append(el(doc, 'span', { class: 'wb-lib-resulttag', text: t }));
    setHidden(body.resultTagsEl, info.tags.length === 0);
    setHidden(body.resultClearBtn, !info.hasClear);
    if (info.hasClear) {
      body.resultClearBtn.setAttribute('aria-label', info.clearLabel);
      body.resultClearBtn.setAttribute('title', info.clearLabel);
      const lab = body.resultClearBtn.querySelector?.('.wb-lib-resultclear-label');
      if (lab) lab.textContent = info.clearLabel;
    }
    return info;
  }

  function paintGrid() {
    /**
     * 换分类 / 改搜索 / 改筛选走的都是这里。列表内容要整体换掉，
     * 所以**在途的缩略图必须作废**，否则旧筛选的图会晚到并写进新卡片
     * （卡片节点会被回收复用，`applyThumb` 拿到的 img 已经不是原来那一张）。
     *
     * `cancelPending()` 只作废「已排队与在途」的任务并让它们 resolve(null)，
     * 不清 `mem`：已经画好的图仍然有效，换回同一分类时可直接命中缓存。
     * 缩略图服务未就绪时它也不存在，用可选链兜底。
     */
    try { thumbnails?.cancelPending?.(); } catch { /* 未就绪或已释放 */ }
    const g = attachGrid();
    // 「目录过滤」是打开零件库时唯一可能偏重的一条同步工作（轻量行构建 + 排序），
    // 单独打点，便于证明它已降到「远低于 50ms」的量级。
    const list = span('rows-filter', () => filtered());
    paintResult(list.length);
    span('cards-paint', () => g.paint(true));
    // 内容已入 DOM：撤掉首帧骨架
    if (body && body.skeleton.isConnected) body.skeleton.remove();
  }

  function syncClear() {
    if (!shell) return;
    const has = Boolean(String(state.query || '').trim());
    setHidden(shell.clearBtn, !has);
    shell.searchInput.classList.toggle('has-value', has);
  }

  /**
   * 让选中项在手机横向分类条里可见（规格 §三）。
   * 只在 mobile 档位调用：桌面是竖排滚动，scrollIntoView 会连带滚动整个弹窗。
   */
  function revealCategoryButton(btn) {
    if (!btn) return;
    syncLayoutIfNeeded();
    if (root.dataset.layout !== 'mobile') return;
    const scrollFn = btn.scrollIntoView;
    if (typeof scrollFn === 'function') {
      scrollFn.call(btn, { block: 'nearest', inline: 'nearest' });
    }
  }

  /**
   * 一次筛选条件变化（搜索词/分类/子分类/能力/排序）的**唯一收口**。
   *
   * 它做三件事：① 作废在途批次（不写进新结果）；② 需要时先分片补齐连接器统计；
   * ③ 重画结果。第 ② 步是「能力筛选」专用：全量统计要 240ms，绝不能在点击里同步跑完。
   */
  /**
   * 换筛选/换排序/改搜索词后把网格滚回顶部。
   *
   * 为什么必须显式做：结果集变短时滚动位置还停在很下面 → `computeWindow` 的
   * startRow 会落到末行之后，`paint()` 一张卡都不建却仍留着 `startRow*rowPitch`
   * 的顶部占位，用户看到的是「空白列表 + 虚高滚动条」，再靠浏览器夹回滚动位置
   * 抖若干帧才收敛。分类/子分类/能力筛选一直有这一句，搜索与排序之前漏了。
   */
  function resetGridScroll() {
    if (grid && grid.scrollTop) grid.scrollTop = 0;
  }

  function onQueryChanged() {
    cancelFill();
    if (!open || closing) return;
    // 若外壳阶段刚打开就被搜索/筛选打断，cancelFill 已作废初始构建定时器：
    // 这里直接挂上主体并继续画列表，并在下一帧补齐分类计数，避免永远停在空骨架。
    if (!body || !grid) attachGrid();
    if (needsCapabilityPrep()) startCapabilityPrep();
    else paintGrid();
    if (!countsPainted) {
      const token = openToken;
      scheduler.afterPaint(() => {
        if (!open || closing || token !== openToken || countsPainted) return;
        countsPainted = true;
        paintCounts();
      });
    }
  }

  /** 能力筛选是否需要先把连接器统计算齐（只有能力筛选需要全量）。 */
  function needsCapabilityPrep() {
    if (state.capability === 'all') return false;
    if (typeof catalogIndex?.prepareSlice !== 'function' || typeof catalogIndex?.statsProgress !== 'function') return false;
    try { return catalogIndex.statsProgress().remaining > 0; } catch { return false; }
  }

  /**
   * 分片补齐「装配能力」所需的全量连接器统计。
   *
   * 为什么必须分片：能力筛选要读每一行的能力，等于把 4605 件的连接器统计算一遍
   *（浏览器内实测 240ms）。一次性同步算 = 一次 240ms 长任务（正是用户禁止的「搬到别处」）。
   * 这里每帧只算 CHUNK_BUDGET_MS 毫秒，结果区实时显示进度，算完再画列表。
   */
  function startCapabilityPrep() {
    const token = fillToken;
    const label = CAPABILITY_LABEL[state.capability] || state.capability;
    const step = () => {
      if (!open || token !== fillToken) return;
      let slice = { done: true, remaining: 0, total: 0 };
      try { slice = catalogIndex.prepareSlice({ budgetMs: CHUNK_BUDGET_MS }); } catch { /* 索引不支持就跳过 */ }
      if (!slice.done) {
        const total = slice.total || 1;
        const pctDone = Math.round(((total - slice.remaining) / total) * 100);
        if (body) {
          body.resultTitleEl.textContent = `正在计算装配能力… ${pctDone}%（${label}）`;
          body.countEl.textContent = `已算 ${total - slice.remaining} / ${total}`;
        }
        scheduler.afterPaint(step);
        return;
      }
      if (body) body.resultTitleEl.textContent = '';
      paintGrid();
    };
    scheduler.afterPaint(step);
  }

  function setCategory(id) {
    state.category = id;
    // 换主分类必然丢弃子分类：子分类只对原分类有效
    state.subcategory = null;
    for (const [cid, btn] of catButtons) btn.setAttribute('aria-pressed', cid === id ? 'true' : 'false');
    const rows = catalogIndex.categories ? catalogIndex.categories({ recent: () => recentIds() }) : [];
    paintSubcats(rows.find((r) => r.id === id) || null);
    revealCategoryButton(catButtons.get(id));
    resetGridScroll();
    onQueryChanged();
  }

  function setSubcategory(id) {
    state.subcategory = id || null;
    if (body) {
      for (const btn of body.subcats.children || []) {
        const sid = btn.dataset ? btn.dataset.subcategory : null;
        if (!sid) continue;
        btn.setAttribute('aria-pressed', (sid === 'all' && !state.subcategory) || sid === state.subcategory ? 'true' : 'false');
      }
    }
    resetGridScroll();
    onQueryChanged();
  }

  function setCapability(id) {
    state.capability = id;
    if (body) for (const [cid, btn] of body.capButtons) btn.setAttribute('aria-pressed', cid === id ? 'true' : 'false');
    resetGridScroll();
    onQueryChanged();
  }

  function resetFilters() {
    state.query = '';
    state.capability = 'all';
    state.category = 'all';
    state.subcategory = null;
    if (shell) { shell.searchInput.value = ''; syncClear(); }
    if (body) for (const [cid, btn] of body.capButtons) btn.setAttribute('aria-pressed', cid === 'all' ? 'true' : 'false');
    for (const [cid, btn] of catButtons) btn.setAttribute('aria-pressed', cid === 'all' ? 'true' : 'false');
    const rows = catalogIndex.categories ? catalogIndex.categories({ recent: () => recentIds() }) : [];
    paintSubcats(rows.find((r) => r.id === 'all') || null);
    revealCategoryButton(catButtons.get('all'));
    resetGridScroll();
    onQueryChanged();
  }

  function syncLayoutIfNeeded() {
    // 只在还没定档时补一次；resize 已由监听器负责，避免每次可见性检查都读布局
    if (!root.dataset.layout) syncLayout();
  }

  function syncLayout() {
    const layout = layoutFor(viewportWidth(root));
    root.dataset.layout = layout;
    return layout;
  }

  // ───────────────────────────────── 打开 / 关闭
  /**
   * 打开：**先画外壳，下一帧再填内容**（审计 ISSUE-R2-02 的核心修复）。
   *
   * 同步段只做：显示容器 → 建外壳（标题/关闭/搜索/分类条）→ 布局 → 焦点圈闭。
   * 之后的三批内容（右侧骨架 → 首批卡片 → 分类计数）都走 scheduler.afterPaint，
   * 每批之间浏览器确实绘制过一次，用户看到的是「点开即见外壳、卡片随即填满」，
   * 而不是「白等 200~300ms 后一次性出现」。
   */
  function openDialog() {
    if (open) return true;
    return span('open-sync', () => openDialogInner());
  }

  function openDialogInner() {
    // 打开时对齐一次（失败集合可能在库关闭期间变化过）；之后由 grid 的回调驱动。
    try { syncRetryBarRef?.(); } catch { /* 未就绪 */ }
    open = true;
    closing = false;
    openerEl = doc.activeElement || null;
    savedScroll = grid ? grid.scrollTop : 0;
    // 显示必须与 close() 的 setHidden(root, true) 对称。
    // 旧实现只 `root.removeAttribute('hidden')`，而 setHidden 隐藏时还写了内联
    // `style.display='none'`；第二次打开时属性摘掉了、内联样式留着，`.wb-lib-root`
    // 实测矩形 0×0、所有卡片不可见——用户看到的是「零件库关一次就再也打不开」。
    setHidden(root, false);
    // 外壳已在构造期建好；这里只保证网格**对象**存在（不 paint、不查目录）
    ensureGridObject();
    syncLayout();
    syncClear();
    /**
     * 焦点**延后到内容填好之后**。
     *
     * `dialog.focus()` 在这一刻会触发一次完整焦点计算：弹窗刚 `display` 出来，
     * 浏览器要遍历可聚焦元素、算可见性、必要时滚动祖先。实测占打开窗口的 **28ms**
     *（`tools/qa-libopen-coldwarm.mjs` 的 400ms profile，`focus @ :0` 28ms）。
     * 而此刻弹窗里还是空骨架，焦点落上去没有意义。
     * `preventScroll: true` 防止它顺手把列表滚到顶部（那是 ISSUE-08 的老问题）。
     */
    offTrap = trapFocus(doc, dialog);
    events?.emit?.(WORKBENCH_EVENTS.libraryOpen, { open: true });

    const token = ++openToken;
    fillToken += 1;
    scheduler.cancelAll();
    scheduleFill(token);
    return true;
  }

  /**
   * 分批填充：三步，每步之间经过一次真实绘制（scheduler.afterPaint）。
   * 顺序有讲究：**先出卡片，再算分类计数**——`paintCounts()` 要遍历 4605 行，
   * 而用户此刻要看的是卡片；旧顺序把计数放在卡片前面等于让用户先等一次全量扫描。
   */
  function scheduleFill(token) {
    const alive = () => open && !closing && token === openToken;
    scheduler.afterPaint(() => {
      if (!alive()) return;
      span('chunk-body', () => attachGrid());
      scheduler.afterPaint(() => {
        if (!alive()) return;
        // 首批卡片：内部按 6ms 预算继续分片（virtual-grid 自己用 rAF 续建）
        span('chunk-first-cards', () => paintGrid());
        if (savedScroll > 0 && !detailOpen) grid.scrollTop = savedScroll;
        // 内容已填好，现在把焦点放进来（比在外壳阶段做省 28ms，且落点有意义）
        dialog.focus?.({ preventScroll: true });
        scheduler.afterPaint(() => {
          if (!alive()) return;
          countsPainted = true;
          span('chunk-counts', () => paintCounts());
        });
      });
    });
  }

  /** 作废所有在途批次（关窗、改筛选、dispose 都走它）。 */
  function cancelFill() {
    fillToken += 1;
    scheduler.cancelAll();
  }
  function close() {
    if (!open || closing) return false;
    closing = true;
    // 作废所有延后填充：关掉之后再开，旧那批内容不得写进新列表；
    // 同时清掉已排队的 rAF/宏任务（不留孤儿定时器）。
    openToken += 1;
    cancelFill();
    if (detailOpen) {
      // 关闭弹窗时详情直接收起（不做回卡片动画：整个弹窗都在消失）
      detailToken += 1;
      detailOpen = false;
      detail?.close();
      dialog.classList.remove('is-detail');
      clearPlaceholder();
    }
    open = false;
    if (offTrap) { offTrap(); offTrap = null; }
    setHidden(root, true);
    // 关闭后把「已选 N」映射回待选条：由 index 订阅 onClose 处理
    onClose?.({ picked: picked ? picked.count : 0 });
    picked?.set(0);
    closing = false;
    events?.emit?.(WORKBENCH_EVENTS.libraryOpen, { open: false });
    const back = openerEl && typeof openerEl.focus === 'function' ? openerEl : null;
    openerEl = null;
    if (back) nextFrame(() => back.focus());
    return true;
  }

  function isOpen() { return open; }
  function toggle() { return open ? close() : openDialog(); }

  function focus() {
    if (!open) openDialog();
    if (detailOpen) detail?.focus();
    // preventScroll：从外部（待选条按钮 / 快捷键）把焦点推进弹窗时，
    // 浏览器默认会把可滚动祖先滚到能看见搜索框——用户刚看到的位置就被顶走。
    else if (shell) shell.searchInput.focus?.({ preventScroll: true });
  }

  /**
   * 外部（目录/缩略图就绪、换模型、撤销重做）触发的刷新。
   * 弹窗没打开时不建任何东西：把活留给真正打开的那一刻，避免「看不见也要构建」。
   */
  function refresh() {
    if (!open) {
      // 没打开：只记下进度，等 open 时按最新状态画
      return;
    }
    cancelFill();
    paintCounts();
    paintGrid();
    if (progress !== null) setProgress(progress);
  }

  /** 缩略图缓存被上游作废时，只重取可见卡的图（不重排列表、不动滚动位置）。 */
  function refreshThumbs() {
    if (!open) return;
    grid?.refreshThumbs?.();
  }

  function setProgress(p) {
    progress = p === null || p === undefined ? null : Math.max(0, Math.min(1, Number(p) || 0));
    if (!shell) return;
    const bar = shell.progressBar;
    if (progress === null) {
      setHidden(bar, true);
      bar.removeAttribute('aria-valuenow');
      return;
    }
    setHidden(bar, false);
    shell.progressFill.style.width = `${Math.round(progress * 100)}%`;
    bar.setAttribute('aria-valuenow', String(Math.round(progress * 100)));
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
  }

  // ───────────────────────────────── 详情切换
  //
  // 占位卡用一个**元素引用**跟踪，不用 partId。
  // 旧实现靠 sourcePartId 找卡片，可 openDetail 先写 sourcePartId 再调 markPlaceholder，
  // 而 markPlaceholder 第一句就是 clearPlaceholder()——它把刚设好的 sourcePartId 清成 null
  // 并移除新卡的类，然后才把类加上。于是关闭时 clearPlaceholder() 因 sourcePartId 为 null
  // 直接 return，那张卡永远停在 visibility:hidden。
  // 实测：390 宽连续开关 4 次后视口内所有卡都不可见，点哪儿都没反应（占位卡只增不减）。
  let placeholderCard = null;

  /** 详情视图与「已选 N」托盘：第一次真正打开详情时才建（列表阶段用不到）。 */
  function ensureDetail() {
    if (detail) return detail;
    detail = createLibraryDetail({
      mount: dialog,
      catalogIndex, colors, detailMount,
      onAdd: (payload) => handleAdd(payload),
      onBuildNow: (payload) => quickBuildPayload(payload),
      onColorChange: (code) => { lastPickedColor = code; },
      onBack: () => closeDetail(),
      onClose: () => close(),
    });
    picked = createPickedTray({ mount: dialog, onOpenTray: () => { close(); } });
    return detail;
  }

  function markPlaceholder(_partId, _rect) {
    clearPlaceholder();
    const card = _partId && grid ? grid.cardEl(_partId) : null;
    if (!card) return;
    card.classList.add('is-placeholding');
    placeholderCard = card;
  }
  function clearPlaceholder() {
    if (!placeholderCard) return;
    placeholderCard.classList.remove('is-placeholding');
    placeholderCard = null;
  }

  async function openDetail(entry, cardEl) {
    if (!entry || detailOpen) return;
    const dToken = ++detailToken;
    const motion = currentMotion();
    sourceRect = cardEl ? rectOf(cardEl) : { x: 0, y: 0, w: 0, h: 0 };
    savedScroll = grid ? grid.scrollTop : 0;
    lastFocusInDialog = doc.activeElement || null;
    markPlaceholder(entry.partId, sourceRect);

    const d = ensureDetail();
    detailOpen = true;
    dialog.classList.add('is-detail');
    d.el.dataset.phase = 'ghost';
    const ok = d.open(entry.partId, {
      motion,
      simplified: resolvedSimplified(entry.partId),
      degraded: resolvedDegraded(entry.partId),
    });
    if (!ok) {
      // 打开失败必须把占位一起撤掉：`markPlaceholder` 给原卡加了
      // `is-placeholding`（visibility:hidden），不撤就是一个永久空洞，
      // 直到下一次成功打开别的卡才被 clearPlaceholder() 顺带带走。
      detailOpen = false;
      dialog.classList.remove('is-detail');
      clearPlaceholder();
      sourceRect = null;
      return;
    }
    await nextFrameP();
    if (!detailOpen || dToken !== detailToken || !open) return;
    const to = d.previewRect();
    const image = grid ? (grid.thumbUrl(entry.partId) || '') : '';

    await flyOpen({ host: dialog, from: sourceRect, to, image, motion });
    if (!detailOpen || dToken !== detailToken || !open) return;
    d.el.dataset.phase = 'arrive';
    // 文字在最后 120ms 淡入（CSS 用 --wb-detail-* 变量）；这里只负责切换类
    d.el.classList.add('is-textin');
    events?.emit?.(WORKBENCH_EVENTS.detailTransition, {
      open: true, partId: entry.partId, ms: motion.openMs, easing: motion.easing,
    });
    d.focus();
  }

  async function closeDetail() {
    if (!detailOpen || !detail) return;
    // 与 openDetail 对称：拿一个本次关闭的 token。飞行 260ms 期间可能有人
    //（键盘 Tab 穿过焦点圈闭直接激活网格卡）发起新的 openDetail —— 此时
    // detailOpen 已被置 false，新流程会正常启动；下面 await 之后的收尾动作
    // 若不复检，就会把**新的**详情实例 close() 掉，留下「detailOpen=true
    // 但界面没有详情」的僵死态。
    const myToken = ++detailToken;
    const motion = currentMotion();
    const partId = detail.partId;
    detailOpen = false;
    // 原卡还在视口内 → 260ms 飞回原卡；不可见则淡出，绝不飞到错误卡
    const card = partId && grid ? grid.cardEl(partId) : null;
    const from = detail.previewRect();
    const to = card ? rectOf(card) : null;
    const visible = Boolean(card) && isVisibleInGrid(to);
    detail.el.classList.remove('is-textin');
    if (card && visible) {
      await flyBack({ host: dialog, from, to, image: grid.thumbUrl(partId) || '', motion });
    } else {
      await fadeOutEl(detail.el, motion);
    }
    if (myToken !== detailToken) return;   // 期间已开始新的详情/关闭：本次收尾作废
    if (!open) return;                     // 弹窗已整体关闭：不要再往隐藏的网格里重排
    detail.close();
    dialog.classList.remove('is-detail');
    clearPlaceholder();
    if (savedScroll !== (grid ? grid.scrollTop : 0)) grid.scrollTop = savedScroll;
    // 返回库时**不改**分类/搜索/子分类（规格 §三「分类、搜索、滚位和原卡片选择均保留」）：
    // 这里只用当前 state 重画一次结果标题与可见卡，把「筛选被重置」这类回归当场暴露出来。
    paintResult(filtered().length);
    grid?.paint?.(true);
    if (partId && card && visible) {
      // 回到原卡：把焦点放回卡片，让读屏与键盘接着用
      card.focus?.({ preventScroll: true });
    } else {
      // 原卡不在视口内（用户滚动过/窗口变过）时把焦点放回搜索框。
      // 必须带 preventScroll：默认的 focus 会把最近的可滚动祖先滚到能看见输入框，
      // 用户看到的就是「从详情返回后列表跳回顶部」。滚位本身由上面那句
      // `grid.scrollTop = savedScroll` 恢复，但 focus 会紧接着再把它推翻。
      shell?.searchInput.focus?.({ preventScroll: true });
    }
    if (lastFocusInDialog && typeof lastFocusInDialog.focus === 'function' && root.contains?.(lastFocusInDialog)) {
      // 保留用户离开时的焦点目标（通常是卡片），上面已处理
    }
    events?.emit?.(WORKBENCH_EVENTS.detailTransition, { open: false, partId, ms: motion.closeMs, easing: motion.easing });
  }

  function isVisibleInGrid(rect) {
    if (!rect || !(rect.w > 0)) return false;
    if (!grid) return false;
    const hostRect = rectOf(grid.el);
    if (!hostRect.w || !hostRect.h) return false;
    const y = rect.y;
    return y + rect.h > hostRect.y + 2 && y < hostRect.y + hostRect.h - 2;
  }

  function quickAddEntry(entry) {
    if (!entry) return;
    let result = null;
    try {
      result = tray.add({ partId: entry.partId, color: lastPickedColor, qty: 1 });
    } catch (err) {
      onAdd?.({ partId: entry.partId, color: lastPickedColor, qty: 1, error: err });
      return;
    }
    onAdd?.({ partId: entry.partId, color: lastPickedColor, qty: 1, item: result?.item, merged: result?.merged });
    const kinds = typeof tray.counts === 'function' ? tray.counts().kinds : 0;
    picked?.set(kinds);
    picked?.flash();
    events?.emit?.(WORKBENCH_EVENTS.toast, { message: `已加入待选区：${entry.nameZh || entry.name || entry.partId}` });
  }

  function quickBuildPayload({ partId, color, qty = 1 }) {
    if (!partId) return;
    lastPickedColor = color ?? lastPickedColor;
    let result = null;
    try {
      result = tray.add({ partId, color: lastPickedColor, qty });
    } catch {
      return;
    }
    onAdd?.({ partId, color: lastPickedColor, qty, item: result?.item, merged: result?.merged });
    const key = result?.item?.key || null;
    close();
    if (key) onQuickBuild?.({ key, partId, color: lastPickedColor });
  }

  function quickBuildEntry(entry) {
    if (!entry) return;
    quickBuildPayload({ partId: entry.partId, color: lastPickedColor, qty: 1 });
  }

  // ───────────────────────────────── 添加到待选区
  async function handleAdd({ partId, color, qty }) {
    let result = null;
    try {
      result = tray.add({ partId, color, qty });
    } catch (err) {
      onAdd?.({ partId, color, qty, error: err });
      return null;
    }
    onAdd?.({ partId, color, qty, item: result?.item, merged: result?.merged });
    const kinds = typeof tray.counts === 'function' ? (tray.counts().kinds ?? (picked ? picked.count : 0) + 1) : (picked ? picked.count : 0) + 1;
    picked?.set(kinds);
    picked?.flash();

    const target = picked ? picked.rect() : null;
    const from = detail ? detail.thumbRect() : { x: 0, y: 0, w: 0, h: 0 };
    const image = grid ? (grid.thumbUrl(partId) || '') : '';
    await flyToTray({
      doc, from, to: target, image,
      motion: currentMotion(),
      size: 56,
    });
    // 飞行结束/降级后都要有明确反馈：托盘数字已经更新并脉冲过
    return result;
  }

  // ───────────────────────────────── 事件
  const offs = [];
  if (events?.on) {
    offs.push(events.on(WORKBENCH_EVENTS.trayChanged, () => {
      if (!open) return;
      const kinds = typeof tray.counts === 'function' ? tray.counts().kinds : 0;
      if (picked && kinds < picked.count) picked.set(kinds);
    }));
  }

  function onKey(e) {
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault?.();
      if (detailOpen) closeDetail();
      else close();
    }
  }
  if (typeof doc.addEventListener === 'function') doc.addEventListener('keydown', onKey);

  // 窗口尺寸变化：只重排布局档位与动画目标，不重建数据
  const win = doc.defaultView;
  if (win && typeof win.addEventListener === 'function') win.addEventListener('resize', syncLayout);

  // ───────────────────────────────── 构造期收尾
  /**
   * 外壳在**构造期**就建好。
   *
   * 为什么不是「等第一次 open 再建」：外壳是可交互性的载体（搜索框可点、关闭可用、
   * 分类条可见），而且它只有几十个节点（实测 ~3ms 量级）。留在构造期，换来的是
   * 「open() 一返回用户就能操作」——不必等第一批内容跑完。
   * 真正贵的三样（4605 件目录过滤、卡片网格、详情视图）一律推迟到 open 的分批段。
   */
  span('shell-build', () => buildShell());
  mark('constructed');

  const api = {
    el: root,
    dialog,
    state,
    open: openDialog,
    close,
    toggle,
    isOpen,
    focus,
    refresh,
    refreshThumbs,
    setProgress,
    /** 详情当前状态（测试与主会话用）。 */
    get detailOpen() { return detailOpen; },
    /** 详情视图：**首次打开详情时才建**，之前为 null（不在构造期付它的钱）。 */
    get detail() { return detail; },
    /** 虚拟网格：首次分批填充时建，之前为 null。 */
    get grid() { return grid; },
    /** 「已选 N」托盘：与详情一起建。 */
    get picked() { return picked; },
    openTraySettings: (key) => { closeDetail(); return key; },
    resetFilters,
    /** 供测试与主会话直接切分类/子分类（与点按钮同一条路径，不另造状态）。 */
    setCategory,
    setSubcategory,
    /** 结果标题的当前纯函数输出（测试不启动浏览器也能断言文案）。 */
    resultInfo: () => buildResultTitle({
      categoryId: state.category,
      subcategoryId: state.subcategory,
      query: state.query,
      capability: state.capability,
      count: filtered().length,
    }),
    get catButtons() { return catButtons; },
    get subcats() { return body ? body.subcats : null; },
    /** 分批调度器的只读状态（自测「关窗后没有孤儿定时器」用）。 */
    get scheduler() { return scheduler; },
    /** 生命周期阶段：'idle' | 'shell' | 'body' | 'grid' | 'detail'（诊断用，不参与业务）。 */
    get stage() {
      if (detail) return 'detail';
      if (grid) return 'grid';
      if (body) return 'body';
      if (shell) return 'shell';
      return 'idle';
    },
    dispose() {
      if (offTrap) offTrap();
      for (const off of offs) off();
      if (typeof doc.removeEventListener === 'function') doc.removeEventListener('keydown', onKey);
      if (win && typeof win.removeEventListener === 'function') win.removeEventListener('resize', syncLayout);
      cancelFill();
      scheduler.dispose();
      grid?.dispose();
      detail?.dispose();
      picked?.dispose();
      root.remove();
    },
  };
  return api;
}

function nextFrameP() {
  return new Promise((resolve) => nextFrame(() => resolve()));
}

async function fadeOutEl(node, motion) {
  if (!node) return;
  setVar(node, 'transition', `opacity ${Math.max(1, motion.closeMs)}ms linear`);
  setVar(node, 'opacity', '0');
  await timeout(Math.max(1, motion.closeMs));
  setVar(node, 'transition', '');
  setVar(node, 'opacity', '1');
}

export { ANIM, CARD_VIEW, SEARCH_PLACEHOLDER };
