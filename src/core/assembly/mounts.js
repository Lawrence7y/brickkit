/**
 * @fileoverview 3D 子组件装配变换、挂点搜索、重算与模块/分步规划。
 */
import {
  PLATE,
  ROTS,
  UPS,
  r6,
  rotXZ,
  partCenter,
  rotateLocalVec,
  localDirToWorld,
} from '../geom/transforms.js';
import { isSnotLike, partBoxes } from '../collision/boxes.js';
import { partsCollide } from '../collision/sweep.js';
import { partConnectors, partsConnected, snapPart } from '../connectors/matching.js';

// ---------------------------------------------------------------- 3D 刚体挂装 / 挂点自动搜索 / 参数化装配树重算
/** 预计算 24 种立方体正交姿态 (rot ∈ {0,90,180,270}, up ∈ UPS) 的三轴单位向量 */
const POSE_TABLE = (() => {
  const list = [];
  for (const up of UPS) {
    for (const rot of ROTS) {
      list.push({
        rot,
        up,
        ux: rotateLocalVec(1, 0, 0, rot, up),
        uy: rotateLocalVec(0, 1, 0, rot, up),
        uz: rotateLocalVec(0, 0, 1, rot, up),
      });
    }
  }
  return list;
})();

function findOrthoPose(ux, uy, uz) {
  return POSE_TABLE.find((p) =>
    Math.abs(p.ux[0] - ux[0]) < 1e-3 && Math.abs(p.ux[1] - ux[1]) < 1e-3 && Math.abs(p.ux[2] - ux[2]) < 1e-3 &&
    Math.abs(p.uy[0] - uy[0]) < 1e-3 && Math.abs(p.uy[1] - uy[1]) < 1e-3 && Math.abs(p.uy[2] - uy[2]) < 1e-3 &&
    Math.abs(p.uz[0] - uz[0]) < 1e-3 && Math.abs(p.uz[1] - uz[1]) < 1e-3 && Math.abs(p.uz[2] - uz[2]) < 1e-3
  ) || { rot: 0, up: localDirToWorld(uy[0], uy[1], uy[2]) };
}

/** 逆向 rotateLocalVec(v, 0, dir)：将世界朝向 dir 的向量映回标准 +y 朝向 */
function unrotateDirVec(vx, vy, vz, dir = '+y') {
  if (dir === '+y') return [vx, vy, vz];
  if (dir === '-y') return [vx, -vy, -vz];
  if (dir === '+z') return [vx, vz, -vy];
  if (dir === '-z') return [vx, -vz, vy];
  if (dir === '+x') return [-vy, vx, vz];
  if (dir === '-x') return [vy, -vx, vz];
  return [vx, vy, vz];
}

/**
 * 将由 dir1 朝向定义的局部欧氏向量 v（统一以“格”为单位）旋转到 dir2 朝向，并绕法向自旋 rotDeg 度：
 *   v' = B(dir2) · R_y(rotDeg) · B(dir1)^T · v
 * 当 dir1 === '+y' 且 dir2 === '+y' 时，严格退化为 [rotXZ(vx, vz, rotDeg), vy]。
 */
export function rotateBetweenDirs(vx, vy, vz, dir1 = '+y', dir2 = '+y', rotDeg = 0) {
  const [x0, y0, z0] = unrotateDirVec(vx, vy, vz, dir1);
  const [x1, z1] = rotXZ(x0, z0, rotDeg);
  return rotateLocalVec(x1, y0, z1, 0, dir2);
}

/**
 * 3D 子组件刚体变换：将一组零件 members = [{ p, def }, ...] 围绕 anchorId 的第 anchorReceptor 号底孔
 * 旋转（含平面旋转与 90°/180° SNOT 翻立）并平移扣合到 parent 的第 studIndex 号凸点上。
 * 成功返回变换后的零件数组 placed（深拷贝），若无法物理扣合或非 SNOT 整数格非法则返回 null。
 */
export function transformAssembly3D(members, parent, parentDef, studIndex, anchorId, anchorReceptor = 0, rotDeg = 0) {
  const pConn = partConnectors(parent, parentDef);
  const parentStud = pConn.studs[studIndex];
  if (!parentStud) return null;
  const anchorEntry = members.find(({ p }) => p.id === anchorId);
  if (!anchorEntry) return null;
  const aConn = partConnectors(anchorEntry.p, anchorEntry.def);
  const aRec = aConn.receptors[anchorReceptor];
  if (!aRec) return null;

  const d1 = aRec.dir || '+y';
  const d2 = parentStud.dir || '+y';
  // 统一转换到以“格 (stud)”为单位的 3D 欧氏空间做刚体旋转 + 平移
  const R0 = [aRec.pos[0], aRec.pos[1] * PLATE, aRec.pos[2]];
  const S = [parentStud.pos[0], parentStud.pos[1] * PLATE, parentStud.pos[2]];
  const snotMount = d1 !== '+y' || d2 !== '+y' || isSnotLike(parent);

  const out = [];
  for (const { p, def } of members) {
    const c = partCenter(p, def);
    const C = [c[0], c[1] * PLATE, c[2]];
    const rel = [C[0] - R0[0], C[1] - R0[1], C[2] - R0[2]];
    const rotRel = rotateBetweenDirs(rel[0], rel[1], rel[2], d1, d2, rotDeg);
    const C2 = [S[0] + rotRel[0], S[1] + rotRel[1], S[2] + rotRel[2]];
    const c2 = [r6(C2[0]), r6(C2[1] / PLATE), r6(C2[2])];

    const pRot = p.rot || 0, pUp = p.up || '+y';
    const ux0 = rotateLocalVec(1, 0, 0, pRot, pUp);
    const uy0 = rotateLocalVec(0, 1, 0, pRot, pUp);
    const uz0 = rotateLocalVec(0, 0, 1, pRot, pUp);
    const ux = rotateBetweenDirs(ux0[0], ux0[1], ux0[2], d1, d2, rotDeg);
    const uy = rotateBetweenDirs(uy0[0], uy0[1], uy0[2], d1, d2, rotDeg);
    const uz = rotateBetweenDirs(uz0[0], uz0[1], uz0[2], d1, d2, rotDeg);
    const pose = findOrthoPose(ux, uy, uz);

    // 当 d1==='+y' 且 d2==='+y' 且零件原 snot 存在时保留原 snot，否则归零由 at 精确表达
    const snot = (!snotMount && p.snot) ? p.snot : 0;
    const off = partCenter({ at: [0, 0, 0], rot: pose.rot, up: pose.up, snot }, def);
    const at = [r6(c2[0] - off[0]), r6(c2[1] - off[1]), r6(c2[2] - off[2])];
    const cand = { ...p, at, rot: pose.rot, up: pose.up, snot };
    if (!snotMount && !isSnotLike(cand) && !def.offGrid && !at.every(Number.isInteger)) return null;
    out.push(cand);
  }
  const candAnchor = out.find((p) => p.id === anchorId);
  if (!partsConnected(parent, parentDef, candAnchor, anchorEntry.def, pConn, partConnectors(candAnchor, anchorEntry.def))) {
    return null;
  }
  return out;
}

/**
 * 自动搜索子模型 subModel 挂装到主模型 mainModel 上的全部合法无穿模候选方案。
 * opts: { parent?: string, anchor?: string, stud?: number, receptor?: number, rot?: number, maxResults?: number,
 *        includeParentCollision?: boolean }
 *
 * 父件碰撞（EN-02 / PRD §7.3）：候选必须对「全部相关零件」查碰撞，**包括父件本身**。
 * 历史上这里 `if (other.id === parent.id) continue;` 整件豁免父件，导致「以上片为锚点挂两片板、
 * 下片穿进父砖」的候选被当成合法返回。接触合法性应由连接器规则表达，不能用整件豁免表达。
 * 仍可为极少数确实与父件共面贴合的情形显式传 includeParentCollision:false，但那必须由调用方
 * 自己的连接证据背书，并会写进候选的 collisionChecked.includesParent=false。
 */
export function findMounts(mainModel, subModel, cat, opts = {}) {
  const mainParts = (mainModel?.parts || []).filter((p) => p && cat.parts[p.part]);
  const subParts = (subModel?.parts || []).filter((p) => p && cat.parts[p.part]);
  if (!mainParts.length || !subParts.length) return [];

  const members = subParts.map((p) => ({ p, def: cat.parts[p.part] }));
  const anchorId = opts.anchor || subModel.anchor || subModel.meta?.anchor || subParts[0].id;
  const anchorEntry = members.find(({ p }) => p.id === anchorId);
  if (!anchorEntry) return [];

  const includeParentCollision = opts.includeParentCollision !== false;
  const mainBoxes = new Map(mainParts.map((p) => [p.id, partBoxes(p, cat.parts[p.part])]));
  const parents = opts.parent ? mainParts.filter((p) => p.id === opts.parent) : mainParts;
  const rots = opts.rot !== undefined ? [opts.rot] : ROTS;
  const maxResults = opts.maxResults ?? 200;
  const aConn = partConnectors(anchorEntry.p, anchorEntry.def);
  const recIndices = opts.receptor !== undefined ? [opts.receptor] : aConn.receptors.map((_, i) => i);

  const results = [];
  for (const parent of parents) {
    const pDef = cat.parts[parent.part];
    const pConn = partConnectors(parent, pDef);
    const studIndices = opts.stud !== undefined ? [opts.stud] : pConn.studs.map((_, i) => i);
    for (const sIdx of studIndices) {
      const stud = pConn.studs[sIdx];
      if (!stud) continue;
      if (opts.dir && stud.dir !== opts.dir) continue;
      for (const rIdx of recIndices) {
        if (!aConn.receptors[rIdx]) continue;
        for (const deg of rots) {
          const placed = transformAssembly3D(members, parent, pDef, sIdx, anchorId, rIdx, deg);
          if (!placed) continue;
          let collided = false;
          const collidedWith = new Set();
          let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
          for (const cand of placed) {
            const cDef = cat.parts[cand.part];
            const boxes = partBoxes(cand, cDef);
            for (const b of boxes) {
              if (b.x0 < minX) minX = b.x0; if (b.x1 > maxX) maxX = b.x1;
              if (b.y0 < minY) minY = b.y0; if (b.y1 > maxY) maxY = b.y1;
              if (b.z0 < minZ) minZ = b.z0; if (b.z1 > maxZ) maxZ = b.z1;
            }
            for (const other of mainParts) {
              // 父件必须参与碰撞：挂装候选常以组内上片为锚点，下片会穿进父砖。
              // 兼容旧调用方可用 includeParentCollision:false 显式豁免，但结果会被标记。
              if (other.id === parent.id && !includeParentCollision) continue;
              if (partsCollide(cand, cDef, boxes, other, cat.parts[other.part], mainBoxes.get(other.id))) {
                collided = true;
                collidedWith.add(other.id);
                break;
              }
            }
            if (collided) break;
          }
          if (!collided) {
            results.push({
              parent: parent.id,
              parentPart: parent.part,
              stud: sIdx,
              studLabel: stud.label || `${stud.kind}-${sIdx}`,
              studDir: stud.dir,
              studPos: stud.pos,
              anchor: anchorId,
              anchorPart: anchorEntry.p.part,
              anchorReceptor: rIdx,
              rot: deg,
              worldBBox: minX < Infinity ? { x0: r6(minX), x1: r6(maxX), y0: r6(minY), y1: r6(maxY), z0: r6(minZ), z1: r6(maxZ) } : null,
              collisionChecked: { includesParent: includeParentCollision, againstCount: mainParts.length },
              placed,
            });
            if (results.length >= maxResults) return results;
          }
        }
      }
    }
  }
  return results;
}

/**
 * 参数化装配树拓扑级联重算：
 * 1) 具有 rootAt 的根零件先重置 at = [...rootAt]；
 * 2) 沿零件的 snap: { on, stud, receptor, rot, up } 依赖关系拓扑重算子件坐标；
 * 3) 对 model.mounts 中声明的子组件挂载（引用 model.submodels 或组内成员），执行 3D 刚体变换更新坐标；
 * 4) 对挂载在子组件零件之上的后续单件再做一轮拓扑更新。
 *
 * 失败处理（AS-04）：snap 依赖有环、或 snap.on 指向不存在的零件，必须抛结构化错误，
 * 不得「能解的先解、环内的静默保留旧坐标」——旧行为会让非法图通过校验并沿用过期坐标。
 * 出错时 model 保持调用前状态（求解在副本上推进，成功后才写回）。
 */
export function recompute(model, cat) {
  if (!model || !Array.isArray(model.parts)) return model;
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const mountedGroupIds = new Set((model.mounts || []).map((m) => m.id).filter(Boolean));

  // —— 定位依赖图完整性：悬空引用与环必须先报错，再谈求解 ——
  const snapDeps = new Map();
  for (const p of model.parts) {
    if (p && p.snap && p.snap.on) {
      if (!byId.has(p.snap.on)) {
        const err = new Error(`recompute：零件 ${p.id} 的 snap.on 指向不存在的零件 ${p.snap.on}（缺引用）`);
        err.code = 'snap-missing-reference';
        err.parts = [p.id, p.snap.on];
        throw err;
      }
      snapDeps.set(p.id, p.snap.on);
    }
  }
  if (snapDeps.size) {
    // 三色 DFS 找环；环上节点全部报出
    const WHITE = 0, GREY = 1, BLACK = 2;
    const color = new Map([...snapDeps.keys()].map((id) => [id, WHITE]));
    const stack = [];
    for (const start of snapDeps.keys()) {
      if (color.get(start) !== WHITE) continue;
      const path = [];
      let cur = start;
      while (cur !== undefined && color.get(cur) === WHITE) {
        color.set(cur, GREY);
        path.push(cur);
        cur = snapDeps.get(cur);
      }
      if (cur !== undefined && color.get(cur) === GREY) {
        const at = path.indexOf(cur);
        const cycle = path.slice(at >= 0 ? at : 0).concat(cur);
        const err = new Error(`recompute：snap 定位依赖存在环（${cycle.join(' → ')}），无法拓扑排序；请检查这些零件的 snap.on 是否互相引用`);
        err.code = 'snap-cycle';
        err.parts = cycle;
        throw err;
      }
      for (const id of path) color.set(id, BLACK);
    }
  }

  // 求解缓冲：先写副本，全部成功再一次性写回（原子性）。
  // 注意：后续节点必须读到「待提交态」的父坐标，否则原子缓冲会破坏 snap 的顺序依赖。
  const pending = new Map();   // id -> { at, rot, up, snot }
  const viewOf = (p) => {
    const pend = pending.get(p.id);
    return pend ? { ...p, ...pend } : p;
  };

  // 1. 重置根零件坐标
  for (const p of model.parts) {
    if (Array.isArray(p.rootAt) && p.rootAt.length === 3 && !p.snap) {
      pending.set(p.id, { at: [...p.rootAt] });
    }
  }

  // 辅助：对非挂装组内部（或挂装已就绪）的单件按 snap 树拓扑重算
  const resolveSnaps = (skipSubassemblies = true) => {
    const resolved = new Set();
    for (const p of model.parts) {
      if (skipSubassemblies && p.subassembly && mountedGroupIds.has(p.subassembly)) continue;
      if (!p.snap || !p.snap.on || !byId.has(p.snap.on)) resolved.add(p.id);
    }
    let progress = true;
    while (progress) {
      progress = false;
      for (const p of model.parts) {
        if (resolved.has(p.id)) continue;
        if (skipSubassemblies && p.subassembly && mountedGroupIds.has(p.subassembly)) continue;
        const s = p.snap;
        if (!s || !s.on) { resolved.add(p.id); continue; }
        if (!resolved.has(s.on)) continue;
        const parent = viewOf(byId.get(s.on));   // 读待提交态：父件可能刚刚在本轮被重算
        const pDef = cat.parts[parent.part], cDef = cat.parts[p.part];
        if (pDef && cDef) {
          const snapped = snapPart(
            parent, pDef, s.stud ?? 0,
            { ...p, rot: s.rot !== undefined ? s.rot : (p.rot || 0), ...(s.up !== undefined ? { up: s.up } : { up: undefined }) },
            cDef, s.receptor ?? 0,
            { under: Boolean(s.under), ...(s.along !== undefined ? { along: s.along } : {}) }
          );
          pending.set(p.id, { at: snapped.at, rot: snapped.rot, up: snapped.up, snot: snapped.snot });
        }
        resolved.add(p.id);
        progress = true;
      }
    }
    // 到这里不应再有未解析节点（环与缺引用已在前面抛错）；若仍有，说明依赖图不完整
    const unresolved = model.parts.filter((p) => !resolved.has(p.id)
      && !(skipSubassemblies && p.subassembly && mountedGroupIds.has(p.subassembly)));
    if (unresolved.length) {
      const err = new Error(`recompute：${unresolved.length} 个零件的 snap 依赖无法解析（${unresolved.slice(0, 6).map((p) => p.id).join(', ')}）`);
      err.code = 'snap-unresolved';
      err.parts = unresolved.map((p) => p.id);
      throw err;
    }
  };

  resolveSnaps(true);

  // 2. 处理 mounts 子模型 3D 刚体挂装
  if (Array.isArray(model.mounts)) {
    for (const m of model.mounts) {
      const parent = viewOf(byId.get(m.on));   // 读待提交态：父件可能刚在本轮被重算抬高
      if (!parent || !cat.parts[parent.part]) continue;
      let sourceParts = null;
      if (m.submodel && model.submodels && model.submodels[m.submodel]) {
        const sub = model.submodels[m.submodel];
        // 子模型自身也必须有合法依赖图（递归调用会走同样的环/缺引用检查）
        recompute(sub, cat);
        const prefix = m.prefix ?? `${m.id || m.submodel}_`;
        sourceParts = (sub.parts || []).map((sp) => {
          const pid = m.idMap?.[sp.id] || (byId.has(sp.id) ? sp.id : `${prefix}${sp.id}`);
          return { p: { ...sp, id: pid }, def: cat.parts[sp.part] };
        });
      } else if (m.id) {
        sourceParts = model.parts.filter((p) => p.subassembly === m.id).map((p) => ({ p: viewOf(p), def: cat.parts[p.part] }));
      }
      if (!sourceParts || !sourceParts.length) continue;
      const anchorId = m.anchor || sourceParts[0].p.id;
      const placed = transformAssembly3D(
        sourceParts, parent, cat.parts[parent.part],
        m.stud ?? 0, anchorId, m.anchorReceptor ?? 0, m.rot ?? 0
      );
      if (placed) {
        for (const cand of placed) {
          pending.set(cand.id, { at: cand.at, rot: cand.rot, up: cand.up, snot: cand.snot });
        }
      } else {
        const err = new Error(`recompute：子组件 ${m.id || m.submodel} 无法按锚点 ${anchorId} 扣到父零件 ${parent.id}（接口不匹配或变换后非整数格）`);
        err.code = 'mount-unsolvable';
        err.parts = [parent.id, anchorId];
        throw err;
      }
    }
    // 3. 子模型就位后，若有单件 snap.on 指向子模型内部零件，再做一轮拓扑更新
    mountedGroupIds.clear();
    resolveSnaps(false);
  }

  // 全部成功：一次性写回（原子提交）
  for (const [id, pose] of pending) {
    const target = byId.get(id);
    if (!target) continue;
    if (pose.at) target.at = pose.at;
    if (pose.rot !== undefined) target.rot = pose.rot;
    if (pose.up !== undefined) target.up = pose.up;
    if (pose.snot !== undefined) target.snot = pose.snot;
  }
  return model;
}


// ---------------------------------------------------------------- 模块 / 子组件 / 步骤计划
/** 零件所属模块（兼容 0.1 的 group 字段） */
export const partModule = (p) => p.module ?? p.group ?? null;
export function moduleMap(model) {
  const map = new Map();
  for (const m of model.modules || []) if (m && typeof m.id === 'string' && !map.has(m.id)) map.set(m.id, m);
  return map;
}
/** 沿 parent 链找到最近的“子组件”（subassembly: true）模块 */
export function subOfModule(mods, id) {
  const seen = new Set();
  while (id && mods.has(id) && !seen.has(id)) { seen.add(id); const m = mods.get(id); if (m.subassembly) return id; id = m.parent; }
  return null;
}
/** 模块 id 及其所有祖先 */
export function moduleChain(mods, id) {
  const out = [], seen = new Set();
  while (id && !seen.has(id)) { seen.add(id); out.push(id); id = mods.get(id)?.parent; }
  return out;
}
/**
 * 步骤计划：把零件步骤、无零件的“装配步”（steps[].attach）合并排序，并标出子组件步骤。
 * 返回 { steps:[{n,title,note,parts,attach,sub}], subs: Map(id→{id,label,attachStep,parts,steps}), partSub: Map(partId→subId), mods }
 */
export function stepPlan(model) {
  const mods = moduleMap(model);
  const parts = (model.parts || []).filter((p) => p && typeof p.id === 'string');
  const defs = new Map((model.steps || []).filter((s) => s && Number.isInteger(s.n)).map((s) => [s.n, s]));
  const subs = new Map();
  for (const m of mods.values()) if (m.subassembly) {
    const att = [...defs.values()].find((s) => s.attach === m.id);
    if (att) subs.set(m.id, { id: m.id, label: m.label || m.id, attachStep: att.n, parts: [], steps: [] });
  }
  const partSub = new Map();
  for (const p of parts) { const sid = subOfModule(mods, partModule(p)); if (sid && subs.has(sid)) { partSub.set(p.id, sid); subs.get(sid).parts.push(p.id); } }
  const nums = new Set(parts.map((p) => p.step).filter(Number.isInteger));
  for (const s of subs.values()) nums.add(s.attachStep);
  const steps = [...nums].sort((a, b) => a - b).map((n) => {
    const def = defs.get(n) || {}, ps = parts.filter((p) => p.step === n);
    const ids = [...new Set(ps.map((p) => partSub.get(p.id) || null))];
    const only = ids.length === 1 ? ids[0] : null;
    const sub = only && n < subs.get(only).attachStep ? only : null;
    return { n, title: def.title || '', note: def.note || '', ...(def.view ? {view:def.view} : {}), parts: ps.map((p) => p.id), attach: def.attach && subs.has(def.attach) ? def.attach : null, sub, mixed: ids.length > 1 && ids.some(Boolean) };
  });
  for (const s of steps) if (s.sub) subs.get(s.sub).steps.push(s.n);
  return { steps, subs, partSub, mods };
}

// Derive visibility from the same live plan as the 3D viewer, including after
// an edit. Do not serialize a growing list of visible ids on every step.
export function guideFrame(plan, i) {
  const step=plan.steps[i];
  if (!step) return null;
  const view=step.view || {};
  const visible=[];
  for(let k=0;k<=i;k++){
    const s=plan.steps[k];
    if (step.sub ? s.sub===step.sub : !s.sub || plan.subs.get(s.sub)?.attachStep<=step.n) visible.push(...s.parts);
  }
  const delta=plan.mods.get(step.attach)?.insertFrom;
  const offset=Array.isArray(delta)&&delta.length===3&&delta.every(Number.isFinite)&&delta.some(Boolean)
    ? [delta[0],delta[1]*PLATE,delta[2]] : [0,1,0];
  return {title:step.title,detail:step.note,visible,join:Boolean(step.attach),offset,
    added:step.attach?plan.subs.get(step.attach).parts:step.parts,
    az:Number.isFinite(view.az)?view.az:35,el:Number.isFinite(view.el)?view.el:28};
}
