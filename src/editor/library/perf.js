// 零件库的分点打点（只在 URL 带 ?perf=1 时生效）。
//
// 为什么需要它：审计与自测都要回答「这个长任务是零件库自己的，还是别的模块的」。
// 光看 CPU 采样占比回答不了（采样只说明谁被采样到），LoAF 的 invoker 也不够
//（缩略图管线用 MessageChannel 让出，于是它和启动分批共用 MessagePort.onmessage）。
// 所以在**每一批库工作**的首尾打 mark，再把长任务的区间与这些区间对账：
//   · 与库区间重叠的长任务 → 库的责任；
//   · 不重叠的 → 别的模块（例如缩略图 WebGL 编译）。
//
// 关闭时（没有 ?perf=1）本模块的每个函数都是一次布尔判断，开销可忽略。

const ENABLED = (() => {
  try {
    const loc = globalThis.location;
    if (!loc) return false;
    const q = String(loc.search || '') + '&' + String(loc.hash || '');
    return /[?&#]perf=1(?:&|#|$)/.test(q);
  } catch { return false; }
})();

const hasPerf = () => ENABLED && typeof performance !== 'undefined' && typeof performance.mark === 'function';

/** 打一个瞬时点。name 会自动加 `wb:lib:` 前缀，便于一次性筛出零件库的分点。 */
export function mark(name) {
  if (!hasPerf()) return;
  try { performance.mark('wb:lib:' + name); } catch { /* marks 不可用 */ }
}

/**
 * 量一段同步工作的墙钟。返回被包裹函数的返回值。
 * 用 performance.measure 而不是自己算差值：这样 trace / DevTools 里能看到区间，
 * 别人复跑时也能在 Performance 面板里直接对照。
 */
export function span(name, fn) {
  if (!hasPerf()) return fn();
  const start = 'wb:lib:' + name + ':start';
  const end = 'wb:lib:' + name + ':end';
  try { performance.mark(start); } catch { return fn(); }
  try {
    return fn();
  } finally {
    try {
      performance.mark(end);
      performance.measure('wb:lib:' + name, start, end);
      performance.clearMarks(start);
      performance.clearMarks(end);
    } catch { /* ignore */ }
  }
}

export const perfEnabled = () => ENABLED;
