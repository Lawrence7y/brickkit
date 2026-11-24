#!/usr/bin/env node
/**
 * 底视定角 2×2 表（第十轮）：同一张 bottom_88 照片掩膜、同一 az/el/工作尺寸/渲染参数，
 * 对 regen 与 B 各按 **roll=90** 与 **roll=270** 只评一次（跳过四向择优）。
 *
 * 为什么需要这个工具：第九轮把 photos.json 里的 roll 改成 90/270 就以为锁住了角度，
 * 但 `--mode fixed` 的正式打分阶段永远在 4 个滚转角里挑最高分 —— 两个"不同角度"的格子
 * 各自挑到同一个最优角（regen 两次都选 90、B 两次都选 270），于是报告得出
 * "180° 翻转差异为 0" 的错误结论。本工具走 `runDiff({roll})` 的**锁滚转**分支，
 * 并在掩膜交接处留证（实际角度断言、旋转后掩膜 sha1、机头/机尾锚点坐标）。
 *
 * 用法：
 *   node tools/photo-fidelity/bottom-roll-2x2.mjs \
 *     --regen out/photo-fidelity/round8/regen/model.brick.json \
 *     --b     out/photo-fidelity/round8/candidates/B-shift-plusx-out1/model.brick.json \
 *     --photos out/photo-fidelity/baseline-local/photos.verified.json \
 *     --dir "D:/bingdown/黄灰小飞船" \
 *     --out-dir out/photo-fidelity/round10/bottom-2x2 [--w 640] [--no-white-rescue]
 *
 * 产物（每格一个子目录）：`<model>-roll<deg>/report.json` + `bottom_88.png`（同坐标三联叠图），
 * 以及汇总 `summary.json` / `table.md`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { runDiff } from '../../src/core/diff.js';
import { mergeCatalogParts } from '../../src/core/core.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

const regenFile = argOf('regen') || 'out/photo-fidelity/round8/regen/model.brick.json';
const bFile = argOf('b') || 'out/photo-fidelity/round8/candidates/B-shift-plusx-out1/model.brick.json';
const photosFile = argOf('photos') || 'out/photo-fidelity/baseline-local/photos.verified.json';
const photoDir = argOf('dir');
const outDir = argOf('out-dir', 'out/photo-fidelity/round10/bottom-2x2');
const width = Number(argOf('w', 640));
const whiteRescue = !has('no-white-rescue');
const photoId = argOf('photo', 'bottom_88');
if (!photoDir) { console.error('用法：node tools/photo-fidelity/bottom-roll-2x2.mjs --dir <照片目录> [--regen m] [--b m] [--photos json] [--out-dir d]'); process.exit(2); }

const curated = readJSON('catalog/parts.json').parts;
const ext = fs.existsSync('catalog/parts-ldraw.json') ? readJSON('catalog/parts-ldraw.json').parts : {};
const cat = { parts: mergeCatalogParts(ext, curated, {}), colors: readJSON('catalog/colors.json').colors, curated, ext };

// 单张照片清单：照片本身（掩膜、机位、主体框）一律取自既有清单，不在这里重算或改写。
const fullSet = readJSON(photosFile);
const photo = (fullSet.photos || []).find((p) => p.id === photoId);
if (!photo) { console.error(`照片清单里没有 ${photoId}`); process.exit(2); }
const photosSet = { ...fullSet, photos: [photo] };

// 机头/机尾锚点：模型 +z 端 = 机头（p079 11211 SNOT + p081 3023 侧装），-z 端 = 机尾（p080 + p082）。
// 这两个锚点在底视里都可见（实测 p079≈384px、p080≈256px），足以证明旋转是否把首尾对调。
const HANDOFF_ANCHORS = [
  { name: 'nose', parts: ['p079', 'p081'] },
  { name: 'tail', parts: ['p080', 'p082'] },
];

const models = [
  { name: 'regen', file: regenFile },
  { name: 'B', file: bFile },
];
const ROLLS = [90, 270];

fs.mkdirSync(outDir, { recursive: true });
const cells = [];
for (const m of models) {
  const model = readJSON(m.file);
  for (const roll of ROLLS) {
    const cellDir = path.join(outDir, `${m.name}-roll${roll}`);
    fs.mkdirSync(cellDir, { recursive: true });
    const report = await runDiff(model, cat, photosSet, photoDir, {
      outDir: cellDir, width, height: width, mode: 'fixed', roll,
      handoffAnchors: HANDOFF_ANCHORS,
      ...(whiteRescue ? { whiteRescue: true } : {}),
    });
    const row = report.photos.find((r) => r.id === photoId) || report.photos[0];
    const h = row.maskHandoff || null;
    const cell = {
      model: m.name,
      roll,
      dir: cellDir.replace(/\\/g, '/'),
      report: path.join(cellDir, 'report.json').replace(/\\/g, '/'),
      overlay: path.join(cellDir, `${photoId}.png`).replace(/\\/g, '/'),
      lockedRoll: report.lockedRoll ?? null,
      poseRendered: row.poseDecision?.rendered ?? null,
      bestRoll: row.bestRoll ?? null,
      poseCandidates: row.poseCandidates ?? null,
      handoffAssert: h?.assert ?? null,
      handoffDigest: h?.maskDigest ?? null,
      handoffExtremes: h?.extremes ?? null,
      anchors: h?.anchors ?? null,
      anchorsSource: h?.anchorsSource ?? null,
      iou: row.silhouetteIoU,
      iouUnnormalized: row.iouUnnormalized,
      iouPreRegistration: row.iouPreRegistration,
      registration: row.registration,
      peripheralIoU: row.peripheralIoU,
      photoSymmetry: row.photoSymmetry,
      renderSymmetry: row.renderSymmetry,
      symmetryAxes: row.symmetryAxes,
      chiralMismatch: row.chiralMismatch,
      jointScore: row.score,
      structureSim: row.structureSim,
      colorSim: row.colorSim,
      maskPath: row.maskPath,
      degraded: row.degraded,
      photoMaskDigest: row.maskDigest ?? null,
    };
    cells.push(cell);
    console.log(`[cell] ${m.name} roll=${roll} IoU=${row.silhouetteIoU?.toFixed(4)} pre=${row.iouPreRegistration?.toFixed(4)} reg=${row.registration?.reason} chiral=${row.chiralMismatch}`);
  }
}

// ---------------- 交叉断言：锁角生效 + 首尾对调 + 掩膜哈希随角度改变 ----------------
const problems = [];
for (const cell of cells) {
  if (cell.lockedRoll !== cell.roll) problems.push(`${cell.model} roll${cell.roll}: report.lockedRoll=${cell.lockedRoll}（锁角未生效）`);
  if (cell.poseRendered?.roll !== cell.roll) problems.push(`${cell.model} roll${cell.roll}: 实际渲染 roll=${cell.poseRendered?.roll}（≠ 请求）`);
  if (cell.handoffAssert && cell.handoffAssert.passed !== true) problems.push(`${cell.model} roll${cell.roll}: 交接断言失败`);
  if (!cell.handoffDigest?.sha1) problems.push(`${cell.model} roll${cell.roll}: 缺少交接掩膜哈希`);
}
const byModel = {};
for (const cell of cells) (byModel[cell.model] ||= {})[cell.roll] = cell;
for (const [name, pair] of Object.entries(byModel)) {
  if (pair[90] && pair[270]) {
    if (pair[90].handoffDigest?.sha1 === pair[270].handoffDigest?.sha1) {
      problems.push(`${name}: roll 90 与 270 的交接掩膜哈希相同（旋转可能未真正施加）`);
    }
    const nose = (c) => c.anchors?.find((a) => a.name === 'nose')?.maskPx ?? null;
    const tail = (c) => c.anchors?.find((a) => a.name === 'tail')?.maskPx ?? null;
    const n90 = nose(pair[90]), n270 = nose(pair[270]);
    const t90 = tail(pair[90]), t270 = tail(pair[270]);
    if (!n90 || !n270 || !t90 || !t270) {
      problems.push(`${name}: 缺少机头/机尾锚点坐标`);
    } else {
      // 底视 az=0：机头在 +z。roll=90 与 270 必须把「机头」放到横向相反的两侧。
      const swapX = (n90.x - t90.x) * (n270.x - t270.x) < 0;
      if (!swapX) problems.push(`${name}: 两次旋转没有把机头/机尾在横向上对调（90: nose.x=${n90.x} tail.x=${t90.x}; 270: nose.x=${n270.x} tail.x=${t270.x}）`);
    }
  }
}

// ---------------- 差值：固定模型只换角 / 固定角度只换模型 ----------------
const deltaOf = (a, b, key) => (a?.[key] == null || b?.[key] == null ? null : +(b[key] - a[key]).toFixed(6));
const deltas = {
  // 固定模型只换角：270 - 90
  angleEffect: {},
  // 固定角度只换模型：B - regen
  modelEffect: {},
};
for (const name of Object.keys(byModel)) {
  deltas.angleEffect[name] = {
    iou: deltaOf(byModel[name][90], byModel[name][270], 'iou'),
    iouUnnormalized: deltaOf(byModel[name][90], byModel[name][270], 'iouUnnormalized'),
    iouPreRegistration: deltaOf(byModel[name][90], byModel[name][270], 'iouPreRegistration'),
    peripheralIoU: deltaOf(byModel[name][90], byModel[name][270], 'peripheralIoU'),
    jointScore: deltaOf(byModel[name][90], byModel[name][270], 'jointScore'),
  };
}
for (const roll of ROLLS) {
  deltas.modelEffect[`roll${roll}`] = {
    iou: deltaOf(byModel.regen?.[roll], byModel.B?.[roll], 'iou'),
    iouUnnormalized: deltaOf(byModel.regen?.[roll], byModel.B?.[roll], 'iouUnnormalized'),
    iouPreRegistration: deltaOf(byModel.regen?.[roll], byModel.B?.[roll], 'iouPreRegistration'),
    peripheralIoU: deltaOf(byModel.regen?.[roll], byModel.B?.[roll], 'peripheralIoU'),
    jointScore: deltaOf(byModel.regen?.[roll], byModel.B?.[roll], 'jointScore'),
  };
}

const fmt = (v, n = 4) => (v == null || Number.isNaN(v) ? '—' : Number(v).toFixed(n));
const md = [];
md.push('# 底视定角 2×2 表（M10）');
md.push('');
md.push(`照片：\`${photo.file}\`（az=${photo.azimuth} el=${photo.elevation}，主体框 ${JSON.stringify(photo.subject)}；whiteRescue=${whiteRescue}）`);
md.push('');
md.push('| 模型 | roll | 请求=实际 | 交接掩膜 sha1 | 机头锚点(mask px) | 机尾锚点(mask px) | 原始 IoU(仅平移) | 配准前 IoU | 配准后 IoU | 配准 | peripheralIoU | photoSym(x/y) | renderSym(x/y) | chiral | jointScore |');
md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const c of cells) {
  const nose = c.anchors?.find((a) => a.name === 'nose')?.maskPx;
  const tail = c.anchors?.find((a) => a.name === 'tail')?.maskPx;
  const ps = c.symmetryAxes?.photo; const rs = c.symmetryAxes?.render;
  md.push(`| ${c.model} | ${c.roll} | ${c.handoffAssert?.passed ? '✅' : '✗'} | \`${(c.handoffDigest?.sha1 || '').slice(0, 12)}\` | ${nose ? `(${fmt(nose.x, 1)}, ${fmt(nose.y, 1)})` : '—'} | ${tail ? `(${fmt(tail.x, 1)}, ${fmt(tail.y, 1)})` : '—'} | ${fmt(c.iouUnnormalized)} | ${fmt(c.iouPreRegistration)} | ${fmt(c.iou)} | ${c.registration?.attempted ? (c.registration.adopted ? '执行·采纳' : '执行·未采纳') : '未执行'}（${c.registration?.reason || '—'}） | ${fmt(c.peripheralIoU)} | ${ps ? `${fmt(ps.x, 3)}/${fmt(ps.y, 3)}` : '—'} | ${rs ? `${fmt(rs.x, 3)}/${fmt(rs.y, 3)}` : '—'} | ${c.chiralMismatch ? '**true**' : 'false'} | ${fmt(c.jointScore)} |`);
}
md.push('');
md.push('## 差值');
md.push('');
md.push('| 对照 | Δ原始 IoU(仅平移) | Δ配准前 IoU | Δ配准后 IoU | ΔperipheralIoU | ΔjointScore |');
md.push('|---|---|---|---|---|---|');
for (const [name, d] of Object.entries(deltas.angleEffect)) {
  md.push(`| 固定模型 ${name}：270 − 90 | ${fmt(d.iouUnnormalized, 4)} | ${fmt(d.iouPreRegistration, 4)} | ${fmt(d.iou, 4)} | ${fmt(d.peripheralIoU, 4)} | ${fmt(d.jointScore, 4)} |`);
}
for (const [roll, d] of Object.entries(deltas.modelEffect)) {
  md.push(`| 固定角度 ${roll}：B − regen | ${fmt(d.iouUnnormalized, 4)} | ${fmt(d.iouPreRegistration, 4)} | ${fmt(d.iou, 4)} | ${fmt(d.peripheralIoU, 4)} | ${fmt(d.jointScore, 4)} |`);
}
md.push('');
md.push('## 交叉断言');
md.push(problems.length ? problems.map((p) => `- ❌ ${p}`).join('\n') : '- ✅ 锁角生效、实际角=请求角、90°/270° 交接掩膜哈希不同、机头/机尾锚点在两角之间横向对调');

const summary = {
  generatedAt: new Date().toISOString(),
  photo: { id: photo.id, file: photo.file, azimuth: photo.azimuth, elevation: photo.elevation, subject: photo.subject ?? null, whiteRescue },
  workSize: { width, maskHeight: 512 },
  regen: regenFile, B: bFile,
  anchors: HANDOFF_ANCHORS,
  cells,
  deltas,
  checks: { problems, ok: problems.length === 0 },
};
fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
fs.writeFileSync(path.join(outDir, 'table.md'), md.join('\n') + '\n');
console.log(md.join('\n'));
if (problems.length) {
  console.error('\n[断言失败]\n' + problems.join('\n'));
  process.exit(1);
}

