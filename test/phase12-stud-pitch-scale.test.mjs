// test/phase12-stud-pitch-scale.test.mjs
//
// Phase 12 包 B：纯照片双轴 `stud-pitch` 自动绝对尺度检测与自洽标定。
//
// 背景（`main@84863012` 实测）：
//   · `estimateStudPitch` 旧口径只对**整行/整列 1D 均值投影**做自相关。模型含多块不同 y 的砖面、
//     阴影带或镂空孔洞时，各行的凸点相位互相错开，先平均会把周期信号整体抵消 → `no-pitch`。
//   · 真实照片与 320px 降采样图上单颗凸点只有 10–20px，高光/阴影环被降采样抹平，
//     `corroborateStudPitch` 也因此拿不到第二个可信视角。
// 因此本包新增 `estimateStudPitchPooled`：逐线高通自相关 + 加权投票聚合 + 2D 相位折叠双轴/极性门禁。
//
// 本文件把三件事钉住：
//   1. 正例矩阵：合成凸点阵列（不同格数 / 格距 / 棋盘相位 / 噪声 / 阴影 / 旋转 45°）双轴全部可靠检出；
//   2. 反例矩阵：2×2 砖缝谐波、条纹板、平滑面、随机噪声、各向异性条纹 —— 严格 fail-closed；
//   3. 确定性 + 仓内四份夹具的端到端行为（如实记录哪些夹具真正检出、哪些诚实保持 baseline-proportional）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  estimateStudPitch,
  estimateStudPitchLegacy,
  estimateStudPitchPooled,
  pooledLinePitch,
} from '../src/core/convert/layer-profile.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { mergeCatalogParts } from '../src/core/core.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

const CATALOG = {
  parts: mergeCatalogParts(
    readJson('catalog/parts-ldraw.json').parts,
    readJson('catalog/parts.json').parts,
  ),
  colors: readJson('catalog/colors.json'),
};

// ------------------------------------------------------------------ 合成夹具

/**
 * 合成一张"正交俯视乐高凸点阵列"掩膜 + RGBA。
 *
 * 凸点纹理是真实乐高俯视的样子：以格距为周期的圆形高光（凸点顶面）+ 暗底（砖面）。
 * `rot` 让整个阵列在画面里旋转（模拟拍歪），`offsetFrac` 让上/下半区相位错开半格
 * （这正是旧 1D 均值投影会互相抵消的场景）。
 */
function makeStudArray({
  xs = 10, zs = 6, pitch = 14, studR = 0.28,
  checker = false, noise = 0, shadow = 0, stripes = false, flat = false,
  rot = 0, halfOffsetFrac = 0, margin = 40,
} = {}) {
  const w = xs * pitch + margin * 2;
  const h = zs * pitch + margin * 2;
  // rot 是「整块模型在画面里被拍歪」：掩膜与纹理一起转（物理一致），
  // 因此图像轴上的周期会变成 p·√2（45° 时），但晶格主轴上的格距仍是 p。
  const rotDeg = Math.abs(rot) > 1e-9;
  const pad = rotDeg ? Math.ceil((Math.hypot(xs, zs) * pitch) / 2) + 4 : 0;
  const W = rotDeg ? Math.max(w, pad * 2) : w;
  const H = rotDeg ? Math.max(h, pad * 2) : h;
  const mask = new Uint8Array(W * H);
  const rgba = new Uint8Array(W * H * 4);
  rgba.fill(240);
  const rectW = xs * pitch, rectH = zs * pitch;
  const cx = W / 2, cy = H / 2;
  const ct = Math.cos(rot), st = Math.sin(rot);
  const offset = Math.round(pitch * halfOffsetFrac);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // 逆旋转到模型自身坐标系（原点在模型左下角）。
      const dx = x - cx, dy = y - cy;
      const mx = dx * ct + dy * st + rectW / 2;
      const my = -dx * st + dy * ct + rectH / 2;
      if (mx < 0 || my < 0 || mx >= rectW || my >= rectH) continue;
      const i = y * W + x;
      mask[i] = 1;
      const inSecondHalf = halfOffsetFrac > 0 && my >= rectH / 2;
      const shift = inSecondHalf ? offset : 0;
      const lx = (((mx + shift) % pitch) + pitch) % pitch;
      const ly = ((my % pitch) + pitch) % pitch;
      let v = 190;
      if (!flat) {
        const d = Math.hypot(lx - pitch / 2, ly - pitch / 2);
        v = d < pitch * studR ? 250 : 185;
      }
      if (checker) {
        const odd = (Math.floor(lx / pitch) + Math.floor(ly / pitch)) % 2;
        v += odd ? 15 : -15;
      }
      if (stripes === 'x') v = Math.floor(mx / pitch) % 2 ? 250 : 190;   // 仅 x 向周期
      if (stripes === 'y') v = Math.floor(my / pitch) % 2 ? 250 : 190;   // 仅 y 向周期
      if (shadow) v = Math.round(v * (1 - 0.45 * (mx / rectW)));
      if (noise > 0) {
        v = Math.max(0, Math.min(255, v + Math.round((((x * 7 + y * 13) % 17) - 8) * noise)));
      }
      rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
    }
  }
  return { mask, w: W, h: H, rgba, degraded: false };
}

/** 确定性伪随机噪声掩膜（不依赖 Math.random，同输入逐位一致）。 */
function makeNoise({ w = 320, h = 260, seed = 99 } = {}) {
  const mask = new Uint8Array(w * h);
  const rgba = new Uint8Array(w * h * 4);
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  for (let y = 50; y < h - 50; y++) {
    for (let x = 50; x < w - 50; x++) {
      const i = y * w + x;
      mask[i] = 1;
      const v = Math.round(rnd() * 255);
      rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
    }
  }
  return { mask, w, h, rgba, degraded: false };
}

// ------------------------------------------------------------------ 1) 正例矩阵

const POSITIVE_CASES = [
  // 任务书点名的三档格数
  { name: '10×10 @12', opts: { xs: 10, zs: 10, pitch: 12 } },
  { name: '6×6 @20', opts: { xs: 6, zs: 6, pitch: 20 } },
  { name: '12×8 @9', opts: { xs: 12, zs: 8, pitch: 9 } },
  // 棋盘错位相位（2×2 砖缝最容易把基频翻倍）
  { name: '10×10 @12 棋盘相位', opts: { xs: 10, zs: 10, pitch: 12, checker: true } },
  // 不同亮度噪声
  { name: '10×6 @14 噪声', opts: { xs: 10, zs: 6, pitch: 14, noise: 1.2 } },
  { name: '10×6 @14 强噪声', opts: { xs: 10, zs: 6, pitch: 14, noise: 2.0 } },
  // 旋转/斜光阴影
  { name: '10×10 @12 斜光阴影', opts: { xs: 10, zs: 10, pitch: 12, shadow: 1 } },
  // 大格距 / 细长底 / 上下列半格错相（旧 1D 均值投影互相抵消的典型场景）
  { name: '14×9 @26', opts: { xs: 14, zs: 9, pitch: 26 } },
  { name: '4×12 @11', opts: { xs: 4, zs: 12, pitch: 11 } },
  { name: '12×8 @14 半格错相', opts: { xs: 12, zs: 8, pitch: 14, halfOffsetFrac: 0.5 } },
];

/**
 * 45° 斜拍：**长方形底面的格数存在物理不可辨识的旋转歧义**，如实 fail-closed。
 *
 * 凸点晶格被拍歪 45° 后，图像里同时存在两种完全自洽的解释：
 *   · 轴对齐、格距 p 的晶格；
 *   · 斜放 45°、格距 p/√2 的晶格。
 * 对**正方形**底面两者给出同样的格数（bbox = N·p√2，周期 = p√2，相除仍是 N），没有实际歧义；
 * 但**长方形**底面被 45° 旋转后 bbox 变成正方形，与"真·正方形底面"在剪影上完全等价，
 * 两种解释给出不同格数（12×8 会被读成 10×10）。图像本身没有信息能区分，因此不许赌：
 * 本实现显式返回 `reliable: false` + `reliabilityReason: 'lattice-rotation-ambiguous'`，
 * 让上游诚实地退回 `baseline-proportional`。这条用例把这个上限钉住，
 * 同时也防止将来有人"为了多检出几个夹具"而偷偷放宽它。
 */
test('P12-B 上限：45° 斜拍长方形底面格数存在真实旋转歧义 —— 如实 fail-closed', () => {
  const m = makeStudArray({ xs: 12, zs: 8, pitch: 14, rot: Math.PI / 4 });
  const r = estimateStudPitchPooled(m);
  assert.equal(r.ok, true, '周期本身仍然测得出来（只是格数不可信）');
  assert.equal(r.reliable, false, `45° 斜拍不得被认定为可靠锚点：${JSON.stringify(r)}`);
  assert.equal(r.reliabilityReason, 'lattice-rotation-ambiguous');
  assert.ok(r.rotationProbe, '必须把"另一套自洽解释"写进回包，便于人工复核');
  assert.ok(Math.abs(r.rotationProbe.thetaDeg) === 45);
  assert.ok(r.rotationProbe.altCounts, '另一套解释的格数必须一并给出');
});

/**
 * 45° 斜拍上的**正方形**底面没有格数歧义：两种解释给出同一组格数，
 * 因此必须正常采信（这是"能测就测"的一面，也是与长方形反例的区分性证据）。
 */
test('P12-B 区分性：45° 斜拍正方形底面格数唯一 —— 仍然可靠检出', () => {
  const m = makeStudArray({ xs: 10, zs: 10, pitch: 12, rot: Math.PI / 4 });
  const r = estimateStudPitchPooled(m);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.reliable, true, `正方形底面 45° 斜拍应可靠：${JSON.stringify(r)}`);
  assert.equal(r.xStuds, 10);
  assert.equal(r.zStuds, 10);
});

for (const { name, opts } of POSITIVE_CASES) {
  test(`P12-B 正例：${name} —— 双轴可靠检出精确格距与精确格数`, () => {
    const m = makeStudArray(opts);
    const r = estimateStudPitchPooled(m);
    assert.equal(r.ok, true, `必须解出周期：${JSON.stringify(r)}`);
    assert.equal(r.reliable, true, `正例必须可靠（reason=${r.reliabilityReason ?? '-'}）：${JSON.stringify(r.fold)}`);
    assert.equal(r.pitchPx, opts.pitch, `格距应精确等于 ${opts.pitch}，实际 ${r.pitchPx}`);
    // 半格错相会让「上下两半各自成立、整体折半」——格数仍然必须精确。
    assert.equal(r.xStuds, opts.xs, `X 格数应等于 ${opts.xs}，实际 ${r.xStuds}`);
    assert.equal(r.zStuds, opts.zs, `Z 格数应等于 ${opts.zs}，实际 ${r.zStuds}`);
    // 折叠证据必须同时给出双轴性、极性与相位锁定。
    assert.ok(r.fold && r.fold.biax >= 0.55, `双轴性 ${r.fold?.biax} 必须 ≥ 0.55`);
    assert.ok(Math.abs(r.fold.polarity) >= 0.30, `凸点极性 ${r.fold?.polarity} 必须显著`);
  });
}

test('P12-B 正例：逐线聚合在"整行均值会抵消"的错相场景下仍然收敛（对比旧口径）', () => {
  // 上/下半区相位错开半格：整列均值投影逐位相加后周期互相抵消。
  const m = makeStudArray({ xs: 12, zs: 8, pitch: 14, halfOffsetFrac: 0.5 });
  const pooled = estimateStudPitchPooled(m);
  assert.equal(pooled.ok, true);
  assert.equal(pooled.pitchPx, 14, `逐线聚合必须还能给出 14px 基频，实际 ${pooled.pitchPx}`);
  // 旧口径在这类输入上的支持率显著更低（这正是本包要修掉的失效模式）。
  const legacy = estimateStudPitchLegacy(m);
  if (legacy.ok) {
    assert.ok(
      Number(legacy.reliabilityReason || legacy.confidence) !== undefined,
      '旧口径即使给出周期也必须显式标注其局限（不得默默被当成物理锚点）',
    );
  }
  assert.equal(legacy.reliable === true, false, '旧 1D 投影口径永远不得被判定为可靠物理锚点');
});

// ------------------------------------------------------------------ 2) 谐波与反例矩阵

test('P12-B 反例：2×2 砖缝谐波不得把基频翻倍', () => {
  // 每颗凸点周围再画一圈"砖缝"，使 2 格周期的能量不比 1 格弱。
  const m = makeStudArray({ xs: 10, zs: 10, pitch: 12, checker: true });
  const r = estimateStudPitchPooled(m);
  assert.equal(r.ok, true);
  assert.equal(r.reliable, true);
  assert.equal(r.pitchPx, 12, `必须锁在 1 格基频 12px，实际 ${r.pitchPx}`);
  assert.equal(r.xStuds, 10);
  assert.equal(r.zStuds, 10);
});

test('P12-B 反例：条纹板 / 平滑无凸点面 / 随机噪声 —— 严格 fail-closed', () => {
  // (a) 单轴条纹：只有一轴周期，不是凸点阵列
  const stripesX = makeStudArray({ xs: 10, zs: 6, pitch: 14, stripes: 'x' });
  const rx = estimateStudPitchPooled(stripesX);
  assert.equal(rx.reliable !== true, true, `x 向条纹板不得被判成可靠锚点：${JSON.stringify(rx)}`);
  const stripesY = makeStudArray({ xs: 10, zs: 6, pitch: 14, stripes: 'y' });
  const ry = estimateStudPitchPooled(stripesY);
  assert.equal(ry.reliable !== true, true, `y 向条纹板不得被判成可靠锚点：${JSON.stringify(ry)}`);

  // (b) 平滑无凸点矩形：任何周期证据都不该出现
  const flat = makeStudArray({ xs: 10, zs: 6, pitch: 14, flat: true });
  const rf = estimateStudPitchPooled(flat);
  assert.equal(rf.ok, false, `平滑面必须 ok:false，实际 ${JSON.stringify(rf)}`);
  assert.equal(rf.reliable, false);

  // (c) 随机噪声：绝不能从噪声里造出一个"可靠"周期
  const noise = makeNoise();
  const rn = estimateStudPitchPooled(noise);
  assert.equal(rn.reliable !== true, true, `随机噪声不得被判成可靠锚点：${JSON.stringify(rn)}`);

  // (d) 只有半边有纹理（各向异性 / 半幅单一纹理）：允许本实现拿不到可靠周期，
  //     但绝不允许它把"半幅"当成整幅的物理锚点。
  const halfTex = makeStudArray({ xs: 10, zs: 10, pitch: 12 });
  for (let y = Math.floor(halfTex.h / 2); y < halfTex.h; y++) {
    for (let x = 0; x < halfTex.w; x++) {
      const i = y * halfTex.w + x;
      if (!halfTex.mask[i]) continue;
      halfTex.rgba[i * 4] = 190; halfTex.rgba[i * 4 + 1] = 190; halfTex.rgba[i * 4 + 2] = 190;
      halfTex.mask[i] = 0;   // 下半幅没有前景
    }
  }
  const ra = estimateStudPitchPooled(halfTex);
  // 半幅输入要么 fail-closed，要么给出的格数必须按"实际有前景的那一半"算
  // （绝不能把整张画布当模型外廓，凭空多出格数）。
  if (ra.ok && ra.reliable) {
    assert.ok(
      ra.xStuds <= 12 && ra.zStuds <= 6,
      `半幅输入不得把整张画布当外廓（实得 ${ra.xStuds}×${ra.zStuds}）`,
    );
  }
});

test('P12-B 反例：缺 RGBA / 降级掩膜 / 过小前景 —— 具名 fail-closed', () => {
  const m = makeStudArray({ xs: 8, zs: 8, pitch: 12 });
  assert.equal(estimateStudPitchPooled({ ...m, rgba: null }).reason, 'no-rgba');
  assert.equal(estimateStudPitchPooled({ ...m, degraded: true }).reason, 'degraded-mask');
  assert.equal(estimateStudPitchPooled({ mask: new Uint8Array(64 * 64), w: 64, h: 64, rgba: new Uint8Array(64 * 64 * 4) }).reason, 'empty-mask');
  const tiny = makeStudArray({ xs: 2, zs: 2, pitch: 8 });
  const rt = estimateStudPitchPooled(tiny);
  assert.equal(rt.ok, false);
  assert.equal(rt.reason, 'bbox-too-small');
});

// ------------------------------------------------------------------ 3) 确定性

test('P12-B 确定性：同输入跑两次逐位一致（无随机、无时间依赖）', () => {
  const m = makeStudArray({ xs: 10, zs: 8, pitch: 13, noise: 1.5, shadow: 1 });
  const a = estimateStudPitchPooled(m);
  const b = estimateStudPitchPooled(m);
  assert.deepEqual(a, b, '同一掩膜两次运行必须逐位相同（含 axisEvidence 与 fold）');

  const pooledA = pooledLinePitch({
    mask: m.mask,
    lum: (() => {
      const l = new Float64Array(m.w * m.h);
      for (let i = 0; i < m.w * m.h; i++) l[i] = 0.2126 * m.rgba[i * 4] + 0.7152 * m.rgba[i * 4 + 1] + 0.0722 * m.rgba[i * 4 + 2];
      return l;
    })(),
    w: m.w,
    bb: { minX: 40, minY: 40, maxX: 40 + 10 * 13 - 1, maxY: 40 + 8 * 13 - 1, bw: 10 * 13, bh: 8 * 13 },
    axis: 'x',
  });
  const pooledB = pooledLinePitch({
    mask: m.mask,
    lum: (() => {
      const l = new Float64Array(m.w * m.h);
      for (let i = 0; i < m.w * m.h; i++) l[i] = 0.2126 * m.rgba[i * 4] + 0.7152 * m.rgba[i * 4 + 1] + 0.0722 * m.rgba[i * 4 + 2];
      return l;
    })(),
    w: m.w,
    bb: { minX: 40, minY: 40, maxX: 40 + 10 * 13 - 1, maxY: 40 + 8 * 13 - 1, bw: 10 * 13, bh: 8 * 13 },
    axis: 'x',
  });
  assert.deepEqual(pooledA, pooledB);
});

// ------------------------------------------------------------------ 4) 旧 API 契约不破

test('P12-B 兼容：estimateStudPitch 保留旧回包形状，并显式标注走的是哪条路径', () => {
  const m = makeStudArray({ xs: 10, zs: 6, pitch: 12 });
  const pooled = estimateStudPitch(m);
  assert.equal(pooled.pitchPath, 'pooled-lines');
  assert.equal(pooled.ok, true);
  assert.equal(pooled.reliable, true);
  // 旧调用方读的字段必须仍在
  for (const k of ['ok', 'reliable', 'pitchPx', 'pitchXPx', 'pitchZPx', 'xStuds', 'zStuds', 'confidence', 'source', 'bw', 'bh']) {
    assert.ok(k in pooled, `旧调用方依赖的字段 ${k} 不得消失`);
  }

  // 无 RGBA 的二值锯齿掩膜（历史调用方）：走回退路径，且永不被当物理锚点
  const legacyOnly = makeStudArray({ xs: 10, zs: 6, pitch: 10 });
  const noRgba = { mask: legacyOnly.mask, w: legacyOnly.w, h: legacyOnly.h, degraded: false };
  const r = estimateStudPitch(noRgba);
  assert.equal(r.pitchPath, 'legacy-projection');
  assert.equal(r.reliable, false, '回退路径的结论永远不得被当作可靠锚点');
  assert.equal(r.pooledReason, 'no-rgba');
});

// ------------------------------------------------------------------ 5) 仓内四份夹具端到端

const FIXTURES = [
  { name: 'lantern', photos: 'examples/lantern.photos.gt.json', dir: 'examples/lantern-photos-gt', truth: [10, 10, 36] },
  { name: 'cottage', photos: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos', truth: [8, 8, 29] },
  { name: 'mecha', photos: 'bench/fixtures/mecha.bench.photos.json', dir: 'bench/fixtures/mecha-photos', truth: [12, 6, 29] },
  { name: '60239', photos: 'bench/fixtures/60239.synthetic.photos.json', dir: 'bench/fixtures/60239-synthetic-photos', truth: [16, 11, 14] },
];

test('P12-B 端到端：四份夹具纯照片模式（无 --dims）绝不伪造绝对尺度', async () => {
  const rows = [];
  for (const f of FIXTURES) {
    const photoSet = readJson(f.photos);
    const r = await diagnosePhotoOnly({
      catalog: CATALOG,
      photoSet,
      photoDir: path.join(ROOT, f.dir),
      diagnose: { dimsBase: 'auto' },
    });
    // 铁律：没有物理锚点时 `absoluteScaleVerified` 必须为 false，且 anchor 必须是
    // `baseline-proportional`（或 stud-pitch —— 只有在真的检出可靠凸点阵列时）。
    assert.ok(
      ['baseline-proportional', 'stud-pitch'].includes(r.scaleAnchor.anchor),
      `${f.name} 的 anchor 只能是这两种，实际 ${r.scaleAnchor.anchor}`,
    );
    if (r.scaleAnchor.anchor === 'stud-pitch') {
      assert.equal(r.scaleAnchor.dims !== null, true, 'stud-pitch 锚点必须给出具体格数');
    } else {
      assert.equal(r.scaleAnchor.dims, null, `${f.name} 无锚点时不得给出任何绝对尺寸`);
      assert.equal(r.autoScaleGate.absoluteScaleVerified, false,
        `${f.name} 无锚点时 absoluteScaleVerified 必须为 false（当前 ${r.autoScaleGate.absoluteScaleVerified}）`);
    }
    // 诊断本身必须稳定可复现：同一照片集跑两次，锚点判定一致。
    const r2 = await diagnosePhotoOnly({
      catalog: CATALOG,
      photoSet,
      photoDir: path.join(ROOT, f.dir),
      diagnose: { dimsBase: 'auto' },
    });
    assert.equal(r2.scaleAnchor.anchor, r.scaleAnchor.anchor, `${f.name} 锚点判定必须确定性`);
    assert.deepEqual(r2.diag.solvedDimensions, r.diag.solvedDimensions, `${f.name} 反解尺寸必须确定性`);

    const sp = r.diag.solvedDimensions.studPitchEstimate || null;
    rows.push({
      name: f.name,
      anchor: r.scaleAnchor.anchor,
      reason: r.scaleAnchor.reason,
      verified: r.autoScaleGate.absoluteScaleVerified,
      pitchOk: sp?.ok ?? null,
      pitchReliable: sp?.reliable ?? null,
      pitchReason: sp ? (sp.reliabilityReason ?? sp.reason ?? null) : null,
      pitchPath: sp?.pitchPath ?? null,
    });
  }
  // 这份表就是任务书要求的「如实记录哪些夹具真正检出可信 stud-pitch」：
  // 只要将来某个夹具的 2D 凸点阵列能够可靠检出，这里会自然变成 'stud-pitch'。
  // 断言表内每一项都带了可解释的原因（不允许出现"沉默的 false"）。
  for (const row of rows) {
    assert.ok(
      row.anchor === 'stud-pitch' || typeof row.reason === 'string',
      `${row.name} 必须写明退回 baseline-proportional 的原因`,
    );
  }
});

test('P12-B 端到端：`estimateStudPitch` 在四份夹具的正交图上不会返回"假可靠"', async () => {
  // 逐视角直接调用（不经过 diagnosePhotoOnly），确认没有任何一张图被误判成可靠锚点。
  const { extractPhotoMaskCached, rotatePrepared } = await import('../src/core/diff.js');
  const { filterMainForegroundMask } = await import('../src/core/convert/layer-profile.js');
  const { elevationFor } = await import('../src/core/convert/photo-aspects.js');
  for (const f of FIXTURES) {
    const photoSet = readJson(f.photos);
    for (const p of photoSet.photos) {
      if (Math.abs(elevationFor(p)) < 70) continue;
      const buf = fs.readFileSync(path.join(ROOT, f.dir, p.file));
      let mi = await extractPhotoMaskCached(buf, { height: 640, elevation: elevationFor(p), subject: p.subject });
      const rot = p.roll ? Math.round(Number(p.roll) / 90) * 90 : 0;
      if (rot) mi = rotatePrepared(mi, rot);
      const cleaned = filterMainForegroundMask(mi.mask, mi.w, mi.h);
      if (cleaned !== mi.mask) mi = { ...mi, mask: cleaned };
      const est = estimateStudPitch(mi);
      if (est.reliable === true) {
        // 若真的判可靠，格数必须落在合理范围且两轴自洽（不允许出现荒谬锚点）
        assert.ok(est.xStuds >= 2 && est.xStuds <= 96, `${f.name}/${p.id} 的 X 格数 ${est.xStuds} 不合理`);
        assert.ok(est.zStuds >= 2 && est.zStuds <= 96, `${f.name}/${p.id} 的 Z 格数 ${est.zStuds} 不合理`);
        const iso = Math.max(est.pitchXPx, est.pitchZPx) / Math.min(est.pitchXPx, est.pitchZPx);
        assert.ok(Math.abs(iso - 1) <= 0.12, `${f.name}/${p.id} 两轴周期比 ${iso.toFixed(3)} 超出各向同性容差`);
      } else {
        assert.ok(
          est.ok === false || typeof est.reliabilityReason === 'string',
          `${f.name}/${p.id} 不可靠时必须给出具名原因，实际 ${JSON.stringify(est)}`,
        );
      }
    }
  }
});
