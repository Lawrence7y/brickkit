import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  barClipMatches,
  connectorPairMatches,
  studIntrusionFindings,
  mechanicalShaftInterferenceFindings,
  partConnectors,
  partBoxes,
  partsConnected,
} from '../src/core/core.js';
import { enumerateCandidates, matchesStudAntistud } from '../src/core/actions-v1/candidates.js';
import { executeFixtureCases, aggregateFixtures } from '../src/core/assets-v1/fixtures.js';

const cat = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));

test('(a) 凸点防穿模：已扣合零件对中未被接住的凸点穿入实体仍必须检出（废除 if (connected) continue 的全对跳过）', () => {
  const defB = cat.parts['3023']; // 1x2 plate
  // Part A：底孔仅有第 0 格 (0,0,0)，但其实体盒覆盖两格 [0, 2]
  const defA = {
    name: 'Test Part with 1 antistud but 2-stud solid body',
    kind: 'plate',
    size: [2, 1],
    h: 1,
    boxes: [{ x0: 0, y0: 1, z0: 0, x1: 2, y1: 2, z1: 1 }],
    antistudCells: [[0, 0, 0]],
  };

  const pB = { id: 'pB', part: '3023', color: 0, at: [0, 0, 0], rot: 0, up: '+y' };
  const pA = { id: 'pA', part: 'customA', color: 0, at: [0, 1, 0], rot: 0, up: '+y' };

  const cA = partConnectors(pA, defA);
  const cB = partConnectors(pB, defB);
  const connMap = new Map([['pA', cA], ['pB', cB]]);
  const entries = [
    { id: 'pA', p: pA, def: defA, boxes: [{ x0: 0, y0: 1, z0: 0, x1: 2, y1: 2, z1: 1 }] },
    { id: 'pB', p: pB, def: defB, boxes: partBoxes(pB, defB) },
  ];

  assert.equal(partsConnected(pA, defA, pB, defB, cA, cB), true, '零件 A 与 B 之间通过 0 号凸点底孔构成真实扣合');
  const findings = studIntrusionFindings({ entries, connMap });
  assert.equal(findings.length, 1, '未被接住的 1 号凸点穿入实体必须被检出');
  assert.equal(findings[0].studOwner, 'pB');
  assert.equal(findings[0].intruder, 'pA');
  assert.equal(findings[0].stud.index, 1);
});

test('(b) 机械连接轴向严格一致：bar/clip 与 pin/hole/axle 在轴向不匹配时拒绝扣合', () => {
  // bar vs clip
  const barX = { kind: 'bar', pos: [0.5, 0.5, 1.22], dir: '+z', axis: 'x' };
  const clipY = { kind: 'clip', pos: [0.5, 0.5, 1.22], dir: '+z', axis: 'y' };
  const clipX = { kind: 'clip', pos: [0.5, 0.5, 1.22], dir: '+z', axis: 'x' };

  assert.equal(barClipMatches(barX, clipY), false, '轴向不同 (x vs y) 时 barClipMatches 必须返回 false');
  assert.equal(barClipMatches(barX, clipX), true, '轴向同为 x 时 barClipMatches 匹配成功');
  assert.equal(connectorPairMatches(barX, clipY), false);
  assert.equal(connectorPairMatches(barX, clipX), true);

  // pin vs hole
  const pinX = { kind: 'pin', pos: [1, 1, 1], dir: '+x', axis: 'x' };
  const holeZ = { kind: 'hole', pos: [1, 1, 1], dir: '+z', axis: 'z' };
  const holeX = { kind: 'hole', pos: [1, 1, 1], dir: '+x', axis: 'x' };

  assert.equal(connectorPairMatches(pinX, holeZ), false, '轴向不同 (x vs z) 时 pin/hole 必须拒绝扣合');
  assert.equal(connectorPairMatches(pinX, holeX), true, '同轴 x 时 pin/hole 匹配成功');

  // pin vs axle
  const axleY = { kind: 'axle', pos: [1, 1, 1], dir: '+y', axis: 'y' };
  const axleX = { kind: 'axle', pos: [1, 1, 1], dir: '+x', axis: 'x' };
  assert.equal(connectorPairMatches(pinX, axleY), false);
  assert.equal(connectorPairMatches(pinX, axleX), true);
});

test('(c) 机械轴/插销净空干涉扫描：实心障碍物横穿机械销路径时触发 pin-blocked', () => {
  const entries = [
    { id: 'pinPart', boxes: [{ x0: 0, y0: 0, z0: 0, x1: 0.5, y1: 3, z1: 1 }] },
    { id: 'blocker', boxes: [{ x0: 0.8, y0: 0, z0: 0, x1: 1.2, y1: 3, z1: 1 }] },
  ];

  const connMap = new Map([
    ['pinPart', {
      studs: [{ index: 0, kind: 'pin', pos: [0.5, 1, 0.5], dir: '+x', axis: 'x', span: 0.5 }],
      receptors: [],
    }],
    ['blocker', {
      studs: [],
      receptors: [],
    }],
  ]);

  const findings = mechanicalShaftInterferenceFindings({ entries, connMap });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].code, 'pin-blocked');
  assert.equal(findings[0].pinOwner, 'pinPart');
  assert.equal(findings[0].blocker, 'blocker');
  assert.ok(findings[0].axisOverlap > 0);
});

test('(d) 候选枚举：支持 bar <-> clip, pin <-> hole, pin <-> axle 双向无穿模枚举', () => {
  // matchesStudAntistud 映射完备
  assert.equal(matchesStudAntistud({ kind: 'bar' }, { kind: 'clip' }), 'bar-clip-v1');
  assert.equal(matchesStudAntistud({ kind: 'pin' }, { kind: 'hole' }), 'pin-hole-v1');
  assert.equal(matchesStudAntistud({ kind: 'pin' }, { kind: 'axle' }), 'pin-axle-v1');
  assert.equal(matchesStudAntistud({ kind: 'rim' }, { kind: 'tyre' }), 'tyre-rim-v1');

  // 方向 1：父件 48336 (bar) -> 子件 63868 (clip)
  const state1 = { nodes: [{ nodePath: 'p1', partId: '48336', at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }] };
  const res1 = enumerateCandidates(state1, { childPartId: '63868', parentConnectorIds: ['cbar#2'] }, cat);
  assert.ok(res1.ok);
  assert.ok(res1.count >= 1);
  assert.equal(res1.items[0].mateProfile, 'bar-clip-v1');

  // 方向 2：父件 63868 (clip) -> 子件 48336 (bar)
  const state2 = { nodes: [{ nodePath: 'p1', partId: '63868', at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }] };
  const res2 = enumerateCandidates(state2, { childPartId: '48336', parentConnectorIds: ['cclip#2'] }, cat);
  assert.ok(res2.ok);
  assert.ok(res2.count >= 1);
  assert.equal(res2.items[0].mateProfile, 'bar-clip-v1');

  // 方向 2：父件 2444 (hole) -> 子件 2780 (pin)
  const state3 = { nodes: [{ nodePath: 'p1', partId: '2444', at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }] };
  const res3 = enumerateCandidates(state3, { childPartId: '2780', parentConnectorIds: ['chole#4'] }, cat);
  assert.ok(res3.ok);
  assert.ok(res3.count >= 1);
  assert.equal(res3.items[0].mateProfile, 'pin-hole-v1');

  // 方向 1：父件 2780 (pin) -> 子件 2444 (hole)
  const state4 = { nodes: [{ nodePath: 'p1', partId: '2780', at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }] };
  const res4 = enumerateCandidates(state4, { childPartId: '2444', parentConnectorIds: ['cpin#0'] }, cat);
  assert.ok(res4.ok);
  assert.ok(res4.count >= 1);
  assert.equal(res4.items[0].mateProfile, 'pin-hole-v1');
});

test('(e) 夹具覆盖：非凸点特殊接口 (bar/clip/pin/hole/ball) 夹具执行 0 警告且正反例均如期通过', () => {
  for (const partId of ['48336', '63868', '2780', '2444', '14417']) {
    const file = `catalog/assets-v1/fixtures/${partId}.json`;
    assert.ok(fs.existsSync(file), `夹具文件 ${file} 必须存在`);
    const cases = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { evidence, warnings } = executeFixtureCases(partId, cases, cat);
    assert.equal(warnings.length, 0, `零件 ${partId} 的夹具执行必须 0 警告，实际：${JSON.stringify(warnings)}`);
    const values = Object.values(evidence);
    assert.ok(values.length >= 1, `零件 ${partId} 必须产出有效接口证据`);
    assert.ok(values[0].positive >= 1, `零件 ${partId} 必须包含通过的正例`);
    assert.ok(values[0].negative >= 1, `零件 ${partId} 必须包含通过的反例`);
  }
});
