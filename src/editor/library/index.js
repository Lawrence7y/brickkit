// 零件库 UI 的统一入口：把零件库弹窗、详情、虚拟网格与待选条组装成一个对象。
//
// 成本边界（审计 ISSUE-R2-02）：
//   · 本文件在**构造时**只建「待选条（首屏功能）」+ 弹窗的 overlay 容器；
//   · 弹窗内部的一切（外壳、网格、详情）由 library-dialog.js 自己在首次 open() 时分批建，
//     所以 createLibraryUI 的构造成本与「目录有多大、弹窗有多复杂」无关；
//   · 因此 main.js 在模块顶层同步段调用 ensureTrayBar() 也不会再拖住首屏。
//
// 分层：
//   library-dialog.js  弹窗外壳、搜索/分类/筛选/排序、卡片↔详情过渡编排
//   library-detail.js  详情信息与数量/添加
//   virtual-grid.js    虚拟网格（只渲染视口内的行）
//   tray-bar.js        待选条（单行横向滚动 + 设置面板）
//   detail-transition.js  共享元素过渡与飞入待选（ANIM 常量的唯一来源）
//
// 本文件只做组装，不实现交互细节；所有状态写入都走注入的 tray / catalogIndex。

import { createLibraryDialog } from './library-dialog.js';
import { createTrayBar, getActiveDraggingCard } from './tray-bar.js';
export { getActiveDraggingCard };
import { ANIM, resolveMotion, currentMotion } from './detail-transition.js';
import { CARD, GRID_DEFAULTS, MAX_RENDER_ROWS, MAX_RENDER_CARDS, columnsFor, computeWindow, rowPitch, contentHeight } from './virtual-grid.js';
import { docOf, el, setHidden } from './dom.js';

/**
 * @param {object} arg {
 *   mount: { libraryRoot, trayRoot } 两个已存在的 DOM 容器,
 *   events, catalogIndex, tray, thumbnails, colors,
 *   detailMount?: (container, partId, opts) => adapter,
 *   onTake?: ({key,partId,color,card}) => void,     点待选卡取件（主会话接放置状态机）
 * }
 */
export function createLibraryUI({
  mount, events, catalogIndex, tray, thumbnails, colors = {},
  detailMount = null, onTake = null, onQuickBuild = null, onOpenTraySettings = null,
  onLoadStarterPack = null, onAdd = null,
  isSimplified = null,    // (partId) => boolean：转给详情/卡片，用于「简化外形」标注
  geometryStatus = null,  // (partId) => {simplified,degraded}：附带具体缺口说明（可选）
  recent = null,          // () => string[]：最近使用的零件 id 顺序（空数组则「最近使用」恒空）
}) {
  if (!mount || !mount.libraryRoot) throw new Error('createLibraryUI 需要 mount.libraryRoot');
  if (!events || !catalogIndex || !tray) throw new Error('createLibraryUI 需要 events / catalogIndex / tray');

  const libRoot = mount.libraryRoot;
  const trayRoot = mount.trayRoot;
  const settingsRoot = mount.settingsRoot || null;

  // 弹窗主体挂进 libraryRoot（overlay 容器），不要污染页面布局。
  // 关键：overlay 必须默认 hidden，只有 open() 时才显示——
  // 否则一个空的 fixed 全屏遮罩会盖住首屏，待选条与模型都点不到。
  const dialogMount = el(docOf(libRoot), 'div', { class: 'wb-lib-overlay' });
  libRoot.append(dialogMount);
  libRoot.removeAttribute('role');
  libRoot.removeAttribute('aria-modal');
  // 两个容器都走同一个 setHidden：它与弹窗内部的显隐对称，
  // 不会出现「属性摘掉了但内联 display 还押着」的半隐藏状态（审计 ISSUE-01 的机制）。
  setHidden(libRoot, true);
  setHidden(dialogMount, true);

  const dialog = createLibraryDialog({
    mount: dialogMount,
    events, catalogIndex, tray, thumbnails, colors,
    detailMount,
    isSimplified,
    geometryStatus,
    // 之前这两个都没往下传：`library-dialog` 的 recentIds() 恒返回 []，
    // 于是分类条上的「最近使用」永远是 0 且点进去必空态（死入口）；
    // 详情/快速加件的 onAdd 也永远到不了主会话。
    recent,
    onAdd,
    onQuickBuild: (payload) => (onQuickBuild ? onQuickBuild(payload) : null),
    onClose: () => {
      // 弹窗关闭后把 overlay 一起收掉，避免空壳挡住命中
      setHidden(dialogMount, true);
      setHidden(libRoot, true);
      trayBar?.render();
    },
  });

  let trayBar = null;
  if (trayRoot) {
    trayBar = createTrayBar({
      mount: trayRoot,
      settingsMount: settingsRoot,
      events, tray, thumbnails, catalogIndex, colors,
      onTake: (payload) => (onTake ? onTake(payload) : null),
      onOpenSettings: (k) => (onOpenTraySettings ? onOpenTraySettings(k) : null),
      onOpenLibrary: () => open(),
      onLoadStarterPack,
    });
  }

  /**
   * 打开：只把两个容器放开可见性，真正的构建由 dialog 自己在 open 里分三段完成
   *（外壳同步 → 右侧骨架 → 首批卡片 → 分类计数）。
   */
  function open() {
    // 走 setHidden(false) 而不是 `hidden = false`：两者在这里等价，
    // 但保持「同一对 API 管同一批容器」，将来谁都不用再猜内联样式有没有残留。
    setHidden(libRoot, false);
    setHidden(dialogMount, false);
    dialog.open();
  }
  function close() { dialog.close(); }
  function toggle() { return dialog.isOpen() ? close() : open(); }
  function isOpen() { return dialog.isOpen(); }
  function refresh() { dialog.refresh(); trayBar?.render(); }
  function refreshThumbs() { dialog.refreshThumbs?.(); }
  function focus() { dialog.focus(); }

  return {
    open, close, toggle, isOpen, refresh, refreshThumbs, focus,
    setProgress: (p) => dialog.setProgress(p),
    get state() { return dialog.state; },
    get trayBar() { return trayBar; },
    openTraySettings: (key) => trayBar?.openSettings(key),
    closeTraySettings: () => trayBar?.closeSettings?.(),
    get dialog() { return dialog; },
    dispose() {
      dialog.dispose();
      trayBar?.dispose();
      dialogMount.remove();
    },
  };
}

export {
  ANIM, resolveMotion, currentMotion,
  CARD, GRID_DEFAULTS, MAX_RENDER_ROWS, MAX_RENDER_CARDS,
  columnsFor, computeWindow, rowPitch, contentHeight,
};