/**
 * @fileoverview Phase 34：确定性的照片证据融合、后续拍摄建议与受限物理假设。
 *
 * 本模块只做元数据级融合：显式链接（model/audit）与可见证据（scan/appearance）始终分开，
 * 任何个体身份都不会被自动确认（`identityAccepted: false`）。同一 SHA256 或同一照片 ID 只算一个
 * 独立视角；context / 整幅 interior / ambiguous / untrusted / stale / mixed 证据不产生身份推断。
 *
 * 输入中的 `audit` 应直接来自 `src/core/local-evidence.js#auditLocalEvidence`；
 * `appearance` 应直接来自 `src/core/local-appearance.js#compareLocalAppearance`。
 * 本模块不读取图片、不修改输入、不调用外部服务，也不 import 尚未落地的 A/B/D 文件。
 */
import { auditLocalEvidence } from '../local-evidence.js';
import { isTrialGeometrySupported } from '../convert/trial-substitutions.js';
import { partConnectors } from '../connectors/matching.js';
import { LOCK_SOURCE } from '../repair/part-hypotheses-locks.js';

const REPORT_FORMAT = 'brickkit-part-review/1';
const DEFAULT_MAX_TRIALS = 24;
const MAX_TRIALS_SANITY = 10000;
const MAX_RECT_AREA_FOR_LOCAL = 0.9;
const OVERBROAD_LINK_THRESHOLD = 2;
const MAX_REASONS = 12;
const MAX_PROVENANCE = 24;
const MAX_CANDIDATES_PER_PART = 12;
const MAX_GEOMETRIC_CANDIDATES = 6;
const LOCAL_KINDS = new Set(['detail', 'module', 'interior']);
const ORDINARY_CONNECTORS = new Set(['top', 'antistud']);
const AXIAL_CONNECTORS = new Set(['pin', 'axle', 'hole', 'bar', 'clip', 'tyre']);
const CONNECTOR_CACHE = new Map();
const VALID_SCAN_STATUSES = new Set(['isolated', 'ambiguous', 'context']);
const VALID_STATUSES = new Set(['confirmed', 'inferred', 'uncertain']);
const HEX64 = /^[0-9a-f]{64}$/i;
const RECT_EPS = 1e-9;

const SOURCE_PRIORITY = Object.freeze({
  'region-contradiction': 1,
  'visual-linked': 2,
  'inventory-overlap': 3,
  'overlay-catalog': 4,
  'same-size-hidden': 5,
});

const CANDIDATE_KIND = Object.freeze({
  'inventory-overlap': 'inventory-overlap',
  'visual-linked': 'visual-linked',
  'overlay-catalog': 'overlay-catalog',
  'same-size-hidden': 'geometric-only',
});

const COUNT_MEANINGS = Object.freeze({
  parts: 'model.parts 中可识别的零件实例数（重复/畸形 id 不计入）',
  photos: 'photoSet.photos 中有非空 id 的照片行数（包含 context 与非局部照片）',
  links: 'audit.photos[].partIds 去重后的局部照片显式链接数',
  independentViews: '按 SHA256 去重、无 hash 时按照片 ID 去重的独立视角组数',
  usableIndependentViews: '其中 status=isolated 且区域/哈希可信、可用于物理假设的视角组数',
  duplicatePhotos: '与其他照片共享同一 SHA256 的照片 ID 数',
  overbroadPhotos: 'detail 单件/歧义照片显式链接到 2 个及以上实例、必须人工消歧的照片数（module/interior context 不计）',
  ambiguousViews: 'scan.status=ambiguous 或证据来源无法唯一对应的视角数',
  contextViews: 'scan.status=context 或整幅照片（含 interior 整幅）不能确认身份的视角数',
  explicitRegionContradictions: 'appearance 提供显式 rectNorm 且判为 contradiction 的零件数',
  unknownViews: '去重后的未知/不可信/stale/mixed 视角组数（不是矛盾证明，不按零件重复计数）',
  distinctViewCounts: '按 viewGroupId 去分的 linked/usable/unknown 视角组计数',
  candidates: '去重后的候选目录零件号数（已排除当前件号与非目录件号）',
  physicalCandidates: '具显式来源的物理假设候选数（不含纯几何同尺寸候选）',
  geometricOnlyCandidates: '仅由目录同尺寸生成的几何候选数（绝不视为视觉确认）',
  requests: '交给后续物理测试的请求数（每个请求可有 1..N 个候选）',
  uniqueTrials: '去重后的 (partId, catalog candidate) 物理测试对数',
  maxTrials: '本次允许的最大唯一测试对数',
  actions: '人工复核/补拍建议数',
  manualLocks: '显式人工/用户确认锁定零件数（不因 status 推断）',
  protectedParts: '显式 protectedPartIds、机构或依赖保护、rootAt 偏移的零件实例数（不含 module 成员关系）',
  confirmedLocks: 'status=confirmed 的真值锁零件数',
  upstreamFailed: 'audit/scan/appearance 任一上游报告失败；为真时不生成 requests',
  errors: '输入或结构错误数（ok=false）',
  warnings: '证据缺口、降级、预算截断等警告数（不改变 ok）',
});

// ───────────────────────────── 通用安全工具

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeText(value, max = 1200) {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}…` : value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return String(value);
  return null;
}

function cleanId(value) {
  const text = safeText(value, 200);
  return text === null ? null : (text.trim() || null);
}

function finiteOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function uniquePreserve(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** 将任意输入派生值收敛成 JSON-safe 数据；不返回 Map/Set/undefined/NaN/循环引用。 */
function jsonSafe(value, seen = new WeakSet(), depth = 0) {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (depth > 16) return '[depth-limit]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const clean = jsonSafe(item, seen, depth + 1);
        return clean === undefined ? null : clean;
      });
    }
    if (isRecord(value)) {
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        const clean = jsonSafe(item, seen, depth + 1);
        if (clean !== undefined) out[key] = clean;
      }
      return out;
    }
    return safeText(value) ?? null;
  } finally {
    seen.delete(value);
  }
}

function addIssue(list, code, msg, extra = {}, source = 'part-review') {
  list.push(jsonSafe({ code: String(code || 'issue'), msg: String(msg || ''), source, ...extra }));
}

function issueKey(issue) {
  return JSON.stringify([
    issue?.code ?? null, issue?.msg ?? null, issue?.source ?? null,
    issue?.partId ?? null, issue?.photoId ?? null, issue?.index ?? null,
  ]);
}

function dedupeIssues(issues) {
  const seen = new Set();
  const out = [];
  for (const issue of issues) {
    const key = issueKey(issue);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  return out;
}

function copyIssueList(raw, target, source) {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const extra = {};
    for (const [key, value] of Object.entries(item)) {
      if (key === 'code' || key === 'msg' || key === 'source') continue;
      extra[key] = value;
    }
    addIssue(target, safeText(item.code, 120) || `${source}-issue`, safeText(item.msg, 1200) || '', extra, source);
  }
}

function normalizeRect(rect) {
  if (!Array.isArray(rect) || rect.length !== 4) return null;
  const values = rect.map(finiteOrNull);
  if (values.some((v) => v === null)) return null;
  const [x, y, w, h] = values;
  if (x < 0 || y < 0 || x > 1 || y > 1 || w <= 0 || h <= 0 || w > 1 || h > 1) return null;
  if (x + w > 1 + RECT_EPS || y + h > 1 + RECT_EPS) return null;
  return values;
}

function rectArea(rect) {
  return rect ? rect[2] * rect[3] : 1;
}

function normalizeList(value) {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of raw) {
    const text = safeText(item, 200);
    if (text !== null && text.trim() !== '') out.push(text.trim());
  }
  return uniquePreserve(out);
}

function evidencePhotoIds(raw) {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of items) {
    if (typeof item === 'string' || typeof item === 'number') {
      const id = cleanId(item);
      if (id) out.push(id);
    } else if (isRecord(item)) {
      const id = cleanId(item.photo ?? item.photoId);
      if (id) out.push(id);
    }
  }
  return uniquePreserve(out);
}

// ───────────────────────────── 输入归一化

function normalizeModelParts(model, errors) {
  const parts = [];
  const byId = new Map();
  if (!isRecord(model) || !Array.isArray(model.parts)) return { parts, byId };

  for (let index = 0; index < model.parts.length; index++) {
    const raw = model.parts[index];
    if (!isRecord(raw)) {
      addIssue(errors, 'part-invalid', `parts[${index}] 必须是对象`, { index });
      continue;
    }
    const partId = cleanId(raw.id);
    if (!partId) {
      addIssue(errors, 'part-id-missing', `parts[${index}] 缺少非空 id`, { index });
      continue;
    }
    if (byId.has(partId)) {
      addIssue(errors, 'part-id-duplicate', `零件 id 重复：${partId}`, { partId, index });
      continue;
    }
    const partNumber = cleanId(raw.part);
    if (!partNumber) addIssue(errors, 'part-number-invalid', `零件 ${partId} 的 part 必须是非空字符串`, { partId, index });
    const color = finiteOrNull(raw.color) ?? (safeText(raw.color, 80) || null);
    const status = safeText(raw.status, 80);
    if (status !== null && !VALID_STATUSES.has(status)) {
      addIssue(errors, 'part-status-invalid', `零件 ${partId} 的 status 不是已登记状态：${status}`, { partId, index, status });
    }
    const evidenceRefs = evidencePhotoIds(raw.evidence);
    const row = {
      partId,
      index,
      part: partNumber,
      color,
      status,
      statusState: status && VALID_STATUSES.has(status) ? status : (status ? 'invalid' : 'missing'),
      evidenceRefs,
      raw,
    };
    parts.push(row);
    byId.set(partId, row);
  }
  return { parts, byId };
}

function normalizePhotoSet(photoSet, errors) {
  const photos = [];
  const byId = new Map();
  const byHash = new Map();
  if (!isRecord(photoSet) || !Array.isArray(photoSet.photos)) return { photos, byId, byHash };

  for (let index = 0; index < photoSet.photos.length; index++) {
    const raw = photoSet.photos[index];
    if (!isRecord(raw)) {
      addIssue(errors, 'photo-invalid', `photos[${index}] 必须是对象`, { index });
      continue;
    }
    const photoId = cleanId(raw.id);
    if (!photoId) {
      addIssue(errors, 'photo-id-missing', `photos[${index}] 缺少非空 id`, { index });
      continue;
    }
    if (byId.has(photoId)) {
      addIssue(errors, 'photo-id-duplicate', `照片 id 重复：${photoId}`, { photoId, index });
      continue;
    }
    const kind = cleanId(raw.kind) || 'unknown';
    const sha = typeof raw.sha256 === 'string' && HEX64.test(raw.sha256.trim())
      ? raw.sha256.trim().toLowerCase()
      : null;
    const row = { photoId, index, kind, localKind: LOCAL_KINDS.has(kind), sha256: sha, raw };
    photos.push(row);
    byId.set(photoId, row);
    if (sha) {
      if (!byHash.has(sha)) byHash.set(sha, []);
      byHash.get(sha).push(row);
    }
  }
  return { photos, byId, byHash };
}

function normalizeAudit(rawAudit, errors, warnings, fallback) {
  if (!isRecord(rawAudit) || !Array.isArray(rawAudit.parts) || !Array.isArray(rawAudit.photos)) {
    addIssue(errors, 'audit-invalid', 'audit 必须是含 parts/photos 数组的 auditLocalEvidence 输出');
    if (!fallback) return { parts: new Map(), photos: new Map(), source: null };
    try {
      const computed = auditLocalEvidence(fallback.model, fallback.photoSet, fallback.observations);
      addIssue(warnings, 'audit-recomputed', '未提供可用 audit，已用 auditLocalEvidence 重新计算（只读）');
      return normalizeAudit(computed, errors, warnings, null);
    } catch (error) {
      addIssue(errors, 'audit-recompute-failed', `auditLocalEvidence 调用失败：${error?.message || error}`);
      return { parts: new Map(), photos: new Map(), source: null };
    }
  }
  copyIssueList(rawAudit.errors, errors, 'audit');
  copyIssueList(rawAudit.warnings, warnings, 'audit');
  const parts = new Map();
  const photos = new Map();
  for (const row of rawAudit.parts) {
    if (!isRecord(row)) continue;
    const id = cleanId(row.id);
    if (!id || parts.has(id)) continue;
    parts.set(id, {
      id,
      part: cleanId(row.part),
      color: finiteOrNull(row.color) ?? (safeText(row.color, 80) || null),
      status: safeText(row.status, 80),
      localPhotoIds: evidencePhotoIds(row.localPhotoIds),
    });
  }
  for (const row of rawAudit.photos) {
    if (!isRecord(row)) continue;
    const id = cleanId(row.id);
    if (!id || photos.has(id)) continue;
    photos.set(id, {
      id,
      kind: cleanId(row.kind) || 'unknown',
      partIds: normalizeList(row.partIds),
    });
  }
  return { parts, photos, source: rawAudit };
}

function normalizeScan(rawScan, errors, warnings) {
  const rows = new Map();
  if (!isRecord(rawScan) || !Array.isArray(rawScan.photos)) {
    addIssue(errors, 'scan-invalid', 'scan 必须是含 photos 数组的扫描结果对象');
    return { rows, ok: false, source: rawScan, errorCount: 0 };
  }
  copyIssueList(rawScan.errors, errors, 'scan');
  copyIssueList(rawScan.warnings, warnings, 'scan');
  const ok = rawScan.ok !== false;
  for (let index = 0; index < rawScan.photos.length; index++) {
    const raw = rawScan.photos[index];
    if (!isRecord(raw)) {
      addIssue(errors, 'scan-row-invalid', `scan.photos[${index}] 必须是对象`, { index });
      continue;
    }
    const photoId = cleanId(raw.photoId);
    if (!photoId) {
      addIssue(errors, 'scan-row-photo-id-missing', `scan.photos[${index}] 缺少 photoId`, { index });
      continue;
    }
    if (rows.has(photoId)) {
      addIssue(warnings, 'scan-row-duplicate', `scan 对照片 ${photoId} 有多行，仅采用第一行`, { photoId, index });
      continue;
    }
    const status = cleanId(raw.status);
    if (status && !VALID_SCAN_STATUSES.has(status)) {
      addIssue(warnings, 'scan-status-unknown', `照片 ${photoId} 的 scan.status=${status} 无法判定，按不可信处理`, { photoId, status });
    }
    const rect = normalizeRect(raw.rectNorm);
    if (raw.rectNorm !== null && raw.rectNorm !== undefined && !rect) {
      addIssue(warnings, 'scan-rect-invalid', `照片 ${photoId} 的 rectNorm 非法，不能作为局部区域证据`, { photoId });
    }
    const candidates = [];
    const rawCandidates = Array.isArray(raw.candidates) ? raw.candidates : [];
    for (let ci = 0; ci < rawCandidates.length; ci++) {
      const candidate = rawCandidates[ci];
      if (!isRecord(candidate)) continue;
      const part = cleanId(candidate.part);
      if (!part) continue;
      candidates.push({
        part,
        score: finiteOrNull(candidate.score),
        rank: finiteOrNull(candidate.rank),
        comparisonOnly: candidate.comparisonOnly === true,
        source: cleanId(candidate.source) || null,
      });
    }
    const reasons = normalizeList(raw.reasons).slice(0, MAX_REASONS);
    const uniqueCandidates = uniquePreserve(candidates.map((c) => c.part))
      .map((id) => candidates.find((c) => c.part === id));
    const eligibleScores = uniqueCandidates
      .filter((candidate) => !candidate.comparisonOnly && candidate.score !== null)
      .map((candidate) => candidate.score);
    const topScore = eligibleScores.length ? Math.max(...eligibleScores) : null;
    const topTies = topScore === null ? [] : uniqueCandidates
      .filter((candidate) => !candidate.comparisonOnly
        && candidate.score !== null
        && Math.abs(candidate.score - topScore) <= 1e-4);
    const tieAtTop = reasons.some((reason) => /tie-at-top=/i.test(reason));
    const declaredTieCount = reasons
      .map((reason) => /top-tie-count=(\d+)/i.exec(reason))
      .filter(Boolean)
      .some((match) => Number(match[1]) > 1);
    const topScoreAmbiguous = tieAtTop || declaredTieCount || topTies.length > 1;
    const colorCandidates = [];
    for (const candidate of Array.isArray(raw.colorCandidates) ? raw.colorCandidates : []) {
      if (!isRecord(candidate)) continue;
      const color = finiteOrNull(candidate.color);
      if (color === null) continue;
      colorCandidates.push({ color, deltaE: finiteOrNull(candidate.deltaE) });
    }
    if (raw.identityAccepted === true) {
      addIssue(warnings, 'scan-identity-claim-ignored', `照片 ${photoId} 的 scan.identityAccepted=true 被忽略：本阶段不接受身份确认`, { photoId });
    }
    rows.set(photoId, {
      photoId,
      kind: cleanId(raw.kind),
      status: status && VALID_SCAN_STATUSES.has(status) ? status : 'untrusted',
      rectNorm: rect,
      hasRect: Array.isArray(raw.rectNorm),
      candidates: uniqueCandidates,
      candidateCount: uniqueCandidates.length,
      topScoreAmbiguous,
      colorCandidates,
      reasons,
      identityAccepted: false,
      ok,
    });
  }
  return { rows, ok, source: rawScan, errorCount: Array.isArray(rawScan.errors) ? rawScan.errors.length : 0 };
}

function normalizeAppearance(rawAppearance, errors, warnings) {
  const out = { available: false, ok: false, byKey: new Map(), byPart: new Map(), crossView: [] };
  if (rawAppearance === null || rawAppearance === undefined) return out;
  if (!isRecord(rawAppearance)) {
    addIssue(errors, 'appearance-invalid', 'appearance 必须是 compareLocalAppearance 输出对象或 null');
    return out;
  }
  out.available = true;
  out.ok = rawAppearance.ok !== false;
  out.source = rawAppearance;
  out.errorCount = Array.isArray(rawAppearance.errors) ? rawAppearance.errors.length : 0;
  copyIssueList(rawAppearance.errors, errors, 'appearance');
  copyIssueList(rawAppearance.warnings, warnings, 'appearance');

  for (const comparison of Array.isArray(rawAppearance.comparisons) ? rawAppearance.comparisons : []) {
    if (!isRecord(comparison)) continue;
    const partId = cleanId(comparison.partId);
    const photoId = cleanId(comparison.photoId);
    if (!partId || !photoId) continue;
    if (comparison.identityAccepted === true) {
      addIssue(warnings, 'appearance-identity-claim-ignored', `appearance 对 ${partId}/${photoId} 的 identityAccepted=true 被忽略`, { partId, photoId });
    }
    const sha = isRecord(comparison.sha256)
      ? {
          declared: safeText(comparison.sha256.declared, 120),
          actual: safeText(comparison.sha256.actual, 120),
          verified: comparison.sha256.verified === true,
        }
      : { declared: null, actual: null, verified: false };
    if (sha.declared && sha.actual && sha.declared.toLowerCase() !== sha.actual.toLowerCase()) sha.verified = false;
    const verdict = cleanId(comparison.verdict) || 'unknown';
    const alternatives = [];
    for (const alt of Array.isArray(comparison.alternatives) ? comparison.alternatives : []) {
      if (!isRecord(alt)) continue;
      const color = finiteOrNull(alt.color);
      if (color === null) continue;
      alternatives.push({
        color,
        name: safeText(alt.name, 120),
        zh: safeText(alt.zh, 120),
        hex: safeText(alt.hex, 40),
        deltaE: finiteOrNull(alt.deltaE),
        rank: finiteOrNull(alt.rank),
      });
    }
    const row = {
      partId,
      photoId,
      verdict,
      rectNorm: normalizeRect(comparison.rectNorm),
      expectedColor: isRecord(comparison.expectedColor) ? finiteOrNull(comparison.expectedColor.color) : null,
      alternatives,
      sha,
      abstainReasons: normalizeList(comparison.abstainReasons).slice(0, MAX_REASONS),
      disagreement: comparison.crossViewDisagreement === true,
      identityAccepted: false,
    };
    out.byKey.set(`${partId}|${photoId}`, row);
    if (!out.byPart.has(partId)) out.byPart.set(partId, []);
    out.byPart.get(partId).push(row);
  }

  const stats = isRecord(rawAppearance.stats) ? rawAppearance.stats : {};
  if (isRecord(stats.perPart)) {
    for (const [partId, raw] of Object.entries(stats.perPart)) {
      if (!isRecord(raw) || out.byPart.has(partId)) continue;
      const alternatives = [];
      for (const alt of Array.isArray(raw.consensusAlternatives) ? raw.consensusAlternatives : []) {
        if (!isRecord(alt)) continue;
        const color = finiteOrNull(alt.color);
        if (color === null) continue;
        alternatives.push({ color, name: safeText(alt.name, 120), zh: safeText(alt.zh, 120), deltaE: finiteOrNull(alt.meanDeltaE) });
      }
      out.byPart.set(partId, [{
        partId,
        photoId: null,
        verdict: cleanId(raw.status) || 'unknown',
        rectNorm: null,
        expectedColor: finiteOrNull(raw.expectedColor),
        alternatives,
        sha: { declared: null, actual: null, verified: false },
        abstainReasons: normalizeList(raw.disagreementReasons).slice(0, MAX_REASONS),
        disagreement: raw.disagreement === true,
        identityAccepted: false,
        aggregateOnly: true,
      }]);
    }
  }
  for (const row of Array.isArray(stats.crossViewDisagreements) ? stats.crossViewDisagreements : []) {
    if (!isRecord(row)) continue;
    out.crossView.push({
      partId: cleanId(row.partId),
      photoIds: evidencePhotoIds(row.photoIds),
      reasons: normalizeList(row.reasons).slice(0, MAX_REASONS),
    });
  }
  return out;
}

function normalizeObservations(rawObservations, warnings) {
  const items = [];
  if (rawObservations === null || rawObservations === undefined) return items;
  if (!isRecord(rawObservations)) {
    addIssue(warnings, 'observations-ignored', 'observations 不是对象，已忽略');
    return items;
  }
  const inventory = rawObservations.inventory;
  if (inventory === undefined || inventory === null) return items;
  if (!Array.isArray(inventory)) {
    addIssue(warnings, 'observations-inventory-ignored', 'observations.inventory 不是数组，已忽略');
    return items;
  }
  for (let index = 0; index < inventory.length; index++) {
    const raw = inventory[index];
    if (!isRecord(raw)) continue;
    items.push({
      index,
      feature: safeText(raw.feature, 200),
      parts: normalizeList(raw.part),
      colors: normalizeList(raw.color),
      counts: normalizeList(raw.count),
      evidence: evidencePhotoIds(raw.evidence),
    });
  }
  return items;
}

function normalizeSize(value) {
  if (!Array.isArray(value) || value.length < 2) return null;
  const [a, b] = value.map(finiteOrNull);
  if (a === null || b === null || a <= 0 || b <= 0) return null;
  return [a, b];
}

function normalizeHeight(value) {
  const h = finiteOrNull(value);
  return h !== null && h > 0 ? h : null;
}

function normalizeCatalog(rawCatalog, warnings) {
  const byId = new Map();
  let entries = [];
  let container = rawCatalog;
  if (Array.isArray(rawCatalog)) {
    entries = rawCatalog.map((def) => [null, def]);
  } else if (isRecord(rawCatalog)) {
    const candidate = rawCatalog.parts ?? rawCatalog.definitions ?? rawCatalog.catalog;
    if (Array.isArray(candidate)) entries = candidate.map((def) => [null, def]);
    else if (isRecord(candidate)) entries = Object.entries(candidate);
    else entries = Object.entries(rawCatalog);
  }
  for (const [key, def] of entries) {
    if (!isRecord(def)) continue;
    const id = cleanId(def.partId ?? def.id ?? def.part ?? key);
    if (!id || byId.has(id)) continue;
    const size = normalizeSize(def.size ?? def.sizeStud ?? def.geometry?.sizeStud ?? def.dimensions?.studs ?? def.bbox);
    const height = normalizeHeight(def.h ?? def.heightPlate ?? def.geometry?.heightPlate ?? def.height);
    const color = finiteOrNull(def.color ?? def.colorId ?? def.ldrawColor);
    byId.set(id, {
      id,
      name: safeText(def.name, 200),
      zh: safeText(def.zh ?? def.nameZh, 200),
      kind: safeText(def.kind ?? def.category, 100),
      size,
      height,
      color,
      colorName: safeText(def.colorName, 120),
      raw: def,
    });
  }
  if (byId.size === 0) addIssue(warnings, 'catalog-empty', '目录里没有可识别的零件号，无法生成任何候选');
  return byId;
}

function geometryKey(entry) {
  // 同一姿态原位替换要求 size 的顺序也一致；B 的 shapeMismatch 不做旋转归一化。
  if (!entry?.size || entry.size.length !== 2) return null;
  const [a, b] = entry.size;
  const sizeKey = `${a}x${b}`;
  return entry.height ? `${sizeKey}h${entry.height}` : sizeKey;
}

function partGeometry(partRow, catalog) {
  const fromCatalog = catalog.get(partRow.part);
  if (fromCatalog?.size) return fromCatalog;
  const raw = partRow.raw || {};
  const size = normalizeSize(raw.size ?? raw.sizeStud ?? raw.geometry?.sizeStud);
  const height = normalizeHeight(raw.h ?? raw.heightPlate ?? raw.geometry?.heightPlate);
  if (!size && !height) return null;
  return { id: partRow.part, size, height, name: null, zh: null, kind: null, color: finiteOrNull(raw.color) };
}

function detectLocks(model, parts, observations = null) {
  const byId = new Map();
  const manual = [];
  const allLocks = [];
  const protectedReasons = new Map();
  const protectedSources = new Map();
  const addProtected = (id, reason, source) => {
    const partId = cleanId(id);
    if (!partId) return;
    if (!protectedReasons.has(partId)) protectedReasons.set(partId, new Set());
    protectedReasons.get(partId).add(reason);
    if (typeof source === 'string' && source) {
      if (!protectedSources.has(partId)) protectedSources.set(partId, new Set());
      protectedSources.get(partId).add(source);
    }
  };

  // 只有显式列出的模块成员才是依赖保护；part.module  membership 本身不算锁。
  for (const module of Array.isArray(model?.modules) ? model.modules : []) {
    for (const member of normalizeList(module?.parts)) addProtected(member, `模块 ${cleanId(module?.id) || '?'} 的成员清单`, LOCK_SOURCE.MODULE_MEMBER);
  }
  for (const mechanism of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    for (const member of normalizeList(mechanism?.parts)) addProtected(member, `机构 ${cleanId(mechanism?.id) || '?'} 的运动件`, LOCK_SOURCE.MECHANISM);
  }
  for (const listName of ['restSupports', 'groundSupports', 'assemblyAccess']) {
    for (const item of Array.isArray(model?.[listName]) ? model[listName] : []) {
      if (!isRecord(item)) continue;
      for (const id of normalizeList(item.part ?? item.parts ?? item.on)) addProtected(id, `${listName} 依赖`, LOCK_SOURCE.SUPPORT);
    }
  }
  for (const part of parts) {
    const dependencies = [
      [part.raw?.snap?.on, LOCK_SOURCE.SNAP_PARENT],
      [part.raw?.mount, LOCK_SOURCE.MOUNT_PARENT],
      [part.raw?.subassemblyAnchor, LOCK_SOURCE.SUBASSEMBLY_ANCHOR_PARENT],
    ];
    for (const [parent, source] of dependencies) {
      addProtected(parent, `被 ${part.partId} 依赖`, source);
    }
  }
  for (const field of ['protectedPartIds', 'protected', 'lockedPartIds']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of normalizeList(source)) addProtected(id, `显式 ${field}`, LOCK_SOURCE.EXPLICIT_PROTECTED);
    }
  }

  const manualIds = new Map();
  const manualSources = new Map();
  const addManual = (id, reason, source) => {
    const partId = cleanId(id);
    if (!partId) return;
    if (!manualIds.has(partId)) manualIds.set(partId, new Set());
    manualIds.get(partId).add(reason);
    if (typeof source === 'string' && source) {
      if (!manualSources.has(partId)) manualSources.set(partId, new Set());
      manualSources.get(partId).add(source);
    }
  };
  for (const field of ['lockedIds', 'locked', 'manualLocks']) {
    for (const id of normalizeList(model?.[field])) addManual(id, `模型显式 ${field}`, LOCK_SOURCE.MANUAL);
  }
  for (const fact of Array.isArray(observations?.lockedFacts) ? observations.lockedFacts : []) {
    if (!isRecord(fact) || fact.authority !== 'user-confirmed') continue;
    for (const id of normalizeList(fact.partIds)) {
      addManual(id, `user-confirmed 真值锁 ${cleanId(fact.key) || '?'}`, LOCK_SOURCE.USER_CONFIRMED);
    }
  }

  for (const part of parts) {
    const raw = part.raw || {};
    const reasons = [];
    const lockSources = new Set();
    let isManual = manualIds.has(part.partId);
    if (isManual) {
      reasons.push(...manualIds.get(part.partId));
      for (const source of manualSources.get(part.partId) || []) lockSources.add(source);
    }
    for (const [field, label] of [
      ['locked', 'locked:true'],
      ['manualLock', 'manualLock:true'],
      ['userLocked', 'userLocked:true'],
      ['lock', 'lock:true'],
      ['frozen', 'frozen:true'],
    ]) {
      if (raw[field] === true) {
        isManual = true;
        reasons.push(`显式 ${label}`);
        lockSources.add(LOCK_SOURCE.MANUAL);
      }
    }
    if (cleanId(raw.lockedBy) || cleanId(raw.lockReason)) {
      isManual = true;
      reasons.push(`锁定说明：${cleanId(raw.lockReason) || cleanId(raw.lockedBy)}`);
      lockSources.add(LOCK_SOURCE.MANUAL);
    }

    const protectedSet = protectedReasons.get(part.partId) || new Set();
    const isProtected = protectedSet.size > 0;
    if (isProtected) {
      reasons.push(...protectedSet);
      for (const source of protectedSources.get(part.partId) || []) lockSources.add(source);
    }
    if (Array.isArray(raw.rootAt) && Array.isArray(raw.at)
      && raw.rootAt.some((value, index) => value !== raw.at[index])) {
      reasons.push('rootAt 与 at 不一致');
    }
    const rootMoved = Array.isArray(raw.rootAt) && Array.isArray(raw.at)
      && raw.rootAt.some((value, index) => value !== raw.at[index]);
    if (rootMoved) lockSources.add(LOCK_SOURCE.ROOT_OFFSET);
    const isConfirmed = part.status === 'confirmed';
    if (isConfirmed) {
      reasons.push('status:confirmed');
      lockSources.add(LOCK_SOURCE.CONFIRMED);
    }
    const effectiveProtected = isProtected || rootMoved;
    const effectiveLocked = isManual || isConfirmed || effectiveProtected;
    const entry = {
      partId: part.partId,
      locked: isManual,
      protected: effectiveProtected,
      confirmed: isConfirmed,
      effectiveLocked,
      reason: uniquePreserve(reasons).join('；') || null,
      lockSources: [...lockSources].sort(),
    };
    byId.set(part.partId, entry);
    if (isManual) manual.push({ partId: part.partId, reason: entry.reason });
    if (effectiveLocked) allLocks.push({ partId: part.partId, reason: entry.reason, kind: isManual ? 'manual' : effectiveProtected ? 'protected' : 'confirmed' });
  }
  return { byId, manual, allLocks, protectedIds: protectedReasons };
}

// ───────────────────────────── 照片与视角

function classifyPhoto(row, scanRow, overbroad) {
  const flags = [];
  const status = scanRow?.status ?? 'unscanned';
  const rect = scanRow?.rectNorm ?? null;
  const area = rectArea(rect);
  const wholeFrame = !rect || area >= MAX_RECT_AREA_FOR_LOCAL;
  const reasons = scanRow?.reasons || [];
  const mixed = reasons.some((reason) => /mixed|混杂|混合/i.test(reason));
  const stale = reasons.some((reason) => /stale|过期|不一致/i.test(reason));
  const contextStatus = status === 'context' || scanRow?.kind === 'context' || !row.localKind || (row.kind === 'interior' && wholeFrame);
  let evidenceKind = 'unscanned';
  let usableForIdentity = false;

  if (status === 'isolated' && rect && !wholeFrame && row.sha256 && !overbroad
    && !scanRow?.topScoreAmbiguous && !mixed && !stale && scanRow?.ok !== false) {
    evidenceKind = 'isolated-view';
    usableForIdentity = true;
  } else if (overbroad) {
    evidenceKind = 'overbroad-view';
    flags.push('overbroad-group-citation');
  } else if (status === 'ambiguous' || scanRow?.topScoreAmbiguous) {
    evidenceKind = 'ambiguous-view';
    flags.push(scanRow?.topScoreAmbiguous ? 'ambiguous-top-score' : 'ambiguous-view');
  } else if (contextStatus) {
    evidenceKind = 'context-view';
    flags.push('context-no-identity', ...(row.kind === 'interior' ? ['interior-whole-frame'] : []));
  } else if (status === 'untrusted') {
    evidenceKind = 'untrusted-view';
    flags.push('untrusted-view');
  } else if (!scanRow) {
    flags.push('unscanned');
  }
  if (mixed) flags.push('mixed-view');
  if (stale) flags.push('stale-view');
  if (!row.sha256) flags.push('no-valid-hash');
  if (rect && !scanRow?.rectNorm) flags.push('rect-unavailable');
  if (status === 'isolated' && !rect) flags.push('isolated-without-region');
  return { evidenceKind, usableForIdentity, wholeFrame, flags: uniquePreserve(flags) };
}

function buildPhotoRows(ctx) {
  const overbroadThreshold = OVERBROAD_LINK_THRESHOLD;
  const rows = [];
  const byId = new Map();
  for (const photo of ctx.photos) {
    const scanRow = ctx.scan.rows.get(photo.photoId) || null;
    const auditRow = ctx.audit.photos.get(photo.photoId) || null;
    const linkedPartIds = uniquePreserve((auditRow?.partIds || []).filter((id) => ctx.partById.has(id)));
    const hashGroup = photo.sha256 ? ctx.photoSetByHash.get(photo.sha256) || [] : [];
    const duplicateOf = hashGroup.length > 1 ? hashGroup[0].photoId : null;
    const viewGroupId = photo.sha256 ? `sha:${photo.sha256}` : `id:${photo.photoId}`;
    const linkCount = linkedPartIds.length;
    const scanStatus = scanRow?.status ?? 'unscanned';
    // 只有 detail 的单件/歧义视角才需要按实例消歧；module/interior 多件引用属于正常 context。
    const overbroad = photo.kind === 'detail' && scanStatus !== 'context'
      && linkCount >= OVERBROAD_LINK_THRESHOLD;
    const classification = classifyPhoto(photo, scanRow, overbroad);
    const flags = [...classification.flags];
    if (duplicateOf && duplicateOf !== photo.photoId) flags.push('duplicate-sha');
    const candidateDetails = scanRow?.candidates ?? [];
    const usableCandidates = candidateDetails.filter((candidate) => candidate.comparisonOnly !== true);

    const row = {
      photoId: photo.photoId,
      kind: photo.kind,
      localKind: photo.localKind,
      sha256: photo.sha256,
      viewGroupId,
      duplicateOf,
      duplicateCount: hashGroup.length,
      linkedPartIds,
      linkCount,
      visibleEvidence: {
        status: scanRow?.status ?? 'unscanned',
        evidenceKind: classification.evidenceKind,
        rectNorm: scanRow?.rectNorm ?? null,
        candidateParts: usableCandidates.map((candidate) => candidate.part),
        candidateDetails,
        comparisonOnlyParts: candidateDetails.filter((candidate) => candidate.comparisonOnly === true).map((candidate) => candidate.part),
        topScoreAmbiguous: scanRow?.topScoreAmbiguous === true,
        colorCandidates: scanRow?.colorCandidates ?? [],
        reasons: scanRow?.reasons ?? [],
        identityAccepted: false,
        usableForIdentity: classification.usableForIdentity,
        regionContradiction: false,
      },
      overbroad: {
        flagged: overbroad,
        threshold: overbroadThreshold,
        reason: overbroad
          ? `该局部照片显式链接 ${linkCount} 个零件实例，不能把组照当作单件证据`
          : null,
      },
      wholeFrame: classification.wholeFrame,
      flags: uniquePreserve(flags),
    };
    rows.push(row);
    byId.set(photo.photoId, row);
  }
  return { rows, byId, overbroadThreshold };
}

// ───────────────────────────── 冲突、独立视角与候选

function pushConflict(partRow, conflict) {
  const key = `${conflict.code}|${conflict.kind}|${(conflict.photoIds || []).join(',')}`;
  if (partRow._conflictKeys.has(key)) return;
  partRow._conflictKeys.add(key);
  partRow.conflictReasons.push(jsonSafe(conflict));
}

function buildPartRows(ctx) {
  const rows = [];
  for (const part of ctx.parts) {
    const auditRow = ctx.audit.parts.get(part.partId) || null;
    const linkedPhotoIds = uniquePreserve((auditRow?.localPhotoIds || []).filter((id) => ctx.photoById.has(id)));
    const lock = ctx.locks.byId.get(part.partId)
      || { locked: false, protected: false, confirmed: false, effectiveLocked: false, reason: null, lockSources: [] };
    const lockSources = Array.isArray(lock.lockSources) ? [...lock.lockSources] : [];
    const row = {
      partId: part.partId,
      part: part.part,
      color: part.color,
      status: part.status,
      baseline: {
        partId: part.partId,
        part: part.part,
        color: part.color,
        status: part.status,
        locked: lock.locked,
        protected: lock.protected,
        confirmed: lock.confirmed,
        effectiveLocked: lock.effectiveLocked,
        lockReason: lock.reason,
      },
      locked: lock.locked,
      protected: lock.protected,
      confirmedLock: lock.confirmed,
      effectiveLocked: lock.effectiveLocked,
      lockReason: lock.reason,
      lockSources,
      linkedPhotoIds,
      linkOnlyPhotoIds: [],
      independentEvidence: [],
      visibleEvidence: {
        status: 'none',
        evidenceKind: 'none',
        independentViewCount: 0,
        usableViewCount: 0,
        photoIds: [],
        summary: '没有可用的独立可见证据；链接不等于看见',
      },
      conflictReasons: [],
      candidates: [],
      identityAccepted: false,
      _conflictKeys: new Set(),
    };
    rows.push(row);
  }
  return rows;
}

function attachEvidence(ctx) {
  for (const part of ctx.partRows) {
    const groups = new Map();
    for (const photoId of part.linkedPhotoIds) {
      const photo = ctx.photoRowsById.get(photoId);
      if (!photo) continue;
      if (!groups.has(photo.viewGroupId)) groups.set(photo.viewGroupId, []);
      groups.get(photo.viewGroupId).push(photo);
    }

    let usableCount = 0;
    const usablePhotoIds = [];
    for (const [viewGroupId, photoGroup] of groups) {
      const representative = photoGroup.find((photo) => photo.visibleEvidence.usableForIdentity) || photoGroup[0];
      const scanRow = ctx.scan.rows.get(representative.photoId) || null;
      const appearance = ctx.appearance.byKey.get(`${part.partId}|${representative.photoId}`) || null;
      const appearanceStale = appearance && !appearance.sha.verified;
      const hasContradiction = appearance?.verdict === 'contradiction' || appearance?.disagreement === true;
      const hasUnknown = appearance?.verdict === 'uncertain' || appearance?.aggregateOnly === true;
      const scanMixed = scanRow?.reasons.some((reason) => /mixed|混杂|混合/i.test(reason));
      const scanStale = scanRow?.reasons.some((reason) => /stale|过期|不一致/i.test(reason));
      const usable = representative.visibleEvidence.usableForIdentity
        && !representative.overbroad.flagged
        && !appearanceStale
        && !scanMixed
        && !scanStale;
      if (usable) {
        usableCount++;
        usablePhotoIds.push(representative.photoId);
        representative.visibleEvidence.regionContradiction = hasContradiction;
      }

      if (scanMixed) {
        pushConflict(part, {
          code: 'mixed-view',
          kind: 'unknown',
          msg: `照片 ${representative.photoId} 被标记为 mixed/混合视角，不能据其确认 ${part.partId}`,
          photoIds: [representative.photoId],
          viewGroupId,
        });
      }
      if (scanStale) {
        pushConflict(part, {
          code: 'stale-view',
          kind: 'unknown',
          msg: `照片 ${representative.photoId} 被标记为 stale/不一致，不能据其确认 ${part.partId}`,
          photoIds: [representative.photoId],
          viewGroupId,
        });
      }

      if (representative.overbroad.flagged) {
        pushConflict(part, {
          code: 'overbroad-citation',
          kind: 'unknown',
          msg: `照片 ${representative.photoId} 被 ${representative.linkCount} 个零件共同引用，不能确定对应 ${part.partId}`,
          photoIds: [representative.photoId],
          viewGroupId,
        });
      } else if (representative.visibleEvidence.evidenceKind === 'ambiguous-view') {
        pushConflict(part, {
          code: 'ambiguous-view',
          kind: 'unknown',
          msg: `照片 ${representative.photoId} 的视角无法唯一对应零件，不能据其确认 ${part.partId}`,
          photoIds: [representative.photoId],
          viewGroupId,
          reasons: representative.visibleEvidence.reasons,
        });
      } else if (representative.visibleEvidence.evidenceKind === 'context-view'
        || representative.visibleEvidence.evidenceKind === 'whole-frame-view') {
        pushConflict(part, {
          code: 'context-no-identity',
          kind: 'unknown',
          msg: `照片 ${representative.photoId} 是整幅/context 视角，不能确认 ${part.partId} 的身份`,
          photoIds: [representative.photoId],
          viewGroupId,
        });
      }

      if (appearanceStale) {
        pushConflict(part, {
          code: 'stale-or-unverified-appearance',
          kind: 'unknown',
          msg: `${representative.photoId} 的 appearance 哈希未验证，颜色结论不用于身份判断`,
          photoIds: [representative.photoId],
          viewGroupId,
        });
      } else if (hasContradiction) {
        pushConflict(part, {
          code: 'region-contradiction',
          kind: 'explicit-region',
          msg: `局部区域颜色/观察与当前零件显式冲突（${appearance?.verdict || 'disagreement'}）`,
          photoIds: [representative.photoId],
          rectNorm: appearance?.rectNorm ?? representative.visibleEvidence.rectNorm,
          viewGroupId,
          alternatives: (appearance?.alternatives || []).slice(0, 4),
        });
      } else if (hasUnknown) {
        pushConflict(part, {
          code: 'unknown-region',
          kind: 'unknown',
          msg: `局部区域 appearance 主动弃权，不能推断身份`,
          photoIds: [representative.photoId],
          viewGroupId,
          reasons: appearance?.abstainReasons || [],
        });
      }

      part.independentEvidence.push(jsonSafe({
        photoId: representative.photoId,
        duplicatePhotoIds: photoGroup.map((photo) => photo.photoId),
        viewGroupId,
        sha256: representative.sha256,
        kind: representative.kind,
        evidenceKind: representative.visibleEvidence.evidenceKind,
        rectNorm: representative.visibleEvidence.rectNorm,
        scanStatus: representative.visibleEvidence.status,
        scanCandidateParts: representative.visibleEvidence.candidateParts,
        comparisonOnlyParts: representative.visibleEvidence.comparisonOnlyParts,
        scanCandidateCount: representative.visibleEvidence.candidateDetails.length,
        topScoreAmbiguous: representative.visibleEvidence.topScoreAmbiguous,
        colorCandidates: representative.visibleEvidence.colorCandidates,
        scanReasons: representative.visibleEvidence.reasons,
        identityAccepted: false,
        usableForIdentity: usable,
        provenance: [
          { source: 'model-evidence-link', photoId: representative.photoId },
          scanRow ? {
            source: `scan:${scanRow.status}`,
            photoId: representative.photoId,
            candidateCount: scanRow.candidates.length,
            comparisonOnlyCount: scanRow.candidates.filter((candidate) => candidate.comparisonOnly).length,
            topScoreAmbiguous: scanRow.topScoreAmbiguous,
            candidateScores: representative.visibleEvidence.candidateParts.map((part) => ({
              part,
              score: scanRow.candidates.find((candidate) => candidate.part === part)?.score ?? null,
            })),
          } : { source: 'scan:missing' },
          appearance ? { source: `appearance:${appearance.verdict}`, photoId: representative.photoId, shaVerified: appearance.sha.verified, rectNorm: appearance.rectNorm } : { source: 'appearance:missing' },
        ],
      }));
    }

    part.linkOnlyPhotoIds = part.linkedPhotoIds.filter((id) => !usablePhotoIds.includes(id));
    part.visibleEvidence = {
      status: usableCount >= 2 ? 'multi-view' : usableCount === 1 ? 'single-view' : (groups.size ? 'unverified-only' : 'none'),
      evidenceKind: usableCount >= 2 ? 'isolated-multi-view' : usableCount === 1 ? 'isolated-single-view' : (groups.size ? 'unknown' : 'none'),
      independentViewCount: groups.size,
      usableViewCount: usableCount,
      photoIds: usablePhotoIds,
      summary: usableCount >= 2
        ? `${usableCount} 个独立视角可作为物理假设来源，但均不接受身份确认`
        : usableCount === 1
          ? '仅 1 个独立视角，不能作为多视角确认'
          : (groups.size ? '有链接或视角记录，但没有可用于身份推断的独立可见证据' : '没有可见证据；缺证不是反证也不是确认'),
    };
  }
}

function addCandidate(partRow, partId, sourceKind, provenance, catalog) {
  const candidateId = cleanId(partId);
  if (!candidateId || !catalog.has(candidateId) || candidateId === partRow.part) return false;
  const def = catalog.get(candidateId);
  let candidate = partRow.candidates.find((item) => item.part === candidateId);
  if (!candidate) {
    candidate = {
      part: candidateId,
      name: def.name,
      zh: def.zh,
      kind: def.kind,
      class: CANDIDATE_KIND[sourceKind] || sourceKind,
      provenance: [],
      identityAccepted: false,
      _order: partRow.candidates.length,
    };
    partRow.candidates.push(candidate);
  }
  const key = JSON.stringify(provenance);
  if (candidate.provenance.some((item) => JSON.stringify(item) === key)) return true;
  candidate.provenance.push(jsonSafe(provenance));
  if (candidate.provenance.length > MAX_PROVENANCE) candidate.provenance = candidate.provenance.slice(0, MAX_PROVENANCE);
  return true;
}

function deriveInventoryCandidates(ctx) {
  const claimsByPhoto = new Map();
  for (const item of ctx.observations) {
    for (const photoId of item.evidence) {
      if (!claimsByPhoto.has(photoId)) claimsByPhoto.set(photoId, []);
      claimsByPhoto.get(photoId).push(item);
    }
  }
  for (const part of ctx.partRows) {
    for (const photoId of part.linkedPhotoIds) {
      const items = claimsByPhoto.get(photoId) || [];
      if (items.length === 0) continue;
      const photo = ctx.photoRowsById.get(photoId);
      if (!photo || !photo.visibleEvidence.usableForIdentity || photo.overbroad.flagged) continue;
      const claimedParts = uniquePreserve(items.flatMap((item) => item.parts));
      const claimedColors = uniquePreserve(items.flatMap((item) => item.colors));
      if (claimedParts.length < 2) continue;
      const scoped = claimedParts.includes(part.part)
        || (claimedColors.length > 0 && part.color !== null && claimedColors.includes(String(part.color)));
      if (!scoped) continue;
      for (const candidateId of claimedParts) {
        addCandidate(part, candidateId, 'inventory-overlap', {
          source: 'inventory-overlap',
          photoIds: [photoId],
          viewGroupId: photo.viewGroupId,
          observationIndexes: items.map((item) => item.index),
          features: items.map((item) => item.feature).filter(Boolean),
          claimedParts,
          claimedColors,
          reason: '同一显式链接照片被多条 inventory 声明交叉覆盖，仅作物理比对假设，不指定哪个实例正确',
        }, ctx.catalog);
      }
    }
  }
}

function deriveVisualCandidates(ctx) {
  for (const part of ctx.partRows) {
    const viewsByCandidate = new Map();
    for (const evidence of part.independentEvidence) {
      if (!evidence.usableForIdentity) continue;
      const photo = ctx.photoRowsById.get(evidence.photoId);
      const scanRow = ctx.scan.rows.get(evidence.photoId);
      if (!photo || !scanRow || scanRow.status !== 'isolated') continue;
      if (scanRow.topScoreAmbiguous || photo.visibleEvidence.topScoreAmbiguous) continue;
      if (photo.flags.includes('mixed-view') || photo.flags.includes('stale-view') || !photo.sha256) continue;
      for (const candidate of photo.visibleEvidence.candidateDetails) {
        if (candidate.comparisonOnly === true) continue;
        if (!viewsByCandidate.has(candidate.part)) viewsByCandidate.set(candidate.part, []);
        viewsByCandidate.get(candidate.part).push({
          photoId: evidence.photoId,
          viewGroupId: evidence.viewGroupId,
          rectNorm: evidence.rectNorm,
          score: candidate.score,
          source: candidate.source,
        });
      }
    }
    for (const [candidateId, evidenceViews] of viewsByCandidate) {
      const viewGroupIds = uniquePreserve(evidenceViews.map((view) => view.viewGroupId));
      if (viewGroupIds.length < 2) continue;
      const overlay = evidenceViews.some((view) => /overlay|叠图|叠加|catalog/i.test(view.source || ''));
      addCandidate(part, candidateId, 'visual-linked', {
        source: 'visual-linked',
        detail: overlay ? 'overlay-catalog' : 'isolated-views',
        photoIds: evidenceViews.map((view) => view.photoId),
        viewGroupIds,
        rectNorms: evidenceViews.map((view) => view.rectNorm),
        candidateScoresByView: evidenceViews.map((view) => ({ photoId: view.photoId, score: view.score })),
        reason: '至少两个独立、显式链接的 isolated 视角给出同一目录件号；保留逐视角出处，不做全局打分',
      }, ctx.catalog);
    }
  }
}

function deriveAppearanceCandidates(ctx) {
  for (const part of ctx.partRows) {
    const currentGeometry = partGeometry(part, ctx.catalog);
    const currentKey = geometryKey(currentGeometry);
    for (const appearance of ctx.appearance.byPart.get(part.partId) || []) {
      if (!appearance.sha.verified) continue;
      if (appearance.verdict !== 'contradiction') continue;
      if (appearance.disagreement === true) continue;
      if (!appearance.rectNorm) continue;
      const photo = ctx.photoRowsById.get(appearance.photoId);
      if (!photo || !photo.visibleEvidence.usableForIdentity) continue;
      for (const alt of appearance.alternatives.slice(0, 4)) {
        for (const [candidateId, def] of ctx.catalog) {
          if (def.color === null || def.color !== alt.color) continue;
          if (currentKey && geometryKey(def) !== currentKey) continue;
          addCandidate(part, candidateId, 'overlay-catalog', {
            source: 'overlay-catalog',
            photoIds: [appearance.photoId],
            rectNorm: appearance.rectNorm,
            color: alt.color,
            colorName: alt.name ?? alt.zh ?? def.colorName ?? null,
            deltaE: alt.deltaE,
            verdict: appearance.verdict,
            reason: '显式局部区域与当前颜色冲突，目录中同色同尺寸件仅作颜色叠加假设，不确认身份',
          }, ctx.catalog);
        }
      }
    }
  }
}

function deriveHiddenGeometricCandidates(ctx) {
  for (const part of ctx.partRows) {
    if (part.visibleEvidence.usableViewCount > 0) continue;
    if (part.status === 'confirmed') continue;
    const currentGeometry = partGeometry(part, ctx.catalog);
    const key = geometryKey(currentGeometry);
    if (!key) continue;
    const sameSize = [];
    for (const [candidateId, def] of ctx.catalog) {
      if (candidateId === part.part) continue;
      if (geometryKey(def) === key) sameSize.push(candidateId);
    }
    const partRaw = ctx.partById.get(part.partId)?.raw || {};
    const currentInfo = connectorInfoFor(part.part, ctx.catalog.get(part.part)?.raw);
    if (!currentInfo) continue;
    const plausible = [];
    for (const [candidateId, def] of ctx.catalog) {
      if (candidateId === part.part || geometryKey(def) !== key) continue;
      const info = connectorInfoFor(candidateId, def.raw);
      const score = connectorCompatibility(currentInfo, info);
      if (score < 3) continue;
      if (!isTrialGeometrySupported(partRaw, def.raw || {})) continue;
      plausible.push({ candidateId, def, info, score });
    }
    if (sameSize.length > 0 && plausible.length === 0) {
      ctx.unsupportedGeometricParts ||= new Set();
      ctx.unsupportedGeometricParts.add(part.partId);
    }
    plausible.sort((a, b) => b.score - a.score
      || Number(familyOf(currentGeometry) === familyOf(b.def)) - Number(familyOf(currentGeometry) === familyOf(a.def))
      || a.candidateId.localeCompare(b.candidateId));
    for (const { candidateId, def, info, score } of plausible.slice(0, MAX_GEOMETRIC_CANDIDATES)) {
      addCandidate(part, candidateId, 'same-size-hidden', {
        source: 'same-size-hidden',
        sizeKey: key,
        measuredFrom: ctx.catalog.has(part.part) ? `catalog:${part.part}` : 'model-size-fields',
        interfaceClass: info.interfaceClass,
        connectorScore: score,
        reason: score === 4
          ? '该零件没有可用可见证据；目录候选的标准姿态凸点/底孔接口逐点一致，仅作同姿态实物测量假设，不确认身份'
          : '该零件没有可用可见证据；目录候选接口类别相同，仅作同姿态实物测量假设，不确认身份',
      }, ctx.catalog);
    }
  }
}

function finalizeCandidates(ctx) {
  for (const part of ctx.partRows) {
    for (const candidate of part.candidates) {
      candidate.class = CANDIDATE_KIND[candidate.provenance.reduce((best, item) => {
        const source = item.source || '';
        const priority = SOURCE_PRIORITY[source] ?? 9;
        return priority < (SOURCE_PRIORITY[best] ?? 9) ? source : best;
      }, 'same-size-hidden')] || candidate.class;
      candidate.provenance.sort((a, b) => {
        const pa = SOURCE_PRIORITY[a.source] ?? 9;
        const pb = SOURCE_PRIORITY[b.source] ?? 9;
        return pa - pb || JSON.stringify(a).localeCompare(JSON.stringify(b));
      });
    }
    part.candidates.sort((a, b) => {
      const pa = SOURCE_PRIORITY[a.provenance[0]?.source] ?? 9;
      const pb = SOURCE_PRIORITY[b.provenance[0]?.source] ?? 9;
      const score = (a.provenance[0]?.connectorScore ?? 0);
      const pbScore = (b.provenance[0]?.connectorScore ?? 0);
      return pa - pb || pbScore - score || a._order - b._order;
    });
    if (part.candidates.length > MAX_CANDIDATES_PER_PART) {
      part.candidates = part.candidates.slice(0, MAX_CANDIDATES_PER_PART);
    }
    for (const candidate of part.candidates) delete candidate._order;
  }
}

// ───────────────────────────── Request / action 构造

function sourceClassOf(provenance) {
  const source = provenance?.source || '';
  if (source === 'inventory-overlap') return 'inventory-overlap';
  if (source === 'visual-linked') return 'visual-linked';
  if (source === 'overlay-catalog') return 'overlay-catalog';
  if (source === 'same-size-hidden') return 'same-size-hidden';
  return source || 'unknown';
}

function makeCase(part, candidate, provenance, priority) {
  return {
    part,
    candidate,
    provenance,
    sourceClass: sourceClassOf(provenance),
    priority,
  };
}

function familyOf(entry) {
  return cleanId(entry?.raw?.kind ?? entry?.raw?.category ?? entry?.raw?.type ?? entry?.kind) || '';
}

function connectorSignature(connectors) {
  const round = (value) => (Number.isFinite(value) ? Math.round(value * 100) / 100 : null);
  return connectors.map((c) => JSON.stringify([
    c.kind ?? null,
    Array.isArray(c.pos) ? c.pos.map(round) : null,
    c.dir ?? null,
  ])).sort().join('|');
}

function connectorInfoFor(code, defRaw) {
  if (!isRecord(defRaw)) return null;
  let cacheKey;
  try { cacheKey = JSON.stringify([code, defRaw]); } catch { return null; }
  if (CONNECTOR_CACHE.has(cacheKey)) return CONNECTOR_CACHE.get(cacheKey);
  let connectors;
  try {
    connectors = partConnectors(
      { id: code, part: code, at: [0, 0, 0], rot: 0, up: '+y' },
      defRaw,
    );
  } catch {
    CONNECTOR_CACHE.set(cacheKey, null);
    return null;
  }
  const studs = Array.isArray(connectors?.studs) ? connectors.studs : [];
  const receptors = Array.isArray(connectors?.receptors) ? connectors.receptors : [];
  const studKinds = new Set(studs.map((c) => c.kind));
  const receptorKinds = new Set(receptors.map((c) => c.kind));
  const kinds = new Set([...studKinds, ...receptorKinds]);
  const ordinary = [...kinds].every((kind) => ORDINARY_CONNECTORS.has(kind));
  const hasAxial = [...kinds].some((kind) => AXIAL_CONNECTORS.has(kind));
  const hasTop = studKinds.has('top');
  const hasReceiver = receptorKinds.has('antistud');
  let interfaceClass = 'special';
  if (!kinds.size) interfaceClass = 'none';
  else if (ordinary && hasTop && hasReceiver) interfaceClass = 'studded';
  else if (ordinary && hasReceiver && !hasTop) interfaceClass = 'plain-receiver';
  else if (ordinary && hasTop && !hasReceiver) interfaceClass = 'stud-only';
  else if (hasAxial && !hasTop && !hasReceiver) interfaceClass = 'axial-only';
  const info = {
    interfaceClass,
    ordinary,
    hasAxial,
    studCount: studs.length,
    receptorCount: receptors.length,
    signature: `${connectorSignature(studs)}/${connectorSignature(receptors)}`,
  };
  if (CONNECTOR_CACHE.size >= 4096) CONNECTOR_CACHE.clear();
  CONNECTOR_CACHE.set(cacheKey, info);
  return info;
}

function connectorCompatibility(current, candidate) {
  if (!current || !candidate) return 0;
  if (current.signature === candidate.signature && current.signature !== '/') return 4;
  if (current.interfaceClass === candidate.interfaceClass && current.ordinary && candidate.ordinary) return 3;
  if (current.ordinary && candidate.ordinary) return 2;
  if (current.interfaceClass === 'axial-only' && candidate.interfaceClass === 'axial-only') return 1;
  return 0;
}

function annotateCase(ctx, item) {
  const candidateDef = ctx.catalog.get(item.candidate.part);
  const partRaw = ctx.partById.get(item.part.partId)?.raw || {};
  const currentEntry = partGeometry(item.part, ctx.catalog);
  const currentKey = geometryKey(currentEntry);
  const candidateKey = geometryKey(candidateDef);
  item.exactSamePose = Boolean(currentKey && candidateKey && currentKey === candidateKey);
  try {
    item.geometrySupported = isTrialGeometrySupported(partRaw, candidateDef?.raw || {}) === true;
  } catch {
    item.geometrySupported = false;
  }
  item.sameFamily = Boolean(familyOf(currentEntry) && familyOf(currentEntry) === familyOf(candidateDef));
  const currentInfo = connectorInfoFor(item.part.part, ctx.catalog.get(item.part.part)?.raw);
  const candidateInfo = connectorInfoFor(item.candidate.part, candidateDef?.raw);
  item.connectorScore = connectorCompatibility(currentInfo, candidateInfo);
  item.interfaceClass = candidateInfo?.interfaceClass || null;
  item.sameConnectorPattern = item.connectorScore >= 4;
  return item;
}

function compareCase(a, b) {
  const flag = (value) => (value ? 0 : 1);
  return flag(a.geometrySupported) - flag(b.geometrySupported)
    || flag(a.exactSamePose) - flag(b.exactSamePose)
    || a.priority - b.priority
    || (b.connectorScore ?? 0) - (a.connectorScore ?? 0)
    || flag(a.sameFamily) - flag(b.sameFamily)
    || a.part.partId.localeCompare(b.part.partId)
    || a.candidate.part.localeCompare(b.candidate.part)
    || JSON.stringify(a.provenance).localeCompare(JSON.stringify(b.provenance));
}

function buildCases(ctx) {
  const cases = [];
  for (const part of ctx.partRows) {
    const explicitConflict = part.conflictReasons.some((reason) => reason.kind === 'explicit-region');
    for (const candidate of part.candidates) {
      for (const provenance of candidate.provenance) {
        const sourceClass = sourceClassOf(provenance);
        const basePriority = SOURCE_PRIORITY[sourceClass] ?? 9;
        const priority = explicitConflict ? Math.min(basePriority, 2) : basePriority;
        cases.push(annotateCase(ctx, makeCase(part, candidate, provenance, priority)));
      }
    }
  }
  const diversityOrder = ['region-contradiction', 'visual-linked', 'inventory-overlap', 'overlay-catalog', 'same-size-hidden'];
  const queues = new Map(diversityOrder.map((key) => [key, []]));
  for (const item of cases) {
    const key = item.part.conflictReasons.some((reason) => reason.kind === 'explicit-region')
      && item.sourceClass !== 'same-size-hidden'
      ? 'region-contradiction'
      : item.sourceClass;
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(item);
  }
  for (const queue of queues.values()) {
    queue.sort(compareCase);
  }
  return { queues, diversityOrder, cases };
}

function buildRequests(ctx) {
  const empty = () => ({ requests: [], exhausted: false });
  if (ctx.upstreamFailed) {
    ctx.requestDiagnostics = { totalCases: 0, supported: 0, unsupported: 0, unsupportedOnly: false, unsupportedPartIds: [] };
    return empty();
  }
  const { diversityOrder, cases } = buildCases(ctx);
  const eligible = cases.filter((item) => !item.part.effectiveLocked
    && ['confirmed', 'inferred', 'uncertain'].includes(item.part.status));
  const supported = eligible.filter((item) => item.geometrySupported);
  const unsupported = eligible.filter((item) => !item.geometrySupported);
  ctx.requestDiagnostics = {
    totalCases: cases.length,
    supported: supported.length,
    unsupported: unsupported.length,
    unsupportedOnly: eligible.length > 0 && supported.length === 0,
    unsupportedPartIds: uniquePreserve(unsupported.map((item) => item.part.partId)).slice(0, 24),
  };
  if (!supported.length) {
    if (ctx.requestDiagnostics.unsupportedOnly) {
      addIssue(ctx.warnings, 'no-supported-trial-cases', '所有候选都属于会被 B 弃权的几何/姿态，未发出物理测试请求；保留人工复核');
    }
    return empty();
  }

  const queues = new Map(diversityOrder.map((key) => [key, []]));
  for (const item of supported) {
    const key = item.part.conflictReasons.some((reason) => reason.kind === 'explicit-region')
      && item.sourceClass !== 'same-size-hidden'
      ? 'region-contradiction'
      : item.sourceClass;
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(item);
  }
  for (const queue of queues.values()) queue.sort(compareCase);

  const trials = new Set();
  const requestsByPart = new Map();
  const perPartCount = new Map();
  let exhausted = false;
  let cap = 1;

  while (trials.size < ctx.maxTrials && cap <= ctx.maxTrials) {
    let addedThisRound = false;
    for (const key of diversityOrder) {
      const queue = queues.get(key) || [];
      for (let scanned = 0; scanned < queue.length; scanned++) {
        const item = queue.shift();
        const part = item.part;
        const pairKey = `${part.partId}\u0000${item.candidate.part}`;
        if (trials.has(pairKey) || part.effectiveLocked
          || !['confirmed', 'inferred', 'uncertain'].includes(part.status)) continue;
        if ((perPartCount.get(part.partId) || 0) >= cap) {
          queue.push(item);
          continue;
        }
        trials.add(pairKey);
        perPartCount.set(part.partId, (perPartCount.get(part.partId) || 0) + 1);
        let request = requestsByPart.get(part.partId);
        if (!request) {
          request = {
            partId: part.partId,
            candidates: [],
            candidateDetails: [],
            baseline: {
              partId: part.partId,
              part: part.part,
              color: part.color,
              status: part.status,
              locked: part.locked,
              protected: part.protected,
              confirmed: part.confirmedLock,
              effectiveLocked: part.effectiveLocked,
              lockReason: part.lockReason,
            },
            manualLocks: ctx.lockInfo.manual.map((lock) => ({ partId: lock.partId, reason: lock.reason })),
            preservedPartIds: uniquePreserve([
              part.partId,
              ...ctx.lockInfo.allLocks.map((lock) => lock.partId),
            ]),
            constraints: {
              preserveBaseline: true,
              noAutomaticStatusChange: true,
              requireExplicitUnlock: false,
              identityAccepted: false,
              test: 'physical-measure-and-compare',
              instruction: '保持当前模型基线不变；实物仅测量/比对候选件号，结果由人工决定，不自动改模型或状态',
            },
          };
          requestsByPart.set(part.partId, request);
        }
        request.candidates.push(item.candidate.part);
        request.candidateDetails.push({
          part: item.candidate.part,
          class: item.candidate.class,
          source: item.sourceClass,
          reason: item.provenance.reason || null,
          photoIds: item.provenance.photoIds || [],
          viewGroupIds: item.provenance.viewGroupIds || [],
          geometrySupported: item.geometrySupported,
          exactSamePose: item.exactSamePose,
          connectorScore: item.connectorScore ?? 0,
          interfaceClass: item.interfaceClass,
          sameFamily: item.sameFamily,
          sameConnectorPattern: item.sameConnectorPattern,
        });
        addedThisRound = true;
        break;
      }
      if (trials.size >= ctx.maxTrials) break;
    }
    if (!addedThisRound) cap++;
  }

  if (trials.size >= ctx.maxTrials && [...queues.values()].some((queue) => queue.length > 0)) exhausted = true;
  if (exhausted) {
    addIssue(ctx.warnings, 'trial-budget-truncated', `物理测试预算已用尽（maxTrials=${ctx.maxTrials}），剩余候选未追加`, { maxTrials: ctx.maxTrials });
  }
  const requests = [...requestsByPart.values()];
  return { requests, exhausted };
}

function action(code, priority, partIds, photoIds, message, extra = {}) {
  return jsonSafe({
    code,
    priority,
    partIds: uniquePreserve(partIds),
    photoIds: uniquePreserve(photoIds),
    message,
    ...extra,
  });
}

const SHOT_INSTRUCTION = '在纯色背景上只放这一件，补拍 45° 俯视与侧视各一张，画面内附比例尺，并在原图上框选对应区域';
const REVIEW_INSTRUCTION = '人工逐张核对原图与零件标签；未确认前保持 status/lock 不变，不据组照或整幅图推断具体实例';

function buildActions(ctx) {
  const actions = [];
  const seen = new Set();
  const push = (item) => {
    const key = JSON.stringify([item.code, item.partIds, item.photoIds, item.message]);
    if (seen.has(key)) return;
    seen.add(key);
    actions.push(item);
  };

  for (const photo of ctx.photoRows) {
    if (photo.overbroad.flagged) {
      push(action('overbroad-group-citation-manual', 1, photo.linkedPartIds, [photo.photoId],
        `原因：${photo.overbroad.reason}。建议：${REVIEW_INSTRUCTION}；为其中每个实例${SHOT_INSTRUCTION}，再逐件建立独立链接。`,
        { threshold: photo.overbroad.threshold, linkCount: photo.linkCount }));
    }
    if (photo.duplicateOf && photo.duplicateOf !== photo.photoId) {
      push(action('duplicate-photo-hash-manual', 2, photo.linkedPartIds, [photo.photoId, photo.duplicateOf],
        `原因：照片 ${photo.photoId} 与 ${photo.duplicateOf} 的 SHA256 相同，不能算两个独立视角。建议：核对文件是否误复制；若需独立证据，请重新${SHOT_INSTRUCTION}。`));
    }
  }

  for (const part of ctx.partRows) {
    const explicit = part.conflictReasons.filter((reason) => reason.kind === 'explicit-region');
    const unknown = part.conflictReasons.filter((reason) => reason.kind === 'unknown');
    const relevantPhotos = uniquePreserve(part.conflictReasons.flatMap((reason) => reason.photoIds || []));
    if (part.effectiveLocked) {
      if (explicit.length || unknown.length || part.candidates.length) {
        push(action('locked-part-manual-review', 1, [part.partId], relevantPhotos,
          `原因：零件 ${part.partId} 已锁定/受保护（${part.lockReason || '结构引用'}），即使存在证据缺口也不自动替换。建议：${REVIEW_INSTRUCTION}；若确需实物测试，先由人工显式解锁并留下说明。`,
          { lockReason: part.lockReason }));
      }
      continue;
    }
    if (explicit.length) {
      push(action('region-contradiction-physical-check', 1, [part.partId], relevantPhotos,
        `原因：局部区域出现显式矛盾（${explicit.map((reason) => reason.code).join('、')}），不能按当前件号确认。建议：${SHOT_INSTRUCTION}；随后按 requests 中的候选做实物尺寸/孔位/颜色比对，结果交人工确认。`));
    } else if (part.visibleEvidence.usableViewCount === 0 && part.linkedPhotoIds.length > 0) {
      const codes = uniquePreserve(unknown.map((reason) => reason.code));
      push(action('ambiguous-or-context-manual-review', 2, [part.partId], part.linkedPhotoIds,
        `原因：零件 ${part.partId} 只有 ambiguous/context/整幅或不可信链接（${codes.join('、') || '无可用区域'}），不能判断谁对谁错。建议：${REVIEW_INSTRUCTION}；补充一件一景的 isolated 近景并显式链接到该实例。`));
    } else if (part.linkedPhotoIds.length === 0) {
      if (part.candidates.some((candidate) => candidate.class === 'geometric-only')) {
        push(action('hidden-geometric-physical-check', 3, [part.partId], [],
          `原因：零件 ${part.partId} 没有任何可见独立证据；同尺寸候选仅是几何假设，缺证不是确认。建议：拆出该件后${SHOT_INSTRUCTION}，并实物测量孔位/截面与 requests 中候选逐项比对。`));
      } else {
        push(action('hidden-no-evidence-manual', 4, [part.partId], [],
          `原因：零件 ${part.partId} 没有证据也没有可生成的目录几何候选。建议：先${SHOT_INSTRUCTION}并补录尺寸，再决定是否提出候选；不要从沉默推定身份。`));
      }
    }
    const ambiguousViews = part.independentEvidence.filter((evidence) => evidence.evidenceKind === 'ambiguous-view' || evidence.evidenceKind === 'overbroad-view');
    if (ambiguousViews.length) {
      push(action('ambiguous-view-no-identity', 2, [part.partId], ambiguousViews.map((evidence) => evidence.photoId),
        `原因：存在无法唯一对应的视角。建议：${REVIEW_INSTRUCTION}；重新拍摄只有目标零件的 isolated 视角并标明实例 ID。`));
    }
  }

  if (ctx.unsupportedGeometricParts?.size) {
    push(action('unsupported-geometric-manual-review', 3, [...ctx.unsupportedGeometricParts], [],
      '原因：同尺寸候选中没有接口类别兼容或姿态可试的件，未用任意同 bbox 件凑数。建议：人工核对接口类型、 Studs/孔位与姿态证据，补拍能显示接口的外视角后再决定是否试换。'));
  }

  if (ctx.requestDiagnostics?.unsupported > 0) {
    push(action('unsupported-trials-manual-review', 3, ctx.requestDiagnostics.unsupportedPartIds || [], [],
      `原因：${ctx.requestDiagnostics.unsupported} 个候选因 pose/mount/特殊或未核实几何会被物理试算弃权；不得放宽安全检查。建议：人工复核原图、目录定义与连接方式，补齐证据后再决定是否发起同姿态试换。`));
  }

  if (ctx.requestTruncated) {
    push(action('trial-budget-limited', 4, [], [],
      `原因：maxTrials=${ctx.maxTrials} 已用尽，部分候选未进入物理测试。建议：优先处理高优先级矛盾项，完成一轮后人工决定是否提高预算；不要据此把未测候选当作已排除。`));
  }

  actions.sort((a, b) => a.priority - b.priority
    || a.code.localeCompare(b.code)
    || a.partIds.join(',').localeCompare(b.partIds.join(','))
    || a.photoIds.join(',').localeCompare(b.photoIds.join(','))
    || a.message.localeCompare(b.message));
  return actions;
}

function verifyAppearancePhotoHashes(ctx) {
  if (!ctx.appearance.available) return;
  for (const row of ctx.appearance.byKey.values()) {
    if (!row.photoId || row.aggregateOnly) continue;
    const photo = ctx.photoById.get(row.photoId);
    const expected = photo?.sha256?.toLowerCase() || null;
    const declared = row.sha.declared?.toLowerCase() || null;
    const actual = row.sha.actual?.toLowerCase() || null;
    const agrees = Boolean(expected)
      && declared === expected
      && actual === expected
      && row.sha.verified === true;
    if (agrees) continue;
    row.sha.verified = false;
    addIssue(ctx.warnings, 'appearance-sha-photoset-mismatch',
      `appearance 对 ${row.partId}/${row.photoId} 的 SHA256 与 photoSet 不一致或缺失；颜色结论不用于任何证据 credit`,
      { partId: row.partId, photoId: row.photoId });
  }
}

// ───────────────────────────── 主入口

/**
 * 融合照片链接与可见证据，返回确定性的复核/补拍/物理测试建议。
 *
 * @param {object} input
 * @param {object} input.model
 * @param {object} input.photoSet
 * @param {object} input.catalog
 * @param {object} input.audit `auditLocalEvidence` 的实际输出
 * @param {object} input.scan A 的扫描输出 `{ok,errors,warnings,stats,photos:[...]}}`
 * @param {object|null} [input.observations]
 * @param {object|null} [input.appearance] `compareLocalAppearance` 的实际输出
 * @param {number} [input.maxTrials=24]
 * @returns {{ok:boolean,errors:object[],warnings:object[],stats:object,photos:object[],parts:object[],requests:object[],actions:object[]}}
 */
export function buildPartReview(input = {}) {
  const errors = [];
  const warnings = [];
  const source = isRecord(input) ? input : {};
  let maxTrials = DEFAULT_MAX_TRIALS;
  if (source.maxTrials !== undefined) {
    const parsed = finiteOrNull(source.maxTrials);
    if (parsed === null || parsed < 0 || !Number.isInteger(parsed)) {
      addIssue(errors, 'max-trials-invalid', 'maxTrials 必须是不小于 0 的整数', { value: jsonSafe(source.maxTrials) });
      maxTrials = 0;
    } else {
      maxTrials = Math.min(Math.floor(parsed), MAX_TRIALS_SANITY);
    }
  }

  const model = source.model;
  const photoSet = source.photoSet;
  if (!isRecord(model) || !Array.isArray(model.parts)) addIssue(errors, 'model-invalid', 'model 必须是含 parts 数组的对象');
  if (!isRecord(photoSet) || !Array.isArray(photoSet.photos)) addIssue(errors, 'photoset-invalid', 'photoSet 必须是含 photos 数组的对象');

  const { parts, byId: partById } = normalizeModelParts(model, errors);
  const { photos, byId: photoById, byHash: photoSetByHash } = normalizePhotoSet(photoSet, errors);
  const observations = normalizeObservations(source.observations ?? null, warnings);
  const audit = normalizeAudit(source.audit, errors, warnings, {
    model, photoSet, observations: source.observations ?? null,
  });
  const scan = normalizeScan(source.scan, errors, warnings);
  const appearance = normalizeAppearance(source.appearance ?? null, errors, warnings);
  const catalog = normalizeCatalog(source.catalog, warnings);
  const lockInfo = detectLocks(source.model, parts, source.observations);

  const ctx = {
    parts, partById, photos, photoById, photoSetByHash,
    audit, scan, appearance, observations, catalog,
    locks: lockInfo,
    lockInfo,
    errors, warnings, maxTrials,
  };

  const auditReport = audit.source;
  const upstreamFailed = Boolean(
    !auditReport || auditReport.ok === false || (auditReport.errors || []).length > 0
    || !scan.source || scan.ok === false || scan.errorCount > 0
    || (appearance.available && (!appearance.ok || appearance.errorCount > 0)),
  );
  ctx.upstreamFailed = upstreamFailed;
  if (upstreamFailed) {
    addIssue(warnings, 'upstream-failed-no-requests', '上游 audit/scan/appearance 报告失败；不生成物理测试请求');
  }
  verifyAppearancePhotoHashes(ctx);

  const photoInfo = buildPhotoRows(ctx);
  ctx.photoRows = photoInfo.rows;
  ctx.photoRowsById = photoInfo.byId;
  ctx.overbroadThreshold = photoInfo.overbroadThreshold;
  ctx.partRows = buildPartRows(ctx);
  attachEvidence(ctx);
  deriveInventoryCandidates(ctx);
  deriveVisualCandidates(ctx);
  deriveAppearanceCandidates(ctx);
  deriveHiddenGeometricCandidates(ctx);
  finalizeCandidates(ctx);

  const { requests, exhausted } = buildRequests(ctx);
  ctx.requestTruncated = exhausted;
  const actions = buildActions(ctx);

  const allErrors = dedupeIssues(errors);
  const allWarnings = dedupeIssues(warnings);
  const stats = buildStats(ctx, requests, actions, exhausted, allErrors.length, allWarnings.length);
  const result = {
    ok: allErrors.length === 0,
    errors: allErrors,
    warnings: allWarnings,
    stats,
    photos: ctx.photoRows.map((row) => jsonSafe({ ...row })),
    parts: ctx.partRows.map((row) => {
      const { _conflictKeys, ...clean } = row;
      return jsonSafe({ ...clean, identityAccepted: false });
    }),
    requests: requests.map((request) => jsonSafe(request)),
    actions,
  };
  return jsonSafe(result);
}

function buildStats(ctx, requests, actions, exhausted, errorCount, warningCount) {
  const photos = ctx.photoRows;
  const parts = ctx.partRows;
  const viewGroups = new Set(photos.flatMap((photo) => (photo.linkedPartIds.length ? [photo.viewGroupId] : [])));
  const usableGroups = new Set();
  const unknownViewGroups = new Set();
  for (const part of parts) {
    for (const evidence of part.independentEvidence) {
      if (evidence.usableForIdentity) usableGroups.add(evidence.viewGroupId);
      else unknownViewGroups.add(evidence.viewGroupId);
    }
  }
  const unknownViews = unknownViewGroups.size;
  const explicitConflicts = parts.filter((part) => part.conflictReasons.some((reason) => reason.kind === 'explicit-region')).length;
  const counts = {
    format: REPORT_FORMAT,
    parts: parts.length,
    photos: photos.length,
    links: photos.reduce((sum, photo) => sum + photo.linkCount, 0),
    independentViews: viewGroups.size,
    usableIndependentViews: usableGroups.size,
    duplicatePhotos: photos.filter((photo) => photo.duplicateOf && photo.duplicateOf !== photo.photoId).length,
    duplicateHashGroups: new Set(photos.filter((photo) => photo.duplicateOf).map((photo) => photo.duplicateOf)).size,
    overbroadPhotos: photos.filter((photo) => photo.overbroad.flagged).length,
    overbroadThreshold: ctx.overbroadThreshold,
    ambiguousViews: photos.filter((photo) => photo.visibleEvidence.evidenceKind === 'ambiguous-view' || photo.visibleEvidence.evidenceKind === 'overbroad-view').length,
    contextViews: photos.filter((photo) => photo.visibleEvidence.evidenceKind === 'context-view' || photo.visibleEvidence.evidenceKind === 'whole-frame-view').length,
    explicitRegionContradictions: explicitConflicts,
    unknownViews,
    distinctViewCounts: {
      linkedViewGroups: viewGroups.size,
      usableViewGroups: usableGroups.size,
      unknownViewGroups: unknownViews,
    },
    candidates: parts.reduce((sum, part) => sum + part.candidates.length, 0),
    physicalCandidates: parts.reduce((sum, part) => sum + part.candidates.filter((candidate) => candidate.class !== 'geometric-only').length, 0),
    geometricOnlyCandidates: parts.reduce((sum, part) => sum + part.candidates.filter((candidate) => candidate.class === 'geometric-only').length, 0),
    requests: requests.length,
    uniqueTrials: requests.reduce((sum, request) => sum + request.candidates.length, 0),
    maxTrials: ctx.maxTrials,
    trialBudgetExhausted: exhausted,
    actions: actions.length,
    actionByPriority: actions.reduce((acc, action) => {
      const key = String(action.priority);
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {}),
    manualLocks: ctx.lockInfo.manual.length,
    protectedParts: parts.filter((part) => part.protected).length,
    lockedParts: parts.filter((part) => part.effectiveLocked).length,
    confirmedLocks: parts.filter((part) => part.confirmedLock).length,
    errors: errorCount,
    warnings: warningCount,
    upstreamFailed: ctx.upstreamFailed === true,
    upstream: {
      auditErrors: (ctx.audit.source?.errors || []).length,
      auditWarnings: (ctx.audit.source?.warnings || []).length,
      scanOk: ctx.scan.ok,
      appearanceAvailable: ctx.appearance.available,
      appearanceOk: ctx.appearance.ok,
    },
    definitions: { ...COUNT_MEANINGS },
  };
  return jsonSafe(counts);
}
