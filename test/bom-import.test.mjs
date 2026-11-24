// B6 单测：BOM 零件袋先验导入与对账（M17c-BOM）。
//
// 真实玩家会丢过来的三种格式都要能吃下：BrickLink XML / Rebrickable CSV / BrickKit JSON；
// 对账侧的重点是三条：超用必须精确（拼不出来）、剩余必须按件数降序（漏拼提示）、
// 覆盖率的按件数加权口径必须可解释。色号映射走 fail-closed：映射不到就进 unmapped，绝不猜。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseBomBag, checkModelAgainstBomBag, detectBomFormat, mapBomColor,
  normalizePartId, BRICKLINK_TO_LDRAW, REBRICKABLE_TO_LDRAW, BOM_FORMATS,
} from '../src/core/bom-import.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));

const BL_XML = `<INVENTORY>
  <ITEM><ITEMTYPE>P</ITEMTYPE><ITEMID>3001</ITEMID><COLOR>1</COLOR><MINQTY>4</MINQTY></ITEM>
  <ITEM><ITEMTYPE>P</ITEMTYPE><ITEMID>3004</ITEMID><COLOR>5</COLOR><MINQTY>2</MINQTY></ITEM>
  <ITEM><ITEMTYPE>S</ITEMTYPE><ITEMID>60239</ITEMID><COLOR>0</COLOR><MINQTY>1</MINQTY></ITEM>
  <ITEM><ITEMTYPE>M</ITEMTYPE><ITEMID>bag1</ITEMID><COLOR>0</COLOR><MINQTY>1</MINQTY></ITEM>
  <ITEM><ITEMTYPE>P</ITEMTYPE><ITEMID>3001</ITEMID><COLOR>1</COLOR><QTY>2</QTY></ITEM>
  <ITEM><ITEMTYPE>P</ITEMTYPE><ITEMID>3070b</ITEMID><COLOR>86</COLOR><MINQTY>6</MINQTY></ITEM>
</INVENTORY>`;

test('[B-0] 常量与映射表自洽：内置色号映射的目标色号在仓库颜色表里都真实存在', () => {
  const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;
  for (const [from, to] of Object.entries(BRICKLINK_TO_LDRAW)) {
    assert.ok(colors[String(to)], `BrickLink 映射 ${from}→${to} 的目标色号必须存在`);
  }
  for (const [from, to] of Object.entries(REBRICKABLE_TO_LDRAW)) {
    assert.ok(colors[String(to)], `Rebrickable 映射 ${from}→${to} 的目标色号必须存在`);
  }
  assert.deepEqual([...BOM_FORMATS].sort(), ['brickkit-json', 'bricklink-xml', 'rebrickable-csv']);
  assert.equal(normalizePartId('3070b'), '3070');
  assert.deepEqual(mapBomColor(1, { format: 'bricklink-xml' }), { color: 15, mapped: true, sourceId: '1' });
  assert.equal(mapBomColor(9999, { format: 'bricklink-xml' }).mapped, false, '未知色号必须 fail-closed');
});

test('[B-1] BrickLink XML：ITEMTYPE=S/M 忽略、MINQTY/QTY 兼容、重复条目合并、零件号归一', () => {
  const bag = parseBomBag(BL_XML);
  assert.equal(bag.format, 'bricklink-xml');
  const byKey = new Map(bag.items.map((i) => [`${i.part}|${i.color}`, i]));
  assert.equal(byKey.get('3001|15').qty, 6, '4 + 2 必须合并成 6');
  assert.equal(byKey.get('3004|4').qty, 2);
  assert.equal(byKey.get('3070|71').qty, 6, '3070b 归一为 3070；86 → 71');
  assert.equal(bag.items.length, 3);
  assert.equal(bag.totalQty, 14);
  assert.equal(bag.ignored.length, 2, '套件与零件袋都要进 ignored');
  assert.deepEqual(bag.ignored.map((i) => i.itemType).sort(), ['M', 'S']);
  assert.equal(byKey.get('3001|15').sourceId, '1', 'sourceId 必须保留原始色号');
});

test('[B-2] Rebrickable CSV：两种表头 + BOM + CRLF + 额外列 + 坏数量行只 warning 不抛错', () => {
  const t1 = csv([
    'Part,Color,Quantity',
    '3001,1,3',
    '3004,5,1',
  ]);
  const a = parseBomBag(t1);
  assert.equal(a.format, 'rebrickable-csv');
  assert.equal(a.totalQty, 4);

  const t2 = '\uFEFF' + ['part_num,color_id,quantity,color_name,extra', '3001,88,2,Tan,x', '3004,not-a-number,1,White,y', '3001,86,bad,Light Bluish Gray,z'].join('\r\n');
  const b = parseBomBag(t2);
  assert.equal(b.format, 'rebrickable-csv');
  const byKey = new Map(b.items.map((i) => [`${i.part}|${i.color}`, i]));
  assert.equal(byKey.get('3001|19').qty, 2, '带 color_name 的 Tan 必须解析');
  assert.ok(byKey.get('3004|15'), '数字色号非法时应回落到 color_name');
  assert.ok(b.warnings.some((w) => w.code === 'bom-row-skipped'), '数量非法的行必须只 warning');
  assert.equal(b.unmapped.length, 0);

  assert.throws(() => parseBomBag('a,b,c\n1,2,3'), /表头必须含 part\/color\/quantity/);
});

function csv(rows) { return rows.join('\n'); }

test('[B-3] BrickKit JSON：数组 / {parts} / {items} 包裹 + qty 别名 + color 已是 LDraw 码（不映射）', () => {
  const arr = parseBomBag([{ part: '3001', color: 15, qty: 2 }, { part: '3004', color: 4, quantity: 3 }]);
  assert.equal(arr.format, 'brickkit-json');
  assert.equal(arr.totalQty, 5);
  assert.deepEqual(arr.items.map((i) => i.color).sort((a, b) => a - b), [4, 15]);

  const wrapped = parseBomBag({ parts: [{ part: '3001', color: 71, count: 1 }] });
  assert.equal(wrapped.totalQty, 1);
  assert.equal(wrapped.items[0].color, 71, 'BrickKit JSON 的色号原样使用（71 就是 LDraw Light Bluish Grey）');

  const itemsWrapped = parseBomBag({ items: [{ part: '3001', color: 0, min: 2 }] });
  assert.equal(itemsWrapped.totalQty, 2);

  const asText = parseBomBag(JSON.stringify([{ part: '3001', color: 15, qty: 1 }]));
  assert.equal(asText.format, 'brickkit-json');
  assert.equal(asText.totalQty, 1);

  assert.throws(() => parseBomBag({ foo: 'bar' }), /必须是 \[\{ part, color, qty \}\] 数组/);
});

test('[B-4] 格式判定：auto 三判定 + 显式 format 覆盖 + 未知格式抛中文错', () => {
  assert.equal(detectBomFormat('<INVENTORY></INVENTORY>'), 'bricklink-xml');
  assert.equal(detectBomFormat('\uFEFF[{"part":"3001"}]'), 'brickkit-json');
  assert.equal(detectBomFormat('{"parts":[]}'), 'brickkit-json');
  assert.equal(detectBomFormat('Part,Color,Quantity\n3001,1,1'), 'rebrickable-csv');
  assert.equal(detectBomFormat([{ part: '3001' }]), 'brickkit-json');
  assert.throws(() => detectBomFormat('   '), /空字符串/);
  assert.throws(() => detectBomFormat(42), /无法识别的输入类型/);

  // 显式 format 覆盖：把 JSON 当 CSV 解析会因表头不合法而报错，说明覆盖生效
  assert.throws(() => parseBomBag('[{"part":"3001","color":15,"qty":1}]', { format: 'rebrickable-csv' }), /表头必须含/);
  assert.throws(() => parseBomBag(BL_XML, { format: 'csv' }), /未知格式/);
  assert.throws(() => parseBomBag(null), /不能为空/);
});

const model = (parts) => ({ format: 'brickbuild', version: '0.2', meta: { name: 'bom-model' }, parts });

test('[B-5] checkModelAgainstBomBag：完全覆盖 → ok:true、coverage 1、exceeded 空', () => {
  const bag = parseBomBag([
    { part: '3001', color: 15, qty: 2 },
    { part: '3004', color: 4, qty: 1 },
  ]);
  const res = checkModelAgainstBomBag(model([
    { id: 'p1', part: '3001', color: 15 },
    { id: 'p2', part: '3001', color: 15 },
    { id: 'p3', part: '3004', color: 4 },
  ]), bag, catalog);
  assert.equal(res.ok, true);
  assert.deepEqual(res.exceeded, []);
  assert.deepEqual(res.unused, []);
  assert.deepEqual(res.unknownInModel, []);
  assert.equal(res.coverage, 1);
  assert.equal(res.stats.modelTotal, 3);
  assert.equal(res.stats.matchedQty, 3);
  assert.equal(res.stats.coverageBasis, 'qty-weighted');
});

test('[B-6] checkModelAgainstBomBag：超用 → excess 精确 + bom-exceeded warning', () => {
  const bag = parseBomBag([{ part: '3001', color: 15, qty: 2 }]);
  const res = checkModelAgainstBomBag(model([
    { id: 'p1', part: '3001', color: 15 },
    { id: 'p2', part: '3001', color: 15 },
    { id: 'p3', part: '3001', color: 15 },
    { id: 'p4', part: '3001', color: 15 },
  ]), bag, catalog);
  assert.equal(res.ok, false);
  assert.equal(res.exceeded.length, 1);
  assert.deepEqual(
    { part: res.exceeded[0].part, color: res.exceeded[0].color, used: res.exceeded[0].used, available: res.exceeded[0].available, excess: res.exceeded[0].excess },
    { part: '3001', color: 15, used: 4, available: 2, excess: 2 },
  );
  assert.equal(res.coverage, 0.5, '4 件里只有 2 件被零件袋覆盖');
  const w = res.warnings.find((x) => x.code === 'bom-exceeded');
  assert.ok(w, `必须有 bom-exceeded warning：${JSON.stringify(res.warnings)}`);
  assert.match(w.msg, /超用|拼不出来/);
});

test('[B-7] checkModelAgainstBomBag：剩余按件数降序（漏拼提示），且不把「已用完」列进来', () => {
  const bag = parseBomBag([
    { part: '3001', color: 15, qty: 10 },
    { part: '3004', color: 4, qty: 3 },
    { part: '3020', color: 2, qty: 1 },
  ]);
  const res = checkModelAgainstBomBag(model([
    { id: 'p1', part: '3001', color: 15 },
    { id: 'p2', part: '3004', color: 4 },
  ]), bag, catalog);
  assert.equal(res.unused.length, 3);
  assert.deepEqual(res.unused.map((u) => u.remaining), [9, 2, 1], '必须按 remaining 降序');
  assert.equal(res.unused[0].part, '3001');
  assert.equal(res.unused[0].used, 1);
  assert.equal(res.unused[0].available, 10);
  assert.ok(res.warnings.some((w) => w.code === 'bom-unused'));
  assert.equal(res.coverage, 1, '模型侧 2 件都被覆盖 → coverage 1（剩余不算未覆盖）');
});

test('[B-8] checkModelAgainstBomBag：模型多出的 (件×色) → unknownInModel + bom-unknown-part', () => {
  const bag = parseBomBag([{ part: '3001', color: 15, qty: 2 }]);
  const res = checkModelAgainstBomBag(model([
    { id: 'p1', part: '3001', color: 15 },
    { id: 'p2', part: '3010', color: 0 },
    { id: 'p3', part: '3010', color: 0 },
    { id: 'p4', part: '3001', color: 4 },
  ]), bag, catalog);
  assert.equal(res.unknownInModel.length, 2);
  assert.deepEqual(res.unknownInModel.map((u) => `${u.part}|${u.color}`).sort(), ['3001|4', '3010|0']);
  assert.equal(res.unknownInModel[0].qty, 2, '按件数降序：3010×2 在前');
  assert.ok(res.warnings.some((w) => w.code === 'bom-unknown-part'));
  assert.equal(res.coverage, 0.25, '4 件里只有 1 件被覆盖');
});

test('[B-9] 色号字符串/数字等价、跨格式同一条目合并', () => {
  const bag = parseBomBag([
    { part: '3001', color: '15', qty: 1 },
    { part: '3001', color: 15, qty: 2 },
  ]);
  assert.equal(bag.items.length, 1);
  assert.equal(bag.items[0].qty, 3);

  const res = checkModelAgainstBomBag(model([
    { id: 'p1', part: '3001', color: '15' },
    { id: 'p2', part: '3001', color: 15 },
  ]), bag, catalog);
  assert.equal(res.coverage, 1);
  assert.deepEqual(res.unknownInModel, []);
});

test('[B-10] unmapped：映射不到的色号进 unmapped 并说明原因，绝不猜一个色号', () => {
  const bag = parseBomBag(csv([
    'part_num,color_id,quantity',
    '3001,424242,3',
    '3004,5,1',
  ]));
  assert.equal(bag.items.length, 1);
  assert.equal(bag.unmapped.length, 1);
  assert.equal(bag.unmapped[0].part, '3001');
  assert.equal(bag.unmapped[0].sourceColor, '424242');
  assert.ok(bag.unmapped[0].reason.length > 5);
  assert.equal(bag.totalQty, 1, 'totalQty 只算成功映射的条目');
});

test('[B-11] 空输入与全空袋：bom-empty warning，而不是静默通过', () => {
  const emptyXml = parseBomBag('<INVENTORY></INVENTORY>');
  assert.equal(emptyXml.items.length, 0);
  assert.ok(emptyXml.warnings.some((w) => w.code === 'bom-empty'));
  const emptyJson = parseBomBag([]);
  assert.ok(emptyJson.warnings.some((w) => w.code === 'bom-empty'));
  const res = checkModelAgainstBomBag(model([]), emptyJson, catalog);
  assert.equal(res.coverage, 1, '空模型对空袋：覆盖率按 1 处理（无未覆盖件）');
  assert.equal(res.ok, true);
});

test('[B-12] 入参校验：非模型、非 bag 都抛中文错误', () => {
  const bag = parseBomBag([{ part: '3001', color: 15, qty: 1 }]);
  assert.throws(() => checkModelAgainstBomBag({}, bag, catalog), /model 必须有 parts 数组/);
  assert.throws(() => checkModelAgainstBomBag(model([]), { items: null }, catalog), /bomBag 必须是/);
});
