/**
 * @fileoverview 对称补件的**候选生成器**（S06 / FR-03）。
 *
 * 为什么单独成一个模块、而不塞进 `photo-revise.js` 的动作管线：
 *   1. `completeBilateralSymmetry` 产出的是**模型**（新增零件），不是 replace/detach/adjust-span
 *      三类动作之一；硬塞进 `applyRevisionActions` 会让「动作事务」和「新增零件」两套语义纠缠。
 *   2. 对称补件的前提是「这个实物确实是对称的」——这是**证据问题**，不是动作问题。
 *      PRD 明确要求「对称补件只在可证明的对称约束下生成为候选；不默认认定实物对称」。
 *
 * 因此本模块只做两件事：
 *   · `symmetryEvidence()`：判定对称约束是否被证明（用户显式约束，或诊断实测对称度）；
 *   · `compileSymmetryCandidate()`：在证据成立时生成候选模型，并逐件处理**库存、步骤、连接、手性**。
 *
 * 它**不写盘、不改正式模型**：产物交给优化器在隔离副本里试算，通过质量比较后才提交。
 */

import { completeBilateralSymmetry, modelRevisionHash, deriveInventory, partitionModelModules } from './photo-revise.js';

export const SYMMETRY_PROTOCOL = 'photo-revise-symmetry/1';

/** 诊断实测对称度达到该值才认为「可证明对称」。0.9 与 `symmetryDiagnosis` 的判读口径一致。 */
export const SYMMETRY_SCORE_THRESHOLD = 0.9;

/** 本条规则产出的机器可读跳过原因（页面/CLI 直接展示，不做二次解释）。 */
export const SYMMETRY_SKIP_REASONS = Object.freeze([
  'symmetry-unproven',        // 没有对称证据（默认路径）
  'asymmetric-model',         // 诊断明确判定左右/前后不对称
  'no-symmetry-diagnosis',    // 诊断里没有 symmetryDiagnosis（例如 no-render 且无该字段）
  'symmetry-below-threshold', // 实测对称度不足
  'no-stock',                 // 备件不足：不凭空补件
  'step-unknown',             // 镜像件的步骤无法落到模型的 steps 里
  'no-mirror-needed',         // 没有可补的对侧缺件
  'mirror-collision',         // 镜像位置穿模
  'mirror-validation-failed', // 补件后 validate 出现新错误/新结构告警
  'sensitive-module-isolated',// 缺件位于 SNOT/机关模块
  'model-bounds-missing',
]);

const finite = (v) => Number.isFinite(Number(v));

function diffCorroboratesSymmetry(diffReport, axis) {
  const photos = Array.isArray(diffReport?.photos) ? diffReport.photos : [];
  const validPhotos = photos.filter((p) => p && !p.error && !p.degraded);
  if (!validPhotos.length) return { ok: false, reason: '缺少有效的 diff 照片报告' };

  const axisAligned = validPhotos.filter((p) => {
    const el = Math.abs(Number(p.poseEl ?? p.elevation ?? p.el ?? 0));
    if (el >= 60) return true;
    const az = (((Number(p.poseAz ?? p.azimuth ?? p.az ?? 0)) % 360) + 360) % 360;
    if (axis === 'x') return az <= 30 || az >= 330 || Math.abs(az - 180) <= 30;
    return Math.abs(az - 90) <= 30 || Math.abs(az - 270) <= 30;
  });
  const pool = axisAligned.length ? axisAligned : validPhotos;

  let symmetricPhotoEvidence = false;
  let asymmetricPhotoFound = false;

  for (const p of pool) {
    const ps = Number(p.photoSymmetry);
    const rs = Number(p.renderSymmetry);
    const missingAdj = Array.isArray(p.attribution?.missingAdjacentParts) ? p.attribution.missingAdjacentParts : [];
    const excess = Array.isArray(p.attribution?.excessParts) ? p.attribution.excessParts : [];
    if (Number.isFinite(ps)) {
      if (ps < 0.80) asymmetricPhotoFound = true;
      if (ps >= 0.85 && (p.chiralMismatch === true || (Number.isFinite(rs) && ps - rs >= 0.03) || (missingAdj.length > 0 && excess.length === 0))) {
        symmetricPhotoEvidence = true;
      }
    }
  }

  if (asymmetricPhotoFound && !symmetricPhotoEvidence) {
    return { ok: false, reason: '实拍剪影自身不对称（photoSymmetry < 0.80），拒绝补件' };
  }
  if (!symmetricPhotoEvidence) {
    return { ok: false, reason: 'diff 报告未证实实拍对称且模型单侧缺件' };
  }
  return { ok: true, reason: '实拍剪影高对称且模型单侧缺失被 diff 佐证' };
}

/**
 * 对称约束是否被证明。
 *
 * @param {object} model 当前模型
 * @param {object} [opts]
 * @param {object|null} [opts.diagnosis] 绑定当前模型的诊断（`symmetryDiagnosis`）
 * @param {object|null} [opts.diffReport] 绑定当前模型+照片的 diff 报告（用于核实单侧缺件）
 * @param {object|null} [opts.constraint] 用户显式约束 `{assumeSymmetry:true, axis:'x'|'z', center?:number}`
 * @param {number} [opts.threshold] 对称度阈值（默认 {@link SYMMETRY_SCORE_THRESHOLD}）
 * @returns {{proven:boolean, codes:string[], reasons:string[], axis:'x'|'z', center:number|null,
 *   score:number|null, source:'user-constraint'|'diagnosis'|'diagnosis-diff-corroborated'|null, threshold:number}}
 */
export function symmetryEvidence(model, { diagnosis = null, diffReport = null, constraint = null, threshold = SYMMETRY_SCORE_THRESHOLD } = {}) {
  const axis = constraint?.axis === 'z' ? 'z' : 'x';
  const limit = finite(threshold) ? Number(threshold) : SYMMETRY_SCORE_THRESHOLD;
  const sym = diagnosis?.symmetryDiagnosis ?? null;
  const score = sym ? (axis === 'z' ? Number(sym.symZ) : Number(sym.symX)) : null;
  const explicitCenter = finite(constraint?.center) ? Number(constraint.center) : null;
  const base = { axis, center: explicitCenter, score: finite(score) ? score : null, threshold: limit };

  // ① 用户显式约束：允许，但**必须**把「这是用户声明的对称假设」写进 reasons，
  //    不许静默升格成「实测对称」。实物非对称时用户也可能这么要求，所以仍要过质量比较。
  if (constraint?.assumeSymmetry === true) {
    const reasons = [`用户显式声明左右对称假设（axis=${axis}${explicitCenter === null ? '' : `, center=${explicitCenter}`}）：这是假设而非实测`];
    if (sym && sym.hasHorizontalAsymmetry === true) {
      reasons.push('注意：诊断实测判定了水平不对称（hasHorizontalAsymmetry=true），该假设与实测冲突，补件必须通过质量比较才可采纳');
    }
    return { ...base, proven: true, codes: [], reasons, source: 'user-constraint' };
  }

  // ② 诊断实测：唯一允许的「非用户声明」证据。
  if (!sym || typeof sym !== 'object') {
    return {
      ...base, proven: false, codes: ['no-symmetry-diagnosis'], source: null,
      reasons: ['诊断没有 symmetryDiagnosis：无法证明实物对称，默认不补件'],
    };
  }
  if (sym.hasHorizontalAsymmetry === true) {
    return {
      ...base, proven: false, codes: ['asymmetric-model'], source: 'diagnosis',
      reasons: [`诊断判定水平不对称（hasHorizontalAsymmetry=true，asymmetricParts=${Array.isArray(sym.asymmetricParts) ? sym.asymmetricParts.length : '?'} 件）：不得套用默认镜像补件`],
    };
  }
  if (!finite(score)) {
    return {
      ...base, proven: false, codes: ['symmetry-unproven'], source: 'diagnosis',
      reasons: [`诊断缺少 ${axis === 'z' ? 'symZ' : 'symX'} 对称度：无法证明对称`],
    };
  }
  if (score < limit) {
    // 区分「核部对称 + 单侧缺件（有实拍剪影对称度与 diff 归因佐证）」与「真实非对称 / 缺佐证」
    const coreSym = axis === 'z' ? Number(sym.coreSymZ) : Number(sym.coreSymX);
    const oneSided = axis === 'z' ? sym.oneSidedMissingZ === true : sym.oneSidedMissingX === true;
    if (finite(coreSym) && coreSym >= limit && oneSided && diffReport) {
      const corr = diffCorroboratesSymmetry(diffReport, axis);
      if (corr.ok) {
        return {
          ...base,
          proven: true,
          codes: [],
          source: 'diagnosis-diff-corroborated',
          reasons: [`核部对称（coreSym=${coreSym} ≥ ${limit}）且单侧缺件，${corr.reason}`],
        };
      }
      return {
        ...base, proven: false, codes: ['symmetry-below-threshold'], source: 'diagnosis',
        reasons: [`实测 ${axis === 'z' ? 'symZ' : 'symX'}=${score} < 阈值 ${limit}，且 ${corr.reason}`],
      };
    }
    return {
      ...base, proven: false, codes: ['symmetry-below-threshold'], source: 'diagnosis',
      reasons: [`实测 ${axis === 'z' ? 'symZ' : 'symX'}=${score} < 阈值 ${limit}：对称性不足，默认不补件`],
    };
  }
  return {
    ...base, proven: true, codes: [], source: 'diagnosis',
    reasons: [`诊断实测 ${axis === 'z' ? 'symZ' : 'symX'}=${score} ≥ 阈值 ${limit}`],
  };
}

/**
 * 生成对称补件候选。
 *
 * 逐件处理（PRD S06 的四项要求）：
 *   · **库存**：`added` 里每件都必须能在备件表里扣减；扣不出就退回（`no-stock`），不凭空补件。
 *   · **步骤**：镜像件沿用对侧件的 step；该 step 不在模型 steps 里就退回（`step-unknown`）。
 *   · **连接**：`completeBilateralSymmetry` 内部逐件跑 validate（errors 与新增结构告警都拒）。
 *   · **手性**：由 `completeBilateralSymmetry` 的 CHIRAL_PART_PAIRS 处理（左右件换号）。
 *
 * @returns {{ok:boolean, protocol:string, gate:string[], evidence:object, model:object,
 *   added:object[], skipped:object[], sourceModelHash:string|null, attribution:object,
 *   inventoryConsumed:object[], ruleReport:object}}
 */
export function compileSymmetryCandidate(model, catalog, diffReport, opts = {}) {
  const sourceModelHash = (() => { try { return modelRevisionHash(model); } catch { return null; } })();
  const working = model;
  const skipped = [];
  const pushSkip = (entry) => skipped.push({
    rule: 'SYM', status: entry.status || 'skipped', reason: entry.reason,
    ...(entry.nodeId !== undefined ? { nodeId: entry.nodeId } : {}),
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
  });

  const evidence = symmetryEvidence(working, {
    diagnosis: opts.diagnosis ?? null,
    diffReport: diffReport ?? null,
    constraint: opts.constraint ?? null,
    threshold: opts.threshold,
  });
  const mkReport = (actionsCount, gate) => ({
    rule: 'SYM',
    enabled: opts.enabled !== false,
    evidencePresent: evidence.proven === true,
    executable: evidence.proven === true && opts.enabled !== false,
    requirement: 'symmetryDiagnosis（实测对称度达标或 hasHorizontalAsymmetry!==true）或用户显式对称约束',
    evidenceDetail: evidence.reasons.join('；'),
    budget: { cap: opts.maxAdd ?? null, used: actionsCount },
    actions: actionsCount,
    skipped: skipped.length,
    reasons: [...new Set(skipped.map((s) => `${s.status}:${s.reason}`))].sort(),
  });

  if (opts.enabled === false) {
    pushSkip({ reason: 'symmetry-unproven', detail: '规则被显式禁用（enabled=false）' });
    return { ok: false, protocol: SYMMETRY_PROTOCOL, gate: ['symmetry-unproven'], evidence, model: working, added: [], skipped, sourceModelHash, attribution: {}, inventoryConsumed: [], ruleReport: mkReport(0, ['symmetry-unproven']) };
  }
  if (!evidence.proven) {
    pushSkip({ reason: evidence.codes[0], detail: evidence.reasons.join('；') });
    return { ok: false, protocol: SYMMETRY_PROTOCOL, gate: [...evidence.codes], evidence, model: working, added: [], skipped, sourceModelHash, attribution: {}, inventoryConsumed: [], ruleReport: mkReport(0, [...evidence.codes]) };
  }

  // 敏感模块隔离：缺件在 SNOT/机关模块里时不猜（这些模块的镜像语义未必成立）。
  const partition = partitionModelModules(working);
  const sensitive = opts.isolateSafeModules === false ? new Set() : partition.sensitivePartSet;

  const maxAdd = Number.isFinite(opts.maxAdd) ? Math.max(0, Math.floor(opts.maxAdd)) : 4;
  const sym = completeBilateralSymmetry(working, catalog, diffReport, {
    axis: evidence.axis,
    ...(evidence.center === null ? {} : { center: evidence.center }),
    maxAdd,
    // 敏感件在**补件之前**就被排除（SNOT/机关模块的镜像语义未必成立）。
    ...(sensitive.size ? { excludeIds: [...sensitive] } : {}),
    ...(opts.step !== undefined ? { step: opts.step } : {}),
    // 不新增任何结构告警：对称补件是「结构修复」语义，不能顺手引入新的 seam/cantilever。
    strictNoNewWarnings: true,
  });
  for (const s of sym.skipped || []) {
    pushSkip({
      reason: SYMMETRY_SKIP_REASONS.includes(s.reason) ? s.reason : (s.reason || 'no-mirror-needed'),
      ...(s.id !== undefined ? { nodeId: s.id } : {}),
      ...(s.detail !== undefined ? { detail: String(s.detail).slice(0, 300) } : {}),
    });
  }

  // —— 库存、步骤、敏感模块：逐件复核，任何一项不成立就把该件从候选里**移除** ——
  // 只认「可当备件消耗」的库存：显式 spare（外加 opts.allowBomStock 时的模型自身 BOM）。
  // `deriveInventory` 的行是 `{token, partId, color, state, inModel}`——BOM 件标 inModel:true，
  // 默认不许把身上那件当备件补到别处（与 applyRevisionActions 的 inventory-bom-not-spare 同口径）。
  const spare = Array.isArray(opts.spare) ? opts.spare : [];
  const stock = new Map();
  if (Array.isArray(opts.inventory) && opts.inventory.length) {
    for (const row of opts.inventory) {
      const usable = row?.state === undefined || row.state === 'available';
      if (!usable) continue;
      if (row?.inModel === true && opts.allowBomStock !== true) continue;
      const k = `${row?.partId ?? row?.part}|${row?.color ?? 0}`;
      stock.set(k, (stock.get(k) || 0) + 1);
    }
  } else {
    for (const row of deriveInventory(working, catalog, spare)) {
      if (row?.state !== 'available') continue;
      if (row?.inModel === true && opts.allowBomStock !== true) continue;
      const k = `${row?.partId}|${row?.color}`;
      stock.set(k, (stock.get(k) || 0) + 1);
    }
  }
  const stepSet = new Set((Array.isArray(working.steps) ? working.steps : []).map((s) => Number(s?.n)).filter(Number.isFinite));
  const kept = [];
  const inventoryConsumed = [];
  for (const part of sym.added || []) {
    if (sensitive.has(part.id)) {
      pushSkip({ reason: 'sensitive-module-isolated', nodeId: part.id, detail: `${part.part}/${part.color} 落在 SNOT/机关模块：不自动镜像` });
      continue;
    }
    if (stepSet.size > 0 && !stepSet.has(Number(part.step))) {
      pushSkip({ reason: 'step-unknown', nodeId: part.id, detail: `镜像件 step=${part.step ?? 'null'} 不在模型 steps [${[...stepSet].join(',')}] 内` });
      continue;
    }
    const key = `${part.part}|${part.color}`;
    const have = stock.get(key) || 0;
    if (have < 1) {
      pushSkip({ reason: 'no-stock', nodeId: part.id, detail: `备件表里没有 ${part.part}/${part.color}：拒绝凭空补件` });
      continue;
    }
    stock.set(key, have - 1);
    inventoryConsumed.push({ part: part.part, color: part.color, qty: 1 });
    kept.push(part);
  }
  const droppedIds = new Set((sym.added || []).filter((p) => !kept.includes(p)).map((p) => p.id));
  // 必须用 `sym.model`（completeBilateralSymmetry 内部的克隆副本）作为候选基座；
  // 用输入 `working` 会把它补出来的零件全部丢掉（实测：added 有件、model 里没有）。
  const symModel = sym.model ?? working;
  const candidateModel = droppedIds.size
    ? { ...symModel, parts: (symModel.parts || []).filter((p) => !droppedIds.has(p.id)) }
    : symModel;

  const attribution = {};
  for (const part of kept) {
    attribution[part.id] = {
      rule: 'SYM', nodeId: part.id, part: part.part, color: part.color,
      mirrorOf: String(part.id).replace(/^sym_/, ''), axis: evidence.axis, center: evidence.center,
      evidence: evidence.source, addedAt: [...part.at],
    };
  }

  if (!kept.length) {
    if (!skipped.some((s) => s.rule === 'SYM')) pushSkip({ reason: 'no-mirror-needed', detail: '没有可补的对侧缺件' });
    return { ok: false, protocol: SYMMETRY_PROTOCOL, gate: [], evidence, model: working, added: [], skipped, sourceModelHash, attribution: {}, inventoryConsumed: [], ruleReport: mkReport(0, []) };
  }

  return {
    ok: true,
    protocol: SYMMETRY_PROTOCOL,
    gate: [],
    evidence,
    model: candidateModel,
    added: kept,
    skipped,
    sourceModelHash,
    attribution,
    inventoryConsumed,
    ruleReport: mkReport(kept.length, []),
  };
}
