import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createLegoVfxSystem } from '../src/editor/showcase/lego-vfx.js';

test('lego-vfx: enforces object pool caps across tire smoke, jet flames, smoke rings, and dual wingtip trails', () => {
  const parent = new THREE.Group();
  const vfx = createLegoVfxSystem({ parent });
  const stats0 = vfx.getPoolStats();
  assert.equal(stats0.smokeCap, 48);
  assert.equal(stats0.flameCap, 36);
  assert.equal(stats0.ringCap, 64);
  assert.equal(stats0.trailCount, 2);
  assert.equal(vfx.getActiveCount(), 0);

  // Over-emit deliberately to verify pool caps never grow unbounded
  vfx.emit([
    { type: 'tire_smoke', pos: { x: 0, y: 0.2, z: 0 }, vel: { x: 0, y: 1, z: -1 }, count: 80, scale: 1 },
    { type: 'jet_flame', pos: { x: 0, y: 2, z: 0 }, dir: { x: 1, y: 0, z: 0 }, count: 60, scale: 1, colorMode: 'jet' },
    { type: 'smoke_ring', center: { x: 0, y: 0.1, z: 0 }, radius: 1.5, count: 90, scale: 1 },
    { type: 'wingtip_trail', points: [{ x: 0, y: 2, z: -3 }, { x: 0, y: 2, z: 3 }], active: true, opacity: 0.8 },
  ]);
  vfx.emit([
    { type: 'wingtip_trail', points: [{ x: -1, y: 2, z: -3 }, { x: -1, y: 2, z: 3 }], active: true, opacity: 0.8 },
  ]);

  const stats1 = vfx.getPoolStats();
  assert.ok(stats1.activeSmoke <= 48 && stats1.activeSmoke > 0);
  assert.ok(stats1.activeFlames <= 36 && stats1.activeFlames > 0);
  assert.ok(stats1.activeRings <= 64 && stats1.activeRings > 0);
  assert.equal(stats1.activeTrails, 2);
  assert.ok(vfx.getActiveCount() > 0);

  // Advance simulation past all lifetimes (with bullet-time slow dt first, then normal dt)
  vfx.update(0.01);
  assert.ok(vfx.getActiveCount() > 0, 'particles stay alive during short bullet-time step');

  // Stop wingtip emission and run 3 seconds
  vfx.emit([{ type: 'wingtip_trail', points: [], active: false, opacity: 0 }]);
  for (let i = 0; i < 120; i++) vfx.update(0.03);
  assert.equal(vfx.getActiveCount(), 0, 'all particles and trails must expire cleanly');

  // Clear and dispose cleanly
  vfx.emit([{ type: 'tire_smoke', pos: { x: 1, y: 0.2, z: 1 }, vel: { x: 0, y: 1, z: 0 }, count: 5, scale: 1 }]);
  assert.ok(vfx.getActiveCount() > 0);
  vfx.clear();
  assert.equal(vfx.getActiveCount(), 0);

  vfx.dispose();
  assert.equal(parent.children.length, 0, 'dispose must detach vfxGroup from parent');
});

test('lego-vfx: all meshes disable raycast so VFX never blocks part picking', () => {
  const parent = new THREE.Group();
  const vfx = createLegoVfxSystem({ parent });
  let meshCount = 0;
  vfx.group.traverse((obj) => {
    if (obj.isMesh) {
      meshCount += 1;
      assert.notEqual(obj.raycast, THREE.Mesh.prototype.raycast, 'VFX mesh must override raycast to no-op');
    }
  });
  assert.ok(meshCount >= 48 + 36 + 64 + 2);
  vfx.dispose();
});
