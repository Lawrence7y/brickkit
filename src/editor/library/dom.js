// 零件库 UI 的共享 DOM 工具与内联图标。
//
// 约束（PRD §9）：
//   · 所有图标是 SVG + 中文 aria-label，状态同时有图标和文字；
//   · 模块顶层**不**触碰 document，纯函数可以在 node --test 里直接 import；
//   · 类名统一 wb-lib- / wb-tray- / wb-detail- 前缀，不接管别的模块样式。

const NS = 'http://www.w3.org/2000/svg';

export const ICON_PATHS = Object.freeze({
  close: ['M6 6l12 12', 'M18 6L6 18'],
  back: ['M15 5l-7 7 7 7'],
  chevronLeft: ['M15 5l-7 7 7 7'],
  chevronRight: ['M9 5l7 7-7 7'],
  chevronDown: ['M6 9l6 6 6-6'],
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-4.2-4.2'],
  check: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M8 12l3 3 5-6'],
  eye: ['M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z', 'M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z'],
  help: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M9.6 9.6a2.5 2.5 0 1 1 3.8 2.2c-.8.5-1.4 1-1.4 2', 'M12 17h.01'],
  warn: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  plus: ['M12 5v14', 'M5 12h14'],
  minus: ['M5 12h14'],
  more: ['M6 12h.01', 'M12 12h.01', 'M18 12h.01'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v6', 'M14 11v6'],
  copy: ['M9 9h11v11H9z', 'M4 15V4h11'],
  settings: ['M4 7h10', 'M18 7h2', 'M4 17h4', 'M12 17h8', 'M16 5v4', 'M8 15v4'],
  rotate: ['M20 12a8 8 0 1 1-2.3-5.7', 'M21 4v5h-5'],
  library: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
  brick: ['M3 9h18v10H3z', 'M7 6h3v3H7z', 'M14 6h3v3h-3z'],
  arrowRight: ['M4 12h15', 'M14 7l5 5-5 5'],
});

export function docOf(node) {
  return (node && node.ownerDocument) || globalThis.document;
}

/**
 * 建元素。
 * @param {Document} doc
 * @param {string} tag
 * @param {object} attrs class / text / dataset / on* / style / 其余走 setAttribute
 * @param {Array|Node|string} children
 */
export function el(doc, tag, attrs = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'style' && typeof v === 'string') node.style.cssText = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  append(node, children);
  return node;
}

export function append(node, children) {
  for (const c of [].concat(children ?? [])) {
    if (c === null || c === undefined || c === false) continue;
    node.append(typeof c === 'string' || typeof c === 'number' ? String(c) : c);
  }
  return node;
}

export function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

/**
 * 内联 display 的「隐藏前快照」。
 *
 * 为什么需要它：这段代码同时用 `hidden` 属性和内联 `display` 两把锁。
 * 隐藏时两把都上（`hidden` 属性在所有样式表里都能命中 `[hidden]{display:none}`，
 * 但 `.wb-lib-root` 这类节点自身的 `display:grid` 会盖过它，所以必须再写内联），
 * 显示时如果只摘掉 `hidden` 属性，内联 `display:none` 会留下 —— 用户看到的是
 * 「零件库关闭后第二次无论如何都打不开」：`.wb-lib-root` 实测矩形 0×0，
 * 卡片全部不可见（审计 ISSUE-01，20/20 次复现）。
 *
 * 所以显示时**必须同时撤销**内联 display，并且把调用方自己原本就写过的内联
 * display（例如动画期间临时设的值）原样还回去，而不是一律清空。
 * @type {WeakMap<Element, string>}
 */
const hiddenDisplayMemo = new WeakMap();

/**
 * 统一显示/隐藏。幂等、对称：`setHidden(n,true)` 之后 `setHidden(n,false)`
 * 一定回到隐藏前的可见状态（含调用方原有的内联 display）。
 *
 * 只撤销**自己写过的**内联 display：从未隐藏过的节点调用 setHidden(n,false)
 * 时不会顺手清掉别人设置在它上面的内联 display（例如过渡动画写到一半的值）。
 */
export function setHidden(node, hidden) {
  if (!node) return;
  const style = node.style;
  if (hidden) {
    // 只在第一次隐藏时记录；嵌套/重复隐藏不得覆盖成 'none'
    if (style && !hiddenDisplayMemo.has(node)) hiddenDisplayMemo.set(node, style.display || '');
    node.setAttribute('hidden', '');
    if (style) style.display = 'none';
    return;
  }
  node.removeAttribute('hidden');
  if (!style) return;
  if (!hiddenDisplayMemo.has(node)) return;
  const prev = hiddenDisplayMemo.get(node);
  hiddenDisplayMemo.delete(node);
  style.display = prev ?? '';
}

/** 当前是否被 setHidden 判为隐藏（读属性，不读内联样式）。 */
export function isHidden(node) {
  return Boolean(node && typeof node.hasAttribute === 'function' && node.hasAttribute('hidden'));
}

export function on(node, type, fn, opts) {
  if (!node || typeof node.addEventListener !== 'function') return () => {};
  node.addEventListener(type, fn, opts);
  return () => {
    try { node.removeEventListener(type, fn, opts); } catch { /* 已卸载 */ }
  };
}

export function cssEscape(value) {
  const s = String(value ?? '');
  if (globalThis.CSS && typeof globalThis.CSS.escape === 'function') return globalThis.CSS.escape(s);
  return s.replace(/["\\]/g, '\\$&');
}

const ZERO_RECT = Object.freeze({
  x: 0, y: 0, w: 0, h: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0,
});

/** 归一化的视口矩形；没有布局信息时返回全零（动画据此降级为即时切换，不会飞到错误位置）。 */
export function rectOf(node) {
  if (!node || typeof node.getBoundingClientRect !== 'function') return { ...ZERO_RECT };
  let r;
  try { r = node.getBoundingClientRect(); } catch { return { ...ZERO_RECT }; }
  if (!r) return { ...ZERO_RECT };
  const left = Number(r.left ?? r.x) || 0;
  const top = Number(r.top ?? r.y) || 0;
  const width = Number(r.width) || 0;
  const height = Number(r.height) || 0;
  return {
    x: left, y: top, w: width, h: height,
    left, top, width, height, right: left + width, bottom: top + height,
  };
}

export function sizeOf(node, fallback = { width: 0, height: 0 }) {
  if (!node) return { ...fallback };
  return {
    width: Number(node.clientWidth) || fallback.width,
    height: Number(node.clientHeight) || fallback.height,
  };
}

export function setVar(node, name, value) {
  if (!node || !node.style) return;
  if (typeof node.style.setProperty === 'function') node.style.setProperty(name, value);
  else node.style[name] = value;
}

export function icon(doc, name, size = 20) {
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', 'wb-lib-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of ICON_PATHS[name] || []) {
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const trimNum = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10));

/** 卡片与详情显示的尺寸：统一宽×深，短边在前；若提供高（片），追加 · 高 H 片 (B 砖)。 */
export function formatSize(size, h = null) {
  if (!Array.isArray(size) || size.length < 2) return '—';
  const a = Number(size[0]);
  const b = Number(size[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return '—';
  const [x, y] = a <= b ? [a, b] : [b, a];
  const base = `${trimNum(x)}×${trimNum(y)}`;
  if (h == null || !Number.isFinite(Number(h))) return base;
  const numH = Number(h);
  const brickStr = numH % 3 === 0 ? ` (${trimNum(numH / 3)} 砖)` : '';
  return `${base} · 高 ${trimNum(numH)} 片${brickStr}`;
}

/** 颜色只来自 catalog/colors.json；缺项给中性占位，不自造颜色码。 */
export function colorInfo(colors, code) {
  const key = String(code);
  const row = (colors && colors[key]) || null;
  return {
    code: Number(code),
    hex: row?.hex || '#D0D4DA',
    zh: row?.zh || row?.name || `颜色 ${key}`,
    name: row?.name || '',
    alpha: row?.alpha ?? 1,
  };
}

export function colorRows(colors = {}) {
  return Object.entries(colors || {})
    .map(([code, row]) => ({
      code: Number(code),
      hex: row?.hex || '#D0D4DA',
      zh: row?.zh || row?.name || `颜色 ${code}`,
      name: row?.name || '',
      alpha: row?.alpha ?? 1,
    }))
    .filter((c) => Number.isFinite(c.code))
    .sort((a, b) => a.code - b.code);
}

export function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable === true;
}

const FOCUS_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function focusables(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  let list = [];
  try { list = [...root.querySelectorAll(FOCUS_SELECTOR)]; } catch { return []; }
  return list.filter((n) => {
    if (n.hasAttribute?.('hidden')) return false;
    if (typeof n.getClientRects === 'function') {
      try { return n.getClientRects().length > 0; } catch { return true; }
    }
    return true;
  });
}

/**
 * 弹窗焦点圈闭（PRD §9：弹窗焦点圈闭，关闭归还焦点）。
 * Tab 在首尾之间循环；没有可聚焦元素时把焦点留在弹窗本身。
 */
export function trapFocus(doc, root) {
  function onKey(e) {
    if (e.key !== 'Tab') return;
    const list = focusables(root);
    if (!list.length) {
      e.preventDefault?.();
      root.focus?.();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = doc.activeElement;
    if (e.shiftKey && (active === first || !root.contains?.(active))) {
      e.preventDefault?.();
      last.focus?.();
    } else if (!e.shiftKey && (active === last || !root.contains?.(active))) {
      e.preventDefault?.();
      first.focus?.();
    }
  }
  if (typeof doc?.addEventListener === 'function') doc.addEventListener('keydown', onKey, true);
  return () => {
    try { doc.removeEventListener('keydown', onKey, true); } catch { /* doc 已卸载 */ }
  };
}

export function nextFrame(fn) {
  if (typeof globalThis.requestAnimationFrame === 'function') return globalThis.requestAnimationFrame(fn);
  return setTimeout(fn, 0);
}

export function timeout(ms) {
  const wait = Math.max(0, Number(ms) || 0);
  if (!wait) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, wait));
}
