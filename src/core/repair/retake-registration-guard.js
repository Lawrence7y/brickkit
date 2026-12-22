// Phase 47 H：补拍登记隔离（opt-in，纯函数、无 I/O、无随机、无时间戳）。
//
// 只在 `loadFreshCorrectionContext(..., { guided: true, retakeIds: [...] }, sink)` 下启用。
// 本模块只提供可复用的纯判定/重排/摘要辅助；不读文件、不调用登记、不 import 其他任务模块。
// 目标：在一次 fresh、一次 registerViews 的前提下证明"原片有效偏航"未被补拍改变，
// 并保证整机原片优先prepare、声明补拍逐项完整登记；任何失败都返回稳定错误码，交给上层失败关闭。

// 稳定可识别错误码（供 sink.errors[].code 与测试断言）。
export const RETAKE_GUARD_CODES = Object.freeze({
  idsInvalid: 'retake-ids-invalid',
  idInvalid: 'retake-id-invalid',
  idDuplicate: 'retake-id-duplicate',
  idNotInManifest: 'retake-id-not-in-manifest',
  manifestIdInvalid: 'retake-manifest-id-invalid',
  manifestIdDuplicate: 'retake-manifest-id-duplicate',
  originalsEmpty: 'retake-originals-empty',
  originalViewLost: 'retake-original-view-lost',
  retakeViewLost: 'retake-view-lost',
  yawUnconfirmed: 'retake-yaw-unconfirmed',
  yawDivergence: 'retake-yaw-divergence',
  yawAmbiguous: 'retake-yaw-ambiguous',
  yawConflict: 'retake-yaw-conflict',
});

const WHOLE_KINDS = new Set(['exterior', 'top', 'bottom']);
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const trimText = (v) => (typeof v === 'string' ? v.trim() : '');
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
// 搜索器把 deltaAz 规整到两位小数；用 1e-6 只吸收浮点表示误差，不放宽任何语义差异。
const YAW_EPS = 1e-6;

const fail = (code, msg, extra = {}) => ({ ok: false, code, msg, ...extra });

/**
 * 分类 photoSet 整机条目并生成"原片优先"的副本（不修改传入清单）。
 *
 * - 非整机（detail 等）条目置于末尾，既不参与原片/补拍核对，也不被本模块拒绝。
 * - 整机条目 id 必须非空且唯一；retakeIds 必须非空字符串数组且无重复。
 * - 每个声明补拍 id 必须在整机条目中存在；原片集合不得为空。
 * - 返回 orderedPhotoSet 供 localizeParts 使用；photos 顺序为 [原片, 补拍, 其它]。
 */
export function planRetakeIsolation(photoSet, retakeIds) {
  const photos = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  const whole = [];
  const others = [];
  const seenWhole = new Set();
  for (let i = 0; i < photos.length; i += 1) {
    const p = photos[i];
    const kind = isRecord(p) && typeof p.kind === 'string' ? p.kind.trim().toLowerCase() : '';
    if (!WHOLE_KINDS.has(kind)) {
      others.push(p);
      continue;
    }
    const id = trimText(p.id);
    if (!id) return fail(RETAKE_GUARD_CODES.manifestIdInvalid, '整机照片缺少非空 id', { photoId: `index:${i}` });
    if (seenWhole.has(id)) return fail(RETAKE_GUARD_CODES.manifestIdDuplicate, '整机照片 id 重复', { photoId: id });
    seenWhole.add(id);
    whole.push({ id, entry: p });
  }

  if (!Array.isArray(retakeIds) || retakeIds.length === 0) {
    return fail(RETAKE_GUARD_CODES.idsInvalid, 'guided 补拍隔离需要非空 retakeIds 数组');
  }
  const retakeSet = new Set();
  for (const raw of retakeIds) {
    const id = trimText(raw);
    if (!id) return fail(RETAKE_GUARD_CODES.idInvalid, 'retakeIds 必须为非空字符串');
    if (retakeSet.has(id)) return fail(RETAKE_GUARD_CODES.idDuplicate, 'retakeIds 重复声明', { photoId: id });
    retakeSet.add(id);
  }
  for (const id of retakeSet) {
    if (!seenWhole.has(id)) return fail(RETAKE_GUARD_CODES.idNotInManifest, '声明补拍 id 不在整机清单中', { photoId: id });
  }

  const originalEntries = whole.filter((w) => !retakeSet.has(w.id));
  const retakeEntries = whole.filter((w) => retakeSet.has(w.id));
  if (!originalEntries.length) return fail(RETAKE_GUARD_CODES.originalsEmpty, '整机清单剔除声明补拍后没有原片');

  const orderedPhotos = [
    ...originalEntries.map((w) => w.entry),
    ...retakeEntries.map((w) => w.entry),
    ...others,
  ];
  return {
    ok: true,
    originalIds: originalEntries.map((w) => w.id),
    retakeIds: [...retakeSet],
    wholeIds: whole.map((w) => w.id),
    orderedPhotos,
    // 新对象：不修改传入 photoSet / photoSet.photos。
    orderedPhotoSet: { ...photoSet, photos: orderedPhotos },
  };
}

/** 有效偏航：只有 applied===true 且 deltaAz 有限时才作用于登记，否则为 0。 */
export function effectiveYawDelta(yaw) {
  return yaw && yaw.applied === true && Number.isFinite(yaw.deltaAz) ? yaw.deltaAz : 0;
}

/**
 * 对照"仅原片"与"原片+补拍联合"两次同一批已准备帧算出的 commonYaw。
 * 只有两者都无 ambiguous/conflict、原片侧可确认、且有效偏航严格相同才通过。
 * 不在本模块强行把原片偏航套到补拍，也不修改任何 yaw 决策。
 */
export function compareRetakeYaw(originalYaw, combinedYaw) {
  const original = isRecord(originalYaw) ? originalYaw : null;
  const combined = isRecord(combinedYaw) ? combinedYaw : null;
  const originalYawDelta = effectiveYawDelta(original);
  const combinedYawDelta = effectiveYawDelta(combined);
  const base = { originalYawDelta, combinedYawDelta };

  if (!original || !combined) {
    return fail(RETAKE_GUARD_CODES.yawUnconfirmed, '无法取得原片/联合偏航对照', base);
  }
  if (original.reason === 'no-exterior-frames' || original.applied === undefined) {
    return fail(RETAKE_GUARD_CODES.yawUnconfirmed, '没有可用于对照的原片外景视角', base);
  }
  if (original.ambiguous === true || combined.ambiguous === true) {
    return fail(RETAKE_GUARD_CODES.yawAmbiguous, '原片或联合偏航存在近似并列峰', base);
  }
  if (original.conflict === true || combined.conflict === true) {
    return fail(RETAKE_GUARD_CODES.yawConflict, '原片或联合偏航存在多视角冲突', base);
  }
  if (Math.abs(originalYawDelta - combinedYawDelta) > YAW_EPS) {
    return fail(RETAKE_GUARD_CODES.yawDivergence, '补拍改变了原片的有效全局偏航', base);
  }
  return { ok: true, ...base, reason: original.reason };
}

/**
 * 逐项核对整机原片/补拍 id 是否全部完整登记（只认 status==='registered' 的 context）。
 * contexts 为 {frame,registration}[]；只检查 frame.photoId，绝不触碰像素/路径。
 */
export function validateIsolationCompleteness(plan, contexts) {
  const rows = Array.isArray(contexts) ? contexts : [];
  const byId = new Set();
  for (const ctx of rows) {
    const id = isRecord(ctx?.frame) ? trimText(ctx.frame.photoId) : '';
    if (id) byId.add(id);
  }
  for (const id of plan.originalIds || []) {
    if (!byId.has(id)) return fail(RETAKE_GUARD_CODES.originalViewLost, '整机原片未完整登记（缺失/未登记/预算或去重丢弃）', { photoId: id });
  }
  for (const id of plan.retakeIds || []) {
    if (!byId.has(id)) return fail(RETAKE_GUARD_CODES.retakeViewLost, '声明补拍未完整登记（缺失/重复 SHA/预算或配准失败）', { photoId: id });
  }
  return { ok: true, originalViews: plan.originalIds.length, retakeViews: plan.retakeIds.length };
}

/** 仅返回脱敏紧凑摘要；不含路径、像素、时间戳、id 列表或原始 yaw 决策对象。 */
export function buildIsolationSummary({ yaw, originalViews, retakeViews }) {
  return {
    ok: true,
    originalViews: Number.isInteger(originalViews) ? originalViews : 0,
    retakeViews: Number.isInteger(retakeViews) ? retakeViews : 0,
    originalYawDelta: finite(yaw?.originalYawDelta) ?? 0,
    combinedYawDelta: finite(yaw?.combinedYawDelta) ?? 0,
  };
}

export default {
  RETAKE_GUARD_CODES,
  planRetakeIsolation,
  effectiveYawDelta,
  compareRetakeYaw,
  validateIsolationCompleteness,
  buildIsolationSummary,
};
