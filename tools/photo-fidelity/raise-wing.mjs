#!/usr/bin/env node
/**
 * 合法抬翼（第九轮）：把两侧翼面实际升高 1 片，同时保持翼展、翼号、平面位置与整机总高。
 *
 * 当前翼根的真实连接（round8 regen 实测）：
 *   p025 41770 at[0,0,8] rot270  y0..1   ← 翼底层（−x）
 *   p026 41770 at[1,1,8] rot270  y1..2   ← 翼上层（−x），靠凸点叠在 p025 上
 *   p027 41769 at[9,0,8] rot270  y0..1   ← 翼底层（+x）
 *   p028 41769 at[8,1,8] rot270  y1..2   ← 翼上层（+x）
 * 即：翼底层**与机腹板同一层 y=0**、在 X 方向并排，**没有任何竖向凸点把它连到机身**。
 * 所以直接 +1 片必然 floating（第八轮 A 组实测 floating 1 + overlap 4）。
 *
 * E 组做法：在 y=0 补一块 1×4 板作支承（正好占据翼底层原来的位置），再把翼抬到 y=1/2。
 *   → 翼面实际升高 1 片；翼号/翼展/平面位置不变；整机总高 15 片不变。
 *   → 代价：正/背视里翼的竖向厚度由 2 片变 3 片（底层支承+翼），这就是"支撑变化本身改变可见轮廓"。
 *
 * F 组（对照"只改支撑、翼高不变"）无法构造：支承必须占据翼底层当前所在的 y=0 体素，
 *   与翼底层完全重叠，不可能既加支承又不动翼高。故本工具只产 E，并在结果里写明该约束。
 *
 * 用法：node tools/photo-fidelity/raise-wing.mjs --base <model> --out <model>
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const baseFile = argOf('base');
const outFile = argOf('out');
if (!baseFile || !outFile) { console.error('用法：node tools/photo-fidelity/raise-wing.mjs --base <model> --out <model>'); process.exit(2); }

const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
const parts = base.parts.map((p) => ({ ...p, at: [...p.at] }));

const WING_IDS = ['p025', 'p026', 'p027', 'p028'];
const wingOf = (id) => parts.find((p) => p.id === id);
const wingStep = wingOf('p025')?.step ?? 1;

// 1) 两侧翼面整体上移 1 片
for (const id of WING_IDS) {
  const p = wingOf(id);
  if (!p) { console.error('缺少翼件 ' + id); process.exit(2); }
  p.at[1] += 1;
}

// 2) 在 y=0 补支承板（1×4 = 3710），正好落在翼底层原来的位置
//    这样翼底层(现 y=1) 的下方凸点由它接住，既合法又不改变平面位置
const supports = [
  { id: 'sup_wingL', part: '3710', color: wingOf('p025').color, at: [0, 0, 8], rot: 270, snot: 0, step: wingStep, module: 'wings', status: 'inferred', note: '第九轮抬翼支承：接住翼底层 p025（抬至 y=1）的下方凸点' },
  { id: 'sup_wingR', part: '3710', color: wingOf('p027').color, at: [9, 0, 8], rot: 270, snot: 0, step: wingStep, module: 'wings', status: 'inferred', note: '第九轮抬翼支承：接住翼底层 p027（抬至 y=1）的下方凸点' },
];
for (const s of supports) {
  if (parts.some((p) => p.id === s.id)) { console.error('支承件 id 冲突 ' + s.id); process.exit(2); }
  parts.push({ ...s, rootAt: [...s.at], up: '+y' });
}

const model = { ...base, parts };
fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
fs.writeFileSync(path.resolve(outFile), JSON.stringify(model, null, 2));

const out = {
  ok: true,
  base: baseFile, out: outFile,
  claimed: {
    wingRaisedPlates: 1,
    spanUnchanged: true,
    partNumbersUnchanged: WING_IDS,
    planPositionUnchanged: true,
    totalHeightPlates: Math.max(...base.parts.map((p) => p.at[1] + 3)),
  },
  movedWings: WING_IDS.map((id) => {
    const before = base.parts.find((p) => p.id === id);
    const after = wingOf(id);
    return { id, part: after.part, dy: after.at[1] - before.at[1], from: before.at, to: after.at };
  }),
  addedSupports: supports.map((s) => ({ id: s.id, part: s.part, at: s.at, rot: s.rot })),
  partsBefore: base.parts.length,
  partsAfter: model.parts.length,
  controlGroupF: {
    constructible: false,
    reason: '支承板必须占据翼底层当前所在的 y=0 体素；若翼高不变，支承与翼底层完全重叠，无法既加支承又不动翼高。因此"只改支撑、翼高不变"的配对组在本几何下不可构造，'
      + 'E 组相对基线的差异里，"翼面升高"与"支承增加 2 件（正/背视竖向厚度 2→3 片）"两者不可分离。',
  },
};
fs.writeFileSync(path.resolve(outFile).replace(/model\.brick\.json$/, 'raise-report.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
