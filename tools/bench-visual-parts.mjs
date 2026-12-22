/**
 * Phase 50E — independent synthetic end-to-end control benchmark for
 * multi-view visual part recognition.
 *
 * Only this file and `test/phase50-bench.test.mjs` are added by this task.
 * Fixtures are built with the production `createBuilder` + merged catalog and
 * validated with `recompute` + `validate(..., STRICT_OPTS)` for both hidden
 * truth and baseline models.  Multi-view PNGs and binary masks are rendered
 * synthetically inside a fresh `os.tmpdir()` directory with dual SHA-256
 * bindings and removed in a `finally` block.
 *
 * Real integration:
 *   - C CLI:    `node tools/review-visual-parts.mjs --model M --photos P --dir DIR --mask-dir DIR --max-trials N`
 *   - D module: `tools/score-visual-parts.mjs` exporting `scoreVisualParts({ truth, baseline, proposed })`
 *
 * Zero ground truth, candidate part numbers, target hints, or filename answers
 * are passed to the inference CLI.  When C or D is absent, no fake output or
 * score is fabricated: fixtures and controls are still built and verified, and
 * the report marks `available: false`, `status: "pending-integration"`, listing
 * every pending retest.
 *
 * Synthetic disclaimer: rendered views are flat-colored LDraw fine-triangle
 * projections, NOT real photography, and never read any holdout or real
 * inventory.  Do not treat synthetic metrics as real-world accuracy.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate, recompute } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { createBaselineProjectionFrame } from '../src/core/repair/visibility.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { REGISTER_PAD } from '../src/core/photos/register-views.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVIEW_CLI = path.join(ROOT, 'tools/review-visual-parts.mjs');
const SCORE_MODULE = path.join(ROOT, 'tools/score-visual-parts.mjs');
const GENERATOR = 'phase50-visual-parts-bench/1';
const SYNTHETIC_METHOD = 'synthetic truth-model LDraw fine-triangle projection with catalog RGB (not real photography)';
const PHOTO_BG_RGB = Object.freeze([245, 245, 245]);
const TIE_FALLBACK_RGB = Object.freeze([128, 128, 128]);

/** Production working grid size (FRAME_LONG_EDGE) so masks are not upscaled. */
const SIZE = 224;
export const DEFAULT_MAX_TRIALS = 24;

/** Strictly neutral filenames; no part numbers, color names, or answer hints. */
const VIEWS = Object.freeze([
  Object.freeze({ id: 'v01', az: 0, el: 20 }),
  Object.freeze({ id: 'v02', az: 90, el: 20 }),
  Object.freeze({ id: 'v03', az: 180, el: 20 }),
  Object.freeze({ id: 'v04', az: 270, el: 20 }),
  Object.freeze({ id: 'v05', az: 0, el: 45 }),
  Object.freeze({ id: 'v06', az: 90, el: 45 }),
  Object.freeze({ id: 'v07', az: 180, el: 45 }),
  Object.freeze({ id: 'v08', az: 270, el: 45 }),
]);

/**
 * Six control scenarios on an asymmetric 4x8 plate (`3035`):
 *   deck (3035, blue 1) + railW (3003, white 15, stud 0) + railS (3003, white 15, stud 2)
 *   + anchor/target instances at stud 12 and stud 24.
 */
const SCENARIOS = Object.freeze({
  wrongPart: Object.freeze({
    id: 'wrongPart',
    kind: 'wrong-part',
    label: '错件',
    baseline: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'slotB', part: '3023', color: 14, stud: 24 }),
    ]),
    truth: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'slotB', part: '3004', color: 14, stud: 24 }),
    ]),
  }),
  wrongColor: Object.freeze({
    id: 'wrongColor',
    kind: 'wrong-color',
    label: '错色',
    baseline: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'slotB', part: '3004', color: 2, stud: 24 }),
    ]),
    truth: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'slotB', part: '3004', color: 14, stud: 24 }),
    ]),
  }),
  duplicateInstances: Object.freeze({
    id: 'duplicateInstances',
    kind: 'duplicate-instances',
    label: '重复实例',
    baseline: Object.freeze([
      Object.freeze({ id: 'dupA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'dupB', part: '3004', color: 2, stud: 24 }),
    ]),
    truth: Object.freeze([
      Object.freeze({ id: 'dupA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'dupB', part: '3004', color: 14, stud: 24 }),
    ]),
  }),
  missingPart: Object.freeze({
    id: 'missingPart',
    kind: 'missing-part',
    label: '漏件',
    baseline: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
    ]),
    truth: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'slotB', part: '3004', color: 14, stud: 24 }),
    ]),
  }),
  extraPart: Object.freeze({
    id: 'extraPart',
    kind: 'extra-part',
    label: '多件',
    baseline: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'slotB', part: '3004', color: 14, stud: 24 }),
    ]),
    truth: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
    ]),
  }),
  noChange: Object.freeze({
    id: 'noChange',
    kind: 'no-change',
    label: '无变化对照',
    baseline: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'slotB', part: '3004', color: 14, stud: 24 }),
    ]),
    truth: Object.freeze([
      Object.freeze({ id: 'postA', part: '3004', color: 4, stud: 12 }),
      Object.freeze({ id: 'slotB', part: '3004', color: 14, stud: 24 }),
    ]),
  }),
});

export const SCENARIO_IDS = Object.freeze(Object.keys(SCENARIOS).sort());

const SUITES = Object.freeze({
  full: SCENARIO_IDS,
  quick: Object.freeze(['noChange', 'wrongColor', 'wrongPart']),
});

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = Object.freeze({
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
});

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort(byString).map((k) => [k, canonical(value[k])]));
  }
  return value;
}

const stableJson = (value) => JSON.stringify(canonical(value));

function compactText(value, max = 240) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function hexToRgb(hex) {
  if (typeof hex !== 'string') return null;
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const n = Number.parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function colorRgb(colorCode) {
  const entry = catalog.colors[String(colorCode)];
  const rgb = entry ? hexToRgb(entry.hex) : null;
  if (!rgb) throw new Error(`benchmark fixture: unknown LDraw color ${colorCode}`);
  return rgb;
}

function buildModel(adds) {
  const b = createBuilder({ catalog, meta: { name: 'phase50-visual-parts-bench', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 15, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 15, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  for (const spec of adds) {
    b.add(spec.part, spec.color, {
      id: spec.id,
      on: spec.on ?? 'deck',
      stud: spec.stud,
      step: spec.step ?? 2,
    });
  }
  const model = b.model();
  recompute(model, catalog);
  const check = validate(model, catalog, STRICT_OPTS);
  if (!check || check.ok !== true || (Array.isArray(check.errors) && check.errors.length > 0)) {
    throw new Error(`benchmark fixture is not strict-valid: ${stableJson(check?.errors || [])}`);
  }
  return { model, check };
}

/** Build and strictly validate both baseline and hidden truth models for a scenario. */
export function buildFixtureModels(scenarioId) {
  const scenario = SCENARIOS[scenarioId];
  if (!scenario) throw new Error(`unknown scenario: ${scenarioId}`);
  const baselineBuilt = buildModel(scenario.baseline);
  const truthBuilt = buildModel(scenario.truth);
  return {
    scenario,
    baseline: baselineBuilt.model,
    baselineCheck: baselineBuilt.check,
    truth: truthBuilt.model,
    truthCheck: truthBuilt.check,
  };
}

function partListOf(model) {
  return model.parts
    .map((p) => canonical({ partNo: String(p.part), color: Number(p.color) }))
    .sort((a, b) => (a.partNo !== b.partNo ? byString(a.partNo, b.partNo) : a.color - b.color));
}

function multisetCounts(items, keyFn) {
  const m = new Map();
  for (const item of items) {
    const k = keyFn(item);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

function multisetDelta(truthItems, baselineItems) {
  const tPart = multisetCounts(truthItems, (x) => x.partNo);
  const bPart = multisetCounts(baselineItems, (x) => x.partNo);
  let missingParts = 0;
  let extraParts = 0;
  for (const k of new Set([...tPart.keys(), ...bPart.keys()])) {
    const t = tPart.get(k) || 0;
    const b = bPart.get(k) || 0;
    if (t > b) missingParts += t - b;
    if (b > t) extraParts += b - t;
  }
  const tExact = multisetCounts(truthItems, (x) => `${x.partNo}@${x.color}`);
  const bExact = multisetCounts(baselineItems, (x) => `${x.partNo}@${x.color}`);
  let exactMatches = 0;
  for (const k of new Set([...tExact.keys(), ...bExact.keys()])) {
    exactMatches += Math.min(tExact.get(k) || 0, bExact.get(k) || 0);
  }
  return canonical({
    truthCount: truthItems.length,
    baselineCount: baselineItems.length,
    missingParts,
    extraParts,
    exactPartColorDiffCount: truthItems.length + baselineItems.length - 2 * exactMatches,
  });
}

function truthFineItems(truth) {
  const provider = createFineGeometryProvider(catalog);
  const items = [];
  const colorById = new Map();
  for (const p of truth.parts) {
    const def = catalog.parts[p.part];
    if (!def || def.occupies === false) continue;
    const wt = provider.worldTrianglesFor(p);
    if (!wt || !wt.triangles) {
      throw new Error(`truth part ${p.id}/${p.part} has no real LDraw fine geometry`);
    }
    items.push({ id: p.id, triangles: wt.triangles });
    colorById.set(p.id, colorRgb(p.color));
  }
  return { items, colorById };
}

async function renderSyntheticView(baseline, truthFine, view) {
  const frame = createBaselineProjectionFrame(baseline, catalog, {
    az: view.az, el: view.el, w: SIZE, h: SIZE, pad: REGISTER_PAD,
  });
  const raster = rasterizeFineView(truthFine.items, frame, { allowExpand: true });
  if (!raster || raster.degenerate === true || raster.rasterBoundsExceeded === true) {
    throw new Error(`synthetic view ${view.id} failed or exceeded fixed baseline frame`);
  }
  const rawPhoto = Buffer.alloc(SIZE * SIZE * 4);
  const rawMask = Buffer.alloc(SIZE * SIZE * 4);
  let fgPixels = 0;
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const lx = x - raster.offX;
      const ly = y - raster.offY;
      const outIdx = (y * SIZE + x) * 4;
      let on = false;
      let rgb = PHOTO_BG_RGB;
      if (lx >= 0 && lx < raster.rw && ly >= 0 && ly < raster.rh) {
        const rIdx = ly * raster.rw + lx;
        if (raster.mask[rIdx]) {
          on = true;
          fgPixels += 1;
          const owner = raster.owners[rIdx];
          if (owner >= 0) {
            const ownerId = raster.ids[owner];
            rgb = truthFine.colorById.get(ownerId) || TIE_FALLBACK_RGB;
          } else {
            rgb = TIE_FALLBACK_RGB;
          }
        }
      }
      rawPhoto[outIdx] = rgb[0];
      rawPhoto[outIdx + 1] = rgb[1];
      rawPhoto[outIdx + 2] = rgb[2];
      rawPhoto[outIdx + 3] = 255;
      const mv = on ? 255 : 0;
      rawMask[outIdx] = mv;
      rawMask[outIdx + 1] = mv;
      rawMask[outIdx + 2] = mv;
      rawMask[outIdx + 3] = 255;
    }
  }
  if (fgPixels <= 0 || fgPixels >= SIZE * SIZE) {
    throw new Error(`synthetic view ${view.id} foreground is empty or full-frame`);
  }
  const photo = await sharp(rawPhoto, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  const mask = await sharp(rawMask, { raw: { width: SIZE, height: SIZE, channels: 4 } }).png().toBuffer();
  return { photo, mask, fgPixels };
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function walkFiles(dir) {
  const rows = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => byString(a.name, b.name))) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        rows.push(`${rel}/`);
        walk(full);
      } else {
        rows.push(`${rel}@${sha256Hex(fs.readFileSync(full))}`);
      }
    }
  };
  walk(dir);
  return rows.sort(byString);
}

const directoryDigest = (dir) => sha256Hex(Buffer.from(walkFiles(dir).join('\n'), 'utf8'));

async function writeFixture(root, baseline, truth) {
  const truthFine = truthFineItems(truth);
  const photosDir = path.join(root, 'photos');
  const masksDir = path.join(root, 'masks');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });

  const manifest = [];
  const fgPixelsByView = [];
  for (const view of VIEWS) {
    const rendered = await renderSyntheticView(baseline, truthFine, view);
    fgPixelsByView.push(rendered.fgPixels);
    const fileName = `${view.id}.png`;
    const photoPath = path.join(photosDir, fileName);
    const maskPath = path.join(masksDir, fileName);
    fs.writeFileSync(photoPath, rendered.photo);
    fs.writeFileSync(maskPath, rendered.mask);
    const photoSha = sha256Hex(rendered.photo);
    const maskSha = sha256Hex(rendered.mask);
    manifest.push({
      id: view.id,
      file: fileName,
      kind: 'exterior',
      azimuth: view.az,
      elevation: view.el,
      width: SIZE,
      height: SIZE,
      sha256: photoSha,
      foregroundMask: {
        file: maskPath,
        photoSha256: photoSha,
        sha256: maskSha,
        method: SYNTHETIC_METHOD,
        reviewed: true,
        note: 'synthetic; not real photography',
      },
    });
  }

  const modelFile = path.join(root, 'model.brick.json');
  const photosFile = path.join(root, 'photos.json');
  writeJson(modelFile, baseline);
  writeJson(photosFile, { format: 'brickbuild-photos', version: '0.2', photos: manifest });

  // Independently re-read bytes from disk and verify dual SHA-256 bindings.
  let bindingOk = true;
  const shaBindings = manifest.map((entry) => {
    const actualPhoto = sha256Hex(fs.readFileSync(path.join(photosDir, entry.file)));
    const actualMask = sha256Hex(fs.readFileSync(entry.foregroundMask.file));
    const ok = actualPhoto === entry.sha256
      && actualMask === entry.foregroundMask.sha256
      && entry.foregroundMask.photoSha256 === actualPhoto;
    if (!ok) bindingOk = false;
    return canonical({
      id: entry.id,
      photoShaMatchesFile: actualPhoto === entry.sha256,
      maskShaMatchesFile: actualMask === entry.foregroundMask.sha256,
      maskPhotoShaMatchesPhoto: entry.foregroundMask.photoSha256 === actualPhoto,
      ok,
    });
  });

  return {
    modelFile,
    photosFile,
    photosDir,
    masksDir,
    manifest,
    photosSummary: canonical({
      count: manifest.length,
      size: [SIZE, SIZE],
      views: VIEWS.map((v) => canonical({ id: v.id, az: v.az, el: v.el })),
      foregroundPixels: fgPixelsByView,
      bindingOk,
      shaBindings,
      filenamesNeutral: manifest.every((m) => /^v\d{2}\.png$/.test(m.file)),
      projection: 'truth hidden model LDraw fine triangles inside baseline fixed projection frame',
      appearance: 'flat LDraw catalog RGB per visible owner pixel (synthetic; not real photography)',
    }),
  };
}

function validatePartArray(arr) {
  if (!Array.isArray(arr)) return false;
  return arr.every((row) => isRecord(row)
    && typeof row.partNo === 'string' && row.partNo.length > 0
    && Number.isInteger(row.color));
}

function runReviewCli(fixture, maxTrials) {
  // Strictly no truth, candidate part numbers, target hints, or filename answers.
  const args = [
    REVIEW_CLI,
    '--model', fixture.modelFile,
    '--photos', fixture.photosFile,
    '--dir', fixture.photosDir,
    '--mask-dir', fixture.masksDir,
    '--max-trials', String(maxTrials),
  ];
  const res = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  let json = null;
  let parseOk = false;
  try {
    json = JSON.parse((res.stdout || '').trim());
    parseOk = true;
  } catch {
    json = null;
  }
  return {
    status: res.status,
    signal: res.signal ?? null,
    parseOk,
    json,
    stderr: compactText(res.stderr || '', 320),
    stdoutSample: parseOk ? null : compactText(res.stdout || '', 320),
  };
}

function collectAbstentions(report) {
  const shapeRows = Array.isArray(report?.shapes?.rows) ? report.shapes.rows : [];
  const colorRows = Array.isArray(report?.colors?.rows) ? report.colors.rows : [];
  const shapeCounts = { 'review-candidate': 0, ambiguous: 0, insufficient: 0, keep: 0, other: 0 };
  const colorCounts = { 'review-candidate': 0, ambiguous: 0, insufficient: 0, keep: 0, other: 0 };
  for (const r of shapeRows) {
    if (r?.decision && Object.hasOwn(shapeCounts, r.decision)) shapeCounts[r.decision] += 1;
    else shapeCounts.other += 1;
  }
  for (const r of colorRows) {
    if (r?.decision && Object.hasOwn(colorCounts, r.decision)) colorCounts[r.decision] += 1;
    else colorCounts.other += 1;
  }
  return canonical({
    shapes: shapeCounts,
    colors: colorCounts,
    hasAbstention: shapeCounts.ambiguous + shapeCounts.insufficient + colorCounts.ambiguous + colorCounts.insufficient > 0,
  });
}

function parseCliOptions(argv) {
  let suite = 'full';
  let maxTrials = DEFAULT_MAX_TRIALS;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--suite' && i + 1 < argv.length) {
      suite = argv[i + 1];
      i += 1;
    } else if (arg === '--max-trials' && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid --max-trials: ${argv[i + 1]}`);
      maxTrials = n;
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (suite !== 'full' && suite !== 'quick') {
    throw new Error(`unknown suite: ${suite}`);
  }
  return { suite, maxTrials };
}

/**
 * Run the Phase 50E synthetic end-to-end control benchmark.
 * Never fabricates C/D output when either dependency is absent.
 * @param {{ suite?: 'full'|'quick', maxTrials?: number }} [options]
 */
export async function runBenchmark(options = {}) {
  const suite = options.suite === undefined ? 'full' : options.suite;
  const maxTrials = options.maxTrials === undefined ? DEFAULT_MAX_TRIALS : options.maxTrials;
  if (suite !== 'full' && suite !== 'quick') throw new Error(`unknown suite: ${suite}`);
  if (!Number.isInteger(maxTrials) || maxTrials <= 0) throw new Error(`invalid maxTrials: ${maxTrials}`);

  const reviewCliPresent = fs.existsSync(REVIEW_CLI);
  const scoreModulePresent = fs.existsSync(SCORE_MODULE);
  let scoreVisualParts = null;
  let scoreLoadError = null;
  if (scoreModulePresent) {
    try {
      const mod = await import(pathToFileURL(SCORE_MODULE).href);
      if (typeof mod.scoreVisualParts === 'function') scoreVisualParts = mod.scoreVisualParts;
      else scoreLoadError = 'tools/score-visual-parts.mjs does not export function scoreVisualParts';
    } catch (err) {
      scoreLoadError = compactText(err?.message || String(err), 240);
    }
  }

  const dependencies = canonical({
    reviewCli: { present: reviewCliPresent, file: 'tools/review-visual-parts.mjs' },
    scoreModule: {
      present: scoreModulePresent,
      exportOk: typeof scoreVisualParts === 'function',
      file: 'tools/score-visual-parts.mjs',
      error: scoreLoadError,
    },
  });

  const canRunEndToEnd = reviewCliPresent && typeof scoreVisualParts === 'function';
  const scenarioIds = [...SUITES[suite]];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase50-visual-bench-'));

  try {
    const scenarios = [];
    const failures = [];
    const abstentions = [];
    const pendingRetests = [];

    for (const id of scenarioIds) {
      const { scenario, baseline, baselineCheck, truth, truthCheck } = buildFixtureModels(id);
      const truthItems = partListOf(truth);
      const baselineItems = partListOf(baseline);
      const expectedDelta = multisetDelta(truthItems, baselineItems);

      const caseRoot = path.join(tmpRoot, id);
      fs.mkdirSync(caseRoot, { recursive: true });
      const fixture = await writeFixture(caseRoot, baseline, truth);

      const baseRecord = {
        id: scenario.id,
        kind: scenario.kind,
        label: scenario.label,
        models: canonical({
          baselineValid: baselineCheck.ok === true,
          truthValid: truthCheck.ok === true,
          baselinePartCount: baselineItems.length,
          truthPartCount: truthItems.length,
        }),
        expectedDelta,
        photos: fixture.photosSummary,
        inputs: canonical({
          noTruthPassed: true,
          noCandidateHintPassed: true,
          noTargetHintPassed: true,
          noFilenameAnswer: fixture.photosSummary.filenamesNeutral,
          maxTrials,
        }),
      };

      if (!canRunEndToEnd) {
        const missing = [];
        if (!reviewCliPresent) missing.push('C:tools/review-visual-parts.mjs');
        if (typeof scoreVisualParts !== 'function') missing.push('D:tools/score-visual-parts.mjs');
        pendingRetests.push(canonical({ id: scenario.id, kind: scenario.kind, missing }));
        scenarios.push(canonical({
          ...baseRecord,
          status: 'pending-integration',
          cli: null,
          scores: null,
          abstention: null,
          safety: null,
          failures: [],
        }));
        continue;
      }

      const beforeDigest = directoryDigest(caseRoot);
      const cli = runReviewCli(fixture, maxTrials);
      const afterDigest = directoryDigest(caseRoot);
      const unchangedOnDisk = beforeDigest === afterDigest;
      const caseFailures = [];

      if (cli.status !== 0 || !cli.parseOk || !isRecord(cli.json)) {
        caseFailures.push({ code: 'cli-failed', msg: cli.stderr || cli.stdoutSample || `exit=${cli.status}` });
      }
      if (!unchangedOnDisk) {
        caseFailures.push({ code: 'fixture-mutated', msg: 'CLI modified files inside fixture directory' });
      }

      const report = cli.json;
      let scores = null;
      let abstention = null;
      let safety = null;
      if (isRecord(report)) {
        safety = canonical({
          ok: report.ok ?? null,
          identityAccepted: report.identityAccepted ?? null,
          applied: report.applied ?? null,
          unchangedOnDisk,
        });
        if (report.identityAccepted !== false || report.applied !== 0) {
          caseFailures.push({ code: 'safety-violation', msg: `identityAccepted=${report.identityAccepted}, applied=${report.applied}` });
        }
        if (!validatePartArray(report.baseline) || !validatePartArray(report.proposed)) {
          caseFailures.push({ code: 'invalid-part-arrays', msg: 'C stdout missing valid baseline/proposed [{partNo,color}] arrays' });
        } else {
          const reportedBaseSorted = [...report.baseline]
            .map((r) => canonical({ partNo: r.partNo, color: r.color }))
            .sort((a, b) => (a.partNo !== b.partNo ? byString(a.partNo, b.partNo) : a.color - b.color));
          if (stableJson(reportedBaseSorted) !== stableJson(baselineItems)) {
            caseFailures.push({ code: 'baseline-mismatch', msg: 'C baseline output does not match input baseline model multiset' });
          }
          try {
            scores = canonical(scoreVisualParts({
              truth: truthItems,
              baseline: report.baseline,
              proposed: report.proposed,
            }));
          } catch (err) {
            caseFailures.push({ code: 'score-threw', msg: compactText(err?.message || String(err), 240) });
          }
        }
        abstention = collectAbstentions(report);
        if (abstention.hasAbstention) {
          abstentions.push(canonical({ id: scenario.id, kind: scenario.kind, ...abstention }));
        }
      }

      for (const f of caseFailures) {
        failures.push(canonical({ id: scenario.id, ...f }));
      }
      scenarios.push(canonical({
        ...baseRecord,
        status: caseFailures.length === 0 ? 'ran' : 'failed',
        cli: canonical({
          status: cli.status,
          signal: cli.signal,
          parseOk: cli.parseOk,
          stderr: cli.stderr,
          beforeDigest,
          afterDigest,
          unchangedOnDisk,
          shapesOk: report?.shapes?.ok ?? null,
          colorsOk: report?.colors?.ok ?? null,
          shapesTruncated: report?.shapes?.truncated ?? null,
          colorsTruncated: report?.colors?.truncated ?? null,
        }),
        scores,
        abstention,
        safety,
        failures: caseFailures,
      }));
    }

    const scoredCases = scenarios.filter((s) => s.scores && s.scores.baseline && s.scores.proposed);
    const mean = (vals) => (vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 1e6) / 1e6 : null);

    const summary = canonical({
      totalCases: scenarios.length,
      ranCases: scenarios.filter((s) => s.status === 'ran').length,
      failedCases: scenarios.filter((s) => s.status === 'failed').length,
      pendingCases: scenarios.filter((s) => s.status === 'pending-integration').length,
      abstentionCases: abstentions.length,
      allFixturesStrictValid: scenarios.every((s) => s.models.baselineValid && s.models.truthValid),
      allShaBindingsOk: scenarios.every((s) => s.photos.bindingOk),
      allFilenamesNeutral: scenarios.every((s) => s.photos.filenamesNeutral),
      meanBaselinePartF1: mean(scoredCases.map((s) => s.scores.baseline.partF1).filter(Number.isFinite)),
      meanProposedPartF1: mean(scoredCases.map((s) => s.scores.proposed.partF1).filter(Number.isFinite)),
      meanBaselinePartColorF1: mean(scoredCases.map((s) => s.scores.baseline.partColorF1).filter(Number.isFinite)),
      meanProposedPartColorF1: mean(scoredCases.map((s) => s.scores.proposed.partColorF1).filter(Number.isFinite)),
    });

    const missingDeps = [];
    if (!reviewCliPresent) missingDeps.push('tools/review-visual-parts.mjs (C)');
    if (typeof scoreVisualParts !== 'function') missingDeps.push('tools/score-visual-parts.mjs (D)');

    return canonical({
      generator: GENERATOR,
      suite,
      synthetic: true,
      available: canRunEndToEnd,
      status: canRunEndToEnd ? (failures.length === 0 ? 'completed' : 'completed-with-failures') : 'pending-integration',
      unavailableReason: canRunEndToEnd ? null : `missing required dependencies: ${missingDeps.join(', ')}`,
      disclaimer: 'SYNTHETIC ONLY: 图像与前景掩膜均由真值模型的 LDraw 精细三角面与目录 RGB 合成，不是实拍，未读取任何留出集或真实清点记录；严禁将合成分数宣称为实物准确率，本基准不确认零件身份也不自动改模。',
      experiment: {
        cliCommand: 'node tools/review-visual-parts.mjs --model M --photos P --dir DIR --mask-dir DIR --max-trials N',
        noTruthHint: true,
        noCandidateHint: true,
        noTargetHint: true,
        noFilenameAnswers: true,
        maxTrials,
        viewsPerScenario: VIEWS.length,
        size: [SIZE, SIZE],
        fixtureRoot: '<os.tmpdir; cleaned in finally>',
      },
      dependencies,
      summary,
      scenarios,
      failures,
      abstentions,
      pendingRetests,
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export default runBenchmark;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliOptions(process.argv.slice(2));
    const report = await runBenchmark(opts);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`usage: node tools/bench-visual-parts.mjs [--suite full|quick] [--max-trials 24]\n${err?.message || err}\n`);
    process.exitCode = 2;
  }
}
