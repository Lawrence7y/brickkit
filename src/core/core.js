/**
 * BrickKit 核心门面模块：保持既有公共 API 完全向后兼容，委托各职责子模块实现并保留 validate() 协调主流程。
 */
import { applyRestSupports } from './rest-support.js';
import { verifyGroundSupports } from './ground-support.js';
import { normalizePose, poseForPart, STANDING_POSE } from './part-pose.js';
import { wheelGroundFindings } from './vehicle-contact.js';
import { buildPartToRestMap } from './geom/angled-subassembly.js';

import {
  FORMAT,
  VERSION,
  LATEST_VERSION,
  SUPPORTED_VERSIONS,
  PLATE,
  ROTS,
  UPS,
  DIR_TO_VECTOR,
  r6,
  rotXZ,
  rotatedSize,
  partCenter,
  rotateLocalVec,
  localToWorld,
  localDirToWorld,
  studLevels,
  localCells,
  footprint,
  topLayer,
} from './geom/transforms.js';

import {
  MEASURED_CONNECTOR_FIELDS,
  INHERITED_FIELDS,
  convertLduBoxesToCoreGrid,
  loadCatalogOverrides,
  mergeCatalogParts,
  catalogInterfaceConflicts,
  catalogInterfaceFrameConflicts,
} from './catalog/merge.js';

import {
  quarterInteger,
  isRaisedOffGrid,
  isSnotLike,
  needsExactBoxCheck,
  partBoxes,
  boxesCollide,
  unionBox,
} from './collision/boxes.js';

import {
  MECH_AXIS_TOL,
  AXIS_VEC,
  _metric3,
  _obbHit,
  rotateAboutPivot,
  mechCandidates,
  matchMechAxis,
  sweepCollision,
  sweepGroupCollision,
  nearPairCandidates,
  partAabbWithMargin,
  wheelCylinder,
  wheelBoxesCollide,
  connectorInterfaceEnvelope,
  partsCollide,
} from './collision/sweep.js';

import {
  partConnectors,
  barClipMatches,
  connectorPairMatches,
  lockingClutchStats,
  AXIS_COMPONENT,
  halfSpanAlong,
  rimTyreMatches,
  doorHingeMatches,
  partsConnected,
  snapPart,
} from './connectors/matching.js';

import {
  rotateBetweenDirs,
  transformAssembly3D,
  findMounts,
  recompute,
  partModule,
  moduleMap,
  subOfModule,
  moduleChain,
  stepPlan,
} from './assembly/mounts.js';

import {
  SEAM_WINDOW,
  touchingSeamPairs,
  cantileverFindings,
  gravityToppleFindings,
  auditStructure,
} from './audit/structure-audit.js';

import {
  _restObbs,
  _restConnectors,
  studIntrusionFindings,
  mechanicalShaftInterferenceFindings,
  insertionBlockedFindings,
  stepCantileverFindings,
  auditAssembly,
} from './audit/assembly-audit.js';
import { auditMechanismGeometry } from './audit/mechanism-audit.js';

import { bom, ldrawLine, ldrawExt, toLDraw } from './export/ldraw.js';

import {
  PHOTO_SLOTS,
  SKIPPABLE_SLOTS,
  validatePhotoSkips,
  checkPhotos,
} from './photos/check-photos.js';

export {
  FORMAT,
  VERSION,
  PLATE,
  UPS,
  DIR_TO_VECTOR,
  MEASURED_CONNECTOR_FIELDS,
  INHERITED_FIELDS,
  convertLduBoxesToCoreGrid,
  loadCatalogOverrides,
  mergeCatalogParts,
  catalogInterfaceConflicts,
  catalogInterfaceFrameConflicts,
  rotXZ,
  rotatedSize,
  partCenter,
  rotateLocalVec,
  localToWorld,
  localDirToWorld,
  studLevels,
  localCells,
  footprint,
  topLayer,
  needsExactBoxCheck,
  partBoxes,
  boxesCollide,
  rotateAboutPivot,
  mechCandidates,
  matchMechAxis,
  sweepCollision,
  sweepGroupCollision,
  nearPairCandidates,
  partAabbWithMargin,
  wheelCylinder,
  wheelBoxesCollide,
  connectorInterfaceEnvelope,
  partsCollide,
  partConnectors,
  barClipMatches,
  connectorPairMatches,
  lockingClutchStats,
  AXIS_COMPONENT,
  halfSpanAlong,
  rimTyreMatches,
  doorHingeMatches,
  partsConnected,
  snapPart,
  rotateBetweenDirs,
  transformAssembly3D,
  findMounts,
  recompute,
  partModule,
  moduleMap,
  subOfModule,
  moduleChain,
  stepPlan,
  unionBox,
  touchingSeamPairs,
  cantileverFindings,
  gravityToppleFindings,
  auditStructure,
  studIntrusionFindings,
  mechanicalShaftInterferenceFindings,
  insertionBlockedFindings,
  stepCantileverFindings,
  auditAssembly,
  bom,
  ldrawLine,
  ldrawExt,
  toLDraw,
  PHOTO_SLOTS,
  SKIPPABLE_SLOTS,
  validatePhotoSkips,
  checkPhotos,
};

export function validate(model, cat, opts = {}) {
  const errors = [], warnings = [], info = [];
  const E = (code, msg, parts = []) => errors.push({ code, msg, parts });
  const W = (code, msg, parts = []) => warnings.push({ code, msg, parts });
  if (!model || typeof model !== 'object') { E('model', '不是有效的 JSON 对象'); return { ok: false, errors, warnings, info }; }
  if (model.format !== FORMAT) W('format', `format 应为 "${FORMAT}"`);
  if (model.version !== undefined && !SUPPORTED_VERSIONS.includes(String(model.version))) {
    W('version', `不支持的 version "${model.version}"（支持：${SUPPORTED_VERSIONS.join(', ')}）`);
  }

  /**
   * 已声明的「合法贴合重叠」对（与 builder 的 allowCollision 同口径）。
   * 形状：`[[idA, idB], [idA, [idB, idC]], ...]`，来源 `opts.allowCollision` 或 `model.meta.allowCollision`。
   *
   * 用途：个别官方设计里，两件的**保守碰撞盒**会相交 0.1~0.3 格，但真实零件并不干涉
   * （60239：22889 侧围 6 格装不进 5.375 格轮距，轮胎挤进侧围悬挑端下方的轮井）。
   * 豁免只针对**声明过的 id 对**，全局阈值不变——防止把真实错位穿模一起吞掉。
   * 被豁免的组合仍作为 info 报出，并在模型 meta.knownIssues 里留痕。
   */
  const declaredPairs = new Set();
  {
    const raw = opts.allowCollision || model.meta?.allowCollision || [];
    for (const entry of raw) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        E('allow-collision-format', `meta.allowCollision 每项必须是 [idA, idB] 或 [idA, [idB, ...]]，收到 ${JSON.stringify(entry)}`);
        continue;
      }
      const [a, rest] = entry;
      const list = Array.isArray(rest) ? rest : [rest];
      let bad = false;
      for (const b of list) {
        if (typeof a !== 'string' || typeof b !== 'string') {
          E('allow-collision-format', `meta.allowCollision 的 id 必须是字符串，收到 ${JSON.stringify(entry)}`);
          bad = true;
          break;
        }
        declaredPairs.add([a, b].sort().join('|'));
      }
      if (bad) continue;
    }
  }
  const pairDeclared = (a, b) => declaredPairs.has([a, b].sort().join('|'));

  if (!Array.isArray(model.parts)) { E('parts', 'parts 必须是数组'); return { ok: false, errors, warnings, info }; }

  const byId = new Map(), good = [];
  const looseAt = new Set();     // 1/4 片小数层的零件 id（待连通图确认确实扣在非整数高度凸点上）
  // 【重力搁置接触求解 2026-11-09】restSupports 声明的被搁置件、以及通过 snap.on 真实扣合
  // 链挂在它上面的零件，其 at.y 允许是「由真实承重顶面 − 姿势件底面」反解出的精确小数
  // （受约束接触求解器产出，AGENTS.md 禁止的是手算捏造悬空小数，不是几何反解）。
  // 合法性由 applyRestSupports → computeContact 用真实盒顶/底复核（face contact + 零穿模 +
  // 零凸点侵入 + 方向 + 承重方接地 + 稳定性），不靠 looseAt 的连接器重合门。
  const groundOutcome=verifyGroundSupports(model,cat,{partBoxes,wheelCylinder,wheelGroundFindings,PLATE});
  errors.push(...groundOutcome.errors);info.push(...groundOutcome.info);
  const restFractional = new Set(groundOutcome.validIds);
  if (Array.isArray(model.restSupports)) {
    const seeds = new Set(model.restSupports.map((d) => d && d.part).filter((x) => typeof x === 'string'));
    // 传递闭包：snap.on 链下游（如人仔上身/头/帽随下肢一起带 .375/.875 偏移）
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of model.parts || []) {
        if (!p || !p.id) continue;
        if (seeds.has(p.snap?.on) && !seeds.has(p.id)) { seeds.add(p.id); grew = true; }
      }
    }
    for (const id of seeds) restFractional.add(id);
  }
  if(groundOutcome.validIds.size){
    let grew=true;while(grew){grew=false;for(const p of model.parts){if(p?.id&&restFractional.has(p.snap?.on)&&!restFractional.has(p.id)){restFractional.add(p.id);grew=true;}}}
  }
  const poseFractional = new Set();
  for (const p of model.parts || []) {
    if (!p || !p.id || p.pose === undefined) continue;
    try {
      const pid = normalizePose(p.pose);
      if (pid !== STANDING_POSE && p.snap?.on) poseFractional.add(p.id);
    } catch { /* handled in per-part schema check */ }
  }
  if (poseFractional.size) {
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of model.parts || []) {
        if (p?.id && poseFractional.has(p.snap?.on) && !poseFractional.has(p.id)) {
          poseFractional.add(p.id);
          grew = true;
        }
      }
    }
  }
  for (const [n, p] of model.parts.entries()) {
    const tag = p && p.id ? p.id : `#${n}`;
    if (!p || typeof p !== 'object') { E('part', `第 ${n} 个零件不是对象`); continue; }
    if (!p.id || typeof p.id !== 'string') { E('id', `第 ${n} 个零件缺少 id`); continue; }
    if (byId.has(p.id)) { E('id-dup', `零件 id 重复：${p.id}`, [p.id]); continue; }
    byId.set(p.id, p);
    const def = cat.parts[p.part];
    if (!def) { E('part-unknown', `${tag}：目录里没有零件 ${p.part}`, [p.id]); continue; }
    if (cat.colors && !cat.colors[String(p.color)]) W('color-unknown', `${tag}：颜色代码 ${p.color} 不在颜色表中`, [p.id]);
    const isSnot = isSnotLike(p);
    if (p.up !== undefined && !UPS.includes(p.up)) { E('up', `${tag}：up 只能是 +y/-y/+z/-z/+x/-x`, [p.id]); continue; }
    if (p.snot !== undefined && !Number.isInteger(p.snot)) { E('snot', `${tag}：snot 必须是整数（沿 up 方向偏移的片数）`, [p.id]); continue; }
    // 目录标记 offGrid（轮毂/轮胎等圆盘件）时 at 允许任意有限数：轮心必然落在格线之外。
    // restFractional：被 restSupports 声明（或真实扣合链挂在它上面）的件允许反解小数 at.y，
    // 合法性改由 applyRestSupports→computeContact 用真实盒顶/底复核（见下方 rest 段）。
    // poseFractional：非站姿零件（如 seated-v1 腿后侧反凸点孔）通过 snap.on 扣合及其下游链，
    // 合法性在连通图构建后校验与 snap.on 父件存在真实连接器配对。
    const restDerived = restFractional.has(p.id);
    const poseDerived = poseFractional.has(p.id);
    const looseAtAllowed = isSnot || Boolean(p.allowFloat) || def.offGrid || Boolean(def.wheel) || restDerived || poseDerived;
    if (!Array.isArray(p.at) || p.at.length !== 3 || !p.at.every((v) => looseAtAllowed ? typeof v === 'number' && Number.isFinite(v) : Number.isInteger(v))) { E('at', `${tag}：at 必须是 3 个整数 [x, 层, z]`, [p.id]); continue; }
    // 实例级关节姿态（pose）：任何不支持 / 未知 / 用错零件的 pose 都必须是显式 error，
    // 绝不能「渲染成坐姿、校验按站姿」。站姿（缺省 / stand-v1 等别名）恒等放行。
    // posePartBoxes / posePartConnectors 的严格前置也会在碰撞盒/连接器构造时兜一层抛错。
    if (p.pose !== undefined) {
      try {
        const pid = normalizePose(p.pose);
        if (pid !== STANDING_POSE) {
          const spec = poseForPart(p.part, pid);
          const expectedRoles = Array.isArray(def.boxRoles) ? def.boxRoles : spec.boxRoles;
          if (spec.measuredBoxes ? (!Array.isArray(def.poseBoxes?.[pid]) || !def.poseBoxes[pid].length) : (!Array.isArray(def.boxes) || def.boxes.length !== expectedRoles.length)) {
            E('pose-unsupported', `${tag}：pose="${pid}" 需要目录 ${expectedRoles.length} 个 boxes，零件 ${p.part} 实际 ${Array.isArray(def.boxes) ? def.boxes.length : 0} 个，拒绝按站姿伪造姿势`, [p.id]); continue;
          }
          if (!Number.isFinite(def.ldrawOrigin?.[1])) {
            E('pose-unsupported', `${tag}：pose="${pid}" 需要目录 ldrawOrigin[1]（片）换算盒帧，零件 ${p.part} 缺失，拒绝按站姿伪造姿势`, [p.id]); continue;
          }
          // rot/up 与 pose 同源组合：partBoxes 先按 pose 派生本地多盒、再由 localToWorld
          // 统一施加 rot/up；显示网格由 loader 派生 .dat + viewer baseMatrix 施加同一 rot。
          // 即「网格/盒/连接器」四向一致（实测 rot=0/90/180/270 坐姿盒 x/z 互换、颈柱随之转）。
          // 只禁止非 +y 的 up（侧装/倒挂的人仔姿态未定义）；rot 四向全支持，不把车头转错。
          if (p.up && p.up !== '+y') {
            E('pose-unsupported', `${tag}：pose="${pid}" 最小版本只支持 up=+y 的人仔（收到 up=${p.up}）；倒挂/侧装姿态未定义，不能按站姿伪造`, [p.id]); continue;
          }
        }
      } catch (e) {
        E('pose-unsupported', `${tag}：pose 不合法（${e.message}）`, [p.id]); continue;
      }
    }
    // 多高度凸点：up=+y、x/z 为整数格、y 为 1/4 片小数的零件算「暂定合法」，连通图确认后才放行。
    // 已经带 mount/snot/非 +y 的件走原有 SNOT 路径（历史上就允许任意有限数），不受这条约束影响。
    // restFractional：跳过本「连接器重合」门——其小数 at.y 由 applyRestSupports→computeContact
    // 用真实盒顶/底复核（不靠凸点配对），否则会被误判「手写小数」。
    if (isRaisedOffGrid(p) && !p.mount && !p.snot && !restDerived && !poseDerived && !p.subassembly && !p.allowFloat) {
      if (def.offGrid || def.wheel) { /* 圆盘/轮类：轮心必然离格，任意有限 at 合法（穿模由 3D 盒负责） */ }
      else if (Number.isInteger(p.at[0]) && Number.isInteger(p.at[2]) && quarterInteger(p.at[1])) looseAt.add(p.id);
      else { E('at', `${tag}：at 必须是 3 个整数 [x, 层, z]（内腔凸点扣合只放宽 y 到 1/4 片）`, [p.id]); continue; }
    }
    if (!ROTS.includes(p.rot ?? 0)) { E('rot', `${tag}：rot 只能是 0/90/180/270`, [p.id]); continue; }
    if (!Number.isInteger(p.step) || p.step < 1) { E('step', `${tag}：step 必须是 ≥1 的整数`, [p.id]); continue; }
    if (p.status && !['confirmed', 'inferred', 'uncertain'].includes(p.status)) W('status', `${tag}：status 只能是 confirmed / inferred / uncertain`, [p.id]);
    good.push({ p, def });
  }
  const stepNums = new Set((model.steps || []).map((s) => s.n));
  for (const { p } of good) if (model.steps && !stepNums.has(p.step)) W('step-undefined', `${p.id}：第 ${p.step} 步没有在 steps 中定义`, [p.id]);

  // 模块与子组件
  const mods = moduleMap(model), plan = stepPlan(model);
  if (model.modules !== undefined && !Array.isArray(model.modules)) E('modules', 'modules 必须是数组');
  const modSeen = new Set();
  for (const m of Array.isArray(model.modules) ? model.modules : []) {
    if (!m || typeof m.id !== 'string' || !m.id) { E('module-id', '模块缺少 id'); continue; }
    if (modSeen.has(m.id)) E('module-id', `模块 id 重复：${m.id}`); modSeen.add(m.id);
    if (m.parent !== undefined && !mods.has(m.parent)) E('module-parent', `模块 ${m.id}：parent 指向不存在的模块 ${m.parent}`);
    { let id = m.parent, n = 0; while (id && n++ < 64 && id !== m.id) id = mods.get(id)?.parent; if (id === m.id) E('module-cycle', `模块 ${m.id}：parent 形成了循环`); }
    if (m.explode !== undefined && !(Array.isArray(m.explode) && m.explode.length === 3 && m.explode.every((v) => typeof v === 'number'))) E('module-explode', `模块 ${m.id}：explode 必须是 3 个数字 [x格, 层(片), z格]`);
    if (m.subassembly && !plan.subs.has(m.id)) E('sub-attach', `子组件 ${m.id}：需要在 steps 里加一个装配步，例如 { "n": 15, "title": "装上${m.label || m.id}", "attach": "${m.id}" }`);
  }
  const unknownMod = good.filter(({ p }) => partModule(p) != null && !mods.has(partModule(p))).map(({ p }) => p.id);
  if (unknownMod.length && mods.size) W('module-unknown', `${unknownMod.length} 个零件的 module 没有在 modules 中定义：${unknownMod.slice(0, 8).join(', ')}`, unknownMod);
  for (const st of model.steps || []) if (st && st.attach !== undefined) {
    if (!mods.has(st.attach)) E('attach', `第 ${st.n} 步：attach 指向不存在的模块 ${st.attach}`);
    else if (!mods.get(st.attach).subassembly) E('attach', `第 ${st.n} 步：模块 ${st.attach} 不是子组件（需要 subassembly: true）`);
  }
  for (const sub of plan.subs.values()) {
    const late = good.filter(({ p }) => plan.partSub.get(p.id) === sub.id && p.step >= sub.attachStep).map(({ p }) => p.id);
    if (late.length) E('attach-order', `子组件 ${sub.id} 在第 ${sub.attachStep} 步装上，但 ${late.slice(0, 6).join(', ')} 的 step 不早于装配步`, late);
    if (!sub.parts.length) W('sub-empty', `子组件 ${sub.id} 没有零件`);
  }
  for (const st of plan.steps) if (st.mixed) W('sub-mixed', `第 ${st.n} 步同时包含子组件和主体的零件，建议分成两步`, st.parts);

  const partToRestMech = buildPartToRestMap(model);
  /** 被 meta.allowCollision 豁免掉的重叠（仍记录 + 报 info，便于审计，不静默消失）。 */
  const declaredHits = [];

  // 1) 标准整数网格占位冲突（snot 竖直偏移件除外：其物理占层与 at[1] 不一致，交由下方 3D 包围盒检查）
  //    带 boxes 多盒分解的凹形件（座舱槽 / 轮拱 / 双阶斜坡）不参与整格占用：其空腔格在网格上「有格无料」，
  //    内饰件必须能放进去——这类件的穿模由下方 3D 盒检查（更严）负责。
  //    同一口径必须覆盖 arch / slope / islope / cslope / corner / bracket：它们的整格占用与实体不一致
  //    （拱洞与斜面下方是空的、支架竖臂在格子之外），走 occ 会一边误报（拱门下放件）一边漏报
  //    （斜面掏空处、支架垂壁）。判据统一走 needsExactBoxCheck()，与下面 3D 检查的跳过条件保持同一份定义。
  const occ = new Map();
  for (const { p, def } of good) {
    if (def.occupies === false || def.offGrid || (p.up && p.up !== '+y') || p.snot || !p.at.every(Number.isInteger)) continue;
    if (needsExactBoxCheck(def)) continue;
    if (partToRestMech.has(p.id)) continue;
    for (const f of footprint(p, def)) for (let y = p.at[1]; y < p.at[1] + def.h; y++) {
      const key = `${f.x},${y},${f.z}`, o = occ.get(key);
      if (o && o !== p.id) {
        if (!warnings.some((w) => w.code === 'overlap' && w.parts.includes(o) && w.parts.includes(p.id)))
          E('overlap', `${o} 与 ${p.id} 在格子 [${f.x}, ${y}, ${f.z}] 重叠`, [o, p.id]);
      } else occ.set(key, p.id);
    }
  }
  // 2) 全方向 3D 实体包围盒防穿模检查（覆盖全部 SNOT 侧装件、非整数偏移件与支架）
  // P0-b：目录条目 schema 缺陷（如 bracket 缺 vH/dir）转为校验错误，不再让异常炸掉整个 validate
  const boxesMap = new Map();
  for (const { p, def } of good) {
    try { boxesMap.set(p.id, partBoxes(p, def)); }
    catch (e) { E('part-schema', `${p.id}：${e.message}`, [p.id]); boxesMap.set(p.id, []); }
  }
  // —— 门销/销座接口区（**注入式**，core 不读文件、不 import 报告层，避免循环依赖）——
  //
  // 调用方（CLI / 测试）通过 opts.doorReport 传入已认证的接口证据判定函数；core 只把结论
  // 映射成 error / warning。三类结论的映射按规范 v2 第四节：
  //   · volume    → error（配对错误、超限、实体侵入）
  //   · undecided → warning，且文案必须写明「不得视为通过」
  //   · empty     → 不报（销孔这一段已按接口区判过）
  let doorFindings = [];
  if (typeof opts.doorReport === 'function') {
    try {
      doorFindings = opts.doorReport(model, cat) || [];
    } catch (err) {
      W('door-interface-failed', `门接口判定未能完成（${err && err.message ? err.message : String(err)}）：销/孔这一段仍属未验证，不得视为通过`);
      doorFindings = [];
    }
  }
  const ifaceCovered = new Set();
  for (const f of doorFindings) {
    if (f.state === 'empty' || f.state === 'volume') { if (f.doorId) ifaceCovered.add(f.doorId); if (f.frameId) ifaceCovered.add(f.frameId); }
  }

  // 销/孔被接口区覆盖后，目录里的「门轴销尚未纳入」「轴销座、」这类措辞就不再成立。
  // 这里按**结论**重写该条备注（不动 catalog/parts.json——改它会让全库 assetHash 失效，
  // 这是 2026-11-03 实测过的：AS-03/AS-04 会立刻报 asset-lock-hash-mismatch）。
  //
  // 只删「销/孔未纳入」这一类子句，其余局限（把手/面板浮雕、倒角/底部内腔…）原样保留，
  // 避免把未覆盖项一起抹掉。
  const stripPinClause = (text) => String(text)
    .replace(/门轴销尚未纳入；?/g, '')
    .replace(/轴销座、/g, '')
    .replace(/^；|；$/g, '')
    .trim();

  const incompleteCollision = good.filter(({ def }) => def.boxesIncomplete === true);
  if (incompleteCollision.length) {
    const ids = incompleteCollision.map(({ p }) => p.id);
    const details = [...new Set(incompleteCollision.map(({ p, def }) => {
      const base = def.boxesLimitations || '碰撞代理尚未完整覆盖实体';
      if (!ifaceCovered.has(p.id)) return base;
      const mine = doorFindings.filter((f) => f.doorId === p.id || f.frameId === p.id);
      const isDoor = mine.some((f) => f.doorId === p.id);
      const verdict = (f) => (f.reason === 'axial-mismatch' ? '安装不合法' : f.state === 'empty' ? '残余空' : f.state === 'volume' ? '判为穿透' : '未判定');
      const detail = mine
        .map((f) => `第${Number.isInteger(f.pinIndex) ? f.pinIndex + 1 : '?'}处${verdict(f)}${f.radial !== undefined ? `（径向 ${f.radial} 格）` : ''}`)
        .join('、');
      const rest = stripPinClause(base) || '（目录未列其余局限）';
      const who = isDoor ? '本门销' : `与 ${[...new Set(mine.map((f) => f.doorId).filter(Boolean))].join('/')} 配对的销座`;
      return `销/孔已按接口区判定：${who} ${detail}；其余局限仍有效（${rest}）`;
    }))];
    W('collision-incomplete', `${ids.length} 个零件的碰撞校验尚不完整（${ids.slice(0, 8).join(', ')}）：${details.join('；')}。未报穿模不代表完整实体或开合净空已验收。`, ids);
  }

  // 门接口结论本身也要落进 validate（注入 doorReport 时才出现）：
  //   volume    → error，逐门/框/销指出；
  //   undecided → warning，文案写明「不得视为通过」（证据不足不是通过）。
  if (doorFindings.length) {
    const volume = doorFindings.filter((f) => f.state === 'volume');
    for (const f of volume) {
      const where = `${f.doorId || '(门)'}↔${f.frameId || '(框)'} 第 ${Number.isInteger(f.pinIndex) ? f.pinIndex + 1 : '?'} 处销`;
      let why = f.reason ? `${f.reason}${f.radial !== undefined ? `（径向偏差 ${f.radial} 格）` : ''}` : (f.witness?.kind || '实体侵入');
      if (f.reason === 'axial-mismatch') {
        const { pin, hole } = f.witness || {};
        why = [pin?.y0, pin?.y1, hole?.y0, hole?.y1].every(Number.isFinite)
          ? `axial-mismatch（销轴向区间 [${pin.y0}, ${pin.y1}] 片，孔深区间 [${hole.y0}, ${hole.y1}] 片）`
          : 'axial-mismatch（销超出孔深）';
      }
      const verdict = f.reason === 'axial-mismatch' ? '轴向安装不合法' : '接口区残余非空';
      E('door-interface', `${where}：${verdict}——${why}`, [f.doorId, f.frameId].filter(Boolean));
    }
    const undecided = doorFindings.filter((f) => f.state === 'undecided');
    if (undecided.length) {
      const list = undecided.slice(0, 4).map((f) => `${f.doorId || '(门)'}↔${f.frameId || '(框)'}（${f.reason || '未判定'}）`);
      W('door-interface-undecided', `${undecided.length} 处门销接口证据不足、未判定：${list.join('、')}${undecided.length > 4 ? ' 等' : ''}。**未判定不得视为通过**。`, [...new Set(undecided.flatMap((f) => [f.doorId, f.frameId]).filter(Boolean))]);
    }
  }
  // CP-02：连接器表提前构建（两个 O(n²) 循环共用）；每件按自身连接器外悬算外扩 AABB，
  // 用栅格裁剪出「可能穿模/可能连接」的候选对。near[i] 升序 → 幸存 (i,j) 遍历顺序与
  // 朴素双重循环一致，错误与连接的落盘顺序不变（行为保持，见 tools/perf-cp02.mjs 指纹对账）。
  const connMap = new Map();
  for (const { p, def } of good) {
    try { connMap.set(p.id, partConnectors(p, def)); }
    catch (e) { connMap.set(p.id, { studs: [], receptors: [] }); }
  }
  const obbToBox = (obb) => {
    const ex = Math.abs(obb.axes[0][0]) * obb.h[0] + Math.abs(obb.axes[1][0]) * obb.h[1] + Math.abs(obb.axes[2][0]) * obb.h[2];
    const ey = Math.abs(obb.axes[0][1]) * obb.h[0] + Math.abs(obb.axes[1][1]) * obb.h[1] + Math.abs(obb.axes[2][1]) * obb.h[2];
    const ez = Math.abs(obb.axes[0][2]) * obb.h[0] + Math.abs(obb.axes[1][2]) * obb.h[1] + Math.abs(obb.axes[2][2]) * obb.h[2];
    return {
      x0: obb.c[0] - ex, x1: obb.c[0] + ex,
      y0: (obb.c[1] - ey) / PLATE, y1: (obb.c[1] + ey) / PLATE,
      z0: obb.c[2] - ez, z1: obb.c[2] + ez,
    };
  };
  const near = nearPairCandidates(good.map(({ p, def }) => {
    const rawBoxes = boxesMap.get(p.id);
    const baseConn = connMap.get(p.id);
    const mRest = partToRestMech.get(p.id);
    if (!mRest || !Array.isArray(rawBoxes) || !rawBoxes.length) {
      return partAabbWithMargin(p, def, baseConn, rawBoxes);
    }
    const restBoxes = _restObbs(rawBoxes, mRest).map(obbToBox);
    const rConn = _restConnectors(baseConn, mRest);
    const mergedConn = (baseConn && rConn) ? {
      studs: [...(baseConn.studs || []), ...(rConn.studs || [])],
      receptors: [...(baseConn.receptors || []), ...(rConn.receptors || [])],
    } : baseConn;
    return partAabbWithMargin(p, def, mergedConn, [...rawBoxes, ...restBoxes]);
  }));
  for (let i = 0; i < good.length; i++) {
    const a = good[i].p;
    const aDef = a.def ?? cat.parts[a.part];
    for (const j of near[i]) {
      const b = good[j].p;
      const bDef = cat.parts[b.part];
      const mA = partToRestMech.get(a.id);
      const mB = partToRestMech.get(b.id);
      const declared = pairDeclared(a.id, b.id);
      if (mA || mB) {
        if (mA && mB && mA === mB) {
          const hit = partsCollide(a, aDef, boxesMap.get(a.id), b, bDef, boxesMap.get(b.id), { connA: connMap.get(a.id), connB: connMap.get(b.id) });
          if (hit && !declared) E('overlap', `${a.id} 与 ${b.id} 在格子 [${hit[0]}, ${hit[1]}, ${hit[2]}] 重叠（3D 穿模）`, [a.id, b.id]);
          else if (hit) declaredHits.push({ a: a.id, b: b.id, at: hit });
          continue;
        }
        // 两个坐标系必须一致：盒与连接器都按同一份 restAngle 搬到静态角。
        // 旧实现只搬盒子，连接器留在装配态 —— 一边旋转一边不旋转，静态扣合校验与
        // 碰撞盒永远在两个不同姿态上，结论必然互相矛盾（见 _restObbs / _restConnectors）。
        const boxesA = boxesMap.get(a.id);
        const boxesB = boxesMap.get(b.id);
        const obbsA = _restObbs(boxesA, mA);
        const obbsB = _restObbs(boxesB, mB);
        let hit = false;
        let connected = false;
        try {
          connected = partsConnected(
            a, aDef, b, bDef,
            _restConnectors(connMap.get(a.id), mA),
            _restConnectors(connMap.get(b.id), mB)
          );
        } catch {}
        const m = mA || mB;
        const pv = (m && Array.isArray(m.pivot)) ? _metric3(m.pivot) : null;
        const boxDistToPivot = (box) => {
          if (!pv || !box) return Infinity;
          const cx = Math.max(box.x0, Math.min(box.x1, pv[0]));
          const cy = Math.max(box.y0 * PLATE, Math.min(box.y1 * PLATE, pv[1]));
          const cz = Math.max(box.z0, Math.min(box.z1, pv[2]));
          return Math.hypot(cx - pv[0], cy - pv[1], cz - pv[2]);
        };
        const isHingeBox = (box) => boxDistToPivot(box) <= 0.65;
        for (let ia = 0; ia < obbsA.length; ia++) {
          for (let ib = 0; ib < obbsB.length; ib++) {
            if (_obbHit(obbsA[ia], obbsB[ib])) {
              const hA = isHingeBox(boxesA[ia]);
              const hB = isHingeBox(boxesB[ib]);
              if (connected && hA && hB) continue;
              hit = true;
              break;
            }
          }
          if (hit) break;
        }
        if (hit && !declared) E('overlap', `${a.id} 与 ${b.id} 在静态开合角下发生 3D 穿模`, [a.id, b.id]);
        continue;
      }
      // 快速跳过：两个都是「标准整数格水平实心件」时，整格占用检查（上一步）已经覆盖，
      // 不必再做 3D 盒检查。但只要**任一方**的实体口径与整格占用表不一致，这条捷径就是假阴性后门：
      //   · 带 boxes 多盒分解的凹形件（卫星锅 / 底盘座舱槽 / 轮拱）——occ 里「空腔格有格无料」，跳过它；
      //   · bracket —— occ 只覆盖底座那 1 片，竖向臂（外挑 0.2 格）不在 occ 里，跳过它就等于
      //     「垂壁穿砖 100% 漏检」（99780/99781/36840 的真实漏洞，见 needsExactBoxCheck）；
      //   · arch / slope / islope / cslope / corner —— occ 记满格，拱洞与斜面下方是空的，
      //     整格判会误报（拱门下放件）同时又漏报（斜面掏空处）。
      // 判据统一走 needsExactBoxCheck()：`def.boxes` 数组、hollow、以及上述 kind。
      if ((!a.up || a.up === '+y') && (!b.up || b.up === '+y') && a.at.every(Number.isInteger) && b.at.every(Number.isInteger) && !a.snot && !b.snot
        && !aDef?.offGrid && !bDef?.offGrid && !needsExactBoxCheck(aDef) && !needsExactBoxCheck(bDef)) continue;
      const hit = partsCollide(a, aDef, boxesMap.get(a.id), b, bDef, boxesMap.get(b.id), { connA: connMap.get(a.id), connB: connMap.get(b.id) });
      if (hit && !declared) E('overlap', `${a.id} 与 ${b.id} 在格子 [${hit[0]}, ${hit[1]}, ${hit[2]}] 重叠（3D 穿模）`, [a.id, b.id]);
      else if (hit) declaredHits.push({ a: a.id, b: b.id, at: hit });
    }
  }
  // 去重重叠报告
  const seen = new Set();
  for (let i = errors.length - 1; i >= 0; i--) if (errors[i].code === 'overlap') {
    const k = errors[i].parts.slice().sort().join('|'); if (seen.has(k)) errors.splice(i, 1); else seen.add(k);
  }

  // 凸点连接图（标准 +y 网格凸点 + 3D 物理连接器匹配 + mount 显式挂载）
  // 网格凸点登记：**优先使用连接器实测的顶凸点世界层**。
  // 【2026-11-07 连接层统一】移除历史遗留的「整数网格快径」（studs + antiCellKeys + footprint 兜底）：
  //   1) 旧快径在零件仅有非整层凸点（如 28324 底盘 ly=0.5/1.5/2.5）或 studCells:[] 时，
  //      因 measuredStudCells 为空而回退到 topLayer(p,def)=at[1]+def.h 伪造整片顶面假凸点；
  //   2) 旧快径对底孔坐标做 Math.round(pos - 0.5) 整格舍入，且不检查 r.dir === '+y'，
  //      会把半格错位（滑溜）、侧向反孔或 dish/cone 中心受体误粘到整格凸点上，造成 validate 与
  //      actions-v1/state.js (partsConnected) 的连通结论分裂（见 test/engine-connection-guards.test.mjs）。
  //   现在统一由下方 CP-02 邻近对 + partsConnected（含静态开合角 restConn 同步）作为唯一物理连接判据。
  const adj = new Map(good.map(({ p }) => [p.id, new Set()]));
  const link = (a, b) => { if (adj.has(a) && adj.has(b)) { adj.get(a).add(b); adj.get(b).add(a); } };
  // 刚性邻接：只保留**锁定相对位姿**的连接。
  //
  // 为什么需要和 adj 分开：adj 是「扣合图」，里面既有锁死的（凸点↔底孔、mount），也有**转动副**
  // （bar↔clip、pin↔hole、pin↔axle、轮胎↔轮毂、门扇↔门框铰接）。转动副上的两件可以相对转动，
  // 它们不是同一个刚体。mechanisms[].groups 声明的是「哪几件属于同一个刚体」，所以必须基于刚性边
  // 求分量——否则「靠销孔相连的两片同轴铰链叶」会被强行并成一个分量，合法结构反而被判错。
  const rigidAdj = new Map(good.map(({ p }) => [p.id, new Set()]));
  const rigidLink = (a, b) => { if (rigidAdj.has(a) && rigidAdj.has(b)) { rigidAdj.get(a).add(b); rigidAdj.get(b).add(a); } };
  // 纯卡扣（凸点 ↔ 底孔）才算锁死；其余连接器种类一律按可动处理
  const rigidPair = (a, defA, b, defB) => {
    const ca = connMap.get(a.id), cb = connMap.get(b.id);
    if (!ca || !cb) return false;
    const studKinds = new Set(['top', 'side']);
    const one = (x, y) => x.studs.some((s) => studKinds.has(s.kind) && y.receptors.some((r) => r.kind === 'antistud' && connectorPairMatches(s, r)));
    return one(ca, cb) || one(cb, ca);
  };
  // 3D 连接器自动物理匹配（凸点对底孔、把柄对夹子、销对销孔）——connMap 已在上方构建
  //
  // 顺带统计 **每对零件的平动锁死离合器数**：一对件之间可能只有 1 颗凸点（转动副，抗弯≈0），
  // 也可能有 2 颗以上（锁死方向）。cantilever-single-stud 必须按「配对颗数」判，
  // 只数邻接边会把「两颗凸点扣同一对件」误算成两条独立连接。
  // 口径（lockingClutchStats，唯一实现）：人仔榫↔榫眼与凸点↔底孔同为平动锁死紧配合，
  // 一并计入 lockN（否则站立人仔的髋部双榫——实物上最结实的接合之一——被误判成
  // 「0 颗凸点的无锁止转动副」而报 cantilever-single-stud，见 docs/minifig-audit-fix.md）。
  // adj/rigidLink 的判定仍用旧口径 antistudPairs（minifig 榫保留自转自由度，不是刚性边）。
  const studPairCount = new Map();
  const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  // 静态姿态一致（C3）：带 restAngle 的零件，其**连接器也要搬到静态角**再做扣合判定。
  // 旧实现只把碰撞盒转过去、连接器留在装配态 —— 同一个零件在两个不同姿态上被判了两次，
  // 结论必然互相矛盾（盒子已分开，但仍被算作「扣在原来那颗凸点上」，于是支撑图与实际几何不符）。
  // 无 restAngle 的零件（绝大多数）行为完全不变：_restConnectors 原样返回。
  const restConn = (id, conn) => _restConnectors(conn, partToRestMech.get(id));
  for (let i = 0; i < good.length; i++) {
    const a = good[i];
    for (const j of near[i]) {
      const b = good[j];
      const ca0 = connMap.get(a.p.id), cb0 = connMap.get(b.p.id);
      if (!ca0 || !cb0) continue;
      const mA = partToRestMech.get(a.p.id), mB = partToRestMech.get(b.p.id);
      const touchRest = mA || mB;   // 任一方在静态开合姿态 → 两边都按静态角对齐后再比
      const ca = touchRest ? restConn(a.p.id, ca0) : ca0;
      const cb = touchRest ? restConn(b.p.id, cb0) : cb0;
      const { antistudPairs: n, lockingClutches: lockN } = lockingClutchStats(ca, cb);
      if (lockN) studPairCount.set(pairKey(a.p.id, b.p.id), (studPairCount.get(pairKey(a.p.id, b.p.id)) || 0) + lockN);
      if (adj.get(a.p.id).has(b.p.id)) continue;
      if (n > 0 || partsConnected(a.p, a.def, b.p, b.def, ca, cb)) {
        link(a.p.id, b.p.id);
        if (n > 0) rigidLink(a.p.id, b.p.id);
      }
    }
  }
  // —— 模块级子组件（modules[].subassembly）的真实连接校验 ——
  // 【2026-11-01 连接层修复 C4】旧实现只校验「声明存在 + attach 顺序」：part 级 subassembly 有完整
  // 几何校验（subassembly-anchor / subassembly-disconnected），但 modules[].subassembly
  // （cottage roof、mecha head 这种「先拼好再整体装上」）一条几何校验都没有。于是：
  //   · 屋顶整体偏出墙体 → 只被 floating 兜住（attach 本身一条不报）；
  //   · 子组件若落在最底层 → 连 floating 都没有，3 个连通分量照样 ok:true；
  //   · 子组件内部裂成两块 → 图纸「先拼好」这个前提直接不成立，仍然全绿。
  // 现在补三条：①组内必须是单一刚体；②组外必须有 ≥1 条真实连接边；③该边的外侧零件必须在装配步之前就位。
  for (const sub of plan.subs.values()) {
    const inside = new Set();
    for (const { p } of good) if (plan.partSub.get(p.id) === sub.id) inside.add(p.id);
    if (!inside.size) continue;
    const tag = sub.label || sub.id;
    // ① 组内单一刚体
    const first = inside.values().next().value;
    const comp = new Set([first]); const q = [first];
    while (q.length) { const cur = q.pop(); for (const nb of adj.get(cur) || []) if (inside.has(nb) && !comp.has(nb)) { comp.add(nb); q.push(nb); } }
    const loose = [...inside].filter((id) => !comp.has(id));
    if (loose.length) {
      W('sub-not-rigid', `子组件 ${sub.id}（${tag}）：${loose.length} 个零件与组内其余零件没有真实扣合（${loose.slice(0, 6).join(', ')}）——「先拼好再整体装上」不成立`, loose);
    }
    // ②③ 跨边界真实连接 + 装配时序
    const cross = [];
    for (const id of inside) for (const nb of adj.get(id) || []) if (!inside.has(nb)) cross.push([id, nb]);
    if (!cross.length) {
      E('sub-attach-disconnected', `子组件 ${sub.id}（${tag}）：与主体之间没有任何真实连接（凸点/夹口/销/铰接一条都没有）——第 ${sub.attachStep} 步装不上`, [...inside]);
      continue;
    }
    const early = cross.filter(([, outside]) => (byId.get(outside)?.step ?? Infinity) < sub.attachStep);
    if (!early.length) {
      const outsideIds = [...new Set(cross.map(([, o]) => o))];
      E('sub-attach-order', `子组件 ${sub.id}（${tag}）：仅有的 ${cross.length} 条连接都挂在第 ${sub.attachStep} 步之后才放的零件上（${outsideIds.slice(0, 6).join(', ')}）——装配时无处可扣`, outsideIds);
    }
  }

  /**
   * 非法连接（cavity-friction 等）：显式声明「这两件在实物上确实靠空腔摩擦/夹持连在一起，
   * 但目录里不存在对应的连接器类型」。
   *
   * 为什么要这个口子：玩家的真实技法里有相当一部分不经过凸点/底孔/夹口/轴孔，而是把一件的实体
   * 塞进另一件的底部空腔或内壁之间。这类装配此前只有两个下场 —— 被判穿模（实心 AABB，已由
   * partBoxes 的 opt-in hollow 解决几何那一半），或被判「与 mount 指定的父件没有真实物理连接」。
   * 后者是**连接语义**问题，几何修不了，只能在模型层显式声明。
   *
   * 语义（刻意保守）：
   *   · 只在模型显式声明 model.illegalLinks 时生效；不声明时，本段之前的行为逐字节不变。
   *   · 计入**支撑图**（否则会被判悬空），但**不进**连接器邻接 adj（不产生假的凸点匹配，
   *     不会让 partsConnected 认为它们扣上了）。
   *   · 穿模判定不受影响：实体仍然由 partBoxes 负责，hollow 之外照旧判。
   *   · 每条都发 WARNING，让它始终在报告里可见 —— 「能通过」不等于「被当成正常连接」。
   */
  const ILLEGAL_LINK_KINDS = new Set(['cavity-friction', 'illegal-clutch', 'bar-in-hole']);
  const illegalPairs = new Set();
  const illegalPairKey = (a, b) => (String(a) < String(b) ? a + '|' + b : b + '|' + a);
  if (model.illegalLinks !== undefined) {
    if (!Array.isArray(model.illegalLinks)) E('illegal-links', 'illegalLinks 必须是数组');
    else for (const [n, l] of model.illegalLinks.entries()) {
      const tag = l && l.a && l.b ? l.a + '×' + l.b : '#' + n;
      if (!l || typeof l !== 'object') { E('illegal-links', 'illegalLinks 第 ' + n + ' 条不是对象'); continue; }
      if (!l.a || !l.b) { E('illegal-links', tag + '：需要 a 与 b 两个零件 id'); continue; }
      if (l.a === l.b) { E('illegal-links', tag + '：不能把自己连到自己'); continue; }
      if (!byId.has(l.a) || !byId.has(l.b)) { E('illegal-links', tag + '：引用了不存在的零件'); continue; }
      if (!ILLEGAL_LINK_KINDS.has(l.kind)) { E('illegal-links', tag + '：kind 只能是 ' + [...ILLEGAL_LINK_KINDS].join(' / ')); continue; }
      //
      // ⚠ 几何邻近性是**必需**前置，不是可选优化。
      // 独立审查（audit/independent-review-r2-20261031/REVIEW.md 漏洞反例 2）证明：
      // 只校验 id 与 kind 时，一个悬空在 (100,50,100) 的散件只要补一行
      //   illegalLinks: [{ a:'p1', b:'b1', kind:'cavity-friction' }]
      // 就能让 floating 与 mount-disconnected 全部哑火，模型直接 ok:true。
      // 那不是「承认一种非法连接」，而是「把任何坏模型洗白」的通道。
      //
      // 判据：两件的实体包围盒必须在**三个轴上都贴住或相交**（间距 ≤ ILLEGAL_LINK_TOL）。
      // 贴住（间距 0）是非法连接的典型形态：空腔摩擦、侧壁夹持，都不产生标准连接器。
      // 悬空在几十格以外的一对，物理上不可能有任何摩擦/夹持，必须继续报错。
      const ILLEGAL_LINK_TOL = { xz: 0.05, y: 0.05 };
      let boxesA, boxesB;
      try {
        boxesA = partBoxes(byId.get(l.a), cat.parts[byId.get(l.a).part]);
        boxesB = partBoxes(byId.get(l.b), cat.parts[byId.get(l.b).part]);
      } catch {
        E('illegal-links', tag + '：无法计算包围盒（零件定义不完整），不能据此声明非法连接');
        continue;
      }
      if (!boxesA.length || !boxesB.length) {
        E('illegal-links', tag + '：其中一件 occupies:false（无实体盒），声明非法连接没有物理基础');
        continue;
      }
      let near = false, best = Infinity;
      for (const a of boxesA) for (const b of boxesB) {
        const sx2 = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
        const sy2 = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
        const sz2 = Math.max(0, a.z0 - b.z1, b.z0 - a.z1);
        const gap = Math.max(sx2, sy2, sz2);
        best = Math.min(best, gap);
        if (sx2 <= ILLEGAL_LINK_TOL.xz && sy2 <= ILLEGAL_LINK_TOL.y && sz2 <= ILLEGAL_LINK_TOL.xz) near = true;
      }
      if (!near) {
        E('illegal-link-not-adjacent', tag + '：两件相距 ' + best.toFixed(2) + ' 格，物理上不可能发生摩擦/夹持 —— 非法连接声明只允许用于**贴住或相交**的一对');
        continue;
      }
      illegalPairs.add(illegalPairKey(l.a, l.b));
      W('illegal-link', tag + '：非法连接（' + l.kind + '）—— 实物可行，但无标准连接器支撑；图纸与 BOM 需人工确认');
    }
  }

  for (const { p, def } of good) if (p.mount) {
    if (!byId.has(p.mount)) E('mount', `${p.id}：mount 指向不存在的零件 ${p.mount}`, [p.id]);
    else if (def.kind === 'door') {
      const parentP = byId.get(p.mount), parentDef = cat.parts[parentP?.part];
      if (doorHingeMatches(p, def, parentP, parentDef)) link(p.id, p.mount);
      else E('mount-disconnected', `${p.id}：门扇与门框 ${p.mount} 未能正确铰接对位（坐标或朝向错位）`, [p.id, p.mount]);
    }
    else if (!adj.get(p.id).has(p.mount) && !illegalPairs.has(illegalPairKey(p.id, p.mount))) E('mount-disconnected', `${p.id}：与 mount 指定的父零件 ${p.mount} 之间没有真实物理连接（凸点未对准底孔或夹口未对准把柄）`, [p.id, p.mount]);
  }
  for (const { p, def } of good) if (def.kind === 'door' && !p.mount) W('door-mount', `${p.id}：门需要用 mount 指明安装在哪个门框上`, [p.id]);

  // —— 子组件刚体挂装（builder.addAssembly 写入的 subassembly / subassemblyAnchor）——
  // 语义：同一 subassembly 组内的零件是一个刚体；组内连接已在 addAssembly 时逐件用 snapPart 语义核对。
  // 校验三件事：
  //   ① 锚点唯一且属于组内；② 锚点真实连到组外（否则整组悬空）；
  //   ③ 组内必须形成连通刚体——除锚点外每件都要通过真实连接（或其自身 snap.on）连到组内其他件。
  // 第 ③ 条是 EN-01 的核心：只声明 subassembly 字段不能产生连接边。历史实现在这里直接把
  // 组员与锚点连起来（supportAdj 加边），把「远处散件声明进子组件」也当成已支撑；现在改为
  // 先算组内真实连通分量，非连通成员逐一报错，并且不为其伪造支撑边。
  const supportAdj = new Map([...adj].map(([id, set]) => [id, new Set(set)]));
  // 非法连接计入**支撑图**（否则会被判「没有连到底座（悬空）」），但不进 adj：
  // 它们不该被当成可扣合的凸点关系，partsConnected 仍然返回 false。
  for (const key of illegalPairs) {
    const [x, y] = key.split('|');
    if (supportAdj.has(x) && supportAdj.has(y)) { supportAdj.get(x).add(y); supportAdj.get(y).add(x); }
  }
  const groups = new Map();
  for (const { p } of good) if (typeof p.subassembly === 'string' && p.subassembly) {
    if (!groups.has(p.subassembly)) groups.set(p.subassembly, []);
    groups.get(p.subassembly).push(p);
  }
  for (const [gid, members] of groups) {
    const ids = members.map((p) => p.id);
    const anchors = [...new Set(members.map((p) => p.subassemblyAnchor).filter(Boolean))];
    if (anchors.length !== 1 || !byId.has(anchors[0]) || !ids.includes(anchors[0])) {
      E('subassembly-anchor', `子组件 ${gid}：subassemblyAnchor 必须唯一且指向组内零件（收到 ${JSON.stringify(anchors)}）`, ids);
      continue;
    }
    const anchor = anchors[0];
    const memberSet = new Set(ids);
    const outside = [...adj.get(anchor)].filter((x) => !memberSet.has(x));
    if (!outside.length) E('subassembly-anchor', `子组件 ${gid} 的锚点零件 ${anchor} 没有连到组外任何零件（整组悬空）`, [anchor]);

    // 组内真实连通性：只用真实连接图 adj（凸点/夹口/销/轮）+ 零件自身的 snap.on（若是组内件）
    const insideAdj = new Map(ids.map((id) => [id, new Set()]));
    for (const id of ids) {
      for (const nb of adj.get(id) || []) if (memberSet.has(nb)) insideAdj.get(id).add(nb);
      const p = byId.get(id);
      // snap.on 组内引用也是一条真实的「由上件定位到此件」的证据（add 时已用 snapPart 校验过扣合）
      if (p?.snap?.on && memberSet.has(p.snap.on)) { insideAdj.get(id).add(p.snap.on); insideAdj.get(p.snap.on).add(id); }
      // mount 指向组内件同理
      if (p?.mount && memberSet.has(p.mount)) { insideAdj.get(id).add(p.mount); insideAdj.get(p.mount).add(id); }
    }
    const seen = new Set([anchor]);
    const q = [anchor];
    while (q.length) {
      const cur = q.pop();
      for (const nb of insideAdj.get(cur) || []) if (!seen.has(nb)) { seen.add(nb); q.push(nb); }
    }
    const detached = ids.filter((id) => !seen.has(id));
    if (detached.length) {
      E('subassembly-disconnected', `子组件 ${gid}：${detached.length} 个零件与其他成员没有真实物理连接，不能作为单一刚体（声明 subassembly 不会产生连接边）：${detached.slice(0, 10).join(', ')}${detached.length > 10 ? ' …' : ''}`, detached);
      // 不为断开成员伪造支撑边；它们若真悬空，会由下面的 floating 检查独立报出
      for (const id of ids) if (seen.has(id) && id !== anchor) { supportAdj.get(anchor).add(id); supportAdj.get(id).add(anchor); }
      continue;
    }
    for (const id of ids) if (id !== anchor) {
      supportAdj.get(anchor).add(id); supportAdj.get(id).add(anchor);
    }
  }

  // —— 重力搁置（restSupports，opt-in）——
  //
  // 独立实现见 src/core/rest-support.js。这里只做三件事：
  //   ① 把已算好的引擎数据（多盒 / 连接器 / 扣合图 / 零穿模 / 凸点侵入原语）注入纯函数；
  //   ② 把「承重方已由地面或更早合法结构支撑」的判定做成**不带任何 rest 边**的
  //      baseAdj 可达性（rest 边之间不得互相洗白，见 rest-support.js:isBearerGrounded）；
  //   ③ 只把「可证明稳定」的边加进 supportAdj，并把 info/stats 透出。
  // 关键分流：restSupports 的边**绝不进** adj / rigidAdj / studPairCount；
  // partsConnected / 悬臂审计 / 机构刚性图看到的一行不变。未声明时整段跳过。
  let restOutcome = null;
  if (model.restSupports !== undefined) {
    // 基准面口径与下方 reach() 完全一致（见 3620+ 的 rawGround/rawTop/flip/ground）。
    // 这里就地算一份，避免依赖下方才声明的 `ground`（TDZ）。
    const restRawGround = good.length ? Math.min(...good.map(({ p }) => p.at[1])) : 0;
    const restRawTop = good.length ? Math.max(...good.map(({ p }) => p.at[1])) : 0;
    const restFlip = model.flip === true || model.meta?.flip === true;
    const restGround = restFlip ? restRawTop : restRawGround;
    // 承重方接地判定：只用「真实扣合图 adj + illegalLinks 边」在 step ≤ atStep 的子图里
    // 从地面泛洪。刻意**不**包含任何 rest 边：A 托 B、B 托 A 的悬空环因此谁都洗不白。
    // 与下方 reach() 同口径（基准面 ground、负层倒装兼容）。
    const isBearerGrounded = (onId, atStep) => {
      const allowed = (id) => {
        const p = byId.get(id);
        return !!p && p.step <= atStep;
      };
      if (!allowed(onId)) return false;
      const seeds = [];
      for (const { p } of good) {
        if (allowed(p.id) && (p.at[1] === restGround || (restGround < 0 && p.at[1] === 0) || groundOutcome.validIds.has(p.id))) seeds.push(p.id);
      }
      const ok = new Set(seeds), q = [...seeds];
      while (q.length) {
        const a = q.pop();
        for (const b of supportAdj.get(a) || []) {
          if (!ok.has(b) && allowed(b)) { ok.add(b); q.push(b); }
        }
      }
      return ok.has(onId);
    };
    restOutcome = applyRestSupports({
      declarations: model.restSupports,
      boxOf: (id) => boxesMap.get(id) || [],
      defOf: (id) => cat.parts[byId.get(id)?.part],
      partOf: (id) => byId.get(id),
      connMap,
      adj,
      isBearerGrounded,
      boxesCollide,
      studIntrusionFindings,
    });
    // 生效边只进 supportAdj（有向语义在 rest-support.js 已验；图本身是无向 BFS 用）
    for (const e of restOutcome.edges) {
      if (supportAdj.has(e.part) && supportAdj.has(e.on)) {
        supportAdj.get(e.part).add(e.on);
        supportAdj.get(e.on).add(e.part);
      }
    }
    // 全部错误 / 信息可定位：每条都带 declaration、planeY、patch、com、supportHull、
    // componentIds 等几何量。rest-support 与 uncertain 明确标「搁置（非扣合/非刚性）」。
    for (const e of restOutcome.errors) errors.push(e);
    for (const w of restOutcome.warnings) warnings.push(w);
    for (const i of restOutcome.info) info.push(i);
  }
  for (const id of poseFractional) {
    const entry = good.find(({ p }) => p.id === id);
    if (!entry) continue;
    const parentId = entry.p.snap?.on;
    if (!parentId || !adj.get(id)?.has(parentId)) {
      if (!entry.p.at.every((v) => Number.isInteger(v))) {
        E('at', `${id}：at 必须是 3 个整数 [x, 层, z]（姿势链零件未与 snap.on="${parentId ?? ''}" 形成真实连接器扣合）`, [id]);
      }
    }
  }
  // 多高度凸点：小数层零件必须真的扣在「非整数高度顶凸点」上，否则退回 at 错误（防手写小数坐标蒙混过关）
  for (const id of looseAt) {
    const entry = good.find(({ p }) => p.id === id);
    if (!entry) continue;
    const mine = connMap.get(id);
    const at = (mine?.studs || []).concat(mine?.receptors || []);
    let ok = false;
    for (const nid of adj.get(id)) {
      const oConn = connMap.get(nid);
      if (!oConn) continue;
      const theirs = (oConn.studs || []).concat(oConn.receptors || []);
      // 合法条件：本件与邻居有一对连接器重合，且该重合点位于「非整数层」（内腔凸点 ly=0.5/1.5、
      // 或人仔颈柱高度 5.5 片等）——也就是说小数层确实是被这个非整数高度的接口顶上来的。
      const hit = at.some((c) => theirs.some((d) =>
        Math.abs(c.pos[0] - d.pos[0]) <= 0.08 && Math.abs(c.pos[1] - d.pos[1]) <= 0.2 && Math.abs(c.pos[2] - d.pos[2]) <= 0.08
        && Math.abs(c.pos[1] * 4 - Math.round(c.pos[1] * 4)) < 1e-6 && Math.abs(c.pos[1] - Math.round(c.pos[1])) > 1e-6));
      if (hit) { ok = true; break; }
    }
    if (!ok) E('at', `${id}：at 必须是 3 个整数 [x, 层, z]（小数层只有扣在非整数高度的内腔凸点上才合法）`, [id]);
  }

  const rawGround = good.length ? Math.min(...good.map(({ p }) => p.at[1])) : 0;
  const rawTop = good.length ? Math.max(...good.map(({ p }) => p.at[1])) : 0;
  // 翻面搭建（flip）最小可行方案：
  //  ① 负层（at[1] < 0）是合法的「底部倒装」——不报 ground 提示；支撑链仍按最底层向上推导，
  //     因此 step 1..3 的倒装件必须最终接到同一支撑链上（validate 的 floating / step-order 照常判定）。
  //  ② 底盘整体翻面作业（模型 y 反转）时，在模型顶层声明 flip: true（或 meta.flip: true）：
  //     支撑基准面改为最上层（施工时朝上的那一面是翻转后的底盘），无需改写任何零件坐标。
  const flip = model.flip === true || model.meta?.flip === true;
  const ground = flip ? rawTop : rawGround;
  if (good.length && !flip && rawGround > 0) W('ground', `最低零件在第 ${rawGround} 层，建议从第 0 层开始`);

  // —— 结构与接缝审计（opt-in：opts.seamAudit === true）——
  //
  // 为什么默认关闭（不是偷懒，是硬约束）：
  //   · test/core.test.mjs:194 对合成基准模型断言 `deepEqual(warnings, [])`；
  //   · test/core.test.mjs:746 对 cottage 断言 warnings **恰好等于** [['collision-incomplete', ['p017','p062']]]。
  // 任何默认开启的新 warning code 都会打破这两处，而这两处断言本身是有价值的回归门禁
  // （它们钉住「既有合法模型不被新增检查打扰」）。所以新检查走显式开关：
  //   validate(model, cat, { seamAudit: true })  或 CLI `--seam-audit`。
  // 真实缺陷不会因此被掩盖——需要结构审计的场合（重建新模型、验收）都应当显式开启。
  // 人仔/薄壳分量的重力不确定诊断计数（审计开了才赋值；stats 在下方组装，这里先暂存）
  let gravityUncertainCount = null;
  // 轮件接地（opt-in：opts.wheelGroundAudit === true）：
  //   · 只有真正落在同一水平面的轮胎才算地面支撑（防止「悬空 1 片的轮子撑大支撑多边形」）；
  //   · 支撑点用圆柱真实接地斑块，不用 AABB 四角（方角比真实圆多出 r·(√2−1)）；
  //   · 同时产出 wheel-noncoplanar / wheel-not-grounded 两条 warning。
  // 默认关闭：既有断言（core.test 的 deepEqual(warnings, [])、physics-audit 的逐码账目、
  // p17a 的零警告）建立在 legacy 轮件口径上，改默认会一次性打破它们。启用路径：
  //   validate(model, cat, { wheelGroundAudit: true })  或 CLI `--wheel-ground-audit`。
  //
  // 开关边界（刻意最小化惊讶）：
  //   · `wheelGroundAudit` 单独开启只产 wheel-* 两条 + stats.wheelGround（不连带 cantilever/gravity）；
  //   · 与 `seamAudit`/`gravityAudit` 同时开启时，重力判据自动切到 **exact 轮件口径**——
  //     否则「开 exact 接地审计但重力仍用 legacy 凸包」就是两套矛盾结论。
  // 轮件接地的计算放在结构审计块**外面**：它只依赖 boxesMap（所有路径都已算好），
  // 因此单独开这个旗标不会顺带触发 seam / cantilever / gravity 的其它 code。
  let wheelGround = null;
  let wheelGroundCounts = null;
  if (opts.wheelGroundAudit === true && good.length) {
    const nonWheelBottoms = good
      .filter(({ p, def }) => !def?.wheel)
      .map(({ p }) => (boxesMap.get(p.id) || []).reduce((m, b) => Math.min(m, b.y0), Infinity))
      .filter((v) => Number.isFinite(v));
    const chassisGroundY = nonWheelBottoms.length ? Math.min(...nonWheelBottoms) : null;
    wheelGround = wheelGroundFindings(
      good.filter(({ def }) => Boolean(def?.wheel)).map(({ p, def }) => ({ p, def })),
      chassisGroundY,
      { wheelCylinder, PLATE }
    );
    // 绝对地面平面 = wheelGroundFindings 里 min(车壳底面, 轮子最低接地高度)。
    //   车壳更低 → chassisDrags：轮子根本没挨着地，车壳先拖着走。
    //   轮子更高 → wheel-not-grounded：悬空。
    // 两条都指向「这颗轮子不是支撑」，不能进 gravity 的支撑凸包。
    const plane = wheelGround.groundY;
    for (const f of wheelGround.findings) {
      if (f.floating) {
        W('wheel-not-grounded', `${f.id}（${f.part}）的轮胎圆柱最低点 y=${f.contactY} 片，比地面 y=${plane} 片高出 ${f.deltaPlates} 片${f.chassisY !== null && f.chassisY < f.contactY - wheelGround.tol ? '（车壳/底盘底面更低，先着地）' : ''}：实物上这颗轮子悬空（整车会三点着地/晃动），不能算作地面支撑`, [f.id]);
      } else if (f.belowGround) {
        W('wheel-not-grounded', `${f.id}（${f.part}）的轮胎圆柱最低点 y=${f.contactY} 片，比地面 y=${plane} 片低 ${Math.abs(f.deltaPlates)} 片：轮胎沉进地面（或车壳被抬高），接地高度不自洽`, [f.id]);
      }
    }
    if (wheelGround.findings.length > 1 && !wheelGround.coplanar) {
      // 轮子之间的相对高度帐（车壳因素已剔除，只看轮胎自己）：
      // 「前轮比后轮高 1 片」是 L-03 那类真实缺陷的正解口径。
      W('wheel-noncoplanar', `轮胎接地高度不共面（跨度 ${wheelGround.maxSpread} 片，轮子自定停车面 y=${wheelGround.wheelPlane}）：${wheelGround.findings.map((f) => `${f.id}=${f.contactY}`).join(', ')}——正常停放时所有接地轮的最低点必须落在同一水平面（±${wheelGround.tol} 片）`, wheelGround.findings.map((f) => f.id));
    }
    wheelGroundCounts = {
      wheels: wheelGround.findings.length,
      grounded: wheelGround.groundedIds.length,
      floating: wheelGround.floatingIds.length,
      belowGround: wheelGround.belowIds.length,
      nested: wheelGround.nested.length,
      coplanar: wheelGround.coplanar,
      maxSpread: wheelGround.maxSpread,
      wheelPlane: wheelGround.wheelPlane,
      chassisY: wheelGround.chassisY,
      chassisDrags: wheelGround.chassisDrags,
    };
  }
  if ((opts.seamAudit === true || opts.gravityAudit === true) && good.length) {
    const entries = good.map(({ p }) => ({ id: p.id, up: p.up || '+y', box: unionBox(boxesMap.get(p.id)) })).filter((e) => e.box);
    const mechParts = new Set();
    for (const m of model.mechanisms || []) for (const pid of m.parts || []) mechParts.add(pid);
    const wheelIds = new Set(good.filter(({ def }) => Boolean(def?.wheel)).map(({ p }) => p.id));
    // 质量代理不可靠的零件：目录人仔连接器数据（kind === 'minifig' / minifig.*）标记的
    // 人仔/薄壳件。它们的盒体积质心被「目录摆放偏差 × 薄壳实心化计重」双重放大（实测
    // 误差 ~0.2 格，docs/minifig-audit-fix.md §2.3）——重力越界走不确定通道，不走断言。
    const unreliableProxyIds = new Set(
      good.filter(({ def }) => def?.kind === 'minifig' || def?.minifig != null).map(({ p }) => p.id)
    );
    // exact 轮件口径：地面平面取**非轮件**的最低实体面（车壳/底盘），轮件本身不定义地面。
    // 没有非轮件时退回全部件的最低点（纯轮组模型）。`wheelGround` 在上面已按
    // opts.wheelGroundAudit 算好；此处只把它接进结构审计（重力判据据此切 exact 口径）。
    const audit = auditStructure({
      entries, adj, studPairCount,
      groundY: Math.min(...entries.map((e) => e.box.y0)),
      boxesMap, mechParts, wheelIds, unreliableProxyIds, wheelGround,
    });
    if (opts.seamAudit === true) {
      let adjComp = null;
      if (audit.seamDisconnected.length) {
        adjComp = new Map();
        let cid = 0;
        for (const { p } of good) {
          if (adjComp.has(p.id)) continue;
          const q = [p.id];
          adjComp.set(p.id, cid);
          for (let qi = 0; qi < q.length; qi++) {
            for (const nb of adj.get(q[qi]) || []) if (!adjComp.has(nb)) { adjComp.set(nb, cid); q.push(nb); }
          }
          cid++;
        }
      }
      for (const f of audit.seamDisconnected) {
        const sameGlobal = adjComp && adjComp.get(f.a) === adjComp.get(f.b);
        const globalNote = sameGlobal
          ? '全局能连通，但那条路绕得远，接缝本身没有被扣住'
          : '且在全局扣合图中也互不连通（存在断开分量），接缝没有被扣住';
        warnings.push({
          code: 'seam-disconnected',
          msg: `${f.a} 与 ${f.b} 在 ${f.axis}=${f.k} 处只是侧面相贴：上下 ${SEAM_WINDOW} 片的局部扣合图里两者互不可达（${globalNote}）`,
          parts: [f.a, f.b],
          localPathHops: f.localPathHops ?? null,
        });
      }
      for (const f of audit.verticalThroughSeam) {
        W('vertical-through-seam', `${f.axis}=${f.k} 处存在 ${f.height} 片高（y ${f.y0}..${f.y1}）的竖直通缝：两侧都有零件紧贴，但整个高度带上没有任何零件横跨该平面，缝隙上下 1 片内也没有跨接件——这在实物上只是一面墙靠在另一面墙上`, f.parts && f.parts.length ? f.parts.slice(0, 12) : []);
      }
    }
    for (const f of audit.cantilever) {
      const jointDesc = f.jointKind === 'rotational-joint' ? '只靠无锁止转动副（0 颗凸点扣合）相连' : '只用 1 颗凸点相连';
      W('cantilever-single-stud', `${f.joint[0]}↔${f.joint[1]} ${jointDesc}，而外侧悬臂有 ${f.branch.length} 件（最长 ${f.span.toFixed(1)} 格）：单点/转动副不能抗弯，实物上会下垂或脱落`, f.branch);
    }
    for (const f of audit.gravityTopple || []) {
      W('gravity-topple', `3D 重心水平投影 [x=${f.com[0]}, z=${f.com[2]}]（高 y=${f.com[1]}）超出地基支撑多边形外侧 ${f.overhangDist} 格——模型在真实重力下会倾覆${f.proxyReliable === false ? '（该分量含人仔/薄壳件，越界已超过其质量代理误差上界 0.25 格）' : ''}`, f.parts && f.parts.length ? f.parts.slice(0, 12) : []);
    }
    // 人仔/薄壳分量的重力越界落在代理不确定带 (0, 0.25] 内：不断言倾覆，也**绝不静默当稳定**
    // （2026-11-08 独立评审修正：此前 ≤0.25 的越界连结构化结果都不返回，validate 输出与
    // 「质心安全在支撑内」完全同形）。显式写进 info 与 stats，使该带可追踪、可与真稳定区分。
    const gravityUncertain = audit.gravityUncertain || [];
    for (const f of gravityUncertain) {
      info.push({
        code: 'gravity-overhang-uncertain',
        msg: `${f.parts.join('、')} 分量含人仔/薄壳件，其质量代理（均匀盒体积 × 目录摆放）误差实测 ~0.2 格：质心水平投影 [x=${f.com[0]}, z=${f.com[2]}] 越界 ${f.overhangDist} 格，落在不确定带 (0, ${f.uncertainAbove}] 内——既不断言倾覆也不断言稳定，需按官方几何/真实质量人工复核`,
        parts: f.parts && f.parts.length ? f.parts.slice(0, 12) : [],
        com: f.com,
        overhangDist: f.overhangDist,
        resolution: f.resolution,
        uncertainAbove: f.uncertainAbove,
      });
    }
    gravityUncertainCount = gravityUncertain.length;
    if (opts.seamAudit === true) {
      // stud-intrusion 与上面三条共用同一个开关（都是「不改变历史模型的附加结构检查」）。
      // 三个黄金模型实测零误报（见 test/physics-audit.test.mjs 的回归断言）。
      const studEntries = good.map(({ p, def }) => ({ id: p.id, def, boxes: boxesMap.get(p.id) || [] }));
      for (const f of studIntrusionFindings({ entries: studEntries, connMap })) {
        W('stud-intrusion', `${f.intruder} 的实心底面把 ${f.studOwner} 的凸点（${f.stud.kind} ${f.stud.dir}，位于 [${f.stud.pos.join(', ')}]）整根埋进体内（沿轴压入 ${f.axisOverlapPlates} 片，凸点总高 0.45 片），且该凸点未被合法受体接住——实物上会被这颗凸点顶住装不平`, [f.intruder, f.studOwner]);
      }
      for (const f of mechanicalShaftInterferenceFindings({ entries: studEntries, connMap, boxesMap })) {
        W('pin-blocked', `${f.blocker} 的实体包围盒阻挡了 ${f.pinOwner} 的机械轴/插销（${f.connector.kind}，位于 [${f.connector.pos.join(', ')}]，轴向 ${f.connector.axis}），实物上插销无法穿透实体壁`, [f.pinOwner, f.blocker]);
      }
    }
  }

  // —— 逐步骤装配动力学校验（opt-in：opts.assemblyAudit === true）——
  //
  // 与 seamAudit 同一个开关口径（新增 warning code，默认关闭以免打破既有精确断言）。
  // 依赖支撑图 supportAdj（上方已定义），不新增任何碰撞/连接判据。
  // Handheld instructions use one gripped part as the starting point on each
  // bench. Final gravity and floating checks still use the actual ground.
  const handheld = model.meta?.buildMode === 'handheld';
  if (opts.assemblyAudit === true && good.length) {
    const entriesForGround = good.map(({ p }) => ({ id: p.id, box: unionBox(boxesMap.get(p.id)) })).filter((e) => e.box);
    const groundY = entriesForGround.length ? Math.min(...entriesForGround.map((e) => e.box.y0)) : 0;
    const audit = auditAssembly({ good, boxesMap, connMap, supportAdj, groundY, assemblyAccess: model.assemblyAccess, benchPlan: handheld ? plan : null, defOf: (p) => cat.parts[p.part] });
    for (const f of audit.accessErrors) errors.push({ ...f, msg: f.message });
    for (const f of audit.accessInfo) info.push(f);
    // 结构化输出 { code, step, parts, msg }：step 是「哪一步装不进去 / 哪一步会掉」，
    // 手工装配时它就是返工定位，所以随 warning 一起带出（W() 只写 code/msg/parts，故单独 push）。
    for (const f of audit.insertionBlocked) warnings.push({ code: f.code, step: f.step, msg: f.msg, parts: f.parts });
    for (const f of audit.stepCantilever) warnings.push({ code: f.code, step: f.step, msg: f.msg, parts: f.parts });
  }

  // 支撑链推导：从基准面出发。翻面搭建（flip）时基准面是最上层，逐层「向下」走
  // （从第 n 层能挂到第 n-1 层的零件也算支撑——倒装作业时后放的是更靠上的一层）。
  const reach = (filter, g0 = ground, grip = null) => {
    const ok = new Set(), q = [];
    for (const { p } of good) if (filter(p) && (grip ? p.id === grip : (p.at[1] === g0 || (g0 < 0 && p.at[1] === 0) || groundOutcome.validIds.has(p.id)))) { ok.add(p.id); q.push(p.id); }
    while (q.length) { const a = q.pop(); for (const b of supportAdj.get(a)) if (!ok.has(b) && filter(byId.get(b))) { ok.add(b); q.push(b); } }
    if (!flip) return ok;
    // flip：把「已支撑」集合沿支撑图再扩一圈（上下相邻层都算），直到收敛
    const allIds = new Set(good.filter(({ p }) => filter(p)).map(({ p }) => p.id));
    let grew = true;
    while (grew) {
      grew = false;
      for (const id of allIds) {
        if (ok.has(id)) continue;
        if ([...supportAdj.get(id)].some((n) => ok.has(n))) { ok.add(id); q.push(id); grew = true; }
      }
    }
    return ok;
  };
  const all = reach(() => true);
  const floating = good.filter(({ p }) => !all.has(p.id)).map(({ p }) => p.id);
  if (floating.length) E('floating', `${floating.length} 个零件没有连到底座（悬空）：${floating.slice(0, 12).join(', ')}${floating.length > 12 ? ' …' : ''}`, floating);
  // 步骤顺序：每一步结束时，已放的零件都应连到底座；子组件在装上之前，只需连到它自己的最底层
  const steps = [...new Set(good.map(({ p }) => p.step))].sort((a, b) => a - b);
  const subOf = (p) => plan.partSub.get(p.id), attachAt = (p) => plan.subs.get(subOf(p))?.attachStep ?? -Infinity;
  const isHorizSnot = (p) => p && (p.up === '+x' || p.up === '-x' || p.up === '+z' || p.up === '-z');
  let _boxCache = null;
  let _groundBoxY = null;
  const getBoxCached = (id) => {
    if (!_boxCache) {
      _boxCache = new Map();
      _groundBoxY = Infinity;
      for (const { p } of good) {
        const u = unionBox(boxesMap.get(p.id));
        if (u) { _boxCache.set(p.id, u); if (u.y0 < _groundBoxY) _groundBoxY = u.y0; }
      }
      if (!Number.isFinite(_groundBoxY)) _groundBoxY = 0;
    }
    return _boxCache.get(id) || null;
  };
  const filterClampedHorizSnot = (badIds, okSet, s, si, stepList, reachNext, floorYOverride = null) => {
    if (!badIds.length || si + 1 >= stepList.length || stepList[si + 1] > s + 1) return badIds;
    const cands = badIds.filter((id) => isHorizSnot(byId.get(id)));
    if (!cands.length) return badIds;
    const okNext = reachNext();
    const lockedCands = cands.filter((id) => okNext.has(id));
    if (!lockedCands.length) return badIds;
    getBoxCached(lockedCands[0]);
    const floorY = floorYOverride !== null ? floorYOverride : _groundBoxY;
    const seated = new Set(okSet);
    const restsOn = (pb, qb) => {
      if (!pb || !qb) return false;
      if (Math.abs(pb.y0 - qb.y1) > 0.2) return false;
      const ox = Math.min(pb.x1, qb.x1) - Math.max(pb.x0, qb.x0);
      const oz = Math.min(pb.z1, qb.z1) - Math.max(pb.z0, qb.z0);
      return ox >= 0.15 && oz >= 0.15;
    };
    let grew = true;
    while (grew) {
      grew = false;
      for (const id of lockedCands) {
        if (seated.has(id)) continue;
        const pb = getBoxCached(id);
        let supported = Boolean(pb) && Math.abs(pb.y0 - floorY) <= 0.2;
        if (!supported) {
          for (const nb of supportAdj.get(id) || []) {
            if (seated.has(nb) && (byId.get(nb)?.step <= s)) { supported = true; break; }
          }
        }
        if (!supported && pb) {
          for (const qid of seated) {
            if (restsOn(pb, getBoxCached(qid))) { supported = true; break; }
          }
        }
        if (supported) { seated.add(id); grew = true; }
      }
    }
    return badIds.filter((id) => !seated.has(id));
  };
  const firstGrip = rows => handheld ? rows.slice().sort((a,b) => a.p.step - b.p.step)[0]?.p.id : null;
  const mainGrip = firstGrip(good.filter(({p}) => !subOf(p)));
  for (let si = 0; si < steps.length; si++) {
    const s = steps[si];
    const ok = reach((p) => p.step <= s && (!subOf(p) || attachAt(p) <= s), ground, mainGrip);
    let bad = good.filter(({ p }) => p.step === s && !subOf(p) && all.has(p.id) && !ok.has(p.id)).map(({ p }) => p.id);
    if (bad.length && !handheld) {
      bad = filterClampedHorizSnot(bad, ok, s, si, steps, () => reach((p) => p.step <= steps[si + 1] && (!subOf(p) || attachAt(p) <= steps[si + 1])));
    }
    if (bad.length) W('step-order', `第 ${s} 步：${bad.join(', ')} 在这一步还没有支撑（支撑它的零件在后面的步骤）`, bad);
  }
  for (const sub of plan.subs.values()) {
    const mine = good.filter(({ p }) => subOf(p) === sub.id); if (!mine.length) continue;
    const g0 = Math.min(...mine.map(({ p }) => p.at[1]));
    const subFloorY = mine.reduce((mn, { p }) => {
      const b = getBoxCached(p.id);
      return b && b.y0 < mn ? b.y0 : mn;
    }, Infinity);
    const grip = firstGrip(mine);
    const subSteps = [...new Set(mine.map(({ p }) => p.step))].sort((a, b) => a - b);
    for (let si = 0; si < subSteps.length; si++) {
      const s = subSteps[si];
      const ok = reach((p) => subOf(p) === sub.id && p.step <= s, g0, grip);
      let bad = mine.filter(({ p }) => p.step === s && !ok.has(p.id)).map(({ p }) => p.id);
      if (bad.length && !handheld) {
        bad = filterClampedHorizSnot(bad, ok, s, si, subSteps, () => reach((p) => subOf(p) === sub.id && p.step <= subSteps[si + 1], g0), Number.isFinite(subFloorY) ? subFloorY : null);
      }
      if (bad.length) W('step-order', `子组件 ${sub.id} 第 ${s} 步：${bad.join(', ')} 没有连到子组件上`, bad);
    }
  }
  // 可开合设计
  // parts 在**刚性图**上的连通分量：mechanisms[].groups 的声明必须与它逐组相等（见下）。
  //
  // 注意用 rigidAdj 而不是 adj：转动副（bar↔clip、pin↔hole、门铰、轮胎↔轮毂）上的两件可以相对
  // 转动，不是同一个刚体；用扣合图求分量会把「靠销孔相连的两片同轴铰链叶」并成一个分量，
  // 于是一个**合法**的「两组各自转动」结构会被误判成错。刚性图只保留凸点↔底孔这类锁死关系。
  const movingComponents = (ids) => {
    const set = new Set(ids), seen = new Set(), comps = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      const comp = [id]; seen.add(id);
      const q = [id];
      while (q.length) {
        const cur = q.pop();
        for (const n of rigidAdj.get(cur) || []) if (set.has(n) && !seen.has(n)) { seen.add(n); comp.push(n); q.push(n); }
      }
      comps.push(comp);
    }
    return comps;
  };
  const mechIds = new Set();
  for (const m of model.mechanisms || []) {
    const tag = m.id || '(无 id)';
    if (!m.id) E('mech-id', '可开合设计缺少 id');
    else if (mechIds.has(m.id)) E('mech-id', `可开合设计 id 重复：${m.id}`); else mechIds.add(m.id);
    if (!['hinge', 'slide', 'removable'].includes(m.type)) E('mech-type', `${tag}：type 只能是 hinge / slide / removable`);
    const missing = (m.parts || []).filter((id) => !byId.has(id));
    if (!m.parts || !m.parts.length) E('mech-parts', `${tag}：parts 不能为空`);
    if (missing.length) E('mech-parts', `${tag}：引用了不存在的零件 ${missing.join(', ')}`);
    // groups：显式声明「同一转轴上多片独立刚体同步运动」（左右双翼各一套合页，中间隔着机身）。
    // 不写 groups 时维持老口径「一个 mechanism = 一个刚体」；写了就必须把拓扑写全：
    // 每组非空、每件都有归属、同一件不得跨组。缺一条都会让「哪几件是一个刚体」重新变成猜测。
    if (m.groups !== undefined) {
      const gs = m.groups;
      if (!Array.isArray(gs) || !gs.length) {
        E('mech-groups', `${tag}：groups 必须是非空数组（每一项是一个零件 id 数组）`, m.parts || []);
      } else {
        const seen = new Map();
        let bad = false;
        gs.forEach((g, gi) => {
          if (!Array.isArray(g) || !g.length || !g.every((x) => typeof x === 'string')) {
            E('mech-groups', `${tag}：groups[${gi}] 必须是非空的零件 id 数组`, m.parts || []);
            bad = true;
            return;
          }
          for (const id of g) {
            if (!(m.parts || []).includes(id)) {
              E('mech-groups', `${tag}：groups[${gi}] 里的 ${id} 不在 parts 里`, [id]);
              bad = true;
            } else if (seen.has(id)) {
              E('mech-groups', `${tag}：${id} 同时出现在 groups[${seen.get(id)}] 与 groups[${gi}]`, [id]);
              bad = true;
            } else seen.set(id, gi);
          }
        });
        const ungrouped = (m.parts || []).filter((id) => !seen.has(id));
        if (ungrouped.length) {
          E('mech-groups', `${tag}：groups 必须覆盖 parts 全集，未归组：${ungrouped.join(', ')}`, ungrouped);
        }
        // groups 是对**可计算事实**的声明：parts 在扣合图上的连通分量。声明必须与事实逐组相等，
        // 而不是「随便怎么切都行」——
        //   · 把本来连成一个刚体的零件拆成两组（多为「想显得能独立运动」）是假声明；
        //   · 反过来把两个互不相连的刚体并成一组同样是假声明。
        // 两种都在这里报 error，而不是留到几何检查里靠别的错误码间接暴露。
        if (!bad && !ungrouped.length && !missing.length) {
          const comps = movingComponents((m.parts || []).filter((id) => byId.has(id) && boxesMap.has(id)));
          const key = (ids) => ids.slice().sort().join('+');
          const declared = new Set(gs.map((g) => key(g)));
          const actual = new Set(comps.map(key));
          const onlyDeclared = [...declared].filter((k) => !actual.has(k));
          const onlyActual = [...actual].filter((k) => !declared.has(k));
          if (onlyDeclared.length || onlyActual.length) {
            E('mech-groups', `${tag}：groups 必须恰好等于 parts 的连通分量——声明里有而实际没有的分量：${onlyDeclared.join(' / ') || '（无）'}；实际有而声明里没有的分量：${onlyActual.join(' / ') || '（无）'}`, m.parts || []);
          }
        }
      }
    }
    const vec = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number');
    if (m.type === 'hinge' && (!vec(m.pivot) || !vec(m.axis) || !Array.isArray(m.range))) E('mech-hinge', `${tag}：合页需要 pivot、axis、range`);
    if (m.type === 'slide' && (!vec(m.axis) || !Array.isArray(m.range))) E('mech-slide', `${tag}：滑动需要 axis、range`);
    if (m.type === 'removable' && !vec(m.offset)) E('mech-removable', `${tag}：可拆卸需要 offset`);
    if (opts.photos !== null && opts.requireMechEvidence !== false && (!m.evidence || !m.evidence.length)) W('mech-evidence', `${tag}：没有关联打开状态的照片`);
    // 转轴不能退化成零向量，行程不能倒置（查看器会把零轴静默当成「不动」，让人误以为机构没问题）
    if (m.type === 'hinge' && vec(m.axis) && !m.axis.some((v) => Math.abs(v) > 1e-9)) E('mech-axis', `${tag}：axis 是零向量，转轴方向未定义`, m.parts || []);
    if (['hinge', 'slide'].includes(m.type) && Array.isArray(m.range)) {
      // range 必须是两个有限数字；字符串/NaN 会让查看器算出 NaN 变换（静默不显示），必须当错误
      if (m.range.length !== 2 || !m.range.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        E('mech-range', `${tag}：range 必须是 2 个数字（当前 ${JSON.stringify(m.range)}）`, m.parts || []);
      } else if (!(m.range[1] > m.range[0])) {
        E('mech-range', `${tag}：range 必须满足 range[1] > range[0]（当前 ${JSON.stringify(m.range)}）`, m.parts || []);
      }
    }
    if (m.restAngle !== undefined) {
      if (typeof m.restAngle !== 'number' || !Number.isFinite(m.restAngle)) {
        E('mech-rest-angle', `${tag}：restAngle 必须是有限数字`, m.parts || []);
      } else if (Array.isArray(m.range) && m.range.length === 2 && (m.restAngle < m.range[0] - 1e-4 || m.restAngle > m.range[1] + 1e-4)) {
        E('mech-rest-angle', `${tag}：restAngle (${m.restAngle}) 超出 range 范围 [${m.range.join(', ')}]`, m.parts || []);
      }
    }
  }
  // —— 机关几何核对：转轴必须落在真实铰接上，行程内不得撞进静件 ——
  auditMechanismGeometry({
    mechanisms: model.mechanisms,
    good,
    byId,
    boxesMap,
    connMap,
    adj,
    rigidAdj,
    rigidPair,
    cat,
    opts,
    E,
    W,
  });
  // 0.3 多候选（alternatives）与审核记录（reviewed）校验
  const has03Fields = good.some(({ p }) => Array.isArray(p.alternatives) || p.reviewed !== undefined);
  if ((model.version === '0.2' || model.version === '0.1') && (opts.upgradeHint === true || has03Fields)) {
    info.push({
      code: 'format-upgrade-available',
      msg: `当前模型为 ${model.version} 格式（100% 向后兼容）；可升级至 ${LATEST_VERSION} 以启用多候选审核（alternatives / reviewed）`,
    });
  }
  for (const { p } of good) {
    if (p.reviewed !== undefined) {
      const rv = p.reviewed;
      if (!rv || typeof rv !== 'object' || Array.isArray(rv)) {
        E('reviewed-format', `${p.id}：reviewed 必须是对象`, [p.id]);
      } else {
        if (typeof rv.by !== 'string' || !rv.by.trim()) E('reviewed-format', `${p.id}：reviewed.by 必须是非空字符串`, [p.id]);
        if (typeof rv.at !== 'string' || !rv.at.trim()) E('reviewed-format', `${p.id}：reviewed.at 必须是非空时间字符串`, [p.id]);
        if (typeof rv.choice !== 'string' || !rv.choice.trim()) E('reviewed-format', `${p.id}：reviewed.choice 必须是非空字符串`, [p.id]);
        if (rv.elapsedMs !== undefined && (typeof rv.elapsedMs !== 'number' || !Number.isFinite(rv.elapsedMs) || rv.elapsedMs < 0)) {
          E('reviewed-format', `${p.id}：reviewed.elapsedMs 必须是非负有限数字`, [p.id]);
        }
      }
    }
    if (p.alternatives !== undefined) {
      if (!Array.isArray(p.alternatives)) {
        E('alt-format', `${p.id}：alternatives 必须是数组`, [p.id]);
        continue;
      }
      for (let ai = 0; ai < p.alternatives.length; ai++) {
        const alt = p.alternatives[ai];
        const tag = `${p.id}.alternatives[${ai}]`;
        if (!alt || typeof alt !== 'object' || Array.isArray(alt)) {
          E('alt-format', `${tag}：候选方案必须是对象`, [p.id]);
          continue;
        }
        const altPart = alt.part != null ? String(alt.part) : String(p.part);
        const altDef = cat.parts?.[altPart];
        if (!altDef) {
          E('alt-part-unknown', `${tag}：目录里没有零件 ${alt.part}`, [p.id]);
          continue;
        }
        const altColor = alt.color !== undefined ? alt.color : p.color;
        if (!Number.isInteger(altColor)) {
          E('alt-color', `${tag}：color 必须是整数`, [p.id]);
          continue;
        }
        if (cat.colors && !cat.colors[String(altColor)]) {
          W('alt-color-unknown', `${tag}：颜色代码 ${altColor} 不在颜色表中`, [p.id]);
        }
        const altUp = alt.up ?? p.up ?? '+y';
        if (!UPS.includes(altUp)) {
          E('alt-up', `${tag}：up 只能是 +y/-y/+z/-z/+x/-x`, [p.id]);
          continue;
        }
        const altRot = alt.rot ?? p.rot ?? 0;
        if (!ROTS.includes(altRot)) {
          E('alt-rot', `${tag}：rot 只能是 0/90/180/270`, [p.id]);
          continue;
        }
        if (alt.snot !== undefined && !Number.isInteger(alt.snot)) {
          E('alt-snot', `${tag}：snot 必须是整数`, [p.id]);
          continue;
        }
        if (alt.confidence !== undefined && (typeof alt.confidence !== 'number' || !Number.isFinite(alt.confidence) || alt.confidence < 0 || alt.confidence > 1)) {
          W('alt-confidence', `${tag}：confidence 应在 [0, 1] 之间`, [p.id]);
        }
        const altSnot = alt.snot ?? p.snot ?? 0;
        const altAt = alt.at !== undefined ? alt.at : p.at;
        const looseAlt = (altUp !== '+y') || Boolean(altSnot) || Boolean(altDef.offGrid) || Boolean(altDef.wheel) || Boolean(p.allowFloat) || restFractional.has(p.id) || poseFractional.has(p.id);
        if (!Array.isArray(altAt) || altAt.length !== 3 || !altAt.every((v) => (looseAlt ? (typeof v === 'number' && Number.isFinite(v)) : Number.isInteger(v)))) {
          E('alt-at', `${tag}：at 必须是 3 个有效坐标 [x, 层, z]`, [p.id]);
          continue;
        }
        const cand = {
          ...p,
          part: altPart,
          color: altColor,
          at: altAt,
          rot: altRot,
          up: altUp,
          ...(altSnot ? { snot: altSnot } : {}),
        };
        let candBoxes;
        let candConn;
        try {
          candBoxes = partBoxes(cand, altDef);
          candConn = partConnectors(cand, altDef);
        } catch (err) {
          E('alt-schema', `${tag}：无法构建候选几何（${err.message}）`, [p.id]);
          continue;
        }
        for (const { p: other, def: otherDef } of good) {
          if (other.id === p.id || pairDeclared(p.id, other.id)) continue;
          const hit = partsCollide(cand, altDef, candBoxes, other, otherDef, boxesMap.get(other.id), {
            connA: candConn,
            connB: connMap.get(other.id),
          });
          if (hit) {
            E('alt-collision', `${tag} (${altPart}) 替换后与 ${other.id} 在 [${hit[0]}, ${hit[1]}, ${hit[2]}] 发生 3D 穿模`, [p.id, other.id]);
            break;
          }
        }
        const onGround = cand.at[1] === ground || (ground < 0 && cand.at[1] === 0) || groundOutcome.validIds.has(p.id);
        if (!onGround && good.length > 1) {
          let hasSupport = false;
          for (const { p: other, def: otherDef } of good) {
            if (other.id === p.id) continue;
            if (partsConnected(cand, altDef, other, otherDef, candConn, connMap.get(other.id))) {
              hasSupport = true;
              break;
            }
          }
          if (!hasSupport) {
            E('alt-floating', `${tag} (${altPart}) 替换后未与任何零件扣合连接（悬空）`, [p.id]);
          }
        }
      }
    }
  }

  // 证据与置信度
  const inferred = good.filter(({ p }) => p.status === 'inferred').map(({ p }) => p.id);
  const uncertain = good.filter(({ p }) => p.status === 'uncertain').map(({ p }) => p.id);
  if (inferred.length) info.push({ code: 'inferred', msg: `${inferred.length} 个零件是推断的（照片里看不到）`, parts: inferred });
  if (uncertain.length) info.push({ code: 'uncertain', msg: `${uncertain.length} 个零件存疑，需要人工确认`, parts: uncertain });
  if (opts.photos) {
    const ids = new Set((opts.photos.photos || []).map((ph) => ph.id));
    const bad = [];
    for (const { p } of good) for (const e of p.evidence || []) if (!ids.has(e)) bad.push(`${p.id}→${e}`);
    for (const m of model.mechanisms || []) for (const e of m.evidence || []) if (!ids.has(e)) bad.push(`${m.id}→${e}`);
    if (bad.length) W('evidence', `${bad.length} 处证据照片在照片清单里找不到：${bad.slice(0, 8).join(', ')}`);
  }
  // 搁置和登记的摩擦连接可以提供支撑，但不能证明零件扣合。
  // 保留既有支撑统计的语义，同时分开报告扣合与机构刚性边的连通分量。
  const componentList = (graph) => {
    const visited = new Set();
    const groups = [];
    for (const id of graph.keys()) {
      if (visited.has(id)) continue;
      const group = [], q = [id];
      visited.add(id);
      while (q.length) {
        const cur = q.pop();
        group.push(cur);
        for (const next of graph.get(cur)) {
          if (!visited.has(next)) { visited.add(next); q.push(next); }
        }
      }
      groups.push(group);
    }
    return groups.sort((a, b) => b.length - a.length);
  };
  const components = componentList(supportAdj);
  const clutchComponents = componentList(adj);
  const rigidComponents = componentList(rigidAdj);
  const largestComp = components[0] || [];
  const largestClutchComp = clutchComponents[0] || [];
  const componentRatio = (group) => good.length ? r6(group.length / good.length) : 1;
  const largestRatio = componentRatio(largestComp);
  const largestClutchRatio = componentRatio(largestClutchComp);

  const isSubmodelMode = opts.submodel === true || model.meta?.submodel === true;
  if (isSubmodelMode && clutchComponents.length > 1) {
    const detached = clutchComponents.slice(1).flat();
    E('submodel-disconnected', `子模型必须物理扣合为一个整体，当前有 ${clutchComponents.length} 个扣合连通块（搁置不算扣合；分离零件：${detached.slice(0, 10).join(', ')}）`, detached);
  }

  const isStrictAssembly = opts.strictAssembly === true || model.meta?.strictAssembly === true;
  const isAccessoryPart = (p, def) =>
    p.accessory === true || partModule(p) === 'accessories' || partModule(p) === 'minifig'
    || Boolean(def?.minifig) || def?.kind === 'minifig';   // 人仔件相对载具/建筑永远是配件（2026-11-01 修复 C3 豁免口径）
  const allowScattered = opts.allowScattered === true || model.meta?.allowScattered === true;
  if (isStrictAssembly && good.length > 1) {
    const mainCompSet = new Set(largestClutchComp);
    const scatteredBody = good
      .filter(({ p, def }) => !mainCompSet.has(p.id) && !isAccessoryPart(p, def))
      .map(({ p }) => p.id);
    const minRatio = opts.minComponentRatio ?? 0.80;
    if (scatteredBody.length > 0 || largestClutchRatio < minRatio) {
      const targetParts = scatteredBody.length ? scatteredBody : clutchComponents.slice(1).flat();
      E(
        'scattered-parts-tray',
        `主干最大连通分量占比仅 ${(largestClutchRatio * 100).toFixed(1)}%（共 ${clutchComponents.length} 个扣合连通块），发现 ${targetParts.length} 个未装上主体的散落零件（严禁摆地摊充数）：${targetParts.slice(0, 12).join(', ')}${targetParts.length > 12 ? ' …' : ''}`,
        targetParts
      );
    }
  }

  // 【2026-11-01 连接层修复 C3】默认也要说话：多连通块不再静默。
  // 旧行为只有 meta.submodel / strictAssembly 才看分量数；默认模式下
  // 「车 + 4 个没插进去的轮子 + 摆地上的人仔」可以 0E/0W 通过（60239.fixed 就是这样）。
  // 现在默认出一条 warning（列出没连到主体的零件），显式声明即可豁免：
  //   meta.allowScattered: true            —— 整个模型允许散件（场景/道具模型）
  //   parts[].accessory: true              —— 单个零件是配件（人仔/路锥等）
  // --strict-assembly 仍然升级为 error(scattered-parts-tray)，严格用法行为不变。
  if (!isStrictAssembly && !allowScattered && good.length > 1 && components.length > 1) {
    const mainCompSet = new Set(largestComp);
    const loose = good.filter(({ p, def }) => !mainCompSet.has(p.id) && !isAccessoryPart(p, def)).map(({ p }) => p.id);
    if (loose.length) {
      W('scattered-parts', `模型不是单一连通刚体：${components.length} 个连通块，最大块占比 ${(largestRatio * 100).toFixed(1)}%，${loose.length} 个零件没连到主体（${loose.slice(0, 12).join(', ')}${loose.length > 12 ? ' …' : ''}）——确认是道具/配件时用 parts[].accessory 或 meta.allowScattered 显式声明`, loose);
    }
  }

  const stats = {
    parts: good.length, steps: plan.steps.length, modules: mods.size, subassemblies: plan.subs.size, mechanisms: (model.mechanisms || []).length,
    confirmed: good.length - inferred.length - uncertain.length, inferred: inferred.length, uncertain: uncertain.length,
    connectedComponents: components.length, largestComponentRatio: largestRatio,
    clutchConnectedComponents: clutchComponents.length, largestClutchComponentRatio: largestClutchRatio,
    rigidConnectedComponents: rigidComponents.length,
  };
  if (opts.motionAudit) {
    // A removable assembly does not exercise a bearing. Flag physically paired
    // interfaces across rigid components without inventing a hinge or range.
    const rigid = new Map();
    rigidComponents.forEach((ids,k)=>ids.forEach(id=>rigid.set(id,k)));
    const hinges = (model.mechanisms || []).filter(m=>m.type==='hinge' && Array.isArray(m.parts));
    const unchecked = [];
    for (const {p,def} of good) {
      const neighbors = [...adj.get(p.id)].filter(id=>p.id<id && rigid.get(p.id)!==rigid.get(id));
      if (!neighbors.length && !def.hinge) continue;
      const candidates = mechCandidates([p],neighbors.map(id=>byId.get(id)),q=>cat.parts[q.part],id=>connMap.get(id));
      for (const c of candidates) {
        if (c.source!=='catalog' && c.kinds!=='bar↔clip' && c.kinds!=='pin↔hole') continue;
        const covered=hinges.some(j=>j.parts.includes(p.id)!==Boolean(c.fixed&&j.parts.includes(c.fixed)));
        if (!covered) unchecked.push({parts:c.fixed?[p.id,c.fixed]:[p.id],kind:c.kinds||'catalog',pivot:c.pivot,axis:c.axis});
      }
    }
    stats.motionCoverage={declaredHinges:hinges.length,unchecked};
    if (unchecked.length) info.push({code:'unverified-hinge',parts:[...new Set(unchecked.flatMap(c=>c.parts))],
      msg:`有 ${unchecked.length} 处铰接候选未被转动声明覆盖。请对照实物确认是否转动。仅检查拔出不能证明可合拢。`});
  }
  // 已声明的合法贴合重叠：不作为错误，但必须逐条报出来，避免「豁免」变成静默通道
  for (const d of declaredHits) {
    info.push({
      code: 'declared-overlap',
      msg: `${d.a} 与 ${d.b} 在格子 [${d.at[0]}, ${d.at[1]}, ${d.at[2]}] 有保守盒重叠，已在 meta.allowCollision 中声明为合法贴合`,
      parts: [d.a, d.b],
    });
  }
  stats.declaredOverlaps = declaredHits.length;
  // 重力搁置：仅在声明时出现。这些计数只描述「搁置（非扣合）」，与 adj / rigidAdj /
  // studPairCount / 悬臂审计完全分离；restSupportsUncertain 表示「已登记但稳定未证明」，
  // 其 floating 仍保留、不产生支撑边。未声明 restSupports 时这些字段一律不写。
  if (restOutcome && restOutcome.declared) {
    stats.restSupportsDeclared = restOutcome.stats.restSupportsDeclared;
    stats.restSupports = restOutcome.stats.restSupports;
    stats.restSupportsUncertain = restOutcome.stats.restSupportsUncertain;
    stats.restSupportsRejected = restOutcome.stats.restSupportsRejected;
  }
  // 人仔/薄壳分量的重力不确定诊断数：结构审计（--seam-audit）开了才有值——
  // 缺字段 = 审计未运行；0 = 审计运行且无不确定带越界。与 info 的
  // gravity-overhang-uncertain 条目一一对应（可追踪，不静默）。
  if (gravityUncertainCount !== null) stats.gravityOverhangUncertain = gravityUncertainCount;
  // 轮件接地计数：只在 opts.wheelGroundAudit 开启时写入——缺字段 = 该审计未运行（不是「全部接地」）。
  if (wheelGroundCounts !== null) stats.wheelGround = wheelGroundCounts;
  return { ok: errors.length === 0, errors, warnings, info, stats };
}
