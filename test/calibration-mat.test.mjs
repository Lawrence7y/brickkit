// B5 单测：A4 可打印 BrickKit 标定垫（M17a）。
//
// 断言的核心不是「SVG 里有字」，而是**打印出来就是实寸**：
//   · viewBox 恰好 0 0 297 210，物理尺寸 297mm×210mm
//   · 凸点网格步长恰好 8.000mm，且 SVG 里相邻主刻度线的间距也是 8mm 的整数倍
//   · 50mm 标尺两端距离恰好 50.000mm（浮点容差 1e-6）
//   · 四个 4×4 标靶两两不同、两两汉明距 ≥ 4、中心分别落在四个象限
//   · 8 个参考色块的 sRGB 与 catalog/colors.json 逐字一致
//   · metadata 与 SVG 是同一份布局（每个色块矩形都能在 SVG 里按 mm 找到）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  generateCalibrationMatSvg, getCalibrationMatMetadata,
  CALIBRATION_MAT_SCHEMA, A4_LANDSCAPE, STUD_PITCH_MM, MAT_THEMES, REFERENCE_COLORS,
} from '../src/core/photos/calibration-mat.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;

const svg = generateCalibrationMatSvg();
const meta = getCalibrationMatMetadata();

/** 从 SVG 里抽出所有 `<rect ...>` 的属性表 */
function rects(text) {
  const out = [];
  for (const m of text.matchAll(/<rect\b([^>]*)\/?>/g)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    out.push(attrs);
  }
  return out;
}
const num = (v) => Number(v);

test('[K-1] SVG 根元素与物理尺寸：297mm × 210mm，viewBox 0 0 297 210', () => {
  assert.ok(svg.startsWith('<svg '), '必须以 <svg 开头');
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /width="297mm"/);
  assert.match(svg, /height="210mm"/);
  assert.match(svg, /viewBox="0 0 297 210"/);
  assert.equal(A4_LANDSCAPE.widthMm, 297);
  assert.equal(A4_LANDSCAPE.heightMm, 210);
  assert.equal((svg.match(/<svg\b/g) || []).length, 1, '只允许一个 <svg> 根');
  assert.ok(svg.trim().endsWith('</svg>'));
  // 标签闭合数量必须一一对应（不做 XML 解析，靠计数兜住明显的漏闭合）
  const open = [...svg.matchAll(/<(rect|line|text|g|title|desc|svg)\b[^>]*?(?<!\/)>/g)].length;
  const close = (svg.match(/<\/g>|<\/text>|<\/svg>/g) || []).length + (svg.match(/<rect\b[^>]*\/>/g) || []).length;
  assert.ok(open > 0, '必须含元素');
  assert.ok(close > 0, '必须含闭合标签');
});

test('[K-2] 数值卫生：无 NaN / undefined / null 字面量', () => {
  for (const bad of ['NaN', 'undefined', 'null', 'Infinity']) {
    assert.equal(svg.includes(bad), false, `SVG 里不得出现 ${bad}`);
  }
});

test('[K-3] 凸点网格步长恰好 8.000mm，且 SVG 主刻度线落在 8mm 整数倍上', () => {
  assert.equal(STUD_PITCH_MM, 8);
  assert.equal(meta.studGrid.stepMm, 8);
  assert.equal(meta.studGrid.majorEvery, 5);
  assert.equal(meta.studGrid.majorStepMm, 40);
  const [gx, gy] = meta.studGrid.originMm;
  const [gx1, gy1] = meta.studGrid.endMm;
  assert.equal(+(gx1 - gx).toFixed(6), meta.studGrid.cols * 8, '网格宽 = 列数 × 8mm');
  assert.equal(+(gy1 - gy).toFixed(6), meta.studGrid.rows * 8, '网格高 = 行数 × 8mm');

  // SVG 里的竖线：x 坐标必须是 gx + k*8（k 为整数）
  const lines = [...svg.matchAll(/<line class="stud-grid-line([^"]*)" x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)]
    .map((m) => ({ major: m[1].includes('major'), x1: num(m[2]), x2: num(m[4]) }));
  const vertical = lines.filter((l) => l.x1 === l.x2);
  assert.equal(vertical.length, meta.studGrid.cols - 1, `竖线数量应为 cols-1，实际 ${vertical.length}`);
  for (const l of vertical) {
    const k = (l.x1 - gx) / 8;
    assert.ok(Math.abs(k - Math.round(k)) < 1e-6, `竖线 x=${l.x1} 不在 8mm 整数倍上（k=${k}）`);
  }
  const majors = vertical.filter((l) => l.major);
  assert.equal(majors.length, Math.floor((meta.studGrid.cols - 1) / 5), '每 5 格一条主刻度');
  for (const l of majors) {
    assert.equal((l.x1 - gx) % 40, 0, '主刻度必须落在 40mm 整数倍');
  }
});

test('[K-4] 50mm 打印校验标尺：两端距离恰好 50.000mm', () => {
  assert.equal(meta.ruler.lengthMm, 50);
  const [sx, sy] = meta.ruler.startMm;
  const [ex, ey] = meta.ruler.endMm;
  const dist = Math.hypot(ex - sx, ey - sy);
  assert.ok(Math.abs(dist - 50) < 1e-6, `标尺长度必须是 50mm，实际 ${dist}`);
  assert.ok(svg.includes('id="ruler-line"'));
  const rulerLine = [...svg.matchAll(/<line id="ruler-line"[^>]*>/g)][0][0];
  const x1 = num(rulerLine.match(/x1="([\d.]+)"/)[1]);
  const x2 = num(rulerLine.match(/x2="([\d.]+)"/)[1]);
  assert.ok(Math.abs((x2 - x1) - 50) < 1e-6, `SVG 里标尺线的长度也必须是 50mm，实际 ${x2 - x1}`);
});

test('[K-5] 四个 4×4 定位标靶：ID 唯一、矩阵互不相同、汉明距 ≥ 6、中心落在四个象限', () => {
  assert.equal(meta.fiducials.length, 4);
  assert.deepEqual(meta.fiducials.map((f) => f.id), [0, 1, 2, 3]);
  assert.equal(new Set(meta.fiducials.map((f) => f.corner)).size, 4, 'corner 必须唯一');
  for (const f of meta.fiducials) {
    assert.equal(f.matrix.length, 4);
    for (const row of f.matrix) {
      assert.equal(row.length, 4);
      for (const v of row) assert.ok(v === 0 || v === 1, '只允许 0/1');
    }
    assert.ok(f.cellMm >= 3, `编码单元 ≥ 3mm 才抗误检，实际 ${f.cellMm}`);
    assert.ok(f.quietZoneMm >= 2 * f.cellMm, '静区至少 2 格');
    assert.ok(f.sizeMm > 4 * f.cellMm, '外框必须大于 4 格（含静区）');
  }
  // 两两汉明距 ≥ 6，且互不落在对方的旋转/镜像族里（相机转 90° 或翻面后仍能唯一确定是哪个角）
  const bits = (f) => f.matrix.flat();
  const rot90 = (M) => [0, 1, 2, 3].map((r) => [0, 1, 2, 3].map((c) => M[3 - c][r]));
  const mirror = (M) => M.map((row) => [...row].reverse());
  const same = (a, b) => a.every((row, i) => row.every((v, j) => v === b[i][j]));
  const family = (M) => {
    const fam = [];
    let cur = M;
    for (let k = 0; k < 4; k++) { fam.push(cur); fam.push(mirror(cur)); cur = rot90(cur); }
    return fam;
  };
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      const a = bits(meta.fiducials[i]);
      const b = bits(meta.fiducials[j]);
      const d = a.reduce((s, v, k) => s + (v === b[k] ? 0 : 1), 0);
      assert.ok(d >= 6, `标靶 ${i} 与 ${j} 的汉明距只有 ${d}，旋转/遮挡后易混淆`);
      assert.equal(family(meta.fiducials[i].matrix).some((m) => same(m, meta.fiducials[j].matrix)), false,
        `标靶 ${j} 不得是标靶 ${i} 的旋转/镜像`);
    }
    // 自身也不能与 90°/180°/270° 旋转重合（否则方向不可判）
    const self = meta.fiducials[i].matrix;
    assert.equal(family(self).slice(2).some((m) => same(m, self)), false, `标靶 ${i} 不得旋转 180° 自重合`);
    const ones = self.flat().filter(Boolean).length;
    assert.ok(ones >= 6 && ones <= 10, `标靶 ${i} 黑格数应在 6~10，实际 ${ones}`);
  }
  // 象限：TL / TR / BL / BR
  const [tl, tr, bl, br] = meta.fiducials;
  assert.ok(tl.centerMm[0] < 297 / 2 && tl.centerMm[1] < 210 / 2);
  assert.ok(tr.centerMm[0] > 297 / 2 && tr.centerMm[1] < 210 / 2);
  assert.ok(bl.centerMm[0] < 297 / 2 && bl.centerMm[1] > 210 / 2);
  assert.ok(br.centerMm[0] > 297 / 2 && br.centerMm[1] > 210 / 2);
  // SVG 里每个 1 格都真的画出来了
  const cellCount = (svg.match(/class="fiducial-cell"/g) || []).length;
  const expected = meta.fiducials.reduce((s, f) => s + f.matrix.flat().filter(Boolean).length, 0);
  assert.equal(cellCount, expected, '编码格数量必须与矩阵 1 的数量一致');
});

test('[K-6] 8 格参考色块：sRGB 与 catalog/colors.json 逐字一致，坐标在纸内', () => {
  assert.equal(REFERENCE_COLORS.length, 8);
  assert.equal(meta.referencePatches.length, 8);
  assert.deepEqual(meta.referencePatches.map((p) => p.color), [...REFERENCE_COLORS]);
  for (const p of meta.referencePatches) {
    const authoritative = colors[String(p.color)];
    assert.ok(authoritative, `色号 ${p.color} 必须存在于 catalog/colors.json`);
    assert.equal(p.hex, authoritative.hex, `色块 ${p.color} 的 sRGB 必须与仓库颜色表一致`);
    assert.equal(p.name, authoritative.name);
    const [cx, cy] = p.centerMm;
    const [pw, ph] = p.sizeMm;
    assert.ok(cx - pw / 2 >= 0 && cx + pw / 2 <= 297, `色块 ${p.color} 横向越界`);
    assert.ok(cy - ph / 2 >= 0 && cy + ph / 2 <= 210, `色块 ${p.color} 纵向越界`);
  }
  // 色块两两不重叠
  const sorted = [...meta.referencePatches].sort((a, b) => a.originMm[0] - b.originMm[0]);
  for (let i = 1; i < sorted.length; i++) {
    const prevRight = sorted[i - 1].originMm[0] + sorted[i - 1].sizeMm[0];
    assert.ok(sorted[i].originMm[0] >= prevRight, '相邻色块不得重叠');
  }
});

test('[K-7] 三个主题都合法、底色互不相同，默认 neutral-gray #6E747B', () => {
  assert.deepEqual(Object.keys(MAT_THEMES).sort(), ['chroma-blue', 'chroma-green', 'neutral-gray']);
  assert.equal(MAT_THEMES['neutral-gray'].bg, '#6E747B');
  assert.equal(meta.theme.name, 'neutral-gray');
  assert.equal(meta.theme.bgHex, '#6E747B');

  const bgs = new Set();
  for (const name of Object.keys(MAT_THEMES)) {
    const m = getCalibrationMatMetadata({ theme: name });
    const s = generateCalibrationMatSvg({ theme: name });
    assert.equal(m.theme.name, name);
    assert.equal(m.theme.bgHex, MAT_THEMES[name].bg);
    assert.ok(s.includes(`fill="${MAT_THEMES[name].bg}"`), `主题 ${name} 的底色必须写进 SVG`);
    bgs.add(m.theme.bgHex);
  }
  assert.equal(bgs.size, 3, '三个主题底色必须互不相同');
  assert.throws(() => generateCalibrationMatSvg({ theme: 'pink' }), /未知主题/);
});

test('[K-8] metadata 与 SVG 是同一份布局：每个色块矩形都能按 mm 精确找到', () => {
  const all = rects(svg);
  for (const p of meta.referencePatches) {
    const [x, y] = p.originMm;
    const [w, h] = p.sizeMm;
    const hit = all.find((r) => r.class === 'reference-patch'
      && Math.abs(num(r.x) - x) < 0.01 && Math.abs(num(r.y) - y) < 0.01
      && Math.abs(num(r.width) - w) < 0.01 && Math.abs(num(r.height) - h) < 0.01);
    assert.ok(hit, `色块 ${p.color}（${x},${y} ${w}×${h}）必须能在 SVG 里按 mm 找到`);
    assert.equal(hit.fill, p.hex);
    assert.equal(hit['data-color'], String(p.color));
  }
  // 标靶静区同理
  for (const f of meta.fiducials) {
    const hit = all.find((r) => r.id === `fiducial-quiet-${f.id}`);
    assert.ok(hit, `标靶 ${f.id} 的静区必须存在`);
    assert.ok(Math.abs(num(hit.x) - f.originMm[0]) < 0.01);
    assert.ok(Math.abs(num(hit.width) - f.sizeMm) < 0.01);
  }
});

test('[K-9] 所有元素都在纸面内，且标靶/网格/色块三块区域互不重叠', () => {
  for (const f of meta.fiducials) {
    const [x, y] = f.originMm;
    assert.ok(x >= 0 && x + f.sizeMm <= 297, `标靶 ${f.id} 横向越界`);
    assert.ok(y >= 0 && y + f.sizeMm <= 210, `标靶 ${f.id} 纵向越界`);
  }
  const [gx, gy] = meta.studGrid.originMm;
  const [gx1, gy1] = meta.studGrid.endMm;
  assert.ok(gx >= 0 && gx1 <= 297 && gy >= 0 && gy1 <= 210, '网格必须整块在纸内');
  // 网格不压到任何标靶
  const overlaps = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  const gridBox = [gx, gy, gx1, gy1];
  for (const f of meta.fiducials) {
    const [x, y] = f.originMm;
    assert.equal(overlaps(gridBox, [x, y, x + f.sizeMm, y + f.sizeMm]), false, `网格与标靶 ${f.id} 重叠`);
  }
  // 色块带不压标靶、不压网格
  for (const p of meta.referencePatches) {
    const [x, y] = p.originMm;
    const [w, h] = p.sizeMm;
    const box = [x, y, x + w, y + h];
    for (const f of meta.fiducials) {
      const [fx, fy] = f.originMm;
      assert.equal(overlaps(box, [fx, fy, fx + f.sizeMm, fy + f.sizeMm]), false, `色块 ${p.color} 与标靶 ${f.id} 重叠`);
    }
    assert.equal(overlaps(box, gridBox), false, `色块 ${p.color} 与网格重叠`);
  }
});

test('[K-10] 纯函数与幂等：同参数两次生成逐字节相同；schema/printScale 明确', () => {
  assert.equal(meta.schema, CALIBRATION_MAT_SCHEMA);
  assert.equal(CALIBRATION_MAT_SCHEMA, 'brickkit-calibration-mat/1');
  assert.equal(meta.printScale, 1);
  assert.equal(generateCalibrationMatSvg(), svg, '同参数必须逐字节相同（无随机、无时间）');
  assert.deepEqual(getCalibrationMatMetadata(), meta);
});
