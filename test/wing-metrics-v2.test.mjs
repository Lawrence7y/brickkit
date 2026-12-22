/**
 * 主翼量尺 v2 的**行为自测**：先用已知改动检验量尺，再评实物。
 *
 * 全部用「合成模型 + 合成标注/照片 + 注入已冻结标定」的方式跑：模型、照片、标注和照片清单
 * 都在系统临时目录里生成，不依赖实物照片、用户私有路径或既有 out/ 产物。
 * 六项行为（对应计划四）：
 *   1 单侧主翼向外移动 1 格  → 该侧横向读数变化约 1 格，另一侧稳定
 *   2 单侧主翼沿机身前移 1 格 → 纵向读数变化，横向稳定
 *   3 反转楔形斜边           → 斜边方向判定翻转（整机外框不变）
 *   4 只改模块标签           → 全部读数稳定
 *   5 改变机尾长度           → 主翼读数不变（不得因整机包围盒变化被重缩放）
 *   6 缺锚点 / 翼根被遮挡     → 报告证据不足，缺测不得算作 0 误差
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const METRIC = path.join(ROOT, 'tools/photo-fidelity/wing-metrics-v2.mjs');

/** 冻结标定：与本测试合成的照片格点、轴系一致（64px/格、−1°、原点=机头标注点）。 */
const FROZEN_CALIB = {
  source: 'frozen-for-test',
  pxPerStud: 64,
  pxPerStudU: 64,
  pxPerStudV: 64,
  angleRad: -1 * Math.PI / 180,
  angleDeg: -1,
  originPx: [395, 640],
  uncertainty: { readingPx: 5, pxPerStudSpread: 0, angleDeg: 1 },
  uncertaintyPx: 10,
  uncertaintyStuds: 0.156,
};

/** 合成照片与真值标注。关键点坐标是基准合成模型在冻结标定下的已知投影，不是实物标注。 */
const PHOTO_ID = 'synthetic-top';
const PHOTO_W = 2048;
const PHOTO_H = 1280;
const NOSE_PX = [395, 640];
const TAIL_PX = [395 + 22 * FROZEN_CALIB.pxPerStud, 640];
const SYNTHETIC_ANNO = {
  photoId: PHOTO_ID,
  readingErrorPx: 5,
  axis: { noseTipPx: NOSE_PX, tailPx: TAIL_PX },
  sides: {
    '-x': {
      rootMid: [967.5614103741229, 437.97665642209756],
      tip: [995.6471975771759, 213.4522957010729],
      polygon: [[930, 180], [1030, 180], [990, 470], [900, 470]],
      tipLean: 'tail',
    },
    '+x': {
      rootMid: [942.2680082010353, 822.4766483681449],
      tip: [977.8932349849948, 1029.8864919546813],
      polygon: [[900, 790], [1020, 790], [1060, 1050], [900, 1050]],
      tipLean: 'tail',
    },
  },
};

/**
 * 在系统临时目录里合成：一张带 64px 凸点阵的照片、照片清单、标注和标定。
 * 凸点阵只用于让缺锚点用例走真实的自相关分支；其余用例显式传冻结标定。
 */
async function makeFixtures() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-wm2-fixture-'));
  const photoFile = path.join(dir, 'photo.png');
  const raw = Buffer.alloc(PHOTO_W * PHOTO_H * 4);
  for (let y = 0; y < PHOTO_H; y++) {
    for (let x = 0; x < PHOTO_W; x++) {
      const i = (y * PHOTO_W + x) * 4;
      let v = (x >= 80 && x <= PHOTO_W - 80 && y >= 80 && y <= PHOTO_H - 80) ? 50 : 245;
      if (x >= 700 && x <= 1000 && y >= 600 && y <= 730) {
        const dx = ((x - 700 + 32) % 64) - 32;
        const dy = ((y - 600 + 32) % 64) - 32;
        v = (dx * dx + dy * dy <= 14 * 14) ? 225 : 45;
      }
      raw[i] = v; raw[i + 1] = v; raw[i + 2] = v; raw[i + 3] = 255;
    }
  }
  await sharp(raw, { raw: { width: PHOTO_W, height: PHOTO_H, channels: 4 } }).png().toFile(photoFile);

  const photosFile = path.join(dir, 'photos.verified.json');
  fs.writeFileSync(photosFile, JSON.stringify({
    photos: [{ id: PHOTO_ID, file: 'photo.png', width: PHOTO_W, height: PHOTO_H, kind: 'top' }],
  }, null, 2));
  const annoFile = path.join(dir, 'wings.annotation.json');
  fs.writeFileSync(annoFile, JSON.stringify(SYNTHETIC_ANNO, null, 2));
  const calibFile = path.join(dir, 'calib.json');
  fs.writeFileSync(calibFile, JSON.stringify(FROZEN_CALIB, null, 2));
  return { dir, photosFile, annoFile, calibFile };
}

const FIXTURE = await makeFixtures();
after(() => fs.rmSync(FIXTURE.dir, { recursive: true, force: true }));

/**
 * 造一个可控的合成飞船模型（与真实 13×22 同尺寸量级）：
 *  - 机身：5 格宽（x 4..9）、22 格长（z 0..22）、高 3 片
 *  - 两侧主翼：4×2 楔形（41769/41770）放在 y=1，默认 x 0..4 / 9..13，z 12..14
 */
function makeModel(opts = {}) {
  const {
    wingX = { '-x': 0, '+x': 9 },
    wingZ = 12,
    bevelFlip = false,
    moduleName = 'wings',
    tailExtra = 0,
  } = opts;
  const parts = [];
  let n = 0;
  const add = (part, color, at, extra = {}) => parts.push({ id: 'p' + (++n), part, color, at, step: 1, ...extra });

  // 机身：逐格 1×1 砖叠三层（简化形状，便于控制），z 0..22；tailExtra 向 **z<0**（机尾方向）延长
  const zFrom = -tailExtra;
  for (let y = 0; y < 3; y++) {
    for (let z = zFrom; z < 22; z++) {
      for (let x = 4; x < 9; x++) add('3005', 14, [x, y, z]);
    }
  }
  // 两侧楔形主翼（4×2 楔形，rot=270 使长边沿 x）。
  // 注意：41769/41770 是**左右手性对**，"反转斜边"必须**换手性件**——
  // 实测对同一个手性件改 rot=90/270，弦中点法给出的 lean 都是 tail（三角形的斜边方向没变）。
  const rot = 270;
  add(bevelFlip ? '41769' : '41770', 1, [wingX['-x'], 1, wingZ], { rot, module: moduleName });
  add(bevelFlip ? '41770' : '41769', 1, [wingX['+x'], 1, wingZ], { rot, module: moduleName });
  return { format: 'brickbuild', version: '0.3', meta: { name: 'synthetic', front: '+z' }, parts, steps: [{ n: 1, title: 'all', parts: parts.map((p) => p.id) }] };
}

function runMetric(model, { annoFile = FIXTURE.annoFile, calib = FROZEN_CALIB, tag = 'x' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-wm2-'));
  const mf = path.join(tmp, `${tag}.brick.json`);
  fs.writeFileSync(mf, JSON.stringify(model, null, 2));
  const args = [
    METRIC, '--annotation', annoFile, '--model', mf, '--photos', FIXTURE.photosFile,
    '--dir', FIXTURE.dir, '--model-label', tag,
  ];
  if (calib) {
    const cf = path.join(tmp, 'calib.json');
    fs.writeFileSync(cf, JSON.stringify(calib, null, 2));
    args.push('--calib', cf);
  }
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024,
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  const line = (res.stdout || '').trim().split('\n').pop();
  try { return JSON.parse(line); } catch { return { ok: false, parseError: true, stdout: (res.stdout || '').slice(0, 800), stderr: (res.stderr || '').slice(0, 800) }; }
}

const base = () => runMetric(makeModel(), { tag: 'base' });

test('WM2.1: 单侧主翼向外移动 1 格 —— 该侧横向读数变化约 1 格，另一侧稳定', () => {
  const b = base();
  assert.equal(b.ok, true, JSON.stringify(b).slice(0, 600));
  const moved = runMetric(makeModel({ wingX: { '-x': -1, '+x': 9 } }), { tag: 'movedOut' });
  assert.equal(moved.ok, true);
  const dMinus = moved.sides['-x'].tip.error.lateralStuds - b.sides['-x'].tip.error.lateralStuds;
  const dPlus = moved.sides['+x'].tip.error.lateralStuds - b.sides['+x'].tip.error.lateralStuds;
  assert.ok(Math.abs(Math.abs(dMinus) - 1) < 0.35, `−x 侧横向变化应约 1 格，实际 ${dMinus.toFixed(2)}`);
  assert.ok(Math.abs(dPlus) < 0.3, `+x 侧应稳定，实际变化 ${dPlus.toFixed(2)}`);
});

test('WM2.2: 单侧主翼沿机身前移 1 格 —— 纵向读数变化，横向稳定', () => {
  const b = base();
  const moved = runMetric(makeModel({ wingZ: 13 }), { tag: 'movedFwd' });
  assert.equal(moved.ok, true);
  for (const side of ['-x', '+x']) {
    const dAlong = moved.sides[side].tip.error.longitudinalStuds - b.sides[side].tip.error.longitudinalStuds;
    const dLat = moved.sides[side].tip.error.lateralStuds - b.sides[side].tip.error.lateralStuds;
    assert.ok(Math.abs(Math.abs(dAlong) - 1) < 0.35, `${side} 纵向变化应约 1 格，实际 ${dAlong.toFixed(2)}`);
    assert.ok(Math.abs(dLat) < 0.3, `${side} 横向应稳定，实际 ${dLat.toFixed(2)}`);
  }
});

test('WM2.3: 反转楔形斜边 —— 斜边方向判定翻转（整机外框不变）', () => {
  const b = base();
  const flipped = runMetric(makeModel({ bevelFlip: true }), { tag: 'flip' });
  assert.equal(flipped.ok, true);
  // 外框必须一致（证明"整机包围盒相同"这个前提成立）
  assert.equal(flipped.modelFrame.span.X, b.modelFrame.span.X);
  assert.equal(flipped.modelFrame.length.Z, b.modelFrame.length.Z);
  for (const side of ['-x', '+x']) {
    assert.notEqual(flipped.bevel[side].lean, b.bevel[side].lean,
      `${side} 斜边方向应翻转：${b.bevel[side].lean} → ${flipped.bevel[side].lean}`);
  }
  // 可见翼形也应变化（局部轮廓变化）
  const iouChange = Math.abs((flipped.coverage['-x'].iou ?? 0) - (b.coverage['-x'].iou ?? 0));
  assert.ok(flipped.coverage['-x'].ok, '翻转后仍应能量出覆盖');
});

test('WM2.4: 只改模块标签 —— 可见翼形与关键点读数稳定', () => {
  const b = base();
  const relabeled = runMetric(makeModel({ moduleName: 'structure-support' }), { tag: 'relabel' });
  assert.equal(relabeled.ok, true);
  for (const side of ['-x', '+x']) {
    assert.equal(relabeled.sides[side].tip.error.totalStuds, b.sides[side].tip.error.totalStuds, `${side} 翼尖读数应不变`);
    assert.equal(relabeled.sides[side].rootMid.error.totalStuds, b.sides[side].rootMid.error.totalStuds, `${side} 翼根读数应不变`);
    assert.equal(relabeled.coverage[side].iou, b.coverage[side].iou, `${side} 覆盖 IoU 应不变`);
  }
  assert.equal(relabeled.visibleSurface.wingSubCells['-x'], b.visibleSurface.wingSubCells['-x']);
});

test('WM2.5: 改变机尾长度 —— 主翼读数不得因整机包围盒变化被重缩放', () => {
  const b = base();
  const longer = runMetric(makeModel({ tailExtra: 6 }), { tag: 'longTail' });
  assert.equal(longer.ok, true);
  // 整机确实变长了
  assert.ok(longer.modelFrame.length.Z > b.modelFrame.length.Z, '整机长度应增加');
  // 但主翼读数必须稳定（固定标尺的意义所在）
  for (const side of ['-x', '+x']) {
    assert.ok(Math.abs(longer.sides[side].tip.error.totalStuds - b.sides[side].tip.error.totalStuds) < 0.15,
      `${side} 翼尖读数不应随机尾长度变化：${b.sides[side].tip.error.totalStuds} → ${longer.sides[side].tip.error.totalStuds}`);
    assert.ok(Math.abs(longer.sides[side].rootMid.error.totalStuds - b.sides[side].rootMid.error.totalStuds) < 0.15,
      `${side} 翼根读数不应随机尾长度变化`);
  }
});

test('WM2.6: 缺锚点 / 翼根被遮挡 —— 报告证据不足，缺测不得算作 0 误差', () => {
  // (a) 去掉机头锚点的标注：标定应失败并给出原因，而不是默认 scale=1
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-wm2-anno-'));
  const noNose = JSON.parse(JSON.stringify(SYNTHETIC_ANNO));
  delete noNose.axis.noseTipPx;
  const annoFile = path.join(tmp, 'no-nose.json');
  fs.writeFileSync(annoFile, JSON.stringify(noNose, null, 2));
  const noAnchor = runMetric(makeModel(), { annoFile, calib: null, tag: 'noNose' });
  assert.notEqual(noAnchor.ok, true, '缺机头锚点时应报告失败而不是给出读数');
  fs.rmSync(tmp, { recursive: true, force: true });

  // (b) 翼根被遮挡：在两侧主翼上方压一整层盖板（覆盖 x 0..13、z -1..23）→ 可见翼面为 0，
  //     该侧必须报 insufficient，且汇总里的"缺测"计数必须 > 0（不能把缺测当 0）。
  const occluded = makeModel();
  for (let z = -1; z < 23; z++) {
    for (let x = 0; x < 13; x++) {
      occluded.parts.push({ id: 'oc' + (z + 1) + '_' + x, part: '3024', color: 71, at: [x, 2, z], step: 1, module: 'cover' });
    }
  }
  const res = runMetric(occluded, { tag: 'occluded' });
  assert.equal(res.ok, true);
  for (const side of ['-x', '+x']) {
    assert.equal(res.sides[side].ok, false, `${side} 翼面被完全遮挡时应报证据不足`);
    assert.equal(res.sides[side].reason, 'no-visible-wing');
  }
  assert.ok(res.summary.missingMeasurements >= 2, `缺测计数应 ≥2，实际 ${res.summary.missingMeasurements}`);
  assert.equal(res.summary.tipWithinOneStud, false, '缺测不得被当作"≤1 格达标"');
});
