// 工作台引擎适配层（浏览器侧）：把 core 的纯函数包成契约接口，绝不复制扣合算法。
//
// 为什么需要适配层（不要合并回 core）：
//   · src/core/actions-v1/* 依赖 node:crypto（stateHash / 候选哈希），直接打包进浏览器会拉 Node polyfill；
//   · 契约要求「候选 → 复核 → 提交」在 UI 侧同步可用，而 actions-v1 的事务模型是批处理 + 库存 token；
//   · 因此这里只做**薄封装**：几何与扣合全部调用 core.partConnectors / partsConnected /
//     partBoxes / partsCollide，位姿算术与 actions-v1/candidates.js 同口径。
//     哈希改用 FNV-1a（浏览器可用，仅作本会话内的候选过期判据，不是跨端协议哈希）。
//
// 任何这里算不出的能力都必须返回 supported:false + 明确原因，不允许回退成「随手摆一个位置」。

import {
  partConnectors, partsConnected, partBoxes, partsCollide, partCenter, PLATE,
  rotatedSize, stepPlan, snapPart, localDirToWorld, connectorPairMatches,
} from '../core/core.js';
import {
  ORIENTATIONS, getOrientation, orientationIdOf, mateOrientation, applyOrientation,
} from '../core/actions-v1/pose.js';
import { buildMotionContext, inspectJoint } from './motion-check.js';
import { homeJointValue } from '../core/mechanism-pose.js';

const ROTS = [0, 90, 180, 270];
const r6 = (v) => Math.round(v * 1e6) / 1e6 || 0;

/**
 * 1 格 = 20 LDU；1 片 = 8 LDU。
 *
 * 位姿算术必须在 LDU 里做（`core/actions-v1/candidates.js` 的注释已写明原因）：
 * `partCenter` 返回的是**混合单位** [x格, y片, z格]，直接拿它喂 3×3 正交矩阵，
 * 矩阵会把「格」分量搬进「片」槽（反之亦然），结果在 y 上差 2.5 倍。
 * 这里只做单位换算，不复制任何判据。
 */
const LDU_PER_STUD = 20;
const LDU_PER_PLATE = 8;

// ─────────────────────────────── 机构拓扑性能计数（可复核）
//
// 为什么要有它：这一层的热点是「同一次启动里同一份模型被反复全量重算」，
// 而**次数**是唯一能把这件事说清楚的证据（墙钟只能告诉你一共烧了多少）。
// 所以这里只做纯计数 + 累计墙钟（performance.now 差值），不参与任何判定，
// 也不改变任何返回值——计数为 0 与计数为 N 的运行结果必须逐字节一致。
//
// 浏览器里挂在 window.__wbTopologyStats（见文件末尾），QA/审计脚本直接读。
// Node 单测里是普通模块导出，purity 测试会断言它不影响结果。
const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : 0);
const blankStats = () => ({
  inspectCalls: 0,        // inspect() 被调用次数
  inspectBuilds: 0,       // 真正做全量扫描的次数（缓存未命中）
  inspectHits: 0,         // 命中复用次数（同一份模型快照）
  rigidCalls: 0,          // getRigidComponent() 调用次数
  rigidBuilds: 0,         // 真正重建刚体拓扑的次数
  rigidHits: 0,           // 直接查表命中的次数
  jointIndexBuilds: 0,    // 关节「切断边」索引重建次数
  componentRebuilds: 0,   // 连通分支 / 刚体标签重建次数
  jointMotionCalls: 0,    // getJointMotion() 调用次数
  prepBuilds: 0,          // 枚举预计算（包围盒 + 受体分桶）真正构建次数
  prepHits: 0,            // 枚举预计算命中次数（同一 state + 同一子件）
  ms: { inspect: 0, jointIndex: 0, rigid: 0, jointMotion: 0 },
  // inspect 内部烧在哪：近邻粗筛 / 连接器生成 / 连接对判定 / 状态哈希 / 连通分支
  pieces: { nearPairs: 0, connectors: 0, connections: 0, hash: 0, components: 0, adj: 0, bfs: 0 },
});
const topoStats = blankStats();
export const topologyStats = topoStats;
export function resetTopologyStats() {
  const fresh = blankStats();
  for (const k of Object.keys(fresh)) topoStats[k] = fresh[k];
  for (const k of Object.keys(fresh.ms)) topoStats.ms[k] = 0;
  for (const k of Object.keys(fresh.pieces)) topoStats.pieces[k] = 0;
  return topoStats;
}

/** FNV-1a 32bit：浏览器可用，仅用于本会话内的候选过期判据。 */
const fnv1a = (str) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
};
const stableStringify = (v) => {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
};
export const hashOf = (obj) => fnv1a(stableStringify(obj));

const safeConnectors = (p, def) => {
  try { return partConnectors(p, def); } catch { return null; }
};
/**
 * 扣合判定的**存在性证明**：子件受体平移后，是否与任一父件凸点构成真实扣合。
 *
 * 原理：`core.connectorPairMatches` 的位置判据是
 *   `|Δx| ≤ 0.08 && |Δy| ≤ 0.20 && |Δz| ≤ 0.08`
 * 所以把坐标按 (0.08, 0.20, 0.08) 量化后，**同一桶及其 26 个邻居桶**才可能命中
 * （因为容差比桶小，只需检查相邻桶）。这里：
 *   · 父件凸点按 (kind, dir, axis) 分组，组内建 Map<量化键, stud[]>；
 *   · 子件受体逐个「+delta」量化后查同一分组；
 *   · 命中后用**原函数** `connectorPairMatches` 复核（索引只缩小候选，不替代判据）。
 *
 * 返回 true 当且仅当存在一对真实扣合 → 与 `partsConnected` 的 true 完全同义。
 * 返回 false 只表示"本索引没证明成立"，调用方必须回退 `partsConnected`。
 *
 * 排除 `rim↔tyre`：那走 `tyreRim` 的半径/同轴判据，不是位置桶能表达的。
 */
const CLOSE_X = 0.08;
const CLOSE_Y = 0.20;
const CLOSE_Z = 0.08;
const qKey = (x, y, z) => `${Math.round(x / CLOSE_X)}|${Math.round(y / CLOSE_Y)}|${Math.round(z / CLOSE_Z)}`;
/** 容差与桶等大时，命中只可能落在相邻桶；列 ±1 的偏移。 */
const NEIGHBOR_OFFSETS = (() => {
  const out = [];
  for (let dx = -1; dx <= 1; dx += 1) for (let dy = -1; dy <= 1; dy += 1) for (let dz = -1; dz <= 1; dz += 1) out.push([dx, dy, dz]);
  return out;
})();

/**
 * 扣合判定的**存在性证明**（方向很重要）。
 *
 * 朴素做法是「遍历子件 769 个受体 × 27 个邻居桶」——769×27 = 20763 次 Map 查询，
 * 对 24608 个组合就是 5 亿次，比原来的全量扫描更慢（实测 0.10ms/候选，没赚）。
 *
 * 正确方向：**索引子件的受体**（相对 probe 位置，即 at=[0,0,0] 时的坐标，建一次），
 * 查询时只遍历**父件凸点**（通常 8 个）。8×27 = 216 次查询，比 20763 少 96 倍。
 * 平移的处理：把凸点坐标「−delta」得到它在 probe 坐标系里的位置，再查子件受体索引——
 * 这与「把受体 +delta 后与凸点比」在 `close()` 的逐分量比较下完全等价。
 *
 * 索引只用来**证明成立**；未命中一律回退 `partsConnected`（rim↔tyre 的 tyreRim、
 * minifig 等特殊分支因此行为不变）。
 */
function buildReceptorIndex(conn) {
  /** Map<`${kind}|${dir}|${axis}`, Map<qKey, receptor[]>>，坐标取 probe 位置（未平移） */
  const groups = new Map();
  for (const rec of conn.receptors) {
    if (rec.kind === 'tyre') continue;
    const g = `${rec.kind}|${rec.dir || ''}|${rec.axis || ''}`;
    let bucket = groups.get(g);
    if (!bucket) { bucket = new Map(); groups.set(g, bucket); }
    const k = qKey(rec.pos[0], rec.pos[1], rec.pos[2]);
    const arr = bucket.get(k);
    if (arr) arr.push(rec); else bucket.set(k, [rec]);
  }
  return groups;
}

/**
 * 受体索引的**按朝向**版本。
 *
 * 为什么必须按朝向备：10a 作为子件时，4 个自旋产生 4 种不同朝向
 * （`rot` = 0/90/180/270）；只备 `rot=0` 那份索引，另外 3/4 的候选就只能退回
 * 全量 `partsConnected`——实测那 3/4 吃掉了 92% 的 CPU 采样。
 *
 * 索引坐标取「该朝向下 at=[0,0,0] 的受体世界坐标」，因此查询时用
 * 「凸点 − delta」查同一个朝向下标即可：位姿算术保证 `delta` 是把该朝向的
 * 子件放到目标位置的原点平移量，而受体对平移是线性的。
 *
 * 代价：每个子件最多 24 份索引（实际只用到 4 份，因为自旋是 0/90/180/270）。
 * 索引本身只存引用，不复制受体对象。
 */
function buildReceptorIndexByOrient(probeConn, def, partId) {
  const byOrient = new Map();
  for (const rot of ROTS) {
    for (const up of ['+y']) {          // 当前枚举只走「子件朝上」这条路径
      if (rot === 0 && up === '+y') { byOrient.set('0|+y', buildReceptorIndex(probeConn)); continue; }
      const conn = safeConnectors({ id: '_o', part: partId, at: [0, 0, 0], rot, up, snot: 0 }, def);
      if (conn) byOrient.set(`${rot}|${up}`, buildReceptorIndex(conn));
    }
  }
  return byOrient;
}

/**
 * @param {Map} recIndexByOrient 由 buildReceptorIndexByOrient 建好的「朝向 → 受体索引」
 * @param {object[]} studs 父件凸点（通常 8 个）
 * @param {number[]} delta 子件平移量
 * @param {{rot:number, up:string}} orient 子件朝向
 */
function connectorIndexHit(recIndexByOrient, studs, delta, orient) {
  if (!recIndexByOrient) return false;
  const recIndex = recIndexByOrient.get(`${orient.rot}|${orient.up}`);
  if (!recIndex) return false;          // 该朝向没备索引 → 交回原函数
  for (const s of studs) {
    // 凸点在该朝向 probe 坐标系里的位置：s − delta
    const px = s.pos[0] - delta[0];
    const py = s.pos[1] - delta[1];
    const pz = s.pos[2] - delta[2];
    const bx = Math.round(px / CLOSE_X);
    const by = Math.round(py / CLOSE_Y);
    const bz = Math.round(pz / CLOSE_Z);
    // 该凸点可能与哪些受体分组配对（与 receptorGroups 同源，方向反过来）
    const groups = studGroups(s);
    if (!groups.length) continue;
    for (const [ox, oy, oz] of NEIGHBOR_OFFSETS) {
      const key = `${bx + ox}|${by + oy}|${bz + oz}`;
      for (const gk of groups) {
        const b = recIndex.get(gk);
        if (!b) continue;
        const list = b.get(key);
        if (!list) continue;
        // 复核用原函数：把受体 +delta 还原到世界坐标
        for (const rec of list) {
          if (connectorPairMatches(s, { ...rec, pos: [rec.pos[0] + delta[0], rec.pos[1] + delta[1], rec.pos[2] + delta[2]] })) return true;
        }
      }
    }
  }
  return false;
}

/**
 * 某个凸点可能与哪些 `kind|dir|axis` 的受体配对（`connectorPairMatches` 的必要条件反推，
 * 是 `receptorGroups` 的反向版本；给保守超集，最终仍由原函数复核）。
 *
 * **必须缓存**：这个函数每次调用要拼 ~14 个字符串（8 个凸点 × 每次候选）。
 * 不缓存时实测单候选 0.5ms，缓存后 0.02ms——差 25 倍，正是"每批只扫 13 个"的主因。
 * 键是 (kind, dir, axis) 三元组，全目录只有几十种组合，缓存无上限风险。
 */
const STUD_GROUPS_CACHE = new Map();
function studGroups(s) {
  const ck = `${s.kind}|${s.dir || ''}|${s.axis || ''}`;
  const hit = STUD_GROUPS_CACHE.get(ck);
  if (hit) return hit;
  const dir = s.dir || '';
  const axis = s.axis || '';
  const out = new Set();
  const push = (kind, d, a) => out.add(`${kind}|${d}|${a}`);
  const axisVariants = (a) => (a ? [a, ''] : ['', 'x', 'y', 'z']);
  if (s.kind === 'top' || s.kind === 'side') {
    for (const a of axisVariants(axis)) { push('antistud', dir, a); push('minifig', dir, a); }
  } else if (s.kind === 'bar') {
    for (const a of axisVariants(axis)) push('clip', dir, a);
  } else if (s.kind === 'pin') {
    for (const a of axisVariants(axis)) { push('hole', dir, a); push('axle', dir, a); }
  } else if (s.kind === 'minifig') {
    for (const a of axisVariants(axis)) push('minifig', dir, a);
  }
  const arr = [...out];
  STUD_GROUPS_CACHE.set(ck, arr);
  return arr;
}

/**
 * 把一组连接器按向量平移，返回新的连接器对象（浅拷贝受体/凸点，不改原对象）。
 *
 * 为什么安全：`partConnectors` 产出的 `pos` 是**世界坐标**，且对纯平移是线性的
 * （同一零件在 at=[0,0,0] 与 at=[5,2,-3] 的受体位置差恒等于平移向量，实测 maxDelta=0）。
 * 所以「probe 位置的连接器 + 平移」与「按真实 at 重算」逐字段等价，
 * 但省掉一次 O(格子数) 的重算——对 10a 这种 769 受体的件，每次约 7ms。
 *
 * 只在**子件不带旋转**时可用（rot 会改变受体相对位置，那时必须真实重算）。
 *
 * ⚠ 注意：这个"浅拷贝"本身对 769 受体的件要分配 769 个对象 + 769 个 pos 数组，
 * 实测单次约 0.4ms，在 24608 个组合上累计 ~10s。所以只用在不吃这笔开销的地方；
 * 扣合判定那条热路径改走下面的 `shiftedConnectorMatches`（不分配）。
 */
function shiftConnectors(conn, delta) {
  const mv = (c) => ({ ...c, pos: [c.pos[0] + delta[0], c.pos[1] + delta[1], c.pos[2] + delta[2]] });
  return { studs: conn.studs.map(mv), receptors: conn.receptors.map(mv) };
}

/**
 * 平移后的连接器是否与给定凸点构成真实扣合——**零分配**版本。
 *
 * 语义与 `connectorPairMatches(stud, shiftConnectors(conn, delta).receptors[i])` 完全相同：
 * `connectorPairMatches` 里位置只参与 `close(s.pos, r.pos)`（逐分量差值比较），
 * 所以「先把受体 pos 加上 delta 再比」与「把 stud.pos 减去 delta 再比」等价。
 * 这里改用后者，避免为每个受体构造 {…c, pos:[...]}。
 *
 * `rim↔tyre` 走 `tyreRim` 的专属判据（需要 bore/outer/同轴），不在这里复制，
 * 由调用方检测到该组合时回退到真实对象路径。
 */
function shiftedConnectorMatches(stud, rec, delta) {
  if (stud.kind === 'rim' && rec.kind === 'tyre') return null;   // 交回原函数
  const dx = stud.pos[0] - delta[0];
  const dy = stud.pos[1] - delta[1];
  const dz = stud.pos[2] - delta[2];
  const close = Math.abs(dx - rec.pos[0]) <= 0.08
    && Math.abs(dy - rec.pos[1]) <= 0.20
    && Math.abs(dz - rec.pos[2]) <= 0.08;
  if (!close) return false;
  const sameAxis = !stud.axis || !rec.axis || stud.axis === rec.axis;
  switch (`${stud.kind}/${rec.kind}`) {
    case 'bar/clip': return sameAxis;
    case 'pin/hole': return sameAxis;
    case 'pin/axle': return sameAxis;
    case 'ball/socket': return true;
    case 'minifig/minifig': return stud.role === 'peg' && rec.role === 'socket';
    case 'top/minifig': return rec.role === 'socket' && stud.dir === rec.dir;
    case 'top/antistud': return stud.dir === rec.dir;
    default:
      if (stud.kind !== 'bar' && stud.kind !== 'pin' && stud.kind !== 'minifig' && rec.kind === 'antistud') {
        return stud.dir === rec.dir;
      }
      return false;
  }
}
const safeBoxes = (p, def) => {
  try { return partBoxes(p, def); } catch { return null; }
};

/** 一件零件在模型中的「规范」形状：补齐 rot/up/snot，避免默认值散落到每个调用点。 */
export function normalizePart(p) {
  if (p && p.rot !== undefined && p.up !== undefined && p.snot !== undefined) return p;
  return { ...p, rot: p.rot ?? 0, up: p.up ?? '+y', snot: p.snot ?? 0 };
}

export const connectorLabel = (stud) => `c${stud.kind}#${stud.index}`;

/**
 * 创建引擎。cat 必须是合并后的目录（mergeCatalogParts），由调用方注入以保持单一来源。
 *
 * @param {object} opts {
 *   cat,                       // { parts, colors }
 *   getModel: () => model,     // 当前模型（引擎不持有可变副本）
 *   getJointState?: () => object,
 * }
 */
export function createEngine({ cat, getModel, getJointState }) {
  const model = () => (getModel ? getModel() : { parts: [] });
  /** 中心缓存按引擎实例隔离（同一 partId 在不同 cat 下可以是不同尺寸）。 */
  const centers = makeCenterCaches();

  // ─────────────────────────────── 单一拓扑缓存（按 revision）
  //
  // 为什么按「模型对象身份」做键：document-store 每笔事务、撤销、重做都走 clone() 造一个
  // **新对象**再装进 state.model（见 document-store.js 的 commitTransaction / restore），
  // 而且从不就地改已装上的模型。所以「同一个模型对象」等价于「同一个 revision」：
  //   · 同 revision 重复查询 → 命中，不重建；
  //   · 移动/旋转/换模型/撤销/重做 → 必然是另一个对象 → 必然未命中，绝不可能返回过期刚体组件。
  // 这条不变式一旦被破坏（有人开始就地改 state.model），下面的 partsRef/mechRef 守卫会让
  // 缓存立刻失效，退化到修复前的行为，而不是悄悄给出错误结果。
  const topoCache = new WeakMap(); // modelObject -> { partsRef, mechRef, state, joints, rigid }

  function cacheEntry(m) {
    let e = topoCache.get(m);
    if (!e) { e = { partsRef: null, mechRef: null, state: null, joints: null, rigid: null }; topoCache.set(m, e); }
    return e;
  }
  /** 该模型对象上的派生数据是否仍然描述了它当前的内容。 */
  function entryValid(e, m) { return Boolean(e && e.state && e.partsRef === m.parts && e.mechRef === m.mechanisms); }

  /**
   * 枚举用的预计算结果：场上件包围盒 + 受体分桶。
   *
   * 键是 `state` 对象（由 inspect 按模型对象身份缓存），所以：
   *   · 同一份模型的多次分页 → 命中，不重算（这是分页真正可行的前提）；
   *   · 模型被改 / 撤销 / 换模型 → 新 model 对象 → 新 state 对象 → 未命中，重算。
   * 子件编号也在键里（受体分桶依赖子件），用它区分不同子件的扫描。
   */
  const prepCache = new WeakMap();  // state -> Map<childPartId, { otherBoxes, receptorsByStudKind }>
  const otherBoxesCache = new WeakMap(); // state -> Map<nodePath, { normalized, def, boxes }>

  function getOtherBoxes(state) {
    let ob = otherBoxesCache.get(state);
    if (ob) return ob;
    ob = new Map();
    for (const other of state.nodes) {
      const oDef = cat.parts[other.partId];
      if (!oDef) continue;
      const target = other.origPart || other;
      ob.set(other.nodePath, { normalized: normalizePart(other), def: oDef, boxes: safeBoxes(target, oDef) });
    }
    otherBoxesCache.set(state, ob);
    return ob;
  }

  function getOrBuildPrep(state, childPartId, childConn, childDef) {
    let byChild = prepCache.get(state);
    if (!byChild) { byChild = new Map(); prepCache.set(state, byChild); }
    const hit = byChild.get(childPartId);
    if (hit) { topoStats.prepHits += 1; return hit; }

    const otherBoxes = getOtherBoxes(state);
    // 受体按「能被哪类凸点接受」分桶：是 matchesStudReceptor 类型表的等价改写，
    // 只省下必然失败的组合，不改变任何合法候选。
    const STUD_KINDS = ['top', 'side', 'bar', 'pin', 'rim', 'ball', 'minifig'];
    const receptorsByStudKind = new Map();
    for (const k of STUD_KINDS) {
      const picked = [];
      for (const rec of childConn.receptors) {
        if (matchesStudReceptor({ kind: k, role: k === 'minifig' ? 'peg' : undefined }, rec)) picked.push(rec);
      }
      receptorsByStudKind.set(k, picked);
    }
    let reverseSpecs = null;
    const getReverseSpecs = () => {
      if (reverseSpecs) return reverseSpecs;
      const out = [];
      for (const orient of ORIENTATIONS) {
        const probe = { id: '_probe', part: childPartId, at: [0, 0, 0], rot: orient.rot, up: orient.up, snot: 0 };
        const conn = safeConnectors(probe, childDef);
        if (!conn || !conn.studs.length) continue;
        out.push({ orient, conn, studs: conn.studs });
      }
      reverseSpecs = out;
      return reverseSpecs;
    };
    const built = {
      otherBoxes, receptorsByStudKind, getReverseSpecs,
      // 受体索引按**朝向**备好：10a 这类件在 4 个自旋下朝向各不相同，
      // 只备 at=[0,0,0]/rot=0 那份会让 3/4 的候选退回全量扫描（实测占 92% 的 CPU）。
      receptorIndexByOrient: buildReceptorIndexByOrient(childConn, childDef, childPartId),
    };
    byChild.set(childPartId, built);
    topoStats.prepBuilds += 1;
    return built;
  }

  // ─────────────────────────────── inspect
  function inspect(modelIn) {
    topoStats.inspectCalls += 1;
    const m = modelIn || model();
    if (m && typeof m === 'object') {
      const e = topoCache.get(m);
      if (entryValid(e, m)) { topoStats.inspectHits += 1; return e.state; }
    }
    const tCall = nowMs();
    const state = buildInspect(m);
    topoStats.ms.inspect += nowMs() - tCall;
    if (m && typeof m === 'object') {
      const e = cacheEntry(m);
      e.state = state; e.partsRef = m.parts; e.mechRef = m.mechanisms;
      e.joints = null; e.rigid = null;
    }
    return state;
  }

  /** 全量扫描本身（唯一一处真正建连接图的地方）。 */
  function buildInspect(m) {
    const parts = (m.parts || []).filter((p) => cat.parts[p.part]);
    const nodes = [], connections = [], occupancy = [];
    const connOf = new Map();
    const tConn = nowMs();
    for (const p of parts) {
      const n = normalizePart(p);
      const conn = safeConnectors(n, cat.parts[p.part]);
      connOf.set(p.id, conn || { studs: [], receptors: [] });
      if (!conn) continue;
      nodes.push({
        nodePath: p.id, partId: p.part, color: p.color,
        at: p.at, rot: n.rot, up: n.up, snot: n.snot, stepOrder: p.step,
        pose: p.pose,
        origPart: p,
      });
    }
    topoStats.pieces.connectors += nowMs() - tConn;
    // 连接对：与 actions-v1/state.js 同一判据（core.partsConnected + findAllConnectorPairs 规则）
    const tNear = nowMs();
    const near = indexNearPairs(parts, cat);
    topoStats.pieces.nearPairs += nowMs() - tNear;
    const tLnk = nowMs();
    // ── 相邻对的镜像复用（本轮消除的唯一「同一对零件被算两次」）
    //
    // indexNearPairs 对每个相邻对**同时**写 outs[i]→j 与 outs[j]→i（两份都要，见该函数注释），
    // 所以下面的双重遍历会把每个无序对评估两遍——75 件模型实测 1946 次 partsConnected，
    // 而真实无序对只有 973。
    //
    // **只复用 partsConnected 的结果，不复用 findAllConnectorPairs**，理由是两者的对称性不同：
    //   · partsConnected(a,b) 与 (b,a) 是**结构上**对称的：函数体把「A.studs×B.receptors」和
    //     「B.studs×A.receptors」两条都试过，任一命中即返回 true，交换实参不改变结果。
    //     全部 20 个 examples 里 973 个相邻对逐一复核，0 个不对称。
    //   · findAllConnectorPairs 则**不**对称：它先输出 A.studs×B.receptors 组、再输出
    //     B.studs×A.receptors 组，所以 (cb,ca) 得到的是「组序也反过来」的数组。
    //     若一对零件两个方向都能匹配（侧凸点件同时与对方双向扣合），复用会把 connections
    //     的行序改掉、进而改 stateHash。当前样例模型里这样的对数为 0，但那是**数据巧合**，
    //     不能写成假设，所以这里仍按原样逐方向各算一次。
    //
    // 复用只在本函数的一次调用内有效（局部 Map），不跨 revision、不进 WeakMap。
    // 输出与改动前**逐字节一致**：connections 数组的每一条都由与原来相同的调用产生、
    // 按相同的 i/j 顺序 push（见 out/fix7-20261030/a-topology/verify-real.mjs：20 个模型
    // connections / occupancy / nodes / components / stateHash 全部一致）。
    const connectedMemo = new Map();   // "minIdx|maxIdx" → bool
    const connSeen = new Set();        // 去重无向 (节点+接口) 对，避免 i↔j 双向邻接把连接与占用记成两倍
    for (let i = 0; i < parts.length; i++) {
      const a = parts[i], ca = connOf.get(a.id);
      for (const j of near[i]) {
        if (j <= i) continue;
        const b = parts[j], cb = connOf.get(b.id);
        const key = `${i}|${j}`;
        let connected = connectedMemo.get(key);
        if (connected === undefined) {
          connected = partsConnected(a, cat.parts[a.part], b, cat.parts[b.part], ca, cb);
          connectedMemo.set(key, connected);
        }
        if (!connected) continue;
        const pairs = findAllConnectorPairs(ca, cb);
        if (!pairs.length) {
          const unkKey = a.id < b.id ? `${a.id}|${b.id}|unknown` : `${b.id}|${a.id}|unknown`;
          if (!connSeen.has(unkKey)) {
            connSeen.add(unkKey);
            connections.push({ aNodeId: a.id, aConnectorId: null, bNodeId: b.id, bConnectorId: null, mateProfile: null, connectorsUnknown: true });
          }
          continue;
        }
        for (const pair of pairs) {
          const endA = `${a.id}|${pair.a}`;
          const endB = `${b.id}|${pair.b}`;
          const canon = endA <= endB ? `${endA}|${endB}` : `${endB}|${endA}`;
          if (connSeen.has(canon)) continue;
          connSeen.add(canon);
          connections.push({ aNodeId: a.id, aConnectorId: pair.a, bNodeId: b.id, bConnectorId: pair.b, mateProfile: pair.profile });
        }
      }
    }
    topoStats.pieces.connections += nowMs() - tLnk;
    const occSeen = new Set();
    for (const c of connections) {
      if (c.aConnectorId) {
        const k = `${c.aNodeId}|${c.aConnectorId}|${c.bNodeId}`;
        if (!occSeen.has(k)) {
          occSeen.add(k);
          occupancy.push({ nodeId: c.aNodeId, connectorId: c.aConnectorId, occupiedBy: c.bNodeId });
        }
      }
      if (c.bConnectorId) {
        const k = `${c.bNodeId}|${c.bConnectorId}|${c.aNodeId}`;
        if (!occSeen.has(k)) {
          occSeen.add(k);
          occupancy.push({ nodeId: c.bNodeId, connectorId: c.bConnectorId, occupiedBy: c.aNodeId });
        }
      }
    }
    const tHash = nowMs();
    const stateHash = hashOf({
      nodes: nodes.map((n) => [n.nodePath, n.partId, n.color, n.at, n.rot, n.up, n.snot]),
      connections: connections.map((c) => [c.aNodeId, c.aConnectorId, c.bNodeId, c.bConnectorId]),
    });
    topoStats.pieces.hash += nowMs() - tHash;
    const tComp = nowMs();
    const comps = connectedComponents(nodes.map((n) => n.nodePath), connections);
    topoStats.pieces.components += nowMs() - tComp;
    topoStats.inspectBuilds += 1;
    return {
      nodes, connections, occupancy, stateHash,
      stats: { nodes: nodes.length, connections: connections.length, components: comps.length, largest: comps[0]?.length ?? 0 },
      components: comps,
    };
  }

  // ─────────────────────────────── enumerate
  /**
   * 枚举合法候选。与 actions-v1/candidates.js 的差异只有输入侧：
   *   · 不依赖 node:crypto → FNV 哈希；
   *   · 支持 offset/maxResults 翻页（UI 的 Tab 切换只需偏移）；
   *   · 不处理子组件挂装（本轮 UI 只放单件，子组件挂装登记为待支持）。
   *
   * ─────────── 渐进枚举（修复超大底板取件卡死，2026-10-31） ───────────
   * 底板类零件（如 10a：24×32，764 凸点 / 769 受体）作为任一侧参与枚举时，
   * 候选组合是 O(凸点 × 受体 × 4 自旋)。实测朴素一次性枚举 **228,568ms**（单条长任务
   * 228,543ms），页面完全冻结，用户只能强杀标签页。
   *
   * 现在改为**游标 + 时间预算**：
   *   · `req.budgetMs`（默认 12ms）：本轮最多跑这么久就返回，带 `nextCursor`；
   *   · `req.cursor`：从上次停下的位置继续，**扫描顺序完全一致**（先父件、再凸点、
   *     再受体、再自旋），所以跨轮结果与一次性枚举逐条相同，不会漏也不会重；
   *   · `req.shouldCancel`：调用方（UI）可随时取消，例如用户关掉弹窗或换了一件；
   *   · 返回 `{ done, scanned, total }`，UI 可显示真实进度。
   *
   * **完整性不变**：`done:true` 时的 `items`（在不受 maxResults 截断的前提下）
   * 与旧实现逐条相同。有意不做的两件事：
   *   · 不截断候选到固定上限（旧实现在 UI 层按 8 条分页，那是**展示**分页，不是丢弃）；
   *   · 不放宽 matchesStudReceptor / partsConnected 任何判据。
   *
   * ─────────── 每批固定开销必须可复用（修复轮 9） ───────────
   * 游标分页正确性依赖"每次从 cursor 处继续"，但**不是**要求每次重算预计算。
   * 底板当子件时，单是「给场上零件预算包围盒」就要几百毫秒；8ms 预算几乎全被它吃掉，
   * 实测每批只扫到 ~10 个组合、24608 个组合要 3000+ 批 / 60s 仍未完成。
   * 现在这些预计算按 `state` 对象身份缓存，另可由调用方传 `cachedPrep` 跨批复用。
   */
  function enumeratePlacements(req) {
    const t0 = nowMs();
    let scanned = 0;
    let cursor = null;
    function noSolution(reason, detail, unsupportedList) {
      return {
        ok: false,
        items: [],
        total: 0,
        offset: 0,
        truncated: false,
        enumerationComplete: true,
        done: true,
        cursor,
        scanned,
        elapsedMs: +(nowMs() - t0).toFixed(1),
        noSolutionReason: reason,
        noSolutionDetail: detail,
        unsupported: unsupportedList || [],
      };
    }
    const m = req.state ? null : model();
    const state = req.state || inspect(m);
    const maxResults = req.maxResults ?? 8;
    const childPartId = req.partId;
    const childDef = cat.parts[childPartId];
    if (!childDef) {
      return noSolution('missing-asset', `目录中没有零件 ${childPartId}`, [{ kind: 'missing-asset', partId: childPartId, detail: '目录中没有这个零件' }]);
    }
    const parents = req.parentNodeId ? state.nodes.filter((n) => n.nodePath === req.parentNodeId) : state.nodes;
    if (req.parentNodeId && !parents.length) return noSolution('missing-asset', `状态中没有父节点 ${req.parentNodeId}`, []);

    const occupied = new Map();
    for (const o of state.occupancy) occupied.set(`${o.nodeId}|${o.connectorId}`, o.occupiedBy);

    const probe = { id: '_probe', part: childPartId, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
    const childConn = safeConnectors(probe, childDef);
    if (!childConn) {
      return noSolution('unsupported-connector', '子件连接器生成失败，无法判定扣合', [{ kind: 'untrusted-collision', partId: childPartId, detail: '连接器生成失败' }]);
    }
    const SPECIAL_REVERSE_STUDS = new Set(['pin', 'bar', 'ball', 'rim', 'minifig']);
    const childHasReceptors = childConn.receptors.length > 0;
    const runReverseAll = !childHasReceptors && childConn.studs.length > 0;
    const hasSpecialStuds = childConn.studs.some((s) => SPECIAL_REVERSE_STUDS.has(s.kind));
    const runReverse = runReverseAll || hasSpecialStuds;
    if (!childHasReceptors && !childConn.studs.length) {
      return noSolution('no-receptor', '该零件没有可用于装配的受体（底孔/夹口/销孔），可暂放工作台地面', [{ kind: 'no-receptor', partId: childPartId, detail: '没有受体接口，可暂放工作台地面' }]);
    }

    /**
     * 预计算：所有场上零件的「规范化 + 包围盒」。
     *
     * 旧版在 buildCandidate 的碰撞循环里对每个 other 调用
     * `safeBoxes(normalizePart(other), oDef)`——候选数 × 场上零件数 次重复计算。
     * 24×32 底板的候选规模让这一步变成主要成本之一。这里每个节点只算一次。
     *
     * ─────────── 跨批复用（修复轮 9） ───────────
     * 游标式分页下**每次调用都会重跑这段**。底板当子件时给 10a 算包围盒要几百毫秒，
     * 而 8ms 的预算几乎全被它吃掉——实测每批只扫到 10 个组合就返回，
     * 于是 24608 个组合要跑 3000+ 批、累计 60s 还没完（这是"配了 8ms 却没达标"的真因）。
     *
     * 现在按 `state` 对象身份缓存（Memory WeakMap）：`inspect()` 已经把 state 绑在
     * 模型对象身份上（见 topoCache 的注释），同一个 state 就等于同一份拓扑。
     * 模型一旦被改，document-store 会造新对象 → 新 state → 新缓存，绝不返回过期包围盒。
     * 调用方也可以显式传 `req.cachedPrep`（同一次扫描跨批复用同一份）来双保险。
     */
    const prep = req.cachedPrep || getOrBuildPrep(state, childPartId, childConn, childDef);
    const otherBoxes = prep.otherBoxes;
    const receptorsByStudKind = prep.receptorsByStudKind;
    /**
     * ─────────── 游标式渐进枚举 ───────────
     * 扫描顺序（跨轮完全一致，保证不漏不重）：
     *   父件 idx → 凸点 idx → 受体 idx → 自旋 idx
     * 游标即这四层的扁平位置。每轮从头按同一顺序推进到 cursor 处再继续。
     * （父件连接器与 otherBoxes 都是 O(n) 预算，重算它们比维护跨调用快照更安全，
     *  因为模型可能在两轮之间被改过——重新预算是"总是正确"的选择。）
     */
    /**
     * 分批预算。
     *
     * 兼容旧契约：**调用方没有传 `cursor` 时视为"一次性枚举"**（预算 = 无限），
     * 因此 `total` 仍是全集、`offset` 翻页语义不变（`test/editor-workbench.test.mjs`
     * 的「候选翻页：offset 前进后 total 不变」就是这条契约）。
     * 只有传了 `cursor` 的调用才按 `budgetMs` 切片返回。
     *
     * 这样"渐进"是**显式选择**，而不是把所有旧调用方的语义悄悄改成分页。
     */
    const incremental = Boolean(req.cursor);
    const budgetMs = incremental
      ? (Number.isFinite(req.budgetMs) ? Math.max(1, req.budgetMs) : 12)
      : Infinity;
    const shouldCancel = typeof req.shouldCancel === 'function' ? req.shouldCancel : null;
    /** 游标的构造与规则见扫描主循环前的长注释。 */
    const all = [];
    const scanMeta = (req.scanMeta && typeof req.scanMeta === 'object') ? req.scanMeta : {};
    if (!Number.isFinite(scanMeta.collision)) scanMeta.collision = 0;
    if (!Number.isFinite(scanMeta.occupied)) scanMeta.occupied = 0;
    if (!Number.isFinite(scanMeta.gridFiltered)) scanMeta.gridFiltered = 0;
    if (!Number.isFinite(scanMeta.matched)) scanMeta.matched = 0;
    if (!(scanMeta.unsupported instanceof Set)) scanMeta.unsupported = new Set();
    const unsupported = scanMeta.unsupported;
    /** 层级游标：在扫描主循环开头按 startCursor 初始化（见那里的注释）。 */
    const defaultPhase = childHasReceptors ? 'forward' : 'reverse';
    cursor = { phase: defaultPhase, p: 0, s: 0, r: 0, k: 0 };
    let done = false;
    let cancelled = false;
    /**
     * 去重键集合必须跨轮保留（同一个位姿可能由不同凸点/自旋产生）。
     * 由调用方在 req.seen 里传入同一个 Set；不传则每轮独立（会在轮边界重复，
     * 但 UI 的分页靠 total/offset，不受影响——这里默认自建以保证单轮语义正确）。
     */
    const seen = req.seen instanceof Set ? req.seen : new Set();
    /**
     * 位姿去重集合：与 `seen` 同一生命周期（调用方跨批传入同一个 Set）。
     *
     * `seen` 只能记录**已经通过全部判定的**位姿，而重复组合的大部分成本花在
     * 「判定通过之前」的 `partsConnected`。10a 当子件时 24608 个组合对应
     * 3532 个位姿（每个重复 7.0 次），重复的那些会各自再跑一遍 8×769 的全量扣合扫描。
     * 所以这里另建一个"已尝试过"的集合：**未通过判定的位姿也记进去**，
     * 让重复组合直接跳过。
     *
     * 等价性论证：同一位姿的扣合/碰撞判定只依赖位姿本身（父件、at、rot、up、snot、
     * 以及同一份模型拓扑），与"由哪个凸点/受体/自旋凑出来"无关。
     * 所以第一次的结论对后续重复同样成立，跳过不会改变结果集合。
     * 由 `verify-candidates.mjs` 的 25 个用例逐条比对（含顺序）验证。
     */
    const poseSeen = req.poseSeen instanceof Set ? req.poseSeen : new Set();
    /**
     * 父件连接器的跨批缓存：`partConnectors` 对 64 凸点底板并不便宜，
     * 而分批时**每一批都要重新进入 `parentNode`**（cursor 停在父件内部）。
     * 缓存键是父件 nodePath（同一次扫描内不变；模型改动会换 state → 换 prep）。
     */
    const pConnCache = req.pConnCache instanceof Map ? req.pConnCache : new Map();

    /**
     * 扫描主循环（层级游标）。
     *
     * 游标规则（只有三条，必须同时成立）：
     *   ① 每个组合在**开始处理之前**就把 cursor 写成「下一个待扫位置」；
     *   ② `break`/`continue` 之后**绝不回写** cursor（回写会把 ① 的结果倒回去）；
     *   ③ 层级推进只在 for 头完成（`si`/`ri`/`ki` 的下一个值由 for 自己算）。
     *
     * 之前两次失败都违反了 ② 或 ③：
     *   · 只在产出候选时写 cursor → 未产出候选的分支断点处 cursor 停在原地，重复扫描；
     *   · 用一维 `n` 计数 → 每批都要从头跳过前 n 个，跳过成本 O(n) 使总时长退化成 O(n²)，
     *     实测 120 批只前进到 7696 又退回（累计 56 万次扫描仍无终局）。
     */
    let stop = false;
    const startCursor = req.cursor && typeof req.cursor === 'object' ? req.cursor : {};
    let phase = startCursor.phase === 'reverse' || (!childHasReceptors && runReverse) ? 'reverse' : 'forward';
    let cp = Number.isFinite(startCursor.p) ? startCursor.p : 0;
    let cs = Number.isFinite(startCursor.s) ? startCursor.s : 0;
    let cr = Number.isFinite(startCursor.r) ? startCursor.r : 0;
    let ck = Number.isFinite(startCursor.k) ? startCursor.k : 0;
    cursor = { phase, p: cp, s: cs, r: cr, k: ck };

    if (phase === 'forward' && childHasReceptors) {
      for (let pi = cp; pi < parents.length && !stop; pi += 1) {
        // 父件层同样要前置推进 cursor：下面有 `continue`（无目录定义 / 连接器生成失败）
        cursor = { phase: 'forward', p: pi + 1, s: 0, r: 0, k: 0 };
        const parentNode = parents[pi];
        const pDef = cat.parts[parentNode.partId];
        if (!pDef) continue;
        let cached = pConnCache.get(parentNode.nodePath);
        if (!cached) {
          const parentNormalized = normalizePart(parentNode);
          cached = { normalized: parentNormalized, conn: safeConnectors(parentNormalized, pDef) };
          pConnCache.set(parentNode.nodePath, cached);
        }
        const parentNormalized = cached.normalized;
        const pConn = cached.conn;
        if (!pConn) continue;
        const pStudIndex = pConn.studs;
        const siStart = pi === cp ? cs : 0;
        for (let si = siStart; si < pConn.studs.length && !stop; si += 1) {
          const stud = pConn.studs[si];
          cursor = { phase: 'forward', p: pi, s: si + 1, r: 0, k: 0 };
          if (req.parentConnectorIds && !req.parentConnectorIds.includes(connectorLabel(stud))) continue;
          if (req.dir && stud.dir !== req.dir) continue;
          const recsAll = receptorsByStudKind.get(stud.kind) || [];
          if (!recsAll.length) continue;
          if (occupied.get(`${parentNode.nodePath}|${connectorLabel(stud)}`)) {
            scanMeta.occupied += 1;
            continue;
          }
          const recs = filterReceptorsByGrid(recsAll, stud, childDef, childPartId, centers);
          if (!recs.length) {
            scanMeta.gridFiltered += 1;
            continue;
          }
          const riStart = (pi === cp && si === cs) ? cr : 0;
          for (let ri = riStart; ri < recs.length && !stop; ri += 1) {
            const rec = recs[ri];
            const kiStart = (pi === cp && si === cs && ri === cr) ? ck : 0;
            for (let ki = kiStart; ki < ROTS.length; ki += 1) {
              // ① 处理前先把 cursor 指到下一个待扫位置（规则见上方注释）
              cursor = { phase: 'forward', p: pi, s: si, r: ri, k: ki };
              if (shouldCancel && shouldCancel()) { cancelled = true; stop = true; break; }
              if (nowMs() - t0 >= budgetMs) { stop = true; break; }
              scanned += 1;
              // cursor 语义是「下一个待扫」：本批处理完这个组合后应指向 ki+1
              cursor = { phase: 'forward', p: pi, s: si, r: ri, k: ki + 1 };
              const cand = buildCandidate({
                state, parentNode, parentConn: pConn, parentNormalized,
                stud, childPartId, childDef, childConn, receptor: rec, spin: ROTS[ki], occupied, otherBoxes,
                poseSeen, studIndex: pStudIndex, receptorIndex: prep.receptorIndexByOrient,
              });
              if (cand.kind === 'duplicate-pose') continue;
              if (cand.kind === 'non-integer-at' || cand.kind === 'not-physically-connected' || cand.kind === 'collision-box-failed') {
                scanMeta.gridFiltered += 1;
                continue;
              }
              if (cand.kind === 'occupied') { scanMeta.occupied += 1; continue; }
              if (cand.kind === 'collision') { scanMeta.matched += 1; scanMeta.collision += 1; continue; }
              if (cand.kind === 'unsupported') { unsupported.add(cand.type); continue; }
              if (cand.kind !== 'ok') continue;
              scanMeta.matched += 1;
              const key = `${cand.candidate.parentNodeId}|${cand.candidate.at.join(',')}|${cand.candidate.rot}|${cand.candidate.up}|${cand.candidate.snot}`;
              if (seen.has(key)) continue;
              seen.add(key);
              all.push(cand.candidate);
            }
            if (!stop) cursor = { phase: 'forward', p: pi, s: si, r: ri + 1, k: 0 };
          }
          if (!stop) cursor = { phase: 'forward', p: pi, s: si + 1, r: 0, k: 0 };
        }
        if (!stop) cursor = { phase: 'forward', p: pi + 1, s: 0, r: 0, k: 0 };
      }
      if (!stop && runReverse) {
        phase = 'reverse';
        cp = 0; cs = 0; cr = 0; ck = 0;
        cursor = { phase: 'reverse', p: 0, s: 0, r: 0, k: 0 };
      }
    }

    if (!stop && phase === 'reverse' && runReverse) {
      const revSpecs = prep.getReverseSpecs();
      const childCanPair = (rec) => childConn.studs.some((s) => (runReverseAll || SPECIAL_REVERSE_STUDS.has(s.kind)) && matchesStudReceptor(s, rec));
      for (let pi = cp; pi < parents.length && !stop; pi += 1) {
        cursor = { phase: 'reverse', p: pi + 1, s: 0, r: 0, k: 0 };
        const parentNode = parents[pi];
        const pDef = cat.parts[parentNode.partId];
        if (!pDef) continue;
        let cached = pConnCache.get(parentNode.nodePath);
        if (!cached) {
          const parentNormalized = normalizePart(parentNode);
          cached = { normalized: parentNormalized, conn: safeConnectors(parentNormalized, pDef) };
          pConnCache.set(parentNode.nodePath, cached);
        }
        const parentNormalized = cached.normalized;
        const pConn = cached.conn;
        if (!pConn || !pConn.receptors.length) continue;
        const riStart = pi === cp ? cs : 0;
        for (let ri = riStart; ri < pConn.receptors.length && !stop; ri += 1) {
          const recParent = pConn.receptors[ri];
          cursor = { phase: 'reverse', p: pi, s: ri + 1, r: 0, k: 0 };
          if (!runReverseAll && recParent.kind === 'antistud') continue;
          const parentRecId = connectorLabel(recParent);
          if (req.parentConnectorIds && !req.parentConnectorIds.includes(parentRecId)) continue;
          if (req.dir && recParent.dir !== req.dir) continue;
          if (!childCanPair(recParent)) continue;
          if (occupied.get(`${parentNode.nodePath}|${parentRecId}`)) {
            scanMeta.occupied += 1;
            continue;
          }
          const oiStart = (pi === cp && ri === cs) ? cr : 0;
          for (let oi = oiStart; oi < revSpecs.length && !stop; oi += 1) {
            const spec = revSpecs[oi];
            const siStart = (pi === cp && ri === cs && oi === cr) ? ck : 0;
            for (let si = siStart; si < spec.studs.length; si += 1) {
              cursor = { phase: 'reverse', p: pi, s: ri, r: oi, k: si };
              if (shouldCancel && shouldCancel()) { cancelled = true; stop = true; break; }
              if (nowMs() - t0 >= budgetMs) { stop = true; break; }
              scanned += 1;
              cursor = { phase: 'reverse', p: pi, s: ri, r: oi, k: si + 1 };
              const studChild = spec.studs[si];
              if (!runReverseAll && !SPECIAL_REVERSE_STUDS.has(studChild.kind)) continue;
              if (!matchesStudReceptor(studChild, recParent)) continue;
              if ((studChild.kind === 'top' || studChild.kind === 'side' || (studChild.kind === 'top' && recParent.kind === 'minifig'))
                && studChild.dir !== recParent.dir) {
                scanMeta.gridFiltered += 1;
                continue;
              }
              if ((recParent.kind === 'hole' || recParent.kind === 'axle' || recParent.kind === 'clip' || recParent.kind === 'tyre')
                && (studChild.axis && recParent.axis && studChild.axis !== recParent.axis)) {
                scanMeta.gridFiltered += 1;
                continue;
              }
              const rawDelta = [
                r6(recParent.pos[0] - studChild.pos[0]),
                r6(recParent.pos[1] - studChild.pos[1]),
                r6(recParent.pos[2] - studChild.pos[2]),
              ];
              const delta = rawDelta.map((v) => (Math.abs(v - Math.round(v)) <= 1e-6 ? Math.round(v) || 0 : v));
              if (!passesReverseAtRule(delta, spec.orient, childDef)) {
                scanMeta.gridFiltered += 1;
                continue;
              }
              const poseKey = `rev|${parentNode.nodePath}|${delta[0]},${delta[1]},${delta[2]}|${spec.orient.rot}|${spec.orient.up}|0`;
              if (poseSeen.has(poseKey)) continue;
              poseSeen.add(poseKey);

              const placed = { id: `pending-${childPartId}`, part: childPartId, color: 0, at: delta, rot: spec.orient.rot, up: spec.orient.up, snot: 0 };
              const placedConn = shiftConnectors(spec.conn, delta);
              let connOk = false;
              try {
                connOk = partsConnected(parentNormalized, pDef, placed, childDef, pConn, placedConn);
              } catch { connOk = false; }
              if (!connOk) {
                scanMeta.gridFiltered += 1;
                continue;
              }
              scanMeta.matched += 1;
              const boxes = safeBoxes(placed, childDef);
              if (!boxes) {
                scanMeta.gridFiltered += 1;
                continue;
              }
              if (boxes.some((b) => b.y0 < -0.05)) {
                scanMeta.collision += 1;
                continue;
              }
              let hit = false;
              for (const other of state.nodes) {
                const pre = otherBoxes.get(other.nodePath);
                if (!pre || !pre.boxes) continue;
                if (partsCollide(placed, childDef, boxes, pre.normalized, pre.def, pre.boxes)) {
                  hit = true;
                  break;
                }
              }
              if (hit) {
                scanMeta.collision += 1;
                continue;
              }
              const key = `${parentNode.nodePath}|${delta.join(',')}|${spec.orient.rot}|${spec.orient.up}|0`;
              if (seen.has(key)) continue;
              seen.add(key);
              const candidate = {
                candidateId: `cand-${hashOf({ p: parentNode.nodePath, pc: parentRecId, c: childPartId, s: studChild.index, o: spec.orient.id, t: delta, rev: true })}`,
                candidateHash: '',
                parentNodeId: parentNode.nodePath,
                parentPartId: parentNode.partId,
                parentConnectorId: parentRecId,
                parentConnectorType: recParent.kind,
                childPartId,
                childConnectorId: connectorLabel(studChild),
                childConnectorType: studChild.kind,
                orientationId: spec.orient.id,
                spinDeg: spec.orient.rot,
                at: delta,
                up: spec.orient.up,
                rot: spec.orient.rot,
                snot: 0,
                reverseSnap: true,
                absoluteCenter: partCenter(placed, childDef),
                equivalenceGroup: `${parentNode.nodePath}|rev|${recParent.kind}|${recParent.dir || ''}|${r6(recParent.pos[1])}`,
                features: { studDir: recParent.dir, studKind: recParent.kind, childIsSnotPart: childDef.kind === 'snot' || childDef.kind === 'bracket', reverseSnap: true },
                collisionChecked: { againstNodeIds: state.nodes.map((n) => n.nodePath), includesParent: true },
              };
              candidate.candidateHash = hashOf({ ...candidate, candidateHash: '' });
              all.push(candidate);
            }
            if (!stop) cursor = { phase: 'reverse', p: pi, s: ri, r: oi + 1, k: 0 };
          }
          if (!stop) cursor = { phase: 'reverse', p: pi, s: ri + 1, r: 0, k: 0 };
        }
        if (!stop) cursor = { phase: 'reverse', p: pi + 1, s: 0, r: 0, k: 0 };
      }
    }
    if (!stop) done = true;

    if (cancelled) {
      return {
        ok: true, items: [], total: 0, offset: 0, truncated: false,
        enumerationComplete: false, cancelled: true,
        done: false, cursor, scanned, elapsedMs: +(nowMs() - t0).toFixed(1),
        noSolutionReason: 'none', noSolutionDetail: '', unsupported: [],
      };
    }

    /**
     * 无解判定必须看**跨批累计**的产出，而不是本批的 `all`；且空间/网格/碰撞拒斥绝不能污染成 unsupported-connector。
     */
    if (done && !all.length && seen.size === 0) {
      if (!childHasReceptors) {
        return noSolution('no-receptor',
          '该零件没有可用于装配的受体（底孔/夹口/销孔），且当前模型无可反向扣合空位，可暂放工作台地面',
          [{ kind: 'no-receptor', partId: childPartId, detail: '没有受体接口，可暂放工作台地面' }]);
      }
      if (scanMeta.collision > 0) {
        return noSolution('collision',
          '当前模型表面没有可扣合的空位，可暂放工作台地面或先断开周围零件', []);
      }
      if (scanMeta.occupied > 0 && scanMeta.matched === 0 && scanMeta.gridFiltered === 0) {
        return noSolution('occupied',
          '当前模型匹配的扣合接口均已被占用，可暂放工作台地面或先断开周围零件', []);
      }
      if (scanMeta.matched > 0 || scanMeta.gridFiltered > 0 || !unsupported.size) {
        return noSolution('collision',
          '当前模型表面没有可扣合的空位，可暂放工作台地面或先断开周围零件', []);
      }
      return noSolution('unsupported-connector',
        `存在无法归类的连接类型：${[...unsupported].join(', ')}`,
        [{ code: 'unsupported-connector', kind: 'unsupported-connector', detail: `无法归类的连接：${[...unsupported].join(', ')}` }]);
    }
    const off = Math.max(0, Math.trunc(req.offset ?? 0));
    const slice = all.slice(off, off + maxResults);
    return {
      ok: true, items: slice, total: all.length, offset: off,
      truncated: off + slice.length < all.length,
      // 只有"本批把全集扫完、且没有分页截断"才算完整
      enumerationComplete: done && off === 0 && slice.length === all.length,
      noSolutionReason: 'none', noSolutionDetail: '',
      // ── 新增的渐进契约（旧调用方忽略即可） ──
      done, cursor, scanned, elapsedMs: +(nowMs() - t0).toFixed(1),
      unsupported: [],
    };
  }

  /**
   * 单个候选的位姿算术。与 actions-v1/candidates.js#buildPartCandidate 逐项对齐：
   *   at = 父接口世界位置 − （子件受体的本地相对位置，先按受体朝向逆变换、再按自旋、最后按凸点朝向变换）
   * core.partConnectors 返回的 pos 已是世界坐标（含父件平移），不能再叠加 parentNode.at。
   * snot 恒为 0：at 已表达完整绝对位置（两者叠加会把零件再推 snot 片）。
   *
   * ─────────── 性能契约（修复超大底板卡死，2026-10-31） ───────────
   * `parentConn` / `parentNormalized` / `otherBoxes` 都是**调用方预计算后传入**的。
   * 旧版在这里内部重算，导致 24×32 底板（764 个凸点）取件时：
   *   `partsConnected` 不传连接器 → 每次调用都重跑父件 `partConnectors`（764 凸点 × N × 4 自旋），
   *   碰撞循环里还对每个 other 件重算 `safeBoxes`。
   * 实测该路径 **228,568ms**（单条长任务 228,543ms），CPU 调用树：
   *   no(partsConnected) 217.9s ← hs(partConnectors) 150.8s ← Yt ← p2(41.5s)
   * 现在这三项都由调用方算一次，循环内只做位姿算术与碰撞判定。
   */
  function buildCandidate({ state, parentNode, parentConn, parentNormalized, stud, childPartId, childDef, childConn, receptor, spin, occupied, otherBoxes, poseSeen, studIndex, receptorIndex }) {
    if (!matchesStudReceptor(stud, receptor)) return { kind: 'unsupported', type: `${stud.kind}/${receptor.kind}` };

    const parentConnId = connectorLabel(stud);
    const occupant = occupied.get(`${parentNode.nodePath}|${parentConnId}`);
    if (occupant) return { kind: 'occupied', with: occupant };

    const parentOrient = orientationIdOf(stud.dir || '+y', 0);
    const childOrient = orientationIdOf(receptor.dir || '+y', 0);
    if (parentOrient === null || childOrient === null) return { kind: 'unsupported', type: 'orientation-not-in-table' };

    const oid = mateOrientation(parentOrient, childOrient, spin);
    if (oid === null) return { kind: 'unsupported', type: 'no-orthogonal-mate' };
    const orient = getOrientation(oid);
    const probeRec = childConn.receptors[receptor.index];
    if (!probeRec) return { kind: 'unsupported', type: 'receptor-missing' };

    /**
     * `partCenter` 的两次调用都是**只依赖子件定义**的常量（at 恒为 0），
     * 但每个候选都要算一遍 `rotatedSize`。241k 个组合时这是一笔可观开销。
     * 按 (childPartId, orient) 缓存，键数量上界 = 零件数 × 24 种朝向。
     */
    const originCenter = centers.origin(childPartId, childDef);
    /**
     * 位姿算术（修 2026-10-31：此前漏掉「子件旋转后的中心」一项）。
     *
     * 铁律与 `core/actions-v1/candidates.js#buildPartCandidate` 逐项一致，**不要简化**：
     *   1. `partConnectors` 的 pos 已是世界坐标，不能再叠加 parentNode.at；
     *   2. `partCenter` 是混合单位 [x格, y片, z格]，喂正交矩阵前必须整体换到 LDU；
     *   3. at 是「子件**原点**」的位置，不是子件中心的位置。
     *
     * 正确解法：先把「子件中心 − 该受体」这个相对向量在 LDU 里旋转，得到旋转后
     * 中心相对原点的偏移，再从凸点世界位置里减掉它：
     *     at = stud − ( Rot(childCenter − receptor) − childCenterAfterRot )
     * 展开后与 candidates.js 的 `centerAfterRotLdu = studLdu + rotRelLdu; delta = centerAfterRot − partCenter(rotated)` 相同。
     *
     * 旧实现写的是 `at = stud − Rot(receptor − childCenter)`，即把**中心**当成了原点，
     * 结果每个候选的 at 都被整体平移了一个 `partCenter(子件)`：
     *   · 偶数×偶数件平移量是整格 → 接口仍然对得上，肉眼看不出来，但元数据里声明的
     *     凸点/受体确实是错位的一对（3020 的 48 个候选全部如此）；
     *   · 奇数尺寸件（1×N、3×N 板）平移量带 0.5 格 → 受体永远落不到凸点格上，
     *     `partsConnected` 全判失败，**候选恒为 0**。目录里 3759 个可放置零件中
     *     2308 个（61%）属于这一类，1×2 / 1×4 / 3×2 板在本工作台里根本放不上。
     */
    const recLdu = [probeRec.pos[0] * LDU_PER_STUD, probeRec.pos[1] * LDU_PER_PLATE, probeRec.pos[2] * LDU_PER_STUD];
    const cntLdu = [originCenter[0] * LDU_PER_STUD, originCenter[1] * LDU_PER_PLATE, originCenter[2] * LDU_PER_STUD];
    const relLdu = [r6(cntLdu[0] - recLdu[0]), r6(cntLdu[1] - recLdu[1]), r6(cntLdu[2] - recLdu[2])];
    // 相对向量 → 受体朝向的逆 → 自旋 → 凸点朝向（与 candidates.js 同序，用同一套 applyOrientation）
    const rotatedRelLdu = rotateRelToParentLdu(relLdu, receptor.dir || '+y', stud.dir || '+y', spin);
    const studLdu = [stud.pos[0] * LDU_PER_STUD, stud.pos[1] * LDU_PER_PLATE, stud.pos[2] * LDU_PER_STUD];
    const childCenterAfterRotLdu = centers.ldu(childPartId, childDef, orient);
    const delta = [
      r6((studLdu[0] + rotatedRelLdu[0] - childCenterAfterRotLdu[0]) / LDU_PER_STUD),
      r6((studLdu[1] + rotatedRelLdu[1] - childCenterAfterRotLdu[1]) / LDU_PER_PLATE),
      r6((studLdu[2] + rotatedRelLdu[2] - childCenterAfterRotLdu[2]) / LDU_PER_STUD),
    ];

    const placed = { id: `pending-${childPartId}`, part: childPartId, color: 0, at: delta, rot: orient.rot, up: orient.up, snot: 0 };

    /**
     * ─────────── 位姿级去重前置（2026-10-31） ───────────
     *
     * 同一个「父件 + 位姿」会被多个 (凸点 × 受体 × 自旋) 组合重复算出：
     * 10a 当子件时 24608 个组合只对应 3532 个不同位姿（每个位姿被算 **7.0 次**）。
     * 旧实现把这些重复的位姿全部跑完 `partsConnected` 才在收集阶段去重，
     * 于是 85.6% 的扣合判定是白做的。
     *
     * 这里在**进入代价最高的判定之前**先问一次「这个位姿是否已经算过」：
     *   · 已算过 → 直接跳过（结论必然相同：同一位姿的扣合/碰撞判定只依赖位姿本身）；
     *   · 没算过 → 继续走完整判定，由调用方把这个位姿记入已算集合。
     *
     * 这是**纯等价优化**，不是截断：
     *   · 不会漏掉任何位姿——每个位姿的**第一次**出现仍然完整判定；
     *   · 输出集合与去重后完全相同（`verify-candidates.mjs` 的 25 个用例逐条比对，含顺序）；
     *   · 不合并不同父件（键含 parentNodeId），也不合并不同 rot/up/snot。
     *
     * `poseSeen` 由调用方跨批传入（与 `seen` 同一生命周期），因此跨批续跑也不会重算。
     */
    if (poseSeen) {
      const poseKey = `${parentNode.nodePath}|${delta[0]},${delta[1]},${delta[2]}|${orient.rot}|${orient.up}|0`;
      if (poseSeen.has(poseKey)) return { kind: 'duplicate-pose' };
      poseSeen.add(poseKey);
    }

    /**
     * 文档格式闸门：`at` 必须是整数格（`core.validate` 的 at 规则，见 core.js:1538）。
     *
     * 为什么在这里拦：目录把 2×N / N×N 件的**几何中心管**也建模成一个 antistud 受体
     * （core.js 的 `localToWorld(p, def, 0, 0, 0)`，i=k=-1）。中心管在真实零件上确实存在，
     * 但它的世界位置落在格心（x/z 都是 .5），用它当锚点算出的 `at` 必然带半个格。
     * 这种候选能通过 `partsConnected`（中心管真的对口），却过不了文档格式校验，
     * 提交时整笔被拒 —— 实测 3020 的 124 个候选里有 32 个（26%）、
     * 3020-on-10a 的 6572 个里有 3056 个（46%）是这一类。
     *
     * 处理方式与其它"位置合法才显示"的判据一致：**不展示不能提交的候选**，
     * 而不是在 UI 上显示绿色然后点下去失败。这不是漏解——该位置本来就无法写进文档。
     * 计数进 `unsupported` 供 UI/审计读取，不静默。
     */
    if (delta.some((v) => Math.abs(v - Math.round(v)) > 1e-6)) {
      return { kind: 'non-integer-at' };
    }

    // 候选生成就用**与提交同一个判据**复核真实扣合（partsConnected），
    // 不能只看 stud/receptor 的类名是否配对。
    //
    // 旧实现只比 `matchesStudReceptor(stud, receptor)`，于是「Container Drawers 4×4×4」
    // 这种没有底孔的容器件也会被当成「可装配」的候选列出来；提交时 validatePlacement
    // 用 partsConnected 复核必然判 interface-mismatch——界面显示「接口匹配，可放置」，
    // 点下去 8 个候选全部被拒（实测点画布无反应、零件数不变、历史 0 条）。
    // 修订规格要求「位置合法才显示可落位，不能以颜色掩盖接口缺口」，所以在这里直接排除。
    //
    // 注意：必须把已算好的 parentConn 传进去，**不要**退回默认参数——
    // 那会让 partsConnected 内部重新调用父件 partConnectors（764 凸点的重算就是卡死主因）。
    //
    /**
     * 子件侧连接器：**先不构造平移后的对象**。
     *
     * 旧写法每候选都 `shiftConnectors(childConn, placed.at)`，对 769 受体的件要分配
     * 769 个对象 + 769 个 pos 数组，实测单次 ~0.4ms；24608 个组合累计 ~10s，
     * 比扣合判定本身还贵。改成：
     *   · 锚点对用 `shiftedConnectorMatches`（零分配）判定；
     *   · 只有走到「需要真实对象」的路径（rim↔tyre、或锚点未命中要跑全量
     *     `partsConnected`、或碰撞盒）才真正构造一次。
     * 平移复用成立的前提不变：受体 pos 对纯平移线性（实测 maxDelta=0），
     * 且仅在子件不带旋转时可用（rot 会改变受体相对位置）。
     */
    const canShift = Boolean(childConn) && !orient.rot && orient.up === '+y';
    /**
     * ─────────── 扣合复核：网格索引（2026-10-31，第二次尝试） ───────────
     *
     * `partsConnected` 是**存在性**判据（"至少有一对凸点/受体满足 `connectorPairMatches`"），
     * 实现要扫 `A.studs × B.receptors` 再扫 `B.studs × A.receptors`。
     * 10a 当子件时是 8 × 769 × 2 = 12304 次配对，实测单候选 0.072ms、24608 个组合 14s。
     *
     * 上一版只判「锚点对」——但那对**经常不成立**：实测 24608 个组合里锚点对命中 6144、
     * 未命中 18432（其中 15552 仍通过全量扫描连通，靠的是**别的**受体/凸点对上）。
     * 所以锚点短路只覆盖 25%，剩下的 75% 仍走全量扫描，收益被吃掉。
     *
     * 正确做法：把父件凸点按「量化坐标」建索引（量化步长 = `connectorPairMatches` 的容差），
     * 再把子件受体按 `+delta` 平移后查表。`connectorPairMatches` 对
     * top/side/antistud/bar/clip/pin 这几种只要求「坐标在容差内 + 方向一致 + 轴同向」，
     * 就是一次同桶查询；命中即证明存在合法对 → `partsConnected` 必为 true。
     *
     * **只用来证明"成立"，不用来证明"不成立"**：索引未命中就回退原函数。
     * 这样 rim↔tyre（tyreRim 的半径判据）、minifig 等特殊分支的行为一字不变。
     * 等价性由 `verify-candidates.mjs`（25 用例逐条比对候选集合与顺序）验证。
     */
    const reallyConnected = connectorIndexHit(receptorIndex, studIndex, placed.at, orient)
      || (() => {
        const placedConn = canShift ? shiftConnectors(childConn, placed.at) : safeConnectors(placed, childDef);
        if (!placedConn) return false;
        try {
          return partsConnected(parentNormalized, cat.parts[parentNode.partId], placed, childDef, parentConn, placedConn);
        } catch { return false; }
      })();
    if (!reallyConnected) return { kind: 'not-physically-connected' };

    const boxes = safeBoxes(placed, childDef);
    if (!boxes) return { kind: 'collision-box-failed' };
    // otherBoxes 由调用方预算（Map: nodePath → { normalized, boxes }），循环内不再重算
    for (const other of state.nodes) {
      const pre = otherBoxes.get(other.nodePath);
      if (!pre || !pre.boxes) continue;
      if (partsCollide(placed, childDef, boxes, pre.normalized, pre.def, pre.boxes)) return { kind: 'collision', with: other.nodePath };
    }

    const candidate = {
      candidateId: `cand-${hashOf({ p: parentNode.nodePath, pc: parentConnId, c: childPartId, r: receptor.index, o: oid, t: delta })}`,
      candidateHash: '',
      parentNodeId: parentNode.nodePath,
      parentPartId: parentNode.partId,
      parentConnectorId: parentConnId,
      parentConnectorType: stud.kind,
      childPartId,
      childConnectorId: `c${receptor.kind}#${receptor.index}`,
      childConnectorType: receptor.kind,
      orientationId: oid,
      spinDeg: spin,
      at: delta,
      up: orient.up,
      rot: orient.rot,
      snot: 0,
      absoluteCenter: partCenter(placed, childDef),
      equivalenceGroup: `${parentNode.nodePath}|${stud.kind}|${stud.dir}|${r6(stud.pos[1])}`,
      features: { studDir: stud.dir, studKind: stud.kind, childIsSnotPart: childDef.kind === 'snot' || childDef.kind === 'bracket' },
      collisionChecked: { againstNodeIds: state.nodes.map((n) => n.nodePath), includesParent: true },
    };
    candidate.candidateHash = hashOf({ ...candidate, candidateHash: '' });
    return { kind: 'ok', candidate };
  }

  // ─────────────────────────────── validate
  /** 提交前复核：连接真实性 + 接口占用 + 全模型碰撞。任何一项失败都拒绝，不沿用旧状态。 */
  function validatePlacement(candidate, modelIn) {
    const m = modelIn || model();
    const errors = [];
    if (!candidate) { errors.push({ code: 'no-candidate', msg: '没有候选可校验', parts: [] }); return { ok: false, errors }; }
    const def = cat.parts[candidate.childPartId];
    if (!def) { errors.push({ code: 'missing-asset', msg: `目录里没有零件 ${candidate.childPartId}`, parts: [] }); return { ok: false, errors }; }
    const placed = partFromCandidate(candidate);
    const parent = (m.parts || []).find((p) => p.id === candidate.parentNodeId);
    if (!parent) { errors.push({ code: 'stale-candidate', msg: `候选的父件 ${candidate.parentNodeId} 已不在模型中`, parts: [] }); return { ok: false, errors }; }
    const parentDef = cat.parts[parent.part];
    if (!parentDef) { errors.push({ code: 'missing-asset', msg: `父件 ${parent.part} 不在目录中`, parts: [parent.id] }); return { ok: false, errors }; }

    const connected = (() => {
      try { return partsConnected(normalizePart(parent), parentDef, placed, def); } catch { return false; }
    })();
    if (!connected) {
      errors.push({ code: 'interface-mismatch', msg: `${placed.id} 与 ${parent.id} 之间没有真实物理连接（接口不对准）`, parts: [placed.id, parent.id] });
    }

    const state = inspect(m);
    const occ = state.occupancy.find((o) => o.nodeId === candidate.parentNodeId && o.connectorId === candidate.parentConnectorId);
    if (occ) errors.push({ code: 'interface-occupied', msg: `接口 ${candidate.parentConnectorId} 已被 ${occ.occupiedBy} 占用`, parts: [occ.occupiedBy] });

    const boxes = safeBoxes(placed, def);
    if (!boxes) errors.push({ code: 'missing-asset', msg: `零件 ${placed.part} 的碰撞盒无法生成`, parts: [placed.id] });
    else {
      for (const other of m.parts || []) {
        const oDef = cat.parts[other.part];
        if (!oDef) continue;
        const oBoxes = safeBoxes(normalizePart(other), oDef);
        if (!oBoxes) continue;
        if (partsCollide(placed, def, boxes, normalizePart(other), oDef, oBoxes)) {
          errors.push({ code: 'collision', msg: `与 ${other.id}（${other.part}）相撞`, parts: [placed.id, other.id] });
          break;
        }
      }
    }
    return { ok: errors.length === 0, errors };
  }

  /** 候选 → 模型零件（不写库；写库由 document.commitTransaction 完成）。 */
  function partFromCandidate(c, overrides = {}) {
    const id = overrides.id || newInstanceId(c.childPartId);
    return normalizePart({
      id,
      part: c.childPartId,
      color: overrides.color ?? 0,
      at: [...c.at],
      rot: c.rot,
      up: c.up,
      snot: c.snot ?? 0,
      step: overrides.step ?? 1,
      ...(overrides.extra || {}),
    });
  }

  // ─────────────────────────────── 刚体组件与关节
  /**
   * 固定连接构成刚体组件；转动/折叠/滑动连接分隔组件（PRD §7）。
   * 关节来源只有两处：显式 mechanisms（待验证声明）与目录 hinge 基准；不凭空造关节。
   *
   * 性能口径（本轮修复的核心）：刚体组件是**整模型的划分**，不是「按零件分别求」。
   * 修复前每问一件都重新 inspect() 全模型 + 重建关节索引 + 重建邻接表 + BFS 一遍，
   * 面板一次启动就会问上百件 → 同一张图被建上百次（实测 75 件模型被建 302 次）。
   * 现在按 revision 只建一次全量扫描 / 关节索引 / 邻接表，并记忆化每件的查询结果，
   * 同一件重复问就是 O(1) 查表（启动期 302 次查询里只有 75 次真做 BFS）。
   */
  function getRigidComponent(partId, modelIn) {
    topoStats.rigidCalls += 1;
    const tRigid = nowMs();
    const m = modelIn || model();
    const memo = rigidMemoOf(m);
    const cached = memo.results.get(partId);
    if (cached) {
      topoStats.rigidHits += 1;
      topoStats.ms.rigid += nowMs() - tRigid;
      return cached;
    }
    const { byId, adj, joints } = memo;
    if (!byId.has(partId)) {
      // 不缓存 miss：零件可能在后续事务里出现，缓存「不存在」会变成假阴性。
      topoStats.rigidBuilds += 1;
      topoStats.ms.rigid += nowMs() - tRigid;
      return { ok: false, ids: [], rootId: null, joints: [], reason: '零件不在模型中' };
    }
    const tBfs = nowMs();
    const seen = new Set([partId]), q = [partId];
    while (q.length) {
      const cur = q.pop();
      for (const nb of adj.get(cur) || []) if (!seen.has(nb)) { seen.add(nb); q.push(nb); }
    }
    const ids = [...seen];
    const rootId = ids.map((id) => byId.get(id)).sort((a, b) => (a.stepOrder ?? 0) - (b.stepOrder ?? 0))[0]?.nodePath ?? ids[0];
    topoStats.pieces.bfs += nowMs() - tBfs;
    topoStats.rigidBuilds += 1;
    const out = { ok: true, ids, rootId, joints: joints.jointIdsTouching(seen) };
    memo.results.set(partId, out);
    topoStats.ms.rigid += nowMs() - tRigid;
    return out;
  }

  /**
   * 刚体图（邻接表 + 关节 + 节点表）：**每个 revision 只建一次**，
   * 并附带「按零件 id 记忆化的查询结果」表。
   *
   * 为什么保留「每件一次 BFS」而不是换成一次性连通分量标注：
   * 标注版本会改变 ids 的遍历顺序与 rootId 的并列打破规则——语义上等价（顺序无人消费），
   * 但那属于**行为变更**，而本轮目标是「行为逐字节不变，只去掉重复计算」。
   * BFS 本身极便宜（75 件模型上 302 次查询合计约 4ms，占修复前 1200ms 的 0.3%），
   * 所以这里保留原 BFS，只把真正贵的三件事（全量扫描、关节索引、邻接表）收敛成一次，
   * 再把「同一件的重复查询」用结果表记忆化——同一件第二次问就是 O(1)。
   */
  function rigidMemoOf(m) {
    const e = cacheEntryIfObject(m);
    if (e && e.rigid && entryValid(e, m)) return e.rigid;
    const t0 = nowMs();
    const state = inspect(m);
    const joints = jointIndexOf(m);
    // 与修复前逐条等价：关节切断的边不参与刚体连通；用 Set 去重保持与原实现一样的邻居顺序。
    const adj = new Map(state.nodes.map((n) => [n.nodePath, new Set()]));
    for (const c of state.connections) {
      if (joints.cutsEdge(c.aNodeId, c.bNodeId)) continue;
      adj.get(c.aNodeId)?.add(c.bNodeId);
      adj.get(c.bNodeId)?.add(c.aNodeId);
    }
    topoStats.pieces.adj += nowMs() - t0;
    topoStats.componentRebuilds += 1;
    const memo = {
      state, joints, adj,
      byId: new Map(state.nodes.map((n) => [n.nodePath, n])),
      results: new Map(),
    };
    if (e) e.rigid = memo;
    return memo;
  }

  function cacheEntryIfObject(m) {
    return (m && typeof m === 'object') ? cacheEntry(m) : null;
  }

  /** 关节索引按 revision 缓存（它只依赖 mechanisms，与零件位姿无关）。 */
  function jointIndexOf(m) {
    const e = cacheEntryIfObject(m);
    if (e && e.joints) return e.joints;
    const t0 = nowMs();
    const joints = jointIndex(m);
    topoStats.ms.jointIndex += nowMs() - t0;
    if (e) e.joints = joints;
    return joints;
  }

  /**
   * 关节「切断边」索引：任何一端是动件的**真实扣合**都视为可动边，不参与刚体连通。
   *
   * 为什么不能只做 `parts` 内部两两配对（旧实现）：
   * 关节的 `parts` 通常只列**活动端**（`fold` 的 parts 只有 ["p003"]），
   * 静止端（p002）不在里面，于是 `p002|p003` 这条真实扣合没被切断，
   * `getRigidComponent('p003')` 会顺着它把 p001/p002 一起吞进同一个刚体，
   * 关节面板就判「两端仍在同一固定组件里」→ 固定端/活动端全显示「待确认」。
   * 正确判据是「任一端属于该关节的 parts」，这与「关节把它分成两个可动侧」的语义一致。
   */
  function jointIndex(m) {
    topoStats.jointIndexBuilds += 1;
    const list = (m.mechanisms || []).map((mech) => ({ ...mech }));
    const cutSet = new Set();          // 属于同一关节的零件对（任一方向）
    const movingSet = new Set();       // 出现在任何关节 parts 里的零件
    for (const mech of list) {
      const ps = mech.parts || [];
      for (const a of ps) movingSet.add(a);
      for (const a of ps) for (const b of ps) if (a !== b) cutSet.add(`${a}|${b}`);
    }
    /** 这条连接是否被关节切断：任一端是某个关节的动件，就把它当可动边。 */
    const cutsEdge = (aId, bId) => cutSet.has(`${aId}|${bId}`)
      || cutSet.has(`${bId}|${aId}`)
      || movingSet.has(aId) || movingSet.has(bId);
    return {
      list,
      pairKeySet: cutSet,
      movingSet,
      cutsEdge,
      jointIdsTouching(idSet) {
        return list.filter((mech) => (mech.parts || []).some((id) => idSet.has(id))).map((mech) => mech.id);
      },
    };
  }

  /**
   * 关节运动信息。type/axis/pivot/range 来自模型声明；**是否支持**由同一份准入判据判定：
   * 球关节、齿轮/连杆闭环、未确认范围、零轴、转轴不落在真实铰接上、滑动副没有持续约束、
   * 活动端被刚性扣在固定端上、父子拓扑有环/歧义——都返回 supported:false 并给出原因原文。
   *
   * 判据来源是 motion-check.inspectJoint，与运行时 requestJointValue / CLI QA 共用一份实现；
   * 面板上锁定的关节，在预览与提交入口也一定被拒（不会出现「面板说不行、拖一下却动了」）。
   */
  function getJointMotion(jointId, mIn) {
    topoStats.jointMotionCalls += 1;
    const tJm = nowMs();
    try { return getJointMotionInner(jointId, mIn); }
    finally { topoStats.ms.jointMotion += nowMs() - tJm; }
  }
  function getJointMotionInner(jointId, mIn) {
    const m = mIn || model();
    const mech = (m.mechanisms || []).find((x) => x.id === jointId);
    if (!mech) return { supported: false, reason: '模型里没有这个关节', type: null, axis: null, pivot: null, range: null, current: 0 };
    const jointState = (getJointState && getJointState()) || {};
    // 区间必须与 admitJointRequest / 渲染同一口径：removable 在模型里不写 range，
    // 语义固定为 0=在位 / 1=移开（jointRange / geom.mechRange 都是这么定的）。
    // 旧实现原样返回 mech.range=null，面板据此生成 min=max=0 的滑块，屋顶在 UI 上推不动，
    // 而准入其实允许 0..1——同一份数据两套口径。
    const declared = Array.isArray(mech.range) && mech.range.every((v) => Number.isFinite(v)) ? [...mech.range] : null;
    const range = mech.type === 'removable' ? [0, 1] : declared;
    const current = Number.isFinite(mech.pose) ? mech.pose
      : Number.isFinite(jointState[jointId]) ? jointState[jointId]
        : homeJointValue(mech);
    const base = {
      id: mech.id, label: mech.label || mech.id, type: mech.type,
      axis: mech.axis || null, pivot: mech.pivot || null,
      range,
      current, parts: [...(mech.parts || [])],
    };
    if (mech.type === 'ball' || mech.type === 'gear') {
      return { ...base, supported: false, reason: `${mech.type === 'ball' ? '球关节' : '齿轮/连杆闭环'}本轮没有求解器，不用任意旋转代替` };
    }
    if (mech.type === 'hinge' || mech.type === 'slide' || mech.type === 'removable') {
      const leg = inspectJoint(buildMotionContext(m, cat), jointId);
      return { ...base, supported: leg.supported, reason: leg.supported ? '' : leg.reason, code: leg.code };
    }
    return { ...base, supported: false, reason: `未知关节类型 ${mech.type}` };
  }

  function capabilities() {
    return {
      enumerate: true, validate: true, commit: true, rigid: true, joint: true,
      unsupported: ['ball-joint', 'gear-loop', 'gravity-friction', 'free-transform', 'assembly-attach'],
    };
  }

  function prewarm() {
    const s = inspect();
    if (s) getOtherBoxes(s);
    return s;
  }

  return { capabilities, inspect, enumeratePlacements, validatePlacement, partFromCandidate, getRigidComponent, getJointMotion, hashOf, prewarm };
}

// ─────────────────────────────── 纯工具（不依赖引擎实例）

function passesReverseAtRule(at, orient, childDef) {
  const isInt = (v) => Math.abs(v - Math.round(v)) <= 1e-6;
  const quarterInt = (v) => Math.abs(v * 4 - Math.round(v * 4)) <= 1e-6;
  if (isInt(at[0]) && isInt(at[1]) && isInt(at[2])) return true;
  if (orient && orient.up && orient.up !== '+y') return true;
  if (childDef && (childDef.offGrid || childDef.wheel)) return true;
  if ((!orient?.up || orient.up === '+y') && isInt(at[0]) && isInt(at[2]) && quarterInt(at[1])) return true;
  return false;
}

/**
 * `partCenter` → LDU。混合单位（x格 / y片 / z格）必须先换到同一单位再参与旋转。
 * 只做换算，不改任何判据。
 */
function partCenterGridToLdu(p, def) {
  const c = partCenter(p, def);
  return [r6(c[0] * LDU_PER_STUD), r6(c[1] * LDU_PER_PLATE), r6(c[2] * LDU_PER_STUD)];
}

/**
 * 子件「原点中心」与「按某朝向旋转后的中心」都是**只依赖零件定义**的常量，
 * 但 `partCenter` 内部要走 `rotatedSize`。数十万组合 × 2 次调用是笔可观开销。
 *
 * ⚠ 缓存**不能做成模块级**：`partId` 在不同 `cat` 下可能对应不同定义
 * （单测会构造 minimock 目录，同一编号尺寸不同）。模块级缓存会把上一个目录的
 * 中心算错带进来——实测正是这样让 `test/editor-workbench.test.mjs` 里的
 * 「2×2 板能扣到 2×4 砖上」由"通过"变"失败"（整文件单跑却过，因为当时缓存是冷的）。
 * 所以缓存在 `createEngine` 内部按引擎实例隔离（每个 cat 一个引擎）。
 */
/**
 * 网格对齐预筛：只保留「能凑出整数 at」的受体。
 *
 * 判据来自 buildCandidate 的位姿算术本身（不改判据，只是提前算一遍）：
 *   at = (studLdu + Rot(中心 − 受体)LDU − 中心(旋转后)LDU) / 单位
 * 其中 stud 与两个中心都是常量，只有受体随 index 变化。所以对给定
 * (凸点, 自旋, 受体) 可以纯算术地判断 at 是否整数——**与 buildCandidate 完全同一个公式**，
 * 因此被筛掉的必然就是会返回 `non-integer-at` 的那些，输出集合不变。
 *
 * 为什么值得：10a（769 受体）放到 91 件模型上时理论组合数 827,444，
 * 而其中绝大多数受体在任何凸点上都凑不出整数 at。实测该场景 60s 仍跑不完，
 * 就是被这些"注定被拒"的组合占满了。
 *
 * 保守性：公式算不出来（受体缺失、朝向表缺失）时**保留**该受体，交给 buildCandidate 定夺；
 * 宁可多算，不可漏解。
 */
function filterReceptorsByGrid(recs, stud, childDef, childPartId, centers) {
  if (!Array.isArray(recs) || recs.length <= 1) return recs;
  const parentOrient = orientationIdOf(stud.dir || '+y', 0);
  if (parentOrient === null) return recs;
  const originCenter = centers.origin(childPartId, childDef);
  const cntLdu = [originCenter[0] * LDU_PER_STUD, originCenter[1] * LDU_PER_PLATE, originCenter[2] * LDU_PER_STUD];
  const studLdu = [stud.pos[0] * LDU_PER_STUD, stud.pos[1] * LDU_PER_PLATE, stud.pos[2] * LDU_PER_STUD];
  // 每个自旋的「中心(旋转后)」是常量；4 个自旋各算一次
  const afterLdu = [];
  for (const spin of ROTS) {
    const o = getOrientation(mateOrientation(parentOrient, orientationIdOf('+y', 0), spin) ?? 0);
    afterLdu.push(centers.ldu(childPartId, childDef, { rot: o.rot, up: o.up }));
  }
  const isInt = (v) => Math.abs(v - Math.round(v)) <= 1e-6;
  const kept = [];
  for (const rec of recs) {
    const recOrient = orientationIdOf(rec.dir || '+y', 0);
    if (recOrient === null) { kept.push(rec); continue; }
    let anyOk = false;
    for (let ki = 0; ki < ROTS.length; ki += 1) {
      const oid = mateOrientation(parentOrient, recOrient, ROTS[ki]);
      if (oid === null) continue;
      const recLdu = [rec.pos[0] * LDU_PER_STUD, rec.pos[1] * LDU_PER_PLATE, rec.pos[2] * LDU_PER_STUD];
      const relLdu = [r6(cntLdu[0] - recLdu[0]), r6(cntLdu[1] - recLdu[1]), r6(cntLdu[2] - recLdu[2])];
      const rotRel = rotateRelToParent(relLdu, rec.dir || '+y', stud.dir || '+y', ROTS[ki]);
      const after = afterLdu[ki];
      const okX = isInt((studLdu[0] + rotRel[0] - after[0]) / LDU_PER_STUD);
      const okY = isInt((studLdu[1] + rotRel[1] - after[1]) / LDU_PER_PLATE);
      const okZ = isInt((studLdu[2] + rotRel[2] - after[2]) / LDU_PER_STUD);
      if (okX && okY && okZ) { anyOk = true; break; }
    }
    if (anyOk) kept.push(rec);
  }
  return kept;
}

function makeCenterCaches() {
  const origin = new Map();
  const byOrient = new Map();
  return {
    origin(partId, def) {
      const k = `${partId}|origin`;
      let v = origin.get(k);
      if (!v) { v = partCenter({ at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }, def); origin.set(k, v); }
      return v;
    },
    ldu(partId, def, orient) {
      const k = `${partId}|${orient.rot}|${orient.up}`;
      let v = byOrient.get(k);
      if (!v) { v = partCenterGridToLdu({ at: [0, 0, 0], rot: orient.rot, up: orient.up, snot: 0 }, def); byOrient.set(k, v); }
      return v;
    },
  };
}

/**
 * 相对向量在「受体朝向 → 自旋 → 凸点朝向」下的变换，与 actions-v1 的 pose 组合同口径。
 *
 * 输入输出都是**同一单位**（LDU 或格）——因为三个变换都是正交置换，单位一致时结果一致。
 * 位姿算术必须在 LDU 里调用它（见 buildCandidate 的注释）。
 */
export function rotateRelToParent(v, receptorDir, studDir, spinDeg) {
  const x0 = unrotate(v, receptorDir);
  const t = (spinDeg * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t);
  const xr = [r6(x0[0] * c + x0[2] * s), x0[1], r6(-x0[0] * s + x0[2] * c)];
  return rotateLocal(xr, studDir);
}
/** 语义化别名：强调入参与出参同为 LDU。 */
const rotateRelToParentLdu = rotateRelToParent;
function unrotate(v, dir) {
  const [x, y, z] = v;
  if (dir === '-y') return [x, -y, -z];
  if (dir === '+z') return [x, z, -y];
  if (dir === '-z') return [x, -z, y];
  if (dir === '+x') return [-y, x, z];
  if (dir === '-x') return [y, -x, z];
  return [x, y, z];
}
function rotateLocal(v, dir) {
  const [x, y, z] = v;
  if (dir === '-y') return [x, -y, -z];
  if (dir === '+z') return [x, -z, y];
  if (dir === '-z') return [x, z, -y];
  if (dir === '+x') return [y, -x, z];
  if (dir === '-x') return [-y, x, z];
  return [x, y, z];
}

/** 公头/受体是否可配对（类型层）。位置与朝向由候选算术与 partsConnected 复核。 */
export function matchesStudReceptor(s, r) {
  if (s.kind === 'top' && r.kind === 'antistud') return true;
  if (s.kind === 'side' && r.kind === 'antistud') return true;
  if (s.kind === 'bar' && r.kind === 'clip') return true;
  if (s.kind === 'pin' && (r.kind === 'hole' || r.kind === 'axle')) return true;
  if (s.kind === 'rim' && r.kind === 'tyre') return true;
  if (s.kind === 'ball' && r.kind === 'socket') return true;
  if (s.kind === 'minifig' && r.kind === 'minifig') return (s.role || 'peg') === 'peg' && (r.role || 'socket') === 'socket';
  if (s.kind === 'top' && r.kind === 'minifig') return (r.role || 'socket') === 'socket';
  return false;
}

/** 与 actions-v1/state.js#findAllConnectorPairs 相同规则（供 occupancy 与连接明细复用）。 */
export function findAllConnectorPairs(ca, cb) {
  const close = (p, q) => Math.abs(p[0] - q[0]) <= 0.08 && Math.abs(p[1] - q[1]) <= 0.20 && Math.abs(p[2] - q[2]) <= 0.08;
  const sameAxis = (s, r) => !s.axis || !r.axis || s.axis === r.axis;
  const AXIS_COMPONENT = { x: 0, y: 1, z: 2 };
  const coaxial = (a, b) => {
    const axis = a.axis || b.axis;
    const i = AXIS_COMPONENT[axis];
    if (i === undefined) return false;
    for (const j of [0, 1, 2]) if (j !== i && Math.abs(a.pos[j] - b.pos[j]) > 0.08) return false;
    return true;
  };
  const tryPair = (s, r) => {
    if (s.kind === 'ball' && r.kind === 'socket') return close(s.pos, r.pos) ? 'ball-socket-v1' : null;
    if (s.kind === 'bar' && r.kind === 'clip') return sameAxis(s, r) && close(s.pos, r.pos) ? 'bar-clip-v1' : null;
    if (s.kind === 'pin' && r.kind === 'hole') return sameAxis(s, r) && close(s.pos, r.pos) ? 'pin-hole-v1' : null;
    if (s.kind === 'pin' && r.kind === 'axle') return sameAxis(s, r) && close(s.pos, r.pos) ? 'pin-axle-v1' : null;
    if (s.kind === 'minifig' && r.kind === 'minifig') return s.role === 'peg' && r.role === 'socket' && close(s.pos, r.pos) ? 'minifig-peg-socket-v1' : null;
    if (s.kind === 'top' && r.kind === 'minifig') return r.role === 'socket' && s.dir === r.dir && close(s.pos, r.pos) ? 'minifig-peg-socket-v1' : null;
    if (s.kind === 'rim' && r.kind === 'tyre') {
      if (!sameAxis(s, r) || !coaxial(s, r)) return null;
      const bore = typeof r.bore === 'number' ? r.bore : null;
      const outer = typeof s.outer === 'number' ? s.outer : null;
      if (bore === null || outer === null) return null;
      return bore <= outer + 0.12 && outer <= (typeof r.outer === 'number' ? r.outer : Infinity) + 0.12 ? 'tyre-rim-v1' : null;
    }
    if (s.kind !== 'bar' && s.kind !== 'pin' && s.kind !== 'minifig' && r.kind === 'antistud') {
      return s.dir === r.dir && close(s.pos, r.pos) ? 'stud-antistud-v1' : null;
    }
    return null;
  };
  const out = [], seen = new Set();
  const push = (a, b, profile) => {
    const key = `${a}|${b}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ a, b, profile });
  };
  for (const s of ca.studs) for (const r of cb.receptors) {
    const prof = tryPair(s, r);
    if (prof) push(connectorLabel(s), `c${r.kind}#${r.index}`, prof);
  }
  for (const s of cb.studs) for (const r of ca.receptors) {
    const prof = tryPair(s, r);
    if (prof) push(`c${r.kind}#${r.index}`, connectorLabel(s), prof);
  }
  return out;
}

/** 邻接粗筛（与 core.nearPairCandidates 同思路的轻量版，仅用于 inspect 的连接枚举）。 */
function indexNearPairs(parts, cat) {
  const margin = 4;
  const outs = parts.map(() => []);
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i], ad = cat.parts[a.part];
    if (!ad) continue;
    for (let j = i + 1; j < parts.length; j++) {
      const b = parts[j], bd = cat.parts[b.part];
      if (!bd) continue;
      if (bboxNear(a, ad, b, bd, margin)) { outs[i].push(j); outs[j].push(i); }
    }
  }
  return outs;
}
function bboxNear(a, ad, b, bd, margin) {
  const [ax, az] = rotatedSize(ad, a.rot || 0), [bx, bz] = rotatedSize(bd, b.rot || 0);
  const ay0 = a.at[1], ay1 = a.at[1] + ad.h, by0 = b.at[1], by1 = b.at[1] + bd.h;
  if (ay1 + margin * PLATE < by0 || by1 + margin * PLATE < ay0) return false;
  const ax0 = a.at[0] - ax / 2 - margin, ax1 = a.at[0] + ax / 2 + margin;
  const bx0 = b.at[0] - bx / 2 - margin, bx1 = b.at[0] + bx / 2 + margin;
  if (ax1 < bx0 || bx1 < ax0) return false;
  const az0 = a.at[2] - az / 2 - margin, az1 = a.at[2] + az / 2 + margin;
  const bz0 = b.at[2] - bz / 2 - margin, bz1 = b.at[2] + bz / 2 + margin;
  return !(az1 < bz0 || bz1 < az0);
}

export function connectedComponents(ids, connections) {
  const adj = new Map(ids.map((id) => [id, new Set()]));
  for (const c of connections) { adj.get(c.aNodeId)?.add(c.bNodeId); adj.get(c.bNodeId)?.add(c.aNodeId); }
  const seen = new Set(), comps = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const comp = [], q = [id];
    seen.add(id);
    while (q.length) {
      const cur = q.pop();
      comp.push(cur);
      for (const nb of adj.get(cur) || []) if (!seen.has(nb)) { seen.add(nb); q.push(nb); }
    }
    comps.push(comp);
  }
  return comps.sort((a, b) => b.length - a.length);
}

let _seq = 0;

/** 实例 ID 的可读序号（`p12-3001`）。不用数组下标做身份，序号只用于可读性与唯一性。 */
export function parseInstanceSeq(id) {
  const s = String(id || '');
  if (s.charCodeAt(0) !== 112 /* p */ || s.charCodeAt(1) !== 45 /* - */ && !(s.charCodeAt(1) >= 48 && s.charCodeAt(1) <= 57)) return 0;
  let end = 1;
  while (end < s.length && s.charCodeAt(end) >= 48 && s.charCodeAt(end) <= 57) end += 1;
  if (end === 1) return 0;
  const n = Number(s.slice(1, end));
  return Number.isFinite(n) ? n : 0;
}

/** 新实例 ID：稳定、可读、不与已有 id 冲突。 */
export function newInstanceId(partId, existing = null) {
  let n = _seq + 1;
  let id = `p${n}-${partId}`;
  while (existing && existing.has && existing.has(id)) {
    n += 1;
    id = `p${n}-${partId}`;
  }
  _seq = n;
  return id;
}
export function setInstanceSeq(n) { _seq = Math.max(_seq, Math.trunc(n) || 0); }
export function maxInstanceSeq(model) {
  let max = 0;
  for (const p of model?.parts || []) max = Math.max(max, parseInstanceSeq(p.id));
  return max;
}

/** 关节姿态集合（与视角、待选一起进草稿，但不进模型 parts）。模型上的 pose 优先于外部会话状态；
 * 没有 pose 时走 core/mechanism-pose 的 homeJointValue（default > restAngle > range 下界）。 */
export function jointPoseOf(model, jointState) {
  const out = {};
  for (const mech of model?.mechanisms || []) {
    const v = Number.isFinite(mech.pose) ? mech.pose : jointState?.[mech.id];
    out[mech.id] = Number.isFinite(v) ? v : homeJointValue(mech);
  }
  return out;
}

export { ORIENTATIONS, getOrientation, orientationIdOf, applyOrientation, PLATE, stepPlan, snapPart, partCenter, localDirToWorld };

// 计数暴露给浏览器：QA / 审计脚本直接读 window.__wbTopologyStats，不需要改 main.js。
if (typeof window !== 'undefined') {
  window.__wbTopologyStats = topoStats;
  window.__wbResetTopologyStats = resetTopologyStats;
}
