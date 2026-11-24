// src/core/interface-contract.js
//
// 「接口契约」求解层：把「这件必须扣在那件的这类接口上、且至少 N 点扣合」写成可执行约束，
// 并在落位前**按点名的父件重新数扣合**，避免 builder 的两处已知宽松口径：
//
//   ① `findCandidates({minEngagedConnectors})` 的扣合数是对**全部已有零件**累加
//      （src/core/builder.js:1169-1188）。「指定父件上的两颗凸点」在旧实现里并不成立：
//      另一件相邻零件上的单点也能凑数。
//   ② 显式 `on+stud+receptor` 分支（src/core/builder.js:911-930）完全不读 minEngaged / require*，
//      只要 snapPart 能算坐标就落位。
//
// 本模块不修改 builder（那是另一位负责人的文件），而是在**调用侧**做三件事：
//   1. 只接受点名父件（`parent` 或 `parents[]`）+ 显式接口 kind 的契约；缺一项直接抛错，
//      不允许退化成「全模型最近搜索」。
//   2. 对每个候选先用 snapPart 复算几何，再**只按该父件**数真实扣合（含 rim↔tyre 的轴向配合），
//      不达 `minEngaged` 的候选在落位前就被丢弃。
//   3. 落位后复算一次并产出 receipt（requested / actual / engagedOnParent / pose），
//      供 buildTrace 逐条记录；同一 (part,color,pose,at,rot,up) 的再次请求按去重处理。
//
// 设计约束（与任务书一致）：
//   · 不手写悬空小数：坐标一律来自 findCandidates/snapPart（允许的 `anchor` 只用于**同分候选**的
//     确定性择一，且限制在 anchorRadius 内，不做全局最近点查询）。
//   · 轴向单连接（pin/axle、rim/tyre）天然只有 1 对扣合，`minEngaged` 默认按接口类型取 1；
//     只有 stud-on-top / side 才默认要求 ≥2（单凸点悬臂）。
//   · 不同姿态的同件号必须能被诊断：`poseAmbiguity()` 对比同类请求的姿态集合。

import { snapPart, partBoxes, partConnectors, connectorPairMatches, rimTyreMatches } from './core.js';

/** 轴向连接器 kind：允许 1 对扣合（销/孔、轮辋/轮胎）。 */
export const AXIAL_KINDS = Object.freeze(['pin', 'hole', 'axle', 'rim', 'tyre', 'bar', 'clip']);
const AXIAL_SET = new Set(AXIAL_KINDS);

export const isAxialKind = (kind) => AXIAL_SET.has(String(kind));

/** 扣合数默认门槛：stud-on-top/side 至少 2 点；轴向接口 1 点。 */
export function defaultMinEngaged({ under = false, requireStudKinds = null, requireReceptorKinds = null } = {}) {
  const kinds = [...(requireStudKinds || []), ...(requireReceptorKinds || [])];
  if (kinds.length && kinds.every((k) => isAxialKind(k))) return 1;
  return 2;
}

/** 规范化并校验契约；缺父件或接口筛选直接抛错（不允许退化为全局搜索）。 */
export function normalizeContract(contract = {}) {
  const parents = contract.parents !== undefined
    ? contract.parents
    : (contract.parent !== undefined ? [contract.parent] : undefined);
  if (!Array.isArray(parents) || !parents.length || !parents.every((x) => typeof x === 'string' && x)) {
    throw new Error('interface-contract：必须显式给 parent 或非空 parents[]（本模块不接受「全模型搜索」）');
  }
  // 空数组等同未给：`requireStudKinds: []` 是「不限接口」，正是本模块要禁止的写法。
  const asList = (v) => (Array.isArray(v) && v.length ? v : null);
  const requireStudKinds = asList(contract.requireStudKinds);
  const requireReceptorKinds = asList(contract.requireReceptorKinds);
  // `anyInterface: true` 是**显式**的「不限接口种类」，且只在同时点名父件时才允许。
  // 它不会放宽父件、扣合门槛与车体包络，只在生成器的兜底档里用于「说明书接口在目录里
  // 换成了别的 kind」这种情形；trace 里逐条记 anyInterface:true，由集成人复核。
  const anyInterface = contract.anyInterface === true;
  if (requireStudKinds === null && requireReceptorKinds === null && !anyInterface) {
    throw new Error('interface-contract：必须显式给非空的 requireStudKinds / requireReceptorKinds，或显式 anyInterface:true（接口类型不允许留空 / 不允许用 [] 表示不限）');
  }
  if (anyInterface && (requireStudKinds !== null || requireReceptorKinds !== null)) {
    throw new Error('interface-contract：anyInterface:true 不能与 requireStudKinds / requireReceptorKinds 同时给（语义重叠）');
  }
  for (const [name, arr] of [['requireStudKinds', requireStudKinds], ['requireReceptorKinds', requireReceptorKinds]]) {
    if (arr !== null && (!Array.isArray(arr) || !arr.every((k) => typeof k === 'string' && k))) {
      throw new Error(`interface-contract：${name} 必须是非空字符串数组或 null`);
    }
  }
  if (contract.requireStudKinds !== undefined && requireStudKinds === null && contract.requireStudKinds !== null) {
    throw new Error('interface-contract：requireStudKinds 不能是空数组（要么给具体 kind，要么整个省略）');
  }
  if (contract.requireReceptorKinds !== undefined && requireReceptorKinds === null && contract.requireReceptorKinds !== null) {
    throw new Error('interface-contract：requireReceptorKinds 不能是空数组（要么给具体 kind，要么整个省略）');
  }
  const minEngaged = contract.minEngaged !== undefined
    ? contract.minEngaged
    : defaultMinEngaged({ under: Boolean(contract.under), requireStudKinds, requireReceptorKinds });
  if (!Number.isInteger(minEngaged) || minEngaged < 1) {
    throw new Error(`interface-contract：minEngaged 必须是 ≥1 的整数，收到 ${JSON.stringify(minEngaged)}`);
  }
  const anchorRadius = contract.anchorRadius === undefined ? 1.5 : Number(contract.anchorRadius);
  if (!Number.isFinite(anchorRadius) || anchorRadius < 0) {
    throw new Error(`interface-contract：anchorRadius 必须是 ≥0 的有限数，收到 ${JSON.stringify(contract.anchorRadius)}`);
  }
  // 页面区域：可选 { x:[min,max], z:[min,max] }，按落位件的**最小角点**过滤。
  // 它来自说明书版面（车头/车尾/左/右/座舱），不是「全模型最近点搜索」的替代品：
  // 区域内的候选仍必须满足点名父件 + 接口 kind + 多点扣合。
  // 世界包围盒上限（可选）：{ x:[min,max], z:[min,max], y:[min,max] }（y 单位片）。
  // 用途：把落位限制在车体足迹内（例如底盘的真实 partBoxes 并集），防止「扣在底盘某颗凸点上、
  // 但零件主体探出车外」这种几何合法、结构无意义的落位。与 region 的区别：
  // region 只过滤 at（最小角点），bounds 过滤**整个零件的实体盒**。
  let bounds = null;
  if (contract.bounds !== undefined && contract.bounds !== null) {
    const b0 = contract.bounds;
    const okPair = (v) => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite) && v[0] <= v[1];
    if (!b0 || !okPair(b0.x) || !okPair(b0.z) || (b0.y !== undefined && !okPair(b0.y))) {
      throw new Error(`interface-contract：bounds 必须是 { x:[min,max], z:[min,max], y?:[min,max] }（min≤max），收到 ${JSON.stringify(b0)}`);
    }
    bounds = { x: [...b0.x], z: [...b0.z], ...(b0.y ? { y: [...b0.y] } : {}) };
  }
  let region = null;
  if (contract.region !== undefined && contract.region !== null) {
    const r = contract.region;
    const okPair = (v) => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite) && v[0] <= v[1];
    if (!r || !okPair(r.x) || !okPair(r.z)) {
      throw new Error(`interface-contract：region 必须是 { x:[min,max], z:[min,max] }（min≤max），收到 ${JSON.stringify(r)}`);
    }
    region = { x: [...r.x], z: [...r.z] };
  }
  return {
    parents: [...parents],
    anyInterface,
    under: Boolean(contract.under),
    requireStudKinds,
    requireReceptorKinds,
    minEngaged,
    pose: contract.pose,
    rot: contract.rot,
    up: contract.up,
    anchor: Array.isArray(contract.anchor) && contract.anchor.length === 3 ? [...contract.anchor] : null,
    anchorRadius,
    region,
    bounds,
    pinsAxis: contract.pinsAxis ?? null,
    label: contract.label ?? null,
    mode: contract.mode ?? null,
  };
}

/**
 * 只按**该父件**复算候选落位后的真实扣合对数。
 * 返回 { ok, at, rot, up, under, engaged, pairs[], pinsAxis, pins[] }；
 * snapPart 抛错（接口不匹配/底孔越界）→ { ok:false, error }。
 */
export function expectedEngagementOnParent({ catalog, parent, candidate, part, color = 0, pose, under = false }) {
  const pDef = catalog.parts[parent.part];
  const cDef = catalog.parts[part];
  if (!pDef) return { ok: false, error: `父件 ${parent.id} 的零件 ${parent.part} 不在目录中` };
  if (!cDef) return { ok: false, error: `零件 ${part} 不在目录中` };
  const probe = {
    id: '_contract_probe', part, color,
    ...(candidate.rot !== undefined ? { rot: candidate.rot } : {}),
    ...(candidate.up !== undefined ? { up: candidate.up } : {}),
    ...(pose !== undefined ? { pose } : {}),
  };
  let placed;
  try {
    placed = snapPart(parent, pDef, candidate.stud, probe, cDef, candidate.receptor, { under });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const connP = partConnectors(parent, pDef);
  const connC = partConnectors(placed, cDef);
  const pairs = [];
  for (const s of connC.studs) {
    for (const r of connP.receptors) {
      if (connectorPairMatches(s, r)) pairs.push({ side: 'child-stud', stud: s, receptor: r });
    }
  }
  for (const s of connP.studs) {
    for (const r of connC.receptors) {
      if (connectorPairMatches(s, r)) pairs.push({ side: 'parent-stud', stud: s, receptor: r });
    }
  }
  // rim↔tyre 不是 connectorPairMatches 的合法对，但 partsConnected 认它（src/core/core.js:1783）。
  for (const s of connC.studs) {
    for (const r of connP.receptors) {
      if (s.kind === 'rim' && r.kind === 'tyre' && rimTyreMatches(s, cDef, r, pDef)) pairs.push({ side: 'rim-tyre', stud: s, receptor: r });
    }
  }
  for (const s of connP.studs) {
    for (const r of connC.receptors) {
      if (s.kind === 'rim' && r.kind === 'tyre' && rimTyreMatches(s, pDef, r, cDef)) pairs.push({ side: 'rim-tyre', stud: s, receptor: r });
    }
  }
  // 轮轴销可能在**父件**上（轴孔式连接：子件只有 axle 底孔、父件才有 pin）。
  // pinsAxis 描述的是本次真正参与扣合的那根销的轴向，因此两侧都收。
  const ownPins = connC.studs.filter((s) => s.kind === 'pin');
  const parentPins = pairs.filter((p) => p.side === 'parent-stud' && p.stud?.kind === 'pin').map((p) => p.stud);
  const pins = [...ownPins, ...parentPins];
  const axes = [...new Set(pins.map((s) => s.axis).filter(Boolean))];
  return {
    ok: true,
    at: placed.at, rot: placed.rot ?? candidate.rot ?? 0, up: placed.up ?? candidate.up ?? '+y',
    under,
    engaged: pairs.length,
    pairs: pairs.map((p) => ({ side: p.side, stud: p.receptor?.kind || p.stud?.kind, pos: p.receptor?.pos || p.stud?.pos })),
    pins: pins.map((s) => ({ axis: s.axis, pos: s.pos })),
    pinsAxis: axes.length === 1 ? axes[0] : null,
  };
}

/** 请求签名：同一 (part,color) + 同一父件集合 + 同一接口 kind + 同一扣合门槛 + 同一姿态 = 同一段图例。 */
function requestSignature(part, color, contract) {
  const c = normalizeContract(contract);
  return JSON.stringify([
    String(part), color, c.parents.slice().sort(), c.anyInterface, c.under,
    c.requireStudKinds ? [...c.requireStudKinds].sort() : null,
    c.requireReceptorKinds ? [...c.requireReceptorKinds].sort() : null,
    c.minEngaged, c.pose ?? null, c.region, c.anchor, c.pinsAxis,
  ]);
}
/** 请求级去重表（仅 dedupeByRequest 分支使用；按 builder 实例隔离在调用方传入的 Map 上更安全，
 *  这里用 WeakMap 以 builder 为键，避免跨模型串味）。 */
const requestRegistryByBuilder = new WeakMap();
const registryFor = (builder) => {
  if (!requestRegistryByBuilder.has(builder)) requestRegistryByBuilder.set(builder, new Map());
  return requestRegistryByBuilder.get(builder);
};
const lex = (c) => [c.at?.[2] ?? 0, c.at?.[0] ?? 0, c.at?.[1] ?? 0, c.rot ?? 0, c.up ?? '', c.stud ?? 0, c.receptor ?? 0];
const cmpLex = (a, b) => {
  const A = lex(a), B = lex(b);
  for (let i = 0; i < A.length; i++) {
    if (A[i] === B[i]) continue;
    return typeof A[i] === 'number' ? A[i] - B[i] : String(A[i]).localeCompare(String(B[i]));
  }
  return 0;
};

/**
 * 严格枚举 + 按父件复算 + 确定性排序。
 * 返回 { candidates:[{candidate, engagement, pinsAxis}], rejected, ambiguity, contract }。
 * 排序口径（可复现，无随机）：
 *   ① pinsAxis 符合契约；② 按父件扣合数降序；③ 若给了 anchor：距离 anchor（切比雪夫）≤ anchorRadius
 *   的优先（仅作同分内的**局部**定向，不是全局最近点）；④ 字典序 (z,x,y,rot,up,stud,receptor)。
 */
export function findStrictPlacements(builder, catalog, part, contract, { color = 0 } = {}) {
  const c = normalizeContract(contract);
  const byId = new Map(c.parents.map((id) => [id, builder.getPart(id)]));
  for (const [id, p] of byId) if (!p) throw new Error(`interface-contract：父件 ${id} 还没有 add 过（拼错的父件 id 不允许静默变成零候选）`);
  const raw = builder.findCandidates(part, {
    parentParts: c.parents,
    under: c.under,
    ...(c.pose !== undefined ? { pose: c.pose } : {}),
    ...(c.rot !== undefined ? { rot: c.rot } : {}),
    ...(c.up !== undefined ? { up: c.up } : {}),
    requireStudKinds: c.requireStudKinds ?? undefined,
    requireReceptorKinds: c.requireReceptorKinds ?? undefined,
    ambiguousDetail: true,
    rankPhysics: true,
    avoidStudIntrusion: true,
  });
  // rejected.builder 保留 builder.findCandidates 自己的淘汰明细（collision / intrusion /
  // engagement / studKind…）。没有它，本层显示「0 候选、0 淘汰」时无法区分
  // 「接口不存在」与「接口存在但全部撞件」——诊断必须落到这一层。
  const rejected = { engagement: 0, pinsAxis: 0, geometry: 0, region: 0, bounds: 0, builder: raw.ambiguity?.rejected ?? null };
  const candidates = [];
  for (const cand of raw) {
    if (c.bounds) {
      // 用真实多盒（含旋转）判包络；越界即淘汰——只允许「整体在车体足迹内」的落位。
      const probe = { id: '_bounds_probe', part, color, at: cand.at, rot: cand.rot, up: cand.up };
      let bad = false;
      for (const q of partBoxes(probe, catalog.parts[part])) {
        if (q.x0 < c.bounds.x[0] - 1e-6 || q.x1 > c.bounds.x[1] + 1e-6) { bad = true; break; }
        if (q.z0 < c.bounds.z[0] - 1e-6 || q.z1 > c.bounds.z[1] + 1e-6) { bad = true; break; }
        if (c.bounds.y && (q.y0 < c.bounds.y[0] - 1e-6 || q.y1 > c.bounds.y[1] + 1e-6)) { bad = true; break; }
      }
      if (bad) { rejected.bounds++; continue; }
    }
    if (c.region) {
      // region 判的是**零件实体足迹**必须落在页面区域内（不是 at 最小角点）。
      // 用 at 判会让「2×6 长件沿 x 摆放」这种情形被错误地收窄到 2 格宽。
      const [x0, x1] = c.region.x, [z0, z1] = c.region.z;
      const probe = { id: '_region_probe', part, color, at: cand.at, rot: cand.rot, up: cand.up };
      const boxes = partBoxes(probe, catalog.parts[part]);
      const inside = boxes.length > 0 && boxes.every((q) =>
        q.x0 >= x0 - 1e-6 && q.x1 <= x1 + 1e-6 && q.z0 >= z0 - 1e-6 && q.z1 <= z1 + 1e-6);
      if (!inside) { rejected.region++; continue; }
    }
    const parent = byId.get(cand.on);
    const eng = expectedEngagementOnParent({ catalog, parent, candidate: cand, part, color, pose: c.pose, under: c.under });
    if (!eng.ok) { rejected.geometry++; continue; }
    if (eng.engaged < c.minEngaged) { rejected.engagement++; continue; }
    if (c.pinsAxis && eng.pinsAxis !== c.pinsAxis) { rejected.pinsAxis++; continue; }
    candidates.push({ ...cand, candidate: cand, engagement: eng.engaged, engagedOnParent: eng.engaged, pinsAxis: eng.pinsAxis, placement: eng });
  }
  const anchorDist = (x) => (c.anchor ? Math.max(...[0, 2].map((i) => Math.abs((x.at?.[i] ?? 0) - c.anchor[i]))) : Infinity);
  candidates.sort((a, b) => {
    if ((b.engagedOnParent || 0) !== (a.engagedOnParent || 0)) return (b.engagedOnParent || 0) - (a.engagedOnParent || 0);
    if (c.anchor) {
      const da = anchorDist(a), db = anchorDist(b);
      const inA = da <= c.anchorRadius + 1e-9, inB = db <= c.anchorRadius + 1e-9;
      if (inA !== inB) return inA ? -1 : 1;
      if (inA && inB && Math.abs(da - db) > 1e-9) return da - db;
    }
    return cmpLex(a, b);
  });
  const distinctPoses = new Set(candidates.map((x) => `${x.at}|${x.rot}|${x.up}|${x.under ? 1 : 0}`));
  return {
    contract: c,
    candidates,
    rejected,
    ambiguity: raw.ambiguity ? {
      total: raw.ambiguity.total,
      ambiguousTie: raw.ambiguity.ambiguousTie,
      duplicatePoses: raw.ambiguity.duplicatePoses,
      hint: raw.ambiguity.hint,
    } : null,
    distinctPoses: distinctPoses.size,
  };
}

/**
 * 严格落位：枚举 → 按父件复算 → 显式 on/stud/receptor 落位 → 复算并产出 receipt。
 * opts:
 *   · registry  Map，用于同姿态去重（键 = part|color|pose|at|rot|up）；命中即返回 reuse。
 *   · step / module / note / evidence 透传给 builder。
 *   · id 允许调用方指定稳定 id。
 */
export function applyStrictPlacement(builder, catalog, part, color, contract, opts = {}) {
  // 去重（说明书重复展示同一件）：显式 reuseOf 指向已落位的 id。
  // 语义是「这一段图例与第 X 步是同一件」，因此**不新增实例**，只把已落位件的 receipt 回填。
  // 与「同姿态不同接口」不同：后者靠 poseKey 精确匹配（见下方 registry 分支）；
  // 两者都不允许把两件不同姿态的件当成一件。
  if (opts.reuseOf !== undefined) {
    const prior = builder.getPart(opts.reuseOf);
    if (!prior) throw new Error(`interface-contract：reuseOf 指向的零件 ${opts.reuseOf} 不存在`);
    if (prior.part !== part) throw new Error(`interface-contract：reuseOf ${opts.reuseOf} 是 ${prior.part}，与请求的 ${part} 不符`);
    if (prior.color !== color) throw new Error(`interface-contract：reuseOf ${opts.reuseOf} 颜色 ${prior.color}，与请求的 ${color} 不符`);
    const pose = contract.pose;
    if ((prior.pose ?? null) !== (pose ?? null)) {
      throw new Error(`interface-contract：reuseOf ${opts.reuseOf} 的 pose=${JSON.stringify(prior.pose)}，与请求 ${JSON.stringify(pose)} 不符（不同姿态不得合并）`);
    }
    return {
      ok: true, deduped: true, partId: prior.id, part, color,
      requested: { parents: contract.parents ?? (contract.parent ? [contract.parent] : []), pose: pose ?? null },
      actual: { id: prior.id, at: [...prior.at], rot: prior.rot ?? 0, up: prior.up ?? '+y', snap: prior.snap ?? null, engagedOnParent: null },
      candidateCount: 0, rejected: null, ambiguity: null, distinctPoses: 0,
    };
  }
  // 「同一段图例重复展示」的请求级去重（opt-in）：
  // 说明书同一张图标在另一页再次出现时（例如 60239 的 34103 在 p19/p23 同图），
  // 允许调用方用同一个请求签名表达「这是同一件」。默认关闭 —— 默认必须逐件落位，
  // 否则两片同类零件会被误并成一件。启用时必须同时给出 dedupeByRequest: true。
  if (opts.dedupeByRequest) {
    const key = requestSignature(part, color, contract);
    const prior = registryFor(builder).get(key);
    if (prior) {
      const p = builder.getPart(prior);
      return {
        ok: true, deduped: true, partId: prior, part, color,
        requested: { parents: contract.parents ?? (contract.parent ? [contract.parent] : []), pose: contract.pose ?? null, requestSignature: key },
        actual: { id: prior, at: p ? [...p.at] : null, rot: p?.rot ?? 0, up: p?.up ?? '+y', snap: p?.snap ?? null, engagedOnParent: null },
        candidateCount: 0, rejected: null, ambiguity: null, distinctPoses: 0,
      };
    }
  }
  const found = findStrictPlacements(builder, catalog, part, contract, { color });
  const base = {
    part, color,
    requested: {
      parents: found.contract.parents, anyInterface: found.contract.anyInterface, under: found.contract.under, region: found.contract.region, bounds: found.contract.bounds,
      requireStudKinds: found.contract.requireStudKinds,
      requireReceptorKinds: found.contract.requireReceptorKinds,
      minEngaged: found.contract.minEngaged, pose: found.contract.pose ?? null,
      pinsAxis: found.contract.pinsAxis, anchor: found.contract.anchor, anchorRadius: found.contract.anchorRadius,
      label: found.contract.label,
    },
    rejected: found.rejected,
    ambiguity: found.ambiguity,
    candidateCount: found.candidates.length,
    distinctPoses: found.distinctPoses,
  };
  if (!found.candidates.length) {
    return { ok: false, code: 'no-valid-interface', error: `${part}：在父件 [${found.contract.parents.join(', ')}] 上找不到满足接口契约（${JSON.stringify(base.requested)}）的落位`, ...base };
  }
  const chosen = found.candidates[0];
  const poseKey = `${part}|${color}|${found.contract.pose ?? 'stand'}|${chosen.at.join(',')}|${chosen.rot}|${chosen.up}`;
  if (opts.registry && opts.registry.has(poseKey)) {
    const existing = opts.registry.get(poseKey);
    return {
      ok: true, deduped: true, partId: existing.id, at: existing.at, ...base,
      actual: { ...existing, engagedOnParent: chosen.engagedOnParent, note: '同一姿态、同一落位、不同接口：按去重处理，不重复计件' },
    };
  }
  const res = builder.tryAdd(part, color, {
    on: chosen.on, stud: chosen.stud, receptor: chosen.receptor,
    rot: chosen.rot, up: chosen.up, under: chosen.under,
    ...(found.contract.pose !== undefined ? { pose: found.contract.pose } : {}),
    step: opts.step ?? 1,
    ...(opts.id !== undefined ? { id: opts.id } : {}),
    ...(opts.module !== undefined ? { module: opts.module } : {}),
    ...(opts.note !== undefined ? { note: opts.note } : {}),
    ...(opts.evidence !== undefined ? { evidence: opts.evidence } : {}),
  });
  if (!res.ok) {
    return { ok: false, code: res.error || 'add-failed', error: res.message, collidingWith: res.collidingWith ?? null, chosen, ...base };
  }
  const actual = builder.getPart(res.part.id);
  const parent = builder.getPart(chosen.on);
  const verify = expectedEngagementOnParent({
    catalog, parent,
    candidate: { stud: res.part.snap.stud, receptor: res.part.snap.receptor, rot: res.part.rot, up: res.part.up },
    part, color, pose: found.contract.pose, under: Boolean(res.part.snap.under),
  });
  if (!verify.ok || verify.engaged < found.contract.minEngaged) {
    return {
      ok: false, code: 'engagement-verification-failed', partId: res.part.id,
      error: `${part} 已落位但复算只得到 ${verify.engaged ?? 0} 对扣合（要求 ${found.contract.minEngaged}）：${verify.error || ''}`,
      chosen, actual, ...base,
    };
  }
  if (opts.registry) opts.registry.set(poseKey, { id: res.part.id, at: [...actual.at], part, color, pose: found.contract.pose ?? null });
  if (opts.dedupeByRequest) registryFor(builder).set(requestSignature(part, color, found.contract), res.part.id);
  return {
    ok: true, partId: res.part.id, ...base,
    chosen,
    actual: {
      id: res.part.id, at: [...actual.at], rot: actual.rot ?? 0, up: actual.up ?? '+y', under: Boolean(actual.snap?.under),
      snap: { on: actual.snap?.on, stud: actual.snap?.stud, receptor: actual.snap?.receptor },
      engagedOnParent: verify.engaged, engagedPairs: verify.pairs, pinsAxis: verify.pinsAxis,
    },
    poseKey,
  };
}

/**
 * 不同姿态歧义诊断：同一 (part,color) 的多次请求里若出现多于一种 pose，
 * 且它们的落位/接口描述不能证明是「同一件重复展示」，则标记 ambiguous。
 * 输入 records: [{ part, color, pose, interfaceKey, step }]
 */
export function poseAmbiguity(records = []) {
  const byPart = new Map();
  for (const r of records) {
    if (!r || !r.part) continue;
    const k = `${r.part}|${r.color}`;
    if (!byPart.has(k)) byPart.set(k, []);
    byPart.get(k).push(r);
  }
  const findings = [];
  for (const [k, list] of byPart) {
    const poses = new Set(list.map((r) => r.pose ?? 'stand-v1'));
    if (poses.size <= 1) continue;
    const interfaces = new Set(list.map((r) => `${r.interfaceKey || ''}|${r.pose ?? 'stand-v1'}`));
    findings.push({
      key: k,
      poses: [...poses],
      steps: list.map((r) => ({ step: r.step, pose: r.pose ?? 'stand-v1', interfaceKey: r.interfaceKey ?? null })),
      distinctInterfacePosePairs: interfaces.size,
      ambiguous: interfaces.size > 1,
      note: '同一件号出现多种姿态：若接口/落位不同，必须由页面证据决定是哪一种；不得用同一姿态的几何冒充另一姿态。',
    });
  }
  return findings;
}
