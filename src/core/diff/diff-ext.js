// diff.js 的扩展子流程辅助模块（M8 三联图网格标注 / M9 处方 / M11 透视 EXIF / M13 机关与模块拆解），
// 保持 src/core/diff.js 门面体积与导出契约稳定。

import fs from 'fs';
import path from 'path';
import { fileFingerprint } from '../diff-provenance.js';
import { extractPhotoMask } from './mask-extract.js';
import { extractManualMask } from './manual-mask.js';
import { resolveShotSubModel } from './render-session.js';
import { writeTriptych } from './attribution.js';
import { buildPrescriptions } from './prescriptions.js';
import { resolvePhotoFovDeg } from './exif.js';
import { padMask } from './metrics.js';

/** 解析单条 photos.json 条目：过滤 kind/状态、读取文件并提取前景掩膜、解析 EXIF FOV 与子模型。 */
export async function prepareDiffPhotoItem(p, {
  model,
  cat,
  dir,
  opts = {},
  ortho = true,
  includeMechanismStates = false,
  includeModules = false,
  manualEls = [],
}) {
  const isBaseKind = p.kind === 'exterior' || p.kind === 'top' || p.kind === 'bottom' || p.kind === 'detail' || p.kind === 'manual';
  const mechDef = p.mechanism ? (model?.mechanisms || []).find((m) => m && m.id === p.mechanism) : null;
  const isMechKind = includeMechanismStates && (p.kind === 'mechanism' || (p.kind === 'interior' && Boolean(mechDef)));
  const hasModuleFilter = Boolean(p.module || (Array.isArray(p.parts) && p.parts.length));
  const isModuleKind = includeModules && (p.kind === 'module' || p.kind === 'interior') && hasModuleFilter;
  if (!isBaseKind && !isMechKind && !isModuleKind) return { action: 'ignore' };

  const trace = { entry: p, outcome: 'pending' }; // 溯源：被 kind/--photo 过滤掉的条目不记为参与
  let mechParam = null;
  let omitRemoved = false;
  if (p.state && p.state !== 'closed') {
    const allowState = includeMechanismStates && (p.state === 'open' || p.state === 'half') && Boolean(mechDef);
    if (!allowState) {
      const reason = `机关 ${p.state} 状态照片，对账只渲染闭合姿态，已跳过`;
      trace.outcome = 'skipped';
      trace.reason = reason;
      return { action: 'skip', trace, skipped: { id: p.id, file: p.file || '', reason } };
    }
    const rangeArr = mechDef.type === 'removable'
      ? [0, 1]
      : (Array.isArray(mechDef.range) && mechDef.range.length === 2 ? mechDef.range : [0, 90]);
    const closedVal = Number.isFinite(mechDef.default) ? mechDef.default : rangeArr[0];
    const openVal = Math.abs(rangeArr[1] - closedVal) >= Math.abs(rangeArr[0] - closedVal) ? rangeArr[1] : rangeArr[0];
    const val = Number.isFinite(p.mechValue)
      ? p.mechValue
      : (Number.isFinite(p.angle) ? p.angle : (p.state === 'open' ? openVal : closedVal + (openVal - closedVal) * 0.5));
    mechParam = { [mechDef.id]: val };
    if (p.kind === 'interior' && mechDef.type === 'removable' && p.state === 'open') omitRemoved = true;
  }

  const partsFilter = isModuleKind
    ? (Array.isArray(p.parts) && p.parts.length ? { parts: p.parts } : { module: p.module })
    : null;
  const row = { id: p.id, file: p.file, kind: p.kind, azimuth: p.azimuth ?? 0, elevation: p.elevation ?? (p.kind === 'top' ? 88 : p.kind === 'bottom' ? -88 : 0) };
  if (p.kind === 'manual') row.source = 'manual'; // 报告标注：说明书页来源（白底渲染图，非实拍）
  else if (isModuleKind) {
    row.source = p.kind;
    if (p.module) row.module = p.module;
  }
  if (mechParam) {
    row.mechanism = mechDef.id;
    row.state = p.state;
    row.mechValue = mechParam[mechDef.id];
  }

  const file = p.file && !path.isAbsolute(p.file) ? path.join(dir, p.file) : p.file;
  let photoBuf = null;
  if (file && fs.existsSync(file)) photoBuf = fs.readFileSync(file);
  else {
    row.error = `找不到照片文件 ${p.file}`;
    trace.outcome = 'missing-file';
    trace.reason = row.error; // 未读到字节：provenance 里该条 fileBytes 会是 null（不猜测）
    return { action: 'missing', trace, row };
  }

  const fingerprint = photoBuf ? fileFingerprint(photoBuf) : null;
  if (p.foregroundMask != null) {
    if (p.kind === 'manual') throw new Error('说明书页不能混用外部实拍掩膜');
    if (p.foregroundMask.reviewed !== true) throw new Error(`照片 ${p.id} 的外部掩膜尚未审查；可用于掩膜诊断，不能进入 diff 验收`);
  }

  const whiteRescue = Boolean(p.whiteRescue ?? opts.whiteRescue);
  const symmetricRescue = Boolean(p.symmetricRescue ?? opts.symmetricRescue ?? whiteRescue);
  const rawA = p.kind === 'manual'
    ? await extractManualMask(photoBuf)
    : await extractPhotoMask(photoBuf, {
        subject: p.subject ?? null,
        foregroundMask: p.foregroundMask ?? null,
        dir,
        whiteRescue,
        symmetricRescue,
        elevation: p.elevation ?? (p.kind === 'top' ? 88 : p.kind === 'bottom' ? -88 : null),
        ...(opts.minWhiteL !== undefined ? { minWhiteL: opts.minWhiteL } : {}),
        ...(opts.maxWhiteChroma !== undefined ? { maxWhiteChroma: opts.maxWhiteChroma } : {}),
      });
  const wbPref = p.whiteBalance !== undefined ? p.whiteBalance : opts.whiteBalance;
  const A = wbPref !== undefined ? { ...rawA, whiteBalance: wbPref } : rawA;
  if (A.externalMask) {
    row.externalMask = A.externalMask;
    trace.externalMask = A.externalMask;
  }

  const fovInfo = !ortho
    ? resolvePhotoFovDeg(photoBuf, { fov: p.fov ?? opts.fov, defaultFov: 38 })
    : null;
  if (fovInfo) {
    row.projection = 'perspective';
    row.fovUsed = fovInfo.fov;
    row.fovSource = fovInfo.source;
  }

  const shotModel = (mechParam || partsFilter)
    ? resolveShotSubModel(model, cat, { partsFilter, mech: mechParam, omitRemoved })
    : model;
  const shotOpts = {
    ortho,
    ...(fovInfo ? { fov: fovInfo.fov } : {}),
    ...(mechParam ? { mech: mechParam } : {}),
    ...(partsFilter ? { partsFilter } : {}),
    ...(omitRemoved ? { omitRemoved: true } : {}),
  };
  const els = p.kind === 'manual' ? [...new Set([...manualEls, row.elevation])].sort((a, b) => a - b) : [row.elevation];
  return {
    action: 'ready',
    trace,
    fingerprint,
    prepared: { p, row, A, els, trace, shotModel, shotOpts, isModuleKind },
  };
}

/** 生成单视角 M9 处方与 M8 带坐标尺三联图。 */
export async function finalizeDiffRowArtifacts({
  row,
  bestShot,
  shotModel,
  cat,
  p,
  outDir,
  ortho,
  poseAz,
  shotRoll,
}) {
  // M9 自然语言处方：仅在非降级视图且产出高置信度处方时附加（无处方时字段缺省，不碰 score/structuralGate）
  if (!row.degraded && bestShot?.m) {
    try {
      const { A: mA, B: mB, W: mW, H: mH, ca: mCa, cb: mCb, scale: mScale, cameraTransform: mCt } = bestShot.m;
      const pMask = padMask(mA.mask, mA.w, mA.h, mW, mH);
      const pRgba = (mA.w === mW && mA.h === mH) ? mA.rgba : (() => {
        const out = new Uint8Array(mW * mH * 4);
        for (let py = 0; py < mA.h; py++) out.set(mA.rgba.subarray(py * mA.w * 4, (py + 1) * mA.w * 4), py * mW * 4);
        return out;
      })();
      let rMask, rRgba;
      if (mCt) {
        rMask = mB.mask;
        rRgba = mB.rgba;
      } else {
        rMask = new Uint8Array(mW * mH);
        rRgba = new Uint8Array(mW * mH * 4);
        if (mCa && mCb && mScale) {
          for (let py = 0; py < mH; py++) {
            for (let px = 0; px < mW; px++) {
              const qx = Math.round(mCb.x + (px - mCa.x) / mScale);
              const qy = Math.round(mCb.y + (py - mCa.y) / mScale);
              if (qx >= 0 && qx < mB.w && qy >= 0 && qy < mB.h && mB.mask[qy * mB.w + qx]) {
                const di = py * mW + px;
                const si = qy * mB.w + qx;
                rMask[di] = 1;
                rRgba[di * 4] = mB.rgba[si * 4];
                rRgba[di * 4 + 1] = mB.rgba[si * 4 + 1];
                rRgba[di * 4 + 2] = mB.rgba[si * 4 + 2];
                rRgba[di * 4 + 3] = mB.rgba[si * 4 + 3];
              }
            }
          }
        }
      }
      const prescriptions = await buildPrescriptions({
        row,
        pair: bestShot.m,
        model: shotModel,
        catalog: cat,
        photoMask: pMask,
        renderMask: rMask,
        photoRgba: pRgba,
        renderRgba: rRgba,
        w: mW,
        h: mH,
        wbRect: p?.wbRect ?? null,
      });
      if (Array.isArray(prescriptions) && prescriptions.length > 0) {
        row.prescriptions = prescriptions;
      }
    } catch {}
  }

  const triptychRes = await writeTriptych(
    path.join(outDir, `${p.id}.png`),
    bestShot.m,
    ortho
      ? {
          model: shotModel,
          catalog: cat,
          az: poseAz,
          el: row.poseEl ?? row.elevation,
          roll: shotRoll,
          attribution: row.attribution,
        }
      : { ruler: false },
  );
  if (triptychRes?.rulerSkipped) {
    row.rulerSkipped = triptychRes.rulerSkipped;
    row.rulerDiagnostics = {
      bboxIoU: triptychRes.bboxIoU ?? null,
      cpuBBox: triptychRes.cpuBBox ?? null,
      renderBBox: triptychRes.renderBBox ?? null,
    };
  }
}
