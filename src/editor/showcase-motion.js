// 展示态动态演示：车型自动识别、轮毂/轮胎共轴真实滚动、车身微悬架起伏、路边道具相对后移、
// 地面网格同步滚动，以及贴合车身轮廓的空气动力学流体风线。
import * as THREE from 'three';

const WHEEL_EXCLUDE_RE = /(steering|mudguard|fender|arch|wheel\s*pin|axle|holder|bracket|方向盘|轮拱|轮眉|轮轴|挡泥板)/i;
const WHEEL_RE = /(\btyre\b|\btire\b|\bwheel\s*rim\b|\bwheel\s*hub\b|\bwheel\s+\d|轮胎|轮毂|轮辋)/i;
const WHEEL_PART_IDS = new Set([
  '11208', '11209', '6014', '6015', '56902', '42610', '30391', '30285',
  '50945', '50951', '55981', '55982', '44309', '58090', '92402', '87697',
]);

function frontVector(frontTag) {
  switch (String(frontTag || '-x').trim().toLowerCase()) {
    case '+x': return new THREE.Vector3(1, 0, 0);
    case '-x': return new THREE.Vector3(-1, 0, 0);
    case '+z': return new THREE.Vector3(0, 0, 1);
    case '-z': return new THREE.Vector3(0, 0, -1);
    default: return new THREE.Vector3(-1, 0, 0);
  }
}

function isWheelPart(o, cat) {
  if (WHEEL_PART_IDS.has(String(o.p.part))) return true;
  const def = o.def || cat?.parts?.[o.p.part];
  const label = `${o.p.id || ''} ${o.p.part || ''} ${def?.name || ''} ${def?.zh || ''}`;
  if (WHEEL_EXCLUDE_RE.test(label)) return false;
  return WHEEL_RE.test(label);
}

function makeWindShaderMaterial({ colorA = 0x6289ac, colorB = 0xffffff, phase = 0, baseAlpha = 0.48 } = {}) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: 0 },
      uPhase: { value: phase },
      uBaseAlpha: { value: baseAlpha },
      uColorA: { value: new THREE.Color(colorA) },
      uColorB: { value: new THREE.Color(colorB) },
    },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform float uTime;
      uniform float uOpacity;
      uniform float uPhase;
      uniform float uBaseAlpha;
      uniform vec3 uColorA;
      uniform vec3 uColorB;
      varying vec2 vUv;

      void main() {
        if (uOpacity <= 0.002) discard;
        // 沿流线从车头向车尾流动的柔顺流体波段
        float endMask = smoothstep(0.0, 0.16, vUv.x) * (1.0 - smoothstep(0.76, 1.0, vUv.x));
        float flow1 = fract(vUv.x * 2.1 - uTime * 1.45 + uPhase);
        float streak1 = smoothstep(0.05, 0.34, flow1) * (1.0 - smoothstep(0.45, 0.88, flow1));
        float flow2 = fract(vUv.x * 3.4 - uTime * 2.05 + uPhase * 1.7 + 0.37);
        float streak2 = smoothstep(0.15, 0.42, flow2) * (1.0 - smoothstep(0.50, 0.85, flow2));
        float intensity = clamp(0.14 + streak1 * 0.72 + streak2 * 0.38, 0.0, 1.0);
        float radial = 1.0 - abs(vUv.y - 0.5) * 2.0;
        radial = smoothstep(0.0, 0.75, radial);
        float a = endMask * intensity * radial * uBaseAlpha * uOpacity;
        if (a <= 0.004) discard;
        vec3 col = mix(uColorA, uColorB, streak1 * 0.65);
        gl_FragColor = vec4(col, a);
      }
    `,
  });
}

export function createShowcaseMotion({ root, triGrid, onDirty = () => {} }) {
  const windGroup = new THREE.Group();
  windGroup.name = 'bk-showcase-wind';
  windGroup.visible = false;
  root.add(windGroup);

  const state = {
    active: false,
    wantActive: false,
    mode: 'none',       // 'drive' | 'turntable' | 'none'
    speedFactor: 0,     // 0..1
    elapsed: 0,
    roadDist: 0,
    wheelAngle: 0,
    fwd: new THREE.Vector3(-1, 0, 0),
    right: new THREE.Vector3(0, 0, 1),
    axleAxis: new THREE.Vector3(0, 0, 1),
    wheelGroups: [],    // [{ objs, center: Vector3, radius: number }]
    bodyObjs: [],
    propObjs: [],
    allObjs: [],
    bodyBox: new THREE.Box3(),
    bodyCenter: new THREE.Vector3(),
    wheelRadius: 0.75,
    windStreams: [],    // [{ mesh, mat }]
    modelScene: null,
  };

  const _M = new THREE.Matrix4();
  const _B = new THREE.Box3();
  const _T1 = new THREE.Matrix4();
  const _T2 = new THREE.Matrix4();
  const _R = new THREE.Matrix4();
  const _Euler = new THREE.Euler();
  const _V = new THREE.Vector3();

  function clearWind() {
    for (const s of state.windStreams) {
      windGroup.remove(s.mesh);
      s.mesh.geometry?.dispose?.();
      s.mat?.dispose?.();
    }
    state.windStreams = [];
    windGroup.visible = false;
  }

  function buildWindStreams() {
    clearWind();
    if (state.mode !== 'drive' || state.bodyBox.isEmpty()) return;

    const fwd = state.fwd;
    const right = state.right;
    const up = new THREE.Vector3(0, 1, 0);
    const min = state.bodyBox.min;
    const max = state.bodyBox.max;
    const c = state.bodyCenter;

    // 计算车身在 (fwd, right, up) 坐标轴下的包络范围
    const corners = [];
    for (let i = 0; i < 8; i++) {
      corners.push(new THREE.Vector3(
        i & 1 ? max.x : min.x,
        i & 2 ? max.y : min.y,
        i & 4 ? max.z : min.z,
      ).sub(c));
    }
    let fMin = Infinity, fMax = -Infinity, rMin = Infinity, rMax = -Infinity;
    for (const v of corners) {
      const pf = v.dot(fwd);
      const pr = v.dot(right);
      fMin = Math.min(fMin, pf);
      fMax = Math.max(fMax, pf);
      rMin = Math.min(rMin, pr);
      rMax = Math.max(rMax, pr);
    }
    const halfW = Math.max(1.2, (rMax - rMin) * 0.5);
    const yFloor = min.y;
    const h = Math.max(1.8, max.y - yFloor);

    const pt = (fCoord, rCoord, yCoord) => c.clone()
      .addScaledVector(fwd, fCoord)
      .addScaledVector(right, rCoord)
      .setY(yCoord);

    const addStream = (points, radius, opts) => {
      const curve = new THREE.CatmullRomCurve3(points, false, 'catmullrom', 0.45);
      const geo = new THREE.TubeGeometry(curve, 52, radius, 6, false);
      const mat = makeWindShaderMaterial(opts);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.raycast = () => {};
      mesh.renderOrder = 2;
      windGroup.add(mesh);
      state.windStreams.push({ mesh, mat });
    };

    // 1. 四条掠过机盖、前挡风、车顶与尾翼的顶部流线（顺着 -fwd 流动：points 从前到后）
    const roofSpecs = [
      { rFrac: -0.64, phase: 0.08, lift: 0.06 },
      { rFrac: -0.22, phase: 0.42, lift: 0.14 },
      { rFrac: 0.22, phase: 0.71, lift: 0.14 },
      { rFrac: 0.64, phase: 0.25, lift: 0.06 },
    ];
    for (const sp of roofSpecs) {
      const rOff = halfW * sp.rFrac;
      const arch = sp.lift;
      addStream([
        pt(fMax + 3.4, rOff, yFloor + h * 0.28),
        pt(fMax + 0.6, rOff * 0.96, yFloor + h * 0.46),
        pt(fMax * 0.35, rOff * 0.9, yFloor + h * (0.88 + arch)),
        pt(fMin * 0.28, rOff * 0.88, yFloor + h * (1.03 + arch)),
        pt(fMin - 0.5, rOff * 0.94, yFloor + h * (0.80 + arch * 0.5)),
        pt(fMin - 3.0, rOff * 1.05, yFloor + h * 0.58),
        pt(fMin - 5.8, rOff * 1.12, yFloor + h * 0.52),
      ], 0.044, { colorA: 0x4b78a3, colorB: 0xffffff, phase: sp.phase, baseAlpha: 0.62 });
    }

    // 2. 四条车身两侧翼子板与侧裙绕流线
    const flankSpecs = [
      { side: -1, yFrac: 0.26, rMul: 1.08, phase: 0.19 },
      { side: 1, yFrac: 0.26, rMul: 1.08, phase: 0.63 },
      { side: -1, yFrac: 0.58, rMul: 1.12, phase: 0.51 },
      { side: 1, yFrac: 0.58, rMul: 1.12, phase: 0.87 },
    ];
    for (const fl of flankSpecs) {
      const s = fl.side;
      const y = yFloor + h * fl.yFrac;
      addStream([
        pt(fMax + 2.8, s * halfW * 0.84, y),
        pt(fMax * 0.72, s * halfW * fl.rMul, y + 0.04),
        pt(0, s * halfW * (fl.rMul + 0.07), y + 0.08),
        pt(fMin * 0.75, s * halfW * fl.rMul, y + 0.04),
        pt(fMin - 2.4, s * halfW * 0.82, y + 0.14),
        pt(fMin - 5.2, s * halfW * 0.76, y + 0.18),
      ], 0.038, { colorA: 0x4b78a3, colorB: 0xfefcf8, phase: fl.phase, baseAlpha: 0.54 });
    }

    // 3. 四条贴地速度流线，增强贴地疾驰的流体速度感
    const groundSpecs = [
      { rMul: -1.32, y: yFloor + 0.12, phase: 0.11 },
      { rMul: 1.32, y: yFloor + 0.12, phase: 0.55 },
      { rMul: -1.62, y: yFloor + 0.22, phase: 0.34 },
      { rMul: 1.62, y: yFloor + 0.22, phase: 0.79 },
    ];
    for (const gs of groundSpecs) {
      addStream([
        pt(fMax + 4.2, halfW * gs.rMul, gs.y),
        pt(0, halfW * gs.rMul, gs.y),
        pt(fMin - 6.0, halfW * gs.rMul, gs.y),
      ], 0.028, { colorA: 0x5c82a8, colorB: 0xffffff, phase: gs.phase, baseAlpha: 0.44 });
    }
  }

  function resetPartTransforms() {
    for (const o of state.allObjs) {
      o.motionActive = false;
      o.motionMat.identity();
      o.group.visible = o.group.visible;
    }
    state.modelScene?.S?.objs?.forEach((o) => {
      if (!o) return;
      o.motionActive = false;
      o.motionMat?.identity?.();
      o.group.scale.setScalar(1);
    });
    triGrid?.setGroundScroll?.(0, 0);
    if (state.modelScene) {
      for (const o of state.modelScene.S.objs) {
        if (!o.group.visible) continue;
        state.modelScene.compose(o, o.group.matrix, false);
        o.group.matrixWorldNeedsUpdate = true;
      }
    }
    onDirty();
  }

  function rebuild(modelScene, cat) {
    state.modelScene = modelScene;
    clearWind();
    state.wheelGroups = [];
    state.bodyObjs = [];
    state.propObjs = [];
    state.allObjs = modelScene ? modelScene.S.objs.slice() : [];
    state.elapsed = 0;
    state.roadDist = 0;
    state.wheelAngle = 0;

    if (!modelScene || !modelScene.S.model || !state.allObjs.length) {
      state.mode = 'none';
      return;
    }

    const fwd = frontVector(modelScene.S.model.meta?.front);
    state.fwd.copy(fwd);
    state.axleAxis.set(0, 1, 0).cross(fwd).normalize();
    state.right.copy(fwd).cross(new THREE.Vector3(0, 1, 0)).normalize();

    // 计算每个零件在静息完整姿态下的包围盒（不含 root.position 居中位移）
    const boxes = new Map();
    const wheelCandidates = [];
    for (const o of state.allObjs) {
      o.motionActive = false;
      o.motionMat.identity();
      o.group.scale.setScalar(1);
      const b = new THREE.Box3().copy(o.localBox).applyMatrix4(modelScene.compose(o, _M, true, false));
      boxes.set(o, b);
      if (isWheelPart(o, cat)) wheelCandidates.push(o);
    }

    if (wheelCandidates.length >= 2) {
      state.mode = 'drive';

      // 按 XZ 距离将同一轮角的轮辋+轮胎合并，保证共轴同心转动无偏摆
      const visited = new Set();
      let radiusSum = 0;
      for (const w of wheelCandidates) {
        if (visited.has(w)) continue;
        visited.add(w);
        const bw = boxes.get(w);
        const cw = bw.getCenter(new THREE.Vector3());
        const grp = [w];
        const merged = bw.clone();
        for (const w2 of wheelCandidates) {
          if (visited.has(w2)) continue;
          const b2 = boxes.get(w2);
          const c2 = b2.getCenter(new THREE.Vector3());
          if (Math.hypot(cw.x - c2.x, cw.z - c2.z) < 1.35 && Math.abs(cw.y - c2.y) < 1.2) {
            visited.add(w2);
            grp.push(w2);
            merged.union(b2);
          }
        }
        const center = merged.getCenter(new THREE.Vector3());
        const size = merged.getSize(new THREE.Vector3());
        const rad = Math.max(0.4, size.y * 0.5);
        radiusSum += rad;
        state.wheelGroups.push({ objs: grp, center, radius: rad });
      }
      state.wheelRadius = radiusSum / Math.max(1, state.wheelGroups.length);

      // 连通分量：与轮组相连的属于车身；地面独立路障锥等归为路边道具
      const wheelSet = new Set(wheelCandidates);
      const adj = new Map(state.allObjs.map((o) => [o, []]));
      const tol = 0.32;
      for (let i = 0; i < state.allObjs.length; i++) {
        const a = state.allObjs[i];
        const ba = boxes.get(a).clone().expandByScalar(tol);
        for (let j = i + 1; j < state.allObjs.length; j++) {
          const b = state.allObjs[j];
          if (ba.intersectsBox(boxes.get(b))) {
            adj.get(a).push(b);
            adj.get(b).push(a);
          }
        }
      }

      const carReachable = new Set();
      const q = [...wheelCandidates];
      for (const w of q) carReachable.add(w);
      while (q.length) {
        const cur = q.shift();
        for (const nb of adj.get(cur) || []) {
          if (!carReachable.has(nb)) {
            carReachable.add(nb);
            q.push(nb);
          }
        }
      }

      state.bodyBox.makeEmpty();
      for (const o of state.allObjs) {
        if (wheelSet.has(o)) {
          state.bodyBox.union(boxes.get(o));
        } else if (carReachable.has(o)) {
          state.bodyObjs.push(o);
          state.bodyBox.union(boxes.get(o));
        } else {
          state.propObjs.push(o);
        }
      }
      if (state.bodyBox.isEmpty()) state.bodyBox.set(new THREE.Vector3(-2, -1, -2), new THREE.Vector3(2, 2, 2));
      state.bodyBox.getCenter(state.bodyCenter);

      buildWindStreams();
    } else {
      state.mode = 'turntable';
      state.bodyObjs = state.allObjs.slice();
      state.bodyBox.makeEmpty();
      for (const o of state.allObjs) state.bodyBox.union(boxes.get(o));
      state.bodyBox.getCenter(state.bodyCenter);
    }
  }

  function applyDrivingFrame() {
    const sf = state.speedFactor;
    if (sf <= 1e-4 && !state.wantActive) {
      resetPartTransforms();
      windGroup.visible = false;
      return false;
    }

    const t = state.elapsed;
    const fwd = state.fwd;
    const right = state.right;

    // 1. 轮胎与轮辋：贴地共轴顺向转动，确保无任何偏摆
    for (const wg of state.wheelGroups) {
      const c = wg.center;
      _T1.makeTranslation(-c.x, -c.y, -c.z);
      _R.makeRotationAxis(state.axleAxis, state.wheelAngle);
      _T2.makeTranslation(c.x, c.y, c.z);
      _M.copy(_T2).multiply(_R).multiply(_T1);
      for (const o of wg.objs) {
        o.motionActive = true;
        o.motionMat.copy(_M);
      }
    }

    // 2. 车身主体：柔和悬架微起伏 + 细微俯仰/侧倾，轮胎依然稳踩地面
    const bounceY = (Math.sin(t * 10.5) * 0.026 + Math.sin(t * 22.0) * 0.011) * sf;
    const pitch = Math.sin(t * 5.2) * 0.008 * sf;
    const roll = Math.sin(t * 3.7 + 0.8) * 0.0045 * sf;
    const c = state.bodyCenter;
    _Euler.set(
      state.axleAxis.x * pitch + fwd.x * roll,
      0,
      state.axleAxis.z * pitch + fwd.z * roll,
    );
    _R.makeRotationFromEuler(_Euler);
    _T1.makeTranslation(-c.x, -c.y, -c.z);
    _T2.makeTranslation(c.x, c.y + bounceY, c.z);
    _M.copy(_T2).multiply(_R).multiply(_T1);
    for (const o of state.bodyObjs) {
      o.motionActive = true;
      o.motionMat.copy(_M);
    }

    // 3. 路边道具（如锥桶）：沿行驶反方向后退，并在 32 格长走廊无缝循环
    if (state.propObjs.length) {
      const spanMin = -16;
      const spanLen = 32;
      // 如果正在减速收尾，让道具回到原地附近的平滑偏移；正常行驶时沿赛道循环掠过
      let shift = 0;
      let scale = 1;
      if (state.wantActive) {
        const raw = (-state.roadDist) % spanLen;
        shift = raw < spanMin ? raw + spanLen : raw;
        const edge = Math.min(Math.abs(shift - spanMin), Math.abs(shift - (spanMin + spanLen)));
        scale = Math.max(0.01, Math.min(1, edge / 2.4));
      } else {
        shift = 0;
        scale = 1;
      }
      _V.copy(fwd).multiplyScalar(shift);
      _M.makeTranslation(_V.x, _V.y, _V.z);
      for (const o of state.propObjs) {
        o.motionActive = true;
        o.motionMat.copy(_M);
        o.group.scale.setScalar(scale);
      }
    }

    // 4. 地面网格按车速与轮径精确同步后移（v = ω * R，零打滑）
    triGrid?.setGroundScroll?.(-fwd.x * state.roadDist, -fwd.z * state.roadDist);

    // 5. 流体风线着色器推进
    windGroup.visible = sf > 0.01;
    for (const s of state.windStreams) {
      s.mat.uniforms.uTime.value = t;
      s.mat.uniforms.uOpacity.value = sf;
    }

    // 应用矩阵到场景实体
    if (state.modelScene) {
      for (const o of state.modelScene.S.objs) {
        if (!o.group.visible) continue;
        state.modelScene.compose(o, o.group.matrix, false);
        o.group.matrixWorldNeedsUpdate = true;
      }
    }
    onDirty();
    return true;
  }

  function applyTurntableFrame() {
    const sf = state.speedFactor;
    if (sf <= 1e-4 && !state.wantActive) {
      resetPartTransforms();
      return false;
    }
    const c = state.bodyCenter;
    const yaw = state.elapsed * 0.28 * sf;
    const floatY = Math.sin(state.elapsed * 1.8) * 0.06 * sf;
    _T1.makeTranslation(-c.x, -c.y, -c.z);
    _R.makeRotationY(yaw);
    _T2.makeTranslation(c.x, c.y + floatY, c.z);
    _M.copy(_T2).multiply(_R).multiply(_T1);
    for (const o of state.bodyObjs) {
      o.motionActive = true;
      o.motionMat.copy(_M);
    }
    if (state.modelScene) {
      for (const o of state.modelScene.S.objs) {
        if (!o.group.visible) continue;
        state.modelScene.compose(o, o.group.matrix, false);
        o.group.matrixWorldNeedsUpdate = true;
      }
    }
    onDirty();
    return true;
  }

  function update(dt, { reduceMotion = false } = {}) {
    if (reduceMotion || state.mode === 'none') {
      if (state.active || state.speedFactor > 0) {
        state.active = false;
        state.wantActive = false;
        state.speedFactor = 0;
        clearWind();
        resetPartTransforms();
      }
      return false;
    }

    if (!state.wantActive && state.speedFactor <= 1e-4) {
      if (state.active) {
        state.active = false;
        resetPartTransforms();
        windGroup.visible = false;
      }
      return false;
    }

    const stepDt = Math.min(0.05, Math.max(0, dt));
    const targetSpeed = state.wantActive ? 1 : 0;
    const rate = state.wantActive ? 1.8 : 2.6;
    state.speedFactor += (targetSpeed - state.speedFactor) * (1 - Math.exp(-stepDt * rate));
    if (!state.wantActive && state.speedFactor < 0.012) {
      state.speedFactor = 0;
      state.active = false;
      state.roadDist = 0;
      state.wheelAngle = 0;
      resetPartTransforms();
      windGroup.visible = false;
      return true;
    }

    state.active = true;
    state.elapsed += stepDt;

    if (state.mode === 'drive') {
      const roadSpeed = 11.5 * state.speedFactor;
      const ds = roadSpeed * stepDt;
      state.roadDist += ds;
      state.wheelAngle += ds / Math.max(0.35, state.wheelRadius);
      return applyDrivingFrame();
    }
    return applyTurntableFrame();
  }

  function start() {
    if (state.mode === 'none') return false;
    state.wantActive = true;
    state.active = true;
    onDirty();
    return true;
  }

  function stop({ immediate = false } = {}) {
    state.wantActive = false;
    if (immediate) {
      state.speedFactor = 0;
      state.active = false;
      state.roadDist = 0;
      state.wheelAngle = 0;
      windGroup.visible = false;
      resetPartTransforms();
    }
    onDirty();
    return false;
  }

  function toggle() {
    return state.wantActive ? stop() : start();
  }

  function getState() {
    return {
      active: state.wantActive,
      running: state.active,
      mode: state.mode,
      speedFactor: Math.round(state.speedFactor * 100) / 100,
      wheelGroups: state.wheelGroups.length,
      props: state.propObjs.length,
      windStreams: state.windStreams.length,
    };
  }

  return {
    windGroup,
    rebuild,
    update,
    start,
    stop,
    toggle,
    getState,
  };
}
