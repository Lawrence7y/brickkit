// 展示态阶段导演门面：编排双层分类器、子弹时间状态机、五品类程序化剧本与纯乐高对象池 VFX。
import * as THREE from 'three';
import { classifyShowcaseModel } from './showcase/classifier.js';
import { createShowcaseDirector } from './showcase/director.js';
import { getChoreographySpec, createChoreographyRunner } from './showcase/choreography.js';
import { createIdleCues } from './showcase/idle-cues.js';
import { createLegoVfxSystem } from './showcase/lego-vfx.js';

function boxCenterOf(boxes, objs, fallback) {
  const b = new THREE.Box3();
  for (const o of objs) {
    const ob = boxes.get(o);
    if (ob) b.union(ob);
  }
  if (b.isEmpty()) return fallback.clone();
  return b.getCenter(new THREE.Vector3());
}

function canopyHingeOf(boxes, objs, fwd, fallback) {
  const b = new THREE.Box3();
  for (const o of objs) {
    const ob = boxes.get(o);
    if (ob) b.union(ob);
  }
  if (b.isEmpty()) return fallback.clone();
  const c = b.getCenter(new THREE.Vector3());
  const sz = b.getSize(new THREE.Vector3());
  // 车顶后缘底部作为俏皮掀盖铰链
  return new THREE.Vector3(
    c.x - fwd.x * sz.x * 0.45,
    b.min.y,
    c.z - fwd.z * sz.z * 0.45,
  );
}

export function createShowcaseMotion({
  root,
  triGrid = null,
  getCameraBasis = null,
  onAlignFrontView = null,
  onDirty = () => {},
} = {}) {
  const vfx = createLegoVfxSystem({ parent: root });
  const director = createShowcaseDirector({ idleDelayMs: 12000, returnDuration: 0.28 });

  let modelScene = null;
  let classification = null;
  let runner = null;
  let wheelAngle = 0;
  let lastRunKind = 'entrance';
  let lastKnockedProp = false;
  let restYawOffset = 0;
  let lightOverrides = []; // [{ mesh, origMat, cloneMat, sideSign }]
  let chooseCue = null, cue = null;
  let minifigRigs = []; // [{ legs, torso, head, hat, canopyObjs, torsoC, headC, hatC, canopyHinge }]
  let returnSnapshots = null; // Map<obj, { pos, quat, scale }>

  const _M = new THREE.Matrix4();
  const _M2 = new THREE.Matrix4();
  const _BodyM = new THREE.Matrix4();
  const _T1 = new THREE.Matrix4();
  const _T2 = new THREE.Matrix4();
  const _S = new THREE.Matrix4();
  const _R1 = new THREE.Matrix4();
  const _R2 = new THREE.Matrix4();
  const _R3 = new THREE.Matrix4();
  const _Euler = new THREE.Euler();
  const _Pos = new THREE.Vector3();
  const _Quat = new THREE.Quaternion();
  const _Scale = new THREE.Vector3();
  const _IdPos = new THREE.Vector3(0, 0, 0);
  const _IdQuat = new THREE.Quaternion();
  const _IdScale = new THREE.Vector3(1, 1, 1);
  const _Fwd = new THREE.Vector3(0, 0, 1);
  const _Axle = new THREE.Vector3(1, 0, 0);
  const _Up = new THREE.Vector3(0, 1, 0);
  const _ColA = new THREE.Color();

  function restoreLights() {
    for (const item of lightOverrides) {
      if (item.mesh && item.origMat) item.mesh.material = item.origMat;
      item.cloneMat?.dispose?.();
    }
    lightOverrides = [];
  }

  function ensureLightOverrides() {
    if (lightOverrides.length || !classification?.lightObjs?.length) return;
    const c = classification.bodyCenter;
    const right = classification.right;
    for (const o of classification.lightObjs) {
      const sideSign = ((o.p?.at?.[0] ?? 0) - c.x) * right.x + ((o.p?.at?.[2] ?? 0) - c.z) * right.z >= 0 ? 1 : -1;
      o.group?.traverse?.((child) => {
        if (!child.isMesh || !child.material || Array.isArray(child.material)) return;
        const origMat = child.material;
        const cloneMat = origMat.clone();
        const origEmissive = origMat.emissive ? origMat.emissive.clone() : new THREE.Color(0x000000);
        const origEmissiveIntensity = Number(origMat.emissiveIntensity) || 0;
        child.material = cloneMat;
        lightOverrides.push({ mesh: child, origMat, cloneMat, origEmissive, origEmissiveIntensity, sideSign });
      });
    }
  }

  function dimLightsInPlace() {
    for (const item of lightOverrides) {
      const m = item.cloneMat;
      if (!m || !m.emissive) continue;
      m.emissive.copy(item.origEmissive);
      m.emissiveIntensity = item.origEmissiveIntensity;
    }
  }

  function applyLightPulse(pulse) {
    if (!pulse || !pulse.active || pulse.intensity <= 0.01 || pulse.mode === 'none') {
      if (lightOverrides.length) dimLightsInPlace();
      return;
    }
    ensureLightOverrides();
    for (const item of lightOverrides) {
      const m = item.cloneMat;
      if (!m || !m.emissive) continue;
      if (pulse.mode === 'emergency') {
        const blink = Math.sin(pulse.phase * 22 + (item.sideSign > 0 ? 0 : Math.PI));
        const flash = blink > 0 ? 1 : 0.18;
        _ColA.setHex(item.sideSign > 0 ? 0x2488ff : 0xff2b2b);
        m.emissive.copy(_ColA);
        m.emissiveIntensity = pulse.intensity * flash * 1.4;
      } else {
        _ColA.setHex(0xffc966);
        m.emissive.copy(_ColA);
        m.emissiveIntensity = pulse.intensity * 0.85;
      }
    }
  }

  function restoreMechs() {
    cue?.reset();
    cue = null;
  }

  function composeAll() {
    if (!modelScene) return;
    for (const o of modelScene.S.objs) {
      if (!o.group.visible) continue;
      modelScene.compose(o, o.group.matrix, false);
      o.group.matrixWorldNeedsUpdate = true;
    }
  }

  function resetPartTransforms({ keepRestYaw = false } = {}) {
    restoreLights();
    restoreMechs();
    returnSnapshots = null;
    if (!keepRestYaw) restYawOffset = 0;

    const objs = modelScene?.S?.objs || [];
    if (keepRestYaw && Math.abs(restYawOffset) > 1e-4 && classification) {
      const c = classification.bodyCenter;
      _T1.makeTranslation(-c.x, -c.y, -c.z);
      _R1.makeRotationY(restYawOffset);
      _T2.makeTranslation(c.x, c.y, c.z);
      _BodyM.copy(_T2).multiply(_R1).multiply(_T1);
      const propSet = new Set();
      for (const cl of classification.propClusters) for (const po of cl.objs) propSet.add(po);
      for (const o of objs) {
        if (!o) continue;
        o.group.scale.setScalar(1);
        if (propSet.has(o)) {
          o.motionActive = false;
          o.motionMat.identity();
        } else {
          o.motionActive = true;
          o.motionMat.copy(_BodyM);
        }
      }
    } else {
      for (const o of objs) {
        if (!o) continue;
        o.motionActive = false;
        o.motionMat.identity();
        o.group.scale.setScalar(1);
      }
    }
    triGrid?.setGroundScroll?.(0, 0);
    composeAll();
    onDirty();
  }

  function composeBodyMatrix(bodyPose, out) {
    const c = classification.bodyCenter;
    _Fwd.set(classification.fwd.x, classification.fwd.y, classification.fwd.z);
    _Axle.set(classification.axleAxis.x, classification.axleAxis.y, classification.axleAxis.z);
    _T1.makeTranslation(-c.x, -c.y, -c.z);
    _S.makeScale(1, bodyPose.scaleY ?? 1, 1);
    _R1.makeRotationAxis(_Fwd, bodyPose.roll || 0);
    _R2.makeRotationAxis(_Axle, bodyPose.pitch || 0);
    _R3.makeRotationY(bodyPose.yaw || 0);
    _T2.makeTranslation(c.x + bodyPose.pos.x, c.y + bodyPose.pos.y, c.z + bodyPose.pos.z);
    return out.copy(_T2).multiply(_R3).multiply(_R2).multiply(_R1).multiply(_S).multiply(_T1);
  }

  function applyChoreographyFrame(frame) {
    if (!modelScene || !classification || !frame) return;
    composeBodyMatrix(frame.bodyPose, _BodyM);
    restYawOffset = frame.restYawOffset || 0;
    lastKnockedProp = Boolean(frame.knockedProp);

    // 1. 主体零件
    for (const o of classification.bodyObjs) {
      o.motionActive = true;
      o.motionMat.copy(_BodyM);
    }

    // 2. 轮组共轴自转 + 随车体漂移运动
    wheelAngle += frame.wheelSpinDelta || 0;
    _Axle.set(classification.axleAxis.x, classification.axleAxis.y, classification.axleAxis.z);
    for (const wg of classification.wheelGroups) {
      const c = wg.center;
      _T1.makeTranslation(-c.x, -c.y, -c.z);
      _R1.makeRotationAxis(_Axle, wheelAngle);
      _T2.makeTranslation(c.x, c.y, c.z);
      _M.copy(_T2).multiply(_R1).multiply(_T1);
      _M2.copy(_BodyM).multiply(_M);
      for (const o of wg.objs) {
        o.motionActive = true;
        o.motionMat.copy(_M2);
      }
    }

    // 3. 车顶盖微掀 + 人仔打招呼（叠加在车体变换之上）
    const cp = frame.canopyPose;
    const mp = frame.minifigPose;
    if (minifigRigs.length && (cp || mp)) {
      _Fwd.set(classification.fwd.x, classification.fwd.y, classification.fwd.z);
      for (const rig of minifigRigs) {
        if (cp && cp.openAngle > 1e-4 && rig.canopyObjs.length) {
          const h = rig.canopyHinge;
          _T1.makeTranslation(-h.x, -h.y, -h.z);
          _R1.makeRotationAxis(_Axle, -cp.openAngle);
          _T2.makeTranslation(h.x, h.y, h.z);
          _M2.copy(_BodyM).multiply(_T2).multiply(_R1).multiply(_T1);
          for (const o of rig.canopyObjs) {
            o.motionActive = true;
            o.motionMat.copy(_M2);
          }
        }
        if (mp) {
          const applyMinifigPart = (objs, pivot, liftY, yawY, nodX, tiltZ) => {
            if (!objs.length) return;
            _T1.makeTranslation(-pivot.x, -pivot.y, -pivot.z);
            _R1.makeRotationAxis(_Fwd, tiltZ);
            _R2.makeRotationAxis(_Axle, nodX);
            _R3.makeRotationY(yawY);
            _T2.makeTranslation(pivot.x, pivot.y + liftY, pivot.z);
            _M2.copy(_BodyM).multiply(_T2).multiply(_R3).multiply(_R2).multiply(_R1).multiply(_T1);
            for (const o of objs) {
              o.motionActive = true;
              o.motionMat.copy(_M2);
            }
          };
          applyMinifigPart(rig.torso, rig.torsoC, mp.liftY, mp.yawToUser, 0, mp.torsoSway);
          applyMinifigPart(rig.head, rig.headC, mp.liftY, mp.yawToUser, mp.headNod, mp.headTilt);
          applyMinifigPart(rig.hat, rig.hatC, mp.liftY + mp.hatLiftY, mp.yawToUser, mp.headNod, mp.headTilt + mp.hatTilt);
        }
      }
    }

    // 4. 独立地面道具（路障锥等）刚体抛物线/弹跳
    if (frame.propPoses?.length) {
      const byId = new Map(classification.propClusters.map((c) => [c.id, c]));
      for (const pp of frame.propPoses) {
        const cl = byId.get(pp.clusterId);
        if (!cl) continue;
        if (!pp.knocked && Math.abs(pp.pos.x) < 1e-5 && Math.abs(pp.pos.y) < 1e-5 && Math.abs(pp.pos.z) < 1e-5) {
          for (const o of cl.objs) {
            o.motionActive = false;
            o.motionMat.identity();
          }
          continue;
        }
        const c = cl.center;
        _Euler.set(pp.rot.x, pp.rot.y, pp.rot.z, 'XYZ');
        _R1.makeRotationFromEuler(_Euler);
        _T1.makeTranslation(-c.x, -c.y, -c.z);
        _T2.makeTranslation(c.x + pp.pos.x, c.y + pp.pos.y, c.z + pp.pos.z);
        _M.copy(_T2).multiply(_R1).multiply(_T1);
        for (const o of cl.objs) {
          o.motionActive = true;
          o.motionMat.copy(_M);
        }
      }
    }

    // 5. 机关由经过行程检查的独立待机动作控制，避免任意叠加到其它姿态。
    applyLightPulse(frame.lightPulse);
    if (frame.vfxCommands?.length) vfx.emit(frame.vfxCommands);

    composeAll();
    onDirty();
  }

  function applyReturningFrame(alpha) {
    if (!modelScene) return;
    if (!returnSnapshots) {
      returnSnapshots = new Map();
      for (const o of modelScene.S.objs) {
        if (!o.motionActive) continue;
        const pos = new THREE.Vector3();
        const quat = new THREE.Quaternion();
        const scale = new THREE.Vector3();
        o.motionMat.decompose(pos, quat, scale);
        returnSnapshots.set(o, { pos, quat, scale });
      }
    }
    for (const [o, snap] of returnSnapshots.entries()) {
      _Pos.lerpVectors(_IdPos, snap.pos, alpha);
      _Quat.copy(_IdQuat).slerp(snap.quat, alpha);
      _Scale.lerpVectors(_IdScale, snap.scale, alpha);
      o.motionActive = true;
      o.motionMat.compose(_Pos, _Quat, _Scale);
    }
    restoreLights();
    cue?.returning(alpha);
    composeAll();
    onDirty();
  }

  function configureFromClassification(cls) {
    classification = cls;
    const spec = getChoreographySpec(cls);
    director.configure({
      archetype: cls.archetype,
      entranceDuration: spec.entranceDuration,
      idleDuration: spec.idleDuration,
      entranceBt: spec.entranceBt,
      idleBt: spec.idleBt,
      bulletTimeEnabled: cls.bulletTimeEnabled,
    });
    runner = createChoreographyRunner(cls);
  }

  function rebuild(nextModelScene, cat) {
    modelScene = nextModelScene;
    vfx.clear();
    restoreLights();
    restoreMechs();
    returnSnapshots = null;
    wheelAngle = 0;
    lastKnockedProp = false;
    restYawOffset = 0;
    minifigRigs = [];

    chooseCue = null;
    const objs = modelScene ? modelScene.S.objs.slice() : [];
    const model = modelScene?.S?.model || null;
    if (!modelScene || !model || !objs.length) {
      configureFromClassification(classifyShowcaseModel({ objs: [], model: null, catalog: cat }));
      director.stop({ immediate: true, nowMs: performance.now() });
      return;
    }

    const boxes = new Map();
    for (const o of objs) {
      o.motionActive = false;
      o.motionMat.identity();
      o.group.scale.setScalar(1);
      const b = new THREE.Box3().copy(o.localBox).applyMatrix4(modelScene.compose(o, _M, true, false));
      boxes.set(o, b);
    }

    const cls = classifyShowcaseModel({ objs, boxes, model, catalog: cat });
    configureFromClassification(cls);
    chooseCue = createIdleCues(modelScene, cat, cls);

    const fwdVec = new THREE.Vector3(cls.fwd.x, cls.fwd.y, cls.fwd.z);
    for (const mg of cls.minifigGroups) {
      const centerVec = new THREE.Vector3(mg.center.x, mg.center.y, mg.center.z);
      minifigRigs.push({
        legs: mg.legs,
        torso: mg.torso,
        head: mg.head,
        hat: mg.hat,
        canopyObjs: mg.canopyObjs,
        torsoC: boxCenterOf(boxes, mg.torso, centerVec),
        headC: boxCenterOf(boxes, mg.head, centerVec),
        hatC: boxCenterOf(boxes, mg.hat, centerVec),
        canopyHinge: canopyHingeOf(boxes, mg.canopyObjs, fwdVec, centerVec),
      });
    }
    director.stop({ immediate: true, nowMs: performance.now() });
  }

  function readBasis() {
    const raw = typeof getCameraBasis === 'function' ? getCameraBasis() : null;
    if (raw && raw.toUser && raw.screenRight) return raw;
    if (!classification) return { toUser: { x: 0, y: 0, z: 1 }, screenRight: { x: 1, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 } };
    const toUser = { ...classification.fwd };
    const screenRight = {
      x: _Up.y * toUser.z - _Up.z * toUser.y,
      y: 0,
      z: _Up.x * toUser.y - _Up.y * toUser.x,
    };
    return { toUser, screenRight, up: { x: 0, y: 1, z: 0 } };
  }

  function startRun(kind, opts = {}) {
    if (!classification) return false;
    let activeCls = classification;
    if (opts.forceArchetype && opts.forceArchetype !== classification.archetype) {
      activeCls = { ...classification, archetype: opts.forceArchetype };
      configureFromClassification(activeCls);
    }
    if (activeCls.archetype === 'none') return false;
    if (kind === 'entrance' && activeCls.archetype === 'vehicle' && typeof onAlignFrontView === 'function') {
      onAlignFrontView(activeCls.frontAz);
    }
    restoreMechs();
    if (kind === 'idle_cue') cue = chooseCue?.({...opts,restYaw:restYawOffset});
    const spec=getChoreographySpec(activeCls);
    director.configure({ ...spec, archetype:activeCls.archetype, bulletTimeEnabled:activeCls.bulletTimeEnabled,
      ...(cue ? {idleDuration:cue.duration,idleBt:null} : {}) });
    vfx.clear();
    returnSnapshots = null;
    wheelAngle = 0;
    lastRunKind = kind;
    lastKnockedProp = false;
    runner.beginRun({
      kind,
      basis: readBasis(),
      forceKnockProp: opts.forceKnockProp ?? null,
    });
    const ok = kind === 'idle_cue' ? director.playIdleCue(opts) : director.playEntrance(opts);
    if (ok) {
      const firstFrame = cue ? cue.frame(0) : runner.evaluate({ kind, simT: 0, simDt: 0, btIntensity: 0 });
      applyChoreographyFrame(firstFrame);
    }
    onDirty();
    return ok;
  }

  function playEntrance(opts = {}) { return startRun('entrance', opts); }
  function playIdleCue(opts = {}) { return startRun('idle_cue', opts); }
  function replay(opts = {}) { return startRun('entrance', opts); }
  function start(opts = {}) { return startRun('entrance', opts); }

  function interrupt() {
    director.interrupt();
    onDirty();
  }

  function stop({ immediate = false } = {}) {
    director.stop({ immediate, nowMs: performance.now() });
    if (immediate) {
      vfx.clear();
      resetPartTransforms({ keepRestYaw: false });
    }
    onDirty();
    return false;
  }

  function toggle() {
    const st = director.getState();
    return st.running ? stop({ immediate: false }) : replay();
  }

  function setMuted(flag) {
    director.setMuted(flag);
    onDirty();
    return director.getState().muted;
  }

  function markActivity(nowMs = performance.now()) {
    director.markActivity(nowMs);
  }

  function shouldTriggerIdle(nowMs = performance.now(), canAutoPlay = true) {
    return director.shouldTriggerIdle(nowMs, canAutoPlay && !modelScene?.S?.mechs?.some(mm=>mm.cur!==mm.target));
  }

  function update(dt, { reduceMotion = false, nowMs = performance.now() } = {}) {
    const res = director.step(dt, { reduceMotion, nowMs });
    if (reduceMotion) {
      if (cue || returnSnapshots || vfx.getActiveCount() > 0 || restYawOffset !== 0 || modelScene?.S?.objs?.some(o=>o.motionActive)) {
        vfx.clear();
        resetPartTransforms({ keepRestYaw: false });
        return true;
      }
      return false;
    }

    if (res.phase === 'entrance' || res.phase === 'idle_cue') {
      const frame = cue ? cue.frame(res.simT) : runner.evaluate({
        kind: res.phase,
        simT: res.simT,
        simDt: res.simDt,
        btIntensity: res.btIntensity,
      });
      applyChoreographyFrame(frame);
      vfx.update(res.simDt);
      return true;
    }

    if (res.phase === 'returning') {
      applyReturningFrame(res.returnAlpha);
      vfx.update(res.realDt);
      return true;
    }

    if (res.finished) {
      if (returnSnapshots || res.returnAlpha === 0 && cue && res.simT < cue.duration) {
        // Finished smooth returning after interrupt -> full clean reset
        resetPartTransforms({ keepRestYaw: false });
      } else {
        // Natural run completion: evaluate exact terminal pose so wheels, roof, minifig & fallen cones
        // stay seamlessly at their exact final parked state without any 1-frame teleport/flash!
        const spec = getChoreographySpec(classification);
        const endKind = lastRunKind || 'entrance';
        const endT = endKind === 'idle_cue' ? spec.idleDuration : spec.entranceDuration;
        const finalFrame = cue ? cue.frame(cue.duration) : runner.evaluate({ kind: endKind, simT: endT, simDt: 0, btIntensity: 0 });
        applyChoreographyFrame(finalFrame);
        dimLightsInPlace();
        restoreMechs();
      }
    }

    if (vfx.getActiveCount() > 0) {
      const alive = vfx.update(Math.min(0.05, Math.max(0, dt)));
      if (alive || vfx.getActiveCount() === 0) onDirty();
      return true;
    }
    return Boolean(res.changed);
  }

  function getState() {
    const ds = director.getState();
    const vfxStats = vfx.getPoolStats();
    return {
      active: ds.active,
      running: ds.running,
      phase: ds.phase,
      stage: cue?.label || '',
      mode: ds.archetype,
      archetype: ds.archetype,
      muted: ds.muted,
      simT: ds.simT,
      timeScale: ds.timeScale,
      btIntensity: ds.btIntensity,
      bulletTimeActive: ds.bulletTimeActive,
      wheelGroups: classification?.wheelGroups?.length || 0,
      props: classification?.propClusters?.length || 0,
      hasMinifig: (classification?.minifigGroups?.length || 0) > 0,
      knockedProp: lastKnockedProp,
      activeParticles: vfxStats.activeParticles,
      activeTrails: vfxStats.activeTrails,
    };
  }

  function dispose() {
    stop({ immediate: true });
    vfx.dispose();
  }

  return {
    vfxGroup: vfx.group,
    rebuild,
    update,
    playEntrance,
    release: () => { if (cue) { cue.release(); interrupt(); } },
    playIdleCue,
    replay,
    interrupt,
    start,
    stop,
    toggle,
    setMuted,
    markActivity,
    shouldTriggerIdle,
    getState,
    dispose,
  };
}
