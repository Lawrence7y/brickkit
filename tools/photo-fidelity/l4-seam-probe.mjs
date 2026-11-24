#!/usr/bin/env node
/**
 * D1 反例复现 / 回归脚本（可直接跑，也可作为交付证据）：
 * 用**内存图像**生成 120×80 白底 + 80×40 红区（映射 4×2 格），
 * A 图中央无缝、B 图在两列格之间加 2 像素深色直线，在 `reconstructFromL4Layers` 上
 * 打印件号/状态/置信度，并输出四类扰动（格线偏移、孤立阴影、凸点弧线、贴纸短线）。
 *
 * 用法：node tools/photo-fidelity/l4-seam-probe.mjs [--json out.json] [--pretty]
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { mergeCatalogParts, validate } from '../../src/core/core.js';
import { reconstructFromL4Layers } from '../../src/core/convert/l4-layers.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

const W_IMG = 120, H_IMG = 80;
const X0 = 20, Y0 = 20, RW = 80, RH = 40;          // 4×2 格的实际区域
const PITCH_X = RW / 4, PITCH_Z = RH / 2;           // 20 × 20 px

/** 造一张 4×2 格的红区图；style 决定加什么扰动 */
function makePng(style) {
  const raw = Buffer.alloc(W_IMG * H_IMG * 4, 255);
  const set = (x, y, v) => {
    if (x < 0 || y < 0 || x >= W_IMG || y >= H_IMG) return;
    const o = (y * W_IMG + x) * 4;
    raw[o] = v; raw[o + 1] = v; raw[o + 2] = v; raw[o + 3] = 255;
  };
  for (let y = Y0; y < Y0 + RH; y++) {
    for (let x = X0; x < X0 + RW; x++) set(x, y, 200);   // 红区：R=G=B? 用统一灰度更稳；颜色由 matchLdrawColors 决定
  }
  // 用真正的红：R=200,G=30,B=30
  for (let y = Y0; y < Y0 + RH; y++) {
    for (let x = X0; x < X0 + RW; x++) {
      const o = (y * W_IMG + x) * 4;
      raw[o] = 200; raw[o + 1] = 30; raw[o + 2] = 30; raw[o + 3] = 255;
    }
  }
  const xSeam = X0 + 2 * PITCH_X;   // 两列格之间（x=2 格线）
  if (style === 'seam') {
    for (let y = Y0; y < Y0 + RH; y++) for (let d = 0; d < 2; d++) set(Math.round(xSeam) + d, y, 60);
  } else if (style === 'seam-offset') {
    // 格线轻微偏移（3 px）+ 1px 细线
    for (let y = Y0; y < Y0 + RH; y++) set(Math.round(xSeam) + 3, y, 90);
  } else if (style === 'shadow') {
    // 孤立阴影：单格内一小块暗斑（不是贯穿线）
    for (let y = Y0 + 6; y < Y0 + 14; y++) for (let x = X0 + 26; x < X0 + 34; x++) set(x, y, 70);
  } else if (style === 'stud-arc') {
    // 凸点圆弧：在每个格中心画一个亮环（宽、短，非直线）
    for (let cz = 0; cz < 2; cz++) {
      for (let cx = 0; cx < 4; cx++) {
        const ccx = X0 + (cx + 0.5) * PITCH_X, ccy = Y0 + (cz + 0.5) * PITCH_Z;
        for (let y = Math.floor(ccy - 7); y <= Math.ceil(ccy + 7); y++) {
          for (let x = Math.floor(ccx - 7); x <= Math.ceil(ccx + 7); x++) {
            const d = Math.hypot(x - ccx, y - ccy);
            if (d > 4.2 && d < 6.2) set(x, y, 245);
          }
        }
      }
    }
  } else if (style === 'sticker-line') {
    // 贴纸短线：落在 x=2 的格线上，但只覆盖 1/4 高度（不得扩成整排缝）
    for (let y = Y0 + 4; y < Y0 + 14; y++) for (let d = 0; d < 2; d++) set(Math.round(xSeam) + d, y, 60);
  }
  return sharp(raw, { raw: { width: W_IMG, height: H_IMG, channels: 4 } }).png().toBuffer();
}

const tmp = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'bk-l4probe-'));
const results = {};
const styles = ['none', 'seam', 'seam-offset', 'shadow', 'stud-arc', 'sticker-line'];
for (const style of styles) {
  const file = `${style}.png`;
  fs.writeFileSync(path.join(tmp, file), await makePng(style));
  const photoSet = {
    format: 'brickbuild-photos',
    version: '0.2',
    photos: [{
      id: style === 'none' ? 'a_no_seam' : 'b_' + style,
      file, kind: 'interior', course: 1, thickness: 3,
      subject: [X0 / W_IMG, Y0 / H_IMG, RW / W_IMG, RH / H_IMG],
    }],
  };
  const res = await reconstructFromL4Layers({ photoSet, photoDir: tmp, dims: { xStuds: 4, zStuds: 2 }, catalog: CAT });
  const val = res.model ? validate(res.model, CAT, { seamAudit: true }) : null;
  results[style] = {
    parts: res.parts.map((p) => ({ part: p.part, at: p.at, rot: p.rot, status: p.status, confidence: p.confidence, seamEvidence: p.seamEvidence ?? null, alternatives: p.alternatives ?? null })),
    stats: res.stats,
    seamDiagnostics: res.layers?.[0]?.seams ?? null,
    validate: val ? { ok: val.ok, errors: val.errors.length, warnings: val.warnings.length } : null,
    meta: res.model?.meta ?? null,
  };
}
fs.rmSync(tmp, { recursive: true, force: true });

if (has('json')) {
  fs.mkdirSync(path.dirname(path.resolve(argOf('json'))), { recursive: true });
  fs.writeFileSync(argOf('json'), JSON.stringify(results, null, 2));
}
const brief = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, {
  parts: v.parts.map((p) => `${p.part}${p.rot ? '@r' + p.rot : ''}(${p.at[0]},${p.at[2]})`).join(' + '),
  status: [...new Set(v.parts.map((p) => p.status))],
  conf: v.parts.map((p) => p.confidence),
  alt: v.parts.map((p) => (p.alternatives || []).length),
  seams: v.seamDiagnostics?.planes ? {
    x: (v.seamDiagnostics.planes.x || []).map((s) => s.k + ':' + s.strength),
    z: (v.seamDiagnostics.planes.z || []).map((s) => s.k + ':' + s.strength),
  } : null,
  stats: v.stats && {
    confirmedCount: v.stats.confirmedCount, inferredCount: v.stats.inferredCount,
    uncertainCount: v.stats.uncertainCount, seamSplitParts: v.stats.seamSplitParts,
    withAlternatives: v.stats.withAlternatives,
  },
  validate: v.validate,
}]));
console.log(has('pretty') ? JSON.stringify(brief, null, 2) : JSON.stringify(brief));
