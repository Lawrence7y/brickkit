/**
 * @fileoverview Phase 29：**自造精标夹具**与统一口径度量（仅供测试/评估，算法从不引用本文件）。
 *
 * 为什么需要：T5 的 `test/general-foreground.test.mjs` 只有两张 240×180 的合成图，覆盖的是
 * 「多色背景 + 2px 细翼 + 内部孔洞」与「浅色对浅色」两种极端；它无法回答 Phase 29 要问的问题——
 * 「白底浅色件 / 阴影 / 细翼 / 透景孔洞 这四类失败里，哪一类的现有证据最弱、改进后是否真的更好」。
 * 本文件提供一组**逐像素精标**（真值由几何图形直接给出，不是人工粗描）的夹具：
 *
 *   · `white-light`   白纸底 + 近白零件（ΔE 仅几单位）+ 底影 + 2px 浅色细翼；
 *   · `shadow-dark`   灰桌面 + 强投影 + 投影里的深色件（深色件与阴影同色域）；
 *   · `thin-wing`     多色背景 + 2px/1px 细翼 + 2px 竖向透景缝；
 *   · `see-through`   浅色框/梯结构 + 三个大透景孔洞（孔洞泄漏率）；
 *   · 反例：`neg-no-subject` / `neg-full-frame` / `neg-all-background` / `neg-border-crop` /
 *           `neg-cluttered-ring` —— 这些**必须保持降级**，用来证明改进没有靠放宽门禁骗分。
 *
 * 三条诚实性约束：
 *   1) 夹具全部是**程序化合成图**，不能冒充实拍成绩；文档里必须与实拍（六面）分开列。
 *   2) 生成完全确定性（xorshift 固定种子 + 整数步长），同机/异机重跑得到逐字节相同的 PNG；
 *      真值是几何定义的二进制掩膜，**不含抗锯齿灰边**（否则 IoU 会因"半前景"定义漂移）。
 *   3) **光照必须落在所有像素上**（包括零件）：先铺背景、再放零件、然后统一施加方向光与投影，
 *      最后加噪点。否则零件保持"未打光"颜色、背景被压暗，会人为制造/掩盖边界对比度——
 *      那是夹具 bug，不是算法难度。
 *
 * 度量口径（`measureFixture`）：
 *   · `iou`  —— 掩膜（工作分辨率，最近邻回采样）对精标真值的交并比；
 *   · `probes[名]` —— 指定矩形内被判为前景的像素比例。对主体/细翼是**保留率（越高越好）**，
 *                    对孔洞/阴影是**泄漏率（越低越好）**，方向写在 `probeDir` 里，不靠读者猜；
 *   · `fgRatio` / `holes` —— 前景占比与内部孔洞统计（`holeStats` 同口径）。
 */

import sharp from 'sharp';
import { holeStats } from './auto-foreground-region.js';

/** 夹具默认尺寸（全分辨率 = 真值分辨率）。 */
export const FIXTURE_W = 320;
export const FIXTURE_H = 240;

/** T5 两张副本必须保持 T5 场景的原始尺寸（几何与 subject 都在 240×180 坐标系里写死）。 */
const FIXTURE_SIZES = Object.freeze({
  't5-multi-bg': [240, 180],
  't5-light-on-light': [240, 180],
});

/** 四类目标失败 + 五类反例。顺序固定，报告按此顺序输出。 */
export const FIXTURE_KINDS = Object.freeze([
  'white-light',
  'shadow-dark',
  'thin-wing',
  'see-through',
  'neg-no-subject',
  'neg-full-frame',
  'neg-all-background',
  'neg-border-crop',
  'neg-cluttered-ring',
  't5-multi-bg',
  't5-light-on-light',
]);

/** 哪些夹具属于「四类目标失败」（用于前后对照的分组均值）。 */
export const TARGET_KINDS = Object.freeze(['white-light', 'shadow-dark', 'thin-wing', 'see-through']);
/** T5 两张合成场景的**同几何副本**（用于确认新策略不在已知可用的场景上退步）。 */
export const T5_KINDS = Object.freeze(['t5-multi-bg', 't5-light-on-light']);
/** 哪些夹具是「必须保持降级」的反例。 */
export const NEGATIVE_KINDS = Object.freeze([
  'neg-no-subject', 'neg-full-frame', 'neg-all-background', 'neg-border-crop', 'neg-cluttered-ring',
]);

const clamp255 = (v) => (v < 0 ? 0 : (v > 255 ? 255 : Math.round(v)));

/** xorshift32：确定性伪随机（与 auto-foreground-model.js 同算法，但本文件独立维护，
 *  避免夹具的随机性随算法内部实现变化而漂移）。 */
function rngOf(seed) {
  let s = (seed | 0) >>> 0;
  if (s === 0) s = 0x9e3779b9;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/**
 * 一张合成「照片」的画布：`fill/mark` 摆几何，`light/shade` 在**全部像素**上施加光照，`noise` 收尾。
 * 真值掩膜与画布分离维护：`mark()` 只改真值，`fill()` 只改像素。
 */
function createCanvas(w, h, seed) {
  const rgba = Buffer.alloc(w * h * 4, 255);
  const truth = new Uint8Array(w * h);
  const rng = rngOf(seed);
  const put = (x, y, rgb) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const p = (y * w + x) * 4;
    rgba[p] = clamp255(rgb[0]); rgba[p + 1] = clamp255(rgb[1]); rgba[p + 2] = clamp255(rgb[2]);
  };
  const get = (x, y) => {
    const p = (y * w + x) * 4; return [rgba[p], rgba[p + 1], rgba[p + 2]];
  };
  const mulAll = (fn) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const c = get(x, y); const m = fn(x, y);
      put(x, y, [c[0] * m, c[1] * m, c[2] * m]);
    }
  };
  return {
    w, h, rgba, truth, rng, put, get,
    fill(x0, y0, x1, y1, rgb) {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) put(x, y, rgb);
    },
    mark(x0, y0, x1, y1) {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        if (x >= 0 && y >= 0 && x < w && y < h) truth[y * w + x] = 1;
      }
    },
    unmark(x0, y0, x1, y1) {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        if (x >= 0 && y >= 0 && x < w && y < h) truth[y * w + x] = 0;
      }
    },
    /** 方向光：m = 1 + amp * k，k ∈ [-1, 1]（k 由 (ax, ay) 归一化的位置决定）。所有像素同乘。 */
    light([ax, ay], amp) {
      mulAll((x, y) => {
        const k = 2 * (ax * (x / w - 0.5) + ay * (y / h - 0.5));
        return Math.max(0.55, Math.min(1.45, 1 + amp * k));
      });
    },
    /** 软投影：椭圆内按 (1-d²)² 衰减把像素整体压向 `factor`（所有像素同乘 = 真实投影）。 */
    shade(cx, cy, rx, ry, factor) {
      mulAll((x, y) => {
        const dx = (x - cx) / rx, dy = (y - cy) / ry;
        const d2 = dx * dx + dy * dy;
        if (d2 >= 1) return 1;
        const a = (1 - d2) * (1 - d2);
        return 1 - (1 - factor) * a;
      });
    },
    /** 确定性噪点：每像素三通道 ±amp（模拟传感器噪声；同一 seed 逐字节可复现）。 */
    noise(amp) {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const c = get(x, y);
        put(x, y, [
          c[0] + (rng() * 2 - 1) * amp,
          c[1] + (rng() * 2 - 1) * amp,
          c[2] + (rng() * 2 - 1) * amp,
        ]);
      }
    },
  };
}

const PAPER = [236, 235, 230];

/** 场景构造器表：每个函数返回 { canvas, subject, probes, probeDir, family, note }。 */
const BUILDERS = {
  /** 白纸底 + 近白零件 + 软底影 + 2px 浅色细翼：白底浅色件的最强证据型。 */
  'white-light'(W, H) {
    const c = createCanvas(W, H, 0x29a1);
    c.fill(0, 0, W, H, PAPER);                                 // 白纸
    // 主体：浅灰（与纸面 ΔE 约 8），顶板更白（ΔE 约 4）——近色但不等于同色
    c.fill(110, 72, 210, 150, [214, 213, 208]);
    c.mark(110, 72, 210, 150);
    c.fill(122, 64, 198, 72, [226, 225, 220]);
    c.mark(122, 64, 198, 72);
    // 浅米色腰线（暖色偏移，给颜色模型一点色相证据）
    c.fill(110, 102, 210, 108, [219, 212, 200]);
    c.mark(110, 102, 210, 108);
    // 两根深色锚点（真实模型也不会全白）
    c.fill(114, 128, 126, 150, [56, 60, 68]);
    c.mark(114, 128, 126, 150);
    c.fill(194, 128, 206, 150, [56, 60, 68]);
    c.mark(194, 128, 206, 150);
    // 左右各一条 2px 浅色细翼（ΔE 约 5，靠空间连通才能保住）
    c.fill(44, 110, 110, 112, [224, 223, 218]);
    c.mark(44, 110, 110, 112);
    c.fill(210, 110, 276, 112, [224, 223, 218]);
    c.mark(210, 110, 276, 112);
    // 统一光照：自上而下略暗；模型下方一片软底影（零件与纸面同乘，对比度不被篡改）
    c.light([0, 1], 0.10);
    c.shade(170, 182, 112, 64, 0.68);
    c.noise(2.2);
    return {
      canvas: c,
      subject: [0.094, 0.229, 0.8125, 0.479],
      probes: {
        body: [110, 72, 210, 150],
        leftWing: [44, 110, 110, 112],
        rightWing: [210, 110, 276, 112],
        darkAnchor: [114, 128, 206, 150],
        shadowOnly: [122, 180, 198, 200],     // 只有投影、没有零件的区域
      },
      probeDir: { body: 'keep', leftWing: 'keep', rightWing: 'keep', darkAnchor: 'keep', shadowOnly: 'leak' },
      family: 'white-light',
      note: '白纸底 + 近白零件（ΔE≈4~8）+ 软底影 + 2px 浅色细翼',
    };
  },

  /** 灰桌面 + 强投影 + 投影里的深色件：深色件与阴影同色域。 */
  'shadow-dark'(W, H) {
    const c = createCanvas(W, H, 0x29a2);
    c.fill(0, 0, W, H, [170, 173, 178]);                       // 灰色桌面
    // 主体：中灰（与桌面 ΔE≈19）；下半段是深炭黑件（ΔE≈45）
    c.fill(118, 62, 206, 132, [124, 128, 134]);
    c.mark(118, 62, 206, 132);
    c.fill(118, 132, 206, 172, [44, 48, 56]);
    c.mark(118, 132, 206, 172);
    // 浅色横梁（把主体切成上下两段，给几何先验一条真实边）
    c.fill(118, 112, 206, 120, [226, 225, 219]);
    c.mark(118, 112, 206, 120);
    // 强投影：右侧 + 下方一片（零件与桌面同乘，暗部对比度守恒）
    c.light([1, 0], 0.08);
    c.shade(206, 146, 118, 84, 0.60);
    c.noise(3.0);
    return {
      canvas: c,
      subject: [0.30, 0.20, 0.44, 0.56],
      probes: {
        darkPart: [118, 132, 206, 172],
        body: [118, 62, 206, 132],
        lightRail: [118, 112, 206, 120],
        shadowOnly: [226, 152, 300, 196],     // 纯投影区（不得被判成前景）
      },
      probeDir: { darkPart: 'keep', body: 'keep', lightRail: 'keep', shadowOnly: 'leak' },
      family: 'shadow-dark',
      note: '灰桌面 + 强投影（×0.60）+ 投影内深色件；考验「阴影 vs 深色件」',
    };
  },

  /** 多色背景 + 2px/1px **浅色**细翼 + 2px 竖向透景缝：细长结构保留率。 */
  'thin-wing'(W, H) {
    const c = createCanvas(W, H, 0x29a3);
    c.fill(0, 0, W, H, [236, 235, 230]);                       // 白纸底（与细翼近色）
    c.fill(0, 132, W, H, [214, 202, 181]);                     // 米色桌面（第二色域）
    c.fill(200, 0, W, 132, [190, 196, 206]);                   // 蓝灰纸面（第三色域）
    // 主体用强色（保证前景颜色模型有一组可靠证据），细翼用近白的浅色（ΔE≈6）
    c.fill(120, 74, 200, 138, [188, 44, 50]);
    c.mark(120, 74, 200, 138);
    c.fill(44, 104, 120, 106, [221, 220, 215]);                // 左翼 2px（浅色）
    c.mark(44, 104, 120, 106);
    c.fill(200, 105, 284, 106, [221, 220, 215]);               // 右翼 1px（浅色）
    c.mark(200, 105, 284, 106);
    // 2px 宽的竖向透景缝（透过主体看到后面的纸张）
    c.fill(150, 82, 152, 130, [236, 235, 230]);
    c.unmark(150, 82, 152, 130);
    c.light([0, 1], 0.06);
    c.shade(160, 168, 90, 40, 0.88);
    c.noise(2.6);
    return {
      canvas: c,
      subject: [0.094, 0.25, 0.8125, 0.375],
      probes: {
        body: [120, 74, 200, 138],
        wing2: [44, 104, 120, 106],
        wing1: [200, 105, 284, 106],
        slit: [150, 82, 152, 130],            // 2px 透景缝，必须不被糊上
      },
      probeDir: { body: 'keep', wing2: 'keep', wing1: 'keep', slit: 'leak' },
      family: 'thin-wing',
      note: '白纸底 + 强色主体 + 2px/1px 浅色细翼 + 2px 竖向透景缝',
    };
  },

  /** 浅色框/梯结构 + 三个大透景孔洞：孔洞泄漏率（粗框中心正好落在孔里）。 */
  'see-through'(W, H) {
    const c = createCanvas(W, H, 0x29a4);
    c.fill(0, 0, W, H, [234, 233, 228]);                       // 白纸底
    const rail = [208, 206, 200];                              // 浅灰框（ΔE≈9）
    c.fill(96, 58, 108, 176, rail);  c.mark(96, 58, 108, 176);       // 左竖梁
    c.fill(224, 58, 236, 176, rail); c.mark(224, 58, 236, 176);      // 右竖梁
    c.fill(96, 58, 236, 70, rail);   c.mark(96, 58, 236, 70);        // 上横梁
    c.fill(96, 164, 236, 176, rail); c.mark(96, 164, 236, 176);      // 下横梁
    // 两根横向细杆（把大窗分成三格；杆本身是前景）
    c.fill(108, 98, 224, 102, [214, 213, 207]); c.mark(108, 98, 224, 102);
    c.fill(108, 132, 224, 136, [214, 213, 207]); c.mark(108, 132, 224, 136);
    // 深色小配件挂在上横梁上（给颜色模型可分辨证据）
    c.fill(150, 58, 162, 70, [60, 64, 72]); c.mark(150, 58, 162, 70);
    c.light([0, 1], 0.10);
    c.shade(160, 176, 88, 42, 0.80);
    c.noise(2.4);
    return {
      canvas: c,
      subject: [0.25, 0.1917, 0.5375, 0.6],
      probes: {
        frame: [96, 58, 236, 176],
        hole1: [108, 72, 224, 98],      // 上窗
        hole2: [108, 102, 224, 132],
        hole3: [108, 136, 224, 164],
      },
      probeDir: { frame: 'keep', hole1: 'leak', hole2: 'leak', hole3: 'leak' },
      family: 'see-through',
      note: '浅色框/梯 + 三个大透景孔；粗框中心落在孔里（前景采样区天然取错）',
    };
  },


  /** T5 `multi-bg-wing-hole` 的同几何副本（240×180）：多色背景 + 2px 细翼 + 内部孔洞 + 深色腿。 */
  't5-multi-bg'(W, H) {
    const c = createCanvas(W, H, 0x29c1);
    c.fill(0, 0, W, H, [232, 235, 238]);
    c.fill(0, 118, W, H, [205, 191, 168]);
    c.fill(160, 0, W, 118, [176, 186, 202]);
    c.fill(96, 60, 152, 132, [176, 36, 42]);
    c.mark(96, 60, 152, 132);
    c.fill(104, 132, 144, 162, [44, 46, 56]);
    c.mark(104, 132, 144, 162);
    c.fill(12, 92, 96, 94, [196, 48, 52]);
    c.mark(12, 92, 96, 94);
    c.fill(152, 92, 228, 94, [196, 48, 52]);
    c.mark(152, 92, 228, 94);
    c.fill(112, 84, 128, 96, [232, 235, 238]);
    c.unmark(112, 84, 128, 96);
    c.fill(96, 150, 156, 172, [190, 178, 158]);   // 台面阴影
    return {
      canvas: c,
      subject: [0.02, 0.22, 0.96, 0.72],
      probes: {
        body: [96, 60, 152, 132],
        leftWing: [12, 92, 96, 94],
        rightWing: [152, 92, 228, 94],
        hole: [112, 84, 128, 96],
        legs: [104, 132, 144, 162],
      },
      probeDir: { body: 'keep', leftWing: 'keep', rightWing: 'keep', hole: 'leak', legs: 'keep' },
      family: 't5',
      note: 'T5 多色背景场景的同几何副本（240×180），用于确认策略不在此场景退步',
    };
  },

  /** T5 `light-on-light` 的同几何副本（240×180）。 */
  't5-light-on-light'(W, H) {
    const c = createCanvas(W, H, 0x29c2);
    c.fill(0, 0, W, H, [238, 236, 230]);
    c.fill(0, 130, W, H, [222, 218, 208]);
    c.fill(88, 52, 156, 138, [250, 248, 244]);
    c.mark(88, 52, 156, 138);
    c.fill(12, 96, 88, 99, [250, 248, 244]);
    c.mark(12, 96, 88, 99);
    c.fill(156, 96, 232, 99, [250, 248, 244]);
    c.mark(156, 96, 232, 99);
    c.fill(112, 76, 132, 92, [238, 236, 230]);
    c.unmark(112, 76, 132, 92);
    return {
      canvas: c,
      subject: [0.02, 0.24, 0.96, 0.66],
      probes: {
        body: [88, 52, 156, 138],
        leftWing: [12, 96, 88, 99],
        rightWing: [156, 96, 232, 99],
        hole: [112, 76, 132, 92],
      },
      probeDir: { body: 'keep', leftWing: 'keep', rightWing: 'keep', hole: 'leak' },
      family: 't5',
      note: 'T5 浅色对浅色场景的同几何副本（240×180），用于确认策略不在此场景退步',
    };
  },

  /** 反例：没有 subject → 必须报 subject-missing 并降级。 */
  'neg-no-subject'(W, H) {
    const c = createCanvas(W, H, 0x29b1);
    c.fill(0, 0, W, H, [233, 234, 236]);
    c.fill(120, 70, 200, 160, [180, 60, 64]);
    c.mark(120, 70, 200, 160);
    c.light([0, 1], 0.06);
    c.noise(2.0);
    return {
      canvas: c,
      subject: null,
      probes: { body: [120, 70, 200, 160] },
      probeDir: { body: 'keep' },
      family: 'negative',
      note: '反例：清单没给 subject，位置先验失效，必须降级为 subject-missing',
    };
  },

  /** 反例：subject 覆盖整幅 → 必须报 subject-full-frame 并降级。 */
  'neg-full-frame'(W, H) {
    const c = createCanvas(W, H, 0x29b2);
    c.fill(0, 0, W, H, [233, 234, 236]);
    c.fill(120, 70, 200, 160, [180, 60, 64]);
    c.mark(120, 70, 200, 160);
    c.light([0, 1], 0.06);
    c.noise(2.0);
    return {
      canvas: c,
      subject: [0, 0, 1, 1],
      probes: { body: [120, 70, 200, 160] },
      probeDir: { body: 'keep' },
      family: 'negative',
      note: '反例：subject 覆盖整幅，框外没有背景环带，必须降级为 subject-full-frame',
    };
  },

  /** 反例：subject 框住的是一片纯背景（没有零件）→ 必须报前景塌缩/退化。 */
  'neg-all-background'(W, H) {
    const c = createCanvas(W, H, 0x29b3);
    c.fill(0, 0, W, H, PAPER);
    c.shade(160, 120, 64, 40, 0.90);
    // 零件在右下角、框外
    c.fill(240, 170, 300, 220, [190, 60, 64]);
    c.mark(240, 170, 300, 220);
    c.light([0, 1], 0.05);
    c.noise(2.0);
    return {
      canvas: c,
      subject: [0.12, 0.16, 0.34, 0.34],      // 只框住白纸
      probes: { boxOnly: [38, 38, 147, 120] },
      probeDir: { boxOnly: 'leak' },
      family: 'negative',
      note: '反例：粗框只框住背景，必须如实报退化/塌缩，不得返回高置信',
    };
  },

  /** 反例：模型出画 → 必须报 foreground-touches-border 且 crop.suspect。 */
  'neg-border-crop'(W, H) {
    const c = createCanvas(W, H, 0x29b4);
    c.fill(0, 0, W, H, [234, 235, 237]);
    c.fill(150, 60, W, 170, [176, 36, 42]);      // 右侧出画
    c.mark(150, 60, W, 170);
    c.light([0, 1], 0.06);
    c.noise(2.0);
    return {
      canvas: c,
      // 粗框右边界贴画面边缘（框外只剩上/下/左三条干净环带），框内模型必然出画
      subject: [0.35, 0.10, 0.65, 0.80],
      probes: { body: [150, 60, W, 170] },
      probeDir: { body: 'keep' },
      family: 'negative',
      note: '反例：模型出画，掩膜在出画侧必然被截断，必须如实报裁切',
    };
  },

  /** 反例：环带里另有一个杂物（键盘/手），背景模型会被污染 → 必须报环带泄漏/降级。 */
  'neg-cluttered-ring'(W, H) {
    const c = createCanvas(W, H, 0x29b5);
    c.fill(0, 0, W, H, [233, 234, 236]);
    c.fill(110, 70, 200, 150, [176, 36, 42]);    // 主体
    c.mark(110, 70, 200, 150);
    // 环带杂物：靠近主体框边缘的一块蓝灰物体（真实桌面上的键盘/水杯）
    c.fill(20, 20, 70, 96, [96, 112, 140]);
    c.light([0, 1], 0.05);
    c.noise(2.0);
    return {
      canvas: c,
      subject: [0.30, 0.22, 0.36, 0.42],
      probes: { body: [110, 70, 200, 150] },
      probeDir: { body: 'keep' },
      family: 'negative',
      note: '反例：环带里混入另一件杂物，背景模型被污染，必须如实报泄漏/降级',
    };
  },
};

/**
 * 造一张夹具（确定性 PNG + 精标真值）。
 *
 * @param {string} kind FIXTURE_KINDS 之一
 * @param {{width?: number, height?: number}} [opts] 默认 320×240
 * @returns {Promise<{kind: string, family: string, note: string, png: Buffer,
 *   w: number, h: number, truth: Uint8Array, subject: number[]|null,
 *   probes: object, probeDir: object}>}
 */
export async function buildFixture(kind, opts = {}) {
  const build = BUILDERS[kind];
  if (!build) throw new Error(`buildFixture：未知夹具 ${kind}（可选：${FIXTURE_KINDS.join(', ')}）`);
  const preset = FIXTURE_SIZES[kind] || [FIXTURE_W, FIXTURE_H];
  const w = Number.isFinite(opts.width) ? Math.round(opts.width) : preset[0];
  const h = Number.isFinite(opts.height) ? Math.round(opts.height) : preset[1];
  const built = build(w, h);
  const png = await sharp(built.canvas.rgba, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  return {
    kind,
    family: built.family,
    note: built.note,
    png,
    w,
    h,
    truth: built.canvas.truth,
    subject: built.subject,
    probes: built.probes,
    probeDir: built.probeDir,
  };
}

/** 真值掩膜编码成 0/255 单通道 PNG（便于人工核对夹具本身，不参与算法）。 */
export async function fixtureTruthPng(fixture) {
  const raw = Buffer.allocUnsafe(fixture.w * fixture.h);
  for (let i = 0; i < raw.length; i++) raw[i] = fixture.truth[i] ? 255 : 0;
  return sharp(raw, { raw: { width: fixture.w, height: fixture.h, channels: 1 } })
    .png({ compressionLevel: 9 }).toBuffer();
}

/**
 * 统一口径度量：把工作分辨率下的掩膜按最近邻回采样到夹具分辨率，再算 IoU 与逐探针比例。
 * 与 `test/general-foreground.test.mjs` 的 `measure()` 同数学口径（同样的最近邻采样），
 * 区别只在于这里返回结构化的 `probes` 与方向标注，避免"越高的数越好"这种误读。
 *
 * @param {Uint8Array} mask 1 = 前景
 * @param {number} w @param {number} h 掩膜尺寸
 * @param {object} fixture buildFixture 的返回值
 */
export function measureFixture(mask, w, h, fixture) {
  const { truth, w: W, h: H } = fixture;
  const at = (x, y) => {
    const sy = Math.min(h - 1, Math.floor((y * h) / H));
    const sx = Math.min(w - 1, Math.floor((x * w) / W));
    return mask[sy * w + sx] ? 1 : 0;
  };
  let inter = 0;
  let union = 0;
  let fg = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const a = truth[y * W + x];
      const b = at(x, y);
      if (a && b) inter++;
      if (a || b) union++;
      if (b) fg++;
    }
  }
  const probes = {};
  for (const [name, [x0, y0, x1, y1]] of Object.entries(fixture.probes || {})) {
    let on = 0;
    let tot = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        tot++;
        on += at(x, y);
      }
    }
    probes[name] = tot ? +(on / tot).toFixed(4) : null;
  }
  const holes = holeStats(mask, w, h);
  return {
    iou: +(union ? inter / union : 1).toFixed(4),
    probes,
    probeDir: fixture.probeDir || {},
    fgRatio: +(fg / (W * H)).toFixed(4),
    holes: holes.holes,
    holeRatio: +holes.ratio.toFixed(4),
  };
}

export default { FIXTURE_W, FIXTURE_H, FIXTURE_KINDS, TARGET_KINDS, T5_KINDS, NEGATIVE_KINDS, buildFixture, fixtureTruthPng, measureFixture };
