/**
 * @fileoverview 离线单文件导出专用 LDraw + 按件二进制资产 (.bin.gz) 混合几何烘焙。
 * 覆盖主装配体 `model.parts` 与全部子组件 `model.submodels[*].parts`，
 * 在 `.dat` 缺失时自动回退解码 `catalog/geom/<id>.bin.gz`，消除 `file://` 打开时的方块降级。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { buildModelGeometries, LDRAW_ROOTS } from '../../ldraw/loader.mjs';
import { decodeGeomAsset } from '../../viewer/geom-assets.js';
import { normalizePose, poseGeometryKey, STANDING_POSE } from '../part-pose.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEFAULT_GEOM_DIR = path.join(ROOT, 'catalog', 'geom');

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function isStandingPose(p) {
  if (!p || p.pose === undefined || p.pose === null) return true;
  try {
    return normalizePose(p.pose) === STANDING_POSE;
  } catch {
    return false;
  }
}

function readGeomIndexQuantScale(geomDir) {
  const indexPath = path.join(geomDir, 'index.json');
  if (!fs.existsSync(indexPath)) return 1000;
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    const q = Number(parsed?.quantScale);
    return Number.isFinite(q) && q > 0 ? q : 1000;
  } catch {
    return 1000;
  }
}

/**
 * 将 `decodeGeomAsset` 返回的几何色组（含默认继承色 `'16'`/`'24'`）映射为实例目标颜色，
 * 避免对大网格数组使用展开运算符导致调用栈溢出。
 */
function remapColorGroups(srcMap, targetColor) {
  const out = {};
  let totalFloats = 0;
  const colorStr = String(targetColor ?? 16);
  for (const [k, arr] of Object.entries(srcMap || {})) {
    if (!arr || !arr.length) continue;
    const dstKey = (k === '16' || k === '24') ? colorStr : String(k);
    if (!out[dstKey]) out[dstKey] = [];
    const dst = out[dstKey];
    for (let i = 0; i < arr.length; i += 1) {
      dst.push(round4(arr[i]));
    }
    totalFloats += arr.length;
  }
  return { map: out, floats: totalFloats };
}

/**
 * 收集模型中全部待烘焙零件：主模型 `model.parts` 及所有 `model.submodels[k].parts`。
 * @param {object} model
 * @returns {Array<object>}
 */
export function collectExportParts(model) {
  const allParts = Array.isArray(model?.parts) ? [...model.parts] : [];
  const subs = model?.submodels && typeof model.submodels === 'object' ? Object.values(model.submodels) : [];
  for (const sm of subs) {
    if (Array.isArray(sm?.parts)) allParts.push(...sm.parts);
  }
  return allParts;
}

/**
 * 混合烘焙模型几何：优先使用官方 LDraw `.dat`（含姿态派生），缺失条目自动回退读取
 * `catalog/geom/<partId>.bin.gz` 解码并重写 `'16'`/`'24'` 继承色。
 *
 * @param {object} model
 * @param {object} cat
 * @param {object} [opts]
 * @param {string[]} [opts.roots]  LDraw 检索根目录
 * @param {string} [opts.geomDir]  `.bin.gz` 几何资产目录
 * @returns {object}
 */
export function bakeHybridModelGeometries(model, cat, opts = {}) {
  const allParts = collectExportParts(model);
  const roots = opts.roots !== undefined ? opts.roots : LDRAW_ROOTS;
  const geomDir = opts.geomDir || DEFAULT_GEOM_DIR;
  const baked = buildModelGeometries(
    { ...(model || {}), parts: allParts },
    cat,
    { ...opts, roots },
  );

  const quantScale = readGeomIndexQuantScale(geomDir);
  const decodedCache = new Map();
  const stillMissingParts = new Set();
  const resolvedPartIds = new Set();
  const resolvedKeys = new Set();
  let geomAssets = 0;

  for (const p of allParts) {
    if (!p || p.part === undefined) continue;
    const partId = String(p.part);
    const key = poseGeometryKey(partId, p.color, p.pose);
    if (baked.data[key]) continue;

    // 非站姿件禁止静默降级为站姿 `.bin.gz`（防止违背单一姿态真实几何约定）
    if (!isStandingPose(p)) {
      stillMissingParts.add(partId);
      continue;
    }

    let decoded = decodedCache.get(partId);
    if (decoded === undefined) {
      const gzPath = path.join(geomDir, `${partId}.bin.gz`);
      if (fs.existsSync(gzPath)) {
        try {
          const raw = fs.readFileSync(gzPath);
          const isUncompressed = raw.length >= 4 && raw.subarray(0, 4).toString('ascii') === 'BKG1';
          const plain = isUncompressed ? raw : zlib.gunzipSync(raw);
          decoded = decodeGeomAsset(plain, { quantScale }) || null;
        } catch {
          decoded = null;
        }
      } else {
        decoded = null;
      }
      decodedCache.set(partId, decoded);
    }

    if (!decoded) {
      stillMissingParts.add(partId);
      continue;
    }

    const triRes = remapColorGroups(decoded.groups, p.color);
    const lineRes = remapColorGroups(decoded.lines, p.color);
    const triangles = Number(decoded.triCount) || Math.round(triRes.floats / 9);
    const lineSegments = Math.round(lineRes.floats / 6);

    baked.data[key] = {
      groups: triRes.map,
      lines: lineRes.map,
      stats: { triangles, quads: 0, lineSegments },
    };
    baked.triangles = (baked.triangles || 0) + triangles;
    baked.lineSegments = (baked.lineSegments || 0) + lineSegments;
    geomAssets += 1;
    resolvedPartIds.add(partId);
    resolvedKeys.add(key);
  }

  baked.parts = Object.keys(baked.data).length;
  baked.geomAssets = geomAssets;
  if (Array.isArray(baked.noDat)) {
    baked.noDat = baked.noDat.filter((entry) => {
      const s = String(entry);
      if (resolvedKeys.has(s)) return false;
      if (resolvedPartIds.has(s) && !stillMissingParts.has(s)) return false;
      return true;
    });
  }
  if (geomAssets > 0) {
    baked.source = (baked.parts - geomAssets) > 0
      ? 'hybrid-ldraw+geom-asset'
      : 'geom-asset';
  }
  return baked;
}

/** `bakeHybridModelGeometries` 的 BOM 语义别名。 */
export const bakeForBOM = bakeHybridModelGeometries;
