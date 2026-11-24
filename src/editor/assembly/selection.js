// 选择逻辑（PRD §6 / §9）：纯函数，不碰 DOM、不碰 THREE。
// 射线命中结果（hitId）与投影包围盒（框选）由主会话语义提供；这里只决定「意图」。
//
// 固定规则：
//   · 左键点选；Shift 点选增减；点空白取消；
//   · 框选**仅**在按住 Shift 拖动空白时发生；
//   · 空白拖动旋转相机，中键或 Space+拖动平移（相机行为由 scene 处理，这里只输出意图）；
//   · 命中零件且已选中 → 可进入 move-selection；命中但未选中 → 先选中，不拖动；
//   · 右键不用于相机、不弹删除菜单（PRD §5.2），返回 'none' 让主会话处理上下文菜单策略。
//
// 多选顺序稳定：集合顺序 = 首次加入顺序；再次 Shift 点击同一件只切换存在性，不重排其它项。

/** 小于该像素的拖动视为点击（PRD §6：框选阈值 < 4px 视为点击）。 */
export const MARQUEE_THRESHOLD_PX = 4;

export const DRAG_KINDS = Object.freeze({
  cameraOrbit: 'camera-orbit',
  cameraPan: 'camera-pan',
  marquee: 'marquee',
  moveSelection: 'move-selection',
  none: 'none',
});

/**
 * 点选。
 * @param {object} arg { hitId: string|null, shiftKey: boolean, current: string[] }
 * @returns {{ ids: string[], action: 'add'|'remove'|'set'|'clear', toggled?: string }}
 */
export function resolveClick({ hitId = null, shiftKey = false, current = [] } = {}) {
  const cur = uniqueIds(current);
  if (!hitId) return { ids: [], action: 'clear' };
  if (!shiftKey) return { ids: [hitId], action: 'set' };
  if (cur.includes(hitId)) {
    return { ids: cur.filter((id) => id !== hitId), action: 'remove', toggled: hitId };
  }
  return { ids: [...cur, hitId], action: 'add', toggled: hitId };
}

/**
 * 按下鼠标/指针时的意图。
 * @param {object} arg {
 *   hitId, shiftKey, spaceKey, button,      // button: 0 左 / 1 中 / 2 右
 *   pointerCount,                            // 触屏手指数；2 → 平移/捏合
 *   selected,                                // 当前已选（命中件是否已在选区内）
 * }
 */
export function resolveDragStart({
  hitId = null, shiftKey = false, spaceKey = false, button = 0,
  pointerCount = 1, selected = [],
} = {}) {
  // 双击/多指：只有在空白处才允许相机；命中零件时多指仍交给相机（不然会误拖）
  if (button === 1 || spaceKey) return { kind: DRAG_KINDS.cameraPan };
  if (pointerCount >= 2) return { kind: DRAG_KINDS.cameraPan };
  if (button !== 0) return { kind: DRAG_KINDS.none };

  if (hitId) {
    if (shiftKey) return { kind: DRAG_KINDS.none, reason: 'shift-click-is-toggle' };
    const isSelected = uniqueIds(selected).includes(hitId);
    return isSelected
      ? { kind: DRAG_KINDS.moveSelection, id: hitId }
      : { kind: DRAG_KINDS.none, reason: 'not-selected-yet' };
  }
  if (shiftKey) return { kind: DRAG_KINDS.marquee };
  return { kind: DRAG_KINDS.cameraOrbit };
}

/**
 * 抬起时的判定：小于阈值不算提交（框选/相机手势都只看是否成「拖动」）。
 * @param {object} arg { kind, start:{x,y}, end:{x,y}, threshold }
 * @returns {{ committed:boolean, rect?:{x0,y0,x1,y1}, distance:number }}
 */
export function resolveDragEnd({ kind, start = null, end = null, threshold = MARQUEE_THRESHOLD_PX } = {}) {
  const distance = start && end ? Math.hypot(end.x - start.x, end.y - start.y) : 0;
  const committed = kind !== DRAG_KINDS.none && distance >= threshold;
  if (kind === DRAG_KINDS.marquee) {
    return { committed, rect: committed ? normalizeRect(start, end) : null, distance };
  }
  return { committed, distance };
}

/** 框选矩形规范化（左上/右下），保证 x0<=x1、y0<=y1。 */
export function normalizeRect(a, b) {
  const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
  return { x0, y0, x1, y1 };
}

/** 矩形是否相交（含相切）。 */
export function rectsIntersect(a, b) {
  return a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;
}

/**
 * 框选后的选择集。
 * @param {object} arg {
 *   rect, boxes: [{ id, x0, y0, x1, y1 }], current, additive=true
 * }
 * additive 为 true 时保留已有选择（Shift 框选是「加选」语义，PRD 未要求减选）。
 */
export function resolveMarqueeSelection({ rect, boxes = [], current = [], additive = true } = {}) {
  if (!rect) return { ids: uniqueIds(current), added: [] };
  const hits = [];
  for (const b of boxes) {
    if (!b || !b.id) continue;
    if (rectsIntersect(rect, b)) hits.push(b.id);
  }
  // 顺序稳定：先保留 current 的顺序，再按 boxes 顺序追加新命中的
  const base = additive ? uniqueIds(current) : [];
  const added = hits.filter((id) => !base.includes(id));
  return { ids: [...base, ...added], added };
}

/** 稳定去重（保留首次出现顺序）。 */
export function uniqueIds(ids) {
  const out = [];
  for (const id of [].concat(ids || [])) {
    if (id === null || id === undefined) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 删除/隐藏这类「对选择集的操作」共用的过滤：把已不存在的 id 从选择里剔掉。
 * 保持顺序，不新增。
 */
export function pruneSelection(current, aliveIds) {
  const alive = new Set(aliveIds || []);
  return uniqueIds(current).filter((id) => alive.has(id));
}

/** 框选命中测试：给单个零件投影盒，判断是否落在矩形内（供主会话按需调用）。 */
export function boxOfPoints(points) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points || []) {
    if (!p) continue;
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  if (!Number.isFinite(x0)) return null;
  return { x0, y0, x1, y1 };
}
