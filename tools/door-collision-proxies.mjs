// Conservative BODY proxies, not exact solids. Raw bounds below are LDraw LDU.
// Keep pins out of the body approximation and explicitly report incomplete coverage.
// Sources: 60596.dat rail box2-11/rect1 references and header/sill faces;
// 60623.dat pane edges, panel faces, 2-4cylc handle and stud2/stud2a references.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const bounds = (origin, [x0, x1, y0, y1, z0, z1]) => [
  x0 / 20 + origin[0], x1 / 20 + origin[0],
  origin[1] - y1 / 8, origin[1] - y0 / 8,
  origin[2] - z1 / 20, origin[2] - z0 / 20,
].map((v) => Math.round(v * 1e6) / 1e6);

export function doorCollisionProxies(catalog) {
  const frame = catalog.parts['60596'], door = catalog.parts['60623'];
  return {
    '60596': {
      boxes: [
        [-40,-36,0,136,-10,10], [36,40,0,136,-10,10],
        [-36,-34,6,136,-10,1], [34,36,6,136,-10,1],
        [-40,40,136,144,-10,10],
        [-36,36,0,6,-10,1], [-36,36,0,4,1,10],
      ].map((b) => bounds(frame.ldrawOrigin, b)),
      boxesSource: 'inferred',
      boxesIncomplete: true,
      boxesLimitations: '轴销座、倒角与底部内腔尚未精细分解，当前为保守包围盒近似',
    },
    '60623': {
      boxes: [
        [-3,4,5,135,-2,2], [60,67,5,135,-2,2],
        [4,60,5,13,-2,2], [29,35,13,59,-2,2],
        [4,60,33,39,-2,2], [4,60,59,135,-2,2],
        [49,67,59,77,-3,3], [52,64,62,74,-7,7],
      ].map((b) => bounds(door.ldrawOrigin, b)),
      boxesSource: 'inferred',
      boxesIncomplete: true,
      boxesLimitations: '门轴销尚未纳入；把手与面板浮雕为保守包围盒近似',
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = 'catalog/parts.json';
  let text = fs.readFileSync(file, 'utf8');
  const catalog = JSON.parse(text), proxies = doorCollisionProxies(catalog);
  if (process.argv.includes('--write')) {
    // Replace only the two entry blocks; preserve unrelated catalog formatting.
    for (const [id, proxy] of Object.entries(proxies)) {
      const entry = { ...catalog.parts[id], ...proxy };
      delete entry.occupies;
      const pattern = new RegExp(`    "${id}": \\{[\\s\\S]*?\\n    \\}`);
      if (!pattern.test(text)) throw new Error(`找不到目录条目 ${id}`);
      text = text.replace(pattern, `    "${id}": ${JSON.stringify(entry, null, 2).replace(/\n/g, '\n    ')}`);
    }
    fs.writeFileSync(file, text);
  } else {
    for (const [id, proxy] of Object.entries(proxies)) {
      for (const [key, value] of Object.entries(proxy)) {
        if (JSON.stringify(catalog.parts[id][key]) !== JSON.stringify(value)) throw new Error(`${id}.${key} 与生成结果不一致`);
      }
      if (catalog.parts[id].occupies === false) throw new Error(`${id} 仍被声明为不占体积`);
    }
    console.log('60596 / 60623 body proxy definitions match');
  }
}
