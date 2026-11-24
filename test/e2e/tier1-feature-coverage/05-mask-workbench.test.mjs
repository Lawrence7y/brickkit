// test/e2e/tier1-feature-coverage/05-mask-workbench.test.mjs
// Tier 1 Feature Coverage: F12 (Mask PNG Client-Side Rehydration) & F13 (Mask Editor Undo & Advanced Tools)
// Total tests: 10 (5 per feature)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../helpers/cli.mjs';
import { makeTempDir, cleanupAllTempDirs } from '../helpers/fixtures.mjs';

import {
  loadExternalPhotoMask,
  EXTERNAL_MASK_SCHEMA,
  EXTERNAL_MASK_HEIGHT,
  ExternalPhotoMaskError,
} from '../../../src/core/external-photo-mask.js';

import {
  createMaskEditorController,
  encodeBinaryPngBuffer,
} from '../../../src/viewer/photo-workbench.js';

after(() => {
  cleanupAllTempDirs();
});

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ============================================================================
// Feature 12: Mask PNG Client-Side Rehydration (5 tests)
// ============================================================================

test('F12-1: encodeBinaryPngBuffer encodes binary Uint8Array into valid PNG buffer with standard signature', () => {
  const w = 32, h = 32;
  const mask = new Uint8Array(w * h);
  for (let y = 8; y < 24; y++) {
    for (let x = 8; x < 24; x++) {
      mask[y * w + x] = 1;
    }
  }

  const pngBuf = encodeBinaryPngBuffer(mask, w, h);
  assert.ok(Buffer.isBuffer(pngBuf) || pngBuf instanceof Uint8Array);
  assert.ok(pngBuf.length > 8, 'PNG buffer must be non-empty');

  // Verify PNG 8-byte magic header: 137 80 78 71 13 10 26 10 (0x89 0x50 0x4E 0x47 0x0D 0x0A 0x1A 0x0A)
  const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < header.length; i++) {
    assert.equal(pngBuf[i], header[i], `Byte ${i} of PNG header must match signature`);
  }
});

test('F12-2: loadExternalPhotoMask enforces PNG signature and rejects non-PNG mask with mask-not-png', async () => {
  const dir = makeTempDir('f12-notpng-');
  const fakeMaskPath = path.join(dir, 'mask.txt');
  fs.writeFileSync(fakeMaskPath, 'not a valid png file');
  const maskSha = sha256(fs.readFileSync(fakeMaskPath));

  const photoBuf = encodeBinaryPngBuffer(new Uint8Array(16 * 16).fill(1), 16, 16);
  const photoSha = sha256(photoBuf);

  await assert.rejects(
    async () => {
      await loadExternalPhotoMask(
        photoBuf,
        { file: fakeMaskPath, sha256: maskSha, photoSha256: photoSha },
        dir
      );
    },
    (err) => {
      assert.ok(err instanceof ExternalPhotoMaskError);
      assert.equal(err.code, 'mask-not-png');
      return true;
    }
  );
});

test('F12-3: loadExternalPhotoMask rejects photo hash mismatch with photo-hash-mismatch', async () => {
  const dir = makeTempDir('f12-mismatch-');
  const w = 16, h = 16;
  const maskData = new Uint8Array(w * h).fill(1);
  const maskBuf = encodeBinaryPngBuffer(maskData, w, h);
  const maskFile = path.join(dir, 'mask.png');
  fs.writeFileSync(maskFile, maskBuf);

  const realPhotoBuf = Buffer.from('real-photo-bytes');
  const wrongSha = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  await assert.rejects(
    async () => {
      await loadExternalPhotoMask(
        realPhotoBuf,
        { file: maskFile, sha256: sha256(maskBuf), photoSha256: wrongSha },
        dir
      );
    },
    (err) => {
      assert.ok(err instanceof ExternalPhotoMaskError);
      assert.equal(err.code, 'photo-hash-mismatch');
      return true;
    }
  );
});

test('F12-4: External mask schema constants match specification', () => {
  assert.equal(EXTERNAL_MASK_SCHEMA, 'external-photo-mask/1');
  assert.equal(EXTERNAL_MASK_HEIGHT, 512, 'External mask normalized working height must be 512');
});

test('F12-5: Rehydrated mask assigns degraded=false only when reviewed=true', async () => {
  const photo = {
    id: 'photo_rehydrate_test',
    width: 60,
    height: 60,
    subject: [0.2, 0.2, 0.6, 0.6],
    maskData: null,
    maskReviewed: false,
    degraded: true,
  };

  const ctrl = createMaskEditorController({ getPhoto: () => photo });
  ctrl.initFromSubject(photo);

  // Unreviewed mask initialized from subject maintains degraded status
  assert.equal(photo.maskReviewed, false, 'Unreviewed mask must have maskReviewed=false');
  assert.equal(photo.degraded, true, 'Unreviewed mask must retain degraded=true');

  // Confirming and reviewing mask lifts degraded status and marks reviewed
  const res = await ctrl.confirmAndSync(photo);
  assert.equal(res.ok, true, 'confirmAndSync should succeed');
  assert.equal(photo.maskReviewed, true, 'Confirmed mask must have maskReviewed=true');
  assert.equal(photo.degraded, false, 'Reviewed mask must have degraded=false');
  assert.equal(photo.foregroundMask?.reviewed, true, 'ForegroundMask metadata must record reviewed=true');
});

// ============================================================================
// Feature 13: Mask Editor Undo & Advanced Tools (5 tests)
// ============================================================================

test('F13-1: createMaskEditorController initializes rectangular mask from subject box', () => {
  const photo = {
    width: 100,
    height: 100,
    subject: [0.2, 0.2, 0.6, 0.6], // 20..80 in x and y
    maskData: null,
  };

  const ctrl = createMaskEditorController({ getPhoto: () => photo });
  const mask = ctrl.initFromSubject(photo);

  assert.ok(mask instanceof Uint8Array);
  assert.equal(mask.length, 10000);

  // Check center (should be foreground 1)
  assert.equal(mask[50 * 100 + 50], 1, 'Subject interior must be 1');
  // Check corner (should be background 0)
  assert.equal(mask[5 * 100 + 5], 0, 'Exterior corner must be 0');
});

test('F13-2: paintStroke in brush mode fills circular mask area with 1', () => {
  const photo = {
    width: 100,
    height: 100,
    maskData: new Uint8Array(10000),
  };

  const ctrl = createMaskEditorController({
    getPhoto: () => photo,
    getDisplayRect: () => ({ x: 0, y: 0, w: 100, h: 100 }),
  });

  // Paint brush stroke centered at (50, 50) with radius 10
  ctrl.paintStroke(photo, 50, 50, 'brush', 10);

  assert.equal(photo.maskData[50 * 100 + 50], 1, 'Stroke center must be 1');
  assert.equal(photo.maskData[50 * 100 + 55], 1, 'Within radius must be 1');
  assert.equal(photo.maskData[10 * 100 + 10], 0, 'Outside radius must remain 0');
});

test('F13-3: paintStroke in eraser mode clears circular mask area to 0', () => {
  const photo = {
    width: 100,
    height: 100,
    maskData: new Uint8Array(10000).fill(1), // All solid
  };

  const ctrl = createMaskEditorController({
    getPhoto: () => photo,
    getDisplayRect: () => ({ x: 0, y: 0, w: 100, h: 100 }),
  });

  // Erase stroke centered at (50, 50) with radius 10
  ctrl.paintStroke(photo, 50, 50, 'eraser', 10);

  assert.equal(photo.maskData[50 * 100 + 50], 0, 'Center of eraser stroke must be 0');
  assert.equal(photo.maskData[10 * 100 + 10], 1, 'Outside erase area must remain 1');
});

test('F13-4: clearMask resets entire photo mask buffer to zero', () => {
  const photo = {
    width: 50,
    height: 50,
    maskData: new Uint8Array(2500).fill(1),
  };

  const ctrl = createMaskEditorController({ getPhoto: () => photo });
  const cleared = ctrl.clearMask(photo);

  assert.equal(cleared.length, 2500);
  assert.equal(cleared.some((x) => x !== 0), false, 'All pixels must be reset to 0');
});

test('F13-5: confirmAndSync rejects completely blank or completely solid masks', async () => {
  const ctrl = createMaskEditorController();

  // Test fully blank mask
  const emptyPhoto = {
    width: 20,
    height: 20,
    maskData: new Uint8Array(400), // all zeros
  };
  const emptyRes = await ctrl.confirmAndSync(emptyPhoto);
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.error, /无任何前景像素/);

  // Test fully solid mask
  const solidPhoto = {
    width: 20,
    height: 20,
    maskData: new Uint8Array(400).fill(1), // all ones
  };
  const solidRes = await ctrl.confirmAndSync(solidPhoto);
  assert.equal(solidRes.ok, false);
  assert.match(solidRes.error, /无任何背景像素/);
});
