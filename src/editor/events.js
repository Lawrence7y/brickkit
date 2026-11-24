// 最小事件总线：工作台里所有跨模块通信都走它，避免模块之间直接互相 import 私有实现。
//
// 约定（见 docs/workbench-plan/editor-contracts.md §0）：
//   · 事件名必须取自 contracts.WORKBENCH_EVENTS；
//   · 监听器抛错不得中断其它监听器（否则一个 UI bug 会静默吞掉整条状态链）；
//   · on() 返回取消订阅函数，方便 UI 卸载时清理。
export function createEvents() {
  const map = new Map();
  const errors = [];

  function on(name, fn) {
    if (!map.has(name)) map.set(name, new Set());
    map.get(name).add(fn);
    return () => off(name, fn);
  }
  function off(name, fn) { map.get(name)?.delete(fn); }

  function emit(name, payload) {
    const set = map.get(name);
    if (!set || !set.size) return;
    // 复制一份：监听器里可能取消自己的订阅
    for (const fn of [...set]) {
      try { fn(payload); } catch (err) {
        errors.push({ event: name, error: err });
        if (typeof console !== 'undefined') console.error(`[workbench] 事件 ${name} 的监听器抛错：`, err);
      }
    }
  }

  function once(name) {
    return new Promise((resolve) => {
      const un = on(name, (p) => { un(); resolve(p); });
    });
  }

  return { on, off, emit, once, errors, listeners: (name) => (map.get(name)?.size ?? 0) };
}
