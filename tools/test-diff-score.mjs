import fs from 'node:fs';
import { runDiff } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const cat = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts,
    JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};

const model = JSON.parse(fs.readFileSync(process.argv[2] || 'examples/mecha.brick.json', 'utf8'));
const photos = JSON.parse(fs.readFileSync(process.argv[3] || 'examples/mecha.reference.photos.json', 'utf8'));
const dir = 'D:/bingdown';

console.log('Running diff...');
const res = await runDiff(model, cat, photos, dir, {
  mode: 'joint',
  geom: 'ldraw',
});

console.log('Result:');
console.log('Overall score:', res.overall.score);
console.log('Mean IoU:', res.overall.meanIoU);
console.log('Mean ColorSim:', res.overall.meanColorSim);
console.log('Mean StructureSim:', res.overall.meanStructureSim);
for (const p of res.photos) {
  console.log(`  ${p.id} az=${p.poseAz} el=${p.poseEl} score=${p.score?.toFixed(3)} iou=${p.silhouetteIoU?.toFixed(3)} col=${p.colorSim?.toFixed(3)} str=${p.structureSim?.toFixed(3)} bestAz=${p.bestAz}`);
}
