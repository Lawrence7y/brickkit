/**
 * 尺度解算的行为回归（对应任务第四节的三个区分性用例）。
 *
 * 核心要求：这些用例必须能**区分成因**——
 *   1. 宽度相同、长度不同的两个合成设计 → 求解器必须随照片恢复不同 Z（而不是给同一个数）。
 *   2. 同一长方形旋转 90° / 换分辨率 / 改变留白 → 轴映射与格数必须稳定（或明确报告轴交换）。
 *   3. 去掉可靠凸点 / 引入阴影 / 传入显式尺寸 → 回退原因可解释，显式尺寸优先。
 *
 * 全部走真实函数（estimateStudPitch / solveDimensions），不启浏览器。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { solveDimensions, estimateStudPitch } from '../src/core/convert/layer-profile.js';

/** 造一张「正交俯视」掩膜：矩形船体 + 周期凸点纹理（正路数据） */
function makeOrthoMask({ w, h, pitch, rect, degraded = false, rgba = true, noise = 0 }) {
  const mask = new Uint8Array(w * h);
  const px = rgba ? new Uint8Array(w * h * 4) : null;
  if (px) px.fill(240);
  const { x0, y0, bw, bh } = rect;
  for (let y = y0; y < y0 + bh; y++) {
    for (let x = x0; x < x0 + bw; x++) {
      const i = y * w + x;
      mask[i] = 1;
      if (px) {
        // 凸点：以格距为周期的亮点阵（模拟凸点顶面反光）
        const lx = (x - x0) % pitch;
        const ly = (y - y0) % pitch;
        const d = Math.hypot(lx - pitch / 2, ly - pitch / 2);
        const v = d < pitch * 0.28 ? 250 : 190;
        const o = i * 4;
        px[o] = v; px[o + 1] = v; px[o + 2] = v; px[o + 3] = 255;
      }
    }
  }
  if (noise > 0) {
    // 阴影：一条不在格线上的宽暗带，制造低频趋势（用于验证不会把它当周期）
    for (let y = y0; y < y0 + bh; y++) {
      for (let x = x0 + Math.floor(bw * 0.3); x < x0 + Math.floor(bw * 0.3) + noise; x++) {
        if (px) { const o = (y * w + x) * 4; px[o] = 120; px[o + 1] = 120; px[o + 2] = 120; }
      }
    }
  }
  return { mask, w, h, ...(px ? { rgba: px } : {}), degraded };
}

const span = (xStuds, zStuds, yPlates = 9) => ({
  xStuds, zStuds, yPlates, yStuds: yPlates / 2.5,
  aspect: { xy: xStuds / (yPlates / 2.5), zy: zStuds / (yPlates / 2.5), xz: xStuds / zStuds },
});

test('SCALE.1: 宽度相同、长度不同的两个合成设计 → 求解器随照片恢复不同 Z', () => {
  const pitch = 20;
  // 两个设计：同样 8 格宽，深度分别 10 格与 16 格
  const mk = (bw, bh) => makeOrthoMask({
    w: 420, h: 420, pitch, rect: { x0: 60, y0: 60, bw, bh },
  });
  const short = mk(8 * pitch, 10 * pitch);
  const long = mk(8 * pitch, 16 * pitch);

  const ps = estimateStudPitch(short);
  const pl = estimateStudPitch(long);
  assert.equal(ps.ok, true, `短设计应解出凸点：${JSON.stringify(ps)}`);
  assert.equal(pl.ok, true, `长设计应解出凸点：${JSON.stringify(pl)}`);
  assert.ok(Math.abs(ps.pitchPx - pitch) <= 2, `短设计格距应≈${pitch}，实际 ${ps.pitchPx}`);
  assert.ok(Math.abs(pl.pitchPx - pitch) <= 2, `长设计格距应≈${pitch}，实际 ${pl.pitchPx}`);
  assert.notEqual(ps.zStuds, pl.zStuds, `长度不同必须解出不同 Z（实得 ${ps.zStuds} vs ${pl.zStuds}）`);
  assert.ok(pl.zStuds > ps.zStuds, `更长的设计应解出更大的 Z`);

  // 走 solveDimensions：auto 分支应把这两个设计解成不同的 Z
  const a = solveDimensions(span(8, 10), { targetXY: 8 / 3.6, targetZY: 10 / 3.6, targetXZ: 8 / 10 },
    { dimsBase: 'auto', orthoMask: short });
  const b = solveDimensions(span(8, 16), { targetXY: 8 / 3.6, targetZY: 16 / 3.6, targetXZ: 8 / 16 },
    { dimsBase: 'auto', orthoMask: long });
  assert.equal(a.targets.base, 'xz', `auto 应命中 xz：${JSON.stringify(a.targets)}`);
  assert.equal(b.targets.base, 'xz');
  assert.ok(b.targets.targetZStuds > a.targets.targetZStuds,
    `Z 应随照片长度增加：${a.targets.targetZStuds} vs ${b.targets.targetZStuds}`);
});

test('SCALE.2: 同一矩形旋转 90° / 换分辨率 / 改变留白 → 格数与轴映射稳定', () => {
  const pitch = 20;
  const W = 8 * pitch, H = 14 * pitch;
  const base = makeOrthoMask({ w: 460, h: 460, pitch, rect: { x0: 50, y0: 50, bw: W, bh: H } });
  const r0 = estimateStudPitch(base);
  assert.equal(r0.ok, true, JSON.stringify(r0));
  assert.equal(r0.xStuds, 8);
  assert.equal(r0.zStuds, 14);

  // (a) 旋转 90°：掩膜与纹理一起转，X/Z 必须互换而不是乱掉
  const rot = (() => {
    const w = base.h, h = base.w;
    const mask = new Uint8Array(w * h);
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < base.h; y++) {
      for (let x = 0; x < base.w; x++) {
        const src = y * base.w + x;
        // 顺时针 90°：(x,y) → (h-1-y, x)
        const dx = base.h - 1 - y, dy = x;
        const dst = dy * w + dx;
        mask[dst] = base.mask[src];
        rgba[dst * 4] = base.rgba[src * 4];
        rgba[dst * 4 + 1] = base.rgba[src * 4 + 1];
        rgba[dst * 4 + 2] = base.rgba[src * 4 + 2];
        rgba[dst * 4 + 3] = 255;
      }
    }
    return { mask, w, h, rgba, degraded: false };
  })();
  const r90 = estimateStudPitch(rot);
  assert.equal(r90.ok, true, JSON.stringify(r90));
  assert.ok(Math.abs(r90.pitchPx - r0.pitchPx) <= 2, `旋转后格距应稳定：${r0.pitchPx} → ${r90.pitchPx}`);
  assert.equal(r90.xStuds, 14, `旋转后 X 应等于原 Z（14），实际 ${r90.xStuds}`);
  assert.equal(r90.zStuds, 8, `旋转后 Z 应等于原 X（8），实际 ${r90.zStuds}`);

  // (b) 换分辨率（格距 20 → 12）+ 改变留白（矩形位置不同）：格数必须不变
  const other = makeOrthoMask({ w: 260, h: 300, pitch: 12, rect: { x0: 30, y0: 40, bw: 8 * 12, bh: 14 * 12 } });
  const r12 = estimateStudPitch(other);
  assert.equal(r12.ok, true, JSON.stringify(r12));
  assert.equal(r12.xStuds, 8, `换分辨率后 X 应仍为 8，实际 ${r12.xStuds}`);
  assert.equal(r12.zStuds, 14, `换分辨率后 Z 应仍为 14，实际 ${r12.zStuds}`);
});

test('SCALE.3: 去掉可靠凸点 / 引入阴影 / 显式尺寸 → 回退原因可解释且显式尺寸优先', () => {
  // (a) 无纹理纯色矩形 → no-pitch → auto 回退 yPlates，并写明原因
  const flat = makeOrthoMask({ w: 300, h: 300, pitch: 20, rect: { x0: 50, y0: 50, bw: 160, bh: 200 }, rgba: false });
  const flatRes = estimateStudPitch(flat);
  assert.equal(flatRes.ok, false);
  assert.equal(flatRes.reason, 'no-pitch');
  const fb = solveDimensions(span(8, 8), { targetXY: 2.2, targetZY: 3.6, targetXZ: 0.9 }, { dimsBase: 'auto', orthoMask: flat });
  assert.equal(fb.targets.base, 'yPlates', `无凸点时应回退 yPlates：${JSON.stringify(fb.targets)}`);
  assert.equal(fb.targets.baseFallback, 'no-pitch');
  assert.equal(fb.targets.baseRequested, 'auto', '应记录"请求的是 auto"以便追溯');

  // (b) 降级掩膜 → degraded-ortho-mask
  const deg = solveDimensions(span(8, 8), { targetXY: 2.2, targetZY: 3.6, targetXZ: 0.9 },
    { dimsBase: 'auto', orthoMask: { ...flat, degraded: true } });
  assert.equal(deg.targets.base, 'yPlates');
  assert.equal(deg.targets.baseFallback, 'degraded-ortho-mask');

  // (c) 阴影：宽暗带制造低频趋势，不应被当成凸点周期；即便解出也必须自洽
  const shadowed = makeOrthoMask({ w: 420, h: 420, pitch: 20, rect: { x0: 60, y0: 60, bw: 160, bh: 280 }, noise: 60 });
  const sh = estimateStudPitch(shadowed);
  if (sh.ok) {
    assert.ok(Math.abs(sh.pitchPx - 20) <= 3, `阴影下格距仍应接近 20，实际 ${sh.pitchPx}`);
  } else {
    assert.ok(['no-pitch', 'aspect-mismatch'].includes(sh.reason), `阴影下失败原因应可解释，实际 ${sh.reason}`);
  }

  // (d) 显式尺寸优先：即使掩膜可用，显式 --dims 也必须覆盖（保持既有语义）
  const good = makeOrthoMask({ w: 420, h: 420, pitch: 20, rect: { x0: 60, y0: 60, bw: 8 * 20, bh: 14 * 20 } });
  const explicit = solveDimensions(span(8, 14), { targetXY: 2.2, targetZY: 3.9, targetXZ: 0.57 },
    { dimsBase: 'auto', orthoMask: good, baseWidth: 9, baseDepth: 17 });
  // 有显式 base 宽/深时，xz 分支走 hasExplicit：base 仍是 'xz'，但取值必须来自显式参数而非凸点
  assert.equal(explicit.targets.base, 'xz');
  assert.equal(explicit.targets.targetXStuds, 9, '显式 baseWidth 必须优先');
  assert.equal(explicit.targets.targetZStuds, 17, '显式 baseDepth 必须优先');
  assert.equal(explicit.targets.studPitchEstimate, undefined, '显式尺寸路径不应再估凸点周期');

  // (e) 完全不传 orthoMask → no-xz-anchor
  const noMask = solveDimensions(span(8, 8), { targetXY: 2.2, targetZY: 3.6, targetXZ: 0.9 }, { dimsBase: 'auto' });
  assert.equal(noMask.targets.base, 'yPlates');
  assert.equal(noMask.targets.baseFallback, 'no-xz-anchor');
});
