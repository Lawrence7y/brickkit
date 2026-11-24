// BOM 零件袋先验导入与对账（M17c-BOM）：把「盒子里实际有哪些件」变成搭建前的硬约束。
//
// 为什么要它：照片重建最贵的错误不是「形状差一点」，而是**用了一颗盒子里根本没有的零件**——
// 分数再怎么涨，模型也拼不出来。反过来，零件袋里剩下一堆没用上的件，是「你漏拼了什么」的
// 高信息量信号（比任何轮廓 IoU 都直接）。
//
// 支持的三种真实玩家格式：
//   1. BrickLink XML（<INVENTORY><ITEM>…</ITEM></INVENTORY>）—— 只认 ITEMTYPE=P，套件/零件袋记 ignored；
//   2. Rebrickable CSV（Part,Color,Quantity 或 part_num,color_id,quantity）；
//   3. BrickKit JSON（[{ part, color, qty }]）—— **这里的 color 已经是 LDraw 色号**，不做跨表映射。
//
// 色号映射的取信顺序（与 audit/color-availability.js 同一套纪律）：
//   ① 格式自带的数字表（BrickLink / Rebrickable 各自的编号体系）；
//   ② 行内 color_name → catalog/colors.json 英文名（零猜测）；
//   ③ 映射不到的条目进 `unmapped` 并说明原因，**绝不**猜一个色号塞进模型约束。
// 宁可少一条约束，也不要凭空造一条错误约束。

import { normalizePartId, normalizeColorName, loadLdrawColorTable } from './audit/color-availability.js';

// 零件号归一只有一份实现（audit/color-availability.js），这里显式转出，
// 免得 BOM 侧与可买性侧对「3070b 是不是 3070」出现两套口径。
export { normalizePartId, normalizeColorName };

/** 本模块输出的 BOM 格式标识 */
export const BOM_IMPORT_FORMAT = 'brickkit-bom-import/1';

/** 支持的输入格式 */
export const BOM_FORMATS = Object.freeze(['bricklink-xml', 'rebrickable-csv', 'brickkit-json']);

/**
 * BrickLink 色号 → LDraw 色号。
 * 只收录长期稳定的基础色；**不确定的条目刻意留空**（写错一个 id 会让「可买/不可买」整条判断反转）。
 * 完整色表由调用方通过 colorMap 覆盖，或让 CSV 的 color_name 走名字路径。
 */
export const BRICKLINK_TO_LDRAW = Object.freeze({
  1: 15,    // White
  3: 14,    // Yellow
  5: 4,     // Red
  7: 1,     // Blue
  11: 0,    // Black
  85: 72,   // Dark Bluish Gray
  86: 71,   // Light Bluish Gray
  88: 19,   // Tan
});

/**
 * Rebrickable 色号 → LDraw 色号。Rebrickable 的编号体系与 BrickLink 不同，
 * 因此这里**不**照抄 BRICKLINK_TO_LDRAW；只放已确认的基础色，其余交给 color_name 路径。
 */
export const REBRICKABLE_TO_LDRAW = Object.freeze({
  1: 15,    // White
  5: 4,     // Red
  7: 1,     // Blue
  11: 0,    // Black
  85: 72,   // Dark Bluish Gray
  86: 71,   // Light Bluish Gray
  88: 19,   // Tan
});

const COLOR_MAPS = { 'bricklink-xml': BRICKLINK_TO_LDRAW, 'rebrickable-csv': REBRICKABLE_TO_LDRAW };

/**
 * 把某个体系里的色号映射成 LDraw 色号。
 * @param {string|number} colorId 源色号
 * @param {{format?: string, colorName?: string|null, colorMap?: object|null}} opts
 * @returns {{color: number|null, mapped: boolean, sourceId: string, reason?: string}}
 */
export function mapBomColor(colorId, { format = 'brickkit-json', colorName = null, colorMap = null } = {}) {
  const sourceId = colorId == null ? '' : String(colorId).trim();
  if (format === 'brickkit-json') {
    const n = Number(sourceId);
    if (Number.isFinite(n)) return { color: n, mapped: true, sourceId };
    return { color: null, mapped: false, sourceId, reason: '色号不是数字' };
  }
  const table = colorMap || COLOR_MAPS[format] || null;
  if (table && /^\d+$/.test(sourceId)) {
    const hit = table[Number(sourceId)];
    if (Number.isFinite(hit)) return { color: Number(hit), mapped: true, sourceId };
  }
  if (colorName) {
    const byName = loadLdrawColorTable().byName.get(normalizeColorName(colorName));
    if (byName) return { color: byName.id, mapped: true, sourceId };
  }
  return { color: null, mapped: false, sourceId, reason: `${format} 色号 ${sourceId || '(空)'} 未在映射表中，且没有可用的颜色名` };
}

/** CSV 行切分（引号包裹 / 引号内逗号 / CRLF 之外的细节由调用方预处理） */
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQuote = false; }
      else cur += ch;
    } else if (ch === '"') inQuote = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** 登记一条 (part,color) 条目，同键累加数量 */
function makeCollector() {
  const items = new Map();
  const add = (part, color, qty, sourceId) => {
    const norm = normalizePartId(part);
    if (!norm) return false;
    const key = `${norm}|${color}`;
    const prev = items.get(key);
    if (prev) prev.qty += qty;
    else items.set(key, { part: norm, color, qty, sourceId: sourceId ?? null });
    return true;
  };
  return { items, add };
}

/** 解析 BrickLink XML（正则扫描，不引入 xml 依赖） */
function parseBricklinkXml(text, warnings) {
  const { items, add } = makeCollector();
  const unmapped = [];
  const ignored = [];
  const blocks = [...text.matchAll(/<ITEM>([\s\S]*?)<\/ITEM>/gi)].map((m) => m[1]);
  if (!blocks.length) warnings.push({ code: 'bom-empty', msg: 'BrickLink XML 里没有任何 <ITEM> 条目（文件是不是空的？）' });
  const tag = (block, name) => {
    const m = block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i'));
    return m ? m[1].trim() : '';
  };
  for (const block of blocks) {
    const itemType = tag(block, 'ITEMTYPE').toUpperCase();
    const rawId = tag(block, 'ITEMID');
    const colorId = tag(block, 'COLOR');
    const qtyRaw = tag(block, 'MINQTY') || tag(block, 'QTY') || '1';
    const qty = Number(qtyRaw);
    if (!rawId) { warnings.push({ code: 'bom-row-skipped', msg: `BrickLink 条目缺 ITEMID：${block.slice(0, 40)}…` }); continue; }
    if (!Number.isFinite(qty) || qty <= 0) {
      warnings.push({ code: 'bom-row-skipped', msg: `BrickLink 条目 ${rawId} 的数量非法（${JSON.stringify(qtyRaw)}），已跳过` });
      continue;
    }
    // ITEMTYPE: P=零件，S=套装，M=零件袋，B=书。只有 P（或缺省）才是可拼的零件。
    if (itemType && itemType !== 'P') { ignored.push({ itemType, part: normalizePartId(rawId), qty }); continue; }
    const mapped = mapBomColor(colorId, { format: 'bricklink-xml' });
    if (!mapped.mapped) {
      unmapped.push({ part: normalizePartId(rawId), sourceColor: colorId || null, qty, reason: mapped.reason });
      continue;
    }
    add(rawId, mapped.color, qty, mapped.sourceId);
  }
  return { items, unmapped, ignored };
}

/** 解析 Rebrickable CSV（表头大小写不敏感，允许额外列与 color_name） */
function parseRebrickableCsv(text, warnings) {
  const { items, add } = makeCollector();
  const unmapped = [];
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (!lines.length) {
    warnings.push({ code: 'bom-empty', msg: 'Rebrickable CSV 是空的' });
    return { items, unmapped, ignored: [] };
  }
  const header = splitCsvLine(lines[0]).map(normKey);
  const idx = (...names) => {
    for (const n of names) {
      const i = header.indexOf(normKey(n));
      if (i >= 0) return i;
    }
    return -1;
  };
  const iPart = idx('part', 'part_num', 'ldraw', 'design');
  const iColor = idx('color', 'color_id');
  const iQty = idx('quantity', 'qty', 'minqty');
  const iName = idx('color_name', 'colorname');
  if (iPart < 0 || iColor < 0 || iQty < 0) {
    throw new Error(`parseBomBag：Rebrickable CSV 表头必须含 part/color/quantity 三列（实际表头：${lines[0].slice(0, 120)}）`);
  }
  for (let r = 1; r < lines.length; r++) {
    const cells = splitCsvLine(lines[r]);
    const rawPart = cells[iPart];
    const colorId = cells[iColor];
    const qtyRaw = cells[iQty];
    const qty = Number(qtyRaw);
    if (!rawPart) { warnings.push({ code: 'bom-row-skipped', msg: `第 ${r + 1} 行缺零件号，已跳过` }); continue; }
    if (!Number.isFinite(qty) || qty <= 0) {
      warnings.push({ code: 'bom-row-skipped', msg: `第 ${r + 1} 行（${rawPart}）数量非法（${JSON.stringify(qtyRaw)}），已跳过` });
      continue;
    }
    const mapped = mapBomColor(colorId, { format: 'rebrickable-csv', colorName: iName >= 0 ? cells[iName] : null });
    if (!mapped.mapped) {
      unmapped.push({ part: normalizePartId(rawPart), sourceColor: colorId || null, qty, reason: mapped.reason });
      continue;
    }
    add(rawPart, mapped.color, qty, mapped.sourceId);
  }
  return { items, unmapped, ignored: [] };
}

/** 解析 BrickKit JSON（color 已是 LDraw 色号） */
function parseBrickkitJson(value, warnings) {
  const { items, add } = makeCollector();
  const unmapped = [];
  let list = value;
  if (value && !Array.isArray(value)) {
    list = value.parts ?? value.items ?? value.bom ?? null;
  }
  if (!Array.isArray(list)) {
    throw new Error('parseBomBag：BrickKit JSON 必须是 [{ part, color, qty }] 数组，或 { parts: [...] } / { items: [...] } 包裹');
  }
  if (!list.length) warnings.push({ code: 'bom-empty', msg: 'BrickKit JSON 里没有任何零件条目' });
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    if (!row || typeof row !== 'object') { warnings.push({ code: 'bom-row-skipped', msg: `第 ${i + 1} 项不是对象，已跳过` }); continue; }
    const rawPart = row.part ?? row.part_num ?? row.ldraw ?? row.design;
    const rawColor = row.color ?? row.ldrawColorId ?? row.color_id;
    const qtyRaw = row.qty ?? row.quantity ?? row.count ?? row.min ?? 1;
    const qty = Number(qtyRaw);
    if (rawPart == null) { warnings.push({ code: 'bom-row-skipped', msg: `第 ${i + 1} 项缺零件号，已跳过` }); continue; }
    if (!Number.isFinite(qty) || qty <= 0) {
      warnings.push({ code: 'bom-row-skipped', msg: `第 ${i + 1} 项（${rawPart}）数量非法（${JSON.stringify(qtyRaw)}），已跳过` });
      continue;
    }
    const mapped = mapBomColor(rawColor, { format: 'brickkit-json' });
    if (!mapped.mapped) {
      unmapped.push({ part: normalizePartId(rawPart), sourceColor: rawColor == null ? null : String(rawColor), qty, reason: mapped.reason });
      continue;
    }
    add(rawPart, mapped.color, qty, mapped.sourceId);
  }
  return { items, unmapped, ignored: [] };
}

/** 判定输入格式：XML / JSON / CSV */
export function detectBomFormat(input) {
  if (typeof input !== 'string') {
    if (input && typeof input === 'object') return 'brickkit-json';
    throw new Error(`parseBomBag：无法识别的输入类型 ${typeof input}`);
  }
  const text = input.replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('parseBomBag：输入是空字符串');
  if (text.startsWith('<')) return 'bricklink-xml';
  if (text.startsWith('[') || text.startsWith('{')) return 'brickkit-json';
  return 'rebrickable-csv';
}

/**
 * 解析零件袋清单。
 *
 * @param {string|object|Array} input  XML / CSV 文本，或 BrickKit JSON（对象/数组）
 * @param {{format?: 'auto'|'bricklink-xml'|'rebrickable-csv'|'brickkit-json'}} opts
 * @returns {{format: string, items: object[], totalQty: number, unmapped: object[],
 *            ignored: object[], warnings: object[], stats: object}}
 */
export function parseBomBag(input, { format = 'auto' } = {}) {
  if (input == null) throw new Error('parseBomBag：input 不能为空');
  const fmt = format === 'auto' ? detectBomFormat(input) : format;
  if (!BOM_FORMATS.includes(fmt)) {
    throw new Error(`parseBomBag：未知格式 ${JSON.stringify(format)}，可选 auto / ${BOM_FORMATS.join(' / ')}`);
  }
  const warnings = [];
  let parsed;
  if (fmt === 'bricklink-xml') {
    if (typeof input !== 'string') throw new Error('parseBomBag：BrickLink XML 格式要求输入是字符串');
    parsed = parseBricklinkXml(input, warnings);
  } else if (fmt === 'rebrickable-csv') {
    if (typeof input !== 'string') throw new Error('parseBomBag：Rebrickable CSV 格式要求输入是字符串');
    parsed = parseRebrickableCsv(input, warnings);
  } else {
    let value = input;
    if (typeof input === 'string') {
      try {
        value = JSON.parse(input.replace(/^\uFEFF/, '').trim());
      } catch (e) {
        throw new Error(`parseBomBag：JSON 解析失败（${e.message}）`);
      }
    }
    parsed = parseBrickkitJson(value, warnings);
  }
  const items = [...parsed.items.values()].sort((a, b) => (a.part === b.part ? a.color - b.color : a.part.localeCompare(b.part)));
  if (!items.length && !warnings.some((w) => w.code === 'bom-empty')) {
    warnings.push({ code: 'bom-empty', msg: '零件袋解析后没有任何可用条目（色号可能全部未能映射）' });
  }
  return {
    format: fmt,
    items,
    totalQty: items.reduce((a, i) => a + i.qty, 0),
    unmapped: parsed.unmapped,
    ignored: parsed.ignored,
    warnings,
    stats: {
      format: BOM_IMPORT_FORMAT,
      entries: items.length,
      unmappedCount: parsed.unmapped.length,
      ignoredCount: parsed.ignored.length,
    },
  };
}

/**
 * 模型 ↔ 零件袋对账。
 *
 * coverage 口径：按**件数**加权——对模型里每个 (件号, 色号)，零件袋能覆盖的数量是
 * min(模型用量, 袋内数量)，coverage = Σ覆盖件数 / Σ模型件数。这样「少数几类超用」不会
 * 被大量正常件稀释成「看起来差不多」。
 *
 * @param {{parts: object[]}} model .brick.json 模型
 * @param {object} bomBag parseBomBag() 的产物
 * @param {{parts?: object}} catalog 目录（取零件名；可省略）
 * @returns {{ok: boolean, exceeded: object[], unused: object[], unknownInModel: object[],
 *            coverage: number, stats: object, warnings: object[]}}
 */
export function checkModelAgainstBomBag(model, bomBag, catalog = null) {
  if (!model || !Array.isArray(model.parts)) throw new Error('checkModelAgainstBomBag：model 必须有 parts 数组');
  if (!bomBag || !Array.isArray(bomBag.items)) throw new Error('checkModelAgainstBomBag：bomBag 必须是 parseBomBag() 的产物（含 items 数组）');

  const nameOf = (part) => catalog?.parts?.[part]?.name ?? null;
  const used = new Map();
  for (const p of model.parts) {
    if (!p || p.part == null) continue;
    const part = normalizePartId(p.part);
    const color = Number(p.color);
    if (!Number.isFinite(color)) continue;
    const key = `${part}|${color}`;
    const prev = used.get(key);
    if (prev) prev.qty += 1;
    else used.set(key, { part, color, qty: 1 });
  }
  const bag = new Map();
  for (const item of bomBag.items) {
    const part = normalizePartId(item.part);
    const color = Number(item.color);
    if (!Number.isFinite(color)) continue;
    const key = `${part}|${color}`;
    const prev = bag.get(key);
    if (prev) prev.qty += item.qty;
    else bag.set(key, { part, color, qty: item.qty });
  }

  const exceeded = [];
  const unused = [];
  const unknownInModel = [];
  let modelTotal = 0;
  let matchedQty = 0;

  for (const [key, u] of used) {
    modelTotal += u.qty;
    const b = bag.get(key);
    if (!b) {
      unknownInModel.push({ part: u.part, color: u.color, qty: u.qty, name: nameOf(u.part) });
      continue;
    }
    matchedQty += Math.min(u.qty, b.qty);
    if (u.qty > b.qty) {
      exceeded.push({ part: u.part, color: u.color, used: u.qty, available: b.qty, excess: u.qty - b.qty, name: nameOf(u.part) });
    }
  }
  for (const [key, b] of bag) {
    const u = used.get(key);
    const usedQty = u ? u.qty : 0;
    if (b.qty > usedQty) {
      unused.push({ part: b.part, color: b.color, available: b.qty, used: usedQty, remaining: b.qty - usedQty, name: nameOf(b.part) });
    }
  }
  unused.sort((a, b) => (b.remaining - a.remaining) || a.part.localeCompare(b.part));
  exceeded.sort((a, b) => (b.excess - a.excess) || a.part.localeCompare(b.part));
  unknownInModel.sort((a, b) => (b.qty - a.qty) || a.part.localeCompare(b.part));

  const warnings = [];
  if (exceeded.length) {
    warnings.push({
      code: 'bom-exceeded',
      msg: `模型超用 ${exceeded.length} 类零件：${exceeded.slice(0, 5).map((e) => `${e.part}(${e.color}) 用 ${e.used}/有 ${e.available}`).join('、')}${exceeded.length > 5 ? ' …' : ''}——盒子里没有这么多件，模型拼不出来`,
      exceeded,
    });
  }
  if (unknownInModel.length) {
    warnings.push({
      code: 'bom-unknown-part',
      msg: `模型有 ${unknownInModel.length} 类 (零件×颜色) 不在零件袋里：${unknownInModel.slice(0, 5).map((e) => `${e.part}(${e.color})×${e.qty}`).join('、')}${unknownInModel.length > 5 ? ' …' : ''}——要么套件选错，要么用了替代件`,
      unknownInModel,
    });
  }
  if (unused.length) {
    warnings.push({
      code: 'bom-unused',
      msg: `零件袋还剩 ${unused.length} 类未用完（共 ${unused.reduce((a, u) => a + u.remaining, 0)} 件）：${unused.slice(0, 5).map((u) => `${u.part}(${u.color})×${u.remaining}`).join('、')}${unused.length > 5 ? ' …' : ''}——优先怀疑模型漏拼了这些`,
      unused: unused.slice(0, 20),
    });
  }

  const coverage = modelTotal > 0 ? +(matchedQty / modelTotal).toFixed(4) : 1;
  return {
    ok: exceeded.length === 0,
    exceeded,
    unused,
    unknownInModel,
    coverage,
    stats: {
      modelEntries: used.size,
      bagEntries: bag.size,
      modelTotal,
      bagTotal: [...bag.values()].reduce((a, b) => a + b.qty, 0),
      matchedQty,
      coverageBasis: 'qty-weighted',
    },
    warnings,
  };
}
