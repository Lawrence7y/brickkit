// 生成示例模型：林间小屋（带可开的门、可取下的屋顶）
//
// 用 createBuilder 而不是裸数组 push：每次 add 都会立刻做「编号/颜色在目录 → 0 穿模 → id 不重复」
// 三项检查，违反即抛中文错误。坐标仍然是显式整数格（这套模型是无 SNOT 的纯堆叠，显式 at 更可读），
// 但位置错误现在会在生成时而不是 validate 时暴露。
//
// 与旧版（裸 push）的产物**逐件等价**：id / part / color / at / rot / step / module / status /
// confidence / evidence / note / mount 全部保持原样，因此 validate 的既有结论（含 2 条
// collision-incomplete 保守包围盒告警）不变。
import fs from 'fs';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';

const partDefs = JSON.parse(fs.readFileSync(new URL('../catalog/parts.json', import.meta.url), 'utf8'));
const colorDefs = JSON.parse(fs.readFileSync(new URL('../catalog/colors.json', import.meta.url), 'utf8'));

const b = createBuilder({
  catalog: { parts: partDefs.parts, colors: colorDefs.colors },
  meta: {
    name: '林间小屋（示例）', author: 'brickkit', createdAt: '2026-10-24', front: '+z',
    description: '演示用模型：门可以打开，屋顶可以整体取下。', photoSet: 'cottage.photos.json',
  },
});

// 旧脚本的 add 语义：rot 缺省写 0、status 恒为 confirmed、confidence 恒为 0.95，
// 可选的 extra（evidence / note / mount / status 覆盖）以 **展开顺序** 追加到零件对象末尾。
// builder 只透传 status/evidence/note/mount（confidence 不参与校验，只给 viewer 展示），
// 所以这里把 extra 记下来，导出时按旧脚本的键序重建，保证产物逐字节等价。
const extras = new Map();   // id → 调用点传的 extra 原对象（键序即产物键序）
const add = (part, color, at, rot, step, module, extra = {}) => {
  const p = b.add(part, color, {
    at,
    rot,
    step,
    module,
    status: extra.status ?? 'confirmed',
    ...(extra.evidence !== undefined ? { evidence: extra.evidence } : {}),
    ...(extra.note !== undefined ? { note: extra.note } : {}),
    ...(extra.mount !== undefined ? { mount: extra.mount } : {}),
  });
  extras.set(p.id, { status: extra.status ?? 'confirmed', confidence: extra.confidence ?? 0.95, extra });
  return p.id;
};

const EV = { front: ['ext_a000_e30', 'ext_a000_e00'], back: ['ext_a180_e30', 'ext_a180_e00'], left: ['ext_a270_e30', 'ext_a270_e00'], right: ['ext_a090_e30', 'ext_a090_e00'] };
// 1 底板
add('41539', 2, [0, 0, 0], 0, 1, 'base', { evidence: ['ext_top_e90', 'ext_a000_e30'] });
// 2 前院
add('3068b', 28, [3, 1, 6], 0, 2, 'yard', { evidence: ['ext_a000_e30', 'ext_top_e90'] });
add('3023', 10, [0, 1, 6], 90, 2, 'yard', { evidence: ['ext_a000_e30'] });
add('3024', 4, [0, 2, 6], 0, 2, 'yard', { evidence: ['ext_a000_e30', 'detail_flowers'] });
add('3024', 14, [0, 2, 7], 0, 2, 'yard', { evidence: ['ext_a000_e30', 'detail_flowers'] });
add('3003', 288, [6, 1, 6], 0, 2, 'yard', { evidence: ['ext_a045_e30'] });
add('3022', 10, [6, 4, 6], 0, 2, 'yard', { evidence: ['ext_a045_e30'] });
// 3 室内（只在取下屋顶后看到）
const unc = { status: 'uncertain', confidence: 0.55, evidence: ['mech_roof_interior_e90'], note: '只在取下屋顶后的俯视图里看到桌面，桌腿位置为推断' };
add('3005', 70, [5, 1, 1], 0, 3, 'interior', unc);
add('3068b', 19, [5, 4, 1], 0, 3, 'interior', { ...unc, note: '桌面可见，颜色可能是沙色或浅肤色' });
add('3005', 70, [4, 1, 1], 0, 3, 'interior', { ...unc, note: '椅子被桌面挡住一半' });
// 4–10 墙体：6 层砖，转角咬合，侧墙与后墙开窗
const BR = { 1: '3005', 2: '3004', 3: '3622', 4: '3010', 6: '3009', 8: '3008' };
const split = (len, k) => ({ 1: [1], 2: [2], 3: [3], 4: [4], 5: k % 2 ? [2, 3] : [3, 2], 6: k % 2 ? [2, 4] : [4, 2], 7: [4, 3], 8: [4, 4] })[len];
const runs = (cells) => { const r = []; for (const c of cells) { const last = r[r.length - 1]; if (last && c === last[last.length - 1] + 1) last.push(c); else r.push([c]); } return r; };
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
let frame;
for (let k = 0; k < 6; k++) {
  const L = 1 + 3 * k, step = k === 0 ? 4 : 5 + k, color = k === 0 ? 72 : 19, win = k === 2 || k === 3;
  const even = k % 2 === 0;
  const walls = [
    { side: 'front', along: 'x', fixed: 5, cells: (even ? range(0, 7) : range(1, 6)).filter((x) => x < 2 || x > 5) },
    { side: 'back', along: 'x', fixed: 0, cells: even ? range(0, 7) : range(1, 6), win: [3, 4] },
    { side: 'left', along: 'z', fixed: 0, cells: even ? range(1, 4) : range(0, 5), win: [2, 3] },
    { side: 'right', along: 'z', fixed: 7, cells: even ? range(1, 4) : range(0, 5), win: [2, 3] },
  ];
  for (const w of walls) {
    const cells = win && w.win ? w.cells.filter((c) => !w.win.includes(c)) : w.cells;
    for (const run of runs(cells)) {
      let c0 = run[0];
      for (const len of split(run.length, k + (w.side === 'left' || w.side === 'back' ? 1 : 0))) {
        const at = w.along === 'x' ? [c0, L, w.fixed] : [w.fixed, L, c0];
        add(BR[len], color, at, w.along === 'x' ? 0 : 90, step, 'walls', { evidence: EV[w.side] });
        c0 += len;
      }
    }
    if (win && w.win) {
      const c0 = w.win[0], at = w.along === 'x' ? [c0, L, w.fixed] : [w.fixed, L, c0];
      add('3065', 47, at, w.along === 'x' ? 0 : 90, step, 'walls', { evidence: [...EV[w.side], 'detail_window'] });
    }
  }
  // 门框：挂墙的那一格砖省掉，门框自己占位（k=0 的 front 墙 x∈[2,6) 被滤掉，正好留给 60596）
  if (k === 0) frame = add('60596', 15, [2, 1, 5], 0, 4, 'walls', { evidence: EV.front });
}
// mount = 铰接父件：门扇挂在门框上，validate/机制运行时据此判断开合自由度
const door = add('60623', 70, [2, 1, 5], 0, 5, 'door', { mount: frame, evidence: ['ext_a000_e00', 'mech_door_open_a000_e20', 'detail_door_handle'] });
// 11–14 屋顶：单独拼成子组件，第 15 步整体装上（也可以整体取下）
const roof = [];
const R = (...a) => { const id = add(...a); roof.push(id); return id; };
R('3036', 72, [0, 19, 0], 0, 11, 'roof', { evidence: ['mech_roof_module_bottom'] });
for (const x of [0, 4]) {
  R('3037', 4, [x, 20, 4], 0, 12, 'roof', { evidence: ['ext_a000_e30', 'ext_top_e90'] });
  R('3037', 4, [x, 20, 0], 180, 12, 'roof', { evidence: ['ext_a180_e30', 'ext_top_e90'] });
  R('3001', 4, [x, 20, 2], 0, 12, 'roof', { status: 'inferred', confidence: 0.7, evidence: ['ext_a090_e00', 'ext_a270_e00'], note: '两侧山墙只看到端面，长度按 2×4 推断' });
}
for (const z of [3, 1]) {
  const rot = z === 3 ? 0 : 180;
  R('3039', 4, [0, 23, z], rot, 13, 'roof', { evidence: ['ext_a000_e30'] });
  R('3037', 4, [2, 23, z], rot, 13, 'roof', { evidence: ['ext_a000_e30'] });
  R('3039', 4, [6, 23, z], rot, 13, 'roof', { evidence: ['ext_a000_e30'] });
}
for (const x of [0, 4]) R('3041', 320, [x, 26, 2], 0, 14, 'roof', { evidence: ['ext_a000_e30', 'ext_top_e90'] });

// 步骤表、模块爆炸位移与机构定义不属于零件放置，按原样保留（builder 只管零件；这些字段仍是手写元数据）
const meta = {
  steps: [
    { n: 1, title: '底板' }, { n: 2, title: '前院小路和花草' }, { n: 3, title: '室内桌椅' },
    { n: 4, title: '第 1 层墙和门框' }, { n: 5, title: '装上门' }, { n: 6, title: '第 2 层墙' },
    { n: 7, title: '第 3 层墙（开窗）' }, { n: 8, title: '第 4 层墙（开窗）' }, { n: 9, title: '第 5 层墙' },
    { n: 10, title: '第 6 层墙' }, { n: 11, title: '屋顶底板' }, { n: 12, title: '屋顶第 1 层斜面' },
    { n: 13, title: '屋顶第 2 层斜面' }, { n: 14, title: '屋脊' },
    { n: 15, title: '装上屋顶', attach: 'roof' },
  ],
  // 模块：爆炸图“按模块”时每个模块的位移 explode=[x 格, 层(片), z 格]，子模块的位移叠加在父模块上
  modules: [
    { id: 'base', label: '底板', explode: [0, 0, 0] },
    { id: 'yard', label: '前院', explode: [0, 3, 6] },
    { id: 'interior', label: '室内家具', explode: [0, 6, 0] },
    { id: 'walls', label: '墙体', explode: [0, 16, 0] },
    { id: 'door', label: '前门', parent: 'walls', explode: [0, 0, 6] },
    { id: 'roof', label: '屋顶', subassembly: true, explode: [0, 34, 0], note: '单独拼好后整体放到墙上' },
  ],
  mechanisms: [
    { id: 'door', label: '前门', type: 'hinge', parts: [door], pivot: [2.4, 1, 5.25], axis: [0, 1, 0], range: [0, 95], default: 0,
      evidence: ['mech_door_open_a000_e20', 'mech_door_open_a045_e30', 'mech_door_half_a000_e20'] },
    { id: 'roof', label: '屋顶', type: 'removable', parts: roof, offset: [0, 16, 0], default: 0,
      evidence: ['mech_roof_open_a030_e35', 'mech_roof_module_top', 'mech_roof_module_bottom'] },
  ],
};

// 产物形状与旧脚本逐字节对齐：version '0.2'、同样的键序、同样的 1 空格缩进，
// 并把 [x, y, z] 数组压成一行（旧脚本末尾的正则做的也是这件事）。
// 零件键序复刻旧脚本的展开顺序：{ id, part, color, at, rot, step, module, status, confidence, ...extra }，
// 于是旧 add(..., { mount }) 得到 mount 在末尾、旧 add(..., { evidence }) 得到 evidence 在末尾。
const model = {
  format: 'brickbuild', version: '0.2',
  meta: b.model().meta,
  steps: meta.steps,
  modules: meta.modules,
  parts: b.parts().map((p) => {
    const ex = extras.get(p.id);
    const o = { id: p.id, part: p.part, color: p.color, at: p.at, rot: p.rot || 0, step: p.step };
    if (p.module !== undefined) o.module = p.module;
    o.status = ex.status;
    o.confidence = ex.confidence;
    // extra 的键序原样追加（旧脚本用展开运算，后写的同名字段会覆盖先写的）
    return Object.assign(o, ex.extra);
  }),
  mechanisms: meta.mechanisms,
};

fs.writeFileSync(
  fileURLToPath(new URL('./cottage.brick.json', import.meta.url)),
  JSON.stringify(model, null, 1).replace(/\[\n\s+(-?[\d.]+),\n\s+(-?[\d.]+),\n\s+(-?[\d.]+)\n\s+\]/g, '[$1, $2, $3]'),
);
console.log(model.parts.length, 'parts');
