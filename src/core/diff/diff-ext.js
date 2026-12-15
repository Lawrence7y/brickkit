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
import { classifyPhotoScope } from './photo-scope.js';
import { homeJointValue } from '../mechanism-pose.js';

/**
 * 机关态照片的渲染姿态（纯函数）。
 *
 * 取值语义（与查看器/校验同一口径，见 core/mechanism-pose）：
 *   · 闭合基准 = 模型声明的初始姿态（default > restAngle > range 下界）；
 *     restAngle 就是静态几何校验角，删掉 default 的旧模型仍应渲染在该角度，
 *     旧实现回退 range 下界会让「open/half」相对一个错的闭合角取样。
 *   · 扫掠端点 open = 离闭合基准**更远**的那个行程端点（两个端点等距时取 hi，与旧行为一致）；
 *   · half = 闭合基准与 open 的中点。
 *   · 照片显式写明的 mechValue / angle 永远优先（显式指定就渲染那个角，不再推导）。
 *   · state 为 closed（或无 state）的照片不经过本函数：不传 mech 覆盖，由查看器按模型默认姿态渲染。
 *
 * @param {object} mechDef 模型里的 mechanisms[] 条目
 * @param {object} p 照片清单条目（只读 p.mechValue / p.angle / p.state）
 * @returns {{closedVal:number, openVal:number, value:number}}
 */
export function mechanismShotPose(mechDef, p = {}) {
  if (!mechDef || typeof mechDef !== 'object') return { closedVal: 0, openVal: 0, value: 0 };
  const rangeArr = mechDef.type === 'removable'
    ? [0, 1]
    : (Array.isArray(mechDef.range) && mechDef.range.length === 2 ? mechDef.range : [0, 90]);
  const closedVal = homeJointValue(mechDef);
  const openVal = Math.abs(rangeArr[1] - closedVal) >= Math.abs(rangeArr[0] - closedVal) ? rangeArr[1] : rangeArr[0];
  const value = Number.isFinite(p.mechValue)
    ? p.mechValue
    : (Number.isFinite(p.angle) ? p.angle : (p.state === 'open' ? openVal : closedVal + (openVal - closedVal) * 0.5));
  return { closedVal, openVal, value };
}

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
  const scopeDecision = classifyPhotoScope(p, {
    explicitIds: Array.isArray(opts.explicitPhotoIds) ? opts.explicitPhotoIds : null,
    allowPartialViews: Boolean(opts.includePartialViews),
  });
  const mechDef = p.mechanism ? (model?.mechanisms || []).find((m) => m && m.id === p.mechanism) : null;
  const isMechKind = includeMechanismStates && (p.kind === 'mechanism' || (p.kind === 'interior' && Boolean(mechDef)));
  const hasModuleFilter = Boolean(p.module || (Array.isArray(p.parts) && p.parts.length));
  const isModuleKind = includeModules && (p.kind === 'module' || p.kind === 'interior') && hasModuleFilter;
  // 默认只评整机视角（exterior/top/bottom/manual）：局部拆解/特写（detail/interior/module/layer/exploded）
  // 与整机轮廓不是同一主体，并入均值等于用特写掩膜量整机（既捏造总分又掩盖真正失配的整机视角）。
  // 机关态与模块子模型是既有的显式放行通道，优先级高于范围判定（它们本来就要求调用方显式开启）。
  if (!isMechKind && !isModuleKind) {
    if (!scopeDecision.accepted) {
      // 不是对账认可的 kind：与旧行为一致地忽略（`photoScope.ignoredKinds` 里逐条留痕）
      if (scopeDecision.code === 'unknown-kind') return { action: 'ignore' };
      // trace.outcome 取 provenance 文档列出的 'skipped'（细分原因走 skipped[].code 与 reason，
      // 两者信息量不同：outcome 是给溯源聚合用的，code 是给人/机检查用的）
      return {
        action: 'skip',
        trace: { entry: p, outcome: 'skipped', reason: scopeDecision.reason },
        skipped: { id: p.id, file: p.file || '', reason: scopeDecision.reason, code: scopeDecision.code },
      };
    }
  }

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
    const { value: val } = mechanismShotPose(mechDef, p);
    mechParam = { [mechDef.id]: val };
    if (p.kind === 'interior' && mechDef.type === 'removable' && p.state === 'open') omitRemoved = true;
  }

  const partsFilter = isModuleKind
    ? (Array.isArray(p.parts) && p.parts.length ? { parts: p.parts } : { module: p.module })
    : null;
  const row = { id: p.id, file: p.file, kind: p.kind, azimuth: p.azimuth ?? 0, elevation: p.elevation ?? (p.kind === 'top' ? 88 : p.kind === 'bottom' ? -88 : 0) };
  // 对账范围：整机视角才是整机验收的判据；被显式放行的局部视角带 scopeExplicit 标记，
  // structuralGate 不会拿它当整机结论（详见 diff/photo-scope.js）。
  row.scope = isMechKind ? 'mechanism' : isModuleKind ? 'module' : scopeDecision.scope;
  if (scopeDecision.scope === 'partial' && scopeDecision.accepted) {
    row.scopeExplicit = true;
    row.scopeReason = scopeDecision.reason;
  }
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
    prepared: { p, row, A, els, trace, shotModel, shotOpts, isModuleKind, scope: row.scope },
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
