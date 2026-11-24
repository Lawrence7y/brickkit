// 涂色（PRD §6）：左侧 C 按钮打开下方色板（常用色 + 全部颜色），显示色名/编号。
//
// 规则：
//   · 鼠标移过零件**仅预览**（scene.setPaintHover / applyColorPreview），点击才提交；
//   · 空白点击不改色（hitId 为 null 时保持当前预览，不提交）；
//   · 可连续涂色；Esc 退出涂色；
//   · 多选时提供「应用到所选 N 件」单独确认；
//   · 颜色更改只发 set-color op，不改位置/连接。
//
// 2026-10-31 面板结构修订（用户反馈「选了下部的颜色就要滚回顶部才能点应用」）：
//   · **只有颜色列表滚动**（.wb-asm-paint-body），标题栏与「应用/取消」操作条固定可见；
//   · 操作条永远在面板底部（DOM 顺序 = 视觉顺序），内容再长也不会把它顶走；
//   · 键盘：色块是 roving tabindex 的 radiogroup，方向键在色格间移动、Home/End 跳首尾，
//     Tab 只在「色块组 → 应用 → 取消」之间走，不会要按几十次才到应用。

import { WIREFRAME_GRAY } from '../contracts.js';
import { el, clear, setHidden } from './dom.js';
import { icon } from './icons.js';

/** 常用色（全部取自 catalog/colors.json，不自造颜色码）。 */
export const COMMON_COLORS = Object.freeze([4, 14, 15, 0, 1, 2, 71, 72, 25, 29, 26, 28]);

/**
 * 色板视图模型（纯函数）：常用色在前，全部色按颜色码数字升序。
 * @param {object} colors catalog.colors
 */
export function renderPaletteModel(colors = {}, { common = COMMON_COLORS } = {}) {
  const all = Object.entries(colors || {})
    .map(([code, row]) => ({
      code: Number(code),
      name: row?.name || `颜色 ${code}`,
      zh: row?.zh || '',
      hex: row?.hex || '#D0D4DA',
      alpha: row?.alpha ?? 1,
      label: `${row?.zh || row?.name || `颜色 ${code}`}（${code}）`,
    }))
    .filter((c) => Number.isFinite(c.code))
    .sort((a, b) => a.code - b.code);
  const byCode = new Map(all.map((c) => [c.code, c]));
  const commonRows = common.map((c) => byCode.get(c)).filter(Boolean);
  return {
    common: commonRows,
    all,
    // 灰模颜色不是可选涂装色，单独标注
    wireframeGray: WIREFRAME_GRAY,
  };
}

/**
 * 创建涂色面板。
 * @param {object} opts {
 *   mount, events, scene, document, colors,
 *   getSelection: () => string[],
 *   setSelection: (ids) => void,
 *   flash: (text, bad) => void,
 *   onExit?: () => void,   // Esc / 关闭时回到选择工具
 * }
 */
export function createPaintPanel({
  mount, events, scene, document: doc, colors, getSelection, setSelection, flash, onExit,
}) {
  const d = mount.ownerDocument;
  const palette = renderPaletteModel(colors);
  let color = null;          // 当前选中色码
  let hoverId = null;        // 当前悬停零件
  let open = false;
  let eyedropper = false;    // 吸管模式：点模型吸取颜色
  let instantApply = false;  // 点色直改：选色时立即应用于当前选中零件

  const root = el(d, 'div', {
    class: 'wb-asm-paint wb-asm-card', hidden: true, role: 'group', 'aria-label': '涂色色板',
  });

  const head = el(d, 'div', { class: 'wb-asm-paint-head' });
  const title = el(d, 'span', { class: 'wb-asm-paint-title', text: '涂色' });
  const hint = el(d, 'span', { class: 'wb-asm-hint', text: '移过零件预览，点击才上色' });
  const eyedropperBtn = el(d, 'button', {
    type: 'button',
    class: 'wb-asm-btn wb-asm-btn--sm wb-asm-eyedropper',
    'data-act': 'eyedropper',
    'aria-pressed': 'false',
    title: '从模型零件吸取颜色',
    onclick: () => { setEyedropper(!eyedropper); },
  }, [el(d, 'span', { text: '吸管' })]);
  const closeBtn = el(d, 'button', {
    type: 'button', class: 'wb-asm-iconbtn', 'aria-label': '退出涂色',
    onclick: () => { exit(); },
  }, [icon(d, 'close', 16)]);
  head.append(title, hint, eyedropperBtn, closeBtn);

  // 颜色列表是**唯一**滚动区；head / foot 固定，操作条不会被长列表顶出视口。
  const body = el(d, 'div', { class: 'wb-asm-paint-body', role: 'radiogroup', 'aria-label': '颜色' });
  const applied = el(d, 'div', { class: 'wb-asm-paint-applied' });
  const instantInput = el(d, 'input', {
    type: 'checkbox',
    onchange: () => { instantApply = Boolean(instantInput.checked); },
  });
  const instantLabel = el(d, 'label', {
    class: 'wb-asm-paint-instant',
    title: '开启后点击色块将直接为当前选中零件上色',
  }, [instantInput, el(d, 'span', { text: '点色直改' })]);
  const cancelBtn = el(d, 'button', {
    type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost wb-asm-paint-cancel', 'aria-label': '取消涂色',
    onclick: () => { exit(); },
  }, [el(d, 'span', { text: '取消' })]);
  const foot = el(d, 'div', { class: 'wb-asm-paint-foot' }, [applied, instantLabel, cancelBtn]);
  root.append(head, body, foot);
  mount.append(root);

  function setEyedropper(on) {
    eyedropper = Boolean(on);
    eyedropperBtn.setAttribute('aria-pressed', eyedropper ? 'true' : 'false');
    eyedropperBtn.classList.toggle('is-active', eyedropper);
    hint.textContent = eyedropper ? '点模型中的零件吸取它的颜色' : '移过零件预览，点击才上色';
    if (eyedropper) {
      scene?.applyColorPreview?.(previewIds(), null);
      scene?.setPaintHover?.(null);
    }
  }

  /** 所有色块按钮，按视觉顺序；用于 roving tabindex 与方向键移动。 */
  let swatchButtons = [];
  /** 读色号：用 getAttribute 而不是 dataset（最小 DOM 桩里 dataset 只覆盖 data-* 赋值的子集）。 */
  const codeOf = (btn) => Number(btn?.getAttribute?.('data-color'));
  let focusCode = null;      // 键盘焦点所在的色码（不改变已选颜色）

  function swatchRow(labelText, rows, cls) {
    if (!rows.length) return null;
    const wrap = el(d, 'div', { class: `wb-asm-paint-group ${cls || ''}` });
    wrap.append(el(d, 'div', { class: 'wb-asm-paint-group-label', text: labelText }));
    const grid = el(d, 'div', { class: 'wb-asm-swatches', role: 'presentation' });
    for (const c of rows) {
      const btn = el(d, 'button', {
        type: 'button',
        class: `wb-asm-swatch-btn${c.code === color ? ' is-active' : ''}`,
        role: 'radio',
        'data-color': String(c.code),
        'aria-label': `涂成${c.label}`,
        'aria-checked': c.code === color ? 'true' : 'false',
        title: c.label,
        onclick: () => {
          focusCode = c.code;
          if (eyedropper) setEyedropper(false);
          selectColor(c.code);
          if (instantApply && previewIds().length > 0) applyToSelection();
        },
      }, [
        el(d, 'span', { class: 'wb-asm-swatch', style: `--wb-asm-c:${c.hex}${c.alpha < 1 ? ';opacity:.6' : ''}`, 'aria-hidden': 'true' }),
        el(d, 'span', { class: 'wb-asm-swatch-name', text: c.zh || c.name }),
        el(d, 'span', { class: 'wb-asm-swatch-code', text: String(c.code) }),
      ]);
      swatchButtons.push(btn);
      grid.append(btn);
    }
    wrap.append(grid);
    return wrap;
  }

  /**
   * 只重建颜色列表（面板打开、颜色表变化时）。**选中色变化不重建列表**——
   * 重建会把滚动位置和键盘焦点一起丢掉，这正是「选了下部颜色就跳回顶部」的根因。
   */
  function buildList() {
    const keepScroll = body.scrollTop;
    clear(body);
    swatchButtons = [];
    const common = swatchRow('常用色', palette.common, 'is-common');
    const all = swatchRow('全部颜色', palette.all, 'is-all');
    if (common) body.append(common);
    if (all) body.append(all);
    updateActive();
    body.scrollTop = keepScroll;
  }

  /** 选中态就地更新：只改 class / aria-checked / tabindex，不动 DOM 结构。 */
  function updateActive() {
    for (const b of swatchButtons) {
      const on = codeOf(b) === color;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    }
    applyRovingTabindex();
  }

  /** 底部操作条：当前色 + 应用到所选 + 取消。始终可见（它是面板的固定尾栏）。 */
  function renderFoot() {
    const sel = getSelection ? getSelection() : [];
    clear(applied);
    // 当前色写在操作条上：用户滚到列表下部时也能确认「应用的是哪一个色」
    const current = color === null ? null : palette.all.find((c) => c.code === color)
      || palette.common.find((c) => c.code === color);
    if (current) {
      applied.append(el(d, 'span', { class: 'wb-asm-swatch', style: `--wb-asm-c:${current.hex}${current.alpha < 1 ? ';opacity:.6' : ''}`, 'aria-hidden': 'true' }));
      applied.append(el(d, 'span', { class: 'wb-asm-hint wb-asm-paint-current', text: `当前色：${current.zh || current.name}（${current.code}）` }));
    } else {
      applied.append(el(d, 'span', { class: 'wb-asm-hint', text: '还没选颜色' }));
    }
    if (sel.length > 1) {
      applied.append(el(d, 'button', {
        type: 'button', class: 'wb-asm-btn wb-asm-btn--primary', 'aria-label': applySelectionLabel(sel.length),
        disabled: color === null ? true : null,
        onclick: () => applyToSelection(),
      }, [el(d, 'span', { text: applySelectionLabel(sel.length) })]));
    } else if (sel.length === 1) {
      applied.append(el(d, 'button', {
        type: 'button', class: 'wb-asm-btn', 'aria-label': '应用到所选 1 件',
        disabled: color === null ? true : null,
        onclick: () => applyToSelection(),
      }, [el(d, 'span', { text: '应用到所选 1 件' })]));
    } else {
      applied.append(el(d, 'span', { class: 'wb-asm-hint', text: '点零件直接上色；也可以先选择再应用。' }));
    }
  }

  function repaint() {
    buildList();
    renderFoot();
  }

  /**
   * Roving tabindex：整组色块只有一个 Tab 停靠点。
   * 否则色板有 40+ 个按钮，Tab 要按几十次才能到「应用」——「应用按钮够不到」的另一半。
   * 停靠点优先最后一个键盘焦点色，其次是当前选中色，最后是第一块。
   */
  function applyRovingTabindex() {
    if (!swatchButtons.length) return;
    const codes = swatchButtons.map((b) => String(codeOf(b)));
    let idx = focusCode !== null ? codes.indexOf(String(focusCode)) : -1;
    if (idx < 0 && color !== null) idx = codes.indexOf(String(color));
    if (idx < 0) idx = 0;
    swatchButtons.forEach((b, i) => { b.tabIndex = i === idx ? 0 : -1; });
  }

  /** 方向键 / Home / End 在色格间移动（radiogroup 语义：移动即选中）。 */
  function moveFocus(delta, { absolute } = {}) {
    if (!swatchButtons.length) return false;
    const codes = swatchButtons.map((b) => String(codeOf(b)));
    let idx = focusCode !== null ? codes.indexOf(String(focusCode)) : -1;
    if (idx < 0 && color !== null) idx = codes.indexOf(String(color));
    if (idx < 0) idx = 0;
    let next;
    if (absolute === 'start') next = 0;
    else if (absolute === 'end') next = swatchButtons.length - 1;
    else next = (idx + delta + swatchButtons.length) % swatchButtons.length;
    const btn = swatchButtons[next];
    focusCode = codeOf(btn);
    selectColor(focusCode);
    btn.focus?.({ preventScroll: false });
    // 键盘选中后把该色块滚进可视区（列表可能是唯一滚动区，父级不会自动滚）
    btn.scrollIntoView?.({ block: 'nearest' });
    return true;
  }

  function selectColor(code) {
    color = code;
    // 只预览选中集的颜色；悬停那件由 hover() 单独预览，不在这里重复发指令
    scene?.applyColorPreview?.(previewIds(), code);
    updateActive();
    renderFoot();
  }
  function previewIds() {
    return getSelection ? getSelection() : [];
  }

  function applyToSelection() {
    const ids = previewIds().filter(Boolean);
    if (!ids.length || color === null) return { ok: false, reason: 'no-selection' };
    return commitColor(ids, color);
  }

  /** 真实提交：只发 set-color；随后由 scene 统一改材质。 */
  function commitColor(ids, code) {
    const res = doc.commitTransaction({ label: '涂色', ops: [{ op: 'set-color', ids, color: code }], selectionAfter: ids });
    if (!res.ok) {
      flash?.(res.errors?.[0]?.msg || '涂色失败', true);
      return { ok: false, reason: 'rejected', errors: res.errors };
    }
    scene?.persistColor?.(ids, code);
    return { ok: true, revision: res.revision };
  }

  /**
   * 点击零件。空白点击不改色（不提交）。
   * @param {string|null} id
   */
  function clickPart(id) {
    if (!open) return { ok: false, reason: 'closed' };
    if (!id) return { ok: false, reason: 'blank' };
    if (eyedropper) {
      const snap = doc?.modelSnapshot ? doc.modelSnapshot() : (doc?.model || {});
      const part = (snap?.parts || []).find((p) => p.id === id);
      if (!part) return { ok: false, reason: 'missing-part' };
      setEyedropper(false);
      selectColor(part.color);
      const info = palette.all.find((c) => c.code === part.color);
      flash?.(`已吸取颜色：${info ? `${info.zh || info.name}（${part.color}）` : part.color}`, false);
      return { ok: true, picked: part.color };
    }
    if (color === null) {
      flash?.('先选一个颜色', false);
      return { ok: false, reason: 'no-color' };
    }
    const sel = previewIds();
    // 多选时点击已选零件 → 应用到所选（PRD §6 单独确认按钮同样可用）
    const ids = sel.includes(id) && sel.length > 1 ? sel : [id];
    return commitColor(ids, color);
  }

  function hover(id) {
    hoverId = id || null;
    scene?.setPaintHover?.(hoverId);
    if (eyedropper) return;
    if (hoverId && color !== null) scene?.applyColorPreview?.([hoverId], color);
    else if (hoverId) scene?.applyColorPreview?.([hoverId], null);
  }

  function show(opts = {}) {
    open = true;
    instantApply = Boolean(opts?.instantApply);
    instantInput.checked = instantApply;
    setEyedropper(false);
    setHidden(root, false);
    scene?.setPaintHover?.(null);
    repaint();
  }

  function hide() {
    open = false;
    hoverId = null;
    setEyedropper(false);
    setHidden(root, true);
    scene?.setPaintHover?.(null);
    scene?.applyColorPreview?.(previewIds(), null);
  }

  function exit() {
    hide();
    onExit?.();
  }

  const onKey = (e) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      exit();
    }
  };
  mount.ownerDocument.addEventListener('keydown', onKey);

  // 色块组的键盘导航（只在焦点位于色板内时接管，避免影响全局快捷键）
  const onGridKey = (e) => {
    if (!open) return;
    const t = e.target;
    const inGrid = t && t.classList && t.classList.contains('wb-asm-swatch-btn');
    if (!inGrid) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); moveFocus(1); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); moveFocus(-1); }
    else if (e.key === 'Home') { e.preventDefault(); moveFocus(0, { absolute: 'start' }); }
    else if (e.key === 'End') { e.preventDefault(); moveFocus(0, { absolute: 'end' }); }
  };
  body.addEventListener('keydown', onGridKey);

  repaint();

  return {
    show,
    hide,
    clickPart,
    hover,
    get color() { return color; },
    setColor: selectColor,
    render: repaint,
    isOpen: () => open,
    get element() { return root; },
    dispose() {
      mount.ownerDocument.removeEventListener('keydown', onKey);
      root.remove();
    },
  };
}

/** 多选涂色的按钮文案（面板内部与索引可复用同一句话，避免两处文案漂移）。 */
export function applySelectionLabel(count) {
  return `应用到所选 ${count} 件`;
}
