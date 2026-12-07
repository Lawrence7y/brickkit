import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import {
  buildCatalogIndex,
  suggestCapabilityCandidates,
} from '../src/core/convert/parts/part-catalog-index.js';
import { inferCourseHeights, segmentCourses } from '../src/core/convert/parts/course-phase.js';
import { classifySurfaceCells, detectRoundColumns } from '../src/core/convert/parts/surface-classifier.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const curated = readJSON('catalog/parts.json').parts;
const catalog = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, curated),
  colors: readJSON('catalog/colors.json').colors,
};
const preferred = new Set(Object.keys(curated));

function columnGrid({ x = 6, y = 12, z = 6, columns = [[2, 2]] } = {}) {
  const grid = new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
  for (const [cx, cz] of columns) {
    for (let py = 0; py < y; py++) grid.set(cx, py, cz, 1);
  }
  return grid;
}

function cli(args) {
  return spawnSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 900000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

test('Phase 5 A: 竖直重复细柱只把稳定的 1×1 截面标成 round', () => {
  const grid = columnGrid({ columns: [[1, 1], [4, 4]] });
  const detected = detectRoundColumns(grid, { roundColumnMinRun: 3 });
  assert.equal(detected.runs.length, 2);
  assert.ok(detected.runs.every((run) => run.h === 12));

  const classified = classifySurfaceCells(grid, { roundColumns: true });
  assert.ok(classified.histogram.round >= 24);
  assert.ok(classified.roundColumns.length >= 2);
});

test('Phase 5 A: 稳定课程支持 h=5、h=3、h=2 与 h=1 提示，并保留薄层分段', () => {
  const grid = columnGrid({ x: 6, y: 12, z: 6, columns: [[2, 2]] });
  const hints = inferCourseHeights(grid, { heights: [5, 3, 2, 1], transitionJaccard: 0.9 });
  assert.ok(hints.some((hint) => hint.h === 5));

  const segmented = segmentCourses(grid, {
    detectTransitions: false,
    preferStructuralHeights: true,
    courseHeights: [5, 3, 2, 1],
  });
  assert.ok(segmented.heightHints.some((hint) => hint.h === 5));
  assert.equal(segmented.courses.reduce((sum, course) => sum + course.h, 0), 12);
});

test('Phase 5 A: 能力索引按目录能力确定性筛选连接器候选', () => {
  const index = buildCatalogIndex(catalog, { preferred });
  const clips = suggestCapabilityCandidates(index, { kind: 'clip', h: 1, required: { clips: true } });
  const wedges = suggestCapabilityCandidates(index, { kind: 'wedge', h: 1, required: { wedge: true } });
  assert.ok(clips.length > 0);
  assert.ok(wedges.length > 0);
  assert.deepEqual(clips, suggestCapabilityCandidates(index, { kind: 'clip', h: 1, required: { clips: true } }));
  assert.ok(clips.every((id) => index.get(id)?.capabilities.clips));
  assert.ok(wedges.every((id) => index.get(id)?.capabilities.wedge));
});

test('Phase 5 A: mecha 无 BOM 入口覆盖连接器家族并保持装配硬门禁', () => {
  const outDir = path.join(ROOT, 'out', 'phase5-pkg-a');
  const script = path.join(outDir, 'test-mecha-gen.mjs');
  const model = path.join(outDir, 'test-mecha.brick.json');
  fs.mkdirSync(outDir, { recursive: true });
  const result = cli([
    'scaffold', '--photos', 'bench/fixtures/mecha.bench.photos.json', '--dir', 'bench/fixtures/mecha-photos',
    '--dims', '12x6x29', '--part-accurate', '-o', script, '--model-out', model,
  ]);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const generated = spawnSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8', timeout: 900000 });
  assert.equal(generated.status, 0, generated.stderr);

  const prediction = readJSON(path.relative(ROOT, model));
  const truth = readJSON('examples/mecha.brick.json');
  const evaluation = evaluateAgainstGroundTruth(prediction, truth, catalog, {});
  const report = validate(prediction, catalog, { seamAudit: true, motionAudit: true });
  const kinds = new Set(prediction.parts.map((part) => catalog.parts[part.part]?.kind));
  const structural = ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion'];

  assert.ok(prediction.parts.length <= 60);
  assert.ok(evaluation.partIdentity.colorAgnostic.f1 >= 0.25);
  assert.ok(evaluation.connectionGraph.overall.f1 >= 0.002);
  assert.ok(kinds.has('snot'));
  assert.ok(kinds.has('wedge') || kinds.has('slope'));
  assert.ok(kinds.has('tile') || kinds.has('jumper') || kinds.has('clip'));
  assert.equal(report.errors.length, 0);
  assert.equal(report.stats.connectedComponents, 1);
  for (const code of structural) assert.equal(report.warnings.filter((warning) => warning.code === code).length, 0, code);
});

test('Phase 5 A: lantern 无 BOM 入口压降碎片至 ≤180 件并提升 Part-only F1 ≥ 0.35', () => {
  const outDir = path.join(ROOT, 'out', 'phase5-pkg-a');
  const script = path.join(outDir, 'test-lantern-gen.mjs');
  const model = path.join(outDir, 'test-lantern.brick.json');
  fs.mkdirSync(outDir, { recursive: true });
  const result = cli([
    'scaffold', '--photos', 'examples/lantern.photos.gt.json', '--dir', 'examples/lantern-photos-gt',
    '--dims', '10x10x36', '--part-accurate', '-o', script, '--model-out', model,
  ]);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const generated = spawnSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8', timeout: 900000 });
  assert.equal(generated.status, 0, generated.stderr);

  const prediction = readJSON(path.relative(ROOT, model));
  const truth = readJSON('examples/lantern.reconstructed.v10.brick.json');
  const evaluation = evaluateAgainstGroundTruth(prediction, truth, catalog, {});
  const report = validate(prediction, catalog, { seamAudit: true, motionAudit: true });
  const structural = ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion'];

  assert.ok(prediction.parts.length <= 180, `lantern 件数 ${prediction.parts.length} > 180`);
  assert.ok(evaluation.partIdentity.colorAgnostic.f1 >= 0.35, `lantern Part-only F1 ${evaluation.partIdentity.colorAgnostic.f1} < 0.35`);
  assert.equal(report.errors.length, 0);
  assert.equal(report.stats.connectedComponents, 1);
  for (const code of structural) assert.equal(report.warnings.filter((warning) => warning.code === code).length, 0, code);
});
