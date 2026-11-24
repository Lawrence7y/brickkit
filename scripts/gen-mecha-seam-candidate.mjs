// 任务 B：机甲双足 z=1 接缝（seam-disconnected p03a/p04a + vertical-through-seam z=1,y1..8）
// 的**结构候选**生成器。不覆盖 examples/mecha.brick.json。
//
// 唯一改动：双足底座 z=1 平面两侧的两块同色 1×4 砖 p03a(3010,深蓝灰 72) + p04a(3010,72)
//   合并成 1 块 3001（2×4 Brick，同色 72）。外接矩形与原来完全一致（x -1..3, z 0..2, y 1..4），
//   因此外观包络与下游接口不变：p03/p04 两块 30414 侧凸点砖及其上的 p05/p06 护盾、之上的
//   p07/p08 合页基砖与 p09/p11 把柄板仍坐在同一高度。新砖由 builder/snapPart 扣在 p01(3020)
//   的凸点上，同时接住 p01 与 p02 两块底板，并用自己的顶面凸点接住 p07/p08 ——
//   跨接是真实凸点扣合，不是只把 warning 藏掉。
//
// 候选而非复原：该接缝是内部隐藏搭法，17 张原始照片（SHA-256 见
//   examples/mecha.reference.photos.json）没有任何一张能分辨「两块 1×4」与「一块 2×4」
//   （见 evidence/ 裁片与 REPORT.md）。新砖 status=uncertain，不主张与实物同一 BOM。
//
// 落位原则：不手写新坐标。新砖坐标只来自 snapPart；其余 86 件原样沿用源模型已验证 JSON
//   （脚本内逐件断言未被改动），候选整体再交 validate 复核穿模/支撑/步骤/机关。
//
// 用法：node scripts/gen-mecha-seam-candidate.mjs [--out <model.json>]
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createBuilder, countConnectionPairs } from '../src/core/builder.js';
import { mergeCatalogParts, partBoxes, partConnectors, snapPart, unionBox, validate } from '../src/core/core.js';

const OUT_DIR = 'out/optimization-round2-20261112/seam-candidate';
const args = process.argv.slice(2);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const OUT_MODEL = argOf('--out', OUT_DIR + '/mecha.seam-candidate.brick.json');

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const SOURCE = 'examples/mecha.brick.json';
const source = readJson(SOURCE);
const sourceSha = crypto.createHash('sha256').update(fs.readFileSync(SOURCE)).digest('hex');

const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};

const REMOVE = ['p03a', 'p04a'];
const CROSS = { id: 'p03b', part: '3001', color: 72 };
const CROSS_PARENT = 'p01';
const CROSS_EXPECT_AT = [-1, 1, 0];

const byId = new Map(source.parts.map((p) => [p.id, p]));
const p01 = byId.get(CROSS_PARENT);
const p02 = byId.get('p02');
if (!p01 || !p02) throw new Error('源模型缺少 p01/p02 底板，无法确定跨缝砖落位');

const probe = createBuilder({ catalog, meta: { name: 'seam-candidate-placement-probe', front: '+z' } });
for (const base of [p01, p02]) probe.add(base.part, base.color, { at: base.at, id: base.id, step: 1, module: base.module });
const crossDef = catalog.parts[CROSS.part];
if (!crossDef) throw new Error('零件 ' + CROSS.part + ' 不在目录中');

const probePart = { id: CROSS.id, part: CROSS.part, color: CROSS.color, at: [0, 0, 0], rot: 0, up: '+y' };
const parentDef = catalog.parts[p01.part];
const parentConn = partConnectors(p01, parentDef);
const crossConn = partConnectors(probePart, crossDef);
let placement = null;
for (const anchor of parentConn.studs) {
  for (const rec of crossConn.receptors) {
    let snapped;
    try { snapped = snapPart(p01, parentDef, anchor.index, probePart, crossDef, rec.index, {}); } catch { continue; }
    if (snapped.at.some((v, i) => Math.abs(v - CROSS_EXPECT_AT[i]) > 1e-6)) continue;
    placement = { on: p01.id, stud: anchor.index, receptor: rec.index };
    break;
  }
  if (placement) break;
}
if (!placement) throw new Error('在 ' + CROSS_PARENT + ' 的凸点上找不到能复现 ' + JSON.stringify(CROSS_EXPECT_AT) + ' 的 2×4 落位');

const crossBrick = probe.add(CROSS.part, CROSS.color, {
  ...placement, id: CROSS.id, step: 2, module: 'legs',
  status: 'uncertain',
  evidence: ['ref_1792834080053', 'ref_1792833393092'],
  note: '候选跨缝件：顶替 p03a+p04a 两块同色 1×4 砖，外包络相同；实物是否为一块 2×4 未经照片证明',
});
if (crossBrick.at.some((v, i) => Math.abs(v - CROSS_EXPECT_AT[i]) > 1e-6)) {
  throw new Error('跨缝砖落位 ' + JSON.stringify(crossBrick.at) + ' 与期望外包络 ' + JSON.stringify(CROSS_EXPECT_AT) + ' 不一致');
}

const model = JSON.parse(JSON.stringify(source));
const newParts = [];
const changeLog = [];
for (const p of source.parts) {
  if (p.id === 'p03a') {
    newParts.push(JSON.parse(JSON.stringify(crossBrick)));
    changeLog.push({ action: 'replace', removed: REMOVE.slice(), added: CROSS.id, part: CROSS.part, color: CROSS.color, at: crossBrick.at, placement });
    continue;
  }
  if (REMOVE.includes(p.id)) { changeLog.push({ action: 'drop', id: p.id, part: p.part, color: p.color, at: p.at }); continue; }
  newParts.push(p);
}
model.parts = newParts;

const afterById = new Map(model.parts.map((p) => [p.id, p]));
const changed = [];
for (const p of source.parts) {
  if (REMOVE.includes(p.id)) continue;
  if (JSON.stringify(p) !== JSON.stringify(afterById.get(p.id))) changed.push(p.id);
}
if (changed.length) throw new Error('候选意外改动了既有零件：' + changed.join(', '));

model.steps = JSON.parse(JSON.stringify(source.steps));
model.steps[1] = {
  ...model.steps[1],
  title: '双足 30414 侧凸点承重砖、跨缝 2×4 底砖与前后 2×2 护盾',
  note: '【候选改动】先用深蓝灰跨缝 2×4 砖（顶替原两块同色 1×4 基础砖，外包络相同）压住前后底板接缝，再装 30414 侧凸点砖；前足侧凸点扣黑色 2×2 光面板、后足侧凸点扣白色 2×2 光面板',
};
model.mechanisms = JSON.parse(JSON.stringify(source.mechanisms));
for (const mech of model.mechanisms) {
  if (!Array.isArray(mech.parts) || !mech.parts.includes('p03a')) continue;
  const next = [];
  for (const pid of mech.parts) {
    if (pid === 'p03a') { next.push(CROSS.id); continue; }
    if (pid === 'p04a') continue;
    next.push(pid);
  }
  mech.parts = next;
  mech.note = [mech.note, '【候选改动】' + CROSS.id + '(' + CROSS.part + ') 顶替原 p03a/p04a 两块 1×4；拆下路径与随行件不变。'].filter(Boolean).join(' ');
}
model.meta = {
  ...source.meta,
  name: '机甲实物重建 · 双足 z=1 跨缝 2×4 候选（未验收）',
  createdAt: '2026-11-12',
  candidateOf: 'mecha.brick.json',
  candidateSourceSha256: sourceSha,
  candidateStatus: 'uncertain',
  candidateScope: '仅把双足底座 z=1 处两块同色 1×4 砖（p03a/p04a）替换为一块 2×4 砖（p03b）；其余 86 件件号/颜色/坐标/步骤/机关不动。',
  description: '结构候选：双足底座 z=1 平面上两块同色 1×4 砖合成一块 2×4 砖，使该平面在 y 1..4 段被真实凸点跨接。原照片无法分辨该隐藏搭法，故不主张与实物同一 BOM，也未做视觉验收。',
  note: '候选文件，不是验收结论。p03b(3001,72) 由 builder/snap 落在 p01 凸点上，外包络与 p03a+p04a 完全一致；status=uncertain 表示「实物上是否真是一块 2×4 砖」未经照片证明。',
};

const defOf = (id) => catalog.parts[afterById.get(id).part];
const clutch = (aId, bId) => {
  const a = afterById.get(aId), b = afterById.get(bId);
  if (!a || !b) return null;
  return countConnectionPairs(partConnectors(a, defOf(aId)), defOf(aId), partConnectors(b, defOf(bId)), defOf(bId));
};
const clutchPairs = {};
for (const other of ['p01', 'p02', 'p03', 'p04', 'p07', 'p08']) clutchPairs[CROSS.id + '|' + other] = clutch(CROSS.id, other);
for (const other of ['p01', 'p02']) {
  for (const old of REMOVE) {
    const a = byId.get(old), b = byId.get(other);
    clutchPairs[old + '|' + other] = countConnectionPairs(partConnectors(a, catalog.parts[a.part]), catalog.parts[a.part], partConnectors(b, catalog.parts[b.part]), catalog.parts[b.part]);
  }
}

const result = validate(model, catalog, { seamAudit: true, motionAudit: true });
const STRUCTURAL = ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion'];
const structuralWarnings = result.warnings.filter((w) => STRUCTURAL.includes(w.code));
const envelope = unionBox(model.parts.flatMap((p) => partBoxes(p, catalog.parts[p.part])));

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_MODEL, JSON.stringify(model, null, 2) + '\n');
const placementsOut = {
  source: SOURCE, sourceSha256: sourceSha, output: OUT_MODEL,
  rule: '新砖坐标只来自 snapPart；其余零件 JSON 逐件与源模型一致（脚本内断言）',
  changes: changeLog, placement, crossBrickAt: crossBrick.at, clutchPairs,
};
fs.writeFileSync(OUT_DIR + '/builder-placements.json', JSON.stringify(placementsOut, null, 2) + '\n');
fs.writeFileSync(OUT_DIR + '/validate-candidate.raw.json', JSON.stringify(result, null, 2) + '\n');

console.log(JSON.stringify({
  output: OUT_MODEL,
  sourceSha256: sourceSha,
  parts: model.parts.length,
  sourceParts: source.parts.length,
  replaced: 'p03a+p04a -> ' + CROSS.id,
  crossBrickAt: crossBrick.at,
  placement,
  clutchPairs,
  errors: result.errors.length,
  warningCodes: result.warnings.map((w) => w.code),
  structuralWarnings: structuralWarnings.map((w) => w.code + ':' + (w.parts || []).join('+')),
  envelope,
  connectedComponents: result.stats && result.stats.connectedComponents,
}, null, 1));

if (result.errors.length) { console.error(JSON.stringify(result.errors.slice(0, 5), null, 1)); process.exit(1); }
