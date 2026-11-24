import test from 'node:test';
import assert from 'node:assert/strict';

import {
  mapRgbToLdrawColor,
  detectStickerOrPrintZone,
  detectTransparentCandidate,
} from '../src/core/visual-hull.js';
import {
  identifyPart,
  buildPartDescriptorIndex,
  getDefaultMergedCatalog,
} from '../src/core/identify-part.js';

function makeMaskedImage(w, h, fgRect, bgFn, fgFn) {
  const rgba = new Uint8Array(w * h * 4);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inFg = x >= fgRect.x && x < fgRect.x + fgRect.w && y >= fgRect.y && y < fgRect.y + fgRect.h;
      const [r, g, b] = inFg ? fgFn(x - fgRect.x, y - fgRect.y, fgRect.w, fgRect.h) : bgFn(x, y);
      const i = y * w + x;
      mask[i] = inFg ? 1 : 0;
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = 255;
    }
  }
  return { rgba, mask };
}

test('M14 detectStickerOrPrintZone: 平整纯色光面板不误报，内部高频贴纸/印刷图案准确检出', () => {
  const w = 80, h = 60;
  const fgRect = { x: 10, y: 10, w: 60, h: 40 };

  // 1) 纯色平滑亮红光面板（即使外边缘与白底反差极大，内部无纹理）
  const plain = makeMaskedImage(w, h, fgRect, () => [250, 250, 250], () => [180, 12, 12]);
  const resPlain = detectStickerOrPrintZone(plain.rgba, plain.mask, w, h, fgRect);
  assert.equal(resPlain.likelyPrintedOrStickered, false);
  assert.equal(resPlain.advice, null);
  assert.ok(resPlain.edgeDensity < 0.02);

  // 2) 贴纸/印刷面板：平缓外框内部含多色条纹+徽章格纹
  const printed = makeMaskedImage(
    w,
    h,
    fgRect,
    () => [250, 250, 250],
    (lx, ly, rw, rh) => {
      if (lx > 8 && lx < rw - 8 && ly > 6 && ly < rh - 6) {
        const band = ((Math.floor(lx / 4) + Math.floor(ly / 4)) % 3);
        if (band === 0) return [245, 200, 15];
        if (band === 1) return [25, 45, 165];
        return [240, 240, 240];
      }
      return [180, 12, 12];
    }
  );
  const resPrinted = detectStickerOrPrintZone(printed.rgba, printed.mask, w, h, fgRect);
  assert.equal(resPrinted.likelyPrintedOrStickered, true);
  assert.ok(resPrinted.edgeDensity >= 0.06);
  assert.ok(resPrinted.colorEntropy >= 0.85);
  assert.match(resPrinted.advice, /印刷\/贴纸/);
});

test('M14 透明色盘与透明件检测: 默认色盘保持不透明不变，preferTransparent 精准命中透明色号', () => {
  // 默认不开启 includeTransparent / preferTransparent：白色像素命中 White(15)，透明浅蓝像素命中不透明色(494)，绝不命中透明色(43/47)
  assert.equal(mapRgbToLdrawColor(250, 250, 250), 15);
  assert.equal(mapRgbToLdrawColor(174, 233, 239), 494);
  assert.notEqual(mapRgbToLdrawColor(174, 233, 239), 43);

  // 开启 preferTransparent: true 后，应优先匹配 LDraw 透明色号
  assert.equal(mapRgbToLdrawColor(250, 250, 250, { preferTransparent: true }), 47); // Trans Clear
  assert.equal(mapRgbToLdrawColor(174, 233, 239, { preferTransparent: true }), 43); // Trans Light Blue
  assert.equal(mapRgbToLdrawColor(0, 32, 160, { preferTransparent: true }), 33);    // Trans Dark Blue

  const w = 80, h = 60;
  const fgRect = { x: 16, y: 12, w: 48, h: 36 };

  // 不透明哑光蓝砖：无高光条带、无背景透射
  const opaque = makeMaskedImage(w, h, fgRect, () => [248, 248, 248], () => [30, 90, 168]);
  const resOpaque = detectTransparentCandidate(opaque.rgba, opaque.mask, w, h, fgRect);
  assert.equal(resOpaque.isTransparentCandidate, false);

  // 合成透明浅蓝件（白底透射 + 高光反光条带）
  const trans = makeMaskedImage(
    w,
    h,
    fgRect,
    () => [248, 248, 248],
    (lx, ly, rw, rh) => {
      // 15% 镜面高光带
      if (Math.abs(lx - ly * 1.2 - 6) <= 2) return [252, 252, 252];
      // 其余区域按厚度渐变透出白底
      const t = 0.25 + 0.55 * (lx / rw);
      const r = Math.round(170 * (1 - t) + 248 * t);
      const g = Math.round(225 * (1 - t) + 248 * t);
      const b = Math.round(240 * (1 - t) + 248 * t);
      return [r, g, b];
    }
  );
  const resTrans = detectTransparentCandidate(trans.rgba, trans.mask, w, h, fgRect);
  assert.equal(resTrans.isTransparentCandidate, true);
  assert.ok(resTrans.highlightRatio >= 0.03);
  assert.ok(resTrans.confidence > 0.3);
});

test('M15 identifyPart 多视角索引、扩展目录合并与 *Frame=mismatch 连接器告警', async () => {
  const merged = getDefaultMergedCatalog();
  const idx1 = buildPartDescriptorIndex(merged);
  const idx2 = buildPartDescriptorIndex(merged);
  assert.strictEqual(idx1, idx2, '描述符索引必须按目录对象缓存复用');
  assert.ok(idx1.length >= 4500, `合并扩展目录索引应覆盖 >4500 件，实际 ${idx1.length}`);

  // 构造 2×4 矩形顶视掩膜（长宽比 2.0，满填充），测试 view='top' 与 includeExtended=true
  const w = 120, h = 80;
  const maskTop = new Uint8Array(w * h);
  for (let y = 20; y < 60; y++) {
    for (let x = 20; x < 100; x++) maskTop[y * w + x] = 1;
  }

  const topRes = await identifyPart({ mask: maskTop, w, h, view: 'top', includeExtended: true, topK: 5 });
  assert.equal(topRes.ok, true);
  assert.ok(topRes.topMatches.length > 0);
  for (const m of topRes.topMatches) {
    assert.ok(m.matchedView === 'top-x' || m.matchedView === 'top-z',
      `指定 view='top' 时只应匹配俯视视角，实际 ${m.matchedView}`);
  }

  // 指定 view='front' 时只匹配 front
  const frontRes = await identifyPart({ mask: maskTop, w, h, view: 'front', includeExtended: false, topK: 3 });
  assert.equal(frontRes.ok, true);
  assert.ok(frontRes.topMatches.every((m) => m.matchedView === 'front'));

  // 校验 *Frame === 'mismatch' 零件会输出 connectorWarning，正常零件不输出
  const synthCatalog = {
    parts: {
      '99901': {
        name: 'Test Brick 2 x 4 Mismatch',
        kind: 'brick',
        size: [4, 2],
        h: 3,
        auto: true,
        barsFrame: 'mismatch',
        clipsFrame: 'same',
      },
      '3001': {
        name: 'Brick 2 x 4',
        kind: 'brick',
        size: [4, 2],
        h: 3,
      },
    },
  };
  const warnRes = await identifyPart({ mask: maskTop, w, h, catalog: synthCatalog, view: 'top', includeExtended: true, topK: 5 });
  const mismatchHit = warnRes.topMatches.find((m) => m.part === '99901');
  const cleanHit = warnRes.topMatches.find((m) => m.part === '3001');
  assert.ok(mismatchHit, '应匹配到合成扩展零件 99901');
  assert.ok(mismatchHit.connectorWarning, '带 barsFrame=mismatch 的件必须附带 connectorWarning');
  assert.equal(mismatchHit.connectorWarning.code, 'connector-frame-mismatch');
  assert.deepEqual(mismatchHit.connectorWarning.fields, ['barsFrame']);
  assert.ok(cleanHit && cleanHit.connectorWarning === undefined, '正常零件不得误挂 connectorWarning');

  await assert.rejects(() => identifyPart({ mask: maskTop, w, h, view: 'diagonal' }), /view 只能是/);
});
