import test from 'node:test';
import assert from 'node:assert/strict';
import { createChoreographyRunner, getChoreographySpec } from '../src/editor/showcase/choreography.js';

const vec = (x = 0, y = 0, z = 0) => ({ x, y, z });
const zero = vec();
const scale = 10;
const settled = { pos: zero, yaw: 0, pitch: 0, roll: 0, scaleY: 1 };
const rearWheels = [-1, 1].map((x) => ({ center: vec(x, 0.8, -2), radius: 0.8, isFront: false }));
const propClusters = [
  { id: 'near', center: vec(4, 1, -3), groundY: 0, radius: 0.6 },
  { id: 'far', center: vec(40, 2, 20), groundY: 1, radius: 0.6 },
];
const makeClassification = (archetype, overrides) => ({
  archetype, fwd: vec(0, 0, 1), right: vec(-1), axleAxis: vec(1),
  bodyCenter: vec(0, 1, 0), bodyBox: { min: vec(-1.5, 0, -3), max: vec(1.5, 2, 3) },
  scale, wheelRadius: 0.8, wheelGroups: rearWheels, rearWheels, frontWheels: [],
  propClusters: [], lightObjs: [], hasEmergencyLightbar: false, minifigGroups: [],
  nozzleAnchors: [vec(0, 1, -3)], wingtipAnchors: [vec(-3, 1, 0), vec(3, 1, 0)],
  thrusterAnchors: [zero], bulletTimeEnabled: true, events: { knockProp: 0.45, minifigWave: true },
  ...overrides,
});
const command = (frame, type) => frame.vfxCommands.find((entry) => entry.type === type);
const commands = (frame, type) => frame.vfxCommands.filter((entry) => entry.type === type);
const at = (runner, simT, options) => runner.evaluate({ simT, ...options });

function near(actual, expected, tolerance = 1e-8) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} should be within ${tolerance} of ${expected}`);
}

function heading(yaw, fwd = vec(0, 0, 1)) {
  return vec(fwd.x * Math.cos(yaw) + fwd.z * Math.sin(yaw), 0, fwd.z * Math.cos(yaw) - fwd.x * Math.sin(yaw));
}

function assertSettled(frame, yaw = 0) {
  assert.deepEqual(frame.bodyPose, { ...settled, yaw });
  assert.equal(frame.restYawOffset, yaw);
  assert.equal(frame.lightPulse.active, false);
  assert.equal(frame.minifigPose, null);
  assert.equal(frame.canopyPose, null);
  assert.equal(frame.mechPulse, 0);
  assert.ok(frame.vfxCommands.every(({ type, active }) => type === 'wingtip_trail' && !active));
}

test('specs expose exact stage durations, shifted bullet-time windows, and opt-out', () => {
  const entries = [
    ['vehicle', 1.72, 3.27, 0.92, 1.12, 1.55, 0.2],
    ['aircraft', 2.60, 4.05, 0.52, 0.72, 1.45, 0.2],
    ['rocket', 2.20, 4.05, 1.12, 1.32, 1.85, 0.2],
    ['creature', 1.65, 1.40, 0.42, 0.58, null, 0.3],
    ['architecture', 1.20, 1.50, null, null, null, null],
    ['none', 0, 0, null, null, null, null],
  ];
  for (const [archetype, enter, idle, start, end, shift, minScale] of entries) {
    const spec = getChoreographySpec(makeClassification(archetype));
    near(spec.entranceDuration, enter);
    near(spec.idleDuration, idle);
    assert.deepEqual(spec.entranceBt, start === null ? null : { simStart: start, simEnd: end, minScale, rampFrac: 0.25 });
    if (shift === null) {
      assert.equal(spec.idleBt, null);
    } else {
      near(spec.idleBt.simStart, start + shift);
      near(spec.idleBt.simEnd, end + shift);
      assert.equal(spec.idleBt.minScale, minScale);
      assert.equal(spec.idleBt.rampFrac, 0.25);
    }
  }
  const vehicle = makeClassification('vehicle', { minifigGroups: [{ canopyObjs: [] }] });
  near(getChoreographySpec(vehicle).entranceDuration, 2.25);
  near(getChoreographySpec(vehicle).idleDuration, 3.8);
  near(getChoreographySpec({ ...vehicle, events: { minifigWave: false } }).entranceDuration, 1.72);
  const disabled = getChoreographySpec({ ...vehicle, bulletTimeEnabled: false });
  assert.equal(disabled.entranceBt, null);
  assert.equal(disabled.idleBt, null);
});

test('vehicle sweeps 270 degrees, drifts with rear wheel smoke, and parks facing a rotated camera', () => {
  const model = makeClassification('vehicle', { hasEmergencyLightbar: true, lightObjs: [{}] });
  const runner = createChoreographyRunner(model);
  const basis = { toUser: vec(1), screenRight: vec(0, 0, -1), up: vec(0, 1) };
  runner.beginRun({ basis });
  const start = at(runner, 0);
  assert.deepEqual(start.bodyPose.pos, vec(1.5, 0, 21));
  const startDirection = heading(start.bodyPose.yaw);
  near(startDirection.x, basis.screenRight.x);
  near(startDirection.z, basis.screenRight.z);

  const peak = at(runner, 1.02, { simDt: 0.01, btIntensity: 1 });
  const beforePeak = at(runner, 1.019).bodyPose.pos;
  const velocityAngle = Math.atan2(peak.bodyPose.pos.x - beforePeak.x, peak.bodyPose.pos.z - beforePeak.z);
  const signedSlip = Math.atan2(
    Math.sin(peak.bodyPose.yaw - velocityAngle),
    Math.cos(peak.bodyPose.yaw - velocityAngle),
  );
  // True oversteer: nose MUST lead velocity counter-clockwise (+signedSlip), never lag backwards
  assert.ok(signedSlip > 0.35 && signedSlip < 1.2, `expected positive oversteer slip, got ${signedSlip}`);
  assert.ok(peak.bodyPose.roll > 0.12, `expected outward centrifugal roll > 0.12, got ${peak.bodyPose.roll}`);
  assert.ok(peak.wheelSpinDelta > 0);
  assert.equal(peak.lightPulse.mode, 'emergency');
  assert.ok(peak.lightPulse.active && peak.lightPulse.intensity > 0);
  assert.equal(commands(peak, 'tire_smoke').length, 2);
  for (const smoke of commands(peak, 'tire_smoke')) {
    assert.ok(smoke.count > 0 && smoke.pos.y >= model.bodyBox.min.y);
  }
  assert.notDeepEqual(commands(peak, 'tire_smoke')[0].pos, commands(peak, 'tire_smoke')[1].pos);
  near(peak.cameraNudge.zoomDelta, 0.06);

  assert.deepEqual(at(runner, 1.3, { btIntensity: 1 }).cameraNudge, { zoomDelta: 0 });
  const end = at(runner, 1.72);
  assertSettled(end, Math.PI / 2);
  assert.deepEqual(end.cameraNudge, { zoomDelta: 0 });
  near(end.bodyPose.yaw - start.bodyPose.yaw, 1.5 * Math.PI);
  const endDirection = heading(end.bodyPose.yaw);
  near(endDirection.x, basis.toUser.x);
  near(endDirection.z, basis.toUser.z);
  runner.beginRun();
  assertSettled(at(runner, 1.72));
});

test('vehicle captures the camera basis and aligns a non-default model front', () => {
  const model = makeClassification('vehicle', { fwd: vec(1), axleAxis: vec(0, 0, -1) });
  const runner = createChoreographyRunner(model);
  const diagonal = Math.SQRT1_2;
  const basis = { toUser: vec(-diagonal, 0, diagonal), screenRight: vec(diagonal, 0, diagonal), up: vec(0, 1) };
  runner.beginRun({ basis });
  basis.toUser.x = 0;
  const finish = at(runner, 1.72);
  near(finish.bodyPose.yaw, -0.75 * Math.PI);
  const fwd = heading(finish.bodyPose.yaw, model.fwd);
  near(fwd.x, -diagonal);
  near(fwd.z, diagonal);
});

test('vehicle approach, flick, drift and braking join without changes in position or velocity', () => {
  const runner = createChoreographyRunner(makeClassification('vehicle'));
  const step = 0.00001;
  for (const t of [0.42, 0.78, 1.42, 1.72]) {
    const before = at(runner, t - step).bodyPose.pos;
    const join = at(runner, t).bodyPose.pos;
    const after = at(runner, t + step).bodyPose.pos;
    for (const axis of ['x', 'y', 'z']) {
      near((join[axis] - before[axis]) / step, (after[axis] - join[axis]) / step, 0.005);
    }
  }
});

test('vehicle idle cue revs, emits two puffs, drifts 90 degrees offstage, and replays the entrance', () => {
  const model = makeClassification('vehicle', { hasEmergencyLightbar: true });
  const runner = createChoreographyRunner(model);
  runner.beginRun({ kind: 'idle_cue' });
  assert.deepEqual(at(runner, 0).bodyPose.pos, zero);
  assert.notEqual(at(runner, 0.2).bodyPose.pitch, 0);
  assert.equal(at(runner, 0.2).lightPulse.mode, 'emergency');
  for (const time of [0.10, 0.30]) {
    assert.equal(commands(at(runner, time, { simDt: 0.01 }), 'tire_smoke').length, 1);
  }
  const offstage = at(runner, 1.41);
  assert.ok(offstage.bodyPose.pos.x > 1.5 * scale);
  near(offstage.bodyPose.yaw, Math.PI / 2);
  assert.deepEqual(offstage.vfxCommands, []);
  const entrance = createChoreographyRunner(model);
  assert.deepEqual(at(runner, 1.55).bodyPose, at(entrance, 0).bodyPose);
  const returned = at(runner, 2.57).bodyPose;
  const original = at(entrance, 1.02).bodyPose;
  for (const axis of ['x', 'y', 'z']) near(returned.pos[axis], original.pos[axis]);
  for (const key of ['yaw', 'pitch', 'roll', 'scaleY']) near(returned[key], original[key]);
  assertSettled(at(runner, getChoreographySpec(model).idleDuration));
});

test('prop knock selects the closest cluster and simulates a parabola with two bounces and a clean reset', () => {
  const runner = createChoreographyRunner(makeClassification('vehicle', { propClusters }));
  runner.beginRun({ forceKnockProp: true, rng: () => { throw Error('forced event must skip RNG'); } });
  assert.equal(at(runner, 0.89, { simDt: 0.01 }).knockedProp, false);
  assert.equal(at(runner, 0.90, { simDt: 0.01 }).knockedProp, true);
  const first = at(runner, 1.00, { simDt: 0.10 }).propPoses[0];
  const second = at(runner, 1.10, { simDt: 0.10 }).propPoses[0];
  near(second.pos.y - 2 * first.pos.y, -26 * 0.10 ** 2);
  assert.ok(first.pos.y > 0 && Math.hypot(...Object.values(first.rot)) > 0.5);
  assert.ok(Object.values(first.rot).every((angle) => angle !== 0));

  let previousY = second.pos.y;
  let falling = false;
  let bounces = 0;
  for (let step = 1; step <= 120; step += 1) {
    const { propPoses, knockedProp } = at(runner, 1.10 + step * 0.005, { simDt: 0.005 });
    const [nearProp, farProp] = propPoses;
    assert.equal(knockedProp, true);
    assert.equal(nearProp.clusterId, 'near');
    assert.equal(nearProp.knocked, true);
    assert.ok(nearProp.pos.y >= 0);
    assert.deepEqual(farProp, { clusterId: 'far', pos: zero, rot: zero, knocked: false });
    if (nearProp.pos.y > previousY && falling) bounces += 1;
    if (nearProp.pos.y !== previousY) falling = nearProp.pos.y < previousY;
    previousY = nearProp.pos.y;
  }
  assert.equal(bounces, 2);
  assert.equal(previousY, 0);
  const stopped = at(runner, 1.71, { simDt: 0.01 }).propPoses;
  assert.deepEqual(at(runner, 1.72, { simDt: 0.01 }).propPoses, stopped);
  runner.beginRun({ forceKnockProp: false });
  assert.equal(at(runner, 1.10, { simDt: 0.02 }).knockedProp, false);
  assert.deepEqual(at(runner, 1.10).propPoses[0], { clusterId: 'near', pos: zero, rot: zero, knocked: false });
});

test('a tumbling prop keeps its rotated bounding box above its original ground plane', () => {
  const prop = {
    id: 'wide', center: vec(4, 3.5, -3), groundY: 3, radius: 1.8,
    box: { min: vec(2, 3, -4), max: vec(6, 4, -2) },
  };
  const runner = createChoreographyRunner(makeClassification('vehicle', { propClusters: [prop] }));
  runner.beginRun({ forceKnockProp: true });
  for (let i = 0; i <= 100; i += 1) {
    const [{ pos, rot }] = at(runner, 0.90 + i * 0.01, { simDt: 0.01 }).propPoses;
    for (const x of [-2, 2]) {
      for (const y of [-0.5, 0.5]) {
        for (const z of [-1, 1]) {
          const rzX = Math.cos(rot.z) * x - Math.sin(rot.z) * y;
          const rzY = Math.sin(rot.z) * x + Math.cos(rot.z) * y;
          const ryZ = Math.cos(rot.y) * z - Math.sin(rot.y) * rzX;
          const cornerY = prop.center.y + pos.y + Math.cos(rot.x) * rzY - Math.sin(rot.x) * ryZ;
          assert.ok(cornerY >= prop.groundY - 1e-8);
        }
      }
    }
  }
});

test('prop knock probability and projectile motion use simulation time during bullet-time and idle re-entry', () => {
  const model = makeClassification('vehicle', { propClusters });
  const normal = createChoreographyRunner(model);
  normal.beginRun({ rng: () => 0.449 });
  const normalFrame = at(normal, 0.95, { simDt: 0.05 });
  const slow = createChoreographyRunner(model);
  slow.beginRun({ rng: () => 0.449 });
  const slowFrame = at(slow, 0.91, { simDt: 0.01, btIntensity: 1 });
  assert.ok(slowFrame.knockedProp);
  assert.ok(slowFrame.propPoses[0].pos.y < normalFrame.propPoses[0].pos.y);
  assert.ok(slowFrame.propPoses[0].rot.x < normalFrame.propPoses[0].rot.x);
  for (let step = 2; step <= 5; step += 1) {
    slow.evaluate({ simT: 0.90 + step * 0.01, simDt: 0.01, btIntensity: 1 });
  }
  near(at(slow, 0.95).propPoses[0].pos.y, normalFrame.propPoses[0].pos.y);
  slow.beginRun({ rng: () => 0.45 });
  assert.equal(at(slow, 0.95, { simDt: 0.05 }).knockedProp, false);
  slow.beginRun({ kind: 'idle_cue', forceKnockProp: true });
  assert.equal(at(slow, 2.44, { simDt: 0.01 }).knockedProp, false);
  assert.equal(at(slow, 2.46, { simDt: 0.02 }).knockedProp, true);
});

test('minifig waves after braking, tips the hat, and lowers the canopy to exact rest', () => {
  const model = makeClassification('vehicle', { minifigGroups: [{ canopyObjs: [{}] }] });
  const runner = createChoreographyRunner(model);
  assert.equal(at(runner, 1.72).minifigPose, null);
  const wave = at(runner, 1.99);
  assert.ok(wave.canopyPose.openAngle > 0.4);
  assert.ok(wave.minifigPose.liftY >= 0.34);
  assert.ok(wave.minifigPose.hatLiftY > 0.16);
  assert.notEqual(wave.minifigPose.headNod, 0);
  assert.notEqual(wave.minifigPose.headTilt, 0);
  assert.notEqual(wave.minifigPose.hatTilt, 0);
  assert.notEqual(wave.minifigPose.torsoSway, 0);
  assertSettled(at(runner, 2.25));
  const open = createChoreographyRunner({ ...model, minifigGroups: [{ canopyObjs: [] }] });
  assert.ok(at(open, 1.99).minifigPose);
  assert.equal(at(open, 1.99).canopyPose, null);
  const disabled = createChoreographyRunner({ ...model, events: { minifigWave: false } });
  assertSettled(at(disabled, 1.99));
});

test('aircraft banks at 55 degrees with transformed wingtips, then lands on a lower pass', () => {
  const runner = createChoreographyRunner(makeClassification('aircraft'));
  const start = at(runner, 0).bodyPose.pos;
  assert.deepEqual(start, vec(24, 9.5, -3.5));
  const peak = at(runner, 0.62);
  near(peak.bodyPose.roll, -55 * Math.PI / 180);
  assert.ok(at(runner, 1.20).bodyPose.pos.x < -1.5 * scale);
  const flame = command(peak, 'jet_flame');
  assert.equal(flame.colorMode, 'jet');
  assert.ok(flame.dir.x > 0.95);
  assert.ok(command(peak, 'jet_smoke'));
  const trail = command(peak, 'wingtip_trail');
  assert.ok(trail.active && trail.opacity > 0.8);
  assert.equal(trail.points.length, 2);
  assert.ok(Math.abs(trail.points[0].y - trail.points[1].y) > 4);
  assert.ok(command(at(runner, 0.3), 'wingtip_trail').opacity < trail.opacity);
  const pause = at(runner, 1.4);
  assert.equal(command(pause, 'wingtip_trail').active, false);
  assert.equal(command(pause, 'jet_flame'), undefined);
  const landing = at(runner, 1.5);
  assert.ok(landing.bodyPose.pos.x < -2 * scale);
  assert.ok(landing.bodyPose.pos.y < 0.45 * peak.bodyPose.pos.y);
  assert.ok(at(runner, 2.12).bodyPose.pitch < -0.10);
  assert.ok(command(at(runner, 1.9), 'jet_smoke').count <= command(peak, 'jet_smoke').count);
  assert.equal(command(at(runner, 1.9), 'wingtip_trail').active, false);
  assertSettled(at(runner, 2.6));

  runner.beginRun({ kind: 'idle_cue' });
  assert.deepEqual(at(runner, 0).bodyPose, settled);
  assert.ok(command(at(runner, 0.2), 'jet_smoke'));
  const takeoff = at(runner, 1.1).bodyPose;
  assert.ok(takeoff.pos.x > scale && takeoff.pos.y > 0.7 * scale && takeoff.pitch < 0);
  assert.equal(command(at(runner, 1.3), 'jet_flame'), undefined);
  near(at(runner, 1.45 + 0.62).bodyPose.roll, peak.bodyPose.roll);
  assertSettled(at(runner, 4.05));
});

test('aircraft and rocket greetings fit within their landing durations', () => {
  for (const [archetype, timestamp] of [['aircraft', 2.44], ['rocket', 1.93]]) {
    const model = makeClassification(archetype, { minifigGroups: [{ canopyObjs: [{}] }] });
    const runner = createChoreographyRunner(model);
    const camera = { toUser: vec(1), screenRight: vec(0, 0, -1), up: vec(0, 1) };
    runner.beginRun({ basis: camera });
    const frame = at(runner, timestamp);
    near(frame.minifigPose.liftY, 0.35);
    near(frame.minifigPose.yawToUser, Math.PI / 2);
    near(frame.canopyPose.openAngle, 0.42);
    assertSettled(at(runner, getChoreographySpec(model).entranceDuration));
  }
});

test('rocket descends, directs exhaust downward, and lands inside its ground smoke ring', () => {
  const runner = createChoreographyRunner(makeClassification('rocket'));
  assert.deepEqual(at(runner, 0).bodyPose.pos, vec(0, 23, 0));
  const high = at(runner, 0.2);
  const flame = command(high, 'jet_flame');
  assert.equal(flame.colorMode, 'rocket');
  assert.ok(flame.dir.y < -0.99);
  assert.equal(command(high, 'smoke_ring'), undefined);
  const low = at(runner, 1.22, { btIntensity: 0.8 });
  assert.ok(low.bodyPose.pos.y > 0 && low.bodyPose.pos.y < 0.48 * scale);
  const ring = command(low, 'smoke_ring');
  assert.ok(ring.radius > 0 && ring.count > 0);
  near(ring.center.y, 0);
  near(low.cameraNudge.zoomDelta, 0.048);
  assert.deepEqual(at(runner, 1.65).bodyPose.pos, zero);
  assert.ok(at(runner, 1.80).bodyPose.pos.y > 0);
  assertSettled(at(runner, 2.20));

  runner.beginRun({ kind: 'idle_cue' });
  assert.deepEqual(at(runner, 0).bodyPose, settled);
  const countdown = at(runner, 0.32);
  assert.notEqual(countdown.bodyPose.roll, 0);
  assert.ok(command(countdown, 'smoke_ring'));
  const liftoff = at(runner, 1.40);
  assert.ok(liftoff.bodyPose.pos.y > 1.8 * scale);
  assert.equal(command(liftoff, 'jet_flame').colorMode, 'rocket');
  assert.equal(command(at(runner, 1.65), 'jet_flame'), undefined);
  assert.deepEqual(at(runner, 1.85).bodyPose.pos, vec(0, 23, 0));
  assertSettled(at(runner, 4.05));
});

test('creature and architecture settle with temporary mechanism and warm light pulses', () => {
  for (const archetype of ['creature', 'architecture']) {
    const model = makeClassification(archetype, { lightObjs: [{}], minifigGroups: [{ canopyObjs: [] }] });
    const original = structuredClone(model);
    const spec = getChoreographySpec(model);
    const runner = createChoreographyRunner(model);
    assert.ok(at(runner, 0).bodyPose.pos.y > 0);
    const pose = at(runner, 0.85);
    assert.ok(pose.mechPulse > 0 && pose.mechPulse <= 1);
    assert.equal(pose.lightPulse.mode, 'warm');
    assert.ok(pose.lightPulse.active && pose.lightPulse.intensity > 0);
    assert.ok(at(runner, spec.entranceDuration - 0.20).minifigPose?.liftY > 0);
    assertSettled(at(runner, spec.entranceDuration));
    runner.beginRun({ kind: 'idle_cue' });
    const idle = at(runner, 0.7);
    assert.deepEqual(idle.bodyPose.pos, zero);
    assert.ok(idle.mechPulse > 0 && idle.lightPulse.active);
    assertSettled(at(runner, spec.idleDuration));
    assert.deepEqual(model, original);
  }
});

test('none yields an inert frame for both kinds, including when a prop knock was forced', () => {
  const runner = createChoreographyRunner(makeClassification('none', { propClusters, lightObjs: [{}] }));
  for (const kind of ['entrance', 'idle_cue']) {
    runner.beginRun({ kind, forceKnockProp: true });
    const frame = at(runner, 1, { simDt: 0.05, btIntensity: 1 });
    assertSettled(frame);
    assert.equal(frame.knockedProp, false);
    assert.equal(frame.wheelSpinDelta, 0);
    assert.deepEqual(frame.cameraNudge, { zoomDelta: 0 });
  }
});
