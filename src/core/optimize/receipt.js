// 候选回执：一次「候选 → 评估 → 决策 → 提交」的完整可复核记录（PRD §7）。
//
// 边界：
//   · buildCandidateReceipt 只做形状装配：schema/protocol 由本模块写入，decision 由调用方传入
//     （本模块不判定，判定在 policy.js 的 compareCandidate），缺失字段留 null / []，不抛错。
//   · actionDigest 允许调用方直接给摘要，也给 action 对象/数组由本模块用 stableHash 现算：
//     回执必须绑定「具体做了什么」，不能只绑定一句规则名。
//   · validateCandidateReceipt 的硬语义：accepted 必须真的提交（committedModelSha === candidateModelSha）
//     且模型确实变了（candidateModelSha !== parentModelSha）。没提交就写 accepted 是伪造进度，
//     把它降级成 invalid 而不是 warning。
//   · null 不算 missing：null 表示「已明确为空」（如 error 为 null、objective 未定），
//     只有 undefined（压根没写这个键）才算字段缺失。
import { stableHash } from '../session-store.js';

import { DECISIONS, EVALUATION_SOURCES } from './policy.js';
import { OPTIMIZE_PROTOCOL } from './snapshot.js';

export const RECEIPT_SCHEMA = 'brickkit-optimization-receipt/1';

/** 回执必填字段（PRD §7 清单 + createdAt/objective/round/attempt）；顺序即文档顺序 */
export const REQUIRED_RECEIPT_FIELDS = Object.freeze([
  'candidateId',
  'schema',
  'protocol',
  'parentModelSha',
  'candidateModelSha',
  'inputDigest',
  'rule',
  'actionDigest',
  'evidenceRefs',
  'inventoryBeforeDigest',
  'inventoryAfterDigest',
  'structureBefore',
  'structureAfter',
  'perViewBefore',
  'perViewAfter',
  'evaluationSource',
  'decision',
  'reasons',
  'codes',
  'committedModelSha',
  'elapsedMs',
  'error',
  'createdAt',
  'objective',
  'round',
  'attempt',
]);

// ---------------------------------------------------------------- 通用小工具

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 字符串/数字 id 与摘要统一成字符串；对象与数组不在这里强转（会被转成 [object Object]） */
function scalarText(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'bigint') return String(v);
  return null;
}

/**
 * 数组字段：缺省补 []，数组浅拷贝；其它类型原样保留——
 * 把调用方传错的字符串悄悄换成 [] 会让 validate 漏掉真正的问题。
 */
const arrayOf = (v) => (Array.isArray(v) ? v.slice() : (v === null || v === undefined ? [] : v));
const objectOrNull = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : null);

/** actionDigest：现成字符串优先，其次是现算的 action 对象/数组摘要 */
function resolveActionDigest(src) {
  const given = src.actionDigest;
  if (typeof given === 'string' && given) return given;
  if (given !== null && given !== undefined) return stableHash(given);
  const action = src.action;
  return action === null || action === undefined ? null : stableHash(action);
}

// ---------------------------------------------------------------- 构建

/**
 * 装配候选回执。不计算 decision、不写盘、不取当前时间。
 * @param {object} [input] 已知字段（见 REQUIRED_RECEIPT_FIELDS）
 * @returns {object} 回执
 */
export function buildCandidateReceipt(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    candidateId: scalarText(src.candidateId),
    schema: RECEIPT_SCHEMA,
    protocol: OPTIMIZE_PROTOCOL,
    parentModelSha: scalarText(src.parentModelSha),
    candidateModelSha: scalarText(src.candidateModelSha),
    inputDigest: scalarText(src.inputDigest),
    rule: src.rule ?? null,
    actionDigest: resolveActionDigest(src),
    evidenceRefs: arrayOf(src.evidenceRefs),
    inventoryBeforeDigest: scalarText(src.inventoryBeforeDigest),
    inventoryAfterDigest: scalarText(src.inventoryAfterDigest),
    structureBefore: objectOrNull(src.structureBefore),
    structureAfter: objectOrNull(src.structureAfter),
    perViewBefore: arrayOf(src.perViewBefore),
    perViewAfter: arrayOf(src.perViewAfter),
    evaluationSource: scalarText(src.evaluationSource),
    decision: scalarText(src.decision),
    reasons: arrayOf(src.reasons),
    codes: arrayOf(src.codes),
    committedModelSha: scalarText(src.committedModelSha),
    elapsedMs: num(src.elapsedMs),
    error: typeof src.error === 'string' ? src.error : null,
    createdAt: typeof src.createdAt === 'string' ? src.createdAt : null,
    objective: scalarText(src.objective),
    round: num(src.round),
    attempt: num(src.attempt),
  };
}

// ---------------------------------------------------------------- 校验

/**
 * 校验回执是否可用。
 * - 必填字段为 undefined → missing（null 不算 missing）
 * - decision / evaluationSource 取值非法 → invalid
 * - accepted 但没提交、accepted 但模型没变、reasons 非字符串数组 → invalid
 * @param {object} receipt 回执
 * @returns {{ok:boolean, missing:string[], invalid:string[]}}
 */
export function validateCandidateReceipt(receipt) {
  const r = receipt && typeof receipt === 'object' && !Array.isArray(receipt) ? receipt : {};
  const missing = [];
  for (const field of REQUIRED_RECEIPT_FIELDS) {
    if (r[field] === undefined) missing.push(field);
  }
  const invalid = [];
  if (!DECISIONS.includes(r.decision)) invalid.push('decision');
  if (!EVALUATION_SOURCES.includes(r.evaluationSource)) invalid.push('evaluationSource');
  if (r.decision === 'accepted' && r.committedModelSha !== r.candidateModelSha) {
    invalid.push('accepted-without-commit');
  }
  if (r.decision === 'accepted' && r.candidateModelSha === r.parentModelSha) {
    invalid.push('accepted-without-change');
  }
  if (!Array.isArray(r.reasons) || r.reasons.some((reason) => typeof reason !== 'string')) {
    invalid.push('reasons');
  }
  return { ok: missing.length === 0 && invalid.length === 0, missing, invalid };
}
