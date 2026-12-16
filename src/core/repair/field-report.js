/**
 * Phase 39 D：三个只读纠错命令共享的字段约束接入与报告净化。
 *
 * 这里不解析几何、不授予权限、不改变评分；只在显式 opt-in 时调用 B 做声明校验与审计，
 * 并强制 C 返回可核验的 fieldChecks / fieldDeltas。C 或 B 缺失时一律失败关闭。
 */

const AUDIT_FORMAT = 'brickkit-field-audit/1';
const FIELD_KEYS = Object.freeze(['identity', 'color', 'position', 'orientation', 'connection', 'mechanism']);
const FIELD_SET = new Set(FIELD_KEYS);
const CHECK_KEYS = Object.freeze(['examined', 'blocked', 'byField', 'examples', 'omitted']);
const EXAMPLE_KEYS = Object.freeze(['code', 'partId', 'field', 'groupId', 'targetId', 'msg']);
const EXAMPLE_SET = new Set(EXAMPLE_KEYS);
const DROP_KEYS = new Set([
  'path', 'file', 'dir', 'raw', 'buffer', 'bytes', 'rgba', 'mask', 'owners',
  'snapshot', 'timestamp', 'time', 'date', 'patch', 'edits',
]);
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;
const ISSUE_LIMITS = Object.freeze({ examples: 24, text: 480, nodes: 50000 });

export const FIELD_LIMITATION = '字段约束只限制本次只读搜索范围；照片、颜色、候选排名和算法观察都不能授予权限，被拒绝的候选不会进入视觉证据或排名。';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value : '');
const safeId = (value) => {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id && id.length <= 160 && !/[\u0000-\u001f\u007f]/.test(id) ? id : null;
};
const safeText = (value, max = ISSUE_LIMITS.text) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) return null;
  return value.replace(ABS_PATH, '<path>');
};

export function hasFieldOption(options) {
  return isRecord(options) && Object.prototype.hasOwnProperty.call(options, 'fieldConstraints');
}

/** B 只在显式 opt-in 时动态装载；无 flag 的旧命令不产生任何额外阶段。 */
export async function loadFieldModules(loadModules, errors, seen) {
  return loadModules([
    ['parseFieldConstraints', './field-constraints.js', 'parseFieldConstraints'],
    ['fieldAudit', './field-constraints.js', 'buildFieldAudit'],
  ], errors, seen);
}

/** 返回 B 的原始结果，调用方按自己的 issue sink 记录 errors/warnings。 */
export function parseFieldScope(model, options, sha, modules) {
  if (!modules || typeof modules.parseFieldConstraints !== 'function') return null;
  return modules.parseFieldConstraints(model, options.fieldConstraints, sha);
}

/** C 的公开试换 API 只接受原始声明与真实摘要； observers 只在 opt-in 时透传。 */
export function physicalFieldOptions(options, sha, observations) {
  if (!hasFieldOption(options)) return {};
  return {
    fieldConstraints: options.fieldConstraints,
    modelSha256: sha,
    observations: observations === undefined ? null : observations,
  };
}

function normalizeFieldChecks(checks, errors) {
  if (!isRecord(checks)) {
    errors.push({ code: 'field-checks-missing', msg: '字段约束已启用，但物理阶段没有返回 fieldChecks，拒绝使用未受约束的结果' });
    return null;
  }
  const extra = Object.keys(checks).filter((key) => !CHECK_KEYS.includes(key));
  if (extra.length) errors.push({ code: 'field-checks-keys-invalid', msg: 'fieldChecks 含未登记的字段' });
  const examined = checks.examined;
  const blocked = checks.blocked;
  const omitted = checks.omitted;
  for (const [key, value] of [['examined', examined], ['blocked', blocked], ['omitted', omitted]]) {
    if (!Number.isInteger(value) || value < 0) {
      errors.push({ code: 'field-checks-count-invalid', msg: `fieldChecks.${key} 必须是非负整数` });
    }
  }
  const countsValid = [examined, blocked, omitted].every((value) => Number.isInteger(value) && value >= 0);
  if (countsValid && blocked > examined) {
    errors.push({ code: 'field-checks-count-invalid', msg: 'fieldChecks.blocked 不得大于 examined' });
  }
  let byFieldTotal = 0;
  if (!isRecord(checks.byField)) {
    errors.push({ code: 'field-checks-by-field-invalid', msg: 'fieldChecks.byField 必须是逐字段计数对象' });
  } else {
    if (Object.getOwnPropertySymbols(checks.byField).length > 0) {
      errors.push({ code: 'field-checks-by-field-invalid', msg: 'fieldChecks.byField 不得含非字符串字段键' });
    }
    for (const [key, value] of Object.entries(checks.byField)) {
      if (!FIELD_SET.has(key) || !Number.isInteger(value) || value < 0) {
        errors.push({ code: 'field-checks-by-field-invalid', msg: 'fieldChecks.byField 仅接受已登记字段与非负整数' });
        break;
      }
      if (byFieldTotal > Number.MAX_SAFE_INTEGER - value) {
        errors.push({ code: 'field-checks-by-field-invalid', msg: 'fieldChecks.byField 计数溢出' });
        break;
      }
      byFieldTotal += value;
    }
    // byField 统计 (候选, 字段) 违规记录：单个字段可以大于 blocked，但总数不得与 blocked 矛盾。
    if (countsValid && ((blocked === 0 && byFieldTotal !== 0) || (blocked > 0 && byFieldTotal === 0))) {
      errors.push({ code: 'field-checks-by-field-invalid', msg: 'fieldChecks.byField 与被拒绝候选数不一致' });
    }
    if (countsValid && omitted > byFieldTotal) {
      errors.push({ code: 'field-checks-count-invalid', msg: 'fieldChecks.omitted 不得大于逐字段违规总数' });
    }
  }
  if (!Array.isArray(checks.examples)) {
    errors.push({ code: 'field-checks-examples-invalid', msg: 'fieldChecks.examples 必须是数组' });
  } else if (checks.examples.length > ISSUE_LIMITS.examples) {
    errors.push({ code: 'field-checks-examples-invalid', msg: 'fieldChecks.examples 超过可报告上限' });
  }
  const examples = [];
  const exampleKeys = new Set();
  for (const row of Array.isArray(checks.examples) ? checks.examples : []) {
    if (!isRecord(row)) {
      errors.push({ code: 'field-check-example-invalid', msg: '字段约束诊断示例必须是对象' });
      continue;
    }
    const extraKeys = Object.keys(row).filter((key) => !EXAMPLE_SET.has(key));
    if (extraKeys.length) {
      errors.push({ code: 'field-check-example-invalid', msg: '字段约束诊断示例含未登记字段或原始资料' });
      continue;
    }
    const code = safeText(row.code, 120);
    const msg = safeText(row.msg);
    if (!code || !msg || (row.field !== undefined && !FIELD_SET.has(row.field))) {
      errors.push({ code: 'field-check-example-invalid', msg: '字段约束诊断示例缺少合法原因或字段' });
      continue;
    }
    const clean = { code, msg };
    for (const key of ['partId', 'groupId', 'targetId']) {
      const id = safeId(row[key]);
      if (row[key] !== undefined && !id) {
        errors.push({ code: 'field-check-example-invalid', msg: '字段约束诊断示例含非法实例或组编号' });
        break;
      }
      if (id) clean[key] = id;
    }
    if (row.field !== undefined) clean.field = row.field;
    const key = JSON.stringify([clean.code, clean.partId || '', clean.field || '',
      clean.groupId || '', clean.targetId || '', clean.msg]);
    if (exampleKeys.has(key)) {
      errors.push({ code: 'field-check-example-invalid', msg: '字段约束诊断示例不得重复' });
      continue;
    }
    exampleKeys.add(key);
    examples.push(clean);
  }
  if (errors.length || examples.length !== (Array.isArray(checks.examples) ? checks.examples.length : 0)) return null;
  const byField = {};
  for (const key of FIELD_KEYS) if (key in checks.byField) byField[key] = checks.byField[key];
  return {
    examined,
    blocked,
    byField,
    examples: examples.sort((a, b) => a.code.localeCompare(b.code)
      || (a.partId || '').localeCompare(b.partId || '')
      || (a.field || '').localeCompare(b.field || '')
      || a.msg.localeCompare(b.msg)),
    omitted,
  };
}

function normalizeFieldDeltas(trials, knownIds, errors) {
  for (const trial of trials) {
    if (trial?.status !== 'feasible') continue;
    const at = { trialId: safeId(trial.trialId) || undefined };
    if (!Array.isArray(trial.fieldDeltas)) {
      errors.push({ code: 'field-deltas-missing', msg: '可行试换缺少经字段检查生成的 fieldDeltas', ...at });
      continue;
    }
    const seen = new Set();
    for (const delta of trial.fieldDeltas) {
      if (!isRecord(delta) || Object.keys(delta).some((key) => key !== 'partId' && key !== 'fields')
        || !knownIds.has(safeId(delta.partId)) || !Array.isArray(delta.fields)
        || delta.fields.some((field) => !FIELD_SET.has(field)) || seen.has(delta.partId)) {
        errors.push({ code: 'field-deltas-invalid', msg: 'fieldDeltas 必须是真实实例的已登记字段数组', ...at });
        break;
      }
      const fieldsSeen = new Set();
    for (const field of delta.fields) {
      if (!FIELD_SET.has(field) || fieldsSeen.has(field)) {
        errors.push({ code: 'field-deltas-invalid', msg: 'fieldDeltas.fields 必须是已登记且不重复的字段数组', ...at });
        break;
      }
      fieldsSeen.add(field);
    }
    seen.add(delta.partId);
    }
  }
}

/** 强制 C 真正在本次试换中执行字段检查；缺失或畸形都不得退化为旧结果。 */
export function verifyPhysicalFieldGuard(physical, trials, model) {
  const errors = [];
  const knownIds = new Set((Array.isArray(model?.parts) ? model.parts : [])
    .map((part) => safeId(part?.id)).filter(Boolean));
  const checks = normalizeFieldChecks(physical?.fieldChecks, errors);
  normalizeFieldDeltas(Array.isArray(trials) ? trials : [], knownIds, errors);
  return { ok: errors.length === 0, errors, checks };
}

function cleanAuditValue(value, errors, budget) {
  if (value === null || value === undefined) return null;
  budget.nodes += 1;
  if (budget.nodes > ISSUE_LIMITS.nodes) {
    errors.push({ code: 'field-audit-too-large', msg: '字段审计超出可报告规模' });
    return null;
  }
  if (typeof value === 'string') return safeText(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    errors.push({ code: 'field-audit-unsafe', msg: '字段审计不得包含二进制资料' });
    return null;
  }
  if (Array.isArray(value)) return value.map((item) => cleanAuditValue(item, errors, budget));
  if (isRecord(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (DROP_KEYS.has(key) || key.startsWith('_')) continue;
      const clean = cleanAuditValue(item, errors, budget);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  errors.push({ code: 'field-audit-unsafe', msg: '字段审计含不可序列化资料' });
  return null;
}

/** 清理 B 的全覆盖审计并附上 C 的真实计数；绝不截断实例或证据数组。 */
export function buildScopedFieldAudit(builder, model, parsed, context, checks) {
  const errors = [];
  if (!builder || typeof builder !== 'function') {
    return { ok: false, errors: [{ code: 'field-audit-unavailable', msg: '字段审计组件不可用' }], audit: null };
  }
  const audit = builder(model, parsed, context);
  if (!isRecord(audit) || audit.format !== AUDIT_FORMAT || !Array.isArray(audit.parts)
    || !isRecord(audit.stats)) {
    return { ok: false, errors: [{ code: 'field-audit-invalid', msg: '字段审计未返回合法结果' }], audit: null };
  }
  const ids = new Set((Array.isArray(model?.parts) ? model.parts : [])
    .map((part) => safeId(part?.id)).filter(Boolean));
  const seen = new Set();
  for (const part of audit.parts) {
    const id = safeId(part?.partId);
    if (!id || !ids.has(id) || seen.has(id) || typeof part.listed !== 'boolean'
      || !Array.isArray(part.confirmed) || !Array.isArray(part.search)
      || !Array.isArray(part.held) || !Array.isArray(part.legacyLocks) || !isRecord(part.evidence)) {
      errors.push({ code: 'field-audit-invalid', msg: '字段审计未覆盖全部真实实例或行不合法' });
      break;
    }
    seen.add(id);
  }
  if (seen.size !== ids.size) {
    errors.push({ code: 'field-audit-incomplete', msg: '字段审计缺少模型实例' });
  }
  const budget = { nodes: 0 };
  const clean = cleanAuditValue({ ...audit, checks }, errors, budget);
  if (errors.length) return { ok: false, errors, audit: null };
  return { ok: true, errors: [], audit: clean };
}

/** 全部候选被约束阻断时给出可操作说明，但不改变任何分数或候选状态。 */
/** 只有 examined 与 blocked 证明所有候选都被字段拒绝时才使用“全部阻断”措辞。 */
export function fieldAbstentionWarnings(checks, feasibleCount) {
  if (!checks || checks.blocked <= 0) return [];
  const rows = [{
    code: 'field-candidates-excluded',
    msg: `字段约束拒绝了 ${checks.blocked} 个候选；这些候选未进入视觉证据或排名，也不是通过验证。`,
  }];
  const permitted = Math.max(0, checks.examined - checks.blocked);
  if (checks.examined > 0 && checks.blocked === checks.examined) {
    rows.push({
      code: 'field-all-candidates-blocked',
      msg: '本轮已检查的候选全部因字段约束被拒绝；confirmed 与 held 字段都保持冻结，请先人工复核声明是否与真实不确定字段一致，本命令不会自行放宽。',
    });
  } else if (feasibleCount === 0) {
    rows.push({
      code: 'field-permitted-candidates-insufficient',
      msg: `字段约束拒绝了 ${checks.blocked} 个候选，另有 ${permitted} 个候选通过字段检查，但因零预算、物理校验或证据不足没有形成复核候选；不能归因于字段全部阻断。`,
    });
  }
  return rows;
}
