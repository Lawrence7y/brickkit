import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { runPartVisual } from '../tools/part-visual.mjs';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(repoRoot, p), 'utf8'));
const catalog = { parts: readJson('catalog/parts.json').parts, colors: readJson('catalog/colors.json').colors };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const MODEL = {
  meta: { name: 't6-cli-fixture' },
  parts: [
    { id: 'base', part: '3958', color: 15, at: [0, 0, 0], rot: 0 },
    { id: 'mark', part: '3023', color: 4, at: [1, 1, 1], rot: 0 },
  ],
};
const FRAME_SIZE = 96;

async function png(buffer, width, height, channels) {
  return sharp(buffer, { raw: { width, height, channels } }).png().toBuffer();
}

/** Binary 0/255 RGB buffer from T4-style 0/1 mask. */
function binaryMaskBuffer(mask) {
  const buf = Buffer.alloc(mask.length * 3);
  for (let i = 0; i < mask.length; i++) {
    const v = mask[i] ? 255 : 0;
    buf[i * 3] = v; buf[i * 3 + 1] = v; buf[i * 3 + 2] = v;
  }
  return buf;
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-t6-'));
  const frame = projectModelBoxesOrtho(MODEL, catalog, { az: 0, el: 0, w: FRAME_SIZE, h: FRAME_SIZE, pad: 0.08, shading: false });
  return { dir, frame };
}

async function writeFixture(dir, frame, { maskPng, photoPng, reviewed = true, maskFile = 'mask.png', photoSha = null, maskSha = null, writeMask = true } = {}) {
  const photoBytes = photoPng ?? await png(Buffer.from(frame.rgba), frame.w, frame.h, 4);
  const maskReal = maskPng ?? await png(binaryMaskBuffer(frame.mask), frame.w, frame.h, 3);
  fs.writeFileSync(path.join(dir, 'photo.png'), photoBytes);
  if (writeMask) fs.writeFileSync(path.join(dir, maskFile), maskReal);
  const manifest = {
    format: 'brickbuild-photos', version: '0.2',
    photos: [{
      id: 'p1', file: 'photo.png', kind: 'exterior', azimuth: 0, elevation: 0,
      foregroundMask: {
        file: maskFile,
        sha256: maskSha ?? sha256(maskReal),
        photoSha256: photoSha ?? sha256(photoBytes),
        reviewed,
        method: 't6-cli-test',
      },
    }],
  };
  fs.writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, 'model.brick.json'), JSON.stringify(MODEL, null, 2));
  return { photoBytes, maskBytes: maskReal, manifest };
}

async function run(dir, { force = true } = {}) {
  return runPartVisual([
    path.join(dir, 'model.brick.json'), path.join(dir, 'photos.json'),
    '--dir', dir, '--out', path.join(dir, 'report.json'), '--resolution', '64',
    ...(force ? ['--force'] : []),
  ]);
}

function cleaned(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

test('CLI uses a declared external mask only after dual SHA-256 verification', async () => {
  const { dir, frame } = fixture();
  try {
    const { manifest } = await writeFixture(dir, frame);
    const res = await run(dir);
    assert.equal(res.code, 0, JSON.stringify(res.error ?? null));
    const photo = res.report.photos[0];
    assert.equal(photo.maskEvidence.source, 'external-mask-png');
    assert.equal(photo.maskEvidence.verification, 'dual-sha256-verified');
    assert.equal(photo.maskEvidence.valid, true);
    assert.equal(photo.maskEvidence.reviewed, true);
    assert.equal(photo.maskEvidence.degraded, false);
    assert.equal(photo.maskEvidence.declared.maskSha256, manifest.photos[0].foregroundMask.sha256);
    assert.equal(photo.maskEvidence.actual.maskSha256, manifest.photos[0].foregroundMask.sha256);
    assert.equal(photo.maskEvidence.actual.photoSha256, manifest.photos[0].foregroundMask.photoSha256);
    assert.equal(photo.alignment.gate.passed, true);
    assert.equal(photo.status, 'evaluated');
    assert.equal(res.report.summary.maskSources['external-mask-png'], 1);
    assert.equal(res.report.summary.verification['dual-sha256-verified'], 1);
    assert.equal(res.report.summary.degradedMasks, 0);
  } finally { cleaned(dir); }
});

test('CLI rejects a mask whose bytes changed and never falls back to automatic segmentation', async () => {
  const { dir, frame } = fixture();
  try {
    await writeFixture(dir, frame);
    // A different valid PNG at the same path: the declared mask SHA no longer matches.
    const other = await png(Buffer.alloc(frame.w * frame.h * 3).fill(200), frame.w, frame.h, 3);
    fs.writeFileSync(path.join(dir, 'mask.png'), other);
    const res = await run(dir);
    assert.equal(res.code, 0);
    const photo = res.report.photos[0];
    assert.equal(photo.status, 'unknown');
    assert.equal(photo.errorCode, 'mask-hash-mismatch');
    assert.match(photo.reason, /evaluation-failed/);
    assert.equal(photo.maskEvidence.source, 'external-mask-png');
    assert.equal(photo.maskEvidence.verification, 'rejected');
    assert.equal(photo.maskEvidence.valid, false);
    assert.equal(photo.maskEvidence.degraded, true);
    assert.ok(!JSON.stringify(photo).includes('automatic-foreground'));
    assert.equal(res.report.summary.verification.rejected, 1);
  } finally { cleaned(dir); }
});

test('CLI rejects a mask bound to a different photo byte hash', async () => {
  const { dir, frame } = fixture();
  try {
    await writeFixture(dir, frame, { photoSha: '0'.repeat(64) });
    const res = await run(dir);
    const photo = res.report.photos[0];
    assert.equal(photo.status, 'unknown');
    assert.equal(photo.errorCode, 'photo-hash-mismatch');
    assert.equal(photo.maskEvidence.verification, 'rejected');
    assert.equal(photo.maskEvidence.valid, false);
  } finally { cleaned(dir); }
});

test('CLI reports a missing declared mask file as rejected, not as a clean run', async () => {
  const { dir, frame } = fixture();
  try {
    await writeFixture(dir, frame, { maskFile: 'missing.png', writeMask: false });
    const res = await run(dir);
    const photo = res.report.photos[0];
    assert.equal(photo.status, 'unknown');
    assert.equal(photo.errorCode, 'mask-read-failed');
    assert.equal(photo.maskEvidence.verification, 'rejected');
    assert.ok(!JSON.stringify(photo).includes('automatic-foreground'));
  } finally { cleaned(dir); }
});

test('CLI keeps an unreviewed external mask degraded and marks every part unknown', async () => {
  const { dir, frame } = fixture();
  try {
    await writeFixture(dir, frame, { reviewed: false });
    const res = await run(dir);
    const photo = res.report.photos[0];
    assert.equal(photo.maskEvidence.verification, 'dual-sha256-verified');
    assert.equal(photo.maskEvidence.reviewed, false);
    assert.equal(photo.maskEvidence.degraded, true);
    assert.equal(photo.status, 'unknown');
    assert.ok(photo.parts.every((p) => p.status === 'unknown' && p.unknown.includes('foreground-mask-unreviewed-or-degraded')));
    assert.equal(res.report.summary.degradedMasks, 1);
    assert.equal(res.report.summary.judgeableCoverage, 0);
  } finally { cleaned(dir); }
});

test('CLI marks automatic foreground explicitly when no external mask is declared', async () => {
  const { dir, frame } = fixture();
  try {
    await writeFixture(dir, frame);
    const manifestPath = path.join(dir, 'photos.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete manifest.photos[0].foregroundMask;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const res = await run(dir);
    assert.equal(res.code, 0, JSON.stringify(res.error ?? null));
    const photo = res.report.photos[0];
    assert.equal(photo.maskEvidence.source, 'automatic-foreground');
    assert.equal(photo.maskEvidence.verification, 'no-external-mask-declaration');
    assert.equal(photo.maskEvidence.valid, null);
    assert.equal(photo.maskEvidence.declared, null);
    assert.equal(res.report.summary.maskSources['automatic-foreground'], 1);
    assert.equal(res.report.summary.verification['no-external-mask-declaration'], 1);
  } finally { cleaned(dir); }
});

test('CLI rejects a non-binary (grey) mask after the hash checks pass', async () => {
  const { dir, frame } = fixture();
  try {
    const grey = await png(Buffer.alloc(frame.w * frame.h, 128), frame.w, frame.h, 1);
    await writeFixture(dir, frame, { maskPng: grey });
    const res = await run(dir);
    const photo = res.report.photos[0];
    assert.equal(photo.status, 'unknown');
    assert.equal(photo.errorCode, 'mask-not-binary');
    assert.equal(photo.maskEvidence.verification, 'rejected');
  } finally { cleaned(dir); }
});
