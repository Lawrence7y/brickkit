// 试玩与关节（PRD §7）。只做「模式框架 + 固定组件跟随」这一阶段：
//   · 每个关节显示固定端 / 活动端 / 将随动的 N 件 / 轴 / 范围 / 当前值 / 名称；
//   · 拖动只在允许自由度内，滑块同步；到范围限位停止；
//   · engine.getJointMotion(id).supported === false → 锁定操作并显示 reason 原文（不许任意旋转代替）；
//   · 常驻说明「几何近似检查，未代替实物验证」；
//   · 「保存当前姿态」「展开」「收起」只在存在明确姿态预设时启用。
//
// 本模块不生成位姿、不推导转轴：所有轴/范围/支持性来自 engine.getJointMotion；
// 「哪一端固定」由 engine.getRigidComponent 的刚体组件与主体组件比对得出，比对不出就标待确认。

import { el, clear, setHidden } from './dom.js';
import { jointTypeZh } from './inspector.js';
import { discoverMechanisms } from '../../core/module-mech-edit.js';
import { cat as defaultViewerCat } from '../../viewer/geom.js';

export const JOINT_APPROX_NOTE = '几何近似检查，未代替实物验证';

/**
 * 基于连接器拓扑与扫掠净空，自动诊断当前模型的铰接轴候选、行程范围与刚性锁死点。
 */
export function discoverModelJointDiagnostics(model, catalog = defaultViewerCat, { partIds = null, module = null, range = [-90, 90] } = {}) {
  if (!model || !Array.isArray(model.parts)) {
    return { ok: false, error: '模型为空', connectorsCount: 0, hingeAxes: [], rigidLocks: [], removableClearance: null };
  }
  const spec = {
    range,
    ...(Array.isArray(partIds) && partIds.length ? { partIds } : {}),
    ...(module ? { module } : {}),
  };
  const raw = discoverMechanisms(model, catalog, spec);
  if (!raw?.ok) {
    return { ok: false, error: raw?.error || '诊断失败', connectorsCount: 0, hingeAxes: [], rigidLocks: [], removableClearance: null };
  }
  const cands = raw.mode === 'targeted' ? [raw] : (raw.candidates || []);
  const hingeAxes = [];
  const rigidLocks = [];
  let connectorsCount = 0;
  let removableClearance = null;
  for (const c of cands) {
    for (const h of c.hingeAxes || []) {
      hingeAxes.push({ ...h, module: c.module || null, targetParts: c.targetParts || [] });
      connectorsCount += Array.isArray(h.connectors) ? h.connectors.length : 0;
    }
    for (const rl of c.rigidLocks || []) {
      rigidLocks.push({ ...rl, module: c.module || null });
    }
    if (!removableClearance && c.removableClearance) {
      removableClearance = c.removableClearance;
    }
  }
  return {
    ok: true,
    mode: raw.mode,
    connectorsCount,
    hingeAxes,
    rigidLocks,
    removableClearance,
    candidates: cands,
  };
}

const AXIS_LABEL = { x: 'X 轴', y: 'Y 轴', z: 'Z 轴' };

/**
 * 关节单位：转动用「度」，滑动用「格」。未知类型不猜，写「未确认」。
 */
export function jointUnitOf(type) {
  if (type === 'hinge') return '度';
  if (type === 'slide') return '格';
  return '';
}

/** 轴向量 → 可读文字。零向量/缺失返回「未定义」。 */
export function axisLabelOf(axis) {
  if (!Array.isArray(axis) || axis.length !== 3) return '未定义';
  const [x, y, z] = axis;
  if (![x, y, z].every((v) => Number.isFinite(v))) return '未定义';
  if (![x, y, z].some((v) => Math.abs(v) > 1e-9)) return '未定义';
  const named = [['x', x], ['y', y], ['z', z]].filter(([, v]) => Math.abs(v) > 1e-9);
  if (named.length === 1) {
    const [k, v] = named[0];
    return `${v > 0 ? '+' : '-'}${AXIS_LABEL[k]}`;
  }
  return `(${x}, ${y}, ${z})`;
}

export function rangeLabelOf(range, type) {
  // removable 的 0..1 不是物理行程，是「在位 / 移开」两态：写成「0 – 1」会让人以为可以慢慢抬起。
  if (type === 'removable') return '在位 / 移开';
  if (!Array.isArray(range) || range.length !== 2) return '待确认';
  const unit = jointUnitOf(type);
  return `${range[0]} – ${range[1]}${unit}`;
}

/** 当前值的可读文案：removable 用词语，其余用「数值 + 单位」。 */
export function jointValueLabel(value, type) {
  if (type === 'removable') {
    if (!Number.isFinite(value)) return '待确认';
    if (value >= 1) return '移开';
    if (value <= 0) return '在位';
    return '移动中';
  }
  return `${value}${jointUnitOf(type)}`;
}

/**
 * 零件 id 列表的可读文案。
 *
 * 面板里曾经把固定端 61 个 id 全部平铺，内容高度 1150px、可视区只有 586px，
 * 于是「屋顶」那张卡片的滑块被挤到视口外——用户以为屋顶推不动，其实是根本够不着。
 * PRD 要的是「固定端 / 活动端 / 将随动的 N 件」，不是逐件清单：
 * 这里只留前几个做辨识，完整列表放进 title（悬停可见）与数组字段（测试/属性面板用）。
 */
export function idListLabel(ids, { max = 3, empty = '—' } = {}) {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return empty;
  if (list.length <= max + 1) return `${list.length} 件（${list.join('、')}）`;
  return `${list.length} 件（${list.slice(0, max).join('、')}…）`;
}

/** 完整 id 列表（title 用）：不截断，但读屏器也只在悬停时读。 */
export const idListTitle = (ids) => (Array.isArray(ids) && ids.length ? ids.join('、') : '');

/**
 * 姿态预设：只有模型里**显式**声明才算（不按默认值伪造）。
 * 支持 model.presets = [{ id, label, joints:{jointId:value} }] 或 mech.presets。
 */
export function presetsOf(model = {}) {
  const list = [];
  for (const p of model.presets || []) {
    if (p && p.joints && typeof p.joints === 'object') list.push({ id: String(p.id || p.label || list.length), label: p.label || p.id || '预设', joints: p.joints });
  }
  for (const mech of model.mechanisms || []) {
    for (const p of mech.presets || []) {
      if (p && p.joints && typeof p.joints === 'object') list.push({ id: `${mech.id}/${p.id || p.label}`, label: `${mech.label || mech.id}：${p.label || p.id}`, joints: p.joints });
    }
  }
  return list;
}

/**
 * 刚体组件分析：固定端 / 活动端 / 随动件全部来自引擎的 `getRigidComponent`，
 * 这里只做集合运算，不重算连接。
 *
 * 关键口径（旧实现错在这里）：`mechanisms[].parts` 通常只列**活动端**。
 * 例如 `workbench-fold` 的 fold 只有 ["p003"]，静止的把柄 p002 不在 parts 里。
 * 旧实现把「mech.parts 的刚体组件去重」当作两端判定，于是只有 1 组 →
 * 永远报「关节两端仍在同一固定组件里」，面板上固定端/活动端/将随动全是「待确认」。
 *
 * 现在的判据：
 *   ① 活动端 = `mech.parts` 各自刚体组件的并集（**排除**落到主体组件里的部分，
 *      那说明这个「动件」其实被固定在主体上，属于模型缺陷，下面会单独报）；
 *   ② 固定端 = 活动端之外、且**与主体连通**的刚体组件里的零件（全部列出）；
 *   ③ 两端都必须存在；两端都为空的判别用明确原因说明，不猜。
 */
function sideAnalysis({ engine, model, mech, mainIds }) {
  const parts = (mech.parts || []).filter(Boolean);
  if (!parts.length) return { ok: false, reason: '关节没有声明活动零件', fixed: [], moving: [], follow: [] };

  // 活动端：把每个声明动件的刚体组件并起来
  const movingSet = new Set();
  const comps = [];
  for (const id of parts) {
    let comp = null;
    try { comp = engine.getRigidComponent ? engine.getRigidComponent(id, model) : null; } catch { comp = null; }
    if (!comp || !comp.ok || !comp.ids.length) {
      return { ok: false, reason: '无法求出该关节的刚体组件', fixed: [], moving: [], follow: [] };
    }
    comps.push(comp);
    for (const x of comp.ids) movingSet.add(x);
  }

  // 活动端不能包含主体：否则这个「动件」被固定死在主体上（多固定路径）
  const movingTouchesMain = [...movingSet].some((id) => mainIds.has(id));
  if (movingTouchesMain) {
    return {
      ok: false,
      reason: '活动端与主体仍固定在一起（多固定路径），无法区分固定端与活动端',
      fixed: [], moving: [], follow: [],
    };
  }

  // 固定端：模型里所有「不在活动端、且属于主体刚体」的零件
  const fixed = (model.parts || [])
    .map((p) => p.id)
    .filter((id) => !movingSet.has(id))
    .filter((id) => {
      try { const c = engine.getRigidComponent(id, model); return c && c.ok && c.ids.some((x) => mainIds.has(x)); } catch { return false; }
    });

  if (!fixed.length) {
    return { ok: false, reason: '找不到与主体相连的固定端（该关节像是悬空的）', fixed: [], moving: [], follow: [] };
  }

  return {
    ok: true,
    reason: '',
    fixed,
    moving: parts,
    follow: [...movingSet],
  };
}

/**
 * 关节面板视图模型（纯函数）。DOM 只按它铺内容。
 *
 * @param {object} arg { engine, model, jointState }
 */
export function renderJointPanelModel({ engine = null, model = {}, jointState = {} } = {}) {
  const mechs = Array.isArray(model?.mechanisms) ? model.mechanisms : [];
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const mainIds = mainComponentIds({ engine, model, parts });
  const presets = presetsOf(model);
  const joints = mechs.map((mech) => {
    let motion = null;
    try { motion = engine?.getJointMotion ? engine.getJointMotion(mech.id, model) : null; } catch { motion = null; }
    const supported = Boolean(motion && motion.supported);
    const type = motion?.type || mech.type || null;
    const range = Array.isArray(motion?.range) ? motion.range : (Array.isArray(mech.range) ? mech.range : null);
    const rawCurrent = Number.isFinite(jointState?.[mech.id])
      ? jointState[mech.id]
      : (Number.isFinite(motion?.current) ? motion.current : (mech.default ?? (range ? range[0] : 0)));
    const current = clamp(rawCurrent, range);
    const side = supported ? sideAnalysis({ engine, model, mech, mainIds }) : { ok: false, reason: '', fixed: [], moving: [], follow: [] };
    return {
      id: mech.id,
      name: mech.label || mech.id,
      type,
      typeLabel: jointTypeZh(type),
      unit: jointUnitOf(type),
      axis: axisLabelOf(motion?.axis ?? mech.axis),
      range,
      rangeLabel: rangeLabelOf(range, type),
      rangeConfirmed: Boolean(range && range[1] > range[0]),
      current,
      currentLabel: jointValueLabel(current, type),
      supported,
      // supported:false → 锁定 + reason 原文（引擎给什么就显示什么，不改写）
      disabled: !supported,
      reason: supported ? '' : (motion?.reason || '引擎没有给出该关节的运动信息'),
      fixedEnd: side.fixed,
      movingEnd: side.moving,
      followIds: side.follow,
      followCount: side.follow.length,
      sidesKnown: side.ok,
      sidesReason: side.reason,
      // 只有明确预设才能保存/展开
      presets: presets.filter((p) => p.joints && Object.prototype.hasOwnProperty.call(p.joints, mech.id)),
    };
  });
  return {
    joints,
    presets,
    hasPresets: presets.length > 0,
    approxNote: JOINT_APPROX_NOTE,
    total: joints.length,
    supportedCount: joints.filter((j) => j.supported).length,
    empty: joints.length === 0,
  };
}

function clamp(v, range) {
  if (!range) return v;
  const [lo, hi] = range;
  if (Number.isFinite(lo) && v < lo) return lo;
  if (Number.isFinite(hi) && v > hi) return hi;
  return v;
}

/** 主体组件：从最先生成的零件出发求刚体组件（由 engine 计算）。 */
function mainComponentIds({ engine, model, parts }) {
  if (!engine || !parts.length) return new Set();
  const first = parts.slice().sort((a, b) => (a.step ?? 1) - (b.step ?? 1))[0];
  try {
    const comp = engine.getRigidComponent ? engine.getRigidComponent(first.id, model) : null;
    return new Set(comp?.ids || []);
  } catch {
    return new Set();
  }
}

/** 拖动值：只在范围内，超界直接夹到限位（到限位停止）。 */
export function stepJointValue({ current, delta, range, type }) {
  const unit = type === 'slide' ? 0.1 : 1;
  const next = Number(current || 0) + Number(delta || 0) * unit;
  if (!range) return next;
  const [lo, hi] = range;
  return Math.min(Number.isFinite(hi) ? hi : next, Math.max(Number.isFinite(lo) ? lo : next, next));
}

/**
 * 创建关节面板。
 * @param {object} opts {
 *   mount, events, engine, document, scene, tray?, placement?,
 *   getJointState: () => object,
 *   setJointState: (id, value, { commit }) => void,
 *   flash: (text, bad) => void,
 * }
 */
export function createJointPanel({
  mount, events, engine, document: doc, scene,
  getJointState, setJointState, flash,
}) {
  const d = mount.ownerDocument;
  const root = el(d, 'section', {
    class: 'wb-asm-joints wb-asm-card', hidden: true, 'aria-label': '关节',
  });
  const head = el(d, 'div', { class: 'wb-asm-joints-head' });
  const title = el(d, 'h3', { class: 'wb-asm-joints-title', text: '关节' });
  const count = el(d, 'span', { class: 'wb-asm-hint' });
  head.append(title, count);
  // 窄屏折叠开关：点标题行展开/收起（宽屏这个类不影响布局，只是多个标记）
  head.addEventListener('click', () => {
    if (!window.matchMedia?.('(max-width: 767px)').matches) return;
    root.classList.toggle('is-open');
  });

  const toolbar = el(d, 'div', { class: 'wb-asm-joints-toolbar' });
  const btnReset = el(d, 'button', {
    type: 'button', class: 'wb-asm-btn', 'aria-label': '恢复初始姿态',
    onclick: () => resetAll(),
  }, [el(d, 'span', { text: '恢复初始姿态' })]);
  const btnSave = el(d, 'button', {
    type: 'button', class: 'wb-asm-btn', 'aria-label': '保存当前姿态',
    onclick: () => flash?.('「保存当前姿态」需要明确的姿态预设存储，本版未实现', true),
  }, [el(d, 'span', { text: '保存当前姿态' })]);
  const btnExpand = el(d, 'button', {
    type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'aria-label': '展开',
    onclick: () => flash?.('没有明确的姿态预设可展开', true),
  }, [el(d, 'span', { text: '展开' })]);
  const btnCollapse = el(d, 'button', {
    type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'aria-label': '收起',
    onclick: () => flash?.('没有明确的姿态预设可收起', true),
  }, [el(d, 'span', { text: '收起' })]);
  const btnDiscover = el(d, 'button', {
    type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'data-wb-asm-discover': '1',
    onclick: () => runDiscoverDiagnostics(),
  }, [el(d, 'span', { text: '诊断转轴/锁死' })]);
  toolbar.append(btnReset, btnSave, btnExpand, btnCollapse, btnDiscover);

  const note = el(d, 'p', { class: 'wb-asm-joints-note', text: JOINT_APPROX_NOTE });
  const list = el(d, 'div', { class: 'wb-asm-joints-list' });
  const empty = el(d, 'p', { class: 'wb-asm-hint', text: '这个模型没有声明可动关节。' });
  const diagBox = el(d, 'div', { class: 'wb-asm-joints-diag', hidden: true });
  root.append(head, toolbar, note, list, empty, diagBox);
  mount.append(root);

  let model = doc?.modelSnapshot ? doc.modelSnapshot() : (doc?.model || {});
  let dragging = null;
  const sliderRefs = new Map();   // jointId → { slider, valueText, unit }
  const cards = new Map();        // jointId → { card, supported, type, joints }（节点复用，见 syncCards）
  const previewBase = new Map();  // jointId → 未提交预览开始时（= 已保存姿态）的值
  const pending = new Set();      // 正在被程序回写的滑块，避免 input 事件回环

  function runDiscoverDiagnostics() {
    const m = snapshotModel();
    const res = discoverModelJointDiagnostics(m, engine?.cat || defaultViewerCat);
    clear(diagBox);
    setHidden(diagBox, false);
    if (!res.ok) {
      diagBox.append(el(d, 'p', { class: 'wb-asm-hint', text: `诊断失败：${res.error || '未知错误'}` }));
      return res;
    }
    const summary = el(d, 'p', {
      class: 'wb-asm-hint',
      text: `发现 ${res.hingeAxes.length} 组候选转轴（${res.connectorsCount} 处连接器），${res.rigidLocks.length} 处刚性凸点锁死`,
    });
    diagBox.append(summary);
    const lockPartIds = [];
    for (const rl of res.rigidLocks.slice(0, 6)) {
      const a = rl.a || rl.moving || rl.partA || '';
      const b = rl.b || rl.fixed || rl.partB || '';
      if (a) lockPartIds.push(a);
      if (b) lockPartIds.push(b);
      diagBox.append(el(d, 'p', {
        class: 'wb-asm-joint-reason',
        text: `锁死：${a} ↔ ${b}${rl.module ? `（${rl.module}）` : ''}`,
      }));
    }
    for (const ax of res.hingeAxes.slice(0, 4)) {
      const connKinds = (ax.connectors || []).map((c) => c.kinds).filter(Boolean).join('/');
      diagBox.append(el(d, 'p', {
        class: 'wb-asm-hint',
        text: `轴 ${axisLabelOf(ax.axis)} · 净空 [${ax.maxNegDeg}°, ${ax.maxPosDeg}°]${connKinds ? ` · ${connKinds}` : ''}${ax.module ? ` · ${ax.module}` : ''}`,
      }));
    }
    if (lockPartIds.length && scene?.setSelectionVisual) {
      scene.setSelectionVisual([...new Set(lockPartIds)], {});
    }
    return res;
  }

  function snapshotModel() {
    model = doc?.modelSnapshot ? doc.modelSnapshot() : (doc?.model || model);
    return model;
  }

  function paint() {
    const m = snapshotModel();
    const vm = renderJointPanelModel({ engine, model: m, jointState: getJointState ? getJointState() : {} });
    count.textContent = vm.empty ? '' : `${vm.supportedCount} / ${vm.total} 个可动`;
    setHidden(empty, !vm.empty);
    btnReset.disabled = vm.empty;
    // 保存/展开/收起：没有明确预设就禁用，并给 title 说明（PRD §7）
    for (const [btn, label] of [[btnSave, '保存当前姿态'], [btnExpand, '展开'], [btnCollapse, '收起']]) {
      btn.disabled = !vm.hasPresets;
      if (vm.hasPresets) btn.removeAttribute('title');
      else btn.setAttribute('title', `模型里没有明确的姿态预设，无法${label}`);
      btn.setAttribute('aria-disabled', btn.disabled ? 'true' : 'false');
    }
    syncCards(vm.joints);
  }

  /**
   * 增量更新关节卡：卡片节点按 jointId 复用，只有**结构真的变了**（新增/删除关节、锁定状态变化）
   * 才重建该卡。
   *
   * 为什么不能每次都 clear(list) 重建：滑块拖动期间 runtime 会 emit joint:changed → paint()，
   * 重建把正在被拖的 <input type=range> 换掉，浏览器立刻中断拖拽（子代理 B 实测：
   * 12 段真实鼠标移动只产生 1 个 input，落点 5 而非 60），键盘焦点也被抛回 body。
   *
   * 同理，**已在正确位置**的卡片一律不动：哪怕只是 list.append(同一個节点)，
   * 也会把它从 DOM 里摘下再插回，原生 range 的拖拽同样会被打断
   *（实测：节点身份没变、input 只到 3 次、落点 -73 之后就再也不响应）。
   */
  function syncCards(joints) {
    const want = new Map(joints.map((j) => [j.id, j]));
    // 先删掉模型里已经没有的关节卡
    for (const [id, entry] of cards) {
      if (want.has(id)) continue;
      entry.card.remove();
      cards.delete(id);
      sliderRefs.delete(id);
    }
    // 结构变化的卡：重建后按顺序插到正确位置
    for (const j of joints) {
      const prev = cards.get(j.id);
      if (prev && prev.supported === j.supported && prev.type === j.type) { updateCard(prev, j); continue; }
      if (prev) { prev.card.remove(); sliderRefs.delete(j.id); }
      const card = jointCard(j);
      cards.set(j.id, { card, supported: j.supported, type: j.type, joints: j });
    }
    // 只在顺序真的不对时才移动节点（相邻比较，避免无谓的 remove+insert）。
    // 用**索引**定位期望位置，不用 nextSibling：list 里可能还有非卡片节点（空态/提示），
    // nextSibling 一旦落到别的父节点上，insertBefore 会抛 NotFoundError 直接崩掉首页。
    for (let i = 0; i < joints.length; i++) {
      const card = cards.get(joints[i].id)?.card;
      if (!card) continue;
      const at = list.children[i];
      if (at !== card) list.insertBefore(card, at || null);
    }
  }

  /** 只更新数据面（数值/范围/固定端…），保留输入节点本身。 */
  function updateCard(entry, j) {
    entry.joints = j;
    const card = entry.card;
    // 卡片持有 <dd> 与 id 列表：一次查询，保证创建与更新用同一套文案函数（不各写一份）
    const dds = card.__wbDds || (card.__wbDds = [...card.querySelectorAll('.wb-asm-joint-meta dd')]);
    const setDd = (i, text, title = '') => {
      const dd = dds[i];
      if (!dd) return;
      if (dd.textContent !== text) dd.textContent = text;
      if ((dd.title || '') !== title) dd.title = title;
    };
    const fixedLabel = j.sidesKnown ? idListLabel(j.fixedEnd) : '待确认';
    const movingLabel = j.sidesKnown ? idListLabel(j.movingEnd) : '待确认';
    const followLabel = j.sidesKnown ? idListLabel(j.followIds, { empty: '0 件' }) : '待确认';
    setDd(0, fixedLabel, idListTitle(j.fixedEnd));
    setDd(1, movingLabel, idListTitle(j.movingEnd));
    setDd(2, followLabel, idListTitle(j.followIds));
    setDd(3, j.axis);
    setDd(4, j.rangeLabel);
    setDd(5, j.currentLabel || String(j.current));
    const ref = sliderRefs.get(j.id);
    if (!ref) return;
    // 拖动中不回写滑块（否则会打断用户的指针），但显示文本仍然跟随真实值
    if (dragging !== j.id) {
      const [lo, hi] = j.range || [0, 0];
      if (ref.slider.min !== String(lo)) ref.slider.min = String(lo);
      if (ref.slider.max !== String(hi)) ref.slider.max = String(hi);
      if (Number(ref.slider.value) !== j.current) ref.slider.value = String(j.current);
    }
    const text = jointValueLabel(j.current, j.type);
    if (ref.valueText.textContent !== text) ref.valueText.textContent = text;
  }

  function jointCard(j) {
    const card = el(d, 'div', {
      class: `wb-asm-joint${j.supported ? '' : ' is-locked'}`,
      'data-wb-asm-joint': j.id,
    });
    const top = el(d, 'div', { class: 'wb-asm-joint-top' });
    top.append(
      el(d, 'span', { class: 'wb-asm-joint-name', text: j.name }),
      el(d, 'span', { class: `wb-asm-tag ${j.supported ? 'is-ok' : 'is-lock'}`, text: j.supported ? `${j.typeLabel}` : `${j.typeLabel} · 已锁定` }),
    );
    card.append(top);

    const meta = el(d, 'dl', { class: 'wb-asm-joint-meta' });
    const row = (dt, dd, title = '') => {
      const ddn = el(d, 'dd', { text: dd });
      if (title) ddn.title = title;
      meta.append(el(d, 'dt', { text: dt }), ddn);
    };
    row('固定端', j.sidesKnown ? idListLabel(j.fixedEnd) : '待确认', idListTitle(j.fixedEnd));
    row('活动端', j.sidesKnown ? idListLabel(j.movingEnd) : '待确认', idListTitle(j.movingEnd));
    row('将随动', j.sidesKnown ? idListLabel(j.followIds, { empty: '0 件' }) : '待确认', idListTitle(j.followIds));
    row('轴', j.axis);
    row('范围', j.rangeLabel);
    row('当前值', j.currentLabel || String(j.current));
    card.append(meta);

    if (!j.supported) {
      // 锁定：黑底原因原文，不提供滑块
      card.append(el(d, 'p', { class: 'wb-asm-joint-reason', role: 'note', text: j.reason }));
      const locked = el(d, 'input', { type: 'range', class: 'wb-asm-range', disabled: true, 'aria-label': `${j.name}（已锁定）` });
      card.append(locked);
      return card;
    }
    if (!j.sidesKnown) card.append(el(d, 'p', { class: 'wb-asm-hint', text: j.sidesReason }));

    const line = el(d, 'div', { class: 'wb-asm-joint-control' });
    const [lo, hi] = j.range || [0, 0];
    const valueText = el(d, 'output', { class: 'wb-asm-joint-value', text: j.currentLabel });
    const slider = el(d, 'input', {
      type: 'range', class: 'wb-asm-range', min: String(lo), max: String(hi), step: String(j.type === 'slide' ? 0.1 : 1),
      value: String(j.current), 'aria-label': `${j.name} 当前值`,
      // 拖动/键盘都走同一条 requestJointValue：先算后显示，被碰撞挡住时会被回弹。
      // 这里不在本地夹值/不改外观——判定权在运行时，面板只反映结果。
      oninput: () => {
        if (pending.has(j.id)) return;
        // 记下预览起点：Esc 取消要退回这个值（PRD §7「临时预览不进历史」，取消须可复原）。
        // 必须读**活的**当前值（cards.get(id).joints.current），不能用闭包里的 j：
        // 卡片是增量复用的，j 是创建/上次重建时的快照，val 早就变了。
        // 用快照会把起点记成旧值（实测：姿态 20 时拖动，Esc 退回 0，松手还把 0 提交了）。
        const live = cards.get(j.id)?.joints || j;
        if (!previewBase.has(j.id)) {
          previewBase.set(j.id, Number.isFinite(live.current) ? live.current : Number(slider.value));
        }
        const v = Number(slider.value);
        const res = setJointState?.(j.id, v, { commit: false });
        if (res && res.ok === false) {
          // 被拒绝：回弹到运行时给出的上一个允许姿态
          const back = Number.isFinite(res.lastOk) ? res.lastOk : live.current;
          pending.add(j.id);
          slider.value = String(back);
          valueText.textContent = jointValueLabel(back, j.type);
          pending.delete(j.id);
        } else {
          valueText.textContent = jointValueLabel(Number(slider.value), j.type);
        }
      },
      onchange: () => {
        // Esc 取消预览后，浏览器仍会在松手时补一个 change。
        // 此时 previewBase 已被 cancelPreview 清空，若照常提交就等于「取消完又存了一份」。
        // 判据：本次拖动没有留下预览起点 → 这次 change 不是一次真实提交。
        if (pending.has(j.id) || !previewBase.has(j.id)) return;
        const res = setJointState?.(j.id, Number(slider.value), { commit: true });
        // 提交成功（或值本来就没变）：预览结束，Esc 不再需要复原这个关节
        if (!res || res.ok !== false) previewBase.delete(j.id);
      },
      onpointerdown: () => {
        dragging = j.id;
        scene?.setJointHighlight?.(j.id);
        scene?.setJointHandles?.(j.id, { arc: j.type === 'hinge', arrow: j.type === 'slide' });
      },
      onpointerup: () => {
        dragging = null;
        scene?.setJointHighlight?.(null);
        scene?.setJointHandles?.(null, { arc: false, arrow: false });
      },
    });
    sliderRefs.set(j.id, { slider, valueText, unit: j.unit, type: j.type });
    line.append(slider, valueText);
    card.append(line);

    const joy = el(d, 'div', { class: 'wb-asm-joint-drag' });
    // removable 是两态（在位 / 移开），「±1 度」这种说法对它没有意义
    const stepLabel = j.type === 'removable' ? '' : `1${j.unit}`;
    joy.append(
      el(d, 'button', {
        type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'aria-label': j.type === 'removable' ? `${j.name} 装回` : `${j.name} 减小`,
        onclick: () => nudge(j, -1),
      }, [el(d, 'span', { text: j.type === 'removable' ? '装回' : `− ${stepLabel}` })]),
      el(d, 'button', {
        type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'aria-label': j.type === 'removable' ? `${j.name} 取下` : `${j.name} 增大`,
        onclick: () => nudge(j, 1),
      }, [el(d, 'span', { text: j.type === 'removable' ? '取下' : `+ ${stepLabel}` })]),
    );
    card.append(joy);
    return card;
  }

  function nudge(j, dir) {
    // 同 oninput：卡片是复用的，j 是快照；必须取活值，否则「+1」会从旧值起步
    const live = cards.get(j.id)?.joints || j;
    const next = stepJointValue({ current: live.current, delta: dir, range: live.range, type: live.type });
    // 键盘/按钮增量也走同一条 requestJointValue；被挡住时它会自己回弹显示
    const res = setJointState?.(j.id, next, { commit: true });
    if (res && res.ok === false) {
      revertTo(j.id, Number.isFinite(res.lastOk) ? res.lastOk : live.current);
    }
  }

  /** 程序回写滑块（碰撞拒绝后回弹、或外部改了显示值）。只改 DOM，不触发 setJointState。 */
  function revertTo(jointId, value) {
    const ref = sliderRefs.get(jointId);
    if (!ref || !Number.isFinite(value)) return;
    pending.add(jointId);
    ref.slider.value = String(value);
    ref.valueText.textContent = jointValueLabel(value, ref.type);
    pending.delete(jointId);
  }

  function resetAll() {
    const m = snapshotModel();
    for (const mech of m.mechanisms || []) {
      const init = Number.isFinite(mech.default) ? mech.default : (mech.range ? mech.range[0] : 0);
      // 恢复初始姿态同样过运动检查（从当前姿态回到初始姿态的路径必须无碰撞）
      const res = setJointState?.(mech.id, init, { commit: false });
      revertTo(mech.id, res && res.ok === false ? Number(res.lastOk ?? init) : init);
      previewBase.delete(mech.id);
    }
    setJointState?.(null, null, { commit: true });
    paint();
  }

  /**
   * 取消未提交的关节预览（Esc）：把每个还在预览中的关节退回开始预览时的值。
   * 只改显示，不写事务——预览本来就没进历史，所以「取消」不需要撤销。
   * @returns {{ ok:boolean, restored:string[] }}
   */
  function cancelPreview() {
    const restored = [];
    for (const [jointId, base] of [...previewBase]) {
      const res = setJointState?.(jointId, base, { commit: false });
      revertTo(jointId, res && res.ok === false ? Number(res.lastOk ?? base) : base);
      previewBase.delete(jointId);
      restored.push(jointId);
    }
    if (restored.length) {
      dragging = null;
      scene?.setJointHighlight?.(null);
      scene?.setJointHandles?.(null, { arc: false, arrow: false });
      flash?.('已取消关节预览（没有提交任何改动）', false);
      paint();
    }
    return { ok: true, restored };
  }

  const offs = [
    events.on('document:changed', () => { previewBase.clear(); paint(); }),
    events.on('joint:changed', () => paint()),
  ];

  paint();

  return {
    show() { setHidden(root, false); paint(); },
    hide() { setHidden(root, true); },
    render: paint,
    diagnose: runDiscoverDiagnostics,
    /** 碰撞拒绝后的显示回弹（由主会话在 requestJointValue 里调用） */
    revertTo,
    /** 是否有未提交的关节预览（Esc 分层取消用） */
    get hasPreview() { return previewBase.size > 0; },
    /** 取消未提交预览并回到开始预览时的姿态 */
    cancelPreview,
    get dragging() { return dragging; },
    get element() { return root; },
    dispose() { for (const off of offs) off(); root.remove(); },
  };
}
