/**
 * @fileoverview BOM 清单与 LDraw (.mpd / .ldr) 文件格式导出。
 */
import { effectiveLdrawOrigin } from '../../ldraw/anchor.mjs';
import { normalizePose, STANDING_POSE } from '../part-pose.js';
import { VERSION, PLATE, rotateLocalVec, partCenter } from '../geom/transforms.js';
import { stepPlan, moduleMap, partModule } from '../assembly/mounts.js';
import { buildPartToRestMap, applyRestAngleToLdrawLine } from '../geom/angled-subassembly.js';

// ---------------------------------------------------------------- 零件清单
export function bom(model, cat, filter = () => true) {
  const m = new Map();
  for (const p of model.parts || []) {
    if (!filter(p)) continue;
    const k = `${p.part}|${p.color}`;
    const e = m.get(k) || { part: p.part, color: p.color, qty: 0, def: cat.parts[p.part], col: cat.colors?.[String(p.color)] };
    e.qty++; m.set(k, e);
  }
  return [...m.values()].sort((a, b) => b.qty - a.qty || String(a.part).localeCompare(String(b.part)));
}

// ---------------------------------------------------------------- LDraw 导出
const fmt = (v) => { const n = Math.round(v * 1000) / 1000; return Object.is(n, -0) ? '0' : String(n); };

/**
 * LDraw 导出的旋转矩阵（3×3，row-major，9 个数）。
 *
 * 【2026-11-02 修复】旧实现只按 `rot` 绕竖直轴转、完全忽略 `up`：侧装件在查看器里是竖着的，
 * 导出成 .ldr/.mpd 后在 Studio / LeoCAD 里却平躺（docs/审计-5c1c2b9.md P2 已登记，但当时的
 * 修法没有回到当前树）。旧矩阵在 rot=90/270 时还是查看器的转置。
 *
 * 现在不再手写三角函数：直接复用引擎自己的 `rotateLocalVec` —— 它是 validate / 碰撞 / 连接
 * 判定共用的「本地向量 → 世界向量」映射，因此导出姿态与校验、查看器三者同源。
 *
 * 坐标系换算：查看器世界 y 朝上、z 朝前；LDraw y 朝下、z 朝后。加载器（src/ldraw/loader.mjs）
 * 把 LDraw 点映射为 local = (x/20, -y/20, -z/20) + origin，即乘 S=diag(1,-1,-1)。
 * 要让导出满足 local = R·localGeom，行内矩阵必须是 M = S·R·S（左 S 换进 LDraw 轴，
 * 右 S 抵消 R 的输入侧），等价于把 R 的第 2、3 行与第 2、3 列同时取负。
 */
function ldrawRotation(p) {
  const up = p.up || '+y', rot = p.rot || 0;
  const R = [0, 1, 2].map((c) => {          // 列 c = 本地基向量 e_c 经 up/rot 后的世界像
    const e = [0, 0, 0]; e[c] = 1;
    return rotateLocalVec(e[0], e[1], e[2], rot, up);
  });
  return [0, 1, 2].map((r) => [0, 1, 2].map((c) => {
    const sr = r === 0 ? 1 : -1, sc = c === 0 ? 1 : -1;
    return sr * R[c][r] * sc;
  }));
}
/**
 * 单件 LDraw 行。
 *
 * `opts.anchor === 'export'`（默认）时使用 anchor.mjs 的**导出侧有效锚点**：
 * 官方 DAT 以底面为原点的 7 件（54200/85984/93273/29119/29120/11477/15068）把目录误加的
 * h 片撤掉，位置与 loader 烘焙出的几何完全一致（闭环见 test/export-pose-coherence.test.mjs）。
 * 传 `opts.anchor === 'catalog'` 可退回旧口径（只用于对照/回归，不是产品路径）。
 *
 * `opts.ldrawRef`（函数 (part,pose)=>{name}|null）可以让非站姿件的 ref 指向 MPD 内联派生段。
 * 未提供或未命中时**保持官方 `<part>.dat`**：这是显式的「站姿引用」，不是静默降级——
 * 需要如实暴露姿态缺口的调用方应先用 derived-export.mjs 的 poseExportCapability() 判定。
 */
export function ldrawLine(p, def, opts = {}) {
  const rot = p.rot || 0, up = p.up || '+y';
  const c = partCenter(p, def);
  const o = opts.anchor === 'catalog'
    ? (def.ldrawOrigin || [0, def.h, 0])
    : effectiveLdrawOrigin(p.part, def);
  const [ox, oy, oz] = rotateLocalVec(o[0], o[1] * PLATE, o[2], rot, up);
  const gx = c[0] + ox, gy = c[1] + oy / PLATE, gz = c[2] + oz;
  const M = ldrawRotation(p);
  if (p.part === '63868' && p.connectorFrame === 'ldraw') {
    // Same quarter turn as the real-mesh view, conjugated into LDraw axes.
    for (const row of M) [row[0], row[2]] = [-row[2], row[0]];
  }
  const posed = Boolean(opts.ldrawRef) && p.pose !== undefined && p.pose !== null
    ? opts.ldrawRef(String(p.part), p.pose) : null;
  // 站姿 / 无派生引用时保持旧口径 `${p.part}.dat`（不引入官方别名映射，避免改变既有导出文本）。
  const ref = (posed && posed.name) || `${p.part}.dat`;
  const baseLine = `1 ${p.color} ${fmt(gx * 20)} ${fmt(-gy * 8)} ${fmt(-gz * 20)} ${M.flat().map(fmt).join(' ')} ${ref}`;
  return opts.restSpec ? applyRestAngleToLdrawLine(baseLine, opts.restSpec, fmt) : baseLine;
}
/**
 * 导出扩展名：`toLDraw(model, cat, opts)` 实际产出 MPD 的充要条件是
 * 「有子组件」**或**「注入了至少一份派生件（opts.poseSubfiles 非空）」。
 *
 * 只写「有姿态件就 .mpd」是不对的：没注入派生件时 toLDraw 产出的仍是无 FILE 头的单文件文本，
 * 报成 .mpd 会与内容不符（调用方按 .mpd 命名却拿到 .ldr 内容）。姿态缺口应当由能力探测
 * （derived-export.mjs 的 poseExportCapability）如实报出，而不是靠扩展名暗示。
 */
export const ldrawExt = (model, opts = {}) =>
  (stepPlan(model).subs.size
    || Boolean(opts.poseSubfiles && Object.keys(opts.poseSubfiles).length)
    || Boolean(typeof opts.ldrawRef === 'function' && (model.parts || []).some((p) => p && p.pose !== undefined && p.pose !== null && normalizePose(p.pose) !== STANDING_POSE)))
    ? '.mpd' : '.ldr';
const subFile = (id) => `${String(id).replace(/[^\w.-]+/g, '_')}.ldr`;
/** 子组件子文件坐标系 → 主模型：以锚点零件的世界原点（零件底面中心）作为子文件原点，
 *  子文件内所有零件坐标减去锚点原点。挂装行 = 单位旋转 + 锚点平移（--rot 变换已在零件摆放坐标里体现）。 */
function subOrigin(model, cat) {
  const parts = (model.parts || []).filter((p) => p && cat.parts[p.part]);
  const byId = new Map(parts.map((p) => [p.id, p]));
  const mods = moduleMap(model);
  const out = new Map();
  const groups = new Map();
  for (const p of parts) if (typeof p.subassembly === 'string' && p.subassembly) {
    if (!groups.has(p.subassembly)) groups.set(p.subassembly, []);
    groups.get(p.subassembly).push(p);
  }
  for (const [gid, members] of groups) {
    const anchorId = members.find((p) => p.id === p.subassemblyAnchor)?.id || members[0].id;
    const anchor = byId.get(anchorId);
    if (!anchor) continue;
    const entry = { anchor: anchorId, origin: partCenter(anchor, cat.parts[anchor.part]) };
    out.set(gid, entry);
    // MPD 按「子组件模块」分文件（module 指向 subassembly:true 的模块），因此同一原点也要按模块 id 登记
    for (const m of members) {
      const mid = partModule(m);
      if (mid && mods.get(mid)?.subassembly) out.set(mid, entry);
    }
  }
  return out;
}
/**
 * 导出 LDraw / MPD。
 *
 * opts.poseSubfiles（可选）：`{ <part|pose>: { name, text, sha256? } }`，来自
 * src/ldraw/derived-export.mjs 的 poseSubfilesForModel()。给了它就：
 *   ① 非站姿零件行引用 `name`（派生件名）而不是 `<part>.dat`；
 *   ② 在 MPD 末尾为每个派生件追加一段 `0 FILE <name>` + 派生件原文（含 inputHashes 头）。
 * 没给时**保持旧文本**（引用 `<part>.dat`），这是显式的「站姿引用」——调用方若声明了 pose
 * 却没给派生件，就必须自己把这一缺口当成失败上报（runner 的 poseGaps 就是这样做的），
 * 绝不能声称「姿态已导出」。core 不读盘：派生件文本只能由调用方注入，避免浏览器侧 fs 依赖。
 */
export function toLDraw(model, cat, opts = {}) {
  const name = (model.meta?.name || 'model').replace(/[\r\n]/g, ' '), plan = stepPlan(model);
  const byId = new Map((model.parts || []).map((p) => [p.id, p]));
  const poseLookup = typeof opts.ldrawRef === 'function'
    ? opts.ldrawRef
    : (part, pose) => {
      const id = normalizePose(pose);
      if (id === STANDING_POSE) return null;
      const e = opts.poseSubfiles && opts.poseSubfiles[`${part}|${id}`];
      return e && e.name ? e : null;
    };
  const usedPose = new Map();   // name → entry（按首次引用顺序，输出顺序确定）
  const lineOf = (p, def) => {
    const line = ldrawLine(p, def, { ldrawRef: poseLookup });
    const e = p.pose !== undefined && p.pose !== null ? poseLookup(String(p.part), p.pose) : null;
    if (e && e.name && e.text) usedPose.set(e.name, e);
    return line;
  };
  // 子组件（builder.addAssembly 的刚体组）需要按组内坐标局部化：子文件里的零件相对锚点原点书写，
  // 主文件用「锚点原点平移」把整组挂回去。普通模块子组件（无 subassembly 标记）保持原路径（原点一致）。
  const rig = subOrigin(model, cat);
  // 子组件子文件坐标系：以锚点零件的 LDraw 位置为原点。LDraw 变换是「旋转 + 平移」，
  // 因此把主模型里算好的零件行整体减去锚点的平移分量（前 3 个数字）即可——对任意 rot/up 都精确，
  // 不需要在引擎坐标里做位移换算。挂装行 = 同一平移（旋转为单位阵）。
  const ldrawPos = (line) => line.split(/\s+/).slice(2, 5).map(Number);
  const subOffset = (gid) => {
    const r = rig.get(gid);
    if (!r) return [0, 0, 0];
    const anchor = byId.get(r.anchor);
    const adef = anchor && cat.parts[anchor.part];
    return anchor && adef ? ldrawPos(lineOf(anchor, adef)) : [0, 0, 0];
  };
  const shiftLine = (line, off) => {
    const t = line.split(/\s+/);
    for (let i = 0; i < 3; i++) t[2 + i] = fmt(Number(t[2 + i]) - off[i]);
    return t.join(' ');
  };
  const mechMap = buildPartToRestMap(model);
  const partLine = (p, def, off) => {
    let line = lineOf(p, def);
    const m = mechMap.get(p.id);
    if (m) line = applyRestAngleToLdrawLine(line, m, fmt);
    return off ? shiftLine(line, off) : line;
  };
  const head = (title, file) => [`0 ${title}`, `0 Name: ${file}`, `0 Author: ${model.meta?.author || 'brickkit'}`, `0 // 由 brickkit 从 brickbuild ${model.version || VERSION} 导出`];
  const body = (steps, origin = null) => {
    const lines = [];
    steps.forEach((st, i) => {
      if (st.title) lines.push(`0 // 第 ${st.n} 步：${st.title}`);
      for (const id of st.parts) {
        const p = byId.get(id), def = cat.parts[p.part];
        if (!def) { lines.push(`0 // 跳过未知零件 ${p.part}`); continue; }
        lines.push(partLine(p, def, origin));
      }
      if (st.attach) {
        // 子组件挂装：子文件以锚点 LDraw 位置为原点 → 挂装行就是该平移（单位旋转）。
        // 普通模块子组件（无 subassembly 刚体组）偏移为 0，保持原路径。
        const off = subOffset(st.attach);
        lines.push(`1 16 ${off.map(fmt).join(' ')} 1 0 0 0 1 0 0 0 1 ${subFile(st.attach)}`);
      }
      if (i < steps.length - 1) lines.push('0 STEP');
    });
    return lines;
  };
  const mech = (model.mechanisms || []).map((m) => `0 // 可开合：${m.id} (${m.type}) ${m.label || ''} 零件 ${(m.parts || []).join(',')}`);
  // 派生件段必须放在所有引用之后（MPD 允许任意顺序，但放在末尾最易读、也便于逐段比对 sha256）。
  const poseSections = () => {
    if (!usedPose.size) return [];
    const out = [];
    for (const [fname, e] of usedPose) {
      out.push(`0 FILE ${fname}`, String(e.text).replace(/\r\n/g, '\n').replace(/\n*$/, ''), '0 NOFILE');
    }
    return out;
  };
  const main = plan.steps.filter((s) => !s.sub && !s.parts.some((id) => plan.partSub.has(id)) || s.attach);
  // 先渲染零件行（body 会填充 usedPose），再决定封装：有子组件**或**有派生件 → MPD。
  // 顺序不能颠倒：旧写法先判 plan.subs.size，会把「无子组件 + 有姿态件」的模型写成 .ldr，
  // 派生件引用就成了悬空文件名（Studio 里显示为占位体）。
  const mainBody = plan.subs.size ? body(main) : body(plan.steps);
  if (!plan.subs.size && !usedPose.size) return [...head(name, `${name}.ldr`), ...mainBody, ...mech].join('\n') + '\n';
  // MPD 模式统一带 `0 FILE main.ldr` 头：派生件段会把这份文本变成多文件 MPD，
  // 主文件必须有显式文件名（Studio / LPub3D 对此更严格）。
  const out = ['0 FILE main.ldr', ...head(name, 'main.ldr'), ...mainBody, ...mech, '0 NOFILE'];
  for (const sub of plan.subs.values()) {
    const steps = plan.steps.filter((s) => s.sub === sub.id || (!s.sub && s.parts.length && s.parts.every((id) => plan.partSub.get(id) === sub.id)));
    const off = subOffset(sub.id);
    out.push(`0 FILE ${subFile(sub.id)}`, ...head(`子组件 · ${sub.label}`, subFile(sub.id)), ...body(steps, off), '0 NOFILE');
  }
  out.push(...poseSections());
  return out.join('\n') + '\n';
}
