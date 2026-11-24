// 零件库内部的分批调度器：把「一次性同步构建」拆成可取消的批次，且每批之间**真的让出绘制**。
//
// 为什么要单独一个模块（而不是在每个文件里随手写 setTimeout）：
//   审计 ISSUE-R2-02 的核心不是「慢」，而是「用看起来像让出的方式假装让出」：
//     · Promise.resolve()/queueMicrotask 链 → 在同一个任务里跑完，浏览器根本没机会绘制；
//     · await Promise.all([]) → 同上；
//     · 只 requestAnimationFrame 不带宏任务 → 事件密集时可能被并进同一帧，仍不让绘制。
//
// 本模块只提供两种让出，并且都可以被**精确取消**：
//   afterPaint(fn)  先等一帧（rAF），再排一个宏任务（setTimeout 0）：rAF 回调跑在样式/布局之后、
//                   绘制之前，随后的宏任务一定落在**这一帧绘制之后**，
//                   所以两批之间必然经过一次真实绘制机会；
//   afterIdle(fn)   用 requestIdleCallback（有则用），否则退回 afterPaint。
//
// 所有排队的句柄都记录在案：cancelAll() 一次性清空（关窗、换搜索、换分类、dispose）。
// 每个任务还会核对「代数」：cancel 之后即便某个回调已经被浏览器排上，也会立即退出，
// 不会往新列表里写旧内容。

const raf = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16));
const caf = (id) => {
  if (typeof requestAnimationFrame === 'function') {
    if (typeof cancelAnimationFrame === 'function') { try { cancelAnimationFrame(id); } catch { /* ignore */ } }
  } else {
    try { clearTimeout(id); } catch { /* ignore */ }
  }
};

/** 一帧的最大等待：rAF 在后台标签页可能长期不触发，用 100ms 兜底宏任务保证链路不粘死。 */
const FRAME_FALLBACK_MS = 100;

/**
 * 建立调度器。
 * @param {{origin?:string}} [opts] origin 只用于调试/自测标记
 */
export function createScheduler({ origin = 'lib' } = {}) {
  /** 待执行的 rAF / timeout / idle 句柄。 */
  const handles = new Set();
  let generation = 0;
  let disposed = false;
  /** 统计：排过多少批、真正跑过多少批、取消了多少（自测断言「没有孤儿定时器」用）。 */
  const stats = { scheduled: 0, ran: 0, cancelled: 0, yields: 0, origin };

  function track(handle) { handles.add(handle); return handle; }
  function untrack(handle) { handles.delete(handle); }

  /** 取消所有已排队任务并让代数前进（之后到达的回调一律退出）。 */
  function cancelAll() {
    generation += 1;
    let n = 0;
    for (const h of handles) {
      if (h && h.kind === 'idle') {
        try { (globalThis.cancelIdleCallback || (() => {}))(h.id); } catch { /* ignore */ }
      } else if (h && h.kind === 'timeout') {
        try { clearTimeout(h.id); } catch { /* ignore */ }
      } else if (h) {
        caf(h.id ?? h);
      }
      n += 1;
    }
    handles.clear();
    stats.cancelled += n;
    return n;
  }

  /** 先等一帧绘制机会，再在宏任务里执行 fn。返回取消函数。 */
  function afterPaint(fn) {
    if (disposed) return () => {};
    const mine = generation;
    stats.scheduled += 1;
    const state = { kind: 'raf', id: 0 };
    // guard 必须在 run 之前进入作用域：run 里要撤销它（TDZ 保护）
    let guard = null;
    let settled = false;
    const run = () => {
      if (settled) return;
      settled = true;
      untrack(state);
      if (guard) { untrack(guard); try { clearTimeout(guard.id); } catch { /* ignore */ } }
      caf(state.id);
      if (disposed || mine !== generation) return;
      // 关键：rAF 之后**再**排一个宏任务。rAF 回调运行在「绘制前」，
      // 宏任务一定落在这次绘制之后，所以两批之间确实有一次真实绘制（不是微任务糊弄）。
      const t = { kind: 'timeout', id: 0 };
      stats.yields += 1;
      t.id = setTimeout(() => {
        untrack(t);
        if (disposed || mine !== generation) return;
        stats.ran += 1;
        try { fn(); } catch (err) {
          if (typeof console !== 'undefined') console.error('[wb-lib] chunk failed', err);
        }
      }, 0);
      track(t);
    };
    state.id = raf(run);
    track(state);
    // rAF 可能因为标签页不可见而永不触发：用宏任务兜底，避免「永远等不到」
    guard = { kind: 'timeout', id: 0 };
    guard.id = setTimeout(run, FRAME_FALLBACK_MS);
    track(guard);
    return () => {
      settled = true;
      untrack(state);
      if (guard) { untrack(guard); try { clearTimeout(guard.id); } catch { /* ignore */ } }
      caf(state.id);
    };
  }

  /** 空闲时执行（requestIdleCallback 优先，缺省退回 afterPaint）。 */
  function afterIdle(fn) {
    if (disposed) return () => {};
    const ric = globalThis.requestIdleCallback;
    if (typeof ric !== 'function') return afterPaint(fn);
    const mine = generation;
    stats.scheduled += 1;
    const state = { kind: 'idle', id: 0 };
    state.id = ric(() => {
      untrack(state);
      if (disposed || mine !== generation) return;
      stats.ran += 1;
      stats.yields += 1;
      fn();
    }, { timeout: 1000 });
    track(state);
    return () => { untrack(state); try { (globalThis.cancelIdleCallback || (() => {}))(state.id); } catch { /* ignore */ } };
  }

  return {
    afterPaint,
    afterIdle,
    cancelAll,
    /** 是否还有排队中的批次（自测断言「关窗后为 0」）。 */
    pending() { return handles.size; },
    get generation() { return generation; },
    stats,
    dispose() { disposed = true; cancelAll(); },
  };
}

/**
 * 预算式切片执行器：把一段「可中断工作」分成多次调用，每次最多 budgetMs 毫秒。
 * 每次 slice() 返回 {done, ...} —— 让出由调用方（scheduler）负责，本函数自己不排任何定时器。
 *
 * @param {(state:{elapsedMs:number, passes:number}) => {done:boolean}} work
 *   work 内部自己决定一次做多少；返回 done=true 表示结束。
 */
export function createBudgetSlice(work) {
  let passes = 0;
  return function slice(budgetMs = 6) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let result = { done: false };
    do {
      passes += 1;
      result = work({ elapsedMs: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0, passes }) || { done: false };
    } while (!result.done && ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) < budgetMs);
    return { ...result, elapsedMs: +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2), passes };
  };
}
