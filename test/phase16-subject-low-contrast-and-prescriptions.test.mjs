import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import { rotatePrepared } from '../src/core/diff.js';
import { rescueLowContrastMask } from '../src/core/convert/low-contrast-mask.js';
import { extractMaskWithRescue, normalizePhotoDir, readPhotoMask } from '../src/core/convert/photo-io.js';
import { generateScaffoldCode } from '../src/core/convert/scaffold-plan.js';
import { generatePrescriptions } from '../src/core/convert/seam-symmetry.js';
import { runVisualHullDiagnosis } from '../src/core/convert/vh-diagnose.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha1 = (bytes) => createHash('sha1').update(bytes).digest('hex');
const count = (mask) => mask.reduce((total, v) => total + Number(!!v), 0);
const percent = (pixels, total) => +(100 * pixels / total).toFixed(2);

function desktopPhoto(paper = (x, y) => {
  const value = Math.round(253 - 0.065 * x - 0.035 * y);
  return [value, value, value];
}, { model = true, shadow = false } = {}) {
  const w = 192, h = 128;
  const rect = { x0: 25, y0: 15, x1: 154, y1: 97 };
  const subject = [rect.x0 / w, rect.y0 / h, (rect.x1 - rect.x0) / w, (rect.y1 - rect.y0) / h];
  const rgba = new Uint8Array(w * h * 4);
  const baseMask = new Uint8Array(w * h);
  const truth = new Uint8Array(w * h);
  const shadowMask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const onPaper = x >= 10 && x < 176 && y >= 4 && y < 113;
      const woodGrain = (3 * y + (x % 29)) % 40;
      let rgb = onPaper ? paper(x, y) : y < 8 && x % 16 < 10
        ? [15, 18, 20] : [71 + woodGrain, 41 + woodGrain, 28 + woodGrain];
      const wing = x >= 42 && x <= 134 && Math.abs(y - 55) <= 10 + Math.min(x - 42, 134 - x) / 4;
      const nose = x >= 129 && x <= 143 && Math.abs(y - 55) <= 7;
      if (model && (wing || nose)) {
        truth[i] = 1;
        const stripe = x >= 80 && x <= 88;
        if (stripe) baseMask[i] = 1;
        rgb = stripe ? [43, 32, 40] : rgb.map((v) => v - 10);
      } else if (shadow && x >= 67 && x <= 102 && y > 55 && y < 88) {
        shadowMask[i] = 1;
        rgb = rgb.map((v) => v - 29);
      }
      rgba.set([...rgb, 255], i * 4);
    }
  }
  return { rgba, w, h, subject, baseMask, truth, rect, shadowMask };
}

function assertConfined(before, after, w, h, [sx, sy, sw, sh]) {
  assert.equal(before.length, after.length);
  let outsideChanges = 0;
  let removed = 0;
  for (let i = 0; i < after.length; i++) {
    if (before[i] && !after[i]) removed++;
    if (before[i] === after[i]) continue;
    const x = (i % w + 0.5) / w, y = (Math.floor(i / w) + 0.5) / h;
    if (x < sx || x > sx + sw || y < sy || y > sy + sh) outsideChanges++;
  }
  assert.equal(outsideChanges, 0, '框外掩膜逐像素不变');
  assert.equal(removed, 0, '救援保留基准前景');
}

function recoverWhitePixels(input, mask) {
  return mask.reduce((total, pixel, i) => total + Number(!!pixel && !!input.truth[i] && !input.baseMask[i]), 0);
}

test('P16A.1 主体框内环恢复白翼，框外桌面像素保持不变', async (t) => {
  const shot = desktopPhoto();
  const { w, h, rgba, subject, baseMask, truth } = shot;
  const base = baseMask.slice();
  const outer = rescueLowContrastMask({ ...shot, subject: null });
  assert.equal(outer.reason, 'not-bright-bg');
  const result = rescueLowContrastMask(shot);
  assert.equal(result.accepted, true, JSON.stringify(result.stats));
  assert.equal(result.stats.scope, 'subject-ring');
  assert.equal(result.stats.outerReason, outer.reason);
  assert.deepEqual(rescueLowContrastMask(shot), result);
  assert.deepEqual(baseMask, base);
  assertConfined(base, result.mask, w, h, subject);
  const white = count(truth) - count(base);
  const recovered = recoverWhitePixels(shot, result.mask);
  assert.ok(recovered / white >= 0.94, `${recovered}/${white} 白件像素恢复`);
  assert.ok(count(result.mask) - count(base) - recovered <= count(truth) * 0.10, '限制轮廓外误增量');
  t.diagnostic(JSON.stringify({ phase15: outer.reason, phase16: result.stats.scope,
    before: count(base), after: count(result.mask), whiteRecovered: recovered, whiteTotal: white, outsideChanges: 0 }));

  // 通过解码/缓存入口确认默认路径不受影响，且增强摘要真正对应采纳的掩膜。
  const png = await sharp(rgba, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const options = { height: h, subject };
  const decodedBase = await extractMaskWithRescue(png, options);
  const decoded = await extractMaskWithRescue(png, { ...options, lowContrastRescue: true });
  assert.equal(decoded.ok, true, JSON.stringify(decoded.warning));
  assert.equal(decoded.info.maskPath, 'low-contrast-rescue', JSON.stringify(decoded.info.rescueStats));
  assert.equal(decoded.info.rescueStats.lowContrast.scope, 'subject-ring');
  assert.equal(decoded.info.maskDigest.maskSha1, sha1(decoded.info.mask));
  assert.equal(decoded.info.maskDigest.fgCount, count(decoded.info.mask));
  assertConfined(decodedBase.info.mask, decoded.info.mask, w, h, subject);
  assert.deepEqual(await extractMaskWithRescue(png, { ...options, lowContrastRescue: false }), decodedBase);
});

test('P16A.2 可视外壳在原始坐标和四个滚转方向均使用正确的主体框', async () => {
  const shot = desktopPhoto();
  const raw = { w: shot.w, h: shot.h, rgba: shot.rgba, mask: shot.baseMask, degraded: false };
  const rolls = [0, 90, 180, -90];
  const photos = rolls.map((roll, i) => ({
    photo: { id: `view-${i}`, kind: 'exterior', azimuth: i * 45, elevation: 10, roll, subject: shot.subject },
    maskInfo: rotatePrepared(raw, roll), rawMaskInfo: raw, appliedRot90: roll,
  }));
  const result = await runVisualHullDiagnosis({
    frontPhotos: photos, sidePhotos: [], topPhotos: [], solvedDimensions: { xStuds: 8, zStuds: 6, yPlates: 9 },
    opts: { lowContrastRescue: true, noVisualHull: true },
  });
  for (const [i, audit] of result.lowContrastRescue.entries()) {
    assert.equal(audit.accepted, true, JSON.stringify(audit));
    assert.equal(audit.stats.scope, 'subject-ring');
    assert.equal(audit.stats.addedPixels, result.lowContrastRescue[0].stats.addedPixels);
    if (rolls[i]) assert.equal(audit.rawAccepted, true);
  }
});

test('P16A.3 暗色、有彩、噪声、强阴影、边缘杂物和空白内环拒收', () => {
  const dark = () => [63, 63, 63];
  const chromatic = () => [244, 217, 152];
  const noise = (x, y) => {
    const v = 158 + ((Math.imul(x ^ 1789, 0x45d9f3b) ^ Math.imul(y ^ 587, 0x45d9f3b)) >>> 0) % 97;
    return [v, v, v];
  };
  const gradient = (x) => {
    const v = Math.min(252, Math.round(140 + x * 0.78));
    return [v, v, v];
  };
  // 杂物只盖住短边的一段，整圈统计可能会被三条纸面边稀释。
  const clutter = (x, y) => x < 28 && y > 27 && y < 46 ? [96, 73, 48] : [249, 249, 249];
  for (const [name, shot, reason] of [
    ['dark', desktopPhoto(dark), 'not-bright-bg'],
    ['color', desktopPhoto(chromatic), 'bg-chroma-too-high'],
    ['noise', desktopPhoto(noise), 'bg-not-uniform'],
    ['gradient', desktopPhoto(gradient), 'bg-not-uniform'],
    ['clutter on one side', desktopPhoto(clutter), 'bg-not-uniform'],
    ['blank', desktopPhoto(() => [255, 255, 255], { model: false }), 'too-sparse'],
  ]) {
    const base = shot.baseMask.slice();
    const result = rescueLowContrastMask(shot);
    assert.equal(result.accepted, false, name);
    assert.equal(result.stats.scope, 'subject-ring', name);
    assert.equal(result.reason, reason, `${name}: ${JSON.stringify(result.stats)}`);
    assert.equal(result.mask, undefined);
    assert.deepEqual(shot.baseMask, base);
  }
});

test('P16A.4 框内有紧贴零件的投影时，救援保留白翼并排除投影', () => {
  const shot = desktopPhoto(undefined, { shadow: true });
  const result = rescueLowContrastMask(shot);
  assert.equal(result.accepted, true, JSON.stringify(result.stats));
  assert.ok(recoverWhitePixels(shot, result.mask) / (count(shot.truth) - count(shot.baseMask)) >= 0.94);
  const absorbedShadow = result.mask.reduce((n, v, i) => n + Number(!!v && !!shot.shadowMask[i]), 0);
  assert.equal(absorbedShadow, 0);
});

const PHOTO_CONTROLS = [
  ['examples/lantern.photos.gt.json', 'examples/lantern-photos-gt'],
  ['bench/fixtures/cottage.bench.photos.json', 'bench/fixtures/cottage-photos'],
  ['bench/fixtures/mecha.bench.photos.json', 'bench/fixtures/mecha-photos'],
];

async function maskOf(photo, dir, extras = {}) {
  const result = await readPhotoMask(normalizePhotoDir(dir), photo, {
    dir, height: 320, elevation: photo.elevation ?? 0, autoRescue: true, ...extras,
  });
  assert.equal(result.ok, true, `${photo.id}: ${JSON.stringify(result.warning)}`);
  return result.info;
}

test('P16A.5 非白纸基准 14 张照片逐像素不变', async () => {
  let checked = 0;
  for (const [manifest, dir] of PHOTO_CONTROLS) {
    const { photos } = readJson(path.join(ROOT, manifest));
    for (const photo of photos) {
      const before = await maskOf(photo, path.join(ROOT, dir));
      const after = await maskOf(photo, path.join(ROOT, dir), { lowContrastRescue: true });
      assert.notEqual(after.maskPath, 'low-contrast-rescue', photo.id);
      assert.notEqual(after.rescueStats.lowContrast.reason, 'ok', photo.id);
      assert.deepEqual(after.mask, before.mask, photo.id);
      checked++;
    }
  }
  assert.equal(checked, 14);
});

test('P16A.6 无主体框六视角逐位匹配 Phase 15 掩膜快照', async () => {
  // 基线 427f9991 的关闭与开启 SHA-1，采样高度 320。
  const expected = {
    flat_0: ['3761d48154d40a042795c163fdecbed2868d7ed4', '7c20bd358daf68e60264935f59c443dca903dccf'],
    flat_90: ['a6ef5455f398acd46ea9aa05bdd0dedf53a2ef25', '0028dbdeb51b6334676ddeff641be799c57958c0'],
    flat_180: ['cbacf0d6af57cc258ca64f0793c87edf21b7eac1', '3aade123ac1f47f59100210c1d3267081297edaa'],
    flat_270: ['ff139bf5bfe065273e5e1daa5fd9461be3421e6e', '755ed474c9b3e48b12ad5ba7dca994c3d9fed243'],
    top: ['2e084a74a05018cb0f4b75e904de2975f857897b', '15255e43594ea2c0755c1e34a68824ad2423e825'],
    bottom: ['a2f6b7e02892872c0853bb2f8b2ac10fd5cf8ead', 'c94146025bba7a46682d6e751d7557981dd42869'],
  };
  const { photos } = readJson(path.join(ROOT, 'bench/fixtures/60239.synthetic.photos.json'));
  const dir = path.join(ROOT, 'bench/fixtures/60239-synthetic-photos');
  assert.equal(photos.length, 6);
  for (const photo of photos) {
    assert.equal(photo.subject, undefined);
    const before = await maskOf(photo, dir);
    const after = await maskOf(photo, dir, { lowContrastRescue: true });
    assert.deepEqual([sha1(before.mask), sha1(after.mask)], expected[photo.id], photo.id);
  }
});

const realDir = 'D:/bingdown/黄灰小飞船';
const realManifest = [path.join(ROOT, 'out/spaceship/spaceship.photos.json'),
  'D:/Project/brickkit/out/spaceship/spaceship.photos.json'].find((file) => fs.existsSync(file));

test('P16A.7 本地白纸桌拍逐视角采纳与前景覆盖（可选）', {
  skip: !realManifest || !fs.existsSync(realDir),
}, async (t) => {
  const { photos } = readJson(realManifest);
  assert.equal(photos.length, 6);
  for (const autoRescue of [true, false]) {
    const rows = [];
    for (const photo of photos) {
      const before = await maskOf(photo, realDir, { autoRescue });
      const outer = rescueLowContrastMask({ rgba: before.rgba, w: before.w, h: before.h, baseMask: before.mask });
      const after = await maskOf(photo, realDir, { autoRescue, lowContrastRescue: true });
      const stats = after.rescueStats.lowContrast;
      const accepted = after.maskPath === 'low-contrast-rescue';
      assert.equal(outer.reason, 'not-bright-bg', photo.id);
      assert.equal(stats.scope, 'subject-ring', photo.id);
      assertConfined(before.mask, after.mask, before.w, before.h, photo.subject);
      if (!autoRescue && photo.id === 'top_88') {
        assert.equal(accepted, true, JSON.stringify(stats));
        assert.ok(count(after.mask) > 2 * count(before.mask));
      }
      if (!accepted) assert.deepEqual(after.mask, before.mask, photo.id);
      rows.push({ view: photo.id, basePath: before.maskPath, outer: outer.reason, accepted, reason: stats.reason,
        before: count(before.mask), after: count(after.mask), beforePct: percent(count(before.mask), before.mask.length),
        afterPct: percent(count(after.mask), after.mask.length) });
    }
    t.diagnostic(JSON.stringify({ autoRescue, rows }));
  }
});

const span = { yPlates: 15 };
const band = (id, thicknessMismatch, extras = {}) => ({
  band: id, yPlates: [id * 3, id * 3 + 3], deltaStuds: 0, modelMeanRelWidth: 0.65,
  photoMeanRelWidth: 0.65 + (thicknessMismatch ?? 0), thicknessMismatch, ...extras,
});

test('P16A.8 层厚处方提供标准件号、形态角色与理由，阈值含正负边界', () => {
  const profile = [band(0, 0.18), band(1, -0.18), band(2, 0.179), band(3, -0.179),
    band(4, undefined, { missingColors: ['red'] }), band(5, 0, { deltaStuds: 1 })];
  const first = generatePrescriptions(profile, [], span);
  assert.deepEqual(first, generatePrescriptions(profile, [], span));
  const byBand = new Map(first.map((p) => [p.band, p]));
  const thick = byBand.get(0).partSuggestions;
  const thin = byBand.get(1).partSuggestions;
  assert.deepEqual(thick.map((s) => s.partNo), ['3001', '3004', '3010', '3622']);
  assert.deepEqual(thin.map((s) => s.partNo), ['41769', '41770', '3039', '85984', '3023', '3020']);
  assert.deepEqual(thin.map((s) => s.role), ['right-wedge-plate', 'left-wedge-plate', 'slope', 'low-slope', 'thin-plate', 'thin-plate']);
  assert.ok(thick.every((s) => s.role === 'whole-brick'));
  const catalog = readJson(path.join(ROOT, 'catalog/parts.json')).parts;
  for (const suggestion of [...thick, ...thin]) {
    assert.deepEqual(Object.keys(suggestion).sort(), ['partNo', 'reason', 'role']);
    assert.ok(catalog[suggestion.partNo]);
    assert.ok(suggestion.reason.length > 0);
  }
  assert.equal(byBand.has(2), false);
  assert.equal(byBand.has(3), false);
  assert.deepEqual(byBand.get(4).partSuggestions, []);
  assert.deepEqual(byBand.get(5).partSuggestions, []);
});

test('P16A.9 对称性、断连处方随脚手架注释输出，生成代码仍可解析', () => {
  const symmetry = { hasHorizontalAsymmetry: true, asymmetricParts: ['wing'], symX: 0.5, symZ: 0.6, rot90Sym: 0.9 };
  const seam = { hasDetachedCantilevers: true, detachedPairs: [
    { a: 'core', b: 'wing', seamAxis: 'x', seamCoord: 2, yRange: [1, 4], localPathHops: null },
  ] };
  const prescriptions = generatePrescriptions([band(1, 0.265), band(2, -0.265)], [], span, symmetry, seam);
  assert.equal(prescriptions[0].seamBreach, true);
  assert.deepEqual(prescriptions[0].partSuggestions.map((s) => s.partNo), ['3710', '3020', '3010']);
  const mirror = prescriptions.find((p) => p.issue.includes('零件位置偏置'));
  const diagonal = generatePrescriptions([], [], span, { diagonalMismatchParts: ['wing'] })[0];
  assert.ok(mirror.partSuggestions.some((s) => s.role === 'mirrored-arm'));
  assert.deepEqual(diagonal.partSuggestions, mirror.partSuggestions);
  const opts = { dims: { xStuds: 8, zStuds: 6, yPlates: 15 }, generatedAt: '2026-01-01T00:00:00.000Z' };
  const code = generateScaffoldCode({ prescriptions: [...prescriptions, { issue: '旧处方', priority: 'low' }] }, opts);
  for (const pr of prescriptions) {
    for (const { partNo, role, reason } of pr.partSuggestions) {
      assert.ok(code.includes(`//    候选零件：${partNo}（${role}） ${reason}`), partNo);
    }
  }
  const check = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: code, encoding: 'utf8', windowsHide: true });
  assert.equal(check.status, 0, check.error?.message ?? check.stderr);
});
