/**
 * @fileoverview photo-loop 七个核心阶段实现（inspect / scaffold / validate / diagnose / diff / revise / export）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { stableHash } from '../../src/core/session-store.js';
import { checkPhotoTier } from '../../src/core/photo-tiers.js';
import { ensureDir, loadManifest, existsFile, relPosix, cliLog, parseCliJson, writeJsonAtomic, nowIso, readJsonSafe, manifestDigestOf, currentBindings, mechanismsDigestOf, listRuns, findEvidenceRun, sha256Bytes, REPO_ROOT, readRunPartF1, expectedPartF1Binding } from './protocol.mjs';
import { evaluatePose, evaluateValidate, evaluateDiff, evaluateScale, loadLoopCatalog, readCorrectionRows, summarizeSession, collectPhotoEvidence, collectObservationCheck, evaluateExportGate, summarizeCorrections, evaluateDeliveryGate, readBoundScale, readBoundPartF1 } from './gates.mjs';
// 零件级门禁（Track B / B2.5）：`evaluateAgainstGroundTruth` 是逐件评测的唯一实现，
// 不在这里重算零件身份/连接图 F1；上界与门槛判定全部委托 `tools/part-f1-gate.mjs`。
import { evaluateAgainstGroundTruth, loadDefaultCatalog } from '../eval-gt.mjs';
import { evaluatePartF1Gate, pickCeilingEntry } from '../part-f1-gate.mjs';
// computeModelSpan：量纲验收必须量**产物几何**（bbox），不能信脚本自报的 dimensions
// （后者来自计划层，曾出现「计划写 10x10x30、实际搭出 4x4x15」）。
import { computeModelSpan } from '../../src/core/photo-convert.js';

/**
 * `inspect`：扫描照片、机位判定、check-photos 覆盖检查。
 * 可选 `--init`：用 `photo-init` 从照片目录重建清单；可选 `--calibrate`：对缺 roll 的 exterior
 * 照片跑**真实** `calibratePhoto` 并把 best.roll 写回清单（不是猜数）。
 */
export async function stageInspect(ctx, { runId, dir }) {
  ensureDir(ctx.loopDir);
  const commands = [];
  const notes = [];
  let manifest = loadManifest(ctx);

  const hasPhotos = existsFile(ctx.manifestFile);
  if (!hasPhotos) {
    const entries = (() => { try { return fs.readdirSync(ctx.photosDir); } catch { return []; } })()
      .filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
    if (!entries.length) {
      return { status: 'blocked', code: 'no-photos', message: `会话目录里没有照片：${relPosix(ctx.repoRoot, ctx.photosDir)}；请先上传或用 --photo-dir 指定`, commands, outputs: [] };
    }
    if (!ctx.opts.init) {
      return { status: 'blocked', code: 'manifest-missing', message: '没有 photos.json：请加 --init 由 photo-init 生成，或 --photos 指定人工清单（人工清单必须带 roll）', commands, outputs: [] };
    }
  }

  if (ctx.opts.init || !manifest) {
    // 护栏：`--init` 会调 photo-init 重扫目录并**整份重写**清单，而 photo-init 不知道
    // 机位与 sha256（它只写 az=0 / el=0、无 roll）。对一份已经人工标定过的清单来说，
    // 这等于静默销毁最宝贵的输入——实测踩过：对 examples/lantern.photos.gt.json
    // 跑一次 `inspect --init`，4 张实测机位（az 225/45/135、roll 270/180）全部被抹成 0/null，
    // 而工具只说"机位未标定"，不提是自己刚清掉的。
    //
    // 因此：已有清单且其中有任何一张带 roll（= 已标定）时，拒绝覆盖，
    // 并要求显式 `--force-reinit` 才允许重扫。宁可让调用方多写一个旗标，
    // 也不能让他们在不知情的情况下丢掉机位。
    if (manifest && ctx.opts.init && !ctx.opts.forceReinit) {
      const measured = (manifest.photos || []).filter((p) => Number.isFinite(p.roll));
      if (measured.length) {
        return {
          status: 'blocked',
          code: 'manifest-would-lose-pose',
          message: `拒绝用 --init 覆盖已有清单：其中 ${measured.length}/${manifest.photos.length} 张带实测 roll`
            + `（${measured.slice(0, 4).map((p) => p.id).join(', ')}${measured.length > 4 ? ' …' : ''}）。`
            + 'photo-init 不知道机位与 sha256，覆盖后这些标注会全部丢失。'
            + '确实要重扫请加 --force-reinit（会丢掉 roll/sha256/subject）。',
          commands,
          outputs: [],
        };
      }
    }
    const r = await ctx.runner('photo-init', { dir: ctx.photosDir, out: ctx.manifestFile }, { cwd: ctx.repoRoot, logFile: cliLog(ctx, dir, 'photo-init', commands.length) });
    commands.push({ name: 'photo-init', exitCode: r.exitCode, ms: r.ms });
    if (r.exitCode !== 0) {
      const parsed = (() => { try { return parseCliJson(r.stdout); } catch { return null; } })();
      return { status: 'failed', code: 'photo-init-failed', message: parsed?.error || r.stderr.slice(-800) || 'photo-init 失败', commands, outputs: [] };
    }
    manifest = loadManifest(ctx);
    notes.push('清单由 photo-init 生成：不含 roll，机位一律按 assumed 处理，需 --calibrate 或人工填写');
  }
  if (!manifest) {
    return { status: 'blocked', code: 'manifest-unreadable', message: `照片清单无法解析：${ctx.manifestFile}`, commands, outputs: [] };
  }

  // 可选真实标定：只对「缺 roll 且参与打分」的照片跑 calibratePhoto。
  if (ctx.opts.calibrate) {
    const poseBefore = evaluatePose(manifest);
    const targets = poseBefore.photos.filter((p) => p.kind !== 'manual' && p.poseSource !== 'measured'
      && Number.isFinite(p.azimuth) && Number.isFinite(p.elevation));
    const limit = Number.isFinite(ctx.opts.maxCalibrations) ? ctx.opts.maxCalibrations : 8;
    const calibrated = [];
    for (const p of targets.slice(0, limit)) {
      if (typeof ctx.calibrate !== 'function') {
        notes.push('未提供 calibrate 实现：跳过真实标定（机位保持 assumed）');
        break;
      }
      const abs = path.join(ctx.photosDir, p.file || '');
      if (!existsFile(abs)) continue;
      const res = await ctx.calibrate({ photo: p, file: abs, dir: ctx.photosDir });
      const best = res?.best;
      if (!best || !Number.isFinite(best.roll)) { notes.push(`${p.id}：标定未返回 best.roll，保持 assumed`); continue; }
      const target = manifest.photos.find((x) => x.id === p.id);
      if (!target) continue;
      target.azimuth = best.az;
      target.elevation = best.el;
      target.roll = best.roll;
      target.poseSource = 'calibrated';
      target.calibration = {
        iou: best.iou ?? null, azDelta: Number.isFinite(p.azimuth) ? Math.abs(((best.az - p.azimuth) % 360 + 360) % 360) : null,
        previous: { azimuth: p.azimuth, elevation: p.elevation },
      };
      calibrated.push({ id: p.id, az: best.az, el: best.el, roll: best.roll });
    }
    if (calibrated.length) {
      writeJsonAtomic(ctx.manifestFile, { ...manifest, photos: manifest.photos.map((x) => {
        const hit = calibrated.find((c) => c.id === x.id);
        return hit ? { ...x, azimuth: hit.az, elevation: hit.el, roll: hit.roll, poseSource: 'calibrated' } : x;
      }) });
      manifest = loadManifest(ctx);
      notes.push(`真实标定 ${calibrated.length} 张（calibratePhoto.best.roll 写回清单）`);
    }
  }

  const pose = evaluatePose(manifest);
  writeJsonAtomic(ctx.poseFile, { generatedAt: nowIso(), manifest: relPosix(ctx.repoRoot, ctx.manifestFile), pose });

  // check-photos：覆盖度与缺文件（有 --dir 时 CLI 会标 _missingFile 并补 width/height）
  // 传当前模型：机关照片要求（open/interior/module）由模型里的 mechanisms 决定（P0-3）。
  const cr = await ctx.runner('check-photos', {
    photos: ctx.manifestFile,
    dir: ctx.photosDir,
    model: existsFile(ctx.modelFile) ? ctx.modelFile : null,
    preset: ctx.opts?.preset && ctx.opts.preset !== 'full-orbit' ? ctx.opts.preset : null,
    bom: ctx.opts?.bom || null,
  }, { cwd: ctx.repoRoot, logFile: cliLog(ctx, dir, 'check-photos', commands.length) });
  commands.push({ name: 'check-photos', exitCode: cr.exitCode, ms: cr.ms });
  let check = null;
  try { check = parseCliJson(cr.stdout); } catch { check = null; }

  let tierResult = null;
  const tierPreset = ctx.opts?.preset;
  if (tierPreset && tierPreset !== 'full-orbit') {
    tierResult = checkPhotoTier(manifest, ctx.photosDir, {
      preset: tierPreset,
      bom: ctx.opts?.bom || null,
    });
    if (tierResult) {
      notes.push(`分层预设 ${tierPreset} 判定：${tierResult.ok ? '已达标' : '未达标'}（缺 ${tierResult.missingSlots.length} 槽位）`);
    }
  }

  if (check) {
    if (tierResult) {
      check.complete = tierResult.ok;
      check.missing = tierResult.missingSlots;
      check.tier = tierResult;
    }
    // P0-2：把「这份结论是对哪份清单/哪批照片/哪个模型算的」写进 check.json。
    // 旧实现只存裸结论，磁盘上一份「上一批 14 机位齐备」留下的 {complete:true} 会在清单只剩
    // 4 张时继续被当成本轮结论（实测让 GT4 直接 formal=true 并写出正式交付）。
    const modelForBinding = readJsonSafe(ctx.modelFile);
    const checkBinding = {
      manifestDigest: manifestDigestOf(manifest, ctx.photosDir),
      photoHash: currentBindings(ctx).photoHash,
      modelSha: currentBindings(ctx).modelSha,
      tier: tierPreset || 'full-orbit',
      // 复核阻断 2：机关清单决定「要拍哪些 open/interior/module 照片」。只绑 modelSha 不够——
      // 模型内容变了但恰好没改机关时不该作废（那会把正常换版打成 evidence-missing）；
      // 而机关集合变了必须作废（否则新增 hinge/removable 后旧的 complete:true 仍放行正式交付）。
      mechanismsDigest: mechanismsDigestOf(modelForBinding),
      generatedAt: nowIso(),
    };
    writeJsonAtomic(ctx.checkFile, { ...check, _binding: checkBinding });
  }

  const missingFiles = check?.missingFiles ?? [];
  const coverage = {
    complete: tierResult ? tierResult.ok : check?.complete === true,
    total: check?.total ?? manifest.photos.length,
    have: (check?.have ?? []).length,
    missingSlots: tierResult ? tierResult.missingSlots.map((m) => (typeof m === 'string' ? m : m.slot)) : (check?.missing ?? []).map((m) => m.slot),
    warnings: [
      ...(check?.warnings ?? []).map((w) => ({ code: w.code, msg: String(w.msg ?? '').slice(0, 300) })),
      ...(tierResult ? tierResult.warnings.map((w) => ({ code: w.code, msg: String(w.msg ?? '').slice(0, 300) })) : []),
    ],
    tier: tierResult || null,
  };

  const outputs = [
    { path: relPosix(ctx.repoRoot, ctx.manifestFile), bytes: fs.statSync(ctx.manifestFile).size },
    { path: relPosix(ctx.repoRoot, ctx.poseFile), bytes: fs.statSync(ctx.poseFile).size },
    ...(check ? [{ path: relPosix(ctx.repoRoot, ctx.checkFile), bytes: fs.statSync(ctx.checkFile).size }] : []),
  ];
  return {
    status: 'ok',
    commands,
    outputs,
    pose,
    coverage,
    notes,
    // inspect 只描述现状；「机位未知」是整体状态判定（deriveLoopState）的事，不在阶段里伪造通过。
    message: pose.passed ? `机位已标定（${pose.measured}/${pose.scored} 张 measured）` : `机位未标定：${pose.assumed.length} 张缺 roll（photo-init 默认 az=0 不算校准）`,
  };
}

/** `scaffold`：生成脚手架并执行；产物默认只落 `loop/`，`--adopt-scaffold` 才写会话模型。 */
export async function stageScaffold(ctx, { runId, dir }) {
  const manifest = loadManifest(ctx);
  if (!manifest) return { status: 'blocked', code: 'manifest-missing', message: '没有 photos.json，无法生成脚手架', commands: [], outputs: [] };
  const commands = [];
  const modelArg = ctx.opts.scaffoldRefModel && existsFile(ctx.opts.scaffoldRefModel) ? ctx.opts.scaffoldRefModel : null;
  const sc = await ctx.runner('scaffold', {
    photos: ctx.manifestFile, dir: ctx.photosDir, model: modelArg,
    script: ctx.scaffoldScript, modelOut: ctx.scaffoldModel,
    // 任务参数 → 固定命令表 → CLI：三入口共用同一套推断与同一组默认值
    ...(ctx.opts.archetype ? { archetype: String(ctx.opts.archetype) } : {}),
    ...(ctx.opts.dimsBase ? { dimsBase: String(ctx.opts.dimsBase) } : {}),
    ...(ctx.opts.dims ? { dims: String(ctx.opts.dims) } : {}),
    ...(ctx.opts.aspectXY != null ? { aspectXY: ctx.opts.aspectXY } : {}),
    ...(ctx.opts.whiteRescue ? { whiteRescue: true } : {}),
  }, { cwd: ctx.repoRoot, timeoutMs: 180000, logFile: cliLog(ctx, dir, 'scaffold', commands.length) });
  commands.push({ name: 'scaffold', exitCode: sc.exitCode, ms: sc.ms });
  if (sc.exitCode !== 0) {
    let msg = sc.stderr.slice(-800);
    try { msg = parseCliJson(sc.stdout)?.error || msg; } catch { /* keep stderr */ }
    return { status: 'failed', code: 'scaffold-failed', message: msg || 'scaffold 失败', commands, outputs: [] };
  }
  const check = await ctx.runner('node-check', { script: ctx.scaffoldScript }, { cwd: ctx.repoRoot, logFile: cliLog(ctx, dir, 'node-check', commands.length) });
  commands.push({ name: 'node-check', exitCode: check.exitCode, ms: check.ms });
  if (check.exitCode !== 0) return { status: 'failed', code: 'scaffold-syntax', message: check.stderr.slice(-800), commands, outputs: [] };

  // 生成的脚本按 import.meta.url 反查仓库根（找不到 catalog/parts.json 就抛中文错误）。
  // 会话目录可能在仓库外（测试/验收的临时 root），因此显式给 BRICKKIT_ROOT——这是脚本
  // 文档化的兜底入口，不是绕过检查。
  const run = await ctx.runner('node-script', { script: ctx.scaffoldScript, argv: ['--model-out', ctx.scaffoldModel] }, {
    cwd: ctx.repoRoot,
    timeoutMs: 180000,
    logFile: cliLog(ctx, dir, 'node-script', commands.length),
    env: { ...process.env, BRICKKIT_ROOT: ctx.repoRoot },
  });
  commands.push({ name: 'node-script', exitCode: run.exitCode, ms: run.ms });
  if (run.exitCode !== 0) return { status: 'failed', code: 'scaffold-run-failed', message: run.stderr.slice(-800), commands, outputs: [] };

  const built = readJsonSafe(ctx.scaffoldModel);
  const outputs = [
    { path: relPosix(ctx.repoRoot, ctx.scaffoldScript), bytes: fs.statSync(ctx.scaffoldScript).size },
    { path: relPosix(ctx.repoRoot, ctx.scaffoldModel), bytes: fs.statSync(ctx.scaffoldModel).size },
  ];

  // ---- 量纲验收（绝对值，不经过 IoU 面积归一）----
  // 对比对象二选一或二者均用：
  //   declared —— CLI 回包的 `dimensions`（脚手架自己声称要搭多少格）；
  //   expected —— `--expected-dims`（调用方已知的真实尺寸，比声明值更强）。
  // 产物尺寸一律取**模型几何 bbox**（computeModelSpan），不采信脚本自报的 dimensions：
  // 旧实现里计划写 10x10x30、实际搭出 4x4x15，就是靠“自报值”掩盖过去的。
  const cliJson = (() => { try { return parseCliJson(sc.stdout); } catch { return null; } })();
  const declaredDims = cliJson?.dimensions ?? null;
  let builtDims = null;
  if (built && Array.isArray(built.parts)) {
    try {
      const span = computeModelSpan(built, loadLoopCatalog(ctx.repoRoot));
      builtDims = { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
    } catch { builtDims = null; }
  }
  const expectedDims = ctx.opts.expectedDims && typeof ctx.opts.expectedDims === 'object' ? ctx.opts.expectedDims : null;
  const scale = evaluateScale({ built: builtDims, declared: declaredDims, expected: expectedDims });
  writeJsonAtomic(path.join(dir, 'scaffold.scale.json'), {
    generatedAt: nowIso(),
    declared: declaredDims,
    built: builtDims,
    expected: expectedDims,
    visualHull: cliJson?.visualHull ?? null,
    baseline: cliJson?.baseline ?? null,
    scale,
  });
  outputs.push({ path: relPosix(ctx.repoRoot, path.join(dir, 'scaffold.scale.json')), bytes: fs.statSync(path.join(dir, 'scaffold.scale.json')).size });
  if (!scale.ok) {
    return {
      status: 'failed',
      code: 'scale-mismatch',
      message: `量纲验收未通过（产物 ${builtDims ? `${builtDims.xStuds}×${builtDims.zStuds}×${builtDims.yPlates}` : '无法测量'}）：${scale.reasons.join('；')}`,
      commands,
      outputs,
      scale,
    };
  }

  // 脚手架是「占位骨架」：默认**不**写会话模型，避免把 CLI 脚手架冒充实物重建结论。
  let adopted = false;
  if (ctx.opts.adoptScaffold) {
    ensureDir(path.dirname(ctx.modelFile));
    fs.copyFileSync(ctx.scaffoldModel, ctx.modelFile);
    adopted = true;
  }
  return {
    status: 'ok',
    commands,
    outputs,
    reconstruction: 'scaffold-placeholder',
    adopted,
    scale,
    parts: Array.isArray(built?.parts) ? built.parts.length : null,
    message: adopted
      ? '脚手架已写入会话模型，但它是占位骨架（reconstruction=scaffold-placeholder），导出阶段会拒绝把它当验收产物'
      : '脚手架已生成在 loop/ 下，未写入会话模型（需要 --adopt-scaffold；且它只是占位骨架）',
  };
}

/**
 * `validate`：0 error + 6 个结构码全 0 才算结构达标。
 *
 * 同一阶段顺带做**量纲验收**（`scale.json`）：validate 通过只说明「模型自洽」，
 * 不说明「尺寸对」——`pairWith` 的面积归一让均匀偏小的模型照样能过 diff。因此只要调用方
 * 给了 `--expected-dims`，这里就用**模型几何 bbox**（`computeModelSpan`）对一次绝对尺寸；
 * 没给锚点时如实记 `available:false`（未执行），不冒充通过，也不阻断结构结论。
 */
export async function stageValidate(ctx, { runId, dir }) {
  if (!existsFile(ctx.modelFile)) {
    return { status: 'blocked', code: 'model-missing', message: `会话里没有模型：${relPosix(ctx.repoRoot, ctx.modelFile)}（模型由智能体/Harness 写入，CLI 不代劳）`, commands: [], outputs: [] };
  }
  const commands = [];
  const photos = existsFile(ctx.manifestFile) ? ctx.manifestFile : null;
  const r = await ctx.runner('validate', { model: ctx.modelFile, photos }, { cwd: ctx.repoRoot, timeoutMs: 180000, logFile: cliLog(ctx, dir, 'validate', commands.length) });
  commands.push({ name: 'validate', exitCode: r.exitCode, ms: r.ms });
  let result = null;
  let parseError = null;
  try { result = parseCliJson(r.stdout); } catch (err) { parseError = err.message; }
  if (!result) {
    return { status: 'failed', code: 'validate-output', message: `validate 输出无法解析：${parseError || r.stderr.slice(-500)}`, commands, outputs: [] };
  }
  const evaluation = evaluateValidate(result);
  const outFile = path.join(dir, 'validate.json');
  writeJsonAtomic(outFile, { generatedAt: nowIso(), exitCode: r.exitCode, evaluation, raw: result });

  // ---- 量纲验收（绝对尺度）----
  // 产物尺寸一律取**模型几何 bbox**，不采信脚本自报的 dimensions（历史缺陷正是「计划写 10x10x30、
  // 实际搭出 4x4x15」靠自报值掩盖）。锚点只有 `--expected-dims`；无锚点时 available:false。
  const builtDims = (() => {
    try {
      const model = readJsonSafe(ctx.modelFile);
      if (!model) return null;
      const span = computeModelSpan(model, loadLoopCatalog(ctx.repoRoot));
      return { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
    } catch { return null; }
  })();
  const expectedDims = ctx.opts.expectedDims && typeof ctx.opts.expectedDims === 'object' ? ctx.opts.expectedDims : null;
  const scale = evaluateScale({ built: builtDims, expected: expectedDims });
  const scaleFile = path.join(dir, 'scale.json');
  writeJsonAtomic(scaleFile, { generatedAt: nowIso(), modelSha: currentBindings(ctx).modelSha, built: builtDims, expected: expectedDims, scale });

  const outputs = [
    { path: relPosix(ctx.repoRoot, outFile), bytes: fs.statSync(outFile).size },
    { path: relPosix(ctx.repoRoot, scaleFile), bytes: fs.statSync(scaleFile).size },
  ];
  if (scale.available === true && scale.ok === false) {
    return {
      status: 'failed',
      code: 'scale-mismatch',
      message: `量纲验收未通过（产物 ${builtDims ? `${builtDims.xStuds}×${builtDims.zStuds}×${builtDims.yPlates}` : '无法测量'}）：${scale.reasons.join('；')}`,
      commands,
      outputs,
      evaluation,
      scale,
    };
  }
  return {
    status: 'ok',
    commands,
    outputs,
    evaluation,
    scale,
    message: (evaluation.ok
      ? `结构校验通过（0 error，6 个结构码全 0；建议项 ${evaluation.advisories.length} 条）`
      : `结构校验未通过（error ${evaluation.errors}，结构码合计 ${evaluation.structuralTotal}）`)
      + (scale.available === true
        ? '；量纲验收通过'
        : '；量纲验收未执行（无 --expected-dims 锚点，不等于通过）'),
  };
}

/**
 * 解析 Part F1 的**真值绑定**（Track B / B2.5）。
 *
 * 绑定只能由调用方显式提供（opts / 上下文 / 会话夹具），**没有仓库级默认真值**：
 * 自动挑一个仓库样例当真值，等于把“任意会话都对 benchmark 真值打分”，结论毫无意义。
 *
 * 支持来源（按优先级）：
 *   · 真值模型：`opts.truth` / `opts.gt` / `opts.truthModel` / `opts.gtModel` / `opts.partF1Truth` / `ctx.truthFile`；
 *   · 上界夹具：`opts.ceilings` / `opts.partF1Ceilings` / `ctx.ceilings` / `<sessionDir>/loop/part-f1-ceilings.json`
 *     （可为路径或已解析对象）；
 *   · 可选：`opts.partF1Model`（夹具里按模型键匹配）、`opts.partF1Floors` / `opts.partF1Ratios` /
 *     `opts.partF1Previous` / `opts.partF1RegressionTolerance`。
 *
 * @returns {null|{truth:string, truthFile:string|null, fixture:object|null, ceilings:string|null, model:string|null, error:string|null}}
 *   `null` 表示**没有真值绑定**（调用方必须写 `partF1: null`，不得冒充 0 或通过）。
 */
export function resolvePartF1Binding(ctx) {
  // 路径归一与「当前声明的绑定」口径统一由 `protocol.expectedPartF1Binding` 实现，
  // 这样 diagnose 阶段写入的 `binding` 与导出门禁读回时的比较口径完全一致。
  const expected = expectedPartF1Binding(ctx);
  if (!expected) return null;
  let fixture = null;
  let error = null;
  if (expected.ceilings && expected.ceilings !== 'inline') {
    fixture = readJsonSafe(path.resolve(ctx.repoRoot || REPO_ROOT, expected.ceilings));
    if (!fixture) error = `上界夹具无法解析：${expected.ceilings}（按 ceiling-missing 处理）`;
  } else if (expected.ceilings === 'inline') {
    fixture = inlineCeilingsOf(ctx);
  }
  return {
    truth: expected.truth,
    truthFile: expected.truthFile,
    fixture,
    ceilings: expected.ceilings,
    model: expected.model,
    error,
  };
}

/** 取 `opts.ceilings` / `opts.partF1Ceilings` / `ctx.ceilings` / `opts.partF1.ceilings` 里已解析的对象。 */
function inlineCeilingsOf(ctx) {
  const opts = ctx?.opts ?? {};
  const nested = opts.partF1 && typeof opts.partF1 === 'object' && !Array.isArray(opts.partF1) ? opts.partF1 : {};
  for (const v of [opts.ceilings, opts.partF1Ceilings, nested.ceilings, ctx?.ceilings]) {
    if (v && typeof v === 'object') return v;
  }
  return null;
}

/**
 * 取「上一版模型」的 Part F1 观测量（用于 `regression` 失败码）。
 *
 * 只认**绑定在不同 modelSha** 上的成功 diagnose run：同模型重跑不是“上次”，拿它比永远 0 落差。
 * 没有历史时返回 null（回归项不参与判定，绝不用 0 占位）。
 */
export function previousPartF1(ctx, { runs = null, modelSha = null } = {}) {
  const explicit = ctx?.opts?.partF1Previous;
  if (explicit && typeof explicit === 'object') return explicit;
  const list = Array.isArray(runs) ? runs : listRuns(ctx.runsDir).runs;
  let best = null;
  for (const r of list) {
    if (r.stage !== 'diagnose' || r.status !== 'ok') continue;
    const sha = r.bindings?.modelSha ?? null;
    if (!sha || (modelSha && sha === modelSha)) continue;
    const prev = readRunPartF1(r);
    if (!prev) continue;
    if (!best || String(r.startedAt || '') > String(best.startedAt || '')) {
      best = { partOnlyF1: prev.partOnlyF1, partColorF1: prev.partColorF1, connF1: prev.connF1, modelSha: sha, startedAt: r.startedAt ?? null, runId: r.runId };
    }
  }
  return best;
}

/**
 * 计算零件级指标与门禁（diagnose 阶段用）。
 *
 * 语义（与“轮廓双门槛”平行，不互相替代）：
 *   · 无真值绑定 → 返回 `null`，调用方写 `partF1: null`（**不得**写 0，也不得写 `ok: true`）；
 *   · 有真值缺上界 → `evaluatePartF1Gate` 如实返回 `ok:false, code:'ceiling-missing'`（fail-closed）；
 *   · 真值文件不可读 → `gtReport = null`，`evaluatePartF1Gate` 按“观测值缺失”判 `part-only-low`，
 *     并在 `binding.error` 里说明原因（fail-closed，不静默当成“没绑定”放过）。
 *
 * 目录口径：默认用 `loadDefaultCatalog()`（与 `tools/eval-gt.mjs` CLI、`part-reach-ceiling.mjs` 同一份
 * 合并目录 + minifig 内腔校正）。上界夹具就是用它标定的，换一份目录会让 F1 与门槛不可比。
 */
export function evaluatePartF1ForSession(ctx) {
  const binding = resolvePartF1Binding(ctx);
  if (!binding) return null;
  const model = readJsonSafe(ctx.modelFile);
  const truthModel = readJsonSafe(binding.truthFile);
  const errors = [binding.error].filter(Boolean);
  if (!truthModel) errors.push(`真值模型无法解析：${binding.truth}`);
  let gtReport = null;
  if (model && truthModel) {
    try {
      const cat = ctx.partF1Catalog || loadDefaultCatalog();
      gtReport = evaluateAgainstGroundTruth(model, truthModel, cat, {});
    } catch (err) {
      errors.push(`evaluateAgainstGroundTruth 失败：${String(err?.message || err)}`);
      gtReport = null;
    }
  } else if (!model) {
    errors.push('会话模型缺失：无法与真值对比');
  }
  const entry = binding.fixture ? pickCeilingEntry(binding.fixture, { model: binding.model, truthPath: binding.truthFile }) : null;
  const verdict = evaluatePartF1Gate({
    gtReport,
    ceilings: entry,
    floors: ctx?.opts?.partF1Floors ?? null,
    ratios: ctx?.opts?.partF1Ratios ?? null,
    previous: previousPartF1(ctx, { modelSha: currentBindings(ctx).modelSha }),
    regressionTolerance: Number.isFinite(ctx?.opts?.partF1RegressionTolerance) ? ctx.opts.partF1RegressionTolerance : 0,
  });
  return {
    partOnlyF1: verdict.observed.partOnlyF1,
    partColorF1: verdict.observed.partColorF1,
    connF1: verdict.observed.connF1,
    gate: { ok: verdict.ok, code: verdict.code, reasons: verdict.reasons, required: verdict.required },
    // 旁挂审计面：观测值 + 门槛 + 绑定来源（夹具是否匹配到条目、真值是否可读）。
    observed: verdict.observed,
    binding: {
      truth: binding.truth,
      truthReadable: Boolean(truthModel),
      ceilings: binding.ceilings,
      ceilingsMatched: Boolean(entry),
      ceilingsTier: entry?.tier ?? null,
      model: binding.model,
      ...(errors.length ? { errors } : {}),
    },
    measuredAt: nowIso(),
  };
}

/** `diagnose`：默认 no-render（快）；`--render` 才带层厚口径（revise 的前提）。 */
export async function stageDiagnose(ctx, { runId, dir }) {
  if (!existsFile(ctx.modelFile)) return { status: 'blocked', code: 'model-missing', message: '没有模型，无法诊断', commands: [], outputs: [] };
  const manifest = loadManifest(ctx);
  if (!manifest) return { status: 'blocked', code: 'manifest-missing', message: '没有 photos.json，无法诊断', commands: [], outputs: [] };
  const commands = [];
  const outFile = path.join(dir, 'diagnose.json');
  const render = ctx.opts.render === true;
  const r = await ctx.runner('convert-diagnose', {
    model: ctx.modelFile, photos: ctx.manifestFile, dir: ctx.photosDir, out: outFile, render,
  }, { cwd: ctx.repoRoot, timeoutMs: 600000, logFile: cliLog(ctx, dir, 'convert-diagnose', commands.length) });
  commands.push({ name: 'convert-diagnose', exitCode: r.exitCode, ms: r.ms });
  if (r.exitCode !== 0) {
    let msg = r.stderr.slice(-800);
    try { msg = parseCliJson(r.stdout)?.error || msg; } catch { /* keep stderr */ }
    return { status: 'failed', code: 'diagnose-failed', message: msg || 'convert-diagnose 失败', commands, outputs: [] };
  }
  const diag = readJsonSafe(outFile);
  if (!diag) return { status: 'failed', code: 'diagnose-output', message: `诊断产物无法解析：${outFile}`, commands, outputs: [] };
  const profile = Array.isArray(diag.layerProfile?.profile) ? diag.layerProfile.profile : [];
  const renderMode = profile.some((b) => Number(b.modelMeanRelWidth) > 0);
  // ---- 零件级还原（Part F1，Track B / B2.5）----
  // 轮廓/双门槛全绿也可能“零件全错”（计划 §2.2）；这里把逐件 F1 与门禁结论写进诊断产物与 run 摘要。
  // 没有真值绑定时 `partF1` **必须是 null**——不得写 0（会被读成“已测且为0”），也不得写 `ok:true`。
  const partF1 = evaluatePartF1ForSession(ctx);
  const partF1Line = partF1 === null
    ? '；零件级（Part F1）未评测（无真值绑定，partF1=null，不等于通过）'
    : (partF1.gate.ok
      ? `；零件级门禁通过（Part-only ${partF1.partOnlyF1} / Part+Color ${partF1.partColorF1} / Conn ${partF1.connF1}）`
      : `；零件级门禁未通过 [part-f1-low] ${partF1.gate.code}（${partF1.gate.reasons.join('；')}）`);
  const summary = {
    generatedAt: nowIso(),
    renderMode,
    renderFlag: render,
    prescriptions: Array.isArray(diag.prescriptions) ? diag.prescriptions.length : 0,
    positiveThickness: (diag.prescriptions || []).filter((p) => Number(p.thicknessMismatch) > 0).length,
    negativeThickness: (diag.prescriptions || []).filter((p) => Number(p.thicknessMismatch) < 0).length,
    orthoHoleCenter: diag.orthoHole?.center?.present === true,
    seam: {
      detached: Boolean(diag.seamDiagnosis?.hasDetachedCantilevers),
      throughSeams: Boolean(diag.seamDiagnosis?.hasVerticalThroughSeams),
    },
    // `null` 是**显式结论**（没有真值绑定），不是“字段缺失”。
    partF1,
  };
  // 诊断产物也要带零件级结论（`diagnose.json` 是 convert-diagnose 的产物，这里只追加一个旁挂字段；
  // 不改写它已有的任何字段，下游 `pickRenderedDiagnose` / revise 的层厚口径完全不受影响）。
  writeJsonAtomic(outFile, { ...diag, partF1 });
  writeJsonAtomic(path.join(dir, 'diagnose.summary.json'), summary);
  return {
    status: 'ok',
    commands,
    outputs: [
      { path: relPosix(ctx.repoRoot, outFile), bytes: fs.statSync(outFile).size },
      { path: relPosix(ctx.repoRoot, path.join(dir, 'diagnose.summary.json')), bytes: fs.statSync(path.join(dir, 'diagnose.summary.json')).size },
    ],
    diagnose: summary,
    message: (renderMode
      ? `诊断完成（渲染口径，${summary.prescriptions} 条处方）`
      : '诊断完成（no-render：modelMeanRelWidth 全 0，层厚处方不可执行）') + partF1Line,
  };
}

/** `diff`：双门槛 + 防真空。 */
export async function stageDiff(ctx, { runId, dir }) {
  if (!existsFile(ctx.modelFile)) return { status: 'blocked', code: 'model-missing', message: '没有模型，无法对账', commands: [], outputs: [] };
  const manifest = loadManifest(ctx);
  if (!manifest) return { status: 'blocked', code: 'manifest-missing', message: '没有 photos.json，无法对账', commands: [], outputs: [] };
  const commands = [];
  const outDir = ensureDir(path.join(dir, 'diff'));
  const r = await ctx.runner('diff', { model: ctx.modelFile, photos: ctx.manifestFile, dir: ctx.photosDir, outDir }, { cwd: ctx.repoRoot, timeoutMs: 600000, logFile: cliLog(ctx, dir, 'diff', commands.length) });
  commands.push({ name: 'diff', exitCode: r.exitCode, ms: r.ms });
  const reportFile = path.join(outDir, 'report.json');
  const report = readJsonSafe(reportFile);
  if (!report) {
    let msg = r.stderr.slice(-800);
    try { msg = parseCliJson(r.stdout)?.error || msg; } catch { /* keep stderr */ }
    return { status: 'failed', code: 'diff-failed', message: msg || 'diff 没有产出 report.json', commands, outputs: [] };
  }
  const evaluation = evaluateDiff(report, {
    minValidPhotos: Number.isFinite(ctx.opts.minValidPhotos) ? ctx.opts.minValidPhotos : 1,
    maxDegraded: Number.isFinite(ctx.opts.maxDegraded) ? ctx.opts.maxDegraded : 0,
  });
  writeJsonAtomic(path.join(dir, 'diff.summary.json'), { generatedAt: nowIso(), exitCode: r.exitCode, evaluation });
  return {
    status: 'ok',
    commands,
    outputs: [
      { path: relPosix(ctx.repoRoot, reportFile), bytes: fs.statSync(reportFile).size },
      { path: relPosix(ctx.repoRoot, path.join(dir, 'diff.summary.json')), bytes: fs.statSync(path.join(dir, 'diff.summary.json')).size },
    ],
    evaluation,
    message: evaluation.ok
      ? `视觉对账通过（score ${evaluation.score.toFixed(4)}，gate true，非降级 ${evaluation.nonDegraded} 张）`
      : `视觉对账未通过：${evaluation.reasons.join('；')}`,
  };
}

/**
 * 从 diagnose 产物里找「渲染口径」证据。revise 没有它就只能 no-action，不能当验证通过。
 *
 * 审查 F6：旧实现只按「stage=diagnose + status=ok + modelMeanRelWidth>0」挑，完全不看 run
 * 绑定的 modelSha——旧模型上生成的诊断会被拿来改当前模型。传 `modelSha` 时只接受绑定在同一
 * 模型版本上的诊断；与当前版本不一致的诊断视为「没有可用证据」。
 */
export function pickRenderedDiagnose(runs, { modelSha = null } = {}) {
  for (const run of runs) {
    if (run.stage !== 'diagnose' || run.status !== 'ok') continue;
    if (modelSha && run.bindings?.modelSha !== modelSha) continue;
    const file = path.join(run.dir, 'diagnose.json');
    const diag = readJsonSafe(file);
    if (!diag) continue;
    const profile = Array.isArray(diag.layerProfile?.profile) ? diag.layerProfile.profile : [];
    if (profile.some((b) => Number(b.modelMeanRelWidth) > 0)) return { run, file, diagnose: diag };
  }
  return null;
}

/**
 * 从 run 历史里找「与当前模型+照片+清单版本绑定」的 diff 报告。
 *
 * 为什么必须绑定：R3 的颜色归因来自 diffReport.colorMismatchParts。拿旧模型/旧照片上的
 * 归因去改当前模型，等于用错证据改错件（PRD AC-01）。这里与 `findEvidenceRun` 同口径，
 * 额外要求报告文件真实可解析——run.json 说 ok 不算证据。
 */
export function pickBoundDiffReport(runs, { modelSha = null, photoHash = null, manifestDigest = null } = {}) {
  for (const run of runs) {
    if (run.stage !== 'diff' || run.status !== 'ok' || !run.bindings) continue;
    if (modelSha && run.bindings.modelSha !== modelSha) continue;
    if (photoHash && run.bindings.photoHash !== photoHash) continue;
    if (manifestDigest && run.bindings.manifestDigest !== manifestDigest) continue;
    const file = path.join(run.dir, 'diff', 'report.json');
    const report = readJsonSafe(file);
    if (!report || !Array.isArray(report.photos)) continue;
    return { run, file, report };
  }
  return null;
}

/**
 * `revise`：有限自动修订（只调 photo-revise 公开入口）。
 * 硬约束：
 *   · 必须是**渲染口径**诊断（否则 skipped/no-render-thickness，阶段结论 `no-action`，不是通过）；
 *   · `changed > 0` 才写会话模型，写前把原模型备份到 run 目录（唯一回退手段）；
 *   · 每条动作/拒绝都原样落盘，纠正回执只对**真的被处理到**的纠正写。
 */
export async function stageRevise(ctx, { runId, dir, correctionKeys = [] } = {}) {
  if (!existsFile(ctx.modelFile)) return { status: 'blocked', code: 'model-missing', message: '没有模型，无法修订', commands: [], outputs: [] };
  const { runs } = listRuns(ctx.runsDir);
  // 只接受绑定在**当前模型版本**上的渲染诊断：旧版本的层厚结论不能拿来改当前模型（审查 F6）。
  const modelSha = currentBindings(ctx).modelSha;
  const rendered = pickRenderedDiagnose(runs, { modelSha });
  if (!rendered) {
    return {
      status: 'blocked', code: 'no-render-diagnose',
      message: `没有与当前模型版本（${String(modelSha).slice(0, 12)}）绑定的渲染口径诊断（layerProfile.modelMeanRelWidth 全 0 或诊断来自旧版本）：先跑 diagnose --render，否则层厚处方不可执行（no-render 下跑修订只会得到 no-action，不是验证通过）`,
      commands: [], outputs: [],
    };
  }
  const revise = ctx.revision;
  if (!revise) return { status: 'failed', code: 'revise-unavailable', message: '修订实现未注入', commands: [], outputs: [] };
  const model = readJsonSafe(ctx.modelFile);
  if (!model) return { status: 'failed', code: 'model-unreadable', message: '模型文件不是合法 JSON', commands: [], outputs: [] };

  const spare = Array.isArray(ctx.opts.spare) ? ctx.opts.spare : [];
  // R3 证据：与当前模型/照片/清单绑定的 diff 报告。没有它 R3 只能 skipped(missing-diff)，
  // 绝不能拿上一版模型的颜色归因改这一版（PRC FR-03 / AC-01）。
  const bindings = currentBindings(ctx);
  const boundDiff = pickBoundDiffReport(runs, {
    modelSha: bindings.modelSha, photoHash: bindings.photoHash, manifestDigest: bindings.manifestDigest,
  });
  const reviseOpts = {
    // 逐规则开关全部从这里显式转发：默认执行器与 CLI 共用同一份语义（PRD FR-03）。
    allowCantileverAdjust: ctx.opts.allowCantileverAdjust === true,
    allowColorCorrection: ctx.opts.allowColorCorrection !== false,
    isolateSafeModules: ctx.opts.isolateSafeModules !== false,
    diffReport: boundDiff?.report ?? null,
    ...(Number.isFinite(ctx.opts.reviseMaxActions) ? { maxActions: ctx.opts.reviseMaxActions } : {}),
    ...(ctx.opts.reviseMaxActionsByRule && typeof ctx.opts.reviseMaxActionsByRule === 'object'
      ? { maxActionsByRule: ctx.opts.reviseMaxActionsByRule } : {}),
    ...(Number.isFinite(ctx.opts.cantileverMinDelta) ? { cantileverMinDelta: ctx.opts.cantileverMinDelta } : {}),
    ...(ctx.opts.allowBomStock === true ? { allowBomStock: true } : {}),
  };
  const result = await revise({
    model, diagnose: rendered.diagnose, spare, taskId: runId, sessionDir: ctx.sessionDir,
    opts: reviseOpts,
    diffReport: boundDiff?.report ?? null,
  });

  const beforeFile = path.join(dir, 'before-model.brick.json');
  fs.copyFileSync(ctx.modelFile, beforeFile);
  const outputs = [
    { path: relPosix(ctx.repoRoot, beforeFile), bytes: fs.statSync(beforeFile).size },
  ];
  if (result.changed > 0) {
    // 修订只改零件编号，不新增/不移动；写回前再验一次（photo-revise 内部已逐条 post-validate）。
    // 有 store（服务端执行器）时必须走 `store.writeModel`：它同时刷新版本缓存并 notifyChange，
    // 页面才能收到 SSE 的 model 事件。直接 fs.writeFileSync 会让服务端轮询也看不到变化
    // （版本缓存被本进程的 getVersions 消费掉）——实测表现为「模型已换件、页面仍是旧模型」。
    const text = `${JSON.stringify(result.model, null, 2)}\n`;
    if (ctx.store && typeof ctx.store.writeModel === 'function') ctx.store.writeModel(text);
    else fs.writeFileSync(ctx.modelFile, text, 'utf8');
  }
  // 改后模型 sha（审查 B7）：`findLatestRevisionRun` 靠它判定「这条 revise 产出的就是当前模型」。
  // 必须用与 session-store 同口径的 stableHash（currentBindings 也走同一函数），否则永远不相等。
  let modelShaAfter = null;
  try { modelShaAfter = stableHash(JSON.parse(fs.readFileSync(ctx.modelFile, 'utf8'))); } catch { modelShaAfter = null; }
  const summary = {
    generatedAt: nowIso(),
    protocolVersion: result.protocolVersion,
    status: result.status,
    changed: result.changed,
    modelShaBefore: modelSha,
    modelShaAfter,
    gate: result.gate || [],
    catalogError: result.catalogError ?? null,
    sourceModelHash: result.sourceModelHash ?? null,
    planHash: result.planHash ?? null,
    stateHashBefore: result.stateHashBefore ?? null,
    stateHashAfter: result.stateHashAfter ?? null,
    inventoryDigestBefore: result.inventoryDigestBefore ?? null,
    inventoryDigestAfter: result.inventoryDigestAfter ?? null,
    applied: result.applied || [],
    rejected: result.rejected || [],
    skipped: result.skipped || [],
    attribution: result.attribution || {},
    // S05：逐规则报告（enabled / executable / actions / skipped / reasons）原样落盘，
    // 页面与 CLI 都能据此说明「哪条规则真的跑了、哪条没跑、因为缺什么」。
    ruleReport: result.ruleReport ?? result.plan?.ruleReport ?? null,
    budget: result.budget ?? result.plan?.budget ?? null,
    reviseOptions: {
      allowCantileverAdjust: reviseOpts.allowCantileverAdjust,
      allowColorCorrection: reviseOpts.allowColorCorrection,
      isolateSafeModules: reviseOpts.isolateSafeModules,
      maxActions: reviseOpts.maxActions ?? null,
      maxActionsByRule: reviseOpts.maxActionsByRule ?? null,
    },
    // R3 的证据来源：绑定到哪一份 diff run，便于事后核对「这条改色凭什么」。
    diffEvidenceRun: boundDiff?.run?.runId ?? null,
    diffEvidenceBound: boundDiff ? { modelSha: boundDiff.run.bindings?.modelSha ?? null, photoHash: boundDiff.run.bindings?.photoHash ?? null } : null,
    receipts: [],
    unresolved: [],
    diagnoseRun: rendered.run.runId,
  };
  // 纠正回执：只对 matched 到动作的纠正写；没被任何规则触及的保持 open（不写 resolution）。
  // rows 用于把真实 correctionKey（`<at>|<partId>`）解析回零件 id 再匹配动作归因（审查 F3）。
  const matched = matchCorrectionsToActions(correctionKeys, result, { rows: readCorrectionRows(ctx) });
  summary.receipts = matched.receipts;
  summary.unresolved = matched.unresolved;
  const outFile = path.join(dir, 'revise.json');
  writeJsonAtomic(outFile, summary);
  outputs.push({ path: relPosix(ctx.repoRoot, outFile), bytes: fs.statSync(outFile).size });
  return {
    status: 'ok',
    commands: [],
    outputs,
    revise: summary,
    receipts: matched.receipts,
    unresolved: matched.unresolved,
    message: result.changed > 0
      ? `修订已采纳 ${result.changed} 条（模型已写回会话）`
      : `修订未改变模型（status=${result.status}）：${(result.rejected || []).length} 条被拒、${(result.skipped || []).length} 条跳过；这不是验证通过`,
  };
}

// ------------------------------------------------------------------ 纠正绑定

/**
 * 把纠正 key 绑到本次修订的动作上。
 *
 * 审查 F3：任务/页面拿到的是**真实** `correctionKey`（`<at>|<partId>`，见 session-store.js:949-950），
 * 而 revise 的归因里只有零件实例 id（`nodeId`）。旧实现直接拿 key 比 nodeId，两条链永远不相交。
 * 这里按 `rows`（corrections.ndjson 的合并视图）把 key 解析成 `partId` 再比 `nodeId`：
 *   · key 命中 `correctionKey` 或 `idempotencyKey` → 用该行 `partId` 匹配；
 *   · key 不在 rows 里 → 保持旧行为（当作 nodeId），供纯函数/无纠正文件的调用方使用。
 * 匹配不上的纠正**不写 resolution**（保持 open，不臆造「已处理」）。
 *
 * @param {string[]} keys 任务/调用方声明的纠正 key
 * @param {object} reviseResult photo-revise 的返回
 * @param {{rows?: object[]}} [opts] rows = 纠正行（含 correctionKey / idempotencyKey / partId）
 */
export function matchCorrectionsToActions(keys, reviseResult, { rows = [] } = {}) {
  const list = Array.isArray(keys) ? keys.filter((k) => typeof k === 'string' && k) : [];
  const byCorrection = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.correctionKey === 'string') byCorrection.set(row.correctionKey, row);
    if (typeof row?.idempotencyKey === 'string') byCorrection.set(row.idempotencyKey, row);
  }
  const applied = Array.isArray(reviseResult?.applied) ? reviseResult.applied : [];
  const rejected = Array.isArray(reviseResult?.rejected) ? reviseResult.rejected : [];
  const attribution = reviseResult?.attribution || {};
  const byNode = new Map();
  for (const a of applied) {
    const nodeId = a?.attribution?.nodeId ?? attribution[a?.actionId]?.nodeId ?? null;
    if (nodeId) byNode.set(String(nodeId), { kind: 'applied', action: a, attr: attribution[a?.actionId] || a?.attribution || null });
  }
  for (const r of rejected) {
    const nodeId = attribution[r?.actionId]?.nodeId ?? null;
    if (nodeId && !byNode.has(String(nodeId))) byNode.set(String(nodeId), { kind: 'rejected', action: r, attr: attribution[r?.actionId] || null });
  }
  const receipts = [];
  const unresolved = [];
  for (const key of list) {
    const row = byCorrection.get(key) || null;
    const nodeId = row ? (typeof row.partId === 'string' ? row.partId : null) : key;
    const hit = nodeId ? byNode.get(String(nodeId)) : null;
    if (!hit) {
      unresolved.push({ correctionKey: key, reason: 'no-matching-action', ...(row ? { partId: row.partId ?? null } : {}) });
      continue;
    }
    const label = row?.partId && row.partId !== key ? `（零件 ${row.partId}）` : '';
    if (hit.kind === 'applied') {
      receipts.push({ correctionKey: key, status: 'applied', note: `R1/R4 动作 ${hit.action?.actionId ?? ''}${label} 已提交并通过 post-validate` });
    } else {
      receipts.push({
        correctionKey: key, status: 'rejected',
        note: `动作 ${hit.action?.actionId ?? ''}${label} 被拒（${hit.action?.code ?? 'unknown'}）：${String(hit.action?.detail ?? '').slice(0, 400)}`,
      });
    }
  }
  return { receipts, unresolved };
}

export function clearExportedFiles(exportsDir) {
  const names = ['viewer.html', 'booklet.pdf', 'model.mpd'];
  const removed = [];
  for (const name of names) {
    const abs = path.join(exportsDir, name);
    try {
      if (fs.statSync(abs).isFile()) { fs.rmSync(abs); removed.push(name); }
    } catch { /* 不存在即无需清理 */ }
  }
  return removed;
}

/** `export`：三件套写 `exports/`，只返回**相对会话目录**的产物描述（登记交给调用方钉版本）。 */
export async function stageExport(ctx, { runId, dir }) {
  const bindings = currentBindings(ctx);
  const { runs } = listRuns(ctx.runsDir);
  const validateRun = findEvidenceRun(runs, 'validate', bindings);
  const diffRun = findEvidenceRun(runs, 'diff', bindings);
  const validateSummary = validateRun ? readJsonSafe(path.join(validateRun.dir, 'validate.json')) : null;
  const diffSummary = diffRun ? readJsonSafe(path.join(diffRun.dir, 'diff.summary.json')) : null;
  // 状态优先级：调用方（服务端执行器）显式注入 > 本地现算。
  // 本地现算这条路径很重要：standalone CLI 跑 export 时若沿用旧 status.json，
  // 会拿过期结论当当前证据（模型改过之后仍然放行）。
  const status = ctx.opts.status || summarizeSession(ctx, { stage: null });
  // 审查 B1：照片证据必须在这里也传（旧实现只传了 pose/modelPresent/…，于是清单 sha 漂移、
  // 必打照片未进入 diff 有效集合这类「只有 evidence 才能揭示」的缺失在导出阶段被放过）。
  // 与 `summarizeSession` 共用 `collectPhotoEvidence`，两条路径不可能再漂移。
  const photoEvidence = collectPhotoEvidence(ctx);
  const observationCheck = collectObservationCheck(ctx, { diffRun });
  // 量纲验收证据：与 `summarizeSession` 同口径（`readBoundScale`），只认绑定在当前模型版本、
  // 且锚点与本次 `--expected-dims` 一致的 `scale.json`；锚点换过时按当前模型现算。
  const scaleEvidence = readBoundScale(ctx, { runs: listRuns(ctx.runsDir).runs, bindings, expectedDims: ctx.opts.expectedDims ?? null });
  // 零件级还原证据（Track B / B2.5）：与 `summarizeSession` 同口径（`readBoundPartF1`），
  // 只认绑定在当前模型版本上的 diagnose run。旧模型的 F1 不能替当前模型作证。
  const partF1Evidence = readBoundPartF1(ctx, { runs: listRuns(ctx.runsDir).runs, bindings });
  const gate = evaluateExportGate({
    pose: status.pose ?? null,
    modelPresent: bindings.modelPresent,
    reconstruction: status.reconstruction ?? null,
    validateRun, diffRun,
    validation: validateSummary?.evaluation ?? null,
    diff: diffSummary?.evaluation ?? null,
    bindings,
    evidence: photoEvidence.evidence,
    requiredPhotoIds: photoEvidence.requiredPhotoIds,
    observationCheck,
    scale: scaleEvidence.scale,
    partF1: partF1Evidence.partF1,
  });
  // 正式交付判定（complete:true）独立于「能不能产出文件」：草稿/基准样本可产出，但标 nonFormal。
  // 正式交付判定必须与 `summarizeSession` 同口径：纠正未结算同样不能算正式交付。
  const exportCorrections = summarizeCorrections(ctx, listRuns(ctx.runsDir).runs);
  const delivery = evaluateDeliveryGate({
    exportGate: gate,
    evidence: photoEvidence.evidence,
    corrections: exportCorrections,
    observationCheck,
  });
  if (!gate.passed) {
    // 关键：未达标不执行导出，也不产出任何「成功」标签。旧版本的导出文件一并清掉，
    // 否则「按路径取文件」会把上一版 viewer.html 当成当前结果。
    const removed = clearExportedFiles(ctx.exportsDir);
    return {
      status: 'blocked', code: 'export-gated',
      message: `导出前置未满足：${gate.reasons.join('；')}${removed.length ? `（已清理旧导出文件：${removed.join(', ')}）` : ''}`,
      commands: [], outputs: [], gate, delivery, staleExportsRemoved: removed,
    };
  }
  const kinds = Array.isArray(ctx.opts.exportKinds) && ctx.opts.exportKinds.length ? ctx.opts.exportKinds : ['viewer', 'booklet', 'ldraw'];
  const commands = [];
  const outputs = [];
  const artifacts = [];
  const failures = [];
  ensureDir(ctx.exportsDir);
  const plan = {
    viewer: { command: 'viewer', file: 'viewer.html', kind: 'viewer' },
    booklet: { command: 'booklet', file: 'booklet.pdf', kind: 'booklet' },
    ldraw: { command: 'export-ldraw', file: 'model.mpd', kind: 'ldraw' },
  };
  for (const kind of kinds) {
    const spec = plan[kind];
    if (!spec) { failures.push({ kind, code: 'unknown-export-kind' }); continue; }
    const out = path.join(ctx.exportsDir, spec.file);
    const r = await ctx.runner(spec.command, { model: ctx.modelFile, out }, { cwd: ctx.repoRoot, timeoutMs: 600000, logFile: cliLog(ctx, dir, spec.command, commands.length) });
    commands.push({ name: spec.command, exitCode: r.exitCode, ms: r.ms });
    if (r.exitCode !== 0) {
      let msg = r.stderr.slice(-600);
      try { msg = parseCliJson(r.stdout)?.error || msg; } catch { /* keep stderr */ }
      failures.push({ kind, code: 'export-command-failed', message: msg });
      continue;
    }
    const st = fs.statSync(out);
    outputs.push({ path: relPosix(ctx.repoRoot, out), bytes: st.size });
    artifacts.push({ kind: spec.kind, file: relPosix(ctx.sessionDir, out), bytes: st.size, sha256: sha256Bytes(fs.readFileSync(out)) });
  }
  if (failures.length) {
    // 部分成功也不留：写出了一半的 exports/ 同样会被按路径取成「当前结果」。
    const removed = clearExportedFiles(ctx.exportsDir);
    return { status: 'failed', code: 'export-command-failed', message: `导出命令失败：${failures.map((f) => `${f.kind}(${f.code})`).join('；')}${removed.length ? `（已清理半成品：${removed.join(', ')}）` : ''}`, commands, outputs: [], artifacts: [], failures, gate, delivery, staleExportsRemoved: removed };
  }
  return {
    status: 'ok',
    commands,
    outputs,
    artifacts,
    gate,
    delivery,
    // 产物已写出，但**是否算正式交付**由 delivery.formal 决定；非正式时必须如实写在消息里，
    // 不能让「导出完成」被读成「交付通过」。
    message: delivery.formal
      ? `导出完成（正式交付；${artifacts.map((a) => a.kind).join('/')}；绑定模型 ${String(bindings.modelSha).slice(0, 12)} / 照片 ${String(bindings.photoHash).slice(0, 12)}）`
      : `已产出草稿预览（**非正式交付**）：${delivery.reasons.join('；')}（${artifacts.map((a) => a.kind).join('/')}；绑定模型 ${String(bindings.modelSha).slice(0, 12)}）`,
  };
}

