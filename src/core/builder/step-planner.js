/**
 * @fileoverview 自动分步规划、严格接口过滤与顶盖提取。
 */

import { planBenchBuild } from './instruction-plan.js';
import { partBoxes, validate, partConnectors, partsConnected, connectorPairMatches, rimTyreMatches, partAabbWithMargin, nearPairCandidates, moduleMap, partModule } from '../core.js';


export const r6 = (v) => Math.round(v * 1e6) / 1e6;

// ---------------------------------------------------------------- 严格接口筛选（唯一实现）
//
// findCandidates 与 tryAdd 的**显式 on+stud+receptor 分支**必须用同一套口径。旧实现里
// 显式分支完全不读 requireStudKinds / requireReceptorKinds / minEngagedConnectors ——
// 调用方声明「只认 pin 接口、至少 2 点扣合」之后，同一组参数仍能靠 snapPart 成功落位，
// 声明形同虚设。这里把 kind 校验与父件集合规范化提到模块层，两处共用：
//   · 未知 kind 直接抛错（拼错的接口名不能被静默忽略）；
//   · 字符串数组校验；空数组视为「不限接口」→ 由调用方决定是否拒绝。
export const VALID_STUD_KINDS = Object.freeze(['top', 'side', 'pin', 'hole', 'axle', 'rim', 'tyre', 'bar', 'clip', 'ball', 'socket', 'minifig']);
export const VALID_REC_KINDS = Object.freeze(['antistud', 'hole', 'axle', 'tyre', 'clip', 'socket', 'minifig']);
export const STUD_KIND_SET = new Set(VALID_STUD_KINDS);
export const REC_KIND_SET = new Set(VALID_REC_KINDS);

/** 规范化 kind 筛选：undefined → null；否则必须是这些合法 kind 的字符串数组。 */
export function normalizeKindFilter(arr, valid, name, where = 'builder') {
  if (arr === undefined) return null;
  if (!Array.isArray(arr) || !arr.every((k) => typeof k === 'string')) {
    throw new Error(`${where}：opts.${name} 必须是字符串数组，收到 ${JSON.stringify(arr)}`);
  }
  const validSet = valid instanceof Set ? valid : new Set(valid);
  const bad = arr.filter((k) => !validSet.has(k));
  if (bad.length) {
    throw new Error(`${where}：opts.${name} 含未知连接器 kind ${JSON.stringify(bad)}（可用：${[...validSet].join('/')}）——拼错的接口名不能被静默忽略`);
  }
  return new Set(arr);
}

/** 规范化 minEngagedConnectors：undefined → null；否则必须是 ≥0 的整数。 */
export function normalizeMinEngaged(v, where = 'builder') {
  if (v === undefined) return null;
  if (!Number.isInteger(v) || v < 0) {
    throw new Error(`${where}：opts.minEngagedConnectors 必须是 ≥0 的整数，收到 ${JSON.stringify(v)}`);
  }
  return v;
}

/**
 * 两件之间的真实扣合对数（**唯一计数口径**）：
 *   · connectorPairMatches —— 凸点↔底孔、销↔孔/轴孔、人仔榫↔榫眼、球头↔球窝、把柄↔夹口；
 *   · rim↔tyre —— 轮辋与轮胎的轴向嵌套，`connectorPairMatches` 不认，但 `core.partsConnected`
 *     认它（src/core/core.js:1783），validate 的 studPairCount 与 interface-contract 的
 *     expectedEngagementOnParent 也都单独计入。这里必须一致，否则「轮胎扣在轮辋上」会被
 *     判成 0 点扣合，声明 minEngaged:1 的合法装配反而被拒。
 * 双向都数：父件凸点↔子件底孔、父件底孔↔子件凸点（倒扣）。
 */
export function countConnectionPairs(connA, defA, connB, defB) {
  let n = 0;
  const oneWay = (studs, receptors, sDef, rDef) => {
    for (const s of studs || []) {
      for (const r of receptors || []) {
        if (s.kind === 'rim' && r.kind === 'tyre') {
          if (rimTyreMatches(s, sDef, r, rDef)) n++;
          continue;
        }
        if (connectorPairMatches(s, r)) n++;
      }
    }
  };
  oneWay(connA.studs, connB.receptors, defA, defB);
  oneWay(connB.studs, connA.receptors, defB, defA);
  return n;
}

// ---------------------------------------------------------------- 自动分步（autoStep）
//
// 目标：把一个只会「按搭建顺序编号」的模型（典型：脚本里 stepOf() 每件 +1，81 件 = 81 步）重排成
// 人类说明书可用的分步。**只改 step 与 steps[]**；坐标/旋转/颜色/模块/证据/机关一律不动。
//
// 三条准则，每条都落到一个可验证的副作用上：
//   ① 物理支撑拓扑：任何零件的 step 严格大于「支撑它」的零件。这里不另发明判据——支撑图用与
//      validate 完全相同的语义（partConnectors + partsConnected + snap.on / mount 显式扣合），
//      再用「从施工基准面出发的最短支撑距离」编号。最短路径上每一级都严格更近，于是任何零件都能
//      沿一条**全部零件的 step 都 ≤ 自己**的路径回到基准面 —— 这正是 validate 里 reach() 的判定式，
//      所以重排后 step-order 警告必然为 0（见 test/builder.test.mjs）。
//   ② 同类同层对称聚类：diagonalQuad / orthoQuad / mirror 写进 note 的族标记（「对角对称」/
//      「正交 90° 旋转对称」/「mirror(...)」）在同一层、同一 part+color 内聚成一组同一步；
//      每步件数 ≤ maxPerStep（默认 8），超出时按最近邻链切块。
//   ③ 子组件独立成步：modules[].subassembly 的成员在子组件内部按自己的支撑顺序编号，整段排在主体
//      之后、attach 步之前；attach 步只写 steps[]、不含零件（stepPlan 的 sub/attachStep 逻辑据此识别）。

/** note 里由对称原语写入的族标记 → 族名（措辞与 builder.diagonalQuad / orthoQuad / mirror 一致） */
const SYMMETRY_NOTE_TAGS = [
  { re: /对角对称/, tag: 'diagonal' },
  { re: /正交\s*90°\s*旋转对称/, tag: 'ortho' },
  { re: /镜像|mirror\(/, tag: 'mirror' },
];

/**
 * 「整次调用」族标记：alternatingCore / interlockedCross 写下 `错缝咬合组#<编号>`。
 * 与对称族不同，这类组**跨零件编号、跨颜色**也必须整组留在同一步（一次调用的输出是
 * 说明书里「一起铺上去的一层/一个十字」），所以 atomsOf 对 group: 前缀的族改用组号当键。
 */
const GROUP_NOTE_RE = /错缝咬合组#([^\s（）()]+)/;

/** 零件所属的对称族（无标记返回 null）。只看 note —— 族标记是原语写下的唯一权威证据，不靠坐标猜。 */
export function symmetryFamily(part) {
  const note = typeof part?.note === 'string' ? part.note : '';
  if (!note) return null;
  const g = GROUP_NOTE_RE.exec(note);
  if (g) return `group:${g[1]}`;
  for (const { re, tag } of SYMMETRY_NOTE_TAGS) if (re.test(note)) return tag;
  return null;
}

/**
 * 支撑图：与 validate 的扣合图同口径（3D 连接器实测 + snap.on / mount 显式扣合）。
 * 刻意不追求与 validate 的边集逐条等价——**少**一条边只会把零件排到更晚的步骤（永远安全），
 * **多**一条边才会破坏 step-order，所以这里始终站在保守的一侧。
 */
function buildSupportGraph(list, catalog, physicalOnly = false) {
  const good = [];
  for (const p of list) {
    const def = catalog?.parts?.[p.part];
    if (def) good.push({ p, def });
  }
  const connMap = new Map();
  for (const { p, def } of good) {
    try { connMap.set(p.id, partConnectors(p, def)); } catch { connMap.set(p.id, { studs: [], receptors: [] }); }
  }
  const aabbs = good.map(({ p, def }) => partAabbWithMargin(p, def, connMap.get(p.id)));
  const near = nearPairCandidates(aabbs);
  const adj = new Map(good.map(({ p }) => [p.id, new Set()]));
  const link = (a, b) => { if (a !== b && adj.has(a) && adj.has(b)) { adj.get(a).add(b); adj.get(b).add(a); } };
  for (let i = 0; i < good.length; i++) {
    for (const j of near[i]) {
      const a = good[i], b = good[j];
      if (partsConnected(a.p, a.def, b.p, b.def, connMap.get(a.p.id), connMap.get(b.p.id))) link(a.p.id, b.p.id);
    }
  }
  if (physicalOnly) return { adj, connMap };
  const known = new Set(good.map(({ p }) => p.id));
  for (const { p } of good) {
    for (const ref of [p.snap?.on, p.mount]) if (typeof ref === 'string' && known.has(ref)) link(p.id, ref);
  }
  return { adj, known };
}

/** 在 idSet 内做 BFS 分层（seeds 为第 0 层），返回 Map(id → 距种子最短支撑距离) */
function bfsLevels(idSet, adj, seeds) {
  const level = new Map(), q = [];
  for (const id of seeds) if (idSet.has(id) && !level.has(id)) { level.set(id, 0); q.push(id); }
  for (let h = 0; h < q.length; h++) {
    const cur = q[h], L = level.get(cur);
    for (const nb of adj.get(cur) || []) if (idSet.has(nb) && !level.has(nb)) { level.set(nb, L + 1); q.push(nb); }
  }
  return level;
}

/** 最近邻链排序：从最靠 (-z, -x) 的一件出发，每次取剩余里最近的一件（完全确定性，无随机） */
function orderByProximity(list) {
  const key = (p) => [p.at?.[2] ?? 0, p.at?.[0] ?? 0, p.id];
  const rest = list.slice().sort((a, b) => {
    const ka = key(a), kb = key(b);
    return (ka[0] - kb[0]) || (ka[1] - kb[1]) || (ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0);
  });
  if (!rest.length) return [];
  const out = [rest.shift()];
  while (rest.length) {
    const cur = out[out.length - 1];
    let best = 0, bestD = Infinity;
    for (let i = 0; i < rest.length; i++) {
      const dx = (rest[i].at?.[0] ?? 0) - (cur.at?.[0] ?? 0), dz = (rest[i].at?.[2] ?? 0) - (cur.at?.[2] ?? 0);
      const d = dx * dx + dz * dz;
      if (d < bestD) { bestD = d; best = i; }
    }
    out.push(rest.splice(best, 1)[0]);
  }
  return out;
}

function chunksOf(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * 原子的划分：一个「原子」是**不可拆开**的一小组零件，会整组落进同一步：
 *   ① 由 diagonalQuad / orthoQuad / mirror 产出的对称族（同族同 part 同 color 同层，整族一个原子）；
 *   ② alternatingCore / interlockedCross 产出的「错缝咬合组」（整次调用 = 一个原子，跨件号跨颜色也不拆）；
 *   ③ 同 (part, color, 层) 且同一 snap 父件的兄弟件（说明书里天然是一把抓起的同一步）。
 * 原子 > maxPerStep 时（例如 4 向前后左右共 12 件同款）才按邻近链切开——准则允许的例外只有这一种。
 */
function atomsOf(items, maxPerStep) {
  const keyed = new Map();
  for (const p of items) {
    const fam = symmetryFamily(p);
    const isGroup = typeof fam === 'string' && fam.startsWith('group:');
    const k = isGroup
      ? `g\u0000${fam}`
      : fam
        ? `f\u0000${fam}\u0000${p.part}\u0000${p.color}\u0000${p.at[1]}`
        : `p\u0000${p.part}\u0000${p.color}\u0000${p.at[1]}\u0000${typeof p.snap?.on === 'string' ? p.snap.on : ''}`;
    if (!keyed.has(k)) keyed.set(k, []);
    keyed.get(k).push(p);
  }
  const atoms = [];
  for (const k of [...keyed.keys()].sort()) {
    const list = orderByProximity(keyed.get(k));
    // 「错缝咬合组」是一个物理整体（一层核心 / 一个十字）：整组一个原子，超过 maxPerStep 也不切开。
    // 对称族（diagonalQuad / orthoQuad / mirror）仍按 maxPerStep 切块——那是同款件的重复放置，
    // 分步拿起不破坏结构；而咬合组一旦拆开，单独一层就散成互不支撑的碎片。
    if (k.startsWith('g\u0000')) { atoms.push(list); continue; }
    for (const chunk of chunksOf(list, maxPerStep)) atoms.push(chunk);
  }
  // 原子的先后：先低的、再按件号/位置（确定性）
  const first = (list, f) => list.reduce((m, p) => Math.min(m, f(p)), Infinity);
  const s = (v) => String(v);
  atoms.sort((a, b) => (first(a, (p) => p.at[1]) - first(b, (p) => p.at[1]))
    || (s(first(a, (p) => p.part)) < s(first(b, (p) => p.part)) ? -1 : s(first(a, (p) => p.part)) > s(first(b, (p) => p.part)) ? 1 : 0)
    || (first(a, (p) => p.at[0]) - first(b, (p) => p.at[0]))
    || (first(a, (p) => p.at[2]) - first(b, (p) => p.at[2])));
  return atoms;
}

/**
 * 同一支撑层内的装箱：把原子按顺序塞进不超过 maxPerStep 的批次；尽量让同 part+color 的同批。
 * 保证每步件数 ∈ [1, maxPerStep]（除非单个原子本身就超限，那种情况已在 atomsOf 里切开）。
 */
function packAtoms(items, maxPerStep) {
  const atoms = atomsOf(items, maxPerStep);
  const batches = [];
  let cur = [], curN = 0;
  for (const atom of atoms) {
    if (curN + atom.length > maxPerStep && cur.length) { batches.push(cur); cur = []; curN = 0; }
    cur.push(...atom);
    curN += atom.length;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

/** 一步的标题（模块标签 + y 片区间 + 件数；纯装饰，不参与任何判定） */
function autoStepTitle(list, model) {
  if (!list || !list.length) return '';
  const mods = new Map((model.modules || []).filter((m) => m && typeof m.id === 'string').map((m) => [m.id, m]));
  const mids = new Set(list.map((p) => partModule(p)));
  const label = mids.size === 1 ? (mods.get([...mids][0])?.label || null) : null;
  const ys = list.map((p) => p.at[1]);
  const y0 = Math.min(...ys), y1 = Math.max(...ys);
  const span = y0 === y1 ? `y ${y0} 片` : `y ${y0}–${y1} 片`;
  return `${label ? `${label} · ` : ''}${span} · ${list.length} 件`;
}

/**
 * 细长立柱识别 + 顶盖提取（`extractSubassemblies` 的核心）。
 *
 * 动机：v10 这类「细柱 + 大顶盖」的模型，图纸按层往上垒会把读者逼到最后一步才发现
 * 「顶盖悬在 2 格见方的柱子上、手根本伸不进去」。正确工艺是先在地上把顶盖拼好、再整块扣上去。
 * 但**只有真需要**的时候才拆——把每个模型都拆成子组件会让普通叠砖模型凭空多出一堆 attach 步。
 *
 * 判据（必须同时成立，宁缺勿滥）：
 *   ① 立柱：一件顶面 ≤ 2×2 格的东西，竖直往上真的连出了一条 ≥ 9 片高的柱子
 *      （沿 +y 逐层找与下一件真实扣合、且水平投影仍在 2×2 内的件），柱子顶端不能再有它自己的宽平台；
 *   ② 顶盖：柱顶之上的**连通块** ≥ 6 件，且其中没有任何一件坐在地面上；
 *   ③ 接口窄：顶盖与其余部分之间只有 ≤ 2 件相连（典型就是柱顶这一处）——
 *      接口一多说明它本来就铺在墙上，拆出去反而多此一举。
 *
 * 与 v10 的真实对应：四条对角臂的 1×1 柱各高 9 片（3005/3003/3004 + 3023 托板），
 * 柱顶上压着 y 28 起的整块十字顶盖（8 件）——正是这条判据要抓的形态。
 *
 * 返回 [{ moduleId, label, partIds, column, columnHeight }]；连通判定完全基于传入的 adj
 * （与 validate 同一张扣合图），不另写一套。
 */
export function extractTopCaps(usable, catalog, mods, adj, { minColumnPlates = 9, minCapParts = 6 } = {}) {
  const defOf = (p) => catalog?.parts?.[p.part];
  const byId = new Map(usable.map((p) => [p.id, p]));
  const boxesOf = (p) => {
    const def = defOf(p);
    if (!def) return [];
    try { return partBoxes(p, def); } catch { return []; }
  };
  const sizeOf = (p) => {
    const def = defOf(p);
    if (!def || !Array.isArray(def.size)) return null;
    const rot = ((p.rot || 0) / 90) % 2;
    const [sx, sz] = rot ? [def.size[1], def.size[0]] : def.size;
    return { sx, sz, h: def.h };
  };
  const groundY = (() => {
    let g = Infinity;
    for (const p of usable) for (const b of boxesOf(p)) g = Math.min(g, b.y0);
    return Number.isFinite(g) ? g : 0;
  })();

  // —— 柱：沿 +y 逐层往上，每一步都要求「与当前顶部件真实扣合、顶面正好对上、水平不超出 2×2」——
  // 从每一件 footpint ≤2×2 的件起爬，只保留最高的那几条（同一根柱子会被多次起爬，取最长的一条）。
  const chains = [];
  for (const start of usable) {
    const s0 = sizeOf(start);
    if (!s0 || s0.sx > 2 || s0.sz > 2) continue;
    const chain = [start];
    let cur = start, curTop = start.at[1] + s0.h;
    for (let guard = 0; guard < 64; guard++) {
      const nbList = [...(adj.get(cur.id) || [])];
      let next = null;
      for (const nb of nbList) {
        const q = byId.get(nb);
        if (!q || chain.includes(q)) continue;
        const qs = sizeOf(q);
        if (!qs || qs.sx > 2 || qs.sz > 2) continue;
        if (q.at[1] !== curTop) continue;                 // 必须正好接在当前顶面上
        if (Math.abs(q.at[0] - start.at[0]) > 2 || Math.abs(q.at[2] - start.at[2]) > 2) continue;
        next = q; break;
      }
      if (!next) break;
      chain.push(next);
      curTop = next.at[1] + sizeOf(next).h;
      cur = next;
    }
    const height = curTop - start.at[1];
    if (height < minColumnPlates) continue;
    chains.push({ chain, top: cur, topY: curTop, height });
  }
  if (!chains.length) return [];

  // 同一根柱子会被它的每一节重新爬一次 → 只留顶端最高的那条（按顶端 id 去重，保留最长链）
  const bestByTop = new Map();
  for (const c of chains) {
    const k = c.top.id;
    const prevHit = bestByTop.get(k);
    if (!prevHit || c.chain.length > prevHit.chain.length) bestByTop.set(k, c);
  }
  const columns = [...bestByTop.values()].sort((a, b) => b.height - a.height);

  const out = [];
  const claimed = new Set();
  for (const col of columns) {
    if (claimed.has(col.top.id)) continue;
    // —— 顶盖：从柱顶往上/往外扩，但**不许往下**回到柱子（y ≥ 顶端件的 at[1]）——
    const cap = new Set([col.top.id]); const q = [col.top.id];
    const colSet = new Set(col.chain.map((p) => p.id));
    while (q.length) {
      const cur = q.pop();
      for (const nb of adj.get(cur) || []) {
        if (cap.has(nb) || colSet.has(nb)) continue;      // 不把柱子的其它节当成顶盖
        const nbP = byId.get(nb);
        if (!nbP || nbP.at[1] < col.top.at[1]) continue;
        cap.add(nb); q.push(nb);
      }
    }
    // 与先前（更高/更长的）柱子提取出的顶盖相交 → 同一块顶盖，不重复拆成两个子组件。
    // 判据取「有任何重叠就跳过」而不是「全部重叠才跳过」：两个 cap 相交时哪一个都不完整，
    // 硬拆出来的第二个子组件会把第一个的零件一半留在原地，attach 步就扣不上了。
    let overlap = false;
    for (const id of cap) if (claimed.has(id)) { overlap = true; break; }
    if (overlap) continue;
    if (cap.size < minCapParts) continue;
    // ② 顶盖不得自己接地
    const capBottom = Math.min(...[...cap].flatMap((id) => boxesOf(byId.get(id)).map((b) => b.y0)));
    if (!Number.isFinite(capBottom) || capBottom <= groundY + 0.05) continue;
    // ②b 顶盖必须是「盖」而不是「整机上壳」：不能超过全模型一半的零件。
    //    机甲这类模型的主干本身就是一根 1×2 的细柱，按拓扑它会一路爬到整机上壳——
    //    那种情形拆成子组件毫无意义（读者还是得先拼 63 件再扣上去），所以按比例挡掉。
    if (cap.size * 2 > usable.length) continue;
    // ③ 接口必须全是细柱：顶盖外接的每一件占格都得 ≤2×2。
    //    只要还连着一堵宽墙/一块大板，就说明它本来就铺在主体上（拆出去反而多此一举）；
    //    反过来，只由细柱托着的顶盖正是「手伸不进去、必须先拼好再整体扣上」的形态。
    const outside = new Set();
    for (const id of cap) for (const nb of adj.get(id) || []) if (!cap.has(nb)) outside.add(nb);
    if (!outside.size) continue;                          // 完全孤立的盖子在别处报 floating
    let allSlender = true;
    for (const id of outside) {
      const o = byId.get(id), os = o && sizeOf(o);
      if (!os || os.sx > 2 || os.sz > 2) { allSlender = false; break; }
    }
    if (!allSlender) continue;
    for (const id of cap) claimed.add(id);
    out.push({
      // module id 由柱顶零件派生：同一模型多次调用结果完全一致（无随机、无全局计数器）
      moduleId: `cap_${col.top.id}`,
      label: '顶盖模块',
      partIds: [...cap].sort(),
      column: col.chain.map((p) => p.id),
      columnHeight: col.height,
    });
  }
  return out.sort((a, b) => b.partIds.length - a.partIds.length || a.moduleId.localeCompare(b.moduleId));
}

/**
 * 自动分步规划（纯函数，不修改入参）。
 *
 * @param {object} model    .brick.json 模型
 * @param {object} catalog  { parts, colors }
 * @param {object} opts     { force=false, maxPerStep=8, extractSubassemblies=false }
 * @returns {{ model: object, stepOf: Map<string, number>, steps: number, changed: number,
 *             parts: number, stepOrderWarnings: number, warnings: object[], extracted: object[] }}
 *
 * force=false（默认）尊重既有分步：零件 step 一律不动；模型没有 steps 字段时按现有步号补出 steps[]，
 * 已有 steps 时只补缺失的步号（**不改变任何装配顺序**）。
 * force=true 按三条准则整体重排。
 * extractSubassemblies=true（需配合 force=true）额外把「细长立柱上的大顶盖」拆成独立子组件：
 * 先在子步骤里拼好顶盖，末尾用一个 attach 步整体扣上（见 extractTopCaps 的判据）。
 * 默认 false —— 现有调用（P3 用 force:true 把 v10 从 81 步压到 20 步）的行为逐位不变。
 */
export function planAutoSteps(model, catalog, opts = {}) {
  const force = opts.force === true || opts.guide === true;
  const maxPerStep = Number.isInteger(opts.maxPerStep) && opts.maxPerStep >= 1 ? opts.maxPerStep : opts.guide ? 2 : 8;
  const extractSubassemblies = opts.extractSubassemblies === true;
  const src = model && typeof model === 'object' ? model : {};
  const srcParts = Array.isArray(src.parts) ? src.parts : [];
  // 深拷贝：at/evidence 是数组，snap 是对象（除 step/steps 外一律按原值保留，不做任何结构改写）
  const next = { ...src, parts: srcParts.map((p) => (p && typeof p === 'object'
    ? { ...p, ...(Array.isArray(p.at) ? { at: [...p.at] } : {}), ...(p.snap ? { snap: { ...p.snap } } : {}), ...(p.evidence ? { evidence: [...p.evidence] } : {}) }
    : p)) };
  const usable = next.parts.filter((p) => p && typeof p.id === 'string' && Array.isArray(p.at));
  const byId = new Map(usable.map((p) => [p.id, p]));
  const oldDefs = (Array.isArray(src.steps) ? src.steps : []).filter((s) => s && Number.isInteger(s.n));
  const stepOf = new Map();
  const changedIds = [];
  let extracted = [];
  let guideFallback = false;

  const finish = () => {
    next.steps = (Array.isArray(next.steps) ? next.steps : []).slice().sort((a, b) => a.n - b.n);
    const v = validate(next, catalog, {assemblyAudit: opts.guide === true});
    const stepOrderWarnings = v.warnings.filter((w) => w.code === 'step-order').length;
    return {
      model: next, stepOf, steps: next.steps.length, changed: changedIds.length, parts: next.parts.length,
      stepOrderWarnings, warnings: v.warnings, errors: v.errors, extracted, guideFallback,
    };
  };

  if (!force) {
    for (const p of usable) stepOf.set(p.id, p.step);
    const nums = [...new Set(usable.map((p) => p.step).filter(Number.isInteger))].sort((a, b) => a - b);
    if (!oldDefs.length) {
      next.steps = nums.map((n) => ({ n, title: autoStepTitle(next.parts.filter((p) => p && p.step === n), next) }));
    } else {
      const have = new Set(oldDefs.map((s) => s.n));
      next.steps = [
        ...oldDefs.map((s) => ({ ...s })),
        ...nums.filter((n) => !have.has(n)).map((n) => ({ n, title: autoStepTitle(next.parts.filter((p) => p && p.step === n), next) })),
      ];
    }
    return finish();
  }

  if (opts.guide) {
    const graph = buildSupportGraph(usable, catalog, true);
    const planned = planBenchBuild(next, catalog, graph, maxPerStep);
    if (planned) {
      next.parts.forEach((p,i) => {
        stepOf.set(p.id,p.step);
        if (p.step !== srcParts[i].step) changedIds.push(p.id);
      });
      return finish();
    }
    // Unsupported assemblies keep their declared groups. Report this explicitly.
    guideFallback = true;
    next.parts.forEach((p,i) => {
      if (!p) return;
      if (srcParts[i].module === undefined) delete p.module;
      else p.module = srcParts[i].module;
    });
  }
  // ---------------------------------------------------------------- force：整体重排
  if (next.meta?.guide || next.meta?.buildMode === 'handheld') {
    next.meta = {...next.meta}; delete next.meta.guide; delete next.meta.buildMode;
  }
  const { adj } = buildSupportGraph(usable, catalog);
  // 子组件归属：沿 module.parent 链找最近的 subassembly 模块（与 core.subOfModule 同口径）
  const mods = moduleMap(next);
  const subIds = (next.modules || []).filter((m) => m && typeof m.id === 'string' && m.subassembly).map((m) => m.id);

  // —— extractSubassemblies：把「细长立柱上的大顶盖」声明成新的子组件 ——
  //
  // 只在与已有子组件**不相交**的零件上提取（已经声明过的模块归调用方，绝不重排它的成员），
  // 并且只有当顶盖模块不与任何既有子组件共享零件时才新建模块。
  // 顺序很关键：先声明 modules[]，下面 subOfPart / subMembers / 编号逻辑一律按同一份 subIds 工作，
  // 于是被提取出来的顶盖自动获得「独立子步骤 → 末尾 attach 步」的完整流程，不需要第二套分支。
  if (extractSubassemblies) {
    const preOwned = new Set();
    const preMods = moduleMap(next);
    for (const p of usable) {
      let id = partModule(p), guard = 0;
      while (id && preMods.has(id) && guard++ < 64) { if (preMods.get(id).subassembly) { preOwned.add(p.id); break; } id = preMods.get(id).parent; }
    }
    const free = usable.filter((p) => !preOwned.has(p.id));
    // adj 里含全部件；只把「自由件」之间的边留给提取器，避免把已有子组件的成员拖进来
    const freeSet = new Set(free.map((p) => p.id));
    const freeAdj = new Map(free.map((p) => [p.id, new Set([...(adj.get(p.id) || [])].filter((nb) => freeSet.has(nb)))]));
    const caps = extractTopCaps(free, catalog, preMods, freeAdj);
    if (caps.length) {
      const added = [];
      for (const cap of caps) {
        const id = cap.moduleId;
        if (mods.has(id)) continue;                        // id 撞车（模型里已有同名模块）：跳过，不覆盖
        const m = { id, label: cap.label, subassembly: true, note: `自动提取：${cap.column.length} 件细柱（高 ${cap.columnHeight} 片）上的顶盖，先在旁边拼好后整体扣上` };
        added.push(m);
      }
      if (added.length) {
        // 提取前模型可能只写了 parts[].module 而 modules[] 为空（v10 就是这样：base/core/cap/columns
        // 四个名字只出现在零件上）。一旦我们往 modules[] 里写东西，validate 的 module-unknown
        // 就会把这些**本来就有**的名字全报成「未定义模块」。这里把它们一并声明成普通模块
        // （不带 subassembly / explode，行为与「未声明」时一致），只是把隐含的命名显式化。
        const declared = new Set([...(Array.isArray(next.modules) ? next.modules : []).map((m) => m && m.id), ...added.map((m) => m.id)]);
        const implicit = [];
        for (const p of usable) {
          const name = partModule(p);
          if (typeof name !== 'string' || declared.has(name)) continue;
          declared.add(name);
          implicit.push({ id: name, label: name });
        }
        next.modules = [...(Array.isArray(next.modules) ? next.modules : []), ...implicit, ...added];
        // mods / subIds 必须跟着更新：下面 subOfPart、subMembers 都用它们
        for (const m of [...implicit, ...added]) mods.set(m.id, m);
        for (const m of added) subIds.push(m.id);
        for (const cap of caps) {
          if (!mods.has(cap.moduleId)) continue;
          for (const id of cap.partIds) { const p = byId.get(id); if (p) p.module = cap.moduleId; }
          extracted.push({ moduleId: cap.moduleId, label: cap.label, parts: cap.partIds, column: cap.column, columnHeight: cap.columnHeight });
        }
      }
    }
  }

  const subOfPart = (p) => {
    let id = partModule(p), guard = 0;
    while (id && mods.has(id) && guard++ < 64) {
      const m = mods.get(id);
      if (m.subassembly) return id;
      id = m.parent;
    }
    return null;
  };
  const subMembers = new Map(subIds.map((id) => [id, []]));
  const mainIds = new Set();
  for (const p of usable) {
    const sid = subOfPart(p);
    if (sid && subMembers.has(sid)) subMembers.get(sid).push(p.id);
    else mainIds.add(p.id);
  }

  const ordered = [];   // [{ ids: string[], attach?: string }]

  // ① 主体：支撑 BFS 的「最短支撑距离」= 施工层号；同层内按对称族原子装箱到 maxPerStep
  const flip = next.flip === true || next.meta?.flip === true;
  const ys = usable.map((p) => p.at[1]);
  const groundY = ys.length ? (flip ? Math.max(...ys) : Math.min(...ys)) : 0;
  const mainList = usable.filter((p) => mainIds.has(p.id));
  const levels = bfsLevels(mainIds, adj, mainList.filter((p) => p.at[1] === groundY).map((p) => p.id));
  let maxL = levels.size ? Math.max(...levels.values()) : -1;
  // 没连到基准面的散块：块内最底层重新起 BFS，排在已连通部分之后
  // （validate 会另报 floating，这里只保证编号不崩、不产生新的 step-order）
  let remaining = [...mainIds].filter((id) => !levels.has(id));
  while (remaining.length) {
    const rest = new Set(remaining);
    const lo = Math.min(...remaining.map((id) => byId.get(id).at[1]));
    const got = bfsLevels(rest, adj, remaining.filter((id) => byId.get(id).at[1] === lo));
    if (!got.size) { for (const id of remaining) levels.set(id, ++maxL); break; }
    for (const [id, L] of got) levels.set(id, maxL + 1 + L);
    maxL = Math.max(...levels.values());
    remaining = remaining.filter((id) => !levels.has(id));
  }
  const pushPacked = (setOf, levelMap) => {
    for (const L of [...new Set(levelMap.values())].sort((a, b) => a - b)) {
      const ids = [...levelMap.entries()].filter(([, l]) => l === L).map(([id]) => id).sort()
        .filter((id) => byId.get(id));
      for (const batch of packAtoms(ids.map((id) => byId.get(id)), maxPerStep)) {
        for (const chunk of opts.guide ? chunksOf(batch,maxPerStep) : [batch]) ordered.push({ids:chunk.map(p=>p.id)});
      }
    }
  };
  pushPacked(mainIds, levels);

  // ② 子组件：内部按自己的最底层做 BFS，整段排在主体之后、attach 之前
  for (const subId of subIds.slice().sort()) {
    const members = subMembers.get(subId) || [];
    if (members.length) {
      const memberSet = new Set(members);
      const mLo = Math.min(...members.map((id) => byId.get(id).at[1]));
      const mLv = bfsLevels(memberSet, adj, members.filter((id) => byId.get(id).at[1] === mLo));
      let mL = mLv.size ? Math.max(...mLv.values()) : 0;
      for (const id of members) if (!mLv.has(id)) mLv.set(id, ++mL);
      pushPacked(memberSet, mLv);
    }
    if (members.length || oldDefs.some((s) => s.attach === subId)) ordered.push({ ids: [], attach: subId });
  }

  // ③ 按批次顺序编号，并生成 steps[]（零件集合完全相同的旧步骤沿用原 title/note）
  const oldByKey = new Map();
  for (const d of oldDefs) {
    const ps = usable.filter((p) => p.step === d.n).map((p) => p.id).sort().join('|');
    if (ps && !oldByKey.has(ps)) oldByKey.set(ps, d);
  }
  const defs = [];
  ordered.forEach((batch, i) => {
    const n = i + 1;
    for (const id of batch.ids) {
      const p = byId.get(id);
      if (p.step !== n) changedIds.push(id);
      p.step = n;
      stepOf.set(id, n);
    }
    if (batch.attach) {
      const label = mods.get(batch.attach)?.label || batch.attach;
      defs.push({ n, title: `装上${label}`, attach: batch.attach });
      return;
    }
    const old = oldByKey.get(batch.ids.slice().sort().join('|'));
    const list = batch.ids.map((id) => byId.get(id));
    defs.push({ n, title: old?.title || autoStepTitle(list, next), ...(old?.note ? { note: old.note } : {}) });
  });
  next.steps = defs;
  return finish();
}

/** Validate a plan before writing any part of it back to a live builder. */
export function prepareBuilderSteps(input,catalog,opts) {
  const guide = opts.guide ?? (opts.force === undefined && !input.steps?.length && input.parts.length>2 &&
    new Set(input.parts.map(p=>p.step)).size===1);
  const res = planAutoSteps(input,catalog,{...opts,guide});
  if (res.stepOrderWarnings) {
    const bad = res.warnings.filter(w=>w.code==='step-order');
    const head = bad.slice(0,3).map(w=>`  - ${w.msg}`).join('\n');
    throw new Error(`autoStep：重排后仍有 ${bad.length} 条 step-order 警告（支撑顺序非法）：\n${head}${bad.length>3?'\n  …':''}`);
  }
  const summary = {
    steps:res.steps,changed:res.changed,stepOrderWarnings:res.stepOrderWarnings,parts:res.parts,
    ...(guide ? {guideFallback:res.guideFallback,warnings:res.warnings,errors:res.errors} : {}),
    extracted:res.extracted.map(e=>({...e,parts:[...e.parts],column:[...e.column]})),
  };
  return {res,summary};
}

