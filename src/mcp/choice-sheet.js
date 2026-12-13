/** One browserless MCP image per task. The order of the views and options is never re-sorted. */
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { Box3, Matrix4, Triangle, Vector3 } from 'three';
import { buildPart, createResolver } from '../ldraw/loader.mjs';
import { loadSharp } from '../core/diff/mask-extract.js';
import { cropPhotoWithGrid, encodePngForMcp } from '../core/mcp-visual.js';

const WIDTH = 744, GAP = 8, PHOTO_TOP = 64, PHOTO_H = 192, CARD_H = 164;
const TILE = 256;

// —— 共用光栅化核心（对照图与真实几何图共用，绝不复制一份） ————————————————————
/** 目标画布：image 的写入位置、逐像素深度和可选的零件归属图（画砖缝用）。 */
export function createTriangleTarget(width, height, ctx, { owner = false } = {}) {
  const target = {
    width, height,
    image: ctx.createImageData(width, height),
    depth: new Float32Array(width * height).fill(-Infinity),
  };
  if (owner) target.owner = new Int32Array(width * height).fill(-1);
  return target;
}

/**
 * 逐三角形光栅化 + 深度缓冲 + 平面着色，语义与 partTile 原内联循环逐位相同：
 * a/b/c 的 x、y 已是像素坐标，z 是深度（越大越靠近相机）；rgb 为 0..255 浮点。
 * ownerId 给定时同时记录该像素属于哪个零件，供砖缝/轮廓描边使用。
 */
export function fillTriangle(target, a, b, c, rgb, ownerId) {
  const { width, height, image, depth, owner } = target;
  const [za, zb, zc] = [a.z, b.z, c.z];
  const pa = new Vector3(a.x, a.y, 0), pb = new Vector3(b.x, b.y, 0), pc = new Vector3(c.x, c.y, 0);
  const tri = new Triangle(pa, pb, pc);
  const pixel = new Vector3(), weights = new Vector3();
  const minX = Math.min(pa.x, pb.x, pc.x), maxX = Math.max(pa.x, pb.x, pc.x);
  const minY = Math.min(pa.y, pb.y, pc.y), maxY = Math.max(pa.y, pb.y, pc.y);
  for (let py = Math.floor(minY); py <= maxY; py++) {
    if (py < 0 || py >= height) continue;
    for (let px = Math.floor(minX); px <= maxX; px++) {
      if (px < 0 || px >= width) continue;
      if (!tri.getBarycoord(pixel.set(px + 0.5, py + 0.5, 0), weights)
          || Math.min(weights.x, weights.y, weights.z) < -1e-7) continue;
      const z = weights.x * za + weights.y * zb + weights.z * zc;
      const idx = py * width + px;
      if (z <= depth[idx]) continue;
      depth[idx] = z;
      image.data.set([rgb[0], rgb[1], rgb[2], 255], 4 * idx);
      if (owner) owner[idx] = ownerId;
    }
  }
}

// The box-only CPU contact sheet hides studs, curves and tile tops. Project the catalog's
// actual LDraw triangles with a depth buffer, once per distinct representative part.
function partTile(partId, catalog, resolve) {
  const def = catalog.parts[partId];
  const mesh = def && buildPart({ partId, def, color: 71, resolve });
  if (!mesh || mesh.stats.missingFiles || mesh.stats.tooDeep || mesh.stats.cycles) {
    throw new Error(`候选件 ${partId} 的 LDraw 几何不完整`);
  }
  const camera = new Matrix4().makeRotationX(0.45).multiply(new Matrix4().makeRotationY(-0.58));
  const points = [];
  for (const vertices of Object.values(mesh.groups)) {
    for (let i = 0; i < vertices.length; i += 3) {
      points.push(new Vector3().fromArray(vertices, i).applyMatrix4(camera));
    }
  }
  const box = new Box3().setFromPoints(points);
  const { x, y } = box.getSize(new Vector3());
  if (!(x > 0 && y > 0)) throw new Error(`候选件 ${partId} 无可见几何`);
  const center = box.getCenter(new Vector3());
  const scale = (TILE - 8) / Math.max(x, y);
  for (const p of points) {
    p.sub(center).multiplyScalar(scale);
    p.x += TILE / 2;
    p.y = TILE / 2 - p.y;
  }

  const canvas = createCanvas(TILE, TILE);
  const ctx = canvas.getContext('2d');
  const target = createTriangleTarget(TILE, TILE, ctx);
  const light = new Vector3(-0.45, -0.8, 0.4).normalize();
  for (let i = 0; i < points.length; i += 3) {
    const tri = new Triangle(points[i], points[i + 1], points[i + 2]);
    const n = tri.getNormal(new Vector3());
    if (Math.abs(n.z) < 1e-8) continue;
    if (n.z < 0) n.negate();
    const shade = 0.58 + 0.42 * light.dot(n);
    fillTriangle(target, tri.a, tri.b, tri.c, [190 * shade, 207 * shade, 222 * shade]);
  }
  if (!target.depth.some(Number.isFinite)) throw new Error(`候选件 ${partId} 无法渲染`);
  ctx.putImageData(target.image, 0, 0);
  return canvas;
}

// Load and scale each photo only once. rectNorm is in raw photo space, before camera roll
// or EXIF orientation. cropPhotoWithGrid auto-orients EXIF, so bypass it for tagged images.
export async function sourceImage(file, maxSide) {
  const sharp = await loadSharp();
  const { orientation, width, height } = await sharp(file).metadata();
  if (orientation > 1 || Math.max(width, height) > maxSide) {
    return loadImage(await sharp(file).resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true }).png().toBuffer());
  }
  const crop = await cropPhotoWithGrid(file, { showGrid: false, maxWidth: width });
  return loadImage(crop.pngBuffer);
}

const TARGET_COLOR = '#ffe240';

// Draw outside the measured edges. A thin dark keyline keeps the corners
// legible on white pieces and the yellow stroke stands out in deep shadows.
function drawTarget(ctx, x, y, w, h) {
  const gap = 2.5;
  const armX = Math.min(16, (w + gap * 2) / 3);
  const armY = Math.min(16, (h + gap * 2) / 3);
  ctx.save();
  ctx.beginPath();
  for (const [cx, sx] of [[x - gap, 1], [x + w + gap, -1]]) {
    for (const [cy, sy] of [[y - gap, 1], [y + h + gap, -1]]) {
      ctx.moveTo(cx + sx * armX, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + sy * armY);
    }
  }
  ctx.lineJoin = 'round';
  ctx.lineWidth = 4.5;
  ctx.strokeStyle = '#081525';
  ctx.stroke();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = TARGET_COLOR;
  ctx.stroke();
  ctx.restore();
}

// box 让调用方换行高（真实几何图每题多行）；隐藏默认值保持旧图版逐像素不变。
export function drawPhoto(ctx, image, { rectNorm, targetRectNorm }, left, width, box = {}) {
  const top = box.top ?? PHOTO_TOP, height = box.height ?? PHOTO_H;
  const [x, y, w, h] = rectNorm;
  const sw = w * image.width, sh = h * image.height;
  const scale = Math.min(width / sw, height / sh);
  const dw = sw * scale, dh = sh * scale;
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(left, top, width, height);
  const dx = left + (width - dw) / 2, dy = top + (height - dh) / 2;
  ctx.drawImage(image, x * image.width, y * image.height, sw, sh, dx, dy, dw, dh);
  if (!targetRectNorm) return;
  // Use the same offset and scale as the image, including its letterbox.
  const [tx, ty, tw, th] = targetRectNorm;
  drawTarget(ctx, dx + (tx - x) * dw / w, dy + (ty - y) * dh / h, tw * dw / w, th * dh / h);
}

export async function renderChoiceSheets(tasks, files, catalog) {
  const images = [], photos = new Map(), tiles = new Map();
  const resolve = createResolver();
  // Keep decoded photo previews under ~16 megapixels and encoded images under 1.5 MiB total.
  const sources = new Set(tasks.flatMap((task) => task.views.map((view) => files.get(view.photoId))));
  const maxSide = Math.min(1600, Math.floor(4096 / Math.sqrt(sources.size)));
  const maxBytes = Math.min(256 * 1024, Math.floor(1536 * 1024 / tasks.length));
  const cardsTop = PHOTO_TOP + PHOTO_H + GAP;
  for (const { taskId, views, options } of tasks) {
    const cols = Math.min(5, options.length);
    const canvas = createCanvas(WIDTH, cardsTop + Math.ceil(options.length / cols) * CARD_H);
    const ctx = canvas.getContext('2d');
    const block = (x, y, w, h, color) => {
      ctx.fillStyle = color;
      ctx.fillRect(x, y, w, h);
    };
    const label = (text, x, y, size, width, color = '#18334d') => {
      ctx.font = `bold ${size}px sans-serif`;
      ctx.fillStyle = color;
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x, y, width);
    };
    block(0, 0, WIDTH, canvas.height, '#edf2f7');
    block(0, 0, WIDTH, 34, '#173450');
    label(`${taskId}   /   ${tasks.length}`, 12, 17, 18, 100, '#ffffff');
    const marked = views.some((view) => view.targetRectNorm);
    label(marked ? 'Match the shape inside the yellow corners.' : 'Match the surface shape.',
      124, 17, 16, WIDTH - 250, marked ? TARGET_COLOR : '#ffffff');
    label('?  Unsure', WIDTH - 100, 17, 15, 88, '#bce8ff');
    const viewW = (WIDTH - GAP) / views.length;
    for (const [i, view] of views.entries()) {
      const { photoId } = view;
      const source = files.get(photoId);
      if (!source) throw new Error(`题目 ${taskId} 缺少照片 ${photoId}`);
      if (!photos.has(source)) photos.set(source, await sourceImage(source, maxSide));
      const x = GAP + i * viewW;
      label(`V${i + 1}   ${photoId}`, x + 4, 49, 14, viewW - GAP * 2);
      drawPhoto(ctx, photos.get(source), view, x, viewW - GAP);
    }
    const cell = (WIDTH - GAP) / cols;
    for (const [i, { id, kind, part }] of options.entries()) {
      const x = GAP + (i % cols) * cell, y = cardsTop + Math.floor(i / cols) * CARD_H;
      const w = cell - GAP;
      block(x, y, w, CARD_H - GAP, '#ffffff');
      if (id === '?') {
        label('?', x + w / 2 - 16, y + 64, 62, w - 8, '#536577');
        label('Unsure', x + w / 2 - 26, y + 120, 16, w - 8);
        continue;
      }
      if (!tiles.has(part)) tiles.set(part, partTile(part, catalog, resolve));
      block(x, y, 34, 30, '#0067a6');
      label(id, x + 9, y + 15, 21, 22, '#ffffff');
      label(`#${part}`, x + 40, y + 15, 15, w - 46);
      ctx.drawImage(tiles.get(part), x + (w - 100) / 2, y + 32, 100, 100);
      label(kind, x + 10, y + 142, 14, w - 20);
    }
    const encoded = await encodePngForMcp(canvas.toBuffer('image/png'), { maxBytes });
    if (encoded.bytes > maxBytes) throw new Error(`题目 ${taskId} 的对照图超出大小限制`);
    images.push(encoded);
  }
  return images;
}
