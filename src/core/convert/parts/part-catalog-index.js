/**
 * @fileoverview 目录能力索引（B1.1）。
 *
 * 把 `catalog.parts`（合并目录：`parts-ldraw.json` + `parts.json`）压成一张
 * **按 (kind, h) 分桶、按归一化形状 (min,max) 建键**的廉价索引，供零件级拟合器
 * 在「这一层要铺什么形状」时 O(1) 取候选。
 *
 * 设计约束（来自计划 §7 与 §8 Task B1.1）：
 *   · 只读 `kind` / `size` / `h` 三个字段——**不碰 `partBoxes`**（索引必须廉价，
 *     拟合期会按形状反复查询）。
 *   · 形状键做 `[min, max]` 归一：同一件在 `rot 0` 与 `rot 90` 下必须命中同一个桶
 *     （`lookup({w:4,d:1})` 与 `lookup({w:1,d:4})` 返回同一批件号）。
 *   · **BOM 是硬过滤**：库存里没有的件号一律从候选里剔除，返回 `[]` 而不是静默回退到
 *     无 BOM 模式——§2.8 实测的「BOM 之外漏出 3002/3040b/3021」正是静默回退的产物。
 *   · 排序确定性：面积大者优先，其次件号字典序（同一形状多件号时再按「精选目录优先 →
 *     无字母后缀 → 数值最小」挑规范件）。
 *
 * 本模块是纯函数、零 I/O。
 */

/** 矩形实体家族：可以用 `at` + `rot` 在凸点网格上直接铺砌的件（barplate/clip 仅在 BOM 外侧净空校验通过时使用）。 */
export const GRID_FAMILIES = Object.freeze(['brick', 'plate', 'tile', 'round', 'slope', 'cslope', 'ridge', 'jumper', 'snot', 'wedge', 'barplate', 'clip']);

/**
 * 规范件号表：同一 `(kind, h, 归一化形状)` 在合并目录里常有十几二十个件号
 * （`brick|3|2x4` 实测 29 个：`3001 / 5842 / 3001b / u8004a …`）。
 * 无 BOM 时拟合器必须只发**一个**规范件号，否则会随机发出 `u8004a` 这类冷门件，
 * Part F1 直接归零。
 *
 * 这张表是**目录层面的规范挑选**（与 `visual-hull.js` 里既有的 `BRICK_CANDIDATES_A`
 * 同性质），不是任何具体模型的零件清单：它只声明「砖 2×4 的规范件是 3001」，
 * 与模型长什么样无关。表里没有的形状走 `canonicalIdFor` 的通用兜底规则。
 */
export const CANONICAL_BY_SHAPE = Object.freeze({
  'brick|3|1x1': '3005',
  'brick|3|1x2': '3004',
  'brick|3|1x3': '3622',
  'brick|3|1x4': '3010',
  'brick|3|1x6': '3009',
  'brick|3|1x8': '3008',
  'brick|3|2x2': '3003',
  'brick|3|2x3': '3002',
  'brick|3|2x4': '3001',
  'brick|3|2x6': '2456',
  'brick|3|2x8': '3007',
  'plate|1|1x1': '3024',
  'plate|1|1x2': '3023',
  'plate|1|1x3': '3623',
  'plate|1|1x4': '3710',
  'plate|1|1x6': '3666',
  'plate|1|1x8': '3460',
  'plate|1|2x2': '3022',
  'plate|1|2x3': '3021',
  'plate|1|2x4': '3020',
  'plate|1|2x6': '3795',
  'plate|1|2x8': '3034',
  'plate|1|4x4': '3031',
  'plate|1|4x6': '3032',
  'plate|1|4x8': '3035',
  'plate|1|6x6': '3958',
  'plate|1|6x8': '3036',
  'plate|1|8x8': '41539',
  'round|3|1x1': '3062b',
  'round|3|2x2': '3941',
  'round|1|1x1': '4073',
  'round|1|2x2': '4032',
  'tile|1|1x1': '3070b',
  'tile|1|1x2': '3069b',
  'tile|1|1x3': '63864',
  'tile|1|1x4': '2431',
  'tile|1|1x6': '6636',
  'tile|1|1x8': '4162',
  'tile|1|2x2': '3068b',
  'tile|1|2x3': '26603',
  'tile|1|2x4': '87079',
  'slope|3|1x2': '3040b',
  'slope|3|1x3': '4286',
  'slope|3|1x4': '60477',
  'slope|3|2x2': '3039',
  'slope|3|2x3': '3038',
  'slope|3|2x4': '3037',
  'cslope|2|1x2': '11477',
  'cslope|2|2x2': '15068',
  'ridge|3|2x2': '3043',
  'ridge|3|4x2': '3041',
  'jumper|1|1x2': '15573',
  'barplate|1|1x2': '48336',
  'clip|1|1x2': '63868',
  'tile|1|1x2': '3069b',
  'tile|1|2x2': '3068b',
  'wedge|1|2x4': '41769',
  'snot|2|2x2': '99206',
  'snot|3|1x1': '87087',
  'snot|3|1x2': '11211',
  'snot|5|1x2': '22885',
});

/** 目录里可能出现的「同一形状的多个件号」里，哪些是精选目录（`catalog/parts.json`）的件。 */
function isPreferredId(id, preferred) {
  return preferred instanceof Set ? preferred.has(id) : false;
}

/** 纯数字件号（`3001`）优先于带字母后缀的变体（`3001b` / `u8004a`）。 */
function idRank(id) {
  const m = /^(\d+)([a-z]*)$/i.exec(String(id));
  if (!m) return { hasSuffix: 1, num: Number.MAX_SAFE_INTEGER, id: String(id) };
  return { hasSuffix: m[2] ? 1 : 0, num: Number(m[1]), id: String(id) };
}

function compareIdsCanonical(a, b, preferred) {
  const pa = isPreferredId(a, preferred) ? 0 : 1;
  const pb = isPreferredId(b, preferred) ? 0 : 1;
  if (pa !== pb) return pa - pb;
  const ra = idRank(a);
  const rb = idRank(b);
  if (ra.hasSuffix !== rb.hasSuffix) return ra.hasSuffix - rb.hasSuffix;
  if (ra.num !== rb.num) return ra.num - rb.num;
  return ra.id.localeCompare(rb.id);
}

/** 面积大者优先，其次件号字典序（确定性）。 */
function compareByAreaThenId(a, b) {
  if (b.area !== a.area) return b.area - a.area;
  return String(a.id).localeCompare(String(b.id));
}

function shapeKeyOf(w, d) {
  const a = Math.min(Math.round(Number(w)), Math.round(Number(d)));
  const b = Math.max(Math.round(Number(w)), Math.round(Number(d)));
  return `${a},${b}`;
}

/**
 * 目录中的连接器字段来自精选目录和 LDraw 合并目录，字段并不完全统一。
 * 在索引层归一成稳定的能力标签，拟合器据此筛选候选，避免把连接器能力编码
 * 到任何具体模型或件号清单里。
 */
function deriveCapabilities(def, kind) {
  const sideFaces = Array.isArray(def.sideFaces) ? def.sideFaces.filter((v) => typeof v === 'string') : [];
  const sideStuds = sideFaces.length > 0 || Array.isArray(def.sideRows);
  const bars = kind === 'barplate'
    || Array.isArray(def.bars)
    || Array.isArray(def.handles)
    || def.bar === true
    || def.handle === true;
  const clips = kind === 'clip'
    || Array.isArray(def.clips)
    || def.clip === true
    || def.endClip === true;
  const wedge = kind === 'wedge' || typeof def.chiralPair === 'string' || typeof def.side === 'string';
  const tile = kind === 'tile';
  const jumper = kind === 'jumper' || Array.isArray(def.centerStuds);
  const antistuds = Array.isArray(def.antistudCells) || def.antistuds === true;
  const studs = Array.isArray(def.studCells) || Array.isArray(def.centerStuds);
  return Object.freeze({
    sideStuds,
    sideFaces: Object.freeze(sideFaces.slice()),
    bars,
    clips,
    wedge,
    tile,
    jumper,
    antistuds,
    studs,
    chiral: typeof def.chiralPair === 'string' || typeof def.side === 'string',
    chiralPair: def.chiralPair ? String(def.chiralPair) : null,
  });
}

/** 目录字段的公开能力名，供无 BOM 候选入口和诊断使用。 */
export const CATALOG_CAPABILITIES = Object.freeze([
  'sideStuds', 'bars', 'clips', 'wedge', 'tile', 'jumper', 'antistuds', 'studs', 'chiral',
]);

/**
 * 根据能力标签做确定性过滤。`required` 中的标签全部满足才返回，未知标签返回空表。
 * 该查询只读索引，不改变 `lookup` / `family` 的既有语义。
 */
function matchesCapabilities(entry, required) {
  if (!required || typeof required !== 'object') return true;
  const caps = entry.capabilities || {};
  for (const [key, value] of Object.entries(required)) {
    if (!CATALOG_CAPABILITIES.includes(key)) continue;
    if (Boolean(caps[key]) !== Boolean(value)) return false;
  }
  return true;
}

/**
 * 读出目录定义的 `(kind, h, sx, sz)`；形状不合法时返回 null（不猜尺寸）。
 * `h` 缺省按 3（与 `visual-hull.js` 的 `partRect` 同口径）。
 */
export function readPartShape(id, def) {
  if (!def || typeof def !== 'object') return null;
  const kind = String(def.kind || '').trim().toLowerCase();
  if (!kind) return null;
  const size = Array.isArray(def.size) ? def.size : null;
  if (!size || size.length < 2) return null;
  const sx = Math.round(Number(size[0]));
  const sz = Math.round(Number(size[1]));
  if (!(Number.isFinite(sx) && Number.isFinite(sz) && sx > 0 && sz > 0)) return null;
  const hRaw = Number(def.h);
  const h = Number.isFinite(hRaw) && hRaw > 0 ? Math.round(hRaw) : 3;
  return {
    id: String(id),
    kind,
    h,
    sx,
    sz,
    a: Math.min(sx, sz),
    b: Math.max(sx, sz),
    area: sx * sz,
    shapeKey: shapeKeyOf(sx, sz),
    bucketKey: `${kind}|${h}`,
    fullKey: `${kind}|${h}|${Math.min(sx, sz)}x${Math.max(sx, sz)}`,
    name: def.name || '',
    capabilities: deriveCapabilities(def, kind),
  };
}

/**
 * 构建目录索引。
 *
 * @param {object} catalog  `{ parts: { [id]: def } }` 或直接是 `{ [id]: def }`
 * @param {object} [opts]
 * @param {Set<string>|string[]} [opts.preferred] 精选目录件号（规范件挑选时优先）
 * @returns {object} 索引对象（见下方方法）
 */
export function buildCatalogIndex(catalog, opts = {}) {
  const parts = (catalog && typeof catalog === 'object' && catalog.parts && typeof catalog.parts === 'object')
    ? catalog.parts
    : (catalog && typeof catalog === 'object' ? catalog : {});
  const preferred = opts.preferred instanceof Set
    ? opts.preferred
    : (Array.isArray(opts.preferred) ? new Set(opts.preferred.map(String)) : new Set());

  /** @type {Map<string, object>} id -> entry */
  const entries = new Map();
  /** @type {Map<string, Map<string, string[]>>} bucketKey -> shapeKey -> ids */
  const buckets = new Map();

  for (const id of Object.keys(parts).sort()) {
    const entry = readPartShape(id, parts[id]);
    if (!entry) continue;
    entries.set(entry.id, entry);
    let bucket = buckets.get(entry.bucketKey);
    if (!bucket) { bucket = new Map(); buckets.set(entry.bucketKey, bucket); }
    const list = bucket.get(entry.shapeKey);
    if (list) list.push(entry.id);
    else bucket.set(entry.shapeKey, [entry.id]);
  }
  for (const bucket of buckets.values()) {
    for (const [key, list] of bucket.entries()) {
      bucket.set(key, list.slice().sort((a, b) => compareIdsCanonical(a, b, preferred)));
    }
  }

  /**
   * 精确形状查询：返回该 `(kind, h, w×d)` 的**全部**件号（朝向无关）。
   * 未知形状返回 `[]`（不猜、不回退）。
   */
  const lookup = ({ kind, h = 3, w, d } = {}) => {
    const bucketKey = `${String(kind || '').trim().toLowerCase()}|${Math.round(Number(h) || 3)}`;
    const bucket = buckets.get(bucketKey);
    if (!bucket) return [];
    const wn = Math.round(Number(w));
    const dn = Math.round(Number(d));
    if (!(wn > 0 && dn > 0)) return [];
    const list = bucket.get(shapeKeyOf(wn, dn));
    return list ? list.slice() : [];
  };

  /** 该 `(kind, h)` 家族下的全部形状条目（面积降序、件号升序）。 */
  const family = (kind, h = 3) => {
    const bucketKey = `${String(kind || '').trim().toLowerCase()}|${Math.round(Number(h) || 3)}`;
    const bucket = buckets.get(bucketKey);
    if (!bucket) return [];
    const out = [];
    for (const list of bucket.values()) {
      for (const id of list) out.push(entries.get(id));
    }
    return out.sort(compareByAreaThenId);
  };

  /**
   * 该家族下**每个形状只留一个规范件**的候选表（铺砌用）。
   *
   * `preferredOnly` 是「有精选目录时只发精选件」的约束，**不是**「没有精选目录时一律返回空」：
   * 调用方（`fitPartsAccurate(grid, { catalog })` 的纯目录调用）常常不传 `preferredIds`，
   * 旧实现会因此把每个家族都过滤成空表，铺砌器一件候选也拿不到 → 非空输入直接产出
   * `parts: []`（`hardGate.reasons: ['empty-model', 'not-single-component']`）。
   * 修法是把「无精选目录」当成「不设白名单」，退回该形状桶的完整件号表。
   */
  const canonicalFamily = (kind, h = 3, { preferredOnly = false } = {}) => {
    const bucketKey = `${String(kind || '').trim().toLowerCase()}|${Math.round(Number(h) || 3)}`;
    const bucket = buckets.get(bucketKey);
    if (!bucket) return [];
    const out = [];
    const whitelist = preferredOnly && preferred.size > 0;
    for (const [shapeKey, list] of bucket.entries()) {
      const usable = whitelist ? list.filter((id) => isPreferredId(id, preferred)) : list;
      if (usable.length === 0) continue;
      const canonicalId = canonicalIdFor(usable, preferred, `${bucketKey}|${shapeKey.replace(',', 'x')}`);
      const entry = entries.get(canonicalId);
      if (entry) out.push(entry);
    }
    return out.sort(compareByAreaThenId);
  };

  /** 该 `(kind, h)` 家族里满足连接器/形态能力的条目，仍按面积和件号确定性排序。 */
  const capabilityFamily = (kind, h = 3, required = {}) => family(kind, h).filter((entry) => matchesCapabilities(entry, required));

  return {
    size: entries.size,
    entries,
    preferred,
    lookup,
    family,
    capabilityFamily,
    canonicalFamily,
    get: (id) => entries.get(String(id)) || null,
    has: (id) => entries.has(String(id)),
    bucketKeys: () => [...buckets.keys()].sort(),
  };
}

/**
 * 从同一形状的件号列表里挑规范件：
 *   1) `CANONICAL_BY_SHAPE` 显式表命中且在列表里 → 用它；
 *   2) 否则：精选目录优先 → 无字母后缀优先 → 数值最小 → 字典序。
 */
export function canonicalIdFor(ids, preferred = new Set(), fullKey = null) {
  const list = Array.isArray(ids) ? ids.map(String) : [];
  if (list.length === 0) return null;
  if (fullKey && CANONICAL_BY_SHAPE[fullKey] && list.includes(CANONICAL_BY_SHAPE[fullKey])) {
    return CANONICAL_BY_SHAPE[fullKey];
  }
  const sorted = list.slice().sort((a, b) => compareIdsCanonical(a, b, preferred));
  return sorted[0];
}

export function suggestCapabilityCandidates(index, { kind, h = 3, required = {}, bom = null } = {}) {
  if (!index || typeof index.family !== 'function') return [];
  const entries = typeof index.capabilityFamily === 'function'
    ? index.capabilityFamily(kind, h, required)
    : index.family(kind, h).filter((entry) => matchesCapabilities(entry, required));
  return entries
    .filter((entry) => !bom || (bom.get(entry.id) || 0) > 0)
    .map((entry) => entry.id);
}

/**
 * 候选建议：按 `(kind, h, w, d)` 精确取形状，再做 **BOM 硬过滤**与确定性排序。
 *
 * `bom` 是「剩余库存」Map（`partId -> qty`）。库存为 0 或不存在的件号一律剔除；
 * 全部剔完就返回 `[]`——**绝不**回退到无 BOM 模式（§2.8 的越界件就是这么来的）。
 *
 * @returns {string[]} 件号数组（面积降序、件号升序）
 */
export function suggestCandidates(index, { kind, h = 3, w, d, bom = null } = {}) {
  if (!index || typeof index.lookup !== 'function') return [];
  const ids = index.lookup({ kind, h, w, d });
  const filtered = bom
    ? ids.filter((id) => (bom.get(id) || 0) > 0)
    : ids;
  return filtered
    .map((id) => index.get(id))
    .filter(Boolean)
    .sort(compareByAreaThenId)
    .map((e) => e.id);
}

/**
 * BOM 索引：把 BOM（`{parts:[{part,qty}]}` / `{id: qty}` / `[{part,count}]`）归一成
 * `Map<partId, qty>`，并提供「按 (kind,h) 分组」的查询，供 BOM 约束铺砌使用。
 */
export function buildBomIndex(bom) {
  const counts = new Map();
  const add = (part, qty) => {
    const id = String(part || '').trim();
    const n = Number(qty);
    if (!id || !Number.isFinite(n) || n <= 0) return;
    counts.set(id, (counts.get(id) || 0) + Math.floor(n));
  };
  if (bom instanceof Map) {
    for (const [k, v] of bom.entries()) add(k, v);
  } else if (Array.isArray(bom)) {
    for (const item of bom) add(item?.part ?? item?.id, item?.qty ?? item?.count ?? item?.quantity ?? 1);
  } else if (bom && typeof bom === 'object') {
    if (Array.isArray(bom.parts)) {
      for (const item of bom.parts) add(item?.part ?? item?.id, item?.qty ?? item?.count ?? item?.quantity ?? 1);
    } else {
      for (const [k, v] of Object.entries(bom)) add(k, v);
    }
  }
  return counts.size > 0 ? counts : null;
}

/**
 * BOM 里按 `(kind, h)` 分组的候选条目（面积降序、件号升序）。
 *
 * **同形状的多个件号全部保留**：BOM 里 `3004`（1×2 砖）与 `3065`（1×2 砖无底管）形状相同，
 * 若只留一个规范件，另一件的库存就永远用不掉——实测 cottage 的 BOM 模式因此在第 7 层之后
 * 一件都铺不出来（守恒率只有 5%）。
 */
export function bomFamilyCandidates(index, bom, kind, h = 3) {
  if (!index || !bom) return [];
  const bucketKey = `${String(kind || '').trim().toLowerCase()}|${Math.round(Number(h) || 3)}`;
  const out = [];
  for (const [id, qty] of bom.entries()) {
    if (!(qty > 0)) continue;
    const entry = index.get(id);
    if (!entry || entry.bucketKey !== bucketKey) continue;
    out.push(entry);
  }
  return out.sort(compareByAreaThenId);
}
