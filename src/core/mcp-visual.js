/**
 * @fileoverview Visual rendering and photo cropping helpers for MCP/VLM feedback.
 * Provides multi-view collage rendering (`renderModelViews`), cropped photo inspection
 * with original-pixel coordinate rulers (`cropPhotoWithGrid`), and MCP image encoding.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage, GlobalFonts } from '@napi-rs/canvas';

const CJK_FONT_CANDIDATES = ['Microsoft YaHei', 'Noto Sans SC', 'Noto Sans CJK SC', 'PingFang SC', 'SimHei', 'WenQuanYi Micro Hei'];
const INSTALLED_FAMILIES = new Set(GlobalFonts.families.map((f) => f.family));
const HAS_CJK_FONT = CJK_FONT_CANDIDATES.some((f) => INSTALLED_FAMILIES.has(f));
const LABEL_FONT_STACK = `${CJK_FONT_CANDIDATES.map((f) => `"${f}"`).join(', ')}, sans-serif`;
import {
  createRenderSession,
  createCpuRenderSession,
  getModelGeometries,
} from './diff/render-session.js';
import { loadSharp } from './diff/mask-extract.js';
import { homeJointValue } from './mechanism-pose.js';

const DEFAULT_MAX_MCP_BYTES = 1500 * 1024;
const VALID_PRESETS = new Set(['single', 'four-view', 'six-view', 'custom']);
const GRID_STEP_CANDIDATES = [10, 20, 25, 50, 100, 200];

const clampInt = (val, min, max, fallback) => {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};

/**
 * Encodes a PNG buffer for MCP `ImageContent` while enforcing a byte budget.
 * Falls back to quantized PNG, downscaling, and finally JPEG if needed.
 *
 * @param {Buffer} pngBuffer
 * @param {{ maxBytes?: number }} [opts]
 * @returns {Promise<{ mimeType: string, data: string, bytes: number }>}
 */
export async function encodePngForMcp(pngBuffer, { maxBytes = DEFAULT_MAX_MCP_BYTES } = {}) {
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  if (buf.length <= maxBytes) {
    return { mimeType: 'image/png', data: buf.toString('base64'), bytes: buf.length };
  }

  const sharp = await loadSharp();
  let candidate = await sharp(buf).png({ compressionLevel: 9, palette: true }).toBuffer();
  if (candidate.length <= maxBytes) {
    return { mimeType: 'image/png', data: candidate.toString('base64'), bytes: candidate.length };
  }

  const meta = await sharp(buf).metadata();
  const baseW = meta.width || 1024;
  for (const scale of [0.75, 0.55, 0.4, 0.25]) {
    const w = Math.max(64, Math.round(baseW * scale));
    candidate = await sharp(buf)
      .resize({ width: w, withoutEnlargement: true })
      .png({ compressionLevel: 9, palette: true })
      .toBuffer();
    if (candidate.length <= maxBytes) {
      return { mimeType: 'image/png', data: candidate.toString('base64'), bytes: candidate.length };
    }
  }

  for (const quality of [85, 70, 55]) {
    const jpeg = await sharp(buf)
      .resize({ width: Math.min(baseW, 960), withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality })
      .toBuffer();
    if (jpeg.length <= maxBytes || quality === 55) {
      return { mimeType: 'image/jpeg', data: jpeg.toString('base64'), bytes: jpeg.length };
    }
  }

  return { mimeType: 'image/png', data: candidate.toString('base64'), bytes: candidate.length };
}

function resolveViewList(opts) {
  const hasViews = Array.isArray(opts.views) && opts.views.length > 0;
  const hasExplicitAngle = opts.az !== undefined || opts.el !== undefined;
  let preset = opts.preset;
  if (!preset) {
    if (hasViews) preset = 'custom';
    else if (hasExplicitAngle) preset = 'single';
    else preset = 'four-view';
  }
  if (!VALID_PRESETS.has(preset)) {
    throw new Error(`未知 preset: ${preset}（可选 single / four-view / six-view / custom）`);
  }

  if (preset === 'single') {
    const az = Number.isFinite(Number(opts.az)) ? Number(opts.az) : 35;
    const el = Number.isFinite(Number(opts.el)) ? Number(opts.el) : 20;
    return {
      preset,
      cols: 1,
      views: [{ az, el, label: `az=${az}° el=${el}°` }],
    };
  }

  const four = [
    { az: 0, el: 5, label: 'Front (az=0, el=5)' },
    { az: 90, el: 5, label: 'Right (az=90, el=5)' },
    { az: 180, el: 5, label: 'Back (az=180, el=5)' },
    { az: 270, el: 5, label: 'Left (az=270, el=5)' },
  ];
  if (preset === 'four-view') {
    return { preset, cols: 2, views: four };
  }
  if (preset === 'six-view') {
    return {
      preset,
      cols: 3,
      views: [
        ...four,
        { az: 0, el: 88, label: 'Top (az=0, el=88)' },
        { az: 0, el: -88, label: 'Bottom (az=0, el=-88)' },
      ],
    };
  }

  if (!hasViews) {
    throw new Error('preset="custom" 需要提供非空的 views 数组');
  }
  const customViews = opts.views.slice(0, 9).map((v, idx) => {
    const az = Number.isFinite(Number(v?.az)) ? Number(v.az) : 0;
    const el = Number.isFinite(Number(v?.el)) ? Number(v.el) : 5;
    const label = typeof v?.label === 'string' && v.label.trim()
      ? v.label.trim()
      : `View ${idx + 1} (az=${az}, el=${el})`;
    return { az, el, label };
  });
  const cols = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(customViews.length))));
  return { preset, cols, views: customViews };
}

function drawTileGrid(ctx, x0, y0, tileW, tileH) {
  const step = Math.max(32, Math.round(tileW / 8));
  ctx.save();
  ctx.strokeStyle = 'rgba(37, 99, 235, 0.22)';
  ctx.lineWidth = 1;
  ctx.font = '10px sans-serif';
  ctx.fillStyle = 'rgba(30, 58, 138, 0.72)';

  for (let dx = step; dx < tileW; dx += step) {
    const px = x0 + dx + 0.5;
    ctx.beginPath();
    ctx.moveTo(px, y0);
    ctx.lineTo(px, y0 + tileH);
    ctx.stroke();
    ctx.fillText(String(dx), x0 + dx + 2, y0 + 10);
  }
  for (let dy = step; dy < tileH; dy += step) {
    const py = y0 + dy + 0.5;
    ctx.beginPath();
    ctx.moveTo(x0, py);
    ctx.lineTo(x0 + tileW, py);
    ctx.stroke();
    ctx.fillText(String(dy), x0 + 2, y0 + dy - 2);
  }
  ctx.restore();
}

async function renderShotsWithFallback(model, cat, viewList, shotCfg) {
  const { tileW, tileH, ortho, fov, mech, partsFilter, geom, noBrowser } = shotCfg;
  const captureAll = async (session) => {
    const buffers = [];
    for (const v of viewList) {
      const buf = await session.shot({
        az: v.az,
        el: v.el,
        w: tileW,
        h: tileH,
        ortho,
        ...(ortho ? {} : { fov }),
        ...(mech ? { mech } : {}),
        ...(partsFilter ? { partsFilter } : {}),
      });
      buffers.push(buf);
    }
    return buffers;
  };

  if (!noBrowser) {
    let session = null;
    try {
      const baked = geom === 'ldraw' ? await getModelGeometries(model, cat) : null;
      session = await createRenderSession(model, baked);
      const buffers = await captureAll(session);
      const method = geom === 'ldraw' && baked?.parts ? 'ldraw-chromium' : 'param-chromium';
      return { buffers, method, fallbackReason: null };
    } catch (err) {
      const fallbackReason = String(err?.message || err);
      if (session) await session.close().catch(() => {});
      const cpuSession = createCpuRenderSession(model, cat);
      try {
        const buffers = await captureAll(cpuSession);
        return { buffers, method: 'cpu-approx', fallbackReason };
      } finally {
        await cpuSession.close().catch(() => {});
      }
    } finally {
      if (session) await session.close().catch(() => {});
    }
  }

  const cpuSession = createCpuRenderSession(model, cat);
  try {
    const buffers = await captureAll(cpuSession);
    return { buffers, method: 'cpu-approx', fallbackReason: null };
  } finally {
    await cpuSession.close().catch(() => {});
  }
}

/**
 * Renders single-view, four-view, six-view, or custom view collages of a BrickKit model,
 * supporting module/part isolation, mechanism articulation, and optional reference grids.
 *
 * @param {object} model
 * @param {object} cat
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
export async function renderModelViews(model, cat, opts = {}) {
  const { preset, cols, views } = resolveViewList(opts);
  const defaultTile = preset === 'single' ? 512 : 384;
  const tileW = clampInt(opts.width, 64, 1024, defaultTile);
  const tileH = clampInt(opts.height, 64, 1024, tileW);
  const ortho = opts.ortho !== false;
  const fov = Number.isFinite(Number(opts.fov)) ? Number(opts.fov) : 38;
  const geom = opts.geom === 'param' ? 'param' : 'ldraw';
  const noBrowser = Boolean(opts.noBrowser);
  const showGrid = Boolean(opts.showGrid);
  const mech = opts.mech || null;

  let partsFilter = null;
  if (Array.isArray(opts.partIds) && opts.partIds.length > 0) {
    partsFilter = { parts: opts.partIds.map(String) };
  } else if (typeof opts.module === 'string' && opts.module.trim()) {
    partsFilter = { module: opts.module.trim() };
  }

  const { buffers, method, fallbackReason } = await renderShotsWithFallback(
    model,
    cat,
    views,
    { tileW, tileH, ortho, fov, mech, partsFilter, geom, noBrowser },
  );

  const headerH = 24;
  const rows = Math.ceil(views.length / cols);
  const canvasW = cols * tileW;
  const canvasH = rows * (headerH + tileH);
  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvasW, canvasH);

  const badgeParts = [];
  if (partsFilter?.module) badgeParts.push(`mod:${partsFilter.module}`);
  else if (partsFilter?.parts) badgeParts.push(`parts:${partsFilter.parts.length}`);
  if (mech) badgeParts.push(typeof mech === 'string' ? `mech:${mech}` : 'mech');
  const badge = badgeParts.length ? ` [${badgeParts.join(' ')}]` : '';

  for (let i = 0; i < views.length; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x0 = col * tileW;
    const y0 = row * (headerH + tileH);

    ctx.fillStyle = '#f3f4f6';
    ctx.fillRect(x0, y0, tileW, headerH);
    ctx.fillStyle = '#111827';
    ctx.font = 'bold 13px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${views[i].label}${badge}`, x0 + 8, y0 + headerH / 2, Math.max(16, tileW - 16));

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x0, y0 + headerH, tileW, tileH);

    const img = await loadImage(buffers[i]);
    const scale = Math.min(tileW / Math.max(1, img.width), tileH / Math.max(1, img.height));
    const dw = Math.max(1, Math.round(img.width * scale));
    const dh = Math.max(1, Math.round(img.height * scale));
    const dx = x0 + Math.floor((tileW - dw) / 2);
    const dy = y0 + headerH + Math.floor((tileH - dh) / 2);
    ctx.drawImage(img, dx, dy, dw, dh);

    if (showGrid) {
      drawTileGrid(ctx, x0, y0 + headerH, tileW, tileH);
    }

    ctx.strokeStyle = '#d1d5db';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, tileW - 1, headerH + tileH - 1);
  }

  const pngBuffer = canvas.toBuffer('image/png');
  if (opts.outPath) {
    const absOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, pngBuffer);
  }

  return {
    ok: true,
    method,
    fallbackReason,
    preset,
    width: canvasW,
    height: canvasH,
    tileWidth: tileW,
    tileHeight: tileH,
    partsFilter,
    mech,
    views: views.map((v) => ({ az: v.az, el: v.el, label: v.label })),
    ...(opts.outPath ? { file: opts.outPath } : {}),
    pngBuffer,
  };
}

function chooseGridStep(cropW, explicitStep) {
  const n = Number(explicitStep);
  if (Number.isInteger(n) && n >= 4) return n;
  let bestStep = GRID_STEP_CANDIDATES[GRID_STEP_CANDIDATES.length - 1];
  let bestDiff = Infinity;
  for (const s of GRID_STEP_CANDIDATES) {
    const lines = cropW / s;
    const diff = Math.abs(lines - 8);
    if (lines >= 4 && lines <= 14 && diff < bestDiff) {
      bestDiff = diff;
      bestStep = s;
    }
  }
  if (bestDiff < Infinity) return bestStep;
  for (const s of GRID_STEP_CANDIDATES) {
    const diff = Math.abs(cropW / s - 8);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestStep = s;
    }
  }
  return bestStep;
}

/**
 * Crops and enlarges a region of a photograph with optional original-pixel coordinate grid lines.
 *
 * @param {string} photoPath
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
export async function cropPhotoWithGrid(photoPath, opts = {}) {
  const absPhoto = path.resolve(photoPath);
  if (!fs.existsSync(absPhoto)) {
    throw new Error(`找不到照片文件：${photoPath}`);
  }
  const photoBuf = fs.readFileSync(absPhoto);
  const sharp = await loadSharp();
  const { data: orientedPng, info: orientedInfo } = await sharp(photoBuf)
    .rotate()
    .png()
    .toBuffer({ resolveWithObject: true });

  const srcW = orientedInfo.width;
  const srcH = orientedInfo.height;
  let rx = 0;
  let ry = 0;
  let rw = srcW;
  let rh = srcH;

  if (opts.rect && typeof opts.rect === 'object') {
    rx = Math.round(Number(opts.rect.x) || 0);
    ry = Math.round(Number(opts.rect.y) || 0);
    rw = Math.round(Number(opts.rect.w) || 0);
    rh = Math.round(Number(opts.rect.h) || 0);
  } else if (Array.isArray(opts.rectNorm) && opts.rectNorm.length === 4) {
    const [nx, ny, nw, nh] = opts.rectNorm.map(Number);
    if (![nx, ny, nw, nh].every(Number.isFinite)) {
      throw new Error('rectNorm 必须是 4 个有限数字 [x, y, w, h]');
    }
    rx = Math.round(nx * srcW);
    ry = Math.round(ny * srcH);
    rw = Math.round(nw * srcW);
    rh = Math.round(nh * srcH);
  }

  const x0 = Math.max(0, Math.min(srcW - 1, rx));
  const y0 = Math.max(0, Math.min(srcH - 1, ry));
  const x1 = Math.max(x0, Math.min(srcW, rx + rw));
  const y1 = Math.max(y0, Math.min(srcH, ry + rh));
  const cropW = x1 - x0;
  const cropH = y1 - y0;
  if (cropW < 4 || cropH < 4) {
    throw new Error(`裁切区域过小或越界：${JSON.stringify({ x: x0, y: y0, w: cropW, h: cropH })}（原图 ${srcW}x${srcH}）`);
  }

  const maxWidth = clampInt(opts.maxWidth, 128, 1600, 768);
  const scale = Math.min(maxWidth / cropW, (maxWidth * 2) / cropH);
  const outW = Math.max(4, Math.round(cropW * scale));
  const outH = Math.max(4, Math.round(cropH * scale));

  const croppedPng = await sharp(orientedPng)
    .extract({ left: x0, top: y0, width: cropW, height: cropH })
    .resize({ width: outW, height: outH, fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .png()
    .toBuffer();

  const showGrid = opts.showGrid !== false;
  const gridStep = showGrid ? chooseGridStep(cropW, opts.gridStep) : null;
  let finalBuf = croppedPng;

  if (showGrid) {
    const margin = 28;
    const canvas = createCanvas(margin + outW, margin + outH);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#f9fafb';
    ctx.fillRect(0, 0, margin + outW, margin + outH);

    const cropImg = await loadImage(croppedPng);
    ctx.drawImage(cropImg, margin, margin, outW, outH);

    ctx.font = '10px monospace';
    const firstX = Math.ceil(x0 / gridStep) * gridStep;
    for (let gx = firstX; gx < x1; gx += gridStep) {
      const px = margin + ((gx - x0) / cropW) * outW;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, margin);
      ctx.lineTo(px, margin + outH);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(14, 165, 233, 0.85)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(px, margin - 4);
      ctx.lineTo(px, margin + outH);
      ctx.stroke();

      ctx.fillStyle = '#111827';
      ctx.textBaseline = 'top';
      ctx.fillText(String(gx), px + 2, 4);
    }

    const firstY = Math.ceil(y0 / gridStep) * gridStep;
    for (let gy = firstY; gy < y1; gy += gridStep) {
      const py = margin + ((gy - y0) / cropH) * outH;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(margin, py);
      ctx.lineTo(margin + outW, py);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(14, 165, 233, 0.85)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(margin - 4, py);
      ctx.lineTo(margin + outW, py);
      ctx.stroke();

      ctx.fillStyle = '#111827';
      ctx.textBaseline = 'top';
      ctx.fillText(String(gy), 2, py + 2);
    }

    ctx.strokeStyle = '#9ca3af';
    ctx.lineWidth = 1;
    ctx.strokeRect(margin + 0.5, margin + 0.5, outW - 1, outH - 1);
    finalBuf = canvas.toBuffer('image/png');
  }

  if (opts.outPath) {
    const absOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, finalBuf);
  }

  return {
    ok: true,
    sourceSize: { w: srcW, h: srcH },
    cropRect: { x: x0, y: y0, w: cropW, h: cropH },
    outSize: { w: outW, h: outH },
    gridStep,
    ...(opts.outPath ? { file: opts.outPath } : {}),
    pngBuffer: finalBuf,
  };
}

/**
 * Generates a side-by-side comparison PNG (Photo | Aligned Render) with worst-region
 * and custom-region boxes overlaid for `region_diagnose`.
 *
 * @param {{ pRgba: Uint8Array, rRgba: Uint8Array, W: number, H: number, diagnosis: object }} params
 * @returns {Buffer}
 */
export function renderRegionComparisonPng({ pRgba, rRgba, W, H, diagnosis }) {
  const pad = 12;
  const headerH = 26;
  const canvasW = W * 2 + pad;
  const canvasH = H + headerH;
  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvasW, canvasH);

  ctx.fillStyle = '#f3f4f6';
  ctx.fillRect(0, 0, W, headerH);
  ctx.fillRect(W + pad, 0, W, headerH);
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 13px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText('Photo (real)', 8, headerH / 2);
  ctx.fillText('Aligned Render (model)', W + pad + 8, headerH / 2);

  const drawBuffer = (rgba, dx) => {
    const tmp = createCanvas(W, H);
    const tctx = tmp.getContext('2d');
    const imgData = tctx.createImageData(W, H);
    imgData.data.set(rgba.subarray(0, W * H * 4));
    tctx.putImageData(imgData, 0, 0);
    ctx.drawImage(tmp, dx, headerH);
  };
  drawBuffer(pRgba, 0);
  drawBuffer(rRgba, W + pad);

  const drawRegionBox = (reg, color, labelPrefix = '') => {
    if (!reg || !reg.bbox) return;
    const { x0, y0, x1, y1 } = reg.bbox;
    const bw = Math.max(2, x1 - x0 + 1);
    const bh = Math.max(2, y1 - y0 + 1);
    const shiftStr = reg.estimatedShiftY != null ? ` dy=${reg.estimatedShiftY > 0 ? '+' : ''}${reg.estimatedShiftY}px` : '';
    const text = `${labelPrefix}${reg.name}${shiftStr}`;
    for (const offX of [0, W + pad]) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.strokeRect(offX + x0 + 0.5, headerH + y0 + 0.5, bw, bh);
      ctx.font = 'bold 11px monospace';
      const tw = ctx.measureText(text).width + 6;
      const ly = Math.max(headerH, headerH + y0 - 15);
      ctx.fillStyle = color;
      ctx.fillRect(offX + x0, ly, tw, 15);
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, offX + x0 + 3, ly + 7.5);
    }
  };

  for (const wReg of (diagnosis?.worstRegions || []).slice(0, 2)) {
    drawRegionBox(wReg, '#dc2626', '!');
  }
  if (diagnosis?.customRegion && diagnosis.customRegion.active) {
    drawRegionBox(diagnosis.customRegion, '#2563eb', '*');
  }

  return canvas.toBuffer('image/png');
}

function extractConnectorBadges(def) {
  if (!def || typeof def !== 'object') return [];
  const badges = [];
  const push = (tag) => { if (!badges.includes(tag)) badges.push(tag); };
  if (
    (Array.isArray(def.sideStuds) && def.sideStuds.length > 0)
    || def.kind === 'snot'
    || def.kind === 'bracket'
    || (Array.isArray(def.sideFaces) && def.sideFaces.length > 0)
  ) {
    push('SNOT');
  }
  if ((Array.isArray(def.clips) && def.clips.length > 0) || def.kind === 'clip') push('clip');
  if ((Array.isArray(def.bars) && def.bars.length > 0) || def.kind === 'bar' || def.kind === 'barplate') push('bar');
  if ((Array.isArray(def.pins) && def.pins.length > 0) || (typeof def.pins === 'number' && def.pins > 0) || def.kind === 'pin') push('pin');
  if (
    (Array.isArray(def.holes) && def.holes.length > 0)
    || (typeof def.holes === 'number' && def.holes > 0)
    || (Array.isArray(def.axleHoles) && def.axleHoles.length > 0)
    || (typeof def.axleHoles === 'number' && def.axleHoles > 0)
  ) {
    push('hole');
  }
  if ((Array.isArray(def.balls) && def.balls.length > 0) || (Array.isArray(def.sockets) && def.sockets.length > 0)) push('ball');
  if (def.hinge) push('hinge');
  return badges.slice(0, 3);
}

/**
 * Renders a labeled visual part-picking contact sheet (3/4 + Top views per candidate)
 * in a single render session (Chromium LDraw with CPU fallback) for VLM part selection.
 *
 * @param {Array<string|object>} items
 * @param {object} cat
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
export async function renderCatalogContactSheet(items, cat, opts = {}) {
  const limit = clampInt(opts.limit, 1, 12, 8);
  const rawColor = opts.color;
  const defaultColor = (Number.isInteger(rawColor) && (!cat?.colors || cat.colors[String(rawColor)])) ? rawColor : 71;
  const tileSize = clampInt(opts.tileSize, 96, 320, 160);
  const dualView = opts.dualView !== false;
  const geom = opts.geom === 'param' ? 'param' : 'ldraw';
  const noBrowser = Boolean(opts.noBrowser);

  const entries = [];
  const seenParts = new Set();
  for (const item of items || []) {
    const norm = typeof item === 'string'
      ? { part: item }
      : { ...(item || {}), part: String(item?.part || item?.partId || '') };
    const partId = norm.part.trim();
    if (!partId || seenParts.has(partId) || !cat?.parts?.[partId]) continue;
    seenParts.add(partId);
    entries.push({ ...norm, part: partId });
    if (entries.length >= limit) break;
  }
  if (!entries.length) {
    throw new Error('renderCatalogContactSheet：没有可渲染的有效目录零件');
  }

  const cols = clampInt(opts.cols, 1, Math.min(4, entries.length), Math.min(dualView ? 2 : 4, entries.length));
  const syntheticModel = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'catalog-contact-sheet', front: '+z' },
    parts: entries.map((e, idx) => ({
      id: `c${idx}`,
      part: e.part,
      color: (Number.isInteger(e.color) && (!cat?.colors || cat.colors[String(e.color)])) ? e.color : defaultColor,
      at: [0, 0, 0],
      rot: 0,
      up: '+y',
      step: 1,
    })),
  };

  const captureAll = async (session) => {
    const out = [];
    for (let idx = 0; idx < entries.length; idx++) {
      const partsFilter = { parts: [`c${idx}`] };
      const isoBuf = await session.shot({
        az: 38, el: 28, w: tileSize, h: tileSize, ortho: true, partsFilter,
      });
      const topBuf = dualView
        ? await session.shot({
            az: 0, el: 88, w: tileSize, h: tileSize, ortho: true, partsFilter,
          })
        : null;
      out.push({ isoBuf, topBuf });
    }
    return out;
  };

  let shots;
  let method;
  let fallbackReason = null;
  if (!noBrowser) {
    let session = null;
    try {
      const baked = geom === 'ldraw' ? await getModelGeometries(syntheticModel, cat) : null;
      session = await createRenderSession(syntheticModel, baked);
      shots = await captureAll(session);
      method = geom === 'ldraw' && baked?.parts ? 'ldraw-chromium' : 'param-chromium';
    } catch (err) {
      fallbackReason = String(err?.message || err);
      if (session) {
        await session.close().catch(() => {});
        session = null;
      }
      const cpuSession = createCpuRenderSession(syntheticModel, cat);
      try {
        shots = await captureAll(cpuSession);
        method = 'cpu-approx';
      } finally {
        await cpuSession.close().catch(() => {});
      }
    } finally {
      if (session) await session.close().catch(() => {});
    }
  } else {
    const cpuSession = createCpuRenderSession(syntheticModel, cat);
    try {
      shots = await captureAll(cpuSession);
      method = 'cpu-approx';
    } finally {
      await cpuSession.close().catch(() => {});
    }
  }

  const gap = 8;
  const headerH = 24;
  const footerH = 34;
  const cardW = dualView ? tileSize * 2 + 4 : tileSize;
  const cardH = headerH + tileSize + footerH;
  const rows = Math.ceil(entries.length / cols);
  const canvasW = cols * cardW + (cols + 1) * gap;
  const canvasH = rows * cardH + (rows + 1) * gap;

  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvasW, canvasH);

  const drawCenteredTile = async (buf, rx, ry, rw, rh, tagLabel) => {
    const img = await loadImage(buf);
    const scale = Math.min(rw / Math.max(1, img.width), rh / Math.max(1, img.height));
    const dw = Math.max(1, Math.round(img.width * scale));
    const dh = Math.max(1, Math.round(img.height * scale));
    const dx = rx + Math.floor((rw - dw) / 2);
    const dy = ry + Math.floor((rh - dh) / 2);
    ctx.drawImage(img, dx, dy, dw, dh);
    if (tagLabel) {
      ctx.fillStyle = 'rgba(107, 114, 128, 0.85)';
      ctx.font = 'bold 9px monospace';
      ctx.textBaseline = 'top';
      ctx.fillText(tagLabel, rx + 4, ry + 3);
    }
  };

  const metadataParts = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const def = cat.parts[e.part];
    const badges = extractConnectorBadges(def);
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x0 = gap + col * (cardW + gap);
    const y0 = gap + row * (cardH + gap);

    // Header
    ctx.fillStyle = '#f3f4f6';
    ctx.fillRect(x0, y0, cardW, headerH);

    let badgeReserved = 6;
    if (e.badge) {
      ctx.font = 'bold 10px monospace';
      const bText = String(e.badge);
      const pillW = Math.ceil(ctx.measureText(bText).width) + 10;
      const pillH = 16;
      const px = x0 + cardW - pillW - 5;
      const py = y0 + Math.floor((headerH - pillH) / 2);
      ctx.fillStyle = e.badgeColor || '#059669';
      ctx.fillRect(px, py, pillW, pillH);
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'middle';
      ctx.fillText(bText, px + 5, y0 + headerH / 2);
      badgeReserved = pillW + 12;
    }

    const titleText = `#${i + 1} ${e.part}`;
    ctx.font = 'bold 12px monospace';
    ctx.fillStyle = '#111827';
    ctx.textBaseline = 'middle';
    const titleMaxW = Math.max(40, cardW - badgeReserved - 8);
    ctx.fillText(titleText, x0 + 6, y0 + headerH / 2, titleMaxW);
    const titleW = Math.min(titleMaxW, ctx.measureText(titleText).width);

    if (badges.length) {
      const tagStr = badges.join(' ');
      const avail = cardW - badgeReserved - titleW - 14;
      if (avail > 20) {
        ctx.font = 'bold 10px monospace';
        ctx.fillStyle = '#1d4ed8';
        ctx.fillText(tagStr, x0 + 10 + titleW, y0 + headerH / 2, avail);
      }
    }

    // Body (#ffffff painted behind transparent PNG)
    const bodyY = y0 + headerH;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x0, bodyY, cardW, tileSize);

    await drawCenteredTile(shots[i].isoBuf, x0, bodyY, tileSize, tileSize, dualView ? '3/4' : null);
    if (dualView && shots[i].topBuf) {
      ctx.fillStyle = '#e5e7eb';
      ctx.fillRect(x0 + tileSize + 1, bodyY + 4, 2, tileSize - 8);
      await drawCenteredTile(shots[i].topBuf, x0 + tileSize + 4, bodyY, tileSize, tileSize, 'TOP');
    }

    // Footer
    const footY = bodyY + tileSize;
    ctx.fillStyle = '#fafafa';
    ctx.fillRect(x0, footY, cardW, footerH);
    ctx.fillStyle = '#e5e7eb';
    ctx.fillRect(x0, footY, cardW, 1);

    const sx = def.size?.[0] ?? '?';
    const sz = def.size?.[1] ?? '?';
    const h = def.h ?? 3;
    const kind = def.kind || def.category || 'brick';
    const line1 = `${sx}x${sz}x${h}p · ${kind}${e.sublabel ? ` · ${e.sublabel}` : ''}`;
    const line2 = e.label || (HAS_CJK_FONT ? (def.zh || def.name || e.part) : (def.name || def.zh || e.part));

    ctx.textBaseline = 'middle';
    ctx.font = `11px ${LABEL_FONT_STACK}`;
    ctx.fillStyle = '#374151';
    ctx.fillText(line1, x0 + 6, footY + 10, cardW - 12);
    ctx.fillStyle = '#111827';
    ctx.fillText(line2, x0 + 6, footY + 24, cardW - 12);

    ctx.strokeStyle = '#d1d5db';
    ctx.lineWidth = 1;
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, cardW - 1, cardH - 1);

    metadataParts.push({
      rank: i + 1,
      part: e.part,
      size: def.size || null,
      h: def.h ?? null,
      kind,
      zh: def.zh || null,
      name: def.name || null,
      badges,
      ...(e.badge ? { badge: e.badge } : {}),
    });
  }

  const pngBuffer = canvas.toBuffer('image/png');
  if (opts.outPath) {
    const absOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, pngBuffer);
  }

  return {
    ok: true,
    method,
    fallbackReason,
    count: entries.length,
    dualView,
    width: canvasW,
    height: canvasH,
    color: defaultColor,
    parts: metadataParts,
    ...(opts.outPath ? { file: opts.outPath } : {}),
    pngBuffer,
  };
}

/**
 * 机关预览的闭合/打开姿态角（与查看器/校验同一口径，见 core/mechanism-pose）：
 *   · 闭合 = 模型声明的初始姿态（default > restAngle > range 下界）。
 *     MCP 的 manageMechanism 写入的 default 仍然优先（显式指定闭合角的行为不变）；
 *     旧实现只认 default，restAngle-only 的铰链会从“未旋转”起算，预览的两张图都错位。
 *   · 打开 = 离闭合更远的行程端点（removable 固定 1，无 range 时仍为 60°，与旧行为一致）。
 *
 * @param {object} mechEntry 模型里的 mechanisms[] 条目
 * @returns {{closedVal:number, openVal:number}}
 */
export function mechanismPreviewAngles(mechEntry) {
  if (!mechEntry || typeof mechEntry !== 'object') return { closedVal: 0, openVal: 0 };
  const closedVal = homeJointValue(mechEntry);
  let openVal;
  if (mechEntry.type === 'removable') {
    openVal = 1;
  } else if (Array.isArray(mechEntry.range) && mechEntry.range.length === 2) {
    const [lo, hi] = mechEntry.range;
    openVal = Math.abs(hi - closedVal) >= Math.abs(lo - closedVal) ? hi : lo;
  } else {
    openVal = 60;
  }
  return { closedVal, openVal };
}

/**
 * Renders a 2-panel side-by-side [Closed | Open] preview PNG for a declared mechanism.
 *
 * @param {object} model
 * @param {object} cat
 * @param {object} mechEntry
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
export async function renderMechanismPreview(model, cat, mechEntry, opts = {}) {
  if (!mechEntry || !mechEntry.id) {
    throw new Error('renderMechanismPreview：缺少有效的 mechanism 条目');
  }
  const { closedVal, openVal } = mechanismPreviewAngles(mechEntry);

  const az = Number.isFinite(Number(opts.az)) ? Number(opts.az) : 35;
  const el = Number.isFinite(Number(opts.el)) ? Number(opts.el) : 25;
  const tileW = clampInt(opts.width, 128, 640, 320);
  const tileH = tileW;
  const geom = opts.geom === 'param' ? 'param' : 'ldraw';
  const noBrowser = Boolean(opts.noBrowser);

  const capturePair = async (session) => {
    const closedBuf = await session.shot({
      az, el, w: tileW, h: tileH, ortho: true, mech: { [mechEntry.id]: closedVal },
    });
    const openBuf = await session.shot({
      az, el, w: tileW, h: tileH, ortho: true, mech: { [mechEntry.id]: openVal },
    });
    return [closedBuf, openBuf];
  };

  let bufs;
  let method;
  let fallbackReason = null;
  if (!noBrowser) {
    let session = null;
    try {
      const baked = geom === 'ldraw' ? await getModelGeometries(model, cat) : null;
      session = await createRenderSession(model, baked);
      bufs = await capturePair(session);
      method = geom === 'ldraw' && baked?.parts ? 'ldraw-chromium' : 'param-chromium';
    } catch (err) {
      fallbackReason = String(err?.message || err);
      if (session) {
        await session.close().catch(() => {});
        session = null;
      }
      const cpuSession = createCpuRenderSession(model, cat);
      try {
        bufs = await capturePair(cpuSession);
        method = 'cpu-approx';
      } finally {
        await cpuSession.close().catch(() => {});
      }
    } finally {
      if (session) await session.close().catch(() => {});
    }
  } else {
    const cpuSession = createCpuRenderSession(model, cat);
    try {
      bufs = await capturePair(cpuSession);
      method = 'cpu-approx';
    } finally {
      await cpuSession.close().catch(() => {});
    }
  }

  const pad = 8;
  const headerH = 24;
  const canvasW = tileW * 2 + pad;
  const canvasH = headerH + tileH;
  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvasW, canvasH);

  const panels = [
    { x0: 0, buf: bufs[0], label: `Closed (${mechEntry.id}=${closedVal})` },
    { x0: tileW + pad, buf: bufs[1], label: `Open (${mechEntry.id}=${openVal})` },
  ];

  for (const p of panels) {
    ctx.fillStyle = '#f3f4f6';
    ctx.fillRect(p.x0, 0, tileW, headerH);
    ctx.fillStyle = '#111827';
    ctx.font = 'bold 12px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.label, p.x0 + 8, headerH / 2, tileW - 16);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(p.x0, headerH, tileW, tileH);

    const img = await loadImage(p.buf);
    const scale = Math.min(tileW / Math.max(1, img.width), tileH / Math.max(1, img.height));
    const dw = Math.max(1, Math.round(img.width * scale));
    const dh = Math.max(1, Math.round(img.height * scale));
    const dx = p.x0 + Math.floor((tileW - dw) / 2);
    const dy = headerH + Math.floor((tileH - dh) / 2);
    ctx.drawImage(img, dx, dy, dw, dh);

    ctx.strokeStyle = '#d1d5db';
    ctx.lineWidth = 1;
    ctx.strokeRect(p.x0 + 0.5, 0.5, tileW - 1, canvasH - 1);
  }

  const pngBuffer = canvas.toBuffer('image/png');
  if (opts.outPath) {
    const absOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, pngBuffer);
  }

  return {
    ok: true,
    method,
    fallbackReason,
    mechanismId: mechEntry.id,
    closedVal,
    openVal,
    width: canvasW,
    height: canvasH,
    ...(opts.outPath ? { file: opts.outPath } : {}),
    pngBuffer,
  };
}
