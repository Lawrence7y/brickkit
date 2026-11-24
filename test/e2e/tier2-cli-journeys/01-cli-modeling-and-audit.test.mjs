// test/e2e/tier2-cli-journeys/01-cli-modeling-and-audit.test.mjs
// Tier 2 E2E CLI Journey: catalog lookup, builder construction, structural/motion validation,
// studs/snap/candidates inspection, auto-step, BOM, assets inspect, LDraw/viewer/booklet export.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, runBrickkit } from '../helpers/cli.mjs';
import { cleanupAllTempDirs, makeTempDir, writeModel } from '../helpers/fixtures.mjs';
import { assertExitCode, assertJsonSuccess } from '../helpers/assertions.mjs';
import { createBuilder } from '../../../src/core/builder.js';

const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8'));

after(() => {
  cleanupAllTempDirs();
});

test('T2-1: CLI catalog & colors lookup resolves standard, SNOT, and LDraw color metadata', () => {
  const cat2x4 = runBrickkit('catalog', ['2x4', '--pretty']);
  assertJsonSuccess(cat2x4);
  assert.ok(Array.isArray(cat2x4.json.parts) && cat2x4.json.parts.some((p) => (p.partId || p.part) === '3001'));

  const sideStuds = runBrickkit('catalog', ['--has-side-studs']);
  assertJsonSuccess(sideStuds);
  const sideIds = sideStuds.json.parts.map((p) => p.partId || p.part);
  assert.ok(sideIds.includes('87087') || sideIds.includes('4733') || sideIds.includes('11211'));

  const colorsRes = runBrickkit('colors', []);
  assertJsonSuccess(colorsRes);
  assert.ok(colorsRes.json.colors && colorsRes.json.colors['4'], 'LDraw Red (4) must exist in catalog colors');
});

test('T2-2: End-to-end modeling CLI journey (builder -> validate --seam-audit -> studs -> snap -> candidates -> auto-step -> bom)', () => {
  const dir = makeTempDir('t2-modeling-');
  const b = createBuilder({ catalog, meta: { name: 't2-interlocked-tower', front: '+z' } });
  const base1 = b.add('3001', 4, { at: [0, 0, 0], rot: 0, step: 1 });
  const top1 = b.add('3003', 14, { at: [0, 3, 0], rot: 0, step: 2 });
  const top2 = b.add('3003', 14, { at: [2, 3, 0], rot: 0, step: 2 });
  const cap = b.add('3001', 15, { at: [0, 6, 0], rot: 0, step: 3 });
  assert.ok(base1.id && top1.id && top2.id && cap.id);
  b.assert();

  const modelPath = path.join(dir, 'tower.brick.json');
  b.save(modelPath);

  const valRes = runBrickkit('validate', [modelPath, '--seam-audit', '--motion-audit', '--pretty']);
  assertJsonSuccess(valRes);
  assert.deepEqual(valRes.json.errors, []);
  assert.deepEqual(valRes.json.warnings, []);

  const studsRes = runBrickkit('studs', [modelPath, cap.id, '--pretty']);
  assertJsonSuccess(studsRes);
  assert.ok(Array.isArray(studsRes.json.parts?.[0]?.studs) && studsRes.json.parts[0].studs.length >= 8);

  const snapRes = runBrickkit('snap', [
    modelPath, '--parent', cap.id, '--stud', '0', '--part', '3024', '--receptor', '0', '--pretty',
  ]);
  assertJsonSuccess(snapRes);
  assert.ok(Array.isArray(snapRes.json.placement?.at) && snapRes.json.placement.at.length === 3);

  const candRes = runBrickkit('candidates', [modelPath, '--parent', cap.id, '--child', '3023']);
  assertJsonSuccess(candRes);
  assert.ok(Array.isArray(candRes.json.candidates) && candRes.json.candidates.length > 0);

  const stepOut = path.join(dir, 'tower.stepped.brick.json');
  const stepRes = runBrickkit('auto-step', [modelPath, '-o', stepOut, '--force']);
  assertJsonSuccess(stepRes);
  assert.ok(fs.existsSync(stepOut));

  const bomRes = runBrickkit('bom', [modelPath]);
  assertJsonSuccess(bomRes);
  const totalQty = bomRes.json.rows.reduce((s, r) => s + r.qty, 0);
  assert.equal(bomRes.json.total, 4);
  assert.equal(totalQty, 4, 'BOM must account for all 4 bricks without loss');
});

test('T2-3: CLI export-ldraw, export --geom ldraw/param, and assets inspect honor BOM & overrides', () => {
  const dir = makeTempDir('t2-export-');
  const model = {
    meta: { name: 't2-export-model', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '4740', color: 14, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
  const modelPath = writeModel(dir, 'sample.brick.json', model);

  const ldrPath = path.join(dir, 'sample.ldr');
  const ldrRes = runBrickkit('export-ldraw', [modelPath, '-o', ldrPath]);
  assertJsonSuccess(ldrRes);
  const ldrText = fs.readFileSync(ldrPath, 'utf8');
  assert.match(ldrText, /3001\.dat/);
  assert.match(ldrText, /4740\.dat/);

  const ldrawHtml = path.join(dir, 'sample.ldraw.viewer.html');
  const ldrawRes = runBrickkit('export', [modelPath, '-o', ldrawHtml, '--geom', 'ldraw']);
  assertJsonSuccess(ldrawRes);
  assert.equal(ldrawRes.json.noDat, 0);
  assert.match(fs.readFileSync(ldrawHtml, 'utf8'), /window\.__LDRAW_GEOM__=/);

  const paramHtml = path.join(dir, 'sample.param.viewer.html');
  const paramRes = runBrickkit('export', [modelPath, '-o', paramHtml, '--geom', 'param']);
  assertJsonSuccess(paramRes);
  assert.match(fs.readFileSync(paramHtml, 'utf8'), /window\.__GEOM_PARAM__=true/);

  const assetRes = runBrickkit('assets', ['inspect', '4740', '--expand']);
  assertJsonSuccess(assetRes);
  assert.equal(assetRes.json.partId, '4740');
  assert.equal(assetRes.json.collision.state, 'measured');
  assert.ok(assetRes.json.collision.boxCount >= 1);
  assert.ok(assetRes.json.connectorCount > 0);
});

test('T2-4: CLI booklet generates multi-step vector PDF output', () => {
  const dir = makeTempDir('t2-booklet-');
  const model = {
    meta: { name: 't2-booklet-model', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 14, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
  const modelPath = writeModel(dir, 'booklet-src.brick.json', model);
  const pdfPath = path.join(dir, 'out.booklet.pdf');

  const res = runBrickkit('booklet', [modelPath, '-o', pdfPath, '--geom', 'param']);
  assertExitCode(res, 0);
  assert.ok(res.json?.ok === true && res.json.pages >= 1);
  assert.ok(fs.existsSync(pdfPath));
  const head = fs.readFileSync(pdfPath).subarray(0, 5).toString('ascii');
  assert.equal(head, '%PDF-', 'Booklet output must start with PDF header');
});
