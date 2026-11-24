// 待选条（PRD §3.2）：单行横向滚动卡片 + 左侧固定区。
//
// 规则（与 tray-store 保持单一事实来源）：
//   · 同件同色合并、同件异色分卡——合并逻辑只在 tray-store 里，这里只读 list()；
//   · 有限库存耗尽时卡片禁用取件并显示「已用完」；
//   · 名称统一「待选区」，不出现「候选区」；
//   · 卡片菜单三项：设置颜色与数量 / 复制为其他颜色 / 移出待选区。

import { WORKBENCH_EVENTS, WIREFRAME_GRAY, messageOf, ERROR_CODES } from '../contracts.js';
import { docOf, el, icon, on, clear, colorInfo, colorRows } from './dom.js';
import { flyToTray, currentMotion } from './detail-transition.js';
import { displayNameText } from '../identity.js';

const CARD_SIZE = 88;
const THUMB_HEIGHT = 60;

/**
 * 待选卡拖拽的自定义 DataTransfer 类型（与 src/viewer/main.js 的 DND_TRAY_TYPE 同一字符串）。
 * 两处必须一致：主会话的 stage drop 用它区分「内部待选卡」与「外部文件」。
 */
export const DRAG_TYPE = 'application/x-brickkit-tray-card';

let _activeDraggingCard = null;
export function getActiveDraggingCard() { return _activeDraggingCard; }

export function createTrayBar({
  mount, settingsMount = null, events, tray, thumbnails, catalogIndex, colors = {},
  onTake = null, onSettings = null, onOpenSettings = null, onRemove = null, onOpenLibrary = null,
  onLoadStarterPack = null,
}) {
  const doc = docOf(mount);
  const root = el(doc, 'div', { class: 'wb-tray' });

  // ── 左侧固定区
  const libBtn = el(doc, 'button', {
    type: 'button', class: 'wb-tray-libbtn', title: '打开零件库 (L)',
    onclick: () => (onOpenLibrary ? onOpenLibrary() : null),
  }, [icon(doc, 'library', 18), el(doc, 'span', { text: '零件库' })]);
  const countEl = el(doc, 'span', { class: 'wb-tray-count', text: '待选 0 种' });
  const toggleBtn = el(doc, 'button', {
    type: 'button', class: 'wb-tray-toggle',
    title: '收起/展开待选区',
    'aria-label': '收起/展开待选区',
    onclick: () => {
      const isCollapsed = root.classList.toggle('is-collapsed');
      toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
      toggleBtn.title = isCollapsed ? '展开待选区' : '收起待选区';
      toggleBtn.textContent = isCollapsed ? '展开▾' : '收起▴';
    },
    text: '收起▴',
  });
  const lead = el(doc, 'div', { class: 'wb-tray-lead' }, [libBtn, countEl, toggleBtn]);

  // ── 右侧滚动区
  const strip = el(doc, 'div', { class: 'wb-tray-strip', role: 'list', 'aria-label': '待选零件' });
  const leftArrow = el(doc, 'button', {
    type: 'button', class: 'wb-tray-arrow wb-tray-arrow--l', 'aria-label': '向前滚动待选区',
    onclick: () => scrollBy(-1),
  }, [icon(doc, 'chevronLeft', 16)]);
  const rightArrow = el(doc, 'button', {
    type: 'button', class: 'wb-tray-arrow wb-tray-arrow--r', 'aria-label': '向后滚动待选区',
    onclick: () => scrollBy(1),
  }, [icon(doc, 'chevronRight', 16)]);

  const stockBtn = el(doc, 'button', {
    type: 'button', class: 'wb-tray-stock',
    onclick: () => {
      const next = tray.list()[0]?.stockMode === 'limited' ? 'unlimited' : 'limited';
      tray.setStockMode(next);
    },
  });

  const scroller = el(doc, 'div', { class: 'wb-tray-scroll' }, [strip]);
  const body = el(doc, 'div', { class: 'wb-tray-body' }, [leftArrow, scroller, rightArrow, stockBtn]);
  root.append(lead, body);

  // ── 空态
  // 修订规格：空态只显示一句可执行的中文指引（「从零件库挑选零件，再从待选区取出搭建」），
  // 不用长说明书或强制教学替代易用交互。
  const empty = el(doc, 'div', { class: 'wb-tray-empty', hidden: true }, [
    el(doc, 'span', { class: 'wb-tray-emptybrick', 'aria-hidden': 'true' }),
    el(doc, 'span', { text: '从零件库挑选零件，再从待选区取出搭建' }),
    el(doc, 'div', { class: 'wb-tray-empty-actions' }, [
      el(doc, 'button', {
        type: 'button', class: 'wb-lib-btn wb-lib-btn--primary',
        onclick: () => (onOpenLibrary ? onOpenLibrary() : null),
        text: '打开零件库',
      }),
      ...(onLoadStarterPack ? [el(doc, 'button', {
        type: 'button', class: 'wb-lib-btn wb-tray-starter',
        onclick: () => onLoadStarterPack(),
        text: '装入常用基础砖',
      })] : []),
    ]),
  ]);
  root.append(empty);

  // ── 设置面板（「设置零件」：支持挂载到外部层以防被侧栏 backdrop-filter/overflow 裁切）
  const settingsHost = settingsMount || root;
  const settings = createSettingsPanel({
    doc,
    mount: settingsHost,
    relativeToAnchor: !settingsMount,
    tray,
    colors,
    onSettings,
    onOpen: onOpenSettings,
  });

  let cardNodes = new Map();   // key → { node, thumbEl, countEl, dotEl }
  let focusIdx = 0;
  /**
   * 待选条出图失败日志去重集合（`partId\0message`）。
   * 待选条会随增量更新反复重绘同一张卡；不去重的话一次持续性故障会刷满控制台。
   */
  const loggedTrayThumbFailures = new Set();

  /**
   * 待选卡的显示名——走 identity.js 的**唯一来源**（审计 ISSUE-R3-02）。
   *
   * 旧实现是 `entry.nameZh || entry.name || partId`：584（目录无中文名）在待选卡上
   * 只显示英文名、丢了编号；目录里没有的件直接退化成裸数字。现在与库卡/详情/
   * 属性栏/BOM 用同一个函数，无中文名时得到「英文名（编号）」，未知时「身份未知（编号）」。
   *
   * 取行对象走 `catalogIndex.entryOf`（O(1)）：不要用 `getDetail`，它会顺带算
   * 连接器统计、且旧实现是线性扫全库（4605 行/次），而这里只需要名字。
   */
  function itemLabel(it) {
    const row = catalogIndex.entryOf
      ? catalogIndex.entryOf(it.partId)
      : (catalogIndex.getDetail?.(it.partId)?.entry || null);
    return displayNameText(row || null, it.partId);
  }

  function availableText(it) {
    if (it.stockMode !== 'limited') return '∞';
    return it.available > 0 ? String(it.available) : '已用完';
  }

  /**
   * key → 本次 `tray.list()` 里的条目（每次 render 刷新）。
   * 卡片节点会被复用，所以事件处理器**不能在创建时闭包住旧的 it**：
   * 一律按 key 到这里取最新条目，否则取件用的是上一次的可用数/颜色。
   */
  let entryByKey = new Map();

  const isExhausted = (it) => it.stockMode === 'limited' && it.available <= 0;

  /** 只建一次骨架与处理器；内容由 updateCard() 就地更新。 */
  function createCard(key) {
    const thumb = el(doc, 'div', { class: 'wb-tray-thumb' });
    const dot = el(doc, 'span', { class: 'wb-tray-dot', 'aria-hidden': 'true' });
    const count = el(doc, 'span', { class: 'wb-tray-num' });

    const menuBtn = el(doc, 'button', {
      type: 'button', class: 'wb-tray-menu', 'aria-label': '设置零件', title: '设置零件',
      onclick: (e) => { e.stopPropagation(); openSettings(key, menuBtn); },
    }, [icon(doc, 'more', 14)]);

    const card = el(doc, 'button', {
      type: 'button',
      class: 'wb-tray-card',
      role: 'listitem',
      'data-key': key,
      onclick: (e) => {
        const it = entryByKey.get(key);
        if (!it || isExhausted(it)) return;
        if (e.shiftKey || e.altKey) { openSettings(key, card); return; }
        takeFromCard(it, card);
      },
      oncontextmenu: (e) => { e.preventDefault(); openSettings(key, card); },
      // 拖入模型作为「点击取件」之外的第二条自然路径（规格 §4）。
      // 必须用**自己的 DataTransfer 类型**：主会话的 stage drop 靠它区分
      // 「内部待选卡」与「外部文件」，不然拖一张卡会被当成文件导入。
      draggable: 'true',
      ondragstart: (e) => {
        const it = entryByKey.get(key);
        if (!it || isExhausted(it)) { e.preventDefault?.(); return; }
        const payload = JSON.stringify({ key: it.key, partId: it.partId, color: it.color });
        _activeDraggingCard = { key: it.key, partId: it.partId, color: it.color };
        try {
          e.dataTransfer.setData(DRAG_TYPE, payload);
          // 同时给一个纯文本兜底：某些环境会清掉自定义类型
          e.dataTransfer.setData('text/plain', card.title || it.partId);
          e.dataTransfer.effectAllowed = 'copy';
        } catch { /* 老浏览器无 dataTransfer：退化为点击取件 */ }
        card.classList.add('is-dragging');
      },
      ondragend: () => {
        _activeDraggingCard = null;
        card.classList.remove('is-dragging');
      },
    }, [thumb, dot, count, menuBtn]);

    return { node: card, thumbEl: thumb, countEl: count, dotEl: dot, menuBtn, key, partId: null, label: '' };
  }

  /** 就地更新一张复用卡的文案/可用数/颜色/禁用态；缩略图只在件号变化时重建。 */
  function updateCard(rec, it) {
    const label = itemLabel(it);
    const exhausted = isExhausted(it);
    rec.label = label;
    rec.node.disabled = exhausted;
    rec.node.classList.toggle('is-exhausted', exhausted);
    rec.node.setAttribute('aria-label', `${label}，${exhausted ? '已用完' : `可用 ${availableText(it)}`}`);
    rec.node.title = label;
    rec.countEl.textContent = availableText(it);
    rec.menuBtn.setAttribute('aria-label', `设置 ${label}`);
    rec.menuBtn.title = `设置 ${label}`;
    setCardColor(rec.dotEl, it.color);
    if (rec.partId !== it.partId) {
      rec.partId = it.partId;
      paintThumb(it, rec.thumbEl);
    }
  }

  function setCardColor(dot, color) {
    dot.style.setProperty('--c', colorInfo(colors, color).hex);
    dot.setAttribute('title', colorInfo(colors, color).zh);
  }

  function paintThumb(it, thumbEl) {
    // 灰模缩略图：待选条也用灰模，避免「卡片彩色但模型灰」的视觉误导（PRD §2）
    thumbEl.textContent = '';
    const img = el(doc, 'span', { class: 'wb-tray-ph', 'aria-hidden': 'true', text: it.partId });
    thumbEl.append(img);
    Promise.resolve(thumbnails.get(it.partId, { color: WIREFRAME_GRAY }))
      .then((res) => {
        // 三种"没有图"要分开（与 virtual-grid 同口径）：
        //   ① 取消（关库/换代）→ res 为 null：保持现有占位，不算错误；
        //   ② 没有几何 → 保留编号文字的轮廓占位（待选条本来就以编号为主标识）；
        //   ③ 出图失败 → 走 catch，留下可诊断记录（去重）。
        if (!res) return;
        if (!res.url) return;
        const im = el(doc, 'img', { class: 'wb-tray-img', src: res.url, alt: '', loading: 'lazy' });
        if (thumbEl.isConnected) { thumbEl.textContent = ''; thumbEl.append(im); }
      })
      .catch((err) => {
        /**
         * 旧实现 `.catch(() => {})` 让异常完全消失：缩略图坏了与"本来就没图"
         * 在待选条上完全一样，用户与 QA 都无从判断。
         * 这里只记日志、不改卡片结构（待选条以编号为标识，插错误占位反而更吵）；
         * 同一零件同一条消息只记录一次，滚动/重绘不会刷屏。
         */
        const msg = err && err.message ? err.message : String(err);
        const sig = `${it.partId}\0${msg}`;
        if (loggedTrayThumbFailures.has(sig)) return;
        loggedTrayThumbFailures.add(sig);
        console.warn('[thumb] 待选条出图失败', it.partId, msg);
      });
  }

  function takeFromCard(it, card) {
    if (it.stockMode === 'limited' && it.available <= 0) {
      events.emit(WORKBENCH_EVENTS.toast, { message: messageOf(ERROR_CODES.inventoryEmpty), bad: true });
      return;
    }
    const res = onTake?.({ key: it.key, partId: it.partId, color: it.color, card });
    if (res && res.ok === false) return;
  }

  function scrollBy(dir) {
    scroller.scrollBy({ left: dir * Math.max(200, scroller.clientWidth * 0.8), behavior: currentMotion().reduce ? 'auto' : 'smooth' });
  }

  function openSettings(key, anchor) {
    if (onSettings) { onSettings({ key, anchor }); return; }
    settings.open(key, anchor);
  }

  function render() {
    const items = tray.list();
    const counts = tray.counts();
    countEl.textContent = `待选 ${counts.kinds} 种`;
    stockBtn.textContent = counts.stockMode === 'limited' ? '库存：有限' : '库存：不限';
    stockBtn.setAttribute('aria-pressed', counts.stockMode === 'limited' ? 'true' : 'false');
    stockBtn.title = counts.stockMode === 'limited' ? '当前按件数扣减，点此切回不限' : '当前供应不限，点此切到有限库存';

    empty.hidden = items.length > 0;
    // 空态时把整条横带交给 empty 文案：body 留在版面里会与 empty 各占一半宽度，
    // 窄屏下把提示挤成一字一行。
    body.hidden = items.length === 0;
    strip.hidden = items.length === 0;
    leftArrow.hidden = rightArrow.hidden = items.length === 0;

    // 增量更新：按 key 复用节点（保住缩略图与**键盘焦点**），只更新变化的文案与数量。
    // 旧实现每次 `clear(strip)` 全量重建：卡片是 <button>，重建后焦点掉回 body，
    // 键盘用户连着取件必须每张卡重新 Tab 一次。
    entryByKey = new Map(items.map((it) => [it.key, it]));
    const nextKeys = new Set(entryByKey.keys());
    for (const [key, rec] of [...cardNodes]) {
      if (nextKeys.has(key)) continue;
      rec.node.remove();
      cardNodes.delete(key);
    }
    let idx = 0;
    for (const it of items) {
      let rec = cardNodes.get(it.key);
      if (!rec) {
        rec = createCard(it.key);
        cardNodes.set(it.key, rec);
      }
      updateCard(rec, it);
      // 保证 DOM 顺序与 items 一致（复用节点不能改变顺序）
      const at = strip.children[idx] || null;
      if (rec.node !== at) strip.insertBefore(rec.node, at);
      idx += 1;
    }
    syncArrows();
    requestAnimationFrame(syncArrows);
  }

  function syncArrows() {
    const canLeft = scroller.scrollLeft > 2;
    const canRight = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2;
    leftArrow.disabled = !canLeft;
    rightArrow.disabled = !canRight;
  }

  /** 数量变化后的短脉冲（详情页飞入后调用） */
  function flash(key) {
    const node = cardNodes.get(key)?.node;
    if (!node) return;
    node.classList.remove('is-flash');
    void node.offsetWidth;
    node.classList.add('is-flash');
  }

  /** 飞入动画终点：某张卡的矩形（不可见时返回 null，调用方改飞「已选 N」托盘） */
  function rectOfKey(key) {
    const node = cardNodes.get(key)?.node;
    if (!node || !node.isConnected) return null;
    const r = node.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    // 被裁剪（滚动条外）也视为不可见
    const s = scroller.getBoundingClientRect();
    if (r.right < s.left || r.left > s.right) return null;
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }

  const offs = [
    on(scroller, 'scroll', syncArrows, { passive: true }),
    events.on(WORKBENCH_EVENTS.trayChanged, () => render()),
  ];

  render();
  mount.append(root);

  return {
    el: root,
    render, flash, rectOfKey,
    openSettings,
    closeSettings: () => settings.close(),
    scrollBy,
    dispose() {
      for (const off of offs) off();
      settings.dispose();
      root.remove();
    },
  };
}

/** 「设置零件」面板：颜色 / 数量 / 供应模式（PRD §5.1） */
function createSettingsPanel({ doc, mount, relativeToAnchor = true, tray, colors, onSettings, onOpen = null }) {
  let key = null;
  let anchor = null;

  const title = el(doc, 'h3', { class: 'wb-set-title', text: '设置零件' });
  const colorGrid = el(doc, 'div', { class: 'wb-set-colors', role: 'group', 'aria-label': '颜色' });
  const colorName = el(doc, 'p', { class: 'wb-set-colorname' });
  const qtyInput = el(doc, 'input', {
    class: 'wb-set-qty', type: 'number', min: '1', max: '999', step: '1', value: '1',
    'aria-label': '数量',
    oninput: () => {
      if (!key) return;
      const v = Math.max(1, Math.min(999, Math.trunc(Number(qtyInput.value) || 1)));
      tray.setQty(key, v);
    },
  });
  const stockText = el(doc, 'p', { class: 'wb-set-stock' });
  const copyBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-btn', text: '复制为其他颜色',
    onclick: () => {
      // 复制为其他颜色：取下一个未占用的颜色新建一张卡（数量沿用）
      const it = tray.find(key);
      if (!it) return;
      const rows = colorRows(colors);
      const used = new Set(tray.list().filter((x) => x.partId === it.partId).map((x) => x.color));
      const next = rows.find((r) => !used.has(Number(r.code)));
      if (!next) return;
      tray.add({ partId: it.partId, color: Number(next.code), qty: it.qty });
      close();
    },
  });
  const removeBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-btn wb-lib-btn--danger', text: '移出待选区',
    onclick: () => {
      if (key) tray.remove(key);
      close();
    },
  });
  const closeBtn = el(doc, 'button', {
    type: 'button', class: 'wb-lib-iconbtn', 'aria-label': '关闭设置',
    onclick: () => close(),
  }, [icon(doc, 'close', 18)]);

  const panel = el(doc, 'div', {
    class: 'wb-set', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': 'wb-set-title', hidden: true,
  }, [
    el(doc, 'div', { class: 'wb-set-head' }, [title, closeBtn]),
    colorGrid, colorName,
    el(doc, 'label', { class: 'wb-set-row' }, [el(doc, 'span', { text: '数量' }), qtyInput]),
    stockText,
    el(doc, 'div', { class: 'wb-set-actions' }, [copyBtn, removeBtn]),
  ]);
  title.id = 'wb-set-title';
  mount.append(panel);

  function paint() {
    const it = key ? tray.find(key) : null;
    if (!it) { panel.hidden = true; return; }
    colorName.textContent = colorInfo(colors, it.color).zh;
    qtyInput.value = String(it.qty);
    stockText.textContent = it.stockMode === 'limited'
      ? `剩余 ${it.available} 件（有限库存）`
      : '不限次数（自由搭建）';
    clear(colorGrid);
    const rows = colorRows(colors);
    for (const r of rows) {
      const code = Number(r.code);
      const b = el(doc, 'button', {
        type: 'button',
        class: `wb-set-swatch${code === it.color ? ' is-on' : ''}`,
        'aria-label': r.zh,
        'aria-pressed': code === it.color ? 'true' : 'false',
        title: r.zh,
        style: `--c:${r.hex}`,
        onclick: () => {
          const res = tray.update(key, { color: code });
          if (res?.ok && res.key) key = res.key;
          paint();
        },
      });
      colorGrid.append(b);
    }
  }

  function open(k, a) {
    onOpen?.(k);
    key = k;
    anchor = a || null;
    paint();
    panel.hidden = false;
    if (relativeToAnchor) {
      const r = anchor?.getBoundingClientRect?.();
      if (r) {
        const pr = mount.getBoundingClientRect();
        panel.style.left = `${Math.max(8, Math.min(r.left - pr.left, pr.width - 300))}px`;
        panel.style.top = `${Math.max(8, r.bottom - pr.top + 8)}px`;
      }
    } else {
      panel.style.left = '';
      panel.style.top = '';
    }
    panel.querySelector('button')?.focus?.();
  }
  function close() {
    panel.hidden = true;
    key = null;
  }

  const onDocClick = (e) => {
    if (panel.hidden) return;
    if (panel.contains(e.target) || e.target?.closest?.('.wb-tray-menu')) return;
    close();
  };
  const onDocKey = (e) => {
    if (panel.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault?.();
      close();
    }
  };
  doc.addEventListener?.('click', onDocClick);
  doc.addEventListener?.('keydown', onDocKey);

  return {
    el: panel, open, close, paint,
    dispose() {
      doc.removeEventListener?.('click', onDocClick);
      doc.removeEventListener?.('keydown', onDocKey);
      panel.remove();
    },
  };
}

export { CARD_SIZE, THUMB_HEIGHT, flyToTray };
