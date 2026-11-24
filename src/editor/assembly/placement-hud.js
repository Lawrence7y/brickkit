// 放置操作条（PRD §5.2）。底部居中，只在 placement.state === 'placing-preview' 时出现。
//
// 这里只**展示**状态机快照并转发按钮意图；所有求解/校验/提交都调用 placement.*，
// 不在 UI 层重算候选，也不做假吸附兜底。
//
// 四种候选状态与文案：合法 → messageOf 之外的肯定文案；占用/冲突/不支持 → 一律 messageOf(code)，
// 由 contracts.js 给出唯一中文说法（PRD §5.2「提示具体对象」）。

import { ERROR_CODES, PLACEMENT_STATES, messageOf } from '../contracts.js';
import { el, clear, setHidden } from './dom.js';
import { icon } from './icons.js';

/** 动画常量（PRD §5.2：取件 160ms / 候选预览 80ms / 确认扣合 120ms）。 */
export const TRAY_LIFT_MS = 160;
export const CANDIDATE_SNAP_MS = 80;
export const CONFIRM_SNAP_MS = 120;

export const ANIM = Object.freeze({
  trayLiftMs: TRAY_LIFT_MS,
  candidateSnapMs: CANDIDATE_SNAP_MS,
  confirmSnapMs: CONFIRM_SNAP_MS,
});

export const VALIDITY = Object.freeze({
  ok: 'ok',
  occupied: 'occupied',
  collision: 'collision',
  unsupported: 'unsupported',
});

const ERROR_TO_VALIDITY = {
  [ERROR_CODES.interfaceOccupied]: VALIDITY.occupied,
  [ERROR_CODES.collision]: VALIDITY.collision,
  [ERROR_CODES.unsupportedConnector]: VALIDITY.unsupported,
  [ERROR_CODES.missingAsset]: VALIDITY.unsupported,
  [ERROR_CODES.interfaceMismatch]: VALIDITY.unsupported,
};

/**
 * 当前候选的有效性。快照来自 placement.snapshot()。
 * 有候选 + 无错误 → ok；有错误按 code 归类；无候选按 noSolutionReason 归类。
 * 未在预览中返回 null。
 */
export function candidateValidityOf(snapshot = {}) {
  if (snapshot.state !== PLACEMENT_STATES.placingPreview) return null;
  const cands = snapshot.candidates || [];
  const errs = snapshot.errors || [];
  if (cands.length) {
    if (!errs.length) return VALIDITY.ok;
    const mapped = errs.map((e) => ERROR_TO_VALIDITY[e?.code]).find(Boolean);
    return mapped || VALIDITY.ok;
  }
  const reason = snapshot.noSolutionReason;
  if (reason === 'occupied') return VALIDITY.occupied;
  if (reason === 'collision') return VALIDITY.collision;
  if (reason === 'unsupported-connector' || reason === 'missing-asset') return VALIDITY.unsupported;
  return null;
}

/**
 * 状态 → 中文。**逐字取自 messageOf**（唯一文案来源），不在这里自造第二套说法。
 * @param {string|null} validity
 * @param {object} ctx { part?: 具体零件/实例 }
 */
export function candidateStatusText(validity, ctx = {}) {
  switch (validity) {
    case VALIDITY.ok:
      return '接口匹配，可放置';
    case VALIDITY.occupied:
      return messageOf(ERROR_CODES.interfaceOccupied);
    case VALIDITY.collision:
      return messageOf(ERROR_CODES.collision, { part: ctx.part });
    case VALIDITY.unsupported:
      return messageOf(ERROR_CODES.unsupportedConnector);
    default:
      return '';
  }
}

/** 具体对象（PRD §5.2「提示具体对象」）：占用者 / 被撞件。没有就返回 ''。 */
export function candidateStatusDetail(validity, ctx = {}) {
  if (!ctx.part) return '';
  if (validity === VALIDITY.occupied) return `占用者 ${ctx.part}`;
  if (validity === VALIDITY.collision) return `对方 ${ctx.part}`;
  return '';
}

/** 从错误对象里取「具体对象」：冲突取对方实例，占用取占用者。 */
function objectOfError(err) {
  if (!err) return { part: undefined };
  const parts = Array.isArray(err.parts) ? err.parts : [];
  if (err.code === ERROR_CODES.collision) return { part: parts[1] || parts[0] };
  if (err.code === ERROR_CODES.interfaceOccupied) return { part: parts[0] };
  return { part: undefined };
}

/** 「接口 2 / 5（共 12 处）」；没有候选返回 ''。 */
export function candidateCounterText(snapshot = {}) {
  const cands = snapshot.candidates || [];
  if (!cands.length) return '';
  const active = Math.min((snapshot.activeIndex ?? 0) + 1, cands.length);
  const win = cands.length;
  const total = Number.isFinite(snapshot.total) && snapshot.total > 0 ? snapshot.total : win;
  const off = snapshot.offset || 0;
  const ordinal = Math.min(off + active, total);
  return total > win
    ? `接口 ${ordinal} / ${win}（共 ${total} 处）`
    : `接口 ${active} / ${win}`;
}

/**
 * 渐进枚举的进度文案（真实读数，不是装饰动画）。
 *
 * 数据来源是 placement 快照里的 `progress`（由 placement-state 每批写一次）：
 *   { scanned, found, done, elapsedMs, batches, maxBatchMs }
 * 分三种情形，因为用户能做的动作完全不同：
 *   · 还在算且已有候选 → 可以立刻操作，同时告知还在补全；
 *   · 还在算且一个候选都没有 → 明确说"正在计算"，而不是显示"没有合法候选"（那会让人以为真的放不进）；
 *   · 已算完 → 不显示（HUD 上有正常候选计数）。
 */
export function scanProgressText(snapshot = {}) {
  const p = snapshot.progress;
  if (!p || p.done) return '';
  const scanned = Number(p.scanned) || 0;
  const found = Number(p.found) || 0;
  if (!found) return `正在计算可用接口…（已检查 ${scanned} 处）`;
  return `已找到 ${found} 处，继续检查中…（已检查 ${scanned} 处）`;
}

function parentTextOf(snapshot = {}) {
  const cand = (snapshot.candidates || [])[snapshot.activeIndex ?? 0];
  if (!cand) return '';
  if (cand.root) return '空模型：这一件将作为主体根件';
  const part = cand.parentPartId || '';
  return part ? `父件 ${part}（${cand.parentNodeId || ''}）` : '';
}

/**
 * HUD 的完整视图模型（纯函数，可测）。DOM 只负责按这个结构铺文字与禁用态。
 */
export function renderHudModel(snapshot = {}, opts = {}) {
  const placing = snapshot.state === PLACEMENT_STATES.placingPreview;
  const cands = snapshot.candidates || [];
  const validity = candidateValidityOf(snapshot);
  const err = (snapshot.errors || [])[0] || null;
  const hit = objectOfError(err);
  const statusText = validity
    ? candidateStatusText(validity, { part: hit.part })
    : (err ? messageOf(err.code || ERROR_CODES.noCandidate) : '');
  const statusDetail = candidateStatusDetail(validity, { part: hit.part });
  const scanText = scanProgressText(snapshot);
  const isScanning = Boolean(snapshot.scanning || (snapshot.progress && !snapshot.progress.done));
  /**
   * 无解文案：**扫描未完成时不能说「没有合法候选」**。
   * 分批求解下"这一批没找到"不等于全集没有；提前报无解会误导用户放弃合法位置。
   */
  const noSolutionText = (!cands.length && !isScanning)
    ? (opts.noSolutionDetail || snapshot.noSolutionDetail || '当前模型表面暂无空位 · 移到地面网格单击即可放置（R 旋转）')
    : '';
  return {
    visible: placing,
    state: snapshot.state,
    partId: snapshot.partId || '',
    partLabel: opts.partLabel || snapshot.partId || '',
    counter: candidateCounterText(snapshot),
    parent: parentTextOf(snapshot),
    validity,
    statusText,
    scanText,
    scanning: isScanning,
    // 具体对象单独一行，保证 messageOf 原文不被改写（PRD §5.2）
    statusDetail,
    // 无候选时显示引擎原文；绝不显示成成功
    noSolutionText,
    showLooseNote: Boolean(snapshot.loose),
    looseNote: '未连接，不计为装配完成',
    continuous: Boolean(snapshot.continuous),
    // 有候选就可以点确认：状态机会**重新复核**占用/碰撞，候选过期会重新求解并报错。
    // 这里不因为上一次复核失败就永久禁用，否则用户移动了父件后无法重试。
    canConfirm: placing && Boolean(cands.length),
    canCycle: placing && (snapshot.total || cands.length) > 1,
    canRotate: placing,
    canCancel: placing,
    canLoose: placing,
  };
}

/**
 * 创建放置 HUD。
 * @param {object} opts {
 *   mount, events, placement, catalogIndex,
 *   getLooseAt?,                // () => [x, y, z] | null  暂放落点（主会话按指针算）
 * }
 */
export function createPlacementHud({ mount, events, placement, catalogIndex, getLooseAt }) {
  const doc = mount.ownerDocument;
  let snapshot = placement.snapshot ? placement.snapshot() : { state: PLACEMENT_STATES.idle };
  let detail = '';

  const root = el(doc, 'div', {
    class: 'wb-asm-hud wb-asm-card',
    hidden: true,
    role: 'group',
    'aria-label': '放置操作',
  });

  const head = el(doc, 'div', { class: 'wb-asm-hud-head' });
  const title = el(doc, 'div', { class: 'wb-asm-hud-title' });
  const counter = el(doc, 'span', { class: 'wb-asm-hud-counter' });
  const parent = el(doc, 'span', { class: 'wb-asm-hud-parent' });
  const status = el(doc, 'div', { class: 'wb-asm-hud-status', role: 'status', 'aria-live': 'polite' });
  head.append(title, counter, parent);

  const noSolution = el(doc, 'p', { class: 'wb-asm-hud-nosolution' });

  const mkBtn = (label, opts2 = {}) => {
    const btn = el(doc, 'button', {
      type: 'button',
      class: `wb-asm-btn ${opts2.primary ? 'wb-asm-btn--primary' : ''}`.trim(),
      'aria-label': opts2.ariaLabel || label,
    });
    if (opts2.icon) btn.append(icon(doc, opts2.icon, 18));
    btn.append(el(doc, 'span', { text: label }));
    if (opts2.key) btn.append(el(doc, 'kbd', { class: 'wb-asm-kbd', text: opts2.key, 'aria-hidden': 'true' }));
    return btn;
  };

  const btnConfirm = mkBtn('确认放置', { primary: true, key: 'Enter', icon: 'ok' });
  const btnCycle = mkBtn('切换接口', { key: 'Tab', icon: 'connector' });
  const btnRotate = mkBtn('旋转', { key: 'R', icon: 'rotate' });
  const btnCancel = mkBtn('取消', { key: 'Esc', icon: 'close' });
  const btnLoose = mkBtn('暂放工作台', { icon: 'loose' });

  const contLabel = el(doc, 'label', { class: 'wb-asm-hud-cont' });
  const contBox = el(doc, 'input', { type: 'checkbox', 'aria-label': '连续添加' });
  contLabel.append(contBox, el(doc, 'span', { text: '连续添加' }));

  const actions = el(doc, 'div', { class: 'wb-asm-hud-actions' },
    [btnConfirm, btnCycle, btnRotate, btnCancel, btnLoose, contLabel]);

  const looseNote = el(doc, 'p', { class: 'wb-asm-hud-loose' });

  root.append(head, status, noSolution, actions, looseNote);
  mount.append(root);

  // ── 交互：只转发状态机意图
  btnConfirm.addEventListener('click', () => placement.commit());
  btnCycle.addEventListener('click', () => placement.nextCandidate(1));
  btnRotate.addEventListener('click', () => placement.cycleOrientation());
  btnCancel.addEventListener('click', () => placement.cancel());
  btnLoose.addEventListener('click', () => {
    // 暂放位置：无候选时走 placeOnGround 确保自动挑空地落地不被原点撞卡死；
    // 有候选且有鼠标指针落点时走 commitLoose 暂放。「未连接，不计为装配完成」由状态机负责 toast。
    const at = getLooseAt ? getLooseAt() : null;
    if (!(snapshot.candidates || []).length) {
      placement.placeOnGround(at ? { at } : {});
    } else if (at) {
      placement.commitLoose({ at });
    } else {
      placement.commitLoose();
    }
  });
  contBox.addEventListener('change', () => placement.setContinuous(contBox.checked));

  const off = events.on('placement:changed', (p) => {
    snapshot = p || placement.snapshot();
    detail = p?.noSolutionDetail || '';
    paint();
  });

  function paint() {
    const vm = renderHudModel(snapshot, {
      noSolutionDetail: detail,
      partLabel: partNameOf(snapshot.partId),
    });
    setHidden(root, !vm.visible);
    if (!vm.visible) return;

    clear(title);
    title.append(icon(doc, 'connector', 18), el(doc, 'strong', { text: vm.partLabel ? `放置 ${vm.partLabel}` : '放置零件' }));
    counter.textContent = vm.counter;
    parent.textContent = vm.parent;

    status.className = `wb-asm-hud-status ${vm.validity ? `is-${vm.validity}` : 'is-none'}`;
    clear(status);
    if (vm.validity) {
      status.append(icon(doc, iconForValidity(vm.validity), 18), el(doc, 'span', { text: vm.statusText }));
      if (vm.statusDetail) status.append(el(doc, 'span', { class: 'wb-asm-hud-detail', text: `· ${vm.statusDetail}` }));
    } else if (!vm.noSolutionText) {
      // 扫描未完成时这里显示真实进度（"...已检查 N 处"），用接口图标而不是误导性的 unsupported 图标
      status.append(icon(doc, 'connector', 18), el(doc, 'span', { text: vm.scanText || '正在等待合法候选' }));
    }

    noSolution.textContent = vm.noSolutionText;
    setHidden(noSolution, !vm.noSolutionText);
    // 已有候选但仍在扫描：单独一行说明"还在补全"，避免用户以为只有这么几个位置
    if (vm.scanText && vm.validity) {
      noSolution.textContent = vm.scanText;
      setHidden(noSolution, false);
    }

    btnConfirm.disabled = !vm.canConfirm;
    btnCycle.disabled = !vm.canCycle;
    btnRotate.disabled = !vm.canRotate;
    btnCancel.disabled = !vm.canCancel;
    btnLoose.disabled = !vm.canLoose;
    btnLoose.classList.toggle('wb-asm-btn--primary', Boolean(vm.visible && !vm.canConfirm && !vm.scanning));
    contBox.checked = vm.continuous;
    looseNote.textContent = vm.showLooseNote ? vm.looseNote : '';
    setHidden(looseNote, !vm.showLooseNote);
  }

  function partNameOf(partId) {
    if (!partId) return '';
    const entry = catalogIndex?.getDetail?.(partId)?.entry;
    return entry ? `${entry.nameZh || entry.name || partId}（${partId}）` : partId;
  }

  paint();

  return {
    render() { snapshot = placement.snapshot ? placement.snapshot() : snapshot; paint(); },
    /** 主会话可注入界面外的「无解原因」原文（例如拖拽释放后） */
    setNoSolutionDetail(text) { detail = text || ''; paint(); },
    get element() { return root; },
    dispose() { off(); root.remove(); },
  };
}

function iconForValidity(v) {
  if (v === VALIDITY.ok) return 'ok';
  if (v === VALIDITY.occupied) return 'occupied';
  if (v === VALIDITY.collision) return 'collision';
  return 'unsupported';
}
