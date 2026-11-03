import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import * as THREE from 'three';
import { partBoxes, boxesCollide, sweepCollision, validate, mergeCatalogParts } from '../src/core/core.js';
import { buildPart, createResolver } from '../src/ldraw/loader.mjs';
import { buildDefinition, deriveCapabilities } from '../src/core/assets-v1/index.js';
import { doorCollisionProxies } from '../tools/door-collision-proxies.mjs';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8'));
const cat = { ...curated, parts: mergeCatalogParts(ext.parts, curated.parts) };
const p = (id, part, at = [0, 0, 0], extra = {}) => ({ id, part, at, color: 4, step: 1, ...extra });
const frame = p('frame', '60596'), door = p('door', '60623', [0, 0, 0], { mount: 'frame', step: 2 });
const fb = () => partBoxes(frame, cat.parts[frame.part]);
const db = () => partBoxes(door, cat.parts[door.part]);
const probe = (x, y, z) => [{ x0: x - 0.04, x1: x + 0.04, y0: y - 0.2, y1: y + 0.2, z0: z - 0.04, z1: z + 0.04 }];
const hinge = { id: 'open', type: 'hinge', parts: ['door'], pivot: [0.4, 0, 0.25], axis: [0, 1, 0], range: [0, 95] };

test('门体代理不是空集：闭合门与框无穿透，窗洞与框腔保留，面板和竖框拦截实体', () => {
  assert.ok(db().length && fb().length);
  assert.equal(boxesCollide(db(), fb()), null, '不得用整件门框豁免代替几何检测');
  assert.equal(boxesCollide(db(), probe(1.2, 15, 0.25)), null, '上窗格空洞必须留空');
  assert.notEqual(boxesCollide(db(), probe(1.2, 5, 0.25)), null, '下门板必须拦截实体');
  assert.equal(boxesCollide(fb(), probe(2, 9, 0.25)), null, '框的中央空腔必须留空');
  assert.equal(boxesCollide(fb(), probe(0.25, 9, 0.25)), null, '局部 -z 凹槽不得被另一侧竖框的 bbox 填死');
  assert.notEqual(boxesCollide(fb(), probe(0.25, 9, 0.75)), null, '局部 +z 竖框的料不能被挖掉');
  assert.notEqual(boxesCollide(db(), partBoxes(p('block', '3005', [1, 3, 0]), cat.parts['3005'])), null);
});

test('实际静态与扫掠路径：撞上阻挡砖必须报错，自己的门框不整件豁免', () => {
  const model = (parts) => ({ format: 'brickbuild', version: '0.2', parts, mechanisms: [hinge] });
  const clean = validate(model([frame, door]), cat);
  assert.deepEqual(clean.errors, []);
  assert.deepEqual(sweepCollision(hinge, [{ id: 'door', boxes: db() }], [{ id: 'frame', boxes: fb() }]), []);
  const block = p('block', '3005', [0, 0, -2]);
  const bb = partBoxes(block, cat.parts[block.part]);
  assert.equal(boxesCollide(db(), bb), null, '阻挡砖不碰闭合门');
  const hits = sweepCollision(hinge, [{ id: 'door', boxes: db() }], [{ id: 'block', boxes: bb }]);
  assert.ok(hits.some((h) => h.a === 'door' && h.b === 'block' && h.deg > 0));
  assert.ok(validate(model([frame, door, block]), cat).errors.some((e) => e.code === 'mech-clearance'));
  const shifted = { ...door, at: [0, 0, 0.5] };
  assert.notEqual(boxesCollide(partBoxes(shifted, cat.parts[door.part]), fb()), null, '错入后竖框仍须报穿透');
  assert.ok(validate(model([frame, shifted]), cat).errors.some((e) => e.code === 'overlap'));
});

test('碰撞不完整必须持续可见，资产定义不把主体代理标成完整或实测验收', () => {
  const r = validate({ format: 'brickbuild', version: '0.2', parts: [frame, door] }, cat);
  assert.deepEqual(r.warnings.map((w) => [w.code, w.parts]), [['collision-incomplete', ['frame', 'door']]]);
  for (const id of ['60596', '60623']) {
    const def = cat.parts[id];
    const asset = buildDefinition(id, def, { sourceType: 'curated' });
    assert.equal(asset.collision.complete, false);
    assert.equal(asset.collision.state, 'inferred');
    assert.equal(asset.collision.evidence.grade, 'inferred');
    assert.match(asset.collision.limitations, /轴/);
    assert.equal(deriveCapabilities({ ...def, boxesSource: 'measured' }).collide.state, 'inferred');
    assert.deepEqual(def.boxes, doorCollisionProxies(curated)[id].boxes);
  }
});

// An independent mesh section, not a projection of the proxy boxes.
// At mid-height, actual surface ray intersections determine both stepped openings.
test('官方几何独立对账：门框局部 -z 凹槽开口 3.6 格、+z 侧开口 3.4 格', () => {
  const resolve = createResolver();
  const mesh = buildPart({ partId: '60596', color: 16, def: cat.parts['60596'], resolve });
  for (const k of ['missingFiles', 'cycles', 'tooDeep', 'malformed']) assert.equal(mesh.stats[k], 0);
  const section = (z) => {
    const ray = new THREE.Ray(new THREE.Vector3(-3, 3.2, z), new THREE.Vector3(1, 0, 0));
    const xs = [];
    for (const a of Object.values(mesh.groups)) for (let i = 0; i < a.length; i += 9) {
      const t = [0, 3, 6].map((j) => new THREE.Vector3(...a.slice(i + j, i + j + 3)));
      const hit = ray.intersectTriangle(...t, false, new THREE.Vector3());
      if (hit && !xs.some((x) => Math.abs(x - hit.x) < 1e-7)) xs.push(hit.x);
    }
    return xs.sort((a, b) => a - b).map((x) => Math.round(x * 1e6) / 1e6);
  };
  assert.deepEqual(section(-0.25), [-2, -1.8, 1.8, 2]);
  assert.deepEqual(section(0.25), [-2, -1.7, 1.7, 2]);
});

test('资产 CLI 也保留不完整状态，不能把八块主体盒显示成已验证或单盒', () => {
  const run = (args) => {
    const r = spawnSync(process.execPath, ['cli/brickkit.mjs', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  };
  const inspected = run(['assets', 'inspect', '60623']);
  assert.equal(inspected.collision.complete, false);
  assert.equal(inspected.collision.state, 'inferred');
  assert.equal(inspected.collision.boxCount, 8);
  assert.match(inspected.collision.limitations, /门轴销/);
  const preflight = run(['assets', 'preflight', 'examples/cottage.brick.json', '--for', 'collide']);
  const partial = preflight.rows.filter((r) => r.gaps?.includes('collision-incomplete'));
  assert.deepEqual(partial.map((r) => r.part).sort(), ['60596', '60623']);
  assert.ok(partial.every((r) => !r.gaps.includes('collision-single-box')));
});
