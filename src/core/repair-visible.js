/**
 * @fileoverview 「可见特征保护 + 最小改动修复候选」的纯函数内核（零 I/O，供 `tools/repair-visible.mjs` 调用）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 给定一份模型、一份合并目录、以及可选的**锁定证据零件 ID**，回答三件事：
 *   1. 模型里有哪些**局部**结构故障（悬空 / 扣合偏差 / 碰撞），逐处给出可定位的零件；
 *   2. 每一处故障有几个**单步最小改动**候选（吸到合法凸点、或删掉这一件），
 *      每一个都跑过完整 `validate`（含 seam / motion 双审计）并且**不新增任何 error / warning**；
 *   3. 候选按（剩余错误数 → 改动件数 → 剩余警告数 → 改动种类 → 是否声明落位 → 位移）
 *      排序，给出唯一 `chosen`；一个都过不了就明确报 `no-solution`，绝不「差不多就行」。
 *
 * ── 为什么不是另一个 repair 框架（复用清单）────────────────────────────────
 * 本轮先盘了仓库既有的修复/编辑/候选/观察能力，凡是已经存在的口径一律复用，不另立一套：
 *   · **物理验收**：唯一判据是 `core.validate`（`seamAudit + motionAudit` 全开，与 AGENTS.md
 *     「重建与验收场合必须显式打开」一致）。本模块**不写任何几何判据**——零穿模、悬空、
 *     凸点扣底孔、接缝审计全部由它给出。
 *   · **落位坐标**：唯一解算器是 `snapPart`（凸点序号 × 底孔序号 → 精确 `at/up/rot/snot`，
 *     并在内部用 `partsConnected` 反向复核扣合成立）。本模块**不手算坐标**、不拼小数偏移；
 *     它只做「枚举哪一对凸点/底孔值得试」，坐标一律由 `editModel` 转交 `snapPart` 算。
 *   · **扣合判据**：`partsConnected` + `partConnectors`（与 validate / builder / CLI 同源）。
 *   · **模型改动**：单步改动直接走 `model-edit.editModel`（与 `brickkit edit` 同一入口），
 *     因此字段写法（`at/rot/up/snot/snap`）与 CLI 逐字一致；多件删除（`remove-cluster`）是
 *     纯过滤（不改任何坐标），由本模块克隆后过滤后再跑同一次 `validate`。
 *   · **问题多重集比较**：`convert/choices/local-search.js` 的 `warningKeys`（成键）+ `noNewWarnings`
 *     （「候选不得新增任何问题」的既有布尔判据）。门禁的**结论**就用 `noNewWarnings`，
 *     `newIssueKeys` 只负责把拒绝理由翻译成可读的新增键明细。
 *     喂进去之前本模块会把每条问题**拆成逐件**（见 `splitPerPart` 的长注释）——那是
 *     「修好一件、别报成新建一条」的必要口径，不是另立一套判据。
 *   · **模型身份**：`diff-provenance.modelFingerprint`（`stable-json-v1`），输入/候选/产物三处
 *     用同一套指纹，报告可复算。
 *   · **与既有模块的边界**：`convert/choices/local-search.js` 解决的是「照片提示框内怎么换件」，
 *     目标是外形更像照片；`tools/repair-shape.mjs` / `repair-variants.mjs` 做外形增删与等占据替换；
 *     `model-edit.js` 是单步编辑器。本模块解决的是**结构可装配性**（悬空/扣合/穿模），
 *     只做**移动或删除**，绝不改件号、绝不改颜色、绝不改步序——这三样在照片里是可见特征，
 *     改它们等于伪造证据，所以既不在候选里，也被锁定件规则硬性禁止。
 *
 * ── 三类故障（faults）──────────────────────────────────────────────────────
 * | code        | 来源                                                         | parts       |
 * |-------------|--------------------------------------------------------------|-------------|
 * | `floating`  | `validate` 的 `floating` error（按零件拆条，逐件是一个局部故障）| `[id]`      |
 * | `collision` | `validate` 的 `overlap` error（三维实体/整格穿模的对）        | `[a, b]`    |
 * | `mating`    | 声明的 `snap.on` / `mount` 与实际连接器配对不一致             | `[child]`   |
 * `mating` 是 validate 目前**没有**的一条：`mount` 错位会被报成 `mount-disconnected`，
 * 但 `snap.on` 只在「姿势链零件」里被顺带检查过。落地在 `y=0` 的零件既不算悬空、
 * 又能凭地面「站住」，于是「`snap.on` 写的这颗凸点根本没扣上」可以一路绿灯。
 * 判据刻意保守：只有 `partsConnected(child, parent)` 为假才算偏差——两件只要在任何位置
 * 存在任何一对真实配对的连接器，就不报（不猜「应该扣在第几号凸点」）。
 *
 * ── 候选（candidates）与三道门禁 ───────────────────────────────────────────
 * 候选只有三种 kind，都不改件号 / 颜色 / 步序 / 步序归属：
 *   · `snap`：把目标件按 `snapPart` 扣到另一件的某个凸点（或其反凸点下方，`under`）。
 *     **只做同向扣合**：目标件当前的 `up` 必须与目标凸点朝向一致（即竖直堆叠 / 竖直倒挂）。
 *     把一件 upright 件改扣到侧凸点上等于给它换朝向（SNOT 化），那是结构重做而不是单步最小改动，
 *     所以不在候选里——这也正是 `frozen` 把 SNOT/倒挂件排除在「可移动」之外的同一条理由。
 *     枚举预算：父件按包围盒间距 ≤ `reach` 格预筛（默认 4 格 ≈ 1.6 砖高），
 *     每件只取「位移最小」的那个底孔，排序后取前 `maxPlacements` 条，逐条真跑 validate。
 *   · `remove`：删掉目标件（`destructive: true`）。
 *   · `remove-cluster`：目标件与它有真实扣合的悬空邻居一起删（`destructive: true`，改动数 = 件数）。
 *     只在「悬空」故障上生成，且仅在没有任何 `snap` 候选被接收时才尝试——它是最小改动的兜底，
 *     不是首选。
 * 每个候选必须同时过：
 *   ① **只改了声明的那几件**：`diffParts` 求出的改动集合必须被 ops 逐项覆盖，`id` 集合只减不增
 *      （保留原件身份；不新增、不改号、不改色）；
 *   ② **锁定件零改动**：`evidence`（用户给的证据件）与 `structural`（机构/搁置/装配可达性等
 *      语义声明件）不得删除、换色、移动；`frozen`（SNOT/倒挂/小数落位/姿势件/门）不得移动；
 *   ③ **不新增 error / warning**：用与基线同一份 `validate` 报告做多重集比较——注意
 *      `floating` 按零件拆键，所以「3 件悬空减到 2 件」不算新增错误，而「删掉一件让另一件悬空」
 *      一定算；
 *   ④ **目标故障确实解除**：悬空件不再出现在 `floating` 里、碰撞对不再 `overlap`、
 *      `snap.on` 父子真实扣合（或该件已被删除）。
 *
 * ── 边界（诚实声明）───────────────────────────────────────────────────────
 * · 纯同步、只读：不读文件、不写盘、不联网、无随机、无时间戳；连续调用不修改入参。
 *   写盘只发生在 `tools/repair-visible.mjs`，且**必须显式 `--out`**，并拒绝覆盖输入文件。
 * · 候选「物理可行」≠「符合设计意图」：`snap` 可能把一件挪到语义上不对的位置（比如把
 *   本该在机翼上的件搭到机身上）。本模块只保证**装配可行性**，用法见 docs/repair-visible.md
 *   第 5 节（人工复核口径）。
 * · 不做跨件联合优化、不重排步序、不换件号、不换颜色、不合并/拆分零件、不改机构参数。
 * · 预算硬上限见 `DEFAULT_LIMITS`；触顶时 `truncated: true`，并且**绝不**把「没枚举完」
 *   说成「没有候选」（`noSolution.truncated` 会一并透出）。
 */

import {
  PLATE,
  partBoxes,
  partConnectors,
  partsConnected,
  unionBox,
  validate,
} from './core.js';
import { editModel } from './model-edit.js';
import { modelFingerprint } from './diff-provenance.js';
import { noNewWarnings, warningKeys } from './convert/choices/local-search.js';

/** 报告的 `format` 标识（与模型 `format: "brickbuild"` 区分开）。 */
export const REPAIR_FORMAT = 'brickkit-repair-visible';
/** 报告契约版本：字段增删必须同步 docs/repair-visible.md 与 test/astra-repair-visible.test.mjs。 */
export const REPAIR_VERSION = '1.0';

/**
 * 唯一物理判据的开关组合：接缝/通缝/悬臂/凸点侵入审计 + 机构扫掠审计全开。
 * 与 AGENTS.md 第四节「重建与验收场合必须显式打开」同口径；默认关闭是留给既有回归断言的，
 * 修复这种「结构验收」场合没有理由关掉。
 */
export const VALIDATE_OPTS = Object.freeze({ seamAudit: true, motionAudit: true });

/** 故障码（顺序即报告里的排序优先级：先 error 级、再声明级）。 */
export const FAULT_CODES = Object.freeze(['floating', 'collision', 'mating']);
/** 候选种类（顺序即「同等错误数/改动数」时的偏好：先移动，后删除）。 */
export const CANDIDATE_KINDS = Object.freeze(['snap', 'remove', 'remove-cluster']);

/** 预算默认值：全部是**生成期**上限，不改变任何判据，只保证耗时与报告长度有界、且可复现。
 *
 * 为什么 `maxEvaluations` 是 32（而不是看起来更痛快的几百）：一次评估 = `editModel`
 * （前/后两次整模 `validate`）。实测（2026-12，Windows / Node 22）：75 件的灯笼约 40ms/次，
 * 87 件的机甲（带机构扫掠）约 400～800ms/次——同样 32 次预算，前者 1.4s、后者可能 20s+。
 * 预算不够时报告会带 `truncated: true` 与 `stats.budgetExhausted: true`，
 * 需要更多就显式 `--max-evaluations`——绝不把「没试完」写成「没有候选」。 */
export const DEFAULT_LIMITS = Object.freeze({
  maxFaults: 16,        // 逐件拆开后最多处理的故障数
  maxCandidates: 8,     // 最终保留的候选数（排序后）
  perFault: 6,          // 单处故障最多接收的候选数（碰撞对按目标件均分）
  maxEvaluations: 32,   // 全流程最多「真跑一次 validate」的候选数
  maxPlacements: 16,    // 单个目标件最多尝试的凸点/底孔组合（按位移升序取前 N）
  maxParents: 12,       // 单个目标件最多考察的父件（按包围盒间距升序取前 N）
  reach: 4,             // 父件预筛半径（格；1 砖高 = 3 片 = 1.2 格）
  maxClusterRemove: 3,  // 悬空簇一次最多删几件
});

const EMPTY_BACK = new Map();
const EPS = 1e-6;

/* ─────────────────────────── 小工具 ─────────────────────────── */

const clone = (v) => JSON.parse(JSON.stringify(v));
const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);

/** 字段序无关的稳定键：只用于「这一件有没有变」的判定，不参与任何几何结论。 */
function stableKey(value) {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** 报告里逐件引用的落位摘要（不复制整个零件，报告才值得人读）。 */
function poseOf(part) {
  return {
    id: part.id,
    part: part.part,
    color: part.color,
    at: Array.isArray(part.at) ? [...part.at] : null,
    rot: part.rot ?? 0,
    up: part.up ?? '+y',
    snot: part.snot ?? 0,
    step: part.step,
    snap: part.snap ? clone(part.snap) : null,
  };
}

/* ───────────────────── 问题键：与基线做多重集比较 ───────────────────── */
/**
 * 把每条问题拆成**逐件**条目：`parts` 里每个零件各一条。
 *
 * 为什么必须拆：validate 里大量 code 的 `parts` 是**集合**而不是「一对」——
 * `floating`（全部悬空件）、`scattered-parts`（全部散件）、`step-order`（这一步没支撑的全部件）、
 * `overlap`（这一对穿模件）……若按整份集合成键，「悬空从 3 件修到 2 件」会被键比较当成
 * 「旧的没了、新的来了」——明明是改善，却被判成新增错误而拒绝；反过来，
 * 「散件从 p2,p4 变成 p4」也会因为集合变了而误报。
 *
 * 拆成「一件一条」后，键的语义就是「这件零件上还有这个 code 的问题」，与事实一致：
 * 虽然改善被正确允许，但**新卷进来的零件**仍然是一个新键，依旧拦得住
 * （例如删支撑件让 p4 悬空 → `floating|p4` 是基线没有的键）。
 * 已知的保守边界：同一对零件「换了个队友」且两件原本各有相同数量的同名问题
 * 理论上不会被识别为新问题，但这种情况需要人为构造；遇到时改用整模 `validate` 复核。
 */
function splitPerPart(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const parts = Array.isArray(item?.parts) ? item.parts.filter((x) => typeof x === 'string') : [];
    if (parts.length <= 1) { out.push(item); continue; }
    for (const id of parts) out.push({ ...item, parts: [id] });
  }
  return out;
}

/**
 * 一份 validate 报告的「问题多重集」：`{ errors: Map<key,count>, warnings: Map<key,count> }`。
 *
 * 键格式直接复用 `local-search.warningKeys`（`[code, [[零件, 步序]...]]`），只是喂进去之前
 * 先把每条问题拆成逐件（见 `splitPerPart`）。这样「
 * 候选不得新增问题」的判定与 Phase 18 的局部搜索用同一份实现。
 */
export function issueKeysOf(report, partsById = new Map()) {
  const byId = partsById instanceof Map ? partsById : new Map(Object.entries(partsById ?? {}));
  return {
    errors: warningKeys({ warnings: splitPerPart(report?.errors) }, byId, EMPTY_BACK),
    warnings: warningKeys({ warnings: splitPerPart(report?.warnings) }, byId, EMPTY_BACK),
  };
}

/** `after` 里有没有 `before` 没出现过（或多出来）的键；返回新键数组（已排序，便于复现）。 */
export function newIssueKeys(before = new Map(), after = new Map()) {
  const added = [];
  for (const [key, n] of after) if (n > (before.get(key) ?? 0)) added.push(key);
  return added.sort();
}

/* ───────────────────── 锁定：可见特征 / 语义声明 / 几何特殊 ───────────────────── */

/** 锁定来源的稳定中文名（报告 `locks.reasonLabels` 与文档共用一份口径）。 */
export const LOCK_REASONS = Object.freeze({
  evidence: '用户给定的锁定证据件（照片里可见、已确认）',
  mechanism: '可开合机构的动件/静件',
  'rest-support': '重力搁置声明的承重/被承重件',
  'ground-support': '接地支撑声明的零件',
  'illegal-link': '非法连接声明涉及的零件',
  'assembly-access': '装配可达性声明（拔出路径/插入件）',
  'subassembly-anchor': '子组件锚点',
  'snap-parent': '被其它零件用 snap.on 指着当父件的锚点（只能删、不能挪）',
  'mount-parent': '被其它零件用 mount 指着当父件的锚点（只能删、不能挪）',
  pose: '带姿势（pose）的零件：移动需要同步姿势链，不属于单步修复',
  snot: '带 SNOT 偏移（snot）的零件：落位不是简单凸点对齐',
  'non-upright': '非 +y 朝上的侧装/倒挂件',
  fractional: 'at 含小数的零件（内腔凸点/轮心等反解落位）',
  'allow-float': '显式 allowFloat 的零件',
});

/**
 * 解析锁定集合。
 *
 * 三档，语义刻意不同（只写「锁」一个词会把三种完全不同的理由混成一句）：
 *   · `evidence`   —— 调用方显式给的零件 ID（锁定证据）。不删、不换色、不移动。
 *   · `structural` —— 模型自己声明了语义身份的件（机构、搁置、接地、非法连接、装配可达性、
 *                     子组件锚点）。改它们等于让声明与现实脱节，同样不删、不换色、不移动。
 *   · `frozen`     —— 几何/引用上「能删但不能挪」的件：SNOT/倒挂/非整数落位/姿势件/轮件/
 *                     门、以及被别的零件用 `snap.on` / `mount` 指着当父件的锚点。
 *                     理由：本模块的移动家族只有「扣到某个凸点/反凸点上」一种，它假设
 *                     零件是竖直（或可随凸点朝向整体转 90°）的；对这些件强行移动会
 *                     把 SNOT 层级、姿势链、门铰链一起改坏。删掉它们不改变任何其它件的
 *                     坐标，所以仍允许（若因此新增错误，会被门禁否决）。
 *
 * 与 `local-search.protectedIds` 的关系：那张表更严（任何未登记的实例字段、任何 module
 * 归属都锁），因为它的候选会**新增**零件、必须保护所有既有语义；本模块不新增零件、
 * 只移动/删除，若照搬那张表，模块化模型会一件都动不了。这里显式只锁「真的会连带坏掉」的件。
 */
export function resolveLocks(model, opts = {}) {
  const reasons = new Map();
  const take = (id, why) => {
    if (typeof id !== 'string' || !id || reasons.has(id)) return;
    reasons.set(id, why);
  };
  const evidence = [], structural = [], frozen = [];
  const mark = (list, id, why) => {
    if (typeof id !== 'string' || !id) return;
    take(id, why);
    if (!list.includes(id)) list.push(id);
  };

  for (const id of Array.isArray(opts.locked) ? opts.locked : []) mark(evidence, id, 'evidence');
  if (typeof opts.locked === 'string') mark(evidence, opts.locked, 'evidence');

  for (const m of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    for (const id of Array.isArray(m?.parts) ? m.parts : []) mark(structural, id, 'mechanism');
  }
  for (const d of Array.isArray(model?.restSupports) ? model.restSupports : []) {
    mark(structural, d?.part, 'rest-support');
    mark(structural, d?.on, 'rest-support');
  }
  for (const d of Array.isArray(model?.groundSupports) ? model.groundSupports : []) {
    mark(structural, d?.part, 'ground-support');
    mark(structural, d?.on, 'ground-support');
  }
  for (const l of Array.isArray(model?.illegalLinks) ? model.illegalLinks : []) {
    mark(structural, l?.a, 'illegal-link');
    mark(structural, l?.b, 'illegal-link');
  }
  for (const a of Array.isArray(model?.assemblyAccess) ? model.assemblyAccess : []) {
    for (const id of Array.isArray(a?.lift?.parts) ? a.lift.parts : []) mark(structural, id, 'assembly-access');
    for (const item of Array.isArray(a?.insertions) ? a.insertions : []) mark(structural, item?.part, 'assembly-access');
  }

  const parts = Array.isArray(model?.parts) ? model.parts : [];
  // 父件锚点：别人用 snap.on / mount 指着它，移动它等于把下游全部挪走（改动数会偷偷变大）。
  // 先用一张反向索引把 O(n²) 降成 O(n)：千件模型每次诊断都会走这一段。
  const parentReason = new Map();
  for (const p2 of parts) {
    const on = p2?.snap?.on;
    const mount = p2?.mount;
    if (typeof on === 'string' && on) parentReason.set(on, 'snap-parent');
    if (typeof mount === 'string' && mount && !parentReason.has(mount)) parentReason.set(mount, 'mount-parent');
  }
  for (const p of parts) {
    mark(structural, p?.subassemblyAnchor, 'subassembly-anchor');
    if (typeof p?.id === 'string' && parentReason.has(p.id)) mark(frozen, p.id, parentReason.get(p.id));
  }
  for (const p of parts) {
    if (!p || typeof p.id !== 'string') continue;
    if (p.pose !== undefined) mark(frozen, p.id, 'pose');
    if (p.snot) mark(frozen, p.id, 'snot');
    if (p.up && p.up !== '+y') mark(frozen, p.id, 'non-upright');
    if (Array.isArray(p.at) && !p.at.every(Number.isInteger)) mark(frozen, p.id, 'fractional');
    if (p.allowFloat) mark(frozen, p.id, 'allow-float');
  }

  const structuralSet = new Set(structural);
  const evidenceSet = new Set(evidence);
  const frozenSet = new Set(frozen.filter((id) => !structuralSet.has(id) && !evidenceSet.has(id)));
  const locked = new Set([...evidenceSet, ...structuralSet]);
  return {
    evidence: evidence.sort(),
    structural: structural.sort(),
    frozen: [...frozenSet].sort(),
    locked,
    reasons,
    /** 该件是否允许被本模块移动。 */
    movable: (id) => !locked.has(id) && !frozenSet.has(id),
    /** 该件是否允许被本模块删除。 */
    removable: (id) => !locked.has(id),
  };
}

/* ───────────────────── 零件集合差：改动集合与锁定违规 ───────────────────── */

/**
 * 逐件比较改动前后：`removed/added` 是 id 集合差，`edited` 是**任一字段**变了的件
 * （按稳定键比较，字段序无关），`moved/recolored/replaced` 再把 edited 按语义细分。
 *
 * `changedIds` = removed + added + edited，就是报告里的「改动件数」（changeCount）来源：
 * 一次成功的吸附只会让**一件**的字段变化，删一件只让一件消失，删三件的簇就是 3。
 */
export function diffParts(beforeParts = [], afterParts = []) {
  const before = new Map();
  for (const p of Array.isArray(beforeParts) ? beforeParts : []) if (p?.id) before.set(p.id, p);
  const after = new Map();
  for (const p of Array.isArray(afterParts) ? afterParts : []) if (p?.id) after.set(p.id, p);
  const removed = [...before.keys()].filter((id) => !after.has(id)).sort();
  const added = [...after.keys()].filter((id) => !before.has(id)).sort();
  const edited = [], moved = [], recolored = [], replaced = [];
  for (const [id, a] of before) {
    const b = after.get(id);
    if (!b) continue;
    if (stableKey(a) === stableKey(b)) continue;
    edited.push(id);
    if (a.part !== b.part) replaced.push(id);
    if (a.color !== b.color) recolored.push(id);
    if (stableKey(a.at) !== stableKey(b.at)
      || num(a.rot) !== num(b.rot)
      || (a.up ?? '+y') !== (b.up ?? '+y')
      || num(a.snot) !== num(b.snot)) moved.push(id);
  }
  edited.sort(); moved.sort(); recolored.sort(); replaced.sort();
  return {
    removed, added, edited, moved, recolored, replaced,
    changedIds: [...new Set([...removed, ...added, ...edited])].sort(),
  };
}

/** 锁定件违规：删除 / 换色 / 移动 / 换件号，逐条带 id 与理由（报告直接可用）。 */
export function lockViolations(changes, locks) {
  if (!changes || !locks) return [];
  const out = [];
  const why = (id) => locks.reasons?.get?.(id) ?? null;
  for (const id of changes.removed) {
    if (locks.locked.has(id)) out.push({ id, action: 'remove', reason: why(id) ?? 'locked' });
  }
  for (const id of changes.recolored) {
    if (locks.locked.has(id)) out.push({ id, action: 'recolor', reason: why(id) ?? 'locked' });
  }
  for (const id of changes.replaced) {
    if (locks.locked.has(id)) out.push({ id, action: 'replace', reason: why(id) ?? 'locked' });
  }
  for (const id of changes.moved) {
    if (!locks.movable(id)) out.push({ id, action: 'move', reason: why(id) ?? 'frozen' });
  }
  return out;
}

/* ─────────────────────────── 故障诊断 ─────────────────────────── */

const faultRank = (code) => {
  const i = FAULT_CODES.indexOf(code);
  return i < 0 ? FAULT_CODES.length : i;
};

/**
 * 诊断三类局部故障（只读）。
 *
 * @param {object} model 模型（`.brick.json` 解析后的对象）
 * @param {object} catalog `{ parts, colors }`（与 CLI `cat` 同一份合并目录）
 * @param {object} [opts] `{ limits }`
 * @returns {{report: object, faults: object[], baseline: object, truncated: boolean}}
 *   `report` 是整模的 validate 结果（候选门禁的基线）；`baseline` 是它的多重集键。
 */
export function diagnoseFaults(model, catalog, opts = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const report = validate(model, catalog, VALIDATE_OPTS);
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const byId = new Map(parts.filter((p) => p?.id).map((p) => [p.id, p]));
  const baseline = issueKeysOf(report, byId);
  const faults = [];
  const seen = new Set();
  const push = (code, ids, detail = null) => {
    const key = `${code}|${ids.join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    faults.push({ code, parts: [...ids], detail });
  };

  // ① 悬空：validate 的 floating 逐件拆开（每件各自可定位，且能反映「修一件好一片」）。
  for (const e of report.errors) {
    if (e?.code !== 'floating') continue;
    for (const id of Array.isArray(e.parts) ? e.parts : []) push('floating', [id], { from: 'validate:floating' });
  }

  // ② 碰撞：overlap 是三维实体/整格占用的对，按对成为一个故障。
  for (const e of report.errors) {
    if (e?.code !== 'overlap') continue;
    const ids = (Array.isArray(e.parts) ? e.parts : []).filter((x) => typeof x === 'string');
    if (ids.length < 2) continue;
    push('collision', [...new Set(ids)].sort(), { from: 'validate:overlap' });
  }

  // ③ 扣合偏差：声明的父件与实际配对不一致。
  for (const p of parts) {
    if (!p?.id) continue;
    const parentId = p.snap?.on;
    if (typeof parentId !== 'string' || !parentId) continue;
    const parent = byId.get(parentId);
    if (!parent) { push('mating', [p.id], { kind: 'snap-parent-missing', parent: parentId }); continue; }
    const def = catalog?.parts?.[p.part];
    const pDef = catalog?.parts?.[parent.part];
    if (!def || !pDef) continue;   // 目录缺件由 validate 自己报，不在这里重复
    let connected = false;
    try {
      connected = partsConnected(p, def, parent, pDef);
    } catch (err) {
      push('mating', [p.id], { kind: 'connector-error', parent: parentId, message: String(err?.message ?? err) });
      continue;
    }
    if (!connected) push('mating', [p.id], { kind: 'snap-not-mated', parent: parentId, stud: p.snap?.stud ?? null, receptor: p.snap?.receptor ?? null });
  }
  for (const e of report.errors) {
    if (e?.code !== 'mount-disconnected') continue;
    const ids = (Array.isArray(e.parts) ? e.parts : []).filter((x) => typeof x === 'string');
    if (ids.length < 2) continue;
    push('mating', [ids[0]], { kind: 'mount-not-mated', parent: ids[1], from: 'validate:mount-disconnected' });
  }

  faults.sort((a, b) => faultRank(a.code) - faultRank(b.code)
    || a.parts[0].localeCompare(b.parts[0])
    || (a.parts[1] ?? '').localeCompare(b.parts[1] ?? ''));

  const truncated = faults.length > limits.maxFaults;
  const kept = faults.slice(0, limits.maxFaults).map((f, i) => ({ id: `fault-${String(i + 1).padStart(3, '0')}`, ...f }));
  return { report, faults: kept, baseline, truncated, faultCount: faults.length, limits };
}

/* ─────────────────────────── 候选生成 ─────────────────────────── */

/**
 * 连接器「能不能配」的预筛表。
 *
 * 与 `connectorPairMatches` 的 kind 表逐条对齐，但**故意不判位置邻近**：
 * 位置邻近是「已经扣上了」的判据，不是「可以扣上去」的判据——这里要回答的是后者，
 * 落位坐标由 `snapPart` 算。因此本表只是**预筛**：表里判错的唯一后果是少一条候选
 * （或让 `snapPart` 抛错后跳过），绝不会让一个扣不上的位置被当成合法——
 * `snapPart` 内部会用 `partsConnected`（也就是 `connectorPairMatches`）反向复核。
 *
 * 注意 `stud.dir === rec.dir` 这一条（与 `connectorPairMatches` 同款）：它意味着**同向扣合**。
 * 子件的底孔朝向由它自己的 `up/rot` 决定，所以这里用「子件当前姿态」的连接器做预筛，
 * 天然只会产出「同向」落位；侧凸点上的 SNOT 落位因此不会被枚举（见文件头 `snap` 那条）。
 */
function placementPairOk(stud, rec) {
  if (!stud || !rec) return false;
  if ((stud.kind === 'top' || stud.kind === 'side') && rec.kind === 'antistud') return stud.dir === rec.dir;
  if (stud.kind === 'ball' && rec.kind === 'socket') return true;
  if (stud.kind === 'bar' && rec.kind === 'clip') return true;
  if (stud.kind === 'pin' && (rec.kind === 'hole' || rec.kind === 'axle')) return true;
  if (stud.kind === 'minifig' && rec.kind === 'minifig') return stud.role === 'peg' && rec.role === 'socket';
  if (stud.kind === 'top' && rec.kind === 'minifig') return rec.role === 'socket' && stud.dir === rec.dir;
  return false;
}

/** 包围盒间距（格单位：x/z 以格计，y 由片折成格 ×PLATE）。用于父件预筛与候选排序。 */
function boxGap(a, b) {
  if (!a || !b) return Infinity;
  const dx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
  const dy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1) * PLATE;
  const dz = Math.max(0, a.z0 - b.z1, b.z0 - a.z1);
  return Math.hypot(dx, dy, dz);
}

/**
 * 位移（格；y 由片折成格）：父件凸点世界位 − 子件底孔世界位。
 *
 * 为什么就是「位移」本身：`snapPart` 用「子件放在原点时的底孔」算 `at`，等价于
 * `newAt = 父凸点世界位 − 子底孔相对位`，而子底孔相对位 = 当前世界位 − 子件当前 `at`。
 * 两者相减，`at` 被消除：`newAt − 当前 at = 父凸点世界位 − 子底孔当前世界位`。
 * 所以刚体平移距离不依赖子件当前在哪，直接就是这对连接器的世界间距。
 */
function connectorShift(stud, rec) {
  const dx = num(stud?.pos?.[0]) - num(rec?.pos?.[0]);
  const dy = (num(stud?.pos?.[1]) - num(rec?.pos?.[1])) * PLATE;
  const dz = num(stud?.pos?.[2]) - num(rec?.pos?.[2]);
  return Math.hypot(dx, dy, dz);
}

/** 在候选接收器里挑「位移最小」的那个（同距时按索引小者优先，保证确定性）。 */
function pickNearest(pairs) {
  let best = null;
  for (const item of pairs) {
    if (!best || item.dist < best.dist - EPS || (Math.abs(item.dist - best.dist) <= EPS && item.index < best.index)) best = item;
  }
  return best;
}

/**
 * 枚举「把 target 扣到别的零件上」的落位（按声明优先、位移升序、去重、裁剪）。
 *
 * 只做枚举与排序：返回的 `{parent, stud, receptor, under, up, dist}` 还要交给
 * `editModel` → `snapPart` 才算坐标，因此这里任何近似都不会影响结论的物理正确性。
 */
export function snapPlacements(model, catalog, targetId, opts = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const child = parts.find((p) => p?.id === targetId);
  if (!child) return { placements: [], skipped: [{ reason: 'target-missing' }], skippedCounts: { 'target-missing': 1 } };
  const childDef = catalog?.parts?.[child.part];
  if (!childDef) return { placements: [], skipped: [{ reason: 'target-def-missing' }], skippedCounts: { 'target-def-missing': 1 } };
  let childBox = null, childConn = null;
  try {
    childBox = unionBox(partBoxes(child, childDef));
    childConn = partConnectors(child, childDef);
  } catch (err) {
    return {
      placements: [],
      skipped: [{ reason: 'target-geometry-error', message: String(err?.message ?? err) }],
      skippedCounts: { 'target-geometry-error': 1 },
    };
  }
  const preferred = typeof child.snap?.on === 'string' ? child.snap.on : null;
  // 跳过原因只保留**计数 + 少量样例**：一个 500 件的模型光「父件预算」就会有几百条，
  // 全写进报告会把候选淹掉。判据不变（这些件确实没被考评），只是报告写法收敛。
  const skipped = [];
  const skippedCounts = {};
  const skip = (entry) => {
    skippedCounts[entry.reason] = (skippedCounts[entry.reason] ?? 0) + 1;
    if (skipped.length < 5) skipped.push(entry);
  };
  const parents = [];
  for (const parent of parts) {
    if (!parent?.id || parent.id === targetId) continue;
    const pDef = catalog?.parts?.[parent.part];
    if (!pDef) { skip({ parent: parent.id, reason: 'parent-def-missing' }); continue; }
    let gap = Infinity, pBox = null;
    try {
      pBox = unionBox(partBoxes(parent, pDef));
      gap = boxGap(childBox, pBox);
    } catch (err) {
      skip({ parent: parent.id, reason: 'parent-geometry-error', message: String(err?.message ?? err) });
      continue;
    }
    if (gap > limits.reach && parent.id !== preferred) continue;
    parents.push({ parent, pDef, gap });
  }
  parents.sort((a, b) => a.gap - b.gap || a.parent.id.localeCompare(b.parent.id));
  const considered = parents.slice(0, limits.maxParents);
  const overBudget = parents.slice(limits.maxParents);
  if (overBudget.length) {
    skippedCounts['parent-budget'] = overBudget.length;
    if (skipped.length < 5) skipped.push({ parent: overBudget.map((p) => p.parent.id), reason: 'parent-budget', count: overBudget.length });
  }
  // 声明父件永远在考察范围内：`mating` 故障要先把「声明的那颗凸点」试一遍，
  // 否则预筛半径/父件预算可能把「就应归位的那一件」自己筛掉。
  if (preferred && !considered.some((p) => p.parent.id === preferred)) {
    const hit = parents.find((p) => p.parent.id === preferred);
    if (hit) considered[considered.length - 1] = hit;
  }

  const raw = [];
  const connByParent = new Map();
  for (const { parent, pDef } of considered) {
    let pConn = null;
    try {
      pConn = partConnectors(parent, pDef);
    } catch (err) {
      skip({ parent: parent.id, reason: 'parent-connector-error', message: String(err?.message ?? err) });
      continue;
    }
    connByParent.set(parent.id, pConn);
    // 父件凸点 → 子件底孔（正装）
    for (const stud of pConn.studs ?? []) {
      const options = [];
      for (const rec of childConn.receptors ?? []) {
        if (!placementPairOk(stud, rec)) continue;
        options.push({ index: rec.index, dist: connectorShift(stud, rec) });
      }
      const rec = pickNearest(options);
      if (!rec) continue;
      raw.push({
        parent: parent.id, stud: stud.index, receptor: rec.index, under: false,
        up: stud.dir ?? '+y', dist: rec.dist,
      });
    }
    // 父件反凸点/底孔 → 子件凸点（倒挂）
    for (const hole of pConn.receptors ?? []) {
      const options = [];
      for (const stud of childConn.studs ?? []) {
        if (!placementPairOk(stud, hole)) continue;
        options.push({ index: stud.index, dist: connectorShift(hole, stud) });
      }
      const stud = pickNearest(options);
      if (!stud) continue;
      raw.push({
        parent: parent.id, stud: hole.index, receptor: stud.index, under: true,
        up: hole.dir ?? '+y', dist: stud.dist,
      });
    }
  }

  // 声明落位：把「snap.on + stud + receptor」那对连接器排在首位（声明意图优先试）。
  if (preferred) {
    const conn = connByParent.get(preferred);
    const under = Boolean(child.snap?.under);
    const anchor = under ? conn?.receptors?.[Number(child.snap?.stud ?? 0)] : conn?.studs?.[Number(child.snap?.stud ?? 0)];
    const mine = under ? childConn.studs?.[Number(child.snap?.receptor ?? 0)] : childConn.receptors?.[Number(child.snap?.receptor ?? 0)];
    const ok = under ? placementPairOk(mine, anchor) : placementPairOk(anchor, mine);
    if (ok) {
      raw.unshift({
        parent: preferred, stud: Number(child.snap.stud ?? 0), receptor: Number(child.snap.receptor ?? 0),
        under, up: anchor.dir ?? '+y', dist: connectorShift(anchor, mine), declared: true,
      });
    }
  }

  raw.sort((a, b) => (b.declared ? 1 : 0) - (a.declared ? 1 : 0)
    || a.dist - b.dist
    || a.parent.localeCompare(b.parent)
    || a.stud - b.stud
    || a.receptor - b.receptor
    || Number(a.under) - Number(b.under));
  const seen = new Set();
  const placements = [];
  for (const item of raw) {
    const key = `${item.parent}|${item.stud}|${item.receptor}|${item.under}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 空跳：与当前 `snap` 完全相同、位移又是 0 → 这不是修复，只是把已记录的扣合重记一遍。
    const sameAsDeclared = child.snap && child.snap.on === item.parent
      && Number(child.snap.stud) === item.stud && Number(child.snap.receptor) === item.receptor
      && Boolean(child.snap.under) === Boolean(item.under);
    if (sameAsDeclared && item.dist < 1e-9) continue;
    if (placements.length >= limits.maxPlacements) break;
    placements.push(item);
  }
  return {
    placements,
    skipped,
    skippedCounts,
    child: poseOf(child),
    candidatesScanned: raw.length,
  };
}

/**
 * 悬空簇：目标件与它有**真实扣合**的、同样悬空的邻居（用于 `remove-cluster` 兜底）。
 *
 * 不截断：先把整个局部连通块找全，再由调用方决定「太大了、不准整簇删」。
 * 截断成前 N 件会很危险——那会删掉一个**子集**，留下来的几件却真的变成了孤立浮件。
 */
function floatingCluster(model, catalog, targetId, floatingIds) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const byId = new Map(parts.filter((p) => p?.id).map((p) => [p.id, p]));
  const seed = byId.get(targetId);
  if (!seed) return null;
  const cluster = new Set([targetId]);
  const queue = [targetId];
  while (queue.length) {
    const id = queue.shift();
    const a = byId.get(id);
    const aDef = catalog?.parts?.[a?.part];
    if (!a || !aDef) continue;
    for (const other of parts) {
      if (!other?.id || cluster.has(other.id) || !floatingIds.has(other.id)) continue;
      const bDef = catalog?.parts?.[other.part];
      if (!bDef) continue;
      let connected = false;
      try {
        connected = partsConnected(a, aDef, other, bDef);
      } catch {
        connected = false;   // 几何/连接器缺字段：当作不连通，簇不扩张（保守）
      }
      if (!connected) continue;
      cluster.add(other.id);
      queue.push(other.id);
    }
  }
  if (cluster.size < 2) return null;
  return [...cluster].sort();
}

/**
 * 全流程：诊断 → 生成候选 → 三道门禁 → 排序 → 唯一 `chosen`。
 *
 * @param {object} model 模型对象（不会被修改；所有改动都在副本上）
 * @param {object} catalog `{ parts, colors }`
 * @param {object} [opts] `{ locked, limits, allowRemove, includeModel }`
 * @returns {object} 报告对象（结构见 docs/repair-visible.md 第 4 节）
 */
export function repairVisible(model, catalog, opts = {}) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts)) {
    return invalid('模型无效：缺少 parts 数组');
  }
  if (!catalog || !catalog.parts || typeof catalog.parts !== 'object') {
    return invalid('缺少零件目录 catalog（需要 { parts }）');
  }
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const allowRemove = opts.allowRemove !== false;
  const includeModel = opts.includeModel !== false;
  const locks = resolveLocks(model, { locked: opts.locked });
  const diagnosis = diagnoseFaults(model, catalog, { limits });
  const { report: baselineReport, baseline, faults } = diagnosis;
  const partsById = new Map(model.parts.filter((p) => p?.id).map((p) => [p.id, p]));
  const beforeParts = model.parts.map(poseOf);
  const result = {
    format: REPAIR_FORMAT,
    version: REPAIR_VERSION,
    status: 'no-solution',
    ok: false,
    input: {
      fingerprint: modelFingerprint(model),
      parts: model.parts.length,
      steps: Array.isArray(model.steps) ? model.steps.length : 0,
      name: typeof model.meta?.name === 'string' ? model.meta.name : null,
    },
    policy: {
      validate: { ...VALIDATE_OPTS },
      allowRemove,
      limits: { ...limits },
      families: allowRemove ? [...CANDIDATE_KINDS] : ['snap'],
    },
    locks: {
      evidence: locks.evidence,
      structural: locks.structural,
      frozen: locks.frozen,
      total: locks.locked.size + locks.frozen.length,
      // 逐件理由（id → 可读中文），报告自己把「为什么它不可动」写清楚，不要求人再去翻文档。
      reasonLabels: Object.fromEntries([...locks.reasons.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([id, why]) => [id, LOCK_REASONS[why] ?? why])),
    },
    faults,
    baseline: {
      ok: baselineReport.ok,
      errors: baselineReport.errors.length,
      warnings: baselineReport.warnings.length,
      codes: {
        errors: countCodes(baselineReport.errors),
        warnings: countCodes(baselineReport.warnings),
      },
    },
    parts: beforeParts,
    candidates: [],
    rejected: [],
    chosen: null,
    noSolution: null,
    stats: { parts: model.parts.length, faults: faults.length, faultCount: diagnosis.faultCount, evaluations: 0, accepted: 0, rejected: 0, rejectedListed: 0, truncated: diagnosis.truncated || false },
  };

  let evaluations = 0;
  let budgetExhausted = false;
  const candidates = [];
  // 拒绝明细：同一个 (故障, 种类, 原因) 最多留 3 条样例，**计数始终是全量**——
  // 一个故障件的候选动辄十几条同因拒绝，全留会把报告淹掉；只留计数又会让人怀疑「真的试过了吗」。
  const rejected = [];
  const rejectionCounts = new Map();
  const REJECT_DETAILS_PER_KEY = 3;
  const rejectKey = (r) => `${r.faultId}|${r.kind}|${r.reason}`;
  const pushReject = (item) => {
    const key = rejectKey(item);
    const n = (rejectionCounts.get(key) ?? 0) + 1;
    rejectionCounts.set(key, n);
    if (n <= REJECT_DETAILS_PER_KEY) rejected.push(item);
  };

  const evaluate = ({ fault, kind, ops, under, declared = false, displacement = 0 }) => {
    if (evaluations >= limits.maxEvaluations) { budgetExhausted = true; return null; }
    evaluations++;
    const applied = applyOps(model, catalog, ops);
    if (!applied.ok) {
      pushReject({ faultId: fault.id, kind, ops: ops.map((o) => ({ ...o })), reason: applied.reason, detail: applied.detail });
      return null;
    }
    const afterModel = applied.model;
    const afterReport = applied.report;
    if (!Array.isArray(afterModel.parts) || !afterModel.parts.length) {
      pushReject({ faultId: fault.id, kind, ops: ops.map((o) => ({ ...o })), reason: 'empty-model', detail: null });
      return null;
    }
    const changes = diffParts(model.parts, afterModel.parts);
    if (!changes.changedIds.length) {
      pushReject({ faultId: fault.id, kind, ops: ops.map((o) => ({ ...o })), reason: 'no-change', detail: null });
      return null;
    }
    const declaredIds = new Set(ops.map((o) => o.id));
    const undeclared = changes.changedIds.filter((id) => !declaredIds.has(id));
    if (undeclared.length) {
      pushReject({ faultId: fault.id, kind, ops: ops.map((o) => ({ ...o })), reason: 'undeclared-change', detail: undeclared });
      return null;
    }
    const violations = lockViolations(changes, locks);
    if (violations.length) {
      pushReject({ faultId: fault.id, kind, ops: ops.map((o) => ({ ...o })), reason: 'locked', detail: violations });
      return null;
    }
    const afterById = new Map(afterModel.parts.filter((p) => p?.id).map((p) => [p.id, p]));
    const afterKeys = issueKeysOf(afterReport, afterById);
    // 判定用既有布尔判据 `noNewWarnings`（与 Phase 18 局部搜索同一份），明细用 `newIssueKeys`。
    if (!noNewWarnings(afterKeys.errors, baseline.errors)) {
      const detail = newIssueKeys(baseline.errors, afterKeys.errors);
      pushReject({ faultId: fault.id, kind, ops: ops.map((o) => ({ ...o })), reason: 'new-error', detail: detail.slice(0, 6) });
      return null;
    }
    if (!noNewWarnings(afterKeys.warnings, baseline.warnings)) {
      const detail = newIssueKeys(baseline.warnings, afterKeys.warnings);
      pushReject({ faultId: fault.id, kind, ops: ops.map((o) => ({ ...o })), reason: 'new-warning', detail: detail.slice(0, 6) });
      return null;
    }
    if (!faultResolved(fault, afterReport, afterById, catalog)) {
      pushReject({ faultId: fault.id, kind, ops: ops.map((o) => ({ ...o })), reason: 'fault-remains' });
      return null;
    }
    const remaining = {
      errors: afterReport.errors.length,
      warnings: afterReport.warnings.length,
      floating: (afterReport.errors.filter((e) => e.code === 'floating')[0]?.parts ?? []).length,
      overlap: afterReport.errors.filter((e) => e.code === 'overlap').length,
    };
    const changeLog = changes.changedIds.map((id) => ({
      id,
      op: changes.removed.includes(id) ? 'remove' : 'edit',
      from: beforePartsOf(model, id),
      to: changes.removed.includes(id) ? null : poseOf(afterById.get(id)),
    }));
    const candidate = {
      id: `cand-${String(candidates.length + 1).padStart(3, '0')}`,
      kind,
      faultId: fault.id,
      faultCode: fault.code,
      parts: [...fault.parts],
      under: Boolean(under),
      declared: Boolean(declared),
      changes: changeLog,
      changeCount: changes.changedIds.length,
      displacement: Math.round(displacement * 1e6) / 1e6,
      destructive: kind !== 'snap',
      remaining,
      added: { errors: [], warnings: [] },
      resolved: {
        errors: resolvedCount(baseline.errors, afterKeys.errors),
        warnings: resolvedCount(baseline.warnings, afterKeys.warnings),
      },
      fingerprint: modelFingerprint(afterModel),
      shapeKey: shapeKeyOf(afterModel),
    };
    if (includeModel) candidate.model = afterModel;
    return candidate;
  };

  const push = (candidate) => {
    if (!candidate) return;
    candidates.push(candidate);
  };

  for (const fault of faults) {
    if (evaluations >= limits.maxEvaluations) { budgetExhausted = true; break; }
    const targets = faultTargets(fault);
    let acceptedForFault = 0;
    // 悬空簇：≥2 件抱团浮着的，**不能**只删其中一件——删完剩下的那几件还是浮着，
    // 报告就会把「从 4 件悬空变成 3 件悬空」当成一次「修复」。这种情形只允许整簇删；
    // 单件删除留给「孤立散件」这一种真实场景。
    const floatingIds = fault.code === 'floating'
      ? new Set(faults.filter((f) => f.code === 'floating').map((f) => f.parts[0]))
      : null;
    const cluster = floatingIds ? floatingCluster(model, catalog, fault.parts[0], floatingIds) : null;
    const clusterMode = Boolean(cluster && cluster.length >= 2);
    // 预算按目标件均分：碰撞对有两件，若让第一件吃光 `perFault`，第二件的删除/移动
    // 候选就永远不会被评估——报告看起来「都试过了」，实际只试了一半。
    const perTarget = Math.max(1, Math.floor(limits.perFault / Math.max(1, targets.length)));
    for (const targetId of targets) {
      if (acceptedForFault >= limits.perFault) break;
      let acceptedForTarget = 0;
      const target = partsById.get(targetId);
      if (!target) continue;
      const movable = locks.movable(targetId);
      const removable = allowRemove && locks.removable(targetId);
      if (movable) {
        const { placements, skipped, skippedCounts } = snapPlacements(model, catalog, targetId, { limits });
        if (skippedCounts && Object.keys(skippedCounts).length) {
          pushReject({
            faultId: fault.id, kind: 'snap', ops: [{ op: 'move', id: targetId }],
            reason: 'placement-skipped', detail: { counts: skippedCounts, examples: skipped },
          });
        }
        if (!placements.length) {
          pushReject({ faultId: fault.id, kind: 'snap', ops: [{ op: 'move', id: targetId }], reason: 'no-placement' });
        }
        for (const pl of placements) {
          if (acceptedForTarget >= perTarget || acceptedForFault >= limits.perFault) break;
          const ops = [{ op: 'move', id: targetId, on: pl.parent, stud: pl.stud, receptor: pl.receptor, under: pl.under, up: pl.up }];
          const cand = evaluate({ fault, kind: 'snap', ops, under: pl.under, declared: pl.declared, displacement: pl.dist });
          if (cand) { acceptedForTarget++; acceptedForFault++; push(cand); } else if (budgetExhausted) break;
        }
      } else {
        pushReject({ faultId: fault.id, kind: 'snap', ops: [{ op: 'move', id: targetId }], reason: 'locked', detail: lockReasonsOf(targetId, locks) });
      }
      if (budgetExhausted) break;
      if (!clusterMode) {
        if (removable && acceptedForTarget < perTarget && acceptedForFault < limits.perFault) {
          const ops = [{ op: 'remove', id: targetId }];
          const cand = evaluate({ fault, kind: 'remove', ops });
          if (cand) { acceptedForTarget++; acceptedForFault++; push(cand); }
        } else if (!removable) {
          pushReject({
            faultId: fault.id, kind: 'remove', ops: [{ op: 'remove', id: targetId }],
            reason: allowRemove ? 'locked' : 'remove-disabled',
            detail: allowRemove ? lockReasonsOf(targetId, locks) : null,
          });
        }
      }
      if (budgetExhausted) break;
    }

    // 兜底：整簇删除（仅悬空、仅在没有可接受的吸附候选时）
    if (clusterMode && acceptedForFault === 0 && !budgetExhausted) {
      const ops = cluster.map((id) => ({ op: 'remove', id }));
      if (!allowRemove) {
        pushReject({ faultId: fault.id, kind: 'remove-cluster', ops, reason: 'remove-disabled' });
      } else if (cluster.length > limits.maxClusterRemove) {
        pushReject({
          faultId: fault.id, kind: 'remove-cluster', ops,
          reason: 'cluster-too-large', detail: { size: cluster.length, max: limits.maxClusterRemove },
        });
      } else {
        const blocked = cluster.filter((id) => !locks.removable(id));
        if (blocked.length) {
          pushReject({ faultId: fault.id, kind: 'remove-cluster', ops, reason: 'locked', detail: blocked.map((id) => ({ id, reason: locks.reasons.get(id) ?? 'locked' })) });
        } else {
          const cand = evaluate({ fault, kind: 'remove-cluster', ops });
          if (cand) push(cand);
        }
      }
    }
  }

  // 去重：不同 (父件, 凸点, 底孔) 组合可能落出**几何上完全相同**的模型（只差 `snap` 里
  // 记的是哪颗凸点）。这种两条候选对用户是同一件事，按几何形状键只保留生成顺序里第一条
  // （= 位移最小的那条）；`snap` 保留了这条候选自己真实走过的扣合关系。
  const unique = [];
  const seenShapes = new Set();
  for (const c of candidates) {
    const key = c.shapeKey ?? c.fingerprint.hash;
    if (seenShapes.has(key)) continue;
    seenShapes.add(key);
    unique.push(c);
  }
  unique.sort(compareCandidates);
  // 排序定案后再统一编号（cand-001 就是首选）：id 顺序 = 报告里看到的顺序，
  // 不会出现「只给了 6 条候选却编号到 cand-017」这种让人怀疑漏看了东西的写法。
  result.candidates = unique.slice(0, limits.maxCandidates).map((c, i) => ({ ...c, id: `cand-${String(i + 1).padStart(3, '0')}` }));
  result.rejected = rejected;
  result.stats.evaluations = evaluations;
  result.stats.accepted = candidates.length;
  // `rejected` 是全量计数；`rejectedListed` 是报告里实际列出的明细条数（同因取样 ≤3）。
  result.stats.rejected = [...rejectionCounts.values()].reduce((a, n) => a + n, 0);
  result.stats.rejectedListed = rejected.length;
  result.stats.truncated = result.stats.truncated || budgetExhausted;
  result.stats.budgetExhausted = budgetExhausted;
  result.chosen = result.candidates.length ? result.candidates[0].id : null;
  result.ok = result.candidates.length > 0;
  result.status = result.ok ? 'repair-candidate' : 'no-solution';
  if (!result.ok) {
    result.noSolution = {
      reason: faults.length ? 'no-candidate' : 'no-fault',
      detail: faults.length
        ? (budgetExhausted
          ? '候选预算用尽仍未找到通过全部门禁的改动（truncated=true：这不等于「没有候选」）'
          : '所有候选都被门禁否决（新增错误/新增警告/锁定件改动/故障未解除），逐条原因见 rejected')
        : '模型没有检测到悬空 / 扣合偏差 / 碰撞这类局部结构故障',
      truncated: Boolean(result.stats.truncated),
      perFault: faults.map((f) => ({
        faultId: f.id,
        code: f.code,
        parts: f.parts,
        accepted: candidates.filter((c) => c.faultId === f.id).length,
        rejected: rejectSummary(f.id, rejectionCounts),
      })),
    };
  }
  return result;
}

/* ─────────────────────────── 内部：应用改动 / 判定 ─────────────────────────── */

function invalid(message) {
  return {
    format: REPAIR_FORMAT, version: REPAIR_VERSION, status: 'invalid-input', ok: false,
    error: message, faults: [], candidates: [], rejected: [], chosen: null,
    noSolution: { reason: 'invalid-input', detail: message, truncated: false, perFault: [] },
    stats: { parts: 0, faults: 0, evaluations: 0, accepted: 0, rejected: 0, rejectedListed: 0, truncated: false },
  };
}

function countCodes(list) {
  const out = {};
  for (const item of Array.isArray(list) ? list : []) out[item?.code ?? 'unknown'] = (out[item?.code ?? 'unknown'] ?? 0) + 1;
  return out;
}

function resolvedCount(before, after) {
  let n = 0;
  for (const [key, count] of before) n += Math.max(0, count - (after.get(key) ?? 0));
  return n;
}

function beforePartsOf(model, id) {
  const p = model.parts.find((x) => x?.id === id);
  return poseOf(p);
}

/**
 * 「几何形状键」：每件的 (id, 件号, 颜色, at, rot, up, snot, 步序)，**不含** `snap` / `note`
 * 之类出处字段。只用于判定「两条候选是不是同一个修复」，不参与任何门禁。
 */
function shapeKeyOf(model) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  return JSON.stringify(parts.map((p) => [
    p?.id ?? null, p?.part ?? null, p?.color ?? null, p?.at ?? null,
    p?.rot ?? 0, p?.up ?? '+y', p?.snot ?? 0, p?.step ?? null,
  ]));
}

function lockReasonsOf(id, locks) {
  const reason = locks.reasons?.get?.(id);
  return reason ? [{ id, reason }] : [{ id, reason: locks.locked.has(id) ? 'locked' : 'frozen' }];
}

/** 故障涉及哪些「可移动目标」：碰撞两件都可，悬空/扣合偏差是被定位的那一件。 */
function faultTargets(fault) {
  if (fault.code === 'collision') return [...fault.parts];
  return fault.parts.slice(0, 1);
}

/**
 * 应用改动并返回候选模型 + 它自己的 validate 报告。
 *
 * 单步改动一律走 `editModel`（与 `brickkit edit` 同一条路径，字段写法不会漂移）；
 * 多步删除只在 `remove-cluster` 出现，是纯过滤（不动任何坐标），过滤后跑同一次 validate。
 * 注意**不能**用 `editModel({ rejectOnNewError: true })`：它按「错误文案 + 零件集合」判新增，
 * 悬空从 3 件变 2 件会被它当成新增错误而误杀，所以门禁一律由本模块按**逐件问题键**判
 * （`issueKeysOf` + `noNewWarnings`）。
 */
function applyOps(model, catalog, ops) {
  if (!Array.isArray(ops) || !ops.length) return { ok: false, reason: 'empty-ops', detail: null };
  if (ops.length === 1) {
    const op = ops[0];
    const spec = op.op === 'remove'
      ? { op: 'remove', id: op.id }
      : {
        op: 'move', id: op.id, on: op.on, stud: op.stud, receptor: op.receptor,
        ...(op.under ? { under: true } : {}),
        ...(op.up ? { up: op.up } : {}),
      };
    const edited = editModel(model, catalog, spec, VALIDATE_OPTS);
    if (!edited.ok) return { ok: false, reason: 'edit-rejected', detail: edited.error ?? 'editModel 拒绝该改动' };
    return { ok: true, model: edited.model, report: edited.validation };
  }
  const removeIds = new Set(ops.filter((o) => o.op === 'remove').map((o) => o.id));
  if (removeIds.size !== ops.length) return { ok: false, reason: 'unsupported-multi-op', detail: ops.map((o) => o.op) };
  const parts = clone(model);
  parts.parts = parts.parts.filter((p) => !removeIds.has(p?.id));
  if (parts.parts.length === model.parts.length) return { ok: false, reason: 'no-change', detail: [...removeIds] };
  return { ok: true, model: parts, report: validate(parts, catalog, VALIDATE_OPTS) };
}

/** 目标故障在改动后是否确实消失了。 */
function faultResolved(fault, afterReport, afterById, catalog) {
  if (fault.code === 'floating') {
    const id = fault.parts[0];
    if (!afterById.has(id)) return true;   // 整件删除：故障随件消失
    for (const e of afterReport.errors) {
      if (e?.code === 'floating' && Array.isArray(e.parts) && e.parts.includes(id)) return false;
    }
    return true;
  }
  if (fault.code === 'collision') {
    const pair = new Set(fault.parts);
    if ([...pair].every((id) => !afterById.has(id))) return true;
    for (const e of afterReport.errors) {
      if (e?.code !== 'overlap') continue;
      const ids = new Set(Array.isArray(e.parts) ? e.parts : []);
      if ([...pair].every((id) => ids.has(id))) return false;
    }
    return true;
  }
  if (fault.code === 'mating') {
    const id = fault.parts[0];
    const child = afterById.get(id);
    if (!child) return true;
    const parentId = child.snap?.on;
    if (typeof parentId !== 'string' || !parentId) return true;   // 已无声明，不再算偏差
    const parent = afterById.get(parentId);
    if (!parent) return false;
    const def = catalog?.parts?.[child.part];
    const pDef = catalog?.parts?.[parent.part];
    if (!def || !pDef) return false;
    try {
      return partsConnected(child, def, parent, pDef);
    } catch {
      return false;   // 连接器几何缺字段：无法证明已扣合，按未解除处理（保守）
    }
  }
  return false;
}

/** 候选排序：剩余错误数 → 改动件数 → 剩余警告数 → 种类偏好 → 声明落位优先 → 位移 → 故障序号 → 指纹。
 * 前两项就是任务要求的「按错误与变更数排序」；同分时先比质量信号（警告），
 * 再比「破坏性」（吸附先于删除），再比「是不是把声明的那对连接器扣回去」（恢复原记录
 * 比换个地方搭上更贴近用户意图），再比实际挪了多远（最小改动），最后才是确定性砝码。 */
function compareCandidates(a, b) {
  return (a.remaining?.errors ?? 0) - (b.remaining?.errors ?? 0)
    || a.changeCount - b.changeCount
    || (a.remaining?.warnings ?? 0) - (b.remaining?.warnings ?? 0)
    || CANDIDATE_KINDS.indexOf(a.kind) - CANDIDATE_KINDS.indexOf(b.kind)
    || Number(Boolean(b.declared)) - Number(Boolean(a.declared))
    || (a.displacement ?? 0) - (b.displacement ?? 0)
    || a.faultId.localeCompare(b.faultId)
    || a.fingerprint.hash.localeCompare(b.fingerprint.hash);
}

/** 逐故障的拒绝计数（**全量**，不受 `REJECT_DETAILS_PER_KEY` 的明细取样影响）。 */
function rejectSummary(faultId, counts) {
  const out = {};
  for (const [key, n] of counts) {
    const [fault, , reason] = key.split('|');
    if (fault !== faultId) continue;
    out[reason] = (out[reason] ?? 0) + n;
  }
  return out;
}
