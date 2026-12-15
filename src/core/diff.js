// 渲染 vs 实拍照片的数值对账模块（Node 侧，不进 viewer bundle）。
// - createRenderSession：整个对账过程只启动一次浏览器，每张截图复用同一页面（每次写新临时文件保证完整导航）
// - 实拍照片前景掩膜：从四条边 flood-fill 背景（Lab 色差容差 18→48，边界吸收饱和即停），取反为前景
// - 说明书页（kind:'manual'）：官方渲染图，一等支持——三条路径按数据判定，返回值用 maskPath 区分：
//   ① near-white-flood：四条边近白占比 ≥ MANUAL_BORDER_OK 的白底页（泛洪后同样剥 UI 杂质）
//   ② uniform-bg-flood：统一页底（浅蓝 #D4EDFC、浅紫、白底封面等）——背景基准取四边像素颜色众数，
//      并把同族淡色背板 / 中性满版色带并入基准做多基准 4 邻域泛洪去背，
//      再剥离空心框线 / 平涂面板 / 高彩度 callout 框 / 分栏竖线 / 页码 / 指引线 / 微噪点
//   ③ photo-sweep-fallback：以上都不成立（页边被满版彩图打乱、边框一致度 < 0.60），退回实拍容差扫描
//   三条路径都跳过椭圆保底与 degraded 降权，因此掩膜可用于 diff 打分；
//   返回值统一带 maskPath / bg / borderUniformity 三个诊断字段（旧实现靠 whiteFallback 区分不通）
//   + yaw 择优基础上叠加 elevation 扫描（MANUAL_EL 默认 5..40 步 5，runDiff opts.manualEl 可覆盖），报告条目 source:'manual'
// - scorePair：轮廓 IoU / 掩膜包围盒长宽比相似度 / 掩膜内 RGB 4×4×4 直方图余弦 / 16×16 色块结构相似度
// - runDiff 三模式：joint（默认，联合标定：粗扫描全局 yaw 偏移后统一姿态打分，抑制逐照片择优虚高）|
//   sweep（旧逐照片 ±20° 方位角 + 4 向滚转择优，沿用旧总分公式）| fixed（仅清单姿态 + 4 向滚转，批量变体筛选）
// - calibratePhoto：低分辨率方位角/俯仰角扫描

import fs from 'fs';
import path from 'path';
import { buildDiffProvenance, attachProvenance } from './diff-provenance.js';
import { rollConsensus, resolvePhotoRoll } from './roll-consensus.js';
import { scoreCpuProjection } from './cpu-raster.js';
import { range, YAW_COHERENT_MAX, MASK_HEIGHT } from './diff/mask-extract.js';
import { MANUAL_EL_FROM, MANUAL_EL_TO, MANUAL_EL_STEP } from './diff/manual-mask.js';
import { normalizeLdrawRoots, getModelGeometries, createCpuRenderSession, createRenderSession } from './diff/render-session.js';
import { prepareRender, pairWith, rotatePrepared, computeAttribution, evaluateStructuralGate, rotateIdMap, computeMaskDigest, maskExtremes, computeIdAnchors } from './diff/attribution.js';
import { prepareDiffPhotoItem, finalizeDiffRowArtifacts } from './diff/diff-ext.js';
import { isTopDown, circularDispersion, weightedCircularMedian, weightedCircularMode, rollDisagreement, frameClipped, JOINT_W } from './diff/metrics.js';
import { WHOLE_MODEL_KINDS, PARTIAL_VIEW_EXCLUSION_CODE, classifyPhotoScope, summarizePhotoScope } from './diff/photo-scope.js';
import { decideRoll } from './diff/roll-evidence.js';
import { classifyMaskEvidence, summarizeMaskEvidence, DEGRADED_MEAN_WEIGHT } from './diff/mask-evidence.js';
import { buildRollDecision } from './diff/pose-record.js';
import { buildDiffReportBody } from './diff/report.js';
import { calibratePhoto as calibratePhotoImpl } from './diff/calibrate.js';
/** 把 --roll 规范化成 0/90/180/270；null/undefined 表示不锁（沿用原四向/共识逻辑）。
 *  锁滚转是「同一模型只换角度」实验的必要条件：不锁时每次打分都会在 4 个滚转角里挑最高分，
 *  两个"不同角度"的格子会各自挑到同一个最优角，于是看起来"角度没有影响"（第九轮的实测缺陷）。 */
export function normalizeLockedRoll(raw) {
  if (raw == null || raw === false) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`opts.roll 必须是 0/90/180/270 的整数倍，收到 ${JSON.stringify(raw)}`);
  const k = Math.round(n / 90);
  if (Math.abs(n - k * 90) > 1e-9) throw new Error(`opts.roll 必须是 90 的整数倍，收到 ${n}`);
  return (((k % 4) + 4) % 4) * 90;
}

/** 把角度规整到 0/90/180/270（四舍五入到最近的 90°）。用于清单里的 photos[].roll：
 *  它不是实验锁定值（--roll 走 normalizeLockedRoll 并会对非法值抛错），
 *  而是拍摄者写下的机位，容忍 89.6 这类测量值，就近取整即可。 */
function quarterOf(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 0;
  return ((((Math.round(n / 90) % 4) + 4) % 4) * 90);
}

/** 清单是否显式标注了滚转（容忍 "90" 这类字符串，photos.json 由人手写）。 */
function hasExplicitRoll(entry) {
  const raw = entry?.roll;
  return raw !== undefined && raw !== null && Number.isFinite(Number(raw));
}

export { rgbaToLab, floodFillBackground, extractPhotoMask, extractRenderMask } from './diff/mask-extract.js';
export { getModelGeometries, renderModelShot, createRenderSession, createCpuRenderSession } from './diff/render-session.js';
export { MANUAL_EL_FROM, MANUAL_EL_TO, MANUAL_EL_STEP, nearWhiteMap, floodFillNearWhite, estimateManualBackground, floodFillUniformBg, detectManualBackdrops, detectManualNeutralBands, floodFillMultiBg, extractManualMask } from './diff/manual-mask.js';
export { maskCentroid, maskBBox, maskAspect, manualPageNumberPixels, aspectSim, shiftedIoU, scaledShiftedIoU, rgbHistogram, cosineSim, COLOR_CLASS_NAMES, labColorClass, colorClass, colorClassImage, colorClassHistogram, gridStructureSim, weightedCircularMedian, circularDispersion, weightedCircularMode, frameClipped, JOINT_W, jointScore, maskSymmetry, maskSymmetryAxes, computePositionMetrics, internalEdgeSim, padMask } from './diff/metrics.js';
export { prepareRender, rotatePrepared, getPhotoMaskCacheStats, clearPhotoMaskCache, extractPhotoMaskCached, scorePair, rotateIdMap, computeAttribution, evaluateStructuralGate, computeMaskDigest, maskExtremes, computeIdAnchors } from './diff/attribution.js';


export async function runDiff(model, cat, photosSet, dir, opts = {}) {
  const { outDir = 'out/diff', width = 640, height = 640 } = opts;
  const noBrowser = Boolean(opts.noBrowser || opts.renderMethod === 'cpu-approx');
  const strictBrowser = Boolean(opts.strictBrowser);
  let renderMethod = noBrowser ? 'cpu-approx' : 'playwright';
  let renderFallbackReason = null;
  const mode = opts.mode ?? (opts.sweep === false ? 'fixed' : opts.sweep === true ? 'sweep' : 'joint');   // 兼容旧 sweep 布尔旗标
  if (!['joint', 'sweep', 'fixed'].includes(mode)) throw new Error(`未知 diff 模式 ${mode}（可选 joint / sweep / fixed）`);
  const projection = opts.projection ?? 'ortho';
  if (projection !== 'ortho' && projection !== 'perspective') throw new Error(`未知 diff 投影模式 ${projection}（可选 ortho / perspective）`);
  const ortho = projection !== 'perspective';
  const includeMechanismStates = Boolean(opts.includeMechanismStates);
  const includeModules = Boolean(opts.includeModules);
  const manualEls = opts.manualEls ?? range(MANUAL_EL_FROM, MANUAL_EL_TO, MANUAL_EL_STEP);
  fs.mkdirSync(outDir, { recursive: true });
  // 默认用 LDraw 真实几何对账；opts.geom='param' 可显式退回参数化（仅供对照实验）
  const geom = opts.geom ?? 'ldraw';
  if (geom !== 'ldraw' && geom !== 'param') throw new Error(`未知 diff 几何 ${geom}（可选 ldraw / param）`);
  // 可选的 LDraw 镜像限定（不改任何数值）：opts.ldrawRoots 只取显式目录（相对路径按仓库根解析，
  // 空数组显式报错，绝不静默回退全量镜像）；opts.baked 让调用方传入已烘焙的几何
  // （基准 runner 用 catalog/ldraw 已跟踪子集锁定口径）。二者同时传入时以 baked 为准，
  // 由调用方自行保证 baked 确实来自指定 roots。
  const ldrawRoots = normalizeLdrawRoots(opts.ldrawRoots);
  const baked = geom === 'ldraw'
    ? (opts.baked || await getModelGeometries(model, cat, ldrawRoots ? { ldrawRoots } : {}))
    : null;
  const noDat = baked && !baked.parts ? baked.noDat : [];
  if (geom === 'ldraw' && !baked.parts && !noBrowser) throw new Error(`LDraw 镜像中找不到任何零件 .dat，无法用真实几何对账（可用 --geom param 退回参数化）：${noDat.slice(0, 5).join(', ')}`);
  let session = null;   // 先校验/准备图像输入，坏绑定和未审查掩膜必须在启动浏览器前失败。
  const rows = [], skipped = [], prepared = [];
  // 对账范围台账：逐条目记下「整机视角 / 局部拆解被排除 / kind 不认识」，报告据此自证“这份分数由哪些视角算出”
  const scopeDecisions = [];
  // 溯源（只收集，不参与打分）：本轮真正进入对账的清单条目与**确实读取过**的照片字节指纹
  const traced = [], photoBytes = new Map();
  let yaw = 0;   // joint：全组共享的全局 yaw 偏移 Δ
  let roll = 0;  // joint：全组共享的相机滚转（0/90/180/270），见下方说明
  let rollSpread = null;
  let rollDiagnostics = null;   // joint：全局 roll 的共识判定明细（候选/票数/被排除的退化票），仅诊断
  let yawInfo = null;
  const targetPhotos = opts.photo ? String(opts.photo).split(',').map((s) => s.trim()).filter(Boolean) : null;
  // --photo 点名的照片是**单图诊断**，必须能看局部拆解/特写（否则“明确单图诊断”被默认范围策略误伤）。
  const includePartialViews = Boolean(opts.includePartialViews);
  // 锁滚转（M10）：非 null 时**跳过四向择优**，每个候选只按该滚转角评分一次；
  // 实际角度在交接处断言等于请求角度（见下方 handoff.buildMaskDigest）。
  const lockedRoll = normalizeLockedRoll(opts.roll);
  try {
    for (const p of photosSet.photos || []) {
      if (targetPhotos && targetPhotos.length && !targetPhotos.includes(p.id)) continue;
      // 范围判定在**读取照片字节之前**：被排除的局部拆解图不抽掩膜、不渲染（也省掉一遍重解码）
      scopeDecisions.push({ id: p.id, kind: p.kind, classification: classifyPhotoScope(p, { explicitIds: targetPhotos, allowPartialViews: includePartialViews }) });
      const entryRes = await prepareDiffPhotoItem(p, {
        model, cat, dir,
        opts: { ...opts, explicitPhotoIds: targetPhotos, includePartialViews },
        ortho, includeMechanismStates, includeModules, manualEls,
      });
      if (entryRes.action === 'ignore') continue;
      traced.push(entryRes.trace);
      if (entryRes.action === 'skip') { skipped.push(entryRes.skipped); continue; }
      if (entryRes.action === 'missing') { rows.push(entryRes.row); continue; }
      if (entryRes.fingerprint) photoBytes.set(p.id, entryRes.fingerprint);
      prepared.push(entryRes.prepared);
    }
    if (noBrowser) {
      session = createCpuRenderSession(model, cat);
    } else {
      try {
        session = await createRenderSession(model, baked);
      } catch (err) {
        if (strictBrowser) throw err;
        renderMethod = 'cpu-approx';
        renderFallbackReason = err.message;
        session = createCpuRenderSession(model, cat);
      }
    }
    // 指定 (az, el) 渲染一张并尝试 4 向滚转，按 pick 指定的分数择优（sweep/fixed 与 joint 粗扫共用）
    // 返回值里的 `prepared` 是**真正交给 pairWith 的那份旋转后掩膜**——M10 的交接留证
    // （实际角度 / 掩膜哈希 / 首尾锚点）必须绑定它，而不是事后重算的近似。
    const renderOnce = async (A, az, el, w, h, pick, fixedRoll = null, fast = false, shotOpts = {}, trialSink = null, rollOrigin = 'locked') => {
      const buf = await session.shot({ az, el, w, h, ortho: true, ...shotOpts });
      // 解码一次，四个滚转角都在内存里旋转（旧实现每个角度都重新解码 PNG，白解 4 遍）
      const base = await prepareRender(buf);
      const fixedPrepared = fixedRoll !== null && fixedRoll !== undefined ? rotatePrepared(base, fixedRoll) : null;
      if (fixedPrepared) {
        const m = await pairWith(A, null, { prepared: fixedPrepared, fast });
        if (trialSink) trialSink.push({ az, el, roll: fixedRoll, pick: pick(m) });
        return {
          m, roll: fixedRoll, az, el, prepared: fixedPrepared,
          rollDecision: rollOrigin === 'explicit'
            ? decideRoll({ explicitRoll: fixedRoll, trials: null })
            : decideRoll({ lockedRoll: fixedRoll, trials: null }),
        };
      }
      const trials = [];
      for (let k = 0; k < 4; k++) {
        const prepared = rotatePrepared(base, k * 90);
        const m = await pairWith(A, null, { prepared, fast });
        if (trialSink) trialSink.push({ az, el, roll: k * 90, pick: pick(m) });
        trials.push({
          roll: k * 90, prepared, m, pick: pick(m),
          bboxAspectSim: m.bboxAspectSim, silhouetteIoU: m.silhouetteIoU, chiralMismatch: m.chiralMismatch,
        });
      }
      // 滚转必须带证据才能采纳（实拍噪声抖动实测 ≤ 0.004，四向最优往往只是择优噪声）。
      // 没证据就交 roll=0 那份给下一步，而不是拿抖上去的最高分当机位。详见 diff/roll-evidence.js。
      const degraded = !!(trials[0]?.m?.A?.degraded || trials[0]?.m?.B?.degraded);
      const decision = decideRoll({ trials, degraded });
      const chosen = trials.find((t) => t.roll === decision.roll) ?? trials[0];
      return { m: chosen.m, roll: chosen.roll, az, el, prepared: chosen.prepared, rollDecision: decision, rollTrials: trials };
    };
    // joint 第 a/b 步：320px 粗扫每照片最优姿态（manual 含 elevation 扫描）→ 分数加权圆周中位数得全局 yaw 偏移
    if (mode === 'joint') {
      for (const it of prepared) {
        let best = null;
        const topDown = Math.abs(it.row.elevation ?? 0) >= 70;
        // 顶视/底视（|el| >= 70°）：[-45..45] 配合内存 4 向 90° 滚转即覆盖完整 360° 圆周（仅需 7 次渲染）；
        // 侧视默认覆盖 ±45°，若粗扫 IoU < 0.72（如对称模型在转台上旋转了 90°/180° 或呈 45° 斜向平放），自动追加象限共轭角校准
        const azOffsets = [-45, -30, -15, 0, 15, 30, 45];
        const explicitRoll = lockedRoll ?? (topDown ? null : (hasExplicitRoll(it.p) ? Number(it.p.roll) : null));
        // 只影响留档口径：显式标注（photos[].roll）与锁定角要能分开，否则报告会把“拍摄者标注”写成“实验锁定”
        const rollOrigin = lockedRoll != null ? 'locked' : 'explicit';
        let offsetsToRender = azOffsets;
        let remainingOffsets = [];
        if (azOffsets.length >= 5 && cat && it.A && ortho) {
          try {
            const scoredOffsets = azOffsets.map((d) => {
              const azCand = (it.row.azimuth + d + 360) % 360;
              const cpu = scoreCpuProjection(it.A, it.shotModel, cat, {
                az: azCand,
                el: it.row.elevation ?? 0,
                roll: explicitRoll ?? 0,
                w: 160,
                h: 160,
              });
              return { d, score: cpu.silhouetteIoU ?? cpu.fastScore ?? 0 };
            });
            scoredOffsets.sort((a, b) => b.score - a.score);
            const topHits = scoredOffsets.filter((o) => o.d !== 0).slice(0, 2).map((o) => o.d);
            offsetsToRender = [0, ...topHits];
            remainingOffsets = azOffsets.filter((d) => !offsetsToRender.includes(d));
          } catch {
            offsetsToRender = azOffsets;
            remainingOffsets = [];
          }
        }
        for (const d of offsetsToRender) {
          const az = (it.row.azimuth + d + 360) % 360;
          for (const el of it.els) {
            const r = await renderOnce(it.A, az, el, 320, 320, (m) => m.jointScore, explicitRoll, true, it.shotOpts, null, rollOrigin);
            if (!best || r.m.jointScore > best.m.jointScore) best = r;
          }
        }
        if (remainingOffsets.length > 0 && (!best || best.m.silhouetteIoU < 0.58)) {
          for (const d of remainingOffsets) {
            const az = (it.row.azimuth + d + 360) % 360;
            for (const el of it.els) {
              const r = await renderOnce(it.A, az, el, 320, 320, (m) => m.jointScore, explicitRoll, true, it.shotOpts, null, rollOrigin);
              if (!best || r.m.jointScore > best.m.jointScore) best = r;
            }
          }
        }
        if (!topDown && best && best.m.silhouetteIoU < 0.72) {
          const localBest = best;
          for (const d of [90, 135, 180, 225, 270, 315]) {
            const az = (it.row.azimuth + d + 360) % 360;
            for (const el of it.els) {
              const r = await renderOnce(it.A, az, el, 320, 320, (m) => m.jointScore, explicitRoll, true, it.shotOpts, null, rollOrigin);
              if (r.m.jointScore > best.m.jointScore) best = r;
            }
          }
          if (best !== localBest && best.m.jointScore >= localBest.m.jointScore + 0.04 && best.m.silhouetteIoU >= 0.65) {
            it.quadrantAz = best.az;
          } else {
            best = localBest;
          }
        }
        it.coarse = best;   // { m, roll, az, el }
      }
      const deltas = prepared.filter((it) => it.coarse && !it.isModuleKind && !isTopDown(it.row, it.coarse) && it.quadrantAz === undefined)
        .map((it) => ({
          delta: ((it.coarse.az - it.row.azimuth + 540) % 360) - 180,
          // degraded 照片（椭圆保底掩膜）的分数不可信：yaw 投票降权 0.3，避免它带偏全局姿态。
          // manual 条目掩膜永不 degraded，不受此降权影响。
          weight: Math.max(0.05, it.coarse.m.jointScore) * ((it.coarse.m.A.degraded || it.coarse.m.B.degraded) ? 0.3 : 1),
        }));
      // 全局 yaw 偏移只在"照片之间确实一致"时才采纳。粗扫是在 320px 上逐照片选最优偏移，
      // 各照片给出的 Δ 本来就带择优噪声；如果这组 Δ 离散度大（跨了 >30° 的扇面），
      // 中位数并不代表"相机偏了"，只是把噪声平均成一个偏移，正式打分时反而可能比不偏更低
      // （实测：机甲 10 张照片的 Δ 横跨 ±30°，中位数 −15° 使总分从 0.577 掉到 0.570）。
      // 因此先看一致性：Δ 的圆周加权平均偏差 ≤ YAW_COHERENT_MAX 才采纳，否则记为 0 并在报告里说明。
      const coherent = circularDispersion(deltas);
      const hasMultiViewConsensus = deltas.length >= 2 && coherent <= YAW_COHERENT_MAX;
      yaw = hasMultiViewConsensus ? weightedCircularMedian(deltas) : 0;
      yawInfo = { applied: yaw, dispersion: +coherent.toFixed(1), adopted: hasMultiViewConsensus };
      // 全局 roll：粗扫是逐照片 4 向滚转择优，直接冻结等于让每张各自挑最好看的姿态，
      // 把 joint 想压制的“择优虚高”又放了回来，还会把方向正确的照片转成躺倒（IoU 反而更低）。
      // 但“加权众数”本身不是共识：实测一组 9 张侧视里只有 3 张给出 270、其余 6 张彼此不一致，
      // 加权众数照样返回 270，整组照片被转成横躺去和直立的实拍比轮廓——分数反映的是姿态错误。
      // 因此改为「有共识才采纳」（判定见 core/roll-consensus.js，纯函数、可单测）：
      //   ① 至少 2 张**有效非退化**侧视投票：degraded（椭圆保底）掩膜不参与推断全局 roll，
      //      该张照片自己的显式 roll 标注照旧逐张生效（见 resolvePhotoRoll）；
      //   ② 加权圆周众数那一档要被 ≥2/3 的**有效票数**（按票数，不按权重）认同，单张高权重票拽不走。
      // 任一不满足 → 全局 roll 归 0（不转），候选档/票数/被排除的退化票写进报告 rollDiagnostics。
      // 候选值仍由 weightedCircularMode 计算（口径不变），顶/底视仍按 isTopDown 排除并独立校准。
      const rollVotes = prepared.filter((it) => it.coarse && !isTopDown(it.row, it.coarse)).map((it) => {
        const degraded = !!(it.coarse.m.A.degraded || it.coarse.m.B.degraded);
        const explicit = it.p?.roll !== undefined;
        return {
          id: it.row.id,
          delta: explicit ? it.p.roll : it.coarse.roll,
          weight: Math.max(0.05, it.coarse.m.jointScore) * (degraded ? 0.3 : 1),
          degraded,
          explicit,
        };
      });
      rollDiagnostics = rollConsensus(rollVotes, {
        mode: weightedCircularMode,
        // 顶/底视的滚转与方位角耦合，不用于推断侧视的全局滚转；报告中保留排除原因。
        topDown: prepared.filter((it) => it.coarse && isTopDown(it.row, it.coarse)).map((it) => it.row.id),
      });
      roll = rollDiagnostics.applied;
      rollSpread = rollDisagreement(prepared.filter((it) => it.coarse), roll);
    }
    // 正式打分（joint：统一姿态 az=标注+Δ、冻结粗扫 roll/el；sweep/fixed：逐照片择优）
    for (const it of prepared) {
      const { row, A, els } = it;
      let bestShot, poseAz, shotRoll, handoffPrepared = null;
      it.poseTrials = [];
      if (mode === 'joint') {
        const topDown = isTopDown(it.row, it.coarse);
        // 顶视/底视（isTopDown）的平面朝向（如 45° 斜放）独立于侧视水平转台 yaw，使用其粗扫校准出的 az 与 roll
        poseAz = topDown ? (it.coarse?.az ?? row.azimuth) : (it.quadrantAz !== undefined ? it.quadrantAz : (row.azimuth + yaw + 360) % 360);
        // 逐张滚转的唯一解析口（core/roll-consensus.js）：显式 roll 标注永远逐张优先，
        // 与全局共识是否被采纳无关；没标注才跟随 roll（无共识时已归 0）。
        // lockedRoll（--roll）优先级最高：实验要求"每格只评指定 roll"时不得被共识覆盖。
        // 显式标注先于一切推断：顶/底视的 coarseRoll 也压不过拍摄者写下的 photos[].roll
        // （resolvePhotoRoll 的顶底分支是 coarseRoll 优先，这里在调用前把显式角短路，避免
        // 「清单写着 roll=90、报告却按粗扫的 0 打分」——那是把显式机位当成了建议值）。
        shotRoll = lockedRoll ?? (hasExplicitRoll(it.p) ? quarterOf(it.p.roll) : resolvePhotoRoll({
          explicitRoll: it.p?.roll, globalRoll: roll, topDown, coarseRoll: it.coarse?.roll ?? null,
        }));
        const el = it.coarse ? it.coarse.el : row.elevation;   // manual：用粗扫选出的 elevation
        const buf = await session.shot({ az: poseAz, el, w: width, h: height, ortho: true, ...it.shotOpts });
        handoffPrepared = rotatePrepared(await prepareRender(buf), shotRoll);
        bestShot = { m: await pairWith(A, null, { prepared: handoffPrepared }) };
        it.poseTrials.push({ az: poseAz, el, roll: shotRoll, pick: bestShot.m.jointScore ?? bestShot.m.score });
        row.poseEl = el;
      } else {
        const pick = (m) => (mode === 'sweep' ? m.score : m.jointScore);   // sweep 保持旧口径原样；fixed（变体筛选通道）与报告统一用 jointScore
        const offsets = mode === 'sweep'
          ? (Math.abs(row.elevation ?? 0) >= 70 ? [0, -45, -30, -20, -15, -10, 10, 15, 20, 30, 45] : [0, -20, -10, 10, 20])
          : [0];
        // 滚转角优先级：--roll 锁定 > 清单显式 photos[].roll > 四向择优（后者须过证据门槛）。
        // 旧实现只把 lockedRoll 传下去，清单里写好的 roll 在 sweep/fixed 被静默丢弃。
        const shotFixedRoll = lockedRoll != null ? lockedRoll : (hasExplicitRoll(it.p) ? quarterOf(it.p.roll) : null);
        const shotFixedOrigin = lockedRoll != null ? 'locked' : 'explicit';
        for (const d of offsets) {
          const az = (row.azimuth + d + 360) % 360;
          for (const el of els) {
            // shotFixedRoll 非 null ⇒ 每个候选只按该滚转评一次（跳过四向择优）
            const r = await renderOnce(A, az, el, width, height, pick, shotFixedRoll, false, it.shotOpts, it.poseTrials, shotFixedOrigin);
            if (!bestShot || pick(r.m) > pick(bestShot.m)) { bestShot = r; poseAz = r.az; shotRoll = r.roll; row.poseEl = r.el; handoffPrepared = r.prepared || null; }
          }
        }
      }
      // 锁滚转断言：实际交给评分的旋转角必须逐位等于请求角。失败就抛错——
      // 单元测试之外，这是"角度没有偷偷被四向择优替换"的运行期证明。
      if (lockedRoll != null && shotRoll !== lockedRoll) {
        throw new Error(`锁滚转断言失败（照片 ${row.id}）：请求 roll=${lockedRoll}，实际旋转=${shotRoll}`);
      }
      const bestAz = mode === 'joint' ? (it.coarse ? it.coarse.az : poseAz) : poseAz;
      // 「最终机位」必须绑定到**真正渲染的** (az, el, roll)，而不是粗扫值。
      // 第八轮实测：front_0 粗扫 az=330、back_180 粗扫 az=225，但 joint 正式渲染用的是
      // row.azimuth+yaw = 0 / 180。旧代码把 poseDecision.resolved.az 写成 bestAz(=粗扫值)，
      // 于是留档与实际渲染差 30°/45°，无法据此复现或解释差异图。
      // 语义切分（保持既有调用方不变）：
      //   bestAz          —— 保持原义（joint=粗扫 az；sweep/fixed=正式择优 az），不动；
      //   rendered.{az,el,roll} —— 本次真正交给 session.shot / rotatePrepared 的值，唯一可信的"最终机位"。
      const renderedAz = poseAz;
      const renderedEl = row.poseEl ?? row.elevation ?? null;
      const renderedRoll = bestShot.roll ?? shotRoll ?? null;
      // 机位候选留档（第七轮）：把**所有试过的 (az,el,roll) 与实际得分**按优劣留下前几条，
      // 并写明入选理由。否则下次只能从最终分数反推"为什么机位选成这样"——
      // 第六轮顶视被选到 az=30/roll=270 就是这么变得不可解释的。
      const poseCandidates = (it.poseTrials || [])
        .slice()
        .sort((a, b) => b.pick - a.pick)
        .slice(0, 5)
        .map((t) => ({ az: t.az, el: t.el, roll: t.roll, pick: +t.pick.toFixed(6) }));
      const chosenPick = poseCandidates.length ? poseCandidates[0].pick : null;
      // joint 的机位不在正式打分阶段产生，而是由 320px 粗扫 + 全局 yaw/roll 共识决定；
      // 必须把这个来源也写清楚，否则"单候选"会让人误以为没做姿态搜索。
      const coarse = it.coarse ?? null;
      // 滚转证据留档（详见 diff/roll-evidence.js 与 diff/pose-record.js）：
      // 粗扫想用的角 vs 正式打分实际用的角，两者不同时写明否决者。
      const rollDecisionForRow = buildRollDecision({
        mode,
        lockedRoll,
        rollDecisionSource: coarse?.rollDecision ?? bestShot?.rollDecision ?? null,
        shotRoll,
        explicitRoll: hasExplicitRoll(it.p),
        topDown: isTopDown(it.row, coarse),
        globalRoll: roll,
      });
      const poseDecision = {
        mode,
        // 锁定的滚转角（null = 未锁，沿用四向择优/共识逻辑）
        lockedRoll,
        source: mode === 'joint' ? 'coarse-sweep+global-yaw/roll' : 'per-photo-best-of-trials',
        coarseAz: coarse?.az ?? null,
        coarseEl: coarse?.el ?? null,
        coarseRoll: coarse?.roll ?? null,
        coarseJointScore: coarse?.m ? +(coarse.m.jointScore ?? 0).toFixed(6) : null,
        globalYaw: mode === 'joint' ? yaw : null,
        globalRoll: mode === 'joint' ? roll : null,
        // **唯一可信的最终机位**：真正传给渲染与旋转的值
        rendered: { az: renderedAz, el: renderedEl, roll: renderedRoll },
        // 兼容字段：等于 rendered（旧字段名曾错绑到粗扫值）
        resolved: { az: renderedAz, el: renderedEl, roll: renderedRoll },
        // 粗扫与正式渲染是否不同（不同就说明"曾用粗扫值冒充渲染值"的风险在这里）
        coarseDiffersFromRendered: coarse
          ? { az: coarse.az !== renderedAz, el: (coarse.el ?? null) !== renderedEl, roll: (coarse.roll ?? null) !== renderedRoll }
          : null,
        // 滚转证据留档：4 向实得分、候选角、增益、长宽比与拒绝理由。
        // 没有这一项时，「报告写 roll=180」到底是相机真的转了 180°，
        // 还是四向择优把 0.0035 的数值抖动当成了机位，事后无法区分（A/B 对照的顶视就是这样被转掉的）。
        rollDecision: rollDecisionForRow,
      };
      const poseReason = mode === 'joint'
        ? `joint: 粗扫(az=${poseDecision.coarseAz}, el=${poseDecision.coarseEl}, roll=${poseDecision.coarseRoll})`
          + ` + 全局 yaw=${poseDecision.globalYaw}, roll=${poseDecision.globalRoll}`
          + ` ⇒ 正式渲染 az=${renderedAz}, el=${renderedEl}, roll=${renderedRoll}（正式阶段只渲染该姿态一次）`
        : (!poseCandidates.length
          ? 'no-trial-recorded'
          : (poseCandidates.length === 1
            ? 'single-candidate: 清单姿态（无滚转/方位备选）'
            : `best-of-${it.poseTrials.length}: 取 jointScore 最高；领先第二名 ${(chosenPick - poseCandidates[1].pick).toFixed(6)}`));
      // ---- 掩膜交接留证（M10）----
      // 取证位置就是「prepared 掩膜正要交给 pairWith」的这一刻：哈希、尺寸、实际滚转角、
      // 四向极值点。anchors 在下面用同一 (az, el, roll) 的 ID 缓冲补齐（不另起一次渲染）。
      let handoff = null;
      if (lockedRoll != null) {
        handoff = {
          requestedRoll: lockedRoll,
          actualRoll: shotRoll ?? null,
          assert: {
            name: 'actualRoll === requestedRoll',
            passed: (shotRoll ?? null) === lockedRoll,
            requested: lockedRoll,
            actual: shotRoll ?? null,
          },
          renderIfAny: poseAz ?? null,
          maskDigest: handoffPrepared ? computeMaskDigest(handoffPrepared, { roll: shotRoll }) : null,
          extremes: handoffPrepared ? maskExtremes(handoffPrepared) : null,
          anchors: null,
          anchorsSource: null,
        };
      }
      Object.assign(row, {
        silhouetteIoU: bestShot.m.silhouetteIoU, silhouetteIoURaw: bestShot.m.silhouetteIoURaw, scale: bestShot.m.scale,
        bboxAspectSim: bestShot.m.bboxAspectSim, colorSim: bestShot.m.colorSim, structureSim: bestShot.m.structureSim,
        positionSim: bestShot.m.positionSim, peripheralIoU: bestShot.m.peripheralIoU,
        cellOccupancySim: bestShot.m.cellOccupancySim, photoSymmetry: bestShot.m.photoSymmetry,
        renderSymmetry: bestShot.m.renderSymmetry, chiralMismatch: bestShot.m.chiralMismatch,
        // 旁挂诊断：逐轴镜像对称度（左右 = x 轴，上下 = y 轴）、配准前 IoU 与配准分解
        symmetryAxes: bestShot.m.symmetryAxes ?? null,
        iouUnnormalized: bestShot.m.iouUnnormalized ?? null,
        iouPreRegistration: bestShot.m.iouPreRegistration ?? null,
        registration: bestShot.m.registration ?? null,
        // 砖缝/纹理梯度相似度：纯诊断旁挂（不参与 score / jointScore / structuralGate）
        internalEdgeSim: bestShot.m.internalEdgeSim ?? null,
        edgeDensityA: bestShot.m.edgeDensityA ?? null, edgeDensityB: bestShot.m.edgeDensityB ?? null,
        score: mode === 'sweep' ? bestShot.m.score : bestShot.m.jointScore,
        bestAz, bestRoll: bestShot.roll ?? shotRoll, roll: shotRoll, poseAz, maskConfidence: bestShot.m.A.maskConfidence,
        degraded: !!(bestShot.m.A.degraded || bestShot.m.B.degraded),
        poseCandidates, poseReason, poseDecision, poseTrialCount: it.poseTrials.length,
        ...(handoff ? { maskHandoff: handoff } : {}),
      });
      // 掩膜诊断（只加字段，不动既有口径）：走了哪条路径。实拍掩膜路径直接反映
      // “这张照片的分到底可不可以用”——ellipse-fallback / *-marginal 的轮廓不是真轮廓。
      row.maskPath = bestShot.m.A.maskPath ?? null;
      // 画幅裁切提示：主体框（或四边通道）的掩膜贴到图像边界，说明模型被拍出画面了。
      // 这时轮廓长宽比/比例罚分反映的是"拍摄取景"，不是模型几何，迭代模型前应先看这个标记。
      const clip = frameClipped(bestShot.m.A);
      if (clip) row.frameClipped = clip;
      if (bestShot.m.A.fgComponents) row.maskComponents = bestShot.m.A.fgComponents;
      // 掩膜摘要（第七轮）：实现版本 + 选项 + 内容哈希。让报告能自证「这份分数由哪份掩膜算出」，
      // 不必再从分数反推原因（第六轮 0.914/0.477 两个数字就是缺少这一项才被误判成模型差异）。
      if (bestShot.m.A.maskDigest) row.maskDigest = bestShot.m.A.maskDigest;
      // 掩膜质量证据（详见 diff/mask-evidence.js）：把「degraded 降权 0.3」从静默的数字
      // 变成可复核的三件事——退化到哪条路径、为什么退化（含边界吸收率/背景占比等实测值）、怎么补。
      // `scoreUsable=false` 的行仍会打一个降权分数（口径未改），但报告明确写清它不是真实轮廓匹配，
      // 不允许被当成「模型通过」的证据；`meanWeight` 让 overall 的加权可复算。
      const maskEvidence = classifyMaskEvidence(bestShot.m.A, { kind: row.kind, frameClipped: clip, degraded: row.degraded });
      row.maskEvidence = maskEvidence;
      row.scoreUsable = maskEvidence.usable;
      row.meanWeight = maskEvidence.meanWeight;
      // 说明书页掩膜诊断：背景基准色、边框一致度。没有这三个字段就无法复核“这页掩膜为什么长这样”，
      // 也无法区分 uniform-bg-flood 与 photo-sweep-fallback（二者旧口径都带 whiteFallback，不可区分）。
      if (row.kind === 'manual') {
        row.maskBg = bestShot.m.A.bg ?? null;
        row.maskBorderUniformity = bestShot.m.A.borderUniformity ?? null;
        if (bestShot.m.A.chromeMode) row.maskChromeMode = bestShot.m.A.chromeMode;
      }
      let idInfo = null;
      try {
        idInfo = await session.idShot({ az: poseAz, el: row.poseEl ?? row.elevation, w: width, h: height, ortho: true, ...it.shotOpts });
      } catch {}
      row.attribution = computeAttribution(bestShot.m, idInfo, shotRoll);
      if (handoff && Array.isArray(opts.handoffAnchors) && opts.handoffAnchors.length) {
        try {
          handoff.anchors = idInfo && handoffPrepared
            ? computeIdAnchors(idInfo, shotRoll, opts.handoffAnchors, { w: handoffPrepared.w, h: handoffPrepared.h })
            : null;
          handoff.anchorsSource = handoff.anchors ? 'id-buffer@same-pose+same-roll' : 'id-buffer-unavailable';
        } catch (err) {
          handoff.anchors = { error: err.message };
          handoff.anchorsSource = 'error';
        }
      }
      await finalizeDiffRowArtifacts({
        row,
        bestShot,
        shotModel: it.shotModel,
        cat,
        p: it.p,
        outDir,
        ortho,
        poseAz,
        shotRoll,
      });
      rows.push(row);
      if (it.trace) it.trace.outcome = 'scored';
    }
  } finally {
    if (session) await session.close();
  }
  const scored = rows.filter((r) => r.score != null);
  // 一张都没打上分是最危险的结果：wmean 对空数组返回 0，于是 overall.score=0 会伪装成
  // 「模型极差」，而真实原因可能是照片全缺、全是张开状态、或几何全部渲染失败。
  // 这里显式抛错，让调用方看到原因，而不是拿着 0 分去乱改模型。
  if (!scored.length) {
    // 范围排除与「机关态/FOV 等别的原因被跳过」混在同一条 skipped 里时，必须点明是范围策略：
    // 否则读报告的人会以为模型/机位有问题，实际只是清单里只有局部拆解图。
    const partialSkipped = skipped.filter((s) => s.code === PARTIAL_VIEW_EXCLUSION_CODE);
    const scopeHint = partialSkipped.length
      ? `（其中 ${partialSkipped.length} 张是局部拆解/特写图：默认整机 diff 只评整机视角 ${WHOLE_MODEL_KINDS.join('/')}，`
        + '这些图默认不参与整机 diff 均值；要用它们单图诊断请加 `--photo <id>`，或在清单该条写 `"includeInDiff": true`）'
      : '';
    const why = skipped.length
      ? `全部照片被跳过：${skipped.map((s) => `${s.id}(${s.reason})`).join('；')}${scopeHint}`
      : rows.length
        ? `全部照片打分失败：${rows.map((r) => `${r.id}(${r.error || '未知'})`).join('；')}`
        : 'photos.json 里没有可对账的整机视角照片（kind 需为 exterior / top / bottom / manual；detail/interior/module 等局部拆解图默认不参与，需 --photo <id> 或该条写 includeInDiff:true）';
    throw new Error(`diff 没有得到任何有效分数 —— ${why}`);
  }
  const structuralGate = evaluateStructuralGate(scored);
  // 对账范围台账：默认只评整机视角，被排除的局部拆解图必须逐条写清理由
  // （只写 `skipped[].reason` 不够——报告要能一眼答出「overall 由哪些视角算出、哪些没算、为什么没算」）。
  const photoScope = summarizePhotoScope(scopeDecisions, { allowPartialViews: includePartialViews, photoFilter: targetPhotos });
  // 掩膜质量汇总：把「降权」变成逐条记账（哪些视角的分数不可用、为什么、怎么补）
  const maskQuality = summarizeMaskEvidence(scored);
  // 报告主体逐字保持原样（组装逻辑见 diff/report.js）；provenance 只是挂在顶层的输入身份快照
  // （不参与任何评分/门禁/权重）。
  const report = attachProvenance({
    generatedAt: new Date().toISOString(),
    ...buildDiffReportBody({
      mode,
      lockedRoll,
      renderMethod,
      renderFallbackReason,
      yaw, yawInfo, roll, rollDiagnostics, rollSpread,
      structuralGate, photoScope, maskQuality,
      rows, scored, skipped,
      degradedWeight: DEGRADED_MEAN_WEIGHT,
    }),
  }, buildDiffProvenance({
    model, catalog: cat, baked: baked && baked.parts ? baked : null, photosSet, traced, photoBytes, dir,
    // maskHeight / manualEls / ldrawRoots 都是本次真正传下去的值，不在这里复制默认值
    params: {
      mode, geom, width, height, maskHeight: MASK_HEIGHT, manualEls, ldrawRoots, photoFilter: targetPhotos,
      lockedRoll,
      ...(Array.isArray(opts.handoffAnchors) ? { handoffAnchors: opts.handoffAnchors } : {}),
      ...(renderMethod === 'cpu-approx' ? { method: 'cpu-approx' } : {}),
    },
    weights: mode === 'sweep' ? { iou: 0.5, aspect: 0.2, color: 0.3 } : JOINT_W,
  }));
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  return report;
}


/** 单张照片的机位标定（实现在 diff/calibrate.js；门面保持导出符号不变）。 */
export const calibratePhoto = calibratePhotoImpl;
