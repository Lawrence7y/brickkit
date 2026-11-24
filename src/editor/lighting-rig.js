// 实时三点摄影棚光源、真实投影（PCFSoftShadowMap）与物理平滑球面运镜轨道。
import * as THREE from 'three';

export const LIGHT_PRESETS = Object.freeze({
  daylight: Object.freeze({
    id: 'daylight',
    label: '窗边日光',
    keyColor: 0xfff4e0,
    keyIntensity: 2.25,
    azimuth: 52,
    elevation: 36,
    fillColor: 0xdbe7f6,
    fillIntensity: 0.48,
    rimColor: 0xfff8ec,
    rimIntensity: 0.65,
    hemiSky: 0xf8faff,
    hemiGround: 0xe5dbc8,
    hemiIntensity: 0.55,
    shadowOpacity: 0.28,
    shadowTint: 0x2b241b,
    exposure: 1.03,
    envIntensity: 0.72,
  }),
  studio: Object.freeze({
    id: 'studio',
    label: '柔光棚拍',
    keyColor: 0xffffff,
    keyIntensity: 1.85,
    azimuth: 328,
    elevation: 60,
    fillColor: 0xeef2f7,
    fillIntensity: 0.68,
    rimColor: 0xffffff,
    rimIntensity: 0.50,
    hemiSky: 0xffffff,
    hemiGround: 0xe8e4dc,
    hemiIntensity: 0.65,
    shadowOpacity: 0.18,
    shadowTint: 0x242320,
    exposure: 1.04,
    envIntensity: 0.78,
  }),
  golden: Object.freeze({
    id: 'golden',
    label: '午后暖阳',
    keyColor: 0xffe0b5,
    keyIntensity: 2.45,
    azimuth: 112,
    elevation: 24,
    fillColor: 0xc9dcf5,
    fillIntensity: 0.42,
    rimColor: 0xfff0d4,
    rimIntensity: 0.72,
    hemiSky: 0xf2f5ff,
    hemiGround: 0xdfccb2,
    hemiIntensity: 0.48,
    shadowOpacity: 0.30,
    shadowTint: 0x332417,
    exposure: 1.00,
    envIntensity: 0.68,
  }),
  gallery: Object.freeze({
    id: 'gallery',
    label: '展柜聚光',
    keyColor: 0xfff9f0,
    keyIntensity: 2.60,
    azimuth: 198,
    elevation: 68,
    fillColor: 0xd6dfeb,
    fillIntensity: 0.28,
    rimColor: 0xfff6e5,
    rimIntensity: 0.85,
    hemiSky: 0xeaeef5,
    hemiGround: 0xd5cdc0,
    hemiIntensity: 0.36,
    shadowOpacity: 0.34,
    shadowTint: 0x1d1a16,
    exposure: 1.02,
    envIntensity: 0.64,
  }),
});

function normAzimuth(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 52;
  return ((n % 360) + 360) % 360;
}

function shortestAzDelta(fromDeg, toDeg) {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

function clampElevation(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 36;
  return Math.max(10, Math.min(85, n));
}

function clampIntensityScale(scale) {
  const n = Number(scale);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0.4, Math.min(1.8, n));
}

function dirFromAngles(azDeg, elDeg, out = new THREE.Vector3()) {
  const az = (azDeg * Math.PI) / 180;
  const el = (elDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  return out.set(
    Math.sin(az) * cosEl,
    Math.sin(el),
    Math.cos(az) * cosEl,
  ).normalize();
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function makeLightSnapshot(preset, az, el, scale) {
  return {
    azimuth: normAzimuth(az),
    elevation: clampElevation(el),
    intensityScale: clampIntensityScale(scale),
    keyColor: new THREE.Color(preset.keyColor),
    keyIntensity: preset.keyIntensity,
    fillColor: new THREE.Color(preset.fillColor),
    fillIntensity: preset.fillIntensity,
    rimColor: new THREE.Color(preset.rimColor),
    rimIntensity: preset.rimIntensity,
    hemiSky: new THREE.Color(preset.hemiSky),
    hemiGround: new THREE.Color(preset.hemiGround),
    hemiIntensity: preset.hemiIntensity,
    shadowOpacity: preset.shadowOpacity,
    shadowTint: new THREE.Color(preset.shadowTint),
    exposure: preset.exposure,
    envIntensity: preset.envIntensity,
  };
}

function copyLightSnapshot(dst, src) {
  dst.azimuth = src.azimuth;
  dst.elevation = src.elevation;
  dst.intensityScale = src.intensityScale;
  dst.keyColor.copy(src.keyColor);
  dst.keyIntensity = src.keyIntensity;
  dst.fillColor.copy(src.fillColor);
  dst.fillIntensity = src.fillIntensity;
  dst.rimColor.copy(src.rimColor);
  dst.rimIntensity = src.rimIntensity;
  dst.hemiSky.copy(src.hemiSky);
  dst.hemiGround.copy(src.hemiGround);
  dst.hemiIntensity = src.hemiIntensity;
  dst.shadowOpacity = src.shadowOpacity;
  dst.shadowTint.copy(src.shadowTint);
  dst.exposure = src.exposure;
  dst.envIntensity = src.envIntensity;
}

export function createLightingRig({ scene, renderer, shot = false, onDirty = () => {}, onUpdate = null }) {
  const initPreset = LIGHT_PRESETS.daylight;
  const state = {
    preset: 'daylight',
    shadows: !shot,
    indicator: false,
    shot: Boolean(shot),
    center: new THREE.Vector3(0, 1.5, 0),
    radius: 6,
  };

  const cur = makeLightSnapshot(initPreset, initPreset.azimuth, initPreset.elevation, 1.0);
  const start = makeLightSnapshot(initPreset, initPreset.azimuth, initPreset.elevation, 1.0);
  const target = makeLightSnapshot(initPreset, initPreset.azimuth, initPreset.elevation, 1.0);

  // 预设球面运镜动画状态（1.15s 三次缓动）
  const anim = { active: false, t: 1, duration: 1.15, damping: false };

  if (renderer) {
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = shot ? 1.0 : initPreset.exposure;
    if (!shot) {
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    }
  }

  // 三点布光 + 半球天光
  const hemiLight = new THREE.HemisphereLight(0xffffff, 0xd9d9de, shot ? 0.65 : initPreset.hemiIntensity);
  const keyLight = new THREE.DirectionalLight(0xffffff, shot ? 1.25 : initPreset.keyIntensity);
  const fillLight = new THREE.DirectionalLight(0xffffff, shot ? 0 : initPreset.fillIntensity);
  const rimLight = new THREE.DirectionalLight(0xffffff, shot ? 0 : initPreset.rimIntensity);

  keyLight.position.set(-6, 14, 10);
  fillLight.position.set(7, 6, -9);
  rimLight.position.set(-4, 10, -10);

  keyLight.castShadow = !shot;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.bias = -0.00035;
  keyLight.shadow.normalBias = 0.035;
  keyLight.shadow.radius = 2.6;

  scene.add(hemiLight);
  scene.add(keyLight);
  scene.add(keyLight.target);
  scene.add(fillLight);
  scene.add(fillLight.target);
  scene.add(rimLight);
  scene.add(rimLight.target);

  // 真实地面接收阴影层（纯 ShadowMaterial，纸张与网格透出）
  const shadowMat = new THREE.ShadowMaterial({
    color: initPreset.shadowTint,
    opacity: initPreset.shadowOpacity,
    transparent: true,
    depthWrite: false,
  });
  const shadowCatcher = new THREE.Mesh(
    new THREE.PlaneGeometry(360, 360).rotateX(-Math.PI / 2),
    shadowMat,
  );
  shadowCatcher.position.y = -0.004;
  shadowCatcher.receiveShadow = true;
  shadowCatcher.renderOrder = 0;
  shadowCatcher.raycast = () => {};
  shadowCatcher.visible = !shot;
  scene.add(shadowCatcher);

  // 保留空组兼容旧引用，但始终隐藏（镜头外光源，不显示「大太阳」）
  const indicatorGroup = new THREE.Group();
  indicatorGroup.visible = false;
  scene.add(indicatorGroup);

  const _keyDir = new THREE.Vector3();
  const _fillDir = new THREE.Vector3();
  const _rimDir = new THREE.Vector3();
  const _boxCenter = new THREE.Vector3();
  const _boxSize = new THREE.Vector3();

  function syncPositionsAndShadowCam() {
    indicatorGroup.visible = false;
    if (state.shot) {
      keyLight.position.set(-6, 14, 10);
      keyLight.target.position.set(0, 0, 0);
      keyLight.target.updateMatrixWorld();
      fillLight.position.set(7, 6, -9);
      shadowCatcher.visible = false;
      return;
    }

    const r = Math.max(2.5, state.radius);
    const keyDist = Math.max(12, r * 2.8 + 6);
    const fillDist = Math.max(10, r * 2.4 + 5);

    dirFromAngles(cur.azimuth, cur.elevation, _keyDir);
    dirFromAngles(cur.azimuth - 125, Math.max(18, cur.elevation * 0.55), _fillDir);
    dirFromAngles(cur.azimuth + 172, Math.min(72, cur.elevation * 0.8 + 12), _rimDir);

    keyLight.position.copy(state.center).addScaledVector(_keyDir, keyDist);
    keyLight.target.position.copy(state.center);
    keyLight.target.updateMatrixWorld();

    fillLight.position.copy(state.center).addScaledVector(_fillDir, fillDist);
    fillLight.target.position.copy(state.center);
    fillLight.target.updateMatrixWorld();

    rimLight.position.copy(state.center).addScaledVector(_rimDir, fillDist);
    rimLight.target.position.copy(state.center);
    rimLight.target.updateMatrixWorld();

    const halfSpan = Math.max(3.5, r * 1.45 + 2.5);
    const cam = keyLight.shadow.camera;
    cam.left = -halfSpan;
    cam.right = halfSpan;
    cam.top = halfSpan;
    cam.bottom = -halfSpan;
    cam.near = Math.max(0.5, keyDist - halfSpan * 2.2);
    cam.far = keyDist + halfSpan * 2.2;
    cam.updateProjectionMatrix();
    keyLight.shadow.needsUpdate = true;

    shadowCatcher.visible = Boolean(state.shadows && !state.shot);
  }

  function applyLightingValues() {
    if (state.shot) {
      hemiLight.color.setHex(0xffffff);
      hemiLight.groundColor.setHex(0xd9d9de);
      hemiLight.intensity = 0.65;
      keyLight.color.setHex(0xffffff);
      keyLight.intensity = 1.25;
      keyLight.castShadow = false;
      fillLight.color.setHex(0xffffff);
      fillLight.intensity = 0;
      rimLight.intensity = 0;
      if (renderer) {
        renderer.shadowMap.enabled = false;
        renderer.toneMappingExposure = 1.0;
      }
      syncPositionsAndShadowCam();
      onDirty();
      return;
    }

    const s = cur.intensityScale;
    hemiLight.color.copy(cur.hemiSky);
    hemiLight.groundColor.copy(cur.hemiGround);
    hemiLight.intensity = cur.hemiIntensity * (0.65 + 0.35 * s);

    keyLight.color.copy(cur.keyColor);
    keyLight.intensity = cur.keyIntensity * s;
    keyLight.castShadow = Boolean(state.shadows);

    fillLight.color.copy(cur.fillColor);
    fillLight.intensity = cur.fillIntensity * (0.7 + 0.3 * s);

    rimLight.color.copy(cur.rimColor);
    rimLight.intensity = cur.rimIntensity * s;

    shadowMat.color.copy(cur.shadowTint);
    shadowMat.opacity = state.shadows ? cur.shadowOpacity : 0;

    if (renderer) {
      renderer.shadowMap.enabled = Boolean(state.shadows);
      renderer.toneMappingExposure = cur.exposure;
    }
    if (scene.environment) {
      scene.environmentIntensity = cur.envIntensity * (0.75 + 0.25 * s);
    }

    syncPositionsAndShadowCam();
    onDirty();
  }

  function applyPreset(presetId, { keepAngles = false, immediate = false } = {}) {
    const p = LIGHT_PRESETS[presetId] || LIGHT_PRESETS.daylight;
    state.preset = p.id;
    const nextAz = keepAngles ? target.azimuth : p.azimuth;
    const nextEl = keepAngles ? target.elevation : p.elevation;
    const nextScale = keepAngles ? target.intensityScale : 1.0;
    const nextSnap = makeLightSnapshot(p, nextAz, nextEl, nextScale);
    copyLightSnapshot(target, nextSnap);

    if (immediate || state.shot) {
      copyLightSnapshot(cur, target);
      anim.active = false;
      anim.damping = false;
      anim.t = 1;
      applyLightingValues();
    } else {
      copyLightSnapshot(start, cur);
      anim.active = true;
      anim.damping = false;
      anim.t = 0;
      onDirty();
    }
    return getState();
  }

  function setParams(next = {}) {
    if (next.preset && LIGHT_PRESETS[next.preset]) {
      state.preset = next.preset;
      const p = LIGHT_PRESETS[next.preset];
      const snap = makeLightSnapshot(
        p,
        next.azimuth !== undefined ? next.azimuth : target.azimuth,
        next.elevation !== undefined ? next.elevation : target.elevation,
        next.intensity !== undefined ? next.intensity : target.intensityScale,
      );
      copyLightSnapshot(target, snap);
    } else {
      if (next.azimuth !== undefined) target.azimuth = normAzimuth(next.azimuth);
      if (next.elevation !== undefined) target.elevation = clampElevation(next.elevation);
      if (next.intensity !== undefined) target.intensityScale = clampIntensityScale(next.intensity);
    }
    if (next.shadows !== undefined) state.shadows = Boolean(next.shadows);
    // 灯位指示器永久保持关闭，不再在画面上出现大太阳
    state.indicator = false;

    if (next.immediate || state.shot) {
      copyLightSnapshot(cur, target);
      anim.active = false;
      anim.damping = false;
      anim.t = 1;
      applyLightingValues();
    } else {
      anim.active = false;
      anim.damping = true;
      onDirty();
    }
    return getState();
  }

  function update(dt, { reduceMotion = false } = {}) {
    if (state.shot) return false;
    if (!anim.active && !anim.damping) return false;

    if (reduceMotion) {
      copyLightSnapshot(cur, target);
      anim.active = false;
      anim.damping = false;
      anim.t = 1;
      applyLightingValues();
      onUpdate?.(getCurState());
      return true;
    }

    const lerpNum = (a, b, k) => a + (b - a) * k;
    let moved = false;

    if (anim.active) {
      anim.t = Math.min(1, anim.t + Math.max(0, dt) / anim.duration);
      const k = easeInOutCubic(anim.t);
      cur.azimuth = normAzimuth(start.azimuth + shortestAzDelta(start.azimuth, target.azimuth) * k);
      cur.elevation = lerpNum(start.elevation, target.elevation, k);
      cur.intensityScale = lerpNum(start.intensityScale, target.intensityScale, k);
      cur.keyColor.lerpColors(start.keyColor, target.keyColor, k);
      cur.keyIntensity = lerpNum(start.keyIntensity, target.keyIntensity, k);
      cur.fillColor.lerpColors(start.fillColor, target.fillColor, k);
      cur.fillIntensity = lerpNum(start.fillIntensity, target.fillIntensity, k);
      cur.rimColor.lerpColors(start.rimColor, target.rimColor, k);
      cur.rimIntensity = lerpNum(start.rimIntensity, target.rimIntensity, k);
      cur.hemiSky.lerpColors(start.hemiSky, target.hemiSky, k);
      cur.hemiGround.lerpColors(start.hemiGround, target.hemiGround, k);
      cur.hemiIntensity = lerpNum(start.hemiIntensity, target.hemiIntensity, k);
      cur.shadowOpacity = lerpNum(start.shadowOpacity, target.shadowOpacity, k);
      cur.shadowTint.lerpColors(start.shadowTint, target.shadowTint, k);
      cur.exposure = lerpNum(start.exposure, target.exposure, k);
      cur.envIntensity = lerpNum(start.envIntensity, target.envIntensity, k);
      if (anim.t >= 1) {
        copyLightSnapshot(cur, target);
        anim.active = false;
      }
      moved = true;
    } else if (anim.damping) {
      const k = 1 - Math.exp(-Math.max(0, dt) * 14);
      const dAz = shortestAzDelta(cur.azimuth, target.azimuth);
      const dEl = target.elevation - cur.elevation;
      const dInt = target.intensityScale - cur.intensityScale;
      if (Math.abs(dAz) < 0.08 && Math.abs(dEl) < 0.08 && Math.abs(dInt) < 0.002) {
        copyLightSnapshot(cur, target);
        anim.damping = false;
      } else {
        cur.azimuth = normAzimuth(cur.azimuth + dAz * k);
        cur.elevation += dEl * k;
        cur.intensityScale += dInt * k;
        cur.keyColor.lerp(target.keyColor, k);
        cur.keyIntensity = lerpNum(cur.keyIntensity, target.keyIntensity, k);
        cur.fillColor.lerp(target.fillColor, k);
        cur.fillIntensity = lerpNum(cur.fillIntensity, target.fillIntensity, k);
        cur.rimColor.lerp(target.rimColor, k);
        cur.rimIntensity = lerpNum(cur.rimIntensity, target.rimIntensity, k);
        cur.hemiSky.lerp(target.hemiSky, k);
        cur.hemiGround.lerp(target.hemiGround, k);
        cur.hemiIntensity = lerpNum(cur.hemiIntensity, target.hemiIntensity, k);
        cur.shadowOpacity = lerpNum(cur.shadowOpacity, target.shadowOpacity, k);
        cur.shadowTint.lerp(target.shadowTint, k);
        cur.exposure = lerpNum(cur.exposure, target.exposure, k);
        cur.envIntensity = lerpNum(cur.envIntensity, target.envIntensity, k);
      }
      moved = true;
    }

    if (moved) {
      applyLightingValues();
      onUpdate?.(getCurState());
    }
    return moved;
  }

  function setShowIndicator() {
    state.indicator = false;
    indicatorGroup.visible = false;
    return false;
  }

  function setShotMode(isShot) {
    state.shot = Boolean(isShot);
    anim.active = false;
    anim.damping = false;
    applyLightingValues();
  }

  function fitToBox(box) {
    if (!box || box.isEmpty?.()) return;
    box.getCenter(_boxCenter);
    box.getSize(_boxSize);
    state.center.copy(_boxCenter);
    state.radius = Math.max(2.0, _boxSize.length() * 0.5);
    syncPositionsAndShadowCam();
    onDirty();
  }

  function applyEnvironment(envTex) {
    if (state.shot) return;
    scene.environment = envTex || null;
    if (envTex) {
      scene.environmentIntensity = cur.envIntensity * (0.75 + 0.25 * cur.intensityScale);
    }
    onDirty();
  }

  function getCurState() {
    return {
      preset: state.preset,
      azimuth: Math.round(normAzimuth(cur.azimuth)),
      elevation: Math.round(cur.elevation),
      intensity: Math.round(cur.intensityScale * 100) / 100,
      shadows: state.shadows,
      indicator: false,
      animating: anim.active || anim.damping,
    };
  }

  function getState() {
    return {
      preset: state.preset,
      azimuth: Math.round(normAzimuth(target.azimuth)),
      elevation: Math.round(target.elevation),
      intensity: Math.round(target.intensityScale * 100) / 100,
      shadows: state.shadows,
      indicator: false,
      animating: anim.active || anim.damping,
    };
  }

  function dispose() {
    scene.remove(hemiLight, keyLight, keyLight.target, fillLight, fillLight.target, rimLight, rimLight.target, shadowCatcher, indicatorGroup);
    shadowCatcher.geometry.dispose();
    shadowMat.dispose();
  }

  if (!shot) applyPreset('daylight', { immediate: true });

  return {
    hemi: hemiLight,
    key: keyLight,
    fill: fillLight,
    rim: rimLight,
    shadowCatcher,
    indicatorGroup,
    applyPreset,
    setParams,
    update,
    setShowIndicator,
    setShotMode,
    fitToBox,
    applyEnvironment,
    getState,
    getCurState,
    dispose,
  };
}
