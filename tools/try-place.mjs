// 试装探针：给定父零件与若干候选件号，枚举可用凸点/底孔组合，
// 输出能合法扣上、且不与现有零件穿模的位置。用于"按照片补件"时找合法落位，
// 避免手算坐标（CLAUDE.md 红线 2）。只读，不写模型。
// 用法：node tools/try-place.mjs <model.brick.json> --parent <id> --parts 3023,3024 [--color 4]
//        [--under] [--rot 0] [--up +z] [--limit 10] [--json]
import fs from 'node:fs';
import { mergeCatalogParts, snapPart, partBoxes, partsCollide } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
// 模型文件 = 第一个非 flag 且不是 flag 值的路径参数（不要求以 .brick.json 结尾，临时副本也能用）
const modelFile = args.find((a, i) => !a.startsWith('--') && !String(args[i - 1] || '').startsWith('--'));
const parentId = String(flag('parent', ''));
const partList = String(flag('parts', '')).split(',').filter(Boolean);
const color = Number(flag('color', 0));
const under = Boolean(flag('under', false));
const rot = flag('rot', undefined);
const up = flag('up', undefined);
const limit = Number(flag('limit', 10));
const asJson = Boolean(flag('json', false));
if (!modelFile || !parentId || !partList.length) {
  console.error('用法：node tools/try-place.mjs <model.brick.json> --parent <id> --parts 3023,3024 [--color 4] [--under] [--rot 0] [--up +z] [--limit 10] [--json]');
  process.exit(2);
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const model = read(modelFile);
const defOf = (p) => catalog.parts[p.part];
const parent = model.parts.find((p) => p.id === parentId);
if (!parent) { console.error(`模型里没有 id 为 ${parentId} 的零件`); process.exit(2); }
const parentDef = defOf(parent);
const results = [];
for (const part of partList) {
  const def = catalog.parts[part];
  if (!def) { results.push({ part, error: '零件编号不在目录中' }); continue; }
  const child = { id: '__probe', part, color, ...(rot !== undefined ? { rot: Number(rot) } : {}), ...(up !== undefined ? { up } : {}) };
  for (const stud of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
    for (const receptor of [0, 1, 2, 3]) {
      let snapped;
      try { snapped = snapPart(parent, parentDef, stud, child, def, receptor, under ? { under: true } : {}); } catch { break; }
      const boxes = partBoxes(snapped, def);
      const hit = model.parts.find((o) => partsCollide(snapped, def, boxes, o, defOf(o), partBoxes(o, defOf(o))));
      if (!hit) {
        results.push({ part, stud, receptor, at: snapped.at, up: snapped.up, rot: snapped.rot ?? 0, ...(under ? { under: true } : {}) });
        if (results.length >= limit) break;
      }
    }
    if (results.length >= limit) break;
  }
  if (results.length >= limit) break;
}
if (asJson) console.log(JSON.stringify({ ok: results.length > 0, parent: parentId, results }, null, 2));
else {
  if (!results.length) console.log(`父零件 ${parentId} 上找不到这些件的合法落位（凸点被占用/方向不匹配/穿模）`);
  for (const r of results) {
    if (r.error) { console.log(`${r.part}: ${r.error}`); continue; }
    console.log(`${r.part} → 凸点#${r.stud} 底孔#${r.receptor}${r.under ? '（反向 under）' : ''} at=[${r.at.join(', ')}] up=${r.up} rot=${r.rot}`);
  }
}
