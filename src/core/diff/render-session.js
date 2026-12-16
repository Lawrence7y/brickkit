/**
 * @fileoverview Headless Chromium 渲染会话、CPU 投影会话与模型几何记忆化。
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { partBoxes, PLATE, rotateAboutPivot } from '../core.js';
import { initialJointValue } from '../mechanism-pose.js';
import { hexToRgb, projectModelBoxesOrtho } from '../cpu-raster.js';
import { ROOT, loadSharp } from './mask-extract.js';

// ------------------------------------------------------------------ 渲染会话
// dist/viewer.html 注入模型（同 cli/brickkit.mjs 的 embed 思路）
// baked = buildModelGeometries 的产物，传入即启用 LDraw 真实几何——对账必须用它：
// 参数化方盒的轮廓与实拍对不上，会系统性压低 IoU。

// ---- 模型几何 / 注入 HTML 的进程内缓存（只提速，不改任何数值）----
// 为什么按**对象身份**而不是按内容哈希做键：baked 与 html 的产物只由 (model, catalog,
// dist/viewer.html) 决定，而 runDiff / diagnoseConversion / calibratePhoto 在同一进程里
// 反复传的是同一个已解析的模型对象与同一个目录对象。WeakMap 用它做键既不会有哈希碰撞，
// 也能在模型对象被回收时自动释放（不会像 Map 那样把整份几何永久钉在内存里）。
// 缓存命中纯属省重复计算：baked 是纯函数结果，html 是纯字符串拼接，数值路径完全不经过这里。
const GEOM_CACHE = new WeakMap();   // model → WeakMap<catalog, baked>
const ROOTS_CACHE = new WeakMap();  // model → WeakMap<catalog, Map<roots串, baked>>（显式 ldrawRoots 专用）
const HTML_CACHE = new WeakMap();   // model → WeakMap<baked, { tplKey, html }>
const PARAM_SENTINEL = Object.freeze({ param: true });   // geom:'param' 时 baked 为 null，WeakMap 不接受 null 键

/** dist/viewer.html 的 stat 指纹：`node build.mjs` 重建后必须让缓存失效，
 *  否则开发时改了查看器却拿到旧的注入 HTML。 */
function viewerTemplateKey() {
  try {
    const st = fs.statSync(path.join(ROOT, 'dist/viewer.html'));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/** 显式 LDraw 镜像根目录的规范化（纯函数）：
 *  · 未传 / undefined / null → null（走默认 `LDRAW_ROOTS` 全量优先顺序，旧行为不变）；
 *  · **空数组显式报错**：`[]` 代表“一个镜像根都不许用”，绝不能静默回落成全量镜像
 *    （本机 `catalog/ldraw-full` 是未入跟踪的 602MB 镜像，静默回落会让基准口径随机器漂移）；
 *  · 相对路径一律按**仓库根**解析，而不是 cwd —— 否则 `process.chdir()` 后 `['catalog/ldraw']`
 *    会解析到别处、烘焙出 parts:0 的空几何，再在 runDiff 里抛“找不到任何零件 .dat”。 */
export function normalizeLdrawRoots(ldrawRoots, { where = 'ldrawRoots' } = {}) {
  if (ldrawRoots === undefined || ldrawRoots === null) return null;
  if (!Array.isArray(ldrawRoots)) throw new Error(`opts.${where} 必须是字符串数组，收到 ${typeof ldrawRoots}`);
  if (!ldrawRoots.length) throw new Error(`opts.${where} 不能是空数组：显式锁定镜像根（如 ['catalog/ldraw']）或整体省略该参数；空数组不会回退到默认全量镜像`);
  return ldrawRoots.map((r) => {
    if (typeof r !== 'string' || !r.trim()) throw new Error(`opts.${where} 的每一项必须是非空字符串，收到 ${JSON.stringify(r)}`);
    return path.resolve(ROOT, r);   // 相对路径按仓库根解析（不依赖 cwd）
  });
}

/** buildModelGeometries 的记忆化版本：同一模型 + 同一目录只烘焙一次。
 *  返回的值与直接调用完全一致（同一对象），调用方不得修改它。
 *  **model 必须视为不可变**：缓存按对象身份做键（见上方注释），同一对象在烘焙后被原地修改
 *  （parts.push / 改坐标）会拿到旧几何且不报错。跨阶段复用模型对象的调用方（基准 runner、
 *  编排器）须在修改前深拷贝。
 *  opts.ldrawRoots：可选，显式限定 LDraw 镜像根目录（命令行/基准用 `['catalog/ldraw']`
 *  只取已跟踪子集，避免读到本机未入跟踪的 `catalog/ldraw-full` 全量镜像）。
 *  不传时行为与旧版完全一致（`LDRAW_ROOTS` 全量优先），不影响任何数值路径；
 *  显式 roots 的结果存在独立缓存表里，绝不覆盖默认口径条目。 */
export async function getModelGeometries(model, cat, opts = {}) {
  const roots = normalizeLdrawRoots(opts.ldrawRoots);
  if (roots) {
    let byCat = ROOTS_CACHE.get(model);
    if (!byCat) { byCat = new WeakMap(); ROOTS_CACHE.set(model, byCat); }
    let byRoots = cat ? byCat.get(cat) : null;
    if (cat && !byRoots) { byRoots = new Map(); byCat.set(cat, byRoots); }
    const key = roots.join('|');
    if (byRoots && byRoots.has(key)) return byRoots.get(key);
    const { buildModelGeometries } = await import('../../ldraw/loader.mjs');
    const baked = buildModelGeometries(model, cat, { roots });
    if (byRoots) byRoots.set(key, baked);
    return baked;
  }
  let byCat = GEOM_CACHE.get(model);
  if (!byCat) { byCat = new WeakMap(); GEOM_CACHE.set(model, byCat); }
  if (cat && byCat.has(cat)) return byCat.get(cat);
  const { buildModelGeometries } = await import('../../ldraw/loader.mjs');
  const baked = buildModelGeometries(model, cat);
  if (cat?.localParts) baked.localParts = cat.localParts;
  if (cat) byCat.set(cat, baked);
  return baked;
}

/** embed 的记忆化版本：同一 (model, baked) + 同一模板指纹只拼接一次。 */
function embed(model, baked) {
  const key = baked || PARAM_SENTINEL;
  let byBaked = HTML_CACHE.get(model);
  if (!byBaked) { byBaked = new WeakMap(); HTML_CACHE.set(model, byBaked); }
  const tplKey = viewerTemplateKey();
  const hit = byBaked.get(key);
  if (hit && hit.tplKey === tplKey) return hit.html;
  const html = fs.readFileSync(path.join(ROOT, 'dist/viewer.html'), 'utf8');
  const data = JSON.stringify(model).replace(/</g, '\\u003c');
  const geomTag = baked ? `<script>window.__LDRAW_GEOM__=${JSON.stringify(baked).replace(/</g, '\\u003c')}</script>` : '';
  const slot = html.includes('<!--MODEL_SLOT-->') ? '<!--MODEL_SLOT-->' : '<!--MODEL-->';
  const patch = baked?.localParts ? `window.__BRICK_CAT_PATCH__=${JSON.stringify(baked.localParts).replace(/</g, '\\u003c')};` : '';
  const out = html.replace(slot, () => `<script>${patch}window.__BRICK_MODEL__=${data}</script>${geomTag}`);
  byBaked.set(key, { tplKey, html: out });
  return out;
}

/** 独立渲染单张模型截图（启动会话并拍摄后关闭，供外部工具调用）。 */
export async function renderModelShot(model, params = {}, baked) {
  const session = await createRenderSession(model, baked);
  try {
    return await session.shot(params);
  } finally {
    await session.close().catch(() => {});
  }
}

const CHROMIUM_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

function resolveChromium(chromium) {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  const found = CHROMIUM_CANDIDATES.find((p) => fs.existsSync(p));
  if (found) return found;
  try {   // playwright 自带 chromium：仅当可执行文件真实存在时才用
    const p = chromium.executablePath();
    if (p && fs.existsSync(p)) return p;
  } catch {}
  return undefined;
}

function normalizeMechParam(mech) {
  if (!mech) return '';
  if (typeof mech === 'string') return mech.trim();
  if (typeof mech === 'object') {
    return Object.entries(mech)
      .filter(([, v]) => Number.isFinite(v))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`)
      .join(',');
  }
  return '';
}

function parseMechMap(mech) {
  const map = new Map();
  if (!mech) return map;
  if (typeof mech === 'string') {
    for (const kv of mech.split(',').filter(Boolean)) {
      const [id, raw] = kv.split(':');
      const v = Number(raw);
      if (id && Number.isFinite(v)) map.set(id, v);
    }
  } else if (typeof mech === 'object') {
    for (const [id, raw] of Object.entries(mech)) {
      const v = Number(raw);
      if (id && Number.isFinite(v)) map.set(id, v);
    }
  }
  return map;
}

function normalizePartsFilterKey(partsFilter) {
  if (!partsFilter) return '';
  if (Array.isArray(partsFilter)) return `parts:${partsFilter.join(',')}`;
  if (partsFilter instanceof Set) return `parts:${[...partsFilter].sort().join(',')}`;
  if (Array.isArray(partsFilter.parts)) return `parts:${partsFilter.parts.join(',')}`;
  if (partsFilter.module) return `module:${partsFilter.module}`;
  return '';
}

/**
 * Resolves a shallow sub-model view for mechanism states (M13: open/half) and module/interior isolation.
 * Does NOT mutate the input model.
 */
export function resolveShotSubModel(model, cat, { partsFilter = null, mech = null, omitRemoved = false } = {}) {
  const mechMap = parseMechMap(mech);
  let parts = (model?.parts || []).map((p) => ({
    ...p,
    at: Array.isArray(p.at) ? [...p.at] : p.at,
  }));
  const omittedIds = new Set();

  if (mechMap.size > 0 && Array.isArray(model?.mechanisms)) {
    const byId = new Map(parts.map((p) => [p.id, p]));
    for (const m of model.mechanisms) {
      if (!m || !mechMap.has(m.id)) continue;
      const val = mechMap.get(m.id);
      const ids = Array.isArray(m.parts) ? m.parts : [];
      if (m.type === 'removable') {
        if (Math.abs(val) >= 0.5) {
          const off = Array.isArray(m.offset) ? m.offset : [0, 0, 0];
          const hasOffset = Math.abs(off[0]) > 1e-6 || Math.abs(off[1]) > 1e-6 || Math.abs(off[2]) > 1e-6;
          for (const id of ids) {
            const p = byId.get(id);
            if (!p) continue;
            if (omitRemoved || !hasOffset) {
              omittedIds.add(id);
            } else if (Array.isArray(p.at)) {
              p.at = [p.at[0] + off[0] * val, p.at[1] + off[1] * val, p.at[2] + off[2] * val];
            }
          }
        }
      } else if (m.type === 'slide') {
        const ax = Array.isArray(m.axis) ? m.axis : [0, 0, 0];
        for (const id of ids) {
          const p = byId.get(id);
          if (!p || !Array.isArray(p.at)) continue;
          p.at = [p.at[0] + ax[0] * val, p.at[1] + ax[1] * val, p.at[2] + ax[2] * val];
        }
      } else if (m.type === 'hinge' && Math.abs(val) > 1e-6) {
        const pivot = Array.isArray(m.pivot) ? m.pivot : [0, 0, 0];
        const axis = Array.isArray(m.axis) ? m.axis : [0, 1, 0];
        const isYAxis = Math.abs(axis[0]) < 1e-6 && Math.abs(axis[2]) < 1e-6 && Math.abs(axis[1]) > 1e-6;
        for (const id of ids) {
          const p = byId.get(id);
          if (!p || !Array.isArray(p.at)) continue;
          const def = cat?.parts?.[p.part];
          if (def) {
            let boxes;
            try { boxes = partBoxes(p, def); } catch { boxes = null; }
            if (boxes && boxes.length) {
              let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
              for (const b of boxes) {
                for (let ci = 0; ci < 8; ci++) {
                  const pt = [
                    (ci & 1) ? b.x1 : b.x0,
                    (ci & 2) ? b.y1 : b.y0,
                    (ci & 4) ? b.z1 : b.z0,
                  ];
                  const rp = rotateAboutPivot(pivot, axis, val, pt);
                  if (rp[0] < minX) minX = rp[0]; if (rp[0] > maxX) maxX = rp[0];
                  if (rp[1] < minY) minY = rp[1]; if (rp[1] > maxY) maxY = rp[1];
                  if (rp[2] < minZ) minZ = rp[2]; if (rp[2] > maxZ) maxZ = rp[2];
                }
              }
              if (isYAxis) {
                const rotSteps = Math.round(val / 90);
                if (Math.abs(val - rotSteps * 90) < 1e-3) {
                  const dirSign = axis[1] >= 0 ? -1 : 1;
                  p.rot = ((((p.rot || 0) + dirSign * rotSteps * 90) % 360) + 360) % 360;
                }
              }
              p.at = [minX, minY, minZ];
              continue;
            }
          }
          p.at = rotateAboutPivot(pivot, axis, val, p.at);
        }
      }
    }
  }

  if (omittedIds.size > 0) {
    parts = parts.filter((p) => !omittedIds.has(p.id));
  }

  if (partsFilter) {
    if (Array.isArray(partsFilter) || partsFilter instanceof Set) {
      const allow = new Set(partsFilter);
      parts = parts.filter((p) => allow.has(p.id));
    } else if (Array.isArray(partsFilter.parts)) {
      const allow = new Set(partsFilter.parts);
      parts = parts.filter((p) => allow.has(p.id));
    } else if (partsFilter.module) {
      const modSet = new Set([partsFilter.module]);
      let changed = true;
      while (changed && Array.isArray(model?.modules)) {
        changed = false;
        for (const m of model.modules) {
          if (m && m.id && m.parent && modSet.has(m.parent) && !modSet.has(m.id)) {
            modSet.add(m.id);
            changed = true;
          }
        }
      }
      parts = parts.filter((p) => modSet.has(p.module));
    }
  }

  return { ...model, parts };
}

/**
 * Pure CPU perspective box rasterizer matching Three.js PerspectiveCamera(fov, w/h).
 */
export function projectModelBoxesPerspective(model, catalog, opts = {}) {
  const {
    az = 0,
    el = 0,
    roll = 0,
    w = 160,
    h = 160,
    fov = 38,
    pad = 0.08,
    shading = true,
  } = opts;

  const mask = new Uint8Array(w * h);
  const rgb = new Uint8Array(w * h * 3);
  const rgba = new Uint8Array(w * h * 4);
  const zBuffer = new Float32Array(w * h).fill(-Infinity);

  const colors = catalog?.colors || {};
  const parts = model?.parts || [];
  if (parts.length === 0) return { mask, rgb, rgba, w, h, fov };

  const boxItems = [];
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (const p of parts) {
    const def = catalog?.parts?.[p.part];
    if (!def || def.occupies === false) continue;
    let boxes;
    try { boxes = partBoxes(p, def); } catch {
      const [sx, sz] = def.size || [1, 1];
      const ph = def.h || 3;
      const x0 = p.at?.[0] ?? 0, y0 = p.at?.[1] ?? 0, z0 = p.at?.[2] ?? 0;
      boxes = [{ x0, x1: x0 + sx, y0, y1: y0 + ph, z0, z1: z0 + sz }];
    }
    const colDef = colors[String(p.color ?? 71)];
    const baseColor = colDef?.hex ? hexToRgb(colDef.hex) : [200, 200, 200];
    for (const b of boxes) {
      const bx0 = b.x0, bx1 = b.x1;
      const by0 = b.y0 * PLATE, by1 = b.y1 * PLATE;
      const bz0 = b.z0, bz1 = b.z1;
      if (bx0 < minX) minX = bx0; if (bx1 > maxX) maxX = bx1;
      if (by0 < minY) minY = by0; if (by1 > maxY) maxY = by1;
      if (bz0 < minZ) minZ = bz0; if (bz1 > maxZ) maxZ = bz1;
      boxItems.push({ bx0, bx1, by0, by1, bz0, bz1, baseColor });
    }
  }
  if (minX === Infinity) return { mask, rgb, rgba, w, h, fov };

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(0.5, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5);

  const clampedEl = Math.abs(el) >= 89.9 ? Math.sign(el || 1) * 89.9 : el;
  const a = (az * Math.PI) / 180;
  const e = (clampedEl * Math.PI) / 180;
  const dir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  const X_cam = [Math.cos(a), 0, -Math.sin(a)];
  const Y_cam = [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)];
  const rollRad = (roll * Math.PI) / 180;
  const cosR = Math.cos(rollRad), sinR = Math.sin(rollRad);
  const u_axis = [cosR * X_cam[0] + sinR * Y_cam[0], cosR * X_cam[1] + sinR * Y_cam[1], cosR * X_cam[2] + sinR * Y_cam[2]];
  const v_axis = [-sinR * X_cam[0] + cosR * Y_cam[0], -sinR * X_cam[1] + cosR * Y_cam[1], -sinR * X_cam[2] + cosR * Y_cam[2]];
  const w_axis = dir;

  const ar = w / Math.max(1, h);
  const tanHalfY = Math.tan(((fov * Math.PI) / 180) * 0.5);
  const tanHalfX = tanHalfY * ar;
  // Fit bounding sphere into perspective frustum with pad margin
  const camDist = (radius * (1 + pad)) / Math.max(1e-4, Math.min(tanHalfX, tanHalfY));

  function projectPoint(x, y, z) {
    const dx = x - cx, dy = y - cy, dz = z - cz;
    const xc = dx * u_axis[0] + dy * u_axis[1] + dz * u_axis[2];
    const yc = dx * v_axis[0] + dy * v_axis[1] + dz * v_axis[2];
    const depth = dx * w_axis[0] + dy * w_axis[1] + dz * w_axis[2];
    const dist = Math.max(0.1, camDist - depth);
    const ndcX = xc / (dist * tanHalfX);
    const ndcY = yc / (dist * tanHalfY);
    const sx = (ndcX + 1) * 0.5 * w;
    const sy = (1 - ndcY) * 0.5 * h;
    return [sx, sy, depth];
  }

  function rasterizeTriangle(p0, p1, p2, colR, colG, colB) {
    const [x0, y0, z0] = p0, [x1, y1, z1] = p1, [x2, y2, z2] = p2;
    const minPx = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxPx = Math.min(w - 1, Math.floor(Math.max(x0, x1, x2)));
    const minPy = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxPy = Math.min(h - 1, Math.floor(Math.max(y0, y1, y2)));
    if (minPx > maxPx || minPy > maxPy) return;
    const det = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(det) < 1e-9) return;
    const invDet = 1.0 / det;
    for (let py = minPy; py <= maxPy; py++) {
      const cyP = py + 0.5, rowOffset = py * w;
      for (let px = minPx; px <= maxPx; px++) {
        const cxP = px + 0.5;
        const w0 = ((x1 - cxP) * (y2 - cyP) - (y1 - cyP) * (x2 - cxP)) * invDet;
        const w1 = ((x2 - cxP) * (y0 - cyP) - (y2 - cyP) * (x0 - cxP)) * invDet;
        const w2 = 1.0 - w0 - w1;
        if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
          const depth = w0 * z0 + w1 * z1 + w2 * z2;
          const idx = rowOffset + px;
          if (depth > zBuffer[idx]) {
            zBuffer[idx] = depth;
            mask[idx] = 1;
            const r3 = idx * 3, r4 = idx * 4;
            rgb[r3] = colR; rgb[r3 + 1] = colG; rgb[r3 + 2] = colB;
            rgba[r4] = colR; rgba[r4 + 1] = colG; rgba[r4 + 2] = colB; rgba[r4 + 3] = 255;
          }
        }
      }
    }
  }

  const lightDir = [-0.348, 0.812, 0.464];
  const camPos = [cx + dir[0] * camDist, cy + dir[1] * camDist, cz + dir[2] * camDist];
  const emitFace = (nx, ny, nz, v0, v1, v2, v3, fx, fy, fz, baseColor) => {
    const toCamX = camPos[0] - fx, toCamY = camPos[1] - fy, toCamZ = camPos[2] - fz;
    if (nx * toCamX + ny * toCamY + nz * toCamZ <= 1e-5) return;
    const shade = shading ? 0.55 + 0.45 * Math.max(0, nx * lightDir[0] + ny * lightDir[1] + nz * lightDir[2]) : 1.0;
    const cr = Math.min(255, Math.round(baseColor[0] * shade));
    const cg = Math.min(255, Math.round(baseColor[1] * shade));
    const cb = Math.min(255, Math.round(baseColor[2] * shade));
    const p0 = projectPoint(...v0), p1 = projectPoint(...v1), p2 = projectPoint(...v2), p3 = projectPoint(...v3);
    rasterizeTriangle(p0, p1, p2, cr, cg, cb);
    rasterizeTriangle(p0, p2, p3, cr, cg, cb);
  };

  for (const { bx0, bx1, by0, by1, bz0, bz1, baseColor } of boxItems) {
    const mx = (bx0 + bx1) * 0.5, my = (by0 + by1) * 0.5, mz = (bz0 + bz1) * 0.5;
    emitFace(1, 0, 0, [bx1, by0, bz0], [bx1, by0, bz1], [bx1, by1, bz1], [bx1, by1, bz0], bx1, my, mz, baseColor);
    emitFace(-1, 0, 0, [bx0, by0, bz1], [bx0, by0, bz0], [bx0, by1, bz0], [bx0, by1, bz1], bx0, my, mz, baseColor);
    emitFace(0, 1, 0, [bx0, by1, bz0], [bx1, by1, bz0], [bx1, by1, bz1], [bx0, by1, bz1], mx, by1, mz, baseColor);
    emitFace(0, -1, 0, [bx0, by0, bz1], [bx1, by0, bz1], [bx1, by0, bz0], [bx0, by0, bz0], mx, by0, mz, baseColor);
    emitFace(0, 0, 1, [bx1, by0, bz1], [bx0, by0, bz1], [bx0, by1, bz1], [bx1, by1, bz1], mx, my, bz1, baseColor);
    emitFace(0, 0, -1, [bx0, by0, bz0], [bx1, by0, bz0], [bx1, by1, bz0], [bx0, by1, bz0], mx, my, bz0, baseColor);
  }

  return { mask, rgb, rgba, w, h, fov };
}

/** 固定相机规格（M10）：{ center:[x,y,z], hw, hh, roll? }。
 *  用途：让同一世界坐标在不同候选模型上落到**同一屏幕像素**（关闭按包围盒自动取景）。
 *  严格校验而不是"尽量猜"：非法规格宁可抛错，也不能退回自动取景（那会静默污染跨模型对比）。 */
export function normalizeCameraSpec(cam, { where = 'camera' } = {}) {
  if (cam === undefined || cam === null) return null;
  const center = Array.isArray(cam.center) && cam.center.length === 3 ? cam.center.map(Number) : null;
  const hw = Number(cam.hw), hh = Number(cam.hh);
  if (!center || !center.every((v) => Number.isFinite(v))) throw new Error(`opts.${where}.center 必须是 3 个有限数，收到 ${JSON.stringify(cam.center)}`);
  if (!(hw > 0) || !(hh > 0) || !Number.isFinite(hw) || !Number.isFinite(hh)) throw new Error(`opts.${where}.hw/hh 必须是正有限数，收到 ${JSON.stringify({ hw: cam.hw, hh: cam.hh })}`);
  const roll = cam.roll === undefined || cam.roll === null ? null : Number(cam.roll);
  if (roll !== null && !Number.isFinite(roll)) throw new Error(`opts.${where}.roll 必须是有限数，收到 ${JSON.stringify(cam.roll)}`);
  return { center, hw, hh, ...(roll !== null ? { roll } : {}) };
}

/** 启动一次浏览器，返回 { shot(params), close() }。
 *  baked 传入即用 LDraw 真实几何（默认对账口径）；不传则退回参数化几何。
 *  shot 参数：{ az, el, w, h, ortho, fov, mech, partsFilter }，返回渲染 PNG Buffer（透明背景）。
 *  session.stats() 返回本次会话的 shot 调用计数与按 (az,el,w,h,ortho) 的去重统计
 *  ——用于评估「截图 Buffer 缓存」到底能省多少（去重率低于 5% 就不值得做）。 */
export async function createRenderSession(model, baked) {
  const { chromium } = await import('playwright');
  const html = embed(model, baked);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-diff-'));
  const browser = await chromium.launch({
    executablePath: resolveChromium(chromium),
    env: { ...process.env },
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  const context = await browser.newContext({ deviceScaleFactor: 1 });
  const page = await context.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  // 只写一份临时文件：参数走 query（每次导航到不同 URL 才会整页重新初始化；
  // 若只改 hash 查看器不会重读机位参数）
  const file = path.join(tmpDir, 'v.html');
  fs.writeFileSync(file, html);
  const fileUrl = 'file://' + file.replace(/\\/g, '/');
  const subFileCache = new Map();
  const resolveTargetUrl = (partsFilter) => {
    const filterKey = normalizePartsFilterKey(partsFilter);
    if (!filterKey) return { url: fileUrl, filterKey: '' };
    if (subFileCache.has(filterKey)) return { url: subFileCache.get(filterKey), filterKey };
    const subModel = resolveShotSubModel(model, null, { partsFilter });
    const subHtml = embed(subModel, baked);
    const subPath = path.join(tmpDir, `v_${subFileCache.size + 1}.html`);
    fs.writeFileSync(subPath, subHtml);
    const subUrl = 'file://' + subPath.replace(/\\/g, '/');
    subFileCache.set(filterKey, subUrl);
    return { url: subUrl, filterKey };
  };

  let loaded = null;   // 已加载页面的画幅/投影模式/视角状态；相同则可只调相机
  // 调用计数埋点（近乎零成本：一次自增 + Map 命中）
  const counters = { shot: 0, idShot: 0, reloads: 0, fastPath: 0, shotKeys: new Map() };
  return {
    stats() {
      let dup = 0;
      for (const n of counters.shotKeys.values()) dup += n - 1;
      return {
        shot: counters.shot, idShot: counters.idShot, reloads: counters.reloads, fastPath: counters.fastPath,
        uniqueShotKeys: counters.shotKeys.size, duplicateShots: dup,
        dedupeRate: counters.shot ? +(dup / counters.shot).toFixed(4) : 0,
      };
    },
    async shot(params = {}) {
      const { az = 0, el = 5, w = 640, h = 640, ortho = true, fov = null, mech = null, partsFilter = null, camera = null } = params;
      const cam = normalizeCameraSpec(camera);
      errs.length = 0;
      counters.shot++;
      const mechStr = normalizeMechParam(mech);
      const { url: targetUrl, filterKey } = resolveTargetUrl(partsFilter);
      const fovKey = !ortho && fov != null ? fov : null;
      const camKey = cam ? JSON.stringify(cam) : '';
      const k = `${az}|${el}|${w}x${h}|${ortho}|${fovKey ?? ''}|${mechStr}|${filterKey}|${camKey}`;
      counters.shotKeys.set(k, (counters.shotKeys.get(k) || 0) + 1);
      // 固定相机必须由查看器支持：旧构建会静默忽略第 4 参数并退回自动取景，所以先查能力标记。
      const applyFixed = async (expectReady = true) => {
        const ok = await page.evaluate(({ a, e, z, c }) => {
          if (typeof window.__bkShot !== 'function') return false;
          if (c && window.__bkShotSupportsFixedCamera !== true) return 'unsupported';
          return window.__bkShot(a, e, z, c || null);
        }, { a: az, e: el, z: 1, c: cam });
        if (ok === 'unsupported') throw new Error('查看器不支持固定相机（缺少 __bkShotSupportsFixedCamera）；请先 node build.mjs 重建 dist/viewer.html');
        if (!ok) return false;
        if (expectReady) await page.waitForFunction(() => window.__shotReady === true, null, { timeout: 60000 });
        return true;
      };
      // 快路径：页面已用**同一画幅、同一投影模式/参数**加载过时，只调相机、不重载页面。
      if (loaded && loaded.w === w && loaded.h === h && loaded.ortho === ortho && loaded.fov === fovKey && loaded.mech === mechStr && loaded.filter === filterKey) {
        const ok = await applyFixed(true);
        if (ok) {
          const buf = await page.locator('#c').screenshot({ omitBackground: true });
          if (errs.length) throw new Error('渲染页面报错：' + errs.join('\n'));
          counters.fastPath++;
          return buf;
        }
        loaded = null;   // 页面不支持快路径（旧构建），退回重载
      }
      const q = new URLSearchParams({ shot: '1', az: String(az), el: String(el), w: String(w), h: String(h) });
      if (ortho) q.set('ortho', '1');
      if (fovKey != null) q.set('fov', String(fovKey));
      if (mechStr) q.set('mech', mechStr);
      await page.setViewportSize({ width: w, height: h });
      await page.goto(`${targetUrl}?${q}`);
      await page.waitForFunction(() => window.__shotReady === true, null, { timeout: 60000 });
      loaded = { w, h, ortho, fov: fovKey, mech: mechStr, filter: filterKey };
      counters.reloads++;
      if (cam) await applyFixed(true);   // 重载后按固定相机覆盖一次（再次等待渲染完成）
      const buf = await page.locator('#c').screenshot({ omitBackground: true });
      if (errs.length) throw new Error('渲染页面报错：' + errs.join('\n'));
      return buf;
    },
    async idShot(params = {}) {
      const { az = 0, el = 5, w = 640, h = 640, ortho = true, fov = null, mech = null, partsFilter = null, camera = null } = params;
      const cam = normalizeCameraSpec(camera);
      errs.length = 0;
      counters.idShot++;
      const mechStr = normalizeMechParam(mech);
      const { url: targetUrl, filterKey } = resolveTargetUrl(partsFilter);
      const fovKey = !ortho && fov != null ? fov : null;
      if (!loaded || loaded.w !== w || loaded.h !== h || loaded.ortho !== ortho || loaded.fov !== fovKey || loaded.mech !== mechStr || loaded.filter !== filterKey) {
        const q = new URLSearchParams({ shot: '1', az: String(az), el: String(el), w: String(w), h: String(h) });
        if (ortho) q.set('ortho', '1');
        if (fovKey != null) q.set('fov', String(fovKey));
        if (mechStr) q.set('mech', mechStr);
        await page.setViewportSize({ width: w, height: h });
        await page.goto(`${targetUrl}?${q}`);
        await page.waitForFunction(() => window.__shotReady === true, null, { timeout: 60000 });
        loaded = { w, h, ortho, fov: fovKey, mech: mechStr, filter: filterKey };
        counters.reloads++;
      }
      const raw = await page.evaluate(({ a, e, width, height, c }) => {
        if (typeof window.__bkIdShot === 'function') {
          if (c && window.__bkShotSupportsFixedCamera !== true) return { unsupported: true };
          return window.__bkIdShot(a, e, 1, width, height, c || null);
        }
        return null;
      }, { a: az, e: el, width: w, height: h, c: cam });
      if (raw && raw.unsupported) throw new Error('查看器不支持固定相机（缺少 __bkShotSupportsFixedCamera）；请先 node build.mjs 重建 dist/viewer.html');
      if (!raw || !raw.base64) return null;
      const buf = Buffer.from(raw.base64, 'base64');
      const idMap = new Uint16Array(buf.buffer, buf.byteOffset, buf.length / 2);
      return {
        idMap,
        w: raw.width,
        h: raw.height,
        partIds: raw.partIds,
      };
    },
    async close() {
      await browser.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
    /** 读取查看器当前的取景盒与相机目标（`window.brickkit.contextFit()`）。
     *  仅用于「从基线建立一次固定投影」：把自动取景的真实 box/target 读出来，
     *  再以固定相机复现同一取景。页面未暴露该接口时返回 null（不猜）。 */
    async contextFit() {
      try {
        const fit = await page.evaluate(() => (window.brickkit && typeof window.brickkit.contextFit === 'function'
          ? window.brickkit.contextFit() : null));
        return fit || null;
      } catch {
        return null;
      }
    },
  };
}

// ------------------------------------------------------------------ 掩膜提取
// 等比缩放到目标高度后解出 RGBA

/**
 * CPU 渲染的机关姿态表：显式 mech 优先，其余机关补上模型声明的初始姿态。
 *
 * 为什么需要补：查看器加载模型时会把每个机关摆到初始姿态（pose > default > restAngle >
 * range 下界，唯一口径见 core/mechanism-pose）；CPU 路径没有查看器，只把显式传入的 mech
 * 施加到零件上。于是「不传 mech」会把所有机关画在装配态（0°），「只传一部分」会让其余
 * 机关留在 0°，两者都与浏览器渲染（以及实拍/图纸）不一致。
 *
 * 为什么只在 CPU 侧补、不改进 resolveShotSubModel：浏览器子模型（partsFilter）会把
 * resolveShotSubModel 的结果注入查看器，查看器自己还会按初始姿态摆一次；在那里预烘焙
 * 默认角就是二次旋转。CPU 没有这一步，所以必须在这里补齐。
 *
 * 显式值（包括显式 0）原样保留，不被默认角覆盖；不修改输入 model / mech。
 */
function cpuMechWithInitialPoses(model, mech) {
  const mechanisms = Array.isArray(model?.mechanisms) ? model.mechanisms : [];
  if (!mechanisms.length) return mech;   // 没有机关：保持原参数（可能是字符串形式）
  const explicit = parseMechMap(mech);
  const out = Object.create(null);
  let count = 0;
  for (const [id, v] of explicit) { out[id] = v; count++; }
  for (const m of mechanisms) {
    if (!m || !m.id || !Array.isArray(m.parts) || m.parts.length === 0) continue;
    // 用 hasOwnProperty 而不是真值判断：显式 0 是合法值，不能被默认角覆盖
    if (Object.prototype.hasOwnProperty.call(out, m.id)) continue;
    const init = initialJointValue(m);
    if (Math.abs(init) <= 1e-9) continue;   // 0° 就是装配态，无需入表（也保留无机关/零姿态的旧快路径）
    out[m.id] = init;
    count++;
  }
  return count > 0 ? out : mech;
}

export function createCpuRenderSession(model, cat) {
  const counters = { shot: 0, idShot: 0 };
  return {
    method: 'cpu-approx',
    stats() {
      return { shot: counters.shot, idShot: counters.idShot, reloads: 0, fastPath: 0, method: 'cpu-approx' };
    },
    async shot(params = {}) {
      const { az = 0, el = 5, w = 640, h = 640, ortho = true, fov = 38, mech = null, partsFilter = null, omitRemoved = false } = params;
      counters.shot++;
      // 未显式指定的机关补上模型声明的初始姿态（与查看器默认姿态同一口径）；
      // 显式 0 已在表内，不会被覆盖。resolveShotSubModel 不修改输入，每处机关只施加一次。
      const effectiveMech = cpuMechWithInitialPoses(model, mech);
      const targetModel = (effectiveMech || partsFilter)
        ? resolveShotSubModel(model, cat, { partsFilter, mech: effectiveMech, omitRemoved })
        : model;
      const proj = ortho === false
        ? projectModelBoxesPerspective(targetModel, cat, { az, el, roll: 0, w, h, fov: fov ?? 38 })
        : projectModelBoxesOrtho(targetModel, cat, { az, el, roll: 0, w, h });
      const sharp = await loadSharp();
      return sharp(Buffer.from(proj.rgba.buffer, proj.rgba.byteOffset, proj.rgba.byteLength), {
        raw: { width: w, height: h, channels: 4 },
      }).png().toBuffer();
    },
    async idShot() {
      counters.idShot++;
      return null;
    },
    async close() {},
  };
}

