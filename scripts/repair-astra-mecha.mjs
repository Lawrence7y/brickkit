#!/usr/bin/env node
/**
 * 四翼机甲 · C 组修复实验（**未验收候选**；可重复执行；只读 A 稿，只写 out/astra-ab/c/model.brick.json）
 * =============================================================================
 * 起点（只读）：out/astra-ab/raw/model.brick.json —— A 组独立裸还原稿（96 件、19 步、
 *   4 组 subassemblies 静态斜装翼、无 mechanisms）。原稿 raw.json / README.md / check-kit.json
 *   只用来核对「A 的意图」，不复制任何零件坐标。
 *
 * 落盘：node scripts/repair-astra-mecha.mjs --write
 *   → out/astra-ab/c/model.brick.json（唯一产物；可用 ASTRA_OUT 覆盖路径做对照实验）
 *
 * ⚠ 本稿的定位（2026-12-14 复核后更正）：**未验收候选**，不是「已证实实物可转」。
 *   它只证明「在 BrickKit 的连接器抽象里，四翼的 bar 找到了一个同点同轴的 clip 受体」，
 *   从而把 8 件悬空 / 5 个连通块修成 1 个连通块、并让 4 条 hinge 机关通过 mech-* 审计。
 *   它**不**证明这套配件在实物上啮合、不证明能承受开合扭矩、也不证明与实拍同构。
 *   实物上更接近「真棘轮合页」的配对（44301 + 44302 同族合页板）另见
 *   scripts/repair-astra-mecha-v2.mjs / out/astra-ab/c2/。
 *
 * ── 修的三件事（每条都写清依据） ───────────────────────────────────────────────
 * R1 肩部 3D 穿模（A: 4 条 overlap error）
 *    A 在肩侧 x∈[-2.8,-2] 放了 4 块 30383（Hinge Plate 1×2 Locking with Single Finger On Top，
 *    目录 h=2 → 0.8 格厚），又把 3020（r68/r72，0.4 格厚）按 0.4 格层扣在它上面，于是
 *    r66×r68 / r67×r68 / r70×r72 / r71×r72 在 y=17 片上实体重叠 0.4 格。
 *    本脚本把这 4 块**原位**换成 4081b（Plate 1×1 with Light Ring，kind=clip，h=1 → 0.4 格厚）：
 *    位置 / 朝向 / 颜色 / 步骤全不动，只是「侧向铰指」换成「环状夹口」，重叠消失。
 * R2 四翼断连（A: 8 件 floating + 5 个连通块）
 *    A 的四翼（44302 Hinge Plate 1×2 with 2 Fingers，bar 连接器；+ 41769/41770 楔板）没有任何
 *    静件对手，44302 的 bar 悬空。本稿放 4081b（**Plate 1×1 with Light Ring，灯环板**）：
 *    目录给的 clips=[[0,0.4,1,"+z"]] 与 44302 的 bars=[[0,0.4,1.5,"x",0.45]] 在 up=∓x、
 *    翼根 rot0/180 下落到同一世界坐标 (±2.4,15.75,∓2.5)、同一竖直轴向，于是 BrickKit 的
 *    bar↔clip 匹配成立、连通图接上。
 *    **但这是「连接器抽象成立」，不是「实物可当棘轮合页」**：4081b 的环口是灯环，不是合页指，
 *    目录里也没有它的啮合齿/开合力证据；本稿的 hinge 只能算「可转接头的候选」，
 *    未经实物核对。真合页配对（44301 单指 + 44302 双指）见 v2 脚本。
 * R3 静态斜装姿态
 *    A 用 model.subassemblies[].restAngle=±45 表达「四翼静态斜装」。改成真铰链后，同一姿态
 *    改由 mechanisms[].restAngle/default=±45 表达（validate 与查看器同源口径：
 *    default > restAngle > range 下界），并写入实拍证据 photos id；C 不再保留 subassemblies
 *    字段，避免「同一姿态两条来源」。
 *
 * ── 未修的一项（如实记账；**不声称无解**） ─────────────────────────────────
 * 8 条 vertical-through-seam（x=±2 y7..17、z=±2 y7..22、x=±1 / z=±1 y10..17）。
 * 判据要求跨缝件的盒在平面两侧各伸 ≥0.1 格（src/core/audit/seam-core.js）。脚本里的
 * probeCrosser() 只复算了**本轮试过的三条路线**，结论都是「这条路不成立」：
 *   ① 4x4 板跨 x=±1（应修内缝）→ 与上机身壳 r35–r38 实体冲突；
 *   ② 侧装砖 3004 跨 x=±2（挂 r35 内侧凸点）→ 与可见肩板 r65 实体冲突；
 *   ③ 2 格宽平砖跨 x=±2 → 实体不冲突但整件外伸 0.6 格，改外轮廓。
 * **这三条探针只能说明「这三种补法不行」，不能证明「通缝无解」**：
 *   · 会藏在内部、完全不改外观的「拆隐藏芯架 + 2 格宽件穿缝」路线本轮未做（v2 脚本在试）；
 *   · 支架/异形件、错层、换墙件高（h=3 砖 + 1 片板）等路线也只在纸面推演，未逐条跑通。
 * 因此本节只记「C 稿留存 8 条通缝」，不记「不可能消除」。
 *
 * 约束：不改核心代码 / 测试 / 规范 / 其他工作文件；不新增任何绕过校验的标记
 * （A 稿自带的 8 处 allowFloat 原样保留，见报告 §4 的说明）；不提交、不委托。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';
import {
  mergeCatalogParts, validate, partConnectors, partBoxes, boxesCollide, unionBox,
} from '../src/core/core.js';
import { partsConnected } from '../src/core/connectors/matching.js';

// 仓库根按本文件位置解析（fileURLToPath 处理 Windows 盘符 / 空格 / UNC），不依赖 cwd
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const RAW = process.env.ASTRA_RAW || path.join(ROOT, 'out/astra-ab/raw/model.brick.json');
const OUT = process.env.ASTRA_OUT || path.join(ROOT, 'out/astra-ab/c/model.brick.json');

const catalog = {
  parts: mergeCatalogParts(readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts, readJSON(path.join(ROOT, 'catalog/parts.json')).parts),
  colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
};
const raw = readJSON(RAW);

// ── R1/R2：4 块 30383 → 4081b（原位替换；id/颜色/at/rot/up/step 全不动） ─────────────────────
const REPLACE = new Map([
  ['r66', { part: '4081b', at: [-2, 14.5, -2], rot: 180, up: '-x', note: 'R1/R2 左后翼静铰夹口（未验收候选：灯环板代合页指，连接器层面成立）' }],
  ['r67', { part: '4081b', at: [-2, 14.5, 1], rot: 0, up: '-x', note: 'R1/R2 左前翼静铰夹口（未验收候选）' }],
  ['r70', { part: '4081b', at: [2, 14.5, -2], rot: 180, up: '+x', note: 'R1/R2 右后翼静铰夹口（未验收候选）' }],
  ['r71', { part: '4081b', at: [2, 14.5, 1], rot: 0, up: '+x', note: 'R1/R2 右前翼静铰夹口（未验收候选）' }],
]);

const b = createBuilder({ catalog, meta: { ...raw.meta, name: '四翼机甲 · C 组修复实验' } });
// 按 step 顺序重建；同一 step 内保持 A 的原始顺序（与 A 的拼装顺序一致，可回放对比）
const ordered = raw.parts.slice().sort((x, y) => (x.step - y.step) || (raw.parts.indexOf(x) - raw.parts.indexOf(y)));
for (const p of ordered) {
  const spec = REPLACE.get(p.id);
  b.add(spec ? spec.part : p.part, p.color, {
    id: p.id,
    at: spec ? spec.at : p.at,
    rot: spec ? spec.rot : p.rot,
    ...(spec ? { up: spec.up } : (p.up ? { up: p.up } : {})),
    step: p.step,
    // A 稿自带的 8 处 allowFloat（灯柱）原样保留：这里的零件坐在 1×1 侧凸点砖的侧凸点上，
    // at 落在半格坐标（如 x=-3.9），validate 的「at 必须整数」只对非 SNOT 件成立，
    // 因此需要 A 原本就有的这个标记；它不是本脚本新增的，也不改变任何几何/连接判定。
    ...(p.allowFloat ? { allowFloat: true } : {}),
    ...(spec ? { note: spec.note } : {}),
  });
}

// ── R2/R3：四翼 = 4 个真实合页机关（pivot/axis 由 44302 的 bar 连接器算出，不手算） ──────────
function barOf(id) {
  const p = b.parts().find((q) => q.id === id);
  const bar = partConnectors(p, catalog.parts[p.part]).studs.find((s) => s.kind === 'bar');
  if (!bar) throw new Error(`${id}（${p.part}）没有 bar 连接器`);
  return bar;
}
const WINGS = [
  { id: 'wing_back_left', parts: ['r89', 'r90'], label: '左后翼（红 · 44302 双铰指 + 41769 楔板）', range: [0, 45], rest: 45 },
  { id: 'wing_front_left', parts: ['r91', 'r92'], label: '左前翼（红/深红 · 44302 + 41770）', range: [-45, 0], rest: -45 },
  { id: 'wing_back_right', parts: ['r93', 'r94'], label: '右后翼（蓝/黄 · 44302 + 41770）', range: [-45, 0], rest: -45 },
  { id: 'wing_front_right', parts: ['r95', 'r96'], label: '右前翼（黑/黄 · 44302 + 41769）', range: [0, 45], rest: 45 },
];
// 实拍证据：A 的 subassemblies 声明四翼静态斜装 ±45°，对应 six.photos.json 的外景/顶视图。
const WING_EVIDENCE = ['1792833393309', '1792833393279', '1792833393249', '1792833393211', '1792833393176'];
const mechanisms = WINGS.map((w) => {
  const bar = barOf(w.parts[0]);
  return {
    id: w.id,
    label: w.label,
    type: 'hinge',
    parts: w.parts,
    pivot: [bar.pos[0], bar.pos[1], bar.pos[2]],
    axis: [0, 1, 0],
    range: w.range,
    restAngle: w.rest,
    default: w.rest,
    evidence: WING_EVIDENCE,
  };
});

const model = b.model();
model.mechanisms = mechanisms;

// ── 验收（与 AGENTS.md 同口径：seam-audit + motion-audit 全开） ───────────────────────────────
const result = validate(model, catalog, { seamAudit: true, motionAudit: true, photos: null });
console.log('parts   ', model.parts.length);
console.log('errors  ', result.errors.length);
console.log('warnings', result.warnings.length);
for (const e of result.errors) console.log('  E', e.code, '—', e.msg);
for (const w of result.warnings) console.log('  W', w.code, '—', w.msg.slice(0, 90));
console.log('stats   ', JSON.stringify(result.stats));

// ── R3 记账：8 条通缝的三条候选路线（现场复算，供报告引用） ────────────────────────────────────
// 判据同 seam-core.js：跨缝件要求 盒在平面两侧各伸 > 0.1 格。这里只回答「能不能补」：
//   spans = 该候选横跨哪些缝平面；collides = 与哪些既有零件实体冲突；linked = 与哪些零件真实扣合。
function probeCrosser(part, at, rot, up) {
  const def = catalog.parts[part];
  const p = { id: '_probe', part, color: 0, at, rot, ...(up ? { up } : {}) };
  const boxes = partBoxes(p, def);
  const u = unionBox(boxes);
  const spans = [];
  for (const [axis, k] of [['x', -2], ['x', 2], ['z', -2], ['z', 2], ['x', -1], ['x', 1], ['z', -1], ['z', 1]]) {
    const lo = axis === 'x' ? u.x0 : u.z0, hi = axis === 'x' ? u.x1 : u.z1;
    if (lo < k - 0.1 && hi > k + 0.1) spans.push(`${axis}=${k}`);
  }
  const collides = [];
  const linked = [];
  for (const q of model.parts) {
    const qd = catalog.parts[q.part];
    if (boxesCollide(boxes, partBoxes(q, qd))) collides.push(q.id);
    else if (partsConnected(p, def, q, qd)) linked.push(q.id);
  }
  return { candidate: `${part} at=${JSON.stringify(at)} rot=${rot}${up ? ` up=${up}` : ''}`, spans, collides, linked };
}
console.log('--- seam crosser probes (evidence for "why 8 seams stay") ---');
for (const probe of [
  probeCrosser('3031', [-2, 17, -2], 0, null),      // ① 4×4 板：本应修 x=±1 / z=±1
  probeCrosser('3004', [-1, 17, -1], 90, '-x'),     // ② 侧装砖：本应修 x=±2（挂在 r35 内侧凸点）
  probeCrosser('3020', [-3, 10, -2], 0, null),      // ③ 2 格宽平砖：本应修 x=±2（但外扩 0.6 格）
]) console.log('  ', JSON.stringify(probe));

// ── 落盘 ────────────────────────────────────────────────────────────────────────────────────
if (process.argv.includes('--write') || process.env.ASTRA_WRITE === '1') {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(model, null, 2) + '\n');
  console.log('wrote', OUT);
}
