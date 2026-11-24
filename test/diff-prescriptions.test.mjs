// B3 单测：diff 三类结构级自然语言处方引擎（M9）。
//
// 全部用**程序化合成的掩膜 + RGBA**，不依赖真实照片与渲染：
//   · 完全一致              → 必须返回 []（防幻觉回归，最重要的一条）
//   · 照片对称、渲染缺右臂  → missing-hand（缺右侧）
//   · 照片外缘连续斜边、渲染轴对齐阶梯 → slope-vs-stair
//   · 同一区域 Tan vs White → color-shift（色号 19 vs 15）
//   · 缺 RGBA / 空掩膜 / 非法入参 → 保守返回 [] 或抛中文错误（绝不编造处方）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPrescriptions, PRESCRIPTION_CODES, PRESCRIPTION_THRESHOLDS } from '../src/core/diff/prescriptions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8'));
const hexToRgb = (hex) => {
  const h = String(hex).replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};
const rgbOf = (colorId) => hexToRgb(catalog.colors[String(colorId)].hex);

const W = 240;
const H = 160;

/** 造一份 w×h 的 RGBA（默认全透明黑，填充函数自行写） */
function blankRgba(w = W, h = H) {
  return new Uint8Array(w * h * 4);
}
/** 按掩膜把整幅涂成某个颜色（alpha 255） */
function paintByMask(rgba, mask, w, h, rgb) {
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    const p = i * 4;
    rgba[p] = rgb[0]; rgba[p + 1] = rgb[1]; rgba[p + 2] = rgb[2]; rgba[p + 3] = 255;
  }
  return rgba;
}
const fillRect = (mask, w, x0, y0, rw, rh) => {
  for (let y = y0; y < y0 + rh; y++) for (let x = x0; x < x0 + rw; x++) mask[y * w + x] = 1;
  return mask;
};

/** 对称「机身 + 左右两臂」掩膜：missingRight=true 时去掉右臂 */
function twinArmMask({ w = W, h = H, missingRight = false } = {}) {
  const m = new Uint8Array(w * h);
  fillRect(m, w, 100, 60, 40, 60);        // 中央机身 x∈[100,140)
  fillRect(m, w, 20, 70, 80, 40);         // 左臂   x∈[20,100)
  if (!missingRight) fillRect(m, w, 140, 70, 80, 40);   // 右臂 x∈[140,220)
  return m;
}

/**
 * 右缘带一段斜边的掩膜：上下两端是水平边、左缘竖直，只有 y∈[40,100) 段是斜的。
 * stair=true 时把该段换成每 20 行一跳的轴对齐阶梯（平台 + 跳变），用于验证「斜边 vs 阶梯」。
 * 刻意让上/下/左三条边都保持轴对齐，避免同一张图里出现第二条斜边干扰检测。
 */
function slantedMask({ w = W, h = H, stair = false } = {}) {
  const m = new Uint8Array(w * h);
  const rightAt = (y) => {
    if (y < 40) return 100;
    if (y >= 100) return 160;
    return stair ? 100 + Math.floor((y - 40) / 20) * 20 : 100 + (y - 40);
  };
  for (let y = 20; y < 120; y++) {
    for (let x = 20; x < Math.min(w, rightAt(y)); x++) m[y * w + x] = 1;
  }
  return m;
}

test('[P-0] 导出契约：三类 code 与阈值表可用', () => {
  assert.deepEqual([...PRESCRIPTION_CODES].sort(), ['color-shift', 'missing-hand', 'slope-vs-stair']);
  assert.equal(PRESCRIPTION_THRESHOLDS.photoHalfBalance, 0.08);
  assert.equal(PRESCRIPTION_THRESHOLDS.renderHalfImbalance, 0.20);
  assert.equal(PRESCRIPTION_THRESHOLDS.symmetryGap, 0.25);
  assert.equal(PRESCRIPTION_THRESHOLDS.colorDeltaE, 10);
  assert.ok(PRESCRIPTION_THRESHOLDS.slopeMin < PRESCRIPTION_THRESHOLDS.slopeMax);
});

test('[P-1] 防幻觉回归：照片与渲染完全一致时必须返回 []', async () => {
  const mask = twinArmMask();
  const rgba = paintByMask(blankRgba(), mask, W, H, rgbOf(71));
  const out = await buildPrescriptions({
    photoMask: mask, renderMask: mask, photoRgba: rgba, renderRgba: rgba, w: W, h: H, catalog,
  });
  assert.deepEqual(out, [], `完全一致时不得产出任何处方，实际 ${JSON.stringify(out.map((p) => p.code))}`);

  // 形状相同、颜色也相同，只是掩膜里多一个噪点：仍不应产出处方
  const noisy = new Uint8Array(mask);
  noisy[0] = 1;
  const out2 = await buildPrescriptions({
    photoMask: noisy, renderMask: mask, photoRgba: rgba, renderRgba: rgba, w: W, h: H, catalog,
  });
  assert.deepEqual(out2, [], '单像素噪声不得触发任何处方');
});

test('[P-2] missing-hand：实拍对称而渲染缺右臂 → 报右侧缺失并给出 addMirroredPair 处方', async () => {
  const photo = twinArmMask();
  const render = twinArmMask({ missingRight: true });
  const photoRgba = paintByMask(blankRgba(), photo, W, H, rgbOf(71));
  const renderRgba = paintByMask(blankRgba(), render, W, H, rgbOf(71));

  const out = await buildPrescriptions({
    photoMask: photo, renderMask: render, photoRgba, renderRgba, w: W, h: H, catalog,
  });
  const hand = out.filter((p) => p.code === 'missing-hand');
  assert.equal(hand.length, 1, `必须恰好一条 missing-hand，实际 ${JSON.stringify(out.map((p) => p.code))}`);
  const p = hand[0];
  assert.equal(p.severity, 'warning');
  assert.equal(p.evidence.missingSide, 'right', '缺的是右臂');
  assert.ok(p.evidence.photoHalfArea.imbalance <= PRESCRIPTION_THRESHOLDS.photoHalfBalance,
    `实拍半区应近似对称：${p.evidence.photoHalfArea.imbalance}`);
  assert.ok(p.evidence.renderHalfArea.imbalance >= PRESCRIPTION_THRESHOLDS.renderHalfImbalance,
    `渲染半区应明显失衡：${p.evidence.renderHalfArea.imbalance}`);
  assert.ok(p.evidence.triggers.includes('render-half-imbalance'));
  assert.ok(p.region && p.region.x > 0.5, `缺失区应落在右半区，实际 ${JSON.stringify(p.region)}`);
  assert.match(p.msg, /右半区/, '文案必须指出缺失侧');
  assert.match(p.action, /addMirroredPair/, '必须给出可执行补件方式');
  assert.match(p.action, /41769|54383|24299/, '必须点名手性件对');
});

test('[P-3] slope-vs-stair：实拍外缘连续斜边而渲染轴对齐阶梯 → 报斜边区段并建议楔形板', async () => {
  const photo = slantedMask({ stair: false });
  const render = slantedMask({ stair: true });
  const photoRgba = paintByMask(blankRgba(), photo, W, H, rgbOf(4));
  const renderRgba = paintByMask(blankRgba(), render, W, H, rgbOf(4));

  const out = await buildPrescriptions({
    photoMask: photo, renderMask: render, photoRgba, renderRgba, w: W, h: H, catalog,
  });
  const slope = out.filter((p) => p.code === 'slope-vs-stair');
  assert.equal(slope.length, 1, `必须恰好一条 slope-vs-stair，实际 ${JSON.stringify(out.map((p) => p.code))}`);
  const p = slope[0];
  // 凸出角的斜边在外缘上同时是「右缘」与「上缘」的同一条线，两者等价；
  // 判据只要求它被**识别一次**且落在真实斜线上（不允许同一斜角报两条）。
  assert.ok(['right', 'top'].includes(p.evidence.side), `detected side=${p.evidence.side}`);
  assert.ok(Math.abs(p.evidence.segment.slope) >= PRESCRIPTION_THRESHOLDS.slopeMin);
  assert.ok(Math.abs(p.evidence.segment.slope) <= PRESCRIPTION_THRESHOLDS.slopeMax);
  assert.ok(p.evidence.segment.residualPx <= PRESCRIPTION_THRESHOLDS.segmentResidualPx);
  assert.ok(p.evidence.segment.risePx >= PRESCRIPTION_THRESHOLDS.segmentMinRisePx);
  assert.ok(p.evidence.renderStair.plateauFrac >= PRESCRIPTION_THRESHOLDS.stairPlateauFrac,
    `渲染必须被判为阶梯：${JSON.stringify(p.evidence.renderStair)}`);
  assert.ok(p.evidence.renderStair.maxJump >= PRESCRIPTION_THRESHOLDS.stairMinJump);
  assert.match(p.action, /54383|41769|43722|24299/, '必须点名楔形板候选');
  assert.match(p.msg, /斜边|阶梯/);
});

test('[P-4] slope-vs-stair 反例：渲染也是同斜率斜边时不得报处方（只比「阶梯 vs 斜边」）', async () => {
  const photo = slantedMask({ stair: false });
  const rgba = paintByMask(blankRgba(), photo, W, H, rgbOf(4));
  const out = await buildPrescriptions({
    photoMask: photo, renderMask: photo, photoRgba: rgba, renderRgba: rgba, w: W, h: H, catalog,
  });
  assert.deepEqual(out.filter((p) => p.code === 'slope-vs-stair'), [], '两侧都是斜边时不是缺陷');
});

test('[P-5] slope-vs-stair 守卫：没有实拍 RGBA 时不做斜边判定（避免把阴影过渡当斜边）', async () => {
  const photo = slantedMask({ stair: false });
  const render = slantedMask({ stair: true });
  const out = await buildPrescriptions({ photoMask: photo, renderMask: render, w: W, h: H, catalog });
  assert.deepEqual(out.filter((p) => p.code === 'slope-vs-stair'), [], '缺少像素时宁可不判');
});

test('[P-6] color-shift：同一区域实拍 Tan(19)、渲染 White(15) → 报具体色号偏移', async () => {
  const mask = twinArmMask();
  const photoRgba = paintByMask(blankRgba(), mask, W, H, rgbOf(19));
  const renderRgba = paintByMask(blankRgba(), mask, W, H, rgbOf(15));

  const out = await buildPrescriptions({
    photoMask: mask, renderMask: mask, photoRgba, renderRgba, w: W, h: H, catalog,
  });
  const shift = out.filter((p) => p.code === 'color-shift');
  assert.equal(shift.length, 1, `必须恰好一条 color-shift，实际 ${JSON.stringify(out.map((p) => p.code))}`);
  const p = shift[0];
  assert.equal(p.evidence.sampled.color, 19, `实拍应采样到 Tan(19)，实际 ${p.evidence.sampled.color}`);
  assert.equal(p.evidence.rendered.color, 15, `渲染应采样到 White(15)，实际 ${p.evidence.rendered.color}`);
  assert.ok(p.evidence.deltaE >= PRESCRIPTION_THRESHOLDS.colorDeltaE, `ΔE 必须 ≥ 10，实际 ${p.evidence.deltaE}`);
  assert.match(p.msg, /Tan|White/, '文案必须点名颜色');
  assert.match(p.action, /19|15/, '处方必须给出具体色号');
  assert.ok(p.region && p.region.w > 0 && p.region.h > 0);
});

test('[P-7] color-shift 反例：同色号的轻微明暗差（White vs White 但曝光不同）不得报处方', async () => {
  const mask = twinArmMask();
  const photoRgba = paintByMask(blankRgba(), mask, W, H, rgbOf(15));
  // 同一色号整体压暗 10%：Lab 距离存在，但落在同一 LDraw 色号 → 不是选错色号
  const dark = rgbOf(15).map((v) => Math.round(v * 0.9));
  const renderRgba = paintByMask(blankRgba(), mask, W, H, dark);
  const out = await buildPrescriptions({
    photoMask: mask, renderMask: mask, photoRgba, renderRgba, w: W, h: H, catalog,
  });
  assert.deepEqual(out.filter((p) => p.code === 'color-shift'), [], '同色号的曝光差不是色号偏移');
});

test('[P-8] 空掩膜 / 无交集：不崩且返回 []', async () => {
  const empty = new Uint8Array(W * H);
  const full = twinArmMask();
  const rgba = paintByMask(blankRgba(), full, W, H, rgbOf(71));
  const a = await buildPrescriptions({ photoMask: empty, renderMask: full, photoRgba: rgba, renderRgba: rgba, w: W, h: H, catalog });
  assert.deepEqual(a, [], '实拍掩膜为空时不得编造处方');
  const b = await buildPrescriptions({ photoMask: full, renderMask: empty, photoRgba: rgba, renderRgba: rgba, w: W, h: H, catalog });
  assert.deepEqual(b, [], '渲染掩膜为空时不得编造处方');
});

test('[P-9] 入参校验：缺掩膜 / 非法 w,h 抛中文错误；接受 { mask, w, h } 包装', async () => {
  await assert.rejects(() => buildPrescriptions({ photoMask: null, renderMask: null, w: W, h: H }), /photoMask 与 renderMask/);
  await assert.rejects(() => buildPrescriptions({ photoMask: new Uint8Array(4), renderMask: new Uint8Array(4), w: 0, h: 0 }), /正整数 w\/h/);
  const mask = twinArmMask();
  const rgba = paintByMask(blankRgba(), mask, W, H, rgbOf(71));
  const out = await buildPrescriptions({
    photoMask: { mask, w: W, h: H }, renderMask: { mask, w: W, h: H }, photoRgba: rgba, renderRgba: rgba, w: W, h: H, catalog,
  });
  assert.deepEqual(out, [], '{ mask, w, h } 包装形态应等价');
});

test('[P-10] 输出形状：每条处方都有 code/severity/msg/region/evidence/action，region 归一化在 0..1', async () => {
  const photo = twinArmMask();
  const render = twinArmMask({ missingRight: true });
  const photoRgba = paintByMask(blankRgba(), photo, W, H, rgbOf(19));
  const renderRgba = paintByMask(blankRgba(), render, W, H, rgbOf(15));
  const out = await buildPrescriptions({
    photoMask: photo, renderMask: render, photoRgba, renderRgba, w: W, h: H, catalog,
  });
  assert.ok(out.length >= 2, `应同时报缺手与色偏，实际 ${JSON.stringify(out.map((p) => p.code))}`);
  for (const p of out) {
    assert.ok(PRESCRIPTION_CODES.includes(p.code), `未知 code ${p.code}`);
    assert.equal(typeof p.msg, 'string');
    assert.ok(p.msg.length > 10, '文案必须可读');
    assert.equal(typeof p.action, 'string');
    assert.ok(p.action.length > 10);
    assert.equal(p.severity, 'warning');
    assert.ok(p.evidence && typeof p.evidence === 'object');
    assert.ok(p.region, '必须有区域');
    for (const k of ['x', 'y', 'w', 'h']) {
      assert.ok(p.region[k] >= 0 && p.region[k] <= 1, `region.${k} 必须归一化到 0..1，实际 ${p.region[k]}`);
    }
  }
});
