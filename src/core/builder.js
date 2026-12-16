// BrickKit 程序化搭建 API：给智能体的官方搭建路径（替代手写坐标）。
// 每次 add 立即做三项检查，违反即抛中文错误并指明双方零件 id：
//   ① 编号 / 颜色在目录中存在；② 与已有零件 3D 实体不穿模（partBoxes + boxesCollide）；③ id 不重复。
// 有 on 时由 snapPart 自动计算精确扣合坐标（调用方不得再传 at）；无 on 时必须显式给整数格 at。
//
// 目标用法示例（叠砖 / snap 侧装 / 模块归属 / save）：
//
//   import fs from 'node:fs';
//   import { createBuilder } from '../src/core/builder.js';
//
//   const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
//   const b = createBuilder({ catalog, meta: { name: '小塔', front: '+z' } });
//
//   const base = b.add('3001', 0, { at: [0, 0, 0], step: 1 });      // ① 无 on：必须显式 at（3 个整数 [x, 层, z]）
//   b.add('3001', 0, { on: base.id, stud: 0, step: 2 });            // ② 叠砖：snapPart 自动算 at，禁止再传 at
//   const snot = b.add('87087', 0, { at: [6, 0, 0], step: 1 });     // ③ SNOT 侧凸点砖
//   b.add('3024', 4, { on: snot.id, stud: 1, up: '+z', step: 2 });  // ④ snap 侧装：up 与侧凸点朝向一致
//   b.setModule(base.id, 'tower');                                  // ⑤ 模块归属
//   b.assert();                                                     // ⑥ validate() 有 errors 即抛错（附前 3 条）
//   b.save('out/tower.brick.json');                                 // ⑦ 校验通过后再落盘
//
// —— 子组件刚体挂装 addAssembly ——
//   // 先在任意位置把一组零件搭好（各自 add），再整体当刚体扣到父件凸点上：
//   const door = ['d1', 'd2', 'd3'].map((id, i) => b.add(i ? '3020' : '3001', 0, { at: [i * 2, 40, 0], id, step: 5 }));
//   b.addAssembly(['d1', 'd2', 'd3'], { on: base.id, stud: 3, anchor: 'd1', anchorReceptor: 0, rot: 90, step: 6, label: '舱门' });
//   // 语义：整组绕竖直轴转 rot 度 → 让 anchor 的第 anchorReceptor 号底孔落在 on 的 stud 号凸点上 →
//   // 组内所有零件做同样的旋转+平移（刚体）；组内零件 step 保持/设为 step-1，装配步自动写入 step。
//   // validate 认可「组内零件由 anchor 支撑」，不再要求各自接地；anchor 必须真实连到组外。
//   // 变换后 at 仍须为整数格，否则抛错（不允许手算小数坐标）。
//
// —— 翻面搭建（倒装作业）——
//   ① 负层（at[1] < 0）合法：第 1~3 步可以先从 y<0 的底部倒装件开始，只要最终接到同一支撑链。
//   ② 整机翻面（底盘朝上作业）时用 createBuilder({ meta: { flip: true } })：
//      validate 把「最上层」当作施工基准面，无需改写任何零件坐标。
//
// —— 错缝咬合原语（消除共面垂直通缝 / 远端绕行连接）——
//   // ① 中心核逐层错缝：相邻两层传不同 parity，长边方向交替 90°
//   for (let i = 0; i < 4; i++) {
//     b.alternatingCore(4, { x0: 3, z0: 3, w: 4, d: 4, y: i * 3, h: 3, parity: i % 2, step: 1 + i });
//   }
//   // ② 外臂 + 中心核实体交错咬合：penetrate 层外臂穿芯 1 格，cap 层用整块 2×4 压住臂端
//   b.interlockedCross({ coreColor: 4, armColor: 14 }, { center: 5, armLength: 3, y: 0, mode: 'penetrate', step: 5 });
//   b.interlockedCross({ coreColor: 4, armColor: 14 }, { center: 5, armLength: 2, y: 3, mode: 'cap',       step: 6 });
//   // 两者都会把整次调用的零件写进同一个族标记「错缝咬合组#<idPrefix|自动编号>」，
//   // autoStep 因此把它们视作不可拆的原子组（跨件号、跨颜色、件数超 maxPerStep 也不拆）。
//   // 参数 idPrefix 指定的是这个族标记编号（不是零件 id；零件 id 仍由构建器自动编号）。

import fs from 'node:fs';
import path from 'node:path';
import { FORMAT, VERSION, snapPart, partBoxes, partsCollide, validate, partConnectors, partCenter, partsConnected, rotXZ, transformAssembly3D, findMounts, recompute, rotatedSize, connectorPairMatches, studIntrusionFindings, PLATE, UPS, loadCatalogOverrides, convertLduBoxesToCoreGrid } from './core.js';
import { normalizeKindFilter, STUD_KIND_SET, REC_KIND_SET, normalizeMinEngaged, countConnectionPairs, r6, prepareBuilderSteps } from './builder/step-planner.js';
import { laddersFor, tileRect, nextInterlockGroup, decomposeExact, crossArmBoxes, coverCells } from './builder/bond-patterns.js';
import { installBuilderGuards, guardUnhandled, saveGateArgs, loadFullCatalog, normalizeBuilderCatalog } from './builder/mirror-pair.js';

export { VALID_STUD_KINDS, VALID_REC_KINDS, normalizeKindFilter, normalizeMinEngaged, countConnectionPairs, symmetryFamily, extractTopCaps, planAutoSteps } from './builder/step-planner.js';

export function createBuilder({ catalog, meta, allowCollision: allowCollisionOpt, modules, mechanisms, steps, catalogRoot, mergeExt } = {}) {
  catalog = normalizeBuilderCatalog(catalog, { rootDir: catalogRoot, mergeExt });   // 与 CLI 同一份目录（按字段合并，实测连接器不丢）
  if (!catalog || !catalog.parts) {
    throw new Error('createBuilder 需要传入 catalog（含 parts 零件表），例如：JSON.parse(fs.readFileSync("catalog/parts.json", "utf8"))');
  }
  const cloneData = (v) => JSON.parse(JSON.stringify(v));
  if (modules !== undefined && !Array.isArray(modules)) {
    throw new Error(`createBuilder：modules 必须是数组，收到 ${typeof modules}`);
  }
  if (mechanisms !== undefined && !Array.isArray(mechanisms)) {
    throw new Error(`createBuilder：mechanisms 必须是数组，收到 ${typeof mechanisms}`);
  }
  if (steps !== undefined && !Array.isArray(steps)) {
    throw new Error(`createBuilder：steps 必须是数组，收到 ${typeof steps}`);
  }
  // Ensure overrides are applied if caller passed raw catalog without merged overrides
  if (!catalog._overridesMerged && (!catalog.parts['4740']?.boxes || catalog.parts['4740'].boxes.length === 0)) {
    const overrides = loadCatalogOverrides();
    for (const [partId, ovList] of Object.entries(overrides)) {
      if (catalog.parts[partId]) {
        for (const ov of ovList) {
          if (ov.fields?.collision?.boxes) {
            if (ov.fields.collision.units === 'ldu') {
              catalog.parts[partId].boxes = convertLduBoxesToCoreGrid(ov.fields.collision.boxes, catalog.parts[partId].size);
            } else {
              catalog.parts[partId].boxes = JSON.parse(JSON.stringify(ov.fields.collision.boxes));
            }
            catalog.parts[partId].needsExactBoxCheck = true;
          }
        }
      }
    }
    catalog._overridesMerged = true;
  }
  const parts = [];
  const assemblies = [];                    // 子组件刚体组：{ id, anchor, attachStep, label, on, stud, anchorReceptor, rot, submodel }
  const submodels = Object.create(null);    // 导入的子模型原始定义：{ [id]: { label, anchor, parts } }
  let counter = 0;                          // 自动 id 计数：p001、p002…（只在放置成功后前进）
  let asmCounter = 0;                       // 子组件组编号：asm1、asm2…
  let guideMode = false;
  let userModules = modules !== undefined ? cloneData(modules) : null;
  let userMechanisms = mechanisms !== undefined ? cloneData(mechanisms) : null;
  let autoStepDefs = steps !== undefined ? cloneData(steps) : null; // b.autoStep() / setSteps() 产出的 steps[]（null = 沿用 assemblies 派生的默认步名）
  // b.autoStep({ extractSubassemblies: true }) 提取出的顶盖子组件：
  // autoExtracted 是返回给调用方的结构化结果，autoExtraModules 是 model() 需要补进 modules[] 的声明。
  let autoExtracted = [];
  let autoExtraModules = [];
  const find = (id) => parts.find((p) => p.id === id);
  const defOf = (p) => catalog.parts[p.part];
  /**
   * 已声明的「合法贴合重叠」对的键集合（`a|b`，按字典序拼接）。
   *
   * 为什么需要它：目录里的碰撞盒是**保守**的（多盒 / 高度图 / 圆柱切片），
   * 而个别官方设计里确实存在「轮胎挤进薄壁侧围悬挑端下方的轮井」这类贴合——
   * 两件的保守盒会相交 0.1~0.3 格，但真实零件并不干涉。
   * 这种情形必须**显式声明**，不能放宽全局阈值（那会吞掉真实的错位穿模）。
   *
   * 声明途径（都不改变 validate 的全量判定，只豁免 builder 的即时碰撞）：
   *   · 单件 → 单件：`allowCollision: ['p012', 'wF02']`（两个 id，顺序无所谓）
   *   · 单件 → 多件：`allowCollision: ['p012', ['wF02', 'wF12', 'wR02', 'wR12']]`
   * 每个被豁免的组合都必须在调用处写清几何依据（哪两件、重叠多少、为什么真实不干涉），
   * 并由测试断言其精确数值——这样缺陷一旦变大就会立刻失败。
   */
  const allowCollision = allowCollisionOpt || [];
  const allowedPairs = new Set();
  for (const entry of allowCollision) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new Error(`createBuilder.allowCollision 每项必须是 [idA, idB] 或 [idA, [idB, ...]]，收到 ${JSON.stringify(entry)}`);
    }
    const [a, rest] = entry;
    for (const b of Array.isArray(rest) ? rest : [rest]) {
      allowedPairs.add([a, b].sort().join('|'));
    }
  }
  const pairAllowed = (a, b) => allowedPairs.has([a, b].sort().join('|'));
  const firstCollision = (candidate, exceptId) => {
    const def = defOf(candidate);
    const boxes = partBoxes(candidate, def);
    if (!boxes.length && !def.wheel) return null;
    for (const other of parts) {
      if (other.id === exceptId) continue;
      if (pairAllowed(candidate.id, other.id)) continue;
      const oDef = defOf(other);
      if (partsCollide(candidate, def, boxes, other, oDef, partBoxes(other, oDef))) return other;
    }
    return null;
  };

  /**
   * 落位后的严格筛选复核（tryAdd 两条分支共用）。
   *
   * 为什么必须在**落位后**再验一遍：`opts.stud !== undefined` 的显式 on+stud+receptor 分支
   * 不经过 findCandidates 的候选枚举，旧实现因此完全跳过 requireStudKinds /
   * requireReceptorKinds / minEngagedConnectors —— 调用方声明「只认 pin、至少 2 点」之后，
   * 同一组参数仍能靠 snapPart 成功落位，声明形同虚设。
   *
   * 返回 null = 通过；否则返回可直接作为 tryAdd 结果的失败对象。调用点位于 `parts.push`
   * 之前，因此失败是**原子**的：模型里不会留下这颗零件。
   */
  const verifyStrictFilters = ({ placed, snapParent, opts }) => {
    const part = placed.part;
    const fail = (error, message) => ({ ok: false, error, message });
    // ① parentParts：显式父件必须落在声明集合内（拼错的 id 不能被放过）
    let declared = null;
    if (opts.parentParts !== undefined) {
      if (!Array.isArray(opts.parentParts) || !opts.parentParts.every((x) => typeof x === 'string')) {
        return fail('invalid-opts', `add 零件 ${part}：opts.parentParts 必须是字符串数组，收到 ${JSON.stringify(opts.parentParts)}`);
      }
      const missing = opts.parentParts.filter((id) => !find(id));
      if (missing.length) return fail('missing-parent', `add 零件 ${part}：opts.parentParts 里的父件不存在：${missing.join(', ')}`);
      declared = new Set(opts.parentParts);
      if (snapParent && !declared.has(snapParent.id)) {
        return fail('parent-not-allowed', `add 零件 ${part}：实际父件 ${snapParent.id} 不在 opts.parentParts [${opts.parentParts.join(', ')}] 里`);
      }
    } else if (snapParent) {
      declared = new Set([snapParent.id]);
    }
    // ② 接口 kind：父件侧与子件侧分别对齐 requireStudKinds / requireReceptorKinds
    let studKindFilter = null, recKindFilter = null, minEngaged = null;
    try {
      studKindFilter = normalizeKindFilter(opts.requireStudKinds, STUD_KIND_SET, 'requireStudKinds', `add 零件 ${part}`);
      recKindFilter = normalizeKindFilter(opts.requireReceptorKinds, REC_KIND_SET, 'requireReceptorKinds', `add 零件 ${part}`);
      minEngaged = normalizeMinEngaged(opts.minEngagedConnectors, `add 零件 ${part}`);
    } catch (e) {
      return fail('invalid-opts', e.message);
    }
    if (minEngaged !== null && !declared) {
      return fail('invalid-opts', `add 零件 ${part}：opts.minEngagedConnectors 必须与 on / parentParts 一起用（扣合数只对声明父件计数）`);
    }
    if (snapParent && (studKindFilter || recKindFilter)) {
      const under = Boolean(placed.snap?.under);
      const pDef = defOf(snapParent);
      const cDef = catalog.parts[part];
      const pConn = partConnectors(snapParent, pDef);
      const cConn = partConnectors(placed, cDef);
      const sAnchor = under ? pConn.receptors[placed.snap.stud] : pConn.studs[placed.snap.stud];
      const cAnchor = under ? cConn.studs[placed.snap.receptor] : cConn.receptors[placed.snap.receptor];
      if (!sAnchor || !cAnchor) {
        return fail('interface-filter-failed', `add 零件 ${part}：无法复核接口（父件 ${snapParent.id} 的 ${under ? '底孔' : '凸点'} #${placed.snap.stud} / 子件底孔 #${placed.snap.receptor} 越界）`);
      }
      const parentKind = sAnchor.kind;
      const childKind = cAnchor.kind;
      // under 模式：父件提供受体（约束 requireReceptorKinds），子件提供凸点（约束 requireStudKinds）
      // 非 under：父件提供凸点（requireStudKinds），子件提供底孔（requireReceptorKinds）
      const wantStud = studKindFilter && !(under ? studKindFilter.has(childKind) : studKindFilter.has(parentKind));
      const wantRec = recKindFilter && !(under ? recKindFilter.has(parentKind) : recKindFilter.has(childKind));
      if (wantStud || wantRec) {
        return fail('interface-filter-failed', `add 零件 ${part}：接口 kind 不满足声明（父件 ${snapParent.id} ${under ? '底孔' : '凸点'}=${parentKind}，子件 ${under ? '凸点' : '底孔'}=${childKind}；要求 studKinds=${JSON.stringify(opts.requireStudKinds ?? null)} receptorKinds=${JSON.stringify(opts.requireReceptorKinds ?? null)}）`);
      }
    }
    // ③ 多点扣合：只对**声明父件**计数（与 findCandidates 同一口径）
    if (minEngaged !== null && declared) {
      const cDef = catalog.parts[part];
      const cConn = partConnectors(placed, cDef);
      let engaged = 0;
      for (const p of parts) {
        if (!declared.has(p.id)) continue;
        const d = defOf(p);
        if (!d) continue;
        engaged += countConnectionPairs(cConn, cDef, partConnectors(p, d), d);
      }
      if (engaged < minEngaged) {
        return fail('engagement-verification-failed', `add 零件 ${part}：落位后只在声明父件上找到 ${engaged} 对扣合（要求 ${minEngaged}）——单点/跨邻件凑数不允许`);
      }
    }
    return null;
  };

  const builder = {
    /** 尝试添加零件（不抛错），返回 { ok: true, part } 或 { ok: false, error, message, collidingWith, suggestedCandidates } */
    tryAdd(part, color, opts = {}) {
      const { on, receptor = 0, rot, up, at, near, step = 1, module, id, note, status, evidence, autoSnap, pose } = opts;
      if (on !== undefined && at !== undefined) {
        return { ok: false, error: 'invalid-opts', message: `add 零件 ${part}：传了 on（父零件 ${on}）就必须由 snapPart 自动计算 at，不能再手动传 at` };
      }
      if (on === undefined && at === undefined && near === undefined) {
        return { ok: false, error: 'missing-position', message: `add 零件 ${part}：没有 on 时必须显式传整数格坐标 at: [x, 层, z] 或 near: [x, 层, z]` };
      }
      if (opts.mount !== undefined && (typeof opts.mount !== 'string' || !opts.mount.trim())) {
        return { ok: false, error: 'invalid-opts', message: `add 零件 ${part}：mount 必须是非空字符串（指向已有父零件 id），收到 ${JSON.stringify(opts.mount)}` };
      }
      if (opts.snot !== undefined && !Number.isInteger(opts.snot)) {
        return { ok: false, error: 'invalid-opts', message: `add 零件 ${part}：snot 必须是整数（沿 up 方向偏移的片数），收到 ${JSON.stringify(opts.snot)}` };
      }
      const hasNonZeroSnot = typeof opts.snot === 'number' && opts.snot !== 0;
      const allowFloat = Boolean(opts.allowFloat || opts.fromMirror || hasNonZeroSnot || (opts.up && opts.up !== '+y') || opts.mount);
      if (at !== undefined && (!Array.isArray(at) || at.length !== 3 || !(allowFloat ? at.every(Number.isFinite) : at.every(Number.isInteger)))) {
        return { ok: false, error: 'invalid-at', message: `add 零件 ${part}：at 必须是 3 个${allowFloat ? '有限数字' : '整数'} [x, 层, z]，收到 ${JSON.stringify(at)}；需要精确扣合请改用 on/stud 让 snapPart 计算` };
      }
      const def = catalog.parts[part];
      if (!def) {
        return { ok: false, error: 'missing-part', message: `add 零件 ${part}：零件编号不在目录中（catalog.parts），先用 "brickkit catalog" 查真实编号，切勿猜测` };
      }
      if (catalog.colors && !catalog.colors[String(color)]) {
        return { ok: false, error: 'missing-color', message: `add 零件 ${part}：颜色代码 ${color} 不在颜色表中（catalog.colors），先用 "brickkit colors" 查代码` };
      }
      const pid = id !== undefined ? id : `p${String(counter + 1).padStart(3, '0')}`;
      if (find(pid)) return { ok: false, error: 'duplicate-id', message: `add 零件 ${part}：零件 id 重复：${pid}（已有同名零件，请换一个 id）` };

      let placed;
      if (on !== undefined || near !== undefined) {
        if (on !== undefined && !find(on)) {
          return { ok: false, error: 'missing-parent', message: `add 零件 ${part}：on 指向的父零件 ${on} 不存在（还没有 add 过）` };
        }
        // 严格筛选参数在**两条分支**上都必须先校验一遍：拼错的 kind 与非法门槛
        // 不能因为走了显式 stud/receptor 分支就被静默忽略。
        let studKindFilter = null, recKindFilter = null, minEngaged = null;
        try {
          studKindFilter = normalizeKindFilter(opts.requireStudKinds, STUD_KIND_SET, 'requireStudKinds', `add 零件 ${part}`);
          recKindFilter = normalizeKindFilter(opts.requireReceptorKinds, REC_KIND_SET, 'requireReceptorKinds', `add 零件 ${part}`);
          minEngaged = normalizeMinEngaged(opts.minEngagedConnectors, `add 零件 ${part}`);
        } catch (e) {
          return { ok: false, error: 'invalid-opts', message: e.message };
        }

        if (opts.stud === undefined || autoSnap || on === undefined) {
          const candidates = builder.findCandidates(part, {
            on, rot, up, under: opts.under, near, connectorFrame: opts.connectorFrame,
            maxDist: opts.maxDist,
            nearCenter: opts.nearCenter,
            avoidStudIntrusion: opts.avoidStudIntrusion ?? (near !== undefined || Boolean(autoSnap)),
            rankPhysics: near !== undefined || Boolean(opts.rankPhysics),
            ...(opts.along !== undefined ? { along: opts.along } : {}),
            // pose / 严格筛选必须从求解起一致传递：solve 用站姿、落位后用坐姿会得到两套几何。
            ...(pose !== undefined ? { pose } : {}),
            ...(opts.parentParts !== undefined ? { parentParts: opts.parentParts } : {}),
            ...(opts.requireStudKinds !== undefined ? { requireStudKinds: opts.requireStudKinds } : {}),
            ...(opts.requireReceptorKinds !== undefined ? { requireReceptorKinds: opts.requireReceptorKinds } : {}),
            ...(opts.minEngagedConnectors !== undefined ? { minEngagedConnectors: opts.minEngagedConnectors } : {}),
            ...(opts.ambiguousDetail !== undefined ? { ambiguousDetail: opts.ambiguousDetail } : {}),
          });
          if (!candidates.length) {
            return {
              ok: false,
              error: 'no-valid-snap',
              message: `add 零件 ${part}：${on ? `父零件 ${on} 上` : `目标位置 ${JSON.stringify(near)} 附近`}没有找到可用的无穿模扣合位置${candidates.ambiguity ? `（筛选：${JSON.stringify(candidates.ambiguity.requested)}，淘汰明细：${JSON.stringify(candidates.ambiguity.rejected)}）` : ''}`,
              suggestedCandidates: [],
              ...(candidates.ambiguity ? { ambiguity: candidates.ambiguity } : {}),
            };
          }
          const chosen = candidates[0];
          const parent = find(chosen.on);
          placed = snapPart(
            parent, defOf(parent), chosen.stud,
            { id: pid, part, color, ...(opts.connectorFrame ? { connectorFrame: opts.connectorFrame } : {}), ...(chosen.rot !== undefined ? { rot: chosen.rot } : {}), ...(chosen.up !== undefined ? { up: chosen.up } : {}), ...(pose !== undefined ? { pose } : {}) },
            def, chosen.receptor, { under: Boolean(chosen.under), ...(opts.along !== undefined ? { along: opts.along } : {}) }
          );
          placed.snap = { on: chosen.on, stud: chosen.stud, receptor: chosen.receptor, ...(chosen.under ? { under: true } : {}), ...(opts.along !== undefined ? { along: opts.along } : {}), ...(chosen.rot !== undefined ? { rot: chosen.rot } : {}), ...(chosen.up !== undefined ? { up: chosen.up } : {}) };
        } else {
          const parent = find(on);
          const stud = opts.stud;
          try {
            placed = snapPart(
              parent, defOf(parent), stud,
              { id: pid, part, color, ...(opts.connectorFrame ? { connectorFrame: opts.connectorFrame } : {}), ...(rot !== undefined ? { rot } : {}), ...(up !== undefined ? { up } : {}), ...(pose !== undefined ? { pose } : {}) },
              def, receptor, { under: Boolean(opts.under), ...(opts.along !== undefined ? { along: opts.along } : {}) }
            );
          } catch (e) {
            const suggested = builder.findCandidates(part, {
              on, rot, up, under: opts.under,
              ...(pose !== undefined ? { pose } : {}),
              ...(opts.parentParts !== undefined ? { parentParts: opts.parentParts } : {}),
              ...(opts.requireStudKinds !== undefined ? { requireStudKinds: opts.requireStudKinds } : {}),
              ...(opts.requireReceptorKinds !== undefined ? { requireReceptorKinds: opts.requireReceptorKinds } : {}),
            });
            return {
              ok: false,
              error: 'snap-failed',
              message: `add 零件 ${part}：snap 失败（${e.message}）`,
              suggestedCandidates: suggested,
            };
          }
          placed.snap = { on, stud, receptor, ...(opts.under ? { under: true } : {}), ...(opts.along !== undefined ? { along: opts.along } : {}), ...(rot !== undefined ? { rot } : {}), ...(up !== undefined ? { up } : {}) };
        }

        if (!placed.at.every(Number.isInteger) && !placed.mount) {
          placed.mount = placed.snap?.on || on;
        }
      } else {
        placed = {
          id: pid, part, color, at: [...at], rootAt: [...at],
          ...(rot !== undefined ? { rot } : {}),
          ...(up !== undefined ? { up } : {}),
          snot: opts.snot ?? 0,
          ...(opts.allowFloat === true ? { allowFloat: true } : {}),
        };
      }

      // 实例级姿态（pose）：必须在 firstCollision 之前挂到 placed 上——core.partBoxes /
      // partConnectors 现在按 p.pose 计算姿势后的盒/连接器，builder 摆放时的穿模判定
      // 与 validate 必须用同一份姿势几何，否则「builder 按站姿、validate 按坐姿」会分叉。
      // 站姿（缺省）时该字段不写入，行为逐字节不变。
      if (opts.connectorFrame) placed.connectorFrame = opts.connectorFrame;
      if (pose !== undefined) placed.pose = pose;

      // 严格筛选复核必须在 parts.push 之前：失败要**原子**——模型里不留这颗零件。
      // explicit on+stud+receptor 分支不经过 findCandidates，这里是它唯一的把关点。
      if (on !== undefined || near !== undefined) {
        const snapParent = placed.snap?.on ? find(placed.snap.on) : null;
        const strictFail = verifyStrictFilters({ placed, snapParent, opts });
        if (strictFail) return strictFail;
      }

      const other = firstCollision(placed);
      if (other) {
        const suggested = on !== undefined
          ? builder.findCandidates(part, {
              on, under: opts.under,
              ...(pose !== undefined ? { pose } : {}),
              ...(opts.parentParts !== undefined ? { parentParts: opts.parentParts } : {}),
              ...(opts.requireStudKinds !== undefined ? { requireStudKinds: opts.requireStudKinds } : {}),
              ...(opts.requireReceptorKinds !== undefined ? { requireReceptorKinds: opts.requireReceptorKinds } : {}),
            })
          : [];
        return {
          ok: false,
          error: 'collision',
          collidingWith: other.id,
          message: `add 零件 ${part}：新零件 ${pid} 与已有零件 ${other.id}（${other.part}）发生 3D 穿模，位置 ${JSON.stringify(placed.at)}；请挪开或改用 on/stud 扣合${pose !== undefined ? `（穿模判定已按 pose=${JSON.stringify(pose)} 的姿势几何，不是站姿）` : ''}`,
          suggestedCandidates: suggested,
        };
      }

      placed.step = step;
      if (module !== undefined) placed.module = module;
      if (opts.mount !== undefined) placed.mount = opts.mount;
      if (opts.accessory !== undefined) placed.accessory = opts.accessory;
      if (note !== undefined) placed.note = note;
      if (status !== undefined) placed.status = status;
      if (evidence !== undefined) placed.evidence = evidence;
      parts.push(placed);
      if (id === undefined) counter++;
      return { ok: true, part: placed };
    },

    /** 添加零件：add(part, color, { on, stud, receptor, rot, up, at, near, step, module, id, note, status, evidence }) */
    add(part, color, opts = {}) {
      const res = builder._tryAddCore(part, color, opts);
      if (!res.ok) throw new Error(res.message);
      return res.part;
    },

    /**
     * 物理驱动自动吸附放置：place(part, color, { near, on, rot, up, under, maxDist, nearCenter, step, module, id, ... })
     * 在已有模型上自动枚举合法连接器扣合点，过滤 3D 穿模与凸点侵入（stud-intrusion），
     * 按「距离 near 最近 + 多凸点锁死优先（拒绝单点滑溜）」自动选出最优姿态并扣入模型。
     */
    place(part, color, opts = {}) {
      const res = builder._tryAddCore(part, color, {
        ...opts,
        autoSnap: true,
        avoidStudIntrusion: opts.avoidStudIntrusion ?? true,
        rankPhysics: true,
      });
      if (!res.ok) throw new Error(res.message);
      return res.part;
    },

    /** 获取零件（或模型中所有零件）的空闲凸点 */
    getFreeStuds(partId) {
      const targetParts = partId ? parts.filter((p) => p.id === partId) : parts;
      const allConnectors = new Map();
      for (const p of parts) {
        const def = defOf(p);
        if (def) allConnectors.set(p.id, partConnectors(p, def));
      }
      const free = [];
      for (const p of targetParts) {
        const conn = allConnectors.get(p.id);
        if (!conn) continue;
        for (const s of conn.studs) {
          let occupied = false;
          for (const other of parts) {
            if (other.id === p.id) continue;
            const oConn = allConnectors.get(other.id);
            if (!oConn) continue;
            for (const r of oConn.receptors) {
              if (connectorPairMatches(s, r)) {
                occupied = true;
                break;
              }
            }
            if (occupied) break;
          }
          if (!occupied) {
            free.push({ partId: p.id, ...s });
          }
        }
      }
      return free;
    },

    /** 获取指定 id 的零件对象 */
    getPart(id) {
      const p = find(id);
      return p ? { ...p } : null;
    },

    /** 获取当前模型的 3D 包围盒 */
    getBounds() {
      if (!parts.length) return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0], count: 0 };
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (const p of parts) {
        const def = defOf(p);
        if (!def) continue;
        const boxes = partBoxes(p, def);
        for (const b of boxes) {
          minX = Math.min(minX, b.x0); maxX = Math.max(maxX, b.x1);
          minY = Math.min(minY, b.y0); maxY = Math.max(maxY, b.y1);
          minZ = Math.min(minZ, b.z0); maxZ = Math.max(maxZ, b.z1);
        }
      }
      return {
        min: [r6(minX), r6(minY), r6(minZ)],
        max: [r6(maxX), r6(maxY), r6(maxZ)],
        size: [r6(maxX - minX), r6(maxY - minY), r6(maxZ - minZ)],
        count: parts.length,
      };
    },

    /**
     * 枚举零件候选扣合位置（支持物理约束过滤与多连接器打分排序）：
     *   opts.on                 限定父零件 id（省略则搜索全部已放置零件）
     *   opts.rot / opts.up      限定旋转角 / 朝向
     *   opts.under              true 时枚举「底面凸点扣父件受体」；opts.bothSides=true 时正反双向枚举
     *   opts.near               目标位置 [x, 层, z]（opts.nearCenter=true 时按零件中心算距离，默认按 at 算距离）
     *   opts.maxDist            与 near 的最大距离阈值（超出直接剔除）
     *   opts.avoidStudIntrusion 剔除把其它未扣合零件凸点吞入实心底面的「滑溜半格错位」候选
     *   opts.rankPhysics        按 (studIntrusions===0) → 距离 near 最近 → 扣合连接器数 engagedConnectors 降序排列
     *
     * ── 精确求解（2026-11 新增，全部 opt-in；缺省行为与旧实现逐位一致）──
     *   opts.pose               实例级姿态，**从求解第一步**传给 snapPart 与一切碰撞/侵入判定。
     *                           缺省（站姿）不写入任何对象，几何与旧路径逐字节相同。
     *   opts.parentParts        **严格父件筛选**：只接受列表里的父件 id（比 opts.on 更宽，可多父件）。
     *                           列表里不存在的 id 直接抛错（拼错父件 id 不能静默变成「零候选」）。
     *   opts.requireStudKinds / opts.requireReceptorKinds
     *                            **严格接口筛选**：只接受这些连接器 kind 作为落位接口。
     *                           例：轮辋只准扣在 pin/axle 上 → `requireStudKinds: ['pin','axle']`。
     *                           未登记的 kind 直接抛错（防拼写错误静默通过）。
     *   opts.minEngagedConnectors
     *                            **多点扣合约束**：候选必须至少有这么多对真实扣合连接器
     *                            （2 = 拒绝单凸点放不稳的候选）。计数口径与 validate 的
     *                            studPairCount 一致（connectorPairMatches，唯一实现）。
     *   opts.ambiguousDetail    true 时额外在返回值上挂 `candidates.ambiguity`（见下）。
     *
     * 返回值是**数组**（保持旧 API）：命中 `opts.ambiguousDetail` 时数组上带一个不可枚举的
     * `ambiguity` 属性，不改变 length / 序列化 / deepEqual 结果。
     *   ambiguity = {
     *     requested: { parentParts, studKinds, receptorKinds, minEngagedConnectors, pose },
     *     total, rejected: { parent, studKind, receptorKind, engagement, collision, intrusion, other },
     *     // 「同一落位不同接口」：同一 (at, rot, up) 由多组 (父件, 凸点, 底孔) 都能达成
     *     duplicatePoses: [{ at, rot, up, hits: [{on,stud,receptor,under}] }],
     *     // 最高扣合数并列且 >1 组 → 无法从几何唯一确定该扣哪一颗（必须由调用方点名接口）
     *     ambiguousTie: { engagedConnectors, count, pick: [{on,stud,receptor,under,at,rot,up}] } | null,
     *     hint: string
     *   }
     *
     * 说明（与任务书一致）：`candidates[0]` 只是**排序后的第一个**，不能当成正确性证明。
     * 要证明「落点唯一/正确」必须用 ambiguity 或点名 on+stud+receptor，见 docs/60239-single-pass-interface-tools.md。
     */
    findCandidates(part, opts = {}) {
      const cDef = catalog.parts[part];
      if (!cDef) return [];
      // —— 严格父件筛选 ——
      let parentFilter = null;
      if (opts.parentParts !== undefined) {
        if (!Array.isArray(opts.parentParts) || !opts.parentParts.every((x) => typeof x === 'string')) {
          throw new Error(`findCandidates(${part})：opts.parentParts 必须是字符串数组，收到 ${JSON.stringify(opts.parentParts)}`);
        }
        const missing = opts.parentParts.filter((id) => !find(id));
        if (missing.length) {
          throw new Error(`findCandidates(${part})：opts.parentParts 里的父件不存在：${missing.join(', ')}（还没有 add 过；拼错的父件 id 不能被当成「零候选」静默通过）`);
        }
        parentFilter = new Set(opts.parentParts);
      }
      if (opts.on !== undefined && parentFilter && !parentFilter.has(opts.on)) {
        throw new Error(`findCandidates(${part})：opts.on=${opts.on} 不在 opts.parentParts [${[...parentFilter].join(', ')}] 里——两个筛选条件互相矛盾`);
      }
      const studKindFilter = normalizeKindFilter(opts.requireStudKinds, STUD_KIND_SET, 'requireStudKinds', `findCandidates(${part})`);
      const recKindFilter = normalizeKindFilter(opts.requireReceptorKinds, REC_KIND_SET, 'requireReceptorKinds', `findCandidates(${part})`);
      const minEngaged = normalizeMinEngaged(opts.minEngagedConnectors, `findCandidates(${part})`);
      const detail = opts.ambiguousDetail === true;
      const pose = opts.pose;
      const parents = opts.on ? parts.filter((p) => p.id === opts.on)
        : parentFilter ? parts.filter((p) => parentFilter.has(p.id))
          : parts;
      // —— 扣合数的计数范围 ——
      // minEngagedConnectors 只对**声明过的父件**生效：opts.on（单父件）或 opts.parentParts（父件集合）。
      // 旧实现在整个已有模型上累加，于是「指定父件上的两颗凸点」可以被邻件的单点补足——
      // 那是假通过，不是多凸点锁死。没有声明父件时不允许用 minEngaged（无范围的计数没有意义）。
      const declaredParents = opts.on ? new Set([opts.on]) : parentFilter;
      if (minEngaged !== null && !declaredParents) {
        throw new Error(`findCandidates(${part})：opts.minEngagedConnectors 必须与 opts.on 或 opts.parentParts 一起用（扣合数只对声明父件计数，不允许全模型累加）`);
      }
      const rots = opts.rot !== undefined ? [opts.rot] : [0, 90, 180, 270];
      const SPECIAL_REC_TO_STUD = {
        socket: new Set(['ball']),
        clip: new Set(['bar']),
        hole: new Set(['pin']),
        axle: new Set(['pin']),
        tyre: new Set(['rim']),
      };
      const explicitUnder = opts.under !== undefined;
      const underModes = opts.bothSides ? [false, true]
        : explicitUnder ? [Boolean(opts.under)]
        : [false, true];
      const hasNear = Array.isArray(opts.near) && opts.near.length === 3 && opts.near.every(Number.isFinite);
      const checkPhysics = Boolean(hasNear || opts.rankPhysics || opts.avoidStudIntrusion || minEngaged !== null || detail);
      const avoidIntrusion = opts.avoidStudIntrusion !== undefined ? Boolean(opts.avoidStudIntrusion) : Boolean(hasNear || opts.rankPhysics);
      const candidates = [];
      const probeId = '_cand_probe';
      const rejected = { parent: 0, studKind: 0, receptorKind: 0, engagement: 0, collision: 0, intrusion: 0, other: 0 };
      // 被淘汰/命中的落位都记一份，供重复落位与并列歧义诊断
      const hitsByPose = new Map();

      const existingEntries = checkPhysics
        ? parts.map((p) => {
            const d = defOf(p);
            return d ? { id: p.id, part: p.part, pose: p.pose, at: p.at, rot: p.rot, up: p.up, snot: p.snot, def: d, boxes: partBoxes(p, d), conn: partConnectors(p, d) } : null;
          }).filter(Boolean)
        : [];

      const countEngagedAndIntrusions = (placed) => {
        const cBoxes = partBoxes(placed, cDef);
        const cConn = partConnectors(placed, cDef);
        let engaged = 0;
        const nearEntries = [{ id: probeId, part: placed.part, pose: placed.pose, at: placed.at, rot: placed.rot, up: placed.up, snot: placed.snot, def: cDef, boxes: cBoxes }];
        const localConnMap = new Map([[probeId, cConn]]);
        for (const ex of existingEntries) {
          // 扣合数只累计**声明父件**上的配对（declaredParents 见上方）；其余邻件只参与凸点侵入判定。
          // rim↔tyre 走 rimTyreMatches（connectorPairMatches 不认它，但 partsConnected 认）。
          const isDeclared = declaredParents ? declaredParents.has(ex.id) : false;
          if (isDeclared) engaged += countConnectionPairs(cConn, cDef, ex.conn, ex.def);
          nearEntries.push(ex);
          localConnMap.set(ex.id, ex.conn);
        }
        const intr = avoidIntrusion ? studIntrusionFindings({ entries: nearEntries, connMap: localConnMap }) : [];
        return { engagedConnectors: engaged, studIntrusions: intr.length };
      };

      const poseSeen = new Map();

      for (const under of underModes) {
        const autoSpecialOnly = !opts.bothSides && !explicitUnder && under;
        for (const parent of parents) {
          const pDef = defOf(parent);
          if (!pDef) { rejected.parent++; continue; }
          const pConn = partConnectors(parent, pDef);
          const anchors = under ? pConn.receptors : pConn.studs;

          // 轴向与万向连接器（pin/hole/axle/rim/tyre/bar/clip/ball/socket）：
          // 未显式给 up 时遍历全部正交 up，由 snapPart→partsConnected 逐姿态做真实物理验证。
          const AXIAL_KINDS = new Set(['pin', 'hole', 'axle', 'rim', 'tyre', 'bar', 'clip', 'ball', 'socket']);
          for (let sIdx = 0; sIdx < anchors.length; sIdx++) {
            const sAnchor = anchors[sIdx];
            if (autoSpecialOnly && !SPECIAL_REC_TO_STUD[sAnchor.kind]) continue;
            // —— 严格接口筛选（父件侧接口 kind）——
            // under 模式下父件侧提供的是受体（receptor），此时约束的是「父件受体 kind」；
            // 非 under 模式下父件侧提供的是凸点（stud），约束「父件 stud kind」。
            if (studKindFilter && !under && !studKindFilter.has(sAnchor.kind)) { rejected.studKind++; continue; }
            if (recKindFilter && under && !recKindFilter.has(sAnchor.kind)) { rejected.receptorKind++; continue; }
            const isBall = sAnchor.kind === 'ball' || sAnchor.kind === 'socket';
            const upList = opts.up !== undefined
              ? [opts.up]
              : (AXIAL_KINDS.has(sAnchor.kind) ? UPS : [isBall ? '+y' : sAnchor.dir]);
            for (const rot of rots) {
              for (const up of upList) {
                const probe = { id: probeId, part, color: 0, at: [0, 0, 0], rot, up, snot: 0, ...(opts.connectorFrame ? { connectorFrame: opts.connectorFrame } : {}), ...(pose !== undefined ? { pose } : {}) };
                const cConn = partConnectors(probe, cDef);
                const receptors = under ? cConn.studs : cConn.receptors;

                for (let rIdx = 0; rIdx < receptors.length; rIdx++) {
                  const cAnchor = receptors[rIdx];
                  if (autoSpecialOnly && !SPECIAL_REC_TO_STUD[sAnchor.kind].has(cAnchor.kind)) continue;
                  // —— 严格接口筛选（子件侧接口 kind）——
                  if (studKindFilter && under && !studKindFilter.has(cAnchor.kind)) { rejected.studKind++; continue; }
                  if (recKindFilter && !under && !recKindFilter.has(cAnchor.kind)) { rejected.receptorKind++; continue; }
                  try {
                    const placed = snapPart(parent, pDef, sIdx, probe, cDef, rIdx, { under, ...(opts.along !== undefined ? { along: opts.along } : {}) });
                    if (firstCollision(placed, probeId)) {
                      if (detail) rejected.collision++;
                      continue;
                    }

                    let dist = 0;
                    if (hasNear) {
                      const refPt = opts.nearCenter ? partCenter(placed, cDef) : placed.at;
                      dist = Math.hypot(refPt[0] - opts.near[0], (refPt[1] - opts.near[1]) * PLATE, refPt[2] - opts.near[2]);
                      if (opts.maxDist !== undefined && dist > opts.maxDist + 1e-6) continue;
                    }

                    let engagedConnectors = 1;
                    let studIntrusions = 0;
                    if (checkPhysics) {
                      const phys = countEngagedAndIntrusions(placed);
                      engagedConnectors = phys.engagedConnectors;
                      studIntrusions = phys.studIntrusions;
                      if (avoidIntrusion && studIntrusions > 0) {
                        if (detail) rejected.intrusion++;
                        continue;
                      }
                      // 多点扣合约束：扣合数不足的候选直接剔除（不是降权，是不合格）
                      if (minEngaged !== null && engagedConnectors < minEngaged) {
                        if (detail) rejected.engagement++;
                        continue;
                      }
                    }

                    const item = {
                      on: parent.id,
                      stud: sIdx,
                      studKind: sAnchor.kind,
                      receptor: rIdx,
                      receptorKind: cAnchor.kind,
                      rot,
                      up,
                      at: placed.at,
                      under,
                      ...(checkPhysics ? { engagedConnectors, studIntrusions } : {}),
                      ...(hasNear ? { dist: r6(dist) } : {}),
                    };

                    if (detail) {
                      const poseKey = `${placed.at[0]},${placed.at[1]},${placed.at[2]}|${rot}|${up}|${under ? 1 : 0}`;
                      if (!hitsByPose.has(poseKey)) hitsByPose.set(poseKey, []);
                      hitsByPose.get(poseKey).push(item);
                    }

                    if (checkPhysics) {
                      const poseKey = `${placed.at[0]},${placed.at[1]},${placed.at[2]}|${rot}|${up}|${under ? 1 : 0}`;
                      const prevIdx = poseSeen.get(poseKey);
                      if (prevIdx !== undefined) {
                        if (item.engagedConnectors > candidates[prevIdx].engagedConnectors) {
                          candidates[prevIdx] = item;
                        }
                        continue;
                      }
                      poseSeen.set(poseKey, candidates.length);
                    }

                    candidates.push(item);
                    if (!checkPhysics && opts.max && candidates.length >= opts.max) return candidates;
                  } catch { if (detail) rejected.other++; }
                }
              }
            }
          }
        }
      }

      if (checkPhysics) {
        candidates.sort((a, b) => {
          if ((a.studIntrusions || 0) !== (b.studIntrusions || 0)) return (a.studIntrusions || 0) - (b.studIntrusions || 0);
          if (hasNear && Math.abs((a.dist || 0) - (b.dist || 0)) > 0.05) return (a.dist || 0) - (b.dist || 0);
          if ((b.engagedConnectors || 0) !== (a.engagedConnectors || 0)) return (b.engagedConnectors || 0) - (a.engagedConnectors || 0);
          if (hasNear) return (a.dist || 0) - (b.dist || 0);
          return 0;
        });
        if (opts.max && candidates.length > opts.max) return candidates.slice(0, opts.max);
      }
      if (detail) {
        // 「同一落位不同接口」：一个 (at,rot,up) 由多组 (父件,凸点,底孔) 都能达成。
        // 这不是错误（物理上是同一个落位），但调用方**不能**用它反推「扣的是哪颗凸点」。
        const duplicatePoses = [];
        for (const [, hits] of hitsByPose) {
          const uniq = new Map();
          for (const h of hits) {
            const k = `${h.on}|${h.stud}|${h.receptor}|${h.under ? 1 : 0}`;
            if (!uniq.has(k)) uniq.set(k, h);
          }
          if (uniq.size > 1) {
            const first = hits[0];
            duplicatePoses.push({
              at: first.at, rot: first.rot, up: first.up,
              hits: [...uniq.values()].map((h) => ({ on: h.on, stud: h.stud, receptor: h.receptor, under: h.under })),
            });
          }
        }
        // 「并列歧义」：排序后最高扣合数与第 2 名相同且来自不同接口 → 几何无法唯一确定
        let ambiguousTie = null;
        if (candidates.length > 1) {
          const top = candidates[0].engagedConnectors ?? 0;
          const tied = candidates.filter((c) => (c.engagedConnectors ?? 0) === top);
          const distinct = new Set(tied.map((c) => `${c.on}|${c.stud}|${c.receptor}|${c.under ? 1 : 0}`));
          if (tied.length > 1 && distinct.size > 1) {
            ambiguousTie = {
              engagedConnectors: top,
              count: tied.length,
              pick: tied.slice(0, 8).map((c) => ({ on: c.on, stud: c.stud, receptor: c.receptor, under: c.under, at: c.at, rot: c.rot, up: c.up })),
            };
          }
        }
        const hint = ambiguousTie
          ? `有 ${ambiguousTie.count} 组候选并列最高扣合数 ${ambiguousTie.engagedConnectors}：请用 on+stud+receptor 点名接口，或加 opts.parentParts / opts.requireStudKinds 收紧；candidates[0] 不是正确性证明`
          : duplicatePoses.length
            ? `同一落位可由 ${duplicatePoses.length} 组不同接口达成：落点可靠，但「扣的是哪颗凸点」不能从坐标反推`
            : '落位筛选无并列歧义（仍需用 validate 复核整机，单件候选不是装配证明）';
        // 不可枚举：数组语义（length / map / deepEqual / JSON）逐位不变
        Object.defineProperty(candidates, 'ambiguity', {
          value: {
            requested: {
              parentParts: parentFilter ? [...parentFilter] : null,
              on: opts.on ?? null,
              requireStudKinds: studKindFilter ? [...studKindFilter] : null,
              requireReceptorKinds: recKindFilter ? [...recKindFilter] : null,
              minEngagedConnectors: minEngaged ?? null,
              pose: pose ?? null,
              checkPhysics,
            },
            total: candidates.length,
            rejected,
            duplicatePoses,
            ambiguousTie,
            hint,
          },
          enumerable: false,
          configurable: true,
        });
      }
      return candidates;
    },

    /** 双侧镜像：将零件集合沿 x = centerX 轴镜像，自动翻转 X、角度、SNOT up (+x<->-x)，并交换手性零件编号 */
    mirror(partOrIds, opts = {}) {
      const { centerX = 0, idPrefix = 'm_', step, autoAdd = true } = opts;
      const inputList = Array.isArray(partOrIds) ? partOrIds : [partOrIds];
      const targetParts = inputList.map((item) => (typeof item === 'string' ? find(item) : (item?.id ? find(item.id) || item : item))).filter(Boolean);

      const mirrored = [];
      const mirrorIdMap = Object.create(opts.idMap || null);

      for (const p of targetParts) {
        const def = defOf(p);
        if (!def) continue;
        const newId = opts.idMap?.[p.id] || (opts.idFn ? opts.idFn(p.id) : (p.id.startsWith(idPrefix) ? p.id.slice(idPrefix.length) : `${idPrefix}${p.id}`));
        mirrorIdMap[p.id] = newId;

        const c = partCenter(p, def);
        const cPrime = [2 * centerX - c[0], c[1], c[2]];

        let upPrime = p.up || '+y';
        if (upPrime === '+x') upPrime = '-x';
        else if (upPrime === '-x') upPrime = '+x';

        const chiralPart = def.chiralPair || p.part;
        const newDef = catalog.parts[chiralPart] || def;

        const connOrig = partConnectors(p, def);
        const targetStuds = connOrig.studs.map((s) => [2 * centerX - s.pos[0], s.pos[1], s.pos[2]]);
        const targetReceptors = connOrig.receptors.map((r) => [2 * centerX - r.pos[0], r.pos[1], r.pos[2]]);
        const scorePointSet = (targets, cands, tolY = 0.08) => targets.reduce((sum, t) => {
          if (sum === null) return null;
          let minD = Infinity;
          for (const c of cands) {
            if (Math.abs(c[0] - t[0]) <= 0.08 && Math.abs(c[1] - t[1]) <= tolY && Math.abs(c[2] - t[2]) <= 0.08) {
              minD = Math.min(minD, Math.hypot(c[0] - t[0], c[1] - t[1], c[2] - t[2]));
            }
          }
          return Number.isFinite(minD) ? sum + minD : null;
        }, 0);

        // 尝试对接对称父凸点（若原件是通过 snap 扣在父零件上）
        let snappedResult = null;
        if (p.snap && p.snap.on) {
          const parentId = p.snap.on;
          const candidateParentId = mirrorIdMap[parentId] || (find(parentId) ? parentId : null);
          const parentPart = candidateParentId ? find(candidateParentId) : null;
          if (parentPart) {
            const pDef = defOf(parentPart);
            const pConn = partConnectors(parentPart, pDef);
            const origParent = find(parentId);
            const origPConn = origParent ? partConnectors(origParent, defOf(origParent)) : pConn;
            const origAnchor = p.snap.under ? origPConn.receptors[p.snap.stud] : origPConn.studs[p.snap.stud];

            if (origAnchor) {
              const targetAnchorPos = [2 * centerX - origAnchor.pos[0], origAnchor.pos[1], origAnchor.pos[2]];
              const candidateAnchors = p.snap.under ? pConn.receptors : pConn.studs;
              const symAnchorIdx = candidateAnchors.findIndex((a) =>
                Math.abs(a.pos[0] - targetAnchorPos[0]) < 0.08
                && Math.abs(a.pos[1] - targetAnchorPos[1]) < 0.20
                && Math.abs(a.pos[2] - targetAnchorPos[2]) < 0.08
              );

              if (symAnchorIdx >= 0) {
                const rotBase = (360 - (p.rot || 0)) % 360;
                const rotCandidates = [rotBase, (rotBase + 180) % 360, (rotBase + 90) % 360, (rotBase + 270) % 360];
                const probeConn = partConnectors({ id: '_probe_rec', part: chiralPart, at: [0, 0, 0], rot: 0, up: upPrime }, newDef);
                const probeReceptors = p.snap.under ? probeConn.studs : probeConn.receptors;

                for (const rot of rotCandidates) {
                  for (let rIdx = 0; rIdx < probeReceptors.length; rIdx++) {
                    try {
                      const probe = { id: newId, part: chiralPart, color: p.color, rot, up: upPrime, snot: p.snot };
                      const res = snapPart(parentPart, pDef, symAnchorIdx, probe, newDef, rIdx, { under: Boolean(p.snap.under), ...(p.snap.along !== undefined ? { along: p.snap.along } : {}) });
                      const testConn = partConnectors(res, newDef);
                      const okS = targetStuds.length === 0 || scorePointSet(targetStuds, testConn.studs.map((s) => s.pos), 0.15) !== null;
                      const okR = targetReceptors.length === 0 || scorePointSet(targetReceptors, testConn.receptors.map((r) => r.pos), 0.15) !== null;
                      if (okS && okR) {
                        snappedResult = {
                          on: candidateParentId,
                          stud: symAnchorIdx,
                          receptor: rIdx,
                          rot,
                          up: upPrime,
                          at: res.at,
                          under: p.snap.under,
                          along: p.snap.along,
                        };
                        break;
                      }
                    } catch {}
                  }
                  if (snappedResult) break;
                }
              }
            }
          }
        }

        let atPrime, rotPrime;
        if (snappedResult) {
          atPrime = snappedResult.at;
          rotPrime = snappedResult.rot;
        } else {
          // 独立坐标反解最佳旋转姿态
          const rotBase = (360 - (p.rot || 0)) % 360;
          const rotCandidates = [rotBase, (rotBase + 180) % 360, (rotBase + 90) % 360, (rotBase + 270) % 360];
          let bestRot = rotBase, bestAt = null, bestDist = Infinity;

          for (const candRot of rotCandidates) {
            const [w, d] = rotatedSize(newDef, candRot);
            const s = p.snot || 0;
            const candAt = ({
              '+y': [r6(cPrime[0] - w / 2), r6(cPrime[1] - s), r6(cPrime[2] - d / 2)],
              '-y': [r6(cPrime[0] - w / 2), r6(cPrime[1] - newDef.h + s), r6(cPrime[2] - d / 2)],
              '+z': [r6(cPrime[0] - w / 2), r6(cPrime[1] - d / (2 * PLATE)), r6(cPrime[2] - s * PLATE)],
              '-z': [r6(cPrime[0] - w / 2), r6(cPrime[1] - d / (2 * PLATE)), r6(cPrime[2] + s * PLATE)],
              '+x': [r6(cPrime[0] - s * PLATE), r6(cPrime[1] - w / (2 * PLATE)), r6(cPrime[2] - d / 2)],
              '-x': [r6(cPrime[0] + s * PLATE), r6(cPrime[1] - w / (2 * PLATE)), r6(cPrime[2] - d / 2)],
            })[upPrime] || [r6(cPrime[0] - w / 2), r6(cPrime[1]), r6(cPrime[2] - d / 2)];

            const candConn = partConnectors({ id: '_cand', part: chiralPart, at: candAt, rot: candRot, up: upPrime, snot: p.snot }, newDef);
            const cStuds = candConn.studs.map((s) => s.pos);
            const cRecs = candConn.receptors.map((r) => r.pos);
            if (targetStuds.length === 0 && cStuds.length === 0 && targetReceptors.length === 0 && cRecs.length === 0) {
              bestRot = candRot; bestAt = candAt; break;
            }
            if (targetStuds.length === cStuds.length && targetReceptors.length === cRecs.length) {
              const dS = scorePointSet(targetStuds, cStuds);
              const dR = scorePointSet(targetReceptors, cRecs);
              if (dS !== null && dR !== null && dS + dR < bestDist) { bestDist = dS + dR; bestRot = candRot; bestAt = candAt; }
            }
          }
          rotPrime = bestRot;
          atPrime = bestAt || [r6(cPrime[0] - rotatedSize(newDef, rotPrime)[0] / 2), r6(cPrime[1] - (p.snot || 0)), r6(cPrime[2] - rotatedSize(newDef, rotPrime)[1] / 2)];
        }

        const newPart = {
          id: newId,
          part: chiralPart,
          color: p.color,
          at: atPrime,
          rot: rotPrime,
          up: upPrime,
          snot: p.snot,
          step: step ?? p.step,
          ...(p.module !== undefined ? { module: p.module } : {}),
          ...(p.note !== undefined ? { note: `mirror(${p.id})` } : {}),
          ...(snappedResult ? { snap: { on: snappedResult.on, stud: snappedResult.stud, receptor: snappedResult.receptor, ...(snappedResult.under ? { under: true } : {}), ...(snappedResult.along !== undefined ? { along: snappedResult.along } : {}) } } : {}),
        };

        if (autoAdd) {
          const addOpts = snappedResult
            ? {
                id: newPart.id,
                on: snappedResult.on,
                stud: snappedResult.stud,
                receptor: snappedResult.receptor,
                rot: snappedResult.rot,
                up: snappedResult.up,
                step: newPart.step,
                module: newPart.module,
                note: newPart.note,
                under: snappedResult.under,
                along: snappedResult.along,
              }
            : {
                id: newPart.id,
                at: newPart.at,
                rot: newPart.rot,
                up: newPart.up,
                snot: newPart.snot,
                step: newPart.step,
                module: newPart.module,
                note: newPart.note,
                allowFloat: true,
              };
          builder.add(newPart.part, newPart.color, addOpts);
        }
        mirrored.push(newPart);
      }
      mirrored.ok = true;
      mirrored.parts = mirrored;
      return mirrored;
    },

    /** 四向 45° 对角双轴镜像对称放置（D_2 群：关于 X-cx = Z-cz 与 (X-cx)+(Z-cz) = 0 严格闭合）：
     *  适用于在偶数列中心（如 4×4 平台 x,z ∈ [3..7)，center = 5，对应体素格 0..9 中心 4.5）四周布置 1 格宽单臂、立柱或跨接缝绑层。
     *  调用方只需传入 +x 侧（或任一象限）基准件的整数格坐标 at: [x, y, z] 与 center（默认 5，可传数字或 [cx, cz]），
     *  工具自动按零件真实包围盒 [x, x+w] × [z, z+d] 推导 +x / +z / -z / -x 四向最小角点坐标，
     *  彻底消除手动计算 -x / -z 负向悬臂时漏加偏移（把最小角点 at 误当中心或外端）及风车状偏置错误。 */
    diagonalQuad(part, color, opts = {}) {
      const def = catalog.parts[part];
      if (!def) throw new Error(`diagonalQuad：零件编号 ${part} 不在目录中`);
      const { at, rot = 0, center = 5, step, stepFn, module, note, status, evidence } = opts;
      if (!Array.isArray(at) || at.length !== 3 || !at.every(Number.isInteger)) {
        throw new Error(`diagonalQuad：必须传入基准零件的整数格坐标 at: [x, 层, z]，收到 ${JSON.stringify(at)}`);
      }
      const [cx, cz] = Array.isArray(center) ? center : [center, center];
      const [w, d] = rotatedSize(def, rot);
      const [x0, y, z0] = at;
      const x1 = x0 + w, z1 = z0 + d;
      const rotOrtho = (rot + 90) % 180;
      const rawPlacements = [
        { dir: '+x', at: [Math.round(x0), y, Math.round(z0)], rot: rot % 180 },
        { dir: '-x', at: [Math.round(2 * cx - x1), y, Math.round(2 * cz - z1)], rot: rot % 180 },
        { dir: '+z', at: [Math.round(cx + (z0 - cz)), y, Math.round(cz + (x0 - cx))], rot: rotOrtho },
        { dir: '-z', at: [Math.round(cx - (z1 - cz)), y, Math.round(cz - (x1 - cx))], rot: rotOrtho },
      ];
      const seen = new Set();
      const placed = [];
      for (const item of rawPlacements) {
        const key = `${item.at[0]},${item.at[1]},${item.at[2]},${item.rot}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const curStep = typeof stepFn === 'function' ? stepFn(item.dir) : (step ?? 1);
        const curNote = note ? `${note}（${item.dir} 对角对称）` : undefined;
        const p = builder.add(part, color, {
          at: item.at,
          rot: item.rot,
          step: curStep,
          ...(module !== undefined ? { module } : {}),
          ...(curNote !== undefined ? { note: curNote } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
        });
        placed.push(p);
      }
      return placed;
    },

    /** 四向正交旋转放置（C4 群：绕竖直轴 (cx, cz) 每 90° 复制一件）：
     *  适用于俯视/仰视正交图检测到 4 重旋转对称（四象限面积比一致）、或 3D 网格 90° 旋转重合度高
     *  （analyzePartPositionSymmetry 的 rot90Sym ≥ 0.72）的模型。
     *  调用方只需传入 +x 侧基准件的整数格坐标 at: [x, 层, z]，工具按零件真实包围盒
     *  推导 +z / -x / -z 三向最小角点坐标，并把 rot 依次递增 90°（与 builder rot 的 +90° 逆时针同向），
     *  从根源上杜绝手算「旋转后最小角点」造成的外臂长度不一致与风车状偏置。
     *  center 可是整数（偶数跨度）也可是半整数（奇数跨度，如 9 格 → 4.5），三向坐标仍保证整数格。 */
    orthoQuad(part, color, opts = {}) {
      const def = catalog.parts[part];
      if (!def) throw new Error(`orthoQuad：零件编号 ${part} 不在目录中`);
      const { at, rot = 0, center = 5, step, stepFn, module, note, status, evidence } = opts;
      if (!Array.isArray(at) || at.length !== 3 || !at.every(Number.isInteger)) {
        throw new Error(`orthoQuad：必须传入基准零件的整数格坐标 at: [x, 层, z]，收到 ${JSON.stringify(at)}`);
      }
      const [cx, cz] = Array.isArray(center) ? center : [center, center];
      const [w, d] = rotatedSize(def, rot);
      const [x0, y, z0] = at;
      const x1 = x0 + w, z1 = z0 + d;
      // +90°（rot+90）：(x,z) -> (cx-(z-cz), cz+(x-cx))
      // 180°：点对称；-90°（rot+270）：(x,z) -> (cx+(z-cz), cz-(x-cx))
      const rawPlacements = [
        { dir: '+x', at: [Math.round(x0), y, Math.round(z0)], rot: rot % 360 },
        { dir: '+z', at: [Math.round(cx - (z1 - cz)), y, Math.round(cz + (x0 - cx))], rot: (rot + 90) % 360 },
        { dir: '-x', at: [Math.round(2 * cx - x1), y, Math.round(2 * cz - z1)], rot: (rot + 180) % 360 },
        { dir: '-z', at: [Math.round(cx + (z0 - cz)), y, Math.round(cz - (x1 - cx))], rot: (rot + 270) % 360 },
      ];
      const seen = new Set();
      const placed = [];
      for (const item of rawPlacements) {
        const key = `${item.at[0]},${item.at[1]},${item.at[2]},${item.rot}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const curStep = typeof stepFn === 'function' ? stepFn(item.dir) : (step ?? 1);
        const curNote = note ? `${note}（${item.dir} 正交 90° 旋转对称）` : undefined;
        const p = builder.add(part, color, {
          at: item.at,
          rot: item.rot,
          step: curStep,
          ...(module !== undefined ? { module } : {}),
          ...(curNote !== undefined ? { note: curNote } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
        });
        placed.push(p);
      }
      return placed;
    },

    /**
     * 错缝核心层：alternatingCore(color, { x0, z0, w, d, y, h = 3, parity = 0, idPrefix, step, module, note, status, evidence })
     *
     * 在 [x0, x0+w) × [z0, z0+d)、层号 y（片）铺一层厚 h（3 = 砖 / 1 = 板）的实心矩形层，
     * 保证**无空洞、无重叠、无穿模**：交叉方向按 2 格切条带，奇数跨度时用 1 格宽件收边，
     * 条带内沿长边方向用「≤ 剩余长度的最长件」贪心切段。任意 w×d（1×1 / 3×3 / 5×4 / 6×5 …）都能铺满。
     *
     * parity 决定长边主方向，相邻两层传 0 / 1 交替即可消除中心核内部的共面垂直通缝：
     *   parity % 2 === 0 → 长边优先沿 X（rot: 0）
     *   parity % 2 === 1 → 长边优先沿 Z（rot: 90）
     *
     * 返回该层新增零件数组；同一次调用的全部零件写入同一个族标记（note 里的「错缝咬合组#<编号>」），
     * 因此 autoStep 会把它们当作不可拆的原子组留在同一步。
     */
    alternatingCore(color, opts = {}) {
      const { x0, z0, w, d, y, h = 3, parity = 0, idPrefix, step, module, note, status, evidence } = opts;
      if (!Number.isInteger(x0) || !Number.isInteger(z0)) {
        throw new Error(`alternatingCore：x0 / z0 必须是整数格坐标，收到 x0=${JSON.stringify(x0)}、z0=${JSON.stringify(z0)}`);
      }
      if (!Number.isInteger(w) || !Number.isInteger(d) || w < 1 || d < 1) {
        throw new Error(`alternatingCore：w / d 必须是 ≥1 的整数格，收到 ${JSON.stringify(w)}×${JSON.stringify(d)}`);
      }
      if (!Number.isInteger(y)) throw new Error(`alternatingCore：y 必须是整数片层号，收到 ${JSON.stringify(y)}`);
      if (h !== 3 && h !== 1) throw new Error(`alternatingCore：h 只能是 3（砖）或 1（板），收到 ${JSON.stringify(h)}`);
      if (!Number.isInteger(parity)) throw new Error(`alternatingCore：parity 必须是整数，收到 ${JSON.stringify(parity)}`);
      const mainAxis = ((parity % 2) + 2) % 2 === 0 ? 'x' : 'z';
      const ladders = laddersFor(h, catalog);
      const plan = tileRect({ x0, z0, w, d, y, h, mainAxis, ladders });
      const tag = `错缝咬合组#${idPrefix !== undefined ? String(idPrefix) : nextInterlockGroup()}`;
      const head = `${note !== undefined ? `${note}：` : ''}${tag} 交替错缝核心 parity=${parity} 长边沿 ${mainAxis.toUpperCase()}`;
      const out = [];
      for (const item of plan) {
        out.push(builder.add(item.part, color, {
          at: item.at,
          rot: item.rot,
          step: step ?? 1,
          ...(module !== undefined ? { module } : {}),
          note: head,
          ...(status !== undefined ? { status } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
        }));
      }
      return out;
    },

    /**
     * 交错咬合十字：interlockedCross(color, opts) —— 把外臂与中心核用实体砖交错咬死。
     *
     * 参数：
     *   color         LDraw 色号，或 { coreColor, armColor }
     *   center        [cx, cz] 或标量（偶数核的对称中心，如 5 → 核 [3,7)）
     *   coreSize = 4  中心核边长（偶数核任意；奇数核必须配 armWidth=1）
     *   armLength     四条外臂向核**外部**挑出的格数（≥1）
     *   armWidth = 1  臂宽（1 或 2）
     *   y / h = 3     层号（片）/ 层厚（3 = 砖、1 = 板）
     *   mode          'penetrate'（外臂穿芯层）或 'cap'（中心压缝层）
     *   armOffset = 1 armWidth===1 且 coreSize 偶数时，臂在核边上的对角双轴对称偏移格数
     *   step, module, idPrefix（族标记编号；零件 id 仍由构建器/四向原语自动编号）
     *
     * ### 精确几何（penetrate）
     * center=5、coreSize=4（核 [3,7)）、armLength=2、armWidth=1 时：
     *   +x 臂 x ∈ [6,9) z ∈ [5,6) ；-x 臂 x ∈ [1,4) z ∈ [4,5)
     *   +z 臂 x ∈ [5,6) z ∈ [6,9) ；-z 臂 x ∈ [4,5) z ∈ [1,4)
     *   臂的**总长 = armLength + 1**（多出的那 1 格插进核内），故 armLength=2 → 3 格长件（3622）；
     *   armLength=3 → 4 格长件（3010）。四向坐标由 diagonalQuad / orthoQuad 的镜像公式推导，
     *   严格关于 x−cx = z−cz 与 x+z = cx+cz 两条 45° 对角轴闭合，绝不产生风车状手性偏置。
     *   核 [3,7)² 扣掉 4 个穿芯格位后剩 12 格（中心 2×2 + 四角零散格），用回溯精确覆盖填满。
     *
     * ### 精确几何（cap）
     *   中心核用完整大砖/大板（3001 / 3020，两块 2×4）压在下一层伸入核内的穿芯臂端头上；
     *   核外四条臂用 diagonalQuad（armWidth=1）或 orthoQuad（armWidth=2）向核外挑出 armLength 格。
     *
     * 组合 penetrate + cap 两层后，外臂与中心核通过实体砖交错咬合：存在同时跨越核边界的零件
     * （x0 < cx < x1 或 z0 < cz < z1），局部层带距离 ≤ 2 跳，垂直通缝 0，45° 对角对称度 1.0。
     *
     * 返回该层新增零件数组；同一次调用的全部零件共用族标记「错缝咬合组#<编号>」。
     */
    interlockedCross(color, opts = {}) {
      const spec = color && typeof color === 'object' ? color : { coreColor: color, armColor: color };
      const coreColor = spec.coreColor !== undefined ? spec.coreColor : spec.armColor;
      const armColor = spec.armColor !== undefined ? spec.armColor : spec.coreColor;
      const { center = 5, coreSize = 4, armLength, armWidth = 1, y, h = 3, mode = 'penetrate', armOffset = 1, step, module, idPrefix, status, evidence } = opts;
      if (coreColor === undefined || armColor === undefined) {
        throw new Error('interlockedCross：color 必须是 LDraw 色号或 { coreColor, armColor }（两者至少给一个）');
      }
      if (!Number.isInteger(armLength) || armLength < 1) {
        throw new Error(`interlockedCross：armLength 必须是 ≥1 的整数（外臂向核外挑出的格数），收到 ${JSON.stringify(armLength)}`);
      }
      if (armWidth !== 1 && armWidth !== 2) {
        throw new Error(`interlockedCross：armWidth 只能是 1 或 2，收到 ${JSON.stringify(armWidth)}`);
      }
      if (!Number.isInteger(coreSize) || coreSize < 2) {
        throw new Error(`interlockedCross：coreSize 必须是 ≥2 的整数，收到 ${JSON.stringify(coreSize)}`);
      }
      if (coreSize % 2 === 1 && armWidth === 2) {
        throw new Error(`interlockedCross：coreSize=${coreSize} 是奇数核，2 格宽臂在核边上无法同时满足两条 45° 对角轴的镜像闭合（必然退化成风车手性偏置）；奇数核请用 armWidth=1，或把 coreSize 改成偶数`);
      }
      if (mode !== 'penetrate' && mode !== 'cap') {
        throw new Error(`interlockedCross：mode 只能是 'penetrate'（外臂穿芯）或 'cap'（中心压缝），收到 ${JSON.stringify(mode)}`);
      }
      if (h !== 3 && h !== 1) throw new Error(`interlockedCross：h 只能是 3（砖）或 1（板），收到 ${JSON.stringify(h)}`);
      if (!Number.isInteger(y)) throw new Error(`interlockedCross：y 必须是整数片层号，收到 ${JSON.stringify(y)}`);
      if (!Number.isInteger(armOffset) || armOffset < 1) {
        throw new Error(`interlockedCross：armOffset 必须是 ≥1 的整数格，收到 ${JSON.stringify(armOffset)}`);
      }
      const [cx, cz] = Array.isArray(center) ? center : [center, center];
      for (const [name, c] of [['coreColor', coreColor], ['armColor', armColor]]) {
        if (catalog.colors && !catalog.colors[String(c)]) throw new Error(`interlockedCross：${name} = ${c} 不在颜色表中（catalog.colors）`);
      }
      const hs = coreSize / 2;
      const x0c = cx - hs, x1c = cx + hs, z0c = cz - hs, z1c = cz + hs;
      if (![x0c, x1c, z0c, z1c].every(Number.isInteger)) {
        throw new Error(`interlockedCross：center=${JSON.stringify(center)} 与 coreSize=${coreSize} 组合后核边界 [${x0c},${x1c})×[${z0c},${z1c}) 不是整数格；偶数核请给整数中心（如 center: 5 → 核 [3,7)）`);
      }
      // 1 格宽臂在核边上的偏移：偶数核取 cz + armOffset - 1（center=5, offset=1 → z=5，
      // 与 -x/+z 臂的 z=4-5 / x=4-5 一起构成两条对角轴的镜像对）
      const armZ = armWidth === 1 ? cz + armOffset - 1 : cz - armWidth / 2;
      if (armWidth === 1 && (armZ < z0c || armZ + 1 > z1c)) {
        throw new Error(`interlockedCross：armOffset=${armOffset} 让 1 格宽臂落到核边 z ∈ [${armZ}, ${armZ + 1}) 之外（核 z ∈ [${z0c}, ${z1c})）`);
      }
      const ladders = laddersFor(h, catalog);
      const totalLen = mode === 'penetrate' ? armLength + 1 : armLength;
      const segments = decomposeExact(totalLen, armWidth === 1 ? ladders.wide1 : ladders.wide2);
      if (!segments) {
        throw new Error(`interlockedCross：外臂总长 ${totalLen} 格（armLength=${armLength}${mode === 'penetrate' ? ' + 穿芯 1 格' : ''}）无法用目录中的 ${armWidth} 格宽件精确拼出，请调整 armLength`);
      }
      const tag = `错缝咬合组#${idPrefix !== undefined ? String(idPrefix) : nextInterlockGroup()}`;
      const out = [];
      const extra = {
        step: step ?? 1,
        ...(module !== undefined ? { module } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      };
      // ① 四条外臂：逐段调用 diagonalQuad（1 格宽）/ orthoQuad（2 格宽），镜像闭合交给原语
      let done = 0;
      for (const seg of segments) {
        const at = [mode === 'penetrate' ? x1c - 1 + done : x1c + done, y, armZ];
        const armNote = `${tag} 交错咬合十字 ${mode} 外臂 ${armWidth} 格宽（本段 ${seg.span} 格，总长 ${totalLen} 格${mode === 'penetrate' ? '，穿芯 1 格' : ''}）`;
        const quad = armWidth === 1
          ? builder.diagonalQuad(seg.part, armColor, { at, center: [cx, cz], note: armNote, ...extra })
          : builder.orthoQuad(seg.part, armColor, { at, center: [cx, cz], note: armNote, ...extra });
        out.push(...quad);
        done += seg.span;
      }
      // ② 中心核
      if (mode === 'penetrate') {
        // 核内扣掉四个穿芯格位后的异形区域（12 格）→ 回溯精确覆盖，零空洞零重叠
        const cells = new Set();
        for (let x = x0c; x < x1c; x++) for (let z = z0c; z < z1c; z++) cells.add(`${x},${z}`);
        for (const { box } of crossArmBoxes({ cx, cz, coreSize, armLength, armWidth, armZ })) {
          for (let x = Math.max(box.x0, x0c); x < Math.min(box.x1, x1c); x++) {
            for (let z = Math.max(box.z0, z0c); z < Math.min(box.z1, z1c); z++) cells.delete(`${x},${z}`);
          }
        }
        for (const seg of coverCells({ cells, y, h, ladders })) {
          out.push(builder.add(seg.part, coreColor, {
            at: seg.at, rot: seg.rot, ...extra,
            note: `${tag} 交错咬合十字 penetrate 核内补缝（${coreSize}×${coreSize} 扣掉 4 个穿芯格位）`,
          }));
        }
      } else {
        // 中心压缝：整块 2×4 大砖/大板盖住下一层穿芯臂的端头
        for (const seg of tileRect({ x0: x0c, z0: z0c, w: coreSize, d: coreSize, y, h, mainAxis: 'x', ladders })) {
          out.push(builder.add(seg.part, coreColor, {
            at: seg.at, rot: seg.rot, ...extra,
            note: `${tag} 交错咬合十字 cap 中心压缝（${coreSize}×${coreSize} 整层压住穿芯臂端头）`,
          }));
        }
      }
      return out;
    },

    /**
     * SNOT 侧装外挂：围绕侧凸点核心砖（11211 / 22885 / 87087 / 4733）逐层向外扣合侧装甲。
     * attachSnotCladding(coreId, layers, { dir, step, module, note, status, evidence })
     *   coreId  已 add 过的侧凸点核心砖 id
     *   dir     '+z' | '-z' | '+x' | '-x'（省略时取核心砖第一个侧凸点方向）
     *   layers  自内向外逐层的规格数组：[{ part, color, count = 1, receptor?, step?, id?, note? }, ...]
     *           layers[0] 直接扣在核心砖侧凸点上（snot 自动写 0）；
     *           layers[1] 扣在 layers[0] 的外凸点上（snot 自动写 1）；再往外逐层 +1。
     *
     * 每一层都通过 snapPart 真算坐标并做 3D 穿模复查（内部走 tryAdd），在「父件侧凸点 × 子件底孔」
     * 的所有组合里搜索第一个零穿模落位——调用方不需要手算任何小数坐标。
     * 第 1 层之后按「基准 at + snot 层号」的契约编码回写（partCenter 对 up=±x/±z 的件按
     * at + snot*PLATE 折算世界坐标），几何与 snapPart 的绝对坐标编码逐位等价：
     *   up '+z' → z = at[2] + snot*PLATE；up '-z' → z = at[2] - snot*PLATE；
     *   up '+x' → x = at[0] + snot*PLATE；up '-x' → x = at[0] - snot*PLATE。
     * 返回 [{ layer, snot, parts: [id...] }, ...]。
     */
    attachSnotCladding(coreId, layers, opts = {}) {
      const core = find(coreId);
      if (!core) throw new Error(`attachSnotCladding：核心零件 ${coreId} 不存在（还没有 add 过）`);
      const coreDef = defOf(core);
      if (!coreDef) throw new Error(`attachSnotCladding：核心零件 ${coreId}（${core.part}）不在目录中`);
      const coreConn = partConnectors(core, coreDef);
      const sideDirs = [...new Set(coreConn.studs.filter((s) => s.dir === '+x' || s.dir === '-x' || s.dir === '+z' || s.dir === '-z').map((s) => s.dir))];
      const dir = opts.dir || sideDirs[0];
      if (!dir || !['+z', '-z', '+x', '-x'].includes(dir)) {
        throw new Error(`attachSnotCladding：核心零件 ${coreId}（${core.part}）没有侧凸点（可用方向：${sideDirs.join('/') || '无'}），请改用 11211 / 22885 / 87087 / 4733 这类侧凸点核心砖`);
      }
      if (!sideDirs.includes(dir)) {
        throw new Error(`attachSnotCladding：核心零件 ${coreId}（${core.part}）在 ${dir} 方向没有侧凸点（可用方向：${sideDirs.join('/') || '无'}）`);
      }
      if (!Array.isArray(layers) || !layers.length) throw new Error('attachSnotCladding：layers 至少要有 1 层（自内向外）');

      const axisOf = (d) => (d === '+z' || d === '-z' ? 2 : 0);
      const signOf = (d) => (d === '+z' || d === '+x' ? 1 : -1);
      const baseStep = Number.isInteger(opts.step) ? opts.step : 1;
      const created = [];
      let parents = [core];
      for (let li = 0; li < layers.length; li++) {
        const spec = layers[li] || {};
        const part = spec.part;
        const color = spec.color;
        if (part === undefined) throw new Error(`attachSnotCladding：第 ${li + 1} 层缺少 part（零件编号）`);
        const def = catalog.parts[part];
        if (!def) throw new Error(`attachSnotCladding：第 ${li + 1} 层零件编号 ${part} 不在目录中`);
        const count = spec.count === undefined ? 1 : spec.count;
        if (!Number.isInteger(count) || count < 1) throw new Error(`attachSnotCladding：第 ${li + 1} 层 count 必须是正整数，收到 ${count}`);
        const step = Number.isInteger(spec.step) ? spec.step : baseStep + li;
        const placed = [];
        for (let n = 0; n < count; n++) {
          const probeReceptors = partConnectors({ id: '_snot_probe', part, at: [0, 0, 0], rot: 0, up: dir, snot: 0 }, def).receptors;
          const recIdx = spec.receptor !== undefined ? [spec.receptor] : probeReceptors.map((_, i) => i);
          let hit = null;
          let lastMsg = null;
          for (const parent of parents) {
            const pConn = partConnectors(parent, defOf(parent));
            const studIdx = pConn.studs.map((s, i) => ({ s, i })).filter((x) => x.s.dir === dir).map((x) => x.i);
            for (const si of studIdx) {
              for (const ri of recIdx) {
                const res = builder._tryAddCore(part, color, {
                  on: parent.id, stud: si, receptor: ri, up: dir, step,
                  ...(spec.id !== undefined ? { id: Array.isArray(spec.id) ? spec.id[n] : spec.id } : {}),
                  module: spec.module !== undefined ? spec.module : opts.module,
                  note: spec.note !== undefined ? spec.note : opts.note,
                  status: spec.status !== undefined ? spec.status : opts.status,
                  evidence: spec.evidence !== undefined ? spec.evidence : opts.evidence,
                });
                if (res.ok) { hit = res.part; break; }
                lastMsg = res.message;
              }
              if (hit) break;
            }
            if (hit) break;
          }
          if (!hit) {
            throw new Error(`attachSnotCladding：第 ${li + 1} 层零件 ${part} 在 ${dir} 方向没有找到零穿模扣合点（父件 ${parents.map((p) => p.id).join('/')}）${lastMsg ? `；最后一次失败原因：${lastMsg}` : ''}`);
          }
          if (li > 0) {
            // 第 1 层以外按契约编码回写：基准 at + snot 层号（几何与 snapPart 绝对坐标逐位等价）
            const axis = axisOf(dir);
            const prevAt = hit.at[axis];
            hit.at[axis] = r6(prevAt - signOf(dir) * li * PLATE);
            hit.snot = li;
            const other = firstCollision(hit, hit.id);
            if (other) {
              hit.at[axis] = prevAt;
              hit.snot = 0;
              builder.remove(hit.id);
              throw new Error(`attachSnotCladding：第 ${li + 1} 层零件 ${part} 按 snot 层号回写后会与 ${other.id}（${other.part}）发生 3D 穿模，已撤销该件`);
            }
          }
          placed.push(hit);
        }
        created.push({ layer: li + 1, snot: li, dir, parts: placed.map((p) => p.id) });
        parents = placed;
      }
      return created;
    },

    /**
     * 垂直同构堆叠：stack(part, color, count, opts)
     * 首件通过 at 或 on/stud 放置，后续每件自动扣在上一件的第 stackStud 凸点上（默认 0）。
     */
    stack(part, color, count, opts = {}) {
      if (count < 1) return [];
      const {
        at, on, stud = 0, receptor = 0,
        stackStud = 0, stackReceptor = 0,
        step = 1, stepInc = 0,
        module, status, evidence, note,
        id, ids,
      } = opts;
      const res = [];
      let prev = null;
      for (let i = 0; i < count; i++) {
        const curStep = step + i * stepInc;
        const curId = ids?.[i] || (id !== undefined ? `${id}_${i}` : undefined);
        const curNote = Array.isArray(note) ? note[i] : note;
        const curStatus = Array.isArray(status) ? status[i] : status;
        const curEvidence = Array.isArray(evidence) && Array.isArray(evidence[i]) ? evidence[i] : evidence;
        let placed;
        if (i === 0) {
          const firstOpts = {
            step: curStep,
            module,
            id: curId,
            ...(curNote !== undefined ? { note: curNote } : {}),
            ...(curStatus !== undefined ? { status: curStatus } : {}),
            ...(curEvidence !== undefined ? { evidence: curEvidence } : {}),
            ...(opts.rot !== undefined ? { rot: opts.rot } : {}),
            ...(opts.up !== undefined ? { up: opts.up } : {}),
            ...(opts.snot !== undefined ? { snot: opts.snot } : {}),
          };
          if (on !== undefined) {
            firstOpts.on = on;
            firstOpts.stud = stud;
            firstOpts.receptor = receptor;
          } else if (at !== undefined) {
            firstOpts.at = at;
          } else {
            throw new Error(`stack: 零件 ${part} 首件必须指定 at 或 on`);
          }
          placed = builder.add(part, color, firstOpts);
        } else {
          placed = builder.add(part, color, {
            on: prev.id,
            stud: stackStud,
            receptor: stackReceptor,
            step: curStep,
            module,
            id: curId,
            ...(curNote !== undefined ? { note: curNote } : {}),
            ...(curStatus !== undefined ? { status: curStatus } : {}),
            ...(curEvidence !== undefined ? { evidence: curEvidence } : {}),
            ...(opts.rot !== undefined ? { rot: opts.rot } : {}),
            ...(opts.up !== undefined ? { up: opts.up } : {}),
            ...(opts.snot !== undefined ? { snot: opts.snot } : {}),
          });
        }
        res.push(placed);
        prev = placed;
      }
      return res;
    },

    /**
     * 底面扣合安装（如底座扣底板）：addUnder(parentId, part, color, opts)
     * 等价于 builder.add(part, color, { on: parentId, under: true, ...opts })
     */
    addUnder(parentId, part, color, opts = {}) {
      return builder.add(part, color, {
        on: parentId,
        under: true,
        ...opts,
      });
    },

    /**
     * 径向/旋转对称：将零件集合围绕垂直轴 (x=centerX, z=centerZ) 按指定角度旋转生成对称件。
     * radialSymmetric(partOrIds, { center = [0, 0], angles = [90, 180, 270], order = 4, step, idPrefix = 'r_', autoAdd = true })
     */
    radialSymmetric(partOrIds, opts = {}) {
      const { center = [0, 0], idPrefix = 'r_', step, autoAdd = true } = opts;
      const [cx, cz] = center;
      const order = opts.order || 4;
      const angles = opts.angles || (order === 4 ? [90, 180, 270] : order === 2 ? [180] : Array.from({ length: order - 1 }, (_, i) => (360 / order) * (i + 1)));

      const inputList = Array.isArray(partOrIds) ? partOrIds : [partOrIds];
      const targetParts = inputList
        .map((item) => (typeof item === 'string' ? find(item) : (item?.id ? find(item.id) || item : item)))
        .filter(Boolean);

      const created = [];
      for (const deg of angles) {
        for (const p of targetParts) {
          const def = defOf(p);
          if (!def) continue;

          const newId = opts.idFn ? opts.idFn(p.id, deg) : `${idPrefix}${deg}_${p.id}`;
          const c = partCenter(p, def);
          const dx = c[0] - cx;
          const dz = c[2] - cz;
          const [rdx, rdz] = rotXZ(dx, dz, deg);
          const cPrime = [r6(cx + rdx), c[1], r6(cz + rdz)];

          const rotPrime = ((p.rot || 0) + deg) % 360;
          let upPrime = p.up || '+y';
          if (upPrime !== '+y' && upPrime !== '-y') {
            const dirVecMap = { '+x': [1, 0], '-x': [-1, 0], '+z': [0, 1], '-z': [0, -1] };
            const v = dirVecMap[upPrime];
            if (v) {
              const [rvx, rvz] = rotXZ(v[0], v[1], deg);
              if (Math.abs(rvx) > Math.abs(rvz)) {
                upPrime = rvx > 0 ? '+x' : '-x';
              } else {
                upPrime = rvz > 0 ? '+z' : '-z';
              }
            }
          }

          const [w, d] = rotatedSize(def, rotPrime);
          let atPrime;
          if (upPrime === '+y') {
            atPrime = [r6(cPrime[0] - w / 2), p.at[1], r6(cPrime[2] - d / 2)];
          } else if (upPrime === '-y') {
            atPrime = [r6(cPrime[0] - w / 2), r6(cPrime[1] - def.h + (p.snot || 0)), r6(cPrime[2] - d / 2)];
          } else if (upPrime === '+z') {
            atPrime = [r6(cPrime[0] - w / 2), r6(cPrime[1] - d / (2 * PLATE)), r6(cPrime[2] - (p.snot || 0) * PLATE)];
          } else if (upPrime === '-z') {
            atPrime = [r6(cPrime[0] - w / 2), r6(cPrime[1] - d / (2 * PLATE)), r6(cPrime[2] + (p.snot || 0) * PLATE)];
          } else if (upPrime === '+x') {
            atPrime = [r6(cPrime[0] - (p.snot || 0) * PLATE), r6(cPrime[1] - w / (2 * PLATE)), r6(cPrime[2] - d / 2)];
          } else if (upPrime === '-x') {
            atPrime = [r6(cPrime[0] + (p.snot || 0) * PLATE), r6(cPrime[1] - w / (2 * PLATE)), r6(cPrime[2] - d / 2)];
          } else {
            atPrime = [r6(cPrime[0] - w / 2), p.at[1], r6(cPrime[2] - d / 2)];
          }

          const newPart = {
            id: newId,
            part: p.part,
            color: p.color,
            at: atPrime,
            rot: rotPrime,
            up: upPrime,
            snot: p.snot,
            step: step ?? p.step,
            ...(p.module !== undefined ? { module: p.module } : {}),
            ...(p.status !== undefined ? { status: p.status } : {}),
            ...(p.evidence ? { evidence: [...p.evidence] } : {}),
            note: opts.note || `radialSymmetric(${p.id}, ${deg}°)`,
          };

          if (autoAdd) {
            builder.add(newPart.part, newPart.color, {
              ...newPart,
              allowFloat: true,
            });
          }
          created.push(newPart);
        }
      }
      return created;
    },

    /** 移除零件，返回被移除的零件对象 */
    remove(id) {
      const i = parts.findIndex((p) => p.id === id);
      if (i < 0) throw new Error(`remove：找不到零件 ${id}`);
      return parts.splice(i, 1)[0];
    },

    /**
     * 子组件刚体挂装：把一组已经 add 过的零件当作刚体，按锚点零件的底孔扣到父件凸点上。
     * addAssembly(ids, { on, stud, anchor, anchorReceptor, rot, step, module, label })
     *   ids            组内零件 id（必须都已 add；至少 2 件，且组内必须连成一体）
     *   on / stud      父零件 id 与其凸点编号（partsConnected 语义）
     *   anchor         锚点零件 id（默认 ids[0]），组的坐标系以它为准
     *   anchorReceptor 锚点零件的底孔编号（默认 0）
     *   rot            整组绕竖直轴旋转角（0/90/180/270）；省略时自动在四向里找第一个真能扣上的
     *   step           装配步（组内零件统一写这个 step，默认沿用组内最大 step）
     *   module/label   模块归属与显示标签
     * 组内所有零件做同一旋转 + 平移（刚体），变换后逐件复查：不穿模、不与父件脱离、at 为整数格（SNOT 件除外）。
     */
    addAssembly(ids, opts = {}) {
      const { on, stud = 0, anchor, anchorReceptor = 0, rot, step, module, label } = opts;
      if (!Array.isArray(ids) || ids.length < 2) throw new Error(`addAssembly：ids 至少要有 2 个零件，收到 ${JSON.stringify(ids)}`);
      if (new Set(ids).size !== ids.length) throw new Error(`addAssembly：ids 有重复：${JSON.stringify(ids)}`);
      if (on === undefined) throw new Error('addAssembly：必须给 on（父零件 id），子组件要扣到父件凸点上');
      const parent = find(on);
      if (!parent) throw new Error(`addAssembly：on 指向的父零件 ${on} 不存在（还没有 add 过）`);
      const members = ids.map((id) => {
        const p = find(id);
        if (!p) throw new Error(`addAssembly：组内零件 ${id} 不存在（还没有 add 过）`);
        const def = defOf(p);
        if (!def) throw new Error(`addAssembly：组内零件 ${id}（${p.part}）不在目录中`);
        return { p, def };
      });
      const anchorId = anchor !== undefined ? anchor : ids[0];
      const anchorEntry = members.find(({ p }) => p.id === anchorId);
      if (!anchorEntry) throw new Error(`addAssembly：anchor ${anchorId} 必须是组内零件（${ids.join(', ')}）`);
      // 组内连通性：锚点之外的每件都要和组内某件真实相连（刚体前提，不允许散件打包）
      const connOf = new Map(members.map(({ p, def }) => [p.id, partConnectors(p, def)]));
      for (const { p, def } of members) {
        if (p.id === anchorId) continue;
        const linked = members.some(({ p: q, def: dq }) => q.id !== p.id && partsConnected(p, def, q, dq, connOf.get(p.id), connOf.get(q.id)));
        if (!linked) throw new Error(`addAssembly：组内零件 ${p.id}（${p.part}）与组内其他零件没有真实物理连接，不能作为刚体挂装`);
      }
      const pDef = defOf(parent), pConn = partConnectors(parent, pDef);
      const parentStud = pConn.studs[stud];
      if (!parentStud) throw new Error(`addAssembly：父零件 ${on}（${parent.part}）不存在凸点 #${stud}（共 ${pConn.studs.length} 个）`);
      const aConn = partConnectors(anchorEntry.p, anchorEntry.def);
      const aRec = aConn.receptors[anchorReceptor];
      if (!aRec) {
        throw new Error(`addAssembly：锚点零件 ${anchorId}（${anchorEntry.p.part}）没有第 ${anchorReceptor} 号底孔：该零件共 ${aConn.receptors.length} 个底孔（编号 0~${aConn.receptors.length - 1}）`);
      }
      // 支持完整 3D 正交刚体变换（含桌面平搭子组件 90°/180° SNOT 翻立挂装到侧凸点）
      const tries = rot !== undefined ? [rot] : [0, 90, 180, 270];
      let placed = null, usedRot = null;
      for (const deg of tries) {
        const res = transformAssembly3D(members, parent, pDef, stud, anchorId, anchorReceptor, deg);
        if (res) { placed = res; usedRot = deg; break; }
      }
      if (!placed) {
        throw new Error(`addAssembly：锚点零件 ${anchorId}（${anchorEntry.p.part}）的底孔 #${anchorReceptor}（朝向 ${aRec.dir}）无法扣到父零件 ${on}（${parent.part}）凸点 #${stud}（朝向 ${parentStud.dir}）` +
          `${rot !== undefined ? `（已试 rot=${rot}）` : '（已试 rot=0/90/180/270）'}；请检查锚点底孔与父件凸点连接类型是否匹配`);
      }
      const memberIds = new Set(ids);
      // 碰撞复查：组内 vs 组外；组内互相之间（刚体内部原本不穿模，变换后也复查一遍）
      for (const cand of placed) {
        const boxes = partBoxes(cand, defOf(cand));
        for (const other of parts) {
          if (memberIds.has(other.id)) continue;
          if (other.id === parent.id) continue;   // 与父件的接触面允许贴合（由 partsConnected 保真）
          if (partsCollide(cand, defOf(cand), boxes, other, defOf(other), partBoxes(other, defOf(other)))) {
            throw new Error(`addAssembly：挂装后零件 ${cand.id}（${cand.part}）与已有零件 ${other.id}（${other.part}）发生 3D 穿模，位置 ${JSON.stringify(cand.at)}`);
          }
        }
        for (const m2 of placed) {
          if (m2.id === cand.id) continue;
          if (partsCollide(cand, defOf(cand), boxes, m2, defOf(m2), partBoxes(m2, defOf(m2)))) {
            throw new Error(`addAssembly：挂装后组内零件 ${cand.id} 与 ${m2.id} 发生 3D 穿模（刚体内部原本不应重叠）`);
          }
        }
      }
      const gid = opts.id || `asm${++asmCounter}`;
      // 保存挂装前的局部快照供 recompute 使用
      submodels[gid] = {
        label: label ?? gid,
        anchor: anchorId,
        parts: members.map(({ p }) => ({ ...p, at: [...p.at], ...(p.snap ? { snap: { ...p.snap } } : {}), ...(p.rootAt ? { rootAt: [...p.rootAt] } : {}) })),
      };
      // 组内零件保留各自原有的搭建步（它们先在别处搭好），装配步 = 传入的 step，缺省取组内最大步 + 1。
      // validate 要求「子组件零件的 step 早于装配步」，因此装配步必须严格大于组内每件的 step。
      const maxMemberStep = Math.max(...members.map(({ p }) => p.step || 1));
      const attachStep = Number.isInteger(step) ? step : maxMemberStep + 1;
      if (!Number.isInteger(attachStep) || attachStep < 1) throw new Error(`addAssembly：step 必须是 ≥1 的整数，收到 ${JSON.stringify(step)}`);
      if (attachStep <= maxMemberStep) {
        throw new Error(`addAssembly：装配步 step=${attachStep} 必须晚于组内零件的搭建步（最大 ${maxMemberStep}）；先在早的步骤把组搭好，再用更晚的 step 装上`);
      }
      for (const cand of placed) {
        const p = find(cand.id);
        Object.assign(p, cand);
        p.subassembly = gid;
        p.subassemblyAnchor = anchorId;
        p.module = module ?? gid;             // 组员统一归到子组件模块下（stepPlan 据此识别子组件批次）
      }
      assemblies.push({ id: gid, submodel: gid, on, stud, anchor: anchorId, anchorReceptor, rot: usedRot, attachStep, label: label ?? gid });
      return { id: gid, anchor: anchorId, rot: usedRot, step: attachStep, label: label ?? gid, parts: ids.slice() };
    },

    /**
     * 导入外部子模型（.brick.json 文件路径或模型对象）并作为 3D 刚体挂装到主模型父件凸点上。
     * 子模型可在自身局部坐标系 [0,0,0] 桌面平搭（up: '+y'），挂装时自动完成命名前缀隔离与 3D 翻立/旋转，
     * 避免在主模型原点发生中间态碰撞。若省略 stud 或传 autoMount: true，则自动搜索无穿模挂点。
     */
    importSubmodel(subModelOrFile, opts = {}) {
      const subObj = typeof subModelOrFile === 'string'
        ? JSON.parse(fs.readFileSync(subModelOrFile, 'utf8'))
        : subModelOrFile;
      if (!subObj || !Array.isArray(subObj.parts) || subObj.parts.length < 1) {
        throw new Error('importSubmodel：子模型必须包含非空 parts 数组');
      }
      const { on, stud, anchor, anchorReceptor, rot, step, id, prefix, label, autoMount } = opts;
      if (!on) throw new Error('importSubmodel：必须指定父零件 on');
      const parent = find(on);
      if (!parent) throw new Error(`importSubmodel：父零件 ${on} 不存在`);

      const gid = id || subObj.meta?.id || `asm${++asmCounter}`;
      const pfx = prefix !== undefined ? prefix : `${gid}_`;
      const idMap = Object.create(null);
      for (const sp of subObj.parts) {
        const newId = find(sp.id) || pfx ? `${pfx}${sp.id}` : sp.id;
        if (find(newId)) throw new Error(`importSubmodel：映射后的零件 id ${newId} 与主模型已有零件重名`);
        idMap[sp.id] = newId;
      }
      const rawAnchor = anchor || subObj.anchor || subObj.meta?.anchor || subObj.parts[0].id;
      const mappedAnchor = idMap[rawAnchor] || rawAnchor;
      const localParts = subObj.parts.map((sp) => {
        const np = {
          ...sp,
          id: idMap[sp.id],
          at: [...sp.at],
          ...(sp.rootAt ? { rootAt: [...sp.rootAt] } : {}),
          ...(sp.snap ? { snap: { ...sp.snap, on: idMap[sp.snap.on] || sp.snap.on } } : {}),
          ...(sp.mount ? { mount: idMap[sp.mount] || sp.mount } : {}),
        };
        return np;
      });
      const members = localParts.map((p) => {
        const def = defOf(p);
        if (!def) throw new Error(`importSubmodel：子模型零件 ${p.id}（${p.part}）不在目录中`);
        return { p, def };
      });
      // 组内连通性检查（多于 1 件时要求 100% 连通）
      if (members.length > 1) {
        const connOf = new Map(members.map(({ p, def }) => [p.id, partConnectors(p, def)]));
        const visited = new Set([mappedAnchor]);
        const q = [mappedAnchor];
        while (q.length) {
          const cur = q.pop();
          const curEntry = members.find(({ p }) => p.id === cur);
          for (const { p: nxt, def: ndef } of members) {
            if (visited.has(nxt.id)) continue;
            if (partsConnected(curEntry.p, curEntry.def, nxt, ndef, connOf.get(cur), connOf.get(nxt.id))) {
              visited.add(nxt.id);
              q.push(nxt.id);
            }
          }
        }
        if (visited.size < members.length) {
          const detached = members.filter(({ p }) => !visited.has(p.id)).map(({ p }) => p.id);
          throw new Error(`importSubmodel：子模型 ${gid} 内部存在未物理连接的散件（${detached.join(', ')}），不能作为刚体挂装`);
        }
      }

      let useStud = stud ?? 0;
      let useRec = anchorReceptor ?? 0;
      let useRot = rot;
      let placed = null;

      if (autoMount || stud === undefined) {
        const cands = findMounts({ parts }, { parts: localParts, anchor: mappedAnchor }, catalog, {
          parent: on, anchor: mappedAnchor, stud, receptor: anchorReceptor, rot, maxResults: 1,
        });
        if (!cands.length) {
          throw new Error(`importSubmodel：在父零件 ${on}（${parent.part}）上未找到任何可无穿模挂载子模型 ${gid}（锚点 ${mappedAnchor}）的合法位置`);
        }
        useStud = cands[0].stud;
        useRec = cands[0].anchorReceptor;
        useRot = cands[0].rot;
        placed = cands[0].placed;
      } else {
        const pDef = defOf(parent);
        const tries = useRot !== undefined ? [useRot] : [0, 90, 180, 270];
        for (const deg of tries) {
          const candPlaced = transformAssembly3D(members, parent, pDef, useStud, mappedAnchor, useRec, deg);
          if (!candPlaced) continue;
          // 检查与主模型碰撞
          let hitOther = null, hitCand = null;
          for (const cand of candPlaced) {
            const boxes = partBoxes(cand, defOf(cand));
            for (const other of parts) {
              if (other.id === parent.id) continue;
              if (partsCollide(cand, defOf(cand), boxes, other, defOf(other), partBoxes(other, defOf(other)))) {
                hitOther = other; hitCand = cand; break;
              }
            }
            if (hitOther) break;
          }
          if (!hitOther) { placed = candPlaced; useRot = deg; break; }
          if (tries.length === 1) {
            throw new Error(`importSubmodel：挂装后零件 ${hitCand.id}（${hitCand.part}）与主模型零件 ${hitOther.id}（${hitOther.part}）发生 3D 穿模，位置 ${JSON.stringify(hitCand.at)}`);
          }
        }
        if (!placed) {
          throw new Error(`importSubmodel：子模型 ${gid}（锚点 ${mappedAnchor} 底孔 #${useRec}）无法无穿模扣到父零件 ${on}（${parent.part}）凸点 #${useStud}`);
        }
      }

      const maxMemberStep = Math.max(...localParts.map((p) => p.step || 1));
      const attachStep = Number.isInteger(step) ? step : maxMemberStep + 1;
      if (attachStep <= maxMemberStep) {
        throw new Error(`importSubmodel：装配步 step=${attachStep} 必须晚于子模型内部最大搭建步（${maxMemberStep}）`);
      }

      submodels[gid] = {
        label: label || subObj.meta?.name || gid,
        anchor: mappedAnchor,
        parts: localParts,
      };
      for (const cand of placed) {
        cand.subassembly = gid;
        cand.subassemblyAnchor = mappedAnchor;
        cand.module = gid;
        parts.push(cand);
      }
      assemblies.push({
        id: gid, submodel: gid, on, stud: useStud,
        anchor: mappedAnchor, anchorReceptor: useRec, rot: useRot,
        attachStep, label: label || subObj.meta?.name || gid,
      });
      return { id: gid, anchor: mappedAnchor, stud: useStud, anchorReceptor: useRec, rot: useRot, step: attachStep, parts: placed.map((p) => p.id) };
    },

    /**
     * 修改根零件的基准位置 rootAt 并自动沿 snap 树与 mounts 刚体挂装树级联重算全模型所有后代零件的坐标。
     * 若重算后发生任何 3D 穿模则自动回滚并报错。
     */
    reanchor(id, newAt) {
      const p = find(id);
      if (!p) throw new Error(`reanchor：找不到零件 ${id}`);
      if (!Array.isArray(newAt) || newAt.length !== 3 || !newAt.every(Number.isInteger)) {
        throw new Error(`reanchor：newAt 必须是 3 个整数 [x, 层, z]，收到 ${JSON.stringify(newAt)}`);
      }
      const snapshot = parts.map((x) => ({ id: x.id, at: [...x.at], rot: x.rot, up: x.up, snot: x.snot, rootAt: x.rootAt ? [...x.rootAt] : undefined }));
      p.at = [...newAt];
      p.rootAt = [...newAt];
      builder.recompute();
      // 碰撞复查
      for (let i = 0; i < parts.length; i++) {
        const a = parts[i], boxesA = partBoxes(a, defOf(a));
        for (let j = i + 1; j < parts.length; j++) {
          const b = parts[j];
          // 同一刚体子组件与其挂载父件允许接触
          if (a.subassembly && a.subassembly !== b.subassembly) {
            const asm = assemblies.find((x) => x.id === a.subassembly);
            if (asm && asm.on === b.id) continue;
          }
          if (b.subassembly && b.subassembly !== a.subassembly) {
            const asm = assemblies.find((x) => x.id === b.subassembly);
            if (asm && asm.on === a.id) continue;
          }
          if (partsCollide(a, defOf(a), boxesA, b, defOf(b), partBoxes(b, defOf(b)))) {
            for (const s of snapshot) {
              const cur = find(s.id);
              if (cur) { cur.at = s.at; cur.rot = s.rot; cur.up = s.up; cur.snot = s.snot; if (s.rootAt) cur.rootAt = s.rootAt; }
            }
            throw new Error(`reanchor：平移根零件 ${id} 后导致 ${a.id} 与 ${b.id} 发生 3D 穿模，已自动回滚`);
          }
        }
      }
      return p;
    },

    /** 触发参数化装配树拓扑级联重算 */
    recompute() {
      const m = {
        parts,
        submodels,
        mounts: assemblies.filter((a) => a.on !== undefined),
      };
      recompute(m, catalog);
      return builder;
    },
    /** 整格平移（dAt = [dx, d层, dz]），平移后重查 3D 穿模，违反即回滚并抛中文错误 */
    move(id, dAt) {
      const p = find(id);
      if (!p) throw new Error(`move：找不到零件 ${id}`);
      if (!Array.isArray(dAt) || dAt.length !== 3 || !dAt.every(Number.isInteger)) {
        throw new Error(`move：dAt 必须是 3 个整数 [dx, d层, dz]，收到 ${JSON.stringify(dAt)}`);
      }
      const prev = p.at;
      p.at = [prev[0] + dAt[0], prev[1] + dAt[1], prev[2] + dAt[2]];
      const other = firstCollision(p, id);
      if (other) {
        p.at = prev;   // 回滚，保持模型状态一致
        throw new Error(`move：零件 ${id}（${p.part}）平移后与已有零件 ${other.id}（${other.part}）发生 3D 穿模，已回滚到原位置`);
      }
      return p;
    },
    /** 设置零件的模块归属 */
    setModule(id, moduleId) {
      const p = find(id);
      if (!p) throw new Error(`setModule：找不到零件 ${id}`);
      p.module = moduleId;
      return p;
    },

    /** 调 core 的 validate 校验整个模型，返回 { ok, errors, warnings, info, stats } */
    validate(opts = {}) {
      return validate(builder.model(), catalog, opts);
    },

    /** 有 errors 即 throw（附前 3 条明细），否则返回校验结果；存在未消解的 tryAdd 失败时默认拒绝（传 { allowUnhandledTryFailures: true } 放行） */
    assert(opts = {}) {
      guardUnhandled(builder._tryLedger, opts, 'assert'); const res = validate(builder.model(), catalog, opts);
      if (!res.ok) {
        const head = res.errors.slice(0, 3).map((e) => `  - [${e.code}] ${e.msg}`).join('\n');
        throw new Error(`assert 失败：模型有 ${res.errors.length} 个校验错误：\n${head}${res.errors.length > 3 ? '\n  …' : ''}`);
      }
      return res;
    },

    /**
     * 自动分步：按「支撑拓扑 → 同类同层对称聚类 → 子组件独立成步」重排 parts[].step，
     * 并写入 model.steps（标题/装配步）。
     *
     * autoStep({ guide, force, maxPerStep, extractSubassemblies })
     *   guide=true 按主体和可拆组件规划，默认至多两件。未编排的单步模型（>2 件）自动使用。
     *   显式 force=false 保留已有步骤，只补缺失的元数据。
     *   force=true 整体重排；
     *   extractSubassemblies=true 配合旧式 force=true 可单独提取细柱顶盖。
     * 返回 { steps, changed, stepOrderWarnings, parts, extracted }；重排后 step-order 警告必须为 0，
     * 否则抛中文错误并把冲突零件列在消息里（不会静默产出一份顺序非法的模型）。
     */
    autoStep(opts = {}) {
      const {res,summary} = prepareBuilderSteps(builder.model(),catalog,opts);
      guideMode = res.model.meta?.buildMode === 'handheld';
      for (const [i,p] of parts.entries()) {
        const n = res.stepOf.get(p.id);
        if (Number.isInteger(n)) p.step = n;
        if (guideMode && res.model.parts[i]?.module) p.module = res.model.parts[i].module;
      }
      if (guideMode) {
        userModules = cloneData(res.model.modules || []);
        autoExtracted = []; autoExtraModules = [];
      }
      autoStepDefs = res.model.steps || null;
      // extractSubassemblies 会新建模块（subassembly:true）并把成员件的 module 改指过去；
      // 这些必须回写到构建器状态，否则 model() 里模块表与零件归属会不一致。
      if (res.extracted && res.extracted.length) {
        autoExtracted = res.extracted;
        const knownIds = new Set([
          ...((Array.isArray(meta?.modules) ? meta.modules : []).map((x) => x && x.id)),
          ...((Array.isArray(userModules) ? userModules : []).map((x) => x && x.id)),
        ]);
        autoExtraModules = (res.model.modules || []).filter((m) => !knownIds.has(m.id));
      }
      return summary;
    },

    /**
     * 手动改单个零件的装配步骤号：setStep(id, n | (model)=>n)。
     * 用于 autoStep 之后做「装配动力学」的人工修正——例如某个零件被上下夹死、
     * 必须先于封口件装入（`--assembly-audit` 报 `insertion-blocked` 的情形）。
     * 只改 step 一个字段，坐标/颜色/扣合关系一律不动。
     * 传入函数时以 model() 的当前快照为参数，便于按高度/模块批量计算目标步号。
     */
    setStep(idOrIds, stepOrFn) {
      const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
      const snapshot = builder.model();
      const target = typeof stepOrFn === 'function' ? stepOrFn(snapshot) : stepOrFn;
      if (!Number.isInteger(target) || target < 1) {
        throw new Error(`setStep：步骤号必须是 ≥1 的整数，收到 ${JSON.stringify(target)}`);
      }
      for (const id of ids) {
        const p = parts.find((q) => q.id === id);
        if (!p) throw new Error(`setStep：零件 ${id} 不存在（还没有 add 过）`);
        p.step = target;
      }
      return { ids, step: target };
    },

    /** 显式设置顶层 modules[] 定义（B-7：替代修改 model() 返回副本后被 save() 丢弃的做法） */
    setModules(mods) {
      if (!Array.isArray(mods)) throw new Error(`setModules：modules 必须是数组，收到 ${typeof mods}`);
      userModules = cloneData(mods);
      return cloneData(userModules);
    },

    /** 显式设置顶层 mechanisms[] 定义 */
    setMechanisms(mechs) {
      if (!Array.isArray(mechs)) throw new Error(`setMechanisms：mechanisms 必须是数组，收到 ${typeof mechs}`);
      userMechanisms = cloneData(mechs);
      return cloneData(userMechanisms);
    },

    /** 显式设置顶层 steps[] 元数据 */
    setSteps(stepDefs) {
      if (!Array.isArray(stepDefs)) throw new Error(`setSteps：steps 必须是数组，收到 ${typeof stepDefs}`);
      autoStepDefs = cloneData(stepDefs);
      return cloneData(autoStepDefs);
    },

    /** 导出模型对象（深拷贝，修改不影响构建器状态） */
    model() {
      const clonePart = (p) => ({
        ...p,
        at: [...p.at],
        ...(p.rootAt ? { rootAt: [...p.rootAt] } : {}),
        ...(p.snap ? { snap: { ...p.snap } } : {}),
        ...(p.evidence ? { evidence: [...p.evidence] } : {}),
      });
      const out = {
        format: FORMAT,
        version: VERSION,
        meta: { name: '未命名模型', ...(meta || {}) },
        parts: parts.map(clonePart),
      };
      if (guideMode) { out.meta.buildMode = 'handheld'; delete out.meta.guide; }
      if (userModules !== null) out.modules = cloneData(userModules);
      if (userMechanisms !== null) out.mechanisms = cloneData(userMechanisms);
      // 子组件刚体组：模块（subassembly:true）+ 装配步（attach）+ submodels/mounts 关系树
      if (assemblies.length) {
        const asmMods = assemblies.map((a) => ({ id: a.id, label: a.label, subassembly: true }));
        if (Array.isArray(out.modules)) {
          const seenMods = new Set(out.modules.map((m) => m && m.id));
          for (const am of asmMods) if (!seenMods.has(am.id)) out.modules.push(am);
        } else {
          out.modules = asmMods;
        }
        const nums = [...new Set([...parts.map((p) => p.step || 1), ...assemblies.map((a) => a.attachStep)])].sort((a, b) => a - b);
        out.steps = nums.map((n) => {
          const a = assemblies.find((x) => x.attachStep === n);
          return a ? { n, title: `装上${a.label}`, attach: a.id } : { n, title: `第 ${n} 步` };
        });
        const subKeys = Object.keys(submodels);
        if (subKeys.length) {
          out.submodels = {};
          for (const k of subKeys) {
            out.submodels[k] = {
              label: submodels[k].label,
              anchor: submodels[k].anchor,
              parts: submodels[k].parts.map(clonePart),
            };
          }
        }
        out.mounts = assemblies.map((a) => ({
          id: a.id,
          submodel: a.submodel || a.id,
          on: a.on,
          stud: a.stud,
          anchor: a.anchor,
          anchorReceptor: a.anchorReceptor,
          rot: a.rot,
          step: a.attachStep,
          label: a.label,
        }));
      }
      // autoStep() / setSteps() 产出的步骤表优先（含无子组件模型）：只覆盖 steps[] 元数据，不动零件
      if (autoStepDefs) out.steps = cloneData(autoStepDefs);
      // autoStep({ extractSubassemblies: true }) 提取出的顶盖模块：
      //   · 模块声明必须落盘（否则 validate 报 module-unknown / attach 指向不存在的模块）；
      //   · 成员件的 module 归属必须跟着改（否则 booklet 的子组件步骤里看不到零件）。
      if (autoExtraModules.length) {
        out.modules = [...(Array.isArray(out.modules) ? out.modules : []), ...cloneData(autoExtraModules)];
      }
      if (autoExtracted.length) {
        const owner = new Map();
        for (const e of autoExtracted) for (const id of e.parts) owner.set(id, e.moduleId);
        out.parts = out.parts.map((p) => (owner.has(p.id) ? { ...p, module: owner.get(p.id) } : p));
      }
      return out;
    },

    /** 当前零件列表（深拷贝） */
    parts() {
      return parts.map((p) => ({
        ...p,
        at: [...p.at],
        ...(p.rootAt ? { rootAt: [...p.rootAt] } : {}),
        ...(p.snap ? { snap: { ...p.snap } } : {}),
        ...(p.evidence ? { evidence: [...p.evidence] } : {}),
      }));
    },

    /** 把模型以 JSON 写入 file（自动建目录），可选传入 overrideModel 覆盖 builder.model()，返回文件路径；存在未消解 tryAdd 失败时默认拒绝落盘 */
    save(file, overrideModel = null, opts = {}) {
      const g = saveGateArgs(overrideModel, opts); guardUnhandled(builder._tryLedger, g.opts, 'save');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const payload = g.overrideModel !== undefined && g.overrideModel !== null ? g.overrideModel : builder.model();
      fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      return file;
    },
  };
  installBuilderGuards(builder, catalog); return builder;
}
createBuilder.loadFullCatalog = loadFullCatalog;
