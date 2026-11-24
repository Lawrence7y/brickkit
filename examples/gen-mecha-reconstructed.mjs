// Replay a legacy candidate through the public builder, replacing hand-authored
// fractional placements with verified snap results. This is a reconstruction
// baseline, not an assertion that legacy part identities match the real model.
import fs from 'node:fs';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, partConnectors, partCenter, snapPart, validate } from '../src/core/core.js';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const reference = read('examples/mecha.brick.json');
const catalog = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const b = createBuilder({ catalog, meta: { name: '机甲实物重建 · 连接重算基线', front: '+z', photoSet: 'mecha.reference.photos.json', description: '使用 builder 与真实连接器重新计算所有扣合位置；身份与外观仍需逐模块实拍验收。' } });
const equal = (a, c) => a.every((x, i) => Math.abs(x - c[i]) < 1e-6);
const placements = [];
for (const target of reference.parts) {
  const def = catalog.parts[target.part];
  const opts = { id: target.id, step: target.step, module: target.module, rot: target.rot || 0, up: target.up || '+y',
    status: target.status === 'inferred' ? 'inferred' : 'uncertain', evidence: [], note: '旧候选连接重放；不作为实拍身份确认' };
  const parents = b.parts().sort((a, c) => (a.id === target.mount ? -1 : c.id === target.mount ? 1 : 0));
  let chosen;
  for (const parent of parents) {
    const pd = catalog.parts[parent.part], pc = partConnectors(parent, pd);
    const probe = { id: target.id, part: target.part, color: target.color, at: [0, 0, 0], rot: opts.rot, up: opts.up };
    const cc = partConnectors(probe, def);
    for (const under of [false, true]) {
      const anchors = under ? pc.receptors : pc.studs, receivers = under ? cc.studs : cc.receptors;
      for (const anchor of anchors) for (const rec of receivers) {
        try {
          let snapped = snapPart(parent, pd, anchor.index, probe, def, rec.index, { under });
          // Compare physical bottom centers so legacy snot offsets are not copied.
          const old = { ...target, snot: target.snot || 0 };
          const axisIndex = { x: 0, y: 1, z: 2 }[(under ? rec : anchor).axis];
          let along;
          if (!equal(partCenter(snapped, def), partCenter(old, def)) && axisIndex !== undefined) {
            along = (partCenter(old, def)[axisIndex] - partCenter(snapped, def)[axisIndex]) * (axisIndex === 1 ? 0.4 : 1);
            snapped = snapPart(parent, pd, anchor.index, probe, def, rec.index, { under, along });
          }
          if (!equal(partCenter(snapped, def), partCenter(old, def))) continue;
          chosen = { on: parent.id, stud: anchor.index, receptor: rec.index, ...(under ? { under: true } : {}), ...(along !== undefined ? { along } : {}) };
          break;
        } catch {}
      }
      if (chosen) break;
    }
    if (chosen) break;
  }
  if (!chosen) {
    if (!target.at.every(Number.isInteger)) throw new Error(`${target.id}: no exact connector placement for fractional legacy coordinates`);
    chosen = { at: target.at };
  }
  const added = b.add(target.part, target.color, { ...opts, ...chosen });
  placements.push({ id: added.id, part: added.part, placement: chosen, at: added.at, up: added.up, rot: added.rot });
}
const base = b.model();
base.modules = reference.modules;
base.steps = reference.steps;
base.mechanisms = reference.mechanisms;
const result = validate(base, catalog);
if (result.errors.length) throw new Error(JSON.stringify(result.errors));
fs.mkdirSync('out/mecha-reconstruction-20261104', { recursive: true });
fs.writeFileSync('examples/mecha.reconstructed.brick.json', JSON.stringify(base, null, 2) + '\n');
fs.writeFileSync('out/mecha-reconstruction-20261104/builder-placements.json', JSON.stringify({ parts: placements, result }, null, 2));
console.log(JSON.stringify({ parts: base.parts.length, computedConnections: placements.filter(p => p.placement.on).length, roots: placements.filter(p => p.placement.at).map(p => p.id), errors: result.errors.length, warnings: result.warnings.length }));
