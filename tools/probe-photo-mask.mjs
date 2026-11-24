// 探针：逐张实拍照片跑 extractPhotoMask，打印路径/是否降级/前景占比，用于回归掩膜改动。
// 用法：node tools/probe-photo-mask.mjs <照片目录> <photos.json>
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask } from '../src/core/diff.js';

const [dir, photosFile] = process.argv.slice(2);
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
let degraded = 0;
for (const p of set.photos) {
  const f = p.file && !path.isAbsolute(p.file) ? path.join(dir, p.file) : p.file;
  if (!f || !fs.existsSync(f)) { console.log(p.id, 'missing'); continue; }
  const m = await extractPhotoMask(fs.readFileSync(f), { subject: p.subject ?? null, foregroundMask: p.foregroundMask ?? null, dir });
  let fg = 0; for (let i = 0; i < m.mask.length; i++) fg += m.mask[i];
  if (m.degraded) degraded++;
  console.log(p.id, p.kind, m.maskPath, `degraded=${m.degraded}`, `conf=${m.maskConfidence == null ? 'n/a' : m.maskConfidence.toFixed(3)}`,
    `fg=${(fg / m.mask.length).toFixed(3)}`, m.bgRefs ? `refs=${m.bgRefs}` : '',
    m.fgComponents ? `main=${m.fgComponents.main.toFixed(2)}` : '');
}
console.log(`degraded ${degraded}/${set.photos.length}`);
