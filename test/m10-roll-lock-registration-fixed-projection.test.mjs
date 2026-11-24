import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  rotatePrepared,
  computeMaskDigest,
  maskExtremes,
  computeIdAnchors,
  rotateIdMap,
  maskSymmetry,
  maskSymmetryAxes,
  normalizeLockedRoll,
  prepareRender,
} from '../src/core/diff.js';
import { pairWith } from '../src/core/diff/attribution.js';
import { normalizeCameraSpec } from '../src/core/diff/render-session.js';

// ------------------------------------------------------------------ 合成掩膜工具
function blank(w, h) {
  return { mask: new Uint8Array(w * h), rgba: new Uint8Array(w * h * 4), w, h, classes: new Uint8Array(w * h) };
}
function fill(p, x0, y0, rw, rh, rgba = [200, 40, 40, 255]) {
  for (let y = y0; y < y0 + rh; y++) {
    for (let x = x0; x < x0 + rw; x++) {
      const i = y * p.w + x;
      p.mask[i] = 1;
      p.rgba[i * 4] = rgba[0]; p.rgba[i * 4 + 1] = rgba[1]; p.rgba[i * 4 + 2] = rgba[2]; p.rgba[i * 4 + 3] = rgba[3];
    }
  }
  return p;
}
function prepared(p, extra = {}) {
  return { ...p, maskConfidence: 1, degraded: false, hist: null, classes: p.classes, ...extra };
}

// M10.1 ── 不对称测试图：90° 与 270° 必须把「首/尾」对调
test('M10.1 rotatePrepared 90°/270° 在不对称测试图上对调首尾（机头/机尾锚点）', () => {
  const w = 120, h = 80;
  const p = blank(w, h);
  // 机身长条：横向 20..100，纵向 20..60
  fill(p, 20, 20, 80, 40);
  // 机头标记（+x 端）= 一个明显的凸起；机尾端无凸起 —— 图本身左右不对称
  fill(p, 100, 34, 12, 12);
  // 机尾缺口：在 -x 端挖掉一块（用 rgba alpha 0 + mask 0 表示背景）
  for (let y = 20; y < 30; y++) for (let x = 20; x < 34; x++) { const i = y * w + x; p.mask[i] = 0; p.rgba[i * 4 + 3] = 0; }

  const r90 = rotatePrepared(p, 90);
  const r270 = rotatePrepared(p, 270);

  // 机头标记 = 最右端（maxX=111）；机尾缺口让最左端（minX=20）成为机尾。
  const e0 = maskExtremes(p);
  const e90 = maskExtremes(r90);
  const e270 = maskExtremes(r270);
  assert.ok(e0 && e90 && e270);
  assert.equal(e0.right.x, 111);
  assert.equal(e0.left.x, 20);

  // rotatePrepared 的 90° 顺时针映射：dest = (h-1-sy, sx)；270°：dest = (sy, w-1-sx)。
  // 因此「源图最右端」在 90° 后落到最下缘（y = 源 maxX），在 270° 后落到最上缘（y = w-1-源 maxX）。
  assert.equal(r90.w, 80); assert.equal(r90.h, 120);
  assert.equal(r270.w, 80); assert.equal(r270.h, 120);
  assert.equal(e90.bottom.y, e0.right.x, '90°：机头应落到最下缘');
  assert.equal(e270.top.y, (w - 1) - e0.right.x, '270°：机头应落到最上缘');
  assert.equal(e90.top.y, e0.left.x, '90°：机尾应落到最上缘');
  assert.equal(e270.bottom.y, (w - 1) - e0.left.x, '270°：机尾应落到最下缘');
  // 首尾在两次旋转里严格对调：90° 机头在下、270° 机头在上
  assert.ok(e90.bottom.y > e90.top.y, '90° 机头必须在机尾下方');
  assert.ok(e270.top.y < e270.bottom.y, '270° 机头必须在机尾上方');

  // 哈希：两张旋转图内容不同 ⇒ 交接指纹不同；同一角度重算必须逐位一致
  const d90 = computeMaskDigest(r90, { roll: 90 });
  const d270 = computeMaskDigest(r270, { roll: 270 });
  assert.notEqual(d90.sha1, d270.sha1);
  assert.deepEqual(computeMaskDigest(rotatePrepared(p, 90), { roll: 90 }), d90);
  assert.equal(d90.foregroundPixels, d270.foregroundPixels, '旋转不改前景像素数');
});

// M10.2 ── ID 缓冲锚点：同一组零件在 90°/270° 下必须换到相反两侧
test('M10.2 computeIdAnchors：90°/270° 把机头/机尾零件换到相反两侧', () => {
  const w = 100, h = 100;
  const idMap = new Uint16Array(w * h);
  // part 1 = 机头块（右侧），part 2 = 机尾块（左侧）
  for (let y = 40; y < 60; y++) for (let x = 80; x < 95; x++) idMap[y * w + x] = 1;
  for (let y = 40; y < 60; y++) for (let x = 5; x < 20; x++) idMap[y * w + x] = 2;
  const idInfo = { idMap, w, h, partIds: ['nose', 'tail'] };
  const anchors = [{ name: 'nose', parts: ['nose'] }, { name: 'tail', parts: ['tail'] }];

  const a90 = computeIdAnchors(idInfo, 90, anchors, { w, h });
  const a270 = computeIdAnchors(idInfo, 270, anchors, { w, h });
  const nose90 = a90.find((a) => a.name === 'nose');
  const tail90 = a90.find((a) => a.name === 'tail');
  const nose270 = a270.find((a) => a.name === 'nose');
  const tail270 = a270.find((a) => a.name === 'tail');
  assert.ok(nose90.pixels > 0 && tail90.pixels > 0);
  // 90° 顺时针：右侧机头 → 下方；左侧机尾 → 上方
  assert.ok(nose90.maskPx.y > tail90.maskPx.y, '90° 时机头应在机尾下方');
  assert.ok(nose270.maskPx.y < tail270.maskPx.y, '270° 时机头应在机尾上方');
  // 两次旋转的机头纵向坐标和为整幅高度（严格对调）
  assert.ok(Math.abs((nose90.maskPx.y + nose270.maskPx.y) - (h - 1)) <= 1.5);
  // 横向：旋转后同侧（都落在中轴附近），横向差应远小于原图两端距离
  assert.ok(Math.abs(nose90.maskPx.x - tail90.maskPx.x) < 5);
});

// M10.3 ── 逐轴对称度与融合值口径一致（左右 = x 轴）
test('M10.3 maskSymmetryAxes 的融合值与 maskSymmetry 逐位一致，并能区分左右/上下', () => {
  const w = 60, h = 40;
  const sym = blank(w, h); fill(sym, 10, 10, 40, 20);
  const axes = maskSymmetryAxes(sym.mask, w, h);
  assert.equal(axes.symmetry, maskSymmetry(sym.mask, w, h));
  assert.ok(axes.x > 0.95 && axes.y > 0.95, '矩形左右/上下镜像都应接近 1');

  // 风车状：四臂各偏一侧 → 两条镜像轴都显著下降
  const pin = blank(w, h);
  fill(pin, 26, 2, 8, 14);   // 上臂偏右
  fill(pin, 44, 26, 14, 8);  // 右臂偏下
  fill(pin, 26, 24, 8, 14);  // 下臂偏左
  fill(pin, 2, 6, 14, 8);    // 左臂偏上
  const pa = maskSymmetryAxes(pin.mask, w, h);
  assert.equal(pa.symmetry, maskSymmetry(pin.mask, w, h));
  assert.ok(pa.symmetry < axes.symmetry - 0.1, '风车状对称度应显著低于矩形');
});

// M10.4 ── 配准分解：手性门禁短路注册时，reason 必须明确且 pre==post
test('M10.4 pairWith：chiralMismatch 短路配准，iouPreRegistration 保留原轮廓', async () => {
  const w = 200, h = 200;
  const A = blank(w, h);       // 实拍：对称方块（左右镜像≈1）
  fill(A, 60, 60, 80, 80);
  const B = blank(w, h);       // 模型：同方块 + 右侧单边凸起（破坏左右手性）
  fill(B, 60, 60, 80, 80);
  fill(B, 140, 80, 24, 40);

  const m = await pairWith(A, null, { prepared: prepared(B), fast: false });
  assert.equal(m.chiralMismatch, true, '不对称模型应触发 chiralMismatch');
  assert.equal(m.registration.attempted, false);
  assert.equal(m.registration.reason, 'chiral-mismatch');
  assert.ok(Math.abs(m.registration.gate.iouPreRegistration - m.iouPreRegistration) < 1e-12);
  assert.ok(Math.abs(m.silhouetteIoU - m.iouPreRegistration) < 1e-12, '未配准 ⇒ post 必须等于 pre');
  assert.ok(m.symmetryAxes?.photo && m.symmetryAxes?.render, '逐轴对称度应随 pair 返回');
});

// M10.5 ── 配准分解：IoU 已高于上限时不执行配准（不得靠配准刷分）
test('M10.5 pairWith：IoU 超过 0.97 上限 ⇒ 不尝试配准，reason=iou-above-max', async () => {
  const w = 160, h = 160;
  const A = blank(w, h); fill(A, 40, 40, 80, 80);
  const B = blank(w, h); fill(B, 40, 40, 80, 80);
  const m = await pairWith(A, null, { prepared: prepared(B) });
  assert.ok(m.iouPreRegistration > 0.97);
  assert.equal(m.registration.attempted, false);
  assert.equal(m.registration.reason, 'iou-above-max');
  assert.equal(m.registration.iou, null);
  assert.equal(m.registration.gain, null);
});

// M10.6 ── 配准真正被采纳时，pre 与 post 必须分开留档
test('M10.6 pairWith：配准被采纳时 pre/post 分离且 gain 可复核', async () => {
  const w = 240, h = 240;
  const A = blank(w, h);
  // 实拍：略窄、略微倾斜的机身（模拟近摄透视）
  fill(A, 60, 60, 120, 90);
  const B = blank(w, h);
  fill(B, 70, 55, 100, 100);
  const m = await pairWith(A, null, { prepared: prepared(B) });
  assert.ok(['adopted', 'no-pose-or-perspective-signal', 'not-better-than-pre'].includes(m.registration.reason), `reason=${m.registration.reason}`);
  if (m.registration.adopted) {
    assert.ok(m.registration.iou > m.iouPreRegistration);
    assert.ok(Math.abs((m.registration.iou - m.iouPreRegistration) - m.registration.gain) < 1e-12);
    assert.ok(m.silhouetteIoU >= m.iouPreRegistration);
  } else {
    assert.ok(Math.abs(m.silhouetteIoU - m.iouPreRegistration) < 1e-12);
    assert.equal(m.registration.iou, m.silhouetteIoU);
  }
});

// M10.7 ── 锁滚转与固定相机参数的入口校验
test('M10.7 normalizeLockedRoll / normalizeCameraSpec：非法值必须抛错，不得静默退回', () => {
  assert.equal(normalizeLockedRoll(undefined), null);
  assert.equal(normalizeLockedRoll(null), null);
  assert.equal(normalizeLockedRoll(90), 90);
  assert.equal(normalizeLockedRoll(270), 270);
  assert.equal(normalizeLockedRoll(-90), 270);
  assert.equal(normalizeLockedRoll(450), 90);
  assert.throws(() => normalizeLockedRoll(45), /整数倍/);
  assert.throws(() => normalizeLockedRoll('abc'), /整数倍/);

  assert.equal(normalizeCameraSpec(null), null);
  assert.deepEqual(normalizeCameraSpec({ center: [0, 3, 0], hw: 7, hh: 7 }), { center: [0, 3, 0], hw: 7, hh: 7 });
  assert.throws(() => normalizeCameraSpec({ center: [0, 3], hw: 7, hh: 7 }), /center/);
  assert.throws(() => normalizeCameraSpec({ center: [0, 3, 0], hw: 0, hh: 7 }), /hw\/hh/);
});

// M10.8 ── 固定相机是查看器的显式能力，构建产物必须带标记
test('M10.8 dist/viewer.html 含固定相机能力标记（__bkShotSupportsFixedCamera）', () => {
  const html = fs.readFileSync('dist/viewer.html', 'utf8');
  assert.ok(html.includes('__bkShotSupportsFixedCamera'), '构建产物缺少固定相机标记：调用方会拒绝在旧构建上静默退回自动取景');
});

