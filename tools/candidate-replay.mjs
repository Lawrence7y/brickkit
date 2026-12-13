/** Phase 18-A 离线重放。只判断 17-G 局部改动的照片证据与物理可行性，不代表外层脚手架验收。 */
import { validate } from '../src/core/core.js';
import { boxesCollide, partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import {
  contacts, localIds, plainShapes, safeCandidate, usable, warningKeys,
} from '../src/core/convert/choices/local-search.js';
import { scoreStructureEvidence } from '../src/core/convert/choices/structure-evidence.js';
import { searchStructure, structureCandidates } from '../src/core/convert/choices/structure-search.js';

const AUDIT = { seamAudit: true, motionAudit: true };

// 与 searchStructure 的 supportedEvidence 同口径。保留打分器的原始拒绝原因（含无照片等情况）。
function evidenceOf(input) {
  const { supported, reason, score, evidence } = scoreStructureEvidence(input);
  if (supported && !(Number.isFinite(score) && score > 0 && Array.isArray(evidence) && evidence.length
    && evidence.every((id) => typeof id === 'string' && id))) {
    throw new Error('照片打分器返回了不完整的支持证据');
  }
  return { supported, reason, score: Number.isFinite(score) ? score : null };
}

// safeCandidate 只返回通过者。拒绝者也在同一位置插入新件，保留完整现场，补跑可能被提前跳过的双审计。
function rejectedModel({ model, rest, removed }, added) {
  const parts = rest.slice();
  parts.splice(model.parts.findIndex((p) => removed.includes(p)), 0, ...added);
  return { ...model, parts };
}

function rejectionReasons(candidate, { catalog, cover, outside, beforeContacts }) {
  const report = validate(candidate, catalog, AUDIT);
  const reasons = new Set(report.errors.map((e) => e.code));
  if (report.stats.connectedComponents !== 1) reasons.add('disconnected');
  // 可用基线至多带 format / step-order；其余告警（含全部接缝审计码）必为新增。
  for (const w of report.warnings) {
    if (w.code !== 'format' && w.code !== 'step-order') reasons.add(w.code);
  }
  if (cover.some((p) => outside.some((q) => boxesCollide(partBoxes(p, catalog.parts[p.part]), q.boxes)))) {
    reasons.add('overlap');
  }
  const after = contacts(cover, outside, catalog);
  if (after.size !== beforeContacts.size || [...beforeContacts].some((key) => !after.has(key))) {
    reasons.add('external-contacts-changed');
  }
  // 其余条件全部通过时，只有生产的告警多重集比较会拒绝（含换件回映射后的步序变化）。
  if (!reasons.size) reasons.add('new-warning');
  return [...reasons];
}

/** 同步、只读。selected 和 search 直接来自生产调用，离线遍历不共享其物理预算或新件计数器。 */
export function replayCandidates({ model, catalog, grid } = {}) {
  const input = { model, catalog, grid };
  if (!grid?.data || grid.data.length !== grid.xStuds * grid.yPlates * grid.zStuds) {
    throw new TypeError('体素数据与网格尺寸不符 (input-invalid)');
  }
  const { model: selected, search } = searchStructure(input);
  if (search.rejected['input-invalid']) throw new TypeError('候选重放失败 (input-invalid)');
  const baseline = validate(model, catalog, AUDIT);
  if (!usable(baseline, model)) throw new Error('候选重放失败 (baseline-unsafe)');
  const found = structureCandidates(input);
  if (found.candidates.length !== search.attempted) throw new Error('候选重放数与生产搜索不一致');
  if (!found.candidates.length) return { baseline: model, selected, search, candidates: [] };

  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const before = warningKeys(baseline, byId, new Map());
  const ids = new Set(byId.keys()), shapes = plainShapes(catalog);
  const geometry = new Map(model.parts.map((p) => {
    const def = catalog.parts[p.part];
    return [p, { id: p.id, boxes: partBoxes(p, def), ...partConnectors(p, def) }];
  }));

  const candidates = found.candidates.map(({ kind, cover, removed, cells }, index) => {
    const probe = localIds(cover, ids, { next: 1 });
    const evidence = evidenceOf({ ...input, removed, added: probe });
    const rest = model.parts.filter((p) => !removed.includes(p));
    const outside = rest.map((p) => geometry.get(p));
    const args = { model, catalog, cover, removed, cells, rest, outside, shapes, before, ids,
      counter: { next: 1 }, beforeContacts: contacts(removed, outside, catalog) };
    // safeCandidate 已对通过者做双审计、单连通及零新增告警检查。usable 基线无结构码，故六项必须全零。
    const safe = safeCandidate(args);
    const candidate = safe?.candidate ?? rejectedModel(args, probe);
    return {
      id: `candidate-${index + 1}`, kind, model: candidate,
      removedIds: removed.map((p) => p.id), addedIds: (safe?.added ?? probe).map((p) => p.id),
      evidence, physical: { valid: Boolean(safe), reasons: safe ? [] : rejectionReasons(candidate, args) },
    };
  });
  return { baseline: model, selected, search, candidates };
}
