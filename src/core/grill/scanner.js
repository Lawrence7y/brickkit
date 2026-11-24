/**
 * @fileoverview M18 Grill-Me 不确定性扫描器与带框指令出图（annotation card）。
 *
 * 从照片清单、模型、diffReport、preflightReport、diagnoseReport、observations 中
 * 综合识别 5 类高杠杆不确定点，生成符合 `brickkit-grill/1` 契约的候选追问并交给
 * `planGrillRound()` 做性价比排序与预算截断（默认每轮 ≤3 题）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { GRILL_SCHEMA, planGrillRound } from './ledger.js';

function asArray(v) {
  return v == null ? [] : Array.isArray(v) ? v : [v];
}

function hasUserConfirmed(observations, predicate) {
  for (const f of asArray(observations?.lockedFacts)) {
    if (f && f.authority === 'user-confirmed' && predicate(f)) return true;
  }
  return false;
}

function normalizeDiffPhotos(diffReport) {
  if (!diffReport || typeof diffReport !== 'object') return [];
  const raw = diffReport.photos || diffReport.rows || diffReport.views || [];
  return Array.isArray(raw) ? raw : [];
}

function formatAlternativeOption(alt, index, defaultPart = null) {
  if (typeof alt === 'string' || typeof alt === 'number') {
    const s = String(alt).trim() || `alt-${index}`;
    return {
      id: s,
      value: s,
      label: `替换为 ${s}`,
    };
  }
  if (alt && typeof alt === 'object') {
    const partNo = String(alt.part ?? alt.partNo ?? alt.id ?? defaultPart ?? `alt-${index}`);
    const hasColor = alt.color !== undefined && alt.color !== null;
    const id = hasColor ? `${partNo}@${alt.color}` : partNo;
    const colorSuffix = hasColor ? `（色号 ${alt.color}）` : '';
    const reasonSuffix = typeof alt.reason === 'string' && alt.reason.trim() ? ` — ${alt.reason.trim()}` : '';
    const value = {
      part: partNo,
      ...(hasColor ? { color: alt.color } : {}),
      ...(typeof alt.confidence === 'number' ? { confidence: alt.confidence } : {}),
    };
    return {
      id,
      value,
      label: `替换为 ${partNo}${colorSuffix}${reasonSuffix}`,
    };
  }
  const fallback = `alt-${index}`;
  return { id: fallback, value: fallback, label: `替换为 ${fallback}` };
}

/**
 * 扫描当前多源报告中的高杠杆不确定性，输出按性价比排序且受预算控制的追问清单。
 */
export function scanGrillCandidates({
  photosSet = null,
  model = null,
  diffReport = null,
  preflightReport = null,
  diagnoseReport = null,
  observations = null,
  round = 1,
  maxQuestions = 3,
  maxRounds = 3,
  answeredIds: extraAnswered = [],
  skippedIds: extraSkipped = [],
} = {}) {
  const candidates = [];
  const seenIds = new Set();
  const pushCandidate = (c) => {
    if (!c || !c.id || seenIds.has(c.id)) return;
    seenIds.add(c.id);
    candidates.push(c);
  };

  // 1) anchor：对尚未 user-confirmed 的开场结构/尺度/对称锚生成候选（由 planGrillRound 负责已答/跳过过滤与预算截断）
  if (!hasUserConfirmed(observations, (f) => f.key === 'anchor.symmetry')) {
    pushCandidate({
      id: 'anchor:symmetry',
      category: 'anchor',
      factKey: 'anchor.symmetry',
      cost: 'choice',
      impact: 0.85,
      prompt: '模型左右两半是否应严格镜像对称？（若含单侧不对称外设如驾驶舱武器/天线请选不对称）',
      options: [
        { id: 'symmetric-x', value: 'symmetric-x', label: '左右严格镜像对称' },
        { id: 'asymmetric', value: 'asymmetric', label: '包含左右不对称结构' },
      ],
    });
  }
  if (!hasUserConfirmed(observations, (f) => f.key === 'anchor.scale')) {
    pushCandidate({
      id: 'anchor:scale',
      category: 'anchor',
      factKey: 'anchor.scale',
      cost: 'text',
      impact: 0.78,
      prompt: '请确认模型整体大约尺寸（宽×深×高，单位：乐高颗粒数 stud 或厘米），以便锁定绝对尺度：',
    });
  }
  if (!hasUserConfirmed(observations, (f) => f.key === 'anchor.fidelity')) {
    pushCandidate({
      id: 'anchor:fidelity',
      category: 'anchor',
      factKey: 'anchor.fidelity',
      cost: 'choice',
      impact: 0.65,
      prompt: '本次重建期望达到哪一档还原粒度？',
      options: [
        { id: 'silhouette', value: 'silhouette', label: '外形轮廓与配色一致即可' },
        { id: 'stud-accurate', value: 'stud-accurate', label: '凸点格数与拼砌细节逐件精确' },
      ],
    });
  }

  // 2) mask-disambig：来自 preflightReport 碎片化视角或 diffReport 低 maskMainRatio / degraded
  const maskAlerts = new Map();
  for (const p of asArray(preflightReport?.photos)) {
    if (!p || !p.id) continue;
    const isFrag = p.fragmentation?.verdict === 'fragmented' || p.action === 'fragmented';
    const isFallback = p.action === 'ellipse-fallback' || p.maskPath === 'ellipse-fallback';
    if (isFrag || isFallback) {
      maskAlerts.set(p.id, {
        photoId: p.id,
        mainRatio: p.maskMainRatio ?? p.fragmentation?.main ?? null,
        count: p.components?.count ?? p.fragmentation?.count ?? null,
        isFallback,
      });
    }
  }
  for (const row of normalizeDiffPhotos(diffReport)) {
    const pid = row?.id || row?.photoId;
    if (!pid) continue;
    const mainRatio = row.maskMainRatio ?? row.maskFragmentation?.main ?? null;
    const isFrag = row.maskFragmentation?.verdict === 'fragmented'
      || (typeof mainRatio === 'number' && mainRatio < 0.55)
      || Boolean(row.degraded);
    if (isFrag && !maskAlerts.has(pid)) {
      maskAlerts.set(pid, {
        photoId: pid,
        mainRatio,
        count: row.maskFragmentation?.count ?? null,
        isFallback: row.maskPath === 'ellipse-fallback',
      });
    }
  }
  for (const [pid, info] of maskAlerts) {
    const factKey = `mask.${pid}`;
    if (hasUserConfirmed(observations, (f) => f.key === factKey)) continue;
    const mainPct = info.mainRatio != null ? `${(info.mainRatio * 100).toFixed(1)}%` : '偏低';
    pushCandidate({
      id: `mask-disambig:${pid}`,
      category: 'mask-disambig',
      factKey,
      photoId: pid,
      cost: info.isFallback ? 'photo' : 'choice',
      impact: info.isFallback ? 0.88 : 0.80,
      prompt: `视角 ${pid} 的前景掩膜${info.isFallback ? '退化为椭圆保底' : `碎片化（最大连通块 ${mainPct}）`}，浅色零件可能被白底吞掉。请选择处理方式：`,
      options: [
        { id: 'white-wing-merged', value: 'white-wing-merged', label: '实际是一整块，浅色侧翼被背景吞了' },
        { id: 'true-separate-parts', value: 'true-separate-parts', label: '实物确有分离细小部件（天线/螺旋桨）' },
        { id: 'reshoot-dark-mat', value: 'reshoot-dark-mat', label: '改用深色底垫重拍该视角' },
      ],
    });
  }

  // 3) color-disambig & 4) ab-choice：来自 diffReport 处方
  for (const row of normalizeDiffPhotos(diffReport)) {
    const pid = row?.id || row?.photoId || 'unknown';
    for (let i = 0; i < asArray(row?.prescriptions).length; i++) {
      const rx = row.prescriptions[i];
      if (!rx || !rx.code) continue;
      if (rx.code === 'color-shift') {
        const factKey = `color.${pid}.${i}`;
        if (hasUserConfirmed(observations, (f) => f.key === factKey)) continue;
        const sampled = rx.evidence?.sampled?.name || rx.evidence?.sampled?.color || '实拍采样色';
        const rendered = rx.evidence?.rendered?.name || rx.evidence?.rendered?.color || '当前渲染色';
        pushCandidate({
          id: `color-disambig:${pid}:${i}`,
          category: 'color-disambig',
          factKey,
          photoId: pid,
          region2d: rx.region ?? null,
          cost: 'choice',
          impact: 0.74,
          prompt: `视角 ${pid} 差异区域实拍采样为 ${sampled}，当前模型为 ${rendered}。实际零件颜色更接近哪一种？`,
          options: [
            { id: 'use-sampled', value: rx.evidence?.sampled?.color ?? 'sampled', label: `采用实拍采样色：${sampled}` },
            { id: 'keep-rendered', value: rx.evidence?.rendered?.color ?? 'rendered', label: `保持当前颜色：${rendered}（实拍偏色）` },
          ],
        });
      } else if (rx.code === 'slope-vs-stair' || rx.code === 'missing-hand') {
        const factKey = `ab.${rx.code}.${pid}.${i}`;
        if (hasUserConfirmed(observations, (f) => f.key === factKey)) continue;
        pushCandidate({
          id: `ab-choice:${rx.code}:${pid}:${i}`,
          category: 'ab-choice',
          factKey,
          photoId: pid,
          region2d: rx.region ?? null,
          cost: 'choice',
          impact: 0.82,
          prompt: `视角 ${pid} 检出结构差异（${rx.code}）：${rx.msg}`,
          options: [
            { id: 'apply-prescription', value: 'apply', label: rx.action || '按处方修正模型结构' },
            { id: 'keep-current', value: 'keep', label: '保持现状（该视角实拍存在遮挡/透视）' },
          ],
        });
      }
    }
  }

  // 来自模型 parts[].alternatives / status=uncertain 的 A/B 与颜色消歧
  const uncertainColorParts = [];
  for (const p of asArray(model?.parts)) {
    if (!p || !p.id || p.status === 'confirmed') continue;
    if (Array.isArray(p.alternatives) && p.alternatives.length > 0) {
      const factKey = `ab.part.${p.id}`;
      if (!hasUserConfirmed(observations, (f) => f.key === factKey)) {
        const seenOptIds = new Set([String(p.part)]);
        const altOptions = p.alternatives.map((alt, idx) => {
          const opt = formatAlternativeOption(alt, idx, p.part);
          if (seenOptIds.has(opt.id)) opt.id = `${opt.id}#${idx}`;
          seenOptIds.add(opt.id);
          return opt;
        });
        pushCandidate({
          id: `ab-choice:part:${p.id}`,
          category: 'ab-choice',
          factKey,
          partIds: [p.id],
          cost: 'choice',
          impact: 0.68,
          prompt: `零件 ${p.id}（当前 ${p.part}${p.color != null ? `/色号 ${p.color}` : ''}）存在候选替代件，请确认实际零件型号：`,
          options: [
            { id: String(p.part), value: String(p.part), label: `保持当前 ${p.part}` },
            ...altOptions,
          ],
        });
      }
    } else if (p.status === 'uncertain' && [15, 19, 71, 72].includes(Number(p.color))) {
      uncertainColorParts.push(p.id);
    }
  }
  if (uncertainColorParts.length > 0 && !hasUserConfirmed(observations, (f) => f.key === 'color.uncertain-neutral')) {
    pushCandidate({
      id: 'color-disambig:neutral-group',
      category: 'color-disambig',
      factKey: 'color.uncertain-neutral',
      partIds: uncertainColorParts.slice(0, 12),
      cost: 'choice',
      impact: 0.62,
      prompt: `有 ${uncertainColorParts.length} 个浅色/中性色零件状态为 uncertain（White 15 / Tan 19 / LBG 71），请确认其真实主色：`,
      options: [
        { id: 'white-15', value: 15, label: 'White (15) 纯白' },
        { id: 'tan-19', value: 19, label: 'Tan (19) 沙色' },
        { id: 'lbg-71', value: 71, label: 'Light Bluish Gray (71) 浅蓝灰' },
      ],
    });
  }

  // 5) capture-photo / capture-video：针对悬臂断连/通缝的定向微距补拍 & 缺失开合照片的机关短片
  const seamDiag = diagnoseReport?.seamDiagnosis;
  const detached = asArray(seamDiag?.detachedPairs);
  const throughSeams = asArray(seamDiag?.throughSeams);
  if (detached.length > 0 || throughSeams.length > 0) {
    const seamParts = [...new Set([
      ...detached.flatMap((d) => [d.a, d.b]),
      ...throughSeams.flatMap((s) => asArray(s.partIds || s.parts)),
    ])].filter(Boolean);
    const factKey = 'capture.seam-macro';
    if (!hasUserConfirmed(observations, (f) => f.key === factKey)) {
      const sample = detached[0]
        ? `${detached[0].a}↔${detached[0].b}@${detached[0].seamAxis}=${detached[0].seamCoord}`
        : `${throughSeams[0].axis}=${throughSeams[0].coord ?? throughSeams[0].k}`;
      pushCandidate({
        id: 'capture-photo:seam-macro',
        category: 'capture-photo',
        factKey,
        partIds: seamParts.slice(0, 12),
        cost: 'photo',
        impact: 0.84,
        prompt: `模型接缝处（${sample}）存在断连或通缝，现有视角未能看清交界面跨缝压砖方式，请补拍一张局部特写照片。`,
      });
    }
  }

  const photos = asArray(photosSet?.photos);
  for (const mech of asArray(model?.mechanisms)) {
    if (!mech || !mech.id) continue;
    const hasOpenPhoto = photos.some((ph) => (
      ph && (ph.state === 'open' || ph.state === 'half' || ph.kind === 'interior' || ph.kind === 'module')
      && (!ph.mechanism || ph.mechanism === mech.id)
    ));
    const factKey = `capture.mech.${mech.id}`;
    if (!hasOpenPhoto && !hasUserConfirmed(observations, (f) => f.key === factKey)) {
      pushCandidate({
        id: `capture-video:mech:${mech.id}`,
        category: 'capture-video',
        factKey,
        partIds: asArray(mech.parts),
        cost: 'video',
        impact: 0.85,
        prompt: `机关 ${mech.id} 缺少打开态/内舱照片，请拍摄一段约 3 秒的开合过程短视频（或补拍打开态照片）以确认铰链方向与内部结构。`,
      });
    }
  }

  // 汇总已答/已跳过 id 交给 ledger 排序截断
  const answeredIds = new Set(asArray(extraAnswered).filter(Boolean));
  for (const f of asArray(observations?.lockedFacts)) {
    if (f?.source) answeredIds.add(f.source);
  }
  const skippedIds = new Set(asArray(extraSkipped).filter(Boolean));
  for (const s of asArray(observations?.grillSkipped)) {
    const sid = typeof s === 'string' ? s : s?.id;
    if (sid) skippedIds.add(sid);
  }

  const plan = planGrillRound(candidates, {
    round,
    maxQuestions,
    maxRounds,
    answeredIds: [...answeredIds],
    skippedIds: [...skippedIds],
  });

  return {
    schema: GRILL_SCHEMA,
    round: plan.round,
    maxRounds: plan.maxRounds,
    done: plan.done,
    reason: plan.reason,
    questions: plan.questions,
    deferred: plan.deferred,
    budget: plan.budget,
    totalCandidates: candidates.length,
    skippedCount: plan.filtered.skipped.length,
  };
}

/**
 * 在照片上绘制红色目标框、箭头与中文标注文字，产出带框补拍/确认引导卡 PNG。
 */
export async function renderGrillAnnotationCard(photoBuf, { region = null, arrowFrom = null, label = '', outFile = null } = {}) {
  if (!photoBuf) throw new Error('renderGrillAnnotationCard：缺少 photoBuf 图像数据');
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const rawBuf = typeof photoBuf === 'string' ? fs.readFileSync(photoBuf) : Buffer.from(photoBuf);
  const img = await loadImage(rawBuf);
  const w = img.width || 512;
  const h = img.height || 512;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);

  // 归一化 [0..1] 或像素坐标统一换算
  const isNorm = region
    && Number.isFinite(region.x) && Number.isFinite(region.y)
    && Number.isFinite(region.w) && Number.isFinite(region.h)
    && region.x <= 1.01 && region.y <= 1.01 && region.w <= 1.01 && region.h <= 1.01;
  const rx = region ? (isNorm ? region.x * w : region.x) : w * 0.3;
  const ry = region ? (isNorm ? region.y * h : region.y) : h * 0.3;
  const rw = region ? (isNorm ? region.w * w : region.w) : w * 0.4;
  const rh = region ? (isNorm ? region.h * h : region.h) : h * 0.4;

  const boxX = Math.max(2, Math.min(w - 4, Math.round(rx)));
  const boxY = Math.max(2, Math.min(h - 4, Math.round(ry)));
  const boxW = Math.max(8, Math.min(w - boxX - 2, Math.round(rw)));
  const boxH = Math.max(8, Math.min(h - boxY - 2, Math.round(rh)));

  const strokeW = Math.max(2, Math.round(Math.min(w, h) / 140));
  ctx.fillStyle = 'rgba(239, 68, 68, 0.14)';
  ctx.fillRect(boxX, boxY, boxW, boxH);
  ctx.strokeStyle = '#ef4444';
  ctx.lineWidth = strokeW;
  ctx.strokeRect(boxX, boxY, boxW, boxH);

  // 箭头起点（缺省放在框左上方或右下方留空处）
  const cx = boxX + boxW / 2;
  const cy = boxY + boxH / 2;
  let ax;
  let ay;
  if (Array.isArray(arrowFrom) && arrowFrom.length >= 2) {
    const normArrow = arrowFrom[0] <= 1.01 && arrowFrom[1] <= 1.01;
    ax = normArrow ? arrowFrom[0] * w : arrowFrom[0];
    ay = normArrow ? arrowFrom[1] * h : arrowFrom[1];
  } else {
    ax = boxX > w * 0.28 ? Math.max(18, boxX - Math.round(w * 0.14)) : Math.min(w - 18, boxX + boxW + Math.round(w * 0.14));
    ay = boxY > h * 0.22 ? Math.max(22, boxY - Math.round(h * 0.12)) : Math.min(h - 22, boxY + boxH + Math.round(h * 0.12));
  }

  // 箭头指向框边缘最近点
  const tx = Math.max(boxX, Math.min(boxX + boxW, ax));
  const ty = Math.max(boxY, Math.min(boxY + boxH, ay));
  const targetX = (tx === ax && ty === ay) ? cx : tx;
  const targetY = (tx === ax && ty === ay) ? cy : ty;
  const dx = targetX - ax;
  const dy = targetY - ay;
  const len = Math.hypot(dx, dy);
  if (len >= 4) {
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = strokeW;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(targetX, targetY);
    ctx.stroke();

    const ang = Math.atan2(dy, dx);
    const headLen = Math.max(8, strokeW * 4);
    ctx.fillStyle = '#ef4444';
    ctx.beginPath();
    ctx.moveTo(targetX, targetY);
    ctx.lineTo(targetX - headLen * Math.cos(ang - Math.PI / 6), targetY - headLen * Math.sin(ang - Math.PI / 6));
    ctx.lineTo(targetX - headLen * Math.cos(ang + Math.PI / 6), targetY - headLen * Math.sin(ang + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  }

  if (typeof label === 'string' && label.trim()) {
    const fontSize = Math.max(12, Math.min(22, Math.round(h / 28)));
    ctx.font = `700 ${fontSize}px sans-serif`;
    ctx.textBaseline = 'middle';
    const text = label.trim();
    const tw = Math.ceil(ctx.measureText(text).width);
    const padX = 8;
    const pillW = Math.min(w - 8, tw + padX * 2);
    const pillH = fontSize + 10;
    const px = Math.max(4, Math.min(w - pillW - 4, Math.round(ax - pillW / 2)));
    const py = Math.max(4, Math.min(h - pillH - 4, Math.round(ay - pillH / 2)));
    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.fillRect(px, py, pillW, pillH);
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = Math.max(1, Math.round(strokeW * 0.75));
    ctx.strokeRect(px + 0.5, py + 0.5, pillW - 1, pillH - 1);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, px + padX, py + pillH / 2, pillW - padX * 2);
  }

  const buffer = canvas.toBuffer('image/png');
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, buffer);
  }
  return {
    buffer,
    width: w,
    height: h,
    outFile: outFile ?? null,
    regionPx: { x: boxX, y: boxY, w: boxW, h: boxH },
  };
}
