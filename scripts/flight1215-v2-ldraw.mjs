// Model-local LDraw axis conversion. No modifications to the catalog, model or validator.
// In the official DATs the fingers point along +X, in BrickKit they point along +Z (-Z in LDraw).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LDRAW_ROOTS, createResolver } from '../src/ldraw/loader.mjs';
const root=fileURLToPath(new URL('../out/flight1215-v2/axes/',import.meta.url));
const resolve=createResolver();
fs.mkdirSync(path.join(root,'parts'),{recursive:true});
for (const id of ['44301','44302','63868']) {
  const original=resolve(`${id}.dat`);
  if(!original)throw Error('缺少官方零件 '+id);
  fs.writeFileSync(path.join(root,'parts',`source-${id}.dat`),original);
  fs.writeFileSync(path.join(root,'parts',`${id}.dat`),`0 BrickKit axis conversion for ${id}\n0 BFC CERTIFY CCW\n1 16 0 0 0 0 0 1 0 1 0 -1 0 0 source-${id}.dat\n`);
}
LDRAW_ROOTS.unshift(root);
