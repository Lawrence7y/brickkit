/**
 * @fileoverview 低对比度 / 白底白件照片的**选择性**掩膜增强通道（opt-in，纯观测、无真值、确定性）。
 *
 * ── 为什么需要它（Phase 13 包 B 的归因结论，本包的修复目标）──────────────────────
 * `bench/fixtures/60239-synthetic-photos` 的主体是**白色车身（`L*≈89–99`）拍在纯白背景
 * （`L*≈100`）**上。现有掩膜（`src/core/diff/mask-extract.js`，本包**冻结不可改**）的
 * 判据是「与四条边背景基准的 Lab 色差 > 容差才算前景」，于是：
 *   · 白色车身与背景的色差常常只有 `0.3–3`，远低于最小容差 `18`，车身**整块被判成背景**；
 *   · 只有蓝条纹、红尾灯、橙色路障锥、深色轮胎这些**有颜色**的零件被抽出；
 *   · 逐视角对完美投影的召回只有 `19%–63%`，`carveVisualHull` 的 3D IoU 因此只有 `0.0611`。
 * 这不是几何/投影缺陷（同样几何下给完美掩膜，IoU 可达 `0.5217`），是**上游掩膜的能力边界**。
 *
 * ── 为什么必须是显式 opt-in，且默认路径逐位不变 ────────────────────────────────
 * 两条硬约束决定了它不能改默认行为：
 *   1. `src/core/diff/mask-extract.js` 被 `bench/manifests/lantern-gt.v1.json`
 *      冻结了代码哈希（`diffMaskExtract`），且本包不允许修改它；
 *   2. `bench/fixtures/part-f1-ceilings.v1.json` 冻结了 `60239` 在**默认参数**下的
 *      `reachColor >= 7 / partColorMax >= 0.143`，`test/phase13-low-elevation-visual-hull.test.mjs`
 *      的 `P13B.4` / `P13B.6` 也直接断言默认参数下的既有数值。
 * 因此本模块只在调用方**显式**传 `lowContrastRescue: true` 时才被调用
 * （`photo-io.js` 的 `extractMaskWithRescue` / `readPhotoMask`，以及 CLI 的 `--low-contrast-mask`）。
 * 默认 `false` 时，`photo-io.js` 连本模块都不会 import 到调用点之外——更不会调用它，
 * 掩膜与旧实现逐像素相同（`test/phase15-low-contrast-mask-and-fast-test.test.mjs` 的
 * 「默认关闭逐像素零变化」用例把这一条钉死）。
 *
 * ── 算法（纯通用图像算法，零套装名/套装号硬编码）───────────────────────────────
 *  1. **亮背景门禁**（fail-closed 第一道）：只从**外带像素**（四周 `1.2%` 边宽）估背景，
 *     要求「中位明度 `L* >= 85`」+「中位彩度 `<= 12`」+「外带 `>=90%` 像素与基准色差 `<= 2.5`」
 *     +「外带色差 `p95 <= 4`」。任何一条不成立就**直接拒收**——桌面木纹、键盘、暖光、渐变背景
 *     全部落在这一关之外（实测 lantern `L*≈68`、cottage/mecha `L*≈52` + 彩度 `37`，全部拒收）。
 *  2. **背景相似度场** `d(i)`：逐像素到背景基准的 Lab 欧氏距离。
 *     白件 `L*≈81–99` 与纯白 `100` 的距离通常在 `1–6`，而深色件/条纹是 `30–90`，
 *     所以这个量能把「白件 vs 白背景」从「其它零件」里单独区分出来。
 *  3. **边缘屏障**：`baseMask` 的像素 + 明度 Sobel 梯度 `>= edgeT` 的像素构成屏障，
 *     其中 `edgeT = max(1.5, 外带梯度 p99 × 3 + 0.4)`——阈值由**该图背景自身的噪声水平**
 *     标定，而不是写死一个绝对数（合成渲染的外带梯度 `p99 ≈ 0`，所以门槛落到 `1.5`；
 *     真实照片背景更脏，门槛会自动抬高，从而更保守）。
 *  4. **保守连通生长**：从画面四边洪泛，只穿过「非屏障 且 `d(i) < weakTol`」的像素
 *     （`weakTol = max(1.2, 外带色差 p99 × 1.6 + 0.3)`）。凡是**洪泛到不了**的像素即判前景：
 *     也就是「被零件的边缘/色块围住的、颜色又接近背景的区域」——这正是白车身、白砖的区域。
 *     封闭性是本算法的核心：它不会把**与背景连通的**区域吸进前景（fail-closed 的关键），
 *     也不会因为某个零件整体颜色接近背景就无边界地蔓延（生长必须贴着已有屏障）。
 *  5. **碎片清理**：面积小于 `max(24, 0.06%·像素数)` 且**不与 baseMask 连通**的孤立小块剔除，
 *     避免背景纹理中的零星暗点被闭进前景。
 *
 *  当整幅外带未通过亮背景门禁时，可以从 `subject` 框的内环复核纸面。框内允许有限的
 *  线性明度变化，并逐边核对拟合后的均匀度。抠图在独立的裁切画布上完成，原框外掩膜原样保留。
 *
 * ── 护栏（全部实测，见 `test/phase15-low-contrast-mask-and-fast-test.test.mjs`）────────
 *   · 非亮背景 → `not-bright-bg`；背景有彩（彩度 > 12）→ `bg-chroma-too-high`；
 *   · 背景不均匀（外带同色占比 < 0.90）→ `bg-not-uniform`；背景噪声大（色差 p95 > 4）→ `bg-noisy`；
 *   · 前景占比 `> 0.75` → `over-absorbed`（整片背景被吸成前景）；
 *   · 前景占比 `< 0.005` → `too-sparse`（什么都没恢复出来）；
 *   · 增量像素 `<= 0` → `no-recovery`（纯白空白图就是这一类：洪泛走遍全图、只剩 baseMask 原样，
 *     没有任何低对比度区域被恢复。既然用户显式打开了增强，就该如实报告「这张图无区域可恢复」，
 *     而不是给一个空操作打绿）；
 *   · 纯白空白图：四边洪泛会走遍全图 → 前景为空 → `too-sparse`，**不会**把白背景当前景；
 *   · 纯色噪点图：外带同色占比 / 色差 p95 先行拒收。
 *
 * ── 确定性 ──────────────────────────────────────────────────────────────────
 * 全流程只有整数/浮点算术与固定顺序的 BFS，无随机数、无时间戳、无外部 I/O；
 * 同一张图同一组参数必然得到逐位相同的掩膜。
 */

import { rgbaToLab, foregroundComponents, classifyFragmentation } from '../diff/mask-extract.js';

/** 亮背景门禁阈值。集中在一处，测试据此钉住行为（不要散落在代码里）。 */
export const LOW_CONTRAST_GUARDS = Object.freeze({
  edgeBandRatio: 0.012,     // 外带宽度占短边的比例（估计背景用）
  minBgL: 85,               // 背景中位明度下限（纯白 L*=100，白纸 L*≈92）
  maxBgChroma: 12,          // 背景中位彩度上限
  minBgUniformity: 0.90,    // 外带中与基准色差 ≤ uniformityTol 的像素占比下限
  uniformityTol: 2.5,
  maxBgDP95: 4,             // 外带色差 p95 上限（背景噪声）
  edgeTFloor: 1.5,          // 边缘屏障梯度绝对下限
  edgeTMul: 3,              // 边缘屏障 = 外带梯度 p99 × 该倍数 …
  edgeTBias: 0.4,           // … 再加该偏置
  weakTolFloor: 1.2,        // 背景相似度生长门槛下限
  weakTolMul: 1.6,          // 生长门槛 = 外带色差 p99 × 该倍数 …
  weakTolBias: 0.3,         // … 再加该偏置
  minSpeckleRatio: 0.0006,  // 孤立小块面积 = 像素数 × 该比例（下限 24 px）
  minSpeckleAbs: 24,
  maxFgRatio: 0.75,         // 前景占比上限（超过即判「把背景吸进来了」）
  minFgRatio: 0.005,        // 前景占比下限（低于即判「什么都没恢复」）
});

const SUBJECT_RING_GUARDS = Object.freeze({
  minMedianL: 70,
  minBrightL: 78,        // 曝光偏暗时，内环高分位仍须明亮
  minDarkL: 60,
  maxLightSpan: 20,      // 限制整体照明落差
  uniformityTol: 5,
  maxDP95: 5.5,
  shadowMinDrop: 6,      // 纸面同色且中等幅度变暗，到达这一范围可能是投影
  shadowMaxDrop: 32,
  shadowChromaTol: 8,
});

/** 中位数（自适应顺序统计，避免依赖数组已排序）。 */
function medianOf(list) {
  if (!list.length) return 0;
  const a = list.slice().sort((x, y) => x - y);
  return a[a.length >> 1];
}

/** 分位数（0..1，含端点）。 */
function percentileOf(list, q) {
  if (!list.length) return 0;
  const a = list.slice().sort((x, y) => x - y);
  const idx = Math.min(a.length - 1, Math.max(0, Math.floor(a.length * q)));
  return a[idx];
}

/** 明度 Sobel 梯度幅度（只取 L 通道：白件 vs 白背景的差异几乎全在明度轴上）。 */
function luminanceGradient(lab, w, h) {
  const n = w * h;
  const grad = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) {
    const r0 = (y - 1) * w;
    const r1 = y * w;
    const r2 = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const L = (row, col) => lab[(row + col) * 3];
      const gx = (L(r0, x + 1) + 2 * L(r1, x + 1) + L(r2, x + 1))
        - (L(r0, x - 1) + 2 * L(r1, x - 1) + L(r2, x - 1));
      const gy = (L(r2, x - 1) + 2 * L(r2, x) + L(r2, x + 1))
        - (L(r0, x - 1) + 2 * L(r0, x) + L(r0, x + 1));
      grad[r1 + x] = Math.hypot(gx, gy) / 8;
    }
  }
  return grad;
}

/** 剔除无基准支撑的小块。主体框分支只恢复与基准前景相连的分量。 */
function dropUnsupportedSpecks(mask, baseMask, w, h, requireSupport) {
  const n = w * h;
  const minArea = requireSupport ? n + 1 : Math.max(LOW_CONTRAST_GUARDS.minSpeckleAbs,
    Math.round(n * LOW_CONTRAST_GUARDS.minSpeckleRatio));
  const seen = new Uint8Array(n);
  const queue = new Int32Array(n);
  let dropped = 0;
  for (let s = 0; s < n; s++) {
    if (!mask[s] || seen[s]) continue;
    let qh = 0;
    let qt = 0;
    queue[qt++] = s;
    seen[s] = 1;
    let hasBase = false;
    while (qh < qt) {
      const cur = queue[qh++];
      if (baseMask[cur]) hasBase = true;
      const cx = cur % w;
      const visit = (j) => { if (mask[j] && !seen[j]) { seen[j] = 1; queue[qt++] = j; } };
      if (cx > 0) visit(cur - 1);
      if (cx < w - 1) visit(cur + 1);
      if (cur >= w) visit(cur - w);
      if (cur + w < n) visit(cur + w);
    }
    if (!hasBase && qt < minArea) {
      for (let k = 0; k < qt; k++) mask[queue[k]] = 0;
      dropped++;
    }
  }
  return dropped;
}

/**
 * 低对比度 / 白底白件掩膜增强（纯函数，opt-in）。
 *
 * @param {object} input
 * @param {Uint8Array} [input.rgba]  解码后的 RGBA（与 `w*h*4` 等长）；`lab` 缺省时据此换算
 * @param {Float32Array|number[]} [input.lab]  预先算好的 Lab（`w*h*3`），优先使用
 * @param {number} input.w
 * @param {number} input.h
 * @param {Uint8Array} input.baseMask  原掩膜（1 = 前景）；本函数只**扩增**，不会把它的前景改回背景
 * @param {number[]} [input.subject]  归一化 [x,y,w,h]，用于整幅亮背景门禁失败后的框内复核
 * @param {object} [input.opts]  覆盖 `LOW_CONTRAST_GUARDS` 中的同名键（仅测试/调参用）
 * @returns {{accepted:boolean, reason?:string, mask?:Uint8Array, bgRatio?:number,
 *            components?:object, fragmentation?:object, stats:object}}
 *   `accepted:false` 时 `stats.reason` 说明拒收原因，调用方必须原样沿用 `baseMask`。
 */
export function rescueLowContrastMask({ rgba = null, lab = null, w, h, baseMask, subject = null, opts = {} } = {}) {
  const G = { ...LOW_CONTRAST_GUARDS, ...opts };
  const guard = (key) => (Number.isFinite(Number(opts[key])) ? Number(opts[key]) : G[key]);

  if (!baseMask || !w || !h) {
    return { accepted: false, reason: 'invalid-input', stats: { reason: 'invalid-input' } };
  }
  const n = w * h;
  const labArr = lab || (rgba ? rgbaToLab(rgba, n) : null);
  if (!labArr || labArr.length < n * 3) {
    return { accepted: false, reason: 'no-pixels', stats: { reason: 'no-pixels' } };
  }

  const outer = rescueInFrame(labArr, w, h, baseMask, guard);
  if (!outer.backgroundRejected || !subject) return outer.result;
  const rect = subjectRect(subject, w, h);
  if (!rect) return outer.result;
  return rescueSubjectRing(labArr, w, h, baseMask, rect, guard, outer.result.reason);
}

/** 仅取像素中心在框内的像素，旋转后仍按相同规则包含边界像素。 */
function subjectRect(subject, w, h) {
  if (!Array.isArray(subject) || subject.length !== 4 || !subject.every(Number.isFinite)) return null;
  const [x, y, dw, dh] = subject;
  const lower = (v, size) => Math.max(0, Math.ceil(v * size - 0.5 - 1e-9));
  const upper = (v, size) => Math.min(size, Math.floor(v * size + 0.5 + 1e-9));
  const x0 = lower(x, w), x1 = upper(x + dw, w);
  const y0 = lower(y, h), y1 = upper(y + dh, h);
  if (x1 - x0 < 9 || y1 - y0 < 9) return null;
  return { x0, y0, w: x1 - x0, h: y1 - y0 };
}

function rescueSubjectRing(lab, w, h, baseMask, rect, guard, outerReason) {
  const { x0, y0, w: cw, h: ch } = rect;
  const croppedLab = new Float32Array(cw * ch * 3);
  const croppedBase = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    const start = (y0 + y) * w + x0;
    const row = y * cw;
    croppedLab.set(lab.slice(start * 3, (start + cw) * 3), row * 3);
    croppedBase.set(baseMask.subarray(start, start + cw), row);
  }
  const context = { scope: 'subject-ring', outerReason };
  const { result } = rescueInFrame(croppedLab, cw, ch, croppedBase, guard, context);
  if (!result.accepted) return result;

  const mask = baseMask.slice();
  for (let y = 0; y < ch; y++) {
    mask.set(result.mask.subarray(y * cw, (y + 1) * cw), (y0 + y) * w + x0);
  }
  const baseFg = baseMask.reduce((count, pixel) => count + (pixel ? 1 : 0), 0);
  const newFg = baseFg + result.stats.addedPixels;
  const fgRatio = newFg / (w * h);
  const components = foregroundComponents(mask, w, h, { fgIsOne: true });
  const fragmentation = classifyFragmentation(components);
  return {
    ...result,
    mask, bgRatio: 1 - fgRatio, components, fragmentation,
    stats: {
      ...result.stats,
      subjectFgRatio: result.stats.fgRatio,
      baseFg, newFg, fgRatio: +fgRatio.toFixed(4),
      growth: +(newFg / Math.max(1, baseFg)).toFixed(3),
      components: components.count, main: +components.main.toFixed(3), verdict: fragmentation.verdict,
    },
  };
}

/** 内环关于框中心对称，X/Y 的最小二乘斜率可分别求解。只校正 L，a/b 仍须均匀。 */
function fitRingLight(lab, indices, w, h) {
  let sumL = 0, xx = 0, yy = 0, xL = 0, yL = 0;
  for (const i of indices) {
    const x = (i % w) / (w - 1) - 0.5;
    const y = Math.floor(i / w) / (h - 1) - 0.5;
    const L = lab[i * 3];
    sumL += L;
    xx += x * x;
    yy += y * y;
    xL += x * L;
    yL += y * L;
  }
  return { center: sumL / indices.length, dx: xL / xx, dy: yL / yy };
}

function rescueInFrame(labArr, w, h, baseMask, guard, context = null) {
  const n = w * h;
  // ── 1) 亮背景门禁 ────────────────────────────────────────────────────────
  const band = Math.max(2, Math.round(Math.min(w, h) * guard('edgeBandRatio')));
  const bandIdx = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < band || x >= w - band || y < band || y >= h - band) bandIdx.push(y * w + x);
    }
  }
  const bandL = bandIdx.map((i) => labArr[i * 3]);
  const bgL = medianOf(bandL);
  const bgA = medianOf(bandIdx.map((i) => labArr[i * 3 + 1]));
  const bgB = medianOf(bandIdx.map((i) => labArr[i * 3 + 2]));
  const bgChroma = Math.hypot(bgA, bgB);
  const light = context ? fitRingLight(labArr, bandIdx, w, h) : null;

  const ring = SUBJECT_RING_GUARDS;
  const dist = new Float32Array(n);
  const shadow = light ? new Uint8Array(n) : null;
  for (let i = 0; i < n; i++) {
    const expectedL = light
      ? light.center + light.dx * ((i % w) / (w - 1) - 0.5) + light.dy * (Math.floor(i / w) / (h - 1) - 0.5)
      : bgL;
    const dl = labArr[i * 3] - expectedL;
    const da = labArr[i * 3 + 1] - bgA;
    const db = labArr[i * 3 + 2] - bgB;
    dist[i] = Math.sqrt(dl * dl + da * da + db * db);
    if (shadow && dl <= -ring.shadowMinDrop && dl >= -ring.shadowMaxDrop
      && Math.hypot(da, db) <= ring.shadowChromaTol) shadow[i] = 1;
  }
  const bandDist = bandIdx.map((i) => dist[i]);
  const uniformityTol = context ? SUBJECT_RING_GUARDS.uniformityTol : guard('uniformityTol');
  const uniformity = (samples) => samples.filter((d) => d <= uniformityTol).length / samples.length;
  const bgUniformity = uniformity(bandDist);
  const bgDP95 = percentileOf(bandDist, 0.95);
  const bgDP99 = percentileOf(bandDist, 0.99);

  const stats = {
    ...context,
    reason: 'ok',
    band,
    bgL: +bgL.toFixed(2),
    bgChroma: +bgChroma.toFixed(2),
    bgUniformity: +bgUniformity.toFixed(3),
    bgDP95: +bgDP95.toFixed(3),
    bgDP99: +bgDP99.toFixed(3),
  };

  const reject = (reason, backgroundRejected = false) => ({
    backgroundRejected,
    result: { accepted: false, reason, stats: { ...stats, reason } },
  });

  const minL = context ? ring.minMedianL : guard('minBgL');
  if (!(bgL >= minL)) return reject('not-bright-bg', true);
  if (!(bgChroma <= guard('maxBgChroma'))) return reject('bg-chroma-too-high', true);
  if (light) {
    const bright = percentileOf(bandL, 0.95);
    const dark = percentileOf(bandL, 0.05);
    const span = Math.max(bright - dark, Math.abs(light.dx) + Math.abs(light.dy));
    stats.bgLightSpan = +span.toFixed(2);
    if (!(bright >= ring.minBrightL && dark >= ring.minDarkL)) return reject('not-bright-bg', true);
    if (!(span <= ring.maxLightSpan)) return reject('bg-not-uniform', true);

    // 逐边检查，避免少量桌面杂物被其它较长的白纸边稀释。
    const sides = [[], [], [], []];
    for (const i of bandIdx) {
      const x = i % w, y = Math.floor(i / w);
      if (y < band) sides[0].push(dist[i]);
      if (y >= h - band) sides[1].push(dist[i]);
      if (x < band) sides[2].push(dist[i]);
      if (x >= w - band) sides[3].push(dist[i]);
    }
    for (const side of sides) {
      if (!(uniformity(side) >= guard('minBgUniformity'))) return reject('bg-not-uniform', true);
      if (!(percentileOf(side, 0.95) <= ring.maxDP95)) return reject('bg-noisy', true);
    }
  } else {
    if (!(bgUniformity >= guard('minBgUniformity'))) return reject('bg-not-uniform', true);
    if (!(bgDP95 <= guard('maxBgDP95'))) return reject('bg-noisy', true);
  }

  // ── 2) 边缘屏障与生长门槛（由该图背景噪声标定）────────────────────────────
  const grad = luminanceGradient(labArr, w, h);
  const bandGrad = [];
  for (let x = band; x < w - band; x++) {
    bandGrad.push(grad[band * w + x], grad[(h - 1 - band) * w + x]);
  }
  for (let y = band + 1; y < h - 1 - band; y++) {
    bandGrad.push(grad[y * w + band], grad[y * w + (w - 1 - band)]);
  }
  const bgGradP99 = percentileOf(bandGrad, 0.99);
  const edgeT = Math.max(guard('edgeTFloor'), bgGradP99 * guard('edgeTMul') + guard('edgeTBias'));
  const weakTolMul = light ? 1 : guard('weakTolMul');
  const weakTol = Math.max(guard('weakTolFloor'), bgDP99 * weakTolMul + guard('weakTolBias'));
  stats.bgGradP99 = +bgGradP99.toFixed(3);
  stats.edgeT = +edgeT.toFixed(2);
  stats.weakTol = +weakTol.toFixed(2);

  // ── 3) 从四边洪泛：只穿过「非屏障 且 颜色接近背景」的像素 ─────────────────
  const barrier = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (baseMask[i]) barrier[i] = 1;
      else if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && grad[i] >= edgeT) barrier[i] = 1;
    }
  }
  const outside = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0;
  let qt = 0;
  const push = (i, seed = false) => {
    // 框内沿边缘和基准掩膜分界。亮度拟合只确认纸面入口，避免纸面渐变在框内形成第二道假屏障。
    if (outside[i] || barrier[i] || ((!light || seed) && !(dist[i] < weakTol))) return;
    outside[i] = 1;
    queue[qt++] = i;
  };
  for (let x = 0; x < w; x++) { push(x, true); push((h - 1) * w + x, true); }
  for (let y = 1; y < h - 1; y++) { push(y * w, true); push(y * w + (w - 1), true); }
  while (qh < qt) {
    const cur = queue[qh++];
    const cx = cur % w;
    if (cx > 0) push(cur - 1);
    if (cx < w - 1) push(cur + 1);
    if (cur >= w) push(cur - w);
    if (cur + w < n) push(cur + w);
  }

  const mask = new Uint8Array(n);
  // 环带分支的中等暗度同色区可能是紧贴主体的投影，不能仅凭洪泛没到达就当成零件。
  for (let i = 0; i < n; i++) mask[i] = outside[i] || (shadow?.[i] && !baseMask[i]) ? 0 : 1;
  const specklesDropped = dropUnsupportedSpecks(mask, baseMask, w, h, !!context);

  // ── 4) 采纳闸门 ────────────────────────────────────────────────────────
  let fgCount = 0;
  let baseFg = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i]) fgCount++;
    if (baseMask[i]) baseFg++;
  }
  const fgRatio = fgCount / n;
  const components = foregroundComponents(mask, w, h, { fgIsOne: true });
  const fragmentation = classifyFragmentation(components);
  stats.baseFg = baseFg;
  stats.newFg = fgCount;
  stats.fgRatio = +fgRatio.toFixed(4);
  stats.growth = +(fgCount / Math.max(1, baseFg)).toFixed(3);
  stats.specklesDropped = specklesDropped;
  stats.components = components.count;
  stats.main = +components.main.toFixed(3);
  stats.verdict = fragmentation.verdict;

  if (!(fgRatio <= guard('maxFgRatio'))) return reject('over-absorbed');
  if (!(fgRatio >= guard('minFgRatio'))) return reject('too-sparse');
  // 增量护栏：纯白空白图这类「洪泛走遍全图、只剩 baseMask 原样一块」的输入，
  // 前景占比与连通性都能过，但**什么也没恢复出来**。既然用户显式打开了增强通道，
  // 就该如实告诉他「这张图没有需要/可以恢复的低对比度区域」，而不是给一个空操作打绿。
  // 判据同时看「增量像素数」与「相对基线的最小增长」，两者都是 0 才算空操作。
  const addedPixels = fgCount - baseFg;
  stats.addedPixels = addedPixels;
  if (addedPixels <= 0) return reject('no-recovery');

  return {
    result: { accepted: true, mask, bgRatio: 1 - fgRatio, components, fragmentation, stats },
  };
}
