// 装配 UI 的极简 DOM 工具。只在工厂函数内部调用，模块顶层不触碰 document，
// 因此本目录下的纯函数模块可以在 node --test 里直接 import。
//
// 规则：所有类名统一 `wb-asm-` 前缀（见 docs/workbench-plan/PRD.md §2），
// 不修改 src/viewer/style.css，其它模块的样式一律不接管。

export function docOf(mount) {
  return (mount && mount.ownerDocument) || globalThis.document;
}

/**
 * 建元素。
 * @param {Document} doc
 * @param {string} tag
 * @param {object} attrs class / text / dataset / on* / 其余走 setAttribute
 * @param {Array|Node|string} children
 */
export function el(doc, tag, attrs = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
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

export function setHidden(node, hidden) {
  if (!node) return;
  if (hidden) {
    node.setAttribute('hidden', '');
    node.style.display = 'none';
  } else {
    node.removeAttribute('hidden');
    node.style.display = '';
  }
}

/** 记录焦点（重绘前调用），返回恢复函数。避免属性面板输入框在重绘后丢焦点。 */
export function keepFocus(mount) {
  const doc = docOf(mount);
  const active = doc.activeElement;
  if (!active || !mount.contains(active)) return () => {};
  const field = active.getAttribute('data-wb-asm-field');
  if (!field) return () => {};
  const start = active.selectionStart;
  const end = active.selectionEnd;
  return () => {
    const next = mount.querySelector(`[data-wb-asm-field="${cssEscape(field)}"]`);
    if (!next) return;
    next.focus();
    if (typeof start === 'number' && next.setSelectionRange) {
      try { next.setSelectionRange(start, end); } catch { /* number input 不支持，忽略 */ }
    }
  };
}

function cssEscape(value) {
  if (globalThis.CSS && typeof globalThis.CSS.escape === 'function') return globalThis.CSS.escape(value);
  return String(value).replace(/["\\]/g, '\\$&');
}

/**
 * 键盘事件是否发生在**正在编辑文本**的控件里（PRD §9：输入框编辑时不响应快捷键）。
 *
 * 只挡真正的文字输入：range/checkbox/radio/button 这类「控件」不是文字编辑，
 * 在它们上面按 Esc/Ctrl+Z 仍然应该是全局语义。
 * 历史上这里把一切 INPUT 都算作可编辑，于是滑块拖到一半按 Esc 被整个吞掉
 *（关节预览取消不了，接着松手就提交了非法预览）。
 */
export function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.isContentEditable === true) return true;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const type = String(target.type || 'text').toLowerCase();
  // 非文本型 input 不参与「编辑中」判定
  return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file'].includes(type);
}
