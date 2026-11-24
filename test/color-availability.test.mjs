// B4 单测：零件×颜色可买性离线校验（M16a）。
//
// 关键回归点：
//   · 离线表没覆盖的零件号 → unknownParts，**绝不**误报 color-unavailable
//   · 表里有该件但没有该色 → 一条 color-unavailable，且建议色**全部**来自该件真实存在的色号
//   · 建议色按 CIE Lab 色差升序，长度 = min(3, 合法色数)
//   · 色号字符串/数字必须等价（'4' 与 4 同色）
//   · 解析器对真实 CSV 噪声（BOM/CRLF/引号/缺列/未知 color_id）全部容错且不改数据
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseRebrickableElementsCsv, loadColorAvailabilityIndex, auditColorAvailability,
  normalizePartId, normalizeColorName, loadLdrawColorTable, hexToRgb,
  DEFAULT_REBRICKABLE_TO_LDRAW, COLOR_AVAILABILITY_FORMAT,
} from '../src/core/audit/color-availability.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));
const colorTable = loadLdrawColorTable();

const csv = (rows) => rows.join('\n');

test('[C-0] 内置表与颜色表自洽：映射目标色号都真实存在于 catalog/colors.json', () => {
  assert.equal(COLOR_AVAILABILITY_FORMAT, 'brickkit-color-availability/1');
  for (const [from, to] of Object.entries(DEFAULT_REBRICKABLE_TO_LDRAW)) {
    assert.ok(colorTable.byId.has(to), `映射 ${from}→${to} 的目标色号必须存在于颜色表`);
  }
  assert.equal(DEFAULT_REBRICKABLE_TO_LDRAW[1], 15, 'White');
  assert.equal(DEFAULT_REBRICKABLE_TO_LDRAW[5], 4, 'Red');
  assert.equal(DEFAULT_REBRICKABLE_TO_LDRAW[11], 0, 'Black');
  assert.equal(DEFAULT_REBRICKABLE_TO_LDRAW[86], 71, 'Light Bluish Grey');
  assert.equal(DEFAULT_REBRICKABLE_TO_LDRAW[88], 19, 'Tan');
  // 名字归一把 Grey/Gray 视为同一色
  assert.equal(normalizeColorName('Light Bluish Gray'), normalizeColorName('light  bluish GREY'));
  assert.deepEqual(hexToRgb('#D7BA8C'), [215, 186, 140]);
  assert.equal(hexToRgb('bogus'), null);
});

test('[C-1] normalizePartId：只切 mold 后缀，不误伤数字/混合件号', () => {
  assert.equal(normalizePartId('3001'), '3001');
  assert.equal(normalizePartId('3070b'), '3070');
  assert.equal(normalizePartId('3023b'), '3023');
  assert.equal(normalizePartId('"3001"'), '3001');
  assert.equal(normalizePartId(' 3001\r'), '3001');
  assert.equal(normalizePartId('973c00'), '973c00', '混合件号不得被切');
  assert.equal(normalizePartId('2456'), '2456');
  assert.equal(normalizePartId(null), '');
});

test('[C-2] parseRebrickableElementsCsv：BOM + CRLF + 引号 + 额外列 + 缺列行 + 未知色号', () => {
  const text = '\uFEFF' + [
    'element_id,part_num,color_id,color_name,color_rgb,num_sets',
    '4504369,54200,1,White,#F4F4F4,12',
    '"6188888","3002","86","Light Bluish Gray","#969696",3',
    '6157000,3023b,88,Tan,#D7BA8C,1',
    ',3001,5,Red,#B40000,1',              // 缺 element_id（但件号色号齐全）→ 仍保留
    '6111000,,5,Red,#B40000,1',           // 缺件号 → skippedRows
    '6122000,3004,9999,Unknown Shade,#123456,1', // 未知色号且名字查不到 → unmappedColors
  ].join('\r\n');
  const res = parseRebrickableElementsCsv(text);
  assert.equal(res.format, COLOR_AVAILABILITY_FORMAT);
  assert.equal(res.entries.length, 4, `应解析 4 条，实际 ${JSON.stringify(res.entries)}`);

  const byPart = new Map(res.entries.map((e) => [e.part, e]));
  assert.equal(byPart.get('54200').ldrawColorId, 15, '数字路径：1 → White 15');
  assert.equal(byPart.get('3002').ldrawColorId, 71, '数字路径：86 → Light Bluish Grey 71');
  assert.ok(!byPart.has('3023b'), '未归一的件号不应出现在结果里');
  assert.equal(byPart.get('3023').part, '3023', '零件号必须归一');
  assert.equal(byPart.get('3023').ldrawColorId, 19, '数字路径：88 → Tan 19');
  assert.equal(byPart.get('3001').ldrawColorId, 4, '数字路径：5 → Red 4');

  assert.equal(res.skippedRows.length, 1);
  assert.equal(res.skippedRows[0].reason, 'missing-part');
  assert.equal(res.unmappedColors.length, 1);
  assert.equal(String(res.unmappedColors[0].colorId), '9999', '未知色号必须进 unmappedColors 而不是瞎猜');
});

test('[C-3] parseRebrickableElementsCsv：只有 color_name、没有数字 id 时也走名字路径', () => {
  const text = csv([
    'part_num,color_name,color_id',
    '3001,White,',
    '3001,dark bluish gray,',
    '3001,Not A Real Color,',
  ]);
  const res = parseRebrickableElementsCsv(text);
  assert.equal(res.entries.length, 2);
  assert.deepEqual(res.entries.map((e) => e.ldrawColorId).sort((a, b) => a - b), [15, 72]);
  assert.equal(res.unmappedColors.length, 1, '查不到的名字不得硬映射');
  assert.equal(res.unmappedColors[0].colorName, 'Not A Real Color');
});

test('[C-4] parseRebrickableElementsCsv：显式 colorMap 覆盖内置表（调用方权威）', () => {
  const text = csv(['part_num,color_id,color_name', '3001,42,Weird Shade']);
  const withMap = parseRebrickableElementsCsv(text, { 42: 4 });
  assert.equal(withMap.entries.length, 1);
  assert.equal(withMap.entries[0].ldrawColorId, 4, '显式 map 优先于名字/内置表');
  const without = parseRebrickableElementsCsv(text, {});
  assert.equal(without.unmappedColors.length, 1);
  assert.throws(() => parseRebrickableElementsCsv(123), /必须是 CSV 文本字符串/);
  assert.throws(() => parseRebrickableElementsCsv('a,b,c\n1,2,3'), /表头缺少零件号或色号列/);
});

test('[C-5] loadColorAvailabilityIndex：CSV 文本 / JSON 映射 / JSON 数组 / 包裹形态 四种输入等价', () => {
  const fromCsv = loadColorAvailabilityIndex(csv(['part_num,color_id', '3001,1', '3001,86', '3004,5']));
  assert.equal(fromCsv.size, 2);
  assert.ok(fromCsv.get('3001').has(15));
  assert.ok(fromCsv.get('3001').has(71));
  assert.ok(fromCsv.get('3004').has(4));

  const fromJsonMap = loadColorAvailabilityIndex({ '3001': [15, 71], '3004': [4] });
  assert.deepEqual([...fromJsonMap.get('3001')].sort((a, b) => a - b), [15, 71]);

  const fromJsonArray = loadColorAvailabilityIndex([{ part: '3001', color: 15 }, { part: '3001', color: 71 }, { part: '3004', color: 4 }]);
  assert.deepEqual([...fromJsonArray.get('3001')].sort((a, b) => a - b), [15, 71]);

  const fromWrapped = loadColorAvailabilityIndex({ elements: [{ part: '3001', color: 15 }, { part: '3004', color: 4 }] });
  assert.equal(fromWrapped.size, 2);

  const fromText = loadColorAvailabilityIndex(JSON.stringify({ '3001': [15] }));
  assert.ok(fromText.get('3001').has(15));

  // 零件号在索引里也被归一（3001b 与 3001 同一格）
  const withSuffix = loadColorAvailabilityIndex({ '3070b': [15] });
  assert.ok(withSuffix.has('3070'));

  assert.throws(() => loadColorAvailabilityIndex(null), /不能为空/);
  assert.throws(() => loadColorAvailabilityIndex(42), /无法识别 source 类型/);
  assert.throws(() => loadColorAvailabilityIndex('不是CSV也不是JSON'), /表头缺少|JSON/);
  assert.throws(() => loadColorAvailabilityIndex({ foo: 'bar' }), /无法从 source 中解析出任何/);
});

const model = (parts) => ({ format: 'brickbuild', version: '0.2', meta: { name: 'audit' }, parts });

test('[C-6] auditColorAvailability：全部可买 → ok:true、warnings 空、unavailable 空', () => {
  const index = loadColorAvailabilityIndex({ '3001': [15, 4, 0], '3004': [15] });
  const res = auditColorAvailability(model([
    { id: 'p001', part: '3001', color: 15 },
    { id: 'p002', part: '3004', color: 15 },
  ]), index, catalog);
  assert.equal(res.ok, true);
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.unavailable, []);
  assert.equal(res.checkedParts, 2);
  assert.equal(res.stats.unavailableCount, 0);
});

test('[C-7] auditColorAvailability：表中有件、无该色 → 一条 color-unavailable + Top-3 近似可买色（全部来自合法集合）', () => {
  const index = loadColorAvailabilityIndex({ '3001': [15, 4, 0, 14, 19] });
  const res = auditColorAvailability(model([{ id: 'p7', part: '3001', color: 71 }]), index, catalog);
  assert.equal(res.ok, false);
  assert.equal(res.unavailable.length, 1);
  const u = res.unavailable[0];
  assert.equal(u.id, 'p7');
  assert.equal(u.part, '3001');
  assert.equal(u.color, 71);
  assert.equal(u.colorName, 'Light Bluish Grey');
  assert.equal(u.suggestedColors.length, 3, '应给 Top-3');
  for (const s of u.suggestedColors) {
    assert.ok(index.get('3001').has(s.color), `建议色 ${s.color} 必须来自该件真实存在的颜色`);
    assert.ok(!index.get('3001').has(71) || s.color !== 71);
  }
  const dEs = u.suggestedColors.map((s) => s.deltaE);
  assert.deepEqual(dEs, [...dEs].sort((a, b) => a - b), `必须按 ΔE 升序：${dEs}`);
  assert.match(u.msg, /Light Bluish Grey\(71\)/, '文案必须点明具体色号');
  assert.match(u.msg, /最接近/);

  const w = res.warnings[0];
  assert.equal(w.code, 'color-unavailable');
  assert.equal(w.part, '3001');
  assert.equal(w.color, 71);
});

test('[C-8] auditColorAvailability：未知零件绝不误报（防误报回归）', () => {
  const index = loadColorAvailabilityIndex({ '3001': [15] });
  const res = auditColorAvailability(model([
    { id: 'p1', part: '99999', color: 4 },
    { id: 'p2', part: '3001', color: 15 },
  ]), index, catalog);
  assert.equal(res.ok, true, '未知零件不得产生 warning');
  assert.deepEqual(res.warnings, []);
  assert.equal(res.unknownParts.length, 1);
  assert.equal(res.unknownParts[0].part, '99999');
  assert.equal(res.stats.unknownCount, 1);
  assert.equal(res.stats.indexParts, 1);
});

test('[C-9] auditColorAvailability：色号字符串与数字等价；零件号后缀归一', () => {
  const index = loadColorAvailabilityIndex({ '3070': [15] });
  const res = auditColorAvailability(model([
    { id: 'p1', part: '3070b', color: '15' },
    { id: 'p2', part: '3070', color: 15 },
  ]), index, catalog);
  assert.equal(res.ok, true, `'15' 与 15 必须等价：${JSON.stringify(res.warnings)}`);
  assert.equal(res.checkedParts, 2);
});

test('[C-10] auditColorAvailability：真实 CSV 端到端（CSV → index → audit）', () => {
  const text = csv([
    'element_id,part_num,color_id,color_name',
    'a,3001,1,White',
    'b,3001,5,Red',
    'c,3004,1,White',
  ]);
  const index = loadColorAvailabilityIndex(text);
  const res = auditColorAvailability(model([
    { id: 'p1', part: '3001', color: 4 },    // Red 可买
    { id: 'p2', part: '3001', color: 14 },   // Yellow 不可买 → warning
    { id: 'p3', part: '3010', color: 15 },   // 表里没有 3010 → unknown
  ]), index, catalog);
  assert.equal(res.checkedParts, 3);
  assert.equal(res.unavailable.length, 1);
  assert.equal(res.unavailable[0].id, 'p2');
  assert.equal(res.unknownParts.length, 1);
  assert.equal(res.unknownParts[0].part, '3010');
  assert.equal(res.ok, false);
});

test('[C-11] auditColorAvailability：入参校验', () => {
  const index = loadColorAvailabilityIndex({ '3001': [15] });
  assert.throws(() => auditColorAvailability({}, index, catalog), /model 必须有 parts 数组/);
  assert.throws(() => auditColorAvailability(model([]), { '3001': new Set([15]) }, catalog), /必须是 Map/);
});
