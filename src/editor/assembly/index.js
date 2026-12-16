// 装配 UI 的统一入口：createAssemblyUI({ mounts, events, engine, document, placement, scene, catalogIndex, canUndo, canRedo })
//
// 职责边界（PRD §3.3 / §5 / §6 / §7）：
//   · 只持有**界面状态**（当前工具、模式、选择集、涂色悬停）与各子面板；
//   · 位姿/候选/碰撞/连通性全部走 engine.*，放置流转全部走 placement.*，写入全部走 document.*；
//   · 3D 场景只通过注入的 scene 适配器调用，不创建任何 THREE 对象；
//   · 本模块不注册全局路由、不写 template.html / main.js / build.mjs。
//
// 返回对象除约定方法外，额外提供主会话可选的注入点（见文件末尾注释与交付报告）。

import {
  WORKBENCH_EVENTS, TOOLS, MODES, PLACEMENT_STATES, TOOL_BY_KEY, ERROR_CODES, messageOf,
} from '../contracts.js';
import { createToolbar } from './toolbar.js';
import { createPlacementHud, candidateValidityOf } from './placement-hud.js';
import { createInspector, computeDetachedByRemoval, createMoveChoicePopup, resolveMoveChoice } from './inspector.js';
import { createPaintPanel } from './paint-panel.js';
import { createJointPanel } from './joint-panel.js';
import {
  resolveClick, resolveDragStart, resolveDragEnd, resolveMarqueeSelection,
  DRAG_KINDS, uniqueIds, pruneSelection, MARQUEE_THRESHOLD_PX,
} from './selection.js';
import { el, isEditableTarget } from './dom.js';

const TOOL_IDS = new Set(TOOLS.map((t) => t.id));

/** 启动分点打点（由 main.js 在 ?perf=1 时注入；正常使用是空操作）。 */
const pm = (name) => { try { globalThis.__bkMark?.(name); } catch { /* 打点失败不影响功能 */ } };

/**
 * @param {object} arg
 * @param {{toolbar:Element, hud:Element, inspector:Element, paint:Element, jointPanel:Element}} arg.mounts
 * @param {object} arg.events
 * @param {object} arg.engine
 * @param {object} arg.document
 * @param {object} arg.placement
 * @param {object} arg.scene
 * @param {object} arg.catalogIndex
 * @param {() => boolean} arg.canUndo
 * @param {() => boolean} arg.canRedo
 *
 * 可选注入（缺省即降级，且都在报告里登记）：
 *   colors, checks, onOpenChecks, onRequestReplace, onCopyPart, onRequestPaint,
 *   view: { zoomIn, zoomOut, fitModel, resetView },
 *   getJointState, setJointState, thumbnails, bindKeyboard = true,
 *   geometryStatus: (partId) => ({simplified, degraded})  —— 渲染层实际外形状态（来自 viewer/geom.js）。
 *     属性栏用它显示「简化外形」标牌，判据与零件库/详情/BOM 同一份（identity.shapeStatus）；
 *     不注入就显示「几何状态尚未核实」，绝不用「目录里有 LDraw 数据」冒充真实网格。
 */
export function createAssemblyUI({
  mounts, events, engine, document: doc, placement, scene, catalogIndex,
  canUndo, canRedo,
  colors = null,
  geometryStatus = null,
  checks = { errors: 0, warnings: 0 },
  onOpenChecks = null,
  onRequestReplace = null,
  onCopyPart = null,
  onRequestPaint = null,
  tray = null,
  onReturnToTray = null,
  onDisconnectMove = null,
  view = {},
  getJointState = null,
  setJointState = null,
  thumbnails = null,
  bindKeyboard = true,
  onMovePreview = null,
  onMoveCommit = null,
} = {}) {
  if (!mounts || !mounts.toolbar || !mounts.hud || !mounts.inspector || !mounts.paint || !mounts.jointPanel) {
    throw new Error('createAssemblyUI 需要 mounts.{toolbar,hud,inspector,paint,jointPanel} 五个已存在的容器');
  }
  if (!events || !engine || !doc || !placement) {
    throw new Error('createAssemblyUI 需要 events / engine / document / placement');
  }

  const docOf = mounts.toolbar.ownerDocument;
  // 五个挂载点当作 stage 上的覆盖层：inset 0 + pointer-events:none，子控件各自恢复命中。
  // 主会话只需把容器放进 stage（stage 需是定位上下文），不需要额外排版。
  for (const m of Object.values(mounts)) {
    if (m && m.classList) m.classList.add('wb-asm-mount');
  }
  const state = {
    tool: 'select',
    mode: MODES.build,
    selection: [],
    marqueeBoxes: [],
    drag: null,
    checks: { errors: 0, warnings: 0, ...(checks || {}) },
    jointState: {},
    loosePreview: null,
    movePreview: null,
  };

  // ─────────────────────────────── 本地短提示（toast 无监听者时兜底）
  const flashEl = el(docOf, 'div', { class: 'wb-asm-flash', role: 'status', 'aria-live': 'polite', hidden: true });
  mounts.toolbar.append(flashEl);
  let flashTimer = null;
  function flashMessage(text, bad = false) {
    if (!text) return;
    const hasToaster = typeof events.listeners === 'function' && events.listeners(WORKBENCH_EVENTS.toast) > 0;
    events.emit(WORKBENCH_EVENTS.toast, { message: text, bad: Boolean(bad) });
    if (hasToaster) return;
    flashEl.textContent = text;
    flashEl.className = `wb-asm-flash${bad ? ' is-bad' : ''}`;
    flashEl.hidden = false;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flashEl.hidden = true; }, 2200);
  }

  // ─────────────────────────────── 选择集
  function setSelection(ids, { silent = false } = {}) {
    const next = uniqueIds(ids);
    const same = next.length === state.selection.length && next.every((id, i) => id === state.selection[i]);
    state.selection = next;
    if (!silent) {
      events.emit(WORKBENCH_EVENTS.selectionChanged, { ids: next });
    }
    scene?.setSelectionVisual?.(next, { jointEdges: jointEdgesFor(next) });
    return next;
  }
  function getSelection() { return [...state.selection]; }

  /** 与选择相关的关节边（只读 model.mechanisms，不推导连接）。 */
  function jointEdgesFor(ids) {
    if (!ids.length) return [];
    const model = modelOf();
    const set = new Set(ids);
    return (model?.mechanisms || [])
      .filter((m) => (m.parts || []).some((id) => set.has(id)))
      .map((m) => ({ jointId: m.id, partIds: [...(m.parts || [])], type: m.type, axis: m.axis || null }));
  }

  function modelOf() {
    return doc.modelSnapshot ? doc.modelSnapshot() : (doc.model || { parts: [] });
  }

  // ─────────────────────────────── 子面板
  // 视角按钮：优先用主会话注入的回调；「适合模型」可以退到 scene.focusOn(全部零件)，
  // 其余没有等效 scene 命令，就明确提示缺口，不假装已经缩放。
  const viewRef = { ...(view || {}) };
  const viewBridge = {
    zoomIn: () => (viewRef.zoomIn ? viewRef.zoomIn() : flashMessage('缩放需要主会话注入 view.zoomIn（scene 适配器暂无相机命令）', true)),
    zoomOut: () => (viewRef.zoomOut ? viewRef.zoomOut() : flashMessage('缩放需要主会话注入 view.zoomOut（scene 适配器暂无相机命令）', true)),
    fitModel: () => {
      if (viewRef.fitModel) return viewRef.fitModel();
      const ids = (modelOf().parts || []).map((p) => p.id);
      if (ids.length && scene?.focusOn) { scene.focusOn(ids); return; }
      flashMessage('适合模型需要主会话注入 view.fitModel', true);
    },
    resetView: () => (viewRef.resetView ? viewRef.resetView() : flashMessage('重置视角需要主会话注入 view.resetView', true)),
  };

  pm('asm:start');
  const toolbar = createToolbar({
    mounts: { toolbar: mounts.toolbar, hud: mounts.hud },
    events, view: viewBridge,
    getTool: () => state.tool,
    setTool: (id) => setTool(id),
    canUndo, canRedo,
    onUndo: () => undo(),
    onRedo: () => redo(),
    onOpenChecks: () => openChecks(),
    checks: state.checks,
  });

  pm('asm:toolbar');
  const hud = createPlacementHud({
    mount: mounts.hud, events, placement, catalogIndex,
    getLooseAt: () => (state.loosePreview ? state.loosePreview[0] : null),
  });
  // HUD 出现时把底部历史条/视角条上移（样式在 assembly.css 的 .wb-asm-hud-host.is-open 里）
  mounts.hud.classList.add('wb-asm-hud-host');
  mounts.toolbar.classList.add('wb-asm-toolbar-host');
  const syncHudHost = (snap) => {
    const open = (snap?.state || placement.snapshot?.().state) === PLACEMENT_STATES.placingPreview;
    mounts.hud.classList.toggle('is-open', open);
    mounts.toolbar.classList.toggle('is-open', open);
  };
  syncHudHost(placement.snapshot?.());

  pm('asm:hud');
  const paint = createPaintPanel({
    mount: mounts.paint, events, scene, document: doc, colors: colors || {},
    getSelection, setSelection, flash: (t, b) => flashMessage(t, b),
    onExit: () => { if (state.mode === MODES.build) setTool('select'); },
  });

  pm('asm:paint');
  const inspector = createInspector({
    mount: mounts.inspector, events, engine, document: doc, scene,
    catalogIndex, colors: colors || {}, getSelection, setSelection, thumbnails,
    geometryStatus,
    onRequestReplace: (ids) => {
      if (onRequestReplace) onRequestReplace(ids);
      else flashMessage('更换零件需要零件库（待主会话接入）', true);
    },
    onRequestPaint: () => {
      if (onRequestPaint) onRequestPaint();
      else setTool('paint');
    },
    onCopyPart: (part) => {
      if (onCopyPart) return Boolean(onCopyPart(part));
      flashMessage('复制需要放置状态机提供「同款再放一件」入口（待主会话接入）', true);
      return false;
    },
    tray,
    onReturnToTray,
    onDisconnectMove,
    flash: (t, b) => flashMessage(t, b),
  });

  pm('asm:inspector');
  const jointPanel = createJointPanel({
    mount: mounts.jointPanel, events, engine, document: doc, scene,
    // 主会话若提供了 getJointState（草稿里的关节姿态），就以它为准；否则用本模块的本地姿态
    getJointState: () => (getJointState ? (getJointState() || {}) : state.jointState),
    setJointState: (id, value, { commit } = {}) => applyJointState(id, value, commit),
    flash: (t, b) => flashMessage(t, b),
  });

  const moveChoice = createMoveChoicePopup({ mount: mounts.hud, flash: (t, b) => flashMessage(t, b) });
  moveChoice.setHandler((kind) => {
    const part = selectedPart();
    if (!part) return;
    if (kind === 'cancel') return;
    if (kind === 'component') {
      const res = resolveMoveChoice({ engine, model: modelOf(), id: part.id });
      if (res.kind === 'blocked') { flashMessage(res.reason, true); return; }
      beginMovePreview(res.ids);
    } else if (kind === 'break') {
      beginMovePreview([part.id], { breakConnections: true });
    }
  });

  // ─────────────────────────────── 关节状态
  // 关节姿态的判定与落地**只有一条路径**：主会话注入的 setJointState
  // （= main.js requestJointValue：先算后显示/提交，命中碰撞就停在上一个允许姿态）。
  // 面板与工具栏都不在本地夹值、不直接驱动几何，避免「预览一套、提交另一套」。
  // joint:changed 仅作为**通知**事件（缓存失效等副作用），不再重复触发运动检查。
  function applyJointState(id, value, commit) {
    if (id === null) {
      if (commit) setJointState?.(null, null, { commit: true });
      return { ok: true };
    }
    const motion = safeJointMotion(id);
    if (motion && motion.supported === false) {
      flashMessage(motion.reason || messageOf(ERROR_CODES.lockedConstraint), true);
      return { ok: false, reason: 'unsupported' };
    }
    let res = { ok: true };
    if (setJointState) {
      res = setJointState(id, value, { commit: Boolean(commit) }) || { ok: true };
      // 被拒绝时不更新本地状态，保持与运行时显示一致
      if (res.ok === false) return res;
    }
    state.jointState = { ...state.jointState, [id]: value };
    events.emit(WORKBENCH_EVENTS.jointChanged, { jointId: id, value, commit: Boolean(commit), joints: { ...state.jointState }, source: 'ui', noticeOnly: true });
    return res;
  }
  function safeJointMotion(id) {
    try { return engine.getJointMotion ? engine.getJointMotion(id, modelOf()) : null; } catch { return null; }
  }

  // ─────────────────────────────── 工具与模式
  function getTool() { return state.tool; }
  function setTool(id, opts = {}) {
    if (!TOOL_IDS.has(id)) return { ok: false, reason: 'unknown-tool' };
    if (state.mode === MODES.play && id !== 'select') {
      flashMessage('试玩模式只保留选择与相机，涂色/移动/旋转已隐藏', true);
      return { ok: false, reason: 'mode-locked' };
    }
    const prev = state.tool;
    state.tool = id;
    scene?.setToolHighlight?.(id);
    if (id === 'paint') paint.show(opts); else paint.hide();
    /**
     * 面板打开标记交给宿主做布局（`body.paint-open`）。
     *
     * 为什么由这里写、而不是在主会话里监听 toolChanged 再写：浮层的显隐由**这个模块**
     * 决定，宿主再猜一次就会出现「面板关了但标记还在」。CSS 据此在窄屏收起导航提示
     * （调色面板整行铺开时没有多余空间，再挤只会两败俱伤）。
     */
    try {
      const d = mounts.toolbar?.ownerDocument;
      if (d && d.body) d.body.classList.toggle('paint-open', id === 'paint');
    } catch { /* 桩环境无 body */ }
    toolbar.render();
    events.emit(WORKBENCH_EVENTS.toolChanged, { tool: id, previous: prev, mode: state.mode });
    return { ok: true, tool: id };
  }
  function getMode() { return state.mode; }
  function setMode(next) {
    const mode = next === MODES.play ? MODES.play : MODES.build;
    if (mode === state.mode) return { ok: true, mode };
    state.mode = mode;
    if (mode === MODES.play) {
      paint.hide();
      try {
        const d = mounts.toolbar?.ownerDocument;
        if (d && d.body) d.body.classList.remove('paint-open');
      } catch { /* 桩环境无 body */ }
      if (state.tool !== 'select') { state.tool = 'select'; scene?.setToolHighlight?.('select'); }
      inspector.setSuspended(true);
      jointPanel.show();
      toolbar.render();
    } else {
      inspector.setSuspended(false);
      jointPanel.hide();
      toolbar.render();
    }
    events.emit(WORKBENCH_EVENTS.modeChanged, { mode });
    return { ok: true, mode };
  }

  // ─────────────────────────────── 历史
  function undo() {
    const res = doc.undo?.();
    if (!res || res.ok === false) flashMessage(res?.reason || '没有可撤销的操作', false);
    toolbar.render();
    inspector.render();
    jointPanel.render();
    return res;
  }
  function redo() {
    const res = doc.redo?.();
    if (!res || res.ok === false) flashMessage(res?.reason || '没有可重做的操作', false);
    toolbar.render();
    inspector.render();
    jointPanel.render();
    return res;
  }

  // ─────────────────────────────── 检查
  function setChecks(next) {
    state.checks = { errors: 0, warnings: 0, ...(next || {}) };
    toolbar.setChecks(state.checks);
    events.emit(WORKBENCH_EVENTS.checkChanged, { ...state.checks });
  }
  function openChecks() {
    events.emit(WORKBENCH_EVENTS.checkChanged, { ...state.checks, open: true });
    if (typeof onOpenChecks === 'function') {
      onOpenChecks();
      return;
    }
    const { errors, warnings } = state.checks;
    flashMessage(errors || warnings
      ? `检查：${errors} 个错误，${warnings} 个警告（详见数据与校验）`
      : '检查：没有发现错误或警告', Boolean(errors));
  }

  // ─────────────────────────────── 预览同步
  function syncPlacementPreview(snap) {
    if (!snap) return;
    if (snap.state !== PLACEMENT_STATES.placingPreview) {
      scene?.clearPlacementPreview?.();
      return;
    }
    const cands = snap.candidates || [];
    if (!cands.length) {
      scene?.clearPlacementPreview?.();
      return;
    }
    const vm = candidateValidityOf(snap);
    scene?.setPlacementPreview?.(cands, snap.activeIndex ?? 0, vm);
    if (state.loosePreview) scene?.setLoosePreview?.(...state.loosePreview);
  }

  const offs = [
    events.on(WORKBENCH_EVENTS.placementChanged, (snap) => {
      syncHudHost(snap);
      syncPlacementPreview(snap);
    }),
    events.on(WORKBENCH_EVENTS.documentChanged, () => {
      // 零件被删/撤销后，把选择集里已消失的 id 剔掉
      const alive = (modelOf().parts || []).map((p) => p.id);
      const next = pruneSelection(state.selection, alive);
      if (next.length !== state.selection.length) setSelection(next);
      toolbar.render();
    }),
    events.on(WORKBENCH_EVENTS.historyChanged, () => toolbar.render()),
    events.on(WORKBENCH_EVENTS.selectionChanged, (p) => {
      // 外部（主会话 / 场景）同步来的选择：保持内部一致，但不回声
      const ids = uniqueIds(p?.ids || []);
      if (ids.join('|') !== state.selection.join('|')) setSelection(ids, { silent: true });
      if (state.tool === 'paint') paint.render();
    }),
  ];

  // ─────────────────────────────── 指针意图（主会话把射线命中传进来）
  /**
   * 左键/点按。返回决定，已应用的副作用会同时发生。
   * @param {object} arg { hitId, shiftKey }
   */
  function handleClick({ hitId = null, shiftKey = false } = {}) {
    // 放置中：点击模型 = 确认放置（PRD §5.2）；点空白不提交
    if (placement.snapshot?.().state === PLACEMENT_STATES.placingPreview) {
      if (hitId) return { placement: placement.commit() };
      return { placement: null };
    }
    if (state.tool === 'paint') {
      const res = paint.clickPart(hitId);
      return { paint: res, ids: getSelection(), action: 'paint' };
    }
    const res = resolveClick({ hitId, shiftKey, current: state.selection });
    setSelection(res.ids);
    return { ids: res.ids, action: res.action };
  }

  /** 按下指针时的意图；不改变选择（点选在抬起后由 handleClick 决定）。 */
  function handleDragStart({ hitId = null, shiftKey = false, spaceKey = false, button = 0, pointerCount = 1, position = null } = {}) {
    const res = resolveDragStart({
      hitId, shiftKey, spaceKey, button, pointerCount, selected: state.selection,
    });
    state.drag = { kind: res.kind, hitId, start: position, shiftKey };
    if (res.kind === DRAG_KINDS.moveSelection && state.mode === MODES.build) {
      const model = modelOf();
      const part = (model.parts || []).find((p) => p.id === res.id);
      const placing = placement?.snapshot?.().state !== PLACEMENT_STATES.idle;
      if (part && !placing) {
        // 已连接件才问「整个组件 / 断开 / 取消」；孤立件直接进入预览移动
        const comp = safeRigidComponent(res.id, model);
        const connected = hasConnections(res.id, model);
        if (connected && comp && comp.ids.length >= 1) {
          moveChoice.open({ part, model, engine });
        } else {
          beginMovePreview([res.id]);
        }
      }
    }
    return res;
  }

  function safeRigidComponent(id, model) {
    try { return engine.getRigidComponent ? engine.getRigidComponent(id, model) : null; } catch { return null; }
  }

  function hasConnections(id, model) {
    try {
      const insp = engine.inspect(model);
      return (insp.connections || []).some((c) => c.aNodeId === id || c.bNodeId === id);
    } catch {
      return false;
    }
  }

  /**
   * 抬起。框选只在 kind==='marquee' 且超过阈值时生效。
   * @param {object} arg { kind?, start, end, threshold?, boxes? }
   */
  function handleDragEnd({ kind = null, start = null, end = null, threshold = MARQUEE_THRESHOLD_PX, boxes = null } = {}) {
    const k = kind || state.drag?.kind || DRAG_KINDS.none;
    const s = start || state.drag?.start || null;
    const res = resolveDragEnd({ kind: k, start: s, end, threshold });
    state.drag = null;
    if (k === DRAG_KINDS.marquee) {
      if (!res.committed) return { kind: k, committed: false, ids: getSelection() };
      const rect = res.rect;
      const list = boxes || state.marqueeBoxes || [];
      const sel = resolveMarqueeSelection({ rect, boxes: list, current: state.selection, additive: true });
      setSelection(sel.ids);
      scene?.setMarquee?.(null);
      return { kind: k, committed: true, rect, ids: sel.ids, added: sel.added };
    }
    scene?.setMarquee?.(null);
    return { kind: k, committed: res.committed };
  }

  /** 主会话可把当前帧的投影包围盒交进来（框选判据）。 */
  function setMarqueeBoxes(boxes) {
    state.marqueeBoxes = Array.isArray(boxes) ? boxes : [];
  }

  /** 涂色悬停（scene 命中变化时由主会话调用）。 */
  function handleHover({ hitId = null } = {}) {
    if (state.tool === 'paint') paint.hover(hitId);
  }

  /** 放置的「暂放工作台」位置预览；主会话知道指针落点时调用。 */
  function setLoosePreview(pos) {
    if (!pos) {
      state.loosePreview = null;
      scene?.clearPlacementPreview?.();
      return;
    }
    state.loosePreview = [pos.at || [0, 0, 0], pos.rot ?? 0, pos.up || '+y'];
    scene?.setLoosePreview?.(...state.loosePreview);
  }

  function beginMovePreview(ids, { breakConnections = false } = {}) {
    // 预览只改屏幕位移（scene.setMovePreview），模型一个字段都不动；
    // Enter 才把整段偏移交给主会话提交（onMoveCommit → document 的 set-pose 一笔事务）。
    state.movePreview = { ids: [...ids], breakConnections, offset: [0, 0, 0] };
    scene?.setSelectionVisual?.(ids, { jointEdges: jointEdgesFor(ids) });
    events.emit(WORKBENCH_EVENTS.toast, {
      message: breakConnections ? '已选择断开连接后移动：预览中，Enter 确认，Esc 复原' : '预览移动整个固定组件：Enter 确认，Esc 复原',
    });
    flashMessage(breakConnections ? '预览：断开选定连接后移动（Enter 确认 / Esc 复原）' : '预览：移动整个固定组件（Enter 确认 / Esc 复原）', false);
    return { ok: true, ids };
  }

  /** 预览期间的方向键微调：单位是 at 的 [x格, y片, z格]，不做任意角度。 */
  function nudgeMovePreview(dx = 0, dy = 0, dz = 0) {
    const mv = state.movePreview;
    if (!mv) return { ok: false, reason: '当前没有移动预览' };
    const next = [mv.offset[0] + dx, mv.offset[1] + dy, mv.offset[2] + dz];
    mv.offset = next;
    scene?.setMovePreview?.(mv.ids, next);
    events.emit(WORKBENCH_EVENTS.placementChanged, { movePreview: { ids: [...mv.ids], offset: [...next] } });
    return { ok: true, offset: [...next] };
  }

  /**
   * 确认移动预览。主会话的 onMoveCommit 负责：按偏移重算 at → 校验 → document 提交。
   * 返回 ok:false 时保留预览，让用户继续调整或 Esc 复原。
   */
  function commitMovePreview() {
    const mv = state.movePreview;
    if (!mv) return { ok: false, reason: '当前没有移动预览' };
    if (!mv.offset[0] && !mv.offset[1] && !mv.offset[2]) {
      state.movePreview = null;
      scene?.setMovePreview?.(null, [0, 0, 0]);
      flashMessage('偏移为 0，未产生改动', false);
      return { ok: false, reason: 'offset-zero' };
    }
    if (!onMoveCommit) {
      flashMessage('移动提交通道未接通（主会话未注入 onMoveCommit），预览不会落盘', true);
      return { ok: false, reason: 'no-commit-channel' };
    }
    const res = onMoveCommit({ ids: [...mv.ids], offset: [...mv.offset], breakConnections: mv.breakConnections });
    if (!res || !res.ok) {
      // 保留预览：拒绝时不能把用户刚看到的位置悄悄抹掉
      flashMessage(res?.reason || '移动没有通过校验，预览保留', true);
      return { ok: false, reason: res?.reason || 'rejected' };
    }
    state.movePreview = null;
    scene?.setMovePreview?.(null, [0, 0, 0]);
    return { ok: true, revision: res.revision };
  }

  function cancelMovePreview() {
    if (!state.movePreview) return { ok: false, reason: '当前没有移动预览' };
    state.movePreview = null;
    scene?.setMovePreview?.(null, [0, 0, 0]);
    scene?.setSelectionVisual?.(state.selection, { jointEdges: jointEdgesFor(state.selection) });
    flashMessage('已复原移动预览（没有提交任何改动）', false);
    return { ok: true };
  }

  // ─────────────────────────────── 键盘（PRD §9）
  function isInsidePhotoWorkbench(node) {
    if (!node || typeof node.closest !== 'function') return false;
    return Boolean(node.closest('#photo-overlay, #photo-sec, #photo-workbench-body, .photo-overlay'));
  }

  function isBuildWorkspaceActive(e) {
    if (state.mode !== MODES.build) return false;
    const body = docOf?.body;
    if (body?.dataset?.view === 'display') return false;
    if (body?.dataset?.mode && body.dataset.mode !== 'build') return false;
    const photoOverlay = docOf?.getElementById?.('photo-overlay');
    if (photoOverlay && !photoOverlay.hidden) return false;
    if (isInsidePhotoWorkbench(e?.target) || isInsidePhotoWorkbench(docOf?.activeElement)) return false;
    if (mounts.toolbar?.hidden) return false;
    return true;
  }

  function onKeyDown(e) {
    if (e.defaultPrevented) return;
    if (isEditableTarget(e.target) || isEditableTarget(docOf?.activeElement)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
      if (!isBuildWorkspaceActive(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (mod) return;
    if (e.key === 'Escape') {
      const placing = placement.snapshot?.().state === PLACEMENT_STATES.placingPreview;
      if (placing) { e.preventDefault(); placement.cancel(); return; }
      if (state.movePreview) {
        e.preventDefault();
        cancelMovePreview();
        return;
      }
      // 关节预览（滑块拖动中/方向键微调后未提交）：先取消预览，再谈退出工具与选择。
      // 取消不写事务——预览本就没进历史，所以「取消」不需要撤销（PRD §7 临时预览不进历史）。
      if (jointPanel?.hasPreview) {
        e.preventDefault();
        jointPanel.cancelPreview();
        return;
      }
      if (state.tool === 'paint') { e.preventDefault(); setTool('select'); return; }
      if (state.selection.length) { e.preventDefault(); setSelection([]); }
      return;
    }
    if (e.key === 'Tab' && placement.snapshot?.().state === PLACEMENT_STATES.placingPreview) {
      e.preventDefault();
      placement.nextCandidate(e.shiftKey ? -1 : 1);
      return;
    }
    if ((e.key === 'r' || e.key === 'R') && placement.snapshot?.().state === PLACEMENT_STATES.placingPreview) {
      e.preventDefault();
      placement.cycleOrientation?.();
      return;
    }
    if (e.key === 'Enter') {
      if (e.target?.closest?.('button, a[href], summary, [role="button"], [role="tab"]')) return;
      if (placement.snapshot?.().state === PLACEMENT_STATES.placingPreview) {
        e.preventDefault();
        placement.commit();
      } else if (state.movePreview) {
        e.preventDefault();
        commitMovePreview();
      }
      return;
    }
    // 移动预览的方向键微调：1 格 / 1 片 / 1 格；Shift 一次 8 格（2×4 砖的宽度）
    if (state.movePreview && !mod && /^(Arrow|Page)/.test(e.key)) {
      const step = e.shiftKey ? 8 : 1;
      const map = {
        ArrowLeft: [-step, 0, 0], ArrowRight: [step, 0, 0],
        PageUp: [0, step, 0], PageDown: [0, -step, 0],
        ArrowUp: [0, 0, -step], ArrowDown: [0, 0, step],
      };
      const d = map[e.key];
      if (d) { e.preventDefault(); nudgeMovePreview(...d); return; }
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (!state.selection.length) return;
      e.preventDefault();
      deleteSelection();
      return;
    }
    const tool = TOOL_BY_KEY[String(e.key).toLowerCase()];
    if (tool) {
      e.preventDefault();
      setTool(tool);
    }
  }

  function deleteSelection() {
    const ids = getSelection();
    if (!ids.length) return { ok: false, reason: 'no-selection' };
    const detach = computeDetachedByRemoval({ engine, model: modelOf(), ids });
    if (detach.detached.length) {
      // 不静默遗留：必须先让用户在属性面板显式确认
      flashMessage(`删除会断开 ${detach.detached.length} 件（${detach.detached.slice(0, 4).join('、')}）；请在属性面板确认删除`, true);
      events.emit(WORKBENCH_EVENTS.selectionChanged, { ids });
      return { ok: false, reason: 'needs-confirmation', detached: detach.detached };
    }
    const res = doc.commitTransaction({ label: '删除零件', ops: [{ op: 'remove-parts', ids }] });
    if (!res.ok) { flashMessage(res.errors?.[0]?.msg || '删除失败', true); return res; }
    setSelection([]);
    return { ok: true, revision: res.revision };
  }

  if (bindKeyboard) docOf.addEventListener('keydown', onKeyDown);

  function selectedPart() {
    const id = state.selection[0];
    if (!id) return null;
    return (modelOf().parts || []).find((p) => p.id === id) || null;
  }

  // ─────────────────────────────── 渲染
  function render() {
    pm('asm:render:start');
    toolbar.render();
    hud.render();
    pm('asm:render:hud');
    inspector.render();
    pm('asm:render:inspector');
    jointPanel.render();
    pm('asm:render:joint');
    if (state.tool === 'paint') paint.render();
    scene?.setSelectionVisual?.(state.selection, { jointEdges: jointEdgesFor(state.selection) });
    pm('asm:render:end');
  }

  render();

  return {
    // 约定接口
    render,
    setTool,
    getTool,
    setMode,
    getMode,
    flashMessage,
    dispose() {
      if (bindKeyboard) docOf.removeEventListener('keydown', onKeyDown);
      for (const off of offs) off();
      if (flashTimer) clearTimeout(flashTimer);
      toolbar.dispose(); hud.dispose(); inspector.dispose(); paint.dispose(); jointPanel.dispose(); moveChoice.dispose();
      flashEl.remove();
    },

    // 主会话注入 / 读取（见交付报告「接口缺口」）
    setChecks,
    getChecks: () => ({ ...state.checks }),
    setSelection,
    getSelection,
    setViewHandlers: (next) => {
      Object.assign(viewRef, next || {});
      toolbar.render();
    },
    setJointState: (joints) => { state.jointState = { ...state.jointState, ...(joints || {}) }; jointPanel.render(); },
    getJointState: () => ({ ...state.jointState }),
    setMarqueeBoxes,
    setLoosePreview,
    handleClick,
    handleDragStart,
    handleDragEnd,
    handleHover,
    handleKey: onKeyDown,
    deleteSelection,
    undo,
    redo,
    openChecks,
    beginMovePreview,
    nudgeMovePreview,
    commitMovePreview,
    cancelMovePreview,
    getMovePreview: () => (state.movePreview ? { ids: [...state.movePreview.ids], offset: [...state.movePreview.offset], breakConnections: state.movePreview.breakConnections } : null),
    get panels() { return { toolbar, hud, inspector, paint, jointPanel, moveChoice }; },
    get elements() { return { flash: flashEl }; },
  };
}

export { WORKBENCH_EVENTS, TOOLS, MODES };
