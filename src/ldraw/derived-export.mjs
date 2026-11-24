// src/ldraw/derived-export.mjs
// 姿态派生件的「导出侧」支持：把仓内受控派生 .dat（src/ldraw/pose-assets/<part>-<pose>.dat）
// 作为 MPD 的内联子文件，让 Studio / LeoCAD / LPub3D 看见的坐姿几何与查看器/烘焙完全一致。
//
// 为什么必须有这一层（而不是在 core.js 里现算矩阵）：
//   · 官方 .dat 的原点、子件实例原点、颜色码都在**文件文本**里；core.js 是纯函数（浏览器可用），
//     不能读盘，也不应再维护第二份「官方子件行」常量（那会与 src/ldraw/part-pose.mjs 分叉）。
//   · 派生件本身已经由 poseMeshMatrix()（唯一关节变换源）序列化成 type-1 行，并与
//     posePartBoxes / posePartConnectors 共用同一变换；导出只要把它**原样内联**，
//     就不存在「导出用另一套姿态」的可能。
//   · 派生件文本带 inputHashes 头（官方源 sha256 自证），内联时一并保留；导出产物可单靠
//     自身复核来源，不需要额外 sidecar。
//
// 本模块只读仓内 tracked 派生件，不写任何文件、不改官方目录、不改资产锁。
//
// 与 runner 的关系：本模块导出 poseExportCapability()，供 runner 做**运行时**能力探测
// （而不是 grep 源码里的字面量）。详见 docs/60239-single-pass-export-coherence.md。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizePose, STANDING_POSE, poseGeometryKey } from '../core/part-pose.js';
import { poseDatForDefinition } from './part-pose.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const POSE_ASSET_DIR = path.join(HERE, 'pose-assets');

/** 派生件在 MPD 里的子文件名。站姿返回 null（站姿走官方 .dat，不产生子文件）。 */
export function poseSubfileName(part, pose) {
  const id = normalizePose(pose);
  return id === STANDING_POSE ? null : `${part}-${id}.dat`;
}

/** 模型里所有非站姿实例：(part, pose) 去重，按首次出现顺序。 */
export function posedInstances(model) {
  const seen = new Map();
  for (const p of (model && model.parts) || []) {
    if (!p || p.pose === undefined || p.pose === null) continue;
    let id;
    try { id = normalizePose(p.pose); } catch { id = String(p.pose); }   // 未知 pose 原样报出（由 validate 抛错）
    if (id === STANDING_POSE) continue;
    const key = `${p.part}|${id}`;
    if (!seen.has(key)) seen.set(key, { part: String(p.part), pose: id, key, instances: [] });
    seen.get(key).instances.push(p.id ?? null);
  }
  return [...seen.values()];
}

/**
 * 读取一个派生件并产出可内联的 MPD 段。
 * 返回 { ok:true, name, file, text, sha256, body } 或 { ok:false, name, reason }。
 * **不吞缺失**：派生件不存在就是 ok:false，调用方必须显式处理（绝不退回站姿几何）。
 */
export function readPoseSubfile(part, pose, { root = REPO_ROOT, def } = {}) {
  let name = poseSubfileName(part, pose);
  if (!name) return { ok: false, name: null, reason: '站姿不需要派生件' };
  const file = path.join(root, 'src', 'ldraw', 'pose-assets', name);
  if (!fs.existsSync(file)) return { ok: false, name, file, reason: `派生件缺失：src/ldraw/pose-assets/${name}` };
  const sourceText = fs.readFileSync(file, 'utf8');
  let text = poseDatForDefinition(sourceText, def);
  if (def?.poseChildColorInheritance === true) {
    name = name.replace(/\.dat$/i, '-inherit.dat');
    text = text.replace(/^0 Name:.*$/m, `0 Name: ${name}`);
  }
  const body = text.replace(/\r\n/g, '\n').replace(/\n*$/, '\n');
  return {
    ok: true, name, file, text: body,
    sha256: createHash('sha256').update(text).digest('hex'),
    bytes: Buffer.byteLength(text),
    ...(def?.poseChildColorInheritance === true ? {sourceSha256:createHash('sha256').update(sourceText).digest('hex')} : {}),
  };
}

/**
 * 为整个模型收集派生件。
 * 返回 { posed, entries:{<part|pose>:{name,text,sha256}}, missing:[{part,pose,name,reason}], ok }。
 * ok=false 表示「模型有非站姿件但缺派生件」——导出必须显式失败/标注，不能当作站姿。
 */
export function poseSubfilesForModel(model, { root = REPO_ROOT, catalog } = {}) {
  const posed = posedInstances(model);
  const entries = {};
  const missing = [];
  for (const { part, pose, key } of posed) {
    const r = readPoseSubfile(part, pose, { root, def:catalog?.parts?.[part] });
    if (!r.ok) { missing.push({ part, pose, name: r.name, reason: r.reason }); continue; }
    entries[key] = { name: r.name, text: r.text, sha256: r.sha256, bytes: r.bytes, file: r.file, ...(r.sourceSha256 ? {sourceSha256:r.sourceSha256} : {}) };
  }
  return { posed, entries, missing, ok: missing.length === 0 };
}

/** 给 core.toLDraw 的 opts.poseSubfiles 使用的普通对象（键 = poseGeometryKey 的 pose 部分约定：part|pose）。 */
export const poseSubfileKey = (part, pose) => {
  const id = normalizePose(pose);
  return id === STANDING_POSE ? null : `${part}|${id}`;
};

/** core.totalLDraw 需要的查找函数：命中返回 {name,text}，未命中返回 null（绝不静默给站姿）。 */
export function poseSubfileLookup(entries) {
  const map = entries || {};
  return (part, pose) => {
    const key = poseSubfileKey(part, pose);
    return key && map[key] ? map[key] : null;
  };
}

/**
 * 运行时能力探测（供 runner 使用，替代源码 grep）：
 *   supported=true  ⇔ 模型的每个非站姿 (part,pose) 都有派生件，且 toLDraw 被显式喂了
 *                      poseSubfiles（即导出会内联派生段）。
 * 返回逐条证据，便于 report 记录。
 */
export function poseExportCapability({ model, entries = null, root = REPO_ROOT } = {}) {
  const posed = posedInstances(model);
  if (!posed.length) {
    return { supported: true, required: false, posed: [], entries: [], missing: [], method: '模型无非站姿件，导出不需要派生件' };
  }
  const fromDisk = poseSubfilesForModel(model, { root });
  const supplied = entries || fromDisk.entries;
  const entriesReport = posed.map(({ part, pose, key }) => {
    const e = supplied[key];
    return {
      part, pose,
      subfileName: e?.name ?? poseSubfileName(part, pose),
      available: Boolean(e && e.text),
      inlined: Boolean(e && e.text),
      sha256: e?.sha256 ?? null,
      bytes: e?.bytes ?? (e?.text ? Buffer.byteLength(e.text) : null),
    };
  });
  const missing = entriesReport.filter((e) => !e.available).map((e) => ({ part: e.part, pose: e.pose, subfileName: e.subfileName }));
  return {
    supported: missing.length === 0,
    required: true,
    posed: posed.map(({ part, pose, key, instances }) => ({ part, pose, key, instances })),
    entries: entriesReport,
    missing,
    method: '运行时：逐个非站姿 (part,pose) 解析派生 .dat 并准备内联 MPD 子文件；缺一即 unsupported',
  };
}

/** 把派生件文本包成 MPD 子文件段（首行 `0 FILE`，尾行 `0 NOFILE`）。 */
export function mpdSubfileSection(entry) {
  if (!entry || !entry.text) throw new Error('mpdSubfileSection: 缺派生件文本（不得用空内容冒充子文件）');
  const lines = entry.text.replace(/\r\n/g, '\n').split('\n');
  // 派生件自身以单独一行 `0 ` 结尾（LDraw 文件结束标记）；MPD 段的结束标记是 `0 NOFILE`，
  // 两者都要保留：去掉裸 `0` 行会改变原文，去掉 NOFILE 会让下一段被当成同一文件。
  return [`0 FILE ${entry.name}`, ...lines].join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n0 NOFILE\n');
}

/** 派生件目录的只读清单（诊断用：runner 可记录本轮实际用了哪些派生件）。 */
export function listPoseAssets(dir = POSE_ASSET_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /\.dat$/i.test(f)).sort()
    .map((f) => {
      const raw = fs.readFileSync(path.join(dir, f));
      return { file: `src/ldraw/pose-assets/${f}`, bytes: raw.length, sha256: createHash('sha256').update(raw).digest('hex') };
    });
}

/**
 * Node 侧的就绪导出入口：读派生件 + 调 core.toLDraw 注入。
 *
 * 这是 CLI `export-ldraw` / runner 应当调用的函数（core.toLDraw 本身保持零 fs 依赖，
 * 浏览器侧仍然用它）。返回：
 *   { ok:true, text, format, poseSubfiles:[{name,sha256,bytes}], posed:[...] }
 *   { ok:false, reason:'pose-asset-missing', missing:[...] }   ← 绝不返回站姿冒充的文本
 *
 * 用法（CLI 只需改一行）：
 *   const r = toLDrawWithPose(m, cat);
 *   if (!r.ok) { out({ ok:false, poseGaps: r.missing }); process.exit(2); }
 *   fs.writeFileSync(o, r.text);
 */
export function toLDrawWithPose(model, cat, { root = REPO_ROOT, toLDraw } = {}) {
  const subs = poseSubfilesForModel(model, { root, catalog:cat });
  if (!subs.ok) {
    return {
      ok: false, reason: 'pose-asset-missing',
      missing: subs.missing.map((x) => ({ code: 'pose-unsupported-in-ldraw-export', part: x.part, pose: x.pose, reason: x.reason })),
    };
  }
  if (typeof toLDraw !== 'function') throw new Error('toLDrawWithPose: 必须传入 core.toLDraw（避免本模块反向 import core 造成环）');
  const text = toLDraw(model, cat, { poseSubfiles: subs.entries });
  const hasSub = subs.posed.length > 0 || /^\s*0\s+FILE\s+main\.ldr/m.test(text);
  return {
    ok: true, text, format: hasSub ? 'mpd' : 'ldr',
    poseSubfiles: Object.values(subs.entries).map((e) => ({ name: e.name, sha256: e.sha256, bytes: e.bytes, ...(e.sourceSha256 ? {sourceSha256:e.sourceSha256} : {}) })),
    posed: subs.posed.map(({ part, pose, instances }) => ({ part, pose, instances })),
  };
}

export { poseGeometryKey };
