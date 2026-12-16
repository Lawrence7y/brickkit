import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { mergeCatalogParts } from '../src/core/core.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-part-locations/1';
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-localize-parts-'));
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
const validRect = (r) => Array.isArray(r) && r.length === 4 && r.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1)
  && r[2] > 0 && r[3] > 0;

async function png(width, height, pixel) {
  const raw = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const rgb = pixel(x, y);
      raw[p] = rgb[0]; raw[p + 1] = rgb[1]; raw[p + 2] = rgb[2]; raw[p + 3] = 255;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

const photoPng = (w, h, tone) => png(w, h, (x, y) => (
  x > w * 0.2 && x < w * 0.75 && y > h * 0.2 && y < h * 0.8 ? tone : [245, 245, 245]
));
const maskPng = (w, h) => png(w, h, (x, y) => (
  x >= Math.floor(w * 0.25) && x < Math.ceil(w * 0.7)
    && y >= Math.floor(h * 0.25) && y < Math.ceil(h * 0.75) ? [255, 255, 255] : [0, 0, 0]
));

function moduleFixture(overrides = {}) {
  const calls = { register: [], locate: [], fuse: null };
  const pipeline = {
    registerViews(model, catalog, frames) {
      calls.register.push(frames);
      if (overrides.registerViews) return overrides.registerViews(model, catalog, frames);
      return {
        ok: true, errors: [], warnings: [],
        stats: {
          totalFrames: frames.length, registered: frames.length, uncertain: 0,
          exteriorFrames: frames.length, independentExteriorFrames: frames.length,
          duplicateFrames: 0, commonYawDelta: 3.5, commonYawApplied: false,
          commonYawReason: 'declared-pose-default', commonYawGain: 0,
          commonYawAmbiguous: false, commonYawConflict: false,
          meanIoU: 0.75, meanInitialIoU: 0.7,
        },
        views: frames.map((f, i) => ({
          photoId: f.photoId, sha256: f.sha256, kind: f.kind, w: f.w, h: f.h,
          status: 'registered', reasons: [],
          pose: { az: f.az, el: f.el, roll: f.roll },
          iou: 0.8 - i * 0.1, initialIoU: 0.6,
          transform: { scale: 1 + i * 0.01, dx: 1, dy: 2, roll: 0 },
          owners: new Int32Array(f.w * f.h), ids: ['p1', 'p2'],
        })),
      };
    },
    locateVisibleParts(model, catalog, frame, registration) {
      calls.locate.push({ photoId: frame.photoId, sha256: frame.sha256, frameKeys: Object.keys(frame), registration });
      if (overrides.locateVisibleParts) return overrides.locateVisibleParts(model, catalog, frame, registration);
      const nullPatch = frame.photoId === 'view_b';
      return {
        ok: true, errors: [], warnings: [], stats: {},
        observations: [{
          partId: 'p1', photoId: frame.photoId, sha256: frame.sha256,
          pose: registration.pose,
          rectNorm: [0.25, 0.25, 0.45, 0.5],
          sampleRectNorm: nullPatch ? null : [0.3, 0.3, 0.2, 0.2],
          ownerPixels: 120, samplePixels: nullPatch ? 0 : 40,
          coverage: 0.75, colorVerdict: 'consistent',
          observedHex: nullPatch ? null : '#A0B1C2', deltaE: nullPatch ? null : 3.2,
          reasons: ['可见且唯一归属'], identityAccepted: false,
        }],
      };
    },
    fusePartLocations(model, views) {
      calls.fuse = views;
      if (overrides.fusePartLocations) return overrides.fusePartLocations(model, views);
      assert.ok(Array.isArray(views) && views.length === 2, 'C 必须收到每个输入帧恰好一行');
      assert.ok(views.every((v) => Array.isArray(v.observations) && !('owners' in v) && !('ids' in v)));
      const observations = views.flatMap((v) => v.observations);
      return {
        ok: true, errors: [], warnings: [],
        stats: { registered: 999, observations: 999, fusionOnly: observations.length },
        parts: [{
          partId: 'p1', part: '3001', at: [0, 0, 0], rot: 0, up: '+y',
          status: 'multi-view', colorVerdict: 'consistent',
          independentViews: observations.length,
          observations, identityAccepted: false,
        }],
        actions: [{ code: 'retake', msg: '建议补拍右后侧视角。', partId: 'p1', photoIds: observations.map((o) => o.photoId), priority: 2 }],
      };
    },
  };
  return { pipeline, calls };
}

async function makeFixture(tmp, { mutatePhoto = false, mutateMask = false, traversal = false, badMaskHash = false } = {}) {
  const photos = path.join(tmp, 'photos');
  const masks = path.join(tmp, 'masks');
  fs.mkdirSync(photos, { recursive: true });
  fs.mkdirSync(masks, { recursive: true });

  const w = 96, h = 64;
  const bytesA = await photoPng(w, h, [60, 90, 180]);
  const bytesB = await photoPng(w, h, [180, 60, 60]);
  const maskA = await maskPng(w, h);
  const maskB = await maskPng(w, h);
  fs.writeFileSync(path.join(tmp, 'outside.png'), bytesA);

  fs.writeFileSync(path.join(photos, 'a.png'), mutatePhoto ? await photoPng(w, h, [1, 2, 3]) : bytesA);
  fs.writeFileSync(path.join(photos, 'b.png'), bytesB);
  fs.writeFileSync(path.join(masks, 'a.png'), mutateMask ? await maskPng(w, h) : maskA);
  fs.writeFileSync(path.join(masks, 'b.png'), maskB);

  const maskRef = (name, bytes) => ({
    file: path.join(masks, name),
    photoSha256: sha256Hex(name === 'a.png' ? bytesA : bytesB),
    sha256: badMaskHash && name === 'a.png' ? '0'.repeat(64) : sha256Hex(bytes),
    method: 'synthetic polygon', reviewed: true,
  });

  const model = {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'localize-fixture', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3002', color: 5, at: [2, 0, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
  const catalog = { parts: { 3001: { size: [32, 32, 16], h: 16 }, 3002: { size: [64, 32, 16], h: 16 } }, colors: [] };
  const photoSet = {
    format: 'brickbuild-photos', version: '0.2', model: 'model.brick.json',
    photos: [
      {
        id: 'view_a', file: traversal ? '../outside.png' : 'a.png', kind: 'exterior',
        azimuth: 0, elevation: 12, width: w, height: h,
        sha256: sha256Hex(bytesA), foregroundMask: maskRef('a.png', maskA),
      },
      { id: 'detail_a', file: 'a.png', kind: 'detail', sha256: sha256Hex(bytesA), partIds: ['p1'] },
      {
        id: 'view_a_dup', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 12,
        width: w, height: h, sha256: sha256Hex(bytesA), foregroundMask: maskRef('a.png', maskA),
      },
      {
        id: 'view_b', file: 'b.png', kind: 'exterior',
        azimuth: 90, elevation: 8, roll: 0, width: w, height: h,
        sha256: sha256Hex(bytesB), foregroundMask: maskRef('b.png', maskB),
      },
    ],
  };
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, photoSet);
  return { photos, masks, model, catalog, photoSet, modelFile, photosFile };
}

async function makeRealFixture(tmp) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
  const ext = read('catalog/parts-ldraw.json').parts;
  const curated = read('catalog/parts.json').parts;
  const catalog = {
    parts: mergeCatalogParts(ext, curated),
    colors: read('catalog/colors.json').colors,
    curated, ext,
  };
  const model = {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'synthetic-silhouette', front: '+z' },
    parts: [
      { id: 's1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 's2', part: '3001', color: 4, at: [0, 0, 4], rot: 0, up: '+y', step: 2 },
    ],
  };
  const photos = path.join(tmp, 'photos');
  const masks = path.join(tmp, 'masks');
  fs.mkdirSync(photos, { recursive: true });
  fs.mkdirSync(masks, { recursive: true });
  const size = 224;
  const manifest = [];
  for (const [id, az, tone] of [['syn_a', 0, [196, 32, 32]], ['syn_b', 180, [32, 96, 196]]]) {
    const raster = projectVisibleOwners(model, catalog, { az, el: 0, w: size, h: size, pad: 0.08 });
    assert.ok(raster.ids.length > 0, '合成剪影必须包含真实模型实例');
    const rawPhoto = Buffer.alloc(size * size * 4);
    const rawMask = Buffer.alloc(size * size * 4);
    for (let i = 0; i < raster.mask.length; i += 1) {
      const on = raster.mask[i] === 1;
      const rgb = on ? tone : [245, 245, 245];
      rawPhoto[i * 4] = rgb[0]; rawPhoto[i * 4 + 1] = rgb[1]; rawPhoto[i * 4 + 2] = rgb[2]; rawPhoto[i * 4 + 3] = 255;
      const mv = on ? 255 : 0;
      rawMask[i * 4] = mv; rawMask[i * 4 + 1] = mv; rawMask[i * 4 + 2] = mv; rawMask[i * 4 + 3] = 255;
    }
    const photoBuf = await sharp(rawPhoto, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    const maskBuf = await sharp(rawMask, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
    fs.writeFileSync(path.join(photos, `${id}.png`), photoBuf);
    fs.writeFileSync(path.join(masks, `${id}.png`), maskBuf);
    manifest.push({
      id, file: `${id}.png`, kind: 'exterior', azimuth: az, elevation: 0,
      width: size, height: size, sha256: sha256Hex(photoBuf),
      foregroundMask: {
        file: path.join(masks, `${id}.png`), photoSha256: sha256Hex(photoBuf),
        sha256: sha256Hex(maskBuf), method: 'synthetic projection', reviewed: true,
      },
    });
  }
  const modelFile = path.join(tmp, 'model.brick.json');
  const photosFile = path.join(tmp, 'photos.json');
  writeJson(modelFile, model);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });
  return { photos, masks, model, catalog, modelFile, photosFile };
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 90000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  let json = null;
  try { json = JSON.parse((res.stdout || '').trim()); } catch { json = null; }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function runCliPiped(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => {
      let json = null;
      try { json = JSON.parse(stdout.trim()); } catch { json = null; }
      resolve({ status, stdout, stderr, json });
    });
  });
}

test('localize-parts 用法、帮助和用户可见限制', () => {
  const root = runCli(['--help']);
  assert.equal(root.status, 0);
  assert.match(root.stdout, /localize-parts/);
  assert.match(root.stdout, /--mask-dir/);
  const help = runCli(['localize-parts', '--help', '--pretty']);
  assert.equal(help.status, 0);
  assert.equal(help.json?.ok, true);
  assert.equal(help.json?.output?.format, FORMAT);
  assert.match(help.json?.usage, /--parts-dir/);
  assert.ok(help.json.limitations.some((s) => s.includes('视角登记')));
  assert.ok(!JSON.stringify(help.json).includes('A/B/C'));
  assert.ok(!JSON.stringify(help.json).includes('pipeline-pending'));

  const cases = [
    ['localize-parts'],
    ['localize-parts', 'x.json'],
    ['localize-parts', 'x.json', '--photos', 'p.json'],
    ['localize-parts', 'x.json', '--photos', 'p.json', '--dir'],
    ['localize-parts', 'x.json', '--photos', 'p.json', '--dir', 'd', '--mask-dir'],
    ['localize-parts', 'x.json', '--photos', 'p.json', '--dir', 'd', '--unknown-flag'],
  ];
  for (const args of cases) {
    const res = runCli(args);
    assert.equal(res.status, 2, args.join(' '));
    assert.equal(res.json?.ok, false);
  }
});

test('两视角真实合成图：帧准备、单次串接、C 逐帧输入与紧凑报告', async () => {
  const { pipeline, calls } = moduleFixture();
  const { localizeParts } = await import('../src/core/photos/localize-parts.js');
  const tmp = mkTmp();
  try {
    const fx = await makeFixture(tmp);
    const before = { model: JSON.stringify(fx.model), photos: JSON.stringify(fx.photoSet), catalog: JSON.stringify(fx.catalog) };
    const report = await localizeParts(fx.model, fx.photoSet, fx.catalog, { dir: fx.photos, maskDir: fx.masks, pipeline });
    assert.equal(report.format, FORMAT);
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(calls.register.length, 1);
    assert.equal(calls.register[0].length, 2);
    assert.equal(calls.locate.length, 2);
    assert.deepEqual(calls.locate.map((c) => c.photoId), ['view_a', 'view_b']);
    assert.ok(calls.locate.every((c) => c.registration.owners instanceof Int32Array && Array.isArray(c.registration.ids)));
    assert.equal(calls.fuse.length, 2, 'C 入参必须每帧一行，不是观察交错列表');
    assert.ok(calls.fuse.every((v) => Array.isArray(v.observations) && v.observations.length === 1));
    assert.ok(calls.fuse.every((v) => !('owners' in v) && !('ids' in v)));
    assert.deepEqual(calls.fuse.map((v) => v.photoId), ['view_a', 'view_b']);

    assert.equal(report.views.length, 2);
    assert.deepEqual(report.views.map((v) => v.observationCount), [1, 1]);
    assert.ok(report.views.every((v) => !('owners' in v) && !('ids' in v) && !('rectNorm' in v)));
    assert.equal(report.parts.length, 1);
    assert.equal(report.parts[0].observations.length, 2);
    const flattened = report.parts.flatMap((p) => p.observations);
    assert.ok(flattened.some((o) => 'sampleRectNorm' in o && o.sampleRectNorm === null && o.observedHex === null && o.deltaE === null));
    assert.ok(flattened.every((o) => validRect(o.rectNorm) && o.identityAccepted === false));
    assert.equal(report.actions[0].msg, '建议补拍右后侧视角。');
    assert.equal(report.stats.registered, 2, 'C 的统计字段不能覆盖 D 的计数');
    assert.equal(report.stats.observations, 2);
    assert.equal(report.stats.parts, 1);
    assert.equal(report.stats.registration.commonYawDelta, 3.5);
    assert.equal(report.stats.registration.commonYawReason, 'declared-pose-default');
    assert.equal(report.stats.fusion.fusionOnly, 2);

    const skippedCodes = report.skipped.map((s) => s.code);
    assert.ok(skippedCodes.includes('unsupported-kind'));
    assert.ok(skippedCodes.includes('duplicate-sha256'));
    assert.equal(report.skipped.length, 2);
    const text = JSON.stringify(report);
    assert.ok(!text.includes(tmp));
    assert.ok(!text.includes('"owners"') && !text.includes('"rgba"'));
    assert.equal(JSON.stringify(fx.model), before.model);
    assert.equal(JSON.stringify(fx.photoSet), before.photos);
    assert.equal(JSON.stringify(fx.catalog), before.catalog);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('帧校验失败：照片/掩膜哈希改动被拒绝且不进入后续组件', async () => {
  const { localizeParts } = await import('../src/core/photos/localize-parts.js');
  const cases = [
    { name: 'photo', opts: { mutatePhoto: true }, code: 'photo-hash-mismatch' },
    { name: 'mask', opts: { mutateMask: true, badMaskHash: true }, code: 'mask-binding-mismatch' },
  ];
  for (const item of cases) {
    const tmp = mkTmp();
    try {
      const fx = await makeFixture(tmp, item.opts);
      const { pipeline, calls } = moduleFixture();
      const report = await localizeParts(fx.model, fx.photoSet, fx.catalog, { dir: fx.photos, maskDir: fx.masks, pipeline });
      assert.equal(report.ok, false, item.name);
      assert.ok(report.skipped.some((s) => s.code === item.code), JSON.stringify(report.skipped));
      assert.ok(report.errors.some((e) => e.code === 'input-integrity-failed'));
      assert.equal(calls.register.length, 0);
      assert.equal(calls.locate.length, 0);
      assert.equal(calls.fuse, null);
      assert.ok(!JSON.stringify(report).includes(tmp));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('路径穿越与越界掩膜声明均被拒绝', async () => {
  const { pipeline, calls } = moduleFixture();
  const { localizeParts } = await import('../src/core/photos/localize-parts.js');
  const tmp = mkTmp();
  try {
    const fx = await makeFixture(tmp, { traversal: true });
    const report = await localizeParts(fx.model, fx.photoSet, fx.catalog, { dir: fx.photos, maskDir: fx.masks, pipeline });
    assert.equal(report.ok, false);
    assert.ok(report.skipped.some((s) => s.code === 'photo-path-escape' && s.photoId === 'view_a'));
    const escaped = structuredClone(fx.photoSet);
    escaped.photos[0].file = 'a.png';
    escaped.photos[0].foregroundMask.file = path.join(tmp, 'outside.png');
    const report2 = await localizeParts(fx.model, escaped, fx.catalog, { dir: fx.photos, maskDir: fx.masks, pipeline });
    assert.ok(report2.skipped.some((s) => s.code === 'mask-path-escape' && s.photoId === 'view_a'));
    assert.equal(calls.register.length, 0);
    assert.ok(!JSON.stringify(report2).includes(tmp));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('阶段 ok:false、重复/缺失登记行、观察 SHA 错配与融合输出异常都不能成功', async () => {
  const { localizeParts } = await import('../src/core/photos/localize-parts.js');
  const variants = {
    'registration-stage': {
      overrides: { registerViews: (m, c, frames) => ({
        ok: false, errors: [], warnings: [], stats: {},
        views: frames.map((f) => ({ photoId: f.photoId, sha256: f.sha256, kind: f.kind, w: f.w, h: f.h, status: 'registered', reasons: [], pose: { az: f.az, el: f.el, roll: f.roll }, iou: 0.8, initialIoU: 0.7, transform: null, owners: new Int32Array(f.w * f.h), ids: ['p1'] })),
      }) },
      code: 'registration-stage-failed',
    },
    'locate-stage': {
      overrides: { locateVisibleParts: (m, c, frame) => ({ ok: false, errors: [], warnings: [], stats: {}, observations: [] }) },
      code: 'locate-stage-failed',
    },
    'fuse-stage': {
      overrides: { fusePartLocations: () => ({ ok: false, errors: [], warnings: [], stats: {}, parts: [], actions: [] }) },
      code: 'fuse-stage-failed',
    },
    'fuse-malformed': {
      overrides: { fusePartLocations: () => ({ ok: true, errors: [], warnings: [], stats: {}, parts: null, actions: [] }) },
      code: 'fuse-malformed',
    },
    'observation-sha': {
      overrides: { locateVisibleParts: (m, c, frame, reg) => ({
        ok: true, errors: [], warnings: [], stats: {},
        observations: [{ partId: 'p1', photoId: frame.photoId, sha256: '0'.repeat(64), pose: reg.pose, rectNorm: [0.2, 0.2, 0.4, 0.4], sampleRectNorm: null }],
      }) },
      code: 'observation-sha-mismatch',
    },
    'duplicate-row': {
      overrides: { registerViews: (m, c, frames) => ({
        ok: true, errors: [], warnings: [], stats: {},
        views: [frames[0], frames[0]].map((f) => ({ photoId: f.photoId, sha256: f.sha256, kind: f.kind, w: f.w, h: f.h, status: 'registered', reasons: [], pose: { az: f.az, el: f.el, roll: f.roll }, iou: 0.8, initialIoU: 0.7, transform: null, owners: new Int32Array(f.w * f.h), ids: ['p1'] })),
      }) },
      code: 'registration-duplicate-row',
    },
    'missing-row': {
      overrides: { registerViews: (m, c, frames) => ({
        ok: true, errors: [], warnings: [], stats: {},
        views: frames.slice(0, 1).map((f) => ({ photoId: f.photoId, sha256: f.sha256, kind: f.kind, w: f.w, h: f.h, status: 'registered', reasons: [], pose: { az: f.az, el: f.el, roll: f.roll }, iou: 0.8, initialIoU: 0.7, transform: null, owners: new Int32Array(f.w * f.h), ids: ['p1'] })),
      }) },
      code: 'registration-missing-row',
    },
  };
  for (const [name, variant] of Object.entries(variants)) {
    const tmp = mkTmp();
    try {
      const fx = await makeFixture(tmp);
      const { pipeline, calls } = moduleFixture(variant.overrides);
      const report = await localizeParts(fx.model, fx.photoSet, fx.catalog, { dir: fx.photos, maskDir: fx.masks, pipeline });
      assert.equal(report.ok, false, `${name}: ${JSON.stringify(report.errors)}`);
      assert.ok(report.errors.some((e) => e.code === variant.code), `${name}: ${JSON.stringify(report.errors)}`);
      if (name === 'duplicate-row' || name === 'missing-row') assert.equal(calls.locate.length, 0);
      if (name === 'observation-sha') assert.equal(report.stats.observations, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('真实合成剪影经管道完成端到端定位：登记成功、实例非空、矩形合法且无缓冲', async () => {
  const tmp = mkTmp();
  try {
    const fx = await makeRealFixture(tmp);
    const args = [
      'localize-parts', fx.modelFile, '--photos', fx.photosFile,
      '--dir', fx.photos, '--mask-dir', fx.masks, '--pretty',
    ];
    const piped = await runCliPiped(args);
    assert.ok(piped.json, piped.stdout || piped.stderr);
    assert.equal(piped.status, 0, piped.stdout || piped.stderr);
    assert.equal(piped.json.ok, true);
    assert.equal(piped.json.format, FORMAT);
    assert.ok(piped.json.views.filter((v) => v.status === 'registered').length >= 1);
    const observations = piped.json.parts.flatMap((p) => p.observations || []);
    assert.ok(observations.length > 0, '必须至少有一个匹配实例的非空观察');
    assert.ok(observations.some((o) => typeof o.partId === 'string' && o.partId.trim()));
    assert.ok(observations.every((o) => validRect(o.rectNorm)));
    assert.ok(observations.every((o) => o.sampleRectNorm === null || validRect(o.sampleRectNorm)));
    assert.ok(observations.every((o) => o.identityAccepted === false));
    assert.ok(piped.json.stats.registration.commonYawDelta !== undefined);
    const text = piped.stdout;
    assert.ok(!text.includes(tmp));
    assert.ok(!text.includes('"owners"') && !text.includes('"rgba"') && !text.includes('Int32Array'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
