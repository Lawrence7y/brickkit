/**
 * @fileoverview Phase 41A: 多视角零件候选（part hypotheses）的固定机位几何证据排名。
 *
 * 输入是 Phase 41B 物理筛选后的假设数组：
 *   `[{ id: string, changes: [{ partId: string, after: 完整候选模型零件对象 }] }]`
 * 每个假设只改动 1~3 个真实实例（基线由 `model` 提供），可以同时改变件号与装配位姿/扣位，
 * **不要求刚体**。本模块只做纯同步 CPU 几何比较：零 I/O、零时间戳、零随机、零输入修改、
 * 无大缓冲区（返回值不含 TypedArray/Buffer）、确定性排序。
 *
 * ── 复用的既有能力（不重写、不改旧评分）──────────────────────────────────────
 *  · `prepareContexts`：直接吃 Phase 35 / `loadFreshCorrectionContext` 返回的原始
 *    `{ frame, registration }[]`，重建不可变基准相机、逐像素复现 `registration.owners`，
 *    按 SHA-256 与单位球面视向（≤20°）归并独立视角组。
 *  · `evaluateTargetOnView`：在固定基准相机下按整组（多零件并集归属）一次投影比较候选模型，
 *    已内置隐蔽/裁切/越界/并列/归属守卫，且不重新拟合相机。
 *  · `summarizeComparison`：按独立视角组计票（重复 SHA 与同向视角只算一票、回退票永不丢弃），
 *    返回 `supportViews / regressViews / netPixels / verdict` 等证据。
 *  · `group-evidence.js` 的用法模式（整组候选、校验先行、统计与 limitations 结构）。
 *
 * ── 校验口径（只认件号与装配位姿/扣位）──────────────────────────────────────
 * 逐假设校验 `changes`：按 `partId` 关联（不靠数组次序配对），禁止重复 `partId`、重复假设 id、
 * 未知实例、`after.id !== partId`、改颜色、改状态等任何非位姿元数据、注入变换字段。
 * 允许变化的字段限定为：件号 `part`；装配位姿 `at / rot / up / snot / rootAt`；
 * 扣位 `snap`（校验父件引用、索引、under/along/rot/up 与朝向）。`after` 必须是完整零件对象（保留基线
 * 全部元数据字段），且必须产生真实改动（与基线等价视为 no-op 拒绝）。候选几何用真实
 * `partBoxes` 校验（含斜面/SNOT/多盒），空盒或抛错即拒绝。
 *
 * ── 排序与弃权 ──────────────────────────────────────────────────────────────
 *  · 每个假设作为「整组候选」在固定相机下与基线对比，得到 `support`（独立支持方向数）、
 *    `regress`（独立回退方向数）、`netPixels` 与紧凑逐视角证据。
 *  · 显著退化一票否决（`regress > 0` / verdict=regressed 的得分恒为负，绝不高于任何无回退候选）；
 *    支持至少需要两个独立方向（沿用 correction-evidence 的 `minIndependentSupportViews = 2`）。
 *  · `score` 为有限数值，越大越支持；按 `(score 降序, id 升序)` 确定性排序。
 *  · `bestId` 仅在「唯一可复核」时非空：候选自身 verdict=improved、无回退、不被判为几何/证据
 *    不可区分、且严格支配其它所有 improved 候选（支持方向更多，或同支持方向下净改善像素
 *    超出 `minUniqueNetPixelsMargin`）。否则一律弃权：`ambiguous`（并列/近似不可分/与基线同形/截断）
 *    或 `insufficient`（无可用视角/无候选/未决且无正证据）。
 *  · **没有 improved 时的 keep 边界**：只有全部有效候选都明确回退（verdict=regressed）时才允许
 *    `keep`；只要还存在未决、不可见、同形、同投影、部分支持等不能被排除的候选，就必须弃权为
 *    `insufficient` 或 `ambiguous`（`bestId=null`、零自动采纳），并给出精确 `reasons`。这保证 41C
 *    `needsPlanning` 不会把「同形异接口」等未决候选误判为无需补拍。
 *  · **同外形不同件不可区分**：按真实 `partBoxes` 世界盒规范化签名与逐视角证据签名做两两比对；
 *    几何等价（典型如 SNOT 同形件）或证据完全一致的候选互相标注 `indistinguishableWith` 与
 *    `indistinguishable-geometry / indistinguishable-evidence`。此外，单个替代候选的全部改动实例
 *    若与基线同位置世界盒完全相同，则标记 `indistinguishableFromBaseline` 与
 *    `indistinguishable-from-baseline / indistinguishable-geometry`，绝不凭评分确认身份。
 *  · `options.truncated === true`（41B 剪枝未完）：保留完整排名与证据，但禁止声称唯一：
 *    `decision = 'ambiguous'`、`bestId = null`。
 *  · `identityAccepted` 恒为 `false`，`applied` 恒为 `0`；本模块不修改模型、不写盘、不确认身份。
 *
 * ── 已知限制（诚实声明）─────────────────────────────────────────────────────
 *  见 `PART_HYPOTHESIS_LIMITATIONS`。特别地：投影基于 `partBoxes` 的实体盒近似（斜面为台阶化
 *  盒、AABB 近似），只对「二值轮廓掩膜 + 唯一零件归属」负责，不读颜色、不判连接合法性，
 *  对同外形不同件无法区分，且固定相机不重拟合。
 */

import { partBoxes } from '../core.js';
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  VALID_ROTS,
  VALID_UPS,
  createIssueSink,
  evaluateTargetOnView,
  isFiniteNum,
  isPlainObject,
  prepareContexts,
  resolveCatalogPartsMap,
  summarizeComparison,
  validateModel,
} from '../repair/correction-evidence.js';

export const PART_HYPOTHESIS_EVIDENCE_FORMAT = 'brickkit-part-hypothesis-evidence/1';
export const PART_HYPOTHESIS_EVIDENCE_VERSION = '1.0';

/** 本模块的硬上限与判定阈值（全部为离散几何/预算口径，可被 options.thresholds 覆盖）。 */
export const PART_HYPOTHESIS_THRESHOLDS = Object.freeze({
  ...CORRECTION_EVIDENCE_THRESHOLDS,
  /** 单次调用可评估的假设数量上限（有界输入；与 41D review 上限 512 对齐）。 */
  maxHypotheses: 512,
  /** 单个假设允许改动的实例数量上限（1~3）。 */
  maxChangesPerHypothesis: 3,
  /** 唯一胜者要求同支持方向下净改善像素至少领先次优候选的余量（近似不可分弃权）。 */
  minUniqueNetPixelsMargin: 8,
  /** 紧凑逐视角证据中每视角保留的 reasons 上限。 */
  maxViewReasons: 8,
});

export const PART_HYPOTHESIS_LIMITATIONS = Object.freeze([
  '固定正交相机几何残差：所有假设均在基准模型的固定正交取景框与 Phase 35 配准变换下整组一次投影，不重拟合相机、不建模透视畸变。',
  '纯几何轮廓：仅比较二值轮廓掩膜与唯一零件归属，不读取照片颜色、不用颜色排序、不确认零件身份（identityAccepted 恒为 false）。',
  '实体盒近似：投影使用 core.partBoxes 的实体包围盒（斜面/曲线斜面为台阶化盒、多盒为保守近似），不表示真实网格表面细节；细缝或纯表面纹饰差异可能不可见。',
  '同外形不同件不可区分：SNOT 同形件、仅内部连接器或编号不同的同轮廓件会得到相同 partBoxes 几何/证据，只能标注不可区分并弃权；与基线同形的单个替代标为 indistinguishableFromBaseline，不确认身份、不跳过补拍。',
  '严格拒改元数据：只允许件号与装配位姿/扣位变化；改 id、颜色、状态、备注、模块等元数据或注入变换字段一律拒绝。',
  '保守弃权：至少两个独立支持方向且任一显著回退即一票否决；重复 SHA、同向视角（≤20°）合并计票；裁切、遮挡、隐藏、并列或近似不可分一律不声称唯一。',
]);

const ALLOWED_CHANGE_KEYS = new Set([
  'part', // 件号
  'at', // 装配位姿：占位角
  'rot', // 装配位姿：绕 +y 旋转
  'up', // 装配位姿：朝向
  'snot', // 装配位姿：沿 up 法向偏移片数
  'rootAt', // 装配位姿：根零件基准坐标
  'snap', // 扣位：扣在哪个零件/凸点/底孔
]);

const FORBIDDEN_INJECTED_KEYS = new Set([
  'transform', 'matrix', 'warp', 'camera', 'frame', 'owners', 'mask', 'rgba',
  'photoMask', 'registration', 'parts', 'model', 'patch', 'edits', 'snapshot', 'buffer', 'bytes',
]);

const ALLOWED_SNAP_KEYS = new Set(['on', 'stud', 'receptor', 'under', 'along', 'rot', 'up']);
const MAX_REASONS = 12;
const NET_SCORE_CAP = 5_000_000; // > 64 contexts * 256x256 max pixels (4,194,304), so raw net is not collapsed
const SCORE_SUPPORT_UNIT = 10_000_000;
const SCORE_REGIME = 1_000_000_000;

/* ───────────────────────── Small pure utilities ───────────────────────── */

function byString(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function round2(v) {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function round6(v) {
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function uniquePush(list, value, limit = MAX_REASONS) {
  if (typeof value === 'string' && value && !list.includes(value) && list.length < limit) {
    list.push(value);
  }
}

function deepEqualValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      if (!deepEqualValue(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function clonePlainValue(value) {
  if (Array.isArray(value)) return value.map(clonePlainValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = clonePlainValue(value[key]);
    return out;
  }
  return value;
}

/** 候选零件对象副本：不共享可写数组/对象引用，输入永远不会被修改。 */
function cloneCandidatePart(after) {
  const out = { ...after };
  if (Array.isArray(after.at)) out.at = [...after.at];
  if (Array.isArray(after.rootAt)) out.rootAt = [...after.rootAt];
  if (isPlainObject(after.snap)) out.snap = clonePlainValue(after.snap);
  if (isPlainObject(after.pose)) out.pose = clonePlainValue(after.pose);
  return out;
}

/** 装配位姿/扣位的规范化有效值（用于检测 after 是否真的产生改动），元数据字段已另行校验。 */
function effectivePoseState(part) {
  return {
    part: part.part,
    at: Array.isArray(part.at) ? part.at.slice() : null,
    rot: part.rot ?? 0,
    up: part.up ?? '+y',
    snot: part.snot ?? 0,
    pose: part.pose ?? null,
    rootAt: Array.isArray(part.rootAt) ? part.rootAt.slice() : null,
    snap: part.snap ?? null,
    mount: part.mount ?? null,
  };
}

function validateSnapObject(snap, partId, modelInfo) {
  if (!isPlainObject(snap)) return false;
  for (const key of Object.keys(snap)) {
    if (!ALLOWED_SNAP_KEYS.has(key)) return false;
  }
  if (snap.on !== undefined && snap.on !== null) {
    if (typeof snap.on !== 'string' || !snap.on.trim() || !modelInfo.partsById.has(snap.on) || snap.on === partId) {
      return false;
    }
  }
  for (const key of ['stud', 'receptor']) {
    if (snap[key] !== undefined && (!Number.isInteger(snap[key]) || snap[key] < 0)) return false;
  }
  if (snap.under !== undefined && typeof snap.under !== 'boolean') return false;
  if (snap.along !== undefined && !isFiniteNum(snap.along)) return false;
  if (snap.rot !== undefined && !VALID_ROTS.has(snap.rot)) return false;
  if (snap.up !== undefined && !VALID_UPS.has(snap.up)) return false;
  return true;
}

/* ───────────────────────── Hypothesis validation ───────────────────────── */

function validateChange(change, hypothesisId, cIdx, modelInfo, catalogMap, th, sink) {
  const fail = () => null;

  if (!isPlainObject(change)) {
    sink.error('hypothesis-invalid-change', `假设 ${hypothesisId} 的 changes[${cIdx}] 必须是对象`);
    return fail();
  }
  if (typeof change.partId !== 'string' || !change.partId.trim()) {
    sink.error('hypothesis-invalid-change', `假设 ${hypothesisId} 的 changes[${cIdx}] 缺少非空字符串 partId`);
    return fail();
  }
  const partId = change.partId.trim();
  const original = modelInfo.partsById.get(partId);
  if (!original) {
    sink.error('hypothesis-unknown-part-id', `假设 ${hypothesisId} 引用了模型中不存在的零件实例 ${partId}`);
    return fail();
  }
  if (!isPlainObject(change.after)) {
    sink.error('hypothesis-invalid-after', `假设 ${hypothesisId} 中实例 ${partId} 缺少完整候选零件对象 after`);
    return fail();
  }
  const after = change.after;

  // 1) 元数据与注入字段：除允许变化的件号/装配位姿/扣位外，一切字段必须与基线一致。
  const allKeys = new Set([...Object.keys(original), ...Object.keys(after)]);
  let metadataError = false;
  for (const key of allKeys) {
    if (ALLOWED_CHANGE_KEYS.has(key)) continue;
    const beforeVal = original[key];
    const afterVal = after[key];
    if (key === 'id') {
      if (afterVal !== original.id) {
        sink.error('hypothesis-mutates-id', `假设 ${hypothesisId} 中实例 ${partId} 试图修改或遗漏零件 id（禁止更改实例标识）`);
        metadataError = true;
      }
      continue;
    }
    if (key === 'color') {
      if (afterVal !== original.color) {
        sink.error('hypothesis-recolor-forbidden', `假设 ${hypothesisId} 中实例 ${partId} 试图修改或遗漏颜色（几何对比严禁改色）`);
        metadataError = true;
      }
      continue;
    }
    if (!deepEqualValue(afterVal, beforeVal)) {
      if (FORBIDDEN_INJECTED_KEYS.has(key)) {
        sink.error('hypothesis-injected-field-forbidden', `假设 ${hypothesisId} 中实例 ${partId} 含禁止的注入字段 ${key}`);
      } else {
        sink.error('hypothesis-metadata-edit-forbidden', `假设 ${hypothesisId} 中实例 ${partId} 试图修改非位姿元数据字段 ${key}（仅允许件号与装配位姿/扣位变化）`);
      }
      metadataError = true;
    }
  }
  if (metadataError) return fail();

  // 2) 必填字段与位姿值域
  if (typeof after.part !== 'string' || !after.part.trim()) {
    sink.error('hypothesis-invalid-part', `假设 ${hypothesisId} 中实例 ${partId} 缺少合法件号 part`);
    return fail();
  }
  if (!Array.isArray(after.at) || after.at.length !== 3 || !after.at.every(isFiniteNum)) {
    sink.error('hypothesis-invalid-pose', `假设 ${hypothesisId} 中实例 ${partId} 的 at 必须是 3 个有限数字`);
    return fail();
  }
  const rot = after.rot ?? 0;
  if (!VALID_ROTS.has(rot)) {
    sink.error('hypothesis-invalid-pose', `假设 ${hypothesisId} 中实例 ${partId} 的 rot 非法（要求 0/90/180/270）`);
    return fail();
  }
  const up = after.up ?? '+y';
  if (!VALID_UPS.has(up)) {
    sink.error('hypothesis-invalid-pose', `假设 ${hypothesisId} 中实例 ${partId} 的 up 非法`);
    return fail();
  }
  if (after.snot !== undefined && after.snot !== null && (!isFiniteNum(after.snot) || after.snot < 0)) {
    sink.error('hypothesis-invalid-pose', `假设 ${hypothesisId} 中实例 ${partId} 的 snot 非法`);
    return fail();
  }
  if (after.rootAt !== undefined && after.rootAt !== null) {
    if (!Array.isArray(after.rootAt) || after.rootAt.length !== 3 || !after.rootAt.every(isFiniteNum)) {
      sink.error('hypothesis-invalid-pose', `假设 ${hypothesisId} 中实例 ${partId} 的 rootAt 必须是 3 个有限数字`);
      return fail();
    }
  }
  if (after.mount !== undefined && after.mount !== null) {
    if (typeof after.mount !== 'string' || !after.mount.trim() || !modelInfo.partsById.has(after.mount) || after.mount === partId) {
      sink.error('hypothesis-invalid-mount', `假设 ${hypothesisId} 中实例 ${partId} 的 mount 必须引用模型内其它实例`);
      return fail();
    }
  }
  if (after.snap !== undefined && after.snap !== null) {
    if (!validateSnapObject(after.snap, partId, modelInfo)) {
      sink.error('hypothesis-invalid-snap', `假设 ${hypothesisId} 中实例 ${partId} 的 snap 扣位非法或引用不存在的父件`);
      return fail();
    }
  }

  // 3) 候选件号与真实几何
  const candDef = catalogMap.get(after.part);
  if (!candDef) {
    sink.error('hypothesis-unknown-part', `假设 ${hypothesisId} 中实例 ${partId} 的候选件号 ${after.part} 不在目录中`);
    return fail();
  }
  if (candDef.occupies === false) {
    sink.error('hypothesis-invalid-geometry', `假设 ${hypothesisId} 中实例 ${partId} 的候选件号 ${after.part} 不占实体空间`);
    return fail();
  }
  const candPart = cloneCandidatePart(after);
  let candBoxes;
  try {
    candBoxes = partBoxes(candPart, candDef);
  } catch (err) {
    sink.error('hypothesis-invalid-geometry', `假设 ${hypothesisId} 中实例 ${partId} 无法生成候选实体盒: ${err?.message ?? 'schema error'}`);
    return fail();
  }
  if (!Array.isArray(candBoxes) || !candBoxes.length) {
    sink.error('hypothesis-invalid-geometry', `假设 ${hypothesisId} 中实例 ${partId} 的候选件号 ${after.part} 生成了空实体盒`);
    return fail();
  }

  // 4) 必须是「真实改动」：与基线有效位姿/件号完全一致即拒绝。
  if (deepEqualValue(effectivePoseState(original), effectivePoseState(after))) {
    sink.error('hypothesis-no-op', `假设 ${hypothesisId} 中实例 ${partId} 的 after 与基线完全一致，不是真实改动`);
    return fail();
  }

  // 5) 基线几何盒（用于识别「同外形不同件」：候选与基线世界盒完全相同，几何上不可区分）
  let baselineBoxes = null;
  const originalDef = catalogMap.get(original.part);
  if (originalDef) {
    try {
      baselineBoxes = partBoxes(original, originalDef);
    } catch {
      baselineBoxes = null;
    }
  }
  return { partId, candPart, boxes: candBoxes, baselineBoxes };
}

function validateHypothesis(h, hIdx, modelInfo, catalogMap, th, seenIds, sink) {
  if (!isPlainObject(h)) {
    sink.error('malformed-hypothesis', `hypotheses[${hIdx}] 必须是对象`);
    return null;
  }
  const rawId = typeof h.id === 'string' ? h.id.trim() : '';
  if (!rawId) {
    sink.error('hypothesis-invalid-id', `hypotheses[${hIdx}] 缺少非空字符串 id`);
    return null;
  }
  if (seenIds.has(rawId)) {
    sink.error('hypothesis-duplicate-id', `存在重复的假设 id: ${rawId}`);
    return null;
  }
  seenIds.add(rawId);

  let failed = false;
  if (!Array.isArray(h.changes)) {
    sink.error('hypothesis-invalid-changes', `假设 ${rawId} 的 changes 必须是数组`);
    return null;
  }
  if (h.changes.length < 1) {
    sink.error('hypothesis-empty-changes', `假设 ${rawId} 的 changes 至少需要 1 个真实改动实例`);
    failed = true;
  }
  if (h.changes.length > th.maxChangesPerHypothesis) {
    sink.error('hypothesis-too-many-changes', `假设 ${rawId} 的 changes 数量超出上限 ${th.maxChangesPerHypothesis}（收到 ${h.changes.length}）`);
    failed = true;
  }

  const seenPartIds = new Set();
  const changes = [];
  for (let ci = 0; ci < h.changes.length; ci++) {
    const ch = h.changes[ci];
    const pid = isPlainObject(ch) && typeof ch.partId === 'string' && ch.partId.trim() ? ch.partId.trim() : null;
    if (pid && seenPartIds.has(pid)) {
      sink.error('hypothesis-duplicate-change', `假设 ${rawId} 的 changes 中实例 ${pid} 重复`);
      failed = true;
      continue;
    }
    if (pid) seenPartIds.add(pid);
    const built = validateChange(ch, rawId, ci, modelInfo, catalogMap, th, sink);
    if (!built) {
      failed = true;
      continue;
    }
    changes.push(built);
  }
  if (failed || changes.length !== h.changes.length) return null;

  // 按模型实例顺序规范化（与输入 changes 次序无关，禁止靠次序配对）
  changes.sort((a, b) => (modelInfo.indexById.get(a.partId) ?? 0) - (modelInfo.indexById.get(b.partId) ?? 0));
  const changedIds = changes.map((c) => c.partId);
  return {
    id: rawId,
    changes,
    changedIds,
  };
}

/* ───────────────────────── Signatures, scoring & ranking ───────────────────────── */

function canonicalBoxes(boxes) {
  return boxes
    .map((b) => [round6(b.x0), round6(b.x1), round6(b.y0), round6(b.y1), round6(b.z0), round6(b.z1)])
    .sort((a, b) => {
      for (let i = 0; i < 6; i++) {
        if (a[i] !== b[i]) return a[i] - b[i];
      }
      return 0;
    });
}

/** 真实几何签名：每个改动实例按 partId 排序，取 partBoxes 世界盒规范化集合。 */
function geometrySignatureOf(changes) {
  const entries = changes
    .slice()
    .sort((a, b) => byString(a.partId, b.partId))
    .map((ch) => [ch.partId, canonicalBoxes(ch.boxes)]);
  return JSON.stringify(entries);
}

/** 基线几何签名：同一批改动实例在基线模型中的 partBoxes 世界盒（用于判定同形替代）。 */
function baselineGeometrySignatureOf(changes) {
  const entries = changes
    .slice()
    .sort((a, b) => byString(a.partId, b.partId))
    .map((ch) => [ch.partId, Array.isArray(ch.baselineBoxes) ? canonicalBoxes(ch.baselineBoxes) : null]);
  return JSON.stringify(entries);
}

/** 逐视角证据签名：用于识别「不同几何但证据完全不可分」的候选。 */
function evidenceSignatureOf(comp) {
  return JSON.stringify([
    comp.verdict,
    comp.supportViews,
    comp.regressViews,
    comp.netPixels,
    comp.views.map((v) => [
      v.photoId,
      v.independenceGroup,
      v.verdict,
      v.netPixels,
      v.gainedPixels,
      v.lostPixels,
      v.changedPixels,
    ]),
  ]);
}

/**
 * 有限、越大越支持的得分（严格分层：improved > inconclusive > regressed）：
 *  · improved：1e9 + support*1e7 + 净像素（夹在 ±5e6，大于默认 64 视角最大像素和）
 *  · inconclusive：support*1e7 - regress*1e7 + 净像素
 *  · regressed（显著退化一票否决）：-1e9 - regress*1e7 + min(0, 净像素)（恒为负）
 */
function computeScore(comp) {
  const netCapped = Math.max(-NET_SCORE_CAP, Math.min(NET_SCORE_CAP, comp.netPixels));
  let score;
  if (comp.verdict === 'improved') {
    score = SCORE_REGIME + comp.supportViews * SCORE_SUPPORT_UNIT + netCapped;
  } else if (comp.verdict === 'regressed' || comp.regressViews > 0) {
    score = -SCORE_REGIME - comp.regressViews * SCORE_SUPPORT_UNIT + Math.min(0, netCapped);
  } else {
    score = comp.supportViews * SCORE_SUPPORT_UNIT - comp.regressViews * SCORE_SUPPORT_UNIT + netCapped;
  }
  const rounded = round2(score);
  return Number.isFinite(rounded) ? rounded : 0;
}

function toCompactView(v, th) {
  const reasonLimit = Number.isInteger(th.maxViewReasons) && th.maxViewReasons > 0 ? th.maxViewReasons : 8;
  const pose = isPlainObject(v.pose)
    ? {
        az: isFiniteNum(v.pose.az) ? v.pose.az : 0,
        el: isFiniteNum(v.pose.el) ? v.pose.el : 0,
        roll: isFiniteNum(v.pose.roll) ? v.pose.roll : 0,
      }
    : { az: 0, el: 0, roll: 0 };
  return {
    photoId: v.photoId,
    kind: v.kind,
    independenceGroup: v.independenceGroup,
    pose,
    verdict: v.verdict,
    beforeError: v.beforeError,
    afterError: v.afterError,
    netPixels: v.netPixels,
    gainedPixels: v.gainedPixels,
    lostPixels: v.lostPixels,
    changedPixels: v.changedPixels,
    uncertaintyPixels: v.uncertaintyPixels,
    candUniqueFgPixels: v.candUniqueFgPixels,
    clipped: v.clipped,
    reasons: Array.isArray(v.reasons) ? v.reasons.slice(0, reasonLimit) : [],
  };
}

function makeStats(th, extra = {}) {
  return {
    contexts: 0,
    usableViews: 0,
    unusableViews: 0,
    independentViewGroups: 0,
    duplicateShaViews: 0,
    hypotheses: 0,
    hypothesesEvaluated: 0,
    improved: 0,
    regressed: 0,
    inconclusive: 0,
    truncated: false,
    thresholds: { ...th },
    ...extra,
  };
}

function failedResult(sink, th, truncated, extraStats = {}) {
  return {
    format: PART_HYPOTHESIS_EVIDENCE_FORMAT,
    version: PART_HYPOTHESIS_EVIDENCE_VERSION,
    ok: false,
    errors: sink.errors,
    warnings: sink.warnings,
    decision: 'insufficient',
    bestId: null,
    ranked: [],
    reasons: ['invalid-input'],
    identityAccepted: false,
    applied: 0,
    truncated,
    stats: makeStats(th, { truncated, ...extraStats }),
    limitations: [...PART_HYPOTHESIS_LIMITATIONS],
  };
}

/* ───────────────────────── Public entry point ───────────────────────── */

/**
 * 对 Phase 41B 物理筛选后的零件假设候选做固定机位多视角几何证据排名。
 *
 * @param {object} model 基线 `brickbuild` 模型（只读，提供基线零件与固定相机包围盒）
 * @param {object} catalog 目录 `{ parts }` 或件号表（只读）
 * @param {Array<{ frame: object, registration: object }>} contexts 与 `loadFreshCorrectionContext`
 *   返回完全一致的已登记视角上下文（只读）
 * @param {Array<{ id: string, changes: Array<{ partId: string, after: object }> }>} hypotheses
 *   41B 物理筛选后的候选数组（只读；每项 1~3 个真实改动实例，按 partId 关联）
 * @param {object} [options] `{ truncated?: boolean, thresholds?: object }`
 * @returns {{
 *   format: string, version: string, ok: boolean,
 *   errors: Array<{code:string,msg:string}>, warnings: Array<{code:string,msg:string}>,
 *   decision: 'review-candidate'|'ambiguous'|'insufficient'|'keep',
 *   bestId: string|null,
 *   ranked: Array<{id:string,score:number,support:number,regress:number,reasons:string[],views:Array<object>}>,
 *   identityAccepted: false, applied: number, reasons: string[],
 *   truncated: boolean, stats: object, limitations: string[]
 * }}
 */
export function rankPartHypotheses(model, catalog, contexts, hypotheses, options = {}) {
  const sink = createIssueSink();

  if (options !== undefined && options !== null && !isPlainObject(options)) {
    sink.error('invalid-options', 'options 必须是对象');
  }
  const opts = isPlainObject(options) ? options : {};
  const th = {
    ...PART_HYPOTHESIS_THRESHOLDS,
    ...(isPlainObject(opts.thresholds) ? opts.thresholds : {}),
  };
  const truncated = opts.truncated === true;

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    sink.error('invalid-catalog', 'catalog 缺少可用的 parts 表');
    return failedResult(sink, th, truncated);
  }
  const modelInfo = validateModel(model, catalogMap, sink);

  if (!Array.isArray(hypotheses)) {
    sink.error('invalid-hypotheses', 'hypotheses 必须是数组');
  } else if (hypotheses.length > th.maxHypotheses) {
    sink.error('hypothesis-budget-exceeded', `hypotheses 数量超出上限 ${th.maxHypotheses}（收到 ${hypotheses.length}）`);
  }

  if (sink.errors.length > 0) return failedResult(sink, th, truncated);

  // 逐假设校验（任何假设非法 → 失败关闭，ok:false，不给唯一候选）
  const seenIds = new Set();
  const validHypotheses = [];
  for (let i = 0; i < hypotheses.length; i++) {
    const parsed = validateHypothesis(hypotheses[i], i, modelInfo, catalogMap, th, seenIds, sink);
    if (parsed) validHypotheses.push(parsed);
  }
  if (sink.errors.length > 0) return failedResult(sink, th, truncated);

  // 固定基准相机上下文（Phase 35 配准一致性、独立视角归并全部复用既有实现）
  const ctxResult = prepareContexts(model, catalog, catalogMap, contexts, th, sink);
  if (sink.errors.length > 0) return failedResult(sink, th, truncated);

  const preparedContexts = ctxResult.prepared;
  const usableCount = preparedContexts.filter((c) => c.usable).length;
  const independentGroups = ctxResult.independentViewGroups ?? 0;

  if (usableCount === 0) {
    sink.warn('no-usable-views', '没有可用于几何残差对比的已配准视角');
  } else if (independentGroups < th.minIndependentSupportViews) {
    sink.warn('insufficient-independent-views', `独立有效视角仅 ${independentGroups} 个，不足 ${th.minIndependentSupportViews} 个，无法建立多视角结论`);
  }
  if (truncated) {
    sink.warn('truncated-hypotheses', 'options.truncated=true（候选剪枝未完成）：保留排名与证据，但禁止声称唯一最佳候选');
  }

  const contextStats = {
    contexts: preparedContexts.length,
    usableViews: usableCount,
    unusableViews: preparedContexts.length - usableCount,
    independentViewGroups: independentGroups,
    duplicateShaViews: ctxResult.duplicateShaViews ?? 0,
    truncated,
  };

  // 无候选是合法情况：不报错，直接弃权（无证据）。
  if (validHypotheses.length === 0) {
    return {
      format: PART_HYPOTHESIS_EVIDENCE_FORMAT,
      version: PART_HYPOTHESIS_EVIDENCE_VERSION,
      ok: true,
      errors: sink.errors,
      warnings: sink.warnings,
      decision: 'insufficient',
      bestId: null,
      ranked: [],
      reasons: ['no-hypotheses'],
      identityAccepted: false,
      applied: 0,
      truncated,
      stats: makeStats(th, { ...contextStats, hypotheses: 0, hypothesesEvaluated: 0 }),
      limitations: [...PART_HYPOTHESIS_LIMITATIONS],
    };
  }

  // 评估每个假设：整组候选模型在固定相机下逐视角对比
  const evaluations = [];
  for (const h of validHypotheses) {
    const changedIdSet = new Set(h.changedIds);
    const candModel = {
      ...model,
      parts: model.parts.map((p) => {
        if (!isPlainObject(p) || typeof p.id !== 'string' || !changedIdSet.has(p.id)) return p;
        const ch = h.changes.find((c) => c.partId === p.id);
        return ch ? ch.candPart : p;
      }),
    };
    const scope = h.changedIds.length === 1
      ? { partId: h.changedIds[0] }
      : { memberIds: h.changedIds.slice() };
    const viewRows = preparedContexts.map((ctx) => evaluateTargetOnView(ctx, candModel, catalog, scope, th));
    const comp = summarizeComparison(h.id, scope, viewRows, th, false);
    const geometrySignature = geometrySignatureOf(h.changes);
    const baselineGeometrySignature = baselineGeometrySignatureOf(h.changes);
    evaluations.push({
      hypothesis: h,
      comp,
      geometrySignature,
      baselineIndistinguishable: geometrySignature === baselineGeometrySignature,
      evidenceSignature: evidenceSignatureOf(comp),
    });
  }

  // 两两不可区分标注（同外形不同件 / 证据完全一致）
  const indistinguishablePeers = evaluations.map(() => new Set());
  const indistinguishabilityReasons = evaluations.map(() => []);
  for (let i = 0; i < evaluations.length; i++) {
    for (let j = i + 1; j < evaluations.length; j++) {
      const a = evaluations[i];
      const b = evaluations[j];
      const sameGeometry = a.geometrySignature === b.geometrySignature;
      const sameEvidence = a.evidenceSignature === b.evidenceSignature;
      if (!sameGeometry && !sameEvidence) continue;
      const reason = sameGeometry ? 'indistinguishable-geometry' : 'indistinguishable-evidence';
      indistinguishablePeers[i].add(b.hypothesis.id);
      indistinguishablePeers[j].add(a.hypothesis.id);
      uniquePush(indistinguishabilityReasons[i], reason);
      uniquePush(indistinguishabilityReasons[j], reason);
    }
  }

  // 近似不可分：同为 improved 且支持方向相同、净改善像素差小于余量
  const improvedEvals = evaluations.filter((e) => e.comp.verdict === 'improved');
  const nearTieIds = new Set();
  const margin = isFiniteNum(th.minUniqueNetPixelsMargin) && th.minUniqueNetPixelsMargin >= 0
    ? th.minUniqueNetPixelsMargin
    : 0;
  for (let i = 0; i < improvedEvals.length; i++) {
    for (let j = i + 1; j < improvedEvals.length; j++) {
      const a = improvedEvals[i];
      const b = improvedEvals[j];
      if (a.comp.supportViews !== b.comp.supportViews) continue;
      if (Math.abs(a.comp.netPixels - b.comp.netPixels) < margin) {
        nearTieIds.add(a.hypothesis.id);
        nearTieIds.add(b.hypothesis.id);
      }
    }
  }

  // 构造 ranked（确定性排序：score 降序 → id 升序；不受输入顺序影响）
  const rankedRows = evaluations.map((e, idx) => {
    const reasons = [];
    for (const r of e.comp.reasons) uniquePush(reasons, r);
    // 固定理由顺序，使结果与输入假设/配对次序完全无关（确定性）
    for (const r of [...indistinguishabilityReasons[idx]].sort(byString)) uniquePush(reasons, r);
    if (e.baselineIndistinguishable) {
      uniquePush(reasons, 'indistinguishable-from-baseline');
      uniquePush(reasons, 'indistinguishable-geometry');
    }
    if (nearTieIds.has(e.hypothesis.id)) uniquePush(reasons, 'near-tie');
    if (truncated && e.comp.verdict === 'improved') uniquePush(reasons, 'truncated-pruning');
    const peers = [...indistinguishablePeers[idx]].sort(byString);
    return {
      id: e.hypothesis.id,
      score: computeScore(e.comp),
      support: e.comp.supportViews,
      regress: e.comp.regressViews,
      verdict: e.comp.verdict,
      netPixels: e.comp.netPixels,
      reasons,
      views: e.comp.views.map((v) => toCompactView(v, th)),
      ...(e.baselineIndistinguishable ? { indistinguishableFromBaseline: true } : {}),
      ...(peers.length ? { indistinguishableWith: peers } : {}),
    };
  });
  rankedRows.sort((a, b) => (b.score - a.score) || byString(a.id, b.id));

  const improvedCount = evaluations.filter((e) => e.comp.verdict === 'improved').length;
  const regressedCount = evaluations.filter((e) => e.comp.verdict === 'regressed').length;
  const inconclusiveCount = evaluations.length - improvedCount - regressedCount;

  const stats = makeStats(th, {
    ...contextStats,
    hypotheses: hypotheses.length,
    hypothesesEvaluated: evaluations.length,
    improved: improvedCount,
    regressed: regressedCount,
    inconclusive: inconclusiveCount,
  });

  const baseResult = (decision, bestId, reasons) => ({
    format: PART_HYPOTHESIS_EVIDENCE_FORMAT,
    version: PART_HYPOTHESIS_EVIDENCE_VERSION,
    ok: true,
    errors: sink.errors,
    warnings: sink.warnings,
    decision,
    bestId,
    ranked: rankedRows,
    reasons,
    identityAccepted: false,
    applied: 0,
    truncated,
    stats,
    limitations: [...PART_HYPOTHESIS_LIMITATIONS],
  });

  // 无可用视角 / 独立方向不足：无证据一律弃权为 insufficient
  if (usableCount === 0) return baseResult('insufficient', null, ['no-usable-views']);
  if (independentGroups < th.minIndependentSupportViews) {
    return baseResult('insufficient', null, ['insufficient-independent-views']);
  }

  // 有候选但没有任何 improved：区分「明确全回退」与「无 improved 但存在不能排除的未决候选」。
  // 只有全部候选都明确回退（verdict=regressed）才允许 keep；未决/不可见/同形/同投影/部分支持
  // 等不能排除的情形必须弃权（insufficient/ambiguous，bestId=null），不得静默保持现状。
  if (improvedEvals.length === 0) {
    const regressedEvals = evaluations.filter((e) => e.comp.verdict === 'regressed');
    const unresolvedEvals = evaluations.filter((e) => e.comp.verdict !== 'regressed');
    if (regressedEvals.length === evaluations.length) {
      return baseResult('keep', null, ['all-hypotheses-regressed']);
    }
    const reasonSet = new Set();
    for (const e of unresolvedEvals) {
      for (const r of e.comp.reasons) reasonSet.add(r);
    }
    const hasBaselineIndist = evaluations.some((e) => e.baselineIndistinguishable);
    const hasPeerIndist = evaluations.some((e, idx) => indistinguishablePeers[idx].size > 0);
    const hasPartialSupport = unresolvedEvals.some((e) => e.comp.supportViews > 0);
    if (hasBaselineIndist) {
      reasonSet.add('indistinguishable-from-baseline');
      reasonSet.add('indistinguishable-geometry');
    }
    if (hasPeerIndist) reasonSet.add('indistinguishable-candidates');
    if (hasPartialSupport) reasonSet.add('partial-support');
    if (regressedEvals.length > 0 && unresolvedEvals.length > 0) reasonSet.add('mixed-regression-and-inconclusive');
    if (reasonSet.size === 0) reasonSet.add('no-improved-hypothesis');
    const decision = (hasBaselineIndist || hasPeerIndist) ? 'ambiguous' : 'insufficient';
    return baseResult(decision, null, [...reasonSet].sort(byString));
  }

  // 截断（41B 剪枝未完成）：保留排名，但绝不声称唯一
  if (truncated) {
    return baseResult('ambiguous', null, ['truncated-pruning']);
  }

  // 唯一可复核胜者：verdict=improved、无回退、无不可区分同伴，且严格支配其它所有 improved 候选
  const dominates = (a, b) => {
    if (a === b) return false;
    if (a.comp.regressViews > 0) return false;
    if (a.comp.supportViews < b.comp.supportViews) return false;
    if (a.comp.netPixels < b.comp.netPixels) return false;
    if (a.comp.supportViews > b.comp.supportViews) return true;
    return (a.comp.netPixels - b.comp.netPixels) >= margin && (a.comp.netPixels - b.comp.netPixels) > 0;
  };
  const dominators = improvedEvals.filter(
    (a) => improvedEvals.every((b) => a === b || dominates(a, b)),
  );
  let winner = dominators.length === 1 ? dominators[0] : null;
  const winnerIdx = winner ? evaluations.indexOf(winner) : -1;
  if (winner && (indistinguishablePeers[winnerIdx].size > 0 || nearTieIds.has(winner.hypothesis.id))) {
    winner = null;
  }

  if (winner) {
    return baseResult('review-candidate', winner.hypothesis.id, ['unique-review-candidate']);
  }

  const ambiguousReasons = [];
  if (indistinguishabilityReasons.some((list) => list.length > 0)) uniquePush(ambiguousReasons, 'indistinguishable-candidates');
  if (nearTieIds.size > 0) uniquePush(ambiguousReasons, 'near-tie');
  uniquePush(ambiguousReasons, 'no-unique-winner');
  return baseResult('ambiguous', null, ambiguousReasons);
}
