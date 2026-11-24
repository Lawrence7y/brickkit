// 工具条（PRD §3.3 + 2026-10-29 体验修订）：
//   · 左侧悬浮竖条：默认只放「选择」「涂色」，**显示中文名**；快捷键只作辅助提示；
//   · 其余工具（移动 / 旋转 / 接口）在选中零件后就地出现，或按快捷键进入——
//     不再把 5 个纯图标按钮一起堆给新手（用户反馈「学习成本过高」）；
//   · 右上「检查」按钮，带错误/警告数量徽标（数量由主会话通过 setChecks 注入）；
//   · 右下「放大」「缩小」「适合模型」「重置视角」；
//   · 底部右侧常驻「撤销」「重做」，按 canUndo/canRedo 禁用并带 aria-label。
//
// 图标全部 SVG + 中文 aria-label；选中状态同时用 aria-pressed、图标底色和文字提示表达，不只靠颜色。

import { TOOLS } from '../contracts.js';
import { el, clear, setHidden } from './dom.js';
import { icon } from './icons.js';

const TOOL_ICON = { select: 'select', move: 'move', rotate: 'rotate', paint: 'paint', connector: 'connector' };
const TOOL_HINT = {
  select: '选择零件',
  move: '移动零件',
  rotate: '旋转零件',
  paint: '涂色：移过预览，点击上色',
  connector: '查看连接接口',
};
const TOOL_KEY = Object.fromEntries(TOOLS.map((t) => [t.id, t.key]));

/**
 * 默认出现在工具条上的工具（2026-10-29 体验修订）。
 *
 * 用户反馈「学习成本过高」：旧版把 5 个工具全平铺，每个只显示图标 + V/G/R/C/I，
 * 新手既看不出图标含义，也得先记住按键。修订要求：工具条**显示中文名称**、
 * 默认只留「选择」「涂色」，其余进入「选中零件后的就地工具」。
 * 移动 / 旋转 / 接口仍然是可用工具（快捷键与就地按钮都能进），只是不再堆在默认界面。
 */
export const DEFAULT_RAIL_TOOLS = Object.freeze(['select', 'paint']);

/**
 * 检查徽标文案（纯函数）。
 * @param {{errors:number, warnings:number}} checks
 */
export function checkBadgeText(checks = {}) {
  const e = Math.max(0, Number(checks.errors) || 0);
  const w = Math.max(0, Number(checks.warnings) || 0);
  if (!e && !w) return '检查';
  const parts = [];
  if (e) parts.push(`${e} 错误`);
  if (w) parts.push(`${w} 警告`);
  return `检查 · ${parts.join('，')}`;
}

export function checkBadgeLevel(checks = {}) {
  const e = Math.max(0, Number(checks.errors) || 0);
  const w = Math.max(0, Number(checks.warnings) || 0);
  if (e) return 'error';
  if (w) return 'warn';
  return 'ok';
}

/**
 * 把 core.validate() 的报告折成徽标需要的计数。
 * 只数 errors/warnings，不吞掉内容——细节仍由主会话的「检查」面板展示。
 * @param {{errors?: any[], warnings?: any[]}} report
 */
export function checksFromReport(report = {}) {
  return {
    errors: Array.isArray(report.errors) ? report.errors.length : 0,
    warnings: Array.isArray(report.warnings) ? report.warnings.length : 0,
  };
}

/**
 * @param {object} opts {
 *   mounts: { toolbar, hud },   // toolbar：左侧竖条容器；hud：底部右侧（撤销/重做）容器
 *   events, scene,
 *   view: { zoomIn?, zoomOut?, fitModel?, resetView? },   // 主会话注入的相机回调
 *   getTool: () => string,
 *   setTool: (id) => void,
 *   canUndo: () => boolean,
 *   canRedo: () => boolean,
 *   onUndo: () => void,
 *   onRedo: () => void,
 *   onOpenChecks: () => void,
 *   checks?: {errors, warnings},
 * }
 */
export function createToolbar({
  mounts, events, view = {}, getTool, setTool, canUndo, canRedo, onUndo, onRedo, onOpenChecks, checks = { errors: 0, warnings: 0 },
}) {
  const doc = mounts.toolbar.ownerDocument;

  // ── 左侧竖工具条
  const rail = el(doc, 'div', { class: 'wb-asm-rail wb-asm-card', role: 'toolbar', 'aria-label': '工具', 'aria-orientation': 'vertical' });
  const hint = el(doc, 'div', { class: 'wb-asm-rail-hint', 'aria-live': 'polite' });
  const buttons = new Map();
  for (const t of TOOLS) {
    const primary = DEFAULT_RAIL_TOOLS.includes(t.id);
    const btn = el(doc, 'button', {
      type: 'button',
      // 中文名是主标签；快捷键只在 title/提示里作辅助
      class: `wb-asm-tool${primary ? '' : ' wb-asm-tool--more'}`,
      'aria-label': `${t.label}（快捷键 ${t.key}）`,
      'aria-pressed': 'false',
      title: `${t.label}（快捷键 ${t.key}）`,
      dataset: { tool: t.id },
      hidden: !primary,
      onclick: () => setTool(t.id),
    }, [
      icon(doc, TOOL_ICON[t.id] || 'select', 20),
      el(doc, 'span', { class: 'wb-asm-tool-label', text: t.label }),
    ]);
    buttons.set(t.id, btn);
    rail.append(btn);
  }
  mounts.toolbar.append(rail);
  mounts.toolbar.append(hint);

  // ── 右上：检查
  const checkBtn = el(doc, 'button', {
    type: 'button', class: 'wb-asm-check wb-asm-card', 'aria-label': '检查',
    onclick: () => onOpenChecks?.(),
  });
  const checkIcon = icon(doc, 'check', 18);
  const checkText = el(doc, 'span', { class: 'wb-asm-check-text' });
  const checkBadge = el(doc, 'span', { class: 'wb-asm-check-badge', 'aria-hidden': 'true' });
  checkBtn.append(checkIcon, checkText, checkBadge);
  mounts.toolbar.append(checkBtn);

  // ── 右下：视角
  const viewBar = el(doc, 'div', { class: 'wb-asm-viewbar wb-asm-card', role: 'group', 'aria-label': '视角' });
  const viewBtns = [
    ['放大', 'zoomIn', () => view.zoomIn?.()],
    ['缩小', 'zoomOut', () => view.zoomOut?.()],
    ['适合模型', 'fit', () => view.fitModel?.()],
    ['重置视角', 'reset', () => view.resetView?.()],
  ].map(([label, ic, fn]) => {
    const btn = el(doc, 'button', {
      type: 'button', class: 'wb-asm-iconbtn', 'aria-label': label, title: label, onclick: fn,
    }, [icon(doc, ic, 18)]);
    viewBar.append(btn);
    return btn;
  });
  mounts.toolbar.append(viewBar);

  // ── 底部右侧：撤销/重做
  const history = el(doc, 'div', { class: 'wb-asm-history wb-asm-card', role: 'group', 'aria-label': '历史' });
  const undoBtn = el(doc, 'button', {
    type: 'button', class: 'wb-asm-iconbtn', 'aria-label': '撤销（Ctrl/⌘+Z）', title: '撤销（Ctrl/⌘+Z）',
    onclick: () => onUndo?.(),
  }, [icon(doc, 'undo', 18)]);
  const redoBtn = el(doc, 'button', {
    type: 'button', class: 'wb-asm-iconbtn', 'aria-label': '重做（Shift+Z）', title: '重做（Shift+Z）',
    onclick: () => onRedo?.(),
  }, [icon(doc, 'redo', 18)]);
  history.append(undoBtn, redoBtn);
  mounts.hud.append(history);

  let badge = { ...checks };

  function paintChecks() {
    const text = checkBadgeText(badge);
    const level = checkBadgeLevel(badge);
    checkText.textContent = text;
    checkBtn.dataset.level = level;
    checkBtn.setAttribute('aria-label', text);
    checkBtn.title = text;
    const total = (Number(badge.errors) || 0) + (Number(badge.warnings) || 0);
    checkBadge.textContent = total ? String(total) : '';
    setHidden(checkBadge, !total);
    checkBadge.className = `wb-asm-check-badge is-${level}`;
  }

  function paintTool() {
    const id = getTool ? getTool() : 'select';
    for (const [tid, btn] of buttons) {
      const on = tid === id;
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.classList.toggle('is-active', on);
      // 通过快捷键/就地按钮切到非默认工具时，把它**显示出来**并保持高亮，
      // 否则用户按了 G 却看不到当前处于「移动」，只能靠猜。
      if (on && DEFAULT_RAIL_TOOLS.includes(tid)) btn.hidden = false;
      else if (!DEFAULT_RAIL_TOOLS.includes(tid)) btn.hidden = !on;
    }
    clear(hint);
    hint.append(el(doc, 'span', { class: 'wb-asm-rail-hint-text', text: TOOL_HINT[id] || '' }));
    // 快捷键降级为辅助提示（小号灰字），不再是唯一线索
    hint.append(el(doc, 'kbd', { class: 'wb-asm-kbd', text: TOOL_KEY[id] || '', 'aria-hidden': 'true', title: '快捷键（辅助）' }));
  }

  function paintHistory() {
    const u = canUndo ? Boolean(canUndo()) : false;
    const r = canRedo ? Boolean(canRedo()) : false;
    undoBtn.disabled = !u;
    redoBtn.disabled = !r;
    undoBtn.setAttribute('aria-disabled', u ? 'false' : 'true');
    redoBtn.setAttribute('aria-disabled', r ? 'false' : 'true');
  }

  paintChecks();
  paintTool();
  paintHistory();

  const offs = [
    events.on('tool:changed', paintTool),
    events.on('history:changed', paintHistory),
    events.on('document:changed', paintHistory),
    events.on('check:changed', (p) => { badge = p || badge; paintChecks(); }),
  ];

  return {
    render() { paintTool(); paintChecks(); paintHistory(); },
    setChecks(next) { badge = { errors: 0, warnings: 0, ...(next || {}) }; paintChecks(); },
    getChecks() { return { ...badge }; },
    get elements() { return { rail, checkBtn, viewBar, history, viewBtns }; },
    dispose() { for (const off of offs) off(); rail.remove(); checkBtn.remove(); viewBar.remove(); history.remove(); hint.remove(); },
  };
}
