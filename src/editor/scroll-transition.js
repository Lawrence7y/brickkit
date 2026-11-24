// 共享视口过渡（PRD §3.4）：滚动期间把同一个 canvas 容器从搭建构图连续插值到展示构图。
//
// 铁律：
//   · 只改容器的位置/尺寸与投影尺度，**不修改任何零件物理坐标**；
//   · 进度驱动（不排队补播）、幂等、可反向，抖动不得跳变；
//   · 过渡期间不提交任何编辑：正在放置时先取消预览并短提示。
//
// ───────────────────── 起点为什么必须冻结（2026-10-29 修复，保留） ─────────────────────
// 旧实现每次 set() 都读 stageEl.getBoundingClientRect()。可进度口径要求
// 「轨道顶越过视口」才开始过渡，而首屏会先正常滚走：等过渡真启动时 stage 早已是负 y，
// 于是插值的**起点本身就是屏幕外的矩形**。实测 1440×900、scrollY=988 时
// 模型投影 y=-638..-245，画面上什么都没有；1440/1280/1920/768/390 五种尺寸全部复现，
// 21 个采样点里有 11–15 个点模型完全不可见。
//
// 现在：
//   1. 起点用**文档坐标**测量（stage 的 top+scrollY），任何滚位测都得到同一矩形；
//      进度归零或 resize 时重新冻结，过渡过程中不再变。
//   2. 终点也在同一坐标系里算：展示左栏的文档坐标减去「进度 1 时的滚动量」。
//   3. 进度从第 1 像素滚动就开始（scrollY / maxScroll），不再等轨道越顶。
//      配合 position:fixed 的视口矩形，模型从滚动第一帧起就钉在画面安全区里。
//
// ───────────────────── 逐帧跳动：根因与修法（2026-10-29 第二轮） ─────────────────────
// 实测（out/r2-baseline/report.json，dist ec1473e…）：314 个 rAF 采样里 29 帧
// 「scrollY 变了但画面容器没动」（staleFrames），3 帧单帧位移 >40px（jumpFrames），
// 帧间隔 p50=5ms / p95=76ms / max=1290ms。代码层两个根因：
//
//   1. schedule(p) 在已有 rAF 时直接 return，回调闭包捕获的是**第一次**事件的 p：
//      一帧内后续滚动事件全部丢弃，进度只能一帧一跳地追。
//      → 现在 schedule() 只写「最新目标」，rAF 循环每帧读取当前目标，闭包不再捕获 p。
//   2. set() 每帧 measure()（getBoundingClientRect ×2）并写 left/top/width/height，
//      每次写都触发布局；更糟的是容器尺寸一变，main.js 的 ResizeObserver 就会
//      调 renderer.setSize() —— 等于**每滚一个像素重新分配一次 GPU 绘制缓冲**。
//      → 现在过渡期间布局尺寸恒定：进入过渡时把 #viewport 钉在起点矩形的
//        position:fixed + left/top/width/height（**只写这一次**），此后每帧只写
//        transform: translate(dx,dy) scale(sx,sy)（transform-origin:0 0）。
//        布局尺寸不变 → canvas 尺寸不变 → ResizeObserver 不触发；GPU 只做一次合成。
//   3. 收敛曲线见下（60ms 指数段 + 200ms 硬落点），反向从当前显示值直接改向，不补播。
//
// ───────────────────── 与 main.js 的接口契约（2026-10-29） ─────────────────────
//   · 滚动事件 → schedule(p)：只更新目标，合并到下一帧，消费的是**最新**值。
//     它自己就合并到 rAF，**不要再在外面包一层 rAF**（那会固定多出一帧延迟）；
//     直接在 scroll 监听里调即可，一帧内调多次只有最后一次生效。
//   · 程序化瞬时定位（resize 重放、点「返回搭建」）→ set(p)：立即应用，不经过收敛；
//     set(0) 等价的瞬间释放也走这里（schedule(0) 是「平滑滚回顶部」，收敛到 0 才释放）。
//   · onProgress(p) 每帧回调一次，p 是**当前显示**进度（收敛后的值，不是最新目标）；
//     它只用于 UI 状态（body[data-scroll]、事件广播），**绝不能在里面 setSize/setPixelRatio**。
//   · onResize(null)                             → 已回到常规布局（#viewport 恢复 absolute inset:0），
//                                                  请把 canvas 像素尺寸重新对齐 stage；
//     onResize({ entering: true, from, reason }) → 容器已锁成 position:fixed 的 from 尺寸，
//                                                  请把 canvas 像素尺寸对齐 from.w × from.h（resizeCanvas）；
//                                                  reason = 'enter' | 'refresh'。
//   · onResize **只在这三个时点回调**：进入过渡、refreshFrom（起点尺寸变化）、退出过渡。
//     过渡期间不再逐帧回调，也不要每帧读 clientWidth/clientHeight 判断尺寸——
//     布局尺寸恒定，视觉尺寸由 transform 缩放表达。
//
// ───────────────────── 首帧位移：为什么改成"稳定基座"（2026-10-30 修复轮） ─────────────────────
// 审计轮（Round 5，构建 7429F964…）用连续 rAF 逐帧追踪复现：滚动突变的第一帧，
// 画布 top 从 152px 掉到 -276px，模型垂直投影 minY 变成 -94.7px（整体飞出上边界），
// 约 1 帧 9.5ms 后恢复。根因不是"修正算错"，而是**修正发生在下一帧**：
//   #viewport 平时是 `position:absolute; inset:0`，属于文档流；浏览器先把文档按新
//   scrollY 平移（这一步在合成线程上完成，主线程不知情），而把它钉成 fixed 的
//   applyFixedBox 被排在 rAF 里 —— 于是必然存在一帧"基座还随文档走"的中间态。
//
// 现在的做法（stableBase）：**基座从一开始就是 fixed**，滚动只改 transform（GPU 合成），
// 文档滚动永远不发生在这个元素上，因此不存在"先滚走再修正"的窗口。
// 三条约束：
//   1. 静止时也 pinned：矩形 = #stage 的屏幕矩形（scrollY=0 时与 absolute inset:0 完全重合，
//      视觉零差异；也不加投影，.is-pinned 只负责定位）。
//   2. 只在布局真的变化时重算基座（resize / 视图切换 / refreshFrom），**绝不逐帧读布局**。
//   3. 不用 z-index 抢层级：舞台内的角标/空态/进度提示仍画在画布之上（它们 z-index:6），
//      只有进入过渡、这些层已淡出时才由 .is-fixed 抬到 15。
// 默认 stableBase=false，保持单屏/旧调用方（单元测试锁定的 ISSUE-06 释放语义）逐字不变。

// ───────────────────── 收敛曲线 ─────────────────────
// 目标每次变化都把（anchorValue = 此刻的显示值, anchorAt = 此刻）重新锚定，帧内按已过时间求值：
//   elapsed ≤ 120ms  ：decay = e^(-elapsed/60)                    —— 一阶指数，时间常数 60ms；
//   120ms < elapsed  ：decay = e^-2 · ((200-elapsed)/80)^(4/3)      —— 收尾段，起点值与斜率都和
//                                                                    指数段连续，200ms 处正好落到 0。
// 于是：持续滚动时（目标每帧都变，elapsed≈一帧）表现为 60ms 指数平滑，且永远朝**最新**目标走；
//       停止输入后 200ms 正好 |target-current| = 0（满足 < 1e-3 的硬指标），落点无跳变。
// 纯 60ms 指数在 200ms 还剩 e^-3.33≈3.6%，与「200ms 内 <1e-3」数学上不可能同时成立；
// 收尾段就是为这个硬指标加的（同量级观感，末尾平滑归零）。

const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const smooth = (t) => t * t * (3 - 2 * t);
/** 避免 -0 出现在 transform 字符串里。 */
const nz = (v) => (Object.is(v, -0) ? 0 : v);
const px = (v) => `${nz(Math.round(v * 100) / 100)}px`;
const fixed5 = (v) => String(nz(Number(v.toFixed(5))));

/**
 * 分段区间。
 *
 * `modelMove` 的起点是 **0**，不是 0.15（2026-10-29 第二轮修正）。
 * 旧值让「进度 0~0.15」这段里模型完全不动：1440×900 下从 scrollY=0 滚到 ≈240
 * 的整段行程中，`#viewport` 的 transform 一直是恒等矩阵（实测 4 个采样点连续相同），
 * 用户滚了半屏画面却纹丝不动，然后突然开始缩小 —— 这就是"逐帧跳动"观感的主要来源。
 * 现在从第一个像素起就连续插值：滚多少、画面就动多少。
 * 工具淡出仍保留 0~0.25 的独立区间（它是透明度，不是位移，不参与"模型是否跟着走"的判据）。
 */
export const SCROLL_STAGES = Object.freeze({
  toolsFadeOut: [0, 0.25],
  modelMove: [0, 1],
  controlsFadeIn: [0.6, 1],
  displayScale: 0.68,
});

/** 顶栏高度（与 #topbar 的 CSS 一致）。安全区从这里往下算。 */
const TOPBAR = 48;

/** 收敛：输入停止后最迟这个时刻精确落点（±1e-3 的硬指标）。 */
const SETTLE_MS = 200;
/** 指数段的时间常数。 */
const TAU_MS = 60;
/** 指数段结束（= 2τ）。 */
const TAU_FULL_MS = TAU_MS * 2;
const DECAY_AT_FULL = Math.exp(-2);
/** 收尾段幂次：在 120ms 处与指数段斜率连续（p = 80/60）。 */
const FINISH_POW = 4 / 3;
/** 小于这个差值直接吸附到目标，避免无限逼近。 */
const SNAP = 1e-3;
/** 目标 ≤ 这个值视为「回到顶部」，收敛后彻底释放。 */
const ZERO_EPS = 0.002;
/** release() 必须逐个清空的样式（只清一部分会残留，见 release 注释）。 */
const FIXED_PROPS = ['position', 'left', 'top', 'width', 'height', 'right', 'bottom', 'transform', 'transformOrigin', 'willChange'];
/**
 * 页面滚离顶部超过这个距离时，**不允许**把 #viewport 交还文档流。
 *
 * #viewport 在文档流里是 `absolute; inset:0`，位置由 #stage 决定；而 #stage 的文档 y
 * 在 1440×900 下是 152。一旦页面停在 scrollY=1650 处还把 fixed 基座撤掉，模型就落到
 * 视口坐标 y = 152 − 1650 = −1498，整块飞出屏幕顶部。
 *
 * 这不是推测：审计构建（viewer.delivered.html，sha 2141…）上原样复现了两帧
 * ——scrollY=1650 时 viewport.top=-1498、模型投影 y=-1388.7..-846.6；scrollY=1052 时
 * top=-900、y=-790.7..-248.6。调用栈是「返回搭建」按钮 → release()。
 * 唯一能安全撤掉 fixed 基座的时刻是滚动回到顶部、#stage 就在它该在的位置。
 */
const RELEASE_SCROLL_EPS = 2;

const defaultNow = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
const defaultRaf = (cb) => globalThis.requestAnimationFrame(cb);
const defaultCancelRaf = (id) => globalThis.cancelAnimationFrame(id);

/** 元素在**文档**坐标下的矩形：与当前滚动位置无关，任何滚位测都一样。 */
function docRectOf(el) {
  const r = el.getBoundingClientRect();
  const win = el.ownerDocument?.defaultView || globalThis;
  return { x: r.left + (win.scrollX || 0), y: r.top + (win.scrollY || 0), w: r.width, h: r.height };
}

/**
 * 收敛衰减系数：0 → 1（保留完整差值），200ms → 0（精确落点）。
 * 分段见文件头的「收敛曲线」。
 */
function decayAt(elapsedMs) {
  if (!(elapsedMs > 0)) return 1;
  if (elapsedMs < TAU_FULL_MS) return Math.exp(-elapsedMs / TAU_MS);
  if (elapsedMs >= SETTLE_MS) return 0;
  const u = (SETTLE_MS - elapsedMs) / (SETTLE_MS - TAU_FULL_MS);
  return DECAY_AT_FULL * Math.pow(u, FINISH_POW);
}

export function createScrollTransition({
  viewport, stageEl, displayStageEl, toolbarEls, controlsEls, displayBarEl,
  onProgress, onResize, reduceMotion = () => false, onBeforeCommit,
  // 可选注入（默认走浏览器全局）：单元测试用假 DOM + 手动推进的 rAF。
  now = defaultNow, raf = defaultRaf, cancelRaf = defaultCancelRaf,
  /**
   * 稳定基座（见文件头「首帧位移」）：开启后 #viewport 在静止态也是 fixed，
   * 钉在 #stage 的屏幕矩形上；滚动只改 transform，不再出现"基座随文档走一帧"。
   * 工作台开启；单屏调用方/单元测试默认关闭，行为与旧实现逐字一致。
   */
  stableBase = false,
  /**
   * **完全不写容器样式**（UI v3 全屏舞台）。
   *
   * 为什么需要：旧实现的整条过渡靠移动+缩放 #viewport 来表达；
   * 而 v3 要求 canvas 常驻铺满视口（禁止局部画布硬边），缩小的对象改由相机取景承担。
   * 在这种情况下任何一次 `applyFixedBox` / `transform` 写入都会把画布重新缩成矩形
   * （实测滚到底后 canvas={x:147,y:227,w:810,h:506}，边缘直接露出来）。
   *
   * 开启后本模块**只负责进度收敛与气泡淡入淡出**（onProgress 照常每帧回调），
   * 不碰 viewport 的任何 style。首帧出屏问题在 v3 下天然不存在：
   * canvas 是 position:fixed 常驻的，文档滚动永远不会带走它。
   */
  noContainerWrite = false,
}) {
  /** 当前**显示**进度（get progress / onProgress 的口径）。 */
  let current = 0;
  /** 最新目标：schedule() 只写它，rAF 循环每帧读取。 */
  let target = 0;
  /** 收敛锚：target 最后一次变化时的显示值与时刻（见文件头「收敛曲线」）。 */
  let anchorValue = 0;
  let anchorAt = 0;

  let active = false;
  let rafPending = false;
  let rafId = 0;
  /** 上一帧写过的 transform 字符串；相同就不写，避免无意义样式失效。 */
  let lastTransform = null;
  /** 冻结的起点矩形（文档坐标；固定定位时直接当作 fixed 的 left/top 使用）。 */
  let frozenFrom = null;
  /** 预计算的 {from,to,maxScroll}；只在进入过渡 / refreshFrom 时重算。 */
  let geom = null;
  /** 已经钉在 #viewport 上的 fixed 基座矩形；与 geom.from 不一致时必须重写一次。 */
  let fixedFrom = null;
  /** 工具/控制栏上一次写过的样式，避免逐帧重复赋值（release 时整体换新）。 */
  let overlayCache = new Map();
  /**
   * release() 被请求过、但当时页面还滚在下面，样式清空推迟到回顶。
   * 期间 #viewport 继续 fixed 在起点矩形、进度钉 0（见 release 注释）。
   */
  let pendingRelease = false;
  /** 稳定基座是否已钉上（stableBase 模式下的静止态标记）。 */
  let pinned = false;

  function viewportMetrics() {
    const win = viewport.ownerDocument?.defaultView || globalThis;
    const doc = viewport.ownerDocument?.documentElement;
    const vh = win.innerHeight || 1;
    const maxScroll = Math.max(1, (doc ? doc.scrollHeight : vh) - vh);
    return { vh, vw: win.innerWidth || 1, maxScroll };
  }

  /** 当前页面是否还滚在顶部之外（决定 release 能不能立刻交还文档流）。 */
  function scrollAwayFromTop() {
    const win = viewport.ownerDocument?.defaultView || globalThis;
    const y = Number(win.scrollY);
    return Number.isFinite(y) && y > RELEASE_SCROLL_EPS;
  }

  function measure() {
    const { maxScroll, vh, vw } = viewportMetrics();
    const s = docRectOf(stageEl);
    /**
     * 起点冻结：**必须换算成「页面滚到 0 时的位置」**，而不是「此刻的文档坐标」。
     *
     * 语义上两者相同（文档坐标本来就与滚动无关），前提是 stage 在文档流里的位置不因滚动变化。
     * 但 stage 会因 `body[data-view]` 变化而改变布局高度（展示区显示/隐藏），
     * 于是「滚到 1290 时读到的文档坐标」与「滚到 0 时的文档坐标」并不相等：
     * 实测冻结出 y=-1498 的 fixed 基座，模型整块跑到视口上方。
     *
     * 起点应该在**首次进入过渡**那一刻确定，且此后不再重算（`frozenFrom` 一旦非空就锁住），
     * 此时通常 scrollY=0。若首次进入发生在滚动途中（例如从展示返回、或刷新后恢复滚位），
     * 就用「此刻的视口坐标 + 当前 scrollY」还原成 0 号位置的文档坐标——
     * 这正是 docRectOf 已经做的事（r.top + scrollY）。真正的问题在 applyFixedBox 又减了一次
     * scrollY，等于把 0 号位置当成「当前滚动位置」。两处只应有**一处**做换算。
     */
    /**
     * 起点必须冻结成「页面在 scrollY=0 时的位置」。
     *
     * docRectOf 返回 `r.top + scrollY`（文档坐标，与当前滚动无关）——只要 stage 在文档流
     * 中的位置不随滚动变化，它就等于「scrollY=0 时的视口坐标」。但 stage 会因
     * `body[data-view]` 切换（展示区显示/隐藏）改变文档布局，于是**滚动途中**测到的值
     * 与 0 号位置不一致：实测冻结出 fixed top=-1498px，整块模型跑到视口上方。
     *
     * 做法：冻结时记下当前 scrollY（`frozenAtScroll`）。写入 fixed 基座时按
     *   top_viewport = frozen.y - frozenAtScroll
     * 换算——这与 scrollY=0 时冻结的结果完全一致，也不受「冻结时恰好滚在哪里」影响。
     */
    if (!frozenFrom) frozenFrom = { x: s.x, y: s.y, w: s.w, h: s.h };

    const d = docRectOf(displayStageEl);
    const avail = Math.min(d.w || frozenFrom.w, vw);
    // 安全区：顶栏以下、视口底部以上，各留 8px。容器必须整体落在里面，
    // 否则模型（占容器约 84%）会从顶部溢出——390×844 实测过：进度 0.95 时模型顶到 y=18，
    // 已经钻到 48px 高的顶栏底下。
    const safeTop = TOPBAR + 8;
    const safeBottom = vh - 8;
    const maxH = Math.max(120, safeBottom - safeTop);

    let targetW = Math.min(avail, Math.max(320, (avail * SCROLL_STAGES.displayScale) / 0.9));
    // 保持 stage 的宽高比，模型不会被拉变形
    let targetH = targetW * (frozenFrom.h / Math.max(1, frozenFrom.w));
    // 高度超出安全区时按高度反推宽度（窄屏竖屏时目标容器往往比可见高度还高）
    if (targetH > maxH) { targetH = maxH; targetW = Math.min(avail, maxH * (frozenFrom.w / Math.max(1, frozenFrom.h))); }

    const yDoc = d.y + Math.max(0, (d.h - targetH) / 2) - maxScroll;
    const y = Math.min(Math.max(yDoc, safeTop), Math.max(safeTop, safeBottom - targetH));
    return {
      from: { ...frozenFrom },
      to: {
        x: Math.min(Math.max(d.x + (d.w - targetW) / 2, 0), Math.max(0, vw - targetW)),
        // 文档坐标 → 进度 1 时的视口坐标，再夹进安全区
        y,
        w: targetW, h: targetH,
      },
      maxScroll,
      vw, vh,
    };
  }

  /** 只在需要时测量（进入过渡的第一帧 / refreshFrom）。读阶段，必须在任何写之前。 */
  function ensureGeometry() {
    if (!geom) geom = measure();
    return geom;
  }

  /** 起点矩形失效（窗口尺寸变化 / 换模型后重新取景）。 */
  function refreshFrom() {
    frozenFrom = null;
    geom = null;
    lastTransform = null;
    if (!active) {
      // 稳定基座模式下，布局变了（窗口 resize / 视图切换 / 换模型）就要重新量一次；
      // 这不是"逐帧修正"，只在布局事件里发生。尺寸真变了要回调 onResize，
      // 否则 canvas 的像素尺寸会留在旧基座上（画面被拉伸）。
      if (stableBase) pinStage();
      return;
    }
    // 过渡中：立刻以新起点重建 fixed 基座。只有**尺寸**变了才回调（canvas 像素尺寸才需要跟），
    // 仍是一次刷新最多一次回调，绝不逐帧。
    const g = ensureGeometry(); // 先读（measure）再写，避免同一帧内写后读强制重排
    const sizeChanged = applyFixedBox(g.from);
    if (sizeChanged) onResize?.({ entering: true, from: { ...g.from }, reason: 'refresh' });
    writeProgress(current);
  }

  /**
   * 把 #viewport 钉在起点矩形（fixed，布局尺寸 = 起点尺寸）。
   * 这一组样式只在「进入过渡」与 refreshFrom（起点尺寸变化）时写，绝不逐帧写。
   * 基座矩形没变就直接跳过——避免写后立刻读 transform 时的无效样式失效/重排。
   */
  function applyFixedBox(f) {
    // v3 全屏舞台：容器尺寸/位置恒定，一次都不写（见 noContainerWrite 注释）
    if (noContainerWrite) return false;
    /**
     * `f` 是**文档坐标**，而 `position:fixed` 的 left/top 是**视口坐标**。
     *
     * docRectOf 返回 `getBoundingClientRect().top + scrollY`。stage 在文档流中的位置
     * 实测与滚动无关（scrollY=0 与 400 时同为文档 y=152），所以 `f.y` 恰好等于
     * 「scrollY=0 时的视口 y」。fixed 基座要钉在屏幕上，就应该用这个值——
     * **不要再减当前 scrollY**：那会把「0 号位置」误当成「当前滚动位置」，
     * 实测冻结出 top=-1498px，整个模型跑到视口上方 1400px 处。
     *
     * 唯一需要注意的是 stage 的文档位置会因 `body[data-view]` 切布局而变；
     * 这由 `refreshFrom()` 在视图切换时清掉冻结值来处理（见该函数）。
     */
    const box = { x: f.x, y: f.y, w: f.w, h: f.h };
    if (fixedFrom && Math.abs(fixedFrom.x - box.x) < 0.01 && Math.abs(fixedFrom.y - box.y) < 0.01
      && Math.abs(fixedFrom.w - box.w) < 0.01 && Math.abs(fixedFrom.h - box.h) < 0.01) return false;
    fixedFrom = { ...box };
    viewport.style.position = 'fixed';
    viewport.style.left = `${box.x}px`;
    viewport.style.top = `${box.y}px`;
    viewport.style.width = `${box.w}px`;
    viewport.style.height = `${box.h}px`;
    viewport.style.right = 'auto';
    viewport.style.bottom = 'auto';
    viewport.style.transformOrigin = '0 0';
    viewport.style.willChange = 'transform';
    return true;
  }

  /**
   * 钉上/刷新**静止基座**（stableBase）。
   *
   * 只在"布局可能变了"的时机调用（创建、resize、视图切换、换模型、release），
   * 绝不逐帧、也不在滚动回调里调用——这正是旧实现"下一帧才修正"的根因所在。
   * 量不到有效尺寸（stage 还没排版 / 被隐藏）时返回 false，交给 ResizeObserver 重试。
   */
  function pinRestingBase() {
    if (!stableBase) return false;
    if (active) return false;              // 过渡中：基座由 applyFixedBox 冻结，不许重算
    const s = docRectOf(stageEl);
    if (!(s.w > 0 && s.h > 0)) return false;
    frozenFrom = { x: s.x, y: s.y, w: s.w, h: s.h };
    geom = null;
    fixedFrom = null;
    const changed = applyFixedBox(frozenFrom);
    if (!pinned) { pinned = true; viewport.classList.add('is-pinned'); }
    // 静止态不应该留着过渡的 transform（否则会被带进下一次进入过渡的起点）
    if (viewport.style.transform) { viewport.style.transform = ''; lastTransform = null; }
    return changed;
  }

  /**
   * 对外入口：布局变化后重钉静止基座（main.js 的 ResizeObserver / 换模型后用）。
   * 非 stableBase 模式是空操作，旧调用方不受影响。
   */
  function pinStage() {
    if (!stableBase) return false;
    const changed = pinRestingBase();
    if (changed) onResize?.(null);   // 基座尺寸变了 → 让调用方把 canvas 像素尺寸跟上
    return changed;
  }

  /**
   * 滚动回调里的**同步**钉扎（只对非稳定基座的老路径有意义）。
   *
   * 老路径下 #viewport 平时在文档流里，滚动发生后浏览器会先按新 scrollY 平移文档，
   * 而把容器钉成 fixed 的动作原本排在 rAF 里 —— 中间必然露出一帧"基座还在文档流"的
   * 画面（审计复现：canvas top 152→-276、模型 minY=-94.7px）。
   * 这里在**滚动事件当场**量一次并钉住，把那一帧消掉；stableBase 模式不需要它。
   */
  function pinForScroll() {
    if (active) return false;
    if (stableBase) return false;          // 基座常驻，没有"漏一帧"的窗口
    const here = fromScroll(Number((viewport.ownerDocument?.defaultView || globalThis).scrollY) || 0);
    if (here <= ZERO_EPS) return false;
    geom = null;
    const g = ensureGeometry();
    enter(g.from);
    current = here; target = here; anchorValue = here; anchorAt = now();
    writeProgress(here);
    onProgress?.(here);
    return true;
  }

  function enter(f) {
    active = true;
    applyFixedBox(f);
    viewport.classList.add('is-fixed');
    lastTransform = null;
    // 容器尺寸刚刚变过（从 absolute inset:0 变成 fixed 起点尺寸）：让 canvas 对齐一次。
    onResize?.({ entering: true, from: { ...f }, reason: 'enter' });
  }

  function styleCell(el, opacity, pointerEvents) {
    if (!el) return;
    const key = `${opacity}|${pointerEvents === undefined ? '~' : pointerEvents}`;
    if (overlayCache.get(el) === key) return;
    el.style.opacity = opacity;
    if (pointerEvents !== undefined) el.style.pointerEvents = pointerEvents;
    overlayCache.set(el, key);
  }

  /** 工具/待选条淡出（0～0.25）、展示控制栏淡入（0.6～1）。纯 opacity/pointer-events，不涉及布局。 */
  function writeOverlays(t) {
    const rm = reduceMotion();
    const toolT = clamp01(t / SCROLL_STAGES.toolsFadeOut[1]);
    for (const el of toolbarEls() || []) {
      if (!el) continue;
      styleCell(el, String(rm ? (toolT > 0.5 ? 0 : 1) : 1 - toolT), toolT >= 1 ? 'none' : '');
    }
    const ctrlT = clamp01((t - SCROLL_STAGES.controlsFadeIn[0]) / (SCROLL_STAGES.controlsFadeIn[1] - SCROLL_STAGES.controlsFadeIn[0]));
    const ctrlOpacity = String(rm ? (ctrlT > 0.5 ? 1 : 0) : ctrlT);
    const ctrlPE = ctrlT < 0.5 ? 'none' : '';
    for (const el of controlsEls() || []) { if (el) styleCell(el, ctrlOpacity, ctrlPE); }
    if (displayBarEl) styleCell(displayBarEl, ctrlOpacity);
  }

  /**
   * 写阶段：把显示进度 t 映射成「起点的 fixed 基座 + transform」。
   * 几何插值只在 from/to 之间做 lerp，不需要任何布局读取。
   *
   * 唯一的例外是**视口尺寸变化的自愈**：`refreshFrom()` 由 window resize 事件驱动，
   * 但事件到达与 rAF 帧之间没有顺序保证——实测 resize 后有一帧仍按旧基座（960×708）
   * 绘制，而视口已经变成 1280×720，模型底边落到 818px、超出视口 98px。
   * 每帧比较两个整数（vw/vh）成本可忽略，尺寸一变就在写之前重测一次，
   * 保证任何进入绘制的帧用的都是当前视口的几何。
   */
  function writeProgress(t) {
    const m = viewportMetrics();
    if (!geom || m.vw !== geom.vw || m.vh !== geom.vh) {
      const sizeChangedBefore = Boolean(geom) || active;
      geom = null;
      lastTransform = null;
      const g = ensureGeometry();
      if (active) {
        const boxChanged = applyFixedBox(g.from);
        if (boxChanged && sizeChangedBefore) onResize?.({ entering: true, from: { ...g.from }, reason: 'refresh' });
      }
    }
    const g = ensureGeometry(); // 读（只在缓存失效时）
    const f = g.from;           // 文档坐标
    if (!active) enter(f);
    const mt = clamp01((t - SCROLL_STAGES.modelMove[0]) / (SCROLL_STAGES.modelMove[1] - SCROLL_STAGES.modelMove[0]));
    const e = reduceMotion() ? mt : smooth(mt);
    const x = lerp(f.x, g.to.x, e);
    const y = lerp(f.y, g.to.y, e);
    const w = lerp(f.w, g.to.w, e);
    const h = lerp(f.h, g.to.h, e);
    /**
     * transform-origin:0 0 时 scale 以基座左上角为原点，视觉矩形 = 基座 + translate + scale。
     *
     * 基座（#viewport 的 fixed left/top）是**视口坐标** = `f - scrollY`（见 applyFixedBox），
     * 而目标 (x, y) 是**文档坐标**。因此位移量必须是
     *     (x_doc - f_doc) + (scrollY - scrollY_atFreeze)
     * 在冻结瞬间 scrollY 就是进入过渡时的值，差值第一项已含「从起点走到目标」的视觉位移；
     * 冻结之后页面继续滚动时，fixed 基座不会跟着动，所以**不需要**再补 scrollY 变化——
     * 这正是「固定舞台」的定义。
     *
     * 关键：位移用「相对起点」的差，不能把绝对坐标写进 translate，
     * 否则从滚动途中开始过渡时会整体偏移一个 scrollY（实测反向滚动时模型跳 849px）。
     */
    const tf = `translate(${px(x - f.x)}, ${px(y - f.y)}) scale(${fixed5(w / Math.max(1e-6, f.w))}, ${fixed5(h / Math.max(1e-6, f.h))})`;
    // v3：容器几何恒定，transform 一律不写（缩小由相机承担）。
    if (!noContainerWrite && tf !== lastTransform) {
      viewport.style.transform = tf;
      lastTransform = tf;
    }
    writeOverlays(t);
  }

  function ensureLoop() {
    if (rafPending) return;
    rafPending = true;
    rafId = raf(tick);
  }

  function stopLoop() {
    if (rafPending && rafId) cancelRaf(rafId);
    rafPending = false;
    rafId = 0;
  }

  /** 一帧：先算显示值（纯数学），必要时再读几何，最后统一写。 */
  function tick() {
    rafPending = false;
    rafId = 0;
    const ts = now();
    const tgt = target;
    if (reduceMotion()) {
      current = tgt;
    } else if (current !== tgt) {
      const d = decayAt(Math.max(0, ts - anchorAt));
      current = tgt - (tgt - anchorValue) * d;
      if (d === 0 || Math.abs(tgt - current) <= SNAP) current = tgt;
    }

    // 目标归零：等收敛到 0 后彻底释放（set(0) 才是瞬时释放）。
    if (tgt === 0 && current === 0) {
      if (active) {
        if (!canReleaseNow()) { deferRelease(); return; }
        release();
        onProgress?.(0);
      } else {
        stopLoop();
      }
      return;
    }

    writeProgress(current);
    onProgress?.(current);
    if (current !== target) ensureLoop();
  }

  /** 更新目标：重新锚定收敛曲线，但绝不捕获/回放旧进度。 */
  function moveTarget(t) {
    if (t === target) return;
    anchorValue = current;
    anchorAt = now();
    target = t;
  }

  /**
   * 滚动入口：只更新「最新目标」，合并到下一帧消费。
   * 一帧内多次调用只有最后一次生效——回调读的是 target，不是闭包里的 p。
   * 目标回到 0 时**不瞬时释放**：先让 current 收敛到 0（反向也要平滑），
   * 收敛到 0 的那一帧由 tick() 调 release() 彻底恢复常规布局（不会残留固定矩形）。
   */
  function schedule(p) {
    const t = clamp01(p);
    moveTarget(t <= ZERO_EPS ? 0 : t);
    if (current === target) {
      // 已经落点：不该再排帧。已进入且目标为 0 时立刻释放（不留固定矩形）。
      if (active && target === 0) { release(); onProgress?.(0); }
      else if (!active) stopLoop();
      return;
    }
    ensureLoop();
  }

  function set(p) {
    const t = clamp01(p);
    stopLoop();
    // 进度贴到 0 就彻底释放（不回写像素），否则会残留一个几像素的 fixed 矩形，
    // 表现为「滚回顶部后模型比原来小一点」。抖动容忍用 0.002 而不是 0。
    if (t <= ZERO_EPS) {
      const had = active || current !== 0 || target !== 0;
      current = 0;
      target = 0;
      anchorValue = 0;
      anchorAt = now();
      if (had) { release(); onProgress?.(0); }
      return;
    }
    // 立即应用：不经过收敛曲线（resize 重放 / 「返回搭建」瞬时归零）。
    current = t;
    target = t;
    anchorValue = t;
    anchorAt = now();
    writeProgress(t);
    onProgress?.(t);
  }

  /** 回到搭建构图：恢复 canvas 在 stage 内的常规布局。 */
  function release() {
    stopLoop();
    /**
     * 页面还滚在下面时**不能**把 #viewport 交还文档流。
     *
     * 调用方可能是「返回搭建」按钮（它先 release、再平滑滚回顶部）、resize 后的归零、
     * 或滚动观测器的顶部兜底。只要此刻 scrollY 还大，撤掉 fixed 基座就等于把模型按
     * `stageDocY − scrollY` 丢到视口上方：审计构建上实测 scrollY=1650 → viewport.top=-1498、
     * 模型投影 y=-1388.7..-846.6（整块脱屏）；scrollY=1052 → top=-900、y=-790.7..-248.6。
     * 两帧的调用栈都是「返回搭建」按钮 → release()。
     *
     * 修法：把 fixed 基座**留到回到顶部**。这里只停循环、登记 pendingRelease，画面与进度
     * 一律不动——model 仍钉在安全区、仍是当前构图的姿态；随后「返回搭建」的平滑滚动
     * 会通过 set(fromScroll(...)) 把进度一路带回 0，到顶那一帧再清样式。那时 fixed 起点
     * 矩形与 stage 的文档矩形重合，交接无可见位移。
     *
     * 若这里顺手把进度钉 0，就会从展示构图（scale 0.68 / 右栏位置）瞬间跳回起点构图，
     * 用户看到的是「模型突然放大并甩回原位」——比保留姿态更糟。
     *
     * scrollY≈0（常态释放）时行为与旧实现逐字一致。
     */
    if (scrollAwayFromTop()) {
      pendingRelease = true;
      return;
    }
    pendingRelease = false;
    active = false;
    lastTransform = null;
    geom = null;
    frozenFrom = null;
    fixedFrom = null;
    current = 0;
    target = 0;
    anchorValue = 0;
    for (const el of toolbarEls() || []) { if (el) { el.style.opacity = ''; el.style.pointerEvents = ''; } }
    for (const el of controlsEls() || []) { if (el) { el.style.opacity = ''; el.style.pointerEvents = ''; } }
    if (displayBarEl) displayBarEl.style.opacity = '';
    overlayCache.clear();
    viewport.classList.remove('is-fixed');
    if (stableBase) {
      /**
       * 稳定基座：**不清样式**，而是回到"静止基座"（仍然 fixed 在 #stage 的屏幕矩形上）。
       * 视觉上与 `absolute; inset:0` 完全一致（scrollY=0 时两者重合），
       * 但文档再滚动也不会把这个元素带走——这正是本轮要消除的那一帧位移。
       * 只清 transform，否则下一次进入过渡会从上一轮的位置起算。
       */
      viewport.style.transform = '';
      viewport.style.transformOrigin = '0 0';
      viewport.style.willChange = '';
      pinRestingBase();
    } else {
      // 必须逐个清空：过渡期间写过 right/bottom/transform 等，只清 left/top/width/height 会残留
      // `right:auto;bottom:auto;transform:…`，使 #viewport 的 inset:0 失效、尺寸/位置停在过渡中的状态。
      for (const prop of FIXED_PROPS) viewport.style[prop] = '';
      viewport.removeAttribute('style');
    }
    onResize?.(null);
  }

  /**
   * 由滚动位置换算过渡进度：**从第一个像素就开始**，页面到底即 1。
   *
   * 旧口径是「轨道顶越过视口才开始」（-track.top / track.height）。可轨道上方还有一整屏
   * 首屏：从 scrollY=0 到首屏滚完这段里进度恒为 0，模型跟着文档流一起滚出屏幕。
   * 现在直接用整页可滚距离归一。
   */
  function fromScroll(scrollY) {
    const { maxScroll } = viewportMetrics();
    const y = Number.isFinite(scrollY) ? scrollY : 0;
    return clamp01(Math.max(0, y) / maxScroll);
  }

  /** 现在能不能安全地把 #viewport 交还文档流（只有回到顶部才安全，见 release 注释）。 */
  function canReleaseNow() {
    return !scrollAwayFromTop();
  }

  /**
   * 把释放推迟到回顶：保持 fixed 基座与当前 transform/进度都不动。
   *
   * 调用方（返回搭建 / 顶部兜底）随后的滚动会自己把进度带下来；这里唯一要做的是
   * **不再释放**。画面停在当前构图，等真正回顶那一帧由 set(0)/tick 走正常释放路径。
   * 顺手把进度钉 0 会从展示构图瞬间跳回起点构图（模型突然放大并甩回原位），因此不做。
   */
  function deferRelease() {
    pendingRelease = true;
    stopLoop();
  }

  /**
   * 滚动开始前的守卫：正在放置预览时必须先取消（PRD §3.4）。
   * 返回 true 表示已取消，调用方应显示「已取消临时放置」。
   */
  function guardBeforeTransition(isPlacing, cancelPlacement) {
    if (!isPlacing) return false;
    cancelPlacement?.();
    onBeforeCommit?.();
    return true;
  }

  function dispose() {
    stopLoop();
    release();
  }

  return {
    set, schedule, release, fromScroll, measure, refreshFrom, guardBeforeTransition, dispose,
    /** 布局变化后重钉静止基座（stableBase；非该模式是空操作）。 */
    pinStage,
    /** 滚动当场同步钉扎（只对非 stableBase 的老路径生效）。 */
    pinForScroll,
    /** 当前**显示**进度（不是最新目标）。 */
    get progress() { return current; },
    get active() { return active; },
    /** 稳定基座是否已钉上（测试与诊断用）。 */
    get pinned() { return pinned; },
  };
}
