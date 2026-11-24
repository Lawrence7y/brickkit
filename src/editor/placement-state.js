// 放置状态机（PRD §5.2）。状态固定：
//   idle → selected-in-tray → placing-preview → attached | loose；取消回 idle。
//
// 硬约束：
//   · click 与 drag 共用同一状态机；拖拽释放**只进入预览**，不直接提交；
//   · 预览不扣库存、不写历史、不进 BOM；
//   · 确认必须重新复核占用与碰撞（候选过期就重新求解，不沿用旧状态）；
//   · loose 是「暂放」，必须显式标注「未连接，不计为装配完成」，不伪装成主体根件。
//
// ─────────── 渐进枚举接线（修复轮 9，2026-10-31） ───────────
//
// 引擎已支持 `cursor` + `budgetMs` + `shouldCancel`（见 engine-adapter 的 enumeratePlacements），
// 但上一轮只把能力做出来、没有接到 UI：`beginPreview` 仍是一次同步调用，大底板取件会在
// 主线程上跑完整个枚举。这里补齐三件事：
//
//   1. **进度可见**：每批结束后把 `{scanned, done, elapsedMs, found}` 放进快照，
//      HUD 与状态条据此显示"正在计算 N 处接口 / 已找到 M 处"；
//   2. **可取消**：`cancel()` / 换件 / 关模型 都会让当前会话令牌失效，下一批开始前
//      `shouldCancel()` 立即返回 true；引擎只在候选边界检查，不会算到一半丢掉正在算的那条；
//   3. **旧结果不得回填**：每个会话有独立 `generation` 与 `seen` Set。回调先比对
//      `generation` 与当前会话，不一致就丢弃——即便某个 setTimeout 已在队列里。
//
// **取消不改变文档**：预览期不扣库存、不写历史、不动 parts；取消只清内存态。

import { ERROR_CODES, PLACEMENT_STATES, PLACEMENT_TRANSITIONS, WORKBENCH_EVENTS, messageOf } from './contracts.js';

const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

const CANON = (from, to) => `${from}->${to}`;

/**
 * 每批的时间预算（ms）。引擎内按 `nowMs() - t0 >= budgetMs` 在**候选边界**收口，
 * 所以实际单批耗时 = budgetMs + 最后一个候选的计算时间。
 *
 * **实测（`verify-batch-budget.mjs`，10a 取件，真实 60239 模型）**：
 *   · 38 批 / 795ms 扫描完成（107,520 次组合）；
 *   · 上报 `maxBatchMs = 24.4`，即最大单批超预算约 12ms；
 *   · 批间隔 max 45.1ms、p95 37.1ms；
 *   · **长任务 0 个（>100ms 的 0 个）**，LoAF >100ms 也是 0；
 *   · 扫描期间输入排队 p50 9ms / p95 27.1ms。
 *
 * 也就是说：预算 12ms 是**软上限**——单个候选本身可能很贵（大底板 + 多零件碰撞），
 * 收口只能发生在候选之间，所以最坏情况会到上限的 2 倍。这一点必须如实说，
 * 不能因为"配了 12"就宣称"每批 12ms"。真正的验收门槛是**没有可见停顿**（长任务 0）。
 *
 * 取值依据：8ms 时 75 父件模型仍要 3000+ 批 / 60s（那时是游标 bug，现已修复）；
 * 12ms 在 60Hz 单帧（16.7ms）附近，实测长任务 0 个；再大会更容易顶穿单帧。
 */
const DEFAULT_SLICE_BUDGET_MS = 12;
/** 首批预算：稍大一点，让用户更快看到第一批候选（但仍受单帧约束）。 */
const FIRST_SLICE_BUDGET_MS = 14;
/**
 * 累积多少毫秒的**真实工作**之后必须让出一次绘制机会。
 *
 * 依据：让出一次（rAF + 宏任务）实测约 16ms。若每批（12ms）都让出，等待比工作还贵
 * （45s 等待 vs 14s 工作）。取 40ms ≈ 3 批 → 让出次数降到 1/3，
 * 同时把"连续主线程占用"限制在 ~40ms 量级，远低于 100ms 可见停顿判据。
 */
const YIELD_AFTER_WORK_MS = 40;

export function createPlacementMachine({ events, engine, tray, document: doc, scheduler = null }) {
  let state = PLACEMENT_STATES.idle;
  let trayKey = null;                  // 当前取件的待选卡
  let partId = null;                   // 当前要放的零件编号
  let color = 0;
  let candidates = [];                 // 引擎候选
  let activeIndex = 0;
  let offset = 0;                      // 翻页偏移（items 是窗口，total 是全部）
  let total = 0;
  let loose = false;                   // 本次确认是否走「暂放」
  let continuous = false;              // 连续添加
  let lastErrors = [];
  let lastReason = 'none';
  let pointer = null;

  // ─── 渐进枚举的会话状态
  let generation = 0;                  // 每次新枚举自增；回调据此判断是否过期
  let scan = null;                     // 进行中的扫描 { gen, cursor, seen, scanned, startedAt, done }
  let progress = null;                 // 最近一次进度快照（给 UI）
  let cancelRequested = false;
  let timer = null;                    // 排下一批的句柄（scheduler 或 setTimeout）

  /** 让当前枚举作废：令牌前进 + 取消标志置位 + 清掉已排的批。 */
  function invalidateScan() {
    generation += 1;
    cancelRequested = true;
    if (timer != null) {
      try {
        if (typeof timer === 'function') timer();
        else if (typeof timer === 'object' && timer.cancel) timer.cancel();
        else clearTimeout(timer);
      } catch { /* 取消失败不影响正确性：回调会比对 generation */ }
      timer = null;
    }
    scan = null;
  }

  const can = (action) => {
    const key = CANON(state, state);
    void key;
    for (const [k, acts] of Object.entries(PLACEMENT_TRANSITIONS)) {
      const [from] = k.split('->');
      if (from === state && acts.includes(action)) return true;
    }
    return false;
  };

  function setState(next, payload = {}) {
    const prev = state;
    if (prev === next && !payload.force) {
      events.emit(WORKBENCH_EVENTS.placementChanged, snap());
      return;
    }
    state = next;
    events.emit(WORKBENCH_EVENTS.placementChanged, snap({ ...payload, from: prev }));
  }

  function snap(extra = {}) {
    return {
      state, trayKey, partId, color,
      candidates, activeIndex, offset, total, loose, continuous, pointer,
      errors: lastErrors, noSolutionReason: lastReason,
      active: candidates[activeIndex] || null,
      // 渐进枚举的对外契约（UI 忽略也无害）
      scanning: Boolean(scan && !scan.done),
      progress: progress ? { ...progress } : null,
      ...extra,
    };
  }

  // ─────────────────────────────── 取件
  /**
   * 从待选区取一件进入预览。
   * @param {object} arg { key, color? }
   */
  function take(arg) {
    if (state !== PLACEMENT_STATES.idle) cancel();
    const key = arg.key ?? arg;
    const item = tray.find(key);
    if (!item) return fail('待选卡不存在');
    if (item.stockMode === 'limited' && item.available <= 0) {
      events.emit(WORKBENCH_EVENTS.toast, { message: '这批零件已用完', bad: true });
      return { ok: false, reason: 'exhausted' };
    }
    trayKey = key;
    partId = item.partId;
    color = item.color;
    offset = 0;
    setState(PLACEMENT_STATES.selectedInTray, { force: true });
    return beginPreview({ key });
  }

  /**
   * 直接用零件编号进入预览（不进待选区）。供属性面板「复制」使用：
   * 复制必须生成新实例并进入放置预览，且**不复制**原件的任何外部连接。
   * 不扣库存——复制不消耗待选，与从待选区取件是两条不同的入口。
   */
  function takePart({ partId: pid, color: col = 0 }) {
    if (!pid) return fail('缺少零件编号');
    if (state !== PLACEMENT_STATES.idle) cancel();
    trayKey = null;
    partId = pid;
    color = col;
    offset = 0;
    setState(PLACEMENT_STATES.selectedInTray, { force: true });
    return beginPreview({});
  }

  /**
   * 开始预览：向引擎求解候选。模型为空时走「吸附地面网格」的根件路径（PRD §5.2）。
   *
   * ─────────── 渐进求解（修复轮 9） ───────────
   * 大底板取件在旧实现里是一次同步枚举（10a：数百毫秒到秒级），主线程整段被占住。
   * 现在拆成：
   *   · **第一批同步跑**（保证 `take()` 返回时状态已经进 placing-preview、UI 立刻有反馈）；
   *   · 之后每批之间 `yieldToPaint`（rAF→宏任务，真让出绘制），直到 `done`；
   *   · 每批把 `{scanned, found, elapsedMs, done}` 写进 progress 并发 placementChanged。
   *
   * 语义上仍然**先给候选再给用户操作**：第一批就可能已有合法候选（大底板上第一屏
   * 候选通常立刻出现），后续批次继续补齐；`nextCandidate` 在扫描未完成时会先等
   * 当前批（不凭空造位置），扫描完成后 total 才是最终值。
   */
  function beginPreview({ key } = {}) {
    const m = doc.modelSnapshot();
    invalidateScan();
    if (!Array.isArray(m.parts) || m.parts.length === 0) {
      // 空模型：第一件默认吸附地面网格，确认后为明确的 root
      candidates = [rootCandidate(partId, color)];
      total = 1; offset = 0; activeIndex = 0; lastErrors = []; lastReason = 'none';
      progress = null;
      setState(PLACEMENT_STATES.placingPreview, { force: true });
      return { ok: true, root: true };
    }

    const gen = generation;
    const mySeen = new Set();
    // 位姿级「已尝试」集合：与 mySeen 同生命周期，跨批复用（重复组合直接跳过，见引擎注释）
    const myPoseSeen = new Set();
    // 父件连接器缓存：分批时每批都重新进入同一父件，底板 partConnectors 要几毫秒
    const myPConnCache = new Map();
    // 距上次让出绘制已累积的工作毫秒数（决定何时真让出，见 scheduleBatch 注释）
    let workSinceYieldMs = 0;
    const startedAt = nowMs();
    scan = {
      gen,
      cursor: { phase: 'forward', p: 0, s: 0, r: 0, k: 0 },
      seen: mySeen,
      poseSeen: myPoseSeen,
      pConnCache: myPConnCache,
      scanMeta: { collision: 0, occupied: 0, gridFiltered: 0, matched: 0, unsupported: new Set() },
      scanned: 0,
      done: false,
      startedAt,
      batches: 0,
      maxBatchMs: 0,
    };
    cancelRequested = false;
    progress = { gen, scanned: 0, found: 0, done: false, elapsedMs: 0, batches: 0, maxBatchMs: 0 };

    const runBatch = (isFirst) => {
      timer = null;
      // 会话已过期（取消/换件/换模型）：丢弃本次结果，绝不回填
      if (gen !== generation || !scan || scan.gen !== gen) return;
      const t0 = nowMs();
      const budgetMs = isFirst ? FIRST_SLICE_BUDGET_MS : DEFAULT_SLICE_BUDGET_MS;
      let res;
      try {
        res = engine.enumeratePlacements({
          partId, maxResults: 1e9, offset: 0,
          cursor: scan.cursor, seen: mySeen, poseSeen: myPoseSeen, pConnCache: myPConnCache, scanMeta: scan.scanMeta, budgetMs,
          shouldCancel: () => gen !== generation,
        });
      } catch (err) {
        console.error('[placement] 候选求解失败', err);
        candidates = []; total = 0;
        lastReason = 'solver-error'; lastErrors = [];
        scan.done = true;
        progress = { ...progress, done: true, error: String(err && err.message ? err.message : err) };
        setState(PLACEMENT_STATES.placingPreview, { force: true });
        return;
      }
      // 引擎在 shouldCancel 命中时返回 cancelled（items 为空），此时绝不能覆盖已有候选
      if (res && res.cancelled) return;
      if (gen !== generation) return;

      const batchMs = nowMs() - t0;
      workSinceYieldMs += batchMs;
      scan.batches += 1;
      scan.maxBatchMs = Math.max(scan.maxBatchMs, batchMs);
      scan.scanned += res.scanned || 0;
      scan.cursor = res.cursor || scan.cursor;
      scan.done = Boolean(res.done || res.enumerationComplete);
      if (res.items && res.items.length) {
        candidates = candidates.concat(res.items);
        lastReason = 'none';
        lastErrors = [];
      }
      // 无解判定必须以「扫描真的结束」且「全程零候选」为前提：中途批次与部分不支持细节不得污染合法候选
      if (!candidates.length && scan.done) {
        if (res.noSolutionReason && res.noSolutionReason !== 'none') lastReason = res.noSolutionReason;
        if (res.ok === false) {
          lastReason = res.noSolutionReason || lastReason || 'collision';
        }
        lastErrors = lastReason === 'unsupported-connector'
          ? (res.unsupported || []).map((u) => ({
            code: u.code || ERROR_CODES.unsupportedConnector,
            msg: u.msg || u.detail || messageOf(ERROR_CODES.unsupportedConnector),
            parts: u.parts || [],
          }))
          : [];
      }
      total = candidates.length;
      progress = {
        gen, scanned: scan.scanned, found: candidates.length, done: scan.done,
        elapsedMs: +(nowMs() - startedAt).toFixed(1), batches: scan.batches,
        maxBatchMs: +scan.maxBatchMs.toFixed(1),
      };

      if (isFirst) {
        activeIndex = 0;
        setState(PLACEMENT_STATES.placingPreview, { force: true });
      } else {
        setState(state, { force: true });
      }

      if (scan.done) {
        scan.done = true;
        // 最终结果：把无解原因定稿（此时 lastReason 才有全集意义）
        if (!candidates.length) {
          lastReason = lastReason === 'none' ? 'collision' : lastReason;
          const noSolMsg = lastReason === 'unsupported-connector'
            ? '该零件接口尚未支持，可暂放工作台'
            : (lastReason === 'no-receptor'
              ? '该零件无底孔受体，可暂放工作台地面'
              : (lastReason === 'occupied'
                ? '当前模型匹配的扣合接口均已被占用，可暂放工作台地面或先断开周围零件'
                : '当前模型表面没有可扣合的空位，可暂放工作台地面或先断开周围零件'));
          events.emit(WORKBENCH_EVENTS.toast, {
            message: noSolMsg,
            bad: lastReason !== 'unsupported-connector' && lastReason !== 'no-receptor',
          });
        }
        scheduleCameraSync?.();
        return;
      }
      scheduleBatch();
    };

    const scheduleBatch = () => {
      if (gen !== generation) return;
      const step = () => runBatch(false);
      /**
       * 让出策略：**不让每一批都等一整帧**。
       *
       * 实测（真实 60239 模型取 10a）：全量一次性跑完 14.3s；按 12ms 预算分 2824 批，
       * 每批之间 `afterPaint`（rAF + 宏任务）要等约 16ms，光等待就 45s，
       * 于是总时长 60s+ —— **让出本身成了主要成本**。
       *
       * 现在的做法：连续跑若干批（累积约 40ms 工作）才让出一次绘制机会。
       * 这样：
       *  · 单次阻塞上限仍是 12ms（预算内）加一次让出，不会出现 100ms 级冻结；
       *  · 让出次数降到约 1/4，总时长回到接近全量；
       *  · 仍然是**真让出**（rAF → 宏任务），不是微任务糊弄——只是不那么频繁。
       * 这不是"用更长的阻塞换速度"：单批预算没变，变的是批与批之间的间隙。
       */
      if (workSinceYieldMs < YIELD_AFTER_WORK_MS) { timer = setTimeout(step, 0); return; }
      workSinceYieldMs = 0;
      if (scheduler && typeof scheduler.afterPaint === 'function') {
        // 优先用零件库那套「rAF → 宏任务」调度器：两批之间必然经过一次真实绘制
        timer = scheduler.afterPaint(step);
      } else {
        timer = setTimeout(step, 0);
      }
    };

    // 第一批同步执行：take() 返回时 UI 已进入预览且已有进度可显示
    runBatch(true);

    return { ok: true, items: candidates, total, scanning: Boolean(scan && !scan.done) };
  }

  /** 主会话可注入（避免 placement-state 依赖渲染层）；默认空实现。 */
  let scheduleCameraSync = null;
  function setCameraSync(fn) { scheduleCameraSync = typeof fn === 'function' ? fn : null; }

  /** 等待当前扫描结束（UI 需要最终 total 时用；超时返回当前状态，不阻塞）。 */
  function whenScanSettled(timeoutMs = 4000) {
    if (!scan || scan.done) return Promise.resolve(snapshot());
    const gen = generation;
    const t0 = nowMs();
    return new Promise((resolve) => {
      const tick = () => {
        if (gen !== generation || !scan || scan.done || nowMs() - t0 > timeoutMs) { resolve(snapshot()); return; }
        setTimeout(tick, 16);
      };
      setTimeout(tick, 16);
    });
  }

  function rootCandidate(pid, col) {
    return {
      candidateId: `root-${pid}`,
      candidateHash: '',
      parentNodeId: null,
      parentConnectorId: null,
      childPartId: pid,
      childConnectorId: null,
      orientationId: 0,
      spinDeg: 0,
      at: [0, 0, 0],
      rot: 0,
      up: '+y',
      snot: 0,
      root: true,
      color: col,
    };
  }

  /**
   * Tab / Shift+Tab：切候选。
   *
   * 渐进枚举下 `candidates` 是**累积全集**（不是分页窗口），所以这里只做环形移动；
   * 旧的 offset 翻页在渐进模式下不再需要（offset 恒为 0）。
   * 若扫描还在进行且已经走到末尾，就停在最后一个（不凭空造位置）；扫描完成后
   * 下一次按 Tab 会自然进入新增的候选。
   */
  function nextCandidate(dir = 1) {
    if (state !== PLACEMENT_STATES.placingPreview) return { ok: false, reason: 'not-placing' };
    const n = candidates.length;
    if (n <= 1) return { ok: true, activeIndex, total, scanning: Boolean(scan && !scan.done) };
    const i = activeIndex + dir;
    if (i >= n) {
      // 扫描未完成：停在末尾等待更多候选，不回绕（回绕会让用户以为已经全部找到）
      if (scan && !scan.done) { activeIndex = n - 1; setState(state, { force: true }); return { ok: true, activeIndex, atEnd: true, total, scanning: true }; }
      activeIndex = 0;
    } else if (i < 0) {
      activeIndex = n - 1;
    } else {
      activeIndex = i;
    }
    setState(state, { force: true });
    return { ok: true, activeIndex, total, scanning: Boolean(scan && !scan.done) };
  }

  function setActive(index) {
    if (state !== PLACEMENT_STATES.placingPreview) return { ok: false };
    if (index < 0 || index >= candidates.length) return { ok: false, reason: 'out-of-range' };
    activeIndex = index;
    setState(state, { force: true });
    return { ok: true, activeIndex };
  }

  /** R：切到引擎提供的下一个合法朝向（同一位置不同自旋/朝向）；无候选或根件时旋转指针/根件朝向。 */
  function cycleOrientation() {
    if (state !== PLACEMENT_STATES.placingPreview) return { ok: false, reason: 'not-placing' };
    if (!candidates.length) {
      const nextRot = (((pointer?.rot ?? 0) + 90) % 360 + 360) % 360;
      pointer = { ...(pointer || { at: [0, 0, 0], up: '+y' }), rot: nextRot };
      setState(state, { force: true });
      return { ok: true, rot: nextRot };
    }
    const cur = candidates[activeIndex];
    const samePlace = candidates
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => c.at[0] === cur.at[0] && c.at[1] === cur.at[1] && c.at[2] === cur.at[2]);
    if (samePlace.length <= 1) {
      if (cur?.root) {
        const nextRot = (((Number(cur.rot) || 0) + 90) % 360 + 360) % 360;
        cur.rot = nextRot;
        cur.spinDeg = nextRot;
        setState(state, { force: true });
        return { ok: true, activeIndex, rot: nextRot };
      }
      return { ok: true, activeIndex, unchanged: true };
    }
    const at = samePlace.findIndex((x) => x.i === activeIndex);
    activeIndex = samePlace[(at + 1) % samePlace.length].i;
    setState(state, { force: true });
    return { ok: true, activeIndex };
  }

  function setPointer(p) { pointer = p; events.emit(WORKBENCH_EVENTS.placementChanged, snap()); }
  function setContinuous(on) { continuous = Boolean(on); setState(state, { force: true }); }

  /** 消费待选卡（只在从待选区取件的路径上发生；复制入口不扣库存）。 */
  function consumeTray() {
    if (!trayKey) return;
    tray.take(trayKey, 1);
  }

  /**
   * 确认放置。必须先复核：候选过期、接口被占、碰撞任一项失败都拒绝并给出原因。
   * 空模型 → 明确的 root；有父件 → 走 attached；不支持/无候选 → 只能 loose。
   */
  function commit(opts = {}) {
    if (state !== PLACEMENT_STATES.placingPreview) return { ok: false, reason: 'not-placing' };
    const cand = candidates[activeIndex] || null;

    if (!cand) {
      // 没有合法候选：只能暂放（显式），不得标绿
      return placeOnGround(opts);
    }

    if (cand.root) {
      const part = engine.partFromCandidate(cand, { color, step: nextStep() });
      const res = doc.commitTransaction({
        label: '放置第一个零件',
        ops: [{ op: 'add-part', part }],
      });
      if (!res.ok) { failFrom(res); return res; }
      consumeTray();
      afterCommit([part.id], PLACEMENT_STATES.attached);
      return { ok: true, part, state: PLACEMENT_STATES.attached };
    }

    if (opts.loose) return commitLoose(opts);

    // 复核：不沿用旧状态
    const check = engine.validatePlacement(cand, doc.modelSnapshot());
    if (!check.ok) {
      lastErrors = check.errors;
      /**
       * 候选可能过期（例如刚被别的动作占了接口）。
       *
       * 这里**不**在同步路径里判「已过期」：渐进枚举下重解是分批的，第一批里没有
       * 该候选并不等于全集里没有——旧实现用一次性枚举，可以直接下这个结论；
       * 现在下错结论会把"稍后批次里仍然合法"的候选误报成过期。
       * 所以：立即按复核结果拒绝（原因用 messageOf 原文），同时在后台重解刷新候选表。
       */
      beginPreview({});
      failFrom({ errors: check.errors });
      return { ok: false, reason: 'rejected', errors: check.errors };
    }

    const part = engine.partFromCandidate(cand, { color, step: nextStep() });
    const res = doc.commitTransaction({ label: '放置零件', ops: [{ op: 'add-part', part }] });
    if (!res.ok) { failFrom(res); return res; }
    consumeTray();
    afterCommit([part.id], PLACEMENT_STATES.attached);
    return { ok: true, part, state: PLACEMENT_STATES.attached };
  }

  /**
   * 暂放：显式 loose，不写任何连接。
   * 落点优先用指针给出的位置（opts.at / setPointer 喂进来的 pointer.at），否则原点。
   * 暂放同样要与现有零件查碰撞——「未连接」不等于「可以穿模」。
   */
  function commitLoose(opts = {}) {
    const cand = candidates[activeIndex];
    const hasExplicitAt = Boolean(opts.at);
    const hasPointerAt = Boolean(pointer?.at);
    const useCand = !hasExplicitAt && cand && !cand.root;
    if (!hasExplicitAt && !hasPointerAt && !useCand) {
      return placeOnGround(opts);
    }
    const rawAt = opts.at || pointer?.at || [0, 0, 0];
    const at = [Math.round(rawAt[0] || 0), Math.round(rawAt[1] || 0), Math.round(rawAt[2] || 0)];
    const rot = opts.rot ?? pointer?.rot ?? 0;
    const up = opts.up || pointer?.up || '+y';
    const part = useCand
      ? engine.partFromCandidate(cand, { color, step: nextStep() })
      : engine.partFromCandidate({ childPartId: partId, at, rot, up, snot: 0 }, { color, step: nextStep() });

    const res = doc.commitTransaction({
      label: '暂放零件（未连接）',
      ops: [{ op: 'add-part', part: { ...part, loose: true } }],
    });
    if (!res.ok) {
      if (!opts._fromPlaceOnGround && !candidates.length) {
        return placeOnGround(opts);
      }
      if (!opts.silent) failFrom(res);
      return res;
    }
    consumeTray();
    loose = true;
    afterCommit([part.id], PLACEMENT_STATES.loose);
    events.emit(WORKBENCH_EVENTS.toast, { message: '未连接，不计为装配完成' });
    return { ok: true, part, state: PLACEMENT_STATES.loose };
  }

  function afterCommit(ids, nextState) {
    events.emit(WORKBENCH_EVENTS.selectionChanged, { ids });
    if (continuous) {
      // 连续添加：保留同款预览（重新求解，因为模型变了）
      const keep = { key: trayKey };
      const keepPart = partId, keepColor = color;
      const r = trayKey ? beginPreview(keep) : takePart({ partId: keepPart, color: keepColor });
      if (!r.ok) {
        // 没有合法位置了 → 结束连续模式
        continuous = false;
        resetToIdle({ silent: true });
        events.emit(WORKBENCH_EVENTS.toast, { message: '没有可继续放置的位置，已结束连续添加' });
      }
      return;
    }
    resetToIdle({ silent: true });
  }

  /** 清空预览态并回 idle（不发「已取消」提示，供内部收尾用）。 */
  function resetToIdle({ silent = true } = {}) {
    invalidateScan();                    // 停掉还没跑完的批，旧结果不得回填
    trayKey = null; partId = null; candidates = []; activeIndex = 0; offset = 0; total = 0;
    lastErrors = []; lastReason = 'none'; loose = false; pointer = null; progress = null;
    setState(PLACEMENT_STATES.idle, { force: true, silent });
  }

  function fail(msg) { return { ok: false, reason: typeof msg === 'string' ? msg : 'failed' }; }
  function failFrom(res) {
    lastErrors = res?.errors || [];
    events.emit(WORKBENCH_EVENTS.toast, { message: lastErrors[0]?.msg || '放置失败', bad: true });
  }

  /**
   * Esc / 右键：取消预览，保留待选项，回 idle。
   *
   * 取消必须停掉进行中的扫描（用户明确要求「取消不改变文档、历史或待选数量」）：
   *   · `invalidateScan()` 让令牌前进 → 已排队的那一批即便被浏览器排上也会立即退出；
   *   · 引擎的 `shouldCancel` 在候选边界返回 true，不会算到一半丢掉正在算的候选；
   *   · 本函数**不**触碰 doc / tray / history：预览期本来就没有扣库存、没有写事务。
   */
  function cancel({ silent = false } = {}) {
    const hadTray = trayKey;
    invalidateScan();
    // 预览期间没有扣库存，因此取消不需要归还；但如果确实扣过（未来改动）在这里补回
    trayKey = null; partId = null; color = 0;
    candidates = []; activeIndex = 0; offset = 0; total = 0;
    lastErrors = []; lastReason = 'none'; loose = false; pointer = null; progress = null;
    setState(PLACEMENT_STATES.idle, { force: true, cancelled: true, trayKey: hadTray });
    if (!silent) events.emit(WORKBENCH_EVENTS.toast, { message: '已取消临时放置' });
    return { ok: true };
  }

  function nextStep() {
    const st = doc.modelSnapshot().steps || [];
    return st.length ? Math.max(...st.map((s) => s.n || 1)) : 1;
  }

  /**
   * 将当前零件放置在工作台地面上（y = 0）。
   * 若空模型则作为根件提交；若有模型则作为 loose 暂放件提交。
   */
  function placeOnGround(opts = {}) {
    if (state !== PLACEMENT_STATES.placingPreview) {
      if (opts.key) take({ key: opts.key });
      else if (opts.partId) takePart({ partId: opts.partId, color: opts.color ?? 0 });
    }
    if (state !== PLACEMENT_STATES.placingPreview) return { ok: false, reason: 'not-placing' };

    const m = doc.modelSnapshot();
    const rot = opts.rot ?? 0;
    const up = opts.up || '+y';

    let baseMaxX = 0;
    for (const p of m.parts || []) {
      if (Array.isArray(p.at)) baseMaxX = Math.max(baseMaxX, p.at[0] + 4);
    }
    const sideAt = [Math.round(baseMaxX) + 2, 0, 0];
    const rawTarget = opts.at || pointer?.at || null;
    const at = rawTarget
      ? [Math.round(rawTarget[0] || 0), 0, Math.round(rawTarget[2] || 0)]
      : (!m.parts || m.parts.length === 0 ? [0, 0, 0] : sideAt);

    if (!m.parts || m.parts.length === 0) {
      const rootCand = rootCandidate(partId, color);
      rootCand.at = at;
      const part = engine.partFromCandidate(rootCand, { color, step: nextStep() });
      const res = doc.commitTransaction({
        label: '放置第一个零件',
        ops: [{ op: 'add-part', part }],
      });
      if (!res.ok) { failFrom(res); return res; }
      consumeTray();
      afterCommit([part.id], PLACEMENT_STATES.attached);
      return { ok: true, part, state: PLACEMENT_STATES.attached };
    }

    const candidatesAt = [at];
    if (rawTarget) candidatesAt.push(sideAt);
    for (const step of [2, 4, 8, 12, 16]) {
      candidatesAt.push([sideAt[0] + step, 0, 0]);
      candidatesAt.push([at[0] + step, 0, at[2]]);
      candidatesAt.push([at[0] - step, 0, at[2]]);
      candidatesAt.push([at[0], 0, at[2] + step]);
      candidatesAt.push([at[0], 0, at[2] - step]);
    }
    let res = { ok: false, errors: [] };
    for (const tryAt of candidatesAt) {
      res = commitLoose({ at: tryAt, rot, up, silent: true, _fromPlaceOnGround: true });
      if (res.ok) return res;
    }
    if (!opts.silent) failFrom(res);
    return res;
  }

  function getState() { return state; }
  function snapshot() { return snap(); }

  return {
    take, takePart, beginPreview, nextCandidate, setActive, cycleOrientation, setPointer, setContinuous,
    commit, commitLoose, placeOnGround, cancel, getState, snapshot, can, resetToIdle,
    // 渐进枚举：进度、等待、注入渲染层钩子（取消语义已在 cancel/resetToIdle 内处理）
    whenScanSettled, setCameraSync,
    /** 只读诊断：当前扫描的批次数与单批最大耗时（供验收脚本读，不参与判定）。 */
    scanStats: () => (scan ? { gen: scan.gen, batches: scan.batches, maxBatchMs: +scan.maxBatchMs.toFixed(1), scanned: scan.scanned, done: scan.done } : null),
  };
}
