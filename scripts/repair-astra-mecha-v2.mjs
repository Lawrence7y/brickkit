#!/usr/bin/env node
/**
 * 四翼机甲 · C2 候选（44301 + 44302 真合页族 + 隐藏芯架拆分）+ 通缝实验台
 * =============================================================================
 * 与 C 稿（out/astra-ab/c/，4081b 灯环板）的关系：
 *   · C  稿：**未验收候选**。用 4081b（Plate 1×1 with Light Ring，灯环板）当夹口，
 *            只证明 BrickKit 连接器层面的 bar↔clip 同点同轴；灯环不是合页指，**不能**
 *            据此声称「已证实的 44302 棘轮配件」。实物未拼、无啮合/扭矩证据。
 *   · C2 稿（本脚本）：同一位置换成 **44301 + 44302** —— LEGO 同族合页板
 *            （44301「1×2 单指端」+ 44302「1×2 双指端」），这才是实物上会互相啮合的
 *            棘轮合页配对。代价：44301 是 1×2（2 格长），占掉 r65/r69 的位置。
 *
 * 本稿额外做了一件 C 稿没做的事：**拆隐藏芯架**（CORE_SPLIT）。
 *   C 稿结论写的是「三条探针 → 通缝补不上」，那只是三条路线不成立；本脚本把
 *   「把 1 格厚的 22885 墙在某个 5 片带里换成 2 格宽件穿缝、内核让位」这条路线**真的搭出来**：
 *   四条跨缝件在 2×2 内核里成风车布置（各占「1 环格 + 1 芯格」），内核 3 件让位，
 *   四个转角环格补 1×1×3 片小塔以免外观开洞。
 *   实测：**通缝 8 → 4**（只剩 x=±2 / z=±2 四个外缝），0 error，部件数 96 → 113（全部在内部）。
 *
 * 用法与产物配对（**模型文件 / 校验报告 / diff 目录三者必须同名配对**）：
 *
 *   # ① 默认 96 件主候选（44301+44302，不拆芯架）
 *   node scripts/repair-astra-mecha-v2.mjs --plain --write
 *     → out/astra-ab/c2/model.brick.json              （96 件）
 *   node cli/brickkit.mjs validate out/astra-ab/c2/model.brick.json \
 *     --photos out/astra-ab/raw/six.photos.json --seam-audit --motion-audit --pretty \
 *     > out/astra-ab/c2/validate.json               （0 error / 8 通缝）
 *   node cli/brickkit.mjs diff out/astra-ab/c2/model.brick.json \
 *     --photos out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
 *     --mode fixed --roll 0 --out-dir out/astra-ab/c2/six
 *
 *   # ② 113 件变体（同一铰链 + 拆隐藏芯架）
 *   ASTRA_OUT2=out/astra-ab/c2/model.split.brick.json node scripts/repair-astra-mecha-v2.mjs --write
 *     → out/astra-ab/c2/model.split.brick.json         （113 件）
 *   node cli/brickkit.mjs validate out/astra-ab/c2/model.split.brick.json \
 *     --photos out/astra-ab/raw/six.photos.json --seam-audit --motion-audit --pretty \
 *     > out/astra-ab/c2/validate.split.json         （0 error / 4 通缝）
 *   node cli/brickkit.mjs diff out/astra-ab/c2/model.split.brick.json \
 *     --photos out/astra-ab/raw/six.photos.json --dir out/astra-ab/photos \
 *     --mode fixed --roll 0 --out-dir out/astra-ab/c2/six-split
 *
 *   # ③ 只跑校验/实验、不写盘（打印 variant 与统计，便于对照）
 *   node scripts/repair-astra-mecha-v2.mjs              # = --plain 的校验（96 件口径）
 *   node scripts/repair-astra-mecha-v2.mjs --seams      # E0–E5 通缝实验台，逐条 validate
 *
 * 注意：不加 --plain 时脚本构建的是 **113 件拆分变体**；它与 model.brick.json（96 件）不是同一个模型，
 *   落盘时一定要用 ASTRA_OUT2 指到 model.split.brick.json，校验报告用 validate.split.json，
 *   diff 用 six-split/。历史上出现过「validate.json 装的是 113 件、model.brick.json 是 96 件」的错配，
 *   本节命令即为修正后的唯一口径。
 *
 * 不变式：只读 A 稿与目录；无随机/时间戳/网络；不写前置依赖文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate, partConnectors } from '../src/core/core.js';

// 仓库根按本文件位置解析（fileURLToPath 处理 Windows 盘符 / 空格 / UNC），不依赖 cwd
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const RAW = process.env.ASTRA_RAW || path.join(ROOT, 'out/astra-ab/raw/model.brick.json');
const OUT = process.env.ASTRA_OUT2 || path.join(ROOT, 'out/astra-ab/c2/model.brick.json');
const catalog = {
  parts: mergeCatalogParts(readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts, readJSON(path.join(ROOT, 'catalog/parts.json')).parts),
  colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
};
const raw = readJSON(RAW);
const ARGS = process.argv.slice(2);
// 产物配对：模型文件名决定配套校验/diff 文件名（避免「validate.json 装 113 件、model.brick.json 是 96 件」的错配）
const OUT_DIR = path.dirname(OUT);
const OUT_NAME = path.basename(OUT);
const IS_SPLIT_OUT = /\.split\./.test(OUT_NAME);
const DO_SEAMS = ARGS.includes('--seams');
const CORE_SPLIT = !ARGS.includes('--plain');
// 本变体的「规范产物三件套」：模型 / 校验 / diff 目录同名配对（与是否设置 ASTRA_OUT2 无关）
const CANON_MODEL = path.join(OUT_DIR, CORE_SPLIT ? 'model.split.brick.json' : 'model.brick.json');
const CANON_VALIDATE = path.join(OUT_DIR, CORE_SPLIT ? 'validate.split.json' : 'validate.json');
const CANON_DIFF = path.join(OUT_DIR, CORE_SPLIT ? 'six-split' : 'six');

// ── 1) 肩部铰叶：4× 30383（0.8 格厚 / 无连接器）→ 44301（0.4 格厚 / 真合页板单指端） ──
// 44301 是 1×2，占 z 两格：左后 z[-2,0]（rot180 → 夹口在板端 z=-2.5）、左前 z[0,2]（rot0 → 夹口 z=2.5）。
const HINGE = new Map([
  ['r66', { part: '44301', at: [-2, 14.5, -2], rot: 180, up: '-x', note: 'C2 左后翼静铰叶（44301 单指端 ↔ 44302 双指端）' }],
  ['r67', { part: '44301', at: [-2, 14.5, 0], rot: 0, up: '-x', note: 'C2 左前翼静铰叶（44301）' }],
  ['r70', { part: '44301', at: [2, 14.5, -2], rot: 180, up: '+x', note: 'C2 右后翼静铰叶（44301）' }],
  ['r71', { part: '44301', at: [2, 14.5, 0], rot: 0, up: '+x', note: 'C2 右前翼静铰叶（44301）' }],
]);
// 44301 占 z 两格 → 原肩板 r65/r69（3022，z[-1,1]，5 片高）让位；肩侧上排补 2 块 1×4 板。
const DROP = new Set(['r65', 'r69']);
const FILL = [
  { id: 'r97', part: '3710', color: 0, at: [-2, 17, -2], rot: 90, up: '-x', step: 10, note: 'C2 左肩上排补板（44301 只有 1 片高）' },
  { id: 'r98', part: '3710', color: 0, at: [2, 17, -2], rot: 90, up: '+x', step: 11, note: 'C2 右肩上排补板' },
];

// ── 2) CORE_SPLIT：拆隐藏芯架（y7..12 带） ────────────────────────────────────────────────
// 让位：左墙 r17（x[-2,-1] z[-2,0]）、后墙 r19、右墙 r21、前墙 r22 各让出 1 格；
//       内核 r23/r24/r25（2×2×[y7..12]）整体让位，改由四条跨缝件的内侧段填满。
// 跨缝：四条 1×2 件成风车布置，每条横跨「1 环格 + 1 芯格」，因此每条都跨过 x=±1 或 z=±1：
//   L: cells (-2,-1)+(-1,-1)  → 3004 at[-2,7,-1] rot0   跨 x=-1
//   B: cells (0,-2)+(0,-1)    → 3004 at[0,7,-2]  rot90  跨 z=-1
//   R: cells (0,0)+(1,0)      → 3004 at[0,7,0]   rot0   跨 x=+1
//   F: cells (-1,1)+(-1,0)    → 3004 at[-1,7,0]  rot90  跨 z=+1
// 补塔：四个被让位的转角环格（-2,-2）(-1,-2)(1,1)(0,1) 各补 1×1×3 片塔，避免外观开洞。
const CORE_SPLIT_PARTS = [
  // 跨缝件（每道 3 片高：1×2 砖 3 片 + 1×2 板 ×2）
  { id: 'sL1', part: '3004', color: 0, at: [-2, 7, -1], rot: 0, step: 3 },
  { id: 'sL2', part: '3023', color: 0, at: [-2, 10, -1], rot: 0, step: 3 },
  { id: 'sL3', part: '3023', color: 0, at: [-2, 11, -1], rot: 0, step: 3 },
  { id: 'sB1', part: '3004', color: 0, at: [0, 7, -2], rot: 90, step: 3 },
  { id: 'sB2', part: '3023', color: 0, at: [0, 10, -2], rot: 90, step: 3 },
  { id: 'sB3', part: '3023', color: 0, at: [0, 11, -2], rot: 90, step: 3 },
  { id: 'sR1', part: '3004', color: 0, at: [0, 7, 0], rot: 0, step: 3 },
  { id: 'sR2', part: '3023', color: 0, at: [0, 10, 0], rot: 0, step: 3 },
  { id: 'sR3', part: '3023', color: 0, at: [0, 11, 0], rot: 0, step: 3 },
  { id: 'sF1', part: '3004', color: 0, at: [-1, 7, 0], rot: 90, step: 3 },
  { id: 'sF2', part: '3023', color: 0, at: [-1, 10, 0], rot: 90, step: 3 },
  { id: 'sF3', part: '3023', color: 0, at: [-1, 11, 0], rot: 90, step: 3 },
  // 转角补塔（3005 = 1×1 砖 3 片，3024 = 1×1 板）
  { id: 'sP1a', part: '3005', color: 0, at: [-2, 7, -2], rot: 0, step: 3 },
  { id: 'sP1b', part: '3024', color: 0, at: [-2, 10, -2], rot: 0, step: 3 },
  { id: 'sP1c', part: '3024', color: 0, at: [-2, 11, -2], rot: 0, step: 3 },
  { id: 'sP2a', part: '3005', color: 0, at: [-1, 7, -2], rot: 0, step: 3 },
  { id: 'sP2b', part: '3024', color: 0, at: [-1, 10, -2], rot: 0, step: 3 },
  { id: 'sP2c', part: '3024', color: 0, at: [-1, 11, -2], rot: 0, step: 3 },
  { id: 'sP3a', part: '3005', color: 0, at: [1, 7, 1], rot: 0, step: 3 },
  { id: 'sP3b', part: '3024', color: 0, at: [1, 10, 1], rot: 0, step: 3 },
  { id: 'sP3c', part: '3024', color: 0, at: [1, 11, 1], rot: 0, step: 3 },
  { id: 'sP4a', part: '3005', color: 0, at: [0, 7, 1], rot: 0, step: 3 },
  { id: 'sP4b', part: '3024', color: 0, at: [0, 10, 1], rot: 0, step: 3 },
  { id: 'sP4c', part: '3024', color: 0, at: [0, 11, 1], rot: 0, step: 3 },
];
const CORE_SPLIT_DROP = ['r17', 'r19', 'r21', 'r22', 'r23', 'r24', 'r25'];

function buildModel({ coreSplit = CORE_SPLIT } = {}) {
  const drop = new Set(DROP);
  if (coreSplit) for (const id of CORE_SPLIT_DROP) drop.add(id);
  const b = createBuilder({ catalog, meta: { ...raw.meta, name: coreSplit ? '四翼机甲 · C2 候选（44301+44302 + 芯架拆分）' : '四翼机甲 · C2 基准（44301+44302）' } });
  const ordered = raw.parts.slice().sort((x, y) => (x.step - y.step) || (raw.parts.indexOf(x) - raw.parts.indexOf(y)));
  for (const p of ordered) {
    if (drop.has(p.id)) continue;
    const spec = HINGE.get(p.id);
    b.add(spec ? spec.part : p.part, p.color, {
      id: p.id,
      at: spec ? spec.at : p.at,
      rot: spec ? spec.rot : p.rot,
      ...(spec ? { up: spec.up } : (p.up ? { up: p.up } : {})),
      step: p.step,
      ...(p.allowFloat ? { allowFloat: true } : {}),
      ...(spec ? { note: spec.note } : {}),
    });
  }
  for (const f of FILL) b.add(f.part, f.color, { id: f.id, at: f.at, rot: f.rot, up: f.up, step: f.step, note: f.note });
  if (coreSplit) for (const s of CORE_SPLIT_PARTS) b.add(s.part, s.color, { id: s.id, at: s.at, rot: s.rot, step: s.step, note: 'C2 芯架拆分' });

  // 机关：pivot/axis 由 44302 的 bar 连接器求解（不手算）；静态斜装 ±45 与实拍证据继承 A
  const partsNow = b.parts();
  const barOf = (id) => {
    const p = partsNow.find((q) => q.id === id);
    const bar = partConnectors(p, catalog.parts[p.part]).studs.find((s) => s.kind === 'bar');
    if (!bar) throw new Error(`${id} 没有 bar 连接器`);
    return bar;
  };
  const EVIDENCE = ['1792833393309', '1792833393279', '1792833393249', '1792833393211', '1792833393176'];
  const WINGS = [
    ['wing_back_left', ['r89', 'r90'], '左后翼（红 · 44302+41769）', [0, 45], 45],
    ['wing_front_left', ['r91', 'r92'], '左前翼（红/深红 · 44302+41770）', [-45, 0], -45],
    ['wing_back_right', ['r93', 'r94'], '右后翼（蓝/黄 · 44302+41770）', [-45, 0], -45],
    ['wing_front_right', ['r95', 'r96'], '右前翼（黑/黄 · 44302+41769）', [0, 45], 45],
  ];
  const model = b.model();
  model.mechanisms = WINGS.map(([id, parts, label, range, rest]) => {
    const bar = barOf(parts[0]);
    return { id, label, type: 'hinge', parts, pivot: [bar.pos[0], bar.pos[1], bar.pos[2]], axis: [0, 1, 0], range, restAngle: rest, default: rest, evidence: EVIDENCE };
  });
  return { model, dropped: [...drop] };
}

const brief = (v, model) => ({
  parts: model.parts.length,
  errors: v.errors.length,
  seamCount: v.warnings.filter((w) => w.code === 'vertical-through-seam').length,
  otherWarnings: v.warnings.filter((w) => w.code !== 'vertical-through-seam').map((w) => w.code),
  connectedComponents: v.stats.connectedComponents,
  mechanisms: v.stats.mechanisms,
  errorCodes: [...new Set(v.errors.map((e) => e.code))],
  errorSample: [...new Set(v.errors.map((e) => `${e.code}:${e.msg}`))].slice(0, 3),
});

const base = buildModel({ coreSplit: CORE_SPLIT });
const res = validate(base.model, catalog, { seamAudit: true, motionAudit: true, photos: null });
console.log(JSON.stringify({
  variant: CORE_SPLIT ? 'C2 + 芯架拆分（113 件）' : 'C2 基准 44301+44302（96 件）',
  writeTo: OUT,
  modelFile: CANON_MODEL,
  validateFile: CANON_VALIDATE,
  diffDir: CANON_DIFF,
  ...brief(res, base.model),
}, null, 1));

if (DO_SEAMS) {
  const plain = buildModel({ coreSplit: false });
  const table = [];
  const variants = [
    ['E0 C2 基准（44301，无通缝处理）', plain, '对照基线'],
  ];
  const clone = (v) => JSON.parse(JSON.stringify(v.model));
  for (const [label, v, note] of variants) {
    const rv = validate(v.model, catalog, { seamAudit: true, motionAudit: true, photos: null });
    table.push({ label, note, ...brief(rv, v.model) });
  }
  // E1 单墙芯架拆分（只做左侧）
  {
    const m = clone(plain);
    m.parts = m.parts.filter((p) => !['r17', 'r23', 'r24', 'r25'].includes(p.id));
    m.parts.push({ id: 'e1a', part: '3004', color: 0, at: [-2, 7, -1], rot: 0, step: 3 });
    m.parts.push({ id: 'e1b', part: '3023', color: 0, at: [-2, 10, -1], rot: 0, step: 3 });
    m.parts.push({ id: 'e1c', part: '3023', color: 0, at: [-2, 11, -1], rot: 0, step: 3 });
    table.push({ label: 'E1 单墙芯架拆分（左墙跨 x=-1 + 内核让位）', note: '验证「2 格宽件穿缝」这条路本身成立', ...brief(validate(m, catalog, { seamAudit: true, motionAudit: true, photos: null }), m) });
  }
  // E2 换墙件高：11211（h=3，凸点行 1.75）替代 22885（凸点行 1.25/3.75）
  {
    const m = clone(plain);
    m.parts = m.parts.filter((p) => !['r17', 'r18'].includes(p.id));
    m.parts.push({ id: 'e2a', part: '11211', color: 0, at: [-2, 7, -2], rot: 90, up: '-x', step: 3 });
    m.parts.push({ id: 'e2b', part: '11211', color: 0, at: [-2, 10, -2], rot: 90, up: '-x', step: 3 });
    table.push({ label: 'E2 墙件换高（22885 → 11211 h=3）', note: '凸点行 1.75 vs 装甲覆孔行 8.25/10.75，差 0.5 片', ...brief(validate(m, catalog, { seamAudit: true, motionAudit: true, photos: null }), m) });
  }
  // E3 支架跨缝：44728 Down，臂向内伸 1.4 格
  {
    const m = clone(plain);
    m.parts.push({ id: 'e3a', part: '44728', color: 0, at: [-1, 17, -1], rot: 0, up: '-x', step: 9 });
    table.push({ label: 'E3 支架跨缝（44728 up=-x 挂 r35 内侧凸点）', note: '支架臂 0.2 厚、向内 1.4 格', ...brief(validate(m, catalog, { seamAudit: true, motionAudit: true, photos: null }), m) });
  }
  // E4 外扩 0.6：2 格宽平砖直接跨 x=-2
  {
    const m = clone(plain);
    m.parts.push({ id: 'e4a', part: '3020', color: 0, at: [-3, 10, -2], rot: 0, step: 9 });
    table.push({ label: 'E4 外扩 0.6（3020 @ x[-3,-1]）', note: '实体跨 x=-2 但整件外伸 0.6 格', ...brief(validate(m, catalog, { seamAudit: true, motionAudit: true, photos: null }), m) });
  }
  // E5 风车芯架拆分（无转角补塔）
  {
    const v = buildModel({ coreSplit: true });
    table.push({ label: 'E5 风车芯架拆分 + 转角补塔（= C2 本稿）', note: '四条跨缝件成风车、内核让位、四转角 1×1 补塔', ...brief(validate(v.model, catalog, { seamAudit: true, motionAudit: true, photos: null }), v.model) });
  }
  console.log(JSON.stringify({ seamExperiments: table }, null, 1));
}

if (ARGS.includes('--write')) {
  if (CORE_SPLIT !== IS_SPLIT_OUT) {
    console.error(`[配对错误] 本次构建是${CORE_SPLIT ? ' 113 件拆分变体' : ' 96 件主候选'}，却要写到 ${OUT_NAME}。`);
    console.error(CORE_SPLIT
      ? '  正确命令：ASTRA_OUT2=out/astra-ab/c2/model.split.brick.json node scripts/repair-astra-mecha-v2.mjs --write'
      : '  正确命令：node scripts/repair-astra-mecha-v2.mjs --plain --write');
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(base.model, null, 2) + '\n');
  console.log('wrote', OUT);
}
