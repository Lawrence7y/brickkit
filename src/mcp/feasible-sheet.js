/**
 * 真实几何对照图：每题一张 PNG，每行对准一个机位。
 *
 * 左列是该照片里这道题的实际像素（沿用与对照图完全同一套角标裁切），右侧各列是同一机位下
 * 每个候选方案真实零件阵列的 LDraw 三角形投影。两个候选共用同一个中心与缩放，所以形状差异
 * 只能来自几何本身，不可能来自取景。这里不排序、不标件号、不标坐标，也不标出哪一个是基线
 * 方案：本模块只画调用方给的顺序和形状。
 *
 * 机位口径直接复用仓库里已标定的正交相机基（src/core/cpu-raster.js 的
 * computeModelOrthoProjection，与 visual-hull 的 getCameraProjection 同一套 az/el/roll
 * 基向量），所以候选几何的朝向与照片对齐；位姿换算复用 transforms.localToWorld
 * （格距 1、Y 片高 0.4），三角形光栅化复用 choice-sheet 的深度缓冲实现。
 */
import { createCanvas } from '@napi-rs/canvas';
import { Vector3 } from 'three';
import { buildPart, createResolver } from '../ldraw/loader.mjs';
import { PLATE, UPS, localToWorld } from '../core/geom/transforms.js';
import { isStanding } from '../core/part-pose.js';
import { computeModelOrthoProjection } from '../core/cpu-raster.js';
import { encodePngForMcp } from '../core/mcp-visual.js';
import { createTriangleTarget, drawPhoto, fillTriangle, sourceImage } from './choice-sheet.js';

const WIDTH = 744, GAP = 8;
const HEADER_H = 34, ROW_LABEL_H = 18, TILE_H = 192;
const PHOTO_SHARE = 0.42, QUESTION_SHARE = 0.07;
const SUPERSAMPLE = 2;                 // 候选图 2 倍超采样后盒式降采样，凸点边缘才不糊
const FILL_MARGIN = 0.07;              // 候选几何占格子的比例，留出描边余量
const FACE_RGB = [190, 207, 222];      // 与既有对照图同一中性面灰，绝不按件号/颜色区分方案
const EDGE_RGB = [26, 38, 52];         // 折棱/砖缝/轮廓共用同一道暗线
// 主光在像素坐标系里（x 向右、y 向下、z 朝向相机）：左上偏前。
// 顶面最亮、向右的侧面最暗，凸点柱才读得出来；再叠上折棱描边，光面板与凸点板立分。
const LIGHT = new Vector3(-0.55, -0.60, 0.58).normalize();
// 折棱判据：相邻像素深度对“本地平面”的残差（二阶差分）阈值（格）。
// 不能用一阶跳变：掠射面上每像素本身就要变近 0.1 格以上，那样整张面都会被描黑。
const EDGE_DEPTH = 0.05;

/** 版式度量（测试用它定位每格像素；出图方与校验方共用同一套数）。 */
export const SHEET_METRICS = Object.freeze({ WIDTH, GAP, HEADER_H, ROW_LABEL_H, TILE_H, PHOTO_SHARE });

const PART_ID_KEYS = ['partId', 'part', 'ldrawId', 'partNo', 'id'];
const AT_KEYS = ['at', 'pos', 'position', 'origin'];

/**
 * 私有零件条目 → brickkit 位姿 {part, at, rot, up, snot}。
 * 只接受真实件号：缺件号就报错，绝不按 kind 猜一个代表件来冒充真实几何。
 */
function partPose(entry, index, taskId) {
  const where = `题目 ${taskId} 的第 ${index + 1} 个零件`;
  if (typeof entry === 'string' && entry.trim()) {
    return { part: entry.trim(), at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${where}必须是件号字符串或位姿对象`);
  }
  const idKey = PART_ID_KEYS.find((key) => typeof entry[key] === 'string' && entry[key].trim());
  if (!idKey) throw new Error(`${where}缺少真实件号（可用 ${PART_ID_KEYS.join(' / ')}）`);
  const atKey = AT_KEYS.find((key) => Array.isArray(entry[key]));
  const at = atKey ? entry[atKey].map(Number) : [0, 0, 0];
  if (at.length !== 3 || !at.every(Number.isFinite)) {
    throw new Error(`${where}的坐标须是三个有限数字（格, 片, 格）`);
  }
  const rot = Number(entry.rot ?? entry.rotation ?? 0);
  if (!Number.isFinite(rot) || rot % 90 !== 0) throw new Error(`${where}的旋转须是 90 的整数倍`);
  const up = entry.up ?? entry.upAxis ?? '+y';
  if (!UPS.includes(up)) throw new Error(`${where}的朝向须是 ${UPS.join(' ')} 之一`);
  const snot = Number(entry.snot ?? 0);
  if (!Number.isFinite(snot)) throw new Error(`${where}的 snot 偏移须是有限数字`);
  // 非站姿零件的 LDraw 派生几何在别的模块生成；这里只拿得到站姿网格，
  // 静默画成站姿就是画错形状，所以直接拒绝。
  if (!isStanding(entry.pose)) throw new Error(`${where}带非站姿 pose，本图无法画真实形状`);
  return { part: entry[idKey].trim(), at, rot: ((rot % 360) + 360) % 360, up, snot };
}

/** 每个件号只解析一次 LDraw 三角形；缺几何直接失败，不画一个盒子糊弄成真实形状。 */
function geometryReader(catalog, resolve) {
  const cache = new Map();
  return (partId, taskId) => {
    if (!cache.has(partId)) {
      const def = catalog?.parts?.[partId] ?? catalog?.[partId];
      if (!def) throw new Error(`题目 ${taskId} 引用了目录中不存在的零件 ${partId}`);
      const mesh = buildPart({ partId, def, color: 71, resolve });
      if (!mesh || mesh.stats.missingFiles || mesh.stats.tooDeep || mesh.stats.cycles) {
        throw new Error(`零件 ${partId} 的 LDraw 几何不完整，无法画真实形状`);
      }
      cache.set(partId, { def, groups: Object.values(mesh.groups) });
    }
    return cache.get(partId);
  };
}

/** 一个零件的世界坐标三角形（x、z 为格，y 为片），按三顶点展开成 [x,y,z, x,y,z, x,y,z]。 */
function worldTriangles(pose, { def, groups }) {
  const out = [];
  for (const vertices of groups) {
    for (let i = 0; i + 8 < vertices.length; i += 9) {
      const tri = [];
      for (let k = 0; k < 9; k += 3) {
        const [x, y, z] = localToWorld(pose, def, vertices[i + k], vertices[i + k + 1], vertices[i + k + 2]);
        tri.push(x, y, z);
      }
      out.push(tri);
    }
  }
  return out;
}

/** 世界三角形 → 相机平面 (u, v, depth)。中心与基向量都取自仓库已标定的正交相机。 */
function projectTriangles(triangles, camera) {
  const { center, u, v, dir } = camera;
  return triangles.map((tri) => {
    const out = [];
    for (let k = 0; k < 9; k += 3) {
      const x = tri[k] - center[0];
      const y = tri[k + 1] * PLATE - center[1];   // 相机 Y 以格为单位：1 片 = 0.4 格
      const z = tri[k + 2] - center[2];
      out.push(x * u[0] + y * u[1] + z * u[2], x * v[0] + y * v[1] + z * v[2], x * dir[0] + y * dir[1] + z * dir[2]);
    }
    return out;
  });
}

/** 本题所有候选的公共取景：一个中心、一个跨度；每行由同一套跨度算出一个共用缩放。 */
function sharedFit(projected) {
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const groups of projected) {
    for (const { tris } of groups) {
      for (const tri of tris) {
        for (let k = 0; k < 9; k += 3) {
          if (tri[k] < minU) minU = tri[k];
          if (tri[k] > maxU) maxU = tri[k];
          if (tri[k + 1] < minV) minV = tri[k + 1];
          if (tri[k + 1] > maxV) maxV = tri[k + 1];
        }
      }
    }
  }
  if (!(minU < Infinity) || !(minV < Infinity)) throw new Error('候选几何无法投影到该机位');
  return {
    cu: (minU + maxU) / 2, cv: (minV + maxV) / 2,
    spanU: Math.max(1e-6, maxU - minU), spanV: Math.max(1e-6, maxV - minV),
  };
}

/** 共同取景 → 该列画布上的取景：两个候选在同行共用一个 scale、一个中心。 */
function fitAt(fit, width, height) {
  const usable = 1 - 2 * FILL_MARGIN;
  return {
    ...fit,
    width, height,
    scale: Math.min(width * usable / fit.spanU, height * usable / fit.spanV),
  };
}

/**
 * 描边：零件归属变了、邻居空了、或深度偏离本地平面（二阶差分）都算棱线。
 * 只靠归属变只能画砖缝；凸点、圆角、斜面这类同一零件内部的折棱靠深度残差才画得出来。
 */
function drawEdges(target) {
  const { width, height, owner, depth, image } = target;
  const edge = new Uint8Array(width * height);
  const steps = [[1, 0], [-1, 0], [width, 1], [-width, 1]];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x, o = owner[i];
      if (o < 0) continue;
      let atEdge = false;
      for (const [step, vertical] of steps) {
        const along = vertical ? y : x;
        const limit = vertical ? height : width;
        const j = i + step;
        if (along < 1 || along > limit - 2 || owner[j] !== o) { atEdge = true; break; }
        const k = j + step;
        if (owner[k] !== o) { atEdge = true; break; }
        if (Math.abs(depth[i] - 2 * depth[j] + depth[k]) > EDGE_DEPTH) { atEdge = true; break; }
      }
      if (atEdge) edge[i] = 1;
    }
  }
  const thick = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!edge[i]) continue;
      thick[i] = 1;
      if (x > 0) thick[i - 1] = 1;
      if (x < width - 1) thick[i + 1] = 1;
      if (y > 0) thick[i - width] = 1;
      if (y < height - 1) thick[i + width] = 1;
    }
  }
  for (let i = 0; i < thick.length; i++) {
    if (!thick[i] || owner[i] < 0) continue;
    for (let c = 0; c < 3; c++) image.data[4 * i + c] = image.data[4 * i + c] * 0.15 + EDGE_RGB[c] * 0.85;
  }
}

/** 一个候选方案在给定机位下的真实几何图（超采样画布）。 */
function drawCandidate(groups, fit) {
  const canvas = createCanvas(fit.width, fit.height);
  const ctx = canvas.getContext('2d');
  const target = createTriangleTarget(fit.width, fit.height, ctx, { owner: true });
  const normal = new Vector3();
  const toPixel = (tri, k) => ({
    x: fit.width / 2 + (tri[k] - fit.cu) * fit.scale,
    y: fit.height / 2 - (tri[k + 1] - fit.cv) * fit.scale,
    z: tri[k + 2],
  });
  for (const { owner, tris } of groups) {
    for (const tri of tris) {
      const a = toPixel(tri, 0), b = toPixel(tri, 3), c = toPixel(tri, 6);
      // 法线在相机空间里算（(u,v,depth) 是右手系），背对相机的翻到正面，与既有对照图同规则。
      normal.set(
        (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x),
        (b.z - a.z) * (c.y - a.y) - (b.y - a.y) * (c.z - a.z),
        (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x),
      );
      if (Math.abs(normal.z) < 1e-8) continue;
      if (normal.z < 0) normal.negate();
      normal.normalize();
      // 环境 + 单向光：只给朝光的面上光，背光面停在环境亮度，形状靠明暗与砖缝读，不靠颜色。
      const shade = 0.58 + 0.42 * Math.max(0, LIGHT.dot(normal));
      fillTriangle(target, a, b, c, [FACE_RGB[0] * shade, FACE_RGB[1] * shade, FACE_RGB[2] * shade], owner);
    }
  }
  if (!target.depth.some(Number.isFinite)) throw new Error('候选在该机位下没有可见几何');
  drawEdges(target);
  ctx.putImageData(target.image, 0, 0);
  return canvas;
}

/** 超采样画布 → 目标尺寸（盒式平均，alpha 按覆盖率给，边缘才不会长毛边）。 */
function downsample(tile, ss) {
  const width = Math.round(tile.width / ss), height = Math.round(tile.height / ss);
  const ctx = createCanvas(width, height).getContext('2d');
  const image = ctx.createImageData(width, height);
  const src = tile.getContext('2d').getImageData(0, 0, tile.width, tile.height).data;
  const area = ss * ss;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const i = ((y * ss + sy) * tile.width + x * ss + sx) * 4;
          if (!src[i + 3]) continue;
          r += src[i]; g += src[i + 1]; b += src[i + 2]; n++;
        }
      }
      const o = (y * width + x) * 4;
      if (!n) continue;
      image.data[o] = r / n;
      image.data[o + 1] = g / n;
      image.data[o + 2] = b / n;
      image.data[o + 3] = Math.round(255 * n / area);
    }
  }
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').putImageData(image, 0, 0);
  return canvas;
}

/** 列宽：照片列、每个候选一列、问号列。候选列等宽（多出的取整像素给照片列），
 *  保证两个方案看到同样大小的画布，取景不会造成差异。 */
export function columnLayout(candidates, withQuestion) {
  const count = 1 + candidates + (withQuestion ? 1 : 0);
  const inner = WIDTH - GAP * (count + 1);
  const question = withQuestion ? Math.round(inner * QUESTION_SHARE) : 0;
  const each = Math.floor((inner - question) * (1 - PHOTO_SHARE) / candidates);
  const photo = inner - question - each * candidates;
  const out = [];
  let x = GAP;
  out.push({ x, w: photo, kind: 'photo' });
  x += photo + GAP;
  for (let i = 0; i < candidates; i++) {
    out.push({ x, w: each, kind: 'option' });
    x += each + GAP;
  }
  if (withQuestion) out.push({ x, w: question, kind: 'question' });
  return out;
}

/**
 * 每题一张真实几何对照 PNG。
 * @param {Array<{taskId: string, views: Array<object>, options: Array<{id: string, kind: string|null, parts: Array<object>}>}>} tasks
 * @param {Map<string, string>} files photoId → 照片绝对路径
 * @param {object} catalog MCP cat
 * @returns {Promise<Array<{mimeType: string, data: string, bytes: number}>>}
 */
export async function renderFeasibleSheets(tasks, files, catalog) {
  const images = [], photos = new Map();
  const resolve = createResolver();
  const geometry = geometryReader(catalog, resolve);
  const sources = new Set(tasks.flatMap((task) => task.views.map((view) => files.get(view.photoId))));
  const maxSide = Math.min(1600, Math.floor(4096 / Math.sqrt(Math.max(1, sources.size))));
  const maxBytes = Math.min(256 * 1024, Math.floor(1536 * 1024 / Math.max(1, tasks.length)));

  for (const { taskId, views, options } of tasks) {
    if (!Array.isArray(views) || views.length < 1 || views.length > 3) {
      throw new Error(`题目 ${taskId} 需要 1 至 3 个机位`);
    }
    if (!Array.isArray(options) || options.length < 2) throw new Error(`题目 ${taskId} 缺少候选方案`);
    const withQuestion = options.some((option) => option?.id === '?');
    const candidates = options.filter((option) => option?.id !== '?' && option?.kind != null);
    if (candidates.length < 1) throw new Error(`题目 ${taskId} 没有任何候选形状`);
    if (candidates.length + (withQuestion ? 1 : 0) !== options.length) {
      throw new Error(`题目 ${taskId} 的选项只能是带形状的候选或 ?`);
    }
    if (candidates.some((option) => typeof option.id !== 'string' || !option.id.trim())) {
      throw new Error(`题目 ${taskId} 的候选缺少选项字母`);
    }

    // 每个候选的零件位姿只解析一次；后面的机位只是重新投影同一批真实几何。
    const prepared = candidates.map((option) => {
      if (!Array.isArray(option.parts) || !option.parts.length) {
        throw new Error(`题目 ${taskId} 的方案 ${option.id} 缺少零件`);
      }
      return option.parts.map((entry, i) => {
        const pose = partPose(entry, i, taskId);
        return { pose, triangles: worldTriangles(pose, geometry(pose.part, taskId)) };
      });
    });
    const model = {
      parts: prepared.flat().map(({ pose }) => ({
        part: pose.part, at: pose.at, rot: pose.rot, up: pose.up, snot: pose.snot,
      })),
    };

    const layout = columnLayout(candidates.length, withQuestion);
    const rowH = ROW_LABEL_H + TILE_H;
    const tileH = TILE_H * SUPERSAMPLE;
    const canvas = createCanvas(WIDTH, HEADER_H + views.length * rowH + GAP);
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
    block(0, 0, WIDTH, HEADER_H, '#173450');
    label(`${taskId}   /   ${tasks.length}`, 12, 17, 18, 100, '#ffffff');
    label('Which real parts match the photo?', 124, 17, 16, WIDTH - 250, '#ffffff');
    label('?  Unsure', WIDTH - 100, 17, 15, 88, '#bce8ff');

    for (const [i, view] of views.entries()) {
      const source = files.get(view?.photoId);
      if (!source) throw new Error(`题目 ${taskId} 缺少照片 ${view?.photoId}`);
      if (!photos.has(source)) photos.set(source, await sourceImage(source, maxSide));
      const az = Number(view.az), el = Number(view.el), roll = Number(view.roll ?? 0);
      if (![az, el, roll].every(Number.isFinite)) throw new Error(`题目 ${taskId} 的第 ${i + 1} 个机位无效`);
      // 视图角是原始照片的机位；照片画的是未旋转原片，所以候选要逆旋回去（正值 = 顺时针转正）。
      const camera = computeModelOrthoProjection(model, catalog, {
        az, el, roll: -roll, w: TILE_H, h: TILE_H, pad: 0,
      });
      if (!camera) throw new Error(`题目 ${taskId} 的第 ${i + 1} 个机位无法投影候选几何`);

      const projected = prepared.map((instances) => instances.map(({ triangles }) => ({
        owner: 0,
        tris: projectTriangles(triangles, camera),
      })));
      // 每个零件单独给一个归属号，砖缝与轮廓才知道在哪里。
      let owner = 0;
      for (const groups of projected) for (const group of groups) group.owner = owner++;

      const rowTop = HEADER_H + i * rowH;
      const labelY = rowTop + ROW_LABEL_H / 2 + 1;
      const top = rowTop + ROW_LABEL_H;
      label(`V${i + 1}   ${view.photoId}`, layout[0].x + 4, labelY, 14, layout[0].w - GAP);
      drawPhoto(ctx, photos.get(source), view, layout[0].x, layout[0].w, { top, height: TILE_H });

      const tileWidth = Math.max(1, Math.round(layout.find((column) => column.kind === 'option').w * SUPERSAMPLE));
      const fit = sharedFit(projected);
      for (const [c, column] of layout.entries()) {
        if (column.kind === 'photo') continue;
        if (column.kind === 'question') {
          block(column.x, top, column.w, TILE_H, '#ffffff');
          ctx.strokeStyle = '#d1d5db';
          ctx.lineWidth = 1;
          ctx.strokeRect(column.x + 0.5, top + 0.5, column.w - 1, TILE_H - 1);
          label('?', column.x + column.w / 2 - 9, top + TILE_H / 2, 44, column.w - 8, '#536577');
          continue;
        }
        const option = candidates[c - 1];
        const tile = downsample(drawCandidate(projected[c - 1], fitAt(fit, tileWidth, tileH)), SUPERSAMPLE);
        block(column.x, top, column.w, TILE_H, '#ffffff');
        ctx.drawImage(tile, column.x, top);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 1;
        ctx.strokeRect(column.x + 0.5, top + 0.5, column.w - 1, TILE_H - 1);
        label(option.id, column.x + 6, labelY, 16, column.w - 12, '#0b3b60');
      }
    }
    const encoded = await encodePngForMcp(canvas.toBuffer('image/png'), { maxBytes });
    if (encoded.bytes > maxBytes) throw new Error(`题目 ${taskId} 的真实几何图超出大小限制`);
    images.push(encoded);
  }
  return images;
}
