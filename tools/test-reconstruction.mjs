import fs from 'node:fs';
import { runDiff } from '../src/core/diff.js';
import { mergeCatalogParts, validate, checkPhotos } from '../src/core/core.js';
import { compareDefects } from '../test/known-defects.mjs';

const cat = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts,
    JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};

const modelPath = process.argv[2] || 'examples/mecha.brick.json';
const photosPath = process.argv[3] || 'examples/mecha.reference.photos.json';
const model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
const photos = JSON.parse(fs.readFileSync(photosPath, 'utf8'));
const dir = 'D:/bingdown';

// 1. Static validation
const val = validate(model, cat, { photos });
console.log(`Validation: ok=${val.ok}, errors=${val.errors.length}, warnings=${val.warnings.length}, components=${val.stats.connectedComponents}`);
if (val.errors.length > 0) {
  console.log('Errors:', val.errors);
  process.exit(1);
}
if (val.warnings.length > 0) {
  console.log('Warnings:', val.warnings);
  process.exit(1);
}

// 2. Photos check
const chk = checkPhotos(photos, model);
console.log(`checkPhotos: complete=${chk.complete}, missing=${chk.missing.length}`);
const missingSlots = chk.missing.map(m => m.slot).sort();
console.log('Missing slots:', missingSlots);

// 3. Known defects check
const defects = compareDefects('mecha', val);
console.log(`compareDefects: ok=${defects.ok}, added=${defects.added.length}, missing=${defects.missing.length}`);
if (!defects.ok) {
  console.log('Defects added:', defects.added, 'missing:', defects.missing);
}

// 4. Run Diff
console.log('\nRunning joint diff on all photos...');
const res = await runDiff(model, cat, photos, dir, { mode: 'joint', geom: 'ldraw' });
console.log(`\n=== DIFF RESULT ===`);
console.log(`Overall score: ${res.overall.score.toFixed(4)} (threshold 0.60)`);
console.log(`Mean IoU: ${res.overall.meanIoU.toFixed(4)}`);
console.log(`Mean ColorSim: ${res.overall.meanColorSim.toFixed(4)}`);
console.log(`Mean StructureSim: ${res.overall.meanStructureSim.toFixed(4)}`);
for (const p of res.photos) {
  console.log(`  ${p.id} az=${p.poseAz} el=${p.poseEl} score=${p.score.toFixed(3)} (iou=${p.silhouetteIoU.toFixed(3)}, col=${p.colorSim.toFixed(3)}, str=${p.structureSim.toFixed(3)})`);
}
