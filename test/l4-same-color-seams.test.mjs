import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { reconstructFromL4Layers } from '../src/core/convert/l4-layers.js';
import { detectGridSeamGradients } from '../src/core/convert/l4-seams.js';

const ROOT = process.cwd();
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

// 120×80 白底 + 80×40 红区 → 4×2 格（每格 20×20 px），与计划 D1 的受控样例一致
const IMG_W = 120, IMG_H = 80;
const RECT = { x: 20, y: 20, w: 80, h: 40 };
const PITCH_X = RECT.w / 4;
const PITCH_Z = RECT.h / 2;
const SEAM_X = RECT.x + 2 * PITCH_X;

/** 生成受控样例图；`style` 决定叠加哪种缝/扰动 */
async function makeSample(style) {
  const raw = Buffer.alloc(IMG_W * IMG_H * 4, 255);
  const set = (x, y, r, g, b) => {
    const xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= IMG_W || yi >= IMG_H) return;
    const o = (yi * IMG_W + xi) * 4;
    raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
  };
  for (let y = RECT.y; y < RECT.y + RECT.h; y++) {
    for (let x = RECT.x; x < RECT.x + RECT.w; x++) set(x, y, 200, 30, 30);
  }
  if (style === 'seam') {
    for (let y = RECT.y; y < RECT.y + RECT.h; y++) for (let d = 0; d < 2; d++) set(SEAM_X + d, y, 60, 60, 60);
  } else if (style === 'seam-offset') {
    // 格线轻微偏移 + 仅 1 px 的细缝
    for (let y = RECT.y; y < RECT.y + RECT.h; y++) set(SEAM_X + 3, y, 90, 90, 90);
  } else if (style === 'sticker-line') {
    // 落在格线上、但只覆盖 1/4 高度的短线：不得扩成整排
    for (let y = RECT.y + 4; y < RECT.y + 14; y++) for (let d = 0; d < 2; d++) set(SEAM_X + d, y, 60, 60, 60);
  } else if (style === 'stud-arc') {
    // 每格中心画亮环（宽、短、弯曲 ⇒ 不应当成贯穿缝）
    for (let cz = 0; cz < 2; cz++) {
      for (let cx = 0; cx < 4; cx++) {
        const ccx = RECT.x + (cx + 0.5) * PITCH_X;
        const ccy = RECT.y + (cz + 0.5) * PITCH_Z;
        for (let y = Math.floor(ccy - 8); y <= Math.ceil(ccy + 8); y++) {
          for (let x = Math.floor(ccx - 8); x <= Math.ceil(ccx + 8); x++) {
            const d = Math.hypot(x - ccx, y - ccy);
            if (d > 4.2 && d < 6.2) set(x, y, 245, 245, 245);
          }
        }
      }
    }
  } else if (style === 'shadow') {
    // 孤立阴影：单格内一小块暗斑（不是贯穿线）
    for (let y = RECT.y + 6; y < RECT.y + 14; y++) for (let x = RECT.x + 26; x < RECT.x + 34; x++) set(x, y, 70, 70, 70);
  }
  return sharp(raw, { raw: { width: IMG_W, height: IMG_H, channels: 4 } }).png().toBuffer();
}

async function reconstruct(style, opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-l4seam-'));
  const file = `${style}.png`;
  fs.writeFileSync(path.join(tmp, file), await makeSample(style));
  const photoSet = {
    format: 'brickbuild-photos',
    version: '0.2',
    photos: [{
      id: `l4_${style}`,
      file,
      kind: 'interior',
      course: 1,
      thickness: 3,
      subject: [RECT.x / IMG_W, RECT.y / IMG_H, RECT.w / IMG_W, RECT.h / IMG_H],
      ...(opts.photoExtra || {}),
    }],
  };
  const res = await reconstructFromL4Layers({
    photoSet,
    photoDir: tmp,
    dims: { xStuds: 4, zStuds: 2 },
    catalog: CAT,
    ...(opts.l4Extra || {}),
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  return res;
}

test('L4-seam.1: 清晰的同色贯穿缝必须改变选件（4×2 整砖 → 缝处二分），无缝时优先整砖', async () => {
  const none = await reconstruct('none');
  const seam = await reconstruct('seam');

  // 无缝：优先整砖（同色、无边缘证据）
  assert.equal(none.parts.length, 1, `无缝应优先整砖，实际 ${JSON.stringify(none.parts.map((p) => p.part))}`);
  assert.equal(none.parts[0].part, '3001', `无缝应为 4×2 整砖，实际 ${none.parts[0].part}`);
  assert.notEqual(none.parts[0].status, 'confirmed', '无缝不足以确认件号');

  // 有缝：必须拆开，且没有任何一件跨过 x=2 这条缝
  assert.ok(seam.parts.length >= 2, `清晰缝应使跨缝整砖落选，实际 ${JSON.stringify(seam.parts.map((p) => p.part))}`);
  const xs = seam.parts.map((p) => p.at[0]);
  assert.ok(!xs.includes(0) || seam.parts.every((p) => p.at[0] + (p.rot === 90 ? p.at[2] * 0 + 1 : 2) <= 2 || p.at[0] >= 2),
    '不得有零件跨越 x=2 的缝平面');
  // 每件都被登记了缝证据
  assert.ok(seam.parts.some((p) => Array.isArray(p.seamEvidence) && p.seamEvidence.length > 0), '分件应带 seamEvidence');
  assert.notEqual(seam.parts[0].status, 'confirmed', '推断件不得标 confirmed');

  // 两者都必须物理合法
  for (const res of [none, seam]) {
    const v = validate(res.model, CAT, { seamAudit: true });
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    assert.equal(v.errors.length, 0);
  }
});

test('L4-seam.2: 格线轻微偏移的细缝仍可检出；贴纸短线/凸点弧线/孤立阴影不得被判成贯穿缝', async () => {
  const offset = await reconstruct('seam-offset');
  assert.ok(offset.layers[0].seams.planes.x.length > 0, '格线偏移 3 px 的细缝应仍被检出');
  assert.ok(offset.parts.length >= 2, `偏移细缝也应参与分件，实际 ${JSON.stringify(offset.parts.map((p) => p.part))}`);

  for (const style of ['sticker-line', 'stud-arc', 'shadow']) {
    const res = await reconstruct(style);
    const planes = res.layers[0].seams.planes;
    assert.equal(planes.x.length, 0, `${style} 不得被判成 x 向贯穿缝：${JSON.stringify(planes.x)}`);
    assert.equal(planes.z.length, 0, `${style} 不得被判成 z 向贯穿缝：${JSON.stringify(planes.z)}`);
    assert.ok(res.parts.every((p) => p.status !== 'confirmed'), `${style} 不得产生高置信确认`);
    const v = validate(res.model, CAT, { seamAudit: true });
    assert.equal(v.ok, true, `${style}: ${JSON.stringify(v.errors)}`);
  }
});

test('L4-seam.3: 弱证据保留候选（alternatives）与 uncertain，不给出恒定高置信', async () => {
  const res = await reconstruct('none');
  // 无缝时该件既没有缝证据也没有颜色边界 ⇒ uncertain，且置信度不是 0.95 这种"统一值"
  assert.equal(res.parts[0].status, 'uncertain');
  assert.ok(res.parts[0].confidence < 0.9, `弱证据不应给高置信，实际 ${res.parts[0].confidence}`);
  assert.ok(res.stats.statusBasis.includes('uncertain') || res.stats.statusBasis.includes('证据'));
  // 统计口径完整
  assert.equal(res.stats.confirmedCount + res.stats.inferredCount + res.stats.uncertainCount, res.stats.partCount);
});

test('L4-seam.4: 显式用户确认仍然有效（confirmed + meta.confirmedBy + 0.99 置信度）', async () => {
  const res = await reconstruct('none', { l4Extra: { userConfirmed: true } });
  assert.ok(res.parts.length >= 1);
  assert.ok(res.parts.every((p) => p.status === 'confirmed'), '用户确认后应为 confirmed');
  assert.ok(res.parts.every((p) => p.confidence >= 0.9));
  assert.equal(res.model.meta.confirmedBy, 'user');
  assert.equal(res.stats.confirmedCount, res.parts.length);

  // 单张照片级确认（photo.confirmed）等价
  const viaPhoto = await reconstruct('none', { photoExtra: { confirmed: true } });
  assert.ok(viaPhoto.parts.every((p) => p.status === 'confirmed'));
  assert.equal(viaPhoto.model.meta.confirmedBy, 'user-photo-confirmed');
});

test('L4-seam.5: 显式格网（无像素）按同样证据强度处理——不得自动 confirmed', async () => {
  const photoSet = {
    format: 'brickbuild-photos',
    version: '0.2',
    photos: [{
      id: 'grid_layer',
      kind: 'interior',
      course: 1,
      thickness: 3,
      grid: [
        [4, 4, 4, 4],
        [4, 4, 4, 4],
      ],
    }],
  };
  const res = await reconstructFromL4Layers({ photoSet, photoDir: null, dims: { xStuds: 4, zStuds: 2 }, catalog: CAT });
  assert.ok(res.parts.length >= 1);
  assert.ok(res.parts.every((p) => p.status !== 'confirmed'), '只记录占用与颜色的显式格网不得自动 confirmed');
  assert.equal(res.stats.confirmedCount, 0);
});

test('L4-seam.6: detectGridSeamGradients 的接口契约（0..1 强度数组、来源可归到具体格线）', async () => {
  const buf = await makeSample('seam');
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const r = detectGridSeamGradients(
    { rgba: data, width: info.width, height: info.height },
    { subject: [RECT.x / IMG_W, RECT.y / IMG_H, RECT.w / IMG_W, RECT.h / IMG_H] },
    4, 2, {},
  );
  assert.equal(r.xGrad.length, 5);
  assert.equal(r.zGrad.length, 3);
  for (const v of [...r.xGrad, ...r.zGrad]) assert.ok(v >= 0 && v <= 1, `梯度必须落在 0..1，实际 ${v}`);
  assert.ok(r.xGrad[2] > 0.3, `x=2 处应检出明显缝强度，实际 ${r.xGrad[2]}`);
  assert.equal(r.xGrad[1], 0);
  assert.equal(r.xGrad[3], 0);
  // 段级证据：能归到具体一段格线（不是整排泛化）
  const plane = r.segments.x.find((s) => s.k === 2);
  assert.ok(plane && Array.isArray(plane.segments) && plane.segments.length >= 2);
  assert.ok(plane.segments.every((s) => Number.isFinite(s.amplitude)));
});
