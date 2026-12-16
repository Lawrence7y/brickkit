// Phase 33 / HY4-3132：常见高频科技件的真实连接器语义与共享覆盖层验收。
//
// 锁定四件事：
//   ① 51 个 common/high_use 零连接器件里，30 个有官方 .dat 几何证据的件在唯一合并入口拿到接口；
//   ② CLI / Builder / viewer 共用 mergeCatalogParts，因此覆盖层三方逐字段一致；
//   ③ 真实配对（十字轴↔十字孔、轴穿圆孔、圆销↔圆孔）能 snap + partsConnected + Builder validate；
//   ④ 旋转、负向滑移、横向错位、轴线不符、圆销进十字孔都必须失败，且错位仍被碰撞模块报穿模。
//
// 不依赖 out/ 或 catalog/ldraw-full：几何证据直接写进 src/core/catalog/connector-overlay.js 的
// evidence 字段；这里只验证共享运行时定义与引擎行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  mergeCatalogParts, partConnectors, partsConnected, partsCollide, partBoxes,
  connectorPairMatches, snapPart, validate,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { normalizeBuilderCatalog } from '../src/core/builder/catalog-source.js';
import { cat as viewerCat } from '../src/viewer/geom.js';
import {
  CONNECTOR_OVERLAY, connectorOverlayFor, hasConnectorOverlay,
} from '../src/core/catalog/connector-overlay.js';
import {
  shaftProfileOf, crossProfileShaftParts, verifiedCrossProfileShaftParts,
  crossProfileShaftEvidence, roundProfilePinParts,
} from '../src/core/connectors/compatibility.js';

const probe = (part, at = [0, 0, 0], rot = 0, up = '+y', id = part) => ({ id, part, at, rot, up, snot: 0 });
const conn = (part, ...rest) => partConnectorsOf(probe(part, ...rest), part);
function partConnectorsOf(p, partNo) {
  const def = p.part === partNo ? (viewerCat.parts[partNo] || builderCat.parts[partNo]) : viewerCat.parts[p.part];
  return partConnectors(p, def);
}
const builderCat = normalizeBuilderCatalog();

/** 从 ranked.csv 复算 common/high_use 且连接器记录数=0 的零件并集（运行时不依赖 out/） */
function originalZeroUnion() {
  const ids = [
    '2387','2389','2496','2851','3707','3708','3737','4158','4367','4519','5405','6610','14696',
    '16091','18947','18948','19119','23948','24122','24375','24855','27938','30153','32073',
    '32270','32293','32474','32606','37695','39888','41530','42195','42924','44294','48267',
    '50335','50451','50943','52731','58176','59443','60485','61332','69778','71682','80477',
    '89679','98834','100943','32123b','3648b',
  ];
  return ids.sort();
}
const FIXED = [
  // 裸十字轴（cross 截面）
  '4519','32073','44294','3707','60485','3737','23948','3708','50451',
  // 标准圆销（round 截面）
  '61332','42924','39888','80477',
  // 十字轴孔
  '32123b','59443','32270','42195','18948','27938','69778','48267',
  '5405','4158','71682','2387','2389','89679','52731','32474','41530',
  // 递归子件 / 物理孔腔中心新增（原 21 件中的 2 件）
  '3648b','100943',
];
const UNRESOLVED = [
  '2496','2851','4367','6610','14696','16091','18947','19119',
  '24122','24375','24855','30153','32293','32606','37695','50335','50943',
  '58176','98834',
];

test('P33.01 官方几何覆盖层：51 个零连接器件中 32 个已补，19 个未核实保持空接口', () => {
  const union = originalZeroUnion();
  assert.equal(union.length, 51, 'ranked.csv 的 common/high_use 零连接器并集应为 51 件');
  const fixed = union.filter((id) => hasConnectorOverlay(id));
  assert.deepEqual(fixed.sort(), [...FIXED].sort());
  assert.deepEqual(union.filter((id) => !hasConnectorOverlay(id)).sort(), [...UNRESOLVED].sort());
  for (const id of FIXED) {
    const entry = connectorOverlayFor(id);
    assert.ok(entry && entry.evidence && entry.fields, `${id} 必须留下 .dat 几何证据`);
    const c = conn(id);
    assert.ok(c.studs.length + c.receptors.length > 0, `${id} 合并后必须有真实连接器记录`);
  }
  for (const id of UNRESOLVED) {
    assert.equal(hasConnectorOverlay(id), false, `${id} 不应被伪造连接器`);
    const c = conn(id);
    assert.equal(c.studs.length + c.receptors.length, 0, `${id} 保持零连接器（原因见 before-after.json）`);
  }
  // 扩展源文件 / 精选目录都未被改写
  // 32123a 是任务点名的近亲件（不在 ranked 并集内），同样按官方 axl2hole 几何补孔。
  assert.ok(hasConnectorOverlay('32123a'));
  assert.ok(conn('32123a').receptors.length > 0);
  assert.equal(CONNECTOR_OVERLAY['30153'], undefined);
  assert.equal(hasConnectorOverlay('4519'), true);
});

test('P33.02 CLI / Builder / viewer 三方同源：覆盖层只经 mergeCatalogParts 施加', () => {
  const direct = mergeCatalogParts(
    JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts,
    JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts,
  );
  for (const id of FIXED) {
    const fields = connectorOverlayFor(id).fields;
    for (const [key, value] of Object.entries(fields)) {
      assert.deepEqual(direct.parts?.[id]?.[key] ?? direct[id]?.[key], value, `CLI merge ${id}.${key}`);
      assert.deepEqual(builderCat.parts[id][key], value, `Builder ${id}.${key}`);
      assert.deepEqual(viewerCat.parts[id][key], value, `viewer ${id}.${key}`);
    }
  }
  // 幂等：同一份合并结果再走一次 merge，连接器不翻倍
  const again = mergeCatalogParts(direct, {});
  for (const id of FIXED) {
    const a = partConnectors(probe(id), direct[id]);
    const b = partConnectors(probe(id), again[id]);
    assert.equal(a.studs.length + a.receptors.length, b.studs.length + b.receptors.length, `${id} merge 幂等`);
  }
});

test('P33.03 截面族证据表：cross 运行期已核实、round 圆销；phase27 跟踪镜像审计范围不变', () => {
  // phase27 P27.11/P27.12 的全量复算仍只认已跟踪镜像里的 3705/3706，不把未跟踪快照塞进审计表。
  assert.deepEqual(crossProfileShaftParts(), ['3705', '3706']);
  const verifiedCross = verifiedCrossProfileShaftParts();
  for (const id of ['3705','3706','4519','32073','44294','3707','60485','3737','23948','3708','50451']) {
    assert.ok(verifiedCross.includes(id), `${id} 必须在运行期 cross 证据表内`);
    assert.equal(shaftProfileOf(id), 'cross', `${id} 不得再降级为 unknown`);
    assert.match(crossProfileShaftEvidence(id)?.evidence || '', /axlehol8/, `${id} 证据必须写明十字轴杆`);
    if (!['3705','3706'].includes(id)) {
      assert.match(connectorOverlayFor(id).evidence, new RegExp(`${id}\\.dat`), `证据必须逐件写真实文件名：${id}`);
    }
  }
  for (const id of ['61332','42924','39888','80477']) {
    assert.equal(shaftProfileOf(id), 'round', `${id} 圆销截面`);
    assert.ok(roundProfilePinParts().includes(id));
  }
  assert.equal(shaftProfileOf('32474'), 'unknown', '球头件不猜截面族');
});

test('P33.04 直接 + 旋转 + 负向滑移：十字轴 4519 ↔ 半轴衬 32123b 真扣合', () => {
  const bush = probe('32123b');
  const axle = snapPart(bush, viewerCat.parts['32123b'], 0,
    { id: 'ax', part: '4519' }, viewerCat.parts['4519'], 0, { under: true });
  assert.ok(partsConnected(axle, viewerCat.parts['4519'], bush, viewerCat.parts['32123b']));
  assert.equal(partsCollide(axle, viewerCat.parts['4519'], partBoxes(axle, viewerCat.parts['4519']), bush, viewerCat.parts['32123b'], partBoxes(bush, viewerCat.parts['32123b'])), null, '合法嵌套不报穿模');
  const axisIdx = 2; // 插入后轴沿 z（snap rot=90），滑移沿 z（负向也要成立）
  for (const slide of [-0.4, 0, 0.4]) {
    const at = [...axle.at]; at[axisIdx] += slide;
    const moved = probe('4519', at, axle.rot, axle.up, 'ax');
    assert.ok(partsConnected(moved, viewerCat.parts['4519'], bush, viewerCat.parts['32123b']),
      `沿轴滑移 ${slide} 格仍为真扣合`);
  }
  // 完全滑出轴端：不再啮合
  const far = [...axle.at]; far[axisIdx] += 3.2;
  assert.equal(partsConnected(probe('4519', far, axle.rot, axle.up, 'ax'), viewerCat.parts['4519'], bush, viewerCat.parts['32123b']), false);
  // 横向错位：不得扣合，且仍按既有碰撞规则报穿模
  const off = [...axle.at]; off[0] += 0.5; // 垂直轴（x）错位，不是沿轴滑移
  const offPart = probe('4519', off, axle.rot, axle.up, 'ax');
  assert.equal(partsConnected(offPart, viewerCat.parts['4519'], bush, viewerCat.parts['32123b']), false);
  assert.notEqual(partsCollide(offPart, viewerCat.parts['4519'], partBoxes(offPart, viewerCat.parts['4519']), bush, viewerCat.parts['32123b'], partBoxes(bush, viewerCat.parts['32123b'])), null, '错位仍应报穿模（不做越权豁免）');
  // 轴线错误：不得扣合
  const wrong = probe('4519', axle.at, 0, '+y', 'ax');
  assert.equal(partsConnected(wrong, viewerCat.parts['4519'], bush, viewerCat.parts['32123b']), false, '轴线不同向必须失败');
});

test('P33.05 圆销 42924 ↔ 圆销孔 3700 成立；圆销进十字孔 / 十字轴进错孔按截面族拒绝', () => {
  const brick = probe('3700');
  const pin = snapPart(brick, viewerCat.parts['3700'], 2,
    { id: 'pin', part: '42924' }, viewerCat.parts['42924'], 0, { under: true });
  assert.ok(partsConnected(pin, viewerCat.parts['42924'], brick, viewerCat.parts['3700']));
  assert.equal(partsCollide(pin, viewerCat.parts['42924'], partBoxes(pin, viewerCat.parts['42924']), brick, viewerCat.parts['3700'], partBoxes(brick, viewerCat.parts['3700'])), null);
  assert.throws(() => snapPart(probe('32123b'), viewerCat.parts['32123b'], 0,
    { id: 'pin', part: '42924' }, viewerCat.parts['42924'], 0, { under: true }),
    /标准圆销端.*十字轴孔|接口类型不匹配/, '圆销不得进十字孔');
  // 同位置换成十字轴则成立（截面族是唯一变量）
  assert.ok(partsConnected(snapPart(probe('32123b'), viewerCat.parts['32123b'], 0,
    { id: 'ax', part: '4519' }, viewerCat.parts['4519'], 0, { under: true }), viewerCat.parts['4519'],
    probe('32123b'), viewerCat.parts['32123b']));
});

test('P33.06 真实装配闭环：Builder add + validate 0 error / 0 warning', () => {
  const b = createBuilder({ meta: { name: 'phase33-axle-bush', front: '+z' } });
  const bush = b.add('32123b', 14, { at: [0, 0, 0], step: 1 });
  const axle = b.add('4519', 15, { on: bush.id, stud: 0, receptor: 0, under: true, step: 2 });
  assert.equal(axle.rot, 90, '轴向接口姿态应自动求解为 rot=90');
  const v = b.validate({ seamAudit: true, motionAudit: true });
  assert.equal(v.ok, true, `真实轴衬装配应 validate 通过：${JSON.stringify(v.errors)}`);
  assert.deepEqual(v.warnings.map((w) => w.code), []);

  const b2 = createBuilder({ meta: { name: 'phase33-pin-brick', front: '+z' } });
  const brick = b2.add('3700', 0, { at: [0, 0, 0], step: 1 });
  const pin = b2.add('42924', 0, { on: brick.id, stud: 2, receptor: 0, under: true, step: 2 });
  assert.ok(partsConnected(pin, viewerCat.parts['42924'], brick, viewerCat.parts['3700']));
  const v2 = b2.validate({ seamAudit: true, motionAudit: true });
  assert.equal(v2.ok, true, `圆销插科技砖应 validate 通过：${JSON.stringify(v2.errors)}`);
});

test('P33.07 序列化不变：连接器公开字段与 JSON 形状不受覆盖层影响', () => {
  for (const id of ['4519','32123b','42924']) {
    const c = conn(id);
    const json = JSON.parse(JSON.stringify(c));
    const leaked = [...(json.studs || []), ...(json.receptors || [])]
      .some((x) => Object.keys(x).some((k) => /overlay|evidence|bore|halfLength/i.test(k)));
    assert.equal(leaked, false, `${id} 的 JSON 不得泄漏覆盖层/内部字段`);
    for (const side of [c.studs, c.receptors]) for (const x of side) {
      assert.equal(Array.isArray(x.pos) && x.pos.length === 3 && x.pos.every(Number.isFinite), true);
    }
  }
});

test('P33.08 80477 销端偏置与长度：球头端不得当销，销杆只用正端实测 0.9 格', () => {
  const raw = conn('80477');
  assert.equal(raw.studs.length, 1, '80477 只有一个摩擦销记录，球头不生成 pin');
  assert.equal(raw.receptors.length, 0, '80477 没有可被误当 Female 的球窝记录');
  const pin = raw.studs[0];
  assert.deepEqual(pin.pos, [2.5, 1, 0.5], '销中心应落在正 x 端（零件中心 1.5 + 本地 1.0），不是整件中心');
  assert.equal(pin.len, 0.9, '销杆长度取 x=2..20 LDU 的实测 0.9 格，不能按整件 3 格');
  const HALF = Symbol.for('brickkit.shaftHalfLength');
  assert.equal(pin[HALF], 0.45, '轴杆半长必须按显式 len 收敛到 0.45 格');
  const brick = probe('3700');
  const snapped = snapPart(brick, viewerCat.parts['3700'], 2,
    { id: 'p', part: '80477' }, viewerCat.parts['80477'], 0, { under: true });
  assert.ok(partsConnected(snapped, viewerCat.parts['80477'], brick, viewerCat.parts['3700']), '80477 正端摩擦销插圆孔成立');
  assert.throws(() => snapPart(probe('32123b'), viewerCat.parts['32123b'], 0,
    { id: 'p', part: '80477' }, viewerCat.parts['80477'], 0, { under: true }), /标准圆销端/);
});

test('P33.09 递归子件孔腔：3648b 中心轴孔、100943 两处竖向十字孔都能真插 4519', () => {
  for (const [id, idx] of [['3648b', 0], ['100943', 0], ['100943', 2]]) {
    const female = probe(id);
    const snapped = snapPart(female, viewerCat.parts[id], idx,
      { id: 'ax', part: '4519' }, viewerCat.parts['4519'], 0, { under: true });
    assert.ok(partsConnected(snapped, viewerCat.parts['4519'], female, viewerCat.parts[id]),
      `${id} 孔 #${idx} 应能插入 4519 十字轴`);
  }
  assert.equal(conn('3648b').receptors.length, 2, '3648b 是贯通孔，两端孔口各一条记录');
  assert.equal(conn('100943').receptors.length, 4, '100943 两孔各两端孔口');
});

test('P33.10 贯通孔双孔口：32270 与镜像 2387/2389 的孔腔横跨两端，不是单口点', () => {
  const BORE = Symbol.for('brickkit.boreAxialSpan');
  for (const id of ['32270', '2387', '2389']) {
    const axles = conn(id).receptors.filter((r) => r.kind === 'axle');
    const spans = new Set(axles.map((r) => {
      const b = r[BORE];
      assert.ok(b, `${id} 轴孔应有孔腔区间`);
      return `${b.axis}|${b.lo}|${b.hi}`;
    }));
    assert.ok([...spans].some((k) => {
      const [, lo, hi] = k.split('|');
      return Number(hi) - Number(lo) > 0.5;
    }), `${id} 至少一个孔腔应有真实跨度，不能退化为单点`);
  }
  assert.deepEqual(
    conn('2387').receptors.map((r) => r.pos),
    conn('2389').receptors.map((r) => r.pos),
    '2389 的 x 镜像变换作用在 x=0 的孔上，孔位与 2387 相同',
  );
});
