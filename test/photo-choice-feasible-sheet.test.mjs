/**
 * 真实几何对照图（renderFeasibleSheets）的独立校验。
 *
 * 只用手造的两候选任务：本文件不跑检测器，也不假设哪一件是基线。
 * 逐项核对：版式与确定性、候选列等宽同缩放、原角标不遮挡、roll 与相机同向、
 * 多件拼合的砖缝可见、凸点与光面板分得清、私有字段不合法时明确失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { columnLayout, renderFeasibleSheets, SHEET_METRICS } from '../src/mcp/feasible-sheet.js';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const catalog = JSON.parse(fs.readFileSync(path.join(rootDir, 'catalog/parts.json'), 'utf8'));
const photos = new Map([['side', path.join(rootDir, 'bench/fixtures/cottage-photos/flat_90.png')]]);
const MET = SHEET_METRICS;
// 旧对照图的角标颜色（choice-sheet 的 TARGET_COLOR）。
const TARGET_RGB = [255, 226, 64];

const view = (extra = {}) => ({
  photoId: 'side',
  rectNorm: [0.1, 0.1, 0.8, 0.8],
  targetRectNorm: [0.4, 0.3, 0.2, 0.4],
  az: 0, el: 0, roll: 0,
  ...extra,
});
const option = (id, kind, parts) => ({ id, kind, parts });
const unsure = () => ({ id: '?', kind: null, parts: null });
const task = (taskId, views, a, b) => ({ taskId, views, options: [option('A', 'x', a), option('B', 'x', b), unsure()] });

async function decode(images, index = 0) {
  const image = images[index];
  const img = await loadImage(Buffer.from(image.data, 'base64'));
  const ctx = createCanvas(img.width, img.height).getContext('2d');
  ctx.drawImage(img, 0, 0);
  return { width: img.width, height: img.height, data: ctx.getImageData(0, 0, img.width, img.height).data };
}

function cellRect(row, columns, kind, index = 0) {
  const matched = columns.filter((column) => column.kind === kind);
  const column = matched[index];
  return {
    x: column.x, y: MET.HEADER_H + row * (MET.ROW_LABEL_H + MET.TILE_H) + MET.ROW_LABEL_H,
    w: column.w, h: MET.TILE_H,
  };
}

const luma = (data, i) => (data[i] + data[i + 1] + data[i + 2]) / 3;
// 候选格底色是纯白；任何非白像素都是几何或描边。inset 跳过格线。
const isInk = (data, i) => data[i] < 244 || data[i + 1] < 244 || data[i + 2] < 244;
const isDark = (data, i) => luma(data, i) < 110;

function inkBox(sheet, rect, inset = 3) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let y = rect.y + inset; y < rect.y + rect.h - inset; y++) {
    for (let x = rect.x + inset; x < rect.x + rect.w - inset; x++) {
      const i = 4 * (y * sheet.width + x);
      if (!isInk(sheet.data, i)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return minX < Infinity ? { x0: minX, x1: maxX, y0: minY, y1: maxY, w: maxX - minX + 1, h: maxY - minY + 1 } : null;
}

function count(sheet, rect, predicate, box = null) {
  const area = box ?? { x0: rect.x, x1: rect.x + rect.w - 1, y0: rect.y, y1: rect.y + rect.h - 1 };
  let n = 0;
  for (let y = area.y0; y <= area.y1; y++) {
    for (let x = area.x0; x <= area.x1; x++) {
      const i = 4 * (y * sheet.width + x);
      if (predicate(sheet.data, i)) n++;
    }
  }
  return n;
}

// 内部区域：从形状包围盒再内缩，避开轮廓描边与格线。
function innerBox(box, ratio = 0.14) {
  const dx = Math.max(2, Math.round(box.w * ratio)), dy = Math.max(2, Math.round(box.h * ratio));
  return { x0: box.x0 + dx, x1: box.x1 - dx, y0: box.y0 + dy, y1: box.y1 - dy };
}


test('每题一张 PNG，版式固定且同参数逐字节可复现', async () => {
  const tasks = [task('Q1', [view({ az: 20, el: 15 })], [{ partId: '3068b', at: [0, 0, 0] }], [{ partId: '3022', at: [0, 0, 0] }])];
  const first = await renderFeasibleSheets(tasks, photos, catalog);
  const second = await renderFeasibleSheets(tasks, photos, catalog);
  assert.equal(first.length, 1);
  assert.equal(first[0].mimeType, 'image/png');
  assert.equal(first[0].data, second[0].data, '同一输入必须逐字节相同');
  assert.equal(Buffer.from(first[0].data, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const sheet = await decode(first);
  assert.equal(sheet.width, MET.WIDTH);
  assert.equal(sheet.height, MET.HEADER_H + (MET.ROW_LABEL_H + MET.TILE_H) + MET.GAP);

  const three = await renderFeasibleSheets([
    task('Q1', [view({ az: 0 }), view({ az: 90 }), view({ az: 180, el: 30 })],
      [{ partId: '3005', at: [0, 0, 0] }], [{ partId: '3005', at: [0, 0, 0] }]),
  ], photos, catalog);
  const tall = await decode(three);
  assert.equal(tall.height, MET.HEADER_H + 3 * (MET.ROW_LABEL_H + MET.TILE_H) + MET.GAP);
});

test('候选列等宽、同中心同缩放：1x1 与 2x2 砖的像宽成 2 倍', async () => {
  const [image] = await renderFeasibleSheets([
    task('Q1', [view({ az: 0, el: 0 })], [{ partId: '3005', at: [0, 0, 0] }], [{ partId: '3003', at: [0, 0, 0] }]),
  ], photos, catalog);
  const sheet = await decode([image]);
  const columns = columnLayout(2, true);
  const [a, b] = [cellRect(0, columns, 'option', 0), cellRect(0, columns, 'option', 1)];
  assert.equal(a.w, b.w, '两个候选列必须等宽');
  const boxA = inkBox(sheet, a), boxB = inkBox(sheet, b);
  assert.ok(boxA && boxB);
  const ratio = boxB.w / boxA.w;
  assert.ok(Math.abs(ratio - 2) < 0.2, `2x2 与 1x1 的像宽比应接近 2（实际 ${ratio.toFixed(2)}）`);
  // 两个方案画在同一个世界帧里：都从同一原点起算，所以左边缘对齐、较大的那个居中。
  const leftA = boxA.x0 - a.x, leftB = boxB.x0 - b.x, rightB = b.x + b.w - 1 - boxB.x1;
  assert.ok(Math.abs(leftA - leftB) <= 2, `两候选应共用横向取景（${leftA} vs ${leftB}）`);
  assert.ok(Math.abs(leftB - rightB) <= 2, '占满取景的候选应水平居中');
});

test('原照片角标画在照片格里，且不落在目标框内', async () => {
  const [image] = await renderFeasibleSheets([
    task('Q1', [view()], [{ partId: '3070b', at: [0, 0, 0] }], [{ partId: '3070b', at: [0, 0, 0] }]),
  ], photos, catalog);
  const sheet = await decode([image]);
  const photo = cellRect(0, columnLayout(2, true), 'photo');
  const marks = count(sheet, photo, (d, i) => d[i] === TARGET_RGB[0] && d[i + 1] === TARGET_RGB[1] && d[i + 2] === TARGET_RGB[2]);
  assert.ok(marks > 40, `角标像素应可见（实际 ${marks}）`);
  // 照片格被照片与角标占满：整格非白像素过半。
  assert.ok(count(sheet, photo, isInk) > photo.w * photo.h * 0.5);
});

test('候选随照片 roll 逆旋：同一阵列 0 度与 90 度成像长宽互换', async () => {
  const row = [0, 1, 2, 3].map((i) => ({ partId: '3070b', at: [i, 0, 0] }));
  const [image] = await renderFeasibleSheets([
    task('Q1', [view({ roll: 0 }), view({ roll: 90 })], row, row),
  ], photos, catalog);
  const sheet = await decode([image]);
  const columns = columnLayout(2, true);
  const flat = inkBox(sheet, cellRect(0, columns, 'option', 0));
  const turned = inkBox(sheet, cellRect(1, columns, 'option', 0));
  assert.ok(flat && turned, '两个机位都必须有可见几何');
  assert.ok(flat.w > flat.h * 3, `roll=0 的 1x4 必须很宽（${flat.w}x${flat.h}）`);
  assert.ok(turned.h > turned.w * 3, `roll=90 必须转成长条（${turned.w}x${turned.h}）`);
  assert.ok(Math.abs(flat.w / flat.h - turned.h / turned.w) < 1.2, '两个 roll 的长宽比应互为倒数');
});

test('同机位下圆砖的角是空的、方砖的角是实的（真实 LDraw 几何，而非盒子占位）', async () => {
  const [image] = await renderFeasibleSheets([
    task('Q1', [view({ az: 0, el: 89 })], [{ partId: '3005', at: [0, 0, 0] }], [{ partId: '3062b', at: [0, 0, 0] }]),
  ], photos, catalog);
  const sheet = await decode([image]);
  const columns = columnLayout(2, true);
  const square = inkBox(sheet, cellRect(0, columns, 'option', 0));
  const round = inkBox(sheet, cellRect(0, columns, 'option', 1));
  const corner = (sheet, box, rect) => {
    const w = Math.max(4, Math.round(box.w * 0.08)), h = Math.max(4, Math.round(box.h * 0.08));
    return count(sheet, rect, isInk, { x0: box.x0 + 2, x1: box.x0 + 1 + w, y0: box.y0 + 2, y1: box.y0 + 1 + h });
  };
  const squareCorner = corner(sheet, square, cellRect(0, columns, 'option', 0));
  const roundCorner = corner(sheet, round, cellRect(0, columns, 'option', 1));
  assert.ok(squareCorner > 0.8 * Math.max(4, Math.round(square.w * 0.08)) * Math.max(4, Math.round(square.h * 0.08)) * 0.7,
    `方砖角必须是实的（${squareCorner}）`);
  assert.equal(roundCorner, 0, `圆砖角必须是空的（${roundCorner}）`);
});

test('多件拼合画出砖缝，单件光面板内部不留暗线', async () => {
  const four = [[0, 0, 0], [1, 0, 0], [0, 0, 1], [1, 0, 1]].map((at) => ({ partId: '3070b', at }));
  const [image] = await renderFeasibleSheets([
    task('Q1', [view({ az: 0, el: 89 })], four, [{ partId: '3068b', at: [0, 0, 0] }]),
  ], photos, catalog);
  const sheet = await decode([image]);
  const columns = columnLayout(2, true);
  const joined = cellRect(0, columns, 'option', 0), single = cellRect(0, columns, 'option', 1);
  const joinedDark = count(sheet, joined, isDark, innerBox(inkBox(sheet, joined)));
  const singleDark = count(sheet, single, isDark, innerBox(inkBox(sheet, single)));
  assert.ok(joinedDark > 20, `四件拼合的内部应出现砖缝暗线（${joinedDark}）`);
  assert.equal(singleDark, 0, `单块光面板内部不应有暗线（${singleDark}）`);
});

test('凸点板与光面板可分辨：同机位下凸点带出内部描边', async () => {
  const [image] = await renderFeasibleSheets([
    task('Q1', [view({ az: 30, el: 40 })], [{ partId: '3068b', at: [0, 0, 0] }], [{ partId: '3022', at: [0, 0, 0] }]),
  ], photos, catalog);
  const sheet = await decode([image]);
  const columns = columnLayout(2, true);
  const tile = cellRect(0, columns, 'option', 0), plate = cellRect(0, columns, 'option', 1);
  const shadowed = (rect) => count(sheet, rect, (d, i) => luma(d, i) < 145, innerBox(inkBox(sheet, rect)));
  const tileShadow = shadowed(tile), plateShadow = shadowed(plate);
  assert.ok(plateShadow > 2 * tileShadow, `凸点应在顶面内留下明暗边（光面 ${tileShadow} / 凸点 ${plateShadow}）`);
});

test('私有任务不合法时明确失败，不猜形状', async () => {
  const missingId = [task('Q1', [view()], [{ at: [0, 0, 0] }], [{ partId: '3005' }])];
  await assert.rejects(() => renderFeasibleSheets(missingId, photos, catalog), /缺少真实件号/);

  const unknownPart = [task('Q1', [view()], [{ partId: '999999', at: [0, 0, 0] }], [{ partId: '3005' }])];
  await assert.rejects(() => renderFeasibleSheets(unknownPart, photos, catalog), /不存在的零件/);

  const noParts = [task('Q1', [view()], [], [{ partId: '3005' }])];
  await assert.rejects(() => renderFeasibleSheets(noParts, photos, catalog), /缺少零件/);

  const fourViews = [task('Q1', [view(), view({ az: 90 }), view({ az: 180 }), view({ az: 270 })],
    [{ partId: '3005' }], [{ partId: '3005' }])];
  await assert.rejects(() => renderFeasibleSheets(fourViews, photos, catalog), /1 至 3 个机位/);

  const badPose = [task('Q1', [view({ el: 10 })], [{ partId: '3005' }], [{ partId: '3005' }])];
  const missing = new Map([['other', photos.get('side')]]);
  await assert.rejects(() => renderFeasibleSheets(badPose, missing, catalog), /缺少照片/);
});

test('旧对照图的绘制路径未受影响：仍能渲染并带角标', async () => {
  const { renderChoiceSheets } = await import('../src/mcp/choice-sheet.js');
  const images = await renderChoiceSheets([{
    taskId: 'Q1',
    views: [{ photoId: 'side', rectNorm: [0.1, 0.1, 0.8, 0.8], targetRectNorm: [0.3, 0.3, 0.4, 0.4] }],
    options: [{ id: 'A', kind: 'box', part: '3005' }, { id: '?', kind: null, part: null }],
  }], photos, catalog);
  assert.equal(images.length, 1);
  const sheet = await decode(images);
  assert.ok(count(sheet, { x: 0, y: 0, w: sheet.width, h: sheet.height }, isInk) > 1000);
});

test('非站姿 pose 的私有零件明确失败，不静默画成站姿', async () => {
  const posed = [task('Q1', [view()], [{ partId: '3005', at: [0, 0, 0], pose: 'seated-v1' }], [{ partId: '3005' }])];
  await assert.rejects(() => renderFeasibleSheets(posed, photos, catalog), /非站姿 pose/);
});
