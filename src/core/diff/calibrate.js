/**
 * @fileoverview 单张照片的机位标定（`brickkit calibrate` / MCP `calibrate_pose` 的实现）。
 *
 * 从 `src/core/diff.js` 抽出的原因：门面行数有硬预算（`test/m4-optimizations.test.mjs` F22-1
 * 锁 570 行、导出符号数锁 60），而标定是一条**自成一体的独立流程**（CPU 480 组粗筛 →
 * Playwright 精修），与 runDiff 之间只共享渲染/打分原语。
 *
 * 行为逐字不变；新增的只有**滚转证据**（`rollEvidence` / `bestWithEvidence`）：
 * 标定必须能回答「roll 为什么是这个角」，而不是只给一个四向最高分——四向分差 0.003 的抖动
 * 在旧实现里会被写成「相机滚转 180°」（详见 diff/roll-evidence.js）。
 * 旧的 `best` / `top` 口径原样保留，不因证据门槛而变小。
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask } from './mask-extract.js';
import { prepareRender, rotatePrepared, pairWith } from './attribution.js';
import { preFilterPosesCpu } from '../cpu-raster.js';
import { getModelGeometries, createRenderSession } from './render-session.js';
import { decideRoll } from './roll-evidence.js';

/** 单张照片的机位标定：先用纯 CPU 正交扫描全部 480 组 (24 az × 5 el × 4 roll) 按 jointScore 排序，
 *  再挑选 Top-K 候选机位进入 Playwright 320px 精细复核（若指定 noBrowser 或浏览器启动失败则回退 cpu-approx）。 */
export async function calibratePhoto(model, cat, photoFile, opts = {}) {
  const { width = 320, height = 320, noBrowser = false, strictBrowser = false, topK = 8 } = opts;
  const photoBuf = fs.readFileSync(photoFile);
  if (opts.kind === 'manual' && opts.foregroundMask != null) throw new Error('说明书页不能混用外部实拍掩膜');
  const A = await extractPhotoMask(photoBuf, { subject: opts.subject ?? null, foregroundMask: opts.foregroundMask ?? null, dir: opts.dir ?? path.dirname(photoFile) });

  const cpu = preFilterPosesCpu(A, model, cat, { topK: Math.max(topK * 4, 16) });
  const cpuTop = cpu.candidates;
  const formatCpuResult = (fallbackReason = null) => ({
    best: cpuTop[0] ? { az: cpuTop[0].az, el: cpuTop[0].el, roll: cpuTop[0].roll, iou: cpuTop[0].silhouetteIoU, jointScore: cpuTop[0].jointScore } : null,
    top: cpuTop.slice(0, 5).map((c) => ({ az: c.az, el: c.el, roll: c.roll, iou: c.silhouetteIoU, jointScore: c.jointScore })),
    render: {
      method: 'cpu-approx',
      ...(fallbackReason ? { fallbackReason } : {}),
      candidatesEvaluated: cpuTop.length,
      durationMs: cpu.durationMs,
    },
  });

  if (noBrowser) return formatCpuResult();

  let session = null;
  let baked = null;
  try {
    baked = await getModelGeometries(model, cat);
    session = await createRenderSession(model, baked.parts ? baked : null);
  } catch (err) {
    if (strictBrowser) throw err;
    return formatCpuResult(err.message);
  }

  // 从 CPU 480 组结果中抽取前 K 个不重复 (az, el) 姿态送入 Playwright 精修
  const uniquePoses = [];
  const seenPose = new Set();
  for (const c of cpuTop) {
    const key = `${c.az}|${c.el}`;
    if (seenPose.has(key)) continue;
    seenPose.add(key);
    uniquePoses.push({ az: c.az, el: c.el });
    if (uniquePoses.length >= topK) break;
  }

  const all = [];
  // 逐姿态的滚转证据：标定必须能回答「roll 为什么是这个角」，而不是只给一个四向最高分。
  // 与 runDiff 同一条门槛（diff/roll-evidence.js）：实拍噪声抖动只差 0.003 时不会被写成「相机滚转 180°」。
  const rollEvidence = [];
  try {
    for (const { az, el } of uniquePoses) {
      const buf = await session.shot({ az, el, w: width, h: height, ortho: true });
      const base = await prepareRender(buf);
      const trials = [];
      for (let k = 0; k < 4; k++) {
        const m = await pairWith(A, null, { prepared: rotatePrepared(base, k * 90), fast: true });
        const row = { az, el, roll: k * 90, iou: m.silhouetteIoU, jointScore: m.jointScore };
        all.push(row);
        trials.push({ roll: k * 90, pick: m.jointScore, bboxAspectSim: m.bboxAspectSim, silhouetteIoU: m.silhouetteIoU });
      }
      const decision = decideRoll({ trials, degraded: Boolean(A.degraded), explicitRoll: opts.roll ?? null });
      rollEvidence.push({ az, el, ...decision });
    }
  } finally {
    await session.close();
  }
  all.sort((a, b) => (b.jointScore - a.jointScore) || (b.iou - a.iou));
  return {
    best: all[0] ?? null,
    top: all.slice(0, 5),
    // 证据版最优机位：滚转只有带证据时才非 0（与 best 可能不同，`best` 保持旧口径不动）
    bestWithEvidence: rollEvidence.reduce((acc, cur) => {
      const pick = (e) => (e.trials.find((t) => t.roll === e.roll)?.pick ?? -1);
      return !acc || pick(cur) > pick(acc) ? cur : acc;
    }, null),
    rollEvidence,
    render: {
      method: 'playwright',
      cpuCandidatesEvaluated: cpuTop.length,
      playwrightPosesEvaluated: uniquePoses.length,
    },
  };
}
