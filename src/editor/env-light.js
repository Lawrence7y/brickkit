// 工作台 / 展示共用程序化柔光棚环境贴图（IBL）与球谐光探针。
//
// 保留 STUDIO_PROBE_SH / createStudioLightProbe 供 SHOT 与 ?env=lights 低成本路径使用；
// 交互展示模式使用轻量化 256×128 柔光箱等距柱状贴图（fromEquirectangular），
// 兼顾 ~30–80ms 快速构建与 ABS 塑料 clearcoat / 凸点边缘的真实高光反射。
import * as THREE from 'three';

/**
 * 球谐光探针常量系数（供 SHOT 与极速模式使用）。
 */
export const STUDIO_PROBE_SH = Object.freeze([
  2.29188951, 0.95587025, -0.01468409, -0.00494226, -0.00801513, -0.03358115, 0.1427276, 0.03425665, 0.07315793,
]);

/**
 * 由常量系数直接造光探针（零测量、零 canvas、零 getImageData）。
 * @returns {THREE.LightProbe}
 */
export function createStudioLightProbe() {
  const sh = new THREE.SphericalHarmonics3();
  for (let i = 0; i < 9; i += 1) sh.coefficients[i].set(STUDIO_PROBE_SH[i], STUDIO_PROBE_SH[i], STUDIO_PROBE_SH[i]);
  return new THREE.LightProbe(sh);
}

const W = 256;
const H = 128;

const ENV_PRESET_CONFIG = Object.freeze({
  daylight: {
    skyTop: [0.84, 0.90, 0.98],
    horizon: [0.95, 0.92, 0.87],
    floor: [0.46, 0.42, 0.36],
    box1: { u: 0.32, v: 0.23, su: 0.14, sv: 0.11, color: [1.35, 1.28, 1.14] },
    box2: { u: 0.80, v: 0.32, su: 0.16, sv: 0.12, color: [0.42, 0.50, 0.62] },
    strip: { v: 0.18, s: 0.05, gain: 0.18 },
  },
  studio: {
    skyTop: [0.88, 0.90, 0.93],
    horizon: [0.92, 0.91, 0.89],
    floor: [0.44, 0.43, 0.41],
    box1: { u: 0.24, v: 0.20, su: 0.17, sv: 0.12, color: [1.38, 1.38, 1.38] },
    box2: { u: 0.72, v: 0.28, su: 0.16, sv: 0.11, color: [0.62, 0.66, 0.72] },
    strip: { v: 0.12, s: 0.06, gain: 0.25 },
  },
  golden: {
    skyTop: [0.66, 0.78, 0.95],
    horizon: [0.96, 0.87, 0.76],
    floor: [0.46, 0.39, 0.31],
    box1: { u: 0.38, v: 0.33, su: 0.14, sv: 0.10, color: [1.45, 1.16, 0.84] },
    box2: { u: 0.86, v: 0.26, su: 0.18, sv: 0.13, color: [0.34, 0.46, 0.66] },
    strip: { v: 0.24, s: 0.06, gain: 0.14 },
  },
  gallery: {
    skyTop: [0.58, 0.64, 0.74],
    horizon: [0.76, 0.73, 0.68],
    floor: [0.36, 0.33, 0.29],
    box1: { u: 0.28, v: 0.14, su: 0.10, sv: 0.08, color: [1.52, 1.44, 1.30] },
    box2: { u: 0.76, v: 0.22, su: 0.12, sv: 0.09, color: [0.46, 0.50, 0.58] },
    strip: { v: 0.10, s: 0.04, gain: 0.22 },
  },
});

function wrapDist(a, b) {
  const d = Math.abs(a - b);
  return Math.min(d, 1 - d);
}

/** 平滑矩形柔光箱贡献（带边缘软化，让清漆反射呈现干净摄影棚灯带）。 */
function softboxPanel(u, v, box) {
  const du = Math.max(0, wrapDist(u, box.u) - box.su * 0.45) / Math.max(0.01, box.su * 0.55);
  const dv = Math.max(0, Math.abs(v - box.v) - box.sv * 0.45) / Math.max(0.01, box.sv * 0.55);
  return Math.exp(-(du * du + dv * dv) * 3.2);
}

function mix3(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

/**
 * 生成程序化柔光棚环境贴图。
 * @param {THREE.WebGLRenderer} renderer 复用主渲染器（不要另开 WebGL 上下文）
 * @param {object} [opts]
 * @param {string} [opts.preset='daylight']
 * @returns {{ texture: THREE.Texture, preset: string, dispose: () => void }}
 */
export function createStudioEnvironment(renderer, opts = {}) {
  const presetKey = ENV_PRESET_CONFIG[opts.preset] ? opts.preset : 'daylight';
  const cfg = ENV_PRESET_CONFIG[presetKey];
  const data = new Uint8Array(W * H * 4);

  for (let y = 0; y < H; y += 1) {
    const v = (y + 0.5) / H; // 0 = 正上方 (+Y), 1 = 正下方 (-Y)
    const base = v < 0.5
      ? mix3(cfg.skyTop, cfg.horizon, Math.pow(v / 0.5, 1.35))
      : mix3(cfg.horizon, cfg.floor, Math.pow((v - 0.5) / 0.5, 0.85));

    const stripWeight = Math.exp(-Math.pow((v - cfg.strip.v) / cfg.strip.s, 2)) * cfg.strip.gain;

    for (let x = 0; x < W; x += 1) {
      const u = (x + 0.5) / W;
      const w1 = softboxPanel(u, v, cfg.box1);
      const w2 = softboxPanel(u, v, cfg.box2);

      const r = base[0] + stripWeight + w1 * cfg.box1.color[0] + w2 * cfg.box2.color[0];
      const g = base[1] + stripWeight + w1 * cfg.box1.color[1] + w2 * cfg.box2.color[1];
      const b = base[2] + stripWeight + w1 * cfg.box1.color[2] + w2 * cfg.box2.color[2];

      const i = (y * W + x) * 4;
      data[i] = Math.max(0, Math.min(255, Math.round(255 * Math.min(1, r * 0.72))));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(255 * Math.min(1, g * 0.72))));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(255 * Math.min(1, b * 0.72))));
      data[i + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;

  const pmrem = new THREE.PMREMGenerator(renderer);
  const rt = pmrem.fromEquirectangular(tex);
  pmrem.dispose();
  tex.dispose();

  return {
    texture: rt.texture,
    preset: presetKey,
    dispose: () => rt.dispose(),
  };
}
