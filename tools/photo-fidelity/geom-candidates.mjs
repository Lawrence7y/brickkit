#!/usr/bin/env node
/**
 * 单变量几何候选（第八轮）：以普通上传生成的模型为对照，逐个只改一个几何量。
 *
 * 候选（每个都与对照**只差一个量**）：
 *   A rise-wing-1  只把两侧主翼整体抬高 1 片（翼展/翼形/纵向位置/颜色全不变）
 *   B shift-plusx  只把 +x 主翼向外平移 1 格（顶视残差指出的方向）
 *   C span-both   两侧主翼各加长 1 格（区分"整翼平移"与"左右收短"）
 *   D lower-center 只把中央机身顶面降低 1 片（仅在中央顶部有独立连续多覆盖时成立）
 *
 * 平移类改动若使翼失去下方支撑，会由 `validate` 直接报 floating —— 此时该候选
 * 必须如实标记为"需要随翼重搭支撑"，不得静默通过。
 *
 * 用法：
 *   node tools/photo-fidelity/geom-candidates.mjs --base <model.brick.json> --out-dir <dir> [--json]
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const baseFile = argOf('base');
const outDir = argOf('out-dir', 'out/photo-fidelity/round8/candidates');
if (!baseFile) { console.error('用法：node tools/photo-fidelity/geom-candidates.mjs --base <model> --out-dir <dir>'); process.exit(2); }

const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
const parts = base.parts.map((p) => ({ ...p, at: [...p.at] }));

/** 找出主翼件：模块名为 wings，或 id 属于 p025..p028 这类 41769/41770 */
function wingParts(list) {
  const out = [];
  for (const p of list) {
    const isWingPart = ['41769', '41770', '43722', '43723', '54383', '54384'].includes(String(p.part));
    const isWingModule = String(p.module || '').toLowerCase().includes('wing');
    if (isWingPart || isWingModule) out.push(p);
  }
  return out;
}

const wings = wingParts(parts);
const bySide = { '+x': [], '-x': [] };
for (const p of wings) {
  // 判侧：模型 X=13，中轴 6.5；at[0] >= 6.5 → +x
  (p.at[0] >= 6.5 ? bySide['+x'] : bySide['-x']).push(p);
}

function clone(list) { return list.map((p) => ({ ...p, at: [...p.at] })); }

const candidates = [];

// A：两侧主翼整体抬高 1 片
{
  const ps = clone(parts);
  let moved = 0;
  for (const p of wingParts(ps)) { p.at[1] += 1; moved++; }
  candidates.push({
    name: 'A-rise-wing-1',
    what: '两侧主翼整体抬高 1 片（翼展/翼形/纵向/颜色不变）',
    movedParts: wingParts(ps).map((p) => p.id),
    movedCount: moved,
    delta: { dy: 1 },
    parts: ps,
  });
}

// B：只把 +x 主翼向外平移 1 格
{
  const ps = clone(parts);
  let moved = 0;
  for (const p of wingParts(ps)) {
    if (bySide['+x'].some((w) => w.id === p.id)) { p.at[0] += 1; moved++; }
  }
  candidates.push({
    name: 'B-shift-plusx-out1',
    what: '+x 主翼整体向外平移 1 格（顶视残差方向）',
    movedParts: bySide['+x'].map((p) => p.id),
    movedCount: moved,
    delta: { dx: 1, side: '+x' },
    parts: ps,
  });
}

// C：两侧主翼各加长 1 格（向外平移翼尖件；这里用"整侧外移 1 格"近似加长，
//    因为本模型每侧只有 2 件翼，外移等价于延展）
{
  const ps = clone(parts);
  let moved = 0;
  for (const p of wingParts(ps)) {
    p.at[0] += (p.at[0] >= 6.5 ? 1 : -1);
    moved++;
  }
  candidates.push({
    name: 'C-span-both-plus1',
    what: '两侧主翼各向外扩 1 格（区分"整翼平移"与"左右收短"）',
    movedParts: wingParts(ps).map((p) => p.id),
    movedCount: moved,
    delta: { dx: 1, bothSides: true },
    parts: ps,
  });
}

// D：中央机身降低 1 片（把 y 最高的龙骨/中段件下移 1）
{
  const ps = clone(parts);
  const maxY = Math.max(...ps.map((p) => p.at[1]));
  const movers = ps.filter((p) => p.at[1] === maxY);
  for (const p of movers) p.at[1] -= 1;
  candidates.push({
    name: 'D-lower-center-1',
    what: `把 y=${maxY}（最高层）的 ${movers.length} 件整体下移 1 片`,
    movedParts: movers.map((p) => p.id),
    movedCount: movers.length,
    delta: { dy: -1 },
    parts: ps,
  });
}

fs.mkdirSync(outDir, { recursive: true });
const summary = [];
for (const c of candidates) {
  const model = { ...base, parts: c.parts };
  const dir = path.join(outDir, c.name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'model.brick.json');
  fs.writeFileSync(file, JSON.stringify(model, null, 2));
  summary.push({
    name: c.name, what: c.what, file: file.replace(/\\/g, '/'),
    movedCount: c.movedCount, movedParts: c.movedParts, delta: c.delta,
    parts: model.parts.length,
  });
}
fs.writeFileSync(path.join(outDir, 'candidates.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ ok: true, base: baseFile, wings: { '+x': bySide['+x'].map((p) => p.id), '-x': bySide['-x'].map((p) => p.id) }, candidates: summary }, null, 2));
