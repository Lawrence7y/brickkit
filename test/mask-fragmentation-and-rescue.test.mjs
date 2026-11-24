import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  SUBJECT_MIN_MAIN,
  SUBJECT_MAX_FRAGS,
  SUBJECT_WEAK_MAIN,
  classifyFragmentation,
  rescueWhiteBgMask,
  extractPhotoMask,
  rgbaToLab,
  foregroundComponents,
} from '../src/core/diff/mask-extract.js';

function blankRgba(w, h, [r, g, b, a = 255] = [248, 248, 248, 255]) {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return { data, w, h };
}

function fillRect(img, x0, y0, rw, rh, [r, g, b, a = 255]) {
  const x1 = Math.min(img.w, x0 + rw);
  const y1 = Math.min(img.h, y0 + rh);
  for (let y = Math.max(0, y0); y < y1; y++) {
    for (let x = Math.max(0, x0); x < x1; x++) {
      const o = (y * img.w + x) * 4;
      img.data[o] = r;
      img.data[o + 1] = g;
      img.data[o + 2] = b;
      img.data[o + 3] = a;
    }
  }
  return img;
}

function strokeRect(img, x0, y0, rw, rh, t, rgba) {
  fillRect(img, x0, y0, rw, t, rgba);
  fillRect(img, x0, y0 + rh - t, rw, t, rgba);
  fillRect(img, x0, y0, t, rh, rgba);
  fillRect(img, x0 + rw - t, y0, t, rh, rgba);
  return img;
}

async function toPng(img) {
  return sharp(Buffer.from(img.data.buffer, img.byteOffset, img.data.length), {
    raw: { width: img.w, height: img.h, channels: 4 },
  }).png().toBuffer();
}

test('M1 classifyFragmentation：精确复现文档 6 个实测用例及边界条件', () => {
  assert.equal(SUBJECT_MIN_MAIN, 0.55);
  assert.equal(SUBJECT_MAX_FRAGS, 4);
  assert.equal(SUBJECT_WEAK_MAIN, 0.80);

  const cases = [
    { name: 'left_270', comps: { main: 0.441, major: 0.9536, count: 5 }, verdict: 'fragmented', triggers: ['main-below-floor', 'too-many-fragments'] },
    { name: 'back_180', comps: { main: 0.387, major: 0.92, count: 6 }, verdict: 'fragmented', triggers: ['main-below-floor', 'too-many-fragments'] },
    { name: 'front_0', comps: { main: 0.457, major: 0.91, count: 4 }, verdict: 'fragmented', triggers: ['main-below-floor', 'too-many-fragments'] },
    { name: 'top_88', comps: { main: 0.208, major: 0.85, count: 11 }, verdict: 'fragmented', triggers: ['main-below-floor', 'too-many-fragments'] },
    { name: 'right_90', comps: { main: 0.711, major: 0.96, count: 3 }, verdict: 'weak', triggers: [] },
    { name: 'bottom_88', comps: { main: 1.0, major: 1.0, count: 1 }, verdict: 'ok', triggers: [] },
  ];
  for (const c of cases) {
    const res = classifyFragmentation(c.comps);
    assert.equal(res.verdict, c.verdict, `${c.name} verdict`);
    assert.deepEqual(res.triggers, c.triggers, `${c.name} triggers`);
    assert.equal(res.main, c.comps.main);
    assert.equal(res.major, c.comps.major);
    assert.equal(res.count, c.comps.count);
  }

  // 独立触发边界：仅 T1 / 仅 T2 / 高主块多碎屑仍 ok / 零分量
  assert.deepEqual(classifyFragmentation({ main: 0.54, major: 0.95, count: 2 }), {
    main: 0.54, major: 0.95, count: 2, verdict: 'fragmented', triggers: ['main-below-floor'],
  });
  assert.deepEqual(classifyFragmentation({ main: 0.65, major: 0.95, count: 4 }), {
    main: 0.65, major: 0.95, count: 4, verdict: 'fragmented', triggers: ['too-many-fragments'],
  });
  assert.deepEqual(classifyFragmentation({ main: 0.82, major: 0.95, count: 5 }), {
    main: 0.82, major: 0.95, count: 5, verdict: 'ok', triggers: [],
  });
  assert.deepEqual(classifyFragmentation({ main: 0.55, major: 0.95, count: 3 }), {
    main: 0.55, major: 0.95, count: 3, verdict: 'weak', triggers: [],
  });
  assert.deepEqual(classifyFragmentation({ main: 0, major: 0, count: 0 }), {
    main: 0, major: 0, count: 0, verdict: 'fragmented', triggers: ['main-below-floor'],
  });
});

test('M1 extractPhotoMask（whiteRescue 关闭）：追加诊断字段且 100% 不改 degraded 与 maskConfidence', async () => {
  // 1) 均匀背景单块前景 → single-bg-flood, border-ratio
  const clean = blankRgba(512, 512, [232, 232, 232, 255]);
  fillRect(clean, 128, 128, 256, 256, [200, 30, 30, 255]);
  const rClean = await extractPhotoMask(await toPng(clean));
  assert.equal(rClean.maskPath, 'single-bg-flood');
  assert.equal(rClean.degraded, false);
  assert.ok(rClean.maskConfidence > 0.99);
  assert.equal(rClean.maskConfidenceSource, 'border-ratio');
  assert.ok(rClean.maskMainRatio > 0.99);
  assert.equal(rClean.fragmentation.verdict, 'ok');

  // 2) subject 通道下 4 块等面积分离零件（major=1.0 >= 0.90，但 main=0.25 < 0.55）：
  //    旧口径必须保持 degraded=false 且 maskConfidence=1.0，同时 fragmentation 准确告警为 fragmented
  const frag = blankRgba(512, 512, [245, 245, 245, 255]);
  fillRect(frag, 120, 120, 90, 90, [30, 50, 140, 255]);
  fillRect(frag, 300, 120, 90, 90, [30, 50, 140, 255]);
  fillRect(frag, 120, 300, 90, 90, [30, 50, 140, 255]);
  fillRect(frag, 300, 300, 90, 90, [30, 50, 140, 255]);
  const fragPng = await toPng(frag);
  const rSub = await extractPhotoMask(fragPng, { subject: [0.15, 0.15, 0.70, 0.70] });
  assert.equal(rSub.maskPath, 'subject-flood');
  assert.equal(rSub.degraded, false, 'M1 仅告警，不得改变 subject-flood 的 degraded 口径');
  assert.ok(rSub.maskConfidence >= 0.99, 'maskConfidence 仍等于 comps.major');
  assert.equal(rSub.maskConfidenceSource, 'major-sum');
  assert.ok(Math.abs(rSub.maskMainRatio - 0.25) < 0.02);
  assert.equal(rSub.fragmentation.verdict, 'fragmented');
  assert.deepEqual(rSub.fragmentation.triggers, ['main-below-floor', 'too-many-fragments']);

  // 3) 默认 whiteRescue=false 时白底碎片化模型不会走救援通道
  assert.notEqual(rSub.maskPath, 'white-bg-rescue');
});

/** 构造白底浅色件合成图：L>90 白纸 + 深色机身 + 带微弱灰影轮廓的白色机翼/机鼻 + 深色翼尖/鼻锥 */
function whiteOnWhiteShip() {
  const img = blankRgba(512, 512, [248, 248, 248, 255]); // L ≈ 97.5 白纸
  // 白色左翼、右翼、机鼻（[244,244,244]），外圈 2px 微弱灰影轮廓（[212,212,212]，ΔE ≈ 12 < 18）
  fillRect(img, 76, 206, 136, 100, [244, 244, 244, 255]);
  strokeRect(img, 76, 206, 136, 100, 2, [212, 212, 212, 255]);

  fillRect(img, 300, 206, 136, 100, [244, 244, 244, 255]);
  strokeRect(img, 300, 206, 136, 100, 2, [212, 212, 212, 255]);

  fillRect(img, 224, 150, 64, 52, [244, 244, 244, 255]);
  strokeRect(img, 224, 150, 64, 52, 2, [212, 212, 212, 255]);

  // 深色机身 + 3 个与机身被白翼/白机鼻隔开的深色端部件（共占画幅 ~10%，bgRatio <= 0.92，4 块且主块 < 0.55）
  fillRect(img, 206, 196, 100, 120, [24, 24, 24, 255]);   // 机身 12000 px
  fillRect(img, 76, 216, 60, 80, [24, 24, 24, 255]);      // 左翼尖 4800 px
  fillRect(img, 376, 216, 60, 80, [24, 24, 24, 255]);     // 右翼尖 4800 px
  fillRect(img, 216, 104, 80, 56, [24, 24, 24, 255]);     // 深色机鼻尖 4480 px
  return img;
}

test('M2 whiteRescue：白底浅色件合成图基线碎片化丢翼，开启 whiteRescue 后完整救回主块且不吞背景', async () => {
  const png = await toPng(whiteOnWhiteShip());

  // 默认关闭 whiteRescue：基础 flood-fill 吞掉白翼/白机鼻，4 块分离
  const baseDefault = await extractPhotoMask(png);
  assert.equal(baseDefault.fragmentation.verdict, 'fragmented');
  assert.ok(baseDefault.maskMainRatio < 0.55, `默认路径应碎片化，实际 main=${baseDefault.maskMainRatio}`);
  assert.equal(baseDefault.mask[256 * baseDefault.w + 160], 0, '默认路径白翼内部像素被白底吞掉');

  // 开启 whiteRescue（无 subject 路径）
  const rescued = await extractPhotoMask(png, { whiteRescue: true });
  assert.equal(rescued.maskPath, 'white-bg-rescue');
  assert.equal(rescued.degraded, false);
  assert.ok(rescued.maskMainRatio >= 0.65, `救援后主块应 >= 0.65，实际 ${rescued.maskMainRatio}`);
  assert.equal(rescued.fragmentation.verdict, 'ok');
  assert.equal(rescued.mask[256 * rescued.w + 160], 1, '左白翼内部像素必须被完整救回');
  assert.equal(rescued.mask[256 * rescued.w + 350], 1, '右白翼内部像素必须被完整救回');
  assert.equal(rescued.mask[176 * rescued.w + 256], 1, '白机鼻内部像素必须被完整救回');
  // 不得吞噬白纸背景
  for (const [bx, by] of [[20, 20], [490, 20], [20, 490], [490, 490], [40, 256], [470, 256]]) {
    assert.equal(rescued.mask[by * rescued.w + bx], 0, `背景坐标 (${bx},${by}) 不得被吞进前景`);
  }
  assert.ok(rescued.bgRatio >= 0.05 && rescued.bgRatio <= 0.95);
  assert.ok(rescued.rescueStats.borderMedianL > 82);
  assert.ok(rescued.rescueStats.newMain > rescued.rescueStats.baseMain + 0.08);

  // 开启 whiteRescue（subject 路径）
  const rescuedSub = await extractPhotoMask(png, { subject: [0.10, 0.15, 0.80, 0.70], whiteRescue: true });
  assert.equal(rescuedSub.maskPath, 'white-bg-rescue');
  assert.equal(rescuedSub.degraded, false);
  assert.ok(rescuedSub.maskMainRatio >= 0.65);
  assert.equal(rescuedSub.mask[256 * rescuedSub.w + 160], 1);
  assert.equal(rescuedSub.mask[20 * rescuedSub.w + 20], 0);
});

test('M2 守门条件：非白底（L<65 或高彩度 chroma>16）、非碎片化及自定义阈值守门', () => {
  // 1) 深灰底（L≈46 < 65），即使碎片化也不触发
  const darkBg = blankRgba(256, 256, [110, 110, 110, 255]);
  fillRect(darkBg, 40, 40, 40, 40, [20, 20, 20, 255]);
  fillRect(darkBg, 160, 40, 40, 40, [20, 20, 20, 255]);
  fillRect(darkBg, 40, 160, 40, 40, [20, 20, 20, 255]);
  fillRect(darkBg, 160, 160, 40, 40, [20, 20, 20, 255]);
  const baseDark = new Uint8Array(256 * 256);
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
    if (darkBg.data[(y * 256 + x) * 4] < 50) baseDark[y * 256 + x] = 1;
  }
  const rDark = rescueWhiteBgMask(darkBg.data, rgbaToLab(darkBg.data, 256 * 256), 256, 256, baseDark);
  assert.equal(rDark.accepted, false);
  assert.equal(rDark.rescueStats.reason, 'not-white-bg');

  // 2) 高亮但高彩度背景（明黄 L>80, chroma>16）仍应拒绝
  const yellowBg = blankRgba(256, 256, [245, 225, 45, 255]);
  fillRect(yellowBg, 40, 40, 40, 40, [20, 20, 20, 255]);
  fillRect(yellowBg, 160, 40, 40, 40, [20, 20, 20, 255]);
  fillRect(yellowBg, 40, 160, 40, 40, [20, 20, 20, 255]);
  fillRect(yellowBg, 160, 160, 40, 40, [20, 20, 20, 255]);
  const rYellow = rescueWhiteBgMask(yellowBg.data, rgbaToLab(yellowBg.data, 256 * 256), 256, 256, baseDark);
  assert.equal(rYellow.accepted, false);
  assert.equal(rYellow.rescueStats.reason, 'not-white-bg');
  assert.ok(rYellow.rescueStats.borderMedianL > 65);
  assert.ok(rYellow.rescueStats.borderChroma > 16);

  // 3) 白底但未碎片化（单一主块）不触发
  const whiteOk = blankRgba(256, 256, [248, 248, 248, 255]);
  fillRect(whiteOk, 64, 64, 128, 128, [40, 40, 40, 255]);
  const baseOk = new Uint8Array(256 * 256);
  for (let y = 64; y < 192; y++) for (let x = 64; x < 192; x++) baseOk[y * 256 + x] = 1;
  const rOk = rescueWhiteBgMask(whiteOk.data, rgbaToLab(whiteOk.data, 256 * 256), 256, 256, baseOk);
  assert.equal(rOk.accepted, false);
  assert.equal(rOk.rescueStats.reason, 'not-fragmented');
});

test('M2 室内暖光白纸（L≈72, chroma<=16）可通过默认白底阈值，且支持 minWhiteL/maxWhiteChroma 覆盖', async () => {
  // 室内暖光 A4 纸底（[186, 179, 170] -> L≈73.3, chroma≈5.2）+ 微弱阴影轮廓浅灰翼 + 深色机身端部件
  const warm = blankRgba(512, 512, [186, 179, 170, 255]);
  fillRect(warm, 76, 206, 136, 100, [184, 177, 168, 255]);
  strokeRect(warm, 76, 206, 136, 100, 2, [146, 140, 132, 255]);
  fillRect(warm, 300, 206, 136, 100, [184, 177, 168, 255]);
  strokeRect(warm, 300, 206, 136, 100, 2, [146, 140, 132, 255]);
  fillRect(warm, 224, 150, 64, 52, [184, 177, 168, 255]);
  strokeRect(warm, 224, 150, 64, 52, 2, [146, 140, 132, 255]);
  fillRect(warm, 206, 196, 100, 120, [24, 24, 24, 255]);
  fillRect(warm, 76, 216, 60, 80, [24, 24, 24, 255]);
  fillRect(warm, 376, 216, 60, 80, [24, 24, 24, 255]);
  fillRect(warm, 216, 104, 80, 56, [24, 24, 24, 255]);

  const warmPng = await toPng(warm);
  const baseWarm = await extractPhotoMask(warmPng);
  assert.equal(baseWarm.fragmentation.verdict, 'fragmented');
  assert.notEqual(baseWarm.maskPath, 'white-bg-rescue');

  const rescuedWarm = await extractPhotoMask(warmPng, { whiteRescue: true });
  assert.equal(rescuedWarm.maskPath, 'white-bg-rescue');
  assert.ok(rescuedWarm.rescueStats.borderMedianL >= 65 && rescuedWarm.rescueStats.borderMedianL < 80);
  assert.ok(rescuedWarm.rescueStats.borderChroma <= 16);
  assert.ok(rescuedWarm.maskMainRatio >= 0.65);

  // 调用方收紧 minWhiteL=82 或 maxWhiteChroma=3 时应拒绝救援并回退基础路径
  const strictL = await extractPhotoMask(warmPng, { whiteRescue: true, minWhiteL: 82 });
  assert.notEqual(strictL.maskPath, 'white-bg-rescue');
  const strictC = await extractPhotoMask(warmPng, { whiteRescue: true, maxWhiteChroma: 3 });
  assert.notEqual(strictC.maskPath, 'white-bg-rescue');
});

test('M2 symmetricRescue：对侧局部梯度/明度支持时对称救回破口白翼；对侧为空白白纸时绝不盲涂实心块', async () => {
  // 1) 右翼轮廓完整闭合，左翼翼尖处阴影线存在 24px 大破口（闭运算本身封不住），但上下缘仍有真实微弱阴影线支持
  const symImg = blankRgba(512, 512, [248, 248, 248, 255]);
  // 右翼完整闭合
  fillRect(symImg, 294, 211, 132, 90, [244, 244, 244, 255]);
  strokeRect(symImg, 294, 211, 132, 90, 2, [212, 212, 212, 255]);
  // 左翼上下缘有微弱阴影线（[222,222,222]），但外侧翼尖与中部留出大破口
  fillRect(symImg, 86, 211, 132, 90, [242, 242, 242, 255]);
  fillRect(symImg, 86, 211, 132, 2, [215, 215, 215, 255]);
  fillRect(symImg, 86, 299, 132, 2, [215, 215, 215, 255]);
  // 对称深色机身 + 左右/上下小块（保证基线碎片化）
  fillRect(symImg, 216, 196, 80, 120, [42, 42, 42, 255]);
  fillRect(symImg, 86, 226, 24, 30, [42, 42, 42, 255]);
  fillRect(symImg, 402, 226, 24, 30, [42, 42, 42, 255]);
  fillRect(symImg, 236, 120, 40, 30, [42, 42, 42, 255]);
  fillRect(symImg, 236, 360, 40, 30, [42, 42, 42, 255]);

  const symRes = await extractPhotoMask(await toPng(symImg), { whiteRescue: true, symmetricRescue: true });
  assert.equal(symRes.maskPath, 'white-bg-rescue');
  assert.equal(symRes.rescueStats.symmetricApplied, true);
  assert.ok(symRes.maskMainRatio >= 0.65);
  assert.equal(symRes.mask[256 * symRes.w + 150], 1, '有局部边缘/明度支撑的破口左翼应通过对称救援恢复');

  // 2) 非对称模型：仅右侧有白色机翼，左侧完全是均匀纯白纸（无任何梯度或明度变化）
  const asymImg = blankRgba(512, 512, [248, 248, 248, 255]);
  fillRect(asymImg, 294, 211, 132, 90, [244, 244, 244, 255]);
  strokeRect(asymImg, 294, 211, 132, 90, 2, [212, 212, 212, 255]);
  fillRect(asymImg, 216, 196, 80, 120, [42, 42, 42, 255]);
  fillRect(asymImg, 390, 226, 36, 60, [42, 42, 42, 255]);
  fillRect(asymImg, 236, 120, 40, 30, [42, 42, 42, 255]);
  fillRect(asymImg, 236, 360, 40, 30, [42, 42, 42, 255]);

  const asymRes = await extractPhotoMask(await toPng(asymImg), { whiteRescue: true, symmetricRescue: true });
  assert.equal(asymRes.maskPath, 'white-bg-rescue');
  assert.equal(asymRes.rescueStats.symmetricApplied, false, '对侧是空白纸面时绝不可盲涂对称块');
  assert.equal(asymRes.mask[256 * asymRes.w + 150], 0, '空白左侧不得被误涂成前景');
});
