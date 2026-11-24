import fs from 'node:fs';
import path from 'node:path';
import { applyMinifigCavityCalibration } from '../core/minifig-native-interfaces.js';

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
 * 生成人仔腔体校准补丁脚本标签 window.__BRICK_CAT_PATCH__。
 * @param {object} catalog - { parts }
 */
export function buildCatPatchScript(catalog, { precision = 4 } = {}) {
  const cal = applyMinifigCavityCalibration(catalog).catalog;
  const catPatch = {};
  for (const k of MINIFIG_PATCH_PARTS) {
    if (cal.parts[k]) catPatch[k] = roundObj(cal.parts[k], precision);
  }
  return `<script>window.__BRICK_CAT_PATCH__=${JSON.stringify(catPatch).replace(/</g, '\\u003c')};</script>`;
}
