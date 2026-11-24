// 零件详情（PRD §4.2）。
//
// 结构：顶部「← 返回零件库」+ 右上关闭；左 60% 3D 预览、右 40% 信息；
// 底部固定「数量」步进器（默认 1，1–999）+「添加到待选区」。
//
// 关键规则：
//   · 初始灰模（WIREFRAME_GRAY），默认灰色加入——不继承上次颜色；
//   · 信息顺序固定：名称、编号、尺寸、分类、接口数量与类型、装配能力及原因、来源；
//   · 未知一律写「尚未核实」，不猜测；
//   · detailMount 为 null（或返回 null）时只显示占位与「3D 预览未就绪」，不渲染假模型；
//   · 添加后**不关闭**，由调用方负责飞行缩略体与待选区数量更新；
//   · 3D 资源全部由注入的适配器持有，本模块只发角度/缩放意图；拖动按帧合并（见 createOrbitAccumulator）。

import {
  UI_CATEGORIES, CAPABILITY_LABEL, CONNECTOR_TYPE_LABEL, CONNECTOR_TYPE_ORDER,
  WIREFRAME_GRAY, ERROR_CODES, messageOf,
} from '../contracts.js';
import {
  el, clear, setHidden, icon, formatSize, colorInfo, docOf, setVar,
} from './dom.js';
import { ANIM, currentMotion } from './detail-transition.js';
import { partDisplayName, shapeStatus, shapeBadge } from '../identity.js';

export const QTY_MIN = 1;
export const QTY_MAX = 999;

/** 拖动灵敏度：1px 屏幕位移 = 0.45°（沿用原实现的常数）。 */
export const ORBIT_SENSITIVITY = 0.45;

/**
 * 详情视图旋转契约（统一角度契约，单位：度数）。
 *
 * 直觉：抓住物体表面拖动（grab-and-drag surface）
 * - 水平向右拖动（dx > 0）：方位角减少（dAz < 0），相机左移，被观察的表面特征随光标向右移动；
 * - 水平向左拖动（dx < 0）：方位角增加（dAz > 0），相机右移，被观察的表面特征随光标向左移动；
 * - 垂直向上拖动（dy < 0）：俯仰角减少（dEl < 0），相机下移，被观察的表面向上扬起，露出底面空腔；
 * - 垂直向下拖动（dy > 0）：俯仰角增加（dEl > 0），相机上移，被观察的表面向下倾斜，露出顶面凸点。
 *
 * 灵敏度统一在 UI 层（ORBIT_SENSITIVITY = 0.45° / 像素），适配器只负责叠加角度（无重复灵敏度折算）。
 */
export const DETAIL_ORBIT_CONTRACT = Object.freeze({
  units: 'degrees',
  sensitivity: ORBIT_SENSITIVITY,
  axes: {
    azimuth: 'drag right (dx > 0) -> dAz < 0 (decreases camera az, surface moves right)',
    elevation: 'drag up (dy < 0) -> dEl < 0 (decreases camera el, surface tilts up)',
  },
});

const CATEGORY_LABEL = new Map(UI_CATEGORIES.map((c) => [c.id, c.label]));

/**
 * 像素增量 → 适配器角度增量（纯函数，单测直接断言）。
 * 遵循「抓住物体表面拖动」直觉：
 *   · dx > 0（右拖）：dAz < 0（相机方位角减小，物体表面向右转）；
 *   · dy < 0（上拖）：dEl < 0（相机俯仰角减小，物体表面向上扬）；
 *   · dy > 0（下拖）：dEl > 0（相机俯仰角增大，物体表面向下俯）。
 *
 * @param {number} dx 水平像素增量（右为正）
 * @param {number} dy 垂直像素增量（下为正，上为负）
 * @param {{sensitivity?:number}} [opts]
 * @returns {{dAz:number, dEl:number, dx:number, dy:number}} 交给 adapter.orbitBy 的角度增量（度）
 */
export function orbitDelta(dx, dy, { sensitivity = ORBIT_SENSITIVITY } = {}) {
  const s = Number.isFinite(Number(sensitivity)) ? Number(sensitivity) : ORBIT_SENSITIVITY;
  const x = Number(dx) || 0;
  const y = Number(dy) || 0;
  const dAz = -x * s || 0;
  const dEl = y * s || 0;
  // 同时提供 dAz/dEl 与 dx/dy（兼容以 dx/dy 命名的旧访问方式，值均为度数）
  return { dAz, dEl, dx: dAz, dy: dEl };
}

/**
 * 单帧合帧累加器：一帧内多次 push 只触发一次 request（浏览器 120Hz 触控板 / 高回报率鼠标
 * 一帧会派发多个 pointermove，逐事件调 orbitBy 会让一帧渲染多次）。
 *
 * 口径：
 *   · push(dx, dy)：只累加像素增量；没有待执行帧时安排一帧；
 *   · flush()：作废已排队的帧并立即发出残余（pointerup 用），发完清零，不会重复累计；
 *   · discard()：作废已排队的帧并丢弃残余（pointercancel / close / 换件用），
 *     「上一件零件的角度」绝不会带到下一件。
 *
 * @param {{raf?:Function, cancel?:Function, request?:Function, sensitivity?:number}} [opts]
 *   raf：调度函数（默认真实 requestAnimationFrame，无则 setTimeout 16ms），测试可注入；
 *   cancel：撤销调度（默认 cancelAnimationFrame，没有就靠 generation 守卫空跑）；
 *   request(dx, dy)：真正把角度增量交给适配器。
 */
export function createOrbitAccumulator({
  raf, cancel, request, sensitivity = ORBIT_SENSITIVITY,
} = {}) {
  const hasRaf = typeof raf === 'function';
  const schedule = hasRaf
    ? raf
    : (fn) => (typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame(fn)
      : setTimeout(fn, 16));
  const unschedule = typeof cancel === 'function'
    ? cancel
    : (id) => {
      if (hasRaf) return;
      if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(id);
      else clearTimeout(id);
    };
  let pendingX = 0;
  let pendingY = 0;
  let scheduled = false;
  let handle = null;
  let generation = 0; // flush/discard 递增，作废已排队的帧
  /**
   * 只读计数（验收用）：把「合帧是否真的生效」「残余是补发还是丢弃」变成可断言的事实，
   * 而不是靠肉眼数帧。不暴露任何写入口，产品逻辑不读它。
   */
  const counters = { pushes: 0, frames: 0, emitted: 0, flushed: 0, discarded: 0, droppedPx: 0 };

  /** 发出残余；没有残余时不打扰适配器（返回 false 表示零调用）。 */
  function emit() {
    const x = pendingX;
    const y = pendingY;
    pendingX = 0;
    pendingY = 0;
    if (!x && !y) return false;
    counters.frames += 1;
    const d = orbitDelta(x, y, { sensitivity });
    if (typeof request === 'function') request(d.dAz, d.dEl, { x, y });
    counters.emitted += 1;
    return true;
  }

  function cancelFrame() {
    generation += 1;
    scheduled = false;
    if (handle !== null) {
      try { unschedule(handle); } catch { /* 已执行/已撤销 */ }
      handle = null;
    }
  }

  return {
    push(dx, dy) {
      const x = Number(dx) || 0;
      const y = Number(dy) || 0;
      if (!x && !y) return false;
      counters.pushes += 1;
      pendingX += x;
      pendingY += y;
      if (!scheduled) {
        scheduled = true;
        const mine = generation;
        handle = schedule(() => {
          if (mine !== generation) return; // 已被 flush/discard 作废
          scheduled = false;
          handle = null;
          emit();
        });
      }
      return true;
    },
    /** 立即发出并清零（pointerup）。 */
    flush() {
      counters.flushed += 1;
      cancelFrame();
      return emit();
    },
    /** 丢弃残余，不发给适配器（pointercancel / close / 换件）。 */
    discard() {
      counters.discarded += 1;
      counters.droppedPx += Math.abs(pendingX) + Math.abs(pendingY);
      cancelFrame();
      pendingX = 0;
      pendingY = 0;
    },
    pending: () => ({ dx: pendingX, dy: pendingY }),
    /** 只读计数快照（验收脚本用）。 */
    counters: () => ({ ...counters }),
  };
}

/** 旧连接器 kind → 契约里的显示类型（core 里顶凸点的 kind 是 'top'）。 */
const KIND_ALIAS = { top: 'stud' };

export function clampQty(v) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return QTY_MIN;
  return Math.min(QTY_MAX, Math.max(QTY_MIN, n));
}

/** 分类中文名（来自 UI_CATEGORIES；未知 → 尚未核实）。 */
export function categoryLabel(id) {
  return CATEGORY_LABEL.get(id) || '尚未核实';
}

/**
 * 接口数量与类型（纯函数）。
 * 以 detail.entry.connectorTypes 的原始计数为准（core 用 kind='top' 表示顶凸点），
 * 再合并 getDetail().connectorTypes，保证「类型数量之和」与界面显示不互相矛盾。
 *
 * @returns {{total:number, list:Array<{type,label,count}>, unclassified:number}}
 */
export function connectorSummary(detail) {
  const raw = (detail && detail.entry && detail.entry.connectorTypes) || {};
  const counts = new Map();
  for (const [kind, n] of Object.entries(raw)) {
    const type = KIND_ALIAS[kind] || kind;
    counts.set(type, (counts.get(type) || 0) + (Number(n) || 0));
  }
  for (const row of (detail && detail.connectorTypes) || []) {
    if (!row || !row.type || !(row.count > 0)) continue;
    // detail 的 stud 计数与 raw 的 top 是同一批，别重复累加
    if (raw.top && row.type === 'stud' && counts.has('stud')) continue;
    counts.set(row.type, Math.max(counts.get(row.type) || 0, Number(row.count) || 0));
  }
  const order = new Map(CONNECTOR_TYPE_ORDER.map((t, i) => [t, i]));
  const list = [...counts.entries()]
    .filter(([, n]) => n > 0)
    .sort((a, b) => (order.get(a[0]) ?? 99) - (order.get(b[0]) ?? 99))
    .map(([type, count]) => ({ type, count, label: CONNECTOR_TYPE_LABEL[type] || '尚未核实' }));
  const typed = list.reduce((sum, r) => sum + r.count, 0);
  const total = Number(detail?.connectorCount ?? typed) || 0;
  return { total, list, unclassified: Math.max(0, total - typed) };
}

/**
 * 来源（纯函数）：只描述**目录数据的出处**，缺项写「尚未核实」。
 *
 * 两件事必须分开（补充规范 §四 + 审计 ISSUE-04）：
 *   1. **目录条目来自哪里** —— 精选目录 / LDraw 自动提取的连接器数据（本函数）；
 *   2. **屏幕上现在画的是什么** —— 渲染层是参数化几何，不是 LDraw 官方网格
 *      （由 open() 传入的 simplified 决定，单独渲染成「外形」字段）。
 * 旧文案把 `source.ldraw` 直接写成「LDraw 官方几何」，于是 584 这类只画了
 * 包围盒的零件也被包装成「官方几何」交付。现在这里只说「目录数据来自 LDraw」，
 * 绝不暗示当前显示的就是 LDraw 网格；外形状态也不混进来源标签，
 * 避免同一件事在详情里出现两次。
 *
 * @param {object} source
 */
export function sourceSummary(source) {
  const tags = [];
  if (source?.checked) tags.push('目录已核对');
  else if (source?.curated) tags.push('目录已收录');
  if (source?.ldraw) tags.push('目录数据来自 LDraw');
  if (!tags.length && !source?.note) return { tags: [], note: '尚未核实' };
  return { tags, note: source?.note || '' };
}

/** 装配能力说明（纯函数）：仅展示件必须说明「装配前会被拦住」。 */
export function capabilityText({ capability, capabilityReason }) {
  const label = CAPABILITY_LABEL[capability] || CAPABILITY_LABEL.unverified;
  if (capability === 'assemble') return { label, note: '可正常取件并参与扣合' };
  if (capability === 'display') {
    return { label, note: `${capabilityReason || '没有可计算的连接接口'}；可以加入待选区，但装配时会提示「${messageOf(ERROR_CODES.unsupportedConnector)}」` };
  }
  return { label, note: capabilityReason || '尚未核实' };
}

/**
 * 「外形」字段的文案（纯函数，测试直接断言不变量）。
 *
 * 不变量（补充规范 §四 + 审计 ISSUE-04）：
 *   · `simplified === false` → 返回 null，详情里**不得出现**「外形 / 简化外形」；
 *   · `simplified === true`  → 一定返回带「简化外形」字样的字段内容，
 *     且带上渲染层给出的具体缺口（degraded）或通用说明。
 * 有真实外形的零件（例如 3001 砖）如果也标「简化外形」，这条提示就变成噪音，
 * 用户反而看不出哪件真的退化 —— 所以这里只对退化件返回内容。
 *
 * @param {{simplified?:boolean, degraded?:string}} [props]
 * @returns {{label:string, badge:string, text:string}|null}
 */
export function shapeFieldText({ simplified = false, degraded = '' } = {}) {
  if (!simplified) return null;
  const detail = String(degraded || '').trim();
  return {
    label: '外形',
    badge: '简化外形',
    text: detail
      ? `简化外形 / 真实几何未加载：${detail}。这个外形不代表零件实际形状（扣合与碰撞判据不受影响）。`
      : '简化外形 / 真实几何未加载：当前只画了包围盒近似，这个方块不代表零件实际形状（扣合与碰撞判据不受影响）。',
  };
}

/**
 * @param {object} a
 * @param {Element} a.mount
 * @param {object} a.catalogIndex
 * @param {object} a.colors
 * @param {Function|null} a.detailMount (container, partId, {color, view}) => adapter | null
 *   适配器由主会话持有，契约（统一角度契约）：
 *     setColor(code) / resetView() / setAutoRotate(bool) /
 *     orbitBy(dAzDeg, dElDeg)（度数增量，累计角度语义，只累加不立即渲染，无重复灵敏度折算） / zoomBy(factor) /
 *     setVisible(bool)（隐藏时停自动旋转与渲染循环） / reusable:true（可重复 open 复用，不要 dispose） /
 *     dispose()
 *   旧适配器（无 reusable/setVisible）按一次性资源处理，close 时 dispose。
 * @param {(payload:{partId,color,qty})=>void} a.onAdd
 * @param {()=>void} a.onBack
 * @param {()=>void} a.onClose
 * @param {Function} [a.raf] 可注入的帧调度函数（单测用；默认 requestAnimationFrame，无则 setTimeout 16ms）
 * @param {Function} [a.rafCancel] 可注入的帧撤销函数（与 a.raf 配对）
 */
export function createLibraryDetail({
  mount, catalogIndex, colors, detailMount, onAdd, onBuildNow = null, onColorChange = null, onBack, onClose, raf, rafCancel,
}) {
  const doc = docOf(mount);
  let motion = currentMotion();
  let partId = null;
  let detail = null;
  let color = WIREFRAME_GRAY;
  let qty = 1;
  let adapter = null;
  // close()/换件后仍由本模块持有、只在模块 dispose() 才释放的可复用实例。
  // 契约上主会话只给同一个 reusable 实例，用 Set 只是防止个别实现每次新建时泄漏。
  const retained = new Set();
  let autoRotate = false;
  /** 本次打开附带的渲染侧信息（simplified：是否只有包围盒近似外形；degraded：具体缺口）。 */
  let props = { simplified: false, degraded: '' };
  let addPulseTimer = null;
  let lastAdd = 0;

  const root = el(doc, 'div', {
    class: 'wb-detail', hidden: true, role: 'region', 'aria-label': '零件详情',
  });

  // ── 顶部
  const backBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-btn wb-lib-btn--ghost wb-detail-back',
    onclick: () => onBack?.(),
  }, [icon(doc, 'back', 18), el(doc, 'span', { text: '返回零件库' })]);
  const closeBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-iconbtn', 'aria-label': '关闭零件库',
    onclick: () => onClose?.(),
  }, [icon(doc, 'close', 20)]);
  const head = el(doc, 'div', { class: 'wb-detail-head' }, [backBtn, el(doc, 'div', { class: 'wb-detail-headfill' }), closeBtn]);

  // ── 预览（左 60%）
  const previewHost = el(doc, 'div', { class: 'wb-detail-preview' });
  const previewSurface = el(doc, 'div', { class: 'wb-detail-surface', style: 'touch-action:none' });
  const previewNote = el(doc, 'div', { class: 'wb-detail-preview-note', hidden: true });
  previewHost.append(previewSurface, previewNote);

  const resetBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-btn wb-detail-viewbtn', onclick: () => resetView(),
  }, [icon(doc, 'rotate', 16), el(doc, 'span', { text: '复位视角' })]);
  const autoBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-btn wb-detail-viewbtn', 'aria-pressed': 'false', onclick: () => toggleAutoRotate(),
  }, [icon(doc, 'settings', 16), el(doc, 'span', { text: '自动旋转' })]);
  previewHost.append(el(doc, 'div', { class: 'wb-detail-viewbar' }, [resetBtn, autoBtn]));

  // ── 信息（右 40%）
  // wb-detail-text-delay：文字整体延后 120ms 淡入（PRD §4.2「文字在最后 120ms 淡入」）。
  // 之前这个类只写在 CSS 里、没有任何节点挂它，于是淡入从不发生（子代理 B 实测节点数 0）。
  const info = el(doc, 'div', { class: 'wb-detail-info wb-detail-text-delay' });
  const infoTitle = el(doc, 'div', { class: 'wb-detail-infoname' });
  const infoList = el(doc, 'dl', { class: 'wb-detail-fields' });
  info.append(infoTitle, infoList);

  // ── 底部固定操作
  const qtyInput = el(doc, 'input', {
    class: 'wb-lib-input wb-detail-qty-input', type: 'number', min: String(QTY_MIN), max: String(QTY_MAX),
    step: '1', value: '1', 'aria-label': '数量',
    oninput: () => { qty = clampQty(qtyInput.value); },
    onchange: () => { qty = clampQty(qtyInput.value); qtyInput.value = String(qty); },
  });
  const minusBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-iconbtn wb-detail-step', 'aria-label': '减少数量',
    onclick: () => setQty(qty - 1),
  }, [icon(doc, 'minus', 16)]);
  const plusBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-iconbtn wb-detail-step', 'aria-label': '增加数量',
    onclick: () => setQty(qty + 1),
  }, [icon(doc, 'plus', 16)]);
  const addBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-btn wb-detail-add',
    onclick: () => add(),
  }, [icon(doc, 'plus', 18), el(doc, 'span', { text: '添加到待选区' })]);
  const buildBtn = onBuildNow ? el(doc, 'button', {
    type: 'button', class: 'wb-lib-btn wb-lib-btn--primary wb-detail-build',
    onclick: () => buildNow(),
  }, [icon(doc, 'brick', 18), el(doc, 'span', { text: '立即搭建' })]) : null;
  const colorPicker = el(doc, 'div', { class: 'wb-detail-colors', role: 'group', 'aria-label': '选择颜色' });
  const addNote = el(doc, 'div', { class: 'wb-detail-addnote', role: 'status', 'aria-live': 'polite' });
  const foot = el(doc, 'div', { class: 'wb-detail-foot' }, [
    colorPicker,
    el(doc, 'div', { class: 'wb-detail-qty' }, [
      el(doc, 'span', { class: 'wb-detail-qty-label', text: '数量' }),
      minusBtn, qtyInput, plusBtn,
    ]),
    el(doc, 'div', { class: 'wb-detail-footmain' }, [addNote, addBtn, ...(buildBtn ? [buildBtn] : [])]),
  ]);

  const body = el(doc, 'div', { class: 'wb-detail-body' }, [previewHost, info]);
  root.append(head, body, foot);
  mount.append(root);

  // ── 预览交互：拖动自由旋转 / 捏合缩放
  // 预览资源（canvas / WebGLRenderer / 几何 / 材质 / 缩略图）全部由注入的适配器持有，
  // 本模块只发「角度与缩放意图」，不新建 canvas / renderer，也不做 toDataURL、toBlob。
  //
  // 合帧：pointermove 只把像素增量累加进 orbit 累加器，一帧只调一次 adapter.orbitBy。
  // 120Hz 触控板 / 1000Hz 鼠标一帧会派发多个 pointermove，逐事件调 orbitBy 会让
  // 一帧渲染多次（主会话实测详情拖动 max 帧间隔 176ms、长任务累计 971ms）。
  const pointers = new Map();
  let lastPinch = 0;
  const offs = [];
  const orbit = createOrbitAccumulator({
    raf,
    cancel: rafCancel,
    request: (dAz, dEl, rawPx) => {
      if (!adapter) return;
      if (adapter.orbitUnits === 'pixels') {
        adapter.orbitBy?.(rawPx?.x ?? 0, rawPx?.y ?? 0);
      } else {
        adapter.orbitBy?.(dAz, dEl);
      }
    },
  });
  offs.push(listen(previewSurface, 'pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) lastPinch = pinchDistance();
    try { previewSurface.setPointerCapture?.(e.pointerId); } catch { /* 桩环境 */ }
  }));
  offs.push(listen(previewSurface, 'pointermove', (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2) {
      const d = pinchDistance();
      if (lastPinch > 0 && d > 0) adapter?.zoomBy?.(d / lastPinch);
      lastPinch = d;
      return;
    }
    orbit.push(e.clientX - prev.x, e.clientY - prev.y);
  }));
  const endPointer = (e, flush) => {
    pointers.delete(e.pointerId);
    if (pointers.size === 0) {
      // pointerup：把最后一小段增量补发（不丢）；pointercancel：直接丢弃（不猜意图）
      if (flush) orbit.flush();
      else orbit.discard();
    }
    if (pointers.size < 2) lastPinch = 0;
    try { previewSurface.releasePointerCapture?.(e.pointerId); } catch { /* 桩环境 */ }
  };
  offs.push(listen(previewSurface, 'pointerup', (e) => endPointer(e, true)));
  offs.push(listen(previewSurface, 'pointercancel', (e) => endPointer(e, false)));
  offs.push(listen(previewSurface, 'lostpointercapture', (e) => endPointer(e, false)));
  offs.push(listen(previewSurface, 'wheel', (e) => {
    // 详情内滚轮留给页面滚动（PRD §3.4：编辑器不捕获普通滚轮）；
    // 只有 Ctrl/⌘+滚轮才缩放预览。
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault?.();
    adapter?.zoomBy?.(e.deltaY > 0 ? 0.92 : 1.08);
  }, { passive: false }));

  function listen(node, type, fn, opts) {
    if (!node || typeof node.addEventListener !== 'function') return () => {};
    node.addEventListener(type, fn, opts);
    return () => { try { node.removeEventListener(type, fn, opts); } catch { /* ignore */ } };
  }
  function pinchDistance() {
    const pts = [...pointers.values()];
    if (pts.length < 2) return 0;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  // ── 视图控制
  function resetView() { adapter?.resetView?.(); }

  /** 自动旋转状态唯一入口：变量、适配器、按钮 aria-pressed 三者同步。 */
  function applyAutoRotate(on) {
    autoRotate = Boolean(on);
    adapter?.setAutoRotate?.(autoRotate);
    autoBtn.setAttribute('aria-pressed', autoRotate ? 'true' : 'false');
    autoBtn.classList.toggle('is-active', autoRotate);
    autoBtn.setAttribute('aria-label', autoRotate ? '自动旋转（已开启）' : '自动旋转（已关闭）');
  }
  function toggleAutoRotate() { applyAutoRotate(!autoRotate); }

  /**
   * 适配器是否可跨件复用（新契约）。缺 reusable/setVisible 的旧适配器视为一次性，
   * 回退到 dispose()，保证向后兼容。
   */
  function isReusable(ad) {
    return Boolean(ad) && ad.reusable === true && typeof ad.setVisible === 'function';
  }

  /**
   * 让旧适配器「熄火」：可复用的只隐藏（保留 canvas/几何/材质，供下次 open 复用），
   * 不可复用的一次性适配器才 dispose。绝不在可复用实例上 dispose。
   * 自动旋转由调用方的 applyAutoRotate(false) 先关掉，这里只负责可见性/资源。
   * @returns {boolean} true = 实例被保留（可复用），false = 已释放或不存在
   */
  function releaseAdapter(ad) {
    if (!ad) return false;
    if (isReusable(ad)) {
      // 自动旋转已由调用方的 applyAutoRotate(false) 关闭，这里只管可见性与记账
      try { ad.setVisible?.(false); } catch { /* 桩环境 */ }
      retained.add(ad);
      return true;
    }
    try { ad.dispose?.(); } catch { /* 桩环境 */ }
    return false;
  }

  function setQty(next) {
    qty = clampQty(next);
    qtyInput.value = String(qty);
    minusBtn.disabled = qty <= QTY_MIN;
    plusBtn.disabled = qty >= QTY_MAX;
  }

  /** 挂载 3D 预览；适配器缺失/拒绝时不画任何假模型。 */
  function mountPreview(entry) {
    // 换件前先把残余拖动角度与指针状态扔掉，避免上一件的增量或手势带入新零件
    pointers.clear();
    lastPinch = 0;
    orbit.discard();
    applyAutoRotate(false);            // 每次打开都从「不自动旋转」开始（旧实例同时停转，按钮 aria-pressed 同步）
    const prev = adapter;
    adapter = null;
    const kept = releaseAdapter(prev); // 可复用实例只隐藏，等 detailMount 交回后重新显示
    if (!kept) clear(previewSurface);  // 旧的一次性适配器已 dispose，清掉它的 canvas

    const missingLabel = '3D 预览未就绪';
    if (typeof detailMount !== 'function') {
      showPreviewNote(missingLabel, '主会话尚未注入 3D 详情适配器');
      addBtn.disabled = false;
      return;
    }
    let created = null;
    try {
      created = detailMount(previewSurface, entry.partId, { color, view: CARD_VIEW });
    } catch (err) {
      created = null;
      showPreviewNote(missingLabel, String(err?.message || ''));
    }
    if (!created) {
      // 没拿到新实例：复用实例的 canvas 还留在 surface 里，必须清掉，
      // 否则会继续显示上一件零件（比空白更糟）。
      if (kept) clear(previewSurface);
      if (previewNote.hidden !== false && !previewNote.textContent) {
        showPreviewNote(missingLabel, '该零件的 3D 预览暂不可用');
      }
      return;
    }
    adapter = created;
    setHidden(previewNote, true);
    // 先配好颜色与自动旋转，最后才显示，避免复用实例先以旧状态显示一帧
    adapter.setColor?.(color);
    adapter.setAutoRotate?.(false);
    adapter.setVisible?.(true); // 复用实例重新显示（旧适配器无此方法，跳过）
    resetBtn.disabled = false;
    autoBtn.disabled = false;
  }

  /** 卡片观察方向（PRD：初始灰模，保留卡片观察方向）。 */
  const CARD_VIEW = Object.freeze({ az: 38, el: 26 });

  function showPreviewNote(title, detailText) {
    clear(previewNote);
    previewNote.append(icon(doc, 'warn', 18));
    previewNote.append(el(doc, 'span', { class: 'wb-detail-note-title', text: title }));
    if (detailText) previewNote.append(el(doc, 'span', { class: 'wb-detail-note-sub', text: detailText }));
    setHidden(previewNote, false);
    resetBtn.disabled = true;
    autoBtn.disabled = true;
  }

  function field(label, valueNode) {
    return el(doc, 'div', { class: 'wb-detail-field' }, [
      el(doc, 'dt', { class: 'wb-detail-dt', text: label }),
      el(doc, 'dd', { class: 'wb-detail-dd' }, [valueNode]),
    ]);
  }

  function paintInfo() {
    clear(infoTitle);
    clear(infoList);
    // 名称走统一身份模块（identity.js）：中文名缺失 → 「英文名（编号）」；
    // 身份未知 → 「身份未知（编号）」。详情不再自己写 zh||name||partId 的回退。
    const idn = partDisplayName(detail.entry, detail.entry.partId);
    infoTitle.append(el(doc, 'div', { class: 'wb-detail-name', text: idn.primary }));
    if (idn.secondary) {
      infoTitle.append(el(doc, 'div', { class: 'wb-detail-subname', text: idn.secondary }));
    }
    addBtn.setAttribute('aria-label', `添加 ${idn.primary} 到待选区`);

    infoList.append(field('名称', el(doc, 'span', {
      text: idn.primary,
    })));
    infoList.append(field('编号', el(doc, 'code', { class: 'wb-detail-code', text: detail.entry.partId })));
    infoList.append(field('尺寸', el(doc, 'span', {
      class: 'wb-detail-size',
      text: formatSize(detail.entry.size, detail.entry.h),
    })));
    infoList.append(field('分类', el(doc, 'span', { text: categoryLabel(detail.entry.uiCategory) })));

    // 接口数量与类型
    const conn = connectorSummary(detail);
    const connWrap = el(doc, 'div', { class: 'wb-detail-conn' });
    if (!conn.total) {
      connWrap.append(el(doc, 'span', { class: 'wb-detail-muted', text: '尚未核实' }));
    } else {
      connWrap.append(el(doc, 'div', { class: 'wb-detail-conntotal', text: `共 ${conn.total} 个接口` }));
      connWrap.append(el(doc, 'div', { class: 'wb-detail-tags' }, conn.list.map((row) => el(doc, 'span', {
        class: 'wb-lib-badge is-neutral',
        text: `${row.label} ${row.count}`,
      }))));
      if (conn.unclassified > 0) {
        connWrap.append(el(doc, 'div', { class: 'wb-detail-muted', text: `${conn.unclassified} 个接口类型尚未核实` }));
      }
    }
    infoList.append(field('接口数量与类型', connWrap));

    // 装配能力及原因
    const cap = capabilityText(detail);
    const capWrap = el(doc, 'div', { class: 'wb-detail-cap' });
    capWrap.append(el(doc, 'span', {
      class: `wb-lib-badge is-${detail.capability}`,
      text: `${cap.label}`,
    }));
    capWrap.append(el(doc, 'div', { class: 'wb-detail-muted', text: cap.note }));
    infoList.append(field('装配能力', capWrap));

    // 来源（目录数据出处；外形状态由下面的「外形」字段单独给出，不混进来源）
    const src = sourceSummary(detail.source);
    const srcWrap = el(doc, 'div', { class: 'wb-detail-src' });
    if (src.tags.length) {
      srcWrap.append(el(doc, 'div', { class: 'wb-detail-tags' }, src.tags.map((t) => el(doc, 'span', {
        class: 'wb-lib-badge is-neutral', text: t,
      }))));
    }
    // 有明确来源标签时不再补「尚未核实」占位：两者并列会读成
    // 「目录已核对 / 尚未核实」，自相矛盾（审计 ISSUE-04 的详情文本就是这样暴露的）。
    const srcNote = src.note || (src.tags.length ? '' : '尚未核实');
    if (srcNote) srcWrap.append(el(doc, 'div', { class: 'wb-detail-muted', text: srcNote }));
    if (detail.unknown?.connectorError) {
      srcWrap.append(el(doc, 'div', { class: 'wb-detail-muted is-warn', text: `连接器生成失败：${detail.unknown.connectorError}` }));
    }
    infoList.append(field('来源', srcWrap));

    // 「简化外形」标注（补充规范 §四：不能把方块当正确外形交付）。
    // 判据来自渲染层实际三角形数（geom.isSimplifiedGeometry），不是"看起来像"。
    // 必须在**详情**里就说清楚，而不是让用户在舞台上才发现是方块。
    // 文案与出现条件都由 shapeFieldText 决定：只有退化件才有这一行，
    // 有真实外形的零件（如 3001）不得出现——否则提示沦为噪音。
    /**
     * 「外形」字段：出现条件与徽标文案都来自 identity（单一来源），
     * 这里只负责排版。旧实现自己判断 props.simplified 并手写 badge 文本，
     * 四个视图各写一份正是 ISSUE-R3-02 的根因。
     *
     * knowsPart：`detail.entry` 来自 catalogIndex.getDetail，非空即表示目录里确实有这件。
     * 目录里没有的件不能把渲染层兜底的 {simplified:false} 当成「已确认真实网格」。
     */
    const status = shapeStatus(detail.entry.partId, {
      geometryStatus: () => props,
      knowsPart: () => Boolean(detail.entry),
    });
    const badge = shapeBadge(status);
    if (badge) {
      infoList.append(field('外形', el(doc, 'div', { class: 'wb-detail-cap' }, [
        el(doc, 'span', { class: badge.className, text: badge.label }),
        el(doc, 'div', { class: 'wb-detail-muted', text: shapeFieldText(props)?.text || status.text }),
      ])));
    }
  }

  const DETAIL_PALETTE_CODES = [WIREFRAME_GRAY, 15, 0, 71, 72, 4, 14, 1, 2, 25, 28];

  function selectColor(nextCode) {
    color = Number(nextCode);
    paintColor();
    adapter?.setColor?.(color);
    onColorChange?.(color);
  }

  function paintColor() {
    // 底部固定区支持常用色快捷切换，同时默认灰模保证视觉一致
    const ci = colorInfo(colors, color);
    let chip = foot.querySelector?.('.wb-detail-colorchip');
    if (!chip) {
      chip = el(doc, 'span', { class: 'wb-detail-colorchip' });
      foot.insertBefore(chip, foot.firstChild);
    }
    clear(chip);
    chip.append(
      el(doc, 'span', { class: 'wb-lib-swatch', style: `--wb-lib-c:${ci.hex}`, 'aria-hidden': 'true' }),
      el(doc, 'span', { class: 'wb-detail-colorchip-text', text: `${ci.zh}${color === WIREFRAME_GRAY ? '（灰模）' : ''}` }),
    );
    clear(colorPicker);
    const seen = new Set();
    for (const c of DETAIL_PALETTE_CODES) {
      if (seen.has(c)) continue;
      if (colors && !colors[String(c)] && c !== WIREFRAME_GRAY) continue;
      seen.add(c);
      const info = colorInfo(colors, c);
      colorPicker.append(el(doc, 'button', {
        type: 'button',
        class: `wb-detail-cbtn${c === color ? ' is-on' : ''}`,
        style: `--wb-lib-c:${info.hex}`,
        title: info.zh,
        'aria-label': `颜色：${info.zh}`,
        'aria-pressed': c === color ? 'true' : 'false',
        onclick: () => selectColor(c),
      }));
    }
  }

  function add() {
    if (!detail) return;
    const now = Date.now();
    // 防连点：同一次点击序列里的双击不重复计数
    if (now - lastAdd < 220) return;
    lastAdd = now;
    const payload = { partId: detail.entry.partId, color, qty };
    onAdd?.(payload);
    addNote.textContent = `已添加 ${qty} 件到待选区`;
    addBtn.classList.remove('is-pulse');
    void addBtn.offsetWidth;
    addBtn.classList.add('is-pulse');
    if (addPulseTimer) clearTimeout(addPulseTimer);
    addPulseTimer = setTimeout(() => { addNote.textContent = ''; }, 2000);
  }

  function buildNow() {
    if (!detail) return;
    onBuildNow?.({ partId: detail.entry.partId, color, qty });
  }

  /**
   * 打开详情。
   * @param {string} nextPartId
   * @param {{motion?:object}} [opts]
   */
  /**
   * @param {string} nextPartId
   * @param {{motion?:object, simplified?:boolean}} [opts]
   *   simplified：渲染层报告的「只有简化外形」。由主会话注入（它持有几何缓存）。
   */
  function open(nextPartId, opts = {}) {
    props = { simplified: Boolean(opts.simplified), degraded: String(opts.degraded || '') };
    detail = catalogIndex.getDetail(nextPartId) || null;
    if (!detail) return false;
    partId = nextPartId;
    color = WIREFRAME_GRAY;       // 默认灰色加入：不继承上次颜色
    qty = 1;
    setQty(1);
    addNote.textContent = '';
    motion = opts.motion || currentMotion();

    setVar(root, '--wb-detail-text-delay', `${Math.max(0, motion.openMs - motion.textDelayMs)}ms`);
    setVar(root, '--wb-detail-text-ms', `${Math.max(1, motion.textDelayMs || (motion.reduce ? 1 : ANIM.textDelayMs))}ms`);

    paintInfo();
    paintColor();
    mountPreview(detail.entry);
    setHidden(root, false);
    root.classList.remove('is-in');
    void root.offsetWidth;
    root.classList.add('is-in');
    root.setAttribute('tabindex', '-1');
    return true;
  }

  function close() {
    if (addPulseTimer) clearTimeout(addPulseTimer);
    // 关闭：停自动旋转 + 隐藏（可复用适配器不 dispose，canvas/几何/材质留给下次 open）；
    // 旧的一次性适配器仍按 dispose 释放，保证向后兼容。
    pointers.clear();
    lastPinch = 0;
    orbit.discard();
    applyAutoRotate(false);
    const prev = adapter;
    adapter = null;
    const kept = releaseAdapter(prev);
    if (!kept) clear(previewSurface);
    partId = null;
    detail = null;
    setHidden(root, true);
    root.classList.remove('is-in');
    clear(previewNote);
    setHidden(previewNote, true);
  }

  return {
    el: root,
    open,
    close,
    isOpen: () => !root.hidden,
    get partId() { return partId; },
    /** 详情预览区在视口中的矩形（飞行动画的起点/终点）。 */
    previewRect() {
      const r = previewSurface.getBoundingClientRect?.() || null;
      if (!r) return { x: 0, y: 0, w: 0, h: 0 };
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    },
    thumbRect() {
      const r = this.previewRect();
      const s = Math.min(r.w, r.h) * 0.6;
      return { x: r.x + (r.w - s) / 2, y: r.y + (r.h - s) / 2, w: s, h: s };
    },
    setQty,
    getQty: () => qty,
    add,
    // preventScroll：详情是在弹窗内部绝对定位的整屏视图，返回按钮一定可见；
    // 不加这一条时浏览器仍可能为「确保可见」去滚动外层容器，把零件库的滚位顶掉。
    focus: () => backBtn.focus?.({ preventScroll: true }),
    get adapter() { return adapter; },
    /**
     * 旋转输入的只读诊断（验收用）：像素何时进入、何时成帧、残余是补发还是丢弃。
     * 只读计数，没有任何写入口；产品逻辑从不读它。
     */
    orbitDiagnostics: () => ({
      ...orbit.counters(),
      pending: orbit.pending(),
      pointers: pointers.size,
      units: adapter?.orbitUnits === 'pixels' ? 'pixels' : 'degrees',
    }),
    get infoElement() { return info; },
    /** 本次打开的外形状态（测试与主会话断言「简化外形」是否真的传到了详情）。 */
    get props() { return { ...props }; },
    addButton: addBtn,
    dispose() {
      if (addPulseTimer) clearTimeout(addPulseTimer);
      for (const off of offs) off();
      orbit.discard();
      pointers.clear();
      // 模块销毁才是适配器的终点：对可复用实例也要 dispose（与 close 区分）
      const all = new Set(retained);
      retained.clear();
      if (adapter) all.add(adapter);
      for (const ad of all) {
        try { ad.dispose?.(); } catch { /* 桩环境 */ }
      }
      adapter = null;
      root.remove();
    },
  };
}
