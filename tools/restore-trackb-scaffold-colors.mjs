#!/usr/bin/env node
// Restore the archived Track B prediction colors after regenerating its geometry.
import { createHash } from 'node:crypto';
import fs from 'node:fs';

const [name, modelPath] = process.argv.slice(2);
const snapshots = JSON.parse(fs.readFileSync(new URL('../bench/fixtures/trackb-scaffold-colors.v1.json', import.meta.url), 'utf8'));
if (!modelPath || !Object.hasOwn(snapshots, name)) {
  throw new Error('用法: node tools/restore-trackb-scaffold-colors.mjs <模型名> <占据体.brick.json>');
}
const snapshot = snapshots[name];
const model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
const placements = model.parts.map(({ part, at, rot, up, snot }) => [part, at, rot, up, snot]);
const placementSha256 = createHash('sha256').update(JSON.stringify(placements)).digest('hex');
if (placementSha256 !== snapshot.placementSha256 || model.parts.length !== snapshot.colors.length) {
  throw new Error(`${name}: 脚手架的零件或坐标已变，无法恢复冻结的 Track B 颜色`);
}
model.parts.forEach((part, index) => { part.color = snapshot.colors[index]; });
fs.writeFileSync(modelPath, `${JSON.stringify(model, null, 2)}\n`);
console.log(JSON.stringify({ ok: true, model: name, occupancy: modelPath, parts: model.parts.length }));
