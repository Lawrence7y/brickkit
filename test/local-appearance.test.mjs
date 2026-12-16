import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import {
  compareLocalAppearance,
  deltaE2000,
  ALLOWED_LOCAL_PHOTO_KINDS,
} from '../src/core/local-appearance.js';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTempDir(prefix = 'brickkit-local-app-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePng(filePath, w, h, drawFn) {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  drawFn(ctx, w, h);
  const buf = canvas.toBuffer('image/png');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  return { filePath, buf, sha256: sha256(buf) };
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const v of Object.values(obj)) deepFreeze(v);
  return obj;
}

test('deltaE2000 satisfies identity, symmetry, and perceptual ordering', () => {
  const red = [39.2, 63.4, 52.7];
  const darkRed = [23.3, 45.7, 25.0];
  const blue = [38.6, 5.1, -48.6];
  assert.equal(deltaE2000(red, red), 0);
  assert.ok(Math.abs(deltaE2000(red, blue) - deltaE2000(blue, red)) < 1e-9);
  assert.ok(deltaE2000(red, darkRed) < deltaE2000(red, blue));
  assert.ok(deltaE2000(red, darkRed, { kL: 1.5 }) < deltaE2000(red, darkRed, { kL: 1 }));
});

test('clean match across detail/module/interior photos including Black(0), White(15), and imperfect crops', async () => {
  const dir = makeTempDir();
  try {
    // Photo 1 (detail): Red brick on light grey backdrop + slight exposure darkening + blue border bleed + specular dots
    const d1 = writePng(path.join(dir, 'detail1.png'), 120, 120, (ctx, w, h) => {
      ctx.fillStyle = '#E5E5E5';
      ctx.fillRect(0, 0, w, h);
      // Blue neighboring brick hugging the left/top border of the crop
      ctx.fillStyle = '#1E5AA8';
      ctx.fillRect(16, 16, 88, 88);
      // Actual Red brick slightly darkened (#A40505) occupies inner ~74% of crop box [20..100]
      ctx.fillStyle = '#A40505';
      ctx.fillRect(28, 28, 64, 64);
      // Glossy specular highlights on studs (~4% of core) + thin dark seam line
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(42, 42, 6, 6);
      ctx.fillRect(66, 42, 6, 6);
      ctx.fillStyle = '#0A0A0A';
      ctx.fillRect(28, 60, 64, 2);
    });

    // Photo 2 (module): Black brick (color 0) on light grey backdrop
    const m1 = writePng(path.join(dir, 'module1.png'), 100, 100, (ctx, w, h) => {
      ctx.fillStyle = '#E5E5E5';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#1B2A34';
      ctx.fillRect(20, 20, 60, 60);
    });

    // Photo 3 (interior): White brick (color 15) on dark desk backdrop
    const i1 = writePng(path.join(dir, 'interior1.png'), 100, 100, (ctx, w, h) => {
      ctx.fillStyle = '#404040';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#F4F4F4';
      ctx.fillRect(25, 25, 50, 50);
    });

    const model = deepFreeze({
      parts: [
        { id: 'p_red', part: '3001', color: 4, evidence: ['d1'] },
        { id: 'p_blk', part: '3004', color: 0, evidence: ['m1'] },
        { id: 'p_wht', part: '3023', color: 15, evidence: ['i1'] },
      ],
    });
    const photoSet = deepFreeze({
      photos: [
        { id: 'd1', kind: 'detail', file: 'detail1.png', sha256: d1.sha256 },
        { id: 'm1', kind: 'module', file: 'module1.png', sha256: m1.sha256 },
        { id: 'i1', kind: 'interior', file: 'interior1.png', sha256: i1.sha256 },
      ],
    });
    const regions = deepFreeze([
      // Imperfect loose crop [20/120 .. 100/120] catches 8px blue rim on all 4 sides!
      { photoId: 'd1', partId: 'p_red', rectNorm: [20 / 120, 20 / 120, 80 / 120, 80 / 120] },
      { photoId: 'm1', partId: 'p_blk', rectNorm: [0.22, 0.22, 0.56, 0.56] },
      { photoId: 'i1', partId: 'p_wht', rectNorm: [0.27, 0.27, 0.46, 0.46] },
    ]);

    const res = await compareLocalAppearance(model, photoSet, regions, { dir });
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.warnings, []);
    assert.equal(res.comparisons.length, 3);
    assert.equal(res.stats.evaluatedRegions, 3);
    assert.equal(res.stats.verdicts.consistent, 3);
    assert.equal(res.stats.identityAcceptedAny, false);

    // Imperfect Red crop must resist blue rim + specular dots + dark seam
    const cRed = res.comparisons[0];
    assert.equal(cRed.verdict, 'consistent');
    assert.equal(cRed.identityAccepted, false);
    assert.equal(cRed.sha256.verified, true);
    assert.equal(cRed.rankedColors[0].color, 4);
    assert.ok(cRed.confidence > 0.5 && cRed.confidence < 1);
    assert.ok(cRed.observed.borderContamination > 0.25, 'should record border bleed on rim');
    assert.ok(cRed.expectedDistance.deltaE < 6, `expected Red dE < 6, got ${cRed.expectedDistance.deltaE}`);

    // Black (color 0) & White (color 15)
    assert.equal(res.comparisons[1].verdict, 'consistent');
    assert.equal(res.comparisons[1].rankedColors[0].color, 0);
    assert.equal(res.comparisons[2].verdict, 'consistent');
    assert.equal(res.comparisons[2].rankedColors[0].color, 15);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('contradiction detects clear color mismatch and ranks plausible catalog alternatives', async () => {
  const dir = makeTempDir();
  try {
    // Photo shows Blue (#1E5AA8) and Dark Bluish Grey (#646464) on neutral backdrop
    const p1 = writePng(path.join(dir, 'detail.png'), 120, 80, (ctx, w, h) => {
      ctx.fillStyle = '#EDEDED';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#1E5AA8';
      ctx.fillRect(10, 15, 45, 50);
      ctx.fillStyle = '#646464';
      ctx.fillRect(65, 15, 45, 50);
    });

    const model = {
      parts: [
        { id: 'p_blue_wrong', part: '3001', color: 4, evidence: ['d1'] }, // claims Red, actually Blue
        { id: 'p_grey_wrong', part: '3004', color: 71, evidence: ['d1'] }, // claims LBG, actually DBG
      ],
    };
    const photoSet = {
      photos: [{ id: 'd1', kind: 'detail', file: 'detail.png', sha256: p1.sha256 }],
    };
    const regions = [
      { photoId: 'd1', partId: 'p_blue_wrong', rectNorm: [12 / 120, 17 / 80, 41 / 120, 46 / 80] },
      { photoId: 'd1', partId: 'p_grey_wrong', rectNorm: [67 / 120, 17 / 80, 41 / 120, 46 / 80] },
    ];

    const res = await compareLocalAppearance(model, photoSet, regions, { dir });
    assert.equal(res.ok, true);
    assert.equal(res.stats.verdicts.contradiction, 2);

    const cBlue = res.comparisons[0];
    assert.equal(cBlue.verdict, 'contradiction');
    assert.equal(cBlue.identityAccepted, false);
    assert.ok(cBlue.confidence > 0.6 && cBlue.confidence < 1);
    assert.equal(cBlue.rankedColors[0].color, 1);
    assert.equal(cBlue.alternatives[0].color, 1);
    assert.ok(cBlue.alternatives[0].advantageOverExpected > 35);

    const cGrey = res.comparisons[1];
    assert.equal(cGrey.verdict, 'contradiction');
    assert.equal(cGrey.rankedColors[0].color, 72);
    assert.equal(cGrey.alternatives[0].color, 72);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('explicit uncertain/abstention (confidence=null) for ambiguous, mixed, background, clipped, tiny, and transparent patches', async () => {
  const dir = makeTempDir();
  try {
    // Photo with uniform #E0E0E0 background, plus several diagnostic patches:
    // - Top-left: ambiguous grey #7D7D7D (halfway between LBG 71 and DBG 72)
    // - Top-right: 50/50 Red + Blue split patch (mixed core)
    // - Bottom-left: pure background region (same #E0E0E0 as border)
    // - Bottom-right: random-color checkerboard noise
    const diag = writePng(path.join(dir, 'diag.png'), 200, 200, (ctx, w, h) => {
      ctx.fillStyle = '#E0E0E0';
      ctx.fillRect(0, 0, w, h);

      // Ambiguous grey halfway between 71 (#969696) and 72 (#646464)
      ctx.fillStyle = '#7D7D7D';
      ctx.fillRect(20, 20, 60, 60);

      // 50/50 split Red/Blue
      ctx.fillStyle = '#B40000';
      ctx.fillRect(120, 20, 30, 60);
      ctx.fillStyle = '#1E5AA8';
      ctx.fillRect(150, 20, 30, 60);

      // Multi-color chaotic noise patch
      const palette = ['#B40000', '#1E5AA8', '#00852B', '#FAC80A', '#1B2A34', '#F4F4F4'];
      for (let y = 120; y < 180; y += 4) {
        for (let x = 120; x < 180; x += 4) {
          ctx.fillStyle = palette[((x * 7 + y * 13) >> 2) % palette.length];
          ctx.fillRect(x, y, 4, 4);
        }
      }
    });

    // Blank clipped white frame
    const blank = writePng(path.join(dir, 'blank.png'), 80, 80, (ctx, w, h) => {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, w, h);
    });

    // Transparent patch PNG
    const transp = writePng(path.join(dir, 'transp.png'), 80, 80, () => {
      // leave fully transparent
    });

    const model = {
      parts: [
        { id: 'p_ambig', part: '3001', color: 71, evidence: ['diag'] },
        { id: 'p_mixed', part: '3001', color: 4, evidence: ['diag'] },
        { id: 'p_bg', part: '3001', color: 4, evidence: ['diag'] },
        { id: 'p_noise', part: '3001', color: 4, evidence: ['diag'] },
        { id: 'p_tiny', part: '3001', color: 4, evidence: ['diag'] },
        { id: 'p_blank', part: '3001', color: 15, evidence: ['blank'] },
        { id: 'p_transp', part: '3001', color: 4, evidence: ['transp'] },
      ],
    };
    const photoSet = {
      photos: [
        { id: 'diag', kind: 'detail', file: 'diag.png', sha256: diag.sha256 },
        { id: 'blank', kind: 'detail', file: 'blank.png', sha256: blank.sha256 },
        { id: 'transp', kind: 'detail', file: 'transp.png', sha256: transp.sha256 },
      ],
    };
    const regions = [
      { photoId: 'diag', partId: 'p_ambig', rectNorm: [25 / 200, 25 / 200, 50 / 200, 50 / 200] },
      { photoId: 'diag', partId: 'p_mixed', rectNorm: [122 / 200, 22 / 200, 56 / 200, 56 / 200] },
      { photoId: 'diag', partId: 'p_bg', rectNorm: [25 / 200, 125 / 200, 50 / 200, 50 / 200] },
      { photoId: 'diag', partId: 'p_noise', rectNorm: [122 / 200, 122 / 200, 56 / 200, 56 / 200] },
      { photoId: 'diag', partId: 'p_tiny', rectNorm: [0.15, 0.15, 0.01, 0.01] }, // 2x2 = 4px < 16px
      { photoId: 'blank', partId: 'p_blank', rectNorm: [0.2, 0.2, 0.6, 0.6] },
      { photoId: 'transp', partId: 'p_transp', rectNorm: [0.2, 0.2, 0.6, 0.6] },
    ];

    const res = await compareLocalAppearance(model, photoSet, regions, { dir });
    assert.equal(res.ok, true);
    assert.equal(res.comparisons.length, 7);
    assert.equal(res.stats.verdicts.uncertain, 7);
    assert.equal(res.stats.verdicts.consistent, 0);
    assert.equal(res.stats.verdicts.contradiction, 0);

    for (const c of res.comparisons) {
      assert.equal(c.verdict, 'uncertain', `${c.partId} must abstain`);
      assert.equal(c.confidence, null, `${c.partId} must not fabricate confidence`);
      assert.equal(c.identityAccepted, false);
      assert.ok(c.abstainReasons.length > 0);
    }

    assert.ok(res.comparisons[0].abstainReasons.includes('ambiguous-color-match'));
    assert.ok(res.comparisons[1].abstainReasons.includes('mixed-patch'));
    assert.ok(res.comparisons[2].abstainReasons.includes('background-patch'));
    assert.equal(res.comparisons[2].observed.backgroundMatch, true);
    assert.ok(res.comparisons[3].abstainReasons.includes('mixed-patch'));
    assert.ok(res.comparisons[4].abstainReasons.includes('insufficient-pixels'));
    assert.ok(res.comparisons[5].abstainReasons.includes('uninformative-clipped-patch'));
    assert.ok(res.comparisons[6].abstainReasons.includes('transparent-patch'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no evidence: empty regions warns without fabricating matches; part without photo evidence is rejected', async () => {
  const dir = makeTempDir();
  try {
    const p1 = writePng(path.join(dir, 'd1.png'), 64, 64, (ctx, w, h) => {
      ctx.fillStyle = '#B40000';
      ctx.fillRect(0, 0, w, h);
    });
    const model = {
      parts: [
        { id: 'p_no_ev', part: '3001', color: 4 },
        { id: 'p_other_ev', part: '3001', color: 4, evidence: ['other_photo'] },
      ],
    };
    const photoSet = {
      photos: [{ id: 'd1', kind: 'detail', file: 'd1.png', sha256: p1.sha256 }],
    };

    // Empty regions -> ok: true, warning no-regions, zero comparisons
    const emptyRes = await compareLocalAppearance(model, photoSet, [], { dir });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.comparisons.length, 0);
    assert.ok(emptyRes.warnings.some((w) => w.code === 'no-regions'));

    // Part not referencing photoId in part.evidence -> rejected, never decoded/scored
    let decodeCalls = 0;
    const missingEvRes = await compareLocalAppearance(
      model,
      photoSet,
      [
        { photoId: 'd1', partId: 'p_no_ev', rectNorm: [0.1, 0.1, 0.5, 0.5] },
        { photoId: 'd1', partId: 'p_other_ev', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      ],
      { dir, _decodeImage: async (b) => { decodeCalls++; return loadImage(b); } },
    );
    assert.equal(missingEvRes.ok, false);
    assert.equal(decodeCalls, 0);
    assert.equal(missingEvRes.comparisons.length, 0);
    assert.equal(missingEvRes.errors.filter((e) => e.code === 'part-missing-photo-evidence').length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid inputs, non-clamped rects, unsupported photo kinds, path/symlink escape, and SHA256 verification before decoding', async () => {
  const outer = makeTempDir('brickkit-local-app-outer-');
  const dir = path.join(outer, 'photos');
  fs.mkdirSync(dir, { recursive: true });
  try {
    const validImg = writePng(path.join(dir, 'ok.png'), 64, 64, (ctx, w, h) => {
      ctx.fillStyle = '#B40000';
      ctx.fillRect(0, 0, w, h);
    });
    const outsideImg = writePng(path.join(outer, 'secret.png'), 64, 64, (ctx, w, h) => {
      ctx.fillStyle = '#B40000';
      ctx.fillRect(0, 0, w, h);
    });
    // Corrupt bytes with matching SHA256
    const corruptPath = path.join(dir, 'corrupt.png');
    const corruptBuf = Buffer.from('not-a-valid-png-file');
    fs.writeFileSync(corruptPath, corruptBuf);
    const corruptSha = sha256(corruptBuf);

    // Try creating a symlink escaping dir (file symlink or directory junction fallback on Windows)
    let symlinkRelPath = null;
    try {
      const linkPath = path.join(dir, 'escape.png');
      fs.symlinkSync(outsideImg.filePath, linkPath, 'file');
      symlinkRelPath = 'escape.png';
    } catch {
      const outerSub = path.join(outer, 'ext_sub');
      fs.mkdirSync(outerSub, { recursive: true });
      fs.copyFileSync(outsideImg.filePath, path.join(outerSub, 'secret.png'));
      const juncPath = path.join(dir, 'ext_link');
      fs.symlinkSync(outerSub, juncPath, 'junction');
      symlinkRelPath = path.join('ext_link', 'secret.png');
    }

    // Top-level invalid args
    const badTop = await compareLocalAppearance(null, null, 'nope', { dir: path.join(outer, 'does-not-exist') });
    assert.equal(badTop.ok, false);
    const topCodes = new Set(badTop.errors.map((e) => e.code));
    assert.ok(topCodes.has('invalid-model'));
    assert.ok(topCodes.has('invalid-photo-set'));
    assert.ok(topCodes.has('invalid-regions'));
    assert.ok(topCodes.has('invalid-dir'));

    // Per-region & per-photo validation matrix
    const photos = [
      { id: 'ext', kind: 'exterior', file: 'ok.png', sha256: validImg.sha256 },
      { id: 'ok_d', kind: 'detail', file: 'ok.png', sha256: validImg.sha256 },
      { id: 'trav', kind: 'detail', file: '../secret.png', sha256: outsideImg.sha256 },
      { id: 'abs', kind: 'detail', file: outsideImg.filePath, sha256: outsideImg.sha256 },
      { id: 'sym', kind: 'detail', file: symlinkRelPath, sha256: outsideImg.sha256 },
      { id: 'miss', kind: 'detail', file: 'missing.png', sha256: validImg.sha256 },
      { id: 'badsha', kind: 'detail', file: 'ok.png', sha256: '0'.repeat(64) },
      { id: 'malsha', kind: 'detail', file: 'ok.png', sha256: 'not-hex' },
      { id: 'nosha', kind: 'detail', file: 'ok.png' },
      { id: 'corrupt', kind: 'detail', file: 'corrupt.png', sha256: corruptSha },
    ];
    const model = {
      parts: [
        { id: 'p1', part: '3001', color: 4, evidence: photos.map((p) => p.id) },
        { id: 'p_badcol', part: '3001', color: 999999, evidence: ['ok_d'] },
      ],
    };
    const photoSet = { photos };

    let decodeCalls = 0;
    const spyDecode = async (buf) => { decodeCalls++; return loadImage(buf); };

    // All invalid / blocked cases (none except 'corrupt' should reach decoder; badsha/trav/sym/ext/rects must NOT decode)
    const blockedRegions = [
      { photoId: 'ext', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'ok_d', partId: 'p1', rectNorm: [-0.05, 0.1, 0.5, 0.5] }, // negative x (must not clamp)
      { photoId: 'ok_d', partId: 'p1', rectNorm: [0.8, 0.1, 0.3, 0.5] },   // x+w > 1 (must not clamp)
      { photoId: 'ok_d', partId: 'p1', rectNorm: [0.1, 0.1, 0, 0.5] },     // zero width
      { photoId: 'ok_d', partId: 'p1' },                                   // missing rectNorm (must not invent full crop)
      { photoId: 'unknown_ph', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'ok_d', partId: 'unknown_pt', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'ok_d', partId: 'p_badcol', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'trav', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'abs', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'sym', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'miss', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'badsha', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] },
      { photoId: 'malsha', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] },
    ];

    const res = await compareLocalAppearance(model, photoSet, blockedRegions, { dir, _decodeImage: spyDecode });
    assert.equal(res.ok, false);
    assert.equal(decodeCalls, 0, 'blocked/sha-mismatched/out-of-bounds photos must NEVER be decoded');
    assert.equal(res.comparisons.length, 0);
    assert.equal(res.stats.rejectedRegions, blockedRegions.length);

    const codes = new Set(res.errors.map((e) => e.code));
    assert.ok(codes.has('unsupported-photo-kind'));
    assert.ok(codes.has('invalid-rect'));
    assert.ok(codes.has('unknown-photo'));
    assert.ok(codes.has('unknown-part'));
    assert.ok(codes.has('unknown-expected-color'));
    assert.ok(codes.has('photo-path-out-of-bounds'));
    assert.ok(codes.has('photo-missing'));
    assert.ok(codes.has('photo-sha256-mismatch'));
    assert.ok(codes.has('photo-sha256-invalid'));
    assert.equal(res.errors.filter((e) => e.code === 'photo-path-out-of-bounds').length, 3, 'trav + abs + symlink escape');

    // Corrupt file with matching SHA256 -> photo-decode-failed
    const resCorrupt = await compareLocalAppearance(
      model,
      photoSet,
      [{ photoId: 'corrupt', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] }],
      { dir },
    );
    assert.equal(resCorrupt.ok, false);
    assert.ok(resCorrupt.errors.some((e) => e.code === 'photo-decode-failed'));

    // Undeclared SHA256 -> warns and marks verified=false (or errors if requireSha256: true)
    const resNoSha = await compareLocalAppearance(
      model,
      photoSet,
      [{ photoId: 'nosha', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] }],
      { dir },
    );
    assert.equal(resNoSha.ok, true);
    assert.ok(resNoSha.warnings.some((w) => w.code === 'photo-sha256-undeclared'));
    assert.equal(resNoSha.comparisons[0].sha256.verified, false);
    assert.equal(resNoSha.comparisons[0].sha256.actual, validImg.sha256);

    const resReqSha = await compareLocalAppearance(
      model,
      photoSet,
      [{ photoId: 'nosha', partId: 'p1', rectNorm: [0.1, 0.1, 0.5, 0.5] }],
      { dir, requireSha256: true },
    );
    assert.equal(resReqSha.ok, false);
    assert.ok(resReqSha.errors.some((e) => e.code === 'photo-sha256-missing'));
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test('cross-view disagreement aggregation and single-decode per unique photo', async () => {
  const dir = makeTempDir();
  try {
    // Photo A (detail): p1 looks Red, p2 looks Blue, p3 looks Red
    const phA = writePng(path.join(dir, 'viewA.png'), 180, 80, (ctx, w, h) => {
      ctx.fillStyle = '#E8E8E8';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#B40000'; // p1 (Red)
      ctx.fillRect(10, 15, 45, 50);
      ctx.fillStyle = '#1E5AA8'; // p2 (Blue)
      ctx.fillRect(68, 15, 45, 50);
      ctx.fillStyle = '#B40000'; // p3 (Red)
      ctx.fillRect(125, 15, 45, 50);
    });

    // Photo B (module): p1 looks Blue (verdict conflict!), p2 looks Yellow (color conflict!), p3 is mixed (uncertain -> no false conflict!)
    const phB = writePng(path.join(dir, 'viewB.png'), 180, 80, (ctx, w, h) => {
      ctx.fillStyle = '#E8E8E8';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#1E5AA8'; // p1 (Blue -> contradicts Red)
      ctx.fillRect(10, 15, 45, 50);
      ctx.fillStyle = '#FAC80A'; // p2 (Yellow -> contradicts Red differently than Blue)
      ctx.fillRect(68, 15, 45, 50);
      // p3 split 50/50 Red + Green -> uncertain
      ctx.fillStyle = '#B40000';
      ctx.fillRect(125, 15, 22, 50);
      ctx.fillStyle = '#00852B';
      ctx.fillRect(147, 15, 23, 50);
    });

    const model = {
      parts: [
        { id: 'p1', part: '3001', color: 4, evidence: ['vA', 'vB'] },
        { id: 'p2', part: '3004', color: 4, evidence: ['vA', 'vB'] },
        { id: 'p3', part: '3023', color: 4, evidence: ['vA', 'vB'] },
      ],
    };
    const photoSet = {
      photos: [
        { id: 'vA', kind: 'detail', file: 'viewA.png', sha256: phA.sha256 },
        { id: 'vB', kind: 'module', file: 'viewB.png', sha256: phB.sha256 },
      ],
    };
    // Deliberately interleave vA and vB regions to verify single-decode & order preservation
    const regions = [
      { photoId: 'vA', partId: 'p1', rectNorm: [12 / 180, 17 / 80, 41 / 180, 46 / 80] },
      { photoId: 'vB', partId: 'p1', rectNorm: [12 / 180, 17 / 80, 41 / 180, 46 / 80] },
      { photoId: 'vA', partId: 'p2', rectNorm: [70 / 180, 17 / 80, 41 / 180, 46 / 80] },
      { photoId: 'vB', partId: 'p2', rectNorm: [70 / 180, 17 / 80, 41 / 180, 46 / 80] },
      { photoId: 'vA', partId: 'p3', rectNorm: [127 / 180, 17 / 80, 41 / 180, 46 / 80] },
      { photoId: 'vB', partId: 'p3', rectNorm: [127 / 180, 17 / 80, 41 / 180, 46 / 80] },
    ];

    let decodeCalls = 0;
    const res = await compareLocalAppearance(model, photoSet, regions, {
      dir,
      _decodeImage: async (buf) => { decodeCalls++; return loadImage(buf); },
    });

    assert.equal(res.ok, true);
    assert.equal(decodeCalls, 2, 'each unique photo must be decoded exactly once despite interleaved regions');
    assert.equal(res.stats.uniquePhotosDecoded, 2);
    assert.equal(res.comparisons.length, 6);
    // Preserve original region order
    assert.deepEqual(res.comparisons.map((c) => c.regionIndex), [0, 1, 2, 3, 4, 5]);

    // p1: verdict disagreement (consistent in vA vs contradiction in vB)
    assert.equal(res.stats.perPart.p1.status, 'disagreement');
    assert.equal(res.stats.perPart.p1.disagreement, true);
    assert.ok(res.stats.perPart.p1.disagreementReasons.includes('verdict-disagreement'));
    assert.equal(res.comparisons[0].crossViewDisagreement, true);
    assert.equal(res.comparisons[1].crossViewDisagreement, true);

    // p2: color disagreement (both contradict Red, vA=Blue vs vB=Yellow)
    assert.equal(res.stats.perPart.p2.status, 'disagreement');
    assert.equal(res.stats.perPart.p2.disagreement, true);
    assert.ok(res.stats.perPart.p2.disagreementReasons.includes('color-disagreement'));
    assert.ok(res.stats.perPart.p2.maxInterViewDeltaE > 40);

    // p3: consistent in vA, uncertain in vB -> no disagreement
    assert.equal(res.stats.perPart.p3.disagreement, false);
    assert.equal(res.stats.perPart.p3.status, 'consistent');
    assert.equal(res.comparisons[4].crossViewDisagreement, false);
    assert.equal(res.comparisons[5].crossViewDisagreement, false);

    assert.equal(res.stats.crossViewDisagreementCount, 2);
    assert.equal(res.warnings.filter((w) => w.code === 'cross-view-disagreement').length, 2);
    assert.deepEqual(ALLOWED_LOCAL_PHOTO_KINDS, ['detail', 'module', 'interior']);

    // Determinism check: identical inputs produce identical outputs
    const res2 = await compareLocalAppearance(model, photoSet, regions, { dir });
    assert.deepEqual(res2, res);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('asymmetric imperfect crop succeeds, background-dominated crop abstains, multi-view consistent contradiction aggregates, and duplicate IDs / in-dir symlinks work properly', async () => {
  const dir = makeTempDir();
  try {
    // Photo 1: Red brick with 22% asymmetric background bleed on left inside crop, plus a 60% bg / 40% red crop
    const p1 = writePng(path.join(dir, 'sub', 'asym.png'), 160, 100, (ctx, w, h) => {
      ctx.fillStyle = '#E5E5E5';
      ctx.fillRect(0, 0, w, h);
      // Red brick from x=40..120, y=20..80
      ctx.fillStyle = '#B40000';
      ctx.fillRect(40, 20, 80, 60);
    });

    // Two views both showing Yellow (#FAC80A) for a part declared Blue (1) -> consistent contradiction (no disagreement)
    const y1 = writePng(path.join(dir, 'y1.png'), 80, 80, (ctx, w, h) => {
      ctx.fillStyle = '#E5E5E5';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#FAC80A';
      ctx.fillRect(15, 15, 50, 50);
    });
    const y2 = writePng(path.join(dir, 'y2.png'), 80, 80, (ctx, w, h) => {
      ctx.fillStyle = '#404040';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#F2C008'; // slight lighting shift
      ctx.fillRect(15, 15, 50, 50);
    });

    // Optional in-dir symlink staying inside dir should be allowed
    let inDirLinkFile = 'sub/asym.png';
    try {
      fs.symlinkSync(path.join(dir, 'sub', 'asym.png'), path.join(dir, 'in_dir_link.png'), 'file');
      inDirLinkFile = 'in_dir_link.png';
    } catch {
      // If OS disallows file symlinks without privilege, keep nested relative path
    }

    const model = {
      parts: [
        { id: 'p_asym', part: '3001', color: 4, evidence: ['p1'] },
        { id: 'p_bgdom', part: '3001', color: 4, evidence: ['p1'] },
        { id: 'p_yel', part: '3004', color: 1, evidence: ['y1', 'y2'] },
        { id: 'dup_part', part: '3001', color: 4, evidence: ['p1'] },
        { id: 'dup_part', part: '3004', color: 4, evidence: ['p1'] },
      ],
    };
    const photoSet = {
      photos: [
        { id: 'p1', kind: 'detail', file: inDirLinkFile, sha256: p1.sha256 },
        { id: 'y1', kind: 'detail', file: 'y1.png', sha256: y1.sha256 },
        { id: 'y2', kind: 'interior', file: 'y2.png', sha256: y2.sha256 },
        { id: 'dup_photo', kind: 'detail', file: 'y1.png', sha256: y1.sha256 },
        { id: 'dup_photo', kind: 'detail', file: 'y2.png', sha256: y2.sha256 },
      ],
    };

    const resValid = await compareLocalAppearance(
      model,
      photoSet,
      [
        // x=22..118 (w=96): 18px (~19%) left bleed is #E5E5E5 background, 78px (~81%) is Red brick
        { photoId: 'p1', partId: 'p_asym', rectNorm: [22 / 160, 22 / 100, 96 / 160, 56 / 100] },
        // x=4..64 (w=60): 36px (60%) background + 24px (40%) Red brick -> background-dominated / mixed -> abstain
        { photoId: 'p1', partId: 'p_bgdom', rectNorm: [4 / 160, 22 / 100, 60 / 160, 56 / 100] },
        { photoId: 'y1', partId: 'p_yel', rectNorm: [18 / 80, 18 / 80, 44 / 80, 44 / 80] },
        { photoId: 'y2', partId: 'p_yel', rectNorm: [18 / 80, 18 / 80, 44 / 80, 44 / 80] },
      ],
      { dir },
    );

    assert.equal(resValid.ok, true);
    assert.equal(resValid.comparisons[0].verdict, 'consistent');
    assert.equal(resValid.comparisons[1].verdict, 'uncertain');
    assert.equal(resValid.comparisons[1].confidence, null);
    assert.ok(
      resValid.comparisons[1].abstainReasons.includes('background-dominated')
      || resValid.comparisons[1].abstainReasons.includes('mixed-patch'),
    );

    // Multi-view consistent contradiction -> no disagreement, consensus alternative = Yellow (14)
    assert.equal(resValid.stats.perPart.p_yel.status, 'contradiction');
    assert.equal(resValid.stats.perPart.p_yel.disagreement, false);
    assert.equal(resValid.stats.perPart.p_yel.consensusAlternatives[0].color, 14);
    assert.equal(resValid.stats.perPart.p_yel.consensusAlternatives[0].topRankVotes, 2);

    // Duplicate photoId and duplicate partId are explicitly rejected
    const resDup = await compareLocalAppearance(
      model,
      photoSet,
      [
        { photoId: 'dup_photo', partId: 'p_asym', rectNorm: [0.2, 0.2, 0.5, 0.5] },
        { photoId: 'p1', partId: 'dup_part', rectNorm: [0.2, 0.2, 0.5, 0.5] },
      ],
      { dir },
    );
    assert.equal(resDup.ok, false);
    assert.ok(resDup.errors.some((e) => e.code === 'duplicate-photo-id'));
    assert.ok(resDup.errors.some((e) => e.code === 'duplicate-part-id'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
