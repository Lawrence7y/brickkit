import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { carveShell, connectedComponents } from '../src/core/convert/parts/hollow-shell.js';
import { estimatePhase, findPlateLayers, segmentCourses } from '../src/core/convert/parts/course-phase.js';
import { classifySurfaceCells, detectRoundColumns } from '../src/core/convert/parts/surface-classifier.js';
import { mergeCatalogParts, partBoxes } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';

const read = (file) => JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
const catalog = mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts);

function fill(grid, x0, x1, y0, y1, z0, z1) {
  for (let y = y0; y < y1; y++) {
    for (let z = z0; z < z1; z++) {
      for (let x = x0; x < x1; x++) grid.set(x, y, z, 1);
    }
  }
  return grid;
}

// Sample the catalog collision geometry at stud/plate centers in the frozen model frame.
function truthGrid(name, dims) {
  const manifest = read(`bench/manifests/${name}.v1.json`);
  const { parts } = read(manifest.model.path);
  const boxes = parts.flatMap((part) => partBoxes(part, catalog[part.part]));
  const grid = new VoxelGrid(dims);
  for (let y = 0; y < grid.yPlates; y++) {
    for (let z = 0; z < grid.zStuds; z++) {
      for (let x = 0; x < grid.xStuds; x++) {
        const cx = x + 0.5, cy = y + 0.5, cz = z + 0.5;
        if (boxes.some((box) => cx >= box.x0 && cx < box.x1 && cy >= box.y0 && cy < box.y1
          && cz >= box.z0 && cz < box.z1)) grid.set(x, y, z, 1);
      }
    }
  }
  return grid;
}

function courseSpans(grid, opts) {
  return segmentCourses(grid, opts).courses.map(({ y, h }) => [y, h]);
}

const cottage = truthGrid('cottage', { xStuds: 8, yPlates: 29, zStuds: 8 });

test('lantern truth occupancy has four independent posts and a 2×2 core between the platforms', () => {
  const grid = truthGrid('lantern-gt', { xStuds: 10, yPlates: 36, zStuds: 10 });
  assert.equal(grid.count(), 556);
  const detected = detectRoundColumns(grid);
  assert.equal(detected.pillars.length, 5);
  assert.deepEqual(detected.pillars.map(({ y0, y1, footprint }) => [y0, y1, footprint.length]),
    [[9, 28, 1], [9, 28, 1], [9, 28, 4], [9, 28, 1], [9, 28, 1]]);
  assert.equal(detected.cells.size, 152);
  const surface = classifySurfaceCells(grid, { roundColumns: true });
  assert.deepEqual(surface.roundColumns, detected.runs);
  for (const cell of detected.cells) assert.equal(surface.columns.get(cell), 'round');
  const shell = carveShell(grid);
  assert.equal(connectedComponents(shell.grid).length, connectedComponents(grid).length);
  for (const cell of detected.cells) assert.equal(shell.grid.get(...cell.split(',').map(Number)), 1);
});

test('platforms split a continuous occupied line into narrow runs and discard short fragments', () => {
  const grid = new VoxelGrid({ xStuds: 7, yPlates: 12, zStuds: 7 });
  for (const y of [0, 3, 7, 11]) fill(grid, 0, 7, y, y + 1, 0, 7);
  fill(grid, 1, 2, 0, 12, 2, 3);
  fill(grid, 3, 5, 0, 12, 2, 4);
  const { pillars } = detectRoundColumns(grid);
  assert.deepEqual(pillars.map(({ y0, y1, footprint }) => [y0, y1, footprint.length]),
    [[4, 7, 1], [4, 7, 4], [8, 11, 1], [8, 11, 4]]);
});

test('cottage roof restores brick phase after the middle plate in both segmentation modes', () => {
  assert.deepEqual(findPlateLayers(cottage).map(({ y }) => y), [0, 19]);
  const expected = [[0, 1], [1, 3], [4, 3], [7, 3], [10, 3], [13, 3], [16, 3], [19, 1], [20, 3], [23, 3], [26, 3]];
  for (const detectTransitions of [true, false]) {
    assert.deepEqual(courseSpans(cottage, { phase: estimatePhase(cottage).phase, detectTransitions }), expected);
  }
});

test('one-layer flange establishes a new phase while a multi-layer platform and a smooth taper do not', () => {
  const flange = fill(new VoxelGrid({ xStuds: 8, yPlates: 13, zStuds: 8 }), 2, 6, 0, 13, 2, 6);
  fill(flange, 0, 8, 6, 7, 0, 8);
  assert.deepEqual(findPlateLayers(flange), [{ y: 6, reason: 'interior-flange', coverage: 0.75 }]);
  assert.deepEqual(courseSpans(flange), [[0, 3], [3, 3], [6, 1], [7, 3], [10, 3]]);
  fill(flange, 0, 8, 7, 9, 0, 8);
  assert.deepEqual(findPlateLayers(flange), []);

  const taper = new VoxelGrid({ xStuds: 15, yPlates: 9, zStuds: 6 });
  for (let y = 0; y < 9; y++) fill(taper, 0, 15 - y, y, y + 1, 0, 6);
  assert.deepEqual(findPlateLayers(taper).map(({ y }) => y), [0]);
  assert.deepEqual(courseSpans(taper, { phase: estimatePhase(taper).phase }), [[0, 1], [1, 3], [4, 3], [7, 1], [8, 1]]);
});

test('cottage slopes reach their brick courses and two sides meet at a two-stud ridge', () => {
  const surface = classifySurfaceCells(cottage);
  for (const [y, z0, z1] of [[20, 0, 5], [23, 1, 4]]) {
    for (let x = 0; x < 8; x++) {
      for (const [z, rot] of [[z0, 180], [z1, 0]]) {
        assert.equal(surface.columns.get(`${x},${y},${z}`), 'slope');
        assert.equal(surface.cells.find((cell) => cell.x === x && cell.y === y && cell.z === z).rot, rot);
      }
    }
  }
  assert.equal(surface.cells.filter(({ y, kind }) => y >= 19 && kind === 'slope').length, 96);
  assert.deepEqual(surface.ridges, Array.from({ length: 8 }, (_, x) => ({ x, y: 28, z: 2, axis: 'x', width: 2 })));

  const hinted = classifySurfaceCells(cottage, { hints: [{ kind: 'box', rot: 90, region: { x: 0, y: 20, z: 0 } }] });
  assert.equal(hinted.hintHits.box, 1);
  assert.deepEqual(hinted.cells.find(({ x, y, z }) => x === 0 && y === 20 && z === 0),
    { x: 0, y: 20, z: 0, kind: 'box', rot: 90 });
});

test('a single slope reports its lower course span and stops at a wider base', () => {
  const grid = new VoxelGrid({ xStuds: 5, yPlates: 7, zStuds: 4 });
  fill(grid, 0, 5, 0, 2, 0, 4);
  fill(grid, 1, 5, 2, 4, 0, 4);
  fill(grid, 2, 5, 4, 7, 0, 4);
  const surface = classifySurfaceCells(grid);
  assert.deepEqual(surface.ridges, []);
  assert.deepEqual(surface.slopeRuns.find(({ x, z }) => x === 1 && z === 1),
    { x: 1, z: 1, y0: 2, y1: 4, rot: 90 });
});

test('solid cube and vertical wall have no slope, round or intermediate plate evidence', () => {
  for (const x of [9, 2]) {
    const grid = fill(new VoxelGrid({ xStuds: x, yPlates: 9, zStuds: 9 }), 0, x, 0, 9, 0, 9);
    const surface = classifySurfaceCells(grid, { roundColumns: true });
    assert.equal(surface.histogram.box, surface.cells.length);
    assert.deepEqual(surface.ridges, []);
    assert.deepEqual(detectRoundColumns(grid).pillars, []);
    assert.deepEqual(findPlateLayers(grid), []);
    assert.deepEqual(courseSpans(grid), [[0, 3], [3, 3], [6, 3]]);
  }
});

test('shell carving keeps the slender core attached to thick caps and preserves an already hollow cage', () => {
  const cage = (depth) => {
    const grid = new VoxelGrid({ xStuds: 8, yPlates: 11, zStuds: 8 });
    fill(grid, 0, 8, 0, depth, 0, 8);
    fill(grid, 0, 8, 11 - depth, 11, 0, 8);
    fill(grid, 3, 5, depth, 11 - depth, 3, 5);
    return grid;
  };
  const thick = cage(3);
  const carved = carveShell(thick);
  assert.ok(carved.removedVoxels > 0);
  assert.equal(carved.grid.get(2, 1, 2), 0);
  assert.equal(carved.grid.get(2, 9, 2), 0);
  for (let y = 0; y < 11; y++) {
    for (let z = 3; z < 5; z++) for (let x = 3; x < 5; x++) assert.equal(carved.grid.get(x, y, z), 1);
  }
  assert.equal(connectedComponents(carved.grid).length, 1);

  const thin = cage(1);
  const skipped = carveShell(thin);
  assert.equal(skipped.alreadyHollow, true);
  assert.equal(skipped.removedVoxels, 0);
  assert.deepEqual(skipped.grid.data, thin.data);
  assert.deepEqual(carveShell(skipped.grid).grid.data, thin.data);
});
