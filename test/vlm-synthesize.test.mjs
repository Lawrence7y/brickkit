import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, mergeCatalogParts } from '../src/core/core.js';
import { synthesizeModules } from '../src/core/convert/vlm/synthesize-modules.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;
const CAT = { parts: mergeCatalogParts(ext, curated), colors };

test('synthesizer imports createBuilder and contains no hand-written coordinate table', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/core/convert/vlm/synthesize-modules.js'), 'utf8');
  assert.match(source, /createBuilder/);
  assert.doesNotMatch(source, /at:\s*\[/);
});

test('SNOT layers are encoded as snot 0 then 1', () => {
  const result = synthesizeModules({
    proposals: [{ part: '4733', color: 4, count: 1 }],
    assemblies: [{ id: 'armor-front', mountOn: 'core', up: '+z', parts: [{ part: '3023', color: 14 }, { part: '3023', color: 14 }] }],
  }, CAT);
  assert.equal(result.ok, true, JSON.stringify(result.validation));
  const plates = result.model.parts.filter((part) => part.part === '3023');
  assert.deepEqual(plates.map((part) => part.snot), [0, 1]);
});

test('synthesized SNOT model validates with one connected component', () => {
  const result = synthesizeModules({
    proposals: [{ part: '4733', color: 4, count: 1 }],
    assemblies: [{ id: 'armor-front', mountOn: 'core', up: '+z', parts: [{ part: '3023', color: 14 }, { part: '3023', color: 14 }] }],
  }, CAT);
  const report = validate(result.model, CAT, { seamAudit: true });
  assert.equal(report.errors.length, 0, JSON.stringify(report));
  assert.equal(report.stats.connectedComponents, 1);
});

test('cottage-like roof surface consumes a slope hint end to end', () => {
  const result = synthesizeModules({
    format: 'brickbuild-observations',
    version: '2.0',
    photos: [{ id: 'roof' }],
    inventory: [{ part: ['3001'], color: 4, count: [1, 1] }],
    surfaces: [{ id: 'roof-left', kind: 'slope', rot: 90, region: { x: [0, 4], y: [3, 6], z: 0 }, partHints: ['3037'], evidence: ['roof'] }],
  }, CAT);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.model.parts.some((part) => part.part === '3037'));
});
