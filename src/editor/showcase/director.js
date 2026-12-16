// 展示态分阶段导演（纯 JS，零 WebGL / DOM / Three.js 依赖，可在 Node 直接单测）。
//
// 职责：
//   1. 五态状态机 idle → entrance → rest ⇄ idle_cue，任意时刻可被 interrupt() 平滑打断到 returning；
//   2. 12 秒无交互自动触发一次闲置彩蛋（静音只关自动播放，手动重播仍可用）；
//   3. 统一子弹时间引擎（规格 §4.2）：仿真时间轴上的 0/1 个慢放窗口，五次 Hermite 进出斜坡；
//   4. 单帧步进契约：realDt 钳到 [0, 0.05]（后台标签页 dt 暴涨不得把剧情一次跳完），
//      simDt = realDt × timeScale，所有动画要素共用 simDt 以保持同步。

/** 五次 Hermite 缓动（clamp 到 [0,1]）；端点一阶、二阶导均为 0，出入无顿挫。 */
export function smootherstep(t) {
  const x = t < 0 ? 0 : (t > 1 ? 1 : t);
  return x * x * x * (x * (x * 6 - 15) + 10);
}

const DEFAULT_MIN_SCALE = 0.20;
const DEFAULT_RAMP_FRAC = 0.25;
const clamp = (x, lo, hi) => (x < lo ? lo : (x > hi ? hi : x));

/**
 * 规格 §4.2 的子弹时间曲线：窗口外 1.0，窗口内按 `rampFrac` 分三段
 * （五次 Hermite 降 → 平台 minScale → 五次 Hermite 升）。
 *
 * @param {number} simT 仿真时间（秒）
 * @param {{simStart:number, simEnd:number, minScale?:number, rampFrac?:number}|null} btWindow
 * @returns {number} timeScale ∈ [minScale, 1]
 */
export function computeBulletTimeScale(simT, btWindow) {
  const minScale = clamp(Number(btWindow?.minScale ?? DEFAULT_MIN_SCALE), 0.01, 1);
  const rampFrac = clamp(Number(btWindow?.rampFrac ?? DEFAULT_RAMP_FRAC), 1e-6, 0.5);
  const start = Number(btWindow?.simStart);
  const end = Number(btWindow?.simEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 1;
  const t = Number(simT);
  if (!Number.isFinite(t) || t <= start || t >= end) return 1;
  const u = (t - start) / (end - start);
  if (u <= rampFrac) return 1 - (1 - minScale) * smootherstep(u / rampFrac);
  if (u >= 1 - rampFrac) return 1 - (1 - minScale) * smootherstep((1 - u) / rampFrac);
  return minScale;
}

/**
 * 创建导演实例。
 *
 * @param {{idleDelayMs?: number, returnDuration?: number}} [opts]
 */
export function createShowcaseDirector({ idleDelayMs = 12000, returnDuration = 0.28 } = {}) {
  const state = {
    phase: 'idle',
    archetype: 'none',
    muted: false,
    /** 当前剧本的仿真时间轴长度（秒）。 */
    duration: 0,
    simT: 0,
    timeScale: 1,
    btIntensity: 0,
    bulletTimeActive: false,
    btWindow: null,
    runOptions: null,
    runKind: null,
    returnAlpha: 0,
    returnElapsed: 0,
    lastActivityAt: Number.NEGATIVE_INFINITY,
    restEnteredAt: Number.NEGATIVE_INFINITY,
    finishedFlag: false,
  };

  const resetTimeline = () => {
    state.simT = 0;
    state.timeScale = 1;
    state.btIntensity = 0;
    state.bulletTimeActive = false;
    state.finishedFlag = false;
  };

  const enterPhase = (phase, nowMs) => {
    state.phase = phase;
    if (phase === 'rest') {
      state.restEnteredAt = Number.isFinite(nowMs) ? nowMs : 0;
      state.runKind = null;
      state.runOptions = null;
      state.returnAlpha = 0;
      state.returnElapsed = 0;
    }
    if (phase === 'idle') {
      state.runKind = null;
      state.runOptions = null;
      resetTimeline();
    }
  };

  /** 播放一次入场剧本；`archetype === 'none'` 时不开场（返回 false）。 */
  function playEntrance(opts = {}) {
    if (state.archetype === 'none') return false;
    resetTimeline();
    state.runKind = 'entrance';
    state.runOptions = opts;
    state.duration = Math.max(1e-6, Number(state.entranceDuration) || 0.1);
    state.btWindow = normalizeBtWindow(state.entranceBt, state.duration);
    enterPhase('entrance', -Infinity);
    return true;
  }

  /** 播放一次闲置彩蛋剧本。 */
  function playIdleCue(opts = {}) {
    if (state.archetype === 'none') return false;
    resetTimeline();
    state.runKind = 'idle_cue';
    state.runOptions = opts;
    state.duration = Math.max(1e-6, Number(state.idleDuration) || 0.1);
    state.btWindow = normalizeBtWindow(state.idleBt, state.duration);
    enterPhase('idle_cue', -Infinity);
    return true;
  }

  /** 用户交互打断：进入 returning，`returnAlpha` 在 returnDuration 内 1 → 0。 */
  function interrupt() {
    if (state.phase !== 'entrance' && state.phase !== 'idle_cue') return false;
    state.phase = 'returning';
    state.returnAlpha = 1;
    state.returnElapsed = 0;
    state.timeScale = 1;
    state.btIntensity = 0;
    state.bulletTimeActive = false;
    state.finishedFlag = false;
    return true;
  }

  /** 停止演出；`immediate` 瞬时归位，否则走平滑中断。 */
  function stop({ immediate = false, nowMs = Date.now() } = {}) {
    if (immediate) {
      state.returnAlpha = 0;
      state.returnElapsed = 0;
      state.timeScale = 1;
      state.btIntensity = 0;
      state.bulletTimeActive = false;
      state.finishedFlag = false;
      // 入静时刻必须取「现在」，不能写死 0：否则闲置倒计时会被当成早已超时，下一帧立刻触发彩蛋。
      enterPhase('rest', nowMs);
      return;
    }
    if (!interrupt()) {
      state.returnAlpha = 0;
      state.finishedFlag = false;
      enterPhase('rest', nowMs);
    }
  }

  /** 静音只关「自动入场 / 12s 自动闲置」，手动 playEntrance / playIdleCue 不受影响。 */
  function setMuted(flag) {
    state.muted = Boolean(flag);
  }

  function markActivity(nowMs) {
    state.lastActivityAt = Number.isFinite(nowMs) ? nowMs : 0;
  }

  /** 12s 闲置判定：仅 rest 且未静音、非 none、允许自动播放、且距最近活动/入静足够久。 */
  function shouldTriggerIdle(nowMs, canAutoPlay) {
    if (state.phase !== 'rest') return false;
    if (state.muted) return false;
    if (state.archetype === 'none') return false;
    if (!canAutoPlay) return false;
    const now = Number.isFinite(nowMs) ? nowMs : 0;
    const since = Math.max(
      Number.isFinite(state.lastActivityAt) ? state.lastActivityAt : Number.NEGATIVE_INFINITY,
      Number.isFinite(state.restEnteredAt) ? state.restEnteredAt : Number.NEGATIVE_INFINITY,
    );
    if (!Number.isFinite(since)) return false;
    return now - since >= idleDelayMs;
  }

  /**
   * 单帧推进。返回帧描述，调用方只需读 `changed`（false 时不必请求渲染）。
   */
  function step(dt, { reduceMotion = false, nowMs = Date.now() } = {}) {
    const realDt = clamp(Number(dt) || 0, 0, 0.05);
    // `finished` 是边沿信号：只有「本帧刚刚走完一个剧本」才为 true，
    // 否则 rest 里每帧都返回 true，调用方会误以为还在跑。
    state.finishedFlag = false;

    // 动效降级（无头 SHOT / prefers-reduced-motion）：立即停演并回到 idle。
    if (reduceMotion) {
      const wasActive = state.phase === 'entrance' || state.phase === 'idle_cue' || state.phase === 'returning';
      if (wasActive) {
        state.returnAlpha = 0;
        state.timeScale = 1;
        state.btIntensity = 0;
        state.bulletTimeActive = false;
        state.finishedFlag = false;
        enterPhase('idle', nowMs);
      }
      return frame(false, realDt, 0);
    }

    if (state.phase === 'entrance' || state.phase === 'idle_cue') {
      state.timeScale = state.btWindow ? computeBulletTimeScale(state.simT, state.btWindow) : 1;
      const minScale = clamp(Number(state.btWindow?.minScale ?? DEFAULT_MIN_SCALE), 0.01, 1);
      const denom = Math.max(1e-9, 1 - minScale);
      state.btIntensity = clamp((1 - state.timeScale) / denom, 0, 1);
      state.bulletTimeActive = Boolean(state.btWindow) && state.timeScale < 1 - 1e-9;
      // 末帧不许把仿真时间推出剧本长度：simDt 一并截断，调用方的增量积分与 simT 保持同一口径。
      const rawSimDt = realDt * state.timeScale;
      const simDt = Math.min(rawSimDt, Math.max(0, state.duration - state.simT));
      state.simT += simDt;
      // 结束帧仍要带着本次演出的 opts 返回：调用方要靠它把最后一帧姿态算到 exact identity，
      // 而 enterPhase('rest') 会把 runOptions 清空，所以必须先留一份。
      const runOptions = state.runOptions;
      if (state.simT >= state.duration) {
        state.simT = state.duration;
        state.timeScale = 1;
        state.btIntensity = 0;
        state.bulletTimeActive = false;
        state.finishedFlag = true;
        enterPhase('rest', nowMs);
      }
      return { ...frame(true, realDt, simDt), runOptions };
    }

    if (state.phase === 'returning') {
      state.returnElapsed += realDt;
      const k = returnDuration > 0 ? clamp(state.returnElapsed / returnDuration, 0, 1) : 1;
      state.returnAlpha = 1 - smootherstep(k);
      const done = k >= 1;
      if (done) {
        state.returnAlpha = 0;
        state.finishedFlag = true;
        enterPhase('rest', nowMs);
      }
      return frame(true, realDt, realDt * state.returnAlpha);
    }

    // rest / idle：零计算，不得触发渲染。
    return frame(false, realDt, 0);
  }

  function frame(changed, realDt = 0, simDt = 0) {
    return {
      changed,
      phase: state.phase,
      simT: state.simT,
      // changed=false 时 simDt 无意义（没有推进剧情），一律报 0；realDt 仍如实回钳制后的真实帧长。
      simDt: changed ? simDt : 0,
      realDt,
      timeScale: state.timeScale,
      btIntensity: state.btIntensity,
      bulletTimeActive: state.bulletTimeActive,
      returnAlpha: state.returnAlpha,
      finished: state.finishedFlag,
      runOptions: state.runOptions,
    };
  }

  function getState() {
    return {
      phase: state.phase,
      active: state.phase === 'entrance' || state.phase === 'idle_cue' || state.phase === 'returning',
      running: state.phase === 'entrance' || state.phase === 'idle_cue',
      archetype: state.archetype,
      muted: state.muted,
      timeScale: state.timeScale,
      btIntensity: state.btIntensity,
      bulletTimeActive: state.bulletTimeActive,
      simT: state.simT,
      returnAlpha: state.returnAlpha,
    };
  }

  function normalizeBtWindow(bt, duration) {
    if (!bt) return null;
    const start = Number(bt.simStart);
    const end = Number(bt.simEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    const d = Math.max(1e-6, Number(duration) || 0);
    return {
      simStart: clamp(start, 0, d),
      simEnd: clamp(end, 0, d),
      minScale: clamp(Number(bt.minScale ?? DEFAULT_MIN_SCALE), 0.01, 1),
      rampFrac: clamp(Number(bt.rampFrac ?? DEFAULT_RAMP_FRAC), 1e-6, 0.5),
    };
  }

  function configure({
    archetype = 'none',
    entranceDuration = 1.0,
    idleDuration = 1.0,
    entranceBt = null,
    idleBt = null,
    bulletTimeEnabled = true,
  } = {}) {
    state.archetype = String(archetype || 'none');
    state.entranceDuration = Math.max(1e-6, Number(entranceDuration) || 0.1);
    state.idleDuration = Math.max(1e-6, Number(idleDuration) || 0.1);
    state.entranceBt = bulletTimeEnabled ? entranceBt : null;
    state.idleBt = bulletTimeEnabled ? idleBt : null;
    state.bulletTimeEnabled = Boolean(bulletTimeEnabled);
    if (state.phase === 'idle' && state.archetype === 'none') resetTimeline();
  }

  return {
    configure,
    playEntrance,
    playIdleCue,
    interrupt,
    stop,
    setMuted,
    markActivity,
    shouldTriggerIdle,
    step,
    getState,
  };
}

export default createShowcaseDirector;
