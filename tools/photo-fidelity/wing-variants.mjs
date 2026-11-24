/**
 * B5 受控变体实测 + E 阶段独立合成回归。
 *
 * 用**自绘的合成俯视图**（已知布局）验证「照片改变 ⇒ 主翼证据改变」：
 *   · 主翼整体前移 / 后移        ⇒ rootZ 区间同比移动
 *   · 仅单侧换色（两侧都高纯度）  ⇒ 该侧颜色分侧保留，不再被统一抹平
 *   · 移除一侧翼尖              ⇒ 该侧 span 减小
 *   · 改名 / 换目录 / 调换清单顺序 ⇒ 语义结果不变（不依赖样例名与顺序）
 *
 * 合成图与真实实物无关，故结论只证明「提取器行为正确」，不证明「实物还原精度」；
 * 实物精度见 tools/photo-fidelity/wing-metrics.mjs 的标注误差表。
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { mergeCatalogParts } from '../../src/core/core.js';
import { extractWingEvidence } from '../../src/core/convert/wing-evidence.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const outDir = path.join(ROOT, 'out/photo-fidelity/baseline-local/variants');
fs.mkdirSync(outDir, { recursive: true });

const CAT = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts || {},
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts || {},
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors || {},
};

// 画布必须比掩膜工作分辨率（约 768×512）**更大**：否则 extractPhotoMask 会把图放大，
// 插值抹平边界导致前景洪泛失败（实测 600×400 → fgRatio 0.0038、掩膜降级）。
const S = 3;
const W = 600 * S, H = 400 * S;
const BODY = { y0: 150 * S, y1: 250 * S };              // 机身横向范围（照片 y）
const SHIP = { x0: 60 * S, x1: 540 * S };               // 机身纵向范围（照片 x）
const SUBJECT = [SHIP.x0 / W, (BODY.y0 - 110 * S) / H, (SHIP.x1 - SHIP.x0) / W, (BODY.y1 + 110 * S - (BODY.y0 - 110 * S)) / H];

/**
 * 画一艘合成飞船的俯视图。
 * @param {object} o
 *  - wingX       主翼根弦中心（照片 x 像素）
 *  - chord       根弦长度（像素）
 *  - span        单侧外伸（像素）
 *  - bodyColor   机身色 [r,g,b]
 *  - topColor    +x 侧（照片下侧）翼面色
 *  - leftColor   -x 侧（照片上侧）翼面色，默认同 topColor
 *  - trimPlusX   是否截短 +x 侧翼尖（span 减小 60%）
 */
async function drawShip(o) {
  const {
    wingX, chord = 80 * S, span = 130 * S, bodyColor = [120, 120, 130],
    topColor = [240, 240, 240], leftColor = null, trimPlusX = false,
  } = o;
  const raw = Buffer.alloc(W * H * 4, 255);
  const set = (x, y, c) => {
    const xi = Math.round(x), yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= W || yi >= H) return;
    const i = (yi * W + xi) * 4;
    raw[i] = c[0]; raw[i + 1] = c[1]; raw[i + 2] = c[2]; raw[i + 3] = 255;
  };
  // 机身：纵向长条 + 中段加宽（避免"整幅都是一条"，让中位跨度落在机身上）
  for (let y = BODY.y0; y < BODY.y1; y++) for (let x = SHIP.x0; x < SHIP.x1; x++) set(x, y, bodyColor);
  for (let y = 170 * S; y < 230 * S; y++) for (let x = SHIP.x0 + 40 * S; x < SHIP.x1 - 40 * S; x++) set(x, y, bodyColor);
  // 两侧楔形主翼：根部在机身外沿，向两侧收窄
  const halfChordRoot = chord / 2;
  const drawWing = (dir, color, spanPx) => {
    for (let d = 0; d < spanPx; d++) {
      const t = d / spanPx;                       // 0 = 根部，1 = 翼尖
      const half = halfChordRoot * (1 - 0.65 * t);
      const y = dir < 0 ? BODY.y0 - d : BODY.y1 + d;
      for (let x = wingX - half; x <= wingX + half; x++) set(x, y, color);
    }
  };
  drawWing(-1, leftColor || topColor, span);
  drawWing(+1, topColor, trimPlusX ? span * 0.4 : span);
  return sharp(raw, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
}

async function measure(name, buf, { rename = false, reorder = false } = {}) {
  const dir = path.join(outDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'top.png'), buf);
  const id = rename ? 'zz_arbitrary_name' : 'top_synth';
  const photos = [{ id, file: 'top.png', kind: 'exterior', azimuth: 0, elevation: 88, roll: -90, width: W, height: H, subject: SUBJECT }];
  if (reorder) photos.unshift({ id: 'aaa_other', file: 'top.png', kind: 'detail', azimuth: 0, elevation: 0, width: W, height: H });
  const photoSet = { format: 'brickbuild-photos', version: '0.2', photos };
  fs.writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(photoSet, null, 2));
  const ev = await extractWingEvidence({
    photoSet, photoDir: dir, dims: { xStuds: 13, zStuds: 22, yPlates: 15 }, catalog: CAT, opts: { whiteRescue: false },
  });
  const per = {};
  for (const s of ['-x', '+x']) {
    const v = ev.sides?.[s];
    per[s] = v ? {
      rootZ: [+v.rootZ0.toFixed(2), +v.rootZ1.toFixed(2)],
      chordStuds: v.chordStuds, spanStuds: v.spanStuds,
      taper: v.taperRatio, tipLeans: v.tipLeans,
    } : null;
  }
  return {
    usablePhotos: (ev.planPhotos || []).filter((p) => p.usable).length,
    perSide: per,
    chosen: Object.fromEntries(Object.entries(ev.chosen || {}).map(([k, v]) => [k, v ? { part: v.part, topColor: v.topColor, underColor: v.underColor } : null])),
    warnings: ev.warnings,
  };
}

const results = {};
results['00-mid'] = await measure('synth-00-mid', await drawShip({ wingX: 300 * S }));
results['01-fore'] = await measure('synth-01-fore', await drawShip({ wingX: 200 * S }));
results['02-aft'] = await measure('synth-02-aft', await drawShip({ wingX: 400 * S }));
results['03-one-side-recolor'] = await measure('synth-03-one-side-recolor',
  await drawShip({ wingX: 300 * S, topColor: [200, 40, 40], leftColor: [240, 240, 240] }));
results['04-trim-tip'] = await measure('synth-04-trim-tip', await drawShip({ wingX: 300 * S, trimPlusX: true }));
results['05-renamed'] = await measure('synth-05-renamed', await drawShip({ wingX: 300 * S }), { rename: true });
results['06-reordered'] = await measure('synth-06-reordered', await drawShip({ wingX: 300 * S }), { reorder: true });

fs.writeFileSync(path.join(outDir, 'wing-variants.json'), JSON.stringify(results, null, 2));

const brief = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, {
  usable: v.usablePhotos,
  '-x': v.perSide['-x'] && `z${v.perSide['-x'].rootZ.join('..')} span${v.perSide['-x'].spanStuds} color${v.chosen['-x']?.topColor}`,
  '+x': v.perSide['+x'] && `z${v.perSide['+x'].rootZ.join('..')} span${v.perSide['+x'].spanStuds} color${v.chosen['+x']?.topColor}`,
  parts: [v.chosen['-x']?.part, v.chosen['+x']?.part].join('/'),
  warnings: (v.warnings || []).length,
}]));
console.log(JSON.stringify(brief, null, 2));
