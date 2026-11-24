// 诊断驱动的有限自动修订（photo-revise@1.0.0）：只做 R1 层厚换件与 R4 中央孔洞删除。
//
// 边界（docs/development-photo-loop-plan.md §7 / W7）：
//   - R1 只在「渲染口径」诊断上成立：modelMeanRelWidth > 0 且 |thicknessMismatch| >= 0.18。
//     --no-render 下 modelMeanRelWidth 恒 0（photo-convert.js:742），这类处方一律不可执行——
//     否则 5 条正号处方会把整机薄板换成砖（计划 §7.2(a) 的实测结论）。
//   - 同足印换件只用 §7.2(b) 的 14 对严格形（名字严格是 Brick/Plate W x D，无侧凸点/多盒/空腔），
//     排除 2877（格栅）、3065（无中管）、30136（圆木纹）、52107（侧凸点）、98283（砖纹）等变体。
//   - 输出动作只有 replace / detach；不含 at/rot/candidateId，不新增零件（不手算坐标）。
//     这是计划 §1「不做 R2 尺寸增件」的直接落实：新增件没有位姿，只能手算，违反 AGENTS.md。
//   - SNOT 模型（up != +y / snot>0 / mount / subassembly）与含 mechanisms 的模型整体拒绝自动修订。
//   - 每条动作提交后重新 validate（seamAudit + motionAudit）：0 error 且无新增 warning 才接受；
//     否则丢弃 _workingModel。applyActions 在 committed 后已回写 ctx.state 且不提供回滚
//     （apply.js:272-279、计划 §7.3-5），所以回退只能靠本模块不采纳 _workingModel。
//   - stateHash 永远从「当前模型 + 同一份库存」重算（state.js:124-127），不采信调用方传入值；
//     ctx.stateHash 与 request.stateHash 写同一个值（计划 §7.3-3）。
//   - 库存守恒：每条动作的库存从上一笔已接受事务的 _inventory 继承（apply.js:99 会深拷贝），
//     空库存 / 缺目标件 token 一律拒绝，不依赖 apply.js 的「有记录才校验」缺口（计划 §7.3-2）。
//
// 与 photo-loop 的分工：本模块是纯离线能力层，不读照片、不渲染、不重跑 convert-diagnose。
// 调用方应在每轮修订后重新诊断（层厚已变），本模块只保证「逐条提交 + 逐条严格验收 + 失败回退」。

import crypto from 'node:crypto';
import {
  bom, partBoxes, validate, moduleMap, subOfModule, partModule,
  partConnectors, partsConnected, rotatedSize, partCenter, boxesCollide,
} from './core.js';
import { applyActions } from './actions-v1/apply.js';
import { inspectFromModel } from './actions-v1/state.js';
import { scoreCpuProjection } from './cpu-raster.js';

export const REVISE_PROTOCOL = 'photo-revise@1.0.0';
export const THICKNESS_THRESHOLD = 0.18;
export const RULES = Object.freeze(['R1', 'R4']);
export const OPTIONAL_RULES = Object.freeze(['R2', 'R3']);
export const EXTENDED_RULES = Object.freeze(['R1', 'R2', 'R3', 'R4']);

/** 1×N 悬臂/柱件调长梯级（严格同宽度 1 格标准件，[1, 2, 3, 4, 6, 8, 10, 12]） */
export const ONE_BY_N_BRICKS = Object.freeze(['3005', '3004', '3622', '3010', '3009', '3008', '6111', '6112']);
export const ONE_BY_N_PLATES = Object.freeze(['3024', '3023', '3623', '3710', '3666', '3460', '4477', '60479']);

/** 粗色类 → 默认 LDraw 色号（与 photo-convert.js COLOR_CLASS_TO_LDRAW 同口径，零浏览器依赖） */
const COLOR_CLASS_TO_LDRAW_MAP = Object.freeze({
  黑: 0, 灰: 71, 白: 15, 红: 4, 橙黄: 14, 绿: 2, 蓝: 1, 紫: 31, 粉: 29,
});

/** 镜像对称手性件对（与 builder.js mirror 同口径兜底） */
const CHIRAL_PART_PAIRS = Object.freeze({
  '41769': '41770', '41770': '41769',
  '41767': '41768', '41768': '41767',
  '24299': '24307', '24307': '24299',
  '43722': '43723', '43723': '43722',
  '2436': '2437', '2437': '2436',
});

/** §7.2(b) 的 14 对严格同足印：[Brick, Plate]，每对在运行时按目录逐条核验后才启用 */
export const STRICT_FOOTPRINT_PAIRS = Object.freeze([
  ['2456', '3795'],
  ['3001', '3020'],
  ['3002', '3021'],
  ['3003', '3022'],
  ['3004', '3023'],
  ['3005', '3024'],
  ['3006', '3832'],
  ['3007', '3034'],
  ['3008', '3460'],
  ['3009', '3666'],
  ['3010', '3710'],
  ['3622', '3623'],
  ['6111', '4477'],
  ['6112', '60479'],
]);

const stableStringify = (v) => {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
};
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
const EPS = 1e-9;
const r6 = (v) => Math.round(v * 1e6) / 1e6 || 0;

const normalizeCatalog = (catalog) => {
  if (catalog && catalog.parts) return catalog;
  return { parts: catalog || {}, colors: {} };
};

/**
 * 修订版本哈希：覆盖一切会影响「动作是否仍然合法」的语义。
 *
 * 不能只哈希几何。审查实测过的绕过路径：给模型补 `p.subassembly` / `modules[].subassembly` /
 * `steps` / `meta.allowCollision` 后旧计划仍能穿过 stale 门禁；其中 `meta.allowCollision`
 * 会**放宽** validate（core.js:3059），于是「靠 post-validate 兜底」在那一处失效。
 * 因此这里同时纳入：零件几何/姿态、模块归属与子组件标记、步骤表、allowCollision 豁免表、机关。
 * 仍然不含：meta 的展示字段（name/author/generatedAt/front/...）与 assembly/model 生成元数据。
 */
export function modelRevisionHash(model) {
  const modules = (model?.modules || []).map((m) => ({
    id: m?.id ?? null,
    parent: m?.parent ?? null,
    subassembly: m?.subassembly === true,
  }));
  return sha256(stableStringify({
    parts: (model?.parts || []).map((p) => ({
      id: p.id, part: p.part, color: p.color, at: p.at, rot: p.rot ?? 0,
      up: p.up ?? '+y', snot: p.snot ?? 0, mount: p.mount ?? null,
      module: partModule(p),
      subassembly: p.subassembly ?? null,
      subassemblyAnchor: p.subassemblyAnchor ?? null,
    })),
    modules,
    steps: model?.steps ?? null,
    allowCollision: model?.meta?.allowCollision ?? null,
    mechanisms: model?.mechanisms ?? null,
  }));
}

const SAFE_ID = (s) => String(s).replace(/[^A-Za-z0-9_.:-]/g, '_');

/** 动作 id 的合法形状：compile 产出的是 `[A-Za-z0-9_.:-]`（`SAFE_ID` 归一后），这里同口径。 */
const ACTION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

// ---------------------------------------------------------------- 严格同足印表

const strictPairCache = new WeakMap();

/**
 * 从目录里核验 §7.2(b) 的 14 对严格形。核验不过的对会被丢弃并记入 dropped，
 * 而不是「找不到就退化成近似匹配」——近似匹配正是计划点名的 2877/3065/30136/52107/98283 污染源。
 *
 * **必须传「合并后的目录」**（`mergeCatalogParts(parts-ldraw, parts)` 的结果，与 `cli/brickkit.mjs:37-40`
 * 同口径）。`catalog/parts-ldraw.json` 的零件名是 `"Brick  2 x  4"`（双空格），单独传入会让 14 对
 * 全部核验失败、R1 永远无动作且**不报错**（审查 B21 实测 `pairCount:0, dropped:14`）。
 * 因此 pairCount===0 时额外返回 `catalogError: 'catalog-not-merged'`，编译侧据此整体拒绝。
 *
 * @returns {{ pairCount:number, brickToPlate:Map<string,string>, plateToBrick:Map<string,string>,
 *             dropped:Array, catalogError:string|null, detail:string|null }}
 */
export function strictFootprintPairs(catalog) {
  const cat = normalizeCatalog(catalog);
  if (strictPairCache.has(cat)) return strictPairCache.get(cat);
  const brickToPlate = new Map();
  const plateToBrick = new Map();
  const dropped = [];
  for (const [brickId, plateId] of STRICT_FOOTPRINT_PAIRS) {
    const b = cat.parts?.[brickId];
    const p = cat.parts?.[plateId];
    const bKey = strictFootprintKey(b, 'Brick', 3);
    const pKey = strictFootprintKey(p, 'Plate', 1);
    if (!bKey || !pKey) {
      dropped.push({ brick: brickId, plate: plateId, reason: strictDefect(b, 'Brick', 3) || strictDefect(p, 'Plate', 1) || 'name-not-strict' });
      continue;
    }
    if (bKey !== pKey) {
      dropped.push({ brick: brickId, plate: plateId, reason: `footprint-mismatch:${bKey}!=${pKey}` });
      continue;
    }
    brickToPlate.set(bKey, plateId);
    plateToBrick.set(bKey, brickId);
  }
  const out = {
    pairCount: brickToPlate.size,
    brickToPlate,
    plateToBrick,
    dropped,
    catalogError: brickToPlate.size ? null : 'catalog-not-merged',
    detail: brickToPlate.size ? null
      : '严格同足印 14 对全部核验失败：目录必须是 mergeCatalogParts(parts-ldraw, parts) 的合并结果'
        + '（parts-ldraw 单独使用时零件名是 "Brick  2 x  4" 双空格，不符合严格名）；'
        + `已丢弃 ${dropped.length} 对，首条原因 ${dropped[0]?.reason ?? 'n/a'}`,
  };
  strictPairCache.set(cat, out);
  return out;
}

/** 断言目录是合并目录；不是就抛出显式中文错误（B21 集成陷阱的唯一兜底） */
export function assertMergedCatalog(catalog) {
  const pairs = strictFootprintPairs(catalog);
  if (pairs.catalogError) {
    const err = new Error(`catalog-not-merged：${pairs.detail}`);
    err.code = 'catalog-not-merged';
    throw err;
  }
  return pairs;
}

/** 严格形：名字逐字等于 `Kind W x D`、kind/h 对齐、无 sideStuds/boxes/hollow、非 occupies:false */
function strictDefect(def, kindWord, h) {
  if (!def) return 'missing';
  if (def.occupies === false) return 'not-occupying';
  if (typeof def.name !== 'string') return 'no-name';
  if (def.kind !== (kindWord === 'Brick' ? 'brick' : 'plate')) return `kind=${def.kind}`;
  if (Math.abs((def.h ?? 1) - h) > EPS) return `h=${def.h}`;
  if (Array.isArray(def.sideStuds) && def.sideStuds.length) return 'side-studs';
  if (Array.isArray(def.boxes) && def.boxes.length) return 'boxes';
  if (def.hollow === true) return 'hollow';
  return null;
}

function strictFootprintKey(def, kindWord, h) {
  if (strictDefect(def, kindWord, h)) return null;
  const m = new RegExp(`^${kindWord} (\\d+) x (\\d+)$`).exec(def.name);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 1 || b < 1) return null;
  return `${Math.min(a, b)}x${Math.max(a, b)}`;
}

/** 只认严格 Plate（R4 的候选面），与 strictDefect 同口径 */
function strictPlateKey(def) {
  return strictFootprintKey(def, 'Plate', 1);
}

// ---------------------------------------------------------------- 库存与状态

/**
 * 从模型 BOM 生成库存：同一 (part, color) 的 qty 个 token。
 * token 只承载「一件可用件」的记账身份，不写入模型。
 *
 * **BOM token 带 `inModel: true`**（审查 B17）：模型里已经装着的那件不是备件，不能拿来
 * 「换进来」——否则模型自带 1 件 3001 就能把任意 3020 换成 3001，模型变成 2 件而被消费的却是
 * 那件已经装在身上的件，账实不符。replace 只消费 `spare:` token，除非显式 `allowBomStock:true`。
 * 保留 BOM token 的原因是它参与 stateHash（与 actions-v1 的口径一致）并能记录 detach 释放。
 *
 * spare 用来表达「仓库里另有几件新件」——换件必须消耗真实库存，不能凭空变出一件。
 * 形状：[{ part, color, qty }]；token 前缀 `spare:` 与 BOM token 明显区分，便于日志对账。
 */
export function deriveInventory(model, catalog, spare = []) {
  const cat = normalizeCatalog(catalog);
  let rows;
  try { rows = bom(model, cat); } catch { rows = []; }
  const out = [];
  rows.forEach((row, i) => {
    for (let k = 0; k < row.qty; k++) {
      out.push({
        token: `stock:${row.part}|${row.color}#${i}.${k}`,
        partId: row.part, color: row.color, state: 'available', inModel: true,
      });
    }
  });
  (Array.isArray(spare) ? spare : []).forEach((s, i) => {
    if (!s || typeof s.part !== 'string' || !s.part) return;
    const qty = Number.isFinite(s.qty) ? Math.max(0, Math.floor(s.qty)) : 1;
    for (let k = 0; k < qty; k++) {
      out.push({
        token: `spare:${s.part}|${s.color ?? 0}#${i}.${k}`,
        partId: s.part, color: s.color ?? 0, state: 'available', inModel: false,
      });
    }
  });
  return out;
}

/**
 * 库存摘要（审查 B18）：`actions-v1` 的 stateHash 只覆盖 `[token, state]`（state.js:127），
 * 不含 partId/color，于是「同 token 不同件/色」的两份库存能算出同一个 stateHash。
 * 本摘要覆盖 `token|partId|color|inModel|state`，作为 expectedStateHash 之外的第二道对账。
 */
export function inventoryDigest(inventory) {
  const rows = (Array.isArray(inventory) ? inventory : [])
    .map((i) => `${i?.token ?? ''}|${i?.partId ?? ''}|${i?.color ?? ''}|${i?.inModel === true ? 1 : 0}|${i?.state ?? 'available'}`)
    .sort();
  return sha256(rows.join('\n'));
}

/** token 是否可作为「换进来的新件」被 replace 消费：spare 永远可用，BOM 件默认不可用 */
const isReplaceStock = (rec, allowBomStock) =>
  rec.state !== 'consumed' && (rec.inModel !== true || allowBomStock === true);

/**
 * 用「当前模型 + 同一份库存」重算权威状态与 stateHash。
 * 这个函数是整个修订链路的唯一 hash 来源：ctx.stateHash 与 request.stateHash 都取自它。
 *
 * @returns {{ ok:boolean, code?:string, inventory?:Array, state?:object, stateHash?:string, stats?:object }}
 */
export function buildRevisionState(model, catalog, opts = {}) {
  const cat = normalizeCatalog(catalog);
  let inventory;
  if (opts.inventory === undefined) {
    inventory = deriveInventory(model, cat, opts.spare);
  } else {
    if (!Array.isArray(opts.inventory)) return { ok: false, code: 'inventory-invalid', detail: 'inventory 必须是数组' };
    inventory = clone(opts.inventory);
    const seen = new Set();
    for (const rec of inventory) {
      if (!rec || typeof rec.token !== 'string' || !rec.token || typeof rec.partId !== 'string' || !rec.partId) {
        return { ok: false, code: 'inventory-invalid', detail: '每条库存必须含字符串 token 与 partId' };
      }
      if (seen.has(rec.token)) return { ok: false, code: 'inventory-invalid', detail: `库存 token 重复：${rec.token}` };
      seen.add(rec.token);
    }
  }
  if (!inventory.length) {
    // 计划 §7.6-5：空库存必须拒绝。apply.js 对「完全没有该件号记录」不设门禁（apply.js:649-652），
    // 所以这条硬约束只能在 photo-revise 侧成立，不能指望 applyActions。
    return { ok: false, code: 'inventory-empty', detail: '库存为空：拒绝在无法记账的状态上提交修订' };
  }
  const inspected = inspectFromModel(model, cat, {
    inventory,
    ...(opts.mainRootNodeId ? { mainRootNodeId: opts.mainRootNodeId } : {}),
  });
  return {
    ok: true,
    inventory,
    state: inspected.state,
    stateHash: inspected.stateHash,
    inventoryDigest: inventoryDigest(inventory),
    stats: inspected.stats,
  };
}

// ---------------------------------------------------------------- 诊断证据

const bandProfileOf = (diagnosis) => {
  const lp = diagnosis?.layerProfile;
  if (Array.isArray(lp)) return lp;
  if (Array.isArray(lp?.profile)) return lp.profile;
  if (Array.isArray(diagnosis?.bands)) return diagnosis.bands;
  return [];
};

/**
 * 安装敏感：方向不是竖直朝上、或带 snot/mount/subassembly —— 这类件的位置与扣合不服从
 * 「整格堆叠」假设，逐个换件无法保证不破坏侧向力链，所以既不换它们，也（见下）整体门禁。
 *
 * `subOfModule` 是必须的（审查 B14）：真实模型把子组件写在 `modules:[{id,subassembly:true}]`
 * + `p.module` 上，零件级的 `p.subassembly` 计数为 0（cottage / mecha 实测 partSub 用 modules 表达）。
 * 只看 `p.subassembly` 会让「屋顶/头部」这类整体拼装件被当成普通堆叠件参与换件。
 */
const makeSensitiveCheck = (model) => {
  const mods = moduleMap(model);
  return (p) => {
    if (!p) return true;
    if (p.up !== undefined && p.up !== '+y') return true;
    if (Number(p.snot ?? 0) !== 0) return true;
    if (p.mount) return true;
    if (p.subassembly) return true;
    if (subOfModule(mods, partModule(p))) return true;   // modules[].subassembly 成员
    return false;
  };
};

/** 收集被 mechanisms 引用的全部零件 id */
function mechanismPartIdSet(model) {
  const ids = new Set();
  for (const mech of model?.mechanisms || []) {
    if (!mech || typeof mech !== 'object') continue;
    for (const key of ['parts', 'fixedParts', 'movingParts', 'partIds', 'members']) {
      if (Array.isArray(mech[key])) {
        for (const id of mech[key]) if (typeof id === 'string' && id) ids.add(id);
      }
    }
    if (typeof mech.pivotPart === 'string' && mech.pivotPart) ids.add(mech.pivotPart);
    if (typeof mech.root === 'string' && mech.root) ids.add(mech.root);
    if (typeof mech.module === 'string' && mech.module) {
      for (const p of model?.parts || []) {
        if (partModule(p) === mech.module && p?.id) ids.add(p.id);
      }
    }
  }
  return ids;
}

/**
 * F14：按模块分区模型零件，将纯粹竖直堆叠外壳（`up === '+y'` 且 `snot === 0` 且无机关铰链）
 * 与 SNOT / 铰链 / 子组件敏感模块隔离开，支持只修订可安全重排的堆叠子模块。
 */
export function partitionModelModules(model) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const mods = moduleMap(model);
  const baseSensitive = makeSensitiveCheck(model);
  const mechIds = mechanismPartIdSet(model);
  const isPartSensitive = (p) => baseSensitive(p) || mechIds.has(p?.id);

  const byModule = new Map();
  const unmoduled = [];
  for (const p of parts) {
    if (!p?.id) continue;
    const modId = partModule(p);
    if (modId == null) {
      unmoduled.push(p);
    } else {
      if (!byModule.has(modId)) byModule.set(modId, []);
      byModule.get(modId).push(p);
    }
  }

  const stackModules = [];
  const sensitiveModules = [];
  const stackPartIds = [];
  const sensitivePartIds = [];
  const partToModule = new Map();

  for (const [modId, members] of byModule.entries()) {
    const modSensitive = subOfModule(mods, modId) || members.some((p) => isPartSensitive(p));
    if (modSensitive) {
      sensitiveModules.push(modId);
      for (const p of members) {
        sensitivePartIds.push(p.id);
        partToModule.set(p.id, modId);
      }
    } else {
      stackModules.push(modId);
      for (const p of members) {
        stackPartIds.push(p.id);
        partToModule.set(p.id, modId);
      }
    }
  }

  for (const p of unmoduled) {
    partToModule.set(p.id, null);
    if (isPartSensitive(p)) sensitivePartIds.push(p.id);
    else stackPartIds.push(p.id);
  }

  return {
    stackModules,
    sensitiveModules,
    stackPartIds,
    sensitivePartIds,
    stackPartSet: new Set(stackPartIds),
    sensitivePartSet: new Set(sensitivePartIds),
    mechanismPartIds: [...mechIds],
    partToModule,
  };
}

/**
 * 查询 1×N 严格标准件在梯级上的相邻件号（1×N <-> 1×(N±1)，含 1/2/3/4/6/8/10/12）。
 */
export function stepOneByNPart(partId, delta = 1, catalog = null, opts = {}) {
  if (!delta || !Number.isFinite(delta)) return null;
  const dir = delta > 0 ? 1 : -1;
  const steps = Math.max(1, Math.round(Math.abs(delta)));
  for (const [kind, ladder] of [['brick', ONE_BY_N_BRICKS], ['plate', ONE_BY_N_PLATES]]) {
    const idx = ladder.indexOf(String(partId));
    if (idx < 0) continue;
    const targetIdx = idx + dir * steps;
    if (targetIdx < 0 || targetIdx >= ladder.length) return null;
    const toPart = ladder[targetIdx];
    const spanOf = (id, fallbackSpan) => {
      const def = catalog?.parts?.[id];
      if (Array.isArray(def?.size)) return Math.max(Number(def.size[0]) || 1, Number(def.size[1]) || 1);
      return fallbackSpan;
    };
    const SPAN_BY_IDX = [1, 2, 3, 4, 6, 8, 10, 12];
    const fromSpan = spanOf(partId, SPAN_BY_IDX[idx]);
    const toSpan = spanOf(toPart, SPAN_BY_IDX[targetIdx]);
    if (opts.strictUnitStep && Math.abs(toSpan - fromSpan) !== 1) return null;
    return {
      kind,
      fromPart: String(partId),
      toPart,
      fromSpan,
      toSpan,
      deltaSpan: toSpan - fromSpan,
    };
  }
  return null;
}

/**
 * F15：1×N 悬臂 / 立柱件水平跨度微调，按锚固端自动处理 -x/-z 负向悬臂起点 `at` 内移/外移，
 * 并用 `validate(..., { seamAudit: true, motionAudit: true })` 核验顺砌交错接缝（0 errors 且无新增 seam warning）。
 */
export function adjustCantileverSpan(model, catalog, targetId, deltaSteps = 1, opts = {}) {
  const cat = normalizeCatalog(catalog);
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const idx = parts.findIndex((p) => p?.id === targetId);
  if (idx < 0) return { ok: false, reason: 'target-missing', detail: `找不到实例 ${targetId}` };
  const target = parts[idx];
  if ((target.up && target.up !== '+y') || Number(target.snot ?? 0) !== 0) {
    return { ok: false, reason: 'sensitive-part', detail: `${targetId} 不是竖直堆叠件，不能调整悬臂长度` };
  }
  const stepped = opts.targetPartId
    ? (() => {
      const curDef = cat.parts?.[target.part];
      const nextDef = cat.parts?.[opts.targetPartId];
      if (!curDef || !nextDef) return null;
      const fromSpan = Math.max(curDef.size?.[0] || 1, curDef.size?.[1] || 1);
      const toSpan = Math.max(nextDef.size?.[0] || 1, nextDef.size?.[1] || 1);
      return {
        kind: curDef.kind, fromPart: target.part, toPart: opts.targetPartId,
        fromSpan, toSpan, deltaSpan: toSpan - fromSpan,
      };
    })()
    : stepOneByNPart(target.part, deltaSteps, cat, opts);
  if (!stepped) return { ok: false, reason: 'no-1xN-neighbor', detail: `${target.part} 在 1×N 梯级上没有可用邻接件` };
  const curDef = cat.parts?.[target.part];
  const nextDef = cat.parts?.[stepped.toPart];
  if (!curDef || !nextDef) return { ok: false, reason: 'missing-catalog-def', detail: `目录缺少 ${target.part} 或 ${stepped.toPart}` };

  const curRot = Number(target.rot || 0);
  const [sx, sz] = rotatedSize(curDef, curRot);
  // 若从 1×1 起步需按 opts.axis 决定扩展轴；否则沿原有长度轴扩展
  let spanAxis = opts.axis === 'z' ? 'z' : (opts.axis === 'x' ? 'x' : null);
  let nextRot = curRot;
  if (!spanAxis) {
    if (sz > sx) spanAxis = 'z';
    else spanAxis = 'x';
  }
  if (sx === 1 && sz === 1 && stepped.toSpan > 1) {
    nextRot = spanAxis === 'z' ? 90 : 0;
  }
  const [nx, nz] = rotatedSize(nextDef, nextRot);
  const axisIdx = spanAxis === 'z' ? 2 : 0;
  const oldSpan = spanAxis === 'z' ? sz : sx;
  const newSpan = spanAxis === 'z' ? nz : nx;
  const diffSpan = newSpan - oldSpan;

  // 自动判别外悬端：零件中心落在模型其余零件质心负侧时，外尖朝 -x/-z，故须保持 max 端不动并移动 min 端 at
  let anchorSide = opts.anchorSide || 'auto';
  if (anchorSide === 'auto') {
    const others = parts.filter((p) => p.id !== targetId);
    const bnd = modelBounds({ parts: others.length ? others : parts }, cat);
    if (bnd) {
      const mid = spanAxis === 'z' ? (bnd.minZ + bnd.maxZ) / 2 : (bnd.minX + bnd.maxX) / 2;
      const centerPos = target.at[axisIdx] + oldSpan / 2;
      anchorSide = centerPos < mid - EPS ? 'max' : 'min';
    } else {
      anchorSide = 'min';
    }
  }
  const nextAt = [...target.at];
  if (anchorSide === 'max') {
    nextAt[axisIdx] = r6(nextAt[axisIdx] - diffSpan);
  }

  const nextModel = clone(model);
  nextModel.parts[idx] = {
    ...nextModel.parts[idx],
    part: stepped.toPart,
    at: nextAt,
    rot: nextRot,
  };

  if (opts.skipValidate !== true) {
    const baseVal = validate(model, cat, { seamAudit: true, motionAudit: true });
    const postVal = validate(nextModel, cat, { seamAudit: true, motionAudit: true });
    const addedWarnings = newWarningsOf(baseVal.warnings, postVal.warnings);
    const seamBlock = postVal.errors.length > 0 || addedWarnings.some((w) =>
      w.code === 'seam-disconnected'
      || w.code === 'vertical-through-seam'
      || w.code === 'cantilever-single-stud'
      || w.code === 'stud-intrusion'
    );
    if (seamBlock || (opts.strictNoNewWarnings && addedWarnings.length > 0)) {
      return {
        ok: false,
        reason: 'seam-or-validation-failed',
        detail: postVal.errors[0]?.msg || addedWarnings[0]?.msg || '悬臂调整破坏接缝或支撑关系',
        errors: postVal.errors,
        newWarnings: addedWarnings,
      };
    }
    return {
      ok: true,
      model: nextModel,
      fromPart: stepped.fromPart,
      toPart: stepped.toPart,
      fromAt: [...target.at],
      toAt: nextAt,
      rot: nextRot,
      anchorSide,
      axis: spanAxis,
      validate: postVal,
      newWarnings: addedWarnings,
    };
  }
  return {
    ok: true,
    model: nextModel,
    fromPart: stepped.fromPart,
    toPart: stepped.toPart,
    fromAt: [...target.at],
    toAt: nextAt,
    rot: nextRot,
    anchorSide,
    axis: spanAxis,
  };
}

/** 从 trusted diffReport 抽取 colorMismatchParts 的实例清单（汇总票数，默认剔除 structuralGate 未过且非单元测试的条目） */
function extractTrustedColorMismatchMap(diffReport) {
  const counts = new Map();
  const photos = Array.isArray(diffReport?.photos) ? diffReport.photos : [];
  // 目标色证据（S04）：diff 归因现在会带上「实拍在该零件失配像素上的主导粗色类」。
  // 按票数加权汇总，只有纯度足够高的才算可信——不然一条 51:49 的噪声会把零件改成错色。
  const MIN_PURITY = 0.6;
  const mergeTarget = (cur, item) => {
    const cls = typeof item?.targetColorClass === 'string' ? item.targetColorClass : null;
    const purity = Number(item?.targetColorPurity);
    if (!cls || !Number.isFinite(purity) || purity < MIN_PURITY) return;
    if (COLOR_CLASS_TO_LDRAW_MAP[cls] === undefined) return;
    const weighted = Number(item.count || 1) * purity;
    if (!cur.targetVotes) cur.targetVotes = new Map();
    cur.targetVotes.set(cls, (cur.targetVotes.get(cls) || 0) + weighted);
  };
  const settleTarget = (cur) => {
    if (!cur.targetVotes) return cur;
    let best = null;
    let bestN = 0;
    for (const [cls, n] of cur.targetVotes) if (n > bestN) { best = cls; bestN = n; }
    delete cur.targetVotes;
    if (best) {
      cur.targetColorClass = best;
      cur.targetColor = COLOR_CLASS_TO_LDRAW_MAP[best];
    }
    return cur;
  };
  for (const ph of photos) {
    if (!ph || ph.degraded) continue;
    // 若明确携带了 gate 失败标记且另有通过视角的，不采信失败视角的颜色归因；若唯一测试夹具未写 structuralGate 则放行
    if (ph.structuralGate && ph.structuralGate.passed === false) continue;
    const list = ph.attribution?.colorMismatchParts || [];
    for (const item of list) {
      const pid = item?.part;
      if (!pid) continue;
      const cur = counts.get(pid) || { count: 0, targetColor: null, photoId: ph.id || null };
      cur.count += Number(item.count || 0);
      if (item.targetColor != null && cur.targetColor == null) cur.targetColor = item.targetColor;
      if (ph.targetColor != null && cur.targetColor == null) cur.targetColor = ph.targetColor;
      mergeTarget(cur, item);
      counts.set(pid, cur);
    }
  }
  // 兼容顶层简写格式（单元测试直接传 { colorMismatchParts: [...] }）
  if (Array.isArray(diffReport?.colorMismatchParts)) {
    for (const item of diffReport.colorMismatchParts) {
      const pid = item?.part;
      if (!pid) continue;
      const cur = counts.get(pid) || { count: 0, targetColor: null, photoId: null };
      cur.count += Number(item.count || 1);
      if (item.targetColor != null && cur.targetColor == null) cur.targetColor = item.targetColor;
      mergeTarget(cur, item);
      counts.set(pid, cur);
    }
  }
  for (const [pid, cur] of counts) counts.set(pid, settleTarget(cur));
  return counts;
}

/** 根据零件 Y 坐标从 diagnosis.layerProfile 查实拍主导 LDraw 色号 */
function inferTargetLdrawColorForPart(part, cat, diagnosis, hint = null, opts = {}) {
  if (opts.targetColors && opts.targetColors[part.id] !== undefined) {
    return Number(opts.targetColors[part.id]);
  }
  if (hint?.targetColor != null && Number.isFinite(Number(hint.targetColor))) {
    return Number(hint.targetColor);
  }
  const def = cat.parts?.[part.part];
  let y0 = Number(part.at?.[1] || 0);
  let y1 = y0 + Number(def?.h || 1);
  if (def) {
    try {
      const u = unionBounds(partBoxes(part, def));
      y0 = u.y0;
      y1 = u.y1;
    } catch { /* fallback to at[1]..at[1]+h */ }
  }
  const profile = bandProfileOf(diagnosis);
  let bestBand = null;
  let bestOverlap = 0;
  for (const band of profile) {
    if (!Array.isArray(band?.yPlates) || band.yPlates.length !== 2) continue;
    const blo = Number(band.yPlates[0]);
    const bhi = Number(band.yPlates[1]);
    const overlap = Math.min(y1, bhi) - Math.max(y0, blo);
    if (overlap > bestOverlap + EPS && (band.photoDominantColor || band.missingColors?.[0])) {
      bestOverlap = overlap;
      bestBand = band;
    }
  }
  if (bestBand) {
    const clsName = bestBand.photoDominantColor || bestBand.missingColors?.[0] || null;
    if (clsName && COLOR_CLASS_TO_LDRAW_MAP[clsName] !== undefined) {
      return COLOR_CLASS_TO_LDRAW_MAP[clsName];
    }
  }
  if (Number.isFinite(Number(opts.defaultTargetColor))) return Number(opts.defaultTargetColor);
  return null;
}

/**
 * F16（颜色纠正）：消费 diffReport.colorMismatchParts 与层带实拍主导色，产出仅改 `color`、
 * 保持 `at/rot/up` 位姿完全不变的 R3 修订动作计划（可单独应用，也可并入修订方案）。
 */
export function compileColorCorrections(model, diagnosis, diffReport, catalog, opts = {}) {
  const cat = normalizeCatalog(catalog);
  const sourceModelHash = modelRevisionHash(model);
  const partition = partitionModelModules(model);
  const baseSensitive = makeSensitiveCheck(model);
  const isSensitive = opts.isolateSafeModules === true
    ? (p) => baseSensitive(p) || partition.sensitivePartSet.has(p?.id)
    : baseSensitive;
  const mismatchMap = extractTrustedColorMismatchMap(diffReport);
  const maxActions = Number.isFinite(opts.maxColorActions) ? Math.max(0, Math.floor(opts.maxColorActions)) : 6;
  const minMismatchCount = Number.isFinite(opts.minMismatchCount) ? Number(opts.minMismatchCount) : 1;
  const actions = [];
  const skipped = [];
  const attribution = {};

  const sorted = [...mismatchMap.entries()].sort((a, b) => b[1].count - a[1].count || String(a[0]).localeCompare(String(b[0])));
  for (const [partId, info] of sorted) {
    if (actions.length >= maxActions) break;
    if (info.count < minMismatchCount) continue;
    const part = (model?.parts || []).find((p) => p.id === partId);
    if (!part) {
      skipped.push({ rule: 'R3', nodeId: partId, status: 'skipped', reason: 'target-missing' });
      continue;
    }
    if (isSensitive(part) && opts.allowColorOnSensitive !== true) {
      skipped.push({ rule: 'R3', nodeId: partId, status: 'skipped', reason: 'sensitive-module-isolated' });
      continue;
    }
    const targetColor = inferTargetLdrawColorForPart(part, cat, diagnosis, info, opts);
    if (targetColor == null || String(targetColor) === String(part.color)) {
      skipped.push({ rule: 'R3', nodeId: partId, status: 'skipped', reason: 'no-distinct-target-color' });
      continue;
    }
    const actionId = SAFE_ID(`r3-color-${part.id}`);
    actions.push({
      id: actionId,
      op: 'replace',
      target: { partInstanceId: part.id },
      color: targetColor,
      repair: { replacePartId: part.part },
      note: `R3 颜色纠正 ${part.id} (${part.part}): color ${part.color}→${targetColor} (mismatch=${info.count})`,
    });
    attribution[actionId] = {
      rule: 'R3',
      nodeId: part.id,
      fromPart: part.part,
      toPart: part.part,
      fromColor: part.color,
      color: targetColor,
      mismatchCount: info.count,
      photoId: info.photoId,
      source: 'diff-attribution',
    };
  }

  return {
    ok: actions.length > 0,
    protocolVersion: REVISE_PROTOCOL,
    sourceModelHash,
    planHash: planHashOf(actions, sourceModelHash, [], attribution),
    rules: ['R3'],
    gate: [],
    actions,
    skipped,
    attribution,
  };
}

/**
 * F16（对称补全）：消费 diffReport.missingAdjacentParts，检查缺失像素邻域零件在双侧对称平面
 * （默认模型外框 X 中心，或 opts.axis='z'）是否缺少镜像对件；自动替换手性件对并校验 0 穿模后补齐。
 */
export function completeBilateralSymmetry(model, catalog, diffReport, opts = {}) {
  const cat = normalizeCatalog(catalog);
  const axis = opts.axis === 'z' ? 'z' : 'x';
  const maxAdd = Number.isFinite(opts.maxAdd) ? Math.max(0, Math.floor(opts.maxAdd)) : 4;
  const working = clone(model);
  if (!Array.isArray(working.parts)) working.parts = [];

  const bounds = modelBounds(working, cat);
  if (!bounds) return { ok: false, model: working, added: [], skipped: [{ reason: 'model-bounds-missing' }] };
  const center = Number.isFinite(opts.center)
    ? Number(opts.center)
    : (axis === 'z' ? (bounds.minZ + bounds.maxZ) / 2 : (bounds.minX + bounds.maxX) / 2);

  // 收集 missingAdjacentParts，若未显式提供则全量扫描单侧非中线零件
  const adjSet = new Set();
  for (const ph of diffReport?.photos || []) {
    if (ph?.degraded) continue;
    for (const item of ph?.attribution?.missingAdjacentParts || []) {
      if (item?.part) adjSet.add(item.part);
    }
  }
  for (const item of diffReport?.missingAdjacentParts || []) {
    if (item?.part) adjSet.add(item.part);
  }

  const candidateIds = adjSet.size > 0
    ? [...adjSet]
    : working.parts.map((p) => p.id);

  // S06：敏感模块（SNOT / 机关）里的件不得作为镜像源——必须在**补件之前**排除，
  // 而不是补完再撤回：撤回会留下「已通过 validate 的试算件」痕迹，且机构声明不同步
  // （把件补进 removable 组却不更新 mechanisms）本身就会制造新的结构错误。
  const excludeIds = new Set(Array.isArray(opts.excludeIds) ? opts.excludeIds.map(String) : []);
  const skipped = [];
  const candidates = candidateIds.filter((id) => {
    if (!excludeIds.has(String(id))) return true;
    skipped.push({ id, reason: 'sensitive-module-isolated' });
    return false;
  });

  const added = [];
  const existingBoxes = () => working.parts
    .map((p) => ({ part: p, def: cat.parts?.[p.part], boxes: cat.parts?.[p.part] ? partBoxes(p, cat.parts[p.part]) : [] }));

  for (const pid of candidates) {
    if (added.length >= maxAdd) break;
    const p = working.parts.find((x) => x.id === pid);
    if (!p) continue;
    const def = cat.parts?.[p.part];
    if (!def) continue;
    const c = partCenter(p, def);
    const axisCoord = axis === 'z' ? c[2] : c[0];
    if (Math.abs(axisCoord - center) < 0.25) {
      skipped.push({ id: pid, reason: 'on-symmetry-plane' });
      continue;
    }

    const targetPartNo = CHIRAL_PART_PAIRS[p.part] || def.chiralPair || p.part;
    const targetDef = cat.parts?.[targetPartNo] || def;
    let nextRot = Number(p.rot || 0);
    if (axis === 'x') nextRot = (360 - nextRot) % 360;
    else nextRot = (180 - nextRot + 360) % 360;
    let nextUp = p.up || '+y';
    if (axis === 'x' && (nextUp === '+x' || nextUp === '-x')) nextUp = nextUp === '+x' ? '-x' : '+x';
    if (axis === 'z' && (nextUp === '+z' || nextUp === '-z')) nextUp = nextUp === '+z' ? '-z' : '+z';

    const [sx, sz] = rotatedSize(targetDef, nextRot);
    const mirroredCenter = axis === 'z' ? [c[0], c[1], 2 * center - c[2]] : [2 * center - c[0], c[1], c[2]];
    const nextAt = [
      r6(axis === 'x' ? mirroredCenter[0] - sx / 2 : p.at[0]),
      p.at[1],
      r6(axis === 'z' ? mirroredCenter[2] - sz / 2 : p.at[2]),
    ];

    // 检查镜像位置是否已存在同层同尺寸对件
    const alreadyExists = working.parts.some((other) => {
      const oDef = cat.parts?.[other.part];
      if (!oDef) return false;
      const oc = partCenter(other, oDef);
      return Math.abs(oc[0] - mirroredCenter[0]) < 0.25
        && Math.abs(oc[1] - c[1]) < 0.25
        && Math.abs(oc[2] - mirroredCenter[2]) < 0.25;
    });
    if (alreadyExists) {
      skipped.push({ id: pid, reason: 'mirror-already-present' });
      continue;
    }

    let newId = `sym_${p.id}`;
    let k = 2;
    while (working.parts.some((x) => x.id === newId)) newId = `sym_${p.id}_${k++}`;
    const candidate = {
      id: newId,
      part: targetPartNo,
      color: p.color,
      at: nextAt,
      rot: nextRot,
      up: nextUp,
      ...(p.snot ? { snot: p.snot } : {}),
      ...(opts.step !== undefined ? { step: opts.step } : (p.step !== undefined ? { step: p.step } : {})),
      ...(p.module !== undefined ? { module: p.module } : {}),
    };
    const candBoxes = partBoxes(candidate, targetDef);
    const collides = existingBoxes().some((ex) => ex.boxes.length && boxesCollide(candBoxes, ex.boxes));
    if (collides) {
      skipped.push({ id: pid, reason: 'mirror-collision' });
      continue;
    }

    const trial = clone(working);
    trial.parts.push(candidate);
    if (opts.skipValidate !== true) {
      const baseVal = validate(working, cat, { seamAudit: true, motionAudit: true });
      const postVal = validate(trial, cat, { seamAudit: true, motionAudit: true });
      const addedWarns = newWarningsOf(baseVal.warnings, postVal.warnings);
      if (postVal.errors.length > 0 || (opts.strictNoNewWarnings && addedWarns.length > 0)) {
        skipped.push({ id: pid, reason: 'mirror-validation-failed', detail: postVal.errors[0]?.msg || addedWarns[0]?.msg });
        continue;
      }
    }
    working.parts.push(candidate);
    added.push(candidate);
  }

  return {
    ok: added.length > 0,
    model: working,
    added,
    skipped,
    center,
    axis,
  };
}

/** 不可替换的件本身（轮/离格圆盘）：即使方向朝上也不参与换件，但不构成整体门禁 */
const isUnswappablePart = (def) => Boolean(def?.offGrid || def?.wheel);

/** 命中诊断层带：优先 band 号，其次 yPlates 区间重叠；返回 profile 条目本身 */
function resolveBand(profile, prescription) {
  const bands = Array.isArray(profile) ? profile : [];
  if (Number.isInteger(prescription?.band) && prescription.band > 0) {
    const hit = bands.find((b) => b && b.band === prescription.band);
    if (hit) return hit;
  }
  const range = Array.isArray(prescription?.layerRange) ? prescription.layerRange : null;
  if (!range || range.length !== 2) return null;
  const [lo, hi] = range.map(Number);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return null;
  return bands.find((b) => {
    if (!Array.isArray(b?.yPlates) || b.yPlates.length !== 2) return false;
    const [blo, bhi] = b.yPlates.map(Number);
    return Number.isFinite(blo) && Number.isFinite(bhi) && blo < hi - EPS && bhi > lo + EPS;
  }) || null;
}

/** 用 partBoxes 的 y 区间求交（不靠 step），与 photo-convert.js:724 同口径但带 epsilon */
function partsInBand(model, cat, yLow, yHigh) {
  const out = [];
  for (const p of model?.parts || []) {
    const def = cat.parts?.[p.part];
    if (!def) continue;
    let boxes;
    try { boxes = partBoxes(p, def); } catch { continue; }
    if (!boxes.length) continue;
    const hit = boxes.some((b) => b.y0 < yHigh - EPS && b.y1 > yLow + EPS);
    if (hit) out.push({ part: p, def, boxes });
  }
  return out;
}

function modelBounds(model, cat) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of model?.parts || []) {
    const def = cat.parts?.[p.part];
    if (!def) continue;
    let boxes;
    try { boxes = partBoxes(p, def); } catch { continue; }
    for (const b of boxes) {
      if (b.x0 < minX) minX = b.x0;
      if (b.x1 > maxX) maxX = b.x1;
      if (b.y0 < minY) minY = b.y0;
      if (b.y1 > maxY) maxY = b.y1;
      if (b.z0 < minZ) minZ = b.z0;
      if (b.z1 > maxZ) maxZ = b.z1;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

/** 多盒件的整体 AABB（世界坐标，y 为片） */
function unionBounds(boxes) {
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

/** 中央孔洞来自顶视还是底视：优先按 source photoId 对齐 orthoHole.top/bottom */
function holeSideOf(orthoHole, center) {
  const src = center?.source ?? null;
  const top = orthoHole?.top || null;
  const bottom = orthoHole?.bottom || null;
  if (src && top?.present && top.photoId === src) return 'top';
  if (src && bottom?.present && bottom.photoId === src) return 'bottom';
  if (top?.present && !bottom?.present) return 'top';
  if (bottom?.present && !top?.present) return 'bottom';
  return 'top';
}

/**
 * R4：把 orthoHole.center 编译成「删孔口板」的 detach 动作。
 *
 * 判据只用 `orthoHole.center.present === true`（计划 §7.1/§7.6-5）：
 * `orthoHole.present` 在早期诊断里不存在，用它会静默漏掉全部孔洞处方。
 *
 * 区域取模型包围盒中心 ± (wFrac/hFrac × span / 2)，最小半宽 0.5 格。候选只收「整块足印都落在
 * 区域内」的严格板件——只判中心的话，托住孔洞的大底板（中心恰好是模型中心）也会被删，
 * 那不是挖孔而是拆结构。并且只动正对孔口的表面层，不做穿透开挖。
 */
function compileHoleActions(model, cat, diagnosis, ctx) {
  const actions = [];
  const skipped = [];
  const attribution = {};
  const skip = (entry) => skipped.push({ prescriptionIndex: null, rule: 'R4', ...entry });
  const isSensitive = ctx.isSensitive || makeSensitiveCheck(model);

  const orthoHole = diagnosis?.orthoHole;
  const center = orthoHole?.center;
  if (!orthoHole) return { actions, skipped, attribution };
  if (!center || typeof center !== 'object') {
    skip({ status: 'skipped', reason: 'hole-center-missing', detail: 'orthoHole 缺少 center 结论（present 不是判据，center.present 才是）' });
    return { actions, skipped, attribution };
  }
  if (center.present !== true) return { actions, skipped, attribution };

  const wFrac = Number(center.wFrac);
  const hFrac = Number(center.hFrac);
  if (!(wFrac > 0) || !(hFrac > 0)) {
    skip({ status: 'uncertain', reason: 'hole-region-missing', detail: `center.wFrac/hFrac 无效（${center.wFrac}/${center.hFrac}）` });
    return { actions, skipped, attribution };
  }
  const bounds = modelBounds(model, cat);
  if (!bounds) {
    skip({ status: 'uncertain', reason: 'model-bounds-missing', detail: '模型没有可计算包围盒的零件' });
    return { actions, skipped, attribution };
  }
  if (ctx.budgetLeft <= 0) {
    skip({ status: 'skipped', reason: 'candidate-budget', detail: '动作预算已用尽' });
    return { actions, skipped, attribution };
  }

  const spanX = bounds.maxX - bounds.minX;
  const spanZ = bounds.maxZ - bounds.minZ;
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  const rx = Math.max(0.5, wFrac * spanX / 2);
  const rz = Math.max(0.5, hFrac * spanZ / 2);
  const side = holeSideOf(orthoHole, center);

  // 区域内**所有**几何（不限板件）：用于「孔口是否被压住」的遮挡判定（审查 B20）。
  const allBoxed = [];
  for (const p of model?.parts || []) {
    const def = cat.parts?.[p.part];
    if (!def) continue;
    let boxes;
    try { boxes = partBoxes(p, def); } catch { continue; }
    if (!boxes.length) continue;
    allBoxed.push({ part: p, def, u: unionBounds(boxes) });
  }

  const inRegion = [];
  for (const { part: p, def, u } of allBoxed) {
    if (!strictPlateKey(def)) continue;
    if (isSensitive(p) || isUnswappablePart(def)) continue;
    const contained = u.x0 >= cx - rx - EPS && u.x1 <= cx + rx + EPS
      && u.z0 >= cz - rz - EPS && u.z1 <= cz + rz + EPS;
    if (!contained) continue;
    inRegion.push({ part: p, def, y0: u.y0, y1: u.y1, u });
  }

  if (!inRegion.length) {
    skip({
      status: 'uncertain', reason: 'no-plate-in-hole-region',
      detail: `中央孔洞区域（${side}，cx=${r6(cx)} cz=${r6(cz)} rx=${r6(rx)} rz=${r6(rz)}）内没有整块足印落在其中的严格板件`,
    });
    return { actions, skipped, attribution };
  }

  // 只动正对孔洞的那一层：顶视孔取最顶板层，底视孔取最底板层。
  // 继续往深处挖会变成「穿透整个模型」，收益不明且结构风险不可控（计划 §7.1）。
  const surfaceY = side === 'top'
    ? Math.max(...inRegion.map((c) => c.y1))
    : Math.min(...inRegion.map((c) => c.y0));
  const onSurface = inRegion.filter((c) => Math.abs((side === 'top' ? c.y1 : c.y0) - surfaceY) < EPS);
  const deeper = inRegion.filter((c) => !onSurface.includes(c));
  if (deeper.length) {
    skip({
      status: 'skipped', reason: 'hole-depth-limited',
      detail: `孔洞区域另有 ${deeper.length} 块更深的板（${deeper.slice(0, 6).map((c) => c.part.id).join(',')}），本轮只删正对孔口的一层`,
    });
  }
  onSurface.sort((a, b) => String(a.part.id).localeCompare(String(b.part.id)));

  // 遮挡 / 悬空判定（审查 B20）：与 `apply.js:applyDetach`（:534-546）同口径——拆掉这块板
  // 会不会让别的零件从「有连接」变成「零连接」。只要会，则 applyDetach 必以
  // detach-orphans-parts 拒绝；编译期就该标 hole-covered，而不是白耗一次预算、再把失败
  // 伪装成「引擎拒绝」。这里用同一组连接器判据，不引入新的几何近似。
  const covered = [];
  const removable = [];
  if (onSurface.length) {
    const connOf = new Map();
    for (const { part } of allBoxed) {
      try { connOf.set(part.id, partConnectors(part, cat.parts[part.part])); }
      catch { connOf.set(part.id, { studs: [], receptors: [] }); }
    }
    const fullAdj = new Map();
    for (const { part } of allBoxed) fullAdj.set(part.id, new Set());
    for (let i = 0; i < allBoxed.length; i++) {
      for (let j = i + 1; j < allBoxed.length; j++) {
        const a = allBoxed[i].part, b = allBoxed[j].part;
        let connected = false;
        try {
          connected = partsConnected(a, cat.parts[a.part], b, cat.parts[b.part], connOf.get(a.id), connOf.get(b.id));
        } catch { connected = false; }
        if (connected) {
          fullAdj.get(a.id).add(b.id);
          fullAdj.get(b.id).add(a.id);
        }
      }
    }
    for (const cand of onSurface) {
      const neigh = fullAdj.get(cand.part.id);
      const orphaned = [];
      if (neigh && neigh.size) {
        // 移除单个零件 cand 只影响其邻接点：原度数为 1 的邻居会在拆除后变为零连接
        for (const { part } of allBoxed) {
          if (part.id === cand.part.id) continue;
          if (neigh.has(part.id) && fullAdj.get(part.id).size === 1) orphaned.push(part.id);
        }
      }
      if (orphaned.length) covered.push({ id: cand.part.id, blockers: orphaned });
      else removable.push(cand);
    }
  }
  if (covered.length) {
    skip({
      status: 'skipped', reason: 'hole-covered',
      detail: `孔口有 ${covered.length} 块板被其它零件压住（拆了会让 ${covered.map((c) => `${c.id} 使 ${c.blockers.slice(0, 4).join('+')} 悬空`).join('；')}），不做`,
    });
  }
  if (!removable.length) {
    if (!covered.length) {
      skip({ status: 'uncertain', reason: 'no-plate-in-hole-region', detail: '孔口表面层没有可安全拆除的板件' });
    }
    return { actions, skipped, attribution };
  }

  const take = removable.slice(0, Math.min(ctx.maxHoleParts, ctx.budgetLeft));
  if (take.length < removable.length) {
    skip({ status: 'skipped', reason: 'candidate-budget', detail: `孔口 ${removable.length} 块板，本轮只处理 ${take.length} 块` });
  }
  for (const cand of take) {
    const id = ctx.uniqueActionId(`r4-${cand.part.id}`);
    actions.push({
      id,
      op: 'detach',
      target: { partInstanceId: cand.part.id },
      repair: { detachNodeId: cand.part.id },
      note: `R4 中央孔洞（${side}）删除板件 ${cand.part.id} ${cand.part.part}/${cand.part.color}`,
    });
    attribution[id] = {
      rule: 'R4',
      prescriptionIndex: null,
      nodeId: cand.part.id,
      partId: cand.part.part,
      color: cand.part.color,
      side,
      region: { cx: r6(cx), cz: r6(cz), rx: r6(rx), rz: r6(rz) },
      signal: {
        centerPresent: true,
        wFrac,
        hFrac,
        areaRatio: center.areaRatio ?? null,
        source: center.source ?? null,
      },
    };
  }
  return { actions, skipped, attribution };
}

// ---------------------------------------------------------------- 编译：处方 → 动作

/**
 * 把 convert-diagnose 的处方编译成动作。纯函数：不改模型、不读磁盘、不渲染。
 *
 * @param {object} model brickbuild 0.2 模型
 * @param {object} diagnosis diagnoseConversion 输出（需要 layerProfile.profile 与 orthoHole）
 * @param {object} catalog **必须是合并目录**（`mergeCatalogParts` 结果）；单独传 `parts-ldraw` 会整体拒绝
 * @param {object} [opts] {
 *   maxActions=6, maxReplacePerBand=3, maxHoleParts=4,
 *   allowSnotModel=false, allowMechanismModel=false   // 仅测试/人工复核可显式打开，默认拒绝
 * }
 * @returns {{
 *   ok:boolean, protocolVersion:string, sourceModelHash:string, planHash:string, rules:string[],
 *   gate:string[], actions:object[], skipped:object[], attribution:object, bands:object[],
 *   catalogError:string|null
 * }}
 */
export function compilePrescriptionsToActions(model, diagnosis, catalog, opts = {}) {
  const cat = normalizeCatalog(catalog);
  const pairs = strictFootprintPairs(cat);
  const maxActions = Number.isFinite(opts.maxActions) ? Math.max(0, Math.floor(opts.maxActions)) : 6;
  const maxReplacePerBand = Number.isFinite(opts.maxReplacePerBand) ? Math.max(0, Math.floor(opts.maxReplacePerBand)) : 3;
  const maxHoleParts = Number.isFinite(opts.maxHoleParts) ? Math.max(0, Math.floor(opts.maxHoleParts)) : 4;

  const sourceModelHash = modelRevisionHash(model);
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const prescriptions = Array.isArray(diagnosis?.prescriptions) ? diagnosis.prescriptions : [];
  const profile = bandProfileOf(diagnosis);
  const baseSensitive = makeSensitiveCheck(model);
  const isolateSafeModules = opts.isolateSafeModules === true;
  const partition = isolateSafeModules ? partitionModelModules(model) : null;
  const isSensitive = isolateSafeModules
    ? (p) => baseSensitive(p) || partition.sensitivePartSet.has(p?.id)
    : baseSensitive;

  const gate = [];
  const hasMech = (model?.mechanisms || []).length > 0;
  const hasSens = parts.some((p) => baseSensitive(p));
  if (isolateSafeModules) {
    if (partition.stackPartIds.length === 0) {
      if (hasMech && !opts.allowMechanismModel) gate.push('mechanism-model');
      if (hasSens && !opts.allowSnotModel) gate.push('snot-model');
    }
  } else {
    if (hasMech && !opts.allowMechanismModel) gate.push('mechanism-model');
    if (hasSens && !opts.allowSnotModel) gate.push('snot-model');
  }
  if (pairs.catalogError) gate.push(pairs.catalogError);   // B21：未合并目录不得静默产出零动作

  const actions = [];
  const skipped = [];
  const attribution = {};
  const bands = [];
  const usedActionIds = new Set();
  const usedTargets = new Set();    // B19：同一实例只允许被一条动作选中（R4 与 R1 共享）

  // —— 逐规则证据需求与预算（S04 / FR-03）————————————————————————————————————
  // 每条规则声明**自己**需要的证据，缺证据就 skipped + 机器可读原因；
  // 绝不能用「存在 rendered diagnosis」把全部规则一起拦住或一起放行。
  const useR2 = opts.allowCantileverAdjust === true;
  const useR3 = Boolean(opts.diffReport) && opts.allowColorCorrection !== false;
  const activeRuleIds = [...RULES];
  if (useR2) activeRuleIds.push('R2');
  if (useR3) activeRuleIds.push('R3');
  // 单条规则不得独占全局动作预算：实测（cottage + no-render 诊断）R2 用伪造的 deltaStuds=8
  // 一次吃掉 maxActions=8，R1/R3 永远轮不到。默认按活跃规则数均分，至少给 1 条；
  // 需要精确控制时用 `opts.maxActionsByRule = {R1: 3, R2: 1, ...}` 显式覆盖。
  const ruleCap = (rule) => {
    const explicit = opts.maxActionsByRule?.[rule];
    if (Number.isFinite(explicit)) return Math.max(0, Math.floor(explicit));
    return Math.max(1, Math.floor(maxActions / Math.max(1, activeRuleIds.length)));
  };
  const caps = Object.fromEntries(activeRuleIds.map((r) => [r, ruleCap(r)]));
  /** 每条规则当前已占用的动作数（预算判定的唯一依据）。 */
  const ruleUsed = Object.fromEntries(activeRuleIds.map((r) => [r, 0]));
  /** 该规则还能再产出多少条动作（同时受全局 maxActions 与逐规则上限约束）。 */
  const ruleBudgetLeft = (rule) => Math.max(0, Math.min(caps[rule] - ruleUsed[rule], maxActions - actions.length));
  // 逐规则证据就绪度（只描述「证据在不在」，不描述「能不能改」）。
  const renderThicknessBands = profile.filter((b) => Number.isFinite(Number(b?.modelMeanRelWidth)) && Number(b.modelMeanRelWidth) > 0);
  const cantileverBands = profile.filter((b) => {
    const ds = Number(b?.deltaStuds);
    const minDelta = Number.isFinite(opts.cantileverMinDelta) ? Number(opts.cantileverMinDelta) : 0.8;
    return Number.isFinite(ds) && Math.abs(ds) >= minDelta;
  });
  const colorMismatchCount = useR3 ? extractTrustedColorMismatchMap(opts.diffReport).size : 0;
  const ruleEvidence = {
    R1: {
      rule: 'R1',
      enabled: true,
      requirement: 'rendered-diagnosis:layerProfile[].modelMeanRelWidth > 0 且 |thicknessMismatch| >= 0.18',
      evidencePresent: renderThicknessBands.length > 0,
      detail: renderThicknessBands.length > 0
        ? `${renderThicknessBands.length} 个层带带渲染口径宽度`
        : 'layerProfile.modelMeanRelWidth 全为 0（no-render 诊断）：层厚处方不可执行',
    },
    R2: {
      rule: 'R2',
      enabled: useR2,
      requirement: 'rendered-diagnosis:layerProfile[].modelMeanRelWidth > 0 且 |deltaStuds| 达阈值',
      evidencePresent: useR2 && renderThicknessBands.length > 0 && cantileverBands.length > 0,
      detail: !useR2
        ? '未启用（需要 allowCantileverAdjust=true）'
        : renderThicknessBands.length === 0
          ? 'no-render 诊断下 modelRelWidth=0，deltaStuds 是伪信号：不得据此调整悬臂'
          : cantileverBands.length === 0
            ? '没有层带的 |deltaStuds| 达到阈值'
            : `${cantileverBands.length} 个层带带悬臂宽度差`,
    },
    R3: {
      rule: 'R3',
      enabled: useR3,
      requirement: 'diffReport.attribution[].colorMismatchParts 且能推断目标色',
      evidencePresent: useR3 && colorMismatchCount > 0,
      detail: !useR3
        ? '未启用（需要绑定 diffReport）'
        : colorMismatchCount === 0
          ? 'diffReport 没有可信的颜色归因条目'
          : `${colorMismatchCount} 个实例有颜色归因`,
    },
    R4: {
      rule: 'R4',
      enabled: true,
      requirement: 'diagnosis.orthoHole.center.present === true',
      evidencePresent: diagnosis?.orthoHole?.center?.present === true,
      detail: diagnosis?.orthoHole?.center?.present === true
        ? '正交图检出中央孔洞'
        : '正交图未检出中央孔洞（no-render 诊断通常没有该项）',
    },
  };
  /** 逐规则 enabled / executable / actions / skipped 与原因（S05 对外报告的唯一来源）。 */
  const buildRuleReport = () => activeRuleIds.concat(['R4'].filter((r) => !activeRuleIds.includes(r))).map((rule) => {
    const ev = ruleEvidence[rule] || { enabled: false, evidencePresent: false, requirement: null, detail: null };
    const own = actions.filter((a) => attribution[a.id]?.rule === rule);
    const ownSkips = skipped.filter((s) => s.rule === rule);
    const reasons = [...new Set(ownSkips.map((s) => `${s.status}:${s.reason}`))].sort();
    return {
      rule,
      enabled: ev.enabled !== false,
      evidencePresent: ev.evidencePresent === true,
      executable: ev.enabled !== false && ev.evidencePresent === true,
      requirement: ev.requirement ?? null,
      evidenceDetail: ev.detail ?? null,
      budget: { cap: caps[rule] ?? null, used: ruleUsed[rule] ?? own.length },
      actions: own.length,
      skipped: ownSkips.length,
      reasons,
    };
  });

  const pushSkip = (entry) => skipped.push({
    prescriptionIndex: entry.prescriptionIndex ?? null,
    rule: entry.rule ?? null,
    status: entry.status || 'skipped',
    reason: entry.reason,
    ...(entry.band !== undefined ? { band: entry.band } : {}),
    ...(entry.yPlates ? { yPlates: entry.yPlates } : {}),
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
  });

  const uniqueActionId = (seed) => {
    const base = SAFE_ID(seed);
    let id = base;
    let n = 2;
    while (usedActionIds.has(id)) { id = `${base}.${n++}`; }
    usedActionIds.add(id);
    return id;
  };

  if (gate.length) {
    // 计划 §1：不做 SNOT / 机关模型的自动修订。这里整体拒绝，不逐条猜安全区。
    for (let i = 0; i < prescriptions.length; i++) {
      pushSkip({ prescriptionIndex: i, status: 'skipped', reason: gate[0], detail: `模型门禁：${gate.join('+')}` });
    }
    if (diagnosis?.orthoHole?.center?.present === true) {
      pushSkip({ rule: 'R4', status: 'skipped', reason: gate[0], detail: `模型门禁：${gate.join('+')}` });
    }
    return {
      ok: false, protocolVersion: REVISE_PROTOCOL, sourceModelHash, planHash: planHashOf(actions, sourceModelHash, gate, attribution),
      rules: [...RULES], gate, actions, skipped, attribution, bands, catalogError: pairs.catalogError,
      ruleReport: buildRuleReport(),
    };
  }

  // —— R4 优先：孔洞是拓扑缺陷，先于外观层厚 ——
  const r4 = compileHoleActions(model, cat, diagnosis, {
    maxHoleParts,
    budgetLeft: Math.max(0, Math.min(maxHoleParts, maxActions - actions.length)),
    uniqueActionId,
    isSensitive,
  });
  actions.push(...r4.actions);
  skipped.push(...r4.skipped);
  Object.assign(attribution, r4.attribution);
  ruleUsed.R4 = r4.actions.length;
  for (const a of r4.actions) usedTargets.add(a.target.partInstanceId);   // R4 已占用的实例，R1 不再选

  // —— R1：逐条层厚处方 ——
  const seenBands = new Set();
  for (let i = 0; i < prescriptions.length; i++) {
    const pr = prescriptions[i] || {};
    if (pr.seamBreach === true) {
      pushSkip({ prescriptionIndex: i, rule: 'R1', status: 'skipped', reason: 'seam-not-auto-repaired', detail: '接缝类处方只作为报告项（计划 §7.1）' });
      continue;
    }
    const isBandPrescription = Number.isInteger(pr.band) && pr.band > 0;
    if (!isBandPrescription) {
      pushSkip({ prescriptionIndex: i, rule: 'R1', status: 'skipped', reason: 'non-band-prescription', detail: pr.issue ? String(pr.issue).slice(0, 160) : '非层带处方' });
      continue;
    }
    if (seenBands.has(pr.band)) {
      pushSkip({ prescriptionIndex: i, rule: 'R1', status: 'skipped', reason: 'duplicate-band', band: pr.band });
      continue;
    }
    seenBands.add(pr.band);

    const band = resolveBand(profile, pr);
    if (!band) {
      pushSkip({ prescriptionIndex: i, rule: 'R1', status: 'uncertain', reason: 'band-evidence-missing', band: pr.band, detail: '诊断缺少该层的 layerProfile 条目，无法确认 modelMeanRelWidth' });
      continue;
    }
    const yPlates = Array.isArray(band.yPlates) ? band.yPlates.map(Number) : null;
    const v = Number.isFinite(band.thicknessMismatch) ? Number(band.thicknessMismatch) : Number(pr.thicknessMismatch);
    const modelMeanRelWidth = Number(band.modelMeanRelWidth);
    const bandSummary = {
      prescriptionIndex: i, band: pr.band, yPlates,
      thicknessMismatch: Number.isFinite(v) ? v : null,
      modelMeanRelWidth: Number.isFinite(modelMeanRelWidth) ? modelMeanRelWidth : null,
      photoMeanRelWidth: Number.isFinite(Number(band.photoMeanRelWidth)) ? Number(band.photoMeanRelWidth) : null,
      direction: v > 0 ? 'plate-to-brick' : (v < 0 ? 'brick-to-plate' : null),
      eligible: 0, planned: 0, truncated: false,
    };
    bands.push(bandSummary);

    if (!Number.isFinite(v) || Math.abs(v) < THICKNESS_THRESHOLD) {
      pushSkip({ prescriptionIndex: i, rule: 'R1', status: 'skipped', reason: 'thickness-below-threshold', band: pr.band, yPlates, detail: `|thicknessMismatch|=${Number.isFinite(v) ? Math.abs(v) : 'NaN'} < ${THICKNESS_THRESHOLD}` });
      continue;
    }
    if (!(modelMeanRelWidth > 0)) {
      // 关键硬约束：no-render 下该值恒 0，处方数值全部为正但不可执行（计划 §7.2(a)）
      pushSkip({ prescriptionIndex: i, rule: 'R1', status: 'skipped', reason: 'no-render-thickness', band: pr.band, yPlates, detail: `modelMeanRelWidth=${Number.isFinite(modelMeanRelWidth) ? modelMeanRelWidth : 'missing'}（渲染口径缺失，层厚处方不可执行）` });
      continue;
    }
    if (!yPlates || yPlates.length !== 2 || !Number.isFinite(yPlates[0]) || !Number.isFinite(yPlates[1]) || yPlates[1] <= yPlates[0]) {
      pushSkip({ prescriptionIndex: i, rule: 'R1', status: 'uncertain', reason: 'band-range-missing', band: pr.band, detail: '诊断层带缺少有效 yPlates' });
      continue;
    }

    const wantPlate = v > 0; // v>0：实拍更厚（以板代砖）→ 板换砖；v<0：层厚过满 → 砖换板
    const inBand = partsInBand(model, cat, yPlates[0], yPlates[1]);
    const eligible = [];
    const skippedTargets = [];
    for (const { part, def } of inBand) {
      if (isSensitive(part) || isUnswappablePart(def)) continue;
      const key = wantPlate ? strictPlateKey(def) : strictFootprintKey(def, 'Brick', 3);
      if (!key) continue;
      const counterpart = wantPlate ? pairs.plateToBrick.get(key) : pairs.brickToPlate.get(key);
      if (!counterpart) continue;
      // B19：同一实例必须先被判给一个层带。跨带重叠（3 片高砖同时与 band[1,2]、band[2,3] 相交）
      // 会产生两条指向同件号的 replace：第一条 applied、第二条 apply-rejected，报告看着像
      // 「一条成功一条失败」，实际是重复选件。已选中的实例在此跳过并留痕。
      if (usedTargets.has(part.id)) { skippedTargets.push(part.id); continue; }
      eligible.push({ part, def, counterpart });
    }
    if (skippedTargets.length) {
      bandSummary.duplicateTargets = skippedTargets;
      pushSkip({
        prescriptionIndex: i, rule: 'R1', status: 'skipped', reason: 'duplicate-target', band: pr.band, yPlates,
        detail: `${skippedTargets.length} 件已被前序层带选中（${skippedTargets.slice(0, 6).join(',')}），同一实例只换一次`,
      });
    }
    eligible.sort((a, b) => String(a.part.id).localeCompare(String(b.part.id)));
    bandSummary.eligible = eligible.length;

    if (!eligible.length) {
      pushSkip({
        prescriptionIndex: i, rule: 'R1', status: 'uncertain', reason: 'no-eligible-parts', band: pr.band, yPlates,
        detail: wantPlate
          ? `层内没有「严格 Plate 且存在同足印 Brick」的零件（候选 ${inBand.length} 件）`
          : `层内没有「严格 Brick 且存在同足印 Plate」的零件（候选 ${inBand.length} 件）`,
      });
      continue;
    }

    const quota = Math.min(maxReplacePerBand, ruleBudgetLeft('R1'));
    const take = eligible.slice(0, quota);
    if (take.length < eligible.length) {
      bandSummary.truncated = true;
      pushSkip({ prescriptionIndex: i, rule: 'R1', status: 'skipped', reason: 'candidate-budget', band: pr.band, yPlates, detail: `层内 ${eligible.length} 件可换，本轮只处理 ${take.length} 件（maxReplacePerBand=${maxReplacePerBand}, maxActions=${maxActions}, R1 上限=${caps.R1}）` });
    }
    for (const cand of take) {
      usedTargets.add(cand.part.id);
      const id = uniqueActionId(`r1-b${pr.band}-${cand.part.id}`);
      actions.push({
        id,
        op: 'replace',
        target: { partInstanceId: cand.part.id },
        color: cand.part.color,
        repair: { replacePartId: cand.counterpart },
        note: `R1 层厚 ${wantPlate ? '板→砖' : '砖→板'} band ${pr.band} y[${yPlates[0]}..${yPlates[1]}] v=${v}`,
      });
      ruleUsed.R1 += 1;
      attribution[id] = {
        rule: 'R1', prescriptionIndex: i, band: pr.band, yPlates,
        nodeId: cand.part.id,
        fromPart: cand.part.part,
        toPart: cand.counterpart,
        color: cand.part.color,
        direction: wantPlate ? 'plate-to-brick' : 'brick-to-plate',
        signal: { thicknessMismatch: v, modelMeanRelWidth, photoMeanRelWidth: bandSummary.photoMeanRelWidth },
        diagnosisIssue: pr.issue ? String(pr.issue).slice(0, 300) : null,
      };
      bandSummary.planned += 1;
    }
  }

  // —— R2（可选）：1×N 悬臂 / 立柱宽度微调（opts.allowCantileverAdjust === true 时启用）——
  // 证据门控（S04）：`deltaStuds` 是「实拍与渲染层带宽度差」。no-render 诊断里 modelRelWidth 恒为 0，
  // 于是 deltaStuds 恒等于整幅照片宽度（实测 cottage 得 8），据此调悬臂就是把诊断缺项当成证据。
  // 与 R1 同口径：只有该层带拿到**渲染口径**宽度时 R2 才可执行。
  if (useR2) {
    const minDelta = Number.isFinite(opts.cantileverMinDelta) ? Number(opts.cantileverMinDelta) : 0.8;
    const trialModel = clone(model);
    for (let i = 0; i < profile.length && ruleBudgetLeft('R2') > 0; i++) {
      const band = profile[i];
      if (!band || !Array.isArray(band.yPlates) || band.yPlates.length !== 2) {
        if (band && !Array.isArray(band.yPlates)) pushSkip({ rule: 'R2', status: 'uncertain', reason: 'band-range-missing', band: band.band ?? i + 1, detail: '诊断层带缺少有效 yPlates' });
        continue;
      }
      const ds = Number(band.deltaStuds);
      if (!Number.isFinite(ds) || Math.abs(ds) < minDelta) {
        pushSkip({ rule: 'R2', status: 'skipped', reason: 'delta-below-threshold', band: band.band ?? i + 1, detail: `|deltaStuds|=${Number.isFinite(ds) ? Math.abs(ds) : 'NaN'} < ${minDelta}` });
        continue;
      }
      const modelMeanRelWidth = Number(band.modelMeanRelWidth);
      if (!Number.isFinite(modelMeanRelWidth) || modelMeanRelWidth <= 0) {
        pushSkip({
          rule: 'R2', status: 'skipped', reason: 'no-render-thickness', band: band.band ?? i + 1,
          detail: `modelMeanRelWidth=${Number.isFinite(modelMeanRelWidth) ? modelMeanRelWidth : 'missing'}（渲染口径缺失，deltaStuds=${ds} 是伪信号，不可执行）`,
        });
        continue;
      }
      const deltaSteps = ds > 0 ? 1 : -1;
      const inBand = partsInBand(trialModel, cat, band.yPlates[0], band.yPlates[1])
        .filter(({ part, def }) => !isSensitive(part) && !isUnswappablePart(def) && !usedTargets.has(part.id));
      inBand.sort((a, b) => String(a.part.id).localeCompare(String(b.part.id)));
      let produced = 0;
      for (const { part } of inBand) {
        if (ruleBudgetLeft('R2') <= 0) break;
        const stepped = stepOneByNPart(part.part, deltaSteps, cat);
        if (!stepped) continue;
        const adj = adjustCantileverSpan(trialModel, cat, part.id, deltaSteps, {
          anchorSide: opts.anchorSide || 'auto',
        });
        if (!adj.ok) continue;
        usedTargets.add(part.id);
        const id = uniqueActionId(`r2-b${band.band ?? i + 1}-${part.id}`);
        actions.push({
          id,
          op: 'adjust-span',
          target: { partInstanceId: part.id },
          color: part.color,
          repair: {
            replacePartId: adj.toPart,
            nextAt: adj.toAt,
            nextRot: adj.rot,
            anchorSide: adj.anchorSide,
            deltaSteps,
          },
          note: `R2 悬臂微调 ${part.id}: ${adj.fromPart}→${adj.toPart} (${adj.anchorSide}) band ${band.band ?? i + 1} Δstuds=${ds}`,
        });
        ruleUsed.R2 += 1;
        produced += 1;
        attribution[id] = {
          rule: 'R2',
          band: band.band ?? i + 1,
          yPlates: band.yPlates.map(Number),
          nodeId: part.id,
          fromPart: adj.fromPart,
          toPart: adj.toPart,
          color: part.color,
          signal: { deltaStuds: ds, axis: adj.axis, anchorSide: adj.anchorSide },
        };
        trialModel.parts = adj.model.parts;
      }
      if (!produced) {
        pushSkip({
          rule: 'R2', status: 'uncertain', reason: 'no-eligible-parts', band: band.band ?? i + 1,
          detail: `层带内没有可调整的 1×N 悬臂/立柱（候选 ${inBand.length} 件；须非敏感模块、非轮/离格件、且未被前序规则选中）`,
        });
      }
    }
  }

  // —— R3（可选）：基于 diff 归因的颜色纠正（opts.diffReport 存在且未禁用时启用）——
  if (useR3) {
    const r3Plan = compileColorCorrections(model, diagnosis, opts.diffReport, cat, {
      ...opts,
      maxColorActions: ruleBudgetLeft('R3'),
    });
    for (const a of r3Plan.actions) {
      const nodeId = a.target?.partInstanceId;
      if (!nodeId || usedTargets.has(nodeId)) continue;
      if (ruleBudgetLeft('R3') <= 0) break;
      usedTargets.add(nodeId);
      const id = uniqueActionId(a.id);
      const attr = r3Plan.attribution[a.id];
      const finalAction = { ...a, id };
      actions.push(finalAction);
      ruleUsed.R3 += 1;
      if (attr) attribution[id] = attr;
    }
    for (const sk of r3Plan.skipped || []) skipped.push(sk);
  }

  const activeRules = [...RULES];
  if (useR2) activeRules.push('R2');
  if (useR3) activeRules.push('R3');

  return {
    ok: actions.length > 0,
    protocolVersion: REVISE_PROTOCOL,
    sourceModelHash,
    planHash: planHashOf(actions, sourceModelHash, gate, attribution),
    rules: activeRules,
    gate,
    actions,
    skipped,
    attribution,
    bands,
    catalogError: pairs.catalogError,
    // S05：逐规则 enabled / executable / actions / skipped + 原因码。调用方（执行器/页面）
    // 直接读它渲染「哪条规则跑了、哪条没跑、为什么」——不再靠猜 skipped 数组。
    ruleReport: buildRuleReport(),
    budget: { maxActions, perRule: { ...caps }, used: { ...ruleUsed } },
    ...(isolateSafeModules ? {
      isolated: {
        stackModules: partition.stackModules,
        sensitiveModules: partition.sensitiveModules,
        stackPartIds: partition.stackPartIds,
        sensitivePartIds: partition.sensitivePartIds,
      },
    } : {}),
  };
}

// ---------------------------------------------------------------- 执行：逐条严格验收

const warningMultiset = (warnings) => {
  const m = new Map();
  for (const w of warnings || []) {
    const key = `${w.code}|${[...(w.parts || [])].sort().join(',')}`;
    m.set(key, (m.get(key) || 0) + 1);
  }
  return m;
};

/** 返回 post 中超出 baseline 的 warning（多重集差），空数组 = 无新增 */
function newWarningsOf(baselineWarnings, postWarnings) {
  const base = warningMultiset(baselineWarnings);
  const out = [];
  for (const w of postWarnings || []) {
    const key = `${w.code}|${[...(w.parts || [])].sort().join(',')}`;
    const left = base.get(key) || 0;
    if (left > 0) base.set(key, left - 1);
    else out.push(w);
  }
  return out;
}

const partSnapshot = (p) => ({
  id: p.id, part: p.part, color: p.color, at: [...p.at], rot: p.rot ?? 0, up: p.up ?? '+y', snot: p.snot ?? 0,
});

/**
 * 计划指纹（审查 B16）：sha256(归一化动作 + 归因证据 + sourceModelHash + gate)。
 * 归因里的 region / fromPart / toPart 一并入哈希，避免「动作不变、证据被改」。
 *
 * 注意：哈希只是**完整性**校验，不是**真实性**校验——任何人都能用公开的 `planHashOf` 重算。
 * 真正拦住伪造计划的是 `revalidatePlanActions`：它按目录与模型重新核验每条动作是否属于
 * 白名单规则，与被信任的 compile 走完全相同的判据。
 */
const NORMALIZE_ACTION = (a) => {
  const base = {
    id: a?.id ?? null,
    op: a?.op ?? null,
    target: a?.target?.partInstanceId ?? a?.target?.nodeId ?? null,
    color: a?.color ?? null,
    replacePartId: a?.repair?.replacePartId ?? null,
    detachNodeId: a?.repair?.detachNodeId ?? null,
  };
  if (a?.op === 'adjust-span' || a?.repair?.nextAt !== undefined || a?.repair?.nextRot !== undefined) {
    base.nextAt = a?.repair?.nextAt ?? null;
    base.nextRot = a?.repair?.nextRot ?? null;
  }
  return base;
};
const NORMALIZE_EVIDENCE = (attr) => (attr ? {
  rule: attr.rule ?? null,
  nodeId: attr.nodeId ?? null,
  fromPart: attr.fromPart ?? null,
  toPart: attr.toPart ?? null,
  color: attr.color ?? null,
  side: attr.side ?? null,
  band: attr.band ?? null,
  yPlates: attr.yPlates ?? null,
  region: attr.region ?? null,
  wFrac: attr.signal?.wFrac ?? null,
  hFrac: attr.signal?.hFrac ?? null,
} : null);

export function planHashOf(actions, sourceModelHash, gate, attribution = null) {
  const list = actions || [];
  return sha256(stableStringify({
    sourceModelHash: sourceModelHash ?? null,
    gate: [...(gate || [])],
    actions: list.map(NORMALIZE_ACTION),
    evidence: attribution ? list.map((a) => NORMALIZE_EVIDENCE(attribution[a?.id])) : null,
  }));
}

/**
 * 取动作目标节点，必须与引擎逐 op 的优先级一致，否则形状复核会认错目标：
 *   replace 用 `target.partInstanceId || target.nodeId || repair.detachNodeId`（apply.js:576）
 *   detach 用 `repair.detachNodeId || target.partInstanceId || target.nodeId`（apply.js:517）
 */
const actionNodeId = (action) => {
  if (action?.op === 'detach') {
    return action.repair?.detachNodeId || action.target?.partInstanceId || action.target?.nodeId || null;
  }
  return action?.target?.partInstanceId || action?.target?.nodeId || action?.repair?.detachNodeId || null;
};

/** applyActions 之后的模型形状必须与动作语义完全一致，否则视为引擎异常并拒绝 */
function mutationMatches(before, after, action) {
  const b = before.parts || [];
  const a = after.parts || [];
  const nodeId = actionNodeId(action);
  if (!nodeId) return 'target-missing';
  if (action.op === 'replace') {
    if (a.length !== b.length) return 'part-count-changed';
    const oldIdx = b.findIndex((p) => p.id === nodeId);
    const newIdx = a.findIndex((p) => p.id === nodeId);
    if (oldIdx < 0 || newIdx < 0) return 'target-missing';
    const expectPart = action.repair?.replacePartId || action.partId;
    if (a[newIdx].part !== expectPart) return 'replacement-part-mismatch';
    const oldS = partSnapshot(b[oldIdx]);
    const newS = partSnapshot(a[newIdx]);
    const expectColor = action.color ?? oldS.color;
    if (String(newS.color) !== String(expectColor)) return 'pose-field-changed:color';
    for (const k of ['id', 'rot', 'up', 'snot']) {
      if (String(oldS[k]) !== String(newS[k])) return `pose-field-changed:${k}`;
    }
    if (oldS.at.join(',') !== newS.at.join(',')) return 'pose-field-changed:at';
    return null;
  }
  if (action.op === 'adjust-span') {
    if (a.length !== b.length) return 'part-count-changed';
    const oldIdx = b.findIndex((p) => p.id === nodeId);
    const newIdx = a.findIndex((p) => p.id === nodeId);
    if (oldIdx < 0 || newIdx < 0) return 'target-missing';
    const expectPart = action.repair?.replacePartId || action.partId;
    if (a[newIdx].part !== expectPart) return 'replacement-part-mismatch';
    const oldS = partSnapshot(b[oldIdx]);
    const newS = partSnapshot(a[newIdx]);
    const expectColor = action.color ?? oldS.color;
    if (String(newS.color) !== String(expectColor)) return 'pose-field-changed:color';
    for (const k of ['id', 'up', 'snot']) {
      if (String(oldS[k]) !== String(newS[k])) return `pose-field-changed:${k}`;
    }
    return null;
  }
  if (action.op === 'detach') {
    if (a.length !== b.length - 1) return 'part-count-changed';
    if (a.some((p) => p.id === nodeId)) return 'detached-node-still-present';
    const keep = new Set(a.map((p) => p.id));
    if (b.some((p) => p.id !== nodeId && !keep.has(p.id))) return 'unrelated-part-removed';
    return null;
  }
  return 'unsupported-op';
}

const actionRejection = (action, code, detail, diagnostics = [], extra = {}) => ({
  actionId: action?.id ?? null,
  op: action?.op ?? null,
  status: 'rejected',
  code,
  detail,
  diagnostics: diagnostics.map((d) => ({ code: d.code, msg: d.msg })),
  ...extra,
});

/**
 * 把计划拆成「可执行」与「拒绝」两组（审查 B1/B2）。
 *
 * 设计要点（为什么不能再靠 `Map<actionId, reason>`）：
 *   · **id 是调用方可填的**。旧实现用 `a?.id` 作 key、用 `notDerivable.get(a.id)` 决定是否跳过，
 *     于是「没有 id 的伪造动作」在拒绝表里记成 `#0`、查询时 `get(undefined)` 取不到 → 被当成合规
 *     进入执行（实测能把 3020 换成圆砖、能删掉 p070）。这里改为按**动作对象本身**（索引）决策，
 *     缺 id / id 重复一律拒绝。
 *   · **R4 证据不能自证**。旧实现只看 `plan.attribution[a.id].rule === 'R4'`，而 attribution 就是
 *     计划对象里可被任意填写的内容（伪造 detach 自填一条 R4 归因即可通过）。现在 detach 的合法性
 *     只能由 `diagnosis.orthoHole.center` **重新推导**出来；没有诊断或目标不在推导出的孔口候选集里
 *     → `plan-not-derivable`。attribution 若存在只做一致性核对，不作为证据。
 *
 * @returns {{executable: object[], rejected: {index:number, action:any, actionId:string|null, reason:string}[],
 *            derivation: {r4Targets: string[]}}}
 */
export function partitionPlanActions(model, catalog, plan, { diagnosis = null, diffReport = null, isolateSafeModules = false, allowCantileverAdjust = false, cantileverMinDelta = 0.8 } = {}) {
  const cat = normalizeCatalog(catalog);
  const pairs = strictFootprintPairs(cat);
  const byId = new Map((model?.parts || []).map((p) => [p.id, p]));
  const actions = Array.isArray(plan?.actions) ? plan.actions : [];
  const executable = [];
  const rejected = [];
  const seenIds = new Set();
  const baseSensitive = makeSensitiveCheck(model);
  const partition = isolateSafeModules === true ? partitionModelModules(model) : null;
  const isSensitive = partition
    ? (p) => baseSensitive(p) || partition.sensitivePartSet.has(p?.id)
    : baseSensitive;
  const colorMismatches = diffReport ? extractTrustedColorMismatchMap(diffReport) : null;
  let r4Targets = null;
  let r4Error = null;

  /** R4 候选集：只从诊断 + 当前模型重新推导（与 compile 同一函数，不另立判据）。 */
  const deriveR4Targets = () => {
    if (r4Targets) return r4Targets;
    if (r4Error) return null;
    const center = diagnosis?.orthoHole?.center;
    if (!center || typeof center !== 'object') {
      r4Error = '缺少 orthoHole.center 诊断：R4 证据必须能从诊断重新推导，不得取自调用方 attribution';
      return null;
    }
    if (center.present !== true) {
      r4Error = 'orthoHole.center.present !== true：当前诊断没有孔洞证据，拒绝任何 detach';
      return null;
    }
    try {
      const derived = compileHoleActions(model, cat, diagnosis, {
        maxHoleParts: Number.MAX_SAFE_INTEGER,
        budgetLeft: Number.MAX_SAFE_INTEGER,
        uniqueActionId: (seed) => String(seed),
        isSensitive,
      });
      r4Targets = new Set(derived.actions.map((a) => a.target.partInstanceId));
      return r4Targets;
    } catch (err) {
      r4Error = `R4 证据无法从诊断重新推导：${String(err?.message || err).slice(0, 200)}`;
      return null;
    }
  };

  actions.forEach((a, index) => {
    const push = (reason) => rejected.push({
      index,
      action: a,
      actionId: a && typeof a === 'object' && typeof a.id === 'string' && a.id ? a.id : null,
      reason,
    });
    if (!a || typeof a !== 'object' || Array.isArray(a)) return push('动作不是对象');
    if (typeof a.id !== 'string' || !ACTION_ID_RE.test(a.id)) return push('动作缺少唯一的非空 id（不可校验的动作不得执行）');
    if (seenIds.has(a.id)) return push(`动作 id 重复：${a.id}`);
    seenIds.add(a.id);
    const nodeId = actionNodeId(a);
    const allowedOp = a.op === 'replace' || a.op === 'detach' || (a.op === 'adjust-span' && allowCantileverAdjust === true);
    if (!allowedOp) return push(`op=${a.op} 不在白名单（只允许 replace / detach）`);
    if (!nodeId) return push('缺少 target.partInstanceId');
    const cur = byId.get(nodeId);
    if (!cur) return push(`目标实例 ${nodeId} 不在模型中`);
    if (partition && partition.sensitivePartSet.has(nodeId)) {
      return push(`目标 ${nodeId} 属于已隔离的敏感模块`);
    }
    const def = cat.parts?.[cur.part];
    if (!def) return push(`目标实例 ${nodeId} 的件号 ${cur.part} 不在目录中`);

    if (a.op === 'adjust-span') {
      if (cur.up !== undefined && cur.up !== '+y') return push(`目标 ${nodeId} 是 SNOT 安装（up=${cur.up}）`);
      if (Number(cur.snot ?? 0) !== 0) return push(`目标 ${nodeId} 带 snot=${cur.snot}`);
      const deltaSteps = Number(a.repair?.deltaSteps ?? 1);
      const stepped = stepOneByNPart(cur.part, deltaSteps, cat);
      const toPart = a.repair?.replacePartId ?? a.partId;
      if (!stepped || toPart !== stepped.toPart) {
        return push(`adjust-span ${cur.part}→${toPart} 不是 1×N 梯级相邻件`);
      }
      const profile = bandProfileOf(diagnosis);
      const boxes = (() => { try { return partBoxes(cur, def); } catch { return []; } })();
      const bandHit = boxes.length && profile.some((b) =>
        Array.isArray(b?.yPlates) && b.yPlates.length === 2
        && Number.isFinite(Number(b.deltaStuds)) && Math.abs(Number(b.deltaStuds)) >= cantileverMinDelta
        && boxes.some((bx) => bx.y0 < b.yPlates[1] - EPS && bx.y1 > b.yPlates[0] + EPS));
      if (!bandHit) {
        return push(`adjust-span ${nodeId} 缺少带宽 Δstuds 诊断证据`);
      }
      // 与 compile 同口径（S04）：该层带还必须拿到**渲染口径**宽度。
      // no-render 诊断里 modelMeanRelWidth 恒为 0，deltaStuds 退化成「整幅照片宽度」——
      // 那不是证据。执行侧若不同步这条门控，就会出现「compile 拒绝、执行侧放行」的口径漂移。
      const renderEvidence = profile.some((b) =>
        Array.isArray(b?.yPlates) && b.yPlates.length === 2
        && Number.isFinite(Number(b.modelMeanRelWidth)) && Number(b.modelMeanRelWidth) > 0
        && boxes.some((bx) => bx.y0 < b.yPlates[1] - EPS && bx.y1 > b.yPlates[0] + EPS));
      if (!renderEvidence) {
        return push(`adjust-span ${nodeId} 所在层带缺渲染口径厚度证据（modelMeanRelWidth<=0：no-render 诊断下 deltaStuds 不可信）`);
      }
      return executable.push(a);
    }

    if (a.op === 'replace') {
      const toPart = a.repair?.replacePartId ?? a.partId;
      if (!toPart) return push('replace 缺少 repair.replacePartId');
      const attr = plan?.attribution?.[a.id];
      const isColorOnly = toPart === cur.part
        && a.color !== undefined && a.color !== null
        && String(a.color) !== String(cur.color)
        && attr?.rule === 'R3';
      if (isColorOnly) {
        if (!colorMismatches) return push('缺少 diffReport 证据：R3 改色必须由 colorMismatchParts 重新推导');
        if (!colorMismatches.has(nodeId)) return push(`R3 改色目标 ${nodeId} 不在 diffReport.colorMismatchParts 内`);
        if (cur.up !== undefined && cur.up !== '+y') return push(`目标 ${nodeId} 是 SNOT 安装（up=${cur.up}）`);
        if (Number(cur.snot ?? 0) !== 0) return push(`目标 ${nodeId} 带 snot=${cur.snot}`);
        return executable.push(a);
      }
      const plateKey = strictPlateKey(def);
      const brickKey = strictFootprintKey(def, 'Brick', 3);
      let expect = null;
      if (plateKey) expect = pairs.plateToBrick.get(plateKey) ?? null;
      else if (brickKey) expect = pairs.brickToPlate.get(brickKey) ?? null;
      if (!expect) return push(`目标 ${nodeId}（${cur.part}）不是严格 Brick/Plate，不能参与同足印换件`);
      if (toPart !== expect) return push(`replace ${cur.part}→${toPart} 不是严格同足印对手件（应为 ${expect}）`);
      if (a.color !== undefined && a.color !== null && String(a.color) !== String(cur.color)) {
        return push(`replace 同时改色（${cur.color}→${a.color}）：换件必须沿用原实例颜色`);
      }
      if (cur.up !== undefined && cur.up !== '+y') return push(`目标 ${nodeId} 是 SNOT 安装（up=${cur.up}）`);
      if (Number(cur.snot ?? 0) !== 0) return push(`目标 ${nodeId} 带 snot=${cur.snot}`);
      return executable.push(a);
    }

    // detach：严格 Plate + 必须能由诊断重新推导出「该实例属于孔口候选」
    if (!strictPlateKey(def)) return push(`detach 目标 ${nodeId}（${cur.part}）不是严格 Plate，R4 只拆板`);
    const targets = deriveR4Targets();
    if (!targets) return push(r4Error || 'R4 证据无法从诊断重新推导');
    if (!targets.has(nodeId)) {
      return push(`detach ${nodeId} 不在诊断可推导的孔口候选集内（R4 只删 orthoHole.center 命中的表面板）`);
    }
    // attribution 只做一致性核对：写了就必须一致，但**不写也不能**当作证据。
    const attr = plan?.attribution?.[a.id];
    if (attr && (attr.rule !== 'R4' || attr.nodeId !== nodeId)) {
      return push(`detach ${a.id} 的归因与目标不一致（rule=${attr.rule ?? 'null'} nodeId=${attr.nodeId ?? 'null'}）`);
    }
    return executable.push(a);
  });

  return { executable, rejected, derivation: { r4Targets: r4Targets ? [...r4Targets] : [] } };
}

/**
 * 重新核验计划里每条动作是否仍然属于白名单语义（审查 B16 的核心修复；B1/B2 后改为
 * `partitionPlanActions` 的 Map 视图，保留给测试与调用方做「哪些动作不可推导」的查询）。
 *
 * @returns {Map<string,string>} actionId（缺失 id 时用 `#<索引>`）→ 拒绝原因；未出现在 map 里的动作视为通过
 */
export function revalidatePlanActions(model, catalog, plan, opts = {}) {
  const { rejected } = partitionPlanActions(model, catalog, plan, opts);
  const bad = new Map();
  for (const r of rejected) bad.set(r.actionId ?? `#${r.index}`, r.reason);
  return bad;
}

/**
 * 逐条执行编译好的修订动作。每条动作都：
 *   1) 从「当前模型 + 同一份库存」重算 state/stateHash（不采信调用方 hash）；
 *   2) 显式挑新件 token（空库存/缺件直接拒绝，不绕过 apply.js 的库存缺口）；
 *   3) applyActions 提交；
 *   4) 复核模型形状（替换保姿态、删除只删目标）；
 *   5) 用提交后的模型 + 提交后的库存重算 hash，必须等于 stateHashAfter；
 *   6) validate(seamAudit + motionAudit)：0 error 且无新增 warning 才接受，否则丢弃 _workingModel。
 *
 * @param {object} model
 * @param {object} catalog
 * @param {object} plan compilePrescriptionsToActions 的输出
 * @param {object} [opts] { repairMode=true, inventory?, expectedStateHash?, taskId?, mainRootNodeId? }
 */
export function applyRevisionActions(model, catalog, plan, opts = {}) {
  const cat = normalizeCatalog(catalog);
  const original = clone(model);
  let workingModel = clone(model);
  const provenance = { plan: plan || null };

  const applied = [];
  const rejected = [];
  const baseSkipped = Array.isArray(plan?.skipped) ? plan.skipped : [];
  const actions = Array.isArray(plan?.actions) ? plan.actions : [];

  let stateHashBefore = null;
  let currentInventory = null;
  let currentInventorySource = null;   // 'bom' | 'bom+spare' | 'explicit'
  let pre = null;                      // 起始重算结果（finish 里用它取 inventoryDigestBefore）

  const finish = (status) => {
    let stateHashAfter = null;
    let inventoryDigestAfter = null;
    if (currentInventory) {
      try {
        const built = buildRevisionState(workingModel, cat, {
          ...(opts.mainRootNodeId ? { mainRootNodeId: opts.mainRootNodeId } : {}),
          inventory: currentInventory,
        });
        stateHashAfter = built.ok ? built.stateHash : null;
        inventoryDigestAfter = built.ok ? built.inventoryDigest : null;
      } catch { stateHashAfter = null; inventoryDigestAfter = null; }
    }
    return {
      protocolVersion: REVISE_PROTOCOL,
      ok: status === 'applied' || status === 'partial',
      status,
      changed: applied.length,
      model: workingModel,
      before: original,
      applied,
      rejected,
      skipped: baseSkipped,
      attribution: plan?.attribution || {},
      gate: Array.isArray(plan?.gate) ? plan.gate : [],
      catalogError: plan?.catalogError ?? null,
      sourceModelHash: plan?.sourceModelHash ?? null,
      planHash: plan?.planHash ?? null,
      stateHashBefore,
      stateHashAfter,
      inventoryDigestBefore: pre?.ok ? pre.inventoryDigest : null,
      inventoryDigestAfter,
      inventory: currentInventory,
      inventorySource: currentInventorySource,
      ...provenance,
    };
  };

  if (!actions.length) {
    const built = (() => {
      try { return buildRevisionState(workingModel, cat, opts); } catch { return { ok: false }; }
    })();
    if (built.ok) {
      pre = built;
      stateHashBefore = built.stateHash;
      currentInventory = built.inventory;
      currentInventorySource = opts.inventory === undefined ? (Array.isArray(opts.spare) && opts.spare.length ? 'bom+spare' : 'bom') : 'explicit';
    }
    return finish('no-action');
  }

  // 起始 hash：先按「当前模型 + 调用方库存（无则 BOM）」重算一次，失败路径也带上真实值，
  // 便于调用方对账。绝不采信调用方传入的 hash 值。
  const initialInventory = Array.isArray(opts.inventory) ? clone(opts.inventory) : deriveInventory(workingModel, cat, opts.spare);
  pre = buildRevisionState(workingModel, cat, {
    inventory: initialInventory,
    ...(opts.mainRootNodeId ? { mainRootNodeId: opts.mainRootNodeId } : {}),
  });
  if (pre.ok) {
    stateHashBefore = pre.stateHash;
    currentInventory = pre.inventory;
    currentInventorySource = Array.isArray(opts.inventory)
      ? 'explicit'
      : (Array.isArray(opts.spare) && opts.spare.length ? 'bom+spare' : 'bom');
  }

  if (opts.repairMode === false) {
    for (const a of actions) rejected.push(actionRejection(a, 'repair-not-allowed', 'replace/detach 只在 repairMode:true 下执行'));
    return finish('rejected');
  }

  // —— 计划完整性（审查 B16）——
  // ① gate 非空即「整体拒绝」，即使调用方塞了动作也一条都不执行（compile 的语义必须被执行侧复现）。
  // ② planHash 必填且复算相符：缺失或不等 → 整个计划 rejected/plan-tampered。
  // ③ 逐条重新推导动作语义（白名单 op / 严格同足印对手件 / 颜色沿用 / detach 必须是 R4 板）。
  const planGate = Array.isArray(plan?.gate) ? plan.gate : [];
  if (planGate.length) {
    for (const a of actions) {
      rejected.push(actionRejection(a, 'plan-gated', `计划声明了模型门禁 ${planGate.join('+')}，不得携带任何动作`));
    }
    return finish('rejected');
  }
  if (typeof plan?.planHash !== 'string' || !plan.planHash) {
    for (const a of actions) {
      rejected.push(actionRejection(a, 'plan-hash-missing', '计划缺少 planHash：只接受 compilePrescriptionsToActions 的产物'));
    }
    return finish('rejected');
  }
  const expectPlanHash = planHashOf(actions, plan?.sourceModelHash ?? null, planGate, plan?.attribution || null);
  if (expectPlanHash !== plan.planHash) {
    for (const a of actions) {
      rejected.push(actionRejection(a, 'plan-tampered', `计划完整性不符：复算 ${expectPlanHash} != 声明 ${plan.planHash}`));
    }
    return finish('rejected');
  }
  // 版本检查必须早于「动作语义重新推导」：模型被改时，最精确的归因是 stale-model-version，
  // 而不是笼统的 plan-not-derivable（后者会让调用方以为是计划被伪造）。
  if (plan.sourceModelHash !== modelRevisionHash(workingModel)) {
    for (const a of actions) rejected.push(actionRejection(a, 'stale-model-version', '计划生成后模型已被修改：拒绝在旧版本上执行旧动作'));
    return finish('rejected');
  }
  // 越权动作必须**真的被剔除**（审查 F1/B1/B2）。这里按动作对象（索引）分区，不看调用方可填的
  // id；detach 的 R4 证据只能由 diagnosis 重新推导（`partitionPlanActions`）。
  const partition = partitionPlanActions(workingModel, cat, plan, {
    diagnosis: opts.diagnosis ?? null,
    diffReport: opts.diffReport ?? null,
    isolateSafeModules: opts.isolateSafeModules === true,
    allowCantileverAdjust: opts.allowCantileverAdjust === true,
  });
  let executable = actions;
  if (partition.rejected.length) {
    // 只拒具体越权的那几条；其余合规动作仍可继续（partial 语义），但绝不因「大部分合规」而放过越权条目。
    for (const r of partition.rejected) rejected.push(actionRejection(r.action, 'plan-not-derivable', r.reason));
    executable = partition.executable;
    if (!executable.length) return finish('rejected');
  }
  if (!Array.isArray(opts.inventory) && opts.inventory !== undefined) {
    for (const a of actions) rejected.push(actionRejection(a, 'inventory-invalid', 'inventory 必须是数组'));
    return finish('rejected');
  }

  // 初始库存：调用方显式给的优先（含空数组，空数组必须拒绝而不是回退 BOM），否则从 BOM 派生
  const initial = pre;
  if (!initial.ok) {
    for (const a of actions) rejected.push(actionRejection(a, initial.code, initial.detail));
    return finish('rejected');
  }
  if (opts.expectedStateHash !== undefined && opts.expectedStateHash !== initial.stateHash) {
    // 调用方看到的权威 hash 与当前模型+库存重算结果不一致：模型或库存已过期（含伪造 hash）
    for (const a of actions) {
      rejected.push(actionRejection(a, 'state-hash-mismatch', `期望 ${opts.expectedStateHash}，按当前模型+库存重算 ${initial.stateHash}`));
    }
    return finish('rejected');
  }
  // B18：stateHash 只覆盖 token/state，不含件号与颜色；inventoryDigest 补上这一层对账。
  if (opts.expectedInventoryDigest !== undefined && opts.expectedInventoryDigest !== initial.inventoryDigest) {
    for (const a of actions) {
      rejected.push(actionRejection(
        a, 'inventory-digest-mismatch',
        `期望库存摘要 ${opts.expectedInventoryDigest}，按当前库存重算 ${initial.inventoryDigest}（token 相同但件号/颜色/来源不同）`,
      ));
    }
    return finish('rejected');
  }

  let baseline = validate(workingModel, cat, { seamAudit: true, motionAudit: true });
  currentInventory = initial.inventory;

  for (const action of executable) {
    // 1) 每条动作前按「当前模型 + 当前库存」重算
    const built = buildRevisionState(workingModel, cat, {
      inventory: currentInventory,
      ...(opts.mainRootNodeId ? { mainRootNodeId: opts.mainRootNodeId } : {}),
    });
    if (!built.ok) {
      rejected.push(actionRejection(action, built.code, built.detail));
      continue;
    }

    // 2) 替换 / adjust-span 必须显式占一个可用 token；detach 不需要新件
    let executionAction = action;
    let res = null;
    if (action.op === 'replace' || action.op === 'adjust-span') {
      const targetPart = action.repair?.replacePartId;
      const targetColor = action.color;
      // B17 + B18：token 必须同时匹配件号与颜色；默认不消费 BOM token（模型身上那件不是备件）
      const allowBomStock = opts.allowBomStock === true;
      const token = built.inventory.find((i) => i.partId === targetPart
        && String(i.color) === String(targetColor)
        && isReplaceStock(i, allowBomStock));
      if (!token) {
        const byPart = built.inventory.filter((i) => i.partId === targetPart && i.state !== 'consumed');
        const bomOnly = allowBomStock ? [] : byPart.filter((i) => i.inModel === true);
        const sameColorBom = bomOnly.filter((i) => String(i.color) === String(targetColor));
        let code = 'inventory-insufficient';
        let detail = `库存里没有可用的 ${targetPart}（${targetColor}），拒绝凭空换件`;
        if (sameColorBom.length) {
          // B17：模型自身 BOM 里的同件号零件不能当备件——否则账实不符（模型变成 2 件）
          code = 'inventory-bom-not-spare';
          detail = `库存里 ${targetPart}/${targetColor} 只有模型自身 BOM 里的那 ${sameColorBom.length} 件`
            + '（inModel），不是备件；拒绝把身上那件当备件装到别处（传 allowBomStock:true 才允许）';
        } else if (byPart.length) {
          code = 'inventory-color-mismatch';
          detail = `库存里 ${targetPart} 只有颜色 ${[...new Set(byPart.map((i) => i.color))].join('/')}，目标实例要 ${targetColor}`;
        }
        rejected.push(actionRejection(action, code, detail));
        continue;
      }
      executionAction = { ...action, inventoryToken: token.token };
    }

    if (action.op === 'adjust-span') {
      const nodeId = actionNodeId(action);
      const oldPart = workingModel.parts.find((p) => p.id === nodeId);
      const adj = adjustCantileverSpan(workingModel, cat, nodeId, Number(action.repair?.deltaSteps ?? 1), {
        anchorSide: action.repair?.anchorSide || 'auto',
        targetPartId: action.repair?.replacePartId,
        skipValidate: true,
      });
      if (!adj.ok) {
        rejected.push(actionRejection(action, 'apply-rejected', adj.detail || 'adjust-span 无法构造候选位姿'));
        continue;
      }
      const nextInv = clone(built.inventory);
      const newTok = nextInv.find((i) => i.token === executionAction.inventoryToken);
      if (newTok) {
        newTok.state = 'consumed';
        newTok.usedByNodeId = nodeId;
      }
      if (oldPart) {
        const oldTok = nextInv.find((i) => i.partId === oldPart.part && String(i.color) === String(oldPart.color) && i.state === 'consumed' && (i.usedByNodeId === nodeId || !i.usedByNodeId));
        if (oldTok) {
          oldTok.state = 'available';
          oldTok.usedByNodeId = null;
        }
      }
      const afterInspect = inspectFromModel(adj.model, cat, {
        inventory: nextInv,
        ...(opts.mainRootNodeId ? { mainRootNodeId: opts.mainRootNodeId } : {}),
      });
      res = {
        passed: true,
        _workingModel: adj.model,
        _inventory: nextInv,
        apply: { committed: true, stateHashAfter: afterInspect.stateHash },
      };
    } else {
      const request = {
        protocolVersion: '1.0.0',
        taskId: opts.taskId || 'photo-revise',
        stateHash: built.stateHash,     // 与 ctx.stateHash 同一个重算值
        repairMode: true,
        actions: [executionAction],
      };
      const ctx = {
        model: workingModel,
        cat,
        stateHash: built.stateHash,
        state: clone(built.state),
        inventory: built.inventory,
      };
      res = applyActions(ctx, request, {});
    }

    if (!res || res.passed !== true || res.apply?.committed !== true) {
      rejected.push(actionRejection(
        action, 'apply-rejected', 'applyActions 拒绝该动作（引擎门禁）',
        res?.diagnostics || [], { rolledBack: res?.apply?.rolledBack ?? false },
      ));
      continue;   // ctx 是副本，workingModel 未被改；库存也保持上一笔
    }

    // 3) 形状复核
    const shapeDefect = mutationMatches(workingModel, res._workingModel, executionAction);
    if (shapeDefect) {
      rejected.push(actionRejection(action, 'unexpected-mutation', `apply 后的模型与动作语义不一致：${shapeDefect}`));
      continue;   // 丢弃 _workingModel
    }

    // 4) hash 复核：提交后的模型 + 提交后的库存必须重算出同一个 stateHashAfter
    const afterInventory = res._inventory || built.inventory;
    let recomputed = null;
    try {
      recomputed = inspectFromModel(res._workingModel, cat, {
        inventory: afterInventory,
        ...(opts.mainRootNodeId ? { mainRootNodeId: opts.mainRootNodeId } : {}),
      }).stateHash;
    } catch { recomputed = null; }
    if (recomputed !== res.apply.stateHashAfter) {
      rejected.push(actionRejection(action, 'hash-mismatch-after-commit', `提交后重算 ${recomputed} != apply.stateHashAfter ${res.apply.stateHashAfter}`));
      continue;
    }

    // 4.5) 可选 fastCpuPreview：在 post-validate 前快速评估投影变化
    let cpuPreview = null;
    if (opts.fastCpuPreview && opts.photoMask && cat) {
      try {
        cpuPreview = scoreCpuProjection(opts.photoMask, res._workingModel, cat, opts);
        if (opts.minCpuIoU && cpuPreview.silhouetteIoU < opts.minCpuIoU) {
          rejected.push(actionRejection(action, 'rejected-cpu-preview', `CPU 快速预览 IoU ${cpuPreview.silhouetteIoU} 低于阈值 ${opts.minCpuIoU}`));
          continue;
        }
      } catch {
        cpuPreview = null;
      }
    }

    // 5) 严格验收：0 error 且无新增 warning
    const post = validate(res._workingModel, cat, { seamAudit: true, motionAudit: true });
    const newWarnings = newWarningsOf(baseline.warnings, post.warnings);
    if (post.errors.length || newWarnings.length) {
      rejected.push(actionRejection(
        action, 'rejected-postvalidate',
        post.errors.length
          ? `提交后 validate 仍有 ${post.errors.length} 个 error，丢弃该条变更`
          : `提交后新增 ${newWarnings.length} 个 warning，丢弃该条变更`,
        [...post.errors, ...newWarnings].slice(0, 8).map((d) => ({ code: d.code, msg: d.msg })),
        { postValidate: { errors: post.errors.length, newWarnings: newWarnings.map((w) => w.code) }, discardedWorkingModel: true },
      ));
      continue;   // 丢弃 _workingModel：这是 applyActions 不提供回滚后的唯一回退手段
    }

    // 6) 接受
    workingModel = clone(res._workingModel);
    currentInventory = clone(afterInventory);
    baseline = post;
    applied.push({
      actionId: action.id,
      op: action.op,
      attribution: plan?.attribution?.[action.id] || null,
      stateHashBefore: built.stateHash,
      stateHashAfter: res.apply.stateHashAfter,
      postValidate: { errors: post.errors.length, warnings: post.warnings.length },
      ...(cpuPreview ? { cpuPreview: { silhouetteIoU: cpuPreview.silhouetteIoU, fastScore: cpuPreview.fastScore } } : {}),
      note: action.note || null,
    });
  }

  const status = applied.length
    ? (rejected.length ? 'partial' : 'applied')
    : 'rejected';
  return finish(status);
}

/**
 * 一步到位：编译 + 执行。photo-loop 的 revise 阶段只需调用这一个入口。
 *
 * @param {object} opts 同时透传给 compile 与 apply；额外支持
 *   `expectedStateHash` / `expectedInventoryDigest` / `allowBomStock` / `spare` / `inventory` /
 *   `repairMode` / `taskId` / `mainRootNodeId`。
 * @returns {{ plan:object } & ReturnType<typeof applyRevisionActions>}
 */
export function reviseFromDiagnosis(model, diagnosis, catalog, opts = {}) {
  const plan = compilePrescriptionsToActions(model, diagnosis, catalog, opts);
  // detach 的 R4 证据必须由诊断重新推导（审查 B2）：把 diagnosis 显式传给执行侧，
  // 不能用计划里的 attribution 自证。
  const result = applyRevisionActions(model, catalog, plan, { ...opts, diagnosis });
  return { ...result, plan };
}

/** 给 CLI/日志用的一行摘要（不参与任何门禁） */
export function summarizeRevision(result) {
  const codes = [...new Set(result?.rejected?.map((r) => r.code) || [])];
  return `${result?.status || 'unknown'} changed=${result?.changed ?? 0} rejected=${result?.rejected?.length ?? 0}`
    + `${codes.length ? ` [${codes.join(',')}]` : ''} skipped=${result?.skipped?.length ?? 0}`;
}

/**
 * CPU 快速预览修订打分辅助函数（使用 scoreCpuProjection 纯 Node 计算，无需 Chromium）。
 * @param {object} model - 当前修订中的模型
 * @param {object} catalog - 零件目录
 * @param {object} photoMaskInfo - 目标照片掩膜信息
 * @param {object} opts - 机位与打分参数 { az, el, roll, w, h }
 * @returns {{ silhouetteIoU: number, aspectSim: number, fastScore: number, colorSim: number }}
 */
export function previewCpuRevisionScore(model, catalog, photoMaskInfo, opts = {}) {
  return scoreCpuProjection(photoMaskInfo, model, catalog, opts);
}
