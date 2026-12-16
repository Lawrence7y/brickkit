/**
 * Phase 34（HY4）：alternate-part 的**保守物理试算**。
 *
 * 只回答一个问题：在**不改动原模型**的前提下，把一个已知位置的零件换成目录里的另一个件，
 * 按同一 pose / 颜色 / 坐标 / 连接声明重跑真实校验后，是否仍能作为同一件留在原位。
 *
 * 边界（刻意保守）：
 *   · 输入 catalog 必须是调用方已经合并好的当前目录（CLI 口径 mergeCatalogParts 结果），
 *     本模块不重新合成定义、不写回目录、不注入几何证据。
 *   · 只读模型：每次试算都从 JSON 深拷贝开始，结果里**没有也不写** patched model。
 *   · 候选被拒是 finding 不是 fatal：trials 里逐条给出 status/reasons，ok 只表示流程没有
 *     输入/基线级错误。缺人工证据不构成 verified；特殊/未核实几何一律 abstain。
 *   · 基线已有的 error/warning 先原样披露；只有**新增**的结构问题才否定候选。
 *     基线本身无效时，没有任何候选能被判 feasible。
 */
import { validate } from '../core.js';
import { partBoxes } from '../collision/boxes.js';
import { partConnectors, partsConnected, connectorPairMatches } from '../connectors/matching.js';
import { partsCollide } from '../collision/sweep.js';

/** 与生产 validate 的严格口径同源；不复制、不放松任何阈值。 */
export const STRICT_OPTS = Object.freeze({
  seamAudit: true,
  motionAudit: true,
  assemblyAudit: true,
  strictAssembly: true,
  submodel: true,
});
const DEFAULT_MAX_TRIALS = 24;
const MAX_TRIALS_LIMIT = 100;

const issue = (code, msg) => ({ code, msg });
const clone = (value) => JSON.parse(JSON.stringify(value));
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const sample = (arr, n = 6) => arr.slice(0, n).join(', ') + (arr.length > n ? ` …(+${arr.length - n})` : '');

function issueKey(x) {
  return JSON.stringify([
    x.code,
    Array.isArray(x.parts) ? x.parts.slice().sort() : null,
    x.step ?? null,
  ]);
}

/** 基线问题按「code + parts + step」计重；候选多出来的（或次数增加的）才算新增。 */
export function extras(reportList, baselineList) {
  const counts = new Map();
  for (const item of baselineList || []) {
    const k = issueKey(item);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const out = [];
  for (const item of reportList || []) {
    const k = issueKey(item);
    const left = counts.get(k) || 0;
    if (left > 0) counts.set(k, left - 1);
    else out.push(item);
  }
  return out;
}

export function declaredCollisionPairs(model) {
  const pairs = new Set();
  const raw = model?.meta?.allowCollision || [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [a, rest] = entry;
    for (const b of (Array.isArray(rest) ? rest : [rest])) {
      if (typeof a === 'string' && typeof b === 'string') pairs.add([a, b].sort().join('|'));
    }
  }
  return pairs;
}

/** 目录定义必须有限且已知：尺寸/高度/盒/连接器坐标不能是 NaN、Infinity 或缺失。 */
export function finiteDefinition(p, def) {
  if (!isObj(def)) return false;
  if (!Array.isArray(def.size) || def.size.length !== 2 || !def.size.every((v) => finite(v) && v > 0)) return false;
  if (!finite(def.h) || def.h <= 0) return false;
  if (def.kind !== undefined && (typeof def.kind !== 'string' || !def.kind.trim())) return false;
  if (def.boxes !== undefined) {
    if (!Array.isArray(def.boxes)) return false;
    for (const b of def.boxes) {
      if (Array.isArray(b)) {
        if (b.length !== 6 || !b.every(finite)) return false;
      } else if (isObj(b)) {
        if (!['x0', 'x1', 'y0', 'y1', 'z0', 'z1'].every((k) => finite(b[k]))) return false;
      } else return false;
    }
  }
  let conn;
  try { conn = partConnectors(p, def); } catch { return false; }
  if (!isObj(conn) || !Array.isArray(conn.studs) || !Array.isArray(conn.receptors)) return false;
  for (const c of [...conn.studs, ...conn.receptors]) {
    if (!isObj(c) || !Number.isInteger(c.index) || !Array.isArray(c.pos) || c.pos.length !== 3 || !c.pos.every(finite)) return false;
  }
  return true;
}

/** 特殊/未核实几何：目录没有完整实体或接口证据时，物理结论不可断言，只能 abstain。 */
export function specializedGeometry(p, def) {
  return Boolean(
    def.boxesIncomplete === true || def.geomVerified === false || def.unverified === true
    || def.needsManualBoxes === true
    || def.wheel || def.hinge || def.mechanism || def.submodel
    || ['snot', 'bracket', 'hinge', 'door', 'doorframe'].includes(def.kind)
    || p.pose !== undefined || p.mount || p.subassembly || p.connectorFrame === 'ldraw'
  );
}

/** 保守形状门：候选与原件的占地和片高相同，才允许「同一位置同一姿态」的试算。 */
function shapeMismatch(baseDef, candDef) {
  const sizeOf = (d) => JSON.stringify(d.size);
  if (sizeOf(baseDef) !== sizeOf(candDef)) return 'footprint-mismatch';
  if (baseDef.h !== candDef.h) return 'height-mismatch';
  return null;
}

function connectorOf(p, catalog) {
  const def = catalog.parts[p.part];
  return def ? partConnectors(p, def) : null;
}

/** 几何直接邻居：不使用全局路径，也不用声明的 snap.on 代替真实配对。 */
export function directNeighbors(model, catalog, targetId) {
  const parts = model.parts;
  const target = parts.find((p) => p?.id === targetId);
  const tDef = target && catalog.parts[target.part];
  if (!target || !tDef) return { error: 'target-def-missing', ids: [] };
  let tConn;
  try { tConn = partConnectors(target, tDef); } catch { return { error: 'target-connectors-failed', ids: [] }; }
  const ids = [];
  for (const other of parts) {
    if (!other || other.id === targetId) continue;
    const oDef = catalog.parts[other.part];
    if (!oDef) continue;
    try {
      const oConn = partConnectors(other, oDef);
      if (partsConnected(target, tDef, other, oDef, tConn, oConn)
        || partsConnected(other, oDef, target, tDef, oConn, tConn)) ids.push(other.id);
    } catch { /* 无效连接器不是连接证据 */ }
  }
  return { error: null, ids };
}

function connectedTo(model, catalog, target, targetDef, targetConn, other, pairDeclared, boxesTarget) {
  if (!other || other.id === target.id) return { ok: true, hit: null };
  const oDef = catalog.parts[other.part];
  if (!oDef) return { ok: false, reason: `unknown-part-def:${other.id}` };
  if (pairDeclared(target.id, other.id)) return { ok: true, hit: null };
  let hit;
  let oConn;
  let oBoxes;
  try {
    oConn = partConnectors(other, oDef);
    oBoxes = partBoxes(other, oDef);
    hit = partsCollide(target, targetDef, boxesTarget, other, oDef, oBoxes, { connA: targetConn, connB: oConn });
  } catch (e) {
    return { ok: false, reason: `geometry-failed:${other.id}:${e.message}` };
  }
  if (hit) return { ok: false, hit };
  if (partsConnected(target, targetDef, other, oDef, targetConn, oConn)
    || partsConnected(other, oDef, target, targetDef, oConn, targetConn)) return { ok: true, hit: null };
  return { ok: true, hit: null }; // 不是邻居不是错误；邻居丢失由 directNeighbors 差分判定
}

/** 现有 snap 的父/子接口序号必须逐项配对；部分序号、越界、错配都拒绝。under:true 时父取 receptor、子取 stud。 */
export function snapIndexCheck(model, catalog, target, targetDef, targetConn) {
  const byId = new Map(model.parts.filter((p) => p && typeof p.id === 'string').map((p) => [p.id, p]));
  const broken = [];
  const validIndex = (v) => Number.isInteger(v) && v >= 0;
  const parentAnchor = (conn, idx, under) => {
    const list = under ? conn.receptors : conn.studs;
    return validIndex(idx) ? list[idx] || null : null;
  };
  const childAnchor = (conn, idx, under) => {
    const list = under ? conn.studs : conn.receptors;
    return validIndex(idx) ? list[idx] || null : null;
  };
  const check = (label, snap, parent, parentDef, parentConn, child, childDef, childConn) => {
    // 必须区分「键不存在」和「键存在但值无效」：[-1,-1] / ["0","0"] 不能伪装成 implicit snap.on。
    const hasStud = Object.hasOwn(snap, 'stud');
    const hasRec = Object.hasOwn(snap, 'receptor');
    if (hasStud !== hasRec) {
      broken.push(`${label}:snap 显式序号不完整（stud/receptor 必须同时存在）`);
      return;
    }
    const under = snap.under === true;
    if (hasStud && hasRec) {
      if (!validIndex(snap.stud) || !validIndex(snap.receptor)) {
        broken.push(`${label}:snap 显式序号无效（stud/receptor 必须是非负整数）`);
        return;
      }
      const pA = parentConn && parentAnchor(parentConn, snap.stud, under);
      const cA = childConn && childAnchor(childConn, snap.receptor, under);
      if (!pA || !cA) broken.push(`${label}:snap 接口序号越界`);
      else {
        // 传参顺序固定为 (stud, receptor)：under 时子件的 stud 是主动接口。
        const first = under ? cA : pA;
        const second = under ? pA : cA;
        if (!connectorPairMatches(first, second)) broken.push(`${label}:snap 显式接口不再配对`);
      }
    }
    let linked = false;
    try { linked = partsConnected(parent, parentDef, child, childDef, parentConn, childConn); } catch { linked = false; }
    if (!linked) broken.push(`${label}:snap 接口不再扣合`);
  };
  if (target.snap && typeof target.snap.on === 'string') {
    const parent = byId.get(target.snap.on);
    const pDef = parent && catalog.parts[parent.part];
    const label = `${target.id}→${target.snap.on}`;
    if (!parent || !pDef) broken.push(`${label}:父件/定义不存在`);
    else {
      let pConn;
      try { pConn = partConnectors(parent, pDef); } catch { pConn = null; }
      check(label, target.snap, parent, pDef, pConn, target, targetDef, targetConn);
    }
  }
  for (const child of model.parts) {
    if (!child || child.id === target.id || child.snap?.on !== target.id) continue;
    const cDef = catalog.parts[child.part];
    const label = `${child.id}→${target.id}`;
    if (!cDef) { broken.push(`${label}:子件/定义不存在`); continue; }
    let cConn;
    try { cConn = partConnectors(child, cDef); } catch { cConn = null; }
    check(label, child.snap, target, targetDef, targetConn, child, cDef, cConn);
  }
  return broken;
}

function trialRecord(partId, part, originalPart, status, reasons, extra = {}) {
  return { partId, part, originalPart, status, reasons, ...extra };
}

/**
 * C 用的轻量排序助手：只说「这个件值得不值得做物理试算」，不代替 trialSubstitutions 的判定。
 * 定义缺失或几何未核实/特殊（pose、mount、支架、铰接、轮件、盒不完整等）返回 false。
 */
export function isTrialGeometrySupported(part, def) {
  if (!isObj(part) || !isObj(def)) return false;
  return !specializedGeometry(part, def);
}

export function trialSubstitutions(model, catalog, requests, { maxTrials = DEFAULT_MAX_TRIALS } = {}) {
  const errors = [];
  const warnings = [];
  const trials = [];
  const stats = {
    baseline: null,
    requestedPairs: 0,
    uniquePairs: 0,
    evaluated: 0,
    duplicates: 0,
    truncated: 0,
    protectedExcluded: 0,
    budget: DEFAULT_MAX_TRIALS,
    byStatus: { feasible: 0, rejected: 0, unverified: 0 },
    changedModelParts: 0,
  };
  const finish = () => {
    for (const t of trials) stats.byStatus[t.status] += 1;
    return { ok: errors.length === 0, errors, warnings, stats, trials };
  };

  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(issue('invalid-model', 'model 必须是含 parts 数组的对象'));
    return finish();
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(issue('invalid-catalog', 'catalog 必须是含合并后 parts 表的对象'));
    return finish();
  }
  if (!Array.isArray(requests)) {
    errors.push(issue('invalid-requests', 'requests 必须是 [{partId, candidates:[partNo,...]}, ...] 数组'));
    return finish();
  }
  // 0 是合法预算（只做基线/输入检查，不试算）；0..100 之外的显式值 fail closed，绝不静默回退。
  if (Number.isInteger(maxTrials) && maxTrials >= 0 && maxTrials <= MAX_TRIALS_LIMIT) {
    if (maxTrials === 0) warnings.push(issue('trial-budget-zero', 'maxTrials=0：基线仍会校验，但不会执行任何替换试算'));
  } else {
    errors.push(issue('invalid-max-trials', `maxTrials 必须是 0..${MAX_TRIALS_LIMIT} 的整数，收到 ${JSON.stringify(maxTrials)}；拒绝试算（fail closed）`));
    maxTrials = 0;
  }
  stats.budget = maxTrials;

  // 全部入口输入只读；validate 也只吃拷贝，绝不把 patched model 泄漏到返回值。
  let baselineModel;
  let baseline;
  try {
    baselineModel = clone(model);
    baseline = validate(baselineModel, catalog, STRICT_OPTS);
  } catch (e) {
    errors.push(issue('baseline-failed', `基线校验无法完成：${e && e.message ? e.message : String(e)}；所有候选保持未验证`));
  }
  const baselineOk = Boolean(baseline && baseline.ok);
  if (baseline) {
    const codes = [...new Set((baseline.errors || []).map((x) => x.code))];
    stats.baseline = {
      ok: baselineOk,
      errors: (baseline.errors || []).length,
      warnings: (baseline.warnings || []).length,
      info: (baseline.info || []).length,
      errorCodes: codes,
      parts: baseline.stats?.parts ?? model.parts.length,
    };
    if ((baseline.errors || []).length) {
      errors.push(issue('baseline-invalid', `基线已有 ${baseline.errors.length} 个 error（${sample(codes)}）：候选不能把无效基线变成成功，全部保持未验证；本模块不修复也不重写这些既存问题`));
    }
    warnings.push(issue('baseline-scope', `试算只比较「相对基线新增」的结构问题；基线已有的 ${baseline.warnings.length} 条 warning / ${baseline.info.length} 条 info 原样保留、不作为新缺陷，也不代表候选继承了人工证据。审计范围固定为 seamAudit + motionAudit + assemblyAudit + strictAssembly + submodel`));
  }
  warnings.push(issue('evidence-not-geometry', 'evidence/photo/confidence 等人工证据字段不参与几何判定，缺失证据不等于 verified'));

  const byId = new Map(model.parts.filter((p) => p && typeof p.id === 'string').map((p) => [p.id, p]));
  const declared = declaredCollisionPairs(model);
  const pairDeclared = (a, b) => declared.has([a, b].sort().join('|'));
  const seenPairs = new Set();
  const protectedHits = new Set();

  for (const req of requests) {
    if (!isObj(req) || typeof req.partId !== 'string' || !Array.isArray(req.candidates)) {
      errors.push(issue('invalid-request', `request 必须是 {partId:string, candidates:[string,...]}，收到 ${JSON.stringify(req)}`));
      continue;
    }
    const target = byId.get(req.partId);
    for (const candidate of req.candidates) {
      stats.requestedPairs += 1;
      if (typeof candidate !== 'string' || !candidate) {
        trials.push(trialRecord(req.partId, String(candidate), target?.part ?? null, 'rejected',
          ['invalid-candidate:候选件号必须是非空字符串']));
        continue;
      }
      const key = JSON.stringify([req.partId, candidate]);
      if (seenPairs.has(key)) { stats.duplicates += 1; continue; }
      seenPairs.add(key);
      stats.uniquePairs += 1;

      if (!target) {
        errors.push(issue('unknown-part-id', `request 指向模型里不存在的零件 id ${req.partId}`));
        trials.push(trialRecord(req.partId, candidate, null, 'rejected', ['unknown-part-id:模型里没有这个零件 id']));
        continue;
      }
      const isProtected = target.protected === true || target.locked === true || target.userConfirmed === true
        || target.status === 'confirmed' || Boolean(target.confirmedBy)
        || (Array.isArray(model.protectedPartIds) && model.protectedPartIds.includes(target.id))
        || (Array.isArray(model.meta?.protectedPartIds) && model.meta.protectedPartIds.includes(target.id));
      if (isProtected) {
        protectedHits.add(target.id);
        stats.protectedExcluded += 1;
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          ['protected-part:用户确认/受保护零件不参与自动试算']));
        continue;
      }
      const baseDef = catalog.parts[target.part];
      const candDef = catalog.parts[candidate];
      if (!candDef) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [`unknown-candidate:目录里没有零件 ${candidate}`]));
        warnings.push(issue('candidate-rejected', `${target.id} → ${candidate}：目录无此件，候选拒绝（不影响其它试算）`));
        continue;
      }
      if (candidate === target.part) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          ['same-part:候选与原件相同，不是替换试算']));
        continue;
      }
      if (!baseline) {
        trials.push(trialRecord(target.id, candidate, target.part, 'unverified',
          ['baseline-failed:基线校验无法完成，无法建立对照']));
        continue;
      }
      if (!baselineOk) {
        trials.push(trialRecord(target.id, candidate, target.part, 'unverified',
          [`baseline-invalid:基线已有 error（${sample(stats.baseline.errorCodes)}），候选不能把无效基线变成成功`]));
        continue;
      }
      if (!baseDef || !finiteDefinition(target, baseDef)) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          ['invalid-baseline-definition:原件的目录定义不是有限/已知值']));
        continue;
      }
      if (!finiteDefinition({ ...target, part: candidate }, candDef)) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          ['invalid-definition:候选目录定义不是有限/已知值']));
        continue;
      }
      const mismatch = shapeMismatch(baseDef, candDef);
      if (mismatch) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [`${mismatch}:同一姿态原位替换要求相同占地与片高`]));
        continue;
      }
      const cand = { ...target, part: candidate };
      if (specializedGeometry(cand, candDef)) {
        trials.push(trialRecord(target.id, candidate, target.part, 'unverified',
          ['specialized-geometry-abstain:特殊/未核实几何（凸起、支架、铰接、轮件、pose、mount 或盒不完整）不走自动通过；需人工几何复核']));
        continue;
      }
      const baseNeighbors = directNeighbors(model, catalog, target.id);
      const snapChildren = model.parts.filter((p) => p?.snap?.on === target.id).length;
      const hasSnapTie = Boolean(target.snap?.on) || snapChildren > 0;
      if (!baseNeighbors.ids.length && !hasSnapTie) {
        trials.push(trialRecord(target.id, candidate, target.part, 'unverified',
          ['no-connector-evidence:基线既无直接物理邻居也无 snap 关系，缺少连接证据；不能凭存在性判通过']));
        continue;
      }

      if (stats.evaluated >= maxTrials) {
        stats.truncated += 1;
        trials.push(trialRecord(target.id, candidate, target.part, 'unverified',
          [`trial-budget-exhausted:已试算 ${stats.evaluated} 个（上限 ${maxTrials}），本次未执行物理试算`]));
        continue;
      }
      stats.evaluated += 1;

      let candModel, report, candConn, candBoxes;
      try {
        candModel = clone(model);
        const idx = candModel.parts.findIndex((p) => p?.id === target.id);
        candModel.parts[idx].part = candidate;
        candConn = partConnectors(cand, candDef);
        candBoxes = partBoxes(cand, candDef);
      } catch (e) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [`candidate-geometry-failed:${e && e.message ? e.message : String(e)}`]));
        continue;
      }

      // 先查**同一接缝**的原语事实，再跑全量 validate：直接邻居丢失即使全局仍有绕路，
      // 也不是同一个位置的合法替换；这类 finding 不应被通用 warning 计数抢先掩盖。
      let collision = null;
      for (const other of model.parts) {
        if (!other || other.id === target.id) continue;
        const res = connectedTo(model, catalog, cand, candDef, candConn, other, pairDeclared, candBoxes);
        if (!res.ok) { collision = res; break; }
      }
      if (collision) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [collision.hit ? `overlap:与 ${collision.hit.join(',') || '其它件'} 发生实体穿模`
            : `geometry-failed:${collision.reason || '无法建立候选几何'}`]));
        continue;
      }
      const snapBroken = snapIndexCheck(model, catalog, cand, candDef, candConn);
      if (snapBroken.length) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [`snap-index-broken:${sample(snapBroken)}`]));
        continue;
      }
      const candNeighbors = directNeighbors(candModel, catalog, target.id);
      const lost = baseNeighbors.ids.filter((id) => !candNeighbors.ids.includes(id));
      if (lost.length) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [`lost-direct-connection:原直接邻居 ${sample(lost)} 不再扣合；全局绕路不算同一接缝成立`],
          { lostNeighbors: lost, candidateNeighbors: candNeighbors.ids }));
        continue;
      }

      try {
        report = validate(candModel, catalog, STRICT_OPTS);
      } catch (e) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [`candidate-validation-failed:${e && e.message ? e.message : String(e)}`]));
        continue;
      }
      const newErrors = extras(report.errors, baseline.errors);
      if (newErrors.length) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [`new-structural-error:${sample(newErrors.map((x) => x.code))}`],
          { newIssues: newErrors.map((x) => ({ code: x.code, msg: x.msg })) }));
        continue;
      }
      const newWarnings = extras(report.warnings, baseline.warnings);
      if (newWarnings.length) {
        trials.push(trialRecord(target.id, candidate, target.part, 'rejected',
          [`new-structural-warning:${sample(newWarnings.map((x) => x.code))}`],
          { newIssues: newWarnings.map((x) => ({ code: x.code, msg: x.msg })) }));
        continue;
      }
      const newInfo = extras(report.info, baseline.info);
      const uncertain = newInfo.filter((x) => /unverified|uncertain|undecided/i.test(x.code));
      if (uncertain.length) {
        trials.push(trialRecord(target.id, candidate, target.part, 'unverified',
          [`motion-or-geometry-unverified:${sample(uncertain.map((x) => x.code))}；未判定不得视为通过`]));
        continue;
      }
      trials.push(trialRecord(target.id, candidate, target.part, 'feasible',
        ['no-new-structural-issues;same-pose;direct-neighbors-preserved;snap-indices-valid'],
        { directNeighbors: candNeighbors.ids }));
    }
  }

  if (protectedHits.size) {
    warnings.push(issue('protected-excluded', `已跳过 ${stats.protectedExcluded} 次受保护/用户确认零件的试算（${sample([...protectedHits])}），未改动这些件`));
  }
  if (stats.truncated) {
    warnings.push(issue('trials-truncated', `试算预算 ${maxTrials} 用尽，${stats.truncated} 个候选未执行物理校验（状态 unverified）；去重跳过 ${stats.duplicates} 次重复请求`));
  }
  stats.changedModelParts = 0;
  return finish();
}
