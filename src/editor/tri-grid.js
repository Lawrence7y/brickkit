// 三向正交辅助格线（补充规范 §二）。
//
// 三个平面：XZ 地面（水平）、XY 背面、YZ 侧面。原点一致，只做**显示辅助**：
//   · 不创建实体、不进 BOM、不参与碰撞/连接（全部是 LineSegments，不加入 modelScene 的 objs）；
//   · 不得用不透明面挡模型——每层都是线，且地面用 depthWrite:false 的低透明度线；
//   · 两面竖墙随视角弱化：以相机方向与该面法线的夹角决定透明度，正对着视线的那面淡出，
//     避免「透过实体看见前方格线」。
//
// 配色（补充规范给的基准，实测后按明暗背景微调）：
//   细线  #AAB4C2  opacity 0.45
//   主线  每 5 格， #758399  opacity 0.65
//   原点轴 低饱和红 X / 绿 Y / 蓝 Z，带方向标识
//
// 格距沿用项目物理单位：水平 1 格 = 1 格宽 × 1 格深；垂直 1 片 = PLATE(0.4) 格高，
// 1 砖 = 3 片 = 1.2 格高；5 片高 = 2 格宽（5:2 定律）。
// 旧版曾写 BRICK_H = 5 * PLATE_H /「1 砖 = 5 片」——那是把 5:2 定律套错了对象，
// 属于向用户输出错误物理常识，已按乐高标准改正。**不为看起来方正而改物理比例**
//（这条写进注释，防止后人"修正"回 5 片）。

import * as THREE from 'three';

export const PLATE_H = 0.4;          // 1 片 = 0.4 格（3.2mm / 8.0mm）
export const PLATE_PER_BRICK = 3;    // 乐高标准：1 砖 = 3 片
export const BRICK_H = PLATE_PER_BRICK * PLATE_H;  // 1 砖 = 3 片 = 1.2 格
export const MAJOR_EVERY = 5;        // 主线间隔（格），与砖高无关：每 5 格一条主线

export const GRID_STYLE = Object.freeze({
  minor: { color: 0xaab4c2, opacity: 0.45 },
  major: { color: 0x758399, opacity: 0.65 },
  axis: {
    x: 0xc0453f,   // 低饱和红
    y: 0x1b9367,   // 低饱和绿
    z: 0x3769e8,   // 低饱和蓝
  },
});

/** 预设：浅 / 标准 / 深（默认标准，比旧的浅线更清晰）。 */
export const GRID_PRESETS = Object.freeze({
  light: { minor: { color: 0xc3cbd6, opacity: 0.5 }, major: { color: 0x8e9aad, opacity: 0.7 } },
  standard: { minor: GRID_STYLE.minor, major: GRID_STYLE.major },
  dark: { minor: { color: 0x8f9aab, opacity: 0.55 }, major: { color: 0x5b6879, opacity: 0.75 } },
});

/**
 * 暖白舞台专用的网格配色（UI v3 §6）。
 *
 * 为什么要单独一组：旧配色是冷灰蓝（0xaab4c2 等），在暖白底 #FAF8F2 上偏冷、偏脏，
 * 而且细线与主线对比不足。这组是暖中性灰，细线更低对比、主线稍深，原点轴用低饱和
 * 红/绿/蓝但降饱和以贴合暖色底。
 */
export const GRID_PRESETS_WARM = Object.freeze({
  light: { minor: { color: 0xCFC8B8, opacity: 0.55 }, major: { color: 0xA69C88, opacity: 0.7 } },
  standard: { minor: { color: 0xC4BCAA, opacity: 0.5 }, major: { color: 0x9A907B, opacity: 0.62 } },
  dark: { minor: { color: 0xA89E8B, opacity: 0.5 }, major: { color: 0x7D7461, opacity: 0.66 } },
});

/**
 * 视野自适应 + 距离淡出的网格材质（UI v3 §2「网格自然延伸到屏幕边缘，远处淡出」）。
 *
 * 为什么不能只靠 `half=20` 的固定线段范围：相机拉远或屏幕变宽后，
 * 网格边缘会落在视口内部，露出「中央一块网格 + 外围空白」的硬切边——正是规范禁止的。
 *
 * 做法：几何按**较大的固定半宽**生成（保证任何正常取景下都铺满），
 * 片元着色器按「到相机的水平距离」把 alpha 连续降到 0。
 * 视觉结果是网格无缝铺满 + 远处自然消隐，且不增加几何量、不需要每帧重建。
 *
 * 为什么不用 `fog`：场景 fog 会影响模型本体，这里只让网格淡出，模型必须保持原色。
 */
function makeFadeMaterial({ color, opacity, fadeStart, fadeEnd }) {
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    // three 会在需要时自动注入 derivatives 扩展声明（WebGL1 走 OES_standard_derivatives，
    // WebGL2 原生支持）。手写 #extension 在 GLSL3 下会编译失败。
    extensions: { derivatives: true },
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uOpacity: { value: opacity },
      uFadeStart: { value: fadeStart },
      uFadeEnd: { value: fadeEnd },
      uCamPos: { value: new THREE.Vector3() },
    },
    vertexShader: /* glsl */`
      varying vec3 vWorld;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorld = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */`
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uFadeStart;
      uniform float uFadeEnd;
      uniform vec3 uCamPos;
      varying vec3 vWorld;

      // 屏幕空间导数，用于「细线过密时渐进消隐」。
      // 远处 1 格线投影到屏幕上不足 1 像素时，密集交叠会产生摩尔纹
      // （实测整屏发灰、像屏幕脏了）。用 fwidth 估计当前像素覆盖多少世界单位，
      // 一旦一个像素跨越超过 ~0.5 格，就说明这层线已经在互相干扰，按比例淡出。
      void main() {
        // 用「到相机的水平距离」而不是 3D 距离：俯视时地面远处也能均匀淡出，
        // 不会因为相机抬高就把脚下网格一起淡掉。
        float d = distance(vWorld.xz, uCamPos.xz);
        float k = 1.0 - smoothstep(uFadeStart, uFadeEnd, d);
        if (k <= 0.002) discard;

        // 抗摩尔纹：world-per-pixel 越大 → 线越密 → 越淡
        float wpp = max(fwidth(vWorld.x), fwidth(vWorld.z));
        float density = smoothstep(0.34, 0.85, wpp);
        k *= (1.0 - density);
        if (k <= 0.002) discard;

        gl_FragColor = vec4(uColor, uOpacity * k);
      }
    `,
  });
  mat.userData.fade = true;
  return mat;
}

/**
 * 生成一个正交平面的线段（纯函数，便于单测）。
 * @param {'xz'|'xy'|'yz'} plane
 * @param {object} arg { half, step, majorEvery, y0 }
 * @returns {{positions:number[], minorCount:number, majorCount:number}}
 */
export function planeSegments(plane, { half = 20, step = 1, majorEvery = MAJOR_EVERY, y0 = 0 } = {}) {
  const pos = [];
  const n = Math.round(half / step);
  let minor = 0;
  let major = 0;
  const push = (a, b) => pos.push(...a, ...b);
  for (let i = -n; i <= n; i++) {
    const v = i * step;
    const isMajor = i % majorEvery === 0;
    if (isMajor) major += 1; else minor += 1;
    if (plane === 'xz') {
      push([-half, y0, v], [half, y0, v]);
      push([v, y0, -half], [v, y0, half]);
    } else if (plane === 'xy') {
      push([-half, v + y0, 0], [half, v + y0, 0]);
      push([v, -half + y0, 0], [v, half + y0, 0]);
    } else {
      push([0, -half + y0, v], [0, half + y0, v]);
      push([0, v + y0, -half], [0, v + y0, half]);
    }
  }
  return { positions: pos, minorCount: minor * 2, majorCount: major * 2 };
}

/**
 * 三向网格实例。
 *
 * @param {object} a { scene, reduceMotion }
 */
export function createTriGrid({ scene } = {}) {
  const group = new THREE.Group();
  group.name = 'wb-trigrid';
  scene?.add(group);

  const planes = {};
  /**
   * 竖向网格默认可见性。
   *
   * v3 全屏舞台下默认**关闭** XY/YZ 两面墙：地面网格已经铺满整个视口，
   * 再叠两面密集竖墙会把模型"封"在网格盒子里（实测整屏都是格线，模型边缘难辨），
   * 这正是规范 §2 明确禁止的。开关仍在「网格与坐标」浮层里，用户可随时打开。
   * 非 v3（CLI 截图 / 单测）保持三面全开，避免改变既有视觉基线与测试预期。
   */
  const isV3 = typeof document !== 'undefined' && document.body && document.body.dataset.ui === 'v3';
  const state = {
    preset: 'standard',
    visible: { xz: true, xy: !isV3, yz: !isV3 },
    half: 120,
    /**
     * 距离淡出区间（世界单位 = 格）。由 update() 按相机距离自适应：
     * fadeStart 之内完全不淡，fadeEnd 之外完全透明。
     * 默认值只用于建材质，真正生效的是每帧 setFadeRange() 写入的值。
     */
    fadeStart: 40,
    fadeEnd: 90,
    displayMode: false,
    // 相机朝向（用于竖墙弱化），由 update() 每帧喂入
    camDir: new THREE.Vector3(0, 0, 1),
  };

  function styleFor(kind) {
    // v3 暖白舞台用暖中性配色；非 v3（CLI 截图 / 单测）保持旧冷灰蓝，避免影响既有视觉基线。
    const useWarm = typeof document !== 'undefined' && document.body && document.body.dataset.ui === 'v3';
    const table = useWarm ? GRID_PRESETS_WARM : GRID_PRESETS;
    const p = table[state.preset] || table.standard;
    return kind === 'major' ? p.major : p.minor;
  }

  /**
   * 按相机到目标的距离设置淡出区间。
   *
   * 判据：远处淡出的起点必须在**视口能看到的最远地面**之外一点，
   * 这样任何取景下都看不到网格的「边」。相机越远、可见范围越大 → 区间同比放大。
   * 不重建几何（几何固定半宽 120 格），只改两个 uniform。
   */
  function setFadeRange(camDist) {
    const d = Number.isFinite(camDist) ? camDist : 30;
    // 经验系数：可见地面半径约 (高度/2)/tan(fov/2) ≈ 1.7×距离；两端各留余量。
    state.fadeStart = Math.max(24, d * 1.6);
    state.fadeEnd = Math.max(state.fadeStart + 24, d * 3.4);
    for (const [name, g] of Object.entries(planes)) {
      if (name === 'axes' || !g) continue;
      for (const line of g.children) {
        const u = line.material && line.material.uniforms;
        if (!u) continue;
        u.uFadeStart.value = state.fadeStart;
        u.uFadeEnd.value = state.fadeEnd;
      }
    }
  }

  function buildPlane(name) {
    /**
     * 几何半宽：**必须远大于任何正常取景能看到的地面范围**，
     * 否则缩放/拉远时网格边缘会落进视口，露出「一块网格 + 外围空白」的硬切边。
     * 视觉上的边界由材质里的距离淡出决定（见 makeFadeMaterial），不靠几何范围裁。
     * 120 格 = 60 米级，配合 fadeEnd 的自适应（见 setFadeRange）足够任何视口。
     */
    const HALF = 120;
    const { positions } = planeSegments(name, { half: HALF, step: 1, majorEvery: MAJOR_EVERY });
    // planeSegments 每个 i 产生 2 段线；每段 2 个端点 × 3 个分量 = 6，合计 **12 个浮点数**。
    // （早期写成 4 是把「顶点数」和「浮点数个数」混了——那会让索引读到数组尾之后 → NaN 几何。）
    const minor = [];
    const major = [];
    const per = 12;
    const count = Math.floor(positions.length / per);
    for (let i = 0; i < count; i++) {
      const v = i - Math.round(HALF);
      const isMajor = ((v % MAJOR_EVERY) + MAJOR_EVERY) % MAJOR_EVERY === 0;
      const dst = isMajor ? major : minor;
      for (let k = 0; k < per; k++) dst.push(positions[i * per + k]);
    }
    const g = new THREE.Group();
    const mk = (arr, kind) => {
      if (!arr.length) return null;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      const s = styleFor(kind);
      /**
       * 细线与主线用**不同的淡出区间**（防摩尔纹）：
       *
       * 细线间距 1 格，远处投影到屏幕上不足 1 像素时会产生密集摩尔纹（实测整屏发灰、
       * 像"屏幕脏了"）。所以细线在 fadeMinor 处就开始消隐，主线（每 5 格）留到更远，
       * 保证远处仍有可读的方位参考。这也是规范 §2「缩放时渐进隐藏过密细格」的要求。
       */
      const minorEnd = () => state.fadeStart * 0.85;
      const mat = makeFadeMaterial({
        color: s.color, opacity: s.opacity,
        fadeStart: kind === 'minor' ? state.fadeStart * 0.35 : state.fadeStart,
        fadeEnd: kind === 'minor' ? minorEnd() : state.fadeEnd,
      });
      // 供 preset 切换时改颜色/基础透明度（淡出由 uFadeStart/uFadeEnd 控）
      mat.userData.origOpacity = s.opacity;
      mat.userData.baseOpacity = s.opacity;
      mat.userData.kind = kind;
      const line = new THREE.LineSegments(geo, mat);
      line.renderOrder = 0;
      // 网格只是参考层，不参与拾取（否则点空白处会命中网格线）
      line.raycast = () => {};
      g.add(line);
      return line;
    };
    mk(minor, 'minor');
    mk(major, 'major');
    group.add(g);
    planes[name] = g;
  }

  // 原点轴线：X 红 / Y 绿 / Z 蓝，各带一个箭头表示正方向
  function buildAxes() {
    const g = new THREE.Group();
    const L = 6;
    const mk = (dir, color) => {
      // 每个方向都另建一份向量：ArrowHelper 会直接把传入的 dir 当作朝向缓存，
      // 复用同一个 Vector3 并在后续 multiplyScalar 里原地改写会产生 NaN 位置。
      const d = new THREE.Vector3(dir[0], dir[1], dir[2]);
      const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85, depthWrite: false });
      const end = d.clone().multiplyScalar(L);
      const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), end]);
      g.add(new THREE.Line(geo, mat));
      const arrow = new THREE.ArrowHelper(d.clone(), end, L * 0.22, color, L * 0.12, L * 0.07);
      arrow.line.material.transparent = true;
      arrow.line.material.opacity = 0.85;
      arrow.cone.material.transparent = true;
      arrow.cone.material.opacity = 0.85;
      g.add(arrow);
    };
    mk([1, 0, 0], GRID_STYLE.axis.x);
    mk([0, 1, 0], GRID_STYLE.axis.y);
    mk([0, 0, 1], GRID_STYLE.axis.z);
    group.add(g);
    planes.axes = g;
  }

  buildPlane('xz');
  buildPlane('xy');
  buildPlane('yz');
  buildAxes();
  planes.axes.position.y = 0.002;   // 抬高一点，避免与地面线 z-fighting
  // 把 state.visible 的初值落到已建好的平面上（v3 下两面竖墙默认关）。
  for (const [name, on] of Object.entries(state.visible)) {
    if (name !== 'axes' && planes[name]) planes[name].visible = on;
  }

  /**
   * 每帧调用：按相机方向弱化「正对视线」的竖墙，并驱动淡出范围。
   *
   * 弱化判据用**视线与平面法线的夹角**：法线与视线几乎平行（|dot| 接近 1）说明
   * 这面墙正对着我们，格线会透过模型显示、干扰阅读 → 不透明度乘 0.35；
   * 掠射角（|dot| 接近 0）时保持全强度。
   * 地面不做这类弱化（它是参考基准，永远开着）。
   *
   * v3 网格是 ShaderMaterial，透明度在 `uniforms.uOpacity`、淡出在 uFadeStart/uFadeEnd，
   * 没有 `material.opacity` 这个字段可用——所以写入必须走统一的小 helper `writeScale`，
   * 否则「弱化」在 v3 下会静默失效。
   */
  function writeScale(line, k) {
    const m = line && line.material;
    if (!m) return;
    const base = m.userData?.baseOpacity ?? 1;
    if (m.uniforms && m.uniforms.uOpacity) m.uniforms.uOpacity.value = base * k;
    else m.opacity = base * k;
  }

  function update(cameraDir, cameraPos) {
    if (cameraDir) state.camDir.copy(cameraDir).normalize();
    const applyWall = (name, normal) => {
      const g = planes[name];
      if (!g) return;
      const d = Math.abs(state.camDir.dot(normal));
      const k = 1 - 0.65 * Math.max(0, d);       // 1 → 0.35
      g.children.forEach((line) => writeScale(line, k));
    };
    applyWall('xy', new THREE.Vector3(0, 0, 1));   // XY 平面法线 z
    applyWall('yz', new THREE.Vector3(1, 0, 0));   // YZ 平面法线 x
    // 地面：略随俯仰变化，但不消失
    const gxz = planes.xz;
    if (gxz) {
      const k = 0.75 + 0.25 * Math.min(1, Math.abs(state.camDir.y) * 2);
      gxz.children.forEach((line) => writeScale(line, k));
    }
    // 相机位置：驱动淡出区间与片元里的距离计算（否则远处网格不会被淡掉）
    if (cameraPos) {
      const target = state.lastTarget || new THREE.Vector3();
      const dist = cameraPos.distanceTo(target);
      setFadeRange(dist);
      for (const [name, g] of Object.entries(planes)) {
        if (name === 'axes' || !g) continue;
        for (const line of g.children) {
          const u = line.material && line.material.uniforms;
          if (u && u.uCamPos) u.uCamPos.value.copy(cameraPos);
        }
      }
    }
  }

  /** 记录相机注视点（用于把「相机到目标的距离」换算成淡出区间）。 */
  function setTarget(v) {
    if (v) state.lastTarget = v.clone();
  }

  function setPlaneVisible(name, on) {
    if (!(name in state.visible)) return false;
    state.visible[name] = Boolean(on);
    if (planes[name]) planes[name].visible = state.displayMode ? name === 'xz' : state.visible[name];
    if (planes.axes) {
      planes.axes.visible = !state.displayMode && Boolean(state.visible.xz || state.visible.xy || state.visible.yz);
    }
    return true;
  }

  function setDisplayMode(isDisplay) {
    state.displayMode = Boolean(isDisplay);
    group.visible = true;
    if (planes.xz) {
      planes.xz.visible = state.displayMode ? true : Boolean(state.visible.xz);
      planes.xz.children.forEach((line) => {
        const m = line.material;
        if (!m) return;
        const orig = m.userData?.origOpacity ?? m.userData?.baseOpacity ?? 0.5;
        m.userData.origOpacity = orig;
        m.userData.baseOpacity = state.displayMode ? orig * 0.72 : orig;
      });
    }
    if (planes.xy) planes.xy.visible = state.displayMode ? false : Boolean(state.visible.xy);
    if (planes.yz) planes.yz.visible = state.displayMode ? false : Boolean(state.visible.yz);
    if (planes.axes) {
      planes.axes.visible = !state.displayMode && Boolean(state.visible.xz || state.visible.xy || state.visible.yz);
    }
  }

  function setGroundScroll(dx = 0, dz = 0) {
    if (!planes.xz) return;
    const wrap = (v) => ((v % MAJOR_EVERY) + MAJOR_EVERY) % MAJOR_EVERY;
    const ox = wrap(dx);
    const oz = wrap(dz);
    planes.xz.position.set(ox, 0, oz);
    if (planes.axes) {
      const scrolling = Math.abs(dx) > 1e-4 || Math.abs(dz) > 1e-4;
      planes.axes.visible = !scrolling && !state.displayMode && Boolean(state.visible.xz || state.visible.xy || state.visible.yz);
    }
  }

  function setPreset(name) {
    if (!GRID_PRESETS[name]) return false;
    state.preset = name;
    // 重建材质颜色/基准透明度。要同时兼容两种材质：
    //   · ShaderMaterial（v3 淡出网格）：颜色/透明度走 uniforms；
    //   · LineBasicMaterial（旧路径/退路）：走 color + opacity。
    for (const [name2, g] of Object.entries(planes)) {
      if (name2 === 'axes' || !g) continue;
      g.children.forEach((line) => {
        const kind = line.material.userData?.kind || 'minor';
        const s = styleFor(kind);
        const eff = state.displayMode && name2 === 'xz' ? s.opacity * 0.72 : s.opacity;
        const m = line.material;
        if (m.uniforms && m.uniforms.uColor) {
          m.uniforms.uColor.value.setHex(s.color);
          m.uniforms.uOpacity.value = eff;
        } else if (m.color) {
          m.color.setHex(s.color);
          m.opacity = eff;
        }
        m.userData = { ...(m.userData || {}), origOpacity: s.opacity, baseOpacity: eff, kind };
      });
    }
    return true;
  }

  function getState() {
    return { preset: state.preset, visible: { ...state.visible } };
  }

  function dispose() {
    scene?.remove(group);
    group.traverse((o) => { o.geometry?.dispose?.(); o.material?.dispose?.(); });
  }

  return { group, update, setFadeRange, setTarget, setPlaneVisible, setDisplayMode, setGroundScroll, setPreset, getState, planes, dispose };
}

/**
 * 垂直单位换算文案（状态条/设置里显示，避免用户以为 1 格 = 1 片）。
 *
 * 乐高标准的两条事实必须同时出现，且不能互相冒充（审计 ISSUE-09）：
 *   · 1 砖高 = 3 片高 = 1.2 格；
 *   · 5 片高 = 2 格宽 —— 这是「5:2 定律」的内容，讲的是片高与格宽的关系，
 *     **不是**「1 砖 = 5 片」。旧文案把两者混成「1 砖 = 5 片」，等于向用户
 *     传授错误的物理常识；旧代码里 BRICK_H = 5 * PLATE_H 就是这个错误的源头。
 */
export const GRID_UNITS_NOTE = `水平 1 格 = 1 格宽；垂直 1 片 = ${PLATE_H} 格，1 砖 = ${PLATE_PER_BRICK} 片 = ${(BRICK_H).toFixed(1)} 格；5 片高 = 2 格宽`;
