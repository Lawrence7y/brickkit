import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { findPlateLayers, segmentCourses } from '../src/core/convert/parts/course-phase.js';
import { carveShell } from '../src/core/convert/parts/hollow-shell.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { classifySurfaceCells, findRoofCourses } from '../src/core/convert/parts/surface-classifier.js';
import { VoxelGrid } from '../src/core/visual-hull.js';

function gable({ ridgeAxis = 'x', length = 8, eave = 13, plate = true, twoSided = true } = {}) {
  const xAxis = ridgeAxis === 'x';
  const grid = new VoxelGrid({ xStuds: xAxis ? length : 8, zStuds: xAxis ? 8 : length, yPlates: eave + 12 });
  const min = 1;
  const max = 7;
  const put = (along, y, across) => {
    const [x, z] = xAxis ? [along, across] : [across, along];
    grid.set(x, y, z, 1);
    grid.setColor(x, y, z, 4);
  };
  for (let y = 0; y < eave; y++) {
    for (let along = 0; along < length; along++) {
      for (let across = min; across < max; across++) {
        if (y === 0 || along === 0 || along === length - 1 || across === min || across === max - 1) {
          put(along, y, across);
        }
      }
    }
  }
  if (plate) for (let along = 0; along < length; along++) {
    for (let across = min - 1; across < max + 1; across++) put(along, eave, across);
  }
  const roof = eave + Number(plate);
  for (let tier = 0; tier < 3; tier++) {
    for (let y = roof + tier * 3; y < roof + (tier + 1) * 3; y++) {
      for (let along = 0; along < length; along++) {
        for (let across = min + tier; across < max - (twoSided ? tier : 0); across++) put(along, y, across);
      }
    }
  }
  grid.carveAudit = { carveFidelity: 'sharp' };
  return grid;
}

for (const [ridgeAxis, eave, plate] of [['x', 13, true], ['z', 14, false]]) {
  test(`gable courses follow the ${ridgeAxis}-axis ridge at a phase different from the walls`, () => {
    const grid = gable({ ridgeAxis, eave, plate });
    const observed = classifySurfaceCells(grid);
    const starts = [0, 3, 6].map((offset) => eave + Number(plate) + offset);
    assert.deepEqual(findRoofCourses(observed), starts);
    const shell = carveShell(grid, { preserveCells: observed.roofBackingCells }).grid;
    const roofEavePlates = findPlateLayers(grid).filter(({ y }) => y === eave).map(({ y }) => y);
    const roofOptions = { phase: 0, roofCourseStarts: starts, roofEavePlates };
    for (const detectTransitions of [false, true]) {
      const { courses } = segmentCourses(shell, { ...roofOptions, detectTransitions });
      assert.deepEqual(courses.filter(({ reason }) => reason === 'roof-terrace').map(({ y, h }) => [y, h]),
        starts.map((y) => [y, 3]));
      if (plate) {
        assert.deepEqual(courses.find(({ y }) => y === eave), { y: eave, h: 1, kind: 'plate', reason: 'detected' });
      } else if (!detectTransitions) {
        assert.ok(!segmentCourses(shell, { phase: 0, detectTransitions }).courses.some(({ y, h }) => y === starts[0] && h === 3));
      }
      assert.equal(courses[0].y, 0);
      assert.ok(courses.every((course, i) => i === 0 || courses[i - 1].y + courses[i - 1].h === course.y));
    }
  });
}

test('one-sided stairs and a single cross section cannot establish a roof phase', () => {
  for (const grid of [gable({ twoSided: false }), gable({ length: 1 })]) {
    assert.deepEqual(findRoofCourses(classifySurfaceCells(grid)), []);
  }
});

test('a forced plate and an explicit thin-run split take precedence over roof phase evidence', () => {
  const grid = gable();
  const roofCourseStarts = findRoofCourses(classifySurfaceCells(grid));
  const forcedY = roofCourseStarts[1] + 1;
  const segmented = segmentCourses(grid, { roofCourseStarts, forcePlateLayers: [forcedY] });
  assert.ok(segmented.courses.some(({ y, h, reason }) => y === forcedY && h === 1 && reason === 'forced'));
  assert.ok(segmented.courses.some(({ y, reason }) => y === roofCourseStarts[0] && reason === 'roof-terrace'));
  assert.ok(segmentCourses(grid, { roofCourseStarts, splitThinRuns: true }).courses.every(({ h }) => h === 1));
});

test('the opt-in fitter places slopes on the observed terraces and keeps one buildable assembly', () => {
  const read = (name) => JSON.parse(fs.readFileSync(new URL(`../catalog/${name}.json`, import.meta.url), 'utf8'));
  const curated = read('parts').parts;
  const catalog = { parts: mergeCatalogParts(read('parts-ldraw').parts, curated), colors: read('colors').colors };
  const grid = gable();
  const starts = findRoofCourses(classifySurfaceCells(grid));
  const options = { catalog, preferredIds: new Set(Object.keys(curated)), phase: 0, minFillToCarve: 0.4 };
  const baseline = fitPartsAccurate(grid, options);
  const disabled = fitPartsAccurate(grid, { ...options, preserveRoofSlopes: false });
  assert.deepEqual(disabled, baseline);
  const fitted = fitPartsAccurate(grid, { ...options, preserveRoofSlopes: true });
  assert.deepEqual(fitted.stats.partAccurate.roofCourseStarts, starts);
  const roofSlopes = fitted.parts.filter(({ part, at }) => catalog.parts[part]?.kind === 'slope' && at[1] >= starts[0]);
  assert.ok(roofSlopes.length > 0);
  for (const { at } of roofSlopes) assert.ok(starts.includes(at[1]));
  assert.ok(starts.slice(0, -1).every((y) => roofSlopes.some(({ at }) => at[1] === y)));
  const model = { format: 'brickbuild', version: '0.3', ...fitted.model };
  const report = validate(model, catalog, { seamAudit: true, motionAudit: true });
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.stats.connectedComponents, 1);
});
