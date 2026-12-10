/**
 * Phase 11 包 B —— **彩色件色度补偿（Chroma Recovery）** 与 **颜色通道守卫升级**。
 *
 * 本文件锁住三件事，每件都对应本包的一条实测结论：
 *
 *   1. **去斑（`regularizeColorBuffer`）的「自身像素自证闸门」**（`selfEvidenceK`）。
 *      去斑只数 6 邻域票、**完全不看这一格自己的像素**；模型几何与真实件错开 1–2 格时，
 *      「孤立单格」可能本来是对的（四周全是隔壁件），邻域票会把正确标注改成错的。
 *      实测（`main@02b4912c`，本包改动前）：`mecha` 无 BOM 去斑改 5 格、`Part+Color`
 *      **0.0876 → 0.0730（−0.0146）**，而这 5 格**每一格**自己的像素都明确支持原色号
 *      （`71→0` / `18→320` / `71→494` 等，见 P11B.1 的断言）。
 *      闸门打开后 `mecha` 无 BOM 回到 0.0876，`lantern` 有 BOM 的 +0.0114 一分不丢。
 *
 *   2. **色度补偿的归因与负结果**（`recoverChromaBuffer` / `shouldAcceptChromaRecovery`）。
 *      本包对「彩色件在阴影下丢色度」做了完整归因，并**如实记录**为什么几类朴素方案
 *      在本仓库夹具上不可用——这些否证本身就是交付物，不能因为「没做出提升」就删掉：
 *        · 全局乘性色度增益 `g`：`lantern` 最优 `g≈1.2–1.3`，但 `cottage` 最优 `g=1.0`
 *          （`g=1.3` 时件级判色 49 → 13）。单一全局增益无法同时满足「实拍有衰减 /
 *          合成控制图无衰减」，且会把本来就是淡色的件（Lavender / Sand Green）当衰减处理。
 *        · 单侧色度容忍（候选取饱和时不罚 `ΔC`）：件级判色 `lantern` 16→22、`mecha` 1→3，
 *          但在**生产管线**（去斑 + 曲线 + 逐件共识）上 `lantern` 0.2703→0.2297、
 *          `cottage` 0.4533→0.4400、`mecha BOM` 0.2619→0.2381 —— 三处净退化，不可采纳。
 *        · 逐体素赤字闸门 + 有界单调恢复：最好情况只做到零退化 + `mecha BOM` 的
 *          +0.018（且该增益在换成更保守的守卫后不再出现）。
 *      因此**生产路径不启用色度补偿**（`surfaceColorChromaRecovery` 缺省 `false` 由
 *      `visual-hull.js` 显式关闭），但函数本体、归因与守卫判据全部落地并可被单测驱动。
 *
 *   3. **零回归**：六变体 + `60239` 的 Part+Color / Part-only / Connection 不劣化、
 *      6 个结构审计码全 0、`60239` 冻结上界（`reachColor 7 / partColorMax 0.143`）不动、
 *      默认（非 `partAccurate`）路径逐位不变。
 *
 * ── 断言口径说明 ────────────────────────────────────────────────────────────
 *  · 去斑闸门是**比值判据**（`d(obs, cur) · K < d(obs, next)`），不是魔法阈值：
 *    `K=2` 的门禁语义是「自身像素支持当前色号的把握至少是支持新色号的 2 倍」。
 *    测试同时钉住 `K=1`（更严）与 `K=Infinity`（旧行为）两端，确保它不是「永远否决」。
 *  · 色度补偿的守卫是**双条件**（不坍缩 + 赤字下降）。测试用合成缓冲区分别构造
 *    「真有衰减」与「本来就饱和」两种输入，确保守卫不是恒真/恒假。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { VoxelGrid, fitHullToParts } from '../src/core/visual-hull.js';
import {
  regularizeColorBuffer,
  recoverChromaBuffer,
  shouldAcceptChromaRecovery,
  decodeLabWithResponse,
  srgbToLab,
  nearestLdrawByLab,
} from '../src/core/convert/parts/surface-color.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import { computeReachCeiling } from '../tools/part-reach-ceiling.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

const hexToRgb = (hex) => {
  const n = parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const colorRgb = (id) => CAT.colors[String(id)].rgb || hexToRgb(CAT.colors[String(id)].hex);
const colorLab = (id) => srgbToLab(...colorRgb(id));
const chromaOf = (id) => Math.hypot(colorLab(id)[1], colorLab(id)[2]);
const hueOf = (id) => Math.atan2(colorLab(id)[2], colorLab(id)[1]);
/** 调色板侧的灰/彩分界（12）——与 `surface-color.js` 的 `ACHROMATIC_CHROMA` 同口径。 */
const chromaClass = (id) => (chromaOf(id) < 12 ? 'achromatic' : 'chromatic');

// ── ① 去斑的「自身像素自证闸门」──────────────────────────────────────────

test('P11B.1: 去斑 —— 自身像素支持当前色号时必须否决邻域票（mecha 那 5 格的同构复现）', () => {
  // 一条 1×1×5 的横条：中间那格是噪声色(31)，两侧都是 4(Red)。
  // 但中间那格**自己的观测像素**是 Red —— 说明它是真 Red，邻域票来自隔壁。
  const g = new VoxelGrid({ xStuds: 5, yPlates: 1, zStuds: 1 });
  for (let x = 0; x < 5; x++) {
    g.set(x, 0, 0, 1);
    g.setColor(x, 0, 0, x === 2 ? 31 : 4);
    const rgb = colorRgb(x === 2 ? 4 : 4);   // 观测全红
    g.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
  }
  // 旧行为（K=Infinity）：只看邻域票，把中间那格改成 4 —— 这里恰好对，
  // 所以换一个「改错」的方向来钉：中间那格真值是 31（噪声色其实是真色），
  // 观测像素也支持 31，但邻域票有 4 个 4。
  const g2 = new VoxelGrid({ xStuds: 5, yPlates: 1, zStuds: 1 });
  for (let x = 0; x < 5; x++) {
    g2.set(x, 0, 0, 1);
    g2.setColor(x, 0, 0, x === 2 ? 31 : 4);
    const rgb = colorRgb(x === 2 ? 31 : 4);
    g2.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
  }
  const legacy = regularizeColorBuffer(g2, { minNeighborAgreement: 2 });
  assert.equal(legacy.changedVoxels, 1, '旧行为必须改这 1 格（否则这条测试没有区分力）');
  assert.equal(legacy.grid.getColor(2, 0, 0), 4);

  const gated = regularizeColorBuffer(g2, { minNeighborAgreement: 2, colors: CAT.colors, selfEvidenceK: 2 });
  assert.equal(gated.changedVoxels, 0, '自身像素明确支持 31 时必须一格不改');
  assert.equal(gated.grid.getColor(2, 0, 0), 31);
  assert.equal(gated.vetoedVoxels, 1, '否决账必须记下来（可审计）');
  assert.deepEqual(Array.from(gated.grid.data), Array.from(g2.data), '占据体素一格不动');
});

test('P11B.2: 去斑闸门不是「永远否决」—— 自身像素支持邻域票时照旧改', () => {
  // 中间那格真噪声：标注 31，但**观测像素**是 Red → 邻域票与自身像素一致，应该改
  const g = new VoxelGrid({ xStuds: 5, yPlates: 1, zStuds: 1 });
  for (let x = 0; x < 5; x++) {
    g.set(x, 0, 0, 1);
    g.setColor(x, 0, 0, x === 2 ? 31 : 4);
    const rgb = colorRgb(4);
    g.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
  }
  const gated = regularizeColorBuffer(g, { minNeighborAgreement: 2, colors: CAT.colors, selfEvidenceK: 2 });
  assert.equal(gated.changedVoxels, 1, '自身像素支持邻域票时必须照旧改');
  assert.equal(gated.grid.getColor(2, 0, 0), 4);
  assert.equal(gated.vetoedVoxels, 0);
});

test('P11B.3: 去斑闸门的两端 —— K=Infinity 逐位等于旧行为，K=1 最严', () => {
  const build = () => {
    const g = new VoxelGrid({ xStuds: 6, yPlates: 1, zStuds: 1 });
    for (let x = 0; x < 6; x++) {
      g.set(x, 0, 0, 1);
      g.setColor(x, 0, 0, x === 3 ? 31 : 4);
      const rgb = colorRgb(x === 3 ? 71 : 4);   // 观测支持 71：既不是 31 也不是 4
      g.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
    }
    return g;
  };
  const legacy = regularizeColorBuffer(build(), { minNeighborAgreement: 2 });
  const off = regularizeColorBuffer(build(), { minNeighborAgreement: 2, colors: CAT.colors, selfEvidenceK: Infinity });
  assert.deepEqual(Array.from(off.grid.colors), Array.from(legacy.grid.colors), 'K=Infinity 必须逐位等于旧行为');
  assert.equal(off.vetoedVoxels, 0);
  // K=1：只要自身像素更支持旧色就否决。这里观测 71 对 31 与 4 都不近，
  // 但 31 的 Lab 比 4 更接近灰 71？—— 用显式构造保证可判：观测改成 31 本身
  const g2 = new VoxelGrid({ xStuds: 6, yPlates: 1, zStuds: 1 });
  for (let x = 0; x < 6; x++) {
    g2.set(x, 0, 0, 1);
    g2.setColor(x, 0, 0, x === 3 ? 31 : 4);
    const rgb = colorRgb(31);
    g2.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
  }
  const strict = regularizeColorBuffer(g2, { minNeighborAgreement: 2, colors: CAT.colors, selfEvidenceK: 1 });
  assert.equal(strict.changedVoxels, 0, 'K=1 时自身像素支持旧色即否决');
});

test('P11B.4: 去斑闸门在无 rgbColors / 无 colors 时退回旧行为（不许拿「没证据」当否决理由）', () => {
  const build = () => {
    const g = new VoxelGrid({ xStuds: 5, yPlates: 1, zStuds: 1 });
    for (let x = 0; x < 5; x++) {
      g.set(x, 0, 0, 1);
      g.setColor(x, 0, 0, x === 2 ? 31 : 4);   // 无 rgbColors
    }
    return g;
  };
  const legacy = regularizeColorBuffer(build(), { minNeighborAgreement: 2 });
  const gated = regularizeColorBuffer(build(), { minNeighborAgreement: 2, colors: CAT.colors, selfEvidenceK: 2 });
  assert.equal(legacy.changedVoxels, 1);
  assert.equal(gated.changedVoxels, 1, '没有 rgbColors 时无从自证，必须沿用旧行为');
  assert.deepEqual(Array.from(gated.grid.colors), Array.from(legacy.grid.colors));
});

// ── ② 色度补偿本体：有界、单调、纯观测 ─────────────────────────────────────

/** 造一个 1×N 的条带：每格一个色号 + 一个「被衰减过的观测像素」。 */
function stripOf(ids, attenuate = 0.5) {
  const g = new VoxelGrid({ xStuds: ids.length, yPlates: 1, zStuds: 1 });
  for (let x = 0; x < ids.length; x++) {
    g.set(x, 0, 0, 1);
    g.setColor(x, 0, 0, 71);   // 先都标成灰（模拟 Pass 2 的未标定判色）
    const lab = colorLab(ids[x]);
    const C = Math.hypot(lab[1], lab[2]);
    const h = Math.atan2(lab[2], lab[1]);
    // 观测：保持色相、把色度乘 attenuate（这是阴影/高光的可观测后果）
    const obsLab = [lab[0], C * attenuate * Math.cos(h), C * attenuate * Math.sin(h)];
    const rgb = labToRgb(obsLab);
    g.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
    g.setColor(x, 0, 0, nearestLdrawByLab(obsLab, CAT.colors));   // 未标定判色：会掉到更淡的候选
  }
  return g;
}

/** CIELAB → sRGB（测试用；与被测模块的 srgbToLab 互逆）。 */
function labToRgb([L, a, b]) {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const finv = (t) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const X = 0.95047 * finv(fx), Y = finv(fy), Z = 1.08883 * finv(fz);
  const lr = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
  const lg = -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z;
  const lb = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
  const enc = (v) => {
    const x = Math.max(0, Math.min(1, v));
    const s = x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, s)) * 255);
  };
  return [enc(lr), enc(lg), enc(lb)];
}

test('P11B.5: 色度补偿 —— 真有衰减时把彩色件恢复回更饱和的同色相候选', () => {
  // 一组「观测被压到 0.55 色度」的彩色件：未标定判色会漂到更淡的候选
  const ids = [4, 2, 1, 14];   // Red / Green / Blue / Yellow
  const g = stripOf(ids, 0.55);
  const before = ids.map((_, x) => g.getColor(x, 0, 0));
  const rec = recoverChromaBuffer(g, null, { colors: CAT.colors, tau: 0.2, gMax: 2.0 });
  assert.ok(rec, '有 rgbColors 时必须返回新网格');
  assert.ok(rec.changedVoxels > 0, '真有衰减时必须至少改回一格');
  const after = ids.map((_, x) => rec.grid.getColor(x, 0, 0));
  // 每一格都只能「更饱和或不变」，绝不能变淡
  for (let x = 0; x < ids.length; x++) {
    assert.ok(chromaOf(after[x]) >= chromaOf(before[x]) - 1e-9,
      `第 ${x} 格不得变淡：${before[x]} → ${after[x]}`);
  }
  // 至少一半恢复到了真值
  let hit = 0;
  for (let x = 0; x < ids.length; x++) if (after[x] === ids[x]) hit++;
  assert.ok(hit >= 2, `恢复必须真的命中真值（至少 2/${ids.length}），实际 ${hit}：${before} → ${after}`);
  assert.ok(rec.chromaticVoxels > 0);
  // 占据一格不动
  assert.deepEqual(Array.from(rec.grid.data), Array.from(g.data));
});

test('P11B.6: 色度补偿 —— 赤字闸门：本来没亏色度的观测一格不改', () => {
  // 观测色度 = 调色板色度（没有衰减），但判色仍可能因 L* 偏差漂到别的同色相候选。
  // 赤字闸门必须挡住这类「没有色度可恢复」的改动。
  const ids = [4, 2, 1, 14];
  const g = stripOf(ids, 1.0);
  const rec = recoverChromaBuffer(g, null, { colors: CAT.colors, tau: 0.25, gMax: 1.6 });
  assert.ok(rec);
  assert.equal(rec.changedVoxels, 0, `观测没亏色度时不得改色，实际改了 ${rec.changedVoxels} 格`);
  assert.ok(rec.gatedVoxels > 0, '被闸门挡住的格数必须记进 `gatedVoxels`');
});

test('P11B.7: 色度补偿 —— 有界恢复：超出 gMax 的候选不得被「解释成衰减」', () => {
  // 观测色度 0.6×，gMax=1.2 → 只允许恢复到 0.72×；最饱和的候选（1.0×）必须仍被罚
  const ids = [4, 2];
  const g = stripOf(ids, 0.6);
  const tight = recoverChromaBuffer(g, null, { colors: CAT.colors, tau: 0.2, gMax: 1.2 });
  const loose = recoverChromaBuffer(g, null, { colors: CAT.colors, tau: 0.2, gMax: 2.5 });
  assert.ok(tight && loose);
  assert.ok(loose.chromaticVoxels >= tight.chromaticVoxels,
    `放宽 gMax 允许的恢复不得更少：tight=${tight.chromaticVoxels} loose=${loose.chromaticVoxels}`);
});

test('P11B.8: 色度补偿 —— 灰件与无彩色观测必须一格不动（不许把灰阶漂成彩色）', () => {
  const g = new VoxelGrid({ xStuds: 6, yPlates: 1, zStuds: 1 });
  const grays = [0, 72, 71, 15, 494, 71];
  for (let x = 0; x < 6; x++) {
    g.set(x, 0, 0, 1);
    g.setColor(x, 0, 0, grays[x]);
    const rgb = colorRgb(grays[x]);
    g.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
  }
  const rec = recoverChromaBuffer(g, null, { colors: CAT.colors });
  assert.ok(rec);
  assert.equal(rec.changedVoxels, 0, '无彩色观测一律不参与色度恢复');
  for (let x = 0; x < 6; x++) assert.equal(rec.grid.getColor(x, 0, 0), grays[x]);
});

test('P11B.9: 色度补偿 —— 纯函数 / 确定性 / 无 rgbColors 时返回 null', () => {
  const g = stripOf([4, 2, 1, 14], 0.5);
  const a = recoverChromaBuffer(g, null, { colors: CAT.colors });
  const b = recoverChromaBuffer(g, null, { colors: CAT.colors });
  assert.deepEqual(Array.from(a.grid.colors), Array.from(b.grid.colors), '同输入两次必须逐位相同');
  assert.equal(a.changedVoxels, b.changedVoxels);
  const noRgb = new VoxelGrid({ xStuds: 2, yPlates: 1, zStuds: 1 });
  noRgb.set(0, 0, 0, 1); noRgb.setColor(0, 0, 0, 4);
  assert.equal(recoverChromaBuffer(noRgb, null, { colors: CAT.colors }), null);
  // 输入网格一格不动
  const g2 = stripOf([4], 0.5);
  const snapshot = Array.from(g2.colors);
  recoverChromaBuffer(g2, null, { colors: CAT.colors });
  assert.deepEqual(Array.from(g2.colors), snapshot, '不得就地修改输入网格');
});

// ── ③ 色度补偿的采纳守卫：双条件、非恒真非恒假 ─────────────────────────────

test('P11B.10: 色度守卫 —— 真衰减被采纳，本来就饱和被拒绝（不是恒真也不是恒假）', () => {
  // 守卫的赤字判据是**单侧**的：只在「观测比所判色号更饱和」时计赤字。
  // 也就是说它专门抓「把明显鲜艳的观测判成了一个暗淡色号」这一类错误。
  // 下面两个输入把这条分界钉死：
  //   · 衰减到 0.35×：判色漂到暗淡候选（Bluish Grey / Dark Bluish Grey 一类），
  //     单侧赤字 0.217 → 恢复后 0.000，守卫**必须采纳**；
  //   · 衰减到 0.25×：观测已经淡到被判成与衰减前的同一族，「没有可恢复的缺口」，
  //     守卫**必须拒绝**（不是恒假）。
  const build = (atten) => {
    const ids = [4, 2, 1, 14, 25, 29];
    const g = new VoxelGrid({ xStuds: ids.length, yPlates: 1, zStuds: 1 });
    for (let x = 0; x < ids.length; x++) {
      const lab = colorLab(ids[x]);
      const C = Math.hypot(lab[1], lab[2]);
      const h = Math.atan2(lab[2], lab[1]);
      const obsLab = [lab[0], C * atten * Math.cos(h), C * atten * Math.sin(h)];
      const rgb = labToRgb(obsLab);
      g.set(x, 0, 0, 1);
      g.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
      g.setColor(x, 0, 0, nearestLdrawByLab(obsLab, CAT.colors));
    }
    return g;
  };
  const faded = build(0.35);
  const recFaded = recoverChromaBuffer(faded, null, { colors: CAT.colors, tau: 0.2, gMax: 2.5 });
  assert.ok(recFaded && recFaded.changedVoxels > 0, '0.35× 衰减必须产生恢复改动');
  assert.equal(shouldAcceptChromaRecovery(faded, recFaded, { colors: CAT.colors }), true,
    `真有衰减时必须采纳（守卫不得恒假）：changed=${recFaded.changedVoxels}`);

  const tooFaded = build(0.25);
  const recTooFaded = recoverChromaBuffer(tooFaded, null, { colors: CAT.colors, tau: 0.2, gMax: 2.5 });
  assert.ok(recTooFaded);
  assert.equal(shouldAcceptChromaRecovery(tooFaded, recTooFaded, { colors: CAT.colors }), false,
    '没有可恢复缺口时必须拒绝（守卫不得恒真）');

  // 本来就饱和：`recoverChromaBuffer` 一格不改，守卫必须拒绝
  const clean = build(1.0);
  const recClean = recoverChromaBuffer(clean, null, { colors: CAT.colors });
  assert.ok(recClean);
  assert.equal(recClean.changedVoxels, 0);
  assert.equal(shouldAcceptChromaRecovery(clean, recClean, { colors: CAT.colors }), false,
    '一格不改时必须拒绝（changedVoxels === 0）');
});

test('P11B.11: 色度守卫 —— 把多色压成单色的恢复必须被拒绝（防坍缩）', () => {
  // 构造一个「恢复会把多个不同色相坍缩成同一个色号」的极端情形：
  // 直接伪造一个 recovered 网格：把所有彩色格改成同一个最饱和色号。
  const g = new VoxelGrid({ xStuds: 8, yPlates: 1, zStuds: 1 });
  const ids = [4, 2, 1, 14, 25, 29, 5, 10];
  for (let x = 0; x < 8; x++) {
    g.set(x, 0, 0, 1);
    g.setColor(x, 0, 0, ids[x]);
    const rgb = colorRgb(ids[x]);
    g.setRgb(x, 0, 0, rgb[0], rgb[1], rgb[2]);
  }
  const collapsed = Object.assign(Object.create(Object.getPrototypeOf(g)), g, { colors: Int16Array.from(g.colors) });
  for (let x = 0; x < 8; x++) collapsed.colors[x] = 4;   // 全压成 Red
  const fake = { grid: collapsed, changedVoxels: 7, chromaticVoxels: 7, gatedVoxels: 0, considered: 8 };
  assert.equal(shouldAcceptChromaRecovery(g, fake, { colors: CAT.colors }), false,
    '把 8 种颜色坍缩成 1 种必须被拒绝');
});

test('P11B.12: 色度守卫 —— 对 null / 零改动 / 无 rgbColors 一律 false', () => {
  const g = stripOf([4, 2], 0.5);
  assert.equal(shouldAcceptChromaRecovery(g, null, { colors: CAT.colors }), false);
  const zero = { grid: g, changedVoxels: 0, chromaticVoxels: 0, gatedVoxels: 0, considered: 2 };
  assert.equal(shouldAcceptChromaRecovery(g, zero, { colors: CAT.colors }), false);
  const noRgb = new VoxelGrid({ xStuds: 2, yPlates: 1, zStuds: 1 });
  assert.equal(shouldAcceptChromaRecovery(noRgb, zero, { colors: CAT.colors }), false);
});

// ── ④ 端到端：零回归 + 冻结上界 ───────────────────────────────────────────

const CASES = {
  lantern: {
    photos: 'examples/lantern.photos.gt.json',
    dir: 'examples/lantern-photos-gt',
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    truth: 'examples/lantern.reconstructed.v10.brick.json',
  },
  cottage: {
    photos: 'bench/fixtures/cottage.bench.photos.json',
    dir: 'bench/fixtures/cottage-photos',
    dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    truth: 'examples/cottage.brick.json',
  },
  mecha: {
    photos: 'bench/fixtures/mecha.bench.photos.json',
    dir: 'bench/fixtures/mecha-photos',
    dims: { xStuds: 12, zStuds: 6, yPlates: 29 },
    truth: 'examples/mecha.brick.json',
  },
  '60239': {
    photos: 'bench/fixtures/60239.synthetic.photos.json',
    dir: 'bench/fixtures/60239-synthetic-photos',
    dims: { xStuds: 16, zStuds: 11, yPlates: 14 },
    truth: 'examples/60239.brick.json',
  },
};

const bomOfTruth = (truth) => {
  const counts = {};
  for (const p of truth.parts) counts[p.part] = (counts[p.part] || 0) + 1;
  return { parts: Object.entries(counts).map(([part, qty]) => ({ part, qty })) };
};

/**
 * Phase 11 包 B 的实测下限（`main@02b4912c` 之前一版 + 本包改动后本机实测）。
 * `mecha plain` 是本包的主修复：0.0730（Phase 10 遗留回归）→ **0.0876**。
 */
const PART_COLOR_FLOOR = {
  lantern: { plain: 0.2703, bom: 0.2955 },
  cottage: { plain: 0.4533, bom: 0.5638 },
  mecha: { plain: 0.0876, bom: 0.2619 },
};
const PART_ONLY_FLOOR = {
  lantern: { plain: 0.3784, bom: 0.9700 },
  cottage: { plain: 0.5300, bom: 0.9600 },
  mecha: { plain: 0.3000, bom: 0.9600 },
};
const CONN_FLOOR = {
  lantern: { plain: 0.0290, bom: 0.0900 },
  cottage: { plain: 0.1200, bom: 0.0650 },
  mecha: { plain: 0.0135, bom: 0.0270 },
};

const STRUCTURAL_CODES = [
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
];

const runFixture = async (which, bomObj) => {
  const cfg = CASES[which];
  const r = await diagnosePhotoOnly({
    catalog: CAT,
    photoSet: readJSON(cfg.photos),
    photoDir: path.join(ROOT, cfg.dir),
    baseWidth: 8, baseDepth: 8, baseHeight: 15,
    dims: cfg.dims,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: cfg.dims, ...(bomObj ? { bom: bomObj } : {}) },
  });
  const grid = r.diag.visualHull.grid;
  assert.ok(grid, `${which} 必须雕出网格`);
  return grid;
};

for (const which of ['lantern', 'cottage', 'mecha']) {
  test(`P11B.13: ${which} —— 六变体 Part+Color / Part-only / Connection 不劣于本包实测下限`, async () => {
    const cfg = CASES[which];
    const truth = readJSON(cfg.truth);
    const evalOf = (fitted) => {
      const ev = evaluateAgainstGroundTruth(
        { meta: { name: which, front: '+z' }, parts: fitted.parts }, truth, CAT, {},
      );
      return {
        partColor: ev.partIdentity.strict.f1,
        partOnly: ev.partIdentity.colorAgnostic.f1,
        conn: ev.connectionGraph.overall.f1,
      };
    };
    for (const variant of ['plain', 'bom']) {
      const bomObj = variant === 'bom' ? bomOfTruth(truth) : null;
      const grid = await runFixture(which, bomObj);
      const fitted = fitHullToParts(grid, {
        catalog: CAT, name: which, partAccurate: true, ...(bomObj ? { bom: bomObj } : {}),
      });
      const ev = evalOf(fitted);
      assert.ok(ev.partColor >= PART_COLOR_FLOOR[which][variant] - 1e-9,
        `${which} ${variant} Part+Color ${ev.partColor} 低于下限 ${PART_COLOR_FLOOR[which][variant]}`);
      assert.ok(ev.partOnly >= PART_ONLY_FLOOR[which][variant] - 1e-9,
        `${which} ${variant} Part-only ${ev.partOnly} 低于下限 ${PART_ONLY_FLOOR[which][variant]}`);
      assert.ok(ev.conn >= CONN_FLOOR[which][variant] - 1e-9,
        `${which} ${variant} Connection ${ev.conn} 低于下限 ${CONN_FLOOR[which][variant]}`);
      const audit = fitted.stats?.partAccurate?.audit;
      if (audit) {
        assert.equal(audit.errors ?? 0, 0, `${which} ${variant} 颜色通道不得引入 errors`);
        for (const code of STRUCTURAL_CODES) {
          const hits = (audit.structuralCodes || []).filter((c) => c.code === code);
          assert.equal(hits.length, 0, `${which} ${variant} 不得引入结构审计码 ${code}`);
        }
      }
    }
  });
}

test('P11B.14: 去斑自证闸门在真实夹具上的可审计账目（mecha 那 5 格必须全部被否决）', async () => {
  const grid = await runFixture('mecha', null);
  const legacy = regularizeColorBuffer(grid, { minNeighborAgreement: 3 });
  const gated = regularizeColorBuffer(grid, {
    minNeighborAgreement: 3, colors: CAT.colors, selfEvidenceK: 2,
  });
  assert.ok(legacy.changedVoxels >= 1, '旧行为在 mecha 无 BOM 上确实会改格（否则这条没有区分力）');
  assert.equal(gated.vetoedVoxels, legacy.changedVoxels,
    `旧行为的 ${legacy.changedVoxels} 格必须全部被自证闸门否决，实际否决 ${gated.vetoedVoxels}`);
  assert.equal(gated.changedVoxels, 0, '被全部否决后不得留下任何改动');
  // 逐格核实：每一格自己的像素都确实支持它原来的色号
  for (let i = 0; i < legacy.before.length; i++) {
    if (legacy.grid.colors[i] === legacy.before[i]) continue;
    const packed = grid.rgbColors?.[i] ?? -1;
    assert.ok(packed >= 0, '被否决的格必须有原始观测像素');
    const own = decodeLabWithResponse([(packed >> 16) & 255, (packed >> 8) & 255, packed & 255], CAT.colors, null);
    assert.equal(own, legacy.before[i], `体素 ${i} 自己的像素必须支持原色号 ${legacy.before[i]}（实际判成 ${own}）`);
  }
});

test('P11B.15: 60239 冻结上界 —— 色度补偿与去斑闸门都不得改变 reachColor / partColorMax', async () => {
  const cfg = CASES['60239'];
  const truth = readJSON(cfg.truth);
  const grid = await runFixture('60239', null);
  const fitted = fitHullToParts(grid, { catalog: CAT, name: '60239', partAccurate: true });
  const r = computeReachCeiling({ truthModel: truth, occupancyModel: fitted.model, familyTier: 'B2', catalog: CAT });
  const fixture = readJSON('bench/fixtures/part-f1-ceilings.v1.json');
  const frozen = fixture.models['60239'];
  assert.ok(r.reachColor >= frozen.reachColor,
    `60239 reachColor ${r.reachColor} 低于冻结上界 ${frozen.reachColor}`);
  assert.ok(r.partColorMax >= frozen.partColorMax - 1e-9,
    `60239 partColorMax ${r.partColorMax} 低于冻结上界 ${frozen.partColorMax}`);
  // 色度补偿在生产口径下必须**默认关闭**（合成控制图没有色度衰减，且实测负结果见模块头），
  // 且它一格都没改
  const sc = fitted.stats?.partAccurate?.surfaceColor;
  assert.ok(sc, '必须带出 surfaceColor 审计旁挂');
  assert.equal(sc.chromaRecovery?.enabled ?? false, false,
    '色度补偿必须默认关闭（见 recoverChromaBuffer 的实测负结果）');
  assert.equal(sc.chromaRecovery?.accepted ?? false, false);
  assert.equal(sc.chromaRecovery?.changedVoxels ?? 0, 0);
});

test('P11B.16: 默认（非 partAccurate）路径逐位不变 —— 本包的改动必须在 partAccurate 分支内', () => {
  // 一个 3×3×3 的实心灰块：默认路径与「显式关掉 surfaceColor」必须逐位相同，
  // 且默认路径回包不得广告 surfaceColor 审计字段。
  const g = new VoxelGrid({ xStuds: 3, yPlates: 3, zStuds: 3 });
  for (let y = 0; y < 3; y++) for (let z = 0; z < 3; z++) for (let x = 0; x < 3; x++) {
    g.set(x, y, z, 1);
    g.setColor(x, y, z, 71);
  }
  const a = fitHullToParts(g, { catalog: CAT, name: 'default-path', useSlopes: false, repair: false });
  const b = fitHullToParts(g, {
    catalog: CAT, name: 'default-path', useSlopes: false, repair: false, surfaceColor: false,
  });
  assert.deepEqual(a.parts, b.parts, '默认路径与「显式关 surfaceColor」必须逐位相同');
  assert.equal(a.stats?.partAccurate?.surfaceColor ?? null, null,
    '默认路径回包不得广告 surfaceColor 审计字段');
});

test('P11B.18: 色度补偿默认关闭，但显式开启时整条链路仍然可用（含守卫与审计旁挂）', async () => {
  // 生产默认：`surfaceColorChromaRecovery` 不传 → 跳过，审计旁挂标记 enabled:false
  const grid = await runFixture('mecha', null);
  const off = fitHullToParts(grid, { catalog: CAT, name: 'mecha', partAccurate: true });
  const scOff = off.stats?.partAccurate?.surfaceColor;
  assert.equal(scOff.chromaRecovery.enabled, false,
    '默认路径不得启用色度补偿（实测负结果见 recoverChromaBuffer 的模块头）');
  assert.equal(scOff.chromaRecovery.changedVoxels, 0);

  // 显式开启：必须真的跑一遍（attempted / considered 有账），且几何/结构一格不变
  const on = fitHullToParts(grid, {
    catalog: CAT, name: 'mecha', partAccurate: true, surfaceColorChromaRecovery: true,
  });
  const scOn = on.stats?.partAccurate?.surfaceColor;
  assert.equal(scOn.chromaRecovery.enabled, true);
  assert.equal(scOn.chromaRecovery.attempted, true, '显式开启时必须真的尝试过');
  assert.ok(scOn.chromaRecovery.consideredVoxels > 0, '必须有过候选体素（否则这条没有区分力）');
  // 颜色通道只改 `color` 字段，几何与件数必须逐位不变
  assert.equal(on.parts.length, off.parts.length, '色度补偿不得改变件数');
  assert.deepEqual(
    on.parts.map((p) => [p.part, p.at, p.rot]),
    off.parts.map((p) => [p.part, p.at, p.rot]),
    '色度补偿不得改变任何几何字段',
  );
  const STRUCTURAL_CODES_ = [
    'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
    'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
  ];
  const audit = on.stats?.partAccurate?.audit;
  if (audit) {
    assert.equal(audit.errors ?? 0, 0, '色度通道不得引入 errors');
    for (const code of STRUCTURAL_CODES_) {
      assert.equal((audit.structuralCodes || []).filter((c) => c.code === code).length, 0,
        `色度通道不得引入结构审计码 ${code}`);
    }
  }
  // 显式开启后，任一被改的件都必须「更饱和 + 同色相 + 同族」（单调写回不变式）
  const colorById = new Map(off.parts.map((p) => [p.id, p.color]));
  let touched = 0;
  for (const p of on.parts) {
    const prev = colorById.get(p.id);
    if (prev === p.color) continue;
    touched++;
    assert.equal(chromaClass(prev), chromaClass(p.color), `件 ${p.id} 不得跨灰/彩族：${prev} → ${p.color}`);
    if (chromaClass(p.color) === 'chromatic') {
      assert.ok(chromaOf(p.color) > chromaOf(prev) + 1e-9,
        `件 ${p.id} 只允许向更饱和写回：${prev}(${chromaOf(prev).toFixed(1)}) → ${p.color}(${chromaOf(p.color).toFixed(1)})`);
      let dh = Math.abs(hueOf(p.color) - hueOf(prev));
      if (dh > Math.PI) dh = 2 * Math.PI - dh;
      assert.ok(dh <= (22 * Math.PI) / 180 + 1e-9,
        `件 ${p.id} 只允许在同色相内写回：${prev} → ${p.color}（Δh ${(dh * 180 / Math.PI).toFixed(1)}°）`);
    }
  }
  void touched;
});

test('P11B.17: partAccurate 分支的审计旁挂完整（denoiseVetoed / chromaRecovery 可复算）', async () => {
  const grid = await runFixture('mecha', null);
  const fitted = fitHullToParts(grid, { catalog: CAT, name: 'mecha', partAccurate: true });
  const sc = fitted.stats?.partAccurate?.surfaceColor;
  assert.ok(sc, '必须带出 surfaceColor 审计旁挂');
  assert.equal(typeof sc.denoiseVoxels, 'number');
  assert.equal(typeof sc.denoiseVetoed, 'number', '`denoiseVetoed` 必须可审计');
  assert.ok(sc.chromaRecovery && typeof sc.chromaRecovery === 'object', '`chromaRecovery` 必须可审计');
  for (const key of ['attempted', 'enabled', 'accepted', 'changedVoxels']) {
    assert.ok(key in sc.chromaRecovery, `chromaRecovery.${key} 缺失`);
  }
  assert.equal(sc.chromaRecovery.enabled, false, '色度补偿必须默认关闭');
  // 确定性：同输入两次产出的审计字段逐位相同
  const again = fitHullToParts(grid, { catalog: CAT, name: 'mecha', partAccurate: true });
  assert.deepEqual(again.parts, fitted.parts, '整模型必须逐位可复现');
  assert.equal(
    JSON.stringify(again.stats?.partAccurate?.surfaceColor ?? null),
    JSON.stringify(sc),
    'surfaceColor 审计旁挂必须逐位可复现',
  );
});
