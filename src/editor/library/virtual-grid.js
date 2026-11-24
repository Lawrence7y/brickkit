// 全库虚拟网格（PRD §4.1 / §8，2026-10-29 修订）：
//   · 4605 件只渲染视口内的行：上下占位撑开总高，窗口内用 CSS Grid 正常排版；
//   · 纯计算与 DOM 渲染分离——computeWindow / columnsFor 可以在 node --test 直接断言；
//   · 卡片缩略图只在卡片真的进入视口时请求（IntersectionObserver，降级为渲染即请求）；
//   · 每张卡只有 <img>，不新建 WebGL canvas；几何缺失时用 thumbnails.placeholder 的轮廓占位。
//
// ─────────────── 布局契约（本轮修复的真实缺陷） ───────────────
// 旧实现把两套布局机制混用了：CSS 给 .wb-lib-canvas 写 position:absolute、
// 给 .wb-lib-card 写 position:absolute，而 JS 只写 gridTemplateColumns 并按顺序插入节点。
// 绝对定位的卡片脱离网格，全部落在同一个 (0,0)，于是 1440/1280/390 下前 3 张卡
// 完全重合（实测 1920 有 861 对相交、卡高只有 128 而非规格 208）。
//
// 现在**只用一种机制**：canvas 是普通文档流容器 + display:grid，卡片 position:relative，
// 行列间距由 gap 控制，总高度由上下 padding 占位维持。每张卡的坐标由网格自动决定，
// JS 不写任何 left/top，也就不会出现「写了一半」的不一致。

import { WIREFRAME_GRAY, CAPABILITY_LABEL } from '../contracts.js';
import { partDisplayName, shapeStatus, shapeBadge } from '../identity.js';
import {
  el, clear, icon, rectOf, formatSize, colorInfo, on, setVar, nextFrame,
} from './dom.js';

/** 卡片尺寸（2026-10-29 修订规格：默认卡 ≥160×208，间距 16，预览区 128）。 */
export const CARD = Object.freeze({ minWidth: 160, minHeight: 208, gap: 16 });

/** 预览区高度（修订规格：128px；名称两行 + 编号/尺寸一行）。 */
export const CARD_PREVIEW_H = 128;

export const GRID_DEFAULTS = Object.freeze({
  minCardWidth: CARD.minWidth,
  gap: CARD.gap,
  rowHeight: CARD.minHeight,
  overscan: 2,
});

/**
 * 网格列数（纯函数）。容器宽不够一张卡时也至少 1 列，避免出现 0 列的死循环。
 * @param {number} width 可用宽度（px，不含内边距）
 * @param {{minCardWidth?:number, gap?:number}} [opts]
 */
export function columnsFor(width, opts = {}) {
  const minW = Number(opts.minCardWidth) > 0 ? Number(opts.minCardWidth) : CARD.minWidth;
  const gap = Number(opts.gap) >= 0 ? Number(opts.gap) : CARD.gap;
  const w = Number(width);
  if (!Number.isFinite(w) || w <= 0) return 1;
  return Math.max(1, Math.floor((w + gap) / (minW + gap)));
}

/** 行距（纯函数）：每行高 rowHeight，行间 gap。 */
export function rowPitch(rowHeight, gap) {
  return Math.max(0, Number(rowHeight) || 0) + Math.max(0, Number(gap) || 0);
}

/** 内容总高（纯函数）：rows 行 + (rows-1) 个间距。 */
export function contentHeight(rows, rowHeight, gap) {
  const n = Math.max(0, Math.trunc(Number(rows) || 0));
  if (!n) return 0;
  return n * (Number(rowHeight) || 0) + (n - 1) * (Number(gap) || 0);
}

/**
 * 单次渲染上限（防御性）。
 *
 * 这不是「为了看起来快而少画」—— 正常视口远达不到它：760px 高的弹窗一次只显示
 * 3 行左右、4K 竖屏也就十几行。它挡的是**视口高度被布局错误放大**的情况：
 * 手机（390×844）下 `.wb-lib-main` 改成 column 后旧 CSS 没钳住 `.wb-lib-scroll`，
 * 容器 clientHeight 实测膨胀到 515888px，虚拟网格因此认为 4605 行全在视口里，
 * 一次性插入 4605 张卡。
 *
 * 两条上限同时生效：
 *   · MAX_RENDER_ROWS  —— 行数上限（窄屏列少时先命中它）；
 *   · MAX_RENDER_CARDS —— 卡片数上限（宽屏列多时先命中它）。
 * 少了第二条，3 列 × 60 行 = 180 张卡就会重新超预算。
 * 上限让「布局错误」退化为「可滚动的部分少画几屏」，而不是整页卡死。
 *
 * **上限不得低于「填满视口所需行数」**（2026-11-22 修）：4K / 超宽屏下
 * 列数可达 20（卡片 160 + gap 16 → 每列 176px），`floor(120/20)=6` 行 = 1344px，
 * 而整页版零件库的滚动区高约 1900px —— 截断后视口下沿约 1/3 永远是空白。
 * 因此正常视口下以「填满视口」为准，只有视口高度本身异常（布局把容器撑成
 * 几十万像素）时才退回纯上限。
 */
export const MAX_RENDER_ROWS = 60;
export const MAX_RENDER_CARDS = 120;

/**
 * 视口窗口（纯函数）。endRow 为**闭区间**；空列表时 endRow = -1。
 *
 * @param {object} a
 * @param {number} a.total          条目总数
 * @param {number} a.columns        每行列数（>=1）
 * @param {number} a.rowHeight      行高
 * @param {number} a.gap            行间距（同时用于列间距）
 * @param {number} a.scrollTop      滚动偏移
 * @param {number} a.viewportHeight 视口高度
 * @param {number} a.overscan       上下各多渲染几行
 * @param {number} [a.maxRows]      行数上限（默认 MAX_RENDER_ROWS）
 * @param {number} [a.maxCards]     卡片数上限（默认 MAX_RENDER_CARDS）
 * @returns {{startRow:number, endRow:number, topPad:number, bottomPad:number, rows:number, totalHeight:number}}
 */
export function computeWindow({
  total = 0, columns = 1, rowHeight = CARD.minHeight, gap = CARD.gap,
  scrollTop = 0, viewportHeight = 0, overscan = 2,
  maxRows = MAX_RENDER_ROWS, maxCards = MAX_RENDER_CARDS,
} = {}) {
  const cols = Math.max(1, Math.trunc(Number(columns) || 1));
  const n = Math.max(0, Math.trunc(Number(total) || 0));
  const rows = Math.ceil(n / cols);
  const pitch = rowPitch(rowHeight, gap);
  const totalHeight = contentHeight(rows, rowHeight, gap);
  const over = Math.max(0, Math.trunc(Number(overscan) || 0));
  const rowCap = Math.max(1, Math.trunc(Number(maxRows) || MAX_RENDER_ROWS));
  const cardCap = Math.max(1, Math.trunc(Number(maxCards) || MAX_RENDER_CARDS));
  if (!rows || !pitch) {
    return { startRow: 0, endRow: -1, topPad: 0, bottomPad: 0, rows, totalHeight };
  }
  const top = Math.max(0, Number(scrollTop) || 0);
  const vh = Math.max(0, Number(viewportHeight) || 0);

  let startRow = Math.floor(top / pitch) - over;
  if (startRow < 0) startRow = 0;
  // 结果变短（例如搜索把 4605 条筛成 1 条）时滚动位置还停在很下面：
  // startRow 必须先夹回末行，否则 endRow 会被判成 -1，整屏一张卡都不建、
  // 却仍留着 startRow*pitch 的顶部占位（用户看到空白 + 虚高滚动条）。
  if (rows > 0 && startRow > rows - 1) startRow = rows - 1;
  // 滚到底时 viewportHeight 可能超过剩余高度：先按视口算，再夹到末行
  let endRow = Math.ceil((top + vh) / pitch) - 1 + over;
  // 视口高度异常（布局错误把容器撑成几十万像素）时，渲染行数按上限截断：
  // 宁可多滚一屏，也不能把 4605 张卡全塞进 DOM。
  const needRows = vh > 0 ? Math.ceil(vh / pitch) + over * 2 : 0;
  const viewportSane = vh > 0 && vh <= rowCap * pitch;
  // 行数上限 = min(行上限, 卡片上限按列数下取整)。必须下取整：上取整时
  // 7 列 × ceil(120/7)=18 行 = 126 张卡，仍然超预算。
  const capByCards = Math.max(1, Math.min(rowCap, Math.floor(cardCap / cols)));
  const cap = viewportSane ? Math.min(rowCap, Math.max(needRows, capByCards)) : capByCards;
  if (endRow - startRow + 1 > cap) endRow = startRow + cap - 1;
  if (endRow > rows - 1) endRow = rows - 1;
  if (endRow < startRow) endRow = rows - 1 >= startRow ? rows - 1 : -1;

  const topPad = startRow * pitch;
  const renderedBottom = (endRow + 1) * pitch - gap;
  const bottomPad = Math.max(0, totalHeight - renderedBottom);

  return { startRow, endRow, topPad, bottomPad, rows, totalHeight };
}

/** 条目在滚动内容里的 y 偏移（用于「原卡是否可见」判定与动画起点）。 */
export function rowOffsetOf(index, { columns = 1, rowHeight = CARD.minHeight, gap = CARD.gap } = {}) {
  const cols = Math.max(1, Math.trunc(Number(columns) || 1));
  const row = Math.floor(Math.max(0, Math.trunc(Number(index) || 0)) / cols);
  return row * rowPitch(rowHeight, gap);
}

/** 条目是否落在可滚动窗口内（返回可见与否 + 相对容器的矩形，用于回退动画的目标判定）。 */
export function isCardVisible({ scrollTop, viewportHeight, itemTop, itemHeight, tolerance = 24 }) {
  const top = Number(itemTop) || 0;
  const h = Number(itemHeight) || 0;
  const view = Number(viewportHeight) || 0;
  const scroll = Number(scrollTop) || 0;
  return top + h > scroll - tolerance && top < scroll + view + tolerance;
}

/**
 * 建立虚拟网格。
 *
 * @param {object} a
 * @param {Element} a.mount        滚动容器（由调用方给固定高度 / overflow:auto）
 * @param {() => Array} a.items    返回当前筛选结果（CatalogEntry[]）
 * @param {object} a.thumbnails    createThumbnails 的实例
 * @param {object} a.colors        catalog colors
 * @param {(entry, cardEl) => void} a.onOpen  点击卡片
 * @param {(entry, cardEl) => void} [a.onHover]
 * @param {(partId) => {simplified:boolean, degraded:string}|null} [a.geometryStatus]
 *   退化几何查询（补充规范 §四：库卡上也要看得出「简化外形」，不能只在详情里说）。
 *   只在卡片**真的开始取缩略图**时查一次——缩略图本来就要建同一份几何，
 *   复用同一个缓存，不给首屏加一次额外的冷构建。
 */
export function createVirtualGrid({
  mount, items, thumbnails, colors, onOpen, onQuickAdd = null, onQuickBuild = null, emptyState = null, geometryStatus = null, autoPaint = true,
  /** 失败集合变化时回调（每次失败/成功各一次），供库头"重试"入口刷新可见性。 */
  onThumbFailureChange = null,
}) {
  const doc = mount.ownerDocument;
  const scroller = el(doc, 'div', { class: 'wb-lib-scroll', tabindex: '0', 'aria-label': '零件列表' });
  const canvas = el(doc, 'div', { class: 'wb-lib-canvas', role: 'list' });
  scroller.append(canvas);
  mount.append(scroller);

  const thumbs = new Map();     // partId@color → { img, url }
  const cards = new Map();      // partId → 当前渲染的卡片
  const observed = new Map();   // Element → entry
  const pending = new Set();    // 已请求、未返回
  let observer = null;

  /**
   * 缩略图**自动重试上限**。持续故障（几何包缺失 / 渲染上下文丢失）时，
   * 若每次都清 `requested`，滚动一遍就能产生几十次重复失败（实测 30 卡 × 5 次滚动 = 84 次）。
   * 上限之后只保留失败态，靠用户手动重试或刷新恢复。
   */
  const THUMB_MAX_TRIES = 3;
  /**
   * 出图失败计数与状态**按 partId 持久化**，不挂在卡片节点上。
   *
   * 为什么不能用 `img.dataset.thumbTries`：虚拟网格在卡片滚出窗口时会
   * `node.remove()` + `cards.delete()`（本文件 paint()），重入时 `buildCard()` 造的是
   * **全新节点**，dataset 归零 —— 实测计数器永远停在 2，而请求次数随滚动
   * 3→5→7→9→11→13→15 线性增长（独立复验实测 total get() 84→342）。
   * 因此计数必须与节点解耦，键为 partId。
   *
   * 值为 `{ tries: number, failed: boolean }`。
   */
  const thumbFailures = new Map();
  /**
   * 首屏「立即出图」集合。**必须按 partId 存在网格内部**，不能写成
   * `entry.__eager`：`entry` 是 `catalogIndex.filter()` 返回的**共享 row 实例**
   *（`catalog-index.js` 的 `ensure()` 缓存复用），打标记等于永久污染索引，
   * 之后这些零件在任何一屏出现都会绕过 IntersectionObserver 同步出图，
   * 且向公开的 row 上塞了契约里不存在的字段。
   */
  const eagerParts = new Set();
  let state = { columns: 1, rowHeight: CARD.minHeight, gap: CARD.gap };
  let lastWindow = null;
  let rafToken = 0;
  let scheduleRafToken = 0;
  let thumbRafToken = 0;
  let thumbTimerToken = 0;
  let batchTimerToken = 0;
  let disposed = false;
  /** 是否已经画过第一批：只有第一批需要「立即请求缩略图」（见 observe）。 */
  let paintedOnce = false;
  /**
   * 上一次**完整跑完**的 paint 的输入指纹（列数/行高/视口高/滚动位置/列表长度）。
   *
   * 用途见 paint() 里的说明：去重 resize/scroll 触发的重复排版。
   * 只在 paintedOnce 为真（上一次已经建完整个窗口）时才允许跳过，
   * 因此「分批建卡进行中」绝不会被这里截断。
   */
  let lastPaintSig = '';
  /**
   * 自动调度（scroll / resize）是否已经生效。
   *
   * 首次 `paint()` 之前一律不响应：那时网格刚挂进 DOM、尺寸还在 0 → 正常的过程中，
   * 自动调度只会抢在调用方的显式 paint 之前白排一遍（实测 18–26ms，见 schedule 注释）。
   * 首次 paint 会自己 measure，所以这段时间内的尺寸变化不会被漏掉。
   */
  let autoPaintArmed = false;
  /** 本次 paint 里待请求的缩略图（见 paint() 末尾的说明：攒到最后一次性发）。 */
  const pendingThumbs = [];
  /** paint() 的代数：跨帧续建靠它判断「我这一批是否已经过期」。 */
  let paintGeneration = 0;

  function ensureObserver() {
    if (observer !== null) return observer;
    if (typeof globalThis.IntersectionObserver !== 'function') {
      observer = false;
      return observer;
    }
    observer = new globalThis.IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const entry = observed.get(e.target);
        if (!entry) continue;
        observer.unobserve(e.target);
        observed.delete(e.target);
        requestThumb(entry, e.target);
      }
    }, { root: scroller, rootMargin: '120px' });
    return observer;
  }

  function placeholderFor(img, label) {
    const ph = thumbnails?.placeholder ? thumbnails.placeholder(label) : null;
    if (ph?.url) img.src = ph.url;
    img.dataset.placeholder = '1';
  }

  /**
   * 出图失败日志的**去重**集合：`partId\0message` → 已记录。
   *
   * 为什么必须去重：缩略图卡会随滚动反复进出视口，一次持续性故障（例如几何包缺失）
   * 能在一次滚动里触发上百条相同 warn，把真正有用的首条记录淹没。
   * 只保留首次；同一零件换一条错误消息仍会记录（那是新信息）。
   */
  const loggedThumbFailures = new Set();
  function logThumbFailure(partId, message) {
    const sig = `${partId}\0${message}`;
    if (loggedThumbFailures.has(sig)) return;
    loggedThumbFailures.add(sig);
    // 只 warn 一次：这是**诊断信息**，不是用户可读的错误（界面另有"加载失败"占位）
    console.warn('[thumb] 出图失败', partId, message);
  }

  function requestThumb(entry, cardEl) {
    if (disposed) return;
    const img = cardEl.querySelector('.wb-lib-card-thumb');
    if (!img || img.dataset.requested === '1') return;
    /**
     * 已超过自动重试上限：不再自动发请求（卡片仍显示"加载失败"占位）。
     * 用户可用 `retryFailedThumbs()` 或重新打开库恢复。
     */
    const rec = thumbFailures.get(entry.partId);
    if (rec && rec.tries >= THUMB_MAX_TRIES && rec.failed) {
      img.dataset.requested = '1';
      img.dataset.failed = '1';
      return;
    }
    const reqToken = String((Number(img.dataset.reqToken || 0) || 0) + 1);
    img.dataset.reqToken = reqToken;
    img.dataset.requested = '1';
    const key = `${entry.partId}@${WIREFRAME_GRAY}`;
    if (!thumbnails || typeof thumbnails.get !== 'function') {
      placeholderFor(img, '几何未就绪');
      markSimplified(cardEl, entry);
      return;
    }
    const sync = thumbnails.getSync ? thumbnails.getSync(entry.partId, WIREFRAME_GRAY) : null;
    if (sync?.url) { applyThumb(img, entry, sync.url, false, cardEl); return; }
    pending.add(key);
    // 角标与缩略图同源、同时到：几何是懒建的，缩略图队列本来就是串行一张张建，
    // 在这里查命中同一份缓存；若改到 requestThumb 开头同步查，首屏 25 张卡会
    // 一次性冷建 25 份几何（实测 30 件 1727ms），把首帧卡成一个大长任务。
    Promise.resolve()
      .then(() => thumbnails.get(entry.partId, { color: WIREFRAME_GRAY, view: CARD_VIEW }))
      .then((res) => {
        if (disposed || img.dataset.reqToken !== reqToken) return;
        // 三种"没有图"必须分开，否则界面上长得一模一样（P0-1 就是这样潜伏了 9 天）：
        //   ① 正常取消（关库/换搜索/换分类）：res === null —— 若当前仍在加载占位上，清除 requested 以便下一次请求不再跳过；
        //   ② 确实没有几何：res.url 是轮廓占位（res.placeholder）—— 标"几何未就绪"；
        //   ③ 出图失败：走下面的 catch —— 标"加载失败"，并允许之后重试。
        if (!res) {
          if (img.dataset.placeholder === '1' && img.dataset.failed !== '1') {
            delete img.dataset.requested;
          }
          return;
        }
        if (!res.url) { placeholderFor(img, '几何未就绪'); markSimplified(cardEl, entry); return; }
        // 占位图也来自 thumbnails.placeholder（几何缺失），两种情况都不画错误替代件
        applyThumb(img, entry, res.url, Boolean(res.placeholder), cardEl);
        if (thumbFailures.delete(entry.partId)) {            // 成功：清失败记录（有变化才回调）
          delete img.dataset.failed;
          try { onThumbFailureChange?.(failedThumbs()); } catch { /* 同上 */ }
        }
      })
      .catch((err) => {
        if (disposed || img.dataset.reqToken !== reqToken) return;
        /**
         * 出图失败（异常）≠ 几何缺失。旧实现 `.catch(() => {})` 把两者抹平，
         * 于是一个 ReferenceError 能让整库缩略图静默退化。
         *
         * 这里做四件事：
         *   1) 留下**去重**的可诊断记录（同一零件同一条消息只 warn 一次）；
         *   2) 打上可机器核对的失败标记（`data-failed="1"`）—— 只改文案的话，
         *      QA 与用户都无法区分"失败"和"未就绪"（实测踩过：`failedCards` 恒为 0）；
         *   3) 标"加载失败"文案；
         *   4) **有上限地**允许恢复：清 `requested` 让该卡下次进入视口能重试，
         *      但用 `data-thumb-tries` 记次数，超过 THUMB_MAX_TRIES 就不再自动重试
         *      （否则持续故障会在滚动时变成忙循环：实测 30 张卡滚 5 次产生 84 次失败请求）。
         *      用户可手动重试（`retryFailedThumbs()`），不受上限限制。
         */
        const msg = err && err.message ? err.message : String(err);
        logThumbFailure(entry.partId, msg);
        placeholderFor(img, '加载失败');
        img.dataset.failed = '1';
        markSimplified(cardEl, entry);
        const rec = thumbFailures.get(entry.partId) || { tries: 0, failed: false };
        rec.tries += 1;
        rec.failed = true;
        thumbFailures.set(entry.partId, rec);
        try { onThumbFailureChange?.(failedThumbs()); } catch { /* 回调不得影响出图 */ }
        // 未达上限：允许下次进入视口时重试；达上限：保留 requested，自动路径不再重发。
        // 计数在 Map 里，卡片被回收重建也不会归零（这正是上一版的漏洞）。
        if (rec.tries < THUMB_MAX_TRIES) delete img.dataset.requested;
      })
      .finally(() => pending.delete(key));
  }

  /**
   * 手动重试所有失败缩略图（供 UI 或 QA 调用）：清掉尝试计数与失败标记后重新请求。
   * 与自动重试的上限分离 —— 用户显式操作不该被"最多 3 次"挡住。
   */
  function retryFailedThumbs() {
    let n = 0;
    // 清掉所有失败记录（含已滚出视口、不在 DOM 里的件），让它们下次可见时重新请求
    thumbFailures.clear();
    try { onThumbFailureChange?.([]); } catch { /* 回调不得影响重试 */ }
    for (const [partId, card] of cards) {
      const img = card.querySelector('.wb-lib-card-thumb');
      if (!img || img.dataset.failed !== '1') continue;
      delete img.dataset.failed;
      delete img.dataset.requested;
      const entry = observed.get(card) || { partId };
      requestThumb(entry, card);
      n += 1;
    }
    return n;
  }

  /** 失败件的只读快照（QA / 诊断用）：partId → 尝试次数。 */
  function failedThumbs() {
    return [...thumbFailures.entries()].filter(([, v]) => v.failed).map(([id, v]) => ({ partId: id, tries: v.tries }));
  }

  /**
   * 缓存被上游作废（缩略图服务换了更精细的光照）时重取一遍当前可见卡的图。
   * 只重置 `requested` 标记并重新请求，不动卡片节点，避免打断滚动与点击。
   */
  function refreshThumbs() {
    for (const [partId, card] of cards) {
      const img = card.querySelector('.wb-lib-card-thumb');
      if (!img) continue;
      const entry = observed.get(card) || { partId };
      delete img.dataset.requested;
      requestThumb(entry, card);
    }
  }

  function applyThumb(img, entry, url, isPlaceholder = false, cardEl = null) {
    if (!img) return;
    img.src = url;
    if (isPlaceholder) img.dataset.placeholder = '1';
    else delete img.dataset.placeholder;
    thumbs.set(entry.partId, url);
    if (cardEl) markSimplified(cardEl, entry);
  }

  /**
   * 库卡上的「简化外形」角标（补充规范 §四：退化零件在库卡上也要看得出提示）。
   *
   * 位置策略：角标挂在卡片左上（能力徽标在右上），只占 20px 高、半透明底，
   * 不盖住缩略图主体；同时给卡片加 `is-simplified` 供 CSS 显示虚线边框，
   * 让「这是简化外形」不只靠一行小字。
   *
   * 为什么在这里查而不是 buildCard：几何是懒建的（4605 件全量冷建实测 48s）。
   * 取缩略图时本来就要建同一份几何，此时查询命中缓存、几乎零成本；
   * 不在 buildCard 里查，避免首屏一次性触发 25 件冷构建。
   */
  function markSimplified(cardEl, entry) {
    if (!cardEl) return;
    // 判据与文案都来自 identity.shapeStatus（单一来源）：
    // 只有「渲染层报告当前是简化外形」才标牌；没注入查询函数时它返回 known:false，
    // 不会把「没查过」当成「已确认是真实网格」。
    //
    // knowsPart：卡片是从目录行建出来的，`entry` 存在就说明这件确实在目录里；
    // 反过来 entry 缺失时不能拿渲染层的默认对象当「已确认真实网格」（渲染层对
    // 不存在编号也返回 {simplified:false}，那是兜底值，不是结论）。
    const status = shapeStatus(entry.partId, {
      geometryStatus,
      knowsPart: () => Boolean(entry && entry.partId),
    });
    const badge = shapeBadge(status);
    if (!badge) {
      /**
       * **撤销**（本轮修的缺陷）：状态从「简化外形」变成「真实网格」时必须把标牌摘掉。
       *
       * 旧实现只 add 不 remove —— 卡片一旦在资产到位前打过标，就永久停在「简化外形」：
       * 实测（真 Chrome + serve）打开库等 8s 后 30 张卡里 28 张仍带 is-simplified，
       * 而同一时刻 geometryStatusOf 报的是 source='asset', real=true。
       * 用户看到的就是「几何已经是真实网格了，标牌还说简化」——比不打标更糟。
       *
       * 撤销点选在 markSimplified 自己是刻意的：它是卡片的**唯一**标牌写入者
       *（缩略图到达、几何刷新、重排都会走到这里），改一处即可让三处同时正确。
       */
      if (cardEl.classList.contains('is-simplified')) cardEl.classList.remove('is-simplified');
      const stale = cardEl.querySelector('.wb-lib-card-simplified');
      if (stale) stale.remove();
      const baseLabel = cardEl.dataset.baseLabel;
      if (baseLabel) cardEl.setAttribute('aria-label', baseLabel);
      return;
    }
    if (cardEl.classList.contains('is-simplified') && cardEl.querySelector('.wb-lib-card-simplified')) return;
    cardEl.classList.add('is-simplified');
    if (cardEl.querySelector('.wb-lib-card-simplified')) return;
    cardEl.append(el(doc, 'span', {
      class: 'wb-lib-card-simplified',
      title: badge.title,
    }, [icon(doc, 'warn', 11), el(doc, 'span', { text: badge.label })]));
    const label = cardEl.getAttribute('aria-label') || '';
    cardEl.setAttribute('aria-label', `${label}，${badge.ariaLabel}`);
  }

  function abilityBadge(entry) {
    const cap = entry.capability || 'unverified';
    const label = CAPABILITY_LABEL[cap] || CAPABILITY_LABEL.unverified;
    const ic = cap === 'assemble' ? 'check' : cap === 'display' ? 'eye' : 'help';
    return el(doc, 'span', {
      class: `wb-lib-badge is-${cap}`,
      title: cap === 'assemble' ? '可装配' : (entry.capabilityReason || label),
    }, [icon(doc, ic, 12), el(doc, 'span', { text: label })]);
  }

  function buildCard(entry) {
    const card = el(doc, 'div', {
      class: 'wb-lib-card',
      role: 'listitem',
      tabindex: '0',
      'aria-label': cardLabel(entry),
      dataset: { part: entry.partId },
      onclick: () => onOpen?.(entry, card),
      onkeydown: (e) => {
        if (e.target !== card) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen?.(entry, card);
        }
      },
    });
    // 记下「没有标牌时的 aria-label」：标牌被撤销时用它复原，避免读屏器一直念「简化外形」
    card.dataset.baseLabel = card.getAttribute('aria-label') || '';
    const thumb = el(doc, 'span', { class: 'wb-lib-card-frame' }, [
      el(doc, 'img', {
        class: 'wb-lib-card-thumb',
        alt: '',
        'aria-hidden': 'true',
        loading: 'lazy',
        decoding: 'async',
      }),
    ]);
    // 名称走统一身份模块（identity.js）：中文名缺失时显示「英文名（编号）」，
    // 身份未知时显示「身份未知（编号）」，不在卡片里另写一套回退。
    const idn = partDisplayName(entry, entry.partId);
    const name = el(doc, 'span', {
      class: 'wb-lib-card-name',
      text: idn.primary,
      title: idn.title,
    });
    const meta = el(doc, 'span', { class: 'wb-lib-card-meta' }, [
      el(doc, 'span', { class: 'wb-lib-card-id', text: entry.partId }),
      el(doc, 'span', { class: 'wb-lib-card-size', text: formatSize(entry.size, entry.h) }),
    ]);
    const capBadge = abilityBadge(entry);
    card.append(thumb, name, meta, capBadge);
    if (onQuickAdd || onQuickBuild) {
      const quickBar = el(doc, 'div', { class: 'wb-lib-card-actions' });
      if (onQuickAdd) {
        quickBar.append(el(doc, 'button', {
          type: 'button',
          class: 'wb-lib-card-qbtn',
          title: '直接加入待选区',
          'aria-label': `将 ${idn.primary} 加入待选区`,
          onclick: (e) => { e.stopPropagation(); onQuickAdd(entry, card); },
        }, [el(doc, 'span', { text: '+ 待选' })]));
      }
      if (onQuickBuild) {
        quickBar.append(el(doc, 'button', {
          type: 'button',
          class: 'wb-lib-card-qbtn is-primary',
          title: '直接关闭零件库并开始放置',
          'aria-label': `立即使用 ${idn.primary} 搭建`,
          onclick: (e) => { e.stopPropagation(); onQuickBuild(entry, card); },
        }, [el(doc, 'span', { text: '搭建' })]));
      }
      card.append(quickBar);
    }
    /**
     * 角标在**建卡时**就挂上，不等缩略图。
     *
     * 旧实现只在出图回调里调 `markSimplified`，于是「简化外形」的提示要等 WebGL 出图——
     * 实测搜索一个零件后卡片立刻出现、角标却在 0.6~1.6 秒后才补上；软件渲染下若某张图
     * 一直没排到（被 `cancelPending` 作废、或用户快速连打搜索词），角标**永远不出现**。
     * 用户看到的就是「一个没有警示的方块」——正是补充规范 §四要禁止的交付方式。
     *
     * `geometryStatus()` 只查缓存表：该件几何还没建过时返回 `{simplified:false}`，
     * 不会触发冷建（实测 4605 件全量冷建 48s，绝不能在建卡时做）。
     * 出图回调里仍保留一次调用，用于「几何建好后补标」的兜底。
     */
    markSimplified(card, entry);
    // 未进视口前先放轮廓占位（不请求 WebGL），进入视口后再换成真实缩略图
    placeholderFor(card.querySelector('.wb-lib-card-thumb'), '加载中');
    return card;
  }

  function cardLabel(entry) {
    // 统一身份：主标题可能已经包含编号（无中文名时），这里再补一次编号不算重复——
    // 读屏用户听到「名称、编号、尺寸、能力」的固定顺序更稳。
    const idn = partDisplayName(entry, entry.partId);
    return `${idn.primary}，编号 ${entry.partId}，尺寸 ${formatSize(entry.size, entry.h)}，${CAPABILITY_LABEL[entry.capability] || '待核实'}`;
  }

  /**
   * 测量可用宽度与视口高。
   *
   * **一次读完两个尺寸**：`clientWidth` 与 `clientHeight` 都是强制同步布局的读操作。
   * 旧实现 `measure()` 读 width、`paint()` 再单独读 `clientHeight`，中间穿插了
   * 写操作（`setVar` padding / `gridTemplateColumns`），于是第二次读又触发一次完整重排。
   * 弹窗刚从 `display:none` 变可见时这次重排最贵：实测
   * `dialog.getBoundingClientRect()` 单次 21.6ms（`tools/qa-libopen-coldwarm.mjs` 的分段计时）。
   *
   * 现在把 height 一起收进来，`paint()` 直接用 `state.viewportHeight`，不再二次读。
   */
  function measure() {
    const w = Number(scroller.clientWidth) || 0;
    const h = Number(scroller.clientHeight) || 0;
    const gap = CARD.gap;
    const cols = columnsFor(w, { minCardWidth: CARD.minWidth, gap });
    // 行高固定为卡片最小高：卡片宽度由 1fr 拉伸，高度不跟着变，
    // 这样滚动窗口计算只依赖「列数 + 固定行高」，不会因为窗口抖动反复重排。
    state = { columns: cols, rowHeight: CARD.minHeight, gap, viewportHeight: h };
    return state;
  }

  function paint(force = false) {
    const list = typeof items === 'function' ? (items() || []) : (items || []);
    // measure() 已经把 clientHeight 一起读了，这里不再单独读（省一次强制布局）
    const { columns, rowHeight, gap, viewportHeight } = measure();
    const scrollTop = Number(scroller.scrollTop) || 0;
    const win = computeWindow({
      total: list.length, columns, rowHeight, gap,
      scrollTop, viewportHeight, overscan: GRID_DEFAULTS.overscan,
    });
    lastWindow = win;
    /**
     * **重复排版的去重（本轮修复）。**
     *
     * 实测（`out/fix7-20261030/b-library/probe/paint-calls.mjs`）：打开零件库的窗口里有
     * **两条** 21–24ms 的 rAF 回调，调用栈都是 `ResizeObserver → schedule → paint`。
     * 起因是 `.wb-lib-scroll` 从 `display:none` 变可见时尺寸变一次、卡片填进去后
     * 纵向滚动条出现再变一次；两次的（列数、行高、视口高、滚动位置、列表长度）
     * **完全相同**，重排没有任何可见变化，却各付一次强制同步布局，
     * 而且每次都把 `paintGeneration` 推高、把上一批还没建完的 `buildBatch` 作废重来。
     *
     * 判据只在这五个**已经读到的**值上（不再读布局），因此不会漏掉真正的变化：
     *   · 滚动 → scrollTop 变；窗口 resize → columns/viewportHeight 变；
     *   · 改筛选/搜索/分类 → 列表长度或内容变，且那条路径走的是 `force = true`（永不去重）。
     * 指纹在**进入排版时**就写入：若上一次相同输入的排版还在分批建卡，本次跳过是正确的
     *（同样的输入再建一遍只会白花一次布局），而不是把它误当成「新的一次」。
     */
    const sig = `${columns}|${rowHeight}|${viewportHeight}|${scrollTop}|${list.length}`;
    if (!force && sig === lastPaintSig) return win;
    lastPaintSig = sig;
    /** 走到这里说明网格已经有了一次真正的测量：从此刻起自动调度（scroll/resize）才有意义。 */
    autoPaintArmed = true;
    /**
     * 每次 `paint()` 自增代数。跨帧续建的 `buildBatch` 带着自己的代数，
     * 一旦期间有人再次 `paint()`（滚动、改筛选、resize），旧那批就**必须停手**——
     * 否则它会继续往已经换过的列表里插卡片，顺序与内容都会错。
     */
    const paintGen = ++paintGeneration;
    if (disposed) return lastWindow;
    if (rafToken) { if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(rafToken); rafToken = 0; }
    if (batchTimerToken) { if (typeof clearTimeout === 'function') clearTimeout(batchTimerToken); batchTimerToken = 0; }
    pendingThumbs.length = 0;

    if (emptyState && !list.length) {
      if (observer && observer !== false) {
        for (const node of cards.values()) observer.unobserve(node);
      }
      observed.clear();
      clear(canvas);
      cards.clear();
      canvas.style.paddingTop = '0px';
      canvas.style.paddingBottom = '0px';
      canvas.append(emptyState(doc));
      return win;
    }

    // 总高占位：上下 padding 让滚动条长度正确
    setVar(canvas, 'padding-top', `${win.topPad}px`);
    setVar(canvas, 'padding-bottom', `${win.bottomPad}px`);
    canvas.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
    setVar(canvas, '--wb-lib-row-h', `${rowHeight}px`);
    setVar(canvas, '--wb-lib-gap', `${gap}px`);

    const start = win.startRow * columns;
    const end = Math.min(list.length, (win.endRow + 1) * columns);
    const wanted = new Set();
    for (let i = start; i < end; i += 1) wanted.add(list[i].partId);

    // 移除不在窗口里的卡片（保持 DOM 小）
    for (const [partId, node] of [...cards]) {
      if (wanted.has(partId)) continue;
      if (observer && observer !== false) observer.unobserve(node);
      observed.delete(node);
      node.remove();
      cards.delete(partId);
    }

    // 按顺序插入/复用。`cursor` 与 `i` 在跨帧续建时必须保留——所以放在 buildBatch 之外。
    let cursor = canvas.firstChild;
    // 首屏这一批是用户立刻要看的：不走 IntersectionObserver（它的回调要等下一渲染帧，
    // 软件渲染下一帧 300ms+，实测首批 15 张因此白等 1890ms）。
    const eager = !paintedOnce;
    /**
     * **按耗时预算切片建卡**，不按「一帧 N 张」。
     *
     * 实测（`tools/qa-open-frames.mjs`）：打开零件库的第一帧 92~115ms，其中 20 张卡
     * 与弹窗首次布局叠在一起。25 张卡本身的 DOM 成本 <1ms，贵的是每张卡插入后的
     * 布局累计——所以「固定一帧 25 张」在慢机器上会退化成一次更大的长任务。
     *
     * 这里按**已用时间**切片：每批最多 `CARD_BUDGET_MS`，超了就停手，用 rAF 续建。
     * 首帧只建到预算上限（通常 8~12 张，足够填满第一屏的可视行），
     * 剩下的在后续帧补齐——用户看到的是「列表立刻出现、内容随后填满」，
     * 而不是「白等 100ms 后一次性出现」。
     */
    const CARD_BUDGET_MS = 6;
    /**
     * 每批卡片数上限。
     *
     * 为什么需要它（实测）：预算检查是**每建完一张卡之后**做的，而单张卡的成本可以
     * 差两个数量级——普通 1×2 砖 <1ms，32×32 底板要现建参数化几何，实测一张就能吃掉
     * 20ms+。于是「6ms 预算」在一张重卡面前形同虚设：真实构建里首批 25 张卡一次性
     * 花掉 47–68ms（冷启动第一次要建几何；同一个弹窗热重开只要 1ms）。
     * 加上「每批最多 N 张」的硬上限后，重卡最多只会让**一帧**变长，不会把整批拖成
     * 一个长任务；剩下的卡片在后续帧续建（rAF），用户看到的仍是「立刻出卡片、随后填满」。
     */
    const CARDS_PER_BATCH = 6;
    let i = start;
    let builtInBatch = 0;
    const buildBatch = () => {
      rafToken = 0;
      batchTimerToken = 0;
      // 期间又有人 paint() 或 dispose()：这批已经过期，停手（不再修改 DOM）
      if (disposed || paintGen !== paintGeneration) return false;
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      /**
       * **每批都从 0 重新计数**。
       * 少了这一句，「每批最多 6 张」会退化成「整个 paint 最多 6 张」：
       * 第一批建满 6 张后，后续每一帧都在循环开头直接 break，
       * 而结尾又因为 i < end 继续排 rAF —— 变成一个永不放手的空转帧循环
       *（实测会让 node --test 直接挂住、浏览器里持续空烧 rAF）。
       */
      builtInBatch = 0;
      /**
       * 跨帧续建时 `cursor` 可能已经不在 DOM 里：上一批之后有别的代码
       *（滚动重排 / 卡片回收 / 关闭重开）移除过节点。
       * `insertBefore(x, cursor)` 在 cursor 不是 canvas 子节点时会抛
       * `NotFoundError: The node before which the new node is to be inserted is not a child of this node`。
       * 这里每次都确认一次归属，脱离就退回「追加到末尾」。
       */
      if (cursor && cursor.parentNode !== canvas) cursor = null;
      /**
       * 预算检查放到**每张卡之前**：已经用掉预算且本批至少建了一张，就停手。
       * 旧写法只在建完之后检查，等于「允许一张卡把预算撑到任意大」。
       */
      const overBudget = () => builtInBatch > 0
        && ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0 >= CARD_BUDGET_MS);
      for (; i < end; i += 1) {
        if (overBudget() || builtInBatch >= CARDS_PER_BATCH) break;
        const entry = list[i];
        if (eager) eagerParts.add(entry.partId);
        let card = cards.get(entry.partId);
        const existed = Boolean(card);
        if (!card) {
          card = buildCard(entry);
          cards.set(entry.partId, card);
          observe(card, entry);
        }
        // 保证顺序与 items 一致
        if (card === cursor) {
          cursor = cursor.nextSibling;
        } else {
          canvas.insertBefore(card, cursor || null);
        }
        if (force) {
          const img = card.querySelector('.wb-lib-card-thumb');
          const needsThumb = img && (
            img.dataset.requested !== '1'
            || (img.dataset.placeholder === '1' && img.dataset.failed !== '1')
          );
          if (needsThumb) {
            delete img.dataset.requested;
            // 首屏这批与被复用但仍在加载占位的可见卡片直接排队请求（避免 unobserve 后 observed.get(card) 丢失）
            if (eager || existed) pendingThumbs.push([entry, card]);
            else if (observer && observer !== false) {
              observed.set(card, entry);
              observer.observe(card);
            } else {
              requestThumb(entry, card);
            }
          }
        }
        builtInBatch += 1;
      }
      if (i < end) {
        // 还有剩：让出一帧再继续（rAF 而不是微任务——微任务不让出绘制），并记录 rafToken 以便 dispose() 清理
        if (typeof requestAnimationFrame === 'function') rafToken = requestAnimationFrame(buildBatch);
        else batchTimerToken = setTimeout(buildBatch, 0);
        return false;
      }
      finishPaint(paintGen);
      return true;
    };
    if (!buildBatch()) return win;   // 本帧先返回：已建的部分立刻可见
    return win;
  }

  /** 全部卡片建完后的收尾：发缩略图请求（推到下一帧）。 */
  function finishPaint(paintGen) {
    if (disposed || paintGen !== paintGeneration) return;
    paintedOnce = true;
    /**
     * **缩略图请求推到下一帧**，不在这一帧发。
     *
     * 缩略图请求会立刻触发 WebGL：队列首张同步开画 → 着色器链接 + 几何上传 + `toBlob` 回读。
     * 实测这一坨在**打开零件库的那一帧**占 81~103ms
     *（profile 里是 `yi @ 6138`（着色器链接）41ms + `i4 @ 6609` 35ms + Three.js 内部若干）。
     * 拆开之后「弹窗出现」与「WebGL 付账」不再挤在同一帧。
     * 用 `queueMicrotask` 会在同一个任务里跑完，等于没拆——必须用 rAF。
     */
    if (pendingThumbs.length) {
      const batch = pendingThumbs.splice(0);
      const run = () => {
        thumbRafToken = 0;
        thumbTimerToken = 0;
        if (disposed || paintGen !== paintGeneration) return;
        for (const [entry, card] of batch) {
          if (disposed || paintGen !== paintGeneration) return;
          requestThumb(entry, card);
        }
      };
      if (typeof requestAnimationFrame === 'function') thumbRafToken = requestAnimationFrame(run);
      else thumbTimerToken = setTimeout(run, 0);
    }
  }

  function observe(card, entry) {
    const obs = ensureObserver();
    if (!obs) { requestThumb(entry, card); return; }
    observed.set(card, entry);
    obs.observe(card);
    // IntersectionObserver 的回调**要等到下一个渲染帧**才派发。
    // 首屏第一次填充时那一帧往往还在远处（软件渲染下一帧 300ms+），
    // 于是首批缩略图白等 1.5–2 秒（实测 15 张 @1890ms，而并发请求本身只要 284ms）。
    // 首屏这批卡的几何位置此刻已经确定，直接同步请求；后面的卡继续走观察器。
    if (eagerParts.has(entry.partId)) requestThumb(entry, card);
  }

  function schedule() {
    if (disposed || scheduleRafToken) return;
    scheduleRafToken = nextFrame(() => {
      scheduleRafToken = 0;
      if (disposed || !autoPaintArmed) return;
      paint();
    });
  }

  const offScroll = on(scroller, 'scroll', schedule, { passive: true });
  const offResize = on(scroller, 'resize', schedule);

  let resizeObs = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    resizeObs = new globalThis.ResizeObserver(() => schedule());
    try { resizeObs.observe(scroller); } catch { /* 桩环境忽略 */ }
  }

  /**
   * 构造时是否立刻画一遍。
   *
   * 默认 true（老调用方/单测按原语义拿到已填充的网格）。
   * 零件库弹窗传 false：**构造发生在 open 的分批阶段**，由调用方自己决定何时付
   * 「过滤 4605 件 + 建首批卡片」这笔钱——否则构造函数里的一次 paint(true) 会
   * 把整笔成本塞回打开弹窗的那一个任务里（审计 ISSUE-R2-02 的老毛病）。
   */
  if (autoPaint) paint(true);

  return {
    el: scroller,
    canvas,
    paint,
    schedule,
    /** 手动重试所有失败缩略图（不受自动重试上限约束）。 */
    retryFailedThumbs,
    /** 失败件只读快照（QA 用）。 */
    failedThumbs,
    /** 滚动到某个零件（回退时恢复滚动位置用）。 */
    scrollToPart(partId, { align = 'nearest' } = {}) {
      const list = typeof items === 'function' ? (items() || []) : (items || []);
      const index = list.findIndex((e) => e.partId === partId);
      if (index < 0) return false;
      const { columns, rowHeight, gap } = state;
      const top = rowOffsetOf(index, { columns, rowHeight, gap });
      const view = Number(scroller.clientHeight) || 0;
      const cur = Number(scroller.scrollTop) || 0;
      if (align === 'center') scroller.scrollTop = Math.max(0, top - (view - rowHeight) / 2);
      else if (top < cur) scroller.scrollTop = top;
      else if (top + rowHeight > cur + view) scroller.scrollTop = top + rowHeight - view;
      return true;
    },
    scrollToTop() { scroller.scrollTop = 0; paint(); },
    get scrollTop() { return Number(scroller.scrollTop) || 0; },
    set scrollTop(v) { scroller.scrollTop = Number(v) || 0; },
    get window() { return lastWindow; },
    get columns() { return state.columns; },
    /** 当前渲染中的卡片 JSON：{ partId: rect }（动画起点/终点用，也可给 QA 断言）。 */
    cardRects() {
      const out = {};
      for (const [partId, node] of cards) out[partId] = rectOf(node);
      return out;
    },
    cardEl(partId) { return cards.get(partId) || null; },
    thumbUrl(partId) { return thumbs.get(partId) || null; },
    refreshThumbs,
    dispose() {
      disposed = true;
      paintGeneration += 1;
      pendingThumbs.length = 0;
      offScroll();
      offResize();
      if (rafToken) { if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(rafToken); rafToken = 0; }
      if (scheduleRafToken) { if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(scheduleRafToken); scheduleRafToken = 0; }
      if (thumbRafToken) { if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(thumbRafToken); thumbRafToken = 0; }
      if (thumbTimerToken) { if (typeof clearTimeout === 'function') clearTimeout(thumbTimerToken); thumbTimerToken = 0; }
      if (batchTimerToken) { if (typeof clearTimeout === 'function') clearTimeout(batchTimerToken); batchTimerToken = 0; }
      if (resizeObs) { try { resizeObs.disconnect(); } catch { /* ignore */ } }
      if (observer && observer !== false) { try { observer.disconnect(); } catch { /* ignore */ } }
      observed.clear();
      cards.clear();
      scroller.remove();
    },
  };
}

/** 卡片观察方向（PRD §4.2：详情保留卡片观察方向）。 */
export const CARD_VIEW = Object.freeze({ az: 38, el: 26 });

/** 空搜索结果（PRD §4.1：「没有找到零件」+「清除筛选」）。 */
export function buildEmptyState(doc, { onClear } = {}) {
  return el(doc, 'div', { class: 'wb-lib-empty', role: 'status' }, [
    icon(doc, 'search', 28),
    el(doc, 'p', { class: 'wb-lib-empty-title', text: '没有找到零件' }),
    el(doc, 'button', {
      type: 'button',
      class: 'wb-lib-btn',
      onclick: () => onClear?.(),
    }, [el(doc, 'span', { text: '清除筛选' })]),
  ]);
}
