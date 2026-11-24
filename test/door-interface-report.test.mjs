// 报告层（doorInterfaceReport）的正反例：把「哪个门、哪一处销、什么结论、为什么」钉住，
// 这样接进 validate 时只需做状态映射，不必在 validate 里再长一遍逻辑。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { doorInterfaceReport } from '../src/core/door-interface-report.mjs';
import { mergeCatalogParts } from '../src/core/core.js';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const cat = { parts: mergeCatalogParts(ext, curated) };
const IFACE = JSON.parse(fs.readFileSync('catalog/interfaces.json', 'utf8'));
const cottage = () => JSON.parse(fs.readFileSync('examples/cottage.brick.json', 'utf8'));

test('cottage：两处销的结论都是 empty，径向偏差记录为实测 0.05 格', () => {
  const rep = doorInterfaceReport(cottage(), cat, IFACE);
  assert.equal(rep.length, 2, '这扇门应有两处销');
  for (const f of rep) {
    assert.equal(f.state, 'empty', JSON.stringify(f));
    assert.equal(f.radial, 0.05, '偏心必须如实记录，不能被四舍五入成 0');
  }
});

test('门整体挪 0.5 格：销孔不同轴 → volume(axis-mismatch)（配对错误按穿透处理，不是 undecided）', () => {
  const m = cottage();
  const door = m.parts.find((p) => p.part === '60623');
  door.at = [door.at[0], door.at[1], door.at[2] + 0.5];
  const rep = doorInterfaceReport(m, cat, IFACE);
  assert.equal(rep.length, 2);
  for (const f of rep) {
    assert.equal(f.state, 'volume', JSON.stringify(f));
    assert.equal(f.reason, 'axis-mismatch');
    assert.ok(f.radial > 0.15, `径向偏差应超过容差：${f.radial}`);
  }
});

test('销离开孔深后即使不碰门框也不能当作合法配孔', () => {
  const m = cottage();
  const door = m.parts.find((p) => p.part === '60623');
  door.at[1] += 1;
  const rep = doorInterfaceReport(m, cat, IFACE);
  assert.equal(rep.length, 2);
  assert.ok(rep.every((f) => f.state === 'volume' && f.reason === 'axial-mismatch'), JSON.stringify(rep));
  assert.ok(rep.every((f) => f.witness.kind === 'pin-outside-hole-depth'));
  assert.ok(rep.every((f) => f.witness.pin.y0 > f.witness.hole.y1));
});

test('轴向安装只容许数值边界误差，半片错位必须拒绝', () => {
  for (const offset of [-0.5, -0.01, 0.01, 0.5]) {
    const m = cottage();
    m.parts.find((p) => p.part === '60623').at[1] += offset;
    const rep = doorInterfaceReport(m, cat, IFACE);
    assert.ok(rep.every((f) => f.state === 'volume' && f.reason === 'axial-mismatch'), JSON.stringify({ offset, rep }));
  }
  const m = cottage();
  m.parts.find((p) => p.part === '60623').at[1] += 0.0001;
  assert.ok(doorInterfaceReport(m, cat, IFACE).every((f) => f.state === 'empty'));
});

test('姿态扫掠真的会改变结论：把转轴挪开 0.3 格后，某些姿态必须判穿透', () => {
  const m = cottage();
  const mech = m.mechanisms.find((x) => x.id === 'door');
  // 转轴挪到销外侧 0.3 格：销从此不再绕自身轴转，而是绕着一段空轴公转 → 必有姿态脱出销座
  mech.pivot = [mech.pivot[0] + 0.3, mech.pivot[1], mech.pivot[2]];
  const rep = doorInterfaceReport(m, cat, IFACE);
  assert.ok(rep.length > 0);
  const bad = rep.filter((f) => f.state === 'volume');
  assert.ok(bad.length > 0, `偏轴旋转必须被判穿透（否则扫掠等于摆设）：${JSON.stringify(rep)}`);
  assert.ok(bad.every((f) => Number.isFinite(f.worstAngle)), '必须指出出问题的角度');
  assert.ok(bad.some((f) => f.worstAngle > 0), '问题应出现在旋转过程中，而不只是 0°');
});

test('cottage：20 个姿态（0..95°）下两处销都保持 empty', () => {
  const rep = doorInterfaceReport(cottage(), cat, IFACE);
  assert.equal(rep.length, 2);
  for (const f of rep) {
    assert.equal(f.state, 'empty', JSON.stringify(f));
    assert.equal(f.poses, 20, '0..95° 按 ≤5° 采样应为 20 个姿态');
  }
});

test('非竖直机构轴不得只旋转圆柱中心后宣称残余为空', () => {
  const m = cottage();
  const mech = m.mechanisms.find((x) => x.id === 'door');
  mech.axis = [1, 0, 0];
  // Near 180 degrees the x/z projection stays close to the original axes, while
  // actual pin heights and directions have changed. The old solver returned empty.
  mech.range = [180, 180.01];
  const rep = doorInterfaceReport(m, cat, IFACE);
  assert.ok(rep.length > 0);
  assert.ok(rep.every((f) => f.state === 'undecided' && f.reason === 'unsupported-motion-axis'), JSON.stringify(rep));
});

test('共享门框的同一孔不能被两枚销消费，且结论不受门实例顺序影响', () => {
  const m = cottage();
  const door = m.parts.find((p) => p.part === '60623');
  m.parts.push({ ...structuredClone(door), id: 'duplicate-door' });
  for (const model of [m, { ...m, parts: [...m.parts].reverse() }]) {
    const rep = doorInterfaceReport(model, cat, IFACE);
    assert.equal(rep.length, 4);
    assert.ok(rep.every((f) => f.state === 'volume' && f.reason === 'hole-already-used'), JSON.stringify(rep));
    assert.equal(new Set(rep.map((f) => f.holeIndex)).size, 2);
    assert.ok(rep.every((f) => f.witness.pins.length === 2));
  }
});

test('不同门框实例的同编号孔分别可用，mount 不跨实例配孔', () => {
  const m = cottage();
  const door = structuredClone(m.parts.find((p) => p.part === '60623'));
  const frame = structuredClone(m.parts.find((p) => p.id === door.mount));
  door.id = 'second-door'; frame.id = 'second-frame'; door.mount = frame.id;
  door.at[0] += 20; frame.at[0] += 20;
  m.parts.push(frame, door);
  const rep = doorInterfaceReport(m, cat, IFACE);
  assert.equal(rep.length, 4);
  assert.ok(rep.every((f) => f.state === 'empty'), JSON.stringify(rep));
  assert.ok(rep.filter((f) => f.doorId === door.id).every((f) => f.frameId === frame.id));
  // Even though an unrelated frame is nearby, the declared mount must be used.
  door.mount = m.parts.find((p) => p.part === '60596' && p.id !== frame.id).id;
  const wrong = doorInterfaceReport(m, cat, IFACE).filter((f) => f.doorId === door.id);
  assert.ok(wrong.every((f) => f.state === 'volume' && f.reason === 'axis-mismatch'), JSON.stringify(wrong));
});

test('缺接口证据 → undecided(missing-feature)；有门无框 → undecided(no-frame)', () => {
  const noEvidence = doorInterfaceReport(cottage(), cat, { parts: {} });
  assert.ok(noEvidence.every((f) => f.state === 'undecided' && f.reason === 'missing-feature'), JSON.stringify(noEvidence));

  const orphan = cottage();
  const door = orphan.parts.find((p) => p.part === '60623');
  delete door.mount;
  const rep = doorInterfaceReport(orphan, cat, IFACE);
  assert.deepEqual([rep[0].state, rep[0].reason], ['undecided', 'no-frame']);
});

test('错位门必须落到 volume（配对错误），而不是 undecided', () => {
  // 层职责：report 层负责「配对/轴」层面的结论；「门板撞竖框」这类实体相交由 residual 层判，
  // 已在 test/door-interface-residual.test.mjs 与 door-interface-fixture 里覆盖。
  const m = cottage();
  const door = m.parts.find((p) => p.part === '60623');
  door.at = [door.at[0] + 0.35, door.at[1], door.at[2]];
  const rep = doorInterfaceReport(m, cat, IFACE);
  const bad = rep.filter((f) => f.state === 'volume');
  assert.ok(bad.length > 0, `错位门必须报 volume：${JSON.stringify(rep)}`);
  for (const f of bad) {
    assert.ok(f.reason === 'axis-mismatch' || f.reason === 'no-mating-hole' || f.witness,
      'volume 必须能说明原因（配对层面给 reason，实体层面给 witness）');
  }
});
