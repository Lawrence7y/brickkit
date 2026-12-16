/**
 * @fileoverview Phase 39 (A): 字段级增量检查器（只读、无授权决策）。
 *
 * `createFieldDeltaInspector(model, catalog)` 在创建时冻结基线快照（按实例 ID 索引），
 * 仅暴露 `inspect(changes)`：把若干成员的完整几何位姿 *同时* 叠加到真实基线模型上，
 * 独立比较字段级差异，返回 `{ ok, errors, deltas:[{ partId, fields }] }`。
 *
 * 字段口径（与 Phase 39 契约一致）：
 *   - identity  零件设计编号（part）；
 *   - color     实际颜色（默认仅当候选显式给出 color 时用于检测）；
 *   - position  at / rootAt / snot 层；
 *   - orientation rot / up 以及显式 snap 记录声明的朝向；
 *   - connection 实际变化的邻居/连接器端点对（stud/receptor/under，含非成员固定支撑端点），
 *                以及声明性 snap.on / 显式锚点（含 along）变化。
 *
 * 关键约束：
 *   - 不复制连接器数学：复用 partConnectors / connectorPairMatches / rimTyreMatches /
 *     doorHingeMatches / resolveMatchingSnapPairs / boxesSignature 等核心与 group-geometry 原语；
 *   - 不信任调用方任何 boundaryPairs / 权限 / 证据字段，只比较真实几何；
 *   - 基线缓存不可变，只读复用；不在候选上重建全量 all-pairs；
 *   - 隐式 ↔ 显式 snap 归一化不产生虚假变化；共同刚体移动成员的内部接口不变；
 *   - 结构畸形输入返回紧凑结构化错误，不抛出异常；物理上不可能的合理提案仍返回增量
 *     （由物理引擎与字段守卫决定可行性）；
 *   - 不导入 trials / planner（避免循环依赖），不包含任何 sidecar 授权逻辑。
 */
import { partBoxes } from '../collision/boxes.js';
import {
  partConnectors,
  connectorPairMatches,
  rimTyreMatches,
  doorHingeMatches,
} from '../connectors/matching.js';
import { ROTS, UPS } from '../geom/transforms.js';
import {
  resolveMatchingSnapPairs,
  boxesSignature,
  isObj,
  finite,
  byString,
  cleanId,
  getDef,
  distStuds,
} from './group-geometry.js';

const POSE_KEYS = new Set(['part', 'at', 'rootAt', 'rot', 'up', 'snot', 'snap']);
const ALLOWED_AFTER_KEYS = new Set([...POSE_KEYS, 'color']);
const SNAP_KEYS = new Set(['on', 'stud', 'receptor', 'under', 'rot', 'up', 'along']);
const MECHANISM_META_KEYS = new Set([
  'pose', 'mechanism', 'mechanisms', 'motion', 'motions', 'rails', 'travel',
  'connectorFrame', 'connectors',
]);

/** 与核心 `distStuds` 口径一致的位置容差（格·米制）。 */
const POS_EPS = 1e-4;
/** 标量/层深度容差（与 r6 精度一致）。 */
const NUM_EPS = 1e-6;
/** 连接器只能出现在包围盒近旁；仅用于过滤，判定仍交给真实连接器助手。 */
const BOX_MARGIN = 1.0;
const MAX_ERRORS = 64;
const FIELD_ORDER = ['identity', 'color', 'position', 'orientation', 'connection'];

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const round6 = (v) => Math.round(v * 1e6) / 1e6 || 0;

function issue(code, msg, partId) {
  const out = { code, msg };
  if (typeof partId === 'string' && partId) out.partId = partId;
  return out;
}

function sortIssues(list) {
  const sorted = list.slice().sort((a, b) =>
    byString(a.partId || '', b.partId || '')
    || byString(a.code || '', b.code || '')
    || byString(a.msg || '', b.msg || ''));
  const out = [];
  let prev = null;
  for (const it of sorted) {
    const key = `${it.partId || ''}\u0000${it.code || ''}\u0000${it.msg || ''}`;
    if (key === prev) continue;
    prev = key;
    out.push(it);
    if (out.length >= MAX_ERRORS) break;
  }
  return out;
}

function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = cloneJson(value[k]);
    }
    return out;
  }
  return value;
}

function stableJson(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort(byString).map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

const sameScalar = (a, b) => {
  const aNil = a === undefined || a === null;
  const bNil = b === undefined || b === null;
  if (aNil || bNil) return aNil && bNil;
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a === 'object') return stableJson(a) === stableJson(b);
  return false;
};

const sameVec3 = (a, b) => distStuds(a, b) <= POS_EPS;

function validVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every(finite);
}

function normalizeRot(raw) {
  if (raw === undefined) return { ok: true, value: 0 };
  if (ROTS.includes(raw)) return { ok: true, value: raw };
  return { ok: false };
}

function normalizeUp(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: '+y' };
  if (UPS.includes(raw)) return { ok: true, value: raw };
  return { ok: false };
}

function normalizeSnot(raw) {
  if (raw === undefined) return { ok: true, value: 0 };
  if (finite(raw)) return { ok: true, value: raw };
  return { ok: false };
}

/** 解析 snap 记录；候选严格拒绝未知键/残缺索引，基线宽容未知键（与 normalizeSnapRecord 同口径）。 */
function parseSnap(raw, selfId, knownIds, strict) {
  if (!isObj(raw)) return { ok: false, code: 'invalid-snap', msg: 'snap 必须是对象' };
  if (strict) {
    for (const k of Object.keys(raw)) {
      if (!SNAP_KEYS.has(k)) return { ok: false, code: 'invalid-snap', msg: `snap 含未知键 ${k}` };
    }
  }
  if (typeof raw.on !== 'string' || !raw.on || cleanId(raw.on) !== raw.on) {
    return { ok: false, code: 'invalid-snap-on', msg: 'snap.on 必须是合法实例 ID 字符串' };
  }
  if (knownIds && !knownIds.has(raw.on)) {
    return { ok: false, code: 'invalid-snap-on', msg: `snap.on 指向不存在的实例 ${raw.on}` };
  }
  if (raw.on === selfId) {
    return { ok: false, code: 'invalid-snap-self', msg: 'snap.on 不能指向自身' };
  }
  if (hasOwn(raw, 'under') && typeof raw.under !== 'boolean') {
    return { ok: false, code: 'invalid-snap', msg: 'snap.under 必须是布尔值' };
  }
  const hasStud = hasOwn(raw, 'stud');
  const hasRec = hasOwn(raw, 'receptor');
  if (hasStud !== hasRec) {
    return { ok: false, code: 'invalid-snap', msg: 'snap 显式索引必须同时包含 stud 与 receptor' };
  }
  let stud;
  let receptor;
  if (hasStud) {
    if (!Number.isInteger(raw.stud) || raw.stud < 0 || !Number.isInteger(raw.receptor) || raw.receptor < 0) {
      return { ok: false, code: 'invalid-snap-index', msg: 'snap.stud/receptor 必须是非负整数' };
    }
    stud = raw.stud;
    receptor = raw.receptor;
  }
  if (hasOwn(raw, 'rot') && !ROTS.includes(raw.rot)) {
    return { ok: false, code: 'invalid-snap', msg: 'snap.rot 必须是 0/90/180/270' };
  }
  if (hasOwn(raw, 'up') && !UPS.includes(raw.up)) {
    return { ok: false, code: 'invalid-snap', msg: 'snap.up 不是合法朝向' };
  }
  const hasAlong = hasOwn(raw, 'along');
  if (hasAlong && !finite(raw.along)) {
    return { ok: false, code: 'invalid-snap', msg: 'snap.along 必须是有限数字' };
  }
  return {
    ok: true,
    snap: {
      on: raw.on,
      under: raw.under === true,
      hasIndices: hasStud,
      stud,
      receptor,
      rot: hasOwn(raw, 'rot') ? raw.rot : undefined,
      up: hasOwn(raw, 'up') ? raw.up : undefined,
      hasAlong,
      along: hasAlong ? raw.along : 0,
    },
  };
}

function boxesNear(a, b, margin = BOX_MARGIN) {
  if (!a || !a.length || !b || !b.length) return true;
  for (const A of a) {
    for (const B of b) {
      if (A.x0 - margin <= B.x1 && B.x0 - margin <= A.x1
        && A.y0 - margin <= B.y1 && B.y0 - margin <= A.y1
        && A.z0 - margin <= B.z1 && B.z0 - margin <= A.z1) return true;
    }
  }
  return false;
}

function boundsOf(boxes) {
  if (!Array.isArray(boxes) || boxes.length === 0) return null;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const b of boxes) {
    if (b.x0 < x0) x0 = b.x0;
    if (b.x1 > x1) x1 = b.x1;
    if (b.y0 < y0) y0 = b.y0;
    if (b.y1 > y1) y1 = b.y1;
    if (b.z0 < z0) z0 = b.z0;
    if (b.z1 > z1) z1 = b.z1;
  }
  return { x0, x1, y0, y1, z0, z1 };
}

function boundsNear(a, b, margin = BOX_MARGIN) {
  if (!a || !b) return true;
  return a.x0 - margin <= b.x1 && b.x0 - margin <= a.x1
    && a.y0 - margin <= b.y1 && b.y0 - margin <= a.y1
    && a.z0 - margin <= b.z1 && b.z0 - margin <= a.z1;
}

function pseudoPart(id, part, pose, meta) {
  const out = {
    id,
    part,
    at: [pose.at[0], pose.at[1], pose.at[2]],
    rot: pose.rot,
    up: pose.up,
    snot: pose.snot,
  };
  if (meta && meta.connectorFrame !== undefined) out.connectorFrame = meta.connectorFrame;
  if (meta && meta.pose !== undefined) out.pose = meta.pose;
  return out;
}

/**
 * 为两个实例（真实连接器）生成对称、与参数顺序无关的接口端点描述符。
 * 只比较本地接口索引/种类，不比较世界坐标；`under` 由「谁提供凸点」天然编码。
 */
function addPairDescriptors(out, A, B) {
  const ca = A.conn;
  const cb = B.conn;
  if (!ca || !cb) return;
  for (const s of ca.studs || []) {
    for (const r of cb.receptors || []) {
      if (s.kind === 'rim' && r.kind === 'tyre') {
        if (rimTyreMatches(s, A.def, r, B.def)) {
          out.add(JSON.stringify(['rim', A.id, s.index, B.id, r.index]));
        }
      } else if (connectorPairMatches(s, r)) {
        out.add(JSON.stringify(['stud', A.id, s.index, s.kind, B.id, r.index, r.kind]));
      }
    }
  }
  for (const s of cb.studs || []) {
    for (const r of ca.receptors || []) {
      if (s.kind === 'rim' && r.kind === 'tyre') {
        if (rimTyreMatches(s, B.def, r, A.def)) {
          out.add(JSON.stringify(['rim', B.id, s.index, A.id, r.index]));
        }
      } else if (connectorPairMatches(s, r)) {
        out.add(JSON.stringify(['stud', B.id, s.index, s.kind, A.id, r.index, r.kind]));
      }
    }
  }
  if (doorHingeMatches(A.pseudo, A.def, B.pseudo, B.def)) {
    const a = A.id < B.id ? A.id : B.id;
    const b = A.id < B.id ? B.id : A.id;
    out.add(JSON.stringify(['door', a, b]));
  }
}

function pairKeyOf(a, b) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/* ------------------------------------------------------------------ */
/* 基线冻结                                                           */
/* ------------------------------------------------------------------ */

function buildBaseline(model, catalog) {
  const errors = [];
  const unverified = [];
  const byId = new Map();

  if (!isObj(model)) {
    errors.push(issue('baseline-model-invalid', '模型必须是对象'));
    return { errors, unverified, byId, parts: [], ids: [] };
  }
  if (!Array.isArray(model.parts)) {
    errors.push(issue('baseline-model-invalid', '模型 parts 必须是数组'));
    return { errors, unverified, byId, parts: [], ids: [] };
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(issue('baseline-catalog-invalid', '目录缺少 parts 定义表'));
    return { errors, unverified, byId, parts: [], ids: [] };
  }

  // 1) 冻结基础字段与几何快照；拒绝重复/非法实例 ID。
  for (const raw of model.parts) {
    if (!isObj(raw)) {
      errors.push(issue('baseline-part-invalid', '模型包含非对象零件条目'));
      continue;
    }
    const rawId = raw.id;
    const id = typeof rawId === 'string' ? cleanId(rawId) : null;
    if (!id || id !== rawId) {
      errors.push(issue('baseline-invalid-part-id', '零件实例 ID 缺失或非法'));
      continue;
    }
    if (byId.has(id)) {
      errors.push(issue('baseline-duplicate-part-id', `模型存在重复实例 ID ${id}`, id));
      continue;
    }
    if (typeof raw.part !== 'string' || !raw.part) {
      errors.push(issue('baseline-part-invalid', `实例 ${id} 缺少零件设计编号 part`, id));
      continue;
    }
    if (!validVec3(raw.at)) {
      errors.push(issue('baseline-pose-invalid', `实例 ${id} 的 at 不是三个有限数字`, id));
      continue;
    }
    const rot = normalizeRot(raw.rot);
    if (!rot.ok) {
      errors.push(issue('baseline-pose-invalid', `实例 ${id} 的 rot 非法`, id));
      continue;
    }
    const up = normalizeUp(raw.up);
    if (!up.ok) {
      errors.push(issue('baseline-pose-invalid', `实例 ${id} 的 up 非法`, id));
      continue;
    }
    const snot = normalizeSnot(raw.snot);
    if (!snot.ok) {
      errors.push(issue('baseline-pose-invalid', `实例 ${id} 的 snot 非法`, id));
      continue;
    }
    let hasRootAt = false;
    let rootAt;
    if (raw.rootAt !== undefined) {
      if (!validVec3(raw.rootAt)) {
        errors.push(issue('baseline-pose-invalid', `实例 ${id} 的 rootAt 不是三个有限数字`, id));
        continue;
      }
      hasRootAt = true;
      rootAt = [raw.rootAt[0], raw.rootAt[1], raw.rootAt[2]];
    }

    // 元数据快照（除几何字段外的全部自有字段，深拷贝冻结）。
    const meta = {};
    for (const k of Object.keys(raw)) {
      if (ALLOWED_AFTER_KEYS.has(k) || k === 'id') continue;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      meta[k] = cloneJson(raw[k]);
    }

    const pose = {
      part: raw.part,
      at: [raw.at[0], raw.at[1], raw.at[2]],
      rootAt,
      hasRootAt,
      rot: rot.value,
      up: up.value,
      snot: snot.value,
      snap: null,
    };
    let snapError = null;
    if (raw.snap !== undefined) {
      const parsed = parseSnap(raw.snap, id, null, false); // 结构校验；snap.on 引用在第二遍检查
      if (!parsed.ok) {
        snapError = parsed;
      } else {
        pose.snap = parsed.snap;
      }
    }

    const entry = {
      id,
      part: raw.part,
      color: hasOwn(raw, 'color') ? cloneJson(raw.color) : undefined,
      pose,
      meta,
      snapError,
      def: null,
      conn: null,
      boxes: null,
      bounds: null,
      pseudo: null,
    };
    byId.set(id, entry);
  }

  // 2) 第二遍：snap.on 引用校验（需要完整 ID 集合）+ 目录定义 + 真实几何缓存。
  const knownIds = new Set(byId.keys());
  for (const entry of byId.values()) {
    if (entry.snapError) continue;
    if (entry.pose.snap && !knownIds.has(entry.pose.snap.on)) {
      entry.snapError = { code: 'invalid-snap-on', msg: `snap.on 指向不存在的实例 ${entry.pose.snap.on}` };
      entry.pose.snap = null;
    }
  }
  const parts = [];
  for (const entry of byId.values()) {
    const def = getDef(catalog, entry.part);
    if (!def) {
      unverified.push(issue('baseline-definition-missing', `实例 ${entry.id} 的零件 ${entry.part} 在目录中缺少定义`, entry.id));
      parts.push(entry);
      continue;
    }
    entry.def = def;
    entry.pseudo = pseudoPart(entry.id, entry.part, entry.pose, entry.meta);
    try {
      entry.conn = partConnectors(entry.pseudo, def);
    } catch (e) {
      unverified.push(issue('baseline-geometry-failed', `实例 ${entry.id} 的连接器构造失败：${e?.message || String(e)}`, entry.id));
      entry.conn = null;
    }
    try {
      entry.boxes = partBoxes(entry.pseudo, def);
      entry.bounds = boundsOf(entry.boxes);
    } catch (e) {
      unverified.push(issue('baseline-geometry-failed', `实例 ${entry.id} 的碰撞盒构造失败：${e?.message || String(e)}`, entry.id));
      entry.boxes = null;
      entry.bounds = null;
    }
    parts.push(entry);
  }

  parts.sort((a, b) => byString(a.id, b.id));
  const ids = parts.map((p) => p.id);

  // 3) 基线真实接口端点（含非成员/固定支撑；一次性全对计算，按包围盒近邻过滤）。
  const incident = new Map(); // pid -> Map<neighborId, string[]>
  for (const id of ids) incident.set(id, new Map());
  const flat = new Map(); // pid -> sorted string[]

  if (unverified.length === 0) {
    for (let i = 0; i < parts.length; i += 1) {
      const A = parts[i];
      for (let j = i + 1; j < parts.length; j += 1) {
        const B = parts[j];
        if (!boundsNear(A.bounds, B.bounds)) continue;
        if (!boxesNear(A.boxes, B.boxes)) continue;
        let set;
        try {
          set = new Set();
          addPairDescriptors(set, A, B);
        } catch (e) {
          unverified.push(issue('baseline-pair-failed', `基线连接对 ${A.id}<->${B.id} 计算失败：${e?.message || String(e)}`, A.id));
          continue;
        }
        if (set.size === 0) continue;
        const descs = [...set].sort(byString);
        incident.get(A.id).set(B.id, descs);
        incident.get(B.id).set(A.id, descs);
      }
    }
    for (const id of ids) {
      const set = new Set();
      for (const list of incident.get(id).values()) for (const d of list) set.add(d);
      flat.set(id, [...set].sort(byString));
    }
  }

  // 隐式 snap 子件索引：当父件位姿变化时，未变化子件的推断锚点也可能改变。
  const implicitChildren = new Map();
  for (const entry of byId.values()) {
    const snap = entry.pose.snap;
    if (!snap || snap.hasIndices) continue;
    if (!implicitChildren.has(snap.on)) implicitChildren.set(snap.on, new Set());
    implicitChildren.get(snap.on).add(entry.id);
  }

  const baseline = {
    errors,
    unverified,
    byId,
    parts,
    ids,
    incident,
    flat,
    catalog,
    knownIds,
    implicitChildren,
  };
  return baseline;
}

/* ------------------------------------------------------------------ */
/* 声明性锚点（implicit / explicit snap 归一化）                       */
/* ------------------------------------------------------------------ */

function anchorKey(anchor) {
  if (!anchor) return 'none';
  if (anchor.unresolved) {
    return JSON.stringify(['anchor-unresolved', anchor.on, anchor.under ? 1 : 0, anchor.along]);
  }
  return JSON.stringify([
    'anchor',
    anchor.on,
    anchor.under ? 1 : 0,
    anchor.along,
    anchor.studProvider,
    anchor.studIndex,
    anchor.recProvider,
    anchor.recIndex,
  ]);
}

function explicitAnchor(partId, snap, stud, receptor) {
  const under = snap.under === true;
  return {
    on: snap.on,
    under,
    along: round6(snap.hasAlong ? snap.along : 0),
    studProvider: under ? partId : snap.on,
    studIndex: under ? receptor : stud,
    recProvider: under ? snap.on : partId,
    recIndex: under ? stud : receptor,
  };
}

/**
 * 计算某实例声明性锚点的规范化键。
 * overlay=null 使用冻结基线；overlay=Map 使用候选覆盖后的几何与真实父件位姿。
 * 返回 { ok:true, key } 或 { ok:false, code, msg }（仅基线损坏时）。
 */
function declaredAnchorKey(baseline, partId, overlay) {
  const baseEntry = baseline.byId.get(partId);
  const isOverlay = overlay !== null;
  let snap;
  let boxes;
  let pose;
  let meta;
  let partDesign;
  let childDef;
  if (isOverlay) {
    const ov = overlay.get(partId);
    if (!ov) return { ok: false, code: 'internal-missing-overlay', msg: `缺少 ${partId} 的覆盖几何` };
    snap = ov.pose.snap;
    boxes = ov.boxes;
    pose = ov.pose;
    meta = ov.meta;
    partDesign = ov.part;
    childDef = ov.def;
    if (ov.snapError) return { ok: false, code: ov.snapError.code, msg: ov.snapError.msg };
  } else {
    snap = baseEntry.pose.snap;
    boxes = baseEntry.boxes;
    pose = baseEntry.pose;
    meta = baseEntry.meta;
    partDesign = baseEntry.part;
    childDef = baseEntry.def;
    if (baseEntry.snapError) {
      const e = baseEntry.snapError;
      return { ok: false, code: `baseline-${e.code}`, msg: `基线 snap 记录损坏：${e.msg}` };
    }
  }
  if (!snap) return { ok: true, key: 'none' };

  const lookupPose = (id) => {
    if (isOverlay && overlay.has(id)) {
      const o = overlay.get(id);
      return { part: o.part, pose: o.pose, meta: o.meta, def: o.def, boxes: o.boxes, conn: o.conn, snapError: o.snapError };
    }
    const b = baseline.byId.get(id);
    if (!b) return null;
    return { part: b.part, pose: b.pose, meta: b.meta, def: b.def, boxes: b.boxes, conn: b.conn, snapError: b.snapError };
  };

  if (!isOverlay) {
    if (snap.rot !== undefined && snap.rot !== pose.rot) {
      return { ok: false, code: 'baseline-snap-invalid', msg: '基线 snap.rot 与实例 rot 不一致' };
    }
    if (snap.up !== undefined && snap.up !== pose.up) {
      return { ok: false, code: 'baseline-snap-invalid', msg: '基线 snap.up 与实例 up 不一致' };
    }
  }

  if (snap.hasIndices) {
    // 基线显式索引的有效性（越界/不再配对属于基线损坏）；候选已在别处校验并拦截。
    if (!isOverlay) {
      const parent = lookupPose(snap.on);
      if (!parent || !parent.def || !parent.conn || !baseEntry.conn) {
        return { ok: false, code: 'baseline-snap-invalid', msg: `基线 snap 无法解析父件 ${snap.on} 的连接器` };
      }
      const pList = snap.under ? parent.conn.receptors || [] : parent.conn.studs || [];
      const sList = snap.under ? baseEntry.conn.studs || [] : baseEntry.conn.receptors || [];
      const pEnd = pList[snap.stud];
      const sEnd = sList[snap.receptor];
      if (!pEnd || !sEnd) {
        return { ok: false, code: 'baseline-snap-index', msg: `基线 snap 显式索引越界（${snap.stud}/${snap.receptor}）` };
      }
      const first = snap.under ? sEnd : pEnd;
      const second = snap.under ? pEnd : sEnd;
      if (!connectorPairMatches(first, second)) {
        return { ok: false, code: 'baseline-snap-index', msg: '基线 snap 显式接口不再配对' };
      }
    }
    return { ok: true, key: anchorKey(explicitAnchor(partId, snap, snap.stud, snap.receptor)) };
  }

  // 隐式 snap：用真实连接器 + snapPart 盒几何复现解析（与现有引擎同口径）。
  const parent = lookupPose(snap.on);
  if (!parent || !parent.def || !boxes) {
    if (!isOverlay) return { ok: false, code: 'baseline-snap-unresolvable', msg: `基线隐式 snap 的父件 ${snap.on} 缺少有效几何` };
    return { ok: true, key: anchorKey({ on: snap.on, under: snap.under === true, along: round6(snap.along), unresolved: true }) };
  }
  let childBoxesSig;
  try {
    childBoxesSig = boxesSignature(boxes);
  } catch {
    childBoxesSig = null;
  }
  if (!childBoxesSig) {
    if (!isOverlay) return { ok: false, code: 'baseline-snap-unresolvable', msg: '基线隐式 snap 无法计算子件盒签名' };
    return { ok: true, key: anchorKey({ on: snap.on, under: snap.under === true, along: round6(snap.along), unresolved: true }) };
  }
  const childPseudo = pseudoPart(partId, partDesign, pose, meta);
  const parentPseudo = pseudoPart(snap.on, parent.part, parent.pose, parent.meta);
  if (!childDef) {
    if (!isOverlay) return { ok: false, code: 'baseline-snap-unresolvable', msg: `基线隐式 snap 的子件 ${partId} 缺少定义` };
    return { ok: true, key: anchorKey({ on: snap.on, under: snap.under === true, along: round6(snap.along), unresolved: true }) };
  }
  let matches;
  try {
    matches = resolveMatchingSnapPairs(childPseudo, childDef, childBoxesSig, parentPseudo, parent.def, {
      under: snap.under === true,
      ...(snap.hasAlong ? { along: snap.along } : {}),
    });
  } catch {
    matches = [];
  }
  if (!matches || matches.length === 0) {
    if (!isOverlay) {
      return { ok: false, code: 'baseline-snap-unresolvable', msg: `基线隐式 snap.on=${snap.on} 无法匹配唯一一致连接器对` };
    }
    return { ok: true, key: anchorKey({ on: snap.on, under: snap.under === true, along: round6(snap.along), unresolved: true }) };
  }
  const chosen = matches[0];
  const exact = explicitAnchor(partId, snap, chosen.stud, chosen.receptor);
  exact.under = chosen.under === true;
  return { ok: true, key: anchorKey(exact) };
}

/* ------------------------------------------------------------------ */
/* 单个候选条目的结构校验                                             */
/* ------------------------------------------------------------------ */

function parseChangeEntry(entry, baseline) {
  if (!isObj(entry)) {
    return { ok: false, errors: [issue('invalid-change-entry', 'changes 元素必须是对象')] };
  }
  const errors = [];
  if (typeof entry.partId !== 'string' || !entry.partId || cleanId(entry.partId) !== entry.partId) {
    return { ok: false, errors: [issue('invalid-part-id', 'partId 必须是合法实例 ID 字符串')] };
  }
  const partId = entry.partId;
  const baseEntry = baseline.byId.get(partId);
  if (!baseEntry) {
    return { ok: false, errors: [issue('unknown-part-id', `partId ${partId} 不在基线模型中`, partId)] };
  }
  if (!isObj(entry.after)) {
    return { ok: false, errors: [issue('invalid-after', 'after 必须是完整几何位姿对象', partId)] };
  }
  const after = entry.after;

  // 伪造 ID：after.id 若存在必须与 partId 一致。
  if (hasOwn(after, 'id') && after.id !== partId) {
    errors.push(issue('forged-part-id', `after.id=${String(after.id)} 与 partId=${partId} 不一致`, partId));
  }

  // 非几何字段：只允许与基线元数据完全一致（禁止机制/元数据编辑）。
  for (const k of Object.keys(after)) {
    if (ALLOWED_AFTER_KEYS.has(k) || k === 'id') continue;
    const baseHas = hasOwn(baseEntry.meta, k);
    const baseVal = baseHas ? baseEntry.meta[k] : undefined;
    const same = baseHas ? stableJson(baseVal) === stableJson(after[k]) : after[k] === undefined;
    if (!same) {
      const code = MECHANISM_META_KEYS.has(k) ? 'mechanism-edit' : 'metadata-edit';
      errors.push(issue(code, `候选不得修改非几何字段 ${k}`, partId));
    }
  }

  // 零件设计编号
  if (typeof after.part !== 'string' || !after.part) {
    errors.push(issue('invalid-after-part', 'after.part 缺失或不是字符串', partId));
    return { ok: false, errors };
  }
  const def = getDef(baseline.catalog, after.part);
  if (!def) {
    errors.push(issue('unknown-definition', `候选零件设计 ${after.part} 在目录中不存在`, partId));
    return { ok: false, errors };
  }

  // 几何字段
  if (!validVec3(after.at)) {
    errors.push(issue('invalid-after-geometry', 'after.at 必须是三个有限数字', partId));
    return { ok: false, errors };
  }
  const rot = normalizeRot(after.rot);
  if (!rot.ok) errors.push(issue('invalid-orientation', 'after.rot 必须是 0/90/180/270', partId));
  const up = normalizeUp(after.up);
  if (!up.ok) errors.push(issue('invalid-orientation', 'after.up 不是合法朝向', partId));
  const snot = normalizeSnot(after.snot);
  if (!snot.ok) errors.push(issue('invalid-after-geometry', 'after.snot 必须是有限数字', partId));
  let hasRootAt = false;
  let rootAt;
  if (hasOwn(after, 'rootAt') && after.rootAt !== undefined) {
    if (!validVec3(after.rootAt)) {
      errors.push(issue('invalid-after-geometry', 'after.rootAt 必须是三个有限数字', partId));
    } else {
      hasRootAt = true;
      rootAt = [after.rootAt[0], after.rootAt[1], after.rootAt[2]];
    }
  }

  let snap = null;
  let snapError = null;
  if (hasOwn(after, 'snap') && after.snap !== undefined) {
    const parsed = parseSnap(after.snap, partId, baseline.knownIds, true);
    if (!parsed.ok) {
      snapError = parsed;
      errors.push(issue(parsed.code, parsed.msg, partId));
    } else {
      snap = parsed.snap;
    }
  }

  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    entry: {
      partId,
      baseEntry,
      part: after.part,
      def,
      color: hasOwn(after, 'color') ? after.color : undefined,
      hasColor: hasOwn(after, 'color'),
      pose: {
        part: after.part,
        at: [after.at[0], after.at[1], after.at[2]],
        rootAt,
        hasRootAt,
        rot: rot.value,
        up: up.value,
        snot: snot.value,
        snap,
      },
      snapError,
    },
  };
}

/* ------------------------------------------------------------------ */
/* inspect 主流程                                                     */
/* ------------------------------------------------------------------ */

function runInspect(baseline, changes) {
  if (baseline.errors.length) {
    return { ok: false, errors: sortIssues(baseline.errors), deltas: [] };
  }
  if (!Array.isArray(changes)) {
    return { ok: false, errors: [issue('invalid-change-list', 'changes 必须是数组')], deltas: [] };
  }
  if (changes.length === 0) {
    if (baseline.unverified.length) return { ok: false, errors: sortIssues(baseline.unverified), deltas: [] };
    return { ok: true, errors: [], deltas: [] };
  }
  if (baseline.unverified.length) {
    return { ok: false, errors: sortIssues(baseline.unverified), deltas: [] };
  }

  const errors = [];
  const parsedList = [];
  const seen = new Set();
  for (let i = 0; i < changes.length; i += 1) {
    const res = parseChangeEntry(changes[i], baseline);
    if (!res.ok) {
      for (const e of res.errors) errors.push(e);
      continue;
    }
    if (seen.has(res.entry.partId)) {
      errors.push(issue('duplicate-change', `changes 中重复给出实例 ${res.entry.partId}`, res.entry.partId));
      continue;
    }
    seen.add(res.entry.partId);
    parsedList.push(res.entry);
  }

  if (errors.length) return { ok: false, errors: sortIssues(errors), deltas: [] };

  parsedList.sort((a, b) => byString(a.partId, b.partId));
  const changedIds = parsedList.map((e) => e.partId);
  const changedSet = new Set(changedIds);

  // 1) 叠加覆盖几何：每个候选项只算一次连接器/碰撞盒（基线缓存只读复用）。
  const overlay = new Map();
  for (const item of parsedList) {
    const meta = item.baseEntry.meta;
    const pose = item.pose;
    const pseudo = pseudoPart(item.partId, item.part, pose, meta);
    let conn;
    let boxes;
    try {
      conn = partConnectors(pseudo, item.def);
    } catch (e) {
      errors.push(issue('candidate-geometry-failed', `候选 ${item.partId} 连接器构造失败：${e?.message || String(e)}`, item.partId));
      conn = null;
    }
    try {
      boxes = partBoxes(pseudo, item.def);
    } catch (e) {
      errors.push(issue('candidate-geometry-failed', `候选 ${item.partId} 碰撞盒构造失败：${e?.message || String(e)}`, item.partId));
      boxes = null;
    }
    overlay.set(item.partId, {
      part: item.part,
      def: item.def,
      color: item.hasColor ? item.color : item.baseEntry.color,
      pose,
      meta,
      snapError: item.snapError,
      conn,
      boxes,
      bounds: boxes ? boundsOf(boxes) : null,
      pseudo,
    });
  }
  if (errors.length) return { ok: false, errors: sortIssues(errors), deltas: [] };

  const overlayLookup = (id) => {
    if (overlay.has(id)) return overlay.get(id);
    return baseline.byId.get(id) || null;
  };

  // 2) 候选显式 snap 索引必须可推断（类型/范围）；物理不匹配留给增量与物理引擎。
  for (const item of parsedList) {
    const pose = item.pose;
    const snap = pose.snap;
    if (!snap || !snap.hasIndices) continue;
    const ov = overlay.get(item.partId);
    const parent = overlayLookup(snap.on);
    const parentConn = parent?.conn || null;
    const selfConn = ov.conn;
    if (!parentConn || !selfConn) {
      errors.push(issue('invalid-snap-index', `候选 ${item.partId} 的 snap 端点索引无法校验（父件或自身连接器缺失）`, item.partId));
      continue;
    }
    const pList = snap.under ? parentConn.receptors || [] : parentConn.studs || [];
    const sList = snap.under ? selfConn.studs || [] : selfConn.receptors || [];
    if (!pList[snap.stud] || !sList[snap.receptor]) {
      errors.push(issue(
        'invalid-snap-index',
        `候选 ${item.partId} 的 snap 显式索引越界（${snap.under ? 'under=true ' : ''}stud=${snap.stud}, receptor=${snap.receptor}）`,
        item.partId
      ));
    }
  }
  if (errors.length) return { ok: false, errors: sortIssues(errors), deltas: [] };

  // 3) 逐成员比较直接字段与声明性锚点。
  const fieldMap = new Map(); // partId -> Set<field>
  const addField = (partId, field) => {
    if (!fieldMap.has(partId)) fieldMap.set(partId, new Set());
    fieldMap.get(partId).add(field);
  };

  for (const item of parsedList) {
    const base = item.baseEntry;
    const ov = overlay.get(item.partId);
    const after = item.pose;

    // identity
    if (base.part !== after.part) addField(item.partId, 'identity');

    // color（实际颜色；仅在候选显式给出 color 或基线有值时可辨）
    const baseColor = base.color;
    const afterColor = ov.color;
    if (!sameScalar(baseColor, afterColor)) addField(item.partId, 'color');

    // position：at / rootAt / snot 层
    let posChanged = false;
    if (!sameVec3(base.pose.at, after.at)) posChanged = true;
    if (Math.abs((base.pose.snot ?? 0) - (after.snot ?? 0)) > NUM_EPS) posChanged = true;
    if (base.pose.hasRootAt !== after.hasRootAt) posChanged = true;
    else if (base.pose.hasRootAt && !sameVec3(base.pose.rootAt, after.rootAt)) posChanged = true;
    if (posChanged) addField(item.partId, 'position');

    // orientation：实际 rot/up + 显式 snap 声明的有效朝向
    let oriChanged = false;
    if (base.pose.rot !== after.rot || base.pose.up !== after.up) oriChanged = true;
    const effectiveSnapRot = (pose) => {
      if (pose.snap && pose.snap.rot !== undefined) return pose.snap.rot;
      return pose.rot;
    };
    const effectiveSnapUp = (pose) => {
      if (pose.snap && pose.snap.up !== undefined) return pose.snap.up;
      return pose.up;
    };
    if (effectiveSnapRot(base.pose) !== effectiveSnapRot(after)) oriChanged = true;
    if (effectiveSnapUp(base.pose) !== effectiveSnapUp(after)) oriChanged = true;
    if (oriChanged) addField(item.partId, 'orientation');

    // 声明性锚点（baseline snap 损坏时按结构化错误拒绝，不静默当作无变化）
    const baseAnchor = declaredAnchorKey(baseline, item.partId, null);
    if (!baseAnchor.ok) {
      errors.push(issue(baseAnchor.code, baseAnchor.msg, item.partId));
    }
    const afterAnchor = declaredAnchorKey(baseline, item.partId, overlay);
    if (!afterAnchor.ok) {
      errors.push(issue(afterAnchor.code, afterAnchor.msg, item.partId));
    } else if (baseAnchor.ok && baseAnchor.key !== afterAnchor.key) {
      addField(item.partId, 'connection');
    }
  }
  // 3b) 父件位姿变化的未变化子件：若其隐式 snap 的推断锚点改变，同样计入 connection。
  for (const mId of changedIds) {
    const kids = baseline.implicitChildren.get(mId);
    if (!kids) continue;
    for (const kid of [...kids].sort(byString)) {
      if (changedSet.has(kid)) continue;
      const baseAnchor = declaredAnchorKey(baseline, kid, null);
      if (!baseAnchor.ok) {
        errors.push(issue(baseAnchor.code, baseAnchor.msg, kid));
        continue;
      }
      const afterAnchor = declaredAnchorKey(baseline, kid, overlay);
      if (!afterAnchor.ok) {
        errors.push(issue(afterAnchor.code, afterAnchor.msg, kid));
        continue;
      }
      if (baseAnchor.key !== afterAnchor.key) addField(kid, 'connection');
    }
  }
  if (errors.length) return { ok: false, errors: sortIssues(errors), deltas: [] };

  // 4) 实际连接器端点对：只重算涉及变化成员的配对（O(k·n)，非全量 all-pairs）。
  const afterNeighbors = new Map(); // pid -> Map<neighborId, string[]>
  const processedPairs = new Set();
  const ensureAfterNeighbor = (pid) => {
    if (!afterNeighbors.has(pid)) afterNeighbors.set(pid, new Map());
    return afterNeighbors.get(pid);
  };
  for (const mId of changedIds) {
    for (const qId of baseline.ids) {
      if (qId === mId) continue;
      const key = pairKeyOf(mId, qId);
      if (processedPairs.has(key)) continue;
      processedPairs.add(key);
      const mEntry = overlay.get(mId);
      if (!mEntry) continue;
      // 过滤：包围盒近旁才可能有真实接口；判定交给连接器助手。
      const mOv = mEntry;
      const qIsChanged = overlay.has(qId);
      const qBounds = qIsChanged ? overlay.get(qId).bounds : baseline.byId.get(qId)?.bounds;
      const qBoxes = qIsChanged ? overlay.get(qId).boxes : baseline.byId.get(qId)?.boxes;
      const pA = {
        id: mId,
        def: mOv.def,
        conn: mOv.conn,
        pseudo: mOv.pseudo,
      };
      const qEntryFull = qIsChanged ? overlay.get(qId) : baseline.byId.get(qId);
      const pB = {
        id: qId,
        def: qEntryFull.def,
        conn: qEntryFull.conn,
        pseudo: qEntryFull.pseudo,
      };
      if (!boundsNear(mOv.bounds, qBounds)) continue;
      if (!boxesNear(mOv.boxes, qBoxes)) continue;
      let descs = [];
      try {
        const set = new Set();
        addPairDescriptors(set, pA, pB);
        descs = [...set].sort(byString);
      } catch (e) {
        errors.push(issue('candidate-pair-failed', `候选连接对 ${mId}<->${qId} 计算失败：${e?.message || String(e)}`, mId));
        continue;
      }
      if (descs.length === 0) continue;
      ensureAfterNeighbor(mId).set(qId, descs);
      ensureAfterNeighbor(qId).set(mId, descs);
    }
  }
  if (errors.length) return { ok: false, errors: sortIssues(errors), deltas: [] };

  // 受影响集合：变化成员 + 基线邻居（含固定支撑等非成员）+ 新近邻。
  const affected = new Set(changedIds);
  for (const mId of changedIds) {
    const baseMap = baseline.incident.get(mId);
    if (baseMap) for (const qId of baseMap.keys()) affected.add(qId);
    const afterMap = afterNeighbors.get(mId);
    if (afterMap) for (const qId of afterMap.keys()) affected.add(qId);
  }

  const afterFlatFor = (pid) => {
    const set = new Set();
    const isChanged = changedSet.has(pid);
    if (!isChanged) {
      // 未变化成员：保留与未变化邻居的基线接口对；与变化成员的配对全部重算。
      const baseMap = baseline.incident.get(pid);
      if (baseMap) {
        for (const [qId, descs] of baseMap) {
          if (changedSet.has(qId)) continue;
          for (const d of descs) set.add(d);
        }
      }
    }
    const afterMap = afterNeighbors.get(pid);
    if (afterMap) {
      for (const descs of afterMap.values()) for (const d of descs) set.add(d);
    }
    return [...set].sort(byString);
  };

  const sortedAffected = [...affected].sort(byString);
  for (const pid of sortedAffected) {
    const before = baseline.flat.get(pid) || [];
    const after = afterFlatFor(pid);
    if (before.length !== after.length) {
      addField(pid, 'connection');
      continue;
    }
    let same = true;
    for (let i = 0; i < before.length; i += 1) {
      if (before[i] !== after[i]) {
        same = false;
        break;
      }
    }
    if (!same) addField(pid, 'connection');
  }

  // 5) 生成确定性排序的增量（只列有变化字段的实例；成员与非成员同表）。
  const deltas = [];
  const deltaIds = [...fieldMap.keys()].sort(byString);
  for (const pid of deltaIds) {
    const set = fieldMap.get(pid);
    if (!set || set.size === 0) continue;
    const fields = FIELD_ORDER.filter((f) => set.has(f)).sort(byString);
    if (fields.length) deltas.push({ partId: pid, fields });
  }
  return { ok: true, errors: [], deltas };
}

/**
 * 创建字段级增量检查器（同步、只读、确定性）。
 *
 * @param {object} model 基线模型（读取后冻结快照，不修改输入）
 * @param {object} catalog 目录 `{ parts, colors }`
 * @returns {{ inspect: (changes: Array<{partId: string, after: object}>) => {ok: boolean, errors: Array<{code:string,msg:string,partId?:string}>, deltas: Array<{partId:string,fields:string[]}>} }}
 */
export function createFieldDeltaInspector(model, catalog) {
  const baseline = buildBaseline(model, catalog);
  return {
    inspect(changes) {
      try {
        return runInspect(baseline, changes);
      } catch (e) {
        // 兜底：畸形候选（含抛异常取值器）绝不向调用方抛出，返回结构化错误。
        return {
          ok: false,
          errors: [issue('inspector-error', `字段增量检查器无法处理输入：${e?.message || String(e)}`)],
          deltas: [],
        };
      }
    },
  };
}

export default createFieldDeltaInspector;
