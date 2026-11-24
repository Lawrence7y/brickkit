// 搭建模式的**鼠标直接拖动**（2026-10-29 用户反馈第 4 项）。
//
// 用户原话：「移动零件难理解，要求鼠标直接拖动」。旧实现必须先选中零件、再按 G / 找工具条
// 才能进入移动预览，且预览靠方向键微调；鼠标按住零件拖动只会触发相机旋转。
//
// 本模块只负责**指针意图 → 偏移量 → 预览/提交**这一段，判据全部复用既有通道：
//   · 落点吸附：engine.enumeratePlacements 的候选（真实扣合几何），不自己造吸附点；
//   · 合法性：document.commitTransaction 的 set-pose 事务（穿模/离格/悬空都由它拦）；
//   · 显示：scene.setMovePreview（只改屏幕位移，不写模型）。
//
// 交互契约（规格逐条对应）：
//   1. 左键按住零件超过 4px 才开始移动预览；短按仍只是选中。
//   2. 拖动期间**在捕获阶段**暂停相机控制（OrbitControls 在 main.js 构造时已注册 pointerdown，
//      晚注册的处理器拦不住，因此暂停必须发生在 capture 阶段）。
//   3. 松手 / pointercancel / 窗口失焦 / Esc 全部恢复相机控制；取消不写历史。
//   4. 默认在**零件起始高度平面**内做射线投影：拖动只改 x/z（同层平移），y 由「上移/下移」
//      控件单独调整——这样不会因为指针在屏幕上斜移而把零件甩到半空。
//   5. 自动吸附到最近的**合法**候选：候选来自引擎，且必须在「同一高度层」内，
//      超过吸附半径就退回整格对齐，绝不跳到远处。
//   6. 松手合法 → 提交一次事务（一笔 set-pose 批量）；非法 → 回到起始位置并说明原因。
//   7. 拖动已连接件时，提交前必须明确展示会解除的连接；组件范围在提交前高亮。

import * as THREE from 'three';
import { el, clear } from './assembly/dom.js';

/** 起拖阈值（px）：与框选阈值同口径，小于它就是一次点击。 */
export const DRAG_START_PX = 4;
/** 吸附半径（屏幕像素）：候选投影点落在这个半径内才吸附，避免远距离跳跃。 */
export const SNAP_RADIUS_PX = 34;
/** 角度↔像素：旋转 90° 需要拖动多少像素（只用于控件上的提示，不驱动拖动）。 */
export const ROT_STEP_DEG = 90;

const V3 = THREE.Vector3;

/**
 * 世界坐标 → 屏幕像素的投影函数签名：`(x, yWorldUnits, z) => {x, y}`。
 * 注意 y 的口径：main 里 projectWorldToClient 接收的是**格**，内部乘 PLATE；
 * 而零件包围盒给的是世界单位，所以调用方要做换算（见 main.js 的 adapter）。
 */

/**
 * 拖动平面：以零件起始底面所在高度 y（世界单位）为常数的水平面。
 * 返回射线与该平面的交点（世界坐标）。射线与平面平行时返回 null。
 */
export function intersectPlane(ray, planeY) {
  const { origin, direction } = ray;
  if (!direction || Math.abs(direction.y) < 1e-6) return null;
  const t = (planeY - origin.y) / direction.y;
  if (!Number.isFinite(t) || t <= 0) return null;
  return new V3(origin.x + direction.x * t, planeY, origin.z + direction.z * t);
}

/**
 * 由「指针落点世界坐标 − 抓取点世界坐标」得到整格偏移。
 * 只取 x/z；y 恒为 0（同层拖动），高度调整交给就地控件。
 * @returns {[number, number, number]}
 */
export function latticeOffset(fromWorld, toWorld) {
  if (!fromWorld || !toWorld) return [0, 0, 0];
  // `Math.round(-0.2)` 是 `-0`：它和 0 相等但会被 `Object.is` 与 JSON 序列化成不同结果，
  // 让「偏移是否为 0」这类判断在边界上飘。统一归一到 +0。
  const dx = Math.round(toWorld.x - fromWorld.x) + 0;
  const dz = Math.round(toWorld.z - fromWorld.z) + 0;
  return [dx, 0, dz];
}

/**
 * 在候选里挑选「与目标偏移最接近且在本层」的一条。
 *
 * 为什么必须过滤层高：候选来自全模型所有凸点，包含上下楼层的接口；
 * 若不加限制，把零件从桌面拖到桌角可能被吸到下层底板的凸点上——用户看到的是「跳走了」。
 *
 * @param {object} arg {
 *   candidates,     // engine.enumeratePlacements 的 items
 *   originAt,       // 被拖零件的起始 at（格）
 *   offset,         // 当前整格偏移
 *   project,        // (at) => {x,y} 屏幕像素
 *   pointer,        // {x,y} 屏幕像素
 *   radius,         // 吸附半径（px）
 * }
 * @returns {null | {candidate, index, dist}}
 */
export function pickSnapCandidate({
  candidates = [], originAt = [0, 0, 0], offset = [0, 0, 0], project, pointer, radius = SNAP_RADIUS_PX,
} = {}) {
  if (!candidates.length || !project || !pointer) return null;
  const wantY = originAt[1] + offset[1];
  let best = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    const at = c?.at;
    if (!Array.isArray(at) || at.length !== 3) continue;
    if (at[1] !== wantY) continue;                    // 只吸附同一层
    const p = project(at);
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const d = Math.hypot(p.x - pointer.x, p.y - pointer.y);
    if (d > radius) continue;
    if (!best || d < best.dist) best = { candidate: c, index: i, dist: d };
  }
  return best;
}

/**
 * 就地控件：选中零件后出现「上移 / 下移 / 旋转90° / 取消」。
 * 纯 DOM，不依赖三维；点击产生的位移与旋转都交给调用方走同一条事务通道。
 *
 * @param {object} a { mount, onNudge(dy), onRotate(), onCancel(), onMove } 
 */
export function createInPlaceBar({ mount, onNudge, onRotate, onCancel, onMove, onDisconnect, onReturnToTray, onPaint, onDuplicate, onDelete } = {}) {
  const doc = mount.ownerDocument;
  const root = el(doc, 'div', {
    class: 'wb-inplace', hidden: true, role: 'toolbar', 'aria-label': '零件位置调整',
  });
  const label = el(doc, 'span', { class: 'wb-inplace-label' });
  const mk = (text, aria, kind, title = null) => el(doc, 'button', {
    type: 'button', class: 'wb-inplace-btn', 'aria-label': aria, title: title || aria, dataset: { act: kind },
    onclick: (e) => {
      e.stopPropagation();
      if (kind === 'up') onNudge?.(1);
      else if (kind === 'down') onNudge?.(-1);
      else if (kind === 'rotate') onRotate?.();
      else if (kind === 'cancel') onCancel?.();
      else if (kind === 'move') onMove?.();
      else if (kind === 'disconnect') onDisconnect?.();
      else if (kind === 'return-to-tray') onReturnToTray?.();
      else if (kind === 'paint') onPaint?.();
      else if (kind === 'duplicate') onDuplicate?.();
      else if (kind === 'delete') onDelete?.();
    },
  }, [el(doc, 'span', { text })]);
  root.append(
    label,
    mk('断开连接', '断开该零件与周围零件的扣合连接并允许独立移动', 'disconnect'),
    mk('↑', '把零件向上移动一层', 'up', '上移一层'),
    mk('↓', '把零件向下移动一层', 'down', '下移一层'),
    mk('旋转', '把零件原地旋转 90 度', 'rotate', '原地旋转 90° (R)'),
    mk('平移', '进入平移模式拖动零件', 'move', '拖动平移零件'),
    ...(onDuplicate ? [mk('复制', '复制当前零件并放置', 'duplicate', '复制并放置 (Ctrl+D)')] : []),
    ...(onPaint ? [mk('换色', '打开调色板更换零件颜色', 'paint', '更换颜色')] : []),
    mk('拆回待选区', '将该零件从模型中拆下并放回待选区', 'return-to-tray'),
    ...(onDelete ? [mk('删除', '删除当前选中零件', 'delete', '删除零件 (Del)')] : []),
    mk('×', '取消本次调整', 'cancel', '取消选中 (Esc)'),
  );
  mount.append(root);

  function show({ partId = '', y = 0, canUp = true, canDown = true, hasConnections = false, disconnected = false } = {}) {
    label.textContent = `已选中 ${partId}${Number.isFinite(y) ? `（第 ${y} 层）` : ''}`;
    root.querySelector('[data-act="up"]').disabled = !canUp;
    root.querySelector('[data-act="down"]').disabled = !canDown;
    const btnDisc = root.querySelector('[data-act="disconnect"]');
    if (btnDisc) {
      btnDisc.disabled = !hasConnections && !disconnected;
      btnDisc.classList.toggle('active', Boolean(disconnected));
      btnDisc.setAttribute('aria-pressed', disconnected ? 'true' : 'false');
      const labelText = disconnected ? '已独立断开' : '断开连接';
      const span = btnDisc.querySelector('span');
      if (span) span.textContent = labelText;
      else btnDisc.textContent = labelText;
      btnDisc.title = disconnected ? '已处于独立断开模式，移动或上/下移将仅作用于此零件' : (hasConnections ? '断开该零件连接并允许独立移动' : '当前零件未连接');
    }
    root.hidden = false;
  }
  function hide() { root.hidden = true; }
  function setText(t) { label.textContent = t; }

  return { el: root, show, hide, setText, get visible() { return !root.hidden; }, dispose() { root.remove(); } };
}

/**
 * 拖动状态机。所有几何输入由 main.js 注入（射线、投影、候选求解、提交），
 * 本模块不 import three 之外的业务代码，也不直接改模型。
 *
 * @param {object} a
 * @param {object} a.scene      场景适配器（setMovePreview / setSelectionVisual）
 * @param {object} a.engine     引擎（enumeratePlacements / validatePlacement / getRigidComponent）
 * @param {object} a.document   document store（commitTransaction）
 * @param {function} a.getModel 取模型快照
 * @param {function} a.rayAt    (clientX, clientY) => {origin:V3, direction:V3}
 * @param {function} a.project   (at) => {x,y} 屏幕像素（at 是格坐标）
 * @param {function} a.worldOfAt (at) => V3 世界坐标（含 root 位移）
 * @param {function} a.onCommit  (payload) => {ok, reason?}  由 main 注入（提交事务 + 刷新）
 * @param {function} a.flash    (text, bad) => void
 * @param {function} a.requestRender
 * @param {function} a.reduceMotion
 */
export function createMouseDrag({
  scene, engine, document: doc, getModel, rayAt, project, worldOfAt,
  onCommit, flash, requestRender, reduceMotion = () => false,
  validateModel = null,
} = {}) {
  let state = null;

  /**
   * 整模型校验。
   *
   * 判据必须与提交路径（document.commitTransaction / CLI validate）同源，
   * 所以优先用注入的 validateModel；`doc.validateModel` 只是历史遗留的可选别名。
   * 两者都没有时**明确返回 null**——绝不能把「没校验」当成「合法」（旧实现就是这样
   * 把每次拖动都判成 unknown 并静默回退的）。
   */
  function runValidate(model) {
    const fn = validateModel || doc?.validateModel || null;
    if (typeof fn !== 'function') return null;
    try { return fn(model); } catch { return null; }
  }

  function partOf(id) {
    return (getModel()?.parts || []).find((p) => p.id === id) || null;
  }

  /** 该件的刚体组件与「会被解除的连接」清单（提交前给用户看）。 */
  function dependencyOf(id) {
    const model = getModel();
    let comp = null;
    try { comp = engine?.getRigidComponent ? engine.getRigidComponent(id, model) : null; } catch { comp = null; }
    let connections = [];
    try {
      const insp = engine?.inspect ? engine.inspect(model) : null;
      connections = (insp?.connections || []).filter((c) => c.aNodeId === id || c.bNodeId === id);
    } catch { connections = []; }
    const compIds = comp?.ok ? comp.ids : [id];
    // 「移动整件」把同组件一起带走时不会解除任何连接；只移动这一件才会断开它的连接
    const detached = compIds.length > 1 ? connections : [];
    return { compIds, connections, detached };
  }

  let cachedValidityKey = null;
  let cachedValidityValue = null;

  /**
   * 开始一次可能的拖动。返回 { claimed } —— claimed=true 表示这次指针属于零件拖动，
   * 调用方（main.js）必须在捕获阶段暂停相机控制。
   */
  function begin({ partId, clientX, clientY, pointerId = null, mode = 'single', breakConnections = false } = {}) {
    cachedValidityKey = null;
    cachedValidityValue = null;
    const part = partOf(partId);
    if (!part) return { claimed: false, reason: '这个零件不在模型里' };
    const w = worldOfAt(part.at);
    const dep = dependencyOf(partId);
    if (breakConnections) {
      dep.compIds = [partId];
    }
    state = {
      partId, part, pointerId, mode, breakConnections: Boolean(breakConnections),
      lastBreak: Boolean(breakConnections),
      startClient: { x: clientX, y: clientY },
      originAt: [...part.at],
      originWorld: w,
      planeY: w.y,
      offset: [0, 0, 0],
      snap: null,
      started: false,
      dep,
      candidates: [],
    };
    return { claimed: true, dependencies: dep };
  }

  /** 指针移动：超过阈值才进入预览，并更新偏移（吸附到合法候选）。 */
  function move({ clientX, clientY, breakConnections = null } = {}) {
    if (!state) return { ok: false };
    const dx = clientX - state.startClient.x;
    const dy = clientY - state.startClient.y;
    if (!state.started) {
      if (Math.hypot(dx, dy) < DRAG_START_PX) return { ok: true, started: false };
      state.started = true;
      // 进入预览时才算候选：求解有成本，短按不该付这份钱；预算 16ms 避免长任务
      try {
        const res = engine?.enumeratePlacements?.({ partId: state.part.part, maxResults: 32, offset: 0, budgetMs: 16 });
        state.candidates = res?.items || [];
      } catch { state.candidates = []; }
    }
    const ray = rayAt(clientX, clientY);
    if (!ray) return { ok: true, started: true };
    const hit = intersectPlane(ray, state.planeY);
    if (!hit) return { ok: true, started: true };

    let offset = latticeOffset(state.originWorld, hit);
    // 吸附：只在同一层、且屏幕距离在半径内的候选
    const snap = pickSnapCandidate({
      candidates: state.candidates,
      originAt: state.originAt,
      offset,
      project,
      pointer: { x: clientX, y: clientY },
    });
    state.snap = null;
    if (snap) {
      // 候选的 at 是「子件落位坐标」；换算成相对原位的偏移
      const c = snap.candidate;
      const rel = [c.at[0] - state.originAt[0], c.at[1] - state.originAt[1], c.at[2] - state.originAt[2]];
      if (rel[1] === 0) {
        offset = rel;
        state.snap = { candidate: c, index: snap.index, dist: snap.dist };
      }
    }
    const shouldBreak = breakConnections !== null ? Boolean(breakConnections) : Boolean(state.breakConnections);
    const movingIds = shouldBreak ? [state.partId] : state.dep.compIds;
    if (offset[0] === state.offset[0] && offset[1] === state.offset[1] && offset[2] === state.offset[2] && shouldBreak === state.lastBreak) {
      return { ok: true, started: true, offset, snapped: Boolean(state.snap) };
    }
    state.offset = offset;
    state.lastBreak = shouldBreak;
    scene?.setMovePreview?.(movingIds, offset);
    requestRender?.();
    return { ok: true, started: true, offset: [...offset], snapped: Boolean(state.snap) };
  }

  /** 当前预览是否合法（提前给颜色用；最终仍由事务裁决）。按 offset 缓存避免高频 pointermove 重复复核。 */
  function validity(breakConnections = null) {
    if (!state || !state.started) return null;
    if (!state.offset.some((v) => v !== 0)) return 'noop';
    const shouldBreak = breakConnections !== null ? Boolean(breakConnections) : Boolean(state.breakConnections);
    const key = `${state.offset[0]},${state.offset[1]},${state.offset[2]}:${shouldBreak}`;
    if (key === cachedValidityKey) return cachedValidityValue;

    const model = getModel();
    const next = JSON.parse(JSON.stringify(model));
    const moving = new Set(shouldBreak ? [state.partId] : state.dep.compIds);
    for (const p of next.parts || []) {
      if (!moving.has(p.id)) continue;
      p.at = [p.at[0] + state.offset[0], p.at[1] + state.offset[1], p.at[2] + state.offset[2]];
    }
    let rep = runValidate(next);
    if (!rep) {
      cachedValidityKey = key;
      cachedValidityValue = 'unknown';
      return 'unknown';
    }
    let res = 'ok';
    if (rep.errors.some((e) => e.code === 'overlap')) res = 'collision';
    else {
      const floatErr = rep.errors.find((e) => e.code === 'floating');
      if (floatErr) {
        const left = (floatErr.parts || []).filter((id) => !moving.has(id));
        res = left.length ? 'stranded' : (shouldBreak ? 'ok' : 'detached');
      }
    }
    cachedValidityKey = key;
    cachedValidityValue = res;
    return res;
  }

  /**
   * 松手：合法即提交一次事务，非法回到原位并说明原因。
   * @param {object} [opts] { breakConnections }  用户是否显式选择「断开后移动」
   */
  function end({ breakConnections = null, clientX = null, clientY = null } = {}) {
    cachedValidityKey = null;
    cachedValidityValue = null;
    if (!state) return { ok: false, reason: '没有进行中的拖动' };
    const s = state;
    state = null;
    scene?.setMovePreview?.(null, [0, 0, 0]);
    requestRender?.();
    if (!s.started) return { ok: true, committed: false, click: true };
    if (!s.offset.some((v) => v !== 0)) {
      return { ok: true, committed: false, reason: '位置没有变化' };
    }
    const shouldBreak = breakConnections !== null ? Boolean(breakConnections) : Boolean(s.breakConnections);
    const v = validityCached(s, shouldBreak);
    if (v !== 'ok') {
      flash?.(reasonText(v, s), true);
      return { ok: false, committed: false, reason: v };
    }
    const moveIds = shouldBreak ? [s.partId] : s.dep.compIds;
    const res = onCommit?.({
      ids: moveIds,
      offset: [...s.offset],
      breakConnections: shouldBreak,
      partId: s.partId,
      snap: s.snap ? { candidateId: s.snap.candidate.candidateId } : null,
    });
    if (!res || res.ok === false) {
      flash?.(res?.reason || '这个位置放不下，已回到原位', true);
      return { ok: false, committed: false, reason: res?.reason || 'rejected' };
    }
    return { ok: true, committed: true, offset: [...s.offset], revision: res.revision };
  }

  /** 提交前复核（用同一套判据；把 state 当参数是为了 end() 已清空也能算）。 */
  function validityCached(s, breakConnections) {
    const key = `${s.offset[0]},${s.offset[1]},${s.offset[2]}:${Boolean(breakConnections)}`;
    if (key === cachedValidityKey && cachedValidityValue && cachedValidityValue !== 'unknown') {
      return cachedValidityValue;
    }
    const model = getModel();
    const next = JSON.parse(JSON.stringify(model));
    const moving = new Set(breakConnections ? [s.partId] : s.dep.compIds);
    for (const p of next.parts || []) {
      if (!moving.has(p.id)) continue;
      p.at = [p.at[0] + s.offset[0], p.at[1] + s.offset[1], p.at[2] + s.offset[2]];
    }
    const rep = runValidate(next);
    if (!rep) return 'unknown';
    if (rep.errors.some((e) => e.code === 'overlap')) return 'collision';
    const floatErr = rep.errors.find((e) => e.code === 'floating');
    if (floatErr) {
      const left = (floatErr.parts || []).filter((id) => !moving.has(id));
      if (left.length) return 'stranded';
      return breakConnections ? 'ok' : 'detached';
    }
    return 'ok';
  }

  function reasonText(v, s) {
    if (v === 'collision') return '这个位置会和其它零件相撞，已回到原位';
    if (v === 'stranded') return '这样移动会让别的零件悬空，已回到原位';
    if (v === 'detached') return '这样移动会断开连接；点击「断开连接」或按住 Shift 即可独立移动，或使用「拆回待选区」';
    if (v === 'unknown') return '无法复核这个位置，已回到原位';
    return '这个位置放不下，已回到原位';
  }

  /** Esc / pointercancel / 失焦：取消预览，不写历史。 */
  function cancel() {
    cachedValidityKey = null;
    cachedValidityValue = null;
    if (!state) return { ok: false };
    const had = state.started;
    state = null;
    scene?.setMovePreview?.(null, [0, 0, 0]);
    requestRender?.();
    return { ok: true, cancelled: had };
  }

  return {
    begin, move, end, cancel, validity,
    get active() { return Boolean(state && state.started); },
    get pending() { return Boolean(state); },
    get state() { return state ? { ...state, offset: [...state.offset] } : null; },
    dependencyOf,
  };
}
