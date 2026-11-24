// Maintain the small, distributable dependency closure for the reviewed example models.
// --mirror only copies official files from a local mirror; it never changes part definitions.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fetchLDrawLibrary } from '../src/ldraw/ldraw.js';
import { buildModelGeometries } from '../src/ldraw/loader.mjs';
import { mergeCatalogParts } from '../src/core/core.js';

const names = ['cottage', 'lantern.reconstructed.v9', 'mecha', '60239.fixed'];
const models = names.map((name) => ({ name, model: JSON.parse(fs.readFileSync(`examples/${name}.brick.json`)) }));
const dir = path.resolve('catalog/ldraw'), fullDir = path.resolve('catalog/ldraw-full'), manifestFile = path.join(dir, 'manifest.json');
const roots = [dir, ...(fs.existsSync(fullDir) ? [fullDir] : [])];
const pos = process.argv.indexOf('--mirror');
if (pos >= 0) {
  const mirror = process.argv[pos + 1];
  if (!mirror || !fs.existsSync(path.join(mirror, 'parts'))) throw new Error('--mirror 需要含 parts/ 的官方本地镜像');
  const old = JSON.parse(fs.readFileSync(manifestFile));
  // Preserve earlier inventory records only with the exact bytes they originally hashed.
  // Some historical entries can outlive their local files; repair those explicitly.
  for (const [rel, entry] of Object.entries(old.files)) {
    const local = path.resolve(dir, rel), source = path.resolve(mirror, rel);
    if (!local.startsWith(dir + path.sep) || !source.startsWith(path.resolve(mirror) + path.sep)) throw new Error(`非法清单路径：${rel}`);
    if (fs.existsSync(local)) continue;
    const data = fs.readFileSync(source);
    if (crypto.createHash('sha256').update(data).digest('hex') !== entry.sha256) throw new Error(`镜像与原清单不一致：${rel}`);
    fs.mkdirSync(path.dirname(local), { recursive: true }); fs.writeFileSync(local, data);
  }
  const ids = [...new Set([...Object.keys(old.parts), ...models.flatMap(({ model }) => model.parts.map((p) => p.part))])];
  const next = await fetchLDrawLibrary({ outDir: dir, ids, mirror });
  if (next.errors.length || Object.keys(next.missing).length) throw new Error('官方依赖闭包不完整，未发布新清单');
  next.parts = { ...old.parts, ...next.parts };
  next.files = { ...old.files, ...next.files };
  fs.writeFileSync(manifestFile, JSON.stringify(next, null, 2));
}
const curated = JSON.parse(fs.readFileSync('catalog/parts.json'));
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json'));
const cat = { ...curated, colors: JSON.parse(fs.readFileSync('catalog/colors.json')).colors, parts: mergeCatalogParts(ext.parts, curated.parts) };
const reports = models.map(({ name, model }) => {
  const g = buildModelGeometries(model, cat, { roots });
  const incomplete = Object.entries(g.data).filter(([, p]) => ['missingFiles','cycles','tooDeep','malformed'].some((k) => p.stats[k]));
  return { name, partColorPairs: g.parts, noDat: g.noDat, incomplete: incomplete.map(([key]) => key), notes: g.notes };
});
console.log(JSON.stringify({ subsetOnly: true, models: reports }, null, 2));
if (reports.some((r) => r.noDat.length || r.incomplete.length || r.notes.length)) process.exitCode = 1;
