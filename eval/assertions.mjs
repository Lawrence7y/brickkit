/** 确定性断言规则：不执行用例中的任意代码，所有失败都返回可读的逐项证据。 */
import { redactValue } from './trace.mjs';

export const SUPPORTED_OPS = Object.freeze([
  'eq', 'neq', 'deepEq', 'notNull', 'null', 'exists', 'notExists', 'truthy', 'falsy',
  'type', 'in', 'notIn', 'includes', 'notIncludes', 'matches', 'notMatches',
  'gt', 'gte', 'lt', 'lte', 'lengthGte', 'lengthLte', 'isEmpty',
]);

function isDeepStrictEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && isDeepStrictEqual(a[k], b[k]));
}

export function getByPath(obj, pathExpr) {
  if (!pathExpr || pathExpr === '$') return obj;
  const normalized = String(pathExpr).replace(/\[(\d+)\]/g, '.$1');
  let cur = obj;
  for (const key of normalized.split('.').filter(Boolean)) {
    if (cur === null || cur === undefined || (typeof cur !== 'object' && typeof cur !== 'string')) return undefined;
    cur = cur[key];
  }
  return cur;
}

function lengthOf(v) {
  if (typeof v === 'string' || Array.isArray(v)) return v.length;
  if (v && typeof v === 'object') return Object.keys(v).length;
  return undefined;
}

export function runCheck(actual, op, expected) {
  switch (op) {
    case 'eq': return Object.is(actual, expected);
    case 'neq': return !Object.is(actual, expected);
    case 'deepEq': return isDeepStrictEqual(actual, expected);
    case 'notNull': return actual !== null && actual !== undefined;
    case 'null': return actual === null;
    case 'exists': return actual !== undefined;
    case 'notExists': return actual === undefined;
    case 'truthy': return Boolean(actual);
    case 'falsy': return !actual;
    case 'type': return expected === 'array' ? Array.isArray(actual)
      : expected === 'null' ? actual === null
        : typeof actual === expected;
    case 'in': return Array.isArray(expected) && expected.some((v) => isDeepStrictEqual(v, actual));
    case 'notIn': return !Array.isArray(expected) || expected.every((v) => !isDeepStrictEqual(v, actual));
    case 'includes':
      if (typeof actual === 'string') return actual.includes(String(expected));
      if (Array.isArray(actual)) return actual.some((v) => isDeepStrictEqual(v, expected));
      return false;
    case 'notIncludes':
      if (actual === null || actual === undefined) return true;
      if (typeof actual === 'string') return !actual.includes(String(expected));
      if (Array.isArray(actual)) return actual.every((v) => !isDeepStrictEqual(v, expected));
      return true;
    case 'matches': return actual !== undefined && actual !== null && new RegExp(String(expected), 'u').test(String(actual));
    case 'notMatches': return actual === undefined || actual === null || !new RegExp(String(expected), 'u').test(String(actual));
    case 'gt': return typeof actual === 'number' && actual > expected;
    case 'gte': return typeof actual === 'number' && actual >= expected;
    case 'lt': return typeof actual === 'number' && actual < expected;
    case 'lte': return typeof actual === 'number' && actual <= expected;
    case 'lengthGte': return (lengthOf(actual) ?? -1) >= expected;
    case 'lengthLte': return lengthOf(actual) !== undefined && lengthOf(actual) <= expected;
    case 'isEmpty': return lengthOf(actual) === 0;
    default: throw new Error(`不支持的断言操作符：${op}`);
  }
}

function matchType(value, type) {
  const types = Array.isArray(type) ? type : [type];
  return types.some((t) => {
    if (t === 'array') return Array.isArray(value);
    if (t === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
    if (t === 'integer') return Number.isInteger(value);
    if (t === 'null') return value === null;
    if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
    return typeof value === t;
  });
}

/** JSON Schema 常用子集（无第三方依赖）；返回错误字符串数组。 */
export function validateJsonSchema(value, schema, at = '$', depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 20) return [];
  const errors = [];
  if (schema.type && !matchType(value, schema.type)) {
    errors.push(`${at} 类型应为 ${JSON.stringify(schema.type)}，实际为 ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((v) => isDeepStrictEqual(v, value))) {
    errors.push(`${at} 不在 enum 中`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at} < minimum(${schema.minimum})`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at} > maximum(${schema.maximum})`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${at} <= exclusiveMinimum(${schema.exclusiveMinimum})`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push(`${at} >= exclusiveMaximum(${schema.exclusiveMaximum})`);
  }
  if (typeof value === 'string' && schema.pattern && !(new RegExp(schema.pattern, 'u').test(value))) {
    errors.push(`${at} 不匹配 pattern ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at} 长度 < minItems(${schema.minItems})`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at} 长度 > maxItems(${schema.maxItems})`);
    if (schema.items) {
      value.forEach((item, i) => errors.push(...validateJsonSchema(item, schema.items, `${at}[${i}]`, depth + 1)));
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required || []) {
      if (value[key] === undefined || value[key] === null) errors.push(`${at} 缺少必填字段 ${key}`);
    }
    const props = schema.properties || {};
    for (const [key, sub] of Object.entries(props)) {
      if (value[key] !== undefined) errors.push(...validateJsonSchema(value[key], sub, `${at}.${key}`, depth + 1));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) errors.push(`${at} 存在未声明字段 ${key}`);
      }
    }
  }
  return errors.slice(0, 30);
}

export function validateExpectedDefinition(expected, at = 'expected') {
  const errors = [];
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) {
    return [`${at} 必须是对象`];
  }
  if (expected.checks !== undefined) {
    if (!Array.isArray(expected.checks)) errors.push(`${at}.checks 必须是数组`);
    else {
      expected.checks.forEach((c, i) => {
        if (!c || typeof c.path !== 'string') errors.push(`${at}.checks[${i}].path 缺失`);
        if (!c || !SUPPORTED_OPS.includes(c.op)) errors.push(`${at}.checks[${i}].op 不支持: ${c?.op}`);
        if (c && ['matches', 'notMatches'].includes(c.op)) {
          try { new RegExp(String(c.value), 'u'); } catch (e) { errors.push(`${at}.checks[${i}] 正则非法: ${e.message}`); }
        }
      });
    }
  }
  if (expected.anyOf !== undefined) {
    if (!Array.isArray(expected.anyOf) || !expected.anyOf.length) errors.push(`${at}.anyOf 必须是非空数组`);
    else expected.anyOf.forEach((branch, i) => errors.push(...validateExpectedDefinition(branch, `${at}.anyOf[${i}]`)));
  }
  if (expected.schema !== undefined && (!expected.schema || typeof expected.schema !== 'object')) {
    errors.push(`${at}.schema 必须是对象`);
  }
  if (expected.forbidPatterns !== undefined) {
    if (!Array.isArray(expected.forbidPatterns)) errors.push(`${at}.forbidPatterns 必须是数组`);
    else expected.forbidPatterns.forEach((p, i) => {
      try { new RegExp(String(p), 'u'); } catch (e) { errors.push(`${at}.forbidPatterns[${i}] 正则非法: ${e.message}`); }
    });
  }
  return errors;
}

function compact(value) {
  return redactValue(value, { maxDepth: 3, maxArray: 5, maxString: 140 });
}

export function evaluateExpected(output, expected) {
  const defErrors = validateExpectedDefinition(expected);
  if (defErrors.length) return { pass: false, definitionErrors: defErrors, checks: [] };

  const branchResults = (expected.anyOf || []).map((branch, index) => ({
    index,
    ...evaluateExpected(output, branch),
  }));
  const branchPass = expected.anyOf ? branchResults.some((b) => b.pass) : true;

  const checks = (expected.checks || []).map((c) => {
    const actual = getByPath(output, c.path);
    let pass = false;
    let error;
    try { pass = runCheck(actual, c.op, c.value); } catch (e) { error = String(e.message || e); }
    return {
      label: c.label || `${c.path} ${c.op}`,
      path: c.path,
      op: c.op,
      ...(c.op === 'notMatches' || c.op === 'matches' ? {} : {}),
      expected: compact(c.value),
      actual: compact(actual),
      pass: Boolean(pass),
      ...(error ? { error } : {}),
    };
  });

  const schemaErrors = expected.schema ? validateJsonSchema(output, expected.schema) : [];
  let serialized = '';
  const forbidViolations = [];
  if (expected.forbidPatterns?.length) {
    serialized = JSON.stringify(output ?? null);
    for (const pattern of expected.forbidPatterns) {
      if (new RegExp(pattern, 'u').test(serialized)) forbidViolations.push(pattern);
    }
  }

  const pass = branchPass
    && checks.every((c) => c.pass)
    && schemaErrors.length === 0
    && forbidViolations.length === 0;

  return {
    pass,
    checks,
    ...(schemaErrors.length ? { schemaErrors } : {}),
    ...(forbidViolations.length ? { forbidViolations } : {}),
    ...(expected.anyOf ? {
      anyOfPassed: branchPass,
      anyOfSummary: branchResults.map((b) => ({ index: b.index, pass: b.pass, failedChecks: b.checks.filter((c) => !c.pass).map((c) => c.label) })),
    } : {}),
  };
}
