// tools/session-part-review.mjs —— 本地会话里的只读零件复核执行器。
//
// 安全边界：
//   · 只接受 `autoTargets:true` 或 1..3 个实例 ID；客户端不能传路径、命令、模型、掩膜、
//     预算、替代件号或任何其它参数。
//   · 所有输入都从执行器上下文给出的**当前会话目录**读取；读取前后各做一次版本核对。
//   · 不写模型 / 清单 / 状态 / 锁 / 正式产物，也不改纠正、确认、优化或验收结论。
//   · 只把紧凑、可读、无私有路径的摘要放进 task.result；原始帧与大对象一律不回传。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PhotoLoopError, readJsonFile } from './photo-loop.mjs';
import { assertInputVersion, loadCatalog } from './photo-loop-executors.mjs';
import { resolveInside } from '../src/core/session-store.js';

export const PART_REVIEW_KIND = 'photo-part-review';
export const PART_REVIEW_FORMAT = 'brickkit-session-part-review/1';
const HEX64 = /^[0-9a-fA-F]{64}$/;
const SAFE_ID = /^[\w-]+$/;
const MAX_TRIALS = 24;
const MAX_RETAKES = 3;
const MAX_ARRAY = 12;
const MAX_CHANGES = 3;
const MAX_FLAT_CHANGES = 36; // 12 个候选 × 每个最多 3 条变更，存盘合同必须完整可读
const DISAMBIG_DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
const TEXT_LIMIT = 180;
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const FULL_PHOTO_KINDS = new Set(['exterior', 'top', 'bottom']);
const LOCAL_PHOTO_KINDS = new Set(['detail', 'interior', 'module']);
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (Number.isFinite(v) ? v : null);
const cleanText = (v) => text(v).slice(0, TEXT_LIMIT).replace(ABS_PATH, '<路径>');
const viewCount = (v) => (Array.isArray(v) ? v.length : num(v));
const finiteOr = (v, fallback) => (Number.isFinite(v) ? v : fallback);
const upOr = (v) => (typeof v === 'string' && v.trim() ? cleanText(v) : '+y');
const scalarOrNull = (v) => (v === null || ['string', 'number', 'boolean'].includes(typeof v)
  ? (typeof v === 'string' ? cleanText(v) : v) : null);
const sha256Bytes = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function fail(code, message, details = null) {
  throw Object.assign(new PhotoLoopError(code, message, { details }), { code });
}

/** 严格解析网页参数。任何多余键、路径或失控预算都在这里被拒掉。 */
export function parsePartReviewParams(params) {
  if (!isRecord(params)) fail('invalid-review-params', '零件复核参数必须是 JSON 对象');
  const keys = Object.keys(params);
  const allowed = new Set(['autoTargets', 'partIds']);
  const foreign = keys.filter((k) => !allowed.has(k));
  if (foreign.length) {
    fail('invalid-review-params', `零件复核不接受这些参数：${foreign.slice(0, 8).map(cleanText).join('、')}`);
  }
  const hasAuto = Object.prototype.hasOwnProperty.call(params, 'autoTargets');
  const hasManual = Object.prototype.hasOwnProperty.call(params, 'partIds');
  if (hasAuto === hasManual) fail('invalid-review-params', '必须在 autoTargets 与 partIds 中恰好选择一个');
  if (hasAuto) {
    if (params.autoTargets !== true) fail('invalid-review-params', 'autoTargets 只能是 true');
    return { mode: 'auto', options: { autoTargets: true } };
  }
  const ids = params.partIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 3
    || ids.some((id) => typeof id !== 'string' || !SAFE_ID.test(id))
    || new Set(ids).size !== ids.length) {
    fail('invalid-review-params', 'partIds 必须是 1..3 个不重复的合法实例编号');
  }
  return { mode: 'manual', options: { partIds: [...ids] } };
}

/** 只从会话内部取清单；所有图片路径都限制在 photosDir 内。 */
function manifestPath(ctx) {
  for (const rel of ['loop/photos.json', 'photos.json']) {
    const file = path.join(ctx.paths.sessionDir, rel);
    try { if (fs.statSync(file).isFile()) return file; } catch { /* try next */ }
  }
  return null;
}

function fileDigest(file) {
  try { return sha256Bytes(fs.readFileSync(file)); } catch { return null; }
}

function readMaskIndex(ctx) {
  const file = path.join(ctx.paths.sessionDir, 'masks', 'index.json');
  let parsed = null;
  try { parsed = readJsonFile(file); } catch { return { file, digest: null, map: {} }; }
  return {
    file,
    digest: fileDigest(file),
    map: isRecord(parsed?.masks) ? parsed.masks : {},
  };
}

/** 会话输入快照：模型/照片版本、清单字节、机位声明、原图文件集与掩膜索引。 */
function captureInputState(ctx) {
  const versions = ctx.store.getVersions();
  const manifest = manifestPath(ctx);
  const photosDir = ctx.paths.photosDir;
  let photoFiles = [];
  try {
    photoFiles = fs.readdirSync(photosDir)
      .filter((name) => IMAGE_EXT.has(path.extname(name).toLowerCase()))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => `${name}:${fileDigest(path.join(photosDir, name)) ?? '-'}`);
  } catch { photoFiles = ['<unreadable>']; }
  const maskIndex = readMaskIndex(ctx);
  return {
    modelSha: versions.model.sha ?? null,
    modelN: versions.model.n,
    photoHash: versions.photos.hash ?? null,
    photoVersion: versions.photos.version,
    photoCount: versions.photos.count,
    manifest: manifest ? `${path.basename(path.dirname(manifest))}/${path.basename(manifest)}:${fileDigest(manifest) ?? '-'}` : null,
    photoFiles,
    maskIndex: maskIndex.digest,
  };
}

function assertInputStateUnchanged(ctx, before) {
  const after = captureInputState(ctx);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    fail('input-changed', '复核期间会话的模型、照片清单、原图文件或掩膜索引发生变化，本次结论已作废，请重新复核。');
  }
}

function isLocalPhoto(photo) {
  return LOCAL_PHOTO_KINDS.has(photo?.kind) || photo?.state === 'open' || photo?.state === 'half';
}

function loadPhotoSet(ctx) {
  const photosDir = ctx.paths.photosDir;
  const manifestFile = manifestPath(ctx);
  if (!manifestFile) {
    fail('manifest-missing', '会话里没有照片清单，无法复核零件；请先用本页「检查照片与清单」生成清单并完成真实机位标定。本复核不会生成清单或猜 roll。');
  }
  let parsed;
  try { parsed = readJsonFile(manifestFile); } catch {
    fail('manifest-unreadable', '照片清单无法解析，请先检查并修复清单；本复核不会重写清单。');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.photos) || !parsed.photos.length) {
    fail('manifest-empty', '照片清单为空，无法复核零件；请先上传多角度实物照片并生成清单。');
  }
  const maskIndex = readMaskIndex(ctx);
  const photoSet = { ...parsed, photos: [] };
  let fullViews = 0;
  for (const photo of parsed.photos) {
    if (!isRecord(photo) || typeof photo.file !== 'string' || !photo.file) {
      fail('manifest-photo-invalid', '清单中有照片缺少合法文件名；请先检查清单。');
    }
    // detail / interior / module 是局部补充图，不要求整机机位标定；外壳机位仍必须实测。
    if (!isLocalPhoto(photo)) {
      if (![photo.azimuth, photo.elevation, photo.roll].every(Number.isFinite)
        || photo.poseSource === 'assumed' || photo.poseConfidence === 'assumed') {
        fail('manifest-uncalibrated', '清单中的整机照片尚未完成真实机位标定（缺实测 azimuth/elevation/roll 或仍标记 assumed）；请先完成真实标定。本复核不会假标定。');
      }
      fullViews += 1;
    }
    let abs;
    try { abs = resolveInside(photosDir, photo.file); } catch {
      fail('manifest-photo-outside', '清单中有照片路径越出会话照片目录；复核只接受会话目录内的原始照片。');
    }
    let buf;
    try {
      if (!fs.statSync(abs).isFile()) throw new Error('not-file');
      buf = fs.readFileSync(abs);
    } catch {
      fail('manifest-photo-missing', '清单指向的原始照片不在会话目录中；请先补传原图。');
    }
    const digest = sha256Bytes(buf);
    if (photo.sha256 !== undefined && (typeof photo.sha256 !== 'string' || !HEX64.test(photo.sha256))) {
      fail('manifest-photo-hash-invalid', '清单中的照片 SHA-256 非法；请重新生成清单。');
    }
    if (HEX64.test(text(photo.sha256)) && photo.sha256.toLowerCase() !== digest) {
      fail('manifest-photo-hash-mismatch', '清单中的照片与当前原始文件不一致；请刷新会话后重新生成清单。');
    }
    const mask = maskIndex.map?.[photo.file];
    const foregroundMask = photo.foregroundMask ?? (isRecord(mask) ? {
      ...(typeof mask.file === 'string' ? { file: mask.file } : {}),
      ...(typeof mask.maskFile === 'string' ? { file: mask.maskFile } : {}),
      ...(HEX64.test(text(mask.sha256)) ? { sha256: mask.sha256.toLowerCase() } : {}),
      ...(HEX64.test(text(mask.photoSha256)) ? { photoSha256: mask.photoSha256.toLowerCase() } : {}),
      ...(typeof mask.method === 'string' ? { method: mask.method } : {}),
      reviewed: mask.reviewed === true,
    } : null);
    // 只在内存里补齐真实文件哈希与会话掩膜索引，不写回清单，也不把推断值冒充标定。
    photoSet.photos.push({ ...photo, ...(foregroundMask ? { foregroundMask } : {}), sha256: digest });
  }
  if (!fullViews) {
    fail('manifest-view-missing', '清单里没有完成真实机位标定的整机照片；请先生成整机照片清单。detail/interior 补充图不能替代整机机位。');
  }
  return photoSet;
}

function loadModel(ctx) {
  let buf;
  try { buf = fs.readFileSync(ctx.paths.modelFile); } catch {
    fail('model-missing', '会话里还没有模型，无法复核零件；请先写入模型初稿。');
  }
  let model;
  try { model = JSON.parse(buf.toString('utf8')); } catch {
    fail('model-unparseable', '会话模型不是合法 JSON，复核已停止。');
  }
  if (!isRecord(model) || !Array.isArray(model.parts) || !model.parts.length) {
    fail('model-invalid', '会话模型没有零件数组，复核已停止。');
  }
  return { model, modelSha256: sha256Bytes(buf) };
}

function compactObject(value, keys) {
  const out = {};
  for (const key of keys) {
    const v = value?.[key];
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[key] = typeof v === 'string' ? cleanText(v) : v;
    else if (Array.isArray(v) && v.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x))) {
      out[key] = v.slice(0, MAX_ARRAY).map((x) => (typeof x === 'string' ? cleanText(x) : x));
    }
  }
  return out;
}

function compactRows(rows, keys, limit = MAX_ARRAY) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, limit).map((row) => compactObject(row, keys));
}

function reasonRows(value, limit = MAX_ARRAY) {
  if (!Array.isArray(value)) return value === true ? ['已锁定或无可用证据'] : (value == null ? [] : [cleanText(value)]);
  return value.slice(0, limit).map((row) => cleanText(isRecord(row) ? (row.msg || row.reason || row.code || JSON.stringify(row)) : row));
}

function fmtAt(at) {
  if (!Array.isArray(at)) return '—';
  return `[${at.slice(0, 3).map((v) => (Number.isFinite(v) ? v : '?')).join(', ')}]`;
}

function orderedCandidateRows(rows, ranked, bestId) {
  const byId = new Map();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const id = text(row.id);
    if (id && !byId.has(id)) byId.set(id, row);
  }
  const seen = new Set();
  const out = [];
  const add = (id) => {
    if (!id || seen.has(id) || !byId.has(id)) return;
    seen.add(id);
    out.push(byId.get(id));
  };
  add(text(bestId));
  for (const row of ranked) add(text(row?.id));
  for (const id of byId.keys()) add(id);
  return out;
}

function compactChanges(hypothesis, partById) {
  const changes = Array.isArray(hypothesis?.changes) ? hypothesis.changes.filter(isRecord) : [];
  return changes.slice(0, MAX_CHANGES).map((change) => {
    const before = partById.get(change.partId) || {};
    const after = isRecord(change.after) ? change.after : {};
    const beforeRot = finiteOr(before.rot, 0);
    const beforeUp = upOr(before.up);
    const beforeSnot = finiteOr(before.snot, 0);
    return {
      partId: cleanText(change.partId),
      beforePart: cleanText(before.part),
      afterPart: cleanText(after.part ?? before.part),
      beforeAt: fmtAt(before.at),
      afterAt: fmtAt(after.at ?? before.at),
      beforeRot,
      afterRot: finiteOr(after.rot, 0),
      beforeUp,
      afterUp: upOr(after.up),
      beforeSnot,
      afterSnot: finiteOr(after.snot, 0),
      color: scalarOrNull(change.color ?? after.color ?? before.color),
    };
  });
}

function compactFineRow(row) {
  return {
    id: cleanText(row?.id),
    delta: num(row?.delta),
    support: num(row?.support),
    regress: num(row?.regress),
    views: viewCount(row?.views),
  };
}

function fineSummary(fine, fineRows) {
  const errors = reasonRows(fine.errors, 2);
  const warnings = reasonRows(fine.warnings, 2);
  const limitations = reasonRows(fine.limitations, 4);
  const truncated = fine.truncated === true || fine.stats?.truncated === true
    || fine.budget?.truncated === true;
  const available = fine.available === true && !truncated && errors.length === 0 && fineRows.length > 0;
  // 先说真实错误/截断原因，通用 limitations 只能作为补充说明。
  const reason = errors[0]
    || (truncated ? '精细几何证据已截断，不能作为完整结论' : '')
    || warnings[0]
    || limitations[0]
    || (available ? '' : '精细几何证据不足，已如实弃权');
  return { available, truncated, reason: cleanText(reason) };
}

/**
 * 校验 43A 新增的消歧报告。矛盾结论（不存在/非首位 bestId、截断仍唯一、rank 重复、
 * 无精细证据却带精细数值、声明 usedFine 但精细证据残缺）一律失败关闭。
 * ok:false 的消歧块只当作「不可用」，保留原 ranking，不把失败冒充成功排名。
 */
export function validateDisambiguation(raw, options = {}) {
  const opts = isRecord(options) ? options : {};
  const source = isRecord(opts.report) ? opts.report : null;
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) fail('disambiguation-protocol', '消歧结果必须是 JSON 对象');
  const required = ['ok', 'decision', 'bestId', 'ranked', 'reasons', 'usedFine', 'truncated', 'identityAccepted', 'applied'];
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) fail('disambiguation-protocol', `消歧结果缺少 ${key}`);
  }
  if (typeof raw.ok !== 'boolean' || typeof raw.usedFine !== 'boolean' || typeof raw.truncated !== 'boolean') {
    fail('disambiguation-protocol', '消歧的 ok/usedFine/truncated 必须是布尔值');
  }
  if (raw.identityAccepted !== false || raw.applied !== 0) {
    fail('read-only-violation', '消歧结果不得确认身份或写回模型');
  }
  if (!DISAMBIG_DECISIONS.has(raw.decision)) fail('disambiguation-protocol', '消歧决策不是已知枚举值');
  const hasBest = typeof raw.bestId === 'string' && SAFE_ID.test(raw.bestId);
  if (raw.bestId !== null && !hasBest) fail('disambiguation-best-id-invalid', '消歧 bestId 必须是合法 id 或 null');
  if ((raw.decision === 'review-candidate') !== hasBest) {
    fail('disambiguation-best-id-invalid', '只有 review-candidate 才能带 bestId，其余决策 bestId 必须为 null');
  }
  if (!Array.isArray(raw.ranked) || !Array.isArray(raw.reasons)
    || raw.reasons.some((r) => typeof r !== 'string')) {
    fail('disambiguation-protocol', '消歧 ranked/reasons 必须是数组，且 reasons 必须是字符串');
  }
  const known = new Set((Array.isArray(opts.knownIds) ? opts.knownIds : [])
    .filter((id) => typeof id === 'string' && id));
  const physicalTruncated = opts.physicalTruncated === true || source?.physical?.stats?.truncated === true;
  const baseTruncated = opts.baseTruncated === true || source?.ranking?.truncated === true;
  const anyTruncated = physicalTruncated || baseTruncated || raw.truncated === true;
  const seen = new Set();
  const ranks = new Set();
  const baseRanks = new Set();
  const ranked = [];
  for (const row of raw.ranked) {
    if (!isRecord(row) || typeof row.id !== 'string' || !known.has(row.id) || seen.has(row.id)) {
      fail('disambiguation-protocol', '消歧排名行必须引用唯一的已知物理候选 id');
    }
    if (typeof row.reasons !== 'string' && !Array.isArray(row.reasons)) {
      fail('disambiguation-protocol', '消歧排名行 reasons 必须是数组');
    }
    if (Array.isArray(row.reasons) && row.reasons.some((r) => typeof r !== 'string')) {
      fail('disambiguation-protocol', '消歧排名行 reasons 必须是字符串数组');
    }
    if (!Number.isInteger(row.rank) || row.rank < 1 || row.rank > known.size || ranks.has(row.rank)) {
      fail('disambiguation-rank-invalid', '消歧 rank 必须是 1..候选数之间唯一的整数');
    }
    if (raw.ok === true) {
      if (!Number.isInteger(row.baseRank) || row.baseRank < 1 || row.baseRank > known.size || baseRanks.has(row.baseRank)) {
        fail('disambiguation-rank-invalid', '消歧 baseRank 必须是 1..候选数之间唯一的整数');
      }
    } else if (row.baseRank !== null
      && (!Number.isInteger(row.baseRank) || row.baseRank < 1 || row.baseRank > known.size)) {
      fail('disambiguation-rank-invalid', '消歧 baseRank 必须是合法整数或 null');
    }
    if (row.delta !== null && (typeof row.delta !== 'number' || !Number.isFinite(row.delta))) {
      fail('disambiguation-metrics-invalid', '消歧 delta 必须是有限数字或协议明确的 null');
    }
    for (const key of ['support', 'regress']) {
      if (row[key] !== null && (!Number.isInteger(row[key]) || row[key] < 0)) {
        fail('disambiguation-metrics-invalid', `消歧 ${key} 必须是非负整数或协议明确的 null`);
      }
    }
    if (raw.usedFine === false && (row.delta !== null || row.support !== null || row.regress !== null)) {
      fail('disambiguation-metrics-invalid', '未采用精细证据时数值字段必须是 null，不能借用基础分数');
    }
    seen.add(row.id);
    ranks.add(row.rank);
    if (row.baseRank !== null) baseRanks.add(row.baseRank);
    ranked.push({
      id: row.id,
      rank: row.rank,
      baseRank: row.baseRank,
      delta: row.delta,
      support: row.support,
      regress: row.regress,
      reasons: Array.isArray(row.reasons) ? reasonRows(row.reasons, 4) : [cleanText(row.reasons)],
    });
  }
  if (raw.ok === true && ranked.length !== known.size) {
    fail('disambiguation-ranked-incomplete', '消歧排名必须唯一覆盖全部物理候选');
  }
  if (raw.ok === true) {
    if (hasBest && (!ranked.length || ranked[0].id !== raw.bestId || ranked[0].rank !== 1)) {
      fail('disambiguation-best-id-invalid', 'bestId 必须是物理候选中消歧排名第一的候选');
    }
    if (raw.decision === 'review-candidate' && anyTruncated) {
      fail('disambiguation-decision-truncated', '物理、基础排名或消歧任一路截断时不得宣称唯一');
    }
    if (raw.usedFine === true && anyTruncated) {
      fail('disambiguation-fine-unavailable', '任一路截断时不得声称采用完整精细证据');
    }
    if (raw.usedFine === true) {
      const fine = isRecord(opts.fine) ? opts.fine : null;
      const fineRows = Array.isArray(fine?.rows) ? fine.rows.filter(isRecord) : [];
      const fineIds = new Set();
      const skipped = fine?.stats?.candidatesSkipped;
      const fineErrors = fine?.errors;
      const fineOk = fine?.ok === true && fine?.available === true
        && Array.isArray(fineErrors) && fineErrors.length === 0
        && fine?.truncated !== true && fine?.stats?.truncated !== true && fine?.budget?.truncated !== true
        && (!Array.isArray(skipped) || skipped.length === 0)
        && fineRows.length === known.size;
      if (!fineOk) fail('disambiguation-fine-unavailable', '消歧声称使用精细证据，但精细证据不可用、截断、有缺件或报错');
      for (const row of fineRows) {
        if (typeof row.id !== 'string' || !known.has(row.id) || fineIds.has(row.id)
          || (typeof row.delta !== 'number' || !Number.isFinite(row.delta))
          || !Number.isInteger(row.support) || row.support < 0
          || !Number.isInteger(row.regress) || row.regress < 0
          || row.skipped === true || row.unavailable === true) {
          fail('disambiguation-fine-unavailable', '精细证据存在缺行、重复、跳过或非法数值');
        }
        fineIds.add(row.id);
      }
      const evaluated = fine?.stats?.candidatesEvaluated ?? fine?.stats?.evaluated;
      if ((Number.isInteger(evaluated) && evaluated !== known.size)
        || (Number.isInteger(fine?.stats?.candidates) && fine.stats.candidates !== known.size)) {
        fail('disambiguation-fine-unavailable', '精细证据统计与物理候选数不一致');
      }
      for (const row of ranked) {
        const fineRow = fineRows.find((r) => r.id === row.id);
        if (!fineRow || row.delta !== fineRow.delta || row.support !== fineRow.support || row.regress !== fineRow.regress) {
          fail('disambiguation-fine-unavailable', '消歧数值没有逐项绑定到真实精细证据行');
        }
      }
    }
  }
  const reasons = reasonRows(raw.reasons, 4);
  if (raw.ok !== true) {
    if (raw.decision !== 'insufficient' || raw.bestId !== null) {
      fail('disambiguation-protocol', 'ok:false 的消歧结果只能是 bestId 为 null 的 insufficient');
    }
    return { available: false, decision: raw.decision, bestId: null, ranked: [], reasons, usedFine: false, truncated: raw.truncated };
  }
  return { available: true, decision: raw.decision, bestId: raw.bestId, ranked, reasons, usedFine: raw.usedFine, truncated: raw.truncated };
}

/** 只保留 UI 需要的结论字段，避免原始帧、大对象和会话私有路径进入任务快照。 */
export function summarizeReview(report, model, binding, { mode = 'auto', storageSafe = false } = {}) {
  const rawRanked = Array.isArray(report?.ranking?.ranked) ? report.ranking.ranked : [];
  const partById = new Map((Array.isArray(model?.parts) ? model.parts : [])
    .filter(isRecord).map((p) => [p.id, p]));
  const partIds = Array.isArray(report?.stats?.inputs?.partIds) ? report.stats.inputs.partIds : [];
  const rawHypotheses = Array.isArray(report?.physical?.hypotheses) ? report.physical.hypotheses : [];
  const baseDecision = cleanText(report?.ranking?.decision);
  const baseBestId = text(report?.ranking?.bestId);
  const knownIds = rawHypotheses.filter(isRecord).map((h) => text(h.id)).filter(Boolean);
  const disamb = validateDisambiguation(report?.disambiguation, { knownIds, fine: report?.fineGeometry, report });
  const activeRanked = disamb?.available ? disamb.ranked : rawRanked;
  const activeBestId = disamb?.available ? disamb.bestId : baseBestId;
  const decision = disamb?.available ? disamb.decision : baseDecision;
  const rankedById = new Map();
  const baseRankById = new Map();
  for (const [i, row] of rawRanked.entries()) {
    if (!isRecord(row) || !text(row.id)) continue;
    if (!rankedById.has(text(row.id))) rankedById.set(text(row.id), row);
    if (!baseRankById.has(text(row.id))) baseRankById.set(text(row.id), Number.isInteger(row.rank) ? row.rank : i + 1);
  }
  const disambById = new Map((disamb?.ranked || []).map((row) => [row.id, row]));
  const orderedHypotheses = orderedCandidateRows(rawHypotheses, activeRanked, activeBestId);
  const shownHypotheses = orderedHypotheses.slice(0, MAX_ARRAY);
  const fullCandidates = shownHypotheses.map((h) => {
    const changes = compactChanges(h, partById);
    const first = changes[0] || {};
    const rankInfo = rankedById.get(text(h.id)) || {};
    const dRow = disambById.get(text(h.id)) || null;
    const baseRank = disamb?.available
      ? (dRow?.baseRank ?? baseRankById.get(text(h.id)) ?? null)
      : (baseRankById.get(text(h.id)) ?? null);
    return {
      id: cleanText(h.id),
      partId: first.partId || '',
      beforePart: first.beforePart || '',
      afterPart: first.afterPart || '',
      beforeAt: first.beforeAt || '—',
      afterAt: first.afterAt || '—',
      support: dRow?.support != null ? dRow.support : num(rankInfo.support),
      regress: dRow?.regress != null ? dRow.regress : num(rankInfo.regress),
      views: viewCount(rankInfo.views),
      verdict: cleanText(rankInfo.verdict),
      score: num(rankInfo.score),
      rank: disamb?.available ? (dRow?.rank ?? null) : baseRank,
      baseRank,
      fineDelta: disamb?.available ? (dRow?.delta ?? null) : null,
      changes,
    };
  });
  const candidateChanges = fullCandidates.flatMap((c) => c.changes.map((change) => ({
    candidateId: c.id, ...change,
  }))).slice(0, MAX_FLAT_CHANGES);
  // session-tasks 的 shrinkValue 会把含数组的候选对象压成计数；生产摘要保留平坦候选，
  // 联合变更明细放到顶层平坦表里，避免前端现有的 candidates 合同在存盘后消失。
  const candidates = storageSafe
    ? fullCandidates.map(({ changes, ...candidate }) => candidate)
    : fullCandidates;
  const candidateCount = rawHypotheses.filter(isRecord).length;
  const candidatesOmitted = Math.max(0, candidateCount - candidates.length);
  const selection = isRecord(report?.selection) ? report.selection : {};
  const fine = isRecord(report?.fineGeometry) ? report.fineGeometry : {};
  const physicalStats = compactObject(report?.physical?.stats, ['evaluated', 'truncated']);
  const blocked = selection.blocked === true
    || (Array.isArray(selection.blocked) && selection.blocked.length > 0);
  const rawFineRows = Array.isArray(fine.rows) ? fine.rows.filter(isRecord) : [];
  const orderedFineRows = orderedCandidateRows(rawFineRows, activeRanked, activeBestId);
  const fineRows = orderedFineRows.slice(0, MAX_ARRAY).map(compactFineRow);
  const summary = {
    format: PART_REVIEW_FORMAT,
    ok: report?.ok === true,
    mode,
    binding,
    decision: cleanText(decision),
    bestId: activeBestId,
    usedFine: disamb?.available === true ? disamb.usedFine : false,
    baseDecision,
    baseBestId,
    truncated: physicalStats.truncated === true || report?.ranking?.truncated === true
      || disamb?.truncated === true,
    evaluated: num(physicalStats.evaluated),
    selection: {
      selectedPartIds: Array.isArray(selection.selectedPartIds)
        ? selection.selectedPartIds.slice(0, MAX_ARRAY).map(cleanText) : [],
      blocked,
    },
    fineGeometry: fineSummary(fine, fineRows),
    applied: 0,
    identityAccepted: false,
    candidateCount,
    candidatesOmitted,
    fineRowCount: rawFineRows.length,
    fineRowsOmitted: Math.max(0, rawFineRows.length - fineRows.length),
  };
  const suspectsRaw = Array.isArray(selection.suspects) ? selection.suspects : [];
  const suspects = compactRows(suspectsRaw, ['partId', 'score', 'views'], MAX_ARRAY).map((s) => ({
    ...s,
    views: viewCount(s.views),
    reasons: reasonRows(suspectsRaw.find((row) => row?.partId === s.partId)?.reasons, 4),
  }));
  const lockedRows = (Array.isArray(model?.parts) ? model.parts : [])
    .filter((p) => p && (p.locked === true || p.status === 'confirmed') && partIds.includes(p.id))
    .slice(0, MAX_ARRAY)
    .map((p) => ({ partId: cleanText(p.id), part: cleanText(p.part), locked: p.locked === true, confirmed: p.status === 'confirmed' }));
  return {
    ...summary,
    suspects,
    candidates,
    candidateChanges,
    fineRows,
    lockedRows,
    retakes: compactRows(report?.retakes?.suggestions, ['kind', 'partIds', 'azimuth', 'elevation', 'reason'], 4).map((r) => ({
      ...r,
      partIds: Array.isArray(r.partIds) ? r.partIds.slice(0, 3).map(cleanText) : [],
    })),
    reasons: reasonRows([...(Array.isArray(report?.ranking?.reasons) ? report.ranking.reasons : []),
      ...reasonRows(selection.reasons), ...(disamb?.reasons || [])]),
    abstentionReasons: reasonRows(decision === 'review-candidate' ? [] : (report?.ranking?.reasons || []), 8),
    blockedReasons: reasonRows([
      ...(Array.isArray(selection.blocked) ? selection.blocked : []),
      ...(blocked && Array.isArray(selection.reasons) ? selection.reasons : []),
      ...(Array.isArray(report?.physical?.blocked) ? report.physical.blocked : []),
    ]),
    fineLimitations: reasonRows(fine.limitations, 4),
    errors: reasonRows(report?.errors, 8),
    warnings: reasonRows(report?.warnings, 8),
    limitations: reasonRows(report?.limitations, 6),
  };
}

function reportIssueText(issue) {
  if (isRecord(issue)) return cleanText(issue.msg || issue.message || issue.reason || issue.code || '复核报告返回错误');
  return cleanText(issue) || '复核报告返回错误';
}

function assertReport(report, { modelSha256, mode, partIds }) {
  if (!isRecord(report)) fail('part-review-protocol', '零件复核没有返回合法报告');
  const errors = report.errors == null ? [] : (Array.isArray(report.errors) ? report.errors : [report.errors]);
  if (report.ok !== true) {
    fail('review-incomplete', `零件复核报告未完成：${errors.length ? reportIssueText(errors[0]) : '报告明确返回 ok:false'}`);
  }
  if (errors.length) fail('review-errors', `零件复核报告携带错误：${reportIssueText(errors[0])}`);
  if (report.modelSha256 !== undefined && report.modelSha256 !== null && report.modelSha256 !== '') {
    if (typeof report.modelSha256 !== 'string' || !HEX64.test(report.modelSha256)) {
      fail('report-binding-invalid', '零件复核报告的模型绑定格式非法');
    }
    if (report.modelSha256.toLowerCase() !== modelSha256.toLowerCase()) {
      fail('report-binding-mismatch', '零件复核报告绑定的模型与当前会话不一致');
    }
  }
  const inputs = report.stats?.inputs;
  if (isRecord(inputs) && inputs.partIds !== undefined) {
    if (!Array.isArray(inputs.partIds)) fail('report-binding-mismatch', '零件复核报告的实例绑定格式非法');
    if (mode === 'manual' && JSON.stringify(inputs.partIds) !== JSON.stringify(partIds)) {
      fail('report-binding-mismatch', '零件复核报告的实例与本次请求不一致');
    }
  }
  if (report.applied !== undefined && report.applied !== 0) {
    fail('read-only-violation', '零件复核报告声明了写回，已拒绝');
  }
  if (report.identityAccepted === true) {
    fail('read-only-violation', '零件复核报告声明了身份确认，已拒绝');
  }
  const knownIds = (Array.isArray(report.physical?.hypotheses) ? report.physical.hypotheses : [])
    .filter(isRecord).map((h) => text(h.id)).filter(Boolean);
  validateDisambiguation(report.disambiguation, { knownIds, fine: report.fineGeometry, report });
}

/**
 * 建一个独立白名单执行器。`review` 只在测试中注入；生产使用真实的
 * `reviewPartHypotheses`，不允许任何替身进入 session-serve 默认链路。
 */
export function createPartReviewExecutor({ review = null, catalogLoader = null } = {}) {
  return async function photoPartReviewExecutor(ctx) {
    if (!ctx || !ctx.store || !ctx.paths || !ctx.task) fail('invalid-context', '执行器上下文不完整');
    if (ctx.task.sessionId && ctx.task.sessionId !== ctx.sessionId) fail('session-mismatch', '任务与当前会话不一致');
    const parsed = parsePartReviewParams(ctx.params);

    assertInputVersion(ctx);
    const before = captureInputState(ctx);
    const { model, modelSha256 } = loadModel(ctx);
    const photoSet = loadPhotoSet(ctx);

    let catalog;
    try {
      catalog = typeof catalogLoader === 'function'
        ? await catalogLoader(ctx.paths.root)
        : loadCatalog(ctx.paths.root);
    } catch {
      fail('catalog-unavailable', '零件目录无法读取，复核已停止。');
    }
    let runner = review;
    if (typeof runner !== 'function') {
      try { runner = (await import('../src/core/repair/review-part-hypotheses.js')).reviewPartHypotheses; } catch {
        fail('review-unavailable', '零件复核组件不可用');
      }
    }
    if (typeof runner !== 'function') fail('review-unavailable', '零件复核组件不可用');

    const masksDir = path.join(ctx.paths.sessionDir, 'masks');
    let report;
    try {
      report = await runner(model, photoSet, catalog, {
        dir: ctx.paths.photosDir,
        ...(fs.existsSync(masksDir) ? { maskDir: masksDir } : {}),
        modelSha256,
        maxTrials: MAX_TRIALS,
        maxRetakes: MAX_RETAKES,
        adaptive: true,
        fineGeometry: true,
        disambiguate: true,
        ...parsed.options,
      });
    } catch (err) {
      fail('part-review-failed', `零件复核执行失败：${cleanText(err?.message || err)}`);
    }
    assertReport(report, { modelSha256, mode: parsed.mode, partIds: parsed.options.partIds || [] });

    // 长任务期间模型 / 清单 / 原图 / 掩膜一旦变化，这份结论立刻作废，绝不写成成功。
    assertInputVersion(ctx);
    assertInputStateUnchanged(ctx, before);
    const versions = ctx.store.getVersions();
    const binding = {
      modelSha: versions.model.sha,
      modelN: versions.model.n,
      photoHash: versions.photos.hash,
      photoVersion: versions.photos.version,
      modelSha256,
    };
    try {
      return {
        ok: true,
        stage: PART_REVIEW_KIND,
        ...summarizeReview(report, model, binding, { mode: parsed.mode, storageSafe: true }),
      };
    } catch {
      fail('part-review-protocol', '零件复核报告无法生成紧凑摘要，已拒绝写成成功。');
    }
  };
}

export default createPartReviewExecutor;
