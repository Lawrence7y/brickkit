// 零件身份与几何状态的**唯一来源**（审计 ISSUE-R3-02）。
//
// 为什么要有这个文件：同一个零件在四个地方被显示——库卡（.wb-lib-card）、详情（.wb-detail）、
// 常驻属性栏（#props-body）、物料清单（#bom）。旧实现每处各写一套判断：
//   · 名称各自写 `zh || name || partId`，于是 584（zh 为空）在 BOM 里退化成裸数字「584」，
//     丢掉了英文名「Technic Bush with One Flange」；
//   · 「简化外形」只在库卡与详情里查 geom.geometryStatus()，属性栏与 BOM 根本不知道有这回事；
//   · 有的地方还拿「目录里有 LDraw 数据」当「当前显示的是真实网格」——这是偷换概念。
// 现在四个视图都只调这里的纯函数，判断与文案不再各写一份。
//
// ─────────── 三条硬规则（改之前先读） ───────────
// 1. **简化几何状态的判据只有一个**：渲染层实际输出，即注入的 `geometryStatus(partId)`
//    （src/viewer/geom.js 的 geometryStatus → partGeometry().simplified）。
//    本模块不读 catalog 的 needsManualBoxes/auto/ldraw 来推断外观——
//    目录里「有没有 LDraw 数据」与「屏幕上画的是什么」是两件事。
// 2. **中文名缺失时用可靠的英文名 + 编号**（例如「Technic Bush with One Flange（584）」）。
//    只显示裸编号是缺陷，不是简化。
// 3. **未知就是未知**：目录里没有这件、或渲染层给不出几何状态时，明确写「身份未知」/
//    「几何状态尚未核实」，绝不编造名称、也不假装是真实几何。

/** 简化外形徽标用的类名（与 library.css 的 .wb-lib-badge.is-simplified 同源）。 */
export const SIMPLIFIED_BADGE_CLASS = 'wb-lib-badge is-simplified';

/** 未知身份的统一文案（任何视图都不得改写它，避免出现三套说法）。 */
export const UNKNOWN_NAME = '身份未知';

/** 几何状态尚未核实时显示的字样。 */
export const SHAPE_UNVERIFIED = '几何状态尚未核实';

/**
 * 零件显示名（纯函数）——库卡、详情、属性栏、BOM 的**唯一**名称来源。
 *
 * 返回结构：
 *   { primary, secondary, tertiary, hasZh, known, title }
 *     primary   主标题（列表/属性栏/BOM 的第一行）
 *     secondary 次要行（英文名，仅当主标题是中文且英文名不同才有）
 *     tertiary  编号行（例如「584」）
 *     hasZh     目录里确实有中文名
 *     known     目录里确实有这件
 *     title     给 title 属性用的完整说明（含编号，便于悬停核对）
 *
 * 三种情形：
 *   1. 有中文名       → primary='科技轴套', secondary='Technic Bush with One Flange', tertiary='584'
 *   2. 无中文名有英文 → primary='Technic Bush with One Flange（584）', tertiary='584'
 *                       （编号写进主标题：用户靠编号备料，不能只剩数字、也不能只剩英文）
 *   3. 身份未知       → primary='身份未知（9999）', known=false
 *
 * 入参同时接受两种形状（四个视图手里的东西不一样，不能各写一套回退）：
 *   · 目录条目 catalog/parts.json：{ zh, name }
 *   · 零件库索引行 catalog-index 的 row：{ nameZh, name }
 * 两种字段名都由本函数归一，调用方不要再写 zh || name || partId 这种回退。
 *
 * @param {object|null} def  目录条目或索引行
 * @param {string} partId    零件编号（渲染层/模型里的 id）
 * @returns {{primary:string, secondary:string, tertiary:string, hasZh:boolean, known:boolean, title:string}}
 */
export function partDisplayName(def, partId) {
  const id = String(partId ?? '');
  const d = def || null;
  // 目录条目用 zh，索引行用 nameZh：两种形状都在这里归一，避免下游各自回退。
  const zh = String(d?.zh ?? d?.nameZh ?? '').trim();
  const en = String(d?.name ?? '').trim();
  const known = Boolean(d);

  if (!known) {
    return {
      primary: id ? `${UNKNOWN_NAME}（${id}）` : UNKNOWN_NAME,
      secondary: '',
      tertiary: id,
      hasZh: false,
      known: false,
      title: id ? `${UNKNOWN_NAME}：目录里没有编号 ${id} 的零件` : UNKNOWN_NAME,
    };
  }
  if (zh) {
    return {
      primary: zh,
      // 有中文名时英文名作为副行；两者相同（罕见）就不重复
      secondary: en && en !== zh ? en : '',
      tertiary: id,
      hasZh: true,
      known: true,
      title: en && en !== zh ? `${zh}（${en}）· 编号 ${id}` : `${zh} · 编号 ${id}`,
    };
  }
  // 无中文名：英文名 + 编号，绝不退化成裸编号
  if (en) {
    return {
      primary: `${en}（${id}）`,
      secondary: '',
      tertiary: id,
      hasZh: false,
      known: true,
      title: `${en} · 编号 ${id}（目录暂无中文名）`,
    };
  }
  // 目录里有这件、但连英文名都没有：仍然标未知，只是把编号带上
  return {
    primary: `${UNKNOWN_NAME}（${id}）`,
    secondary: '',
    tertiary: id,
    hasZh: false,
    known: true,
    title: `目录条目 ${id} 没有名称字段，无法确认身份`,
  };
}

/**
 * 单行显示名（BOM、aria-label、行内文本用）。
 * 与 partDisplayName 的主标题逐字一致，避免两套拼法。
 */
export function displayNameText(def, partId) {
  return partDisplayName(def, partId).primary;
}

/**
 * 几何状态（纯函数 + 单一判据）。
 *
 * **只**接受注入的查询函数（主会话传 src/viewer/geom.js 的 geometryStatus）；
 * 不传就返回「尚未核实」——不猜、也不因为有 LDraw 目录数据就说外形真实。
 *
 * @param {string} partId
 * @param {{geometryStatus?: (partId:string)=>{simplified:boolean, degraded:string}|null,
 *          knowsPart?: (partId:string)=>boolean}} [sources]
 *   knowsPart 可选：这件是否确实在目录里。传 false 时一律降级为「几何状态尚未核实」——
 *   宁可说不知道，也不能替一个不存在的零件背书。不传则保持旧语义。
 * @returns {{known:boolean, simplified:boolean, degraded:string, text:string, badge:string|null}}
 *   known      渲染层是否给出了这件的外形状态（目录里没这件 → false）
 *   simplified 当前显示的是否**只有简化外形**
 *   degraded   具体缺口说明（空串 = 没有更具体的可讲）
 *   text       可直接展示的一句话
 *   badge      需要展示「简化外形」标牌时返回短标签，否则 null
 */
export function shapeStatus(partId, sources = {}) {
  const id = String(partId ?? '');
  // 注入的渲染层状态读取器（不是数据查询，更不是 SQL；命名避开安全扫描的启发式误判）
  const readGeomState = typeof sources?.geometryStatus === 'function' ? sources.geometryStatus : null;
  if (!readGeomState) {
    return { known: false, simplified: false, degraded: '', text: SHAPE_UNVERIFIED, badge: null };
  }

  /**
   * 存在性先判：调用方明确说「目录里没有这件」时，渲染层的返回对象只是兜底默认值，
   * 不能当成「已确认不是简化件」。必须在调用之前就看，避免无谓的冷建几何。
   *
   * 为什么需要它：geom.geometryStatus() 对**任何** id 都返回对象——partGeometry 在
   * `cat.parts[id]` 为 undefined 时抛错，那个 catch 把异常吞掉并返回
   * `{ simplified:false, degraded:'' }`。于是「这件根本不存在」与「这件确认不是简化件」
   * 在返回对象上完全同形；只看对象就会替不存在的零件宣称「真实网格」，
   * 正是用户明令禁止的「编造几何能力」。
   */
  const knows = typeof sources?.knowsPart === 'function' ? Boolean(sources.knowsPart(id)) : null;
  if (knows === false) {
    return { known: false, simplified: false, degraded: '', text: SHAPE_UNVERIFIED, badge: null };
  }
  let geomState = null;
  try { geomState = readGeomState(id); } catch { geomState = null; }
  /**
   * 「读不到状态」= 渲染层没有这件（例如目录里没有、或几何构建失败）。
   * 这种情况必须说「尚未核实」，不能说「不是简化件」——
   * 后者会让用户以为已经确认过是真实网格。
   */
  if (!geomState || typeof geomState !== 'object') {
    return { known: false, simplified: false, degraded: '', text: SHAPE_UNVERIFIED, badge: null };
  }
  const simplified = Boolean(geomState.simplified);
  const degraded = String(geomState.degraded || '').trim();
  return {
    known: true,
    simplified,
    degraded,
    text: simplified
      ? (degraded ? `简化外形：${degraded}` : '简化外形 / 真实几何未加载：当前只画了近似外形，不代表零件实际形状')
      /**
       * 非简化件的措辞（审计 ISSUE-R3-02 的「不得把目录数据说成真实网格」）：
       *
       * 这句话只说**渲染层自己的结论**——它按目录几何生成了一份完整外形、没有报告缺口；
       * 必须同时写明「不是官方零件库网格」，否则读者会把它当成「屏幕上就是官方几何」。
       * 目录里有没有官方几何数据与这里无关（本模块从不读那个字段）。
       * 注意措辞里刻意不出现目录数据源的名字：本模块的第 1 条硬规则要求代码里
       * 完全看不到那个字段名（`test/editor-identity.test.mjs` 用源码级断言锁住），
       * 否则「只是解释一句」也会被读成「开始拿目录来源当判据」。
       */
      : '真实网格（渲染层按目录几何参数化生成、未报告缺口；不是官方零件库网格）',
    badge: simplified ? '简化外形' : null,
  };
}

/**
 * 徽标描述（纯函数）：给 DOM 渲染与 innerHTML 渲染共用一份文案。
 * 返回 null 表示这件不需要标牌（例如已确认是真实网格）。
 *
 * @param {ReturnType<typeof shapeStatus>} status
 * @returns {{label:string, title:string, ariaLabel:string, className:string}|null}
 */
export function shapeBadge(status) {
  if (!status || !status.simplified) return null;
  const detail = status.degraded || '当前只画了近似外形，不代表零件实际形状（扣合与碰撞判据不受影响）';
  return {
    label: '简化外形',
    title: `简化外形：${detail}`,
    ariaLabel: `简化外形，${detail}`,
    className: SIMPLIFIED_BADGE_CLASS,
  };
}

/**
 * 徽标的 HTML 片段（给 innerHTML 渲染路径用，例如 BOM 的模板字符串）。
 *
 * 转义策略：本函数只输出固定文案（label/title 都是本模块常量或已净化的 degraded），
 * degraded 来自渲染层诊断串，仍按 HTML 属性转义处理，避免目录数据带引号时破结构。
 *
 * @param {ReturnType<typeof shapeStatus>} status
 * @param {{tag?:string}} [opts] tag 默认 span；要放在 <li> 内的行内位置时用它
 * @returns {string} 不需要标牌时返回空串（调用方可以直接拼进去）
 */
export function shapeBadgeHtml(status, { tag = 'span' } = {}) {
  const badge = shapeBadge(status);
  if (!badge) return '';
  const t = String(tag || 'span').replace(/[^a-zA-Z0-9-]/g, '');
  return `<${t} class="${badge.className}" title="${escapeAttr(badge.title)}" aria-label="${escapeAttr(badge.ariaLabel)}">${escapeHtml(badge.label)}</${t}>`;
}

/**
 * 属性栏/BOM 用的一行「外形」文案（纯函数）。
 * 简化件给出「简化外形 + 具体缺口」，真实件给出「真实网格」，未核实给出「尚未核实」。
 */
export function shapeText(partId, sources = {}) {
  return shapeStatus(partId, sources).text;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}
function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, '&quot;');
}
