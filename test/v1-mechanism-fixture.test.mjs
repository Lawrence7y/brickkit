// Exercise the composition used by rendering and camera fitting, not a test copy.
// Animation semantics do not establish the physical fit of cottage's door.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { PLATE, localToWorld, partConnectors } from '../src/core/core.js';
import { cat, baseMatrix, mechMatrix, composePartMatrix } from '../src/viewer/geom.js';

const PIVOT = [0.5, 4, 0];
const hinge = { type: 'hinge', pivot: PIVOT, axis: [1, 0, 0] };
const part = (id, at, extra = {}) => ({ id, part: '3024', color: 4, at, rot: 0, ...extra });
const moving = [part('m1', [0, 4, 0]), part('m2', [1, 4, 0])];
const object = (p, mechanisms = []) => ({
  p, base: baseMatrix(p, cat.parts[p.part]), mechs: mechanisms,
  off: new THREE.Vector3(), offTarget: new THREE.Vector3(), stageOff: new THREE.Vector3(),
  staged: false, drop: 1, dropH: 2.6,
});
const motion = (m = hinge, cur = 0, target = cur) => ({ m, cur, target });
const pose = (o, target = false, staged = o.staged) => composePartMatrix(o, new THREE.Matrix4(), target, staged);
const near = (actual, expected, message = '') => {
  assert.equal(actual.length, expected.length);
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-10, `${message} [${i}]: ${v} != ${expected[i]}`));
};
const distances = (points) => points.flatMap((p, i) => points.slice(i + 1).map((q) => p.distanceTo(q)));

test('P0-4 基础矩阵：六向 up 与四向 rot 和引擎的局部到世界坐标一致', () => {
  for (const up of ['+y', '-y', '+x', '-x', '+z', '-z']) for (const rot of [0, 90, 180, 270]) {
    const p = part('p', [2, 7, -3], { up, rot });
    for (const local of [[0, 0, 0], [0.3, 0.2, -0.4]]) {
      const expected = localToWorld(p, cat.parts[p.part], ...local);
      near(new THREE.Vector3(...local).applyMatrix4(baseMatrix(p, cat.parts[p.part])).toArray(),
        [expected[0], expected[1] * PLATE, expected[2]], `${up}/${rot}`);
    }
  }
});

test('P0-4 固定端：动件开合不改变非运动件；铰轴上的点不漂移', () => {
  const fixed = object(part('fixed', [0, 0, 0])), before = fixed.base.elements.slice();
  const pivot = new THREE.Vector3(PIVOT[0], PIVOT[1] * PLATE, PIVOT[2]);
  for (const deg of [0, 15, 45, 90]) {
    pose(object(moving[0], [motion(hinge, deg)]));
    near(pose(fixed).elements, before);
    near(pivot.clone().applyMatrix4(mechMatrix(hinge, deg)).toArray(), pivot.toArray());
  }
  // Independent numeric oracle: +90 degrees about x maps +y to +z.
  near(pivot.clone().add(new THREE.Vector3(0, 1, 0)).applyMatrix4(mechMatrix(hinge, 90)).toArray(), [0.5, 4 * PLATE, 1]);
});

test('P0-4 刚体与往返：生产 compose 保持组内距离、base 和模型坐标', () => {
  const mm = motion(), objects = moving.map((p) => object(p, [mm]));
  const before = JSON.stringify(objects.map((o) => ({ p: o.p, base: o.base.elements })));
  const points = () => objects.flatMap((o) => [[0, 0, 0], [0.3, 0.2, -0.1]].map((v) => new THREE.Vector3(...v).applyMatrix4(pose(o))));
  const ref = distances(points()), initial = objects.map((o) => pose(o).elements.slice());
  for (const deg of [0, 15, 30, 60, 90, 60, 30, 0]) { mm.cur = deg; near(distances(points()), ref, `angle ${deg}`); }
  objects.forEach((o, i) => near(pose(o).elements, initial[i]));
  assert.equal(JSON.stringify(objects.map((o) => ({ p: o.p, base: o.base.elements }))), before);
});

test('P0-4 target 姿态和当前动画值分开；临时矩阵不污染先前结果', () => {
  const o = object(moving[0], [motion(hinge, 0, 90)]);
  o.off.set(1, 0, 0); o.offTarget.set(0, 0, 2);
  const current = pose(o), saved = current.elements.slice(), target = pose(o, true);
  near(new THREE.Vector3().setFromMatrixPosition(current).toArray(), [1.5, 1.6, 0.5]);
  near(new THREE.Vector3().setFromMatrixPosition(target).toArray(), [0.5, 1.1, 2]);
  near(current.elements, saved);
});

test('P0-4 slide/removable：y 单位按片换算；多个机关按声明顺序组合', () => {
  const slide = { type: 'slide', axis: [1, 2, 0] }, removable = { type: 'removable', offset: [0, 5, 3] };
  near(new THREE.Vector3().applyMatrix4(mechMatrix(slide, 2)).toArray(), [2, 1.6, 0]);
  near(new THREE.Vector3().applyMatrix4(mechMatrix(removable, 0.5)).toArray(), [0, 1, 1.5]);
  near(new THREE.Vector3().setFromMatrixPosition(pose(object(moving[0], [motion(slide, 1), motion(hinge, 90)]))).toArray(), [1.5, 1.1, 0.8]);
});

test('P0-4 展示偏移：爆炸在旋转后平移，staging 与落件不改变装配基准', () => {
  const o = object(moving[0], [motion(hinge, 90)]), base = o.base.elements.slice();
  const plain = new THREE.Vector3().setFromMatrixPosition(pose(o));
  o.off.set(2, 3, 4); o.stageOff.set(0, -1.6, 0); o.staged = true; o.drop = 0.5;
  near(new THREE.Vector3().setFromMatrixPosition(pose(o)).sub(plain).toArray(), [2, 3 - 1.6 + 0.125 * 2.6, 4]);
  // Camera fitting ignores the transient drop animation.
  near(new THREE.Vector3().setFromMatrixPosition(pose(o, true)).sub(plain).toArray(), [0, -1.6, 0]);
  near(o.base.elements, base);
});

test('P0-4 铰链接口：48336 的目录连接器包含带跨度的 x 轴 bar', () => {
  const p = { ...moving[0], part: '48336' };
  const bars = partConnectors(p, cat.parts[p.part]).studs.filter((s) => s.kind === 'bar');
  assert.ok(bars.some((b) => b.axis === 'x' && b.span > 0));
});
