// 纯乐高积木风格对象池 VFX 渲染器：
// - 轮胎烟雾：1×1 圆板 + 顶部微凸点（哑光白/浅灰，膨胀旋转上浮渐隐）
// - 喷气/火箭尾焰：1×1 圆锥 + 底座凸缘（半透明橙/黄/蓝微辉光）
// - 喷气尾烟 / 火箭着陆烟圈：1×1 圆板/凸点团（径向 360° 扩散翻滚）
// - 飞机双翼尖空气划痕：两条 28 段环形缓冲细丝带（零外部贴图）
import * as THREE from 'three';

const SMOKE_CAP = 48;
const FLAME_CAP = 36;
const RING_CAP = 64;
const TRAIL_SEGMENTS = 28;

const JET_FLAME_COLORS = [0xff8c1a, 0xffc83a, 0x5cc8ff];
const ROCKET_FLAME_COLORS = [0xff5a1f, 0xff9b24, 0xffe066];
const SMOKE_COLORS = [0xf7f8fa, 0xe8edf2, 0xdce3eb];

function noopRaycast() {}

function mergeIndexedGeometries(geos) {
  let totalVerts = 0;
  let totalIdx = 0;
  for (const g of geos) {
    totalVerts += g.attributes.position.count;
    totalIdx += g.index ? g.index.count : g.attributes.position.count;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIdx);

  let vOffset = 0;
  let iOffset = 0;
  for (const g of geos) {
    const pos = g.attributes.position.array;
    const norm = g.attributes.normal.array;
    const vCount = g.attributes.position.count;
    positions.set(pos, vOffset * 3);
    normals.set(norm, vOffset * 3);
    if (g.index) {
      const idx = g.index.array;
      for (let i = 0; i < idx.length; i++) indices[iOffset + i] = idx[i] + vOffset;
      iOffset += idx.length;
    } else {
      for (let i = 0; i < vCount; i++) indices[iOffset + i] = i + vOffset;
      iOffset += vCount;
    }
    vOffset += vCount;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  return merged;
}

function buildLegoRoundPlateGeometry() {
  const plate = new THREE.CylinderGeometry(0.45, 0.45, 0.34, 12, 1, false);
  const stud = new THREE.CylinderGeometry(0.27, 0.27, 0.18, 10, 1, false);
  stud.translate(0, 0.25, 0);
  return mergeIndexedGeometries([plate, stud]);
}

function buildLegoConeFlameGeometry() {
  const cone = new THREE.CylinderGeometry(0.11, 0.40, 0.86, 10, 1, false);
  cone.translate(0, 0.43, 0);
  const collar = new THREE.CylinderGeometry(0.43, 0.43, 0.16, 10, 1, false);
  collar.translate(0, 0.08, 0);
  return mergeIndexedGeometries([cone, collar]);
}

function createRibbonTrail(parent) {
  const vertCount = TRAIL_SEGMENTS * 2;
  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const indices = new Uint16Array((TRAIL_SEGMENTS - 1) * 6);
  for (let i = 0; i < TRAIL_SEGMENTS - 1; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    const o = i * 6;
    indices[o] = a;
    indices[o + 1] = b;
    indices[o + 2] = c;
    indices[o + 3] = b;
    indices[o + 4] = d;
    indices[o + 5] = c;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));

  const mat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    vertexColors: true,
    transparent: true,
    opacity: 0.78,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.raycast = noopRaycast;
  mesh.frustumCulled = false;
  mesh.renderOrder = 4;
  mesh.visible = false;
  parent.add(mesh);

  return {
    mesh,
    geo,
    mat,
    points: [],
    fade: 0,
    active: false,
  };
}

function makePool(parent, geo, cap, { emissive = false, roughness = 0.85, metalness = 0.02 } = {}) {
  const items = [];
  for (let i = 0; i < cap; i++) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness,
      metalness,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      emissive: emissive ? new THREE.Color(0xff9426) : new THREE.Color(0x000000),
      emissiveIntensity: emissive ? 1.15 : 0,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.raycast = noopRaycast;
    mesh.frustumCulled = false;
    mesh.renderOrder = 3;
    mesh.visible = false;
    parent.add(mesh);
    items.push({
      mesh,
      mat,
      alive: false,
      age: 0,
      life: 0.6,
      pos: new THREE.Vector3(),
      vel: new THREE.Vector3(),
      spin: new THREE.Vector3(),
      rot: new THREE.Euler(),
      scale0: 0.4,
      scale1: 1.2,
      baseOpacity: 0.85,
      drag: 2.2,
      buoyancy: 0.8,
      kind: 'smoke',
    });
  }
  return { items, cursor: 0 };
}

export function createLegoVfxSystem({ parent }) {
  const group = new THREE.Group();
  group.name = 'bk-showcase-lego-vfx';
  parent?.add?.(group);

  const smokeGeo = buildLegoRoundPlateGeometry();
  const flameGeo = buildLegoConeFlameGeometry();

  const smokePool = makePool(group, smokeGeo, SMOKE_CAP, { emissive: false, roughness: 0.88 });
  const flamePool = makePool(group, flameGeo, FLAME_CAP, { emissive: true, roughness: 0.25 });
  const ringPool = makePool(group, smokeGeo, RING_CAP, { emissive: false, roughness: 0.86 });
  const trails = [createRibbonTrail(group), createRibbonTrail(group)];

  let seed = 1337;
  function nextRand() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  const _up = new THREE.Vector3(0, 1, 0);
  const _dir = new THREE.Vector3();
  const _quat = new THREE.Quaternion();
  const _side = new THREE.Vector3();
  const _tangent = new THREE.Vector3();

  function allocSlot(pool) {
    const slot = pool.items[pool.cursor];
    pool.cursor = (pool.cursor + 1) % pool.items.length;
    return slot;
  }

  function spawnTireSmoke(cmd) {
    const count = Math.min(SMOKE_CAP, Math.max(1, Math.round(cmd.count || 2)));
    const p = cmd.pos || { x: 0, y: 0, z: 0 };
    const v = cmd.vel || { x: 0, y: 0.9, z: 0 };
    const sc = Number(cmd.scale) || 1;
    for (let i = 0; i < count; i++) {
      const s = allocSlot(smokePool);
      s.alive = true;
      s.kind = 'smoke';
      s.age = 0;
      s.life = 0.52 + nextRand() * 0.42;
      const jitter = 0.24 * sc;
      s.pos.set(
        p.x + (nextRand() - 0.5) * jitter,
        Math.max(0.08, p.y + nextRand() * 0.14 * sc),
        p.z + (nextRand() - 0.5) * jitter,
      );
      s.vel.set(
        v.x + (nextRand() - 0.5) * 1.4,
        Math.max(0.45, v.y + nextRand() * 1.1),
        v.z + (nextRand() - 0.5) * 1.4,
      );
      s.spin.set((nextRand() - 0.5) * 4, (nextRand() - 0.5) * 6, (nextRand() - 0.5) * 4);
      s.rot.set(nextRand() * 6.28, nextRand() * 6.28, nextRand() * 6.28);
      s.scale0 = (0.42 + nextRand() * 0.22) * sc;
      s.scale1 = (1.18 + nextRand() * 0.42) * sc;
      s.baseOpacity = 0.82;
      s.drag = 2.6;
      s.buoyancy = 1.1;
      const col = SMOKE_COLORS[Math.floor(nextRand() * SMOKE_COLORS.length)];
      s.mat.color.setHex(col);
      s.mat.opacity = s.baseOpacity;
      s.mesh.position.copy(s.pos);
      s.mesh.rotation.copy(s.rot);
      s.mesh.scale.setScalar(s.scale0);
      s.mesh.visible = true;
    }
  }

  function spawnJetFlame(cmd) {
    const count = Math.min(FLAME_CAP, Math.max(1, Math.round(cmd.count || 2)));
    const p = cmd.pos || { x: 0, y: 0, z: 0 };
    const d = cmd.dir || { x: 0, y: -1, z: 0 };
    const sc = Number(cmd.scale) || 1;
    const palette = cmd.colorMode === 'rocket' ? ROCKET_FLAME_COLORS : JET_FLAME_COLORS;
    _dir.set(d.x, d.y, d.z);
    if (_dir.lengthSq() < 1e-6) _dir.set(0, -1, 0);
    _dir.normalize();
    _quat.setFromUnitVectors(_up, _dir);

    for (let i = 0; i < count; i++) {
      const s = allocSlot(flamePool);
      s.alive = true;
      s.kind = 'flame';
      s.age = 0;
      s.life = 0.16 + nextRand() * 0.14;
      const spread = (cmd.colorMode === 'rocket' ? 0.30 : 0.18) * sc;
      s.pos.set(
        p.x + (nextRand() - 0.5) * spread,
        p.y + (nextRand() - 0.5) * spread,
        p.z + (nextRand() - 0.5) * spread,
      );
      const speed = (cmd.colorMode === 'rocket' ? 11.5 : 14.5) * (0.82 + nextRand() * 0.36);
      s.vel.copy(_dir).multiplyScalar(speed);
      s.vel.x += (nextRand() - 0.5) * 1.1;
      s.vel.y += (nextRand() - 0.5) * 1.1;
      s.vel.z += (nextRand() - 0.5) * 1.1;
      s.spin.set(0, (nextRand() - 0.5) * 8, 0);
      s.scale0 = (0.72 + nextRand() * 0.30) * sc;
      s.scale1 = 0.14 * sc;
      s.baseOpacity = 0.92;
      s.drag = 1.4;
      s.buoyancy = 0;
      const col = palette[Math.floor(nextRand() * palette.length)];
      s.mat.color.setHex(col);
      s.mat.emissive.setHex(col);
      s.mat.emissiveIntensity = 1.25;
      s.mat.opacity = s.baseOpacity;
      s.mesh.position.copy(s.pos);
      s.mesh.quaternion.copy(_quat);
      s.mesh.scale.set(s.scale0, s.scale0 * 1.35, s.scale0);
      s.mesh.visible = true;
    }
  }

  function spawnJetSmoke(cmd) {
    const count = Math.min(RING_CAP, Math.max(1, Math.round(cmd.count || 2)));
    const p = cmd.pos || { x: 0, y: 0, z: 0 };
    const d = cmd.dir || { x: 1, y: 0, z: 0 };
    const sc = Number(cmd.scale) || 1;
    _dir.set(d.x, d.y, d.z);
    if (_dir.lengthSq() < 1e-6) _dir.set(1, 0, 0);
    _dir.normalize();

    for (let i = 0; i < count; i++) {
      const s = allocSlot(ringPool);
      s.alive = true;
      s.kind = 'smoke';
      s.age = 0;
      s.life = 0.55 + nextRand() * 0.38;
      s.pos.set(
        p.x + (nextRand() - 0.5) * 0.28 * sc,
        p.y + (nextRand() - 0.5) * 0.28 * sc,
        p.z + (nextRand() - 0.5) * 0.28 * sc,
      );
      const speed = 3.5 + nextRand() * 2.5;
      s.vel.copy(_dir).multiplyScalar(speed);
      s.vel.y += 0.35 + nextRand() * 0.5;
      s.spin.set((nextRand() - 0.5) * 3, (nextRand() - 0.5) * 4, (nextRand() - 0.5) * 3);
      s.rot.set(nextRand() * 6.28, nextRand() * 6.28, nextRand() * 6.28);
      s.scale0 = (0.48 + nextRand() * 0.2) * sc;
      s.scale1 = (1.35 + nextRand() * 0.45) * sc;
      s.baseOpacity = 0.68;
      s.drag = 2.4;
      s.buoyancy = 0.55;
      const col = SMOKE_COLORS[Math.floor(nextRand() * SMOKE_COLORS.length)];
      s.mat.color.setHex(col);
      s.mat.opacity = s.baseOpacity;
      s.mesh.position.copy(s.pos);
      s.mesh.rotation.copy(s.rot);
      s.mesh.scale.setScalar(s.scale0);
      s.mesh.visible = true;
    }
  }

  function spawnSmokeRing(cmd) {
    const count = Math.min(RING_CAP, Math.max(4, Math.round(cmd.count || 10)));
    const c = cmd.center || { x: 0, y: 0.1, z: 0 };
    const radius = Math.max(0.4, Number(cmd.radius) || 1.2);
    const sc = Number(cmd.scale) || 1;

    for (let i = 0; i < count; i++) {
      const s = allocSlot(ringPool);
      const angle = (i / count) * Math.PI * 2 + nextRand() * 0.4;
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      s.alive = true;
      s.kind = 'ring';
      s.age = 0;
      s.life = 0.68 + nextRand() * 0.45;
      const r0 = radius * (0.45 + nextRand() * 0.35);
      s.pos.set(c.x + ca * r0, Math.max(0.12, c.y + nextRand() * 0.25), c.z + sa * r0);
      const outSpeed = (4.6 + nextRand() * 2.8) * sc;
      s.vel.set(ca * outSpeed, 0.8 + nextRand() * 1.2, sa * outSpeed);
      s.spin.set((nextRand() - 0.5) * 4, (nextRand() - 0.5) * 5, (nextRand() - 0.5) * 4);
      s.rot.set(nextRand() * 6.28, nextRand() * 6.28, nextRand() * 6.28);
      s.scale0 = (0.58 + nextRand() * 0.28) * sc;
      s.scale1 = (1.65 + nextRand() * 0.55) * sc;
      s.baseOpacity = 0.84;
      s.drag = 2.8;
      s.buoyancy = 1.45;
      const col = SMOKE_COLORS[Math.floor(nextRand() * SMOKE_COLORS.length)];
      s.mat.color.setHex(col);
      s.mat.opacity = s.baseOpacity;
      s.mesh.position.copy(s.pos);
      s.mesh.rotation.copy(s.rot);
      s.mesh.scale.setScalar(s.scale0);
      s.mesh.visible = true;
    }
  }

  function updateWingtipTrails(cmd) {
    const active = Boolean(cmd.active);
    const pts = Array.isArray(cmd.points) ? cmd.points : [];
    const targetOpacity = Number.isFinite(cmd.opacity) ? cmd.opacity : 0.78;
    for (let tIdx = 0; tIdx < 2; tIdx++) {
      const tr = trails[tIdx];
      tr.active = active && Boolean(pts[tIdx]);
      if (tr.active) {
        const p = pts[tIdx];
        const prev = tr.points[0];
        if (!prev || prev.distanceToSquared(new THREE.Vector3(p.x, p.y, p.z)) > 0.0025) {
          tr.points.unshift(new THREE.Vector3(p.x, p.y, p.z));
          if (tr.points.length > TRAIL_SEGMENTS) tr.points.length = TRAIL_SEGMENTS;
        }
        tr.fade = Math.max(tr.fade, Math.min(1, targetOpacity));
      }
    }
  }

  function rebuildTrailGeometry(tr) {
    const n = tr.points.length;
    if (n < 2 || tr.fade <= 0.01) {
      tr.mesh.visible = false;
      return;
    }
    const posAttr = tr.geo.attributes.position;
    const colAttr = tr.geo.attributes.color;
    const posArr = posAttr.array;
    const colArr = colAttr.array;

    for (let i = 0; i < TRAIL_SEGMENTS; i++) {
      const idx = Math.min(i, n - 1);
      const curr = tr.points[idx];
      const next = tr.points[Math.min(idx + 1, n - 1)];
      const prev = tr.points[Math.max(idx - 1, 0)];
      _tangent.subVectors(prev, next);
      if (_tangent.lengthSq() < 1e-6) _tangent.set(1, 0, 0);
      _tangent.normalize();
      _side.crossVectors(_tangent, _up);
      if (_side.lengthSq() < 1e-4) _side.set(0, 0, 1);
      _side.normalize();

      const frac = i / (TRAIL_SEGMENTS - 1);
      const halfWidth = (1 - frac) * 0.14 + 0.015;
      const shade = Math.max(0, 1 - frac * 1.05);

      const vi = i * 6;
      posArr[vi] = curr.x - _side.x * halfWidth;
      posArr[vi + 1] = curr.y - _side.y * halfWidth;
      posArr[vi + 2] = curr.z - _side.z * halfWidth;
      posArr[vi + 3] = curr.x + _side.x * halfWidth;
      posArr[vi + 4] = curr.y + _side.y * halfWidth;
      posArr[vi + 5] = curr.z + _side.z * halfWidth;

      colArr[vi] = shade;
      colArr[vi + 1] = shade;
      colArr[vi + 2] = shade;
      colArr[vi + 3] = shade;
      colArr[vi + 4] = shade;
      colArr[vi + 5] = shade;
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    tr.mat.opacity = tr.fade * 0.82;
    tr.mesh.visible = true;
  }

  function stepPool(pool, simDt) {
    for (const s of pool.items) {
      if (!s.alive) continue;
      s.age += simDt;
      if (s.age >= s.life) {
        s.alive = false;
        s.mesh.visible = false;
        s.mat.opacity = 0;
        continue;
      }
      const u = s.age / s.life;
      const damp = Math.exp(-s.drag * simDt);
      s.vel.multiplyScalar(damp);
      s.vel.y += s.buoyancy * simDt;
      s.pos.addScaledVector(s.vel, simDt);
      if (s.kind !== 'flame' && s.pos.y < 0.08) s.pos.y = 0.08;

      s.mesh.position.copy(s.pos);
      if (s.kind !== 'flame') {
        s.rot.x += s.spin.x * simDt;
        s.rot.y += s.spin.y * simDt;
        s.rot.z += s.spin.z * simDt;
        s.mesh.rotation.copy(s.rot);
      }

      const sc = s.scale0 + (s.scale1 - s.scale0) * (1 - Math.pow(1 - u, 2));
      if (s.kind === 'flame') {
        s.mesh.scale.set(sc, sc * (1.45 - u * 0.5), sc);
      } else {
        s.mesh.scale.setScalar(sc);
      }
      const alphaCurve = u < 0.15 ? (u / 0.15) : (1 - (u - 0.15) / 0.85);
      s.mat.opacity = Math.max(0, s.baseOpacity * alphaCurve);
    }
  }

  function emit(commands) {
    if (!Array.isArray(commands) || !commands.length) return;
    for (const cmd of commands) {
      if (!cmd || !cmd.type) continue;
      if (cmd.type === 'tire_smoke') spawnTireSmoke(cmd);
      else if (cmd.type === 'jet_flame') spawnJetFlame(cmd);
      else if (cmd.type === 'jet_smoke') spawnJetSmoke(cmd);
      else if (cmd.type === 'smoke_ring') spawnSmokeRing(cmd);
      else if (cmd.type === 'wingtip_trail') updateWingtipTrails(cmd);
    }
  }

  function update(simDt) {
    const dt = Math.max(0, Math.min(0.08, Number(simDt) || 0));
    stepPool(smokePool, dt);
    stepPool(flamePool, dt);
    stepPool(ringPool, dt);

    for (const tr of trails) {
      if (!tr.active && tr.fade > 0) {
        tr.fade = Math.max(0, tr.fade - dt * 2.1);
        if (tr.fade <= 0.01) {
          tr.fade = 0;
          tr.points.length = 0;
        }
      }
      rebuildTrailGeometry(tr);
    }
    return getActiveCount() > 0;
  }

  function clear() {
    for (const pool of [smokePool, flamePool, ringPool]) {
      for (const s of pool.items) {
        s.alive = false;
        s.mesh.visible = false;
        s.mat.opacity = 0;
      }
    }
    for (const tr of trails) {
      tr.active = false;
      tr.fade = 0;
      tr.points.length = 0;
      tr.mesh.visible = false;
    }
  }

  function countAlive(pool) {
    let n = 0;
    for (const s of pool.items) if (s.alive) n += 1;
    return n;
  }

  function getPoolStats() {
    const activeSmoke = countAlive(smokePool);
    const activeFlames = countAlive(flamePool);
    const activeRings = countAlive(ringPool);
    const activeTrails = trails.reduce((acc, tr) => acc + (tr.points.length >= 2 && tr.fade > 0.01 ? 1 : 0), 0);
    return {
      smokeCap: SMOKE_CAP,
      flameCap: FLAME_CAP,
      ringCap: RING_CAP,
      trailCount: trails.length,
      activeSmoke,
      activeFlames,
      activeRings,
      activeTrails,
      activeParticles: activeSmoke + activeFlames + activeRings,
    };
  }

  function getActiveCount() {
    const st = getPoolStats();
    return st.activeParticles + st.activeTrails;
  }

  function dispose() {
    clear();
    for (const pool of [smokePool, flamePool, ringPool]) {
      for (const s of pool.items) {
        group.remove(s.mesh);
        s.mat.dispose();
      }
    }
    for (const tr of trails) {
      group.remove(tr.mesh);
      tr.geo.dispose();
      tr.mat.dispose();
    }
    smokeGeo.dispose();
    flameGeo.dispose();
    parent?.remove?.(group);
  }

  return {
    group,
    emit,
    update,
    clear,
    getActiveCount,
    getPoolStats,
    dispose,
  };
}
