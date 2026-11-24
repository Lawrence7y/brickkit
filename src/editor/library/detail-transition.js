// 卡片 ↔ 详情过渡与「飞到待选区」（PRD §4.2 / §9）。
//
// 规格里的固定数值（不得自行改小/改大）：
//   · 卡片 → 详情：320ms，cubic-bezier(.22,1,.36,1)；文字在最后 120ms 淡入；
//   · 详情 → 卡片：260ms 回原卡；原卡不可见则淡出，禁止飞到错误卡；
//   · 缩略体飞向待选卡：360ms；
//   · reduced-motion：关闭飞行/缩放长动画，用淡入与即时位置变化保留信息。
//
// 本模块只做几何与 DOM 动画，不持有任何业务状态。

import { docOf, el, rectOf, nextFrame, setVar, timeout } from './dom.js';

/** PRD §4.2 的动画常量（唯一来源，测试直接断言）。 */
export const ANIM = Object.freeze({
  openMs: 320,
  easing: 'cubic-bezier(.22,1,.36,1)',
  textDelayMs: 120,
  closeMs: 260,
  flightMs: 360,
});

export const REDUCED_OPEN_MS = 1;
export const REDUCED_TEXT_DELAY_MS = 0;

/**
 * 动效配置（纯函数）。
 * @param {boolean} prefersReduce
 * @returns {{reduce:boolean, openMs:number, textDelayMs:number, closeMs:number, flightMs:number, easing:string}}
 */
export function resolveMotion(prefersReduce) {
  if (!prefersReduce) {
    return {
      reduce: false,
      openMs: ANIM.openMs,
      textDelayMs: ANIM.textDelayMs,
      closeMs: ANIM.closeMs,
      flightMs: ANIM.flightMs,
      easing: ANIM.easing,
    };
  }
  // 即时位置变化 + 淡入：时长归零，但文字延迟也归零（否则会白等 120ms）
  return {
    reduce: true,
    openMs: 0,
    textDelayMs: 0,
    closeMs: 0,
    flightMs: 0,
    easing: 'linear',
  };
}

let motionQuery = null;
function queryReduce() {
  try {
    if (typeof globalThis.matchMedia !== 'function') return false;
    if (!motionQuery) motionQuery = globalThis.matchMedia('(prefers-reduced-motion: reduce)');
    return Boolean(motionQuery.matches);
  } catch {
    return false;
  }
}

/** 当前环境的动效配置（浏览器里读 prefers-reduced-motion）。 */
export function currentMotion() {
  return resolveMotion(queryReduce());
}

/**
 * 从 fromRect 过渡到 toRect 的 transform（纯函数，便于断言）。
 * 用 scale + translate 而不是改 width/height，避免布局抖动。
 */
export function rectTransform(from, to) {
  const fw = Math.max(1, Number(from?.w ?? from?.width) || 0);
  const fh = Math.max(1, Number(from?.h ?? from?.height) || 0);
  const tw = Math.max(1, Number(to?.w ?? to?.width) || 0);
  const th = Math.max(1, Number(to?.h ?? to?.height) || 0);
  const fx = Number(from?.x ?? from?.left) || 0;
  const fy = Number(from?.y ?? from?.top) || 0;
  const tx = Number(to?.x ?? to?.left) || 0;
  const ty = Number(to?.y ?? to?.top) || 0;
  return {
    scaleX: tw / fw,
    scaleY: th / fh,
    dx: tx - fx,
    dy: ty - fy,
    width: fw,
    height: fh,
  };
}

/** 有意义的矩形（宽高都 > 0）。全零说明没有布局信息，不能据此飞行动画。 */
export function rectUsable(r) {
  if (!r) return false;
  const w = Number(r.w ?? r.width) || 0;
  const h = Number(r.h ?? r.height) || 0;
  return w > 1 && h > 1;
}

/**
 * 打开详情用的「预览飞入」。
 * 在 overlay 上放一个绝对定位的 img（卡片缩略图），从卡片矩形过渡到详情预览矩形；
 * 过渡结束后调用 onArrive，由调用方把真正的 3D 预览显示出来。
 *
 * @param {object} a
 * @param {Element} a.host      定位容器（弹窗面板；必须 position:relative）
 * @param {{url?:string}} a.from 起始矩形（视口坐标）
 * @param {{x,y,w,h}} a.to     目标矩形（视口坐标）
 * @param {string} [a.image]    卡片缩略图 url；没有时用一个中性矩形占位
 * @param {object} [a.motion]   resolveMotion 的结果
 * @returns {Promise<void>}
 */
export async function flyOpen({ host, from, to, image = '', motion = currentMotion(), onStart = null }) {
  const doc = docOf(host);
  const hostRect = rectOf(host);
  const usable = rectUsable(from) && rectUsable(to);
  if (!usable || motion.reduce || !doc || !host) {
    onStart?.();
    if (motion.reduce) await fadeIn(host, motion);
    return;
  }
  const relFrom = toLocal(from, hostRect);
  const relTo = toLocal(to, hostRect);
  const t = rectTransform(relFrom, relTo);

  // 飞行体类名必须与卡片里的 .wb-lib-ghost（轮廓占位）区分开：那个类带 position:static
  // + aspect-ratio + 64% 宽，同名会让飞行体被排进弹窗内容流，起终点各偏 400px 级
  //（子代理 B 实测 432.5px）。飞行体用 .wb-fly-ghost（position:absolute）。
  const ghost = el(doc, 'div', { class: 'wb-fly-ghost', 'aria-hidden': 'true' });
  if (image) ghost.style.backgroundImage = `url("${image}")`;
  setVar(ghost, 'width', `${t.width}px`);
  setVar(ghost, 'height', `${t.height}px`);
  setVar(ghost, 'left', `${relFrom.x}px`);
  setVar(ghost, 'top', `${relFrom.y}px`);
  setVar(ghost, 'transform-origin', '0 0');
  setVar(ghost, 'transition', `transform ${motion.openMs}ms ${motion.easing}, opacity ${motion.openMs}ms ${motion.easing}`);
  host.append(ghost);
  onStart?.();
  // 下一帧再启动，保证初始状态先绘制（否则浏览器合并成一次跳变）
  await nextFrameP();
  setVar(ghost, 'transform', `translate(${t.dx}px, ${t.dy}px) scale(${t.scaleX}, ${t.scaleY})`);
  await timeout(motion.openMs);
  ghost.remove();
}

/** 详情 → 卡片的回退动画（260ms）。原卡不可见时退化为淡出（由调用方决定是否调用本函数）。 */
export async function flyBack({ host, from, to, image = '', motion = currentMotion() }) {
  const doc = docOf(host);
  const usable = rectUsable(from) && rectUsable(to);
  if (!usable || motion.reduce) {
    if (motion.reduce) await fadeOut(host, motion);
    return;
  }
  const hostRect = rectOf(host);
  const relFrom = toLocal(from, hostRect);
  const relTo = toLocal(to, hostRect);
  const t = rectTransform(relTo, relFrom); // 从详情矩形缩回卡片矩形

  const ghost = el(doc, 'div', { class: 'wb-fly-ghost', 'aria-hidden': 'true' });
  if (image) ghost.style.backgroundImage = `url("${image}")`;
  setVar(ghost, 'width', `${t.width}px`);
  setVar(ghost, 'height', `${t.height}px`);
  setVar(ghost, 'left', `${relTo.x}px`);
  setVar(ghost, 'top', `${relTo.y}px`);
  setVar(ghost, 'transform-origin', '0 0');
  host.append(ghost);
  await nextFrameP();
  setVar(ghost, 'transition', `transform ${motion.closeMs}ms ${motion.easing}, opacity ${motion.closeMs}ms ${motion.easing}`);
  setVar(ghost, 'transform', `translate(${t.dx}px, ${t.dy}px) scale(${t.scaleX}, ${t.scaleY})`);
  setVar(ghost, 'opacity', '0.9');
  await timeout(motion.closeMs);
  ghost.remove();
}

function toLocal(r, hostRect) {
  return {
    x: (Number(r.x ?? r.left) || 0) - hostRect.x,
    y: (Number(r.y ?? r.top) || 0) - hostRect.y,
    w: Number(r.w ?? r.width) || 0,
    h: Number(r.h ?? r.height) || 0,
  };
}

function nextFrameP() {
  return new Promise((resolve) => nextFrame(() => resolve()));
}

async function fadeIn(host, motion) {
  if (!host) return;
  setVar(host, 'opacity', '0');
  await nextFrameP();
  setVar(host, 'transition', `opacity ${motion.openMs}ms linear`);
  setVar(host, 'opacity', '1');
  await timeout(Math.max(motion.openMs, 1));
  setVar(host, 'transition', '');
}

async function fadeOut(host, motion) {
  if (!host) return;
  setVar(host, 'transition', `opacity ${Math.max(1, motion.closeMs)}ms linear`);
  setVar(host, 'opacity', '0');
  await timeout(Math.max(motion.closeMs, 1));
  setVar(host, 'transition', '');
  setVar(host, 'opacity', '1');
}

/**
 * 缩略体飞向目标（PRD §4.2：360ms，卡片数量更新）。
 * 起点是详情预览区里零件的位置；终点由调用方给出（可见的待选卡 / 「已选 N」托盘）。
 *
 * @param {object} a
 * @param {Document|Element} a.doc
 * @param {{x,y,w,h}} a.from  视口坐标
 * @param {{x,y,w,h}} a.to    视口坐标
 * @param {string} [a.image]
 * @param {object} [a.motion]
 * @param {number} [a.size]  起始缩略体边长
 */
export async function flyToTray({ doc: d, from, to, image = '', motion = currentMotion(), size = 56, arc = 48 }) {
  const doc = d || globalThis.document;
  if (!doc || !doc.body) return false;
  if (motion.reduce || !rectUsable(from) || !rectUsable(to)) {
    // reduced-motion 或没有布局信息：不做飞行，返回 false 让调用方用即时高亮反馈
    return false;
  }
  const ghost = el(doc, 'div', { class: 'wb-lib-fly', 'aria-hidden': 'true' });
  if (image) ghost.style.backgroundImage = `url("${image}")`;
  const w = Math.max(24, Math.min(size, from.w || size));
  const h = Math.max(24, Math.min(size, from.h || size));
  const fx = from.x + (from.w - w) / 2;
  const fy = from.y + (from.h - h) / 2;
  const tx = to.x + (to.w - w) / 2;
  const ty = to.y + (to.h - h) / 2;
  setVar(ghost, 'width', `${w}px`);
  setVar(ghost, 'height', `${h}px`);
  setVar(ghost, 'left', `${fx}px`);
  setVar(ghost, 'top', `${fy}px`);
  setVar(ghost, 'transition', `transform ${motion.flightMs}ms ${motion.easing}, opacity ${motion.flightMs}ms linear`);
  doc.body.append(ghost);
  await nextFrameP();
  // 轻微上抛再做直线：只做视觉提示，不暗示零部件真实路径
  setVar(ghost, 'transform', `translate(${(tx - fx) * 0.5}px, ${(ty - fy) * 0.5 - arc}px) scale(.86)`);
  await timeout(Math.round(motion.flightMs * 0.45));
  setVar(ghost, 'transform', `translate(${tx - fx}px, ${ty - fy}px) scale(.34)`);
  setVar(ghost, 'opacity', '0.4');
  await timeout(Math.round(motion.flightMs * 0.55));
  ghost.remove();
  return true;
}

/**
 * 「已选 N」托盘（弹窗打开时待选条被遮住，动画终点必须可见）。
 * 固定显示在弹窗右下角；关闭弹窗时由主会话把数量映射回待选条（本模块只负责显示与回传）。
 */
export function createPickedTray({ mount, onOpenTray = null }) {
  const doc = docOf(mount);
  let count = 0;
  const root = el(doc, 'div', {
    class: 'wb-lib-picked',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  });
  const btn = el(doc, 'button', {
    type: 'button',
    class: 'wb-lib-picked-btn',
    onclick: () => onOpenTray?.(),
  });
  root.append(btn);
  mount.append(root);
  let hideTimer = null;

  function paint() {
    btn.textContent = `已选 ${count}`;
    btn.setAttribute('aria-label', `已选 ${count} 种零件，打开待选区`);
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    if (!count) { root.setAttribute('hidden', ''); return; }
    root.removeAttribute('hidden');
    hideTimer = setTimeout(() => { root.setAttribute('hidden', ''); }, 2600);
  }

  return {
    el: root,
    button: btn,
    bump(delta = 1) { count = Math.max(0, count + delta); paint(); return count; },
    set(n) { count = Math.max(0, Number(n) || 0); paint(); return count; },
    get count() { return count; },
    rect() { return rectOf(btn); },
    flash() {
      root.classList.remove('is-bump');
      void root.offsetWidth;
      root.classList.add('is-bump');
    },
    dispose() { if (hideTimer) clearTimeout(hideTimer); root.remove(); },
  };
}
