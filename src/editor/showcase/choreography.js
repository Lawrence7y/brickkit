const PI = Math.PI;
const UP = { x: 0, y: 1, z: 0 };
const VEHICLE_BRAKED = 1.72;
const KNOCK_TIME = 0.90;
const GRAVITY = 26;
const RESTITUTION = 0.42;
const IDLE_LEAD = { vehicle: 1.55, aircraft: 1.45, rocket: 1.85 };

const vector = (x = 0, y = 0, z = 0) => ({ x, y, z });
const add = (a, b) => vector(a.x + b.x, a.y + b.y, a.z + b.z);
const subtract = (a, b) => vector(a.x - b.x, a.y - b.y, a.z - b.z);
const times = (v, n) => vector(v.x * n, v.y * n, v.z * n);
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a, b) => vector(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
const normalize = (v, fallback) => {
  const length = Math.hypot(v.x, v.y, v.z);
  return length > 1e-8 ? times(v, 1 / length) : fallback;
};
const clamp = (u) => Math.max(0, Math.min(1, u));
const progress = (t, start, end) => clamp((t - start) / (end - start));
const lerp = (a, b, u) => a + (b - a) * u;
const smooth = (u) => u * u * (3 - 2 * u);
const pulse = (t, start, peak, end) => smooth(progress(t, start, peak)) * (1 - smooth(progress(t, peak, end)));
const wrapAngle = (yaw) => Math.atan2(Math.sin(yaw), Math.cos(yaw));
const pose = (yaw = 0) => ({ pos: vector(), yaw, pitch: 0, roll: 0, scaleY: 1 });
const hasWave = (model) => model.minifigGroups.length > 0 && model.events?.minifigWave !== false;

function bulletTime(simStart, simEnd, minScale = 0.20) {
  return { simStart, simEnd, minScale, rampFrac: 0.25 };
}

export function getChoreographySpec(classification) {
  const { archetype, bulletTimeEnabled } = classification;
  let entranceDuration = 0;
  let idleDuration = 0;
  let entranceBt = null;
  switch (archetype) {
    case 'vehicle':
      entranceDuration = hasWave(classification) ? 2.25 : VEHICLE_BRAKED;
      entranceBt = bulletTime(0.92, 1.12);
      break;
    case 'aircraft':
      entranceDuration = 2.60;
      entranceBt = bulletTime(0.52, 0.72);
      break;
    case 'rocket':
      entranceDuration = 2.20;
      entranceBt = bulletTime(1.12, 1.32);
      break;
    case 'creature':
      entranceDuration = 1.65;
      idleDuration = 1.40;
      entranceBt = bulletTime(0.42, 0.58, 0.30);
      break;
    case 'architecture':
      entranceDuration = 1.20;
      idleDuration = 1.50;
      break;
  }
  if (bulletTimeEnabled === false) entranceBt = null;
  const lead = IDLE_LEAD[archetype];
  const idleBt = lead && entranceBt
    ? bulletTime(lead + entranceBt.simStart, lead + entranceBt.simEnd, entranceBt.minScale) : null;
  return { entranceDuration, idleDuration: lead ? lead + entranceDuration : idleDuration, entranceBt, idleBt };
}

function rotate(v, axis, angle) {
  if (angle === 0) return v;
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  return add(add(times(v, cos), times(cross(axis, v), sin)), times(axis, dot(axis, v) * (1 - cos)));
}

// Apply local roll and pitch before turning the whole frame around world +Y.
function rotateBody(model, body, v) {
  const rolled = rotate(v, model.fwd, body.roll);
  const pitched = rotate(rolled, model.axleAxis, body.pitch);
  return rotate(pitched, UP, body.yaw);
}

function transformPoint(model, body, point) {
  const local = subtract(point, model.bodyCenter);
  local.y *= body.scaleY;
  return add(add(model.bodyCenter, body.pos), rotateBody(model, body, local));
}

function stagePosition({ model, basis }, x, y, z) {
  return times(add(add(times(basis.screenRight, x), times(basis.up, y)), times(basis.toUser, z)), model.scale);
}

// Cubic Hermite interpolation uses velocities in units per second at the joins.
function hermite(a, b, va, vb, elapsed, duration) {
  const u = elapsed / duration;
  const s = smooth(u);
  return lerp(a, b, s) + duration * u * (1 - u) * (va * (1 - u) - vb * u);
}

function driftArc(u) {
  const startAngle = -0.05;
  const endAngle = PI;
  const sweep = endAngle - startAngle;
  const angle = startAngle + sweep * u;
  const radius = 0.68 - 0.50 * smooth(u);
  const radiusSlope = -0.50 * 6 * u * (1 - u);
  const centerX = 0.04 + 0.14 * smooth(u);
  const centerXSlope = 0.14 * 6 * u * (1 - u);
  const centerZ = -0.26 * (1 - 0.42 * smooth(u));
  const centerZSlope = 0.26 * 0.42 * 6 * u * (1 - u);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: centerX + radius * cos,
    z: centerZ - radius * sin,
    vx: (centerXSlope + radiusSlope * cos - radius * sin * sweep) / 0.64,
    vz: (centerZSlope - radiusSlope * sin - radius * cos * sweep) / 0.64,
  };
}

const DRIFT_START = driftArc(0);
const DRIFT_END = driftArc(1);

function hermiteSlope(a, b, va, vb, elapsed, duration) {
  const u = elapsed / duration;
  const ds = 6 * u * (1 - u);
  const h01 = ds / duration;
  const m0 = 1 - 4 * u + 3 * u * u;
  const m1 = -2 * u + 3 * u * u;
  return (b - a) * h01 + va * m0 + vb * m1;
}

function vehiclePath(t) {
  if (t < 0.42) {
    return {
      x: hermite(-2.1, -0.35, 4.9, 3.3, t, 0.42),
      z: hermite(0.15, 0.14, 0, -0.15, t, 0.42),
      vx: hermiteSlope(-2.1, -0.35, 4.9, 3.3, t, 0.42),
      vz: hermiteSlope(0.15, 0.14, 0, -0.15, t, 0.42),
    };
  }
  if (t < 0.78) {
    const elapsed = t - 0.42;
    return {
      x: hermite(-0.35, DRIFT_START.x, 3.3, DRIFT_START.vx, elapsed, 0.36),
      z: hermite(0.14, DRIFT_START.z, -0.15, DRIFT_START.vz, elapsed, 0.36),
      vx: hermiteSlope(-0.35, DRIFT_START.x, 3.3, DRIFT_START.vx, elapsed, 0.36),
      vz: hermiteSlope(0.14, DRIFT_START.z, -0.15, DRIFT_START.vz, elapsed, 0.36),
    };
  }
  if (t < 1.42) {
    return driftArc((t - 0.78) / 0.64);
  }
  const elapsed = t - 1.42;
  return {
    x: hermite(DRIFT_END.x, 0, DRIFT_END.vx, 0, elapsed, 0.30),
    z: hermite(DRIFT_END.z, 0, DRIFT_END.vz, 0, elapsed, 0.30),
    vx: hermiteSlope(DRIFT_END.x, 0, DRIFT_END.vx, 0, elapsed, 0.30),
    vz: hermiteSlope(DRIFT_END.z, 0, DRIFT_END.vz, 0, elapsed, 0.30),
  };
}

function unwrapCounterClockwise(rawAngle, refAngle) {
  let a = rawAngle;
  while (a - refAngle > PI) a -= 2 * PI;
  while (a - refAngle < -PI) a += 2 * PI;
  return a;
}

function vehicleEntrance(ctx, t) {
  const { targetYaw } = ctx;
  const body = pose(targetYaw);
  if (t >= VEHICLE_BRAKED) return body;
  const startYaw = targetYaw - 1.5 * PI;
  const { x, z, vx, vz } = vehiclePath(t);
  if (t < 0.42) {
    const u = smooth(t / 0.42);
    body.yaw = startYaw;
    body.pitch = -0.055 * (1 - 0.45 * u);
  } else if (t < 1.42) {
    // True oversteer drift: nose LEADS velocity tangent inward (+slip), tail swings outward
    const prog = (t - 0.42) / 1.00;
    const expected = -1.5 * PI + 1.5 * PI * prog;
    const velDelta = unwrapCounterClockwise(Math.atan2(vx, vz), expected);
    const slip = 0.66 * pulse(t, 0.42, 0.96, 1.42);
    body.yaw = Math.min(targetYaw + 0.04, targetYaw + velDelta + slip);
    if (t < 0.78) body.pitch = lerp(-0.055 * 0.55, 0, smooth((t - 0.42) / 0.36));
  } else {
    const u = (t - 1.42) / 0.30;
    const damp = smooth(clamp(u / 0.12)) * (1 - u) ** 2;
    const prev = vehiclePath(1.42);
    const endVel = unwrapCounterClockwise(Math.atan2(prev.vx, prev.vz), 0);
    body.yaw = lerp(targetYaw + endVel, targetYaw, smooth(clamp(u / 0.45)));
    body.pitch = 0.13 * Math.sin(2 * PI * u) * damp;
  }
  body.pos = stagePosition(ctx, x, 0, z);
  // Outward centrifugal body roll (+roll leans roof toward car's right during a left/CCW turn)
  body.roll = 0.14 * pulse(t, 0.42, 1.02, 1.42);
  if (t > 1.42) {
    const u = (t - 1.42) / 0.30;
    const damp = smooth(clamp(u / 0.12)) * (1 - u) ** 2;
    body.roll = -0.075 * Math.sin(3 * PI * u) * damp;
  }
  return body;
}

function tireSmoke(ctx, frame, wheels, count, strength) {
  const { model } = ctx;
  for (const wheel of wheels) {
    const contact = subtract(wheel.center, times(UP, wheel.radius));
    const pos = transformPoint(model, frame.bodyPose, contact);
    pos.y = Math.max(model.bodyBox.min.y, pos.y);
    const vel = add(times(rotateBody(model, frame.bodyPose, model.fwd), -1.8 * strength), times(UP, 0.9));
    frame.vfxCommands.push({ type: 'tire_smoke', pos, vel, count, scale: model.wheelRadius * strength });
  }
}

function vehicleCue(ctx, frame, t, dt) {
  const { model, targetYaw } = ctx;
  const body = frame.bodyPose;
  if (t < 0.45) {
    const rev = pulse(t, 0, 0.18, 0.45);
    body.pitch = 0.022 * rev * Math.sin(t * 69);
    body.roll = 0.016 * rev * Math.sin(t * 83);
    frame.lightPulse = lights(ctx, t * 1.7, rev);
    for (const [i, puff] of [0.10, 0.30].entries()) {
      if (model.rearWheels.length && t + 1e-9 >= puff && t - dt + 1e-9 < puff) {
        tireSmoke(ctx, frame, [model.rearWheels[i % model.rearWheels.length]], 4, 0.75);
      }
    }
    return;
  }
  const u = progress(t, 0.45, 1.30);
  body.pos = stagePosition(ctx, 2.4 * u * u, 0, -0.22 * Math.sin(PI * u));
  body.yaw = targetYaw + PI / 2 * smooth(u);
  if (t < 1.30) {
    const drift = Math.sin(PI * u);
    body.roll = 0.11 * drift;
    body.pitch = -0.05 * drift;
    frame.wheelSpinDelta = 2 * u * 2.4 * model.scale * dt / (0.85 * model.wheelRadius);
    frame.lightPulse = lights(ctx, t, drift);
    if (drift > 0) tireSmoke(ctx, frame, model.rearWheels, 2, 0.55 + 0.4 * drift);
  }
}

function lights({ model }, t, intensity) {
  const emergency = model.archetype === 'vehicle' && model.hasEmergencyLightbar;
  const mode = emergency ? 'emergency' : model.lightObjs.length ? 'warm' : 'none';
  if (mode === 'none' || intensity <= 0) return { active: false, phase: 0, mode: 'none', intensity: 0 };
  return { active: true, phase: (t * (mode === 'emergency' ? 7 : 1)) % 1, mode, intensity };
}

function aircraftExhaust({ model }, frame, power, flames) {
  const dir = rotateBody(model, frame.bodyPose, times(model.fwd, -1));
  for (const anchor of model.nozzleAnchors) {
    const pos = transformPoint(model, frame.bodyPose, anchor);
    if (flames) {
      frame.vfxCommands.push({ type: 'jet_flame', pos, dir, count: 2, scale: power, colorMode: 'jet' });
    }
    frame.vfxCommands.push({ type: 'jet_smoke', pos, dir, count: flames ? 2 : 1, scale: power });
  }
}

function aircraftEntrance(ctx, frame, t) {
  const { targetYaw } = ctx;
  const body = frame.bodyPose;
  const leftYaw = wrapAngle(targetYaw - PI / 2);
  const rightYaw = wrapAngle(targetYaw + PI / 2);
  if (t < 1.25) {
    const u = t / 1.25;
    body.pos = stagePosition(ctx, lerp(2.4, -2.4, u), 0.95 + 0.04 * Math.sin(PI * u), -0.35 + 0.12 * Math.sin(PI * u));
    body.yaw = leftYaw;
    body.roll = -55 * PI / 180 * pulse(t, 0.30, 0.62, 0.95);
    aircraftExhaust(ctx, frame, 1, true);
  } else if (t < 1.50) {
    const u = smooth(progress(t, 1.25, 1.50));
    body.pos = stagePosition(ctx, lerp(-2.4, -2.2, u), lerp(0.95, 0.36, u), lerp(-0.35, 0, u));
    body.yaw = leftYaw + wrapAngle(rightYaw - leftYaw) * u;
  } else if (t < 2.60) {
    const u = progress(t, 1.50, 2.24);
    const rebound = pulse(t, 2.24, 2.34, 2.55);
    body.pos = stagePosition(ctx, -2.2 * (1 - u) ** 2, 0.36 * (1 - smooth(u)) + 0.027 * rebound, 0);
    body.yaw = rightYaw * (1 - smooth(u));
    body.pitch = -0.14 * pulse(t, 1.86, 2.18, 2.38) + 0.035 * rebound;
    if (t < 2.30) aircraftExhaust(ctx, frame, 0.28 * (1 - progress(t, 2.15, 2.30)), false);
  }
  return t < 1.25;
}

function aircraftCue(ctx, frame, t) {
  if (t < 0.40) {
    aircraftExhaust(ctx, frame, 0.38 + 0.35 * t / 0.40, t > 0.18);
  } else if (t < 1.20) {
    const u = progress(t, 0.40, 1.20);
    frame.bodyPose.pos = stagePosition(ctx, 2.4 * u ** 2, 1.25 * u ** 2, -0.35 * smooth(u));
    frame.bodyPose.yaw = wrapAngle(ctx.targetYaw + PI / 2) * smooth(u);
    frame.bodyPose.pitch = -0.27 * smooth(u);
    aircraftExhaust(ctx, frame, 1.25, true);
  } else {
    const u = smooth(progress(t, 1.20, 1.45));
    frame.bodyPose.pos = stagePosition(ctx, 2.4, lerp(1.25, 0.95, u), -0.35);
    frame.bodyPose.yaw = wrapAngle(ctx.targetYaw + PI / 2) - PI * u;
    frame.bodyPose.pitch = -0.27 * (1 - u);
  }
}

function wingtipTrail({ model }, frame, active) {
  if (model.wingtipAnchors.length !== 2) return;
  const points = model.wingtipAnchors.map((anchor) => transformPoint(model, frame.bodyPose, anchor));
  const opacity = active ? 0.28 + 0.68 * Math.abs(frame.bodyPose.roll) / (55 * PI / 180) : 0;
  frame.vfxCommands.push({ type: 'wingtip_trail', points, active, opacity });
}

function rocketFlame({ model }, frame, power) {
  const dir = rotateBody(model, frame.bodyPose, times(UP, -1));
  for (const anchor of model.thrusterAnchors) {
    frame.vfxCommands.push({
      type: 'jet_flame', pos: transformPoint(model, frame.bodyPose, anchor),
      dir, count: 3, scale: power, colorMode: 'rocket',
    });
  }
}

function smokeRing({ model }, frame, power) {
  const { x, z } = add(model.bodyCenter, frame.bodyPose.pos);
  frame.vfxCommands.push({
    type: 'smoke_ring', center: vector(x, model.bodyBox.min.y, z),
    radius: model.scale * (0.08 + 0.06 * power), count: 4, scale: power,
  });
}

function rocketEntrance(ctx, frame, t) {
  const body = frame.bodyPose;
  if (t >= 2.20) return;
  if (t < 1.65) {
    const height = t < 1.12
      ? hermite(2.3, 0.16, 0, -0.18, t, 1.12)
      : hermite(0.16, 0, -0.18, 0, t - 1.12, 0.53);
    const sway = pulse(t, 0, 0.6, 1.65);
    body.pos = stagePosition(ctx, 0.036 * sway * Math.sin(t * 5), height, 0.021 * sway * Math.sin(t * 7));
    body.pitch = 0.045 * sway * Math.sin(t * 8);
    body.roll = 0.05 * sway * Math.sin(t * 6);
    rocketFlame(ctx, frame, 0.65 + 0.48 * pulse(t, 0.72, 1.23, 1.72));
    if (height < 0.48) smokeRing(ctx, frame, 0.55 + 0.40 * (1 - height / 0.48));
  } else {
    const rebound = pulse(t, 1.65, 1.81, 2.06);
    body.pos = stagePosition(ctx, 0, 0.035 * rebound, 0);
    body.scaleY = 1 - 0.035 * pulse(t, 1.65, 1.74, 1.88) + 0.014 * rebound;
    if (t < 1.83) smokeRing(ctx, frame, 0.95 * (1 - progress(t, 1.65, 1.83)));
  }
}

function rocketCue(ctx, frame, t) {
  const body = frame.bodyPose;
  if (t < 0.65) {
    const shake = pulse(t, 0, 0.47, 0.65);
    body.pitch = 0.034 * shake * Math.sin(t * 61);
    body.roll = 0.033 * shake * Math.sin(t * 75);
    smokeRing(ctx, frame, 0.2 + 0.4 * t / 0.65);
  } else if (t < 1.50) {
    const u = progress(t, 0.65, 1.50);
    body.pos = stagePosition(ctx, 0, 2.65 * u ** 2, 0);
    rocketFlame(ctx, frame, 1.5);
    if (u < 0.4) smokeRing(ctx, frame, 1 - u);
  } else {
    body.pos = stagePosition(ctx, 0, lerp(2.65, 2.3, smooth(progress(t, 1.50, 1.85))), 0);
  }
}

function displayPose(ctx, frame, t, idle, duration) {
  const creature = ctx.model.archetype === 'creature';
  const body = frame.bodyPose;
  if (!idle && t < duration) {
    const touchdown = creature ? 0.50 : 0.59;
    const u = progress(t, 0, touchdown);
    const rebound = pulse(t, touchdown, touchdown + 0.13, touchdown + 0.35);
    const height = (creature ? 0.6 : 0.45) * (1 - smooth(u)) + (creature ? 0.065 : 0.037) * rebound;
    body.pos = stagePosition(ctx, 0, height, 0);
    body.scaleY = 1 - (creature ? 0.10 : 0.045) * pulse(t, touchdown - 0.04, touchdown + 0.065, touchdown + 0.27);
  }
  frame.mechPulse = idle ? pulse(t, 0, duration * 0.48, duration) : pulse(t, duration * 0.37, duration * 0.64, duration);
  frame.lightPulse = lights(ctx, t, frame.mechPulse * (creature ? 0.62 : 0.85));
}

function greet(ctx, frame, t, start, end) {
  if (!ctx.wave || t <= start || t >= end) return;
  const u = (t - start) / (end - start);
  const cover = smooth(progress(u, 0, 0.23)) * (1 - smooth(progress(u, 0.78, 1)));
  const lift = smooth(progress(u, 0.13, 0.38)) * (1 - smooth(progress(u, 0.67, 0.91)));
  const hat = pulse(u, 0.30, 0.52, 0.74);
  frame.minifigPose = {
    liftY: 0.35 * lift,
    yawToUser: wrapAngle(ctx.targetYaw - frame.bodyPose.yaw) * lift,
    headNod: 0.21 * pulse(u, 0.31, 0.53, 0.73),
    headTilt: -0.13 * hat,
    hatLiftY: 0.18 * hat,
    hatTilt: 0.24 * hat,
    torsoSway: 0.105 * lift * Math.sin(4 * PI * u),
  };
  if (ctx.hasCanopy) frame.canopyPose = { openAngle: 0.42 * cover };
}

function closestProp(ctx) {
  const { model } = ctx;
  const anchors = model.rearWheels.length
    ? model.rearWheels.map(({ center }) => center)
    : [add(model.bodyCenter, times(model.fwd, -0.3 * model.scale))];
  const sweptPoints = [];
  for (let i = 0; i <= 24; i += 1) {
    const body = vehicleEntrance(ctx, 0.78 + 0.64 * i / 24);
    for (const anchor of anchors) sweptPoints.push(transformPoint(model, body, anchor));
  }
  let closest = null;
  let bestDistance = Infinity;
  for (const cluster of model.propClusters) {
    for (const point of sweptPoints) {
      const distance = Math.hypot(point.x - cluster.center.x, point.z - cluster.center.z) - cluster.radius;
      if (distance < bestDistance) {
        bestDistance = distance;
        closest = cluster;
      }
    }
  }
  return closest;
}

function launchProp(ctx, target) {
  const body = vehicleEntrance(ctx, KNOCK_TIME);
  const offset = subtract(target.center, add(ctx.model.bodyCenter, body.pos));
  offset.y = 0;
  const outward = normalize(offset, ctx.basis.screenRight);
  const { vx, vz } = driftArc((KNOCK_TIME - 0.78) / 0.64);
  const tangent = normalize(stagePosition(ctx, vx, 0, vz), ctx.basis.screenRight);
  const horizontal = add(times(outward, 2.7), times(tangent, 0.8));
  return {
    pos: vector(), vel: vector(horizontal.x, 5.4, horizontal.z),
    rot: vector(), spin: vector(8.4, -5.5, 7.2), bounces: 0, settled: false,
  };
}

function stepProp(prop, dt) {
  while (dt > 0 && !prop.settled) {
    // Split steps at ground contact so bounce timing is independent of the timestep.
    const hitIn = (prop.vel.y + Math.sqrt(prop.vel.y ** 2 + 2 * GRAVITY * prop.pos.y)) / GRAVITY;
    const elapsed = Math.min(dt, hitIn);
    prop.pos = add(prop.pos, times(prop.vel, elapsed));
    prop.pos.y = Math.max(0, prop.pos.y - 0.5 * GRAVITY * elapsed ** 2);
    prop.rot = add(prop.rot, times(prop.spin, elapsed));
    prop.vel.y -= GRAVITY * elapsed;
    dt -= elapsed;
    if (elapsed === hitIn) {
      prop.pos.y = 0;
      if (prop.bounces === 2) {
        prop.settled = true;
      } else {
        prop.bounces += 1;
        prop.vel = vector(prop.vel.x * 0.6, -prop.vel.y * RESTITUTION, prop.vel.z * 0.6);
        prop.spin = times(prop.spin, 0.52);
      }
    }
  }
}

function propPose(cluster, hit) {
  const rot = hit ? { ...hit.rot } : vector();
  const pos = hit ? { ...hit.pos } : vector();
  if (hit && cluster.box) {
    // The vertical row of an XYZ Euler rotation gives the box support height.
    const cx = Math.cos(rot.x);
    const sx = Math.sin(rot.x);
    const cy = Math.cos(rot.y);
    const sy = Math.sin(rot.y);
    const cz = Math.cos(rot.z);
    const sz = Math.sin(rot.z);
    const size = subtract(cluster.box.max, cluster.box.min);
    const halfY = (Math.abs(cx * sz + sx * sy * cz) * size.x
      + Math.abs(cx * cz - sx * sy * sz) * size.y + Math.abs(sx * cy) * size.z) / 2;
    pos.y = Math.max(pos.y, cluster.groundY + halfY - cluster.center.y);
  }
  return { clusterId: cluster.id, pos, rot, knocked: hit !== null };
}

export function createChoreographyRunner(classification) {
  const model = classification;
  const spec = getChoreographySpec(model);
  const wave = hasWave(model);
  const hasCanopy = model.minifigGroups.some(({ canopyObjs }) => canopyObjs.length > 0);
  let ctx;
  let runKind;
  let knockTarget;
  let knocked;

  function beginRun({ kind = 'entrance', basis, rng = Math.random, forceKnockProp = null } = {}) {
    const toUser = basis ? { ...basis.toUser } : model.fwd;
    ctx = {
      model, wave, hasCanopy,
      basis: { toUser, screenRight: basis ? { ...basis.screenRight } : cross(UP, toUser), up: basis ? { ...basis.up } : UP },
      targetYaw: Math.atan2(cross(model.fwd, toUser).y, dot(model.fwd, toUser)),
    };
    runKind = kind;
    knocked = null;
    knockTarget = null;
    if (model.archetype === 'vehicle' && model.propClusters.length > 0
        && (forceKnockProp ?? (rng() < (model.events?.knockProp ?? 0.45)))) {
      knockTarget = closestProp(ctx);
    }
  }

  function evaluate({ kind = runKind, simT = 0, simDt = 0, btIntensity = 0 } = {}) {
    const { archetype } = model;
    const idle = kind === 'idle_cue';
    const duration = idle ? spec.idleDuration : spec.entranceDuration;
    const btWindow = idle ? spec.idleBt : spec.entranceBt;
    const time = Math.max(0, simT);
    const inBulletTime = btWindow && time >= btWindow.simStart && time <= btWindow.simEnd;
    const lead = idle ? IDLE_LEAD[archetype] ?? 0 : 0;
    const t = time >= duration && lead ? spec.entranceDuration : time - lead;
    const dt = Math.max(0, Math.min(simDt, time));
    const restYawOffset = archetype === 'vehicle' ? ctx.targetYaw : 0;
    const frame = {
      bodyPose: pose(restYawOffset), restYawOffset, wheelSpinDelta: 0,
      minifigPose: null, canopyPose: null, mechPulse: 0,
      lightPulse: lights(ctx, 0, 0), vfxCommands: [],
      cameraNudge: { zoomDelta: inBulletTime ? 0.06 * clamp(btIntensity) : 0 },
    };

    if (archetype === 'vehicle') {
      if (t < 0) {
        vehicleCue(ctx, frame, time, dt);
      } else {
        frame.bodyPose = vehicleEntrance(ctx, t);
        if (t - dt < VEHICLE_BRAKED && dt > 0) {
          const previous = vehicleEntrance(ctx, Math.max(0, t - dt)).pos;
          const travel = subtract(frame.bodyPose.pos, previous);
          frame.wheelSpinDelta = Math.hypot(travel.x, travel.z) / model.wheelRadius;
        }
        const drift = pulse(t, 0.42, 1.02, 1.52);
        if (drift > 0) tireSmoke(ctx, frame, model.rearWheels, drift > 0.7 ? 3 : 1, 0.45 + 0.75 * drift);
        frame.lightPulse = lights(ctx, t, pulse(t, 0, 0.9, VEHICLE_BRAKED));
        greet(ctx, frame, t, VEHICLE_BRAKED, spec.entranceDuration);
        if (knockTarget && time >= lead + KNOCK_TIME) {
          knocked ??= launchProp(ctx, knockTarget);
          stepProp(knocked, Math.min(dt, time - (lead + KNOCK_TIME)));
        }
      }
    } else if (archetype === 'aircraft') {
      let trailActive = false;
      if (t < 0) aircraftCue(ctx, frame, time);
      else trailActive = aircraftEntrance(ctx, frame, t);
      wingtipTrail(ctx, frame, trailActive);
      greet(ctx, frame, t, 2.28, spec.entranceDuration);
    } else if (archetype === 'rocket') {
      if (t < 0) rocketCue(ctx, frame, time);
      else rocketEntrance(ctx, frame, t);
      greet(ctx, frame, t, 1.65, spec.entranceDuration);
    } else if (archetype === 'creature' || archetype === 'architecture') {
      displayPose(ctx, frame, t, idle, duration);
      greet(ctx, frame, t, duration - 0.53, duration);
    }

    frame.knockedProp = knocked !== null;
    frame.propPoses = model.propClusters.map((cluster) => propPose(cluster, cluster === knockTarget ? knocked : null));
    return frame;
  }

  // Allow stateless sampling before the first run without drawing a random event.
  beginRun({ forceKnockProp: false });
  return { beginRun, evaluate };
}
