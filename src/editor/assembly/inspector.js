// 属性浮层（PRD §6）。默认不显示；选中后右侧出现 300px 浮层（1200 以下 280px，<768px 变底部抽屉）。
//
// 固定顺序：缩略图/名称/编号/实例ID →「颜色」→「位置与朝向」→「连接」→「操作」。
// 所有位姿、连接、刚体组件、关节类型一律来自 engine / document；本模块不实现第二套连接算法。
//
// 位置输入不静默舍入：解析失败就地提示；提交走 document.commitTransaction 的 set-pose，
// 失败直接显示 document 返回的 errors[0].msg。

import { el, clear, setHidden, keepFocus } from './dom.js';
import { icon } from './icons.js';
import { partDisplayName, shapeStatus, shapeBadge } from '../identity.js';

/** 连接证据状态 → 中文（与查看器 STATUS_ZH 同口径，未知写「尚未核实」，不猜）。 */
export const EVIDENCE_ZH = Object.freeze({
  confirmed: '已确认',
  inferred: '推断',
  uncertain: '存疑',
});

const SECTION_ORDER = Object.freeze(['header', 'color', 'pose', 'connections', 'actions']);
const SECTION_TITLE = Object.freeze({
  color: '颜色',
  pose: '位置与朝向',
  connections: '连接',
  actions: '操作',
});

export const POSE_UNITS = Object.freeze({ x: '格', y: '片', z: '格' });

const STATUS_UNSET = '尚未核实';

// ─────────────────────────────── 纯函数：姿态选项

/**
 * 引擎允许的朝向。判据不是「表里存在」而是「换过去之后连接集合不变」：
 * 逐个候选构造模型副本，重新调用 engine.inspect，比对同一零件的连接集合。
 *
 * 24 次 inspect 的代价随零件数增长（120 件约 0.5s），所以：
 *   · 小模型（≤ ORIENT_MAX_PARTS）默认就复核；
 *   · 大模型先只列姿态表并标注「未复核」，用户点「复核允许方向」时用 force 跑一次。
 * 没有 engine 时同样退化为「仅按姿态表」，绝不假装已复核。
 *
 * @param {object} arg { part, engine, model, force }
 * @returns {{ options: Array<{up,rot,label,keepsConnections}>, checked: boolean, note: string, canVerify: boolean }}
 */
export function allowedOrientations({ part, engine, model, force = false } = {}) {
  const options = [];
  for (const up of ORIGINAL_UPS) {
    for (const rot of ROTS) options.push({ up, rot, label: `${up} · ${rot}°` });
  }
  const unchecked = (note, canVerify) => ({
    options: options.map((o) => ({ ...o, keepsConnections: true })),
    checked: false,
    note,
    canVerify,
  });
  if (!engine || !model || !part) return unchecked('仅按姿态表列出，未做连接复核', false);
  const tooBig = (model.parts || []).length > ORIENT_MAX_PARTS;
  if (tooBig && !force) {
    return unchecked(`零件超过 ${ORIENT_MAX_PARTS} 件，未逐一复核朝向对连接的影响；可点「复核允许方向」`, true);
  }
  const key = orientKey(engine, model, part);
  const hit = ORIENT_CACHE.get(key);
  if (hit) return cloneOrient(hit);

  const base = inspectOnce(engine, model);
  const baseKey = base ? connectionSignature(base, part.id) : null;
  if (baseKey === null) return unchecked('仅按姿态表列出，未做连接复核', false);
  for (const o of options) {
    const sim = modelWithPose(model, part.id, { up: o.up, rot: o.rot });
    const insp = sim ? safeInspect(engine, sim) : null;
    const sig = insp ? connectionSignature(insp, part.id) : null;
    o.keepsConnections = sig !== null && sig === baseKey;
  }
  const res = { options, checked: true, note: '', canVerify: false };
  if (ORIENT_CACHE.size >= ORIENT_CACHE_MAX) ORIENT_CACHE.delete(ORIENT_CACHE.keys().next().value);
  ORIENT_CACHE.set(key, res);
  return cloneOrient(res);
}

function cloneOrient(res) {
  return { ...res, options: res.options.map((o) => ({ ...o })) };
}

/** 缓存键：零件 id + 当前位姿 + 模型零件签名（rev/内容都不可靠，直接拼关键字段）。 */
function orientKey(engine, model, part) {
  const sig = (model.parts || []).map((p) => `${p.id}:${p.part}@${(p.at || []).join(',')}/${p.rot ?? 0}/${p.up || '+y'}`).join(';');
  return `${engineKey(engine)}|${part.id}|${(part.at || []).join(',')}|${part.rot ?? 0}|${part.up || '+y'}|${sig}`;
}

let _engineSeq = 0;
const ENGINE_KEYS = new WeakMap();
function engineKey(engine) {
  if (!ENGINE_KEYS.has(engine)) ENGINE_KEYS.set(engine, ++_engineSeq);
  return ENGINE_KEYS.get(engine);
}

// 24 正交姿态表的 (up, rot) 组合（与 core/actions-v1/orientations.js 同构，这里只做按键集合）
const ORIGINAL_UPS = Object.freeze(['+y', '-y', '+z', '-z', '+x', '-x']);
const ROTS = Object.freeze([0, 90, 180, 270]);

function modelWithPose(model, id, pose) {
  if (!model) return null;
  const parts = (model.parts || []).map((p) => (p.id === id ? { ...p, ...pose } : p));
  return { ...model, parts };
}

/** 连接集合签名：只取与该零件相关的 (对方, 双方接口) 三元组，排序后拼接。 */
export function connectionSignature(insp, partId) {
  if (!insp || !Array.isArray(insp.connections)) return null;
  const rows = [];
  for (const c of insp.connections) {
    if (c.aNodeId === partId) rows.push(`${c.bNodeId}|${c.aConnectorId || ''}|${c.bConnectorId || ''}`);
    else if (c.bNodeId === partId) rows.push(`${c.aNodeId}|${c.bConnectorId || ''}|${c.aConnectorId || ''}`);
  }
  rows.sort();
  return rows.join(';');
}

function safeInspect(engine, model) {
  try { return engine.inspect(model); } catch { return null; }
}

// inspect 是按模型对象做的 O(n²) 近邻扫描：一次属性面板渲染会问好几次（连接明细、朝向复核、
// 删除保护）。同一次渲染里模型对象不变，用 WeakMap 缓存即可把重复扫描压到 1 次；
// 模型是每次事务后新克隆的对象，所以不会读到过期结果。
const inspectCache = new WeakMap();   // model -> Map(engine -> inspect)

function inspectOnce(engine, model) {
  if (!engine || !model || typeof model !== 'object') return null;
  let byEngine = inspectCache.get(model);
  if (!byEngine) { byEngine = new Map(); inspectCache.set(model, byEngine); }
  if (byEngine.has(engine)) return byEngine.get(engine);
  const insp = safeInspect(engine, model);
  byEngine.set(engine, insp);
  return insp;
}

// 朝向复核要跑 24 次 simulate，结果只依赖「模型状态 + 零件 + 当前位姿 + 引擎」。
// 用一个很小的 LRU 兜住重复渲染（滚轮、重绘、面板重建），避免每次选中都重算。
const ORIENT_CACHE = new Map();
const ORIENT_CACHE_MAX = 24;
// 每个朝向都要跑一次 engine.inspect（全模型近邻扫描）。超过这个规模就明确降级为
// 「只列姿态表、未逐一复核连接」，而不是让面板卡住。
const ORIENT_MAX_PARTS = 100;

// ─────────────────────────────── 纯函数：位置解析

/**
 * 解析位置输入。**不做任何舍入**：非数字直接失败；越界/离格由 document 的 set-pose 报错。
 * @param {{x:string,y:string,z:string}} text
 * @returns {{ok:true, at:number[]}|{ok:false, reason:string}}
 */
export function parsePoseInput(text = {}) {
  const keys = ['x', 'y', 'z'];
  const out = [];
  for (const k of keys) {
    const raw = String(text[k] ?? '').trim();
    if (!raw) return { ok: false, reason: `${k} 不能为空` };
    if (!/^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(raw)) {
      return { ok: false, reason: `${k} 必须是数字（${POSE_UNITS[k]}），不接受「${raw}」` };
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return { ok: false, reason: `${k} 不是有效数字` };
    out.push(n);
  }
  return { ok: true, at: out };
}

export function formatPose(part = {}) {
  const at = Array.isArray(part.at) ? part.at : [0, 0, 0];
  return `x ${at[0]} ${POSE_UNITS.x} · y ${at[1]} ${POSE_UNITS.y} · z ${at[2]} ${POSE_UNITS.z}`;
}

// ─────────────────────────────── 纯函数：连接明细

/**
 * 单个零件的连接明细。关节识别只看 model.mechanisms（引擎的关节来源），不凭接口猜。
 * @returns {Array<{otherId, otherPart, selfConnector, otherConnector, kind, kindLabel, jointLabel, evidence}>}
 */
export function connectionsOf({ part, engine, model } = {}) {
  if (!engine || !part) return [];
  const insp = inspectOnce(engine, model);
  if (!insp || !Array.isArray(insp.connections)) return [];
  const byId = new Map((model?.parts || []).map((p) => [p.id, p]));
  const mechs = model?.mechanisms || [];
  const out = [];
  for (const c of insp.connections) {
    let self = null, other = null;
    if (c.aNodeId === part.id) { self = c.aConnectorId; other = c.bNodeId; }
    else if (c.bNodeId === part.id) { self = c.bConnectorId; other = c.aNodeId; }
    else continue;
    const otherPart = byId.get(other) || null;
    const mech = mechs.find((m) => (m.parts || []).includes(part.id) && (m.parts || []).includes(other)) || null;
    const kind = mech ? (mech.type || 'joint') : 'fixed';
    out.push({
      otherId: other,
      otherPart: otherPart?.part || '',
      otherColor: otherPart?.color,
      selfConnector: self || '（接口未知）',
      otherConnector: (c.aNodeId === part.id ? c.bConnectorId : c.aConnectorId) || '（接口未知）',
      mateProfile: c.mateProfile || '',
      kind,
      kindLabel: mech ? `${jointTypeZh(mech.type)}${mech.label ? `：${mech.label}` : ''}` : '固定',
      evidence: evidenceOf(otherPart),
      connectorsUnknown: Boolean(c.connectorsUnknown),
    });
  }
  // 稳定顺序：先按对方实例 id，再按接口 id
  out.sort((a, b) => (a.otherId < b.otherId ? -1 : a.otherId > b.otherId ? 1 : String(a.selfConnector).localeCompare(String(b.selfConnector))));
  return out;
}

export function jointTypeZh(type) {
  return ({ hinge: '转动', slide: '滑动', removable: '可取', ball: '球关节', gear: '齿轮/连杆' })[type] || String(type || '关节');
}

function evidenceOf(part) {
  const status = part?.status ? (EVIDENCE_ZH[part.status] || STATUS_UNSET) : STATUS_UNSET;
  const photos = Array.isArray(part?.evidence) ? part.evidence.length : 0;
  return { status: part?.status || null, statusLabel: status, photos, label: photos ? `${status} · ${photos} 张照片` : status };
}

// ─────────────────────────────── 纯函数：删除保护

/**
 * 删除 ids 会断开哪些后续组件。
 * 判据全部来自 engine.inspect 的连接图：
 *   1) 用删除前的完整连接图求主体（最先生成的零件所在组件）；
 *   2) 去掉与 ids 相连的边后重新求组件；
 *   3) 「本来连在主体上、删完不再连通主体」的零件即为因此断开的后续组件。
 * 本来就未连接的零件不算「因此断开」（它们没有变成新的未连接状态）。
 *
 * @returns {{ detached: string[], components: string[][], removed: string[] }}
 */
export function computeDetachedByRemoval({ engine, model, ids = [] } = {}) {
  const removed = [...new Set(ids)];
  const insp = engine ? inspectOnce(engine, model) : null;
  if (!insp || !Array.isArray(insp.connections)) {
    return { detached: [], components: [], removed, unavailable: true };
  }
  const removedSet = new Set(removed);
  const alive = insp.nodes.map((n) => n.nodePath).filter((id) => !removedSet.has(id));
  const stepOf = new Map(insp.nodes.map((n) => [n.nodePath, n.stepOrder ?? 0]));

  const before = componentsOf(insp.nodes.map((n) => n.nodePath), insp.connections, new Set());
  const after = componentsOf(alive, insp.connections, removedSet);
  const mainBefore = mainComponentOf(before, stepOf);
  const mainAfter = mainComponentOf(after, stepOf);
  const mainBeforeSet = new Set(mainBefore);
  const mainAfterSet = new Set(mainAfter);

  const detached = alive
    .filter((id) => mainBeforeSet.has(id) && !mainAfterSet.has(id))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { detached, components: after, removed };
}

function componentsOf(ids, connections, removedSet) {
  const adj = new Map(ids.map((id) => [id, new Set()]));
  for (const c of connections) {
    if (removedSet.has(c.aNodeId) || removedSet.has(c.bNodeId)) continue;
    if (!adj.has(c.aNodeId) || !adj.has(c.bNodeId)) continue;
    adj.get(c.aNodeId).add(c.bNodeId);
    adj.get(c.bNodeId).add(c.aNodeId);
  }
  const seen = new Set();
  const comps = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const comp = [];
    const stack = [id];
    seen.add(id);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const nb of adj.get(cur) || []) {
        if (!seen.has(nb)) { seen.add(nb); stack.push(nb); }
      }
    }
    comps.push(comp);
  }
  return comps;
}

/** 主体：包含最先生成零件（step 最小，同 step 按 id）的组件。 */
function mainComponentOf(comps, stepOf) {
  let best = null, bestKey = null;
  for (const comp of comps) {
    const sorted = comp.slice().sort((a, b) => (stepOf.get(a) ?? 0) - (stepOf.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
    const key = [(stepOf.get(sorted[0]) ?? 0), sorted[0]];
    if (!bestKey || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
      best = comp; bestKey = key;
    }
  }
  return best || [];
}

// ─────────────────────────────── 纯函数：属性面板模型

/**
 * 属性面板渲染模型（纯函数，DOM 只按它铺内容）。
 * 顺序固定：header → color → pose → connections → actions。
 *
 * @param {object} arg {
 *   parts, engine, doc, model, catalogIndex, colors,
 *   selectionCount?,
 * }
 */
export function renderInspectorModel({
  parts = [], engine = null, doc = null, model = null, catalogIndex = null, colors = null, forceVerify = false,
  geometryStatus = null,
} = {}) {
  const list = (parts || []).filter(Boolean);
  const sectionOrder = [...SECTION_ORDER];
  if (!list.length) return { empty: true, sectionOrder, sections: [], header: null };

  const part = list[0];
  const multi = list.length > 1;
  const entry = catalogIndex?.getDetail?.(part.part)?.entry || null;
  // 名称走统一身份模块：中文名缺失 → 「英文名（编号）」；身份未知 → 「身份未知（编号）」。
  // 属性栏不再自己写 zh||name||partId 的回退（这正是 584 显示成裸数字的同源缺陷）。
  const idn = partDisplayName(entry, part.part);
  const name = idn.primary;
  const colorInfo = colorOf(colors, part.color);

  const header = {
    name: multi ? `${name} 等 ${list.length} 件` : name,
    partId: part.part,
    instanceId: multi ? list.map((p) => p.id).join(', ') : part.id,
    multi,
    count: list.length,
    thumbAlt: `${name} ${part.part}`,
    /** 次要行（英文名，仅当中文名存在且不同才有）；identity 负责决定，UI 只管排版。 */
    subName: idn.secondary,
    /** 名称的悬停完整说明（含编号与「目录暂无中文名」等事实）。 */
    nameTitle: idn.title,
    /** 身份是否在目录里（false → 属性栏要明说「身份未知」，不能装作认识）。 */
    identityKnown: idn.known,
    /**
     * 外形状态：判据只有渲染层（geom.geometryStatus），没注入就是「尚未核实」。
     *
     * `knowsPart` 用上面已经取到的目录条目：`entry` 为 null 说明目录里没有这件，
     * 此时渲染层返回的 `{simplified:false}` 只是它 catch 掉异常的兜底值，
     * 不能说成「已确认是真实网格」（否则就是替不存在的零件编造几何能力）。
     */
    shape: shapeStatus(part.part, { geometryStatus, knowsPart: () => Boolean(entry) }),
    shapeBadge: shapeBadge(shapeStatus(part.part, { geometryStatus, knowsPart: () => Boolean(entry) })),
  };

  const color = {
    code: part.color,
    name: colorInfo.name,
    zh: colorInfo.zh,
    hex: colorInfo.hex,
    text: `${colorInfo.zh || colorInfo.name}（${part.color}）`,
    mixed: multi ? hasMixedColor(list) : false,
  };

  const pose = poseModelOf({ part, engine, model, forceVerify });

  const connections = multi
    ? list.map((p) => ({ id: p.id, items: connectionsOf({ part: p, engine, model }) }))
    : connectionsOf({ part, engine, model });

  const detach = multi
    ? computeDetachedByRemoval({ engine, model, ids: list.map((p) => p.id) })
    : computeDetachedByRemoval({ engine, model, ids: [part.id] });

  const actions = {
    canReplace: !multi,
    canCopy: true,
    canDelete: true,
    canHide: true,
    canShowAll: Boolean(model?.parts?.some?.((p) => p.hidden)),
    detach: {
      ids: detach.detached,
      text: detach.detached.length
        ? `删除后这 ${detach.detached.length} 件将变为未连接：${detach.detached.join('、')}`
        : '删除不会断开其它零件',
      hasDetach: detach.detached.length > 0,
      unavailable: Boolean(detach.unavailable),
    },
  };

  return {
    empty: false,
    multi,
    sectionOrder,
    sections: sectionOrder.map((id) => ({ id, title: SECTION_TITLE[id] || '' })),
    header,
    color,
    pose,
    connections,
    actions,
    partIds: list.map((p) => p.id),
  };
}

function hasMixedColor(parts) {
  const first = parts[0]?.color;
  return parts.some((p) => p.color !== first);
}

function poseModelOf({ part, engine, model, forceVerify = false }) {
  const at = Array.isArray(part.at) ? part.at : [0, 0, 0];
  const orient = allowedOrientations({ part, engine, model, force: forceVerify });
  const currentUp = part.up || '+y';
  const currentRot = part.rot ?? 0;
  return {
    fields: [
      { key: 'x', label: `x（${POSE_UNITS.x}）`, value: String(at[0]) },
      { key: 'y', label: `y（${POSE_UNITS.y}）`, value: String(at[1]) },
      { key: 'z', label: `z（${POSE_UNITS.z}）`, value: String(at[2]) },
    ],
    text: formatPose(part),
    up: currentUp,
    rot: currentRot,
    snot: part.snot ?? 0,
    orientationLabel: `${currentUp} · ${currentRot}°`,
    // 只有引擎允许（换过去连接不变）的方向可点；未复核时全部可选但标注「未复核」
    orientationOptions: orient.options.map((o) => ({
      ...o,
      label: `${o.label}${orient.checked && !o.keepsConnections ? '（会断开连接）' : ''}`,
      selected: o.up === currentUp && o.rot === currentRot,
      disabled: orient.checked ? !o.keepsConnections : false,
    })),
    orientationChecked: orient.checked,
    orientationNote: orient.note,
    orientationCanVerify: Boolean(orient.canVerify),
    hidden: Boolean(part.hidden),
  };
}

function colorOf(colors, code) {
  const row = colors && colors[String(code)];
  if (!row) return { name: `颜色 ${code}`, zh: '', hex: '#D0D4DA' };
  return { name: row.name || `颜色 ${code}`, zh: row.zh || '', hex: row.hex || '#D0D4DA' };
}

// ─────────────────────────────── DOM：属性浮层

/**
 * @param {object} opts {
 *   mount, events, engine, document, scene, catalogIndex, colors,
 *   getSelection: () => string[],
 *   setSelection: (ids) => void,
 *   onRequestReplace?: (ids) => void,
 *   onRequestPaint?: () => void,
 *   onCopyPart?: (part) => boolean,
 *   flash?: (text, bad) => void,
 *   thumbnails?: { get(partId, {size, color}) => Promise<{canvas, url, placeholder?}> },
 * }
 */
export function createInspector({
  mount, events, engine, document: doc, scene, catalogIndex, colors,
  getSelection, setSelection, onRequestReplace, onRequestPaint, onCopyPart, flash, thumbnails = null,
  geometryStatus = null,
  tray = null,
  onReturnToTray = null,
  onDisconnectMove = null,
}) {
  const root = el(mount.ownerDocument, 'aside', {
    class: 'wb-asm-inspector wb-asm-card',
    hidden: true,
    'aria-label': '属性',
  });
  mount.append(root);

  const body = el(mount.ownerDocument, 'div', { class: 'wb-asm-inspector-body' });
  root.append(el(mount.ownerDocument, 'div', { class: 'wb-asm-inspector-head' },
    [el(mount.ownerDocument, 'span', { class: 'wb-asm-inspector-kicker', text: '属性' })]), body);

  const off = events.on('document:changed', () => paint());
  const offSel = events.on('selection:changed', () => paint());
  // 试玩模式：属性浮层让位给关节面板（两个都是右侧浮层，避免互相遮挡）
  let suspended = false;

  function currentParts() {
    const ids = getSelection ? getSelection() : [];
    if (!ids.length) return [];
    const model = doc.modelSnapshot ? doc.modelSnapshot() : doc.model;
    const byId = new Map((model?.parts || []).map((p) => [p.id, p]));
    return ids.map((id) => byId.get(id)).filter(Boolean);
  }

  function paint({ forceVerify = false } = {}) {
    if (suspended) { setHidden(root, true); return; }
    const parts = currentParts();
    const vm = renderInspectorModel({
      parts, engine, doc, model: doc.modelSnapshot ? doc.modelSnapshot() : doc.model, catalogIndex, colors, forceVerify,
      geometryStatus,
    });
    setHidden(root, vm.empty);
    if (vm.empty) { clear(body); return; }
    const restore = keepFocus(body);
    paintBody(vm, parts);
    restore();
  }

  function paintBody(vm, parts) {
    clear(body);
    const d = mount.ownerDocument;
    const part = parts[0];

    // ── 头部：缩略图/名称/编号/实例ID
    const head = el(d, 'div', { class: 'wb-asm-ins-header' });
    const thumb = el(d, 'div', { class: 'wb-asm-ins-thumb', role: 'img', 'aria-label': vm.header.thumbAlt });
    thumb.append(el(d, 'span', { text: vm.header.partId }));
    if (thumbnails?.get) {
      // 缩略图由主会话的共享 WebGL 服务提供；失败/缺几何就保留编号占位（不画替代件）
      Promise.resolve()
        .then(() => thumbnails.get(part.part, { size: 96, color: part.color }))
        .then((res) => {
          if (!res || !res.url || !thumb.isConnected) return;
          const img = el(d, 'img', { src: res.url, alt: vm.header.thumbAlt, class: 'wb-asm-ins-thumbimg' });
          thumb.textContent = '';
          thumb.append(img);
        })
        .catch(() => { /* 占位保留 */ });
    }
    const headText = el(d, 'div', { class: 'wb-asm-ins-headtext' });
    // 主界面只给「名称 + 编号」；实例 ID 属于实现细节，收进下面的「高级」区
    //（修订规格：默认不显示实例 ID、全部固定端清单、接口编号、世界坐标）
    headText.append(
      el(d, 'div', { class: 'wb-asm-ins-name', text: vm.header.name, title: vm.header.nameTitle || '' }),
      // 次要行：中文名存在时补英文名；不存在时 identity 已把英文名+编号写进主标题
      ...(vm.header.subName ? [el(d, 'div', { class: 'wb-asm-ins-sub', text: vm.header.subName })] : []),
      el(d, 'div', { class: 'wb-asm-ins-sub', text: `编号 ${vm.header.partId}` }),
      el(d, 'div', { class: 'wb-asm-ins-sub', text: vm.header.multi ? `${vm.header.count} 件已选中` : '已选中 1 件' }),
      /**
       * 「简化外形」徽标：与零件库 .wb-lib-card / 详情 .wb-detail 同款类名与同一判据
       * （identity.shapeBadge ← identity.shapeStatus ← 渲染层 geom.geometryStatus）。
       * 不新增视觉改版：复用 .wb-lib-badge.is-simplified 的既有样式。
       */
      ...(vm.header.shapeBadge ? [el(d, 'span', {
        class: vm.header.shapeBadge.className,
        title: vm.header.shapeBadge.title,
        'aria-label': vm.header.shapeBadge.ariaLabel,
        text: vm.header.shapeBadge.label,
      })] : []),
    );
    head.append(thumb, headText);
    body.append(head);

    // ── 颜色
    body.append(section(d, '颜色', renderColor(vm.color, d)));

    /**
     * ── 外形（审计 ISSUE-R3-02：属性栏原先完全没有这一项）
     *
     * 只在「渲染层明确说这是简化外形」时给出标牌行；真实网格显示一句「真实网格」；
     * 没注入 geometryStatus 时显示「几何状态尚未核实」——三种状态都如实说，
     * 绝不用「目录里有 LDraw 数据」冒充「当前显示的是真实网格」。
     */
    if (vm.header.shape) {
      const shapeWrap = el(d, 'div', { class: 'wb-asm-ins-shape' });
      if (vm.header.shapeBadge) {
        shapeWrap.append(el(d, 'span', {
          class: vm.header.shapeBadge.className,
          title: vm.header.shapeBadge.title,
          'aria-label': vm.header.shapeBadge.ariaLabel,
          text: vm.header.shapeBadge.label,
        }));
      }
      shapeWrap.append(el(d, 'span', { class: 'wb-asm-ins-shape-text', text: vm.header.shape.text }));
      body.append(section(d, '外形', shapeWrap));
    }

    // ── 位置与朝向
    body.append(section(d, '位置与朝向', renderPose(vm.pose, part, d)));

    // ── 连接（主界面只给中文结论，接口编号进「高级」）
    body.append(section(d, '连接', renderConnections(vm.connections, vm.multi, d)));

    // ── 操作
    body.append(section(d, '操作', renderActions(vm, parts, d)));

    // ── 高级（默认收起）：实例 ID、世界坐标、接口编号、固定端清单
    body.append(advancedSection(d, vm, part, parts));
  }

  /**
   * 「高级」折叠区（2026-10-29 体验修订）。
   *
   * 修订要求：默认不显示实例 ID、全部固定端清单、接口编号、世界坐标，
   * 进入属性「高级」才展开；简版用「已连接到…」「未连接」「可转动」这类中文。
   * 这里把实现细节集中到一个 <details>，默认关闭，不占主界面阅读顺序。
   */
  function advancedSection(d, vm, part, parts) {
    const det = el(d, 'details', { class: 'wb-asm-ins-advanced' });
    det.append(el(d, 'summary', { class: 'wb-asm-ins-advanced-sum', text: '高级（编号与坐标）' }));

    const list = el(d, 'dl', { class: 'wb-asm-ins-advanced-list' });
    const row = (k, v) => {
      list.append(el(d, 'dt', { text: k }), el(d, 'dd', { text: String(v) }));
    };
    row('实例 ID', vm.header.multi ? parts.map((p) => p.id).join('、') : vm.header.instanceId);
    row('零件编号', vm.header.partId);
    const at = Array.isArray(part?.at) ? part.at : null;
    if (at) row('世界坐标（x 格 / y 片 / z 格）', `x ${at[0]} · y ${at[1]} · z ${at[2]}`);
    if (part) {
      row('朝向', `${part.up || '+y'}${part.snot ? `，snot ${part.snot}` : ''}，rot ${part.rot ?? 0}`);
    }
    // 接口编号只在高级里逐条列；主界面只显示「已连接 N 处」这类中文
    const conns = vm.multi ? vm.connections.flatMap((c) => c.items || []) : (vm.connections || []);
    if (Array.isArray(conns) && conns.length) {
      const lines = conns.slice(0, 40).map((c) => {
        const partner = [c.otherPart, c.otherId].filter(Boolean).join(' · ') || '—';
        const connPair = `${c.selfConnector || '—'} ↔ ${c.otherConnector || '—'}`;
        const kindInfo = c.kindLabel ? `${c.kindLabel}${c.mateProfile ? ` (${c.mateProfile})` : ''}` : (c.mateProfile || '');
        return `${partner} · ${connPair}${kindInfo ? ` · ${kindInfo}` : ''}`;
      });
      row('接口编号', lines.join('\n'));
    }
    det.append(list);
    return det;
  }

  function section(d, title, children) {
    const sec = el(d, 'section', { class: 'wb-asm-ins-section' });
    sec.append(el(d, 'h3', { class: 'wb-asm-ins-title', text: title }));
    for (const c of [].concat(children)) if (c) sec.append(c);
    return sec;
  }

  function renderColor(color, d) {
    const row = el(d, 'div', { class: 'wb-asm-ins-row' });
    row.append(el(d, 'span', { class: 'wb-asm-swatch', style: `--wb-asm-c:${color.hex}`, 'aria-hidden': 'true' }));
    row.append(el(d, 'span', { class: 'wb-asm-ins-value', text: color.mixed ? '多色（已选零件颜色不同）' : color.text }));
    const btn = el(d, 'button', {
      type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'aria-label': '更改颜色',
      onclick: () => onRequestPaint?.(),
    }, [icon(d, 'paint', 16), el(d, 'span', { text: '更改颜色' })]);
    row.append(btn);
    return row;
  }

  function renderPose(pose, part, d) {
    const wrap = el(d, 'div', { class: 'wb-asm-pose' });
    const grid = el(d, 'div', { class: 'wb-asm-pose-grid' });
    const inputs = {};
    for (const f of pose.fields) {
      const label = el(d, 'label', { class: 'wb-asm-field' });
      label.append(el(d, 'span', { class: 'wb-asm-field-label', text: f.label }));
      const input = el(d, 'input', {
        type: 'text', inputmode: 'decimal', class: 'wb-asm-input', value: f.value,
        'data-wb-asm-field': `pose-${f.key}`, 'aria-label': f.label,
      });
      inputs[f.key] = input;
      label.append(input);
      grid.append(label);
    }
    wrap.append(grid);

    const errLine = el(d, 'p', { class: 'wb-asm-field-error', hidden: true, role: 'alert' });

    const applyBtn = el(d, 'button', {
      type: 'button', class: 'wb-asm-btn wb-asm-btn--primary', 'aria-label': '应用位置',
      onclick: () => {
        const parsed = parsePoseInput({
          x: inputs.x.value, y: inputs.y.value, z: inputs.z.value,
        });
        if (!parsed.ok) {
          errLine.textContent = parsed.reason;
          setHidden(errLine, false);
          return;
        }
        setHidden(errLine, true);
        const res = commitPose(part.id, { at: parsed.at });
        if (!res.ok) {
          errLine.textContent = res.reason || '位置没有通过校验';
          setHidden(errLine, false);
        }
      },
    }, [el(d, 'span', { text: '应用位置' })]);
    wrap.append(applyBtn, errLine);

    // 朝向：只列引擎允许的方向
    const orientWrap = el(d, 'div', { class: 'wb-asm-field' });
    orientWrap.append(el(d, 'span', { class: 'wb-asm-field-label', text: `朝向（${pose.orientationLabel}）` }));
    const select = el(d, 'select', {
      class: 'wb-asm-input', 'data-wb-asm-field': 'orientation', 'aria-label': '朝向',
      onchange: () => {
        const [up, rotText] = select.value.split('|');
        const res = commitPose(part.id, { up, rot: Number(rotText) });
        if (!res.ok) {
          errLine.textContent = res.reason || '朝向没有通过校验';
          setHidden(errLine, false);
        }
      },
    });
    for (const o of pose.orientationOptions) {
      const opt = el(d, 'option', { value: `${o.up}|${o.rot}`, text: o.label });
      if (o.selected) opt.setAttribute('selected', '');
      // 当前姿态永远可选（否则下拉框会显示一个不可选项，用户也回不去）
      if (o.disabled && !o.selected) opt.setAttribute('disabled', '');
      select.append(opt);
    }
    orientWrap.append(select);
    wrap.append(orientWrap);
    if (pose.orientationNote) wrap.append(el(d, 'p', { class: 'wb-asm-hint', text: pose.orientationNote }));
    if (pose.orientationCanVerify) {
      wrap.append(el(d, 'button', {
        type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'aria-label': '复核允许方向',
        onclick: () => paint({ forceVerify: true }),
      }, [el(d, 'span', { text: '复核允许方向（较慢）' })]));
    }
    wrap.append(el(d, 'p', { class: 'wb-asm-hint', text: '修改位置会让引擎重新计算连接；不提供任意角度框，只列姿态表里的方向。' }));
    return wrap;
  }

  function commitPose(id, pose) {
    const res = doc.commitTransaction({ label: '调整位置与朝向', ops: [{ op: 'set-pose', id, ...pose }] });
    if (!res.ok) return { ok: false, reason: res.errors?.[0]?.msg || '位置没有通过校验' };
    // 位置改了之后连接可能变化：这里只读复核并提示，不改数据。
    // 注意模型对象在事务后是新的克隆，inspect 缓存不会读到旧结果。
    const model = doc.modelSnapshot ? doc.modelSnapshot() : doc.model;
    const insp = inspectOnce(engine, model);
    const stillConnected = insp ? connectionSignature(insp, id) : null;
    if (stillConnected === '') flash?.('该零件现在未连接', false);
    return { ok: true };
  }

  function renderConnections(connections, multi, d) {
    const wrap = el(d, 'div', { class: 'wb-asm-conns' });
    const groups = multi ? connections : [{ id: null, items: connections }];
    let total = 0;
    for (const g of groups) {
      if (multi) wrap.append(el(d, 'div', { class: 'wb-asm-conn-group', text: g.id }));
      if (!g.items.length) {
        wrap.append(el(d, 'p', { class: 'wb-asm-hint', text: multi ? '没有识别到连接' : '没有识别到连接（未连接件不计为装配完成）' }));
      }
      for (const c of g.items) {
        total += 1;
        const row = el(d, 'div', { class: 'wb-asm-conn' });
        const main = el(d, 'div', { class: 'wb-asm-conn-main' });
        main.append(
          el(d, 'div', { class: 'wb-asm-conn-title', text: `${c.otherPart || '（零件缺失）'} · ${c.otherId}` }),
          el(d, 'div', { class: 'wb-asm-ins-sub', text: `${c.selfConnector} ↔ ${c.otherConnector}${c.mateProfile ? ` · ${c.mateProfile}` : ''}` }),
          el(d, 'div', { class: 'wb-asm-conn-tags' }, [
            el(d, 'span', { class: `wb-asm-tag ${c.kind === 'fixed' ? 'is-fixed' : 'is-joint'}`, text: c.kindLabel }),
            el(d, 'span', {
              class: `wb-asm-tag ${c.evidence.status === 'confirmed' ? 'is-ok' : c.evidence.status ? 'is-warn' : 'is-none'}`,
              text: `证据 ${c.evidence.label}`,
            }),
          ]),
        );
        const focus = el(d, 'button', {
          type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'aria-label': `定位到 ${c.otherId}`,
          onclick: () => scene?.focusOn?.([c.otherId]),
        }, [el(d, 'span', { text: '定位' })]);
        row.append(main, focus);
        wrap.append(row);
      }
    }
    if (multi) wrap.append(el(d, 'p', { class: 'wb-asm-hint', text: `共 ${total} 条连接` }));
    return wrap;
  }

  function renderActions(vm, parts, d) {
    const wrap = el(d, 'div', { class: 'wb-asm-actions' });
    const mk = (label, opts = {}) => el(d, 'button', {
      type: 'button',
      class: `wb-asm-btn ${opts.primary ? 'wb-asm-btn--primary' : ''}`.trim(),
      'aria-label': opts.ariaLabel || label,
      dataset: opts.act ? { wbAct: opts.act } : undefined,
      disabled: opts.disabled ? true : null,
      title: opts.title || null,
      onclick: opts.onclick,
    }, [opts.icon ? icon(d, opts.icon, 16) : null, el(d, 'span', { text: label })]);

    function moveIndependently([dx, dy, dz], label) {
      for (const p of parts) {
        const ny = (p.at?.[1] ?? 0) + dy;
        if (ny < 0) {
          flash?.('已到工作台地面高度，无法继续下移', true);
          return { ok: false, reason: 'ground-limit' };
        }
      }
      const ops = parts.map((p) => ({
        op: 'set-pose',
        id: p.id,
        at: [p.at[0] + dx, p.at[1] + dy, p.at[2] + dz],
      }));
      const res = doc.commitTransaction({ label, ops });
      if (!res.ok) {
        flash?.(res.errors?.[0]?.msg || `${label}失败（可能发生碰撞）`, true);
        return res;
      }
      scene?.setSelectionVisual?.(vm.partIds);
      flash?.(`${label}成功（仅移动选中零件）`, false);
      return res;
    }

    function moveHorizontalAuto() {
      if (onDisconnectMove) {
        return onDisconnectMove(parts, { axis: 'horizontal' });
      }
      const dirs = [
        { delta: [1, 0, 0], label: '水平断开独立移动（X+1）' },
        { delta: [-1, 0, 0], label: '水平断开独立移动（X-1）' },
        { delta: [0, 0, 1], label: '水平断开独立移动（Z+1）' },
        { delta: [0, 0, -1], label: '水平断开独立移动（Z-1）' },
      ];
      for (const dStep of dirs) {
        const ops = parts.map((p) => ({
          op: 'set-pose',
          id: p.id,
          at: [p.at[0] + dStep.delta[0], p.at[1] + dStep.delta[1], p.at[2] + dStep.delta[2]],
        }));
        const res = doc.commitTransaction({ label: dStep.label, ops });
        if (res.ok) {
          scene?.setSelectionVisual?.(vm.partIds);
          flash?.(`已${dStep.label}`, false);
          return res;
        }
      }
      flash?.('四周都有零件挡住，无法水平独立移动', true);
      return { ok: false, reason: 'blocked' };
    }

    function returnPartsToTray() {
      if (onReturnToTray) {
        return onReturnToTray(parts);
      }
      if (!tray || typeof tray.add !== 'function') {
        flash?.('拆回待选区需要待选区支持', true);
        return { ok: false, reason: 'no-tray' };
      }
      const res = doc.commitTransaction({
        label: '拆回待选区',
        ops: [{ op: 'remove-parts', ids: vm.partIds }],
      });
      if (!res.ok) {
        flash?.(res.errors?.[0]?.msg || '拆回待选区失败', true);
        return res;
      }
      for (const p of parts) {
        tray.add({ partId: p.part, color: p.color ?? 0 });
      }
      setSelection?.([]);
      scene?.setSelectionVisual?.([]);
      flash?.(`已拆回待选区（${parts.length} 件）`, false);
      return { ok: true, count: parts.length };
    }

    const replace = mk('更换零件', {
      disabled: !vm.actions.canReplace,
      onclick: () => {
        if (onRequestReplace) onRequestReplace(vm.partIds);
        else flash?.('更换零件需要零件库（待主会话接入）', true);
      },
    });
    const copy = mk('复制', {
      onclick: () => {
        const ok = onCopyPart ? onCopyPart(parts[0]) : false;
        if (!ok) flash?.('复制需要放置状态机支持（待主会话补 beginPreviewFor）', true);
      },
    });
    const hide = mk('隐藏', {
      onclick: () => {
        const res = doc.commitTransaction({ label: '隐藏零件', ops: [{ op: 'set-hidden', ids: vm.partIds, hidden: true }] });
        if (!res.ok) flash?.(res.errors?.[0]?.msg || '隐藏失败', true);
        scene?.setHidden?.(vm.partIds, true);
      },
    });
    const showAll = mk('显示全部', {
      disabled: !vm.actions.canShowAll,
      onclick: () => {
        const model = doc.modelSnapshot ? doc.modelSnapshot() : doc.model;
        const hidden = (model?.parts || []).filter((p) => p.hidden).map((p) => p.id);
        if (!hidden.length) return;
        const res = doc.commitTransaction({ label: '显示全部零件', ops: [{ op: 'set-hidden', ids: hidden, hidden: false }] });
        if (!res.ok) flash?.(res.errors?.[0]?.msg || '显示失败', true);
        else scene?.setHidden?.(hidden, false);
      },
    });
    wrap.append(replace, copy, hide, showAll);

    const discWrap = el(d, 'div', { class: 'wb-asm-disconnect-actions' }, [
      mk('断开并上移', {
        act: 'disconnect-up',
        title: '断开连接并单独向上移动 1 片',
        onclick: () => moveIndependently([0, 1, 0], '断开并上移'),
      }),
      mk('断开并下移', {
        act: 'disconnect-down',
        title: '断开连接并单独向下移动 1 片',
        onclick: () => moveIndependently([0, -1, 0], '断开并下移'),
      }),
      mk('水平断开独立移动', {
        act: 'disconnect-horizontal',
        title: '水平方向断开与周围零件的连接并独立移动 1 格',
        onclick: () => moveHorizontalAuto(),
      }),
      mk('← X-1', {
        act: 'disconnect-x-neg',
        ariaLabel: '水平断开并向 X-1 移动',
        title: '断开连接并沿 X 轴 -1 格独立移动',
        onclick: () => moveIndependently([-1, 0, 0], '水平断开独立移动（X-1）'),
      }),
      mk('X+1 →', {
        act: 'disconnect-x-pos',
        ariaLabel: '水平断开并向 X+1 移动',
        title: '断开连接并沿 X 轴 +1 格独立移动',
        onclick: () => moveIndependently([1, 0, 0], '水平断开独立移动（X+1）'),
      }),
      mk('↑ Z-1', {
        act: 'disconnect-z-neg',
        ariaLabel: '水平断开并向 Z-1 移动',
        title: '断开连接并沿 Z 轴 -1 格独立移动',
        onclick: () => moveIndependently([0, 0, -1], '水平断开独立移动（Z-1）'),
      }),
      mk('↓ Z+1', {
        act: 'disconnect-z-pos',
        ariaLabel: '水平断开并向 Z+1 移动',
        title: '断开连接并沿 Z 轴 +1 格独立移动',
        onclick: () => moveIndependently([0, 0, 1], '水平断开独立移动（Z+1）'),
      }),
      mk('拆回待选区', {
        act: 'return-to-tray',
        title: '将选中零件从模型拆下并放回待选区',
        onclick: () => returnPartsToTray(),
      }),
    ]);
    wrap.append(discWrap);

    // 删除：先列出会断开的后续组件，允许显式保留为未连接（PRD §6）
    const delWrap = el(d, 'div', { class: 'wb-asm-danger' });
    const confirmBox = el(d, 'div', { class: 'wb-asm-danger-confirm', hidden: true });
    const del = mk('删除/拆下', {
      onclick: () => { confirmBox.hidden = !confirmBox.hidden; },
    });
    confirmBox.append(
      el(d, 'p', { class: 'wb-asm-danger-text', text: vm.actions.detach.text }),
      el(d, 'div', { class: 'wb-asm-danger-actions' }, [
        el(d, 'button', {
          type: 'button', class: 'wb-asm-btn wb-asm-btn--danger', 'aria-label': '确认删除并保留为未连接',
          onclick: () => {
            const res = doc.commitTransaction({ label: '删除零件', ops: [{ op: 'remove-parts', ids: vm.partIds }] });
            if (!res.ok) { flash?.(res.errors?.[0]?.msg || '删除失败', true); return; }
            setSelection?.([]);
            scene?.setSelectionVisual?.([]);
            if (vm.actions.detach.hasDetach) flash?.(`已删除，${vm.actions.detach.ids.length} 件保留为未连接`, false);
          },
        }, [el(d, 'span', { text: '删除并保留为未连接' })]),
        el(d, 'button', {
          type: 'button', class: 'wb-asm-btn wb-asm-btn--ghost', 'aria-label': '取消删除',
          onclick: () => { confirmBox.hidden = true; },
        }, [el(d, 'span', { text: '取消' })]),
      ]),
    );
    delWrap.append(del, confirmBox);
    wrap.append(delWrap);
    return wrap;
  }

  paint();

  return {
    render: paint,
    /** 试玩模式调用：true 时隐藏属性浮层（关节面板接管右侧） */
    setSuspended(next) { suspended = Boolean(next); paint(); },
    focusFirstField() {
      const input = body.querySelector('[data-wb-asm-field="pose-x"]');
      if (input) input.focus();
    },
    get element() { return root; },
    dispose() { off(); offSel(); root.remove(); },
  };
}

/**
 * 移动已连接件的轻量选择（PRD §6）。
 * 返回三选一：'component' | 'break' | 'cancel'。若组件仍固定到主体，返回 { kind:'blocked', reason }。
 */
export function resolveMoveChoice({ engine, model, id } = {}) {
  if (!engine) return { kind: 'blocked', reason: '引擎不可用，无法求刚体组件' };
  const comp = engine.getRigidComponent ? engine.getRigidComponent(id, model) : null;
  if (!comp || !comp.ok) return { kind: 'blocked', reason: comp?.reason || '无法求出固定组件' };
  const total = (model?.parts || []).length;
  if (total > 1 && comp.ids.length >= total) {
    return { kind: 'blocked', reason: '该组件仍被固定', ids: comp.ids };
  }
  return { kind: 'choice', ids: comp.ids, rootId: comp.rootId, joints: comp.joints || [] };
}

/**
 * 轻量选择弹层 DOM。放在 explorer 层，不锁页面滚动之外的东西。
 * onPick('component'|'break'|'cancel')
 */
export function createMoveChoicePopup({ mount, flash } = {}) {
  const d = mount.ownerDocument;
  const root = el(d, 'div', {
    class: 'wb-asm-popover wb-asm-card', hidden: true, role: 'dialog', 'aria-modal': 'false', 'aria-label': '移动已连接零件',
  });
  const title = el(d, 'p', { class: 'wb-asm-popover-title' });
  const note = el(d, 'p', { class: 'wb-asm-hint' });
  let onPick = null;
  const mk = (label, kind) => el(d, 'button', {
    type: 'button', class: 'wb-asm-btn', 'aria-label': label,
    onclick: () => { hide(); onPick?.(kind); },
  }, [el(d, 'span', { text: label })]);
  root.append(title, note, el(d, 'div', { class: 'wb-asm-popover-actions' }, [
    mk('移动整个固定组件', 'component'),
    mk('断开选定连接后移动', 'break'),
    mk('取消', 'cancel'),
  ]));
  mount.append(root);

  function hide() { root.hidden = true; }
  function open({ part, model, engine }) {
    const res = resolveMoveChoice({ engine, model, id: part.id });
    if (res.kind === 'blocked') {
      flash?.(res.reason, true);
      return false;
    }
    quick = res;
    title.textContent = `移动 ${part.id}（${part.part}）`;
    note.textContent = `固定组件共 ${res.ids.length} 件；选「断开」只断开本次移动涉及的连接。`;
    root.hidden = false;
    return true;
  }
  let quick = null;
  return {
    open,
    close: hide,
    get result() { return quick; },
    setHandler(fn) { onPick = fn; },
    get element() { return root; },
    dispose() { root.remove(); },
  };
}
