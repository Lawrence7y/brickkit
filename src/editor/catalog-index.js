// 零件库索引（catalog.list / filter / getDetail）：派生视图，不修改目录本身。
//
// 要点：
//   · 分类是**推导**出来的（contracts.uiCategoryOf），目录里的 category/kind 保持原样；
//   · 常用排序依据本机添加次数（serial），无记录时按编号稳定排序；
//   · 能力小标由连接器统计推导（contracts.classifyCapability），不按品类猜；
//   · 4605 个零件不能每帧扫描：索引只在目录或常用计数变化时重建。
//
// ─────────────── 本轮改造：先砍掉真工作，再谈分片 ───────────────
// 旧实现 build() 对 4605 件**逐件**跑 statsOf(partConnectors) + classifyCapability：
// 实测（out/fix6-20261030/b-library/probe/light-rows-cost.mjs）纯字段映射只要 19–33ms，
// 而逐件连接器统计要 **506ms**（node；浏览器内实测 240ms）。
// 也就是说「打开零件库」的启动成本里，八成以上花在**当下还看不见**的零件上：
// 首屏只要十几张卡片、详情只要一件、只有「能力筛选」才需要全量。
//
// 现在分两层：
//   1. **轻量行**（一次建好）：partId/name/nameZh/size/h/kind/category/uiCategory/
//      uiSubcategory/serial/favorite/_num —— 纯字段映射，实测 19–33ms；
//   2. **连接器统计与能力标签**（按 partId 记忆化、按需计算）：
//      行上的 connectorCount / connectorTypes / capability / capabilityReason 是
//      原型上的 getter，第一次被读时才真正算这一件，之后命中缓存。
//
// 这样：
//   · filter({capability:'all'})、categories()、按编号/常用排序 **完全不碰**连接器；
//   · 卡片渲染只算可见的十几件；详情只算一件；
//   · 只有「能力筛选」和「把全部补齐」才需要全量，而那时走 prepareSlice 分片。
//
// 等价性约束（改这个文件前必读）：
//   list() / filter() / categories() / getDetail() 的**顺序、计数、字段名与语义**一律不变；
//   行上的四个统计字段读起来仍是普通值（原型 getter 对读取方透明，并且提供 toJSON，
//   序列化形状与旧实现一致）。ensure() 对同步调用方仍然「要么完整、要么抛错」，
//   绝不返回半份数据。

import { partConnectors } from '../core/core.js';
import {
  parseDimensionQuery, matchesSingleToken, matchesItemQuery,
} from '../core/dimension-search.js';
import {
  UI_CATEGORIES, UI_SHORTCUTS, uiCategoryOf, subcategoriesOf, subcategoryVocabulary,
  classifyCapability, CAPABILITY, CONNECTOR_TYPE_ORDER,
} from './contracts.js';

const r6 = (v) => Math.round(v * 1e6) / 1e6 || 0;
const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

// 常用基础积木默认置顶顺序（在无历史使用次数时优先展示经典砖/板/斜砖/SNOT件）
const STARTER_PART_ORDER = Object.freeze([
  '3001', '3003', '3004', '3005', '3010', '3622',
  '3020', '3021', '3022', '3023', '3024', '3710', '3666',
  '3031', '3032', '3034', '3070b', '3069b', '3068b', '2431',
  '3040b', '3039', '3037', '54200', '85984', '11477',
  '4733', '87087', '11211', '99780', '99781',
  '4073', '3062b', '3941', '2412b', '4070',
]);
const STARTER_RANK = new Map(STARTER_PART_ORDER.map((id, idx) => [id, idx]));

/**
 * @param {object} opts {
 *   cat: { parts, colors },
 *   usage?: () => ({ [partId]: number }),   // 本机添加次数（persisted）
 *   favorites?: () => Set<string>,
 *   hasGeometry?: (partId) => boolean,      // 这件是否有真实几何路径（pack/embedded/按件资产清单）
 *   editableParts?: Set<string>|string[]|{kept:string[]},  // 权威「可添加」清单（catalog/editable-parts.json）
 *   showAll?: boolean,                      // 初值：是否显示不可添加的件（默认 false）
 * }
 */
export function createCatalogIndex({
  cat, usage = () => ({}), favorites = () => new Set(),
  hasGeometry = null, editableParts = null, showAll: showAllInit = false,
}) {
  /** 轻量行（只含纯字段映射）。 */
  let rows = null;
  let rowsKey = '';
  /**
   * partId → row 的 O(1) 索引，与 `rows` 同步重建。
   *
   * 之前 `getDetail()` 用 `for (const r of all)` 线性找行（4605 行/次），而待选条的
   * 每张卡都要读零件名（`itemLabel` → `getDetail`）：一次 trayChanged 就是
   * 「卡数 × 4605」次比较。索引把这一步降到一次 Map 查询。
   */
  let rowById = null;

  /**
   * 连接器统计缓存：partId → { total, counts, error }。
   *
   * 与 rows 分开失效：统计是「目录 + 核心连接器算法」的纯函数，
   * 常用计数/收藏变化只影响 serial/favorite，不需要重算统计。
   */
  const statsCache = new Map();
  /** 能力缓存：partId → { capability, reason }（同源于 classifyCapability）。 */
  const capCache = new Map();
  /** prepareSlice 的固定顺序（按编号），与 list() 默认顺序一致。 */
  let prepareOrder = null;

  /**
   * 「可添加」派生口径（本轮新增）。
   *
   *   可添加 = 有连接器（partConnectors 的 studs+receptors > 0）**且** 有真实几何路径
   *            （内嵌烘焙 / 精选包 / 按件资产清单里有这件）
   *
   * 为什么要有它：全库 4609 件里有一批件既没有接口也没官方几何——放进编辑器只有两种结局：
   * 摆上去扣不住任何东西，或者屏幕上是个和真件不像的方块。默认把它们藏起来，
   * 但**保留一个开关**（默认关闭）显示全部，需要查看/核查时仍然看得到整库。
   *
   * 两条实现路径（优先级从高到低）：
   *   1. `editableParts`（构建期内联的 catalog/editable-parts.json）：O(1) 查表，
   *      清单本身就是「有连接器且非别名重复」的权威结论，不必再逐件跑 partConnectors；
   *   2. 没有清单时按 `statsOf(partId).total > 0` 现算（4609 件约几百毫秒，
   *      只在没有清单的老构建里发生一次，结果进 addableCache）。
   */
  const geomPathOf = typeof hasGeometry === 'function' ? hasGeometry : defaultGeomPath();
  const editableSet = normalizeEditable(editableParts !== null && editableParts !== undefined
    ? editableParts
    : (typeof window !== 'undefined' ? window.__EDITABLE_PARTS__ : null));
  /** 没有几何清单/查询函数时**不做**可添加过滤：宁可显示全库，也不能把全库判成不可添加。 */
  const filteringReady = Boolean(geomPathOf);
  const addableCache = new Map();
  let showAll = Boolean(showAllInit);

  function addableOf(partId) {
    const id = String(partId ?? '');
    if (!filteringReady) return true;
    const hit = addableCache.get(id);
    if (hit !== undefined) return hit;
    let ok = false;
    try {
      ok = connectorsPositive(id) && Boolean(geomPathOf(id));
    } catch { ok = false; }
    addableCache.set(id, ok);
    return ok;
  }

  function connectorsPositive(partId) {
    if (editableSet) return editableSet.has(String(partId));
    return statsOf(partId).total > 0;
  }

  /** 当前是否参与「只列可添加」的过滤（开关打开时不过滤）。 */
  const isAddableFilterOn = (q) => filteringReady && !showAll && !(q && q.all === true);

  /** 一组行里可添加的有几件（过滤提示用）。 */
  function countAddable(rows) {
    let n = 0;
    for (const r of rows) if (addableOf(r.partId)) n += 1;
    return n;
  }

  /**
   * 可添加派生统计（诊断 / 「显示全部」开关旁的一句说明用）。
   * @param {{q?:object}} [opts] 可选：带上当前筛选条件，给出「如果关掉过滤会有多少件」
   */
  function addableStats() {
    const all = ensure();
    let addable = 0;
    for (const r of all) if (addableOf(r.partId)) addable += 1;
    return {
      total: all.length,
      addable,
      hidden: all.length - addable,
      filtering: Boolean(filteringReady) && !showAll,
      showAll,
      geometryPathAvailable: Boolean(filteringReady),
      editableList: editableSet ? editableSet.size : null,
      derivesConnectorsOnTheFly: !editableSet && Boolean(filteringReady),
    };
  }

  /**
   * 连接器统计（记忆化）。
   * core 用内部名（`top`/`side` 都是顶/侧凸点），详情页按契约类型展示；
   * 这里就做这一步归一，避免详情页把「顶凸点」显示成 0 而 connectorCount 却有值。
   */
  function statsOf(partId) {
    const hit = statsCache.get(partId);
    if (hit !== undefined) return hit;
    const def = cat.parts[partId];
    let out;
    if (!def) {
      out = { total: 0, counts: {}, error: '目录里没有这个零件' };
    } else {
      const probe = { id: '_probe', part: partId, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
      try {
        const conn = partConnectors(probe, def);
        const counts = {};
        const bump = (kind) => {
          const k = kind === 'top' ? 'stud' : kind === 'side' ? 'side' : kind;
          counts[k] = (counts[k] || 0) + 1;
        };
        for (const s of conn.studs) bump(s.kind);
        for (const r of conn.receptors) bump(r.kind);
        out = { total: conn.studs.length + conn.receptors.length, counts, error: null };
      } catch (e) {
        out = { total: 0, counts: {}, error: e.message };
      }
    }
    statsCache.set(partId, out);
    return out;
  }

  /** 能力（记忆化，判据只来自 classifyCapability，不按品类猜）。 */
  function capabilityOf(partId) {
    const hit = capCache.get(partId);
    if (hit !== undefined) return hit;
    const def = cat.parts[partId];
    const out = classifyCapability(def, statsOf(partId));
    capCache.set(partId, out);
    return out;
  }

  /**
   * 一行的只读视图：轻量字段是**自有属性**，四个统计字段是原型 getter。
   *
   * 为什么不用逐对象 Object.defineProperty（那样行为最直白）：
   * 实测 4605 行 × 4 个 defineProperty = 22–23ms，正好吃掉轻量行的全部收益；
   * 原型 getter 是 4.2ms（out/fix6-20261030/b-library/probe/lazy-field-cost.mjs）。
   * 读取方（库卡、详情、属性栏、BOM、测试）都是 row.capability 这种读法，完全透明；
   * 需要展开/序列化时走 toJSON，形状与旧实现一致。
   */
  const ROW_PROTO = {
    /**
     * 是否「可添加」：有连接器 且 有真实几何路径（见 addableOf 的注释）。
     * 做成原型 getter 是为了让「只在需要时才算」这件事对读取方透明：
     * 卡片/详情/筛选读到的都是普通布尔值。
     */
    get addable() { return addableOf(this.partId); },
    get connectorCount() { return statsOf(this.partId).total; },
    get connectorTypes() { return statsOf(this.partId).counts; },
    get capability() { return capabilityOf(this.partId).capability; },
    get capabilityReason() { return capabilityOf(this.partId).reason; },
    /** 展开/JSON 序列化时把四个统计字段算出来（与旧实现的普通字段形状一致）。 */
    toJSON() {
      return {
        partId: this.partId,
        name: this.name,
        nameZh: this.nameZh,
        size: this.size,
        h: this.h,
        kind: this.kind,
        category: this.category,
        uiCategory: this.uiCategory,
        uiSubcategory: this.uiSubcategory,
        addable: this.addable,
        connectorCount: this.connectorCount,
        connectorTypes: this.connectorTypes,
        capability: this.capability,
        capabilityReason: this.capabilityReason,
        serial: this.serial,
        favorite: this.favorite,
        _num: this._num,
      };
    },
  };

  /** 建轻量行。**只做字段映射**，绝不在这里算连接器。 */
  function makeRow(partId, def) {
    const subs = subcategoriesOf(def);
    const row = Object.create(ROW_PROTO);
    row.partId = partId;
    row.name = def.name || partId;
    row.nameZh = def.zh || '';
    row.size = Array.isArray(def.size) ? [def.size[0], def.size[1]] : [1, 1];
    row.h = def.h ?? 1;
    row.kind = def.kind || 'other';
    row.category = def.category || 'other';
    row.uiCategory = uiCategoryOf(def);
    // 子分类至多一个（词表按「先具体后宽泛」排序，subcategoriesOf 只返回最具体的一档）；
    // 没有子类时是空数组，不造空数据。
    row.uiSubcategory = subs.length ? subs[0].id : null;
    // 编号排序：纯数字与字母数字混排都要稳定，用「数值优先、再字典序」
    row._num = numericPrefix(partId);
    const starterIdx = STARTER_RANK.get(partId);
    row._starterRank = starterIdx !== undefined
      ? starterIdx
      : (def.checked && def.zh ? 1000 : def.zh ? 2000 : 3000);
    return row;
  }

  function build() {
    const use = usage() || {};
    const fav = favorites() || new Set();
    const list = [];
    for (const [partId, def] of Object.entries(cat.parts)) {
      const row = makeRow(partId, def);
      row.serial = Number(use[partId]) || 0;
      row.favorite = fav.has(partId);
      list.push(row);
    }
    return list;
  }

  function ensure() {
    const use = usage() || {}, fav = favorites() || new Set();
    const key = [Object.keys(use).length, Object.values(use).reduce((a, b) => a + (Number(b) || 0), 0), fav.size, Object.keys(cat.parts).length].join('|');
    if (rows && key === rowsKey) return rows;
    rowsKey = key;
    rows = build();
    rowById = new Map();
    for (const r of rows) rowById.set(String(r.partId), r);
    return rows;
  }

  /** 单件行对象的 O(1) 查询（找不到返回 null；不触发连接器统计）。 */
  function entryOf(partId) {
    if (partId === null || partId === undefined) return null;
    ensure();
    return (rowById && rowById.get(String(partId))) || null;
  }

  const sortRows = (list, sort) => {
    const out = list.slice();
    if (sort === 'usage') {
      // 常用：先按添加次数降序，其次经典常用基础件优先，再用编号稳定兜底
      out.sort((a, b) => (b.serial - a.serial) || (a._starterRank - b._starterRank) || cmpId(a, b));
    } else {
      out.sort(cmpId);
    }
    return out;
  };

  function list() { return sortRows(ensure(), 'id'); }

  /**
   * 筛选。
   * @param {object} q {
   *   q?: string, category?: string, subcategory?: string|null,
   *   capability?: 'all'|'assemble'|'display'|'unverified', sort?: 'usage'|'id',
   *   recent?: () => string[]   // 「最近使用」快捷入口的零件 id 顺序（可选）
   * }
   * @returns {{ items, total, complete, capped }}
   *
   * 快捷入口（favorite / recent）与物理分类走同一条过滤路径，但**互不相同源**：
   * 物理分类只看 uiCategory，快捷入口只看收藏/最近记录，因此二者不会互相污染计数。
   *
   * 注意：带 capability 筛选时会读到每行的能力，等于把 4605 件的连接器统计算一遍
   *（实测浏览器内 ~240ms）。调用方要么接受这一次同步成本（旧行为），
   * 要么先用 prepareSlice() 分片补齐（库的「能力筛选」走后者，见 library/）。
   */
  function filter(q = {}) {
    const all = ensure();
    const text = String(q.q ?? q.query ?? q.text ?? '').trim();
    const category = q.category && q.category !== 'all' ? q.category : null;
    const capability = q.capability && q.capability !== 'all' ? q.capability : null;
    const subcategory = q.subcategory && q.subcategory !== 'all' ? q.subcategory : null;
    let items = all;

    /**
     * 「只列可添加」的默认过滤（本轮新增）。
     *
     * 位置刻意放在最前：它是最便宜的一层（addableCache 命中后就是一次 Map 查询），
     * 先砍掉一半以上候选，后面的分类/子类/搜索都少做活。
     * 关闭开关（setShowAll(true)）或显式传 `{all:true}` 时不做这层。
     */
    if (isAddableFilterOn(q)) items = items.filter((r) => r.addable);

    if (category === 'favorite') items = items.filter((r) => r.favorite);
    else if (category === 'recent') {
      const order = typeof q.recent === 'function' ? (q.recent() || []) : [];
      const rank = new Map(order.map((id, i) => [String(id), i]));
      items = items.filter((r) => rank.has(r.partId));
      items = items.slice().sort((a, b) => rank.get(a.partId) - rank.get(b.partId));
    } else if (category) items = items.filter((r) => r.uiCategory === category);

    // 子分类只在物理分类下有效：与主分类是 AND，因此「子类之和 ≤ 主分类数量」恒成立
    if (subcategory) items = items.filter((r) => r.uiSubcategory === subcategory);

    if (capability) items = items.filter((r) => r.capability === capability);

    if (text) {
      items = items.filter((r) => matchesItemQuery(r, text));
    }
    const sorted = sortRows(items, q.sort || 'id');
    return {
      items: sorted,
      total: sorted.length,
      complete: true,
      /** 本次是否被「只列可添加」过滤过（UI 用它决定要不要提示「还有 N 件被隐藏」） */
      addableFiltered: isAddableFilterOn(q),
      /**
       * 关掉过滤会有多少件（只在真的过滤过时才算）。
       * 兜底口径（没有 editable-parts 清单、要逐件跑 partConnectors）下不算这一项：
       * 每次搜索都全量统计连接器是 240ms 级的活，不能压在输入框上。
       */
      hiddenByAddable: isAddableFilterOn(q) ? (editableSet ? all.length - countAddable(all) : null) : 0,
    };
  }

  /** 详情页数据：接口分类型统计 + 能力原因 + 来源。未知一律写「尚未核实」，不猜。 */
  function getDetail(partId) {
    const def = cat.parts[partId];
    if (!def) return null;
    const row = entryOf(partId);
    const stats = statsOf(partId);
    const cap = capabilityOf(partId);
    const byType = CONNECTOR_TYPE_ORDER
      .map((t) => ({ type: t, count: stats.counts[t] || 0 }))
      .filter((x) => x.count > 0);
    return {
      entry: row,
      connectorTypes: byType,
      connectorCount: stats.total,
      capability: cap.capability,
      capabilityReason: cap.reason,
      source: {
        curated: Boolean(def.checked),
        checked: Boolean(def.checked),
        note: def.note || '',
        ldraw: Boolean(cat.parts[partId]?.auto) || undefined,
      },
      hinge: def.hinge || null,
      unknown: stats.error ? { connectorError: stats.error } : null,
    };
  }

  /**
   * 分类计数（与 filter 同源：都读 row.uiCategory / row.uiSubcategory）。
   *
   * 返回结构：物理分类（含 all）**连续在前**，快捷入口（favorite / recent）**在后**并标
   * shortcut: true。调用方（library-dialog）据此把快捷入口放到独立区域，
   * 测试也据此断言「物理分类数量之和 == 总数」，不会把收藏算成第 13 个物理分类。
   *
   * 只读轻量字段，**不触发任何连接器统计**。
   */
  function categories({ recent = null, all: showEverything = false } = {}) {
    const raw = ensure();
    /**
     * 分类计数必须与列表**同源**：列表默认只列可添加的件，计数却按全库算的话，
     * 「分类显示 380 件、点进去只有 41 件」会立刻变成新的「数字不可信」缺陷。
     * 关掉开关（setShowAll(true)）或显式 all:true 时两边一起放开。
     */
    const applyFilter = filteringReady && !showAll && !showEverything;
    const all = applyFilter ? raw.filter((r) => r.addable) : raw;
    const counts = new Map();
    const subCounts = new Map();   // category/sub → count
    let favCount = 0;
    const recentSet = new Set(typeof recent === 'function' ? (recent() || []).map(String) : []);
    let recentCount = 0;
    for (const r of all) {
      counts.set(r.uiCategory, (counts.get(r.uiCategory) || 0) + 1);
      if (r.uiSubcategory) {
        const key = r.uiCategory + '/' + r.uiSubcategory;
        subCounts.set(key, (subCounts.get(key) || 0) + 1);
      }
      if (r.favorite) favCount += 1;
      if (recentSet.has(r.partId)) recentCount += 1;
    }
    const physical = UI_CATEGORIES.map((c) => {
      const vocab = subcategoryVocabulary(c.id);
      const subs = vocab
        .map((s) => ({ id: s.id, label: s.label, count: subCounts.get(c.id + '/' + s.id) || 0 }))
        // 不造空数据：目录里没有零件落在该子类时，这个子类不出现
        .filter((s) => s.count > 0);
      return {
        id: c.id,
        label: c.label,
        count: c.id === 'all' ? all.length : (counts.get(c.id) || 0),
        shortcut: false,
        subcategories: subs,
      };
    });
    // 不造空数据：计数为 0 的快捷入口（没有收藏 / 还没用过任何件）不出现，
    // 否则用户会看到一个恒为 0、点进去必然空态的「死入口」。
    const shortcuts = UI_SHORTCUTS
      .map((s) => ({
        id: s.id,
        label: s.label,
        count: s.id === 'favorite' ? favCount : recentCount,
        shortcut: true,
        subcategories: [],
      }))
      .filter((s) => s.count > 0);
    return [...physical, ...shortcuts];
  }

  /**
   * **分片**补齐还没算过连接器统计的行。
   *
   * 约定（与调用方的分工）：
   *   · 本函数一次只做**有界**的同步工作（最多约 budgetMs 毫秒），做完立刻返回；
   *   · **让出主线程是调用方的责任**：调用方必须用能真正让出绘制的让出
   *     （requestAnimationFrame / setTimeout 宏任务），不得用微任务链——
   *     本函数不返回 Promise，也就没法偷偷用微任务糊弄；
   *   · 随时可停：调用方停止调用即可，不会留下定时器或半成品（每一行要么没算、要么算完）；
   *   · 顺序固定（按编号），保证「同样预算下补的是同一批」，便于复现。
   *
   * @param {{budgetMs?:number, limit?:number}} [opts]
   * @returns {{done:boolean, computed:number, remaining:number, total:number, elapsedMs:number}}
   */
  function prepareSlice({ budgetMs = 6, limit = Infinity } = {}) {
    const all = ensure();
    const total = all.length;
    const budget = Math.max(0.5, Number(budgetMs) || 6);
    const cap = Number.isFinite(Number(limit)) ? Math.max(1, Math.trunc(Number(limit))) : Infinity;
    const t0 = now();
    let computed = 0;
    // 固定顺序：按编号（与列表默认顺序一致），这样「补齐到哪」是确定的
    if (!prepareOrder || prepareOrder.length !== total) prepareOrder = sortRows(all, 'id');
    for (let i = 0; i < prepareOrder.length; i += 1) {
      const row = prepareOrder[i];
      if (statsCache.has(row.partId)) continue;
      statsOf(row.partId);
      computed += 1;
      if (computed >= cap) break;
      if (now() - t0 >= budget) break;
    }
    const remaining = Math.max(0, prepareOrder.length - statsCache.size);
    return { done: remaining <= 0, computed, remaining, total, elapsedMs: +(now() - t0).toFixed(2) };
  }

  /** 进度：已算过连接器统计的条目数 / 总数（给「计算中」提示与自测用）。 */
  function statsProgress() {
    const total = ensure().length;
    return { computed: statsCache.size, total, remaining: Math.max(0, total - statsCache.size) };
  }

  /** 供后续「常用」计数累加；只改内存索引的脏标记，持久化由调用方负责。 */
  function invalidate() {
    rows = null;
    rowsKey = '';
    rowById = null;
    prepareOrder = null;
    // 目录内容可能变了（换模型/重建目录）：统计与能力缓存一并失效，
    // 绝不让旧结果穿过一次目录更新活到下一次查询。
    statsCache.clear();
    capCache.clear();
    // 可添加结论依赖「目录 + 几何清单 + 可添加表」，三者任一变化都必须重算
    addableCache.clear();
  }

  return {
    list, filter, getDetail, categories, invalidate,
    /** 单件行对象的 O(1) 查询（不触发连接器统计；找不到返回 null）。 */
    entryOf,
    prepareSlice, statsProgress,
    /** 单件「可添加」结论（与列表同一条判据，不另算一套）。 */
    addableOf,
    /** 「显示全部」开关：默认关闭（只列可添加）。 */
    setShowAll(on) {
      const next = Boolean(on);
      if (next === showAll) return showAll;
      showAll = next;
      return showAll;
    },
    get showAll() { return showAll; },
    addableStats,
    /** 某一分类下的子分类及计数（只列确有数据的；无子类返回 []）。 */
    subcategoriesOf(categoryId) {
      const row = categories().find((c) => c.id === categoryId);
      return row ? row.subcategories : [];
    },
    get size() { return ensure().length; },
    /** 自测/诊断：这个 partId 的连接器统计是否已经算过（不触发计算）。 */
    statsReady(partId) { return statsCache.has(String(partId)); },
  };
}

/**
 * 默认的真实几何路径判据（**只在主会话没有注入 hasGeometry 时**使用）。
 *
 * 依次看三处运行期事实：
 *   · `window.__GEOM_ASSETS__.parts`（构建期内联的按件几何清单）
 *   · `window.__LDRAW_GEOM__.data`（模型内嵌烘焙，键是 `part|color`）
 *   · `window.__LDRAW_PACK__.curatedParts`（精选包覆盖的件号）
 * 三处都没有（例如 Node 测试里没有 window）就返回 null —— 表示「不知道」，
 * 此时**不做可添加过滤**，保持旧行为。绝不因为「查不到」就把全库判成不可添加。
 */
function defaultGeomPath() {
  const g = typeof window !== 'undefined' ? window : null;
  if (!g) return null;
  const assets = g.__GEOM_ASSETS__ && g.__GEOM_ASSETS__.parts && typeof g.__GEOM_ASSETS__.parts === 'object'
    ? g.__GEOM_ASSETS__.parts
    : null;
  const embedded = g.__LDRAW_GEOM__ && g.__LDRAW_GEOM__.data && typeof g.__LDRAW_GEOM__.data === 'object'
    ? g.__LDRAW_GEOM__.data
    : null;
  const packCurated = g.__LDRAW_PACK__ && Array.isArray(g.__LDRAW_PACK__.curatedParts)
    ? new Set(g.__LDRAW_PACK__.curatedParts.map(String))
    : null;
  if (!assets && !embedded && !packCurated) return null;
  const embeddedCache = new Map();
  const embeddedHas = (id) => {
    if (!embedded) return false;
    if (embeddedCache.has(id)) return embeddedCache.get(id);
    let hit = false;
    for (const key of Object.keys(embedded)) {
      if (key.split('|')[0] === id) { hit = true; break; }
    }
    embeddedCache.set(id, hit);
    return hit;
  };
  return (partId) => {
    const id = String(partId ?? '');
    if (!id) return false;
    if (assets && Object.prototype.hasOwnProperty.call(assets, id)) return true;
    if (packCurated && packCurated.has(id)) return true;
    return embeddedHas(id);
  };
}

/** 可添加清单归一成 Set（接受 {kept:[...]} / 数组 / Set；无法识别时返回 null）。 */
function normalizeEditable(raw) {
  if (!raw) return null;
  const list = raw instanceof Set ? [...raw]
    : Array.isArray(raw) ? raw
    : Array.isArray(raw.kept) ? raw.kept
    : null;
  if (!list || !list.length) return null;
  return new Set(list.map(String));
}

function numericPrefix(id) {
  const s = String(id);
  let end = 0;
  while (end < s.length && s.charCodeAt(end) >= 48 && s.charCodeAt(end) <= 57) end += 1;
  return end ? Number(s.slice(0, end)) : Number.POSITIVE_INFINITY;
}
function cmpId(a, b) {
  if (a._num !== b._num) return a._num - b._num;
  const x = String(a.partId), y = String(b.partId);
  return x < y ? -1 : x > y ? 1 : 0;
}

export {
  parseDimensionQuery, matchesSingleToken, matchesItemQuery,
  CAPABILITY, r6,
};


