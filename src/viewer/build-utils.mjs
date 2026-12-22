import fs from 'node:fs';
import path from 'node:path';
import { applyMinifigCavityCalibration } from '../core/minifig-native-interfaces.js';
import { loadCatalogOverrides, convertLduBoxesToCoreGrid } from '../core/catalog/merge.js';

export const VIEWER_BASE_STYLE = 'src/viewer/style.css';
export const VIEWER_TOKEN_STYLES = ['src/viewer/style-v3.css'];
export const VIEWER_SUB_STYLES = [
  'src/editor/library/library.css',
  'src/editor/assembly/assembly.css',
];
export const VIEWER_OVERRIDE_STYLES = ['src/viewer/style-v3-override.css'];

export const MINIFIG_PATCH_PARTS = ['2432', '11303', '73200', '76382', '3626b'];

function roundObj(obj, precision = 4) {
  if (typeof obj === 'number') {
    const scale = 10 ** precision;
    return Math.round(obj * scale) / scale;
  }
  if (Array.isArray(obj)) return obj.map((v) => roundObj(v, precision));
  if (obj && typeof obj === 'object') {
    const res = {};
    for (const [k, v] of Object.entries(obj)) res[k] = roundObj(v, precision);
    return res;
  }
  return obj;
}

/**
 * 组装查看器 CSS，严格保持 build.mjs 规定的层叠顺序：
 * base -> tokens -> sub-modules (library / assembly) -> v3-override
 */
export function assembleViewerCss(rootDir, { onWarn = null } = {}) {
  const parts = [fs.readFileSync(path.join(rootDir, VIEWER_BASE_STYLE), 'utf8')];
  const groups = [...VIEWER_TOKEN_STYLES, ...VIEWER_SUB_STYLES, ...VIEWER_OVERRIDE_STYLES];
  for (const rel of groups) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs)) {
      parts.push(`\n/* ==== ${rel} ==== */\n${fs.readFileSync(abs, 'utf8')}`);
    } else if (typeof onWarn === 'function') {
      onWarn(`[build] 缺少样式文件：${rel}`);
    }
  }
  return parts.join('\n');
}

/**
 * 生成目录补丁脚本标签 window.__BRICK_CAT_PATCH__。
 *
 * 分层（低 → 高，后者仅覆盖同键）：
 *   1. 基础合并目录（geom.js 内 mergeCatalogParts(partsLdraw, parts)）——
 *      浏览器里 assets-v1/overrides 的运行时合并在无 fs 时整体短路，因此覆盖层必须在构建时
 *      通用注入：这里把 catalog/assets-v1/overrides/*.json 的 collision.boxes（LDU→格）
 *      应用到精选件定义上，作为**基础覆盖层**整体进补丁。
 *   2. 人仔腔体校准（MINIFIG_PATCH_PARTS）：叠加在覆盖层之上，仅覆盖这 5 件。
 *   3. CLI embed() 的 localParts 再 Object.assign 叠加（见 cli/brickkit.mjs），仍不破坏 1/2 层。
 *
 * @param {object} catalog - { parts }
 * @param {{precision?:number, rootDir?:string}} opts
 */
export function buildCatPatchScript(catalog, { precision = 4, rootDir = process.cwd() } = {}) {
  const cal = applyMinifigCavityCalibration(catalog).catalog;
  const catPatch = {};
  // 第 1 层：assets-v1/overrides 覆盖层（通用：全部 *.json，不硬编码件号）
  try {
    const overrides = loadCatalogOverrides({ overridesDir: path.join(rootDir, 'catalog', 'assets-v1', 'overrides') });
    for (const [partId, ovList] of Object.entries(overrides)) {
      const def = catalog.parts[partId];
      if (!def) continue;
      const merged = { ...def };
      for (const ov of ovList) {
        const collision = ov?.fields?.collision;
        if (collision && Array.isArray(collision.boxes) && collision.boxes.length > 0) {
          merged.boxes = collision.units === 'ldu'
            ? convertLduBoxesToCoreGrid(collision.boxes, def.size)
            : JSON.parse(JSON.stringify(collision.boxes));
          merged.needsExactBoxCheck = true;
        }
      }
      if (merged.boxes?.length) catPatch[partId] = roundObj(merged, precision);
    }
  } catch (e) {
    throw new Error(`[buildCatPatchScript] 覆盖层注入失败（${e.message}）——浏览器端将缺失覆盖层，宁失败不静默`);
  }
  // 第 2 层：人仔腔体校准
  for (const k of MINIFIG_PATCH_PARTS) {
    if (cal.parts[k]) catPatch[k] = roundObj(cal.parts[k], precision);
  }
  return `<script>window.__BRICK_CAT_PATCH__=${JSON.stringify(catPatch).replace(/</g, '\\u003c')};</script>`;
}
