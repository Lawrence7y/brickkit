/**
 * @fileoverview photo-loop 机位/校验/对账/观察清单/交付门禁判定与会话状态汇总。
 */

import fs from 'node:fs';
import path from 'node:path';
import { deriveCorrectionEffectiveness, resolveInheritedFlags, summarizeEffectiveness } from '../../src/core/correction-effectiveness.js';
import { checkObservations } from '../../src/core/observations.js';
import { mergeCatalogParts } from '../../src/core/core.js';
import { evaluateScaleBundle, normalizeDims } from '../../src/core/convert/scale-gate.js';
// computeModelSpan：量纲验收必须量**产物几何**（bbox），不能信脚本自报的 dimensions
// （后者来自计划层，曾出现「计划写 10x10x30、实际搭出 4x4x15」）。
import { computeModelSpan } from '../../src/core/photo-convert.js';
import { classifyPhotoPose, POSE_CRITICAL_KINDS, STRUCTURAL_CODES, DIFF_THRESHOLD, loadManifest, readJsonSafe, currentBindings, mechanismsDigestOf, existsFile, sha256Bytes, REPO_ROOT, listRuns, findEvidenceRun, tamperedEvidenceRuns, nowIso, LOOP_PROTOCOL, writeJsonAtomic, readRunPartF1, expectedPartF1Binding } from './protocol.mjs';

const isScoredKind = (p) => ['exterior', 'bottom', 'detail', 'manual'].includes(p?.kind);
const isClosed = (p) => !p?.state || p.state === 'closed';

/**
 * 整个照片集的机位结论。只有「参与打分、闭合、且决定整机姿态（exterior/bottom）」的照片
 * 全部 measured 才算通过；detail/manual 只登记不阻断（它们不定义模型姿态）。
 */
export function evaluatePose(photoSet) {
  const photos = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  const rows = photos.map(classifyPhotoPose);
  const critical = rows.filter((r) => POSE_CRITICAL_KINDS.includes(r.kind) && isClosed(r));
  const scored = critical;
  const unknown = rows.filter((r) => r.poseSource === 'unknown');
  const assumed = critical.filter((r) => r.poseSource !== 'measured');
  const measured = critical.filter((r) => r.poseSource === 'measured');
  const nonCriticalUncalibrated = rows.filter((r) => !POSE_CRITICAL_KINDS.includes(r.kind) && r.poseSource !== 'measured');
  return {
    state: !photos.length ? 'unknown' : critical.length && !assumed.length ? 'measured' : (assumed.length ? 'assumed' : 'unknown'),
    passed: photos.length > 0 && critical.length > 0 && assumed.length === 0,
    total: photos.length,
    scored: scored.length,
    measured: measured.length,
    assumed: assumed.map((r) => ({ id: r.id, file: r.file, missing: r.missing, note: r.poseSource === 'assumed' ? '缺 roll：photo-init 默认机位不算标定' : '缺 azimuth/elevation' })),
    unknown: unknown.map((r) => ({ id: r.id, file: r.file, missing: r.missing })),
    /** detail/manual 等不参与姿态门禁的照片（只登记，不构成「已标定」证据）。 */
    nonCritical: nonCriticalUncalibrated.map((r) => ({ id: r.id, kind: r.kind, poseSource: r.poseSource, missing: r.missing })),
    photos: rows,
  };
}

// ------------------------------------------------------------------ 门禁判定

/**
 * validate 结论：`errors === 0` **且** 6 个结构审计码计数全为 0 才算通过。
 * 其余 warning（如 `--assembly-audit` 的 insertion-blocked）进 advisories，不冒充结构通过/失败。
 */
export function evaluateValidate(result) {
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const countBy = {};
  for (const w of warnings) countBy[w?.code] = (countBy[w?.code] || 0) + 1;
  const structural = STRUCTURAL_CODES.map((code) => ({ code, count: countBy[code] || 0 }));
  const structuralTotal = structural.reduce((n, x) => n + x.count, 0);
  const advisories = warnings.filter((w) => !STRUCTURAL_CODES.includes(w?.code)).map((w) => ({ code: w.code, msg: String(w.msg ?? '').slice(0, 400) }));
  return {
    ok: Boolean(result?.ok) && errors.length === 0 && structuralTotal === 0,
    errors: errors.length,
    errorCodes: [...new Set(errors.map((e) => e?.code))],
    warnings: warnings.length,
    structural,
    structuralTotal,
    advisories,
    stats: result?.stats ?? null,
  };
}

/**
 * diff 结论：**双门槛**——`overall.score >= 0.6` 且 `structuralGate.passed === true`。
 * 同时登记「防真空」：非降级打分照片数必须 ≥ minValidPhotos，degraded 张数必须 ≤ maxDegraded。
 * 空视角集合（`scored === 0`）一律不通过——diff.js 自己会抛错，这里再守一层。
 *
 * 审查 B4：`photos` 里 `score==null`（照片缺失 / 读取失败）的行**不是**「降级」，而是「没有参与」。
 * 旧实现把它们从 `scored` 里滤掉就完全看不见，于是「4 张只读到 1 张」时 `nonDegraded=1` 反而
 * 更容易过。这里显式登记 `missingPhotoIds`，并在 `evaluation` 里给出 `validPhotoIds`（供
 * `evaluateExportGate` 与清单 `requiredPhotoIds` 对账）。
 */
export function evaluateDiff(report, { minValidPhotos = 1, maxDegraded = 0, threshold = DIFF_THRESHOLD } = {}) {
  const photos = Array.isArray(report?.photos) ? report.photos : [];
  const scored = photos.filter((r) => r && r.score != null);
  const unscored = photos.filter((r) => r && r.score == null);
  const degraded = scored.filter((r) => r.degraded === true).map((r) => r.id);
  const validPhotoIds = scored.filter((r) => r.degraded !== true).map((r) => r.id);
  const missingPhotoIds = unscored.map((r) => r.id);
  const nonDegraded = validPhotoIds.length;
  const score = report?.overall?.score ?? null;
  const gate = report?.structuralGate ?? null;
  const reasons = [];
  if (!scored.length) reasons.push('没有任何照片被打分（空集不得判通过）');
  if (missingPhotoIds.length) {
    reasons.push(`${missingPhotoIds.length} 张照片没有被打分（缺失/读取失败）：${missingPhotoIds.slice(0, 8).join(', ')}${missingPhotoIds.length > 8 ? ' …' : ''}`);
  }
  if (typeof score !== 'number' || !(score >= threshold)) reasons.push(`overall.score ${score} < ${threshold}`);
  if (!gate || gate.passed !== true) reasons.push('structuralGate.passed !== true');
  if (nonDegraded < minValidPhotos) reasons.push(`非降级照片 ${nonDegraded} < minValidPhotos ${minValidPhotos}`);
  if (degraded.length > maxDegraded) reasons.push(`降级照片 ${degraded.length} > maxDegraded ${maxDegraded}`);
  return {
    ok: reasons.length === 0,
    score: typeof score === 'number' ? score : null,
    threshold,
    gatePassed: gate?.passed === true,
    minPhotoScore: gate?.minPhotoScore ?? null,
    failedViews: Array.isArray(gate?.failedViews) ? gate.failedViews.map((v) => ({ id: v.id, score: v.score, reason: String(v.reason ?? '').slice(0, 300) })) : [],
    scoredPhotos: scored.length,
    nonDegraded,
    degraded,
    validPhotoIds,
    missingPhotoIds,
    minValidPhotos,
    maxDegraded,
    reportFile: report ? report.generatedAt ?? null : null,
    reasons,
  };
}

/**
 * 量纲/规模门禁（与 `evaluateDiff` 并列，专治「diff 通过但模型明显偏小」）。
 *
 * 为什么不能只靠 diff：`pairWith` 打分前会按掩膜**面积比**把渲染掩膜缩放
 * （`src/core/diff/attribution.js`），均匀偏小的模型缩放后轮廓几乎重合，
 * `overall.score` 照样过门槛。实测 `scaffold --dims 10x10x30` 回包 `dimensions 10x10x30`，
 * 脚本产物却只有 4×4×15，diff 仍高分——单靠 IoU 无法发现。
 *
 * 这里比的是**未归一化的绝对尺寸**：
 *   · `declared`（脚手架自己声明的 dims）—— 总是可得，用于揭发「声明与产物不符」；
 *   · `expected`（用户 `--expected-dims` 或参考模型实测尺寸）—— 有则更强。
 * 实现**直接委托** `evaluateScaleBundle`（`src/core/convert/scale-gate.js`），不重写阈值逻辑；
 * 早先这里自己拼一遍 `evaluateScaleGate`，CLI/基准各处再各拼一遍，口径就漂了。
 *
 * 语义：无任何可比的声明/期望时返回 `available:false` 且 `ok:true`（不阻断流程），
 * 但要明确标出「未执行量纲验收」，不得把 `available:false` 读成「已通过」。
 */
export function evaluateScale(options = {}) {
  return evaluateScaleBundle(options);
}

/**
 * 五值状态判定。优先级：机位 → 证据 → 验证失败 → 尺度失败 → 完成 → 待确认。
 * `exportGate` 由 `evaluateExportGate()` 产出（导出前置全齐才算 completed）。
 *
 * `scale` 是 `evaluateScale` 的组合结果。只有「有锚点（`available:true`）且不通过」才拦——
 * 没有锚点（`available:false`）时按「未执行量纲验收」放行流程，但绝不能被读成「尺度已核验」。
 */
export function deriveLoopState({ pose, evidence, validation, diff, scale = null, exportGate, corrections } = {}) {
  const reasons = [];
  if (pose && pose.passed !== true) {
    return { state: 'pose-unknown', reasons: ['机位未标定：photo-init 的默认 az=0 不算校准通过（缺 roll）'] };
  }
  const missing = Array.isArray(evidence?.missing) ? evidence.missing : [];
  if (missing.length) return { state: 'evidence-missing', reasons: missing };
  if (validation && validation.ok === false) {
    if (validation.errors > 0) reasons.push(`validate 有 ${validation.errors} 个 error`);
    if (validation.structuralTotal > 0) reasons.push(`结构审计码非零：${validation.structural.map((s) => `${s.code}=${s.count}`).filter((s) => !s.endsWith('=0')).join(',')}`);
    return { state: 'validation-failed', reasons };
  }
  if (diff && diff.ok === false) return { state: 'validation-failed', reasons: diff.reasons };
  // 尺度失败**复用** `validation-failed`，不新造 `scale-failed` 状态：`LOOP_STATES` 是五值冻结枚举
  // （`tools/photo-loop/protocol.mjs`，`test/photo-loop.test.mjs` 逐字断言），加第六值要同时改
  // protocol / viewer 文案映射 / 该断言三处，属于另一轮的状态语义变更。理由里点名「量纲验收」，
  // 调用方据此可以区分是哪一类失败。
  if (scale && scale.available === true && scale.ok === false) {
    return { state: 'validation-failed', reasons: [`量纲验收未通过：${(scale.reasons || []).join('；')}`] };
  }
  // 产品语义（本轮）：`completed` = 「可以当当前最终结果交付」。
  // 只要还有**未处理的 open/queued/running** 纠正，或「applied 但产出的模型不是当前版本」，
  // 就不能宣称 completed —— 那会把「用户提的意见还没落地」写成「全部完成」。
  // 注意不能用 `corrections.open`（那是原始 state 计数，applied 一直算 resolved）；要看派生的
  // `openUnresolved` / `staleApplied`。
  if (corrections) {
    const openUnresolved = Number(corrections.openUnresolved ?? 0);
    const staleApplied = Number(corrections.staleApplied ?? 0);
    const pending = [];
    if (openUnresolved) {
      const kinds = Array.isArray(corrections.unresolvedEffectiveStates) ? corrections.unresolvedEffectiveStates : [];
      pending.push(`还有 ${openUnresolved} 条未解决的纠正${kinds.length ? `（${kinds.join('/')}）` : ''}`);
    }
    if (staleApplied) pending.push(`有 ${staleApplied} 条纠正无法证明其修改仍在当前模型，需「确认仍在」或「继续处理」`);
    if (pending.length) {
      return { state: 'pending-confirmation', reasons: pending };
    }
  }
  if (exportGate && exportGate.passed === true) {
    return { state: 'completed', reasons: [] };
  }
  const pending = Array.isArray(exportGate?.reasons) && exportGate.reasons.length
    ? exportGate.reasons
    : ['尚未具备全部导出前置（需要 validate 通过 + diff 双门槛 + 机位已标定）'];
  return { state: 'pending-confirmation', reasons: pending };
}

// ------------------------------------------------------------------ 会话布局

/**
 * 解析会话目录布局。`workRoot` 是 `work/<sessionId>/` 的父目录（默认仓库根）；
 * 测试/验收可指向临时目录，从而不碰真实 `work/`。
 */
// ------------------------------------------------------------------ 导出前置

/**
 * 会话的**照片证据**（清单与磁盘对账、覆盖度、清单必打照片）。
 *
 * 抽成独立函数是为了让 `summarizeSession` 与 `stageExport` **用同一份证据**：
 * 审查 B1 的实测绕过正是「summarizeSession 传了 evidence、stageExport 没传」，于是只由 evidence
 * 才能揭示的缺失（清单 sha 漂移、必打照片未进入 diff 有效集合）在导出阶段被放过——4 张照片在盘但
 * 清单 sha 全错时 `runStage('export')` 仍然 ok 并写出三个文件。
 *
 * @returns {{evidence: object, requiredPhotoIds: string[]|null, manifest: object|null}}
 */
export function collectPhotoEvidence(ctx) {
  const manifest = loadManifest(ctx);
  const rawCheck = readJsonSafe(ctx.checkFile);
  // P0-2：check.json 必须能证明「这份结论是对当前清单/照片/模型算的」。
  // 旧实现直接采信裸 `complete`，磁盘上一份上一批留下的 {complete:true} 会永久放行。
  //
  // 分级（重要）：机位覆盖**主要**由清单 + 照片决定，`modelSha` 只影响「要不要拍机关照」。
  // 因此两者分开判：
  //   · manifestDigest / photoHash 不一致 → 覆盖结论作废（`stale`），计入 evidence.missing；
  //   · 只有 modelSha 不一致 → 覆盖结论仍可用于「外观机位是否齐」，但标 `model-stale` 并记 note：
  //     机关要求可能已变，需要重跑 inspect。**不**把它升级成「证据缺失」——那会让「换个模型」
  //     把整个会话打成 evidence-missing（实测：acceptance 的改模型步骤因此失败）。
  const bindingsNow = currentBindings(ctx);
  const mechanismsNow = mechanismsDigestOf(readJsonSafe(ctx.modelFile));
  let check = null;
  let checkBindingState = 'absent';
  if (rawCheck && typeof rawCheck === 'object') {
    const b = rawCheck._binding;
    if (b && typeof b === 'object') {
      const setMatches = b.manifestDigest === bindingsNow.manifestDigest
        && b.photoHash === bindingsNow.photoHash;
      const modelMatches = b.modelSha === bindingsNow.modelSha;
      // 复核阻断 2：机关集合变了就必须作废。旧实现只看 modelSha，模型新增 hinge/removable 后会走
      // `model-stale` 分支「外观仍有效」，于是「机关照一张没拍」也能 complete=true → formal=true。
      // 没有 mechanismsDigest 字段的历史 check 一律按「机关要求不可证明」处理（等重跑 inspect）。
      const mechanismsMatch = typeof b.mechanismsDigest === 'string' && b.mechanismsDigest === mechanismsNow;
      if (setMatches && modelMatches && mechanismsMatch) { check = rawCheck; checkBindingState = 'match'; }
      else if (setMatches && mechanismsMatch && !modelMatches) { check = rawCheck; checkBindingState = 'model-stale'; }
      else checkBindingState = 'stale';
    } else {
      checkBindingState = 'unbound';
    }
  }
  const evidence = {
    missing: [], notes: [], complete: check?.complete === true, coverage: null, drift: [],
    photoCountExpected: 0, photoCountPresent: 0,
    checkBinding: checkBindingState,
  };
  if (checkBindingState === 'model-stale') {
    // 只有「机关集合没变」才走这里（见上面 mechanismsMatch）。此时外观与机关要求都没变，
    // 只是模型别的部分改了，重跑 inspect 只为刷新 modelSha 绑定。
    evidence.notes.push('check-photos 结论对应的模型版本已变（机关集合未变）：外观与机关机位结论仍有效；重跑 inspect 可刷新绑定');
  } else if (rawCheck && checkBindingState !== 'match') {
    // 明说而不是静默：否则「机位覆盖不完整」的理由会让人误以为只是没拍，实际是结论过期。
    const why = checkBindingState === 'stale'
      ? 'check-photos 结论与当前清单/照片不一致（清单或照片已变），需重跑 inspect'
      : 'check-photos 结论没有输入绑定（历史文件或外部手写），不能作为本轮机位覆盖证据，需重跑 inspect';
    evidence.notes.push(why);
    evidence.missing.push(`机位覆盖证据不可用：${why}`);
  }
  if (!existsFile(ctx.modelFile)) evidence.missing.push('缺少会话模型 model.brick.json');
  if (!manifest || !manifest.photos.length) evidence.missing.push('缺少照片清单或清单为空');
  const missingFiles = (check?.missingFiles ?? []);
  if (missingFiles.length) evidence.missing.push(`照片文件缺失：${missingFiles.join(', ')}`);
  if (manifest) {
    evidence.photoCountExpected = manifest.photos.length;
    // 清单登记的 sha256 必须与照片目录实测一致，否则 diff 用的是「另一批照片」。
    //
    // P2-1：人工清单（`--photos`）按 CLI 与 schema 都不要求 sha256（仓库三份示例清单都没有）。
    // 旧实现要求每条都有 sha256 才计入 present，于是「6 张真实文件在盘」也报「照片缺失 6/6」，
    // 导出必被拦——与 CLI 文档冲突。这里改为：
    //   · 有 sha256 → 必须与磁盘一致（漂移即拦）；
    //   · 没有 sha256 → 按「文件存在 + 内容现算」计数，并记一条 note 说明该次判定用的是现算值。
    let computedOnly = 0;
    for (const p of manifest.photos) {
      if (!p.file) { evidence.missing.push(`清单条目缺少 file：${p.id ?? '(无 id)'}`); continue; }
      const abs = path.join(ctx.photosDir, p.file);
      if (!existsFile(abs)) { evidence.missing.push(`照片不存在：${p.file}`); continue; }
      evidence.photoCountPresent += 1;
      if (!p.sha256) { computedOnly += 1; continue; }
      const actual = sha256Bytes(fs.readFileSync(abs));
      if (actual !== p.sha256) evidence.drift.push({ id: p.id, file: p.file, manifest: p.sha256, actual });
    }
    if (computedOnly) {
      evidence.notes.push(`${computedOnly} 张照片的清单没有登记 sha256（人工清单）：本次按文件存在 + 内容现算，未做漂移比对；如需锁定版本请用 photo-init 重建清单`);
    }
    if (evidence.drift.length) evidence.missing.push(`照片哈希漂移 ${evidence.drift.length} 张（清单与磁盘不一致）`);
    if (!evidence.drift.length && evidence.photoCountPresent < evidence.photoCountExpected) {
      evidence.missing.push(`照片缺失 ${evidence.photoCountExpected - evidence.photoCountPresent}/${evidence.photoCountExpected} 张（清单登记与磁盘不一致）`);
    }
  }
  if (check) {
    evidence.coverage = {
      complete: check.complete === true,
      total: check.total ?? null,
      have: (check.have ?? []).length,
      missingSlots: (check.missing ?? []).map((m) => m.slot),
      warnings: (check.warnings ?? []).map((w) => w.code),
      // P0-1：不可用的 skipped（非白名单槽位 / 缺 reason）由 checkPhotos 记进 skip-invalid 警告，
      // 状态里单独暴露，便于页面/验收点名「是哪几条 skip 不成立」。
      invalidSkips: (check.warnings ?? []).filter((w) => w.code === 'skip-invalid').length,
    };
  }
  // 参与 diff 打分的照片 id（P0-3 反向副作用修复）：
  // diff 明确只打分 exterior/bottom/detail/manual 且已闭合的照片（src/core/diff.js:2661-2666），
  // 机关张开 / interior / module / layer 照片一律跳过。旧实现把「清单里所有 id」当 required，
  // 于是「真实齐备的 25 张 cottage 清单」必然因为机关照不在 validPhotoIds 里被拦——完整拍摄反而
  // 无法交付。这里只取 diff 真会打分的那一批；机关/内部/模块照片由 check-photos 的覆盖度单独管。
  const scoredKinds = new Set(['exterior', 'bottom', 'detail', 'manual']);
  const requiredPhotoIds = Array.isArray(manifest?.photos)
    ? manifest.photos
      .filter((p) => p && scoredKinds.has(p.kind ?? 'exterior') && (!p.state || p.state === 'closed'))
      .map((p) => p.id)
      .filter(Boolean)
    : null;
  return { evidence, requiredPhotoIds, manifest };
}

/**
 * 导出前置（全部必须为真）：机位已标定、模型存在且不是脚手架占位、**照片证据完整**、
 * validate 通过、diff 双门槛通过、且 validate/diff 的**证据 run 绑定在当前模型+照片版本上**。
 *
 * 审查 B4：旧实现完全不看 `evidence`，于是「清单 4 张、磁盘只剩 1 张」时：
 *   diff 只给 1 张打分（另 3 张 error 行被 `scored` 排除、不计入 nonDegraded）→
 *   `evaluateDiff` 默认 `minValidPhotos=1` 判 ok → `exportGate.passed=true` 照常导出。
 * 少照片反而更容易过，这是必须堵死的「把未识别照片当完成」。这里把照片完整性作为独立前置：
 *   · 缺照片 / 哈希漂移 / 清单为空 → 直接拒；
 *   · 清单登记的照片没有全部进入 diff 有效集合 → 拒。
 *
 * **不**把 `check-photos` 的 `complete` 当硬门槛：它衡量「14 个标准机位拍齐了没」，与
 * 「清单登记的 N 张是否都在」是两件事；GT 基准本身就是 4 张子集，用它会误挡基准回归。
 * 「正式交付必须 complete:true」由 `evaluateDeliveryGate` 单独表达（见下），两者互不替代。
 */
const _loopCatalogCache = new Map();
export function loadLoopCatalog(repoRoot = REPO_ROOT) {
  const key = path.resolve(repoRoot || REPO_ROOT);
  if (_loopCatalogCache.has(key)) return _loopCatalogCache.get(key);
  const curated = readJsonSafe(path.join(key, 'catalog/parts.json'));
  const ext = readJsonSafe(path.join(key, 'catalog/parts-ldraw.json'));
  const cat = {
    parts: ext?.parts && curated?.parts ? mergeCatalogParts(ext.parts, curated.parts) : (curated?.parts || {}),
    colors: curated?.colors || {},
  };
  _loopCatalogCache.set(key, cat);
  return cat;
}

/**
 * 当前模型版本的量纲验收证据：优先认**绑定在当前模型版本**的 validate run 写出的 `scale.json`。
 *
 * 旧模型上量出来的尺寸不能给当前模型作证，所以证据必须按 `findEvidenceRun(runs,'validate',bindings)`
 * 定位。另外 `--expected-dims` 换值时 validate run 可能被复用（参数没进 validate 的输入指纹），
 * 因此这里再核对一次「证据里的 expected 是否就是本次的锚点」。
 *
 * 不一致时不拿旧锚点的结论冒充：**按当前模型现算**一次（`computeModelSpan` + `evaluateScaleBundle`），
 * 并在结果里标 `source:'recomputed'`，让调用方知道这条结论不是来自 run 证据。
 *
 * @returns {{scale: object|null, reason?: string, source?: 'run'|'recomputed'}}
 */
export function readBoundScale(ctx, { runs = null, bindings = null, expectedDims = null } = {}) {
  const list = Array.isArray(runs) ? runs : listRuns(ctx.runsDir).runs;
  const bind = bindings || currentBindings(ctx);
  const want = normalizeDims(expectedDims);
  const label = (d) => (d ? `${d.xStuds}x${d.zStuds}x${d.yPlates}` : 'none');
  const run = findEvidenceRun(list, 'validate', bind);
  const recorded = run ? readJsonSafe(path.join(run.dir, 'scale.json')) : null;
  const scale = recorded?.scale ?? null;
  if (scale && label(normalizeDims(scale.expected)) === label(want)) return { scale, run, source: 'run' };

  // 证据缺失或锚点已变：按当前模型现算。没有锚点时 recompute 只会得到 `available:false`（未执行），
  // 这与「没量过」是同一件事，本来就该如实显示——但它要读整份模型算 bbox，代价不低，
  // 所以「没有锚点又没有存量证据」直接返回 null（结论同样是「未执行」），不做无谓的几何计算。
  const reason = !run ? 'no-validate-run' : (!scale ? 'no-scale-evidence' : `scale-anchor-changed:${label(normalizeDims(scale.expected))}→${label(want)}`);
  if (!want && !scale) return { scale: null, reason, source: 'recomputed' };
  try {
    const model = readJsonSafe(ctx.modelFile);
    if (!model) return { scale: null, reason, source: 'recomputed' };
    const span = computeModelSpan(model, loadLoopCatalog(ctx.repoRoot || REPO_ROOT));
    const built = { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
    return { scale: evaluateScaleBundle({ built, expected: expectedDims }), reason, source: 'recomputed' };
  } catch {
    return { scale: null, reason: `${reason};recompute-failed`, source: 'recomputed' };
  }
}

/**
 * 汇总观察清单防锚定检查（F18）：
 * 读取 `<sessionDir>/observations.json`、`loop/observations.json` 或 `ctx.opts.observations`，
 * 联动 diff 报告跑 `checkObservations` 以捕获 `obs-poisoned-evidence` / `obs-diff-model-mismatch`。
 */
/**
 * 当前模型版本的 **Part F1 证据**：只认绑定在当前模型（+照片/清单）版本上的 diagnose run。
 *
 * 为什么必须绑定：零件级 F1 是「这份产出相对真值模型」的量。拿旧模型的诊断结论给当前模型作证，
 * 等于用上一版的重建结果挡住（或放行）这一版导出。与 `readBoundScale` / `findEvidenceRun` 同口径。
 *
 * 语义（三态，不得合并）：
 *   · `partF1 === null`      → 没有**可用结论**（没跑 diagnose、没绑定真值、或旧记录没有该字段）；
 *   · `partF1.gate.ok === true/false` → 有结论，由 `evaluateExportGate` 决定是否放行；
 *   · `partF1.gate === null` → 只有观测值没有判定（异常输入），按「不可判」fail-closed。
 *
 * @returns {{partF1: object|null, runId: string|null, run: object|null, reason: string}}
 */
export function readBoundPartF1(ctx, { runs = null, bindings = null } = {}) {
  const list = Array.isArray(runs) ? runs : listRuns(ctx.runsDir).runs;
  const bind = bindings || currentBindings(ctx);
  // 本次**声明的**真值/上界绑定。诊断 run 的复用指纹不含它（门面冻结，不能改指纹），
  // 所以这里必须自己比对：记录里的 truth 与本次声明不一致 → 旧结论不得替新绑定作证。
  const expected = expectedPartF1Binding(ctx);
  let reason = 'no-diagnose-run';
  for (const r of list) {
    if (r.stage !== 'diagnose' || r.status !== 'ok') continue;
    if (!r.bindings) continue;
    if (bind.modelSha && r.bindings.modelSha !== bind.modelSha) continue;
    if (bind.photoHash && r.bindings.photoHash && r.bindings.photoHash !== bind.photoHash) continue;
    const raw = r?.summary?.diagnose?.partF1 ?? r?.summary?.partF1 ?? null;
    const partF1 = readRunPartF1(r);
    if (!partF1) { reason = 'part-f1-absent'; continue; }
    const recorded = raw?.binding && typeof raw.binding === 'object' ? raw.binding : null;
    if (expected && recorded) {
      const truthChanged = typeof recorded.truth === 'string' && recorded.truth && recorded.truth !== expected.truth;
      // `inline` 夹具无法按路径比对，不当过期（避免把“同一份夹具换成对象传入”误判）。
      const ceilingsChanged = Boolean(expected.ceilings && expected.ceilings !== 'inline')
        && typeof recorded.ceilings === 'string' && recorded.ceilings && recorded.ceilings !== 'inline'
        && recorded.ceilings !== expected.ceilings;
      if (truthChanged || ceilingsChanged) {
        reason = 'part-f1-binding-stale';
        continue;
      }
    }
    return { partF1, runId: r.runId, run: r, reason: 'ok' };
  }
  return { partF1: null, runId: null, run: null, reason };
}

export function collectObservationCheck(ctx, { diffRun = null, model = null, diffReport = null } = {}) {
  let obsSet = null;
  if (ctx?.opts?.observations && typeof ctx.opts.observations === 'object') {
    obsSet = ctx.opts.observations;
  } else {
    const candidates = [
      typeof ctx?.opts?.observations === 'string' ? path.resolve(ctx.repoRoot || REPO_ROOT, ctx.opts.observations) : null,
      ctx?.observationsFile || null,
      ctx?.loopDir ? path.join(ctx.loopDir, 'observations.json') : null,
    ].filter(Boolean);
    for (const f of candidates) {
      const parsed = readJsonSafe(f);
      if (parsed && typeof parsed === 'object') { obsSet = parsed; break; }
    }
  }
  if (!obsSet) return null;
  const targetModel = model || (ctx?.modelFile ? readJsonSafe(ctx.modelFile) : null);
  if (!targetModel) return null;
  const report = diffReport || (ctx?.opts?.diffReport && typeof ctx.opts.diffReport === 'object' ? ctx.opts.diffReport : null)
    || (diffRun?.dir ? readJsonSafe(path.join(diffRun.dir, 'diff', 'report.json')) : null);
  const cat = loadLoopCatalog(ctx?.repoRoot || REPO_ROOT);
  return checkObservations(obsSet, targetModel, cat, report ? { diffReport: report } : {});
}

export function evaluateExportGate({
  pose, modelPresent, reconstruction, validateRun, diffRun, validation, diff, bindings,
  evidence = null, requiredPhotoIds = null, observationCheck = null, scale = null, partF1 = null,
}) {
  const reasons = [];
  if (!modelPresent) reasons.push('缺少会话模型（模型由智能体写入，CLI 不代劳）');
  if (reconstruction === 'scaffold-placeholder') reasons.push('当前模型是脚手架占位骨架（reconstruction=scaffold-placeholder），不能作为验收产物导出');
  if (!pose || pose.passed !== true) reasons.push('机位未标定（缺 roll 的默认机位不算校准）');
  // 照片完整性（B4）：清单登记的每一张照片都必须真实存在并参与打分，缺一张就不能把结论当
  // 「全部照片都对过」。
  if (evidence) {
    const missing = Array.isArray(evidence.missing) ? evidence.missing : [];
    if (missing.length) reasons.push(`照片证据不完整：${missing.join('；')}`);
    const expected = Number(evidence.photoCountExpected ?? 0);
    const present = Number(evidence.photoCountPresent ?? 0);
    if (expected > 0 && present < expected) reasons.push(`照片实际只有 ${present}/${expected} 张`);
  }
  // 清单声明的必打照片必须真的出现在 diff 的有效集合里（防止「只对了一张就通过」）。
  // `validPhotoIds` 是「有分数且未降级」的 id；`missingPhotoIds` 是「完全没被打分」的 id——
  // 后者即使 diff 的总分很高也必须拦（B4 的反例正是 3/4 照片没参与）。
  if (Array.isArray(requiredPhotoIds) && requiredPhotoIds.length && diff) {
    const valid = Array.isArray(diff.validPhotoIds) ? diff.validPhotoIds : null;
    const lack = valid ? requiredPhotoIds.filter((id) => !valid.includes(id)) : [];
    if (lack.length) reasons.push(`diff 有效照片缺 ${lack.join(', ')}（清单登记 ${requiredPhotoIds.length} 张）`);
    const unscored = Array.isArray(diff.missingPhotoIds) ? diff.missingPhotoIds.filter((id) => requiredPhotoIds.includes(id)) : [];
    if (unscored.length) reasons.push(`diff 未打分照片 ${unscored.join(', ')}`);
  }
  if (!validateRun) reasons.push(`没有与当前版本绑定的 validate 证据（modelSha=${String(bindings?.modelSha).slice(0, 12)}）`);
  else if (!validation) reasons.push('validate 证据文件缺失或不可解析（run.json 说 ok 不算证据）');
  else if (validation.ok !== true) reasons.push('validate 未通过（有 error 或结构审计码非零）');
  if (!diffRun) reasons.push(`没有与当前版本绑定的 diff 证据（modelSha=${String(bindings?.modelSha).slice(0, 12)} / photoHash=${String(bindings?.photoHash).slice(0, 12)}）`);
  else if (!diff) reasons.push('diff 证据文件缺失或不可解析（run.json 说 ok 不算证据）');
  else if (diff.ok !== true) reasons.push(`diff 未达双门槛：${(diff.reasons || []).join('；')}`);
  if (observationCheck && Array.isArray(observationCheck.errors)) {
    const poisoned = observationCheck.errors.filter((e) => e?.code === 'obs-poisoned-evidence' || e?.code === 'obs-diff-model-mismatch');
    for (const err of poisoned) reasons.push(`观察清单证据阻断 [${err.code}]：${err.msg}`);
  }
  // 量纲验收（绝对尺度）：diff 的面积归一掩盖不了「整体偏小」，所以它是独立前置。
  // 只有「有锚点且不通过」才拦；无锚点（available:false）按未执行处理，不冒充通过也不阻断。
  if (scale?.available === true && scale.ok === false) {
    reasons.push(`尺度验收未通过：${(scale.reasons || []).join('；')}`);
  }
  // 零件级还原（Part F1，Track B / B2.5）：轮廓/双门槛全绿也可能「零件全错」（计划 §2.2 的靶心）。
  //
  // 三条语义：
  //   1) 未传 / `null` → **不参与判定**，旧行为逐字不变（没有真值绑定的会话不应被零件门禁挡）；
  //   2) 传了且 `ok === true` → 放行（只登记 `checks`，不编理由）；
  //   3) 传了但 `ok` 不是 `true`（含 `false` 与缺失）→ **fail-closed 拒导出**。
  //      理由里必须同时出现 `part-f1-low`（机器可匹配的固定标记）与具体原因码
  //      （`part-only-low` / `part-color-low` / `conn-low` / `regression` / `ceiling-missing`），
  //      否则人工只能看到“低于门槛”而不知道是哪一维。
  const pf = normalizePartF1Input(partF1);
  const partF1Check = {
    present: pf !== null,
    ok: pf ? (typeof pf.ok === 'boolean' ? pf.ok : null) : null,
    code: pf ? pf.code : null,
    reasons: pf ? pf.reasons : [],
    required: pf ? pf.required : null,
    observed: pf ? pf.observed : null,
  };
  if (pf && pf.ok !== true) {
    const code = pf.code ?? 'unverified';
    const detail = pf.reasons.length ? `：${pf.reasons.join('；')}` : '：没有可读的原因（报告缺少 reasons）';
    reasons.push(`零件级还原低于门槛 [part-f1-low] 原因码 ${code}${detail}`);
  }
  return {
    passed: reasons.length === 0,
    reasons,
    validateRunId: validateRun?.runId ?? null,
    diffRunId: diffRun?.runId ?? null,
    ...(scale ? { scale: { available: scale.available === true, ok: scale.ok === true, reasons: scale.reasons || [] } } : {}),
    // 机器审计面：逐项判定结论（不以 `reasons` 的字符串为唯一真相）。
    checks: { partF1: partF1Check },
  };
}

/**
 * 导出前置的 `partF1` 入参归一：兼容三种写法
 *   · 门禁 verdict 直传：`{ ok, code, reasons }`；
 *   · 带观测值的包裹：`{ partOnlyF1, partColorF1, connF1, gate: { ok, code, reasons } }`（`stageDiagnose` 的产物）；
 *   · `null` / `undefined` / 空对象：返回 null（不参与判定）。
 * `ok` 缺失时保留 `null`（不填 `true`），由调用方 fail-closed。
 */
function normalizePartF1Input(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const gate = input.gate && typeof input.gate === 'object' && !Array.isArray(input.gate) ? input.gate : input;
  const hasOk = typeof gate.ok === 'boolean';
  const hasCode = typeof gate.code === 'string' && gate.code;
  const observed = input.observed && typeof input.observed === 'object' ? input.observed : input;
  const pickNum = (k) => (typeof observed?.[k] === 'number' && Number.isFinite(observed[k]) ? observed[k] : null);
  const observedOut = { partOnlyF1: pickNum('partOnlyF1'), partColorF1: pickNum('partColorF1'), connF1: pickNum('connF1') };
  const reasons = Array.isArray(gate.reasons) ? gate.reasons.map((r) => String(r)) : [];
  const required = gate.required && typeof gate.required === 'object' ? { ...gate.required } : null;
  // 既没有判定也没有原因时什么都不归：避免「空对象」被当“未通过”误挡。
  if (!hasOk && !hasCode && !reasons.length) {
    const anyObserved = Object.values(observedOut).some((v) => v !== null);
    if (!anyObserved) return null;
  }
  return {
    ok: hasOk ? gate.ok : null,
    code: hasCode ? gate.code : null,
    reasons,
    required,
    observed: observedOut,
  };
}

/**
 * **正式交付**门槛（与 `evaluateExportGate` 分工）：
 *   · `evaluateExportGate` 决定「能不能产出文件」——它服务于基准回归、草稿预览、调试迭代；
 *   · `evaluateDeliveryGate` 决定「这些文件能不能当正式交付」——普通照片重建必须
 *     `check-photos.complete === true`（AGENTS.md 的机位完整性前置）**且** exportGate 全过。
 *
 * 为什么必须分开（产品完整性决策）：
 *   GT 基准样本只有 4 张照片（14 个标准机位里的 4 个），`complete:false` 是**已知的不完整回归样本**。
 *   若把 complete 塞进 exportGate，基准自身的验收会被误挡；若只留 exportGate，普通会话会拿
 *   「拍了 3 张」冒充正式交付。所以：基准/草稿允许产出，但必须显式标成**非正式交付**。
 *
 * 实现刻意**不**为 GT4 硬编码豁免（不看 model id / session id / 清单文件名），判据只有
 * 「check-photos 是否齐」这一个布尔事实，避免制造「换个文件名就绕过」的口子。
 *
 * @returns {{formal:boolean, reasons:string[], complete:boolean|null, exportGatePassed:boolean}}
 */
export function evaluateDeliveryGate({ exportGate, evidence, corrections = null, observationCheck = null }) {
  const reasons = [];
  const exportGatePassed = exportGate?.passed === true;
  if (!exportGatePassed) {
    for (const r of exportGate?.reasons ?? []) reasons.push(r);
  }
  if (observationCheck && Array.isArray(observationCheck.errors)) {
    const poisoned = observationCheck.errors.filter((e) => e?.code === 'obs-poisoned-evidence' || e?.code === 'obs-diff-model-mismatch');
    for (const err of poisoned) {
      const msg = `观察清单证据阻断 [${err.code}]：${err.msg}`;
      if (!reasons.includes(msg)) reasons.push(msg);
    }
  }
  // 产品语义（本轮）：正式交付要求「当前模型版本上的纠正都已结算」。
  //   · 有未处理的 open/queued/running 纠正 → 不是最终交付；
  //   · 有 applied 但 modelShaAfter ≠ 当前 sha（模型已换版）→ 那条修改不在当前模型里，
  //     也不能算已解决。
  // 历史 state 保持 append-only 不改写；这里只影响「能不能宣称正式交付」。
  if (corrections) {
    const openUnresolved = Number(corrections.openUnresolved ?? 0);
    const staleApplied = Number(corrections.staleApplied ?? 0);
    if (openUnresolved) {
      const kinds = Array.isArray(corrections.unresolvedEffectiveStates) ? corrections.unresolvedEffectiveStates : [];
      reasons.push(`还有 ${openUnresolved} 条纠正未解决${kinds.length ? `（${kinds.join('/')}）` : ''}：不能作为当前最终交付`);
    }
    if (staleApplied) reasons.push(`有 ${staleApplied} 条纠正无法证明其修改仍在当前模型：请在页面上「确认仍在」或「继续处理」`);
  }
  const complete = evidence?.complete === true ? true : (evidence?.coverage?.complete === true ? true : null);
  // 只有「明确 false」或「完全没有 check-photos 结论」才拦；complete===true 才放行。
  if (complete !== true) {
    const slots = Array.isArray(evidence?.coverage?.missingSlots) ? evidence.coverage.missingSlots : [];
    reasons.push(
      `机位覆盖不完整（check-photos.complete !== true${slots.length ? `，缺 ${slots.slice(0, 6).join(', ')}${slots.length > 6 ? ' …' : ''}` : ''}）：`
      + '这是草稿/回归样本，不能作为普通照片重建的正式交付',
    );
  }
  return {
    formal: reasons.length === 0,
    reasons,
    complete: complete === true,
    exportGatePassed,
  };
}

/**
 * 清掉 `exports/` 下**由导出命令生成**的旧文件（viewer.html / booklet.pdf / model.mpd）。
 *
 * 为什么必须清：产物文件本身不带版本，页面上「当前版本」的判定只能靠登记的 artifact。
 * 一旦模型换版（gate 变 false），`exports/` 里上一版的 viewer.html 仍留在磁盘上、路径不变，
 * 人工或脚本直接按路径取文件就会把旧结论当当前结果。被拦的导出不产出新文件，也不留旧文件。
 * 不需要清整个目录（里面可能有用户自己放的文件），只删本模块会写的三个固定名字。
 */
// ------------------------------------------------------------------ 状态汇总

/**
 * 汇总会话的五值状态并写 `status.json`（服务端会读它显示 stage / modelStale）。
 * 这个函数**只**根据磁盘证据判定，不接受调用方声称的「通过了」。
 */
export function summarizeSession(ctx, { stage = null, extra = {} } = {}) {
  const { runs, corrupt } = listRuns(ctx.runsDir);
  const bindings = currentBindings(ctx);
  const photoEvidence = collectPhotoEvidence(ctx);
  const { evidence, requiredPhotoIds, manifest } = photoEvidence;
  const pose = manifest ? evaluatePose(manifest) : { passed: false, state: 'unknown', total: 0, scored: 0, measured: 0, assumed: [], unknown: [], photos: [] };

  const validateRun = findEvidenceRun(runs, 'validate', bindings);
  const diffRun = findEvidenceRun(runs, 'diff', bindings);
  // 审查 B7：成功的 revise 会写回模型，`bindings.modelSha` 立刻变成新 sha，永远匹配不上。
  // 正确语义是「这条 revise 的**改后** sha 等于当前模型 sha」（它产出的就是当前模型），
  // 或者它已经在模型之后又跑过一轮（此时它不再是当前结论）。
  const reviseRun = findLatestRevisionRun(runs, bindings);
  const validation = validateRun ? readJsonSafe(path.join(validateRun.dir, 'validate.json'))?.evaluation ?? null : null;
  const diff = diffRun ? readJsonSafe(path.join(diffRun.dir, 'diff.summary.json'))?.evaluation ?? null : null;
  // 量纲验收只认**绑定在当前模型版本**上的 scale.json：旧模型上量出来的尺寸不能拿来给当前模型作证。
  // 锚点（`--expected-dims`）变过时同样作废——否则「换个真值」会继续拿上一轮尺度的结论。
  const scaleEvidence = readBoundScale(ctx, { runs, bindings, expectedDims: ctx?.opts?.expectedDims ?? null });
  const scale = scaleEvidence.scale;
  const tampered = tamperedEvidenceRuns(runs);
  const reconstruction = latestReconstruction(runs, { bindings });
  const observationCheck = collectObservationCheck(ctx, { diffRun });
  // 零件级还原证据（Track B / B2.5）：只认绑定在当前模型版本上的 diagnose run。
  // 找不到就是 null（「没有零件级结论」），不得读成 0 或通过。
  const partF1Evidence = readBoundPartF1(ctx, { runs, bindings });
  const gate = evaluateExportGate({
    pose, modelPresent: existsFile(ctx.modelFile), reconstruction, validateRun, diffRun,
    validation: validation || null, diff: diff || null, bindings,
    evidence,
    requiredPhotoIds,
    observationCheck,
    scale,
    partF1: partF1Evidence.partF1,
  });
  // 交付判定独立于导出判定：complete:true 才算普通照片重建的**正式交付**。
  // GT 基准样本只有 4 张（14 个机位里的 4 个），因此它永远 nonFormal——这是刻意保留的
  // 「基准可跑 / 正式交付被拒」双结论，不能靠文件名或 model id 豁免。
  // 纠正的派生有效性必须在 gate 与 loopState 之前算出来（两者都要用）。
  const corrections = summarizeCorrections(ctx, runs);
  const delivery = evaluateDeliveryGate({ exportGate: gate, evidence, corrections, observationCheck });
  const derived = deriveLoopState({
    pose, evidence, validation: validation || null, diff: diff || null, scale, exportGate: gate, corrections,
  });

  const reviseSummary = reviseRun?.summary?.revise || null;

  // 优化状态（S10）：与 loopState 分开暴露——「停止优化」不等于「正式交付」。
  // 只读 `optimize/optimize-run.json`（该文件只在 runOptimize 结束时原子写入）。
  const optimize = readOptimizationSummary(ctx);

  const status = {
    schemaVersion: '2',          // 与 docs/development-photo-loop-plan.md §4.2(b) 的 status.json v2 对齐
    writtenBy: 'photo-loop',
    writtenAt: nowIso(),
    stage: stage || latestStage(runs),
    loopProtocol: LOOP_PROTOCOL,
    loopState: derived.state,
    loopReasons: derived.reasons,
    preset: ctx.opts?.preset || 'full-orbit',
    tier: ctx.opts?.preset || 'full-orbit',
    bom: ctx.opts?.bom || null,
    pose: { state: pose.state, passed: pose.passed, measured: pose.measured, scored: pose.scored, assumed: pose.assumed, unknown: pose.unknown, photos: pose.photos },
    evidence,
    validate: validateRun ? { runId: validateRun.runId, at: validateRun.endedAt, ...validation } : null,
    diff: diffRun ? { runId: diffRun.runId, at: diffRun.endedAt, ...diff } : null,
    // 量纲验收摘要（来自绑定的 validate run 的 scale.json）：
    // `available:false` 要如实显示成「未执行量纲验收」，不能被读成「尺度已核验」。
    scale,
    // 零件级还原摘要（Track B / B2.5）：`{ partOnlyF1, partColorF1, connF1, gate }` 或 `null`。
    // 旧 status.json 没有该字段，读取方必须把缺字段当 null（见 `protocol.normalizePartF1`）。
    // 这里是**当前模型版本**的诊断结论；旧模型的 F1 不得给新版模型作证（readBoundPartF1 按 bindings 过滤）。
    partF1: partF1Evidence.partF1,
    partF1RunId: partF1Evidence.runId,
    // 为什么没有结论（`no-diagnose-run` / `part-f1-absent` / `part-f1-binding-stale` / `ok`）。
    // `part-f1-binding-stale` 特别要写明：换了真值/上界但没重跑 diagnose 时，旧结论被拒用。
    partF1Reason: partF1Evidence.reason,
    // 审查 B7：把 receipts / unresolved 也带进状态，页面不必去翻 run.json。
    revise: reviseRun ? {
      runId: reviseRun.runId, at: reviseRun.endedAt, ...(reviseSummary || {}),
      receipts: reviseSummary?.receipts ?? [],
      unresolved: reviseSummary?.unresolved ?? [],
    } : null,
    exportGate: gate,
    // 优化状态（S10）：页面据此显示轮次/预算/最优版本/采纳与淘汰原因。
    // 注意 `optimize.status` 属于**优化**，与 delivery/loopState 是两套语义。
    optimize,
    // 正式交付判定（complete:true 且 exportGate 全过且纠正已结算）。草稿/基准样本必须如实显示
    // nonFormal，不能把「文件产出了」当「可交付」。页面与 HTTP 都应读这个字段而不是自己推断。
    delivery,
    reconstruction,
    corrections,
    observationCheck,
    // 审查 B5：证据被改写时明说，不静默丢掉。
    evidenceTampered: tampered,
    runs: runs.slice(0, 12).map((r) => ({ runId: r.runId, stage: r.stage, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt, inputDigest: r.inputDigest, error: r.error?.code ?? null })),
    runsCorrupt: corrupt.length,
    model: { file: 'model.brick.json', sha256: bindings.modelSha, versionN: bindings.modelN, present: bindings.modelPresent },
    photos: {
      count: manifest?.photos.length ?? 0,
      manifestSha256: manifest ? sha256Bytes(Buffer.from(JSON.stringify(manifest), 'utf8')) : null,
      photoHash: bindings.photoHash,
      photoCount: bindings.photoCount,
      poseState: pose.state,
    },
    artifacts: extra.artifacts ?? latestArtifacts(runs),
    nextActions: nextActionsFor(derived.state, { pose, evidence, validation, diff, gate, scale, partF1: partF1Evidence }),
  };
  writeJsonAtomic(ctx.statusFile, status);
  return status;
}

function latestStage(runs) {
  return runs.length ? runs[0].stage : null;
}

/**
 * 当前模型的「重建来源」标记（审查 F7 / B3）。
 *
 * 语义必须是**单调且与当前模型绑定**的：`scaffold-placeholder` 只在「某次 adopted 的脚手架
 * 仍然是当前模型」时成立。旧实现取最新一条 scaffold run 的 `adopted`，于是
 *   · 之后又跑一次未采纳的 scaffold → 占位标记被抹掉，占位模型被当实物导出（B3 绕过）；
 *   · 采纳后用户用真实重建覆盖模型 → 占位标记永久残留，completed 会话被永久压回（B3 误挡）。
 *
 * 现在按 `bindings.modelSha` 判定：
 *   1. 找所有 adopted 的 scaffold run（`summary.adopted===true`，或旧记录的 `params.adoptScaffold`）；
 *   2. 其中 `bindings.modelSha === 当前模型 sha` 的最近一条 → 当前模型就是该脚手架（占位）；
 *   3. 若存在 adopted run 但其后模型已变（`bindings.modelSha !== 当前 sha`）→ 模型已被真实内容
 *      覆盖，不再标记占位（但 `scaffoldHistory` 会记录「曾经采纳过」供审计）。
 */
function latestReconstruction(runs, { bindings = null } = {}) {
  const adoptedRuns = runs.filter((r) => {
    if (r.stage !== 'scaffold' || r.status !== 'ok') return false;
    return r.summary?.adopted === true
      || (r.summary?.adopted === undefined && r.params?.adoptScaffold === true);
  });
  if (!adoptedRuns.length) return null;
  const currentSha = bindings?.modelSha ?? null;
  if (!currentSha) return 'scaffold-placeholder';       // 没有模型 sha：无法证明已被覆盖，保守判占位
  const stillPlaceholder = adoptedRuns.some((r) => r.bindings?.modelSha === currentSha);
  return stillPlaceholder ? 'scaffold-placeholder' : null;
}

/**
 * 最近一次成功 revise run（审查 B7）。语义：
 *   · `changed > 0` 的 revise 会写回模型，所以它的 **改后** sha 与模型 sha 的关系要从 summary 取；
 *   · `changed === 0` 的 revise 不改模型，与 `bindings.modelSha` 相同即为当前结论。
 * 两者都不是「当前结论」时返回 null（不让旧结论冒充）。
 */
export function findLatestRevisionRun(runs, bindings) {
  const currentSha = bindings?.modelSha ?? null;
  for (const r of runs) {
    if (r.stage !== 'revise' || r.status !== 'ok') continue;
    const before = r.bindings?.modelSha ?? null;
    const changed = Number(r.summary?.revise?.changed ?? 0);
    if (changed > 0) {
      // 改后模型 sha：优先用 run 记录里现算的模型绑定；没有就退回「revise.json 的 after stateHash」不可比，
      // 只能认为「这条 revise 的产物就是当前模型」——用 run 时间与后续写者判定。
      const afterSha = r.summary?.revise?.modelShaAfter ?? r.bindings?.modelShaAfter ?? null;
      if (afterSha && currentSha && afterSha === currentSha) return r;
      if (!afterSha) {
        // 旧记录没有 modelShaAfter：只有当它是**最新**的 runs[0] 或其后没有模型写者时才算当前。
        const idx = runs.indexOf(r);
        const newerModelWriter = runs.slice(0, idx).some((x) => x.stage === 'revise' || x.stage === 'scaffold');
        if (!newerModelWriter) return r;
      }
      continue;
    }
    if (before && currentSha && before === currentSha) return r;
  }
  return null;
}

function latestArtifacts(runs) {
  const ex = runs.find((r) => r.stage === 'export' && r.status === 'ok');
  return ex?.summary?.artifacts ?? [];
}

/**
 * 读优化结论（`<sessionDir>/optimize/optimize-run.json`）并压成页面可用的摘要。
 *
 * 刻意**不**把 `optimize.status` 混进 `loopState`：`converged` 只表示「本次预算内没有再改善的候选」，
 * 不表示原物已逐件恢复、也不等于 `delivery.formal`。两者必须分开显示。
 */
export function readOptimizationSummary(ctx) {
  const file = path.join(ctx.sessionDir, 'optimize', 'optimize-run.json');
  const raw = readJsonSafe(file);
  if (!raw || typeof raw !== 'object') return null;
  const rounds = Array.isArray(raw.rounds) ? raw.rounds : [];
  const receipts = Array.isArray(raw.receipts) ? raw.receipts : [];
  return {
    status: typeof raw.status === 'string' ? raw.status : null,
    stopReason: raw.stopReason ?? null,
    stopDetail: raw.stopDetail ?? null,
    objective: raw.objective ?? null,
    used: raw.used ?? null,
    budget: raw.budget ?? null,
    baseline: raw.baseline ?? null,
    best: raw.best ? { modelSha: raw.best.modelSha ?? null, overall: raw.best.evaluation?.overall ?? null } : null,
    // 采纳/淘汰原因：页面显示「为什么这一版被留下/被丢弃」的最小信息集。
    decisions: rounds.flatMap((r) => (Array.isArray(r.candidates) ? r.candidates : []).map((c) => ({
      round: r.round, candidateId: c.candidateId, rule: c.rule,
      decision: c.decision, codes: c.codes ?? [], reasons: c.reasons ?? [], deltas: c.deltas ?? null,
    }))),
    accepted: receipts.filter((r) => r.decision === 'accepted').map((r) => ({
      candidateId: r.candidateId, candidateModelSha: r.candidateModelSha, committedModelSha: r.committedModelSha,
      rule: r.rule, overall: null, at: r.createdAt ?? null,
    })),
    rejectedCount: rounds.reduce((n, r) => n + (Number(r.rejected) || 0), 0),
    file: 'optimize/optimize-run.json',
    writtenAt: raw.writtenAt ?? null,
  };
}

/** 逐行读 ndjson（坏行丢弃，不猜内容）。纠正/处理结果两个 append-only 文件共用。 */function readNdjsonRows(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n')
      .filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

/** 会话里的纠正行（corrections.ndjson 的合并视图；含 correctionKey / idempotencyKey / partId）。 */
export function readCorrectionRows(ctx) {
  return readNdjsonRows(ctx.correctionFile);
}

/**
 * 纠正的**当前有效性**（产品语义，本轮新增）。
 *
 * 背景：`corrections.resolution.ndjson` 是 append-only 的历史记录，`applied` 是「当时那一版模型
 * 上已应用」。模型再改一次之后：
 *   · 历史不应被改写（不把 applied 变回 open）——审计需要原始事实；
 *   · 但它**不能算当前已解决**：用户看到的模型已不含那条修改。
 *
 * 因此这里派生两个字段（不改写 `state`）：
 *   · `effectiveState`：`applied` 且 `resolution.modelShaAfter !== 当前 modelSha` → `'stale'`；
 *     其余沿用原 `state`（open/queued/running/rejected/needs-photo/wontfix）。
 *   · `effectiveHandled`：只有「当前仍然有效」的终态才算 true；`stale` 一律 false。
 *
 * 同时统计 `openUnresolved`（当前仍有未处理纠正）与 `staleApplied`，供 loop 状态与交付门禁使用：
 * **有未处理 open 纠正，或当前模型版本未结算的纠正 → 不得宣称 completed / delivery.formal=true。**
 */
export function summarizeCorrections(ctx, runs) {
  // 只统计「本会话文件里真实存在」的纠正；resolutions 只认 append-only 文件里的行。
  // 派生规则与 session-store 共用 `src/core/correction-effectiveness.js` 的同一实现
  // （复核阻断 4：两侧各写一份会让非法 status / 字段名 / needs-photo 口径漂移）。
  const rows = readCorrectionRows(ctx);
  const resolutions = readNdjsonRows(ctx.resolutionFile);
  const bindingsNow = currentBindings(ctx);
  const currentSha = bindingsNow.modelSha ?? null;
  const active = runs.filter((r) => r.stage === 'revise' && r.status === 'ok');
  const byKey = new Map();
  const byIdem = new Map();
  for (const r of resolutions) {
    if (typeof r?.correctionKey !== 'string') continue;
    byKey.set(r.correctionKey, r);
    if (typeof r.idempotencyKey === 'string') byIdem.set(r.idempotencyKey, r);
  }
  const inherited = resolveInheritedFlags(resolutions, currentSha);
  const items = rows.map((row) => {
    const key = typeof row.correctionKey === 'string' ? row.correctionKey : null;
    const idem = typeof row.idempotencyKey === 'string' ? row.idempotencyKey : null;
    const res = (key ? byKey.get(key) : null) || (idem ? byIdem.get(idem) : null) || null;
    const eff = deriveCorrectionEffectiveness(row, res, {
      currentModelSha: currentSha,
      inherited: key ? inherited.get(key) === true : false,
    });
    return {
      correctionKey: key, idempotencyKey: idem,
      state: eff.state,
      effectiveState: eff.effectiveState,
      effectiveHandled: eff.effectiveHandled,
      staleApplied: eff.staleApplied,
      invalidResolution: eff.invalidResolution,
      resolution: res,
    };
  });
  const resolvedKeys = new Set(resolutions.map((r) => r?.correctionKey).filter(Boolean));
  return {
    total: rows.length,
    resolved: rows.filter((r) => resolvedKeys.has(r.correctionKey) || resolvedKeys.has(r.idempotencyKey)).length,
    open: rows.filter((r) => !resolvedKeys.has(r.correctionKey) && !resolvedKeys.has(r.idempotencyKey)).length,
    // —— 派生（不改写历史 state；字段名与 store 的 summary 完全一致）——
    ...summarizeEffectiveness(items),
    items,
    reviseRuns: active.length,
    lastReceipts: active[0]?.summary?.revise?.receipts ?? [],
  };
}

function nextActionsFor(state, { pose, evidence, validation, diff, gate, scale = null, partF1 = null }) {
  const actions = [];
  if (state === 'pose-unknown') {
    actions.push('补齐机位：对每张 exterior 照片填 roll，或跑 photo-loop inspect --calibrate（真实 calibratePhoto 标定）');
    if (pose?.assumed?.length) actions.push(`缺 roll 的照片：${pose.assumed.map((a) => a.id).join(', ')}`);
  }
  if (state === 'evidence-missing') {
    for (const m of evidence?.missing ?? []) actions.push(`补证据：${m}`);
    actions.push('确认照片已上传到会话 photos/ 且清单 sha256 与之匹配（--init 可重建清单）');
  }
  if (state === 'validation-failed') {
    if (validation && validation.ok === false) actions.push('按 validate 的 error/结构码修模型后重跑 validate');
    if (diff && diff.ok === false) actions.push('按 diff/report.json 的逐视角分数迭代模型，再重跑 diff');
    // 量纲验收（绝对尺度）失败：这不是「再跑一次」能解决的，必须补锚或改尺寸。
    // 无锚点（available:false）时**不**给这条动作——「没量过」不是缺陷，只是未执行。
    if (scale?.available === true && scale.ok === false) {
      actions.push('量纲验收未通过：补齐真实尺寸锚（--expected-dims 或清单对象的 expectedDims / 同框 1×2 标尺照），再按 scale.reasons 的逐轴误差调整模型');
    }
  }
  if (state === 'pending-confirmation') {
    for (const r of gate?.reasons ?? []) actions.push(`待办：${r}`);
    // 零件级结论缺失/过期时给出具体原因，不只给「待确认」：
    //   · binding-stale → 换了真值/上界但命中旧诊断复用，必须 `--force` 重跑 diagnose；
    //   · absent / no-run → 还没跑过带真值绑定的 diagnose。
    if (partF1 && partF1.reason === 'part-f1-binding-stale') {
      actions.push('零件级证据与本次声明的真值/上界不一致（diagnose 命中了旧 run 复用）：请带 --force 重跑 diagnose，再重跑 export');
    } else if (partF1 && (partF1.reason === 'part-f1-absent' || partF1.reason === 'no-diagnose-run') && partF1.partF1 === null) {
      actions.push('没有当前模型版本的零件级（Part F1）结论：跑 diagnose（带 --truth/--ceilings 真值绑定）后再 export');
    }
    actions.push('跑 validate → diagnose --render → diff，全部通过后 export');
  }
  if (state === 'completed') actions.push('可导出：photo-loop <session> export（或经任务 API 跑 photo-export，产物按任务版本登记）');
  return actions;
}

