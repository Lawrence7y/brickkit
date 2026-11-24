// 现实世界「零件×颜色可买性」离线校验（M16a）：把「模型里拼得出来」与「现实里买得到」分开。
//
// 为什么必须离线：可买性是**外部事实**，不能靠猜测或联网（CLI 只读本地文件、零网络）。
// 因此本模块只做三件事：解析用户给的离线映射表、建索引、把不可买的条目挑出来并给出近似替代色。
//
// 色号映射的取信顺序（关键设计）：
//   ① 调用方显式传入的 colorMap —— 唯一权威，永远优先；
//   ② 行内 `color_name` 列 → 仓库自带 catalog/colors.json 的英文名（Grey/Gray、大小写、空格都归一）。
//      这条是**零猜测**路径：Rebrickable elements.csv 真的带 color_name，用它比猜数字 id 可靠得多；
//   ③ 内置数字表 DEFAULT_REBRICKABLE_TO_LDRAW —— 只收录有共识的基础色；
//      **不确定的色号刻意不写**：写错一个 id 会让「不可买」误报成「可买」，比不映射更糟。
//      映射不到的行进 `unmappedColors`，由调用方决定怎么办，而不是静默猜一个。
//
// 另一条防误报红线：零件号不在可买性索引里 → 归入 `unknownParts`，**绝不**报 color-unavailable。
// 离线表通常只覆盖常见件，把「表里没有」当成「买不到」会让整个审计变成噪声。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { srgbToLab } from '../sample-color.js';

/** 本模块输出的格式标识（下游按 format 判定来源与版本） */
export const COLOR_AVAILABILITY_FORMAT = 'brickkit-color-availability/1';

/**
 * 内置 Rebrickable 色号 → LDraw 色号表（**只收录基础色**）。
 *
 * 依据：Rebrickable 的色号体系沿用 BrickLink 编号，下列条目是两套系统里长期稳定的基础色。
 * 刻意不含 2/3/6/9/10 这类容易记混的条目——真实 elements.csv 带 color_name，会走名字路径；
 * 只有「既没有名字、数字也不在内置表」时才落进 unmappedColors，这是刻意的 fail-closed。
 */
export const DEFAULT_REBRICKABLE_TO_LDRAW = Object.freeze({
  1: 15,    // White
  5: 4,     // Red
  7: 1,     // Blue
  11: 0,    // Black
  85: 72,   // Dark Bluish Gray
  86: 71,   // Light Bluish Gray
  88: 19,   // Tan
});

/** Rebrickable 色号表的别名（语义清晰的导出名，便于 Track A 直接引用） */
export const REBRICKABLE_TO_LDRAW = DEFAULT_REBRICKABLE_TO_LDRAW;

let colorTableCache = null;

/**
 * 读取仓库自带的 LDraw 颜色表（catalog/colors.json），返回 { byId, byName }。
 * 只在首次调用时读盘并缓存；`cache: false` 可强制重读（测试用）。
 */
export function loadLdrawColorTable({ file = null, cache = true } = {}) {
  if (cache && colorTableCache) return colorTableCache;
  const target = file || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'catalog', 'colors.json');
  const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
  const colors = raw.colors || raw;
  const byId = new Map();
  const byName = new Map();
  for (const [idStr, entry] of Object.entries(colors)) {
    const id = Number(idStr);
    if (!Number.isFinite(id)) continue;
    const hex = typeof entry.hex === 'string' ? entry.hex : (Array.isArray(entry.rgb)
      ? `#${entry.rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}` : null);
    const rec = { id, name: entry.name || null, zh: entry.zh || null, hex, rgb: hexToRgb(hex) };
    byId.set(id, rec);
    for (const name of [entry.name, entry.ldrawName]) {
      if (!name) continue;
      const key = normalizeColorName(name);
      if (key && !byName.has(key)) byName.set(key, rec);
    }
  }
  const table = { byId, byName, format: raw.format || null };
  if (cache) colorTableCache = table;
  return table;
}

/** `#RRGGBB` → [r,g,b]；非法值返回 null（不抛错，颜色缺失不是致命错误） */
export function hexToRgb(hex) {
  if (typeof hex !== 'string') return null;
  const h = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** 颜色名归一：大小写、Grey/Gray、多余空格与标点统统抹平（"Light Bluish Grey" === "light bluish gray"） */
export function normalizeColorName(name) {
  if (typeof name !== 'string') return '';
  return name
    .toLowerCase()
    .replace(/gray/g, 'grey')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * 零件号归一：`3001`→`3001`、`3070b`→`3070`、`3023b`→`3023`。
 * 规则：仅当「末尾是单个小写字母后缀」且「去掉后仍以数字结尾」时才移除，
 * 因此 `973c00`、`2456`（无后缀）、`bb1234` 这类不会被误切。
 */
export function normalizePartId(id) {
  if (id == null) return '';
  let s = String(id).trim().replace(/^["']|["']$/g, '').replace(/\s+/g, '');
  if (!s) return '';
  s = s.replace(/\r/g, '');
  // 3001b / 3023b / 3070b：末位单个小写字母 + 前一位是数字 → 视为 mold 后缀
  const m = s.match(/^(.*\d)([a-z])$/);
  if (m) return m[1];
  return s;
}

/** CSV 行切分：支持引号包裹、引号内逗号、CRLF、BOM */
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else inQuote = false;
      } else cur += ch;
    } else if (ch === '"') inQuote = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const normHeader = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * 解析 Rebrickable `elements.csv` 风格文本（离线、纯函数）。
 *
 * @param {string} csvText CSV 文本（容忍 BOM / CRLF / 引号 / 空行 / 额外列）
 * @param {object} [colorMap] Rebrickable 色号 → LDraw 色号（缺省用 DEFAULT_REBRICKABLE_TO_LDRAW）
 * @returns {{format: string, entries: object[], unmappedColors: object[], skippedRows: object[], header: string[]}}
 */
export function parseRebrickableElementsCsv(csvText, colorMap = DEFAULT_REBRICKABLE_TO_LDRAW) {
  if (typeof csvText !== 'string') {
    throw new Error(`parseRebrickableElementsCsv：输入必须是 CSV 文本字符串，收到 ${typeof csvText}`);
  }
  const map = colorMap && typeof colorMap === 'object' ? colorMap : DEFAULT_REBRICKABLE_TO_LDRAW;
  const table = loadLdrawColorTable();
  const text = csvText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (!lines.length) {
    return { format: COLOR_AVAILABILITY_FORMAT, entries: [], unmappedColors: [], skippedRows: [], header: [] };
  }
  const header = splitCsvLine(lines[0]).map(normHeader);
  const idx = (...names) => {
    for (const n of names) {
      const i = header.indexOf(normHeader(n));
      if (i >= 0) return i;
    }
    return -1;
  };
  const iPart = idx('part_num', 'part', 'ldraw', 'design');
  const iColorId = idx('color_id', 'color');
  const iColorName = idx('color_name', 'colorname', 'color');
  if (iPart < 0 || (iColorId < 0 && iColorName < 0)) {
    throw new Error(`parseRebrickableElementsCsv：表头缺少零件号或色号列（表头：${lines[0].slice(0, 120)}）`);
  }
  const entries = [];
  const unmappedColors = [];
  const skippedRows = [];
  for (let r = 1; r < lines.length; r++) {
    const cells = splitCsvLine(lines[r]);
    const rawPart = cells[iPart];
    if (!rawPart) { skippedRows.push({ row: r + 1, reason: 'missing-part' }); continue; }
    const rawColorId = iColorId >= 0 ? cells[iColorId] : '';
    const rawColorName = iColorName >= 0 ? cells[iColorName] : '';
    // ① 显式/内置数字映射
    let ldrawColorId = null;
    if (rawColorId !== '' && /^\d+$/.test(rawColorId)) {
      const mapped = map[Number(rawColorId)];
      if (Number.isFinite(mapped)) ldrawColorId = Number(mapped);
    }
    // ② 名字映射（零猜测：来自 catalog/colors.json）
    if (ldrawColorId === null && rawColorName) {
      const hit = table.byName.get(normalizeColorName(rawColorName));
      if (hit) ldrawColorId = hit.id;
    }
    const part = normalizePartId(rawPart);
    if (ldrawColorId === null) {
      if (!rawColorId && !rawColorName) { skippedRows.push({ row: r + 1, reason: 'missing-color' }); continue; }
      unmappedColors.push({ row: r + 1, part, colorId: rawColorId || null, colorName: rawColorName || null });
      continue;
    }
    entries.push({
      part,
      colorId: rawColorId === '' ? null : (Number.isFinite(Number(rawColorId)) ? Number(rawColorId) : rawColorId),
      ldrawColorId,
      colorName: rawColorName || table.byId.get(ldrawColorId)?.name || null,
      sourceRow: r + 1,
    });
  }
  return { format: COLOR_AVAILABILITY_FORMAT, entries, unmappedColors, skippedRows, header };
}

/** 把索引条目数组聚合成 Map<partNo, Set<ldrawColorId>> */
function buildIndex(pairs) {
  const index = new Map();
  for (const [rawPart, rawColor] of pairs) {
    const part = normalizePartId(rawPart);
    const color = Number(rawColor);
    if (!part || !Number.isFinite(color)) continue;
    if (!index.has(part)) index.set(part, new Set());
    index.get(part).add(color);
  }
  return index;
}

/**
 * 构建可买性索引（同步、纯解析、不读文件系统）。
 *
 * 支持输入：
 *   · CSV 文本（rebrickable elements.csv 风格）
 *   · JSON 文本（以 { 或 [ 开头）
 *   · `{ '3001': [0,4,15] }`（零件 → 色号数组/Set）
 *   · `[{ part, color }]` / `[{ part, color, qty }]` 数组
 *   · `{ elements: [...] }` / `{ entries: [...] }` 包裹
 *   · `{ parts: { '3001': [...] } }` 包裹
 *
 * @returns {Map<string, Set<number>>}
 */
export function loadColorAvailabilityIndex(source, { colorMap = DEFAULT_REBRICKABLE_TO_LDRAW } = {}) {
  if (source == null) throw new Error('loadColorAvailabilityIndex：source 不能为空（需要 CSV 文本、JSON 文本或对象）');
  if (typeof source === 'number' || typeof source === 'boolean') {
    throw new Error(`loadColorAvailabilityIndex：无法识别 source 类型 ${typeof source}`);
  }
  if (typeof source === 'string') {
    const text = source.replace(/^\uFEFF/, '').trim();
    if (!text) throw new Error('loadColorAvailabilityIndex：source 是空字符串');
    if (text.startsWith('{') || text.startsWith('[')) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        throw new Error(`loadColorAvailabilityIndex：JSON 解析失败（${e.message}）`);
      }
      return loadColorAvailabilityIndex(parsed, { colorMap });
    }
    const parsed = parseRebrickableElementsCsv(text, colorMap);
    return buildIndex(parsed.entries.map((e) => [e.part, e.ldrawColorId]));
  }
  if (typeof source !== 'object') {
    throw new Error(`loadColorAvailabilityIndex：无法识别 source 类型 ${typeof source}`);
  }
  // 数组形态：[{ part, color }]
  if (Array.isArray(source)) {
    const pairs = [];
    for (const item of source) {
      if (!item || typeof item !== 'object') continue;
      const part = item.part ?? item.part_num ?? item.ldraw ?? item.design;
      const color = item.color ?? item.ldrawColorId ?? item.color_id;
      if (part != null && color != null) pairs.push([part, color]);
    }
    return buildIndex(pairs);
  }
  // 包裹形态
  const entries = source.elements ?? source.entries ?? null;
  if (Array.isArray(entries)) return loadColorAvailabilityIndex(entries, { colorMap });
  const partsMap = (source.parts && !Array.isArray(source.parts)) ? source.parts : source;
  // 零件 → 色号数组
  const pairs = [];
  for (const [part, colors] of Object.entries(partsMap)) {
    if (part === 'format' || part === 'version' || part === 'note') continue;
    const list = colors instanceof Set ? [...colors] : (Array.isArray(colors) ? colors : null);
    if (!list) {
      // 单个对象条目 { part, color }（极少见，兜一下）
      if (colors && typeof colors === 'object' && (colors.color != null)) pairs.push([part, colors.color]);
      continue;
    }
    for (const c of list) pairs.push([part, c]);
  }
  if (!pairs.length) {
    throw new Error('loadColorAvailabilityIndex：无法从 source 中解析出任何 (零件, 色号) 条目，请检查格式');
  }
  return buildIndex(pairs);
}

/** 两色 Lab 距离（ΔE76；够用且可解释，不引入新依赖） */
function deltaE76(labA, labB) {
  return Math.hypot(labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]);
}

const colorRec = (table, id) => table.byId.get(Number(id)) || null;
const rgbOfColor = (table, id) => {
  const rec = colorRec(table, id);
  return rec && rec.rgb ? rec.rgb : null;
};

/**
 * 审计模型里每个零件的 (零件 × 色号) 在现实中是否可买。
 *
 * @param {{parts: object[]}} model  .brick.json 模型
 * @param {Map<string, Set<number>>} availabilityIndex loadColorAvailabilityIndex() 的产物
 * @param {{parts: object, colors: object}} catalog 目录（取零件名与颜色名/sRGB）
 * @returns {{ok: boolean, checkedParts: number, unavailable: object[], unknownParts: object[],
 *            warnings: object[], stats: object}}
 */
export function auditColorAvailability(model, availabilityIndex, catalog = null) {
  if (!model || !Array.isArray(model.parts)) {
    throw new Error('auditColorAvailability：model 必须有 parts 数组');
  }
  if (!(availabilityIndex instanceof Map)) {
    throw new Error('auditColorAvailability：availabilityIndex 必须是 Map（先用 loadColorAvailabilityIndex 构建）');
  }
  const table = loadLdrawColorTable();
  const colorName = (id) => {
    const fromCatalog = catalog?.colors?.[String(id)];
    if (fromCatalog) return fromCatalog.name || fromCatalog.zh || null;
    return colorRec(table, id)?.name ?? null;
  };
  const partName = (part) => catalog?.parts?.[part]?.name ?? null;

  const unavailable = [];
  const unknownParts = [];
  const warnings = [];
  let checkedParts = 0;

  for (const p of model.parts) {
    if (!p || p.part == null) continue;
    checkedParts++;
    const part = normalizePartId(p.part);
    const color = Number(p.color);
    const set = availabilityIndex.get(part);
    if (!set) {
      // 离线表没覆盖这个件：**不误报**，只记录，供调用方决定是否补表
      unknownParts.push({ id: p.id ?? null, part: p.part, normalizedPart: part, color: p.color });
      continue;
    }
    if (set.has(color)) continue;

    // 不可买：从该零件**真实存在**的色号里按 Lab 取 Top-3
    const usedRgb = rgbOfColor(table, color) ?? (catalog?.colors?.[String(color)]?.hex ? hexToRgb(catalog.colors[String(color)].hex) : null);
    const usedLab = usedRgb ? srgbToLab(usedRgb[0], usedRgb[1], usedRgb[2]) : null;
    const candidates = [];
    for (const id of set) {
      if (id === color) continue;
      const rgb = rgbOfColor(table, id)
        ?? (catalog?.colors?.[String(id)]?.hex ? hexToRgb(catalog.colors[String(id)].hex) : null);
      if (!usedLab || !rgb) continue;
      const lab = srgbToLab(rgb[0], rgb[1], rgb[2]);
      candidates.push({
        color: id,
        name: colorName(id),
        zh: catalog?.colors?.[String(id)]?.zh ?? colorRec(table, id)?.zh ?? null,
        hex: catalog?.colors?.[String(id)]?.hex ?? colorRec(table, id)?.hex ?? null,
        deltaE: +deltaE76(usedLab, lab).toFixed(2),
      });
    }
    candidates.sort((a, b) => a.deltaE - b.deltaE);
    const suggestedColors = candidates.slice(0, 3);

    const colorLabel = colorName(color);
    const msg = colorLabel
      ? `p${p.id ?? '?'} 零件 ${part}（${partName(part) ?? '目录外零件'}）在离线可买性表里没有 ${colorLabel}(${color}) 这个色号；`
        + `该零件实际可买 ${set.size} 色${suggestedColors.length ? `，最接近：${suggestedColors.map((c) => `${c.name ?? '?'}(${c.color})`).join('、')}` : ''}`
      : `p${p.id ?? '?'} 零件 ${part}（${partName(part) ?? '目录外零件'}）使用的色号 ${p.color} 不在 LDraw 颜色表里，`
        + `也无法在离线可买性表中确认；该零件实际可买 ${set.size} 色`
        + `${suggestedColors.length ? `，最接近：${suggestedColors.map((c) => `${c.name ?? '?'}(${c.color})`).join('、')}` : ''}`;

    const rec = { id: p.id ?? null, part: p.part, normalizedPart: part, color: p.color, colorName: colorLabel, suggestedColors, msg };
    unavailable.push(rec);
    warnings.push({ code: 'color-unavailable', ...rec });
  }

  return {
    ok: warnings.length === 0,
    checkedParts,
    unavailable,
    unknownParts,
    warnings,
    stats: {
      indexParts: availabilityIndex.size,
      modelEntries: model.parts.length,
      unavailableCount: unavailable.length,
      unknownCount: unknownParts.length,
      format: COLOR_AVAILABILITY_FORMAT,
    },
  };
}
