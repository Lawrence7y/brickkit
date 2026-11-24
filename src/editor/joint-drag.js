// 画布上的关节拖动（PRD §7：试玩模式点击活动件显示旋转弧/滑动箭头，拖动只在允许自由度内）。
//
// 设计约束（每一条都对应一个已经踩过的坑）：
//   1. **只有一条准入**：所有姿态请求都通过调用方注入的 `requestJoint(id, value, {commit})`，
//      它与滑块/键盘/提交走同一个 admitJointRequest。这里不算几何、不夹范围、不判碰撞。
//   2. **命中活动件就吃掉指针**：返回 { claimed:true } 让调用方跳过相机旋转
//      （OrbitControls 与画布 pointer 事件都会看到同一个 pointerdown）。
//   3. **指针坐标 → 角度/位移的映射只依赖声明自由度**：
//      · hinge：把指针投影到「垂直于转轴的平面」，取相对 pivot 的极角；
//      · slide：把指针位移投影到滑动轴在屏幕上的方向。
//      不做「沿屏幕拖动方向猜」。映射出来的值仍交给准入裁决定夺（可能被夹到端点或拒绝）。
//   4. **取消/失捕获都不补提交**：pointercancel、Esc、失去指针捕获都走 cancel()，
//      cancel 把显示退回拖动起点且**不写事务**；之后的 pointerup 必须是空操作。
//   5. 提交只在 pointerup 且未取消时发生一次。
//
// 这是近似交互：屏幕映射的灵敏度按「屏幕像素对应多少格/度」线性换算，不追求与实物手感的对应。

const AXIS_VEC = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

const r6 = (v) => Math.round(v * 1e6) / 1e6 || 0;

/**
 * @param {object} a
 * @param {object} a.cat            合并后的目录（取零件接口/尺寸）
 * @param {() => object} a.getModel 当前模型（读 mechanisms）
 * @param {(id,value,opts)=>object} a.requestJoint  唯一准入入口
 * @param {(wx,wy,wz)=>{x,y}} a.project  世界点（x 格 / y 片 / z 格）→ 屏幕像素
 * @param {(clientX,clientY)=>string|null} a.pick  屏幕点 → 零件 id
 * @param {(jointId,show)=>void} a.setHandles  显示/隐藏旋转弧或滑动箭头
 * @param {(jointId|null)=>void} a.setHighlight
 */
export function createJointDrag({
  cat, getModel, requestJoint, project, pick, setHandles = () => {}, setHighlight = () => {},
  screenDeltaToValue = null, reduceMotion = () => false,
}) {
  let drag = null;   // { jointId, mech, base, start, value, canceled, pointerId }

  const mechOf = (jointId) => {
    const m = getModel();
    return (m.mechanisms || []).find((x) => x.id === jointId) || null;
  };

  /**
   * 该零件属于哪个可拖关节（试玩模式下才启用）。
   *
   * 一个零件同时属于父、子两个关节时（两级联动的末端件就是这种情况），
   * 必须选**最内层（拓扑最深）**的那个：用户抓住末端件想动的是它自己那一节，
   * 而不是把整条链一起抬起来。旧实现取「第一个匹配」，于是拖 p005 动的是
   * stage-1（整条链），末端根本没被单独驱动。
   */
  function jointForPart(partId) {
    if (!partId) return null;
    const m = getModel();
    const mechs = m.mechanisms || [];
    const byId = new Map(mechs.filter((x) => x && x.id).map((x) => [x.id, x]));
    const depthOf = (mech, seen = new Set()) => {
      if (!mech || seen.has(mech.id)) return 0;
      seen.add(mech.id);
      const p = mech.parent ? byId.get(mech.parent) : null;
      return p ? 1 + depthOf(p, seen) : 0;
    };
    let best = null;
    for (const mech of mechs) {
      if (!mech || !mech.parts || !mech.parts.includes(partId)) continue;
      if (mech.type !== 'hinge' && mech.type !== 'slide') continue;
      const d = depthOf(mech);
      if (!best || d > best.depth) best = { jointId: mech.id, mech, depth: d };
    }
    return best;
  }

  /** 点击活动件：显示把手。返回是否命中了可动件。 */
  function selectPart(partId) {
    const hit = jointForPart(partId);
    if (!hit) { setHandles(null, false); setHighlight(null); return { ok: false, reason: 'not-movable' }; }
    setHandles(hit.jointId, true);
    setHighlight(hit.jointId);
    return { ok: true, jointId: hit.jointId, type: hit.mech.type };
  }

  /** 当前显示值（未提交预览也算）：以 requestJoint 的实现为准，这里只读模型 pose 作为兜底。 */
  function currentValue(mech, displayValue) {
    if (Number.isFinite(displayValue)) return displayValue;
    if (Number.isFinite(mech.pose)) return mech.pose;
    if (Number.isFinite(mech.default)) return mech.default;
    return Array.isArray(mech.range) ? mech.range[0] : 0;
  }

  /**
   * 指针位移 → 关节值。
   *
   * hinge：用**切向位移**换算角度。
   *   纯极角差不行：指针往往落在零件外侧（半径很大），角度变化极小——实测拖 120px
   *   只出 2.5°，手感几乎失灵。
   *   切向法把屏幕位移投到「半径方向的垂线」上得弧长，再除以**标称半径**转弧度。
   *   标称半径取 min(实测半径, 120px)：半径特别大时不至于迟钝到拖不动；
   *   指针几乎压在 pivot 上时退化用水平位移。
   *   最终仍是「屏幕上转一整圈 ≈ range 全跨度」，与视觉上把手圆弧的尺度一致。
   * slide：把屏幕位移投到「滑动 1 格在屏幕上的方向向量」上，得到格数。
   *
   * 得到的值一律交给调用方的 requestJoint（= admitJointRequest）裁决定夺：
   * 越界会被夹到端点、撞到东西会被拒，这里不做二次判定。
   */
  const NOMINAL_RADIUS = 120;   // 像素：屏幕上一整圈 ≈ range 全跨度所需的"手感半径"上限
  function valueFromPointer({ mech, start, now, base, pivotScreen, axisScreen }) {
    const [lo, hi] = Array.isArray(mech.range) ? mech.range : [0, 1];
    const span = Math.max(1e-9, hi - lo);
    if (mech.type === 'hinge') {
      const pv = pivotScreen || { x: start.x, y: start.y };
      const rx = start.x - pv.x, ry = start.y - pv.y;
      const rad = Math.hypot(rx, ry);
      const dx = now.x - start.x, dy = now.y - start.y;
      let arc;
      if (rad < 12) {
        arc = dx;                                  // 指针压在 pivot 上：退化成水平拖
      } else {
        const tx = -ry / rad, ty = rx / rad;       // 切向单位向量
        arc = dx * tx + dy * ty;
      }
      // 弧长 / 标称半径 = 屏幕弧度（用较小的半径保证手感不迟钝）
      const rEff = Math.max(24, Math.min(rad, NOMINAL_RADIUS));
      const radAngle = arc / rEff;
      return r6(base + (radAngle / (Math.PI * 2)) * span);
    }
    // slide：把屏幕位移投到「每格格的屏幕向量」上
    const ax = axisScreen && (Math.abs(axisScreen.x) + Math.abs(axisScreen.y) > 1e-6)
      ? axisScreen : { x: 1, y: 0 };
    const len2 = ax.x * ax.x + ax.y * ax.y;      // (px/格)²
    const dx = now.x - start.x, dy = now.y - start.y;
    const grids = (dx * ax.x + dy * ax.y) / len2; // 沿轴走了多少格
    return r6(base + grids);
  }

  /**
   * 开始拖动。返回 { claimed:boolean }：true 表示这次 pointerdown 归关节，
   * 调用方必须阻止相机旋转。
   */
  function begin({ partId, clientX, clientY, displayValue, pointerId = 1 }) {
    const hit = jointForPart(partId);
    if (!hit) return { claimed: false };
    const { jointId, mech } = hit;
    const base = currentValue(mech, displayValue);
    drag = {
      jointId, mech, base, value: base,
      start: { x: clientX, y: clientY },
      pointerId, canceled: false, moved: false,
    };
    setHandles(jointId, true);
    setHighlight(jointId);
    return { claimed: true, jointId, type: mech.type, base };
  }

  /** 拖动中：把指针位置换算成关节值并经唯一准入请求预览。 */
  function move({ clientX, clientY, displayValue, pivotScreen, axisScreen }) {
    if (!drag || drag.canceled) return { ok: false, reason: 'not-dragging' };
    const now = { x: clientX, y: clientY };
    if (Math.hypot(now.x - drag.start.x, now.y - drag.start.y) > 2) drag.moved = true;
    if (!drag.moved) return { ok: true, unchanged: true, value: drag.value };
    const v = valueFromPointer({
      mech: drag.mech, start: drag.start, now, base: drag.base,
      pivotScreen, axisScreen,
    });
    const res = requestJoint(drag.jointId, v, { commit: false });
    if (res && res.ok) drag.value = res.value;
    else if (res && Number.isFinite(res.lastOk)) drag.value = res.lastOk;
    return { ...res, requested: v, value: drag.value };
  }

  /** 释放：提交一次（未取消时）。 */
  function end({ commit = true } = {}) {
    if (!drag) return { ok: false, reason: 'not-dragging' };
    const d = drag;
    drag = null;
    setHighlight(null);
    if (d.canceled) {
      // 取消路径已经退回起点，这里必须是空操作（不补提交）
      return { ok: false, reason: 'canceled', value: d.base };
    }
    if (!d.moved) return { ok: true, unchanged: true, value: d.base };
    if (!commit) return { ok: true, committed: false, value: d.value };
    const res = requestJoint(d.jointId, d.value, { commit: true });
    return { ...res, committed: Boolean(res && res.ok) };
  }

  /** 取消（Esc / pointercancel / 失去捕获）：显示退回起点，不写事务。 */
  function cancel() {
    if (!drag) return { ok: false, reason: 'not-dragging' };
    const d = drag;
    d.canceled = true;
    // 退回起点：仍走同一个准入入口（值就是起点，必然合法）
    requestJoint(d.jointId, d.base, { commit: false });
    drag = null;
    setHighlight(null);
    return { ok: true, restored: d.base, jointId: d.jointId };
  }

  return {
    selectPart, begin, move, end, cancel,
    jointForPart,
    get active() { return Boolean(drag); },
    get state() { return drag ? { jointId: drag.jointId, base: drag.base, value: drag.value, canceled: drag.canceled } : null; },
  };
}
