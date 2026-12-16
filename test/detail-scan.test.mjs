import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCanvas } from '@napi-rs/canvas';

import { scanDetailPhotos } from '../src/core/photos/detail-scan.js';

const W = 240;
const H = 180;
const colors = JSON.parse(fs.readFileSync(new URL('../catalog/colors.json', import.meta.url), 'utf8')).colors;

function makeCatalog() {
  return {
    parts: {
      '3001': { name: 'Brick 1 x 1', kind: 'brick', size: [1, 1], h: 3 },
      '3002': { name: 'Brick 2 x 1', kind: 'brick', size: [2, 1], h: 3 },
      '3039': { name: 'Tile 2 x 2', kind: 'tile', size: [2, 2], h: 1 },
      tieA: { name: 'Tie A', kind: 'brick', size: [2, 2], h: 3 },
      tieB: { name: 'Tie B', kind: 'brick', size: [2, 2], h: 3 },
    },
    colors,
  };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'detail-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePng(dir, name, draw) {
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  draw(ctx, W, H);
  const buf = canvas.toBuffer('image/png');
  fs.writeFileSync(path.join(dir, name), buf);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function paper(ctx, w, h) {
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, '#ffffff');
  grad.addColorStop(0.6, '#f7f6f2');
  grad.addColorStop(1, '#eceae3');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}

function shadow(ctx, x, y, rw, rh) {
  ctx.fillStyle = 'rgba(0,0,0,0.13)';
  ctx.fillRect(x + 7, y + 7, rw, rh);
}

function photo(id, name, sha, kind = 'detail', extra = {}) {
  return { id, file: name, kind, width: W, height: H, sha256: sha, ...extra };
}

test('detail-scan: clean dark-on-light detail is isolated with normalized rect and real candidates', async (t) => {
  const dir = tmpDir(t);
  const sha = writePng(dir, 'one.png', (ctx) => {
    paper(ctx, W, H);
    shadow(ctx, 80, 55, 96, 74);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(80, 55, 96, 74);
  });
  const photoSet = { photos: [photo('d1', 'one.png', sha)] };
  const model = { parts: [{ id: 'p1', part: '3002', evidence: ['d1'] }] };
  const res = await scanDetailPhotos(model, photoSet, makeCatalog(), { dir, topK: 3 });

  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.photos.length, 1);
  const row = res.photos[0];
  assert.equal(row.kind, 'detail');
  assert.equal(row.status, 'isolated');
  assert.equal(row.identityAccepted, false);
  assert.ok(row.rectNorm, 'rectNorm must be reported');
  assert.ok(Math.abs(row.rectNorm[0] - 80 / W) < 0.035);
  assert.ok(Math.abs(row.rectNorm[1] - 55 / H) < 0.035);
  assert.ok(Math.abs(row.rectNorm[2] - 96 / W) < 0.04);
  assert.ok(Math.abs(row.rectNorm[3] - 74 / H) < 0.04);
  assert.ok(row.candidates.length > 0);
  assert.ok(row.candidates.every((c) => typeof c.part === 'string' && Number.isFinite(c.score)));
  assert.ok(row.colorCandidates.some((c) => c.color === 0 && Number.isFinite(c.deltaE)));
  assert.ok(row.reasons.some((r) => r.startsWith('foreground-method=')));
  // No private paths / raw pixels / file names leak into the result.
  const text = JSON.stringify(res);
  assert.equal(text.includes(dir), false);
  assert.equal(text.includes('one.png'), false);
  assert.equal(text.includes('RGBA'), false);
});

test('detail-scan: colored foreground color comes from the object, not from the caption or model', async (t) => {
  const dir = tmpDir(t);
  const sha = writePng(dir, 'red.png', (ctx) => {
    paper(ctx, W, H);
    shadow(ctx, 60, 50, 100, 80);
    ctx.fillStyle = '#B40000';
    ctx.fillRect(60, 50, 100, 80);
  });
  const photoSet = { photos: [photo('red1', 'red.png', sha, 'detail', { note: 'this is a BLUE 1x1', color: 1 })] };
  const model = { parts: [{ id: 'p1', part: '3001', color: 0, evidence: ['red1'] }] };
  const res = await scanDetailPhotos(model, photoSet, makeCatalog(), { dir });

  assert.equal(res.ok, true, JSON.stringify(res.errors));
  const row = res.photos[0];
  assert.equal(row.status, 'isolated');
  assert.equal(row.colorCandidates?.[0]?.color, 4, JSON.stringify(row.colorCandidates));
  assert.ok(row.colorCandidates[0].deltaE <= 2);
  assert.equal(row.candidates.some((c) => c.part === '3001'), true);
});

test('detail-scan: two comparable objects and background-only shots abstain', async (t) => {
  const dir = tmpDir(t);
  const twoSha = writePng(dir, 'two.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(30, 60, 70, 70);
    ctx.fillRect(140, 60, 70, 70);
  });
  const bgSha = writePng(dir, 'bg.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = 'rgba(0,0,0,0.11)';
    ctx.fillRect(70, 50, 90, 80);
  });
  const photoSet = {
    photos: [photo('two', 'two.png', twoSha), photo('bg', 'bg.png', bgSha)],
  };
  const res = await scanDetailPhotos({ parts: [] }, photoSet, makeCatalog(), { dir });

  assert.equal(res.ok, true, JSON.stringify(res.errors));
  const byId = new Map(res.photos.map((r) => [r.photoId, r]));
  assert.equal(byId.get('two').status, 'ambiguous');
  assert.equal(byId.get('two').rectNorm, null);
  assert.ok(byId.get('two').reasons.some((r) => r.includes('multiple-components')));
  assert.equal(byId.get('bg').status, 'ambiguous');
  assert.equal(byId.get('bg').rectNorm, null);
  assert.ok(byId.get('bg').reasons.some((r) => r.includes('abstain-')));
  assert.equal(res.stats.decoded, 2);
});

test('detail-scan: module and interior photos stay context and are never whole-image single parts', async (t) => {
  const dir = tmpDir(t);
  const detailSha = writePng(dir, 'd.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(70, 50, 90, 80);
  });
  const modSha = writePng(dir, 'm.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(20, 20, 200, 140);
  });
  const intSha = writePng(dir, 'i.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = '#B40000';
    ctx.fillRect(20, 20, 200, 140);
  });
  const photoSet = {
    photos: [
      photo('d', 'd.png', detailSha),
      photo('m', 'm.png', modSha, 'module'),
      photo('i', 'i.png', intSha, 'interior'),
      photo('skip', 'd.png', detailSha, 'exterior'),
    ],
  };
  const res = await scanDetailPhotos({ parts: [] }, photoSet, makeCatalog(), { dir });

  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.photos.length, 3, 'exterior photos must be ignored');
  assert.equal(res.stats.decoded, 1, 'module/interior must not be decoded for single-part analysis');
  const byId = new Map(res.photos.map((r) => [r.photoId, r]));
  for (const id of ['m', 'i']) {
    assert.equal(byId.get(id).status, 'context');
    assert.equal(byId.get(id).rectNorm, null);
    assert.deepEqual(byId.get(id).candidates, []);
    assert.deepEqual(byId.get(id).colorCandidates, []);
  }
});

test('detail-scan: invalid SHA, traversal, missing file and duplicate ids are rejected', async (t) => {
  const dir = tmpDir(t);
  const goodSha = writePng(dir, 'good.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(70, 50, 90, 80);
  });
  const outside = path.join(os.tmpdir(), `detail-scan-outside-${process.pid}.png`);
  fs.writeFileSync(outside, Buffer.from([1, 2, 3]));
  t.after(() => fs.rmSync(outside, { force: true }));
  const outsideSha = crypto.createHash('sha256').update(fs.readFileSync(outside)).digest('hex');

  const photoSet = {
    photos: [
      photo('badsha', 'good.png', 'xyz'),
      photo('escape', '../' + path.basename(outside), outsideSha),
      photo('missing', 'not-here.png', goodSha),
      photo('dup', 'good.png', goodSha),
      photo('dup', 'good.png', goodSha),
    ],
  };
  const res = await scanDetailPhotos({ parts: [] }, photoSet, makeCatalog(), { dir });

  assert.equal(res.ok, false);
  const codes = res.errors.map((e) => e.code);
  assert.ok(codes.includes('local-photo-invalid-sha256'));
  assert.ok(codes.includes('local-photo-path-escape'));
  assert.ok(codes.includes('local-photo-missing'));
  assert.ok(codes.includes('duplicate-photo-id'));
  assert.equal(res.stats.decoded, 0, 'unverified bytes must never be decoded');
  assert.equal(res.photos.every((r) => r.rectNorm === null), true);
  const text = JSON.stringify(res);
  assert.equal(text.includes(outside), false);
  assert.equal(text.includes('not-here.png'), false);
});

test('detail-scan: no --dir abstains without decoding, and output is deterministic', async (t) => {
  const dir = tmpDir(t);
  const sha = writePng(dir, 'd.png', (ctx) => {
    paper(ctx, W, H);
    shadow(ctx, 70, 50, 90, 80);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(70, 50, 90, 80);
  });
  const photoSet = { photos: [photo('d', 'd.png', sha)] };
  const model = { parts: [] };
  const catalog = makeCatalog();

  const noDir = await scanDetailPhotos(model, photoSet, catalog, {});
  assert.ok(noDir.warnings.some((w) => w.code === 'no-local-dir'));
  assert.equal(noDir.stats.decoded, 0);
  assert.equal(noDir.photos[0].status, 'ambiguous');
  assert.equal(noDir.photos[0].rectNorm, null);

  const a = await scanDetailPhotos(model, photoSet, catalog, { dir, topK: 4 });
  const b = await scanDetailPhotos(model, photoSet, catalog, { dir, topK: 4 });
  assert.deepEqual(a, b);
  assert.equal(a.ok, true, JSON.stringify(a.errors));
  assert.equal(a.photos[0].status, 'isolated');

  // Input objects must not be mutated.
  assert.equal(photoSet.photos[0].file, 'd.png');
  assert.equal(Object.keys(catalog.parts).length, 5);
});

test('detail-scan: linked model candidates and score ties are exposed even with topK=1', async (t) => {
  const dir = tmpDir(t);
  const sha = writePng(dir, 't.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(70, 50, 96, 80);
  });
  const photoSet = { photos: [photo('linked', 't.png', sha)] };
  const model = { parts: [{ id: 'p1', part: '3002', evidence: ['linked'] }] };
  const res = await scanDetailPhotos(model, photoSet, makeCatalog(), { dir, topK: 1 });

  assert.equal(res.ok, true, JSON.stringify(res.errors));
  const row = res.photos[0];
  assert.equal(row.status, 'isolated');
  assert.equal(row.candidates.some((c) => c.part === '3002'), true, JSON.stringify(row.candidates));
  assert.ok(row.reasons.some((r) => r.includes('linked-model-candidates=')));
  // tieA / tieB share the same catalog descriptor, so top-score ties must both be visible.
  const topScore = row.candidates[0].score;
  const tied = row.candidates.filter((c) => Math.abs(c.score - topScore) < 1e-4);
  assert.ok(tied.length >= 2, JSON.stringify(row.candidates));
  assert.ok(row.reasons.some((r) => r.startsWith('tie-at-top=')));
});

test('detail-scan: transparent PNG alpha is used directly, edge-clipped objects abstain', async (t) => {
  const dir = tmpDir(t);
  const alphaSha = writePng(dir, 'alpha.png', (ctx) => {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(70, 50, 96, 80);
  });
  const clipSha = writePng(dir, 'clip.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(0, 50, 70, 80);
  });
  const photoSet = { photos: [photo('alpha', 'alpha.png', alphaSha), photo('clip', 'clip.png', clipSha)] };
  const res = await scanDetailPhotos({ parts: [] }, photoSet, makeCatalog(), { dir });

  assert.equal(res.ok, true, JSON.stringify(res.errors));
  const byId = new Map(res.photos.map((r) => [r.photoId, r]));
  assert.equal(byId.get('alpha').status, 'isolated');
  assert.ok(byId.get('alpha').reasons.some((r) => r === 'foreground-method=alpha'));
  assert.equal(byId.get('clip').status, 'ambiguous');
  assert.equal(byId.get('clip').rectNorm, null);
  assert.ok(byId.get('clip').reasons.some((r) => r.includes('clipped-at-image-border')));
});

test('detail-scan: model links never change or promote the image-only hypothesis list', async (t) => {
  const dir = tmpDir(t);
  const sha = writePng(dir, 'links.png', (ctx) => {
    paper(ctx, W, H);
    shadow(ctx, 70, 50, 96, 80);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(70, 50, 96, 80);
  });
  const catalog = makeCatalog();
  catalog.parts.modelOnlyA = { name: 'Odd A', kind: 'arch', size: [1, 8], h: 1 };
  catalog.parts.modelOnlyB = { name: 'Odd B', kind: 'islope', size: [8, 1], h: 12 };
  const photoSet = { photos: [photo('links', 'links.png', sha)] };

  const models = [
    { parts: [{ id: 'a', part: 'modelOnlyA', evidence: ['links'] }] },
    { parts: [{ id: 'b', part: 'modelOnlyB', evidence: ['links'] }] },
    { parts: [] },
  ];
  const runs = [];
  for (const model of models) {
    const res = await scanDetailPhotos(model, photoSet, catalog, { dir, topK: 2 });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    runs.push(res.photos[0]);
  }

  const imageOnly = runs.map((row) => row.candidates.filter((c) => !c.comparisonOnly));
  assert.deepEqual(imageOnly[0], imageOnly[1]);
  assert.deepEqual(imageOnly[1], imageOnly[2]);
  assert.ok(imageOnly[0].length >= 2);
  const maxVisualRank = Math.max(...imageOnly[0].map((c) => c.rank));

  for (const row of runs) {
    assert.ok(Number.isInteger(row.topTieCount) && row.topTieCount > 0);
    assert.equal(row.topTieCount, row.candidates.filter((c) => c.rank === 1).length);
    for (const c of row.candidates) {
      assert.deepEqual(Object.keys(c).sort(), ['comparisonOnly', 'part', 'rank', 'score']);
      assert.equal(typeof c.part, 'string');
      assert.equal(typeof c.comparisonOnly, 'boolean');
      assert.ok(Number.isInteger(c.rank) && c.rank >= 1);
      assert.ok(Number.isFinite(c.score));
    }
  }
  // Ties share rank 1; changing links cannot alter the numeric tie count.
  assert.equal(runs[0].topTieCount, runs[2].topTieCount);

  const withA = runs[0].candidates.find((c) => c.part === 'modelOnlyA');
  const withB = runs[1].candidates.find((c) => c.part === 'modelOnlyB');
  assert.ok(withA && withB);
  assert.equal(withA.comparisonOnly, true);
  assert.equal(withB.comparisonOnly, true);
  assert.ok(withA.rank > maxVisualRank);
  assert.ok(withB.rank > maxVisualRank);
  assert.equal(runs[2].candidates.some((c) => c.part === 'modelOnlyA' || c.part === 'modelOnlyB'), false);
  assert.equal(runs[1].candidates.some((c) => c.part === 'modelOnlyA'), false);
  assert.equal(runs[0].candidates.some((c) => c.part === 'modelOnlyB'), false);
});

test('detail-scan: row.sha256 is the re-read verified digest only when bytes were decoded', async (t) => {
  const dir = tmpDir(t);
  const sha = writePng(dir, 'hash.png', (ctx) => {
    paper(ctx, W, H);
    ctx.fillStyle = '#1B2A34';
    ctx.fillRect(70, 50, 96, 80);
  });
  const catalog = makeCatalog();
  const goodSet = { photos: [photo('good', 'hash.png', sha)] };
  const good = await scanDetailPhotos({ parts: [] }, goodSet, catalog, { dir });
  assert.equal(good.photos[0].status, 'isolated');
  assert.equal(good.photos[0].sha256, sha);

  const noDir = await scanDetailPhotos({ parts: [] }, goodSet, catalog, {});
  assert.equal(noDir.photos[0].sha256, null);

  const wrongSha = '0'.repeat(64);
  const badSet = { photos: [photo('bad', 'hash.png', wrongSha)] };
  const bad = await scanDetailPhotos({ parts: [] }, badSet, catalog, { dir });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'local-photo-hash-mismatch'));
  assert.equal(bad.photos[0].sha256, null);
  assert.equal(bad.stats.decoded, 0);
});

test('detail-scan: invalid photoSet shape returns a JSON-safe error result', async () => {
  const res = await scanDetailPhotos({}, { photos: null }, {}, { dir: null });
  assert.equal(res.ok, false);
  assert.equal(res.errors[0].code, 'invalid-photo-set');
  assert.deepEqual(res.photos, []);
  assert.equal(JSON.parse(JSON.stringify(res)).ok, false);
});
