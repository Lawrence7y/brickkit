// Phase 18-B / 任务 B2 —— `measureSeamProfile` 纯像素同色积木砖缝窄暗线探测器专项测试。
//
// 覆盖场景：
//   1. 真实窄线（锐利 1px、抗锯齿高斯、RGB/RGBA、轻微光照渐变叠加、带轻微高光倒角、低合法分辨率）
//   2. 亚像素或有界偏移（±0.5px、±2.5px、翻转 cross 验证符号、越界偏移与边界拖尾拒绝）
//   3. 倾斜线与斜视防跨面采样（45°/任意倾角、非正交斜视平行四边形边界外强反差邻面不污染）
//   4. 同色平面（纯色、轻噪声、±1 格真邻居缝不误伤中心平坦）
//   5. 颜色交界（红蓝异色、红绿互补色 sRGB 混合暗边、灰阶明暗阶跃）
//   6. 宽渐变与宽阴影（线性宽渐变、宽高斯阴影、宽暗带、反极性亮线）
//   7. 局部噪点与非一致干扰（局部暗斑点、强全图噪声、交叉斜线、半截断线、弱对比）
//   8. 邻线（对照区内单条邻线、等强双线/条纹、±1 格真邻居缝共存）
//   9. 遮盖、掩膜外与透明（掩膜外、前景边缘 1px、半段掩膜遮盖、RGBA 全透明/半透明）
//  10. 无效数据与退化投影（空/非法结构、NaN、越界像素值、低分辨率、过短缝段、共线退化）
//  11. 确定性、输入零修改与 JSON 序列化契约

import test from 'node:test';
import assert from 'node:assert/strict';
import { measureSeamProfile } from '../tools/seam-profile.mjs';

const VALID_STATES = new Set(['seam', 'flat', 'unclear', 'unusable']);

/** 统一契约断言：所有用例必须满足的返回结构、有限值与 JSON 往返不变性。 */
function checkContract(res) {
  assert.ok(res && typeof res === 'object', '返回必须是对象');
  assert.ok(VALID_STATES.has(res.state), `非法 state: ${res.state}`);
  assert.equal(typeof res.score, 'number');
  assert.ok(Number.isFinite(res.score) && res.score >= 0 && res.score <= 1, `score 越界: ${res.score}`);
  assert.equal(typeof res.reason, 'string');
  assert.ok(res.reason.length > 0, 'reason 不得为空');
  if (res.state === 'seam') {
    assert.equal(typeof res.offsetPx, 'number', 'seam 必须返回有限 offsetPx');
    assert.ok(Number.isFinite(res.offsetPx), `offsetPx 非有限: ${res.offsetPx}`);
    assert.ok(res.score > 0, `seam 的 score 应 > 0，实际 ${res.score}`);
  } else {
    assert.equal(res.offsetPx, null, `${res.state} 时 offsetPx 必须为 null，实际 ${res.offsetPx}`);
  }
  if (res.state === 'unusable' || res.state === 'unclear') {
    assert.equal(res.score, 0, `${res.state} 的 score 应为 0，实际 ${res.score}`);
  }
  if (res.state === 'flat') {
    assert.ok(res.score > 0, `flat 的 score 应 > 0，实际 ${res.score}`);
  }
  const roundTrip = JSON.parse(JSON.stringify(res));
  assert.deepEqual(roundTrip, res, '返回对象必须可无损 JSON 序列化');
  return res;
}

const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v)));

/** 确定性伪随机（仅用于构造测试噪声，不引入非确定性）。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 通用合成视图工厂：根据像素回调 `(u, v) => { rgb, alpha?, mask? }` 生成 RGB 或 RGBA 视图。
 */
function createView({ w = 96, h = 96, channels = 4, pixelFn }) {
  const mask = new Uint8Array(w * h);
  const colorImg = new Uint8Array(w * h * channels);
  for (let v = 0; v < h; v++) {
    for (let u = 0; u < w; u++) {
      const out = pixelFn(u, v);
      const p = v * w + u;
      mask[p] = out.mask === undefined ? 1 : out.mask;
      const i = p * channels;
      colorImg[i] = clamp255(out.rgb[0]);
      colorImg[i + 1] = clamp255(out.rgb[1]);
      colorImg[i + 2] = clamp255(out.rgb[2]);
      if (channels === 4) {
        colorImg[i + 3] = out.alpha === undefined ? 255 : clamp255(out.alpha);
      }
    }
  }
  return { photoId: 'syn-view', w, h, colorImg, mask };
}

/** 把像素 `(u, v)` 投影到以 `p0 → p1` 为沿缝轴、`cross` 为横跨轴的几何量 `(dPerp, tFace, sCell)`。 */
function frameCoords(frame, u, v) {
  const ax = frame.p1[0] - frame.p0[0];
  const ay = frame.p1[1] - frame.p0[1];
  const alongLen = Math.hypot(ax, ay);
  const cx = frame.cross[0];
  const cy = frame.cross[1];
  const det = ax * cy - ay * cx;
  const rx = u - frame.p0[0];
  const ry = v - frame.p0[1];
  const tFace = (rx * cy - ry * cx) / det;
  const sCell = (ax * ry - ay * rx) / det;

  const n0x = -ay / alongLen;
  const n0y = ax / alongLen;
  const signedCrossPerp = cx * n0x + cy * n0y;
  const sign = signedCrossPerp >= 0 ? 1 : -1;
  const nx = sign * n0x;
  const ny = sign * n0y;
  const dPerp = rx * nx + ry * ny;
  return { dPerp, tFace, sCell, crossPerp: Math.abs(signedCrossPerp) };
}

/** 按给定系数压暗/提亮 RGB（模拟同色积木缝隙环境光遮蔽）。 */
function scaleRgb(rgb, factor) {
  return [rgb[0] * factor, rgb[1] * factor, rgb[2] * factor];
}

const RED = [202, 58, 46];
const WHITE = [238, 238, 236];
const BLUE = [34, 92, 188];
const GREEN = [36, 168, 56];
const DARK_GRAY = [96, 100, 104];
const LIGHT_GRAY = [182, 184, 180];

const STD_FRAME = { p0: [48, 24], p1: [48, 72], cross: [20, 0] };

// ───────────────────────── 1. 真实窄线 ─────────────────────────

test('1a. 真实窄线：垂直 1px 锐利暗缝（RGBA）与抗锯齿高斯暗缝（RGB）均可可靠检出', () => {
  // 1px 锐利暗缝（RGBA）
  const crispView = createView({
    channels: 4,
    pixelFn: (u) => ({ rgb: Math.abs(u - 48) <= 0.5 ? scaleRgb(RED, 0.55) : RED }),
  });
  const r1 = checkContract(measureSeamProfile({ view: crispView, frame: STD_FRAME }));
  assert.equal(r1.state, 'seam');
  assert.equal(r1.reason, 'narrow-dark-seam');
  assert.ok(Math.abs(r1.offsetPx) < 0.25, `期望接近 0，实际 ${r1.offsetPx}`);
  assert.ok(r1.score > 0.6, `锐利真缝置信度应较高，实际 ${r1.score}`);

  // 抗锯齿高斯暗缝（RGB 3 通道，白砖）
  const aaView = createView({
    channels: 3,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 48) / 0.95) ** 2);
      return { rgb: scaleRgb(WHITE, 1 - 0.28 * g) };
    },
  });
  const r2 = checkContract(measureSeamProfile({ view: aaView, frame: STD_FRAME }));
  assert.equal(r2.state, 'seam');
  assert.ok(Math.abs(r2.offsetPx) < 0.25, `期望接近 0，实际 ${r2.offsetPx}`);
});

test('1b. 真实窄线：深灰积木、叠加轻微光照渐变及单侧细微高光倒角仍可检出', () => {
  // 深灰积木 + 横向/纵向缓变光照 + 单侧微小倒角高光
  const view = createView({
    channels: 4,
    pixelFn: (u, v) => {
      const d = u - 48;
      const shading = 1 + 0.004 * d + 0.002 * (v - 48);
      const groove = Math.exp(-0.5 * (d / 0.85) ** 2);
      const bevelGlint = 0.05 * Math.exp(-0.5 * ((d - 1.5) / 0.6) ** 2);
      return { rgb: scaleRgb(DARK_GRAY, shading * (1 - 0.48 * groove + bevelGlint)) };
    },
  });
  const res = checkContract(measureSeamProfile({ view, frame: STD_FRAME }));
  assert.equal(res.state, 'seam');
  assert.ok(Math.abs(res.offsetPx) < 0.4, `期望接近 0，实际 ${res.offsetPx}`);
});

test('1c. 真实窄线：最低合法分辨率（crossPerp = 10px）下的清晰窄缝仍可检出', () => {
  const frame = { p0: [48, 36], p1: [48, 60], cross: [10, 0] };
  const view = createView({
    channels: 3,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 48) / 0.65) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.42 * g) };
    },
  });
  const res = checkContract(measureSeamProfile({ view, frame }));
  assert.equal(res.state, 'seam');
  assert.ok(Math.abs(res.offsetPx) < 0.35);
});

// ───────────────────────── 2. 亚像素与有界偏移 ─────────────────────────

test('2a. 亚像素与有界正/负偏移：精确还原带符号 offsetPx，且翻转 cross 翻转符号', () => {
  for (const trueOffset of [0.5, 2.3, -2.1]) {
    const view = createView({
      channels: 4,
      pixelFn: (u) => {
        const g = Math.exp(-0.5 * ((u - (48 + trueOffset)) / 0.85) ** 2);
        return { rgb: scaleRgb(RED, 1 - 0.45 * g) };
      },
    });
    const res = checkContract(measureSeamProfile({ view, frame: STD_FRAME }));
    assert.equal(res.state, 'seam', `偏移 ${trueOffset}px 应判为 seam，实际 ${res.state}:${res.reason}`);
    assert.ok(
      Math.abs(res.offsetPx - trueOffset) <= 0.35,
      `offsetPx 误差过大：期望 ${trueOffset}，实际 ${res.offsetPx}`,
    );
  }

  // 翻转 cross 方向后，同一张图的偏移符号必须取反
  const shifted = createView({
    channels: 4,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 50.5) / 0.85) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.45 * g) };
    },
  });
  const rPos = checkContract(measureSeamProfile({ view: shifted, frame: { p0: [48, 24], p1: [48, 72], cross: [20, 0] } }));
  const rNeg = checkContract(measureSeamProfile({ view: shifted, frame: { p0: [48, 24], p1: [48, 72], cross: [-20, 0] } }));
  assert.equal(rPos.state, 'seam');
  assert.equal(rNeg.state, 'seam');
  assert.ok(rPos.offsetPx > 2.0 && rNeg.offsetPx < -2.0);
  assert.ok(Math.abs(rPos.offsetPx + rNeg.offsetPx) < 0.15, '翻转 cross 应对称反号');
});

test('2b. 越界偏移与边界拖尾：超出有界搜索半径的暗线不得被误判为 seam 或 flat', () => {
  // crossPerp = 20 -> searchR = 3.6px；把暗线放到 +4.3px（紧贴搜索边界外）和 +6.0px（更远）
  for (const farOffset of [4.3, -6.0]) {
    const view = createView({
      channels: 4,
      pixelFn: (u) => {
        const g = Math.exp(-0.5 * ((u - (48 + farOffset)) / 0.9) ** 2);
        return { rgb: scaleRgb(RED, 1 - 0.48 * g) };
      },
    });
    const res = checkContract(measureSeamProfile({ view, frame: STD_FRAME }));
    assert.equal(res.state, 'unclear', `偏移 ${farOffset}px 应归入 unclear，实际 ${res.state}:${res.reason}`);
  }
});

// ───────────────────────── 3. 倾斜线与斜视防跨面采样 ─────────────────────────

test('3a. 倾斜线：45° 锐利细线与任意倾角偏移暗线均稳定检出', () => {
  // 45° 倾斜，垂直 cross
  const frame45 = { p0: [30, 30], p1: [66, 66], cross: [16, -16] };
  const view45 = createView({
    channels: 4,
    pixelFn: (u, v) => {
      const { dPerp } = frameCoords(frame45, u, v);
      return { rgb: Math.abs(dPerp) <= 0.65 ? scaleRgb(RED, 0.52) : RED };
    },
  });
  const r45 = checkContract(measureSeamProfile({ view: view45, frame: frame45 }));
  assert.equal(r45.state, 'seam');
  assert.ok(Math.abs(r45.offsetPx) < 0.35, `45° 缝偏移期望接近 0，实际 ${r45.offsetPx}`);

  // 约 26.6° 倾角 + +1.8px 偏移
  const frameTilt = { p0: [28, 38], p1: [68, 58], cross: [-10, 20] };
  const viewTilt = createView({
    channels: 3,
    pixelFn: (u, v) => {
      const { dPerp } = frameCoords(frameTilt, u, v);
      const g = Math.exp(-0.5 * ((dPerp - 1.8) / 0.85) ** 2);
      return { rgb: scaleRgb(WHITE, 1 - 0.32 * g) };
    },
  });
  const rTilt = checkContract(measureSeamProfile({ view: viewTilt, frame: frameTilt }));
  assert.equal(rTilt.state, 'seam');
  assert.ok(Math.abs(rTilt.offsetPx - 1.8) <= 0.35, `倾角偏移误差过大：实际 ${rTilt.offsetPx}`);
});

test('3b. 斜视防跨面采样：非正交平行四边形面边界外紧贴强反差邻面（仍在掩膜内）不污染结果', () => {
  // 典型 3/4 斜视：along = [28, -14], cross = [20, 10]（夹角约 53°，明显不正交）
  const oblique = { p0: [34, 56], p1: [62, 42], cross: [20, 10] };

  // 场景 A：面内有真实同色窄缝，面外（t<0 / t>1 / |s|>1）是极亮白或深蓝邻面且 mask 全 1
  const viewSeam = createView({
    w: 112,
    h: 112,
    channels: 4,
    pixelFn: (u, v) => {
      const { dPerp, tFace, sCell } = frameCoords(oblique, u, v);
      if (tFace < 0 || tFace > 1 || Math.abs(sCell) > 1) {
        return { rgb: tFace < 0 ? BLUE : WHITE };
      }
      const g = Math.exp(-0.5 * ((dPerp - 1.2) / 0.85) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.45 * g) };
    },
  });
  const rSeam = checkContract(measureSeamProfile({ view: viewSeam, frame: oblique }));
  assert.equal(rSeam.state, 'seam');
  assert.ok(Math.abs(rSeam.offsetPx - 1.2) <= 0.35);

  // 场景 B：面内完全无缝平坦，面外同样紧贴强反差异色邻面
  const viewFlat = createView({
    w: 112,
    h: 112,
    channels: 4,
    pixelFn: (u, v) => {
      const { tFace, sCell } = frameCoords(oblique, u, v);
      if (tFace < 0 || tFace > 1 || Math.abs(sCell) > 1) {
        return { rgb: Math.abs(sCell) > 1 ? DARK_GRAY : BLUE };
      }
      return { rgb: RED };
    },
  });
  const rFlat = checkContract(measureSeamProfile({ view: viewFlat, frame: oblique }));
  assert.equal(rFlat.state, 'flat');
  assert.ok(rFlat.score > 0.85);
});

// ───────────────────────── 4. 同色平面 ─────────────────────────

test('4. 同色平面：纯色、轻传感器噪声与 ±1 格真邻居缝均可靠判为 flat', () => {
  // 纯色平面（RGB）
  const pureView = createView({ channels: 3, pixelFn: () => ({ rgb: RED }) });
  const rPure = checkContract(measureSeamProfile({ view: pureView, frame: STD_FRAME }));
  assert.equal(rPure.state, 'flat');
  assert.equal(rPure.reason, 'flat-surface');
  assert.ok(rPure.score > 0.9);

  // 轻噪声平面（σ ≈ 1.8 RGB）
  const rand = mulberry32(20261213);
  const mildNoiseView = createView({
    channels: 4,
    pixelFn: () => {
      const n = (rand() + rand() + rand() - 1.5) * 2.2;
      return { rgb: [LIGHT_GRAY[0] + n, LIGHT_GRAY[1] + n, LIGHT_GRAY[2] + n] };
    },
  });
  const rMild = checkContract(measureSeamProfile({ view: mildNoiseView, frame: STD_FRAME }));
  assert.equal(rMild.state, 'flat');

  // 1×2 砖中央无真实缝，但左右 ±1.0 格（±20px）处存在真实邻居砖缝
  const brick1x2Center = createView({
    channels: 4,
    pixelFn: (u) => {
      const gL = Math.exp(-0.5 * ((u - 28) / 0.85) ** 2);
      const gR = Math.exp(-0.5 * ((u - 68) / 0.85) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.5 * Math.max(gL, gR)) };
    },
  });
  const rCenter = checkContract(measureSeamProfile({ view: brick1x2Center, frame: STD_FRAME }));
  assert.equal(rCenter.state, 'flat');
});

// ───────────────────────── 5. 颜色交界 ─────────────────────────

test('5. 颜色交界：红蓝异色、互补红绿 sRGB 混合暗边与灰阶阶跃均归入 unclear，不得冒充 seam 或 flat', () => {
  // 红 | 蓝 锐利交界
  const redBlue = createView({
    channels: 4,
    pixelFn: (u) => ({ rgb: u < 48 ? RED : BLUE }),
  });
  const r1 = checkContract(measureSeamProfile({ view: redBlue, frame: STD_FRAME }));
  assert.equal(r1.state, 'unclear');
  assert.equal(r1.reason, 'color-step');

  // 红 | 绿 抗锯齿交界（在 sRGB 直接混合下中缝像素亮度更低，模拟真实压缩/缩放暗边）
  const redGreenAA = createView({
    channels: 4,
    pixelFn: (u) => {
      if (u < 48) return { rgb: RED };
      if (u > 48) return { rgb: GREEN };
      return { rgb: [(RED[0] + GREEN[0]) * 0.42, (RED[1] + GREEN[1]) * 0.42, (RED[2] + GREEN[2]) * 0.42] };
    },
  });
  const r2 = checkContract(measureSeamProfile({ view: redGreenAA, frame: STD_FRAME }));
  assert.equal(r2.state, 'unclear');
  assert.equal(r2.reason, 'color-step');

  // 明暗灰阶阶跃（浅灰 | 深灰）
  const grayStep = createView({
    channels: 3,
    pixelFn: (u) => ({ rgb: u < 48 ? LIGHT_GRAY : DARK_GRAY }),
  });
  const r3 = checkContract(measureSeamProfile({ view: grayStep, frame: STD_FRAME }));
  assert.equal(r3.state, 'unclear');
});

// ───────────────────────── 6. 宽渐变、宽阴影与亮线 ─────────────────────────

test('6. 宽渐变、宽阴影、宽暗带与反极性亮线均归入 unclear，不得冒充 seam 或 flat', () => {
  // 宽线性光照渐变（横向变化 35% 亮度）
  const gradView = createView({
    channels: 4,
    pixelFn: (u) => {
      const f = 0.72 + 0.45 * clamp01((u - 28) / 40);
      return { rgb: scaleRgb(WHITE, f) };
    },
  });
  const rGrad = checkContract(measureSeamProfile({ view: gradView, frame: STD_FRAME }));
  assert.equal(rGrad.state, 'unclear');
  assert.equal(rGrad.reason, 'gradient-or-shadow');

  // 宽高斯阴影（σ = 5.5px，FWHM ≈ 13px）
  const shadowView = createView({
    channels: 4,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 48) / 5.5) ** 2);
      return { rgb: scaleRgb(WHITE, 1 - 0.42 * g) };
    },
  });
  const rShadow = checkContract(measureSeamProfile({ view: shadowView, frame: STD_FRAME }));
  assert.equal(rShadow.state, 'unclear');
  assert.equal(rShadow.reason, 'wide-dark-band');

  // 宽暗带（7px 宽，超出窄缝 FWHM 上限）
  const wideBandView = createView({
    channels: 4,
    pixelFn: (u) => ({ rgb: Math.abs(u - 48) <= 3.5 ? scaleRgb(RED, 0.55) : RED }),
  });
  const rBand = checkContract(measureSeamProfile({ view: wideBandView, frame: STD_FRAME }));
  assert.equal(rBand.state, 'unclear');
  assert.equal(rBand.reason, 'wide-dark-band');

  // 反极性窄亮线（高光棱线，不是暗缝）
  const brightLineView = createView({
    channels: 4,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 48) / 0.85) ** 2);
      return { rgb: [DARK_GRAY[0] + 95 * g, DARK_GRAY[1] + 95 * g, DARK_GRAY[2] + 95 * g] };
    },
  });
  const rBright = checkContract(measureSeamProfile({ view: brightLineView, frame: STD_FRAME }));
  assert.equal(rBright.state, 'unclear');
  assert.equal(rBright.reason, 'bright-line');
});

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// ───────────────────────── 7. 局部噪点、全图高噪、交叉线与断续线 ─────────────────────────

test('7. 局部噪点、高噪表面、交叉斜线、半截暗线与弱对比均归入 unclear', () => {
  // 局部暗斑点（仅在缝中段有一个 3×3 暗噪点）
  const speckView = createView({
    channels: 4,
    pixelFn: (u, v) => ({
      rgb: Math.abs(u - 48) <= 1 && Math.abs(v - 48) <= 1 ? scaleRgb(RED, 0.35) : RED,
    }),
  });
  const rSpeck = checkContract(measureSeamProfile({ view: speckView, frame: STD_FRAME }));
  assert.equal(rSpeck.state, 'unclear');
  assert.equal(rSpeck.reason, 'local-anomaly');

  // 强全图随机噪声（σ ≈ 22 RGB）
  const rand = mulberry32(98765);
  const noisyView = createView({
    channels: 4,
    pixelFn: () => {
      const n = (rand() + rand() + rand() - 1.5) * 38;
      return { rgb: [LIGHT_GRAY[0] + n, LIGHT_GRAY[1] + n, LIGHT_GRAY[2] + n] };
    },
  });
  const rNoisy = checkContract(measureSeamProfile({ view: noisyView, frame: STD_FRAME }));
  assert.equal(rNoisy.state, 'unclear');
  assert.equal(rNoisy.reason, 'noisy-surface');

  // 交叉斜暗线（与目标缝段成大角度相交）
  const crossLineView = createView({
    channels: 4,
    pixelFn: (u, v) => {
      const dist = Math.abs((u - 48) - (v - 48)) / Math.SQRT2;
      const g = Math.exp(-0.5 * (dist / 0.85) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.5 * g) };
    },
  });
  const rCross = checkContract(measureSeamProfile({ view: crossLineView, frame: STD_FRAME }));
  assert.equal(rCross.state, 'unclear');

  // 半截暗线（仅覆盖前半段，后半段完全平坦）
  const halfLineView = createView({
    channels: 4,
    pixelFn: (u, v) => {
      const g = v < 46 ? Math.exp(-0.5 * ((u - 48) / 0.85) ** 2) : 0;
      return { rgb: scaleRgb(RED, 1 - 0.48 * g) };
    },
  });
  const rHalf = checkContract(measureSeamProfile({ view: halfLineView, frame: STD_FRAME }));
  assert.equal(rHalf.state, 'unclear');

  // 微弱对比暗线（约 3 L*，落在 flat 与 seam 之间的保护带内）
  const weakView = createView({
    channels: 4,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 48) / 0.85) ** 2);
      return { rgb: scaleRgb(WHITE, 1 - 0.045 * g) };
    },
  });
  const rWeak = checkContract(measureSeamProfile({ view: weakView, frame: STD_FRAME }));
  assert.equal(rWeak.state, 'unclear');
  assert.equal(rWeak.reason, 'weak-contrast');
});

// ───────────────────────── 8. 邻线 ─────────────────────────

test('8. 邻线：对照区单邻线或等强双条纹归入 unclear；±1 格真邻居缝不干扰主缝判 seam', () => {
  // 对照区内（+7px）有平行暗线，中心无缝
  const adjOnly = createView({
    channels: 4,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 55) / 0.85) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.48 * g) };
    },
  });
  const rAdj = checkContract(measureSeamProfile({ view: adjOnly, frame: STD_FRAME }));
  assert.equal(rAdj.state, 'unclear');
  assert.equal(rAdj.reason, 'adjacent-line');

  // 中心 + 对照区等强双线（条纹/栅格纹理，不是孤立砖缝）
  const doubleLine = createView({
    channels: 4,
    pixelFn: (u) => {
      const g0 = Math.exp(-0.5 * ((u - 48) / 0.85) ** 2);
      const g1 = Math.exp(-0.5 * ((u - 55) / 0.85) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.48 * Math.max(g0, g1)) };
    },
  });
  const rDouble = checkContract(measureSeamProfile({ view: doubleLine, frame: STD_FRAME }));
  assert.equal(rDouble.state, 'unclear');
  assert.equal(rDouble.reason, 'adjacent-line');

  // 真实 1×1 连续排砖：主缝在 0px，左右真邻居缝在 ±1.0 格（±20px）
  const neighbors1Cell = createView({
    channels: 4,
    pixelFn: (u) => {
      const g0 = Math.exp(-0.5 * ((u - 48) / 0.85) ** 2);
      const gL = Math.exp(-0.5 * ((u - 28) / 0.85) ** 2);
      const gR = Math.exp(-0.5 * ((u - 68) / 0.85) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.48 * Math.max(g0, gL, gR)) };
    },
  });
  const rNb = checkContract(measureSeamProfile({ view: neighbors1Cell, frame: STD_FRAME }));
  assert.equal(rNb.state, 'seam');
  assert.ok(Math.abs(rNb.offsetPx) < 0.25);
});

// ───────────────────────── 9. 遮盖、掩膜外与透明 ─────────────────────────

test('9. 遮盖、掩膜外、前景边缘与透明像素均保守拒绝为 unusable', () => {
  // 掩膜全 0（完全在前景外）
  const outsideMask = createView({
    channels: 4,
    pixelFn: (u) => ({ rgb: Math.abs(u - 48) <= 0.5 ? scaleRgb(RED, 0.5) : RED, mask: 0 }),
  });
  const rOut = checkContract(measureSeamProfile({ view: outsideMask, frame: STD_FRAME }));
  assert.equal(rOut.state, 'unusable');
  assert.equal(rOut.reason, 'masked-out');

  // 掩膜仅覆盖到 u <= 56，右侧剖面越过前景边（1px 边界守卫应拒绝）
  const edgeMask = createView({
    channels: 4,
    pixelFn: (u) => ({
      rgb: Math.abs(u - 48) <= 0.5 ? scaleRgb(RED, 0.5) : RED,
      mask: u <= 56 ? 1 : 0,
    }),
  });
  const rEdge = checkContract(measureSeamProfile({ view: edgeMask, frame: STD_FRAME }));
  assert.equal(rEdge.state, 'unusable');
  assert.equal(rEdge.reason, 'masked-out');

  // 缝段下半部分被掩膜遮盖（超过一半被挡）
  const halfOccluded = createView({
    channels: 4,
    pixelFn: (u, v) => ({
      rgb: Math.abs(u - 48) <= 0.5 ? scaleRgb(RED, 0.5) : RED,
      mask: v < 46 ? 1 : 0,
    }),
  });
  const rOcc = checkContract(measureSeamProfile({ view: halfOccluded, frame: STD_FRAME }));
  assert.equal(rOcc.state, 'unusable');
  assert.equal(rOcc.reason, 'masked-out');

  // RGBA 透明与半透明像素
  for (const alpha of [0, 128]) {
    const transView = createView({
      channels: 4,
      pixelFn: (u) => ({
        rgb: Math.abs(u - 48) <= 0.5 ? scaleRgb(RED, 0.5) : RED,
        alpha,
      }),
    });
    const rTrans = checkContract(measureSeamProfile({ view: transView, frame: STD_FRAME }));
    assert.equal(rTrans.state, 'unusable');
    assert.equal(rTrans.reason, 'transparent');
  }
});

// ───────────────────────── 10. 无效数据与退化投影 ─────────────────────────

test('10. 无效数据、低分辨率、过短缝段与共线退化投影均保守拒绝为 unusable', () => {
  const validView = createView({ channels: 4, pixelFn: () => ({ rgb: RED }) });

  // 缺失/非法参数与抛出异常的 getter
  assert.equal(checkContract(measureSeamProfile()).state, 'unusable');
  assert.equal(checkContract(measureSeamProfile(null)).state, 'unusable');
  assert.equal(checkContract(measureSeamProfile({ view: null, frame: STD_FRAME })).state, 'unusable');
  assert.equal(checkContract(measureSeamProfile({ view: validView, frame: null })).state, 'unusable');
  const throwing = { get view() { throw new Error('boom'); }, frame: STD_FRAME };
  assert.equal(checkContract(measureSeamProfile(throwing)).state, 'unusable');

  // 尺寸/缓冲不匹配
  assert.equal(
    checkContract(measureSeamProfile({ view: { w: 4, h: 4, colorImg: new Uint8Array(48), mask: new Uint8Array(16) }, frame: STD_FRAME })).state,
    'unusable',
  );
  assert.equal(
    checkContract(measureSeamProfile({ view: { ...validView, colorImg: new Uint8Array(10) }, frame: STD_FRAME })).state,
    'unusable',
  );
  assert.equal(
    checkContract(measureSeamProfile({ view: { ...validView, mask: new Uint8Array(10) }, frame: STD_FRAME })).state,
    'unusable',
  );

  // NaN / Infinity 坐标与像素值
  assert.equal(
    checkContract(measureSeamProfile({ view: validView, frame: { p0: [NaN, 20], p1: [48, 72], cross: [20, 0] } })).state,
    'unusable',
  );
  const badPixels = Array.from(validView.colorImg);
  badPixels[(48 * 96 + 48) * 4] = NaN;
  const rBadPix = checkContract(measureSeamProfile({ view: { ...validView, colorImg: badPixels }, frame: STD_FRAME }));
  assert.equal(rBadPix.state, 'unusable');
  assert.equal(rBadPix.reason, 'invalid-pixel');

  // 低分辨率（crossPerp = 7 < 10）
  const rLow = checkContract(measureSeamProfile({
    view: validView,
    frame: { p0: [48, 24], p1: [48, 72], cross: [7, 0] },
  }));
  assert.equal(rLow.state, 'unusable');
  assert.equal(rLow.reason, 'low-resolution');

  // 缝段过短（alongPx = 4 < 6）
  const rShort = checkContract(measureSeamProfile({
    view: validView,
    frame: { p0: [48, 46], p1: [48, 50], cross: [20, 0] },
  }));
  assert.equal(rShort.state, 'unusable');
  assert.equal(rShort.reason, 'short-segment');

  // 退化投影：零向量 cross 或与缝近共线（sinAngle < 0.30）
  const rZero = checkContract(measureSeamProfile({
    view: validView,
    frame: { p0: [48, 24], p1: [48, 72], cross: [0, 0] },
  }));
  assert.equal(rZero.state, 'unusable');
  assert.equal(rZero.reason, 'degenerate-projection');

  const rCollinear = checkContract(measureSeamProfile({
    view: validView,
    frame: { p0: [48, 24], p1: [48, 72], cross: [2, 20] }, // sinAngle ≈ 0.0995 < 0.30
  }));
  assert.equal(rCollinear.state, 'unusable');
  assert.equal(rCollinear.reason, 'degenerate-projection');
});

// ───────────────────────── 11. 确定性与输入不可变性 ─────────────────────────

test('11. 确定性与输入零修改：重复调用结果逐位一致且不篡改 view/frame', () => {
  const view = createView({
    channels: 4,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 49.4) / 0.85) ** 2);
      return { rgb: scaleRgb(RED, 1 - 0.45 * g) };
    },
  });
  const imgBefore = new Uint8Array(view.colorImg);
  const maskBefore = new Uint8Array(view.mask);
  const frame = Object.freeze({
    p0: Object.freeze([48, 24]),
    p1: Object.freeze([48, 72]),
    cross: Object.freeze([20, 0]),
  });
  Object.freeze(view);

  const r1 = checkContract(measureSeamProfile({ view, frame }));
  const r2 = checkContract(measureSeamProfile({ view, frame }));
  assert.deepEqual(r1, r2, '多次调用必须完全确定');
  assert.deepEqual(view.colorImg, imgBefore, '不得修改 colorImg');
  assert.deepEqual(view.mask, maskBefore, '不得修改 mask');
});

// ───────────────────────── 12. 进阶抗压边界用例 ─────────────────────────

test('12a. 异色交界叠加暗缝与柔和 S 型阴影边均归入 unclear，不冒充同色砖缝', () => {
  // 红砖与蓝砖交界处本身也有一条暗缝：不是「同色」积木砖缝，必须归入 unclear
  const heteroSeam = createView({
    channels: 4,
    pixelFn: (u) => {
      const base = u < 48 ? RED : BLUE;
      const g = Math.exp(-0.5 * ((u - 48) / 0.85) ** 2);
      return { rgb: scaleRgb(base, 1 - 0.55 * g) };
    },
  });
  const rHetero = checkContract(measureSeamProfile({ view: heteroSeam, frame: STD_FRAME }));
  assert.equal(rHetero.state, 'unclear');
  assert.equal(rHetero.reason, 'color-step');

  // 柔和 S 型投射阴影边（同色相，一侧受光一侧在阴影里）
  const softShadow = createView({
    channels: 4,
    pixelFn: (u) => {
      const sig = 1 / (1 + Math.exp(-(u - 48) / 2.2));
      return { rgb: scaleRgb(WHITE, 0.62 + 0.36 * sig) };
    },
  });
  const rShadow = checkContract(measureSeamProfile({ view: softShadow, frame: STD_FRAME }));
  assert.equal(rShadow.state, 'unclear');
});

test('12b. 真实窄缝叠加中度传感器噪声与单切片反光斑仍稳健检出', () => {
  const rand = mulberry32(424242);
  const view = createView({
    channels: 4,
    pixelFn: (u, v) => {
      const n = (rand() + rand() + rand() - 1.5) * 4.5;
      // 在 v=48 处放一个 1px 局部反光亮点盖住缝，其余切片为真实暗缝
      const glint = Math.abs(v - 48) <= 0.5 && Math.abs(u - 48) <= 1.0;
      const g = glint ? 0 : Math.exp(-0.5 * ((u - 48) / 0.9) ** 2);
      const base = scaleRgb(RED, 1 - 0.48 * g);
      return { rgb: [base[0] + n, base[1] + n, base[2] + n] };
    },
  });
  const res = checkContract(measureSeamProfile({ view, frame: STD_FRAME }));
  assert.equal(res.state, 'seam');
  assert.ok(Math.abs(res.offsetPx) < 0.35);
});

test('12c. 高分辨率浮点坐标、TypedArray frame、越界窗口与有界工作量校验', () => {
  // 模拟 grid.colorViews 完整字段 + 非整数投影端点 + 高分辨率（crossPerp = 60px）
  const hiView = createView({
    w: 256,
    h: 256,
    channels: 4,
    pixelFn: (u) => {
      const g = Math.exp(-0.5 * ((u - 131.7) / 1.35) ** 2);
      return { rgb: scaleRgb(WHITE, 1 - 0.32 * g) };
    },
  });
  hiView.cam = { dir: [0, 0, 1] };
  hiView.az = 0;
  hiView.el = 0;
  hiView.scale = 60;

  const hiFrame = {
    p0: new Float64Array([127.7, 40.3]),
    p1: new Float64Array([127.7, 210.8]),
    cross: new Float64Array([60.2, 0.0]),
  };
  const rHi = checkContract(measureSeamProfile({ view: hiView, frame: hiFrame }));
  assert.equal(rHi.state, 'seam');
  assert.ok(Math.abs(rHi.offsetPx - 4.0) <= 0.35, `高分偏移期望约 +4.0px，实际 ${rHi.offsetPx}`);

  // 完全越出图像边界的 frame 必须保守返回 unusable (out-of-bounds)
  const rOob = checkContract(measureSeamProfile({
    view: hiView,
    frame: { p0: [-25, 60], p1: [-25, 120], cross: [20, 0] },
  }));
  assert.equal(rOob.state, 'unusable');
  assert.equal(rOob.reason, 'out-of-bounds');
});
