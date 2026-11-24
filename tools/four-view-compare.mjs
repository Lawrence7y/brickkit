// 四向正交对照图：把实拍平视图与模型同机位正交渲染并排放，
// 用于 CLAUDE.md 红线 3（四向正交视觉对账）的肉眼比对留证。
// 用法：node tools/four-view-compare.mjs <model.brick.json> --photos <photos.json> --dir <照片目录>
//        [--out out/four-view.png] [--el 5]
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage, GlobalFonts } from '@napi-rs/canvas';
// 中文字体：@napi-rs/canvas 不读系统字体目录，显式注册，否则中文全渲染成方块
for (const f of ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf']) { try { GlobalFonts.registerFromPath(f); break; } catch {} }
import { createRenderSession } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const photosFile = String(flag('photos', ''));
const dir = String(flag('dir', ''));
const outFile = String(flag('out', 'out/four-view.png'));
const el = Number(flag('el', 5));
if (!modelFile || !photosFile || !dir) {
  console.error('用法：node tools/four-view-compare.mjs <model.brick.json> --photos <photos.json> --dir <照片目录> [--out out/four-view.png] [--el 5]');
  process.exit(2);
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const model = read(modelFile);
const set = read(photosFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const baked = buildModelGeometries(model, catalog);
const session = await createRenderSession(model, baked.parts ? baked : null);

// 四个方位各取一张平视（elevation 最接近 0 的 exterior 照片）
const views = [0, 90, 180, 270].map((az) => {
  const cands = (set.photos || []).filter((p) => p.kind === 'exterior' && Math.abs(((p.azimuth ?? 0) - az + 540) % 360 - 180) <= 25 && Math.abs(p.elevation ?? 0) <= 25);
  cands.sort((a, b) => Math.abs(a.elevation ?? 0) - Math.abs(b.elevation ?? 0));
  return { az, photo: cands[0] || null };
});

const CW = 420, CH = 520;
const canvas = createCanvas(views.length * CW, 2 * CH + 40);
const ctx = canvas.getContext('2d');
ctx.fillStyle = '#101114'; ctx.fillRect(0, 0, canvas.width, canvas.height);
ctx.fillStyle = '#fff'; ctx.font = 'bold 22px "Microsoft YaHei", sans-serif';
ctx.fillText('上排：实拍平视　下排：模型同机位正交渲染（左 = -x，右 = +x）', 16, 28);

const rows = [];
for (const [i, v] of views.entries()) {
  const x0 = i * CW, y0 = 40;
  if (v.photo) {
    const f = path.isAbsolute(v.photo.file) ? v.photo.file : path.join(dir, v.photo.file);
    if (fs.existsSync(f)) {
      const img = await loadImage(fs.readFileSync(f));
      const roll = Number(v.photo.roll ?? 0);
      if (roll === 90 || roll === 270) {
        ctx.save();
        ctx.translate(x0 + CW / 2, y0 + CH / 2);
        ctx.rotate((roll * Math.PI) / 180);
        const s = Math.min(CW / img.height, CH / img.width);
        ctx.drawImage(img, (-img.width * s) / 2, (-img.height * s) / 2, img.width * s, img.height * s);
        ctx.restore();
      } else if (roll === 180) {
        ctx.save();
        ctx.translate(x0 + CW / 2, y0 + CH / 2);
        ctx.rotate(Math.PI);
        const s = Math.min(CW / img.width, CH / img.height);
        ctx.drawImage(img, (-img.width * s) / 2, (-img.height * s) / 2, img.width * s, img.height * s);
        ctx.restore();
      } else {
        const s = Math.min(CW / img.width, CH / img.height);
        ctx.drawImage(img, x0, y0, img.width * s, img.height * s);
      }
    }
    ctx.fillStyle = '#fff'; ctx.font = '16px "Microsoft YaHei", sans-serif';
    ctx.fillText(`实拍 az=${v.photo.azimuth} el=${v.photo.elevation} · ${v.photo.id.slice(-4)}`, x0 + 8, y0 + 20);
  } else {
    ctx.fillStyle = '#888'; ctx.font = '16px "Microsoft YaHei", sans-serif';
    ctx.fillText(`az=${v.az}：无平视实拍`, x0 + 8, y0 + 20);
  }
  const buf = await session.shot({ az: v.az, el, w: 640, h: 800, ortho: true });
  const rimg = await loadImage(buf);
  const s2 = Math.min(CW / rimg.width, CH / rimg.height);
  ctx.drawImage(rimg, x0, y0 + CH, rimg.width * s2, rimg.height * s2);
  ctx.fillStyle = '#fff'; ctx.font = '16px "Microsoft YaHei", sans-serif';
  ctx.fillText(`渲染 az=${v.az} el=${el}`, x0 + 8, y0 + CH + 20);
  rows.push({ az: v.az, photo: v.photo ? v.photo.id : null });
}
await session.close();
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, canvas.toBuffer('image/png'));
console.log(JSON.stringify({ ok: true, file: outFile, views: rows }));
